import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// The helper owns an unnamed Windows Job. It starts no workspace commands and
// accepts no target PID. The worker cannot spawn its child until assigned.
const supervise = String.raw`
$ErrorActionPreference = 'Stop'
$clock = [Diagnostics.Stopwatch]::StartNew()
function Phase($name) {
  [Console]::Error.WriteLine("Job probe: $name at $($clock.ElapsedMilliseconds) ms")
}
Phase 'compiling native bindings'
Add-Type -Name Job -Namespace Probe -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError=true)]
public static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
[DllImport("kernel32.dll", SetLastError=true)]
public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
[DllImport("kernel32.dll", SetLastError=true)]
public static extern bool TerminateJobObject(IntPtr job, uint exitCode);
[DllImport("kernel32.dll")]
public static extern bool CloseHandle(IntPtr handle);
'@
Phase 'creating job'
$job = [Probe.Job]::CreateJobObjectW([IntPtr]::Zero, [IntPtr]::Zero)
if ($job -eq [IntPtr]::Zero) { throw 'Cannot create job' }
$worker = New-Object System.Diagnostics.Process
$worker.StartInfo.FileName = $env:PROBE_NODE
$worker.StartInfo.Arguments = '"' + $env:PROBE_SCRIPT + '" --blocked'
$worker.StartInfo.UseShellExecute = $false
$worker.StartInfo.RedirectStandardInput = $true
$worker.StartInfo.RedirectStandardOutput = $true
try {
  if (!$worker.Start()) { throw 'Cannot start worker' }
  if (![Probe.Job]::AssignProcessToJobObject($job, $worker.Handle)) {
    $worker.Kill()
    throw 'Cannot assign worker to job'
  }
  Phase 'waiting for worker receipt'
  $worker.StandardInput.WriteLine('start')
  $ready = $worker.StandardOutput.ReadLineAsync()
  if (!$ready.Wait(10000) -or !$ready.Result) { throw 'Missing child receipt' }
  $leaf = Get-Process -Id ([int]$ready.Result)
  $null = $leaf.Handle
  if ($worker.WaitForExit(300) -or $leaf.HasExited) { throw 'Tree exited before timeout' }
  Phase 'terminating tree'
  if (![Probe.Job]::TerminateJobObject($job, 73)) { throw 'Job termination failed' }
  foreach ($p in @($worker, $leaf)) {
    if (!$p.WaitForExit(3000) -or $p.ExitCode -ne 73) { throw 'Forced exit not confirmed' }
    $p.Id
  }
} finally {
  [void][Probe.Job]::TerminateJobObject($job, 73)
  [void][Probe.Job]::CloseHandle($job)
  $worker.Dispose()
  Phase 'disposed'
}
`;

export function checkForcedCleanup(cwd: string) {
  const system = process.env.SystemRoot!;
  // PowerShell 7 compiles Add-Type in-process on hosted runners. Keep 5.1 for local Windows.
  const modern = join(system, '..', 'Program Files/PowerShell/7/pwsh.exe');
  const supervisor = existsSync(modern) ? modern : join(system, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const startupAllowance = 60_000;
  console.log('Job probe: starting supervisor', supervisor === modern ? '7' : '5.1');
  const output = execFileSync(supervisor,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', supervise], {
      cwd, timeout: startupAllowance + 25_000, encoding: 'utf8', windowsHide: true,
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { SystemRoot: system, TEMP: cwd, TMP: cwd, PROBE_NODE: process.execPath, PROBE_SCRIPT: import.meta.filename },
    });
  const pids = output.trim().split(/\s+/).map(Number);
  assert.equal(new Set(pids).size, 2);
  for (const pid of pids) {
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
  console.log('OFFLINE: Windows Job forcibly stopped the blocked worker and descendant');
}

if (process.argv[1] === import.meta.filename && process.argv[2] === '--blocked') {
  const [start] = await once(process.stdin, 'data', { signal: AbortSignal.timeout(5000) });
  assert.equal(start.toString().trim(), 'start');
  process.stdin.pause();
  const leaf = spawn(process.execPath, [import.meta.filename, '--leaf'], { stdio: 'ignore' });
  await once(leaf, 'spawn');
  console.log(leaf.pid);
  // Neither process handles shutdown requests. Bound even a failed test.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15_000);
} else if (process.argv[1] === import.meta.filename && process.argv[2] === '--leaf') {
  await delay(15_000);
}
