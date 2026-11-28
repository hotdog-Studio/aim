// What the app smoke does differently on Linux (design 6.13, Task 232): where the Windows smoke builds the unpacked app and copies it, the Linux smoke is GIVEN the app (a package's
// payload, `opt/AIM` as `dpkg-deb -x` extracts it, or an unpacked build) and checks it with the repository's own rule for the Linux app. These are the pieces of its world that have no
// Windows twin: the PATH it gives the app, the read-only copy made with modes, the end of a tree with no job object, liveness that ignores zombies, the stand-in that proves nothing is
// ever sent to a program the product cannot name. scripts/preflight-app.mjs wires them in; scripts/app-linux.test.mjs runs them on every platform where it can.
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { checkLayout } from './build-desktop.mjs';
import { parseProcStat } from './preflight-native.mjs';
import { pidsToEnd } from './start.mjs';
import { nodeProgramOf, platformKey } from './tools-manifest.mjs';

/**
 * The programs AIM may rightly start from the SYSTEM on Linux: the card reader's (`lsblk`, `blkid`, `mount`, `umount`, `blockdev`: apps/worker/src/sources/block.ts; `udisksctl`, the desktop card reader's: sources/udisks.ts) and the camera's
 * (`gphoto2`: sources/ptp.ts). Every other program AIM starts is bundled (apps/worker/src/tool-needs.ts: the fetched tools, the Immich CLI) and must NOT be on the app's PATH.
 * scripts/app-linux.test.mjs pins this list to that table.
 */
export const SYSTEM_PROGRAMS = ['lsblk', 'blkid', 'mount', 'umount', 'blockdev', 'gphoto2', 'udisksctl'];

/** Where the system keeps those programs, the usual folder first. Never /usr/local: a local user may be able to write there, and what is found first is linked into the app's PATH. */
export const SYSTEM_PROGRAM_DIRS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];

/**
 * Links the system's programs of `names` into `folder`, which becomes the app's whole PATH (the image's own apt tools, ffmpeg and the Hugin tools among them, sit in /usr/bin: a PATH of the
 * system's folders would let the app find them instead of its own). Returns `{ linked: [{ name, target }], missing: [name] }`: a program the system lacks is named, not an error.
 */
export function linkSystemPrograms({ folder, names = SYSTEM_PROGRAMS, dirs = SYSTEM_PROGRAM_DIRS, exists = existsSync, link = symlinkSync, make = (dir) => mkdirSync(dir, { recursive: true }) }) {
  make(folder);
  const linked = [];
  const missing = [];
  for (const name of names) {
    const target = dirs.map((dir) => path.posix.join(dir, name)).find((file) => exists(file));
    if (target === undefined) missing.push(name);
    else {
      link(target, path.posix.join(folder, name));
      linked.push({ name, target });
    }
  }
  return { linked, missing };
}

/** The line that says what the app's PATH holds and what the app therefore misses. */
export function systemPathLine({ folder, linked, missing }) {
  const has = linked.length === 0 ? 'no program' : linked.map((p) => `${p.name} (${p.target})`).join(', ');
  const lacks = missing.length === 0 ? 'nothing is missing' : `the system has no ${missing.join(', ')}, which the app then misses (the features that need them say so)`;
  return `preflight:app: the app's PATH is ${folder}, which links only these programs of the system: ${has}; ${lacks}`;
}

/** Refuses a root that is a symbolic link: a walk would follow it and change the modes of a folder that is not the smoke's. */
function refuseLinkRoot(root) {
  if (lstatSync(root).isSymbolicLink()) throw new Error(`${root} is a symbolic link: the smoke changes the modes of its own folder only, and will not follow a link to another`);
}

/** The files and folders under `root` (not the links), root first, with their modes. */
function entriesUnder(root) {
  refuseLinkRoot(root);
  const found = [];
  const walk = (folder) => {
    found.push([folder, statSync(folder).mode]);
    for (const item of readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, item.name);
      if (item.isSymbolicLink()) continue;
      if (item.isDirectory()) walk(full);
      else found.push([full, lstatSync(full).mode]);
    }
  };
  walk(root);
  return found;
}

/**
 * Makes every file and folder under `root` unwritable by anyone (`chmod -R a-w`, links left as they are) and returns what puts the modes back exactly. A process of this user cannot make a
 * file or remove one in a folder with no write bit; the read-only run proves it.
 */
export function makeTreeReadOnly(root, chmod = chmodSync) {
  const before = entriesUnder(root);
  for (const [file, mode] of before) chmod(file, mode & ~0o222);
  return () => {
    for (const [file, mode] of before.toReversed()) chmod(file, mode & 0o7777);
  };
}

/**
 * Gives the owner back the right to read, write and search every folder under `root` and the write bit of every file (links are left alone), whatever state a killed run left it in: a folder
 * with no write bit cannot be emptied, and one with no read bit cannot be listed, so each folder is opened up BEFORE it is read. Does nothing when `root` is not there.
 */
export function makeTreeWritable(root, chmod = chmodSync) {
  if (!existsSync(root)) return;
  refuseLinkRoot(root);
  const walk = (folder) => {
    chmod(folder, statSync(folder).mode | 0o700);
    for (const item of readdirSync(folder, { withFileTypes: true })) {
      if (item.isSymbolicLink()) continue;
      const full = path.join(folder, item.name);
      if (item.isDirectory()) walk(full);
      else chmod(full, lstatSync(full).mode | 0o200);
    }
  };
  walk(root);
}

/**
 * Ends the tree of `pid` with SIGKILL, deepest first (there is no job object on Linux: a tree is walked). Only processes PROVEN to be below `pid` are ended (`pidsToEnd`); one that
 * is already gone is not an error. `list()` is the process listing (`listProcesses`). A pid is reused by the system, so the root is not signalled on its number alone: see `pidsToSignal`.
 * The descendants are signalled by their numbers after the proof of the listing that named them: the window between that listing and the signal is milliseconds, as on Windows (a
 * wrap-around of the pid space inside it is not a case worth another listing per signal), and a held handle that has ended means "nothing to end" even if its number is in use again.
 */
export async function endTreeLinux(pid, { list, kill = process.kill, started, child }) {
  const { held, pids } = await pidsToSignal(pid, { list, started, child });
  for (const one of pids) {
    try {
      if (held && one === pid) child.kill('SIGKILL');
      else kill(one, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

/**
 * The decision "may this pid be signalled", and which pids. A process the smoke HOLDS (`child`, the handle it started) is ended through its handle, and only while the handle says it has not
 * ended; any other must still have the start time the smoke recorded for it (`started`, from an earlier listing), and a process whose start time is another one is a stranger that took the
 * number: nothing is signalled. A call with neither is refused. Resolves with `{ held, pids }`, the pids to end deepest first (none when nothing may be signalled).
 */
async function pidsToSignal(pid, { list, started, child }) {
  const held = child?.pid === pid;
  if (!held && started === undefined) throw new Error(`endTreeLinux needs the start time of a process it does not hold (pid ${pid})`);
  if (held && (child.exitCode !== null || child.signalCode !== null)) return { held, pids: [] };
  const listed = await list();
  if (!held && listed.find((p) => p.pid === pid)?.started !== started) return { held, pids: [] };
  return { held, pids: pidsToEnd(listed, pid) };
}

/** Whether `pid` is a live process: it is listed and is not a zombie (state Z) or dead (X); a zombie has ended and only waits to be reaped. `read(file)` is the text of a /proc file. */
export function pidAliveLinux(pid, read = (file) => readFileSync(file, 'utf8')) {
  try {
    const stat = parseProcStat(read(`/proc/${pid}/stat`));
    return stat !== undefined && stat.state !== 'Z' && stat.state !== 'X';
  } catch {
    return false;
  }
}

/**
 * The sentence that says what is wrong with the folder `--app` names, or undefined: it must exist, be a folder, hold the program `aim`, `chrome-sandbox` and `resources/aim`, and not lie inside
 * the smoke's own work or logs folder (the run deletes both before it reads the app, so an app inside one would be deleted first). Asked in `main`, before anything is made or touched.
 */
export function appFolderProblem(folder, { smokeDir, logsDir, stat = statSync, real = realpathSync }) {
  const about = `preflight:app: --app names ${folder}, which`;
  const lacking = missingPart(folder, stat);
  if (lacking !== undefined) return `${about} ${lacking}`;
  const canonical = (dir) => {
    try {
      return real(dir);
    } catch {
      return path.resolve(dir);
    }
  };
  const mine = canonical(folder);
  const within = [smokeDir, logsDir].find((dir) => isWithin(mine, canonical(dir)));
  return within === undefined ? undefined : `${about} is inside ${within}, which the run deletes at its start: give a folder outside it`;
}

/** Whether `child` is `parent` or lies under it, by path segments (a folder named `..x` is under its parent; a path that only starts with the parent's letters is not). */
function isWithin(child, parent) {
  const relative = path.relative(parent, child);
  return relative === '' || (relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative));
}

/** What `stat` says of `file` as one of `'folder'`, `'file'` or `'missing'`, or the error's code (`EACCES`, `ENOTDIR` ...) when it cannot be told. */
function kindOf(file, stat) {
  try {
    return stat(file).isDirectory() ? 'folder' : 'file';
  } catch (e) {
    return e?.code === 'ENOENT' ? 'missing' : (e?.code ?? 'unreadable');
  }
}

/** The sentence's end for what the folder given lacks (a missing folder, a file, a part of the app, or that it cannot be read, with the error's code), or undefined when it has all of it. */
function missingPart(folder, stat) {
  const kind = kindOf(folder, stat);
  if (kind === 'missing') return 'does not exist';
  if (kind === 'file') return "is a file, not the folder that holds the program aim (a package's opt/AIM)";
  if (kind !== 'folder') return `cannot be read (${kind})`;
  for (const [name, wanted, said] of [['aim', 'file', "holds no program aim (it is the folder that holds aim, a package's opt/AIM)"], ['chrome-sandbox', 'file', 'holds no chrome-sandbox beside the program aim'], ['resources/aim', 'folder', "holds no resources/aim folder (the app's server)"]]) {
    const found = kindOf(path.join(folder, ...name.split('/')), stat);
    if (found === wanted) continue;
    return found === 'missing' || found === 'file' || found === 'folder' ? said : `cannot be read (${found})`;
  }
  return undefined;
}

/**
 * The check of the app folder in the order that matters: the layout rule FIRST (a folder that is not the Linux app is refused, with its problems, before anything is built, ended or deleted),
 * then the fixture cards, then what a crashed earlier run left (`tidy`). `layout()` gives the problems, `cards()` and `tidy()` are asked in that order. Resolves with the layout's problems.
 */
export async function checkAppFolder({ layout, cards, tidy }) {
  const problems = layout();
  if (problems.length > 0) return problems;
  await cards();
  await tidy();
  return [];
}

/** The problems of the app folder given to the smoke, by the repository's own rule for the Linux app: `checkLayout` of scripts/build-desktop.mjs, target `linux`. */
export function layoutProblems(folder, { version, arch = process.arch, check = checkLayout }) {
  return check(folder, { version, target: 'linux', arch, key: platformKey('linux', arch) });
}

/** What the app's own Node, the program of the shell and the sandbox helper are called in the app's folder. */
export const linuxProgramsOf = (appDir, arch = process.arch) => ({
  exe: path.posix.join(appDir, 'aim'),
  helper: path.posix.join(appDir, 'chrome-sandbox'),
  node: path.posix.join(appDir, 'resources', 'aim', 'node', ...nodeProgramOf(platformKey('linux', arch)).split('/')),
  toolsDir: path.posix.join(appDir, 'resources', 'aim', 'tools', platformKey('linux', arch)),
});

/** The mode of `chrome-sandbox` in the app's copy (a number), or undefined when it is not there. */
export function helperMode(file, stat = statSync) {
  try {
    return stat(file).mode;
  } catch {
    return undefined;
  }
}

/** The sentence that refuses a run as the superuser (it has no sandbox route but a switch, which the smoke never passes, and it would make the read-only copy writable), or undefined. */
export const rootRefusal = (uid) => (uid === 0 ? 'preflight:app: refused: this is the superuser. On Linux the smoke runs the app as an unprivileged user with Chromium\'s sandbox on (a superuser has no route to the sandbox but a switch the smoke never passes, and could write to the read-only copy): run it as another user' : undefined);

/**
 * The stand-in of the Linux runs: a program of the app's own Node that waits to be told, then holds the web's port on the loopback address and says so. It also says what happens to it: each
 * connection (`connection`), the first line of EVERY request it is sent on a connection, in order, and whether the request carried the shell's secret header (`request {"line":"GET /api/health HTTP/1.1","header":false}`;
 * a request is told when its headers end, after the body its Content-Length names; bytes that never end a request are told, as one, when the connection closes or passes 8 KiB) and each signal it hears
 * (`signalled:<name>`), because the product, which ends a leftover AIM of the user's own by a SIGTERM (design 6.7; the Windows twin is ended by its handle), must end it by that one signal and send it nothing the smoke does not name
 * (`standinHeardProblems`). It never answers, so a client that follows the rules sends no second request before the first is answered; one that sends several anyway (or a script that pipelines them) is still
 * told in full. A SIGTERM is told and OBEYED, as a leftover AIM web obeys it (Node's default); any other signal is heard, not obeyed: the smoke ends the program only with SIGKILL, when it has to.
 */
export const STANDIN_SCRIPT_LINUX =
  String.raw`const net = require('node:net'); const say = (word) => process.stdout.write(word + '\n'); for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGQUIT', 'SIGUSR2']) process.on(name, () => { say('signalled:' + name); if (name === 'SIGTERM') process.exit(0); }); process.stdin.once('data', () => { net.createServer((socket) => { say('connection'); let text = ''; const tell = (head) => say('request ' + JSON.stringify({ line: head.split('\r\n')[0].slice(0, 200), header: /^x-aim-desktop:/im.test(head) })); const drain = () => { for (;;) { const end = text.indexOf('\r\n\r\n'); if (end < 0) break; const head = text.slice(0, end); const length = /^content-length:\s*(\d+)/im.exec(head); const whole = end + 4 + (length ? Number(length[1]) : 0); if (text.length < whole) break; tell(head); text = text.slice(whole); } if (text.length > 8192) { tell(text); text = ''; } }; socket.on('data', (chunk) => { text += chunk.toString('latin1'); drain(); }); socket.on('close', () => { if (text !== '') tell(text); }); socket.on('error', () => {}); }).listen({ port: Number(process.argv[1]), host: '127.0.0.1', exclusive: true }, () => say('listening')); }); setInterval(() => {}, 1000000); say('waiting');`;
