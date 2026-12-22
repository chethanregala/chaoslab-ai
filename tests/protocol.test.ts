import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { model, openLedger } from '../src/budget.ts';
import { stages } from '../src/contracts.ts';
import { hash, read, source } from '../src/discovery.ts';
import { pipeline } from '../src/pipeline.ts';
import { reconcile } from '../src/reconcile.ts';
import { protocol, tools } from '../src/protocol.ts';

const mode = 'SIMULATED';
const root = resolve('.chaoslab/p1');
mkdirSync(root, { recursive: true });
const call = (name: string, args = '{}') => ({ id: 'offline-id', type: 'function', function: { name, arguments: args } });
function answer(finish: string, calls: unknown[], content: string | null = null) {
  return Response.json({ model, choices: [{ index: 0, finish_reason: finish, message: {
    role: 'assistant', reasoning: 'private-test-reasoning', content, tool_calls: calls,
  } }], usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200,
    completion_tokens_details: { reasoning_tokens: 63 } } }, { headers: {
    'x-ratelimit-limit-requests': '100', 'x-ratelimit-remaining-requests': '90',
    'x-ratelimit-limit-tokens': '8000', 'x-ratelimit-remaining-tokens': '7000',
  } });
}

function history(run: string) {
  const db = new DatabaseSync(join(root, run, 'usage.sqlite'), { readOnly: true });
  try {
    const events = db.prepare('SELECT * FROM protocol_events ORDER BY id').all();
    const timing = db.prepare('SELECT * FROM events ORDER BY id').all();
    const usage = db.prepare('SELECT * FROM usage ORDER BY id').all();
    const serialized = JSON.stringify(events);
    for (const marker of ['private-test-reasoning', 'unsafe-input', 'wrong-tool', 'private-worker-error']) {
      assert.ok(!serialized.includes(marker));
      assert.ok(!readFileSync(join(root, run, 'omega.sqlite')).includes(marker));
    }
    return { events, timing, usage, labels: events.map(e => e.event) };
  } finally { db.close(); }
}

function wire(ack?: string) {
  const fn = { name: tools.Explorer };
  return JSON.stringify({ tools: [{ function: fn }], parallel_tool_calls: false,
    tool_choice: ack ? 'none' : { type: 'function', function: fn }, messages: [{ role: 'tool', content: ack }] });
}

test('missing receipt blocks a second turn before transport', () => {
  const db = openLedger(':memory:');
  try {
    const gate = protocol(db, 'offline', root, 'Explorer');
    gate.begin(wire());
    assert.throws(() => gate.begin(wire('missing')), /invalid-receipt/);
    assert.equal(db.prepare("SELECT dispatched FROM protocol_events WHERE event='CONTINUATION_REJECTED'").get()?.dispatched, 0);
  } finally { db.close(); }
});

test('temporary P1.8 ledger upgrades additively; a replaced receipt prevents continuation', async () => {
  const dir = mkdtempSync(join(root, 'test-'));
  const path = join(dir, 'usage.sqlite');
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE usage(id INTEGER PRIMARY KEY, run TEXT, stage TEXT, at INTEGER, tokens INTEGER,
    state TEXT, requestsLeft INTEGER, tokensLeft INTEGER, tokenLimit INTEGER);
    INSERT INTO usage(run,tokens,state) VALUES('fixture',123,'ok')`);
  old.close();
  const db = openLedger(dir);
  try {
    const gate = protocol(db, 'offline', dir, 'Explorer');
    gate.begin(wire());
    gate.onRequest('test-id');
    await gate.accept(answer('tool_calls', [call(tools.Explorer)]));
    const result = { sample: 'test' };
    const json = JSON.stringify(result);
    writeFileSync(join(dir, 'Explorer.json'), JSON.stringify({ json, digest: hash(json) }));
    const receipt = await gate.execute(async () => result);
    writeFileSync(join(dir, 'Explorer.tool.json'), '{}');
    assert.throws(() => gate.begin(wire(receipt.ack)), /invalid-receipt/);
    assert.equal(db.prepare('SELECT tokens FROM usage').get()?.tokens, 123);
    assert.equal(db.prepare("SELECT count(*) n FROM protocol_events WHERE event='CONTINUATION_REJECTED'").get()?.n, 1);
  } finally { db.close(); }
});

const bad = [
  ['empty arguments', 'invalid-arguments', () => answer('tool_calls', [call(tools.Explorer, '')])],
  ['refused completion', 'invalid-response', () => Response.json({ model, usage: { prompt_tokens: 120, completion_tokens: 80 },
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', refusal: 'unsafe-input' } }] }, { headers: answer('stop', []).headers })],
  ['text-only', 'missing-call', () => answer('stop', [], 'not a tool')],
  ['empty', 'missing-call', () => answer('stop', [])],
  ['wrong tool', 'unauthorized', () => answer('tool_calls', [call('wrong-tool')])],
  ['invalid JSON', 'invalid-arguments', () => answer('tool_calls', [call(tools.Explorer, '{')])],
  ['nonempty object', 'invalid-arguments', () => answer('tool_calls', [call(tools.Explorer, '{"unsafe-input":1}')])],
  ['truncated', 'truncated', () => answer('length', [call(tools.Explorer)])],
  ['incomplete call', 'incomplete', () => answer('tool_calls', [{ ...call(tools.Explorer), id: '' }])],
  ['duplicate', 'multiple-calls', () => answer('tool_calls', [call(tools.Explorer), call(tools.Explorer)])],
  ['mixed calls', 'multiple-calls', () => answer('tool_calls', [call(tools.Explorer), call(tools.Repair)])],
] as const;
for (const [label, reason, reply] of bad) {
  test(`SIMULATED Omega rejects ${label} before tool execution and never resends`, async t => {
    const offline = t.mock.fn(async () => reply());
    const result = await pipeline({ mode, offline, worker: async () => assert.fail('unexpected worker') });
    assert.equal(result.verdict, 'NEEDS_REVIEW');
    assert.deepEqual(result.completed, []);
    assert.equal(offline.mock.callCount(), 1);
    const { events, labels, usage } = history(result.run);
    assert.equal(usage.length, 1);
    assert.equal(usage[0].tokens, 200);
    assert.equal(events.at(-1)?.reason, reason);
    assert.ok(!labels.includes('TOOL_EXECUTION_STARTED'));
    assert.equal(labels.at(-1), 'MODEL_PROTOCOL_FAILED');
    assert.ok(!existsSync(join(root, result.run, 'Explorer.receipt')));
  });
}

function replayFixture(reply: () => Response): typeof fetch {
  return async (_, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.tools[0].function.name === tools.Reproduction) return reply();
    const token = JSON.stringify(body.messages).match(/ACK-[a-f0-9]{16}/)?.[0];
    return token ? answer('stop', [], token) : answer('tool_calls', [call(tools.Explorer)]);
  };
}

for (const args of ['{"seed":2026,"path":"7:0:1:0"}', '{"seed":-1}', '{"path":"../outside"}', '{"command":"unsafe-input"}']) {
  test(`bound replay rejects model overrides: ${args}`, async t => {
    const offline = t.mock.fn(replayFixture(() => answer('tool_calls', [call(tools.Reproduction, args)])));
    const result = await pipeline({ mode, offline, worker: async () => assert.fail('unexpected repair') });
    assert.deepEqual(result.completed, ['Explorer']);
    assert.equal(result.verdict, 'NEEDS_REVIEW');
    assert.equal(offline.mock.callCount(), 3);
    const events = history(result.run).events.filter(e => e.stage === 'Reproduction');
    assert.equal(events.at(-1)?.reason, 'invalid-arguments');
    assert.ok(!events.some(e => e.event === 'TOOL_EXECUTION_STARTED'));
  });
}

test('HTTP 400 tool_use_failed stays blocked after actual-consumption settlement', async t => {
  const offline = t.mock.fn(replayFixture(() => Response.json({ error: { code: 'tool_use_failed',
    type: 'invalid_request_error', message: 'private-body' } }, { status: 400 })));
  const result = await pipeline({ mode, offline, worker: async () => assert.fail('unexpected repair') });
  assert.equal(result.verdict, 'BLOCKED');
  assert.deepEqual(result.completed, ['Explorer']);
  assert.equal(offline.mock.callCount(), 3);
  const dir = join(root, result.run);
  const db = openLedger(dir);
  t.after(() => db.close());
  const failed = db.prepare(`SELECT * FROM provider_failures JOIN events USING(request) WHERE event='REQUEST_STOPPED'`).get()!;
  assert.equal(failed.status, 400);
  assert.equal(failed.providerCode, 'tool_use_failed');
  assert.equal(failed.reason, 'invalid-request');
  assert.equal(failed.disposition, 'unknown');
  assert.doesNotMatch(JSON.stringify(failed), /private-body/);
  const original = db.prepare('SELECT * FROM usage ORDER BY id').all();
  assert.equal(original[2].state, 'paused');
  const args = ['--authorize', String(failed.request), 'provider-actual', '318', hash('fixture provider export')];
  assert.equal(reconcile(db, args).inserted, true);
  assert.equal(reconcile(db, args).inserted, false);
  assert.deepEqual(db.prepare('SELECT * FROM usage ORDER BY id').all(), original);
  assert.equal(db.prepare("SELECT tokens FROM effective_usage WHERE state='settled'").get()?.tokens, 318);
  assert.deepEqual(JSON.parse(read(join(dir, 'status.json'))), result);
});

type Fault = 'wrong-ack' | 'unexpected-call' | 'execution' | 'success';
for (const fault of ['success', 'wrong-ack', 'unexpected-call', 'execution'] as Fault[]) {
  test(`SIMULATED four-agent Omega contract, Repair: ${fault}`, async () => {
    const bodies: { messages: unknown[]; tools: { function: { name: string; parameters: { additionalProperties: boolean } } }[];
      tool_choice: unknown; parallel_tool_calls: boolean; reasoning_effort: string; max_tokens: number }[] = [];
    const offline: typeof fetch = async (_, init) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      const name = body.tools[0].function.name;
      if (bodies.length % 2) return answer('tool_calls', [call(name)]);
      if (name === tools.Repair && fault === 'unexpected-call') return answer('tool_calls', [call(name)]);
      if (name === tools.Repair && fault === 'wrong-ack') return answer('stop', [], 'not-the-receipt');
      const token = JSON.stringify(body.messages).match(/ACK-[a-f0-9]{16}/)?.[0];
      return answer('stop', [], token);
    };
    let repairs = 0;
    const worker = async (cwd: string) => {
      repairs++;
      if (fault === 'execution') throw Error('private-worker-error');
      writeFileSync(join(cwd, 'price.ts'), read(source).replace('total - discount', 'Math.max(0, total - discount)'));
    };
    const result = await pipeline({ mode, offline, worker });
    const { events, timing, usage } = history(result.run);
    assert.equal(repairs, 1);
    assert.equal(bodies.length, fault === 'success' ? 8 : fault === 'execution' ? 5 : 6);
    assert.equal(usage.length, bodies.length);
    for (const [i, body] of bodies.entries()) {
      const name = tools[stages[Math.floor(i / 2)]];
      assert.deepEqual(body.tools.map((x: {function: {name: string}}) => x.function.name), [name]);
      assert.equal(body.tools[0].function.parameters.additionalProperties, false);
      assert.deepEqual(body.tools[0].function.parameters, { type: 'object', properties: {}, additionalProperties: false });
      const messages = JSON.stringify(body.messages);
      assert.match(messages, /exactly \{\}/);
      assert.doesNotMatch(messages, /seed|shrinks|replays|candidate\.patch|7:0:1:0|2026|"path"/);
      assert.deepEqual(body.tool_choice, i % 2 ? 'none' : { type: 'function', function: { name } });
      assert.equal(body.parallel_tool_calls, false);
      assert.equal(body.reasoning_effort, 'low');
      const reserved = timing.filter(e => e.event === 'REQUEST_RESERVED')[i];
      assert.equal(reserved.reservedTokens, Buffer.byteLength(JSON.stringify(body)) + 256 + body.max_tokens);
      const reply = events.find(e => e.request === reserved.request && e.event === 'MODEL_RESPONSE_RECEIVED');
      assert.equal(reply?.turn, i % 2 + 1);
      assert.equal(reply?.reasoning, 63);
      assert.equal(reply?.completion, 80);
      assert.equal(reply?.allowance, 384);
      assert.equal(usage[i].tokens, 200);
    }
    if (fault === 'success') {
      assert.equal(result.verdict, 'LOCAL_PASS');
      assert.deepEqual(result.completed, stages);
      for (const stage of stages) {
        assert.deepEqual(events.filter(e => e.stage === stage).map(e => e.event), ['MODEL_RESPONSE_RECEIVED',
          'TOOL_CALL_REQUESTED', 'TOOL_CALL_VALIDATED', 'TOOL_EXECUTION_STARTED', 'TOOL_EXECUTION_COMPLETED',
          'TOOL_RECEIPT_CREATED', 'MODEL_RESPONSE_RECEIVED', 'ACKNOWLEDGMENT_VALIDATED']);
      }
    } else {
      assert.equal(result.verdict, 'NEEDS_REVIEW');
      assert.deepEqual(result.completed, ['Explorer', 'Reproduction']);
      assert.ok(events.some(e => e.event === 'MODEL_PROTOCOL_FAILED' && e.reason === fault));
      assert.equal(existsSync(join(root, result.run, 'Repair.tool.json')), fault !== 'execution');
      await pipeline({ mode, offline, worker, resume: result.run });
      assert.equal(repairs, 1);
      assert.equal(bodies.length, usage.length);
    }
  });
}
