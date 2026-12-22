import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { metered, model, openLedger, Paused, reserve } from '../src/budget.ts';
import { pipeline } from '../src/pipeline.ts';
import { reconcile } from '../src/reconcile.ts';
import { artifact, execution, publishStatus } from '../src/storage.ts';

function scratch(t: TestContext) {
  mkdirSync('.chaoslab/p1', { recursive: true });
  const dir = mkdtempSync(resolve('.chaoslab/p1/test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}
const evidence = createHash('sha256').update('disposable provider statement').digest('hex');
const args = (id: string, reason: string, n: number) => ['--authorize', id, reason, String(n), evidence];
const endpoint = 'https://api.groq.com/openai/v1/chat/completions';
const request = { method: 'POST', body: JSON.stringify({ model }) };
async function failure(t: TestContext) {
  const db = openLedger(':memory:');
  t.after(() => db.close());
  const send = async () => new Response(null, { status: 503 });
  await assert.rejects(metered(db, 'test', 'Explorer', send, new AbortController().signal, () => 100)(endpoint, request), Paused);
  const id = String(db.prepare('SELECT request FROM provider_failures').get()?.request);
  const usage = db.prepare('SELECT * FROM usage').get()!;
  return { db, id, usage };
}

test('verified actual, rejected and unused records have distinct accounting without changing history', async t => {
  for (const reason of ['provider-actual', 'provider-rejected', 'provider-unused']) {
    const { db, id, usage } = await failure(t);
    const amount = reason === 'provider-actual' ? 245 : 0;
    const decision = args(id, reason, amount);
    assert.throws(() => reserve(db, 'next', 'Explorer', 1, 100000000), Paused);
    assert.equal(reconcile(db, decision).inserted, true);
    assert.equal(reconcile(db, decision).inserted, false);
    assert.throws(() => reconcile(db, args(id, 'provider-actual', 55)), /Conflicting/);
    assert.deepEqual(db.prepare('SELECT * FROM usage').get(), usage);
    assert.equal(db.prepare('SELECT count(*) n FROM settlements').get()?.n, 1);
    assert.equal(db.prepare('SELECT tokens FROM effective_usage').get()?.tokens, reason === 'provider-unused' ? undefined : amount);
    assert.ok(reserve(db, 'next', 'Explorer', 1, 101));
  }
});

test('active send, bad evidence, missing authorization, excessive bound or transaction failure retain the fence', async t => {
  const { db, id, usage } = await failure(t);
  const decision = args(id, 'provider-bound', Number(usage.tokens));
  for (const invalid of [decision.slice(1), [...decision.slice(0, 4), 'unsafe'], args(id, 'provider-bound', 0),
    args(id, 'provider-bound', Number(usage.tokens) + 1), args(id, 'provider-unused', 1)]) {
    assert.throws(() => reconcile(db, invalid));
  }
  db.exec("UPDATE usage SET state='sending'");
  assert.throws(() => reconcile(db, decision), /Active/);
  db.exec(`UPDATE usage SET state='paused'; CREATE TRIGGER reject_audit AFTER INSERT ON settlements
    BEGIN SELECT RAISE(ABORT,'injected failure'); END;`);
  assert.throws(() => reconcile(db, decision), /injected failure/);
  assert.equal(db.prepare('SELECT count(*) n FROM settlements').get()?.n, 0);
  assert.throws(() => reserve(db, 'next', 'Explorer', 1, 100000000), Paused);
});

test('measured consumption cannot be reduced by settlement after missing quota', t => {
  const db = openLedger(':memory:');
  t.after(() => db.close());
  const send = async () => Response.json({ model, usage: { prompt_tokens: 81, completion_tokens: 12 } });
  const transport = metered(db, 'run', 'Explorer', send, new AbortController().signal);
  return assert.rejects(transport(endpoint, request), Paused).then(() => {
    const id = String(db.prepare('SELECT request FROM provider_failures').get()?.request);
    assert.throws(() => reconcile(db, args(id, 'provider-unused', 0)));
    assert.throws(() => reconcile(db, args(id, 'provider-bound', 100)));
    assert.equal(reconcile(db, args(id, 'provider-actual', 93)).actual, 93);
  });
});

test('legacy paused row can be bounded only with attested evidence; full tokens and request count still apply', async t => {
  const { db, id, usage } = await failure(t);
  db.exec('DELETE FROM provider_failures'); // disposable P1.10 layout, no diagnostics row
  const tokens = Number(usage.tokens);
  const receipt = reconcile(db, args(id, 'provider-bound', tokens - 1));
  assert.equal(receipt.actual, null);
  assert.equal(db.prepare('SELECT tokens FROM effective_usage').get()?.tokens, tokens);
  assert.deepEqual(db.prepare('SELECT * FROM usage').get(), usage);
  assert.equal(reserve(db, 'next', 'Explorer', 4001 - tokens, 101), null);
  for (let i = 0; i < 3; i++) {
    assert.ok(reserve(db, 'next', 'Explorer', 1, 101));
    db.exec("UPDATE usage SET state='ok' WHERE state='sending'");
  }
  assert.equal(reserve(db, 'next', 'Explorer', 1, 102), null);
});

test('interruption leaves previous status authoritative; abandoned or linked drafts are never promoted', t => {
  const dir = scratch(t);
  const path = join(dir, 'status.json');
  const stale = `${path}.tmp`;
  writeFileSync(stale, 'incomplete');
  publishStatus(dir, { step: 1 });
  let draft = '';
  const rename = t.mock.method(fs, 'renameSync', (from: string) => {
    draft = from;
    throw Error('interruption');
  });
  assert.throws(() => publishStatus(dir, { step: 2 }), /interruption/);
  rename.mock.restore();
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).step, 1);
  assert.equal(JSON.parse(readFileSync(draft, 'utf8')).step, 2);
  const sentinel = join(dir, 'sentinel');
  linkSync(draft, sentinel);
  assert.throws(() => artifact(draft), /Unsafe file/);
  publishStatus(dir, { step: 3 });
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).step, 3);
  assert.equal(JSON.parse(readFileSync(sentinel, 'utf8')).step, 2);
  assert.equal(readFileSync(stale, 'utf8'), 'incomplete');
});

test('Omega persists blocked status; settlement survives restart and permits only a fresh simulated repair', async t => {
  const dir = scratch(t);
  const worker = t.mock.fn(async (cwd: string) => {
    const path = join(cwd, 'price.ts');
    writeFileSync(path, readFileSync(path, 'utf8').replace('total - discount', 'Math.max(0, total - discount)'));
  });
  const options = { mode: 'SIMULATED', worker, testLedgerDir: dir } as const;
  const offline = t.mock.fn(async () => new Response(null, { status: 429 }));
  const first = await pipeline({ ...options, offline });
  const original = execution(first.run);
  t.after(() => rmSync(original, { recursive: true, maxRetries: 3 }));
  assert.equal(first.verdict, 'BLOCKED');
  assert.deepEqual(first.completed, []);
  assert.equal(offline.mock.callCount(), 1);
  assert.equal(worker.mock.callCount(), 0);
  const db = openLedger(dir);
  try {
    const failed = db.prepare("SELECT * FROM events WHERE event='REQUEST_STOPPED'").get()!;
    assert.equal(failed.reason, 'rate-limit');
    assert.throws(() => reserve(db, 'other', 'Explorer', 1, 120001), Paused);
    reconcile(db, args(String(failed.request), 'provider-bound', Number(failed.reservedTokens)));
  } finally { db.close(); }
  const fresh = await pipeline(options);
  t.after(() => rmSync(execution(fresh.run), { recursive: true, maxRetries: 3 }));
  assert.notEqual(fresh.run, first.run);
  assert.equal(fresh.verdict, 'LOCAL_PASS');
  assert.equal(worker.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(readFileSync(join(original, 'status.json'), 'utf8')), first);
  const reopened = openLedger(dir);
  try {
    assert.equal(reopened.prepare('SELECT evidenceHash FROM settlements').get()?.evidenceHash, evidence);
    assert.equal(reopened.prepare("SELECT count(*) n FROM usage WHERE state='paused'").get()?.n, 1);
    assert.equal(reopened.prepare("SELECT count(*) n FROM usage WHERE state='ok'").get()?.n, 8);
  } finally { reopened.close(); }
});
