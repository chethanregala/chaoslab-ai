import assert from 'node:assert/strict';
import { protocol, tools } from './protocol.ts';
import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { parseEnv } from 'node:util';
import { agent, createOmega, createProviderFromModel, DurableRunController, tool,
  type ModelStreamStallOptions, type SqliteDurableRunStore } from '@future-agi/omega-core';
import { deadlines, metered, model, Paused } from './budget.ts';
import { decisions, stages, type Mode, type Stage } from './contracts.ts';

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

function simulatedText(content: string): typeof fetch {
  return async () => Response.json({ model, choices: [{ index: 0, finish_reason: 'stop',
    message: { role: 'assistant', content } }], usage: { prompt_tokens: 120, completion_tokens: 30 } },
  { headers: { 'x-ratelimit-limit-requests': '100', 'x-ratelimit-limit-tokens': '8000',
    'x-ratelimit-remaining-requests': '90', 'x-ratelimit-remaining-tokens': '7000' } });
}

type Rejection = 'declined' | 'missing-content' | 'unsupported-representation' | 'invalid-json' |
  'invalid-structure' | 'missing-decision' | 'unexpected-properties' | 'duplicate-decision' |
  'invalid-decision-type' | 'unknown-decision' | 'wrong-specialist' | 'invalid-ack' |
  'provider-refusal' | 'incomplete-response' | 'unexpected-tool' | 'validation-error';

class InvalidAnswer extends Error {
  constructor(category: Rejection) { super(category); }
}

export function validateAnswer(stage: Stage, content: unknown, ack?: string): asserts content is string {
  if (content == null || content === '') throw new InvalidAnswer('missing-content');
  if (typeof content !== 'string') throw new InvalidAnswer('unsupported-representation');
  if (ack !== undefined) {
    if (content !== ack) throw new InvalidAnswer('invalid-ack');
    return;
  }
  let value;
  try { value = JSON.parse(content); }
  catch { throw new InvalidAnswer('invalid-json'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InvalidAnswer('invalid-structure');
  if (!Object.hasOwn(value, 'decision')) throw new InvalidAnswer('missing-decision');
  if (Object.keys(value).length !== 1) throw new InvalidAnswer('unexpected-properties');
  if (typeof value.decision !== 'string') throw new InvalidAnswer('invalid-decision-type');
  // JSON.parse collapses duplicates. Require exactly one string pair on the wire,
  // but compare decoded keys and values so legal JSON escapes remain equivalent.
  if (!/^\s*\{\s*"(?:[^"\\]|\\.)*"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}\s*$/.test(content)) {
    throw new InvalidAnswer('duplicate-decision');
  }
  if (value.decision === 'DECLINE') throw new InvalidAnswer('declined');
  if (value.decision !== decisions[stage]) {
    throw new InvalidAnswer(Object.values(decisions).includes(value.decision) ? 'wrong-specialist' : 'unknown-decision');
  }
}

function representation(content: unknown) {
  if (content === undefined) return 'missing';
  if (content === null) return 'null';
  if (Array.isArray(content)) return 'array';
  return typeof content;
}

// One explicit durable run per phase. No provider-directed tools, retries or fallback.
export async function modelTurn(session: Session, stage: Stage, input: string, bind: (id: string) => void, ack?: string) {
  const { run, ledger, store, signal } = session;
  const live = session.mode === 'DEMO_LIVE';
  const apiKey = live ? parseEnv(readFileSync('.env', 'utf8')).GROQ_API_KEY?.trim() : 'offline';
  assert.ok(apiKey);
  const decision = decisions[stage];
  const format = { type: 'json_schema' as const, name: stage, schema: { type: 'object',
    properties: { decision: { type: 'string', enum: [decision, 'DECLINE'] } }, required: ['decision'], additionalProperties: false } };
  const send = live ? fetch : session.offline ?? simulatedText(ack ?? JSON.stringify({ decision }));
  let paused = false;
  let sent = false;
  let requestId: string | undefined;
  const transport = metered(ledger, run, stage, send, signal,
    live ? Date.now : () => (session.simulationEpoch ?? 0) + (stages.indexOf(stage) + 1) * 120_000,
    live ? session.deadline : undefined, id => { requestId = id; }, ack ? 1 : 0);
  const provider = createProviderFromModel(spec, { env: {}, apiKey, oneKey: false, retry: false, nativeStructuredOutput: true,
    fetch: async (url, init) => {
      signal.throwIfAborted();
      assert.ok(!sent);
      sent = true;
      const body = JSON.parse(String(init?.body));
      assert.ok(!body.stream && !('tools' in body) && !('tool_choice' in body) && !('functions' in body));
      assert.deepEqual(body.response_format, ack ? undefined : { type: 'json_schema',
        json_schema: { name: stage, schema: format.schema, strict: true } });
      const response = await transport(url, init).catch(error => { paused = true; throw error; });
      const { choices, usage } = await response.json();
      const choice = Array.isArray(choices) && choices.length === 1 ? choices[0] : undefined;
      const message = choice?.message;
      const content: unknown = message?.content;
      try {
        if (!choice || message?.role !== 'assistant') throw new InvalidAnswer('invalid-structure');
        if (message.refusal != null || choice.finish_reason === 'refusal') throw new InvalidAnswer('provider-refusal');
        if (message.function_call != null || (message.tool_calls != null &&
          (!Array.isArray(message.tool_calls) || message.tool_calls.length))) throw new InvalidAnswer('unexpected-tool');
        if (choice.finish_reason !== 'stop') throw new InvalidAnswer('incomplete-response');
        validateAnswer(stage, content, ack);
      } catch (error) {
        // Omega persists this error in the failed run. Never forward a parser exception or response.
        throw Error(JSON.stringify({ stage, phase: ack === undefined ? 'decision' : 'ack',
          category: error instanceof InvalidAnswer ? error.message : 'validation-error',
          representation: representation(content), length: typeof content === 'string' ? Math.min(content.length, 4096) : undefined,
          runId: queued.id, requestId, at: Date.now() }));
      }
      signal.throwIfAborted();
      init?.signal?.throwIfAborted();
      return Response.json({ model, usage: { prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens },
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }] });
    }, ...deadlines satisfies ModelStreamStallOptions });
  const specialist = agent({ name: stage, model: spec, instructions: ack ? 'Copy only the exact ACK token for the completed operation.' :
    `${duties[stage]} Authorize ${decision} only for this application-bound operation; otherwise DECLINE. Return JSON.` });
  const runtime = createOmega({ agents: [specialist], providers: [{ id: spec, supports: provider.supports,
    generate: request => provider.generate({ ...request, responseFormat: ack ? undefined : format, reasoningEffort: 'low',
      signal: request.signal ? AbortSignal.any([request.signal, signal]) : signal }) }] }).runtime;
  const controller = new DurableRunController({ runtime, store, maxRunDurationMs: 600_000 });
  const queued = await controller.submit(specialist.spec, { input }, { retry: { maxAttempts: 1 } });
  bind(queued.id);
  const record = await controller.dispatch(queued.id);
  if (paused) throw new Paused('Provider unavailable');
  assert.ok(sent && record.status === 'succeeded');
}

// checkout-v1 exists only to exercise the original incident fixtures.
export async function legacyDispatch(session: Session, stage: Stage, action: (signal: AbortSignal) => Promise<unknown>) {
  const { run, ledger, store, signal } = session;
  assert.equal(session.mode, 'SIMULATED');
  const name = tools[stage];
  const key = 'offline';
  const contract = protocol(ledger, run, session.dir, stage);
  const transport = metered(ledger, run, stage, session.offline ?? simulated(name), signal,
    () => (session.simulationEpoch ?? 0) + (stages.indexOf(stage) + 1) * 120_000, undefined, contract.onRequest);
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
