import assert from 'node:assert/strict';
import childProcess, { type SpawnOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runTirion } from '../src/worker.ts';

// Only the test interceptor can replace the pinned non-executable with Node.
// The actual Windows supervisor and Job run unmodified.
if (process.argv[2] === '--stand-in') {
  const observed = {
    hasKey: process.env.GROQ_API_KEY !== undefined,
    hasArgs: process.env.WORKER_ARGS !== undefined,
    files: readdirSync(process.cwd()),
  };
  if (observed.hasKey || observed.hasArgs || observed.files.length !== 1 || observed.files[0] !== 'price.ts') {
    throw Error('Unexpected child environment or workspace');
  }
  const leaf = childProcess.spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], { stdio: 'ignore' });
  if (!leaf.pid) throw Error('Missing descendant PID');
  writeFileSync(`${process.argv[3]}.tmp`, JSON.stringify({ ...observed, pids: [process.pid, leaf.pid] }));
  renameSync(`${process.argv[3]}.tmp`, process.argv[3]);
  if (process.argv[4] === 'block') await delay(30_000);
  process.exit(process.argv[4] === 'error' ? 23 : 0);
}

const windows = { skip: process.platform !== 'win32', timeout: 90_000 };
function fixture(t: TestContext) {
  mkdirSync('.chaoslab', { recursive: true });
  const dir = realpathSync.native(mkdtempSync(resolve('.chaoslab', 'job-')));
  const root = join(dir, 'isolated');
  const cwd = join(root, 'work');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, 'price.ts'), 'fixture');
  const exe = join(dir, 'tirion.exe');
  writeFileSync(exe, 'not executable');
  const env = {
    CHAOSLAB_TIRION_EXE: exe,
    CHAOSLAB_TIRION_SHA256: createHash('sha256').update('not executable').digest('hex'),
    GROQ_API_KEY: 'unavailable-to-worker',
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return { dir, cwd, root, exe };
}

test('pre-cancel never launches or inspects the workspace', async () => {
  await assert.rejects(runTirion('not a directory', AbortSignal.abort()), { name: 'AbortError' });
});

test('refuse pin mismatch, non-isolated enclosure, extra files and non-file source before spawn', windows, async t => {
  const { cwd, root, exe } = fixture(t);
  const spawn = t.mock.method(childProcess, 'spawn', () => assert.fail('unexpected launch'));
  writeFileSync(exe, 'changed');
  await assert.rejects(runTirion(cwd));
  writeFileSync(exe, 'not executable');
  writeFileSync(join(root, 'protected'), 'private');
  await assert.rejects(runTirion(cwd), /empty enclosure/);
  rmSync(join(root, 'protected'));
  mkdirSync(join(cwd, '.git'));
  await assert.rejects(runTirion(cwd));
  rmSync(join(cwd, '.git'), { recursive: true });
  rmSync(join(cwd, 'price.ts'));
  mkdirSync(join(cwd, 'price.ts'));
  await assert.rejects(runTirion(cwd), /regular price.ts/);
  assert.equal(spawn.mock.callCount(), 0);
  assert.deepEqual(readdirSync(root), ['work']);
});

for (const mode of ['success', 'error', 'cancel', 'timeout']) {
  test(`Windows Job stops the complete offline tree on ${mode}`, windows, async t => {
    const { dir, cwd, root, exe } = fixture(t);
    const receipt = join(dir, 'pids.json');
    const blocked = mode === 'cancel' || mode === 'timeout';
    const spawn = childProcess.spawn;
    t.mock.method(childProcess, 'spawn', (file: string, args: string[], options: SpawnOptions) => {
      assert.equal(options.cwd, cwd);
      assert.equal(options.shell, false);
      assert.equal(options.stdio, 'ignore');
      const env = options.env!;
      assert.equal(env.GROQ_API_KEY, undefined);
      assert.equal(env.WORKER_EXE, exe);
      assert.match(env.WORKER_ARGS!, /^--build-provider-profile chatgpt-2 --build-base-model gpt-6\.3-astra --ephemeral --access workspace --prompt-permission-mode fail-on-ask --allow-tool read_slice --allow-tool apply_patch --no-subagents --prompt "[^"\r\n]+"$/);
      assert.match(env.WORKER_ARGS!, /only price\.ts.*payable\(total, discount\)/);
      const discovered = childProcess.execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
      assert.equal(realpathSync.native(discovered.trim()), root);
      assert.equal(readFileSync(join(root, 'tirion-settings.toml'), 'utf8'), '');
      env.WORKER_EXE = process.execPath;
      env.WORKER_ARGS = `"${import.meta.filename}" --stand-in "${receipt}" ${blocked ? 'block' : mode}`;
      return spawn(file, args, options);
    });
    const controller = new AbortController();
    const deadline = new AbortController();
    if (mode === 'timeout') t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
    const run = runTirion(cwd, controller.signal);
    if (blocked) {
      let waiting = true;
      const ready = async () => { while (waiting && !existsSync(receipt)) await delay(25); };
      try { await Promise.race([ready(), run]); } finally { waiting = false; }
      if (mode === 'cancel') controller.abort();
      else deadline.abort(new DOMException('time expired', 'TimeoutError'));
      await assert.rejects(run, { name: mode === 'cancel' ? 'AbortError' : 'TimeoutError' });
    } else if (mode === 'error') {
      await assert.rejects(run, /exit 23/);
    } else {
      await run;
    }
    const observed = JSON.parse(readFileSync(receipt, 'utf8'));
    const validate = ({ hasKey, hasArgs, files, pids }: typeof observed) => {
      assert.equal(hasKey, false);
      assert.equal(hasArgs, false);
      assert.deepEqual(files, ['price.ts']);
      assert.equal(pids.length, 2);
      assert.ok(pids.every((pid: number) => Number.isSafeInteger(pid) && pid > 0));
      assert.equal(new Set(pids).size, 2);
    };
    validate(observed);
    if (mode === 'success') {
      for (const fault of [{ hasKey: true }, { hasArgs: true }, { files: ['extra'] }, { pids: [1, null] }]) {
        assert.throws(() => validate({ ...observed, ...fault }), { code: 'ERR_ASSERTION' });
      }
    }
    const pids: number[] = observed.pids;
    for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.deepEqual(readdirSync(dirname(cwd)), ['work']);
    assert.deepEqual(readdirSync(cwd), ['price.ts']);
  });
}
