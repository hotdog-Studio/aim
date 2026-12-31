// The app smoke on Linux (scripts/preflight-app.mjs), run on a fake world: no AppImage, no Electron, no container. The real run is `node scripts/preflight-app.mjs --appimage=<file> --expect-sandbox=on|off`
// inside the build container (scripts/appimage-build.mjs starts it, once with the sandbox on and once with it off). The Windows runs are in scripts/preflight-app.test.mjs and are unchanged.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { describe, it } from 'node:test';
import { launchWaitLine } from '../apps/desktop/src/relaunch.ts';
import { LOCK_REFUSED_LINE, SMOKE_FORMAT } from '../apps/desktop/src/smoke.ts';
import { SANDBOX_OFF_LINE, portTakenText } from '../apps/desktop/src/texts.ts';
import { NO_TRAY_HOST_LINE, TRAY_HOST_ANSWERED_LINE } from '../apps/desktop/src/tray-host-linux.ts';
import { BRIDGE_KEYS, manifestProblems } from './app-checks.mjs';
import { FAKE_PROGRAMS, LINUX_DROPPED } from './app-linux.mjs';
import { LIMITS, NOT_BUILT_LINE, NO_APPIMAGE_LINE, SMOKE_DIR, USAGE_LINE, appEnv, appSupported, argumentsOf, cardsCommand, launchUnpacked, main, manifestOf, processIo, runApp, runEnvironments, runPaths } from './preflight-app.mjs';
import { readRuntimeVariables } from './app-inspect.mjs';
import { commandLineOf, listProcesses, programOf } from './preflight-native.mjs';

const HOME = '/tmp/José Müller';
const FOLDER = path.posix.join(SMOKE_DIR.replaceAll('\\', '/'), 'José Müller app');
const APPIMAGE = `${FOLDER}/AIM-1.20.0-linux-x86_64.AppImage`;
const FAKES = '/w/dist/desktop-smoke/fakes';
const OWN = 1;

const paths = (name = 'main', over = {}) => runPaths({ name, platform: 'linux', arch: 'x64', profile: HOME, appFile: APPIMAGE, fakesDir: FAKES, cardsDir: '/w/test/fixtures/cards', webPort: 8123, workerPort: 8124, version: '1.20.0', ...over });

/** The environment of the smoke's own process in the build container (and a few things that must never reach the app). */
const CONTAINER = {
  PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/home/builder', DISPLAY: ':99', LANG: 'C.UTF-8', TZ: 'Europe/Paris', XDG_RUNTIME_DIR: '/run/user/1000', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
  CHROME_DEVEL_SANDBOX: '/x/chrome-sandbox', ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--inspect', AIM_CONFIG_DIR: '/real/config', AIM_PASSWORD: 'real', APP_VERSION: '1.20.0', HOSTNAME: 'box', PORT: '3000', TMPDIR: '/var/tmp', http_proxy: 'http://proxy:3128',
};

describe('runPaths on Linux', () => {
  const run = paths();

  it('starts the AppImage copy, keeps every folder of the run inside the profile (the home), and does not know the app folder yet: the runtime extracts it', () => {
    assert.equal(run.exe, APPIMAGE);
    assert.equal(run.appDir, undefined);
    assert.equal(run.node, undefined);
    assert.equal(run.toolsDir, undefined);
    assert.equal(run.profile, HOME);
    assert.equal(run.temp, `${HOME}/tmp`);
    assert.equal(run.dataDir, `${HOME}/.local/share/AIM`);
    assert.equal(run.configDir, `${HOME}/.local/share/AIM/config`);
    assert.equal(run.settingsFile, `${HOME}/.local/share/AIM/desktop.json`);
    assert.equal(run.logFile, `${HOME}/.local/state/AIM/logs/aim.log`);
    assert.equal(run.fakesDir, FAKES);
    assert.equal(run.roaming, undefined);
  });

  it('knows no app folder even when it is given the folder of the AppImage\'s copy (the program runs from the runtime\'s extraction, never from the copy\'s folder)', () => {
    const given = paths('main', { appDir: `${SMOKE_DIR.replaceAll('\\', '/')}/José Müller app` });
    assert.equal(given.appDir, undefined);
    assert.equal(given.expect.appDir, undefined);
    assert.equal(given.expect.toolsDir, undefined);
    assert.equal(given.exe, APPIMAGE);
  });

  it('expects the profile as the root of every folder, and says the platform and the programs of the system the tools may come from', () => {
    assert.equal(run.expect.platform, 'linux');
    assert.equal(run.expect.root, HOME);
    assert.equal(run.expect.origin, 'http://127.0.0.1:8123');
    assert.deepEqual(run.expect.systemPrograms, ['lsblk', 'blkid', 'mount', 'umount', 'blockdev', 'udisksctl']);
  });
});

describe('appEnv on Linux', () => {
  const run = paths();
  const env = appEnv({ base: CONTAINER, run, platform: 'linux' });

  it('is exactly the base without what the app never inherits, with the run\'s own variables, the extraction switches and a PATH that starts with the fakes', () => {
    assert.deepEqual(env, {
      LANG: 'C.UTF-8', DISPLAY: ':99', TZ: 'UTC', http_proxy: 'http://proxy:3128',
      PATH: `${FAKES}:/usr/local/bin:/usr/bin:/bin`,
      HOME,
      TMPDIR: `${HOME}/tmp`,
      APPIMAGE_EXTRACT_AND_RUN: '1',
      NO_CLEANUP: '1',
      NEXT_TELEMETRY_DISABLED: '1',
      AIM_DESKTOP_SMOKE: run.shellFile,
      AIM_FAKE_DEVICES: run.fakeDir,
      AIM_TEST_CARDS: run.cardsDir,
      AIM_TEST_HOOKS: '1',
      AIM_USERNAME: run.user,
      AIM_PASSWORD: run.password,
      AIM_IMPORT_ROOT: run.importDir,
    });
  });

  it('drops every XDG, DBUS and CHROME variable and gives one PATH only', () => {
    assert.ok(Object.keys(env).every((name) => !LINUX_DROPPED.test(name)));
    assert.equal(Object.keys(env).filter((name) => name.toUpperCase() === 'PATH').length, 1);
    assert.equal(env.HOME, HOME);
  });

  it('does not change the environment it is given', () => {
    assert.equal(CONTAINER.HOME, '/home/builder');
    assert.equal(CONTAINER.XDG_RUNTIME_DIR, '/run/user/1000');
  });
});

describe('the environments of the programs of a run on Linux', () => {
  it('tells only the run\'s app the run\'s shell file: each launch of a run gets one of its own in the run\'s work folder, never one another launch has, and nothing else differs', () => {
    const envs = runEnvironments({ base: CONTAINER, platform: 'linux' });
    const run = paths();
    const relaunch = { ...run, shellFile: run.relaunchShellFile };
    const other = paths('impostor', { profile: '/tmp/aim-smoke-x/José Müller', webPort: 8125 });
    const app = envs.app(run);
    assert.deepEqual(app, appEnv({ base: CONTAINER, run, platform: 'linux' }));
    assert.equal(app.AIM_DESKTOP_SMOKE, run.shellFile);
    const launches = [envs.launch(run), envs.launch(run), envs.launch(relaunch), envs.launch(other)];
    for (const launch of launches) {
      assert.equal(launch.env.AIM_DESKTOP_SMOKE, launch.reportFile);
      assert.ok(![run.shellFile, run.relaunchShellFile, other.shellFile].includes(launch.reportFile), launch.reportFile);
    }
    assert.equal(path.posix.dirname(launches[0].reportFile), run.workDir);
    assert.equal(new Set(launches.map((l) => l.reportFile)).size, launches.length);
    assert.deepEqual({ ...launches[0].env, AIM_DESKTOP_SMOKE: undefined }, { ...app, AIM_DESKTOP_SMOKE: undefined });
  });
});

describe('the command line', () => {
  it('runs on Windows and Linux, and says so for any other system', () => {
    assert.equal(appSupported('win32'), true);
    assert.equal(appSupported('linux'), true);
    assert.equal(appSupported('darwin'), false);
    assert.equal(NOT_BUILT_LINE('darwin'), 'preflight:app: the desktop app is built for Windows and Linux only: nothing to do on darwin');
  });

  it('reads --appimage, --expect-sandbox and --first-start-only on Linux, the file resolved against the working folder', () => {
    assert.deepEqual(argumentsOf(['--appimage=dist/desktop/a.AppImage', '--expect-sandbox=on'], 'linux', '/w'), { appImage: path.posix.resolve('/w', 'dist/desktop/a.AppImage'), expectSandbox: 'on', firstStartOnly: false, keepLogs: false });
    assert.deepEqual(argumentsOf(['--appimage=/x/a.AppImage', '--expect-sandbox=off', '--first-start-only', '--keep-logs'], 'linux', '/w'), { appImage: '/x/a.AppImage', expectSandbox: 'off', firstStartOnly: true, keepLogs: true });
  });

  it('says in one line, with exit 0, that the Linux smoke runs on a built AppImage when none is given', () => {
    assert.deepEqual(argumentsOf([], 'linux', '/w'), { refusal: { line: NO_APPIMAGE_LINE, code: 0 } });
    assert.match(NO_APPIMAGE_LINE, /^preflight:app: on Linux the smoke runs on a built AppImage .*node scripts\/appimage-build\.mjs/);
    assert.ok(!NO_APPIMAGE_LINE.includes('\n'));
  });

  it('refuses, with the usage line and exit 2, an AppImage with no --expect-sandbox, a value that is not on or off, an empty file name and an unknown argument', () => {
    for (const argv of [['--appimage=/x/a.AppImage'], ['--appimage=/x/a.AppImage', '--expect-sandbox=maybe'], ['--appimage=', '--expect-sandbox=on'], ['--appimage=/x/a', '--expect-sandbox=on', '--nothing']]) {
      assert.deepEqual(argumentsOf(argv, 'linux', '/w'), { refusal: { line: USAGE_LINE, code: 2 } }, argv.join(' '));
    }
    assert.match(USAGE_LINE, /^preflight:app: usage: /);
  });

  it('refuses on Windows the three that are Linux\'s, with the usage line and exit 2, and reads what it always read', () => {
    for (const argv of [['--appimage=/x/a.AppImage'], ['--expect-sandbox=on'], ['--first-start-only']]) {
      assert.deepEqual(argumentsOf(argv, 'win32', 'C:\\w'), { refusal: { line: USAGE_LINE, code: 2 } }, argv.join(' '));
    }
    assert.deepEqual(argumentsOf(['--fetch', '--keep-logs'], 'win32', 'C:\\w'), { fetch: true, keepLogs: true });
  });

  it('main prints the line and passes on Linux without an AppImage, and the usage line with 2 on Windows with one, and builds and starts nothing', async () => {
    const said = async (argv, platform) => {
      const lines = [];
      const log = console.log;
      console.log = (line) => lines.push(line);
      try {
        return { code: await main(argv, platform), lines };
      } finally {
        console.log = log;
      }
    };
    assert.deepEqual(await said([], 'linux'), { code: 0, lines: [NO_APPIMAGE_LINE] });
    assert.deepEqual(await said(['--appimage=/x/a.AppImage'], 'win32'), { code: 2, lines: [USAGE_LINE] });
    assert.deepEqual(await said(['--appimage=/x/a.AppImage', '--expect-sandbox=nope'], 'linux'), { code: 2, lines: [USAGE_LINE] });
  });
});

// ── runApp on a fake Linux world ───────────────────────────────────────────────────────────────────────────────────────────────────

const USERNS = { main: 'user:[1]', renderer: 'user:[2]' };

/** The shell's file of a right start of `run` on Linux. `over` replaces members of the file; `pageOver` members of its `page`. */
function shellFile(run, mode, { pageOver = {}, ...over } = {}) {
  const data = `${run.profile}/.local/share/AIM/window`;
  const tools = ['ffmpeg', 'ffprobe', 'rclone'].map((name) => ({ name, found: true, path: path.posix.join(run.toolsDir, name, 'bin', name), bundled: true, unavailable: false }));
  const sandboxOff = mode.expectSandbox === 'off';
  return {
    format: SMOKE_FORMAT, pid: 100, startedAt: 'x', stage: 'checked',
    app: {
      version: '1.20.0', electron: '45', chrome: '1', node: '24', platform: 'linux', arch: 'x64', packaged: true, execPath: `${run.appDir}/aim`, resourcesPath: `${run.appDir}/resources`, appPath: 'x',
      paths: { userData: data, sessionData: data, logs: `${data}/logs`, crashDumps: `${data}/Crashpad`, temp: run.temp, appData: `${run.profile}/.config`, home: run.profile, pictures: `${run.profile}/Pictures` },
    },
    loads: ['file:///x/starting.html', `${run.origin}/`, `${run.origin}/settings`],
    shellPages: [{ url: 'file:///x/starting.html', bridge: 'undefined', shown: 'Starting AIM…' }],
    page: {
      url: `${run.origin}/`, title: 'AIM', stateStatus: 200, serviceOk: true, hasRequire: false, hasProcess: false,
      bridge: { keys: [...BRIDGE_KEYS], version: '1.20.0', platform: 'linux', importFolderNote: null, sandboxOff }, settings: { revision: 1 }, frameBridge: 'undefined',
      settingsPush: { before: true, heard: [{ openOnCard: false, revision: 2 }, { openOnCard: true, revision: 3 }], late: 0, restored: true },
      settingsRefused: "Error invoking remote method 'aim:settings:set': Error: AIM refused this call",
      permissions: { geolocation: 'denied', notifications: 'denied', camera: 'denied', microphone: 'denied', 'clipboard-read': 'denied' }, notificationPermission: 'denied', tools, ...pageOver,
    },
    sandboxOff,
    tray: 'no tray host',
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
    savedSettingsFile: { name: 'aim-settings-2026-12-29.json', bytes: 812 },
    inputs: { delivered: ['f5', 'ctrl+r', 'ctrl+shift+i'], devToolsOpened: false, loadsBefore: 2, loadsAfter: 2, loadStartsBefore: 1, loadStartsAfter: 1 },
    contextMenu: { at: [470, 470], popups: [['Back', 'Forward', 'Reload']] },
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
 * A Linux world in which the app is a few records: starting it adds the AppImage runtime (its program is the file), the shell `aim` (a child of the runtime, from the folder the runtime extracted), a renderer, and the
 * supervisor, worker and web of the app's own Node; `--quit` removes them; a kill of the shell removes it and its renderer at once, and the runtime with it, and the supervisor's tree OLD_STOP_MS later.
 * `mode` is what the run is told (`expectSandbox`, `firstStartOnly`); `fail` names what goes wrong.
 */
function fakeLinuxWorld(mode = { expectSandbox: 'on', firstStartOnly: false }, fail = {}) {
  const calls = [];
  const logLines = [];
  const procs = [{ pid: OWN, ppid: 0, name: 'node', started: '0', state: 'S', exe: '/usr/bin/node' }];
  const runs = new Map();
  let clock = 0;
  let nextPid = 100;
  let live;
  let standin = 0;
  let standins = 0;
  let quitProc;
  let launchCount = 0;
  /** Every launch made, in order: `{ what, program, variables, reportFile }` (`variables` only on the launch of the unpacked app). */
  const launches = [];
  /** How many launches made while AIM stops were cut at their bound (`relaunchHangs`), and the shell files that exist. */
  let hung = 0;
  const shellFiles = new Set();
  let stopping;
  let bigJob = 'none';
  let webUp = true;
  const OLD_STOP_MS = 8000;
  /** What each run's start printed so far (the file keeps every start of the run): the shell's lines, and for a leftover run the line that says it ended the stand-in. */
  const outputs = new Map();
  let standinNode = '';
  const printed = (run) => {
    const ended = run.name.startsWith('leftover') ? `\naim: ended a leftover AIM that held port ${run.webPort}: process ${standin} (${standinNode})` : '';
    outputs.set(run.name, `${outputs.get(run.name) ?? ''}${shellOutput()}${ended}\n`);
  };
  /** The runtime extracts into one folder for the file, and every start of that file reuses it: `<the run's temp folder>/appimage_extracted_<hex>`, the hex told by the run. */
  const starts = new Map();
  const extracted = (run) => fail.extractedAt ?? `${run.profile}/tmp/appimage_extracted_${Buffer.from(run.name).toString('hex')}`;
  const remove = (pids) => { for (const pid of pids) { const at = procs.findIndex((p) => p.pid === pid); if (at !== -1) procs.splice(at, 1); } };
  /**
   * What of the tree killed in the quit right after a kill stays listed after the quit answered, and until when: `fail.orphan` keeps the killed shell's renderer (a Chromium child: the shell's own
   * program) `lingerMs` after the old server's stop; `fail.supervisorLingers` keeps the old supervisor (it ends after the worker) `lingerMs` after it, and `fail.workerHoldsLock` keeps the old worker, which
   * still holds the config folder's lock, a minute; `fail.workerLingers` keeps the old worker `lingerMs` after the stop, with the lock already released; `fail.serverLingers` keeps the old server's ffmpeg a minute after it.
   */
  let lingering = [];
  /** The config folder's lock file follows its holder, as the real one does: it names the worker only while that process runs, and `lockReleased` is the worker that has released it a moment before it ends. */
  let lockReleased = false;
  const settle = () => {
    if (stopping !== undefined && clock >= stopping.at) {
      remove(stopping.pids);
      if (stopping.ends !== undefined) stopping.ends.result = { code: 0, signal: null };
      stopping = undefined;
    }
    for (const stay of lingering.filter((one) => clock >= one.at)) remove(stay.pids);
    lingering = lingering.filter((one) => clock < one.at);
  };
  const reachWeb = () => (webUp ? Promise.resolve() : Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8123'), { code: 'ECONNREFUSED' }) })));
  const launched = (run, proc) => {
    webUp = true;
    const base = proc.pid;
    const appDir = extracted(run);
    const node = `${appDir}/resources/aim/node/bin/node`;
    const record = (offset, ppid, name, exe, extra = {}) => ({ pid: base + offset, ppid, name, started: String(base), state: 'S', exe, ...extra });
    procs.push(
      record(0, OWN, 'AIM-1.20.0-linu', run.exe),
      record(1, base, 'aim', `${appDir}/aim`),
      record(2, base + 1, 'aim', `${appDir}/aim`, { line: `${appDir}/aim --type=renderer` }),
      record(3, base + 1, 'MainThread', node),
      record(4, base + 3, 'MainThread', node),
      record(5, base + 3, 'next-server (v1', node),
    );
    live = { proc, run, base, appDir };
    lockReleased = false;
  };
  const start = (run) => {
    settle();
    starts.set(run.name, (starts.get(run.name) ?? 0) + 1);
    const proc = { pid: nextPid, result: undefined };
    nextPid += 10;
    launched(run, proc);
    printed(run);
    return proc;
  };
  const inspection = () => ({
    secretFound: true,
    windows: [{ pid: live.base + 1, className: 'aim', title: 'Dashboard · AIM' }],
    processes: procs.filter((p) => p.pid >= 100).map((p) => {
      const holds = p.pid === live.base + 3 || p.pid === live.base + 5;
      const renderer = p.pid === live.base + 2;
      const sandboxed = renderer ? { userNamespace: USERNS.renderer, nspid: [p.pid, 17, 1], seccompFilters: 3 } : { userNamespace: USERNS.main, nspid: [p.pid], seccompFilters: 2 };
      const off = mode.expectSandbox === 'off' && p.pid === live.base + 1 ? ' --no-sandbox' : '';
      return {
        pid: p.pid, name: p.name, path: p.exe, commandLine: (p.line ?? p.exe) + off, readable: true, error: undefined, holdsSecretVariable: holds, secretInVariables: holds ? ['AIM_DESKTOP_SECRET'] : [],
        secretInCommandLine: false, sandboxVariables: [], appImage: p.pid === live.base + 1 ? (fail.appImage ?? live.run.exe) : undefined, ppid: p.ppid, state: 'S', seccomp: 2, ...sandboxed,
      };
    }),
  });
  const failedReport = (run) => {
    const reason = portTakenText(run.webPort, [{ pid: OWN, name: 'node' }]);
    const failed = `file:///x/failed.html?reason=${encodeURIComponent(reason)}`;
    return shellFile(run, mode, { stage: 'starting', loads: ['file:///x/starting.html', failed], shellPages: [{ url: 'file:///x/starting.html', bridge: 'undefined', shown: 'Starting AIM…' }, { url: failed, bridge: 'undefined', shown: reason }], page: undefined });
  };
  /** What the shell printed: the smoke line, the tray line (and the sandbox line when the sandbox is off) of each start. */
  const shellOutput = () => [`aim smoke: AIM_DESKTOP_SMOKE is set: this run writes x and opens no link of the page in the system's browser`, fail.trayLine ?? NO_TRAY_HOST_LINE, ...(mode.expectSandbox === 'off' ? [SANDBOX_OFF_LINE] : [])].join('\n');
  /**
   * Every launch of the run (`how`: the program started, and for the one made while AIM stops the runtime's variables it was given), recorded in `launches`. `what` is the kind: a launch with no argument is a second one.
   */
  const launchBy = (run, args, limit, extraEnv, how) => {
    const what = args.length === 0 ? 'second' : args[0].slice(2);
    calls.push(extraEnv === undefined ? `launch ${what}` : `launch ${what} hostile`);
    const hadApp = procs.some((p) => p.pid >= 100);
    const waited = what === 'quit' && stopping !== undefined;
    if (what === 'quit' && hadApp && stopping === undefined) {
      remove(procs.filter((p) => p.pid >= 100).map((p) => p.pid));
      live.proc.result = { code: 0, signal: null };
    }
    return Promise.resolve().then(() => {
      if (waited && stopping !== undefined) {
        clock = Math.max(clock, stopping.at);
        settle();
        if (live.proc.result === undefined) live.proc.result = { code: 0, signal: null };
      }
      const lockLines = what === 'second' ? [LOCK_REFUSED_LINE, launchWaitLine({ kind: 'acknowledged' })] : [];
      // As the real world does, each launch is told a shell file of its own, never the run's (which only the run's app writes).
      launchCount += 1;
      const reportFile = path.posix.join(run.workDir, `shell-launch-${launchCount}.json`);
      launches.push({ what, program: how.program, variables: how.variables, reportFile });
      const says = [`aim smoke: AIM_DESKTOP_SMOKE is set: this run writes ${fail.launchToldAppFile ? run.shellFile : reportFile} and opens no link of the page in the system's browser`, ...lockLines];
      // The relaunch made while AIM stops, cut at its bound with nothing printed (`fail.relaunchHangs` is what the world read of its tree then).
      // `times` limits how many of them hang (the next one is a launch like any other), `wroteFile` says the shell file of each of them is there.
      if (what === 'second' && stopping !== undefined && fail.relaunchHangs !== undefined && hung < (fail.relaunchHangs.times ?? Infinity)) {
        hung += 1;
        if (fail.relaunchHangs.wroteFile === true) shellFiles.add(reportFile);
        const tree = fail.relaunchHangs.tree === undefined ? {} : { tree: fail.relaunchHangs.tree };
        return { code: null, ms: LIMITS.secondLaunchMs, output: '', smokeLines: [], engineLines: [], timedOut: true, reportFile, ...tree };
      }
      return { code: 0, ms: 12, output: '', smokeLines: says, engineLines: [], timedOut: false, reportFile };
    });
  };
  const lockNow = () => (lockReleased || !procs.some((p) => p.pid === live.base + 4) ? undefined : live.base + 4);
  const world = {
    platform: 'linux',
    arch: 'x64',
    mode,
    ownPid: OWN,
    ownName: 'node',
    log: (line) => logLines.push(line),
    now: () => { settle(); return clock; },
    sleep: (ms) => { clock += ms; return Promise.resolve(); },
    interrupted: () => false,
    pathProblems: () => fail.path ?? [],
    makeCards: () => { calls.push('cards'); return Promise.resolve(fail.cards ?? { code: 0, text: 'Built: basic, second-camera\n' }); },
    prepare: () => { calls.push('prepare'); },
    setup: (name) => { const run = paths(name, { webPort: 8123 + runs.size * 2, workerPort: 8124 + runs.size * 2 }); runs.set(name, run); return run; },
    start: (run) => {
      calls.push(`start ${run.name}`);
      if (run.name === 'leftover-start') remove([standin]);
      return start(run);
    },
    report: (run) => {
      if (run.name === 'impostor') return failedReport(run);
      // The killed shell's file names its Chromium children by type (`app.getAppMetrics()`): the one that lingers is its Network Service.
      const types = fail.orphan === undefined ? {} : { processes: [{ pid: 140, type: 'Browser' }, { pid: 142, type: 'Utility', name: 'Network Service' }, { pid: 145, type: 'Tab' }] };
      return shellFile({ ...run, appDir: extracted(run), toolsDir: `${extracted(run)}/resources/aim/tools/linux-x64` }, mode, { secondInstances: calls.filter((c) => c === 'launch second').length, ...types, ...fail.report });
    },
    removeReport: () => {},
    list: () => { settle(); return Promise.resolve(procs.map((p) => ({ ...p }))); },
    lockPid: () => Promise.resolve(lockNow()),
    // What the quit's answer finds in the lock file: the holder the file names unless the case says otherwise (`fail.lockAtAnswer`: no file `{}`, a holder `{ pid }`, or a file that cannot be read `{ problem }`).
    lockHolder: () => Promise.resolve(fail.lockAtAnswer ?? (lockNow() === undefined ? {} : { pid: lockNow() })),
    pidAlive: (pid) => procs.some((p) => p.pid === pid),
    inspect: () => { calls.push('inspect'); return Promise.resolve({ ...inspection(), ...fail.inspection }); },
    commandLine: (pid) => Promise.resolve(inspection().processes.find((p) => p.pid === pid)?.commandLine ?? procs.find((p) => p.pid === pid)?.line ?? ''),
    kill: (pid) => {
      calls.push(`kill ${pid}`);
      const family = procs.filter((p) => p.pid >= pid - 1 && p.pid < pid + 9).map((p) => p.pid);
      const shell = [pid - 1, pid, pid + 1];
      // The second kill is the quit right after a kill's.
      const second = calls.filter((c) => c.startsWith('kill ')).length === 2;
      const stays = [
        { pids: [pid + 1], lingerMs: fail.orphan?.lingerMs, wanted: fail.orphan !== undefined },
        { pids: [pid + 2], lingerMs: fail.supervisorLingers?.lingerMs, wanted: fail.supervisorLingers !== undefined },
        { pids: [pid + 3], lingerMs: fail.workerLingers?.lingerMs, wanted: fail.workerHoldsLock === true || fail.workerLingers !== undefined },
        { pids: [pid + 5], lingerMs: undefined, wanted: fail.serverLingers === true },
      ].filter((one) => second && one.wanted);
      const staying = stays.flatMap((one) => one.pids);
      remove(shell.filter((p) => !staying.includes(p)));
      stopping = { pids: family.filter((p) => !shell.includes(p) && !staying.includes(p)), at: clock + (fail.oldStopMs ?? OLD_STOP_MS) };
      if (second) lockReleased = fail.workerLingers !== undefined;
      lingering = stays.map((one) => ({ pids: one.pids, at: stopping.at + (one.lingerMs ?? 60_000) }));
      if (fail.runtimeStays !== true) live.proc.result = { code: 137, signal: null };
      return Promise.resolve();
    },
    startQuit: () => {
      calls.push('start quit');
      webUp = false;
      if (bigJob !== 'none') bigJob = 'stopped';
      stopping = { pids: procs.filter((p) => p.pid >= live.base && p.pid < live.base + 10).map((p) => p.pid), at: clock + OLD_STOP_MS, ends: live.proc };
      live.proc.result = undefined;
      quitProc = { pid: nextPid, result: undefined };
      nextPid += 10;
      return quitProc;
    },
    exists: (file) => shellFiles.has(file),
    launch: (run, args, limit, extraEnv) => launchBy(run, args, limit, extraEnv, { program: run.exe }),
    // The launch made while AIM stops runs the app the runtime unpacked (`unpacked`: `{ program, variables }`); it is a second launch like the other, with another program and the runtime's variables.
    launchUnpacked: (run, unpacked, limit) => launchBy(run, [], limit, undefined, unpacked),
    // The runtime's four variables, as the running shell has them (`fail.environment`: a function over them, or the error the read ends with).
    runtimeVariables: (pid) => {
      calls.push(`variables ${pid}`);
      const own = { APPIMAGE: live.run.exe, APPDIR: live.appDir, ARGV0: 'AIM.AppImage', OWD: '/w' };
      if (fail.environment instanceof Error) return Promise.reject(fail.environment);
      return Promise.resolve(fail.environment === undefined ? own : fail.environment(own));
    },
    runSmoke: () => { calls.push('smoke'); return Promise.resolve(0); },
    makeLongClip: () => { calls.push('clip'); },
    plugLongCard: () => {
      calls.push('plug');
      procs.push({ pid: live.base + 6, ppid: live.base + 4, name: 'ffmpeg', started: String(live.base + 1000), state: 'S', exe: `${live.appDir}/resources/aim/tools/linux-x64/ffmpeg/bin/ffmpeg`, line: 'ffmpeg -c:v libx264 LONG0001.MP4 out.mp4' });
    },
    removeLongCard: () => { calls.push('unplug'); },
    plugBigCard: () => { calls.push('plug big'); bigJob = 'copying'; },
    removeBigCard: () => { calls.push('unplug big'); },
    logSize: () => Promise.resolve(0),
    anonymousState: () => reachWeb().then(() => 401),
    readLog: () => Promise.resolve(['Created the import folder ' + (runs.get('main')?.importDir ?? ''), 'aim v1.20.0 starting', 'start: stop: the line "stop" on stdin', 'start: stop: stdin closed: the parent is gone', `start: stop: the worker exited with 0 (${OLD_STOP_MS} ms)`, 'start: stopped, exit 0'].join('\n')),
    jobs: async () => {
      await reachWeb();
      const killed = [{ id: 7, volume_id: 'fake-long', status: 'failed', message: 'interrupted' }];
      const stopped = calls.includes('plug big') ? [{ id: 8, volume_id: 'fake-big', status: bigJob === 'stopped' ? 'failed' : 'running', message: bigJob === 'stopped' ? 'interrupted' : null }] : [];
      return [...stopped, ...killed];
    },
    visit: () => Promise.reject(new Error('the Linux smoke has no read-only run')),
    partFiles: () => Promise.resolve(bigJob === 'copying' ? ['/tmp/import/.BIG00001.JPG.0123456789ab.part'] : []),
    placeImpostor: () => Promise.resolve(true),
    impostorRequests: () => [{ method: 'GET', url: '/api/health', header: false }],
    impostorListening: () => true,
    startStandin: (run, main) => {
      calls.push(`start standin from ${main.name}`);
      standin = 777 + standins++;
      standinNode = main.node;
      procs.push({ pid: standin, ppid: 0, name: 'node', started: String(standin), state: 'S', exe: main.node });
      return Promise.resolve({ pid: standin, path: main.node });
    },
    holdStandin: () => { calls.push('hold standin'); return Promise.resolve(true); },
    placeStandin: () => { calls.push('place standin'); remove([standin]); return Promise.resolve(true); },
    readSettings: (run) => Promise.resolve(JSON.stringify({ webPort: run.webPort, workerPort: run.workerPort })),
    appOutput: (run) => Promise.resolve(outputs.get(run.name) ?? ''),
    stopStandin: () => { calls.push('stop standin'); remove([standin]); },
    stopImpostor: () => { calls.push('stop impostor'); },
    manifest: () => Promise.resolve(new Map(fail.manifestChanged === true && calls.includes('start impostor') ? [['x', '1:2']] : [['x', '1:1']])),
    markers: () => Promise.resolve(fail.markers ?? []),
    leftovers: () => Promise.resolve([...procs.filter((p) => p.pid >= 100).map((p) => ({ pid: p.pid, name: p.name, path: p.exe, started: p.started })), ...(calls.some((c) => c.startsWith('start ')) ? (fail.stray ?? []) : [])]),
    endProcess: (pid) => { calls.push(`end ${pid}`); remove([pid]); if (pid === quitProc?.pid) quitProc.result = { code: null, signal: 'SIGKILL' }; return Promise.resolve(); },
    showLog: (run) => { calls.push(`show ${run.name}`); },
    keepLogs: () => { calls.push('keep'); },
    cleanup: () => { calls.push('cleanup'); },
    procs,
  };
  return { world, calls, logLines, launches };
}

const failed = (logLines) => logLines.find((l) => l.startsWith('preflight:app: FAILED at'));

describe('runApp on Linux: the whole smoke with the sandbox on', () => {
  it('passes when every step is right: builds nothing, makes no read-only run, proves the sandbox from outside and the tray from its line, and ends the stand-ins from the main run\'s own Node', async () => {
    const { world, calls, logLines } = fakeLinuxWorld();
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.ok(!calls.includes('build'));
    assert.ok(!calls.some((c) => c === 'read-only' || c === 'writable' || c.startsWith('start read-only')), 'no read-only run on Linux');
    assert.deepEqual(calls.filter((c) => !c.startsWith('end ') && c !== 'inspect').map((c) => (c.startsWith('variables ') ? 'variables' : c)), [
      'cards', 'prepare',
      'launch quit', 'launch quit hostile', 'start main', 'smoke', 'launch second', 'launch quit',
      'clip', 'start main', 'plug', 'kill 111', 'start main', 'unplug',
      'variables', 'plug big', 'start quit', 'launch second', 'unplug big', 'start main', 'plug', 'kill 141', 'launch quit',
      'start impostor', 'launch quit',
      'start standin from main', 'hold standin', 'start leftover-start', 'launch quit',
      'start standin from main', 'start leftover', 'place standin', 'launch quit',
      'stop impostor', 'stop standin', 'cleanup',
    ]);
    const log = logLines.join('\n');
    assert.match(log, /Chromium's sandbox is on, proved from outside: 1 renderer\(s\) \(pid 102\): user namespace user:\[2\] against the main program's user:\[1\]/);
    assert.match(log, /the sandbox of this run is on, as its profile makes it: the bridge says sandboxOff false, the shell's command line has no --no-sandbox, and the shell wrote no sandbox-off line/);
    assert.match(log, /the tray: no tray host answered, and the shell.s own line says the same/);
    const said = log.split('\n').find((line) => /^.{0,40}\d+ processes, all programs of /.test(line)) ?? log;
    assert.ok(said.includes('(and the AppImage runtime, which is the file ') && said.includes('); the supervisor, the worker and the web run its own Node; the secret is in the environment of the supervisor'), said);
    assert.match(log, /none of the four fake programs \(gphoto2, ffmpeg, perl, exiftool\) was started/);
    assert.match(log, /the extracted app folder of the first start is the same at the end of the run as at the first start \(1 files\)/);
    assert.match(logLines.at(-1), /^preflight:app PASSED in [\d.]+ min$/);
  });

  it('starts the stand-ins of both leftover runs from the main run\'s extracted Node and not from their own', async () => {
    const { world, calls } = fakeLinuxWorld();
    await runApp(world);
    assert.deepEqual(calls.filter((c) => c.startsWith('start standin')), ['start standin from main', 'start standin from main']);
  });

  it('reads where the app is from the shell, once it runs, and judges the shell\'s own folders against it', async () => {
    const { world, logLines } = fakeLinuxWorld(undefined, { report: { app: { version: '1.20.0', packaged: true, execPath: '/elsewhere/aim', resourcesPath: '/elsewhere/resources', paths: {} } } });
    assert.equal(await runApp(world), 1);
    assert.match(failed(logLines), /first start: the folders Electron reports:\n {2}- the program that runs: expected .*\/appimage_extracted_6d61696e\/aim, observed \/elsewhere\/aim/);
  });

  it('is red when the shell runs from a folder that is not one the runtime made in the run\'s own temp folder (the folder of the AppImage\'s copy, for one)', async () => {
    const { world, logLines } = fakeLinuxWorld(undefined, { extractedAt: '/w/dist/desktop-smoke/José Müller app' });
    assert.equal(await runApp(world), 1);
    assert.match(failed(logLines), /^preflight:app: FAILED at first start: the app's folder:\n {2}- the folder the app runs from: expected a folder named appimage_extracted_<hex> directly inside the run's own temp folder \/tmp\/José Müller\/tmp, observed .*José Müller app/);
  });

  it('is red when the launch made while AIM stops never ends, and says in the failure where its process tree was stuck when the bound ended', async () => {
    const tree = ['its shell file shell-launch-6.json is not there', 'pid 700, parent 30, sleeping (S), waiting in do_wait, alive 20.0 s: AIM.AppImage --appimage-extract-and-run', 'pid 701, parent 700, in an uninterruptible wait (D), waiting in rwsem_down_write_slowpath, alive 19.9 s: unsquashfs -d /tmp/x'];
    const { world, logLines } = fakeLinuxWorld(undefined, { relaunchHangs: { tree } });
    assert.equal(await runApp(world), 1);
    const text = failed(logLines);
    assert.match(text, /^preflight:app: FAILED at relaunch during a quit: expected the launch made while AIM stops \(it ran the program the AppImage had unpacked, \/.*\/appimage_extracted_[0-9a-f]+\/AppRun\) to exit 0 within 20 s, observed no exit; its process tree when the bound ended: /);
    for (const line of tree) assert.ok(text.includes(line), line);
  });

  it('makes a launch that never reached the app once more and goes on when that one is acknowledged, keeping the first tree in the log', async () => {
    const tree = ['its shell file shell-launch-5.json is not there', 'pid 701, parent 700, in an uninterruptible wait (D), waiting in folio_wait_bit_common, alive 20.0 s: AIM.AppImage --appimage-extract-and-run; syscall 17 0x3; io rchar 415236096, read_bytes 4096, write_bytes 0; open files: /w/dist/AIM.AppImage at 415236096'];
    const { world, calls, logLines } = fakeLinuxWorld(undefined, { relaunchHangs: { tree, times: 1 } });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.equal(calls.filter((c) => c === 'launch second').length, 3);
    const said = logLines.find((l) => l.includes('never reached AIM and is made once more'));
    for (const line of tree) assert.ok(said.includes(line), line);
  });

  it('does not make a launch whose shell file is there once more on Linux either, and says so', async () => {
    const { world, calls, logLines } = fakeLinuxWorld(undefined, { relaunchHangs: { tree: ['its shell file shell-launch-5.json is there'], wroteFile: true } });
    assert.equal(await runApp(world), 1);
    assert.equal(calls.filter((c) => c === 'launch second').length, 2);
    assert.match(failed(logLines), /; not made again: its shell file shell-launch-\d+\.json is there, so AIM's own code ran$/);
  });

  it('says plain no exit, as before, when the world read no tree (a launch that was cut and has nothing more to say)', async () => {
    const { world, logLines } = fakeLinuxWorld(undefined, { relaunchHangs: {} });
    assert.equal(await runApp(world), 1);
    assert.match(failed(logLines), /observed no exit(?!; its process tree)/);
  });

  // The launch made while AIM stops starts the app the runtime unpacked: in the smoke the runtime reads the whole AppImage file before it starts anything, and the check's 4 GiB copy keeps the disk busy at that very moment.
  describe('the launch made while AIM stops starts the unpacked app', () => {
    const APP_DIR = `${HOME}/tmp/appimage_extracted_${Buffer.from('main').toString('hex')}`;
    const VARIABLES = { APPIMAGE: APPIMAGE, APPDIR: APP_DIR, ARGV0: 'AIM.AppImage', OWD: '/w' };
    const without = (name) => (own) => Object.fromEntries(Object.entries(own).filter(([key]) => key !== name));
    const unpackedOf = (launches) => launches.filter((l) => l.program !== APPIMAGE);

    it('runs <folder>/AppRun with the shell\'s four variables and its own shell file, and starts the AppImage file for every other launch; the log line names the program', async () => {
      const { world, launches, logLines, calls } = fakeLinuxWorld();
      assert.equal(await runApp(world), 0, logLines.join('\n'));
      const unpacked = unpackedOf(launches);
      assert.deepEqual(unpacked.map((l) => [l.what, l.program, l.variables]), [['second', `${APP_DIR}/AppRun`, VARIABLES]]);
      assert.match(unpacked[0].reportFile, /\/shell-launch-\d+\.json$/, 'its own shell file');
      assert.equal(new Set(launches.map((l) => l.reportFile)).size, launches.length, 'no two launches are told one file');
      assert.ok(launches.length > 5);
      assert.ok(launches.filter((l) => l.program === APPIMAGE).every((l) => l.variables === undefined), 'no other launch is given the runtime\'s variables');
      assert.deepEqual(launches.filter((l) => l.what !== 'second').map((l) => l.program), launches.filter((l) => l.what !== 'second').map(() => APPIMAGE), 'every --quit starts the file');
      const said = logLines.find((l) => l.startsWith('preflight:app: relaunch during a quit:') && l.includes('was refused the single-instance lock'));
      assert.ok(said.includes(`and the launch made at once (it ran the program the AppImage had unpacked, ${APP_DIR}/AppRun), `), said);
      const at = (name) => calls.findIndex((c) => c.startsWith(name));
      assert.ok(at('variables') > 0 && at('variables') < calls.indexOf('plug big') && calls.indexOf('plug big') < calls.indexOf('start quit'), 'the shell\'s environment is read before the big card is plugged');
    });

    it('makes the launch once more through the unpacked app too, when the first never reached the app: both tries are <folder>/AppRun, and the log line names it', async () => {
      const { world, launches, logLines } = fakeLinuxWorld(undefined, { relaunchHangs: { times: 1, tree: ['its shell file shell-launch-5.json is not there'] } });
      assert.equal(await runApp(world), 0, logLines.join('\n'));
      assert.deepEqual(unpackedOf(launches).map((l) => [l.program, l.variables]), [[`${APP_DIR}/AppRun`, VARIABLES], [`${APP_DIR}/AppRun`, VARIABLES]]);
      assert.ok(logLines.some((l) => l.startsWith(`preflight:app: relaunch during a quit: the first launch made while AIM stops (it ran the program the AppImage had unpacked, ${APP_DIR}/AppRun) never reached AIM and is made once more: no exit`)), logLines.join('\n'));
    });

    it('names the program in the failure of a launch that never ends, and of the one made once more', async () => {
      const { world, logLines } = fakeLinuxWorld(undefined, { relaunchHangs: {} });
      assert.equal(await runApp(world), 1);
      assert.match(failed(logLines), new RegExp(`^preflight:app: FAILED at relaunch during a quit: expected the launch made while AIM stops \\(it ran the program the AppImage had unpacked, ${APP_DIR}/AppRun\\) to exit 0 within 20 s, observed no exit`));
    });

    it('goes on when APPDIR has trailing slashes: the folder is the same', async () => {
      const { world, launches, logLines } = fakeLinuxWorld(undefined, { environment: (own) => ({ ...own, APPDIR: `${own.APPDIR}//` }) });
      assert.equal(await runApp(world), 0, logLines.join('\n'));
      assert.equal(unpackedOf(launches)[0].program, `${APP_DIR}/AppRun`);
    });

    it('keeps only the variables the shell has: a variable it lacks (ARGV0, OWD) is not made up', async () => {
      const { world, launches, logLines } = fakeLinuxWorld(undefined, { environment: ({ APPIMAGE: image, APPDIR: dir }) => ({ APPIMAGE: image, APPDIR: dir }) });
      assert.equal(await runApp(world), 0, logLines.join('\n'));
      assert.deepEqual(unpackedOf(launches)[0].variables, { APPIMAGE, APPDIR: APP_DIR });
    });

    /** A run that ends red at the step before the big card is plugged: no card, no quit, and no launch made while AIM stops. */
    const redRun = async (fail) => {
      const { world, calls, logLines, launches } = fakeLinuxWorld(undefined, fail);
      const code = await runApp(world);
      return { code, calls, text: failed(logLines), seconds: launches.filter((l) => l.what === 'second').length };
    };
    const assertNoCard = (red) => {
      assert.equal(red.code, 1);
      assert.ok(!red.calls.includes('plug big'), 'the big card was not plugged');
      assert.ok(!red.calls.includes('start quit'), 'AIM was not asked to quit');
      assert.equal(red.seconds, 1, 'only the second launch of the earlier step was made');
    };

    it('is red when the shell\'s environment lacks APPDIR', async () => {
      const red = await redRun({ environment: without('APPDIR') });
      assert.match(red.text, /^preflight:app: FAILED at relaunch during a quit:\n {2}- expected the environment of the shell \(pid \d+\) to hold APPDIR, which the AppImage runtime sets, observed none$/m);
      assertNoCard(red);
    });

    it('is red when the shell\'s environment lacks APPIMAGE', async () => {
      const red = await redRun({ environment: without('APPIMAGE') });
      assert.match(red.text, /^preflight:app: FAILED at relaunch during a quit:\n {2}- expected the environment of the shell \(pid \d+\) to hold APPIMAGE, which the AppImage runtime sets, observed none$/m);
      assertNoCard(red);
    });

    it('is red, saying what the system said, when the shell\'s environment cannot be read', async () => {
      const red = await redRun({ environment: Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }) });
      assert.match(red.text, /^preflight:app: FAILED at relaunch during a quit:\n {2}- expected to read the AppImage runtime's variables from the environment of the shell \(pid \d+\), observed EACCES$/m);
      assertNoCard(red);
    });

    it('is red, naming both folders, when APPDIR is not the folder the start learned', async () => {
      const red = await redRun({ environment: (own) => ({ ...own, APPDIR: '/tmp/another/appimage_extracted_00' }) });
      assert.match(red.text, new RegExp(`^preflight:app: FAILED at relaunch during a quit:\\n {2}- expected APPDIR in the environment of the shell \\(pid \\d+\\) to be the folder the app runs from, ${APP_DIR}, observed /tmp/another/appimage_extracted_00$`, 'm'));
      assertNoCard(red);
    });
  });

  describe('the launch of the unpacked app: the world\'s glue', () => {
    const run = { exe: APPIMAGE };
    const own = runEnvironments({ base: CONTAINER, platform: 'linux' }).launch(paths());
    const unpacked = { program: '/tmp/José Müller/tmp/appimage_extracted_ab/AppRun', variables: { APPIMAGE, APPDIR: '/tmp/José Müller/tmp/appimage_extracted_ab', ARGV0: 'AIM.AppImage', OWD: '/w' } };
    const ended = { timedOut: false, code: 0, ms: 5, output: '', smokeLines: [], engineLines: [] };

    it('spawns <folder>/AppRun with no argument, the smoke\'s folder as its working folder, the launch environment with its own shell file and the four variables, and the limit; the record keeps the shell file', async () => {
      const seen = [];
      const made = await launchUnpacked({ run, own, unpacked, limitMs: 20_000, cwd: SMOKE_DIR, platform: 'linux', launch: (options) => { seen.push(options); return Promise.resolve(ended); } });
      assert.equal(seen.length, 1);
      assert.equal(seen[0].exe, unpacked.program);
      assert.deepEqual(seen[0].args, []);
      assert.equal(seen[0].cwd, SMOKE_DIR);
      assert.equal(seen[0].limitMs, 20_000);
      assert.equal(seen[0].platform, 'linux');
      assert.equal(typeof seen[0].afterBound, 'function', 'a launch cut at its bound says where it was stuck, as every Linux launch does');
      assert.deepEqual(seen[0].env, { ...own.env, ...unpacked.variables });
      assert.equal(seen[0].env.AIM_DESKTOP_SMOKE, own.reportFile);
      assert.equal(seen[0].env.APPIMAGE_EXTRACT_AND_RUN, '1');
      assert.equal(seen[0].env.NO_CLEANUP, '1');
      assert.equal(made.reportFile, own.reportFile);
    });

    it('the launch environment of every launch holds none of the four variables: the unpacked app gets them only from the running shell', () => {
      for (const name of ['APPIMAGE', 'APPDIR', 'ARGV0', 'OWD']) assert.ok(!(name in own.env), name);
    });

    it('reads the four variables of a NUL-separated environ and nothing else of it (the smoke user\'s password is in it)', async () => {
      const environ = ['PATH=/usr/bin', `AIM_PASSWORD=${own.env.AIM_PASSWORD}`, 'APPIMAGE=/x/AIM.AppImage', 'APPDIR=/tmp/a b/appimage_extracted_ab', 'ARGV0=AIM.AppImage', 'OWD=/w', ''].join('\0');
      const read = await readRuntimeVariables({ pid: 77, io: { readFile: (file) => (file === '/proc/77/environ' ? Promise.resolve(environ) : Promise.reject(new Error(file))) } });
      assert.deepEqual(read, { APPIMAGE: '/x/AIM.AppImage', APPDIR: '/tmp/a b/appimage_extracted_ab', ARGV0: 'AIM.AppImage', OWD: '/w' });
      assert.ok(!JSON.stringify(read).includes(own.env.AIM_PASSWORD));
    });
  });

  it('is red when the --quit with no AIM running says it writes the run\'s shell file, which only the run\'s app may write, naming the launch\'s own', async () => {
    const { world, logLines } = fakeLinuxWorld(undefined, { launchToldAppFile: true });
    assert.equal(await runApp(world), 1);
    const own = path.posix.join(paths().workDir, 'shell-launch-1.json');
    assert.ok(failed(logLines).includes(`smoke mode's line from --quit with no AIM running: expected exactly one, naming ${own}, observed`), failed(logLines));
  });

  it('passes the quit right after a kill when a Chromium child of the killed shell is still listed when --quit answers and ends a little later, naming it with its type and how long it took', async () => {
    const { world, logLines } = fakeLinuxWorld(undefined, { orphan: { lingerMs: 1500 } });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    const line = logLines.find((l) => l.startsWith('preflight:app: quit right after a kill:'));
    assert.match(line, /and nothing else of it was left when it answered; still listed then: 1 Chromium child of the killed shell, aim\(142, Utility "Network Service"\); all ended within \d+ ms of the answer$/);
  });

  it('passes the quit right after a kill when the old supervisor is still listed when --quit answers (the config folder\'s lock is free) and ends a little later, naming it by its role and how long it took', async () => {
    const { world, logLines } = fakeLinuxWorld(undefined, { supervisorLingers: { lingerMs: 1500 } });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    const line = logLines.find((l) => l.startsWith('preflight:app: quit right after a kill:'));
    assert.match(line, /and nothing else of it was left when it answered; still listed then: 1 of its server's own Node processes, the supervisor \(pid 143\); all ended within \d+ ms of the answer$/);
  });

  it('passes the quit right after a kill when the old supervisor and a Chromium child are both still listed when --quit answers and end a little later, naming both', async () => {
    const { world, logLines } = fakeLinuxWorld(undefined, { supervisorLingers: { lingerMs: 1500 }, orphan: { lingerMs: 1500 } });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    const line = logLines.find((l) => l.startsWith('preflight:app: quit right after a kill:'));
    assert.match(line, /still listed then: 1 of its server's own Node processes, the supervisor \(pid 143\); 1 Chromium child of the killed shell, aim\(142, Utility "Network Service"\); all ended within \d+ ms of the answer$/);
  });

  it('is red at the quit right after a kill when the old supervisor is still listed at the bound after the answer, naming it by its role', async () => {
    const { world, logLines } = fakeLinuxWorld(undefined, { supervisorLingers: { lingerMs: LIMITS.goneMs + 5000 } });
    assert.equal(await runApp(world), 1);
    assert.match(failed(logLines), new RegExp(`^preflight:app: FAILED at quit right after a kill: expected the server's own Node processes still listed when --quit answered 0 \\(the supervisor \\(pid 143\\)\\) to end within ${LIMITS.goneMs / 1000} s of the answer, observed the supervisor \\(pid 143\\) still running`, 'm'));
  });

  it('names the old worker by its role in the quit right after a kill when it is still listed after the lock was released: the roles are read before the kill, while the lock still names it', async () => {
    const { world, logLines } = fakeLinuxWorld(undefined, { workerLingers: { lingerMs: 1500 } });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    const line = logLines.find((l) => l.startsWith('preflight:app: quit right after a kill:'));
    assert.match(line, /still listed then: 1 of its server's own Node processes, the worker \(pid 144\); all ended within \d+ ms of the answer$/);
  });

  it('passes the quit right after a kill when the config folder has no lock file at the answer, the server\'s Node set apart as usual', async () => {
    const { world, logLines } = fakeLinuxWorld(undefined, { supervisorLingers: { lingerMs: 1500 }, lockAtAnswer: {} });
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.match(logLines.find((l) => l.startsWith('preflight:app: quit right after a kill:')), /still listed then: 1 of its server's own Node processes, the supervisor \(pid 143\); all ended/);
  });

  it('is red at the quit right after a kill when the lock names a live process outside the killed tree, naming its pid', async () => {
    const { world, logLines } = fakeLinuxWorld(undefined, { lockAtAnswer: { pid: OWN } });
    assert.equal(await runApp(world), 1);
    assert.match(failed(logLines), new RegExp(`^preflight:app: FAILED at quit right after a kill: expected the config folder's lock to be free when --quit answered 0, observed it held by pid ${OWN}, which is still running$`, 'm'));
  });

  it('is red at the quit right after a kill when the lock file is there and cannot be read, naming what was found', async () => {
    const { world, logLines } = fakeLinuxWorld(undefined, { lockAtAnswer: { problem: 'could not be read (EACCES)' } });
    assert.equal(await runApp(world), 1);
    assert.match(failed(logLines), /^preflight:app: FAILED at quit right after a kill: expected the config folder's lock to be free when --quit answered 0, observed aim\.lock could not be read \(EACCES\)$/m);
  });

  it('is red at the quit right after a kill, at once, when --quit answers while the live old worker still holds the config folder\'s lock, naming it by its role', async () => {
    const { world, logLines } = fakeLinuxWorld(undefined, { workerHoldsLock: true });
    assert.equal(await runApp(world), 1);
    assert.match(failed(logLines), /^preflight:app: FAILED at quit right after a kill: expected the config folder's lock to be free when --quit answered 0, observed it held by the worker \(pid 144\), which is still running$/m);
  });

  it('is red at the quit right after a kill when a process of the old server (its ffmpeg) is still listed when --quit answers, with the words of the step', async () => {
    const { world, logLines } = fakeLinuxWorld(undefined, { serverLingers: true });
    assert.equal(await runApp(world), 1);
    assert.match(failed(logLines), /^preflight:app: FAILED at quit right after a kill: expected nothing of the killed app's 7 processes to run when --quit answered 0 \(its server still held the config folder; its server's own Node processes and the shell's Chromium children are given a moment after the answer: the worker releases the lock a moment before it ends, and the supervisor ends after it\), observed ffmpeg\(146\)$/m);
  });

  it('is red at the quit right after a kill when a Chromium child of the killed shell is still listed at the bound after the answer, naming it with its type', async () => {
    const { world, logLines } = fakeLinuxWorld(undefined, { orphan: { lingerMs: LIMITS.goneMs + 5000 } });
    assert.equal(await runApp(world), 1);
    assert.match(failed(logLines), new RegExp(`^preflight:app: FAILED at quit right after a kill: expected the Chromium children of the killed shell still listed when --quit answered 0 \\(aim\\(142, Utility "Network Service"\\)\\) to end within ${LIMITS.goneMs / 1000} s of the answer, observed aim\\(142, Utility "Network Service"\\) still running`, 'm'));
  });

  it('is told in the testing manual with the same number of seconds as the wait after the answer', () => {
    const manual = readFileSync(path.join(import.meta.dirname, '..', 'docs', 'testing.md'), 'utf8').replaceAll(/\s+/g, ' ');
    const said = `get ${LIMITS.goneMs / 1000} s after the answer`;
    assert.ok(manual.includes(said), `docs/testing.md must say "${said}" (the wait of the quit right after a kill, LIMITS.goneMs): change the seconds in that sentence of the Linux paragraph`);
  });

  it('is red when the shell says it runs from another AppImage than the copy the run started', async () => {
    const { world, logLines } = fakeLinuxWorld(undefined, { appImage: '/somewhere/AIM.AppImage' });
    assert.equal(await runApp(world), 1);
    assert.match(failed(logLines), /APPIMAGE in the environment of the shell \(pid \d+\): expected .*AIM-1\.20\.0-linux-x86_64\.AppImage, observed \/somewhere\/AIM\.AppImage/);
  });

  it('judges each start by the folder its own shell runs from, which is the one folder the runtime keeps for the file: the kill run\'s restart runs from the folder the first start extracted', async () => {
    const { world, logLines } = fakeLinuxWorld();
    const folders = new Set();
    const report = world.report;
    world.report = (run) => { const made = report(run); if (run.name === 'main' && made?.app) folders.add(made.app.execPath); return made; };
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.equal(folders.size, 1, [...folders].join(', '));
  });

  it('makes the fixture cards before anything is copied or started, and says so', async () => {
    const { world, calls, logLines } = fakeLinuxWorld();
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.ok(calls.indexOf('cards') < calls.indexOf('prepare'));
    assert.ok(logLines.some((l) => l.startsWith('preflight:app: making the fixture cards')), logLines.join('\n'));
  });

  it('is red, before anything is started, when the cards could not be made, naming the command, its exit code and its last lines', async () => {
    const { world, calls, logLines } = fakeLinuxWorld(undefined, { cards: { code: 1, text: 'exiftool: Perl must be installed\n' } });
    assert.equal(await runApp(world), 1);
    assert.match(failed(logLines), /^preflight:app: FAILED at the fixture cards:\n {2}- making the fixture cards \(node scripts\/make-fixture-cards\.mjs\): expected exit 0, observed exit 1; its last output lines: \["exiftool: Perl must be installed"\]/);
    assert.ok(!calls.some((c) => c.startsWith('start') || c === 'prepare'), calls.join(', '));
  });

  it('is red, naming the program and its arguments, when a fake program of the PATH was started', async () => {
    const { world, logLines } = fakeLinuxWorld(undefined, { markers: [{ program: 'perl', lines: ['perl -e 1'] }] });
    assert.equal(await runApp(world), 1);
    assert.match(failed(logLines), /the program perl of the fakes folder was started by the app: expected none of the four to be started, observed 1 start, the first with the arguments "-e 1"/);
  });

  it('is red when a process of the killed app still runs 30 seconds after the kill, naming its pid and program, and the runtime among them', async () => {
    assert.equal(LIMITS.killGoneLinuxMs, 30_000);
    const { world, logLines } = fakeLinuxWorld(undefined, { oldStopMs: 40_000 });
    assert.equal(await runApp(world), 1);
    assert.match(failed(logLines), /process \d+ \(.*\/resources\/aim\/node\/bin\/node\) of the app is still running 30 s after the shell was killed: expected every process of the app gone, the AppImage runtime included/);
  });

  it('is red when the runtime of the killed shell stays', async () => {
    const { world, logLines } = fakeLinuxWorld(undefined, { runtimeStays: true });
    assert.equal(await runApp(world), 1);
    assert.match(failed(logLines), /kill run: expected the killed AppImage runtime \(pid \d+\) to exit within 30 s after the kill, observed no exit/);
  });

  it('is red when the page says the sandbox is off in the run that has it on, naming both', async () => {
    const { world, logLines } = fakeLinuxWorld(undefined, { report: { sandboxOff: true, pageOver: { bridge: { keys: [...BRIDGE_KEYS], version: '1.20.0', platform: 'linux', importFolderNote: null, sandboxOff: true } } } });
    assert.equal(await runApp(world), 1);
    assert.match(failed(logLines), /the sandbox of the run with the sandbox on: expected the page's bridge to say sandboxOff false, observed sandboxOff true/);
  });

  it('is red when the tray the file reports is not the line the shell said', async () => {
    const { world, logLines } = fakeLinuxWorld(undefined, { trayLine: TRAY_HOST_ANSWERED_LINE });
    assert.equal(await runApp(world), 1);
    assert.match(failed(logLines), /the shell's line about the tray host: expected "tray: no tray host on this desktop; closing the window quits AIM"/);
  });

  it('is red when the extracted app folder changed during the run', async () => {
    const { world, logLines } = fakeLinuxWorld(undefined, { manifestChanged: true });
    assert.equal(await runApp(world), 1);
    assert.match(failed(logLines), /the extracted app folder: expected nothing changed, observed 1, for example x/);
  });

  it('is red when a program of the smoke folder is left at the end', async () => {
    const { world, logLines } = fakeLinuxWorld(undefined, { stray: [{ pid: 4000, name: 'x', path: '/w/dist/desktop-smoke/x', started: '9' }] });
    assert.equal(await runApp(world), 1);
    assert.match(failed(logLines), /after the whole run:\n {2}- expected no program of .* running, observed \["x\(4000\)"\]/);
  });

  it('lets a leftover that the shell does not end through: the stand-in must be gone', async () => {
    const { world, logLines } = fakeLinuxWorld();
    world.placeStandin = () => Promise.resolve(true);
    assert.equal(await runApp(world), 1);
    assert.match(failed(logLines), /the leftover AIM \(process 778\) that held port \d+: expected ended by the shell, observed still running/);
  });
});

describe('runApp on Linux: the first start only, with the sandbox off', () => {
  const mode = { expectSandbox: 'off', firstStartOnly: true };

  it('makes no card: nothing is plugged in a run that only starts once', async () => {
    const { world, calls } = fakeLinuxWorld(mode);
    await runApp(world);
    assert.ok(!calls.includes('cards'));
  });

  it('quits with none running, starts once to the window signed in, judges the sandbox and the tray, quits, and leaves nothing and no marker', async () => {
    const { world, calls, logLines } = fakeLinuxWorld(mode);
    assert.equal(await runApp(world), 0, logLines.join('\n'));
    assert.deepEqual(calls.filter((c) => !c.startsWith('end ') && c !== 'inspect'), ['prepare', 'launch quit', 'start main', 'launch quit', 'stop impostor', 'stop standin', 'cleanup']);
    const log = logLines.join('\n');
    assert.match(log, /the sandbox of this run is off, as its profile makes it: the bridge says sandboxOff true, the shell's command line has --no-sandbox, and the shell wrote the sandbox-off line/);
    assert.ok(!log.includes("Chromium's sandbox is on, proved from outside"), 'the proof of a sandbox that is on is not made in the run that has it off');
    assert.match(logLines.at(-1), /^preflight:app PASSED in [\d.]+ min$/);
  });

  it('is red when the page says the sandbox is on although the profile is Docker\'s own', async () => {
    const { world, logLines } = fakeLinuxWorld(mode, { report: { sandboxOff: false, pageOver: { bridge: { keys: [...BRIDGE_KEYS], version: '1.20.0', platform: 'linux', importFolderNote: null, sandboxOff: false } } } });
    assert.equal(await runApp(world), 1);
    assert.match(failed(logLines), /the sandbox of the run with the sandbox off: expected the page's bridge to say sandboxOff true, observed sandboxOff false/);
  });

  it('is red, naming the program, when a fake was started in it too', async () => {
    const { world, logLines } = fakeLinuxWorld(mode, { markers: [{ program: 'exiftool', lines: ['exiftool -ver'] }] });
    assert.equal(await runApp(world), 1);
    assert.match(failed(logLines), /the program exiftool of the fakes folder was started by the app/);
  });
});

/**
 * A file system of records for `manifestOf`: `tree` maps a name to a folder (an object), a file (`{ size, mtimeMs }`) or a symlink (`{ link, mtimeMs }`). A symlink is made here without the
 * privilege Windows asks for one, so the cases run on both systems; the real runtime's behaviour (every link re-made at each launch, files left alone) is the controller's run of the AppImage.
 */
function recordedFs(root, tree) {
  const at = (full) => {
    const rel = path.relative(root, full);
    return rel === '' ? tree : rel.split(path.sep).reduce((node, name) => node[name], tree);
  };
  const isFolder = (node) => node.size === undefined && node.link === undefined;
  return {
    readdirSync: (folder) => Object.entries(at(folder)).map(([name, node]) => ({ name, isDirectory: () => isFolder(node), isSymbolicLink: () => node.link !== undefined })),
    lstatSync: (full) => {
      const node = at(full);
      return { size: node.size ?? node.link.length, mtimeMs: node.mtimeMs };
    },
    readlinkSync: (full) => at(full).link,
  };
}

describe('the manifest of the extracted app folder', () => {
  const ROOT = path.join(path.sep, 'tmp', 'appimage_extracted_6d61696e');
  const LIB = path.join('lib', 'libcom_err.so.2');
  const folder = (link, file = { size: 10, mtimeMs: 1000 }) => ({ 'aim.png': file, lib: { 'libcom_err.so.2': link, 'libcom_err.so.2.0': { size: 20, mtimeMs: 1000 } } });
  const manifest = (tree) => manifestOf(ROOT, recordedFs(ROOT, tree));
  const first = manifest(folder({ link: 'libcom_err.so.2.0', mtimeMs: 1000 }));

  it('records a link by its target and a file by its size and time', () => {
    assert.equal(first.get(LIB), 'link:libcom_err.so.2.0');
    assert.equal(first.get('aim.png'), '10:1000');
    assert.equal(first.size, 3);
  });

  it('is the same when the runtime re-made a link to the same target at a later launch (a new time, nothing else)', () => {
    assert.deepEqual(manifestProblems(first, manifest(folder({ link: 'libcom_err.so.2.0', mtimeMs: 9000 })), 'the extracted app folder'), []);
  });

  it('says a link re-made to another target changed', () => {
    assert.deepEqual(manifestProblems(first, manifest(folder({ link: 'elsewhere.so', mtimeMs: 1000 })), 'the extracted app folder'), [`the extracted app folder: expected nothing changed, observed 1, for example ${LIB}`]);
  });

  it('says a file turned into a link changed, the reverse of a link replaced by a file', () => {
    assert.deepEqual(manifestProblems(first, manifest(folder({ link: 'libcom_err.so.2.0', mtimeMs: 1000 }, { link: 'elsewhere.png', mtimeMs: 1000 })), 'the extracted app folder'), ['the extracted app folder: expected nothing changed, observed 1, for example aim.png']);
  });

  it('says a file rewritten with another size changed, and a link replaced by a file of its own', () => {
    assert.deepEqual(manifestProblems(first, manifest(folder({ link: 'libcom_err.so.2.0', mtimeMs: 1000 }, { size: 11, mtimeMs: 1000 })), 'the extracted app folder'), ['the extracted app folder: expected nothing changed, observed 1, for example aim.png']);
    assert.deepEqual(manifestProblems(first, manifest(folder({ size: 17, mtimeMs: 1000 })), 'the extracted app folder'), [`the extracted app folder: expected nothing changed, observed 1, for example ${LIB}`]);
  });
});

describe('the command that makes the fixture cards', () => {
  const root = '/w';

  it('runs make-fixture-cards.mjs of the checkout with this Node, for every card, in the environment of the smoke without the variable that makes a worker a desktop one', () => {
    const made = cardsCommand({ PATH: '/usr/bin', HOME: '/home/builder', AIM_DESKTOP: '1', AIM_BUNDLED_TOOLS_DIR: '/caches/tools/linux-x64' }, root);
    assert.equal(made.file, process.execPath);
    assert.deepEqual(made.args, [path.join(root, 'scripts', 'make-fixture-cards.mjs')]);
    assert.deepEqual(made.env, { PATH: '/usr/bin', HOME: '/home/builder', AIM_BUNDLED_TOOLS_DIR: '/caches/tools/linux-x64' });
  });
});

describe('the fakes of a run', () => {
  it('are the four of app-linux.mjs', () => {
    assert.deepEqual(FAKE_PROGRAMS, ['gphoto2', 'ffmpeg', 'perl', 'exiftool']);
  });
});

describe('the real process reads of the smoke (the io it hands to scripts/preflight-native.mjs)', () => {
  it('has each member the helpers ask for: run, and readdir, readFile and readlink answering with promises (as fs/promises does)', async () => {
    for (const member of ['run', 'readdir', 'readFile', 'readlink']) assert.equal(typeof processIo[member], 'function', member);
    assert.ok(processIo.readFile(import.meta.filename) instanceof Promise);
    assert.ok(processIo.readdir(path.dirname(import.meta.filename)) instanceof Promise);
    assert.ok(processIo.readlink(import.meta.filename).catch(() => undefined) instanceof Promise);
  });

  it('lists this test\'s own process with its parent, and reads its command line and its program through the real /proc (Linux only)', { skip: process.platform !== 'linux' && 'Linux only: it reads the /proc of this machine' }, async () => {
    const listed = await listProcesses('linux', process.env, processIo);
    const own = listed.find((p) => p.pid === process.pid);
    assert.equal(own?.ppid, process.ppid);
    const line = await commandLineOf('linux', process.env, processIo, process.pid);
    assert.ok(line.includes(process.execPath), line);
    assert.ok(line.includes('preflight-app-linux.test.mjs'), line);
    assert.equal(await programOf('linux', process.env, processIo, process.pid), realpathSync(process.execPath));
  });
});
