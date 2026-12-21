import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import {
  agent, AgentWorkflowRunner, createOmega, createProviderFromModel, DurableRunController,
  FileOmegaDurableTaskJournalStore, SqliteDurableRunStore, tool, type AgentWorkflow,
} from '@future-agi/omega-core';

const model = 'openai/gpt-oss-20b';
const spec = `groq:${model}`;
const endpoint = 'https://api.groq.com/openai/v1/chat/completions';
const root = resolve('.chaoslab');
const interrupted = 73;
const graph: AgentWorkflow = {
  id: 'groq-probe', name: 'P0 Groq',
  nodes: [
    { id: 'qualify', kind: 'tool', config: { tool: 'run_probe', arguments: {} } },
    { id: 'finish', kind: 'output' },
  ],
  edges: [{ id: 'receipt', source: 'qualify', target: 'finish' }],
};
const input = { input: 'Call issue_receipt exactly once. Then reply with just its code.' };
export function parseProbe(args: string[], ci: boolean) {
  const [mode = '--simulate', directory] = args;
  assert.ok(args.length <= 2 && (mode === '--live' || mode === '--simulate'), 'Invalid probe arguments');
  if (directory !== undefined) assert.match(directory, /^groq-[a-zA-Z0-9]{6}$/);
  if (mode === '--live' && ci) throw Error('Live inference is disabled in CI');
  return { live: mode === '--live', directory };
}
const { live, directory } = parseProbe(import.meta.main ? process.argv.slice(2) : [],
  Boolean(process.env.CI || process.env.GITHUB_ACTIONS));
const read = (path: string) => readFileSync(path, 'utf8');
const number = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

// Offline protocol fixture. Never load credentials or contact Groq in this mode.
function simulate(turn: number, messages: { content: string }[]) {
  const call = { id: 'test', type: 'function', function: { name: 'issue_receipt', arguments: '{}' } };
  const answer = turn === 1 ? { content: null, tool_calls: [call] }
    : { content: JSON.stringify(messages).match(/P0-[a-f0-9]{12}/)?.[0] };
  return Response.json({ model, choices: [{ index: 0, message: { role: 'assistant', ...answer },
    finish_reason: turn === 1 ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10 } },
  { headers: { 'x-ratelimit-remaining-requests': '10', 'x-ratelimit-remaining-tokens': '8000' } });
}

export function boundedTransport(send: typeof fetch, receipt: () => string, usage: { turns: number; tokens: number }) {
  let stopped = false;
  const transport: typeof fetch = async (url, init) => {
    const { turns } = usage;
    if (stopped || turns >= 2 || String(url) !== endpoint || init?.method !== 'POST' ||
        typeof init.body !== 'string' || Buffer.byteLength(init.body) > 3000) throw Error('Probe limit');
    const body = JSON.parse(init.body);
    assert.equal(body.model, model);
    assert.ok(!body.stream);
    const code = receipt();
    if (turns === 1) assert.ok(code && init.body.includes(code));
    stopped = true; // Any failure, including 429, permanently closes this run's transport.
    usage.turns++;
    const response = await send(endpoint, {
      ...init, redirect: 'error', body: JSON.stringify({ ...body, max_tokens: 512 }),
    }).catch(error => {
      const reason = error?.cause?.code;
      console.error(['ENOTFOUND', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'].includes(reason)
        ? reason : 'Transport unavailable');
      throw Error('Request stopped');
    });
    const header = (name: string) => {
      const value = response.headers.get(`x-ratelimit-${name}`);
      return value && /^\d+$/.test(value) ? Number(value) : undefined;
    };
    const remainingRequests = header('remaining-requests');
    const remainingTokens = header('remaining-tokens');
    console.log({ turn: usage.turns, status: response.status, rpd: header('limit-requests'),
      tpm: header('limit-tokens'), remainingRequests, remainingTokens });
    if (!response.ok) {
      await response.body?.cancel();
      throw Error('Groq declined request');
    }
    const data = await response.clone().json();
    assert.equal(data.model, model);
    const { prompt_tokens: prompt, completion_tokens: completion } = data.usage;
    assert.ok(number(prompt) && number(completion));
    usage.tokens += prompt + completion;
    console.log({ prompt, completion, tokens: usage.tokens });
    assert.ok(usage.tokens <= 4000);
    if (usage.turns === 1 && (remainingRequests ?? 0) >= 2 && (remainingTokens ?? 0) >= 4000) {
      stopped = false;
    }
    return response;
  };
  return transport;
}

async function qualify(dir: string, db: SqliteDurableRunStore) {
  const key = live ? parseEnv(read('.env')).GROQ_API_KEY?.trim() : 'offline';
  if (!key) throw Error('No key');
  let calls = 0;
  let code = '';
  const usage = { turns: 0, tokens: 0 };
  const offline: typeof fetch = async (_, init) => simulate(usage.turns, JSON.parse(String(init?.body)).messages);
  const transport = boundedTransport(live ? fetch : offline, () => code, usage);
  const provider = createProviderFromModel(spec, {
    env: {}, apiKey: key, oneKey: false, retry: false, fetch: transport, totalTimeoutMs: 30_000,
  });
  const receipt = tool({ name: 'issue_receipt', description: 'Return a fresh receipt code.',
    execute: async () => {
      assert.equal(++calls, 1);
      code = live ? `P0-${randomBytes(6).toString('hex')}` : 'P0-0123456789ab';
      writeFileSync(join(dir, 'tool.txt'), code, { flag: 'wx', flush: true });
      return { code };
    },
  });
  const probe = agent({ name: 'Receipt', model: spec, tools: [receipt],
    instructions: 'Use issue_receipt once with no arguments. Copy the returned code exactly. No other text.' });
  const app = createOmega({ agents: [probe], providers: [{
    id: spec, supports: provider.supports, generate: r => provider.generate(r),
  }] });
  const controller = new DurableRunController({ runtime: app.runtime, store: db, maxRunDurationMs: 70_000 });
  const record = await controller.start(probe.spec, input);
  const { turns, tokens } = usage;
  console.log({ status: record.status, calls, turns, tokens });
  if (!live && record.error) console.error(record.error);
  assert.equal(record.status, 'succeeded');
  assert.equal(turns, 2);
  assert.equal(calls, 1);
  assert.equal(record.output?.content, code);
  return record.id;
}

async function run(dir: string, resume: boolean) {
  const db = await SqliteDurableRunStore.open(join(dir, 'runs.sqlite'));
  const steps = join(dir, 'steps.log');
  const saved = join(dir, 'checkpoint.json');
  const dispatch = tool({ name: 'run_probe', description: 'Run the bounded agent', execute: async () => {
    assert.ok(!resume, 'Replay must never dispatch a model');
    return qualify(dir, db).catch(error => {
      if (!live) console.error(error);
      throw Error('Qualification stopped');
    });
  } });
  const runner = new AgentWorkflowRunner({
    runtime: createOmega({ tools: [dispatch] }).runtime,
    journal: { store: new FileOmegaDurableTaskJournalStore(join(dir, 'journal.json')), runId: basename(dir) },
    onEvent(event) {
      if (event.kind === 'workflow.step.started') appendFileSync(steps, `${event.nodeId}\n`);
    },
    onCheckpoint(checkpoint) {
      if (!resume && checkpoint.nextNodeIds.includes('finish')) {
        writeFileSync(saved, JSON.stringify(checkpoint), { flush: true });
        process.exit(interrupted);
      }
    },
  });
  try {
    if (!resume) {
      await runner.run(graph, input);
      throw Error('Missing interruption');
    }
    const result = await runner.resume(graph, input, { checkpoint: JSON.parse(read(saved)) });
    assert.equal(result.status, 'succeeded');
    assert.equal(read(steps), 'qualify\nfinish\n');
    const records = await db.list();
    assert.equal(records.length, 1);
    const [record] = records;
    assert.ok(result.output && typeof result.output === 'object' && !Array.isArray(result.output));
    assert.equal(result.output.ok, true);
    assert.equal(result.output.name, 'run_probe');
    assert.equal(result.output.content, record.id);
    assert.equal(record.status, 'succeeded');
    assert.equal(record.agent.model, spec);
    const code = read(join(dir, 'tool.txt'));
    assert.match(code, /^P0-[a-f0-9]{12}$/);
    assert.equal(record.output?.content, code);
    console.log({ run: record.id, started: record.startedAt, ended: record.endedAt,
      toolReceipt: code, answer: record.output.content, resumed: true, replayRequests: 0 });
  } finally {
    db.close();
  }
}

async function main() {
  if (directory) {
    await run(join(root, directory), false);
  } else {
    mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(join(root, 'groq-'));
    console.log(live ? 'LIVE' : 'SIMULATED', spec, basename(dir));
    const child = spawnSync(process.execPath, [import.meta.filename, live ? '--live' : '--simulate', basename(dir)], {
      stdio: 'inherit', timeout: 90_000, shell: false,
    });
    assert.equal(child.status, interrupted);
    await run(dir, true);
  }
}

if (import.meta.main) await main().catch(error => {
  // Never include provider bodies, request headers, environment values or exception messages.
  console.error('Probe stopped; no automatic retry.', live ? '' : error);
  process.exitCode = 1;
});
