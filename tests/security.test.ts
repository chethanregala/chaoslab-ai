import assert from 'node:assert/strict';
import { linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { openLedger } from '../src/budget.ts';
import { hash, read, save } from '../src/discovery.ts';
import { pipeline } from '../src/pipeline.ts';
import { execution } from '../src/storage.ts';

const stopped = { mode: 'SIMULATED', signal: AbortSignal.abort(), worker: async () => assert.fail('dispatch') } as const;
function disposable(t: TestContext, dir = execution()) {
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test('fresh and exact resume use the same private execution; changed protected identity blocks resume', async t => {
  const report = await pipeline(stopped);
  const dir = disposable(t, execution(report.run));
  assert.equal(report.verdict, 'BLOCKED');
  assert.deepEqual(await pipeline({ ...stopped, resume: report.run }), report);
  const manifest = join(dir, 'manifest.json');
  const json = JSON.stringify({ ...JSON.parse(JSON.parse(read(manifest)).json), tests: 'older snapshot' });
  writeFileSync(manifest, JSON.stringify({ json, digest: hash(json) }));
  await assert.rejects(pipeline({ ...stopped, resume: report.run }), { code: 'ERR_ASSERTION' });
});

test('resume is an exact ID, never a path, drive, device, stream or alias', async t => {
  const dir = disposable(t);
  for (const resume of ['', '.', '..', '../run-abcdef', '..\\run-abcdef', 'a/..\\run-abcdef', dir,
    'C:run-abcdef', 'C:\\run-abcdef', '\\\\host\\share', '\\\\?\\C:\\run-abcdef', '\\\\.\\NUL',
    'run-abcdef:stream', 'run-abcdef ', 'run-abcdef.', 'run-abcdef\n', 'run-abcde', 'run-abcdefg']) {
    await assert.rejects(pipeline({ ...stopped, resume }), { code: 'ERR_ASSERTION' });
  }
  assert.deepEqual(readdirSync(dir), []);
});

test('only fixed artifacts and the fixed SQLite file are allowed in controlled storage', t => {
  const dir = disposable(t);
  const sibling = disposable(t, mkdtempSync(`${dir}-other-`));
  const sentinel = join(sibling, 'manifest.json');
  writeFileSync(sentinel, 'untouched');
  for (const path of [sibling, sentinel, join(dir, 'other.sqlite'), 'file:usage.sqlite?mode=memory',
    'sqlite://other', '../usage.sqlite', 'C:other', `${dir}:stream`]) {
    assert.throws(() => openLedger(path));
  }
  for (const path of [sentinel, join(sibling, 'complete'), join(dir, 'unknown'), join(dir, 'status.json:stream')]) {
    assert.throws(() => save(path, 'forbidden'));
    assert.throws(() => read(path));
  }
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(readdirSync(sibling), ['manifest.json']);
  assert.equal(readFileSync(sentinel, 'utf8'), 'untouched');
  openLedger(dir).close();
  assert.deepEqual(readdirSync(dir), ['usage.sqlite']);
});

test('reject redirected execution and nested artifact parents before creation', t => {
  const dir = disposable(t);
  const outside = disposable(t, mkdtempSync(join(dirname(dir), 'outside-')));
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(outside, join(dir, 'baseline'), kind);
  assert.throws(() => save(join(dir, 'baseline/tests/checkout.test.ts'), 'bad'), /Unsafe directory/);
  const alias = disposable(t);
  rmSync(alias, { recursive: true });
  symlinkSync(outside, alias, kind);
  assert.throws(() => execution(alias.slice(-10)), /Unsafe directory/);
  assert.throws(() => openLedger(alias), /Unsafe directory/);
  assert.deepEqual(readdirSync(outside), []);
});

test('hard-linked status, evidence, ledger and SQLite sidecars fail before open or overwrite', async t => {
  const dir = disposable(t);
  const sentinel = join(dir, 'sentinel');
  writeFileSync(sentinel, 'untouched');
  for (const name of ['usage.sqlite', 'usage.sqlite-journal', 'usage.sqlite-wal', 'usage.sqlite-shm']) {
    const path = join(dir, name);
    linkSync(sentinel, path);
    assert.throws(() => openLedger(dir), /Unsafe file/);
    rmSync(path);
  }
  for (const name of ['manifest.json', 'status.json']) {
    const path = join(dir, name);
    linkSync(sentinel, path);
    await assert.rejects(pipeline({ ...stopped, resume: dir.slice(-10) }), /Unsafe file/);
    rmSync(path);
  }
  assert.deepEqual(readdirSync(dir), ['sentinel']);
  assert.equal(readFileSync(sentinel, 'utf8'), 'untouched');
});
