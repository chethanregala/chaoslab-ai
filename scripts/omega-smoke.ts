import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  agent, AgentWorkflowRunner, DurableRunController, SqliteDurableRunStore,
  type AgentWorkflow,
} from '@future-agi/omega-core';

// This exercises real persistence, not a model. The queued agent is never dispatched.
const graph: AgentWorkflow = {
  id: 'restart', name: 'Restart probe',
  nodes: [{ id: 'receive', kind: 'input' }, { id: 'deliver', kind: 'output' }],
  edges: [{ id: 'handoff', source: 'receive', target: 'deliver' }],
};
const input = { input: 'durability probe' };
const root = resolve('.chaoslab');
const interrupted = 73;

async function exercise(dir: string, restart: boolean) {
  const db = await SqliteDurableRunStore.open(join(dir, 'runs.sqlite'));
  const checkpointFile = join(dir, 'checkpoint.json');
  const events = join(dir, 'steps.log');
  const runner = new AgentWorkflowRunner({
    onEvent(event) {
      if (event.kind === 'workflow.step.started') {
        appendFileSync(events, `${event.nodeId}\n`);
      }
    },
    onCheckpoint(checkpoint) {
      if (!restart && checkpoint.nextNodeIds.includes('deliver')) {
        writeFileSync(checkpointFile, JSON.stringify(checkpoint), { flush: true });
        // Deliberately skip cleanup to test recovery with the SQLite handle open.
        process.exit(interrupted);
      }
    },
  });
  try {
    const receipt = join(dir, 'queued.id');
    if (!restart) {
      const controller = new DurableRunController({ runtime: runner.runtime, store: db });
      const probe = agent({ name: 'Probe', instructions: 'Do not dispatch.', model: 'echo' });
      const queued = await controller.submit(probe.spec, input);
      assert.equal(queued.status, 'queued');
      writeFileSync(receipt, queued.id, { flush: true });
      await runner.run(graph, input);
      assert.fail('Expected an interruption between graph nodes');
    }
    const record = await db.get(readFileSync(receipt, 'utf8'));
    assert.equal(record?.status, 'queued');
    assert.equal(record.input.input, input.input);
    const checkpoint = JSON.parse(readFileSync(checkpointFile, 'utf8'));
    const result = await runner.resume(graph, input, { checkpoint });
    assert.equal(result.status, 'succeeded');
    assert.equal(result.output, input.input);
    assert.equal(readFileSync(events, 'utf8'), 'receive\ndeliver\n');
    console.log('OFFLINE: SQLite queue recovered; receive and deliver ran once each.');
  } finally {
    db.close();
  }
}

if (process.argv[2] === '--interrupt') {
  assert.match(process.argv[3], /^omega-[a-zA-Z0-9]{6}$/);
  await exercise(join(root, process.argv[3]), false);
} else {
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'omega-'));
  const child = spawnSync(process.execPath, [import.meta.filename, '--interrupt', dir.slice(root.length + 1)], {
    stdio: 'inherit', timeout: 60_000,
  });
  if (child.error) throw child.error;
  assert.equal(child.status, interrupted);
  await exercise(dir, true);
}
