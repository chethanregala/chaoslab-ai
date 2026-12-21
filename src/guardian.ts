import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as fc from 'fast-check';
import type { Regression, Repair, Verification } from './contracts.ts';
import { hash, original, read, regression, regressionText, runTest, save, snapshot, source } from './discovery.ts';

export type Worker = (cwd: string, signal?: AbortSignal) => Promise<void>;
export const workspace = (dir: string) => join(dir, 'isolation', 'checkout');

function protectedFiles(root: string, proof: Regression) {
  const baseline = join(root, 'baseline');
  assert.deepEqual(proof.replays, Array(3).fill(proof.finding.actual));
  assert.equal(hash(regressionText(proof.finding)), proof.regression);
  assert.equal(hash(read(source)), proof.baseline);
  assert.equal(hash(read(original)), proof.tests);
  assert.equal(hash(read(join(baseline, source))), proof.baseline);
  assert.equal(hash(read(join(baseline, original))), proof.tests);
  assert.equal(hash(read(join(baseline, regression))), proof.regression);
}

function candidate(root: string) {
  const cwd = workspace(root);
  assert.deepEqual(readdirSync(join(root, 'isolation')), ['checkout']);
  assert.equal(realpathSync.native(cwd), resolve(cwd));
  assert.deepEqual(readdirSync(cwd), ['price.ts']);
  const file = join(cwd, 'price.ts');
  assert.equal(lstatSync(file).mode & 0o111, 0);
  return read(file);
}

// Only a pure one-line arithmetic expression can cross the worker boundary.
// No imports, declarations, template strings, general calls or property access.
function allowedExpression(before: string, after: string) {
  const lines = after.split(/\r?\n/);
  const changed = lines[2]?.match(/^  return (.{1,160});$/)?.[1];
  if (!changed || !/^(?:Math\.(?:max|min)\(|total\b|discount\b|[0-9 +(),?:<>-])+$/.test(changed)) return false;
  const old = before.split(/\r?\n/);
  lines[2] = old[2];
  return lines.join('\n') === old.join('\n');
}

export async function repair(root: string, proof: Regression, run: Worker, worker: Repair['worker'], signal?: AbortSignal): Promise<Repair> {
  protectedFiles(root, proof);
  const cwd = workspace(root);
  mkdirSync(join(root, 'isolation'));
  mkdirSync(cwd);
  const before = read(source);
  save(join(cwd, 'price.ts'), before);
  const start = Date.now();
  signal?.throwIfAborted();
  await run(cwd, signal);
  const after = candidate(root);
  const patch = before === after ? '' : [
    `--- a/${source}`, `+++ b/${source}`,
    `@@ -1,${before.trimEnd().split('\n').length} +1,${after.trimEnd().split('\n').length} @@`,
    ...before.trimEnd().split(/\r?\n/).map(line => `-${line}`),
    ...after.trimEnd().split(/\r?\n/).map(line => `+${line}`), '',
  ].join('\n');
  save(join(root, 'candidate.patch'), patch);
  return { before: hash(before), after: hash(after), worker, durationMs: Date.now() - start, patch: hash(patch) };
}

export function verifyArtifacts(root: string, proof: Regression, receipt: Repair) {
  protectedFiles(root, proof);
  const price = candidate(root);
  assert.equal(hash(price), receipt.after);
  assert.equal(hash(read(join(root, 'candidate.patch'))), receipt.patch);
  assert.equal(receipt.before, proof.baseline);
  assert.ok(receipt.before !== receipt.after && allowedExpression(read(source), price));
  return price;
}

export async function guard(root: string, proof: Regression, receipt: Repair): Promise<Verification> {
  const checks: string[] = [];
  const seeds: number[] = [];
  try {
    const price = verifyArtifacts(root, proof, receipt);
    checks.push('protected files and patch scope');
    const baseline = join(root, 'baseline');
    runTest(baseline, regression, proof.finding.actual);
    runTest(baseline, original);
    checks.push('baseline regression red and original tests green');
    const dir = mkdtempSync(join(root, 'verify-'));
    // Copy approved bytes only, not worker metadata or a worker-controlled config.
    const target = join(dir, 'snapshot');
    snapshot(target, price, regressionText(proof.finding));
    const build = spawnSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '--ignoreConfig',
      '--strict', '--noEmit', '--target', 'ES2024', '--module', 'NodeNext', '--erasableSyntaxOnly', source],
      { cwd: target, timeout: 30_000, env: { SystemRoot: process.env.SystemRoot } });
    if (build.error) throw build.error;
    assert.equal(build.status, 0);
    checks.push('TypeScript');
    runTest(target, regression);
    runTest(target, original);
    checks.push('regression and original tests green');
    const { payable } = await import(pathToFileURL(join(target, source)).href);
    const cents = fc.integer({ min: 0, max: 100_000 });
    const property = fc.property(cents, cents, (total, discount) => {
      const result = payable(total, discount);
      return result >= 0 && result === Math.max(0, total - discount);
    });
    const first = proof.finding.seed;
    for (const seed of [first, first ^ 0x2391, first ^ 0x52aa]) {
      await fc.assert(property, { seed, numRuns: 200 });
      seeds.push(seed);
    }
    checks.push('original and additional properties');
    protectedFiles(root, proof);
    assert.equal(candidate(root), price);
    return { verdict: 'LOCAL_PASS', checks, seeds };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { verdict: code === 'ETIMEDOUT' || code === 'EACCES' ? 'BLOCKED' : 'REJECTED', checks, seeds };
  }
}
