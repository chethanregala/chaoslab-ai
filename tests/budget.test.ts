import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { metered, model, openLedger, Paused, reserve } from '../src/budget.ts';

const endpoint = 'https://api.groq.com/openai/v1/chat/completions';
const request = { method: 'POST', body: JSON.stringify({ model }) };
const signal = new AbortController().signal;
function response(requests = 10, tokens = 5000, limit = 6000) {
  return Response.json({ model, usage: { prompt_tokens: 125, completion_tokens: 25 } }, { headers: {
    'x-ratelimit-limit-requests': '30', 'x-ratelimit-remaining-requests': String(requests),
    'x-ratelimit-limit-tokens': String(limit), 'x-ratelimit-remaining-tokens': String(tokens),
  } });
}

test('shared request fence survives restart and blocks concurrent runs', () => {
  mkdirSync('.chaoslab', { recursive: true });
  const path = join(mkdtempSync('.chaoslab/usage-'), 'budget.sqlite');
  const a = openLedger(path);
  const b = openLedger(path);
  reserve(a, 'first', 'Explorer', 1000, 0);
  assert.throws(() => reserve(b, 'second', 'Explorer', 1000, 1), Paused);
  a.close(); b.close();
  const reopened = openLedger(path);
  assert.throws(() => reserve(reopened, 'second', 'Explorer', 1000, 90_000_000), Paused);
  reopened.close();
});

test('continuations charged at actual usage, no third turn or redirected fallback', async () => {
  const db = openLedger(':memory:');
  const send = metered(db, 'run', 'stage', async (_, init) => {
    assert.equal(init?.redirect, 'error');
    assert.equal(JSON.parse(String(init.body)).max_tokens, 384);
    return response();
  }, signal);
  await send(endpoint, request);
  await send(endpoint, request);
  await assert.rejects(send(endpoint, request));
  await assert.rejects(send('file:///other', request));
  assert.equal(db.prepare('SELECT SUM(tokens) AS charged FROM usage').get()?.charged, 300);
  db.close();
});

test('rolling minute/hour/day request and token ceilings', () => {
  const db = openLedger(':memory:');
  const take = (at: number, n: number) => reserve(db, 'test', 'stage', n, at);
  const finish = () => db.exec("UPDATE usage SET state='ok',requestsLeft=10,tokensLeft=5000,tokenLimit=6000");
  assert.throws(() => take(0, 4001), Paused);
  take(0, 3000); finish();
  assert.equal(take(0, 1001), null);
  for (let i = 0; i < 3; i++) { take(0, 1); finish(); }
  assert.equal(take(0, 1), null);
  for (let i = 1; i <= 8; i++) { take(i * 60000, 100); finish(); }
  assert.throws(() => take(600000, 1), Paused);
  for (let i = 0; i < 60; i++) { take(3600000 + i * 300000, 100); finish(); }
  assert.throws(() => take(23 * 3600000, 1), Paused);
  db.exec('UPDATE usage SET tokens=2000');
  assert.throws(() => take(86400001, 1), Paused);
  assert.ok(take(2 * 86400000, 1));
  db.close();
});

test('lower provider capacity prevails over application limits', async () => {
  for (const reply of [response(0), response(5, 100, 900), response(4, 100)]) {
    const db = openLedger(':memory:');
    await metered(db, 'run', 'stage', async () => reply, signal, () => 0)(endpoint, request);
    if (reply.headers.get('x-ratelimit-limit-tokens') === '900') {
      assert.throws(() => reserve(db, 'run', 'stage', 1000, 65000), Paused);
    } else if (reply.headers.get('x-ratelimit-remaining-requests') === '0') {
      assert.throws(() => reserve(db, 'run', 'stage', 1000, 1), Paused);
    } else assert.equal(reserve(db, 'run', 'stage', 1000, 1), null);
    db.close();
  }
});

test('unknown quota, refusal and uncertain network outcome fail closed', async () => {
  for (const send of [async () => response(-1), async () => new Response(null, { status: 429 }),
    async () => Response.json({}), async () => { throw Error('offline'); }]) {
    const db = openLedger(':memory:');
    await assert.rejects(metered(db, 'run', 'stage', send, signal)(endpoint, request), Paused);
    assert.throws(() => reserve(db, 'other', 'stage', 100, Date.now()), Paused);
    db.close();
  }
});
