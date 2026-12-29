// The judges of the app smoke on Linux (scripts/app-checks.mjs): what they require of the Linux app, each run on a right fact and on each way it can be wrong. The Windows
// expectations are in scripts/app-checks.test.mjs and are unchanged. Pure: no app, no container.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SMOKE_FORMAT, PROBE_KINDS } from '../apps/desktop/src/smoke.ts';
import { SANDBOX_OFF_LINE } from '../apps/desktop/src/texts.ts';
import { NO_TRAY_HOST_LINE, TRAY_HOST_ANSWERED_LINE } from '../apps/desktop/src/tray-host-linux.ts';
import {
  BRIDGE_KEYS, PROGRAM_NAME, appImageProblems, cardsProblems, extractedFolderProblems, SANDBOX_OFF_SWITCHES, SYSTEM_PROGRAMS, appProblems, fuseProblems, isChromiumChild, isUnder, killedShellProblems, leftAfterKillProblems, manifestProblems, markerProblems, processProblems, reportProblems,
  sandboxHelperProblems, sandboxProblems, sandboxRunProblems, sandboxSummary, splitSmokeOutput, toolProblems, trayProblems, unreadableLines, windowProblems,
} from './app-checks.mjs';

const APP = '/tmp/smoke/José Müller app/aim-extracted';
const ROOT = '/tmp/smoke/profiles/main/José Müller';
const TOOLS = `${APP}/resources/aim/tools/linux-x64`;
const ORIGIN = 'http://127.0.0.1:8123';
const EX = { version: '1.19.0', appDir: APP, root: ROOT, origin: ORIGIN, toolsDir: TOOLS, platform: 'linux', systemPrograms: SYSTEM_PROGRAMS };

const hit = (server, path, kind, header, host = '127.0.0.1:1') => ({ server, path, kind, header, host });

/** The shell's file of a right Linux run (the shape the real one has, cut down; the folders are those a packaged app reported under a made profile). */
function goodReport() {
  const data = `${ROOT}/.local/share/AIM`;
  return {
    format: SMOKE_FORMAT,
    pid: 20,
    stage: 'checked',
    app: {
      version: '1.19.0', packaged: true, platform: 'linux', execPath: `${APP}/aim`, resourcesPath: `${APP}/resources`,
      paths: { userData: `${data}/window`, sessionData: `${data}/window`, logs: `${data}/window/logs`, crashDumps: `${data}/window/Crashpad`, temp: `${ROOT}/tmp`, appData: `${ROOT}/.config` },
    },
    loads: ['file:///x/app.asar/static/starting.html?heading=Starting', `${ORIGIN}/`, `${ORIGIN}/settings`],
    shellPages: [{ url: 'file:///x/starting.html', bridge: 'undefined', shown: 'Starting AIM…\nThe first start takes a little longer' }],
    page: {
      url: `${ORIGIN}/`, title: 'Dashboard', stateStatus: 200, serviceOk: true, hasRequire: false, hasProcess: false,
      bridge: { keys: [...BRIDGE_KEYS], version: '1.19.0', platform: 'linux', importFolderNote: null, sandboxOff: false },
      settings: { webPort: 8123, workerPort: 8124, revision: 3 }, frameBridge: 'undefined',
      settingsPush: { before: true, heard: [{ openOnCard: false, revision: 4 }, { openOnCard: true, revision: 5 }], late: 0, restored: true },
      settingsRefused: "Error invoking remote method 'aim:settings:set': Error: AIM refused this call",
      permissions: { geolocation: 'denied', notifications: 'denied', camera: 'denied', microphone: 'denied', 'clipboard-read': 'denied' },
      notificationPermission: 'denied',
      tools: [
        { name: 'ffmpeg', found: true, path: `${TOOLS}/ffmpeg/bin/ffmpeg`, bundled: true, unavailable: false },
        { name: 'ffprobe', found: true, path: `${TOOLS}/ffmpeg/bin/ffprobe`, bundled: true, unavailable: false },
        { name: 'rclone', found: true, path: `${TOOLS}/rclone/rclone`, bundled: true, unavailable: false },
        { name: 'lsblk', found: true, path: '/usr/bin/lsblk', bundled: false, unavailable: false },
        { name: 'udisksctl', found: false, path: null, bundled: false, unavailable: false },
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
    savedSettingsFile: { name: 'aim-settings-2026-12-29.json', bytes: 812 },
    inputs: { delivered: ['f5', 'ctrl+r', 'ctrl+shift+i'], devToolsOpened: false, loadsBefore: 2, loadsAfter: 2, loadStartsBefore: 1, loadStartsAfter: 1 },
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
    assert.equal(isUnder('/tmp/smoke', APP, 'linux'), false);
    assert.equal(isUnder('resources/x', APP, 'linux'), false);
    assert.equal(isUnder(undefined, APP, 'linux'), false);
    assert.equal(isUnder('', APP, 'linux'), false);
  });
});

describe('the folder the runtime extracted the app into', () => {
  const TEMP = '/tmp/José Müller/tmp';
  const HEX = 'f9d71d0a049950dd0d0a4ea20c6cb670';

  it('is a direct child of the run\'s own temp folder named appimage_extracted_ and a hexadecimal number', () => {
    assert.deepEqual(extractedFolderProblems({ appDir: `${TEMP}/appimage_extracted_${HEX}`, tmpdir: TEMP }), []);
    assert.deepEqual(extractedFolderProblems({ appDir: `${TEMP}/appimage_extracted_${HEX}`, tmpdir: `${TEMP}/` }), []);
  });

  it('names a folder that is not inside the run\'s temp folder (another run\'s, the system\'s, the smoke\'s copy of the AppImage), one deeper in it, and its parent', () => {
    for (const appDir of [`/tmp/other/tmp/appimage_extracted_${HEX}`, `/tmp/appimage_extracted_${HEX}`, '/w/dist/desktop-smoke/José Müller app', `${TEMP}/x/appimage_extracted_${HEX}`, TEMP]) {
      const problems = extractedFolderProblems({ appDir, tmpdir: TEMP });
      assert.equal(problems.length, 1, appDir);
      assert.match(problems[0], new RegExp(`^the folder the app runs from: expected a folder named appimage_extracted_<hex> directly inside the run's own temp folder ${TEMP}, observed `), appDir);
    }
  });

  it('names a folder inside the temp folder whose name is not appimage_extracted_ and a hexadecimal number', () => {
    for (const name of ['appimage_extracted_', 'appimage_extracted_xyz', 'appimage_extracted', 'AppImage_extracted_ab', `appimage_extracted_${HEX}.old`, 'aim']) {
      assert.equal(extractedFolderProblems({ appDir: `${TEMP}/${name}`, tmpdir: TEMP }).length, 1, name);
    }
  });
});

describe('the fixture cards the smoke makes', () => {
  it('has nothing to say of a made set (exit 0), whatever it printed', () => {
    assert.deepEqual(cardsProblems({ code: 0, text: 'Built: basic, second-camera\n' }), []);
  });

  it('names the command, the exit code and the last lines it printed when it failed, or did not start', () => {
    const text = ['a', 'b', 'c', 'd', 'e', '', 'perl: error one', 'ExifTool cannot start'].join('\n');
    const problems = cardsProblems({ code: 1, text });
    assert.equal(problems.length, 1);
    assert.equal(problems[0], 'making the fixture cards (node scripts/make-fixture-cards.mjs): expected exit 0, observed exit 1; its last output lines: ["c","d","e","perl: error one","ExifTool cannot start"]');
    assert.match(cardsProblems({ code: 1, text: '' })[0], /its last output lines: none printed$/);
  });
});

describe('the AppImage the shell says it runs from', () => {
  it('is the very file the run started, as the shell\'s own environment says (the variable APPIMAGE)', () => {
    assert.deepEqual(appImageProblems({ pid: 11, appImage: '/w/app/AIM.AppImage' }, '/w/app/AIM.AppImage'), []);
    assert.deepEqual(appImageProblems({ pid: 11, appImage: '/w/other/AIM.AppImage' }, '/w/app/AIM.AppImage'), ['APPIMAGE in the environment of the shell (pid 11): expected /w/app/AIM.AppImage, observed /w/other/AIM.AppImage']);
    assert.deepEqual(appImageProblems({ pid: 11, appImage: undefined }, '/w/app/AIM.AppImage'), ['APPIMAGE in the environment of the shell (pid 11): expected /w/app/AIM.AppImage, observed not set']);
  });
});

describe('appProblems on Linux', () => {
  const home = `${ROOT}/.local/share/AIM`;
  const app = () => ({ ...goodReport().app, paths: { ...goodReport().app.paths, home: ROOT, pictures: `${ROOT}/Pictures` }, platform: 'linux', userData: home });

  it("has nothing to say when the program is aim in the app's folder and every folder of Electron's is in the profile", () => {
    assert.deepEqual(appProblems(app(), EX), []);
  });

  it("names a program that is not aim in the app's folder (case matters on Linux), and each folder that is outside the profile", () => {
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
  const system = (name, over = {}) => ({ name, found: true, path: `/usr/bin/${name}`, bundled: false, unavailable: false, ...over });
  const places = { appDir: APP, toolsDir: TOOLS, platform: 'linux', systemPrograms: SYSTEM_PROGRAMS };

  it('names the programs of the system the card readers use, and no other', () => {
    assert.deepEqual(SYSTEM_PROGRAMS, ['lsblk', 'blkid', 'mount', 'umount', 'blockdev', 'udisksctl']);
  });

  it('accepts the bundled tools inside the tools folder and a program of the system found outside the app', () => {
    assert.deepEqual(toolProblems([tool('ffmpeg'), tool('ffprobe'), tool('rclone'), system('lsblk'), system('mount')], places), []);
  });

  it('accepts a program of the system that the system lacks, and names a bundled tool that is missing', () => {
    assert.deepEqual(toolProblems([tool('ffmpeg'), tool('ffprobe'), tool('rclone'), system('udisksctl', { found: false, path: null })], places), []);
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
  it('has nothing to say of a right Linux file, whose renderer lists no sandboxed metric (Electron has it on Windows and macOS only: the sandbox is proved from outside)', () => {
    assert.deepEqual(reportProblems(goodReport(), EX), []);
  });

  it('wants the app to list a renderer at all', () => {
    const none = goodReport();
    none.processes = [{ pid: 20, type: 'Browser' }];
    assert.deepEqual(reportProblems(none, EX), ['the renderer process: expected one listed by the app, observed none']);
  });

  it('still demands the sandboxed metric of a Windows run', () => {
    assert.match(reportProblems(goodReport(), { ...EX, platform: 'win32' }).join('\n'), /the renderer process: expected sandboxed, observed \[null\]/);
  });

  it('wants the bridge to say linux', () => {
    const wrong = goodReport();
    wrong.page.bridge.platform = 'win32';
    assert.match(reportProblems(wrong, EX).join('\n'), /the bridge's information: expected version 1\.19\.0, platform linux, observed .*"platform":"win32"/);
  });
});

describe('processProblems and windowProblems on Linux', () => {
  const SECRET_ROW = { holdsSecretVariable: true, secretInVariables: ['AIM_DESKTOP_SECRET'], secretInCommandLine: false, readable: true, error: undefined };
  const NO_SECRET = { holdsSecretVariable: false, secretInVariables: [], secretInCommandLine: false, readable: true, error: undefined };
  const RUNTIME = '/tmp/smoke/José Müller app/AIM-1.19.0-x86_64.AppImage';
  const tree = [
    { pid: 10, ppid: 7, name: 'AIM-1.19.0-x86_' },
    { pid: 20, ppid: 10, name: 'aim' },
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
      { pid: 10, name: 'AIM-1.19.0-x86_', path: RUNTIME, commandLine: RUNTIME, ...NO_SECRET },
      row(20, 'aim', 'aim', `${APP}/aim`),
      row(124, 'MainThread', 'resources/aim/node/bin/node', 'node start.mjs', SECRET_ROW),
      row(144, 'MainThread', 'resources/aim/node/bin/node', 'node worker.mjs'),
      row(145, 'next-server (v1', 'resources/aim/node/bin/node', 'next-server (v16.4.5)', SECRET_ROW),
      row(169, 'aim', 'aim', `${APP}/aim --type=renderer`),
    ],
    ...over,
  });
  const check = (over) => processProblems({ tree, inspection: over ?? inspection(), appDir: APP, roles: { supervisorPid: 124, webPid: 145 }, platform: 'linux', runtime: { pid: 10, file: RUNTIME } });

  it("has nothing to say when every program is the app's (or the AppImage runtime that started it), the secret is in the supervisor and the web only, and no line holds it", () => {
    assert.deepEqual(check(), []);
  });

  it("names a program outside the app's folder, a secret in a worker, and a command line that holds the secret", () => {
    const wrong = inspection();
    wrong.processes[3] = row(144, 'MainThread', 'resources/aim/node/bin/node', 'node worker.mjs', { ...SECRET_ROW, secretInCommandLine: true });
    wrong.processes[1] = { ...wrong.processes[1], path: '/usr/bin/aim' };
    const problems = check(wrong).join('\n');
    assert.match(problems, /the program of aim \(pid 20\): expected inside .*, observed \/usr\/bin\/aim/);
    assert.match(problems, /AIM_DESKTOP_SECRET in the environment of MainThread \(pid 144\): expected not set, observed set/);
    assert.match(problems, /the command line of MainThread \(pid 144\): expected no secret in it/);
  });

  it('wants the runtime process to be the very AppImage the run started, and no other program outside the app', () => {
    const wrong = inspection();
    wrong.processes[0] = { ...wrong.processes[0], path: '/usr/bin/other' };
    assert.match(check(wrong).join('\n'), /the program of AIM-1\.19\.0-x86_ \(pid 10\), taken for the AppImage runtime: expected .*AIM-1\.19\.0-x86_64\.AppImage, observed \/usr\/bin\/other/);
  });

  it('wants the runtime not to hold the secret', () => {
    const wrong = inspection();
    wrong.processes[0] = { ...wrong.processes[0], ...SECRET_ROW };
    assert.match(check(wrong).join('\n'), /AIM_DESKTOP_SECRET in the environment of AIM-1\.19\.0-x86_ \(pid 10\): expected not set, observed set/);
  });

  // What the kernel gives for a process whose environment may not be read: its program link may not be read either (the same ptrace rule), so the path is empty.
  const EACCES = 'environ: EACCES, exe: EACCES';
  const unreadable = (pid, name, commandLine, over = {}) => ({ ...row(pid, name, 'aim', commandLine), path: '', readable: false, error: EACCES, ...over });

  it("accepts a Chromium child (--type=) whose environment and program the system would not let the script read, judging it by its command line only", () => {
    const kid = inspection();
    kid.processes[5] = unreadable(169, 'aim', `${APP}/aim --type=renderer`);
    assert.deepEqual(check(kid), []);
    assert.deepEqual(unreadableLines(kid), [`aim(169): ${EACCES}`]);
  });

  it('still names an unreadable Chromium child whose command line was not read or holds the secret', () => {
    const secret = inspection();
    secret.processes[5] = unreadable(169, 'aim', `${APP}/aim --type=renderer --token=<secret>`, { secretInCommandLine: true });
    assert.match(check(secret).join('\n'), /the command line of aim \(pid 169\): expected no secret in it, observed it holds the secret/);
    const unseen = inspection();
    unseen.processes[5] = unreadable(169, 'aim', '');
    assert.match(check(unseen).join('\n'), /the command line of aim \(pid 169\): expected one that could be read/);
  });

  it('names any other program that is unreadable, its program path included', () => {
    const node = inspection();
    node.processes[3] = unreadable(144, 'MainThread', 'node worker.mjs');
    const problems = check(node).join('\n');
    assert.match(problems, /the program of MainThread \(pid 144\): expected inside .*, observed \(unreadable\)/);
    assert.match(problems, /the environment of MainThread \(pid 144\): expected to be readable, observed environ: EACCES, exe: EACCES/);
  });

  it('knows a Chromium child by its --type= word', () => {
    assert.equal(isChromiumChild('/x/aim --type=zygote --no-zygote-sandbox'), true);
    assert.equal(isChromiumChild('/x/aim'), false);
    assert.equal(isChromiumChild('node a --typewriter'), false);
  });

  it("wants the app's own window visible, by the program's name aim, and names a window of any other program of the tree", () => {
    const window = { pid: 20, className: 'aim', title: 'Dashboard · AIM' };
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

  it("does not take Seccomp: 2 for a proof: a renderer with the main program's user namespace, one process id and no filter more fails each of its three signs", () => {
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
    assert.match(sandboxProblems({ inspection: blind, mainPid: 20 }).join('\n'), /the status of the main program \(pid 20\): expected it to be readable, observed none/);
    const noNamespace = rightTree();
    noNamespace.processes[0] = row(20, '/app/aim', { userNamespace: undefined });
    assert.match(sandboxProblems({ inspection: noNamespace, mainPid: 20 }).join('\n'), /the user namespace of the main program: expected readable, observed unreadable/);
  });

  it("names every switch that turns a sandbox off in any command line, and any variable that names a sandbox, and lets Chromium's own --no-zygote-sandbox be", () => {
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

describe('sandboxRunProblems: what the run says of the sandbox must be what its profile makes it', () => {
  const on = (over = {}) => ({ expected: 'on', sandboxOff: false, shellCommandLine: '/tmp/x/aim', output: 'aim: something else', ...over });
  const off = (over = {}) => ({ expected: 'off', sandboxOff: true, shellCommandLine: '/tmp/x/aim --no-sandbox', output: `aim: ${SANDBOX_OFF_LINE}`, ...over });

  it('has nothing to say of a right run with the sandbox on, and of a right run with it off', () => {
    assert.deepEqual(sandboxRunProblems(on()), []);
    assert.deepEqual(sandboxRunProblems(off()), []);
  });

  it("names a page that says the sandbox is off in the run that must have it on, with both the run's expectation and what the page said", () => {
    const problems = sandboxRunProblems(on({ sandboxOff: true }));
    assert.equal(problems.length, 1, problems.join('\n'));
    assert.match(problems[0], /the sandbox of the run with the sandbox on: expected the page's bridge to say sandboxOff false, observed sandboxOff true/);
  });

  it("names a page that says the sandbox is on in the run that must have it off, with both the run's expectation and what the page said", () => {
    const problems = sandboxRunProblems(off({ sandboxOff: false }));
    assert.equal(problems.length, 1, problems.join('\n'));
    assert.match(problems[0], /the sandbox of the run with the sandbox off: expected the page's bridge to say sandboxOff true, observed sandboxOff false/);
  });

  it('names a page with no answer at all (no boolean), as that', () => {
    assert.match(sandboxRunProblems(on({ sandboxOff: undefined })).join('\n'), /expected the page's bridge to say sandboxOff false, observed none \(undefined\)/);
  });

  it("names --no-sandbox on the shell's command line in the run that has the sandbox on, and its absence in the run that has it off", () => {
    assert.match(sandboxRunProblems(on({ shellCommandLine: '/tmp/x/aim --no-sandbox' })).join('\n'), /the shell's command line in the run with the sandbox on: expected no --no-sandbox, observed .*--no-sandbox/);
    assert.match(sandboxRunProblems(off({ shellCommandLine: '/tmp/x/aim' })).join('\n'), /the shell's command line in the run with the sandbox off: expected --no-sandbox \(the launcher adds it where the system lets no user namespace be made\), observed none/);
  });

  it("wants the sandbox-off line in the shell's output in the run with it off, and none in the run with it on", () => {
    assert.match(sandboxRunProblems(off({ output: 'aim: nothing' })).join('\n'), new RegExp(`the shell's output in the run with the sandbox off: expected the line "${SANDBOX_OFF_LINE}"`));
    assert.match(sandboxRunProblems(on({ output: `aim: ${SANDBOX_OFF_LINE}` })).join('\n'), new RegExp(`the shell's output in the run with the sandbox on: expected no line "${SANDBOX_OFF_LINE}"`));
  });

  it('says every one of the findings of a run that is wrong in all three ways', () => {
    assert.equal(sandboxRunProblems(on({ sandboxOff: true, shellCommandLine: '/tmp/x/aim --no-sandbox', output: SANDBOX_OFF_LINE })).length, 3);
  });
});

describe('trayProblems: the tray the shell made, or no tray host, and the line it said', () => {
  it('has nothing to say when the tray was made and the shell said a tray host answered', () => {
    assert.deepEqual(trayProblems({ tray: 'made', output: `x\n${TRAY_HOST_ANSWERED_LINE}\ny` }), []);
  });

  it('has nothing to say when there was no tray host and the shell said so', () => {
    assert.deepEqual(trayProblems({ tray: 'no tray host', output: `${NO_TRAY_HOST_LINE}` }), []);
  });

  it("names a file with no tray fact, and one with a value that is neither of the two, as what it observed", () => {
    assert.match(trayProblems({ tray: undefined, output: NO_TRAY_HOST_LINE }).join('\n'), /the tray the shell reports: expected "made" or "no tray host", observed undefined/);
    assert.match(trayProblems({ tray: 'shown', output: NO_TRAY_HOST_LINE }).join('\n'), /expected "made" or "no tray host", observed "shown"/);
  });

  it('names a tray that was made while the shell said no tray host answered, and the other way round', () => {
    assert.match(trayProblems({ tray: 'made', output: NO_TRAY_HOST_LINE }).join('\n'), new RegExp(`the shell's line about the tray host: expected "${TRAY_HOST_ANSWERED_LINE}" \\(the file says the tray was made\\), observed .*no tray host`));
    assert.match(trayProblems({ tray: 'no tray host', output: TRAY_HOST_ANSWERED_LINE }).join('\n'), new RegExp(`the shell's line about the tray host: expected "${NO_TRAY_HOST_LINE}" \\(the file says there was no tray host\\)`));
  });

  it('names a shell that said neither line', () => {
    assert.match(trayProblems({ tray: 'made', output: 'nothing' }).join('\n'), /the shell's line about the tray host: expected/);
  });
});

describe('markerProblems: a program of the fakes folder that was started is a failure that names it and its arguments', () => {
  it('has nothing to say when no fake left a marker', () => {
    assert.deepEqual(markerProblems([]), []);
  });

  it('names each program that was started, how many times, and the arguments of its first start', () => {
    const problems = markerProblems([
      { program: 'gphoto2', lines: ['gphoto2 --auto-detect', 'gphoto2 --list-files'] },
      { program: 'perl', lines: ['perl -e 1'] },
    ]);
    assert.equal(problems.length, 2);
    assert.match(problems[0], /^the program gphoto2 of the fakes folder was started by the app: expected none of the four to be started, observed 2 starts, the first with the arguments "--auto-detect"$/);
    assert.match(problems[1], /^the program perl of the fakes folder was started by the app: expected none of the four to be started, observed 1 start, the first with the arguments "-e 1"$/);
  });

  it('says a start with no arguments as that', () => {
    assert.match(markerProblems([{ program: 'exiftool', lines: ['exiftool'] }])[0], /the first with no arguments$/);
  });
});

describe('leftAfterKillProblems: a process of the tree that still runs when the 30 seconds after the kill are over', () => {
  it('has nothing to say when nothing is left', () => {
    assert.deepEqual(leftAfterKillProblems({ left: [], seconds: 30 }), []);
  });

  it('names each process left with its pid and its program, and the time that was allowed', () => {
    const problems = leftAfterKillProblems({ left: [{ pid: 321, name: 'node' }, { pid: 77, name: 'aim' }], seconds: 30 });
    assert.deepEqual(problems, [
      'process 321 (node) of the app is still running 30 s after the shell was killed: expected every process of the app gone, the AppImage runtime included',
      'process 77 (aim) of the app is still running 30 s after the shell was killed: expected every process of the app gone, the AppImage runtime included',
    ]);
  });
});

describe('splitSmokeOutput on Linux', () => {
  const DBUS = '[33:1126/130445.586651:ERROR:dbus/bus.cc:406] Failed to connect to the bus: Failed to connect to socket /run/dbus/system_bus_socket: No such file or directory';
  const METHOD = '[76:1126/130446.088956:ERROR:dbus/object_proxy.cc:589] Failed to call method: org.freedesktop.DBus.NameHasOwner: object_path= /org/freedesktop/DBus: unknown error type: ';
  const SMOKE = "aim smoke: AIM_DESKTOP_SMOKE is set: this run writes /x/shell.json and opens no link of the page in the system's browser";

  it("counts the lines of Chromium's dbus sources as the engine's and leaves the smoke line alone", () => {
    const split = splitSmokeOutput([DBUS, SMOKE, METHOD, DBUS].join('\n'), 'linux');
    assert.equal(split.engineLines.length, 3);
    assert.deepEqual(split.smokeLines, [SMOKE]);
    assert.equal(split.output, '');
  });

  it("reads any other line of Chromium's as the app's output on Linux, as every line of its own is on Windows", () => {
    const other = '[33:1126/130445.5:ERROR:gpu/command_buffer/service/x.cc:1] something broke';
    const split = splitSmokeOutput([DBUS, other, 'boom'].join('\n'), 'linux');
    assert.equal(split.engineLines.length, 1);
    assert.equal(split.output, `${other}\nboom`);
    assert.deepEqual(splitSmokeOutput(other, 'win32').engineLines, [other]);
  });
});

describe('killedShellProblems on Linux', () => {
  // What a supervisor wrote after its shell was killed outright, on Linux: the parent link says the parent is gone, SIGTERM goes to the children, and the worker's exit is logged.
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
  it("says AIM.exe for Windows (as before) and the Linux program's name for Linux", () => {
    const options = { RunAsNode: 0 };
    assert.match(fuseProblems([49], options, { runAsNode: false })[0], /the fuse RunAsNode of AIM\.exe: expected off, observed on/);
    assert.match(fuseProblems([49], options, { runAsNode: false }, 'aim')[0], /the fuse RunAsNode of aim: expected off/);
  });
});

describe('manifestProblems names the folder it compares', () => {
  const before = new Map([['a', '1:1'], ['b', '1:1']]);

  it('says the read-only app folder as before, and any other folder it is given: the extracted app of the Linux run', () => {
    assert.equal(manifestProblems(before, new Map([['a', '1:1'], ['b', '1:2']]))[0], 'the read-only app folder: expected nothing changed, observed 1, for example b');
    assert.equal(manifestProblems(before, new Map([['a', '1:1'], ['b', '1:2']]), 'the extracted app folder')[0], 'the extracted app folder: expected nothing changed, observed 1, for example b');
    assert.match(manifestProblems(new Map(), new Map(), 'the extracted app folder')[0], /^the extracted app folder: expected a manifest of its files, observed none/);
  });
});
