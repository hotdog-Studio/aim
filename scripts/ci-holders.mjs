// scripts/ci-holders.mjs — what still runs from, or holds, a Jenkins workspace on the Windows build agent: found by name and pid, ended by exact pid with the tree it started, and the workspace emptied.
// It uses nothing but Node's own modules, so the Jenkinsfile stashes this ONE file on the controller and the lane unstashes it before its checkout (the workspace may hold an older copy of the
// repository, or none), and scripts/ci-desktop.mjs (the lane's last clean-up) takes the same decision from here.
//
//   node scripts/ci-holders.mjs free     (the lane's agent, before its checkout) end every process that holds this workspace, then delete what is in it (all but this file), retrying for a few minutes,
//                                        check that nothing is left that holds it, and fail naming what still does. Refuses unless AIM_CI_GUARD=lane, JENKINS_URL is set and WORKSPACE is the folder it runs in: it deletes a folder's contents.
//
// What holds a workspace (builds 45 and 46): a packaging step cut off by a stage's end left its processes, and the next build's checkout failed with "Unable to delete ... Tried 3 times"; the
// locked items were the folders apps\desktop and dist\desktop\win-unpacked (a current folder) and files in use (the 7z payload, AIM.exe). So a process counts when
//   - its PROGRAM is inside the workspace, or its COMMAND LINE names the workspace (the packager's 7za, run from its cache, writing the zip), or its CURRENT FOLDER is inside it (a node or pnpm of a
//     cut-off step with a relative command line: read from the process's own memory, which is not in any list), or
//   - it is a DESCENDANT of one of those (a cut-off step's monitor or cmd names the step's @tmp\durable-<id> folder; the node, electron-builder and 7za it started do not name anything).
// A holder is ended with the processes it started: from the snapshot's parent links, the deepest first, then the holder, each by exact pid (taskkill without /T, so no pid is guessed at).
// NEVER ended: the process that runs this, its ancestors and everything the step it belongs to started (the controller's monitor of this step, its cmd, its conhost: whatever names the same
// `@tmp\durable-<id>` folder, and the subtree of an ancestor that does), and the agent's own java (its command line holds agent.jar, remoting or -workDir). An OLDER step's monitor is not in that
// set, so it is ended, after its tree.
// Exit codes: 0 done; 1 the workspace could not be freed (what holds it is named); 2 refused; 3 the process list could not be read.
// Everything that touches the system is injected (`deps`), so scripts/ci-holders.test.mjs drives it with fakes.
import { execFile } from 'node:child_process';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export const POWERSHELL = path.win32.join(process.env.SystemRoot ?? String.raw`C:\Windows`, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const TASKKILL = path.win32.join(process.env.SystemRoot ?? String.raw`C:\Windows`, 'System32', 'taskkill.exe');
/** Where the helper programs this file starts run: not the workspace, so that none of them has it as its current folder (and is taken for a holder). */
const HELPER_FOLDER = path.win32.join(process.env.SystemRoot ?? String.raw`C:\Windows`, 'System32');
// PowerShell 5.1 writes to a pipe in the console's OEM code page (an `é` in a path comes back as U+FFFD, and the smoke's folder has one by design): it is told to write UTF-8
// without a byte order mark, and Node decodes UTF-8. `started` is the creation time as a FILETIME in a STRING (a 64 bit number does not survive a JSON number).
const LIST_SCRIPT =
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $all = @(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = $_.Name; path = $_.ExecutablePath; commandLine = $_.CommandLine; started = $(if ($_.CreationDate) { [string]$_.CreationDate.ToFileTimeUtc() } else { $null }) } }); ConvertTo-Json -InputObject $all -Compress';

/** The real process list: `{ pid, ppid, name, path, commandLine, started }` of every process this user can see (`path`, `commandLine` and `started` null when Windows will not say; PowerShell by its own full path, no shell). `run` is the seam. */
export async function listWindowsProcesses(run = exec) {
  const { stdout } = await run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', LIST_SCRIPT], { windowsHide: true, cwd: HELPER_FOLDER, timeout: 60_000, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' });
  const data = JSON.parse(stdout.replace(/^\uFEFF/, ''));
  return (Array.isArray(data) ? data : [data]).map((p) => ({ pid: p.pid, ppid: p.ppid, name: p.name, path: p.path ?? null, commandLine: p.commandLine ?? null, started: p.started ?? null }));
}

// A process's current folder is not in any list: it is in its memory, at the address its PEB names (ProcessParameters at 0x20 of the x64 PEB; CurrentDirectory.DosPath, a UNICODE_STRING, at 0x38 of
// that). A program running as the same user may read it for the processes of its own session (scripts/app-inspect.mjs reads the environment block the same way). Read only.
const CWD_READER = `
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class AimCwd {
  [StructLayout(LayoutKind.Sequential)] struct PBI { public IntPtr Exit; public IntPtr Peb; public IntPtr Affinity; public IntPtr Priority; public IntPtr Pid; public IntPtr Parent; }
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int c, ref PBI i, int len, out int ret);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr size, out IntPtr read);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  static byte[] Read(IntPtr h, long addr, int size) {
    var buffer = new byte[size]; IntPtr n;
    if (!ReadProcessMemory(h, (IntPtr)addr, buffer, (IntPtr)size, out n) || (long)n != size) return null;
    return buffer;
  }
  public static string Of(int pid) {
    IntPtr h = OpenProcess(0x0410, false, pid);
    if (h == IntPtr.Zero) return null;
    try {
      var pbi = new PBI(); int ret;
      if (NtQueryInformationProcess(h, 0, ref pbi, Marshal.SizeOf(pbi), out ret) != 0) return null;
      var pointer = Read(h, (long)pbi.Peb + 0x20, 8); if (pointer == null) return null;
      long parameters = BitConverter.ToInt64(pointer, 0);
      var text = Read(h, parameters + 0x38, 16); if (text == null) return null;
      int length = BitConverter.ToUInt16(text, 0); long buffer = BitConverter.ToInt64(text, 8);
      if (length <= 0 || length > 8192) return null;
      var folder = Read(h, buffer, length); if (folder == null) return null;
      return Encoding.Unicode.GetString(folder);
    } finally { CloseHandle(h); }
  }
}`;

/** The PowerShell that reads the current folders of `pids` and prints one JSON array of `{ pid, folder }`. */
export function currentFoldersScript(pids) {
  for (const pid of pids) {
    if (!Number.isInteger(pid) || pid <= 0) throw new Error(`not a process id: ${pid}`);
  }
  return `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'${CWD_READER}
'@
$all = @(@(${pids.join(',')}) | ForEach-Object { [pscustomobject]@{ pid = [int]$_; folder = [AimCwd]::Of([int]$_) } })
ConvertTo-Json -InputObject $all -Compress
`;
}

/** How many processes one question about current folders asks about: the encoded command must stay far under the 32,767 characters a command line may have (about 20 per pid, and the reader itself is about 5,000). */
export const FOLDER_BATCH = 250;

/** One question to PowerShell about the current folders of `pids`: a Map from pid to folder. */
async function readFolderBatch(pids, run) {
  const encoded = Buffer.from(currentFoldersScript(pids), 'utf16le').toString('base64');
  const { stdout } = await run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true, cwd: HELPER_FOLDER, timeout: 60_000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' });
  const text = stdout.replace(/^\uFEFF/, '').trim();
  if (text === '') return new Map();
  const data = JSON.parse(text);
  return new Map((Array.isArray(data) ? data : [data]).filter((row) => typeof row.folder === 'string' && row.folder !== '').map((row) => [row.pid, row.folder]));
}

/**
 * The real current folders of `pids`, as a Map from pid to folder (a process whose memory cannot be read is not in it), asked for `batch` at a time. A batch that fails is told to `failed(error)` and
 * the others go on; every pid is checked before anything is asked. `run` is the seam.
 */
export async function readCurrentFolders(pids, run = exec, { batch = FOLDER_BATCH, failed = () => undefined } = {}) {
  currentFoldersScript(pids); // refuses a pid that is not a number, before any question
  const folders = new Map();
  for (let at = 0; at < pids.length; at += batch) {
    try {
      for (const [pid, folder] of await readFolderBatch(pids.slice(at, at + batch), run)) folders.set(pid, folder); // NOSONAR S9382: one question after the other, each starts PowerShell
    } catch (error) {
      failed(error);
    }
  }
  return folders;
}

/** The first line of an error's message. */
const firstLineOf = (error) => String(error?.message ?? error).split(/\r?\n/)[0];

/**
 * The process list with each process's current folder added as `cwd` (absent where it could not be read). Reading the folders is a question to PowerShell, asked in batches, and is allowed to fail:
 * the list then comes back without the folders of the batches that failed and \`note\` says so once (what this finds is then only what the program path, the command line and the tree show). The caller
 * counts the processes with no \`cwd\` (\`unreadWords\`) and says it in what it claims.
 */
export async function listWithFolders(run = exec, note = () => undefined) {
  const processes = await listWindowsProcesses(run);
  const errors = [];
  const folders = await readCurrentFolders(
    processes.map((p) => p.pid).filter((pid) => Number.isInteger(pid) && pid > 0),
    run,
    { failed: (error) => errors.push(error) },
  );
  const more = errors.length > 1 ? `, and ${errors.length - 1} more failed reads` : '';
  if (errors.length > 0) note(`ci-holders: the current folders of some processes could not be read (${firstLineOf(errors[0])}${more}): a process held only by its current folder cannot be seen`);
  return processes.map((p) => (folders.has(p.pid) ? { ...p, cwd: folders.get(p.pid) } : p));
}

/**
 * What a claim of "nothing holds it" must add: how many of the processes in the list have no current folder (could not be read, or the read failed): empty when all were read.
 * Processes of other users and protected ones are among the unread, so the number is large on a real agent, and it is the honest one.
 */
export function unreadWords(processes) {
  const unread = processes.filter((p) => typeof p.cwd !== 'string').length;
  if (unread === 0) return '';
  if (unread === processes.length) return "no process's current folder could be read";
  return `the current folder of ${unread} of ${processes.length} processes could not be read`;
}

/** The start time of one process as a FILETIME string, as the list gives it, or undefined when there is no such process now. `run` is the seam. */
export async function startedOf(pid, run = exec) {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`not a process id: ${pid}`);
  const script = `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p -and $p.CreationDate) { [string]$p.CreationDate.ToFileTimeUtc() }`;
  const { stdout } = await run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, cwd: HELPER_FOLDER, timeout: 60_000, encoding: 'utf8' });
  const text = stdout.replace(/^\uFEFF/, '').trim();
  return text === '' ? undefined : text;
}

/** The real process killer: taskkill of that one pid, forced, WITHOUT /T: the caller ends the tree it knows, deepest first, each by its own exact pid. `run` is the seam. */
export async function endWindowsProcess(pid, run = exec) {
  await run(TASKKILL, ['/F', '/PID', String(pid)], { windowsHide: true, cwd: HELPER_FOLDER, timeout: 60_000 });
}

/** A path as Windows compares it: separators as backslashes, dots resolved, lower case. */
export const winKey = (file) => path.win32.normalize(file).toLowerCase();

/** A key without the separators at its end. */
export function withoutTail(key) {
  let end = key.length;
  while (end > 0 && key[end - 1] === '\\') end -= 1;
  return key.slice(0, end);
}

/** Whether a character may stand just before a path in a command line without making it part of a longer name. */
const NAME_CHARACTER = /[\w.-]/;
/** The folders Jenkins makes beside a workspace, which a command line may name after it. */
const SIBLING_FOLDERS = ['@tmp', '@libs'];

/**
 * Whether a text (a command line) names the folder `base` (a lower-case Windows path without a trailing separator): either slash, any case. What may follow it is an allow-list (the end of the text,
 * a separator, a quote, a space or a tab, or one of Jenkins's own sibling folders `@tmp` and `@libs`), so `...desktop2`, `...desktop@2` and `...desktop.old` are other folders; what may stand before it
 * is anything but a name character, so a longer path that merely ends in the same folder name is not it.
 */
export function mentions(text, base) {
  const haystack = text.toLowerCase().replaceAll('/', '\\');
  for (let at = haystack.indexOf(base); at >= 0; at = haystack.indexOf(base, at + 1)) {
    const before = haystack[at - 1];
    if (before !== undefined && NAME_CHARACTER.test(before)) continue;
    const after = haystack.slice(at + base.length);
    const next = after[0];
    if (next === undefined || next === '\\' || next === '"' || next === "'" || next === ' ' || next === '\t' || SIBLING_FOLDERS.some((sibling) => after.startsWith(sibling))) return true;
  }
  return false;
}

/** The Jenkins step folders (`@tmp\durable-<id>`) that a command line names. */
const durableFoldersOf = (commandLine) =>
  (commandLine ?? '')
    .toLowerCase()
    .replaceAll('/', '\\')
    .match(/@tmp\\durable-[a-z0-9]+/g) ?? [];

/** The processes of `processes` as a Map from pid to the pids of its children (by the parent links of the snapshot; a child that began before its parent is no child: the parent's pid was reused). */
function childrenOf(processes) {
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const children = new Map();
  for (const p of processes) {
    const parent = byPid.get(p.ppid);
    if (parent === undefined || parent.pid === p.pid) continue;
    if (/^\d+$/.test(p.started ?? '') && /^\d+$/.test(parent.started ?? '') && BigInt(p.started) < BigInt(parent.started)) continue;
    children.set(parent.pid, [...(children.get(parent.pid) ?? []), p.pid]);
  }
  return children;
}

/** The pids of `roots` and of everything they started. */
function subtreeOf(children, roots) {
  const found = new Set();
  const queue = [...roots];
  for (let pid = queue.shift(); pid !== undefined; pid = queue.shift()) {
    if (found.has(pid)) continue;
    found.add(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return found;
}

/** The pid of the process running the clean-up and of every ancestor of it (a loop of reused pids ends the walk). */
function ownLine(processes, ownPid) {
  const parent = new Map(processes.map((p) => [p.pid, p.ppid]));
  const line = new Set();
  for (let pid = ownPid; pid !== undefined && !line.has(pid); pid = parent.get(pid)) line.add(pid);
  return line;
}

/** The agent's own java: it has to be there to read the result of this very step. A java whose command line cannot be read is taken for it. */
function isAgentJava(p) {
  if (!/^javaw?\.exe$/i.test(p.name ?? '')) return false;
  return typeof p.commandLine !== 'string' || /agent\.jar|remoting|-workdir/i.test(p.commandLine);
}

/**
 * The pids that are never ended: this process and its ancestors, the step it belongs to (every process that names the same `@tmp\durable-<id>` folder as an ancestor, and
 * the subtree of an ancestor that does: the controller's monitor of this step with its cmd, its console and its helpers), and the agent's java.
 */
export function neverEnded(processes, ownPid) {
  const children = childrenOf(processes);
  const line = ownLine(processes, ownPid);
  const ownFolders = new Set(processes.filter((p) => line.has(p.pid)).flatMap((p) => durableFoldersOf(p.commandLine)));
  const stepRoots = processes.filter((p) => line.has(p.pid) && durableFoldersOf(p.commandLine).length > 0).map((p) => p.pid);
  // the subtree of the step's own monitor: never the subtree of every ancestor (the agent's java is one, and an OLDER step's monitor is its child)
  const guarded = subtreeOf(children, stepRoots);
  for (const pid of line) guarded.add(pid);
  for (const p of processes) {
    if (durableFoldersOf(p.commandLine).some((folder) => ownFolders.has(folder)) || isAgentJava(p)) guarded.add(p.pid);
  }
  return guarded;
}

/** Whether a folder is the workspace or inside it. */
const insideWorkspace = (folder, { base, prefix }) => {
  const key = withoutTail(winKey(folder));
  return key === base || key.startsWith(prefix);
};

/** Why a process counts as left over, or null. */
function whyLeft(candidate, where, baseline) {
  if (typeof candidate.path === 'string' && winKey(candidate.path).startsWith(where.prefix)) return 'its program is inside this workspace';
  if (typeof candidate.commandLine === 'string' && mentions(candidate.commandLine, where.base)) return 'its command line names this workspace';
  if (typeof candidate.cwd === 'string' && insideWorkspace(candidate.cwd, where)) return 'its current folder is inside this workspace';
  // A crash dialog is ours only if it was not already open when the lane began (`baseline`: the pids the lane found then); without a baseline nothing can be told, so none is counted.
  if (candidate.name?.toLowerCase() === 'werfault.exe' && Array.isArray(baseline) && !baseline.includes(candidate.pid)) return 'a crash dialog (WerFault.exe) is open: a modal dialog left behind';
  return null;
}

/** How much of a command line a log line carries. */
const COMMAND_LINE_LIMIT = 240;

/** Whether every step folder a process names is one whose result Jenkins has already read (`finished`: the folders as `@tmp\durable-<id>`): the wrapper of a step that is over, still on its way out. */
const isOfFinishedStep = (p, finished) => {
  const folders = durableFoldersOf(p.commandLine);
  return folders.length > 0 && folders.every((folder) => finished.has(folder));
};

/**
 * The processes of `processes` (`{ pid, ppid, name, path, commandLine, started, cwd }`, each of the last four null or absent when Windows will not say) that a finished lane must not leave on the shared
 * desktop, as `{ pid, name, path, commandLine, why }`, DEEPEST FIRST (a process comes after everything it started that is also in the list), so ending them in order leaves no orphan behind: the processes
 * whose program lies in the workspace, whose command line names it, or whose current folder is in it, a crash dialog that was not open at the baseline, and every descendant of those. `neverEnded`
 * are never included. `finished` (optional) is the set of `@tmp\durable-<id>` folders of steps whose result is already written: a process that names only those is the step's own wrapper on its way out, not a holder.
 */
export function leftoversOf(processes, { workspace, ownPid, baseline, finished = new Set() }) {
  const base = withoutTail(winKey(workspace));
  const where = { base, prefix: `${base}\\` };
  const guarded = neverEnded(processes, ownPid);
  const reasons = new Map();
  for (const p of processes) {
    if (guarded.has(p.pid) || isOfFinishedStep(p, finished)) continue;
    const why = whyLeft(p, where, baseline);
    if (why !== null) reasons.set(p.pid, why);
  }
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const children = childrenOf(processes);
  const queue = [...reasons.keys()];
  for (let pid = queue.shift(); pid !== undefined; pid = queue.shift()) {
    for (const child of children.get(pid) ?? []) {
      if (reasons.has(child) || guarded.has(child)) continue;
      reasons.set(child, `it was started by ${byPid.get(pid).name} pid ${pid}, which holds this workspace`);
      queue.push(child);
    }
  }
  const depthOf = (pid) => {
    let depth = 0;
    const seen = new Set([pid]);
    for (let up = byPid.get(pid)?.ppid; up !== undefined && !seen.has(up) && byPid.has(up); up = byPid.get(up).ppid) {
      seen.add(up);
      if (reasons.has(up)) depth += 1;
    }
    return depth;
  };
  return [...reasons.keys()]
    .map((pid) => ({ pid, depth: depthOf(pid) }))
    .toSorted((a, b) => b.depth - a.depth || a.pid - b.pid)
    .map(({ pid }) => {
      const p = byPid.get(pid);
      return { pid, name: p.name, path: p.path ?? '', commandLine: (p.commandLine ?? '').slice(0, COMMAND_LINE_LIMIT), started: p.started ?? null, why: reasons.get(pid) };
    });
}

/** A holder as the log names it: program and pid, why, and the program's path (or the command line when the program's own path says nothing). */
export function holderWords(item) {
  const where = item.why === 'its command line names this workspace' ? `${item.path || 'no program path'}, command line: ${item.commandLine}` : item.path || 'no program path';
  return `${item.name} pid ${item.pid} (${item.why}): ${where}`;
}

/**
 * The `@tmp\durable-<id>` folders that the processes name and whose step is over: Jenkins has written `jenkins-result.txt` in them. `exists(file)` is the seam; a folder that cannot be looked at is
 * not finished.
 */
export async function finishedFoldersOf(processes, workspace, exists) {
  const folders = [...new Set(processes.flatMap((p) => durableFoldersOf(p.commandLine)))];
  const answers = await Promise.all(folders.map((folder) => exists(path.win32.join(`${withoutTail(path.win32.normalize(workspace))}${folder}`, 'jenkins-result.txt')).catch(() => false)));
  return new Set(folders.filter((_, index) => answers[index]));
}

/** The real `exists`: whether a file is there. */
export const fileExists = (file) =>
  stat(file).then(
    () => true,
    () => false,
  );

/**
 * Ends `items` (from `leftoversOf`, deepest first) one after the other, each by its exact pid, and answers how each went, in the same order: `{ ok: true }`, `{ ok: true, skipped: 'gone' }` (no such
 * process any more), `{ ok: true, skipped: 'recycled' }` (the pid belongs to another process now) or `{ ok: false, reason }`. One that cannot be ended does not stop the others. In order, because a
 * parent ended first would leave its children running with nobody to ask about them. `startedOf(pid)`, when given, is asked for the start time of each item that has one in the snapshot, just before
 * it is ended: a pid is ended only while its start time is still the snapshot's (Windows reuses pids; the snapshot may be seconds old by the time the tree's last process comes up).
 */
export async function endInOrder(items, end, startedOf = undefined) {
  const outcomes = [];
  for (const item of items) {
    try {
      const skipped = await stillThatProcess(item, startedOf); // NOSONAR S9382: the tree is ended deepest first, one process after the other
      if (skipped === undefined) await end(item.pid); // NOSONAR S9382: the same
      outcomes.push(skipped === undefined ? { ok: true } : { ok: true, skipped });
    } catch (error) {
      outcomes.push({ ok: false, reason: String(error?.message ?? error) });
    }
  }
  return outcomes;
}

/** `undefined` when `item` is still the process of the snapshot (or cannot be compared), else why it is not ended: `'gone'` or `'recycled'`; a start time that cannot be read again throws. */
async function stillThatProcess(item, startedOf) {
  if (startedOf === undefined || !/^\d+$/.test(item.started ?? '')) return undefined;
  let now;
  try {
    now = await startedOf(item.pid);
  } catch (error) {
    throw new Error(`its start time could not be read again (${firstLineOf(error)})`);
  }
  if (now === undefined) return 'gone';
  return now === item.started ? undefined : 'recycled';
}

/** The line about one process after its end: `ended`, `was already gone`, `was not ended` (a recycled pid) or `could not be ended`. `stillThere` is whether the next list still shows it as a holder. */
export function outcomeLine(item, outcome, stillThere) {
  if (outcome.skipped === 'gone') return `${item.name} pid ${item.pid} was already gone`;
  if (outcome.skipped === 'recycled') return `${item.name} pid ${item.pid} was not ended: its pid belongs to another process now (it started after the snapshot was taken)`;
  if (!stillThere) return `ended ${item.name} pid ${item.pid}`;
  return `${item.name} pid ${item.pid} could not be ended: ${outcome.ok ? 'it is still running' : outcome.reason}`;
}

/** How long `free` keeps trying (from its start, and at least one more try after a failed first one), the longest it works before it says what it knows, and the pause between two tries. */
export const FREE_RETRY_SECONDS = 240;
export const FREE_LIMIT_SECONDS = 780;
export const FREE_PAUSE_MS = 5000;

/** The code of an error, or its first line. */
const reasonOf = (error) => error?.code ?? String(error?.message ?? error).split(/\r?\n/)[0];

/**
 * Deletes everything under `dir` except the file `keep` (and the folders that lead to it). Answers what could not be deleted as `{ target, reason }`; it goes on past a failure.
 * `deps.entries(dir)` lists a folder, `deps.remove(target)` deletes a file or a folder with all that is in it; `progress(target)` is told of each entry of `dir` itself that went.
 */
async function emptyExcept(dir, keep, deps, progress) {
  const blocked = [];
  const names = await deps.entries(dir).catch((error) => {
    if (error?.code === 'ENOENT') return [];
    blocked.push({ target: dir, reason: reasonOf(error) });
    return [];
  });
  const keepKey = winKey(keep);
  for (const name of names) {
    const target = path.join(dir, name);
    const key = winKey(target);
    if (key === keepKey) continue;
    try {
      if (keepKey.startsWith(`${key}\\`)) blocked.push(...(await emptyExcept(target, keep, deps))); // NOSONAR S9382: one entry after the other, so one failure does not hide the next
      else await deps.remove(target); // NOSONAR S9382: the same
      progress?.(target);
    } catch (error) {
      blocked.push({ target, reason: reasonOf(error) });
    }
  }
  return blocked;
}

/** The real deps of `free`. */
const realFreeDeps = (log) => ({
  list: () => listWithFolders(exec, log),
  end: (pid) => endWindowsProcess(pid),
  startedOf: (pid) => startedOf(pid),
  now: () => Date.now(),
  sleep: (ms) => pause(ms),
  entries: (dir) => readdir(dir),
  remove: (target) => rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }),
  ownPid: process.pid,
  keep: process.argv[1] ?? '',
});

/** Ends what holds the workspace, tree first, and tells how it went: `ended` or `could not be ended` per process. Answers the holders that are still there afterwards (or all of them when the list cannot be read again). */
async function endHolders(holders, where, deps, log) {
  const outcomes = await endInOrder(holders, deps.end, deps.startedOf);
  const after = await deps.list().catch(() => undefined);
  const stillThere = after === undefined ? new Set(holders.map((item) => item.pid)) : new Set(leftoversOf(after, where).map((item) => item.pid));
  holders.forEach((item, index) => log(outcomeLine(item, outcomes[index], stillThere.has(item.pid))));
  return holders.filter((item) => stillThere.has(item.pid));
}

/** What would not go, for a line of the log: the first five by name and reason, and how many more. */
function blockedWords(blocked) {
  if (blocked.length === 0) return 'nothing (every file went)';
  const shown = blocked
    .slice(0, 5)
    .map((item) => `${item.target} (${item.reason})`)
    .join('; ');
  return blocked.length > 5 ? `${shown} and ${blocked.length - 5} more` : shown;
}

/** The last line of a `free` that gave up: the files that would not go, and what still holds the workspace (or that nothing is known to). */
function failureLine(workspace, blocked, stuck, seconds) {
  const holders = stuck.map((item) => holderWords(item)).join('; ');
  const cause = stuck.length > 0 ? `still holding it: ${holders}` : 'no process is known to hold it: none has its program, its command line or its current folder in the workspace, or is a descendant of one that does (a current folder that could not be read is not seen)';
  return `ci-holders: free failed: ${workspace} could not be freed within ${seconds} seconds; would not go: ${blockedWords(blocked)}; ${cause}`;
}

/** How many tries it took, in words. */
const triesWords = (attempt) => (attempt === 1 ? 'at the first try' : `after ${attempt} tries`);

/**
 * Frees `workspace` for a checkout: every process that holds it is ended with the tree it started, by exact pid, deepest first (and said, once per process), then what is in the folder is deleted (all but
 * `deps.keep`, this script, and each top-level entry said as it goes), and the list is read once more: the workspace is free only when nothing known holds it any more (a process whose current folder is the
 * workspace's root cannot be seen by looking at the files, and the step's own cmd.exe has that folder as its own, so the root cannot be renamed from here). A pass that fails ends the holders again and is tried again every
 * `FREE_PAUSE_MS`; the clock is the start, `FREE_RETRY_SECONDS` of it with at least one more try after a first one that failed, and `FREE_LIMIT_SECONDS` at most, so the stage's own bound is never what ends it.
 * Answers an exit code: 0 free, 1 not free, 3 the process list could not be read.
 */
export async function freeWorkspace({ workspace, deps, log }) {
  const where = { workspace, ownPid: deps.ownPid, baseline: undefined };
  const started = deps.now();
  const reported = new Set();
  const elapsed = () => Math.round((deps.now() - started) / 1000);
  for (let attempt = 1; ; attempt += 1) {
    const pass = await freePass({ workspace, where, deps, log, reported, elapsed }); // NOSONAR S9382: the retry loop is the point
    if (pass.listError !== undefined) {
      log(`ci-holders: free could not read the process list (${pass.listError}): it is not known what holds ${workspace}`);
      return 3;
    }
    if (pass.free) {
      const unread = pass.unread === '' ? '' : `; ${pass.unread}`;
      log(`${workspace} is free: nothing known holds it and what was in it is deleted (${triesWords(attempt)}, ${elapsed()} s${unread})`);
      return 0;
    }
    const seconds = elapsed();
    if (seconds >= FREE_LIMIT_SECONDS || (attempt > 1 && seconds >= FREE_RETRY_SECONDS)) {
      log(failureLine(workspace, pass.blocked, pass.stuck, seconds));
      return 1;
    }
    log(`${passWords(pass)}; the holders are ended again and it is tried again in ${FREE_PAUSE_MS / 1000} s`);
    await deps.sleep(FREE_PAUSE_MS); // NOSONAR S9382: the pause between two tries
  }
}

/** Why a pass did not free the workspace, in words: the files that would not go, or the processes that still hold it. */
const passWords = (pass) => (pass.blocked.length > 0 ? `could not delete ${blockedWords(pass.blocked)}` : `${pass.stuck.map((item) => item.name).join(', ')} still holds it`);

/**
 * One pass of `free`: read the list, end the holders (tree first; each said once, the first time it is seen), delete what is in the folder, and, when everything went, read the list once more and
 * look for what still holds the folder. Answers `{ listError }`, or `{ free, blocked, stuck, unread }` (`unread`: what could not be read of the processes' current folders, in words, for the line that claims it is free).
 */
async function freePass({ workspace, where, deps, log, reported, elapsed }) {
  let processes;
  try {
    processes = await deps.list(); // NOSONAR S9382: one pass after the other
  } catch (error) {
    return { listError: reasonOf(error) };
  }
  const holders = leftoversOf(processes, where);
  for (const item of holders.filter((one) => !reported.has(one.pid))) log(`HOLDER ${holderWords(item)}`);
  for (const item of holders) reported.add(item.pid);
  const stuck = await endHolders(holders, where, deps, log); // NOSONAR S9382: the same
  const blocked = await emptyExcept(workspace, deps.keep, deps, (target) => log(`deleted ${path.basename(target)} (${elapsed()} s since the start)`)); // NOSONAR S9382: the same
  if (blocked.length > 0) return { free: false, blocked, stuck };
  const last = await deps.list().catch(() => processes); // NOSONAR S9382: the same
  const remaining = leftoversOf(last, where);
  return { free: remaining.length === 0, blocked, stuck: remaining, unread: unreadWords(last) };
}

/** The environment the lane's step runs `free` in: refuse anywhere else, because it deletes the contents of a folder. Answers what is missing, or an empty list. */
export function guardProblems(env, cwd, platform) {
  const problems = [];
  if (platform !== 'win32') problems.push('this is not Windows');
  if (env.AIM_CI_GUARD !== 'lane') problems.push('AIM_CI_GUARD=lane is not set');
  if (!env.JENKINS_URL) problems.push('JENKINS_URL is not set');
  if (!env.WORKSPACE) problems.push('WORKSPACE is not set');
  else if (withoutTail(winKey(env.WORKSPACE)) !== withoutTail(winKey(cwd))) problems.push(`WORKSPACE (${env.WORKSPACE}) is not the folder this runs in (${cwd})`);
  return problems;
}

/** Runs one command with the real environment and answers the exit code. `deps` and `cwd` and `platform` are for tests. */
export async function runCommand(argv, env, { deps, cwd = process.cwd(), platform = process.platform, log = (line) => console.log(line) } = {}) {
  if (argv[0] !== 'free') {
    log('usage: ci-holders.mjs free');
    return 2;
  }
  const problems = guardProblems(env, cwd, platform);
  if (problems.length > 0) {
    log(`ci-holders: refused: free deletes the contents of the folder it runs in and runs only in the Windows lane's workspace; ${problems.join('; ')}; nothing was touched`);
    return 2;
  }
  return await freeWorkspace({ workspace: cwd, deps: deps ?? realFreeDeps(log), log });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCommand(process.argv.slice(2), process.env);
}
