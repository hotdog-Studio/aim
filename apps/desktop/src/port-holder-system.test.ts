import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { lockPipeName } from './lock-reader.ts';
import { effectiveConfigDir } from './server.ts';
import type { RunTool } from './port-holder.ts';
import { configLockHeld, configLockToken, currentUid, lockReadersFor, processAlive, procFs, runTool, textOrUndefined, tokenSid } from './port-holder-system.ts';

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
    const started = Date.now();
    await expect(runTool(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], 300)).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(15_000);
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
    expect(await configLockHeld(await folderWith(undefined))).toBe(false);
    expect(await configLockHeld(await folderWith(JSON.stringify({ pid: 2_147_483_000 })))).toBe(false);
  });

  it('a stale lock whose pid is alive (this process stands for the stranger that took it) is free when the pipe it names does not exist, and held when it answers', async () => {
    const token = randomUUID();
    const lock = JSON.stringify({ pid: process.pid, started: new Date().toISOString(), token, proof: 'pipe' });
    expect(await configLockHeld(await folderWith(lock))).toBe(false);
    const server = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(lockPipeName(token), resolve));
    try {
      expect(await configLockHeld(await folderWith(lock))).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('is true when the lock names a live process (this one), and when it cannot be understood', async () => {
    expect(await configLockHeld(await folderWith(JSON.stringify({ pid: process.pid })))).toBe(true);
    expect(await configLockHeld(await folderWith('not json'))).toBe(true);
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
    const withOverride = lockReadersFor({ AIM_CONFIG_DIR: override }, fallback);
    expect(await withOverride.lockToken()).toBe('in-override');
    expect(await withOverride.lockHeld()).toBe(true);
    // A folder with no lock of its own is free, whatever the default folder holds.
    const empty = await folder();
    const readers = lockReadersFor({ AIM_CONFIG_DIR: empty }, fallback);
    expect(await readers.lockToken()).toBeUndefined();
    expect(await readers.lockHeld()).toBe(false);
    // With no override the plan's folder is read.
    const plain = lockReadersFor({}, fallback);
    expect(await plain.lockToken()).toBe('in-default');
    expect(await plain.lockHeld()).toBe(true);
  });

  it('a start with the override is not delayed: the worker\'s new token in the override\'s folder is seen as a change from the one before', async () => {
    const override = await folder({ ...held, token: 'previous-run' });
    const readers = lockReadersFor({ AIM_CONFIG_DIR: override }, await folder());
    const before = await readers.lockToken();
    await writeFile(path.join(override, 'aim.lock'), JSON.stringify({ ...held, token: 'this-start' }));
    const now = await readers.lockToken();
    expect(before).toBe('previous-run');
    expect(now).toBe('this-start');
    expect(now).not.toBe(before);
  });
});

describe('currentUid (the shell\'s own user id, which a Linux holder\'s owner is compared with)', () => {
  it('is the id as text, and unknown where the system has none (Windows) or will not say', () => {
    expect(currentUid(() => 1000)).toBe('1000');
    expect(currentUid(() => 0)).toBe('0');
    expect(currentUid(undefined)).toBeUndefined();
    expect(currentUid(() => -1)).toBeUndefined();
  });
});

describe('procFs (the real reader behind the Linux port holder, run on a made folder and on a child this test starts)', () => {
  it('reads the text of a file, lists a folder and gives the real path of a file; an error carries its code', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'aim-procfs-'));
    try {
      await writeFile(path.join(folder, 'file.txt'), 'text');
      expect(await procFs.readText(path.join(folder, 'file.txt'))).toBe('text');
      expect(await procFs.list(folder)).toEqual(['file.txt']);
      expect(await procFs.realPath(path.join(folder, 'file.txt'))).toBe(await realpath(path.join(folder, 'file.txt')));
      await expect(procFs.readText(path.join(folder, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(procFs.readLink(path.join(folder, 'file.txt'))).rejects.toThrow();
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('sleeps for the time it is given', async () => {
    const started = performance.now();
    await procFs.sleep(30);
    expect(performance.now() - started).toBeGreaterThanOrEqual(25);
  });

  it('sends the signal it is given to the pid it is given: a child this test started ends with SIGTERM', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    const ended = new Promise<{ code: number | null; signal: string | null }>((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    await new Promise<void>((resolve) => child.once('spawn', () => resolve()));
    procFs.signal(child.pid ?? 0, 'SIGTERM');
    // Linux reports the signal; Windows ends a process outright and reports exit code 1.
    const result = await ended;
    expect(result.signal === 'SIGTERM' || result.code === 1).toBe(true);
  });

  it('a signal to a pid that does not exist throws ESRCH', () => {
    expect(() => procFs.signal(2_147_483_000, 'SIGTERM')).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  });
});
