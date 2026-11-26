// The Linux readers of the app smoke (scripts/app-inspect.mjs, Task 232): what /proc and the X server say about the processes and the windows of the app under test, read the way the
// Windows inspection answers. The texts below are the real ones a packaged app printed under Xvfb in a container (kernel 6.6), cut to the lines the reader uses; the real /proc is read
// by the last case, on Linux only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { describe, it } from 'node:test';
import {
  SECRET_MASK, SECRET_VARIABLE, decodeXString, inspectLinux, inspectLinuxProcess, isViewable, linuxIo, linuxProcessesUnder, linuxWindows, parseEnviron, parseProcStatus, parseWindowIds, parseWindowProperties, xProgram,
} from './app-inspect.mjs';

const RENDERER_STATUS = 'Name:\taim\nState:\tS (sleeping)\nPPid:\t30\nUid:\t1000\t1000\t1000\t1000\nNSpid:\t169\t17\t1\nNoNewPrivs:\t1\nSeccomp:\t2\nSeccomp_filters:\t3\n';
const SUPERVISOR_STATUS = 'Name:\tMainThread\nState:\tS (sleeping)\nPPid:\t20\nNSpid:\t124\nNoNewPrivs:\t1\nSeccomp:\t2\nSeccomp_filters:\t2\n';
const WINDOW_TREE = `
xwininfo: Window id: 0x50d (the root window) (has no name)

  Root window id: 0x50d (the root window) (has no name)
  Parent window id: 0x0 (none)
     6 children:
     0x400007 (has no name): ()  1x1+-1+-1  +-1+-1
     0x400002 "aim": ("aim" "Aim")  16x16+0+0  +0+0
        1 child:
        0x400003 (has no name): ()  1x1+-1+-1  +-1+-1
     0x200002 " (failure in conversion from UTF8_STRING to ANSI_X3.4-1968)": ("aim" "aim")  1279x799+0+0  +0+0
     0x200004 (has no name): ()  1x1+0+0  +0+0
     0x400001 "aim": ("aim" "Aim")  10x10+10+10  +10+10
     0x200000 "Chromium clipboard": ()  10x10+-100+-100  +-100+-100
`;
const MAIN_WINDOW_PROPERTIES = '_NET_WM_PID(CARDINAL) = 20\n_NET_WM_NAME(UTF8_STRING) = "Dashboard \\302\\267 AIM"\nWM_NAME(UTF8_STRING) = "Dashboard \\267 AIM"\nWM_CLASS(STRING) = "aim", "aim"\n';
const SMALL_WINDOW_PROPERTIES = '_NET_WM_PID(CARDINAL) = 20\n_NET_WM_NAME(UTF8_STRING) = "aim"\nWM_NAME(STRING) = "aim"\nWM_CLASS(STRING) = "aim", "Aim"\n';
const NO_PROPERTIES = '_NET_WM_PID:  not found.\n_NET_WM_NAME:  not found.\nWM_NAME:  not found.\nWM_CLASS:  not found.\n';
const CLIPBOARD_PROPERTIES = '_NET_WM_PID:  not found.\n_NET_WM_NAME:  not found.\nWM_NAME(STRING) = "Chromium clipboard"\nWM_CLASS:  not found.\n';

describe('parseProcStatus', () => {
  it('reads a renderer: its name, its state, its parent, the process ids of its namespaces and the seccomp filters it runs under', () => {
    assert.deepEqual(parseProcStatus(RENDERER_STATUS), { name: 'aim', state: 'S', ppid: 30, nspid: [169, 17, 1], noNewPrivs: 1, seccomp: 2, seccompFilters: 3 });
  });

  it('reads the number of filters as undefined on a kernel that prints no such line, and a zombie by its state letter', () => {
    const old = parseProcStatus('Name:\tx\nState:\tZ (zombie)\nPPid:\t1\nNSpid:\t5\nSeccomp:\t0\n');
    assert.equal(old.seccompFilters, undefined);
    assert.equal(old.state, 'Z');
    assert.deepEqual(old.nspid, [5]);
  });

  it('reads nothing from text that is not a status', () => {
    assert.deepEqual(parseProcStatus(''), { name: '', state: '', ppid: undefined, nspid: [], noNewPrivs: undefined, seccomp: undefined, seccompFilters: undefined });
  });
});

describe('parseEnviron', () => {
  it('splits the NUL-separated block into names and values, keeps an equals sign inside a value, and drops an entry that has no name', () => {
    assert.deepEqual(parseEnviron('A=1\0B=x=y\0=bad\0noequals\0C=\0'), [['A', '1'], ['B', 'x=y'], ['C', '']]);
  });
});

describe('the text of X properties', () => {
  it('decodes the bytes xprop prints in octal as UTF-8, and its escaped quote and backslash', () => {
    assert.equal(decodeXString('Dashboard \\302\\267 AIM'), 'Dashboard · AIM');
    assert.equal(decodeXString('say \\"hi\\" \\\\ ok'), 'say "hi" \\ ok');
    assert.equal(decodeXString('José'), 'José');
  });

  it('lists the ids of the windows below the root, at every depth, and none of the root\'s own lines', () => {
    assert.deepEqual(parseWindowIds(WINDOW_TREE), ['0x400007', '0x400002', '0x400003', '0x200002', '0x200004', '0x400001', '0x200000']);
  });

  it('reads the pid, the title (the UTF-8 one first) and the class of a window, and nothing of a window that has none', () => {
    assert.deepEqual(parseWindowProperties(MAIN_WINDOW_PROPERTIES), { pid: 20, title: 'Dashboard · AIM', className: 'aim' });
    assert.deepEqual(parseWindowProperties(SMALL_WINDOW_PROPERTIES), { pid: 20, title: 'aim', className: 'Aim' });
    assert.deepEqual(parseWindowProperties(NO_PROPERTIES), { pid: undefined, title: undefined, className: undefined });
    assert.deepEqual(parseWindowProperties(CLIPBOARD_PROPERTIES), { pid: undefined, title: 'Chromium clipboard', className: undefined });
  });

  it('says a window is visible only when it and its parents are mapped', () => {
    assert.equal(isViewable('xwininfo: Window id: 0x1 "x"\n  Map State: IsViewable\n'), true);
    assert.equal(isViewable('  Map State: IsUnMapped\n'), false);
    assert.equal(isViewable('  Map State: IsUnviewable\n'), false);
  });

  it('finds an X program in the usual folders and says where it looked when it is in none', () => {
    assert.equal(xProgram('xprop', (file) => file === '/usr/bin/xprop'), '/usr/bin/xprop');
    assert.throws(() => xProgram('xprop', () => false), /xprop was not found in \/usr\/bin, \/usr\/local\/bin, \/bin/);
  });
});

/** A fake /proc and X server: `files` maps a path to its text (or an Error), `links` a path to its target; `windows` maps a window id to what xprop and xwininfo say. */
function fakeIo({ files = {}, links = {}, dirs = {}, windows = {} } = {}) {
  const calls = [];
  const failure = (file) => Object.assign(new Error(`ENOENT ${file}`), { code: 'ENOENT' });
  return {
    calls,
    readFile: (file) => (typeof files[file] === 'string' ? Promise.resolve(files[file]) : Promise.reject(files[file] ?? failure(file))),
    readlink: (file) => (typeof links[file] === 'string' ? Promise.resolve(links[file]) : Promise.reject(links[file] ?? failure(file))),
    readdir: (dir) => (dirs[dir] === undefined ? Promise.reject(failure(dir)) : Promise.resolve(dirs[dir])),
    run: (file, args, env) => {
      calls.push({ file, args, env });
      if (args[0] === '-root') return Promise.resolve(WINDOW_TREE);
      const window = windows[args[1]] ?? { properties: NO_PROPERTIES, map: 'IsUnMapped' };
      return Promise.resolve(file.endsWith('xprop') ? window.properties : `xwininfo: Window id: ${args[1]}\n  Map State: ${window.map}\n`);
    },
  };
}

const SECRET = 'a-secret-the-test-made-up';
/** The files of the processes of a small app: the supervisor (holds the secret), a worker (does not, but has it in its command line and a copy), and the shell's renderer. */
const appFiles = () => ({
  files: {
    '/proc/124/status': SUPERVISOR_STATUS,
    '/proc/124/cmdline': '/app/node\0/app/start.mjs\0',
    '/proc/124/environ': `PATH=/x\0AIM_DESKTOP_SECRET=${SECRET}\0`,
    '/proc/144/status': 'Name:\tMainThread\nState:\tS (sleeping)\nPPid:\t124\nNSpid:\t144\n',
    '/proc/144/cmdline': `/app/node\0/app/worker.mjs\0${SECRET}\0`,
    '/proc/144/environ': `PATH=/x\0COPY=${SECRET}\0`,
    '/proc/169/status': RENDERER_STATUS,
    '/proc/169/cmdline': '/app/aim\0--type=renderer\0',
    '/proc/169/environ': 'PATH=/x\0ELECTRON_DISABLE_SANDBOX=1\0',
  },
  links: {
    '/proc/124/exe': '/app/node',
    '/proc/124/ns/user': 'user:[1]',
    '/proc/144/exe': '/app/node',
    '/proc/144/ns/user': 'user:[1]',
    '/proc/169/exe': '/app/aim (deleted)',
    '/proc/169/ns/user': 'user:[2]',
  },
});

describe('inspectLinuxProcess', () => {
  it('reads a process: its program, its command line, whether it holds the secret variable, and the Linux fields', async () => {
    const row = await inspectLinuxProcess({ pid: 124, secret: SECRET, io: fakeIo(appFiles()) });
    assert.deepEqual({ ...row }, {
      pid: 124,
      name: 'MainThread',
      path: '/app/node',
      commandLine: '/app/node /app/start.mjs',
      ppid: 20,
      state: 'S',
      userNamespace: 'user:[1]',
      nspid: [124],
      seccomp: 2,
      seccompFilters: 2,
      readable: true,
      error: undefined,
      holdsSecretVariable: true,
      secretInVariables: ['AIM_DESKTOP_SECRET'],
      sandboxVariables: [],
      secretInCommandLine: false,
    });
  });

  it('masks the secret in a command line that held it, finds it copied into another variable, and never returns the value', async () => {
    const row = await inspectLinuxProcess({ pid: 144, secret: SECRET, io: fakeIo(appFiles()) });
    assert.equal(row.secretInCommandLine, true);
    assert.ok(row.commandLine.endsWith(SECRET_MASK), row.commandLine);
    assert.deepEqual(row.secretInVariables, ['COPY']);
    assert.equal(row.holdsSecretVariable, false);
    assert.ok(!JSON.stringify(row).includes(SECRET), 'the row holds the secret');
  });

  it('names a variable that speaks of a sandbox, and takes " (deleted)" off a program that was replaced', async () => {
    const row = await inspectLinuxProcess({ pid: 169, secret: SECRET, io: fakeIo(appFiles()) });
    assert.deepEqual(row.sandboxVariables, ['ELECTRON_DISABLE_SANDBOX']);
    assert.equal(row.path, '/app/aim');
    assert.deepEqual(row.nspid, [169, 17, 1]);
    assert.equal(row.seccompFilters, 3);
  });

  it('says what the system answered when the environment cannot be read, and for the program too', async () => {
    const files = appFiles();
    files.files['/proc/169/environ'] = Object.assign(new Error('denied'), { code: 'EACCES' });
    delete files.links['/proc/169/exe'];
    const row = await inspectLinuxProcess({ pid: 169, secret: SECRET, io: fakeIo(files) });
    assert.equal(row.readable, false);
    assert.equal(row.error, 'environ: EACCES, exe: ENOENT');
    assert.equal(row.path, '');
    assert.equal(row.holdsSecretVariable, false);
  });

  it('answers a process that ended with no name, no program and the reason', async () => {
    const row = await inspectLinuxProcess({ pid: 999, secret: SECRET, io: fakeIo() });
    assert.equal(row.name, '');
    assert.equal(row.path, '');
    assert.equal(row.readable, false);
    assert.match(row.error, /^environ: ENOENT/);
  });
});

describe('linuxWindows', () => {
  const windows = {
    '0x400007': { properties: NO_PROPERTIES, map: 'IsUnMapped' },
    '0x400002': { properties: SMALL_WINDOW_PROPERTIES, map: 'IsUnMapped' },
    '0x400003': { properties: NO_PROPERTIES, map: 'IsUnviewable' },
    '0x200002': { properties: MAIN_WINDOW_PROPERTIES, map: 'IsViewable' },
    '0x200004': { properties: NO_PROPERTIES, map: 'IsUnMapped' },
    '0x400001': { properties: SMALL_WINDOW_PROPERTIES, map: 'IsUnMapped' },
    '0x200000': { properties: CLIPBOARD_PROPERTIES, map: 'IsUnMapped' },
  };

  it('lists the one window of the app that is mapped, with its title read as UTF-8, and not the unmapped small windows of the same program', async () => {
    const found = await linuxWindows({ pids: [20, 124], io: fakeIo({ windows }), env: { DISPLAY: ':99' }, exists: () => true });
    assert.deepEqual(found, [{ pid: 20, className: 'aim', title: 'Dashboard · AIM' }]);
  });

  it('asks in a UTF-8 locale, on the display of the environment, with the programs by absolute path, and asks the map state of the windows of the processes asked about only', async () => {
    const io = fakeIo({ windows });
    await linuxWindows({ pids: [20], io, env: { DISPLAY: ':99', LANG: 'C' }, exists: () => true });
    assert.ok(io.calls.every((call) => call.file.startsWith('/usr/bin/') && call.env.LC_ALL === 'C.UTF-8' && call.env.DISPLAY === ':99'));
    const mapAsked = io.calls.filter((call) => call.file.endsWith('xwininfo') && call.args[0] === '-id').map((call) => call.args[1]);
    assert.deepEqual(mapAsked.toSorted(), ['0x200002', '0x400001', '0x400002']);
  });

  it('lists none of a window of another program, whatever it shows', async () => {
    assert.deepEqual(await linuxWindows({ pids: [4242], io: fakeIo({ windows }), env: { DISPLAY: ':99' }, exists: () => true }), []);
  });

  it('rejects when there is no display to ask, and when the X programs are not installed', async () => {
    await assert.rejects(linuxWindows({ pids: [20], io: fakeIo({ windows }), env: {}, exists: () => true }), /DISPLAY is not set/);
    await assert.rejects(linuxWindows({ pids: [20], io: fakeIo({ windows }), env: { DISPLAY: ':1' }, exists: () => false }), /xwininfo was not found/);
  });
});

describe('inspectLinux', () => {
  it('takes the secret from the supervisor\'s environment and answers with the processes and the windows, in the shape the Windows inspection has', async () => {
    const io = fakeIo({ ...appFiles(), windows: { '0x200002': { properties: MAIN_WINDOW_PROPERTIES.replace('= 20', '= 169'), map: 'IsViewable' } } });
    const answer = await inspectLinux({ env: { DISPLAY: ':1' }, pids: [124, 144, 169], supervisor: 124, io, exists: () => true });
    assert.equal(answer.secretFound, true);
    assert.deepEqual(answer.processes.map((p) => [p.pid, p.holdsSecretVariable, p.secretInCommandLine, p.secretInVariables]), [[124, true, false, ['AIM_DESKTOP_SECRET']], [144, false, true, ['COPY']], [169, false, false, []]]);
    assert.deepEqual(answer.windows, [{ pid: 169, className: 'aim', title: 'Dashboard · AIM' }]);
    assert.ok(!JSON.stringify(answer).includes(SECRET), 'the answer holds the secret');
  });

  it('says no secret was found when the supervisor\'s environment cannot be read', async () => {
    const io = { ...fakeIo(), run: () => Promise.resolve('') };
    const answer = await inspectLinux({ env: { DISPLAY: ':1' }, pids: [124], supervisor: 124, io, exists: () => true });
    assert.equal(answer.secretFound, false);
  });

  it('refuses a pid that is not a positive whole number', async () => {
    await assert.rejects(inspectLinux({ pids: [1, 'x'], supervisor: 1, io: fakeIo() }), /not a process id/);
    await assert.rejects(inspectLinux({ pids: [1], supervisor: 0, io: fakeIo() }), /not a process id/);
  });
});

describe('linuxProcessesUnder', () => {
  /** The text of /proc/<pid>/stat: the name may hold spaces and parentheses, and the creation time is the 22nd field. */
  const stat = (pid, state, started) => `${pid} (a b) ${state} 1 ${pid} ${pid} 0 -1 4194560 100 0 0 0 1 1 0 0 20 0 1 0 ${started} 1000 100 18446744073709551615`;
  const io = fakeIo({
    dirs: { '/proc': ['1', '7', '8', '9', 'self', 'cpuinfo'] },
    links: { '/proc/1/exe': '/w/dist/desktop-smoke/app/aim', '/proc/7/exe': '/w/dist/desktop-smoke-other/x', '/proc/8/exe': '/w/dist/desktop-smoke/app/node (deleted)', '/proc/9/exe': '/w/dist/desktop-smoke/app/aim' },
    files: {
      '/proc/1/status': 'Name:\taim\nState:\tS (sleeping)\n', '/proc/7/status': 'Name:\tx\nState:\tS (sleeping)\n', '/proc/8/status': 'Name:\tnode\nState:\tR (running)\n', '/proc/9/status': 'Name:\taim\nState:\tZ (zombie)\n',
      '/proc/1/stat': stat(1, 'S', 4242), '/proc/7/stat': stat(7, 'S', 1), '/proc/8/stat': stat(8, 'R', 777), '/proc/9/stat': stat(9, 'Z', 5),
    },
  });

  it('lists the programs whose exe link lies under the folder (a folder with the same start is not under it), a replaced program too, and no zombie', async () => {
    assert.deepEqual(await linuxProcessesUnder({ folder: '/w/dist/desktop-smoke', io }), [
      { pid: 1, name: 'aim', path: '/w/dist/desktop-smoke/app/aim', started: '4242' },
      { pid: 8, name: 'node', path: '/w/dist/desktop-smoke/app/node', started: '777' },
    ]);
  });

  it('is the same for a folder written with its trailing slash', async () => {
    assert.deepEqual((await linuxProcessesUnder({ folder: '/w/dist/desktop-smoke/', io })).map((p) => p.pid), [1, 8]);
  });
});

describe('the real /proc', () => {
  it('reads the environment, the program and the user namespace of a child of this test, keeps the secret out of the answer, and finds the child under its program\'s folder (Linux only)', { skip: process.platform !== 'linux' && 'Linux only: it reads the /proc of this machine' }, async () => {
    const secret = `unit-test-secret-${process.pid}`;
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)', secret], { env: { ...process.env, [SECRET_VARIABLE]: secret }, stdio: 'ignore' });
    try {
      const answer = await inspectLinuxProcess({ pid: child.pid, secret, io: linuxIo });
      assert.equal(answer.readable, true, answer.error);
      assert.equal(answer.holdsSecretVariable, true);
      assert.equal(answer.secretInCommandLine, true);
      assert.ok(answer.commandLine.endsWith(SECRET_MASK), answer.commandLine);
      assert.equal(answer.path, process.execPath);
      assert.equal(answer.userNamespace, await linuxIo.readlink('/proc/self/ns/user'));
      assert.ok(answer.nspid.length >= 1);
      assert.ok(!JSON.stringify(answer).includes(secret), 'the answer holds the secret');
      const under = await linuxProcessesUnder({ folder: path.dirname(process.execPath), io: linuxIo });
      assert.ok(under.some((p) => p.pid === child.pid), 'the child is under the folder of its program');
    } finally {
      child.kill();
    }
  });
});
