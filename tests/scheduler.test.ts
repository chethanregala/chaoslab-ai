import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { openLedger } from '../src/budget.ts';
import { stages } from '../src/contracts.ts';
import { tools } from '../src/protocol.ts';
import { admission, create, loadNight, overnight, own, persist, simulated, validate } from '../src/night.ts';
import { cli } from '../src/schedule.ts';
import { resume } from '../src/scheduler.ts';
import { night, nightFile } from '../src/storage.ts';

const signal = new AbortController().signal;
function scratch(t: TestContext, count = 1) {
  const s = create({ ...simulated, count, intervalMs: 45000 });
  t.after(() => rmSync(night(s.id), { recursive: true, maxRetries: 3 }));
  return s;
}

test('strict window, cardinality, live authorization and CLI arguments', async t => {
  validate(overnight);
  for (const config of [{ count: 0 }, { count: 7 }, { count: 1.5 }, { intervalMs: 0 }, { intervalMs: Infinity },
    { durationMs: -1 }, { durationMs: simulated.intervalMs }, { extra: true }, { ...overnight, count: 5 }]) {
    assert.throws(() => validate({ ...simulated, ...config }));
  }
  const { id } = scratch(t);
  for (const args of [[], ['start', '--live'], ['start', '--simulated', 'more'], ['resume', id, '--authorize-live'],
    ['status', '../outside'], ['status', id, 'extra'], ['unknown', id], ['report', id]]) await assert.rejects(cli(args, signal));
  assert.equal((await cli(['status', id], signal)).state, 'SCHEDULED');
  assert.throws(() => nightFile(id, '../status.json'));
});

test('rolling hour/day, minute, provider headroom and old unsolved dispatches', t => {
  const db = openLedger(':memory:');
  t.after(() => db.close());
  const add = db.prepare("INSERT INTO usage(at,tokens,state) VALUES(?,?,'ok')");
  const now = 100000000;
  assert.equal(admission(db, now), 'READY');
  add.run(now, 1);
  assert.equal(admission(db, now), 'DEFERRED');
  for (let i = 0; i < 4; i++) add.run(now, 1);
  assert.equal(admission(db, now + 60000), 'DEFERRED');
  assert.equal(admission(db, now + 3600000), 'READY');
  db.exec('UPDATE usage SET requestsLeft=7');
  assert.equal(admission(db, now + 3600000), 'DEFERRED');
  db.exec('UPDATE usage SET requestsLeft=90,tokens=18000');
  assert.equal(admission(db, now + 3600000), 'DEFERRED');
  db.exec("UPDATE usage SET state='paused'");
  assert.equal(admission(db, now * 2), 'BLOCKED');
});

test('isolated accounting fence and deferral prevent even the first pipeline', async t => {
  for (const state of ['paused', 'ok']) {
    const { id } = scratch(t);
    const db = openLedger(night(id));
    db.prepare('INSERT INTO usage(at,tokens,state,requestsLeft) VALUES(0,1343,?,0)').run(state);
    db.close();
    const result = await resume(id, { signal });
    assert.equal(result.activity.started, 0);
    assert.equal(result.state, 'BLOCKED');
    assert.equal(result.activity.deferred, state === 'ok' ? 1 : 0);
    assert.equal(result.accountFence?.uncertain, Number(state === 'paused'));
  }
});

test('a blocked third slot fences all three remaining slots before dispatch', async t => {
  const s = create({ ...simulated, count: 6 });
  t.after(() => rmSync(night(s.id), { recursive: true, maxRetries: 3 }));
  s.start -= 2 * s.config.intervalMs;
  s.end = s.start + s.config.durationMs;
  for (const job of s.jobs) {
    job.due = s.start + job.index * s.config.intervalMs;
    if (job.index < 2) {
      job.state = 'COMPLETED';
      job.started = job.due;
      job.finished = job.due + 1;
    }
  }
  persist(s);
  const db = openLedger(night(s.id));
  db.prepare("INSERT INTO usage(at,tokens,state) VALUES(0,1366,'paused')").run();
  db.close();
  const result = await resume(s.id, { signal });
  assert.equal(result.state, 'BLOCKED');
  assert.equal(result.jobs[2].state, 'BLOCKED');
  assert.equal(result.jobs[2].failure, 'ACCOUNTING');
  for (const job of result.jobs.slice(3)) {
    assert.deepEqual([job.state, job.failure, job.attempts, job.repairIntents, job.run], ['SKIPPED', 'UNSAFE', 0, 0, undefined]);
  }
});

test('exclusive writer prevents a second process and Ctrl+C ends a cancellable wait', async t => {
  const s = scratch(t);
  const release = own(s.id);
  const contender = spawnSync(process.execPath, ['src/schedule.ts', 'resume', s.id], { timeout: 30000 });
  release();
  assert.equal(contender.status, 1);
  assert.equal(loadNight(s.id).events.length, 0);
  s.start += 60000;
  s.jobs[0].due = s.start;
  s.end += 60000;
  persist(s);
  const controller = new AbortController();
  const running = resume(s.id, { signal: controller.signal });
  await assert.rejects(resume(s.id, { signal }), /locked/);
  controller.abort();
  assert.equal((await running).state, 'CANCELLED');
  assert.equal(loadNight(s.id).jobs[0].attempts, 0);
});

test('expired windows and missed slots never launch catch-up bursts', async t => {
  const s = scratch(t, 2);
  s.start -= 130000;
  s.end -= 130000;
  s.jobs.forEach(job => { job.due -= 130000; });
  persist(s);
  const result = await resume(s.id, { signal });
  assert.equal(result.activity.skipped, 2);
  assert.equal(result.jobs[0].failure, 'MISSED');
  const short = scratch(t);
  short.config.durationMs = 1;
  short.end = short.start + 1;
  persist(short);
  assert.equal((await resume(short.id, { signal })).jobs[0].failure, 'WINDOW');
});

function crash(id: string, duringWorker = false) {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { resume } from './src/scheduler.ts';
    const stop = () => process.kill(process.pid, 'SIGKILL');
    const options = process.argv[2] === 'true' ? { fixture: stop } : { afterRepairCheckpoint: stop };
    await resume(process.argv[1], { signal: new AbortController().signal, ...options });
  `, id, String(duringWorker)], { timeout: 90000, encoding: 'utf8' });
  assert.ifError(child.error);
  assert.notEqual(child.status, 0);
  const s = loadNight(id);
  assert.equal(s.state, 'RUNNING', child.stderr);
  assert.equal(s.jobs[0].repairIntents, 1);
  return s.jobs[0].run!;
}

test('kill actual scheduler after durable Repair; resume same Omega job, continue next slot exactly once', async t => {
  const { id } = scratch(t, 2);
  const run = crash(id);
  const result = await cli(['resume', id], signal);
  assert.equal(result.state, 'COMPLETED', JSON.stringify(result.jobs));
  assert.equal(result.jobs[0].run, run);
  assert.equal(result.activity.recovered, 1);
  assert.equal(result.activity.completed, 2);
  assert.ok(result.jobs[1].started! >= result.jobs[0].finished!);
  assert.equal(result.resources?.repairIntents, 2);
  assert.equal(result.resources?.requests, 16);
  assert.equal(result.resources.tokens, 2400);
  // Both the recovered slot and the fresh slot must retain one complete protocol
  // sequence per stage in the same disposable ledger, without replaying Repair.
  const db = openLedger(night(id));
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM usage').get()?.n, 16);
    const events = db.prepare(`SELECT event, tool, argumentsValid, receipt FROM protocol_events
      WHERE run=? AND stage=? ORDER BY id`);
    for (const job of result.jobs) {
      assert.equal(job.proof?.baselineRed, true);
      assert.equal(job.proof?.regressionGreen, true);
      assert.equal(job.proof?.propertyCases, 600);
      assert.deepEqual(job.proof?.done, stages);
      for (const stage of stages) {
        const rows = events.all(job.run!, stage);
        assert.deepEqual(rows.map(row => row.event), ['MODEL_RESPONSE_RECEIVED', 'DECISION_RECEIVED',
          'DECISION_VALIDATED', 'TOOL_EXECUTION_STARTED', 'TOOL_EXECUTION_COMPLETED', 'TOOL_RECEIPT_CREATED',
          'MODEL_RESPONSE_RECEIVED', 'ACKNOWLEDGMENT_VALIDATED']);
        assert.equal(rows[2].tool, tools[stage]);
        assert.equal(rows[2].argumentsValid, 1);
        assert.equal(rows[7].receipt, 1);
      }
    }
  } finally { db.close(); }
  assert.equal(result.uniqueDefects, 1);
  assert.equal(result.discoveries, 2);
  assert.equal(result.latestGuardian, 'LOCAL_PASS');
  assert.equal(result.jobs[0].proof?.propertyCases, 600);
  assert.ok(existsSync(nightFile(id, 'morning-report.md')));
  const before = readFileSync(nightFile(id, 'state.json'));
  assert.deepEqual(await resume(id, { signal }), result);
  assert.deepEqual(readFileSync(nightFile(id, 'state.json')), before);
});

for (const phase of ['decision', 'intent', 'capability', 'ack']) {
  test(`checkout-v2 process killed at Repair ${phase} never duplicates a capability or request`, async t => {
    const { id } = scratch(t);
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { resume } from './src/scheduler.ts';
      await resume(process.argv[1], { signal: new AbortController().signal, boundary(stage, at) {
        if (stage === 'Repair' && at === process.argv[2]) process.kill(process.pid, 'SIGKILL');
      } });
    `, id, phase], { timeout: 90000, encoding: 'utf8' });
    assert.ifError(child.error);
    assert.notEqual(child.status, 0);
    const before = loadNight(id).jobs[0];
    assert.equal(before.state, 'RUNNING', child.stderr);
    assert.equal(before.repairIntents, Number(phase === 'capability' || phase === 'ack'));
    const result = await resume(id, { signal });
    assert.equal(result.jobs[0].run, before.run);
    const ambiguous = phase === 'intent';
    assert.equal(result.state, ambiguous ? 'BLOCKED' : 'COMPLETED', JSON.stringify(result.jobs));
    assert.equal(result.resources?.requests, ambiguous ? 5 : 8);
    assert.equal(result.resources?.repairIntents, ambiguous ? 0 : 1);
    assert.equal(result.resources?.repairReceipts, ambiguous ? 0 : 1);
    assert.equal(result.latestGuardian, ambiguous ? null : 'LOCAL_PASS');
  });
}

test('kill during worker leaves an ambiguous intent; restart cannot invoke repair again', async t => {
  const { id } = scratch(t);
  crash(id, true);
  const fixture = t.mock.fn(async () => assert.fail('duplicate'));
  const result = await resume(id, { signal, fixture });
  assert.equal(result.state, 'BLOCKED');
  assert.equal(result.jobs[0].verdict, 'NEEDS_REVIEW');
  assert.equal(result.resources?.repairReceipts, 0);
  assert.equal(fixture.mock.callCount(), 0);
});
