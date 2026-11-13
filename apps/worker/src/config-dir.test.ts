import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defaultDirs } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALREADY_RUNNING_EXIT,
  AlreadyRunning,
  ConfigDirNotPrivate,
  LOCK_FILE,
  accountOf,
  acquireInstanceLock,
  icaclsGrantArgs,
  icaclsPath,
  prepareConfigDir,
  principalsOf,
  processIsAlive,
  startFailure,
  strangersOf,
} from './config-dir.ts';
import { realRun } from './sys.ts';

let base: string;
beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'aim-cfgdir-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(base, { recursive: true, force: true });
});

const WIN_ENV = { SystemRoot: 'D:\\Win', USERDOMAIN: 'TEST-PC', USERNAME: 'alice', ProgramData: 'C:\\ProgramData', SystemDrive: 'C:' };
const ACCOUNT = 'TEST-PC\\alice';
const ICACLS = 'D:\\Win\\System32\\icacls.exe';

// What `icacls <dir>` printed on the development PC (Windows 11, English) for a folder made private by the call below, with the
// folder's path replaced by <DIR>; the first line starts with the path, the others are indented.
const PRIVATE_LIST =
  '<DIR> BUILTIN\\Administrators:(OI)(CI)(F)\n' +
  '                                                   NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\n' +
  '                                                   TEST-PC\\alice:(OI)(CI)(F)\n' +
  '\n' +
  'Successfully processed 1 files; Failed processing 0 files\r\n';
// A folder that inherited %ProgramData%'s list (the shape icacls prints for it; the Users and Everyone lines are what the check finds).
const OPEN_LIST =
  '<DIR> NT AUTHORITY\\SYSTEM:(I)(OI)(CI)(F)\n' +
  '       BUILTIN\\Administrators:(I)(OI)(CI)(F)\n' +
  '       BUILTIN\\Users:(I)(OI)(CI)(RX)\n' +
  '       Everyone:(I)(OI)(CI)(RX)\n' +
  '       BUILTIN\\Users:(I)(CI)(WD,AD,WEA,WA)\n' +
  '\n' +
  'Successfully processed 1 files; Failed processing 0 files\n';

interface Call {
  cmd: string;
  args: string[];
}

/** A runner that records its calls; an `icacls <dir>` read-back answers `list` (with <DIR> put back), a grant answers `grant`. */
function fakeRun(list: string, grant: 'ok' | Error = 'ok') {
  const calls: Call[] = [];
  const run = (cmd: string, args: string[]): Promise<{ stdout: string; stderr: string; code: number }> => {
    calls.push({ cmd, args });
    if (args.includes('/grant:r')) return grant === 'ok' ? Promise.resolve({ stdout: '', stderr: '', code: 0 }) : Promise.reject(grant);
    return Promise.resolve({ stdout: list.replace('<DIR>', args[0]!), stderr: '', code: 0 });
  };
  return { run, calls };
}

describe('the sample of icacls output', () => {
  it('reads as the three principals AIM grants, and as the extra ones on an inherited list', () => {
    const dir = 'C:\\Users\\x\\AppData\\Local\\Temp\\aim ic abc';
    expect(principalsOf(PRIVATE_LIST.replace('<DIR>', dir), dir)).toEqual(['BUILTIN\\Administrators', 'NT AUTHORITY\\SYSTEM', ACCOUNT]);
    expect(strangersOf(principalsOf(PRIVATE_LIST.replace('<DIR>', dir), dir), ACCOUNT)).toEqual([]);
    const open = principalsOf(OPEN_LIST.replace('<DIR>', dir), dir);
    expect(strangersOf(open, ACCOUNT)).toEqual(['BUILTIN\\Users', 'Everyone']);
  });

  it('strips the path however its case or form differs, and compares names without regard to case', () => {
    expect(principalsOf('c:\\data\\aim nt authority\\system:(F)', 'C:\\Data\\AIM')).toEqual(['nt authority\\system']);
    expect(principalsOf('C:/Data/AIM BUILTIN\\Administrators:(F)', 'C:/Data/AIM')).toEqual(['BUILTIN\\Administrators']);
    expect(principalsOf('C:\\Data\\AIM BUILTIN\\Administrators:(F)', 'C:/Data/AIM')).toEqual(['BUILTIN\\Administrators']);
    expect(strangersOf(['test-pc\\alice', 'nt authority\\system', 'builtin\\ADMINISTRATORS'], ACCOUNT)).toEqual([]);
  });

  it('takes a bare account name for any domain, and never a different name', () => {
    expect(strangersOf(['TEST-PC\\alice', 'TEST-PC\\guest'], 'alice')).toEqual(['TEST-PC\\guest']);
  });
});

describe('who runs AIM, and where icacls is', () => {
  it('names the account as DOMAIN\\name from the environment, else the OS user, and finds icacls under SystemRoot', () => {
    expect(accountOf({ USERDOMAIN: 'D', USERNAME: 'n' })).toBe('D\\n');
    expect(accountOf({ USERNAME: 'n' })).toBe('n');
    expect(accountOf({}, () => 'osuser')).toBe('osuser');
    expect(icaclsPath({ SystemRoot: 'D:\\Win' })).toBe(ICACLS);
    expect(icaclsPath({})).toBe('C:\\Windows\\System32\\icacls.exe');
  });

  it('grants the account, SYSTEM and Administrators (by SID) full control and removes the inherited entries', () => {
    expect(icaclsGrantArgs('C:\\ProgramData\\AIM', ACCOUNT)).toEqual([
      'C:\\ProgramData\\AIM',
      '/inheritance:r',
      '/grant:r',
      'TEST-PC\\alice:(OI)(CI)F',
      '*S-1-5-18:(OI)(CI)F',
      '*S-1-5-32-544:(OI)(CI)F',
    ]);
  });
});

describe.each(['win32', 'linux', 'darwin'] satisfies Platform[])('prepareConfigDir on %s', (platform) => {
  const win = platform === 'win32';

  it('creates the folder; on Windows a folder it created gets the private list, then the list is read back', async () => {
    const dir = path.join(base, 'new config');
    const { run, calls } = fakeRun(PRIVATE_LIST);
    const reports: string[] = [];
    await prepareConfigDir(dir, platform, {
      run,
      log: () => {},
      report: (m) => reports.push(m),
      env: { ...WIN_ENV, AIM_ALLOWED_ROOTS: 'D:\\Photos' },
    });
    expect((await stat(dir)).isDirectory()).toBe(true);
    expect(calls).toEqual(
      win
        ? [
            { cmd: ICACLS, args: icaclsGrantArgs(dir, ACCOUNT) },
            { cmd: ICACLS, args: [dir] },
          ]
        : [],
    );
    expect(reports).toEqual([]);
  });

  it('never rewrites the list of a folder that was there; the read-back raises one system.error naming the other accounts', async () => {
    const dir = path.join(base, 'existing');
    await mkdir(dir);
    const { run, calls } = fakeRun(OPEN_LIST);
    const reports: string[] = [];
    const lines: string[] = [];
    await prepareConfigDir(dir, platform, {
      run,
      log: (l) => lines.push(l),
      report: (m) => reports.push(m),
      env: { ...WIN_ENV, AIM_ALLOWED_ROOTS: 'D:\\Photos' },
    });
    expect(calls.filter((c) => c.args.includes('/grant:r'))).toEqual([]);
    expect(calls).toEqual(win ? [{ cmd: ICACLS, args: [dir] }] : []);
    const expected = win ? ['The AIM config folder can be read by other accounts: BUILTIN\\Users, Everyone'] : [];
    expect(reports).toEqual(expected);
    expect(lines).toEqual(expected);
  });

  it('creates the default import root when it is missing, with no list change, and leaves it alone when AIM_ALLOWED_ROOTS is set', async () => {
    const made: string[] = [];
    const mkdir = (d: string): Promise<string | undefined> => {
      made.push(d);
      return Promise.resolve(d);
    };
    const { run, calls } = fakeRun(PRIVATE_LIST);
    await prepareConfigDir('C:\\ProgramData\\AIM', platform, { run, log: () => {}, env: WIN_ENV, mkdir });
    expect(made).toEqual(win ? ['C:\\ProgramData\\AIM', 'C:\\AIM\\import'] : ['C:\\ProgramData\\AIM']);
    // The only icacls calls are the config folder's own: a grant and the read-back.
    expect(calls.map((c) => c.args[0])).toEqual(win ? ['C:\\ProgramData\\AIM', 'C:\\ProgramData\\AIM'] : []);
    expect(calls.flatMap((c) => c.args).filter((a) => a.includes('import'))).toEqual([]);

    made.length = 0;
    await prepareConfigDir('C:\\ProgramData\\AIM', platform, { run, log: () => {}, env: { ...WIN_ENV, AIM_ALLOWED_ROOTS: 'E:\\Pics' }, mkdir });
    expect(made).toEqual(['C:\\ProgramData\\AIM']);
  });
});

describe('prepareConfigDir on Windows, when icacls refuses', () => {
  const refused = new Error('icacls.exe exited with code 5: Access is denied.');

  it('stops the start on the default folder with the fallback text, and removes the folder it made so the next start tries again', async () => {
    const dir = defaultDirs('win32', WIN_ENV).configDir;
    const removed: string[] = [];
    const { run } = fakeRun(PRIVATE_LIST, refused);
    const result = prepareConfigDir(dir, 'win32', {
      run,
      log: () => {},
      env: WIN_ENV,
      account: ACCOUNT,
      mkdir: () => Promise.resolve(dir),
      rmdir: (d) => {
        removed.push(d);
        return Promise.resolve();
      },
    });
    await expect(result).rejects.toBeInstanceOf(ConfigDirNotPrivate);
    await expect(result).rejects.toThrow(
      'AIM could not make its config folder C:\\ProgramData\\AIM private (icacls.exe exited with code 5: Access is denied.). Set AIM_CONFIG_DIR to a folder in your own user profile, for example C:\\Users\\<you>\\AppData\\Local\\AIM, and start AIM again.',
    );
    expect(removed).toEqual([dir]);
    expect(startFailure(await result.catch((e: unknown) => e))?.code).toBe(1);
  });

  it('still stops when the leftover folder cannot be removed', async () => {
    const dir = defaultDirs('win32', WIN_ENV).configDir;
    const { run } = fakeRun(PRIVATE_LIST, refused);
    await expect(
      prepareConfigDir(dir, 'win32', { run, log: () => {}, env: WIN_ENV, mkdir: () => Promise.resolve(dir), rmdir: () => Promise.reject(new Error('busy')) }),
    ).rejects.toBeInstanceOf(ConfigDirNotPrivate);
  });

  it('starts on a folder the owner chose and says so: one log line and one system.error, and the read-back still runs', async () => {
    const dir = 'D:\\Data\\AIM';
    const { run, calls } = fakeRun(OPEN_LIST, refused);
    const reports: string[] = [];
    await prepareConfigDir(dir, 'win32', {
      run,
      log: () => {},
      report: (m) => reports.push(m),
      env: { ...WIN_ENV, AIM_ALLOWED_ROOTS: 'D:\\Photos' },
      mkdir: () => Promise.resolve(dir),
    });
    expect(reports).toEqual([
      'The AIM config folder D:\\Data\\AIM could not be made private (icacls.exe exited with code 5: Access is denied.); other accounts on this PC may be able to read it',
      'The AIM config folder can be read by other accounts: BUILTIN\\Users, Everyone',
    ]);
    expect(calls).toHaveLength(2);
  });

  it('logs and goes on when the list cannot be read back, and when the import root cannot be made', async () => {
    const lines: string[] = [];
    const reports: string[] = [];
    const run = () => Promise.reject(new Error('no icacls'));
    await prepareConfigDir('D:\\Data\\AIM', 'win32', {
      run,
      log: (l) => lines.push(l),
      report: (m) => reports.push(m),
      env: WIN_ENV,
      mkdir: (d) => (d.endsWith('import') ? Promise.reject(new Error('denied')) : Promise.resolve(undefined)),
    });
    expect(lines).toEqual([
      'Could not check who can read the AIM config folder D:\\Data\\AIM: no icacls',
      'Could not create the import folder C:\\AIM\\import: denied',
    ]);
    expect(reports).toEqual([]);
  });
});

describe('the real icacls', () => {
  it.skipIf(process.platform !== 'win32')(
    'makes a folder it creates private: only the account, SYSTEM and Administrators are left on it, and the check finds nothing to say',
    async () => {
      const dir = path.join(base, 'private config');
      const reports: string[] = [];
      await prepareConfigDir(dir, 'win32', {
        run: realRun,
        log: () => {},
        report: (m) => reports.push(m),
        env: { ...process.env, AIM_ALLOWED_ROOTS: base },
      });
      const listed = (await realRun(icaclsPath(process.env), [dir])).stdout;
      expect(strangersOf(principalsOf(listed, dir), accountOf(process.env))).toEqual([]);
      expect(principalsOf(listed, dir)).toHaveLength(3);
      expect(listed).not.toMatch(/\(I\)/); // nothing inherited from the parent
      expect(reports).toEqual([]);
    },
    20_000,
  );
});

describe('acquireInstanceLock', () => {
  const lockFile = () => path.join(base, LOCK_FILE);
  const read = async () => JSON.parse(await readFile(lockFile(), 'utf8')) as { pid: number; started: string };

  it('writes { pid, started } and removes the file on release, and a second release is harmless', async () => {
    const release = await acquireInstanceLock(base, { pid: 4242, now: () => new Date('2026-11-13T10:00:00.000Z') });
    expect(await read()).toEqual({ pid: 4242, started: '2026-11-13T10:00:00.000Z' });
    await release();
    expect(existsSync(lockFile())).toBe(false);
    await release();
  });

  it('refuses while a running process holds it: AlreadyRunning with that pid, and exit code 3', async () => {
    await acquireInstanceLock(base, { pid: 100 });
    const second = acquireInstanceLock(base, { pid: 200, isAlive: (p) => p === 100 });
    await expect(second).rejects.toBeInstanceOf(AlreadyRunning);
    await expect(second).rejects.toThrow('AIM is already running on this config folder (process 100)');
    expect(startFailure(await second.catch((e: unknown) => e))).toEqual({
      code: ALREADY_RUNNING_EXIT,
      message: 'AIM is already running on this config folder (process 100)',
    });
    expect(ALREADY_RUNNING_EXIT).toBe(3);
    expect((await read()).pid).toBe(100); // the holder's file is untouched
  });

  it('takes over a lock whose process is not running', async () => {
    await acquireInstanceLock(base, { pid: 100 });
    const release = await acquireInstanceLock(base, { pid: 200, isAlive: () => false });
    expect((await read()).pid).toBe(200);
    await release();
    expect(existsSync(lockFile())).toBe(false);
  });

  it('takes over a lock that names this very process (a restarted container reuses its pids) and one that is not readable', async () => {
    await acquireInstanceLock(base, { pid: 100 });
    await acquireInstanceLock(base, { pid: 100, isAlive: () => true });
    expect((await read()).pid).toBe(100);
    for (const junk of ['', 'not json', '{"pid":"x"}', '{"pid":-3}', '[]']) {
      await writeFile(lockFile(), junk);
      await acquireInstanceLock(base, { pid: 300, isAlive: () => true });
      expect((await read()).pid).toBe(300);
    }
  });

  it('counts a process this account may not signal (EPERM) as running, and one that is gone (ESRCH) as not', () => {
    const kill = vi.spyOn(process, 'kill');
    kill.mockImplementationOnce(() => {
      throw Object.assign(new Error('x'), { code: 'EPERM' });
    });
    expect(processIsAlive(7)).toBe(true);
    kill.mockImplementationOnce(() => {
      throw Object.assign(new Error('x'), { code: 'ESRCH' });
    });
    expect(processIsAlive(7)).toBe(false);
    kill.mockImplementationOnce(() => true);
    expect(processIsAlive(7)).toBe(true);
    expect(kill).toHaveBeenCalledWith(7, 0);
  });

  it('does not remove a lock that another start has since taken over', async () => {
    const releaseFirst = await acquireInstanceLock(base, { pid: 100 });
    const releaseSecond = await acquireInstanceLock(base, { pid: 200, isAlive: () => false });
    await releaseFirst();
    expect((await read()).pid).toBe(200);
    await releaseSecond();
    expect(existsSync(lockFile())).toBe(false);
  });

  it('fails, and does not wait for ever, when the lock cannot be read', async () => {
    await mkdir(lockFile()); // a folder where the file should be: the create says EEXIST and the read says EISDIR
    await expect(acquireInstanceLock(base, { pid: 1 })).rejects.toThrow();
  });

  it('fails when the folder is not there', async () => {
    await expect(acquireInstanceLock(path.join(base, 'missing'))).rejects.toThrow(/ENOENT/);
  });
});

describe('the lock under two real processes', () => {
  const helper = path.join(import.meta.dirname, '..', 'test', 'helpers', 'lock-child.ts');
  const children: ChildProcessWithoutNullStreams[] = [];
  afterEach(() => {
    for (const c of children.splice(0)) c.kill();
  });

  const start = (mode: 'hold' | 'start'): ChildProcessWithoutNullStreams => {
    const child = spawn(process.execPath, [helper, base, mode]);
    children.push(child);
    return child;
  };
  const firstLine = async (child: ChildProcessWithoutNullStreams): Promise<string> => {
    const [chunk] = (await once(child.stdout, 'data')) as [Buffer];
    return chunk.toString().trim();
  };
  const exited = async (child: ChildProcessWithoutNullStreams): Promise<{ code: number | null; stderr: string }> => {
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    const [code] = (await once(child, 'close')) as [number | null];
    return { code, stderr };
  };

  it('lets the second one start only after the first has released: exit code 3 and the message, then a clean start', async () => {
    const holder = start('hold');
    const [, holderPid] = (await firstLine(holder)).split(' ');
    const refused = await exited(start('start'));
    expect(refused.code).toBe(3);
    expect(refused.stderr.trim()).toBe(`AIM is already running on this config folder (process ${holderPid})`);

    holder.stdin.end(); // a clean stop: the holder releases the file
    expect((await exited(holder)).code).toBe(0);
    expect(existsSync(path.join(base, LOCK_FILE))).toBe(false);
    const again = start('start');
    expect((await firstLine(again)).startsWith('locked')).toBe(true);
    expect((await exited(again)).code).toBe(0);
  }, 20_000);

  it('takes over the lock of a process that was killed outright', async () => {
    const holder = start('hold');
    const [, holderPid] = (await firstLine(holder)).split(' ');
    const gone = exited(holder);
    holder.kill('SIGKILL');
    await gone;
    expect(existsSync(path.join(base, LOCK_FILE))).toBe(true); // a killed process leaves its file
    expect(processIsAlive(Number(holderPid))).toBe(false);

    const release = await acquireInstanceLock(base);
    expect(JSON.parse(await readFile(path.join(base, LOCK_FILE), 'utf8')).pid).toBe(process.pid);
    await release();
  }, 20_000);
});

describe('startFailure', () => {
  it('knows only the two start-up refusals', () => {
    expect(startFailure(new Error('boom'))).toBeUndefined();
    expect(startFailure('text')).toBeUndefined();
    expect(startFailure(new AlreadyRunning(9))?.code).toBe(3);
  });
});
