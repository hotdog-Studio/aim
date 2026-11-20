// The PowerShell the app smoke asks about processes (scripts/app-inspect.mjs, Task 222): what it is made of, how its answer is read, and that it never prints the secret.
// The real PowerShell, and the read of another process's memory, are run by `corepack pnpm preflight:app` itself (a test of them would be a Windows-only skip).
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import process from 'node:process';
import { describe, it } from 'node:test';
import { inspectProcesses, inspectScript, parseInspection, parseUnder, processesUnder, SECRET_MASK, SECRET_VARIABLE, underScript } from './app-inspect.mjs';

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
