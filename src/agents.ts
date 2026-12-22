import assert from 'node:assert/strict';
import { protocol, tools } from './protocol.ts';
import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { parseEnv } from 'node:util';
import { agent, createOmega, createProviderFromModel, DurableRunController, tool,
  type ModelStreamStallOptions, type SqliteDurableRunStore } from '@future-agi/omega-core';
import { deadlines, metered, model, Paused } from './budget.ts';
import { stages, type Mode, type Stage } from './contracts.ts';

const spec = `groq:${model}`;
const duties = {
  Explorer: 'Check the checkout property and shrink any negative payable amount.',
  Reproduction: 'Replay the finding three times and confirm the protected baseline regression.',
  Repair: 'Delegate one minimal authorized repair to the isolated worker.',
  Guardian: 'Independently verify evidence and patch. The deterministic verdict is final.',
};

// Deterministic OpenAI-compatible fixture. Even offline, Omega owns tool dispatch and persistence.
function simulated(name: string): typeof fetch {
  return async (_, init) => {
    const { messages } = JSON.parse(String(init?.body));
    const token = JSON.stringify(messages).match(/ACK-[a-f0-9]{16}/)?.[0];
    const call = { id: 'fixture', type: 'function', function: { name, arguments: '{}' } };
    return Response.json({ model, choices: [{ index: 0, finish_reason: token ? 'stop' : 'tool_calls',
      message: token ? { role: 'assistant', content: token } : { role: 'assistant', content: null, tool_calls: [call] } }],
      usage: { prompt_tokens: 120, completion_tokens: 30 } }, { headers: {
        'x-ratelimit-limit-requests': '100', 'x-ratelimit-limit-tokens': '8000',
        'x-ratelimit-remaining-requests': '90', 'x-ratelimit-remaining-tokens': '7000',
      } });
  };
}

export interface Session {
  simulationEpoch?: number; mode: Mode; run: string; dir: string; offline?: typeof fetch; ledger: DatabaseSync; store: SqliteDurableRunStore; signal: AbortSignal; deadline: number;
}

export async function dispatch(session: Session, stage: Stage, action: (signal: AbortSignal) => Promise<unknown>) {
  const { mode, run, ledger, store, signal } = session;
  const live = mode === 'DEMO_LIVE';
  const name = tools[stage];
  const key = live ? parseEnv(readFileSync('.env', 'utf8')).GROQ_API_KEY?.trim() : 'offline';
  assert.ok(key);
  const contract = protocol(ledger, run, session.dir, stage);
  const transport = metered(ledger, run, stage, live ? fetch : session.offline ?? simulated(name), signal,
    live ? Date.now : () => (session.simulationEpoch ?? 0) + (stages.indexOf(stage) + 1) * 120_000, live ? session.deadline : undefined, contract.onRequest);
  let paused = false;
  const provider = createProviderFromModel(spec, { env: {}, apiKey: key, oneKey: false, retry: false,
    fetch: async (url, init) => {
      signal.throwIfAborted();
      contract.begin(String(init?.body));
      const response = await transport(url, init).catch(error => { paused = true; throw error; });
      const accepted = await contract.accept(response);
      signal.throwIfAborted();
      init?.signal?.throwIfAborted();
      return accepted;
    }, ...deadlines satisfies ModelStreamStallOptions });
  const capability = tool({ name, description: `${duties[stage]} No parameters. All inputs are already bound by the application.`,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute: async (_, context) => {
    const active = context.signal ? AbortSignal.any([context.signal, signal]) : signal;
    active.throwIfAborted();
    return contract.execute(() => action(active));
  } });
  const specialist = agent({ name: stage, model: spec, tools: [capability],
    instructions: `Call ${name} once with exactly {}. Never add fields or infer arguments. Then copy only the exact ack value from its result.` });
  const runtime = createOmega({ agents: [specialist], providers: [{ id: spec, supports: provider.supports,
    generate: request => provider.generate({ ...request, toolChoice: contract.choice(), parallelToolCalls: false,
      reasoningEffort: 'low', signal: request.signal ? AbortSignal.any([request.signal, signal]) : signal }) }] }).runtime;
  const controller = new DurableRunController({ runtime, store, maxRunDurationMs: 600_000 });
  const record = await controller.start(specialist.spec, { input: 'Execute the bound operation with no arguments.' }, { retry: { maxAttempts: 1 } });
  if (paused) throw new Paused('Provider unavailable');
  assert.equal(record.status, 'succeeded');
  const ack = contract.finishStage(record.output?.content);
  return { agent: stage, runId: record.id, started: record.startedAt, ended: record.endedAt, ack };
}
