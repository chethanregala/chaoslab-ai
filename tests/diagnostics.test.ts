import assert from 'node:assert/strict';
import { test } from 'node:test';
import { metered, model, openLedger, Paused } from '../src/budget.ts';

const endpoint = 'https://api.groq.com/openai/v1/chat/completions';
const request = { method: 'POST', body: JSON.stringify({ model, messages: ['private-request'] }) };
const headers = {
  'x-ratelimit-limit-requests': '100', 'x-ratelimit-remaining-requests': '99',
  'x-ratelimit-limit-tokens': '8000', 'x-ratelimit-remaining-tokens': '7654',
};
const valid = { model, usage: { prompt_tokens: 123, completion_tokens: 12 } };

test('HTTP failures retain uncertainty and persist only allowlisted metadata', async t => {
  const cases = [[400, 'invalid-request'], [401, 'authentication'], [403, 'permission'], [429, 'rate-limit'],
    [503, 'upstream'], [409, 'http-other']] as const;
  for (const [status, reason] of cases) {
    const db = openLedger(':memory:');
    t.after(() => db.close());
    const code = status === 429 ? 'rate_limit_exceeded' : 'private-code';
    const send = async () => Response.json({ error: { code, message: 'private-body' } },
      { status, headers: { 'x-request-id': 'private-id', authorization: 'private-header' } });
    await assert.rejects(metered(db, 'run', 'Explorer', send, new AbortController().signal)(endpoint, request), Paused);
    const row = db.prepare(`SELECT * FROM provider_failures JOIN events USING(request) WHERE event='REQUEST_STOPPED'`).get()!;
    assert.equal(row.status, status);
    assert.equal(row.reason, reason);
    assert.equal(row.turn, 1);
    assert.equal(row.providerCode, status === 429 ? code : null);
    assert.equal(row.disposition, 'unknown');
    assert.match(String(row.providerIdHash), /^[a-f0-9]{64}$/);
    assert.doesNotMatch(JSON.stringify(row), /private-/);
    assert.equal(db.prepare('SELECT state FROM usage').get()?.state, 'paused');
  }
});

test('decode, structure, usage, quota and transport failures remain distinct', async t => {
  const cases: [string, typeof fetch][] = [
    ['invalid-encoding', async () => new Response(new Uint8Array([255]))],
    ['invalid-json', async () => new Response('private-json')],
    ['invalid-structure', async () => Response.json(null)],
    ['missing-usage', async () => Response.json({ model })],
    ['invalid-usage', async () => Response.json({ model, usage: { ...valid.usage, total_tokens: 1 } })],
    ['invalid-usage', async () => Response.json({ model, usage: { ...valid.usage, completion_tokens: -1 } })],
    ['invalid-usage', async () => Response.json({ model, usage: { ...valid.usage, completion_tokens_details: { reasoning_tokens: 13 } } })],
    ['missing-quota', async () => Response.json(valid)],
    ['invalid-quota', async () => Response.json(valid, { headers: { ...headers, 'x-ratelimit-limit-tokens': '8000x' } })],
    ['invalid-quota', async () => Response.json(valid, { headers: { ...headers, 'x-ratelimit-remaining-requests': '101' } })],
    ['connection', async () => { throw new TypeError('private-error', { cause: { code: 'ECONNRESET' } }); }],
    ['network-timeout', async () => { throw new DOMException('private-error', 'TimeoutError'); }],
    ['unknown-transport', () => { throw Error('private-error'); }],
  ];
  for (const [reason, send] of cases) {
    const db = openLedger(':memory:');
    t.after(() => db.close());
    const transport = metered(db, 'test', 'Explorer', send, new AbortController().signal);
    await assert.rejects(transport(endpoint, request), Paused);
    const row = db.prepare('SELECT * FROM provider_failures JOIN events USING(request) ORDER BY events.id DESC').get()!;
    assert.equal(row.reason, reason);
    assert.equal(row.actual, reason.endsWith('quota') ? 135 : null);
    assert.equal(row.dispatched, 1);
    assert.doesNotMatch(JSON.stringify(row), /private-/);
  }
});

test('cancellation distinguishes no send from an ambiguous dispatch', async t => {
  for (const after of [false, true]) {
    const db = openLedger(':memory:');
    t.after(() => db.close());
    const controller = new AbortController();
    const send = t.mock.fn(async () => {
      controller.abort(Error('private-reason'));
      throw Error('private-transport');
    });
    const pending = metered(db, 'test', 'Explorer', send, controller.signal)(endpoint, request);
    if (!after) controller.abort(); // reservation taken; acquire has not returned yet
    await assert.rejects(pending, Paused);
    const row = db.prepare('SELECT * FROM provider_failures JOIN events USING(request) ORDER BY events.id DESC').get()!;
    assert.equal(row.reason, 'cancelled');
    assert.equal(row.dispatched, Number(after));
    assert.equal(send.mock.callCount(), Number(after));
    assert.equal(row.disposition, after ? 'unknown' : 'unsent');
    assert.equal(db.prepare('SELECT count(*) n FROM effective_usage').get()?.n, Number(after));
  }
});

test('valid provider consumption is recorded independently of later protocol processing', async () => {
  const db = openLedger(':memory:');
  try {
    const send = async () => Response.json(valid, { headers });
    const response = await metered(db, 'test', 'Explorer', send, new AbortController().signal)(endpoint, request);
    assert.deepEqual(await response.json(), valid);
    assert.equal(db.prepare("SELECT tokens FROM usage WHERE state='ok'").get()?.tokens, 135);
    assert.equal(db.prepare('SELECT count(*) n FROM provider_failures').get()?.n, 0);
  } finally { db.close(); }
});
