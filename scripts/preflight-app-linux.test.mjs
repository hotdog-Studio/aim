// The app smoke on Linux (scripts/preflight-app.mjs, Task 232), run on a fake world: no Electron, no app, no container. The real run is `corepack pnpm preflight:app --app=<folder>` inside a container
// (docs/testing.md, "The app's smoke on Linux"). The Windows runs are in scripts/preflight-app.test.mjs and are unchanged.
import assert from 'node:assert/strict';
import console from 'node:console';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PREVIOUS_RUN_WAITING_LINE, previousRunStoppedLine } from '../apps/desktop/src/previous-run.ts';
import { launchWaitLine } from '../apps/desktop/src/relaunch.ts';
import { LOCK_REFUSED_LINE, SMOKE_FORMAT, STATE_WAIT_MS } from '../apps/desktop/src/smoke.ts';
import { portTakenText } from '../apps/desktop/src/texts.ts';
import { BRIDGE_KEYS, SANDBOX_OFF_SWITCHES, splitSmokeOutput } from './app-checks.mjs';
import { SYSTEM_PROGRAMS } from './app-linux.mjs';
import {
  APP_FOLDER, APP_REFUSED_LINE, LIMITS, SKIPPED_LINE, SMOKE_DIR, USER_FOLDER, appArgument, appEnv, argumentRefusal, layoutProblemsOf, main, runApp, runPaths,
} from './preflight-app.mjs';

const BASE = '/w/dist/desktop-smoke';
const APP = path.posix.join(BASE, APP_FOLDER);
const OWN = 1;

/** The environment of the smoke's own process on a developer's Linux desktop (and a few things that must never reach the app). */
const DESKTOP = {
  PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/home/real', DISPLAY: ':0', XAUTHORITY: '/home/real/.Xauthority', LANG: 'en_US.UTF-8', TZ: 'Europe/Paris',
  XDG_CONFIG_HOME: '/home/real/.config', XDG_DATA_HOME: '/home/real/.local/share', XDG_CACHE_HOME: '/home/real/.cache', XDG_RUNTIME_DIR: '/run/user/1000', XDG_SESSION_TYPE: 'x11', TMPDIR: '/home/real/tmp',
  DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', CHROME_DEVEL_SANDBOX: '/home/real/chrome-sandbox', ELECTRON_RUN_AS_NODE: '1', ELECTRON_DISABLE_SANDBOX: '1', NODE_OPTIONS: '--inspect',
  AIM_CONFIG_DIR: '/real/config', AIM_PASSWORD: 'real', AIM_DESKTOP_SECRET: 'leak', HOSTNAME: 'box', PORT: '3000', http_proxy: 'http://proxy:3128',
};

const paths = (name = 'main', over = {}) => runPaths({ name, appDir: APP, base: BASE, cardsDir: '/w/test/fixtures/cards', webPort: 8123, workerPort: 8124, version: '1.19.0', platform: 'linux', arch: 'x64', ...over });

describe('runPaths on Linux', () => {
  const run = paths();

  it('puts the program, the app\'s Node and its tools where the package does, and every folder of the run inside the profile, whose name has a space and a non-ASCII letter', () => {
    assert.equal(run.exe, `${APP}/aim`);
    assert.equal(run.node, `${APP}/resources/aim/node/bin/node`);
    assert.equal(run.toolsDir, `${APP}/resources/aim/tools/linux-x64`);
    assert.equal(run.profile, `${BASE}/profiles/main/${USER_FOLDER}`);
    for (const name of ['configHome', 'dataHome', 'cacheHome', 'temp', 'dataDir']) assert.ok(run[name].startsWith(`${run.profile}/`), `${name}: ${run[name]}`);
    assert.equal(run.configHome, `${run.profile}/.config`);
    assert.equal(run.dataDir, `${run.profile}/.local/share/aim`);
    assert.equal(run.configDir, `${run.dataDir}/config`);
    assert.equal(run.logFile, `${run.dataDir}/logs/aim.log`);
    assert.equal(run.settingsFile, `${run.dataDir}/desktop.json`);
    assert.equal(run.pathDir, `${BASE}/path/main`);
    assert.equal(run.roaming, undefined);
    assert.equal(run.local, undefined);
  });

  it('expects the profile as the root of every folder, and says the platform and the programs of the system the tools may come from', () => {
    assert.deepEqual(run.expect, { version: '1.19.0', appDir: APP, root: run.profile, origin: 'http://127.0.0.1:8123', toolsDir: run.toolsDir, platform: 'linux', systemPrograms: SYSTEM_PROGRAMS });
  });

  it('has the tools of the machine\'s architecture', () => {
    assert.equal(paths('main', { arch: 'arm64' }).toolsDir, `${APP}/resources/aim/tools/linux-arm64`);
  });
});

describe('appEnv on Linux', () => {
  const run = paths();
  const env = appEnv({ base: DESKTOP, run, platform: 'linux' });

  it('points home and the four folders Electron and the shell read their places from into the throw-away profile', () => {
    assert.equal(env.HOME, run.profile);
    assert.equal(env.XDG_CONFIG_HOME, `${run.profile}/.config`);
    assert.equal(env.XDG_DATA_HOME, `${run.profile}/.local/share`);
    assert.equal(env.XDG_CACHE_HOME, `${run.profile}/.cache`);
    assert.equal(env.TMPDIR, `${run.profile}/tmp`);
    for (const name of ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'TMPDIR']) assert.ok(env[name].startsWith(BASE), `${name}: ${env[name]}`);
  });

  it('gives a PATH that is one folder the run made, and no other', () => {
    assert.equal(env.PATH, run.pathDir);
    assert.equal(Object.keys(env).filter((name) => name.toUpperCase() === 'PATH').length, 1);
  });

  it('lets the display\'s variables through, and the rest of the machine\'s (its proxy, its language)', () => {
    assert.equal(env.DISPLAY, ':0');
    assert.equal(env.XAUTHORITY, '/home/real/.Xauthority');
    assert.equal(env.LANG, 'en_US.UTF-8');
    assert.equal(env.http_proxy, 'http://proxy:3128');
  });

  it('drops what the Windows list drops, the real session\'s buses and runtime folder, Chromium\'s own settings, and everything that would turn the sandbox off', () => {
    for (const name of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_DISABLE_SANDBOX', 'NODE_OPTIONS', 'AIM_CONFIG_DIR', 'AIM_DESKTOP_SECRET', 'HOSTNAME', 'PORT', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'DBUS_SESSION_BUS_ADDRESS', 'CHROME_DEVEL_SANDBOX']) {
      assert.equal(env[name], undefined, name);
    }
    assert.notEqual(env.AIM_PASSWORD, 'real');
    assert.deepEqual(Object.keys(env).filter((name) => /sandbox/i.test(name)), []);
    assert.ok(!Object.values(env).some((value) => SANDBOX_OFF_SWITCHES.some((word) => String(value).includes(word))), 'a switch that turns the sandbox off is in a value');
  });

  it('sets what the run needs, as on Windows: the shell\'s file, the fake devices, the hooks, the user, the import folder, UTC', () => {
    assert.equal(env.AIM_DESKTOP_SMOKE, run.shellFile);
    assert.equal(env.AIM_FAKE_DEVICES, run.fakeDir);
    assert.equal(env.AIM_TEST_HOOKS, '1');
    assert.deepEqual([env.AIM_USERNAME, env.AIM_PASSWORD], [run.user, run.password]);
    assert.equal(env.AIM_IMPORT_ROOT, run.importDir);
    assert.equal(env.TZ, 'UTC');
    assert.equal(env.USERPROFILE, undefined);
    assert.equal(env.LOCALAPPDATA, undefined);
  });

  it('does not change the environment it is given', () => {
    assert.equal(DESKTOP.HOME, '/home/real');
    assert.equal(DESKTOP.ELECTRON_RUN_AS_NODE, '1');
  });
});

describe('what main does on each system', () => {
  const noUid = 1000;
  const capture = async (action) => {
    const lines = [];
    const log = console.log;
    console.log = (line) => lines.push(line);
    try {
      return { code: await action(), lines };
    } finally {
      console.log = log;
    }
  };

  it('reads --app=<folder> from the arguments, resolved from the working folder, and says when it names nothing', () => {
    assert.deepEqual(appArgument(['--keep-logs']), { given: false });
    assert.deepEqual(appArgument(['--app=/pkg/opt/AIM'], '/w'), { given: true, folder: path.resolve('/w', '/pkg/opt/AIM') });
    assert.equal(appArgument(['--app=a', '--app=b'], '/w').folder, path.resolve('/w', 'b'));
    assert.match(appArgument(['--app']).problem, /--app needs the folder that holds the program aim/);
    assert.match(appArgument(['--app=']).problem, /--app needs the folder/);
  });

  it('on Linux with no app prints a line that reads as a skip and passes: never "passed"', async () => {
    const { code, lines } = await capture(() => main([], 'linux', noUid));
    assert.equal(code, 0);
    assert.deepEqual(lines, [SKIPPED_LINE]);
    assert.match(SKIPPED_LINE, /^preflight:app SKIPPED \(.*on Linux it runs against a package's payload; the package stage gives it one, or pass --app=<folder>\)$/);
    assert.ok(!/PASSED/.test(SKIPPED_LINE));
  });

  it('as the superuser refuses with a sentence before anything starts, and fails', async () => {
    const { code, lines } = await capture(() => main(['--app=/pkg/opt/AIM'], 'linux', 0));
    assert.equal(code, 2);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^preflight:app: refused: this is the superuser/);
  });

  it('on Windows refuses --app with a sentence, and without it changes nothing', () => {
    assert.deepEqual(argumentRefusal({ platform: 'win32', given: { given: true, folder: '/x' }, uid: undefined }), { line: APP_REFUSED_LINE, code: 2 });
    assert.equal(argumentRefusal({ platform: 'win32', given: { given: false }, uid: undefined }), undefined);
    assert.match(APP_REFUSED_LINE, /--app names the folder of a Linux package's payload; on Windows the stage builds the app itself/);
  });

  it('on Linux with an app and an unprivileged user goes on, and with a bad --app refuses', () => {
    const fine = () => undefined;
    assert.equal(argumentRefusal({ platform: 'linux', given: { given: true, folder: '/x' }, uid: 1000, folderProblem: fine }), undefined);
    assert.equal(argumentRefusal({ platform: 'linux', given: { given: true, folder: '/x' }, uid: undefined, folderProblem: fine }), undefined);
    assert.equal(argumentRefusal({ platform: 'linux', given: { given: true, problem: 'x' }, uid: 1000, folderProblem: fine }).code, 2);
  });

  it('refuses a folder that is not an app with the sentence of the check, exit 2, as the superuser check comes first', () => {
    const bad = () => 'preflight:app: --app names /x, which does not exist';
    assert.deepEqual(argumentRefusal({ platform: 'linux', given: { given: true, folder: '/x' }, uid: 1000, folderProblem: bad }), { line: 'preflight:app: --app names /x, which does not exist', code: 2 });
    assert.match(argumentRefusal({ platform: 'linux', given: { given: true, folder: '/x' }, uid: 0, folderProblem: bad }).line, /superuser/);
  });

  it('puts a layout rule that throws on a folder that is not an app into one sentence instead of a raw exception', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aim-layout-'));
    try {
      const problems = layoutProblemsOf(dir, '1.19.0');
      assert.ok(problems.length >= 1);
      assert.ok(problems.every((p) => typeof p === 'string' && p.length > 0));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('main refuses a missing folder, a file and an empty folder with one sentence each and exit 2, before it makes or deletes anything', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aim-main-app-'));
    const smokeBefore = existsSync(SMOKE_DIR);
    try {
      writeFileSync(path.join(dir, 'a-file'), 'x');
      mkdirSync(path.join(dir, 'empty'));
      for (const [name, expected] of [['nothing', /which does not exist/], ['a-file', /which is a file/], ['empty', /which holds no program aim/]]) {
        const lines = [];
        const log = console.log;
        console.log = (line) => lines.push(line);
        try {
          assert.equal(await main([`--app=${path.join(dir, name)}`], 'linux', 1000), 2, name);
        } finally {
          console.log = log;
        }
        assert.equal(lines.length, 1, name);
        assert.match(lines[0], expected);
      }
      assert.equal(existsSync(SMOKE_DIR), smokeBefore, 'the smoke folder was made or removed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── runApp on a fake Linux world ───────────────────────────────────────────────────────────────────────────────────────────────────

const USERNS = { main: 'user:[1]', renderer: 'user:[2]' };

/** The shell's file of a right start of `run` on Linux. */
/** `over` replaces members of the file; `pageOver` replaces members of its `page`. */
function shellFile(run, { pageOver = {}, ...over } = {}) {
  const data = `${run.configHome}/AIM`;
  const tools = ['ffmpeg', 'ffprobe', 'rclone'].map((name) => ({ name, found: true, path: path.posix.join(run.toolsDir, name, 'bin', name), bundled: true, unavailable: false }));
  const system = SYSTEM_PROGRAMS.map((name) => ({ name, found: name !== 'gphoto2', path: name === 'gphoto2' ? null : path.posix.join(run.pathDir, name), bundled: false, unavailable: false }));
  return {
    format: SMOKE_FORMAT, pid: 100, startedAt: 'x', stage: 'checked',
    app: {
      version: '1.19.0', electron: '45', chrome: '1', node: '24', platform: 'linux', arch: 'x64', packaged: true, execPath: run.exe, resourcesPath: path.posix.join(run.appDir, 'resources'), appPath: 'x',
      paths: { userData: data, sessionData: data, logs: `${data}/logs`, crashDumps: `${data}/Crashpad`, temp: run.temp, appData: run.configHome, home: run.profile, pictures: `${run.profile}/Pictures` },
    },
    loads: ['file:///x/starting.html', `${run.origin}/`],
    shellPages: [{ url: 'file:///x/starting.html', bridge: 'undefined', shown: 'Starting AIM…' }],
    page: {
      url: `${run.origin}/`, title: 'AIM', stateStatus: 200, serviceOk: true, hasRequire: false, hasProcess: false, bridge: { keys: [...BRIDGE_KEYS], version: '1.19.0', platform: 'linux', importFolderNote: null }, settings: {}, frameBridge: 'undefined',
      settingsRefused: "Error invoking remote method 'aim:settings:set': Error: AIM refused this call",
      permissions: { geolocation: 'denied', notifications: 'denied', camera: 'denied', microphone: 'denied', 'clipboard-read': 'denied' }, notificationPermission: 'denied', directoryPicker: 'function', tools: [...tools, ...system], ...pageOver,
    },
    processes: [{ pid: 100, type: 'Browser' }, { pid: 105, type: 'Tab' }],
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
    windowTitle: 'Dashboard · AIM',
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

/**
 * A Linux world in which the app is a few records: starting it adds the shell (`aim`), a zygote, the supervisor, the worker, the web (all of Node, named as Node names its thread, and the web as Next
 * names it) and a renderer; `--quit` removes them; a kill removes the shell, the zygote and the renderer at once and the supervisor's tree OLD_STOP_MS later. `fail` names the step that goes wrong.
 */
function fakeLinuxWorld(fail = {}) {
  const calls = [];
  /** What `endProcess` was given: the pid and the start time the smoke recorded for it. */
  const endedWith = [];
  /** The pids each read of the sampler asked about, and how many times Defender was asked: neither is ever asked on Linux. */
  const sampled = [];
  const defenderAsked = { count: 0 };
  const logLines = [];
  const procs = [{ pid: OWN, ppid: 0, name: 'node', started: '0', state: 'S' }];
  let clock = 0;
  let nextPid = 100;
  let live;
  let standin = 0;
  let standins = 0;
  const runs = new Map();
  let mainOutput = '';
  let stopping;
  /** The shell killed outright that the process listing still shows: its pids, and when it leaves the listing (`at` undefined: never). The listing is not what the lock depends on: see `exiting`. */
  let lingering;
  /** The killed shell's exit, not yet seen: its process record and when it is seen (`at` undefined: never). A start made before that finds the profile's lock held: it says so, waits, and takes the lock at the exit. */
  let exiting;
  /** The `aim --quit` launch that was started and not waited for: the record the script was given. */
  let quitProc;
  /** The start that found the lock held and waits for it: its process record, when it was refused and its run (the lock is taken in `settle`, once the holder's exit is seen). */
  let waitingStart;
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
      exiting.proc.result = { code: exiting.code ?? 1, signal: null };
      exiting = undefined;
    }
    if (waitingStart !== undefined && exiting === undefined && fail.restartNeverGains !== true) takeLock();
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
  /** The app's processes of a start that has the lock (`proc` is the record the start was given). */
  const launched = (run, proc) => {
    webUp = true;
    // A start made while the old supervisor still stops waits for it, and says so.
    if (run.name === 'main' && stopping !== undefined && fail.noWait !== true) {
      mainOutput += `${PREVIOUS_RUN_WAITING_LINE}
`;
      if (fail.noFreeLine !== true) mainOutput += `${previousRunStoppedLine(fail.waitedMs ?? 6400)}
`;
    }
    const base = proc.pid;
    procs.push(
      { pid: base, ppid: OWN, name: 'aim', started: String(base), state: 'S' },
      { pid: base + 1, ppid: base, name: 'aim', started: String(base), state: 'S' },
      { pid: base + 2, ppid: base, name: 'MainThread', started: String(base), state: 'S' },
      { pid: base + 3, ppid: base + 2, name: 'MainThread', started: String(base), state: 'S' },
      { pid: base + 4, ppid: base + 2, name: 'next-server (v1', started: String(base), state: 'S' },
      { pid: base + 5, ppid: base + 1, name: 'aim', started: String(base), state: 'S' },
    );
    live = { proc, run, base };
  };
  /** The start that waited for the lock takes it: the holder's exit has been seen (`gained`: the line it says, unless the case wants it missing). */
  const takeLock = () => {
    const held = waitingStart;
    waitingStart = undefined;
    if (fail.noGainedLine !== true) mainOutput += `${launchWaitLine({ kind: 'gained', waitedMs: clock - held.at })}
`;
    launched(held.run, held.proc);
  };
  /** What a start says when the profile's lock is held: it was refused (`restartSays`: what else it said) and, unless the case wants it missing, that it waits. */
  const refusedSays = () => {
    const more = (fail.restartSays ?? []).map((line) => `${line}
`).join('');
    const waits = fail.noWaitingLine === true ? '' : `${launchWaitLine({ kind: 'waiting' })}
`;
    return `${LOCK_REFUSED_LINE}
${more}${waits}`;
  };
  const start = (run) => {
    settle();
    const proc = { pid: nextPid, result: undefined };
    nextPid += 10;
    if (run.name === 'main' && fail.noStartSmokeLine !== true) mainOutput += `aim smoke: AIM_DESKTOP_SMOKE is set: this run writes ${run.shellFile} and opens no link of the page in the system's browser
`;
    // A start made before the killed shell's exit is seen meets the profile's lock held: it says it was refused and waits, and takes the lock when the shell has exited (`settle`).
    if (run.name === 'main' && exiting !== undefined) {
      mainOutput += refusedSays();
      waitingStart = { proc, run, at: clock };
      return proc;
    }
    launched(run, proc);
    return proc;
  };
  const programOf = (p, run) => (p.name === 'aim' ? run.exe : run.node);
  const inspection = () => ({
    secretFound: true,
    windows: [],
    processes: procs.filter((p) => p.pid >= 100).map((p) => {
      const holds = p.pid === live.base + 2 || p.pid === live.base + 4;
      const renderer = p.pid === live.base + 5;
      const sandboxed = renderer ? { userNamespace: USERNS.renderer, nspid: [p.pid, 17, 1], seccompFilters: fail.noExtraFilter === true || fail.weakStart === calls.filter((c) => c.startsWith('start ')).length ? 2 : 3 } : { userNamespace: USERNS.main, nspid: [p.pid], seccompFilters: 2 };
      return {
        pid: p.pid, name: p.name, path: programOf(p, live.run), commandLine: renderer ? `${live.run.exe} --type=renderer` : programOf(p, live.run), readable: true, error: undefined, holdsSecretVariable: holds, secretInVariables: holds ? ['AIM_DESKTOP_SECRET'] : [],
        secretInCommandLine: false, sandboxVariables: [], ppid: p.ppid, state: 'S', seccomp: 2, ...sandboxed,
      };
    }),
  });
  const failedReport = (run) => {
    const reason = portTakenText(run.webPort, [{ pid: OWN, name: 'node' }]);
    const failed = `file:///x/failed.html?reason=${encodeURIComponent(reason)}`;
    return shellFile(run, { stage: 'starting', loads: ['file:///x/starting.html', failed], shellPages: [{ url: 'file:///x/starting.html', bridge: 'undefined', shown: 'Starting AIM…' }, { url: failed, bridge: 'undefined', shown: reason }], page: undefined });
  };
  const world = {
    platform: 'linux',
    ownPid: OWN,
    ownName: 'node',
    log: (line) => logLines.push(line),
    now: () => {
      settle();
      return clock;
    },
    sleep: (ms) => { clock += ms; return Promise.resolve(); },
    interrupted: () => false,
    pathProblems: () => fail.path ?? [],
    helperMode: () => fail.helperMode ?? 0o100755,
    checkApp: () => { calls.push('checkApp'); return Promise.resolve(fail.layout ?? []); },
    prepare: () => { calls.push('prepare'); },
    setup: (name) => { const run = paths(name, { webPort: 8123 + runs.size * 2, workerPort: 8124 + runs.size * 2 }); runs.set(name, run); return run; },
    start: (run) => {
      calls.push(`start ${run.name}`);
      // A stand-in that already holds the port when the app starts is ended by the shell before it steps around the port.
      if (run.name === 'leftover-start' && fail.standinSurvives !== true) remove([standin]);
      return start(run);
    },
    report: (run) => {
      if (fail.noReport || waitingStart !== undefined) return undefined;
      if (run.name === 'impostor') return failedReport(run);
      return shellFile(run, { secondInstances: calls.filter((c) => c === 'launch second').length, ...(fail.report ?? {}) });
    },
    removeReport: () => {},
    list: () => { settle(); return Promise.resolve(procs.map((p) => ({ ...p }))); },
    lockPid: () => Promise.resolve(live.base + 3),
    pidAlive: (pid) => procs.some((p) => p.pid === pid),
    programOf: (pid) => Promise.resolve(procs.some((p) => p.pid === pid) ? programOf(procs.find((p) => p.pid === pid), live?.run ?? paths()) : ''),
    inspect: () => {
      calls.push('inspect');
      const own = { pid: live.base, className: 'aim', title: 'Dashboard · AIM' };
      return Promise.resolve({ ...inspection(), windows: fail.windows ?? [own], ...(fail.inspection ?? {}) });
    },
    commandLine: (pid) => Promise.resolve(procs.find((p) => p.pid === pid)?.line ?? ''),
    kill: (pid) => {
      calls.push(`kill ${pid}`);
      const shell = [pid, pid + 1, pid + 5];
      const firstKill = calls.filter((c) => c.startsWith('kill ')).length === 1;
      const family = procs.filter((p) => p.pid >= pid && p.pid < pid + 10).map((p) => p.pid);
      if (firstKill) endShell(shell);
      else remove(shell);
      stopping = { pids: family.filter((p) => !shell.includes(p)), at: clock + (firstKill ? fail.oldStopMs ?? OLD_STOP_MS : OLD_STOP_MS) };
      if (exiting === undefined || exiting.proc !== live.proc) live.proc.result = { code: 1, signal: null };
      return Promise.resolve();
    },
    startQuit: () => {
      calls.push('start quit');
      webUp = false;
      if (bigJob !== 'none') bigJob = 'stopped';
      const at = clock + (fail.quitStopMs ?? OLD_STOP_MS);
      stopping = { pids: procs.filter((p) => p.pid >= live.base && p.pid < live.base + 10 && !(fail.quitLeaves === true && p.pid === live.base + 2)).map((p) => p.pid), at };
      exiting = { proc: live.proc, at, code: fail.quitExitCode ?? 0 };
      quitProc = { pid: nextPid, result: undefined };
      nextPid += 10;
      return quitProc;
    },
    launch: (run, args, limit, extraEnv) => {
      const what = args.length === 0 ? 'second' : args[0].slice(2);
      calls.push(extraEnv === undefined ? `launch ${what}` : `launch ${what} hostile`);
      const hadApp = procs.some((p) => p.pid >= 100);
      const waited = what === 'quit' && stopping !== undefined;
      if (what === 'quit' && live?.proc.result === undefined && hadApp) {
        remove(procs.filter((p) => p.pid >= 100).map((p) => p.pid));
        live.proc.result = { code: 0, signal: null };
      }
      return Promise.resolve().then(() => {
        if (waited && stopping !== undefined) {
          clock = Math.max(clock, stopping.at);
          settle();
        }
        // A launch made while a live AIM runs is refused the lock and acknowledged by that AIM (`secondLines`: what it said instead).
        const lockLines = what === 'second' ? (fail.secondLines ?? [LOCK_REFUSED_LINE, launchWaitLine({ kind: 'acknowledged' })]) : [];
        const says = [`aim smoke: AIM_DESKTOP_SMOKE is set: this run writes ${run.shellFile} and opens no link of the page in the system's browser`, ...lockLines];
        // `printed`: the text a launch wrote, classified as the real launch does it (on Linux only Chromium's dbus/ lines are the engine's).
        if (fail.printed !== undefined) return { code: 0, ms: 12, ...splitSmokeOutput(`${says.join('\n')}\n${fail.printed}`, 'linux'), timedOut: false };
        return { code: 0, ms: 12, output: fail.output ?? '', smokeLines: says, engineLines: fail.engineLines ?? ['[1:1/1:ERROR:dbus/bus.cc:406] Failed to connect to the bus'], timedOut: false };
      });
    },
    runSmoke: () => { calls.push('smoke'); return Promise.resolve(0); },
    makeLongClip: () => { calls.push('clip'); },
    plugLongCard: () => {
      calls.push('plug');
      if (fail.noThirdEncode === true && calls.filter((c) => c === 'plug').length > 1) return;
      procs.push({ pid: live.base + 6, ppid: live.base + 3, name: 'ffmpeg', started: String(live.base + 1000), state: 'S', line: 'ffmpeg -c:v libx264 LONG0001.MP4 out.mp4' });
    },
    removeLongCard: () => { calls.push('unplug'); },
    plugBigCard: () => {
      calls.push('plug big');
      bigJob = fail.noCopy === true || fail.bigJobFails !== undefined ? 'idle' : 'copying';
    },
    removeBigCard: (run, part) => { calls.push('unplug big'); removedPart.push(part); },
    logSize: () => Promise.resolve(0),
    anonymousState: () => reachWeb('state').then(() => 401),
    roamingEntries: () => { calls.push('roaming'); return ['something']; },
    fuses: () => Promise.resolve([{ 0: 48, 5: 49 }, { RunAsNode: 0, OnlyLoadAppFromAsar: 5 }, { runAsNode: false, onlyLoadAppFromAsar: true }]),
    readLog: () => Promise.resolve((fail.killLog !== undefined && calls.some((c) => c.startsWith('kill ')) && !calls.includes('unplug') ? fail.killLog : undefined) ?? ['Created the import folder ' + (runs.get('main')?.importDir ?? ''), fail.workerLine ?? 'aim v1.19.0 starting', 'start: stop: the line "stop" on stdin', 'start: stop: stdin closed: the parent is gone', ...(fail.noStopCount === true ? [] : [`start: stop: the worker exited with 0 (${fail.quitStopMs ?? OLD_STOP_MS} ms)`]), 'start: stopped, exit 0'].filter((line) => !(fail.noQuitStopLine === true && calls.includes('start quit') && line.includes('the line "stop" on stdin'))).join('\n')),
    jobs: async () => {
      await reachWeb('jobs');
      const killed = [{ id: 7, volume_id: 'fake-long', status: 'failed', message: 'interrupted' }];
      const ended = bigJob === 'stopped' || fail.bigJobFails !== undefined;
      const endedStatus = fail.bigJobFails === undefined ? (fail.relaunchJobStatus ?? 'failed') : 'failed';
      const endedMessage = fail.bigJobFails ?? fail.relaunchJobMessage ?? 'interrupted';
      const stopped = calls.includes('plug big') ? [{ id: 8, volume_id: 'fake-big', status: ended ? endedStatus : 'running', message: ended ? endedMessage : null }] : [];
      return Promise.resolve([...stopped, ...killed]);
    },
    visit: (run, pages) => reachWeb('visit').then(() => pages.map((p) => ({ path: p, status: 200, html: true }))),
    partFiles: () => Promise.resolve(bigJob === 'copying' ? [path.posix.join(APP, 'import', '.BIG00001.JPG.0123456789ab.part')] : []),
    placeImpostor: () => Promise.resolve(true),
    impostorRequests: () => [{ method: 'GET', url: '/api/health', header: false }],
    impostorListening: () => true,
    startStandin: (run) => {
      calls.push('start standin');
      standin = 777 + standins++;
      procs.push({ pid: standin, ppid: 0, name: 'MainThread', started: String(standin), state: 'S' });
      return Promise.resolve({ pid: standin, path: run.node });
    },
    holdStandin: () => { calls.push('hold standin'); return Promise.resolve(true); },
    placeStandin: () => { calls.push('place standin'); if (fail.standinSurvives !== true) remove([standin]); return Promise.resolve(true); },
    standinSaid: () => (calls.includes('place standin') && fail.raceSaid !== undefined ? fail.raceSaid : (fail.said ?? 'waiting\nlistening\nconnection\nsignalled:SIGTERM\n')),
    readSettings: (run) => Promise.resolve(JSON.stringify({ webPort: run.webPort, workerPort: run.workerPort })),
    appOutput: (run) => {
      if (!run.name.startsWith('leftover')) return Promise.resolve(mainOutput);
      return Promise.resolve(fail.noEndedLine === true ? 'nothing said' : `aim: ended a leftover AIM that held port ${run.webPort}: process ${standin} (${run.node})`);
    },
    stopStandin: () => { calls.push('stop standin'); remove([standin]); },
    stopImpostor: () => { calls.push('stop impostor'); },
    makeReadOnly: () => { calls.push('read-only'); },
    manifest: () => Promise.resolve(new Map([['x', '1:1']])),
    restoreWritable: () => { calls.push('writable'); },
    leftovers: () => Promise.resolve([...procs.filter((p) => p.pid >= 100).map((p) => ({ pid: p.pid, name: p.name, path: p.name, started: p.started })), ...(calls.some((c) => c.startsWith('start ')) ? (fail.stray ?? []) : [])]),
    endProcess: (pid, started) => {
      calls.push(`end ${pid}`);
      endedWith.push([pid, started]);
      remove([pid]);
      if (pid === quitProc?.pid) quitProc.result = { code: null, signal: 'SIGKILL' };
      return Promise.resolve();
    },
    sample: (pids) => { sampled.push(pids); return Promise.resolve([]); },
    sampleSleep: () => Promise.resolve(),
    defender: () => { defenderAsked.count += 1; return Promise.resolve({}); },
    showLog: (run) => { calls.push(`show ${run.name}`); },
    keepLogs: () => { calls.push('keep'); },
    cleanup: () => { calls.push('cleanup'); },
    procs,
  };
  world.removedPart = removedPart;
  world.refusedReads = refusedReads;
  return { world, calls, logLines, endedWith, sampled, defenderAsked };
}

describe('runApp on Linux', () => {
  it('passes when every step is right: it checks the folder it was given and builds nothing, proves the sandbox from outside, and ends the stand-ins itself', async () => {
    const { world, calls, logLines } = fakeLinuxWorld();
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.ok(!calls.includes('build'));
    assert.ok(!calls.includes('roaming'), 'Electron\'s Roaming folder is Windows\'');
    assert.deepEqual(calls.filter((c) => !c.startsWith('end ') && c !== 'inspect'), [
      'checkApp', 'prepare',
      'launch quit', 'launch quit hostile', 'start main', 'smoke', 'launch second', 'launch quit',
      'clip', 'start main', 'plug', 'kill 110', 'start main', 'unplug',
      'plug big', 'start quit', 'start main', 'unplug big', 'plug', 'kill 140', 'launch quit',
      'read-only', 'start read-only', 'launch quit', 'writable',
      'start impostor', 'launch quit',
      'start standin', 'hold standin', 'start leftover-start', 'launch quit',
      'start standin', 'start leftover', 'place standin', 'launch quit',
      'stop impostor', 'stop standin', 'cleanup',
    ]);
    const log = logLines.join('\n');
    assert.match(log, /chrome-sandbox in the app's copy has mode 755: not set-uid/);
    assert.match(log, /Chromium's sandbox is on, proved from outside: 1 renderer\(s\) \(pid 105\): user namespace user:\[2\] against the main program's user:\[1\]; NSpid 105\/17\/1; Seccomp_filters: 3 against the main program's 2/);
    assert.match(log, /1 lines of Chromium's about the bus it does not find/);
    assert.match(log, /preflight:app: second launch: exit 0 after \d+ ms, refused the lock and acknowledged by the running AIM, the first instance was told, the same supervisor, worker and web run/);
    assert.match(log, /preflight:app: relaunch during a quit: aim --quit asked the running AIM to stop while the job 8 of the big card was copying a file of 4096 MiB; .* was refused the single-instance lock, said it waited, took the lock \d+ ms after the refusal, and loaded \S+ signed in; the job 8 ended failed \(interrupted\)/);
    assert.match(log, /the app started \d+ ms after the kill, its launch found the single-instance lock free at once, /);
    assert.match(log, /the shell ended the stand-in \(process 777\) that held port \d+ before it stepped around it, said so, kept the saved ports in desktop.json, and the window loaded \S+ signed in; the stand-in heard one SIGTERM and was sent nothing/);
    assert.match(log, /leftover run: the shell ended the stand-in \(process 778\) that held port \d+, said so, started again, and the window loaded \S+ signed in; the stand-in heard one SIGTERM and was sent nothing but the shell's own readiness question \(0 header-less GET \/api\/health polls\)/);
    assert.match(log, /the window shows the failed page that names the port and node \(process 1\)/);
    assert.match(logLines.at(-1), /^preflight:app PASSED in [\d.]+ min$/);
  });

  it('ends a program left running under the smoke folder with the start time it was listed with, so that a pid the system gave to another process is not signalled', async () => {
    const { world, endedWith } = fakeLinuxWorld({ stray: [{ pid: 4000, name: 'x', path: '/w/dist/desktop-smoke/x', started: '9' }] });
    assert.equal(await runApp(world), 1);
    assert.ok(endedWith.some(([pid, started]) => pid === 4000 && started === '9'), JSON.stringify(endedWith));
  });

  it('is red when a --quit launch prints a Chromium line that is not from a dbus/ file: only the bus lines are the engine\'s on Linux', async () => {
    const bus = '[33:1126/130445.586651:ERROR:dbus/bus.cc:406] Failed to connect to the bus: Failed to connect to socket /run/dbus/system_bus_socket: No such file or directory';
    const gpu = '[33:1126/130445.600000:ERROR:gpu/command_buffer/service/gles2_cmd_decoder.cc:1] something broke';
    const fine = fakeLinuxWorld({ printed: `${bus}\n${bus}` });
    assert.equal(await runApp(fine.world), 0, fine.logLines.join('\n'));
    assert.match(fine.logLines.join('\n'), /--quit with no AIM running: 2 lines of Chromium's about the bus it does not find/);
    const { world, logLines } = fakeLinuxWorld({ printed: `${bus}\n${gpu}` });
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.startsWith('preflight:app: FAILED at'));
    assert.match(failed, /--quit with no AIM running: expected exit 0 at once with no output, observed exit 0 after 12 ms, and printed ".*gpu\/command_buffer/);
  });

  it('is red before anything starts when the folder it was given is not the Linux app', async () => {
    const { world, calls, logLines } = fakeLinuxWorld({ layout: ['resources/aim/start.mjs is missing'] });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.startsWith('preflight:app: FAILED at')), /the app folder it was given:\n {2}- resources\/aim\/start\.mjs is missing/);
    assert.ok(!calls.some((c) => c.startsWith('start ') || c.startsWith('launch ')), 'something started');
  });

  it('says that the tools report of the worker never came, once, when the shell file says so (and not that each tool is not listed)', async () => {
    const { world, logLines } = fakeLinuxWorld({ report: { pageOver: { tools: [], toolsReportCame: false } } });
    assert.equal(await runApp(world), 1);
    const failed = logLines.find((l) => l.startsWith('preflight:app: FAILED at'));
    assert.match(failed, new RegExp(`the worker's tools report never came within ${STATE_WAIT_MS / 1000} s`));
    assert.doesNotMatch(failed, /not listed/);
  });

  it('is red when chrome-sandbox is set-uid: the route proved must be the user namespace\'s, and its mode is said', async () => {
    const { world, calls, logLines } = fakeLinuxWorld({ helperMode: 0o104755 });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.startsWith('preflight:app: FAILED at')), /Chromium's sandbox helper:\n {2}- chrome-sandbox: expected no set-uid bit .*observed mode 4755/);
    assert.ok(!calls.some((c) => c.startsWith('launch ')));
  });

  it('is red when a renderer has no filter more than the main program: Seccomp: 2 alone is not accepted', async () => {
    const { world, logLines } = fakeLinuxWorld({ noExtraFilter: true });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.startsWith('preflight:app: FAILED at')), /Seccomp_filters of the renderer \(pid 105\): expected more than the main program's 2, observed 2/);
  });

  it('proves the sandbox on every start whose file is judged as a whole: the first, the one right after the kill, and the read-only one', async () => {
    const ok = fakeLinuxWorld();
    assert.equal(await runApp(ok.world), 0, ok.logLines.join('\n'));
    assert.equal(ok.logLines.filter((l) => l.includes("Chromium's sandbox is on, proved from outside")).length, 3, ok.logLines.join('\n'));
    // starts, in order (the count is of the calls that begin with "start ", the `aim --quit` that is not waited for among them): 1 the first start, 2 the kill run, 3 the start right after the kill, 4 that `--quit`, 5 the relaunch during it, 6 the read-only run
    for (const [weak, step] of [[3, 'start right after the kill'], [6, 'read-only run']]) {
      const { world, logLines } = fakeLinuxWorld({ weakStart: weak });
      assert.equal(await runApp(world), 1, step);
      assert.match(logLines.find((l) => l.startsWith('preflight:app: FAILED at')), new RegExp(`${step}: Chromium's sandbox:\n {2}- Seccomp_filters of the renderer`), step);
    }
  });

  it('is red when a command line switches the sandbox off', async () => {
    const { world, logLines } = fakeLinuxWorld();
    // The fake inspection is rebuilt with a switch in the shell's own command line.
    const real = world.inspect;
    world.inspect = async (...args) => {
      const answer = await real(...args);
      return { ...answer, processes: answer.processes.map((p) => (p.pid === 100 ? { ...p, commandLine: `${p.commandLine} --no-sandbox` } : p)) };
    };
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.startsWith('preflight:app: FAILED at')), /expected no switch that turns the sandbox off, observed --no-sandbox/);
  });

  it('is red when the stand-in on the saved port heard no SIGTERM or another signal, or was sent bytes', async () => {
    const none = fakeLinuxWorld({ said: 'waiting\nlistening\nconnection\n' });
    assert.equal(await runApp(none.world), 1);
    assert.match(none.logLines.find((l) => l.startsWith('preflight:app: FAILED at')), /what the stand-in \(process 777\) heard: expected one SIGTERM/);
    const other = fakeLinuxWorld({ said: 'waiting\nlistening\nsignalled:SIGTERM\nsignalled:SIGHUP\nrequest {"line":"GET / HTTP/1.1","header":false}\n' });
    assert.equal(await runApp(other.world), 1);
    const failed = other.logLines.find((l) => l.startsWith('preflight:app: FAILED at'));
    assert.match(failed, /what the stand-in \(process 777\) heard: expected one SIGTERM.*signalled:SIGHUP/);
    assert.match(failed, /what the stand-in \(process 777\) was sent: expected nothing/);
  });

  const poll = (over = {}) => `request ${JSON.stringify({ line: 'GET /api/health HTTP/1.1', header: false, ...over })}\n`;

  it('at race time accepts the shell\'s own readiness polls and says how many, and is red for any other request', async () => {
    const { world, logLines } = fakeLinuxWorld({ raceSaid: `waiting\nlistening\nconnection\n${poll()}connection\n${poll()}signalled:SIGTERM\n` });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.match(logLines.join('\n'), /was sent nothing but the shell's own readiness question \(2 header-less GET \/api\/health polls\)/);
    const other = fakeLinuxWorld({ raceSaid: `waiting\nlistening\n${poll({ header: true })}signalled:SIGTERM\n` });
    assert.equal(await runApp(other.world), 1);
    assert.match(other.logLines.find((l) => l.startsWith('preflight:app: FAILED at')), /was sent: expected nothing but header-less GET \/api\/health polls/);
  });

  it('at the start of the app even a readiness poll sent to the stand-in is red', async () => {
    const { world, logLines } = fakeLinuxWorld({ said: `waiting\nlistening\n${poll()}signalled:SIGTERM\n` });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.startsWith('preflight:app: FAILED at')), /was sent: expected nothing, observed/);
  });

  it('is red when the shell leaves the stand-in standing, at the start and at race time, as on Windows', async () => {
    const survives = fakeLinuxWorld({ standinSurvives: true });
    assert.equal(await runApp(survives.world), 1);
    assert.match(survives.logLines.find((l) => l.startsWith('preflight:app: FAILED at')), /the leftover AIM at the start:\n {2}- the leftover AIM \(process 777\) that held port \d+: expected ended by the shell, observed still running/);
    const silent = fakeLinuxWorld({ noEndedLine: true });
    assert.equal(await runApp(silent.world), 1);
    assert.match(silent.logLines.find((l) => l.startsWith('preflight:app: FAILED at')), /the leftover AIM at the start:\n {2}- the shell's own output: expected the line "aim: ended a leftover AIM that held port/);
  });

  it('is red when the saved ports were rewritten at the start of the app (the shell stepped around the leftover instead of ending it)', async () => {
    const { world, logLines } = fakeLinuxWorld();
    world.readSettings = (run) => Promise.resolve(JSON.stringify({ webPort: run.webPort + 2, workerPort: run.workerPort + 2 }));
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.startsWith('preflight:app: FAILED at')), /the saved web port in desktop\.json after the start: expected \d+ \(kept: the leftover was ended, the port not stepped around\)/);
  });

  it('is red when the window of a program that is not the app is visible, and names its owner', async () => {
    const { world, logLines } = fakeLinuxWorld({ windows: [{ pid: 100, className: 'aim', title: 'Dashboard' }, { pid: 103, className: 'XTerm', title: 'tool' }] });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.find((l) => l.startsWith('preflight:app: FAILED at')), /a visible window of class XTerm titled "tool" belongs to MainThread \(pid 103\): expected a window of aim's own processes only/);
  });

  // The profile's single-instance lock is the killed shell's open file, and its exit is what frees it. The restart is made at once, without waiting for the exit: a launch refused the lock says it waits and takes the lock at the exit.
  it('starts again at once, before the killed shell has exited, by its own name: the launch is refused the lock, says it waits, takes the lock at the exit, and the exit time is told', async () => {
    const { world, calls, logLines } = fakeLinuxWorld({ shellLingersMs: 2000 });
    const start = world.start;
    const supervisorListed = [];
    world.start = (run) => {
      supervisorListed.push([run.name, world.procs.some((p) => p.pid === 112)]);
      return start(run);
    };
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    const log = logLines.join('\n');
    const said = logLines.filter((l) => l.startsWith('preflight:app: kill run: the killed aim'));
    assert.equal(said.length, 1, said.join('\n'));
    const [, pid, ms] = /^preflight:app: kill run: the killed aim \(pid (\d+)\) exited (\d+) ms after the kill; it is no longer listed$/.exec(said[0]) ?? [];
    assert.equal(pid, '110', said[0]);
    assert.ok(Number(ms) >= 2000, `the line says ${ms} ms, and the exit came 2000 ms after the kill`);
    assert.ok(logLines.indexOf('preflight:app: start right after the kill: start') < logLines.indexOf(said[0]), 'the restart began before the exit was seen');
    assert.ok(!log.includes('AIM.exe'), 'no Windows program name in the Linux run');
    assert.equal(calls.filter((c) => c === 'start main').length, 4, 'the first start, the kill run, the restart and the relaunch');
    // The rest of the killed tree (the supervisor and its children) was still stopping when the app started: that wait is what the run proves, and it stays the new start's. The relaunch is made when it has long gone.
    assert.deepEqual(supervisorListed.filter(([name]) => name === 'main').map(([, listed]) => listed), [false, false, true, false]);
    assert.match(log, /the app started \d+ ms after the kill, its launch was refused the single-instance lock, said it waited, and took the lock \d+ ms later, waited 6400 ms for the previous run to finish stopping, and loaded /);
  });

  it('does not demand the wait for the previous run when the old tree had stopped before the restart began, and says so', async () => {
    const { world, logLines } = fakeLinuxWorld({ oldStopMs: 0, noWait: true });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    const said = logLines.filter((l) => l.includes('the previous run had stopped'));
    assert.equal(said.length, 1, said.join('\n'));
    assert.match(said[0], /^preflight:app: kill run: the previous run had stopped before the restart looked at the config folder \(it was seen gone \d+ ms after the kill\): there was nothing to wait for$/);
    assert.ok(!logLines.some((l) => l.includes('waited undefined')), 'the summary does not print a wait that did not happen');
    assert.ok(logLines.some((l) => l.includes('had no previous run to wait for')), 'the summary says there was none');
  });

  it('starts again at the exit although the process listing still shows the killed shell, and says that it is still listed', async () => {
    const { world, logLines } = fakeLinuxWorld({ shellLingersMs: 2000, listedAfterExitMs: 5000 });
    const start = world.start;
    const listedAtRestart = [];
    world.start = (run) => {
      listedAtRestart.push([run.name, world.procs.some((p) => p.pid === 110)]);
      return start(run);
    };
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.deepEqual(listedAtRestart.filter(([name]) => name === 'main').map(([, listed]) => listed), [false, false, true, false], 'the restart did not wait for the listing');
    const said = logLines.filter((l) => l.startsWith('preflight:app: kill run: the killed aim'));
    assert.equal(said.length, 1, said.join('\n'));
    assert.match(said[0], /^preflight:app: kill run: the killed aim \(pid 110\) exited \d+ ms after the kill; it is still listed \(the listing is not what the restart waits for\)$/);
  });

  // The kill run's sampling of the killed shell and the line about Defender are Windows' own (the Windows tests of scripts/preflight-app.test.mjs): a Linux run reads and says neither, and the wait for the exit is the same.
  it('samples nothing and says nothing of Defender on Linux, and still waits for the exit and says how long it took', async () => {
    const { world, logLines, sampled, defenderAsked } = fakeLinuxWorld({ shellLingersMs: 6000 });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.ok(logLines.some((l) => l.startsWith('preflight:app: kill run: the killed aim (pid 110) exited')), 'the run got as far as the kill run\'s wait for the exit');
    assert.equal(sampled.length, 0);
    assert.equal(defenderAsked.count, 0);
    assert.deepEqual(logLines.filter((l) => l.includes('Defender') || l.includes('samples of the killed')), []);
  });

  it('is red, naming the exit that did not come, when the killed shell has not exited after the bound, says whether it is listed then, and gives no cause of Windows\'; the restart that waits is ended by the clean-up', async () => {
    const listed = fakeLinuxWorld({ shellStays: true });
    assert.equal(await runApp(listed.world), 1);
    const failedListed = listed.logLines.find((l) => l.includes('FAILED at'));
    assert.match(failedListed, /kill run: expected the killed aim \(pid 110\) to exit within 60 s after the kill, observed no exit, and it is still listed at that moment(\n|$)/);
    assert.ok(!failedListed.includes('Windows had not ended it'), failedListed);
    assert.equal(listed.calls.filter((c) => c === 'start main').length, 3, 'the restart was made at once and waits for the lock');
    assert.equal(listed.world.procs.length, 1, 'the clean-up ended what the run left');
    const gone = fakeLinuxWorld({ exitNeverSeen: true });
    assert.equal(await runApp(gone.world), 1);
    const failedGone = gone.logLines.find((l) => l.includes('FAILED at'));
    assert.match(failedGone, /kill run: expected the killed aim \(pid 110\) to exit within 60 s after the kill, observed no exit, and it is not listed at that moment(\n|$)/);
    assert.ok(!failedGone.includes('Windows had not ended it'), failedGone);
    assert.equal(gone.calls.filter((c) => c === 'start main').length, 3, 'the restart was made at once and waits for the lock');
  });

  // The relaunch demands of the app smoke (the second launch's lines, the restart at once after the kill, the relaunch during an orderly quit) are the same run on Linux: the shell's lines come from the same code, and
  // what the world must give them is the lock a killed or a stopping shell holds until its exit. Each of them is shown here on the Linux fake world; none has been seen on a real Linux desktop yet.
  describe('the relaunch demands on Linux', () => {
    const lockWait = (step, what) => new RegExp(`${step}: the lock wait:\\n {2}- its own output: expected ${what}`);
    const restart = (what) => lockWait('start right after the kill', what);
    const quitStep = 'relaunch during a quit';

    it('is red when the second launch was refused the lock and waited for an AIM that was ending instead of being acknowledged, and names the acknowledged line', async () => {
      const { world, logLines } = fakeLinuxWorld({ secondLines: [LOCK_REFUSED_LINE, launchWaitLine({ kind: 'waiting' })] });
      assert.equal(await runApp(world), 1);
      assert.match(logLines.find((l) => l.includes('FAILED at')), /second launch:\n {2}- its own output: expected the acknowledged line \(the running AIM told this launch it was told: ".*"\), observed none; the launch's smoke-mode lines were 3 printed: /);
    });

    it('is red when the second launch was not refused the lock at all, and names the refused line', async () => {
      const { world, logLines } = fakeLinuxWorld({ secondLines: [] });
      assert.equal(await runApp(world), 1);
      assert.match(logLines.find((l) => l.includes('FAILED at')), /second launch:\n {2}- its own output: expected the lock-refused line \(a live AIM holds the single-instance lock: /);
    });

    it('is red when the restart was refused the lock and did not say it waited, or said it waited and never said it took the lock', async () => {
      const silent = fakeLinuxWorld({ shellLingersMs: 2000, noWaitingLine: true });
      assert.equal(await runApp(silent.world), 1);
      assert.match(silent.logLines.find((l) => l.includes('FAILED at')), restart("the waiting line after the lock-refused line \\(no running AIM acknowledged this launch\\), observed none; the launch's last output lines: "));
      const untaken = fakeLinuxWorld({ shellLingersMs: 2000, noGainedLine: true });
      assert.equal(await runApp(untaken.world), 1);
      assert.match(untaken.logLines.find((l) => l.includes('FAILED at')), restart("the lock-taken line after the waiting line \\(the old AIM ended and this launch took the lock\\), observed none; the launch's last output lines: "));
    });

    it('is red when the restart was acknowledged by a running AIM (a killed shell writes no acknowledgement)', async () => {
      const { world, logLines } = fakeLinuxWorld({ shellLingersMs: 2000, restartSays: [launchWaitLine({ kind: 'acknowledged' })] });
      assert.equal(await runApp(world), 1);
      assert.match(logLines.find((l) => l.includes('FAILED at')), restart("no acknowledgement from a running AIM \\(the AIM that held the lock was killed or stopping and writes none\\), observed the line \"aim smoke: the single-instance lock was refused and the running AIM acknowledged"));
    });

    it('is red when the restart waits for a lock it never takes, and says which line was missing instead of only that the shell wrote no file; the clean-up ends the launch that waits', async () => {
      const { world, logLines } = fakeLinuxWorld({ shellLingersMs: 2000, restartNeverGains: true });
      assert.equal(await runApp(world), 1);
      assert.match(logLines.find((l) => l.includes('FAILED at')), new RegExp(`start right after the kill: expected the shell's file to reach the stage within ${LIMITS.afterKillStartMs / 1000} s, observed no file; its own output: expected the lock-taken line after the waiting line`));
      assert.equal(world.procs.length, 1, 'the clean-up ended the launch that waits');
    });

    it('quits the running app with an import running through `aim --quit`, launches at once, and finds the launch waiting for the lock, taking it, and loading signed in; the `--quit` launch is ended before the relaunch is started, by its handle', async () => {
      const { world, calls, logLines, endedWith } = fakeLinuxWorld();
      const startQuit = world.startQuit;
      let quitPid;
      world.startQuit = (run) => {
        const made = startQuit(run);
        quitPid = made.pid;
        return made;
      };
      const endProcess = world.endProcess;
      let quitEnded;
      world.endProcess = (pid, started) => {
        if (pid === quitPid) quitEnded = calls.filter((c) => c === 'start main').length;
        return endProcess(pid, started);
      };
      assert.equal(await runApp(world), 0, logLines.join('\n'));
      assert.equal(quitEnded, 3, 'the --quit launch was ended (it has done its asking) before the relaunch was started: its later asks would quit the relaunched app');
      assert.ok(endedWith.some(([pid]) => pid === quitPid), 'the --quit launch was ended by its pid');
      const at = (name) => calls.indexOf(name);
      assert.ok(at('start quit') > at('plug big') && at('start quit') < calls.lastIndexOf('start main'), 'the quit is made with the big file copying, and the relaunch follows it');
      assert.ok(calls.indexOf('unplug big') > calls.lastIndexOf('start main'), 'the big card is taken away once the relaunch has the lock');
      assert.equal(calls.filter((c) => c === 'plug').length, 2);
      assert.equal(calls.filter((c) => c === 'plug big').length, 1);
      const said = logLines.find((l) => l.startsWith(`preflight:app: ${quitStep}:`) && l.includes('loaded'));
      assert.match(said, /^preflight:app: relaunch during a quit: aim --quit asked the running AIM to stop while the job 8 of the big card was copying a file of 4096 MiB; the supervisor's log showed the stop began, and the launch made at once, \d+ ms later, was refused the single-instance lock, said it waited, took the lock \d+ ms after the refusal, and loaded http:\/\/127\.0\.0\.1:\d+\/ signed in; the job 8 ended failed \(interrupted\); the old AIM's stop took 8000 ms by the supervisor's own count \("start: stop: the worker exited with 0 \(8000 ms\)"\)$/);
      assert.ok(!logLines.join('\n').includes('AIM.exe'), 'no Windows program name in the Linux run');
    });

    it('says the visible windows of the relaunched app as information in Linux words, and stays green with a dialog in the list', async () => {
      const plain = fakeLinuxWorld();
      assert.equal(await runApp(plain.world), 0, plain.logLines.join('\n'));
      const line = plain.logLines.find((l) => l.includes("the relaunched app's visible windows"));
      assert.match(line, /^preflight:app: relaunch during a quit: the relaunched app's visible windows, as information \(the waiting box is a window of its own, a dialog of the desktop toolkit, and should be gone\): aim "Dashboard · AIM" \(pid \d+\)$/);
      assert.ok(!line.includes('#32770'), 'a Windows window class is not named in the Linux run');
      const box = fakeLinuxWorld({ windows: [{ pid: 100, className: 'aim', title: 'Dashboard · AIM' }, { pid: 100, className: 'Gtk', title: 'AIM' }] });
      assert.equal(await runApp(box.world), 0, box.logLines.join('\n'));
    });

    // The old app's web ends within milliseconds of the stop (the Linux gate of 1.19.14: "the web exited with 143 (49 ms)"); the fake web does the same from the quit until a start has the lock again.
    it("reads nothing of the old app's web between the quit and the relaunched app's load, and names the step, what it read and where when a read of the web fails", async () => {
      const green = fakeLinuxWorld();
      assert.equal(await runApp(green.world), 0, green.logLines.join('\n'));
      assert.deepEqual(green.world.refusedReads, []);
      for (const [readFails, step, what] of [['jobs', 'third start recovers the job', 'the job list'], ['visit', 'read-only run', 'the pages as a browser'], ['state', "the shell's file (the first start)", 'GET /api/state without the header']]) {
        const { world, logLines } = fakeLinuxWorld({ readFails });
        assert.equal(await runApp(world), 1);
        const failed = logLines.find((l) => l.startsWith('preflight:app: FAILED at'));
        assert.ok(failed.startsWith(`preflight:app: FAILED at ${step}: could not read ${what} from http://127.0.0.1:`), failed);
        assert.ok(failed.includes('fetch failed (ECONNREFUSED: connect ECONNREFUSED 127.0.0.1:8123)'), failed);
      }
    });

    it('takes the process listing and the log size before the card is plugged, so that the quit starts the moment the part is seen; takes the card and its copy away; ends the wait at once on a failed job and prints its message', async () => {
      const { world, logLines } = fakeLinuxWorld();
      const events = [];
      for (const [name, said] of [['list', 'list'], ['logSize', 'log size'], ['plugBigCard', 'plug big'], ['startQuit', 'quit'], ['jobs', 'jobs']]) {
        const original = world[name];
        world[name] = (...args) => {
          events.push(said);
          return original(...args);
        };
      }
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
      assert.deepEqual(events.slice(events.indexOf('part seen'), quit + 1), ['part seen', 'quit'], 'after the part is seen the quit follows at once: nothing is read between');
      assert.ok(events.slice(plugged, quit).every((e) => e !== 'list' && e !== 'log size'));
      assert.ok(events.slice(quit).includes('jobs'), 'the job list is read after the quit');
      assert.ok(events.slice(0, plugged).includes('list') && events.slice(0, plugged).includes('log size'));
      assert.deepEqual(world.removedPart, [path.posix.join(APP, 'import', '.BIG00001.JPG.0123456789ab.part')]);
      const failing = fakeLinuxWorld({ bigJobFails: 'Not enough free space in /import: 2 GB free, the job needs 4 GB' });
      assert.equal(await runApp(failing.world), 1);
      assert.match(failing.logLines.find((l) => l.includes('FAILED at')), new RegExp(`${quitStep}: expected a copy in flight \\(a \\.part file in the import folder\\), observed the job 8 of the big card ended failed before any copy began: "Not enough free space in /import: 2 GB free, the job needs 4 GB"`));
      assert.ok(!failing.calls.includes('start quit'));
    });

    it('is red when the relaunch found the lock free (the stop had ended before it asked), when the box never closes, or when a stopping app acknowledged the launch', async () => {
      const free = fakeLinuxWorld({ quitStopMs: 0 });
      assert.equal(await runApp(free.world), 1);
      assert.match(free.logLines.find((l) => l.includes('FAILED at')), lockWait(quitStep, "the lock-refused line \\(the old AIM still held the single-instance lock when this launch asked for it\\), observed none: the launch said nothing of the lock"));
      assert.match(free.logLines.find((l) => l.includes('FAILED at')), /before the launch asked; the old AIM's stop took 0 ms by the supervisor's own count \("start: stop: the worker exited with 0 \(0 ms\)"\)\)/);
      const never = fakeLinuxWorld({ restartNeverGains: true });
      assert.equal(await runApp(never.world), 1);
      assert.match(never.logLines.find((l) => l.includes('FAILED at')), new RegExp(`${quitStep}: expected the shell's file to reach the stage within ${LIMITS.afterQuitStartMs / 1000} s, observed no file; its own output: expected the lock-taken line after the waiting line`));
      const acked = fakeLinuxWorld({ restartSays: [launchWaitLine({ kind: 'acknowledged' })] });
      assert.equal(await runApp(acked.world), 1);
      assert.match(acked.logLines.find((l) => l.includes('FAILED at')), lockWait(quitStep, "no acknowledgement from a running AIM \\(the AIM that held the lock was killed or stopping and writes none\\), observed the line"));
    });

    it('is red when the supervisor log never shows that the stop began (the `aim --quit` launch is still ended), or no copy of the big file is in flight before the quit', async () => {
      const silent = fakeLinuxWorld({ noQuitStopLine: true });
      assert.equal(await runApp(silent.world), 1);
      const failed = silent.logLines.find((l) => l.includes('FAILED at'));
      assert.ok(failed.includes(`${quitStep}: expected the supervisor's log to show that the stop began (the line ${JSON.stringify('start: stop: the line "stop" on stdin')}) within ${LIMITS.quitMs / 1000} s of aim --quit, observed `), failed);
      assert.equal(silent.calls.filter((c) => c === 'start main').length, 3, 'nothing was launched');
      assert.ok(silent.endedWith.length > 0, 'the --quit launch and what the run left were ended');
      const idle = fakeLinuxWorld({ noCopy: true });
      assert.equal(await runApp(idle.world), 1);
      assert.match(idle.logLines.find((l) => l.includes('FAILED at')), new RegExp(`${quitStep}: expected a copy in flight \\(a \\.part file in the import folder\\) within ${LIMITS.copyBeginsMs / 1000} s of plugging the big card, observed none; the jobs: `));
      assert.ok(!idle.calls.includes('start quit'));
    });

    it('is red when the job the stop interrupted does not read failed (interrupted), when the app that was quit did not end with exit 0, or when it left processes behind', async () => {
      const running = fakeLinuxWorld({ relaunchJobStatus: 'running' });
      assert.equal(await runApp(running.world), 1);
      assert.match(running.logLines.find((l) => l.includes('FAILED at')), /the job 8 of the big card: expected it ended failed by the orderly stop that the relaunch met, observed running/);
      const code = fakeLinuxWorld({ quitExitCode: 1 });
      assert.equal(await runApp(code.world), 1);
      assert.match(code.logLines.find((l) => l.includes('FAILED at')), /relaunch during a quit: expected the AIM that was quit to exit 0, observed \{"code":1,"signal":null\}/);
      const left = fakeLinuxWorld({ quitLeaves: true });
      assert.equal(await runApp(left.world), 1);
      assert.match(left.logLines.find((l) => l.includes('FAILED at')), /relaunch during a quit: expected nothing of the quit app's \d+ processes to run 20 s after the relaunch took the lock, observed MainThread\(\d+\)/);
    });
  });

  it('is red when the worker of the first start says another version than the one the shell reported, or no start line at all', async () => {
    const dev = fakeLinuxWorld({ workerLine: 'aim vdev starting' });
    assert.equal(await runApp(dev.world), 1);
    assert.match(dev.logLines.find((l) => l.includes('FAILED at')), /the worker's version:\n {2}- the supervisor's log of the first start: expected the worker's start line to name the version the shell reported, 1\.19\.0, observed "aim vdev starting"/);
    const silent = fakeLinuxWorld({ workerLine: 'the worker is silent' });
    assert.equal(await runApp(silent.world), 1);
    assert.match(silent.logLines.find((l) => l.includes('FAILED at')), /the worker's version:\n {2}- the supervisor's log of the first start: expected the worker's start line "aim v1\.19\.0 starting", observed the log without one/);
  });

  it('reads the log of a killed shell by the Linux lines: the worker\'s exit under SIGTERM, not a request it took', async () => {
    const { world, logLines } = fakeLinuxWorld({ killLog: 'start: stop: stdin closed: the parent is gone\nstart: stop: the worker took the stop request (5 ms)\nstart: stopped, exit 0' });
    assert.equal(await runApp(world), 1);
    assert.match(logLines.join('\n'), /expected the worker ending with 0 under the stop/);
  });
});
