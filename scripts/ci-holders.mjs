// scripts/ci-holders.mjs — what still runs from, or names, a Jenkins workspace on the Windows build agent: found by name and pid, ended by exact pid, and the workspace emptied.
// It uses nothing but Node's own modules, so the Jenkinsfile stashes this ONE file on the controller and the lane unstashes it before its checkout (the workspace may hold an older copy of the
// repository, or none), and scripts/ci-desktop.mjs (the lane's last clean-up) takes the same decision from here.
//
//   node scripts/ci-holders.mjs free     (the lane's agent, before its checkout) end every process that holds this workspace, then delete what is in it (all but this file), retrying for a few minutes,
//                                        and fail naming what still holds it. Refuses unless AIM_CI_GUARD=lane, JENKINS_URL is set and WORKSPACE is the folder it runs in: it deletes a folder's contents.
//
// What holds a workspace (build 45, 46): a packaging step cut off by a stage's end left its 7za, run from the packager's cache and not from the workspace, writing dist\desktop\*.zip; the next
// build's checkout then failed with "Unable to delete ... Tried 3 times". So a process counts when its PROGRAM is inside the workspace or when its COMMAND LINE names the workspace. The process
// that runs this, its ancestors (the build step's wrapper and the controller's monitor of this step) and anything that names the same `@tmp\durable-<id>` folder as an ancestor are never ended.
// Exit codes: 0 done; 1 the workspace could not be emptied (what holds it is named); 2 refused; 3 the process list could not be read.
// Everything that touches the system is injected (`deps`), so scripts/ci-holders.test.mjs drives it with fakes.
import { execFile } from 'node:child_process';
import console from 'node:console';
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export const POWERSHELL = path.win32.join(process.env.SystemRoot ?? String.raw`C:\Windows`, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const TASKKILL = path.win32.join(process.env.SystemRoot ?? String.raw`C:\Windows`, 'System32', 'taskkill.exe');
// PowerShell 5.1 writes to a pipe in the console's OEM code page (an `é` in a path comes back as U+FFFD, and the smoke's folder has one by design): it is told to write UTF-8
// without a byte order mark, and Node decodes UTF-8.
const LIST_SCRIPT =
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $all = @(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = $_.Name; path = $_.ExecutablePath; commandLine = $_.CommandLine } }); ConvertTo-Json -InputObject $all -Compress';

/** The real process list: `{ pid, ppid, name, path, commandLine }` of every process this user can see (`path` and `commandLine` null when Windows will not say; PowerShell by its own full path, no shell). `run` is the seam. */
export async function listWindowsProcesses(run = exec) {
  const { stdout } = await run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', LIST_SCRIPT], { windowsHide: true, timeout: 60_000, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' });
  const data = JSON.parse(stdout.replace(/^\uFEFF/, ''));
  return (Array.isArray(data) ? data : [data]).map((p) => ({ pid: p.pid, ppid: p.ppid, name: p.name, path: p.path ?? null, commandLine: p.commandLine ?? null }));
}

/** The real process killer: taskkill of that one pid, forced. `run` is the seam. */
export async function endWindowsProcess(pid, run = exec) {
  await run(TASKKILL, ['/F', '/PID', String(pid)], { windowsHide: true, timeout: 60_000 });
}

/** A path as Windows compares it: separators as backslashes, dots resolved, lower case. */
export const winKey = (file) => path.win32.normalize(file).toLowerCase();

/** A key without the separators at its end. */
export function withoutTail(key) {
  let end = key.length;
  while (end > 0 && key[end - 1] === '\\') end -= 1;
  return key.slice(0, end);
}

/** The pids of the process running the clean-up and of every ancestor of it (a loop of reused pids ends the walk). */
function ownLine(processes, ownPid) {
  const parent = new Map(processes.map((p) => [p.pid, p.ppid]));
  const line = new Set();
  for (let pid = ownPid; pid !== undefined && !line.has(pid); pid = parent.get(pid)) line.add(pid);
  return line;
}

/** Characters that go on a workspace's name to make another name (`aim_s19-desktop2`, `aim_s19-desktop-x`, `aim_s19-desktop.old`): not a mention of the workspace. */
const NAME_CHARACTER = /[\w.-]/;

/** Whether a text (a command line) names the folder `base` (a lower-case Windows path without a trailing separator): either slash, any case, and not as the start of a longer name. */
export function mentions(text, base) {
  const haystack = text.toLowerCase().replaceAll('/', '\\');
  for (let at = haystack.indexOf(base); at >= 0; at = haystack.indexOf(base, at + 1)) {
    const next = haystack[at + base.length];
    if (next === undefined || !NAME_CHARACTER.test(next)) return true;
  }
  return false;
}

/** The Jenkins step folders (`@tmp\durable-<id>`) that a command line names. */
const durableFoldersOf = (commandLine) => (commandLine ?? '').toLowerCase().replaceAll('/', '\\').match(/@tmp\\durable-[a-z0-9]+/g) ?? [];

/** Why a process counts as left over, or null. A process is left over when its program lies inside the workspace (the built app and the programs it brought), when its command line names the workspace (a packager's 7za run from its cache, writing the zip into the workspace), or when it is a crash dialog. */
function whyLeft(candidate, { prefix, base }, baseline) {
  if (typeof candidate.path === 'string' && winKey(candidate.path).startsWith(prefix)) return 'its program is inside this workspace';
  if (typeof candidate.commandLine === 'string' && mentions(candidate.commandLine, base)) return 'its command line names this workspace';
  // A crash dialog is ours only if it was not already open when the lane began (`baseline`: the pids the lane found then); without a baseline nothing can be told, so none is counted.
  if (candidate.name?.toLowerCase() === 'werfault.exe' && Array.isArray(baseline) && !baseline.includes(candidate.pid)) return 'a crash dialog (WerFault.exe) is open: a modal dialog left behind';
  return null;
}

/** How much of a command line a log line carries. */
const COMMAND_LINE_LIMIT = 240;

/**
 * The processes of `processes` (`{ pid, ppid, name, path, commandLine }`, `path` and `commandLine` null when Windows will not say) that a finished lane must not leave on the shared desktop, as
 * `{ pid, name, path, commandLine, why }`: its program lies in the workspace, or its command line names the workspace, or it is a crash dialog that was not open at the baseline. The process
 * running the clean-up, its ancestors, and any process naming the same `@tmp\durable-<id>` folder as an ancestor (the controller's monitor of the very step that runs this) are never included.
 */
export function leftoversOf(processes, { workspace, ownPid, baseline }) {
  const base = withoutTail(winKey(workspace));
  const where = { base, prefix: `${base}\\` };
  const own = ownLine(processes, ownPid);
  const ownFolders = new Set(processes.filter((p) => own.has(p.pid)).flatMap((p) => durableFoldersOf(p.commandLine)));
  const found = [];
  for (const p of processes) {
    if (own.has(p.pid) || durableFoldersOf(p.commandLine).some((folder) => ownFolders.has(folder))) continue;
    const why = whyLeft(p, where, baseline);
    if (why !== null) found.push({ pid: p.pid, name: p.name, path: p.path ?? '', commandLine: (p.commandLine ?? '').slice(0, COMMAND_LINE_LIMIT), why });
  }
  return found;
}

/** A holder as the log names it: program and pid, why, and the program's path (or the command line when the program's own path says nothing). */
export function holderWords(item) {
  const where = item.why === 'its command line names this workspace' ? `${item.path || 'no program path'}, command line: ${item.commandLine}` : item.path || 'no program path';
  return `${item.name} pid ${item.pid} (${item.why}): ${where}`;
}

/** How long `free` keeps trying after its first failure to empty the workspace, and the pause between two tries. */
export const FREE_RETRY_SECONDS = 240;
export const FREE_PAUSE_MS = 5000;

/** The code of an error, or its first line. */
const reasonOf = (error) => error?.code ?? String(error?.message ?? error).split(/\r?\n/)[0];

/**
 * Deletes everything under `dir` except the file `keep` (and the folders that lead to it). Answers what could not be deleted as `{ target, reason }`; it goes on past a failure.
 * `deps.entries(dir)` lists a folder, `deps.remove(target)` deletes a file or a folder with all that is in it.
 */
async function emptyExcept(dir, keep, deps) {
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
    } catch (error) {
      blocked.push({ target, reason: reasonOf(error) });
    }
  }
  return blocked;
}

/** The real deps of `free`. */
const realFreeDeps = () => ({
  list: () => listWindowsProcesses(),
  end: (pid) => endWindowsProcess(pid),
  now: () => Date.now(),
  sleep: (ms) => pause(ms),
  entries: (dir) => readdir(dir),
  remove: (target) => rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }),
  ownPid: process.pid,
  keep: process.argv[1] ?? '',
});

/** Ends what holds the workspace and tells how it went: one line per holder, `ended` or `could not be ended`. Answers the holders that are still there. */
async function endHolders(holders, where, deps, log) {
  for (const item of holders) log(`HOLDER ${holderWords(item)}`);
  const results = await Promise.allSettled(holders.map((item) => deps.end(item.pid)));
  const after = await deps.list().catch(() => undefined);
  const stillThere = after === undefined ? new Set(holders.map((item) => item.pid)) : new Set(leftoversOf(after, where).map((item) => item.pid));
  holders.forEach((item, index) => {
    const outcome = results[index];
    const reason = outcome.status === 'rejected' ? String(outcome.reason?.message ?? outcome.reason) : 'it is still running';
    log(stillThere.has(item.pid) ? `${item.name} pid ${item.pid} could not be ended: ${reason}` : `ended ${item.name} pid ${item.pid}`);
  });
  return holders.filter((item) => stillThere.has(item.pid));
}

/** What would not go, for a line of the log: the first five by name and reason, and how many more. */
function blockedWords(blocked) {
  const shown = blocked.slice(0, 5).map((item) => `${item.target} (${item.reason})`).join('; ');
  return blocked.length > 5 ? `${shown} and ${blocked.length - 5} more` : shown;
}

/** The last line of a `free` that gave up: the files that would not go, and what still holds the workspace (or that nothing can be seen to). */
function failureLine(workspace, blocked, stuck) {
  const holders = stuck.map((item) => holderWords(item)).join('; ');
  const cause = stuck.length > 0 ? `still holding it: ${holders}` : 'no process names the workspace by its program or its command line (a process whose only link is its current folder cannot be seen from here)';
  return `ci-holders: free failed: ${workspace} could not be emptied within ${FREE_RETRY_SECONDS} seconds of the first failure; would not go: ${blockedWords(blocked)}; ${cause}`;
}

/** How many tries it took, in words. */
const triesWords = (attempt) => (attempt === 1 ? 'at the first try' : `after ${attempt} tries`);

/**
 * Frees `workspace` for a checkout: every process that holds it is ended by exact pid (and said), then what is in the folder is deleted (all but `deps.keep`, this script). A delete that fails
 * ends the holders again and is tried once more every `FREE_PAUSE_MS`, for `FREE_RETRY_SECONDS` after the first failure; then it fails with the files that would not go and the processes that still hold the workspace.
 * Answers an exit code: 0 emptied, 1 not emptied, 3 the process list could not be read.
 */
export async function freeWorkspace({ workspace, deps, log }) {
  const where = { workspace, ownPid: deps.ownPid, baseline: undefined };
  let deadline;
  for (let attempt = 1; ; attempt += 1) {
    let processes;
    try {
      processes = await deps.list(); // NOSONAR S9382: the retry loop is the point
    } catch (error) {
      log(`ci-holders: free could not read the process list (${reasonOf(error)}): it is not known what holds ${workspace}`);
      return 3;
    }
    const stuck = await endHolders(leftoversOf(processes, where), where, deps, log); // NOSONAR S9382: the same
    const blocked = await emptyExcept(workspace, deps.keep, deps); // NOSONAR S9382: the same
    if (blocked.length === 0) {
      log(`${workspace} is free: nothing holds it and what was in it is deleted (${triesWords(attempt)})`);
      return 0;
    }
    deadline ??= deps.now() + FREE_RETRY_SECONDS * 1000;
    if (deps.now() >= deadline) {
      log(failureLine(workspace, blocked, stuck));
      return 1;
    }
    log(`could not delete ${blockedWords(blocked)}; the holders are ended again and it is tried again in ${FREE_PAUSE_MS / 1000} s`);
    await deps.sleep(FREE_PAUSE_MS); // NOSONAR S9382: the pause between two tries
  }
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
  return await freeWorkspace({ workspace: cwd, deps: deps ?? realFreeDeps(), log });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCommand(process.argv.slice(2), process.env);
}
