import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ceilings, openLedger } from './budget.ts';
import type { Mode, Verdict } from './contracts.ts';
import { hash } from './discovery.ts';
import { database, night, nightFile, publishNight } from './storage.ts';

export const simulated = { mode: 'SIMULATED', durationMs: 120000, intervalMs: 10000, count: 2 } as const;
export const overnight = { mode: 'DEMO_LIVE', durationMs: 21600000, intervalMs: 3900000, count: 6 } as const;
export interface Config { mode: Mode; durationMs: number; intervalMs: number; count: number }
export function validate(config: Config) {
  const { mode, durationMs, intervalMs, count } = config;
  assert.deepEqual(config, { mode, durationMs, intervalMs, count });
  assert.ok(mode === 'SIMULATED' || mode === 'DEMO_LIVE');
  assert.ok([durationMs, intervalMs, count].every(Number.isSafeInteger));
  assert.ok(count >= 1 && count <= 6 && durationMs > 0 && durationMs <= overnight.durationMs);
  assert.ok(intervalMs >= (mode === 'SIMULATED' ? 1 : overnight.intervalMs) && intervalMs <= overnight.durationMs);
  assert.ok((count - 1) * intervalMs < durationMs);
  if (mode === 'DEMO_LIVE') assert.deepEqual(config, overnight);
}
export type State = 'SCHEDULED' | 'WAITING' | 'RUNNING' | 'COMPLETED' | 'DEFERRED' | 'SKIPPED' | 'BLOCKED' | 'INTERRUPTED' | 'CANCELLED';
export interface Job {
  index: number; due: number; state: State; started?: number; finished?: number; run?: string;
  verdict?: Verdict; attempts: number; recoveries: number; repairIntents: number; deferred?: boolean;
  failure?: 'ACCOUNTING' | 'WINDOW' | 'MISSED' | 'UNSAFE' | 'PIPELINE' | 'CANCELLED' | 'BUDGET';
}
export interface Schedule {
  id: string; config: Config; start: number; end: number; finished?: number; state: State; jobs: Job[];
  events: { at: number; state: State; job?: number }[]; restarts: number;
}
export function create(config: Config): Schedule {
  validate(config);
  const id = basename(night());
  if (config.mode === 'SIMULATED') openLedger(night(id)).close();
  const start = Date.now();
  const jobs = Array.from({ length: config.count }, (_, index): Job => ({ index, due: start + config.intervalMs * index,
    state: 'SCHEDULED', attempts: 0, recoveries: 0, repairIntents: 0 }));
  const s: Schedule = { id, config: { ...config }, start, end: start + config.durationMs, state: 'SCHEDULED', jobs, events: [], restarts: 0 };
  persist(s);
  return s;
}
export function persist(s: Schedule) {
  const json = JSON.stringify(s);
  publishNight(s.id, 'state.json', JSON.stringify({ json, digest: hash(json) }));
}
export function loadNight(id: string): Schedule {
  const { json, digest } = JSON.parse(readFileSync(nightFile(id, 'state.json'), 'utf8'));
  assert.equal(hash(json), digest);
  const s: Schedule = JSON.parse(json);
  assert.equal(s.id, id);
  validate(s.config);
  assert.equal(s.end, s.start + s.config.durationMs);
  assert.equal(s.jobs.length, s.config.count);
  s.jobs.forEach((job, i) => {
    assert.equal(job.index, i);
    assert.equal(job.due, s.start + i * s.config.intervalMs);
    if (job.run !== undefined) assert.match(job.run, /^run-[A-Za-z0-9]{6}$/);
  });
  return s;
}

// A dedicated SQLite writer lock, not a timestamp lease. The OS drops it on process death.
// Never hold a transaction on Omega or accounting while waiting or running a pipeline.
export function own(id: string, live = false) {
  const db = new DatabaseSync(nightFile(id, live ? 'live.sqlite' : 'owner.sqlite'));
  try {
    db.exec('BEGIN IMMEDIATE');
    return () => db.close();
  } catch (error) { db.close(); throw error; }
}
export function ledger(s: Schedule) {
  return new DatabaseSync(database(s.config.mode === 'SIMULATED' ? night(s.id) : 'live', 'usage.sqlite'), { readOnly: true });
}
export function usageTable(db: DatabaseSync) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='effective_usage'").get() ? 'effective_usage' : 'usage';
}
// Budget for a whole pipeline at the largest admissible request size. The actual
// transport still reserves each payload, paces minute limits and checks provider headers.
export function admission(db: DatabaseSync, now: number, run?: string) {
  const rows = db.prepare(`SELECT * FROM ${usageTable(db)} WHERE state!='unsent' AND
    (at > ? OR state NOT IN ('ok','settled')) ORDER BY id DESC`).all(now - 86400000);
  if (rows.some(r => !['ok', 'settled'].includes(String(r.state)) || Number(r.at) > now)) return 'BLOCKED';
  const recent = rows.filter(r => Number(r.at) > now - 60000);
  const tokens = (list: typeof rows) => list.reduce((n, r) => n + Number(r.tokens), 0);
  const last = rows.find(r => r.requestsLeft != null);
  const minute = recent.find(r => r.tokensLeft != null);
  const requests = 8 - rows.filter(row => run && row.run === run).length;
  assert.ok(requests >= 0);
  if (!requests) return 'READY';
  if (rows.length + requests > ceilings.rpd || tokens(rows) + requests * ceilings.tpm > ceilings.tpd ||
      rows.filter(r => Number(r.at) > now - 3600000).length + requests > ceilings.rph ||
      Number(last?.requestsLeft) < requests || recent.length >= ceilings.rpm || tokens(recent) > 0 ||
      Number(minute?.tokensLeft) < ceilings.tpm) return 'DEFERRED';
  return 'READY';
}
