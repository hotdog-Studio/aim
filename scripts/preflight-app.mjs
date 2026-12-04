#!/usr/bin/env node
// The app smoke (Task 222, design 6.13): the first time the desktop app runs for real, on this machine, every time the gate runs.
//
//   corepack pnpm preflight:app [--fetch] [--keep-logs]          (Windows)
//   corepack pnpm preflight:app --app=<folder> [--keep-logs]     (Linux: the folder that holds the program `aim`, an unpacked app: linux-unpacked)
//
// It builds the unpacked app (`build:desktop --dir`; `--fetch`, when given, is handed on to that build and never added here: a build without it downloads
// nothing and says what to fetch once), copies it to a folder whose name has a space and a non-ASCII letter under dist/desktop-smoke (inside the checkout, so a
// leftover process is found by its program lying inside the workspace), and starts it with a throw-away profile (also there), the fake devices, the test hooks,
// an environment user for the browser path and a PATH that holds none of the tools. The shell is told `AIM_DESKTOP_SMOKE=<file>` and writes what it observed
// (apps/desktop/src/smoke.ts); this script requires it, in the order below, and stops at the first red step with what it expected and what it saw:
//
//   1  `AIM.exe --quit` with no AIM running: exit 0 at once.
//   2  the first start: the shell's file (the window loaded the app signed in, the bridge, each tool and where it was found, the folders it reports all inside
//      the throw-away profile, the header rule as Chromium keeps it); the processes (every one a program of the app's folder, the supervisor, the worker and
//      the web on AIM's own Node, the window's secret in the environment of the supervisor and the web only and in no command line); scripts/smoke.mjs against
//      the app's server, signing in as a browser with the password; a second launch (refused the lock and acknowledged by the running AIM, both said in its own output; it starts no second server); `AIM.exe --quit` against the running app:
//      exit 0, an orderly stop in the log, nothing left of the tree.
//   3  the shell killed outright during a real encode: nothing left, the stop in the log; the app started again AT ONCE, without waiting for the killed AIM.exe's exit: its own output shows either
//      a normal start (the lock was free) or the shell's lock-refused, waiting and lock-taken lines (the killed AIM.exe still held the lock); either way it waits for the old supervisor that still
//      stops (the shell says so in its output), loads signed in, and recovers the job; then that app is quit with an import running (`AIM.exe --quit`, ended once the stop is seen in the supervisor's log)
//      and launched again at once: an AIM that is stopping acknowledges nothing, so the launch's own output shows the lock-refused, waiting and lock-taken lines, it loads signed in, the old AIM
//      ended with exit 0 and left nothing, and the interrupted job reads failed (interrupted); that app is killed in its turn and `AIM.exe --quit` right after answers 0 only once nothing of it runs.
//   4  a run from a copy of the app that nothing may write to (a deny entry on its folder): every page the browser visits is served, nothing under the folder
//      is written, and the folder is the same after every run.
//   5  an impostor that takes AIM's port after the shell's free check and answers the health route 200 (the hostile shape: it wants the window's proof): it gets no request with the header and no page (a request for the
//      proof may reach it, a nonce and no secret), it is NOT ended, and the window shows the failed page that names the port, whichever of the proof and the web's end comes first,
//      and the program that holds it (on both systems: Linux reads it from /proc).
//   6  a leftover AIM on the port BEFORE the start: a stand-in made from the app's own server Node, of this user, already holds the saved web port with no lock held; the
//      shell ends it before it steps around the port, says so in its output, keeps the saved port (desktop.json is not rewritten) and the window loads the app signed in.
//   7  a leftover AIM on the port at RACE time: the same stand-in takes the port after the shell's free check and before the web binds; the shell ends it, says so, starts
//      again once, and the window loads the app signed in.
//
// Every run ends with the app gone (`--quit`, or the kill of step 3) and nothing of it running under dist/desktop-smoke; the folder is removed at the start and
// at the end, and on a red run the logs of every run are copied to dist/desktop-smoke-logs first (their path is printed). On Linux the smoke is GIVEN the app and builds nothing (it checks the folder
// with the Linux layout rule, runs as an unprivileged user with Chromium's sandbox on and proves the sandbox from outside: scripts/app-linux.mjs, docs/testing.md, "The app's smoke on Linux"); without --app it prints a
// line that reads as a skip. Elsewhere one line says the app is not built there and the stage passes. The orchestration is `runApp`, which takes everything that touches the system as `deps`
// (scripts/preflight-app.test.mjs drives it with a fake world); `main` wires the real ones and runs only when this file is the entry point.
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import console from 'node:console';
import { closeSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile as readFileAsync, readdir as readdirAsync, readlink as readlinkAsync } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { URL, pathToFileURL } from 'node:url';
import { RELAUNCH_WAIT_MS } from '../apps/desktop/src/relaunch.ts';
import { NAV_ACTIONS, SMOKE_VARIABLE, STATE_WAIT_MS } from '../apps/desktop/src/smoke.ts';
import { portTakenText } from '../apps/desktop/src/texts.ts';
import { EXTERNAL_OPEN_LIMIT } from '../apps/desktop/src/window.ts';
import {
  BROWSER_PAGES, PROGRAM_NAME, QUIT_LOG, accountDeny, ackedLaunchProblems, appProblems, budgetProblems, buildProblems, fuseProblems, impostorProblems, interruptedJobProblems, isHtmlPage, killedShellProblems, leftoverProblems, loadedAppProblems, logProblems, manifestProblems, navigationProblems, pathProblems,
  readFailure, lastLinesWords, launchWaitSteps, lockTakenMsOf, previousRunProblems, printedLines, processProblems, relaunchProblems, reportProblems, sandboxHelperProblems, sandboxProblems, sandboxSummary, sessionCookieOf, splitSmokeOutput, standinHeardProblems, standinRequests, startLeftoverProblems, stopTookOf, unreadableLines, visitProblems, waitedMsOf, windowProblems, workerLateNote,
} from './app-checks.mjs';
import { inspectLinux, inspectProcesses, linuxProcessesUnder, processesUnder } from './app-inspect.mjs';
import {
  STANDIN_SCRIPT_LINUX, SYSTEM_PROGRAMS, appFolderProblem, checkAppFolder, endTreeLinux, helperMode, layoutProblems, linkSystemPrograms, linuxProgramsOf, makeTreeReadOnly, makeTreeWritable, pidAliveLinux, rootRefusal, systemPathLine,
} from './app-linux.mjs';
import { defenderLine, readDefender, reasonOf, sampleProcesses, sampleWords, startSampler } from './kill-sample.mjs';
import { BIG_FILE_BYTES, BIG_FILE_NAME, ENCODE_LIMIT_MS, appRoles, bigCopyOf, commandLineOf, describeAll, freePorts, isFfmpeg, isLongEncode, listProcesses, LONG_CLIP_NAME, makeBigFile, makeLongClip, nodeRunProblems, programOf, RCLONE_CONF, survivors, workerVersionProblems } from './preflight-native.mjs';
import { execBounded } from './bounds.mjs';
import { runner } from './run.mjs';
import { NATIVE_TOOLS } from './smoke-options.mjs';
import { descendants, endTree, lockPidOf, systemTool } from './start.mjs';

const { fetch, AbortSignal } = globalThis;

const ROOT = path.join(import.meta.dirname, '..');
/** The photo whose first bytes head the big file: the basic fixture card's, which the run makes before any card is plugged, so the worker reads the big file as a photo. */
const BIG_HEADER_FILE = path.join(ROOT, 'test', 'fixtures', 'cards', 'basic', 'DCIM', '100MSDCF', 'DSC00001.JPG');
/** Where the unpacked app is built (`build:desktop --dir`), and where the smoke works: inside the checkout, removed at the start and at the end. */
export const UNPACKED = path.join(ROOT, 'dist', 'desktop', 'win-unpacked');
export const SMOKE_DIR = path.join(ROOT, 'dist', 'desktop-smoke');
/** Where the logs of a red run are kept (the smoke's own folder is removed). */
export const LOGS_DIR = path.join(ROOT, 'dist', 'desktop-smoke-logs');
/** The copy of the app and the user of the throw-away profile: each has a space and a non-ASCII letter (review focus 2). */
export const APP_FOLDER = 'Jos\u00e9 M\u00fcller app';
export const USER_FOLDER = 'Jos\u00e9 M\u00fcller';

/**
 * Every bound of the run, in one place: a wait is a bound with its number, and no bare sleep proves anything. A bound is a limit, not an expectation: each one that waits for work that scales
 * with the machine leaves at least ten times the slowest time it took on the PC that timed it (task w3clip, two stamped runs); `quitEarlyExtraMs` guards a product limit and is added to what the same run measured, and `killGoneMs` is a ceiling a little above the supervisor's own bound
 * (43 s).
 */
export const LIMITS = {
  /**
   * From the launch to the shell's file saying the app's page was loaded and asked: the first start migrates the database and starts Next (150 s), and the shell then waits up to
   * STATE_WAIT_MS for a worker that answers later than the web (the web is healthy once the database is migrated; the worker listens after its drop-ins). Every start that waits for the
   * file has that wait on top.
   */
  startMs: 150_000 + STATE_WAIT_MS,
  /** From the launch to the failed page of the impostor run. */
  failedPageMs: 90_000,
  /**
   * From the launch to the app loaded signed in after the leftover was ended: the first web ends at once, the supervisor's stop asks a worker that has not written its token for at most
   * ASK_WAIT_MS (10 s) and ends it, the leftover is ended, and the second start is a whole start.
   */
  leftoverMs: 270_000 + STATE_WAIT_MS,
  /** The stand-in says it listens within this of being told to. */
  standinMs: 10_000,
  /** After the start, the lock must name the live worker. */
  lockMs: 30_000,
  /** `AIM.exe --quit` against the running app: the orderly stop, an import gets its 30 s. */
  quitMs: 60_000,
  /**
   * What `AIM.exe --quit` against an app whose start failed (the impostor run) may take BEYOND the warm bare `AIM.exe --quit` of the same run on the same machine (`earlyQuitLimitMs`: the shorter of the first run's two bare quits): the quit is a cold start
   * of the app's own program, which is what the bare one measures, and then the stop, which may reach the supervisor before the worker has written its token and then waits for the token for at most
   * ASK_WAIT_MS (10 s) and ends the worker. Before that it waited the whole kill delay: 38 s in all, 36 s beyond the start. A fixed number would measure the machine (a start of 1.5 to 3 s on the development PC
   * is several times that on a slow one), so the limit is what the run measured plus this: the 10 s wait and 15 s of margin, below the 36 s a regression adds on any machine.
   */
  quitEarlyExtraMs: 25_000,
  /**
   * The start made right after the shell was killed, at once, with the killed AIM.exe perhaps still holding the profile's lock: the shell's own relaunch wait (it asks for the lock again for up to RELAUNCH_WAIT_MS, 90 s, after the 3 s it
   * looks for an acknowledgement) and then a whole start, which waits for the old run's stop (an import gets 30 s; 45 s at worst) when that is still going on.
   */
  afterKillStartMs: RELAUNCH_WAIT_MS + 150_000 + STATE_WAIT_MS,
  /**
   * The launch made at once after `AIM.exe --quit` was asked to stop an app that imports: the old AIM is stopping and writes no acknowledgement, so the launch looks for one for 3 s, says it waits, asks for the lock again for up
   * to RELAUNCH_WAIT_MS (90 s) from the refusal, and then makes a whole start.
   */
  afterQuitStartMs: RELAUNCH_WAIT_MS + 150_000 + STATE_WAIT_MS,
  /** The pause between two looks at the supervisor's log for the line that says the stop began: short, because the launch must reach the lock while the old AIM still holds it (the stop it asks for lasts only as long as the big file's copy still has to run, and that copy has been running since its `.part` appeared). */
  stopPollMs: 100,
  /** `AIM.exe --quit` right after the app was killed: it answers only once the old server is gone (its bound is 90 s). */
  quitAfterKillMs: 100_000,
  /**
   * The FIRST `AIM.exe --quit` of a run, with no AIM running: the first start of a program that was copied a moment before (a cold start; the program is read and scanned for the first time) and the install-folder listing.
   * It took 43401 ms (build 19) and 43664 ms (build 20) on the Jenkins Windows agent (the-windows-agent, a Windows 11 VM), against 2 to 6.7 s on the development PC; ten times the slowest, 43.7 s, is 437 s, kept at 440 s.
   */
  quitNothingMs: 440_000,
  /**
   * The launches of `--quit` with nothing running that come after the first (the hostile environment's, and the one asked once more after a red first): the program has been started before, so the start is expected to be warm.
   * Measured: on the development PC a whole bare `--quit` takes 2 to 6.7 s (ten times the slowest, 67 s, is kept at 70 s). On the agent only one later launch has been timed, the one asked once more in build 20: 316 ms, but it
   * ended on the failing path before its wait, so it shows a warm start of the program up to that point and not a `--quit` through its whole wait, which no run on the agent has timed yet.
   */
  quitWarmMs: 70_000,
  /** The quit of an app still up when the run ends on a red step: the orderly quit of `quitMs` (1.3 to 3.3 s measured). */
  tidyQuitMs: 40_000,
  /** A second launch of the app exits at once. */
  secondLaunchMs: 20_000,
  /** The app's own window is listed among the visible windows of its processes (it is made visible at once; each look is one WMI/PowerShell inspection, 1.8 s measured, so this is ten of them at the least). */
  windowMs: 30_000,
  /** The first instance is told of the second launch (it writes the count into its file) within this after the second one exited. */
  toldMs: 10_000,
  /** One program the script runs and reads (icacls, taskkill, the clip's ffmpeg). */
  execMs: 60_000,
  /**
   * The folders' removal: tries, and the pause that grows by this much after each failed one (Node's linear back-off): an entry that stays locked costs 500 x (1 + 2 + ... + 15) ms, 60 s, not 15 x 500 ms
   * (a virus scanner may hold some of the 11,000 files of the app's folder for a while; the run does this at its start and again at its end).
   */
  rmRetries: 15,
  rmRetryMs: 500,
  /** The tree after a quit. */
  goneMs: 20_000,
  /** The tree after the shell was killed outright: the supervisor's stop is orderly (an import gets 30 s) and the shell's children end with it. */
  killGoneMs: 60_000,
  /**
   * While the run waits for the killed AIM.exe's exit it reads the process and its tree every `sampleEveryMs` (the next read is asked for that long after the last one answered), as information only; one read is one
   * PowerShell query of a handful of processes, cut by Node after `sampleMs` (0.7 to 2.4 s on the development PC in six timed runs, beside 2.0 to 2.7 s for the process listing over every process). Neither is a limit of the run: a read that is cut is a failed sample, and
   * the wait for the exit does not depend on any of them.
   */
  sampleEveryMs: 2000,
  sampleMs: 15_000,
  /** After the long card is plugged, an ffmpeg encoding it must appear: the device poll (3 s), the scan, then the encode (4 to 6 s measured); the native smoke's own wait. */
  encodeMs: ENCODE_LIMIT_MS,
  /** While waiting for the big file's copy, the job list is read (a login and a request) once in this many looks, to end the wait at once on a job that failed before any copy began (a refusal for room). */
  copyJobLookRounds: 10,
  /** After the big card is plugged, its file's copy must be in flight (a `.part` in the import folder): the same device poll, scan and date reads as the encode's, and then the copy begins at once. */
  copyBeginsMs: ENCODE_LIMIT_MS,
  /** The impostor must be placed within this after the supervisor's log file appears. */
  impostorMs: 30_000,
  /** One browser request. */
  requestMs: 30_000,
  pollMs: 500,
  /** The pause between two looks for the supervisor's log file when the impostor is waiting: short, so the impostor is in place before the web binds. */
  impostorPollMs: 15,
};

/**
 * The limit of the impostor run's quit: `bareQuitMs` (the WARM bare `AIM.exe --quit` of the first run: the shorter of its two, the first being a cold start) plus `LIMITS.quitEarlyExtraMs`.
 * It follows the machine and still catches the regression, whose extra wait is the same on any machine. The impostor run's quit is a later, warm start; a base that included the cold start
 * would put the limit above the regression on a machine whose cold start is much slower than its warm one (cold 20 s, warm 8 s: a limit of 45 s against a regression of 44 s).
 */
export const earlyQuitLimitMs = (bareQuitMs) => bareQuitMs + LIMITS.quitEarlyExtraMs;

/**
 * The one line of information that says what the app reported for its home folder and its Pictures folder (the shell's file, `app.paths`; the shell writes its own words, `(the system names none: ...)`,
 * for a folder the system cannot name). Nothing is judged on it: it is how a console shows whether the system named a Pictures folder for the throw-away profile.
 */
export function foldersLine(report) {
  const said = (name) => report?.app?.paths?.[name] ?? '(not reported)';
  return `preflight:app: the app says its home folder is ${said('home')} and its Pictures folder is ${said('pictures')}`;
}

/** Names of the five runs. */
const MAIN = 'main';
const READ_ONLY = 'read-only';
const IMPOSTOR = 'impostor';
const LEFTOVER = 'leftover';
const LEFTOVER_START = 'leftover-start';

/** The environment variables the app under test never inherits: this checkout's AIM_ settings, APP_VERSION (the build's own, which Jenkins sets for every stage), and everything that makes an Electron program behave as something else. */
const DROPPED = /^(AIM_|ELECTRON_|APP_VERSION$|NODE_OPTIONS$|NODE_ENV$|HOSTNAME$|PORT$)/i;
/** The variables the run points into its throw-away profile. */
const PROFILE_VARIABLES = new Set(['USERPROFILE', 'HOME', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'HOMEDRIVE', 'HOMEPATH']);

/** Whether the process that runs this script has the variable that makes an Electron program run as plain Node (an Electron-based editor sets it). */
export const hasRunAsNode = (env) => Object.keys(env).some((name) => name.toUpperCase() === 'ELECTRON_RUN_AS_NODE');

/** The one line that says the variable is removed from the app's environment. */
export const RUN_AS_NODE_LINE = "preflight:app: ELECTRON_RUN_AS_NODE is set in this environment (an Electron-based editor sets it) and is removed from the app's: with it an Electron program runs as plain Node and the run would prove nothing";

/** The PATH of the app under test: the system's own folders, which hold none of the programs AIM uses. */
export const appPath = (systemRoot) => `${path.win32.join(systemRoot, 'System32')};${systemRoot}`;

/**
 * What a Linux run's environment also drops: Chromium's own settings (`CHROME_*`: the path of a sandbox helper), the buses (`DBUS_*`: the app is given none), and every `XDG_*` (the real
 * session's runtime folder holds its sockets, among them the session bus; the four that matter are set again below, in the profile). The display's variables pass.
 */
const LINUX_DROPPED = /^(CHROME_|DBUS_|XDG_)/i;

/** Windows: the profile's variables, the PATH of the system's own two folders. */
const windowsProfileVariables = (run, systemRoot) => {
  const drive = path.win32.parse(run.profile).root.replace(/\\$/, '');
  return { PATH: appPath(systemRoot), USERPROFILE: run.profile, HOMEDRIVE: drive, HOMEPATH: run.profile.slice(drive.length), LOCALAPPDATA: run.local, APPDATA: run.roaming, TEMP: run.temp, TMP: run.temp };
};

/** Linux: the home and the four folders Electron and the shell read their places from, all inside the run's own profile, and a PATH that is one folder the run made (`run.pathDir`). */
const linuxProfileVariables = (run) => ({ PATH: run.pathDir, HOME: run.profile, XDG_CONFIG_HOME: run.configHome, XDG_DATA_HOME: run.dataHome, XDG_CACHE_HOME: run.cacheHome, TMPDIR: run.temp });

/**
 * The environment of the app under test: `base` without this checkout's AIM_ settings, APP_VERSION and ELECTRON_*, NODE_OPTIONS, NODE_ENV, HOSTNAME and PORT, with the
 * user's profile folders, TEMP and TMP pointed into the run's throw-away profile (so nothing of the real profile is read or written, and the profile's folder has a
 * space and a non-ASCII letter), a PATH that holds none of the tools, and the app's own settings: the fake devices, the test hooks, the user for the browser path,
 * the import folder and the shell's file. `run` is `{ profile, local, roaming, temp, shellFile, fakeDir, cardsDir, importDir, user, password }`.
 */
export function appEnv({ base, run, systemRoot, platform = 'win32' }) {
  const kept = Object.fromEntries(Object.entries(base).filter(([name]) => !DROPPED.test(name) && !PROFILE_VARIABLES.has(name.toUpperCase()) && name.toUpperCase() !== 'PATH' && !(platform === 'linux' && LINUX_DROPPED.test(name))));
  return {
    ...kept,
    ...(platform === 'linux' ? linuxProfileVariables(run) : windowsProfileVariables(run, systemRoot)),
    TZ: 'UTC',
    NEXT_TELEMETRY_DISABLED: '1',
    [SMOKE_VARIABLE]: run.shellFile,
    AIM_FAKE_DEVICES: run.fakeDir,
    AIM_TEST_CARDS: run.cardsDir,
    AIM_TEST_HOOKS: '1',
    AIM_USERNAME: run.user,
    AIM_PASSWORD: run.password,
    AIM_IMPORT_ROOT: run.importDir,
  };
}

const json = (value) => JSON.stringify(value);

/** What a program that is told to run as Node and to load a file of its caller's choosing would obey (the fuses of apps/desktop/electron-builder.config.mjs are what make AIM.exe ignore it). */
export const HOSTILE_ENVIRONMENT = { ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--require=aim-smoke-this-file-does-not-exist.js --inspect=0' };

/**
 * What the system said when a program could not be started (the child's `error` event): its code, its message, the system call, and how long after the start call it came. It is neither an exit
 * nor a program cut after its bound: nothing of the program's own ran, as far as anyone can tell.
 */
export function startFailureOf(error, afterMs, program) {
  const failure = { code: error?.code ?? 'no code', message: String(error?.message ?? error), syscall: error?.syscall ?? 'no system call', afterMs };
  return program === undefined ? failure : { ...failure, program };
}

/** The words for a program the system could not start: the code and the message, and the program's path when the message does not hold it (a start call that throws says only `spawn EPERM`; the child's error names the path). */
const startFailureText = (failure) => {
  const named = failure.program === undefined || failure.message.includes(failure.program) ? '' : `, program ${failure.program}`;
  return `could not be started (${failure.code}: ${failure.message}${named})`;
};

/** How a launch of the app ended, for a message: `exit 0`, `no exit` when it was cut after its bound, or what the system said when it could not be started. */
export function endOf(launch) {
  if (launch.startFailure !== undefined) return startFailureText(launch.startFailure);
  return launch.timedOut ? 'no exit' : `exit ${launch.code}`;
}

/** Whether a launch ended with exit 0 within its bound: a program that could not be started is never that, whatever code the record carries. */
export const exitedZero = (launch) => launch.startFailure === undefined && !launch.timedOut && launch.code === 0;

/** How a long-running start's `result` is said in a message: the raw record, or what the system said when the program could not be started. */
export const resultOf = (result) => (result?.startFailure === undefined ? json(result) : startFailureText(result.startFailure));

/** What a launch printed, for a message (the quit of an app prints nothing). */
export const printedOf = (launch) => (launch.output ? `, and printed ${json(launch.output)}` : '');

/** What a start right after a kill's output says of its wait for the previous run, for the kill run's summary line. */
function waitedSaid(output) {
  const ms = waitedMsOf(output);
  return ms === undefined ? 'had no previous run to wait for' : `waited ${ms} ms for the previous run to finish stopping`;
}

/**
 * What the output of a start that ended while starting says of Chromium's single-instance code (`process_singleton`): every line from it, or that there was none. A start that finds the
 * profile's lock held (another AIM runs, or one that is still ending) ends with exit 0 like a second launch, and these lines are the only sign in its output of which of the two it was.
 */
export function singletonWordsOf(text) {
  if (text === undefined) return 'could not be read';
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.includes('process_singleton'));
  if (lines.length === 0) return "holds no line from Chromium's single-instance code (process_singleton)";
  return `holds ${lines.length} ${lines.length === 1 ? 'line' : 'lines'} from Chromium's single-instance code (process_singleton): ${quotedLines(lines)}`;
}

/** At most five of the lines, each quoted, and how many more there were (the file's other quotes are bounded too). */
const QUOTED_LINES = 5;
function quotedLines(lines) {
  const shown = lines.slice(0, QUOTED_LINES).map((line) => json(line)).join(', ');
  return lines.length > QUOTED_LINES ? `${shown} and ${lines.length - QUOTED_LINES} more` : shown;
}

/**
 * Everything a start that ended while starting printed, for the failure's sentence: what Chromium's single-instance code said (`singletonWordsOf`) and the launch's own smoke-mode lines, which hold the
 * shell's "the single-instance lock was refused" even when Chromium printed nothing. `text` is undefined when the output could not be read.
 */
export function launchOutputWords(text) {
  const single = `the app's output of this launch ${singletonWordsOf(text)}`;
  if (text === undefined) return single;
  const smoke = splitSmokeOutput(text).smokeLines;
  const said = smoke.length === 0 ? 'none printed' : `${smoke.length} printed: ${quotedLines(smoke)}`;
  return `${single}; its smoke-mode lines: ${said}`;
}

/** What the shell's file said when a stage was not reached, for a message. */
export const stageOf = (report) => (report === undefined ? 'no file' : `stage ${report.stage}, loads ${json(report.loads)}, errors ${json(report.errors)}`);

/** The jobs as one line each, for a message. */
export const jobLines = (jobs) => jobs.map((job) => [job.id, job.volume_id, job.status].join(':'));

/** The programs as `name(pid)`, for a message. */
export const programLines = (programs) => programs.map((program) => `${program.name}(${program.pid})`);

/** Whether this machine is one the app is built for (Windows, and Linux, where the smoke is given the app): the one line the stage prints elsewhere is `NOT_BUILT_LINE`. */
export const appSupported = (platform) => platform === 'win32' || platform === 'linux';
export const NOT_BUILT_LINE = (platform) => `preflight:app: the desktop app is built for Windows and Linux only: nothing to do on ${platform}`;

/** What the stage prints on Linux when it is given no app: a skip, which reads as one and is never "passed". */
export const SKIPPED_LINE = 'preflight:app SKIPPED (no app was given: on Linux it runs against an unpacked app; the Linux app stage gives it one, or pass --app=<folder>)';

/** What the stage says when `--app` is given on Windows, where it builds the app itself. */
export const APP_REFUSED_LINE = 'preflight:app: --app names the folder of an unpacked Linux app; on Windows the stage builds the app itself (build:desktop --dir): run it without --app';

/**
 * The folder `--app=<folder>` names, resolved from `cwd`: `{ given: false }` when the argument is not there, `{ given: true, folder }`, or `{ given: true, problem }` when it names nothing
 * (`--app` or `--app=` alone). The last one of several wins.
 */
export function appArgument(argv, cwd = process.cwd()) {
  const words = argv.filter((word) => word === '--app' || word.startsWith('--app='));
  if (words.length === 0) return { given: false };
  const value = words.at(-1).slice('--app='.length);
  return value === '' || words.at(-1) === '--app' ? { given: true, problem: 'preflight:app: --app needs the folder that holds the program aim, as --app=<folder> (an unpacked app: linux-unpacked)' } : { given: true, folder: path.resolve(cwd, value) };
}

/** The arguments of the build: the unpacked app only, and `--fetch` only when this stage was given it. */
export const buildArgs = (argv) => ['--dir', ...(argv.includes('--fetch') ? ['--fetch'] : [])];

/** The text of a step that failed, with its problems each on a line of its own. */
export function stepFailure(step, problems) {
  return `${step}:\n  - ${problems.join('\n  - ')}`;
}

// ── The run ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** How the programs are called in a message: Windows' own, or the Linux app's (its Node is known by its program, never by a name). */
const wordsOf = (linux) => (linux ? { shell: PROGRAM_NAME.linux, nodeProgram: 'a program of the app\'s own Node', nodes: 'processes of the app\'s own Node' } : { shell: PROGRAM_NAME.win32, nodeProgram: 'a node.exe', nodes: 'node.exe' });

/**
 * The whole run; resolves with the exit code. `deps` (the real ones are in `createWorld`):
 *   platform, log(line), now() ms, sleep(ms), interrupted() -> true once the run was told to stop, ownPid,
 *   build() -> the build's output text, prepare() (the copy of the app and the folders), setup(name) -> run (the paths, ports and expectations of one run),
 *   start(run) -> { pid, result } (result is undefined until the process ended; { code, signal } or { startFailure } when it could not be started), report(run) -> the shell's file or undefined, removeReport(run),
 *   list() -> processes, lockPid(run), pidAlive(pid), inspect(pids, supervisor), commandLine(pid), kill(pid),
 *   startQuit(run) -> { pid, result } (`AIM.exe --quit` started and not waited for: the running AIM is asked to stop in order, and the launch goes on asking until it is ended),
 *   launch(run, args, limitMs, extraEnv) -> { code, ms, output, smokeLines, timedOut, startFailure } (startFailure, when the program could not be started: { code, message, syscall, afterMs }), runSmoke(run) -> exit code,
 *   makeLongClip(run), plugLongCard(run), removeLongCard(run), plugBigCard(run) (a card of one file of BIG_FILE_BYTES, which the folder exporter's copy takes long over), removeBigCard(run, part) (the card, and the copy of its file that `part` was making), logSize(run), readLog(run, from), anonymousState(run), roamingEntries(run), fuses(run) -> [wire, options, expected], jobs(run), visit(run, paths), partFiles(run),
 *   placeImpostor(run) -> boolean, impostorRequests(), impostorListening(), ownName (the impostor's program: this script's Node), stopImpostor(),
 *   startStandin(run) -> { pid, path } (a stand-in made from the app's own server Node, waiting), holdStandin(run) -> boolean (it takes the web's port now), placeStandin(run) -> boolean
 *   (it takes the web's port after the shell's free check), readSettings(run) -> the text of desktop.json, appOutput(run) -> the app's own output,
 *   stopStandin(), makeReadOnly(), manifest(), restoreWritable(),
 *   leftovers() -> [{ pid, name, path }] of programs running under the smoke's folder, endProcess(pid), pathProblems(),
 *   sample(pids) -> the rows `parseSampleRows` reads (the kill run's reads of the killed AIM.exe and its tree; Windows only), sampleSleep(ms) (the pause between two of them: a clock of its own, so that the run's own waits are not moved by it), defender() -> { realTime, tamper } (Windows only),
 *   keepLogs(), showLog(run), cleanup().
 */
export async function runApp(deps) {
  const d = deps;
  /** On Linux the smoke is given the app (it builds nothing), the proof of Chromium's sandbox is made from outside, and the stand-in of the leftover runs is asked what it heard (one SIGTERM) and what it was sent (nothing). */
  const linux = d.platform === 'linux';
  /** How the programs are called in a message: Windows' own, or the Linux app's (its Node is known by its program, never by a name). */
  const words = wordsOf(linux);
  const startedAt = d.now();
  /** Every process this run started and has not seen end: the clean-up ends what is left. */
  const open = new Set();
  /** Everything ever seen of the app's tree: what must not outlive the run. */
  const known = new Map();
  const runs = new Map();
  /** Problems of a step that the rest of the run does not depend on: the run goes on, and ends red with all of them. */
  const findings = [];
  /** What a bare `AIM.exe --quit` took in this run (requireFirstRun measures it; the impostor run's quit limit is built on it). */
  const bare = { quitMs: undefined };
  /** When the copy of the unpacked app ended (information only: the first launch says how long after it began). */
  const copiedAt = { at: undefined };

  const check = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  const demand = (step, problems) => {
    if (problems.length > 0) throw new Error(stepFailure(step, problems));
  };
  /**
   * A read of the app's web (the job list, a page): what throws says the step, what was being read and from where. undici's own message is only "fetch failed", which named nothing (it ended a run as `FAILED at fetch failed`).
   * `run.origin` is the web of the app that run belongs to: a read made while that app is stopping, and before the next one has loaded, fails, and no step reads then.
   */
  const reading = async (step, what, run, read) => {
    try {
      return await read();
    } catch (error) {
      throw new Error(readFailure(step, what, run.origin, error), { cause: error });
    }
  };
  const jobsOf = (run, step) => reading(step, 'the job list', run, () => d.jobs(run));
  /** Records a step's problems and goes on: the checks after it do not depend on it. */
  const later = (step, problems) => {
    if (problems.length > 0) findings.push(stepFailure(step, problems));
  };
  async function poll(attempt, limitMs, pauseMs = LIMITS.pollMs) {
    const end = d.now() + limitMs;
    for (;;) {
      if (d.interrupted?.()) throw new Error('interrupted (Ctrl+C or SIGTERM)');
      if (await attempt()) return true; // NOSONAR S9382: a poll, each round depends on the last
      if (d.now() >= end) return false;
      await d.sleep(pauseMs); // NOSONAR S9382: a poll
    }
  }
  /**
   * A poll that hands back what it last read (`read`), whether or not `done` was ever true of it: the caller judges the value, not a variable the callback set.
   * @template T
   * @param {() => T | Promise<T>} read
   * @param {(value: T) => boolean} done
   * @param {number} limitMs
   * @returns {Promise<T | undefined>}
   */
  async function pollValue(read, done, limitMs) {
    /** @type {{ value: T | undefined }} */
    const seen = { value: undefined };
    await poll(async () => {
      seen.value = await read();
      return done(seen.value);
    }, limitMs);
    return seen.value;
  }
  /** The process listing, trusted only when it holds this script's own process: an empty or cut-off one would read as "everyone is gone". */
  async function listed() {
    const list = await d.list();
    if (d.ownPid !== undefined && !list.some((p) => p.pid === d.ownPid)) throw new Error(`the process listing does not include this script (pid ${d.ownPid}): its answer cannot be trusted`);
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
  /** The wait for `proc`'s exit; `look` (optional) is asked at every round, before the exit is judged: the wait may last a minute, and what a look is for must not wait for its end. */
  async function endedWithin(proc, limitMs, look) {
    await poll(async () => {
      await look?.();
      return proc.result !== undefined;
    }, limitMs);
    return proc.result;
  }
  const seconds = (ms) => `${ms / 1000} s`;
  const runOf = (name) => {
    if (!runs.has(name)) runs.set(name, d.setup(name));
    return runs.get(name);
  };

  /** Starts the app of `run` (the shell's file of an earlier start removed first): its process, where in the output file this launch begins, and when it was started. Nothing is waited for. */
  async function beginStart(run, step) {
    d.removeReport(run);
    d.log(`preflight:app: ${step}: start`);
    run.logFrom = await d.logSize(run);
    // The output file keeps every launch of the run: where this one begins is what its own lines are read from.
    const outputFrom = (await outputSince(run, 0))?.length;
    const proc = d.start(run);
    open.add(proc);
    return { proc, outputFrom, at: d.now() };
  }

  /** Starts the app of `run` and waits until its file says `until`; returns the file. */
  async function startAndWait(run, step, until, limitMs) {
    return finishStart(run, step, await beginStart(run, step), until, limitMs);
  }

  /**
   * Waits for the start `began` (`beginStart`) until the shell's file says `until`; returns the process and the file. `explain`, when given, is what a launch that waits for a lock says about itself
   * (`relaunchWords`): it is added to the sentence of a start that ended, and of one that did not reach its stage, so that the line that was missing is named. `look`, when given, is asked at the start of every
   * attempt (a start that waits for the lock has no file yet: the output is all it shows).
   */
  async function finishStart(run, step, began, until, limitMs, explain, look) {
    const { proc, outputFrom } = began;
    let last;
    let reached = false;
    let redirected = false;
    try {
      reached = await poll(async () => {
        await look?.();
        if (proc.result !== undefined) return true;
        last = (await d.report(run)) ?? last;
        // The shell writes its folders before it starts the server: if they are not the throw-away profile's, the run ends here, before anything is imported.
        if (last?.app !== undefined && !redirected) {
          redirected = true;
          demand(`${step}: the folders Electron reports`, appProblems(last.app, run.expect));
        }
        return last !== undefined && until(last);
      }, Math.max(0, limitMs - (d.now() - began.at))); // the bound counts from the start, not from the call that waits for it
    } finally {
      await snapshot(proc).catch(() => undefined);
    }
    // A start that did not get to its stage says where the app thinks its folders are before it fails: the file may already hold them, and it is the one line a failure like this loses.
    if ((proc.result !== undefined || !reached) && last?.app !== undefined) d.log(foldersLine(last));
    const launchOutput = () => (outputFrom === undefined ? undefined : outputSince(run, outputFrom));
    const explained = async () => (explain === undefined ? '' : `; ${explain(await launchOutput())}`);
    if (proc.result !== undefined) {
      throw new Error(`${step}: the app ended while starting: expected it to run, observed ${resultOf(proc.result)}; ${launchOutputWords(await launchOutput())}${await explained()}`);
    }
    if (!reached) throw new Error(`${step}: expected the shell's file to reach the stage within ${seconds(limitMs)}, observed ${stageOf(last)}${await explained()}`);
    return { proc, report: last };
  }
  /** What a launch that may wait for the lock says about itself, for the sentence of a start that did not get anywhere: the lines that were missing, or the last lines it printed. */
  const relaunchWords = (what, waits) => (text) => relaunchProblems(text, { what, waits }).join('; ') || lastLinesWords(text ?? '');
  /** The app's output from `from` on; undefined when it cannot be read, or is shorter than `from` (the file was replaced): a failure's words never fail for that, and never say it held nothing. */
  async function outputSince(run, from) {
    try {
      const text = await d.appOutput(run);
      return text.length < from ? undefined : text.slice(from);
    } catch {
      return undefined;
    }
  }
  const checkedOrFailed = (report) => report.stage === 'checked' || report.errors.length > 0;

  /**
   * The supervisor: the shell's child that is the app's own Node. On Windows it is told by its name; on Linux a process's name is whatever it set (Node names its thread `MainThread`, Next's
   * web `next-server`), so it is told by its program, the `exe` link, which no process can rename.
   */
  async function supervisorOf(run, proc, tree) {
    const children = tree.filter((p) => p.ppid === proc.pid);
    if (!linux) return children.find((p) => /^node(\.exe)?$/i.test(p.name));
    const programs = await Promise.all(children.map((p) => d.programOf(p.pid)));
    return children.find((p, i) => programs[i] === run.node);
  }

  /** The live processes of the app: the tree below `proc`, the supervisor, the lock's worker and the web, as the roles of design 6.2. */
  async function inspectApp(run, proc) {
    const lock = await pollValue(() => d.lockPid(run), (pid) => pid !== undefined && d.pidAlive(pid), LIMITS.lockMs);
    const lockSaid = lock === undefined ? 'no lock' : `pid ${lock}, which is not running`;
    check(lock !== undefined && d.pidAlive(lock), `${run.name}: expected the lock to name a live worker, observed ${lockSaid}`);
    const tree = await snapshot(proc);
    const supervisor = await supervisorOf(run, proc, tree);
    check(supervisor !== undefined, `${run.name}: expected ${words.nodeProgram} (the supervisor) below ${words.shell}, observed ${describeAll(tree)}`);
    const roles = appRoles({ tree, supervisorPid: supervisor.pid, lockPid: lock });
    const web = roles.find((r) => r.role === 'the web');
    return { tree, supervisorPid: supervisor.pid, lockPid: lock, webPid: web?.pid, roles };
  }

  /** The processes: programs, Node, and where the secret is. */
  async function requireProcesses(run, proc, step) {
    const app = await inspectApp(run, proc);
    check(app.webPid !== undefined, `${step}: expected the supervisor to have a web child, observed ${describeAll(app.tree)}`);
    // The list of programs under the smoke's folder is what the end of the run trusts: it must hold the running app now, or an empty answer at the end means nothing.
    const under = await d.leftovers();
    check(under.some((p) => p.pid === proc.pid), `${step}: expected the list of programs under ${SMOKE_DIR} to hold the running ${words.shell} (pid ${proc.pid}), observed ${json(programLines(under))}: the list cannot be trusted`);
    const pids = app.tree.map((p) => p.pid);
    let inspection = await d.inspect(pids, app.supervisorPid);
    // The listing of visible windows must hold the app's own (see windowProblems); the shell makes it at once, so it is asked again for a moment before it is judged.
    const windowsOf = () => windowProblems({ windows: inspection.windows, tree: app.tree, platform: d.platform });
    const listsOwn = () => windowsOf().every((problem) => !problem.startsWith('no visible window of '));
    if (!listsOwn()) {
      await poll(async () => {
        inspection = await d.inspect(pids, app.supervisorPid);
        return listsOwn();
      }, LIMITS.windowMs);
    }
    // What each process runs: its command line on Windows; on Linux the real path of its `exe` link, which no process can rename (Next's server renames its title and its command line).
    const seen = new Map(inspection.processes.map((p) => [p.pid, linux ? p.path : p.commandLine]));
    const problems = [
      ...windowsOf(),
      ...processProblems({ tree: app.tree, inspection, appDir: run.appDir, roles: { supervisorPid: app.supervisorPid, webPid: app.webPid }, platform: d.platform }),
      ...nodeRunProblems({ tree: app.tree, supervisorPid: app.supervisorPid, lockPid: app.lockPid, seen, node: run.node, platform: d.platform }),
      ...(linux ? sandboxProblems({ inspection, mainPid: proc.pid }) : []),
    ];
    demand(step, problems);
    if (linux) {
      d.log(`preflight:app: ${step}: Chromium's sandbox is on, proved from outside: ${sandboxSummary({ inspection, mainPid: proc.pid })}`);
      const unreadable = unreadableLines(inspection);
      if (unreadable.length > 0) d.log(`preflight:app: ${step}: the system would not let this script read ${unreadable.length} Chromium child(ren) of the shell (accepted for a --type= child only): ${unreadable.join('; ')}`);
    }
    d.log(`preflight:app: ${step}: ${app.tree.length} processes, all programs of ${run.appDir}; the supervisor, the worker and the web run its own Node; the secret is in the environment of the supervisor (${app.supervisorPid}) and the web (${app.webPid}) only`);
    return app;
  }

  /** Linux: Chromium's sandbox proved from outside on a start whose file is judged as a whole (the first start makes it with the checks of its processes in `requireProcesses`). */
  async function proveSandbox(run, proc, step) {
    if (!linux) return;
    const app = await inspectApp(run, proc);
    const inspection = await d.inspect(app.tree.map((p) => p.pid), app.supervisorPid);
    demand(`${step}: Chromium's sandbox`, sandboxProblems({ inspection, mainPid: proc.pid }));
    d.log(`preflight:app: ${step}: Chromium's sandbox is on, proved from outside: ${sandboxSummary({ inspection, mainPid: proc.pid })}`);
  }

  /** `AIM.exe --quit` against the running app, then the tree gone, the app's exit 0 and the orderly stop in the log. */
  async function quitAndVerify(run, proc, step, expectedLog = QUIT_LOG, limitMs = LIMITS.quitMs) {
    const tree = await snapshot(proc);
    const quit = await d.launch(run, ['--quit'], limitMs);
    check(exitedZero(quit), `${step}: ${words.shell} --quit: expected exit 0 within ${seconds(limitMs)}, observed ${endOf(quit)}${printedOf(quit)}`);
    if (linux) saysEngine(step, quit);
    const left = await goneWithin(tree, LIMITS.goneMs);
    check(left.length === 0, `${step}: expected nothing of the app's ${tree.length} processes to run ${seconds(LIMITS.goneMs)} after the quit, observed ${describeAll(left)}`);
    const result = await endedWithin(proc, LIMITS.goneMs);
    open.delete(proc);
    check(result?.code === 0, `${step}: expected the app to exit 0, observed ${resultOf(result)}`);
    demand(step, logProblems(await d.readLog(run, run.logFrom), expectedLog, 'the supervisor\'s log of this start'));
    d.log(`preflight:app: ${step}: --quit exited 0 after ${quit.ms} ms; the app and its ${tree.length - 1} other processes are gone; the log shows the orderly stop`);
  }

  /** The processes of `tree` that run the app's own Node, by their `exe` link (Linux). */
  async function nodesOf(run, tree) {
    const programs = await Promise.all(tree.map((p) => d.programOf(p.pid)));
    return tree.filter((p, i) => programs[i] === run.node);
  }

  /**
   * A second launch of the running app: it is refused the lock and acknowledged by the running AIM (both lines are in its own output), it exits at once, the shell was told, and no second server started. A launch that nobody
   * acknowledged waits for an AIM that is ending and would end only at its own bound: the sentence of the exit says which line was missing, and what the launch said instead.
   */
  async function secondLaunch(run, proc, before) {
    const second = await d.launch(run, [], LIMITS.secondLaunchMs);
    const lines = ackedLaunchProblems(second, 'its own output');
    const said = lines.length === 0 ? '' : `; ${lines.join('; ')}`;
    check(exitedZero(second), `second launch: expected the second ${words.shell} to exit 0 within ${seconds(LIMITS.secondLaunchMs)}, observed ${endOf(second)}${said}`);
    demand('second launch', lines);
    const told = await pollValue(async () => (await d.report(run))?.secondInstances, (count) => count === 1, LIMITS.toldMs);
    check(told === 1, `second launch: expected the first instance to be told once within ${seconds(LIMITS.toldMs)}, observed ${told}`);
    const after = await inspectApp(run, proc);
    const pids = (app) => ({ supervisor: app.supervisorPid, worker: app.lockPid, web: app.webPid });
    check(json(pids(after)) === json(pids(before)), `second launch: expected no new server (supervisor, worker and web unchanged), observed ${json(pids(before))} then ${json(pids(after))}`);
    const servers = linux ? await nodesOf(run, after.tree) : (await listed()).filter((p) => /^node(\.exe)?$/i.test(p.name) && descendants(after.tree, proc.pid).some((q) => q.pid === p.pid));
    check(servers.length === 3, `second launch: expected the app's tree to hold three ${words.nodes} (supervisor, worker, web), observed ${servers.length}`);
    d.log(`preflight:app: second launch: exit 0 after ${second.ms} ms, refused the lock and acknowledged by the running AIM, the first instance was told, the same supervisor, worker and web run`);
  }

  /** The ffmpeg that is encoding the long clip below `proc`, waited for for `LIMITS.encodeMs`; undefined when none appears. */
  function longEncodeOf(proc) {
    return pollValue(async () => {
      const list = await listed();
      for (const p of descendants(list, proc.pid).filter((q) => isFfmpeg(q))) {
        if (isLongEncode(await d.commandLine(p.pid))) return p; // NOSONAR S9382: a handful of processes, asked one by one
      }
      return undefined;
    }, (p) => p !== undefined, LIMITS.encodeMs);
  }

  /**
   * The shell killed outright during a real encode: nothing left of the tree, the stop in the log. And the app is started again RIGHT AFTER the kill, while the old supervisor is still
   * stopping the encode and holds the config folder (D1): the start must wait for it, say so in its output, and load the app signed in. Returns that start.
   */
  async function killedDuringEncode(run) {
    const { proc, report } = await startAndWait(run, 'kill run', checkedOrFailed, LIMITS.startMs);
    demand('kill run: the shell\'s file', report.errors.length > 0 ? report.errors : []);
    await d.plugLongCard(run);
    const found = await longEncodeOf(proc);
    check(found !== undefined, `kill run: expected an ffmpeg to be encoding the long clip within ${seconds(LIMITS.encodeMs)} of plugging its card, observed none (the video transform stays enabled by the first run's smoke; the log says why not)`);
    const tree = await snapshot(proc);
    const still = tree.find((p) => p.pid === found.pid && p.started === found.started);
    check(still !== undefined, `kill run: the ffmpeg (pid ${found.pid}) that was encoding had ended before the kill: the clip is too short`);
    d.log(`preflight:app: kill run: ffmpeg(${found.pid}) is encoding the long clip; ending ${words.shell} (pid ${proc.pid}) outright`);
    const killFrom = run.logFrom;
    const killedAt = d.now();
    await d.kill(proc.pid);
    open.delete(proc);
    // The old tree is watched while the app starts again: when it was seen gone is what says whether the new start could have found it stopping.
    const oldGone = goneWithin(tree, LIMITS.killGoneMs).then((left) => ({ left, at: d.now() }));
    oldGone.catch(() => undefined);
    // The app starts again AT ONCE, without waiting for the killed AIM.exe's exit: while that process holds the profile's single-instance lock the launch is refused it, says it waits, and takes the lock when the exit frees it
    // (the shell's relaunch wait); when the lock is free already it starts as a first start. This start sees no card: the long card is still plugged in the folder the old run held, and an app that found it
    // would import it again, which is not what is being proved.
    const restart = { ...run, fakeDir: run.noDevicesDir };
    const began = await beginStart(restart, 'start right after the kill');
    const startedAfter = began.at - killedAt;
    // Whether the old servers are still alive as the restart begins decides whether it has a previous run to wait for when the lock was free (see previousRunProblems).
    const serversListedBesideStart = async () => survivors(serversOf(tree), await listed()).length > 0;
    const aliveBesideStart = serversListedBesideStart();
    aliveBesideStart.catch(() => undefined);
    // For a launch that waited for the lock it is one listing, taken when its lock-taken line is first seen: the shell looks at the config folder after that, not at the killed AIM.exe's exit. The wait for the exit asks for it
    // at every round too: the exit can be seen a minute after the lock was taken, and a listing taken only once the wait is over would say the old servers were gone when the restart looked.
    const taken = { listed: false, alive: undefined };
    const lookForLockTaken = async () => {
      if (taken.listed) return;
      const text = await outputSince(restart, began.outputFrom ?? 0);
      if (text === undefined || !launchWaitSteps(splitSmokeOutput(text).smokeLines).includes('gained')) return;
      taken.listed = true;
      taken.alive = await serversListedWhenTaken(tree);
    };
    await waitForKilledShell(proc, tree, killedAt, lookForLockTaken);
    const next = await finishStart(restart, 'start right after the kill', began, checkedOrFailed, LIMITS.afterKillStartMs, relaunchWords('its own output', false), lookForLockTaken);
    const gone = await oldGone;
    const took = ((gone.at - killedAt) / 1000).toFixed(1);
    check(gone.left.length === 0, `kill run: expected nothing of the app's ${tree.length} processes to run ${seconds(LIMITS.killGoneMs)} after the shell was killed, observed ${describeAll(gone.left)}`);
    // What the supervisor said after the shell was killed, from this start only (the new start's lines follow it in the same file). On Windows a shell that is killed takes its non-detached children with it (libuv's job), so
    // the supervisor may be ended before it can stop in order: that is a defect of the shell's spawn, and it must show here (the rest of the run does not depend on it).
    const said = killedShellProblems(await d.readLog(run, killFrom), d.platform);
    later('kill run: the stop in the log', said);
    const output = (await d.appOutput(run)).slice(began.outputFrom ?? 0);
    demand('start right after the kill: the lock wait', relaunchProblems(output, { what: 'its own output', waits: false }));
    // A launch that waited for the lock looked at the config folder after it took the lock, so the listing taken when its lock-taken line was seen says whether it had a previous run to wait for (one taken now, when the line
    // was not seen while waiting); one that found the lock free looked at once, and the listing beside its start says it.
    const waitedForLock = launchWaitSteps(splitSmokeOutput(output).smokeLines).includes('refused');
    if (waitedForLock && !taken.listed) taken.alive = await serversListedWhenTaken(tree);
    const aliveWhenLooked = waitedForLock ? taken.alive : await aliveBesideStart;
    if (aliveWhenLooked === false) d.log(`preflight:app: kill run: the previous run had stopped before the restart looked at the config folder (it was seen gone ${gone.at - killedAt} ms after the kill): there was nothing to wait for`);
    if (aliveWhenLooked === undefined) d.log('preflight:app: kill run: the listing taken when the launch took the lock could not be read, so whether the previous run had stopped when the restart looked at the config folder is not known: its wait is not demanded');
    demand('start right after the kill: the wait for the previous run', previousRunProblems(output, { killToStartMs: startedAfter, killToGoneMs: gone.at - killedAt, oldTreeAliveAtStart: aliveWhenLooked === true }));
    demand('start right after the kill: the shell\'s file', loadedAppProblems(next.report, run.expect));
    const lockSaid = waitedForLock ? `its launch was refused the single-instance lock, said it waited, and took the lock ${lockTakenMsOf(splitSmokeOutput(output).smokeLines)} ms later` : 'its launch found the single-instance lock free at once';
    await proveSandbox(restart, next.proc, 'start right after the kill');
    d.log(`preflight:app: kill run: the shell was killed with an encode running: all ${tree.length} processes gone after ${took} s${said.length === 0 ? ', and the log says the parent was gone and the stop was orderly' : '; the log does NOT show the orderly stop (see the failures below)'}; the app started ${startedAfter} ms after the kill, ${lockSaid}, ${waitedSaid(output)}, and loaded ${next.report.page.url} signed in`);
    await d.removeLongCard(run);
    return { ...next, run: restart };
  }

  /**
   * The wait for the killed shell's own exit (AIM.exe on Windows, `aim` on Linux), the smoke's `proc.result`, and not for its place in the process listing; the restart does not wait for it (it is already running, and waits for the lock itself). The profile's
   * single-instance lock is a file that process holds open (a launch that meets the lock held was, before the shell waited for it, ended with exit 0 like a second launch; Jenkins build 24). Measured on the development PC, a fast one: a killed process that another process still holds a handle to is not listed, and a file a killed
   * process held open with no sharing was free the moment its exit was seen, five rounds of five; the agent is not measured. On the Windows agent the killed AIM.exe stayed listed for 44.6 s in Jenkins build 26 (the whole tree
   * took 45.5 s) and for more than 60 s in build 28, which failed on it (there the supervisor's log shows its stop in about 8.5 s); why it stays listed on the agent is not known, so the listing is read once, at the exit,
   * and printed as information. The wait is the same run on Linux: the shell's `proc.result` comes from the same `child.on('exit')`, and the lock a restart needs is the one the killed shell holds; the cause
   * in the failure's sentence is Windows' alone, because nothing of the kind has been measured on Linux. The rest of the killed tree (the supervisor, the worker, the web, ffmpeg) is not waited for here: the new start waiting for it is what this run proves.
   */
  async function waitForKilledShell(proc, tree, killedAt, look) {
    // The shell is the root of the tree seen before the kill (the check on the ffmpeg of that tree has found it there); listed by pid AND start time, since a pid can be reused.
    const main = tree.find((p) => p.pid === proc.pid);
    // The samples run beside the wait for the exit and are never waited for: what they showed is read the moment the exit is seen (or the bound has run out).
    const sampler = samplerOf(main, tree, killedAt);
    try {
      const exit = await endedWithin(proc, LIMITS.killGoneMs, look);
      // The time is taken before the listing, which is a call of its own that takes a second or two on Windows.
      const exitedAfter = d.now() - killedAt;
      const listing = await listingOf(main);
      // What the listing shows was seen by the time it answered (not when it was asked for, a second or two earlier): that is the time its members are given.
      const listedAt = d.now() - killedAt;
      const cause = linux ? '' : " (Windows had not ended it in that time; a new start cannot take the profile's single-instance lock before its exit)";
      const sampled = sampler === undefined ? undefined : sampleWords(proc.pid, LIMITS.sampleEveryMs, sampler.finish({ exited: exit !== undefined, listing: listing.rows, listedAt }));
      const sampledAfter = sampled === undefined ? '' : `; ${sampled}`;
      check(exit !== undefined, `kill run: expected the killed ${words.shell} (pid ${proc.pid}) to exit within ${seconds(LIMITS.killGoneMs)} after the kill, observed no exit, and ${listing.said('it is still listed at that moment', 'it is not listed at that moment')}${cause}${sampledAfter}`);
      d.log(`preflight:app: kill run: the killed ${words.shell} (pid ${proc.pid}) exited ${exitedAfter} ms after the kill; ${listing.said('it is still listed (the listing is not what the restart waits for)', 'it is no longer listed', true)}`);
      if (sampled !== undefined) d.log(`preflight:app: kill run: ${sampled}`);
    } finally {
      // A wait that was cut short (the run was interrupted) leaves no read going on.
      sampler?.stop();
    }
  }

  /** One listing: whether any server of `tree` is still listed now; undefined when the listing cannot be read (information only: the wait for the previous run is then not demanded). */
  async function serversListedWhenTaken(tree) {
    try {
      return survivors(serversOf(tree), await listed()).length > 0;
    } catch {
      return undefined;
    }
  }

  /** The servers of a tree of the app: everything in it but AIM.exe (the supervisor, the worker, the web and their tools, which hold the config folder's lock). */
  const serversOf = (tree) => tree.filter((p) => !/^AIM(\.exe)?$/i.test(p.name));

  /**
   * The reads of the killed AIM.exe and its tree that run while the wait for its exit does (Windows only; information only, see `startSampler`), or undefined elsewhere. A read that cannot even be asked for
   * is a failed sample, and nothing here ends the run.
   */
  function samplerOf(main, tree, killedAt) {
    if (d.platform !== 'win32') return undefined;
    return startSampler({ sample: (pids, signal) => d.sample(pids, signal), now: () => d.now(), sleep: (ms, signal) => d.sampleSleep(ms, signal), everyMs: LIMITS.sampleEveryMs, tree, main, killedAt });
  }

  /**
   * One look at whether `main` (the killed AIM.exe, by pid AND start time) is still listed, for information only: a listing that cannot be read is said so, in plain words, and never ends the run or the sentence it would have had.
   * `said(listed, gone, bracketed)` is the words of the answer; a listing that failed says `the listing could not be read: <why>`, in brackets in the line that is only information. `rows` is the listing itself, undefined when it
   * could not be read: the samples take it as the last look at the tree.
   */
  async function listingOf(main) {
    try {
      const rows = await listed();
      const stillListed = survivors([main], rows).length > 0;
      return { rows, said: (listedWords, goneWords) => (stillListed ? listedWords : goneWords) };
    } catch (error) {
      const why = `the listing could not be read: ${reasonOf(error)}`;
      return { rows: undefined, said: (_listedWords, _goneWords, bracketed) => (bracketed === true ? `(${why})` : why) };
    }
  }

  /** The start right after the kill recovered the job the kill interrupted, and nothing of it is left on disk. */
  async function recoveredAfterKill({ run, proc, report }) {
    demand('third start: the shell\'s file', report.errors);
    const jobs = await jobsOf(run, 'third start recovers the job');
    const encode = jobs.find((j) => j.volume_id === 'fake-long');
    const problems = [];
    // The supervisor stopped in order with the encode running (finding A is fixed): the stop already ended the job as failed, so the start-up recovery has none left to mark. A job
    // that is anything else was not cut in the middle (it finished first: the kill came too late), and a recovery that marks one means the stop was not in order.
    if (encode === undefined) problems.push(`the job of the long card: expected it in the job list, observed ${json(jobLines(jobs))}`);
    else if (encode.status !== 'failed') problems.push(`the job ${encode.id} of the long card: expected it ended failed by the orderly stop (the kill landed in the middle of the import), observed ${encode.status}`);
    // The stop, and not another failure, ended it: the worker's own word for it (measured) is "interrupted".
    else if (!/interrupted/.test(encode.message ?? '')) problems.push(`the job ${encode.id} of the long card: expected its message to say it was interrupted, observed ${json(encode.message ?? null)}`);
    if ((await d.readLog(run, run.logFrom)).includes('interrupted jobs marked failed')) problems.push('the log of the third start: expected no "interrupted jobs marked failed" (the orderly stop had ended the job), observed the recovery marking one');
    const stuck = jobs.filter((j) => j.status === 'running' || j.status === 'queued');
    if (stuck.length > 0) problems.push(`jobs still running or queued after the recovery: ${json(jobLines(stuck))}`);
    const parts = await d.partFiles(run);
    if (parts.length > 0) problems.push(`copies in flight (.part) left after the recovery: ${json(parts)}`);
    demand('third start recovers the job', problems);
    const said = encode.message ? ` (${encode.message})` : '';
    d.log(`preflight:app: third start: the app started again; the job ${encode.id} of the long card ended ${encode.status}${said} by the orderly stop, the recovery had none to mark, nothing is running or left half-copied`);
    const relaunched = await relaunchedDuringQuit(run, proc);
    await quitRightAfterKill(relaunched.run, relaunched.proc);
  }

  /**
   * Asks the running AIM to quit in order, the way the installer does and the tray's Quit does after its question (`AIM.exe --quit`: the running AIM stops as when its window's last close is asked for), and waits until the
   * supervisor's log shows that the stop began. The `--quit` launch asks for the lock again every half second until the old AIM is gone, and each ask would reach whatever AIM then holds it and ask that one to quit too, so
   * once the stop is seen it is ended (it has done what it was made for). Returns when the stop was seen.
   */
  async function quitBegun(run, step, logFrom) {
    const quit = d.startQuit(run);
    open.add(quit);
    try {
      const seen = await poll(async () => quit.result !== undefined || (await d.readLog(run, logFrom)).includes(QUIT_LOG[0]), LIMITS.quitMs, LIMITS.stopPollMs);
      check(quit.result === undefined, `${step}: expected ${words.shell} --quit to go on asking while the running AIM stops, observed ${resultOf(quit.result)}`);
      check(seen, `${step}: expected the supervisor's log to show that the stop began (the line ${json(QUIT_LOG[0])}) within ${seconds(LIMITS.quitMs)} of ${words.shell} --quit, observed ${json((await d.readLog(run, logFrom)).slice(-300))}`);
      return d.now();
    } finally {
      if (quit.result === undefined && quit.pid !== undefined) await endQuietly(quit.pid);
      open.delete(quit);
    }
  }

  /**
   * The visible windows of the relaunched app, said once as information and never judged: the box "AIM is still closing" is a native message box that the shell closes when the lock is taken, and a box left open would be a
   * window of its own in this list (a message box is a window of class `#32770`). Which class Electron's box has on the agent is not known yet, so nothing here fails the run; a listing that cannot be made is one line.
   */
  async function saysWindows(run, proc, step) {
    await quietly(`${step}: the visible windows of the relaunched app could not be listed`, async () => {
      const app = await inspectApp(run, proc);
      const { windows } = await d.inspect(app.tree.map((p) => p.pid), app.supervisorPid);
      const said = windows.length === 0 ? 'none' : windows.map((w) => `${w.className} ${json(w.title)} (pid ${w.pid})`).join(', ');
      const box = linux ? 'the waiting box is a window of its own, a dialog of the desktop toolkit, and should be gone' : 'the waiting box is a window of class #32770 and should be gone';
      d.log(`preflight:app: ${step}: the relaunched app's visible windows, as information (${box}): ${said}`);
    });
  }

  /** What the supervisor's log of a stop (from `logFrom`) says of how long the stop took, in words: the count it made itself, with its line, or that the log holds none. */
  const stopTookWords = async (run, logFrom) => {
    const took = stopTookOf(await d.readLog(run, logFrom));
    return took === undefined ? "the supervisor's log holds no count of how long the old AIM's stop took" : `the old AIM's stop took ${took.ms} ms by the supervisor's own count (${json(took.line)})`;
  };

  /**
   * The `.part` of the file the folder exporter is copying (the copy has begun and is not done), waited for for `LIMITS.copyBeginsMs`: `{ part }`, or `{ failed }` (the job of the big card, not among the `known` ids)
   * when that job ended before any copy began (the worker refuses a job that has no room, in a message of its own), or `{}` when neither came in time.
   */
  async function copyInFlight(run, known, step) {
    const seen = {};
    let rounds = 0;
    await poll(async () => {
      seen.part = (await d.partFiles(run))[0];
      if (seen.part === undefined && rounds++ % LIMITS.copyJobLookRounds === 0) {
        seen.failed = (await jobsOf(run, step)).find((job) => job.volume_id === 'fake-big' && !known.has(job.id) && ['failed', 'cancelled'].includes(job.status));
      }
      return seen.part !== undefined || seen.failed !== undefined;
    }, LIMITS.copyBeginsMs, LIMITS.stopPollMs);
    return seen;
  }

  /**
   * AIM quit while an import runs, and launched again AT ONCE: an AIM that is stopping in order writes no acknowledgement (it is not the AIM that will run), so the launch is refused the lock, looks for an acknowledgement, finds
   * none, says it waits, takes the lock when the old AIM has ended, and starts as a first start does. Its own output shows those lines in that order, it loads the app signed in, the old AIM ended with exit 0 and left nothing, and the
   * job the stop interrupted reads failed (interrupted). The relaunch has files of its own (`relaunchShellFile`, `relaunchOutFile`) and no card; returns it, to be killed in its turn by the next step.
   *
   * The launch reaches its lock request a few seconds after the stop began (the `--quit` launch is ended first, then the new one starts), so the old AIM's stop must last longer than that, and it does so only through
   * the product's own behaviour: a stop ends a job at the next FILE boundary. An encode and an rclone copy are cut at once (the stop of an encode took 3 s on both agents), but the folder exporter's copy of the file in hand
   * is not (no signal reaches `hashingCopy`), and a stop asked for during it waits for it, up to 30 s (the quit question's own text says so). So the card is one file of `BIG_FILE_BYTES`, and the quit is made only once its
   * `.part` is in the import folder. The folder exporter is the first of the settings' exporters (the smoke's own order 0), so the copy in flight is the first one and an rclone copy has not begun.
   */
  async function relaunchedDuringQuit(run, proc) {
    const step = 'relaunch during a quit';
    const known = new Set((await jobsOf(run, step)).map((job) => job.id));
    // What takes seconds is done BEFORE the card is plugged: once its `.part` is seen the copy is running, and the quit must start at once, with nothing read between.
    // The price: the tree is the app as it is now, so a program the job itself starts later (the exiftool pool is made on first use, for one) is not in it and the check that nothing of it is left is narrower
    // for that. The end of the run still demands that no program of the smoke folder runs, and the clean-up ends a stray; a second listing in the window is not worth the seconds it costs.
    const tree = await snapshot(proc);
    const logFrom = await d.logSize(run);
    await d.plugBigCard(run);
    const { part, failed } = await copyInFlight(run, known, step);
    check(failed === undefined, `${step}: expected a copy in flight (a .part file in the import folder), observed the job ${failed?.id} of the big card ended ${failed?.status} before any copy began: ${json(failed?.message ?? null)}`);
    // (the job list is read only for the sentence of a failure: a check's message is built before it is judged)
    if (part === undefined) check(false, `${step}: expected a copy in flight (a .part file in the import folder) within ${seconds(LIMITS.copyBeginsMs)} of plugging the big card, observed none; the jobs: ${json(jobLines(await jobsOf(run, step)))}`);
    const stopSeenAt = await quitBegun(run, step, logFrom);
    // Nothing reads the old app's web from here until the relaunched app has loaded: the stop ends that web within milliseconds (the job list is read at the end, from the relaunched app's, which serves the same folder).
    const relaunch = { ...run, shellFile: run.relaunchShellFile, outFile: run.relaunchOutFile, fakeDir: run.afterQuitDevicesDir };
    const began = await beginStart(relaunch, step);
    const next = await finishStart(relaunch, step, began, checkedOrFailed, LIMITS.afterQuitStartMs, relaunchWords('its own output', true));
    const output = await outputSince(relaunch, began.outputFrom ?? 0);
    demand(`${step}: the lock wait`, relaunchProblems(output, { what: 'its own output', waits: true, free: await stopTookWords(run, logFrom) }));
    demand(`${step}: the shell's file`, loadedAppProblems(next.report, run.expect));
    const result = await endedWithin(proc, LIMITS.goneMs);
    open.delete(proc);
    check(result?.code === 0, `${step}: expected the AIM that was quit to exit 0, observed ${resultOf(result)}`);
    const left = await goneWithin(tree, LIMITS.goneMs);
    check(left.length === 0, `${step}: expected nothing of the quit app's ${tree.length} processes to run ${seconds(LIMITS.goneMs)} after the relaunch took the lock, observed ${describeAll(left)}`);
    // The 4 GiB card and the finished copy of it (the one the stop waited for) are not needed any more, nothing of the old app runs: both go before the rest of the run, so the 8 GiB is free again while the run goes on.
    await d.removeBigCard(run, part);
    demand(step, logProblems(await d.readLog(run, logFrom), QUIT_LOG, "the supervisor's log of the quit"));
    const jobs = await jobsOf(relaunch, step);
    const ended = jobs.find((job) => job.volume_id === 'fake-big' && !known.has(job.id));
    if (ended === undefined) check(false, `${step}: expected a job of the big card besides the ${known.size} that ended, observed ${json(jobLines(jobs))}`);
    demand(`${step}: the job the stop interrupted`, interruptedJobProblems(ended, ended.id, jobLines(jobs), 'big'));
    await saysWindows(relaunch, next.proc, step);
    const taken = lockTakenMsOf(splitSmokeOutput(output ?? '').smokeLines);
    d.log(`preflight:app: ${step}: ${words.shell} --quit asked the running AIM to stop while the job ${ended.id} of the big card was copying a file of ${BIG_FILE_BYTES / 2 ** 20} MiB; the supervisor's log showed the stop began, and the launch made at once, ${began.at - stopSeenAt} ms later, was refused the single-instance lock, said it waited, took the lock ${taken} ms after the refusal, and loaded ${next.report.page.url} signed in; the job ${ended.id} ended ${ended.status} (${ended.message}); ${await stopTookWords(run, logFrom)}`);
    return { run: relaunch, proc: next.proc };
  }

  /**
   * The app of the start right after the kill takes the long card again (it is plugged in the folder that app watches), and is killed in its turn while it encodes; `AIM.exe --quit` is launched at once. The single-instance
   * lock is free once Windows has ended the shell (for a few seconds after a kill it may still be refused, and the quit then asks for it again every half second within its 90 s), but the old server still holds the config folder's lock, and its files (D2): the quit must answer 0 only once nothing of the killed app
   * is left, so a listing taken the moment it answers finds no process of the killed tree. Its time is in the log with how long the quit took, which says how long it waited.
   */
  async function quitRightAfterKill(run, proc) {
    // The old server must have something to stop for a few seconds, or it would be gone before the quit began and the check would prove nothing: the long card is plugged in the folder this app watches.
    await d.plugLongCard(run);
    const found = await longEncodeOf(proc);
    check(found !== undefined, `quit right after a kill: expected an ffmpeg to be encoding the long clip within ${seconds(LIMITS.encodeMs)} of plugging its card in the restarted app, observed none`);
    const tree = await snapshot(proc);
    const killedAt = d.now();
    await d.kill(proc.pid);
    open.delete(proc);
    const quitting = d.launch(run, ['--quit'], LIMITS.quitAfterKillMs);
    // A listing taken while the quit runs: part of the killed tree must still be alive then, or the quit had nothing to wait for and the check below would prove nothing.
    const aliveWhileQuitting = survivors(tree, await listed());
    const quit = await quitting;
    check(aliveWhileQuitting.length > 0, `quit right after a kill: expected part of the killed app's ${tree.length} processes to be still running when --quit had begun (the check proves a wait only then), observed none: the old run ended before the quit could meet it`);
    check(exitedZero(quit), `quit right after a kill: ${words.shell} --quit: expected exit 0 within ${seconds(LIMITS.quitAfterKillMs)}, observed ${endOf(quit)}${printedOf(quit)}`);
    const left = survivors(tree, await listed());
    check(left.length === 0, `quit right after a kill: expected nothing of the killed app's ${tree.length} processes to run when --quit answered 0 (its server still held the config folder), observed ${describeAll(left)}`);
    d.log(`preflight:app: quit right after a kill: the app was killed, ${words.shell} --quit answered 0 ${d.now() - killedAt} ms later (it ran for ${quit.ms} ms), ${aliveWhileQuitting.length} of the killed app's ${tree.length} processes were still running while it waited, and none was left when it answered`);
  }

  /**
   * A launch that ends at once (`--quit` with no AIM running) leaves Chromium's own helper processes (its GPU process) ending for a moment, with the profile's cache files open: the
   * next launch of the same profile, started in that gap, printed an error of Chromium's about them (the hostile `--quit`, in four of eight real runs). It waits until nothing of the app runs.
   */
  async function nothingRunsAfter(step) {
    const quiet = await poll(async () => (await d.leftovers()).length === 0, LIMITS.goneMs);
    check(quiet, `${step}: expected nothing of the app to run ${seconds(LIMITS.goneMs)} after it exited, observed ${json(programLines(await d.leftovers()))}`);
  }

  /** Chromium's own log lines a launch printed are not the app's output (`splitSmokeOutput`): the stage says it saw them. */
  function saysEngine(step, launch) {
    const lines = launch.engineLines ?? [];
    if (lines.length === 0) return;
    // On Linux they are Chromium's, from its `dbus/` files: a desktop session has a system bus and a session bus, and this run gives the app neither, so Chromium says so on every launch. Said once per launch, counted.
    if (linux) d.log(`preflight:app: ${step}: ${lines.length} lines of Chromium's about the bus it does not find (a desktop session has one; this run gives the app none), which are not the app's output`);
    else d.log(`preflight:app: ${step}: Chromium's own log said ${lines.length} line(s), which are not the app's output and are not read as it: ${json(lines)}`);
  }

  /**
   * The smoke-mode lines a launch printed, every one in the order it came, for a message: they are the only sign that the program's own code ran. The first says smoke mode is on; a launch that
   * could not go on says why in the next.
   */
  const smokeSaid = (launch) => printedLines(launch.smokeLines ?? []);

  /**
   * The wait of the second ask, said for the message: nothing when the first launch's programs ended, which programs were still running when the wait ran out, or that the wait itself failed (the listing
   * rejected, the run was interrupted). A failed wait never stops the ask: the launch is made all the same.
   */
  async function waitedForFirstLaunch() {
    try {
      const quiet = await poll(async () => (await d.leftovers()).length === 0, LIMITS.goneMs);
      return quiet ? '' : ` (${programLines(await d.leftovers()).join(', ')} was still running ${seconds(LIMITS.goneMs)} after the first launch)`;
    } catch (e) {
      return ` (the wait for the first launch's programs to end failed: ${e instanceof Error ? e.message : String(e)})`;
    }
  }

  /**
   * The one more identical launch made right after a bare `--quit` that did not end as required, said for the message ("asked once more: ..."); never a reason to stop, whatever it does. Like the launches of a passing
   * run it waits until nothing of the first launch still runs (Chromium's helpers keep the profile open for a moment), so what it reports is about the program; if that wait runs out, the text says what was
   * still running, and the launch is made anyway.
   */
  async function askedOnceMore(run, extraEnv) {
    const note = await waitedForFirstLaunch();
    // A run that was told to stop does not make a launch that takes up to a minute more.
    if (d.interrupted?.()) return 'not asked once more: the run was interrupted';
    try {
      const again = await d.launch(run, ['--quit'], LIMITS.quitWarmMs, extraEnv);
      return `asked once more${note}: ${endOf(again)} after ${again.ms} ms${printedOf(again)}, smoke mode's own line from it: ${smokeSaid(again)}`;
    } catch (e) {
      return `asked once more${note}: could not be made: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  /**
   * A bare `--quit` (nothing running) that must exit 0 at once with no output. When it does not, the run is red with what it said, the smoke-mode lines it printed and the result of ONE more identical
   * launch made right after (information: the run stays red whatever that one does; a launch that passes is not asked again).
   */
  async function requireQuitAtOnce(run, launch, extraEnv, what) {
    if (exitedZero(launch) && launch.output === '') return;
    const said = `${what}, observed ${endOf(launch)} after ${launch.ms} ms${printedOf(launch)}`;
    const lines = `smoke mode's own line from it (the only sign that the program's own code ran): ${smokeSaid(launch)}`;
    throw new Error(`${said}; ${lines}; ${await askedOnceMore(run, extraEnv)}`);
  }

  /** Linux: `chrome-sandbox` in the app's copy is not set-uid, so the sandbox's route the run proves is the user namespace's; its mode is said. */
  function requireSandboxHelper(run) {
    const mode = d.helperMode(run);
    demand('Chromium\'s sandbox helper', sandboxHelperProblems(mode));
    d.log(`preflight:app: chrome-sandbox in the app's copy has mode ${(mode & 0o7777).toString(8)}: not set-uid, so Chromium's sandbox takes the user-namespace route`);
  }

  async function requireFirstRun() {
    const run = runOf(MAIN);
    if (linux) requireSandboxHelper(run);
    demand('the PATH given to the app', d.pathProblems());
    d.log(`preflight:app: the first launch began ${d.now() - copiedAt.at} ms after the copy ended`);
    const nothing = await d.launch(run, ['--quit'], LIMITS.quitNothingMs);
    await requireQuitAtOnce(run, nothing, undefined, '--quit with no AIM running: expected exit 0 at once with no output');
    // Smoke mode says it is on, once, naming the file (the one file it writes is how a left-over variable shows).
    const named = nothing.smokeLines.length === 1 && nothing.smokeLines[0].includes(run.shellFile);
    check(named, `smoke mode's line from --quit with no AIM running: expected exactly one, naming ${run.shellFile}, observed ${json(nothing.smokeLines)}`);
    d.log(`preflight:app: --quit with no AIM running: exit 0 after ${nothing.ms} ms, no output but smoke mode's own line`);
    await nothingRunsAfter('--quit with no AIM running');
    saysEngine('--quit with no AIM running', nothing);
    demand('the fuses of the built program', fuseProblems(...(await d.fuses(run)), words.shell));
    // The same launch with what an attacker's environment would set: a program with its fuses on ignores both (a Node that took --quit for its own flag, or `--require` of a file that is not there, would fail).
    const hostile = await d.launch(run, ['--quit'], LIMITS.quitWarmMs, HOSTILE_ENVIRONMENT);
    await requireQuitAtOnce(run, hostile, HOSTILE_ENVIRONMENT, '--quit with ELECTRON_RUN_AS_NODE and NODE_OPTIONS set: expected exit 0 at once with no output (both ignored)');
    bare.quitMs = Math.min(nothing.ms, hostile.ms); // the warm one: the first launch of a run is a cold start, the impostor run's quit is not
    d.log(`preflight:app: the fuses are as the packager's configuration says, and ${words.shell} ignores ELECTRON_RUN_AS_NODE and NODE_OPTIONS (exit 0 after ${hostile.ms} ms)`);
    await nothingRunsAfter('--quit with the hostile environment');
    saysEngine('--quit with the hostile environment', hostile);
    const { proc, report } = await startAndWait(run, 'first start', checkedOrFailed, LIMITS.startMs);
    // Printed before the file is judged: a red file must not hide the one line that says what the app reported for the two folders.
    d.log(foldersLine(report));
    demand('the shell\'s file (the first start)', reportProblems(report, run.expect));
    // What the page tried to do to leave its origin is judged apart: a red there does not stop the checks that follow.
    later('the page\'s attempts to leave its origin', navigationProblems(report));
    const unsigned = await reading("the shell's file (the first start)", 'GET /api/state without the header', run, () => d.anonymousState(run));
    demand('a request without the header or a cookie', unsigned === 401 ? [] : [`GET /api/state: expected 401 (the web answers "signed in" only to the window's header), observed ${unsigned}`]);
    d.log(`preflight:app: the shell's file: the window loaded ${report.page.url} signed in; the bridge has ${report.page.bridge.keys.length} members; ${report.page.tools.filter((t) => t.found).length} tools found inside the app's tools folder; every folder of Electron's inside the throw-away profile; the header rule holds${workerLateNote(report.page)}`);
    const app = await requireProcesses(run, proc, 'the app\'s processes');
    // AIM_IMPORT_ROOT is the only thing derived from the user's real Pictures folder: it took effect when the server made the import folder IN the throw-away work folder.
    const firstLog = await d.readLog(run, run.logFrom);
    demand('the import folder', logProblems(firstLog, [`Created the import folder ${run.importDir}`], 'the supervisor\'s log of the first start'));
    // The worker names the version the folder was built as, not one this run's environment carried in: APP_VERSION is never inherited (`DROPPED`), because Jenkins sets it for every stage and the worker of a folder that was never told its version would otherwise say the build's.
    demand('the worker\'s version', workerVersionProblems(firstLog, report.app?.version, 'the supervisor\'s log of the first start'));
    const smoked = await d.runSmoke(run);
    check(smoked === 0, `scripts/smoke.mjs against the app's server, signed in as a browser: expected exit 0, observed ${smoked}`);
    d.log('preflight:app: scripts/smoke.mjs passed against the app, signing in as a browser with the password');
    await secondLaunch(run, proc, app);
    await quitAndVerify(run, proc, 'quit');
    // Windows only: Electron's own Roaming folder stays empty. (On Linux Electron's data lives in the config folder of the profile, which is checked to be inside it; there is no such folder.)
    const roaming = linux ? [] : await d.roamingEntries(run);
    demand('Electron\'s Roaming folder', roaming.length === 0 ? [] : [`expected nothing created in ${run.roaming} (the app keeps its data in ${run.dataDir}), observed ${json(roaming)}`]);
  }

  async function requireReadOnly() {
    const run = runOf(READ_ONLY);
    const before = await d.manifest();
    await d.makeReadOnly();
    const { proc, report } = await startAndWait(run, 'read-only run', checkedOrFailed, LIMITS.startMs);
    demand('the shell\'s file (the read-only run)', reportProblems(report, run.expect));
    await proveSandbox(run, proc, 'read-only run');
    demand('the pages visited as a browser from the read-only copy', visitProblems(await reading('read-only run', 'the pages as a browser', run, () => d.visit(run, BROWSER_PAGES))));
    await quitAndVerify(run, proc, 'read-only run: quit');
    await d.restoreWritable();
    demand('the read-only copy', manifestProblems(before, await d.manifest()));
    d.log(`preflight:app: read-only run: ${BROWSER_PAGES.length} pages served from a copy nothing may write to, and nothing under its folder changed (${before.size} files)`);
  }

  /** The failed page the window ended on has the reason `expected`, and its text was read: judging earlier would judge a page the next one replaces. */
  const showsReason = (report, expected) => {
    const failed = report?.loads.findLast((url) => url.includes('failed.html'));
    return failed !== undefined && new URL(failed).searchParams.get('reason') === expected && report.shellPages.some((page) => page.url === failed);
  };

  async function requireImpostor() {
    const run = runOf(IMPOSTOR);
    if (bare.quitMs === undefined) throw new Error('the impostor run needs the bare --quit time of the first run, which was not measured: the runs are out of order');
    d.removeReport(run);
    d.log('preflight:app: impostor run: start');
    run.logFrom = await d.logSize(run);
    const proc = d.start(run);
    open.add(proc);
    const placed = await d.placeImpostor(run);
    check(placed, `impostor run: expected an impostor to take port ${run.webPort} after the shell's free check and before the web, observed that the web held it first (or the supervisor never started)`);
    // The product names the program that holds the port on both systems (apps/desktop/src/port-holder.ts; Linux reads /proc): the page names this script's Node.
    const holder = { pid: d.ownPid, name: d.ownName };
    const expected = portTakenText(run.webPort, [holder]);
    const seen = { report: undefined };
    let redirected = false;
    const reached = await poll(async () => {
      seen.report = (await d.report(run)) ?? seen.report;
      if (seen.report?.app !== undefined && !redirected) {
        redirected = true;
        demand('impostor run: the folders Electron reports', appProblems(seen.report.app, run.expect));
      }
      return proc.result !== undefined || showsReason(seen.report, expected);
    }, LIMITS.failedPageMs);
    check(proc.result === undefined, `impostor run: expected the app to keep running with its failed page, observed ${resultOf(proc.result)}`);
    check(reached && seen.report !== undefined, `impostor run: expected the failed page that names the port and the program within ${seconds(LIMITS.failedPageMs)}, observed ${stageOf(seen.report)}`);
    demand('the impostor', impostorProblems({ report: seen.report, requests: d.impostorRequests(), port: run.webPort, holder, listening: d.impostorListening() }));
    const asked = d.impostorRequests();
    const kinds = `${asked.filter((r) => r.url.startsWith('/api/health')).length} health, ${asked.filter((r) => r.url.startsWith('/api/desktop/proof')).length} proof`;
    d.log(`preflight:app: impostor run: the impostor on port ${run.webPort} got ${d.impostorRequests().length} requests, none with the header and no page (${kinds}), and was not ended; the window shows the failed page that names the port and ${holder.name} (process ${holder.pid})`);
    // The stop of an app whose start failed reaches a supervisor whose worker may not have written its token: it waits for the token a few seconds and ends the worker, not after the kill delay.
    await quitAndVerify(run, proc, 'impostor run: quit', ['start: stopped, exit'], earlyQuitLimitMs(bare.quitMs));
  }

  /** A leftover AIM of the user's own that holds the saved web port BEFORE the start: ended before the port is stepped around, the saved port kept, desktop.json not rewritten. */
  async function requireLeftoverAtStart() {
    const run = runOf(LEFTOVER_START);
    d.removeReport(run);
    const standin = await d.startStandin(run);
    const identity = (await listed()).find((p) => p.pid === standin.pid);
    check(identity !== undefined, `leftover run at the start: expected the stand-in (pid ${standin.pid}) to be listed as running, observed it is not`);
    check(await d.holdStandin(run), `leftover run at the start: expected the stand-in to hold port ${run.webPort} before the app starts, observed it could not`);
    d.log(`preflight:app: leftover run at the start: start (a stand-in, process ${standin.pid}, made from ${standin.path}, already holds port ${run.webPort})`);
    run.logFrom = await d.logSize(run);
    const proc = d.start(run);
    open.add(proc);
    let last;
    const reached = await poll(async () => {
      last = (await d.report(run)) ?? last;
      return proc.result !== undefined || (last !== undefined && checkedOrFailed(last));
    }, LIMITS.startMs);
    check(proc.result === undefined, `leftover run at the start: the app ended: expected it to run, observed ${resultOf(proc.result)}`);
    check(reached && last !== undefined, `leftover run at the start: expected the app loaded signed in within ${seconds(LIMITS.startMs)}, observed ${stageOf(last)}`);
    demand('leftover run at the start: the shell\'s file', last.errors);
    const remaining = survivors([identity], await listed());
    const settings = { after: await d.readSettings(run), webPort: run.webPort, workerPort: run.workerPort };
    demand('the leftover AIM at the start', startLeftoverProblems({ report: last, ex: run.expect, port: run.webPort, standin, remaining, output: await d.appOutput(run), settings }));
    // On Linux the stand-in says what it heard: the one SIGTERM that ends a leftover, and nothing sent to it (the shell ended it before it asked anything).
    if (linux) demand('what the stand-in on the saved port heard at the start', standinHeardProblems({ standin, said: d.standinSaid() }));
    d.log(`preflight:app: leftover run at the start: the shell ended the stand-in (process ${standin.pid}) that held port ${run.webPort} before it stepped around it, said so, kept the saved ports in desktop.json, and the window loaded ${last.page.url} signed in${linux ? '; the stand-in heard one SIGTERM and was sent nothing' : ''}`);
    await quitAndVerify(run, proc, 'leftover run at the start: quit');
  }

  /** A leftover AIM of the user's own on the web's port, taken at race time: the shell ends it, says so, and starts again. */
  async function requireLeftover() {
    const run = runOf(LEFTOVER);
    d.removeReport(run);
    const standin = await d.startStandin(run);
    const identity = (await listed()).find((p) => p.pid === standin.pid);
    check(identity !== undefined, `leftover run: expected the stand-in (pid ${standin.pid}) to be listed as running, observed it is not`);
    d.log(`preflight:app: leftover run: start (a stand-in, process ${standin.pid}, made from ${standin.path}, waits to take port ${run.webPort})`);
    run.logFrom = await d.logSize(run);
    const proc = d.start(run);
    open.add(proc);
    const placed = await d.placeStandin(run);
    check(placed, `leftover run: expected the stand-in to take port ${run.webPort} after the shell's free check and before the web, observed that the web held it first (or the supervisor never started)`);
    let last;
    const reached = await poll(async () => {
      last = (await d.report(run)) ?? last;
      return proc.result !== undefined || (last !== undefined && checkedOrFailed(last));
    }, LIMITS.leftoverMs);
    check(proc.result === undefined, `leftover run: the app ended: expected it to run, observed ${resultOf(proc.result)}`);
    check(reached && last !== undefined, `leftover run: expected the app loaded signed in within ${seconds(LIMITS.leftoverMs)}, observed ${stageOf(last)}`);
    demand('leftover run: the shell\'s file', last.errors);
    const remaining = survivors([identity], await listed());
    demand('the leftover AIM', leftoverProblems({ report: last, ex: run.expect, port: run.webPort, standin, remaining, output: await d.appOutput(run) }));
    // On Linux the stand-in says what it heard: the one SIGTERM that ends a leftover, and nothing sent to it but the shell's own readiness polls of the port it had chosen for the web.
    const said = linux ? d.standinSaid() : '';
    if (linux) demand('what the stand-in at race time heard', standinHeardProblems({ standin, said, healthPolls: true }));
    const heard = linux ? `; the stand-in heard one SIGTERM and was sent nothing but the shell's own readiness question (${standinRequests(said).length} header-less GET /api/health polls)` : '';
    d.log(`preflight:app: leftover run: the shell ended the stand-in (process ${standin.pid}) that held port ${run.webPort}, said so, started again, and the window loaded ${last.page.url} signed in${heard}`);
    await quitAndVerify(run, proc, 'leftover run: quit');
  }

  let failure;
  try {
    // The shell lets EXTERNAL_OPEN_LIMIT links through a minute: an attempt of the page beyond them would be dropped silently and read as "opened nothing".
    demand('the attempts of the page to leave its origin', budgetProblems(NAV_ACTIONS.filter((action) => action.opens).length, EXTERNAL_OPEN_LIMIT));
    // Whether Defender's real-time scan is on is said once, first: it is what the slow waits of the run are compared with (information only, never judged; it cannot fail).
    if (d.platform === 'win32') d.log(await defenderLine(() => d.defender()));
    if (linux) {
      // The Linux smoke is given the app and builds nothing: the folder is checked by the repository's own layout rule for the Linux app, before anything starts.
      d.log("preflight:app: checking the app folder it was given (checkLayout of scripts/build-desktop.mjs, the Linux app's layout), and building nothing");
      demand('the app folder it was given', await d.checkApp());
    } else {
      d.log(`preflight:app: building the unpacked app (and nothing the packager would download)`);
      demand('the build', buildProblems(String((await d.build()) ?? '')));
    }
    const copyFrom = d.now();
    await d.prepare();
    copiedAt.at = d.now();
    d.log(`preflight:app: the copy of the ${linux ? 'app' : 'unpacked app'} took ${copiedAt.at - copyFrom} ms`);
    await requireFirstRun();
    await d.makeLongClip(runOf(MAIN));
    const afterKill = await killedDuringEncode(runOf(MAIN));
    await recoveredAfterKill(afterKill);
    await requireReadOnly();
    await requireImpostor();
    await requireLeftoverAtStart();
    await requireLeftover();
    const left = await d.leftovers();
    demand('after the whole run', left.length === 0 ? [] : [`expected no program of ${SMOKE_DIR} running, observed ${json(programLines(left))}`]);
    if (findings.length > 0) throw new Error(findings.join('\n'));
    if (d.keepAlways === true) d.keepLogs();
  } catch (e) {
    const said = e instanceof Error ? e.message : String(e);
    // A step the rest did not depend on went red and the run went on: it is told with whatever ended the run, never lost behind it.
    failure = [said, ...findings.filter((finding) => !said.includes(finding))].join('\n');
    d.log(`preflight:app: FAILED at ${failure}`);
    for (const run of runs.values()) d.showLog(run);
    d.keepLogs();
  } finally {
    failure = await tidyUp(failure);
  }

  /**
   * The end of every run: whatever happened, `AIM.exe --quit` for an app still up, then the end of every process this script started and every program
   * found running under the smoke's folder, then the impostor and the folders. No step may skip the next or hide the failure that brought the run here.
   */
  async function tidyUp(first) {
    let result = first;
    for (const proc of open) {
      if (proc.result !== undefined) continue;
      const run = [...runs.values()].find((r) => r.live === proc.pid) ?? runs.get(MAIN);
      if (run !== undefined) await quietly('the quit of an app still up', () => d.launch(run, ['--quit'], LIMITS.tidyQuitMs)); // NOSONAR S9382: at most one app runs
      if (proc.result === undefined) await endQuietly(proc.pid); // NOSONAR S9382: as above
    }
    await quietly('the impostor', () => d.stopImpostor());
    await quietly('the stand-in', () => d.stopStandin());
    const stray = (await quietly(`the list of the programs under ${SMOKE_DIR}`, () => d.leftovers())) ?? [];
    for (const p of stray) await endQuietly(p.pid, p.started); // NOSONAR S9382: each end is a taskkill; the count matters, not the order
    const alive = survivors([...known.values()], (await quietly('the process listing', listed)) ?? []);
    for (const p of alive) await endQuietly(p.pid, p.started); // NOSONAR S9382: as above
    const leftovers = new Set([...stray.map((p) => p.pid), ...alive.map((p) => p.pid)]);
    if (leftovers.size > 0) result ??= `${leftovers.size} process(es) of the app were still running at the end of the run and were ended`;
    try {
      await d.cleanup();
    } catch (e) {
      const why = `could not remove the smoke's folders: ${e instanceof Error ? e.message : String(e)}`;
      d.log(`preflight:app: ${why}`);
      result ??= why;
    }
    return result;
  }

  /** Ends one process; a failure is one log line (the clean-up goes on). */
  function endQuietly(pid, started) {
    return quietly(`could not end pid ${pid}`, () => d.endProcess(pid, started));
  }

  /** Does `action`; a failure is one log line and the clean-up goes on. */
  async function quietly(what, action) {
    try {
      return await action();
    } catch (e) {
      d.log(`preflight:app: ${what}: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    }
  }

  const minutes = ((d.now() - startedAt) / 60_000).toFixed(1);
  d.log(failure === undefined ? `preflight:app PASSED in ${minutes} min` : `preflight:app FAILED in ${minutes} min`);
  return failure === undefined ? 0 : 1;
}

// ── The real world ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Runs a program from its absolute path with an argument array; resolves with its stdout. */
function execText(file, args) {
  return execBounded(file, args, LIMITS.execMs);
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

/** Runs a program with its output both shown and kept: `{ code, text }` (the build's own lines are read by the stage, and the person watching still sees them). */
function runAndTee(file, args) {
  return new Promise((resolve) => {
    const chunks = [];
    const child = spawn(file, args, { cwd: ROOT, env: process.env, stdio: ['inherit', 'pipe', 'pipe'] });
    child.stdout.on('data', (chunk) => {
      chunks.push(chunk);
      process.stdout.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      chunks.push(chunk);
      process.stderr.write(chunk);
    });
    child.on('error', () => resolve({ code: 1, text: Buffer.concat(chunks).toString('utf8') }));
    child.on('exit', (code) => resolve({ code: code ?? 1, text: Buffer.concat(chunks).toString('utf8') }));
  });
}

/** The files under `dir` as `path -> "size:mtimeMs"`: what a manifest compares. */
export function manifestOf(dir) {
  const entries = new Map();
  const walk = (folder) => {
    for (const item of readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, item.name);
      if (item.isDirectory()) walk(full);
      else {
        const stats = lstatSync(full);
        entries.set(path.relative(dir, full), `${stats.size}:${Math.trunc(stats.mtimeMs)}`);
      }
    }
  };
  walk(dir);
  return entries;
}


/** The folder that holds the profile of one run, and every path the run uses. */
export function runPaths({ name, appDir, base = SMOKE_DIR, cardsDir = path.join(ROOT, 'test', 'fixtures', 'cards'), webPort, workerPort, version, platform = 'win32', arch = process.arch }) {
  const p = platform === 'linux' ? path.posix : path;
  const profile = p.join(base, 'profiles', name, USER_FOLDER);
  const work = p.join(base, 'work', name);
  const own = platform === 'linux' ? linuxPlaces({ profile, base, name, appDir, arch }) : windowsPlaces({ profile, appDir });
  const { dataDir, toolsDir } = own;
  return {
    name,
    appDir,
    ...own,
    profile,
    configDir: p.join(dataDir, 'config'),
    logFile: p.join(dataDir, 'logs', 'aim.log'),
    settingsFile: p.join(dataDir, 'desktop.json'),
    workDir: work,
    shellFile: p.join(work, 'shell.json'),
    outFile: p.join(work, 'app.out'),
    /** The files of the relaunch that is made while the app is quitting: the app that is stopping must not write into the new launch's, and the `--quit` of the app that asks for the stop prints into its own. */
    relaunchShellFile: p.join(work, 'shell-relaunch.json'),
    relaunchOutFile: p.join(work, 'relaunch.out'),
    quitOutFile: p.join(work, 'quit.out'),
    /** An empty folder of fake devices for the relaunched app (the long card is still plugged in the folder the quitting app holds). */
    afterQuitDevicesDir: p.join(work, 'no-devices-after-quit'),
    fakeDir: p.join(work, 'fake'),
    /** An empty folder of fake devices: the start right after the kill sees no card (the long card is still in `fakeDir`, held by the old run, and an app that found it would import it again). */
    noDevicesDir: p.join(work, 'no-devices'),
    importDir: p.join(work, 'import'),
    rcloneDir: p.join(work, 'rclone-out'),
    cardsDir,
    webPort,
    workerPort,
    origin: `http://127.0.0.1:${webPort}`,
    user: 'smoke',
    password: `smoke-${name}-password`,
    expect: { version, appDir, root: profile, origin: `http://127.0.0.1:${webPort}`, toolsDir, platform, systemPrograms: platform === 'linux' ? SYSTEM_PROGRAMS : [] },
    live: undefined,
  };
}

/** Windows: the program, the app's Node, its tools and the folders of the profile (`AppData\Local` and `Roaming`, `Temp`), as the shell and Electron put their data there. */
function windowsPlaces({ profile, appDir }) {
  const local = path.join(profile, 'AppData', 'Local');
  return {
    exe: path.join(appDir, 'AIM.exe'),
    node: path.join(appDir, 'resources', 'aim', 'node', 'node.exe'),
    toolsDir: path.join(appDir, 'resources', 'aim', 'tools', 'win32-x64'),
    local,
    roaming: path.join(profile, 'AppData', 'Roaming'),
    temp: path.join(profile, 'Temp'),
    dataDir: path.join(local, 'AIM'),
  };
}

/**
 * Linux: the program `aim`, the app's Node and tools by the app's layout, and the folders the shell and Electron use (apps/desktop/src/paths.ts: `$XDG_DATA_HOME/aim`; Electron's own data is
 * under `$XDG_CONFIG_HOME/AIM`, its temp folder follows `TMPDIR`), all inside the profile. `pathDir` is the one folder of the app's PATH. The made profile has no Pictures folder, as on Windows.
 */
function linuxPlaces({ profile, base, name, appDir, arch }) {
  const programs = linuxProgramsOf(appDir, arch);
  const dataHome = path.posix.join(profile, '.local', 'share');
  return {
    exe: programs.exe,
    node: programs.node,
    toolsDir: programs.toolsDir,
    configHome: path.posix.join(profile, '.config'),
    dataHome,
    cacheHome: path.posix.join(profile, '.cache'),
    temp: path.posix.join(profile, 'tmp'),
    dataDir: path.posix.join(dataHome, 'aim'),
    pathDir: path.posix.join(base, 'path', name),
  };
}

/** What the impostor of step 5 is: a loopback server on AIM's web port that answers the health route 200 and anything else with a page, and records every request. */
export function impostorServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, header: req.headers['x-aim-desktop'] !== undefined });
    if (req.url?.startsWith('/api/health')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"status":"ok"}');
    } else if (req.url?.startsWith('/api/desktop/proof')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"proof":"not-the-proof"}');
    } else {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>impostor</title>');
    }
  });
  const listen = (port) =>
    new Promise((resolve) => {
      server.once('error', () => resolve(false));
      server.listen({ port, host: '127.0.0.1', exclusive: true }, () => resolve(true));
    });
  // Every connection is ended too: one a client left open would keep `close` waiting for ever.
  const close = () =>
    new Promise((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
      server.closeAllConnections();
    });
  return { listen, requests: () => requests, close, listening: () => server.listening };
}

/** The script of the stand-in: it waits for a line on its standard input, then listens on the port given as its argument (the loopback address, exclusively) and says so. */
export const STANDIN_SCRIPT =
  "process.stdin.once('data', () => { require('node:net').createServer((socket) => socket.destroy()).listen({ port: Number(process.argv[1]), host: '127.0.0.1', exclusive: true }, () => process.stdout.write('listening')); }); setInterval(() => {}, 1000000); process.stdout.write('waiting');";

/**
 * What a crashed AIM leaves on its port, made from `node` (the app's own server Node: its path is this install's): a process that waits until `listen(limitMs)` tells it to,
 * and then holds `port` on 127.0.0.1. `ready` resolves when it has started and waits; `listen` resolves true when it holds the port (false when it could not within the bound);
 * `stop` ends it if it still runs. `env` is its whole environment.
 */
export function standinProcess(node, port, env, { script = STANDIN_SCRIPT, stopSignal } = {}) {
  const child = spawn(node, ['-e', script, String(port)], { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const said = [];
  const waiters = [];
  child.stdout.on('data', (chunk) => {
    said.push(String(chunk));
    for (const waiter of waiters.splice(0)) waiter();
  });
  child.on('error', () => {
    for (const waiter of waiters.splice(0)) waiter();
  });
  const heard = (word, limitMs) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), limitMs);
      const look = () => {
        if (said.join('').includes(word)) {
          clearTimeout(timer);
          resolve(true);
        } else waiters.push(look);
      };
      look();
    });
  return {
    pid: child.pid,
    ready: heard('waiting', 20_000).then((ok) => {
      if (!ok) throw new Error('the stand-in did not start');
    }),
    listen: (limitMs) => {
      child.stdin.write('go\n');
      return heard('listening', limitMs);
    },
    /** What the stand-in has written so far: the words of its script, one per line. */
    said: () => said.join(''),
    stop: () => {
      if (child.exitCode === null && child.signalCode === null) child.kill(stopSignal);
    },
  };
}

/**
 * One launch of the app that is waited for: `{ code, timedOut, ms, output, smokeLines, engineLines }`. A program that is cut after `limitMs` is `timedOut` (no code), one that exits has its `code`, and one that could
 * NOT BE STARTED has `startFailure` (`startFailureOf`: what the system said and how long after the start call it came) and no code: it is none of the other two.
 */
export async function launchApp({ exe, args, cwd, env, limitMs, platform }) {
  const started = Date.now();
  const chunks = [];
  let child;
  try {
    child = spawn(exe, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false });
  } catch (spawnError) {
    // Windows refuses some programs by throwing from the start call (EPERM, EFTYPE, UNKNOWN) instead of reporting it as the child's error: the same outcome.
    return { timedOut: false, code: null, startFailure: startFailureOf(spawnError, Date.now() - started, exe), ms: Date.now() - started, output: '', smokeLines: [], engineLines: [] };
  }
  child.stdout.on('data', (c) => chunks.push(c));
  child.stderr.on('data', (c) => chunks.push(c));
  const outcome = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ timedOut: true, code: null }), limitMs);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ timedOut: false, code });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ timedOut: false, code: null, startFailure: startFailureOf(error, Date.now() - started, exe) });
    });
  });
  if (outcome.timedOut) await endProgramTree(child.pid, platform, { child }).catch(() => undefined);
  return { ...outcome, ms: Date.now() - started, ...splitSmokeOutput(Buffer.concat(chunks).toString('utf8'), platform) };
}

/** The processes of this machine as /proc lists them (the Linux readers' seam; `fs/promises` strings). */
const procIo = { readdir: (dir) => readdirAsync(dir), readFile: (file) => readFileAsync(file, 'utf8'), readlink: (file) => readlinkAsync(file) };

/** Ends `pid` and everything below it: on Windows by the supervisor's tree killer, on Linux by walking the tree (there is no job object). No grace: the smoke ends what it ends outright. */
export function endProgramTree(pid, platform, { started, child } = {}) {
  if (platform === 'linux') return endTreeLinux(pid, { list: () => listProcesses('linux', process.env, procIo), started, child });
  return endTree(pid, { platform, grace: false });
}

/**
 * The start of the app that is not waited for: `{ pid, result }`, `result` undefined until the program ended. Its output goes to `outFile` through a descriptor opened here and kept in `fds` for the clean-up.
 * A program that could not be started never exited: what the system said is kept as `result.startFailure` (`startFailureOf`), whether the start call threw or the child reported it, no check reads it as an
 * exit code, and the descriptor is closed and forgotten (a leaked one keeps the file locked).
 */
export function startApp({ exe, args = [], cwd, env, outFile, fds, held }) {
  const out = openSync(outFile, 'a');
  fds.add(out);
  const startedAt = Date.now();
  const failed = (error) => {
    if (fds.delete(out)) closeSync(out);
    return { code: null, signal: null, startFailure: startFailureOf(error, Date.now() - startedAt, exe) };
  };
  let child;
  try {
    child = spawn(exe, args, { cwd, env, stdio: ['ignore', out, out], windowsHide: false });
  } catch (spawnError) {
    return { pid: undefined, result: failed(spawnError) };
  }
  const proc = { pid: child.pid, result: undefined };
  // The handle is kept (by pid) so that the smoke ends this process through it, never by a number the system may have given to another.
  held?.set(child.pid, child);
  child.on('exit', (code, signal) => {
    proc.result = { code, signal };
  });
  child.on('error', (error) => {
    proc.result = failed(error);
  });
  return proc;
}

/** Wires `runApp` to this machine: the real build, the real app, real processes. */
export async function createWorld({ argv, env = process.env, appFolder }) {
  const platform = process.platform;
  const { exitCode } = runner(ROOT, env);
  const version = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const systemRoot = env.SystemRoot ?? String.raw`C:\Windows`;
  const appDir = path.join(SMOKE_DIR, APP_FOLDER);
  const ioOf = { run: execText, readFile: (file) => readFileSync(file, 'utf8'), readlink: platform === 'linux' ? (file) => readlinkSync(file) : () => '' };
  let interrupted = false;
  let impostor;
  /** The stand-in of the leftover run: a child of the app's own server Node, waiting to be told to take the port. */
  let standin;
  // One pair of free ports for each run, all taken together so no two runs are given the same one (the shell reads its pair from its settings file).
  const free = await freePorts(10);
  const ports = { [MAIN]: [free[0], free[1]], [READ_ONLY]: [free[2], free[3]], [IMPOSTOR]: [free[4], free[5]], [LEFTOVER]: [free[6], free[7]], [LEFTOVER_START]: [free[8], free[9]] };
  const apps = new Map();
  const outFds = new Set();
  /** The handles of the apps this script started, by pid: it ends them through the handle (Linux), never by a number the system may have reused. */
  const held = new Map();
  for (const signal of ['SIGINT', 'SIGBREAK', 'SIGTERM']) {
    process.on(signal, () => {
      interrupted = true;
    });
  }
  const runEnv = (run) => appEnv({ base: env, run, systemRoot, platform });

  /** The deny entry of the read-only check and its removal, both for the account of this process's token (`*SID` from `whoami /user`, read once): the session's environment is not the account. */
  const smokeAccount = accountDeny({
    whoami: () => execText(systemTool(env, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh']),
    icacls: (args) => execText(systemTool(env, 'icacls.exe'), args),
  });

  /** A signed-in browser: the cookie and the CSRF token of `POST /api/auth/login`; `get(path)` answers `{ status, text, json }`. */
  async function browser(run) {
    const url = (p) => `${run.origin}${p}`;
    const signal = () => AbortSignal.timeout(LIMITS.requestMs);
    const login = await fetch(url('/api/auth/login'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: run.user, password: run.password }), signal: signal() });
    if (login.status !== 200) throw new Error(`the browser could not sign in as ${run.user}: status ${login.status}`);
    const cookie = sessionCookieOf(login.headers.getSetCookie());
    return {
      get: async (p) => {
        const res = await fetch(url(p), { headers: { cookie }, redirect: 'manual', signal: signal() });
        const text = await res.text();
        return { status: res.status, text };
      },
    };
  }

  const world = {
    platform,
    ownPid: process.pid,
    ownName: path.basename(process.execPath),
    keepAlways: argv.includes('--keep-logs'),
    log: (line) => console.log(line),
    now: () => Date.now(),
    sleep: (ms) => sleepMs(ms),
    sampleSleep: (ms, signal) => sleepMs(ms, undefined, { signal }),
    interrupted: () => interrupted,
    pathProblems: () => pathProblems(appPath(systemRoot), [...NATIVE_TOOLS, 'dnglab', 'restic', 'enfuse', 'align_image_stack', 'immich', 'node'], existsSync),
    async build() {
      const cards = await exitCode(process.execPath, [path.join(ROOT, 'scripts', 'make-fixture-cards.mjs')]);
      if (cards !== 0) throw new Error(`make-fixture-cards exited ${cards}`);
      // What a crashed earlier run left: a deny entry on its app folder (rmSync would stop on it) and programs running from under the folder.
      const leftBehind = path.join(SMOKE_DIR, APP_FOLDER);
      if (existsSync(leftBehind)) await smokeAccount.removeDeny(leftBehind).catch(() => undefined);
      for (const p of await processesUnder({ env, folder: SMOKE_DIR }).catch(() => [])) await endTree(p.pid, { platform, grace: false }).catch(() => undefined); // NOSONAR S9382: a few, one after the other
      rmSync(SMOKE_DIR, { recursive: true, force: true, maxRetries: LIMITS.rmRetries, retryDelay: LIMITS.rmRetryMs });
      rmSync(LOGS_DIR, { recursive: true, force: true });
      const { code, text } = await runAndTee(process.execPath, [path.join(ROOT, 'scripts', 'build-desktop.mjs'), ...buildArgs(argv)]);
      if (code !== 0) throw new Error(`build:desktop ${buildArgs(argv).join(' ')} exited ${code}: the unpacked app was not built (the build's own message says what to fetch)`);
      return text;
    },
    prepare() {
      mkdirSync(SMOKE_DIR, { recursive: true });
      cpSync(UNPACKED, appDir, { recursive: true });
    },
    setup(name) {
      const run = runPaths({ name, appDir, webPort: ports[name][0], workerPort: ports[name][1], version });
      apps.set(name, run);
      // (the import folder is left to the app to make: its log line says AIM_IMPORT_ROOT took effect)
      for (const dir of [run.local, run.roaming, run.temp, run.fakeDir, run.noDevicesDir, run.afterQuitDevicesDir, run.rcloneDir, path.dirname(run.shellFile), path.join(run.configDir, 'plugins'), path.join(run.configDir, 'rclone')]) mkdirSync(dir, { recursive: true });
      writeFileSync(run.settingsFile, `${JSON.stringify({ webPort: run.webPort, workerPort: run.workerPort })}\n`);
      writeFileSync(path.join(run.configDir, 'rclone', 'rclone.conf'), RCLONE_CONF);
      cpSync(path.join(ROOT, 'apps', 'worker', 'test', 'fixtures', 'plugins', 'proxy-transform.mjs'), path.join(run.configDir, 'plugins', 'proxy-transform.mjs'));
      return run;
    },
    start(run) {
      const proc = startApp({ exe: run.exe, cwd: SMOKE_DIR, env: runEnv(run), outFile: run.outFile, fds: outFds, held });
      run.live = proc.pid;
      return proc;
    },
    report(run) {
      try {
        return JSON.parse(readFileSync(run.shellFile, 'utf8'));
      } catch {
        return undefined;
      }
    },
    removeReport: (run) => rmSync(run.shellFile, { force: true }),
    list: () => listProcesses(platform, env, { run: execText, readFile: (file) => readFileSync(file, 'utf8') }),
    sample: (pids, signal) => sampleProcesses(env, { run: (file, args, aborted) => execBounded(file, args, LIMITS.sampleMs, 'the read of the killed process did not finish', undefined, aborted) }, pids, signal),
    defender: () => readDefender(env, { run: (file, args) => execBounded(file, args, LIMITS.sampleMs, 'the read of Defender\'s state did not finish') }),
    lockPid(run) {
      try {
        return lockPidOf(readFileSync(path.join(run.configDir, 'aim.lock'), 'utf8'));
      } catch {
        return undefined;
      }
    },
    pidAlive,
    inspect: (pids, supervisor) => inspectProcesses({ env, pids: [...new Set(pids)], supervisor }),
    commandLine: (pid) => commandLineOf(platform, env, ioOf, pid),
    /** What the process runs: Windows its command line, Linux the real path of its `exe` link (`programOf`). */
    programOf: (pid) => programOf(platform, env, ioOf, pid),
    kill: (pid) => execText(systemTool(env, 'taskkill.exe'), ['/PID', String(pid), '/F']),
    endProcess: (pid) => endTree(pid, { platform, grace: false }),
    startQuit: (run) => startApp({ exe: run.exe, args: ['--quit'], cwd: SMOKE_DIR, env: runEnv(run), outFile: run.quitOutFile, fds: outFds, held }),
    launch: (run, args, limitMs, extraEnv = {}) => launchApp({ exe: run.exe, args, cwd: SMOKE_DIR, env: { ...runEnv(run), ...extraEnv }, limitMs, platform }),
    runSmoke: (run) =>
      exitCode(process.execPath, [path.join(ROOT, 'scripts', 'smoke.mjs')], {
        env: {
          SMOKE_URL: run.origin,
          SMOKE_EXPORT_ROOT: run.importDir,
          SMOKE_IMPORT_DIR: run.importDir,
          SMOKE_NATIVE: '1',
          SMOKE_RCLONE_DIR: run.rcloneDir,
          SMOKE_CONFIG_DIR: run.configDir,
          SMOKE_FAKE_DIR: run.fakeDir,
          SMOKE_USERNAME: run.user,
          SMOKE_PASSWORD: run.password,
          AIM_BUNDLED_TOOLS_DIR: run.toolsDir,
        },
      }),
    plugBigCard(run) {
      const staged = path.join(run.fakeDir, '.big-card');
      rmSync(staged, { recursive: true, force: true });
      makeBigFile(path.join(staged, 'DCIM', '100BIG', BIG_FILE_NAME), readFileSync(BIG_HEADER_FILE), BIG_FILE_BYTES);
      // Appears the way a card is plugged: made under a dot name (the fake source skips those) and then renamed into place.
      renameSync(staged, path.join(run.fakeDir, 'big'));
    },
    removeBigCard(run, part) {
      const gone = { recursive: true, force: true, maxRetries: LIMITS.rmRetries, retryDelay: LIMITS.rmRetryMs };
      rmSync(path.join(run.fakeDir, 'big'), gone);
      // The copy the stop waited for (and its part, when the stop was forced before the copy ended).
      for (const left of [bigCopyOf(part), part]) if (left !== undefined) rmSync(left, gone);
    },
    async makeLongClip(run) {
      const ffmpeg = path.join(run.toolsDir, 'ffmpeg', 'bin', 'ffmpeg.exe');
      await makeLongClip(ffmpeg, path.join(run.workDir, LONG_CLIP_NAME));
    },
    plugLongCard(run) {
      const staged = path.join(run.fakeDir, '.long-card');
      rmSync(staged, { recursive: true, force: true });
      mkdirSync(path.join(staged, 'DCIM', '100LONG'), { recursive: true });
      cpSync(path.join(run.workDir, LONG_CLIP_NAME), path.join(staged, 'DCIM', '100LONG', LONG_CLIP_NAME));
      // Appears the way a card is plugged: made under a dot name (the fake source skips those) and then renamed into place.
      renameSync(staged, path.join(run.fakeDir, 'long'));
    },
    removeLongCard: (run) => rmSync(path.join(run.fakeDir, 'long'), { recursive: true, force: true, maxRetries: LIMITS.rmRetries, retryDelay: LIMITS.rmRetryMs }),
    logSize(run) {
      try {
        return statSync(run.logFile).size;
      } catch {
        return 0;
      }
    },
    // From a byte offset: what one start of the app wrote, and not what an earlier start left in the same file.
    readLog(run, from = 0) {
      try {
        return readFileSync(run.logFile).subarray(from).toString('utf8');
      } catch {
        return '';
      }
    },
    async fuses(run) {
      const here = createRequire(path.join(ROOT, 'apps', 'desktop', 'package.json'));
      const fromBuilder = createRequire(createRequire(here.resolve('electron-builder/package.json')).resolve('app-builder-lib/package.json'));
      const { getCurrentFuseWire, FuseV1Options } = fromBuilder('@electron/fuses');
      const { FUSES } = await import(pathToFileURL(path.join(ROOT, 'apps', 'desktop', 'electron-builder.config.mjs')).href);
      // `file:` pages keep their extra privileges ON: with the fuse off the shell's own starting page showed no text at all (measured on this program: 3 starts of 3 empty, 0 of 3 with it on),
      // so the smoke reads it as on and the page's text is a check of the same run.
      return [await getCurrentFuseWire(run.exe), FuseV1Options, { ...FUSES, grantFileProtocolExtraPrivileges: true }];
    },
    roamingEntries: (run) => (existsSync(run.roaming) ? readdirSync(run.roaming) : []),
    async anonymousState(run) {
      return (await fetch(`${run.origin}/api/state`, { redirect: 'manual', signal: AbortSignal.timeout(LIMITS.requestMs) })).status;
    },
    async jobs(run) {
      const res = await (await browser(run)).get('/api/jobs?per_page=200');
      if (res.status !== 200) throw new Error(`GET /api/jobs answered ${res.status}`);
      return JSON.parse(res.text).items;
    },
    async visit(run, paths) {
      const b = await browser(run);
      const out = [];
      for (const p of paths) {
        const res = await b.get(p); // NOSONAR S9382: one page after another, as a browser
        out.push({ path: p, status: res.status, html: isHtmlPage(res.text) });
      }
      return out;
    },
    partFiles(run) {
      const found = [];
      const walk = (dir) => {
        if (!existsSync(dir)) return;
        for (const item of readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, item.name);
          if (item.isDirectory()) walk(full);
          else if (item.name.endsWith('.part')) found.push(full);
        }
      };
      walk(run.importDir);
      return found;
    },
    async placeImpostor(run) {
      // The hostile shape: it answers the health route 200 and wants the window's proof, so the shell may ask for it (a nonce, no secret) before the web gives up; the page is the same either way.
      impostor = impostorServer();
      const end = Date.now() + LIMITS.impostorMs;
      while (!existsSync(run.logFile)) {
        if (Date.now() > end) return false;
        await sleepMs(LIMITS.impostorPollMs); // NOSONAR S9382: a poll
      }
      return impostor.listen(run.webPort);
    },
    impostorRequests: () => impostor?.requests() ?? [],
    impostorListening: () => impostor?.listening() ?? false,
    stopImpostor: () => Promise.resolve(impostor?.close()),
    async startStandin(run) {
      standin = standinProcess(run.node, run.webPort, { SystemRoot: systemRoot, PATH: appPath(systemRoot) });
      await standin.ready;
      return { pid: standin.pid, path: run.node };
    },
    holdStandin: () => standin.listen(LIMITS.standinMs),
    readSettings: (run) => (existsSync(run.settingsFile) ? readFileSync(run.settingsFile, 'utf8') : ''),
    async placeStandin(run) {
      const end = Date.now() + LIMITS.impostorMs;
      while (!existsSync(run.logFile)) {
        if (Date.now() > end) return false;
        await sleepMs(LIMITS.impostorPollMs); // NOSONAR S9382: a poll
      }
      return standin.listen(LIMITS.standinMs);
    },
    appOutput: (run) => (existsSync(run.outFile) ? readFileSync(run.outFile, 'utf8') : ''),
    stopStandin: () => Promise.resolve(standin?.stop()),
    manifest: () => manifestOf(appDir),
    async makeReadOnly() {
      await smokeAccount.deny(appDir, '(OI)(CI)(WD,AD,WEA,WA,DC)');
      // Proof that it is read-only: a file cannot be made at the top of the folder or deep inside it.
      for (const where of [appDir, path.join(appDir, 'resources', 'aim', 'web'), path.join(appDir, 'resources', 'aim', 'node')]) {
        const probe = path.join(where, 'aim-smoke-write-probe.tmp');
        try {
          writeFileSync(probe, 'x');
        } catch {
          continue;
        }
        rmSync(probe, { force: true });
        throw new Error(`the copy is not read-only: a file could be made in ${where} after the deny entry`);
      }
    },
    async restoreWritable() {
      await smokeAccount.removeDeny(appDir);
    },
    leftovers: () => processesUnder({ env, folder: SMOKE_DIR }),
    showLog(run) {
      const lines = (existsSync(run.logFile) ? readFileSync(run.logFile, 'utf8') : '').split('\n');
      console.log(`--- the last ${Math.min(lines.length, 60)} lines of ${run.name}'s log (${run.logFile}) ---\n${lines.slice(-60).join('\n')}\n---`);
    },
    keepLogs() {
      mkdirSync(LOGS_DIR, { recursive: true });
      for (const run of apps.values()) {
        for (const file of [run.logFile, run.shellFile, run.outFile, run.relaunchShellFile, run.relaunchOutFile, run.quitOutFile]) {
          if (existsSync(file)) cpSync(file, path.join(LOGS_DIR, `${run.name}-${path.basename(file)}`));
        }
      }
      console.log(`preflight:app: the logs and the shell's files of the runs are kept in ${LOGS_DIR}`);
    },
    async cleanup() {
      for (const fd of outFds) closeSync(fd);
      outFds.clear();
      // A folder that was made unwritable is made writable first; a deny entry left behind would keep the folder from being removed.
      if (existsSync(appDir)) await smokeAccount.removeDeny(appDir).catch(() => undefined);
      rmSync(SMOKE_DIR, { recursive: true, force: true, maxRetries: LIMITS.rmRetries, retryDelay: LIMITS.rmRetryMs });
    },
  };
  if (platform !== 'linux') return world;
  const keepStandin = (made) => {
    standin = made;
  };
  return Object.assign(world, linuxWorld({ env, exitCode, version, appDir, appFolder, getStandin: () => standin, setStandin: keepStandin, apps, ports, outFds, held }));
}

/** The layout problems of the folder; a rule that throws (a folder that is not an app) is a problem too, in words. */
export function layoutProblemsOf(folder, version) {
  try {
    return layoutProblems(folder, { version });
  } catch (e) {
    return [`${folder}: the layout rule could not read it: ${e instanceof Error ? e.message : String(e)}`];
  }
}

/**
 * What differs on Linux (the rest of `createWorld`'s world is the same on both): the smoke is given the app and builds nothing; the PATH is a folder the run makes; the copy keeps the tools' links;
 * processes, windows and the programs under the smoke's folder are read from /proc and the X server; the read-only copy is made with modes; the shell is killed with SIGKILL; a stand-in is
 * a program that records whether it was signalled or sent anything.
 */
function linuxWorld({ env, exitCode, version, appDir, appFolder, getStandin, setStandin, apps, ports, outFds, held }) {
  /** What undoes `makeTreeReadOnly`. */
  let restoreModes;
  /** The real path of the smoke's folder (a program's `exe` link is a real path; the checkout may be reached through a link). */
  const smokeReal = () => (existsSync(SMOKE_DIR) ? realpathSync(SMOKE_DIR) : SMOKE_DIR);
  const bundled = [...NATIVE_TOOLS, 'dnglab', 'restic', 'enfuse', 'enblend', 'align_image_stack', 'immich', 'node'];
  const madePaths = new Map();
  return {
    pathProblems: () => [...madePaths.values()].flatMap((folder) => pathProblems(folder, bundled, existsSync, undefined, 'linux')),
    checkApp: () =>
      checkAppFolder({
        layout: () => layoutProblemsOf(appFolder, version),
        async cards() {
          const code = await exitCode(process.execPath, [path.join(ROOT, 'scripts', 'make-fixture-cards.mjs')]);
          if (code !== 0) throw new Error(`make-fixture-cards exited ${code}`);
        },
        // What a crashed earlier run left: a copy made unwritable (rmSync would stop on it) and programs running from under the folder.
        async tidy() {
          makeTreeWritable(SMOKE_DIR);
          for (const p of await linuxProcessesUnder({ folder: smokeReal() }).catch(() => [])) await endProgramTree(p.pid, 'linux', { started: p.started }).catch(() => undefined); // NOSONAR S9382: a few, one after the other
          rmSync(SMOKE_DIR, { recursive: true, force: true, maxRetries: LIMITS.rmRetries, retryDelay: LIMITS.rmRetryMs });
          rmSync(LOGS_DIR, { recursive: true, force: true });
        },
      }),
    prepare() {
      mkdirSync(SMOKE_DIR, { recursive: true });
      // The links of the bundled tools (Debian's libraries, the Hugin set's) are kept as links: a copy that followed them would be a different app.
      cpSync(appFolder, appDir, { recursive: true, verbatimSymlinks: true });
    },
    setup(name) {
      const run = runPaths({ name, appDir: realpathSync(appDir), webPort: ports[name][0], workerPort: ports[name][1], version, platform: 'linux' });
      run.node = realpathSync(run.node);
      apps.set(name, run);
      for (const dir of [run.configHome, run.dataHome, run.cacheHome, run.temp, run.fakeDir, run.noDevicesDir, run.afterQuitDevicesDir, run.rcloneDir, path.dirname(run.shellFile), path.join(run.configDir, 'plugins'), path.join(run.configDir, 'rclone')]) mkdirSync(dir, { recursive: true });
      const made = linkSystemPrograms({ folder: run.pathDir });
      madePaths.set(name, run.pathDir);
      if (madePaths.size === 1) console.log(systemPathLine({ folder: run.pathDir, ...made }));
      writeFileSync(run.settingsFile, `${JSON.stringify({ webPort: run.webPort, workerPort: run.workerPort })}\n`);
      writeFileSync(path.join(run.configDir, 'rclone', 'rclone.conf'), RCLONE_CONF);
      cpSync(path.join(ROOT, 'apps', 'worker', 'test', 'fixtures', 'plugins', 'proxy-transform.mjs'), path.join(run.configDir, 'plugins', 'proxy-transform.mjs'));
      return run;
    },
    helperMode: (run) => helperMode(path.posix.join(run.appDir, 'chrome-sandbox')),
    list: () => listProcesses('linux', env, procIo),
    pidAlive: (pid) => pidAliveLinux(pid),
    inspect: (pids, supervisor) => inspectLinux({ env, pids: [...new Set(pids)], supervisor }),
    // Through the handle of the app this script started: a pid that is no longer that child's is signalled by nobody.
    kill: (pid) => {
      const child = held.get(pid);
      if (child !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      return Promise.resolve();
    },
    endProcess: (pid, started) => endProgramTree(pid, 'linux', { started, child: held.get(pid) }),
    async makeLongClip(run) {
      await makeLongClip(path.join(run.toolsDir, 'ffmpeg', 'bin', 'ffmpeg'), path.join(run.workDir, LONG_CLIP_NAME));
    },
    async startStandin(run) {
      const made = standinProcess(run.node, run.webPort, { PATH: run.pathDir }, { script: STANDIN_SCRIPT_LINUX, stopSignal: 'SIGKILL' });
      setStandin(made);
      await made.ready;
      return { pid: made.pid, path: run.node };
    },
    standinSaid: () => getStandin()?.said() ?? '',
    roamingEntries: () => [],
    manifest: () => manifestOf(appDir),
    makeReadOnly() {
      restoreModes = makeTreeReadOnly(appDir);
      // Proof that it is read-only: a file cannot be made at the top of the folder or deep inside it.
      for (const where of [appDir, path.join(appDir, 'resources', 'aim', 'web'), path.join(appDir, 'resources', 'aim', 'node')]) {
        const probe = path.join(where, 'aim-smoke-write-probe.tmp');
        try {
          writeFileSync(probe, 'x');
        } catch {
          continue;
        }
        rmSync(probe, { force: true });
        throw new Error(`the copy is not read-only: a file could be made in ${where} after its write bits were taken away`);
      }
      return Promise.resolve();
    },
    restoreWritable() {
      restoreModes?.();
      restoreModes = undefined;
      return Promise.resolve();
    },
    leftovers: () => linuxProcessesUnder({ folder: smokeReal() }),
    cleanup() {
      for (const fd of outFds) closeSync(fd);
      outFds.clear();
      restoreModes?.();
      restoreModes = undefined;
      makeTreeWritable(SMOKE_DIR);
      rmSync(SMOKE_DIR, { recursive: true, force: true, maxRetries: LIMITS.rmRetries, retryDelay: LIMITS.rmRetryMs });
      return Promise.resolve();
    },
  };
}

export async function main(argv = process.argv.slice(2), platform = process.platform, uid = process.getuid?.()) {
  if (!appSupported(platform)) {
    console.log(NOT_BUILT_LINE(platform));
    return 0;
  }
  const given = appArgument(argv);
  const refusal = argumentRefusal({ platform, given, uid });
  if (refusal !== undefined) {
    console.log(refusal.line);
    return refusal.code;
  }
  if (hasRunAsNode(process.env)) console.log(RUN_AS_NODE_LINE);
  const world = await createWorld({ argv, appFolder: given.folder });
  return runApp(world);
}

/** What `main` refuses or skips before anything starts: `{ line, code }`, or undefined when the run goes on. */
export function argumentRefusal({ platform, given, uid, folderProblem = (folder) => appFolderProblem(folder, { smokeDir: SMOKE_DIR, logsDir: LOGS_DIR }) }) {
  if (platform === 'win32') return given.given ? { line: APP_REFUSED_LINE, code: 2 } : undefined;
  if (given.problem !== undefined) return { line: given.problem, code: 2 };
  if (!given.given) return { line: SKIPPED_LINE, code: 0 };
  const root = rootRefusal(uid);
  if (root !== undefined) return { line: root, code: 2 };
  // The folder is looked at before a world is made, so that nothing is built, ended or deleted for a folder that is not an app.
  const problem = folderProblem(given.folder);
  return problem === undefined ? undefined : { line: problem, code: 2 };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main();
}
