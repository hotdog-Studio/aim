// The PowerShell the app smoke asks about processes (scripts/app-inspect.mjs): what it is made of, how its answer is read, and that it never prints the secret.
// The real PowerShell, and the read of another process's memory, are run by `corepack pnpm preflight:app` itself (a test of them would be a Windows-only skip).
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  COMMAND_LINES_PROGRAM, SECRET_MASK, SECRET_VARIABLE, commandLinesApart, decodeXString, inspectLinux, inspectLinuxProcess, inspectProcesses, inspectScript, isViewable, linuxIo, linuxProcessesUnder, linuxTreeApart, linuxTreeLines, linuxTreeOf, linuxWindows, parseEnviron, parseInspection, parseProcStatus, parseUnder, parseWindowIds, parseWindowProperties, processesUnder, readRuntimeVariables, runtimeVariablesOf, underScript, xProgram,
} from './app-inspect.mjs';

const { AbortController, AbortSignal } = globalThis;

describe('inspectScript', () => {
  it('asks about each pid, takes the secret from the supervisor, and prints names and booleans, never the value', () => {
    const script = inspectScript([11, 22, 33], 22);
    assert.match(script, /@\(11,22,33\)/);
    assert.match(script, /Variables 22/);
    assert.ok(script.includes(`StartsWith('${SECRET_VARIABLE}=')`));
    // The value is only ever compared: no line writes it out.
    assert.doesNotMatch(script, /Write-(Host|Output)\s+\$secret/);
    assert.ok(!/\$row\.\w+\s*=\s*\$secret\b/.test(script));
  });

  it('masks the secret in a command line before it is printed, and lists the visible windows of the processes asked about', () => {
    const script = inspectScript([11, 22], 22);
    assert.ok(script.includes(".Replace($secret, '<AIM_DESKTOP_SECRET>')"), 'the command line is masked');
    assert.match(script, /EnumWindows/);
    assert.match(script, /IsWindowVisible/);
    assert.match(script, /GetWindowThreadProcessId/);
    // The pids are given to the C# that lists the windows, which reads the class and the title of the windows of those processes only.
    assert.match(script, /VisibleWindows\(\[int\[\]\]\$ids\)/);
    assert.match(script, /Array\.IndexOf\(pids, \(int\)pid\)/);
    assert.ok(script.indexOf('Array.IndexOf(pids') < script.indexOf('GetClassName(h, c'), 'the filter comes before the class and the title are read');
  });

  it('refuses a pid that is not a positive whole number (it goes into a script)', () => {
    assert.throws(() => inspectScript([1, '2; Remove-Item x'], 1), /not a process id/);
    assert.throws(() => inspectScript([1], 0), /not a process id/);
    assert.throws(() => inspectScript([1.5], 1), /not a process id/);
  });
});

describe('parseInspection', () => {
  const row = (over) => ({ pid: 5, name: 'node.exe', path: 'C:\\a\\node.exe', commandLine: 'node x', readable: true, error: null, holdsSecretVariable: true, secretInVariables: ['AIM_DESKTOP_SECRET'], secretInCommandLine: false, ...over });

  it('reads the answer, with PowerShell\'s way of printing a single name as a string and an empty list as nothing', () => {
    const text = `noise\n${JSON.stringify({ secretFound: true, processes: [row({}), row({ pid: 6, secretInVariables: 'EXTRA', holdsSecretVariable: false }), row({ pid: 7, secretInVariables: null, path: null, commandLine: null, error: 'denied', readable: false })] })}`;
    const answer = parseInspection(text);
    assert.equal(answer.secretFound, true);
    assert.deepEqual(answer.processes.map((p) => [p.pid, p.secretInVariables, p.readable]), [[5, ['AIM_DESKTOP_SECRET'], true], [6, ['EXTRA'], true], [7, [], false]]);
    assert.equal(answer.processes[2].path, '');
    assert.equal(answer.processes[2].error, 'denied');
  });

  it('reads the windows the same way: a list, one window as an object, or none', () => {
    const base = { secretFound: true, processes: [] };
    assert.deepEqual(parseInspection(JSON.stringify({ ...base, windows: [{ pid: 3, className: 'A', title: 'x' }] })).windows, [{ pid: 3, className: 'A', title: 'x' }]);
    assert.deepEqual(parseInspection(JSON.stringify({ ...base, windows: { pid: 4, className: 'B', title: null } })).windows, [{ pid: 4, className: 'B', title: '' }]);
    assert.deepEqual(parseInspection(JSON.stringify(base)).windows, []);
  });

  it('reads one process that PowerShell printed as an object and not a list', () => {
    assert.deepEqual(parseInspection(JSON.stringify({ secretFound: false, processes: row({}) })).processes.map((p) => p.pid), [5]);
  });

  it('says what it got when there is no answer at all', () => {
    assert.throws(() => parseInspection('Add-Type : something broke'), /the inspection printed no answer: Add-Type : something broke/);
  });
});

describe('processesUnder', () => {
  it('quotes the folder for PowerShell and compares from its start, whatever the case', () => {
    const script = underScript(String.raw`C:\ws\José Müller's`);
    assert.match(script, /\$folder = 'C:\\ws\\José Müller''s'/);
    assert.match(script, /StartsWith\(\$folder, \[StringComparison\]::OrdinalIgnoreCase\)/);
  });

  it('reads the lines it printed and ignores the rest', () => {
    assert.deepEqual(parseUnder('3|AIM.exe|C:\\a\\AIM.exe\r\nnoise\n4|node.exe|C:\\a|b\\node.exe\n'), [
      { pid: 3, name: 'AIM.exe', path: 'C:\\a\\AIM.exe' },
      { pid: 4, name: 'node.exe', path: 'C:\\a|b\\node.exe' },
    ]);
  });

  it('runs PowerShell from its own folder with the script encoded, and answers with the programs', async () => {
    const calls = [];
    const programs = await processesUnder({ env: { SystemRoot: String.raw`C:\Windows` }, folder: 'C:\\ws', run: (file, args) => { calls.push([file, args]); return Promise.resolve('9|AIM.exe|C:\\ws\\AIM.exe\n'); } });
    assert.deepEqual(programs, [{ pid: 9, name: 'AIM.exe', path: 'C:\\ws\\AIM.exe' }]);
    assert.match(calls[0][0], /WindowsPowerShell.*powershell\.exe$/i);
    assert.deepEqual(calls[0][1].slice(0, 3), ['-NoProfile', '-NonInteractive', '-EncodedCommand']);
    assert.match(Buffer.from(calls[0][1][3], 'base64').toString('utf16le'), /Win32_Process/);
  });
});

describe('inspectProcesses', () => {
  it('sends the script encoded and parses the answer', async () => {
    let sent;
    const answer = await inspectProcesses({ env: { SystemRoot: String.raw`C:\Windows` }, pids: [1, 2], supervisor: 1, run: (file, args) => { sent = args; return Promise.resolve(JSON.stringify({ secretFound: true, processes: [] })); } });
    assert.deepEqual(answer, { secretFound: true, windows: [], processes: [] });
    assert.equal(sent[2], '-EncodedCommand');
    assert.match(Buffer.from(sent[3], 'base64').toString('utf16le'), /@\(1,2\)/);
  });

  it('really reads the environment and the command line of a process through Windows: the variable is held, the secret is masked in the line that held it, and nothing prints it', { skip: process.platform !== 'win32' && 'Windows only: it reads the memory of another process through the PEB and asks the window manager' }, async () => {
    const secret = `unit-test-secret-${process.pid}`;
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)', secret], { env: { ...process.env, [SECRET_VARIABLE]: secret }, stdio: 'ignore', windowsHide: true });
    try {
      const answer = await inspectProcesses({ pids: [child.pid], supervisor: child.pid });
      assert.equal(answer.secretFound, true);
      const [theirs] = answer.processes;
      assert.equal(theirs.pid, child.pid);
      assert.equal(theirs.readable, true, theirs.error);
      assert.equal(theirs.holdsSecretVariable, true);
      assert.deepEqual(theirs.secretInVariables, [SECRET_VARIABLE]);
      assert.equal(theirs.secretInCommandLine, true);
      assert.ok(theirs.commandLine.endsWith(SECRET_MASK), theirs.commandLine);
      assert.deepEqual(answer.windows, [], 'a program with no window has none');
      assert.ok(!JSON.stringify(answer).includes(secret), 'the answer holds the secret');
    } finally {
      child.kill();
    }
  });
});

// The Linux readers of the app smoke (scripts/app-inspect.mjs): what /proc and the X server say about the processes and the windows of the app under test, read the way the
// Windows inspection answers. The texts below are the real ones a packaged app printed under Xvfb in a container (kernel 6.6), cut to the lines the reader uses; the real /proc is read
// by the last case, on Linux only.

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

describe('the AppImage runtime\'s variables of a process', () => {
  const environ = ['PATH=/usr/bin', `${SECRET_VARIABLE}=hunter2`, 'APPIMAGE=/w/AIM.AppImage', 'APPDIR=/tmp/x/appimage_extracted_ab', 'ARGV0=./AIM.AppImage', 'OWD=/w/smoke', 'HOME=/home/x', 'APPDIR_NOT=1', 'MY_OWD=2', ''].join('\0');
  const KEPT = { APPIMAGE: '/w/AIM.AppImage', APPDIR: '/tmp/x/appimage_extracted_ab', ARGV0: './AIM.AppImage', OWD: '/w/smoke' };

  it('keeps the four variables the runtime sets, with their values, and nothing else of the environment', () => {
    assert.deepEqual(runtimeVariablesOf(environ), KEPT);
    assert.ok(!JSON.stringify(runtimeVariablesOf(environ)).includes('hunter2'));
  });

  it('keeps only the ones that are present, and an equals sign inside a value', () => {
    assert.deepEqual(runtimeVariablesOf('APPDIR=/a=b\0X=1\0'), { APPDIR: '/a=b' });
    assert.deepEqual(runtimeVariablesOf(''), {});
  });

  it('reads them from the environ of the process it is asked about, through the seam it is given', async () => {
    const asked = [];
    const io = {
      readFile: (file) => {
        asked.push(file);
        return Promise.resolve(environ);
      },
    };
    assert.deepEqual(await readRuntimeVariables({ pid: 4321, io }), KEPT);
    assert.deepEqual(asked, ['/proc/4321/environ']);
  });

  it('rejects with what the system said when the environ cannot be read', async () => {
    const io = { readFile: () => Promise.reject(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })) };
    await assert.rejects(readRuntimeVariables({ pid: 4321, io }), { code: 'EACCES' });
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
    '/proc/124/environ': `PATH=/x\0APPIMAGE=/smoke/app/AIM.AppImage\0AIM_DESKTOP_SECRET=${SECRET}\0`,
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
      appImage: '/smoke/app/AIM.AppImage',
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
    assert.equal(row.appImage, undefined);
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
    assert.deepEqual(await linuxProcessesUnder({ folders: ['/w/dist/desktop-smoke'], io }), [
      { pid: 1, name: 'aim', path: '/w/dist/desktop-smoke/app/aim', started: '4242' },
      { pid: 8, name: 'node', path: '/w/dist/desktop-smoke/app/node', started: '777' },
    ]);
  });

  it('lists the programs under any of several folders, each once', async () => {
    assert.deepEqual((await linuxProcessesUnder({ folders: ['/w/dist/desktop-smoke', '/w/dist/desktop-smoke-other', '/w/dist/desktop-smoke/app'], io })).map((p) => p.pid), [1, 7, 8]);
  });

  it('is the same for a folder written with its trailing slash', async () => {
    assert.deepEqual((await linuxProcessesUnder({ folders: ['/w/dist/desktop-smoke/'], io })).map((p) => p.pid), [1, 8]);
  });
});

describe('linuxTreeOf and linuxTreeLines: where a launch that never answered was stuck', () => {
  /** The text of /proc/<pid>/stat: the creation time is the 22nd field, in clock ticks since boot. */
  const stat = (pid, name, state, ppid, started) => `${pid} (${name}) ${state} ${ppid} ${pid} ${pid} 0 -1 4194560 100 0 0 0 1 1 0 0 20 0 1 0 ${started} 1000 100 18446744073709551615`;
  // The launch is the runtime (600), which started at tick 5000; its child 'sh' (601) waits for a child of its own, the unshare (602), which started at 5100; 777 is not of the tree.
  const procFiles = {
    '/proc/uptime': '60.50 400.00\n',
    '/proc/1/stat': stat(1, 'init', 'S', 0, 1),
    '/proc/600/stat': stat(600, 'AIM-1.20.0-linux-x86_64.AppImage', 'S', 40, 5000),
    '/proc/601/stat': stat(601, 'sh', 'S', 600, 5050),
    '/proc/602/stat': stat(602, 'unshare (x)', 'D', 601, 5100),
    '/proc/777/stat': stat(777, 'other', 'R', 1, 5200),
    '/proc/600/wchan': 'do_wait', '/proc/601/wchan': 'do_wait', '/proc/602/wchan': '0',
    '/proc/600/cmdline': '/w/dist/desktop-smoke/José Müller app/AIM.AppImage\0--appimage-extract-and-run\0', '/proc/601/cmdline': 'sh\0-c\0exec unshare\0', '/proc/602/cmdline': '',
  };
  const io = fakeIo({ dirs: { '/proc': ['1', '600', '601', '602', '777', 'self', 'uptime'] }, files: procFiles });

  it('lists the launch and every process below it, not the others, parents first, with state, wait channel, age and command line', async () => {
    const rows = await linuxTreeOf({ pid: 600, io });
    assert.deepEqual(
      rows.map((r) => [r.pid, r.ppid, r.state, r.wchan, r.aliveSeconds, r.commandLine]),
      [
        [600, 40, 'S', 'do_wait', 10.5, '/w/dist/desktop-smoke/José Müller app/AIM.AppImage --appimage-extract-and-run'],
        [601, 600, 'S', 'do_wait', 10, 'sh -c exec unshare'],
        [602, 601, 'D', '0', 9.5, ''],
      ],
    );
  });

  it('says each process on one line: pid, parent, state in words, where it waits, how long it has lived, and its command line', async () => {
    assert.deepEqual(await linuxTreeLines({ pid: 600, io }), [
      'pid 600, parent 40, sleeping (S), waiting in do_wait, alive 10.5 s: /w/dist/desktop-smoke/José Müller app/AIM.AppImage --appimage-extract-and-run',
      'pid 601, parent 600, sleeping (S), waiting in do_wait, alive 10.0 s: sh -c exec unshare',
      'pid 602, parent 601, in an uninterruptible wait (D), no wait channel named, alive 9.5 s: (no command line)',
    ]);
  });

  describe('a process in an uninterruptible wait', () => {
    const waiting = {
      '/proc/602/syscall': '17 0x3 0x7ffd0000 0x1000 0x0 0x0 0x0 0x7ffd0001 0x7f0000001\n',
      '/proc/602/io': 'rchar: 415236096\nwchar: 0\nsyscr: 52\nsyscw: 0\nread_bytes: 4096\nwrite_bytes: 0\ncancelled_write_bytes: 0\n',
      '/proc/602/fdinfo/3': 'pos:\t415236096\nflags:\t0100000\nmnt_id:\t30\n',
      '/proc/602/fdinfo/5': 'pos:\t0\nflags:\t02\n',
    };
    const links = {
      '/proc/602/fd/0': '/dev/null',
      '/proc/602/fd/1': 'pipe:[4021]',
      '/proc/602/fd/3': '/w/dist/José Müller/AIM.AppImage',
      '/proc/602/fd/4': 'socket:[4022]',
      '/proc/602/fd/5': '/tmp/appimage_extracted_x/squashfs-root/aim (deleted)',
    };
    const dirs = { '/proc': ['1', '600', '601', '602', '777'], '/proc/602/fd': ['0', '1', '3', '4', '5'] };
    const withDetails = fakeIo({ dirs, links, files: { ...procFiles, ...waiting } });

    it('adds what it waits in, how much it has read and written, and each open regular file with its position', async () => {
      const lines = await linuxTreeLines({ pid: 600, io: withDetails });
      assert.equal(
        lines[2],
        'pid 602, parent 601, in an uninterruptible wait (D), no wait channel named, alive 9.5 s: (no command line); ' +
          'syscall 17 0x3 0x7ffd0000 0x1000 0x0 0x0 0x0 0x7ffd0001 0x7f0000001; io rchar 415236096, read_bytes 4096, write_bytes 0; ' +
          'open files: /w/dist/José Müller/AIM.AppImage at 415236096, /tmp/appimage_extracted_x/squashfs-root/aim (deleted) at 0',
      );
    });

    it('reads nothing of a process that is not in that wait, so the lines of the others stay as they were', async () => {
      const asked = [];
      const watched = {
        ...withDetails,
        readFile: (file) => {
          asked.push(file);
          return withDetails.readFile(file);
        },
        readdir: (dir) => {
          asked.push(dir);
          return withDetails.readdir(dir);
        },
      };
      const lines = await linuxTreeLines({ pid: 600, io: watched });
      assert.doesNotMatch(`${lines[0]} ${lines[1]}`, /syscall|rchar|open files/);
      assert.deepEqual(asked.filter((file) => /^\/proc\/(600|601)\/(syscall|io|fd|fdinfo)/.test(file)), []);
    });

    it('leaves out each part it cannot read and keeps the rest', async () => {
      const onlyIo = fakeIo({ dirs: { '/proc': dirs['/proc'] }, files: { ...procFiles, '/proc/602/io': waiting['/proc/602/io'] } });
      const [, , line] = await linuxTreeLines({ pid: 600, io: onlyIo });
      assert.equal(line, 'pid 602, parent 601, in an uninterruptible wait (D), no wait channel named, alive 9.5 s: (no command line); io rchar 415236096, read_bytes 4096, write_bytes 0');
    });

    it('names at most sixteen open files and says how many it left out', async () => {
      const many = Array.from({ length: 20 }, (_, i) => String(i + 3));
      const manyLinks = Object.fromEntries(many.map((fd) => [`/proc/602/fd/${fd}`, `/data/file-${fd}`]));
      const manyInfo = Object.fromEntries(many.map((fd) => [`/proc/602/fdinfo/${fd}`, `pos:\t${fd}\n`]));
      const crowded = fakeIo({ dirs: { '/proc': dirs['/proc'], '/proc/602/fd': many }, links: manyLinks, files: { ...procFiles, ...manyInfo } });
      const [, , line] = await linuxTreeLines({ pid: 600, io: crowded });
      assert.match(line, /open files: \/data\/file-3 at 3, .*\/data\/file-18 at 18, and 4 more$/);
      assert.doesNotMatch(line, /file-19/);
    });

    it('hands the lines over as the details come in, so a read that blocks leaves the others', async () => {
      const blocked = { ...withDetails, readFile: (file) => (file === '/proc/602/io' ? new Promise(() => undefined) : withDetails.readFile(file)) };
      let handed;
      const ready = new Promise((resolve) => {
        handed = resolve;
      });
      // The io read never ends: the line is complete when the syscall and the open files are in it.
      void linuxTreeLines({ pid: 600, io: blocked, onLines: (lines) => (/syscall 17 .*open files: /.test(lines[2]) ? handed(lines[2]) : undefined) });
      const line = await ready;
      assert.doesNotMatch(line, /rchar/);
    });
  });

  it('says so when the launch is no longer in /proc (it ended between the bound and the look)', async () => {
    assert.deepEqual(await linuxTreeLines({ pid: 999, io }), ['pid 999: no longer in /proc, nothing to list']);
  });

  it('keeps a process whose wait channel or command line cannot be read, and says what it could not read', async () => {
    const partial = fakeIo({ dirs: { '/proc': ['600'] }, files: { '/proc/uptime': '60.00 1.00\n', '/proc/600/stat': stat(600, 'aim', 'R', 40, 5000) } });
    assert.deepEqual(await linuxTreeLines({ pid: 600, io: partial }), ['pid 600, parent 40, running (R), wait channel unreadable, alive 10.0 s: (no command line)']);
  });

  it('cuts a long command line, so one process never fills the failure', async () => {
    const long = fakeIo({ dirs: { '/proc': ['600'] }, files: { '/proc/uptime': '60.00 1.00\n', '/proc/600/stat': stat(600, 'aim', 'S', 40, 5000), '/proc/600/cmdline': `${'x'.repeat(2000)}\0` } });
    const [line] = await linuxTreeLines({ pid: 600, io: long });
    assert.ok(line.length < 600, `${line.length}`);
    assert.ok(line.endsWith('...'), line);
  });

  it('hands over every process by its name as soon as the tree is known, and each full line as its reads end, so a read that blocks costs one line and not the others', async () => {
    const blocked = { ...io, readFile: (file) => (file === '/proc/601/cmdline' ? new Promise(() => undefined) : io.readFile(file)) };
    const seen = [];
    const pending = linuxTreeLines({ pid: 600, io: blocked, onLines: (lines) => seen.push([...lines]) });
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await sleep(100);
    // never settles: the reads of 601's command line stay open
    assert.equal(settled, false);
    assert.deepEqual(seen[0], [
      'pid 600, parent 40, sleeping (S), alive 10.5 s, program AIM-1.20.0-linux-x86_64.AppImage: wait channel and command line not read yet',
      'pid 601, parent 600, sleeping (S), alive 10.0 s, program sh: wait channel and command line not read yet',
      'pid 602, parent 601, in an uninterruptible wait (D), alive 9.5 s, program unshare (x): wait channel and command line not read yet',
    ]);
    assert.deepEqual(seen.at(-1), [
      'pid 600, parent 40, sleeping (S), waiting in do_wait, alive 10.5 s: /w/dist/desktop-smoke/José Müller app/AIM.AppImage --appimage-extract-and-run',
      'pid 601, parent 600, sleeping (S), waiting in do_wait, alive 10.0 s, program sh: command line not read yet',
      'pid 602, parent 601, in an uninterruptible wait (D), no wait channel named, alive 9.5 s: (no command line)',
    ]);
  });

  it('hands over nothing when the tree is not known (the launch is gone)', async () => {
    const seen = [];
    assert.deepEqual(await linuxTreeLines({ pid: 999, io, onLines: (lines) => seen.push(lines) }), ['pid 999: no longer in /proc, nothing to list']);
    assert.deepEqual(seen, []);
  });

  it('never throws: a /proc that cannot be listed is one line that says so', async () => {
    assert.deepEqual(await linuxTreeLines({ pid: 600, io: fakeIo() }), ['the process tree of pid 600 could not be read: ENOENT /proc']);
  });

  it('reads the rows through the listing it is given, handing it the progress', async () => {
    const asked = [];
    const lines = await linuxTreeLines({
      pid: 600,
      list: (progress) => {
        asked.push(progress);
        return linuxTreeOf({ pid: 600, io, progress });
      },
    });
    assert.equal(asked.length, 1);
    assert.equal(typeof asked[0], 'function');
    assert.equal(lines.length, 3);
  });

  describe('linuxTreeApart: the tree and the wait channels read here, the command lines in a Node program of its own', () => {
    /** A real folder that holds the made-up /proc above as plain files. */
    const folderOf = () => {
      const root = mkdtempSync(path.join(tmpdir(), 'aim-tree-proc-'));
      for (const [file, text] of Object.entries(procFiles)) {
        const at = path.join(root, ...file.split('/').slice(2));
        mkdirSync(path.dirname(at), { recursive: true });
        writeFileSync(at, text);
      }
      return root;
    };
    /** Each row's name, parent, state, age and wait channel, the fields that never wait for a command line. */
    const known = (rows) => rows.map((r) => [r.pid, r.name, r.ppid, r.state, r.aliveSeconds, r.wchanRead, r.wchan]);
    const KNOWN = [
      [600, 'AIM-1.20.0-linux-x86_64.AppImage', 40, 'S', 10.5, true, 'do_wait'],
      [601, 'sh', 600, 'S', 10, true, 'do_wait'],
      [602, 'unshare (x)', 601, 'D', 9.5, true, '0'],
    ];

    it('gives the rows linuxTreeOf gives over the same files, and hands over the rows not read yet first and the answer last', async () => {
      const root = folderOf();
      try {
        const seen = [];
        const rows = await linuxTreeApart({ pid: 600, proc: root, progress: (rowsNow) => seen.push(rowsNow.map((row) => ({ ...row }))) });
        const here = await linuxTreeOf({ pid: 600, proc: root, io: linuxIo });
        assert.deepEqual(rows, here);
        assert.deepEqual(rows.map((r) => r.commandLine), ['/w/dist/desktop-smoke/José Müller app/AIM.AppImage --appimage-extract-and-run', 'sh -c exec unshare', '']);
        assert.ok(seen[0].every((r) => !r.wchanRead && !r.commandLineRead), JSON.stringify(seen[0]));
        assert.deepEqual(seen.at(-1), rows);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('leaves every row with its name, parent, state, age and wait channel while the command line reader is slow to start, and takes its lines when they come', async () => {
      const root = folderOf();
      try {
        const seen = [];
        let started = false;
        // the command line reader starts only when the test lets it, and the rows are judged when the progress callback has handed over every row with its wait channel read
        const letItStart = promiseOf();
        const rowsRead = promiseOf();
        const slow = (pids, found) =>
          letItStart.promise.then(() => {
            started = true;
            return commandLinesApart({ pids, found, proc: root });
          });
        const progress = (rowsNow) => {
          seen.push(rowsNow.map((row) => ({ ...row })));
          if (rowsNow.length === KNOWN.length && rowsNow.every((row) => row.wchanRead)) rowsRead.resolve();
        };
        const reading = linuxTreeApart({ pid: 600, proc: root, progress, readCommandLines: slow });
        await rowsRead.promise;
        assert.equal(started, false);
        assert.deepEqual(known(seen.at(-1)), KNOWN);
        assert.ok(seen.at(-1).every((r) => !r.commandLineRead), JSON.stringify(seen.at(-1)));
        letItStart.resolve();
        const rows = await reading;
        assert.ok(rows.every((r) => r.commandLineRead), JSON.stringify(rows));
        assert.equal(rows[1].commandLine, 'sh -c exec unshare');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('says the wait channel of a process whose command line never comes, and that its command line is not read yet', async () => {
      const seen = [];
      const rowsRead = promiseOf();
      void linuxTreeApart({
        pid: 600,
        io,
        progress: (rowsNow) => {
          seen.push(rowsNow.map((row) => ({ ...row })));
          if (rowsNow.length === KNOWN.length && rowsNow.every((row) => row.wchanRead)) rowsRead.resolve();
        },
        readCommandLines: () => new Promise(() => undefined),
      });
      await rowsRead.promise;
      assert.deepEqual(known(seen.at(-1)), KNOWN);
      const lines = [];
      const linesGiven = promiseOf();
      void linuxTreeLines({
        pid: 600,
        onLines: (now) => {
          lines.push(now);
          if (now.length === KNOWN.length && now.every((line) => !line.includes('wait channel and command line'))) linesGiven.resolve(); // the wait channels are read, the command lines are not
        },
        list: (progress) => linuxTreeApart({ pid: 600, io, progress, readCommandLines: () => new Promise(() => undefined) }),
      });
      await linesGiven.promise;
      assert.deepEqual(lines.at(-1), [
        'pid 600, parent 40, sleeping (S), waiting in do_wait, alive 10.5 s, program AIM-1.20.0-linux-x86_64.AppImage: command line not read yet',
        'pid 601, parent 600, sleeping (S), waiting in do_wait, alive 10.0 s, program sh: command line not read yet',
        'pid 602, parent 601, in an uninterruptible wait (D), no wait channel named, alive 9.5 s, program unshare (x): command line not read yet',
      ]);
    });

    it('keeps the rows, their command lines not read, when the reader fails', async () => {
      const rows = await linuxTreeApart({ pid: 600, io, readCommandLines: () => Promise.reject(new Error('spawn ENOENT')) });
      assert.deepEqual(known(rows), KNOWN);
      assert.ok(rows.every((r) => !r.commandLineRead));
    });

    it('gives no rows for a pid that is not there, and rejects with ENOENT when the folder cannot be listed', async () => {
      const root = folderOf();
      try {
        assert.deepEqual(await linuxTreeApart({ pid: 999, proc: root }), []);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
      await assert.rejects(linuxTreeApart({ pid: 600, proc: path.join(tmpdir(), `aim-no-proc-${process.pid}`) }), /ENOENT/);
    });
  });

  describe('commandLinesApart: the command lines, read by a program that loads nothing but node:fs', () => {
    it('loads no module but node:fs', () => {
      assert.deepEqual(COMMAND_LINES_PROGRAM.match(/\b(?:require|import)\b[^;]*/g), ["require('node:fs')"]);
    });

    it('says each command line it read, and none for one it could not read, then ends', async () => {
      const root = mkdtempSync(path.join(tmpdir(), 'aim-cmdline-proc-'));
      try {
        mkdirSync(path.join(root, '600'));
        writeFileSync(path.join(root, '600', 'cmdline'), 'José\0--x\0');
        const found = [];
        await commandLinesApart({ pids: [600, 601], proc: root, found: (pid, text) => found.push([pid, text]) });
        assert.deepEqual(found.sort((a, b) => a[0] - b[0]), [[600, 'José\0--x\0'], [601, undefined]]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('starts nothing when the signal has already aborted, and stops the program, which it lets go, when it aborts while it reads', async () => {
      await assert.rejects(commandLinesApart({ pids: [600], proc: '/nowhere', found: () => undefined, signal: AbortSignal.abort() }), /stopped before it started/);
      const stop = new AbortController();
      const reading = commandLinesApart({ pids: [600], proc: '/nowhere', found: () => undefined, signal: stop.signal });
      stop.abort();
      await assert.rejects(reading, /^Error: the reader was stopped$/);
    });
  });
});

/** A promise and the function that settles it, for a case that waits on a callback instead of a clock. */
function promiseOf() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** The first line a stream says (without its line end); rejects when the stream ends before it has one. */
function firstLineOf(stream) {
  return new Promise((resolve, reject) => {
    let text = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      text += chunk;
      if (text.includes('\n')) resolve(text.slice(0, text.indexOf('\n')));
    });
    stream.once('end', () => reject(new Error('the stream ended before it said a line')));
  });
}

describe('the real /proc', () => {
  it('lists a child of this test and its own child, and the wait channel and age through the real /proc (Linux only)', { skip: process.platform !== 'linux' && 'Linux only: it reads the /proc of this machine' }, async () => {
    // the child starts its own child and says its pid once it is started, so both are there when the tree is read; the test ends both
    const child = spawn(process.execPath, ['-e', "const grand = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' }); console.log(grand.pid); setTimeout(() => {}, 20000)"], { stdio: ['ignore', 'pipe', 'ignore'] });
    let grandchild;
    try {
      grandchild = Number(await firstLineOf(child.stdout));
      const rows = await linuxTreeOf({ pid: child.pid, io: linuxIo });
      assert.equal(rows[0].pid, child.pid);
      assert.equal(rows[0].ppid, process.pid);
      assert.ok(rows.length >= 2, JSON.stringify(rows));
      assert.ok(rows.every((r) => typeof r.aliveSeconds === 'number' && r.aliveSeconds >= 0 && r.aliveSeconds < 60), JSON.stringify(rows));
      assert.ok(rows[0].commandLine.includes('setTimeout'), rows[0].commandLine);
      const apart = await linuxTreeApart({ pid: child.pid });
      assert.deepEqual(apart.map((r) => [r.pid, r.ppid]), rows.map((r) => [r.pid, r.ppid]));
      assert.ok(apart[0].commandLine.includes('setTimeout'), apart[0].commandLine);
      assert.ok(rows.some((r) => r.pid === grandchild && r.ppid === child.pid), 'the grandchild is in the tree');
    } finally {
      child.kill();
      if (Number.isInteger(grandchild)) {
        try {
          process.kill(grandchild);
        } catch {
          // already gone
        }
      }
    }
  });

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
      const under = await linuxProcessesUnder({ folders: [path.dirname(process.execPath)], io: linuxIo });
      assert.ok(under.some((p) => p.pid === child.pid), 'the child is under the folder of its program');
    } finally {
      child.kill();
    }
  });
});
