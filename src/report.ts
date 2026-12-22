import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { stages, type Stage } from './contracts.ts';
import { ledger, type Job, type Schedule, usageTable } from './night.ts';
import { previous } from './pipeline.ts';
import { artifact, execution, nightFile, publishNight } from './storage.ts';

const reasons = new Set(('authentication permission invalid-request rate-limit http-timeout upstream http-other invalid-encoding ' +
  'invalid-json invalid-structure missing-usage invalid-usage missing-quota invalid-quota reservation-exceeded accounting deadline ' +
  'first-byte timeout cancelled network-timeout connection unknown-transport').split(' '));
function accounting(db: DatabaseSync, run: string) {
  const rows = db.prepare('SELECT tokens,state FROM usage WHERE run=? AND state!=?').all(run, 'unsent');
  const confirmed = rows.filter(r => r.state === 'ok');
  const reserved = rows.filter(r => r.state !== 'ok');
  const failures = db.prepare("SELECT reason FROM events WHERE run=? AND event IN ('PROVIDER_TIMEOUT','REQUEST_STOPPED')").all(run);
  const sum = (list: typeof rows) => list.reduce((n, r) => n + Number(r.tokens), 0);
  return { requests: confirmed.length, tokens: sum(confirmed), uncertain: reserved.length, reserved: sum(reserved),
    failures: failures.map(f => reasons.has(String(f.reason)) ? String(f.reason) : 'other') };
}
function findings(id: string, run: string) {
  const dir = execution(run, id);
  const has = (file: string) => existsSync(artifact(join(dir, file)));
  const done = stages.filter(stage => has(`${stage}.receipt`));
  const proof = <K extends Stage>(stage: K) => done.includes(stage) ? previous(dir, stage) : undefined;
  const explorer = proof('Explorer');
  const replay = proof('Reproduction');
  const candidate = proof('Repair');
  const guardian = proof('Guardian');
  if (explorer) assert.ok(explorer.input.length === 2 && explorer.input.every(Number.isSafeInteger));
  if (replay) assert.ok(replay.replays.every(Number.isSafeInteger));
  if (guardian) assert.ok(['LOCAL_PASS', 'BLOCKED', 'REJECTED'].includes(guardian.verdict));
  return { done, stage: stages.find(stage => !done.includes(stage) && has(`${stage}.intent`)),
    counterexample: explorer?.input, replays: replay?.replays, baselineRed: replay ? true : undefined,
    candidate: candidate && `${run}/candidate.patch`, guardian: guardian?.verdict,
    regressionGreen: guardian?.checks.includes('regression and original tests green'), propertyCases: guardian && guardian.seeds.length * 200,
    evidence: done.map(stage => `${run}/${stage}.receipt`) };
}
function inspect(id: string, job: Job, db?: DatabaseSync) {
  const run = job.run;
  let proof: ReturnType<typeof findings> | undefined;
  let invalid = false;
  try { if (run) proof = findings(id, run); } catch { invalid = true; }
  return { ...job, proof, invalid, usage: db && run ? accounting(db, run) : undefined };
}
function snapshot(s: Schedule) {
  let db: DatabaseSync | undefined;
  try {
    db = ledger(s);
    const fence = db.prepare(`SELECT count(*) uncertain,coalesce(sum(tokens),0) reserved FROM ${usageTable(db)}
      WHERE state NOT IN ('ok','settled','unsent')`).get();
    return { jobs: s.jobs.map(j => inspect(s.id, j, db)), fence };
  } catch { return { jobs: s.jobs.map(j => inspect(s.id, j)), fence: null }; }
  finally { db?.close(); }
}
export function status(s: Schedule) {
  const { jobs, fence } = snapshot(s);
  const current = jobs.find(j => j.state === 'RUNNING');
  const next = jobs.find(j => j.started === undefined && j.finished === undefined);
  const now = s.finished ?? Date.now();
  const count = (state: Job['state']) => jobs.filter(j => j.state === state).length;
  const discoveries = jobs.filter(j => j.proof?.counterexample).length;
  const activity = { scheduled: jobs.length, started: jobs.filter(j => j.started !== undefined).length,
    completed: count('COMPLETED'), pending: jobs.filter(j => j.finished === undefined).length,
    deferred: jobs.filter(j => j.deferred).length, skipped: count('SKIPPED'), blocked: count('BLOCKED'), cancelled: count('CANCELLED'),
    interrupted: jobs.filter(j => j.recoveries).length, recovered: jobs.filter(j => j.recoveries && j.state === 'COMPLETED').length };
  const sum = (key: 'requests' | 'tokens' | 'uncertain' | 'reserved') => jobs.reduce((n, j) => n + (j.usage?.[key] ?? 0), 0);
  const resources = { requests: sum('requests'), tokens: sum('tokens'), uncertain: sum('uncertain'), reserved: sum('reserved'),
    repairIntents: jobs.reduce((n, j) => n + j.repairIntents, 0), repairReceipts: jobs.filter(j => j.proof?.candidate).length,
    providerFailures: jobs.flatMap(j => j.usage?.failures ?? []), budgetDeferrals: activity.deferred };
  return { version: 1, id: s.id, mode: s.config.mode, state: s.state, start: s.start, plannedEnd: s.end, end: s.finished,
    plannedMs: s.config.durationMs, elapsedMs: Math.max(0, now - s.start), remainingMs: s.finished ? 0 : Math.max(0, s.end - now),
    currentPipeline: current?.run ?? null, stage: current?.proof?.stage ?? null, next: next ? { index: next.index, due: next.due } : null,
    activity, discoveries, uniqueDefects: Number(discoveries > 0), jobs, resources: fence ? resources : null, accountFence: fence,
    latestGuardian: jobs.findLast(j => j.proof?.guardian)?.proof?.guardian ?? null, restarts: s.restarts,
    recentEvents: s.events.slice(-12), reportAvailable: ['md','json'].every(ext => existsSync(nightFile(s.id, `morning-report.${ext}`))) };
}
export function publish(s: Schedule) {
  const view = status(s);
  publishNight(s.id, 'status.json', JSON.stringify(view));
  return view;
}
export function recommendation(mode: Schedule['config']['mode'], blocked: boolean) {
  if (blocked) return 'Review blockers and external effects before any new execution.';
  return mode === 'SIMULATED' ? 'Review fixture results only. Obtain separate authorization before genuine qualification.' :
    'Review Guardian evidence and candidates manually; no automatic publication.';
}
export function report(s: Schedule) {
  assert.ok(s.finished !== undefined);
  const view = status(s);
  const blockers = view.jobs.flatMap(j => j.invalid ? ['INVALID_EVIDENCE'] : j.failure ? [j.failure] : []);
  if (!view.accountFence || view.accountFence.uncertain) blockers.push('ACCOUNTING');
  const action = recommendation(view.mode, blockers.length > 0 || s.state !== 'COMPLETED');
  const integrity = 'One owner; completed slots are not replayed. Repair intents are not proof of completion. P1 historical runs are outside this schedule.';
  const result = { ...view, reportAvailable: true, events: s.events, blockers, action, integrity };
  const lines = [`# ${view.mode} morning report — ${view.id}`, '', `**${s.state}** | ${new Date(s.start).toISOString()} to ${new Date(s.finished).toISOString()}`,
    `Planned ${view.plannedMs} ms; elapsed ${view.elapsedMs} ms. Restarts: ${s.restarts}.`,
    `Jobs: ${Object.entries(view.activity).map(([k,v]) => `${k}: ${v}`).join(', ')}`,
    `Checkout nonnegative payable: ${view.discoveries} discoveries, ${view.uniqueDefects} unique defects.`,
    '', `## Resources (${view.mode})`, view.resources ? [
      `${view.resources.requests} confirmed requests / ${view.resources.tokens} tokens; ${view.resources.uncertain} uncertain / ${view.resources.reserved} reserved tokens.`,
      `Repair: ${view.resources.repairIntents} invocation intents, ${view.resources.repairReceipts} receipts. Budget deferrals: ${view.resources.budgetDeferrals}.`,
      `Provider failures: ${view.resources.providerFailures.join(', ') || 'none'}.`,
      `Account fence: ${view.accountFence?.uncertain} unresolved / ${view.accountFence?.reserved} reserved tokens.`].join('\n\n') : 'Accounting unavailable.',
    ...view.jobs.flatMap(j => {
      const p = j.proof;
      return ['', `## Slot ${j.index}: ${j.run ?? 'not started'} — ${j.state} / ${j.verdict ?? j.failure ?? 'no verdict'}`,
        `Attempts: ${j.attempts}; recovery events: ${j.recoveries}.`,
        `Counterexample: ${JSON.stringify(p?.counterexample ?? null)}; replays: ${JSON.stringify(p?.replays ?? null)}.`,
        `Candidate: ${p?.candidate ?? 'none recorded'}; Guardian: ${p?.guardian ?? 'no verdict'}; completed property cases: ${p?.propertyCases ?? 'unknown'}.`,
        `Regression: ${p?.baselineRed ? 'baseline red' : 'unknown'} / ${p?.regressionGreen ? 'candidate green' : 'not verified'}.`,
        `Evidence: ${p?.evidence.join(', ') || 'none verified'}.`];
    }),
    '', integrity, `Blockers: ${blockers.join(', ') || 'none'}. ${action}`, ''];
  publishNight(s.id, 'morning-report.md', lines.join('\n'));
  publishNight(s.id, 'morning-report.json', JSON.stringify(result, null, 2));
  publish(s);
  return result;
}
