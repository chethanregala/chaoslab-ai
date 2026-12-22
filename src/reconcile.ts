import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { openLedger } from './budget.ts';
import { database } from './storage.ts';

// The operator attests to a reviewed provider record for this exact request.
// The digest identifies the privately retained evidence; it is not a signature.
function parse(args: string[]) {
  const [approval, request, disposition, amount, evidence] = args;
  assert.ok(args.length === 5 && approval === '--authorize');
  assert.match(request, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.ok(['provider-actual', 'provider-unused', 'provider-rejected', 'provider-bound'].includes(disposition));
  assert.match(evidence, /^[a-f0-9]{64}$/);
  assert.match(amount, /^(?:0|[1-9]\d{0,8})$/);
  const tokens = Number(amount);
  assert.equal(tokens === 0, disposition === 'provider-unused' || disposition === 'provider-rejected');
  return { request, disposition, tokens, evidence };
}

export function reconcile(db: DatabaseSync, args: string[]) {
  const { request, disposition, tokens, evidence } = parse(args);
  db.exec('BEGIN IMMEDIATE');
  try {
    assert.ok(!db.prepare("SELECT 1 FROM usage WHERE state='sending'").get(), 'Active reservation');
    // Legacy events have no usageId. Require a unique paused row for the same
    // run/stage, exactly one reservation, dispatch and terminal failure.
    const events = db.prepare(`SELECT * FROM events WHERE request=? AND event NOT LIKE 'BUDGET_WAIT_%' ORDER BY id`).all(request);
    const [reserved, sent, stopped] = events;
    assert.ok(events.length === 3 && reserved.event === 'REQUEST_RESERVED' && sent.event === 'REQUEST_DISPATCHED' &&
      stopped.dispatched === 1 && (stopped.event === 'REQUEST_STOPPED' || stopped.event === 'PROVIDER_TIMEOUT'));
    assert.ok(events.every(e => e.run === reserved.run && e.stage === reserved.stage && e.reservedTokens === reserved.reservedTokens));
    const rows = db.prepare(`SELECT u.*,f.request AS failureRequest,f.actual FROM usage u
      LEFT JOIN provider_failures f ON f.usageId=u.id WHERE u.run=? AND u.stage=? AND u.state='paused'`).all(reserved.run, reserved.stage);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.ok(row.failureRequest === request || (row.failureRequest == null && row.tokens === reserved.reservedTokens &&
      Number(row.at) <= Number(reserved.at) && Number(reserved.at) - Number(row.at) < 1000));
    const bounded = disposition === 'provider-bound';
    // Serialized byte length + 256 is an estimate, never proof of a chat-template bound.
    if (bounded) assert.ok(row.actual == null && tokens <= Number(reserved.reservedTokens), 'Insufficient bound');
    if (row.actual != null) assert.equal(tokens, row.actual);
    const actual = bounded ? null : tokens;
    const bound = bounded ? tokens : null;
    const previous = db.prepare('SELECT * FROM settlements WHERE usageId=?').get(row.id);
    if (previous) {
      assert.ok(previous.request === request && previous.disposition === disposition && previous.evidenceHash === evidence &&
        previous.actual === actual && previous.verifiedBound === bound, 'Conflicting settlement');
    } else {
      db.prepare('INSERT INTO settlements VALUES(?,?,?,?,?,?,?)').run(row.id, request, Date.now(), disposition, evidence, actual, bound);
    }
    db.exec('COMMIT');
    return { request, disposition, actual, bound, inserted: !previous };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    parse(args);
    assert.ok(!process.env.CI && !process.env.GITHUB_ACTIONS && existsSync(database('live', 'usage.sqlite')));
    const db = openLedger('live');
    try { console.log(reconcile(db, args)); } finally { db.close(); }
  } catch {
    console.error('Settlement refused. Verify authorization, terminal request and provider evidence.');
    process.exitCode = 1;
  }
}
