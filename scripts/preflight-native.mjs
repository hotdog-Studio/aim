#!/usr/bin/env node
// The native smoke test: builds the runnable folder (scripts/build-app.mjs), starts AIM from it on this machine
// the way a user would (`node dist/aim/start.mjs`, a free port, a temp config folder, fake devices, the test hooks, TZ=UTC, the proxy
// drop-in in <config>/plugins), runs the image smoke's HTTP steps against it (scripts/smoke.mjs with SMOKE_NATIVE=1), stops it with
// `node start.mjs stop` and requires exit 0, the lock released and no process left of the supervisor's tree. Then it ends AIM the hard way,
// once per shape, and requires that nothing stays running within 10 s and that the next start recovers:
//
//   Windows   the supervisor (`taskkill /F`, no /T), the worker, and the supervisor's own helper: the helper's kill-on-close job ends the rest
//   Linux     the worker (the supervisor ends the web), and the supervisor (SIGKILL): nothing may be left, because the supervisor gives its children a
//             pipe as standard input and they end when it does (the parent-death watch: the worker stops in order, the web exits); a
//             stop after a killed supervisor is an orderly one, so it is allowed what the stop command is allowed (STOP_GONE_LIMIT_MS)

// Every hard end is made with a REAL ffmpeg running: the smoke leaves the built-in video transform enabled in the settings, the run
// plugs a card whose one clip is long enough to keep an encode busy for many seconds, waits until an ffmpeg that is encoding it (found below the
// supervisor, named by pid and start time) is running, shows it alive once more, and only then ends AIM. On Windows that ffmpeg must be gone with
// the rest, within the same bound; one that is not fails the run with its pid and command line. Off Windows nothing ties the programs the worker
// started (the ffmpeg, the rclone rcd) to it: they outlive a killed WORKER, which is reported as a measured limit with pids and command lines
// and not required (ending them is a task for Windows to do; a pid and a start time to end them by is a later task); what a killed supervisor leaves is required
// to be nothing (the worker stops in order and ends them), and so is what the proper stop leaves: the last start is stopped with an encode running. The smoke also needs ffmpeg, ffprobe and rclone and fails with one plain message when one is
// missing: they are looked up with the worker's resolver, in the places the AIM under test looks (the tools folder, the bundled folder, PATH;
// AIM_BUNDLED_TOOLS_DIR and AIM_TOOLS_DIR pass through to it). In a checkout that fetched no tools of its own (the gate checkout, which has no vendor/)
// the build folder carries none (build:app says so) and the programs come from another checkout by that variable: "the way a user would" is then true
// of everything but the folder's own tools/, whose real placement and lookup only Jenkins' Windows image stage proves.
//
// Which Node starts AIM: when the fetched Node is there (`corepack pnpm tools:fetch --only=node`, found where the other fetched
// tools are, AIM_BUNDLED_TOOLS_DIR included) the build is made with `--with-node`, the run proves the folder's own Node loads better-sqlite3 (`proveOwnNode`) and
// AIM is started as the desktop app starts it, `<out>/node/node.exe <out>/start.mjs` (`<out>/node/bin/node` on Linux): the supervisor and its children then run under that Node. When it is not there the
// run is what it was, with this machine's Node, and one line at the start says so with the command that fetches it (`chooseNode`).
//
// It leaves nothing behind: every start is followed by the stop command or an end of its tree, and the temp folder is removed, also when a
// step fails (the `finally`). It takes two free ports (port 0) so it runs beside the dev stack and the e2e stack. It runs in `preflight` on
// Windows (after `test:ci`) and inside `preflight:linux`.
//
//   corepack pnpm preflight:native
//
// The orchestration is `runNative`, which takes everything that touches the system as `deps` (scripts/preflight-native.test.mjs drives it with
// a fake world); `main` wires the real ones and runs only when this file is the entry point.
import { execFile, spawn } from 'node:child_process';
import console from 'node:console';
import { closeSync, copyFileSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { readFile, readdir, readlink } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { pathToFileURL, URL } from 'node:url';
import { promisify } from 'node:util';
import { buildApp, findFetchedNode } from './build-app.mjs';
import { runner } from './run.mjs';
import { execBounded } from './bounds.mjs';
import { missingToolsMessage, NATIVE_TOOLS } from './smoke-options.mjs';
import { proveNativeModules } from './native-modules.mjs';
import { loadManifest, nodeProgramOf } from './tools-manifest.mjs';
import { descendants, endTree, lockPidOf, parseWindowsListing, systemTool, WINDOWS_LISTING } from './start.mjs';

// The listing, the parent test and the tree are start.mjs's (that file is copied alone and cannot import them); the harness and its tests use them from here.
export { descendants, olderThan, parseWindowsListing, systemTool } from './start.mjs';
export { execBounded } from './bounds.mjs';

const execFileAsync = promisify(execFile);

const { fetch, AbortSignal } = globalThis;
const ROOT = path.join(import.meta.dirname, '..');

/** How long a hard end may leave anything running (the job ends the tools within seconds). */
export const KILL_LIMIT_MS = 10_000;
/** How long after the stop command the tree may take to be gone: the supervisor and the web can need a moment more than the lock. */
export const STOP_GONE_LIMIT_MS = 15_000;
/** One program the script runs and reads (the process listing, taskkill, the HEIC and Node proofs): they answer in a second or two. */
const EXEC_LIMIT_MS = 30_000;
/**
 * From the start to the web answering its health route: the first start migrates the database and starts Next, CPU work (11 s on the PC that measured it; Jenkins's 2-core Windows
 * agent builds the folder about 8 times slower than that PC, so 90 s was within reach of it). A bound, not an expectation.
 */
export const HEALTH_LIMIT_MS = 300_000;
const POLL_MS = 500;
const LOCK_LIMIT_MS = 30_000;
/** How long after the long card is plugged an encoding ffmpeg may take to appear: the card is found by the next device poll (3 s), scanned, then encoded (8 to 11 s measured, CPU work: 60 s was within reach of a machine 8 times slower). */
export const ENCODE_LIMIT_MS = 180_000;
/** The long clip's length: x264's slow preset encodes 1080p at roughly 100 frames a second on a fast PC, so this runs for about 25 s or more, never the 2 s a kill needs. */
export const LONG_CLIP_SECONDS = 150;
/**
 * How long the ffmpeg may take to make the long clip. It is CPU work, so it grows with the machine: the 30 s every other tool gets ended it on the 2-core Windows agent.
 * Measured on a 12-thread PC: 5.9 s; pinned to two logical cores 17 s (one core 20 s). 600 s is 35 times the two-core figure, so a machine many times slower
 * than the agent still passes; it is a bound, not an expectation.
 */
export const LONG_CLIP_LIMIT_MS = 600_000;
/** The long clip's name on its card: the ffmpeg that encodes it has this name in its command line. */
export const LONG_CLIP_NAME = 'LONG0001.MP4';
/** The programs whose absence is one plain message (scripts/smoke-options.mjs). */
const TOOLS_USED = NATIVE_TOOLS;

/** The tools the AIM under test finds by its own environment: these two pass through `nativeEnv`, and name where to look. */
const TOOL_VARIABLES = new Set(['AIM_BUNDLED_TOOLS_DIR', 'AIM_TOOLS_DIR']);

// ── Pure helpers ─────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The environment of the AIM under test: `base` without every AIM_ variable (a dev stack's settings must not leak in) except the two that say
 * where programs are (`AIM_BUNDLED_TOOLS_DIR`, `AIM_TOOLS_DIR`: a checkout that fetched no tools is pointed at another one's), HOSTNAME (the
 * container's hostname is no address to listen on; the supervisor picks 127.0.0.1) and PORT, plus what the run sets.
 */
export function nativeEnv({ base, configDir, importDir, fakeDir, cardsDir, port, workerPort }) {
  const out = {};
  for (const [name, value] of Object.entries(base)) {
    const upper = name.toUpperCase();
    // APP_VERSION is dropped too: Jenkins sets it for every stage (the build's own version), and a folder that inherited it would have its worker say that version from the
    // build's variable, not from the folder: the run would never find a folder that does not know its own.
    if (TOOL_VARIABLES.has(upper) || (!upper.startsWith('AIM_') && upper !== 'HOSTNAME' && upper !== 'PORT' && upper !== 'APP_VERSION')) out[name] = value;
  }
  return {
    ...out,
    NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    TZ: 'UTC',
    PORT: String(port),
    AIM_AUTH: 'on',
    AIM_CONFIG_DIR: configDir,
    AIM_ALLOWED_ROOTS: importDir,
    AIM_FAKE_DEVICES: fakeDir,
    AIM_TEST_CARDS: cardsDir,
    AIM_TEST_HOOKS: '1',
    AIM_WORKER_URL: `http://127.0.0.1:${workerPort}`,
  };
}

/**
 * The problems of the worker's start line in a log (`aim v<version> starting`): its FIRST must name `version`, the one `source` says (the shell reported it). A worker that was never told its folder's
 * version says `dev` there (and writes it into every job manifest). Where the shell reported no version there is nothing to compare: `appProblems` says that.
 */
export function workerVersionProblems(text, version, what, source = 'the shell reported') {
  if (version === undefined) return [];
  const said = /aim v(\S+) starting/.exec(text);
  if (said === null) return [`${what}: expected the worker's start line "aim v${version} starting", observed ${text === '' ? 'no log' : 'the log without one'}`];
  if (said[1] === version) return [];
  return [`${what}: expected the worker's start line to name the version ${source}, ${version}, observed "${said[0]}"`];
}

/** One free port on the loopback address, by binding port 0. Two calls in a row may give the same port: use `freePorts`. */
function bindFree(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

/** `count` different free ports: all are held open until every one is known, then released. */
export async function freePorts(count) {
  const servers = Array.from({ length: count }, () => net.createServer());
  try {
    return await Promise.all(servers.map((server) => bindFree(server)));
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  }
}

/** One process from the text of `/proc/<pid>/stat` (`pid (name) state ppid ... starttime ...`); undefined when it is not one. */
export function parseProcStat(text) {
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open === -1 || close < open) return undefined;
  const fields = text.slice(close + 2).split(' ');
  const pid = Number(text.slice(0, open).trim());
  const ppid = Number(fields[1]);
  if (!Number.isInteger(pid) || !Number.isInteger(ppid)) return undefined;
  // starttime is field 22 of the line, which is fields[19] once pid and name are cut off.
  return { pid, ppid, started: fields[19] ?? '', name: text.slice(open + 1, close), state: fields[0] };
}

/** The path a `/proc/<pid>/exe` link reads, without the " (deleted)" the kernel appends when the program's file was removed or replaced. */
export function withoutDeletedMark(link) {
  const mark = ' (deleted)';
  return link.endsWith(mark) ? link.slice(0, -mark.length) : link;
}

/**
 * Every process on the machine as `{ pid, ppid, started, name }`. Windows asks PowerShell (from its absolute path) for the CIM process list,
 * which has parents (tasklist has none); elsewhere it reads /proc, which needs no `ps` (the Linux gate's image has none). `io` holds the
 * seams: `run(file, args)` resolves with stdout, `readdir(dir)` and `readFile(file)` as fs/promises.
 */
export async function listProcesses(platform, env, io) {
  if (platform === 'win32') {
    const powershell = systemTool(env, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return parseWindowsListing(await io.run(powershell, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_LISTING]));
  }
  const names = (await io.readdir('/proc')).filter((name) => /^\d+$/.test(name));
  const stats = await Promise.all(names.map((name) => io.readFile(`/proc/${name}/stat`).catch(() => undefined)));
  return stats.flatMap((text) => (text === undefined ? [] : [parseProcStat(text)].filter((p) => p !== undefined)));
}

/**
 * The command line of the process `pid` as one string; empty when it is not running or may not be read. Windows asks PowerShell (from its
 * absolute path) for the CIM process; elsewhere /proc/<pid>/cmdline is read and its NUL separators become spaces. `io` as for `listProcesses`.
 */
export async function commandLineOf(platform, env, io, pid) {
  if (!Number.isInteger(pid) || pid <= 0) return '';
  try {
    if (platform === 'win32') {
      const powershell = systemTool(env, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      // PowerShell writes to a pipe in the console's OEM code page (a `ü` comes back as U+FFFD) unless told: the command line of a folder with a non-ASCII letter is read as UTF-8.
      const script = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' | ForEach-Object { $_.CommandLine }`;
      return (await io.run(powershell, ['-NoProfile', '-NonInteractive', '-Command', script])).trim();
    }
    return (await io.readFile(`/proc/${pid}/cmdline`)).replaceAll('\0', ' ').trim();
  } catch {
    return '';
  }
}

/**
 * What the process `pid` runs, as the text the check compares with the folder's own Node (see `nodeRunProblems`): on Windows its command line, elsewhere the target
 * of /proc/<pid>/exe (the real path of its executable, which a process cannot rename the way Next's server renames its title and its command line), without the
 * " (deleted)" the kernel appends to a file that was removed. Empty when it cannot be read. `io` as for `listProcesses`, with `readlink(file)` too.
 */
export async function programOf(platform, env, io, pid) {
  if (platform === 'win32') return commandLineOf(platform, env, io, pid);
  if (!Number.isInteger(pid) || pid <= 0) return '';
  try {
    return withoutDeletedMark(await io.readlink(`/proc/${pid}/exe`));
  } catch {
    return '';
  }
}

/** The processes of `before` that `now` still lists with the same pid and creation time; a zombie (state Z: ended, waiting to be reaped) is not one. */
export function survivors(before, now) {
  return before.filter((b) => now.some((p) => p.pid === b.pid && p.started === b.started && p.state !== 'Z'));
}


/** The hard ends to try, in order: the shapes of the header. */
export function killShapes(platform) {
  return platform === 'win32' ? ['supervisor', 'worker', 'helper'] : ['worker', 'supervisor'];
}

/** True when the programs AIM starts end with it when it is ended hard: only Windows has the job that does that; a Linux ffmpeg is its own process group. */
export const toolsEndWithAim = (platform) => platform === 'win32';

/**
 * How long a hard end may leave anything running. A killed supervisor off Windows is not a hard end for the worker: the worker sees its standard input end and
 * stops in order, which the stop command is given STOP_GONE_LIMIT_MS for; every other end has KILL_LIMIT_MS.
 */
export function endLimitMs(platform, shape) {
  return platform !== 'win32' && shape === 'supervisor' ? STOP_GONE_LIMIT_MS : KILL_LIMIT_MS;
}

/** The process a shape kills: the supervisor itself, the worker (the lock holder), or the supervisor's own helper (its child named aim-helper). */
export function killTarget(shape, { tree, supervisorPid, lockPid }) {
  if (shape === 'supervisor') return supervisorPid;
  if (shape === 'worker') return lockPid;
  return tree.find((p) => p.ppid === supervisorPid && /^aim-helper(\.exe)?$/i.test(p.name))?.pid;
}

/** True for a program of AIM's own Windows job that is not one of the three (the helper that ends the job, and the console host of a child). */
const isHelperProcess = (p) => /^(aim-helper|conhost)(\.exe)?$/i.test(p.name);

/**
 * The three that make AIM, found by their place in the supervisor's tree and never by a process's name or command line (Next's server renames its own process:
 * `next-server (v16.4.5)`): the supervisor, the worker (the lock's pid) and the web, which is the supervisor's other child (the helpers of the Windows job are not).
 * Returns `[{ role, pid }]` for those that are there.
 */
export function appRoles({ tree, supervisorPid, lockPid }) {
  const roles = [];
  if (tree.some((p) => p.pid === supervisorPid)) roles.push({ role: 'the supervisor', pid: supervisorPid });
  if (tree.some((p) => p.pid === lockPid)) roles.push({ role: 'the worker', pid: lockPid });
  for (const p of tree) {
    if (p.ppid === supervisorPid && p.pid !== lockPid && p.pid !== supervisorPid && !isHelperProcess(p)) roles.push({ role: 'the web', pid: p.pid });
  }
  return roles;
}

/**
 * Whether the command line `line` starts the program `program`: its first word is that path (Windows: either slash and any case; a quoted word too), followed by the end
 * of the line, a space or the closing quote. A path that holds a space is read right on Windows, where the command line quotes it, because the program's own text is
 * compared and not a word cut at the first space.
 */
export function runsProgram(line, program, platform) {
  const norm = (text) => (platform === 'win32' ? text.replaceAll('/', '\\').toLowerCase() : text);
  const text = norm(line.trim());
  const rest = text.startsWith('"') ? text.slice(1) : text;
  const wanted = norm(program);
  return rest.startsWith(wanted) && (rest.length === wanted.length || /^["\s]/.test(rest.charAt(wanted.length)));
}

/**
 * What is wrong when AIM was started with the build folder's own Node `node`: the supervisor, the worker and the web must each run exactly that
 * program. `seen` maps a pid to what it runs, `programOf`'s answer: the command line on Windows (`runsProgram`), the real path of the executable elsewhere
 * (/proc/<pid>/exe, which no process can rename: compared with `node`, the folder's Node by real path); `''` when it could not be read, `null` when the process ended
 * before it could. Returns sentences naming the role, the pid and what it runs; empty when all is right.
 */
export function nodeRunProblems({ tree, supervisorPid, lockPid, seen, node, platform }) {
  const roles = appRoles({ tree, supervisorPid, lockPid });
  const what = platform === 'win32' ? 'command line' : 'executable';
  const runs = (text) => (platform === 'win32' ? runsProgram(text, node, platform) : text === node);
  const problems = [];
  for (const { role, pid } of roles) {
    const text = seen.get(pid);
    if (text === null) problems.push(`${role} (pid ${pid}) ended before what it runs could be read`);
    else if (!runs(text ?? '')) problems.push(`${role} (pid ${pid}) does not run the build folder's own Node ${node}: its ${what} is ${text || '(unreadable)'}`);
  }
  for (const [role, pid] of [['supervisor', supervisorPid], ['worker', lockPid]]) {
    if (!roles.some((r) => r.pid === pid)) problems.push(`the ${role} (pid ${pid}) is not in ${describeAll(tree)}`);
  }
  if (!roles.some((r) => r.role === 'the web')) problems.push(`the supervisor has no child besides the worker (and the Windows job's helpers): no web in ${describeAll(tree)}`);
  return problems;
}

/** True for the process of ffmpeg itself (not ffprobe, not a program whose name merely contains it). */
export const isFfmpeg = (p) => /^ffmpeg(\.exe)?$/i.test(p.name);

/** True for the process of rclone itself (the exporter's `rcd`). */
export const isRclone = (p) => /^rclone(\.exe)?$/i.test(p.name);

/** True when `commandLine` is the encode of the long clip: x264 asked for, and the clip named (case does not matter on Windows). */
export const isLongEncode = (commandLine) => commandLine.includes('libx264') && commandLine.toLowerCase().includes(LONG_CLIP_NAME.toLowerCase());

/** The arguments of the ffmpeg that makes the long clip: a synthetic 1080p picture, encoded fast and small (the file is about 16 MB). */
export function longClipArgs(out, seconds = LONG_CLIP_SECONDS) {
  return ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', `testsrc2=size=1920x1080:rate=30:duration=${seconds}`, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '45', '-pix_fmt', 'yuv420p', out];
}

/** Makes the long clip with `ffmpegFile` at `out`, with its own bound (LONG_CLIP_LIMIT_MS); a bound that ends the ffmpeg is named. */
export function makeLongClip(ffmpegFile, out, exec = execFileAsync, limitMs = LONG_CLIP_LIMIT_MS) {
  return execBounded(ffmpegFile, longClipArgs(out), limitMs, 'ffmpeg did not finish making the long clip', exec);
}

/** The big file's name on its card, a photo (kind of file the folder exporter copies as it is, with no tool's work before the copy). */
export const BIG_FILE_NAME = 'BIG00001.JPG';
/**
 * The big file's size. The worker's stop ends a running import at the next FILE boundary: an encode or an rclone copy is cut at once, but the folder exporter's copy of the file in hand (read, hashed, written,
 * synced) runs to its end (`hashingCopy` is given no signal), and a stop that is asked for while it runs waits for it, however long it takes (the worker has no time limit for the file in flight). 4 GiB took 7.7 s to copy on a fast development PC (2 GiB in 3.8 s,
 * NVMe, 12 threads); the Windows agent (a VM on two cores) is expected to take longer, which is the point and is not measured. The card needs the file, and the folder exporter's destination needs the same room
 * again (a job is refused when the free space is less than its own size): 8 GiB in all, and the smoke removes the card as soon as the quit is over.
 */
export const BIG_FILE_BYTES = 4 * 2 ** 30;

/**
 * Makes the big file at `out` (its folders too): `header` (a real photo's first bytes, so the worker reads it as a photo) and then zeros up to `bytes`, made by stretching the file, which is instant: no gigabytes are
 * written here (the file system reads the rest as zeros; on a file system with sparse files it takes no room either). The size must hold the header.
 */
export function makeBigFile(out, header, bytes) {
  if (bytes < header.length) throw new Error(`the big file's size (${bytes} bytes) is smaller than its header (${header.length} bytes)`);
  mkdirSync(path.dirname(out), { recursive: true });
  const fd = openSync(out, 'w');
  try {
    writeSync(fd, header);
    ftruncateSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
}

/**
 * The finished copy of the big file that the part `part` is copying (the worker writes `.<name>.<12 hex>.part` beside the destination and renames it to `<name>` when it is done), or undefined when `part` is
 * not the big file's part. Used to take the 4 GiB copy away once the old app has stopped.
 */
export function bigCopyOf(part) {
  const at = Math.max(part.lastIndexOf('/'), part.lastIndexOf('\\')) + 1;
  const named = /^\.(.+)\.[0-9a-f]{12}\.part$/.exec(part.slice(at));
  return named?.[1] === BIG_FILE_NAME ? part.slice(0, at) + BIG_FILE_NAME : undefined;
}

/** The committed picture the built HEIC decoder is run on (a 320-pixel scene, 660 bytes). */
export const HEIC_FIXTURE = path.join('test', 'fixtures', 'heic', 'scene-320.heic');

/**
 * The built-in HEIC decoder is a child process of its own, `worker/dist/heif-wasm-child.mjs`, which only a BUILT folder has: every test runs its TypeScript source, and
 * on Windows it is the only HEIC path there is. A packaging change that lost the file, libheif-js or its .wasm would leave every gate green and every HEIC import failing.
 * This starts the built file with the folder's own arguments (as heif-decode.ts does) on the committed picture and requires a JPEG back. `run(file, args)` resolves with
 * stdout and rejects with the child's words (`stderr`) on a non-zero exit; `read(file)` gives the bytes of the output. Resolves with the JPEG's size.
 */
export async function proveHeifChild({ run, node, childFile, src, out, read }) {
  try {
    await run(node, ['--no-warnings', childFile, src, out, '80', '64000000', String(256 * 1024 * 1024)]);
  } catch (e) {
    const said = String(e?.stderr ?? '').trim() || (e instanceof Error ? e.message : String(e));
    throw new Error(`the built HEIC decoder ${childFile} did not convert ${src}: ${said.split(/\r?\n/)[0]}`);
  }
  const bytes = read(out);
  if (bytes.length < 100 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    throw new Error(`the built HEIC decoder ${childFile} exited 0 but ${out} is not a JPEG (${bytes.length} bytes)`);
  }
  return bytes.length;
}

/**
 * Which Node starts AIM in the smoke. When the fetched Node is there (`found`, from `findFetchedNode`) the build is made with `--with-node` and AIM is started as
 * the desktop app starts it, `<out>/node/node.exe start.mjs` (`<out>/node/bin/node start.mjs` on Linux): the supervisor, and with it the worker and the web, run under the folder's own Node.
 * When it is not there the smoke runs as it always did, with this machine's Node, and the line says so with the reason and the command that fetches it: the two
 * runs never differ silently. Resolves `{ withNode, node, version, line }`; `line` is one line of output.
 */
export function chooseNode({ found, out, machineNode }) {
  if (found.ok) {
    const program = nodeProgramOf(found.key);
    const node = path.join(out, 'node', ...program.split('/'));
    return { withNode: true, node, version: found.node.version, line: `preflight:native: Node: the build folder's own ${found.node.version} (${node}); AIM starts as the app starts it: node/${program} start.mjs` };
  }
  const fetchWith = found.command === undefined ? '' : '; fetch it with: ' + found.command;
  return { withNode: false, node: machineNode, version: undefined, line: `preflight:native: Node: no fetched Node: ${found.reason}; AIM starts with this machine's Node (${machineNode}), not the build folder's own${fetchWith}` };
}

/** What the build folder's own Node runs to prove it loads better-sqlite3: resolved from the worker's bundle (`process.argv[1]`), as the worker resolves it, and opens a database. */
const OWN_NODE_SCRIPT =
  "const { createRequire } = require('node:module'); const Database = createRequire(process.argv[1])('better-sqlite3'); const db = new Database(':memory:'); " +
  "const one = db.prepare('SELECT 1 AS one').get().one; db.close(); console.log(JSON.stringify({ node: process.version, abi: process.versions.modules, one }));";

/**
 * The build folder's own Node is run, not only found: it must be the Node the manifest pins and it must load the folder's better-sqlite3 (a native module bound to
 * one Node ABI) from the deployed worker and open a database. `run(file, args)` resolves with stdout and rejects with the Node's words (`stderr`) on a non-zero exit;
 * `workerMain` is `<out>/worker/dist/main.mjs`, the file the worker's own requires resolve from; `version` is the pinned one (`24.22.3`). Resolves with a sentence.
 */
export async function proveOwnNode({ run, node, workerMain, version }) {
  let text;
  try {
    text = await run(node, ['-e', OWN_NODE_SCRIPT, workerMain]);
  } catch (e) {
    const said = String(e?.stderr ?? '').trim() || (e instanceof Error ? e.message : String(e));
    throw new Error(`the build folder's own Node ${node} could not load better-sqlite3 from ${workerMain}: ${said.split(/\r?\n/)[0]}`);
  }
  let answer;
  try {
    answer = JSON.parse(text);
  } catch {
    throw new Error(`the build folder's own Node ${node} printed something that is not its answer: ${String(text).trim().slice(0, 120)}`);
  }
  if (answer.node !== `v${version}`) throw new Error(`the build folder's own Node ${node} is Node ${answer.node}, not the ${version} the manifest pins`);
  if (answer.one !== 1) throw new Error(`the build folder's own Node ${node} loaded better-sqlite3, which answered ${answer.one} to SELECT 1`);
  return `the build folder's own Node ${answer.node} (ABI ${answer.abi}) opened an in-memory SQLite database through better-sqlite3 from ${workerMain}`;
}

/** The rclone config of the run: one remote named `local` of the local file system, which needs no network and no profile. */
export const RCLONE_CONF = '[local]\ntype = local\n';

/** Names processes for a message: `node(1234)`. */
export const describeAll = (list) => list.map((p) => `${p.name}(${p.pid})`).join(', ');

// ── The run ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The whole run; resolves with the exit code. `deps`:
 *   platform, log(line), now() ms, sleep(ms), nodeLine (optional: the one line that says which Node starts AIM, printed before the build), ownNode (optional: the build folder's own Node file, when AIM is started with it: each start then checks with programOf(pid) that the supervisor, worker and web run it; ownNode is the real path off Windows), requireTools() (throws the plain message when a program the smoke needs is missing),
 *   build(), prepare() (makes the temp folders and the drop-in), makeLongClip(), plugLongCard() (the card of the long clip appears as a
 *   card is plugged), removeLongCard(), commandLine(pid) -> string, cleanupFolders(),
 *   start() -> { pid, result }  (result is undefined until the process has ended, then { code, signal }),
 *   healthy() -> boolean (one probe of GET /api/health), smoke() -> exit code, stop() -> { code, output },
 *   list() -> processes, readLockPid() -> pid | undefined, pidAlive(pid), kill(pid) (a hard end of that one process), endTree(pid), showAimLog(),
 *   folderVersion() -> the first line of the built folder's VERSION file, or undefined, aimLogFile (the path of AIM's log, for the sentence about a log that cannot be read) and readAimLog() -> AIM's log so far (the first start's worker must name that version),
 *   and optionally interrupted() -> true once the run was told to stop (the next wait ends the run, which cleans up).
 */
export async function runNative(deps) {
  const d = deps;
  const startedAt = d.now();
  /** Everything ever seen under a started supervisor: the cleanup's list of what must not outlive the run. */
  const known = new Map();
  /** The supervisors started and not yet seen to end. */
  const open = new Set();
  let previousLock;
  /** What a hard end showed that is a known limit and not a failure; the summary line repeats it. */
  const findings = [];

  const check = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  /** Calls `attempt` every POLL_MS until it answers true or `limitMs` is up; resolves with the last answer. */
  async function poll(attempt, limitMs) {
    const end = d.now() + limitMs;
    for (;;) {
      if (d.interrupted?.()) throw new Error('interrupted (Ctrl+C or SIGTERM)');
      if (await attempt()) return true; // NOSONAR S9382: a poll, each round depends on the last
      if (d.now() >= end) return false;
      await d.sleep(POLL_MS); // NOSONAR S9382: a poll
    }
  }
  /**
   * The process listing, trusted only when it holds this script's own process: a listing that failed in a way that still printed
   * something (an empty or cut-off one) would otherwise read as "everyone is gone".
   */
  async function listed() {
    const list = await d.list();
    if (d.ownPid !== undefined && !list.some((p) => p.pid === d.ownPid)) {
      throw new Error(`the process listing does not include this script (pid ${d.ownPid}): its answer cannot be trusted`);
    }
    return list;
  }
  async function snapshot(proc) {
    const tree = descendants(await listed(), proc.pid);
    for (const p of tree) known.set(p.pid, p);
    return tree;
  }
  async function goneWithin(tree, limitMs) {
    let left = tree;
    await poll(async () => {
      left = survivors(tree, await listed());
      return left.length === 0;
    }, limitMs);
    return left;
  }
  async function endedWithin(proc, limitMs) {
    await poll(() => Promise.resolve(proc.result !== undefined), limitMs);
    return proc.result;
  }

  /** Starts AIM and waits until it is healthy; the lock must name a new, live worker (a recovery when the last one was ended hard). */
  async function startAim(label) {
    d.log(`preflight:native: start (${label})`);
    const proc = d.start();
    open.add(proc);
    // The tree is recorded however the wait ends (healthy, late, interrupted, ended): the script ends what it started in its `finally`,
    // and a stop command that answers "not running" to a worker that is up late ends nothing.
    let healthy;
    let listFailure;
    try {
      healthy = await poll(() => (proc.result === undefined ? d.healthy() : Promise.resolve(true)), HEALTH_LIMIT_MS);
    } finally {
      listFailure = await snapshot(proc).then(() => undefined, (e) => e);
    }
    check(healthy && proc.result === undefined, proc.result === undefined ? `AIM was not healthy within ${HEALTH_LIMIT_MS / 1000} s` : `AIM ended while starting (${JSON.stringify(proc.result)})`);
    if (listFailure !== undefined) throw listFailure;
    // The web answers its health route as soon as the database is migrated, which a second start finds done: the worker may not hold the lock yet.
    let lock;
    await poll(async () => {
      lock = await d.readLockPid();
      return lock !== undefined && lock !== previousLock && d.pidAlive(lock);
    }, LOCK_LIMIT_MS);
    check(lock !== undefined && d.pidAlive(lock), 'the lock names no live worker after the start');
    check(lock !== previousLock, `the start did not take over the lock (still pid ${lock})`);
    const tree = await snapshot(proc);
    check(tree.length >= 3, `the supervisor's tree holds ${tree.length} process(es) (${describeAll(tree)}); expected the supervisor, the worker and the web`);
    d.log(`preflight:native: healthy: ${describeAll(tree)}`);
    if (d.ownNode !== undefined) await checkOwnNode(proc, tree, lock);
    return { proc, tree, lock };
  }

  /**
   * When AIM was started with the build folder's own Node (`d.ownNode`, its file), the live processes are asked what they run: the supervisor, the worker and the web must
   * each be that program, whatever the folder's own code does to start them (a later change to the supervisor's commands would otherwise go unseen). A failure names each
   * process that is not, with its command line.
   */
  async function checkOwnNode(proc, tree, lock) {
    const given = { tree, supervisorPid: proc.pid, lockPid: lock };
    const roles = appRoles(given);
    const read = await Promise.all(roles.map(async ({ pid }) => [pid, await programOfOnce(pid)]));
    const problems = nodeRunProblems({ ...given, seen: new Map(read), node: d.ownNode, platform: d.platform });
    check(problems.length === 0, `AIM was started with the build folder's own Node ${d.ownNode} but ${problems.join('; ')}`);
    d.log(`preflight:native: Node: the supervisor, the worker and the web (${roles.map((r) => r.pid).join(', ')}) all run ${d.ownNode}`);
  }

  /** The worker's start line in AIM's log names the version of the built folder (its VERSION file): the folder knows its own version, whatever the environment held. */
  async function checkWorkerVersion() {
    const wanted = await d.folderVersion();
    check(wanted !== undefined && wanted !== '', 'the built folder has no VERSION file with a version on its first line');
    const log = await readAimLogOnce();
    const problems = workerVersionProblems(log, wanted, "AIM's log of the first start", 'in the VERSION file of the built folder');
    check(problems.length === 0, problems.join('; '));
    d.log(`preflight:native: the worker says it is version ${wanted}, the version of the built folder`);
  }

  /** AIM's log as it is now; a log that cannot be read is said as a sentence of this smoke's own, with the system's code. */
  async function readAimLogOnce() {
    try {
      return await d.readAimLog();
    } catch (error) {
      throw new Error(`AIM's log ${d.aimLogFile} could not be read (${error?.code ?? 'no code'}), so the worker's start line could not be checked`);
    }
  }

  /** What `pid` runs; an answer that is empty (a PowerShell call that timed out, a busy machine) is asked once more, and one that stays empty is told from a process that ended meanwhile (`null`). */
  async function programOfOnce(pid) {
    let text = await d.programOf(pid);
    if (text === '') {
      await d.sleep(500);
      text = await d.programOf(pid);
    }
    return text === '' && !d.pidAlive(pid) ? null : text;
  }

  /**
   * Waits until an ffmpeg below `proc` is encoding the long clip, then takes the tree again: the ffmpeg must still be in it (it was running
   * just now, as the kill comes), so the kill can only meet a running encode. Resolves with that tree and the ffmpeg's entry in it.
   */
  async function encodeRunning(proc) {
    let found;
    await poll(async () => {
      for (const p of descendants(await listed(), proc.pid).filter((q) => isFfmpeg(q))) {
        if (isLongEncode(await d.commandLine(p.pid))) { // NOSONAR S9382: a handful of processes, asked one by one
          found = p;
          return true;
        }
      }
      return false;
    }, ENCODE_LIMIT_MS);
    check(found !== undefined, `no ffmpeg was encoding the long clip within ${ENCODE_LIMIT_MS / 1000} s of plugging its card (the smoke leaves the video transform enabled in the settings; AIM's log says why not)`);
    const tree = await snapshot(proc);
    const still = tree.find((p) => p.pid === found.pid && p.started === found.started);
    check(still !== undefined, `the ffmpeg (pid ${found.pid}) that was encoding the long clip had ended before the kill: the clip is too short`);
    return { tree, encode: still };
  }

  /** The command line of each process still running after a hard end, for a message (it is still there to ask): `; <name> pid N command line: ...` each, or nothing. */
  async function commandLines(left) {
    let text = '';
    for (const p of left) text += `; ${p.name} pid ${p.pid} command line: ${(await d.commandLine(p.pid)) || '(unreadable)'}`; // NOSONAR S9382: the survivors of one end, a few
    return text;
  }

  /** The stop command, then: exit 0, the tree gone, the lock released, and on Windows the supervisor's own exit 0. */
  async function stopAndVerify({ proc, tree, lock }) {
    const stopped = await d.stop();
    check(stopped.code === 0 && stopped.output.includes('AIM stopped'), `node start.mjs stop exited ${stopped.code}: ${stopped.output.trim()}`);
    const left = await goneWithin(tree, STOP_GONE_LIMIT_MS);
    check(left.length === 0, `after the stop command ${describeAll(left)} still run(s)`);
    const result = await endedWithin(proc, STOP_GONE_LIMIT_MS);
    open.delete(proc);
    check(result !== undefined, 'the supervisor did not end after the stop command');
    // Off Windows the supervisor's own exit code after a stop is non-zero by today's rule for a worker that exits without a forwarded signal.
    if (d.platform === 'win32') check(result.code === 0, `the supervisor ended with ${JSON.stringify(result)} after the stop command, not 0`);
    const held = await d.readLockPid();
    check(held === undefined || !d.pidAlive(held), `the lock is still held by pid ${held}`);
    previousLock = lock;
    d.log(`preflight:native: stop ok: exit 0, "AIM stopped", nothing left, lock released`);
  }

  /**
   * What a hard end left, judged: nothing may be left, the ffmpeg least of all. Off Windows the programs AIM starts are not tied to the worker
   * (the job that ends them is a Windows one): the ffmpeg of an encode and the rclone rcd of the exporter outlive a killed WORKER. They are a measured
   * limit, reported with pid and command line and ended here; anything else that was not started by the worker (the web) must be gone. A killed
   * SUPERVISOR leaves nothing at all: its worker stops in order and ends its tools, its web exits (the parent-death watch). `tree` is the tree before
   * the end: the worker's tools are what is below it.
   */
  async function judgeEnd({ shape, pid, left, took, encode, tree }) {
    const below = new Set(shape === 'worker' ? descendants(tree, pid).map((p) => p.pid) : []);
    // Only the two programs the worker is known to start and not to end with it are excused; any other process below it is a failure.
    const tools = toolsEndWithAim(d.platform) ? [] : left.filter((p) => p.pid !== pid && below.has(p.pid) && (isFfmpeg(p) || isRclone(p)));
    const others = left.filter((p) => !tools.includes(p));
    check(others.length === 0, `after the end of the ${shape} (pid ${pid}) ${describeAll(others)} still run(s) after ${took} s${await commandLines(others)}`);
    d.log(`preflight:native: the ${shape} ended hard with ffmpeg(${encode.pid}) encoding: ${tools.length === 0 ? 'nothing' : 'nothing but what the worker started'} left after ${took} s`);
    // What is a known limit and not a failure: the ffmpeg and the rclone rcd of a killed worker.
    if (tools.length > 0) await reportLimit({ shape, left: tools, took });
  }

  /** A known limit of a native run off Windows: said once with names, pids and command lines, remembered for the summary, the processes ended. */
  async function reportLimit({ shape, left, took }) {
    const found = `${left.length} process(es) survived a killed ${shape}`;
    findings.push(found);
    d.log(
      `preflight:native: FINDING: the ${shape} ended hard on ${d.platform}: ${found} (${describeAll(left)}) after ${took} s${await commandLines(left)}; a known limit of a native Linux run ` +
        `(nothing ends what a killed worker started: an ffmpeg that was encoding, the rclone rcd), measured and not required; this script ends them`,
    );
    // The report took a while (a command line is asked for each): only a process that is still the one that was listed is ended, never a later one that took its pid.
    for (const p of survivors(left, await listed())) await d.endTree(p.pid); // NOSONAR S9382: a handful of processes, ended one by one
  }

  /**
   * One hard end, with an ffmpeg encoding: nothing may be running within `endLimitMs`, the ffmpeg included (off Windows a killed worker's own tools
   * excepted: they are reported and ended).
   */
  async function hardEnd(shape) {
    const started = await startAim(`before the kill of the ${shape}`);
    const { proc, lock } = started;
    await d.plugLongCard();
    const { tree, encode } = await encodeRunning(proc);
    const pid = killTarget(shape, { tree, supervisorPid: proc.pid, lockPid: lock });
    check(pid !== undefined, `no ${shape} process to end in ${describeAll(tree)}`);
    d.log(`preflight:native: ffmpeg(${encode.pid}) is encoding the long clip; ending the ${shape} (pid ${pid})`);
    const killedAt = d.now();
    await d.kill(pid);
    const limit = endLimitMs(d.platform, shape);
    const left = await goneWithin(tree, limit);
    const took = ((d.now() - killedAt) / 1000).toFixed(1);
    await judgeEnd({ shape, pid, left, took, encode, tree });
    await endedWithin(proc, limit);
    open.delete(proc);
    previousLock = lock;
    // The card goes before the next start, so that start does not find it and begin the encode again by itself.
    await d.removeLongCard();
  }

  let failure;
  try {
    await d.requireTools();
    if (d.nodeLine !== undefined) d.log(d.nodeLine);
    d.log('preflight:native: building the folder');
    await d.build();
    d.prepare();
    await d.makeLongClip();

    const first = await startAim('the first start');
    const smoked = await d.smoke();
    check(smoked === 0, `the smoke test exited ${smoked}`);
    // Only now: the worker writes its start line later than it takes the lock the start waited for, and a smoke that passed needed its API to answer, so the line is in the log.
    await checkWorkerVersion();
    first.tree = await snapshot(first.proc);
    await stopAndVerify(first);

    for (const shape of killShapes(d.platform)) await hardEnd(shape); // NOSONAR S9382: each end needs the last one's recovery

    // The last start recovers from the hard ends, and is stopped the proper way with an encode running: the stop must end the ffmpeg too
    // (it is in the tree that has to be gone), which is what no hard end proves off Windows.
    const last = await startAim('the recovery after the last hard end');
    await d.plugLongCard();
    const busy = await encodeRunning(last.proc);
    d.log(`preflight:native: ffmpeg(${busy.encode.pid}) is encoding the long clip; stopping AIM`);
    await stopAndVerify({ ...last, tree: busy.tree });
  } catch (e) {
    failure = e instanceof Error ? e.message : String(e);
    d.log(`preflight:native: FAILED: ${failure}`);
    d.showAimLog();
  } finally {
    failure = await tidyUp(failure);
  }

  /**
   * The end of every run: whatever happened, and whatever the stop command said, the stop command for a supervisor still up (its answer is
   * dropped: it says "not running" to a worker that is late), then the end of every supervisor this script started that is still running,
   * then every process ever seen below one, then the folders. No step may skip the next or hide the failure that brought the run here:
   * resolves with that failure, or with the first problem of the clean-up itself.
   */
  async function tidyUp(failure) {
    let result = failure;
    for (const proc of open) {
      if (proc.result === undefined) await d.stop().catch(() => undefined); // NOSONAR S9382: at most one running AIM
    }
    for (const proc of open) {
      if (proc.result === undefined) await endQuietly(proc.pid); // NOSONAR S9382: at most one running AIM
    }
    const leftovers = await cleanup();
    if (leftovers > 0) result ??= `${leftovers} process(es) of AIM were still running at the end of the run and were ended`;
    try {
      d.cleanupFolders();
    } catch (e) {
      const why = `could not remove the temp folders: ${e instanceof Error ? e.message : String(e)}`;
      d.log(`preflight:native: ${why}`);
      result ??= why;
    }
    return result;
  }

  /** Ends one process tree; a failure is one log line (the clean-up goes on). */
  async function endQuietly(pid) {
    try {
      await d.endTree(pid);
    } catch (e) {
      d.log(`preflight:native: could not end pid ${pid}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Ends everything ever seen below a supervisor that is still there; with no usable listing, only the supervisors are ended (done above). */
  async function cleanup() {
    let alive;
    try {
      alive = survivors([...known.values()], await listed());
    } catch (e) {
      d.log(`preflight:native: could not list the processes (${e instanceof Error ? e.message : String(e)}); only the supervisors this script started were ended`);
      return 0;
    }
    for (const p of alive) await endQuietly(p.pid); // NOSONAR S9382: each end is a taskkill or a signal; the order does not matter, the count does
    return alive.length;
  }

  const minutes = ((d.now() - startedAt) / 60_000).toFixed(1);
  if (failure !== undefined) d.log(`preflight:native FAILED in ${minutes} min`);
  else d.log(findings.length === 0 ? `preflight:native PASSED in ${minutes} min` : `preflight:native PASSED in ${minutes} min, with a known limit on ${d.platform}: ${findings.join('; ')}`);
  return failure === undefined ? 0 : 1;
}

// ── The real world ───────────────────────────────────────────────────────────────────────────────────────────────────

/** Runs a program from its absolute path with an argument array; resolves with its stdout. */
function execText(file, args) {
  return execBounded(file, args, EXEC_LIMIT_MS);
}

/** True when `pid` exists (signal 0). */
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** One probe of the web's health route: true for a 200. */
async function probe(url) {
  try {
    return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(3000) })).status === 200;
  } catch {
    return false;
  }
}

/** Wires `runNative` to this machine: a temp workspace, real processes, the real build. */
export async function main() {
  const platform = process.platform;
  const [port, workerPort] = await freePorts(2);
  const url = `http://127.0.0.1:${port}`;
  const appDir = path.join(ROOT, 'dist', 'aim');
  // The folder's own Node when the fetched one is there, else this machine's, said in one line (chooseNode).
  const choice = chooseNode({ found: findFetchedNode({ root: ROOT, platform, arch: process.arch, manifest: loadManifest(), env: process.env }), out: appDir, machineNode: process.execPath });
  const { run, exitCode } = runner(ROOT, process.env);
  let work;
  let logFd;
  let longClip;
  let ffmpegFile;
  let interrupted = false;
  /** The run's temp folder, made on first use: the tool check needs the config folder's name before the build has run. */
  const workDir = () => (work ??= mkdtempSync(path.join(realpathSync.native(tmpdir()), 'aim-native-')));
  const fakeDir = () => path.join(workDir(), 'fake');
  const ioOf = { run: execText, readFile: (file) => readFile(file, 'utf8'), readlink: (file) => readlink(file) };
  // A Ctrl+C or a SIGTERM ends the run at its next wait, through the same clean-up as a failed step. (The smoke and the build share the console and end themselves.)
  for (const signal of platform === 'win32' ? ['SIGINT', 'SIGBREAK', 'SIGTERM'] : ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      interrupted = true;
    });
  }
  const logFile = () => path.join(workDir(), 'aim.log');
  const env = () =>
    nativeEnv({
      base: process.env,
      configDir: path.join(workDir(), 'config'),
      importDir: path.join(workDir(), 'import'),
      fakeDir: fakeDir(),
      cardsDir: path.join(ROOT, 'test', 'fixtures', 'cards'),
      port,
      workerPort,
    });
  const deps = {
    platform,
    interrupted: () => interrupted,
    ownPid: process.pid,
    nodeLine: choice.line,
    // The folder's Node by its real path off Windows (what /proc/<pid>/exe says); read when the first start asks, after the build made the file.
    get ownNode() {
      if (!choice.withNode) return undefined;
      return platform === 'win32' ? choice.node : realpathSync.native(choice.node);
    },
    log: (line) => console.log(line),
    now: () => Date.now(),
    sleep: (ms) => sleepMs(ms),
    /** ffmpeg, ffprobe and rclone are looked up by the worker's resolver with the AIM's own environment; where ffmpeg is stays for the long clip. */
    async requireTools() {
      const tools = await import(new URL('../apps/worker/src/tools.ts', import.meta.url).href);
      const aimEnv = env();
      tools.configureTools({ configDir: aimEnv.AIM_CONFIG_DIR, env: aimEnv, platform });
      const found = await Promise.all(TOOLS_USED.map((name) => tools.resolveTool(name)));
      const missing = TOOLS_USED.filter((_, i) => found[i]?.runnable !== true);
      if (missing.length > 0) throw new Error(missingToolsMessage(platform, missing));
      ffmpegFile = found[TOOLS_USED.indexOf('ffmpeg')].path;
    },
    async build() {
      const cards = await exitCode(process.execPath, [path.join(ROOT, 'scripts', 'make-fixture-cards.mjs')]);
      if (cards !== 0) throw new Error(`make-fixture-cards exited ${cards}`);
      await buildApp({ root: ROOT, out: appDir, platform, withNode: choice.withNode });
      await proveNativeModules({ platform, arch: process.arch, withNode: choice.withNode, appDir, root: ROOT, manifest: loadManifest(), env: process.env, log: (line) => console.log(`preflight:native: ${line}`) });
      if (choice.withNode) console.log(`preflight:native: ${await proveOwnNode({ run: execText, node: choice.node, workerMain: path.join(appDir, 'worker', 'dist', 'main.mjs'), version: choice.version })}`);
      const jpeg = await proveHeifChild({
        run: execText,
        node: choice.node,
        childFile: path.join(appDir, 'worker', 'dist', 'heif-wasm-child.mjs'),
        src: path.join(ROOT, HEIC_FIXTURE),
        out: path.join(workDir(), 'heic-proof.jpg'),
        read: (file) => readFileSync(file),
      });
      console.log(`preflight:native: the built HEIC decoder converted ${HEIC_FIXTURE} to a JPEG of ${jpeg} bytes`);
    },
    prepare() {
      const dir = workDir();
      for (const name of ['config', 'import', 'fake', 'rclone-out', path.join('config', 'plugins'), path.join('config', 'rclone')]) mkdirSync(path.join(dir, name), { recursive: true });
      copyFileSync(path.join(ROOT, 'apps', 'worker', 'test', 'fixtures', 'plugins', 'proxy-transform.mjs'), path.join(dir, 'config', 'plugins', 'proxy-transform.mjs'));
      // The rclone exporter's remote: a `local` remote in the config the worker's own rclone is told with --config (never the user's profile).
      writeFileSync(path.join(dir, 'config', 'rclone', 'rclone.conf'), RCLONE_CONF);
      logFd = openSync(logFile(), 'a');
    },
    /** The clip the kill cases encode, made once with the resolved ffmpeg: a synthetic picture, so no file of the machine is read. */
    async makeLongClip() {
      longClip = path.join(workDir(), LONG_CLIP_NAME);
      await makeLongClip(ffmpegFile, longClip);
    },
    /** Appears the way a card is plugged: made under a dot name (the fake source skips those) and then renamed into place. */
    plugLongCard() {
      const staged = path.join(fakeDir(), '.long-card');
      rmSync(staged, { recursive: true, force: true });
      mkdirSync(path.join(staged, 'DCIM', '100LONG'), { recursive: true });
      copyFileSync(longClip, path.join(staged, 'DCIM', '100LONG', LONG_CLIP_NAME));
      renameSync(staged, path.join(fakeDir(), 'long'));
    },
    removeLongCard() {
      rmSync(path.join(fakeDir(), 'long'), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    },
    commandLine: (pid) => commandLineOf(platform, process.env, ioOf, pid),
    programOf: (pid) => programOf(platform, process.env, ioOf, pid),
    start() {
      const child = spawn(choice.node, [path.join(appDir, 'start.mjs')], { cwd: appDir, env: env(), stdio: ['ignore', logFd, logFd], windowsHide: true });
      const proc = { pid: child.pid, result: undefined };
      child.on('exit', (code, signal) => {
        proc.result = { code, signal };
      });
      child.on('error', (err) => {
        proc.result = { code: null, signal: null, error: err.message };
      });
      return proc;
    },
    healthy: () => probe(url),
    smoke: () =>
      exitCode(process.execPath, [path.join(ROOT, 'scripts', 'smoke.mjs')], {
        env: {
          SMOKE_URL: url,
          SMOKE_EXPORT_ROOT: path.join(work, 'import'),
          SMOKE_IMPORT_DIR: path.join(work, 'import'),
          SMOKE_NATIVE: '1',
          SMOKE_RCLONE_DIR: path.join(work, 'rclone-out'),
          SMOKE_CONFIG_DIR: path.join(work, 'config'),
          SMOKE_FAKE_DIR: fakeDir(),
        },
      }),
    async stop() {
      const { code, output } = await run(process.execPath, [path.join(appDir, 'start.mjs'), 'stop'], { env: env(), capture: true });
      return { code, output };
    },
    list: () => listProcesses(platform, process.env, { run: execText, readdir, readFile: (file) => readFile(file, 'utf8') }),
    async readLockPid() {
      try {
        return lockPidOf(await readFile(path.join(workDir(), 'config', 'aim.lock'), 'utf8'));
      } catch {
        return undefined;
      }
    },
    pidAlive,
    async kill(pid) {
      if (platform === 'win32') await execText(systemTool(process.env, 'taskkill.exe'), ['/PID', String(pid), '/F']);
      else process.kill(pid, 'SIGKILL');
    },
    endTree: (pid) => endTree(pid, { platform, grace: false }),
    folderVersion() {
      try {
        return readFileSync(path.join(appDir, 'VERSION'), 'utf8').split('\n', 1)[0].trim();
      } catch {
        return undefined;
      }
    },
    aimLogFile: logFile(),
    readAimLog: () => readFileSync(logFile(), 'utf8'),
    showAimLog() {
      try {
        const lines = readFileSync(logFile(), 'utf8').split('\n');
        console.log(`--- the last ${Math.min(lines.length, 80)} lines of AIM's log ---\n${lines.slice(-80).join('\n')}\n---`);
      } catch {
        console.log('(AIM wrote no log)');
      }
    },
    cleanupFolders() {
      if (logFd !== undefined) closeSync(logFd);
      if (work !== undefined) rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    },
  };
  return runNative(deps);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main();
}
