import assert from 'node:assert/strict';
import { linkSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { openLedger } from '../src/budget.ts';
import { create, loadNight, simulated } from '../src/night.ts';
import { recommendation } from '../src/report.ts';
import { cli } from '../src/schedule.ts';
import { resume } from '../src/scheduler.ts';
import { night, nightFile } from '../src/storage.ts';

const signal = new AbortController().signal;
test('mode-specific recommendations never qualify a fixture or authorize publication', () => {
  assert.match(recommendation('SIMULATED', false), /fixture/);
  assert.match(recommendation('DEMO_LIVE', false), /no automatic publication/);
  assert.match(recommendation('DEMO_LIVE', true), /blockers/);
});
function scratch(t: TestContext) {
  const { id } = create({ ...simulated, count: 1 });
  t.after(() => rmSync(night(id), { recursive: true, maxRetries: 3 }));
  return id;
}

test('versioned status, relative evidence, accurate simulated reports and redacted failure reasons', async t => {
  const id = scratch(t);
  const start = await cli(['status', id], signal);
  assert.equal(start.version, 1);
  assert.equal(start.reportAvailable, false);
  assert.equal(start.next?.index, 0);
  const result = await resume(id, { signal });
  assert.equal(result.mode, 'SIMULATED');
  assert.equal(result.resources?.requests, 8);
  const job = result.jobs[0];
  assert.deepEqual(job.proof?.counterexample, [0, 1]);
  assert.deepEqual(job.proof?.replays, [-1, -1, -1]);
  assert.equal(job.proof?.regressionGreen, true);
  assert.equal(job.proof?.candidate, `${job.run}/candidate.patch`);
  const db = openLedger(night(id));
  const secret = 'FAKE_PRIVATE_PROVIDER_BODY';
  for (const reason of ['authentication', secret]) db.prepare("INSERT INTO events(run,event,reason) VALUES(?,'REQUEST_STOPPED',?)").run(job.run!, reason);
  db.close();
  const regenerated = await cli(['report', id], signal);
  assert.deepEqual(regenerated.resources?.providerFailures, ['authentication', 'other']);
  assert.equal(regenerated.reportAvailable, true);
  for (const name of ['status.json','morning-report.md','morning-report.json']) {
    const text = readFileSync(nightFile(id, name), 'utf8');
    assert.match(text, /SIMULATED/);
    assert.doesNotMatch(text, /FAKE_PRIVATE|DEMO_LIVE|Authorization|GROQ_API_KEY|[A-Za-z]:\\|\/Users\//);
  }
  assert.deepEqual(JSON.parse(readFileSync(nightFile(id, 'morning-report.json'), 'utf8')), JSON.parse(JSON.stringify(regenerated)));
});

test('worker errors are not exported and terminal failures are never retried', async t => {
  const id = scratch(t);
  const fixture = t.mock.fn(async () => { throw Error('SECRET'); });
  const result = await resume(id, { signal, fixture });
  assert.equal(result.state, 'BLOCKED');
  assert.equal(result.activity.blocked, 1);
  assert.equal(result.latestGuardian, null);
  assert.equal(result.resources?.repairIntents, 1);
  assert.equal(result.resources?.repairReceipts, 0);
  assert.doesNotMatch(JSON.stringify(result), /SECRET/);
  await resume(id, { signal, fixture });
  assert.equal(fixture.mock.callCount(), 1);
});

test('corrupt snapshots and linked report targets fail closed', async t => {
  const id = scratch(t);
  const state = nightFile(id, 'state.json');
  writeFileSync(state, '{}');
  assert.throws(() => loadNight(id));
  const other = scratch(t);
  const result = await resume(other, { signal: AbortSignal.abort() });
  assert.equal(result.state, 'CANCELLED');
  const file = nightFile(other, 'morning-report.md');
  rmSync(file);
  linkSync(state, file);
  await assert.rejects(cli(['report', other], signal));
  assert.equal(readFileSync(state, 'utf8'), '{}');
});
