#!/usr/bin/env node
// The app smoke: the first time the desktop app runs for real, on this machine, every time the gate runs.
//
//   corepack pnpm preflight:app [--fetch] [--keep-logs]          (Windows)
//   node scripts/preflight-app.mjs --appimage=<file> --expect-sandbox=on|off [--first-start-only] [--keep-logs]          (Linux: scripts/appimage-build.mjs runs it in its containers)
//
// On Windows it builds the app and runs it from a copy. On Linux it builds nothing: it is given the built AppImage, copies it into the smoke's folder and starts it from there with the
// extract-and-run switch (the runtime extracts the app under the run's own temp folder, and the shell runs from there), twice over in its containers: once under a seccomp profile that
// lets Chromium's sandbox make its user namespace (`--expect-sandbox=on`: the whole smoke) and once under Docker's own (`--expect-sandbox=off`, `--first-start-only`: the launcher adds
// `--no-sandbox` itself). The steps below are Windows'; the Linux differences are in scripts/app-linux.mjs and the notes of `runApp`.
//
// It builds the unpacked app (`build:desktop --dir`; `--fetch`, when given, is handed on to that build and never added here: a build without it downloads
// nothing and says what to fetch once), copies it to a folder whose name has a space and a non-ASCII letter under dist/desktop-smoke (inside the checkout, so a
// leftover process is found by its program lying inside the workspace), and starts it with a throw-away profile (also there), the fake devices, the test hooks,
// an environment user for the browser path and a PATH that holds none of the tools. The shell is told `AIM_DESKTOP_SMOKE=<file>` and writes what it observed
// (apps/desktop/src/smoke.ts; the run's app alone is told the run's file, every other launch a file of its own); this script requires it, in the order below, and stops at the first red step with what it expected and what it saw:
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
//      and launched again at once: an AIM that is stopping in order acknowledges the launch (one AIM), so the launch's own output shows the lock-refused and acknowledged lines and it ends with exit 0 by itself; the old AIM
//      ends with exit 0 and leaves nothing, the app started after it loads signed in, and the interrupted job reads failed (interrupted); that app is killed in its turn and `AIM.exe --quit` right after answers 0 only once nothing of it runs.
//   4  a run from a copy of the app that nothing may write to (a deny entry on its folder): every page the browser visits is served, nothing under the folder
//      is written, and the folder is the same after every run.
//   5  an impostor that takes AIM's port after the shell's free check and answers the health route 200 (the hostile shape: it wants the window's proof): it gets no request with the header and no page (a request for the
//      proof may reach it, a nonce and no secret), it is NOT ended, and the window shows the failed page that names the port, whichever of the proof and the web's end comes first,
//      and the program that holds it.
//   6  a leftover AIM on the port BEFORE the start: a stand-in made from the app's own server Node, of this user, already holds the saved web port with no lock held; the
//      shell ends it before it steps around the port, says so in its output, keeps the saved port (desktop.json is not rewritten) and the window loads the app signed in.
//   7  a leftover AIM on the port at RACE time: the same stand-in takes the port after the shell's free check and before the web binds; the shell ends it, says so, starts
//      again once, and the window loads the app signed in.
//
// Every run ends with the app gone (`--quit`, or the kill of step 3) and nothing of it running under dist/desktop-smoke; the folder is removed at the start and
// at the end, and on a red run the logs of every run are copied to dist/desktop-smoke-logs first (their path is printed). Elsewhere one line says the app is not built there and the stage passes. The orchestration is `runApp`, which takes everything that touches the system as `deps`
// (scripts/preflight-app.test.mjs drives it with a fake world); `main` wires the real ones and runs only when this file is the entry point.
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import console from 'node:console';
import { chmodSync, closeSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { URL, pathToFileURL } from 'node:url';
import { RELAUNCH_WAIT_MS } from '../apps/desktop/src/relaunch.ts';
import { PREVIOUS_RUN_WAITING_LINE } from '../apps/desktop/src/previous-run.ts';
import { SHELL_LOG_NAME } from '../apps/desktop/src/shell-log.ts';
import { NAV_ACTIONS, SMOKE_VARIABLE, STATE_WAIT_MS } from '../apps/desktop/src/smoke.ts';
import { portTakenText } from '../apps/desktop/src/texts.ts';
import { EXTERNAL_OPEN_LIMIT } from '../apps/desktop/src/window.ts';
import {
  BROWSER_PAGES, QUIT_LOG, SYSTEM_PROGRAMS, accountDeny, ackedLaunchProblems, appProblems, budgetProblems, contextMenuProblems, impostorProblems, interruptedJobProblems, isHtmlPage, killedShellProblems, leftoverProblems, loadedAppProblems, logProblems, manifestProblems, navigationProblems, pathProblems,
  readFailure, lastLinesWords, launchWaitSteps, lockTakenMsOf, menuLine, movedPortOf, pageEventsLine, previousRunDecision, previousRunProblems, printedLines, processProblems, relaunchProblems, reportProblems, sessionCookieOf, settingsPushLine, splitSmokeOutput, startLeftoverProblems, stopLaunchHow, stopLaunchProblems, stopTookOf, visitProblems, waitedMsOf, windowProblems, workerLateNote,
} from './app-checks.mjs';
import { inspectLinux, inspectProcesses, linuxIo, linuxProcessesUnder, linuxTreeApart, linuxTreeLines, processesUnder, readRuntimeVariables } from './app-inspect.mjs';
import { LINUX_DROPPED, fakesProblems, lockSocketProblem, readMarkers, writeFakes } from './app-linux.mjs';
import { stepsOf } from './app-steps.mjs';
import { defenderLine, readDefender, reasonOf, sampleProcesses, sampleWords, startSampler } from './kill-sample.mjs';
import { removeWaiting } from './remove-waiting.mjs';
import { BIG_FILE_BYTES, BIG_FILE_NAME, ENCODE_LIMIT_MS, appRoles, bigCopyOf, commandLineOf, describeAll, freePorts, isFfmpeg, isLongEncode, listProcesses, LONG_CLIP_NAME, makeBigFile, makeLongClip, nodeRunProblems, RCLONE_CONF, survivors, withoutDeletedMark, workerVersionProblems } from './preflight-native.mjs';
import { execBounded } from './bounds.mjs';
import { runner } from './run.mjs';
import { NATIVE_TOOLS } from './smoke-options.mjs';
import { descendants, endTree, lockPidOf, systemTool } from './start.mjs';

const { fetch, AbortController, AbortSignal } = globalThis;

const ROOT = path.join(import.meta.dirname, '..');
/** The photo whose first bytes head the big file: the basic fixture card's, which the run makes before any card is plugged, so the worker reads the big file as a photo. */
const BIG_HEADER_FILE = path.join(ROOT, 'test', 'fixtures', 'cards', 'basic', 'DCIM', '100MSDCF', 'DSC00001.JPG');
/** Where the unpacked app is built (`build:desktop --dir`), and where the smoke works: inside the checkout, removed at the start and at the end. */
export const UNPACKED = path.join(ROOT, 'dist', 'desktop', 'win-unpacked');
export const SMOKE_DIR = path.join(ROOT, 'dist', 'desktop-smoke');
/** Where the logs of a red run are kept (the smoke's own folder is removed). */
export const LOGS_DIR = path.join(ROOT, 'dist', 'desktop-smoke-logs');
/** The copy of the app and the user of the throw-away profile: each has a space and a non-ASCII letter. */
export const APP_FOLDER = 'Jos\u00e9 M\u00fcller app';
export const USER_FOLDER = 'Jos\u00e9 M\u00fcller';

/**
 * Every bound of the run, in one place: a wait is a bound with its number, and no bare sleep proves anything. A bound is a limit, not an expectation: each one that waits for work that scales
 * with the machine leaves at least ten times the slowest time it took on the PC that timed it (two stamped runs); `quitEarlyExtraMs` guards a product limit and is added to what the same run measured. `killGoneMs` (Windows) and `goneMs` (both systems) are not that: they wait for what is left of an AIM that was killed,
 * has answered its quit or has already exited to leave the system (its exit seen, the listing empty). The Windows desktop agent takes many times longer over that than the PC that timed the other bounds, and the supervisor's own bound is judged from its
 * log, not by these waits, so each has at least three times the slowest time that agent took (see them below).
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
  /** `AIM.exe --quit` against the running app: the orderly stop, which waits for the file an import has in flight however long it takes; the smoke's files take seconds. */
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
   * looks for an acknowledgement) and then a whole start, which waits for the old run's stop (the file an import has in flight lands first, however long it takes; the smoke's takes seconds) when that is still going on.
   */
  afterKillStartMs: RELAUNCH_WAIT_MS + 150_000 + STATE_WAIT_MS,
  /**
   * The app started after `AIM.exe --quit` stopped an app that imports and the launch made at once was acknowledged: the old AIM has ended, but its lock may still be held for a moment, so the start may look for an acknowledgement for 3 s, say it waits, ask for the
   * lock again for up to RELAUNCH_WAIT_MS (90 s) from the refusal, and then make a whole start (as the start after a kill does).
   */
  afterQuitStartMs: RELAUNCH_WAIT_MS + 150_000 + STATE_WAIT_MS,
  /** The pause between two looks at the supervisor's log for the line that says the stop began: short, because the launch must reach the lock while the old AIM still holds it (the stop it asks for lasts only as long as the big file's copy still has to run, and that copy has been running since its `.part` appeared). */
  stopPollMs: 100,
  /** `AIM.exe --quit` right after the app was killed: it answers only once the old server is gone (its bound is 90 s). */
  quitAfterKillMs: 100_000,
  /**
   * The FIRST `AIM.exe --quit` of a run, with no AIM running: the first start of a program that was copied a moment before (a cold start; the program is read and scanned for the first time) and the install-folder listing.
   * It took 43401 ms and 43664 ms on the Jenkins Windows agent (a Windows 11 VM), against 2 to 6.7 s on the development PC; ten times the slowest, 43.7 s, is 437 s, kept at 440 s.
   */
  quitNothingMs: 440_000,
  /**
   * The launches of `--quit` with nothing running that come after the first (the hostile environment's, and the one asked once more after a red first): the program has been started before, so the start is expected to be warm.
   * Measured: on the development PC a whole bare `--quit` takes 2 to 6.7 s (ten times the slowest, 67 s, is kept at 70 s). On the agent only one later launch has been timed, the one asked once more: 316 ms, but it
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
   * The wait for what is left of the app to leave the listing after a quit: the tree after `--quit`, the processes of the AIM that was quit, nothing of the app after a bare `--quit`, and the processes still listed when the
   * quit right after a kill answered. A run that passes leaves the wait as soon as the listing is empty. On the development PC the wait after a bare `--quit` takes 0.9 s; on the Windows desktop agent it took up to 15.9 s
   * together with the read of the fuses that follows it (7.0 to 9.1 s in the builds before), so the ceiling is at least three times that.
   */
  goneMs: 60_000,
  /**
   * The end of the old AIM that the launch made at once met while it stopped: it ends when the 4 GiB file it is copying has landed and been hashed. The product has no time limit for that and the copy has never been measured on
   * the Windows agent (a stop there was cut at 33 s with the copy unfinished, so it is only known to take longer than that; an estimate from the development PC gives about a minute on a two-core VM with a scanner running).
   * A limit that a healthy copy can meet costs a platform build when it is wrong, and a large one costs nothing on a green run (the wait returns at the exit), so it is 10 minutes. The step's closing line prints how long the old AIM
   * took from the acknowledged launch to its end: the next limit should come from that measurement.
   */
  oldAimEndsMs: 10 * 60_000,
  /**
   * On Windows, the two waits that run from the kill of the shell: the killed AIM.exe's own exit and the old tree leaving the process listing. A run that passes leaves each at once when it sees what it waits for.
   * This is not the supervisor's bound: the supervisor's stop after a kill is judged from its own log (`killedShellProblems`: the parent gone, the worker took the stop request, no forced end, its own bound of 43 s
   * never ran out, `stopped, exit 0`), and took 10 to 17 s on the Windows desktop agent. What this ceiling measures is the time Windows takes to finish with the dead processes while a whole new AIM starts on the same
   * two cores: in fourteen builds that passed the killed AIM.exe's exit was seen 38.8 to 54.6 s after the kill and the whole tree was gone 45.9 to 61.7 s after it; two builds were stopped by a ceiling of 60 s with
   * the exit not seen after about a minute, each while the agent's host was under other load (other work in one build; in the other, the host was reading memory back from its swap). On the development PC it
   * is within 8 s. The step after it (the quit right after a kill) starts nothing beside the killed app, and in the same builds every process was gone within 14.5 to 26.0 s. The new start does not wait for this exit
   * either: its launch took the single-instance lock 4 to 20 s after it was refused, long before the exit was seen. What the dead process's last thread waits for is not known. The ceiling is four times the old one and
   * at least three times the slowest tree the agent took.
   */
  killGoneMs: 240_000,
  /**
   * The tree after the shell was killed outright, on Linux: every process of it, the AppImage runtime included, is gone within this. The supervisor stops its children with SIGTERM and ends when they have
   * (no kill delay is waited for, and the stop of a file in flight is the shell's only reason to take longer); the runtime ends with its child. A process left after it is a finding, never waited for longer.
   */
  killGoneLinuxMs: 30_000,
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

/** The profile's variables, the PATH of the system's own two folders. */
const windowsProfileVariables = (run, systemRoot) => {
  const drive = path.win32.parse(run.profile).root.replace(/\\$/, '');
  return { PATH: appPath(systemRoot), USERPROFILE: run.profile, HOMEDRIVE: drive, HOMEPATH: run.profile.slice(drive.length), LOCALAPPDATA: run.local, APPDATA: run.roaming, TEMP: run.temp, TMP: run.temp };
};

/**
 * Linux: the run's profile is the home, its `tmp` folder the temp folder (the worker's lock socket and the runtime's extraction go there), the runtime is told to extract and run
 * and to keep what it extracted, and the PATH starts with the folder of the fake programs and goes on with the container's own (the app finds its tools by their own folders, never by PATH).
 */
const linuxProfileVariables = (run, base) => ({
  PATH: base.PATH ? `${run.fakesDir}:${base.PATH}` : run.fakesDir,
  HOME: run.profile,
  TMPDIR: run.temp,
  APPIMAGE_EXTRACT_AND_RUN: '1',
  NO_CLEANUP: '1',
});

/**
 * The environment of the app under test: `base` without this checkout's AIM_ settings, APP_VERSION and ELECTRON_*, NODE_OPTIONS, NODE_ENV, HOSTNAME and PORT, with the
 * user's profile folders, TEMP and TMP pointed into the run's throw-away profile (so nothing of the real profile is read or written, and the profile's folder has a
 * space and a non-ASCII letter), a PATH that holds none of the tools, and the app's own settings: the fake devices, the test hooks, the user for the browser path,
 * the import folder and the shell's file. `run` is `{ profile, local, roaming, temp, shellFile, fakeDir, cardsDir, importDir, user, password }`.
 */
export function appEnv({ base, run, systemRoot, platform = 'win32' }) {
  const linux = platform === 'linux';
  const never = (name) => DROPPED.test(name) || PROFILE_VARIABLES.has(name.toUpperCase()) || name.toUpperCase() === 'PATH' || (linux && LINUX_DROPPED.test(name));
  const kept = Object.fromEntries(Object.entries(base).filter(([name]) => !never(name)));
  return {
    ...kept,
    ...(linux ? linuxProfileVariables(run, base) : windowsProfileVariables(run, systemRoot)),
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

/** The name of a launch's own shell file in its run's work folder: the number counts the launches of the whole smoke, so no two have one name. */
const launchFileName = (n) => `shell-launch-${n}.json`;
/** Whether a file of the run's work folder is the shell file of one of its launches (kept with the logs). */
const isLaunchFile = (name) => name.startsWith('shell-launch-') && name.endsWith('.json');

/**
 * The files of one run that a red build keeps, each with the name it is kept under (`<run>-<file name>`): the server's log, the shell's file, the app's output, the launches' files, and the shell's own log (`shell.log`
 * and its older part, in the folder of the server's log). A file that is not there is left out.
 */
export function keptLogFiles(run) {
  const launchFiles = existsSync(run.workDir) ? readdirSync(run.workDir).filter((name) => isLaunchFile(name)).map((name) => path.join(run.workDir, name)) : [];
  const logs = path.dirname(run.logFile);
  const files = [run.logFile, run.shellFile, run.outFile, run.relaunchShellFile, run.relaunchOutFile, run.quitOutFile, ...launchFiles, path.join(logs, SHELL_LOG_NAME), path.join(logs, `${SHELL_LOG_NAME}.old`)];
  return files.filter((file) => file !== undefined && existsSync(file)).map((file) => ({ from: file, name: `${run.name}-${path.basename(file)}` }));
}

/**
 * The environments of the programs the smoke starts for a run. `app(run)` is the run's app's: it alone is told the run's shell file, which the steps read. `launch(run)` is every other
 * program's (a second launch, each `--quit`, the hostile one, the `--quit` that asks for a stop): the same environment, with a shell file of its own in the run's work folder
 * (`{ env, reportFile }`). Every process of the shell writes its whole file from the moment it loads, a launch that is refused the lock included, so two live processes told one
 * file overwrite each other: a second launch's fresh file would hide the count the running app wrote of it.
 */
export function runEnvironments({ base, systemRoot, platform = 'win32' }) {
  const join = platform === 'linux' ? path.posix.join : path.join;
  const app = (run) => appEnv({ base, run, systemRoot, platform });
  let launches = 0;
  return {
    app,
    launch(run) {
      launches += 1;
      const reportFile = join(run.workDir, launchFileName(launches));
      return { env: { ...app(run), [SMOKE_VARIABLE]: reportFile }, reportFile };
    },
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

/** How a launch of the app ended, for a message: `exit 0`, `no exit` (and its process tree, when it has one) when it was cut after its bound, or what the system said when it could not be started. */
export function endOf(launch) {
  if (launch.startFailure !== undefined) return startFailureText(launch.startFailure);
  if (!launch.timedOut) return `exit ${launch.code}`;
  // A launch cut at its bound may carry what its process tree was doing then (Linux: `launchApp`'s `afterBound`), so a launch that never answered says where it was stuck.
  return launch.tree === undefined || launch.tree.length === 0 ? 'no exit' : `no exit; its process tree when the bound ended: ${launch.tree.join(' / ')}`;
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

/**
 * Names processes as `name(pid)`, with Chromium's type and service name when the shell's file `report` lists the pid (its `processes`, from `app.getAppMetrics()`): `aim(1594, Utility "Network Service")`.
 * @returns {(list: { pid: number, name: string }[]) => string} the names of a list, joined by commas
 */
const chromiumTyped = (report) => (list) =>
  list
    .map((p) => {
      const fact = report?.processes?.find((known) => known.pid === p.pid);
      if (fact === undefined) return `${p.name}(${p.pid})`;
      const service = fact.name ? ` ${json(fact.name)}` : '';
      return `${p.name}(${p.pid}, ${fact.type}${service})`;
    })
    .join(', ');

/**
 * Names the processes of `list` by the role `roles` (`appRoles`' answer) gives their pid, as `the supervisor (pid 1534)`: the three Node processes of the app have one name on Linux (`MainThread`) and say little by it.
 * A process with no role is named as every message names one, `name(pid)`.
 * @returns {(list: { pid: number, name: string }[]) => string} the names of a list, joined by commas
 */
const byRole = (roles) => (list) =>
  list
    .map((p) => {
      const role = roles.find((r) => r.pid === p.pid);
      return role === undefined ? describeAll([p]) : `${role.role} (pid ${role.pid})`;
    })
    .join(', ');

/**
 * The words of what the quit right after a kill sets apart (it may end within a bound after the answer): its kinds, as the failure names them, and its parts, as the success line does.
 * `servers` and `orphans` are the processes set apart, `named` names a list of server processes and `typed` a list of Chromium children.
 */
function setApartWords({ servers, orphans, named, typed }) {
  const children = orphans.length === 1 ? '1 Chromium child' : `${orphans.length} Chromium children`;
  return {
    kinds: [servers.length > 0 && "server's own Node processes", orphans.length > 0 && 'Chromium children of the killed shell'].filter(Boolean).join(' and the '),
    parts: [servers.length > 0 && `${servers.length} of its server's own Node processes, ${named(servers)}`, orphans.length > 0 && `${children} of the killed shell, ${typed(orphans)}`].filter(Boolean).join('; '),
  };
}

/**
 * What the config folder's lock file says, from `read()` (its text, or a throw): `{}` when there is no file (ENOENT: no lock), `{ pid }` for the holder it names, and `{ problem }` for a file that is there but cannot
 * be read or names no pid, which is no proof that the lock is free.
 */
export function lockReading(read) {
  let text;
  try {
    text = read();
  } catch (e) {
    return e?.code === 'ENOENT' ? {} : { problem: `could not be read (${e?.code ?? 'an error with no code'})` };
  }
  const pid = lockPidOf(text);
  return pid === undefined ? { problem: 'held no pid' } : { pid };
}

/** Whether this machine is one the app is built for (Windows and Linux): the one line the stage prints elsewhere is `NOT_BUILT_LINE`. */
export const appSupported = (platform) => platform === 'win32' || platform === 'linux';
export const NOT_BUILT_LINE = (platform) => `preflight:app: the desktop app is built for Windows and Linux only: nothing to do on ${platform}`;
/** What Linux says without an AppImage to run on: the smoke builds nothing there, and the build's containers run it. */
export const NO_APPIMAGE_LINE = 'preflight:app: on Linux the smoke runs on a built AppImage (node scripts/appimage-build.mjs builds one and runs this smoke on it in its containers): nothing to do without --appimage';
export const USAGE_LINE = 'preflight:app: usage: on Windows `corepack pnpm preflight:app [--fetch] [--keep-logs]`; on Linux `node scripts/preflight-app.mjs --appimage=<file> --expect-sandbox=on|off [--first-start-only] [--keep-logs]`';

const LINUX_ARGUMENTS = /^--(?:appimage|expect-sandbox)=/;
const LINUX_FLAGS = new Set(['--first-start-only', '--keep-logs']);

/**
 * What the command line asks for on `platform`, or the line to print and the exit code when it asks for nothing the run can do: `{ refusal: { line, code } }`. Windows reads `--fetch` and `--keep-logs`
 * and refuses the three that are Linux's. Linux without any argument says it needs an AppImage (exit 0: the stage passes where nothing was built); with `--appimage=<file>` it needs
 * `--expect-sandbox=on|off` too and knows no other argument. `cwd` is what a relative file name is read against.
 */
export function argumentsOf(argv, platform, cwd) {
  const keepLogs = argv.includes('--keep-logs');
  const usage = { refusal: { line: USAGE_LINE, code: 2 } };
  if (platform !== 'linux') {
    const linuxOnly = argv.some((word) => LINUX_ARGUMENTS.test(word) || word === '--first-start-only' || word === '--appimage' || word === '--expect-sandbox');
    return linuxOnly ? usage : { fetch: argv.includes('--fetch'), keepLogs };
  }
  if (argv.length === 0) return { refusal: { line: NO_APPIMAGE_LINE, code: 0 } };
  const valueOf = (name) => argv.find((word) => word.startsWith(`--${name}=`))?.slice(name.length + 3);
  const appImage = valueOf('appimage');
  const expectSandbox = valueOf('expect-sandbox');
  const known = argv.every((word) => LINUX_ARGUMENTS.test(word) || LINUX_FLAGS.has(word));
  if (!known || !appImage || (expectSandbox !== 'on' && expectSandbox !== 'off')) return usage;
  return { appImage: path.posix.resolve(cwd, appImage), expectSandbox, firstStartOnly: argv.includes('--first-start-only'), keepLogs };
}

/** The arguments of the build: the unpacked app only, and `--fetch` only when this stage was given it. */
export const buildArgs = (argv) => ['--dir', ...(argv.includes('--fetch') ? ['--fetch'] : [])];

/** The text of a step that failed, with its problems each on a line of its own. */
export function stepFailure(step, problems) {
  return `${step}:\n  - ${problems.join('\n  - ')}`;
}

// ── The run ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** How long the tree of a killed shell may take to end, per system. */
const KILL_GONE_MS = { win32: LIMITS.killGoneMs, linux: LIMITS.killGoneLinuxMs };

/**
 * The whole run; resolves with the exit code. `deps` (the real ones are in `createWorld`):
 *   platform, log(line), now() ms, sleep(ms), interrupted() -> true once the run was told to stop, ownPid,
 *   build() -> the build's output text, prepare() (the copy of the app and the folders), setup(name) -> run (the paths, ports and expectations of one run),
 *   start(run) -> { pid, result } (result is undefined until the process ended; { code, signal } or { startFailure } when it could not be started), report(run) -> the shell's file or undefined, removeReport(run), exists(file) -> whether a file is there (a launch's own shell file: the relaunch made while AIM stops is made once more only when the first one wrote none),
 *   list() -> processes, lockPid(run), lockHolder(run), pidAlive(pid), inspect(pids, supervisor), commandLine(pid), kill(pid),
 *   startQuit(run) -> { pid, result } (`AIM.exe --quit` started and not waited for: the running AIM is asked to stop in order, and the launch goes on asking until it is ended),
 *   launch(run, args, limitMs, extraEnv) -> { code, ms, output, smokeLines, timedOut, startFailure, reportFile } (startFailure, when the program could not be started: { code, message, syscall, afterMs }; reportFile, the
 *   shell file the launch was told, its own and never the run's, which only the run's app writes: `startQuit` and `launch` are told one each, `runEnvironments`), runSmoke(run) -> exit code,
 *   makeLongClip(run), plugLongCard(run), removeLongCard(run), plugBigCard(run) (a card of one file of BIG_FILE_BYTES, which the folder exporter's copy takes long over), removeBigCard(run, part) (the card, and the copy of its file that `part` was making), logSize(run), readLog(run, from), anonymousState(run), roamingEntries(run), fuses(run) -> [wire, options, expected], jobs(run), visit(run, paths), partFiles(run),
 *   placeImpostor(run) -> boolean, impostorRequests(), impostorListening(), ownName (the impostor's program: this script's Node), stopImpostor(),
 *   startStandin(run) -> { pid, path } (a stand-in made from the app's own server Node, waiting), holdStandin(run) -> boolean (it takes the web's port now), placeStandin(run) -> boolean
 *   (it takes the web's port after the shell's free check), readSettings(run) -> the text of desktop.json, appOutput(run) -> the app's own output,
 *   stopStandin(), makeReadOnly(), manifest(), restoreWritable(),
 *   leftovers() -> [{ pid, name, path }] of programs running under the smoke's folder, endProcess(pid), pathProblems(),
 *   sample(pids) -> the rows `parseSampleRows` reads (the kill run's reads of the killed AIM.exe and its tree; Windows only), sampleSleep(ms) (the pause between two of them: a clock of its own, so that the run's own waits are not moved by it), defender() -> { realTime, tamper } (Windows only),
 *   keepLogs(), showLog(run), cleanup().
 *
 * Linux (`platform` is 'linux'): there is no build and no read-only run. `mode` is `{ expectSandbox: 'on' | 'off', firstStartOnly }` and `arch` the machine's (`x64`, `arm64`). `start` and `launch` run the AppImage's runtime,
 * which extracts the app and starts the shell from the extracted folder: the shell is the runtime's child that runs the program `aim`, the app's folder is read from its `exe` link once it runs (`list()` gives every
 * process an `exe`, its program's real path), and what the run kills is the shell, never the runtime. `kill(pid)` is a SIGKILL, `inspect` reads /proc and the X server, `leftovers` finds the programs under the smoke's own folders,
 * `makeCards()` makes the fixture cards the smoke plugs (`{ code, text }`), `startStandin(run, main)` makes the stand-in from the main run's extracted Node, `manifest(run)` is the extracted folder's, and `markers()` the fake programs' markers (`[{ program, lines }]`).
 */
export async function runApp(deps) {
  const d = deps;
  /** What differs by system (scripts/app-steps.mjs): the words of the messages, which process is which, what is read and judged after the first start and at the end. */
  const os = stepsOf(d.platform);
  const { words } = os;
  const mode = d.mode ?? { expectSandbox: 'on', firstStartOnly: false };
  const killGoneMs = KILL_GONE_MS[d.platform] ?? KILL_GONE_MS.win32;
  /** What the first start read of the extracted folder (Linux): the end of the run reads it again. */
  const extracted = { before: undefined };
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
        demand(`${step}: the app's folder`, await os.learn(run, proc, listed, d.arch));
        last = (await d.report(run)) ?? last;
        // The shell writes its folders before it starts the server: if they are not the throw-away profile's, the run ends here, before anything is imported.
        if (last?.app !== undefined && !redirected) {
          redirected = true;
          check(os.knowsApp(run), `${step}: expected the shell (the runtime's child that runs the program aim) to be running when its file reports the app, observed no such process below the runtime (pid ${proc.pid})`);
          demand(`${step}: the folders Electron reports`, appProblems(last.app, run.expect));
        }
        return last !== undefined && until(last);
      }, Math.max(0, limitMs - (d.now() - began.at))); // the bound counts from the start, not from the call that waits for it
    } finally {
      await snapshot(proc).catch(() => undefined);
    }
    // A start that did not get to its stage says where the app thinks its folders are before it fails: the file may already hold them, and it is the one line a failure like this loses.
    if ((proc.result !== undefined || !reached) && last?.app !== undefined) d.log(foldersLine(last));
    // A page that stalls never lets the file reach its stage: the window's loads and their times are the line that says where it stood. A start that reaches its stage says them where it is judged.
    if ((proc.result !== undefined || !reached) && last !== undefined) d.log(`preflight:app: ${step}: ${pageEventsLine(last)}`);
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

  /** The live processes of the app: the tree below `proc`, the supervisor, the lock's worker and the web. */
  async function inspectApp(run, proc) {
    const lock = await pollValue(() => d.lockPid(run), (pid) => pid !== undefined && d.pidAlive(pid), LIMITS.lockMs);
    const lockSaid = lock === undefined ? 'no lock' : `pid ${lock}, which is not running`;
    check(lock !== undefined && d.pidAlive(lock), `${run.name}: expected the lock to name a live worker, observed ${lockSaid}`);
    const tree = await snapshot(proc);
    const supervisor = os.supervisorOf(run, proc, tree);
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
    check(under.some((p) => p.pid === proc.pid), `${step}: expected the list of programs under ${SMOKE_DIR} to hold the running ${words.proc} (pid ${proc.pid}), observed ${json(programLines(under))}: the list cannot be trusted`);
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
    // What each process runs: its command line.
    // Windows reads what a process runs from its command line, Linux from the real path of its program (no process can rename that).
    const seen = os.nodeSeen(app.tree, inspection);
    const runtime = os.runtime(proc, run);
    const runtimeSaid = runtime === undefined ? '' : ` (and the AppImage runtime, which is the file ${run.exe})`;
    const problems = [
      ...windowsOf(),
      ...processProblems({ tree: app.tree, inspection, appDir: run.appDir, roles: { supervisorPid: app.supervisorPid, webPid: app.webPid }, platform: d.platform, runtime }),
      ...nodeRunProblems({ tree: app.tree, supervisorPid: app.supervisorPid, lockPid: app.lockPid, seen, node: run.node, platform: d.platform }),
    ];
    demand(step, problems);
    d.log(`preflight:app: ${step}: ${app.tree.length} processes, all programs of ${run.appDir}${runtimeSaid}; the supervisor, the worker and the web run its own Node; the secret is in the environment of the supervisor (${app.supervisorPid}) and the web (${app.webPid}) only`);
    return { ...app, inspection };
  }

  /** `AIM.exe --quit` against the running app, then the tree gone, the app's exit 0 and the orderly stop in the log. */
  async function quitAndVerify(run, proc, step, expectedLog = QUIT_LOG, limitMs = LIMITS.quitMs) {
    const tree = await snapshot(proc);
    const quit = await d.launch(run, ['--quit'], limitMs);
    check(exitedZero(quit), `${step}: ${words.shell} --quit: expected exit 0 within ${seconds(limitMs)}, observed ${endOf(quit)}${printedOf(quit)}`);
    const left = await goneWithin(tree, LIMITS.goneMs);
    check(left.length === 0, `${step}: expected nothing of the app's ${tree.length} processes to run ${seconds(LIMITS.goneMs)} after the quit, observed ${describeAll(left)}`);
    const result = await endedWithin(proc, LIMITS.goneMs);
    open.delete(proc);
    check(result?.code === 0, `${step}: expected the app to exit 0, observed ${resultOf(result)}`);
    demand(step, logProblems(await d.readLog(run, run.logFrom), expectedLog, 'the supervisor\'s log of this start'));
    await os.afterQuit({ d, step, demand });
    d.log(`preflight:app: ${step}: --quit exited 0 after ${quit.ms} ms; the app and its ${tree.length - 1} other processes are gone; the log shows the orderly stop`);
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
    const servers = (await listed()).filter((p) => os.isServerNode(p, run.node) && descendants(after.tree, proc.pid).some((q) => q.pid === p.pid));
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
   * stopping the encode and may hold the config folder: a start that finds the folder held waits for it, says so in its output, and loads the app signed in. Whether it had anything to wait for is decided from
   * whether AIM's log holds the restart's worker's refusal of the lock (`previousRunDecision`: the line that makes the shell wait), and never from a process listing, which is information only (the old
   * worker had ended, the shell rightly found the folder free and said nothing, and the check demanded a wait because the old servers, which die slowly on the agent, were still listed). The restart may serve another web
   * port than the first start's, because the old web, still dying, holds it and the shell steps around it by design: that is accepted only when the stored desktop.json records the pair (`movedPortOf`), and the
   * returned run (the restart) then carries the new origin and ports, so every later step (the job list, the relaunch during a quit, the quit after it) reads the address the app really serves. Returns that start.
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
    const target = killTargetOf(proc, tree);
    d.log(`preflight:app: kill run: ffmpeg(${found.pid}) is encoding the long clip; ending ${words.shell} (pid ${target}) outright`);
    const killFrom = run.logFrom;
    const killedAt = d.now();
    await d.kill(target);
    open.delete(proc);
    // The old tree is watched while the app starts again: when it was seen gone is what says whether the new start could have found it stopping.
    const oldGone = goneWithin(tree, killGoneMs).then((left) => ({ left, at: d.now() }));
    oldGone.catch(() => undefined);
    // The app starts again AT ONCE, without waiting for the killed AIM.exe's exit: while that process holds the profile's single-instance lock the launch is refused it, says it waits, and takes it again
    // (the shell's relaunch wait; on the Windows desktop agent that was 4 to 20 s after the refusal, long before the exit was seen); when the lock is free already it starts as a first start. This start sees no card: the long card is still plugged in the folder the old run held, and an app that found it
    // would import it again, which is not what is being proved.
    const restart = { ...run, fakeDir: run.noDevicesDir };
    const began = await beginStart(restart, 'start right after the kill');
    const startedAfter = began.at - killedAt;
    // The listings of the old servers (one beside the start, one when the launch's lock-taken line is seen) are information only: whether the restart had a previous run to wait for is decided from AIM's log (see
    // previousRunDecision), because on the Windows agent dead processes stay listed for a minute and a listing then says "alive" of a run that had ended.
    const serversListedBesideStart = async () => survivors(serversOf(tree), await listed()).length > 0;
    const aliveBesideStart = serversListedBesideStart();
    aliveBesideStart.catch(() => undefined);
    // For a launch that waited for the lock it is one listing, taken when its lock-taken line is first seen. The wait for the exit asks for it at every round too: the exit can be seen a minute after the lock was taken.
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
    const treeLeft = os.treeLeft({ left: gone.left, tree, killGoneMs });
    check(treeLeft === undefined, treeLeft);
    // What the supervisor said after the shell was killed, from this start only (the new start's lines follow it in the same file). On Windows a shell that is killed takes its non-detached children with it (libuv's job), so
    // the supervisor may be ended before it can stop in order: that is a defect of the shell's spawn, and it must show here (the rest of the run does not depend on it).
    // Both reads of the log are made now, the longer one first: the restart's part is then a part of it, and a line in the longer one only was written before the restart began.
    const earlierLog = await readLogOf(run, killFrom);
    const restartLog = await readLogOf(restart, restart.logFrom ?? 0);
    const said = killedShellProblems(earlierLog ?? '', d.platform);
    later('kill run: the stop in the log', said);
    const output = (await d.appOutput(run)).slice(began.outputFrom ?? 0);
    demand('start right after the kill: the lock wait', relaunchProblems(output, { what: 'its own output', waits: false }));
    const waitedForLock = launchWaitSteps(splitSmokeOutput(output).smokeLines).includes('refused');
    if (waitedForLock && !taken.listed) taken.alive = await serversListedWhenTaken(tree);
    const aliveWhenLooked = waitedForLock ? taken.alive : await aliveBesideStart;
    // The decision: the shell waits for the previous run only when its worker was refused the config folder's lock as "already running", and the worker's refusal line is in the supervisor's log (its error output is the log
    // file), so the wait is demanded exactly when the restart's part of the log holds it. A case seen: the old worker had ended, the restart's worker found the folder free (no refusal), the shell rightly said nothing, while the old
    // servers were still listed (they stay listed for a minute on the agent); the listing, and the order of the old worker's end line against the restart's banner, are information.
    const decision = previousRunDecision(restartLog, earlierLog);
    const listings = { true: 'listed the old servers when the restart looked', false: 'did not list the old servers when the restart looked' };
    const listing = listings[String(aliveWhenLooked)] ?? 'could not be read when the restart looked';
    d.log(`preflight:app: kill run: the wait for the previous run is ${decision.demanded === true ? 'demanded' : 'not demanded'}: ${decision.how}; the process listing (information only, not what decides) ${listing}; the old tree was seen gone ${gone.at - killedAt} ms after the kill`);
    // The shell said it waited but the log holds no refusal of the worker: the marker did not land (the line is not what the log says, or the worker's error output did not reach it). Information, not a problem.
    if (decision.demanded === false && output.includes(PREVIOUS_RUN_WAITING_LINE)) d.log("preflight:app: kill run: the shell said it waited for the previous run, but AIM's log holds no refusal line of the restart's worker: the marker did not land (information only, not a problem)");
    demand('start right after the kill: the wait for the previous run', previousRunProblems(output, { killToStartMs: startedAfter, killToGoneMs: gone.at - killedAt, waitDemanded: decision.demanded === true }));
    // The shell steps around a web port that is still held (the old web, dying) and saves the pair it took in desktop.json: another port than the first start's is accepted only when the stored desktop.json records it,
    // and the restart's `run` then carries it (origin, ports, expectations), so that nothing after this reads the first start's address (the visits, the job list, the relaunch during a quit and the quit that follows).
    const savedWeb = run.webPort;
    const servedWeb = servedPortOf(next.report);
    const moved = movedPortOf({ savedPort: savedWeb, servedPort: servedWeb, settingsText: await readSettingsOf(restart) });
    if (moved.moved) {
      const words = moved.recorded ? `desktop.json now records the new pair (web ${moved.pair.webPort}, worker ${moved.pair.workerPort}), so the run goes on with that address` : 'desktop.json does not record it (a problem)';
      d.log(`preflight:app: kill run: the restart's web is served on port ${servedWeb}, not on the first start's port ${savedWeb} (information only: a port still held by a dying old server is stepped around); ${words}`);
    }
    demand('start right after the kill: the web port', moved.problems);
    if (moved.recorded) Object.assign(restart, { webPort: moved.pair.webPort, workerPort: moved.pair.workerPort, origin: `http://127.0.0.1:${moved.pair.webPort}`, expect: { ...restart.expect, origin: `http://127.0.0.1:${moved.pair.webPort}` } });
    demand("start right after the kill: the shell's file", loadedAppProblems(next.report, restart.expect));
    const lockSaid = waitedForLock ? `its launch was refused the single-instance lock, said it waited, and took the lock ${lockTakenMsOf(splitSmokeOutput(output).smokeLines)} ms later` : 'its launch found the single-instance lock free at once';
    d.log(`preflight:app: kill run: the shell was killed with an encode running: all ${tree.length} processes gone after ${took} s${said.length === 0 ? ', and the log says the parent was gone and the stop was orderly' : '; the log does NOT show the orderly stop (see the failures below)'}; the app started ${startedAfter} ms after the kill, ${lockSaid}, ${waitedSaid(output)}, and loaded ${next.report.page.url} signed in`);
    await d.removeLongCard(run);
    return { ...next, run: restart };
  }

  /** A part of the supervisor's log from byte `from`; undefined when it cannot be read (the decision then says so and does not demand the wait). */
  async function readLogOf(run, from) {
    try {
      return await d.readLog(run, from);
    } catch {
      return undefined;
    }
  }

  /** The text of the stored desktop.json of `run` (what the shell remembered), '' when it cannot be read. */
  async function readSettingsOf(run) {
    try {
      return String(await d.readSettings(run));
    } catch {
      return '';
    }
  }

  /** The port the web of a start was loaded from (its shell file's page), undefined when the file does not say. */
  function servedPortOf(report) {
    try {
      return new URL(report?.page?.url ?? '').port || undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The wait for the killed shell's own exit (AIM.exe), the smoke's `proc.result`, and not for its place in the process listing; the restart does not wait for it (it is already running, and waits for the lock itself). The profile's
   * single-instance lock is a file that process holds open (a launch that meets the lock held was, before the shell waited for it, ended with exit 0 like a second launch). Measured on the development PC, a fast one: a killed process that another process still holds a handle to is not listed, and a file a killed
   * process held open with no sharing was free the moment its exit was seen, five rounds of five; the agent is not measured. On the Windows agent the killed AIM.exe stayed listed for 44.6 s in one build (the whole tree
   * took 45.5 s) and for more than 60 s in another, which failed on it (there the supervisor's log shows its stop in about 8.5 s). What is known is what `LIMITS.killGoneMs` says: the exit was seen 38.8 to 54.6 s after
   * the kill in the builds that passed, while a whole new AIM started on the same two cores, and the new start's launch took the lock long before it. What the dead process's last thread waits for is not known, so the
   * listing is read once, at the exit, and printed as information. The rest of the killed tree (the supervisor, the worker, the web, ffmpeg) is not waited for here: the new start waiting for it is what this run proves.
   */
  async function waitForKilledShell(proc, tree, killedAt, look) {
    // The shell is the root of the tree seen before the kill (the check on the ffmpeg of that tree has found it there); listed by pid AND start time, since a pid can be reused.
    const main = tree.find((p) => p.pid === proc.pid);
    // The samples run beside the wait for the exit and are never waited for: what they showed is read the moment the exit is seen (or the bound has run out).
    const sampler = samplerOf(main, tree, killedAt);
    try {
      const exit = await endedWithin(proc, killGoneMs, look);
      // The time is taken before the listing, which is a call of its own that takes a second or two on Windows.
      const exitedAfter = d.now() - killedAt;
      const listing = await listingOf(main);
      // What the listing shows was seen by the time it answered (not when it was asked for, a second or two earlier): that is the time its members are given.
      const listedAt = d.now() - killedAt;
      const cause = words.cause;
      const sampled = sampler === undefined ? undefined : sampleWords(proc.pid, LIMITS.sampleEveryMs, sampler.finish({ exited: exit !== undefined, listing: listing.rows, listedAt }));
      const sampledAfter = sampled === undefined ? '' : `; ${sampled}`;
      check(exit !== undefined, `kill run: expected the killed ${words.proc} (pid ${proc.pid}) to exit within ${seconds(killGoneMs)} after the kill, observed no exit, and ${listing.said('it is still listed at that moment', 'it is not listed at that moment')}${cause}${sampledAfter}`);
      d.log(`preflight:app: kill run: the killed ${words.proc} (pid ${proc.pid}) exited ${exitedAfter} ms after the kill; ${listing.said('it is still listed (the listing is not what the restart waits for)', 'it is no longer listed', true)}`);
      if (sampled !== undefined) d.log(`preflight:app: kill run: ${sampled}`);
    } finally {
      // A wait that was cut short (the run was interrupted) leaves no read going on.
      sampler?.stop();
    }
  }

  /** One listing: whether any server of `tree` is still listed now; undefined when the listing cannot be read (information only: it does not decide whether the wait for the previous run is demanded). */
  async function serversListedWhenTaken(tree) {
    try {
      return survivors(serversOf(tree), await listed()).length > 0;
    } catch {
      return undefined;
    }
  }

  const { serversOf } = os;

  /** The process the kill run ends: the shell itself on Windows; on Linux the shell too, never the runtime above it (the runtime must see its child killed and end by itself). */
  function killTargetOf(proc, tree) {
    const target = os.killTarget(proc, tree);
    check(target !== undefined, `kill run: expected the shell (the runtime's child that runs the program aim) among the processes below ${words.proc} (pid ${proc.pid}), observed ${describeAll(tree)}`);
    return target;
  }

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
      const box = 'the waiting box is a window of class #32770 and should be gone';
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
   * The launch made at once while AIM stops. One that was cut at its bound and wrote no shell file never reached AIM's own code (on Linux the AppImage's runtime reads the whole file and walks its extraction folder before it
   * starts anything, and a busy disk can hold it for longer than the bound), so it is made ONCE more with the same bound, but only while the AIM that was stopping still runs: an AIM that has ended no longer holds the lock, and a
   * launch made then would start a second AIM. Returns the launch to be judged as `second`, and `again`, the words a failure adds: what the first try ended with when it was made once more, or why it was not.
   * `stopLaunch` is what the system's step read before the card was plugged (`os.whileStopping.read`): on Linux both tries start the app the runtime unpacked, on Windows the run's program.
   */
  async function launchedWhileStopping(run, proc, step, stopLaunch) {
    const named = os.whileStopping.named(stopLaunch);
    const launchOnce = () => os.whileStopping.launch({ d, run, unpacked: stopLaunch, limitMs: LIMITS.secondLaunchMs });
    const first = await launchOnce();
    if (!first.timedOut) return { second: first, again: '' };
    // A launch that does not say which shell file it was told cannot be shown to have written none: it is not made again.
    if (first.reportFile === undefined) return { second: first, again: '; not made again: the launch did not say which shell file it was told, so it cannot be known that no code of AIM ran' };
    if (d.exists(first.reportFile)) return { second: first, again: `; not made again: its shell file ${path.basename(first.reportFile)} is there, so AIM's own code ran` };
    if (proc.result !== undefined) return { second: first, again: '; not made again: the AIM that was stopping had already ended, so another launch would start a second AIM' };
    d.log(`preflight:app: ${step}: the first launch made while AIM stops${named} never reached AIM and is made once more: ${endOf(first)}; the AIM that was stopping still ran`);
    const second = await launchOnce();
    return { second, again: `; the launch before it, made once more because it wrote no shell file while the AIM that was stopping still ran, ended with ${endOf(first)}` };
  }

  /**
   * AIM quit while an import runs, and launched again AT ONCE: an AIM that is stopping in order acknowledges the launch (one AIM), so the launch is refused the lock, is acknowledged and ends with exit 0 by itself: its own
   * output shows the lock-refused and acknowledged lines, and it starts no AIM. The old AIM then ends with exit 0 and leaves nothing, and an app started after it (the relaunch's own files, `relaunchShellFile` and
   * `relaunchOutFile`, and no card) loads signed in, and the job the stop interrupted reads failed (interrupted). Returns that app, to be killed in its turn by the next step.
   *
   * The launch reaches its lock request a few seconds after the stop began (the `--quit` launch is ended first, then the new one starts), so the old AIM's stop must last longer than that (a launch that met an AIM that had ended would start a second AIM and is red here), and it does so only through
   * the product's own behaviour: a stop ends a job at the next FILE boundary. An encode and an rclone copy are cut at once (the stop of an encode took 3 s on both agents), but the folder exporter's copy of the file in hand
   * is not (no signal reaches `hashingCopy`), and a stop asked for during it waits for it, with no time limit (the file in flight lands; the quit question's own text says so). So the card is one file of `BIG_FILE_BYTES`, and the quit is made only once its
   * `.part` is in the import folder. The folder exporter is the first of the settings' exporters (the smoke's own order 0), so the copy in flight is the first one and an rclone copy has not begun.
   */
  async function relaunchedDuringQuit(run, proc) {
    const step = 'relaunch during a quit';
    const known = new Set((await jobsOf(run, step)).map((job) => job.id));
    // What takes seconds is done BEFORE the card is plugged: once its `.part` is seen the copy is running, and the quit must start at once, with nothing read between.
    // The price: the tree is the app as it is now, so a program the job itself starts later (the exiftool pool is made on first use, for one) is not in it and the check that nothing of it is left is narrower
    // for that. The end of the run still demands that no program of the smoke folder runs, and the clean-up ends a stray; a second listing in the window is not worth the seconds it costs.
    const tree = await snapshot(proc);
    // Linux: the launch made while AIM stops runs the app the runtime unpacked, with the runtime's variables the running shell has; they are read here, beside the listing, and a start that cannot make that launch fails before the card is plugged.
    const stopLaunch = await os.whileStopping.read({ d, run, proc, tree, step, check, demand });
    const logFrom = await d.logSize(run);
    await d.plugBigCard(run);
    const { part, failed } = await copyInFlight(run, known, step);
    check(failed === undefined, `${step}: expected a copy in flight (a .part file in the import folder), observed the job ${failed?.id} of the big card ended ${failed?.status} before any copy began: ${json(failed?.message ?? null)}`);
    // (the job list is read only for the sentence of a failure: a check's message is built before it is judged)
    if (part === undefined) check(false, `${step}: expected a copy in flight (a .part file in the import folder) within ${seconds(LIMITS.copyBeginsMs)} of plugging the big card, observed none; the jobs: ${json(jobLines(await jobsOf(run, step)))}`);
    const stopSeenAt = await quitBegun(run, step, logFrom);
    // The launch made at once meets an AIM that is stopping in order and finishing a file: it is refused the lock and acknowledged (one AIM), at its first ask or, when the first report of the file came after it, at a later one,
    // and ends with exit 0 by itself. It starts no AIM. A launch that waited and was never acknowledged met an AIM that finished no file (the copy had already landed).
    const launchedAt = d.now();
    const { second, again } = await launchedWhileStopping(run, proc, step, stopLaunch);
    const acked = stopLaunchProblems(second, 'its own output');
    const said = acked.length === 0 ? '' : `; ${acked.join('; ')}`;
    check(exitedZero(second), `${step}: expected the launch made while AIM stops${os.whileStopping.named(stopLaunch)} to exit 0 within ${seconds(LIMITS.secondLaunchMs)}, observed ${endOf(second)}${said}${again}`);
    demand(`${step}: the launch`, acked);
    // Nothing reads the old app's web from here until the app started after it has loaded: the stop ends that web within milliseconds (the job list is read at the end, from that app's, which serves the same folder).
    const ackedAt = d.now();
    const result = await endedWithin(proc, LIMITS.oldAimEndsMs);
    const oldAimMs = d.now() - ackedAt;
    open.delete(proc);
    check(result?.code === 0, `${step}: expected the AIM that was quit to exit 0 within ${seconds(LIMITS.oldAimEndsMs)} of the acknowledged launch (the copy of the big file lands first, however long it takes), observed ${resultOf(result)}`);
    const left = await goneWithin(tree, LIMITS.goneMs);
    check(left.length === 0, `${step}: expected nothing of the quit app's ${tree.length} processes to run ${seconds(LIMITS.goneMs)} after the AIM that was quit exited, observed ${describeAll(left)}`);
    // The 4 GiB card and the finished copy of it (the one the stop waited for) are not needed any more, nothing of the old app runs: both go before the rest of the run, so the 8 GiB is free again while the run goes on.
    await d.removeBigCard(run, part);
    // The old AIM is gone: an app started now finds the lock free (it may still meet it held for a moment, and then waits as a start after a kill does) and the rest of the run goes on with it.
    const relaunch = { ...run, shellFile: run.relaunchShellFile, outFile: run.relaunchOutFile, fakeDir: run.afterQuitDevicesDir };
    const began = await beginStart(relaunch, step);
    const next = await finishStart(relaunch, step, began, checkedOrFailed, LIMITS.afterQuitStartMs, relaunchWords('its own output', false));
    const output = await outputSince(relaunch, began.outputFrom ?? 0);
    demand(`${step}: the start after the old AIM`, relaunchProblems(output, { what: 'its own output', waits: false, free: await stopTookWords(run, logFrom) }));
    demand(`${step}: the shell's file`, loadedAppProblems(next.report, run.expect));
    demand(step, logProblems(await d.readLog(run, logFrom), QUIT_LOG, "the supervisor's log of the quit"));
    const jobs = await jobsOf(relaunch, step);
    const ended = jobs.find((job) => job.volume_id === 'fake-big' && !known.has(job.id));
    if (ended === undefined) check(false, `${step}: expected a job of the big card besides the ${known.size} that ended, observed ${json(jobLines(jobs))}`);
    demand(`${step}: the job the stop interrupted`, interruptedJobProblems(ended, ended.id, jobLines(jobs), 'big'));
    await saysWindows(relaunch, next.proc, step);
    d.log(`preflight:app: ${step}: ${words.shell} --quit asked the running AIM to stop while the job ${ended.id} of the big card was copying a file of ${BIG_FILE_BYTES / 2 ** 20} MiB; the supervisor's log showed the stop began, and the launch made at once${os.whileStopping.named(stopLaunch)}, ${launchedAt - stopSeenAt} ms later, was refused the single-instance lock and acknowledged by the stopping AIM ${stopLaunchHow(second)}, and ended with exit 0 after ${second.ms} ms; the old AIM ended with exit 0 ${oldAimMs} ms after the acknowledged launch, and the app started after it loaded ${next.report.page.url} signed in; the job ${ended.id} ended ${ended.status} (${ended.message}); ${await stopTookWords(run, logFrom)}`);
    return { run: relaunch, proc: next.proc };
  }

  /**
   * The app of the start right after the kill takes the long card again (it is plugged in the folder that app watches), and is killed in its turn while it encodes; `--quit` is launched at once. The single-instance
   * lock is free once the system has ended the shell (for a few seconds after a kill it may still be refused, and the quit then asks for it again every half second within its 90 s), but the old server still holds
   * the config folder's lock, and its files. Windows: `AIM.exe --quit` waits for every program of the install folder, so a listing taken the moment it answers finds no process of the killed tree. Linux: `--quit` answers
   * once the config folder's lock is free, and nothing waits for the supervisor after a kill: the worker releases that lock a moment before it ends (it has ended its daemon and ExifTool's Perl before; a job's ffmpeg is only cancelled when the stop is forced, so one still listed at the answer is red at once, by design), and the supervisor ends after the worker. So
   * on both systems the lock must be free at the answer, and on Linux the server's own Node processes, like the killed shell's Chromium children, are given a moment after it. Its time is in the log with how long the quit took.
   */
  async function quitRightAfterKill(run, proc) {
    // The old server must have something to stop for a few seconds, or it would be gone before the quit began and the check would prove nothing: the long card is plugged in the folder this app watches.
    await d.plugLongCard(run);
    const found = await longEncodeOf(proc);
    check(found !== undefined, `quit right after a kill: expected an ffmpeg to be encoding the long clip within ${seconds(LIMITS.encodeMs)} of plugging its card in the restarted app, observed none`);
    const tree = await snapshot(proc);
    // The roles are read before the kill, while the lock names the worker and the supervisor is the shell's child: afterwards a listing shows three Node processes of one name.
    const supervisor = os.supervisorOf(run, proc, tree);
    const roles = appRoles({ tree, supervisorPid: supervisor?.pid, lockPid: await d.lockPid(run) });
    const named = byRole(roles);
    const killedAt = d.now();
    const shellPid = killTargetOf(proc, tree);
    await d.kill(shellPid);
    open.delete(proc);
    const quitting = d.launch(run, ['--quit'], LIMITS.quitAfterKillMs);
    // A listing taken while the quit runs: part of the killed tree must still be alive then, or the quit had nothing to wait for and the check below would prove nothing.
    const aliveWhileQuitting = survivors(tree, await listed());
    const quit = await quitting;
    check(aliveWhileQuitting.length > 0, `quit right after a kill: expected part of the killed app's ${tree.length} processes to be still running when --quit had begun (the check proves a wait only then), observed none: the old run ended before the quit could meet it`);
    check(exitedZero(quit), `quit right after a kill: ${words.shell} --quit: expected exit 0 within ${seconds(LIMITS.quitAfterKillMs)}, observed ${endOf(quit)}${printedOf(quit)}`);
    const answeredAt = d.now();
    // The config folder's lock is what the quit waits for on both systems: its holder must have ended (or it was never there) when the quit answers.
    // `lockHolder` tells a missing lock file (free) from one that cannot be read or names no pid (not free): the shell's own reader counts those as held.
    const holding = await d.lockHolder(run);
    check(holding.problem === undefined, `quit right after a kill: expected the config folder's lock to be free when --quit answered 0, observed aim.lock ${holding.problem}`);
    const holder = holding.pid;
    const holds = roles.find((r) => r.pid === holder);
    const heldBy = holds === undefined ? `pid ${holder}` : `${holds.role} (pid ${holder})`;
    check(holder === undefined || !d.pidAlive(holder), `quit right after a kill: expected the config folder's lock to be free when --quit answered 0, observed it held by ${heldBy}, which is still running`);
    const left = survivors(tree, await listed());
    // Linux: the killed shell's own Chromium children end by themselves once they find it gone, which can come after the server's stop that --quit waits for; the server's own Node processes end a moment after the
    // worker released the lock, which is what --quit waits for; they are all given LIMITS.goneMs after the answer, together. Everything else of the server may not outlive the answer: the worker ends its daemon and ExifTool's Perl before it releases the lock, and a job's ffmpeg is only cancelled when the stop is forced, so one still listed then is red at once.
    // Windows ends the children with the killed program and waits for the server: none is set apart there.
    const orphans = os.chromiumOrphans({ left, tree, shellPid });
    const servers = os.serverNodes({ left, node: run.node });
    const apart = new Set([...orphans, ...servers].map((p) => p.pid));
    const rest = left.filter((p) => !apart.has(p.pid));
    check(rest.length === 0, `quit right after a kill: expected nothing of the killed app's ${tree.length} processes to run when --quit answered 0 (its server still held the config folder${words.leftOut}), observed ${named(rest)}`);
    const answered = `${words.shell} --quit answered 0 ${answeredAt - killedAt} ms later (it ran for ${quit.ms} ms), ${aliveWhileQuitting.length} of the killed app's ${tree.length} processes were still running while it waited`;
    if (apart.size === 0) {
      d.log(`preflight:app: quit right after a kill: the app was killed, ${answered}, and none was left when it answered`);
      return;
    }
    const typed = chromiumTyped(orphans.length === 0 ? undefined : await d.report(run));
    const apartWords = setApartWords({ servers, orphans, named, typed });
    const still = await goneWithin([...servers, ...orphans], LIMITS.goneMs);
    const nameOf = (list) => list.map((p) => (orphans.includes(p) ? typed([p]) : named([p]))).join(', ');
    check(still.length === 0, `quit right after a kill: expected the ${apartWords.kinds} still listed when --quit answered 0 (${nameOf([...servers, ...orphans])}) to end within ${seconds(LIMITS.goneMs)} of the answer, observed ${nameOf(still)} still running`);
    d.log(`preflight:app: quit right after a kill: the app was killed, ${answered}, and nothing else of it was left when it answered; still listed then: ${apartWords.parts}; all ended within ${d.now() - answeredAt} ms of the answer`);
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
    d.log(`preflight:app: ${step}: Chromium's own log said ${lines.length} line(s), which are not the app's output and are not read as it: ${json(lines)}`);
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

  async function requireFirstRun() {
    const run = runOf(MAIN);
    demand('the PATH given to the app', d.pathProblems());
    d.log(`preflight:app: the first launch began ${d.now() - copiedAt.at} ms after the copy ended`);
    const nothing = await d.launch(run, ['--quit'], LIMITS.quitNothingMs);
    await requireQuitAtOnce(run, nothing, undefined, '--quit with no AIM running: expected exit 0 at once with no output');
    // Smoke mode says it is on, once, naming the launch's own file (the one file it writes is how a left-over variable shows; the run's shell file is the app's alone).
    const named = nothing.smokeLines.length === 1 && nothing.smokeLines[0].includes(nothing.reportFile);
    check(named, `smoke mode's line from --quit with no AIM running: expected exactly one, naming ${nothing.reportFile}, observed ${json(nothing.smokeLines)}`);
    d.log(`preflight:app: --quit with no AIM running: exit 0 after ${nothing.ms} ms, no output but smoke mode's own line`);
    await nothingRunsAfter('--quit with no AIM running');
    saysEngine('--quit with no AIM running', nothing);
    // Linux: the fuses are burnt into the shell's own program inside the AppImage, which the run does not read; the hostile launch below is what shows they hold.
    await os.fuses({ d, run, demand });
    bare.quitMs = nothing.ms;
    // The same launch with what an attacker's environment would set: a program with its fuses on ignores both (a Node that took --quit for its own flag, or `--require` of a file that is not there, would fail).
    if (!mode.firstStartOnly) {
      const hostile = await d.launch(run, ['--quit'], LIMITS.quitWarmMs, HOSTILE_ENVIRONMENT);
      await requireQuitAtOnce(run, hostile, HOSTILE_ENVIRONMENT, '--quit with ELECTRON_RUN_AS_NODE and NODE_OPTIONS set: expected exit 0 at once with no output (both ignored)');
      bare.quitMs = Math.min(nothing.ms, hostile.ms); // the warm one: the first launch of a run is a cold start, the impostor run's quit is not
      d.log(`preflight:app: ${words.fuses}${words.shell} ignores ELECTRON_RUN_AS_NODE and NODE_OPTIONS (exit 0 after ${hostile.ms} ms)`);
      await nothingRunsAfter('--quit with the hostile environment');
      saysEngine('--quit with the hostile environment', hostile);
    }
    const { proc, report } = await startAndWait(run, 'first start', checkedOrFailed, LIMITS.startMs);
    // Printed before the file is judged: a red file must not hide the one line that says what the app reported for the two folders.
    d.log(foldersLine(report));
    // The window's loads in order, with their times: said on a pass too (a start that was slow shows before it fails), and before the file is judged.
    d.log(`preflight:app: first start: ${pageEventsLine(report)}`);
    demand('the shell\'s file (the first start)', reportProblems(report, run.expect));
    // What the page tried to do to leave its origin is judged apart: a red there does not stop the checks that follow.
    later('the page\'s attempts to leave its origin', navigationProblems(report));
    // The right-click menu likewise: a red there is one finding in the final list, not the end of the run.
    later('the window\'s right-click menu', contextMenuProblems(report));
    // When the first menu came is said on a pass too, so a board that is getting slow shows it before it fails.
    const rightClickLine = menuLine(report);
    if (rightClickLine !== undefined) d.log(`preflight:app: ${rightClickLine}`);
    const unsigned = await reading("the shell's file (the first start)", 'GET /api/state without the header', run, () => d.anonymousState(run));
    demand('a request without the header or a cookie', unsigned === 401 ? [] : [`GET /api/state: expected 401 (the web answers "signed in" only to the window's header), observed ${unsigned}`]);
    d.log(`preflight:app: ${settingsPushLine(report.page.settingsPush)}`);
    d.log(`preflight:app: the settings file saved from the window: ${report.savedSettingsFile.name}, ${report.savedSettingsFile.bytes} bytes, with no dialog`);
    d.log(`preflight:app: the shell's file: the window loaded ${report.page.url} signed in; the bridge has ${report.page.bridge.keys.length} members; ${report.page.tools.filter((t) => t.found).length} tools found inside the app's tools folder; every folder of Electron's inside the throw-away profile; the header rule holds${workerLateNote(report.page)}`);
    const app = await requireProcesses(run, proc, 'the app\'s processes');
    extracted.before = await os.afterFirstStart({ d, run, proc, report, app, mode, demand, check });
    // AIM_IMPORT_ROOT is the only thing derived from the user's real Pictures folder: it took effect when the server made the import folder IN the throw-away work folder.
    const firstLog = await d.readLog(run, run.logFrom);
    demand('the import folder', logProblems(firstLog, [`Created the import folder ${run.importDir}`], 'the supervisor\'s log of the first start'));
    // The worker names the version the folder was built as, not one this run's environment carried in: APP_VERSION is never inherited (`DROPPED`), because Jenkins sets it for every stage and the worker of a folder that was never told its version would otherwise say the build's.
    demand('the worker\'s version', workerVersionProblems(firstLog, report.app?.version, 'the supervisor\'s log of the first start'));
    if (!mode.firstStartOnly) {
      const smoked = await d.runSmoke(run);
      check(smoked === 0, `scripts/smoke.mjs against the app's server, signed in as a browser: expected exit 0, observed ${smoked}`);
      d.log('preflight:app: scripts/smoke.mjs passed against the app, signing in as a browser with the password');
      await secondLaunch(run, proc, app);
    }
    await quitAndVerify(run, proc, 'quit');
    // Electron's own Roaming folder stays empty (Windows: Linux has no such folder).
    await os.roaming({ d, run, demand });
  }

  async function requireReadOnly() {
    const run = runOf(READ_ONLY);
    const before = await d.manifest();
    await d.makeReadOnly();
    const { proc, report } = await startAndWait(run, 'read-only run', checkedOrFailed, LIMITS.startMs);
    const problems = reportProblems(report, run.expect);
    if (problems.length > 0) d.log(`preflight:app: read-only run: ${pageEventsLine(report)}`);
    demand('the shell\'s file (the read-only run)', problems);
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
    // The product names the program that holds the port (apps/desktop/src/port-holder.ts): the page names this script's Node.
    const holder = { pid: d.ownPid, name: d.ownName };
    const expected = portTakenText(run.webPort, [holder]);
    const seen = { report: undefined };
    let redirected = false;
    const reached = await poll(async () => {
      demand("impostor run: the app's folder", await os.learn(run, proc, listed, d.arch));
      seen.report = (await d.report(run)) ?? seen.report;
      if (seen.report?.app !== undefined && !redirected) {
        redirected = true;
        check(os.knowsApp(run), `impostor run: expected the shell (the runtime's child that runs the program aim) to be running when its file reports the app, observed no such process below the runtime (pid ${proc.pid})`);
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
    const standin = await d.startStandin(run, runOf(MAIN));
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
    d.log(`preflight:app: leftover run at the start: the shell ended the stand-in (process ${standin.pid}) that held port ${run.webPort} before it stepped around it, said so, kept the saved ports in desktop.json, and the window loaded ${last.page.url} signed in`);
    await quitAndVerify(run, proc, 'leftover run at the start: quit');
  }

  /** A leftover AIM of the user's own on the web's port, taken at race time: the shell ends it, says so, and starts again. */
  async function requireLeftover() {
    const run = runOf(LEFTOVER);
    d.removeReport(run);
    const standin = await d.startStandin(run, runOf(MAIN));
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
    d.log(`preflight:app: leftover run: the shell ended the stand-in (process ${standin.pid}) that held port ${run.webPort}, said so, started again, and the window loaded ${last.page.url} signed in`);
    await quitAndVerify(run, proc, 'leftover run: quit');
  }

  let failure;
  try {
    // The shell lets EXTERNAL_OPEN_LIMIT links through a minute: an attempt of the page beyond them would be dropped silently and read as "opened nothing".
    demand('the attempts of the page to leave its origin', budgetProblems(NAV_ACTIONS.filter((action) => action.opens).length, EXTERNAL_OPEN_LIMIT));
    // Whether Defender's real-time scan is on is said once, first: it is what the slow waits of the run are compared with (information only, never judged; it cannot fail).
    if (d.platform === 'win32') d.log(await defenderLine(() => d.defender()));
    // Linux builds nothing: it is given the AppImage (scripts/appimage-build.mjs makes it, and so no layout line of the build is read here).
    await os.build({ d, demand, mode });
    const copyFrom = d.now();
    await d.prepare();
    copiedAt.at = d.now();
    d.log(`preflight:app: the copy of the ${words.copy} took ${copiedAt.at - copyFrom} ms`);
    await requireFirstRun();
    if (!mode.firstStartOnly) {
      await d.makeLongClip(runOf(MAIN));
      const afterKill = await killedDuringEncode(runOf(MAIN));
      await recoveredAfterKill(afterKill);
      // (Linux has no read-only run: the extracted folder is judged unchanged at the end instead.)
      await os.readOnly(requireReadOnly);
      await requireImpostor();
      await requireLeftoverAtStart();
      await requireLeftover();
    }
    await os.atEnd({ d, run: runOf(MAIN), before: extracted.before, demand });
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

/**
 * What the process helpers of scripts/preflight-native.mjs (`listProcesses`, `commandLineOf`, `programOf`) are handed: `run(file, args)` resolves with stdout, and `readdir(dir)`, `readFile(file)` (text) and
 * `readlink(file)` answer with promises, as fs/promises does (the readers of scripts/app-inspect.mjs are the same). Windows asks only `run`, Linux only the other three.
 */
export const processIo = { ...linuxIo, run: execText };

/** True when `pid` exists (signal 0). */
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/**
 * The command that makes the fixture cards the smoke plugs (Linux): the checkout's own `scripts/make-fixture-cards.mjs` for every card, as the Windows run does, run by this Node in the smoke's environment without
 * `AIM_DESKTOP` (the cards are written with ExifTool on the machine's own Perl, as a build or a test of the checkout does; a worker of a desktop only starts ExifTool on the app's own Perl).
 */
export function cardsCommand(env, root = ROOT) {
  return { file: process.execPath, args: [path.join(root, 'scripts', 'make-fixture-cards.mjs')], env: Object.fromEntries(Object.entries(env).filter(([name]) => name !== 'AIM_DESKTOP')) };
}

/** Runs a program with its output both shown and kept: `{ code, text }` (the build's own lines are read by the stage, and the person watching still sees them). */
function runAndTee(file, args, env = process.env) {
  return new Promise((resolve) => {
    const chunks = [];
    const child = spawn(file, args, { cwd: ROOT, env, stdio: ['inherit', 'pipe', 'pipe'] });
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

/** The real file system a manifest reads. */
const MANIFEST_FS = { readdirSync, lstatSync, readlinkSync };

/**
 * The entries under `dir` as what each one is: a file as `path -> "size:mtimeMs"`, a symbolic link as `path -> "link:<target>"`; folders are walked. What a manifest compares. A link is told by its
 * target and not its time: the AppImage's runtime re-makes every link of the folder it extracts into at each launch of the same file, with the same target, and that is not a write by the app.
 * `fs` is the file system read (`readdirSync`, `lstatSync`, `readlinkSync`).
 */
export function manifestOf(dir, fs = MANIFEST_FS) {
  const entries = new Map();
  const walk = (folder) => {
    for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, item.name);
      if (item.isDirectory()) walk(full);
      else if (item.isSymbolicLink()) entries.set(path.relative(dir, full), `link:${fs.readlinkSync(full)}`);
      else {
        const stats = fs.lstatSync(full);
        entries.set(path.relative(dir, full), `${stats.size}:${Math.trunc(stats.mtimeMs)}`);
      }
    }
  };
  walk(dir);
  return entries;
}


/** The folder that holds the profile of one run, and every path the run uses. */
export function runPaths({ name, appDir, base = SMOKE_DIR, cardsDir = path.join(ROOT, 'test', 'fixtures', 'cards'), webPort, workerPort, version, platform = 'win32', profile: home, appFile, fakesDir }) {
  const linux = platform === 'linux';
  const join = linux ? path.posix.join : path.join;
  const profile = linux ? home : join(base, 'profiles', name, USER_FOLDER);
  const work = join(base, 'work', name);
  const own = linux ? linuxPlaces({ profile, appFile }) : windowsPlaces({ profile, appDir });
  const { dataDir, toolsDir } = own;
  return {
    name,
    // Linux: the app runs from the folder the runtime extracts it into, which is not the folder of the copy of the AppImage the run is given: the run learns it from the shell (`learn` of the steps).
    appDir: linux ? undefined : appDir,
    ...own,
    profile,
    fakesDir,
    configDir: join(dataDir, 'config'),
    logFile: own.logFile ?? join(dataDir, 'logs', 'aim.log'),
    settingsFile: join(dataDir, 'desktop.json'),
    workDir: work,
    shellFile: join(work, 'shell.json'),
    outFile: join(work, 'app.out'),
    /** The files of the relaunch that is made while the app is quitting: the app that is stopping must not write into the new launch's, and the `--quit` of the app that asks for the stop prints into its own. */
    relaunchShellFile: join(work, 'shell-relaunch.json'),
    relaunchOutFile: join(work, 'relaunch.out'),
    quitOutFile: join(work, 'quit.out'),
    /** An empty folder of fake devices for the relaunched app (the long card is still plugged in the folder the quitting app holds). */
    afterQuitDevicesDir: join(work, 'no-devices-after-quit'),
    fakeDir: join(work, 'fake'),
    /** An empty folder of fake devices: the start right after the kill sees no card (the long card is still in `fakeDir`, held by the old run, and an app that found it would import it again). */
    noDevicesDir: join(work, 'no-devices'),
    importDir: join(work, 'import'),
    rcloneDir: join(work, 'rclone-out'),
    cardsDir,
    webPort,
    workerPort,
    origin: `http://127.0.0.1:${webPort}`,
    user: 'smoke',
    password: `smoke-${name}-password`,
    expect: { version, appDir: linux ? undefined : appDir, root: profile, origin: `http://127.0.0.1:${webPort}`, toolsDir, ...(linux ? { platform, systemPrograms: SYSTEM_PROGRAMS } : {}) },
    live: undefined,
  };
}

/**
 * Linux: the AppImage's file (the program the smoke starts, whose runtime extracts the app), and the folders of the profile (the home): the data under `.local/share`, the log under `.local/state`,
 * the temp folder `tmp` that the worker's lock socket and the runtime's extraction go in. The app's own folder, Node and tools are not known yet: the runtime makes them, and the run reads them from the shell once it runs.
 */
function linuxPlaces({ profile, appFile }) {
  return {
    exe: appFile,
    temp: path.posix.join(profile, 'tmp'),
    dataDir: path.posix.join(profile, '.local', 'share', 'AIM'),
    logFile: path.posix.join(profile, '.local', 'state', 'AIM', 'logs', 'aim.log'),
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
export function standinProcess(node, port, env) {
  const child = spawn(node, ['-e', STANDIN_SCRIPT, String(port)], { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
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
    stop: () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    },
  };
}

/** How long the read of a stuck launch's process tree may take at most: a read of `/proc/<pid>/cmdline` can wait for ever on a process stuck in the kernel, and the failure must come anyway. */
export const TREE_BOUND_MS = 5000;

/** What the bound of a tree listing resolves with when it ends first: no value a listing could give. */
const BOUND_ENDED = Symbol('the bound ended');

/**
 * The lines `afterBound(pid, partial, signal)` makes of a launch's tree, within `boundMs`: what it returns when it ends in time (what it had put in `partial`, when what it returns is not a list); when it rejects or
 * throws, what it had put in `partial` and one line that says it could not read the tree; when the bound ends first, what it had put in `partial` and one line that says the listing did not finish. `signal` aborts
 * once this returns, and the listing stops on it: `stuckLaunchHook` reads the command lines (the listing's reads known to wait for ever on a stuck process) in a program of its own, which the abort kills and lets go, so a command line read that stays
 * blocked holds nothing of the smoke (the timer is not kept either).
 */
async function boundedTree(afterBound, pid, boundMs) {
  const partial = [];
  const stop = new AbortController();
  let timer;
  const bound = new Promise((resolve) => {
    timer = setTimeout(() => resolve(BOUND_ENDED), boundMs);
    timer.unref();
  });
  // (a hook that throws at once is a rejection too)
  const listing = Promise.resolve().then(() => afterBound(pid, partial, stop.signal));
  try {
    const lines = await Promise.race([listing, bound]);
    if (lines !== BOUND_ENDED) return Array.isArray(lines) ? lines : [...partial];
    // A listing that ends after the bound has nobody to tell: its rejection is not left unhandled.
    listing.catch(() => undefined);
    return [...partial, `its process tree listing did not finish within ${boundMs / 1000} s (a read of /proc can wait for ever on a process stuck in the kernel)`];
  } catch (error) {
    return [...partial, `its process tree could not be read: ${error instanceof Error ? error.message : String(error)}`];
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}

/**
 * The hook of a Linux launch that is cut at its bound: its lines say whether the launch's own shell file is there (every launch writes it the moment its code loads), then its process tree from /proc. The lines are handed to
 * `partial` as they become known, for `launchApp` to keep when it stops waiting. The tree is read by `list({ pid, progress, signal })`, by default `linuxTreeApart`: its command lines in a program of its own, which `signal` ends,
 * because a command line read that never returns would keep the smoke from ending; its reads of stat and wchan stay in the smoke (see `linuxTreeApart`).
 * `exists` and `list` are the test seams.
 */
export function stuckLaunchHook({ reportFile, exists = existsSync, list = linuxTreeApart }) {
  return async (pid, partial = [], signal = undefined) => {
    const head = `its shell file ${path.basename(reportFile)} is ${exists(reportFile) ? 'there' : 'not there'}`;
    partial.splice(0, partial.length, head);
    const tree = await linuxTreeLines({ pid, onLines: (known) => partial.splice(0, partial.length, head, ...known), list: (progress) => list({ pid, progress, signal }) });
    return [head, ...tree];
  };
}

/**
 * One launch of the run's app that is waited for (`program`, by default `run.exe`; the run's environment and `extraEnv`, and the shell file the launch is told, `own`): `launchApp`'s record and that file. A launch of the Linux smoke that is
 * cut at its bound is given `stuckLaunchHook`; Windows has none. `launch`, `exists` and `list` are the test seams.
 */
export async function launchOne({ run, program = run.exe, own, args, limitMs, extraEnv = {}, cwd, platform, launch = launchApp, exists = existsSync, list = linuxTreeApart }) {
  const afterBound = platform === 'linux' ? stuckLaunchHook({ reportFile: own.reportFile, exists, list }) : undefined;
  return { ...(await launch({ exe: program, args, cwd, env: { ...own.env, ...extraEnv }, limitMs, platform, afterBound })), reportFile: own.reportFile };
}

/**
 * The launch of the app the AppImage runtime unpacked (Linux): `unpacked.program`, `<folder>/AppRun`, with no argument, the smoke's folder as its working folder and the launch environment with the runtime's variables
 * (`unpacked.variables`) added: the program the runtime itself starts in that folder, without the runtime's read of the whole AppImage file. `launchOne`'s record. `launch`, `exists` and `list` are the test seams.
 */
export function launchUnpacked({ run, own, unpacked, limitMs, cwd, platform, launch, exists, list }) {
  return launchOne({ run, program: unpacked.program, own, args: [], limitMs, extraEnv: unpacked.variables, cwd, platform, launch, exists, list });
}

/**
 * One launch of the app that is waited for: `{ code, timedOut, ms, output, smokeLines, engineLines, tree }`. A program that is cut after `limitMs` is `timedOut` (no code; `afterBound(pid)`, when given, is awaited first, while the program still runs, and its lines are the record's `tree`: a read that fails is one line that says so), one that exits has its `code`, and one that could
 * NOT BE STARTED has `startFailure` (`startFailureOf`: what the system said and how long after the start call it came) and no code: it is none of the other two.
 */
export async function launchApp({ exe, args, cwd, env, limitMs, platform, afterBound, treeBoundMs = TREE_BOUND_MS }) {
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
  const tree = outcome.timedOut && afterBound !== undefined ? await boundedTree(afterBound, child.pid, treeBoundMs) : undefined;
  if (outcome.timedOut) await endTree(child.pid, { platform, grace: false }).catch(() => undefined);
  return { ...outcome, ...(tree === undefined ? {} : { tree }), ms: Date.now() - started, ...splitSmokeOutput(Buffer.concat(chunks).toString('utf8')) };
}

/**
 * The start of the app that is not waited for: `{ pid, result }`, `result` undefined until the program ended. Its output goes to `outFile` through a descriptor opened here and kept in `fds` for the clean-up.
 * A program that could not be started never exited: what the system said is kept as `result.startFailure` (`startFailureOf`), whether the start call threw or the child reported it, no check reads it as an
 * exit code, and the descriptor is closed and forgotten (a leaked one keeps the file locked).
 */
export function startApp({ exe, args = [], cwd, env, outFile, fds }) {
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
  child.on('exit', (code, signal) => {
    proc.result = { code, signal };
  });
  child.on('error', (error) => {
    proc.result = failed(error);
  });
  return proc;
}

/** Wires `runApp` to this machine: the real build, the real app, real processes. */
export async function createWorld({ argv, options = {}, env = process.env, platform = process.platform }) {
  const linux = platform === 'linux';
  const { exitCode } = runner(ROOT, env);
  const version = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const systemRoot = env.SystemRoot ?? String.raw`C:\Windows`;
  const appDir = path.join(SMOKE_DIR, APP_FOLDER);
  /** Linux: the AppImage's copy in the smoke's folder, the folders of the fake programs and of their markers, and the folders made for the profiles (removed at the end). */
  const linuxFiles = { appFile: path.join(appDir, path.basename(options.appImage ?? 'AIM.AppImage')), fakes: path.join(SMOKE_DIR, 'fakes'), markers: path.join(SMOKE_DIR, 'markers'), roots: new Set() };
  let interrupted = false;
  let impostor;
  /** The stand-in of the leftover run: a child of the app's own server Node, waiting to be told to take the port. */
  let standin;
  // One pair of free ports for each run, all taken together so no two runs are given the same one (the shell reads its pair from its settings file).
  const free = await freePorts(10);
  const ports = { [MAIN]: [free[0], free[1]], [READ_ONLY]: [free[2], free[3]], [IMPOSTOR]: [free[4], free[5]], [LEFTOVER]: [free[6], free[7]], [LEFTOVER_START]: [free[8], free[9]] };
  const apps = new Map();
  const outFds = new Set();
  for (const signal of ['SIGINT', 'SIGBREAK', 'SIGTERM']) {
    process.on(signal, () => {
      interrupted = true;
    });
  }
  // Only the run's app writes the run's shell file; every other program of the run is told one of its own.
  const environments = runEnvironments({ base: env, systemRoot, platform });
  const runEnv = environments.app;
  /**
   * Linux: where a run's profile (its home) is and what follows from it. The main run's is exactly `/tmp/<user folder>`; every other run's is a folder of its own made under the system's temp folder. The run's temp
   * folder is inside it, and the worker's lock socket in that must fit the 108 bytes a socket's path may have.
   */
  function linuxArgs(name) {
    const root = name === MAIN ? '/tmp' : mkdtempSync(path.join(tmpdir(), 'aim-smoke-'));
    const profile = path.posix.join(root, USER_FOLDER);
    linuxFiles.roots.add(name === MAIN ? profile : root);
    const tooLong = lockSocketProblem(path.posix.join(profile, 'tmp'));
    if (tooLong !== undefined) throw new Error(tooLong);
    return { platform, profile, appFile: realpathSync(linuxFiles.appFile), fakesDir: linuxFiles.fakes };
  }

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
    keepAlways: options.keepLogs === true || argv.includes('--keep-logs'),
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
      await removeWaiting(SMOKE_DIR);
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
      const run = runPaths({ name, appDir, webPort: ports[name][0], workerPort: ports[name][1], version, ...(linux ? linuxArgs(name) : {}) });
      apps.set(name, run);
      // (the import folder is left to the app to make: its log line says AIM_IMPORT_ROOT took effect)
      for (const dir of [run.local, run.roaming, run.temp, run.fakeDir, run.noDevicesDir, run.afterQuitDevicesDir, run.rcloneDir, path.dirname(run.shellFile), path.join(run.configDir, 'plugins'), path.join(run.configDir, 'rclone')]) {
        if (dir !== undefined) mkdirSync(dir, { recursive: true });
      }
      writeFileSync(run.settingsFile, `${JSON.stringify({ webPort: run.webPort, workerPort: run.workerPort })}\n`);
      writeFileSync(path.join(run.configDir, 'rclone', 'rclone.conf'), RCLONE_CONF);
      cpSync(path.join(ROOT, 'apps', 'worker', 'test', 'fixtures', 'plugins', 'proxy-transform.mjs'), path.join(run.configDir, 'plugins', 'proxy-transform.mjs'));
      return run;
    },
    start(run) {
      const proc = startApp({ exe: run.exe, cwd: SMOKE_DIR, env: runEnv(run), outFile: run.outFile, fds: outFds });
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
    exists: (file) => existsSync(file),
    list: () => listProcesses(platform, env, processIo),
    sample: (pids, signal) => sampleProcesses(env, { run: (file, args, aborted) => execBounded(file, args, LIMITS.sampleMs, 'the read of the killed process did not finish', undefined, aborted) }, pids, signal),
    defender: () => readDefender(env, { run: (file, args) => execBounded(file, args, LIMITS.sampleMs, 'the read of Defender\'s state did not finish') }),
    lockPid(run) {
      try {
        return lockPidOf(readFileSync(path.join(run.configDir, 'aim.lock'), 'utf8'));
      } catch {
        return undefined;
      }
    },
    lockHolder: (run) => lockReading(() => readFileSync(path.join(run.configDir, 'aim.lock'), 'utf8')),
    pidAlive,
    inspect: (pids, supervisor) => inspectProcesses({ env, pids: [...new Set(pids)], supervisor }),
    commandLine: (pid) => commandLineOf(platform, env, processIo, pid),
    kill: (pid) => execText(systemTool(env, 'taskkill.exe'), ['/PID', String(pid), '/F']),
    endProcess: (pid) => endTree(pid, { platform, grace: false }),
    startQuit: (run) => startApp({ exe: run.exe, args: ['--quit'], cwd: SMOKE_DIR, env: environments.launch(run).env, outFile: run.quitOutFile, fds: outFds }),
    launch(run, args, limitMs, extraEnv = {}) {
      const own = environments.launch(run);
      return launchOne({ run, own, args, limitMs, extraEnv, cwd: SMOKE_DIR, platform });
    },
    launchUnpacked: (run, unpacked, limitMs) => launchUnpacked({ run, own: environments.launch(run), unpacked, limitMs, cwd: SMOKE_DIR, platform }),
    runtimeVariables: (pid) => readRuntimeVariables({ pid, io: processIo }),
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
    async removeBigCard(run, part) {
      // The card, and the copy the stop waited for (and its part, when the stop was forced before the copy ended).
      await Promise.all([path.join(run.fakeDir, 'big'), ...[bigCopyOf(part), part].filter((left) => left !== undefined)].map((left) => removeWaiting(left)));
    },
    async makeLongClip(run) {
      const ffmpeg = path.join(run.toolsDir, 'ffmpeg', 'bin', linux ? 'ffmpeg' : 'ffmpeg.exe');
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
    removeLongCard: (run) => removeWaiting(path.join(run.fakeDir, 'long')),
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
      // Every fuse of the configuration, `grantFileProtocolExtraPrivileges` (off) included: the shell's two pages are read from the unpacked folder, and the page's text is a check of the same run.
      return [await getCurrentFuseWire(run.exe), FuseV1Options, { ...FUSES }];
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
        for (const { from, name } of keptLogFiles(run)) cpSync(from, path.join(LOGS_DIR, name));
      }
      console.log(`preflight:app: the logs and the shell's files of the runs are kept in ${LOGS_DIR}`);
    },
    async cleanup() {
      for (const fd of outFds) closeSync(fd);
      outFds.clear();
      // A folder that was made unwritable is made writable first; a deny entry left behind would keep the folder from being removed.
      if (existsSync(appDir)) await smokeAccount.removeDeny(appDir).catch(() => undefined);
      await removeWaiting(SMOKE_DIR);
    },
  };
  if (linux) Object.assign(world, linuxWorld({ env, options, linuxFiles, runEnv, apps, outFds, appDir, setStandin: (made) => { standin = made; } }));
  return world;
}

/** The real program of a process (its `exe` link, as /proc says it; ` (deleted)` when the file was replaced is taken off), or undefined for a process that has none (a kernel thread) or that ended. */
function exeOf(pid) {
  try {
    return withoutDeletedMark(readlinkSync(`/proc/${pid}/exe`));
  } catch {
    return undefined;
  }
}

/**
 * What differs about the world on Linux (the rest is `createWorld`'s): the smoke builds nothing, and copies the AppImage it is given into the smoke's folder with the folders of the fake programs; every listed process
 * has the real path of its program; the run kills with SIGKILL, reads /proc and the X server, finds the programs under the smoke's own folders, reads the fake programs' markers and the extracted folder's manifest, and
 * makes the stand-in from the main run's extracted Node (named as the product names its own Node by the variable `APPDIR`, with the config folder of the run it is a leftover of).
 */
function linuxWorld({ env, options, linuxFiles, runEnv, apps, outFds, appDir, setStandin }) {
  return {
    mode: { expectSandbox: options.expectSandbox, firstStartOnly: options.firstStartOnly },
    arch: process.arch,
    makeCards() {
      const { file, args, env: cardsEnv } = cardsCommand(env);
      return runAndTee(file, args, cardsEnv);
    },
    pathProblems: () => fakesProblems({ pathValue: runEnv(apps.get(MAIN)).PATH, folder: linuxFiles.fakes }),
    async prepare() {
      // What an earlier run left: its folders, and its logs.
      await Promise.all([SMOKE_DIR, LOGS_DIR, path.posix.join('/tmp', USER_FOLDER)].map((left) => removeWaiting(left)));
      mkdirSync(appDir, { recursive: true });
      copyFileSync(options.appImage, linuxFiles.appFile);
      chmodSync(linuxFiles.appFile, 0o755);
      writeFakes({ folder: linuxFiles.fakes, markers: linuxFiles.markers });
    },
    async list() {
      const rows = await listProcesses('linux', env, processIo);
      return rows.map((p) => ({ ...p, exe: exeOf(p.pid) }));
    },
    kill(pid) {
      process.kill(pid, 'SIGKILL');
      return Promise.resolve();
    },
    inspect: (pids, supervisor) => inspectLinux({ env, pids: [...new Set(pids)], supervisor }),
    manifest: (run) => manifestOf(run.appDir),
    markers: () => readMarkers({ markers: linuxFiles.markers }),
    leftovers: () => linuxProcessesUnder({ folders: [SMOKE_DIR, ...linuxFiles.roots] }),
    async startStandin(run, main) {
      const made = standinProcess(main.node, run.webPort, { PATH: '/usr/bin:/bin', APPDIR: main.appDir, AIM_CONFIG_DIR: run.configDir });
      setStandin(made);
      await made.ready;
      return { pid: made.pid, path: main.node };
    },
    async cleanup() {
      for (const fd of outFds) closeSync(fd);
      outFds.clear();
      await Promise.all([SMOKE_DIR, ...linuxFiles.roots].map((left) => removeWaiting(left)));
    },
  };
}

export async function main(argv = process.argv.slice(2), platform = process.platform) {
  if (!appSupported(platform)) {
    console.log(NOT_BUILT_LINE(platform));
    return 0;
  }
  const options = argumentsOf(argv, platform, process.cwd());
  if (options.refusal !== undefined) {
    console.log(options.refusal.line);
    return options.refusal.code;
  }
  if (hasRunAsNode(process.env)) console.log(RUN_AS_NODE_LINE);
  const world = await createWorld({ argv, options, platform });
  return runApp(world);
}

// The smoke ends by itself once nothing is left to do, with its code set: `process.exit` would cut what is still being written to a pipe (its output in the gate's log), and could not end a program whose file
// read is still in flight either (Node waits for its file threads before it exits). So the stuck launch's listing makes no read of the kind known to stay blocked (cmdline, environ) in the smoke: its
// command lines are read in a program of its own (`stuckLaunchHook`), and its reads of stat and wchan wait only while an exec of the process switches its memory, which is short unless that memory's lock is
// held for ever. The live tree's reads (`inspectLinux`: the cmdline and environ of the processes of a launch that came up) are made in the smoke: those processes answered.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main();
}
