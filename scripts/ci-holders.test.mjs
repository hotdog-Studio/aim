// Tests for scripts/ci-holders.mjs: what holds a Jenkins workspace on the Windows build agent (a process whose program is in it, whose command line names it or whose current folder is in it, and
// everything such a process started), ended by exact pid with its tree, deepest first, and the workspace emptied before the lane's checkout (builds 45 and 46: a cut-off packaging step's
// processes kept files and folders of the workspace open, and the next checkout could not delete it). The process list, the killer and the clock are fakes; the file part runs on real temporary
// folders. Nothing here needs Windows or Jenkins. `corepack pnpm test:scripts` runs it.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  FREE_LIMIT_SECONDS,
  FREE_PAUSE_MS,
  FREE_RETRY_SECONDS,
  currentFoldersScript,
  endInOrder,
  listWithFolders,
  startedOf,
  unreadWords,
  finishedFoldersOf,
  freeWorkspace,
  guardProblems,
  holderWords,
  leftoversOf,
  mentions,
  neverEnded,
  readCurrentFolders,
  runCommand,
  winKey,
  withoutTail,
} from './ci-holders.mjs';

const WORKSPACE = String.raw`C:\ci-agent\work\workspace\AIM_sprint-19_desktop`;
const BASE = winKey(WORKSPACE);
const PACKAGER = String.raw`C:\Users\ci-agent\AppData\Local\electron-builder\Cache\winCodeSign\7za.exe`;
const NODE = String.raw`C:\Program Files\nodejs\node.exe`;
const CMD = String.raw`C:\Windows\System32\cmd.exe`;
const sevenZip = (pid, extra = {}) => ({ pid, ppid: 4, name: '7za.exe', path: PACKAGER, commandLine: `"${PACKAGER}" a -tzip "${WORKSPACE}\\dist\\desktop\\AIM-1.19.18-win-x64.zip"`, ...extra });

describe('a mention of the workspace in a command line', () => {
  it('is the folder named whole, with either slash and in any case', () => {
    assert.equal(mentions(`7za a ${WORKSPACE}\\dist\\a.zip`, BASE), true);
    assert.equal(mentions(`7za a ${WORKSPACE.replaceAll('\\', '/').toUpperCase()}/dist/a.zip`, BASE), true);
    assert.equal(mentions(`x "${WORKSPACE}"`, BASE), true);
    assert.equal(mentions(`x '${WORKSPACE}'`, BASE), true);
    assert.equal(mentions(`x ${WORKSPACE}`, BASE), true, 'at the very end');
    assert.equal(mentions(`x ${WORKSPACE}\t-y`, BASE), true, 'before a tab');
  });

  it('allows Jenkins\'s own sibling folders after it, and nothing else that makes a longer name', () => {
    assert.equal(mentions(`x ${WORKSPACE}@tmp\\durable-1`, BASE), true);
    assert.equal(mentions(`x ${WORKSPACE}@libs\\lib`, BASE), true);
    for (const other of [`${WORKSPACE}2`, `${WORKSPACE}_old`, `${WORKSPACE}-old`, `${WORKSPACE}.bak`, `${WORKSPACE}@2`, `${WORKSPACE}@script`, `${WORKSPACE}=x`, `${WORKSPACE};y`]) {
      assert.equal(mentions(`x ${other}\\a`, BASE), false, other);
    }
    assert.equal(mentions(String.raw`java -jar C:\ci-agent\agent.jar -workDir C:\ci-agent\work`, BASE), false, 'the folder above it');
  });

  it('is not a longer path that merely ends in the same folder names: what stands before it must not be part of a name', () => {
    assert.equal(mentions(`x Z${WORKSPACE}\\a`, BASE), false);
    assert.equal(mentions(`x -${WORKSPACE}\\a`, BASE), false);
    assert.equal(mentions(`x .${WORKSPACE}\\a`, BASE), false);
    assert.equal(mentions(`x \\\\?\\${WORKSPACE}\\a`, BASE), true, 'the extended-length prefix is the same path');
    assert.equal(mentions(`x --out=${WORKSPACE}\\a`, BASE), true, 'after an equals sign');
  });

  it('is found after a longer name that started like it (the second occurrence counts)', () => {
    assert.equal(mentions(`x ${WORKSPACE}2\\a ${WORKSPACE}\\b`, BASE), true);
  });

  it('takes a trailing separator off a key', () => {
    assert.equal(withoutTail('c:\\a\\b\\\\'), 'c:\\a\\b');
    assert.equal(withoutTail('\\'), '');
  });
});

describe('what holds a workspace', () => {
  it('is the program in it and the command line that names it, with the reason, and not a stranger', () => {
    const list = [
      { pid: 1, ppid: 0, name: 'System', path: null, commandLine: null },
      sevenZip(2),
      { pid: 3, ppid: 4, name: 'AIM.exe', path: `${WORKSPACE}\\dist\\desktop\\win-unpacked\\AIM.exe`, commandLine: null },
      { pid: 5, ppid: 4, name: 'explorer.exe', path: String.raw`C:\Windows\explorer.exe`, commandLine: String.raw`C:\Windows\explorer.exe` },
    ];
    const found = leftoversOf(list, { workspace: WORKSPACE, ownPid: 999 });
    assert.deepEqual(found.map((item) => [item.pid, item.why]), [[2, 'its command line names this workspace'], [3, 'its program is inside this workspace']]);
    assert.match(holderWords(found[0]), /^7za\.exe pid 2 \(its command line names this workspace\): .*7za\.exe, command line: .*AIM-1\.19\.18.*zip/);
    assert.match(holderWords(found[1]), /^AIM\.exe pid 3 \(its program is inside this workspace\): .*AIM\.exe$/);
  });

  it('cuts a very long command line to a sane length in the words', () => {
    const [item] = leftoversOf([sevenZip(2, { commandLine: `${WORKSPACE} ${'x'.repeat(5000)}` })], { workspace: WORKSPACE, ownPid: 999 });
    assert.ok(item.commandLine.length <= 240);
  });

  it('is a process whose current folder is in the workspace, though nothing else names it (a node of a cut-off step with a relative command line)', () => {
    const relative = { pid: 20, ppid: 4, name: 'node.exe', path: NODE, commandLine: 'node scripts/build-desktop.mjs', cwd: `${WORKSPACE}\\apps\\desktop\\` };
    assert.deepEqual(leftoversOf([relative], { workspace: WORKSPACE, ownPid: 999 }).map((item) => [item.pid, item.why]), [[20, 'its current folder is inside this workspace']]);
    for (const cwd of [WORKSPACE, `${WORKSPACE}\\`, WORKSPACE.toUpperCase()]) assert.equal(leftoversOf([{ ...relative, cwd }], { workspace: WORKSPACE, ownPid: 999 }).length, 1, cwd);
    for (const cwd of [`${WORKSPACE}2`, String.raw`C:\ci-agent\work`, String.raw`C:\Windows\System32`, undefined]) assert.equal(leftoversOf([{ ...relative, cwd }], { workspace: WORKSPACE, ownPid: 999 }).length, 0, String(cwd));
  });
});

/** A cut-off step's tree, an unrelated process and the current step's tree, as one snapshot of the agent. */
function snapshot() {
  const OLD = `${WORKSPACE}@tmp\\durable-0ld0ld`;
  const CURRENT = `${WORKSPACE}@tmp\\durable-cur123`;
  return [
    { pid: 1, ppid: 0, name: 'services.exe', path: String.raw`C:\Windows\System32\services.exe`, commandLine: null },
    { pid: 10, ppid: 1, name: 'java.exe', path: String.raw`C:\Program Files\Java\bin\java.exe`, commandLine: String.raw`java -jar C:\ci-agent\agent.jar -url https://jenkins -workDir C:\ci-agent\work` },
    // the cut-off step: its monitor and cmd name the OLD step folder, the node, electron-builder and 7za name nothing of the workspace by command line
    { pid: 20, ppid: 10, name: 'durable_task_monitor.exe', path: String.raw`C:\ci-agent\caches\durable-task\monitor.exe`, commandLine: `monitor.exe -working-dir=${OLD}` },
    { pid: 21, ppid: 20, name: 'cmd.exe', path: CMD, commandLine: `cmd /c ${OLD}\\jenkins-main.bat`, cwd: WORKSPACE },
    { pid: 22, ppid: 21, name: 'node.exe', path: NODE, commandLine: 'node scripts/build-desktop.mjs', cwd: `${WORKSPACE}\\apps\\desktop\\` },
    { pid: 23, ppid: 22, name: 'node.exe', path: NODE, commandLine: 'node electron-builder', cwd: `${WORKSPACE}\\apps\\desktop\\` },
    { pid: 24, ppid: 23, name: '7za.exe', path: PACKAGER, commandLine: String.raw`7za a x.7z` },
    // the current step: its monitor and cmd name the current folder; the clean-up is the node
    { pid: 30, ppid: 10, name: 'durable_task_monitor.exe', path: String.raw`C:\ci-agent\caches\durable-task\monitor.exe`, commandLine: `monitor.exe -working-dir=${CURRENT}` },
    { pid: 31, ppid: 30, name: 'cmd.exe', path: CMD, commandLine: `cmd /c ${CURRENT}\\jenkins-main.bat`, cwd: WORKSPACE },
    { pid: 32, ppid: 31, name: 'node.exe', path: NODE, commandLine: 'node scripts/ci-holders.mjs free', cwd: WORKSPACE },
    { pid: 33, ppid: 30, name: 'conhost.exe', path: String.raw`C:\Windows\System32\conhost.exe`, commandLine: `conhost ${CURRENT}\\x`, cwd: WORKSPACE },
    { pid: 34, ppid: 31, name: 'helper.exe', path: String.raw`C:\tools\helper.exe`, commandLine: 'helper', cwd: WORKSPACE },
    // unrelated
    { pid: 40, ppid: 1, name: 'explorer.exe', path: String.raw`C:\Windows\explorer.exe`, commandLine: String.raw`C:\Windows\explorer.exe`, cwd: String.raw`C:\Windows` },
  ];
}

describe('the tree of a cut-off step', () => {
  it('is every process it started, deepest first, and then the step itself: the old monitor and its cmd are ended after their node, electron-builder and 7za', () => {
    const found = leftoversOf(snapshot(), { workspace: WORKSPACE, ownPid: 32 });
    assert.deepEqual(found.map((item) => item.pid), [24, 23, 22, 21, 20]);
    assert.deepEqual(found.map((item) => item.why), [
      'it was started by node.exe pid 23, which holds this workspace',
      'its current folder is inside this workspace',
      'its current folder is inside this workspace',
      'its command line names this workspace',
      'its command line names this workspace',
    ]);
  });

  it('puts into the tree what the older step started even when no process of it has anything to do with the workspace but its parent (a relative command line, a program elsewhere, no folder read)', () => {
    const blind = snapshot().map((p) => ({ ...p, cwd: undefined }));
    const found = leftoversOf(blind, { workspace: WORKSPACE, ownPid: 32 });
    assert.deepEqual(found.map((item) => item.pid), [24, 23, 22, 21, 20], 'the monitor and cmd are found by the step folder in their command line, everything below them by the tree');
  });

  it('never includes the step that runs the clean-up: its node, its ancestors, its monitor, its cmd, its console and its helper (whatever names the same step folder, and what the monitor started)', () => {
    const guarded = neverEnded(snapshot(), 32);
    for (const pid of [32, 31, 30, 10, 1, 33, 34]) assert.ok(guarded.has(pid), `${pid} is never ended`);
    for (const pid of [20, 21, 22, 23, 24, 40]) assert.ok(!guarded.has(pid), `${pid} is not protected`);
    const found = leftoversOf(snapshot(), { workspace: WORKSPACE, ownPid: 32 });
    for (const pid of [30, 31, 32, 33, 34, 10]) assert.ok(!found.some((item) => item.pid === pid), `${pid} is not a holder`);
  });

  it('never includes the agent\'s java, even when its own command line names the workspace or cannot be read, and not when it is not an ancestor', () => {
    const named = snapshot().map((p) => (p.pid === 10 ? { ...p, ppid: 1, commandLine: `java -jar agent.jar -workDir ${WORKSPACE}`, cwd: WORKSPACE } : p));
    assert.ok(!leftoversOf(named, { workspace: WORKSPACE, ownPid: 32 }).some((item) => item.pid === 10), 'agent.jar');
    // the same java as a stranger to the step (not on the chain of the clean-up): still never ended
    const apart = [{ pid: 90, ppid: 1, name: 'java.exe', path: String.raw`C:\jdk\bin\java.exe`, commandLine: `java -jar remoting.jar ${WORKSPACE}` }];
    assert.deepEqual(leftoversOf(apart, { workspace: WORKSPACE, ownPid: 999 }), []);
    assert.deepEqual(leftoversOf([{ ...apart[0], commandLine: `java ${WORKSPACE} -workdir x` }], { workspace: WORKSPACE, ownPid: 999 }), []);
    assert.deepEqual(leftoversOf([{ ...apart[0], commandLine: null, cwd: WORKSPACE }], { workspace: WORKSPACE, ownPid: 999 }), [], 'a java whose command line cannot be read is taken for the agent');
    // another java program (a build tool) that names the workspace is an ordinary holder
    assert.equal(leftoversOf([{ ...apart[0], commandLine: `java -jar gradle.jar ${WORKSPACE}\\build` }], { workspace: WORKSPACE, ownPid: 999 }).length, 1);
  });

  it('does not walk a parent link that cannot be true: a child that began before its parent is a reused pid, not a child', () => {
    const list = [
      { pid: 50, ppid: 4, name: 'node.exe', path: NODE, commandLine: 'node a', cwd: WORKSPACE, started: '200' },
      { pid: 51, ppid: 50, name: 'a.exe', path: String.raw`C:\a.exe`, commandLine: 'a', started: '100' },
      { pid: 52, ppid: 50, name: 'b.exe', path: String.raw`C:\b.exe`, commandLine: 'b', started: '300' },
      { pid: 53, ppid: 50, name: 'c.exe', path: String.raw`C:\c.exe`, commandLine: 'c' },
    ];
    assert.deepEqual(leftoversOf(list, { workspace: WORKSPACE, ownPid: 999 }).map((item) => item.pid), [52, 53, 50]);
  });

  it('survives a snapshot whose parent links loop', () => {
    const loop = [
      { pid: 1, ppid: 2, name: 'a.exe', path: `${WORKSPACE}\\a.exe` },
      { pid: 2, ppid: 1, name: 'b.exe', path: String.raw`C:\b.exe` },
    ];
    assert.deepEqual(leftoversOf(loop, { workspace: WORKSPACE, ownPid: 999 }).map((item) => item.pid).toSorted((a, b) => a - b), [1, 2]);
  });

  it('is ended in order, each by its exact pid, and one that cannot be ended does not stop the others', async () => {
    const ended = [];
    const outcomes = await endInOrder([{ pid: 24 }, { pid: 23 }, { pid: 22 }], async (pid) => {
      ended.push(pid);
      if (pid === 23) throw new Error('Access is denied');
    });
    assert.deepEqual(ended, [24, 23, 22]);
    assert.deepEqual(outcomes, [{ ok: true }, { ok: false, reason: 'Access is denied' }, { ok: true }]);
  });
});

describe('the steps that are over', () => {
  const folderOf = (id) => `${WORKSPACE}@tmp\\durable-${id}`;
  const wrapper = (pid, id) => ({ pid, ppid: 4, name: 'cmd.exe', path: CMD, commandLine: `cmd /c ${folderOf(id)}\\jenkins-main.bat` });

  it('are the step folders whose jenkins-result.txt is written, asked by the control folder\'s own file and nothing else', async () => {
    const asked = [];
    const done = await finishedFoldersOf([wrapper(1, 'aaa'), wrapper(2, 'bbb')], WORKSPACE, async (file) => (asked.push(file), file.includes('aaa')));
    assert.deepEqual([...done], ['@tmp\\durable-aaa']);
    assert.deepEqual(asked.toSorted(), [`${folderOf('aaa')}\\jenkins-result.txt`, `${folderOf('bbb')}\\jenkins-result.txt`]);
    assert.deepEqual([...(await finishedFoldersOf([wrapper(1, 'aaa')], WORKSPACE, async () => { throw new Error('EPERM'); }))], [], 'a file that cannot be looked at is not a result');
  });

  it('keep a wrapper out of the holders only when every step folder it names is finished', () => {
    const list = [wrapper(1, 'aaa'), wrapper(2, 'bbb')];
    assert.deepEqual(leftoversOf(list, { workspace: WORKSPACE, ownPid: 999, finished: new Set(['@tmp\\durable-aaa']) }).map((item) => item.pid), [2]);
    assert.deepEqual(leftoversOf(list, { workspace: WORKSPACE, ownPid: 999 }).map((item) => item.pid), [1, 2], 'with no word of which steps are over, both count (what the step before the checkout wants)');
  });
});

describe('the current folders as PowerShell reads them (through a fake of the command)', () => {
  it('asks for the pids it is given, by number only, in an encoded command, and reads one folder or many', async () => {
    let asked;
    const run = async (file, args, options) => {
      asked = { file, args, options };
      return { stdout: `\uFEFF${JSON.stringify([{ pid: 5, folder: 'C:\\José Müller\\ws\\'}, { pid: 6, folder: null }])}` };
    };
    const folders = await readCurrentFolders([5, 6], run);
    assert.match(asked.file, /powershell\.exe$/i);
    assert.equal(asked.args[2], '-EncodedCommand');
    assert.match(Buffer.from(asked.args[3], 'base64').toString('utf16le'), /@\(5,6\)/);
    assert.match(String(asked.options.cwd), /System32$/, 'run where it is not the workspace');
    assert.deepEqual([...folders], [[5, 'C:\\José Müller\\ws\\']]);
    assert.deepEqual([...(await readCurrentFolders([], run))], []);
    assert.throws(() => currentFoldersScript([5, '6; calc']), /not a process id/);
    assert.throws(() => currentFoldersScript([0]), /not a process id/);
  });
});

/** A fake machine: the processes that are alive, which `end` removes (unless stubborn), and a clock that `sleep` moves. */
function machine(processes, { stubborn = [], order = [], recycled = new Map() } = {}) {
  const alive = new Map(processes.map((p) => [p.pid, p]));
  const world = {
    clock: 0,
    ended: [],
    sleeps: [],
    log: [],
    lists: 0,
    deps: {
      list: async () => {
        world.lists += 1;
        // a recycled pid: the first list shows the process of the snapshot, later ones what owns the pid by then
        return [...alive.values()].map((p) => (world.lists > 1 && recycled.has(p.pid) ? { pid: p.pid, ppid: 4, name: 'other.exe', path: String.raw`C:\other\other.exe`, commandLine: 'other', started: recycled.get(p.pid) } : p));
      },
      end: async (pid) => {
        world.ended.push(pid);
        order.push(pid);
        if (stubborn.includes(pid)) throw new Error('Access is denied');
        alive.delete(pid);
      },
      startedOf: async (pid) => (recycled.has(pid) ? recycled.get(pid) : alive.get(pid)?.started),
      now: () => world.clock,
      sleep: async (ms) => {
        world.sleeps.push(ms);
        world.clock += ms;
      },
      ownPid: 999,
    },
    say: (line) => world.log.push(line),
    text: () => world.log.join('\n'),
    alive,
  };
  return world;
}

describe('freeing a workspace (the step before the lane\'s checkout)', () => {
  let root;
  let keep;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'aim-ci-holders-'));
    await mkdir(path.join(root, 'scripts'), { recursive: true });
    await mkdir(path.join(root, 'node_modules', 'a', 'b'), { recursive: true });
    await writeFile(path.join(root, 'scripts', 'ci-holders.mjs'), 'the running file');
    await writeFile(path.join(root, 'scripts', 'other.mjs'), 'x');
    await writeFile(path.join(root, 'node_modules', 'a', 'b', 'c.js'), 'x');
    await writeFile(path.join(root, 'package.json'), '{}');
    keep = path.join(root, 'scripts', 'ci-holders.mjs');
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** The real file calls, as `free` makes them, over `root`; `failRemove` makes some of them fail, `cost` says what each delete costs on the fake clock. */
  const realFiles = (world, failRemove = () => false, cost = 0) => ({
    ...world.deps,
    keep,
    entries: (dir) => readdir(dir),
    remove: async (target) => {
      world.clock += cost;
      const failure = failRemove(target);
      if (failure) throw Object.assign(new Error('busy'), { code: failure });
      await rm(target, { recursive: true, force: true });
    },
  });

  it('deletes everything but its own file, ends nothing that does not hold the workspace, says each entry as it goes, and answers 0', async () => {
    const world = machine([sevenZip(42, { commandLine: String.raw`7za a C:\other\ws\x.zip` })]);
    const code = await freeWorkspace({ workspace: root, deps: realFiles(world), log: world.say });
    assert.equal(code, 0, world.text());
    assert.deepEqual(world.ended, []);
    assert.deepEqual(await readdir(root), ['scripts']);
    assert.deepEqual(await readdir(path.join(root, 'scripts')), ['ci-holders.mjs']);
    assert.match(world.text(), /is free: nothing known holds it and what was in it is deleted \(at the first try, 0 s; no process's current folder could be read\)/);
    assert.match(world.text(), /deleted node_modules \(0 s since the start\)/);
    assert.match(world.text(), /deleted package\.json/);
  });

  it('ends the process that names the workspace and leaves the one that does not', async () => {
    const holder = { pid: 41, ppid: 4, name: '7za.exe', path: PACKAGER, commandLine: `7za a "${root}\\dist\\a.zip"` };
    const stranger = sevenZip(42, { commandLine: String.raw`7za a C:\other\ws\x.zip` });
    const world = machine([holder, stranger]);
    const code = await freeWorkspace({ workspace: root, deps: realFiles(world), log: world.say });
    assert.equal(code, 0, world.text());
    assert.deepEqual(world.ended, [41]);
    assert.deepEqual([...world.alive.keys()], [42]);
    assert.match(world.text(), /HOLDER 7za\.exe pid 41 \(its command line names this workspace\)/);
    assert.match(world.text(), /ended 7za\.exe pid 41/);
  });

  it('ends a cut-off step\'s whole tree, the deepest first, though only its monitor and cmd name anything (a snapshot of the agent)', async () => {
    const tree = snapshot().map((p) => ({ ...p, commandLine: p.commandLine?.replaceAll(WORKSPACE, root), cwd: p.cwd?.replaceAll(WORKSPACE, root) }));
    const world = machine(tree);
    const code = await freeWorkspace({ workspace: root, deps: { ...realFiles(world), ownPid: 32 }, log: world.say });
    assert.equal(code, 0, world.text());
    assert.deepEqual(world.ended, [24, 23, 22, 21, 20], 'the 7za, electron-builder, the node, the cmd, then the monitor of the old step, each by its pid');
    assert.deepEqual([...world.alive.keys()].toSorted((a, b) => a - b), [1, 10, 30, 31, 32, 33, 34, 40], 'the agent, the current step and the stranger are untouched');
  });

  it('says each holder once, however many tries it takes', async () => {
    const world = machine([sevenZip(41, { commandLine: `7za a "${root}\\x.zip"` })], { stubborn: [41] });
    let failures = 0;
    const deps = realFiles(world, (target) => (target.endsWith('package.json') && (failures += 1) <= 2 ? 'EBUSY' : false));
    const code = await freeWorkspace({ workspace: root, deps, log: world.say });
    assert.equal(code, 1, 'the stubborn process still holds it at the end');
    assert.equal(world.log.filter((line) => line.startsWith('HOLDER ')).length, 1);
    assert.ok(world.log.filter((line) => /could not be ended/.test(line)).length >= 2, 'the end is tried and said again every pass');
  });

  it('tries again, with the holders ended again, when a delete fails, and answers 0 when the third try goes through', async () => {
    const world = machine([]);
    let failures = 0;
    const deps = realFiles(world, (target) => {
      if (target.endsWith('package.json') && failures < 2) {
        failures += 1;
        return 'EBUSY';
      }
      return false;
    });
    const code = await freeWorkspace({ workspace: root, deps, log: world.say });
    assert.equal(code, 0, world.text());
    assert.deepEqual(world.sleeps, [FREE_PAUSE_MS, FREE_PAUSE_MS], 'two pauses of the pause, no real sleep');
    assert.match(world.text(), /could not delete .*package\.json \(EBUSY\); the holders are ended again and it is tried again in 5 s/);
    assert.match(world.text(), /after 3 tries, 10 s/);
    assert.deepEqual(await readdir(root), ['scripts']);
  });

  it('gives up after the retry time counted from the START, naming the file that would not go and the process that still holds the workspace, and answers 1', async () => {
    const holder = { pid: 41, ppid: 4, name: '7za.exe', path: PACKAGER, commandLine: `7za a "${root}\\dist\\a.zip"` };
    const world = machine([holder], { stubborn: [41] });
    const deps = realFiles(world, (target) => (target.endsWith('package.json') ? 'EPERM' : false));
    const code = await freeWorkspace({ workspace: root, deps, log: world.say });
    assert.equal(code, 1);
    assert.ok(world.clock >= FREE_RETRY_SECONDS * 1000, `it kept trying ${world.clock} ms on the fake clock`);
    assert.ok(world.clock <= (FREE_RETRY_SECONDS + 5) * 1000, 'and not much longer');
    const last = world.log.at(-1);
    assert.match(last, /^ci-holders: free failed: .* could not be freed within 24\d seconds; would not go: .*package\.json \(EPERM\); still holding it: 7za\.exe pid 41 \(its command line names this workspace\)/);
    assert.match(world.text(), /7za\.exe pid 41 could not be ended: Access is denied/);
  });

  it('keeps the clock from the start: a slow first pass does not get four more minutes, but always gets one more try, and the whole step is never run out of its bound', async () => {
    const slow = machine([]);
    const code = await freeWorkspace({ workspace: root, deps: realFiles(slow, (target) => (target.endsWith('package.json') ? 'EBUSY' : false), 100_000), log: slow.say });
    assert.equal(code, 1);
    assert.equal(slow.sleeps.length, 1, 'one more try after a first pass that took 300 s, though the 240 s were over');
    const hopeless = machine([]);
    const done = await freeWorkspace({ workspace: root, deps: realFiles(hopeless, () => 'EBUSY', 800_000), log: hopeless.say });
    assert.equal(done, 1);
    assert.deepEqual(hopeless.sleeps, [], `a first pass that took more than the limit (${FREE_LIMIT_SECONDS} s) is not tried again: the stage's own bound would end the step with a generic line`);
    assert.match(hopeless.log.at(-1), /^ci-holders: free failed: .* could not be freed within \d+ seconds/);
  });

  it('is not free while a process whose current folder is the workspace itself is still there after the files are gone, and names it; a root holder that goes with its end makes it free', async () => {
    const rootHolder = { pid: 61, ppid: 4, name: 'node.exe', path: NODE, commandLine: 'node scripts/x.mjs', cwd: `${root}\\` };
    const stubborn = machine([rootHolder], { stubborn: [61] });
    const code = await freeWorkspace({ workspace: root, deps: realFiles(stubborn), log: stubborn.say });
    assert.equal(code, 1, stubborn.text());
    assert.match(stubborn.log.at(-1), /would not go: nothing \(every file went\); still holding it: node\.exe pid 61 \(its current folder is inside this workspace\)/);
    assert.deepEqual(await readdir(root), ['scripts'], 'the files did go');
    const willing = machine([rootHolder]);
    assert.equal(await freeWorkspace({ workspace: root, deps: realFiles(willing), log: willing.say }), 0, willing.text());
  });

  it('says that nothing is known to hold it when no process is, and still fails', async () => {
    const world = machine([]);
    const code = await freeWorkspace({ workspace: root, deps: realFiles(world, () => 'EBUSY'), log: world.say });
    assert.equal(code, 1);
    assert.match(world.log.at(-1), /no process is known to hold it: none has its program, its command line or its current folder in the workspace, or is a descendant of one that does \(a current folder that could not be read is not seen\)/);
  });

  it('answers 3 and says so when the process list cannot be read, and deletes nothing', async () => {
    const world = machine([]);
    const code = await freeWorkspace({ workspace: root, deps: { ...realFiles(world), list: async () => { throw new Error('PowerShell failed'); } }, log: world.say });
    assert.equal(code, 3);
    assert.match(world.text(), /could not read the process list \(PowerShell failed\)/);
    assert.equal((await readdir(root)).length, 3, 'nothing was deleted');
  });

  it('is happy with a workspace that is not there', async () => {
    const world = machine([]);
    const code = await freeWorkspace({ workspace: path.join(root, 'missing'), deps: realFiles(world), log: world.say });
    assert.equal(code, 0, world.text());
  });
});

describe('the current folders of many processes, and what is said when they could not be read', () => {
  it('are asked for in batches, so the encoded command stays far under the 32,767 characters a command line may have, however many processes there are', async () => {
    const asked = [];
    const run = async (file, args) => {
      asked.push(args[3]);
      const pids = Buffer.from(args[3], 'base64').toString('utf16le').match(/@\(([\d,]+)\)/)[1].split(',').map(Number);
      return { stdout: JSON.stringify(pids.map((pid) => ({ pid, folder: `C:\\f${pid}` }))) };
    };
    const pids = Array.from({ length: 2600 }, (_, index) => index + 1);
    const folders = await readCurrentFolders(pids, run);
    assert.equal(folders.size, 2600, 'every folder came back');
    assert.ok(asked.length >= 8, `${asked.length} questions`);
    assert.ok(Math.max(...asked.map((one) => one.length)) < 16_000, 'each encoded command is short');
    assert.equal(folders.get(2600), 'C:\\f2600');
  });

  it('keep the folders of the batches that were read when another batch fails, and say how many failed', async () => {
    let call = 0;
    const run = async (file, args) => {
      call += 1;
      if (call === 2) throw new Error('The command line is too long');
      const pids = Buffer.from(args[3], 'base64').toString('utf16le').match(/@\(([\d,]+)\)/)[1].split(',').map(Number);
      return { stdout: JSON.stringify(pids.map((pid) => ({ pid, folder: `C:\\f${pid}` }))) };
    };
    const failed = [];
    const folders = await readCurrentFolders(Array.from({ length: 700 }, (_, index) => index + 1), run, { batch: 250, failed: (error) => failed.push(error.message) });
    assert.deepEqual(failed, ['The command line is too long']);
    assert.equal(folders.size, 450, 'the other batches are kept');
  });

  it('are noted by listWithFolders when the read fails altogether: the list comes back whole without folders, and one line says so', async () => {
    const run = async (file, args) => {
      if (args.includes('-EncodedCommand')) throw new Error('boom');
      return { stdout: JSON.stringify([{ pid: 4, ppid: 0, name: 'a.exe', path: null, commandLine: null }, { pid: 5, ppid: 4, name: 'b.exe', path: null, commandLine: null }]) };
    };
    const notes = [];
    const list = await listWithFolders(run, (line) => notes.push(line));
    assert.equal(list.length, 2);
    assert.ok(list.every((p) => p.cwd === undefined));
    assert.equal(notes.length, 1);
    assert.match(notes[0], /the current folders of some processes could not be read \(boom\)/);
  });

  it('are counted in the words of a success: nothing is claimed that was not seen', () => {
    assert.equal(unreadWords([]), '');
    assert.equal(unreadWords([{ pid: 1, cwd: 'C:\\a' }, { pid: 2, cwd: 'C:\\b' }]), '');
    assert.equal(unreadWords([{ pid: 1, cwd: 'C:\\a' }, { pid: 2 }, { pid: 3 }]), 'the current folder of 2 of 3 processes could not be read');
    assert.equal(unreadWords([{ pid: 1 }, { pid: 2 }]), "no process's current folder could be read");
    assert.equal(unreadWords([{ pid: 1 }]), "no process's current folder could be read");
  });

  it('are said in the line that calls the workspace free, with the caveat when some could not be read and none when all were', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'aim-ci-holders-words-'));
    try {
      const keep = path.join(root, 'ci-holders.mjs');
      const deps = (world) => ({ ...world.deps, keep, entries: (dir) => readdir(dir), remove: (target) => rm(target, { recursive: true, force: true }) });
      const partial = machine([{ pid: 5, ppid: 4, name: 'a.exe', path: null, commandLine: null, cwd: 'C:\\x' }, { pid: 6, ppid: 4, name: 'b.exe', path: null, commandLine: null }, { pid: 7, ppid: 4, name: 'c.exe', path: null, commandLine: null }]);
      assert.equal(await freeWorkspace({ workspace: root, deps: deps(partial), log: partial.say }), 0);
      assert.match(partial.log.at(-1), /is free: nothing known holds it and what was in it is deleted \(at the first try, 0 s; the current folder of 2 of 3 processes could not be read\)$/);
      const whole = machine([{ pid: 5, ppid: 4, name: 'a.exe', path: null, commandLine: null, cwd: 'C:\\x' }]);
      assert.equal(await freeWorkspace({ workspace: root, deps: deps(whole), log: whole.say }), 0);
      assert.match(whole.log.at(-1), /is free: nothing known holds it and what was in it is deleted \(at the first try, 0 s\)$/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('a pid that was reused since the snapshot', () => {
  const holder = (pid, started, folder) => ({ pid, ppid: 4, name: '7za.exe', path: PACKAGER, commandLine: `7za a "${folder}\\x.zip"`, started });

  it('reads the start time again before it ends a process, and ends only the one that still matches', async () => {
    const ended = [];
    const answers = new Map([[1, '100'], [2, '999'], [3, undefined], [5, '500']]);
    const outcomes = await endInOrder(
      [{ pid: 1, started: '100' }, { pid: 2, started: '200' }, { pid: 3, started: '300' }, { pid: 4, started: null }, { pid: 5, started: '500' }],
      async (pid) => ended.push(pid),
      async (pid) => {
        if (pid === 5) throw new Error('PowerShell failed');
        return answers.get(pid);
      },
    );
    assert.deepEqual(ended, [1, 4], 'the match, and the one with no start time to compare (ended as before)');
    assert.deepEqual(outcomes, [
      { ok: true },
      { ok: true, skipped: 'recycled' },
      { ok: true, skipped: 'gone' },
      { ok: true },
      { ok: false, reason: 'its start time could not be read again (PowerShell failed)' },
    ]);
  });

  it('asks PowerShell for one process by its number only, and answers the start time as the list does, or undefined when it is gone', async () => {
    const asked = [];
    const run = async (file, args) => {
      asked.push(args.join(' '));
      return { stdout: '134409397207263510\r\n' };
    };
    assert.equal(await startedOf(20984, run), '134409397207263510');
    assert.match(asked[0], /ProcessId=20984/);
    assert.match(asked[0], /ToFileTimeUtc\(\)/);
    assert.equal(await startedOf(1, async () => ({ stdout: '\r\n' })), undefined);
    await assert.rejects(() => startedOf('1; calc', run), /not a process id/);
  });

  it('is skipped and said in free: the process is not ended, the pass goes on, and the line names the recycled pid', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'aim-ci-holders-reuse-'));
    try {
      const keep = path.join(root, 'ci-holders.mjs');
      const world = machine([holder(41, '100', root), holder(42, '200', root)], { recycled: new Map([[41, '900']]) });
      const code = await freeWorkspace({ workspace: root, deps: { ...world.deps, keep, entries: (dir) => readdir(dir), remove: (target) => rm(target, { recursive: true, force: true }), ownPid: 999 }, log: world.say });
      assert.equal(code, 0, world.text());
      assert.deepEqual(world.ended, [42], 'only the one whose start time is still the snapshot\'s');
      assert.match(world.text(), /7za\.exe pid 41 was not ended: its pid belongs to another process now \(it started after the snapshot was taken\)/);
      assert.match(world.text(), /ended 7za\.exe pid 42/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('the guard and the command line of free', () => {
  const LANE = { AIM_CI_GUARD: 'lane', JENKINS_URL: 'https://jenkins.example/', WORKSPACE: WORKSPACE };

  it('allows the lane\'s workspace on Windows and nothing else', () => {
    assert.deepEqual(guardProblems(LANE, WORKSPACE, 'win32'), []);
    assert.deepEqual(guardProblems({ ...LANE, WORKSPACE: `${WORKSPACE.toUpperCase()}\\` }, WORKSPACE, 'win32'), [], 'case and a trailing separator do not matter');
    assert.match(guardProblems(LANE, WORKSPACE, 'linux').join(), /not Windows/);
    assert.match(guardProblems({ ...LANE, AIM_CI_GUARD: undefined }, WORKSPACE, 'win32').join(), /AIM_CI_GUARD=lane/);
    assert.match(guardProblems({ ...LANE, JENKINS_URL: '' }, WORKSPACE, 'win32').join(), /JENKINS_URL/);
    assert.match(guardProblems({ ...LANE, WORKSPACE: undefined }, WORKSPACE, 'win32').join(), /WORKSPACE is not set/);
    assert.match(guardProblems(LANE, String.raw`C:\Users\me\Repo\A.I.M`, 'win32').join(), /is not the folder this runs in/);
  });

  it('refuses with exit 2 and one line, touching nothing, outside the lane; deps are never asked for', async () => {
    const said = [];
    const deps = new Proxy({}, { get: () => assert.fail('nothing may be asked of the system') });
    const code = await runCommand(['free'], { WORKSPACE: String.raw`C:\Users\me\Repo`, JENKINS_URL: '' }, { deps, cwd: String.raw`C:\Users\me\Repo`, platform: 'win32', log: (line) => said.push(line) });
    assert.equal(code, 2);
    assert.equal(said.length, 1);
    assert.match(said[0], /refused: free deletes the contents of the folder it runs in .*AIM_CI_GUARD=lane is not set.*nothing was touched/);
  });

  it('answers 2 with the usage for any other command', async () => {
    const said = [];
    assert.equal(await runCommand(['clean'], LANE, { cwd: WORKSPACE, platform: 'win32', log: (line) => said.push(line) }), 2);
    assert.match(said[0], /usage: ci-holders\.mjs free/);
  });

  it('runs free over the deps it is given, in the lane', async () => {
    const world = machine([]);
    const code = await runCommand(['free'], LANE, { deps: { ...world.deps, keep: path.join(WORKSPACE, 'scripts', 'ci-holders.mjs'), entries: async () => [], remove: async () => undefined }, cwd: WORKSPACE, platform: 'win32', log: world.say });
    assert.equal(code, 0, world.text());
  });
});
