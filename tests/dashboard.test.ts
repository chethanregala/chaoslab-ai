import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { protocolVersion } from '../src/contracts.ts';
import { authoritativeConfig, dashboardDefaults } from '../src/dashboard/contracts.ts';
import { ChaosLabEvidenceReader, isValidNightId, isValidRunId } from '../src/dashboard/reader.ts';
import { createDashboardServer } from '../src/dashboard/server.ts';
import { DashboardSnapshotService } from '../src/dashboard/snapshot.ts';
import { hash } from '../src/discovery.ts';

function seal(value: unknown) {
  const json = JSON.stringify(value);
  return JSON.stringify({ json, digest: hash(json) });
}

function createFixtureRoot(t: TestContext) {
  const base = resolve('.chaoslab');
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, 'dash-fixture-'));
  mkdirSync(join(root, '.chaoslab', 'p1'), { recursive: true });
  mkdirSync(join(root, '.chaoslab', 'p2'), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

function seedLedger(root: string, ageMs = 120_000) {
  const p1 = join(root, '.chaoslab', 'p1');
  const db = new DatabaseSync(join(p1, 'usage.sqlite'));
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
      WHERE u.state!='unsent' AND (s.disposition IS NULL OR s.disposition!='provider-unused');`);
  const now = Date.now();
  db.prepare('INSERT INTO usage(run,stage,at,tokens,state,requestsLeft,tokensLeft,tokenLimit) VALUES(?,?,?,?,?,?,?,?)')
    .run('run-Live01', 'Explorer', now - ageMs, 250, 'ok', 99, 7750, 8000);
  db.prepare('INSERT INTO usage(run,stage,at,tokens,state,requestsLeft,tokensLeft,tokenLimit) VALUES(?,?,?,?,?,?,?,?)')
    .run('run-Fail01', 'Guardian', now - ageMs - 10_000, 1200, 'paused', null, null, null);
  db.prepare('INSERT INTO settlements VALUES(?,?,?,?,?,?,?)')
    .run(2, '00000000-0000-4000-8000-000000000001', now - ageMs - 9_000, 'provider-actual', hash('stmt'), 310, null);
  db.prepare('INSERT INTO events(run,stage,request,at,event,reason,waitMs,reservedRequests,reservedTokens,remainingMs,dispatched,actualTokens) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('run-Fail01', 'Guardian', '00000000-0000-4000-8000-000000000001', now - ageMs - 10_000, 'REQUEST_STOPPED', 'invalid-request', 0, 1, 1200, 0, 1, null);
  db.prepare('INSERT INTO provider_failures VALUES(?,?,?,?,?,?,?,?,?)')
    .run('00000000-0000-4000-8000-000000000001', 2, 1, 400, hash('req'), 'tool_use_failed', null, 0, 'unknown');
  db.close();
  return join(p1, 'usage.sqlite');
}

function seedRun(
  root: string,
  runId: string,
  opts: {
    mode: 'DEMO_LIVE' | 'SIMULATED';
    version?: string;
    verdict?: 'LOCAL_PASS' | 'BLOCKED' | 'NEEDS_REVIEW' | 'REJECTED';
    completed?: string[];
    inProgressStage?: string;
    malformedStatus?: boolean;
    patchText?: string;
    omegaDiagnostic?: unknown;
    scheduleId?: string;
  },
) {
  const dir = opts.scheduleId
    ? join(root, '.chaoslab', 'p2', opts.scheduleId, runId)
    : join(root, '.chaoslab', 'p1', runId);
  mkdirSync(dir, { recursive: true });
  const version = opts.version ?? protocolVersion;
  writeFileSync(join(dir, 'manifest.json'), seal({
    run: runId,
    mode: opts.mode,
    source: hash('source'),
    tests: hash('tests'),
    version,
    ...(opts.scheduleId && { schedule: opts.scheduleId, job: 0 }),
  }));

  if (opts.malformedStatus) {
    writeFileSync(join(dir, 'status.json'), '{bad-json');
  } else if (opts.verdict) {
    writeFileSync(join(dir, 'status.json'), JSON.stringify({
      run: runId,
      mode: opts.mode,
      verdict: opts.verdict,
      completed: opts.completed ?? [],
    }));
  }

  for (const stage of opts.completed ?? []) {
    if (version === protocolVersion) {
      writeFileSync(join(dir, `${stage}.decision.intent`), seal({ version, run: runId, stage, runId: `durable_run_${stage}` }));
      writeFileSync(join(dir, `${stage}.decision`), seal({ version, run: runId, stage, digest: hash(stage) }));
    }
    writeFileSync(join(dir, `${stage}.intent`), seal({ stage }));
    writeFileSync(join(dir, `${stage}.json`), seal({ ok: true }));
    writeFileSync(join(dir, `${stage}.tool.json`), seal({ stage, ack: 'ACK-0123456789abcdef' }));
    if (version === protocolVersion) {
      writeFileSync(join(dir, `${stage}.ack.intent`), seal({ version, run: runId, stage, runId: `durable_ack_${stage}` }));
      writeFileSync(join(dir, `${stage}.ack`), seal({ version, run: runId, stage, digest: hash('ack') }));
    }
    writeFileSync(join(dir, `${stage}.receipt`), seal({
      agent: stage,
      decisionRunId: `durable_run_${stage}`,
      runId: `durable_ack_${stage}`,
    }));
  }

  if (opts.completed?.includes('Explorer')) {
    writeFileSync(join(dir, 'Explorer.json'), seal({
      seed: 2026,
      path: '7:0:1',
      shrinks: 18,
      runs: 8,
      input: [0, 1],
      expected: 0,
      actual: -1,
    }));
  }
  if (opts.completed?.includes('Reproduction')) {
    writeFileSync(join(dir, 'Reproduction.json'), seal({
      finding: { seed: 2026, path: '7:0:1', shrinks: 18, runs: 8, input: [0, 1], expected: 0, actual: -1 },
      replays: [-1, -1, -1],
      baseline: hash('b'),
      tests: hash('t'),
      regression: hash('r'),
    }));
  }
  if (opts.completed?.includes('Repair')) {
    const patch = opts.patchText ?? '--- a/examples/checkout/price.ts\n+++ b/examples/checkout/price.ts\n-  return total - discount;\n+  return Math.max(0, total - discount);\n';
    writeFileSync(join(dir, 'candidate.patch'), patch);
    writeFileSync(join(dir, 'Repair.json'), seal({
      before: hash('b'),
      after: hash('a'),
      worker: opts.mode === 'DEMO_LIVE' ? 'Tirion' : 'offline fixture',
      durationMs: 12500,
      patch: hash(patch),
    }));
  }
  if (opts.completed?.includes('Guardian')) {
    writeFileSync(join(dir, 'Guardian.json'), seal({
      verdict: 'LOCAL_PASS',
      checks: ['protected files and patch scope', 'TypeScript', 'regression and original tests green'],
      seeds: [2026, 9339, 21824],
    }));
  }

  if (opts.inProgressStage) {
    writeFileSync(join(dir, `${opts.inProgressStage}.decision.intent`), seal({ version, run: runId, stage: opts.inProgressStage }));
    writeFileSync(join(dir, `${opts.inProgressStage}.decision`), seal({ version, run: runId, stage: opts.inProgressStage, digest: hash('d') }));
    writeFileSync(join(dir, `${opts.inProgressStage}.intent`), seal({ stage: opts.inProgressStage }));
  }

  if (opts.omegaDiagnostic !== undefined) {
    const omega = new DatabaseSync(join(dir, 'omega.sqlite'));
    omega.exec('PRAGMA journal_mode=WAL; CREATE TABLE omega_durable_runs(id TEXT PRIMARY KEY, agent_id TEXT, status TEXT, created_at TEXT, started_at TEXT, ended_at TEXT, payload_json TEXT)');
    const t0 = new Date(Date.now() - 5000).toISOString();
    const t1 = new Date(Date.now() - 1000).toISOString();
    omega.prepare('INSERT INTO omega_durable_runs VALUES(?,?,?,?,?,?,?)').run(
      'durable_run_11111111-1111-4111-8111-111111111111',
      'explorer',
      'failed',
      t0,
      t0,
      t1,
      JSON.stringify({ error: opts.omegaDiagnostic }),
    );
    omega.close();
  }
}

function seedNight(root: string, nightId: string, state: 'BLOCKED' | 'RUNNING' | 'COMPLETED', currentPipeline: string | null) {
  const dir = join(root, '.chaoslab', 'p2', nightId);
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const s = {
    id: nightId,
    config: { mode: 'DEMO_LIVE', durationMs: 21_600_000, intervalMs: 3_900_000, count: 6 },
    start: now - 300_000,
    end: now + 21_300_000,
    state,
    jobs: Array.from({ length: 6 }, (_, i) => ({
      index: i,
      due: now - 300_000 + i * 3_900_000,
      state: i === 0 ? state : 'SCHEDULED',
      ...(i === 0 && currentPipeline ? { run: currentPipeline, started: now - 60_000 } : {}),
      attempts: i === 0 ? 1 : 0,
      recoveries: 0,
      repairIntents: 0,
      ...(state === 'BLOCKED' && i === 0 ? { failure: 'PIPELINE' } : {}),
    })),
    events: [{ at: now - 300_000, state }],
    restarts: 0,
    ...(state !== 'RUNNING' ? { finished: now } : {}),
  };
  writeFileSync(join(dir, 'state.json'), seal(s));
  writeFileSync(join(dir, 'status.json'), JSON.stringify({
    version: 1,
    id: nightId,
    mode: 'DEMO_LIVE',
    state,
    start: s.start,
    plannedEnd: s.end,
    end: s.finished,
    plannedMs: 21_600_000,
    elapsedMs: 300_000,
    remainingMs: state === 'RUNNING' ? 21_300_000 : 0,
    currentPipeline: state === 'RUNNING' ? currentPipeline : null,
    stage: state === 'RUNNING' ? 'Repair' : null,
    activity: { scheduled: 6, started: 1, completed: state === 'COMPLETED' ? 1 : 0, pending: state === 'RUNNING' ? 5 : 0, deferred: 0, skipped: 0, blocked: state === 'BLOCKED' ? 1 : 0, cancelled: 0, interrupted: 0, recovered: 0 },
    discoveries: 1,
    uniqueDefects: 1,
    jobs: s.jobs,
    resources: { requests: 1, tokens: 250, uncertain: 1, reserved: 1200, repairIntents: 0, repairReceipts: 0, providerFailures: state === 'BLOCKED' ? ['invalid-request'] : [], budgetDeferrals: 0 },
  }));
  writeFileSync(join(dir, 'morning-report.json'), JSON.stringify({
    id: nightId,
    mode: 'DEMO_LIVE',
    state,
    elapsedMs: 300_000,
    activity: { scheduled: 6, completed: 0, blocked: 1, skipped: 5 },
    uniqueDefects: 1,
    resources: { requests: 1, tokens: 250, uncertain: 1, repairReceipts: 0 },
    blockers: state === 'BLOCKED' ? ['PIPELINE', 'ACCOUNTING'] : [],
    action: 'Review blockers before next execution.',
  }));
  writeFileSync(join(dir, 'morning-report.md'), `# DEMO_LIVE morning report — ${nightId}\n\n**${state}**\n`);
}

test('reader discovers runs, distinguishes modes/protocols, handles missing/malformed artifacts, and keeps ledger read-only', t => {
  assert.equal(authoritativeConfig.ceilings.rpd, 72);
  assert.equal(dashboardDefaults.accentHex, '#88D7DE');
  assert.ok(isValidRunId('run-Ab12Cd') && !isValidRunId('../evil'));
  assert.ok(isValidNightId('night-Ab12Cd') && !isValidNightId('night-1'));

  const root = createFixtureRoot(t);
  const ledgerPath = seedLedger(root);
  const ledgerBefore = createHash('sha256').update(readFileSync(ledgerPath)).digest('hex');

  seedRun(root, 'run-Live01', { mode: 'DEMO_LIVE', verdict: 'LOCAL_PASS', completed: ['Explorer', 'Reproduction', 'Repair', 'Guardian'] });
  seedRun(root, 'run-Sim001', { mode: 'SIMULATED', verdict: 'BLOCKED', completed: ['Explorer'] });
  seedRun(root, 'run-Bad001', { mode: 'DEMO_LIVE', malformedStatus: true, omegaDiagnostic: JSON.stringify({
    stage: 'Explorer', phase: 'decision', category: 'declined', representation: 'string', length: 22,
    runId: 'durable_run_11111111-1111-4111-8111-111111111111', requestId: '00000000-0000-4000-8000-000000000001', at: Date.now(),
  }) });
  seedRun(root, 'run-Unsup1', { mode: 'SIMULATED', version: 'checkout-v99', verdict: 'LOCAL_PASS', completed: ['Explorer'] });
  seedRun(root, 'run-Run001', { mode: 'DEMO_LIVE', completed: ['Explorer', 'Reproduction'], inProgressStage: 'Repair' });
  seedRun(root, 'run-RawErr', { mode: 'DEMO_LIVE', verdict: 'NEEDS_REVIEW', omegaDiagnostic: 'GROQ_API_KEY=secret-raw-error' });

  seedNight(root, 'night-Blk001', 'BLOCKED', 'run-Fail01');
  seedNight(root, 'night-Act001', 'RUNNING', 'run-Run001');

  const reader = new ChaosLabEvidenceReader(root, 0);
  const runs = reader.listRuns(true, 'run-Run001');
  assert.equal(runs.length, 6);
  assert.equal(runs.find(r => r.run === 'run-Live01')?.mode, 'DEMO_LIVE');
  assert.equal(runs.find(r => r.run === 'run-Sim001')?.mode, 'SIMULATED');
  assert.equal(runs.find(r => r.run === 'run-Bad001')?.integrityValid, false);
  assert.equal(runs.find(r => r.run === 'run-Unsup1')?.supported, false);
  assert.equal(runs.find(r => r.run === 'run-Unsup1')?.verdict, 'UNKNOWN');

  const activeDetail = reader.readRunDetail('run-Run001', 'run-Run001');
  assert.equal(activeDetail?.activeStage, 'Repair');
  assert.equal(activeDetail?.activePhase, 'capability-executing');
  assert.equal(activeDetail?.stages[2].state, 'active');

  const liveDetail = reader.readRunDetail('run-Live01');
  assert.equal(liveDetail?.guardian.propertyCases, 600);
  assert.equal(liveDetail?.defect.input?.[0], 0);
  assert.equal(liveDetail?.defect.input?.[1], 1);
  assert.equal(liveDetail?.repair.worker, 'Tirion');

  const rawErrDetail = reader.readRunDetail('run-RawErr');
  assert.equal(rawErrDetail?.diagnostic?.redacted, true);
  assert.doesNotMatch(JSON.stringify(rawErrDetail), /GROQ_API_KEY/);

  const diagDetail = reader.readRunDetail('run-Bad001');
  assert.equal(diagDetail?.diagnostic?.category, 'declined');

  const nights = reader.listNights();
  assert.equal(nights.find(n => n.id === 'night-Blk001')?.state, 'BLOCKED');

  const resources = reader.readResources();
  assert.equal(resources.available, true);
  assert.equal(resources.lifetime.accountedRequests, 2);
  assert.equal(resources.lifetime.effectiveTokens, 560);
  assert.equal(resources.lifetime.unresolvedRequests, 0);
  assert.equal(resources.admission, 'READY');

  // Verify zero sidecars on ledger and closed WAL omega.sqlite, and byte-identical ledger
  const sidecars = readdirSync(join(root, '.chaoslab', 'p1')).filter(f => f.startsWith('usage.sqlite'));
  assert.deepEqual(sidecars, ['usage.sqlite']);
  const omegaSidecars = readdirSync(join(root, '.chaoslab', 'p1', 'run-Bad001')).filter(f => f.startsWith('omega.sqlite'));
  assert.deepEqual(omegaSidecars, ['omega.sqlite']);
  const ledgerAfter = createHash('sha256').update(readFileSync(ledgerPath)).digest('hex');
  assert.equal(ledgerAfter, ledgerBefore);

  // Recent minute request yields DEFERRED admission; missing ledger yields unavailable
  const recentRoot = createFixtureRoot(t);
  seedLedger(recentRoot, 5_000);
  const recentReader = new ChaosLabEvidenceReader(recentRoot, 0);
  assert.equal(recentReader.readResources().admission, 'DEFERRED');
  const emptyRoot = createFixtureRoot(t);
  const emptyReader = new ChaosLabEvidenceReader(emptyRoot, 0);
  assert.equal(emptyReader.readResources().available, false);
  assert.equal(emptyReader.readMorningReport('night-Missing').available, false);
});

test('snapshot service retains last valid snapshot with stale flag on read failure', t => {
  const root = createFixtureRoot(t);
  seedLedger(root);
  seedRun(root, 'run-Live02', { mode: 'DEMO_LIVE', verdict: 'LOCAL_PASS', completed: ['Explorer', 'Reproduction', 'Repair', 'Guardian'] });
  const reader = new ChaosLabEvidenceReader(root, 0);
  const service = new DashboardSnapshotService(reader);
  const first = service.getSnapshot();
  assert.equal(first.stale, false);
  assert.equal(first.selectedRun?.run, 'run-Live02');

  // Inject an unexpected symlink for .chaoslab/p1 to trigger safe-directory rejection
  const p1Dir = join(root, '.chaoslab', 'p1');
  rmSync(p1Dir, { recursive: true, force: true });
  const outside = mkdtempSync(join(root, 'outside-'));
  symlinkSync(outside, p1Dir, process.platform === 'win32' ? 'junction' : 'dir');
  const stale = service.getSnapshot({ force: true });
  assert.equal(stale.stale, true);
  assert.equal(stale.selectedRun?.run, 'run-Live02');
});

test('HTTP server serves loopback UI/API, enforces read-only methods, rejects traversal/secrets, and sanitizes untrusted patches', async t => {
  const root = createFixtureRoot(t);
  seedLedger(root);
  const xssPatch = `--- C:\\Users\\ExampleUser\\secret\\price.ts\n+++ b/examples/checkout/price.ts\n@@ -1 +1 @@\n-<script>alert(1)</script>\n+return Math.max(0, total - discount);\n`;
  seedRun(root, 'run-Xss001', { mode: 'DEMO_LIVE', verdict: 'LOCAL_PASS', completed: ['Explorer', 'Reproduction', 'Repair', 'Guardian'], patchText: xssPatch });
  seedNight(root, 'night-Rpt001', 'BLOCKED', null);
  writeFileSync(join(root, '.env'), 'GROQ_API_KEY=do-not-leak\n');

  // Refuse non-loopback binding
  assert.throws(() => createDashboardServer({ root, host: '0.0.0.0', port: 0 }), /loopback/);

  const app = createDashboardServer({ root, host: '127.0.0.1', port: 0, runCacheTtlMs: 0 });
  const { url } = await app.start();
  t.after(async () => { await app.stop(); });

  // Index and assets + CSP
  const htmlRes = await fetch(`${url}/`);
  assert.equal(htmlRes.status, 200);
  const csp = htmlRes.headers.get('content-security-policy') ?? '';
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /font-src 'none'/);
  const html = await htmlRes.text();
  assert.match(html, /CHAOSLAB AI/);
  assert.doesNotMatch(html, /<script>[^<]+<\/script>/);

  for (const asset of ['/styles.css', '/app.js', '/agents.js']) {
    const r = await fetch(`${url}${asset}`);
    assert.equal(r.status, 200);
  }

  // HEAD allowed, POST/PUT/DELETE rejected with 405
  const headRes = await fetch(`${url}/api/snapshot`, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const res = await fetch(`${url}/api/snapshot`, { method });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'GET, HEAD');
  }

  // Traversal, arbitrary file, and secret rejection
  for (const bad of [
    '/..%2f.env',
    '/.env',
    '/.chaoslab/p1/usage.sqlite',
    '/api/runs/..%2fsecret',
    '/api/runs/usage.sqlite',
    '/api/runs/not-valid',
    '/api/nights/bad-id',
    '/api/snapshot?run=../bad',
    '/api/nights/night-Rpt001/report?format=html',
    '/src/agents.ts',
  ]) {
    const res = await fetch(`${url}${bad}`);
    assert.ok([400, 403, 404].includes(res.status), `Expected 400/403/404 for ${bad}, got ${res.status}`);
  }

  // Valid API queries & patch sanitization
  const snapRes = await fetch(`${url}/api/snapshot?run=run-Xss001&night=night-Rpt001`);
  assert.equal(snapRes.status, 200);
  const snap = await snapRes.json();
  assert.equal(snap.selectedRun.run, 'run-Xss001');
  assert.match(snap.selectedRun.repair.patchText, /<redacted-path>/);
  assert.doesNotMatch(JSON.stringify(snap), /ExampleUser/);

  const runsRes = await fetch(`${url}/api/runs?mode=DEMO_LIVE&verdict=LOCAL_PASS`);
  assert.equal(runsRes.status, 200);
  const runsJson = await runsRes.json();
  assert.equal(runsJson.total, 1);

  const runDetailRes = await fetch(`${url}/api/runs/run-Xss001`);
  assert.equal(runDetailRes.status, 200);
  assert.equal((await fetch(`${url}/api/runs/run-NoSuch`)).status, 404);
  const nightsRes = await fetch(`${url}/api/nights`);
  assert.equal(nightsRes.status, 200);
  assert.equal((await fetch(`${url}/api/nights/night-Rpt001`)).status, 200);
  assert.equal((await fetch(`${url}/api/nights/night-NoSuch`)).status, 404);

  const reportRes = await fetch(`${url}/api/nights/night-Rpt001/report?format=md&download=1`);
  assert.equal(reportRes.status, 200);
  assert.match(reportRes.headers.get('content-disposition') ?? '', /attachment/);
  assert.match(await reportRes.text(), /night-Rpt001/);

  // SSE stream delivers initial snapshot event
  const ac = new AbortController();
  const sseRes = await fetch(`${url}/api/events`, { signal: ac.signal });
  assert.equal(sseRes.status, 200);
  const readerStream = sseRes.body!.getReader();
  const chunk = await readerStream.read();
  const text = new TextDecoder().decode(chunk.value);
  assert.match(text, /event: snapshot/);
  ac.abort();
});

test('hard-linked artifact inside run directory fails closed without reading link target', t => {
  const root = createFixtureRoot(t);
  seedLedger(root);
  seedRun(root, 'run-Lnk001', { mode: 'SIMULATED', verdict: 'LOCAL_PASS', completed: ['Explorer', 'Reproduction', 'Repair', 'Guardian'] });
  const runDir = join(root, '.chaoslab', 'p1', 'run-Lnk001');
  const patchPath = join(runDir, 'candidate.patch');
  const sentinel = join(runDir, 'sentinel.txt');
  writeFileSync(sentinel, 'hardlinked-secret');
  rmSync(patchPath);
  linkSync(sentinel, patchPath);
  const reader = new ChaosLabEvidenceReader(root, 0);
  const detail = reader.readRunDetail('run-Lnk001');
  assert.equal(detail?.repair.integrityValid, false);
  assert.equal(detail?.repair.patchText, null);
});

test('closed WAL omega.sqlite with existing sidecars stays unchanged and non-empty WAL is skipped safely', t => {
  const root = createFixtureRoot(t);
  seedLedger(root);
  seedRun(root, 'run-Wal001', {
    mode: 'DEMO_LIVE',
    verdict: 'NEEDS_REVIEW',
    omegaDiagnostic: JSON.stringify({
      stage: 'Explorer', phase: 'decision', category: 'declined', representation: 'string', length: 22,
      runId: 'durable_run_22222222-2222-4222-8222-222222222222', requestId: '00000000-0000-4000-8000-000000000002', at: Date.now(),
    }),
  });
  const dir1 = join(root, '.chaoslab', 'p1', 'run-Wal001');
  const wal1 = join(dir1, 'omega.sqlite-wal');
  const shm1 = join(dir1, 'omega.sqlite-shm');
  // Seed pre-existing 0-byte WAL + 32KB SHM sidecars (mirroring authorized historical sidecar layout)
  writeFileSync(wal1, Buffer.alloc(0));
  writeFileSync(shm1, Buffer.alloc(32768, 0x5a));
  const wal1HashBefore = createHash('sha256').update(readFileSync(wal1)).digest('hex');
  const shm1HashBefore = createHash('sha256').update(readFileSync(shm1)).digest('hex');

  const reader = new ChaosLabEvidenceReader(root, 0);
  // listRuns must never open omega.sqlite
  const listed = reader.listRuns(true);
  assert.equal(listed.length, 1);
  // readRunDetail opens closed 0-byte WAL omega.sqlite via immutable=1 without touching sidecars
  const detail1 = reader.readRunDetail('run-Wal001');
  assert.equal(detail1?.diagnostic?.category, 'declined');
  assert.equal(createHash('sha256').update(readFileSync(wal1)).digest('hex'), wal1HashBefore);
  assert.equal(createHash('sha256').update(readFileSync(shm1)).digest('hex'), shm1HashBefore);

  // Non-empty WAL must NOT be opened via immutable mode; diagnostic returns null and WAL stays intact
  seedRun(root, 'run-Wal002', {
    mode: 'DEMO_LIVE',
    verdict: 'NEEDS_REVIEW',
    omegaDiagnostic: JSON.stringify({ stage: 'Explorer', phase: 'decision', category: 'invalid-json', representation: 'string' }),
  });
  const dir2 = join(root, '.chaoslab', 'p1', 'run-Wal002');
  const wal2 = join(dir2, 'omega.sqlite-wal');
  writeFileSync(wal2, Buffer.from('non-empty-wal-bytes'));
  const wal2Before = readFileSync(wal2);
  const detail2 = reader.readRunDetail('run-Wal002');
  assert.equal(detail2?.diagnostic, null);
  assert.deepEqual(readFileSync(wal2), wal2Before);
  assert.deepEqual(readdirSync(dir2).filter(f => f.startsWith('omega.sqlite')).sort(), ['omega.sqlite', 'omega.sqlite-wal']);
});

test('concurrent DELETE-mode ledger writes are observed safely with zero sidecars and transient failures fail closed', t => {
  const root = createFixtureRoot(t);
  const ledgerPath = seedLedger(root, 120_000);
  const reader = new ChaosLabEvidenceReader(root, 0);

  const writer = new DatabaseSync(ledgerPath);
  try {
    const before = reader.readResources();
    assert.equal(before.available, true);
    assert.equal(before.lifetime.accountedRequests, 2);

    // Concurrent committed writes remain visible and never block or create sidecars
    const insert = writer.prepare('INSERT INTO usage(run,stage,at,tokens,state,requestsLeft,tokensLeft,tokenLimit) VALUES(?,?,?,?,?,?,?,?)');
    const now = Date.now();
    for (let i = 0; i < 5; i++) {
      insert.run(`run-Conc0${i}`, 'Explorer', now - 120_000, 100, 'ok', 90 - i, 7000, 8000);
      const snap = reader.readResources(now);
      assert.equal(snap.available, true);
      assert.equal(snap.lifetime.accountedRequests, 3 + i);
    }
    const ledgerFiles = readdirSync(join(root, '.chaoslab', 'p1')).filter(f => f.startsWith('usage.sqlite'));
    assert.deepEqual(ledgerFiles, ['usage.sqlite']);
  } finally {
    writer.close();
  }

  // Transient unreadable ledger (hard-linked file and corrupt DB bytes) fails closed without exposing absolute paths
  const badRoot = createFixtureRoot(t);
  const badP1 = join(badRoot, '.chaoslab', 'p1');
  const outside = mkdtempSync(join(badRoot, 'outside-'));
  const extDb = join(outside, 'usage.sqlite');
  writeFileSync(extDb, 'not-a-db');
  linkSync(extDb, join(badP1, 'usage.sqlite'));
  const badReader = new ChaosLabEvidenceReader(badRoot, 0);
  const unavailable = badReader.readResources();
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.admission, 'UNAVAILABLE');
  const health = badReader.readSystemHealth([], unavailable, false, null, null);
  assert.equal(health.ledgerReadable, false);
  assert.doesNotMatch(JSON.stringify(health), /outside-|C:\\|\/tmp\//);

  const corruptRoot = createFixtureRoot(t);
  writeFileSync(join(corruptRoot, '.chaoslab', 'p1', 'usage.sqlite'), 'corrupted-header-bytes');
  const corruptReader = new ChaosLabEvidenceReader(corruptRoot, 0);
  const corruptRes = corruptReader.readResources();
  assert.equal(corruptRes.available, false);
  assert.equal(corruptRes.admission, 'UNAVAILABLE');
});

test('interrupted mid-capability derivation and historical non-active invariant hold truthfully', t => {
  const root = createFixtureRoot(t);
  seedLedger(root);
  // Historical run that wrote Repair.intent but never wrote Repair.tool.json and is not running
  seedRun(root, 'run-Int001', {
    mode: 'DEMO_LIVE',
    verdict: 'NEEDS_REVIEW',
    completed: ['Explorer', 'Reproduction'],
    inProgressStage: 'Repair',
  });
  // Historical completed run and blocked run must never be reported active
  seedRun(root, 'run-His001', { mode: 'DEMO_LIVE', verdict: 'LOCAL_PASS', completed: ['Explorer', 'Reproduction', 'Repair', 'Guardian'] });
  seedRun(root, 'run-Blk002', { mode: 'DEMO_LIVE', verdict: 'BLOCKED', completed: ['Explorer'] });

  const reader = new ChaosLabEvidenceReader(root, 0);
  const interrupted = reader.readRunDetail('run-Int001', null);
  assert.equal(interrupted?.stages[2].state, 'interrupted');
  assert.equal(interrupted?.stages[2].phase, 'interrupted');
  assert.ok(interrupted?.stages.every(s => s.state !== 'active'));

  const hist = reader.readRunDetail('run-His001', null);
  assert.ok(hist?.stages.every(s => s.state === 'completed'));
  assert.ok(hist?.stages.every(s => s.state !== 'active'));

  const blk = reader.readRunDetail('run-Blk002', null);
  assert.equal(blk?.stages[1].state, 'blocked');
  assert.ok(blk?.stages.every(s => s.state !== 'active'));
});

test('HTTP server enforces Host/Origin security, search/pagination, zero CORS, and no path leakage', async t => {
  const root = createFixtureRoot(t);
  seedLedger(root);
  for (let i = 0; i < 15; i++) {
    const id = `run-Pag${String(i).padStart(3, '0')}`;
    seedRun(root, id, {
      mode: i % 2 === 0 ? 'SIMULATED' : 'DEMO_LIVE',
      verdict: i === 3 ? 'BLOCKED' : 'LOCAL_PASS',
      completed: i === 3 ? ['Explorer'] : ['Explorer', 'Reproduction', 'Repair', 'Guardian'],
      ...(i === 1 ? { scheduleId: 'night-Sch001' } : {}),
    });
  }
  const app = createDashboardServer({ root, host: '127.0.0.1', port: 0, runCacheTtlMs: 0 });
  const { url, port } = await app.start();
  t.after(async () => { await app.stop(); });

  // Search by run ID, search by scheduleId, pagination limit & offset, invalid query rejected
  const page1 = await (await fetch(`${url}/api/runs?limit=10&offset=0`)).json();
  assert.equal(page1.total, 15);
  assert.equal(page1.items.length, 10);
  const page2 = await (await fetch(`${url}/api/runs?limit=10&offset=10`)).json();
  assert.equal(page2.items.length, 5);

  const byRun = await (await fetch(`${url}/api/runs?q=Pag003`)).json();
  assert.equal(byRun.total, 1);
  assert.equal(byRun.items[0].run, 'run-Pag003');

  const byNight = await (await fetch(`${url}/api/runs?q=night-Sch001`)).json();
  assert.equal(byNight.total, 1);
  assert.equal(byNight.items[0].run, 'run-Pag001');

  assert.equal((await fetch(`${url}/api/runs?q=bad%20query!`)).status, 400);

  // DNS rebinding Host rejection and cross-origin Origin rejection using node:http
  const http = await import('node:http');
  const sendRaw = (headers: Record<string, string>) => new Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }>((resFn, rejFn) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/snapshot', headers }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resFn({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on('error', rejFn);
    req.end();
  });

  const evilHost = await sendRaw({ Host: 'evil.example' });
  assert.equal(evilHost.status, 403);
  assert.equal(evilHost.headers['access-control-allow-origin'], undefined);
  assert.doesNotMatch(evilHost.body, /C:\\|chaoslab-ai/);

  const subdomainHost = await sendRaw({ Host: '127.0.0.1.evil.example' });
  assert.equal(subdomainHost.status, 403);

  const evilOrigin = await sendRaw({ Host: `127.0.0.1:${port}`, Origin: 'http://evil.example' });
  assert.equal(evilOrigin.status, 403);
  assert.equal(evilOrigin.headers['access-control-allow-origin'], undefined);

  const okOrigin = await sendRaw({ Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}` });
  assert.equal(okOrigin.status, 200);
  assert.equal(okOrigin.headers['access-control-allow-origin'], undefined);

  // Static client hygiene: no inline scripts, no external URLs, SSE cleanup + reduced motion present
  const indexHtml = await (await fetch(`${url}/`)).text();
  assert.doesNotMatch(indexHtml, /https?:\/\//i);
  const appJs = await (await fetch(`${url}/app.js`)).text();
  assert.match(appJs, /beforeunload/);
  assert.match(appJs, /fetchInFlight/);
  assert.match(appJs, /visibilitychange/);
  assert.doesNotMatch(appJs, /https?:\/\//i);
  const stylesCss = await (await fetch(`${url}/styles.css`)).text();
  assert.match(stylesCss, /prefers-reduced-motion:\s*reduce/);
  assert.doesNotMatch(stylesCss, /https?:\/\//i);
});
