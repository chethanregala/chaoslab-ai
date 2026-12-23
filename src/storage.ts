import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { stages } from './contracts.ts';

const app = realpathSync.native(resolve(import.meta.dirname, '..'));
const privateDir = join(app, '.chaoslab');
const runtime = join(privateDir, 'p1');
const runId = /^run-[A-Za-z0-9]{6}$/;

// Check each existing component, not only the final realpath. This assumes a
// private tree: Node path checks cannot prevent a concurrent rename after check.
function directory(path: string) {
  assert.ok(lstatSync(path).isDirectory() && realpathSync.native(path) === path, 'Unsafe directory');
  return path;
}

function runtimeRoot(create = false) {
  for (const path of [privateDir, runtime]) {
    if (create) mkdirSync(path, { recursive: true });
    directory(path);
  }
  return runtime;
}

const nights = join(privateDir, 'p2');
export function night(id?: string) {
  if (id !== undefined) assert.match(id, /^night-[A-Za-z0-9]{6}$/);
  for (const path of [privateDir, nights]) {
    if (id === undefined) mkdirSync(path, { recursive: true });
    directory(path);
  }
  if (id === undefined) return directory(mkdtempSync(join(nights, 'night-')));
  assert.ok(readdirSync(nights).includes(id));
  return directory(join(nights, id));
}

export function nightFile(id: string, name: string) {
  const root = night(id);
  assert.match(name, /^(?:state\.json|status\.json|morning-report\.(?:json|md)|draft-[a-f0-9]{32}|(?:owner|live|usage)\.sqlite)$/);
  const path = join(name === 'live.sqlite' ? nights : root, name);
  if (name.endsWith('.sqlite')) for (const suffix of ['-wal', '-shm', '-journal']) checkedFile(path + suffix);
  return checkedFile(path);
}

export function publishNight(id: string, name: string, text: string) {
  assert.match(name, /^(?:state\.json|status\.json|morning-report\.(?:json|md))$/);
  const draft = `draft-${randomBytes(16).toString('hex')}`;
  fs.writeFileSync(nightFile(id, draft), text, { flag: 'wx', flush: true });
  fs.renameSync(nightFile(id, draft), nightFile(id, name));
}

export function execution(resume?: string, schedule?: string) {
  if (resume !== undefined) assert.match(resume, runId);
  const root = schedule === undefined ? runtimeRoot(resume === undefined) : night(schedule);
  if (resume === undefined) return directory(mkdtempSync(join(root, 'run-')));
  // Select an existing entry by exact identity, including case on Windows.
  const entry = readdirSync(root).find(name => name === resume);
  assert.ok(entry, 'Unknown execution');
  return directory(join(root, entry));
}

function checkedFile(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info) assert.ok(info.isFile() && info.nlink === 1 && realpathSync.native(path) === path, 'Unsafe file');
  return path;
}

export function runDirectory(dir: string) {
  const [id, run] = relative(nights, dir).split(sep);
  if (runId.test(run) && dir === join(nights, id, run)) return directory(join(night(id), run));
  const name = relative(runtime, dir);
  assert.ok((runId.test(name) || /^test-[A-Za-z0-9]{6}$/.test(name)) && dir === join(runtime, name), 'Invalid storage');
  return directory(join(runtimeRoot(), name));
}

export function database(dir: string, name: 'omega.sqlite' | 'usage.sqlite') {
  assert.ok(name === 'omega.sqlite' || name === 'usage.sqlite');
  const id = relative(nights, dir);
  if (name === 'usage.sqlite' && /^night-[A-Za-z0-9]{6}$/.test(id) && dir === join(nights, id)) return nightFile(id, name);
  const parent = dir === 'live' && name === 'usage.sqlite' ? runtimeRoot() : runDirectory(dir);
  const path = join(parent, name);
  for (const suffix of ['-wal', '-shm', '-journal']) checkedFile(path + suffix);
  return checkedFile(path);
}

const artifacts = new Set([
  'manifest.json', 'status.json', 'checkpoint.json', 'checkpoint.json.tmp',
  'journal.json', 'paused', 'complete', 'candidate.patch', 'isolation/checkout/price.ts',
  ...stages.flatMap(stage => ['intent', 'receipt', 'json', 'tool.json', 'decision.intent', 'decision', 'ack.intent', 'ack'].map(ext => `${stage}.${ext}`)),
]);
const snapshotFile = /^(?:baseline|verify-[A-Za-z0-9]{6}\/snapshot)\/(?:examples\/checkout\/price|tests\/(?:checkout|regression)\.test)\.ts$/;

export function artifact(path: string) {
  const [schedule] = relative(nights, path).split(sep);
  const root = schedule.startsWith('night-') ? night(schedule) : runtime;
  const [id, ...parts] = relative(root, path).split(sep);
  const name = parts.join('/');
  assert.ok(artifacts.has(name) || snapshotFile.test(name) || /^status\.[a-f0-9]{32}\.tmp$/.test(name), 'Unknown artifact');
  let parent = runDirectory(join(root, id));
  assert.equal(path, join(parent, ...parts));
  for (const part of parts.slice(0, -1)) parent = directory(join(parent, part));
  return checkedFile(join(parent, parts.at(-1)!));
}

// Never reuse, delete or promote an abandoned draft. Only this writer's
// exclusive, flushed file can replace the checked authoritative status.
export function publishStatus(dir: string, report: object) {
  const final = artifact(join(dir, 'status.json'));
  const tmp = artifact(join(dir, `status.${randomBytes(16).toString('hex')}.tmp`));
  fs.writeFileSync(tmp, JSON.stringify(report), { flag: 'wx', flush: true });
  fs.renameSync(artifact(tmp), artifact(final));
}

export function protectedFile(name: 'examples/checkout/price.ts' | 'tests/checkout.test.ts') {
  const path = join(app, name);
  directory(dirname(path));
  return checkedFile(path);
}
