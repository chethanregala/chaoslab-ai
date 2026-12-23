import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { decisionInstructions } from '../src/agents.ts';
import { model, openLedger } from '../src/budget.ts';
import { decisions, protocolVersion, stages, type Stage } from '../src/contracts.ts';
import { hash, read, source } from '../src/discovery.ts';
import { pipeline as runPipeline, previous } from '../src/pipeline.ts';
import { reconcile } from '../src/reconcile.ts';
import { protocol, tools } from '../src/protocol.ts';

// Explicit checkout-v1 fixtures: retain the original native-call incident contract.
const mode = 'SIMULATED';
function pipeline(options: Extract<Parameters<typeof runPipeline>[0], { mode: 'SIMULATED' }>) {
  return runPipeline({ ...options, legacyV1: true });
}
const root = resolve('.chaoslab/p1');
mkdirSync(root, { recursive: true });
const call = (name: string, args = '{}') => ({ id: 'offline-id', type: 'function', function: { name, arguments: args } });
function answer(finish: string, calls: unknown[], content: unknown = null) {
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

const authorize = JSON.stringify({ decision: decisions.Explorer });
function checkDiagnostic(run: string, phase: 'decision' | 'ack', category: string, representation = 'string') {
  const { timing } = history(run);
  const db = new DatabaseSync(join(root, run, 'omega.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare("SELECT id,payload_json FROM omega_durable_runs WHERE status='failed'").all();
    assert.equal(rows.length, 1);
    const diagnostic = JSON.parse(JSON.parse(String(rows[0].payload_json)).error);
    const { at, length } = diagnostic;
    assert.ok(Number.isSafeInteger(at) && at > 0);
    if (representation === 'string') assert.ok(Number.isInteger(length) && length >= 0 && length <= 4096);
    assert.deepEqual(diagnostic, { stage: 'Explorer', phase, category, representation, at,
      ...(representation === 'string' && { length }), runId: rows[0].id, requestId: timing.at(-1)?.request });
  } finally { db.close(); }
}

const invalidDecisions: [string, string, unknown, string?][] = [
  ['decline', 'declined', '{"decision":"DECLINE"}'], ['unknown', 'unknown-decision', '{"decision":"YES"}'],
  ['wrong stage', 'wrong-specialist', '{"decision":"DELEGATE_REPAIR"}'], ['missing', 'missing-decision', '{}'],
  ['invalid JSON', 'invalid-json', '{'], ['duplicate key', 'duplicate-decision', '{"decision":"DECLINE","decision":"EXPLORE_BOUNDARY"}'],
  ['extra argument', 'unexpected-properties', '{"decision":"EXPLORE_BOUNDARY","seed":42}'],
  ['escaped duplicate', 'duplicate-decision', String.raw`{"decisi\u006fn":false,"decision":"EXPLORE_BOUNDARY"}`],
  ['untrusted key', 'unexpected-properties', '{"decision":"EXPLORE_BOUNDARY","unsafe-input":"private-worker-error"}'],
  ['typed decision', 'invalid-decision-type', '{"decision":false}'], ['JSON array', 'invalid-structure', `[${authorize}]`],
  ['empty', 'missing-content', ''], ['null', 'missing-content', null, 'null'],
  ['parsed object', 'unsupported-representation', JSON.parse(authorize), 'object'],
  ['text parts', 'unsupported-representation', [{ type: 'text', text: authorize }], 'array'],
  ['parsed wrapper', 'unsupported-representation', { parsed: JSON.parse(authorize) }, 'object'],
  ['markdown', 'invalid-json', '```json\n' + authorize + '\n```'], ['prose', 'invalid-json', `yes ${authorize}`],
  ['untrusted JSON', 'invalid-json', 'unsafe-input'.repeat(500)],
];
const rejected: [string, string, () => Response, string?][] = invalidDecisions.map(([label, category, text, kind]) =>
  [label, category, () => answer('stop', [], text), kind]);
rejected.push(['tool call', 'unexpected-tool', () => answer('stop', [call(tools.Explorer)], authorize)],
  ['truncated', 'incomplete-response', () => answer('length', [], authorize)],
  ['absent content', 'missing-content', () => Response.json({ model, usage: { prompt_tokens: 10, completion_tokens: 5 }, choices: [
    { finish_reason: 'stop', message: { role: 'assistant' } },
  ] }, { headers: answer('stop', []).headers }), 'missing'],
  ['refusal', 'provider-refusal', () => Response.json({ model, usage: { prompt_tokens: 10, completion_tokens: 5 }, choices: [
    { finish_reason: 'stop', message: { role: 'assistant', content: authorize, refusal: 'unsafe-input' } },
  ] }, { headers: answer('stop', []).headers })]);
for (const [label, category, reply, kind] of rejected) {
  test(`checkout-v2 rejects ${label} before capability intent`, async t => {
    const offline = t.mock.fn(async () => reply());
    const result = await runPipeline({ mode, offline, worker: async () => assert.fail('worker') });
    assert.equal(offline.mock.callCount(), 1);
    assert.equal(result.verdict, 'NEEDS_REVIEW');
    assert.ok(!existsSync(join(root, result.run, 'Explorer.intent')));
    assert.deepEqual(result.completed, []);
    checkDiagnostic(result.run, 'decision', category, kind);
  });
}

for (const fault of ['http', 'usage', 'missing ack', 'wrong ack', 'ack tool', 'padded ack', 'wrapped ack']) {
  test(`checkout-v2 ${fault} cannot complete Explorer or replay a request`, async t => {
    let requests = 0;
    const offline: typeof fetch = async (_, init) => {
      requests++;
      if (fault === 'http') return new Response(null, { status: 400 });
      if (fault === 'usage') return Response.json({ model, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: authorize } }] });
      if (requests === 1) return answer('stop', [], authorize);
      const ack = String(init?.body).match(/ACK-[a-f0-9]{16}/)?.[0];
      assert.ok(ack);
      if (fault === 'padded ack') return answer('stop', [], ` ${ack}`);
      if (fault === 'wrapped ack') return answer('stop', [], { ack });
      return answer('stop', fault === 'ack tool' ? [call(tools.Explorer)] : [], fault === 'missing ack' ? null : 'wrong');
    };
    const worker = t.mock.fn(async () => assert.fail('worker'));
    const result = await runPipeline({ mode, offline, worker });
    const prior = fault === 'http' || fault === 'usage';
    assert.equal(result.verdict, prior ? 'BLOCKED' : 'NEEDS_REVIEW');
    assert.equal(existsSync(join(root, result.run, 'Explorer.tool.json')), !prior);
    assert.ok(!existsSync(join(root, result.run, 'Explorer.receipt')));
    await runPipeline({ mode, offline, worker, resume: result.run });
    assert.equal(requests, prior ? 1 : 2);
    if (!prior) checkDiagnostic(result.run, 'ack', fault === 'missing ack' ? 'missing-content' :
      fault === 'ack tool' ? 'unexpected-tool' : fault === 'wrapped ack' ? 'unsupported-representation' : 'invalid-ack',
      fault === 'missing ack' ? 'null' : fault === 'wrapped ack' ? 'object' : 'string');
    assert.equal(worker.mock.callCount(), 0);
  });
}

test('checkout-v2 Omega preserves valid whitespace and escaped authorizations through durable validation', async t => {
  const variants = [String.raw`{"decisi\u006fn":"EXPLORE\u005fBOUNDARY"}`, ` \r\n{ "decision" :\t"EXPLORE_BOUNDARY" }\n`];
  for (const text of variants) {
    const offline = t.mock.fn<typeof fetch>(async (_, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.response_format) return answer('stop', [], text);
      return answer('stop', [], JSON.stringify(body.messages).match(/ACK-[a-f0-9]{16}/)?.[0]);
    });
    const result = await runPipeline({ mode, offline, worker: async () => assert.fail('worker'), interruptAfter: 'Explorer' });
    assert.deepEqual(result.completed, ['Explorer']);
    assert.equal(offline.mock.callCount(), 2);
    const proof = JSON.parse(JSON.parse(read(join(root, result.run, 'Explorer.decision'))).json);
    assert.equal(proof.digest, hash(text));
  }
});

test('checkout-v2 installed Omega strict wire, bound evidence and all eight durable model runs', async t => {
  const requests: string[] = [];
  const offline: typeof fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body));
    const stage = stages[Math.floor(requests.length / 2)];
    const decision = decisions[stage];
    requests.push(String(init?.body));
    assert.equal(body.model, model);
    assert.equal(body.max_tokens, 384);
    assert.equal(body.reasoning_effort, 'low');
    assert.ok(!body.stream && !('tools' in body) && !('functions' in body) && !('tool_choice' in body));
    if (requests.length % 2) {
      assert.deepEqual(body.response_format, { type: 'json_schema', json_schema: { name: stage, strict: true,
        schema: { type: 'object', properties: { decision: { type: 'string', enum: [decision, 'DECLINE'] } },
          required: ['decision'], additionalProperties: false } } });
      return answer('stop', [], JSON.stringify({ decision }));
    }
    assert.ok(!('response_format' in body));
    return answer('stop', [], JSON.stringify(body.messages).match(/ACK-[a-f0-9]{16}/)?.[0]);
  };
  const before = read(source);
  const worker = t.mock.fn(async (cwd: string) => {
    writeFileSync(join(cwd, 'price.ts'), before.replace('total - discount', 'Math.max(0, total - discount)'));
  });
  const result = await runPipeline({ mode, offline, worker });
  assert.equal(result.verdict, 'LOCAL_PASS');
  assert.deepEqual(result.completed, stages);
  assert.equal(read(source), before);
  const dir = join(root, result.run);
  const proof = (file: string) => JSON.parse(JSON.parse(read(join(dir, file))).json);
  const ids = new Set<string>();
  for (const stage of stages) {
    const receipt = proof(`${stage}.receipt`);
    assert.equal(receipt.version, protocolVersion);
    assert.equal(receipt.run, result.run);
    assert.equal(receipt.tool, tools[stage]);
    ids.add(receipt.decisionRunId);
    ids.add(receipt.runId);
  }
  assert.equal(ids.size, 8);
  assert.deepEqual(proof('Reproduction.json').replays, [-1, -1, -1]);
  assert.equal(proof('Guardian.json').seeds.length * 200, 600);
  const { events, usage } = history(result.run);
  assert.equal(usage.length, 8);
  assert.deepEqual(events.filter(e => e.event === 'TOOL_EXECUTION_STARTED').map(e => e.stage), stages);
  for (const file of ['Repair.decision', 'Repair.tool.json', 'Repair.receipt']) {
    const path = join(dir, file);
    const saved = read(path);
    const json = JSON.stringify({ ...proof(file), digest: hash('different') });
    writeFileSync(path, JSON.stringify({ json, digest: hash(json) }));
    assert.equal((await runPipeline({ mode, offline, worker, resume: result.run })).verdict, 'NEEDS_REVIEW');
    writeFileSync(path, saved);
  }
  assert.equal(requests.length, 8);
  assert.equal(worker.mock.callCount(), 1);
});

test('P1.17 decisionInstructions enforces verified stage context and rejects missing or contradictory inputs', () => {
  const run = 'run-Ab12Cd';
  const h1 = hash('parent');
  const h2 = hash('source');
  const h3 = hash('tests');
  const h4 = hash('patch');
  const exp = decisionInstructions('Explorer', { stage: 'Explorer', run, parentHash: h1, sourceHash: h2, testsHash: h3 });
  assert.match(exp, /read-only fast-check/);
  assert.match(exp, /examples\/checkout\/price\.ts/);
  assert.ok(exp.includes(h2.slice(0, 12)) && exp.includes(h3.slice(0, 12)));
  assert.match(exp, /does not claim a defect exists/);
  assert.match(exp, /DECLINE/);

  const rep = decisionInstructions('Reproduction', { stage: 'Reproduction', run, parentHash: h1, input: [0, 1], expected: 0, actual: -1 });
  assert.match(rep, /\[0, 1\]/);
  assert.match(rep, /Explorer receipt sealed/);
  assert.match(rep, /does not claim replays or tests have already passed/);
  assert.doesNotMatch(rep, /shrink|candidate\.patch|7:0:1/);

  const rpr = decisionInstructions('Repair', { stage: 'Repair', run, parentHash: h1, input: [0, 1], expected: 0, actual: -1, replayCount: 3, baselineHash: h2, regressionHash: h3 });
  assert.match(rpr, /restricted isolated worker/);
  assert.match(rpr, /copied price\.ts only/);
  assert.match(rpr, /no test files visible/);
  assert.match(rpr, /does not claim the patch will succeed/);
  assert.doesNotMatch(rpr, /GROQ_API_KEY|powershell|bash/);

  const grdSame = decisionInstructions('Guardian', { stage: 'Guardian', run, parentHash: h1, worker: 'offline fixture', beforeHash: h2, afterHash: h2, patchHash: h4 });
  assert.match(grdSame, /modified false/);
  assert.match(grdSame, /does not declare the candidate correct/);
  assert.match(grdSame, /Deterministic verdict is final/);

  // Fail closed on missing or invalid context
  assert.throws(() => decisionInstructions('Explorer', undefined), /Invalid specialist decision context/);
  assert.throws(() => decisionInstructions('Explorer', { stage: 'Repair', run, parentHash: h1, input: [0, 1], expected: 0, actual: -1, replayCount: 3, baselineHash: h2, regressionHash: h3 }), /Invalid specialist decision context/);
  assert.throws(() => decisionInstructions('Explorer', { stage: 'Explorer', run: '../bad', parentHash: h1, sourceHash: h2, testsHash: h3 }), /Invalid run context/);
  assert.throws(() => decisionInstructions('Explorer', { stage: 'Explorer', run, parentHash: 'short', sourceHash: h2, testsHash: h3 }), /Invalid parent context/);
  assert.throws(() => decisionInstructions('Reproduction', { stage: 'Reproduction', run, parentHash: h1, input: [0, 1], expected: 0, actual: 5 }), /Invalid Reproduction result context/);
  assert.throws(() => decisionInstructions('Repair', { stage: 'Repair', run, parentHash: h1, input: [0, 1], expected: 0, actual: -1, replayCount: 2, baselineHash: h2, regressionHash: h3 }), /Invalid Repair replay context/);
  assert.throws(() => decisionInstructions('Guardian', { stage: 'Guardian', run, parentHash: h1, worker: 'other' as 'Tirion', beforeHash: h2, afterHash: h3, patchHash: h4 }), /Invalid Guardian worker context/);
});

test('P1.17 Omega serializes bounded verified context per stage within TPM budget and fails before dispatch on tampered prerequisites', async t => {
  const decisionSystems: Record<string, string> = {};
  const ackSystems: Record<string, string> = {};
  const offline: typeof fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body));
    const sys = String(body.messages.find((m: { role: string }) => m.role === 'system')?.content ?? '');
    const stage = (body.response_format?.json_schema?.name ?? stages[Object.keys(ackSystems).length]) as Stage;
    if (body.response_format) {
      decisionSystems[stage] = sys;
      assert.ok(!('tools' in body) && !('functions' in body) && !('tool_choice' in body));
      assert.equal(body.response_format.json_schema.strict, true);
      assert.deepEqual(body.response_format.json_schema.schema.properties.decision.enum, [decisions[stage], 'DECLINE']);
      return answer('stop', [], JSON.stringify({ decision: decisions[stage] }));
    }
    ackSystems[stage] = sys;
    return answer('stop', [], JSON.stringify(body.messages).match(/ACK-[a-f0-9]{16}/)?.[0]);
  };
  const before = read(source);
  const worker = t.mock.fn(async (cwd: string) => {
    writeFileSync(join(cwd, 'price.ts'), before.replace('total - discount', 'Math.max(0, total - discount)'));
  });
  const result = await runPipeline({ mode, offline, worker });
  assert.equal(result.verdict, 'LOCAL_PASS');
  assert.equal(worker.mock.callCount(), 1);
  assert.match(decisionSystems.Explorer, new RegExp(hash(before).slice(0, 12)));
  assert.match(decisionSystems.Explorer, /does not claim a defect exists/);
  assert.match(decisionSystems.Reproduction, /\[0, 1\].*Explorer receipt sealed/);
  assert.match(decisionSystems.Repair, /3 replays.*Reproduction receipt sealed/);
  assert.match(decisionSystems.Guardian, /worker offline fixture.*modified true.*does not declare the candidate correct/);
  for (const stage of stages) {
    assert.equal(ackSystems[stage], 'Copy only the exact ACK token for the completed operation.');
    assert.doesNotMatch(decisionSystems[stage], /private-test-reasoning|7:0:1:0|Math\.max|GROQ_API_KEY/);
  }
  const { timing } = history(result.run);
  for (const row of timing.filter(e => e.event === 'REQUEST_RESERVED')) {
    assert.ok(Number(row.reservedTokens) < 2500, `Unexpected large reservation ${row.reservedTokens}`);
  }

  // Tampered Explorer.json before Reproduction dispatch must fail before sending a 3rd request
  let calls = 0;
  const offlineStop: typeof fetch = async (_, init) => {
    calls++;
    const body = JSON.parse(String(init?.body));
    if (body.response_format) return answer('stop', [], JSON.stringify({ decision: decisions.Explorer }));
    return answer('stop', [], JSON.stringify(body.messages).match(/ACK-[a-f0-9]{16}/)?.[0]);
  };
  const paused = await runPipeline({ mode, offline: offlineStop, worker, interruptAfter: 'Explorer' });
  assert.deepEqual(paused.completed, ['Explorer']);
  const expPath = join(root, paused.run, 'Explorer.json');
  const forged = JSON.stringify({ seed: 2026 });
  writeFileSync(expPath, JSON.stringify({ json: forged, digest: hash(forged) }));
  const resumed = await runPipeline({ mode, offline: offlineStop, worker, resume: paused.run });
  assert.equal(resumed.verdict, 'NEEDS_REVIEW');
  assert.equal(calls, 2);
});

function wire(ack?: string) {
  const fn = { name: tools.Explorer };
  return JSON.stringify({ tools: [{ function: fn }], parallel_tool_calls: false,
    tool_choice: ack ? 'none' : { type: 'function', function: fn }, messages: [{ role: 'tool', content: ack }] });
}

test('checkout-v1 historical sealed finding remains readable without executing or rewriting it', () => {
  const dir = mkdtempSync(join(root, 'test-'));
  const finding = { seed: 2026, path: '7:0:1:0', shrinks: 3, runs: 8, input: [0, 1], expected: 0, actual: -1 };
  const json = JSON.stringify(finding);
  const file = join(dir, 'Explorer.json');
  const encoded = JSON.stringify({ json, digest: hash(json) });
  writeFileSync(file, encoded);
  assert.deepEqual(previous(dir, 'Explorer'), finding);
  assert.equal(read(file), encoded);
});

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

test('SIMULATED Guardian JSON parse failure stops at dispatch seven; settlement cannot approve the candidate', async t => {
  const offline = t.mock.fn<typeof fetch>(async (_, init) => {
    const body = JSON.parse(String(init?.body));
    const name = body.tools[0].function.name;
    if (name === tools.Guardian) return Response.json({ error: { code: 'tool_use_failed',
      type: 'invalid_request_error', message: 'Failed to parse tool call arguments as JSON' } }, { status: 400 });
    const ack = JSON.stringify(body.messages).match(/ACK-[a-f0-9]{16}/)?.[0];
    return ack ? answer('stop', [], ack) : answer('tool_calls', [call(name)]);
  });
  const worker = t.mock.fn(async (cwd: string) => {
    writeFileSync(join(cwd, 'price.ts'), read(source).replace('total - discount', 'Math.max(0, total - discount)'));
  });
  const result = await pipeline({ mode, offline, worker });
  assert.equal(result.verdict, 'BLOCKED');
  assert.deepEqual(result.completed, ['Explorer', 'Reproduction', 'Repair']);
  assert.equal(worker.mock.callCount(), 1);
  assert.equal(offline.mock.callCount(), 7);
  const dir = join(root, result.run);
  assert.ok(existsSync(join(dir, 'Guardian.intent')));
  for (const file of ['Guardian.json', 'Guardian.tool.json', 'Guardian.receipt', 'complete']) {
    assert.ok(!existsSync(join(dir, file)));
  }
  const { events, timing, usage } = history(result.run);
  assert.ok(!events.some(e => e.stage === 'Guardian'));
  const guardian = timing.filter(e => e.stage === 'Guardian');
  assert.deepEqual(guardian.map(e => e.event), ['REQUEST_RESERVED', 'REQUEST_DISPATCHED', 'REQUEST_STOPPED']);
  assert.equal(guardian[2].reason, 'invalid-request');
  assert.equal(guardian[2].dispatched, 1);
  assert.equal(usage.length, 7);
  assert.equal(usage[6].state, 'paused');
  assert.equal(usage[6].tokens, guardian[0].reservedTokens);
  const db = openLedger(dir);
  t.after(() => db.close());
  const failure = db.prepare('SELECT * FROM provider_failures WHERE request=?').get(guardian[2].request)!;
  assert.deepEqual([failure.usageId, failure.turn, failure.status, failure.providerCode, failure.actual, failure.disposition],
    [usage[6].id, 1, 400, 'tool_use_failed', null, 'unknown']);
  const decision = ['--authorize', String(failure.request), 'provider-actual', '206', hash('simulated Guardian export')];
  assert.equal(reconcile(db, decision).inserted, true);
  assert.equal(reconcile(db, decision).inserted, false);
  assert.throws(() => reconcile(db, decision.with(3, '205')), /Conflicting settlement/);
  assert.equal(db.prepare("SELECT tokens FROM effective_usage WHERE state='settled'").get()?.tokens, 206);
  assert.deepEqual(db.prepare('SELECT * FROM usage ORDER BY id').all(), usage);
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
        const legacy = events.filter(e => e.stage === stage);
        assert.equal(legacy[2].tool, tools[stage]);
        assert.equal(legacy[2].argumentsValid, 1);
        assert.equal(legacy[7].receipt, 1);
        assert.deepEqual(legacy.map(e => e.event), ['MODEL_RESPONSE_RECEIVED',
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
