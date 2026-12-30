#!/usr/bin/env node
// The x64 AppImage on a real, signed-in Linux desktop: the check starts the file the way a person does and judges what a person sees there.
//
//   node scripts/desktop-check-linux.mjs --appimage <file> [--expect-sandbox=off|on] [--keep-going] [--trace]
//   node scripts/desktop-check-linux.mjs --clean-up
//
// It runs INSIDE the desktop session (DISPLAY, the session bus and XDG_RUNTIME_DIR are the session's), as the user the session belongs to, and touches nothing of that user's own: the app
// gets its own HOME (Chromium makes ~/.pki there), XDG_DATA_HOME, XDG_CONFIG_HOME, XDG_STATE_HOME and XDG_CACHE_HOME below one check folder of the workspace, and the user's real menu entry and autostart entry are read before
// and after and must be as they were. The AppImage is copied into `<workspace>/Téléchargements/AIM apps/` (a folder with a space and a letter outside ASCII, as a download folder is) and
// started from there on FUSE, never with the runtime's extract-and-run switch. The steps run in this order, each under its own bound, each printing one line that says what it saw; the
// first failure ends the run (`--keep-going` goes on after a failed step 2 to 16, to see the rest, and is for finding what is wrong, never for the lane; a failed step 1 always ends the run), and the clean-up runs last:
//
//   1  Preconditions: the session is there (DISPLAY, the bus), the tray watcher and the notification service own their names, `ldconfig` knows no libfuse.so.2, `fusermount3` is there, no process
//      of an earlier run is left (named, none ended), the check folder is made fresh (the record can then be written), and every library the app's own programs need is on the system (listed
//      all at once, from a mount of the file the runtime makes for it).
//   2  Copy and prepare: the two copies (the second in another folder with a space), desktop.json (free loopback ports, start at sign-in on, the window kept hidden at sign-in, no raise
//      on a card) and an autostart entry for another path, as a user who moved the file has.
//   3  Watch the bus: dbus-monitor on the notification service's Notify calls and their answers, started before anything can notify.
//   4  First start, hidden: `<copy> --hidden`; the page is served signed in (the shell's own file), a tray host answered, the window exists and is not viewable.
//   5  FUSE: the shell runs from a FUSE mount, APPIMAGE names the first copy, nothing asks for extract-and-run.
//   6  Sandbox: on or off as expected (off by default: this desktop refuses the user namespace), and said so.
//   7  Tray: the watcher's RegisteredStatusNotifierItems holds an item whose bus name's process is the shell.
//   8  Entries: the menu entry and the autostart entry equal the exact text for the copied path; desktop.json still says start at sign-in; the user's real entries are untouched.
//   9  Notification: a card appears under the fake devices; the monitor shows a Notify call naming it and the service's answer.
//   10 Second launch: from the second copy, with no flag: it exits 0, is counted as a second instance, starts no second server, leaves no mount of its own, and the FIRST window is now
//      viewable, owned by the shell, with the class the menu entry names.
//   11 Quit: `<copy> --quit` exits 0; no process of the run, no window of those processes and no FUSE mount of the run is left.
//
// Then the AppImage updates itself, five more steps (the updater is off while the smoke variable is set, so this round starts the first copy without it). The release it updates to is the same file under the next patch version's
// name, a hard link beside the run's other files, served from a loopback feed (scripts/update-feed.mjs) as the update file of the file's architecture; the app is started with the feed and the test switch that restarts it:
//   12 Update: ready: the AppImage says in its shell log that the next version is ready (it checked, downloaded and verified it), and electron-updater's own line says it downloaded only the changed parts
//      (`Full: <size>, To download: <size> (<n>%)`); a line that it could not download that way and fell back to the whole file fails the step, quoted.
//      What is alive in the last look before that line is the old AIM (the app acts in the turn that writes it, so the new AIM may be there at the next look).
//   13 Update: installed: it says it is installing; the old file is gone, the file under the next version's name is in the same folder and executable, and the log says the AppImage is now that file.
//   14 Update: restarted: the old AIM and its mount are gone (an old FUSE server that outlives the old AIM is named with the processes that hold the read end of its keepalive pipe); exactly one AIM shell and one server run from the new file's mount (the mount is the run's by what runs
//      from it: a process under it whose environment names a copy of the run as APPIMAGE and the mount as APPDIR); the page answers within a minute of the old AIM's end; the new AIM's log says the old one is gone (`the old AIM is gone after <ms> ms; starting`, whether it waited or not) and never that it started anyway.
//   15 Update: entries: the menu entry and the autostart entry now name the new file, exactly; desktop.json still says start at sign-in; the user's own entries are as they were.
//   16 Update: quit: `<new file> --quit` exits 0 and nothing of the run is left, the new file's own processes, windows and mount included; the app's own log shows an orderly stop from that quit.
// The bytes are the same build's, so the AIM that comes back still reports the build's own version. Each of the two logs is judged only from where it ended when the round (or the quit) began: the run's earlier lines prove nothing.
//
// The run's processes are every process the check started and their descendants, every process whose program lies under one of the run's FUSE mounts, and the FUSE servers whose program
// is one of the run's copies. A mount is the run's when what runs from it was started from one of them (the AIM an update starts is nobody's child by then, so its environment says it). Each is recorded with its start time (so a pid the system reuses is never taken) in the run's RECORD, `$XDG_RUNTIME_DIR/aim-desktop-check/run-state.json`: the
// session's own folder (made private, mode 0700), which lives exactly as long as the session whose processes it names, so no build's workspace delete and no other branch's workspace hides it.
// Only a run whose first step got past the earlier leftovers writes it, so a start that fails never overwrites an earlier run's record. `--clean-up` reads the record there, whatever the workspace
// is: it ends exactly the recorded processes that still run (TERM, then KILL), names them, checks that no window of theirs is left, removes the record (and its folder when empty) once nothing
// of it is alive, and exits 1 when it had to end anything. Without XDG_RUNTIME_DIR it cannot know what is left, says so on one line and exits 1; a record it cannot parse is named, left in
// place for a person to read, and exits 1. The check runs the same clean-up of its own record when it ends. At its start it fails, naming them, on the processes an earlier run recorded that
// still run (the same pid and start time) and on an AIM running from a FUSE mount of an AppImage under this workspace that no record names, and ends none: the stage's own `--clean-up` does.
// After a crash the next build therefore fails its first step naming the leftovers, its clean-up ends them from the record, and the build after that starts clean.
//
// When the run ends it also removes its own folders of the workspace, so the next build does not find them: `Téléchargements` (the copies of the file) always, once nothing of the run is alive,
// and the check folder (`desktop-check`) after a run that passed whole; a failed run keeps the check folder for a person to read. A folder that cannot be removed is said on one line and does not change the verdict.
//
// The orchestration (`runCheck`, `cleanUp`) takes everything that touches the machine as one `world`; scripts/desktop-check-linux.test.mjs drives it on a fake one, and the parsers and
// judges are pure. `main` wires the real world and runs only when this file is the entry point.
import { Buffer } from 'node:buffer';
import { execFile, spawn } from 'node:child_process';
import console from 'node:console';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, openSync } from 'node:fs';
import { chmod, copyFile, link, mkdir, readFile, readdir, readlink, rename, rm, rmdir, stat as statOfFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { ENTRY_NAME as APP_ID } from '../apps/desktop/src/autostart.ts';
import { configHome, dataHome, desktopEntryText, readDesktopEntry } from '../apps/desktop/src/desktop-file.ts';
import { appImageFileName, updateFileName } from './appimage-names.mjs';
import { ackedLaunchProblems, appImageProblems, loadedAppProblems, logProblems, QUIT_LOG, sandboxRunProblems, splitSmokeOutput, trayProblems } from './app-checks.mjs';
import { decodeXString, isViewable, parseEnviron, parseWindowIds, parseWindowProperties } from './app-inspect.mjs';
import { parseProcStat, withoutDeletedMark } from './preflight-native.mjs';
import { nextPatch, serveUpdateFeed } from './update-feed.mjs';

const { AbortSignal, fetch } = globalThis;

const ROOT = path.join(import.meta.dirname, '..');

/** The one loopback address the check listens on and reads. */
const LOOPBACK = '127.0.0.1'; // NOSONAR S1313: loopback only, the one address of this check

/** The command line of the check. */
export const USAGE = 'usage: node scripts/desktop-check-linux.mjs --appimage <file> [--expect-sandbox=off|on] [--keep-going] [--trace]\n       node scripts/desktop-check-linux.mjs --clean-up\n--keep-going goes on after a failed step 2 to 16, but a failed step 1 always ends the run';

/** The name the check puts in its lines. */
const NAME = 'desktop-check';

/** The folders of the check, under the workspace: the copies of the file where a person's downloads are, and one folder for everything else the run makes. */
export const DOWNLOADS = 'Téléchargements';
export const FIRST_FOLDER = 'AIM apps';
export const SECOND_FOLDER = 'Autre copie';
export const CHECK_FOLDER = 'desktop-check';

/** The folder of the run's record, below the session's runtime folder. */
export const RECORD_FOLDER = 'aim-desktop-check';

/** Where the run's record is kept: below the session's runtime folder (`$XDG_RUNTIME_DIR`), or undefined when the session names none (an absolute folder only). */
export function recordPlaceOf(env) {
  const runtime = env.XDG_RUNTIME_DIR;
  if (runtime === undefined || !path.posix.isAbsolute(runtime)) return undefined;
  const folder = path.posix.join(runtime, RECORD_FOLDER);
  return { folder, file: path.posix.join(folder, 'run-state.json') };
}

/**
 * The bounds of the steps, in milliseconds. Their sum is the check's worst case (`CHECK_MINUTES`), which the lane's stage bound is made from. The first eleven are the bounds of the first round. The five of the update
 * were set from what two platform builds measured, each time from the line of the step before to the step's own line: ready 12.3 s and 10.1 s, installed 4.2 s and 6.6 s, restarted 3.4 s (the first build's step
 * failed on a leftover server, fixed since), entries under a millisecond, quit 3.4 s. In both builds the download moved no bytes: the feed's file is the same AppImage under the next version, so every block matched.
 * Each bound is the largest measured time plus a third, rounded up to the next ten seconds, and then lifted by three rules: none is below thirty seconds (the smallest bound of the first round, `tray` and `entries`);
 * none is below the waits inside the step and room for its reads; and a step that starts AIM has at least the minute a later start has to serve its page (`RESTART_PAGE_MS`). So:
 * `updateReady` is that minute and ten seconds for the updater's check and its download; `updateInstalled` is the floor (the old AIM's orderly stop and the move of the new file took under seven seconds);
 * `updateRestarted` is the wait for the old AIM's end (`OLD_END_MS`), the minute for the page and ten seconds for the reads; `updateEntries` is the floor and the first round's own bound for the same wait;
 * `updateQuit` is the first quit's (`--quit` waits up to ninety seconds for the AIM to stop, and the run's processes then have twenty to be gone, with ten for the reads). The bounds hold what a healthy AIM does on the
 * test desktop: they do not cover the most the product tolerates (a start up to 180 s, a stop up to 43 s).
 */
export const BOUNDS_MS = {
  preconditions: 90_000,
  copy: 60_000,
  watch: 10_000,
  firstStart: 180_000,
  fuse: 15_000,
  sandbox: 15_000,
  tray: 30_000,
  entries: 30_000,
  notification: 90_000,
  secondLaunch: 90_000,
  quit: 120_000,
  updateReady: 70_000,
  updateInstalled: 30_000,
  updateRestarted: 100_000,
  updateEntries: 30_000,
  updateQuit: 120_000,
};

/** The whole check's worst case in milliseconds: every step to its bound. */
export const CHECK_WORST_MS = Object.values(BOUNDS_MS).reduce((sum, ms) => sum + ms, 0);

/** The stage's bound for the check, in minutes: its worst case and a minute, up to a whole minute (the lane's stage in the Jenkinsfile takes it from here; the test pins both). */
export const CHECK_MINUTES = Math.ceil((CHECK_WORST_MS + 60_000) / 60_000);

/** How long the AIM that an update brings back has to serve its page, from the moment the old one is seen gone. */
export const RESTART_PAGE_MS = 60_000;

/** How long the old AIM has to be gone once the new file is in place: the new AIM itself waits for it this long (apps/desktop/src/entry.ts), and starts anyway after that. */
export const OLD_END_MS = 30_000;

/** The plan: the steps in the order they run, each with its bound. */
export const STEPS = [
  { id: 'preconditions', title: 'Preconditions', boundMs: BOUNDS_MS.preconditions },
  { id: 'copy', title: 'Copy and prepare', boundMs: BOUNDS_MS.copy },
  { id: 'watch', title: 'Watch the bus', boundMs: BOUNDS_MS.watch },
  { id: 'first-start', title: 'First start, hidden', boundMs: BOUNDS_MS.firstStart },
  { id: 'fuse', title: 'FUSE', boundMs: BOUNDS_MS.fuse },
  { id: 'sandbox', title: 'Sandbox', boundMs: BOUNDS_MS.sandbox },
  { id: 'tray', title: 'Tray', boundMs: BOUNDS_MS.tray },
  { id: 'entries', title: 'Entries', boundMs: BOUNDS_MS.entries },
  { id: 'notification', title: 'Notification', boundMs: BOUNDS_MS.notification },
  { id: 'second-launch', title: 'Second launch', boundMs: BOUNDS_MS.secondLaunch },
  { id: 'quit', title: 'Quit', boundMs: BOUNDS_MS.quit },
  { id: 'update-ready', title: 'Update: ready', boundMs: BOUNDS_MS.updateReady },
  { id: 'update-installed', title: 'Update: installed', boundMs: BOUNDS_MS.updateInstalled },
  { id: 'update-restarted', title: 'Update: restarted', boundMs: BOUNDS_MS.updateRestarted },
  { id: 'update-entries', title: 'Update: entries', boundMs: BOUNDS_MS.updateEntries },
  { id: 'update-quit', title: 'Update: quit', boundMs: BOUNDS_MS.updateQuit },
];

/** The names the session must own on its bus. */
export const WATCHER_NAME = 'org.kde.StatusNotifierWatcher';
export const NOTIFICATIONS_NAME = 'org.freedesktop.Notifications';

/** The library a stock desktop must NOT have (the file is for the static runtime, which needs FUSE 3 only) and the one Electron opens at run time. */
const FUSE2_LIBRARY = 'libfuse.so.2';
const NOTIFY_LIBRARY = 'libnotify.so.4';

/** The smallest width and height of the app's main window: Chromium's own helper windows are 10 by 10 or smaller. */
const MAIN_WINDOW_MIN = 100;

/** How long a process that was asked to end has before it is killed, and after the kill before it is called stuck. */
const TERM_WAIT_MS = 10_000;
const KILL_WAIT_MS = 5000;
/** How long the run's processes have to be gone after `--quit` has returned. */
const GONE_MS = 20_000;
/** How long one program of the system (a bus call, an X query, ldd) may take. */
const TOOL_MS = 15_000;
/** How long the runtime has to print a mount point for `--appimage-mount`. */
const MOUNT_PRINT_MS = 30_000;

/** The folders programs of the system live in (an absolute path is run, never a bare name). */
const SYSTEM_DIRS = ['/usr/bin', '/usr/local/bin', '/bin', '/usr/sbin', '/sbin'];

// ── What the system's programs print ──────────────────────────────────────────────────────────────────────────────────────────────

/** The lines of a text with the white space around each cut off. */
const trimmedLines = (text) => text.split('\n').map((line) => line.trim());

/** The `boolean true|false` of a `dbus-send --print-reply` answer (NameHasOwner); undefined when there is none. */
export function parseBooleanReply(text) {
  const line = trimmedLines(text).find((one) => one === 'boolean true' || one === 'boolean false');
  return line === undefined ? undefined : line === 'boolean true';
}

/** The `uint32 N` of a `dbus-send --print-reply` answer (GetConnectionUnixProcessID); undefined when there is none. */
export function parseUint32Reply(text) {
  const line = trimmedLines(text).find((one) => one.startsWith('uint32 ') && /^\d+$/.test(one.slice('uint32 '.length)));
  return line === undefined ? undefined : Number(line.slice('uint32 '.length));
}

/** Every `string "..."` of a `dbus-send --print-reply` answer, in order (an array of strings, as `Properties.Get` of RegisteredStatusNotifierItems answers). */
export function parseStringArrayReply(text) {
  return trimmedLines(text)
    .filter((line) => line.startsWith('string "') && line.endsWith('"') && line.length > 'string ""'.length)
    .map((line) => line.slice('string "'.length, -1));
}

/** The bus name an item of the watcher's list stands for: the part before the first `/` (`:1.18/StatusNotifierItem`, `org.kde.StatusNotifierItem-4242-1/StatusNotifierItem`, or a bare name); undefined for an entry that is only a path. */
export function itemBusName(item) {
  const name = item.split('/')[0];
  return name === '' ? undefined : name;
}

/** The library names `ldconfig -p` lists (`\tlibfuse.so.2 (libc6,x86-64) => /lib/x86_64-linux-gnu/libfuse.so.2`). */
export function parseLdconfig(text) {
  return trimmedLines(text).flatMap((line) => {
    const space = line.indexOf(' (');
    return space > 0 && line.includes(' => ') ? [line.slice(0, space)] : [];
  });
}

/** The libraries `ldd` could not find (`\tlibnotify.so.4 => not found`). */
export function parseLddMissing(text) {
  return trimmedLines(text).flatMap((line) => (line.endsWith(' => not found') ? [line.slice(0, line.indexOf(' '))] : []));
}

/** A mount point as `/proc/self/mountinfo` writes it: a space, a tab, a newline and a backslash are octal escapes. */
const unescapeMount = (text) => text.replaceAll(/\\([0-7]{3})/g, (_all, octal) => String.fromCodePoint(Number.parseInt(octal, 8)));

/** The mounts of `/proc/self/mountinfo` as `{ mountPoint, fstype, source }`; a line that has no ` - ` separator is skipped. */
export function parseMountinfo(text) {
  return text.split('\n').flatMap((line) => {
    const fields = line.split(' ');
    const dash = fields.indexOf('-', 6);
    if (fields.length < 10 || dash === -1 || fields.length < dash + 3) return [];
    return [{ mountPoint: unescapeMount(fields[4]), fstype: fields[dash + 1], source: unescapeMount(fields[dash + 2]) }];
  });
}

/** The mounts a run made: FUSE mounts of an AppImage that are not among the mount points `before` the run. */
export function appImageMounts(mounts, before) {
  return mounts.filter((m) => m.fstype.startsWith('fuse') && `${m.fstype} ${m.source}`.includes('AppImage') && !before.has(m.mountPoint));
}

/** Whether the process `p` has an ancestor (by the parent pids of `list`) whose program is one of `copies`. */
function hasServerOf(p, list, copies) {
  const seen = new Set();
  for (let parent = list.find((one) => one.pid === p.ppid); parent !== undefined && !seen.has(parent.pid); parent = list.find((one) => one.pid === parent.ppid)) {
    if (parent.exe !== undefined && copies.includes(parent.exe)) return true;
    seen.add(parent.pid);
  }
  return false;
}

/**
 * What the runtime of an AppImage sets in the environment of the app it starts, from a process's `environ` text: the file it was started from (`APPIMAGE`) and the folder it mounted itself at (`APPDIR`, with
 * no trailing slash); each undefined when the text has none (the text of a process whose environment block was overwritten has none, and neither has a text that could not be read).
 */
export function appVariablesOf(text) {
  const variables = parseEnviron(text ?? '');
  const value = (name) => variables.find(([key]) => key === name)?.[1];
  const appDir = value('APPDIR');
  return { appImage: value('APPIMAGE'), appDir: appDir === undefined ? undefined : withoutTrailingSlashes(appDir) };
}

/** How many descriptor reads of one process, and how many processes' descriptors, are in flight at once when a holder is looked for. */
const DESCRIPTOR_READS_AT_ONCE = 8;
const PROCESS_READS_AT_ONCE = 8;

/** `fn` over `items`, at most `limit` at a time, the answers in the order of the items. */
async function mapLimited(items, limit, fn) {
  const answers = new Array(items.length);
  let next = 0;
  const work = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      answers[index] = await fn(items[index]); // NOSONAR S9382: this worker's next look, after its last
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, work));
  return answers;
}

/** A folder's name without the slashes at its end (the root stays). */
function withoutTrailingSlashes(folder) {
  let end = folder.length;
  while (end > 1 && folder[end - 1] === '/') end -= 1;
  return folder.slice(0, end);
}

/** Whether a program lies under a folder. */
const isUnder = (exe, folder) => exe !== undefined && exe.startsWith(folder.endsWith('/') ? folder : `${folder}/`);

/**
 * The mount points of the mounts the run made: the new AppImage mounts (`before` are the ones there when the run began) that are the run's by what runs from them, never by a file name: a process the run
 * started (`roots` are `{ pid, started }`, `list` is a scan) runs from it, or a process that runs from it has a FUSE server of a copy among its ancestors, or a process that runs from it was started from one of
 * the run's `copies` (`environs` maps a pid to what its environment says, `{ appImage, appDir }`, as `appVariablesOf` reads it: the runtime sets both before it starts the app, so `APPIMAGE` is the file and
 * `APPDIR` is the mount point; this is the one that holds for an AIM another AIM of the run started and that has since lost its parent, as the app an update starts has), or a runtime the check
 * started `printed` it. The mount's source is the file's bare name (`AIM-1.20.5-linux-x86_64.AppImage`, not a path), the same for the same-named file of another folder, so it decides nothing: another
 * program's AppImage, mounted while the run goes, is none of the above.
 */
export function ownMountPoints({ mounts, before, list, roots, printed, copies = [], environs = new Map() }) {
  const started = runProcessesOf({ list, roots, mounts: [], copies: [] });
  const startedFromACopy = (p, point) => {
    const variables = environs.get(p.pid);
    return variables?.appImage !== undefined && copies.includes(variables.appImage) && variables.appDir === point;
  };
  const runsFrom = (point) =>
    started.some((p) => isUnder(p.exe, point)) ||
    list.some((p) => p.state !== 'Z' && isUnder(p.exe, point) && (hasServerOf(p, list, copies) || startedFromACopy(p, withoutTrailingSlashes(point))));
  return appImageMounts(mounts, before)
    .filter((m) => printed.includes(m.mountPoint) || runsFrom(m.mountPoint))
    .map((m) => m.mountPoint);
}

/** The mount a program lies under (the longest mount point that is a parent of it), or undefined. */
export function mountOf(file, mounts) {
  const parents = mounts.filter((m) => m.mountPoint === '/' || file === m.mountPoint || file.startsWith(m.mountPoint.endsWith('/') ? m.mountPoint : `${m.mountPoint}/`));
  return parents.reduce((best, m) => (best === undefined || m.mountPoint.length > best.mountPoint.length ? m : best), undefined);
}

/** The class strings `xprop` prints for WM_CLASS (`WM_CLASS(STRING) = "aim", "Aim"`): both, instance first; empty when the window has none. */
export function parseWmClass(text) {
  const line = text.split('\n').find((one) => one.startsWith('WM_CLASS('));
  if (line === undefined || !line.includes(' = ')) return [];
  return [...line.slice(line.indexOf(' = ') + 3).matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((found) => decodeXString(found[1]));
}

/** What `xprop -id <id> _NET_WM_PID _NET_WM_NAME WM_NAME WM_CLASS` printed: `{ pid, title, classes }`, both class strings kept. */
export function parseXprop(text) {
  const { pid, title } = parseWindowProperties(text);
  return { pid, title, classes: parseWmClass(text) };
}

/** What `xwininfo -id <id>` printed: `{ width, height, viewable }` (viewable: it and all its parents are mapped); numbers undefined when absent. */
export function parseXwininfo(text) {
  const number = (name) => {
    const found = new RegExp(String.raw`^\s*${name}:\s+(\d+)\s*$`, 'm').exec(text);
    return found === null ? undefined : Number(found[1]);
  };
  return { width: number('Width'), height: number('Height'), viewable: isViewable(text) };
}

/** The attributes of the first line of a message of `dbus-monitor` (`method call time=1.2 sender=:1.18 -> destination=org.freedesktop.Notifications serial=12 path=...; member=Notify`). */
function monitorAttributes(line) {
  const get = (name) => new RegExp(String.raw`\b${name}=(\S+?)(?:;|\s|$)`).exec(line)?.[1];
  const number = (name) => {
    const value = get(name);
    return value === undefined ? undefined : Number(value);
  };
  return { sender: get('sender'), destination: get('destination'), serial: number('serial'), replySerial: number('reply_serial'), member: get('member'), errorName: get('error_name') };
}

/**
 * The messages of what `dbus-monitor` printed: `[{ kind: 'call' | 'return' | 'error' | 'signal', sender, destination, serial, replySerial, member, errorName, strings }]`. `strings` are the
 * `string "..."` lines of the message body in order (for a Notify call: the application name, the icon, the summary, the body, then the strings of the actions and hints).
 */
export function parseMonitor(text) {
  const kinds = { 'method call': 'call', 'method return': 'return', error: 'error', signal: 'signal' };
  const messages = [];
  let current;
  for (const line of text.split('\n')) {
    const head = /^(method call|method return|error|signal) /.exec(line);
    if (head !== null) {
      current = { kind: kinds[head[1]], ...monitorAttributes(line), strings: [] };
      messages.push(current);
      continue;
    }
    const string = /^\s+string "(.*)"\s*$/.exec(line);
    if (string !== null && current !== undefined) current.strings.push(string[1]);
  }
  return messages;
}

// ── The judges: what the steps require of what they saw ───────────────────────────────────────────────────────────────────────

/** The class of a failure of a step: the sentences that say what was expected and what was seen. */
export class StepFailure extends Error {
  constructor(problems) {
    super(problems.join('; '));
    this.name = 'StepFailure';
    this.problems = problems;
  }
}

/** Adds `what: expected X, observed Y` to `problems` unless `ok`. */
function need(problems, ok, what, expected, observed) {
  if (!ok) problems.push(`${what}: expected ${expected}, observed ${observed}`);
}

const json = (value) => JSON.stringify(value);

/** What the session has to have before anything starts: the display, the bus, the runtime folder, the two bus names, no libfuse.so.2, fusermount3. */
export function sessionProblems({ env, watcherOwned, notificationsOwned, libraries, fusermount3 }) {
  const problems = [];
  for (const name of ['DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR']) need(problems, (env[name] ?? '') !== '', `${name} in the check's environment`, "the signed-in session's value", 'none (the check must run inside the desktop session)');
  if ((env.XDG_RUNTIME_DIR ?? '') !== '') need(problems, path.posix.isAbsolute(env.XDG_RUNTIME_DIR), "XDG_RUNTIME_DIR in the check's environment", 'an absolute folder', json(env.XDG_RUNTIME_DIR));
  need(problems, watcherOwned === true, `${WATCHER_NAME} on the session bus`, 'an owner (the panel\'s tray)', watcherOwned === undefined ? 'no answer' : 'no owner');
  need(problems, notificationsOwned === true, `${NOTIFICATIONS_NAME} on the session bus`, 'an owner (the notification service)', notificationsOwned === undefined ? 'no answer' : 'no owner');
  need(problems, !libraries.includes(FUSE2_LIBRARY), `ldconfig -p`, `no ${FUSE2_LIBRARY} (a stock desktop has FUSE 3 only, and the AppImage must start on it)`, `${FUSE2_LIBRARY} is listed`);
  need(problems, fusermount3 !== undefined, 'fusermount3', `in ${SYSTEM_DIRS.join(', ')}`, 'not found');
  return problems;
}

/** The one sentence for the libraries the app's programs need and the system lacks: all of them at once, so a desktop that lacks several is fixed in one go. */
export function librariesProblems({ missing, libraries }) {
  const all = [...new Set([...missing, ...(libraries.includes(NOTIFY_LIBRARY) ? [] : [NOTIFY_LIBRARY])])].sort((a, b) => a.localeCompare(b));
  if (all.length === 0) return [];
  return [`the app needs ${all.join(', ')} and this desktop has not: a stock Ubuntu 24.04 desktop has them (install the packages that carry them)`];
}

/** The first line where `observed` differs from `expected`, and every other, as sentences (`line 9: expected "..." observed "..."`); empty when they are the same text. */
export function textDifferences(expected, observed) {
  const want = expected.split('\n');
  const got = observed.split('\n');
  const found = [];
  for (let i = 0; i < Math.max(want.length, got.length); i += 1) {
    if (want[i] !== got[i]) found.push(`line ${i + 1}: expected ${json(want[i] ?? 'no line')}, observed ${json(got[i] ?? 'no line')}`);
  }
  return found;
}

/** The problems of one entry file: it is there and its text is exactly `expected`. */
export function entryTextProblems({ what, file, expected, observed }) {
  if (observed === undefined) return [`${what} ${file}: expected the entry for the copied file, observed no file`];
  const differences = textDifferences(expected, observed);
  return differences.length === 0 ? [] : [`${what} ${file}: expected the exact text for the copied file, observed ${differences.join(', ')}`];
}

/** The problems of the user's own entries: each is as it was before the run (absent stays absent, present stays byte-equal). `before` and `after` are `[{ file, text }]`, text undefined when absent. */
export function realEntryProblems(before, after) {
  return before.flatMap((one, i) => {
    const now = after[i];
    if (one.text === now.text) return [];
    const was = one.text === undefined ? 'absent' : 'present';
    const is = now.text === undefined ? 'absent' : 'changed';
    return [`the user's own ${one.file}: expected it as it was before the run (${was}), observed ${is}`];
  });
}

/** The problems of what a Notify call of the run left in the monitor: a call whose summary or body names `card`, and the service's own return to it. */
export function notificationProblems({ messages, card }) {
  const notifies = messages.filter((m) => m.kind === 'call' && m.member === 'Notify');
  const named = notifies.find((m) => (m.strings[2] ?? '').includes(card) || (m.strings[3] ?? '').includes(card));
  if (named === undefined) {
    const said = notifies.length === 0 ? 'no Notify call at all' : `${notifies.length} Notify call(s) with the summaries ${json(notifies.map((m) => m.strings[2]))}`;
    return [`a notification for the card ${card}: expected a Notify call to ${NOTIFICATIONS_NAME} naming it, observed ${said}`];
  }
  const answers = messages.filter((m) => (m.kind === 'return' || m.kind === 'error') && m.replySerial === named.serial && m.destination === named.sender);
  const returned = answers.find((m) => m.kind === 'return');
  if (returned !== undefined) return [];
  const refused = answers.find((m) => m.kind === 'error');
  const observed = refused === undefined ? 'no answer' : `the error ${refused.errorName ?? 'without a name'}`;
  return [`the service's answer to the Notify call for ${card} (serial ${named.serial}): expected a method return, observed ${observed}`];
}

/** The app's main windows among `windows` (`[{ pid, width, height, viewable, classes, title }]`): the shell's own, large ones; Chromium's helper windows are tiny. */
export const mainWindowsOf = (windows, pid) => windows.filter((w) => w.pid === pid && (w.width ?? 0) >= MAIN_WINDOW_MIN && (w.height ?? 0) >= MAIN_WINDOW_MIN);

/** The problems of the window of a hidden start: it exists and is not viewable. */
export function hiddenWindowProblems({ windows, pid }) {
  const main = mainWindowsOf(windows, pid);
  if (main.length === 0) return [`the window of the shell (pid ${pid}): expected one to exist (a hidden start makes the window and does not show it), observed none of at least ${MAIN_WINDOW_MIN} by ${MAIN_WINDOW_MIN} among ${windows.length} windows`];
  const shown = main.filter((w) => w.viewable);
  return shown.length === 0 ? [] : [`the window of the shell (pid ${pid}): expected it not viewable (a hidden start), observed ${shown.length} viewable`];
}

/** The problems of the window after the second launch: viewable, the shell's own, both strings of its class the app id, and the same as the menu entry's `StartupWMClass`. */
export function revealedWindowProblems({ windows, pid, entryClass }) {
  const main = mainWindowsOf(windows, pid);
  const shown = main.find((w) => w.viewable);
  if (shown === undefined) return [`the first window after the second launch: expected one viewable with _NET_WM_PID ${pid}, observed ${main.length === 0 ? 'no window of that process' : 'the window not viewable'}`];
  const problems = [];
  need(problems, shown.classes.length === 2 && shown.classes.every((c) => c === APP_ID), `WM_CLASS of the window (pid ${pid})`, `both strings "${APP_ID}"`, json(shown.classes));
  need(problems, entryClass === shown.classes[1] && entryClass !== undefined, "the menu entry's StartupWMClass", `the window's class "${shown.classes[1]}"`, json(entryClass ?? 'no key'));
  return problems;
}

/** The problems of the processes under the first copy's mount that run the app's own Node (the supervisor, the worker and the web) after the second launch: the same ones as before. */
export function serversUnchangedProblems({ before, after }) {
  const ids = (list) => list.map((p) => `${p.pid}:${p.started}`).sort((a, b) => a.localeCompare(b));
  const same = json(ids(before)) === json(ids(after));
  return same ? [] : [`the servers of the app (the Node programs of its folder): expected the same ${before.length} after the second launch, observed ${after.length}: pids ${json(after.map((p) => p.pid))} against ${json(before.map((p) => p.pid))}`];
}

// ── The run's processes ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A process as the check keeps it: pid and start time (field 22 of `/proc/<pid>/stat`: a pid the system reuses has another one). */
export const processKey = (p) => `${p.pid}:${p.started}`;

/** Whether `p` of `list` is the same process as the record `rec` and still runs (a zombie is gone). */
export const isAlive = (list, rec) => list.some((p) => p.pid === rec.pid && p.started === rec.started && p.state !== 'Z');

/**
 * The processes of `list` (`[{ pid, ppid, started, name, state, exe }]`) that belong to the run: the descendants of `roots` (`[{ pid, started }]`, the processes the check started),
 * every process whose program lies under one of the run's FUSE `mounts` (mount points), and every process whose program is one of the two `copies` (the FUSE servers). Zombies are not processes.
 */
export function runProcessesOf({ list, roots, mounts, copies }) {
  const live = list.filter((p) => p.state !== 'Z');
  const inRun = new Map();
  const queue = live.filter((p) => roots.some((r) => r.pid === p.pid && r.started === p.started));
  for (const p of queue) inRun.set(p.pid, p);
  while (queue.length > 0) {
    const parent = queue.shift();
    for (const child of live.filter((p) => p.ppid === parent.pid && !inRun.has(p.pid))) {
      inRun.set(child.pid, child);
      queue.push(child);
    }
  }
  const prefixes = mounts.map((m) => (m.endsWith('/') ? m : `${m}/`));
  for (const p of live) {
    if (p.exe !== undefined && (copies.includes(p.exe) || prefixes.some((prefix) => p.exe.startsWith(prefix)))) inRun.set(p.pid, p);
  }
  return [...inRun.values()];
}

/**
 * The processes of an earlier run: an AIM running from a FUSE mount of an AppImage under this `workspace`, and the FUSE servers whose program is a file under it. `mounts` are the
 * FUSE mounts of an AppImage on the system, `environs` maps the pid of a candidate to its APPIMAGE (undefined when unreadable). Pure: it names, it ends nothing.
 */
export function earlierRunProcesses({ list, mounts, workspace, appImageOf }) {
  const under = (file, folder) => file.startsWith(folder.endsWith('/') ? folder : `${folder}/`);
  return list.filter((p) => {
    if (p.state === 'Z' || p.exe === undefined) return false;
    if (under(p.exe, workspace)) return true;
    return mounts.some((m) => under(p.exe, m.mountPoint)) && (appImageOf.get(p.pid) ?? '').startsWith(`${workspace}/`);
  });
}

/** The words that name a process in a line. */
export const describeProcess = (p) => `${p.name} (pid ${p.pid})`;

/** The words that name a process and its program. */
const describeWithProgram = (p) => `${p.name} (pid ${p.pid}, ${p.exe})`;

/** What a run recorded: the workspace, its two copies, its mount points and the recorded processes. The one place that builds it. */
export function recordObject({ workspace, known, mounts, copies }) {
  return { format: 1, workspace, copies, mounts: [...mounts], processes: [...known.values()] };
}

/** The state file: the record as JSON. */
export function stateText(input) {
  return `${JSON.stringify(recordObject(input), undefined, 2)}\n`;
}

/** The state file read back: the records, or undefined for a text that is not one of ours. */
export function parseState(text) {
  try {
    const state = JSON.parse(text);
    if (state?.format !== 1 || !Array.isArray(state.processes) || !Array.isArray(state.mounts) || !Array.isArray(state.copies)) return undefined;
    return state;
  } catch {
    return undefined;
  }
}

/**
 * What the clean-up ends: the recorded processes that still run (the same pid AND the same start time), and the processes the record's own rules find now (a descendant of a recorded one, a program
 * under a recorded mount, a FUSE server of a recorded copy) that were started after the last record. No other process is ever ended.
 */
export function cleanUpPlan({ state, list }) {
  const recordedAlive = state.processes.filter((rec) => isAlive(list, rec));
  const found = runProcessesOf({ list, roots: recordedAlive, mounts: state.mounts, copies: state.copies });
  const key = new Set(recordedAlive.map((rec) => processKey(rec)));
  const extra = found.filter((p) => !key.has(processKey(p)));
  return [...recordedAlive.map((rec) => list.find((p) => p.pid === rec.pid)), ...extra];
}

// ── The line of every step ────────────────────────────────────────────────────────────────────────────────────────────────────

/** The line a step prints when it passed. */
export const passedLine = (index, step, saw) => `${NAME}: step ${index + 1}/${STEPS.length} ${step.title}: passed: ${saw}`;

/** The line a step prints when it failed. */
export const failedLine = (index, step, problems) => `${NAME}: step ${index + 1}/${STEPS.length} ${step.title}: FAILED: ${problems.join('; ')}`;

/**
 * Runs `steps` (`[{ id, title, boundMs, run }]`, `run(ctx)` answers what it saw or throws a StepFailure) in order, printing one line each. The first failure ends the run, unless `keepGoing`.
 * An error that is not a StepFailure is a failure too, worded by its message. Answers `{ ok, results: [{ id, ok, line }] }`.
 */
export async function runSteps({ steps, ctx, log, keepGoing = false }) {
  const results = [];
  for (const [index, step] of steps.entries()) {
    let result;
    try {
      const saw = await step.run(ctx); // NOSONAR S9382: the steps are one after the other, by design
      result = { id: step.id, ok: true, line: passedLine(index, step, saw) };
    } catch (error) {
      const problems = error instanceof StepFailure ? error.problems : [`${error instanceof Error ? error.message : String(error)}`];
      result = { id: step.id, ok: false, line: failedLine(index, step, problems) };
    }
    log(result.line);
    results.push(result);
    if (!result.ok && (!keepGoing || index === 0)) break; // a failed first step ends the run whatever is asked: it is the precondition of every later one
  }
  return { ok: results.length === steps.length && results.every((r) => r.ok), results };
}

// ── The world: everything that touches the machine ──────────────────────────────────────────────────────────────────────────

/** The absolute path of a program of the system, or undefined: the first of the usual folders that holds it. */
export function systemProgram(name, exists) {
  return SYSTEM_DIRS.map((dir) => path.posix.join(dir, name)).find((file) => exists(file));
}

/** One program of the system, run to its end or cut at `timeoutMs`: `{ code, stdout, stderr, timedOut }`; it never rejects. */
function runProgram(file, args, { env, timeoutMs = TOOL_MS }) {
  return new Promise((resolve) => {
    execFile(file, args, { env, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const numeric = typeof error?.code === 'number' ? error.code : null;
      resolve({ code: error === null ? 0 : numeric, stdout, stderr, timedOut: error?.killed === true });
    });
  });
}

/** A program started and not waited for, its output going to `outFile`: `{ pid, result() }`, `result()` undefined until it ended. */
function startProgram(file, args, { env, outFile, cwd }) {
  const out = openSync(outFile, 'a');
  let child;
  try {
    child = spawn(file, args, { env, cwd, stdio: ['ignore', out, out] });
  } finally {
    closeSync(out);
  }
  child.unref(); // a child that will not end must not keep the check open once the run is done
  let result;
  child.on('exit', (code, signal) => {
    result = { code, signal };
  });
  child.on('error', (error) => {
    result = { code: null, signal: null, error: error.message };
  });
  return { pid: child.pid, result: () => result };
}

/** Free loopback ports, `count` of them, all different. */
async function freePorts(count) {
  const servers = Array.from({ length: count }, () => net.createServer());
  try {
    return await Promise.all(
      servers.map(
        (server) =>
          new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen({ port: 0, host: '127.0.0.1' }, () => resolve(server.address().port)); // NOSONAR S1313: loopback only
          }),
      ),
    );
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  }
}

/** The world of this machine: the file system, the /proc of Linux, the X server's programs, the bus's, and the clock. */
export function createWorld({ env, log = console.log, trace = false }) {
  const exists = (file) => existsSync(file);
  const asking = { ...env, LC_ALL: 'C.UTF-8' };
  const say = (label, text) => {
    if (trace) log(`${NAME}: trace ${label}: ${json(text)}`);
  };
  const run = async (file, args, options = {}) => {
    const answer = await runProgram(file, args, { env: asking, ...options });
    say(`${path.posix.basename(file)} ${args.join(' ')}`, { code: answer.code, stdout: answer.stdout.slice(0, 4000), stderr: answer.stderr.slice(0, 1000) });
    return answer;
  };
  const stat = async (pid) => {
    try {
      const parsed = parseProcStat(await readFile(`/proc/${pid}/stat`, 'utf8'));
      return parsed === undefined ? undefined : { started: parsed.started, state: parsed.state };
    } catch {
      return undefined;
    }
  };
  return {
    env,
    root: ROOT,
    pid: process.pid, // the check's own process: a process that is never named as what holds something
    log,
    say,
    run,
    start: (file, args, options) => startProgram(file, args, options),
    sleep: (ms) => sleepMs(ms),
    now: () => Date.now(),
    freePorts,
    exists,
    systemProgram: (name) => systemProgram(name, exists),
    feed: (request) => serveUpdateFeed(request),
    // one GET of a page, cut at `timeoutMs`: `{ status, body }` (the first 2,000 characters of the body), or undefined when nothing answered (a refused connection, a cut-off wait). A redirect is not followed: the answer is the page's own
    httpGet: async (url, { timeoutMs }) => {
      try {
        const answer = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
        return { status: answer.status, body: (await answer.text()).slice(0, 2000) };
      } catch {
        return undefined;
      }
    },
    fs: {
      rm: (target) => rm(target, { recursive: true, force: true }),
      mkdirp: async (folder, mode) => {
        await mkdir(folder, { recursive: true, ...(mode === undefined ? {} : { mode }) });
      },
      rmdir: async (folder) => {
        try {
          await rmdir(folder);
        } catch {
          // not empty, or not there: it stays
        }
      },
      // written beside, then renamed over: a record is never half written
      replace: async (file, text) => {
        const beside = `${file}.${process.pid}.tmp`;
        await writeFile(beside, text, { mode: 0o600 });
        await rename(beside, file);
      },
      copy: (from, to) => copyFile(from, to),
      link: (from, to) => link(from, to),
      // the permission bits of a file, undefined when there is no such file
      mode: async (file) => {
        try {
          return (await statOfFile(file)).mode & 0o777;
        } catch {
          return undefined;
        }
      },
      chmod: (file, mode) => chmod(file, mode),
      write: (file, text) => writeFile(file, text),
      read: async (file) => {
        try {
          return await readFile(file, 'utf8');
        } catch {
          return undefined;
        }
      },
      // the text, undefined only when there is no such file; any other error is thrown
      readStrict: async (file) => {
        try {
          return await readFile(file, 'utf8');
        } catch (error) {
          if (error?.code === 'ENOENT') return undefined;
          throw error;
        }
      },
      list: async (folder) => {
        try {
          return await readdir(folder);
        } catch {
          return [];
        }
      },
      isElf: async (file) => {
        try {
          return (await readFile(file)).subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
        } catch {
          return false;
        }
      },
    },
    procs: {
      stat,
      mountinfo: () => readFile('/proc/self/mountinfo', 'utf8'),
      environ: async (pid) => {
        try {
          const text = await readFile(`/proc/${pid}/environ`, 'utf8');
          say(`environ of ${pid}`, { names: text.split('\0').map((entry) => entry.split('=')[0]) }); // names only: a value may be a password
          return text;
        } catch (error) {
          say(`environ of ${pid}`, { unreadable: error?.code ?? String(error) });
          return undefined;
        }
      },
      // The pipe ends a process holds, from its descriptors and their flags (read-only): `{ ends: [{ fd, inode, end: 'read' | 'write' }], failed }`, `failed` the descriptors whose read failed for any
      // reason but that the descriptor was closed meanwhile (`ENOENT`, which is no failure: it is gone); undefined when the process's descriptors cannot be listed (another user's, or one that ended).
      // The reads of one process's descriptors are limited to `DESCRIPTOR_READS_AT_ONCE` at a time.
      pipeEnds: async (pid) => {
        let fds;
        try {
          fds = await readdir(`/proc/${pid}/fd`);
        } catch {
          return undefined;
        }
        let failed = 0;
        const readOne = async (fd) => {
          try {
            const inode = /^pipe:\[(\d+)\]$/.exec(await readlink(`/proc/${pid}/fd/${fd}`))?.[1];
            if (inode === undefined) return [];
            const flags = /^flags:\s+([0-7]+)/m.exec(await readFile(`/proc/${pid}/fdinfo/${fd}`, 'utf8'))?.[1];
            if (flags === undefined) {
              failed += 1;
              return [];
            }
            return [{ fd: Number(fd), inode, end: (Number.parseInt(flags, 8) & 3) === 0 ? 'read' : 'write' }];
          } catch (error) {
            if (error?.code !== 'ENOENT') failed += 1;
            return [];
          }
        };
        return { ends: (await mapLimited(fds, DESCRIPTOR_READS_AT_ONCE, readOne)).flat(), failed };
      },
      cmdline: async (pid) => {
        try {
          return (await readFile(`/proc/${pid}/cmdline`, 'utf8')).replaceAll('\0', ' ').trim();
        } catch {
          return undefined;
        }
      },
      exe: async (pid) => {
        try {
          return withoutDeletedMark(await readlink(`/proc/${pid}/exe`));
        } catch {
          return undefined;
        }
      },
      scan: async () => {
        const names = (await readdir('/proc')).filter((name) => /^\d+$/.test(name));
        const rows = await Promise.all(
          names.map(async (name) => {
            try {
              const parsed = parseProcStat(await readFile(`/proc/${name}/stat`, 'utf8'));
              const exe = await readlink(`/proc/${name}/exe`).then(withoutDeletedMark, () => undefined);
              return parsed === undefined ? [] : [{ pid: Number(name), ppid: parsed.ppid, started: parsed.started, name: parsed.name, state: parsed.state, exe }];
            } catch {
              return [];
            }
          }),
        );
        return rows.flat();
      },
      kill: (pid, signal) => {
        try {
          process.kill(pid, signal);
        } catch {
          // it ended on its own between the check and the signal
        }
      },
    },
    windows: async () => {
      if (!env.DISPLAY) throw new Error('DISPLAY is not set: the windows cannot be listed');
      const xwininfo = systemProgram('xwininfo', exists);
      const xprop = systemProgram('xprop', exists);
      if (xwininfo === undefined || xprop === undefined) throw new Error('xwininfo and xprop were not found: the windows cannot be listed (the package x11-utils has them)');
      const ids = parseWindowIds((await run(xwininfo, ['-root', '-tree'])).stdout);
      return Promise.all(
        ids.map(async (id) => {
          const properties = parseXprop((await run(xprop, ['-id', id, '_NET_WM_PID', '_NET_WM_NAME', 'WM_NAME', 'WM_CLASS'])).stdout);
          if (properties.pid === undefined) return { id, ...properties };
          return { id, ...properties, ...parseXwininfo((await run(xwininfo, ['-id', id])).stdout) };
        }),
      );
    },
  };
}

// ── The run ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The version in the name of the file (`AIM-1.20.4-linux-x86_64.AppImage`), or undefined. */
export function versionOfFile(file) {
  const version = /^AIM-([^-]+)-linux-(?:x86_64|arm64|aarch64)\.AppImage$/.exec(path.posix.basename(file))?.[1];
  return version !== undefined && /^\d+\.\d+\.\d+/.test(version) ? version : undefined;
}

/** The architecture the file name says (`x64` or `arm64`, as scripts/appimage-names.mjs calls them), or undefined. */
export function archOfFile(file) {
  const word = /^AIM-[^-]+-linux-(x86_64|arm64|aarch64)\.AppImage$/.exec(path.posix.basename(file))?.[1];
  if (word === undefined) return undefined;
  return word === 'x86_64' ? 'x64' : 'arm64';
}

/** The places of a run, all from the workspace `root`. */
export function placesOf(root, fileName) {
  const check = path.posix.join(root, CHECK_FOLDER);
  const downloads = path.posix.join(root, DOWNLOADS);
  return {
    check,
    downloads,
    copies: [path.posix.join(downloads, FIRST_FOLDER, fileName), path.posix.join(downloads, SECOND_FOLDER, fileName)],
    dataHome: path.posix.join(check, 'data'),
    configHome: path.posix.join(check, 'config'),
    stateHome: path.posix.join(check, 'state'),
    cacheHome: path.posix.join(check, 'cache'),
    importRoot: path.posix.join(check, 'import'),
    fakeDir: path.posix.join(check, 'fake'),
    feedDir: path.posix.join(check, 'feed'),
    smokeDir: path.posix.join(check, 'smoke'),
    outDir: path.posix.join(check, 'out'),
    homeDir: path.posix.join(check, 'home'),
  };
}

/** The settings file the check seeds: free loopback ports, start at sign-in on, the window kept hidden at sign-in, no raise on a card, the menu entry on. */
export function desktopJsonText({ webPort, workerPort }) {
  return `${JSON.stringify({ webPort, workerPort, startAtSignIn: true, showWindowAtSignIn: false, openOnCard: false, menuEntry: true })}\n`;
}

/** The variables the app is given: the session's own, the four XDG folders of the run, the smoke file (none when `smokeFile` is undefined), the fake devices and the settings of a run on a desktop. Nothing else of the check's environment. */
export function appEnvironment({ env, places, smokeFile, user }) {
  const kept = ['PATH', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'SHELL', 'DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'XDG_CURRENT_DESKTOP', 'XDG_SESSION_TYPE', 'XDG_SESSION_DESKTOP', 'DESKTOP_SESSION']
    .filter((name) => env[name] !== undefined)
    .map((name) => [name, env[name]]);
  // the app's HOME is the run's own (Chromium makes ~/.pki there); an X client without XAUTHORITY looks under HOME, so the user's own file is named
  const authority = env.XAUTHORITY === undefined && (env.HOME ?? '') !== '' ? { XAUTHORITY: path.posix.join(env.HOME, '.Xauthority') } : {};
  return {
    ...Object.fromEntries(kept),
    ...authority,
    HOME: places.homeDir,
    XDG_DATA_HOME: places.dataHome,
    XDG_CONFIG_HOME: places.configHome,
    XDG_STATE_HOME: places.stateHome,
    XDG_CACHE_HOME: places.cacheHome,
    TZ: 'UTC',
    ...(smokeFile === undefined ? {} : { AIM_DESKTOP_SMOKE: smokeFile }),
    AIM_FAKE_DEVICES: places.fakeDir,
    AIM_INBOX_EVENTS: 'card.detected',
    AIM_IMPORT_ROOT: places.importRoot,
    AIM_USERNAME: user.name,
    AIM_PASSWORD: user.password,
  };
}

/**
 * The variables of the AIM the update round starts: the run's own, with NO smoke file (the updater is off while one is set) and with the feed to look for a release at and the test switch that restarts the app to install the
 * update as soon as it is ready.
 */
export function updateEnvironment({ env, places, user, feedUrl }) {
  return { ...appEnvironment({ env, places, smokeFile: undefined, user }), AIM_UPDATE_FEED: feedUrl, AIM_UPDATE_TEST_ACT: '1' };
}

/** The first line of `text` that is an absolute path (what `--appimage-mount` prints), or undefined. */
export const mountPointPrinted = (text) => text.split('\n').find((line) => line.startsWith('/'))?.trim();

/** Polls `attempt` until it answers something other than undefined or `deadline` (ms of the world's clock) passes; answers its last answer. */
async function pollUntil(world, deadline, attempt, pollMs = 1000) {
  for (;;) {
    const value = await attempt(); // NOSONAR S9382: a poll, one attempt after the other
    if (value !== undefined || world.now() >= deadline) return value;
    await world.sleep(pollMs); // NOSONAR S9382: a poll
  }
}

const seconds = (ms) => `${ms / 1000} s`;

/** The context of a run: what the steps share. */
export function createContext({ world, appImage, expectSandbox = 'off' }) {
  const fileName = path.posix.basename(appImage);
  const places = placesOf(world.root, fileName);
  const ctx = {
    world,
    appImage,
    fileName,
    version: versionOfFile(appImage),
    expectSandbox,
    places,
    record: recordPlaceOf(world.env),
    recording: false, // set once the first step is through the earlier leftovers: only then may this run write the record
    known: new Map(),
    mounts: new Set(),
    roots: [],
    baselineMounts: new Set(),
    deadline: 0,
    user: { name: 'check', password: `check-${randomBytes(8).toString('hex')}` },
    ports: undefined,
    shell: undefined,
    first: undefined,
    monitor: undefined,
    card: undefined,
    realEntries: undefined,
    notOurs: new Map(), // the new mounts found not to be the run's, with the pids read under each (see ownMounts)
    extraCopies: [], // files the run makes later (the update's): their server and their mount are the run's too
    update: undefined,
  };
  return ctx;
}

/** Every file whose FUSE server is the run's: the file the stage gave (the first step's mount is of it), the two copies and the file an update makes. */
const copiesOf = (ctx) => [ctx.appImage, ...ctx.places.copies, ...ctx.extraCopies];

/** Starts the bound of a step: every wait of the step ends at this deadline. */
function beginStep(ctx, boundMs) {
  ctx.deadline = ctx.world.now() + boundMs;
}

/**
 * The mount points of the new AppImage mounts that are the run's (`ownMountPoints`). The environment of a process is read only for a process that runs from a new mount the run has not recorded, and
 * once for each set of processes under it: a mount found not to be the run's is remembered (`ctx.notOurs`, by its mount point, with the pids of the processes read under it), so a foreign AppImage
 * that stays mounted is not read again at every look, only when another process appears under it or one ends. A mount whose processes could not all be read is not remembered.
 */
async function ownMounts(ctx, list, mounts) {
  const fresh = appImageMounts(mounts, ctx.baselineMounts).map((m) => m.mountPoint).filter((point) => !ctx.mounts.has(point));
  const under = (point) => list.filter((p) => p.state !== 'Z' && isUnder(p.exe, point));
  const signatureOf = (point) => under(point).map((p) => p.pid).sort((a, b) => a - b).join(',');
  const unknown = fresh.filter((point) => ctx.notOurs.get(point) !== signatureOf(point));
  const candidates = [...new Map(unknown.flatMap((point) => under(point)).map((p) => [p.pid, p])).values()];
  const read = new Map(await Promise.all(candidates.map(async (p) => [p.pid, await ctx.world.procs.environ(p.pid)])));
  const environs = new Map([...read].map(([pid, text]) => [pid, appVariablesOf(text)]));
  const own = ownMountPoints({ mounts, before: ctx.baselineMounts, list, roots: ctx.roots, printed: [], copies: copiesOf(ctx), environs });
  for (const point of unknown) {
    const complete = under(point).every((p) => (read.get(p.pid) ?? '') !== ''); // an empty environment is a read during an exec, not a read
    if (!own.includes(point) && complete) ctx.notOurs.set(point, signatureOf(point));
  }
  for (const point of own) ctx.notOurs.delete(point);
  return own;
}

/** Records the run's processes and mounts (and writes the record, once the run may): what a clean-up needs if the check is cut off right after this. */
async function track(ctx) {
  const { world } = ctx;
  const [list, mountText] = await Promise.all([world.procs.scan(), world.procs.mountinfo()]);
  for (const point of await ownMounts(ctx, list, parseMountinfo(mountText))) ctx.mounts.add(point);
  const mine = runProcessesOf({ list, roots: ctx.roots, mounts: [...ctx.mounts], copies: copiesOf(ctx) });
  for (const p of mine) ctx.known.set(processKey(p), { pid: p.pid, started: p.started, name: p.name, exe: p.exe });
  if (ctx.recording) {
    await world.fs.mkdirp(ctx.record.folder, 0o700);
    await world.fs.replace(ctx.record.file, stateText({ workspace: world.root, known: ctx.known, mounts: ctx.mounts, copies: copiesOf(ctx) }));
  }
  return list;
}

/** Removes a record, the run's stray temporary record files and the folder when that is empty (a folder with anything else in it stays). */
async function removeRecord(world, record) {
  await world.fs.rm(record.file);
  await removeStrays(world, record);
}

/** Removes the temporary files a record is written through (`run-state.json.<pid>.tmp`) and the record's folder when that is then empty; any other file there stays. */
async function removeStrays(world, record) {
  const base = path.posix.basename(record.file);
  const names = await world.fs.list(record.folder);
  await Promise.all(names.filter((name) => name.startsWith(`${base}.`) && name.endsWith('.tmp') && /^\d+$/.test(name.slice(base.length + 1, -'.tmp'.length))).map((name) => world.fs.rm(path.posix.join(record.folder, name))));
  await world.fs.rmdir(record.folder);
}

/** Starts a program of the run and records it as a root of the run's processes. */
async function startOwn(ctx, file, args, { name, env }) {
  const { world, places } = ctx;
  const handle = world.start(file, args, { env, outFile: path.posix.join(places.outDir, `${name}.out`), cwd: places.check });
  const stat = await world.procs.stat(handle.pid);
  if (stat !== undefined) ctx.roots.push({ pid: handle.pid, started: stat.started });
  await track(ctx);
  return { ...handle, name, outFile: path.posix.join(places.outDir, `${name}.out`) };
}

/** What the app printed, with the smoke mode's own lines and Chromium's bus lines set apart. */
async function outputOf(ctx, handle) {
  return splitSmokeOutput((await ctx.world.fs.read(handle.outFile)) ?? '', 'linux');
}

/** The smoke file of a launch as JSON, or undefined while it is not there or not whole. */
async function readSmoke(ctx, name) {
  const text = await ctx.world.fs.read(path.posix.join(ctx.places.smokeDir, `${name}.json`));
  try {
    return text === undefined ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The app's environment for a launch that writes the smoke file `name`. */
const envFor = (ctx, name) => appEnvironment({ env: ctx.world.env, places: ctx.places, smokeFile: path.posix.join(ctx.places.smokeDir, `${name}.json`), user: ctx.user });

/** The bus programs and X programs of the system, by their names. */
function programs(ctx, names) {
  const found = Object.fromEntries(names.map((name) => [name, ctx.world.systemProgram(name)]));
  const missing = names.filter((name) => found[name] === undefined);
  if (missing.length > 0) throw new StepFailure([`${missing.join(', ')}: expected ${missing.length === 1 ? 'it' : 'them'} in ${SYSTEM_DIRS.join(', ')}, observed not found`]);
  return found;
}

/** A call of the session bus's own interface by `dbus-send`, answering the text of the reply. */
async function busCall(ctx, dbusSend, { destination, objectPath, method, args = [] }) {
  const answer = await ctx.world.run(dbusSend, ['--session', '--print-reply', `--dest=${destination}`, objectPath, method, ...args], { timeoutMs: TOOL_MS });
  return answer.code === 0 ? answer.stdout : undefined;
}

const nameHasOwner = async (ctx, dbusSend, name) => {
  const text = await busCall(ctx, dbusSend, { destination: 'org.freedesktop.DBus', objectPath: '/org/freedesktop/DBus', method: 'org.freedesktop.DBus.NameHasOwner', args: [`string:${name}`] });
  return text === undefined ? undefined : parseBooleanReply(text);
};

/** Mounts the file with the runtime's `--appimage-mount`, lists the app's ELF files at the top of the mount and asks `ldd` what each lacks; ends the mount's process. */
async function missingLibraries(ctx, ldd) {
  const { world } = ctx;
  const mount = await startOwn(ctx, ctx.appImage, ['--appimage-mount'], { name: 'mount', env: { ...world.env } });
  const started = ctx.roots.find((r) => r.pid === mount.pid)?.started;
  try {
    const point = await pollUntil(world, world.now() + MOUNT_PRINT_MS, async () => {
      const ended = mount.result();
      if (ended !== undefined) throw new StepFailure([`the runtime's --appimage-mount: expected it to print a mount point and keep it, observed it ended ${json(ended)}: ${json(((await world.fs.read(mount.outFile)) ?? '').slice(-300))}`]);
      return mountPointPrinted((await world.fs.read(mount.outFile)) ?? '');
    });
    if (point === undefined) throw new StepFailure([`the runtime's --appimage-mount: expected a mount point within ${seconds(MOUNT_PRINT_MS)}, observed none`]);
    ctx.mounts.add(point); // printed by the runtime the check started: the run's own
    await track(ctx);
    const names = await world.fs.list(point);
    const elves = (await Promise.all(names.map(async (name) => ((await world.fs.isElf(path.posix.join(point, name))) ? [name] : [])))).flat();
    const answers = await Promise.all(elves.map((name) => world.run(ldd, [path.posix.join(point, name)], { timeoutMs: TOOL_MS })));
    return { checked: elves.length, missing: [...new Set(answers.flatMap((answer) => parseLddMissing(answer.stdout)))] };
  } finally {
    await endProcesses(world, [{ pid: mount.pid, started }]);
  }
}

/** The records among `items` (`[{ pid, started }]`) that are still the process that was recorded: the same pid with the same start time, not a zombie. */
async function stillRunning(world, items) {
  const kept = await Promise.all(
    items.map(async (item) => {
      const stat = await world.procs.stat(item.pid);
      return item.started !== undefined && stat?.started === item.started && stat.state !== 'Z' ? [item] : [];
    }),
  );
  return kept.flat();
}

/**
 * Ends the processes `items` (`[{ pid, started }]`): TERM to each that is still the process recorded (its start time is read right before the signal), then KILL to what is left after
 * a bound. Answers `{ ended: [{ pid, how }], stuck: [pid] }`: `how` is the last signal sent, `stuck` what still ran after the kill.
 */
export async function endProcesses(world, items) {
  const how = new Map();
  const afterTerm = await endRound(world, await stillRunning(world, items), { signal: 'SIGTERM', waitMs: TERM_WAIT_MS, how });
  const afterKill = await endRound(world, afterTerm, { signal: 'SIGKILL', waitMs: KILL_WAIT_MS, how });
  return { ended: [...how].map(([pid, signal]) => ({ pid, how: signal })), stuck: afterKill.map((item) => item.pid) };
}

/**
 * One round of `endProcesses`: sends `signal` to each of `remaining` that is still the recorded process (noting it in `how`), waits up to `waitMs` for them to go, and answers what still runs.
 * Nothing remaining: no signal and no wait.
 */
async function endRound(world, remaining, { signal, waitMs, how }) {
  if (remaining.length === 0) return remaining;
  const running = await stillRunning(world, remaining);
  for (const item of running) {
    world.procs.kill(item.pid, signal);
    how.set(item.pid, signal === 'SIGTERM' ? 'TERM' : 'KILL');
  }
  const gone = await pollUntil(world, world.now() + waitMs, async () => ((await stillRunning(world, remaining)).length === 0 ? true : undefined), 200);
  return gone === true ? [] : stillRunning(world, remaining);
}

// The steps ---------------------------------------------------------------------------------------------------------------------

async function stepPreconditions(ctx) {
  const { world } = ctx;
  const found = programs(ctx, ['dbus-send', 'ldconfig', 'ldd']);
  const [watcherOwned, notificationsOwned, ldconfig] = await Promise.all([nameHasOwner(ctx, found['dbus-send'], WATCHER_NAME), nameHasOwner(ctx, found['dbus-send'], NOTIFICATIONS_NAME), world.run(found.ldconfig, ['-p'])]);
  const libraries = parseLdconfig(ldconfig.stdout);
  const fusermount3 = world.systemProgram('fusermount3');
  const problems = sessionProblems({ env: world.env, watcherOwned, notificationsOwned, libraries, fusermount3 });
  need(problems, world.exists(ctx.appImage), 'the AppImage', `the file ${ctx.appImage}`, 'none');
  if (problems.length > 0) throw new StepFailure(problems);
  const recorded = await recordedLeftovers(ctx);
  const unrecorded = (await earlierRun(ctx)).filter((p) => !recorded.some((r) => r.pid === p.pid));
  const leftovers = [];
  if (recorded.length > 0) leftovers.push(`an earlier run's recorded processes are still there: ${recorded.map((p) => describeProcess(p)).join(', ')}: the check ends none of them, and the stage's clean-up ends them from the record`);
  if (unrecorded.length > 0) leftovers.push(`processes under this workspace that no record names are still there: ${unrecorded.map((p) => describeWithProgram(p)).join(', ')}: the check cannot tell they are safe to end, so a person ends them`);
  if (leftovers.length > 0) throw new StepFailure(leftovers);
  ctx.recording = true; // from here this run's record may replace the earlier one: nothing alive is named in it
  // what is mounted now is not the run's: the run's mounts are the new ones
  ctx.baselineMounts = new Set(parseMountinfo(await world.procs.mountinfo()).map((m) => m.mountPoint));
  await prepare(ctx);
  // the copies are made in the next step: the file the check was given is the same bytes, and the runtime needs it executable
  await makeExecutable(world, ctx.appImage);
  const { checked, missing } = await missingLibraries(ctx, found.ldd);
  const lacking = librariesProblems({ missing, libraries });
  if (lacking.length > 0) throw new StepFailure(lacking);
  return `the session, ${WATCHER_NAME} and ${NOTIFICATIONS_NAME} are there, ${FUSE2_LIBRARY} is not known to ldconfig, ${fusermount3} is there, and the ${checked} programs of the app lack no library (${NOTIFY_LIBRARY} is there)`;
}

/** Makes the file executable; a file in a read-only place (a bind-mounted folder) is run as it is, and the first start says if it cannot be. */
async function makeExecutable(world, file) {
  try {
    await world.fs.chmod(file, 0o755); // NOSONAR S2612: an AppImage is a program, and the mode is the usual one for it
  } catch (error) {
    if (error?.code !== 'EROFS') throw error;
  }
}

/** The processes the session's record names that still run (the same pid AND start time), named and untouched; a record that is not one of ours fails the step and stays. */
async function recordedLeftovers(ctx) {
  const { world, record } = ctx;
  let text;
  try {
    text = await world.fs.readStrict(record.file);
  } catch (error) {
    throw new StepFailure([`the record of an earlier run ${record.file}: expected it readable, observed ${error?.code ?? String(error)}`]);
  }
  if (text === undefined) return [];
  const state = parseState(text);
  if (state === undefined) throw new StepFailure([`the record of an earlier run ${record.file}: expected a record of this check, observed a text that is not one (a person reads it and removes it)`]);
  const list = await world.procs.scan();
  return state.processes.filter((rec) => isAlive(list, rec)).map((rec) => list.find((p) => p.pid === rec.pid));
}

/** The processes of an earlier run on this machine, named and untouched. */
async function earlierRun(ctx) {
  const { world } = ctx;
  const [list, mountText] = await Promise.all([world.procs.scan(), world.procs.mountinfo()]);
  const mounts = parseMountinfo(mountText).filter((m) => m.fstype.startsWith('fuse') && `${m.fstype} ${m.source}`.includes('AppImage'));
  const candidates = list.filter((p) => p.exe !== undefined && mounts.some((m) => p.exe.startsWith(`${m.mountPoint}/`)));
  const environs = await Promise.all(candidates.map(async (p) => [p.pid, parseEnviron((await world.procs.environ(p.pid)) ?? '').find(([name]) => name === 'APPIMAGE')?.[1]]));
  return earlierRunProcesses({ list, mounts, workspace: world.root, appImageOf: new Map(environs) });
}

/** The folders of the run, removed and made fresh. */
async function prepare(ctx) {
  const { world, places } = ctx;
  await world.fs.rm(places.check);
  await world.fs.rm(places.downloads);
  const folders = [places.homeDir, places.dataHome, places.configHome, places.stateHome, places.cacheHome, places.importRoot, places.fakeDir, places.smokeDir, places.outDir, ...places.copies.map((copy) => path.posix.dirname(copy))];
  await Promise.all(folders.map((folder) => world.fs.mkdirp(folder)));
}

/** The path a user who moved the file left in the autostart entry. */
const MOVED_APPIMAGE = '/home/someone/Downloads/AIM-moved.AppImage';

async function stepCopy(ctx) {
  const { world, places } = ctx;
  for (const copy of places.copies) {
    await world.fs.copy(ctx.appImage, copy); // NOSONAR S9382: two copies of a large file, one after the other, so the disk is not asked twice at once
    await world.fs.chmod(copy, 0o755); // NOSONAR S9382 S2612: the same
  }
  ctx.ports = await world.freePorts(2);
  const settings = path.posix.join(places.dataHome, 'AIM', 'desktop.json');
  await world.fs.mkdirp(path.posix.dirname(settings));
  await world.fs.write(settings, desktopJsonText({ webPort: ctx.ports[0], workerPort: ctx.ports[1] }));
  const autostart = autostartFileOf(places);
  await world.fs.mkdirp(path.posix.dirname(autostart));
  await world.fs.write(autostart, desktopEntryText({ appImage: MOVED_APPIMAGE, autostart: true }));
  ctx.realEntries = await readRealEntries(ctx);
  return `two copies made executable in ${places.copies.map((c) => json(path.posix.dirname(c))).join(' and ')}, desktop.json with the ports ${ctx.ports.join(' and ')}, a stale autostart entry for another path, and the user's own entries noted (${ctx.realEntries.map((e) => (e.text === undefined ? 'absent' : 'present')).join(', ')})`;
}

/** The menu entry and the autostart entry the app writes under the run's own XDG folders. */
const menuFileOf = (places) => path.posix.join(places.dataHome, 'applications', `${APP_ID}.desktop`);
const autostartFileOf = (places) => path.posix.join(places.configHome, 'autostart', `${APP_ID}.desktop`);

/** The files of the user's OWN menu entry and autostart entry, from the session's environment. */
export function realEntryPaths(env) {
  const home = env.HOME ?? '';
  return [path.posix.join(dataHome(env, home), 'applications', `${APP_ID}.desktop`), path.posix.join(configHome(env, home), 'autostart', `${APP_ID}.desktop`)];
}

/** The user's own entries as they are now: `[{ file, text }]`, text undefined when absent. */
const readRealEntries = (ctx) => Promise.all(realEntryPaths(ctx.world.env).map(async (file) => ({ file, text: await ctx.world.fs.read(file) })));

async function stepWatch(ctx) {
  const found = programs(ctx, ['dbus-monitor']);
  const rules = [`type='method_call',interface='${NOTIFICATIONS_NAME}',member='Notify'`, `type='method_return',sender='${NOTIFICATIONS_NAME}'`, `type='error',sender='${NOTIFICATIONS_NAME}'`];
  ctx.monitor = await startOwn(ctx, found['dbus-monitor'], ['--session', ...rules], { name: 'monitor', env: { ...ctx.world.env } });
  const started = await pollUntil(ctx.world, ctx.deadline, async () => {
    if (ctx.monitor.result() !== undefined) throw new StepFailure([`dbus-monitor: expected it to keep watching, observed it ended ${json(ctx.monitor.result())}: ${json(((await ctx.world.fs.read(ctx.monitor.outFile)) ?? '').slice(-300))}`]);
    return (await ctx.world.procs.stat(ctx.monitor.pid)) === undefined ? undefined : true;
  }, 200);
  if (started !== true) throw new StepFailure(['dbus-monitor: expected it to run, observed it is not there']);
  return `dbus-monitor (pid ${ctx.monitor.pid}) watches the Notify calls of ${NOTIFICATIONS_NAME} and the answers to them`;
}

async function stepFirstStart(ctx) {
  const { world, places } = ctx;
  ctx.first = await startOwn(ctx, places.copies[0], ['--hidden'], { name: 'first', env: envFor(ctx, 'first') });
  const report = await pollUntil(world, ctx.deadline, async () => {
    await track(ctx);
    const read = await readSmoke(ctx, 'first');
    if (read !== undefined && (read.stage === 'checked' || (read.errors ?? []).length > 0)) return read;
    const result = ctx.first.result();
    if (result !== undefined) throw new StepFailure([`the app ended while starting: expected it to run, observed ${json(result)}; its output ${json(((await world.fs.read(ctx.first.outFile)) ?? '').slice(-600))}`]);
    return undefined;
  });
  if (report === undefined) throw new StepFailure([`the shell's file: expected the stage "checked" within ${seconds(BOUNDS_MS.firstStart)}, observed ${json((await readSmoke(ctx, 'first'))?.stage ?? 'no file')}`]);
  ctx.shell = { pid: report.pid, report };
  const { output } = await outputOf(ctx, ctx.first);
  const problems = loadedAppProblems(report, { origin: `http://${LOOPBACK}:${ctx.ports[0]}`, version: ctx.version, platform: 'linux' });
  problems.push(...trayProblems({ tray: report.tray, output }));
  need(problems, report.tray === 'made', 'the tray of a hidden start', 'a tray host answered and the tray was made', json(report.tray));
  problems.push(...hiddenWindowProblems({ windows: await world.windows(), pid: report.pid }));
  if (problems.length > 0) throw new StepFailure(problems);
  return `the page is served signed in on ${LOOPBACK}:${ctx.ports[0]} (version ${ctx.version}), a tray host answered, and the window of pid ${report.pid} exists and is not viewable`;
}

/**
 * The variables the shell was started with. Chromium overwrites the environment block of its browser process (the shell's own `environ` reads as NULs), so the shell's and
 * its descendants' are read, the shell's first: the embedded node it starts keeps the environment it was given.
 */
async function variablesOfShell(world, pid) {
  const list = await world.procs.scan();
  const shell = list.find((p) => p.pid === pid);
  const tree = shell === undefined ? [] : runProcessesOf({ list, roots: [{ pid, started: shell.started }], mounts: [], copies: [] });
  const ordered = [...tree.filter((p) => p.pid === pid), ...tree.filter((p) => p.pid !== pid).sort((a, b) => a.pid - b.pid)];
  const texts = await Promise.all(ordered.map((p) => world.procs.environ(p.pid)));
  return texts.flatMap((text) => parseEnviron(text ?? ''));
}

async function stepFuse(ctx) {
  const { world, places } = ctx;
  const pid = ctx.shell.pid;
  const [exe, mountText] = await Promise.all([world.procs.exe(pid), world.procs.mountinfo()]);
  const variables = await variablesOfShell(world, pid);
  const problems = [];
  const mount = exe === undefined ? undefined : mountOf(exe, parseMountinfo(mountText));
  const under = mount === undefined ? 'no mount' : mount.mountPoint + ' (' + mount.fstype + ')';
  need(problems, mount?.fstype.startsWith('fuse') === true, `the program of the shell (pid ${pid})`, 'one that lies under a FUSE mount', `${json(exe)} under ${json(under)}`);
  problems.push(...appImageProblems({ pid, appImage: variables.find(([name]) => name === 'APPIMAGE')?.[1] }, places.copies[0]));
  const extract = variables.map(([name]) => name).filter((name) => /EXTRACT_AND_RUN|APPIMAGE_EXTRACT/.test(name));
  need(problems, extract.length === 0, `the environment of the shell (pid ${pid})`, 'nothing that asks for extract-and-run', json(extract));
  if (problems.length > 0) throw new StepFailure(problems);
  ctx.firstMount = mount.mountPoint;
  return `the shell (pid ${pid}) runs ${exe}, under the FUSE mount ${mount.mountPoint} (${mount.fstype}), APPIMAGE is the first copy, and no variable asks for extract-and-run`;
}

async function stepSandbox(ctx) {
  const { world } = ctx;
  const { report } = ctx.shell;
  const commandLine = (await world.procs.cmdline(ctx.shell.pid)) ?? '';
  const { output } = await outputOf(ctx, ctx.first);
  const problems = sandboxRunProblems({ expected: ctx.expectSandbox, sandboxOff: report.sandboxOff, shellCommandLine: commandLine, output });
  if (problems.length > 0) throw new StepFailure(problems);
  return `the sandbox is ${ctx.expectSandbox}: the page's bridge says sandboxOff ${report.sandboxOff}, the shell's command line ${ctx.expectSandbox === 'off' ? 'has' : 'has no'} --no-sandbox, and the shell's output ${ctx.expectSandbox === 'off' ? 'says so' : 'says nothing of it'}`;
}

async function stepTray(ctx) {
  const found = programs(ctx, ['dbus-send']);
  const text = await busCall(ctx, found['dbus-send'], {
    destination: WATCHER_NAME,
    objectPath: '/StatusNotifierWatcher',
    method: 'org.freedesktop.DBus.Properties.Get',
    args: [`string:${WATCHER_NAME}`, 'string:RegisteredStatusNotifierItems'],
  });
  if (text === undefined) throw new StepFailure([`RegisteredStatusNotifierItems of ${WATCHER_NAME}: expected an answer, observed none`]);
  const items = parseStringArrayReply(text);
  const names = [...new Set(items.map((item) => itemBusName(item)).filter((name) => name !== undefined))];
  const owners = await Promise.all(names.map(async (name) => [name, parseUint32Reply((await busCall(ctx, found['dbus-send'], { destination: 'org.freedesktop.DBus', objectPath: '/org/freedesktop/DBus', method: 'org.freedesktop.DBus.GetConnectionUnixProcessID', args: [`string:${name}`] })) ?? '')]));
  const mine = owners.filter(([, pid]) => pid === ctx.shell.pid);
  if (mine.length === 0) throw new StepFailure([`the tray items of ${WATCHER_NAME}: expected an item whose bus name belongs to the shell (pid ${ctx.shell.pid}), observed ${json(items)} with the processes ${json(owners)}`]);
  return `${WATCHER_NAME} lists ${items.length} item(s), and ${json(mine[0][0])} is the shell (pid ${ctx.shell.pid})`;
}

/**
 * What is wrong with the entries after the app named `appImage` wrote them: the menu entry and the autostart entry are exactly the text for it (waited for until the step's deadline: the stale autostart entry is there from
 * the start, and the wait is for the app's rewrite), desktop.json still says start at sign-in, and the user's own entries are as they were. `stale` are the paths an entry must no longer name: one that still does is said so.
 */
async function entriesProblems(ctx, appImage, stale) {
  const { world, places } = ctx;
  const menuFile = menuFileOf(places);
  const autostartFile = autostartFileOf(places);
  const settingsFile = path.posix.join(places.dataHome, 'AIM', 'desktop.json');
  const wanted = { menu: desktopEntryText({ appImage, autostart: false }), autostart: desktopEntryText({ appImage, autostart: true }) };
  const read = async () => {
    const [menu, autostart] = await Promise.all([world.fs.read(menuFile), world.fs.read(autostartFile)]);
    return { menu, autostart };
  };
  // the stale autostart entry is there from the start: the wait is for the app's rewrite of it, and a text that never comes is judged as it stands
  const arrived = await pollUntil(world, ctx.deadline, async () => {
    const now = await read();
    return now.menu === wanted.menu && now.autostart === wanted.autostart ? now : undefined;
  });
  const { menu, autostart } = arrived ?? (await read());
  ctx.menuEntryText = menu;
  const problems = [
    ...entryProblems({ what: 'the menu entry', file: menuFile, expected: wanted.menu, observed: menu, appImage, stale }),
    ...entryProblems({ what: 'the autostart entry', file: autostartFile, expected: wanted.autostart, observed: autostart, appImage, stale }),
  ];
  need(problems, (await startAtSignInOf(world, settingsFile)) === true, `startAtSignIn in ${settingsFile}`, 'still true', json(await startAtSignInOf(world, settingsFile)));
  problems.push(...realEntryProblems(ctx.realEntries, await readRealEntries(ctx)));
  return problems;
}

/** The problems of one entry: when it still names a path of `stale` it says which, otherwise it is judged as the exact text for `appImage`. */
export function entryProblems({ what, file, expected, observed, appImage, stale }) {
  const still = observed === undefined ? undefined : stale.find((old) => observed.includes(old));
  if (still !== undefined) return [`${what} ${file}: expected it to name ${appImage}, observed it still names ${still}`];
  return entryTextProblems({ what, file, expected, observed });
}

async function stepEntries(ctx) {
  const appImage = ctx.places.copies[0];
  const problems = await entriesProblems(ctx, appImage, []);
  if (problems.length > 0) throw new StepFailure(problems);
  return `the menu entry and the autostart entry (with --hidden, over the stale one) are the exact text naming ${json(appImage)}, desktop.json still says startAtSignIn true, and the user's own entries are as they were`;
}

/** What `startAtSignIn` is in the settings file now; undefined when the file is not there or is not JSON. */
async function startAtSignInOf(world, file) {
  const text = await world.fs.read(file);
  try {
    return text === undefined ? undefined : JSON.parse(text).startAtSignIn;
  } catch {
    return undefined;
  }
}

/** A card under the fake devices: a folder with a DCIM folder and one small photo, under a name that is this run's alone. */
async function makeCard(ctx) {
  const { world, places } = ctx;
  ctx.card = `Check-${randomBytes(3).toString('hex')}`;
  const folder = path.posix.join(places.fakeDir, ctx.card, 'DCIM', '100AIM');
  await world.fs.mkdirp(folder);
  await world.fs.write(path.posix.join(folder, 'IMG_0001.JPG'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
}

async function stepNotification(ctx) {
  const { world } = ctx;
  await makeCard(ctx);
  const watched = async () => parseMonitor((await world.fs.read(ctx.monitor.outFile)) ?? '');
  const arrived = await pollUntil(world, ctx.deadline, async () => {
    await track(ctx);
    const seen = await watched();
    return notificationProblems({ messages: seen, card: ctx.card }).length === 0 ? seen : undefined;
  });
  const seen = arrived ?? (await watched());
  const problems = notificationProblems({ messages: seen, card: ctx.card });
  if (problems.length > 0) throw new StepFailure(problems);
  const call = seen.find((m) => m.kind === 'call' && m.member === 'Notify' && ((m.strings[2] ?? '').includes(ctx.card) || (m.strings[3] ?? '').includes(ctx.card)));
  return `a Notify call (serial ${call.serial}, ${json(call.strings[2])}) reached ${NOTIFICATIONS_NAME} for the card ${ctx.card}, and the service answered it`;
}

/** The Node programs of the app (supervisor, worker, web) under the first copy's mount, from a scan. */
const serverNodes = (list, mount) => list.filter((p) => p.state !== 'Z' && p.exe !== undefined && p.exe.startsWith(`${mount}/`) && path.posix.basename(p.exe) === 'node');

/**
 * The mount points of the run's FUSE mounts that exist now: the ones the run recorded, and any new mount that is the run's by what runs from it (`ownMountPoints`). Never one judged by its file name
 * alone: another program's AppImage, mounted while the run goes, is not the run's.
 */
async function runMounts(ctx) {
  const [list, mountText] = await Promise.all([ctx.world.procs.scan(), ctx.world.procs.mountinfo()]);
  const mounts = parseMountinfo(mountText);
  const own = new Set(await ownMounts(ctx, list, mounts));
  return appImageMounts(mounts, ctx.baselineMounts)
    .map((m) => m.mountPoint)
    .filter((point) => ctx.mounts.has(point) || own.has(point));
}

async function stepSecondLaunch(ctx) {
  const { world, places } = ctx;
  const before = serverNodes(await track(ctx), ctx.firstMount);
  const mountsBefore = new Set(await runMounts(ctx));
  const second = await startOwn(ctx, places.copies[1], [], { name: 'second', env: envFor(ctx, 'second') });
  const result = await pollUntil(world, ctx.deadline, async () => {
    await track(ctx);
    return second.result();
  });
  if (result === undefined) throw new StepFailure([`the second launch: expected it to end within ${seconds(BOUNDS_MS.secondLaunch)}, observed it still running (a launch nobody acknowledged waits for an AIM that is ending)`]);
  const problems = [];
  need(problems, result.code === 0, 'the second launch', 'exit 0 (the running AIM acknowledged it)', json(result));
  problems.push(...ackedLaunchProblems(await outputOf(ctx, second)));
  const counted = await pollUntil(world, ctx.deadline, async () => ((await readSmoke(ctx, 'first'))?.secondInstances === 1 ? true : undefined));
  need(problems, counted === true, "the first instance's file", 'secondInstances 1', json((await readSmoke(ctx, 'first'))?.secondInstances));
  const unmounted = await pollUntil(world, ctx.deadline, async () => ((await runMounts(ctx)).every((m) => mountsBefore.has(m)) ? true : undefined));
  need(problems, unmounted === true, "the second launch's own FUSE mount", 'gone with it', json((await runMounts(ctx)).filter((m) => !mountsBefore.has(m))));
  problems.push(...serversUnchangedProblems({ before, after: serverNodes(await track(ctx), ctx.firstMount) }));
  const windows = await pollUntil(world, ctx.deadline, async () => {
    const all = await world.windows();
    return mainWindowsOf(all, ctx.shell.pid).some((w) => w.viewable) ? all : undefined;
  });
  const entryClass = readDesktopEntry(ctx.menuEntryText ?? '')?.get('StartupWMClass');
  problems.push(...revealedWindowProblems({ windows: windows ?? (await world.windows()), pid: ctx.shell.pid, entryClass }));
  if (problems.length > 0) throw new StepFailure(problems);
  return `the second launch exited 0 once the running AIM acknowledged it, the first instance counted it, no second server started, its own FUSE mount is gone, and the first window is viewable (pid ${ctx.shell.pid}, class "${APP_ID}", the menu entry's StartupWMClass)`;
}

/** The bytes a log of the app holds now (0 when there is none): the update round judges a log only from where it ended when the round, or its quit, began. */
async function logSize(ctx, file) {
  return Buffer.byteLength((await ctx.world.fs.read(file)) ?? '');
}

/** The text a log gained since `offset` bytes; the whole text when the log is shorter than that (it was cut and begun again). */
async function logSince(ctx, file, offset) {
  const text = (await ctx.world.fs.read(file)) ?? '';
  const bytes = Buffer.from(text);
  return bytes.length < offset ? text : bytes.subarray(offset).toString('utf8');
}

const logFilesOf = (places) => ({ aim: path.posix.join(places.stateHome, 'AIM', 'logs', 'aim.log'), shell: path.posix.join(places.stateHome, 'AIM', 'logs', 'shell.log') });

/**
 * `file --quit` and what must be true after it: it exits 0 within the bound, the run's processes are all gone `GONE_MS` later, no window of theirs and no FUSE mount of the run is left, the app's own log has the lines of an
 * orderly stop from `aimOffset` on, and the user's own entries are as they were. Answers `{ problems, known }` (`known`: the run's processes recorded, for the line that says what was seen).
 */
async function quitProblems(ctx, { file, name, boundMs, aimOffset }) {
  const { world } = ctx;
  const quit = await startOwn(ctx, file, ['--quit'], { name, env: envFor(ctx, name) });
  const result = await pollUntil(world, world.now() + boundMs - GONE_MS, async () => {
    await track(ctx);
    return quit.result();
  });
  const problems = [];
  need(problems, result?.code === 0, '--quit', "exit 0 within the app's own bound", json(result ?? 'still running'));
  const known = [...ctx.known.values()];
  const aliveOf = async () => {
    const list = await track(ctx);
    return known.filter((rec) => isAlive(list, rec));
  };
  const gone = await pollUntil(world, world.now() + GONE_MS, async () => ((await aliveOf()).length === 0 ? true : undefined));
  need(problems, gone === true, `the run's processes ${seconds(GONE_MS)} after --quit`, 'none left', json((await aliveOf()).map((p) => describeProcess(p))));
  const pids = new Set(known.map((rec) => rec.pid));
  const windows = (await world.windows()).filter((w) => w.pid !== undefined && pids.has(w.pid));
  need(problems, windows.length === 0, "the windows of the run's processes", 'none left', json(windows.map((w) => w.title)));
  need(problems, (await runMounts(ctx)).length === 0, 'the FUSE mounts of the run', 'none left', json(await runMounts(ctx)));
  const log = await logSince(ctx, logFilesOf(ctx.places).aim, aimOffset);
  problems.push(...logProblems(log, QUIT_LOG, "the supervisor's log"), ...realEntryProblems(ctx.realEntries, await readRealEntries(ctx)));
  return { problems, known };
}

async function stepQuit(ctx) {
  const { world, places } = ctx;
  if (ctx.monitor !== undefined) await endProcesses(world, [{ pid: ctx.monitor.pid, started: ctx.roots.find((r) => r.pid === ctx.monitor.pid)?.started }]);
  const { problems, known } = await quitProblems(ctx, { file: places.copies[0], name: 'quit', boundMs: BOUNDS_MS.quit, aimOffset: 0 });
  need(problems, ctx.first.result()?.code === 0, 'the first start (the app itself)', 'ended with exit 0', json(ctx.first.result() ?? 'still running'));
  if (problems.length > 0) throw new StepFailure(problems);
  return `--quit exited 0 and the app exited 0; none of the ${known.length} processes recorded for the run, none of their windows and none of their FUSE mounts is left; the log shows the orderly stop; the user's own entries are as they were`;
}

// ── The update round ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The lines of a text that say `line`: what the shell log shows once the app has said it. */
const says = (log, line) => log.includes(line);

/** The sentence for a line the app's shell log should show since the round began and does not: the line, how long it had, and the end of what the log gained. */
function missingLine(line, log, within) {
  const time = within === undefined ? '' : ` within ${seconds(within)}`;
  return `the line "${line}" in shell.log: expected it${time}, observed none; ${logWords(log)}`;
}

/** What shell.log gained since the round began, for a sentence: its end, or that it gained nothing. */
const logWords = (log) => `shell.log since the round began: ${log.trim() === '' ? 'nothing' : json(log.trim().slice(-300))}`;

/**
 * What the shell log (since the round began) says of the update's download: electron-updater's own line for a differential download (`Full: <size>, To download: <size> (<n>%)`, which its
 * `DifferentialDownloader` writes before it fetches the changed parts, and AIM relays into the shell log) is there, and no line says it could not download that way and fell back to the whole file
 * (`Cannot download differentially, fallback to full download: ...`). The served file is the same bytes under the next name, so the part to download is none or little: no size is pinned.
 * Returns `{ problems, words }`: `words` is the updater's line (without AIM's prefix) when it is there.
 */
export function partialDownloadProblems(log) {
  const lines = log.split('\n');
  const fallback = lines.find((line) => line.includes('Cannot download differentially'));
  const found = lines.map((line) => /aim: update: updater: (Full: [\d,.]+ KB, To download: [\d,.]+ KB \(\d+%\))/.exec(line)?.[1]).find((words) => words !== undefined);
  const problems = [];
  if (fallback !== undefined) problems.push(`the partial download: expected the changed parts only, observed ${json(fallback.slice(fallback.indexOf('aim: update:')))}: the updater fell back to the whole file`);
  if (found === undefined) problems.push(missingLine('Full: <size>, To download: <size> (<n>%)', log));
  return { problems, words: found };
}

/**
 * What is wrong after the app said it installs: its log (since the round began) has the installing line and the one that names the new file, the old file is gone (the updater deletes it before it moves the new one in),
 * and the new file is in the old one's folder and executable. `newMode` is the new file's permission bits, undefined when it is not there.
 */
export function updateInstalledProblems({ log, next, oldFile, oldExists, newFile, newMode }) {
  const problems = [];
  const installing = `aim: update: installing ${next} and starting it`;
  if (!says(log, installing)) problems.push(missingLine(installing, log));
  if (oldExists) problems.push(`the old AppImage ${oldFile}: expected it gone (the updater deletes it before it moves the new one in), observed it still there`);
  if (newMode === undefined) problems.push(`the new AppImage ${newFile}: expected it in the folder of the old one, observed none`);
  else if ((newMode & 0o111) === 0) problems.push(`the new AppImage ${newFile}: expected it executable, observed mode ${newMode.toString(8)}`);
  const named = `the AppImage is now ${newFile}`;
  if (!says(log, named)) problems.push(missingLine(named, log));
  return problems;
}

/**
 * What is wrong after the restart: the old AIM's processes (`oldAlive`: `[{ pid, name }]`) and mounts (`oldMountsLeft`) are gone; the run has exactly one new mount (`newMounts`: every mount of the run that is not the old
 * one: each run of an AppImage makes its own, so a second AIM of the new file has a second mount), and over all of them exactly one AIM shell (`shells`) and exactly one server (`servers`: the Node programs under them that
 * no other Node program of them started); the health route answered 200 within a minute of the old AIM's end with the build's own version (`page`: `{ port, status, answer }`, `answer` the route's JSON, `version` the build's);
 * and the new AIM's own lines in the shell log (since the round began) say it found the old one gone. `keepalive` are the sentences that say what keeps an old FUSE server alive (`keepaliveWords`), when one is.
 */
export function updateRestartedProblems({ oldAlive, oldMountsLeft, newMounts, shells, servers, page, version, log, keepalive = [] }) {
  const problems = [];
  if (oldAlive.length > 0) problems.push(`the old AIM's processes: expected all gone within ${seconds(OLD_END_MS)}, observed ${json(oldAlive.map((p) => describeProcess(p)))}`);
  problems.push(...keepalive);
  if (oldMountsLeft.length > 0) problems.push(`the old AIM's FUSE mount: expected it gone, observed ${json(oldMountsLeft)}`);
  const mountWords = newMounts.length === 0 ? 'none' : `${newMounts.length}: ${json(newMounts)}`;
  if (newMounts.length !== 1) problems.push(`the run's new FUSE mounts: expected exactly one, observed ${mountWords}`);
  const where = newMounts.length === 0 ? 'no new mount' : newMounts.join(', ');
  if (shells.length !== 1) problems.push(exactlyOne(`the AIM shell under ${where}`, shells));
  if (servers.length !== 1) problems.push(exactlyOne(`the server node under ${where}`, servers));
  problems.push(...healthProblems(page, version), ...oldAimLineProblems(log));
  return problems;
}

/** The address of the app's health route: no sign-in, no redirect, 503 until the database fits and 200 with the version after. */
const healthUrl = (port) => `http://${LOOPBACK}:${port}/api/health`;

/** The health route's answer as an object (`{ status, version, schema }` when it is up), undefined when the text is not a JSON object. */
export function parseHealth(body) {
  try {
    const answer = JSON.parse(body);
    return typeof answer === 'object' && answer !== null && !Array.isArray(answer) ? answer : undefined;
  } catch {
    return undefined;
  }
}

/** What is wrong with the health route's answer (`page`: `{ port, status, answer }`): 200, the route's own JSON, and the build's version: the AIM that came back is the same build, not a leftover. */
function healthProblems(page, version) {
  const url = healthUrl(page.port);
  if (page.status !== 200) return [`the health route ${url}: expected 200 within ${seconds(RESTART_PAGE_MS)} of the old AIM's end, observed ${page.status ?? 'no answer'}`];
  const { answer } = page;
  if (answer?.status !== 'ok' || typeof answer.version !== 'string') return [`the health route's answer: expected {"status":"ok","version":"${version}","schema":<n>}, observed ${json(answer)}`];
  return answer.version === version ? [] : [`the health route's version: expected ${version} (the build's own), observed ${json(answer.version)}`];
}

/**
 * What is wrong with the new AIM's lines about the old one (`log`: the shell log since the round began): it says the old one is gone (`the old AIM is gone after <ms> ms; starting`, said whether it waited or not), and
 * never that it started anyway (`was still running after 30 s; starting anyway`: it did not wait for it).
 */
export function oldAimLineProblems(log) {
  const anyway = log.split('\n').find((line) => /aim: update: the old AIM \(process \d+\) was still running after \d+ s; starting anyway/.test(line));
  const expected = 'expected "the old AIM is gone after <ms> ms; starting" in shell.log';
  if (anyway !== undefined) return [`the new AIM's line about the old one: ${expected}, observed ${json(anyway.slice(anyway.indexOf('aim: update:')))}: the new AIM started while the old one still ran`];
  if (/aim: update: the old AIM is gone after \d+ ms; starting/.test(log)) return [];
  return [`the new AIM's line about the old one: ${expected}, observed none; ${logWords(log)}`];
}

/** The sentence for `what` that should be exactly one process and is not: how many there are and each named. */
function exactlyOne(what, list) {
  const named = list.length === 0 ? '' : `: ${list.map((p) => describeProcess(p)).join(', ')}`;
  return `${what}: expected exactly one, observed ${list.length}${named}`;
}

/**
 * The AIM shells among `list` that run from one of `mounts`: a process whose program (`exe`: the program cannot be renamed by the process, its name can) is `<mount>/aim`, whose parent is not another such process (Electron's
 * helpers run the same program, as children of the shell).
 */
export function shellsUnder(list, mounts) {
  const programs = new Set(mounts.map((mount) => `${mount}/aim`));
  const live = list.filter((p) => p.state !== 'Z' && programs.has(p.exe));
  return live.filter((p) => !live.some((other) => other.pid === p.ppid));
}

/** The server programs among `list` that run from one of `mounts` and were not started by another of them: the supervisor of the app, which starts the others. */
export function serversRootsUnder(list, mounts) {
  const all = mounts.flatMap((mount) => serverNodes(list, mount));
  return all.filter((p) => !all.some((other) => other.pid === p.ppid));
}

/** The release the round updates to: the next patch version, the file name that version has, and where the feed's link and the new file are. */
function updatePlanOf(ctx) {
  const next = nextPatch(ctx.version);
  const arch = archOfFile(ctx.appImage);
  const fileName = appImageFileName(next, arch);
  return { next, arch, release: path.posix.join(ctx.places.feedDir, fileName), newFile: path.posix.join(path.posix.dirname(ctx.places.copies[0]), fileName) };
}

/**
 * The errors of a link for which a copy of the file (about 400 MB) is the answer: another file system (`EXDEV`), a file system that cannot make a hard link (`EPERM`, `ENOTSUP`, `EOPNOTSUPP`) and a file with too many links
 * (`EMLINK`). Any other (a name that is taken, no permission, no space, a read-only folder) is not one a copy answers: it would fail the same way, after the copy.
 */
export function linkFallsBack(code) {
  return ['EXDEV', 'EPERM', 'EMLINK', 'ENOTSUP', 'EOPNOTSUPP'].includes(code);
}

/** A hard link of `from` at `to`, or a copy where the link cannot be made (`linkFallsBack`); says which, and the error's code. Any other error fails the step. */
async function linkOrCopy(world, from, to) {
  try {
    await world.fs.link(from, to);
    return 'a hard link';
  } catch (error) {
    if (!linkFallsBack(error?.code)) throw new StepFailure([`the feed's file: expected a hard link of the AppImage, or a copy where the file system cannot link, observed ${error instanceof Error ? error.message : String(error)}`]);
    await world.fs.copy(from, to);
    return `a copy (the file could not be linked: ${error.code})`;
  }
}

/** The text the shell log gained since the round began. */
const shellSince = (ctx) => logSince(ctx, logFilesOf(ctx.places).shell, ctx.update.offsets.shell);

/** Ends the feed of the round, once; a feed that cannot be closed is not the round's verdict. */
async function closeFeed(ctx) {
  const feed = ctx.update?.feed;
  if (feed === undefined) return;
  ctx.update.feed = undefined;
  await feed.close();
}

/**
 * Notes what is alive in `list` (a look of the run's processes and mounts) as the old AIM: its processes and its mounts. Called only for a look made while the shell log did not yet say the update is ready: the app acts in
 * the turn that writes that line, so no process of the new file can exist before it, and a look after it could already hold the new AIM.
 */
function rememberOldAim(ctx, list) {
  ctx.update.oldKnown = [...ctx.known.values()].filter((rec) => isAlive(list, rec));
  ctx.update.oldMounts = new Set(ctx.mounts);
}

async function stepUpdateReady(ctx) {
  const { world, places } = ctx;
  const { next, arch, release, newFile } = updatePlanOf(ctx);
  await world.fs.mkdirp(path.posix.dirname(release));
  const made = await linkOrCopy(world, ctx.appImage, release);
  ctx.extraCopies.push(newFile); // the file the update makes is the run's: its server, its mount and what runs from it are recorded, ended by the clean-up, and judged by the quit
  const logs = logFilesOf(places);
  ctx.update = { next, newFile, oldFile: places.copies[0], feed: undefined, handle: undefined, offsets: { shell: await logSize(ctx, logs.shell) }, oldKnown: [], oldMounts: new Set() };
  await track(ctx);
  try {
    ctx.update.feed = await world.feed({ file: release, version: ctx.version, updateFileName: updateFileName(arch), updateFile: path.posix.join(path.posix.dirname(ctx.appImage), updateFileName(arch)) });
  } catch (error) {
    throw new StepFailure([`the update feed: expected it to start, observed ${error instanceof Error ? error.message : String(error)}`]);
  }
  ctx.update.handle = await startOwn(ctx, places.copies[0], ['--hidden'], { name: 'update', env: updateEnvironment({ env: world.env, places, user: ctx.user, feedUrl: ctx.update.feed.url }) });
  const ready = `aim: update: ${next} is ready`;
  // the AIM has only just started: nothing of the new file can be there yet, so this look is the first picture of the old one
  rememberOldAim(ctx, await track(ctx));
  const arrived = await pollUntil(world, ctx.deadline, async () => {
    const list = await track(ctx);
    if (says(await shellSince(ctx), ready)) return true;
    rememberOldAim(ctx, list); // the look came before the log was read, so before the ready line: the old AIM and nothing else
    const ended = ctx.update.handle.result();
    if (ended !== undefined) throw new StepFailure([`the AIM of the round: expected it to run until its update is ready, observed it ended ${json(ended)}; its output ${json(((await world.fs.read(ctx.update.handle.outFile)) ?? '').slice(-600))}`]);
    return undefined;
  });
  if (arrived !== true) throw new StepFailure([missingLine(ready, await shellSince(ctx), BOUNDS_MS.updateReady)]);
  const download = partialDownloadProblems(await shellSince(ctx));
  if (download.problems.length > 0) throw new StepFailure(download.problems);
  return `the feed (${ctx.update.feed.url}) offers ${path.posix.basename(release)} (${made}) as ${updateFileName(arch)}, the AIM started with it, and its shell log says ${next} is ready; electron-updater downloaded only the changed parts (${download.words})`;
}

async function stepUpdateInstalled(ctx) {
  const { world } = ctx;
  const u = ctx.update;
  const look = async () => ({ log: await shellSince(ctx), oldExists: world.exists(u.oldFile), newMode: await world.fs.mode(u.newFile) });
  const judged = (seen) => updateInstalledProblems({ ...seen, next: u.next, oldFile: u.oldFile, newFile: u.newFile });
  const arrived = await pollUntil(world, ctx.deadline, async () => {
    await track(ctx);
    const seen = await look();
    return judged(seen).length === 0 ? seen : undefined;
  });
  const problems = judged(arrived ?? (await look()));
  if (problems.length > 0) throw new StepFailure(problems);
  return `the log says it is installing ${u.next} and starting it and that the AppImage is now ${u.newFile}; the old file is gone, and the new one is there and executable (mode ${((await world.fs.mode(u.newFile)) ?? 0).toString(8)})`;
}

/** What to say of a server that holds no pipe it writes to above descriptors 0 to 2: that some of its own descriptor reads failed, that its pipes are only the standard ones, or that it has none. */
function noPipeWords({ serverFailed, standardOnly }) {
  if (serverFailed > 0) return `${serverFailed} descriptor read${serverFailed === 1 ? '' : 's'} of its own failed, so its keepalive pipe may be the one that could not be read`;
  return standardOnly ? 'no pipe above its standard descriptors (its only pipes are at 0 to 2)' : 'it holds no pipe it writes to';
}

/**
 * The sentence for an old FUSE server that outlives the old AIM: what keeps it alive is the read end of the pipe it holds the write end of (the runtime ends the server when nobody holds that read end any more).
 * `serverPipes` are the inodes of the pipes the server writes to (undefined when its descriptors could not be read), `holders` the other processes that hold a read end of one of them (`{ pid, name, exe }`),
 * `scanned` how many processes were looked at, `unreadable` how many of those had descriptors that could not be listed, and `failed` how many single descriptor reads failed (what such a read could not see
 * may be the holder, so with any the sentence never says that nobody holds the read end). `serverFailed` is how many of the server's own descriptor reads failed and `standardOnly` that all it writes to is
 * at descriptors 0 to 2: each is said where the server shows no pipe above them.
 */
export function keepaliveWords({ server, serverPipes, holders, unreadable, scanned, failed = 0, serverFailed = 0, standardOnly = false }) {
  const head = `what keeps the old FUSE server ${server.name} (pid ${server.pid}) alive:`;
  if (serverPipes === undefined) return `${head} its descriptors could not be read`;
  if (serverPipes.length === 0) return `${head} ${noPipeWords({ serverFailed, standardOnly })}`;
  const pipes = serverPipes.map((inode) => `pipe:[${inode}]`).join(', ');
  const reads = `${failed} descriptor read${failed === 1 ? '' : 's'} failed`;
  const unreadNote = unreadable > 0 ? `; ${unreadable} of the ${scanned} processes could not be read` : '';
  if (holders.length > 0) {
    const failedNote = failed > 0 ? `; ${reads}` : '';
    return `${head} the read end of its keepalive pipe (${pipes}) is held by ${holders.map((p) => describeWithProgram(p)).join(', ')}${unreadNote}${failedNote}`;
  }
  // a failed read may hide the holder, so nobody is then said to hold nothing
  if (failed > 0) return `${head} none of the descriptors that could be read is the read end of its keepalive pipe (${pipes})${unreadNote}; ${reads}, so a holder may be among them`;
  const readable = scanned - unreadable;
  const among = unreadable === 0 ? `among the ${scanned} that were read` : `among the ${readable} that could be read (${unreadable} of ${scanned} could not)`;
  return `${head} no process holds the read end of its keepalive pipe (${pipes}) ${among}`;
}

/**
 * For each old FUSE server still running (an old process whose program is one of the run's copies): the sentence that names what holds the read end of its keepalive pipe (`keepaliveWords`). Read-only: the
 * server's own descriptors, then the descriptors of every process of `list`, once, when an old FUSE server outlives the old AIM.
 */
async function keepaliveLines(ctx, alive, list) {
  const servers = alive.filter((p) => copiesOf(ctx).includes(p.exe));
  if (servers.length === 0) return [];
  const looked = new Map(await mapLimited(list, PROCESS_READS_AT_ONCE, async (p) => [p.pid, await ctx.world.procs.pipeEnds(p.pid)]));
  const unreadable = [...looked.values()].filter((read) => read === undefined).length;
  const failed = [...looked.values()].reduce((sum, read) => sum + (read?.failed ?? 0), 0);
  return servers.map((server) => {
    // the runtime makes its keepalive pipe after descriptors 0 to 2 are open, so the server's own 0 to 2 (whatever its starter gave the runtime: a pipe the check reads, say) are not it
    const own = looked.get(server.pid);
    const writes = (own?.ends ?? []).filter((e) => e.end === 'write');
    const serverPipes = writes.filter((e) => e.fd > 2).map((e) => e.inode);
    const readable = own !== undefined;
    // the check's own process is never named: what it holds is its own reading of a pipe
    const holders = list.filter((p) => p.pid !== server.pid && p.pid !== ctx.world.pid && (looked.get(p.pid)?.ends ?? []).some((e) => e.end === 'read' && serverPipes.includes(e.inode)));
    return keepaliveWords({ server, serverPipes: readable ? [...new Set(serverPipes)] : undefined, holders, unreadable, scanned: list.length, failed, serverFailed: own?.failed ?? 0, standardOnly: writes.length > 0 });
  });
}

/** The old AIM's processes that still run and its mounts that are still mounted. */
async function oldAimLeft(ctx) {
  const u = ctx.update;
  const list = await track(ctx);
  const alive = list.filter((p) => p.state !== 'Z' && (u.oldKnown.some((rec) => rec.pid === p.pid && rec.started === p.started) || [...u.oldMounts].some((mount) => p.exe?.startsWith(`${mount}/`) === true)));
  return { alive, mounts: (await runMounts(ctx)).filter((mount) => u.oldMounts.has(mount)) };
}

async function stepUpdateRestarted(ctx) {
  const { world } = ctx;
  const u = ctx.update;
  const gone = await pollUntil(world, Math.min(ctx.deadline, world.now() + OLD_END_MS), async () => {
    const left = await oldAimLeft(ctx);
    return left.alive.length === 0 && left.mounts.length === 0 ? left : undefined;
  });
  const old = gone ?? (await oldAimLeft(ctx));
  const url = healthUrl(ctx.ports[0]);
  let seen;
  await pollUntil(world, Math.min(ctx.deadline, world.now() + RESTART_PAGE_MS), async () => {
    await track(ctx);
    // the LAST answer is the one judged: a look that gets none after an earlier 503 leaves it unanswered, not still on that 503
    seen = await world.httpGet(url, { timeoutMs: 5000 });
    return seen?.status === 200 ? true : undefined;
  });
  const list = await track(ctx);
  const newMounts = (await runMounts(ctx)).filter((mount) => !u.oldMounts.has(mount));
  const shells = shellsUnder(list, newMounts);
  const servers = serversRootsUnder(list, newMounts);
  const page = { port: ctx.ports[0], status: seen?.status, answer: seen?.status === 200 ? parseHealth(seen.body) : undefined };
  const keepalive = await keepaliveLines(ctx, old.alive, list);
  const problems = updateRestartedProblems({ oldAlive: old.alive, oldMountsLeft: old.mounts, newMounts, shells, servers, page, version: ctx.version, log: await shellSince(ctx), keepalive });
  if (problems.length > 0) throw new StepFailure(problems);
  return `the old AIM and its mount are gone, one AIM shell (pid ${shells[0].pid}) and one server (pid ${servers[0].pid}) run from ${newMounts[0]}, ${url} answered 200 with the build's version ${ctx.version}, and the new AIM's log says the old one was gone`;
}

async function stepUpdateEntries(ctx) {
  const u = ctx.update;
  const problems = await entriesProblems(ctx, u.newFile, [u.oldFile]);
  if (problems.length > 0) throw new StepFailure(problems);
  return `the menu entry and the autostart entry are the exact text naming ${json(u.newFile)}, desktop.json still says startAtSignIn true, and the user's own entries are as they were`;
}

async function stepUpdateQuit(ctx) {
  const u = ctx.update;
  try {
    // the new AIM's own stop is what is read: the old AIM's, a moment before, wrote the same lines
    const aimOffset = await logSize(ctx, logFilesOf(ctx.places).aim);
    const { problems, known } = await quitProblems(ctx, { file: u.newFile, name: 'update-quit', boundMs: BOUNDS_MS.updateQuit, aimOffset });
    if (problems.length > 0) throw new StepFailure(problems);
    return `${path.posix.basename(u.newFile)} --quit exited 0; none of the ${known.length} processes recorded for the run, none of their windows and none of their FUSE mounts is left, the new file's own included; the log shows the orderly stop; the user's own entries are as they were`;
  } finally {
    await closeFeed(ctx).catch(() => undefined);
  }
}

const RUNNERS = {
  preconditions: stepPreconditions,
  copy: stepCopy,
  watch: stepWatch,
  'first-start': stepFirstStart,
  fuse: stepFuse,
  sandbox: stepSandbox,
  tray: stepTray,
  entries: stepEntries,
  notification: stepNotification,
  'second-launch': stepSecondLaunch,
  quit: stepQuit,
  'update-ready': stepUpdateReady,
  'update-installed': stepUpdateInstalled,
  'update-restarted': stepUpdateRestarted,
  'update-entries': stepUpdateEntries,
  'update-quit': stepUpdateQuit,
};

/** The steps of the plan with their runners, each beginning its own bound before it runs. */
export function stepsWithRunners() {
  return STEPS.map((step) => ({
    ...step,
    run: (ctx) => {
      beginStep(ctx, step.boundMs);
      return RUNNERS[step.id](ctx);
    },
  }));
}

/** What a run recorded, as the state file holds it. */
const recordOf = (ctx) => recordObject({ workspace: ctx.world.root, known: ctx.known, mounts: ctx.mounts, copies: copiesOf(ctx) });

/** `text` with each of the `secrets` that is in it replaced by three stars. */
const hidden = (text, secrets) => secrets.filter((secret) => secret !== '').reduce((now, secret) => now.replaceAll(secret, '***'), text);

/** The lines a failed run prints besides its own: the end of each program's output file of the run and of the app's own log. */
const TAIL_LINES = 60;
async function printTails(ctx, log) {
  const { world, places } = ctx;
  const outputs = (await world.fs.list(places.outDir)).filter((name) => name.endsWith('.out')).sort((a, b) => a.localeCompare(b));
  const named = [...outputs.map((name) => `out/${name}`), 'state/AIM/logs/aim.log', 'state/AIM/logs/shell.log'];
  const texts = await Promise.all(named.map((relative) => world.fs.read(path.posix.join(places.check, relative))));
  for (const [index, text] of texts.entries()) {
    if (text === undefined) continue;
    log(`${NAME}: the last ${TAIL_LINES} lines of ${named[index]}:`);
    for (const line of text.split('\n').filter((one, at, all) => !(at === all.length - 1 && one === '')).slice(-TAIL_LINES)) log(`    ${line.slice(0, 500)}`);
  }
}

/** A number as /proc writes it: digits, and a decimal part when it has one. */
const DECIMAL = /^\d+(?:\.\d+)?$/;
const unread = (file) => `${file} could not be read`;

/** The three averages of the `kind` line (`some` or `full`) of a pressure file's text, as the file gives them and joined by `/`, or undefined when the line is missing or does not read. */
function pressureAverages(text, kind) {
  const line = typeof text === 'string' ? text.split('\n').find((one) => one.startsWith(`${kind} `)) : undefined;
  const words = line?.split(' ') ?? [];
  const averages = ['avg10', 'avg60', 'avg300'].map((key) => words.find((word) => word.startsWith(`${key}=`))?.slice(key.length + 1));
  return averages.every((value) => value !== undefined && DECIMAL.test(value)) ? averages.join('/') : undefined;
}

/** `cpu 1.00/2.00/3.00%`, or the name of the pressure file when its `kind` line is not there. */
function pressurePart(file, text, kind) {
  const averages = pressureAverages(text, kind);
  return averages === undefined ? unread(`/proc/pressure/${file}`) : `${file} ${averages}%`;
}

/** The number of kilobytes `key` has in the text of /proc/meminfo, or undefined. */
function kilobytesOf(text, key) {
  const words = (typeof text === 'string' ? text.split('\n').find((one) => one.startsWith(`${key}:`)) : undefined)?.split(/\s+/) ?? [];
  return /^\d+$/.test(words[1] ?? '') ? Number(words[1]) : undefined;
}

/** The memory available and the swap in use, in whole megabytes (rounded down) from /proc/meminfo's text; the file's name when a number it needs is not there. */
function memoryPart(meminfo) {
  const [available, total, free] = ['MemAvailable', 'SwapTotal', 'SwapFree'].map((key) => kilobytesOf(meminfo, key));
  if (available === undefined || total === undefined || free === undefined || free > total) return unread('/proc/meminfo');
  return `${Math.floor(available / 1024)} MB of memory available, ${Math.floor((total - free) / 1024)} MB of swap in use`;
}

/**
 * The one line a failed run prints about how busy its machine was, from the texts of /proc/loadavg, /proc/meminfo and the three /proc/pressure files (each a string, or undefined when it could not be read): the
 * load, the share of time some task waited on the cpu, on io and on memory, the share of time every task waited on io and memory (the pressure files' own `avg10`, `avg60` and `avg300`, as they give them), the memory
 * available and the swap in use. Each part whose file is missing or does not read says so in its place, and the line is still made. Never throws.
 */
export function machineLine({ loadavg, meminfo, pressure }) {
  const loads = (typeof loadavg === 'string' ? loadavg.trim().split(/\s+/) : []).slice(0, 3);
  const load = loads.length === 3 && loads.every((one) => DECIMAL.test(one)) ? `load ${loads.join(' ')}` : unread('/proc/loadavg');
  const some = ['cpu', 'io', 'memory'].map((file) => pressurePart(file, pressure?.[file], 'some'));
  const every = ['io', 'memory'].map((file) => pressurePart(file, pressure?.[file], 'full'));
  return `${NAME}: the machine at the failure: ${load}; time some task waited (10 s/1 min/5 min): ${some.join(', ')}; time every task waited: ${every.join(', ')}; ${memoryPart(meminfo)}`;
}

/** Prints the machine line of a failed run, from the five files read through the world. */
async function printMachine(world, log) {
  const files = ['/proc/loadavg', '/proc/meminfo', '/proc/pressure/cpu', '/proc/pressure/io', '/proc/pressure/memory'];
  const [loadavg, meminfo, cpu, io, memory] = await Promise.all(files.map((file) => world.fs.read(file)));
  log(machineLine({ loadavg, meminfo, pressure: { cpu, io, memory } }));
}

/**
 * Removes the folders a finished run made in the workspace: the downloads folder (the two copies of the AppImage and the file the update made, about 800 MB) once nothing of the run is alive, and the check folder
 * (the app's caches and home, and its logs) only when the whole run passed: a failed run keeps its logs for the person who reads them, and the next build of the branch makes the folder fresh. A removal that fails
 * is said on one line and is not the verdict's.
 */
async function removeFolders(ctx, { downloads, check, log }) {
  const { world, places } = ctx;
  const folders = [...(downloads ? [places.downloads] : []), ...(check ? [places.check] : [])];
  await Promise.all(folders.map((folder) => world.fs.rm(folder).catch((error) => log(`${NAME}: could not remove ${folder}: ${error instanceof Error ? error.message : String(error)}`))));
}

/**
 * The whole check: the steps, then the clean-up of what THIS run recorded (an earlier run's state file is the stage's own clean-up's to read, never this one's).
 * Answers `{ ok, results, cleanUp }`; the run is not ok when the clean-up had to end anything.
 */
export async function runCheck({ world, appImage, expectSandbox = 'off', keepGoing = false }) {
  const ctx = createContext({ world, appImage, expectSandbox });
  const log = (line) => world.log(hidden(line, [ctx.user.password]));
  let outcome;
  try {
    outcome = await runSteps({ steps: stepsWithRunners(), ctx, log, keepGoing });
    if (outcome.results.some((r) => !r.ok)) {
      await printMachine(world, log);
      await printTails(ctx, log);
    }
  } finally {
    await closeFeed(ctx).catch(() => undefined);
    if (ctx.recording) {
      // one last record, so a process that started after the last step's is in it
      await track(ctx).catch(() => undefined);
      ctx.cleanUpResult = await cleanUp({ world, state: recordOf(ctx) });
      // the record is this run's own: it goes once nothing of it is alive (one that would not end stays, for the stage's clean-up)
      if (ctx.cleanUpResult.stuck.length === 0) await removeRecord(world, ctx.record).catch(() => undefined);
    } else {
      // a run that failed before its first step was through started nothing, so it has nothing to end: what it found there is an earlier run's
      ctx.cleanUpResult = await cleanUp({ world, state: undefined });
    }
  }
  const clean = ctx.cleanUpResult.ended.length === 0 && ctx.cleanUpResult.stuck.length === 0;
  const ok = outcome.ok && clean;
  if (ctx.recording) await removeFolders(ctx, { downloads: ctx.cleanUpResult.stuck.length === 0, check: ok, log });
  return { ...outcome, ok, cleanUp: ctx.cleanUpResult };
}

/**
 * The clean-up of a recorded run `state` (`parseState`'s answer, or undefined when nothing was recorded): ends the recorded processes that still run (TERM, then KILL), names them, lets go of the
 * run's FUSE mounts that are left, and looks for a window of those processes. Answers `{ recorded, ended: [{ pid, name, how }], stuck, windows }`.
 */
export async function cleanUp({ world, state }) {
  if (state === undefined) return { recorded: false, ended: [], stuck: [], windows: [] };
  const plan = cleanUpPlan({ state, list: await world.procs.scan() });
  const { ended, stuck } = await endProcesses(world, plan.map((p) => ({ pid: p.pid, started: p.started })));
  const names = new Map(plan.map((p) => [p.pid, p.name]));
  const leftWindows = await windowsOf(world, new Set(plan.map((p) => p.pid)));
  await unmountLeft(world, state);
  return { recorded: true, ended: ended.map((e) => ({ ...e, name: names.get(e.pid) ?? 'process' })), stuck, windows: leftWindows };
}

/**
 * `--clean-up`: reads the run's record where the session keeps it (whatever the workspace is), ends what it names that still runs, and removes it (and its folder when empty) once nothing of
 * it is alive. Answers `{ lines, code }`: 1 when it ended anything, when the session names no runtime folder (it cannot know what is left), or when the record is not one of ours (named, left in place).
 */
export async function cleanUpRecorded({ world }) {
  const record = recordPlaceOf(world.env);
  if (record === undefined) {
    const runtime = world.env.XDG_RUNTIME_DIR ?? '';
    const why = runtime === '' ? 'XDG_RUNTIME_DIR is not set' : `XDG_RUNTIME_DIR is ${json(runtime)}, not an absolute folder`;
    return { lines: [`${NAME}: clean-up: ${why}, so the record of a run cannot be found and what is left cannot be known`], code: 1 };
  }
  let text;
  try {
    text = await world.fs.readStrict(record.file);
  } catch (error) {
    return { lines: [`${NAME}: clean-up: the record ${record.file} cannot be read (${error?.code ?? String(error)}): what is left cannot be known`], code: 1 };
  }
  const state = text === undefined ? undefined : parseState(text);
  if (text === undefined) await removeStrays(world, record); // no record, but the run's own stray temporary files and an empty folder are not left
  if (text !== undefined && state === undefined) return { lines: [`${NAME}: clean-up: the record ${record.file} is not one of this check's: left in place for a person to read`], code: 1 };
  const result = await cleanUp({ world, state });
  if (state !== undefined && result.stuck.length === 0) await removeRecord(world, record);
  return cleanUpReport(result);
}

/** The windows that belong to `pids` (a failing X query is none: the clean-up must still end the processes). */
async function windowsOf(world, pids) {
  try {
    return (await world.windows()).filter((w) => w.pid !== undefined && pids.has(w.pid)).map((w) => w.title ?? '');
  } catch {
    return [];
  }
}

/** The mount points the run recorded that are still mounted once its processes are gone (a server that was killed leaves its mount): lazily unmounted by `fusermount3`. */
async function unmountLeft(world, state) {
  const tool = world.systemProgram('fusermount3');
  if (tool === undefined || state.mounts.length === 0) return;
  const mounted = new Set(parseMountinfo(await world.procs.mountinfo()).map((m) => m.mountPoint));
  await Promise.all(state.mounts.filter((m) => mounted.has(m)).map((m) => world.run(tool, ['-u', '-z', m], { timeoutMs: TOOL_MS })));
}

/** The lines the clean-up prints, and its exit code: 1 when it had to end anything. */
export function cleanUpReport(result) {
  if (!result.recorded) return { lines: [`${NAME}: clean-up: no run recorded, nothing to end`], code: 0 };
  if (result.ended.length === 0 && result.stuck.length === 0) return { lines: [`${NAME}: clean-up: nothing of the run is left`], code: 0 };
  const names = result.ended.map((e) => e.name + ' (pid ' + e.pid + ', ' + e.how + ')');
  const lines = [`${NAME}: clean-up: ended ${names.join(', ') || 'nothing'}`];
  if (result.stuck.length > 0) lines.push(`${NAME}: clean-up: still running after the kill: pids ${result.stuck.join(', ')}`);
  lines.push(result.windows.length === 0 ? `${NAME}: clean-up: no window of those processes is left` : `${NAME}: clean-up: windows of those processes are still there: ${json(result.windows)}`);
  return { lines, code: 1 };
}

// ── The command line ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The options of the command line, or `{ error }` with the sentence that says what is wrong with it. */
export function parseArguments(argv) {
  const options = { appImage: undefined, expectSandbox: 'off', cleanUp: false, keepGoing: false, trace: false };
  for (let i = 0; i < argv.length; i += 1) {
    const argument = argv[i];
    if (argument === '--clean-up') options.cleanUp = true;
    else if (argument === '--keep-going') options.keepGoing = true;
    else if (argument === '--trace') options.trace = true;
    else if (argument === '--appimage') {
      i += 1;
      options.appImage = argv[i];
    } else if (argument.startsWith('--appimage=')) options.appImage = argument.slice('--appimage='.length);
    else if (argument === '--expect-sandbox=on' || argument === '--expect-sandbox=off') options.expectSandbox = argument.slice('--expect-sandbox='.length);
    else return { error: `${NAME}: unknown argument ${json(argument)}` };
  }
  if (!options.cleanUp && (options.appImage === undefined || options.appImage === '')) return { error: `${NAME}: --appimage <file> is required` };
  return options;
}

/** Runs the check or the clean-up as the command line says; answers the exit code. */
export async function main(argv, env = process.env, platform = process.platform) {
  const options = parseArguments(argv);
  if (options.error !== undefined) {
    console.error(`${options.error}\n${USAGE}`);
    return 2;
  }
  if (platform !== 'linux') {
    console.error(`${NAME}: this check runs on Linux, not ${platform}`);
    return 2;
  }
  const world = createWorld({ env, trace: options.trace });
  if (options.cleanUp) {
    const report = await cleanUpRecorded({ world });
    for (const line of report.lines) console.log(line);
    return report.code;
  }
  const appImage = path.posix.resolve(options.appImage);
  if (versionOfFile(appImage) === undefined) {
    console.error(`${NAME}: ${json(path.basename(appImage))} is not an AIM AppImage of the x86_64 or arm64 build (AIM-<version>-linux-<arch>.AppImage)`);
    return 2;
  }
  const outcome = await runCheck({ world, appImage, expectSandbox: options.expectSandbox, keepGoing: options.keepGoing });
  const report = cleanUpReport(outcome.cleanUp);
  if (report.code !== 0) for (const line of report.lines) console.log(line);
  console.log(outcome.ok ? `${NAME}: all ${STEPS.length} steps passed` : `${NAME}: the check failed`);
  return outcome.ok ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main(process.argv.slice(2));
}
