import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { checkForcedCleanup } from './forced-cleanup.ts';

// Offline only: never start a model session, even if credentials are configured.
export function trustedTirion(path: string, expectedDigest: string) {
  assert.ok(isAbsolute(path) && basename(path).toLowerCase() === 'tirion.exe', 'Expected absolute tirion.exe path');
  if (process.platform === 'win32') assert.match(path, /^[a-z]:\\/i);
  assert.doesNotMatch(path, /[\r\n]/);
  assert.equal(realpathSync.native(path), path, 'Require canonical path without links or traversal');
  assert.ok(lstatSync(path).isFile());
  assert.match(expectedDigest, /^[a-f0-9]{64}$/i);
  assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), expectedDigest.toLowerCase());
  return path;
}

export function verifyFixture(cwd: string, files: Record<string, string>) {
  const compareNames = (a: string, b: string) => a.localeCompare(b, 'en');
  assert.deepEqual(readdirSync(cwd).sort(compareNames), Object.keys(files).sort(compareNames));
  for (const [name, text] of Object.entries(files)) {
    const path = join(cwd, name);
    assert.ok(lstatSync(path).isFile());
    assert.equal(readFileSync(path, 'utf8'), text);
  }
}
const script = import.meta.filename;
const root = resolve('.chaoslab');

async function checkCancellation(cwd: string, reason: 'timeout' | 'cancel') {
  const worker = spawn(process.execPath, [script, '--worker'], {
    env: { SystemRoot: process.env.SystemRoot, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE },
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

if (import.meta.main && process.argv[2] === '--leaf') {
  await delay(20_000); // Bound even an orphaned test process.
} else if (import.meta.main && process.argv[2] === '--worker') {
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
} else if (import.meta.main) {
  assert.equal(process.argv.length, 2);
  await exerciseFixture(true);
}

export async function exerciseFixture(checkVersion = false) {
  mkdirSync(root, { recursive: true });
  const cwd = mkdtempSync(join(root, 'fixture-'));
  const files = {
    'price.ts': 'export const payable = (total: number, discount: number) => total - discount;\n',
    'price.test.ts': "import assert from 'node:assert/strict';\nimport { payable } from './price.ts';\nassert.equal(payable(100, 150), 0);\n",
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(cwd, name), text);
  if (checkVersion) {
    const exe = trustedTirion(process.env.CHAOSLAB_TIRION_EXE ?? '', process.env.CHAOSLAB_TIRION_SHA256 ?? '');
    const version = execFileSync(exe, ['--version'], {
      cwd, encoding: 'utf8', timeout: 10_000, shell: false,
      env: { SystemRoot: process.env.SystemRoot, PATH: '', TEMP: cwd, TMP: cwd },
    });
    assert.match(version, /tirion \d+\./i);
    console.log(version.trim(), '(version only; no repair)');
  }
  await checkCancellation(cwd, 'timeout');
  await checkCancellation(cwd, 'cancel');
  if (process.platform === 'win32') checkForcedCleanup(cwd);
  verifyFixture(cwd, files);
}
