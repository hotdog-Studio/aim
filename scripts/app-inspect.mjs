// What the app smoke asks Windows about the processes of the app under test (design 6.13, Task 222): each one's program, its command line and, from its own memory,
// whether its ENVIRONMENT holds the window's secret and whether its command line does. The secret itself never leaves PowerShell: it is read from the supervisor's
// environment block, compared there with every other process, and only booleans and variable NAMES are printed (a printed secret would be in the gate's log).
//
// A process's environment is not in any API: it is in its memory, at the address its PEB names (ProcessParameters at 0x20, then Environment at 0x80 and
// EnvironmentSize at 0x3F0 of the x64 structures). Reading it needs the right to read that process's memory, which a program running as the same user has for
// the processes of its own session, sandboxed ones included (the app smoke's own first real run shows it, the report says what each process answered).
import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import process from 'node:process';
import { promisify } from 'node:util';
import { systemTool } from './start.mjs';

const execFileAsync = promisify(execFile);

/** The name of the variable that carries the window's secret to the web (apps/web/src/server/desktop.ts). */
export const SECRET_VARIABLE = 'AIM_DESKTOP_SECRET';

/** The C# that reads another process's environment block. */
const READER = `
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class AimEnv {
  [StructLayout(LayoutKind.Sequential)] struct PBI { public IntPtr Exit; public IntPtr Peb; public IntPtr Affinity; public IntPtr Priority; public IntPtr Pid; public IntPtr Parent; }
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int c, ref PBI i, int len, out int ret);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr size, out IntPtr read);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  static byte[] Read(IntPtr h, long addr, long size) {
    var buffer = new byte[size]; IntPtr n;
    if (!ReadProcessMemory(h, (IntPtr)addr, buffer, (IntPtr)size, out n)) throw new Exception("ReadProcessMemory failed with " + Marshal.GetLastWin32Error());
    return buffer;
  }
  public static string Environment(int pid) {
    IntPtr h = OpenProcess(0x0410, false, pid);
    if (h == IntPtr.Zero) throw new Exception("OpenProcess failed with " + Marshal.GetLastWin32Error());
    try {
      var pbi = new PBI(); int ret;
      int status = NtQueryInformationProcess(h, 0, ref pbi, Marshal.SizeOf(pbi), out ret);
      if (status != 0) throw new Exception("NtQueryInformationProcess answered " + status);
      long parameters = BitConverter.ToInt64(Read(h, (long)pbi.Peb + 0x20, 8), 0);
      long block = BitConverter.ToInt64(Read(h, parameters + 0x80, 8), 0);
      long size = BitConverter.ToInt64(Read(h, parameters + 0x3F0, 8), 0);
      if (size <= 0 || size > 4194304) throw new Exception("the environment block's size is " + size);
      return Encoding.Unicode.GetString(Read(h, block, size));
    } finally { CloseHandle(h); }
  }
}`;

/** The PowerShell that inspects `pids`, with the secret taken from the environment of `supervisor`. Prints one JSON array. */
export function inspectScript(pids, supervisor) {
  for (const pid of [...pids, supervisor]) {
    if (!Number.isInteger(pid) || pid <= 0) throw new Error(`not a process id: ${pid}`);
  }
  return `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -TypeDefinition @'${READER}
'@
function Variables($id) { ([AimEnv]::Environment($id)).Split([char]0) | Where-Object { $_.Length -gt 0 } }
$secret = ''
foreach ($line in (Variables ${supervisor})) { if ($line.StartsWith('${SECRET_VARIABLE}=')) { $secret = $line.Substring(${SECRET_VARIABLE.length + 1}) } }
$rows = foreach ($id in @(${pids.join(',')})) {
  $process = Get-CimInstance Win32_Process -Filter "ProcessId=$id"
  $row = [ordered]@{ pid = $id; name = $process.Name; path = $process.ExecutablePath; commandLine = $process.CommandLine; readable = $false; error = $null; holdsSecretVariable = $false; secretInVariables = @(); secretInCommandLine = $false }
  if ($secret.Length -gt 0 -and $process.CommandLine) { $row.secretInCommandLine = $process.CommandLine.Contains($secret) }
  try {
    foreach ($line in (Variables $id)) {
      $at = $line.IndexOf('=', 1)
      if ($at -lt 1) { continue }
      $name = $line.Substring(0, $at)
      if ($name -eq '${SECRET_VARIABLE}') { $row.holdsSecretVariable = $true }
      if ($secret.Length -gt 0 -and $line.Substring($at + 1).Contains($secret)) { $row.secretInVariables += $name }
    }
    $row.readable = $true
  } catch { $row.error = $_.Exception.Message }
  [pscustomobject]$row
}
[pscustomobject]@{ secretFound = ($secret.Length -gt 0); processes = @($rows) } | ConvertTo-Json -Compress -Depth 5
`;
}

/** The inspection's answer: `{ secretFound, processes: [{ pid, name, path, commandLine, readable, error, holdsSecretVariable, secretInVariables, secretInCommandLine }] }`. */
export function parseInspection(text) {
  const start = text.indexOf('{');
  if (start === -1) throw new Error(`the inspection printed no answer: ${text.trim().slice(0, 200)}`);
  const answer = JSON.parse(text.slice(start));
  const list = Array.isArray(answer.processes) ? answer.processes : [answer.processes];
  return {
    secretFound: answer.secretFound === true,
    processes: list.filter(Boolean).map((p) => ({
      pid: p.pid,
      name: p.name ?? '',
      path: p.path ?? '',
      commandLine: p.commandLine ?? '',
      readable: p.readable === true,
      error: p.error ?? undefined,
      holdsSecretVariable: p.holdsSecretVariable === true,
      secretInVariables: [p.secretInVariables].flat().filter((name) => typeof name === 'string'),
      secretInCommandLine: p.secretInCommandLine === true,
    })),
  };
}

/** Asks PowerShell (from its absolute path) about `pids`; `supervisor` is the process whose environment names the secret. Rejects when PowerShell fails. */
export async function inspectProcesses({ env = process.env, pids, supervisor, run }) {
  const script = inspectScript(pids, supervisor);
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const powershell = systemTool(env, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded];
  const text = run === undefined ? (await execFileAsync(powershell, args, { encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 })).stdout : await run(powershell, args);
  return parseInspection(text);
}

/** The PowerShell that lists the programs running from under `folder`, one `pid|name|path` line each (the clean-up of a lane finds a leftover the same way). */
export function underScript(folder) {
  const quoted = folder.replaceAll("'", "''");
  return `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$folder = '${quoted}'.TrimEnd([char]92) + [char]92
Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($folder, [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { '{0}|{1}|{2}' -f $_.ProcessId, $_.Name, $_.ExecutablePath }
`;
}

/** The programs `underScript` printed, `[{ pid, name, path }]`. */
export function parseUnder(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^\d+\|/.test(line))
    .map((line) => {
      const [pid, name, ...rest] = line.split('|');
      return { pid: Number(pid), name, path: rest.join('|') };
    });
}

/** The programs running from under `folder` (any case), asked of PowerShell from its absolute path. */
export async function processesUnder({ env = process.env, folder, run }) {
  const encoded = Buffer.from(underScript(folder), 'utf16le').toString('base64');
  const powershell = systemTool(env, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded];
  const text = run === undefined ? (await execFileAsync(powershell, args, { encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 })).stdout : await run(powershell, args);
  return parseUnder(text);
}
