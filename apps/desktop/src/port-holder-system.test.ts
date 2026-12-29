import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { lockPipeName } from './lock-reader.ts';
import type { ProcFs } from './proc-linux.ts';
import { effectiveConfigDir } from './server.ts';
import type { RunTool } from './port-holder.ts';
import { configLockHeld, configLockToken, lockReadersFor, processAlive, runTool, signalProcess, sleepMs, systemPortHolders, textOrUndefined, tokenSid } from './port-holder-system.ts';

describe('runTool (the real program behind the port holder, run here on this Node)', () => {
  it('resolves with what the program printed, given its arguments as an array and not through a shell', async () => {
    const out = await runTool(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', 'a b; & echo no'], 20_000);
    expect(out).toBe('a b; & echo no');
  });

  it('rejects when the program exits with an error', async () => {
    await expect(runTool(process.execPath, ['-e', 'process.exit(3)'], 20_000)).rejects.toThrow();
  });

  it('rejects when the program cannot be started', async () => {
    await expect(runTool(`${process.execPath}.does-not-exist`, [], 20_000)).rejects.toThrow();
  });

  it('ends a program that runs past its bound', async () => {
    // The program would run for a minute: that the call ends at all, within the runner's own bound for the case, is the proof that it was ended.
    await expect(runTool(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], 300)).rejects.toThrow();
  });
});

describe('tokenSid (the account the shell runs as is the token\'s, not the environment\'s)', () => {
  const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
  // What `whoami /user /fo csv /nh` printed on the development PC, with the name of a user whose letters the console's code page would spoil.
  const OUT = `"anna-pc\\Jos\u00e9","${SID}"\r\n`;
  const runner = (answer: string | Error) => {
    const calls: Array<{ file: string; args: string[]; boundMs: number }> = [];
    const run: RunTool = (file, args, boundMs) => {
      calls.push({ file, args, boundMs });
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    };
    return { run, calls };
  };

  it('is the SID whoami prints, from the program under SystemRoot, by absolute path with an argument array, whatever USERDOMAIN and USERNAME say', async () => {
    const { run, calls } = runner(OUT);
    const env = { SystemRoot: String.raw`D:\WinNT`, USERDOMAIN: 'WORKGROUP', USERNAME: 'someone-else' };
    expect(await tokenSid(env, run)).toBe(SID);
    expect(calls).toEqual([{ file: String.raw`D:\WinNT\System32\whoami.exe`, args: ['/user', '/fo', 'csv', '/nh'], boundMs: expect.any(Number) }]);
    expect(calls[0]?.boundMs).toBeGreaterThan(0);
  });

  it('looks under C:\\Windows when the environment has no SystemRoot, or an empty one (never a relative program)', async () => {
    for (const env of [{}, { SystemRoot: '' }]) {
      const { run, calls } = runner(OUT);
      expect(await tokenSid(env, run)).toBe(SID);
      expect(calls[0]?.file).toBe(String.raw`C:\Windows\System32\whoami.exe`);
    }
  });

  it('takes only the LAST field: a name that holds an SID-shaped part is never the account', async () => {
    expect(await tokenSid({}, runner(String.raw`"S-1-1-0\evil","${SID}"` + '\r\n').run)).toBe(SID);
    expect(await tokenSid({}, runner(String.raw`"pc\S-1-1-0","${SID}"`).run)).toBe(SID);
    expect(await tokenSid({}, runner(String.raw`"pc\S-1-1-0","not a sid"`).run)).toBeUndefined();
    expect(await tokenSid({}, runner(String.raw`"pc\S-1-1-0"`).run)).toBeUndefined();
  });

  it('is unknown when whoami fails or prints no SID: nothing is then the user\'s own', async () => {
    expect(await tokenSid({}, runner(new Error('whoami.exe is missing')).run)).toBeUndefined();
    expect(await tokenSid({}, runner('ERROR: nothing').run)).toBeUndefined();
    expect(await tokenSid({}, runner('').run)).toBeUndefined();
  });
});

describe('textOrUndefined', () => {
  it('is the text, undefined when the file is not there, and a rejection for any other failure', async () => {
    expect(await textOrUndefined(() => Promise.resolve('{"pid":4}'), 'x')).toBe('{"pid":4}');
    expect(await textOrUndefined(() => Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' })), 'x')).toBeUndefined();
    await expect(textOrUndefined(() => Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' })), 'x')).rejects.toThrow('busy');
  });

  it('reads the file it was given', async () => {
    const asked: string[] = [];
    await textOrUndefined((file) => {
      asked.push(file);
      return Promise.resolve('');
    }, 'aim.lock');
    expect(asked).toEqual(['aim.lock']);
  });
});

describe('processAlive', () => {
  it('is true when the signal reaches the process, or is refused for rights, and false when there is no such process', () => {
    const killing = (code: string | undefined) => () => {
      if (code !== undefined) throw Object.assign(new Error(code), { code });
    };
    expect(processAlive(4, killing(undefined))).toBe(true);
    expect(processAlive(4, killing('EPERM'))).toBe(true);
    expect(processAlive(4, killing('ESRCH'))).toBe(false);
  });

  it('asks with the pid and the signal 0, which ends nothing', () => {
    const calls: Array<[number, number]> = [];
    processAlive(4242, (pid, signal) => calls.push([pid, signal]));
    expect(calls).toEqual([[4242, 0]]);
  });
});

const PLATFORMS = ['win32', 'linux'] as const;

describe('configLockHeld (the one reader of the config folder lock, over a real folder)', () => {
  const folders: string[] = [];
  const folderWith = async (lock: string | undefined): Promise<string> => {
    const folder = await mkdtemp(path.join(tmpdir(), 'aim-lock-'));
    folders.push(folder);
    if (lock !== undefined) await writeFile(path.join(folder, 'aim.lock'), lock);
    return folder;
  };
  afterEach(async () => {
    await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
  });

  it('is false when there is no lock, or it names a process that is gone', async () => {
    for (const platform of PLATFORMS) {
      expect(await configLockHeld(await folderWith(undefined), platform), platform).toBe(false);
      expect(await configLockHeld(await folderWith(JSON.stringify({ pid: 2_147_483_000 })), platform), platform).toBe(false);
    }
  });

  // The host's own name: a Windows named pipe, or a socket file in the temp folder, which is what the worker listens on there.
  it('a stale lock whose pid is alive (this process stands for the stranger that took it) is free when the pipe or socket it names does not exist, and held when it answers (a real one)', async () => {
    const platform = process.platform === 'win32' ? 'win32' : 'linux';
    const token = randomUUID();
    const lock = JSON.stringify({ pid: process.pid, started: new Date().toISOString(), token, proof: 'pipe' });
    expect(await configLockHeld(await folderWith(lock), platform)).toBe(false);
    const server = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(lockPipeName(token, platform), resolve));
    try {
      expect(await configLockHeld(await folderWith(lock), platform)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('is true when the lock names a live process (this one), and when it cannot be understood', async () => {
    for (const platform of PLATFORMS) {
      expect(await configLockHeld(await folderWith(JSON.stringify({ pid: process.pid })), platform), platform).toBe(true);
      expect(await configLockHeld(await folderWith('not json'), platform), platform).toBe(true);
    }
  });

  describe('on Linux, the worker\'s own lock (its boot id and the start time of its pid, read from /proc)', () => {
    const BOOT = '0b9c1f64-3d7e-4a52-9c8e-6f1a2b3c4d5e';
    /** A /proc with this pid's stat and the boot id (each undefined when it is not there), made the way the kernel prints them. */
    function procWith(over: { stat?: string; boot?: string }): ProcFs {
      const files = new Map<string, string>();
      if (over.boot !== undefined) files.set('/proc/sys/kernel/random/boot_id', `${over.boot}\n`);
      if (over.stat !== undefined) files.set(`/proc/${process.pid}/stat`, over.stat);
      const refuse = (path: string): Promise<never> => Promise.reject(Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' }));
      return { readText: (path) => (files.has(path) ? Promise.resolve(files.get(path) ?? '') : refuse(path)), readLink: refuse, list: refuse, realPath: refuse };
    }
    const statOf = (ticks: number): string => `${process.pid} (a) b) S 1 1 1 0 -1 4194560 10 0 0 0 1 1 0 0 20 0 1 0 ${ticks} 1000 100`;
    /** The lock the worker writes on Linux: no proof, the pid, its boot id and its start ticks. */
    const lockWith = (over: Record<string, unknown> = {}): string =>
      JSON.stringify({ pid: process.pid, started: '2020-01-01T00:00:00.000Z', token: randomUUID(), bootId: BOOT, procStart: '5000', ...over });

    it('is held when the boot id and the start time of the pid are the lock\'s, however old its clock stamp is', async () => {
      expect(await configLockHeld(await folderWith(lockWith()), 'linux', procWith({ boot: BOOT, stat: statOf(5000) }))).toBe(true);
    });

    it('is free when the lock is from another boot, or its pid has been taken by a process that started at another time', async () => {
      expect(await configLockHeld(await folderWith(lockWith()), 'linux', procWith({ boot: 'another-boot', stat: statOf(5000) }))).toBe(false);
      expect(await configLockHeld(await folderWith(lockWith()), 'linux', procWith({ boot: BOOT, stat: statOf(6000) }))).toBe(false);
    });

    it('is held when /proc says nothing and the lock\'s boot id is all there is (the same boot id is held without the clock), and free when its stamp is old and there is nothing to compare', async () => {
      expect(await configLockHeld(await folderWith(lockWith()), 'linux', procWith({ boot: BOOT }))).toBe(true);
      expect(await configLockHeld(await folderWith(lockWith({ bootId: undefined })), 'linux', procWith({}))).toBe(false);
    });

    it('reads no /proc on Windows: the same lock is judged by its stamp alone', async () => {
      const reads: string[] = [];
      const proc: ProcFs = { ...procWith({}), readText: (path) => (reads.push(path), Promise.reject(new Error('no /proc'))) };
      expect(await configLockHeld(await folderWith(lockWith()), 'win32', proc)).toBe(false);
      expect(reads).toEqual([]);
    });
  });
});

describe('configLockToken (over a real folder)', () => {
  const folders: string[] = [];
  afterEach(async () => {
    await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
  });

  it("is the lock's token, and undefined with no lock, a lock with no token, or a lock that is not one", async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'aim-token-'));
    folders.push(folder);
    expect(await configLockToken(folder)).toBeUndefined();
    await writeFile(path.join(folder, 'aim.lock'), JSON.stringify({ pid: 4242, token: 'abc' }));
    expect(await configLockToken(folder)).toBe('abc');
    await writeFile(path.join(folder, 'aim.lock'), JSON.stringify({ pid: 4242 }));
    expect(await configLockToken(folder)).toBeUndefined();
    await writeFile(path.join(folder, 'aim.lock'), 'not json');
    expect(await configLockToken(folder)).toBeUndefined();
    expect(await configLockToken(path.join(folder, 'no-such-folder'))).toBeUndefined();
  });
});

describe('the config folder the shell reads is the one the worker uses (serverEnv\'s override rule)', () => {
  const folders: string[] = [];
  afterEach(async () => {
    await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
  });
  const folder = async (lock?: Record<string, unknown>): Promise<string> => {
    const made = await mkdtemp(path.join(tmpdir(), 'aim-eff-'));
    folders.push(made);
    if (lock !== undefined) await writeFile(path.join(made, 'aim.lock'), JSON.stringify(lock));
    return made;
  };
  const held = { pid: process.pid, token: 'live-token' };

  it('is the shell\'s AIM_CONFIG_DIR when it is not blank, else the plan\'s (the rule of serverEnv)', () => {
    expect(effectiveConfigDir({ AIM_CONFIG_DIR: '/mine/config' }, '/default/config')).toBe('/mine/config');
    for (const blank of [undefined, '', '   ']) expect(effectiveConfigDir({ AIM_CONFIG_DIR: blank }, '/default/config')).toBe('/default/config');
    expect(effectiveConfigDir({}, '/default/config')).toBe('/default/config');
  });

  it('every reader reads the override\'s folder: a lock placed only there is seen, a lock placed only in the default folder is not', async () => {
    const override = await folder({ ...held, token: 'in-override' });
    const fallback = await folder({ ...held, token: 'in-default' });
    const withOverride = lockReadersFor({ AIM_CONFIG_DIR: override }, fallback, process.platform === 'win32' ? 'win32' : 'linux');
    expect(await withOverride.lockToken()).toBe('in-override');
    expect(await withOverride.lockHeld()).toBe(true);
    // A folder with no lock of its own is free, whatever the default folder holds.
    const empty = await folder();
    const readers = lockReadersFor({ AIM_CONFIG_DIR: empty }, fallback, process.platform === 'win32' ? 'win32' : 'linux');
    expect(await readers.lockToken()).toBeUndefined();
    expect(await readers.lockHeld()).toBe(false);
    // With no override the plan's folder is read.
    const plain = lockReadersFor({}, fallback, process.platform === 'win32' ? 'win32' : 'linux');
    expect(await plain.lockToken()).toBe('in-default');
    expect(await plain.lockHeld()).toBe(true);
  });

  it('a start with the override is not delayed: the worker\'s new token in the override\'s folder is seen as a change from the one before', async () => {
    const override = await folder({ ...held, token: 'previous-run' });
    const readers = lockReadersFor({ AIM_CONFIG_DIR: override }, await folder(), process.platform === 'win32' ? 'win32' : 'linux');
    const before = await readers.lockToken();
    await writeFile(path.join(override, 'aim.lock'), JSON.stringify({ ...held, token: 'this-start' }));
    const now = await readers.lockToken();
    expect(before).toBe('previous-run');
    expect(now).toBe('this-start');
    expect(now).not.toBe(before);
  });
});

describe('signalProcess and sleepMs (the real signal and pause behind the Linux port reader)', () => {
  it('signalProcess ends a process this test started, and throws with the error code for one that is not there', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    // A child that started has a process id; none would be pid 0, which is the whole process group of this test.
    const { pid } = child;
    if (pid === undefined) throw new Error('the child has no process id');
    signalProcess(pid, 'SIGTERM');
    await exited;
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    expect(() => signalProcess(pid, 'SIGKILL')).toThrow();
  }, 20_000);

  it('sleepMs resolves after the pause', async () => {
    await expect(sleepMs(1)).resolves.toBeUndefined();
  });
});

describe('systemPortHolders (the reader of the shell\'s own system, one for each platform)', () => {
  const base = { env: {}, serverNode: '/opt/AIM/resources/aim/node/bin/node', configDir: '/home/me/config', lockHeld: () => Promise.resolve(false) };

  it('is a reader for each system when the shell knows its user id, with the lock the shell reads', () => {
    for (const platform of ['linux', 'win32'] as const) {
      const holders = systemPortHolders({ ...base, platform, uid: 1000 });
      expect(holders, platform).toBeDefined();
      expect(holders?.lockHeld, platform).toBe(base.lockHeld);
    }
  });

  it('on Windows needs no user id (the account is the token\'s)', () => {
    expect(systemPortHolders({ ...base, platform: 'win32', uid: undefined })).toBeDefined();
  });

  it('on Linux without a user id names no reader: nothing could be judged own', () => {
    expect(systemPortHolders({ ...base, platform: 'linux', uid: undefined })).toBeUndefined();
  });
});
