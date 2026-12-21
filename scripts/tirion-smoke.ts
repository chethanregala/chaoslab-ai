import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { checkForcedCleanup } from './forced-cleanup.ts';

// Offline only: never start a model session, even if credentials are configured.
assert.equal(process.platform, 'win32', 'This process-tree probe requires Windows');
const script = import.meta.filename;
const root = resolve('.chaoslab');

async function checkCancellation(cwd: string, reason: 'timeout' | 'cancel') {
  const worker = spawn(process.execPath, [script, '--worker'], {
    cwd, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true,
  });
  const closed = once(worker, 'close');
  const [leaf] = await once(worker, 'message', { signal: AbortSignal.timeout(10_000) });
  assert.ok(worker.pid && Number.isSafeInteger(leaf) && leaf > 0);
  process.kill(leaf, 0); // Existence check only.
  const cancellation = new AbortController();
  const signal = reason === 'timeout' ? AbortSignal.timeout(250) : cancellation.signal;
  const stopped = once(signal, 'abort');
  if (reason === 'cancel') cancellation.abort();
  await stopped;
  assert.equal(worker.exitCode, null);
  worker.send('cancel');
  const [code] = await closed;
  assert.equal(code, 0);
  for (const pid of [worker.pid, leaf]) {
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
  console.log(`OFFLINE: cooperative ${reason} stopped both owned Node processes`);
}

if (process.argv[2] === '--leaf') {
  await delay(20_000); // Bound even an orphaned test process.
} else if (process.argv[2] === '--worker') {
  const leaf = spawn(process.execPath, [script, '--leaf'], { stdio: 'ignore' });
  await once(leaf, 'spawn');
  const closed = once(leaf, 'close');
  const message = once(process, 'message', { signal: AbortSignal.timeout(5000) });
  process.send!(leaf.pid);
  try {
    assert.deepEqual(await message, ['cancel', undefined]);
  } finally {
    leaf.kill();
    await closed;
    process.disconnect();
  }
} else {
  mkdirSync(root, { recursive: true });
  const cwd = mkdtempSync(join(root, 'fixture-'));
  const files = {
    'price.ts': 'export const payable = (total: number, discount: number) => total - discount;\n',
    'price.test.ts': "import assert from 'node:assert/strict';\nimport { payable } from './price.ts';\nassert.equal(payable(100, 150), 0);\n",
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(cwd, name), text);
  const version = execFileSync('tirion.exe', ['--version'], { cwd, encoding: 'utf8', timeout: 10_000 });
  assert.match(version, /tirion \d+\./i);
  console.log(version.trim(), '(version only; no repair)');
  await checkCancellation(cwd, 'timeout');
  await checkCancellation(cwd, 'cancel');
  checkForcedCleanup(cwd);
  assert.deepEqual(readdirSync(cwd).sort(), Object.keys(files).sort());
  for (const [name, text] of Object.entries(files)) assert.equal(readFileSync(join(cwd, name), 'utf8'), text);
}
