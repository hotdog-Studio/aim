// The judges of the app smoke on Linux (scripts/app-checks.mjs, Task 232): what they require of the Linux app, each run on a right fact and on each way it can be wrong. The Windows
// expectations are in scripts/app-checks.test.mjs and are unchanged. Pure: no app, no container.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SMOKE_FORMAT, PROBE_KINDS } from '../apps/desktop/src/smoke.ts';
import { portTakenText } from '../apps/desktop/src/texts.ts';
import {
  BRIDGE_KEYS, PROGRAM_NAME, SANDBOX_OFF_SWITCHES, appProblems, fuseProblems, impostorProblems, isChromiumChild, isUnder, killedShellProblems, pathProblems, processProblems, reportProblems, sandboxHelperProblems, sandboxProblems, sandboxSummary,
  splitSmokeOutput, standinAtRaceProblems, standinRequests, standinUntouchedProblems, steppedAroundProblems, toolProblems, unreadableLines, windowProblems,
} from './app-checks.mjs';

const APP = '/w/dist/desktop-smoke/José Müller app';
const ROOT = '/w/dist/desktop-smoke/profiles/main/José Müller';
const TOOLS = `${APP}/resources/aim/tools/linux-x64`;
const ORIGIN = 'http://127.0.0.1:8123';
const SYSTEM = ['lsblk', 'blkid', 'mount', 'umount', 'blockdev', 'gphoto2'];
const EX = { version: '1.19.0', appDir: APP, root: ROOT, origin: ORIGIN, toolsDir: TOOLS, platform: 'linux', systemPrograms: SYSTEM };

const hit = (server, path, kind, header, host = '127.0.0.1:1') => ({ server, path, kind, header, host });

/** The shell's file of a right Linux run (the shape the real one has, cut down; the folders are those a packaged app reported under a made profile). */
function goodReport() {
  const config = `${ROOT}/.config`;
  return {
    format: SMOKE_FORMAT,
    pid: 20,
    stage: 'checked',
    app: {
      version: '1.19.0', packaged: true, platform: 'linux', execPath: `${APP}/aim`, resourcesPath: `${APP}/resources`,
      paths: { userData: `${config}/AIM`, sessionData: `${config}/AIM`, logs: `${config}/AIM/logs`, crashDumps: `${config}/AIM/Crashpad`, temp: `${ROOT}/tmp`, appData: config },
    },
    loads: ['file:///x/app.asar/static/starting.html?heading=Starting', `${ORIGIN}/`],
    shellPages: [{ url: 'file:///x/starting.html', bridge: 'undefined', shown: 'Starting AIM…\nThe first start takes a little longer' }],
    page: {
      url: `${ORIGIN}/`, title: 'Dashboard', stateStatus: 200, serviceOk: true, hasRequire: false, hasProcess: false,
      bridge: { keys: [...BRIDGE_KEYS], version: '1.19.0', platform: 'linux', importFolderNote: null },
      settings: { webPort: 8123, workerPort: 8124 }, frameBridge: 'undefined',
      settingsRefused: "Error invoking remote method 'aim:settings:set': Error: AIM refused this call",
      permissions: { geolocation: 'denied', notifications: 'denied', camera: 'denied', microphone: 'denied', 'clipboard-read': 'denied' },
      notificationPermission: 'denied',
      tools: [
        { name: 'ffmpeg', found: true, path: `${TOOLS}/ffmpeg/bin/ffmpeg`, bundled: true, unavailable: false },
        { name: 'ffprobe', found: true, path: `${TOOLS}/ffmpeg/bin/ffprobe`, bundled: true, unavailable: false },
        { name: 'rclone', found: true, path: `${TOOLS}/rclone/rclone`, bundled: true, unavailable: false },
        { name: 'lsblk', found: true, path: '/w/dist/desktop-smoke/path/main/lsblk', bundled: false, unavailable: false },
        { name: 'gphoto2', found: false, path: null, bundled: false, unavailable: false },
      ],
    },
    processes: [{ pid: 20, type: 'Browser' }, { pid: 169, type: 'Tab' }],
    probes: {
      finished: true, foreign: [], truncated: false, steps: [], outcomes: Object.fromEntries(PROBE_KINDS.map((kind) => [kind, 'ok'])),
      hits: [
        hit('origin', '/page', '', true), hit('origin', '/redirect', 'fetch', true), hit('origin', '/redirect', 'image', true), hit('origin', '/redirect', 'events', true), hit('origin', '/api', 'api', true),
        hit('origin', '/hop', 'hop', true), hit('origin', '/api', 'hop', true), hit('origin', '/api', 'localhost', false, 'localhost:1'), hit('echo', '/api', 'port', false, '127.0.0.2'),
      ],
    },
    menuIsNull: true,
    windowTitle: 'Dashboard · AIM',
    inputs: { delivered: ['f5', 'ctrl+r', 'ctrl+shift+i'], devToolsOpened: false, loadsBefore: 2, loadsAfter: 2, loadStartsBefore: 1, loadStartsAfter: 1 },
    navigation: { actions: [], events: [] },
    openedExternal: [],
    errors: [],
  };
}

describe('isUnder on Linux', () => {
  it('is true for the folder itself and what is inside, and reads case and slashes as POSIX does', () => {
    assert.equal(isUnder(APP, APP, 'linux'), true);
    assert.equal(isUnder(`${APP}/resources/aim`, APP, 'linux'), true);
    assert.equal(isUnder(`${APP.toLowerCase()}/resources`, APP, 'linux'), false);
    assert.equal(isUnder(`${APP}\\resources`, APP, 'linux'), false);
  });

  it('is false for a sibling with the same start, for a parent, for a path that is not absolute and for nothing', () => {
    assert.equal(isUnder(`${APP} two/x`, APP, 'linux'), false);
    assert.equal(isUnder('/w/dist', APP, 'linux'), false);
    assert.equal(isUnder('resources/x', APP, 'linux'), false);
    assert.equal(isUnder(undefined, APP, 'linux'), false);
    assert.equal(isUnder('', APP, 'linux'), false);
  });
});

describe('appProblems on Linux', () => {
  const home = `${ROOT}/.config`;
  const app = () => ({
    version: '1.19.0',
    packaged: true,
    platform: 'linux',
    execPath: `${APP}/aim`,
    resourcesPath: `${APP}/resources`,
    paths: { userData: `${home}/AIM`, sessionData: `${home}/AIM`, logs: `${home}/AIM/logs`, crashDumps: `${home}/AIM/Crashpad`, temp: `${ROOT}/tmp`, appData: home, home: ROOT, pictures: `${ROOT}/Pictures` },
  });

  it('has nothing to say when the program is aim in the app\'s folder and every folder of Electron\'s is in the profile', () => {
    assert.deepEqual(appProblems(app(), EX), []);
  });

  it('names a program that is not aim in the app\'s folder (case matters on Linux), and each folder that is outside the profile', () => {
    const wrong = app();
    wrong.execPath = `${APP}/AIM`;
    wrong.paths.userData = '/home/real/.config/AIM';
    wrong.paths.temp = '/tmp';
    const problems = appProblems(wrong, EX);
    assert.equal(problems.length, 3, problems.join('\n'));
    assert.match(problems[0], /the program that runs: expected .*\/aim, observed .*\/AIM/);
    assert.match(problems.join('\n'), /Electron's userData folder: expected inside the throw-away profile/);
    assert.match(problems.join('\n'), /Electron's temp folder/);
  });
});

describe('toolProblems on Linux', () => {
  const tool = (name, over = {}) => ({ name, found: true, path: `${TOOLS}/${name}/bin/${name}`, bundled: true, unavailable: false, ...over });
  const system = (name, over = {}) => ({ name, found: true, path: `/w/dist/desktop-smoke/path/main/${name}`, bundled: false, unavailable: false, ...over });
  const places = { appDir: APP, toolsDir: TOOLS, platform: 'linux', systemPrograms: SYSTEM };

  it('accepts the bundled tools inside the tools folder and a program of the system found outside the app', () => {
    assert.deepEqual(toolProblems([tool('ffmpeg'), tool('ffprobe'), tool('rclone'), system('lsblk'), system('mount')], places), []);
  });

  it('accepts a program of the system that the system lacks (the stage says which in its own output), and names a bundled tool that is missing', () => {
    assert.deepEqual(toolProblems([tool('ffmpeg'), tool('ffprobe'), tool('rclone'), system('gphoto2', { found: false, path: null })], places), []);
    const problems = toolProblems([tool('ffmpeg'), tool('ffprobe'), tool('rclone'), tool('dnglab', { found: false, path: null })], places);
    assert.match(problems.join('\n'), /the tool dnglab that was not found: expected marked unavailable/);
  });

  it('names a program of the system that was found INSIDE the app (a copy shipped), and a bundled tool found outside it', () => {
    const problems = toolProblems([tool('ffmpeg', { path: '/usr/bin/ffmpeg' }), tool('ffprobe'), tool('rclone'), system('lsblk', { path: `${APP}/resources/aim/lsblk` })], places);
    assert.equal(problems.length, 2, problems.join('\n'));
    assert.match(problems[0], /where the worker found ffmpeg: expected inside .*\(never PATH\), observed \/usr\/bin\/ffmpeg/);
    assert.match(problems[1], /where the worker found lsblk \(a program of the system\): expected outside/);
  });
});

describe('reportProblems on Linux: the renderer', () => {
  /** What the file's Linux run has wrong that these cases do not mean: the attempts to leave the origin and the probes are the Windows run's (their own cases are in app-checks.test.mjs). */
  const own = (problems) => problems.filter((p) => !p.startsWith("the page's attempts") && !p.startsWith('the header') && !p.startsWith('links') && !p.includes('probe'));

  it('has nothing to say of a right Linux file, whose renderer lists no sandboxed metric (Electron has it on Windows and macOS only: the sandbox is proved from outside)', () => {
    assert.deepEqual(own(reportProblems(goodReport(), EX)), []);
  });

  it('wants the app to list a renderer at all', () => {
    const none = goodReport();
    none.processes = [{ pid: 20, type: 'Browser' }];
    assert.deepEqual(own(reportProblems(none, EX)), ['the renderer process: expected one listed by the app, observed none']);
  });

  it('still demands the sandboxed metric of a Windows run', () => {
    assert.match(reportProblems(goodReport(), { ...EX, platform: 'win32' }).join('\n'), /the renderer process: expected sandboxed, observed \[null\]/);
  });

  it('wants the bridge to say linux', () => {
    const wrong = goodReport();
    wrong.page.bridge.platform = 'win32';
    assert.match(own(reportProblems(wrong, EX)).join('\n'), /the bridge's information: expected version 1\.19\.0, platform linux, observed .*"platform":"win32"/);
  });
});

describe('pathProblems on Linux', () => {
  it('splits the PATH at colons and looks for a file of exactly the tool\'s name, and names where it is', () => {
    const exists = (file) => file === '/a/ffmpeg' || file === '/b/c/rclone';
    assert.deepEqual(pathProblems('/a:/b/c:', ['ffmpeg', 'rclone', 'restic'], exists, undefined, 'linux'), ['the PATH given to the app holds ffmpeg in /a', 'the PATH given to the app holds rclone in /b/c']);
    assert.deepEqual(pathProblems('/a', ['ffmpeg.exe'], (file) => file === '/a/ffmpeg.exe.exe', undefined, 'linux'), []);
  });
});

describe('processProblems and windowProblems on Linux', () => {
  const SECRET_ROW = { holdsSecretVariable: true, secretInVariables: ['AIM_DESKTOP_SECRET'], secretInCommandLine: false, readable: true, error: undefined };
  const NO_SECRET = { holdsSecretVariable: false, secretInVariables: [], secretInCommandLine: false, readable: true, error: undefined };
  const tree = [
    { pid: 20, ppid: 7, name: 'aim' },
    { pid: 124, ppid: 20, name: 'MainThread' },
    { pid: 144, ppid: 124, name: 'MainThread' },
    { pid: 145, ppid: 124, name: 'next-server (v1' },
    { pid: 169, ppid: 30, name: 'aim' },
  ];
  const row = (pid, name, path, commandLine, over) => ({ pid, name, path: `${APP}/${path}`, commandLine, ...NO_SECRET, ...over });
  const inspection = (over = {}) => ({
    secretFound: true,
    windows: [],
    processes: [
      row(20, 'aim', 'aim', `${APP}/aim`),
      row(124, 'MainThread', 'resources/aim/node/bin/node', 'node start.mjs', SECRET_ROW),
      row(144, 'MainThread', 'resources/aim/node/bin/node', 'node worker.mjs'),
      row(145, 'next-server (v1', 'resources/aim/node/bin/node', 'next-server (v16.4.5)', SECRET_ROW),
      row(169, 'aim', 'aim', `${APP}/aim --type=renderer`),
    ],
    ...over,
  });
  const check = (over) => processProblems({ tree, inspection: over ?? inspection(), appDir: APP, roles: { supervisorPid: 124, webPid: 145 }, platform: 'linux' });

  it('has nothing to say when every program is the app\'s, the secret is in the supervisor and the web only, and no line holds it', () => {
    assert.deepEqual(check(), []);
  });

  it('names a program outside the app\'s folder, a secret in a worker, and a command line that holds the secret', () => {
    const wrong = inspection();
    wrong.processes[2] = row(144, 'MainThread', 'resources/aim/node/bin/node', 'node worker.mjs', { ...SECRET_ROW, secretInCommandLine: true });
    wrong.processes[0] = { ...wrong.processes[0], path: '/usr/bin/aim' };
    const problems = check(wrong).join('\n');
    assert.match(problems, /the program of aim \(pid 20\): expected inside .*, observed \/usr\/bin\/aim/);
    assert.match(problems, /AIM_DESKTOP_SECRET in the environment of MainThread \(pid 144\): expected not set, observed set/);
    assert.match(problems, /the command line of MainThread \(pid 144\): expected no secret in it/);
  });

  it('accepts a Chromium child (--type=) whose environment the system would not let the script read, and names any other program that is unreadable', () => {
    const unreadable = (pid, name, commandLine) => row(pid, name, 'aim', commandLine, { readable: false, error: 'environ: EACCES' });
    const kid = inspection();
    kid.processes[4] = unreadable(169, 'aim', `${APP}/aim --type=renderer`);
    assert.deepEqual(check(kid), []);
    assert.deepEqual(unreadableLines(kid), ['aim(169): environ: EACCES']);
    const node = inspection();
    node.processes[2] = unreadable(144, 'MainThread', 'node worker.mjs');
    assert.match(check(node).join('\n'), /the environment of MainThread \(pid 144\): expected to be readable, observed environ: EACCES/);
  });

  it('knows a Chromium child by its --type= word', () => {
    assert.equal(isChromiumChild('/x/aim --type=zygote --no-zygote-sandbox'), true);
    assert.equal(isChromiumChild('/x/aim'), false);
    assert.equal(isChromiumChild('node a --typewriter'), false);
  });

  it('wants the app\'s own window visible, by the program\'s name aim, and names a window of any other program of the tree', () => {
    const window = { pid: 20, className: 'aim', title: 'Dashboard \u00b7 AIM' };
    assert.deepEqual(windowProblems({ windows: [window], tree, platform: 'linux' }), []);
    assert.match(windowProblems({ windows: [], tree, platform: 'linux' })[0], /^no visible window of aim is in the listing/);
    const stray = windowProblems({ windows: [window, { pid: 144, className: 'XTerm', title: 'tool' }], tree, platform: 'linux' });
    assert.equal(stray.length, 1);
    assert.match(stray[0], /a visible window of class XTerm titled "tool" belongs to MainThread \(pid 144\): expected a window of aim's own processes only/);
  });

  it('names the program by platform', () => {
    assert.deepEqual(PROGRAM_NAME, { win32: 'AIM.exe', linux: 'aim' });
  });
});

describe('the sandbox proof', () => {
  /** The real shape of a packaged app's tree under Xvfb in a container: the main program, a renderer in a user namespace of its own with three process ids, and one more filter. */
  const row = (pid, commandLine, over = {}) => ({ pid, name: 'aim', commandLine, userNamespace: 'user:[1]', nspid: [pid], seccomp: 2, seccompFilters: 2, sandboxVariables: [], ...over });
  const rightTree = () => ({
    processes: [
      row(20, '/app/aim'),
      row(27, '/app/aim --type=zygote --no-zygote-sandbox'),
      row(30, '/app/aim --type=zygote', { userNamespace: 'user:[2]', nspid: [30, 3] }),
      row(169, '/app/aim --type=renderer --enable-sandbox', { userNamespace: 'user:[2]', nspid: [169, 17, 1], seccompFilters: 3 }),
    ],
  });

  it('is met by a renderer in a user namespace of its own, with more than one process id and one filter more than the main program', () => {
    assert.deepEqual(sandboxProblems({ inspection: rightTree(), mainPid: 20 }), []);
    assert.match(sandboxSummary({ inspection: rightTree(), mainPid: 20 }), /1 renderer\(s\) \(pid 169\): user namespace user:\[2\] against the main program's user:\[1\]; NSpid 169\/17\/1; Seccomp_filters: 3 against the main program's 2/);
  });

  it('does not take Seccomp: 2 for a proof: a renderer with the main program\'s user namespace, one process id and no filter more fails each of its three signs', () => {
    const wrong = rightTree();
    wrong.processes[3] = row(169, '/app/aim --type=renderer', { seccompFilters: 2 });
    const problems = sandboxProblems({ inspection: wrong, mainPid: 20 });
    assert.equal(problems.length, 3, problems.join('\n'));
    assert.match(problems[0], /the user namespace of the renderer \(pid 169\): expected one other than the main program's \(user:\[1\]\)/);
    assert.match(problems[1], /NSpid of the renderer \(pid 169\): expected more than one number/);
    assert.match(problems[2], /Seccomp_filters of the renderer \(pid 169\): expected more than the main program's 2, observed 2/);
  });

  it('leaves the filters out where the kernel prints no such line, and says so', () => {
    const old = rightTree();
    for (const p of old.processes) p.seccompFilters = undefined;
    assert.deepEqual(sandboxProblems({ inspection: old, mainPid: 20 }), []);
    assert.match(sandboxSummary({ inspection: old, mainPid: 20 }), /Seccomp_filters: not printed by this kernel \(not used\)/);
  });

  it('fails with no renderer at all, with no main program among the processes, and with an unreadable user namespace', () => {
    assert.match(sandboxProblems({ inspection: { processes: [row(20, '/app/aim')] }, mainPid: 20 }).join('\n'), /the renderers of the app \(--type=renderer\): expected at least one, observed none/);
    assert.match(sandboxProblems({ inspection: rightTree(), mainPid: 99 })[0], /the main program \(pid 99\): expected it among the inspected processes/);
    const blind = rightTree();
    blind.processes[3] = row(169, '/app/aim --type=renderer', { userNamespace: undefined, nspid: [169, 17, 1], seccompFilters: 3 });
    assert.match(sandboxProblems({ inspection: blind, mainPid: 20 }).join('\n'), /the user namespace of the renderer \(pid 169\): expected one other than .*, observed unreadable/);
  });

  it('has exactly these switches that turn a sandbox off (a literal list: deleting one is a failing test)', () => {
    assert.deepEqual(SANDBOX_OFF_SWITCHES, ['--no-sandbox', '--disable-setuid-sandbox', '--disable-seccomp-filter-sandbox', '--disable-namespace-sandbox', '--disable-gpu-sandbox', '--disable-sandbox']);
  });

  it('names a switch in its --name=value form too, and not a word that only starts with one', () => {
    for (const word of ['--no-sandbox=1', '--disable-gpu-sandbox=true', '--disable-setuid-sandbox=']) {
      const wrong = rightTree();
      wrong.processes[1] = row(27, `/app/aim --type=zygote ${word}`);
      assert.match(sandboxProblems({ inspection: wrong, mainPid: 20 }).join('\n'), /expected no switch that turns the sandbox off, observed --(no|disable-gpu|disable-setuid)-sandbox/, word);
    }
    const fine = rightTree();
    fine.processes[1] = row(27, '/app/aim --type=zygote --no-sandboxed-thing --disable-sandbox-tests');
    assert.deepEqual(sandboxProblems({ inspection: fine, mainPid: 20 }), []);
  });

  it('is red when the main program own status or user namespace cannot be read: that is no kernel without Seccomp_filters', () => {
    const blind = rightTree();
    blind.processes[0] = row(20, '/app/aim', { nspid: [], seccompFilters: undefined, userNamespace: 'user:[1]' });
    const problems = sandboxProblems({ inspection: blind, mainPid: 20 }).join('\n');
    assert.match(problems, /the status of the main program \(pid 20\): expected it to be readable, observed none/);
    const noNamespace = rightTree();
    noNamespace.processes[0] = row(20, '/app/aim', { userNamespace: undefined });
    assert.match(sandboxProblems({ inspection: noNamespace, mainPid: 20 }).join('\n'), /the user namespace of the main program: expected readable, observed unreadable/);
  });

  it('names every switch that turns a sandbox off in any command line, and any variable that names a sandbox, and lets Chromium\'s own --no-zygote-sandbox be', () => {
    for (const word of SANDBOX_OFF_SWITCHES) {
      const wrong = rightTree();
      wrong.processes[1] = row(27, `/app/aim --type=zygote ${word}`);
      assert.match(sandboxProblems({ inspection: wrong, mainPid: 20 }).join('\n'), new RegExp(`expected no switch that turns the sandbox off, observed ${word}`), word);
    }
    const variable = rightTree();
    variable.processes[0] = row(20, '/app/aim', { sandboxVariables: ['ELECTRON_DISABLE_SANDBOX'] });
    assert.match(sandboxProblems({ inspection: variable, mainPid: 20 }).join('\n'), /expected no variable that names the sandbox, observed \["ELECTRON_DISABLE_SANDBOX"\]/);
    assert.equal(SANDBOX_OFF_SWITCHES.includes('--no-zygote-sandbox'), false);
  });

  it('requires chrome-sandbox not to be set-uid, and names its mode when it is', () => {
    assert.deepEqual(sandboxHelperProblems(0o100755), []);
    assert.match(sandboxHelperProblems(0o104755)[0], /expected no set-uid bit .*, observed mode 4755/);
    assert.match(sandboxHelperProblems(undefined)[0], /chrome-sandbox: expected it beside the program, observed none/);
  });
});

describe('splitSmokeOutput on Linux', () => {
  const DBUS = '[33:1126/130445.586651:ERROR:dbus/bus.cc:406] Failed to connect to the bus: Failed to connect to socket /run/dbus/system_bus_socket: No such file or directory';
  const METHOD = '[76:1126/130446.088956:ERROR:dbus/object_proxy.cc:589] Failed to call method: org.freedesktop.DBus.NameHasOwner: object_path= /org/freedesktop/DBus: unknown error type: ';
  const SMOKE = 'aim smoke: AIM_DESKTOP_SMOKE is set: this run writes /x/shell.json and opens no link of the page in the system\'s browser';

  it('counts the lines of Chromium\'s dbus sources as the engine\'s and leaves the smoke line alone', () => {
    const split = splitSmokeOutput([DBUS, SMOKE, METHOD, DBUS].join('\n'), 'linux');
    assert.equal(split.engineLines.length, 3);
    assert.deepEqual(split.smokeLines, [SMOKE]);
    assert.equal(split.output, '');
  });

  it('reads any other line of Chromium\'s as the app\'s output on Linux, as every line of its own is on Windows', () => {
    const other = '[33:1126/130445.5:ERROR:gpu/command_buffer/service/x.cc:1] something broke';
    const split = splitSmokeOutput([DBUS, other, 'boom'].join('\n'), 'linux');
    assert.equal(split.engineLines.length, 1);
    assert.equal(split.output, `${other}\nboom`);
    assert.deepEqual(splitSmokeOutput(other, 'win32').engineLines, [other]);
  });
});

describe('the impostor, the stand-in and the program that holds a port on Linux', () => {
  const REASON = portTakenText(8123, []);
  const failed = `file:///x/failed.html?heading=AIM+could+not+start&reason=${encodeURIComponent(REASON)}&log=`;
  const report = () => ({ loads: ['file:///x/starting.html', failed], shellPages: [{ url: 'x', bridge: 'undefined', shown: 'Starting' }, { url: failed, bridge: 'undefined', shown: `AIM could not start\n${REASON}` }] });
  const STANDIN = { pid: 4242, path: '/app/node' };

  it('expects the failed page of an impostor to name the port and no program when the product cannot name the holder', () => {
    const asked = [{ method: 'GET', url: '/api/health', header: false }];
    assert.deepEqual(impostorProblems({ report: report(), requests: asked, port: 8123, holder: undefined, listening: true }), []);
    const named = report();
    named.loads[1] = `file:///x/failed.html?reason=${encodeURIComponent(portTakenText(8123, [{ pid: 1, name: 'node' }]))}`;
    assert.match(impostorProblems({ report: named, requests: asked, port: 8123, holder: undefined, listening: true }).join('\n'), /the failed page's reason/);
  });

  const poll = (over = {}) => `request ${JSON.stringify({ line: 'GET /api/health HTTP/1.1', header: false, ...over })}
`;
  const untouched = (said, over = {}) => standinUntouchedProblems({ standin: STANDIN, port: 8123, remaining: [{ pid: 4242 }], output: 'aim: the config folder is free (waited 90 ms); starting', said, ...over });

  it('leaves a stand-in alone when it runs, was not signalled and was sent nothing (a connection with no bytes is the shell\'s own look at whether the port is free), and says what it was not', () => {
    assert.deepEqual(untouched('waiting\nlistening\nconnection\nconnection\n'), []);
    const problems = standinUntouchedProblems({ standin: STANDIN, port: 8123, remaining: [], output: 'aim: ended a leftover AIM that held port 8123: process 4242', said: 'waiting\nsignalled:SIGTERM\nconnection\n' + poll() }).join('\n');
    assert.match(problems, /expected still running/);
    assert.match(problems, /expected no line about ending a leftover/);
    assert.match(problems, /what the stand-in \(process 4242\) heard: expected no signal/);
    assert.match(problems, /what the stand-in \(process 4242\) was sent: expected nothing/);
  });

  it('at the start of the app, where the shell steps to another port before it asks anything, even a health poll is a request the stand-in must not have been sent', () => {
    assert.match(untouched('connection\n' + poll()).join('\n'), /was sent: expected nothing, observed/);
  });

  it('at race time accepts the shell\'s own readiness question, GET /api/health with no header, any number of times, and fails on anything else', () => {
    assert.deepEqual(untouched('connection\n' + poll() + 'connection\n' + poll(), { healthPolls: true }), []);
    assert.deepEqual(untouched('connection\n' + poll({ line: 'GET /api/health?x=1 HTTP/1.1' }), { healthPolls: true }), []);
    assert.deepEqual(untouched('connection\n' + poll({ line: 'GET /api/health HTTP/1.0' }), { healthPolls: true }), [], 'HTTP/1.0');
    for (const version of ['HTTP/2.0', 'HTTP/1.2', 'HTTP/0.9', 'HTTP/1', 'http/1.1']) {
      assert.match(untouched('connection\n' + poll({ line: `GET /api/health ${version}` }), { healthPolls: true }).join('\n'), /was sent: expected nothing but header-less/, version);
    }
    for (const wrong of [poll({ header: true }), poll({ line: 'GET /api/state HTTP/1.1' }), poll({ line: 'POST /api/health HTTP/1.1' }), poll({ line: 'GET /api/desktop/proof?nonce=ab HTTP/1.1' }), poll({ line: '\u0016\u0003\u0001\u0002' })]) {
      assert.match(untouched('connection\n' + wrong, { healthPolls: true }).join('\n'), /was sent: expected nothing but header-less GET \/api\/health polls/, wrong);
    }
  });

  it('uses the strict rule at the start (steppedAroundProblems) and the readiness rule at race time (standinAtRaceProblems)', () => {
    const said = 'listening\nconnection\n' + poll();
    const right = { ...goodReport(), loads: ['file:///x/starting.html', 'http://127.0.0.1:34267/'], page: { ...goodReport().page, url: 'http://127.0.0.1:34267/' } };
    assert.match(steppedAroundProblems({ report: right, ex: EX, port: 8123, standin: STANDIN, remaining: [{ pid: 4242 }], output: '', said }).join('\n'), /was sent: expected nothing, observed/);
    assert.deepEqual(standinAtRaceProblems({ report: report(), port: 8123, standin: STANDIN, remaining: [{ pid: 4242 }], output: '', said }), []);
    assert.match(standinAtRaceProblems({ report: report(), port: 8123, standin: STANDIN, remaining: [{ pid: 4242 }], output: '', said: said + poll({ header: true }) }).join('\n'), /was sent: expected nothing but header-less/);
  });

  it('counts the requests a stand-in was sent, and reads a line it cannot parse as a request that is not one', () => {
    assert.deepEqual(standinRequests('connection\n' + poll() + poll({ header: true }) + 'request not json\n'), [{ line: 'GET /api/health HTTP/1.1', header: false }, { line: 'GET /api/health HTTP/1.1', header: true }, { line: 'request not json', header: false }]);
    assert.deepEqual(standinRequests('waiting\nlistening\n'), []);
  });

  it('steps around: the window loaded the app on another loopback port than the stand-in\'s, and the stand-in is untouched', () => {
    const right = { ...goodReport(), loads: ['file:///x/starting.html', 'http://127.0.0.1:34267/'], page: { ...goodReport().page, url: 'http://127.0.0.1:34267/' } };
    const problems = steppedAroundProblems({ report: right, ex: EX, port: 8123, standin: STANDIN, remaining: [{ pid: 4242 }], output: '', said: 'listening\n' });
    assert.ok(!problems.some((p) => p.includes('the origin the window loaded') || p.includes('the stand-in')), problems.join('\n'));
    const same = steppedAroundProblems({ report: { ...right, loads: [`${ORIGIN}/`], page: { ...right.page, url: `${ORIGIN}/` } }, ex: EX, port: 8123, standin: STANDIN, remaining: [{ pid: 4242 }], output: '', said: '' });
    assert.match(same.join('\n'), /the origin the window loaded: expected a loopback address on a port other than 8123/);
  });

  it('at race time: the window ends on the failed page that names the port and no program, and no page of the app was loaded', () => {
    assert.deepEqual(standinAtRaceProblems({ report: report(), port: 8123, standin: STANDIN, remaining: [{ pid: 4242 }], output: '', said: 'listening\nconnection\n' }), []);
    const wrong = { loads: ['file:///x/starting.html', `${ORIGIN}/`], shellPages: [] };
    const problems = standinAtRaceProblems({ report: wrong, port: 8123, standin: STANDIN, remaining: [{ pid: 4242 }], output: '', said: '' }).join('\n');
    assert.match(problems, /pages of 127\.0\.0\.1:8123 the window loaded: expected none/);
    assert.match(problems, /the failed page's reason/);
  });
});

describe('killedShellProblems on Linux', () => {
  // What a supervisor wrote after its shell was killed outright, on Linux: the parent link says the parent is gone, SIGTERM goes to the children (there is no POST /shutdown there), and the worker's exit is logged.
  const LOG = 'start: stop: stdin closed: the parent is gone\nSIGTERM received; shutting down\nstart: stop: the web exited with 143 (59 ms)\nstart: stop: the worker exited with 0 (2215 ms)\nstart: stopped, exit 0\n';

  it('wants the parent gone, the worker ending with 0 under the stop and the orderly exit, where Windows wants the worker to have taken the stop request', () => {
    assert.deepEqual(killedShellProblems(LOG, 'linux'), []);
    assert.match(killedShellProblems(LOG, 'win32').join('\n'), /expected the worker taking the stop request/);
    assert.match(killedShellProblems(LOG.replace('the worker exited with 0', 'the worker exited with 1'), 'linux').join('\n'), /expected the worker ending with 0 under the stop/);
  });

  it('still names a forced end and an own bound that ran out', () => {
    const forced = `${LOG}start: stop: the kill delay (38000 ms) ran out; ending what is left\nstart: stop: the supervisor's own bound ran out\n`;
    assert.equal(killedShellProblems(forced, 'linux').length, 2);
  });
});

describe('fuseProblems names the program', () => {
  it('says AIM.exe for Windows (as before) and the Linux program\'s name for Linux', () => {
    const options = { RunAsNode: 0 };
    assert.match(fuseProblems([49], options, { runAsNode: false })[0], /the fuse RunAsNode of AIM\.exe: expected off, observed on/);
    assert.match(fuseProblems([49], options, { runAsNode: false }, 'aim')[0], /the fuse RunAsNode of aim: expected off/);
  });
});
