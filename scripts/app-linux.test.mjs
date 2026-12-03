// The pieces of the app smoke's Linux world (scripts/app-linux.mjs, Task 232): the PATH it gives the app, the read-only copy, the end of a tree, liveness, the layout rule, the stand-in.
// Everything that can be run on every machine is run with its seams; the real file modes, the real signals and the real stand-in are Linux-only cases.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import process from 'node:process';
import { afterEach, describe, it } from 'node:test';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { allNeeds } from '../apps/worker/src/tool-needs.ts';
import { standinRequests } from './app-checks.mjs';
import {
  STANDIN_SCRIPT_LINUX, SYSTEM_PROGRAMS, SYSTEM_PROGRAM_DIRS, appFolderProblem, checkAppFolder, endTreeLinux, helperMode, layoutProblems, linkSystemPrograms, linuxProgramsOf, makeTreeReadOnly, makeTreeWritable, pidAliveLinux, rootRefusal, systemPathLine,
} from './app-linux.mjs';
import { freePorts } from './preflight-native.mjs';
import { standinProcess } from './preflight-app.mjs';

describe('the programs of the system', () => {
  it('are the programs the worker starts from the system: the ones its table of needs says have no build of their own (the card reader\'s and the camera\'s)', () => {
    const fromTable = allNeeds().filter((need) => need.windows === false).flatMap((need) => need.tools);
    assert.deepEqual(SYSTEM_PROGRAMS.toSorted(), [...new Set(fromTable)].toSorted());
  });

  it('are looked for in the system\'s own folders only, the usual one first and never /usr/local (a folder a local user may be able to write)', () => {
    assert.deepEqual(SYSTEM_PROGRAM_DIRS, ['/usr/bin', '/bin', '/usr/sbin', '/sbin']);
  });
});

describe('linkSystemPrograms', () => {
  it('links each program from the first folder that holds it, names the ones the system lacks, and links nothing else', () => {
    const present = new Set(['/usr/bin/lsblk', '/usr/sbin/blkid', '/bin/mount', '/usr/bin/mount']);
    const links = [];
    const made = [];
    const result = linkSystemPrograms({ folder: '/w/path/main', names: ['lsblk', 'blkid', 'mount', 'gphoto2'], exists: (file) => present.has(file), link: (target, at) => links.push([target, at]), make: (dir) => made.push(dir) });
    assert.deepEqual(made, ['/w/path/main']);
    assert.deepEqual(links, [['/usr/bin/lsblk', '/w/path/main/lsblk'], ['/usr/sbin/blkid', '/w/path/main/blkid'], ['/usr/bin/mount', '/w/path/main/mount']]);
    assert.deepEqual(result.missing, ['gphoto2']);
    assert.deepEqual(result.linked.map((p) => p.name), ['lsblk', 'blkid', 'mount']);
  });

  it('never links a program that is only in /usr/local: that folder may be writable by a local user', () => {
    const present = new Set(['/usr/local/bin/lsblk', '/usr/local/sbin/mount', '/usr/bin/blkid']);
    const result = linkSystemPrograms({ folder: '/p', names: ['lsblk', 'mount', 'blkid'], exists: (file) => present.has(file), link: () => undefined, make: () => undefined });
    assert.deepEqual(result.linked.map((p) => p.target), ['/usr/bin/blkid']);
    assert.deepEqual(result.missing, ['lsblk', 'mount']);
  });

  it('says in one line what the PATH is, what it links, and what the app therefore misses', () => {
    const line = systemPathLine({ folder: '/w/path/main', linked: [{ name: 'lsblk', target: '/usr/bin/lsblk' }], missing: ['gphoto2'] });
    assert.equal(line, "preflight:app: the app's PATH is /w/path/main, which links only these programs of the system: lsblk (/usr/bin/lsblk); the system has no gphoto2, which the app then misses (the features that need them say so)");
    assert.match(systemPathLine({ folder: '/p', linked: [], missing: [] }), /links only these programs of the system: no program; nothing is missing$/);
  });
});

describe('the read-only copy, by modes', () => {
  it('takes the write bits off every file and folder (never a link) and puts each mode back exactly', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'aim-linux-ro-'));
    try {
      mkdirSync(path.join(root, 'a'));
      writeFileSync(path.join(root, 'a', 'x.txt'), 'x');
      writeFileSync(path.join(root, 'y.sh'), 'y');
      const files = [root, path.join(root, 'a'), path.join(root, 'a', 'x.txt'), path.join(root, 'y.sh')];
      const calls = [];
      const restore = makeTreeReadOnly(root, (file, mode) => calls.push([file, mode]));
      assert.deepEqual(calls.map(([file]) => file).toSorted(), files.toSorted());
      for (const [file, mode] of calls) assert.equal(mode & 0o222, 0, `a write bit is left on ${file}`);
      calls.length = 0;
      restore();
      assert.deepEqual(calls.map(([file]) => file).toSorted(), files.toSorted());
      for (const [file, mode] of calls) assert.equal(mode, statSync(file).mode & 0o7777, `the mode of ${file} is not what it was`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('opens up a folder (read, write, search) before it reads it and the write bit of each file, and never touches a link', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'aim-linux-open-'));
    try {
      mkdirSync(path.join(root, 'deep'));
      writeFileSync(path.join(root, 'deep', 'x'), 'x');
      const calls = [];
      makeTreeWritable(root, (file, mode) => calls.push([path.relative(root, file), mode]));
      const folders = calls.filter(([file]) => file === '' || file === 'deep');
      assert.equal(folders.length, 2);
      for (const [, mode] of folders) assert.equal(mode & 0o700, 0o700);
      assert.equal(calls.find(([file]) => file === path.join('deep', 'x'))[1] & 0o200, 0o200);
      assert.ok(calls.findIndex(([file]) => file === 'deep') < calls.findIndex(([file]) => file === path.join('deep', 'x')), 'a folder is opened before what is in it');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('opens a folder that has no read, write or search bit left, so that the tree can be listed and removed (Linux only: real modes of a real folder)', { skip: process.platform !== 'linux' && 'Linux only: the real mode bits of a real folder' }, () => {
    const root = mkdtempSync(path.join(tmpdir(), 'aim-linux-closed-'));
    try {
      mkdirSync(path.join(root, 'closed', 'inner'), { recursive: true });
      writeFileSync(path.join(root, 'closed', 'inner', 'x'), 'x');
      chmodSync(path.join(root, 'closed', 'inner'), 0o000);
      chmodSync(path.join(root, 'closed'), 0o000);
      makeTreeWritable(root);
      assert.equal(statSync(path.join(root, 'closed')).mode & 0o700, 0o700);
      rmSync(root, { recursive: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a root that is a symbolic link, with a sentence, and leaves the folder it points to as it was (POSIX only: a folder link needs a privilege on Windows)', { skip: process.platform === 'win32' && 'POSIX only: a Windows account needs a privilege to make a folder link' }, () => {
    const holder = mkdtempSync(path.join(tmpdir(), 'aim-linux-linkroot-'));
    try {
      const target = path.join(holder, 'target');
      mkdirSync(target);
      writeFileSync(path.join(target, 'x.txt'), 'x');
      chmodSync(path.join(target, 'x.txt'), 0o444);
      chmodSync(target, 0o555);
      const link = path.join(holder, 'link');
      symlinkSync(target, link);
      const before = [statSync(target).mode, statSync(path.join(target, 'x.txt')).mode];
      const touched = [];
      assert.throws(() => makeTreeWritable(link, (file) => touched.push(file)), /is a symbolic link/);
      assert.throws(() => makeTreeReadOnly(link, (file) => touched.push(file)), /is a symbolic link/);
      assert.deepEqual(touched, []);
      assert.deepEqual([statSync(target).mode, statSync(path.join(target, 'x.txt')).mode], before);
    } finally {
      chmodSync(path.join(holder, 'target'), 0o755);
      rmSync(holder, { recursive: true, force: true });
    }
  });

  it('gives the owner the write bit back under a folder, and does nothing for one that is not there', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'aim-linux-rw-'));
    try {
      writeFileSync(path.join(root, 'x'), 'x');
      const calls = [];
      makeTreeWritable(root, (file, mode) => calls.push([path.basename(file), mode & 0o200]));
      assert.ok(calls.length >= 2);
      assert.ok(calls.every(([, bit]) => bit === 0o200));
      makeTreeWritable(path.join(root, 'missing'), () => assert.fail('chmod of nothing'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves a link alone and follows none (POSIX only: a link to a folder outside the tree is the case)', { skip: process.platform === 'win32' && 'POSIX only: a Windows account needs a privilege to make a file link' }, () => {
    const root = mkdtempSync(path.join(tmpdir(), 'aim-linux-link-'));
    const outside = mkdtempSync(path.join(tmpdir(), 'aim-linux-out-'));
    try {
      writeFileSync(path.join(outside, 'o.txt'), 'o');
      symlinkSync(outside, path.join(root, 'to-outside'));
      const touched = [];
      makeTreeReadOnly(root, (file) => touched.push(file));
      assert.deepEqual(touched, [root]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('stops a process of this user from making a file or a folder where the write bits are gone, and from nothing once they are back (Linux only: the real modes, as an unprivileged user)', { skip: (process.platform !== 'linux' && 'Linux only: the real write bits of a real folder') || (process.getuid?.() === 0 && 'an unprivileged user only: the superuser ignores the write bits, so nothing would refuse') }, () => {
    const root = mkdtempSync(path.join(tmpdir(), 'aim-linux-modes-'));
    try {
      mkdirSync(path.join(root, 'deep'));
      writeFileSync(path.join(root, 'deep', 'x.txt'), 'x');
      const restore = makeTreeReadOnly(root);
      assert.throws(() => writeFileSync(path.join(root, 'new.txt'), 'n'), { code: 'EACCES' });
      assert.throws(() => writeFileSync(path.join(root, 'deep', 'new.txt'), 'n'), { code: 'EACCES' });
      assert.throws(() => writeFileSync(path.join(root, 'deep', 'x.txt'), 'changed'), { code: 'EACCES' });
      assert.equal(statSync(path.join(root, 'deep', 'x.txt')).mode & 0o222, 0);
      restore();
      writeFileSync(path.join(root, 'deep', 'new.txt'), 'n');
      assert.equal(readFileSync(path.join(root, 'deep', 'new.txt'), 'utf8'), 'n');
    } finally {
      makeTreeWritable(root);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('endTreeLinux', () => {
  const listing = [
    { pid: 10, ppid: 1, started: '100', name: 'aim', state: 'S' },
    { pid: 11, ppid: 10, started: '110', name: 'node', state: 'S' },
    { pid: 12, ppid: 11, started: '120', name: 'ffmpeg', state: 'S' },
    { pid: 13, ppid: 10, started: '90', name: 'stranger', state: 'S' },
    { pid: 20, ppid: 1, started: '200', name: 'other', state: 'S' },
  ];
  /** A child handle as Node's `ChildProcess` shows it: its pid, whether it ended (`exitCode`, `signalCode`) and `kill`. */
  const handle = (pid, over = {}) => {
    const signals = [];
    return { pid, exitCode: null, signalCode: null, kill: (signal) => signals.push(signal), signals, ...over };
  };

  it('ends the tree below the pid with SIGKILL, deepest first, once the process is the one recorded, and a process that began before its parent is no part of it', async () => {
    const kills = [];
    await endTreeLinux(10, { list: () => Promise.resolve(listing), kill: (pid, signal) => kills.push([pid, signal]), started: '100' });
    assert.deepEqual(kills, [[12, 'SIGKILL'], [11, 'SIGKILL'], [10, 'SIGKILL']]);
  });

  it('signals nothing when the pid now belongs to another process (its start time is not the recorded one: a pid is reused), and nothing for a pid that is not listed', async () => {
    const kills = [];
    await endTreeLinux(10, { list: () => Promise.resolve(listing), kill: (pid) => kills.push(pid), started: '99' });
    await endTreeLinux(99, { list: () => Promise.resolve(listing), kill: (pid) => kills.push(pid), started: '1' });
    assert.deepEqual(kills, []);
  });

  it('refuses to signal a process it neither holds nor has a recorded start time of', async () => {
    await assert.rejects(endTreeLinux(10, { list: () => Promise.resolve(listing), kill: () => assert.fail('signalled') }), /start time of a process it does not hold/);
  });

  it('ends a process it holds through its handle, and the tree below it by pid; a handle that has ended is not signalled and neither is its pid', async () => {
    const kills = [];
    const held = handle(10);
    await endTreeLinux(10, { list: () => Promise.resolve(listing), kill: (pid) => kills.push(pid), child: held });
    assert.deepEqual(kills, [12, 11]);
    assert.deepEqual(held.signals, ['SIGKILL']);
    const gone = handle(10, { exitCode: 0 });
    kills.length = 0;
    await endTreeLinux(10, { list: () => Promise.resolve(listing), kill: (pid) => kills.push(pid), child: gone });
    assert.deepEqual(kills, []);
    assert.deepEqual(gone.signals, []);
    const killed = handle(10, { signalCode: 'SIGKILL' });
    await endTreeLinux(10, { list: () => Promise.resolve(listing), kill: (pid) => kills.push(pid), child: killed });
    assert.deepEqual(kills.concat(killed.signals), []);
  });

  it('goes on when a process is already gone', async () => {
    const seen = [];
    await endTreeLinux(10, { list: () => Promise.resolve(listing), kill: (pid) => { seen.push(pid); throw Object.assign(new Error('gone'), { code: 'ESRCH' }); }, started: '100' });
    assert.deepEqual(seen, [12, 11, 10]);
  });
});

describe('pidAliveLinux', () => {
  const stat = (state) => `7 (aim) ${state} 1 7 7 0 -1 4194560 100 0 0 0 1 1 0 0 20 0 1 0 12345 1000 100 18446744073709551615`;

  it('is true for a running or sleeping process, false for a zombie (it has ended and waits to be reaped), a dead one and one that is not there', () => {
    assert.equal(pidAliveLinux(7, () => stat('S')), true);
    assert.equal(pidAliveLinux(7, () => stat('R')), true);
    assert.equal(pidAliveLinux(7, () => stat('Z')), false);
    assert.equal(pidAliveLinux(7, () => stat('X')), false);
    assert.equal(pidAliveLinux(7, () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); }), false);
    assert.equal(pidAliveLinux(7, () => 'not a stat'), false);
  });
});

describe('the folder --app names, before anything is touched', () => {
  const made = [];
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const temp = () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aim-app-folder-'));
    made.push(dir);
    return dir;
  };
  /** A folder that holds what an app folder holds at the top: the program, the sandbox helper and resources/aim. */
  const appLike = (dir) => {
    mkdirSync(path.join(dir, 'resources', 'aim'), { recursive: true });
    writeFileSync(path.join(dir, 'aim'), '');
    writeFileSync(path.join(dir, 'chrome-sandbox'), '');
    return dir;
  };
  const work = { smokeDir: path.join(path.sep, 'w', 'dist', 'desktop-smoke'), logsDir: path.join(path.sep, 'w', 'dist', 'desktop-smoke-logs') };

  it('has nothing to say of a folder that holds the program aim, chrome-sandbox and resources/aim', () => {
    assert.equal(appFolderProblem(appLike(temp()), work), undefined);
  });

  it('says in a sentence of its own that the folder is missing, is a file, is empty, or lacks the program, the sandbox helper or resources/aim', () => {
    const dir = temp();
    assert.match(appFolderProblem(path.join(dir, 'nothing'), work), /^preflight:app: --app names .*nothing, which does not exist/);
    writeFileSync(path.join(dir, 'a-file'), 'x');
    assert.match(appFolderProblem(path.join(dir, 'a-file'), work), /a-file, which is a file, not the folder that holds the program aim/);
    const empty = path.join(dir, 'empty');
    mkdirSync(empty);
    assert.match(appFolderProblem(empty, work), /which holds no program aim/);
    const noHelper = appLike(path.join(dir, 'nohelper'));
    rmSync(path.join(noHelper, 'chrome-sandbox'));
    assert.match(appFolderProblem(noHelper, work), /which holds no chrome-sandbox/);
    const noServer = appLike(path.join(dir, 'noserver'));
    rmSync(path.join(noServer, 'resources'), { recursive: true });
    assert.match(appFolderProblem(noServer, work), /which holds no resources\/aim folder/);
    const aimIsAFolder = appLike(path.join(dir, 'aimfolder'));
    rmSync(path.join(aimIsAFolder, 'aim'));
    mkdirSync(path.join(aimIsAFolder, 'aim'));
    assert.match(appFolderProblem(aimIsAFolder, work), /which holds no program aim/);
  });

  it('refuses a folder inside the smoke\'s own work folder or its logs folder, which the run deletes before it reads anything', () => {
    const dir = temp();
    const mine = { smokeDir: path.join(dir, 'dist', 'desktop-smoke'), logsDir: path.join(dir, 'dist', 'desktop-smoke-logs') };
    const inside = appLike(path.join(mine.smokeDir, 'work', 'app'));
    assert.match(appFolderProblem(inside, mine), /is inside .*desktop-smoke, which the run deletes/);
    const inLogs = appLike(path.join(mine.logsDir, 'app'));
    assert.match(appFolderProblem(inLogs, mine), /is inside .*desktop-smoke-logs, which the run deletes/);
    assert.match(appFolderProblem(appLike(mine.smokeDir), mine), /is inside .*desktop-smoke, which the run deletes/);
    const outside = appLike(path.join(dir, 'dist', 'desktop-smoke-other'));
    assert.equal(appFolderProblem(outside, mine), undefined, 'a folder that only starts with the same letters is not inside');
  });
  it('compares path segments, not a string prefix: a folder whose name merely begins with two dots, inside the work folder, is inside it', () => {
    const dir = temp();
    const mine = { smokeDir: path.join(dir, 'dist', 'desktop-smoke'), logsDir: path.join(dir, 'dist', 'desktop-smoke-logs') };
    assert.match(appFolderProblem(appLike(path.join(mine.smokeDir, '..x')), mine), /is inside .*desktop-smoke, which the run deletes/);
  });

  it('follows a real link: a link to a folder inside the work folder is inside it (POSIX only: a file link needs a privilege on Windows)', { skip: process.platform === 'win32' && 'POSIX only: a Windows account needs a privilege to make a folder link' }, () => {
    const dir = temp();
    const mine = { smokeDir: path.join(dir, 'dist', 'desktop-smoke'), logsDir: path.join(dir, 'dist', 'desktop-smoke-logs') };
    const real = appLike(path.join(mine.smokeDir, 'work', 'app'));
    const link = path.join(dir, 'link-to-app');
    symlinkSync(real, link);
    assert.match(appFolderProblem(link, mine), /is inside .*desktop-smoke, which the run deletes/);
    const elsewhere = appLike(path.join(dir, 'elsewhere'));
    const other = path.join(dir, 'link-to-elsewhere');
    symlinkSync(elsewhere, other);
    assert.equal(appFolderProblem(other, mine), undefined);
  });

  it('says that a folder cannot be read, with the error\'s code, where it holds no program only when it can be read and has none', () => {
    const denied = (code) => () => {
      throw Object.assign(new Error(code), { code });
    };
    assert.match(appFolderProblem('/x', { ...work, stat: denied('EACCES') }), /^preflight:app: --app names \/x, which cannot be read \(EACCES\)$/);
    assert.match(appFolderProblem('/x', { ...work, stat: denied('ENOENT') }), /which does not exist$/);
    const onlyTheFolder = (file) => {
      if (file === '/x') return { isDirectory: () => true };
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    };
    assert.match(appFolderProblem('/x', { ...work, stat: onlyTheFolder }), /which cannot be read \(EACCES\)/);
    const nothingInside = (file) => {
      if (file === '/x') return { isDirectory: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    assert.match(appFolderProblem('/x', { ...work, stat: nothingInside }), /which holds no program aim/);
  });
});

describe('the order of the checks of the app folder', () => {
  const spies = (problems) => {
    const order = [];
    return {
      order,
      steps: { layout: () => { order.push('layout'); return problems; }, cards: () => { order.push('cards'); return Promise.resolve(); }, tidy: () => { order.push('tidy'); return Promise.resolve(); } },
    };
  };

  it('runs the layout rule before the fixture cards and before anything is ended or deleted, and goes no further for a folder that is not the app', async () => {
    const wrong = spies(['resources/aim/start.mjs is missing']);
    assert.deepEqual(await checkAppFolder(wrong.steps), ['resources/aim/start.mjs is missing']);
    assert.deepEqual(wrong.order, ['layout']);
    const right = spies([]);
    assert.deepEqual(await checkAppFolder(right.steps), []);
    assert.deepEqual(right.order, ['layout', 'cards', 'tidy']);
  });
});

describe('the layout rule and the places of the app', () => {
  it('checks the folder with the repository\'s own rule for the Linux app: checkLayout of scripts/build-desktop.mjs, target linux, this machine\'s architecture', () => {
    const seen = [];
    const problems = layoutProblems('/app', { version: '1.19.0', arch: 'arm64', check: (...args) => { seen.push(args); return ['x is missing']; } });
    assert.deepEqual(problems, ['x is missing']);
    assert.deepEqual(seen, [['/app', { version: '1.19.0', target: 'linux', arch: 'arm64', key: 'linux-arm64' }]]);
  });

  it('puts the program, the sandbox helper, the app\'s Node and its tools where the app\'s layout does', () => {
    assert.deepEqual(linuxProgramsOf('/opt/AIM', 'x64'), { exe: '/opt/AIM/aim', helper: '/opt/AIM/chrome-sandbox', node: '/opt/AIM/resources/aim/node/bin/node', toolsDir: '/opt/AIM/resources/aim/tools/linux-x64' });
    assert.equal(linuxProgramsOf('/opt/AIM', 'arm64').toolsDir, '/opt/AIM/resources/aim/tools/linux-arm64');
  });

  it('reads the mode of the sandbox helper, and says nothing when there is none', () => {
    assert.equal(helperMode('/x', () => ({ mode: 0o100755 })), 0o100755);
    assert.equal(helperMode('/x', () => { throw new Error('ENOENT'); }), undefined);
  });

  it('refuses the superuser with a sentence, and nobody else', () => {
    assert.match(rootRefusal(0), /^preflight:app: refused: this is the superuser\./);
    assert.equal(rootRefusal(1000), undefined);
    assert.equal(rootRefusal(undefined), undefined);
  });
});

describe('the stand-in of the Linux runs', () => {
  const stand = [];
  afterEach(() => {
    for (const one of stand.splice(0)) one.stop();
  });

  /** Connects to `port`, sends `bytes` (nothing when empty), and ends the connection. */
  const connect = (port, bytes) =>
    new Promise((resolve, reject) => {
      const socket = net.connect({ port, host: '127.0.0.1' }, () => {
        if (bytes !== '') socket.write(bytes);
        socket.end();
      });
      socket.on('close', resolve);
      socket.on('error', reject);
    });

  it('waits to be told, then holds the port on the loopback address and says so; a connection with no bytes is a connection, a request is told by its first line and by whether it carried the secret header, bytes that are no request are told too', async () => {
    const [port] = await freePorts(1);
    const made = standinProcess(process.execPath, port, {}, { script: STANDIN_SCRIPT_LINUX, stopSignal: 'SIGKILL' });
    stand.push(made);
    await made.ready;
    assert.equal(made.said().trim(), 'waiting');
    assert.equal(await made.listen(10_000), true);
    await connect(port, '');
    await sleepMs(100);
    assert.match(made.said(), /connection\n/);
    assert.deepEqual(standinRequests(made.said()), [], 'it says it was sent a request after a connection with none');
    await connect(port, 'GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
    await connect(port, 'GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nX-AIM-Desktop: a-secret\r\n\r\n');
    await connect(port, 'POST /api/other HTTP/1.1\r\n\r\n');
    await connect(port, '\u0016\u0003\u0001 raw bytes, no end of headers');
    await sleepMs(200);
    assert.deepEqual(standinRequests(made.said()), [
      { line: 'GET /api/health HTTP/1.1', header: false },
      { line: 'GET /api/health HTTP/1.1', header: true },
      { line: 'POST /api/other HTTP/1.1', header: false },
      { line: '\u0016\u0003\u0001 raw bytes, no end of headers', header: false },
    ]);
  });

  it('tells every request it can tell apart on one connection, in order: one after the other, one with a body, and two that arrive in the same chunk', async () => {
    const [port] = await freePorts(1);
    const made = standinProcess(process.execPath, port, {}, { script: STANDIN_SCRIPT_LINUX, stopSignal: 'SIGKILL' });
    stand.push(made);
    await made.ready;
    assert.equal(await made.listen(10_000), true);
    await new Promise((resolve, reject) => {
      const socket = net.connect({ port, host: '127.0.0.1' }, async () => {
        socket.write('GET /api/health HTTP/1.1\r\nHost: x\r\n\r\n');
        await sleepMs(100);
        socket.write('POST /api/state HTTP/1.1\r\nContent-Length: 5\r\n\r\nhello');
        await sleepMs(100);
        socket.write('GET /a HTTP/1.1\r\n\r\nGET /b HTTP/1.1\r\nX-AIM-Desktop: s\r\n\r\n');
        await sleepMs(100);
        socket.end();
      });
      socket.on('close', resolve);
      socket.on('error', reject);
    });
    await sleepMs(100);
    assert.deepEqual(standinRequests(made.said()), [
      { line: 'GET /api/health HTTP/1.1', header: false },
      { line: 'POST /api/state HTTP/1.1', header: false },
      { line: 'GET /a HTTP/1.1', header: false },
      { line: 'GET /b HTTP/1.1', header: true },
    ]);
  });

  it('hears a signal, so a smoke can tell it was signalled: a SIGTERM is obeyed (the program ends, as a leftover AIM web does), any other is not (POSIX only: a Windows process has no catchable signal)', { skip: process.platform === 'win32' && 'POSIX only: Windows has no catchable signal for a child process' }, async () => {
    const [port] = await freePorts(1);
    const made = standinProcess(process.execPath, port, {}, { script: STANDIN_SCRIPT_LINUX, stopSignal: 'SIGKILL' });
    stand.push(made);
    await made.ready;
    assert.equal(await made.listen(10_000), true);
    const heard = async (word) => {
      for (let tries = 0; tries < 50 && !made.said().includes(word); tries += 1) await sleepMs(50); // NOSONAR S9382: a poll
      return made.said().includes(word);
    };
    process.kill(made.pid, 'SIGHUP');
    assert.equal(await heard('signalled:SIGHUP'), true);
    await connect(port, '');
    process.kill(made.pid, 'SIGTERM');
    assert.equal(await heard('signalled:SIGTERM'), true);
    let code;
    for (let tries = 0; tries < 100 && code === undefined; tries += 1) {
      try {
        await connect(port, '');
      } catch (refused) {
        code = refused.code;
      }
      if (code === undefined) await sleepMs(50); // NOSONAR S9382: a poll
    }
    assert.equal(code, 'ECONNREFUSED', 'it ended on the SIGTERM and holds the port no more');
  });
});
