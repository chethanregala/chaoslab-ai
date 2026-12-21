import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { completionAllowance, model } from './budget.ts';
import type { Stage } from './contracts.ts';
import { hash, read, save } from './discovery.ts';

export const tools = {
  Explorer: 'explore_boundary', Reproduction: 'replay_failure', Repair: 'delegate_repair', Guardian: 'verify_candidate',
};

type Event = 'MODEL_RESPONSE_RECEIVED' | 'TOOL_CALL_REQUESTED' | 'TOOL_CALL_VALIDATED' |
  'TOOL_EXECUTION_STARTED' | 'TOOL_EXECUTION_COMPLETED' | 'TOOL_EXECUTION_FAILED' | 'TOOL_RECEIPT_CREATED' |
  'ACKNOWLEDGMENT_VALIDATED' | 'CONTINUATION_REJECTED' | 'MODEL_PROTOCOL_FAILED';

type Failure = 'missing-call' | 'multiple-calls' | 'invalid-arguments' | 'unauthorized' | 'incomplete' |
  'truncated' | 'unexpected-call' | 'wrong-ack' | 'invalid-receipt' | 'duplicate' | 'execution' | 'invalid-response';

export function verifyReceipt(dir: string, stage: Stage, ack: string) {
  const receipt = JSON.parse(read(join(dir, `${stage}.tool.json`)));
  assert.deepEqual(receipt, { stage, tool: tools[stage], ack, digest: hash(read(join(dir, `${stage}.json`))) });
}

// A response is checked before Omega can schedule tools, recover a truncated answer or
// persist provider-specific reasoning. Only the validated Chat Completions fields pass through.
export function protocol(db: DatabaseSync, run: string, dir: string, stage: Stage) {
  const name = tools[stage];
  let request = '';
  let turn = 0;
  let challenge = '';
  let started = false;
  let validated = false;
  let failed = false;
  let dispatched = false;
  let tool: string | null = null;
  let valid: number | null = null;
  let finish: string | null = null;
  let count: number | null = null;
  let usage: { prompt_tokens?: number; completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } } = {};

  function log(event: Event, reason: Failure | null = null) {
    db.prepare(`INSERT INTO protocol_events(run,stage,request,at,turn,event,finish,calls,tool,argumentsValid,
      prompt,completion,reasoning,allowance,receipt,reason,dispatched) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(run, stage, request, Date.now(), turn, event, finish, count, tool, valid,
        usage.prompt_tokens ?? null, usage.completion_tokens ?? null, usage.completion_tokens_details?.reasoning_tokens ?? null,
        completionAllowance, Number(Boolean(challenge)), reason, Number(dispatched));
  }
  function reject(reason: Failure): never {
    if (!failed) log('MODEL_PROTOCOL_FAILED', reason);
    failed = true;
    throw Error(`Agent protocol: ${reason}`);
  }
  function checkReceipt() {
    try {
      assert.ok(challenge);
      verifyReceipt(dir, stage, challenge);
    } catch { reject('invalid-receipt'); }
  }
  function begin(body: string) {
    if (failed || turn >= 2) {
      dispatched = false;
      log('CONTINUATION_REJECTED', failed ? 'invalid-receipt' : 'duplicate');
      reject('duplicate');
    }
    turn++;
    dispatched = false;
    const wire = JSON.parse(body);
    const selection = turn === 1 ? { type: 'function', function: { name } } : 'none';
    try {
      assert.deepEqual(wire.tool_choice, selection);
      assert.equal(wire.parallel_tool_calls, false);
      assert.deepEqual(wire.tools.map((item: { function: { name: string } }) => item.function.name), [name]);
    } catch { reject('unauthorized'); }
    if (turn === 2) {
      try {
        checkReceipt();
        assert.ok(wire.messages.some((m: {role: string; content: unknown}) =>
          m.role === 'tool' && JSON.stringify(m.content)?.includes(challenge)));
      } catch {
        log('CONTINUATION_REJECTED', 'invalid-receipt');
        reject('invalid-receipt');
      }
    }
    usage = {};
    tool = finish = null;
    valid = count = null;
  }
  async function accept(response: Response) {
    const data = await response.json();
    dispatched = true;
    const { prompt_tokens, completion_tokens, completion_tokens_details } = data.usage;
    usage = { prompt_tokens, completion_tokens, completion_tokens_details: { reasoning_tokens: completion_tokens_details?.reasoning_tokens } };
    const choice = data.choices?.[0];
    const message = choice?.message;
    const calls = message?.tool_calls ?? [];
    count = Array.isArray(calls) ? calls.length : null;
    finish = ['stop', 'tool_calls', 'length', 'content_filter'].includes(choice?.finish_reason) ? choice.finish_reason : 'other';
    log('MODEL_RESPONSE_RECEIVED');
    if (count) {
      if (count === 1 && calls[0]?.function?.name === name) tool = name;
      log('TOOL_CALL_REQUESTED');
    }
    if (finish === 'length') reject('truncated');
    if (!Array.isArray(data.choices) || data.choices.length !== 1 || message?.role !== 'assistant' ||
        message.refusal || message.function_call || count === null) reject('invalid-response');
    let content: string | null = null;
    if (turn === 1) {
      if (!count) reject('missing-call');
      if (count !== 1) reject('multiple-calls');
      const call = calls[0];
      if (finish !== 'tool_calls' || call?.type !== 'function' || typeof call.id !== 'string' || !/^[\w.-]{1,128}$/.test(call.id)) reject('incomplete');
      if (call.function?.name !== name) reject('unauthorized');
      valid = Number(typeof call.function.arguments === 'string' && /^\s*\{\s*\}\s*$/.test(call.function.arguments));
      if (!valid) reject('invalid-arguments');
      validated = true;
      log('TOOL_CALL_VALIDATED');
    } else {
      if (count) reject('unexpected-call');
      checkReceipt();
      if (finish !== 'stop' || message.content !== challenge) reject('wrong-ack');
      content = message.content;
    }
    const tool_calls = count ? [{ id: calls[0].id, type: 'function', function: { name, arguments: '{}' } }] : [];
    return Response.json({ model, usage, choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', content, tool_calls } }] });
  }

  async function execute(action: () => Promise<unknown>) {
    if (failed || started || !validated || turn !== 1) reject('duplicate');
    started = true;
    log('TOOL_EXECUTION_STARTED');
    try {
      const result = await action();
      const evidence = read(join(dir, `${stage}.json`));
      const encoded = JSON.stringify(result);
      assert.ok(result && typeof result === 'object');
      assert.deepEqual(JSON.parse(evidence), { json: encoded, digest: hash(encoded) });
      log('TOOL_EXECUTION_COMPLETED');
      const ack = `ACK-${randomBytes(8).toString('hex')}`;
      save(join(dir, `${stage}.tool.json`), JSON.stringify({ stage, tool: name, ack, digest: hash(evidence) }));
      challenge = ack;
      checkReceipt();
      log('TOOL_RECEIPT_CREATED');
      return { ack, result: encoded };
    } catch {
      log('TOOL_EXECUTION_FAILED', 'execution');
      return reject('execution');
    }
  }
  function finishStage(answer: unknown) {
    checkReceipt();
    if (failed || turn !== 2 || answer !== challenge) reject('wrong-ack');
    log('ACKNOWLEDGMENT_VALIDATED');
    return challenge;
  }
  return { begin, accept, execute, finishStage, onRequest: (id: string) => { request = id; },
    choice: () => turn === 0 ? { type: 'tool' as const, name } : 'none' as const };
}
