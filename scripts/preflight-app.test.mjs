// The app smoke's own logic (scripts/preflight-app.mjs, Task 222), run on a fake world: no Electron, no app, no build. The real run is `corepack pnpm preflight:app`.
// Each case is one way the run can end: it passes, a step is red (the message must say the step, what was expected and what was observed), the run is interrupted, or the
// clean-up itself has a problem. The clean-up must happen in every one of them, and nothing may be left running that the fake world still lists.
import assert from 'node:assert/strict';
import console from 'node:console';
import process from 'node:process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { SMOKE_VARIABLE, SMOKE_FORMAT, STATE_WAIT_MS } from '../apps/desktop/src/smoke.ts';
import { PREVIOUS_RUN_WAITING_LINE, previousRunStoppedLine } from '../apps/desktop/src/previous-run.ts';
import { portTakenText } from '../apps/desktop/src/texts.ts';
import { BRIDGE_KEYS } from './app-checks.mjs';
import { defenderLine, parseDefender, parseSampleRows, sampleCommand, sampleProcesses, sampleWords, startSampler } from './kill-sample.mjs';
import { ENCODE_LIMIT_MS } from './preflight-native.mjs';
import {
  APP_FOLDER, LIMITS, foldersLine, NOT_BUILT_LINE, RUN_AS_NODE_LINE, SMOKE_DIR, USER_FOLDER, appEnv, appPath, appSupported, buildArgs, earlyQuitLimitMs, endOf, hasRunAsNode, impostorServer, launchApp, main, manifestOf, printedOf,
  resultOf, runApp, runPaths, singletonWordsOf, stageOf, standinProcess, startApp, startFailureOf, stepFailure,
} from './preflight-app.mjs';

const { fetch } = globalThis;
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

  it('is built for Windows only, and says so in one line elsewhere', () => {
    assert.equal(appSupported('win32'), true);
    assert.equal(appSupported('linux'), false);
    assert.match(NOT_BUILT_LINE('linux'), /^preflight:app: the desktop app is not built on linux yet .*wave 4.*nothing to do$/);
  });

  it('main prints that line and passes where the app is not built, without building anything', async () => {
    const lines = [];
    const log = console.log;
    console.log = (line) => lines.push(line);
    try {
      assert.equal(await main([], 'linux'), 0);
    } finally {
      console.log = log;
    }
    assert.deepEqual(lines, [NOT_BUILT_LINE('linux')]);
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
    loads: ['file:///C:/x/starting.html', `${run.origin}/`],
    shellPages: [{ url: 'file:///C:/x/starting.html', bridge: 'undefined', shown: 'Starting AIM…' }],
    page: {
      url: `${run.origin}/`, title: 'AIM', stateStatus: 200, serviceOk: true, hasRequire: false, hasProcess: false, bridge: { keys: [...BRIDGE_KEYS], version: '1.19.0', platform: 'win32', importFolderNote: null }, settings: {}, frameBridge: 'undefined',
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
    inputs: { delivered: ['f5', 'ctrl+r', 'ctrl+shift+i'], devToolsOpened: false, loadsBefore: 2, loadsAfter: 2, loadStartsBefore: 1, loadStartsAfter: 1 },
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

/** What Chromium prints in the output of a start that finds the profile's single-instance lock held (as read on the Jenkins Windows agent, build 24). */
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
  /** The killed shell's exit, not yet seen: its process record and when it is seen (`at` undefined: never). A start made before that finds the profile's lock held and ends with exit 0. */
  let exiting;
  const OLD_STOP_MS = 8000;
  const remove = (pids) => { for (const pid of pids) { const at = procs.findIndex((p) => p.pid === pid); if (at !== -1) procs.splice(at, 1); } };
  const settle = () => {
    if (stopping !== undefined && clock >= stopping.at) {
      remove(stopping.pids);
      stopping = undefined;
    }
    if (lingering?.at !== undefined && clock >= lingering.at) {
      remove(lingering.pids);
      lingering = undefined;
    }
    if (exiting?.at !== undefined && clock >= exiting.at) {
      exiting.proc.result = { code: 1, signal: null };
      exiting = undefined;
    }
  };
  /**
   * How the FIRST killed shell ends, by the world's options: `shellLingersMs`: its exit is seen, and it leaves the listing, that long after the kill; `listedAfterExitMs`: the listing outlives the exit by that much;
   * `shellStays`: the exit is never seen and the shell stays listed; `exitNeverSeen`: the exit is never seen and the shell is not listed. None of them: both at once.
   */
  const endShell = (shell) => {
    const exitIn = fail.shellLingersMs ?? 0;
    const listedIn = exitIn + (fail.listedAfterExitMs ?? 0);
    if (fail.shellStays === true || fail.exitNeverSeen === true) exiting = { proc: live.proc, at: undefined };
    else if (exitIn > 0) exiting = { proc: live.proc, at: clock + exitIn };
    if (fail.shellStays === true) lingering = { pids: shell, at: undefined };
    else if (listedIn > 0 && fail.exitNeverSeen !== true) lingering = { pids: shell, at: clock + listedIn };
    else remove(shell);
  };
  const start = (run) => {
    settle();
    // A start made before the killed shell's exit is seen meets the profile's lock held: Chromium refuses it, and the app ends with exit 0 like a second launch.
    if (run.name === 'main' && exiting !== undefined) {
      mainOutput += `${REFUSED_LOCK_LINE}\n`;
      nextPid += 10;
      return { pid: nextPid, result: { code: 0, signal: null } };
    }
    // A start made while the old supervisor still stops waits for it, and says so.
    if (run.name === 'main' && stopping !== undefined && fail.noWait !== true) {
      mainOutput += `${PREVIOUS_RUN_WAITING_LINE}\n`;
      if (fail.noFreeLine !== true) mainOutput += `${previousRunStoppedLine(fail.waitedMs ?? 6400)}\n`;
    }
    const base = nextPid;
    nextPid += 10;
    const mine = [
      { pid: base, ppid: OWN, name: 'AIM.exe', started: String(base) },
      { pid: base + 1, ppid: base, name: 'AIM.exe', started: String(base) },
      { pid: base + 2, ppid: base, name: 'node.exe', started: String(base) },
      { pid: base + 3, ppid: base + 2, name: 'node.exe', started: String(base) },
      { pid: base + 4, ppid: base + 2, name: 'node.exe', started: String(base) },
    ];
    procs.push(...mine);
    const proc = { pid: base, result: undefined };
    live = { proc, run, base };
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
      if (fail.noReport) return undefined;
      if (run.name === 'impostor') {
        const failed = `file:///C:/x/failed.html?reason=${encodeURIComponent(fail.reason ?? portTakenText(run.webPort, [{ pid: OWN, name: 'node.exe' }]))}`;
        return shellFile(run, { stage: 'starting', loads: ['file:///C:/x/starting.html', failed], shellPages: [{ url: 'file:///C:/x/starting.html', bridge: 'undefined', shown: 'Starting AIM…' }, { url: failed, bridge: 'undefined', shown: fail.reason ?? portTakenText(run.webPort, [{ pid: OWN, name: 'node.exe' }]) }], page: undefined });
      }
      return shellFile(run, { secondInstances: calls.filter((c) => c === 'launch second').length, ...(fail.report ?? {}) });
    },
    removeReport: () => {},
    list: () => {
      settle();
      return Promise.resolve(procs.map((p) => ({ ...p })));
    },
    lockPid: () => Promise.resolve(live.base + 3),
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
        const rest = family.filter((p) => !shell.includes(p));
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
      // How long the launch takes on this world's machine (`coldMs`: the FIRST bare --quit of the run, a cold start; `bareMs`: every later bare --quit, warm, and the cold one's default; `impostorQuitMs`: the quit of the
      // impostor run's app). A launch that takes longer than its bound is cut: no exit.
      let took = 12;
      if (what === 'quit' && !hadApp) {
        bareQuits += 1;
        took = bareQuits === 1 ? (fail.coldMs ?? fail.bareMs ?? 12) : (fail.bareMs ?? 12);
      }
      else if (what === 'quit' && run.name === 'impostor') took = fail.impostorQuitMs ?? 12;
      const bareAt = bareQuits;
      if (what === 'quit' && live?.proc.result === undefined && procs.some((p) => p.pid >= 100)) {
        remove(procs.filter((p) => p.pid >= 100).map((p) => p.pid));
        live.proc.result = { code: fail.exitCode ?? 0, signal: null };
      }
      if (what === 'second' && fail.newServer) procs.push({ pid: 999, ppid: live.base, name: 'node.exe', started: String(live.base + 2000) });
      const says = fail.noSmokeLine ? [] : [`aim smoke: AIM_DESKTOP_SMOKE is set: this run writes ${fail.otherFile ?? run.shellFile} and opens no link of the page in the system's browser`];
      return Promise.resolve().then(() => {
        if (waited && stopping !== undefined) {
          clock = Math.max(clock, stopping.at);
          settle();
        }
        const timedOut = took > limit;
        const outcome = { code: timedOut ? null : (fail[`launch ${what}`] ?? 0), ms: Math.min(took, limit), output: '', smokeLines: fail.twoSmokeLines ? [...says, ...says] : says, engineLines: fail.engineLines ?? [], timedOut };
        // `bareResults[n]`: what the n-th bare `--quit` of the run (nothing running) really came to, over the above (the first is the cold launch, the second the hostile one, a third the one asked once more).
        return what === 'quit' && !hadApp ? { ...outcome, ...(fail.bareResults ?? [])[bareAt - 1] } : outcome;
      });
    },
    runSmoke: () => { calls.push('smoke'); return Promise.resolve(fail.smoke ?? 0); },
    makeLongClip: () => { calls.push('clip'); },
    plugLongCard: () => {
      calls.push('plug');
      if (fail.noEncode !== true && !(fail.noSecondEncode === true && calls.filter((c) => c === 'plug').length > 1)) procs.push({ pid: live.base + 6, ppid: live.base + 3, name: 'ffmpeg.exe', started: String(live.base + 1000), line: 'ffmpeg -c:v libx264 LONG0001.MP4 out.mp4' });
    },
    removeLongCard: () => { calls.push('unplug'); },
    logSize: () => Promise.resolve(0),
    anonymousState: () => Promise.resolve(fail.anonymous ?? 401),
    roamingEntries: () => fail.roaming ?? [],
    fuses: () => Promise.resolve(fail.fuses ?? [{ 0: 48, 5: 49 }, { RunAsNode: 0, OnlyLoadAppFromAsar: 5 }, { runAsNode: false, onlyLoadAppFromAsar: true }]),
    readLog: () => Promise.resolve((fail.thirdLog !== undefined && calls.filter((c) => c === 'start main').length === 3 ? fail.thirdLog : undefined) ?? (fail.killLog !== undefined && calls.some((c) => c.startsWith('kill ')) && !calls.includes('unplug') ? fail.killLog : undefined) ?? fail.log ?? ['Created the import folder ' + (runs.get('main')?.importDir ?? ''), fail.workerLine ?? 'aim v1.19.0 starting', 'start: stop: the line "stop" on stdin', 'start: stop: stdin closed: the parent is gone', 'start: stop: the worker took the stop request (5 ms)', 'start: stopped, exit 0'].join('\n')),
    jobs: () => Promise.resolve(fail.jobs ?? [{ id: 7, volume_id: 'fake-long', status: 'failed', message: fail.jobMessage ?? 'interrupted' }]),
    visit: (run, paths) => Promise.resolve(paths.map((p) => ({ path: p, status: fail.visit ?? 200, html: true }))),
    partFiles: () => Promise.resolve(fail.parts ?? []),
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
    endProcess: (pid) => { calls.push(`end ${pid}`); remove([pid]); return Promise.resolve(); },
    showLog: (run) => { calls.push(`show ${run.name}`); },
    keepLogs: () => { calls.push('keep'); },
    cleanup: () => { calls.push('cleanup'); if (fail.cleanup) throw new Error('EBUSY'); },
    // What the kill run's sampler reads (Windows only). Every row of a listed process says the same counts, falling with each read; `cpuMsPerSample` is how far its CPU times move in each one; `sampleErrors` the number of
    // reads that fail first; `sampleHangs` reads that never answer; `sampleLate` reads that answer only after a macrotask (after the exit has been seen). `defender`: 'off', 'unreadable' or, by default, on.
    sample: (pids) => {
      sampled.push(pids);
      settle();
      const number = sampled.length;
      if (fail.sampleHangs === true) return new Promise(() => {});
      if (number <= (fail.sampleErrors ?? 0)) return Promise.reject(new Error('PowerShell did not answer'));
      const rows = procs.filter((p) => pids.includes(p.pid)).map((p) => ({
        pid: p.pid, started: p.started, threads: Math.max(1, 40 - 10 * number), handles: Math.max(50, 1000 - 200 * number), kernel: 5_000_000 + number * (fail.cpuMsPerSample ?? 0) * 4000, user: 7_000_000 + number * (fail.cpuMsPerSample ?? 0) * 6000, workingSet: 1, name: p.name,
      }));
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
  return { world, calls, logLines, limits, sampled, defenderAsked };
}

describe('runApp', () => {
  it('passes when every step is right, in the order of the design, and cleans up', async () => {
    const { world, calls, logLines } = fakeWorld();
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.deepEqual(calls.filter((c) => !c.startsWith('end ') && c !== 'inspect'), [
      'build', 'prepare',
      'launch quit', 'launch quit hostile', 'start main', 'smoke', 'launch second', 'launch quit',
      'clip', 'start main', 'plug', 'kill 110', 'start main', 'unplug',
      'plug', 'kill 120', 'launch quit',
      'read-only', 'start read-only', 'launch quit', 'writable',
      'start impostor', 'launch quit',
      'start standin', 'hold standin', 'start leftover-start', 'launch quit',
      'start standin', 'start leftover', 'place standin', 'launch quit',
      'stop impostor', 'stop standin', 'cleanup',
    ]);
    assert.match(logLines.at(-1), /^preflight:app PASSED in [\d.]+ min$/);
    assert.equal(world.procs.length, 1, 'something of the app is still listed');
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

  // Timed on a fast PC (two stamped runs, task w3clip round 3), in ms: the slowest sample of each wait. Every bound that is not the regression guard of a product limit leaves at least 10 times that,
  // so a 2-core VM several times slower still passes; the guards stay below what they guard.
  it('leaves each wait at least ten times what it took on the PC that timed it (task w3clip)', () => {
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

  // The first launch of a run is a cold start of a program that was just copied: on the Jenkins Windows agent it took 43401 ms (build 19) and 43664 ms (build 20); the launches after it, 316 ms.
  it('gives the first, cold --quit 440 s: ten times the 43.7 s the Jenkins Windows agent measured for it in builds 19 and 20 (43.4 and 43.7 s); the warm launches that follow keep 70 s', () => {
    const coldAgentMs = 43_664;
    assert.equal(LIMITS.quitNothingMs, 440_000);
    assert.ok(LIMITS.quitNothingMs >= 10 * coldAgentMs, `${LIMITS.quitNothingMs} < 10 x ${coldAgentMs}`);
    assert.equal(LIMITS.quitWarmMs, 70_000);
    assert.ok(LIMITS.quitWarmMs >= 10 * 6672, 'ten times the slowest warm quit measured on the development PC');
    assert.ok(LIMITS.quitNothingMs > LIMITS.quitWarmMs, 'the cold start is the one that gets the room');
  });

  // Node's rmSync waits `retryDelay` MORE after each failed try (linear back-off), so the wait for an entry that stays locked is retryDelay x (1 + 2 + ... + maxRetries), not the product of the two numbers.
  it('retries the removal of the smoke folders for about a minute for an entry that stays locked (15 tries, half a second more each time: 60 s in all), long enough for a virus scanner reading 11,000 files', () => {
    assert.equal(LIMITS.rmRetries, 15);
    assert.equal(LIMITS.rmRetryMs, 500);
    assert.equal((LIMITS.rmRetryMs * LIMITS.rmRetries * (LIMITS.rmRetries + 1)) / 2, 60_000);
  });

  it('keeps the two bounds that guard a product limit below what they guard: the early quit below the old 38 s kill delay, the tree after a kill below twice the orderly stop', () => {
    assert.ok(LIMITS.quitEarlyExtraMs > 10_000, "above the worker's token wait (ASK_WAIT_MS)");
    assert.ok(LIMITS.quitEarlyExtraMs < 36_000, 'below what the old kill delay added to a bare start (38 s in all)');
    assert.ok(LIMITS.killGoneMs >= 6 * 8100, 'the tree after a kill takes 8 s at most here');
    assert.ok(LIMITS.killGoneMs <= 60_000, "the shell's own absolute stop bound is 43 s: a tree that is still there after 60 s is a defect, not a slow machine");
  });

  it('gives every start, besides its own work, the time the shell waits for a worker that answers later than the web (task w3clip)', () => {
    assert.equal(LIMITS.startMs, 150_000 + STATE_WAIT_MS);
    assert.equal(LIMITS.leftoverMs, 270_000 + STATE_WAIT_MS);
    assert.equal(LIMITS.afterKillStartMs, 210_000 + STATE_WAIT_MS);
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

  it('is red when a process of the app is left after the shell was killed, naming it', async () => {
    const { world, logLines } = fakeWorld({ survivors: true });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /kill run: expected nothing of the app's \d+ processes to run 60 s after the shell was killed, observed AIM\.exe\(\d+\), node\.exe\(\d+\)/);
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
    // The third start of the main run is the one right after the kill: the old tree was still stopping when it began.
    assert.deepEqual(startedWhileStopping.filter(([name]) => name === 'main').map(([, stopping]) => stopping), [false, false, true]);
    const said = logLines.find((l) => l.includes('the app started') && l.includes('after the kill'));
    assert.match(said, /all \d+ processes gone after 8\.\d s.*the app started \d+ ms after the kill, waited 6400 ms for the previous run to finish stopping, and loaded http:\/\/127\.0\.0\.1:\d+\/ signed in/);
    assert.match(logLines.find((l) => l.includes('quit right after a kill')), /AIM\.exe --quit answered 0 8000 ms later .*4 of the killed app's 6 processes were still running while it waited, and none was left when it answered/);
    assert.ok(calls.indexOf('kill 120') > calls.indexOf('unplug'), 'the second kill is after the recovery');
    assert.equal(calls.filter((c) => c === 'plug').length, 2, 'the card is plugged again for the second kill, so the old server has an encode to stop');
  });

  // The profile's single-instance lock is the killed AIM.exe's open file, and its exit is what frees it (Jenkins build 24). The process listing is not that event: on the Windows agent the killed AIM.exe stayed listed for
  // 44.6 s (build 26) and over 60 s (build 28) although the supervisor had stopped in about 8.5 s.
  it('starts again once the killed AIM.exe has exited, says how long that took, and does not wait for the rest of the killed tree', async () => {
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
    assert.ok(logLines.indexOf(said[0]) < logLines.indexOf('preflight:app: start right after the kill: start'), 'the line comes before the restart');
    assert.equal(calls.filter((c) => c === 'start main').length, 3);
    // The rest of the killed tree (the supervisor and its children) was still stopping when the app started: that wait is what the run proves, and it stays the new start's.
    assert.deepEqual(startedWhileStopping.filter(([name]) => name === 'main').map(([, stopping]) => stopping), [false, false, true]);
  });

  it('starts again at the exit although the process listing still shows the killed AIM.exe, and says that it is still listed', async () => {
    const { world, logLines } = fakeWorld({ shellLingersMs: 2000, listedAfterExitMs: 5000 });
    const start = world.start;
    const listedAtRestart = [];
    world.start = (run) => {
      listedAtRestart.push([run.name, world.procs.some((p) => p.pid === 110)]);
      return start(run);
    };
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.deepEqual(listedAtRestart.filter(([name]) => name === 'main').map(([, listed]) => listed), [false, false, true], 'the restart did not wait for the listing');
    const said = logLines.filter((l) => l.startsWith('preflight:app: kill run: the killed AIM.exe'));
    assert.equal(said.length, 1, said.join('\n'));
    assert.match(said[0], /^preflight:app: kill run: the killed AIM\.exe \(pid 110\) exited \d+ ms after the kill; it is still listed \(the listing is not what the restart waits for\)$/);
  });

  it('is red, before it starts again, when the killed AIM.exe has not exited after the bound, and says whether it is listed then', async () => {
    const listed = fakeWorld({ shellStays: true });
    assert.equal(await runApp(listed.world), 1);
    assert.match(listed.logLines.find((l) => l.includes('FAILED at')), /kill run: expected the killed AIM\.exe \(pid 110\) to exit within 60 s after the kill, observed no exit, and it is still listed at that moment \(Windows had not ended it in that time; a new start cannot take the profile's single-instance lock before its exit\)/);
    assert.equal(listed.calls.filter((c) => c === 'start main').length, 2, 'the app was not started again');
    const gone = fakeWorld({ exitNeverSeen: true });
    assert.equal(await runApp(gone.world), 1);
    assert.match(gone.logLines.find((l) => l.includes('FAILED at')), /kill run: expected the killed AIM\.exe \(pid 110\) to exit within 60 s after the kill, observed no exit, and it is not listed at that moment \(Windows had not ended it in that time/);
    assert.equal(gone.calls.filter((c) => c === 'start main').length, 2, 'the app was not started again');
  });

  // The listing at the exit is information only: a listing that cannot be read is said so, and ends neither the run nor the sentence the run would have had.
  /**
   * Makes the look at the listing that the killed AIM.exe's exit line is made from fail, once. The other watcher of the old tree (`goneWithin`) looks too, and its failure is not the point: the look is told by its caller
   * (the stack names `waitForKilledShell`).
   */
  const failListingAtExit = (world, message) => {
    const list = world.list;
    let failed = false;
    world.list = () => {
      if (!failed && new Error('who asks').stack.includes('waitForKilledShell')) {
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
    assert.match(failed, /kill run: expected the killed AIM\.exe \(pid 110\) to exit within 60 s after the kill, observed no exit, and the listing could not be read: the process listing did not answer \(Windows had not ended it in that time/);
    assert.equal(calls.filter((c) => c === 'start main').length, 2, 'the app was not started again');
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

  // The previous run's wait is demanded only when there was something to wait for: on a slow agent the old tree can finish stopping while the restart waits for the killed AIM.exe, and the restart then finds the config folder free.
  it('does not demand the wait for the previous run when the old tree had stopped before the restart began, and says so', async () => {
    const { world, logLines } = fakeWorld({ shellLingersMs: 2000, oldStopMs: 1000, noWait: true });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    const said = logLines.filter((l) => l.includes('the previous run had stopped'));
    assert.equal(said.length, 1, said.join('\n'));
    assert.match(said[0], /^preflight:app: kill run: the previous run had stopped \d+ ms before the restart began: there was nothing to wait for$/);
    assert.ok(logLines.indexOf(said[0]) < logLines.findIndex((l) => l.includes('the shell was killed with an encode running')), 'the line comes before the kill run\'s summary');
    assert.ok(!logLines.some((l) => l.includes('waited undefined')), 'the summary does not print a wait that did not happen');
  });

  it('is red when the old tree was still alive after the restart began and the restart printed a waiting line without its "free" line', async () => {
    const { world, logLines } = fakeWorld({ noFreeLine: true });
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.match(failed, /start right after the kill: the wait for the previous run:\n {2}- the shell's own output of the start right after the kill: expected the line "aim: the config folder is free \(waited N ms\); starting"/);
    assert.ok(!failed.includes('expected the line "aim: another run of AIM still uses'), 'the waiting line was there');
  });

  it('is red when the old tree was still alive after the restart began and the restart printed no waiting line, as before', async () => {
    const { world, logLines } = fakeWorld({ noWait: true });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /start right after the kill: the wait for the previous run:\n {2}- the shell's own output of the start right after the kill: expected the line "aim: another run of AIM still uses the config folder/);
    assert.ok(!logLines.some((l) => l.includes('the previous run had stopped')), 'no "nothing to wait for" line when the old tree was alive');
  });

  it('is red when the start right after the kill did not say it waited for the previous run, naming when the old tree was seen gone', async () => {
    const { world, logLines } = fakeWorld({ noWait: true });
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.includes('FAILED at'));
    assert.match(failed, /start right after the kill: the wait for the previous run:\n {2}- the shell's own output of the start right after the kill: expected the line "aim: another run of AIM still uses the config folder/);
    assert.match(failed, /the old tree was seen gone \d+ ms after the kill, the start began \d+ ms after it/);
  });

  it('is red when the start right after the kill says it waited for 0 ms (it found nothing to wait for: the check proved nothing)', async () => {
    const { world, logLines } = fakeWorld({ waitedMs: 0 });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /the time the shell waited for the previous run: expected more than 0 ms, observed 0/);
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
    const { world, logLines } = fakeWorld({ noSecondEncode: true });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), new RegExp(`quit right after a kill: expected an ffmpeg to be encoding the long clip within ${LIMITS.encodeMs / 1000} s of plugging its card in the restarted app, observed none`));
  });

  it('is red when the killed app was already gone when --quit began: the check would prove no wait (M6)', async () => {
    const { world, logLines } = fakeWorld({ fastStop: true });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /quit right after a kill: expected part of the killed app's \d+ processes to be still running when --quit had begun .*observed none: the old run ended before the quit could meet it/);
  });

  it('is red when --quit answers 0 while the old server of the killed app still runs', async () => {
    const { world, logLines } = fakeWorld({ quitEarly: true });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /quit right after a kill: expected nothing of the killed app's \d+ processes to run when --quit answered 0 \(its server still held the config folder\), observed node\.exe\(\d+\)/);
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
    assert.match(stuck.logLines.find((l) => l.includes('FAILED at')), /--quit with no AIM running: expected nothing of the app to run 20 s after it exited, observed \["AIM\.exe\(4242\)"\]/);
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
    assert.equal(calls.filter((c) => c === 'start main').length, 3, 'the third start (the recovery) ran');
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

  it('is red when smoke mode did not say it is on, or said it twice, or for another file (the --quit with nothing running)', async () => {
    for (const fail of [{ noSmokeLine: true }, { twoSmokeLines: true }, { otherFile: 'C:\\elsewhere.json' }]) {
      const { world, logLines } = fakeWorld(fail);
      assert.equal(await runApp(world), 1, JSON.stringify(fail));
      assert.match(logLines.find((l) => l.includes('FAILED at')), /smoke mode's line from --quit with no AIM running: expected exactly one, naming .*shell\.json, observed/, JSON.stringify(fail));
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

  it('startApp: a program that does not exist is the same record (the error event), and its descriptor is closed too', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'aim-refused-'));
    folders.push(folder);
    const fds = new Set();
    const missing = startApp({ exe: path.join(folder, 'none.exe'), cwd: folder, env, outFile: path.join(folder, 'a.out'), fds });
    await resultOf5s(missing);
    assert.equal(missing.result?.startFailure?.code, 'ENOENT');
    assert.equal(fds.size, 0);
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
    assert.match(failed, /; asked once more \(AIM\.exe\(4242\) was still running 20 s after the first launch\): exit 0 after 9 ms/);
    assert.equal(calls.filter((c) => c.startsWith('launch')).length, 2);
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
    const line = `aim smoke: AIM_DESKTOP_SMOKE is set: this run writes ${run.shellFile} and opens no link of the page in the system's browser`;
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

// ── The kill run's samples (scripts/kill-sample.mjs): information about the killed AIM.exe while the run waits for its exit, never a check ──────────────────────

describe('the samples of the killed AIM.exe (kill-sample.mjs): the words of the one line, and what is asked of Windows', () => {
  const row = (threads, handles, kernel, user) => ({ pid: 110, started: '110', threads, handles, kernel, user, workingSet: 4096, name: 'AIM.exe' });
  const members = [{ name: 'node.exe', pid: 112 }, { name: 'ffmpeg.exe', pid: 116 }];
  const HEAD = 'samples of the killed AIM.exe (pid 110), every 2 s from the kill: ';
  /** The times are in 100 ns units, as Windows keeps them: 10 000 of them are one millisecond. */
  const first = { at: 20, row: row(40, 900, 5_000_000, 7_000_000), members };
  const second = { at: 4020, row: row(12, 310, 5_400_000, 7_800_000), members };

  it('says that the CPU time advanced, by how much, and which processes of the tree outlived the exit and when each was last seen', () => {
    const result = { answered: [first, second], failed: [], pending: undefined, last: { at: 4100, members, listing: true, exited: true } };
    assert.equal(sampleWords(110, 2000, result), `${HEAD}2 answered (the first at 20 ms and the last at 4020 ms after the kill); threads 40 then 12; handles 900 then 310; CPU time advanced by 120 ms between the first and the last sample (kernel 40 ms, user 80 ms); outlived by node.exe(112) (last seen 4100 ms after the kill), ffmpeg.exe(116) (last seen 4100 ms after the kill)`);
  });

  it('says that the CPU time did not advance, and that nothing of the tree outlived the exit', () => {
    const still = { ...second, row: row(40, 900, 5_000_000, 7_000_000) };
    const result = { answered: [first, still], failed: [], pending: undefined, last: { at: 4100, members: [], listing: true, exited: true } };
    assert.equal(sampleWords(110, 2000, result), `${HEAD}2 answered (the first at 20 ms and the last at 4020 ms after the kill); threads 40 then 40; handles 900 then 900; CPU time did not advance between the first and the last sample (it had used 1200 ms); nothing else of the tree outlived it`);
  });

  it('says when the CPU time moved by less than a millisecond, and not that it stood still', () => {
    const tick = { ...second, row: row(40, 900, 5_000_100, 7_000_000) };
    assert.match(sampleWords(110, 2000, { answered: [first, tick], failed: [], pending: undefined, last: undefined }), /CPU time advanced by less than 1 ms between the first and the last sample \(kernel less than 1 ms, user 0 ms\)/);
  });

  it('names what was last seen of the tree at the last sample when the listing after the exit could not be read, or the wait ended without an exit', () => {
    const result = { answered: [first, second], failed: [], pending: undefined, last: { at: 4020, members: [members[0]], listing: false, exited: true } };
    assert.match(sampleWords(110, 2000, result), /; still listed at the last look: node\.exe\(112\) \(last seen 4020 ms after the kill\)$/);
    const none = { answered: [first], failed: [], pending: undefined, last: { at: 20, members: [], listing: false, exited: false } };
    assert.match(sampleWords(110, 2000, none), /; nothing else of the tree was listed at the last look$/);
    const bound = { answered: [first, second], failed: [], pending: undefined, last: { at: 60_000, members, listing: true, exited: false } };
    assert.match(sampleWords(110, 2000, bound), /; still listed at the last look: node\.exe\(112\) \(last seen 60000 ms after the kill\), ffmpeg\.exe\(116\) \(last seen 60000 ms after the kill\)$/);
  });

  it('says one sample in the words of one, with its counts and no CPU comparison', () => {
    const result = { answered: [first], failed: [], pending: undefined, last: undefined };
    assert.equal(sampleWords(110, 2000, result), `${HEAD}1 answered (at 20 ms after the kill); threads 40, handles 900 (it was listed in one sample only)`);
  });

  it('says that the killed AIM.exe was listed in none of the samples', () => {
    const gone = { at: 20, row: undefined, members: [] };
    assert.equal(sampleWords(110, 2000, { answered: [gone, { ...gone, at: 2100 }], failed: [], pending: undefined, last: undefined }), `${HEAD}2 answered (the first at 20 ms and the last at 2100 ms after the kill); it was listed in none of them`);
  });

  it('counts the samples that failed and names why, once for each reason', () => {
    const result = { answered: [first, second], failed: ['PowerShell did not answer', 'PowerShell did not answer', 'access denied'], pending: undefined, last: undefined };
    assert.match(sampleWords(110, 2000, result), /; 3 samples failed \(PowerShell did not answer, access denied\)$/);
    assert.match(sampleWords(110, 2000, { ...result, failed: ['PowerShell did not answer'] }), /; 1 sample failed \(PowerShell did not answer\)$/);
  });

  it('says that no sample had answered when the exit was seen first, and that one was still waiting for its answer', () => {
    const result = { answered: [], failed: [], pending: { at: 0 }, last: { at: 0, members, listing: true, exited: true } };
    assert.equal(sampleWords(110, 2000, result), `${HEAD}none answered before the wait ended; outlived by node.exe(112) (last seen 0 ms after the kill), ffmpeg.exe(116) (last seen 0 ms after the kill); 1 sample asked at 0 ms had not answered`);
  });

  it('asks Windows for the rows of the tree\'s own pids only, by pid and creation time in the same UTC ticks as the listing, and drops anything that is not a pid', () => {
    const command = sampleCommand([110, 112, -1, 3.5, Number.NaN, 116]);
    assert.match(command, /^Get-WmiObject Win32_Process -Filter 'ProcessId=110 OR ProcessId=112 OR ProcessId=116' \| ForEach-Object \{/);
    for (const name of ['ThreadCount', 'HandleCount', 'KernelModeTime', 'UserModeTime', 'WorkingSetSize']) assert.ok(command.includes(`$_.${name}`), name);
    assert.ok(command.includes('$_.CreationDate') && command.includes('$d.AddMinutes(-[int]$s.Substring(21)).Ticks'), 'the creation time is the listing\'s UTC ticks');
    assert.ok(!command.includes('.CreationDate.Ticks'), 'no local-time ticks');
  });

  it('reads the rows it printed, with a name that holds a comma, and leaves out a line that is not one', () => {
    const text = '110,639000000000000001,41,920,5000000,7000000,98304000,AIM.exe\r\n112,639000000000000002,9,150,100,200,4096,node, odd.exe\nnot a row\n113,,1,2,3,4,5,x.exe\n';
    assert.deepEqual(parseSampleRows(text), [
      { pid: 110, started: '639000000000000001', threads: 41, handles: 920, kernel: 5_000_000, user: 7_000_000, workingSet: 98_304_000, name: 'AIM.exe' },
      { pid: 112, started: '639000000000000002', threads: 9, handles: 150, kernel: 100, user: 200, workingSet: 4096, name: 'node, odd.exe' },
      { pid: 113, started: '', threads: 1, handles: 2, kernel: 3, user: 4, workingSet: 5, name: 'x.exe' },
    ]);
  });

  it('runs Windows PowerShell from its absolute path with an argument array, and asks nothing when no pid is given', async () => {
    const calls = [];
    const io = { run: (file, args) => { calls.push([file, args]); return Promise.resolve('110,5,1,2,3,4,5,AIM.exe\n'); } };
    assert.deepEqual(await sampleProcesses({ SystemRoot: SYSTEM_ROOT }, io, [110]), [{ pid: 110, started: '5', threads: 1, handles: 2, kernel: 3, user: 4, workingSet: 5, name: 'AIM.exe' }]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`);
    assert.deepEqual(calls[0][1].slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
    assert.deepEqual(await sampleProcesses({ SystemRoot: SYSTEM_ROOT }, io, []), []);
    assert.equal(calls.length, 1, 'no question without a pid');
  });
});

describe('the sampler: it runs beside the wait, never in front of it', () => {
  const main = { pid: 110, started: '110', name: 'AIM.exe' };
  const tree = [main, { pid: 112, started: '112', name: 'node.exe' }, { pid: 116, started: '1016', name: 'ffmpeg.exe' }];
  const rowOf = (p, n) => ({ pid: p.pid, started: p.started, threads: 40 - n, handles: 900 - n, kernel: n, user: n, workingSet: 1, name: p.name });
  /** A clock that moves when something waits, as the fake world's does. */
  const clockOf = () => {
    const clock = { ms: 0 };
    return { clock, now: () => clock.ms, sleep: (ms) => { clock.ms += ms; return Promise.resolve(); } };
  };
  /** Lets the sampler take a few turns: its loop runs on promises only. */
  const turns = async (count) => {
    for (let i = 0; i < count; i += 1) await Promise.resolve(); // NOSONAR S9382: one turn after the other is the point
  };

  it('takes its first sample at once and the next after each pause, matching the killed AIM.exe by pid AND creation time and the others of the tree the same way', async () => {
    const { now, sleep } = clockOf();
    const asked = [];
    const sample = (pids) => {
      asked.push(pids);
      // The row of pid 112 has another creation time (a pid that was reused), and pid 116 is gone.
      return Promise.resolve([rowOf(main, asked.length), { ...rowOf(tree[1], 1), started: 'a later start' }]);
    };
    const sampler = startSampler({ sample, now, sleep, everyMs: 2000, tree, main, killedAt: 0 });
    assert.equal(asked.length, 1, 'the first sample is asked for as the sampler starts');
    await turns(20);
    assert.ok(asked.length > 1, 'it goes on while nothing stops it');
    assert.deepEqual(asked[0], [110, 112, 116]);
    const result = sampler.finish({ exited: true, listing: undefined, listedAt: 0 });
    assert.equal(result.answered.length, asked.length - (result.pending === undefined ? 0 : 1));
    assert.deepEqual(result.answered[0].row, rowOf(main, 1));
    assert.deepEqual(result.answered[0].members, [], 'a process with another creation time, and a gone one, are not listed members');
    assert.equal(result.answered[1].at, 2000, 'the second sample was asked for one pause after the first');
  });

  it('stops asking once finished, and does not count an answer that comes after it', async () => {
    const { now, sleep } = clockOf();
    const waiting = [];
    const sample = () => new Promise((resolve) => waiting.push(resolve));
    const sampler = startSampler({ sample, now, sleep, everyMs: 2000, tree, main, killedAt: 0 });
    const result = sampler.finish({ exited: true, listing: undefined, listedAt: 0 });
    assert.deepEqual([result.answered, result.failed, result.pending], [[], [], { at: 0 }], 'the sample that had not answered is said so, and is not waited for');
    waiting[0]([rowOf(main, 1)]);
    await turns(20);
    assert.equal(waiting.length, 1, 'no sample was asked for after the finish');
    assert.deepEqual(result.answered, [], 'a late answer changes nothing that was already said');
  });

  it('stops asking, without saying anything, when told to stop', async () => {
    const { now, sleep } = clockOf();
    let asked = 0;
    const sample = () => {
      asked += 1;
      return Promise.resolve([rowOf(main, asked)]);
    };
    const sampler = startSampler({ sample, now, sleep, everyMs: 2000, tree, main, killedAt: 0 });
    sampler.stop();
    await turns(20);
    assert.equal(asked, 1, 'only the first read, which was asked for as the sampler started');
  });

  it('counts a sample that failed, names why in plain words, and goes on', async () => {
    const { now, sleep } = clockOf();
    let calls = 0;
    const sample = () => {
      calls += 1;
      return calls === 1 ? Promise.reject(new Error('PowerShell\ndid not   answer')) : Promise.resolve([rowOf(main, calls)]);
    };
    const sampler = startSampler({ sample, now, sleep, everyMs: 2000, tree, main, killedAt: 0 });
    await turns(20);
    const result = sampler.finish({ exited: true, listing: undefined, listedAt: 0 });
    assert.deepEqual(result.failed, ['PowerShell did not answer']);
    assert.ok(result.answered.length >= 1);
  });

  it('takes the processes of the listing after the exit as the last look when it was read, and the last sample when it was not', async () => {
    const { now, sleep } = clockOf();
    const sample = () => Promise.resolve([rowOf(main, 1), rowOf(tree[1], 1)]);
    const sampler = startSampler({ sample, now, sleep, everyMs: 2000, tree, main, killedAt: 0 });
    await turns(5);
    const listing = [{ pid: 116, ppid: 0, started: '1016', name: 'ffmpeg.exe' }, { pid: 112, ppid: 0, started: 'another', name: 'node.exe' }];
    const after = sampler.finish({ exited: true, listing, listedAt: 5100 });
    assert.deepEqual(after.last, { at: 5100, members: [{ name: 'ffmpeg.exe', pid: 116 }], listing: true, exited: true });
    const none = startSampler({ sample, now, sleep, everyMs: 2000, tree, main, killedAt: 0 });
    await turns(5);
    const result = none.finish({ exited: false, listing: undefined, listedAt: 60_000 });
    assert.equal(result.last.listing, false);
    assert.deepEqual(result.last.members, [{ name: 'node.exe', pid: 112 }]);
    assert.equal(result.last.exited, false);
  });
});

describe('Defender\'s real-time scan (kill-sample.mjs): said once at the start of the run, as Get-MpComputerStatus reports it', () => {
  it('reads the two words Get-MpComputerStatus printed', () => {
    assert.deepEqual(parseDefender('True,True\r\n'), { realTime: true, tamper: 'True' });
    assert.deepEqual(parseDefender('False,False'), { realTime: false, tamper: 'False' });
    assert.deepEqual(parseDefender('True,'), { realTime: true, tamper: 'not reported' });
    assert.throws(() => parseDefender(''), /Get-MpComputerStatus printed nothing/);
    assert.throws(() => parseDefender('Maybe,True'), /Get-MpComputerStatus printed "Maybe,True"/);
  });

  it('says it is on, off, or that it could not be read, in one line each', async () => {
    assert.equal(await defenderLine(() => Promise.resolve({ realTime: true, tamper: 'True' })), 'preflight:app: Defender\'s real-time protection is on, as Get-MpComputerStatus reports it (RealTimeProtectionEnabled True, IsTamperProtected True)');
    assert.equal(await defenderLine(() => Promise.resolve({ realTime: false, tamper: 'False' })), 'preflight:app: Defender\'s real-time protection is off, as Get-MpComputerStatus reports it (RealTimeProtectionEnabled False, IsTamperProtected False)');
    assert.equal(await defenderLine(() => Promise.reject(new Error('Get-MpComputerStatus : The term\nis not recognized'))), 'preflight:app: Defender\'s real-time protection could not be read: Get-MpComputerStatus : The term is not recognized');
    assert.equal(await defenderLine(() => { throw new Error('sync'); }), 'preflight:app: Defender\'s real-time protection could not be read: sync');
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
    assert.match(lines[0], /; outlived by node\.exe\(112\) \(last seen \d+ ms after the kill\), node\.exe\(113\) \(last seen \d+ ms after the kill\), node\.exe\(114\) \(last seen \d+ ms after the kill\), ffmpeg\.exe\(116\) \(last seen \d+ ms after the kill\)$/);
    assert.ok(logLines.indexOf(lines[0]) < logLines.indexOf('preflight:app: start right after the kill: start'), 'the line comes before the restart');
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
    await sleepMs(20);
    assert.equal(sampled.length, readsAtTheLine[0], 'the sampler went on after the exit was seen');
  });

  it('counts the samples that failed and names why, and the run goes on and is green', async () => {
    const { world, logLines } = fakeWorld({ shellLingersMs: 6000, sampleErrors: 2 });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.match(sampleLinesOf(logLines)[0], /; 2 samples failed \(PowerShell did not answer\)$/);
  });

  it('lets the exit be seen when a sample never answers: the run is green, and the line says that one had not answered', async () => {
    const { world, calls, logLines, sampled } = fakeWorld({ shellLingersMs: 6000, sampleHangs: true });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.equal(calls.filter((c) => c === 'start main').length, 3, 'the app was started again');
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
    assert.match(failed, /kill run: expected the killed AIM\.exe \(pid 110\) to exit within 60 s after the kill, observed no exit, and it is still listed at that moment \(Windows had not ended it in that time; a new start cannot take the profile's single-instance lock before its exit\); samples of the killed AIM\.exe \(pid 110\), every 2 s from the kill: \d+ answered \(the first at \d+ ms and the last at \d+ ms after the kill\); threads 30 then \d+; handles 800 then \d+; CPU time did not advance between the first and the last sample \(it had used 1200 ms\); still listed at the last look: /);
    assert.ok(sampled.length > 2, 'it sampled while it waited for the bound');
    assert.equal(LIMITS.killGoneMs, 60_000, 'the bound is as it was');
    assert.equal(calls.filter((c) => c === 'start main').length, 2, 'the app was not started again');
  });

  it('puts the samples in the sentence of a bound that ran out even when every sample hangs', async () => {
    const { world, logLines } = fakeWorld({ exitNeverSeen: true, sampleHangs: true });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /observed no exit, and it is not listed at that moment \(Windows had not ended it in that time; a new start cannot take the profile's single-instance lock before its exit\); samples of the killed AIM\.exe \(pid 110\), every 2 s from the kill: none answered before the wait ended; .*; 1 sample asked at \d+ ms had not answered/);
  });

  it('asks for nothing more when the wait is cut short: a run that was interrupted at the wait leaves no read going on', async () => {
    const { world, logLines, sampled } = fakeWorld({ shellStays: true, sampleLate: true });
    const sample = world.sample;
    world.sample = (pids) => {
      world.interrupt();
      return sample(pids);
    };
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.includes('FAILED at')), /interrupted \(Ctrl\+C or SIGTERM\)/);
    const readsAtTheEnd = sampled.length;
    await sleepMs(30);
    assert.ok(sampled.length <= readsAtTheEnd + 1, `${sampled.length} reads after ${readsAtTheEnd} at the end of the run`);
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

  it('samples nothing and says nothing of Defender off Windows', async () => {
    const { world, logLines, sampled, defenderAsked } = fakeWorld({ shellLingersMs: 6000 });
    world.platform = 'linux';
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.ok(logLines.some((l) => l.startsWith(`${STAGE}the killed AIM.exe (pid 110) exited`)), 'the run got as far as the kill run\'s wait for the exit');
    assert.equal(sampled.length, 0);
    assert.equal(defenderAsked.count, 0);
    assert.deepEqual(logLines.filter((l) => l.includes('Defender') || l.includes(WORDS)), []);
  });
});
