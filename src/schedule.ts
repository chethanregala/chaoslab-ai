import assert from 'node:assert/strict';
import { create, loadNight, overnight, own, simulated } from './night.ts';
import { report, status } from './report.ts';
import { resume } from './scheduler.ts';

export async function cli(args: string[], signal: AbortSignal) {
  const [command, arg, flag] = args;
  if (command === 'start') {
    const live = arg === '--live';
    assert.deepEqual(args, live ? ['start', '--live', '--authorize-live'] : ['start', '--simulated']);
    const { id } = create(live ? overnight : simulated);
    console.log(id);
    return resume(id, { signal, authorizeLive: live });
  }
  assert.ok(arg);
  if (command === 'resume') {
    const live = flag === '--authorize-live';
    assert.deepEqual(args, live ? ['resume', arg, '--authorize-live'] : ['resume', arg]);
    return resume(arg, { signal, authorizeLive: live });
  }
  assert.equal(args.length, 2);
  if (command === 'status') return status(loadNight(arg));
  assert.equal(command, 'report');
  const release = own(arg);
  try { return report(loadNight(arg)); } finally { release(); }
}

if (import.meta.main) {
  const controller = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort());
  try {
    const result = await cli(process.argv.slice(2), controller.signal);
    console.log(JSON.stringify(result));
    if (process.argv[2] !== 'status' && result.state !== 'COMPLETED') process.exitCode = 1;
  } catch {
    console.error('Scheduler refused: check command, authorization, ownership and private evidence.');
    process.exitCode = 1;
  }
}
