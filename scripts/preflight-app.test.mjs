// The app smoke's own logic (scripts/preflight-app.mjs), run on a fake world: no Electron, no app, no build. The real run is `corepack pnpm preflight:app`.
// Each case is one way the run can end: it passes, a step is red (the message must say the step, what was expected and what was observed), the run is interrupted, or the
// clean-up itself has a problem. The clean-up must happen in every one of them, and nothing may be left running that the fake world still lists.
import assert from 'node:assert/strict';
import console from 'node:console';
import process from 'node:process';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import { setImmediate as nextTurn, setTimeout as sleepMs } from 'node:timers/promises';
import { LOCK_REFUSED_LINE, SMOKE_VARIABLE, SMOKE_FORMAT, STATE_WAIT_MS } from '../apps/desktop/src/smoke.ts';
import { RELAUNCH_WAIT_MS, launchWaitLine } from '../apps/desktop/src/relaunch.ts';
import { AlreadyRunning } from '../apps/worker/src/config-dir.ts';
import { PREVIOUS_RUN_WAITING_LINE, previousRunStoppedLine } from '../apps/desktop/src/previous-run.ts';
import { portTakenText } from '../apps/desktop/src/texts.ts';
import { BRIDGE_KEYS } from './app-checks.mjs';
import { linuxTreeOf } from './app-inspect.mjs';
import { ENCODE_LIMIT_MS } from './preflight-native.mjs';
import { REMOVAL_BOUND_MS } from './remove-waiting.mjs';
import {
  APP_FOLDER, LIMITS, foldersLine, NOT_BUILT_LINE, RUN_AS_NODE_LINE, SMOKE_DIR, USER_FOLDER, appEnv, appPath, appSupported, buildArgs, earlyQuitLimitMs, endOf, hasRunAsNode, impostorServer, keptLogFiles, launchApp, launchOne, main, manifestOf, printedOf,
  lockReading, resultOf, runApp, runEnvironments, runPaths, singletonWordsOf, stageOf, standinProcess, startApp, startFailureOf, stepFailure, stuckLaunchHook, TREE_BOUND_MS,
} from './preflight-app.mjs';

const { AbortController, fetch } = globalThis;
const SYSTEM_ROOT = String.raw`C:\Windows`;

describe('appEnv', () => {
  const run = runPaths({ name: 'main', appDir: path.join(SMOKE_DIR, APP_FOLDER), webPort: 8123, workerPort: 8124, version: '1.19.0' });
  const base = {
    SystemRoot: SYSTEM_ROOT, Path: String.raw`C:\Program Files\nodejs;C:\tools\ffmpeg`, USERPROFILE: String.raw`C:\Users\real`, LOCALAPPDATA: String.raw`C:\Users\real\AppData\Local`, APPDATA: String.raw`C:\Users\real\AppData\Roaming`,
    TEMP: String.raw`C:\Users\real\Temp`, ELECTRON_RUN_AS_NODE: '1', electron_override_dist_path: 'x', NODE_OPTIONS: '--inspect', AIM_CONFIG_DIR: 'C:\\real\\config', AIM_PASSWORD: 'real', AIM_DESKTOP_SECRET: 'leak',
    HOSTNAME: 'box', PORT: '3000', COMPUTERNAME: 'BOX', http_proxy: 'http://proxy:3128',
    // Jenkins sets this for every stage (the build's own version): an app that inherited it would say it itself and the run would never find that the app does not know its version.
    app_version: '1.19.9',
  };
  const env = appEnv({ base, run, systemRoot: SYSTEM_ROOT });

  it('points every folder of the user\'s profile into the throw-away profile, whose name has a space and a non-ASCII letter', () => {
    assert.equal(env.USERPROFILE, run.profile);
    assert.equal(env.LOCALAPPDATA, path.join(run.profile, 'AppData', 'Local'));
    assert.equal(env.APPDATA, path.join(run.profile, 'AppData', 'Roaming'));
    assert.equal(env.TEMP, env.TMP);
    assert.ok(run.profile.includes(USER_FOLDER) && /[ \u00e9\u00fc]/.test(USER_FOLDER) && USER_FOLDER.includes(' '));
    for (const name of ['USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP']) assert.ok(env[name].startsWith(SMOKE_DIR), `${name} is outside ${SMOKE_DIR}: ${env[name]}`);
    assert.equal(`${env.HOMEDRIVE}${env.HOMEPATH}`, run.profile);
  });

  it('gives a PATH of the system\'s own folders, whatever the case of the name it came in', () => {
    assert.equal(env.PATH, String.raw`C:\Windows\System32;C:\Windows`);
    assert.equal(env.PATH, appPath(SYSTEM_ROOT));
    assert.equal(Object.keys(env).filter((name) => name.toUpperCase() === 'PATH').length, 1, 'two PATH variables');
  });

  it('drops this checkout\'s AIM_ settings, everything of Electron\'s and Node\'s that changes what a program is, the port and the host name', () => {
    for (const name of ['ELECTRON_RUN_AS_NODE', 'electron_override_dist_path', 'NODE_OPTIONS', 'AIM_CONFIG_DIR', 'AIM_DESKTOP_SECRET', 'HOSTNAME', 'PORT']) assert.equal(env[name], undefined, name);
    assert.deepEqual(Object.keys(env).filter((name) => name.toUpperCase() === 'APP_VERSION'), [], 'the build\'s own version never reaches the app, whatever the case of the name');
    assert.notEqual(env.AIM_PASSWORD, 'real', 'the password of this environment is not the app one');
  });

  it('keeps the rest (the system\'s own variables, a proxy), and sets what the run needs: the shell\'s file, the fake devices, the hooks, the user, the import folder', () => {
    assert.equal(env.SystemRoot, SYSTEM_ROOT);
    assert.equal(env.COMPUTERNAME, 'BOX');
    assert.equal(env.http_proxy, 'http://proxy:3128');
    assert.equal(env[SMOKE_VARIABLE], run.shellFile);
    assert.equal(env.AIM_FAKE_DEVICES, run.fakeDir);
    assert.equal(env.AIM_TEST_HOOKS, '1');
    assert.equal(env.AIM_TEST_CARDS, run.cardsDir);
    assert.deepEqual([env.AIM_USERNAME, env.AIM_PASSWORD], [run.user, run.password]);
    assert.equal(env.AIM_IMPORT_ROOT, run.importDir);
    assert.equal(env.TZ, 'UTC');
    assert.equal(env.AIM_ALLOWED_ROOTS, undefined, 'unset means any folder in the app');
    assert.equal(env.AIM_BUNDLED_TOOLS_DIR, undefined, 'the app finds its own tools');
    assert.equal(env.AIM_CONFIG_DIR, undefined, 'the app\'s default folder, inside the profile, is what is exercised');
  });

  it('does not change the environment it is given', () => {
    assert.equal(base.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(base.USERPROFILE, String.raw`C:\Users\real`);
  });
});

describe('the environments of the programs of a run', () => {
  const base = { SystemRoot: SYSTEM_ROOT, Path: String.raw`C:\Windows\System32`, USERPROFILE: String.raw`C:\Users\real` };
  const at = (name, webPort) => runPaths({ name, appDir: path.join(SMOKE_DIR, APP_FOLDER), webPort, workerPort: webPort + 1, version: '1.19.0' });

  it('tells only the run\'s app the run\'s shell file: a launch of the same run (a second launch, a --quit, the one that asks for a stop) gets one of its own in the run\'s work folder, and nothing else differs', () => {
    const envs = runEnvironments({ base, systemRoot: SYSTEM_ROOT });
    const run = at('main', 8123);
    const app = envs.app(run);
    assert.deepEqual(app, appEnv({ base, run, systemRoot: SYSTEM_ROOT }));
    assert.equal(app[SMOKE_VARIABLE], run.shellFile);
    const launch = envs.launch(run);
    assert.equal(launch.env[SMOKE_VARIABLE], launch.reportFile);
    assert.notEqual(launch.reportFile, run.shellFile);
    assert.notEqual(launch.reportFile, run.relaunchShellFile);
    assert.equal(path.dirname(launch.reportFile), run.workDir);
    assert.deepEqual({ ...launch.env, [SMOKE_VARIABLE]: undefined }, { ...app, [SMOKE_VARIABLE]: undefined });
  });

  it('never gives two launches one file: not two of one run, not the run started again after a quit, not two runs', () => {
    const envs = runEnvironments({ base, systemRoot: SYSTEM_ROOT });
    const main = at('main', 8123);
    const relaunch = { ...main, shellFile: main.relaunchShellFile };
    const impostor = at('impostor', 8125);
    const files = [envs.launch(main), envs.launch(main), envs.launch(relaunch), envs.launch(impostor), envs.launch(main)].map((l) => l.reportFile);
    assert.equal(new Set(files).size, files.length, files.join('\n'));
    for (const file of files) assert.ok(![main.shellFile, main.relaunchShellFile, impostor.shellFile].includes(file), file);
  });
});

describe('the small helpers', () => {
  it('says the variable that makes Electron a plain Node is removed, in one line, only when it is set (in any case)', () => {
    assert.equal(hasRunAsNode({ ELECTRON_RUN_AS_NODE: '1' }), true);
    assert.equal(hasRunAsNode({ electron_run_as_node: '' }), true);
    assert.equal(hasRunAsNode({ PATH: 'x' }), false);
    assert.ok(!RUN_AS_NODE_LINE.includes('\n') && RUN_AS_NODE_LINE.includes('ELECTRON_RUN_AS_NODE'));
  });

  it('hands --fetch to the build when this stage was given it, and never adds it', () => {
    assert.deepEqual(buildArgs([]), ['--dir']);
    assert.deepEqual(buildArgs(['--fetch']), ['--dir', '--fetch']);
    assert.deepEqual(buildArgs(['--other']), ['--dir']);
  });

  it('runs on Windows and Linux, and says in one line that the app is not built on any other system', () => {
    assert.equal(appSupported('win32'), true);
    assert.equal(appSupported('linux'), true);
    assert.equal(appSupported('darwin'), false);
    assert.equal(NOT_BUILT_LINE('darwin'), 'preflight:app: the desktop app is built for Windows and Linux only: nothing to do on darwin');
    assert.ok(!/wave|Sprint/.test(NOT_BUILT_LINE('darwin')), "a stage's output names no sprint wave");
  });

  it('main prints that line and passes where the app is not built, without building anything', async () => {
    const lines = [];
    const log = console.log;
    console.log = (line) => lines.push(line);
    try {
      assert.equal(await main([], 'darwin'), 0);
      assert.equal(await main(['--app=/some/linux-unpacked'], 'freebsd'), 0);
    } finally {
      console.log = log;
    }
    assert.deepEqual(lines, [NOT_BUILT_LINE('darwin'), NOT_BUILT_LINE('freebsd')]);
  });

  it('names how a launch ended, what it printed, and what the shell\'s file said', () => {
    assert.equal(endOf({ timedOut: true, code: null }), 'no exit');
    assert.equal(endOf({ timedOut: false, code: 3 }), 'exit 3');
    assert.equal(printedOf({ output: '' }), '');
    assert.equal(printedOf({ output: 'boom' }), ', and printed "boom"');
    assert.equal(stageOf(undefined), 'no file');
    assert.equal(stageOf({ stage: 'starting', loads: ['a'], errors: [] }), 'stage starting, loads ["a"], errors []');
    assert.equal(stepFailure('step', ['a', 'b']), 'step:\n  - a\n  - b');
  });

  it('keeps every run inside the smoke\'s folder, which is inside the checkout\'s dist, with a space and a non-ASCII letter in the app\'s name', () => {
    assert.ok(APP_FOLDER.includes(' ') && [...APP_FOLDER].some((letter) => letter.codePointAt(0) > 127));
    const run = runPaths({ name: 'impostor', appDir: path.join(SMOKE_DIR, APP_FOLDER), webPort: 1, workerPort: 2, version: '1.19.0' });
    for (const [name, value] of Object.entries(run)) {
      if (typeof value === 'string' && path.isAbsolute(value) && name !== 'cardsDir') assert.ok(value.startsWith(SMOKE_DIR), `${name} is outside ${SMOKE_DIR}: ${value}`);
    }
    assert.equal(run.origin, 'http://127.0.0.1:1');
    assert.equal(run.logFile, path.join(run.local, 'AIM', 'logs', 'aim.log'));
    assert.equal(run.expect.root, run.profile);
  });
});

describe('manifestOf and the impostor', () => {
  const dirs = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('manifestOf lists every file by its relative path with its size and time', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aim-manifest-'));
    dirs.push(dir);
    mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
    writeFileSync(path.join(dir, 'x.txt'), 'xx');
    writeFileSync(path.join(dir, 'a', 'b', 'y.txt'), 'y');
    const manifest = manifestOf(dir);
    assert.deepEqual([...manifest.keys()].sort(), [path.join('a', 'b', 'y.txt'), 'x.txt']);
    assert.match(manifest.get('x.txt'), /^2:\d+$/);
    writeFileSync(path.join(dir, 'x.txt'), 'xxx');
    assert.notEqual(manifestOf(dir).get('x.txt'), manifest.get('x.txt'));
  });

  it('the impostor answers the health route 200, anything else with a page, and records whether each request carried the header', async () => {
    const server = impostorServer();
    const [port] = await freeOne();
    assert.equal(await server.listen(port), true);
    try {
      const get = (route, headers = {}) => fetch(`http://127.0.0.1:${port}${route}`, { headers });
      assert.equal((await get('/api/health')).status, 200);
      assert.deepEqual(await (await get('/api/desktop/proof?nonce=ab')).json(), { proof: 'not-the-proof' });
      assert.match(await (await get('/', { 'x-aim-desktop': 'secret' })).text(), /impostor/);
      assert.deepEqual(server.requests(), [
        { method: 'GET', url: '/api/health', header: false },
        { method: 'GET', url: '/api/desktop/proof?nonce=ab', header: false },
        { method: 'GET', url: '/', header: true },
      ]);
    } finally {
      await server.close();
    }
  });

  it('the impostor says false when the port is already taken, and closes without having listened', async () => {
    const first = impostorServer();
    const second = impostorServer();
    const [port] = await freeOne();
    assert.equal(await first.listen(port), true);
    try {
      assert.equal(await second.listen(port), false);
      await second.close();
    } finally {
      await first.close();
    }
  });
});

/** One free loopback port. */
async function freeOne() {
  const { freePorts } = await import('./preflight-native.mjs');
  return freePorts(1);
}

// ── runApp on a fake world ───────────────────────────────────────────────────────────────────────────────────────────────────────

const APP = path.join(SMOKE_DIR, APP_FOLDER);
/** How many reads the fake world's sampler is answered (the most any case needed was 79). */
const SAMPLE_READ_CAP = 500;

/** The shell's file of a right start of `run`, as the shell writes it. */
function shellFile(run, over = {}) {
  const data = path.join(run.dataDir, 'window');
  const tools = ['ffmpeg', 'ffprobe', 'rclone'].map((name) => ({ name, found: true, path: path.join(run.toolsDir, name, `${name}.exe`), bundled: true, unavailable: false }));
  return {
    format: SMOKE_FORMAT, pid: 100, startedAt: 'x', stage: 'checked',
    app: {
      version: '1.19.0', electron: '45', chrome: '1', node: '24', platform: 'win32', arch: 'x64', packaged: true, execPath: run.exe, resourcesPath: path.join(run.appDir, 'resources'), appPath: 'x',
      paths: { userData: data, sessionData: data, logs: data, crashDumps: data, temp: run.temp, appData: run.roaming, home: 'C:\\Users\\real', pictures: 'C:\\Users\\real\\Pictures' },
    },
    loads: ['file:///C:/x/starting.html', `${run.origin}/`, `${run.origin}/settings`],
    shellPages: [{ url: 'file:///C:/x/starting.html', bridge: 'undefined', shown: 'Starting AIM…' }],
    page: {
      url: `${run.origin}/`, title: 'AIM', stateStatus: 200, serviceOk: true, hasRequire: false, hasProcess: false, bridge: { keys: [...BRIDGE_KEYS], version: '1.19.0', platform: 'win32', importFolderNote: null }, settings: { revision: 1 }, frameBridge: 'undefined',
      settingsPush: { before: true, heard: [{ openOnCard: false, revision: 2 }, { openOnCard: true, revision: 3 }], late: 0, restored: true },
      settingsRefused: "Error invoking remote method 'aim:settings:set': Error: AIM refused this call",
      permissions: { geolocation: 'denied', notifications: 'denied', camera: 'denied', microphone: 'denied', 'clipboard-read': 'denied' }, notificationPermission: 'denied', directoryPicker: 'function', tools,
    },
    processes: [{ pid: 100, type: 'Browser', sandboxed: false }, { pid: 101, type: 'Tab', sandboxed: true }],
    probes: {
      finished: true, foreign: [], truncated: false, steps: [], outcomes: Object.fromEntries(['fetch', 'image', 'events', 'api', 'hop', 'localhost', 'port'].map((kind) => [kind, 'ok'])),
      hits: [
        { server: 'origin', path: '/redirect', kind: 'fetch', header: true, host: '127.0.0.1:1' }, { server: 'origin', path: '/redirect', kind: 'image', header: true, host: '127.0.0.1:1' },
        { server: 'origin', path: '/redirect', kind: 'events', header: true, host: '127.0.0.1:1' }, { server: 'origin', path: '/api', kind: 'api', header: true, host: '127.0.0.1:1' },
        { server: 'origin', path: '/hop', kind: 'hop', header: true, host: '127.0.0.1:1' }, { server: 'origin', path: '/api', kind: 'hop', header: true, host: '127.0.0.1:1' },
        { server: 'origin', path: '/api', kind: 'localhost', header: false, host: 'localhost:1' }, { server: 'echo', path: '/api', kind: 'port', header: false, host: '127.0.0.1:2' },
      ],
    },
    menuIsNull: true,
    windowTitle: 'AIM',
    savedSettingsFile: { name: 'aim-settings-2026-12-29.json', bytes: 812 },
    inputs: { delivered: ['f5', 'ctrl+r', 'ctrl+shift+i'], devToolsOpened: false, loadsBefore: 2, loadsAfter: 2, loadStartsBefore: 1, loadStartsAfter: 1 },
    contextMenu: { at: [470, 470], popups: [['Back', 'Forward', 'Reload']], clicks: [0], menuMs: [40], under: [{ element: { tag: 'DIV', id: 'root', className: 'page', editable: false, link: false }, viewport: [1280, 721], visibility: 'visible', focused: true, ready: 'complete', selection: 0 }], events: [], popupErrors: [], raisedBy: 1 },
    navigation: {
      actions: [
        { name: 'location to an https address', opened: ['https://example.com/aim-smoke-location'], events: [{ event: 'will-frame-navigate', url: 'https://example.com/aim-smoke-location' }], url: `${run.origin}/` },
        { name: 'window.open of an https address', opened: ['https://example.com/aim-smoke-open'], events: [], url: `${run.origin}/` },
        { name: 'a form posted to another origin', opened: ['https://example.com/aim-smoke-post'], events: [{ event: 'will-frame-navigate', url: 'https://example.com/aim-smoke-post' }], url: `${run.origin}/` },
        { name: 'an iframe of another origin', opened: [], events: [{ event: 'will-frame-navigate', url: 'https://example.com/aim-smoke-frame' }], url: `${run.origin}/` },
      ],
      events: [],
    },
    openedExternal: ['https://example.com/aim-smoke-location', 'https://example.com/aim-smoke-open', 'https://example.com/aim-smoke-post'], secondInstances: 0, errors: [], ...over,
  };
}

/** What Chromium prints in the output of a start that finds the profile's single-instance lock held (as read on the Jenkins Windows agent). */
const REFUSED_LOCK_LINE = String.raw`[3184:1127/144041.394:ERROR:chrome\browser\process_singleton_win.cc:316] Lock file can not be created: The process cannot access the file because it is being used by another process. (0x20)`;

/**
 * A world in which the app is a few records in a list: starting it adds the shell, a window process, the supervisor, the worker and the web; `--quit` removes them; a kill
 * removes the shell and its window at once and the supervisor's tree OLD_STOP_MS later (a stop in order takes its time: the clock only moves when something waits; `survivors` keeps it for ever). `fail` names the step that goes wrong. Every call is recorded in `calls`.
 */
function fakeWorld(fail = {}) {
  const calls = [];
  /** The bound each launch was given: [run, what, limit]. */
  const limits = [];
  /** The pids each read of the sampler asked about, and how many times Defender was asked. */
  const sampled = [];
  const held = [];
  const defenderAsked = { count: 0 };
  const logLines = [];
  const procs = [{ pid: 1, ppid: 0, name: 'node.exe', started: '0' }];
  let clock = 0;
  let nextPid = 100;
  let live;
  /** The pid of the stand-in made last, and how many were made. */
  let standin = 0;
  let standins = 0;
  /** How many bare `--quit` launches (nothing running) the run has made: the first is the cold start. */
  let bareQuits = 0;
  const runs = new Map();
  let interrupted = false;
  const OWN = 1;
  /** What the app of the main run said on its own output, and the tree of a killed shell that is still stopping (its pids, and when they are gone). */
  let mainOutput = '';
  let stopping;
  /** The shell killed outright that the process listing still shows: its pids, and when it leaves the listing (`at` undefined: never). The listing is not what the lock depends on: see `exiting`. */
  let lingering;
  /** The killed shell's exit, not yet seen: its process record and when it is seen (`at` undefined: never). A start made before that finds the profile's lock held: it says so, waits, and takes the lock at the exit. */
  let exiting;
  /** The `AIM.exe --quit` launch that was started and not waited for: the record the script was given. */
  let quitProc;
  /** The start that found the lock held and waits for it: its process record, its pid, when it was refused and its run (the lock is taken in `settle`, once the holder's exit is seen). */
  let waitingStart;
  let killedAtClock = 0;
  /** The big card's job: 'copying' (a `.part` is in the import folder, the job runs), 'idle' (plugged, nothing begins, the job runs), 'stopped' (the quit was made: the job ends as the fake says). */
  let bigJob = 'none';
  /** What `removeBigCard` was given as the part of the copy (one entry for each call). */
  const removedPart = [];
  /** The app's web answers (true), or has been stopped by a quit that nothing started again yet (false): a read of it then fails as undici's does, `fetch failed` with the refused connection as its cause. `fail.webStaysUp` keeps it answering (the world as it was). */
  let webUp = true;
  /** The reads of the web that were refused because it was stopped (`readFails`: a read of that name always fails, as one that meets a dead web would). */
  const refusedReads = [];
  const reachWeb = (name) => {
    const refused = (webUp || fail.webStaysUp === true) && fail.readFails !== name;
    if (refused) return Promise.resolve();
    refusedReads.push(name);
    return Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8123'), { code: 'ECONNREFUSED' }) }));
  };
  const OLD_STOP_MS = 8000;
  /** The origin every read of the web of a run was made on (`[run name, origin]`): after the restart moved to another port, no read of the main run may use the first start's. */
  const readOrigins = [];
  /** The web port the restart serves when it steps around the old web (`fail.restartWebPort`): its shell file says it, and desktop.json records the pair unless `fail.settingsStale` leaves the old one. */
  const isRestart = (run) => run.name === 'main' && fail.restartWebPort !== undefined && run.fakeDir === run.noDevicesDir;
  /** Whether the old run's worker still held the config folder's lock when the restart's worker came (the old supervisor was still stopping; `oldWorkerEndedFirst`: it had ended, though the old servers still run and are listed). */
  let restartMetHeldLock = false;
  const remove = (pids) => { for (const pid of pids) { const at = procs.findIndex((p) => p.pid === pid); if (at !== -1) procs.splice(at, 1); } };
  /** The exit of the holder of the lock is seen: its record gets its code (a kill ends with 1, an orderly quit with 0). */
  const endExiting = () => {
    exiting.proc.result = { code: exiting.code ?? 1, signal: null };
    exiting = undefined;
  };
  const settle = () => {
    if (stopping !== undefined && clock >= stopping.at) {
      remove(stopping.pids);
      stopping = undefined;
    }
    if (lingering?.at !== undefined && clock >= lingering.at) {
      remove(lingering.pids);
      lingering = undefined;
    }
    if (exiting?.at !== undefined && clock >= exiting.at) endExiting();
    if (waitingStart !== undefined && exiting === undefined && fail.restartNeverGains !== true) takeLock();
    // `lockFreeAfterMs`: the lock is free that long after the kill, although the killed shell's exit is seen later (on the agent: the lock taken after 9 s, the exit seen after 44 s).
    else if (waitingStart !== undefined && fail.lockFreeAfterMs !== undefined && clock >= killedAtClock + fail.lockFreeAfterMs) takeLock();
  };
  /**
   * How the FIRST killed shell ends, by the world's options: `shellLingersMs`: its exit is seen, and it leaves the listing, that long after the kill; `listedAfterExitMs`: the listing outlives the exit by that much;
   * `shellStays`: the exit is never seen and the shell stays listed; `exitNeverSeen`: the exit is never seen and the shell is not listed. None of them: both at once.
   */
  const endShell = (shell) => {
    killedAtClock = clock;
    const exitIn = fail.shellLingersMs ?? 0;
    const listedIn = exitIn + (fail.listedAfterExitMs ?? 0);
    if (fail.shellStays === true || fail.exitNeverSeen === true) exiting = { proc: live.proc, at: undefined };
    else if (exitIn > 0) exiting = { proc: live.proc, at: clock + exitIn };
    if (fail.shellStays === true) lingering = { pids: shell, at: undefined };
    else if (listedIn > 0 && fail.exitNeverSeen !== true) lingering = { pids: shell, at: clock + listedIn };
    else remove(shell);
  };
  /** The app's processes of a start that has the lock (`proc` is the record the start was given). */
  const launched = (run, proc) => {
    webUp = true;
    // The restart's (the third start of the main run) worker meets the old run's lock held when the old supervisor still stops: the order of the two lines in AIM's log (`killPhaseLog`).
    if (run.name === 'main' && calls.filter((c) => c === 'start main').length === 3) restartMetHeldLock = fail.oldWorkerEndedFirst === true ? false : stopping !== undefined;
    // A start made while the old supervisor still stops waits for it, and says so.
    if (run.name === 'main' && stopping !== undefined && fail.noWait !== true) {
      mainOutput += `${PREVIOUS_RUN_WAITING_LINE}\n`;
      if (fail.noFreeLine !== true) mainOutput += `${previousRunStoppedLine(fail.waitedMs ?? 6400)}\n`;
    }
    const base = proc.pid;
    const mine = [
      { pid: base, ppid: OWN, name: 'AIM.exe', started: String(base) },
      { pid: base + 1, ppid: base, name: 'AIM.exe', started: String(base) },
      { pid: base + 2, ppid: base, name: 'node.exe', started: String(base) },
      { pid: base + 3, ppid: base + 2, name: 'node.exe', started: String(base) },
      { pid: base + 4, ppid: base + 2, name: 'node.exe', started: String(base) },
    ];
    procs.push(...mine);
    live = { proc, run, base };
  };
  /** The start that waited for the lock takes it: the holder's exit has been seen (`gained`: the line it says, unless the case wants it missing). */
  const takeLock = () => {
    const held = waitingStart;
    waitingStart = undefined;
    if (fail.noGainedLine !== true) mainOutput += `${launchWaitLine({ kind: 'gained', waitedMs: clock - held.at })}\n`;
    launched(held.run, held.proc);
  };
  /** What a start says when the profile's lock is held: it was refused (`restartSays`: what else it said) and, unless the case wants it missing, that it waits. */
  const refusedSays = () => {
    const more = (fail.restartSays ?? []).map((line) => `${line}\n`).join('');
    const waits = fail.noWaitingLine === true ? '' : `${launchWaitLine({ kind: 'waiting' })}\n`;
    return `${LOCK_REFUSED_LINE}\n${more}${waits}`;
  };
  const start = (run) => {
    settle();
    const proc = { pid: nextPid, result: undefined };
    nextPid += 10;
    if (run.name === 'main' && fail.noStartSmokeLine !== true) mainOutput += `aim smoke: AIM_DESKTOP_SMOKE is set: this run writes ${run.shellFile} and opens no link of the page in the system's browser\n`;
    // A start made before the killed shell's exit is seen meets the profile's lock held: it says it was refused and waits, and takes the lock when the shell has exited (`settle`).
    if (run.name === 'main' && exiting !== undefined) {
      mainOutput += refusedSays();
      waitingStart = { proc, run, at: clock };
      return proc;
    }
    launched(run, proc);
    return proc;
  };
  const inspection = () => ({
    secretFound: true,
    processes: procs.filter((p) => p.pid >= 100).map((p) => {
      const holds = p.pid === live.base + 2 || p.pid === live.base + 4;
      const program = p.name === 'AIM.exe' ? APP + '\\AIM.exe' : path.join(APP, 'resources', 'aim', 'node', 'node.exe');
      return {
        pid: p.pid, name: p.name, path: program, commandLine: world.platform === 'win32' ? `"${program}"` : program, readable: true, error: undefined, holdsSecretVariable: holds, secretInVariables: holds ? ['AIM_DESKTOP_SECRET'] : [], secretInCommandLine: false,
      };
    }),
  });
  /**
   * How long a launch takes on this world's machine (`coldMs`: the FIRST bare --quit of the run, a cold start; `bareMs`: every later bare --quit, warm, and the cold one's default; `impostorQuitMs`: the quit of the
   * impostor run's app; `secondMs`: the second launch). A launch that takes longer than its bound is cut: no exit.
   */
  const launchMs = (what, run, hadApp) => {
    if (what === 'quit' && !hadApp) {
      bareQuits += 1;
      return bareQuits === 1 ? (fail.coldMs ?? fail.bareMs ?? 12) : (fail.bareMs ?? 12);
    }
    if (what === 'quit' && run.name === 'impostor') return fail.impostorQuitMs ?? 12;
    return what === 'second' ? (fail.secondMs ?? 12) : 12;
  };
  /** The supervisor's log of a right run (`noQuitStopLine`: the line that says the stop began is not there once `AIM.exe --quit` was started and not waited for). */
  const standardLog = () => [
    'Created the import folder ' + (runs.get('main')?.importDir ?? ''), fail.workerLine ?? 'aim v1.19.0 starting', 'start: stop: the line "stop" on stdin', 'start: stop: stdin closed: the parent is gone', 'start: stop: the worker took the stop request (5 ms)', ...(fail.noStopCount === true ? [] : [`start: stop: every child has ended (${fail.quitStopMs ?? OLD_STOP_MS} ms); letting the helper's job go, exit 0`]), 'start: stopped, exit 0',
  ].filter((line) => !(fail.noQuitStopLine === true && calls.includes('start quit') && line.includes('the line "stop" on stdin')));
  /**
   * The supervisor's log as the kill run reads it (the restart's part of it, and the part before): the old stop's lines, the old worker's end line and the restart's first line (Next's banner: information only), and,
   * when the restart's worker met the lock held (`restartMetHeldLock`), the worker's refusal (the worker starts first: its refusal comes before the banner, and the old worker ends after both). `noOldWorkerLine`,
   * `noRestartBanner` and `noRefusalLine` leave one of them out.
   */
  const killPhaseLog = () => {
    const ended = fail.noOldWorkerLine === true ? [] : ['start: stop: the worker exited with 0 (1315 ms)'];
    const banner = fail.noRestartBanner === true ? [] : ['▲ Next.js 16.4.5', '- Local:         http://127.0.0.1:8123'];
    const refusal = fail.noRefusalLine === true ? [] : [new AlreadyRunning(21_392).message];
    const mid = restartMetHeldLock ? [...refusal, ...banner, ...ended] : [...ended, ...banner];
    const lines = standardLog();
    const at = lines.findIndex((l) => l.includes('the worker took the stop request'));
    return [...lines.slice(0, at + 1), ...mid, ...lines.slice(at + 1)].join('\n');
  };
  const inKillPhase = () => calls.some((c) => c.startsWith('kill ')) && !calls.includes('unplug');
  /** A `--quit` ends the app that runs (its processes are gone and the shell's exit is seen). */
  const quitLiveApp = () => {
    if (live?.proc.result !== undefined || !procs.some((p) => p.pid >= 100)) return;
    remove(procs.filter((p) => p.pid >= 100).map((p) => p.pid));
    live.proc.result = { code: fail.exitCode ?? 0, signal: null };
  };
  /** As the real world does, each launch is told a shell file of its own (never the run's, which only the run's app writes), numbered over the whole run. */
  let launchCount = 0;
  /** `relaunchHangs: n`: the first n launches made while AIM stops are cut at their bound with nothing printed (a launch that never reached the app); `relaunchWroteFile` gives each of them a shell file, `oldAimEndsFirst` ends the old AIM before the bound. */
  let hangsLeft = fail.relaunchHangs ?? 0;
  /** The shell files that exist (`exists`). */
  const shellFiles = new Set();
  /** What a launch that ended (or was cut at its bound) came to: its code, its time, what smoke mode said, and the file it was told. */
  const outcomeOf = (what, run, limit, took) => {
    launchCount += 1;
    const reportFile = path.join(run.workDir, `shell-launch-${launchCount}.json`);
    if (what === 'second' && calls.includes('start quit') && hangsLeft > 0) {
      hangsLeft -= 1;
      if (fail.relaunchWroteFile === true) shellFiles.add(reportFile);
      if (fail.oldAimEndsFirst === true && exiting !== undefined) {
        clock = Math.max(clock, exiting.at);
        settle();
      }
      const tree = [`its shell file shell-launch-${launchCount}.json is ${shellFiles.has(reportFile) ? 'there' : 'not there'}`, `pid ${1000 + launchCount}, parent 21, in an uninterruptible wait (D), waiting in folio_wait_bit_common, alive 20.0 s: AIM.AppImage`];
      return { code: null, ms: limit, output: '', smokeLines: [], engineLines: [], timedOut: true, reportFile, tree };
    }
    const told = fail.otherFile === 'the app\'s' ? run.shellFile : (fail.otherFile ?? reportFile);
    const says = fail.noSmokeLine ? [] : [`aim smoke: AIM_DESKTOP_SMOKE is set: this run writes ${told} and opens no link of the page in the system's browser`];
    const timedOut = took > limit;
    const during = what === 'second' && calls.includes('start quit') ? ' during quit' : '';
    return { code: timedOut ? null : (fail[`launch ${what}${during}`] ?? 0), ms: Math.min(took, limit), output: '', smokeLines: fail.twoSmokeLines ? [...says, ...says] : [...says, ...lockLines(what)], engineLines: fail.engineLines ?? [], timedOut, reportFile };
  };
  /** What a launch says of the single-instance lock: one made while a live AIM runs is refused it and acknowledged by that AIM (`secondLines`: what it said instead). */
  const lockLines = (what) => {
    if (what !== 'second') return [];
    const said = calls.includes('start quit') ? fail.quitSecondLines : fail.secondLines;
    return said ?? [LOCK_REFUSED_LINE, launchWaitLine({ kind: 'acknowledged' })];
  };
  const world = {
    platform: 'win32',
    ownPid: OWN,
    log: (line) => logLines.push(line),
    now: () => {
      settle();
      return clock;
    },
    stoppingNow: () => stopping !== undefined,
    sleep: (ms) => { clock += ms; return Promise.resolve(); },
    interrupted: () => interrupted,
    pathProblems: () => fail.path ?? [],
    build: () => { calls.push('build'); if (fail.build) throw new Error('build:desktop --dir exited 1'); return Promise.resolve(fail.buildText ?? "build-desktop: the layout is right (17 files, the shell's archive, the tools, no link)"); },
    prepare: () => { calls.push('prepare'); },
    setup: (name) => { const run = runPaths({ name, appDir: APP, webPort: 8123 + runs.size * 2, workerPort: 8124 + runs.size * 2, version: '1.19.0' }); runs.set(name, run); return run; },
    start: (run) => {
      calls.push(`start ${run.name}`);
      // A stand-in that already holds the port when the app starts is ended by the shell before it steps around the port.
      if (run.name === 'leftover-start' && fail.standinSurvives !== true) remove([standin]);
      return start(run);
    },
    report: (run) => {
      if (fail.noReport || waitingStart !== undefined) return undefined;
      if (run.name === 'impostor') {
        const failed = `file:///C:/x/failed.html?reason=${encodeURIComponent(fail.reason ?? portTakenText(run.webPort, [{ pid: OWN, name: 'node.exe' }]))}`;
        return shellFile(run, { stage: 'starting', loads: ['file:///C:/x/starting.html', failed], shellPages: [{ url: 'file:///C:/x/starting.html', bridge: 'undefined', shown: 'Starting AIM…' }, { url: failed, bridge: 'undefined', shown: fail.reason ?? portTakenText(run.webPort, [{ pid: OWN, name: 'node.exe' }]) }], page: undefined });
      }
      if (isRestart(run) && calls.filter((c) => c === 'start main').length >= 3) return shellFile({ ...run, origin: `http://127.0.0.1:${fail.restartWebPort}` }, { secondInstances: calls.filter((c) => c === 'launch second').length, ...(fail.report ?? {}) });
      return shellFile(run, { secondInstances: calls.filter((c) => c === 'launch second').length, ...(fail.report ?? {}), ...(run.name === 'read-only' ? (fail.readOnlyReport ?? {}) : {}) });
    },
    removeReport: () => {},
    exists: (file) => shellFiles.has(file),
    list: () => {
      settle();
      return Promise.resolve(procs.map((p) => ({ ...p })));
    },
    lockPid: () => Promise.resolve(live.base + 3),
    lockHolder: () => Promise.resolve(procs.some((p) => p.pid === live.base + 3) ? { pid: live.base + 3 } : {}),
    pidAlive: (pid) => procs.some((p) => p.pid === pid),
    inspect: () => {
      calls.push('inspect');
      const own = { pid: live.base, className: 'Chrome_WidgetWin_1', title: 'AIM' };
      const late = fail.windowAfter !== undefined && calls.filter((c) => c === 'inspect').length > fail.windowAfter;
      return Promise.resolve({ ...inspection(), windows: fail.windows ?? (fail.windowAfter === undefined || late ? [own] : []) });
    },
    commandLine: (pid) => Promise.resolve(procs.find((p) => p.pid === pid)?.line ?? ''),
    kill: (pid) => {
      calls.push(`kill ${pid}`);
      const family = procs.filter((p) => p.pid >= pid && p.pid < pid + 10).map((p) => p.pid);
      const shell = [pid, pid + 1];
      if (fail.survivors === true) remove([pid]);
      else if (fail.fastStop === true && calls.filter((c) => c.startsWith('kill ')).length > 1) remove(family);
      else {
        const firstKill = calls.filter((c) => c.startsWith('kill ')).length === 1;
        if (firstKill) endShell(shell);
        else remove(shell);
        // `workerEnded`: the old worker of the quit right after a kill has released the lock and ended; the rest of the old server still stops.
        const ended = !firstKill && fail.workerEnded === true ? [pid + 3] : [];
        remove(ended);
        const rest = family.filter((p) => !shell.includes(p) && !ended.includes(p));
        stopping = rest.length === 0 ? undefined : { pids: rest, at: clock + (fail.oldStopMs ?? OLD_STOP_MS) };
      }
      if (exiting === undefined || exiting.proc !== live.proc) live.proc.result = { code: 1, signal: null };
      return Promise.resolve();
    },
    launch: (run, args, limit, extraEnv) => {
      const what = args.length === 0 ? 'second' : args[0].slice(2);
      calls.push(extraEnv === undefined ? `launch ${what}` : `launch ${what} hostile`);
      limits.push([run.name, what, limit]);
      // `--quit` waits for the old server of a killed app (the config folder's lock) unless the world says it answers at once.
      // The wait for the old server happens while the launch runs, not when it is called: a listing taken meanwhile still sees the old tree.
      const waited = what === 'quit' && stopping !== undefined && fail.quitEarly !== true;
      const hadApp = procs.some((p) => p.pid >= 100);
      const took = launchMs(what, run, hadApp);
      const bareAt = bareQuits;
      if (what === 'quit') quitLiveApp();
      if (what === 'second' && fail.newServer) procs.push({ pid: 999, ppid: live.base, name: 'node.exe', started: String(live.base + 2000) });
      return Promise.resolve().then(() => {
        if (waited && stopping !== undefined) {
          clock = Math.max(clock, stopping.at);
          settle();
        }
        const outcome = outcomeOf(what, run, limit, took);
        // `bareResults[n]`: what the n-th bare `--quit` of the run (nothing running) really came to, over the above (the first is the cold launch, the second the hostile one, a third the one asked once more).
        return what === 'quit' && !hadApp ? { ...outcome, ...(fail.bareResults ?? [])[bareAt - 1] } : outcome;
      });
    },
    // Windows has no runtime and no unpacked app: the launch made while AIM stops is the run's program like every launch, and nothing is read of an environment.
    runtimeVariables: () => { throw new Error('the Windows smoke reads no runtime variables'); },
    launchUnpacked: () => { throw new Error('the Windows smoke launches no unpacked app'); },
    startQuit: () => {
      calls.push('start quit');
      webUp = false;
      if (bigJob !== 'none') bigJob = 'stopped';
      const at = clock + (fail.quitStopMs ?? OLD_STOP_MS);
      const family = procs.filter((p) => p.pid >= live.base && p.pid < live.base + 10 && !(fail.quitLeaves === true && p.pid === live.base + 2)).map((p) => p.pid);
      stopping = { pids: family, at };
      exiting = { proc: live.proc, at, code: fail.quitExitCode ?? 0 };
      quitProc = { pid: nextPid, result: undefined };
      nextPid += 10;
      return quitProc;
    },
    runSmoke: () => { calls.push('smoke'); return Promise.resolve(fail.smoke ?? 0); },
    makeLongClip: () => { calls.push('clip'); },
    plugLongCard: () => {
      calls.push('plug');
      if (fail.noEncode !== true && !(fail.noThirdEncode === true && calls.filter((c) => c === 'plug').length > 1)) procs.push({ pid: live.base + 6, ppid: live.base + 3, name: 'ffmpeg.exe', started: String(live.base + 1000), line: 'ffmpeg -c:v libx264 LONG0001.MP4 out.mp4' });
    },
    removeLongCard: () => { calls.push('unplug'); },
    plugBigCard: () => {
      calls.push('plug big');
      bigJob = fail.noCopy === true || fail.bigJobFails !== undefined ? 'idle' : 'copying';
    },
    removeBigCard: (run, part) => { calls.push('unplug big'); removedPart.push(part); },
    logSize: () => Promise.resolve(0),
    anonymousState: () => reachWeb('state').then(() => fail.anonymous ?? 401),
    roamingEntries: () => fail.roaming ?? [],
    fuses: () => Promise.resolve(fail.fuses ?? [{ 0: 48, 5: 49 }, { RunAsNode: 0, OnlyLoadAppFromAsar: 5 }, { runAsNode: false, onlyLoadAppFromAsar: true }]),
    readLog: (run) => {
      // `restartLogUnreadable`: the read of the restart's own part of the log fails (the restart's run is the main run with no card folder).
      if (fail.restartLogUnreadable === true && inKillPhase() && run.fakeDir === run.noDevicesDir) return Promise.reject(new Error('EBUSY: the log is locked'));
      // `restartLogEmpty`: the restart's own part holds nothing (the file was truncated or the read came back empty).
      if (fail.restartLogEmpty === true && inKillPhase() && run.fakeDir === run.noDevicesDir) return Promise.resolve('');
      return Promise.resolve((fail.thirdLog !== undefined && calls.filter((c) => c === 'start main').length === 3 ? fail.thirdLog : undefined) ?? (fail.killLog !== undefined && inKillPhase() ? fail.killLog : undefined) ?? fail.log ?? (inKillPhase() ? killPhaseLog() : standardLog().join('\n')));
    },
    jobs: async (run) => {
      readOrigins.push([run?.name, run?.origin]);
      await reachWeb('jobs');
      const killed = fail.jobs ?? [{ id: 7, volume_id: 'fake-long', status: 'failed', message: fail.jobMessage ?? 'interrupted' }];
      const ended = bigJob === 'stopped' || fail.bigJobFails !== undefined;
      const endedStatus = fail.bigJobFails === undefined ? (fail.relaunchJobStatus ?? 'failed') : 'failed';
      const endedMessage = fail.bigJobFails ?? fail.relaunchJobMessage ?? 'interrupted';
      const stopped = calls.includes('plug big') ? [{ id: 8, volume_id: 'fake-big', status: ended ? endedStatus : 'running', message: ended ? endedMessage : null }] : [];
      return Promise.resolve([...stopped, ...killed]);
    },
    visit: (run, paths) => (readOrigins.push([run?.name, run?.origin]), reachWeb('visit')).then(() => paths.map((p) => ({ path: p, status: fail.visit ?? 200, html: true }))),
    partFiles: () => Promise.resolve(fail.parts ?? (bigJob === 'copying' ? [path.join(APP, 'import', '.BIG00001.JPG.0123456789ab.part')] : [])),
    ownName: 'node.exe',
    placeImpostor: () => Promise.resolve(fail.impostorLate !== true),
    impostorRequests: () => fail.impostorRequests ?? [{ method: 'GET', url: '/api/health', header: false }],
    impostorListening: () => fail.impostorEnded !== true,
    startStandin: (run) => {
      calls.push('start standin');
      standin = 777 + standins++;
      procs.push({ pid: standin, ppid: 0, name: 'node.exe', started: String(standin) });
      return Promise.resolve({ pid: standin, path: run.node });
    },
    holdStandin: () => {
      calls.push('hold standin');
      return Promise.resolve(fail.standinCannotHold !== true);
    },
    placeStandin: () => {
      calls.push('place standin');
      if (fail.standinSurvives !== true) remove([standin]);
      return Promise.resolve(fail.standinLate !== true);
    },
    readSettings: (run) => {
      if (run.name === 'main' && fail.restartWebPort !== undefined && fail.settingsStale !== true && calls.filter((c) => c === 'start main').length >= 3) return Promise.resolve(JSON.stringify({ webPort: fail.restartWebPort, workerPort: fail.restartWebPort + 1 }));
      const moved = fail.portMoved === true && calls.includes(`start ${run.name}`);
      return Promise.resolve(JSON.stringify({ webPort: run.webPort + (moved ? 2 : 0), workerPort: run.workerPort + (moved ? 2 : 0) }));
    },
    appOutput: (run) => {
      if (run.name === 'main') return Promise.resolve(mainOutput);
      return Promise.resolve(fail.noEndedLine === true ? 'nothing said' : `aim: ended a leftover AIM that held port ${run.webPort}: process ${standin} (${run.node})`);
    },
    stopStandin: () => { calls.push('stop standin'); },
    stopImpostor: () => { calls.push('stop impostor'); },
    makeReadOnly: () => { calls.push('read-only'); },
    manifest: () => Promise.resolve(new Map(fail.changed === true && calls.includes('read-only') && calls.includes('writable') ? [['x', '1:2']] : [['x', '1:1']])),
    restoreWritable: () => { calls.push('writable'); },
    leftovers: () => Promise.resolve([...(fail.noCanary ? [] : procs.filter((p) => p.pid >= 100 && p.name === 'AIM.exe').map((p) => ({ pid: p.pid, name: p.name, path: p.name }))), ...(calls.some((c) => c.startsWith('start ')) ? (fail.stray ?? []) : [])]),
    endProcess: (pid) => {
      calls.push(`end ${pid}`);
      remove([pid]);
      if (pid === quitProc?.pid) quitProc.result = { code: null, signal: 'SIGKILL' };
      return Promise.resolve();
    },
    showLog: (run) => { calls.push(`show ${run.name}`); },
    keepLogs: () => { calls.push('keep'); },
    cleanup: () => { calls.push('cleanup'); if (fail.cleanup) throw new Error('EBUSY'); },
    // What the kill run's sampler reads (Windows only). Every row of a listed process says the same counts, falling with each read; `cpuMsPerSample` is how far its CPU times move in each one; `sampleErrors` the number of
    // reads that fail first; `sampleHangs` reads that never answer; `sampleLate` reads that answer only after a macrotask (after the exit has been seen). `defender`: 'off', 'unreadable' or, by default, on.
    // A read past SAMPLE_READ_CAP stays pending: a sampler that is not stopped (its pause here is no wait at all) would otherwise ask for ever, and the case would end in a loop of promises instead of in a failed assertion.
    // `sampleHeld`: a read answers when the case lets it (`held`, the answers still out), at the case's pace.
    sample: (pids) => {
      sampled.push(pids);
      settle();
      const number = sampled.length;
      if (fail.sampleHangs === true || number > SAMPLE_READ_CAP) return new Promise(() => {});
      if (number <= (fail.sampleErrors ?? 0)) return Promise.reject(new Error('PowerShell did not answer'));
      const rows = procs.filter((p) => pids.includes(p.pid)).map((p) => ({
        pid: p.pid, started: p.started, threads: Math.max(1, 40 - 10 * number), handles: Math.max(50, 1000 - 200 * number), kernel: 5_000_000 + number * (fail.cpuMsPerSample ?? 0) * 4000, user: 7_000_000 + number * (fail.cpuMsPerSample ?? 0) * 6000, workingSet: 1, name: p.name,
      }));
      if (fail.sampleHeld === true) return new Promise((resolve) => { held.push(() => resolve(rows)); });
      return fail.sampleLate === true ? sleepMs(0).then(() => rows) : Promise.resolve(rows);
    },
    // The pause between two reads must not move the world's clock, which the run's own waits (and the old tree's stop) are measured on: here it is no wait at all, and the reads follow each other until they are finished.
    sampleSleep: () => Promise.resolve(),
    defender: () => {
      defenderAsked.count += 1;
      if (fail.defender === 'unreadable') return Promise.reject(new Error('Get-MpComputerStatus : not available'));
      return Promise.resolve({ realTime: fail.defender !== 'off', tamper: 'True' });
    },
    interrupt: () => { interrupted = true; },
    procs,
  };
  world.removedPart = removedPart;
  world.refusedReads = refusedReads;
  return { world, calls, logLines, limits, sampled, held, defenderAsked, readOrigins };
}

describe('runApp', () => {
  it('is red for a right click that raised no menu and for a menu with an item that is not the window\'s own, and green for a menu', async () => {
    const none = fakeWorld({ report: { contextMenu: { at: [470, 470], popups: [] } } });
    assert.equal(await runApp(none.world), 1);
    assert.match(none.logLines.find((l) => l.includes('FAILED')), /menus the right click raised: expected at least one menu, observed 0/);
    assert.ok(none.logLines.every((l) => !l.includes('NOT OBSERVED')), none.logLines.join('\n'));
    const stray = fakeWorld({ report: { contextMenu: { at: [470, 470], popups: [['Back', 'Inspect']] } } });
    assert.equal(await runApp(stray.world), 1);
    assert.match(stray.logLines.find((l) => l.includes('FAILED')), /items in the right-click menu: expected only/);
    const seen = fakeWorld();
    assert.equal(await runApp(seen.world), 0, seen.logLines.join('\n'));
    // Judged apart (`later`), not the end of the run: both red runs take every step the green one takes (a red run also shows and keeps what it saw, before the clean-up).
    const steps = (calls) => calls.filter((c) => !c.startsWith('show ') && c !== 'keep');
    assert.deepEqual(steps(none.calls), seen.calls);
    assert.deepEqual(steps(stray.calls), seen.calls);
  });

  it('says on one line that the processes are all programs of the app\'s folder, then, after a semicolon, that its supervisor, worker and web run the folder\'s own Node', async () => {
    const seen = fakeWorld();
    assert.equal(await runApp(seen.world), 0, seen.logLines.join('\n'));
    assert.ok(seen.logLines.some((l) => l.includes(' processes, all programs of ') && l.includes('; the supervisor, the worker and the web run its own Node; the secret is in the environment of the supervisor (') && /\) and the web \(\d+\) only/.test(l)), seen.logLines.join('\n'));
  });

  it('prints when the first menu came on a green run too, and says what was recorded on a red one (the clicks, the point, the page)', async () => {
    const seen = fakeWorld();
    assert.equal(await runApp(seen.world), 0, seen.logLines.join('\n'));
    assert.ok(seen.logLines.includes('preflight:app: the right-click: the first menu came 40 ms after the click (1 click sent)'), seen.logLines.join('\n'));
    const slow = fakeWorld({ report: { contextMenu: { at: [470, 470], popups: [['Reload']], clicks: [0, 5000], menuMs: [5230], under: [{ error: 'busy' }, { error: 'busy' }], events: [5001], popupErrors: [], raisedBy: 2 } } });
    assert.equal(await runApp(slow.world), 0, slow.logLines.join('\n'));
    assert.ok(slow.logLines.includes('preflight:app: the right-click: the first menu came 5230 ms after the first click, raised by click 2 of 2 (the second was sent at 5000 ms)'), slow.logLines.join('\n'));
    const none = fakeWorld({ report: { contextMenu: { at: [470, 470], popups: [], clicks: [0, 5000], menuMs: [], under: [{ error: 'busy' }, { error: 'busy' }], events: [], popupErrors: ['no template'] } } });
    assert.equal(await runApp(none.world), 1);
    assert.ok(none.logLines.includes('preflight:app: the right-click: no menu came'), none.logLines.join('\n'));
    assert.match(none.logLines.find((l) => l.includes('FAILED')), /observed 0 \(2 clicks sent, at 0, 5000 ms; no menu came; the window heard no context-menu event; the menu failed: no template; before click 1, the page could not say what is at the point: busy; before click 2, the page could not say what is at the point: busy\)/);
  });

  it('passes when every step is right, in the order of the design, and cleans up', async () => {
    const { world, calls, logLines } = fakeWorld();
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.deepEqual(calls.filter((c) => !c.startsWith('end ') && c !== 'inspect'), [
      'build', 'prepare',
      'launch quit', 'launch quit hostile', 'start main', 'smoke', 'launch second', 'launch quit',
      'clip', 'start main', 'plug', 'kill 110', 'start main', 'unplug',
      'plug big', 'start quit', 'launch second', 'unplug big', 'start main',
      'plug', 'kill 140', 'launch quit',
      'read-only', 'start read-only', 'launch quit', 'writable',
      'start impostor', 'launch quit',
      'start standin', 'hold standin', 'start leftover-start', 'launch quit',
      'start standin', 'start leftover', 'place standin', 'launch quit',
      'stop impostor', 'stop standin', 'cleanup',
    ]);
    assert.match(logLines.at(-1), /^preflight:app PASSED in [\d.]+ min$/);
    assert.equal(world.procs.length, 1, 'something of the app is still listed');
  });

  it('prints the line that says the window heard its settings change, and is red when it did not', async () => {
    const good = fakeWorld();
    assert.equal(await runApp(good.world), 0, good.logLines.join('\n'));
    assert.ok(good.logLines.includes('preflight:app: the window heard its settings change (2 pushes, none after the unsubscribe)'), good.logLines.join('\n'));
    const { world, logLines } = fakeWorld();
    const report = world.report;
    world.report = (run) => {
      const shown = report(run);
      return run.name === 'main' && shown !== undefined ? { ...shown, page: { ...shown.page, settingsPush: { before: true, heard: [], late: 0, restored: true } } } : shown;
    };
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.startsWith('preflight:app: FAILED at')), /the pushes the page heard while subscribed: expected 2/);
  });

  it('names the step, the expected and the observed when the shell\'s file is wrong, shows the logs, keeps them and cleans up', async () => {
    const { world, calls, logLines } = fakeWorld({ report: { stage: 'checked', errors: [], page: undefined } });
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.startsWith('preflight:app: FAILED at'));
    assert.match(failed, /the shell's file \(the first start\):\n {2}- the app page was never asked/);
    assert.ok(calls.includes('show main') && calls.includes('keep') && calls.at(-1) === 'cleanup');
    assert.ok(calls.includes('launch quit'), 'the app was quit by the clean-up');
    assert.equal(world.procs.length, 1);
    assert.match(logLines.at(-1), /^preflight:app FAILED in [\d.]+ min$/);
  });

  it('is red when the app never writes its file within the bound, and says what the file held', async () => {
    const { world, logLines } = fakeWorld({ noReport: true });
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.startsWith('preflight:app: FAILED at'));
    assert.match(failed, new RegExp(`first start: expected the shell's file to reach the stage within ${LIMITS.startMs / 1000} s, observed no file`));
  });

  // Timed on a fast PC (two stamped runs), in ms: the slowest sample of each wait. Every bound that is not the regression guard of a product limit leaves at least 10 times that,
  // so a 2-core VM several times slower still passes; `quitEarlyExtraMs` is the guard of a product limit, and the two waits for dead processes to leave (`killGoneMs`, `goneMs`) are
  // sized on what the Windows desktop agent measured, in the case below.
  it('leaves each wait at least ten times what it took on the PC that timed it', () => {
    const measured = {
      quitMs: 3345, // --quit of the running app: the orderly stop
      quitWarmMs: 6672, // --quit with no AIM running, after the first launch (an Electron start, the install-folder listing)
      tidyQuitMs: 3345, // the same orderly quit, on a red step
      secondLaunchMs: 147,
      toldMs: 1,
      windowMs: 1848, // one inspection of the app's windows (WMI/PowerShell): each attempt of the wait costs that
      encodeMs: 6051, // plug the card -> device poll -> scan -> a visible encode
      goneMs: 902,
      quitAfterKillMs: 4251,
      failedPageMs: 1523,
      standinMs: 11,
      impostorMs: 313,
      lockMs: 1,
    };
    for (const [name, ms] of Object.entries(measured)) assert.ok(LIMITS[name] >= 10 * ms, `${name}: ${LIMITS[name]} < 10 x ${ms}`);
    assert.equal(LIMITS.encodeMs, ENCODE_LIMIT_MS, 'the same wait as the native smoke has');
  });

  // The first launch of a run is a cold start of a program that was just copied: on the Jenkins Windows agent it took 43401 ms and 43664 ms; the launches after it, 316 ms.
  it('gives the first, cold --quit 440 s: ten times the 43.7 s the Jenkins Windows agent measured for it (43.4 and 43.7 s); the warm launches that follow keep 70 s', () => {
    const coldAgentMs = 43_664;
    assert.equal(LIMITS.quitNothingMs, 440_000);
    assert.ok(LIMITS.quitNothingMs >= 10 * coldAgentMs, `${LIMITS.quitNothingMs} < 10 x ${coldAgentMs}`);
    assert.equal(LIMITS.quitWarmMs, 70_000);
    assert.ok(LIMITS.quitWarmMs >= 10 * 6672, 'ten times the slowest warm quit measured on the development PC');
    assert.ok(LIMITS.quitNothingMs > LIMITS.quitWarmMs, 'the cold start is the one that gets the room');
  });

  // Node's rmSync ignores its retry options on Windows: it fails with EPERM after no time at all, so a removal given them does not wait for an entry that stays locked. The wait is the helper's, which is tried (see remove-waiting.test.mjs).
  it('removes the smoke folders through the waiting removal for about a minute, long enough for a virus scanner reading 11,000 files, and never through rmSync with retry options', () => {
    const source = readFileSync(path.join(import.meta.dirname, 'preflight-app.mjs'), 'utf8');
    assert.match(source, /import \{ removeWaiting \} from '\.\/remove-waiting\.mjs';/);
    assert.ok(!/maxRetries|retryDelay/.test(source), 'no removal of the script is given retry options');
    assert.equal(LIMITS.rmRetries, undefined);
    assert.equal(LIMITS.rmRetryMs, undefined);
    assert.equal(REMOVAL_BOUND_MS, 60_000);
  });

  it('keeps the early quit below the old 38 s kill delay, and gives the two waits for dead processes to leave at least three times the slowest time the Windows desktop agent took', () => {
    assert.ok(LIMITS.quitEarlyExtraMs > 10_000, "above the worker's token wait (ASK_WAIT_MS)");
    assert.ok(LIMITS.quitEarlyExtraMs < 36_000, 'below what the old kill delay added to a bare start (38 s in all)');
    // After a kill, the time Windows takes to finish with the dead processes while a whole new AIM starts on the same two cores: the killed AIM.exe's exit was seen 38.8 to 54.6 s after the kill
    // and the whole tree was gone 45.9 to 61.7 s after it in fourteen builds that passed, and two builds that waited 60 s saw no exit, while the agent's host was under other load. It is not the supervisor's bound
    // (43 s): the supervisor's stop is judged from its own log, and took 10 to 17 s there.
    const slowestTreeOnTheAgentMs = 61_700;
    assert.equal(LIMITS.killGoneMs, 240_000);
    assert.ok(LIMITS.killGoneMs >= 3 * slowestTreeOnTheAgentMs, `${LIMITS.killGoneMs} < 3 x ${slowestTreeOnTheAgentMs}`);
    assert.equal(LIMITS.killGoneLinuxMs, 30_000, 'a killed tree is gone in seconds on Linux, and a process left after that is a finding');
    // After a quit, with nothing started beside it: the wait for ended processes to leave the listing took 0.9 s on the development PC and, with the read of the fuses that follows it, up to 15.9 s on the agent.
    const slowestQuietAfterAQuitOnTheAgentMs = 15_900;
    assert.equal(LIMITS.goneMs, 60_000);
    assert.ok(LIMITS.goneMs >= 3 * slowestQuietAfterAQuitOnTheAgentMs, `${LIMITS.goneMs} < 3 x ${slowestQuietAfterAQuitOnTheAgentMs}`);
  });

  it('gives every start, besides its own work, the time the shell waits for a worker that answers later than the web', () => {
    assert.equal(LIMITS.startMs, 150_000 + STATE_WAIT_MS);
    assert.equal(LIMITS.leftoverMs, 270_000 + STATE_WAIT_MS);
    assert.equal(LIMITS.afterKillStartMs, RELAUNCH_WAIT_MS + 150_000 + STATE_WAIT_MS, "the shell's own relaunch wait, then a whole start");
  });

  it('is red when the PATH given to the app holds a tool, before anything starts', async () => {
    const { world, calls, logLines } = fakeWorld({ path: ['the PATH given to the app holds ffmpeg.exe in C:\\tools'] });
    assert.equal(await runApp(world), 1);
    assert.ok(!calls.some((c) => c.startsWith('start')));
    assert.match(logLines.find((l) => l.includes('FAILED at')), /the PATH given to the app:\n {2}- the PATH given to the app holds ffmpeg\.exe/);
  });

  it('is red when the build fails: nothing starts, the folders are still cleaned', async () => {
    const { world, calls, logLines } = fakeWorld({ build: true });
    assert.equal(await runApp(world), 1);
    assert.deepEqual(calls, ['build', 'keep', 'stop impostor', 'stop standin', 'cleanup']);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /build:desktop --dir exited 1/);
  });

  it('is red when the smoke exits non-zero, and when --quit does not exit 0', async () => {
    const smoke = fakeWorld({ smoke: 1 });
    assert.equal(await runApp(smoke.world), 1);
    assert.match(smoke.logLines.find((l) => l.includes('FAILED at')), /scripts\/smoke\.mjs against the app's server, signed in as a browser: expected exit 0, observed 1/);
    const quit = fakeWorld({ 'launch quit': 3 });
    assert.equal(await runApp(quit.world), 1);
    assert.match(quit.logLines.find((l) => l.includes('FAILED at')), /--quit with no AIM running: expected exit 0 at once with no output, observed exit 3/);
  });

  it('is red when a second launch starts a second server', async () => {
    const { world, logLines } = fakeWorld({ newServer: true });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /second launch: expected the app's tree to hold three node\.exe/);
  });

  it('is red when the first instance was not told of the second launch', async () => {
    const { world, logLines } = fakeWorld({ report: { secondInstances: 0 } });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /second launch: expected the first instance to be told once within 10 s, observed 0/);
  });

  // The second launch of the running app is refused the lock and acknowledged by the running AIM: both lines are in its own output, and a red names the one that is missing.
  it('passes a second launch whose own output says it was refused the lock and acknowledged, and names those lines in the log', async () => {
    const { world, logLines } = fakeWorld();
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.ok(logLines.some((l) => /^preflight:app: second launch: exit 0 after \d+ ms, refused the lock and acknowledged by the running AIM,/.test(l)), logLines.join('\n'));
  });

  it('is red when the second launch waited for an AIM that was ending instead of being acknowledged, and names the acknowledged line and what the launch said', async () => {
    const waiting = launchWaitLine({ kind: 'waiting' });
    const { world, logLines } = fakeWorld({ secondLines: [LOCK_REFUSED_LINE, waiting] });
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.match(failed, /second launch:\n {2}- its own output: expected the acknowledged line \(the running AIM told this launch it was told: ".*"\), observed none; the launch's smoke-mode lines were 3 printed: /);
    assert.ok(failed.includes(JSON.stringify(waiting)), failed);
    assert.ok(!failed.includes('expected the lock-refused line'), 'the refused line was there');
  });

  it('is red when the second launch was not refused the lock at all, and names the refused line', async () => {
    const { world, logLines } = fakeWorld({ quitSecondLines: [] });
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.match(failed, /- its own output: expected the lock-refused line \(a live AIM holds the single-instance lock: ".*"\), observed none; the launch's smoke-mode lines were 1 printed: /);
    assert.match(failed, /- its own output: expected the acknowledged line/);
  });

  it('is red when the second launch never ended because nobody acknowledged it, and the sentence of the exit also names the missing line', async () => {
    const { world, logLines } = fakeWorld({ secondMs: LIMITS.secondLaunchMs + 1, secondLines: [LOCK_REFUSED_LINE, launchWaitLine({ kind: 'waiting' })] });
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.match(failed, /^preflight:app: FAILED at second launch: expected the second AIM\.exe to exit 0 within 20 s, observed no exit; its own output: expected the acknowledged line \(/);
  });

  it('is red when a process of the app is left after the shell was killed, naming it', async () => {
    const { world, logLines } = fakeWorld({ survivors: true });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /kill run: expected nothing of the app's \d+ processes to run 240 s after the shell was killed, observed AIM\.exe\(\d+\), node\.exe\(\d+\)/);
    assert.equal(world.procs.length, 1, 'the clean-up ended what the kill left');
  });

  it('starts the app again RIGHT AFTER the kill, while the old supervisor still stops, and the quit after the next kill waits for the old server', async () => {
    const { world, calls, logLines } = fakeWorld();
    const start = world.start;
    const startedWhileStopping = [];
    world.start = (run) => {
      startedWhileStopping.push([run.name, world.stoppingNow()]);
      return start(run);
    };
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    // The third start of the main run is the one right after the kill: the old tree was still stopping when it began; the fourth is the app started after the quit has ended the old one (the launch made while it stopped was acknowledged and started nothing).
    assert.deepEqual(startedWhileStopping.filter(([name]) => name === 'main').map(([, stopping]) => stopping), [false, false, true, false]);
    const said = logLines.find((l) => l.includes('the app started') && l.includes('after the kill'));
    assert.match(said, /all \d+ processes gone after 8\.\d s.*the app started \d+ ms after the kill, its launch found the single-instance lock free at once, waited 6400 ms for the previous run to finish stopping, and loaded http:\/\/127\.0\.0\.1:\d+\/ signed in/);
    assert.match(logLines.find((l) => l.includes('quit right after a kill')), /AIM\.exe --quit answered 0 8000 ms later .*4 of the killed app's 6 processes were still running while it waited, and none was left when it answered/);
    assert.ok(calls.indexOf('kill 140') > calls.indexOf('unplug'), 'the second kill is after the recovery');
    assert.equal(calls.filter((c) => c === 'plug').length, 2, 'the long card is plugged for the first kill and again for the second, so the old server has an encode to stop');
    assert.equal(calls.filter((c) => c === 'plug big').length, 1, 'the big card is plugged once, for the quit that must find the old AIM copying');
  });

  // The profile's single-instance lock is the killed AIM.exe's open file. The process listing is not the event that frees it: on the Windows agent the killed AIM.exe stayed listed for
  // 44.6 s and over 60 s although the supervisor had stopped in about 8.5 s. The restart is made at once, without waiting for the exit: a launch refused the lock says it waits and takes the lock again (in this
  // fake world at the exit, unless `lockFreeAfterMs` frees it earlier, as it was on the agent).
  it('starts again at once, before the killed AIM.exe has exited: the launch is refused the lock, says it waits, takes the lock at the exit, and the exit time is told', async () => {
    const { world, calls, logLines } = fakeWorld({ shellLingersMs: 2000 });
    const start = world.start;
    const startedWhileStopping = [];
    world.start = (run) => {
      startedWhileStopping.push([run.name, world.stoppingNow()]);
      return start(run);
    };
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    const said = logLines.filter((l) => l.startsWith('preflight:app: kill run: the killed AIM.exe'));
    assert.equal(said.length, 1, said.join('\n'));
    const [, pid, ms] = /^preflight:app: kill run: the killed AIM\.exe \(pid (\d+)\) exited (\d+) ms after the kill; it is no longer listed$/.exec(said[0]) ?? [];
    assert.equal(pid, '110', said[0]);
    assert.ok(Number(ms) >= 2000, `the line says ${ms} ms, and the exit came 2000 ms after the kill`);
    assert.ok(logLines.indexOf('preflight:app: start right after the kill: start') < logLines.indexOf(said[0]), 'the restart began before the exit was seen');
    assert.equal(calls.filter((c) => c === 'start main').length, 4, 'the first start, the kill run, the restart and the app started after the quit');
    // The rest of the killed tree (the supervisor and its children) was still stopping when the app started.
    assert.deepEqual(startedWhileStopping.filter(([name]) => name === 'main').map(([, stopping]) => stopping), [false, false, true, false]);
    const summary = logLines.find((l) => l.includes('the app started') && l.includes('after the kill'));
    assert.match(summary, /the app started \d+ ms after the kill, its launch was refused the single-instance lock, said it waited, and took the lock \d+ ms later, waited 6400 ms for the previous run to finish stopping, and loaded /);
  });

  it('does not wait for the process listing either: the killed AIM.exe may be listed after its exit, and the line says that it is still listed', async () => {
    const { world, logLines } = fakeWorld({ shellLingersMs: 2000, listedAfterExitMs: 5000 });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    const said = logLines.filter((l) => l.startsWith('preflight:app: kill run: the killed AIM.exe'));
    assert.equal(said.length, 1, said.join('\n'));
    assert.match(said[0], /^preflight:app: kill run: the killed AIM\.exe \(pid 110\) exited \d+ ms after the kill; it is still listed \(the listing is not what the restart waits for\)$/);
  });

  // A slow Windows: dead processes stay listed for the better part of a minute while a whole new AIM starts beside them. The wait for the exit and the wait for the tree to leave the listing both run from the kill.
  it('passes when the killed AIM.exe exit is seen 100 s after the kill, and says how long it took', async () => {
    const { world, logLines } = fakeWorld({ shellLingersMs: 100_000 });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    const said = logLines.filter((l) => l.startsWith('preflight:app: kill run: the killed AIM.exe'));
    const [, ms] = /^preflight:app: kill run: the killed AIM\.exe \(pid 110\) exited (\d+) ms after the kill/.exec(said[0]) ?? [];
    assert.ok(Number(ms) >= 100_000, said.join('\n'));
  });

  it('passes when the exit is seen 50 s after the kill and the killed AIM.exe stays in the listing 50 s longer, and the closing line says the tree took 100 s or more', async () => {
    const { world, logLines } = fakeWorld({ shellLingersMs: 50_000, listedAfterExitMs: 50_000 });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    const closing = logLines.find((l) => l.includes('the shell was killed with an encode running'));
    const [, took] = /: all \d+ processes gone after (\d+(?:\.\d)?) s/.exec(closing) ?? [];
    assert.ok(Number(took) >= 100, closing);
  });

  it('is red, naming the exit that did not come, when the killed AIM.exe has not exited after the bound, and says whether it is listed then; the restart that waits is ended by the clean-up', async () => {
    const listed = fakeWorld({ shellStays: true });
    assert.equal(await runApp(listed.world), 1);
    assert.match(listed.logLines.find((l) => l.includes('FAILED at')), /kill run: expected the killed AIM\.exe \(pid 110\) to exit within 240 s after the kill, observed no exit, and it is still listed at that moment \(Windows had not finished ending the dead process in that time; whether the new start got the profile's single-instance lock is said by its own lines, not by this exit\)/);
    assert.equal(listed.calls.filter((c) => c === 'start main').length, 3, 'the restart was made at once and waits for the lock');
    assert.equal(listed.world.procs.length, 1, 'the clean-up ended what the run left');
    const gone = fakeWorld({ exitNeverSeen: true });
    assert.equal(await runApp(gone.world), 1);
    assert.match(gone.logLines.find((l) => l.includes('FAILED at')), /kill run: expected the killed AIM\.exe \(pid 110\) to exit within 240 s after the kill, observed no exit, and it is not listed at that moment \(Windows had not finished ending the dead process in that time/);
    assert.equal(gone.calls.filter((c) => c === 'start main').length, 3, 'the restart was made at once and waits for the lock');
  });

  // What the restart's own output must show (the smoke-mode lines of a refused launch): the lock was free at once and it said nothing of it, or it said it was refused, waited, and took the lock.
  const slowExit = { shellLingersMs: 2000 };
  const restartProblem = (what) => new RegExp(`start right after the kill: the lock wait:\\n {2}- its own output: expected ${what}`);

  it('is red when the restart was refused the lock and did not say it waited, naming the waiting line and what the launch said', async () => {
    const { world, logLines } = fakeWorld({ ...slowExit, noWaitingLine: true });
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.match(failed, restartProblem(String.raw`the waiting line after the lock-refused line \(no running AIM acknowledged this launch\), observed none; the launch's last output lines: `));
    assert.ok(failed.includes(JSON.stringify(LOCK_REFUSED_LINE)), 'the refused line is quoted');
  });

  it('is red when the restart said it waited and never said it took the lock, naming the lock-taken line', async () => {
    const { world, logLines } = fakeWorld({ ...slowExit, noGainedLine: true });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), restartProblem(String.raw`the lock-taken line after the waiting line \(the old AIM ended and this launch took the lock\), observed none; the launch's last output lines: `));
  });

  it('is red when the restart was acknowledged by a running AIM (a killed AIM writes no acknowledgement)', async () => {
    const { world, logLines } = fakeWorld({ ...slowExit, restartSays: [launchWaitLine({ kind: 'acknowledged' })] });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), restartProblem(String.raw`no acknowledgement from a running AIM \(the AIM that held the lock was killed or stopping and writes none\), observed the line "aim smoke: the single-instance lock was refused and the running AIM acknowledged`));
  });

  it('is red when the restart waits for a lock it never takes, and says which line was missing instead of only that the shell wrote no file', async () => {
    const { world, logLines } = fakeWorld({ ...slowExit, restartNeverGains: true });
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.match(failed, new RegExp(`start right after the kill: expected the shell's file to reach the stage within ${LIMITS.afterKillStartMs / 1000} s, observed no file; its own output: expected the lock-taken line after the waiting line`));
    assert.equal(world.procs.length, 1, 'the clean-up ended the launch that waits');
  });

  // The listing at the exit is information only: a listing that cannot be read is said so, and ends neither the run nor the sentence the run would have had.
  /**
   * Makes the look at the listing that the killed AIM.exe's exit line is made from fail, once. The other watcher of the old tree (`goneWithin`) looks too, and its failure is not the point: the look is told by its caller
   * (the stack names `listingOf`, the look at the exit; the look for the lock-taken line is asked for by the same wait now, so `waitForKilledShell` no longer tells them apart).
   */
  const failListingAtExit = (world, message) => {
    const list = world.list;
    let failed = false;
    world.list = () => {
      if (!failed && new Error('who asks').stack.includes('listingOf')) {
        failed = true;
        return Promise.reject(new Error(message));
      }
      return list();
    };
  };

  it('says that the listing could not be read, with the reason in plain words, and goes on, when the look at the exit fails', async () => {
    const { world, logLines } = fakeWorld({ shellLingersMs: 2000 });
    failListingAtExit(world, 'the process listing\ndid not answer');
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    const said = logLines.filter((l) => l.startsWith('preflight:app: kill run: the killed AIM.exe'));
    assert.equal(said.length, 1, said.join('\n'));
    assert.match(said[0], /^preflight:app: kill run: the killed AIM\.exe \(pid 110\) exited \d+ ms after the kill; \(the listing could not be read: the process listing did not answer\)$/);
  });

  it('keeps the failure sentence of an exit that did not come when the look at the listing fails too', async () => {
    const { world, calls, logLines } = fakeWorld({ shellStays: true });
    const list = world.list;
    let afterBound = false;
    world.list = () => {
      if (afterBound) return Promise.reject(new Error('the process listing did not answer'));
      return list();
    };
    // The bound ran out when the wait has slept for all of it: from then on the listing fails.
    const sleep = world.sleep;
    let slept = 0;
    world.sleep = (ms) => {
      slept += ms;
      afterBound = slept >= LIMITS.killGoneMs;
      return sleep(ms);
    };
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.match(failed, /kill run: expected the killed AIM\.exe \(pid 110\) to exit within 240 s after the kill, observed no exit, and the listing could not be read: the process listing did not answer \(Windows had not finished ending the dead process in that time/);
    assert.equal(calls.filter((c) => c === 'start main').length, 3, 'the restart was made at once');
  });

  it('reads the listing by pid AND start time: a new process that took the killed AIM.exe\'s pid is not it', async () => {
    const { world, logLines } = fakeWorld();
    const kill = world.kill;
    world.kill = async (pid) => {
      await kill(pid);
      world.procs.push({ pid, ppid: 0, name: 'notepad.exe', started: 'a later start' });
    };
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.match(logLines.find((l) => l.includes('kill run: the killed AIM.exe')), /exited \d+ ms after the kill; it is no longer listed$/);
  });

  // An orderly quit with an import running (`AIM.exe --quit`, which asks the running AIM to stop as the tray's Quit does after its question) and a launch at once: an AIM that is stopping in order acknowledges the
  // launch, which ends by itself with exit 0 and starts nothing (one AIM); the old AIM ends with exit 0, and an app started after it loads signed in and reads the import the stop interrupted as failed (interrupted).
  describe('the relaunch during a quit', () => {
    const STEP = 'relaunch during a quit';

    it('Windows: the launch made while AIM stops is the run\'s program, as every launch is: nothing is read of an environment, no unpacked app is launched, and the log line says nothing of one', async () => {
      const { world, calls, logLines } = fakeWorld();
      assert.equal(await runApp(world), 0, logLines.join('\n'));
      assert.equal(calls.filter((c) => c === 'launch second').length, 2);
      const said = logLines.find((l) => l.startsWith(`preflight:app: ${STEP}:`) && l.includes('loaded'));
      assert.match(said, /and the launch made at once, \d+ ms later, was refused the single-instance lock/);
      assert.doesNotMatch(logLines.join('\n'), /the program the AppImage had unpacked/);
    });

    it('quits the running AIM while it imports, launches at once, and finds the launch acknowledged and ended by itself; the old AIM ends with exit 0 and the app started after it loads signed in; the job reads failed (interrupted)', async () => {
      const { world, calls, logLines } = fakeWorld();
      const startQuit = world.startQuit;
      const endProcess = world.endProcess;
      let quitPid;
      world.startQuit = (run) => {
        const made = startQuit(run);
        quitPid = made.pid;
        return made;
      };
      let quitEnded;
      world.endProcess = (pid) => {
        if (pid === quitPid) quitEnded = calls.filter((c) => c === 'start main').length;
        return endProcess(pid);
      };
      assert.equal(await runApp(world), 0, logLines.join('\n'));
      const said = logLines.find((l) => l.startsWith(`preflight:app: ${STEP}:`) && l.includes('loaded'));
      assert.match(said, /^preflight:app: relaunch during a quit: AIM\.exe --quit asked the running AIM to stop while the job 8 of the big card was copying a file of 4096 MiB; the supervisor's log showed the stop began, and the launch made at once, \d+ ms later, was refused the single-instance lock and acknowledged by the stopping AIM at once, while a file was being finished, and ended with exit 0 after \d+ ms; the old AIM ended with exit 0 \d+ ms after the acknowledged launch, and the app started after it loaded http:\/\/127\.0\.0\.1:\d+\/ signed in; the job 8 ended failed \(interrupted\); the old AIM's stop took 8000 ms by the supervisor's own count \("start: stop: every child has ended \(8000 ms\)"\)$/);
      assert.equal(quitEnded, 3, 'the --quit launch was ended (it has done its asking) before the launch at once was made: its later asks would quit the AIM started after the old one');
      assert.equal(calls.filter((c) => c === 'launch second').length, 2, 'the launch made at once is a second launch of its own');
      const at = (name) => calls.indexOf(name);
      assert.ok(at('start quit') > at('plug big') && at('start quit') < calls.lastIndexOf('start main'), 'the quit is made with the big file copying, and the relaunch follows it');
      assert.ok(calls.indexOf('unplug big') > calls.indexOf('start quit') && calls.indexOf('unplug big') < calls.lastIndexOf('start main'), 'the big card is taken away once the AIM that was quit has gone, before the app is started again, and with it the 4 GiB it held');
      assert.equal(calls.filter((c) => c === 'plug').length, 2);
      assert.equal(calls.filter((c) => c === 'plug big').length, 1);
    });

    // The old app's web ends within milliseconds of the stop (Linux gate of 1.19.14: "the web exited with 143 (49 ms)"): a read of it between the quit and the relaunched app's load throws undici's "fetch failed".
    // The fake web does the same from the quit until a start has the lock again, so a step that reads it then ends the run, as the real one did.
    it("reads nothing of the old app's web between the quit and the relaunched app's load: not one read was refused, and the job is found in the relaunched app's list", async () => {
      const { world, logLines } = fakeWorld();
      assert.equal(await runApp(world), 0, logLines.join('\n'));
      assert.deepEqual(world.refusedReads, []);
      assert.ok(logLines.some((l) => l.includes('the job 8 of the big card was copying a file of 4096 MiB')), 'the job id the sentence names was read after the relaunch');
    });

    it('names the step, what it was reading and where when a read of the web fails, never a bare "fetch failed"', async () => {
      for (const [readFails, step, what] of [['jobs', 'third start recovers the job', 'the job list'], ['visit', 'read-only run', 'the pages as a browser'], ['state', "the shell's file (the first start)", 'GET /api/state without the header']]) {
        const { world, logLines } = fakeWorld({ readFails });
        assert.equal(await runApp(world), 1);
        const failed = logLines.find((l) => l.startsWith('preflight:app: FAILED at'));
        assert.ok(failed.startsWith(`preflight:app: FAILED at ${step}: could not read ${what} from http://127.0.0.1:`), failed);
        assert.ok(failed.includes('fetch failed (ECONNREFUSED: connect ECONNREFUSED 127.0.0.1:8123)'), failed);
        assert.notEqual(failed, 'preflight:app: FAILED at fetch failed');
      }
    });

    // The copy is what keeps the stop going, and it runs from the moment its `.part` appears: nothing that takes seconds (the process listing, the log's size) may come between seeing it and the quit.
    it('takes the process listing and the log size before the card is plugged, so that the quit starts the moment the part is seen', async () => {
      const { world, logLines } = fakeWorld();
      const events = [];
      const wrap = (name, say) => {
        const original = world[name];
        world[name] = (...args) => {
          const result = original(...args);
          const said = say(result);
          if (said !== undefined) events.push(said);
          return result;
        };
      };
      wrap('list', () => 'list');
      wrap('logSize', () => 'log size');
      wrap('plugBigCard', () => 'plug big');
      wrap('startQuit', () => 'quit');
      wrap('jobs', () => 'jobs');
      let seen = false;
      const partFiles = world.partFiles;
      world.partFiles = async (run) => {
        const parts = await partFiles(run);
        if (parts.length > 0 && !seen) {
          seen = true;
          events.push('part seen');
        }
        return parts;
      };
      assert.equal(await runApp(world), 0, logLines.join('\n'));
      const plugged = events.indexOf('plug big');
      const quit = events.indexOf('quit');
      assert.deepEqual(events.slice(events.indexOf('part seen'), quit + 1), ['part seen', 'quit'], 'after the part is seen the quit follows at once: no listing, no log size, no job list is read between');
      assert.ok(events.slice(plugged, quit).every((e) => e !== 'list' && e !== 'log size'), 'nothing is listed between the plug and the quit');
      assert.ok(events.slice(quit).includes('jobs'), 'the job list is read after the quit (the job id is only needed then)');
      assert.ok(events.slice(0, plugged).includes('list') && events.slice(0, plugged).includes('log size'), 'the listing and the log size were taken before the card was plugged');
    });

    it('takes the card away with the copy it made: the part it saw names the finished file', async () => {
      const { world, logLines } = fakeWorld();
      assert.equal(await runApp(world), 0, logLines.join('\n'));
      assert.deepEqual(world.removedPart, [path.join(APP, 'import', '.BIG00001.JPG.0123456789ab.part')]);
    });

    it('ends the wait for the copy at once when the job of the big card failed before any copy began, and prints the job\'s own message', async () => {
      const { world, calls, logLines } = fakeWorld({ bigJobFails: 'Not enough free space in /import: 2 GB free, the job needs 4 GB' });
      assert.equal(await runApp(world), 1);
      const failed = logLines.find((l) => l.includes('FAILED at'));
      assert.match(failed, new RegExp(`${STEP}: expected a copy in flight \\(a \\.part file in the import folder\\), observed the job 8 of the big card ended failed before any copy began: "Not enough free space in /import: 2 GB free, the job needs 4 GB"`));
      assert.ok(!calls.includes('start quit'));
      assert.ok(!logLines.some((l) => l.includes('within 180 s')), 'the wait did not run to its bound');
    });

    it('is red when the launch made while AIM stops waited for the lock instead of being acknowledged (a stopping AIM that finishes a file acknowledges it), naming the acknowledged lines', async () => {
      const { world, logLines } = fakeWorld({ quitSecondLines: [LOCK_REFUSED_LINE, launchWaitLine({ kind: 'waiting' })] });
      assert.equal(await runApp(world), 1);
      assert.match(logLines.find((l) => l.includes('FAILED at')), new RegExp(`${STEP}: the launch:\\n {2}- its own output: expected the acknowledged line or the late-acknowledged line \\(a stopping AIM acknowledges a launch only while it is finishing a file\\), observed none; the launch's smoke-mode lines were 3 printed: `));
    });

    it('is red when the launch made while AIM stops was not refused the lock at all (the old AIM had ended: the launch started a second AIM), naming the refused line', async () => {
      const { world, logLines } = fakeWorld({ quitSecondLines: [] });
      assert.equal(await runApp(world), 1);
      assert.match(logLines.find((l) => l.includes('FAILED at')), new RegExp(`${STEP}: the launch:\\n {2}- its own output: expected the lock-refused line`));
    });

    it('is red when the launch made while AIM stops did not end with exit 0, naming how it ended and the line that was missing', async () => {
      const { world, logLines } = fakeWorld({ 'launch second during quit': 1, quitSecondLines: [LOCK_REFUSED_LINE, launchWaitLine({ kind: 'waiting' })] });
      assert.equal(await runApp(world), 1);
      assert.match(logLines.find((l) => l.includes('FAILED at')), new RegExp(`^preflight:app: FAILED at ${STEP}: expected the launch made while AIM stops to exit 0 within 20 s, observed exit 1`));
    });

    // A launch that never reached the app (the AppImage's runtime stalled on a busy disk before it started AIM) is made once more, but only when the AIM that is stopping still runs and the launch wrote no shell file.
    describe('a launch that never reached the app', () => {
      const launchesOf = (calls) => calls.filter((c) => c === 'launch second').length;

      it('makes it once more with the same limit, logs where the first one was stuck, and judges the second as any other', async () => {
        const { world, calls, limits, logLines } = fakeWorld({ relaunchHangs: 1 });
        assert.equal(await runApp(world), 0, logLines.join('\n'));
        assert.equal(launchesOf(calls), 3, 'the launch before the quit, the one that hung and the one made once more');
        const made = limits.filter(([run, what]) => run === 'main' && what === 'second').map(([, , limit]) => limit);
        assert.equal(made.length, 3);
        assert.equal(made[2], made[1], 'the same limit');
        const said = logLines.find((l) => l.includes(`${STEP}: the first launch made while AIM stops`));
        assert.match(said, /^preflight:app: relaunch during a quit: the first launch made while AIM stops never reached AIM and is made once more: no exit; its process tree when the bound ended: its shell file shell-launch-\d+\.json is not there \/ pid 10\d\d, parent 21, in an uninterruptible wait \(D\), waiting in folio_wait_bit_common, alive 20\.0 s: AIM\.AppImage; the AIM that was stopping still ran$/);
        assert.ok(logLines.some((l) => l.startsWith(`preflight:app: ${STEP}:`) && l.includes('loaded')), 'the rest of the step ran');
      });

      it('is red when the launch made once more hangs too, naming both ends', async () => {
        const { world, calls, logLines } = fakeWorld({ relaunchHangs: 2 });
        assert.equal(await runApp(world), 1);
        assert.equal(launchesOf(calls), 3);
        const failed = logLines.find((l) => l.includes('FAILED at'));
        assert.match(failed, /^preflight:app: FAILED at relaunch during a quit: expected the launch made while AIM stops to exit 0 within 20 s, observed no exit; its process tree when the bound ended: its shell file shell-launch-\d+\.json is not there \/ pid 10\d\d, /);
        assert.match(failed, /; the launch before it, made once more because it wrote no shell file while the AIM that was stopping still ran, ended with no exit; its process tree when the bound ended: its shell file shell-launch-\d+\.json is not there \/ pid 10\d\d, /);
        const [later, earlier] = [...failed.matchAll(/pid (10\d\d), parent 21/g)].map((m) => Number(m[1]));
        assert.equal(later, earlier + 1, 'the second try names the later launch first, the first try is named after it');
      });

      it('makes no second launch when the first wrote its shell file (AIM\'s own code ran), and says that in the failure', async () => {
        const { world, calls, logLines } = fakeWorld({ relaunchHangs: 1, relaunchWroteFile: true });
        assert.equal(await runApp(world), 1);
        assert.equal(launchesOf(calls), 2, 'the launch before the quit and the one that hung');
        assert.match(logLines.find((l) => l.includes('FAILED at')), /^preflight:app: FAILED at relaunch during a quit: expected the launch made while AIM stops to exit 0 within 20 s, observed no exit; .*; not made again: its shell file shell-launch-\d+\.json is there, so AIM's own code ran$/);
        assert.ok(!logLines.some((l) => l.includes('is made once more')));
      });

      it('makes no second launch when the AIM that was stopping has already ended (it would start a second AIM), and says that in the failure', async () => {
        const { world, calls, logLines } = fakeWorld({ relaunchHangs: 1, oldAimEndsFirst: true });
        assert.equal(await runApp(world), 1);
        assert.equal(launchesOf(calls), 2);
        assert.match(logLines.find((l) => l.includes('FAILED at')), /^preflight:app: FAILED at relaunch during a quit: expected the launch made while AIM stops to exit 0 within 20 s, observed no exit; .*; not made again: the AIM that was stopping had already ended, so another launch would start a second AIM$/);
      });

      it('makes no second launch for a launch that does not say which shell file it was told, and says why', async () => {
        const { world, calls, logLines } = fakeWorld({ relaunchHangs: 1 });
        const launch = world.launch;
        world.launch = async (...args) => {
          const made = await launch(...args);
          return made.timedOut ? { ...made, reportFile: undefined } : made;
        };
        assert.equal(await runApp(world), 1);
        assert.equal(launchesOf(calls), 2);
        assert.match(logLines.find((l) => l.includes('FAILED at')), /; not made again: the launch did not say which shell file it was told, so it cannot be known that no code of AIM ran$/);
      });

      it('makes no second launch for a launch that ended with another code or could not be started', async () => {
        const { world, calls, logLines } = fakeWorld({ 'launch second during quit': 1, quitSecondLines: [LOCK_REFUSED_LINE, launchWaitLine({ kind: 'waiting' })] });
        assert.equal(await runApp(world), 1);
        assert.equal(launchesOf(calls), 2);
        assert.doesNotMatch(logLines.find((l) => l.includes('FAILED at')), /not made again|made once more/);
      });
    });

    it('takes a launch that was acknowledged late, at a later ask, once the file was reported, and says so in the log', async () => {
      const { world, logLines } = fakeWorld({ quitSecondLines: [LOCK_REFUSED_LINE, launchWaitLine({ kind: 'waiting' }), launchWaitLine({ kind: 'acknowledged-late', waitedMs: 600 })] });
      assert.equal(await runApp(world), 0, logLines.join('\n'));
      const said = logLines.find((l) => l.startsWith(`preflight:app: ${STEP}:`) && l.includes('loaded'));
      assert.match(said, /acknowledged by the stopping AIM late, 600 ms after it was refused, once a file was reported as being finished, and ended with exit 0/);
    });

    it('gives the old AIM the time the copy of the big file needs after the launch: a stop of 5 minutes is green, one that never ends is red within the limit', async () => {
      assert.equal(LIMITS.oldAimEndsMs, 10 * 60_000, 'a healthy copy cannot meet it: the product has no time limit and the copy is not measured on the agent');
      assert.ok(LIMITS.oldAimEndsMs > LIMITS.goneMs);
      const slow = fakeWorld({ quitStopMs: 300_000 });
      assert.equal(await runApp(slow.world), 0, slow.logLines.join('\n'));
      assert.ok(slow.logLines.some((l) => /the old AIM ended with exit 0 \d{6} ms after the acknowledged launch/.test(l)), 'the closing line says how long the old AIM took, for the next limit to come from a measurement');
      const never = fakeWorld({ quitStopMs: LIMITS.oldAimEndsMs + 60_000 });
      assert.equal(await runApp(never.world), 1);
      assert.match(never.logLines.find((l) => l.includes('FAILED at')), /expected the AIM that was quit to exit 0 within 600 s of the acknowledged launch/);
    });

    it('says in the closing line how long the old AIM took from the acknowledged launch to its end', async () => {
      const { world, logLines } = fakeWorld();
      assert.equal(await runApp(world), 0, logLines.join('\n'));
      const said = logLines.find((l) => l.startsWith(`preflight:app: ${STEP}:`) && l.includes('loaded'));
      assert.match(said, /the old AIM ended with exit 0 \d+ ms after the acknowledged launch, and the app started after it loaded /);
    });

    it('makes the launch at once before the app is started again', async () => {
      const { world, calls, logLines } = fakeWorld();
      assert.equal(await runApp(world), 0, logLines.join('\n'));
      assert.ok(calls.indexOf('launch second', calls.indexOf('start quit')) < calls.lastIndexOf('start main'), 'the launch at once comes first');
    });

    // The waiting box is a native message box that the shell closes once the lock is taken. Which class Electron's box has on the agent is not known, so the windows of the relaunched app are said as information and never judged.
    it('says the visible windows of the relaunched app as information, and stays green with a box in the list or when the listing fails', async () => {
      const plain = fakeWorld();
      assert.equal(await runApp(plain.world), 0, plain.logLines.join('\n'));
      assert.match(plain.logLines.find((l) => l.includes('the relaunched app\'s visible windows')), /^preflight:app: relaunch during a quit: the relaunched app's visible windows, as information \(.*\): Chrome_WidgetWin_1 "AIM" \(pid \d+\)$/);
      const box = fakeWorld({ windows: [{ pid: 100, className: 'Chrome_WidgetWin_1', title: 'AIM' }, { pid: 100, className: '#32770', title: 'AIM' }] });
      assert.equal(await runApp(box.world), 0, box.logLines.join('\n'));
      assert.match(box.logLines.find((l) => l.includes('the relaunched app\'s visible windows')), /: Chrome_WidgetWin_1 "AIM" \(pid 100\), #32770 "AIM" \(pid 100\)$/);
      const broken = fakeWorld();
      const inspect = broken.world.inspect;
      broken.world.inspect = (...args) => (broken.calls.includes('start quit') ? Promise.reject(new Error('PowerShell did not answer')) : inspect(...args));
      assert.equal(await runApp(broken.world), 0, broken.logLines.join('\n'));
      assert.ok(broken.logLines.includes('preflight:app: relaunch during a quit: the visible windows of the relaunched app could not be listed: PowerShell did not answer'), broken.logLines.join('\n'));
    });

    it('gives the start after the old AIM the shell\'s relaunch wait (the lock may still be held for a moment) and a whole start', () => {
      assert.equal(LIMITS.afterQuitStartMs, RELAUNCH_WAIT_MS + 150_000 + STATE_WAIT_MS);
    });

    it('waits for the big file\'s copy to begin as long as for an encode to appear: both come after the same device poll, scan and date reads', () => {
      assert.equal(LIMITS.copyBeginsMs, ENCODE_LIMIT_MS);
    });

    it('is red when the supervisor log never shows that the stop began, and the --quit launch is still ended', async () => {
      const { world, calls, logLines } = fakeWorld({ noQuitStopLine: true });
      assert.equal(await runApp(world), 1);
      const failed = logLines.find((l) => l.includes('FAILED at'));
      assert.ok(failed.includes(`${STEP}: expected the supervisor's log to show that the stop began (the line ${JSON.stringify('start: stop: the line "stop" on stdin')}) within ${LIMITS.quitMs / 1000} s of AIM.exe --quit, observed `), failed);
      assert.equal(calls.filter((c) => c === 'start main').length, 3, 'nothing was launched');
      assert.ok(calls.some((c) => /^end \d+$/.test(c)), 'the --quit launch and what the run left were ended');
    });

    // The old AIM's stop must outlast the relaunch's way to its lock request, and an encode or an rclone copy is cut at once by the stop; the file the folder exporter is copying is not. So the quit is made only
    // while the big file's copy is in flight (its `.part` is in the import folder), and no encode is waited for here.
    it('is red when no copy of the big file is ever in flight, before any quit is made, and says what the jobs read', async () => {
      const { world, calls, logLines } = fakeWorld({ noCopy: true });
      assert.equal(await runApp(world), 1);
      const failed = logLines.find((l) => l.includes('FAILED at'));
      assert.match(failed, new RegExp(`${STEP}: expected a copy in flight \\(a \\.part file in the import folder\\) within ${LIMITS.copyBeginsMs / 1000} s of plugging the big card, observed none; the jobs: \\[`));
      assert.ok(!calls.includes('start quit'));
    });

    it('needs no encode of its own: with no ffmpeg encoding after the first kill, the relaunch step still runs to its end and the run is red only at the later step that waits for one', async () => {
      const { world, logLines } = fakeWorld({ noThirdEncode: true });
      assert.equal(await runApp(world), 1);
      const failed = logLines.find((l) => l.includes('FAILED at'));
      assert.ok(!failed.includes(`${STEP}: expected an ffmpeg`), failed);
      assert.match(failed, /quit right after a kill: expected an ffmpeg to be encoding the long clip/);
      assert.ok(logLines.some((l) => l.startsWith(`preflight:app: ${STEP}:`) && l.includes('loaded')), 'the relaunch step ran to its end');
    });

    it('says in its information line that the supervisor\'s log holds no count of the stop, when it holds none, and stays green', async () => {
      const { world, logLines } = fakeWorld({ noStopCount: true });
      assert.equal(await runApp(world), 0, logLines.join('\n'));
      const said = logLines.find((l) => l.startsWith(`preflight:app: ${STEP}:`) && l.includes('loaded'));
      assert.ok(said.endsWith("; the supervisor's log holds no count of how long the old AIM's stop took"), said);
    });

    it('is red when the job the stop interrupted does not read failed (interrupted), naming what it read', async () => {
      const running = fakeWorld({ relaunchJobStatus: 'running' });
      assert.equal(await runApp(running.world), 1);
      assert.match(running.logLines.find((l) => l.includes('FAILED at')), /the job 8 of the big card: expected it ended failed by the orderly stop that the relaunch met, observed running/);
      const other = fakeWorld({ relaunchJobMessage: 'ffmpeg exited 1' });
      assert.equal(await runApp(other.world), 1);
      assert.match(other.logLines.find((l) => l.includes('FAILED at')), /the job 8 of the big card: expected its message to say it was interrupted, observed "ffmpeg exited 1"/);
    });

    it('is red when the AIM that was quit did not end with exit 0, or left processes behind when the relaunch took the lock', async () => {
      const code = fakeWorld({ quitExitCode: 1 });
      assert.equal(await runApp(code.world), 1);
      assert.match(code.logLines.find((l) => l.includes('FAILED at')), /relaunch during a quit: expected the AIM that was quit to exit 0 within 600 s of the acknowledged launch \(the copy of the big file lands first, however long it takes\), observed \{"code":1,"signal":null\}/);
      const left = fakeWorld({ quitLeaves: true });
      assert.equal(await runApp(left.world), 1);
      assert.match(left.logLines.find((l) => l.includes('FAILED at')), /relaunch during a quit: expected nothing of the quit app's \d+ processes to run 60 s after the AIM that was quit exited, observed node\.exe\(\d+\)/);
    });

    it('is red when the relaunched app is not a loaded app', async () => {
      const { world, logLines } = fakeWorld();
      const report = world.report;
      let relaunched = false;
      const startQuit = world.startQuit;
      world.startQuit = (run) => {
        relaunched = true;
        return startQuit(run);
      };
      world.report = (run) => {
        const shown = report(run);
        return relaunched && shown !== undefined && shown.page !== undefined ? { ...shown, page: { ...shown.page, url: 'file:///C:/x/failed.html' } } : shown;
      };
      assert.equal(await runApp(world), 1);
      assert.match(logLines.find((l) => l.includes('FAILED at')), /relaunch during a quit: the shell's file/);
    });
  });

  // The previous run's wait is demanded only when there was something to wait for, and that is whether AIM's log holds the restart's worker's refusal of the lock (the line that makes the shell wait), not a process
  // listing and not the order of lines: on the Windows agent the old servers die slowly and stay listed after the old worker (the config folder's lock) has ended, and the shell then finds the folder free and says
  // nothing; the worker starts before the web, so the restart's banner says nothing about when the worker tried the lock.
  const WAIT_RED = /start right after the kill: the wait for the previous run:\n {2}- the shell's own output of the start right after the kill: expected the line "aim: another run of AIM still uses the config folder/;
  const decided = (logLines) => logLines.filter((l) => l.startsWith('preflight:app: kill run: the wait for the previous run is '));

  it("(a) a real shape: the restart's worker was never refused (no refusal line), no wait lines, and the old servers are still listed: green, and the line says why and that the listing did not decide", async () => {
    const { world, logLines } = fakeWorld({ shellLingersMs: 2000, noWait: true, oldWorkerEndedFirst: true });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    const said = decided(logLines);
    assert.equal(said.length, 1, said.join('\n'));
    assert.match(said[0], /^preflight:app: kill run: the wait for the previous run is not demanded: AIM's log holds no refusal of the restart's worker \("AIM is already running on this config folder \\\(process \\d\+\\\)" as the worker words it\), so it found the config folder's lock free and there was nothing to wait for; the old worker's end line "start: stop: the worker exited with 0 \(1315 ms\)" \(line \d+\) is before the restart's first Next banner \(line \d+\) \(information only\); the process listing \(information only, not what decides\) listed the old servers when the restart looked; the old tree was seen gone \d+ ms after the kill$/);
    assert.ok(logLines.indexOf(said[0]) < logLines.findIndex((l) => l.includes('the shell was killed with an encode running')), "the line comes before the kill run's summary");
    assert.ok(!logLines.some((l) => l.includes('waited undefined')), 'the summary does not print a wait that did not happen');
  });

  it('(a) the same when the old servers had stopped too and the lock was free at once', async () => {
    const { world, logLines } = fakeWorld({ oldStopMs: 1, noWait: true });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.match(decided(logLines).join('\n'), /is not demanded: AIM's log holds no refusal/);
    assert.match(decided(logLines).join('\n'), /did not list the old servers when the restart looked/);
  });

  it('(a) the same on the waited path (the launch was refused the lock and took it later), listed or not', async () => {
    const listed = fakeWorld({ shellLingersMs: 2000, noWait: true, oldWorkerEndedFirst: true });
    assert.equal(await runApp(listed.world), 0, listed.logLines.join('\n'));
    const gone = fakeWorld({ shellLingersMs: 2000, oldStopMs: 1000, noWait: true });
    assert.equal(await runApp(gone.world), 0, gone.logLines.join('\n'));
    assert.match(decided(gone.logLines).join('\n'), /is not demanded/);
  });

  it("(b) the restart's worker was refused the lock (its refusal line is in the log) and the restart said nothing of a wait: red, and the line says it was demanded and which line it read", async () => {
    const { world, logLines } = fakeWorld({ shellLingersMs: 2000, noWait: true });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), WAIT_RED);
    const said = decided(logLines);
    assert.equal(said.length, 1, said.join('\n'));
    assert.match(said[0], /is demanded: AIM's log holds the restart's worker refusal "AIM is already running on this config folder \(process \d+\)" \(line \d+ of the restart's log\), so the shell had a previous run to wait for; /);
    assert.ok(logLines.indexOf(said[0]) < logLines.findIndex((l) => l.includes('FAILED at')), 'the line comes before the failure');
  });

  it('(b) the same when the restart began with the lock free at once', async () => {
    const { world, logLines } = fakeWorld({ noWait: true });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), WAIT_RED);
  });

  it('(b) the listing does not decide: the old servers gone from the listing, the refusal still demands the wait', async () => {
    const { world, logLines } = fakeWorld({ shellLingersMs: 2000, noWait: true });
    const list = world.list;
    world.list = async () => {
      const rows = await list();
      return new Error('who asks').stack.includes('serversListed') ? rows.filter((p) => p.pid < 100 || p.name === 'AIM.exe') : rows;
    };
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), WAIT_RED);
    assert.match(decided(logLines).join('\n'), /did not list the old servers when the restart looked/);
  });

  it('(c) a refusal and well-formed wait lines are green', async () => {
    const { world, logLines } = fakeWorld({ shellLingersMs: 2000 });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.match(decided(logLines).join('\n'), /is demanded/);
    assert.ok(!logLines.some((l) => l.includes('the marker did not land')));
  });

  it('(c) wait lines with no refusal line in the log are green, and the marker not landing is said as information', async () => {
    const { world, logLines } = fakeWorld({ shellLingersMs: 2000, oldWorkerEndedFirst: true });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.match(decided(logLines).join('\n'), /is not demanded/);
    assert.ok(logLines.includes("preflight:app: kill run: the shell said it waited for the previous run, but AIM's log holds no refusal line of the restart's worker: the marker did not land (information only, not a problem)"), logLines.join('\n'));
  });

  it('(d) a refusal with a wait that has no "free" line is red; so is one with no refusal', async () => {
    for (const oldWorkerEndedFirst of [false, true]) {
      const { world, logLines } = fakeWorld({ shellLingersMs: 2000, noFreeLine: true, oldWorkerEndedFirst });
      assert.equal(await runApp(world), 1, `oldWorkerEndedFirst ${oldWorkerEndedFirst}`);
      const failed = logLines.find((l) => l.includes('FAILED at'));
      assert.match(failed, /start right after the kill: the wait for the previous run:\n {2}- the shell's own output of the start right after the kill: expected the line "aim: the config folder is free \(waited N ms\); starting"/);
      assert.ok(!failed.includes('expected the line "aim: another run of AIM still uses'), 'the waiting line was there');
    }
  });

  it('(d) a wait of 0 ms is red with a refusal and without one', async () => {
    for (const oldWorkerEndedFirst of [false, true]) {
      const { world, logLines } = fakeWorld({ shellLingersMs: 2000, waitedMs: 0, oldWorkerEndedFirst });
      assert.equal(await runApp(world), 1, `oldWorkerEndedFirst ${oldWorkerEndedFirst}`);
      assert.match(logLines.find((l) => l.includes('FAILED at')), /the time the shell waited for the previous run: expected more than 0 ms, observed 0/);
    }
  });

  it("(e) the restart's part of the log is empty: not demanded, said as information, the run goes on", async () => {
    const { world, logLines } = fakeWorld({ shellLingersMs: 2000, noWait: true, restartLogEmpty: true });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.match(decided(logLines).join('\n'), /is not demanded: the restart's part of AIM's log holds no line at all, so whether its worker was refused the config folder's lock is not known: its wait is not demanded; the process listing/);
  });

  it("(e) the restart's part of the log cannot be read: not demanded, said as information", async () => {
    const { world, logLines } = fakeWorld({ shellLingersMs: 2000, noWait: true, restartLogUnreadable: true });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.match(decided(logLines).join('\n'), /is not demanded: AIM's log could not be read, so whether the restart's worker was refused the config folder's lock is not known: its wait is not demanded/);
  });

  it("the old worker's end line and the restart's banner are information only: with either missing the refusal still decides", async () => {
    const noEnd = fakeWorld({ shellLingersMs: 2000, noWait: true, noOldWorkerLine: true });
    assert.equal(await runApp(noEnd.world), 1, 'a refusal with no wait lines is red whatever else the log lacks');
    const noBanner = fakeWorld({ shellLingersMs: 2000, noWait: true, noRestartBanner: true, oldWorkerEndedFirst: true });
    assert.equal(await runApp(noBanner.world), 0, noBanner.logLines.join('\n'));
    assert.match(decided(noBanner.logLines).join('\n'), /the restart's first Next banner is not \(information only\)|is in the log, the restart's first Next banner is not/);
  });

  it('(e) the listing that could not be read changes nothing: it is information only', async () => {
    const { world, logLines } = fakeWorld({ shellLingersMs: 2000, noWait: true, oldWorkerEndedFirst: true });
    const list = world.list;
    world.list = () => (new Error('who asks').stack.includes('serversListedWhenTaken') ? Promise.reject(new Error('the process listing did not answer')) : list());
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.match(decided(logLines).join('\n'), /is not demanded: .*; the process listing \(information only, not what decides\) could not be read when the restart looked/);
  });

  // The shell steps around a web port that is still held (the old web, dying) and saves the pair it took in desktop.json (the stored file, `readSettings`): the restart may serve another port ONLY when that file records
  // it, and the run then goes on with the restart's address.
  const MAIN_ORIGINS = (readOrigins) => readOrigins.filter(([name]) => name === 'main').map(([, origin]) => origin);

  it("the restart is on another port and desktop.json records the pair: green, says both ports and that desktop.json records the new pair, and every read of the web after it is on the new origin", async () => {
    const { world, logLines, readOrigins } = fakeWorld({ shellLingersMs: 2000, noWait: true, oldWorkerEndedFirst: true, restartWebPort: 8999 });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    const said = logLines.filter((l) => l.includes("the restart's web is served on port"));
    assert.equal(said.length, 1, said.join('\n'));
    assert.equal(said[0], "preflight:app: kill run: the restart's web is served on port 8999, not on the first start's port 8123 (information only: a port still held by a dying old server is stepped around); desktop.json now records the new pair (web 8999, worker 9000), so the run goes on with that address");
    const origins = MAIN_ORIGINS(readOrigins);
    const from = origins.indexOf('http://127.0.0.1:8999');
    assert.ok(from >= 0, `reads of the new origin: ${origins.join(' ')}`);
    assert.ok(origins.slice(from).every((origin) => origin === 'http://127.0.0.1:8999'), `no read after the restart is on the first start's origin: ${origins.join(' ')}`);
    assert.ok(origins.slice(0, from).every((origin) => origin === 'http://127.0.0.1:8123'));
    assert.match(logLines.find((l) => l.includes('the app started') && l.includes('after the kill')), /loaded http:\/\/127\.0\.0\.1:8999\/ signed in/);
  });

  it('the same through the relaunch during a quit and the quit that follows, which run on the restart\'s address and say nothing of a port themselves', async () => {
    const { world, logLines, readOrigins } = fakeWorld({ shellLingersMs: 2000, oldWorkerEndedFirst: true, restartWebPort: 8999 });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.ok(logLines.some((l) => l.startsWith('preflight:app: relaunch during a quit:')), 'the relaunch ran');
    assert.ok(logLines.some((l) => l.startsWith('preflight:app: quit right after a kill:')), 'the quit that follows ran');
    assert.equal(logLines.filter((l) => l.includes("the restart's web is served on port")).length, 1);
    assert.ok(MAIN_ORIGINS(readOrigins).includes('http://127.0.0.1:8999'));
  });

  it('is red when the restart is on another port and desktop.json still holds the old pair: the problem says the shell moved and did not remember it', async () => {
    const { world, logLines } = fakeWorld({ shellLingersMs: 2000, noWait: true, oldWorkerEndedFirst: true, restartWebPort: 8999, settingsStale: true });
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.match(failed, /start right after the kill: the web port:\n {2}- the web port the start right after the kill served: expected the saved port 8123, or another one that the shell remembered in desktop\.json \(it was served on 8999\), observed desktop\.json with "webPort": 8123, "workerPort": 8124: the shell moved to another port and did not remember it/);
    assert.ok(logLines.some((l) => l.includes("the restart's web is served on port 8999, not on the first start's port 8123") && l.includes('desktop.json does not record it (a problem)')));
  });

  it("the restart on the first start's port: no port line, every read on the first origin, unchanged", async () => {
    const { world, logLines, readOrigins } = fakeWorld({ shellLingersMs: 2000 });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.ok(!logLines.some((l) => l.includes("the restart's web is served on port")));
    assert.ok(MAIN_ORIGINS(readOrigins).every((origin) => origin === 'http://127.0.0.1:8123'), MAIN_ORIGINS(readOrigins).join(' '));
  });

  it('is red when the old tree was still stopping after the restart began and the restart printed a waiting line without its "free" line', async () => {
    const { world, logLines } = fakeWorld({ noFreeLine: true });
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.match(failed, /start right after the kill: the wait for the previous run:\n {2}- the shell's own output of the start right after the kill: expected the line "aim: the config folder is free \(waited N ms\); starting"/);
    assert.ok(!failed.includes('expected the line "aim: another run of AIM still uses'), 'the waiting line was there');
  });

  it('is red when the start right after the kill did not say it waited for the previous run, naming when the old tree was seen gone', async () => {
    const { world, logLines } = fakeWorld({ noWait: true });
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.match(failed, WAIT_RED);
    assert.match(failed, /the old tree was seen gone \d+ ms after the kill, the start began \d+ ms after it/);
  });

  it('is red when the start right after the kill says it waited for 0 ms (it found nothing to wait for: the check proved nothing)', async () => {
    const { world, logLines } = fakeWorld({ waitedMs: 0 });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /the time the shell waited for the previous run: expected more than 0 ms, observed 0/);
  });

  // The free path is a positive observation: the launch's own first smoke-mode line is there. An output file that was lost or is empty is not "the lock was free".
  it('is red when the restart\'s own output holds no smoke-mode line at all, and says that this is not a lock that was free', async () => {
    const { world, logLines } = fakeWorld({ noStartSmokeLine: true });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /start right after the kill: the lock wait:\n {2}- its own output: expected the launch's own smoke-mode lines \(every launch says first that smoke mode is on\), observed none: the output was empty, could not be read, or held no such line, which is not a lock that was free; the launch's last output lines: /);
  });

  it("is red when the shell's file of the start right after the kill is not a loaded app", async () => {
    const { world, logLines } = fakeWorld();
    const report = world.report;
    let afterKill = false;
    const kill = world.kill;
    world.kill = (pid) => {
      afterKill = true;
      return kill(pid);
    };
    world.report = (run) => {
      const shown = report(run);
      return afterKill && run.name === 'main' && shown !== undefined ? { ...shown, page: { ...shown.page, url: 'file:///C:/x/failed.html' } } : shown;
    };
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /start right after the kill: the shell's file/);
  });

  it('is red when the restarted app never encodes the card plugged for the second kill (the quit would prove nothing)', async () => {
    const { world, logLines } = fakeWorld({ noThirdEncode: true });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), new RegExp(`quit right after a kill: expected an ffmpeg to be encoding the long clip within ${LIMITS.encodeMs / 1000} s of plugging its card in the restarted app, observed none`));
  });

  it('is red when the killed app was already gone when --quit began: the check would prove no wait', async () => {
    const { world, logLines } = fakeWorld({ fastStop: true });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /quit right after a kill: expected part of the killed app's \d+ processes to be still running when --quit had begun .*observed none: the old run ended before the quit could meet it/);
  });

  it('reads the config folder\'s lock file as no lock only when the file is not there, and says what it found otherwise', () => {
    const failing = (code) => () => { throw Object.assign(new Error('x'), { code }); };
    assert.deepEqual(lockReading(failing('ENOENT')), {});
    assert.deepEqual(lockReading(failing('EACCES')), { problem: 'could not be read (EACCES)' });
    assert.deepEqual(lockReading(() => { throw new Error('no code'); }), { problem: 'could not be read (an error with no code)' });
    assert.deepEqual(lockReading(() => '{"pid":42,"host":"x"}'), { pid: 42 });
    assert.deepEqual(lockReading(() => ''), { problem: 'held no pid' });
    assert.deepEqual(lockReading(() => '{"pid":0}'), { problem: 'held no pid' });
  });

  it('is red when --quit answers 0 while the old server of the killed app still runs and its worker still holds the config folder\'s lock, naming the worker by its role', async () => {
    const { world, logLines } = fakeWorld({ quitEarly: true });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /quit right after a kill: expected the config folder's lock to be free when --quit answered 0, observed it held by the worker \(pid \d+\), which is still running$/);
  });

  it('is red at once when --quit answers 0 with the lock free but the old supervisor and web still listed: nothing of the server is set apart on Windows, and each is named by its role', async () => {
    const { world, logLines } = fakeWorld({ quitEarly: true, workerEnded: true });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /quit right after a kill: expected nothing of the killed app's \d+ processes to run when --quit answered 0 \(its server still held the config folder\), observed the supervisor \(pid \d+\), the web \(pid \d+\), ffmpeg\.exe\(\d+\)$/);
  });

  it('gives the quit of the impostor run the early bound, the bare quit time of the same run plus an allowance, and the other quits their own', async () => {
    const { world, limits, logLines } = fakeWorld({ bareMs: 4000 });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.equal(earlyQuitLimitMs(4000), 4000 + LIMITS.quitEarlyExtraMs);
    assert.deepEqual(limits.filter(([run, what]) => run === 'impostor' && what === 'quit').map(([, , limit]) => limit), [earlyQuitLimitMs(4000)]);
    assert.deepEqual(limits.filter(([run, what]) => run === 'main' && what === 'quit').map(([, , limit]) => limit), [LIMITS.quitNothingMs, LIMITS.quitWarmMs, LIMITS.quitMs, LIMITS.quitAfterKillMs]);
  });

  // The guard is relative to what the same run measured: a slow machine passes, the regression (a stop that waits the old kill delay: 36 s beyond a bare start) fails on a fast one and on a slow one.
  // The fake clock is the world's own `ms`: nothing here waits or reads a real time.
  for (const [machine, bareMs] of [['fast', 3000], ['slow', 20_000]]) {
    it(`passes the impostor run's quit on a ${machine} machine when it takes the bare start plus the token wait`, async () => {
      const { world, logLines } = fakeWorld({ bareMs, impostorQuitMs: bareMs + 10_000 + 2000 });
      assert.equal(await runApp(world), 0, logLines.join('\n'));
    });

    it(`is red on a ${machine} machine when the impostor run's quit waits the old kill delay again (36 s beyond a bare start)`, async () => {
      const { world, logLines } = fakeWorld({ bareMs, impostorQuitMs: bareMs + 36_000 });
      assert.equal(await runApp(world), 1);
      assert.match(logLines.find((l) => l.includes('FAILED at')), new RegExp(`impostor run: quit: AIM.exe --quit: expected exit 0 within ${(bareMs + LIMITS.quitEarlyExtraMs) / 1000} s, observed no exit`));
    });
  }

  // The first bare quit of a run is a COLD start and the slowest; the impostor run's quit is a later, warm one. The limit is built on the warm bare quit (the smaller of the two measured), or a machine whose cold start
  // is much slower than its warm one would get a limit above the regression.
  it('builds the limit on the warm bare quit, not the cold one (cold 20 s, warm 8 s: 33 s, not 45 s)', async () => {
    const { world, limits, logLines } = fakeWorld({ coldMs: 20_000, bareMs: 8000 });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.deepEqual(limits.filter(([run, what]) => run === 'impostor' && what === 'quit').map(([, , limit]) => limit), [8000 + LIMITS.quitEarlyExtraMs]);
  });

  it('is red when the impostor run\'s quit waits the old kill delay again on a machine whose cold start is much slower than its warm one (cold 20 s, warm 8 s, the quit 8 s + 36 s)', async () => {
    const { world, logLines } = fakeWorld({ coldMs: 20_000, bareMs: 8000, impostorQuitMs: 8000 + 36_000 });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /impostor run: quit: AIM\.exe --quit: expected exit 0 within 33 s, observed no exit/);
  });

  it('passes the impostor run\'s quit on that machine when it takes the warm start plus the token wait (cold 20 s, warm 8 s, the quit 8 s + 12 s)', async () => {
    const { world, logLines } = fakeWorld({ coldMs: 20_000, bareMs: 8000, impostorQuitMs: 8000 + 12_000 });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
  });

  it('waits for what a quit that ended at once left running (Chromium\'s helper processes) before the next launch of the profile, and is red if it never ends', async () => {
    const lingering = fakeWorld();
    let looks = 0;
    const leftovers = lingering.world.leftovers;
    lingering.world.leftovers = () => {
      looks += 1;
      lingering.calls.push('leftovers');
      return looks <= 3 ? Promise.resolve([{ pid: 4242, name: 'AIM.exe', path: 'AIM.exe' }]) : leftovers();
    };
    assert.equal(await runApp(lingering.world), 0, lingering.logLines.join('\n'));
    const order = lingering.calls.filter((c) => c === 'leftovers' || c.startsWith('launch quit'));
    assert.deepEqual(order.slice(0, 3), ['launch quit', 'leftovers', 'leftovers'], 'the next launch is after the wait');
    assert.ok(order.indexOf('launch quit hostile') > order.lastIndexOf('leftovers', order.indexOf('launch quit hostile')), 'the hostile launch follows a look that found nothing');
    const stuck = fakeWorld();
    stuck.world.leftovers = () => Promise.resolve([{ pid: 4242, name: 'AIM.exe', path: 'AIM.exe' }]);
    assert.equal(await runApp(stuck.world), 1);
    assert.match(stuck.logLines.find((l) => l.includes('FAILED at')), /--quit with no AIM running: expected nothing of the app to run 60 s after it exited, observed \["AIM\.exe\(4242\)"\]/);
  });

  it('passes when a program of the app is still listed 40 s after a bare --quit and gone after it (a slow Windows)', async () => {
    const { world, calls, logLines } = fakeWorld();
    const leftovers = world.leftovers;
    // The stub's first look is the first wait after the first bare `--quit` of the run (the only launch made until then, pinned below), which is what makes its 40 s the 40 s after that quit.
    let firstLookAt;
    world.leftovers = () => {
      if (firstLookAt === undefined) assert.deepEqual(calls.filter((c) => c.startsWith('launch')), ['launch quit']);
      firstLookAt ??= world.now();
      return world.now() < firstLookAt + 40_000 ? Promise.resolve([{ pid: 4242, name: 'AIM.exe', path: 'AIM.exe' }]) : leftovers();
    };
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.ok(world.now() - firstLookAt >= 40_000, 'the wait went on until the program was gone');
  });

  it("says it saw a line of Chromium's own log from a quit, and does not read it as the app's output", async () => {
    const line = String.raw`[1:1121/071445.516:ERROR:net\disk_cache\blockfile\block_files.cc:445] Failed to open x`;
    const { world, logLines } = fakeWorld({ engineLines: [line] });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.ok(logLines.some((l) => l.includes('--quit with the hostile environment: Chromium') && l.includes('not the app')), logLines.join('\n'));
  });

  it('is red when no ffmpeg ever encodes the long clip', async () => {
    const { world, logLines } = fakeWorld({ noEncode: true });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), new RegExp(`kill run: expected an ffmpeg to be encoding the long clip within ${LIMITS.encodeMs / 1000} s of plugging its card, observed none`));
  });

  it('is red when the supervisor\'s log does not show the stop after the kill, but goes on with the checks that do not depend on it', async () => {
    // The log a killed shell leaves on Windows when libuv's job ends the supervisor with it: the parent's end was noticed, and nothing after it.
    const { world, calls, logLines } = fakeWorld({ killLog: 'start: stop: stdin closed: the parent is gone' });
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.match(failed, /kill run: the stop in the log:\n {2}- the supervisor's log of this start, after the shell was killed: expected the worker taking the stop request, observed the log without it\n {2}- .*expected the line "start: stopped, exit 0"/);
    assert.ok(!failed.includes('stdin closed'), 'only the line that is missing is named');
    for (const later of ['start main', 'start read-only', 'start impostor']) assert.ok(calls.includes(later), `${later} did not run after the red kill step`);
    assert.equal(calls.filter((c) => c === 'start main').length, 4, 'the third start (the recovery) and the relaunch ran');
    assert.equal(calls.at(-1), 'cleanup');
  });

  it('is red when the page\'s link to another site opens nothing, but goes on: that step\'s problems come last, with the kill run\'s', async () => {
    const mute = { name: 'location to an https address', opened: [], events: [{ event: 'will-frame-navigate', url: 'https://example.com/aim-smoke-location' }], url: 'http://127.0.0.1:8123/' };
    const { world, calls, logLines } = fakeWorld({ killLog: 'start: stop: stdin closed: the parent is gone' });
    const report = world.report;
    world.report = (run) => {
      const file = report(run);
      if (file?.navigation === undefined) return file;
      return { ...file, navigation: { ...file.navigation, actions: [mute, ...file.navigation.actions.slice(1)] } };
    };
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.match(failed, /the page's attempts to leave its origin:\n {2}- links asked to open by "location to an https address": expected 1 on /);
    assert.match(failed, /kill run: the stop in the log:/, 'both findings are told');
    assert.ok(calls.includes('start read-only') && calls.includes('start impostor'), 'the runs that do not depend on it went on');
  });

  it('is red when Electron created something in the Roaming folder', async () => {
    const { world, logLines } = fakeWorld({ roaming: ['AIM'] });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /Electron's Roaming folder:\n {2}- expected nothing created in .*, observed \["AIM"\]/);
  });

  it('is red when a fuse of the program is not as configured, and when AIM.exe obeys the hostile environment', async () => {
    const fuse = fakeWorld({ fuses: [{ 0: 49, 5: 49 }, { RunAsNode: 0, OnlyLoadAppFromAsar: 5 }, { runAsNode: false, onlyLoadAppFromAsar: true }] });
    assert.equal(await runApp(fuse.world), 1);
    assert.match(fuse.logLines.find((l) => l.includes('FAILED at')), /the fuses of the built program:\n {2}- the fuse RunAsNode of AIM\.exe: expected off, observed on/);
    const obeys = fakeWorld();
    const launch = obeys.world.launch;
    obeys.world.launch = (run, args, limit, extraEnv) => (extraEnv === undefined ? launch(run, args, limit) : Promise.resolve({ code: 9, ms: 5, output: 'node: bad option: --quit', timedOut: false }));
    assert.equal(await runApp(obeys.world), 1);
    assert.match(obeys.logLines.find((l) => l.includes('FAILED at')), /--quit with ELECTRON_RUN_AS_NODE and NODE_OPTIONS set: expected exit 0 at once with no output \(both ignored\), observed exit 9 after 5 ms, and printed "node: bad option: --quit"/);
  });

  it('does not lose a finding behind a later failure: both are told', async () => {
    const { world, logLines } = fakeWorld({ killLog: 'start: stop: stdin closed: the parent is gone', jobs: [] });
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.match(failed, /the job of the long card: expected it in the job list/);
    assert.match(failed, /kill run: the stop in the log:/);
  });

  it('ends the run at the first start when the folders Electron reports are not the throw-away profile\'s, before anything is imported', async () => {
    const { world, calls, logLines } = fakeWorld();
    const report = world.report;
    world.report = (run) => {
      const file = report(run);
      return file?.app === undefined ? file : { ...file, app: { ...file.app, paths: { ...file.app.paths, userData: String.raw`C:\Users\real\AppData\Local\AIM\window` } } };
    };
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /first start: the folders Electron reports:\n {2}- Electron's userData folder: expected inside the throw-away profile/);
    assert.ok(!calls.includes('smoke'), 'nothing was imported');
  });

  it('also reads the folders in the impostor run (which has no page to read them from)', async () => {
    const { world, logLines } = fakeWorld();
    const report = world.report;
    world.report = (run) => {
      const file = report(run);
      return run.name === 'impostor' && file?.app !== undefined ? { ...file, app: { ...file.app, paths: { ...file.app.paths, temp: 'C:\\Windows\\Temp' } } } : file;
    };
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /impostor run: the folders Electron reports:\n {2}- Electron's temp folder/);
  });

  it('is red when the import folder was not made in the throw-away work folder (AIM_IMPORT_ROOT did not take effect)', async () => {
    const { world, logLines } = fakeWorld({ log: 'Created the import folder D:\\Pictures\\AIM\nstart: stop: the line "stop" on stdin\nstart: stopped, exit 0' });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /the import folder:\n {2}- the supervisor's log of the first start: expected the line "Created the import folder .*work.main.import"/);
  });

  it('is red when the worker of the first start says another version than the one the shell reported, and says both', async () => {
    const { world, logLines } = fakeWorld({ workerLine: 'aim vdev starting' });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /the worker's version:\n {2}- the supervisor's log of the first start: expected the worker's start line to name the version the shell reported, 1\.19\.0, observed "aim vdev starting"/);
  });

  it('is red when the first start\'s log holds no start line of the worker at all', async () => {
    const { world, logLines } = fakeWorld({ workerLine: 'the worker is silent' });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /the worker's version:\n {2}- the supervisor's log of the first start: expected the worker's start line "aim v1\.19\.0 starting", observed the log without one/);
  });

  it('is red when a window of a console belongs to a process of the tree that is not AIM.exe\'s own', async () => {
    const { world, logLines } = fakeWorld({ windows: [{ pid: 102, className: 'PseudoConsoleWindow', title: 'C:\\app\\node.exe' }] });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /a visible window of class PseudoConsoleWindow titled .* belongs to node\.exe \(pid 102\)/);
  });

  it('waits for the app\'s own window to be listed (the listing is asked again), and is red when it never is', async () => {
    const late = fakeWorld({ windowAfter: 2 });
    assert.equal(await runApp(late.world), 0, late.logLines.join('\n'));
    assert.ok(late.calls.filter((c) => c === 'inspect').length >= 3, 'the listing was asked again');
    const never = fakeWorld({ windows: [] });
    assert.equal(await runApp(never.world), 1);
    assert.match(never.logLines.find((l) => l.includes('FAILED at')), /no visible window of AIM\.exe is in the listing/);
  });

  it('is red when the job the orderly stop ended does not say it was interrupted (the stop, and not another failure, ended it)', async () => {
    const { world, logLines } = fakeWorld({ jobMessage: 'ffmpeg exited 1' });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /the job 7 of the long card: expected its message to say it was interrupted, observed "ffmpeg exited 1"/);
  });

  it('is red when smoke mode did not say it is on, or said it twice, or for another file than the launch\'s own, the app\'s included (the --quit with nothing running)', async () => {
    const own = path.join(runPaths({ name: 'main', appDir: APP, webPort: 8123, workerPort: 8124, version: '1.19.0' }).workDir, 'shell-launch-1.json');
    for (const fail of [{ noSmokeLine: true }, { twoSmokeLines: true }, { otherFile: 'C:\\elsewhere.json' }, { otherFile: 'the app\'s' }]) {
      const { world, logLines } = fakeWorld(fail);
      assert.equal(await runApp(world), 1, JSON.stringify(fail));
      assert.ok(logLines.find((l) => l.includes('FAILED at')).includes(`smoke mode's line from --quit with no AIM running: expected exactly one, naming ${own}, observed`), JSON.stringify(fail));
    }
  });

  it('is red when the list of programs under the smoke folder does not hold the running app (it cannot be trusted at the end)', async () => {
    const { world, logLines } = fakeWorld({ noCanary: true });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /expected the list of programs under .* to hold the running AIM\.exe \(pid \d+\).*the list cannot be trusted/);
  });

  it('is red when the build output has no layout line', async () => {
    const { world, calls, logLines } = fakeWorld({ buildText: 'build-desktop: nothing' });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /the build:\n {2}- the build's output: expected the line "build-desktop: the layout is right/);
    assert.ok(!calls.includes('prepare'));
  });

  it('is red when the third start finds a job the recovery had to mark: the stop was not in order', async () => {
    const { world, logLines } = fakeWorld({ thirdLog: '1 interrupted jobs marked failed' });
    assert.equal(await runApp(world), 1);
    assert.ok(logLines.find((l) => l.includes('FAILED at')).includes('expected no "interrupted jobs marked failed" (the orderly stop had ended the job)'));
  });

  it('is red when a request without the header or a cookie is not refused', async () => {
    const { world, logLines } = fakeWorld({ anonymous: 200 });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /GET \/api\/state: expected 401 .*, observed 200/);
  });

  it('reads the log from where this start began, so an earlier start\'s lines do not count', async () => {
    const seen = [];
    const { world } = fakeWorld();
    const read = world.readLog;
    world.logSize = () => Promise.resolve(1234);
    world.readLog = (run, from) => {
      seen.push(from);
      return read(run, from);
    };
    assert.equal(await runApp(world), 0);
    assert.ok(seen.length > 0 && seen.every((from) => from === 1234), JSON.stringify(seen));
  });

  it('is red when the recovered job is still running, or a copy is left half-written', async () => {
    const running = fakeWorld({ jobs: [{ id: 7, volume_id: 'fake-long', status: 'running' }] });
    assert.equal(await runApp(running.world), 1);
    assert.match(running.logLines.find((l) => l.includes('FAILED at')), /the job 7 of the long card: expected it ended failed by the orderly stop \(the kill landed in the middle of the import\), observed running/);
    const part = fakeWorld({ parts: ['C:\\x\\a.MP4.part'] });
    assert.equal(await runApp(part.world), 1);
    assert.match(part.logLines.find((l) => l.includes('FAILED at')), /copies in flight \(\.part\) left after the recovery/);
    const missing = fakeWorld({ jobs: [] });
    assert.equal(await runApp(missing.world), 1);
    assert.match(missing.logLines.find((l) => l.includes('FAILED at')), /the job of the long card: expected it in the job list/);
  });

  it('is red when a page of the read-only run is not served, or the folder changed', async () => {
    const page = fakeWorld({ visit: 500 });
    assert.equal(await runApp(page.world), 1);
    assert.match(page.logLines.find((l) => l.includes('FAILED at')), /the page \/: expected 200 and an HTML page, observed 500/);
    const changed = fakeWorld({ changed: true });
    assert.equal(await runApp(changed.world), 1);
    assert.match(changed.logLines.find((l) => l.includes('FAILED at')), /the read-only app folder: expected nothing changed, observed 1, for example x/);
    assert.ok(changed.calls.includes('writable'), 'the folder was made writable again before it was compared and removed');
  });

  it('is red when the impostor cannot be placed, or got the header, or the failed page says something else', async () => {
    const late = fakeWorld({ impostorLate: true });
    assert.equal(await runApp(late.world), 1);
    assert.match(late.logLines.find((l) => l.includes('FAILED at')), /impostor run: expected an impostor to take port \d+ after the shell's free check and before the web/);
    const header = fakeWorld({ impostorRequests: [{ method: 'GET', url: '/api/desktop/proof?nonce=ab', header: true }] });
    assert.equal(await runApp(header.world), 1);
    assert.match(header.logLines.find((l) => l.includes('FAILED at')), /requests the impostor received that carry the header: expected none/);
    const other = fakeWorld({ reason: 'The web did not answer' });
    assert.equal(await runApp(other.world), 1);
    assert.match(other.logLines.find((l) => l.includes('FAILED at')), /expected the failed page that names the port and the program/);
  });

  it('is red when the impostor was ended, and not when it was asked for the proof (a nonce, no secret)', async () => {
    const asked = fakeWorld({ impostorRequests: [{ method: 'GET', url: '/api/health', header: false }, { method: 'GET', url: '/api/desktop/proof?nonce=ab', header: false }] });
    assert.equal(await runApp(asked.world), 0, asked.logLines.join('\n'));
    assert.ok(asked.logLines.some((l) => l.includes('got 2 requests, none with the header and no page (1 health, 1 proof)')));
    const ended = fakeWorld({ impostorEnded: true });
    assert.equal(await runApp(ended.world), 1);
    assert.match(ended.logLines.find((l) => l.includes('FAILED at')), /the impostor after the failed page: expected still listening/);
  });

  it('names the program of the impostor in the sentence the window must show: this script\'s own Node and process', async () => {
    const { world, logLines } = fakeWorld();
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.ok(logLines.some((l) => l.includes('the failed page that names the port and node.exe (process 1)')));
  });

  it('is red when the stand-in cannot be placed, survives, or the shell did not say it ended it', async () => {
    const late = fakeWorld({ standinLate: true });
    assert.equal(await runApp(late.world), 1);
    assert.match(late.logLines.find((l) => l.includes('FAILED at')), /leftover run: expected the stand-in to take port \d+ after the shell's free check and before the web/);
    const survives = fakeWorld({ standinSurvives: true });
    assert.equal(await runApp(survives.world), 1);
    assert.match(survives.logLines.find((l) => l.includes('FAILED at')), /the leftover AIM \(process 777\) that held port \d+: expected ended by the shell, observed still running/);
    const silent = fakeWorld({ noEndedLine: true });
    assert.equal(await runApp(silent.world), 1);
    assert.match(silent.logLines.find((l) => l.includes('FAILED at')), /the shell's own output: expected the line "aim: ended a leftover AIM that held port/);
  });

  it('the stand-in that holds the port BEFORE the start must be ended, the saved ports kept in desktop.json, and the shell must have said so', async () => {
    const survives = fakeWorld({ standinSurvives: true });
    assert.equal(await runApp(survives.world), 1);
    assert.match(survives.logLines.find((l) => l.includes('FAILED at')), /leftover run at the start|the leftover AIM at the start:\n {2}- the leftover AIM \(process 777\)/);
    const moved = fakeWorld({ portMoved: true });
    assert.equal(await runApp(moved.world), 1);
    assert.match(moved.logLines.find((l) => l.includes('FAILED at')), /the saved web port in desktop\.json after the start: expected \d+ \(kept: the leftover was ended, the port not stepped around\)/);
    const silent = fakeWorld({ noEndedLine: true });
    assert.equal(await runApp(silent.world), 1);
    assert.match(silent.logLines.find((l) => l.includes('FAILED at')), /the leftover AIM at the start:\n {2}- the shell's own output: expected the line/);
  });

  it('is red when the stand-in cannot take the port before the start', async () => {
    const cannot = fakeWorld({ standinCannotHold: true });
    assert.equal(await runApp(cannot.world), 1);
    assert.match(cannot.logLines.find((l) => l.includes('FAILED at')), /leftover run at the start: expected the stand-in to hold port \d+ before the app starts/);
  });

  it('stops the stand-in in the clean-up of a red run', async () => {
    const { world, calls, logLines } = fakeWorld({ standinSurvives: true });
    assert.equal(await runApp(world), 1);
    assert.ok(calls.includes('stop standin'), logLines.join('\n'));
  });

  it('ends a process the run left, and says so, even when every step was right', async () => {
    const { world, calls, logLines } = fakeWorld({ stray: [{ pid: 4242, name: 'AIM.exe', path: 'C:\\x\\AIM.exe' }] });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /after the whole run:\n {2}- expected no program of .* running, observed \["AIM\.exe\(4242\)"\]/);
    assert.ok(calls.includes('end 4242'));
  });

  it('ends the run at its next wait when it is interrupted, and cleans up', async () => {
    const { world, calls, logLines } = fakeWorld();
    const sleep = world.sleep;
    world.sleep = (ms) => {
      world.interrupt();
      return sleep(ms);
    };
    world.report = () => undefined;
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /interrupted \(Ctrl\+C or SIGTERM\)/);
    assert.equal(calls.at(-1), 'cleanup');
  });

  it('is red when the folders cannot be removed, and says so without hiding an earlier failure', async () => {
    const ok = fakeWorld({ cleanup: true });
    assert.equal(await runApp(ok.world), 1);
    assert.ok(ok.logLines.some((l) => l.includes('could not remove the smoke\'s folders: EBUSY')));
    const both = fakeWorld({ cleanup: true, smoke: 1 });
    assert.equal(await runApp(both.world), 1);
    assert.match(both.logLines.find((l) => l.includes('FAILED at')), /scripts\/smoke\.mjs/);
  });

  it('does not stop a clean-up step because another one throws', async () => {
    const { world, calls } = fakeWorld({ smoke: 1 });
    world.stopImpostor = () => { throw new Error('not even started'); };
    world.leftovers = () => Promise.reject(new Error('PowerShell is not answering'));
    assert.equal(await runApp(world), 1);
    assert.equal(calls.at(-1), 'cleanup');
  });

  it('keeps every bound of the run in one table, each a positive number of milliseconds', () => {
    for (const [name, value] of Object.entries(LIMITS)) assert.ok(Number.isInteger(value) && value > 0, `${name}: ${value}`);
  });
});

// ── A program that could not be started, and the bare --quit that does not end as required ──────────────────────────────────────

describe('a program that could not be started', () => {
  const failure = { code: 'EPERM', message: String.raw`spawn C:\app\AIM.exe EPERM`, syscall: String.raw`spawn C:\app\AIM.exe`, afterMs: 43_401 };
  const unstarted = { code: null, timedOut: false, startFailure: failure, ms: 43_401, output: '', smokeLines: [], engineLines: [] };
  const SAID = String.raw`could not be started (EPERM: spawn C:\app\AIM.exe EPERM)`;

  it('keeps the code, the message, the system call and how long after the start call it came, and says it is neither an exit nor no exit', () => {
    const error = Object.assign(new Error(String.raw`spawn C:\app\AIM.exe EACCES`), { code: 'EACCES', errno: -4092, syscall: String.raw`spawn C:\app\AIM.exe` });
    assert.deepEqual(startFailureOf(error, 31), { code: 'EACCES', message: String.raw`spawn C:\app\AIM.exe EACCES`, syscall: String.raw`spawn C:\app\AIM.exe`, afterMs: 31 });
    assert.deepEqual(startFailureOf(new Error('boom'), 5), { code: 'no code', message: 'boom', syscall: 'no system call', afterMs: 5 });
    assert.equal(endOf(unstarted), SAID);
    assert.equal(endOf({ ...unstarted, code: 0 }), SAID, 'whatever code it carries');
    assert.equal(resultOf({ code: null, signal: null, startFailure: failure }), SAID);
    assert.equal(resultOf({ code: 1, signal: null }), '{"code":1,"signal":null}');
    assert.equal(endOf({ timedOut: true, code: null }), 'no exit');
    assert.equal(endOf({ timedOut: false, code: 3 }), 'exit 3');
  });

  it('says a launch that was cut at its bound with its process tree, one process after another, and plain no exit when there is none', () => {
    assert.equal(endOf({ timedOut: true, code: null, tree: [] }), 'no exit');
    assert.equal(endOf({ timedOut: true, code: null, tree: ['pid 5, parent 1: a', 'pid 6, parent 5: b'] }), 'no exit; its process tree when the bound ended: pid 5, parent 1: a / pid 6, parent 5: b');
    assert.equal(endOf({ timedOut: false, code: 3, tree: ['pid 5, parent 1: a'] }), 'exit 3', 'a launch that ended has no tree to say');
  });

  it('launchApp reads the tree of a launch cut at its bound before it ends it, once, and not for a launch that ended by itself', async () => {
    const seen = [];
    const afterBound = async (pid) => {
      seen.push(pid);
      // The program is still alive when the hook looks.
      process.kill(pid, 0);
      return ['a line of the tree'];
    };
    const cut = await launchApp({ exe: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'], cwd: tmpdir(), env: { SystemRoot: SYSTEM_ROOT }, limitMs: 400, platform: 'linux', afterBound });
    assert.equal(cut.timedOut, true);
    assert.deepEqual(cut.tree, ['a line of the tree']);
    assert.equal(seen.length, 1);
    const done = await launchApp({ exe: process.execPath, args: ['-e', 'process.exit(0)'], cwd: tmpdir(), env: { SystemRoot: SYSTEM_ROOT }, limitMs: 60_000, platform: 'linux', afterBound });
    assert.equal(done.tree, undefined);
    assert.equal(seen.length, 1);
  });

  it('launchApp keeps the cut launch and says what failed when the read of the tree throws', async () => {
    const cut = await launchApp({ exe: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'], cwd: tmpdir(), env: { SystemRoot: SYSTEM_ROOT }, limitMs: 400, platform: 'linux', afterBound: () => Promise.reject(new Error('EACCES: proc')) });
    assert.equal(cut.timedOut, true);
    assert.deepEqual(cut.tree, ['its process tree could not be read: EACCES: proc']);
  });

  it('launchApp has no tree when it is given no hook (Windows)', async () => {
    const cut = await launchApp({ exe: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'], cwd: tmpdir(), env: { SystemRoot: SYSTEM_ROOT }, limitMs: 400, platform: 'win32' });
    assert.equal(cut.timedOut, true);
    assert.equal(cut.tree, undefined);
  });

  describe('the read of a stuck launch\'s tree is bounded', () => {
    const CUT = { exe: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'], cwd: tmpdir(), env: { SystemRoot: SYSTEM_ROOT }, limitMs: 300, platform: 'linux' };
    // A launch that never returns fails its case by the case's timeout (20 s, far longer than the bounds under test, which are 0.3 s to 2 s): the runner has no timeout unless a case sets one.
    it('is a few seconds at most', () => {
      assert.ok(TREE_BOUND_MS > 0 && TREE_BOUND_MS <= 10_000, String(TREE_BOUND_MS));
    });

    it('ends a listing that never settles at its bound: the launch is still returned, cut, with the line that says the listing did not finish', { timeout: 20_000 }, async () => {
      const cut = await launchApp({ ...CUT, treeBoundMs: 300, afterBound: () => new Promise(() => undefined) });
      assert.equal(typeof cut, 'object', cut);
      assert.equal(cut.timedOut, true);
      assert.deepEqual(cut.tree, ['its process tree listing did not finish within 0.3 s (a read of /proc can wait for ever on a process stuck in the kernel)']);
      assert.equal(endOf(cut), 'no exit; its process tree when the bound ended: its process tree listing did not finish within 0.3 s (a read of /proc can wait for ever on a process stuck in the kernel)');
    });

    it('keeps the lines the listing had when its bound ended, before the line that says it did not finish', { timeout: 20_000 }, async () => {
      const cut = await launchApp({
        ...CUT,
        treeBoundMs: 300,
        afterBound: (pid, lines) => {
          lines.push('its shell file shell-launch-6.json is not there', `pid ${pid}, parent 1, sleeping (S): not read yet`);
          return new Promise(() => undefined);
        },
      });
      assert.equal(typeof cut, 'object', cut);
      assert.equal(cut.tree.length, 3);
      assert.equal(cut.tree[0], 'its shell file shell-launch-6.json is not there');
      assert.match(cut.tree[1], /^pid \d+, parent 1, sleeping \(S\): not read yet$/);
      assert.match(cut.tree[2], /^its process tree listing did not finish within 0\.3 s/);
    });

    it('takes the lines the listing returns in time, as before', { timeout: 20_000 }, async () => {
      const cut = await launchApp({ ...CUT, treeBoundMs: 2000, afterBound: () => Promise.resolve(['a line']) });
      assert.deepEqual(cut.tree, ['a line']);
    });

    it('keeps the lines it had, and says what failed, when the listing rejects', { timeout: 20_000 }, async () => {
      const cut = await launchApp({
        ...CUT,
        treeBoundMs: 2000,
        afterBound: (pid, lines) => {
          lines.push('a line it had');
          return Promise.reject(new Error('EACCES: proc'));
        },
      });
      assert.deepEqual(cut.tree, ['a line it had', 'its process tree could not be read: EACCES: proc']);
    });

    it('catches a listing that throws before it returns anything, as it catches a rejection', { timeout: 20_000 }, async () => {
      const cut = await launchApp({
        ...CUT,
        treeBoundMs: 2000,
        afterBound: () => {
          throw new Error('not a function: proc');
        },
      });
      assert.equal(typeof cut, 'object', cut);
      assert.equal(cut.timedOut, true);
      assert.deepEqual(cut.tree, ['its process tree could not be read: not a function: proc']);
    });

    it('tells the end of its bound apart from a listing that gives no list in time: what the listing had put in partial, and no line that says it did not finish', { timeout: 20_000 }, async () => {
      const cut = await launchApp({
        ...CUT,
        treeBoundMs: 2000,
        afterBound: (pid, lines) => {
          lines.push('a line it had');
          return Promise.resolve(undefined);
        },
      });
      assert.equal(typeof cut, 'object', cut);
      assert.deepEqual(cut.tree, ['a line it had']);
      const bare = await launchApp({ ...CUT, treeBoundMs: 2000, afterBound: () => Promise.resolve(undefined) });
      assert.deepEqual(bare.tree, []);
      assert.equal(endOf(bare), 'no exit');
    });

    it('hands the listing a signal that aborts when its bound ends, for a listing that reads in a program of its own to end it', { timeout: 20_000 }, async () => {
      const signals = [];
      const cut = await launchApp({
        ...CUT,
        treeBoundMs: 300,
        afterBound: (pid, lines, signal) => {
          signals.push({ aborted: signal.aborted, signal });
          return new Promise(() => undefined);
        },
      });
      assert.equal(typeof cut, 'object', cut);
      assert.equal(signals.length, 1);
      assert.equal(signals[0].aborted, false, 'not aborted while the listing still had time');
      assert.equal(signals[0].signal.aborted, true, 'aborted once the bound ended');
    });

    it('lets the whole program end, with its own exit code, when the listing never settles: the timer does not keep it alive', () => {
      const script = [
        `import { launchApp } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'preflight-app.mjs')).href)};`,
        "const cut = await launchApp({ exe: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'], cwd: process.cwd(), env: {}, limitMs: 300, platform: 'linux', treeBoundMs: 300, afterBound: () => new Promise(() => {}) });",
        "process.exitCode = cut.timedOut && cut.tree.at(-1).includes('did not finish') ? 7 : 1;",
      ].join('\n');
      const ended = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(ended.signal, null, `it was cut at the test's bound: ${ended.stderr}`);
      assert.equal(ended.status, 7, ended.stderr);
    });
  });

  describe('the launch of the Linux smoke: the world\'s glue', () => {
    /** A fake launchApp that is cut at its bound and calls the hook it was given, as the real one does. */
    const cutLaunch = (seen) => async (options) => {
      seen.push(options);
      const tree = options.afterBound === undefined ? undefined : await options.afterBound(600, []);
      return { timedOut: true, code: null, ms: 20_000, output: '', smokeLines: [], engineLines: [], ...(tree === undefined ? {} : { tree }) };
    };
    const files = (name) => ({
      '/proc/uptime': '60.00 1.00\n',
      '/proc/600/stat': `600 (${name}) S 40 600 600 0 -1 4194560 100 0 0 0 1 1 0 0 20 0 1 0 5000 1000 100 18446744073709551615`,
      '/proc/600/cmdline': 'AIM.AppImage\0--appimage-extract-and-run\0',
    });
    /** The /proc of a machine with one process, 600. */
    const proc = (name) => ({
      readdir: () => Promise.resolve(['600']),
      readFile: (file) => (files(name)[file] === undefined ? Promise.reject(new Error('no such file')) : Promise.resolve(files(name)[file])),
    });
    /** A listing of the tree in this test's own process, over a made-up /proc. */
    const inProcess = (io) => ({ pid, progress }) => linuxTreeOf({ pid, io, progress });
    const own = { env: { A: '1' }, reportFile: '/w/work/shell-launch-6.json' };
    const run = { exe: '/w/work/AIM.AppImage' };

    it('says first that the launch\'s own shell file is not there, then its tree, and returns the launch with its shell file', async () => {
      const seen = [];
      const launched = await launchOne({ run, own, args: ['--x'], limitMs: 20_000, extraEnv: { B: '2' }, cwd: '/w', platform: 'linux', launch: cutLaunch(seen), exists: () => false, list: inProcess(proc('AIM')) });
      assert.equal(seen.length, 1);
      assert.deepEqual({ ...seen[0], afterBound: typeof seen[0].afterBound }, { exe: '/w/work/AIM.AppImage', args: ['--x'], cwd: '/w', env: { A: '1', B: '2' }, limitMs: 20_000, platform: 'linux', afterBound: 'function' });
      assert.equal(launched.reportFile, '/w/work/shell-launch-6.json');
      assert.deepEqual(launched.tree, ['its shell file shell-launch-6.json is not there', 'pid 600, parent 40, sleeping (S), wait channel unreadable, alive 10.0 s: AIM.AppImage --appimage-extract-and-run']);
    });

    it('says that the shell file is there when it is, asking for the launch\'s own file and no other', async () => {
      const asked = [];
      const launched = await launchOne({
        run,
        own,
        args: [],
        limitMs: 20_000,
        cwd: '/w',
        platform: 'linux',
        launch: cutLaunch([]),
        exists: (file) => {
          asked.push(file);
          return true;
        },
        list: inProcess(proc('AIM')),
      });
      assert.deepEqual(asked, ['/w/work/shell-launch-6.json']);
      assert.equal(launched.tree[0], 'its shell file shell-launch-6.json is there');
    });

    it('gives Windows no hook and no tree', async () => {
      const seen = [];
      const launched = await launchOne({ run, own, args: [], limitMs: 20_000, cwd: '/w', platform: 'win32', launch: cutLaunch(seen) });
      assert.equal(seen[0].afterBound, undefined);
      assert.equal(launched.tree, undefined);
      assert.equal(launched.reportFile, '/w/work/shell-launch-6.json');
    });

    it('stuckLaunchHook hands its lines to the partial list as they are known: the shell-file line first, then each process of the tree', async () => {
      const partial = [];
      const hook = stuckLaunchHook({ reportFile: '/w/work/shell-launch-6.json', exists: () => true, list: inProcess(proc('AIM')) });
      const lines = await hook(600, partial);
      assert.deepEqual(partial, lines);
      assert.equal(lines.length, 2);
    });

    it('stuckLaunchHook keeps the shell-file line and the processes it knows when a read of one process blocks', async () => {
      const partial = [];
      const blocked = { ...proc('AIM'), readFile: (file) => (file === '/proc/600/cmdline' ? new Promise(() => undefined) : proc('AIM').readFile(file)) };
      const hook = stuckLaunchHook({ reportFile: '/w/work/shell-launch-6.json', exists: () => false, list: inProcess(blocked) });
      void hook(600, partial);
      await sleepMs(100);
      assert.deepEqual(partial, ['its shell file shell-launch-6.json is not there', 'pid 600, parent 40, sleeping (S), wait channel unreadable, alive 10.0 s, program AIM: command line not read yet']);
    });

    it('stuckLaunchHook asks its listing for the launch\'s pid with the signal it is given, and reads apart from the smoke by default', async () => {
      const asked = [];
      const signal = new AbortController().signal;
      const hook = stuckLaunchHook({
        reportFile: '/w/work/shell-launch-6.json',
        exists: () => false,
        list: (options) => {
          asked.push(options);
          return Promise.resolve([]);
        },
      });
      assert.deepEqual(await hook(600, [], signal), ['its shell file shell-launch-6.json is not there', 'pid 600: no longer in /proc, nothing to list']);
      assert.equal(asked.length, 1);
      assert.equal(asked[0].pid, 600);
      assert.equal(asked[0].signal, signal);
      assert.equal(typeof asked[0].progress, 'function');
      const source = readFileSync(path.join(import.meta.dirname, 'preflight-app.mjs'), 'utf8');
      // The hook's default, and launchOne's, which hands it on.
      assert.match(source, /export function stuckLaunchHook\(\{ reportFile, exists = existsSync, list = linuxTreeApart \}\)/);
      assert.match(source, /export async function launchOne\(\{.*, exists = existsSync, list = linuxTreeApart \}\) \{\n {2}const afterBound = .*stuckLaunchHook\(\{ reportFile: own\.reportFile, exists, list \}\)/);
    });

    it('lets the whole program end, with its own code and its whole output, while a read of /proc stays blocked for ever in the listing (Linux only)', { skip: process.platform !== 'linux' && 'Linux only: it opens a FIFO that has no writer, which Windows has not' }, () => {
      const fake = mkdtempSync(path.join(tmpdir(), 'aim-fifo-proc-'));
      try {
        mkdirSync(path.join(fake, '600'));
        writeFileSync(path.join(fake, 'uptime'), files('AIM')['/proc/uptime']);
        writeFileSync(path.join(fake, '600', 'stat'), files('AIM')['/proc/600/stat']);
        writeFileSync(path.join(fake, '600', 'wchan'), 'do_wait');
        // A FIFO with no writer: its open waits for ever in one of Node's file threads, as the read of a stuck process's command line can.
        execFileSync('/usr/bin/mkfifo', [path.join(fake, '600', 'cmdline')]);
        const script = [
          `import { launchApp, stuckLaunchHook } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'preflight-app.mjs')).href)};`,
          `import { linuxTreeApart } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'app-inspect.mjs')).href)};`,
          `const afterBound = stuckLaunchHook({ reportFile: '/w/work/shell-launch-6.json', exists: () => false, list: (options) => linuxTreeApart({ ...options, pid: 600, proc: ${JSON.stringify(fake)} }) });`,
          "const cut = await launchApp({ exe: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'], cwd: process.cwd(), env: {}, limitMs: 300, platform: 'linux', treeBoundMs: 3000, afterBound });",
          String.raw`console.log(cut.tree.join('\n'));`,
          // A whole MiB after the tree, which an exit that cuts a pipe would lose.
          "process.stdout.write('x'.repeat(1024 * 1024));",
          'process.exitCode = cut.timedOut ? 7 : 1;',
        ].join('\n');
        const ended = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
        assert.equal(ended.signal, null, `it was cut at the test's bound: ${ended.stderr}`);
        assert.equal(ended.status, 7, ended.stderr);
        const said = ended.stdout.split('\n');
        assert.equal(said.length, 4, ended.stdout.slice(0, 2000));
        assert.equal(said[0], 'its shell file shell-launch-6.json is not there');
        assert.equal(said[1], 'pid 600, parent 40, sleeping (S), waiting in do_wait, alive 10.0 s, program AIM: command line not read yet', 'the wait channel is read by the smoke, only the command line by the reader');
        assert.match(said[2], /^its process tree listing did not finish within 3 s/);
        assert.equal(said[3], 'x'.repeat(1024 * 1024), 'the whole output is out');
      } finally {
        rmSync(fake, { recursive: true, force: true });
      }
    });
  });

  it('is what a real start of a program that does not exist comes to: the system\'s own code, not exit 1 and not no exit', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'aim-nostart-'));
    try {
      const outcome = await launchApp({ exe: path.join(folder, 'AIM.exe'), args: ['--quit'], cwd: folder, env: { SystemRoot: SYSTEM_ROOT }, limitMs: 20_000, platform: 'win32' });
      assert.equal(outcome.startFailure?.code, 'ENOENT');
      assert.match(outcome.startFailure.message, /^spawn .*AIM\.exe ENOENT$/);
      assert.match(outcome.startFailure.syscall, /^spawn /);
      assert.ok(Number.isInteger(outcome.startFailure.afterMs) && outcome.startFailure.afterMs >= 0);
      assert.equal(outcome.timedOut, false);
      assert.equal(outcome.code, null, 'it never exited');
      assert.equal(outcome.output, '');
      assert.match(endOf(outcome), /^could not be started \(ENOENT: spawn .*AIM\.exe ENOENT\)$/);
      assert.equal(endOf(outcome).split(path.join(folder, 'AIM.exe')).length - 1, 1, 'the event form already holds the path: it is not added again');
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('a program that starts and exits is still its exit code, with no start failure', async () => {
    const exits = await launchApp({ exe: process.execPath, args: ['-e', 'process.exit(3)'], cwd: tmpdir(), env: { SystemRoot: SYSTEM_ROOT }, limitMs: 60_000, platform: 'win32' });
    assert.deepEqual([exits.code, exits.timedOut, exits.startFailure], [3, false, undefined]);
    assert.equal(endOf(exits), 'exit 3');
  });

  it('is red on the first --quit, says what the system said, and fails the check that wants an exit 0 even if the launch carries one', async () => {
    const { world, logLines } = fakeWorld({ bareResults: [{ ...unstarted, code: 0 }] });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), new RegExp(String.raw`--quit with no AIM running: expected exit 0 at once with no output, observed could not be started \(EPERM: spawn C:\\app\\AIM\.exe EPERM\) after 43401 ms`));
  });

  it('is red for the second launch of the running app and for the quit of the running app, whatever exit code the launch carries', async () => {
    for (const [what, step] of [['second', 'second launch: expected the second AIM.exe to exit 0'], ['quit', 'quit: AIM.exe --quit: expected exit 0']]) {
      const { world, logLines } = fakeWorld();
      const launch = world.launch;
      let quits = 0;
      world.launch = async (run, args, limit, extraEnv) => {
        const made = await launch(run, args, limit, extraEnv);
        if (args.length > 0) quits += 1;
        const hit = what === 'second' ? args.length === 0 : quits === 3; // the third `--quit` of the run is the one against the running app
        return hit ? { ...made, ...unstarted, code: 0, ms: 9 } : made;
      };
      assert.equal(await runApp(world), 1, what);
      assert.match(logLines.find((l) => l.includes('FAILED at')), new RegExp(`${step}.*observed could not be started \\(EPERM`), what);
    }
  });

  it('is red when a long-running start could not be started, says what the system said, and does not call it an exit', async () => {
    const { world, calls, logLines } = fakeWorld();
    world.start = (run) => {
      calls.push(`start ${run.name}`);
      return { pid: undefined, result: { code: null, signal: null, startFailure: failure } };
    };
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.ok(failed.includes(`first start: the app ended while starting: expected it to run, observed ${SAID}`), failed);
    assert.ok(!failed.includes('"code":null'), 'the raw record is not shown');
  });

  /** A world whose first start of the main run ends at once with exit 0 (a second launch's end) and leaves `said` in the app's output after what was there before it. */
  const endsAtOnce = (said) => {
    const made = fakeWorld();
    const { world } = made;
    let output = 'a line of an earlier launch: process_singleton_win.cc:316 is not this one\n';
    let started = false;
    world.start = () => {
      if (started) throw new Error('only the first start is the point');
      started = true;
      output += said;
      return { pid: 4000, result: { code: 0, signal: null } };
    };
    world.appOutput = () => Promise.resolve(output);
    return made;
  };

  it('says, when a start ends while starting, the lines of THAT launch that come from Chromium\'s single-instance code, and no earlier one', async () => {
    const { world, logLines } = endsAtOnce(`${REFUSED_LOCK_LINE}\n[3184:1127/144041.459:ERROR:net\\disk_cache\\cache_util_win.cc:25] Unable to move the cache: Access is denied. (0x5)\n`);
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.ok(failed.includes(`first start: the app ended while starting: expected it to run, observed {"code":0,"signal":null}; the app's output of this launch holds 1 line from Chromium's single-instance code (process_singleton): ${JSON.stringify(REFUSED_LOCK_LINE)}`), failed);
    assert.ok(!failed.includes('an earlier launch'), 'a line of an earlier launch is not this one');
    assert.ok(!failed.includes('cache_util_win'), 'only the single-instance code\'s lines');
  });

  it('says that there were none when the launch that ended while starting printed no line from Chromium\'s single-instance code', async () => {
    const { world, logLines } = endsAtOnce('aim: something else\n');
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.ok(failed.includes('observed {"code":0,"signal":null}; the app\'s output of this launch holds no line from Chromium\'s single-instance code (process_singleton)'), failed);
    assert.ok(failed.includes('its smoke-mode lines: none printed'), failed);
  });

  it('quotes the smoke-mode lines of that launch too, so the shell\'s own "the single-instance lock was refused" shows', async () => {
    const refused = 'aim smoke: the single-instance lock was refused (another AIM runs, or one that is ending still holds the profile); this launch ends with exit 0';
    const { world, logLines } = endsAtOnce(`aim smoke: AIM_DESKTOP_SMOKE is set\n${refused}\n`);
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.ok(failed.includes(`its smoke-mode lines: 2 printed: "aim smoke: AIM_DESKTOP_SMOKE is set", ${JSON.stringify(refused)}`), failed);
  });

  it('says the output could not be read, and not that it held nothing, when reading it fails after the start', async () => {
    const { world, logLines } = endsAtOnce('');
    let reads = 0;
    world.appOutput = () => (++reads === 1 ? Promise.resolve('older\n') : Promise.reject(new Error('EBUSY')));
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.ok(failed.includes('observed {"code":0,"signal":null}; the app\'s output of this launch could not be read'), failed);
    assert.ok(!failed.includes('holds no line'), failed);
  });

  it('says the output could not be read when the file is shorter than where this launch began (it was replaced), and when the first read failed', async () => {
    const shorter = endsAtOnce('');
    let reads = 0;
    shorter.world.appOutput = () => Promise.resolve(++reads === 1 ? 'a long earlier output\n' : 'x');
    assert.equal(await runApp(shorter.world), 1);
    assert.ok(shorter.logLines.find((l) => l.includes('FAILED at')).includes("the app's output of this launch could not be read"));
    const first = endsAtOnce('');
    reads = 0;
    first.world.appOutput = () => (++reads === 1 ? Promise.reject(new Error('EBUSY')) : Promise.resolve(`earlier\n${REFUSED_LOCK_LINE}\n`));
    assert.equal(await runApp(first.world), 1);
    const failed = first.logLines.find((l) => l.includes('FAILED at'));
    assert.ok(failed.includes("the app's output of this launch could not be read"), failed);
    assert.ok(!failed.includes('process_singleton_win'), 'the earlier launches are not passed off as this one');
  });

  it('quotes at most five of the lines, and counts the rest', async () => {
    const lines = Array.from({ length: 7 }, (_, i) => `[1:1/1:ERROR:chrome\\browser\\process_singleton_win.cc:${100 + i}] line ${i}`);
    const { world, logLines } = endsAtOnce(`${lines.join('\n')}\n`);
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.ok(failed.includes('holds 7 lines from Chromium\'s single-instance code (process_singleton): '), failed);
    assert.ok(failed.includes('line 4"') && !failed.includes('line 5"') && failed.includes(' and 2 more'), failed);
  });
});

describe('singletonWordsOf: what a start that ended says of Chromium\'s single-instance code', () => {
  it('lists every such line of the output, one after the other, and counts them', () => {
    assert.equal(singletonWordsOf(`x\n${REFUSED_LOCK_LINE}\r\n[1:1/1:ERROR:chrome\\browser\\process_singleton_win.cc:99] second\n`), `holds 2 lines from Chromium's single-instance code (process_singleton): ${JSON.stringify(REFUSED_LOCK_LINE)}, "[1:1/1:ERROR:chrome\\\\browser\\\\process_singleton_win.cc:99] second"`);
  });

  it('matches the line of Chromium\'s Linux file (process_singleton_posix.cc) as it matches the Windows one, and keeps no other line', () => {
    const posix = '[3184:1127/144041.394:ERROR:chrome/browser/process_singleton_posix.cc:334] Failed to create /home/u/.config/AIM/SingletonLock: File exists (17)';
    assert.equal(singletonWordsOf(`aim smoke: AIM_DESKTOP_SMOKE is set\n${posix}\n[1:1/1:ERROR:dbus/bus.cc:406] Failed to connect to the bus\n`), `holds 1 line from Chromium's single-instance code (process_singleton): ${JSON.stringify(posix)}`);
  });

  it('says none for an empty output, and that it could not be read for no output at all', () => {
    assert.equal(singletonWordsOf(''), "holds no line from Chromium's single-instance code (process_singleton)");
    assert.equal(singletonWordsOf(undefined), 'could not be read');
  });
});

describe('a start that the system refuses at once (the start call throws on Windows: a zero-byte program is EFTYPE) is a start failure too', () => {
  const folders = [];
  afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });
  /** A program the system refuses to start: zero bytes (Windows throws EFTYPE from the start call; elsewhere the refusal comes as the child's error, EACCES). */
  function refused() {
    const folder = mkdtempSync(path.join(tmpdir(), 'aim-refused-'));
    folders.push(folder);
    const exe = path.join(folder, 'AIM.exe');
    writeFileSync(exe, '');
    return { folder, exe };
  }
  const CODE = /^(EFTYPE|EACCES|EPERM|UNKNOWN)$/;
  /** Waits for an event (the child's error) to give the process its result: a poll of at most five seconds, not a proof by elapsed time. */
  async function resultOf5s(proc) {
    for (let waited = 0; proc.result === undefined && waited < 200; waited += 1) await sleepMs(25); // NOSONAR S9382: a poll for an event
  }
  const env = { SystemRoot: SYSTEM_ROOT };

  it('launchApp: the outcome carries what the system said, the same record the error event gives, and is not rejected', async () => {
    const { folder, exe } = refused();
    const outcome = await launchApp({ exe, args: ['--quit'], cwd: folder, env, limitMs: 20_000, platform: 'win32' });
    assert.match(outcome.startFailure?.code, CODE);
    assert.equal(typeof outcome.startFailure.message, 'string');
    assert.ok(Number.isInteger(outcome.startFailure.afterMs) && outcome.startFailure.afterMs >= 0);
    assert.deepEqual([outcome.timedOut, outcome.code, outcome.output, outcome.smokeLines, outcome.engineLines], [false, null, '', [], []]);
    assert.ok(Number.isInteger(outcome.ms));
    assert.match(endOf(outcome), /^could not be started \((EFTYPE|EACCES|EPERM|UNKNOWN): /);
    // the thrown form's message is only "spawn EFTYPE": the text names the program all the same, and the event form (whose message holds the path) does not get it twice
    assert.equal(endOf(outcome).split(exe).length - 1, 1, endOf(outcome));
    assert.equal(outcome.startFailure.program, exe);
  });

  it('names the program once whatever shape the message of the system has: added when its message lacks the path, left alone when it holds it', () => {
    const lacking = startFailureOf(Object.assign(new Error('spawn EPERM'), { code: 'EPERM', syscall: 'spawn' }), 3, String.raw`C:\app\AIM.exe`);
    assert.equal(endOf({ startFailure: lacking }), String.raw`could not be started (EPERM: spawn EPERM, program C:\app\AIM.exe)`);
    const holding = startFailureOf(Object.assign(new Error(String.raw`spawn C:\app\AIM.exe ENOENT`), { code: 'ENOENT' }), 3, String.raw`C:\app\AIM.exe`);
    assert.equal(endOf({ startFailure: holding }), String.raw`could not be started (ENOENT: spawn C:\app\AIM.exe ENOENT)`);
    assert.equal(resultOf({ code: null, signal: null, startFailure: lacking }), String.raw`could not be started (EPERM: spawn EPERM, program C:\app\AIM.exe)`);
  });

  it('startApp: the result carries the failure, and the descriptor it opened for the app\'s output is closed and forgotten (a leaked one would keep the file locked)', async () => {
    const { folder, exe } = refused();
    const fds = new Set();
    const proc = startApp({ exe, cwd: folder, env, outFile: path.join(folder, 'app.out'), fds });
    await resultOf5s(proc); // the error event of the platforms that report it so
    assert.match(proc.result?.startFailure?.code, CODE);
    assert.deepEqual([proc.result.code, proc.result.signal], [null, null]);
    assert.equal(fds.size, 0);
    assert.match(resultOf(proc.result), /^could not be started \(/);
    rmSync(path.join(folder, 'app.out')); // fails on Windows if the descriptor were still open
  });

  it('startApp: hands its arguments to the program (a --quit that is dropped would start the app instead of quitting it), and none by default', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'aim-args-'));
    folders.push(folder);
    const fds = new Set();
    const printArguments = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))';
    const withArgs = startApp({ exe: process.execPath, args: ['-e', printArguments, '--', '--quit'], cwd: folder, env, outFile: path.join(folder, 'with.out'), fds });
    // No arguments: Node reads its program from the standard input, which is closed here, and ends at once.
    const bare = startApp({ exe: process.execPath, cwd: folder, env, outFile: path.join(folder, 'bare.out'), fds });
    await resultOf5s(withArgs);
    await resultOf5s(bare);
    assert.equal(withArgs.result?.code, 0);
    assert.equal(readFileSync(path.join(folder, 'with.out'), 'utf8'), '["--quit"]');
    assert.equal(bare.result?.code, 0);
    assert.equal(readFileSync(path.join(folder, 'bare.out'), 'utf8'), '');
  });

  it('startApp: a program that does not exist is the same record (the error event), and its descriptor is closed too', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'aim-refused-'));
    folders.push(folder);
    const fds = new Set();
    const missing = startApp({ exe: path.join(folder, 'none.exe'), cwd: folder, env, outFile: path.join(folder, 'a.out'), fds });
    await resultOf5s(missing);
    assert.equal(missing.result?.startFailure?.code, 'ENOENT');
    assert.equal(fds.size, 0);
  });

  it('startApp: the long-running start names the program too: its record carries it, and the sentence of resultOf holds the path once', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'aim-named-'));
    folders.push(folder);
    const exe = path.join(folder, 'none.exe');
    const missing = startApp({ exe, cwd: folder, env, outFile: path.join(folder, 'a.out'), fds: new Set() });
    await resultOf5s(missing);
    assert.equal(missing.result?.startFailure?.program, exe);
    const said = resultOf(missing.result);
    assert.match(said, /^could not be started [(]ENOENT: /);
    assert.equal(said.split(exe).length - 1, 1, said);
  });

  it('a start failure of something that is not an Error (a string, nothing at all) is still a record and a sentence: no read of .message throws', () => {
    assert.deepEqual(startFailureOf('boom', 5), { code: 'no code', message: 'boom', syscall: 'no system call', afterMs: 5 });
    const nothing = startFailureOf(undefined, 7, 'AIM.exe');
    assert.equal(nothing.message, 'undefined');
    assert.equal(endOf({ startFailure: nothing }), 'could not be started (no code: undefined, program AIM.exe)');
  });

  it('the whole text of a first --quit whose start call threw: what the system said, no smoke-mode line, and the one more identical launch, which is refused the same way', async () => {
    const { folder, exe } = refused();
    const { world, calls, logLines } = fakeWorld();
    world.launch = (run, args, limit, extraEnv) => {
      calls.push(extraEnv === undefined ? 'launch quit' : 'launch quit hostile');
      return launchApp({ exe, args, cwd: folder, env, limitMs: limit, platform: 'win32' });
    };
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.startsWith('preflight:app: FAILED at'));
    assert.match(failed, /^preflight:app: FAILED at --quit with no AIM running: expected exit 0 at once with no output, observed could not be started \((EFTYPE|EACCES|EPERM|UNKNOWN): [^)]*\) after \d+ ms; smoke mode's own line from it \(the only sign that the program's own code ran\): none printed; asked once more: could not be started \((EFTYPE|EACCES|EPERM|UNKNOWN): [^)]*\) after \d+ ms, smoke mode's own line from it: none printed$/);
    assert.deepEqual(calls.filter((c) => c.startsWith('launch')), ['launch quit', 'launch quit']);
  });
});

describe('the second ask waits until nothing of the first launch still runs, as the launches of a passing run do', () => {
  const unstarted = { code: null, timedOut: false, startFailure: { code: 'EPERM', message: 'spawn EPERM', syscall: 'spawn', afterMs: 5 }, ms: 5, output: '', smokeLines: [] };

  it('waits (the leftovers are looked at again) and says nothing of it when they clear', async () => {
    const { world, calls, logLines } = fakeWorld({ bareResults: [unstarted, { ms: 9 }] });
    const leftovers = world.leftovers;
    let looks = 0;
    world.leftovers = () => {
      looks += 1;
      calls.push('leftovers');
      return looks <= 2 ? Promise.resolve([{ pid: 4242, name: 'AIM.exe', path: 'AIM.exe' }]) : leftovers();
    };
    assert.equal(await runApp(world), 1);
    const order = calls.filter((c) => c === 'leftovers' || c.startsWith('launch'));
    assert.deepEqual(order.slice(0, 5), ['launch quit', 'leftovers', 'leftovers', 'leftovers', 'launch quit']);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.match(failed, /; asked once more: exit 0 after 9 ms/);
    assert.ok(!failed.includes('still running'));
  });

  it('says so, and still asks, when the programs of the first launch are still running when the wait runs out', async () => {
    const { world, calls, logLines } = fakeWorld({ bareResults: [unstarted, { ms: 9 }] });
    world.leftovers = () => Promise.resolve([{ pid: 4242, name: 'AIM.exe', path: 'AIM.exe' }]);
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.match(failed, /; asked once more \(AIM\.exe\(4242\) was still running 60 s after the first launch\): exit 0 after 9 ms/);
    assert.equal(calls.filter((c) => c.startsWith('launch')).length, 2);
  });
});

describe('the second ask is not made once the run was interrupted', () => {
  const unstarted = { code: null, timedOut: false, startFailure: { code: 'EPERM', message: 'spawn EPERM', syscall: 'spawn', afterMs: 5 }, ms: 5, output: '', smokeLines: [] };
  it('says it was not asked once more, and makes no second launch (it would take up to 70 s of a run that was told to stop)', async () => {
    const { world, calls, logLines } = fakeWorld({ bareResults: [unstarted] });
    world.leftovers = () => {
      world.interrupt();
      return Promise.resolve([]);
    };
    assert.equal(await runApp(world), 1);
    assert.equal(calls.filter((c) => c.startsWith('launch')).length, 1, 'the first launch only');
    assert.match(logLines.find((l) => l.includes('FAILED at')), /; not asked once more: the run was interrupted/);
  });
});

describe('the second ask is made whatever the wait before it does', () => {
  const unstarted = { code: null, timedOut: false, startFailure: { code: 'EPERM', message: 'spawn EPERM', syscall: 'spawn', afterMs: 5 }, ms: 5, output: '', smokeLines: [] };

  it('a wait that fails (the listing rejects) is said as the wait\'s failure, and the launch IS made and reported', async () => {
    const { world, calls, logLines } = fakeWorld({ bareResults: [unstarted, { ms: 9 }] });
    world.leftovers = () => Promise.reject(new Error('PowerShell is not answering'));
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.match(failed, /; asked once more \(the wait for the first launch's programs to end failed: PowerShell is not answering\): exit 0 after 9 ms, smoke mode's own line from it: 1 printed: /);
    assert.ok(!failed.includes('could not be made'), 'the launch was made');
    assert.equal(calls.filter((c) => c.startsWith('launch')).length, 2);
  });

  it('says "could not be made" only when the launch itself could not be made, and then still names the wait\'s failure', async () => {
    const { world, logLines } = fakeWorld({ bareResults: [unstarted] });
    world.leftovers = () => Promise.reject(new Error('PowerShell is not answering'));
    const launch = world.launch;
    let made = 0;
    world.launch = (run, args, limit, extraEnv) => {
      made += 1;
      return made === 2 ? Promise.reject(new Error('the process table is gone')) : launch(run, args, limit, extraEnv);
    };
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /; asked once more \(the wait for the first launch's programs to end failed: PowerShell is not answering\): could not be made: the process table is gone/);
  });
});

describe('the bare --quit that does not end as required is asked once more, as information', () => {
  const failure = { code: 'EPERM', message: String.raw`spawn C:\app\AIM.exe EPERM`, syscall: String.raw`spawn C:\app\AIM.exe`, afterMs: 43_401 };
  const unstarted = { code: null, timedOut: false, startFailure: failure, ms: 43_401, output: '', smokeLines: [] };
  /** The run's first four launches, as the fake world sees them: the first bare quit, then what follows it. */
  const bareLaunches = (limits) => limits.filter(([run, what]) => run === 'main' && what === 'quit');

  it('gives the lines the launch printed and the result of ONE more identical launch, and stays red whatever that does (the exact text)', async () => {
    const { world, calls, limits, logLines } = fakeWorld({ bareResults: [unstarted, { ms: 2301 }] });
    assert.equal(await runApp(world), 1);
    const run = runPaths({ name: 'main', appDir: APP, webPort: 8123, workerPort: 8124, version: '1.19.0' });
    // The launch asked once more is the run's second: it says the file of its own it was told.
    const line = `aim smoke: AIM_DESKTOP_SMOKE is set: this run writes ${path.join(run.workDir, 'shell-launch-2.json')} and opens no link of the page in the system's browser`;
    assert.equal(
      logLines.find((l) => l.startsWith('preflight:app: FAILED at')),
      `preflight:app: FAILED at --quit with no AIM running: expected exit 0 at once with no output, observed could not be started (EPERM: spawn C:\\app\\AIM.exe EPERM) after 43401 ms; smoke mode's own line from it (the only sign that the program's own code ran): none printed; asked once more: exit 0 after 2301 ms, smoke mode's own line from it: 1 printed: ${JSON.stringify(line)}`,
    );
    // The one more launch is a warm one (the warm bound) and the only call added: nothing else of the run's order changed.
    assert.deepEqual(bareLaunches(limits).map(([, , limit]) => limit), [LIMITS.quitNothingMs, LIMITS.quitWarmMs]);
    assert.deepEqual(calls, ['build', 'prepare', 'launch quit', 'launch quit', 'show main', 'keep', 'stop impostor', 'stop standin', 'cleanup']);
  });

  it('stays red when the second launch fails too, and says how: could not be started, a timeout, or a printed line', async () => {
    const again = [
      [{ ...unstarted, ms: 1200 }, /asked once more: could not be started \(EPERM: spawn C:\\app\\AIM\.exe EPERM\) after 1200 ms/],
      [{ timedOut: true, code: null, ms: 70_000 }, /asked once more: no exit after 70000 ms/],
      [{ code: 1, output: 'bad option', ms: 40 }, /asked once more: exit 1 after 40 ms, and printed "bad option"/],
    ];
    for (const [second, expected] of again) {
      const { world, logLines } = fakeWorld({ bareResults: [unstarted, second] });
      assert.equal(await runApp(world), 1);
      assert.match(logLines.find((l) => l.includes('FAILED at')), expected);
    }
  });

  it('gives how many smoke-mode lines the launch printed, and every one of them in the order they came (the first says smoke mode is on, the next ones say why the launch ended)', async () => {
    const lines = ['aim smoke: AIM_DESKTOP_SMOKE is set: one', 'aim smoke: AIM_DESKTOP_SMOKE is set: two'];
    const { world, logLines } = fakeWorld({ bareResults: [{ code: 1, ms: 5, smokeLines: lines }, { code: 1, ms: 6, smokeLines: [] }] });
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.ok(failed.includes('observed exit 1 after 5 ms; smoke mode\'s own line from it (the only sign that the program\'s own code ran): 2 printed: "aim smoke: AIM_DESKTOP_SMOKE is set: one", "aim smoke: AIM_DESKTOP_SMOKE is set: two"'), failed);
    assert.ok(failed.includes('asked once more: exit 1 after 6 ms, smoke mode\'s own line from it: none printed'), failed);
  });

  it('a first --quit that ended because the plan failed shows both of its smoke-mode lines, the reason being the second, and the same for the launch asked once more', async () => {
    const on = 'aim smoke: AIM_DESKTOP_SMOKE is set: this run writes shell.json';
    const why = "aim smoke: the launch cannot go on (AIM.exe --quit) and ends with exit 1: AIM cannot find the user's home folder to keep its data in";
    const { world, logLines } = fakeWorld({ bareResults: [{ code: 1, ms: 43_664, smokeLines: [on, why] }, { code: 1, ms: 316, smokeLines: [on, why] }] });
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    const printed = `2 printed: ${JSON.stringify(on)}, ${JSON.stringify(why)}`;
    assert.ok(failed.includes(`observed exit 1 after 43664 ms; smoke mode's own line from it (the only sign that the program's own code ran): ${printed}; asked once more: exit 1 after 316 ms, smoke mode's own line from it: ${printed}`), failed);
  });

  it('does the same for the launch with the hostile environment, once more with the same environment', async () => {
    const { world, calls, limits, logLines } = fakeWorld({ bareResults: [{}, { code: 9, ms: 5, output: 'node: bad option: --quit' }, { ms: 77 }] });
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.match(failed, /--quit with ELECTRON_RUN_AS_NODE and NODE_OPTIONS set: expected exit 0 at once with no output \(both ignored\), observed exit 9 after 5 ms, and printed "node: bad option: --quit"; smoke mode's own line from it .*: 1 printed: .*; asked once more: exit 0 after 77 ms, smoke mode's own line from it: 1 printed: /);
    assert.deepEqual(calls.filter((c) => c.startsWith('launch')), ['launch quit', 'launch quit hostile', 'launch quit hostile']);
    assert.deepEqual(bareLaunches(limits).map(([, , limit]) => limit), [LIMITS.quitNothingMs, LIMITS.quitWarmMs, LIMITS.quitWarmMs]);
  });

  it('does not ask again when the launch passes: a whole good run makes exactly the two bare launches before the first start', async () => {
    const { world, calls, logLines } = fakeWorld();
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.deepEqual(calls.slice(0, calls.indexOf('start main')).filter((c) => c.startsWith('launch')), ['launch quit', 'launch quit hostile']);
  });

  it('does not ask again for the other failure of the same launch (the smoke-mode line), which is not an end that was not as required', async () => {
    const { world, calls } = fakeWorld({ noSmokeLine: true });
    assert.equal(await runApp(world), 1);
    assert.deepEqual(calls.filter((c) => c.startsWith('launch')), ['launch quit']);
  });

  it('says so, and stays red, when the launch asked once more cannot even be made', async () => {
    const { world, logLines } = fakeWorld({ bareResults: [unstarted] });
    const launch = world.launch;
    let made = 0;
    world.launch = (run, args, limit, extraEnv) => {
      made += 1;
      return made === 2 ? Promise.reject(new Error('the process table is gone')) : launch(run, args, limit, extraEnv);
    };
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /asked once more: could not be made: the process table is gone/);
  });

  it('prints how long the copy of the app took and how long after its end the first launch began, as information only', async () => {
    const { world, logLines } = fakeWorld();
    world.prepare = async () => {
      await world.sleep(4200);
    };
    world.pathProblems = () => {
      world.sleep(900); // the clock of the fake world moves at once
      return [];
    };
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.ok(logLines.includes('preflight:app: the copy of the unpacked app took 4200 ms'), logLines.join('\n'));
    assert.ok(logLines.includes('preflight:app: the first launch began 900 ms after the copy ended'), logLines.join('\n'));
    const copy = logLines.indexOf('preflight:app: the copy of the unpacked app took 4200 ms');
    assert.ok(copy < logLines.indexOf('preflight:app: the first launch began 900 ms after the copy ended'));
    assert.ok(logLines.indexOf('preflight:app: the first launch began 900 ms after the copy ended') < logLines.findIndex((l) => l.startsWith('preflight:app: --quit with no AIM running: exit 0 after')));
  });
});

describe('standinProcess (the leftover run\'s stand-in, run here on this Node)', () => {
  it('waits, and holds the port only after it is told to', async () => {
    const net = await import('node:net');
    const port = await new Promise((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const { port: got } = s.address();
        s.close(() => resolve(got));
      });
    });
    const standin = standinProcess(process.execPath, port, { SystemRoot: SYSTEM_ROOT });
    try {
      await standin.ready;
      const before = await new Promise((resolve) => {
        const s = net.createServer().listen({ port, host: '127.0.0.1', exclusive: true }, () => s.close(() => resolve(true)));
        s.once('error', () => resolve(false));
      });
      assert.equal(before, true, 'it holds nothing before it is told to');
      assert.equal(await standin.listen(20_000), true);
      const during = await new Promise((resolve) => {
        const s = net.createServer().listen({ port, host: '127.0.0.1', exclusive: true }, () => s.close(() => resolve(true)));
        s.once('error', () => resolve(false));
      });
      assert.equal(during, false, 'it holds the port once it said so');
    } finally {
      standin.stop();
    }
  });
});

describe('foldersLine: what the app says its home and Pictures folders are (information, never judged)', () => {
  it('names both folders as the app reported them', () => {
    assert.equal(
      foldersLine({ app: { paths: { home: String.raw`C:\Users\José Müller`, pictures: String.raw`C:\Users\José Müller\Pictures` } } }),
      String.raw`preflight:app: the app says its home folder is C:\Users\José Müller and its Pictures folder is C:\Users\José Müller\Pictures`,
    );
  });

  it("gives the shell's own words when the system named no Pictures folder, so the console shows whether it did", () => {
    const none = "(the system names none: Failed to get 'pictures' path)";
    assert.equal(foldersLine({ app: { paths: { home: String.raw`C:\Users\x`, pictures: none } } }), `preflight:app: the app says its home folder is C:\\Users\\x and its Pictures folder is ${none}`);
  });

  it('says so when the file has no such fact', () => {
    const nothing = 'preflight:app: the app says its home folder is (not reported) and its Pictures folder is (not reported)';
    assert.equal(foldersLine({ app: { paths: {} } }), nothing);
    assert.equal(foldersLine({}), nothing);
  });

  it('is printed once even when the first start\'s file is red (before it is judged), and the run is red as before', async () => {
    const { world, logLines } = fakeWorld({ report: { stage: 'checked', errors: [], page: undefined } });
    assert.equal(await runApp(world), 1);
    const lines = logLines.filter((l) => l.startsWith('preflight:app: the app says its home folder is'));
    assert.equal(lines.length, 1, logLines.join('\n'));
    assert.ok(logLines.indexOf(lines[0]) < logLines.findIndex((l) => l.startsWith('preflight:app: FAILED at')));
    assert.match(logLines.find((l) => l.startsWith('preflight:app: FAILED at')), /the shell's file \(the first start\):\n {2}- the app page was never asked/);
  });

  it('is printed before the failure when the first start never reaches its stage, from the last file read (the file held the app\'s facts)', async () => {
    const { world, logLines } = fakeWorld({ report: { stage: 'starting', errors: [], page: undefined } });
    assert.equal(await runApp(world), 1);
    const lines = logLines.filter((l) => l.startsWith('preflight:app: the app says its home folder is'));
    assert.deepEqual(lines, ['preflight:app: the app says its home folder is C:\\Users\\real and its Pictures folder is C:\\Users\\real\\Pictures']);
    const failedAt = logLines.findIndex((l) => l.startsWith('preflight:app: FAILED at'));
    assert.ok(failedAt > logLines.indexOf(lines[0]), logLines.join('\n'));
    assert.match(logLines[failedAt], new RegExp(`first start: expected the shell's file to reach the stage within ${LIMITS.startMs / 1000} s, observed stage starting`));
  });

  it('says the failure alone, and throws nothing of its own, when the file never held the app\'s facts', async () => {
    const { world, logLines } = fakeWorld({ report: { stage: 'starting', errors: [], page: undefined, app: undefined } });
    assert.equal(await runApp(world), 1);
    assert.deepEqual(logLines.filter((l) => l.startsWith('preflight:app: the app says its')), []);
    const failed = logLines.find((l) => l.startsWith('preflight:app: FAILED at'));
    assert.match(failed, /first start: expected the shell's file to reach the stage within \d+ s, observed stage starting/);
  });

  it('is printed once, after the first start, and a run that is green still passes', async () => {
    const { world, logLines } = fakeWorld();
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    const lines = logLines.filter((l) => l.startsWith('preflight:app: the app says its home folder is'));
    assert.deepEqual(lines, ['preflight:app: the app says its home folder is C:\\Users\\real and its Pictures folder is C:\\Users\\real\\Pictures']);
  });
});

describe('runApp: the window\'s page events are said on the first start, and on a read-only run that is red', () => {
  const APP_ADDRESS = 'http://127.0.0.1:56057/';
  const EVENTS = [
    { ms: 5, event: 'start', url: 'file:///C:/x/status.html?heading=a' },
    { ms: 900, event: 'start', url: APP_ADDRESS },
    { ms: 901, event: 'fail', url: 'file:///C:/x/status.html?heading=a', code: -3, description: 'ERR_ABORTED' },
    { ms: 1500, event: 'finish', url: APP_ADDRESS },
  ];
  const LINE = "preflight:app: first start: the window's page events: start status.html at 5 ms, start http://127.0.0.1:56057/ at 900 ms, fail status.html (-3 ERR_ABORTED) at 901 ms, finish http://127.0.0.1:56057/ at 1500 ms";
  const eventsLines = (logLines) => logLines.filter((l) => l.includes("the window's page events"));

  it('logs the first start\'s events right after the folders line, before the shell file is judged, on a pass too', async () => {
    const { world, logLines } = fakeWorld({ report: { pageEvents: EVENTS } });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.deepEqual(eventsLines(logLines), [LINE]);
    const folders = logLines.findIndex((l) => l.startsWith('preflight:app: the app says its home folder is'));
    assert.equal(logLines.indexOf(LINE), folders + 1, logLines.join('\n'));
  });

  it('logs them before the failure when the first start\'s window loaded the app\'s address only', async () => {
    const { world, logLines } = fakeWorld({ report: { pageEvents: EVENTS, loads: [APP_ADDRESS], shellPages: [] } });
    assert.equal(await runApp(world), 1);
    const failed = logLines.findIndex((l) => l.startsWith("preflight:app: FAILED at the shell's file (the first start)"));
    assert.ok(failed >= 0, logLines.join('\n'));
    assert.equal(logLines.indexOf(LINE), logLines.findIndex((l) => l.startsWith('preflight:app: the app says its home folder is')) + 1);
    assert.ok(logLines.indexOf(LINE) < failed, logLines.join('\n'));
    assert.match(logLines[failed], /the first page the window loads: expected the shell's starting page \(file:\), observed http:\/\/127\.0\.0\.1:56057\//);
  });

  it('says none recorded when the file has no page events', async () => {
    const { world, logLines } = fakeWorld();
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.deepEqual(eventsLines(logLines), ["preflight:app: first start: the window's page events: none recorded"]);
  });

  it('says nothing of the events on a green read-only run, and says them before the failure on a red one', async () => {
    const green = fakeWorld();
    assert.equal(await runApp(green.world), 0, green.logLines.join('\n'));
    assert.equal(eventsLines(green.logLines).filter((l) => l.startsWith('preflight:app: read-only run:')).length, 0);
    const red = fakeWorld({ readOnlyReport: { pageEvents: EVENTS, loads: [APP_ADDRESS], shellPages: [] } });
    assert.equal(await runApp(red.world), 1);
    const said = red.logLines.indexOf(LINE.replace('first start', 'read-only run'));
    const failed = red.logLines.findIndex((l) => l.startsWith("preflight:app: FAILED at the shell's file (the read-only run)"));
    assert.ok(said >= 0 && failed > said, red.logLines.join('\n'));
  });
});

describe('runApp: the window\'s page events are said where a start never reaches its stage', () => {
  const STARTING_ONLY = [{ ms: 5, event: 'start', url: 'file:///C:/x/status.html?heading=a' }];
  const LINE = "preflight:app: first start: the window's page events: start status.html at 5 ms";
  const eventsLines = (logLines) => logLines.filter((l) => l.includes("the window's page events"));

  it('logs them before the failure when the first start\'s file never reaches checked', async () => {
    const { world, logLines } = fakeWorld({ report: { stage: 'starting', errors: [], page: undefined, pageEvents: STARTING_ONLY } });
    assert.equal(await runApp(world), 1);
    assert.deepEqual(eventsLines(logLines), [LINE]);
    const failed = logLines.findIndex((l) => l.startsWith('preflight:app: FAILED at'));
    const folders = logLines.findIndex((l) => l.startsWith('preflight:app: the app says its home folder is'));
    assert.equal(logLines.indexOf(LINE), folders + 1, logLines.join('\n'));
    assert.ok(failed > logLines.indexOf(LINE), logLines.join('\n'));
    assert.match(logLines[failed], /first start: expected the shell's file to reach the stage within/);
  });

  it('logs them before the failure when a start ends while starting and its file is there', async () => {
    const { world, calls, logLines } = fakeWorld({ report: { pageEvents: STARTING_ONLY } });
    // The app writes its file and then ends: the start has ended by the time the run reads the file a second time.
    const read = world.report;
    let reads = 0;
    world.report = (run) => {
      reads += 1;
      return read(run);
    };
    world.start = (run) => {
      calls.push(`start ${run.name}`);
      return { pid: undefined, get result() { return reads > 0 ? { code: 1, signal: null } : undefined; } };
    };
    assert.equal(await runApp(world), 1);
    assert.deepEqual(eventsLines(logLines), [LINE]);
    const failed = logLines.findIndex((l) => l.startsWith('preflight:app: FAILED at'));
    assert.ok(failed > logLines.indexOf(LINE), logLines.join('\n'));
    assert.match(logLines[failed], /first start: the app ended while starting/);
  });

  it('logs no events line when the start has no shell file at all', async () => {
    const { world, logLines } = fakeWorld({ noReport: true });
    assert.equal(await runApp(world), 1);
    assert.deepEqual(eventsLines(logLines), []);
  });

  it('logs the line once on a first start that reaches its stage and fails the judgement (the other place says it)', async () => {
    const { world, logLines } = fakeWorld({ report: { pageEvents: STARTING_ONLY, loads: ['http://127.0.0.1:56057/'], shellPages: [] } });
    assert.equal(await runApp(world), 1);
    assert.deepEqual(eventsLines(logLines), [LINE]);
  });
});

describe('keptLogFiles: what a run keeps for a red build', () => {
  const run = (folder) => ({ name: 'main', workDir: path.join(folder, 'work'), logFile: path.join(folder, 'local', 'AIM', 'logs', 'aim.log'), shellFile: path.join(folder, 'work', 'shell.json'), outFile: path.join(folder, 'work', 'out.txt') });

  it('names the shell\'s log and its older part, beside the server\'s log, under the run\'s name; a file that is not there is not named', () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'aim-kept-é '));
    try {
      const logs = path.join(folder, 'local', 'AIM', 'logs');
      mkdirSync(logs, { recursive: true });
      mkdirSync(path.join(folder, 'work'), { recursive: true });
      for (const name of ['aim.log', 'shell.log', 'shell.log.old']) writeFileSync(path.join(logs, name), name);
      writeFileSync(path.join(folder, 'work', 'shell-launch-1.json'), '{}');
      assert.deepEqual(keptLogFiles(run(folder)).map(({ from, name }) => [path.relative(folder, from), name]), [
        [path.join('local', 'AIM', 'logs', 'aim.log'), 'main-aim.log'],
        [path.join('work', 'shell-launch-1.json'), 'main-shell-launch-1.json'],
        [path.join('local', 'AIM', 'logs', 'shell.log'), 'main-shell.log'],
        [path.join('local', 'AIM', 'logs', 'shell.log.old'), 'main-shell.log.old'],
      ]);
      rmSync(path.join(logs, 'shell.log.old'));
      assert.deepEqual(keptLogFiles(run(folder)).map(({ name }) => name), ['main-aim.log', 'main-shell-launch-1.json', 'main-shell.log']);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('names nothing of a run that left no files', () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'aim-kept-'));
    try {
      assert.deepEqual(keptLogFiles(run(folder)), []);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe('runApp: the kill run samples the killed AIM.exe while it waits for its exit, as information only', () => {
  const STAGE = 'preflight:app: kill run: ';
  const WORDS = 'samples of the killed AIM.exe (pid 110), every 2 s from the kill: ';
  const sampleLinesOf = (logLines) => logLines.filter((l) => l.startsWith(`${STAGE}${WORDS}`));

  it('takes samples while the exit is not yet seen, and says in one line what they showed: the counts, the CPU time, and what of the tree outlived the exit', async () => {
    const { world, logLines, sampled } = fakeWorld({ shellLingersMs: 6000, cpuMsPerSample: 100 });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    const lines = sampleLinesOf(logLines);
    assert.equal(lines.length, 1, lines.join('\n'));
    assert.deepEqual(sampled[0], [110, 111, 112, 113, 114, 116], 'the first read asks about the whole tree seen before the kill');
    const [, answered, firstAt, lastAt, lastThreads, lastHandles, cpu] = /: (\d+) answered \(the first at (\d+) ms and the last at (\d+) ms after the kill\); threads 30 then (\d+); handles 800 then (\d+); CPU time advanced by (\d+) ms between the first and the last sample \(kernel \d+ ms, user \d+ ms\); /.exec(lines[0]) ?? [];
    assert.ok(Number(answered) >= 2 && Number(answered) <= sampled.length, lines[0]);
    assert.ok(Number(lastAt) > Number(firstAt) && Number(lastThreads) < 30 && Number(lastHandles) < 800 && Number(cpu) > 0, lines[0]);
    assert.match(lines[0], /; outlived by node\.exe\(112\) \(listed when the listing answered, \d+ ms after the kill\), node\.exe\(113\) \(listed when the listing answered, \d+ ms after the kill\), node\.exe\(114\) \(listed when the listing answered, \d+ ms after the kill\), ffmpeg\.exe\(116\) \(listed when the listing answered, \d+ ms after the kill\)$/);
    assert.ok(logLines.indexOf(lines[0]) > logLines.indexOf('preflight:app: start right after the kill: start'), 'the line comes after the restart began: it is made at once');
  });

  it('says that the CPU time did not advance when it did not', async () => {
    const { world, logLines } = fakeWorld({ shellLingersMs: 6000 });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.match(sampleLinesOf(logLines)[0], /; CPU time did not advance between the first and the last sample \(it had used 1200 ms\); /);
  });

  it('stops asking when the exit is seen: no read is made after the line', async () => {
    const { world, logLines, sampled } = fakeWorld({ shellLingersMs: 6000 });
    const log = world.log;
    const readsAtTheLine = [];
    world.log = (line) => {
      if (line.startsWith(`${STAGE}${WORDS}`)) readsAtTheLine.push(sampled.length);
      log(line);
    };
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.deepEqual(readsAtTheLine.length, 1);
    // One turn of the event loop: whatever promises a sampler that was not stopped would still run (up to the fake's cap of reads) run before it.
    await nextTurn();
    assert.equal(sampled.length, readsAtTheLine[0], 'the sampler went on after the exit was seen');
  });

  it('dates what outlived the exit by the moment the listing that saw it answered, not by the moment it was asked for', async () => {
    const { world, logLines } = fakeWorld({ shellLingersMs: 6000 });
    const list = world.list;
    // The listing right after the exit takes 1500 ms (the stack tells the look of the wait for the exit from the others).
    world.list = async () => {
      const asked = new Error('who asks').stack;
      const rows = await list();
      if (asked.includes('listingOf')) await world.sleep(1500);
      return rows;
    };
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    const exitedAt = Number(/the killed AIM\.exe \(pid 110\) exited (\d+) ms after the kill/.exec(logLines.join('\n'))?.[1]);
    const seenAt = Number(/outlived by node\.exe\(112\) \(listed when the listing answered, (\d+) ms after the kill\)/.exec(sampleLinesOf(logLines)[0])?.[1]);
    assert.ok(seenAt >= exitedAt + 1500, `seen at ${seenAt} ms, exit seen at ${exitedAt} ms, and the listing took 1500 ms`);
  });

  it('counts the samples that failed and names why, and the run goes on and is green', async () => {
    const { world, logLines } = fakeWorld({ shellLingersMs: 6000, sampleErrors: 2 });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.match(sampleLinesOf(logLines)[0], /; 2 samples failed \(PowerShell did not answer\)$/);
  });

  it('lets the exit be seen when a sample never answers: the run is green, and the line says that one had not answered', async () => {
    const { world, calls, logLines, sampled } = fakeWorld({ shellLingersMs: 6000, sampleHangs: true });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.equal(calls.filter((c) => c === 'start main').length, 4, 'the app was started again, and again by the relaunch');
    assert.equal(sampled.length, 1, 'no second read is asked for while the first has not answered');
    assert.match(sampleLinesOf(logLines)[0], /: none answered before the wait ended; outlived by node\.exe\(112\) .*; 1 sample asked at \d+ ms had not answered$/);
  });

  it('says that no sample had answered when the exit was seen before the first one did, and that the late answer changes nothing', async () => {
    const { world, logLines } = fakeWorld({ sampleLate: true });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.match(sampleLinesOf(logLines)[0], /: none answered before the wait ended; .*; 1 sample asked at \d+ ms had not answered$/);
  });

  it('puts the samples in the sentence of a bound that ran out, and the bound is still the exit\'s', async () => {
    const { world, calls, logLines, sampled } = fakeWorld({ shellStays: true });
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.match(failed, /kill run: expected the killed AIM\.exe \(pid 110\) to exit within 240 s after the kill, observed no exit, and it is still listed at that moment \(Windows had not finished ending the dead process in that time; whether the new start got the profile's single-instance lock is said by its own lines, not by this exit\); samples of the killed AIM\.exe \(pid 110\), every 2 s from the kill: \d+ answered \(the first at \d+ ms and the last at \d+ ms after the kill\); threads 30 then \d+; handles 800 then \d+; CPU time did not advance between the first and the last sample \(it had used 1200 ms\); still listed at the last look: /);
    assert.ok(sampled.length > 2, 'it sampled while it waited for the bound');
    assert.equal(LIMITS.killGoneMs, 240_000, 'the bound is four minutes');
    assert.equal(calls.filter((c) => c === 'start main').length, 3, 'the restart was made at once');
  });

  it('puts the samples in the sentence of a bound that ran out even when every sample hangs', async () => {
    const { world, logLines } = fakeWorld({ exitNeverSeen: true, sampleHangs: true });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /observed no exit, and it is not listed at that moment \(Windows had not finished ending the dead process in that time; whether the new start got the profile's single-instance lock is said by its own lines, not by this exit\); samples of the killed AIM\.exe \(pid 110\), every 2 s from the kill: none answered before the wait ended; .*; 1 sample asked at \d+ ms had not answered/);
  });

  it('asks for nothing more when the wait is cut short: a run that was interrupted at the wait leaves no read going on', async () => {
    const { world, logLines, sampled, held } = fakeWorld({ shellStays: true, sampleHeld: true });
    const sample = world.sample;
    world.sample = (pids) => {
      world.interrupt();
      return sample(pids);
    };
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /interrupted \(Ctrl\+C or SIGTERM\)/);
    const readsAtTheEnd = sampled.length;
    // The reads that are still out are answered one after the other, as many as 50 times: a sampler that is still running asks again after each, and the case says so.
    for (let answers = 0; answers < 50 && held.length > 0; answers += 1) {
      held.shift()();
      await nextTurn(); // NOSONAR S9382: one answer, then what it makes of it
    }
    assert.equal(sampled.length, readsAtTheEnd, `${sampled.length} reads after ${readsAtTheEnd} at the end of the run`);
  });

  it('says Defender\'s real-time protection once, at the start of the run, before anything is built', async () => {
    const { world, logLines, defenderAsked } = fakeWorld();
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    const lines = logLines.filter((l) => l.includes('Defender'));
    assert.deepEqual(lines, ['preflight:app: Defender\'s real-time protection is on, as Get-MpComputerStatus reports it (RealTimeProtectionEnabled True, IsTamperProtected True)']);
    assert.equal(defenderAsked.count, 1);
    assert.ok(logLines.indexOf(lines[0]) < logLines.indexOf('preflight:app: building the unpacked app (and nothing the packager would download)'));
  });

  it('says that Defender\'s real-time protection is off, and that it could not be read, and the run is green either way', async () => {
    const off = fakeWorld({ defender: 'off' });
    assert.equal(await runApp(off.world), 0, off.logLines.join('\n'));
    assert.deepEqual(off.logLines.filter((l) => l.includes('Defender')), ['preflight:app: Defender\'s real-time protection is off, as Get-MpComputerStatus reports it (RealTimeProtectionEnabled False, IsTamperProtected True)']);
    const unreadable = fakeWorld({ defender: 'unreadable' });
    assert.equal(await runApp(unreadable.world), 0, unreadable.logLines.join('\n'));
    assert.deepEqual(unreadable.logLines.filter((l) => l.includes('Defender')), ['preflight:app: Defender\'s real-time protection could not be read: Get-MpComputerStatus : not available']);
  });
});
