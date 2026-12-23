import assert from 'node:assert/strict';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { basename, join } from 'node:path';
import { artifact, database, execution, night, publishStatus } from './storage.ts';
import { AgentWorkflowRunner, createOmega, FileOmegaDurableTaskJournalStore, SqliteDurableRunStore,
  tool, type AgentWorkflow } from '@future-agi/omega-core';
import { legacyDispatch, type Session } from './agents.ts';
import { decisionStage, progress } from './decision.ts';
import { protocolVersion, type Boundary } from './contracts.ts';
import { openLedger, Paused, pipelineMs } from './budget.ts';
import { stages, type Evidence, type Stage, type Verdict } from './contracts.ts';
import { explore, hash, original, read, reproduce, save, source } from './discovery.ts';
import { guard, repair, verifyArtifacts, workspace, type Worker } from './guardian.ts';
import { verifyReceipt } from './protocol.ts';
import { runTirion } from './worker.ts';
import { trustedTirion } from '../scripts/tirion-smoke.ts';

const graph: AgentWorkflow = {
  id: protocolVersion, name: 'Checkout crew',
  nodes: [...stages.map(id => ({ id, kind: 'tool' as const, config: { tool: `stage_${id}`, arguments: {} } })),
    { id: 'done', kind: 'output' }],
  edges: stages.map((id, index) => ({ id: `after_${id}`, source: id, target: stages[index + 1] ?? 'done' })),
};

type Options = { resume?: string; signal?: AbortSignal; schedule?: {
  id: string; job: number; bind: (run: string) => void; repairIntent: () => void;
} } & (
  { mode: 'SIMULATED'; worker: Worker; offline?: typeof fetch; legacyV1?: boolean;
    boundary?: (stage: Stage, phase: Boundary) => void; afterRepairCheckpoint?: () => void; interruptAfter?: Stage; testLedgerDir?: string } | { mode: 'DEMO_LIVE' }
);
const unpack = (path: string) => JSON.parse(readFileSync(artifact(path), 'utf8'));
function sealed(path: string, data: unknown) {
  const json = JSON.stringify(data);
  save(path, JSON.stringify({ json, digest: hash(json) }));
}
function load(path: string) {
  const { json, digest } = unpack(path);
  assert.equal(hash(json), digest, 'Invalid evidence');
  return JSON.parse(json);
}
export function previous<K extends Stage>(dir: string, stage: K): Evidence[K] {
  return load(join(dir, `${stage}.json`));
}

async function perform(dir: string, stage: Stage, options: Options, signal: AbortSignal) {
  switch (stage) {
    case 'Explorer': return explore(2026);
    case 'Reproduction': return reproduce(dir, previous(dir, 'Explorer'));
    case 'Repair': return repair(dir, previous(dir, 'Reproduction'), async (cwd, active) => {
      options.schedule?.repairIntent();
      await (options.mode === 'SIMULATED' ? options.worker : runTirion)(cwd, active);
    }, options.mode === 'SIMULATED' ? 'offline fixture' : 'Tirion', signal);
    case 'Guardian': return guard(dir, previous(dir, 'Reproduction'), previous(dir, 'Repair'));
  }
}

async function transition(dir: string, stage: Stage, options: Options, session: Session) {
  const index = stages.indexOf(stage);
  const parent = index ? stages[index - 1] : undefined;
  const receipt = join(dir, `${stage}.receipt`);
  const evidence = join(dir, `${stage}.json`);
  // Keep trusted handoffs local: the provider must never reconstruct the previous stage's arguments.
  if (parent) {
    const prior = load(join(dir, `${parent}.receipt`));
    assert.equal(prior.digest, hash(read(join(dir, `${parent}.json`))));
    previous(dir, parent);
  }
  if (existsSync(receipt)) return load(receipt).runId;
  const action = async (signal: AbortSignal) => {
    const result = await perform(dir, stage, options, signal);
    signal.throwIfAborted();
    if (stage === 'Repair') {
      assert.ok('patch' in result);
      assert.equal(result.patch, hash(read(join(dir, 'candidate.patch'))));
      assert.equal(result.after, hash(read(join(workspace(dir), 'price.ts'))));
    }
    sealed(evidence, result);
    return result;
  };
  try {
    if (options.mode === 'SIMULATED' && options.legacyV1) {
      save(join(dir, `${stage}.intent`), new Date().toISOString());
      const record = await legacyDispatch(session, stage, action);
      sealed(receipt, { ...record, digest: hash(read(evidence)) });
      return record.runId;
    }
    return await decisionStage(session, stage, async () => { await action(session.signal); },
      options.mode === 'SIMULATED' ? options.boundary : undefined);
  } catch (error) {
    if (error instanceof Paused) save(join(dir, 'paused'), stage);
    throw error;
  }
}

async function validate(dir: string, session: Session, legacy: boolean) {
  const completed: Stage[] = [];
  for (const stage of stages) {
    if (!legacy) {
      const size = progress(dir, stage);
      const used = session.ledger.prepare('SELECT count(*) n FROM usage WHERE run=? AND stage=?').get(session.run, stage)!.n;
      if (!size) { assert.equal(used, 0); continue; }
      assert.equal(stage, stages[completed.length]);
      assert.equal(used, size >= 6 ? 2 : 1);
      if (!existsSync(join(dir, `${stage}.receipt`))) continue;
      await decisionStage(session, stage);
      completed.push(stage);
      continue;
    }
    const receipt = join(dir, `${stage}.receipt`);
    if (!existsSync(receipt)) {
      if (existsSync(join(dir, `${stage}.intent`))) throw Error('Uncertain stage');
      continue;
    }
    assert.equal(stage, stages[completed.length]);
    const result = load(receipt);
    assert.equal(result.agent, stage);
    assert.equal(result.digest, hash(read(join(dir, `${stage}.json`))));
    const record = await session.store.get(result.runId);
    assert.equal(record?.status, 'succeeded');
    assert.equal(record.output?.content, result.ack);
    verifyReceipt(dir, stage, result.ack);
    completed.push(stage);
  }
  if (completed.includes('Guardian') && previous(dir, 'Guardian').verdict === 'LOCAL_PASS') {
    verifyArtifacts(dir, previous(dir, 'Reproduction'), previous(dir, 'Repair'));
  }
  return completed;
}

async function execute(dir: string, options: Options, session: Session): Promise<Verdict> {
  const legacy = options.mode === 'SIMULATED' && !!options.legacyV1;
  const completed = await validate(dir, session, legacy);
  if (!legacy && existsSync(join(dir, 'Repair.tool.json'))) verifyArtifacts(dir, previous(dir, 'Reproduction'), previous(dir, 'Repair'));
  const checkpoint = join(dir, 'checkpoint.json');
  const saved = existsSync(artifact(checkpoint)) ? load(checkpoint) : undefined;
  if (!legacy && saved) {
    assert.equal(saved.state.input, session.run);
    const done = saved.completedNodeIds.filter((id: string) => id !== 'done');
    assert.deepEqual(done, completed.slice(0, done.length));
    assert.ok(completed.length - done.length <= 1);
    for (const stage of done) {
      assert.equal(saved.state.nodes[stage].content, load(join(dir, `${stage}.receipt`)).runId);
    }
  }
  if (existsSync(artifact(join(dir, 'complete')))) {
    assert.ok(saved && completed.length === stages.length && saved.completedNodeIds.includes('done'));
    return previous(dir, 'Guardian').verdict;
  }
  if (!legacy && completed.length > 1) assert.ok(saved && existsSync(artifact(join(dir, 'journal.json'))));
  const runner = new AgentWorkflowRunner({
    runtime: createOmega({ tools: stages.map(stage => tool({ name: `stage_${stage}`, description: stage,
      // Only the wrapper can re-enter: exclusive phase intents fence the actual effects.
      annotations: { idempotent: !legacy }, execute: async () => transition(dir, stage, options, session) })) }).runtime,
    journal: { store: new FileOmegaDurableTaskJournalStore(artifact(join(dir, 'journal.json'))), runId: session.run },
    onCheckpoint(value) {
      sealed(`${checkpoint}.tmp`, value);
      renameSync(artifact(`${checkpoint}.tmp`), artifact(checkpoint));
      if (options.mode === 'SIMULATED' && value.nextNodeIds.includes('Guardian')) options.afterRepairCheckpoint?.();
      if (options.mode === 'SIMULATED' && options.interruptAfter &&
          value.nextNodeIds.includes(graph.edges[stages.indexOf(options.interruptAfter)].target)) {
        throw Error('Simulated interruption');
      }
    },
  });
  const input = { input: session.run, signal: session.signal };
  const result = saved ? await runner.resume(graph, input, { checkpoint: saved }) : await runner.run(graph, input);
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(await validate(dir, session, legacy), stages);
  save(join(dir, 'complete'), new Date().toISOString());
  return previous(dir, 'Guardian').verdict;
}

export async function pipeline(options: Options) {
  const deadline = Date.now() + pipelineMs;
  const timeout = AbortSignal.timeout(pipelineMs);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  const live = options.mode === 'DEMO_LIVE';
  if (live) {
    if (process.env.CI || process.env.GITHUB_ACTIONS) throw Error('No live CI');
    assert.equal(process.platform, 'win32');
    trustedTirion(process.env.CHAOSLAB_TIRION_EXE ?? '', process.env.CHAOSLAB_TIRION_SHA256 ?? '');
  }
  const schedule = options.schedule;
  const dir = execution(options.resume, schedule?.id);
  artifact(join(dir, 'status.json'));
  const run = basename(dir);
  const identity = { ...(schedule && { schedule: schedule.id, job: schedule.job }), run, mode: options.mode, source: hash(read(source)), tests: hash(read(original)), version: options.mode === 'SIMULATED' && options.legacyV1 ? 'checkout-v1-fixture' : protocolVersion };
  const manifest = join(dir, 'manifest.json');
  if (options.resume) assert.deepEqual(load(manifest), identity);
  else sealed(manifest, identity);
  schedule?.bind(run);
  const storePath = database(dir, 'omega.sqlite');
  const fixture = options.mode === 'SIMULATED' ? options.testLedgerDir : undefined;
  if (fixture !== undefined) assert.match(basename(fixture), /^test-[A-Za-z0-9]{6}$/);
  const simulated = schedule ? night(schedule.id) : fixture ?? dir;
  const ledger = openLedger(live ? 'live' : simulated);
  const store = await SqliteDurableRunStore.open(storePath).catch(error => {
    ledger.close();
    throw error;
  });
  const session = { run, dir, mode: options.mode, ledger, store, signal, deadline,
    simulationEpoch: schedule && schedule.job * 4_500_000,
    offline: options.mode === 'SIMULATED' ? options.offline : undefined };
  let verdict: Verdict;
  try {
    session.signal.throwIfAborted();
    verdict = await execute(dir, options, session);
  } catch {
    verdict = existsSync(join(dir, 'paused')) || ledger.prepare("SELECT 1 FROM effective_usage WHERE state NOT IN ('ok','settled')").get() || session.signal.aborted
      ? 'BLOCKED' : 'NEEDS_REVIEW';
  } finally {
    store.close();
    ledger.close();
  }
  const report = { run, mode: options.mode, verdict, completed: stages.filter(s => existsSync(join(dir, `${s}.receipt`))) };
  publishStatus(dir, report);
  return report;
}

if (import.meta.main) {
  const [, , command, resume, ...extra] = process.argv;
  if (command !== '--live' || extra.length) throw Error('Expected --live [run-id]');
  const cancel = new AbortController();
  process.once('SIGINT', () => cancel.abort());
  try {
    const result = await pipeline({ mode: 'DEMO_LIVE', resume, signal: cancel.signal });
    console.log(result);
    if (result.verdict !== 'LOCAL_PASS') process.exitCode = 1;
  } catch {
    console.error('Pipeline blocked: check the run identifier, environment and protected evidence.');
    process.exitCode = 1;
  }
}
