import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ceilings, model } from '../budget.ts';
import { decisions, protocolVersion, stages, type Mode, type Stage, type Verdict } from '../contracts.ts';
import { admission, usageTable } from '../night.ts';
import type {
  ActivePhase,
  AgentVisualState,
  DefectEvidenceView,
  GuardianEvidenceView,
  MilestoneEvent,
  MorningReportView,
  NightScheduleView,
  NightSlotView,
  RepairEvidenceView,
  ResourceMonitorView,
  RunDetail,
  RunSummary,
  SanitizedDiagnostic,
  StageEvidenceStatus,
  SystemHealthView,
} from './contracts.ts';

const runIdPattern = /^run-[A-Za-z0-9]{6}$/;
const nightIdPattern = /^night-[A-Za-z0-9]{6}$/;
const allowedRejections = new Set([
  'declined',
  'missing-content',
  'unsupported-representation',
  'invalid-json',
  'invalid-structure',
  'missing-decision',
  'unexpected-properties',
  'duplicate-decision',
  'invalid-decision-type',
  'unknown-decision',
  'wrong-specialist',
  'invalid-ack',
  'provider-refusal',
  'incomplete-response',
  'unexpected-tool',
  'validation-error',
]);
const allowedFailureReasons = new Set([
  'authentication', 'permission', 'invalid-request', 'rate-limit', 'http-timeout', 'upstream', 'http-other',
  'invalid-encoding', 'invalid-json', 'invalid-structure', 'missing-usage', 'invalid-usage', 'missing-quota',
  'invalid-quota', 'reservation-exceeded', 'accounting', 'deadline', 'first-byte', 'timeout', 'cancelled',
  'network-timeout', 'connection', 'unknown-transport', 'other',
]);
const supportedProtocols = new Set([protocolVersion, 'checkout-v1', 'checkout-v1-fixture']);

export function sha256(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

export function isValidRunId(id: string) {
  return runIdPattern.test(id);
}

export function isValidNightId(id: string) {
  return nightIdPattern.test(id);
}

function assertSafeDirectory(path: string) {
  const resolved = resolve(path);
  const direct = lstatSync(resolved);
  const canonical = realpathSync.native(resolved);
  if (!direct.isDirectory() || canonical !== resolved) {
    throw Error('Unsafe directory');
  }
  return canonical;
}

function assertSafeFile(path: string, maxBytes = 262_144) {
  const resolved = resolve(path);
  const info = lstatSync(resolved);
  const canonical = realpathSync.native(resolved);
  if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes || canonical !== resolved) {
    throw Error('Unsafe file');
  }
  return canonical;
}

function readSafeUtf8(path: string, maxBytes = 262_144) {
  const canonical = assertSafeFile(path, maxBytes);
  return readFileSync(canonical, 'utf8');
}

function verifySidecarsSafe(sqlitePath: string) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = `${sqlitePath}${suffix}`;
    if (existsSync(sidecar)) {
      const info = lstatSync(sidecar);
      if (!info.isFile() || info.nlink !== 1 || realpathSync.native(sidecar) !== resolve(sidecar)) {
        throw Error('Unsafe SQLite sidecar');
      }
    }
  }
}

function openReadOnlyLedger(path: string) {
  const canonical = assertSafeFile(path, 50 * 1024 * 1024);
  verifySidecarsSafe(canonical);
  const db = new DatabaseSync(canonical, { readOnly: true });
  db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 150;');
  return db;
}

// Historical Omega databases are only opened when closed and safe to read immutably
// (no WAL file, or zero-byte WAL file). Active/non-empty WAL databases are never
// opened via immutable mode and never touched in a way that creates or updates sidecars.
function openClosedImmutableOmega(path: string): DatabaseSync | null {
  const canonical = assertSafeFile(path, 50 * 1024 * 1024);
  verifySidecarsSafe(canonical);
  const walPath = `${canonical}-wal`;
  if (existsSync(walPath)) {
    const walInfo = lstatSync(walPath);
    if (walInfo.size > 0) return null;
  }
  const uri = new URL(`file:///${canonical.replaceAll('\\', '/')}?mode=ro&immutable=1`).href;
  const db = new DatabaseSync(uri, { readOnly: true });
  db.exec('PRAGMA query_only = ON;');
  return db;
}

function parseEnvelope(raw: string): { data: Record<string, unknown> | null; integrityValid: boolean } {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { data: null, integrityValid: false };
    }
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.json === 'string' && typeof obj.digest === 'string') {
      const valid = sha256(obj.json) === obj.digest;
      if (!valid) return { data: null, integrityValid: false };
      const inner = JSON.parse(obj.json) as unknown;
      if (!inner || typeof inner !== 'object' || Array.isArray(inner)) {
        return { data: null, integrityValid: false };
      }
      return { data: inner as Record<string, unknown>, integrityValid: true };
    }
    return { data: obj, integrityValid: true };
  } catch {
    return { data: null, integrityValid: false };
  }
}

export function resolveTrustedEvidenceRoot(explicitRoot?: string): string {
  if (explicitRoot) {
    return assertSafeDirectory(resolve(explicitRoot));
  }
  const envRoot = process.env.CHAOSLAB_EVIDENCE_ROOT?.trim();
  if (envRoot) {
    return assertSafeDirectory(resolve(envRoot));
  }
  const localRoot = assertSafeDirectory(resolve(import.meta.dirname, '../..'));
  const localLedger = join(localRoot, '.chaoslab', 'p1', 'usage.sqlite');
  if (existsSync(localLedger)) return localRoot;
  if (basename(dirname(localRoot)) === '.chaoslab') {
    const parentCandidate = resolve(localRoot, '../..');
    if (existsSync(join(parentCandidate, '.chaoslab'))) {
      return assertSafeDirectory(parentCandidate);
    }
  }
  return localRoot;
}

function sanitizePatchText(raw: string): string {
  return raw
    .split(/\r?\n/)
    .map(line => {
      if (/^(?:---|\+\+\+) /.test(line)) {
        return line.replace(/[A-Za-z]:\\[^\s]+|\/Users\/[^\s]+/g, '<redacted-path>');
      }
      return line;
    })
    .join('\n');
}

function sanitizeDiagnosticError(errorField: unknown): SanitizedDiagnostic | null {
  if (typeof errorField !== 'string') return null;
  try {
    const parsed = JSON.parse(errorField) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (typeof parsed.category !== 'string' || !allowedRejections.has(parsed.category)) {
      return { stage: 'unknown', phase: 'unknown', category: 'unstructured-or-redacted', representation: 'unknown', redacted: true };
    }
    const stage = typeof parsed.stage === 'string' && stages.includes(parsed.stage as Stage) ? parsed.stage : 'unknown';
    const phase = parsed.phase === 'decision' || parsed.phase === 'ack' ? parsed.phase : 'unknown';
    const representation = typeof parsed.representation === 'string' && parsed.representation.length <= 32
      ? parsed.representation : 'unknown';
    return {
      stage,
      phase,
      category: parsed.category,
      representation,
      ...(typeof parsed.length === 'number' && Number.isInteger(parsed.length) && parsed.length >= 0 ? { length: parsed.length } : {}),
      ...(typeof parsed.runId === 'string' && /^durable_run_[a-f0-9-]{36}$/.test(parsed.runId) ? { runId: parsed.runId } : {}),
      ...(typeof parsed.requestId === 'string' && /^[a-f0-9-]{36}$/.test(parsed.requestId) ? { requestId: parsed.requestId } : {}),
      ...(typeof parsed.at === 'number' && Number.isSafeInteger(parsed.at) ? { at: parsed.at } : {}),
    };
  } catch {
    return { stage: 'unknown', phase: 'unknown', category: 'unstructured-or-redacted', representation: 'unknown', redacted: true };
  }
}

interface LedgerRunAggregate {
  requests: number;
  tokens: number;
  failures: string[];
  firstAt: number | null;
  lastAt: number | null;
}

export class ChaosLabEvidenceReader {
  private readonly root: string;
  private cachedRunsKey = '';
  private cachedRuns: RunSummary[] = [];
  private cachedRunsAt = 0;
  private cachedIntegrity: SystemHealthView['ledgerIntegrity'] = 'unavailable';
  private cachedIntegrityAt = 0;
  private readonly runCacheTtlMs: number;

  constructor(explicitRoot?: string, runCacheTtlMs = 60_000) {
    this.root = resolveTrustedEvidenceRoot(explicitRoot);
    this.runCacheTtlMs = runCacheTtlMs;
  }

  getRoot(): string {
    return this.root;
  }

  getRootLabel(): string {
    return basename(this.root) || 'chaoslab-ai';
  }

  private getPrivateDirs() {
    const privateDir = join(this.root, '.chaoslab');
    if (!existsSync(privateDir)) return { privateDir: null, p1Dir: null, p2Dir: null };
    const safePrivate = assertSafeDirectory(privateDir);
    const p1 = join(safePrivate, 'p1');
    const p2 = join(safePrivate, 'p2');
    return {
      privateDir: safePrivate,
      p1Dir: existsSync(p1) ? assertSafeDirectory(p1) : null,
      p2Dir: existsSync(p2) ? assertSafeDirectory(p2) : null,
    };
  }

  private readLedgerRunMap(ledgerDb: DatabaseSync | null): Map<string, LedgerRunAggregate> {
    const map = new Map<string, LedgerRunAggregate>();
    if (!ledgerDb) return map;
    try {
      const table = usageTable(ledgerDb);
      const usageRows = ledgerDb.prepare(`SELECT run, at, tokens, state FROM ${table} WHERE state != 'unsent'`).all() as Record<string, unknown>[];
      for (const row of usageRows) {
        if (typeof row.run !== 'string') continue;
        const entry = map.get(row.run) ?? { requests: 0, tokens: 0, failures: [], firstAt: null, lastAt: null };
        entry.requests += 1;
        entry.tokens += Number(row.tokens) || 0;
        const at = Number(row.at);
        if (Number.isSafeInteger(at) && at > 0) {
          entry.firstAt = entry.firstAt === null ? at : Math.min(entry.firstAt, at);
          entry.lastAt = entry.lastAt === null ? at : Math.max(entry.lastAt, at);
        }
        map.set(row.run, entry);
      }
      const failRows = ledgerDb.prepare("SELECT run, reason FROM events WHERE event IN ('PROVIDER_TIMEOUT','REQUEST_STOPPED')").all() as Record<string, unknown>[];
      for (const row of failRows) {
        if (typeof row.run !== 'string') continue;
        const entry = map.get(row.run);
        if (!entry) continue;
        const r = typeof row.reason === 'string' && allowedFailureReasons.has(row.reason) ? row.reason : 'other';
        entry.failures.push(r);
      }
    } catch {
      return new Map();
    }
    return map;
  }

  private openProductionLedger(): { db: DatabaseSync | null; readable: boolean; error: string | null } {
    const { p1Dir } = this.getPrivateDirs();
    if (!p1Dir) return { db: null, readable: false, error: 'P1 directory unavailable' };
    const ledgerPath = join(p1Dir, 'usage.sqlite');
    if (!existsSync(ledgerPath)) return { db: null, readable: false, error: 'Production ledger not found' };
    try {
      return { db: openReadOnlyLedger(ledgerPath), readable: true, error: null };
    } catch {
      return { db: null, readable: false, error: 'Ledger unavailable or unsafe' };
    }
  }

  private unavailableResources(): ResourceMonitorView {
    return {
      available: false,
      source: '.chaoslab/p1/usage.sqlite',
      model,
      ceilings,
      admission: 'UNAVAILABLE',
      rollingMinute: { requests: 0, tokens: 0 },
      rollingHour: { requests: 0, tokens: 0 },
      rollingDay: { requests: 0, tokens: 0, remainingRequests: ceilings.rpd },
      lifetime: {
        accountedRequests: 0, successfulRequests: 0, successfulTokens: 0, settledFailures: 0,
        settledFailureTokens: 0, effectiveTokens: 0, outstandingReservations: 0, unresolvedRequests: 0,
        reservedTokens: 0, settlements: 0, accountingEvents: 0, protocolEvents: 0, providerFailures: 0,
      },
      historicalProviderQuota: {
        observedAt: null,
        requestsLeft: null,
        tokensLeft: null,
        tokenLimit: null,
        note: 'Accounting ledger temporarily unavailable.',
      },
    };
  }

  readResources(now = Date.now()): ResourceMonitorView {
    const { db, readable } = this.openProductionLedger();
    if (!db || !readable) {
      return this.unavailableResources();
    }
    try {
      const table = usageTable(db);
      const effectiveRows = db.prepare(`SELECT id, run, stage, at, tokens, state, requestsLeft, tokensLeft, tokenLimit FROM ${table} ORDER BY id DESC`).all() as Record<string, unknown>[];
      const minute = 60_000;
      const hour = 60 * minute;
      const day = 24 * hour;
      const rowsDay = effectiveRows.filter(r => Number(r.at) > now - day);
      const rowsHour = rowsDay.filter(r => Number(r.at) > now - hour);
      const rowsMin = rowsDay.filter(r => Number(r.at) > now - minute);
      const sumTokens = (list: Record<string, unknown>[]) => list.reduce((acc, r) => acc + (Number(r.tokens) || 0), 0);
      const okRows = effectiveRows.filter(r => r.state === 'ok');
      const settledRows = effectiveRows.filter(r => r.state === 'settled');
      const unresolvedRows = effectiveRows.filter(r => r.state !== 'ok' && r.state !== 'settled');
      const sendingCount = Number((db.prepare("SELECT count(*) n FROM usage WHERE state='sending'").get() as Record<string, unknown>)?.n ?? 0);
      const settlementsCount = Number((db.prepare('SELECT count(*) n FROM settlements').get() as Record<string, unknown>)?.n ?? 0);
      const eventsCount = Number((db.prepare('SELECT count(*) n FROM events').get() as Record<string, unknown>)?.n ?? 0);
      const protocolCount = Number((db.prepare('SELECT count(*) n FROM protocol_events').get() as Record<string, unknown>)?.n ?? 0);
      const failureCount = Number((db.prepare('SELECT count(*) n FROM provider_failures').get() as Record<string, unknown>)?.n ?? 0);
      const latestQuota = effectiveRows.find(r => r.requestsLeft != null && r.tokensLeft != null);
      let adm: ResourceMonitorView['admission'] = 'UNAVAILABLE';
      try {
        adm = admission(db, now);
      } catch {
        adm = 'UNAVAILABLE';
      }
      return {
        available: true,
        source: '.chaoslab/p1/usage.sqlite',
        model,
        ceilings,
        admission: adm,
        rollingMinute: { requests: rowsMin.length, tokens: sumTokens(rowsMin) },
        rollingHour: { requests: rowsHour.length, tokens: sumTokens(rowsHour) },
        rollingDay: {
          requests: rowsDay.length,
          tokens: sumTokens(rowsDay),
          remainingRequests: Math.max(0, ceilings.rpd - rowsDay.length),
        },
        lifetime: {
          accountedRequests: effectiveRows.length,
          successfulRequests: okRows.length,
          successfulTokens: sumTokens(okRows),
          settledFailures: settledRows.length,
          settledFailureTokens: sumTokens(settledRows),
          effectiveTokens: sumTokens(effectiveRows),
          outstandingReservations: sendingCount,
          unresolvedRequests: unresolvedRows.length,
          reservedTokens: sumTokens(unresolvedRows),
          settlements: settlementsCount,
          accountingEvents: eventsCount,
          protocolEvents: protocolCount,
          providerFailures: failureCount,
        },
        historicalProviderQuota: {
          observedAt: latestQuota && Number.isSafeInteger(Number(latestQuota.at))
            ? new Date(Number(latestQuota.at)).toISOString()
            : null,
          requestsLeft: latestQuota?.requestsLeft != null ? Number(latestQuota.requestsLeft) : null,
          tokensLeft: latestQuota?.tokensLeft != null ? Number(latestQuota.tokensLeft) : null,
          tokenLimit: latestQuota?.tokenLimit != null ? Number(latestQuota.tokenLimit) : null,
          note: 'Historical header snapshot only; does not establish live provider quota or Tirion credits.',
        },
      };
    } catch {
      return this.unavailableResources();
    } finally {
      db.close();
    }
  }

  private resolveRunDirectory(runId: string): { dir: string; scheduleId: string | null } | null {
    if (!isValidRunId(runId)) return null;
    const { p1Dir, p2Dir } = this.getPrivateDirs();
    if (p1Dir) {
      const candidate = join(p1Dir, runId);
      if (existsSync(candidate)) {
        return { dir: assertSafeDirectory(candidate), scheduleId: null };
      }
    }
    if (p2Dir) {
      for (const entry of readdirSync(p2Dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !isValidNightId(entry.name)) continue;
        const nightDir = assertSafeDirectory(join(p2Dir, entry.name));
        const candidate = join(nightDir, runId);
        if (existsSync(candidate)) {
          return { dir: assertSafeDirectory(candidate), scheduleId: entry.name };
        }
      }
    }
    return null;
  }

  private readJsonSealed(path: string, maxBytes = 262_144) {
    if (!existsSync(path)) return { present: false, data: null, integrityValid: true, raw: null as string | null };
    try {
      const raw = readSafeUtf8(path, maxBytes);
      const parsed = parseEnvelope(raw);
      return { present: true, data: parsed.data, integrityValid: parsed.integrityValid, raw };
    } catch {
      return { present: true, data: null, integrityValid: false, raw: null };
    }
  }

  private extractJournalTimestamps(dir: string): { startedAt: string | null; endedAt: string | null } {
    const journalPath = join(dir, 'journal.json');
    if (!existsSync(journalPath)) return { startedAt: null, endedAt: null };
    try {
      const text = readSafeUtf8(journalPath, 512_000);
      let startedAt: string | null = null;
      let endedAt: string | null = null;
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as Record<string, unknown>;
          const c = typeof rec.createdAt === 'string' ? rec.createdAt : null;
          const u = typeof rec.updatedAt === 'string' ? rec.updatedAt : null;
          if (c && (!startedAt || c < startedAt)) startedAt = c;
          if (u && (!endedAt || u > endedAt)) endedAt = u;
        } catch {
          continue;
        }
      }
      return { startedAt, endedAt };
    } catch {
      return { startedAt: null, endedAt: null };
    }
  }

  private extractOmegaInfo(dir: string, allowDbDiagnostic: boolean) {
    const journalTimes = this.extractJournalTimestamps(dir);
    const dbPath = join(dir, 'omega.sqlite');
    const empty = {
      startedAt: journalTimes.startedAt,
      endedAt: journalTimes.endedAt,
      runsByAgent: new Map<string, { id: string; status: string; startedAt: string | null; endedAt: string | null }[]>(),
      diagnostic: null as SanitizedDiagnostic | null,
    };
    const closed = existsSync(join(dir, 'status.json')) || existsSync(join(dir, 'complete'));
    if (!allowDbDiagnostic || !closed || !existsSync(dbPath)) {
      return empty;
    }
    let db: DatabaseSync | null = null;
    try {
      db = openClosedImmutableOmega(dbPath);
      if (!db) return empty;
      const rows = db.prepare('SELECT id, agent_id, status, created_at, started_at, ended_at, payload_json FROM omega_durable_runs ORDER BY created_at ASC').all() as Record<string, unknown>[];
      const runsByAgent = new Map<string, { id: string; status: string; startedAt: string | null; endedAt: string | null }[]>();
      let startedAt = journalTimes.startedAt;
      let endedAt = journalTimes.endedAt;
      let diagnostic: SanitizedDiagnostic | null = null;
      for (const row of rows) {
        const agentId = typeof row.agent_id === 'string' ? row.agent_id.toLowerCase() : 'unknown';
        const s = typeof row.started_at === 'string' ? row.started_at : (typeof row.created_at === 'string' ? row.created_at : null);
        const e = typeof row.ended_at === 'string' ? row.ended_at : null;
        if (s && (!startedAt || s < startedAt)) startedAt = s;
        if (e && (!endedAt || e > endedAt)) endedAt = e;
        const list = runsByAgent.get(agentId) ?? [];
        list.push({ id: String(row.id), status: String(row.status), startedAt: s, endedAt: e });
        runsByAgent.set(agentId, list);
        if (row.status === 'failed' && !diagnostic && typeof row.payload_json === 'string') {
          try {
            const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
            diagnostic = sanitizeDiagnosticError(payload.error);
          } catch {
            diagnostic = { stage: 'unknown', phase: 'unknown', category: 'unstructured-or-redacted', representation: 'unknown', redacted: true };
          }
        }
      }
      return { startedAt, endedAt, runsByAgent, diagnostic };
    } catch {
      return empty;
    } finally {
      db?.close();
    }
  }

  private summarizeRunDir(
    dir: string,
    runId: string,
    scheduleId: string | null,
    ledgerMap: Map<string, LedgerRunAggregate>,
    activeRunningPipeline: string | null,
    includeOmegaTimestamps = true,
  ): RunSummary | null {
    let dirStat;
    try {
      dirStat = lstatSync(dir);
    } catch {
      return null;
    }
    const manifestRes = this.readJsonSealed(join(dir, 'manifest.json'));
    const statusRes = this.readJsonSealed(join(dir, 'status.json'));
    if (!manifestRes.present && !statusRes.present) return null;
    const manifest = manifestRes.data;
    const status = statusRes.data;
    const version = typeof manifest?.version === 'string' ? manifest.version : 'unknown';
    const supported = supportedProtocols.has(version);
    const mode: Mode | 'UNKNOWN' = (status?.mode === 'DEMO_LIVE' || manifest?.mode === 'DEMO_LIVE')
      ? 'DEMO_LIVE'
      : (status?.mode === 'SIMULATED' || manifest?.mode === 'SIMULATED')
        ? 'SIMULATED'
        : 'UNKNOWN';

    const completed: Stage[] = Array.isArray(status?.completed)
      ? status.completed.filter((s): s is Stage => stages.includes(s as Stage))
      : stages.filter(stage => existsSync(join(dir, `${stage}.receipt`)));

    const isRunning = activeRunningPipeline === runId || (!statusRes.present && existsSync(join(dir, 'manifest.json')) && !existsSync(join(dir, 'complete')));
    let verdict: RunSummary['verdict'] = 'UNKNOWN';
    if (!supported) verdict = 'UNKNOWN';
    else if (status?.verdict === 'LOCAL_PASS' || status?.verdict === 'REJECTED' || status?.verdict === 'BLOCKED' || status?.verdict === 'NEEDS_REVIEW') {
      verdict = status.verdict;
    } else if (isRunning) {
      verdict = 'RUNNING';
    }

    const { stage: activeStage, phase: activePhase, hasBlockedStage } = this.inferActiveStage(dir, version, supported, completed, verdict, isRunning);

    const guardianRes = this.readJsonSealed(join(dir, 'Guardian.json'));
    const repairPresent = existsSync(join(dir, 'Repair.receipt'));
    const seeds = Array.isArray(guardianRes.data?.seeds) ? guardianRes.data.seeds : null;
    const propertyCases = guardianRes.integrityValid && seeds ? seeds.length * 200 : null;

    let ledgerEntry = ledgerMap.get(runId);
    if (!ledgerEntry) {
      const localUsage = join(dir, 'usage.sqlite');
      if (existsSync(localUsage)) {
        try {
          const db = openReadOnlyLedger(localUsage);
          try {
            ledgerEntry = this.readLedgerRunMap(db).get(runId);
          } finally {
            db.close();
          }
        } catch {
          ledgerEntry = undefined;
        }
      }
    }

    const needTimestamps = includeOmegaTimestamps || mode === 'DEMO_LIVE' || isRunning;
    // Never open omega.sqlite during list scans; rely on journal.json and usage.sqlite timestamps.
    const omegaInfo = needTimestamps
      ? this.extractOmegaInfo(dir, false)
      : { startedAt: null, endedAt: null, runsByAgent: new Map(), diagnostic: null };
    const startedMs = ledgerEntry?.firstAt ?? (omegaInfo.startedAt ? Date.parse(omegaInfo.startedAt) : Number.NaN);
    const endedMs = ledgerEntry?.lastAt ?? (omegaInfo.endedAt ? Date.parse(omegaInfo.endedAt) : Number.NaN);
    const startedAt = omegaInfo.startedAt ?? (Number.isFinite(startedMs) ? new Date(startedMs).toISOString() : null);
    const endedAt = omegaInfo.endedAt ?? (Number.isFinite(endedMs) ? new Date(endedMs).toISOString() : null);
    const durationMs = startedAt && endedAt ? Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)) : null;
    const sortOrderMs = Number.isFinite(startedMs) ? startedMs : dirStat.mtimeMs;

    return {
      run: runId,
      scheduleId: typeof manifest?.schedule === 'string' ? manifest.schedule : scheduleId,
      jobIndex: typeof manifest?.job === 'number' ? manifest.job : null,
      mode,
      protocolVersion: version,
      supported,
      verdict,
      completed,
      activeStage,
      activePhase,
      startedAt,
      endedAt,
      durationMs,
      sortOrderMs,
      requests: ledgerEntry?.requests ?? null,
      tokens: ledgerEntry?.tokens ?? null,
      repairCount: repairPresent ? 1 : 0,
      propertyCases,
      integrityValid: manifestRes.integrityValid && statusRes.integrityValid && guardianRes.integrityValid,
      hasBlockedStage,
    };
  }

  private inferActiveStage(
    dir: string,
    version: string,
    supported: boolean,
    completed: Stage[],
    verdict: RunSummary['verdict'],
    isRunning: boolean,
  ): { stage: Stage | null; phase: ActivePhase; hasBlockedStage: boolean } {
    if (!supported) return { stage: null, phase: 'unknown', hasBlockedStage: false };
    const isV2 = version === protocolVersion;
    const nextStage = stages.find(s => !completed.includes(s)) ?? null;
    if (!nextStage) {
      return { stage: null, phase: verdict === 'LOCAL_PASS' ? 'completed' : 'idle', hasBlockedStage: false };
    }
    const has = (ext: string) => existsSync(join(dir, `${nextStage}.${ext}`));
    if (isRunning) {
      let phase: ActivePhase = 'unknown';
      if (isV2) {
        if (has('ack.intent')) phase = 'ack-requested';
        else if (has('tool.json')) phase = 'capability-completed';
        else if (has('intent')) phase = 'capability-executing';
        else if (has('decision')) phase = 'decision-validated';
        else if (has('decision.intent')) phase = 'decision-requested';
      } else {
        if (has('tool.json')) phase = 'capability-completed';
        else if (has('intent')) phase = 'capability-executing';
      }
      return { stage: nextStage, phase, hasBlockedStage: false };
    }
    const touchedNext = isV2
      ? has('decision.intent') || has('decision') || has('intent') || has('tool.json') || has('ack.intent')
      : has('intent') || has('tool.json');
    const blocked = verdict === 'BLOCKED' || verdict === 'REJECTED' || verdict === 'NEEDS_REVIEW';
    return {
      stage: touchedNext || blocked ? nextStage : null,
      phase: blocked ? 'blocked' : 'idle',
      hasBlockedStage: blocked && (touchedNext || completed.length < stages.length),
    };
  }

  listNights(ledgerDb: DatabaseSync | null = null): NightScheduleView[] {
    const { p2Dir } = this.getPrivateDirs();
    if (!p2Dir) return [];
    const ownDb = ledgerDb ? null : this.openProductionLedger().db;
    const db = ledgerDb ?? ownDb;
    const ledgerMap = this.readLedgerRunMap(db);
    try {
      const nights: NightScheduleView[] = [];
      for (const entry of readdirSync(p2Dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !isValidNightId(entry.name)) continue;
        const nightDir = assertSafeDirectory(join(p2Dir, entry.name));
        const view = this.readNightDir(nightDir, entry.name, ledgerMap);
        if (view) nights.push(view);
      }
      return nights.sort((a, b) => b.start - a.start);
    } finally {
      ownDb?.close();
    }
  }

  private readNightDir(nightDir: string, id: string, ledgerMap: Map<string, LedgerRunAggregate>): NightScheduleView | null {
    const stateRes = this.readJsonSealed(join(nightDir, 'state.json'));
    const statusRes = this.readJsonSealed(join(nightDir, 'status.json'));
    const stateObj = stateRes.data;
    const statusObj = statusRes.data;
    if (!stateObj && !statusObj) return null;

    const config = (stateObj?.config && typeof stateObj.config === 'object') ? stateObj.config as Record<string, unknown> : {};
    const mode: Mode | 'UNKNOWN' = (stateObj?.mode === 'DEMO_LIVE' || config.mode === 'DEMO_LIVE' || statusObj?.mode === 'DEMO_LIVE')
      ? 'DEMO_LIVE'
      : (stateObj?.mode === 'SIMULATED' || config.mode === 'SIMULATED' || statusObj?.mode === 'SIMULATED')
        ? 'SIMULATED'
        : 'UNKNOWN';

    const rawJobs = Array.isArray(statusObj?.jobs) ? statusObj.jobs : (Array.isArray(stateObj?.jobs) ? stateObj.jobs : []);
    const slots: NightSlotView[] = rawJobs.map((j: unknown, idx: number) => {
      const job = (j && typeof j === 'object' ? j : {}) as Record<string, unknown>;
      const run = typeof job.run === 'string' && isValidRunId(job.run) ? job.run : null;
      const usage = (job.usage && typeof job.usage === 'object' ? job.usage : null) as Record<string, unknown> | null;
      const proof = (job.proof && typeof job.proof === 'object' ? job.proof : null) as Record<string, unknown> | null;
      const fallbackUsage = run ? ledgerMap.get(run) : undefined;
      return {
        index: typeof job.index === 'number' ? job.index : idx,
        due: Number(job.due) || 0,
        started: job.started != null ? Number(job.started) : null,
        finished: job.finished != null ? Number(job.finished) : null,
        state: (typeof job.state === 'string' ? job.state : 'SCHEDULED') as NightSlotView['state'],
        run,
        verdict: (typeof job.verdict === 'string' ? job.verdict : null) as Verdict | null,
        attempts: Number(job.attempts) || 0,
        recoveries: Number(job.recoveries) || 0,
        repairIntents: Number(job.repairIntents) || 0,
        deferred: Boolean(job.deferred),
        failure: typeof job.failure === 'string' ? job.failure : null,
        requests: usage?.requests != null ? Number(usage.requests) : (fallbackUsage?.requests ?? null),
        tokens: usage?.tokens != null ? Number(usage.tokens) : (fallbackUsage?.tokens ?? null),
        propertyCases: proof?.propertyCases != null ? Number(proof.propertyCases) : null,
      };
    });

    const start = Number(stateObj?.start ?? statusObj?.start ?? 0);
    const plannedEnd = Number(stateObj?.end ?? statusObj?.plannedEnd ?? 0);
    const finished = stateObj?.finished != null ? Number(stateObj.finished) : (statusObj?.end != null ? Number(statusObj.end) : null);
    const plannedMs = Number(config.durationMs ?? statusObj?.plannedMs ?? Math.max(0, plannedEnd - start));
    const now = finished ?? Date.now();
    const elapsedMs = statusObj?.elapsedMs != null ? Number(statusObj.elapsedMs) : Math.max(0, now - start);
    const remainingMs = statusObj?.remainingMs != null ? Number(statusObj.remainingMs) : (finished != null ? 0 : Math.max(0, plannedEnd - now));

    const activityObj = (statusObj?.activity && typeof statusObj.activity === 'object' ? statusObj.activity : {}) as Record<string, unknown>;
    const reportAvailable = existsSync(join(nightDir, 'morning-report.json')) && existsSync(join(nightDir, 'morning-report.md'));
    const reportRes = reportAvailable ? this.readJsonSealed(join(nightDir, 'morning-report.json'), 512_000) : null;
    const resourcesObj = (statusObj?.resources && typeof statusObj.resources === 'object' ? statusObj.resources : {}) as Record<string, unknown>;

    return {
      id,
      mode,
      state: (typeof (statusObj?.state ?? stateObj?.state) === 'string' ? (statusObj?.state ?? stateObj?.state) : 'UNKNOWN') as NightScheduleView['state'],
      start,
      plannedEnd,
      finished,
      plannedMs,
      elapsedMs,
      remainingMs,
      intervalMs: Number(config.intervalMs ?? 0),
      count: Number(config.count ?? slots.length),
      restarts: Number(stateObj?.restarts ?? statusObj?.restarts ?? 0),
      currentPipeline: typeof statusObj?.currentPipeline === 'string' ? statusObj.currentPipeline : null,
      activeStage: typeof statusObj?.stage === 'string' && stages.includes(statusObj.stage as Stage) ? statusObj.stage as Stage : null,
      integrityValid: stateRes.integrityValid && statusRes.integrityValid,
      reportAvailable,
      activity: {
        scheduled: Number(activityObj.scheduled ?? slots.length),
        started: Number(activityObj.started ?? slots.filter(s => s.started !== null).length),
        completed: Number(activityObj.completed ?? slots.filter(s => s.state === 'COMPLETED').length),
        pending: Number(activityObj.pending ?? slots.filter(s => s.finished === null).length),
        deferred: Number(activityObj.deferred ?? slots.filter(s => s.deferred).length),
        skipped: Number(activityObj.skipped ?? slots.filter(s => s.state === 'SKIPPED').length),
        blocked: Number(activityObj.blocked ?? slots.filter(s => s.state === 'BLOCKED').length),
        cancelled: Number(activityObj.cancelled ?? slots.filter(s => s.state === 'CANCELLED').length),
        interrupted: Number(activityObj.interrupted ?? slots.filter(s => s.recoveries > 0).length),
        recovered: Number(activityObj.recovered ?? slots.filter(s => s.recoveries > 0 && s.state === 'COMPLETED').length),
      },
      discoveries: Number(statusObj?.discoveries ?? 0),
      uniqueDefects: Number(statusObj?.uniqueDefects ?? 0),
      repairReceipts: Number(resourcesObj.repairReceipts ?? 0),
      providerFailures: Array.isArray(resourcesObj.providerFailures)
        ? resourcesObj.providerFailures.map(f => (typeof f === 'string' && allowedFailureReasons.has(f) ? f : 'other'))
        : [],
      blockers: Array.isArray(reportRes?.data?.blockers) ? reportRes.data.blockers.map(String) : [],
      action: typeof reportRes?.data?.action === 'string' ? reportRes.data.action : null,
      slots,
    };
  }

  readNight(id: string): NightScheduleView | null {
    if (!isValidNightId(id)) return null;
    const { p2Dir } = this.getPrivateDirs();
    if (!p2Dir) return null;
    const nightDir = join(p2Dir, id);
    if (!existsSync(nightDir)) return null;
    const safeDir = assertSafeDirectory(nightDir);
    const { db } = this.openProductionLedger();
    try {
      return this.readNightDir(safeDir, id, this.readLedgerRunMap(db));
    } finally {
      db?.close();
    }
  }

  readMorningReport(nightId: string): MorningReportView {
    if (!isValidNightId(nightId)) {
      return { nightId, available: false, integrityValid: false, jsonReport: null, markdownText: null, error: 'Invalid schedule identifier' };
    }
    const { p2Dir } = this.getPrivateDirs();
    if (!p2Dir) {
      return { nightId, available: false, integrityValid: false, jsonReport: null, markdownText: null, error: 'Schedule directory unavailable' };
    }
    const nightDir = join(p2Dir, nightId);
    if (!existsSync(nightDir)) {
      return { nightId, available: false, integrityValid: false, jsonReport: null, markdownText: null, error: 'Schedule not found' };
    }
    try {
      const safeDir = assertSafeDirectory(nightDir);
      const jsonPath = join(safeDir, 'morning-report.json');
      const mdPath = join(safeDir, 'morning-report.md');
      if (!existsSync(jsonPath) && !existsSync(mdPath)) {
        return { nightId, available: false, integrityValid: true, jsonReport: null, markdownText: null, error: 'Morning report not generated' };
      }
      let jsonReport: Record<string, unknown> | null = null;
      let markdownText: string | null = null;
      let integrityValid = true;
      if (existsSync(jsonPath)) {
        const parsed = parseEnvelope(readSafeUtf8(jsonPath, 512_000));
        jsonReport = parsed.data;
        integrityValid = parsed.integrityValid;
      }
      if (existsSync(mdPath)) {
        markdownText = readSafeUtf8(mdPath, 512_000);
      }
      return { nightId, available: Boolean(jsonReport || markdownText), integrityValid, jsonReport, markdownText, error: null };
    } catch {
      return { nightId, available: false, integrityValid: false, jsonReport: null, markdownText: null, error: 'Report unreadable or unsafe' };
    }
  }

  listRuns(forceRefresh = false, activeRunningPipeline: string | null = null): RunSummary[] {
    const { p1Dir, p2Dir } = this.getPrivateDirs();
    const p1Names = p1Dir ? readdirSync(p1Dir).filter(isValidRunId).sort((a, b) => a.localeCompare(b)) : [];
    const p2Entries: { scheduleId: string; dir: string; runId: string }[] = [];
    if (p2Dir) {
      for (const n of readdirSync(p2Dir, { withFileTypes: true })) {
        if (!n.isDirectory() || !isValidNightId(n.name)) continue;
        const nightDir = assertSafeDirectory(join(p2Dir, n.name));
        for (const r of readdirSync(nightDir).filter(isValidRunId).sort((a, b) => a.localeCompare(b))) {
          p2Entries.push({ scheduleId: n.name, dir: nightDir, runId: r });
        }
      }
    }
    const cacheKey = `${p1Names.length}:${p1Names.at(-1) ?? ''}:${p2Entries.length}:${activeRunningPipeline ?? ''}`;
    const now = Date.now();
    if (!forceRefresh && this.cachedRunsKey === cacheKey && now - this.cachedRunsAt < this.runCacheTtlMs) {
      return this.cachedRuns;
    }

    const { db } = this.openProductionLedger();
    const ledgerMap = this.readLedgerRunMap(db);
    const fastScan = p1Names.length + p2Entries.length > 80;
    try {
      const summaries: RunSummary[] = [];
      if (p1Dir) {
        for (const runId of p1Names) {
          try {
            const safeRunDir = assertSafeDirectory(join(p1Dir, runId));
            const s = this.summarizeRunDir(safeRunDir, runId, null, ledgerMap, activeRunningPipeline, !fastScan);
            if (s) summaries.push(s);
          } catch {
            continue;
          }
        }
      }
      for (const item of p2Entries) {
        try {
          const safeRunDir = assertSafeDirectory(join(item.dir, item.runId));
          const s = this.summarizeRunDir(safeRunDir, item.runId, item.scheduleId, ledgerMap, activeRunningPipeline, !fastScan);
          if (s) summaries.push(s);
        } catch {
          continue;
        }
      }
      summaries.sort((a, b) => b.sortOrderMs - a.sortOrderMs || a.run.localeCompare(b.run));
      this.cachedRuns = summaries;
      this.cachedRunsKey = cacheKey;
      this.cachedRunsAt = now;
      return summaries;
    } finally {
      db?.close();
    }
  }

  readRunDetail(runId: string, activeRunningPipeline: string | null = null): RunDetail | null {
    const located = this.resolveRunDirectory(runId);
    if (!located) return null;
    const { dir, scheduleId } = located;
    const { db } = this.openProductionLedger();
    const ledgerMap = this.readLedgerRunMap(db);
    try {
      const summary = this.summarizeRunDir(dir, runId, scheduleId, ledgerMap, activeRunningPipeline);
      if (!summary) return null;
      const manifestRes = this.readJsonSealed(join(dir, 'manifest.json'));
      const manifest = manifestRes.data;
      const isV2 = summary.protocolVersion === protocolVersion;
      const isRunning = summary.verdict === 'RUNNING';
      const failedRun = summary.verdict === 'NEEDS_REVIEW' || summary.verdict === 'BLOCKED' || summary.verdict === 'REJECTED' || !summary.integrityValid;
      const omegaInfo = this.extractOmegaInfo(dir, !isRunning && failedRun);

      const stageViews: StageEvidenceStatus[] = stages.map(stage => {
        const has = (ext: string) => existsSync(join(dir, `${stage}.${ext}`));
        const receiptRes = this.readJsonSealed(join(dir, `${stage}.receipt`));
        const decisionRes = isV2 ? this.readJsonSealed(join(dir, `${stage}.decision`)) : null;
        const ackRes = isV2 ? this.readJsonSealed(join(dir, `${stage}.ack`)) : null;
        const decisionIntentRes = isV2 ? this.readJsonSealed(join(dir, `${stage}.decision.intent`)) : null;
        const ackIntentRes = isV2 ? this.readJsonSealed(join(dir, `${stage}.ack.intent`)) : null;

        const completed = summary.completed.includes(stage) && receiptRes.integrityValid;
        const isCurrentActive = summary.activeStage === stage && isRunning;
        const isBlockedStage = summary.activeStage === stage && summary.hasBlockedStage;
        const isMidCapability = !isRunning && !completed && has('intent') && !has('tool.json');
        const state: AgentVisualState = !summary.supported
          ? 'unknown'
          : completed
            ? 'completed'
            : isCurrentActive
              ? 'active'
              : isMidCapability
                ? 'interrupted'
                : isBlockedStage
                  ? 'blocked'
                  : 'pending';

        const phase: ActivePhase = !summary.supported
          ? 'unknown'
          : completed
            ? 'completed'
            : isCurrentActive
              ? summary.activePhase
              : isMidCapability
                ? 'interrupted'
                : isBlockedStage
                  ? 'blocked'
                  : 'idle';

        const omegaRuns = omegaInfo.runsByAgent.get(stage.toLowerCase()) ?? [];
        const startedAt = omegaRuns[0]?.startedAt ?? null;
        const endedAt = omegaRuns.at(-1)?.endedAt ?? null;

        return {
          stage,
          state,
          phase,
          decisionRequested: isV2 ? has('decision.intent') : has('intent'),
          decisionValidated: isV2 ? Boolean(decisionRes?.present && decisionRes.integrityValid) : has('intent'),
          capabilityIntent: has('intent'),
          capabilityCompleted: has('json'),
          capabilityReceipt: has('tool.json'),
          ackRequested: isV2 ? has('ack.intent') : has('tool.json'),
          ackValidated: isV2 ? Boolean(ackRes?.present && ackRes.integrityValid) : completed,
          stageReceiptSealed: Boolean(receiptRes.present && receiptRes.integrityValid),
          decisionRunId: typeof receiptRes.data?.decisionRunId === 'string'
            ? receiptRes.data.decisionRunId
            : typeof decisionIntentRes?.data?.runId === 'string'
              ? decisionIntentRes.data.runId
              : (omegaRuns[0]?.id ?? null),
          ackRunId: typeof receiptRes.data?.runId === 'string'
            ? receiptRes.data.runId
            : typeof ackIntentRes?.data?.runId === 'string'
              ? ackIntentRes.data.runId
              : (omegaRuns[1]?.id ?? null),
          decisionDigest: typeof decisionRes?.data?.digest === 'string' ? decisionRes.data.digest : null,
          ackDigest: typeof ackRes?.data?.digest === 'string' ? ackRes.data.digest : null,
          startedAt,
          endedAt,
        };
      });

      const milestones = this.buildMilestones(dir, stageViews, summary);
      const defect = this.readDefectEvidence(dir);
      const repair = this.readRepairEvidence(dir, defect);
      const guardian = this.readGuardianEvidence(dir, summary, stageViews);
      const providerFailures = ledgerMap.get(runId)?.failures ?? [];

      return {
        ...summary,
        sourceHash: typeof manifest?.source === 'string' ? manifest.source : null,
        testsHash: typeof manifest?.tests === 'string' ? manifest.tests : null,
        stages: stageViews,
        milestones,
        defect,
        repair,
        guardian,
        diagnostic: omegaInfo.diagnostic,
        providerFailures,
      };
    } finally {
      db?.close();
    }
  }

  private buildMilestones(dir: string, stageViews: StageEvidenceStatus[], summary: RunSummary): MilestoneEvent[] {
    const events: MilestoneEvent[] = [];
    for (const s of stageViews) {
      const doneStatus = (flag: boolean): MilestoneEvent['status'] => {
        if (flag) return 'completed';
        if (s.state === 'blocked') return 'blocked';
        if (s.state === 'active') return 'active';
        return 'pending';
      };
      if (summary.protocolVersion === protocolVersion) {
        if (s.decisionRequested) {
          events.push({ id: `${s.stage}-decision-req`, stage: s.stage, label: `${s.stage}: decision requested`, completed: true, status: 'completed', at: s.startedAt, source: `${s.stage}.decision.intent` });
        }
        if (s.decisionValidated) {
          events.push({ id: `${s.stage}-decision-val`, stage: s.stage, label: `${s.stage}: decision validated (${decisions[s.stage]})`, completed: true, status: 'completed', at: s.startedAt, source: `${s.stage}.decision` });
        }
      }
      if (s.capabilityIntent) {
        events.push({ id: `${s.stage}-intent`, stage: s.stage, label: `${s.stage}: capability intent persisted`, completed: true, status: 'completed', at: s.startedAt, source: `${s.stage}.intent` });
      }
      if (s.capabilityCompleted) {
        events.push({ id: `${s.stage}-cap`, stage: s.stage, label: `${s.stage}: capability completed`, completed: true, status: 'completed', at: s.endedAt, source: `${s.stage}.json` });
      }
      if (s.capabilityReceipt) {
        events.push({ id: `${s.stage}-tool`, stage: s.stage, label: `${s.stage}: capability receipt published`, completed: true, status: 'completed', at: s.endedAt, source: `${s.stage}.tool.json` });
      }
      if (summary.protocolVersion === protocolVersion && s.ackRequested) {
        events.push({ id: `${s.stage}-ack-req`, stage: s.stage, label: `${s.stage}: acknowledgement requested`, completed: s.ackValidated, status: doneStatus(s.ackValidated), at: s.endedAt, source: `${s.stage}.ack.intent` });
      }
      if (s.ackValidated && summary.protocolVersion === protocolVersion) {
        events.push({ id: `${s.stage}-ack-val`, stage: s.stage, label: `${s.stage}: acknowledgement validated`, completed: true, status: 'completed', at: s.endedAt, source: `${s.stage}.ack` });
      }
      if (s.stageReceiptSealed) {
        events.push({ id: `${s.stage}-receipt`, stage: s.stage, label: `${s.stage}: stage receipt sealed`, completed: true, status: 'completed', at: s.endedAt, source: `${s.stage}.receipt` });
      }
    }
    if (existsSync(join(dir, 'Guardian.json'))) {
      const g = this.readJsonSealed(join(dir, 'Guardian.json'));
      if (g.data) {
        events.push({
          id: 'guardian-verdict',
          stage: 'Guardian',
          label: `Guardian: independent verdict ${String(g.data.verdict ?? 'UNKNOWN')}`,
          completed: g.data.verdict === 'LOCAL_PASS',
          status: g.data.verdict === 'LOCAL_PASS' ? 'completed' : 'blocked',
          at: summary.endedAt,
          source: 'Guardian.json',
        });
      }
    }
    return events;
  }

  private readDefectEvidence(dir: string): DefectEvidenceView {
    const expRes = this.readJsonSealed(join(dir, 'Explorer.json'));
    const repRes = this.readJsonSealed(join(dir, 'Reproduction.json'));
    const exp = expRes.data;
    const rep = repRes.data;
    const finding = (rep?.finding && typeof rep.finding === 'object' ? rep.finding as Record<string, unknown> : exp);
    const inputRaw = Array.isArray(finding?.input) && finding.input.length === 2
      ? [Number(finding.input[0]), Number(finding.input[1])] as [number, number]
      : null;
    return {
      available: Boolean(exp || rep),
      integrityValid: expRes.integrityValid && repRes.integrityValid,
      seed: finding?.seed != null ? Number(finding.seed) : null,
      path: typeof finding?.path === 'string' ? finding.path : null,
      shrinks: finding?.shrinks != null ? Number(finding.shrinks) : null,
      runs: finding?.runs != null ? Number(finding.runs) : null,
      input: inputRaw,
      expected: finding?.expected != null ? Number(finding.expected) : null,
      actual: finding?.actual != null ? Number(finding.actual) : null,
      replays: Array.isArray(rep?.replays) ? rep.replays.map(Number) : null,
      baselineHash: typeof rep?.baseline === 'string' ? rep.baseline : null,
      testsHash: typeof rep?.tests === 'string' ? rep.tests : null,
      regressionHash: typeof rep?.regression === 'string' ? rep.regression : null,
      regressionVerifiedRed: Boolean(repRes.present && repRes.integrityValid && Array.isArray(rep?.replays) && rep.replays.length === 3),
    };
  }

  private readRepairEvidence(dir: string, _defect: DefectEvidenceView): RepairEvidenceView {
    const intentPresent = existsSync(join(dir, 'Repair.intent'));
    const receiptPresent = existsSync(join(dir, 'Repair.receipt'));
    const repRes = this.readJsonSealed(join(dir, 'Repair.json'));
    const gRes = this.readJsonSealed(join(dir, 'Guardian.json'));
    const patchPath = join(dir, 'candidate.patch');
    let patchText: string | null = null;
    let patchSafe = true;
    if (existsSync(patchPath)) {
      try {
        patchText = sanitizePatchText(readSafeUtf8(patchPath, 8192));
      } catch {
        patchSafe = false;
      }
    }
    const checks = Array.isArray(gRes.data?.checks) ? gRes.data.checks.map(String) : [];
    const scopeChecked = checks.includes('protected files and patch scope');
    return {
      available: intentPresent || repRes.present || patchText !== null,
      integrityValid: repRes.integrityValid && patchSafe,
      intentPresent,
      receiptPresent,
      worker: repRes.data?.worker === 'Tirion' || repRes.data?.worker === 'offline fixture' ? repRes.data.worker : null,
      durationMs: repRes.data?.durationMs != null ? Number(repRes.data.durationMs) : null,
      beforeHash: typeof repRes.data?.before === 'string' ? repRes.data.before : null,
      afterHash: typeof repRes.data?.after === 'string' ? repRes.data.after : null,
      patchHash: typeof repRes.data?.patch === 'string' ? repRes.data.patch : null,
      patchText,
      scopeVerified: gRes.present ? scopeChecked : null,
      protectedFilesVerified: gRes.present ? scopeChecked : null,
    };
  }

  private readGuardianEvidence(dir: string, summary: RunSummary, stageViews: StageEvidenceStatus[]): GuardianEvidenceView {
    const gRes = this.readJsonSealed(join(dir, 'Guardian.json'));
    const gStage = stageViews.find(s => s.stage === 'Guardian');
    if (!gRes.present) {
      let status: GuardianEvidenceView['status'] = 'not-started';
      if (gStage?.state === 'active') status = 'in-progress';
      else if (gStage?.state === 'blocked' || summary.verdict === 'BLOCKED') status = 'blocked';
      else if (summary.verdict === 'NEEDS_REVIEW' || summary.verdict === 'REJECTED') status = 'missing-evidence';
      return {
        status,
        integrityValid: gRes.integrityValid,
        verdict: summary.verdict === 'RUNNING' || summary.verdict === 'UNKNOWN' ? null : summary.verdict,
        checks: [],
        seeds: [],
        propertyCases: null,
        compilationPassed: null,
        conventionalTestsPassed: null,
        regressionPassed: null,
        scopePassed: null,
        protectedFilesPassed: null,
      };
    }
    if (!gRes.integrityValid || !gRes.data) {
      return {
        status: 'missing-evidence',
        integrityValid: false,
        verdict: null,
        checks: [],
        seeds: [],
        propertyCases: null,
        compilationPassed: null,
        conventionalTestsPassed: null,
        regressionPassed: null,
        scopePassed: null,
        protectedFilesPassed: null,
      };
    }
    const verdict = (typeof gRes.data.verdict === 'string' ? gRes.data.verdict : null) as Verdict | null;
    const checks = Array.isArray(gRes.data.checks) ? gRes.data.checks.map(String) : [];
    const seeds = Array.isArray(gRes.data.seeds) ? gRes.data.seeds.map(Number) : [];
    const scopeOk = checks.includes('protected files and patch scope');
    return {
      status: verdict === 'LOCAL_PASS' ? 'verified' : verdict === 'REJECTED' ? 'rejected' : verdict === 'BLOCKED' ? 'blocked' : 'missing-evidence',
      integrityValid: true,
      verdict,
      checks,
      seeds,
      propertyCases: verdict === 'LOCAL_PASS' && seeds.length > 0 ? seeds.length * 200 : null,
      compilationPassed: checks.includes('TypeScript'),
      conventionalTestsPassed: checks.includes('regression and original tests green'),
      regressionPassed: checks.includes('regression and original tests green'),
      scopePassed: scopeOk,
      protectedFilesPassed: scopeOk,
    };
  }

  readSystemHealth(nights: NightScheduleView[], resources: ResourceMonitorView, stale: boolean, lastSuccessfulUpdate: string | null, readError: string | null): SystemHealthView {
    const { privateDir, p1Dir, p2Dir } = this.getPrivateDirs();
    const { db, readable, error } = this.openProductionLedger();
    let ledgerIntegrity: SystemHealthView['ledgerIntegrity'] = 'unavailable';
    let accountFence: SystemHealthView['accountFence'] = null;
    if (db && readable) {
      try {
        const nowMs = Date.now();
        if (this.cachedIntegrity === 'unavailable' || nowMs - this.cachedIntegrityAt > 60_000) {
          const res = db.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined;
          this.cachedIntegrity = res?.quick_check === 'ok' ? 'ok' : 'error';
          this.cachedIntegrityAt = nowMs;
        }
        ledgerIntegrity = this.cachedIntegrity;
        accountFence = {
          uncertain: resources.lifetime.unresolvedRequests,
          reserved: resources.lifetime.reservedTokens,
        };
      } catch {
        ledgerIntegrity = 'error';
      } finally {
        db.close();
      }
    }
    const activeNight = nights.find(n => n.state === 'RUNNING' || n.state === 'WAITING' || n.state === 'DEFERRED') ?? null;
    const latestNight = nights[0] ?? null;
    const ownerLock = Boolean(activeNight && p2Dir && existsSync(join(p2Dir, activeNight.id, 'owner.sqlite')));
    const liveLock = Boolean(p2Dir && existsSync(join(p2Dir, 'live.sqlite')));
    const knownBlockers: string[] = [];
    if (resources.lifetime.unresolvedRequests > 0) {
      knownBlockers.push(`Unresolved accounting reservations: ${resources.lifetime.unresolvedRequests}`);
    }
    if (latestNight && latestNight.state === 'BLOCKED') {
      knownBlockers.push(`Latest schedule ${latestNight.id} is BLOCKED (${latestNight.blockers.join(', ') || 'review required'})`);
    }
    if (error) knownBlockers.push(error);

    return {
      evidenceRootConfigured: Boolean(privateDir),
      evidenceRootLabel: this.getRootLabel(),
      evidenceReadable: Boolean(p1Dir || p2Dir),
      ledgerReadable: readable,
      ledgerIntegrity,
      accountFence,
      schedulerState: activeNight ? activeNight.state : (latestNight ? `IDLE (latest ${latestNight.id}: ${latestNight.state})` : 'IDLE'),
      activeNightId: activeNight?.id ?? null,
      lockFilesPresent: { ownerLock, liveLock },
      stale,
      lastSuccessfulUpdate,
      readError,
      knownBlockers,
    };
  }
}
