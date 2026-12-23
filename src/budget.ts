import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import timers from 'node:timers/promises';
import { Observation, transportReason } from './diagnostics.ts';
import { database } from './storage.ts';

export const model = 'openai/gpt-oss-20b';
const endpoint = 'https://api.groq.com/openai/v1/chat/completions';
const minute = 60_000;
const day = minute * 1440;
export const completionAllowance = 384;
export const pipelineMs = 900_000;
const networkMs = 30_000;
// Omega starts both timers before entering our fetch, which also validates the body.
export const deadlines = { firstByteTimeoutMs: minute + networkMs + 10_000, totalTimeoutMs: 110_000 };
export const ceilings = { rpm: 4, rph: 12, rpd: 72, tpm: 4000, tpd: 120000 };

// One SQLite ledger per provider/account across runs. Reserve before sending;
// unknown outcomes keep their entire reservation and require reconciliation.
export function openLedger(storage: string) {
  const db = new DatabaseSync(storage === ':memory:' ? ':memory:' : database(storage, 'usage.sqlite'));
  db.exec(`CREATE TABLE IF NOT EXISTS usage(
    id INTEGER PRIMARY KEY, run TEXT, stage TEXT, at INTEGER, tokens INTEGER,
    state TEXT, requestsLeft INTEGER, tokensLeft INTEGER, tokenLimit INTEGER);
    CREATE TABLE IF NOT EXISTS events(
      id INTEGER PRIMARY KEY, run TEXT, stage TEXT, request TEXT, at INTEGER, event TEXT,
      reason TEXT, waitMs INTEGER, reservedRequests INTEGER, reservedTokens INTEGER,
      remainingMs INTEGER, dispatched INTEGER, actualTokens INTEGER);
    CREATE TABLE IF NOT EXISTS protocol_events(
      id INTEGER PRIMARY KEY, run TEXT, stage TEXT, request TEXT, at INTEGER, turn INTEGER, event TEXT,
      finish TEXT, calls INTEGER, tool TEXT, argumentsValid INTEGER, prompt INTEGER, completion INTEGER,
      reasoning INTEGER, allowance INTEGER, receipt INTEGER, reason TEXT, dispatched INTEGER);
    CREATE TABLE IF NOT EXISTS provider_failures(
      request TEXT PRIMARY KEY, usageId INTEGER UNIQUE, turn INTEGER NOT NULL, status INTEGER,
      providerIdHash TEXT, providerCode TEXT, actual INTEGER, quotaValid INTEGER, disposition TEXT);
    CREATE TABLE IF NOT EXISTS settlements(
      usageId INTEGER PRIMARY KEY REFERENCES usage(id), request TEXT UNIQUE NOT NULL, decidedAt INTEGER NOT NULL,
      disposition TEXT NOT NULL, evidenceHash TEXT NOT NULL, actual INTEGER, verifiedBound INTEGER);
    CREATE VIEW IF NOT EXISTS effective_usage AS
      SELECT u.id,u.run,u.stage,u.at,COALESCE(s.actual,u.tokens) AS tokens,
        CASE WHEN s.usageId IS NULL THEN u.state ELSE 'settled' END AS state,
        u.requestsLeft,u.tokensLeft,u.tokenLimit
      FROM usage u LEFT JOIN settlements s ON u.id=s.usageId AND u.state='paused'
      WHERE u.state!='unsent' AND (s.disposition IS NULL OR s.disposition!='provider-unused');
    CREATE UNIQUE INDEX IF NOT EXISTS one_request ON usage(state) WHERE state='sending'`);
  return db;
}

export class Paused extends Error {}

type Wait = { ms: number; reason: 'rpm' | 'tpm' | 'provider-tokens' };

// Entries are newest first. Drop only the oldest rows required to fit this reservation.
function minuteWait(recent: Record<string, unknown>[], upper: number, now: number): Wait | undefined {
  const latest = recent.find(row => row.tokensLeft != null);
  if (latest && Number(latest.tokensLeft) < upper) return { ms: Number(latest.at) + minute - now, reason: 'provider-tokens' };
  let tokens = upper;
  for (const [index, row] of recent.entries()) {
    tokens += Number(row.tokens);
    if (index >= ceilings.rpm - 1 || tokens > ceilings.tpm) {
      return { ms: Number(row.at) + minute - now, reason: index >= ceilings.rpm - 1 ? 'rpm' : 'tpm' };
    }
  }
}

function claim(db: DatabaseSync, run: string, stage: string, upper: number, now: number, reserved?: () => void) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const rows = db.prepare("SELECT * FROM effective_usage WHERE at > ? OR state NOT IN ('ok','settled') ORDER BY id DESC").all(now - day);
    const latest = rows.find(row => row.requestsLeft != null);
    const recent = rows.filter(r => Number(r.at) > now - minute);
    const total = (entries: typeof rows) => entries.reduce((sum, r) => sum + Number(r.tokens), upper);
    if (rows.some(r => (r.state !== 'ok' && r.state !== 'settled') || Number(r.at) > now)) throw new Paused('Request pending or quota unknown');
    if (rows.length >= ceilings.rpd || total(rows) > ceilings.tpd || latest?.requestsLeft === 0 ||
        rows.filter(r => Number(r.at) > now - 60 * minute).length >= ceilings.rph) {
      throw new Paused('Hourly or daily budget reached');
    }
    if (upper > ceilings.tpm || upper > Number(latest?.tokenLimit)) throw new Paused('Oversized request');
    const wait = minuteWait(recent, upper, now);
    if (wait) {
      db.exec('COMMIT');
      return wait;
    }
    const id = db.prepare('INSERT INTO usage(run,stage,at,tokens,state) VALUES(?,?,?,?,?)')
      .run(run, stage, now, upper, 'sending').lastInsertRowid;
    reserved?.();
    db.exec('COMMIT');
    return id;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function reserve(db: DatabaseSync, run: string, stage: string, upper: number, now: number) {
  const result = claim(db, run, stage, upper, now);
  return typeof result === 'object' ? null : result;
}

type Event = 'BUDGET_WAIT_STARTED' | 'BUDGET_WAIT_COMPLETED' | 'BUDGET_WAIT_CANCELLED' |
  'REQUEST_RESERVED' | 'REQUEST_DISPATCHED' | 'REQUEST_COMPLETED' | 'PROVIDER_TIMEOUT' | 'REQUEST_STOPPED';

function stopReason(signal: AbortSignal, overall: AbortSignal, expired: boolean) {
  if (expired || overall.reason?.name === 'TimeoutError') return 'deadline';
  if (signal.reason?.code === 'MODEL_STREAM_STALLED') return 'first-byte';
  if (signal.reason?.name === 'TimeoutError') return 'timeout';
  return signal.aborted ? 'cancelled' : null;
}

export function metered(db: DatabaseSync, run: string, stage: string, send: typeof fetch, signal: AbortSignal,
  clock = Date.now, deadline = clock() + pipelineMs, onRequest?: (id: string) => void, priorTurns: 0 | 1 = 0) {
  let attempts: number = priorTurns;
  const transport: typeof fetch = async (url, init) => {
    const caller = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
    let end = Math.min(deadline, clock() + deadlines.firstByteTimeoutMs);
    assert.equal(String(url), endpoint);
    assert.ok(++attempts <= 2 && init?.method === 'POST' && typeof init.body === 'string');
    const body = JSON.parse(init.body);
    assert.ok(body.model === model && !body.stream && !body.models);
    const payload = JSON.stringify({ ...body, max_tokens: completionAllowance });
    // Admission estimate only: the provider's chat template is not locally bounded.
    const upper = Buffer.byteLength(payload) + 256 + completionAllowance;
    const request = randomUUID();
    onRequest?.(request);
    let dispatched = false;
    let waiting: Wait | undefined;
    let active = caller;
    const observation = new Observation();
    const turn = attempts;
    let id: number | bigint | undefined;
    // Only closed labels and numeric metadata cross this boundary, never exception text or payloads.
    function event(name: Event, reason: string | null = null, actual: number | null = null) {
      const now = clock();
      db.prepare(`INSERT INTO events(run,stage,request,at,event,reason,waitMs,reservedRequests,
        reservedTokens,remainingMs,dispatched,actualTokens) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(run, stage, request, now, name, reason, waiting?.ms ?? 0, 1, upper,
          Math.max(0, end - now), Number(dispatched), actual);
    }
    function check() {
      active.throwIfAborted();
      if (clock() >= end) throw new Paused('Deadline expired');
    }
    const take = () => claim(db, run, stage, upper, clock(), () => event('REQUEST_RESERVED'));
    async function acquire() {
      check();
      let result = take();
      if (typeof result === 'object') {
        waiting = result;
        event('BUDGET_WAIT_STARTED', waiting.reason);
        if (clock() + waiting.ms >= end) throw new Paused('Insufficient deadline');
        await timers.setTimeout(waiting.ms, undefined, { signal: caller });
        check();
        event('BUDGET_WAIT_COMPLETED', waiting.reason);
        waiting = undefined;
        result = take();
        if (typeof result === 'object') throw new Paused('Minute capacity changed');
      }
      return result;
    }
    try {
      id = await acquire();
      check();
      const now = clock();
      end = Math.min(end, now + networkMs);
      active = AbortSignal.any([caller, AbortSignal.timeout(Math.max(0, end - now))]);
      check();
      dispatched = true;
      observation.reason = 'transport';
      // Record the dispatch boundary even if the transport throws synchronously.
      event('REQUEST_DISPATCHED');
      const response = await send(endpoint, { ...init, body: payload, redirect: 'error', signal: active });
      const usage = await observation.inspect(response, model);
      check();
      const charged = usage.charged;
      observation.reason = 'reservation-exceeded';
      assert.ok(charged <= upper);
      observation.reason = 'accounting';
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('UPDATE usage SET at=?, tokens=?, requestsLeft=?, tokensLeft=?, tokenLimit=?, state=? WHERE id=?')
          .run(clock(), charged, usage.requests, usage.tokens, usage.limit, 'ok', id);
        event('REQUEST_COMPLETED', null, charged);
        db.exec('COMMIT');
      } catch (failure) {
        db.exec('ROLLBACK');
        throw failure;
      }
      return response;
    } catch (error) {
      const reason = stopReason(active, signal, clock() + (waiting?.ms ?? 0) >= end && !active.aborted) ??
        (observation.reason === 'transport' ? transportReason(error) : observation.reason);
      const { status, providerIdHash, providerCode, actual, quotaValid } = observation;
      const disposition = !dispatched ? 'unsent' : actual === null ? 'unknown' : 'measured';
      db.exec('BEGIN IMMEDIATE');
      try {
        if (id !== undefined) {
          db.prepare("UPDATE usage SET tokens=?,state=? WHERE id=? AND state='sending'")
            .run(actual ?? upper, dispatched ? 'paused' : 'unsent', id);
        }
        db.prepare('INSERT INTO provider_failures VALUES(?,?,?,?,?,?,?,?,?)').run(request, id ?? null,
          turn, status, providerIdHash, providerCode, actual, actual === null ? null : Number(quotaValid), disposition);
        if (waiting) event('BUDGET_WAIT_CANCELLED', reason);
        else if (dispatched && ['first-byte', 'timeout', 'deadline', 'network-timeout'].includes(reason)) event('PROVIDER_TIMEOUT', reason);
        else event('REQUEST_STOPPED', reason, actual);
        db.exec('COMMIT');
      } catch (failure) {
        db.exec('ROLLBACK');
        throw failure;
      }
      throw new Paused('Provider paused; verify availability before resuming');
    }
  };
  return transport;
}
