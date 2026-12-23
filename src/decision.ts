import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { modelTurn, validateAnswer, type DecisionContext, type Session } from './agents.ts';
import { protocolVersion, stages, type Boundary, type Stage } from './contracts.ts';
import { hash, read, save } from './discovery.ts';
import { tools } from './protocol.ts';
import { artifact } from './storage.ts';

const order = ['decision.intent', 'decision', 'intent', 'json', 'tool.json', 'ack.intent', 'ack', 'receipt'];

// Only a contiguous prefix may be resumed. Intent without proof of a capability's
// completion is ambiguous, even if its process is no longer running.
export function progress(dir: string, stage: Stage) {
  const present = order.filter(ext => existsSync(artifact(join(dir, `${stage}.${ext}`))));
  assert.deepEqual(present, order.slice(0, present.length));
  assert.ok(present.length !== 3 && present.length !== 4, 'Uncertain capability');
  return present.length;
}

export async function decisionStage(session: Session, stage: Stage, execute?: () => Promise<void>,
  boundary?: (stage: Stage, phase: Boundary) => void) {
  const { run, dir, ledger, signal, store } = session;
  const path = (ext: string) => join(dir, `${stage}.${ext}`);
  const size = progress(dir, stage);
  if (!execute) assert.equal(size, order.length);
  const index = stages.indexOf(stage);
  const parent = index ? `${stages[index - 1]}.receipt` : 'manifest.json';
  const tool = tools[stage];
  const identity = { version: protocolVersion, run, stage, tool, parent: hash(read(join(dir, parent))) };
  function load(ext: string) {
    const { json, digest } = JSON.parse(read(path(ext)));
    assert.equal(hash(json), digest);
    return JSON.parse(json);
  }
  function seal(ext: string, value: object) {
    const json = JSON.stringify(value);
    save(path(ext), JSON.stringify({ json, digest: hash(json) }));
  }
  function log(request: string, turn: number, event: string) {
    ledger.prepare(`INSERT INTO protocol_events(run,stage,request,at,turn,event,tool,argumentsValid,calls,receipt,dispatched)
      VALUES(?,?,?,?,?,?,?,1,0,?,1)`).run(run, stage, request, Date.now(), turn, event, tool, Number(turn === 2 || event === 'TOOL_RECEIPT_CREATED'));
  }
  const logged = (event: string) => ledger.prepare('SELECT request FROM protocol_events WHERE run=? AND stage=? AND event=?').all(run, stage, event);
  const requests = () => ledger.prepare("SELECT request,event FROM events WHERE run=? AND stage=? AND event IN ('REQUEST_DISPATCHED','REQUEST_COMPLETED') ORDER BY id").all(run, stage);
  function buildContext(): DecisionContext {
    if (stage === 'Explorer') {
      const envelope = JSON.parse(read(join(dir, 'manifest.json')));
      assert.equal(hash(envelope.json), envelope.digest);
      const data = JSON.parse(envelope.json);
      return { stage, run, parentHash: identity.parent, sourceHash: data.source, testsHash: data.tests };
    }
    const prevStage = stages[index - 1];
    const priorReceipt = JSON.parse(read(join(dir, `${prevStage}.receipt`)));
    assert.equal(hash(priorReceipt.json), priorReceipt.digest);
    const priorEvidenceRaw = read(join(dir, `${prevStage}.json`));
    assert.equal(hash(priorEvidenceRaw), JSON.parse(priorReceipt.json).digest);
    const priorEnvelope = JSON.parse(priorEvidenceRaw);
    assert.equal(hash(priorEnvelope.json), priorEnvelope.digest);
    const data = JSON.parse(priorEnvelope.json);
    if (stage === 'Reproduction') {
      return { stage, run, parentHash: identity.parent, input: data.input, expected: data.expected, actual: data.actual };
    }
    if (stage === 'Repair') {
      assert.ok(data.finding && Array.isArray(data.replays), 'Invalid Reproduction context');
      return { stage, run, parentHash: identity.parent, input: data.finding.input, expected: data.finding.expected,
        actual: data.finding.actual, replayCount: data.replays.length, baselineHash: data.baseline, regressionHash: data.regression };
    }
    return { stage, run, parentHash: identity.parent, worker: data.worker,
      beforeHash: data.before, afterHash: data.after, patchHash: data.patch };
  }
  async function phase(kind: 'decision' | 'ack', ack?: string) {
    const turn = kind === 'decision' ? 1 : 2;
    const offset = (turn - 1) * 2;
    const intent = `${kind}.intent`;
    const binding = ack ? hash(read(path('tool.json'))) : identity.parent;
    const input = `${protocolVersion} ${run} ${stage} ${kind} ${binding}${ack ? ` ${ack}` : ''}`;
    signal.throwIfAborted();
    if (!existsSync(artifact(path(intent)))) {
      assert.ok(execute && requests().length === offset);
      const context = ack === undefined ? buildContext() : undefined;
      await modelTurn(session, stage, input, runId => seal(intent, { ...identity, input, runId }), ack, context);
    }
    const registered = load(intent);
    const { runId } = registered;
    assert.deepEqual(registered, { ...identity, input, runId });
    const record = await store.get(runId);
    assert.ok(record?.status === 'succeeded' && record.agent.id === stage.toLowerCase() && record.input.input === input);
    const content = record.output?.content;
    validateAnswer(stage, content, ack);
    const rows = requests();
    const request = rows[offset]?.request;
    assert.ok(typeof request === 'string' && rows[offset].event === 'REQUEST_DISPATCHED' &&
      rows[offset + 1]?.event === 'REQUEST_COMPLETED' && rows[offset + 1].request === request);
    if (turn === 2) assert.equal(rows.length, 4);
    const proof = { ...identity, binding, runId, request, digest: hash(content) };
    const validated = ack ? 'ACKNOWLEDGMENT_VALIDATED' : 'DECISION_VALIDATED';
    if (!existsSync(artifact(path(kind)))) {
      assert.ok(execute && !logged(validated).length);
      log(request, turn, 'MODEL_RESPONSE_RECEIVED');
      if (!ack) log(request, turn, 'DECISION_RECEIVED');
      log(request, turn, validated);
      seal(kind, proof);
      boundary?.(stage, kind);
    }
    assert.deepEqual(logged(validated).map(row => row.request), [request]);
    assert.deepEqual(load(kind), proof);
    return proof;
  }
  const decision = await phase('decision');
  const intent = { ...identity, decision: hash(read(path('decision'))) };
  if (!existsSync(artifact(path('intent')))) {
    assert.ok(execute && requests().length === 2 && !logged('TOOL_EXECUTION_STARTED').length);
    signal.throwIfAborted();
    seal('intent', intent);
    boundary?.(stage, 'intent');
    log(decision.request, 1, 'TOOL_EXECUTION_STARTED');
    await execute();
    signal.throwIfAborted();
    load('json');
    log(decision.request, 1, 'TOOL_EXECUTION_COMPLETED');
    seal('tool.json', { ...intent, digest: hash(read(path('json'))), ack: `ACK-${randomBytes(8).toString('hex')}` });
    log(decision.request, 1, 'TOOL_RECEIPT_CREATED');
    boundary?.(stage, 'capability');
  }
  for (const event of ['TOOL_EXECUTION_STARTED', 'TOOL_EXECUTION_COMPLETED', 'TOOL_RECEIPT_CREATED']) {
    assert.deepEqual(logged(event).map(row => row.request), [decision.request]);
  }
  assert.deepEqual(load('intent'), intent);
  load('json');
  const digest = hash(read(path('json')));
  const { ack } = load('tool.json');
  assert.match(ack, /^ACK-[a-f0-9]{16}$/);
  assert.deepEqual(load('tool.json'), { ...intent, digest, ack });
  const acknowledgement = await phase('ack', ack);
  assert.notEqual(acknowledgement.runId, decision.runId);
  const receipt = { ...intent, agent: stage, digest, ack, decisionRunId: decision.runId,
    runId: acknowledgement.runId, acknowledgement: hash(read(path('ack'))) };
  if (size < order.length) seal('receipt', receipt);
  assert.deepEqual(load('receipt'), receipt);
  return acknowledgement.runId;
}
