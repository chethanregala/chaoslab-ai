import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { boundedTransport, parseProbe } from '../scripts/groq-smoke.ts';
import { exerciseFixture, trustedTirion, verifyFixture } from '../scripts/tirion-smoke.ts';

const root = resolve('.chaoslab');
mkdirSync(root, { recursive: true });
const dir = realpathSync.native(mkdtempSync(join(root, 'checks-')));
const endpoint = 'https://api.groq.com/openai/v1/chat/completions';
const model = 'openai/gpt-oss-20b';
const request = { method: 'POST', body: JSON.stringify({ model, messages: ['receipt'] }) };
const headers = { 'x-ratelimit-remaining-requests': '2', 'x-ratelimit-remaining-tokens': '4000' };
const usage = { prompt_tokens: 20, completion_tokens: 5 };

function mockGroq(response: () => Response) {
  const counters = { turns: 0, tokens: 0 };
  const send = boundedTransport(async (url, init) => {
    assert.equal(url, endpoint);
    assert.equal(init?.redirect, 'error');
    assert.equal(JSON.parse(String(init?.body)).max_tokens, 512);
    return response();
  }, () => 'receipt', counters);
  return { send, counters };
}

test('only exact modes and generated directory identifiers can enter a subprocess', () => {
  assert.equal(parseProbe([], true).live, false);
  assert.equal(parseProbe(['--simulate', 'groq-AbC123'], true).directory, 'groq-AbC123');
  assert.equal(parseProbe(['--live'], false).live, true);
  assert.throws(() => parseProbe(['--live'], true), /disabled in CI/);
  for (const args of [['--eval'], ['--live;echo'], ['--simulate', '../groq-AbC123'],
    ['--simulate', '--live'], ['--live', 'groq-AbC123', '--extra']]) {
    assert.throws(() => parseProbe(args, false));
  }
});

test('require canonical pin-matched executable; never launch the fake binary', () => {
  const path = join(dir, 'tirion.exe');
  const data = 'fixture only';
  writeFileSync(path, data);
  const digest = createHash('sha256').update(data).digest('hex');
  assert.equal(trustedTirion(path, digest), path);
  for (const invalid of ['tirion.exe', join(dir, 'other.exe'), join(dir, 'missing', 'tirion.exe'),
    `${dir}/../${dir}/tirion.exe`, `${path}\n`]) {
    assert.throws(() => trustedTirion(invalid, digest));
  }
  assert.throws(() => trustedTirion(path, ''));
  writeFileSync(path, 'changed');
  assert.throws(() => trustedTirion(path, digest));
});

test('reject changed contents and unexpected files even with a valid protected file', () => {
  const fixture = mkdtempSync(join(dir, 'files-'));
  const files = { 'protected.ts': 'original' };
  writeFileSync(join(fixture, 'protected.ts'), 'modified');
  assert.throws(() => verifyFixture(fixture, files));
  writeFileSync(join(fixture, 'protected.ts'), files['protected.ts']);
  verifyFixture(fixture, files);
  writeFileSync(join(fixture, 'extra.ts'), 'unexpected');
  assert.throws(() => verifyFixture(fixture, files));
});

test('reject wrong endpoint, model, method and oversized payload before dispatch', async () => {
  const { send, counters } = mockGroq(() => assert.fail('unexpected transport'));
  await assert.rejects(send(`${endpoint}/other`, request));
  await assert.rejects(send(endpoint, { ...request, method: 'GET' }));
  await assert.rejects(send(endpoint, { ...request, body: JSON.stringify({ model: 'other' }) }));
  await assert.rejects(send(endpoint, { ...request, body: 'x'.repeat(3001) }));
  assert.equal(counters.turns, 0);
});

for (const [reason, response] of [
  ['HTTP 429', () => new Response(null, { status: 429 })],
  ['network error', () => { throw Error('offline'); }],
  ['wrong response model', () => Response.json({ model: 'other', usage })],
  ['invalid usage', () => Response.json({ model, usage: {} })],
  ['token exhaustion', () => Response.json({ model, usage: { ...usage, prompt_tokens: 4000 } })],
] as const) {
  test(`${reason} stops without retry`, async () => {
    const { send, counters } = mockGroq(response);
    await assert.rejects(send(endpoint, request));
    await assert.rejects(send(endpoint, request), /Probe limit/);
    assert.equal(counters.turns, 1);
  });
}

for (const limits of [{}, { ...headers, 'x-ratelimit-remaining-requests': '1' },
  { ...headers, 'x-ratelimit-remaining-tokens': '3999' }, { ...headers, 'x-ratelimit-remaining-tokens': '4000x' }]) {
  test(`missing or insufficient quota: ${JSON.stringify(limits)}`, async () => {
    const { send, counters } = mockGroq(() => Response.json({ model, usage }, { headers: limits }));
    await send(endpoint, request);
    await assert.rejects(send(endpoint, request), /Probe limit/);
    assert.equal(counters.turns, 1);
  });
}

test('allow one follow-up with the receipt at the exact quota boundary', async () => {
  const { send, counters } = mockGroq(() => Response.json({ model, usage }, { headers }));
  await send(endpoint, request);
  await assert.rejects(send(endpoint, { ...request, body: JSON.stringify({ model }) }));
  await send(endpoint, request);
  await assert.rejects(send(endpoint, request), /Probe limit/);
  assert.deepEqual(counters, { turns: 2, tokens: 50 });
});

test('timeout, cancellation, Windows Job cleanup and fixture integrity', { timeout: 120_000 }, async () => {
  await exerciseFixture();
});
