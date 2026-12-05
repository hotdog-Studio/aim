// Tests for scripts/ci-holders.mjs: what holds a Jenkins workspace on the Windows build agent (a process whose program is in it or whose command line names it), ended by exact pid, and the
// workspace emptied before the lane's checkout (builds 45 and 46: a cut-off packaging step's 7za kept writing the zip, and the next checkout could not delete the folder). The process list,
// the killer and the clock are fakes; the file part runs on real temporary folders. Nothing here needs Windows or Jenkins. `corepack pnpm test:scripts` runs it.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { FREE_PAUSE_MS, FREE_RETRY_SECONDS, freeWorkspace, guardProblems, holderWords, leftoversOf, mentions, runCommand, winKey, withoutTail } from './ci-holders.mjs';

const WORKSPACE = String.raw`C:\ci-agent\work\workspace\AIM_sprint-19_desktop`;
const BASE = winKey(WORKSPACE);
const PACKAGER = String.raw`C:\Users\ci-agent\AppData\Local\electron-builder\Cache\winCodeSign\7za.exe`;
const sevenZip = (pid, extra = {}) => ({ pid, ppid: 4, name: '7za.exe', path: PACKAGER, commandLine: `"${PACKAGER}" a -tzip "${WORKSPACE}\\dist\\desktop\\AIM-1.19.18-win-x64.zip"`, ...extra });

describe('a mention of the workspace in a command line', () => {
  it('is the folder named whole, with either slash and in any case', () => {
    assert.equal(mentions(`7za a ${WORKSPACE}\\dist\\a.zip`, BASE), true);
    assert.equal(mentions(`7za a ${WORKSPACE.replaceAll('\\', '/').toUpperCase()}/dist/a.zip`, BASE), true);
    assert.equal(mentions(`x "${WORKSPACE}"`, BASE), true);
    assert.equal(mentions(`x ${WORKSPACE}@tmp\\durable-1`, BASE), true);
  });

  it('is not a longer name that starts with the folder, nor the folder above it', () => {
    for (const other of [`${WORKSPACE}2`, `${WORKSPACE}_old`, `${WORKSPACE}-old`, `${WORKSPACE}.bak`]) assert.equal(mentions(`x ${other}\\a`, BASE), false, other);
    assert.equal(mentions(String.raw`java -jar C:\ci-agent\agent.jar -workDir C:\ci-agent\work`, BASE), false);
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
    assert.match(holderWords(found[0]), /^7za\.exe pid 2 \(its command line names this workspace\): .*7za\.exe, command line: .*AIM-1.19.18.*zip/);
    assert.match(holderWords(found[1]), /^AIM\.exe pid 3 \(its program is inside this workspace\): .*AIM\.exe$/);
  });

  it('cuts a very long command line to a sane length in the words', () => {
    const [item] = leftoversOf([sevenZip(2, { commandLine: `${WORKSPACE} ${'x'.repeat(5000)}` })], { workspace: WORKSPACE, ownPid: 999 });
    assert.ok(item.commandLine.length <= 240);
  });
});

/** A fake machine: the processes that are alive, which `end` removes (unless stubborn), and a clock that `sleep` moves. */
function machine(processes, { stubborn = [] } = {}) {
  const alive = new Map(processes.map((p) => [p.pid, p]));
  const world = {
    clock: 0,
    ended: [],
    sleeps: [],
    log: [],
    deps: {
      list: async () => [...alive.values()],
      end: async (pid) => {
        world.ended.push(pid);
        if (stubborn.includes(pid)) throw new Error('Access is denied');
        alive.delete(pid);
      },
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

  /** The real file calls, as `free` makes them, over `root`; `failRemove` makes some of them fail. */
  const realFiles = (world, failRemove = () => false) => ({
    ...world.deps,
    keep,
    entries: (dir) => readdir(dir),
    remove: async (target) => {
      const failure = failRemove(target);
      if (failure) throw Object.assign(new Error('busy'), { code: failure });
      await rm(target, { recursive: true, force: true });
    },
  });

  it('deletes everything but its own file, ends nothing that does not name the workspace, and answers 0', async () => {
    const world = machine([sevenZip(41), sevenZip(42, { commandLine: String.raw`7za a C:\other\ws\x.zip` })]);
    const code = await freeWorkspace({ workspace: root, deps: realFiles(world), log: world.say });
    assert.equal(code, 0, world.text());
    assert.deepEqual(world.ended, []);
    assert.deepEqual(await readdir(root), ['scripts']);
    assert.deepEqual(await readdir(path.join(root, 'scripts')), ['ci-holders.mjs']);
    assert.match(world.text(), /is free: nothing holds it and what was in it is deleted \(at the first try\)/);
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

  it('tries again, with the holders ended again, when a delete fails, and answers 0 when the second try goes through', async () => {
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
    assert.match(world.text(), /\(after 3 tries\)/);
    assert.deepEqual(await readdir(root), ['scripts']);
  });

  it('gives up after the retry time, naming the file that would not go and the process that still holds the workspace, and answers 1', async () => {
    const world = machine([sevenZip(41)], { stubborn: [41] });
    const deps = realFiles(world, (target) => (target.endsWith('package.json') ? 'EPERM' : false));
    const code = await freeWorkspace({ workspace: root, deps: { ...deps, list: async () => [{ pid: 41, ppid: 4, name: '7za.exe', path: PACKAGER, commandLine: `7za a "${root}\\dist\\a.zip"` }] }, log: world.say });
    assert.equal(code, 1);
    assert.ok(world.clock >= FREE_RETRY_SECONDS * 1000, `it kept trying ${world.clock} ms on the fake clock`);
    assert.ok(world.clock <= (FREE_RETRY_SECONDS + 5) * 1000, 'and not much longer');
    const last = world.log.at(-1);
    assert.match(last, /^ci-holders: free failed: .* could not be emptied within 240 seconds of the first failure; would not go: .*package\.json \(EPERM\); still holding it: 7za\.exe pid 41 \(its command line names this workspace\)/);
    assert.match(world.text(), /7za\.exe pid 41 could not be ended: Access is denied/);
  });

  it('says that nothing can be seen to hold it when no process names the workspace, and still fails', async () => {
    const world = machine([]);
    const code = await freeWorkspace({ workspace: root, deps: realFiles(world, () => 'EBUSY'), log: world.say });
    assert.equal(code, 1);
    assert.match(world.log.at(-1), /no process names the workspace by its program or its command line \(a process whose only link is its current folder cannot be seen from here\)/);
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
