// What the app smoke does differently on Linux: the pieces of its world that have no Windows twin. The Linux smoke is GIVEN a built AppImage and builds nothing: it copies the file into
// the smoke's folder, starts it from there with `APPIMAGE_EXTRACT_AND_RUN=1` (the runtime extracts the app into a folder under the run's own temp folder and starts the shell from it), and
// reads where the app really is from the shell's own `exe` link once it runs. These are the plain parts: the fake programs and their markers, the launch's environment, the app's places,
// and the answers to "which process is the shell". scripts/preflight-app.mjs wires them in; scripts/app-linux.test.mjs runs them on every platform where it can.
import { Buffer } from 'node:buffer';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { withoutDeletedMark } from './preflight-native.mjs';
import { nodeProgramOf, platformKey } from './tools-manifest.mjs';

/**
 * The programs the run puts first on the app's PATH, each a script that writes a marker and ends with 1: the app must not start any of them. They are the programs the product ships its own
 * copy of (a camera's gphoto2, the thumbnails' and transforms' ffmpeg, the Perl and ExifTool that read a file's metadata), so a start of one is a lookup that went to the PATH.
 */
export const FAKE_PROGRAMS = ['gphoto2', 'ffmpeg', 'perl', 'exiftool'];

/** The text of one fake program: it appends its name and arguments to its marker in `markers` and ends with 1. */
export function fakeScript(name, markers) {
  const marker = path.posix.join(markers, name).replaceAll("'", String.raw`'\''`);
  return `#!/bin/sh\necho "${name} $*" >> '${marker}'\nexit 1\n`;
}

/** Makes the folder of the fakes and the folder of the markers, and one executable script for each of `FAKE_PROGRAMS` in the first. `io` is the file system's seam. */
export function writeFakes({ folder, markers, io = { mkdir: (dir) => mkdirSync(dir, { recursive: true }), write: writeFileSync, chmod: chmodSync } }) {
  io.mkdir(folder);
  io.mkdir(markers);
  for (const name of FAKE_PROGRAMS) {
    const file = path.posix.join(folder, name);
    io.write(file, fakeScript(name, markers));
    io.chmod(file, 0o755);
  }
}

/** The markers that exist in `markers`, as `[{ program, lines }]` in the order of `FAKE_PROGRAMS`; `lines` is what each start of the program wrote. `io` is the file system's seam. */
export function readMarkers({ markers, io = { exists: existsSync, read: (file) => readFileSync(file, 'utf8') } }) {
  return FAKE_PROGRAMS.flatMap((program) => {
    const file = path.posix.join(markers, program);
    if (!io.exists(file)) return [];
    const lines = io.read(file).split('\n').filter((line) => line !== '');
    return [{ program, lines: lines.length === 0 ? [program] : lines }];
  });
}

/** The first thing wrong with the fakes of a run's PATH, or an empty list: the PATH starts with the fakes' folder, and each fake is there and executable (`io.executable(file)`). */
export function fakesProblems({ pathValue, folder, io = { executable: (file) => existsSync(file) } }) {
  const problems = [];
  if (pathValue.split(':')[0] !== folder) problems.push(`the PATH given to the app: expected it to start with the fakes folder ${folder}, observed ${JSON.stringify(pathValue.split(':')[0])}`);
  for (const name of FAKE_PROGRAMS) {
    if (!io.executable(path.posix.join(folder, name))) problems.push(`the PATH given to the app: expected the fake ${name} in ${folder}, executable, observed none`);
  }
  return problems;
}

/** Variables the app under test never inherits on Linux: Chromium's own settings (the path of a sandbox helper), the buses (the app is given none) and every `XDG_*` (the real session's runtime folder holds the session bus). */
export const LINUX_DROPPED = /^(CHROME_|DBUS_|XDG_)/i;

/** The longest a socket's path may be (`sun_path`, with its end). */
const SOCKET_PATH_MAX = 108;
/** The worker's lock socket in the temp folder: `aim-lock-<uuid>.sock` (apps/worker/src/config-dir.ts `lockPipeName`). */
const LOCK_SOCKET_NAME_LENGTH = 'aim-lock-'.length + 36 + '.sock'.length;

/** The sentence that says the run's temp folder is too long for the worker's lock socket, or undefined: the socket's path is `<temp>/aim-lock-<uuid>.sock` and may be 108 bytes at most. */
export function lockSocketProblem(tmpdir) {
  const bytes = Buffer.byteLength(tmpdir) + 1 + LOCK_SOCKET_NAME_LENGTH;
  return bytes <= SOCKET_PATH_MAX ? undefined : `the run's temp folder ${tmpdir}: expected the worker's lock socket in it to fit ${SOCKET_PATH_MAX} bytes, observed ${bytes}`;
}

/** What follows from the folder the runtime extracted the app into: the program, its own Node and its tools, by the app's layout. `arch` is Node's (`x64`, `arm64`). */
export function appPlaces(appDir, arch) {
  const key = platformKey('linux', arch);
  return {
    appDir,
    node: path.posix.join(appDir, 'resources', 'aim', 'node', ...nodeProgramOf(key).split('/')),
    toolsDir: path.posix.join(appDir, 'resources', 'aim', 'tools', key),
  };
}

/** The folder the shell's own `exe` link says it runs from (the link reads `<path> (deleted)` when the file was replaced), or undefined when it is not the app's program `aim`. */
export function appDirOfExe(link) {
  if (typeof link !== 'string') return undefined;
  const exe = withoutDeletedMark(link);
  return path.posix.isAbsolute(exe) && path.posix.basename(exe) === 'aim' ? path.posix.dirname(exe) : undefined;
}

/** The program the AppImage runtime starts in the folder it unpacked the app into: every AppImage has it, and it starts the app with the runtime's variables. */
export const unpackedProgramOf = (appDir) => path.posix.join(appDir, 'AppRun');

/**
 * What is wrong with the runtime's variables read from the shell `pid`'s environment (`variables`, the ones present of APPIMAGE, APPDIR, ARGV0 and OWD) for a launch of the unpacked app: APPIMAGE and APPDIR must be there, and APPDIR
 * (without its trailing slashes) must be the folder the start learned, `appDir`. Returns the problems, and the program to launch (undefined while a problem is that APPDIR is missing).
 */
export function unpackedLaunchProblems({ variables, appDir, pid }) {
  const problems = ['APPIMAGE', 'APPDIR'].filter((name) => !variables[name]).map((name) => `expected the environment of the shell (pid ${pid}) to hold ${name}, which the AppImage runtime sets, observed none`);
  if (!variables.APPDIR) return { problems, program: undefined };
  const program = unpackedProgramOf(variables.APPDIR);
  if (path.posix.dirname(program) !== appDir) problems.push(`expected APPDIR in the environment of the shell (pid ${pid}) to be the folder the app runs from, ${appDir}, observed ${variables.APPDIR}`);
  return { problems, program };
}

/**
 * The shell among the processes of the tree the runtime started: the child of the runtime (`runtimePid`) that runs the program `aim` of an app folder (told by its `exe` link, which no process
 * can rename; the entries of `tree` carry it as `exe`). The runtime itself, which runs the AppImage file, is never the shell; undefined when there is none yet.
 */
export function shellOf(runtimePid, tree) {
  return tree.find((p) => p.ppid === runtimePid && appDirOfExe(p.exe) !== undefined);
}

