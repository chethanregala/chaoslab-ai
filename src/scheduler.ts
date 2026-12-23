import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pipelineMs } from './budget.ts';
import { stages, type Boundary, type Stage } from './contracts.ts';
import type { Worker } from './guardian.ts';
import { admission, ledger, loadNight, own, persist, type Job, type Schedule, type State } from './night.ts';
import { pipeline } from './pipeline.ts';
import { publish, report } from './report.ts';
import { artifact, execution } from './storage.ts';

interface Controls { signal: AbortSignal; authorizeLive?: boolean; fixture?: Worker; afterRepairCheckpoint?: () => void;
  boundary?: (stage: Stage, phase: Boundary) => void }
async function fixture(cwd: string) {
  const path = artifact(join(cwd, 'price.ts'));
  writeFileSync(path, readFileSync(path, 'utf8').replace('total - discount', 'Math.max(0, total - discount)'));
}
function change(s: Schedule, state: State, job?: Job) {
  s.state = state;
  if (job) job.state = state;
  s.events.push({ at: Date.now(), state, ...(job && { job: job.index }) });
  persist(s);
  publish(s);
}
function finish(s: Schedule, job: Job, state: State, failure?: Job['failure']) {
  job.finished = Date.now();
  if (failure) job.failure = failure;
  change(s, state, job);
}
function gate(s: Schedule, job: Job) {
  const db = ledger(s);
  try {
    const now = s.config.mode === 'SIMULATED' ? job.index * 4500000 + (job.run ? 540000 : 0) : Date.now();
    return admission(db, now, job.run);
  } finally { db.close(); }
}
function recovery(s: Schedule, job: Job) {
  assert.ok(job.run);
  const dir = execution(job.run, s.id);
  const has = (name: string) => existsSync(artifact(join(dir, name)));
  if (has('status.json')) {
    const prior = JSON.parse(readFileSync(artifact(join(dir, 'status.json')), 'utf8'));
    assert.ok(prior.run === job.run && prior.mode === s.config.mode);
    assert.ok(['BLOCKED', 'NEEDS_REVIEW', 'REJECTED', 'LOCAL_PASS'].includes(prior.verdict));
    if (prior.verdict !== 'LOCAL_PASS') return prior.verdict;
    assert.ok(has('complete'));
  }
  assert.ok(has('journal.json') && has('Explorer.decision.intent') && !has('paused'));
  if (has('Explorer.receipt')) assert.ok(has('checkpoint.json'));
  const db = ledger(s);
  try {
    const dispatched = db.prepare('SELECT DISTINCT stage FROM usage WHERE run=?').all(job.run);
    for (const stage of stages) {
      const receipt = has(`${stage}.receipt`);
      const decision = has(`${stage}.decision.intent`);
      assert.equal(dispatched.some(row => row.stage === stage), decision);
      if (receipt) assert.ok(decision && has(`${stage}.ack`));
      if (has(`${stage}.intent`)) assert.ok(has(`${stage}.tool.json`));
    }
  } finally { db.close(); }
  if (job.repairIntents) assert.ok(has('Repair.tool.json'));
  // P1 validates the manifest, sealed receipts, Omega SQLite records and patch before resuming.
}
async function run(s: Schedule, job: Job, controls: Controls) {
  const live = s.config.mode === 'DEMO_LIVE';
  const now = Date.now();
  job.started ??= now;
  job.attempts++;
  change(s, 'RUNNING', job);
  const remaining = Math.min(s.end, job.started + pipelineMs) - Date.now();
  assert.ok(remaining > 0);
  const signal = AbortSignal.any([controls.signal, AbortSignal.timeout(remaining)]);
  const schedule = { id: s.id, job: job.index, bind(run: string) {
    assert.ok(!job.run || job.run === run);
    job.run = run;
    persist(s);
    publish(s);
  }, repairIntent() {
    assert.equal(job.repairIntents, 0);
    job.repairIntents++;
    persist(s);
  } };
  const shared = { signal, schedule, resume: job.run };
  const result = await pipeline(live ? { ...shared, mode: 'DEMO_LIVE' }
    : { ...shared, mode: 'SIMULATED', worker: controls.fixture ?? fixture, boundary: controls.boundary,
      afterRepairCheckpoint: controls.afterRepairCheckpoint });
  job.verdict = result.verdict;
  if (controls.signal.aborted) finish(s, job, 'CANCELLED', 'CANCELLED');
  else if (Date.now() > s.end || signal.aborted) finish(s, job, 'BLOCKED', 'WINDOW');
  else if (result.verdict !== 'LOCAL_PASS') finish(s, job, 'BLOCKED', 'PIPELINE');
  else finish(s, job, 'COMPLETED');
}
async function wait(s: Schedule, until: number, signal: AbortSignal) {
  while (!signal.aborted && Date.now() < until) {
    await delay(Math.min(15000, Math.max(1, until - Date.now())), undefined, { signal }).catch(error => {
      if (!signal.aborted) throw error;
    });
    publish(s);
  }
}
async function processJob(s: Schedule, job: Job, controls: Controls) {
  const { signal } = controls;
  if (job.started !== undefined) {
    job.recoveries++;
    change(s, 'INTERRUPTED', job);
    const prior = recovery(s, job);
    if (prior) {
      job.verdict = prior;
      return finish(s, job, 'BLOCKED', 'PIPELINE');
    }
  } else if (Date.now() < job.due) {
    change(s, 'WAITING', job);
    await wait(s, job.due, signal);
  }
  while (!signal.aborted) {
    const now = Date.now();
    assert.ok(now >= job.due);
    if (!job.started && now >= job.due + s.config.intervalMs) return finish(s, job, 'SKIPPED', 'MISSED');
    const required = s.config.mode === 'SIMULATED' ? 1 : pipelineMs;
    if (now + required > s.end || (job.started && now >= job.started + pipelineMs)) {
      return finish(s, job, job.started ? 'BLOCKED' : 'SKIPPED', 'WINDOW');
    }
    const decision = gate(s, job);
    if (decision === 'BLOCKED') return finish(s, job, 'BLOCKED', 'ACCOUNTING');
    if (decision === 'READY') return run(s, job, controls);
    if (!job.deferred) {
      job.deferred = true;
      change(s, 'DEFERRED', job);
    }
    if (s.config.mode === 'SIMULATED') return finish(s, job, job.started ? 'BLOCKED' : 'SKIPPED', 'BUDGET');
    await wait(s, Math.min(s.end, job.due + s.config.intervalMs, now + 60000), signal);
  }
  finish(s, job, 'CANCELLED', 'CANCELLED');
}

async function drive(s: Schedule, controls: Controls) {
  if (s.finished !== undefined) return report(s);
  if (s.events.length) {
    s.restarts++;
    change(s, 'INTERRUPTED');
  }
  for (const job of s.jobs) {
    if (job.finished !== undefined) continue;
    if (s.jobs.some(j => j.state === 'BLOCKED' || j.state === 'CANCELLED')) {
      finish(s, job, 'SKIPPED', 'UNSAFE');
      continue;
    }
    try { await processJob(s, job, controls); }
    catch {
      job.verdict ??= 'NEEDS_REVIEW';
      finish(s, job, 'BLOCKED', 'UNSAFE');
    }
  }
  const blocked = s.jobs.some(j => j.state === 'BLOCKED');
  if (!blocked && s.config.mode === 'DEMO_LIVE' && !controls.signal.aborted) {
    change(s, 'WAITING');
    await wait(s, s.end, controls.signal);
  }
  s.finished = Date.now();
  const cancelled = controls.signal.aborted || s.jobs.some(j => j.state === 'CANCELLED');
  const complete = s.jobs.every(j => j.state === 'COMPLETED');
  change(s, cancelled ? 'CANCELLED' : complete ? 'COMPLETED' : 'BLOCKED');
  return report(s);
}

export async function resume(id: string, controls: Controls) {
  const release = own(id);
  let releaseLive: (() => void) | undefined;
  try {
    const s = loadNight(id);
    const live = s.config.mode === 'DEMO_LIVE';
    assert.equal(controls.authorizeLive === true, live);
    if (live) releaseLive = own(id, true);
    return await drive(s, controls);
  } finally { releaseLive?.(); release(); }
}
