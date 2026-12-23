import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { trustedTirion } from '../scripts/tirion-smoke.ts';

// ProcessStartInfo.Arguments, not a shell command. No input is interpolated.
const args = '--build-provider-profile chatgpt-2 --build-base-model gpt-6.3-astra ' +
  '--ephemeral --access workspace --prompt-permission-mode fail-on-ask ' +
  '--allow-tool read_slice --allow-tool apply_patch --no-subagents ' +
  '--prompt "Read and edit only price.ts in the current directory. Fix payable(total, discount) so an excessive discount returns zero instead of a negative amount. Change only the single return expression, using basic arithmetic, comparison, ternary or Math.max. Preserve other behavior. Do not access any other paths."';

// Put the supervisor itself in an unnamed kill-on-close Job BEFORE starting
// Tirion. Descendants inherit membership, not the sole (non-inheritable) handle.
// Normal exit, forced termination and supervisor failure all close that handle.
const supervise = String.raw`
$ErrorActionPreference = 'Stop'
$owner = [Diagnostics.Process]::GetProcessById([int]$env:OWNER_PID)
$null = $owner.Handle
Add-Type -Name Job -Namespace Repair -MemberDefinition @'
[DllImport("kernel32.dll")]
static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
[DllImport("kernel32.dll")]
static extern bool SetInformationJobObject(IntPtr job, int info, byte[] buffer, int size);
[DllImport("kernel32.dll")]
static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
public static void Enter() {
  IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION: LimitFlags at byte 16 on both ABIs.
  byte[] limits = new byte[IntPtr.Size == 8 ? 144 : 104];
  BitConverter.GetBytes(0x2000).CopyTo(limits, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
  if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, limits, limits.Length) ||
      !AssignProcessToJobObject(job, System.Diagnostics.Process.GetCurrentProcess().Handle))
    throw new InvalidOperationException("Cannot enter repair job");
}
'@
[Repair.Job]::Enter()
$p = New-Object Diagnostics.Process
$p.StartInfo.UseShellExecute = $false
$p.StartInfo.FileName = $env:WORKER_EXE
$p.StartInfo.Arguments = $env:WORKER_ARGS
$p.StartInfo.WorkingDirectory = [Environment]::CurrentDirectory
$p.StartInfo.EnvironmentVariables.Clear()
foreach ($key in 'SystemRoot','TEMP','TMP','USERPROFILE','APPDATA','LOCALAPPDATA') {
  $value = [Environment]::GetEnvironmentVariable($key)
  if ($value) { $p.StartInfo.EnvironmentVariables[$key] = $value }
}
if ($owner.HasExited -or !$p.Start()) { exit 1 }
while (!$p.WaitForExit(250)) { if ($owner.HasExited) { exit 1 } }
exit $p.ExitCode
`;

function checkSource(cwd: string) {
  assert.equal(realpathSync.native(cwd), cwd, 'Require a canonical isolated working directory');
  assert.deepEqual(readdirSync(cwd), ['price.ts']);
  const source = lstatSync(join(cwd, 'price.ts'));
  assert.ok(source.isFile() && source.nlink === 1, 'Expected an unlinked regular price.ts');
}

async function superviseWorker(cwd: string, exe: string, signal: AbortSignal) {
  const { SystemRoot, TEMP, TMP, USERPROFILE, APPDATA, LOCALAPPDATA } = process.env;
  assert.ok(SystemRoot && /^[a-z]:\\/i.test(SystemRoot));
  const modern = join(SystemRoot, '..', 'Program Files/PowerShell/7/pwsh.exe');
  const host = existsSync(modern) ? modern : join(SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  signal.throwIfAborted();
  const supervisor = childProcess.spawn(host, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', supervise], {
    cwd, shell: false, windowsHide: true, stdio: 'ignore',
    env: { SystemRoot, TEMP, TMP, USERPROFILE, APPDATA, LOCALAPPDATA,
      OWNER_PID: String(process.pid), WORKER_EXE: exe, WORKER_ARGS: args },
  });
  const stop = () => supervisor.kill();
  signal.addEventListener('abort', stop, { once: true });
  process.once('exit', stop);
  try {
    const [code] = await once(supervisor, 'close');
    signal.throwIfAborted();
    if (code !== 0) throw Error(`Tirion supervisor failed (exit ${code})`);
  } finally {
    signal.removeEventListener('abort', stop);
    process.off('exit', stop);
  }
}

export async function runTirion(cwd: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  assert.equal(process.platform, 'win32', 'Tirion supervision requires Windows');
  const exe = trustedTirion(process.env.CHAOSLAB_TIRION_EXE ?? '', process.env.CHAOSLAB_TIRION_SHA256 ?? '');
  const root = dirname(cwd);
  checkSource(cwd);
  assert.deepEqual(readdirSync(root), [basename(cwd)], 'Expected a dedicated empty enclosure');

  // Git discovery outranks settings discovery and skips an empty .git. Create
  // a minimal valid checkout AND stop the upward search for shared settings.
  const git = join(root, '.git');
  const settings = join(root, 'tirion-settings.toml');
  const head = join(git, 'HEAD');
  const ref = 'ref: refs/heads/main\n';
  mkdirSync(git);
  mkdirSync(join(git, 'objects'));
  mkdirSync(join(git, 'refs'));
  writeFileSync(head, ref, { flag: 'wx' });
  writeFileSync(settings, '', { flag: 'wx' });
  const deadline = AbortSignal.timeout(120_000);
  try {
    await superviseWorker(cwd, exe, signal ? AbortSignal.any([signal, deadline]) : deadline);
  } finally {
    // Never recursively delete untrusted output or follow a replaced directory.
    checkSource(cwd);
    assert.ok(lstatSync(git).isDirectory() && lstatSync(head).isFile() && lstatSync(settings).isFile());
    assert.equal(readFileSync(head, 'utf8'), ref);
    assert.equal(lstatSync(settings).size, 0);
    rmdirSync(join(git, 'objects'));
    rmdirSync(join(git, 'refs'));
    unlinkSync(head);
    rmdirSync(git);
    unlinkSync(settings);
    assert.deepEqual(readdirSync(root), [basename(cwd)]);
  }
}
