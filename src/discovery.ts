import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { artifact, protectedFile, runDirectory } from './storage.ts';
import { join, resolve } from 'node:path';
import * as fc from 'fast-check';
import { payable } from '../examples/checkout/price.ts';
import type { Finding, Regression } from './contracts.ts';

export const source = 'examples/checkout/price.ts';
export const original = 'tests/checkout.test.ts';
export const regression = 'tests/regression.test.ts';
export const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export function read(path: string) {
  path = path === source || path === original ? protectedFile(path) : artifact(path);
  const info = lstatSync(path);
  assert.ok(info.isFile() && info.nlink === 1 && info.size <= 8192);
  return readFileSync(path, 'utf8');
}
export function save(path: string, text: string) {
  writeFileSync(artifact(path), text, { flag: 'wx', flush: true });
}
export function snapshot(dir: string, price: string, test: string) {
  mkdirSync(dir);
  mkdirSync(join(dir, 'examples/checkout'), { recursive: true });
  mkdirSync(join(dir, 'tests'));
  save(join(dir, source), price);
  save(join(dir, original), read(original));
  save(join(dir, regression), test);
}

const cents = fc.integer({ min: 0, max: 100_000 });
export async function explore(seed: number, path?: string, subject = payable): Promise<Finding> {
  // Strict equality with the old signed conversion also rejected negative zero.
  assert.ok(Number.isInteger(seed) && !Object.is(seed, -0) && seed >= -2147483648 && seed <= 2147483647,
    'Invalid signed 32-bit seed');
  const result: Finding[] = [];
  const property = fc.property(cents, cents, (total, discount) => subject(total, discount) >= 0);
  try {
    await fc.assert(property, { seed, path, numRuns: 200, plugins: [() => ({
      onAllRunsComplete(run) {
        if (!run.counterexample || !run.counterexamplePath) return;
        const [total, discount] = run.counterexample;
        result.push({ seed, path: run.counterexamplePath, shrinks: run.numShrinks, runs: run.numRuns,
          input: [total, discount], expected: Math.max(0, total - discount), actual: subject(total, discount) });
      },
    })] });
  } catch (error) {
    if (!result.length) throw error;
  }
  const finding = result[0];
  assert.ok(finding && Number.isSafeInteger(finding.actual) && finding.actual < 0 && finding.expected === 0,
    'No confirmed excessive-discount failure');
  return finding;
}

export function regressionText(f: Finding) {
  assert.ok(f.input.length === 2 && f.input.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 100_000));
  const [total, discount] = f.input;
  assert.ok(discount > total && f.expected === 0 && f.actual === total - discount);
  return `import assert from 'node:assert/strict';\nimport { payable } from '../examples/checkout/price.ts';\nassert.equal(payable(${total}, ${discount}), 0);\n`;
}

export function runTest(dir: string, test: typeof original | typeof regression, failure?: number) {
  const child = spawnSync(process.execPath, ['--permission', `--allow-fs-read=${resolve(dir)}`, test], {
    cwd: dir, timeout: 10_000, encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot },
  });
  if (child.error) throw child.error;
  if (failure === undefined) assert.equal(child.status, 0, `Failed: ${test}`);
  else {
    assert.equal(child.status, 1);
    assert.ok(child.stderr.includes('AssertionError [ERR_ASSERTION]') &&
      child.stderr.includes(`actual: ${failure},`) && child.stderr.includes('expected: 0,') &&
      child.stderr.includes('regression.test.ts'), 'Unexpected baseline failure');
  }
}

export async function reproduce(root: string, f: Finding, subject = payable): Promise<Regression> {
  const text = regressionText(f);
  assert.deepEqual(f, await explore(f.seed, undefined, subject));
  const replays: number[] = [];
  for (let i = 0; i < 3; i++) {
    const replay = await explore(f.seed, f.path, subject);
    assert.deepEqual(replay.input, f.input);
    assert.equal(replay.actual, f.actual);
    replays.push(replay.actual);
  }
  const baseline = join(runDirectory(root), 'baseline');
  const price = read(source);
  snapshot(baseline, price, text);
  runTest(baseline, original);
  runTest(baseline, regression, f.actual);
  return { finding: f, replays, baseline: hash(price), tests: hash(read(original)), regression: hash(text) };
}
