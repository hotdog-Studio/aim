// The app smoke on Linux (scripts/preflight-app.mjs, Task 232), run on a fake world: no Electron, no app, no container. The real run is `corepack pnpm preflight:app --app=<folder>` inside a container
// (docs/testing.md, "The app's smoke on Linux"). The Windows runs are in scripts/preflight-app.test.mjs and are unchanged.
import assert from 'node:assert/strict';
import console from 'node:console';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PREVIOUS_RUN_WAITING_LINE, previousRunStoppedLine } from '../apps/desktop/src/previous-run.ts';
import { SMOKE_FORMAT } from '../apps/desktop/src/smoke.ts';
import { portTakenText } from '../apps/desktop/src/texts.ts';
import { BRIDGE_KEYS, SANDBOX_OFF_SWITCHES, splitSmokeOutput } from './app-checks.mjs';
import { SYSTEM_PROGRAMS } from './app-linux.mjs';
import {
  APP_FOLDER, APP_REFUSED_LINE, SKIPPED_LINE, SMOKE_DIR, USER_FOLDER, appArgument, appEnv, argumentRefusal, layoutProblemsOf, main, runApp, runPaths,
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
function shellFile(run, over = {}) {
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
      permissions: { geolocation: 'denied', notifications: 'denied', camera: 'denied', microphone: 'denied', 'clipboard-read': 'denied' }, notificationPermission: 'denied', directoryPicker: 'function', tools: [...tools, ...system],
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

/** What Chromium's Linux file prints when the profile's lock is held (a start that meets it ends with exit 0). */
const REFUSED_LOCK_LINE = '[3184:1127/144041.394:ERROR:chrome/browser/process_singleton_posix.cc:334] Failed to create /home/u/.config/AIM/SingletonLock: File exists (17)';

/**
 * A Linux world in which the app is a few records: starting it adds the shell (`aim`), a zygote, the supervisor, the worker, the web (all of Node, named as Node names its thread, and the web as Next
 * names it) and a renderer; `--quit` removes them; a kill removes the shell, the zygote and the renderer at once and the supervisor's tree OLD_STOP_MS later. `fail` names the step that goes wrong.
 */
function fakeLinuxWorld(fail = {}) {
  const calls = [];
  /** What `endProcess` was given: the pid and the start time the smoke recorded for it. */
  const endedWith = [];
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
    const base = nextPid;
    nextPid += 10;
    procs.push(
      { pid: base, ppid: OWN, name: 'aim', started: String(base), state: 'S' },
      { pid: base + 1, ppid: base, name: 'aim', started: String(base), state: 'S' },
      { pid: base + 2, ppid: base, name: 'MainThread', started: String(base), state: 'S' },
      { pid: base + 3, ppid: base + 2, name: 'MainThread', started: String(base), state: 'S' },
      { pid: base + 4, ppid: base + 2, name: 'next-server (v1', started: String(base), state: 'S' },
      { pid: base + 5, ppid: base + 1, name: 'aim', started: String(base), state: 'S' },
    );
    live = { proc: { pid: base, result: undefined }, run, base };
    return live.proc;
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
      if (fail.noReport) return undefined;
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
        const says = [`aim smoke: AIM_DESKTOP_SMOKE is set: this run writes ${run.shellFile} and opens no link of the page in the system's browser`];
        // `printed`: the text a launch wrote, classified as the real launch does it (on Linux only Chromium's dbus/ lines are the engine's).
        if (fail.printed !== undefined) return { code: 0, ms: 12, ...splitSmokeOutput(`${says[0]}\n${fail.printed}`, 'linux'), timedOut: false };
        return { code: 0, ms: 12, output: fail.output ?? '', smokeLines: says, engineLines: fail.engineLines ?? ['[1:1/1:ERROR:dbus/bus.cc:406] Failed to connect to the bus'], timedOut: false };
      });
    },
    runSmoke: () => { calls.push('smoke'); return Promise.resolve(0); },
    makeLongClip: () => { calls.push('clip'); },
    plugLongCard: () => {
      calls.push('plug');
      procs.push({ pid: live.base + 6, ppid: live.base + 3, name: 'ffmpeg', started: String(live.base + 1000), state: 'S', line: 'ffmpeg -c:v libx264 LONG0001.MP4 out.mp4' });
    },
    removeLongCard: () => { calls.push('unplug'); },
    logSize: () => Promise.resolve(0),
    anonymousState: () => Promise.resolve(401),
    roamingEntries: () => { calls.push('roaming'); return ['something']; },
    fuses: () => Promise.resolve([{ 0: 48, 5: 49 }, { RunAsNode: 0, OnlyLoadAppFromAsar: 5 }, { runAsNode: false, onlyLoadAppFromAsar: true }]),
    readLog: () => Promise.resolve((fail.killLog !== undefined && calls.some((c) => c.startsWith('kill ')) && !calls.includes('unplug') ? fail.killLog : undefined) ?? ['Created the import folder ' + (runs.get('main')?.importDir ?? ''), fail.workerLine ?? 'aim v1.19.0 starting', 'start: stop: the line "stop" on stdin', 'start: stop: stdin closed: the parent is gone', 'start: stop: the worker exited with 0 (5 ms)', 'start: stopped, exit 0'].join('\n')),
    jobs: () => Promise.resolve([{ id: 7, volume_id: 'fake-long', status: 'failed', message: 'interrupted' }]),
    visit: (run, pages) => Promise.resolve(pages.map((p) => ({ path: p, status: 200, html: true }))),
    partFiles: () => Promise.resolve([]),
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
    endProcess: (pid, started) => { calls.push(`end ${pid}`); endedWith.push([pid, started]); remove([pid]); return Promise.resolve(); },
    showLog: (run) => { calls.push(`show ${run.name}`); },
    keepLogs: () => { calls.push('keep'); },
    cleanup: () => { calls.push('cleanup'); },
    procs,
  };
  // The start right after a kill waits for the old run and says so: the shell's own words.
  const originalStart = world.start;
  world.start = (run) => {
    settle();
    // A start made before the killed shell's exit is seen meets the profile's lock held: Chromium refuses it, and the app ends with exit 0 like a second launch.
    if (run.name === 'main' && exiting !== undefined) {
      mainOutput += `${REFUSED_LOCK_LINE}\n`;
      nextPid += 10;
      return { pid: nextPid, result: { code: 0, signal: null } };
    }
    if (run.name === 'main' && stopping !== undefined && fail.noWait !== true) mainOutput += `${PREVIOUS_RUN_WAITING_LINE}\n${previousRunStoppedLine(6400)}\n`;
    return originalStart(run);
  };
  return { world, calls, logLines, endedWith };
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
      'plug', 'kill 120', 'launch quit',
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
    // starts, in order: 1 the first start, 2 the kill run, 3 the start right after the kill, 4 the read-only run
    for (const [weak, step] of [[3, 'start right after the kill'], [4, 'read-only run']]) {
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

  it('waits for the killed shell\'s exit by its own name, says how long that took, and says what the restart waited for', async () => {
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
    assert.ok(logLines.indexOf(said[0]) < logLines.indexOf('preflight:app: start right after the kill: start'), 'the line comes before the restart');
    assert.ok(!log.includes('AIM.exe'), 'no Windows program name in the Linux run');
    assert.equal(calls.filter((c) => c === 'start main').length, 3);
    // The rest of the killed tree (the supervisor and its children) was still stopping when the app started: that wait is what the run proves, and it stays the new start's.
    assert.deepEqual(supervisorListed.filter(([name]) => name === 'main').map(([, listed]) => listed), [false, false, true]);
    assert.match(log, /the app started \d+ ms after the kill, waited 6400 ms for the previous run to finish stopping, and loaded /);
  });

  it('does not demand the wait for the previous run when the old tree had stopped before the restart began, and says so', async () => {
    const { world, logLines } = fakeLinuxWorld({ oldStopMs: 0, noWait: true });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    const said = logLines.filter((l) => l.includes('the previous run had stopped'));
    assert.equal(said.length, 1, said.join('\n'));
    assert.match(said[0], /^preflight:app: kill run: the previous run had stopped \d+ ms before the restart began: there was nothing to wait for$/);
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
    assert.deepEqual(listedAtRestart.filter(([name]) => name === 'main').map(([, listed]) => listed), [false, false, true], 'the restart did not wait for the listing');
    const said = logLines.filter((l) => l.startsWith('preflight:app: kill run: the killed aim'));
    assert.equal(said.length, 1, said.join('\n'));
    assert.match(said[0], /^preflight:app: kill run: the killed aim \(pid 110\) exited \d+ ms after the kill; it is still listed \(the listing is not what the restart waits for\)$/);
  });

  it('is red, before it starts again, when the killed shell has not exited after the bound, says whether it is listed then, and gives no cause of Windows\'', async () => {
    const listed = fakeLinuxWorld({ shellStays: true });
    assert.equal(await runApp(listed.world), 1);
    const failedListed = listed.logLines.find((l) => l.includes('FAILED at'));
    assert.match(failedListed, /kill run: expected the killed aim \(pid 110\) to exit within 60 s after the kill, observed no exit, and it is still listed at that moment(\n|$)/);
    assert.ok(!failedListed.includes('Windows had not ended it'), failedListed);
    assert.equal(listed.calls.filter((c) => c === 'start main').length, 2, 'the app was not started again');
    const gone = fakeLinuxWorld({ exitNeverSeen: true });
    assert.equal(await runApp(gone.world), 1);
    const failedGone = gone.logLines.find((l) => l.includes('FAILED at'));
    assert.match(failedGone, /kill run: expected the killed aim \(pid 110\) to exit within 60 s after the kill, observed no exit, and it is not listed at that moment(\n|$)/);
    assert.ok(!failedGone.includes('Windows had not ended it'), failedGone);
    assert.equal(gone.calls.filter((c) => c === 'start main').length, 2, 'the app was not started again');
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
