import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { agent, createProviderFromModel, DEFAULT_MODEL_FIRST_BYTE_TIMEOUT_MS } from '@future-agi/omega-core';
import { deadlines, metered, model, openLedger, Paused } from '../src/budget.ts';

const endpoint = 'https://api.groq.com/openai/v1/chat/completions';
const spec = `groq:${model}`;
const request = { method: 'POST', body: JSON.stringify({ model, messages: ['private-test-message'] }) };
const completed = ['REQUEST_RESERVED', 'REQUEST_DISPATCHED', 'REQUEST_COMPLETED'];
function response(tokens = 407) {
  return Response.json({ model, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ack' } }],
    usage: { prompt_tokens: tokens - 7, completion_tokens: 7 } }, { headers: {
      'x-ratelimit-limit-requests': '100', 'x-ratelimit-remaining-requests': '97',
      'x-ratelimit-limit-tokens': '8000', 'x-ratelimit-remaining-tokens': '7059',
    } });
}
function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const db = openLedger(':memory:');
  t.after(() => db.close());
  const controller = new AbortController();
  const events = () => db.prepare('SELECT * FROM events ORDER BY id').all();
  const labels = () => events().map(row => row.event);
  const seed = (age: number, tokens: number) => db.prepare(
    "INSERT INTO usage(at,tokens,state,requestsLeft,tokensLeft,tokenLimit) VALUES(?,?,'ok',97,7059,8000)"
  ).run(Date.now() - age, tokens);
  const send = t.mock.fn(async () => response());
  const transport = metered(db, 'offline', 'Reproduction', send, controller.signal);
  return { db, controller, events, labels, seed, send, transport };
}

test('durable events survive reopen and concurrent reservations cannot duplicate a send', async () => {
  mkdirSync('.chaoslab', { recursive: true });
  const path = join(mkdtempSync('.chaoslab/timing-'), 'usage.sqlite');
  const first = openLedger(path);
  const second = openLedger(path);
  const signal = new AbortController().signal;
  const send = async () => response();
  const pending = metered(first, 'offline', 'Explorer', send, signal)(endpoint, request);
  await assert.rejects(metered(second, 'other', 'Explorer', send, signal)(endpoint, request), Paused);
  await pending;
  first.close();
  second.close();
  const history = openLedger(path);
  try {
    assert.deepEqual(history.prepare("SELECT event FROM events WHERE run='offline' ORDER BY id").all().map(e => e.event), completed);
    assert.equal(history.prepare('SELECT count(*) AS n FROM usage').get()?.n, 1);
    assert.equal(history.prepare("SELECT dispatched FROM events WHERE run='other'").get()?.dispatched, 0);
  } finally { history.close(); }
});

test('cancelled wait has no late dispatch, no reservation and no sensitive cancellation text', async t => {
  const { controller, seed, events, labels, transport, send } = setup(t);
  seed(1000, 3900);
  const failed = assert.rejects(transport(endpoint, request), Paused);
  controller.abort(new Error('private-cancel-detail'));
  await failed;
  t.mock.timers.tick(120_000);
  await flush();
  assert.deepEqual(labels(), ['BUDGET_WAIT_STARTED', 'BUDGET_WAIT_CANCELLED']);
  assert.equal(events()[1].reason, 'cancelled');
  assert.ok(!JSON.stringify(events()).includes('private-cancel-detail'));
  assert.equal(send.mock.callCount(), 0);
});

test('overall deadline cannot accommodate wait; stop before reservation', async t => {
  const { db, controller, seed, events, send } = setup(t);
  seed(0, 3900);
  const fetch = metered(db, 'offline', 'Reproduction', send, controller.signal, Date.now, Date.now() + 1000);
  await assert.rejects(fetch(endpoint, request), Paused);
  assert.equal(events()[1].reason, 'deadline');
  assert.equal(events()[1].remainingMs, 1000);
  t.mock.timers.tick(1000);
  await assert.rejects(fetch(endpoint, request), Paused);
  assert.equal(send.mock.callCount(), 0);
});

test('stalled dispatched request propagates the Omega abort, records timeout, retains uncertainty fence', async t => {
  const { db, controller, events, labels, transport, send } = setup(t);
  const stalled = metered(db, 'offline', 'Reproduction', (_, init) => new Promise<Response>((_, reject) => {
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
  }), controller.signal);
  const failed = assert.rejects(generate(stalled, 500), /firstByteTimeoutMs/);
  await flush();
  assert.deepEqual(labels(), ['REQUEST_RESERVED', 'REQUEST_DISPATCHED']);
  t.mock.timers.tick(500);
  await flush();
  t.mock.timers.tick(1);
  await failed;
  assert.equal(events().at(-1)?.event, 'PROVIDER_TIMEOUT');
  assert.equal(events().at(-1)?.reason, 'first-byte');
  assert.equal(events().at(-1)?.dispatched, 1);
  await assert.rejects(transport(endpoint, request), Paused);
  assert.equal(send.mock.callCount(), 0);
});

// Real Core 1.8.0 Groq adapter, never the network. Advance only the host timers.
function generate(transport: typeof fetch, firstByteTimeoutMs = deadlines.firstByteTimeoutMs) {
  const limits = { ...deadlines, firstByteTimeoutMs };
  const provider = createProviderFromModel(spec, { env: {}, apiKey: 'offline', oneKey: false, retry: false,
    ...limits, fetch: transport });
  return provider.generate({ agent: agent({ name: 'Reproduction', model: spec, instructions: 'Offline' }).spec,
    messages: [{ role: 'user', content: 'Continue' }], tools: [], modalities: ['text'] });
}

test('Reproduction continuation waits only for the required rows, then reserves and dispatches once', async t => {
  const { db, events, labels, seed, send, transport } = setup(t);
  seed(20_000, 317);
  seed(12_000, 426);
  await transport(endpoint, request);
  const continuation = transport(endpoint, { ...request, body: JSON.stringify({ model, messages: ['x'.repeat(2600)] }) });
  assert.deepEqual(labels(), [...completed, 'BUDGET_WAIT_STARTED']);
  assert.equal(events()[3].reason, 'tpm');
  assert.equal(events()[3].waitMs, 48_000);
  t.mock.timers.tick(47_999);
  await flush();
  assert.equal(send.mock.callCount(), 1);
  t.mock.timers.tick(1);
  await continuation;
  assert.deepEqual(labels(), [...completed, 'BUDGET_WAIT_STARTED', 'BUDGET_WAIT_COMPLETED', ...completed]);
  assert.equal(send.mock.callCount(), 2);
  assert.equal(new Set(events().slice(3).map(e => e.request)).size, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM usage WHERE run='offline'").get()?.n, 2);
  assert.equal(events().at(-1)?.actualTokens, 407);
  assert.ok(!JSON.stringify(events()).includes('private-test-message'));
});

test('historical timing conflict: Omega first byte expires during a controlled 60,100ms local wait', async t => {
  setup(t);
  let dispatched = false;
  const failed = assert.rejects(generate(async (_, init) => {
    await new Promise(resolve => setTimeout(resolve, 60_100));
    init!.signal!.throwIfAborted();
    dispatched = true;
    return response();
  }, DEFAULT_MODEL_FIRST_BYTE_TIMEOUT_MS), /firstByteTimeoutMs/);
  await flush();
  t.mock.timers.tick(60_000);
  await flush();
  t.mock.timers.tick(100);
  await failed;
  assert.equal(dispatched, false);
});

test('Omega cancellation reaches the metered wait even at the exact rolling boundary', async t => {
  const { transport, seed, labels, send } = setup(t);
  seed(0, 3900);
  assert.equal(DEFAULT_MODEL_FIRST_BYTE_TIMEOUT_MS, 60_000);
  const oldWaitMs = 60_100;
  const failed = assert.rejects(generate(transport, DEFAULT_MODEL_FIRST_BYTE_TIMEOUT_MS), /firstByteTimeoutMs/);
  await flush();
  assert.deepEqual(labels(), ['BUDGET_WAIT_STARTED']);
  t.mock.timers.tick(60_000);
  await flush();
  t.mock.timers.tick(oldWaitMs - DEFAULT_MODEL_FIRST_BYTE_TIMEOUT_MS);
  await failed;
  assert.deepEqual(labels(), ['BUDGET_WAIT_STARTED', 'BUDGET_WAIT_CANCELLED']);
  assert.equal(send.mock.callCount(), 0);
});

test('expired wait cannot dispatch when the clock jumps past the overall deadline', async t => {
  const { db, controller, seed, events, send } = setup(t);
  seed(59_000, 3900);
  const fetch = metered(db, 'offline', 'Reproduction', send, controller.signal, Date.now, Date.now() + 2000);
  const failed = assert.rejects(fetch(endpoint, request), Paused);
  t.mock.timers.tick(3000);
  await failed;
  assert.equal(events()[1].event, 'BUDGET_WAIT_CANCELLED');
  assert.equal(events()[1].remainingMs, 0);
  assert.equal(send.mock.callCount(), 0);
});

test('installed Omega accepts full minute pacing plus provider latency under production limits', async t => {
  const { db, seed, labels, controller } = setup(t);
  for (let n = 0; n < 4; n++) seed(0, 50);
  const transport = metered(db, 'offline', 'Reproduction', async () => {
    await new Promise(resolve => setTimeout(resolve, 29_000));
    return response();
  }, controller.signal);
  const result = generate(transport);
  await flush();
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(labels().at(-1), 'REQUEST_DISPATCHED');
  t.mock.timers.tick(29_000);
  assert.equal((await result).content, 'ack');
  assert.deepEqual(labels(), ['BUDGET_WAIT_STARTED', 'BUDGET_WAIT_COMPLETED', ...completed]);
});
