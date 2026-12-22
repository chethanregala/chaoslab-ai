import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { stages } from '../src/contracts.ts';
import { explore, original, read, regression, reproduce, source } from '../src/discovery.ts';
import { guard, repair, workspace } from '../src/guardian.ts';
import { pipeline } from '../src/pipeline.ts';

const mode = 'SIMULATED';
const root = resolve('.chaoslab/p1');
mkdirSync(root, { recursive: true });
const scratch = () => mkdtempSync(join(root, 'test-'));
// Test double only. Production repair has no reference to this module.
async function fixture(cwd: string) {
  assert.deepEqual(readdirSync(cwd), ['price.ts']);
  const path = join(cwd, 'price.ts');
  writeFileSync(path, read(path).replace('total - discount', 'total < discount ? 0 : total - discount'));
}

test('SIMULATED Omega recovery after repair, green Guardian, repeated resume never repeats worker', async () => {
  let calls = 0;
  const worker = async (cwd: string) => { calls++; await fixture(cwd); };
  const first = await pipeline({ mode, worker, interruptAfter: 'Repair' });
  assert.deepEqual(first.completed, stages.slice(0, 3));
  assert.equal(first.verdict, 'NEEDS_REVIEW');
  const options = { mode, worker, resume: first.run } as const;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { pipeline } from './src/pipeline.ts';
    const result = await pipeline({ mode: 'SIMULATED', resume: process.argv[1],
      worker: async () => { throw Error('repeated repair'); } });
    console.log(JSON.stringify(result));
  `, first.run], { encoding: 'utf8', timeout: 90000 });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.deepEqual(result.completed, stages);
  assert.equal(result.verdict, 'LOCAL_PASS');
  assert.deepEqual(await pipeline(options), result);
  const dir = join(root, first.run);
  const proof = JSON.parse(JSON.parse(read(join(dir, 'Guardian.json'))).json);
  assert.equal(proof.seeds.length, 3);
  writeFileSync(join(dir, 'candidate.patch'), 'changed');
  assert.notEqual((await pipeline(options)).verdict, 'LOCAL_PASS');
  writeFileSync(join(dir, 'Explorer.json'), '{}');
  assert.equal((await pipeline(options)).verdict, 'NEEDS_REVIEW');
  assert.equal(calls, 1);
});

test('SIMULATED interrupted worker is fenced, never relaunched', async () => {
  let calls = 0;
  const worker = async () => { calls++; throw Error('uncertain'); };
  const first = await pipeline({ mode, worker });
  assert.deepEqual(first.completed, stages.slice(0, 2));
  assert.equal((await pipeline({ mode, worker, resume: first.run })).verdict, 'NEEDS_REVIEW');
  assert.equal(calls, 1);
});

test('CI cannot dispatch a live run', async t => {
  const prior = process.env.CI;
  process.env.CI = 'true';
  t.after(() => { if (prior === undefined) delete process.env.CI; else process.env.CI = prior; });
  await assert.rejects(pipeline({ mode: 'DEMO_LIVE' }), /No live CI/);
});

test('reject invalid run IDs and stop before dispatch on cancellation', async () => {
  await assert.rejects(pipeline({ mode, worker: fixture, resume: '../other' }));
  const result = await pipeline({ mode, worker: fixture, signal: AbortSignal.abort() });
  assert.equal(result.verdict, 'BLOCKED');
  assert.deepEqual(result.completed, []);
});

test('discovery accepts exactly signed 32-bit seeds, excluding negative zero', async () => {
  for (const seed of [0, 2026, -2147483648, 2147483647]) assert.equal((await explore(seed)).seed, seed);
  for (const seed of [-0, -2147483649, 2147483648, 0.5, -1.5, NaN, Infinity, -Infinity]) {
    await assert.rejects(explore(seed), /Invalid signed 32-bit seed/);
  }
});

test('seeded shrink, exact replay, reject forged, missing or unstable findings', async () => {
  const finding = await explore(2026);
  assert.ok(finding.shrinks > 0 && finding.actual < 0);
  assert.deepEqual(finding.input, [0, 1]);
  assert.equal(finding.actual, -1);
  assert.equal(finding.expected, 0);
  assert.equal(finding.path, '7:0:1:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0');
  assert.deepEqual((await explore(finding.seed, finding.path)).input, finding.input);
  await assert.rejects(explore(0, undefined, () => 0));
  await assert.rejects(reproduce(scratch(), { ...finding, path: 'invalid' }));
  await assert.rejects(reproduce(scratch(), { ...finding, input: [0.5, 1] }));
  let hits = 0;
  await assert.rejects(reproduce(scratch(), finding, (a, b) => {
    if (a === finding.input[0] && b === finding.input[1] && ++hits > 2) return 0;
    return a - b;
  }));
});

test('Guardian rejects altered protected tests, patch, extra config and changed source', async () => {
  const dir = scratch();
  const proof = await reproduce(dir, await explore(2026));
  assert.deepEqual(proof.replays, Array(3).fill(proof.finding.actual));
  const receipt = await repair(dir, proof, fixture, 'offline fixture');
  const reject = async () => assert.equal((await guard(dir, proof, receipt)).verdict, 'REJECTED');
  for (const path of [join(dir, 'baseline', regression), join(dir, 'baseline', original),
    join(dir, 'baseline', source), join(dir, 'candidate.patch'), join(workspace(dir), 'price.ts')]) {
    const bytes = read(path);
    writeFileSync(path, 'tampered');
    await reject();
    writeFileSync(path, bytes);
  }
  writeFileSync(join(workspace(dir), 'package.json'), '{}');
  await reject();
});

for (const expression of ['total - discount', 'process.exit(0)', '0']) {
  test(`Guardian rejects no-op, executable or wrong arithmetic: ${expression}`, async () => {
    const dir = scratch();
    const proof = await reproduce(dir, await explore(2026));
    const receipt = await repair(dir, proof, async cwd => {
      writeFileSync(join(cwd, 'price.ts'), read(source).replace('total - discount', expression));
    }, 'offline fixture');
    assert.equal((await guard(dir, proof, receipt)).verdict, 'REJECTED');
  });
}
