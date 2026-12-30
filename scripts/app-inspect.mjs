// What the app smoke asks the system about the processes of the app under test (Windows: PowerShell; Linux: /proc and the X server, at the end of this file): each one's program, its command line and, from its own memory,
// whether its ENVIRONMENT holds the window's secret and whether its command line does. The secret itself never leaves PowerShell: it is read from the supervisor's
// environment block, compared there with every other process, and only booleans and variable NAMES are printed (a printed secret would be in the gate's log). A command line is
// printed, but with the secret replaced by `<AIM_DESKTOP_SECRET>` first, so a line that held it can be named without being shown. It also lists the VISIBLE top-level windows that
// belong to the processes asked about (class, title, pid): the app's own are its window; any other is a console window a child opened.
//
// A process's environment is not in any API: it is in its memory, at the address its PEB names (ProcessParameters at 0x20, then Environment at 0x80 and
// EnvironmentSize at 0x3F0 of the x64 structures). Reading it needs the right to read that process's memory, which a program running as the same user has for
// the processes of its own session, sandboxed ones included (the app smoke's own first real run shows it, the report says what each process answered).
import { Buffer } from 'node:buffer';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, readdir, readlink } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import { parseProcStat, withoutDeletedMark } from './preflight-native.mjs';
import { systemTool } from './start.mjs';

const execFileAsync = promisify(execFile);

/** How long one PowerShell question may take. */
export const INSPECT_LIMIT_MS = 60_000;

/** What replaces the secret in a command line that held it. */
export const SECRET_MASK = '<AIM_DESKTOP_SECRET>';

/** The name of the variable that carries the window's secret to the web (apps/web/src/server/desktop.ts). */
export const SECRET_VARIABLE = 'AIM_DESKTOP_SECRET';

/** The C# that reads another process's environment block. */
const READER = `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class AimEnv {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder sb, int max);
  // Only the windows of the processes asked about are described: the class and the title of any other program's window (the owner's) are never read.
  public static string[] VisibleWindows(int[] pids) {
    var list = new List<string>();
    EnumWindows((h, l) => {
      if (IsWindowVisible(h)) {
        uint pid; GetWindowThreadProcessId(h, out pid);
        if (Array.IndexOf(pids, (int)pid) < 0) return true;
        var c = new StringBuilder(256); GetClassName(h, c, 256);
        var t = new StringBuilder(256); GetWindowText(h, t, 256);
        list.Add(pid + "|" + c + "|" + t);
      }
      return true;
    }, IntPtr.Zero);
    return list.ToArray();
  }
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
  if ($secret.Length -gt 0 -and $process.CommandLine) {
    $row.secretInCommandLine = $process.CommandLine.Contains($secret)
    $row.commandLine = $process.CommandLine.Replace($secret, '${SECRET_MASK}')
  }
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
$ids = @(${pids.join(',')})
$windows = foreach ($line in [AimEnv]::VisibleWindows([int[]]$ids)) {
  $part = $line.Split('|', 3)
  if ($ids -contains [int]$part[0]) { [pscustomobject]@{ pid = [int]$part[0]; className = $part[1]; title = $part[2] } }
}
[pscustomobject]@{ secretFound = ($secret.Length -gt 0); processes = @($rows); windows = @($windows) } | ConvertTo-Json -Compress -Depth 5
`;
}

/** The inspection's answer: `{ secretFound, processes: [{ pid, name, path, commandLine, readable, error, holdsSecretVariable, secretInVariables, secretInCommandLine }], windows: [{ pid, className, title }] }`. */
export function parseInspection(text) {
  const start = text.indexOf('{');
  if (start === -1) throw new Error(`the inspection printed no answer: ${text.trim().slice(0, 200)}`);
  const answer = JSON.parse(text.slice(start));
  const list = Array.isArray(answer.processes) ? answer.processes : [answer.processes];
  const windows = Array.isArray(answer.windows) ? answer.windows : [answer.windows];
  return {
    secretFound: answer.secretFound === true,
    windows: windows.filter(Boolean).map((w) => ({ pid: w.pid, className: w.className ?? '', title: w.title ?? '' })),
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
  const text = run === undefined ? (await execFileAsync(powershell, args, { encoding: 'utf8', windowsHide: true, timeout: INSPECT_LIMIT_MS, maxBuffer: 16 * 1024 * 1024 })).stdout : await run(powershell, args);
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
  const text = run === undefined ? (await execFileAsync(powershell, args, { encoding: 'utf8', windowsHide: true, timeout: INSPECT_LIMIT_MS, maxBuffer: 16 * 1024 * 1024 })).stdout : await run(powershell, args);
  return parseUnder(text);
}

// ── Linux ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// The same questions, asked of /proc and of the X server instead of PowerShell: what each process runs (the `exe` link), its command line, whether its
// ENVIRONMENT holds the window's secret and its command line does, and the visible windows of the processes asked about. As on Windows the secret is only ever compared: the
// answer holds booleans and variable NAMES, and a command line with the secret replaced by `SECRET_MASK`. A process of the same user is readable through /proc (its `environ`,
// `exe` and `status` too, measured on a packaged app's whole tree, sandboxed processes included); one that is not is named with what the system said.
//
// The extra fields (the user namespace, the process ids in each namespace, the seccomp state) are what the sandbox proof reads (`sandboxProblems` in scripts/app-checks.mjs).

/** The programs that ask the X server, and the folders they are looked for in (an absolute path is run, never a bare name). */
const X_PROGRAM_DIRS = ['/usr/bin', '/usr/local/bin', '/bin'];

/** The real seams of the Linux readers: `readFile(file)` (text), `readlink(file)`, `readdir(dir)` and `run(file, args, env)` (stdout). */
export const linuxIo = {
  readFile: (file) => readFile(file, 'utf8'),
  readlink: (file) => readlink(file),
  readdir: (dir) => readdir(dir),
  run: (file, args, env) =>
    new Promise((resolve, reject) => {
      execFile(file, args, { encoding: 'utf8', env, timeout: INSPECT_LIMIT_MS, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
    }),
};

/**
 * The fields of the text of `/proc/<pid>/status` that the smoke reads: `{ name, state, ppid, nspid, noNewPrivs, seccomp, seccompFilters }` (`nspid`: the process id in each
 * namespace, outermost first; `seccompFilters`, the number of filters the process runs under, is a line only a kernel from 5.9 prints, else undefined).
 */
export function parseProcStatus(text) {
  const fields = new Map();
  for (const line of text.split('\n')) {
    const at = line.indexOf(':');
    if (at > 0) fields.set(line.slice(0, at), line.slice(at + 1).trim());
  }
  const number = (name) => (/^\d+$/.test(fields.get(name) ?? '') ? Number(fields.get(name)) : undefined);
  return {
    name: fields.get('Name') ?? '',
    state: (fields.get('State') ?? '').charAt(0),
    ppid: number('PPid'),
    nspid: (fields.get('NSpid') ?? '').split(/\s+/).filter((part) => /^\d+$/.test(part)).map(Number),
    noNewPrivs: number('NoNewPrivs'),
    seccomp: number('Seccomp'),
    seccompFilters: number('Seccomp_filters'),
  };
}

/** The variables of the text of `/proc/<pid>/environ` (NUL between them), as `[name, value]` pairs; an entry with no `=` after its first character is dropped. */
export function parseEnviron(text) {
  return text.split('\0').flatMap((entry) => {
    const at = entry.indexOf('=', 1);
    return at < 1 ? [] : [[entry.slice(0, at), entry.slice(at + 1)]];
  });
}

/** The variables the AppImage runtime sets for the program it starts (the file, the unpacked folder, the name it was called by and the folder it was called from). */
const RUNTIME_VARIABLES = new Set(['APPIMAGE', 'APPDIR', 'ARGV0', 'OWD']);

/** The runtime's four variables of the text of `/proc/<pid>/environ`, the ones that are present; no other variable of that environment is kept (it holds the smoke user's password). */
export function runtimeVariablesOf(text) {
  return Object.fromEntries(parseEnviron(text).filter(([name]) => RUNTIME_VARIABLES.has(name)));
}

/** The runtime's variables of the process `pid` (`runtimeVariablesOf` its environ); rejects with what the system said when the environment cannot be read. `io` is the file system's seam. */
export async function readRuntimeVariables({ pid, io = linuxIo }) {
  return runtimeVariablesOf(await io.readFile(`/proc/${pid}/environ`));
}

/** What the system said (`error.code`, else the message), for a sentence. */
export const whyNot = (error) => error?.code ?? (error instanceof Error ? error.message : String(error));

/**
 * What /proc says of one process: the row `parseInspection` has (`{ pid, name, path, commandLine, readable, error, holdsSecretVariable, secretInVariables, secretInCommandLine }`) and
 * the Linux fields `ppid`, `state`, `userNamespace`, `nspid`, `seccomp`, `seccompFilters`. A process that ended (or whose files cannot be read) has an empty program and name, is not
 * `readable` and says why in `error`.
 */
export async function inspectLinuxProcess({ pid, secret, io }) {
  const proc = `/proc/${pid}`;
  const [status, cmdline, exe, userNamespace, environ] = await Promise.allSettled([io.readFile(`${proc}/status`), io.readFile(`${proc}/cmdline`), io.readlink(`${proc}/exe`), io.readlink(`${proc}/ns/user`), io.readFile(`${proc}/environ`)]);
  return {
    pid,
    path: withoutDeletedMark(valueOf(exe) ?? ''),
    userNamespace: valueOf(userNamespace),
    ...statusFacts(valueOf(status, parseProcStatus)),
    ...commandFacts(cmdline, secret),
    ...environmentFacts(environ, secret),
    error: unreadableReason(environ, exe),
  };
}

/** The fields of a parsed `status` the row keeps, with the empty answers of a process whose status could not be read. */
function statusFacts(parsed) {
  return { name: parsed?.name ?? '', ppid: parsed?.ppid, state: parsed?.state ?? '', nspid: parsed?.nspid ?? [], seccomp: parsed?.seccomp, seccompFilters: parsed?.seccompFilters };
}

/** The command line from the settled read of `cmdline` (its NULs as spaces), with the secret masked, and whether it held the secret. */
function commandFacts(cmdline, secret) {
  const raw = (valueOf(cmdline, (text) => text.replaceAll('\0', ' ')) ?? '').trim();
  const secretInCommandLine = secret !== '' && raw.includes(secret);
  return { commandLine: secretInCommandLine ? raw.replaceAll(secret, SECRET_MASK) : raw, secretInCommandLine };
}

/** Why the environment could not be read, with why the program could not be either when that is also so; undefined when it could be read. */
function unreadableReason(environ, exe) {
  if (environ.status === 'fulfilled') return undefined;
  const exeSaid = exe.status === 'rejected' ? `, exe: ${whyNot(exe.reason)}` : '';
  return `environ: ${whyNot(environ.reason)}${exeSaid}`;
}

/** The value of a settled promise, `convert`ed, or undefined when it was rejected. */
const valueOf = (settled, convert = (value) => value) => (settled.status === 'fulfilled' ? convert(settled.value) : undefined);

/** What a process's environment says, from the settled read of its `environ`: whether it could be read, whether it holds the secret variable, the variables whose value holds the secret, those that name a sandbox, and the AppImage the runtime says it runs (`APPIMAGE`). */
function environmentFacts(environ, secret) {
  const facts = { readable: environ.status === 'fulfilled', holdsSecretVariable: false, secretInVariables: [], sandboxVariables: [], appImage: undefined };
  for (const [name, value] of valueOf(environ, parseEnviron) ?? []) {
    if (name === SECRET_VARIABLE) facts.holdsSecretVariable = true;
    if (secret !== '' && value.includes(secret)) facts.secretInVariables.push(name);
    if (/sandbox/i.test(name)) facts.sandboxVariables.push(name);
    if (name === 'APPIMAGE') facts.appImage = value;
  }
  return facts;
}

/** Decodes the text xprop prints for a string value: `\ooo` is one byte (octal), `\"` and `\\` themselves, and the bytes are UTF-8 (a title with a non-ASCII letter comes out as it was). */
export function decodeXString(text) {
  const bytes = [];
  for (let i = 0; i < text.length; i += 1) {
    const octal = text.slice(i + 1, i + 4);
    if (text[i] === '\\' && /^[0-7]{3}$/.test(octal)) {
      bytes.push(Number.parseInt(octal, 8));
      i += 3;
    } else if (text[i] === '\\' && (text[i + 1] === '"' || text[i + 1] === '\\')) {
      bytes.push(text.codePointAt(i + 1));
      i += 1;
    } else {
      bytes.push(...Buffer.from(text[i], 'utf8'));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** The ids of the windows `xwininfo -root -tree` lists below the root, at every depth (a line `   0x400002 "aim": ("aim" "Aim")  16x16+0+0  +0+0`; the root's own lines read differently). */
export function parseWindowIds(text) {
  return text.split('\n').flatMap((line) => {
    const found = /^\s+(0x[0-9a-fA-F]+)\s+(?:"|\(has no name\))/.exec(line);
    return found === null ? [] : [found[1]];
  });
}

/** What `xprop -id <id> _NET_WM_PID _NET_WM_NAME WM_NAME WM_CLASS` printed: `{ pid, title, className }`, each undefined when the window has none (the property reads `not found`). */
export function parseWindowProperties(text) {
  const lines = text.split('\n');
  const line = (name) => lines.find((one) => one.startsWith(`${name}(`));
  const after = (one) => (one === undefined || !one.includes(' = ') ? undefined : one.slice(one.indexOf(' = ') + 3).trim());
  const quoted = (value) => (value?.startsWith('"') && value.endsWith('"') ? decodeXString(value.slice(1, -1)) : undefined);
  const pid = after(line('_NET_WM_PID'));
  const classes = [...(after(line('WM_CLASS')) ?? '').matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => decodeXString(m[1]));
  return { pid: pid !== undefined && /^\d+$/.test(pid) ? Number(pid) : undefined, title: quoted(after(line('_NET_WM_NAME'))) ?? quoted(after(line('WM_NAME'))), className: classes.at(-1) };
}

/** Whether `xwininfo -id` says the window is mapped and so are all its parents (`Map State: IsViewable`). */
export const isViewable = (text) => text.split('\n').some((line) => line.trim() === 'Map State: IsViewable');

/** The absolute path of an X client program: the first of the usual folders that holds it; an error naming the folders when none does. */
export function xProgram(name, exists = existsSync) {
  const found = X_PROGRAM_DIRS.map((dir) => path.posix.join(dir, name)).find((file) => exists(file));
  if (found === undefined) throw new Error(`${name} was not found in ${X_PROGRAM_DIRS.join(', ')}: the visible windows cannot be listed (the package x11-utils has it)`);
  return found;
}

/**
 * The windows of the display `env.DISPLAY` that are mapped and belong (by their `_NET_WM_PID`) to one of `pids`: `[{ pid, className, title }]` as on Windows. The windows of any other
 * program are never described. The programs are asked in a UTF-8 locale and their text is decoded as UTF-8 whatever the locale. A display that cannot be asked rejects.
 */
export async function linuxWindows({ pids, io, env, exists = existsSync }) {
  if (!env.DISPLAY) throw new Error('DISPLAY is not set: the visible windows cannot be listed');
  const asking = { ...env, LC_ALL: 'C.UTF-8' };
  const xwininfo = xProgram('xwininfo', exists);
  const xprop = xProgram('xprop', exists);
  const ids = parseWindowIds(await io.run(xwininfo, ['-root', '-tree'], asking));
  const described = await Promise.all(ids.map(async (id) => ({ id, ...parseWindowProperties(await io.run(xprop, ['-id', id, '_NET_WM_PID', '_NET_WM_NAME', 'WM_NAME', 'WM_CLASS'], asking)) })));
  const mine = described.filter((w) => w.pid !== undefined && pids.includes(w.pid));
  const mapped = await Promise.all(mine.map(async (w) => isViewable(await io.run(xwininfo, ['-id', w.id], asking))));
  return mine.filter((w, i) => mapped[i]).map((w) => ({ pid: w.pid, className: w.className ?? '', title: w.title ?? '' }));
}

/**
 * Asks /proc and the X server about `pids`; `supervisor` is the process whose environment names the secret. The answer is `inspectProcesses`' (and each process has the Linux fields too). These are the live
 * tree's reads: `environ` and `cmdline` (the reads known to stay blocked on a process stuck in the kernel) are read in the caller, through `io`, because it asks only about the processes of a launch that came up
 * and answered. A stuck launch's tree is read by `linuxTreeApart` instead.
 */
export async function inspectLinux({ env = process.env, pids, supervisor, io = linuxIo, exists }) {
  for (const pid of [...pids, supervisor]) {
    if (!Number.isInteger(pid) || pid <= 0) throw new Error(`not a process id: ${pid}`);
  }
  const theirs = await io.readFile(`/proc/${supervisor}/environ`).catch(() => '');
  const secret = parseEnviron(theirs).find(([name]) => name === SECRET_VARIABLE)?.[1] ?? '';
  const [processes, windows] = await Promise.all([Promise.all(pids.map((pid) => inspectLinuxProcess({ pid, secret, io }))), linuxWindows({ pids, io, env, exists })]);
  return { secretFound: secret !== '', processes, windows };
}

/**
 * The programs of the processes that run from under any of `folders` (their `exe` link starts with one of them), `[{ pid, name, path, started }]`, each once; a process that ended
 * (a zombie, state Z) is not one. The folders are the smoke's own: its work folder and the folders it made for the profiles and the runtime's extraction.
 */
export async function linuxProcessesUnder({ folders, io = linuxIo }) {
  const prefixes = folders.map((folder) => (folder.endsWith('/') ? folder : `${folder}/`));
  const names = (await io.readdir('/proc')).filter((name) => /^\d+$/.test(name));
  const found = await Promise.all(
    names.map(async (name) => {
      try {
        const [exe, status, stat] = await Promise.all([io.readlink(`/proc/${name}/exe`), io.readFile(`/proc/${name}/status`), io.readFile(`/proc/${name}/stat`)]);
        const parsed = parseProcStatus(status);
        const program = withoutDeletedMark(exe);
        // `started` is the creation time (clock ticks since boot): what a later signal compares, so that a pid the system gave to another process is not ended.
        return prefixes.some((prefix) => program.startsWith(prefix)) && parsed.state !== 'Z' ? [{ pid: Number(name), name: parsed.name, path: program, started: parseProcStat(stat)?.started }] : [];
      } catch {
        return [];
      }
    }),
  );
  return found.flat();
}

/** The clock ticks per second that /proc counts creation times in (USER_HZ, 100 on every Linux the smoke runs on). */
const CLOCK_TICKS_PER_SECOND = 100;

/** How many characters of one command line a failure carries. */
const COMMAND_LINE_LIMIT = 300;

/** What the state letter of /proc/<pid>/stat says, in words. */
const STATE_WORDS = {
  R: 'running',
  S: 'sleeping',
  D: 'in an uninterruptible wait',
  Z: 'a zombie',
  T: 'stopped',
  t: 'stopped by a tracer',
  X: 'dead',
  I: 'idle',
};

/** How many open files of a process in an uninterruptible wait a tree line names; the rest are counted. */
const WAIT_FILES_LIMIT = 16;

/** The folders whose entries are devices and kernel files, never the file a stuck read is reading. */
const NOT_FILE_FOLDERS = ['/dev/', '/proc/', '/sys/'];

/** The `rchar`, `read_bytes` and `write_bytes` of the text of `/proc/<pid>/io` (the bytes a process asked to read, and those that reached or left the disk); undefined when it holds none of them. */
function ioCountsOf(text) {
  const fields = new Map((text ?? '').split('\n').map((line) => line.split(':').map((part) => part.trim())));
  const counts = ['rchar', 'read_bytes', 'write_bytes'].filter((name) => /^\d+$/.test(fields.get(name) ?? '')).map((name) => `${name} ${fields.get(name)}`);
  return counts.length === 0 ? undefined : counts.join(', ');
}

/** Whether the target of an `fd` link is a file by path (not a pipe, a socket, an `anon_inode`, a device or a kernel file). */
const isFileByPath = (target) => target.startsWith('/') && !NOT_FILE_FOLDERS.some((folder) => target.startsWith(folder));

/**
 * The open files of `pid` that have a path, each with the position its `fdinfo` gives: `{ files: [{ path, pos }], more }`, the first `WAIT_FILES_LIMIT` by descriptor number, `more` the number left out. A descriptor whose link or `fdinfo` cannot be read is left out (a position that cannot be read is `unknown`); undefined when the folder cannot be read.
 */
async function openFilesOf(io, proc, pid) {
  const names = await io.readdir(`${proc}/${pid}/fd`).then((found) => found.filter((name) => /^\d+$/.test(name)).sort((a, b) => Number(a) - Number(b)), () => undefined);
  if (names === undefined) return undefined;
  const targets = await Promise.all(names.map((name) => io.readlink(`${proc}/${pid}/fd/${name}`).then((target) => ({ name, target }), () => undefined)));
  const regular = targets.filter((entry) => entry !== undefined && isFileByPath(entry.target));
  const files = await Promise.all(
    regular.slice(0, WAIT_FILES_LIMIT).map(async ({ name, target }) => {
      const info = await io.readFile(`${proc}/${pid}/fdinfo/${name}`).catch(() => '');
      const pos = info.split('\n').find((line) => line.startsWith('pos:'))?.slice('pos:'.length).trim();
      return { path: target, pos: /^\d+$/.test(pos ?? '') ? pos : 'unknown' };
    }),
  );
  return { files, more: Math.max(0, regular.length - WAIT_FILES_LIMIT) };
}

/**
 * What a process in an uninterruptible wait was doing, one part at a time as each read ends (`set(part, value)`): the system call it is in (`/proc/<pid>/syscall`), what it has read and written (`/proc/<pid>/io`)
 * and the files it holds open with their positions. A part that cannot be read is not set. A caller that gives up on a read that never ends keeps the parts that came.
 */
function readWaitDetails(io, proc, pid, set) {
  const known = (part, value) => {
    if (value !== undefined) set(part, value);
  };
  return Promise.all([
    io.readFile(`${proc}/${pid}/syscall`).then((text) => known('syscall', text.trim() === '' ? undefined : text.trim()), () => undefined),
    io.readFile(`${proc}/${pid}/io`).then((text) => known('io', ioCountsOf(text)), () => undefined),
    openFilesOf(io, proc, pid).then((open) => known('open', open), () => undefined),
  ]);
}

/**
 * The process `pid` and every process below it, parents first: `[{ pid, ppid, state, name, wchan, wchanRead, aliveSeconds, commandLine, commandLineRead }]`. `name` is the program's name as /proc/<pid>/stat gives
 * it (the same text as `comm`), `wchan` the kernel function the process waits in (undefined when /proc will not say), `aliveSeconds` how long ago it was created, `commandLine` its arguments with a space for each
 * NUL, cut at `COMMAND_LINE_LIMIT`; `wchanRead` and `commandLineRead` say whether those two have been read; `details` is what a process in an uninterruptible wait (state D) was doing, as far as it could be read: `{ syscall, io, open }`. Empty when `pid` is not in /proc. `proc` is the folder read as /proc (a test gives a folder of its own).
 *
 * The rows are known first (every row has its name, parent, state and age) and `progress(rows)` is called with them at once, then again as each row's wait channel and command line come in: a caller that gives up
 * on a blocked read still has what was known. `/proc/<pid>/cmdline` is read through the target's memory (the kernel's `access_remote_vm`, under the target's `mmap_lock`), so it can wait for ever on a process
 * stuck in the kernel; `stat` and `wchan` do not take that lock themselves (they take the exec lock: see `linuxTreeApart`). The command lines are read by `readCommandLines(pids, found)`, which calls `found(pid, text)` for each one it read (here: through `io`; a
 * failure is no command line); the wait channels are read through `io`, and a row's line does not wait for its command line.
 */
export async function linuxTreeOf({ pid, io = linuxIo, progress, proc = '/proc', readCommandLines = undefined }) {
  const names = (await io.readdir(proc)).filter((name) => /^\d+$/.test(name));
  const [stats, uptimeText] = await Promise.all([
    Promise.all(names.map((name) => io.readFile(`${proc}/${name}/stat`).then(parseProcStat, () => undefined))),
    io.readFile(`${proc}/uptime`).catch(() => ''),
  ]);
  const byPid = new Map(stats.flatMap((stat) => (stat === undefined ? [] : [[stat.pid, stat]])));
  const root = byPid.get(pid);
  if (root === undefined) return [];
  const members = [root];
  for (const member of members) members.push(...[...byPid.values()].filter((stat) => stat.ppid === member.pid && !members.includes(stat)).sort((a, b) => a.pid - b.pid));
  const uptime = Number.parseFloat(uptimeText);
  const rows = members.map((stat) => ({
    pid: stat.pid,
    ppid: stat.ppid,
    state: stat.state,
    name: stat.name,
    wchan: undefined,
    wchanRead: false,
    aliveSeconds: Number.isFinite(uptime) && /^\d+$/.test(stat.started) ? Math.max(0, Math.round((uptime - Number(stat.started) / CLOCK_TICKS_PER_SECOND) * 10) / 10) : undefined,
    commandLine: '',
    commandLineRead: false,
    details: {},
  }));
  progress?.(rows);
  const byRow = new Map(rows.map((row) => [row.pid, row]));
  const found = (rowPid, text) => {
    const row = byRow.get(rowPid);
    if (row === undefined || row.commandLineRead) return;
    const cmdline = String(text ?? '').replaceAll('\0', ' ').trim();
    row.commandLine = cmdline.length > COMMAND_LINE_LIMIT ? `${cmdline.slice(0, COMMAND_LINE_LIMIT)}...` : cmdline;
    row.commandLineRead = true;
    progress?.(rows);
  };
  const inHere = (pids) => Promise.all(pids.map((rowPid) => io.readFile(`${proc}/${rowPid}/cmdline`).then((text) => found(rowPid, text), () => found(rowPid, ''))));
  await Promise.all([
    ...rows.map(async (row) => {
      row.wchan = await io.readFile(`${proc}/${row.pid}/wchan`).then((text) => text.trim(), () => undefined);
      row.wchanRead = true;
      progress?.(rows);
      // A process in an uninterruptible wait is the one a stuck read leaves: what it is in and what it has read say what it waited on.
      if (row.state === 'D') {
        await readWaitDetails(io, proc, row.pid, (part, value) => {
          row.details[part] = value;
          progress?.(rows);
        });
      }
    }),
    // A reader that fails leaves the rows it did not read as not read yet.
    (readCommandLines ?? inHere)(rows.map((row) => row.pid), found).catch(() => undefined),
  ]);
  return rows;
}

/**
 * The program `commandLinesApart` runs: it loads nothing but `node:fs` (no module of this repository, whose load from a stalled disk could eat the bound), reads `<proc>/<pid>/cmdline` for each pid it is given,
 * and says each one as one JSON line on stdout, `{ pid, text }`, or `{ pid }` when it could not be read.
 */
export const COMMAND_LINES_PROGRAM = [
  "const { readFile } = require('node:fs');",
  'const [proc, ...pids] = process.argv.slice(1);',
  'for (const pid of pids) {',
  String.raw`  readFile(proc + '/' + pid + '/cmdline', 'utf8', (error, text) => process.stdout.write(JSON.stringify(error ? { pid: Number(pid) } : { pid: Number(pid), text }) + '\n'));`,
  '}',
].join('\n');

/** The answer of one line of `COMMAND_LINES_PROGRAM`, or undefined for a line that is not one. */
function commandLineOf(line) {
  try {
    const parsed = JSON.parse(line);
    return Number.isInteger(parsed?.pid) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The command lines of `pids` (`<proc>/<pid>/cmdline`), read in a Node program of its own (`COMMAND_LINES_PROGRAM`), so that a read that waits for ever on a stuck process waits there and not in the caller: a file
 * read still in flight keeps a Node program from ending, and `process.exit` too waits for it (Node joins its file threads before it exits). `found(pid, text)` is called as each one comes in (`text` undefined
 * when it could not be read); the promise resolves when the program ended, and rejects when it could not start or failed. When `signal` aborts, the program is killed and let go at once (its pipes closed, its
 * handle not kept: a program that cannot die yet holds nothing here), and the promise rejects.
 */
export function commandLinesApart({ pids, found, signal, proc = '/proc', node = process.execPath }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('the reader was stopped before it started'));
      return;
    }
    const child = spawn(node, ['-e', COMMAND_LINES_PROGRAM, proc, ...pids.map(String)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let pending = '';
    let said = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      for (const answer of lines.map((line) => commandLineOf(line)).filter((parsed) => parsed !== undefined)) found(answer.pid, answer.text);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      said = (said + chunk).slice(-2000);
    });
    const stop = () => {
      child.kill('SIGKILL');
      child.unref();
      child.stdout.destroy();
      child.stderr.destroy();
      reject(new Error('the reader was stopped'));
    };
    signal?.addEventListener('abort', stop, { once: true });
    child.on('error', (error) => {
      signal?.removeEventListener('abort', stop);
      reject(error);
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', stop);
      if (code === 0) resolve();
      else reject(new Error(said.trim() === '' ? `the reader ended with ${code}` : said.trim()));
    });
  });
}

/**
 * `linuxTreeOf` for the listing of a stuck launch (`stuckLaunchHook`), whose caller must hold no read of the kind known to stay blocked (cmdline, environ): the tree, the ages and the wait channels are read
 * in the caller (no read of them takes the target's memory lock; `stat` and `wchan` take its exec lock, which only an exec holds, while it switches the memory: a read here waits for ever only when that memory's lock is itself held for ever), and the command lines
 * by `commandLinesApart`, which `signal` ends. So a reader that is slow to start, or a command line that never comes, still leaves every row with its name, parent, state, age and wait channel.
 * `readCommandLines` is the test seam.
 */
export function linuxTreeApart({ pid, progress, signal, proc = '/proc', io = linuxIo, readCommandLines = (pids, found) => commandLinesApart({ pids, found, signal, proc }) }) {
  return linuxTreeOf({ pid, io, progress, proc, readCommandLines });
}

/** Where a process waits, from its `wchan`: not read yet, unreadable, no kernel function named (`0` or nothing: it is running, or the kernel does not say), or the function. */
function waitWords(row) {
  if (!row.wchanRead) return 'wait channel not read yet';
  if (row.wchan === undefined) return 'wait channel unreadable';
  return row.wchan === '0' || row.wchan === '' ? 'no wait channel named' : `waiting in ${row.wchan}`;
}

/** What a process in an uninterruptible wait was doing, as far as it could be read: `; syscall …; io rchar …, read_bytes …, write_bytes …; open files: <path> at <position>, …` (nothing for a process in another state). */
function detailWords(row) {
  const { syscall, io, open } = row.details ?? {};
  const parts = [];
  if (syscall !== undefined) parts.push(`syscall ${syscall}`);
  if (io !== undefined) parts.push(`io ${io}`);
  if (open !== undefined && open.files.length > 0) {
    const named = open.files.map((file) => `${file.path} at ${file.pos}`);
    if (open.more > 0) named.push(`and ${open.more} more`);
    parts.push(`open files: ${named.join(', ')}`);
  }
  return parts.map((part) => `; ${part}`).join('');
}

/** One line for a row of `linuxTreeOf`: the process, its parent, what it is doing, where it waits, how long it has lived, and what it was started with (its program's name while that is not read yet). */
function treeLine(row) {
  const word = STATE_WORDS[row.state];
  const state = word === undefined ? row.state : `${word} (${row.state})`;
  const age = row.aliveSeconds === undefined ? 'age unknown' : `alive ${row.aliveSeconds.toFixed(1)} s`;
  const head = `pid ${row.pid}, parent ${row.ppid}, ${state}`;
  const details = detailWords(row);
  if (!row.commandLineRead) return row.wchanRead ? `${head}, ${waitWords(row)}, ${age}, program ${row.name}: command line not read yet${details}` : `${head}, ${age}, program ${row.name}: wait channel and command line not read yet`;
  return `${head}, ${waitWords(row)}, ${age}: ${row.commandLine === '' ? '(no command line)' : row.commandLine}${details}`;
}

/**
 * The lines that say where a launch was stuck when its bound ended: its own process tree from /proc, one line each (`treeLine`). `onLines(lines)` is called with all the lines known so far whenever one of them changes (a row whose wait channel and command line are not read yet says so), for a caller that stops waiting. Never throws: a launch that is gone, or a /proc that cannot be read, is one line that says so.
 * `list(progress)` reads the rows (`linuxTreeOf` over `io` here; `linuxTreeApart` for a stuck launch, whose caller must hold no command line read itself).
 */
export async function linuxTreeLines({ pid, io = linuxIo, onLines, list = (progress) => linuxTreeOf({ pid, io, progress }) }) {
  try {
    const rows = await list((known) => onLines?.(known.map((row) => treeLine(row))));
    return rows.length === 0 ? [`pid ${pid}: no longer in /proc, nothing to list`] : rows.map((row) => treeLine(row));
  } catch (error) {
    return [`the process tree of pid ${pid} could not be read: ${error instanceof Error ? error.message : String(error)}`];
  }
}
