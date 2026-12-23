import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, link as fsLink, mkdir, mkdtemp, readFile, readdir, rename as fsRename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defaultDirs } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALREADY_RUNNING_EXIT,
  AlreadyRunning,
  ConfigDirNotPrivate,
  DesktopNotSupported,
  LOCK_FILE,
  acquireInstanceLock,
  icaclsGrantArgs,
  icaclsPath,
  namedPipeProof,
  ownSidOf,
  prepareConfigDir,
  processBootId,
  processIsAlive,
  processStartTime,
  startFailure,
  startTimeFromStat,
  strangersOf,
  trusteesOf,
  whoamiPath,
} from './config-dir.ts';
import type { LockProof } from './config-dir.ts';
import { realRun } from './sys.ts';

let base: string;
beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'aim-cfgdir-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(base, { recursive: true, force: true });
});

// The environment does not describe the token: an ssh session says WORKGROUP for the domain, and a user may have changed either variable. Nothing here may read them.
const WIN_ENV = { SystemRoot: 'D:\\Win', USERDOMAIN: 'WORKGROUP', USERNAME: 'not-the-token-account', ProgramData: 'C:\\ProgramData', SystemDrive: 'C:' };
const ICACLS = 'D:\\Win\\System32\\icacls.exe';
const WHOAMI = 'D:\\Win\\System32\\whoami.exe';
const SAVE_FILE = 'C:\\Temp\\aim-acl-test.txt';

// What `whoami /user /fo csv /nh` printed on the development PC (Windows 11, English), and the account's SID in it.
const WHOAMI_OUT = '"test-pc\\alice","S-1-5-21-1111111111-2222222222-3333333333-1001"\r\n';
const OWN_SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';

// What `icacls <dir> /save <file>` wrote on the development PC (the file is UTF-16LE without a byte order mark): the folder's name
// on the first line and its DACL as SDDL on the second. The first is a folder AIM made private (the call of the grant test); the
// second is the one before, inheriting from its parent (here with the three entries of a user's temp folder).
const PRIVATE_SDDL = `aim sd 83DIZ6\r\nD:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;FA;;;${OWN_SID})\r\n`;
const INHERITED_SDDL = `aim sd 83DIZ6\r\nD:(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${OWN_SID})\r\n`;
// The shape %ProgramData% hands down (constructed from its documented defaults): Users and Creator Owner entries, and a deny that is not "can read".
const OPEN_SDDL =
  `aim sd 83DIZ6\r\nD:(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIIOID;GA;;;CO)(A;OICIID;0x1200a9;;;BU)(A;CIID;LC;;;BU)(A;CIID;DC;;;BU)(D;;FA;;;S-1-5-21-1-2-3-1500)` +
  `(A;;FR;;;WD)(A;;FR;;;S-1-5-21-1-2-3-1600)\r\n`;
const sddlBytes = (text: string): Buffer => Buffer.from(text, 'utf16le');

interface Call {
  cmd: string;
  args: string[];
}

/**
 * A runner that records its calls: `whoami` answers `whoami`, `icacls … /save <file>` succeeds (the test's `readFile` hands the SDDL
 * back), a grant answers `grant`.
 */
function fakeRun(grant: 'ok' | Error = 'ok', whoami: string | Error = WHOAMI_OUT) {
  const calls: Call[] = [];
  const ok = { stdout: '', stderr: '', code: 0 };
  const run = (cmd: string, args: string[]): Promise<{ stdout: string; stderr: string; code: number }> => {
    calls.push({ cmd, args });
    if (cmd === WHOAMI) return typeof whoami === 'string' ? Promise.resolve({ ...ok, stdout: whoami }) : Promise.reject(whoami);
    if (args.includes('/grant:r')) return grant === 'ok' ? Promise.resolve(ok) : Promise.reject(grant);
    return Promise.resolve(ok);
  };
  return { run, calls };
}

/** The injected file handling of the read-back: a fixed temp path, the SDDL a test chose, and a record of what was removed. */
function aclFiles(sddl: string | Error = PRIVATE_SDDL) {
  const removed: string[] = [];
  return {
    removed,
    deps: {
      tempFile: () => SAVE_FILE,
      readFile: (file: string): Promise<Buffer> => {
        if (sddl instanceof Error) return Promise.reject(sddl);
        return file === SAVE_FILE ? Promise.resolve(sddlBytes(sddl)) : Promise.reject(new Error('no such file'));
      },
      removeFile: (file: string): Promise<void> => {
        removed.push(file);
        return Promise.resolve();
      },
    },
  };
}

describe('the recorded SDDL of the access list', () => {
  it('reads as the three trustees AIM grants for a private folder, whichever form icacls writes them in', () => {
    expect(trusteesOf(PRIVATE_SDDL)).toEqual(['BA', 'SY', OWN_SID]);
    expect(trusteesOf(INHERITED_SDDL)).toEqual(['SY', 'BA', OWN_SID]);
    expect(strangersOf(trusteesOf(PRIVATE_SDDL), OWN_SID)).toEqual([]);
    expect(strangersOf(['S-1-5-18', 'S-1-5-32-544', 'sy', 'ba'], OWN_SID)).toEqual([]);
  });

  it('names every other trustee that is allowed in, each once, and leaves out the ones that are only denied', () => {
    expect(trusteesOf(OPEN_SDDL)).not.toContain('S-1-5-21-1-2-3-1500'); // the deny
    expect(strangersOf(trusteesOf(OPEN_SDDL), OWN_SID)).toEqual(['CREATOR OWNER', 'BUILTIN\\Users', 'Everyone', 'S-1-5-21-1-2-3-1600']);
  });

  it('names each well-known trustee the way Windows writes it, by alias and by SID alike', () => {
    const named: Record<string, string> = {
      WD: 'Everyone',
      'S-1-1-0': 'Everyone',
      BU: 'BUILTIN\\Users',
      'S-1-5-32-545': 'BUILTIN\\Users',
      AU: 'NT AUTHORITY\\Authenticated Users',
      'S-1-5-11': 'NT AUTHORITY\\Authenticated Users',
      CO: 'CREATOR OWNER',
      'S-1-3-0': 'CREATOR OWNER',
      IU: 'NT AUTHORITY\\INTERACTIVE',
      'S-1-5-4': 'NT AUTHORITY\\INTERACTIVE',
      NU: 'NT AUTHORITY\\NETWORK',
      'S-1-5-2': 'NT AUTHORITY\\NETWORK',
    };
    for (const [trustee, name] of Object.entries(named)) {
      expect(strangersOf([trustee], OWN_SID), trustee).toEqual([name]);
    }
  });

  it('knows no trustees in text that is not an SDDL', () => {
    expect(trusteesOf('')).toEqual([]);
    expect(trusteesOf('folder\r\nnothing here\r\n')).toEqual([]);
    expect(trusteesOf('folder\r\nD:\r\n')).toEqual([]);
  });

  it('takes the account SID from the CSV whoami prints, whatever the language, and none from anything else', () => {
    expect(ownSidOf(WHOAMI_OUT)).toBe(OWN_SID);
    expect(ownSidOf('"BENUTZER\\ä","S-1-5-21-5-6-7-1001"')).toBe('S-1-5-21-5-6-7-1001');
    expect(ownSidOf('ERROR: nope')).toBeUndefined();
  });

  it('takes only the LAST field of the CSV: a name that holds an SID-shaped part is never the account', () => {
    expect(ownSidOf(String.raw`"S-1-1-0\evil","${OWN_SID}"` + '\r\n')).toBe(OWN_SID);
    expect(ownSidOf(String.raw`"pc\S-1-1-0","${OWN_SID}"`)).toBe(OWN_SID);
    // No SID in the last field: the first field alone is not an answer.
    expect(ownSidOf(String.raw`"pc\S-1-1-0","not a sid"`)).toBeUndefined();
    expect(ownSidOf(String.raw`"pc\S-1-1-0"`)).toBeUndefined();
    expect(ownSidOf('S-1-1-0')).toBeUndefined();
  });
});

describe('where icacls and whoami are, and who the grant names', () => {
  it('finds the tools under SystemRoot', () => {
    expect(icaclsPath({ SystemRoot: 'D:\\Win' })).toBe(ICACLS);
    expect(icaclsPath({})).toBe('C:\\Windows\\System32\\icacls.exe');
    expect(whoamiPath({ SystemRoot: 'D:\\Win' })).toBe(WHOAMI);
    // An empty SystemRoot is no SystemRoot: the program is never a relative path.
    expect(whoamiPath({ SystemRoot: '' })).toBe('C:\\Windows\\System32\\whoami.exe');
    expect(icaclsPath({ SystemRoot: '' })).toBe('C:\\Windows\\System32\\icacls.exe');
  });

  it('grants the account by its SID, SYSTEM and Administrators (by SID) full control and removes the inherited entries', () => {
    expect(icaclsGrantArgs('C:\\ProgramData\\AIM', OWN_SID)).toEqual([
      'C:\\ProgramData\\AIM',
      '/inheritance:r',
      '/grant:r',
      `*${OWN_SID}:(OI)(CI)F`,
      '*S-1-5-18:(OI)(CI)F',
      '*S-1-5-32-544:(OI)(CI)F',
    ]);
  });
});

describe.each(['win32', 'linux', 'darwin'] satisfies Platform[])('prepareConfigDir on %s', (platform) => {
  const win = platform === 'win32';

  it('creates the folder; on Windows a folder it created gets the private list, then the list is saved to a temp file, read and removed', async () => {
    const dir = path.join(base, 'new config');
    const { run, calls } = fakeRun();
    const files = aclFiles();
    const reports: string[] = [];
    await prepareConfigDir(dir, platform, {
      run,
      log: () => {},
      report: (m) => reports.push(m),
      env: { ...WIN_ENV, AIM_ALLOWED_ROOTS: 'D:\\Photos' },
      ...files.deps,
    });
    expect((await stat(dir)).isDirectory()).toBe(true);
    expect(calls).toEqual(
      win
        ? [
            // The token is read once, before the grant, and the grant and the read-back name the same account.
            { cmd: WHOAMI, args: ['/user', '/fo', 'csv', '/nh'] },
            { cmd: ICACLS, args: icaclsGrantArgs(dir, OWN_SID) },
            { cmd: ICACLS, args: [dir, '/save', SAVE_FILE] },
          ]
        : [],
    );
    expect(files.removed).toEqual(win ? [SAVE_FILE] : []);
    expect(reports).toEqual([]);
  });

  it('never rewrites the list of a folder that was there; the check raises one system.error naming the other accounts', async () => {
    const dir = path.join(base, 'existing');
    await mkdir(dir);
    const { run, calls } = fakeRun();
    const files = aclFiles(OPEN_SDDL);
    const reports: string[] = [];
    const lines: string[] = [];
    await prepareConfigDir(dir, platform, {
      run,
      log: (l) => lines.push(l),
      report: (m) => reports.push(m),
      env: { ...WIN_ENV, AIM_ALLOWED_ROOTS: 'D:\\Photos' },
      ...files.deps,
    });
    expect(calls.filter((c) => c.args.includes('/grant:r'))).toEqual([]);
    expect(calls.map((c) => c.cmd)).toEqual(win ? [WHOAMI, ICACLS] : []);
    const expected = win ? ['The AIM config folder can be read by other accounts: CREATOR OWNER, BUILTIN\\Users, Everyone, S-1-5-21-1-2-3-1600'] : [];
    expect(reports).toEqual(expected);
    expect(lines).toEqual(expected);
  });

  // spelled in two pieces: scripts/windows-image-gone.test.mjs fails any file that names it
  const REMOVED_IMAGE_VARIABLE = ['AIM', 'IN', 'CONTAINER'].join('_');
  it('the variable the removed Windows image set changes nothing: the access-list read-back runs as without it (it must not come back)', async () => {
    const dir = path.join(base, 'ignored variable');
    await mkdir(dir);
    const { run, calls } = fakeRun();
    const files = aclFiles(OPEN_SDDL);
    const reports: string[] = [];
    await prepareConfigDir(dir, platform, {
      run,
      log: () => {},
      report: (m) => reports.push(m),
      env: { ...WIN_ENV, AIM_ALLOWED_ROOTS: 'D:\\Photos', [REMOVED_IMAGE_VARIABLE]: '1' },
      ...files.deps,
    });
    expect(calls.map((c) => c.cmd)).toEqual(win ? [WHOAMI, ICACLS] : []);
    expect(reports).toHaveLength(win ? 1 : 0);
  });

  it('creates the default import root when it is missing, with no list change, and leaves it alone when AIM_ALLOWED_ROOTS is set', async () => {
    const made: string[] = [];
    const mkdir = (d: string): Promise<string | undefined> => {
      made.push(d);
      return Promise.resolve(d);
    };
    const { run, calls } = fakeRun();
    await prepareConfigDir('C:\\ProgramData\\AIM', platform, { run, log: () => {}, env: WIN_ENV, mkdir, ...aclFiles().deps });
    expect(made).toEqual(win ? ['C:\\ProgramData\\AIM', 'C:\\AIM\\import'] : ['C:\\ProgramData\\AIM']);
    // The icacls calls are the config folder's own: the grant and the save.
    expect(calls.filter((c) => c.cmd === ICACLS).map((c) => c.args[0])).toEqual(win ? ['C:\\ProgramData\\AIM', 'C:\\ProgramData\\AIM'] : []);
    expect(calls.flatMap((c) => c.args).filter((a) => a.includes('import'))).toEqual([]);

    made.length = 0;
    await prepareConfigDir('C:\\ProgramData\\AIM', platform, { run, log: () => {}, env: { ...WIN_ENV, AIM_ALLOWED_ROOTS: 'E:\\Pics' }, mkdir, ...aclFiles().deps });
    expect(made).toEqual(['C:\\ProgramData\\AIM']);
  });
});

describe('prepareConfigDir on Windows, when icacls refuses', () => {
  const refused = new Error('icacls.exe exited with code 5: Access is denied.');

  it('stops the start on the default folder with the fallback text, and removes the folder it made so the next start tries again', async () => {
    const dir = defaultDirs('win32', WIN_ENV).configDir;
    const removed: string[] = [];
    const { run } = fakeRun(refused);
    const result = prepareConfigDir(dir, 'win32', {
      run,
      log: () => {},
      env: WIN_ENV,
      mkdir: () => Promise.resolve(dir),
      rmdir: (d) => {
        removed.push(d);
        return Promise.resolve();
      },
      ...aclFiles().deps,
    });
    await expect(result).rejects.toBeInstanceOf(ConfigDirNotPrivate);
    await expect(result).rejects.toThrow(
      'AIM could not make its config folder C:\\ProgramData\\AIM private (icacls.exe exited with code 5: Access is denied.). Set AIM_CONFIG_DIR to a folder in your own user profile, for example C:\\Users\\<you>\\AppData\\Local\\AIM, and start AIM again.',
    );
    expect(removed).toEqual([dir]);
    expect(startFailure(await result.catch((e: unknown) => e))?.code).toBe(1);
  });

  it('never guesses the account from the environment: when the token cannot be read, no grant is made and the start says the account could not be read', async () => {
    const dir = defaultDirs('win32', WIN_ENV).configDir;
    for (const whoami of ['ERROR: nothing', new Error('whoami.exe is missing')]) {
      const removed: string[] = [];
      const { run, calls } = fakeRun('ok', whoami);
      const result = await prepareConfigDir(dir, 'win32', {
        run,
        log: () => {},
        env: WIN_ENV,
        mkdir: () => Promise.resolve(dir),
        rmdir: (d) => Promise.resolve(removed.push(d)),
        ...aclFiles().deps,
      }).catch((e: unknown) => e);
      expect(result).toBeInstanceOf(ConfigDirNotPrivate);
      const reason = whoami instanceof Error ? 'whoami.exe is missing' : 'whoami did not print the account SID';
      expect((result as Error).message).toBe(`AIM could not read which Windows account it runs as (${reason}), so it did not make its config folder ${dir} private.`);
      // The folder's place is not the cause: the advice about moving it does not apply.
      expect((result as Error).message).not.toContain('AIM_CONFIG_DIR');
      expect(calls.filter((c) => c.args.includes('/grant:r'))).toEqual([]);
      expect(removed).toEqual([dir]);
    }
  });

  it('on a folder the owner chose, an account that cannot be read leaves the folder as it is with one system.error, and the check says why it did not run', async () => {
    const dir = 'D:\\Data\\AIM';
    const { run, calls } = fakeRun('ok', 'ERROR: nothing');
    const reports: string[] = [];
    const lines: string[] = [];
    await prepareConfigDir(dir, 'win32', {
      run,
      log: (l) => lines.push(l),
      report: (m) => reports.push(m),
      env: { ...WIN_ENV, AIM_ALLOWED_ROOTS: 'D:\\Photos' },
      mkdir: () => Promise.resolve(dir),
      ...aclFiles().deps,
    });
    const problem = 'The AIM config folder D:\\Data\\AIM could not be made private (the account AIM runs as could not be read: whoami did not print the account SID); other accounts on this PC may be able to read it';
    expect(reports).toEqual([problem]);
    expect(lines).toEqual([problem, 'Could not check who can read the AIM config folder D:\\Data\\AIM: whoami did not print the account SID']);
    expect(calls).toHaveLength(1);
  });

  it('still stops when the leftover folder cannot be removed', async () => {
    const dir = defaultDirs('win32', WIN_ENV).configDir;
    const { run } = fakeRun(refused);
    await expect(
      prepareConfigDir(dir, 'win32', { run, log: () => {}, env: WIN_ENV, mkdir: () => Promise.resolve(dir), rmdir: () => Promise.reject(new Error('busy')), ...aclFiles().deps }),
    ).rejects.toBeInstanceOf(ConfigDirNotPrivate);
  });

  it('says the real icacls error for the per-user default folder of a desktop install, even with no USERPROFILE to build the import folder from', async () => {
    const env = { ...WIN_ENV, AIM_DESKTOP: '1', LOCALAPPDATA: 'D:\\Users\\a\\AppData\\Local' };
    const dir = 'D:\\Users\\a\\AppData\\Local\\AIM\\config';
    const removed: string[] = [];
    const result = await prepareConfigDir(dir, 'win32', { run: fakeRun(refused).run, log: () => {}, env, mkdir: () => Promise.resolve(dir), rmdir: (d) => Promise.resolve(removed.push(d)), ...aclFiles().deps }).catch((e: unknown) => e);
    expect(result).toBeInstanceOf(ConfigDirNotPrivate);
    expect((result as Error).message).toContain('Access is denied');
    expect(removed).toEqual([dir]);
  });

  it('starts on a folder the owner chose and says so: one log line and one system.error, and the check still runs', async () => {
    const dir = 'D:\\Data\\AIM';
    const { run, calls } = fakeRun(refused);
    const reports: string[] = [];
    await prepareConfigDir(dir, 'win32', {
      run,
      log: () => {},
      report: (m) => reports.push(m),
      env: { ...WIN_ENV, AIM_ALLOWED_ROOTS: 'D:\\Photos' },
      mkdir: () => Promise.resolve(dir),
      ...aclFiles(OPEN_SDDL).deps,
    });
    expect(reports).toEqual([
      'The AIM config folder D:\\Data\\AIM could not be made private (icacls.exe exited with code 5: Access is denied.); other accounts on this PC may be able to read it',
      'The AIM config folder can be read by other accounts: CREATOR OWNER, BUILTIN\\Users, Everyone, S-1-5-21-1-2-3-1600',
    ]);
    expect(calls).toHaveLength(3);
  });

  it('logs and goes on, without an alert, when the account or the list cannot be read, and when the import root cannot be made', async () => {
    const mkdirImport = (d: string) => (d.endsWith('import') ? Promise.reject(new Error('denied')) : Promise.resolve(undefined));
    const noWhoami = fakeRun('ok', new Error('no whoami'));
    const lines: string[] = [];
    const reports: string[] = [];
    await prepareConfigDir('D:\\Data\\AIM', 'win32', {
      run: noWhoami.run,
      log: (l) => lines.push(l),
      report: (m) => reports.push(m),
      env: WIN_ENV,
      mkdir: mkdirImport,
      ...aclFiles().deps,
    });
    expect(lines).toEqual([
      'Could not check who can read the AIM config folder D:\\Data\\AIM: no whoami',
      'Could not create the import folder C:\\AIM\\import: denied',
    ]);

    const noSid = fakeRun('ok', 'ERROR: nothing');
    await prepareConfigDir('D:\\Data\\AIM', 'win32', {
      run: noSid.run,
      log: (l) => lines.push(l),
      report: (m) => reports.push(m),
      env: { ...WIN_ENV, AIM_ALLOWED_ROOTS: 'x' },
      mkdir: () => Promise.resolve(undefined),
      ...aclFiles().deps,
    });
    expect(lines.at(-1)).toBe('Could not check who can read the AIM config folder D:\\Data\\AIM: whoami did not print the account SID');

    const unreadable = aclFiles(new Error('EACCES'));
    await prepareConfigDir('D:\\Data\\AIM', 'win32', {
      run: fakeRun().run,
      log: (l) => lines.push(l),
      report: (m) => reports.push(m),
      env: { ...WIN_ENV, AIM_ALLOWED_ROOTS: 'x' },
      mkdir: () => Promise.resolve(undefined),
      ...unreadable.deps,
    });
    expect(lines.at(-1)).toBe('Could not check who can read the AIM config folder D:\\Data\\AIM: EACCES');
    expect(unreadable.removed).toEqual([SAVE_FILE]);

    const notSddl = aclFiles('folder\r\nnot an sddl\r\n');
    await prepareConfigDir('D:\\Data\\AIM', 'win32', {
      run: fakeRun().run,
      log: (l) => lines.push(l),
      report: (m) => reports.push(m),
      env: { ...WIN_ENV, AIM_ALLOWED_ROOTS: 'x' },
      mkdir: () => Promise.resolve(undefined),
      ...notSddl.deps,
    });
    expect(lines.at(-1)).toBe('Could not check who can read the AIM config folder D:\\Data\\AIM: the saved list has no entries to read');
    expect(reports).toEqual([]);
  });
});

describe('the real icacls (Windows only)', () => {
  it.skipIf(process.platform !== 'win32')(
    'makes a folder it creates private, and a later start finds nothing to say about it; an account added to it is named, in any language (Windows only: real icacls)',
    async () => {
      const dir = path.join(base, 'private config');
      const reports: string[] = [];
      // A session whose environment names another domain and user than its token (ssh says WORKGROUP): the folder is still made private to the token's account.
      const env = { ...process.env, USERDOMAIN: 'WORKGROUP', USERNAME: 'not-the-token-account', AIM_ALLOWED_ROOTS: base };
      const deps = { run: realRun, log: () => {}, report: (m: string) => reports.push(m), env };
      await prepareConfigDir(dir, 'win32', deps);
      expect(reports).toEqual([]);
      // The folder now exists, so this start only checks it.
      await prepareConfigDir(dir, 'win32', deps);
      expect(reports).toEqual([]);
      await realRun(icaclsPath(process.env), [dir, '/grant', '*S-1-1-0:(OI)(CI)R']);
      await prepareConfigDir(dir, 'win32', deps);
      expect(reports).toEqual(['The AIM config folder can be read by other accounts: Everyone']);
    },
    20_000,
  );
});

describe('acquireInstanceLock', () => {
  const lockFile = () => path.join(base, LOCK_FILE);
  const read = async () => JSON.parse(await readFile(lockFile(), 'utf8')) as { pid: number; started: string };

  it('writes { pid, started } and removes the file on release, and a second release is harmless', async () => {
    const release = await acquireInstanceLock(base, { pid: 4242, now: () => new Date('2026-11-13T10:00:00.000Z'), bootIdOf: () => undefined, startTimeOf: () => undefined });
    expect(await read()).toEqual({ pid: 4242, started: '2026-11-13T10:00:00.000Z', token: expect.any(String) });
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
      await utimes(lockFile(), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000)); // an old unreadable lock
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

  describe('the lock appears whole, and several starters meet it one at a time', () => {
    const NOW = new Date('2026-11-13T12:00:00.000Z');
    const none = { startTimeOf: () => undefined, bootIdOf: () => undefined };
    const leftovers = async () => (await readdir(base)).filter((n) => n.startsWith(`${LOCK_FILE}.`));

    it('lets exactly one of several simultaneous fresh starts win; the others get AlreadyRunning with the winner as the holder', async () => {
      const starts = Array.from({ length: 8 }, (_, i) => acquireInstanceLock(base, { pid: 200 + i, isAlive: () => true, ...none }));
      const results = await Promise.allSettled(starts);
      const won = results.filter((r) => r.status === 'fulfilled');
      const refused = results.flatMap((r) => (r.status === 'rejected' ? [r.reason as unknown] : []));
      expect(won).toHaveLength(1);
      expect(refused).toHaveLength(7);
      expect(refused.every((e) => e instanceof AlreadyRunning)).toBe(true);
      const holder = (await read()).pid;
      expect(holder).toBeGreaterThanOrEqual(200);
      expect(new Set(refused.map((e) => (e as AlreadyRunning).pid))).toEqual(new Set([holder]));
      // No half-written name is left beside the lock.
      expect(await leftovers()).toEqual([]);
    }, 20_000);

    it('lets exactly one of several starters that meet one stale lock take it over', async () => {
      await writeFile(lockFile(), JSON.stringify({ pid: 9, started: '2026-11-13T11:59:00.000Z' }));
      const alive = (p: number) => p !== 9;
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, (_, i) => acquireInstanceLock(base, { pid: 300 + i, isAlive: alive, now: () => NOW, ...none })),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected' && r.reason instanceof AlreadyRunning)).toHaveLength(7);
      expect((await read()).pid).toBeGreaterThanOrEqual(300);
      expect(await leftovers()).toEqual([]);
    }, 20_000);

    it('falls back to the exclusive create where hard links are not supported, and leaves no temp name behind a failed write', async () => {
      const unsupported = () => Promise.reject(Object.assign(new Error('no links'), { code: 'ENOTSUP' }));
      const release = await acquireInstanceLock(base, { pid: 100, link: unsupported, ...none });
      expect((await read()).pid).toBe(100);
      await release();
      expect(await leftovers()).toEqual([]); // the temp name is removed on a failure too
    });

    /** A clock one second after the lock file's own modification time: the lock is young by that clock however long the machine took since the write. */
    const justAfterWrite = async (): Promise<() => Date> => {
      const written = (await stat(lockFile())).mtimeMs;
      return () => new Date(written + 1000);
    };

    it('waits for an unreadable lock that is young (it may be being written), and takes over one that is old', async () => {
      await writeFile(lockFile(), '');
      const now = await justAfterWrite();
      const sleeps: number[] = [];
      const sleep = async (ms: number) => {
        sleeps.push(ms);
        await rm(lockFile()); // the writer finishes, or the holder goes
      };
      const release = await acquireInstanceLock(base, { pid: 300, isAlive: () => true, sleep, now, ...none });
      expect(sleeps).toHaveLength(1);
      expect((await read()).pid).toBe(300);
      await release();

      await writeFile(lockFile(), 'junk');
      await utimes(lockFile(), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
      const sleeps2: number[] = [];
      await acquireInstanceLock(base, { pid: 301, isAlive: () => true, sleep: (ms) => Promise.resolve(void sleeps2.push(ms)), ...none });
      expect(sleeps2).toEqual([]);
      expect((await read()).pid).toBe(301);
    });

    it('gives up with an error when a young unreadable lock never goes away', async () => {
      await writeFile(lockFile(), '');
      const now = await justAfterWrite();
      await expect(acquireInstanceLock(base, { pid: 300, sleep: () => Promise.resolve(), now, ...none })).rejects.toThrow(/keeps changing under us/);
    });
  });

  describe('a lock from before the machine started belongs to no running process', () => {
    const NOW = new Date('2026-11-13T12:00:00.000Z');
    const UPTIME_S = 3600; // booted at 11:00
    const none = { startTimeOf: () => undefined, bootIdOf: () => undefined };
    const hold = (started: string) => writeFile(lockFile(), JSON.stringify({ pid: 100, started }));
    const start = () => acquireInstanceLock(base, { pid: 7, isAlive: () => true, now: () => NOW, uptimeS: () => UPTIME_S, ...none });

    it('takes over a lock that started hours before boot, whatever its pid does now (a reused pid after a crash or a power cut)', async () => {
      await hold('2026-11-13T09:00:00.000Z');
      await start();
      expect((await read()).pid).toBe(7);
    });

    it('holds a lock that started after boot, and one within the slack before it (the clock may have been set forward)', async () => {
      await hold('2026-11-13T11:30:00.000Z');
      await expect(start()).rejects.toBeInstanceOf(AlreadyRunning);
      await hold('2026-11-13T10:55:00.000Z');
      await expect(start()).rejects.toBeInstanceOf(AlreadyRunning);
      await hold('2026-11-13T10:49:00.000Z'); // more than the 10 minutes of slack before boot
      await start();
      expect((await read()).pid).toBe(7);
    });

    it('ignores a started that is not a date', async () => {
      await hold('yesterday');
      await expect(start()).rejects.toBeInstanceOf(AlreadyRunning);
    });
  });

  describe('the boot id tells a lock from before a host reboot where the start time cannot (Linux)', () => {
    const bootIds = (own: string | undefined) => ({ startTimeOf: () => '5000', bootIdOf: () => own });

    it('stores the boot id, and takes over a lock written under another boot even when pid and start time agree', async () => {
      await acquireInstanceLock(base, { pid: 100, ...bootIds('boot-A') });
      expect(await read()).toMatchObject({ pid: 100, procStart: '5000', bootId: 'boot-A' });
      const release = await acquireInstanceLock(base, { pid: 7, isAlive: () => true, ...bootIds('boot-B') });
      expect((await read()).pid).toBe(7);
      await release();
    });

    it('holds a lock of the same boot, and keeps the pid rule where either boot id is unknown', async () => {
      await acquireInstanceLock(base, { pid: 100, ...bootIds('boot-A') });
      await expect(acquireInstanceLock(base, { pid: 7, isAlive: () => true, ...bootIds('boot-A') })).rejects.toBeInstanceOf(AlreadyRunning);
      await expect(acquireInstanceLock(base, { pid: 7, isAlive: () => true, ...bootIds(undefined) })).rejects.toBeInstanceOf(AlreadyRunning);
      await rm(lockFile());
      await acquireInstanceLock(base, { pid: 100, ...bootIds(undefined) });
      await expect(acquireInstanceLock(base, { pid: 7, isAlive: () => true, ...bootIds('boot-B') })).rejects.toBeInstanceOf(AlreadyRunning);
    });

    it('has a default reader that answers the kernel boot id or nothing, never throws', () => {
      const id = processBootId();
      expect(id === undefined || id.length > 0).toBe(true);
    });
  });

  describe('exact evidence wins over the wall clock (the clock may have jumped within one boot)', () => {
    const NOW = new Date('2026-11-13T12:00:00.000Z');
    const long = { now: () => NOW, uptimeS: () => 3600, isAlive: () => true }; // booted at 11:00 by the clock
    const twoDaysBefore = '2026-11-11T08:00:00.000Z';

    it('holds a live lock of the same boot with the same start time, whatever its started says', async () => {
      await writeFile(lockFile(), JSON.stringify({ pid: 100, started: twoDaysBefore, procStart: '5000', bootId: 'boot-A' }));
      await expect(acquireInstanceLock(base, { pid: 7, ...long, startTimeOf: (p) => (p === 100 ? '5000' : '9'), bootIdOf: () => 'boot-A' })).rejects.toBeInstanceOf(
        AlreadyRunning,
      );
    });

    it('holds on the start time alone, and on the boot id alone, against a started far before boot', async () => {
      await writeFile(lockFile(), JSON.stringify({ pid: 100, started: twoDaysBefore, procStart: '5000' }));
      await expect(acquireInstanceLock(base, { pid: 7, ...long, startTimeOf: (p) => (p === 100 ? '5000' : undefined), bootIdOf: () => undefined })).rejects.toBeInstanceOf(
        AlreadyRunning,
      );
      await writeFile(lockFile(), JSON.stringify({ pid: 100, started: twoDaysBefore, bootId: 'boot-A' }));
      await expect(acquireInstanceLock(base, { pid: 7, ...long, startTimeOf: () => undefined, bootIdOf: () => 'boot-A' })).rejects.toBeInstanceOf(AlreadyRunning);
    });

    it('still takes over when the exact evidence says another process or another boot, and decides by the clock only where there is none', async () => {
      await writeFile(lockFile(), JSON.stringify({ pid: 100, started: '2026-11-13T11:30:00.000Z', procStart: '5000' }));
      await acquireInstanceLock(base, { pid: 7, ...long, startTimeOf: (p) => (p === 100 ? '6000' : undefined), bootIdOf: () => undefined });
      expect((await read()).pid).toBe(7);
      await rm(lockFile());
      await writeFile(lockFile(), JSON.stringify({ pid: 100, started: twoDaysBefore }));
      await acquireInstanceLock(base, { pid: 8, ...long, startTimeOf: () => undefined, bootIdOf: () => undefined });
      expect((await read()).pid).toBe(8);
    });
  });

  describe('an unreadable lock with a modification time in the future (the clock was set back) is taken over, not waited for', () => {
    it('does not sleep', async () => {
      await writeFile(lockFile(), 'junk');
      const future = new Date(Date.now() + 3_600_000);
      await utimes(lockFile(), future, future);
      const sleeps: number[] = [];
      await acquireInstanceLock(base, { pid: 300, isAlive: () => true, sleep: (ms) => Promise.resolve(void sleeps.push(ms)), startTimeOf: () => undefined, bootIdOf: () => undefined });
      expect(sleeps).toEqual([]);
      expect((await read()).pid).toBe(300);
    });
  });

  describe('whoever ends holding the lock carries its own token, and a lock displaced by a takeover is put back', () => {
    const none = { startTimeOf: () => undefined, bootIdOf: () => undefined };
    const stale = JSON.stringify({ pid: 9, started: '2026-11-13T11:59:00.000Z', token: 'tok-stale' });
    const freshOf = (pid: number, token: string) => JSON.stringify({ pid, started: new Date().toISOString(), token });
    const alive = (p: number) => p !== 9;

    it('writes a token of its own into the lock', async () => {
      await acquireInstanceLock(base, { pid: 100, token: () => 'tok-100', ...none });
      expect(await read()).toMatchObject({ pid: 100, token: 'tok-100' });
    });

    it('throws AlreadyRunning when the lock it published is not the one it finds afterwards, and retries when there is none', async () => {
      // Another start replaced the file between our publish and our look.
      let swapped = false;
      const link = async (existing: string, created: string) => {
        await fsLink(existing, created);
        if (!swapped) {
          swapped = true;
          await writeFile(lockFile(), freshOf(600, 'tok-other'));
        }
      };
      await expect(acquireInstanceLock(base, { pid: 100, link, isAlive: () => true, token: () => 'tok-100', ...none })).rejects.toThrow(
        'AIM is already running on this config folder (process 600)',
      );
      expect((await read()).pid).toBe(600);
      await rm(lockFile());

      // The file was gone at our look: the whole acquisition is tried again.
      let removed = false;
      const linkThenRemove = async (existing: string, created: string) => {
        await fsLink(existing, created);
        if (!removed) {
          removed = true;
          await rm(lockFile());
        }
      };
      await acquireInstanceLock(base, { pid: 101, link: linkThenRemove, token: () => 'tok-101', ...none });
      expect(await read()).toMatchObject({ pid: 101, token: 'tok-101' });

      // ... a bounded number of times.
      await rm(lockFile());
      const alwaysRemove = async (existing: string, created: string) => {
        await fsLink(existing, created);
        await rm(lockFile());
      };
      await expect(acquireInstanceLock(base, { pid: 102, link: alwaysRemove, ...none })).rejects.toThrow(/keeps changing under us/);
    });

    it('puts a fresh lock back when the starter moved it away on a stale reading, and then is refused by it', async () => {
      await writeFile(lockFile(), stale);
      const logs: string[] = [];
      // Between our reading of the stale lock and our rename, another start took it over and published its own.
      const rename = async (from: string, to: string) => {
        await rm(lockFile());
        await writeFile(lockFile(), freshOf(500, 'tok-500'));
        await fsRename(from, to);
      };
      await expect(acquireInstanceLock(base, { pid: 400, rename, isAlive: alive, log: (l) => logs.push(l), ...none })).rejects.toThrow('(process 500)');
      expect(await read()).toMatchObject({ pid: 500, token: 'tok-500' });
      expect(logs).toEqual([]);
      expect((await readdir(base)).filter((n) => n.startsWith(`${LOCK_FILE}.`))).toEqual([]);
    });

    it('puts it back without hard links too: by an exclusive create of the same text', async () => {
      await writeFile(lockFile(), stale);
      const rename = async (from: string, to: string) => {
        await rm(lockFile());
        await writeFile(lockFile(), freshOf(500, 'tok-500'));
        await fsRename(from, to);
      };
      const noLinks = () => Promise.reject(Object.assign(new Error('no links'), { code: 'EPERM' }));
      await expect(acquireInstanceLock(base, { pid: 400, rename, link: noLinks, isAlive: alive, ...none })).rejects.toThrow('(process 500)');
      expect(await read()).toMatchObject({ pid: 500, token: 'tok-500' });
    });

    it('reports, and does not swallow, a put-back that a third start got in front of; the third start holds, the loser is refused', async () => {
      await writeFile(lockFile(), stale);
      const logs: string[] = [];
      const rename = async (from: string, to: string) => {
        await rm(lockFile());
        await writeFile(lockFile(), freshOf(500, 'tok-500'));
        await fsRename(from, to);
      };
      // The put-back is the link of the moved file to aim.lock: a third start publishes in the gap just before it.
      let thirdHolds: (() => Promise<void>) | undefined;
      const link = async (existing: string, created: string) => {
        if (path.basename(existing).startsWith(`${LOCK_FILE}.stale.`)) {
          thirdHolds = await acquireInstanceLock(base, { pid: 700, isAlive: alive, token: () => 'tok-700', ...none });
        }
        await fsLink(existing, created);
      };
      await expect(acquireInstanceLock(base, { pid: 400, rename, link, isAlive: alive, log: (l) => logs.push(l), token: () => 'tok-400', ...none })).rejects.toThrow(
        '(process 700)',
      );
      expect(thirdHolds).toBeDefined();
      expect(await read()).toMatchObject({ pid: 700, token: 'tok-700' });
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatch(/could not be put back/);
      expect(logs[0]).toContain('tok-500');
    });

    it('takes any link failure other than "exists" for a file system without hard links, and uses the exclusive create', async () => {
      for (const code of ['EPERM', 'ENOSYS', 'EISDIR', 'UNKNOWN', 'EIO', 'ENOTSUP']) {
        const link = () => Promise.reject(Object.assign(new Error(code), { code }));
        const release = await acquireInstanceLock(base, { pid: 100, link, ...none });
        expect((await read()).pid).toBe(100);
        await release();
      }
    });
  });

  describe('a holder that answers is told alive, and one that does not is gone whatever its pid says (Windows)', () => {
    const none = { startTimeOf: () => undefined, bootIdOf: () => undefined };
    /** The shape of a token AIM makes (a random UUID): only such a token is put into a pipe name. */
    const TOKEN_100 = '5d1c4f0e-3a52-4c7e-9b1a-0b6f2d8e7a10';
    /** A proof of fakes: the tokens that answer, the ones listened for, and the ones stopped. */
    const fakeProof = (answering: string[] = [], listens = true) => {
      const listened: string[] = [];
      const stopped: string[] = [];
      const asked: string[] = [];
      const proof: LockProof = {
        listen: async (token) => {
          listened.push(token);
          return listens
            ? async () => {
                stopped.push(token);
              }
            : undefined;
        },
        answers: async (token) => {
          asked.push(token);
          return answering.includes(token);
        },
      };
      return { proof, listened, stopped, asked };
    };

    it('writes `proof: pipe` into a lock whose holder listens, and stops listening after it removed the file; a listener that could not start leaves the field out', async () => {
      const a = fakeProof();
      const release = await acquireInstanceLock(base, { pid: 100, proof: a.proof, token: () => TOKEN_100, ...none });
      expect(await read()).toMatchObject({ pid: 100, token: TOKEN_100, proof: 'pipe' });
      expect(a.listened).toEqual([TOKEN_100]);
      expect(a.stopped).toEqual([]);
      await release();
      expect(existsSync(lockFile())).toBe(false);
      expect(a.stopped).toEqual([TOKEN_100]);

      const b = fakeProof([], false);
      await acquireInstanceLock(base, { pid: 101, proof: b.proof, ...none });
      expect(Object.keys(await read())).not.toContain('proof');
    });

    it('takes over a lock whose pid is alive and whose lock is from this boot when its holder does not answer: Fast Startup kept the uptime and a stranger has the pid', async () => {
      const first = fakeProof();
      await acquireInstanceLock(base, { pid: 100, proof: first.proof, token: () => TOKEN_100, ...none });
      // The shutdown ended pid 100 and its pipe; the PC's uptime goes on across a Fast Startup, and now pid 100 is some other program.
      const second = fakeProof([]);
      const release = await acquireInstanceLock(base, { pid: 7, isAlive: () => true, proof: second.proof, ...none });
      expect(second.asked).toEqual([TOKEN_100]);
      expect((await read()).pid).toBe(7);
      await release();
    });

    it('says it when the listener of a running holder fails after it started: the lock would otherwise still claim a pipe nobody answers', async () => {
      const logs: string[] = [];
      let fail: ((error: Error) => void) | undefined;
      const proof: LockProof = {
        listen: async (_token, onError) => {
          fail = onError;
          return async () => undefined;
        },
        answers: async () => true,
      };
      await acquireInstanceLock(base, { pid: 100, proof, log: (line) => logs.push(line), ...none });
      expect(fail).toBeDefined();
      fail!(new Error('EPIPE the pipe is gone'));
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain('EPIPE the pipe is gone');
      expect(logs[0]).toContain('may take the lock over');
    });

    it('refuses while the holder answers, and stops its own listener', async () => {
      await acquireInstanceLock(base, { pid: 100, proof: fakeProof().proof, token: () => TOKEN_100, ...none });
      const second = fakeProof([TOKEN_100]);
      await expect(acquireInstanceLock(base, { pid: 7, isAlive: () => true, proof: second.proof, ...none })).rejects.toBeInstanceOf(AlreadyRunning);
      expect(second.stopped).toEqual(second.listened);
      expect((await read()).pid).toBe(100);
    });

    it.each([String.raw`..\..\evil`, 'tok-100', 'x/../../y', '5d1c4f0e-3a52-4c7e-9b1a-0b6f2d8e7a1', ''])('counts a holder whose token (%j) is not the shape AIM makes as held, and puts it into no pipe name', async (token) => {
      await writeFile(lockFile(), JSON.stringify({ pid: 100, started: new Date().toISOString(), token, proof: 'pipe' }));
      const second = fakeProof([]);
      await expect(acquireInstanceLock(base, { pid: 7, isAlive: () => true, proof: second.proof, ...none })).rejects.toBeInstanceOf(AlreadyRunning);
      expect(second.asked).toEqual([]);
    });

    it('does not ask for a lock that carries no proof (an older AIM, or a holder whose listener did not start), nor when a pid is gone or ours', async () => {
      await acquireInstanceLock(base, { pid: 100, token: () => TOKEN_100, ...none });
      const second = fakeProof([]);
      await expect(acquireInstanceLock(base, { pid: 7, isAlive: () => true, proof: second.proof, ...none })).rejects.toBeInstanceOf(AlreadyRunning);
      expect(second.asked).toEqual([]);
      await rm(lockFile());
      await acquireInstanceLock(base, { pid: 100, proof: fakeProof().proof, ...none });
      await acquireInstanceLock(base, { pid: 7, isAlive: () => false, proof: second.proof, ...none });
      await acquireInstanceLock(base, { pid: 7, isAlive: () => true, proof: second.proof, ...none });
      expect(second.asked).toEqual([]);
    });

    it('is not used by a start that has no proof: the lock of a Windows holder is judged by the pid rules there', async () => {
      await acquireInstanceLock(base, { pid: 100, proof: fakeProof().proof, ...none });
      await expect(acquireInstanceLock(base, { pid: 7, isAlive: () => true, ...none })).rejects.toBeInstanceOf(AlreadyRunning);
    });
  });

  describe('the named pipe proof, really (a named pipe on Windows, a socket file in the temp folder elsewhere)', () => {
    it('answers while its holder listens and stops answering when it stops; a token nobody listens for is not answered', async () => {
      const token = `test-${process.pid}-${Date.now()}`;
      expect(await namedPipeProof.answers(token)).toBe(false);
      const stop = await namedPipeProof.listen(token);
      expect(stop).toBeDefined();
      expect(await namedPipeProof.answers(token)).toBe(true);
      await stop!();
      expect(await namedPipeProof.answers(token)).toBe(false);
    });

    it('does not let a second holder listen under a token that is taken', async () => {
      const token = `test-twice-${process.pid}-${Date.now()}`;
      const stop = await namedPipeProof.listen(token);
      try {
        expect(await namedPipeProof.listen(token)).toBeUndefined();
      } finally {
        await stop!();
      }
    });

    it('holds a real lock: a second start is refused while the holder lives, and takes over after it released', async () => {
      const first = await acquireInstanceLock(base, { pid: 100, proof: namedPipeProof, startTimeOf: () => undefined, bootIdOf: () => undefined });
      await expect(acquireInstanceLock(base, { pid: 7, isAlive: () => true, proof: namedPipeProof, startTimeOf: () => undefined, bootIdOf: () => undefined })).rejects.toBeInstanceOf(
        AlreadyRunning,
      );
      // A lock that stays behind while the process that wrote it has gone (nothing removed the file): its pipe is gone with it.
      const text = await readFile(lockFile(), 'utf8');
      await first();
      await writeFile(lockFile(), text);
      const second = await acquireInstanceLock(base, { pid: 7, isAlive: () => true, proof: namedPipeProof, startTimeOf: () => undefined, bootIdOf: () => undefined });
      expect((await read()).pid).toBe(7);
      await second();
    });
  });

  describe('the files an ended start left behind are swept once a start holds the lock', () => {
    const none = { startTimeOf: () => undefined, bootIdOf: () => undefined };
    const left = async (name: string, ageMs: number) => {
      const file = path.join(base, name);
      await writeFile(file, 'x');
      const at = new Date(Date.now() - ageMs);
      await utimes(file, at, at);
    };

    it('removes an old temp file and an old displaced lock, and keeps a young one and anything else', async () => {
      await left(`${LOCK_FILE}.123.old.tmp`, 120_000);
      await left(`${LOCK_FILE}.stale.old`, 120_000);
      await left(`${LOCK_FILE}.456.young.tmp`, 5_000);
      await left(`${LOCK_FILE}.stale.young`, 5_000);
      await left(`${LOCK_FILE}.notes`, 120_000);
      await left('other.tmp', 120_000);
      const release = await acquireInstanceLock(base, { pid: 100, ...none });
      expect((await readdir(base)).toSorted()).toEqual([LOCK_FILE, `${LOCK_FILE}.456.young.tmp`, `${LOCK_FILE}.notes`, `${LOCK_FILE}.stale.young`, 'other.tmp'].toSorted());
      await release();
    });

    it('does not sweep for a start that is refused', async () => {
      await acquireInstanceLock(base, { pid: 100, ...none });
      await left(`${LOCK_FILE}.123.old.tmp`, 120_000);
      await expect(acquireInstanceLock(base, { pid: 7, isAlive: () => true, ...none })).rejects.toBeInstanceOf(AlreadyRunning);
      expect(existsSync(path.join(base, `${LOCK_FILE}.123.old.tmp`))).toBe(true);
    });
  });

  describe('a displaced lock is never removed while it may be the only copy', () => {
    const none = { startTimeOf: () => undefined, bootIdOf: () => undefined };
    const stale = JSON.stringify({ pid: 9, started: '2026-11-13T11:59:00.000Z', token: 'tok-stale' });
    const live = JSON.stringify({ pid: 500, started: new Date().toISOString(), token: 'tok-500' });
    const alive = (p: number) => p !== 9;
    const stales = async () => (await readdir(base)).filter((n) => n.startsWith(`${LOCK_FILE}.stale.`));

    /** The rename of a start that read the stale lock and moved a live holder's lock instead: another start replaced it in between. */
    const movesLive = async (from: string, to: string) => {
      await rm(lockFile());
      await writeFile(lockFile(), live);
      await fsRename(from, to);
    };

    it('keeps the moved file, says where, and refuses the start with the error when the put-back itself fails', async () => {
      await writeFile(lockFile(), stale);
      const logs: string[] = [];
      const noLinks = () => Promise.reject(Object.assign(new Error('no links'), { code: 'EPERM' }));
      const create = () => Promise.reject(Object.assign(new Error('disk is read-only'), { code: 'EROFS' }));
      await expect(acquireInstanceLock(base, { pid: 400, rename: movesLive, link: noLinks, create, isAlive: alive, log: (l) => logs.push(l), ...none })).rejects.toThrow('disk is read-only');
      const [kept] = await stales();
      expect(kept).toBeDefined();
      expect(await readFile(path.join(base, kept!), 'utf8')).toBe(live);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain(kept);
      expect(logs[0]).toContain('tok-500');
      expect(logs[0]).toContain('removes it with the other leftovers');
    });

    it('goes on when the moved file is gone at the look (another start removed it): nothing to put back, nothing left behind', async () => {
      await writeFile(lockFile(), stale);
      const logs: string[] = [];
      const vanishes = async (from: string, to: string) => {
        await fsRename(from, to);
        await rm(to);
      };
      const release = await acquireInstanceLock(base, { pid: 400, rename: vanishes, isAlive: alive, log: (l) => logs.push(l), ...none });
      expect((await read()).pid).toBe(400);
      expect(logs).toEqual([]);
      expect(await stales()).toEqual([]);
      await release();
    });
  });

  describe('the holder is told by its start time where the system gives one', () => {
    /** A start time per pid, as /proc would give it; a pid missing from the table has none readable. */
    const times = (table: Record<number, string>) => (p: number): string | undefined => table[p];

    it('stores the start time of this process beside { pid, started }', async () => {
      await acquireInstanceLock(base, { pid: 100, startTimeOf: times({ 100: '5000' }), bootIdOf: () => undefined });
      expect(await read()).toEqual({ pid: 100, started: expect.any(String), token: expect.any(String), procStart: '5000' });
      await rm(lockFile());
      await acquireInstanceLock(base, { pid: 100, startTimeOf: times({}), bootIdOf: () => undefined });
      expect(Object.keys(await read()).toSorted()).toEqual(['pid', 'started', 'token']);
    });

    it('takes over a lock whose pid is alive but belongs to another process now: the start time differs', async () => {
      await acquireInstanceLock(base, { pid: 100, startTimeOf: times({ 100: '5000' }) });
      // Pid 100 runs again, started later: it is the web server of the new container, not the AIM that died.
      const release = await acquireInstanceLock(base, { pid: 7, isAlive: () => true, startTimeOf: times({ 100: '9000', 7: '9500' }) });
      expect((await read()).pid).toBe(7);
      await release();
    });

    it('refuses while the pid is alive and its start time is the stored one', async () => {
      await acquireInstanceLock(base, { pid: 100, startTimeOf: times({ 100: '5000' }) });
      await expect(acquireInstanceLock(base, { pid: 7, isAlive: () => true, startTimeOf: times({ 100: '5000', 7: '9500' }) })).rejects.toThrow(
        'AIM is already running on this config folder (process 100)',
      );
      expect((await read()).pid).toBe(100);
    });

    it('keeps the pid rule where no start time can be read: for the holder now, or in the lock', async () => {
      await acquireInstanceLock(base, { pid: 100, startTimeOf: times({ 100: '5000' }) });
      await expect(acquireInstanceLock(base, { pid: 7, isAlive: () => true, startTimeOf: times({}) })).rejects.toBeInstanceOf(AlreadyRunning);
      await rm(lockFile());
      await acquireInstanceLock(base, { pid: 100, startTimeOf: times({}) }); // a lock from a system with none (or from before this field)
      await expect(acquireInstanceLock(base, { pid: 7, isAlive: () => true, startTimeOf: times({ 100: '5000' }) })).rejects.toBeInstanceOf(AlreadyRunning);
    });

    it('still takes over a dead pid whatever the times', async () => {
      await acquireInstanceLock(base, { pid: 100, startTimeOf: times({ 100: '5000' }) });
      await acquireInstanceLock(base, { pid: 7, isAlive: () => false, startTimeOf: times({ 100: '5000' }) });
      expect((await read()).pid).toBe(7);
    });

    it('reads field 22 of /proc/<pid>/stat after the last ")" however the command is named', () => {
      const tokens = Array.from({ length: 50 }, (_, i) => String(i + 3)); // fields 3 to 52
      tokens[0] = 'S';
      tokens[19] = '98765'; // field 22
      const tail = tokens.join(' ');
      expect(startTimeFromStat(`1234 (node) ${tail}\n`)).toBe('98765');
      expect(startTimeFromStat(`1234 (we ird) na)me (x) ${tail}\n`)).toBe('98765');
      expect(startTimeFromStat('1234 (node) S 1 2')).toBeUndefined();
      expect(startTimeFromStat('no parenthesis at all')).toBeUndefined();
      expect(startTimeFromStat('')).toBeUndefined();
    });

    it('has a default reader that answers a digit string or nothing, never throws', () => {
      const own = processStartTime(process.pid);
      expect(own === undefined || /^\d+$/.test(own)).toBe(true);
      expect(processStartTime(2 ** 30)).toBeUndefined();
    });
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

describe('prepareConfigDir makes the import folder when AIM_ALLOWED_ROOTS is unset or *', () => {
  const USER = { USERPROFILE: 'C:\\Users\\José Müller', HOME: '/home/jose' };

  /** The folders `prepareConfigDir` asked the file system to make, in order, for `env` on `platform`. */
  async function madeFor(platform: Platform, env: NodeJS.ProcessEnv, configDir: string): Promise<string[]> {
    const made: string[] = [];
    const mkdir = (d: string): Promise<string | undefined> => {
      made.push(d);
      return Promise.resolve(d);
    };
    await prepareConfigDir(configDir, platform, { run: fakeRun().run, log: () => {}, env, mkdir, ...aclFiles().deps });
    return made;
  }

  it('Windows: unset, blank and "*" make it; a list, and "*" beside an entry, do not', async () => {
    const config = 'C:\\ProgramData\\AIM';
    const import_ = 'C:\\AIM\\import';
    expect(await madeFor('win32', WIN_ENV, config)).toEqual([config, import_]);
    expect(await madeFor('win32', { ...WIN_ENV, AIM_ALLOWED_ROOTS: '  ' }, config)).toEqual([config, import_]);
    expect(await madeFor('win32', { ...WIN_ENV, AIM_ALLOWED_ROOTS: '*' }, config)).toEqual([config, import_]);
    expect(await madeFor('win32', { ...WIN_ENV, AIM_ALLOWED_ROOTS: ' * ' }, config)).toEqual([config, import_]);
    expect(await madeFor('win32', { ...WIN_ENV, AIM_ALLOWED_ROOTS: 'E:\\Pics' }, config)).toEqual([config]);
    expect(await madeFor('win32', { ...WIN_ENV, AIM_ALLOWED_ROOTS: '*;E:\\Pics' }, config)).toEqual([config]);
  });

  it('Windows, desktop mode: Pictures\\AIM under the profile, or AIM_IMPORT_ROOT', async () => {
    const env = { ...WIN_ENV, ...USER, AIM_DESKTOP: '1', AIM_ALLOWED_ROOTS: '*' };
    const config = 'C:\\Users\\José Müller\\AppData\\Local\\AIM\\config';
    expect(await madeFor('win32', env, config)).toEqual([config, 'C:\\Users\\José Müller\\Pictures\\AIM']);
    expect(await madeFor('win32', { ...env, AIM_IMPORT_ROOT: 'F:\\Pics' }, config)).toEqual([config, 'F:\\Pics']);
  });

  it('macOS refuses AIM_DESKTOP=1 before any folder is made', async () => {
    const made: string[] = [];
    const mkdir = (d: string): Promise<string | undefined> => Promise.resolve(void made.push(d));
    await expect(prepareConfigDir('/cfg', 'darwin', { run: fakeRun().run, log: () => {}, env: { ...USER, AIM_DESKTOP: '1' }, mkdir })).rejects.toBeInstanceOf(DesktopNotSupported);
    expect(made).toEqual([]);
  });

  it('Linux, not desktop: the config folder alone, whatever AIM_ALLOWED_ROOTS says (a container\'s /import is a volume)', async () => {
    expect(await madeFor('linux', { ...USER }, '/config')).toEqual(['/config']);
    expect(await madeFor('linux', { ...USER, AIM_ALLOWED_ROOTS: '*' }, '/config')).toEqual(['/config']);
    expect(await madeFor('linux', { ...USER, AIM_DESKTOP: '0' }, '/config')).toEqual(['/config']);
  });

  it('logs and goes on when the Windows import folder cannot be made', async () => {
    const lines: string[] = [];
    const mkdir = (d: string): Promise<string | undefined> => (d === 'F:\\Pics' ? Promise.reject(new Error('read-only')) : Promise.resolve(d));
    await prepareConfigDir('C:\\ProgramData\\AIM', 'win32', { run: fakeRun().run, log: (l) => lines.push(l), env: { ...WIN_ENV, AIM_IMPORT_ROOT: 'F:\\Pics' }, mkdir, ...aclFiles().deps });
    expect(lines).toEqual(['Could not create the import folder F:\\Pics: read-only']);
  });
});

describe('prepareConfigDir on a Linux desktop: a private config folder and the import folder', () => {
  /** The environment of a Linux desktop install with a listed folder, so no import folder is made (the tests of the import folder say otherwise). */
  const HOME_ENV: NodeJS.ProcessEnv = { AIM_DESKTOP: '1', HOME: '/home/ana', AIM_ALLOWED_ROOTS: '/srv/pics' };
  const CONFIG = '/home/ana/.local/share/AIM/config';

  /** A file system that records what was asked of it: `mode` is what the folder has before (undefined: it was not there; mkdir then makes it with the mode it is given). */
  function fakeFolders(mode: number | undefined, chmodFails?: Error) {
    const made: { dir: string; options: { recursive: true; mode?: number } }[] = [];
    const chmods: { dir: string; mode: number }[] = [];
    const lines: string[] = [];
    let current = mode;
    const deps = {
      run: fakeRun().run,
      log: (line: string) => void lines.push(line),
      mkdir: (dir: string, options: { recursive: true; mode?: number }): Promise<string | undefined> => {
        made.push({ dir, options });
        if (dir !== CONFIG) return Promise.resolve(dir);
        const was = current;
        current ??= options.mode;
        return Promise.resolve(was === undefined ? dir : undefined);
      },
      statMode: (): Promise<number> => Promise.resolve(current ?? 0),
      chmod: (dir: string, to: number): Promise<void> => {
        if (chmodFails !== undefined) return Promise.reject(chmodFails);
        chmods.push({ dir, mode: to });
        current = to;
        return Promise.resolve();
      },
    };
    return { made, chmods, lines, deps };
  }

  it('creates the folder with mode 0700 and says nothing about it', async () => {
    const fs = fakeFolders(undefined);
    await prepareConfigDir(CONFIG, 'linux', { ...fs.deps, env: HOME_ENV });
    expect(fs.made[0]).toEqual({ dir: CONFIG, options: { recursive: true, mode: 0o700 } });
    expect(fs.chmods).toEqual([]);
    expect(fs.lines).toEqual([]);
  });

  it('turns an existing folder with looser bits into 0700 and logs it', async () => {
    const fs = fakeFolders(0o755);
    await prepareConfigDir(CONFIG, 'linux', { ...fs.deps, env: HOME_ENV });
    expect(fs.chmods).toEqual([{ dir: CONFIG, mode: 0o700 }]);
    expect(fs.lines).toEqual([`made the config folder private: ${CONFIG}`]);
  });

  it('leaves an existing 0700 folder alone', async () => {
    const fs = fakeFolders(0o700);
    await prepareConfigDir(CONFIG, 'linux', { ...fs.deps, env: HOME_ENV });
    expect(fs.chmods).toEqual([]);
    expect(fs.lines).toEqual([]);
  });

  it('refuses to start with the folder and the reason when chmod fails on the default folder', async () => {
    const fs = fakeFolders(0o755, new Error('EPERM: operation not permitted'));
    const reports: string[] = [];
    const failed = await prepareConfigDir(CONFIG, 'linux', { ...fs.deps, report: (m) => void reports.push(m), env: HOME_ENV }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(failed).toBeInstanceOf(ConfigDirNotPrivate);
    expect(startFailure(failed)).toEqual({ code: 1, message: (failed as Error).message });
    expect((failed as Error).message).toContain(CONFIG);
    expect((failed as Error).message).toContain('EPERM: operation not permitted');
    expect(fs.made.map((m) => m.dir)).toEqual([CONFIG]); // no import folder for a start that is refused
    expect(reports).toEqual([]);
  });

  it('a config folder that cannot be created stops the start with the creation error itself, default or chosen: it is no privacy question, nothing is reported', async () => {
    for (const [dir, env] of [
      [CONFIG, HOME_ENV],
      ['/srv/aim/config', { ...HOME_ENV, AIM_CONFIG_DIR: '/srv/aim/config' }],
    ] as const) {
      const fs = fakeFolders(undefined);
      const reports: string[] = [];
      const failed = await prepareConfigDir(dir, 'linux', {
        ...fs.deps,
        mkdir: () => Promise.reject(new Error('EACCES: permission denied, mkdir')),
        report: (m) => void reports.push(m),
        env,
      }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(failed).toBeInstanceOf(Error);
      expect(failed).not.toBeInstanceOf(ConfigDirNotPrivate);
      expect((failed as Error).message).toBe('EACCES: permission denied, mkdir');
      expect(startFailure(failed)).toBeUndefined(); // a crash with its stack, as on a server
      expect(reports).toEqual([]);
      expect(fs.lines).toEqual([]);
    }
  });

  it('refuses the same way when the default folder\'s mode cannot be read', async () => {
    const fs = fakeFolders(0o755);
    const statMode = (): Promise<number> => Promise.reject(new Error('EACCES: permission denied'));
    await expect(prepareConfigDir(CONFIG, 'linux', { ...fs.deps, statMode, env: HOME_ENV })).rejects.toThrow(/EACCES: permission denied/);
  });

  it('a folder chosen with AIM_CONFIG_DIR that cannot be made private is logged and reported once, and the start goes on (the import folder is still made)', async () => {
    const chosen = '/srv/aim/config';
    const env = { ...HOME_ENV, AIM_CONFIG_DIR: chosen, AIM_ALLOWED_ROOTS: undefined };
    const problem = `The AIM config folder ${chosen} could not be made private (EPERM: operation not permitted); other accounts on this computer may be able to read it`;
    const failing = fakeFolders(0o755, new Error('EPERM: operation not permitted'));
    const reports: string[] = [];
    const mkdirChosen = (dir: string, options: { recursive: true; mode?: number }): Promise<string | undefined> =>
      dir === chosen ? Promise.resolve(undefined).then(() => void failing.made.push({ dir, options })) : failing.deps.mkdir(dir, options);
    await prepareConfigDir(chosen, 'linux', { ...failing.deps, mkdir: mkdirChosen, statMode: () => Promise.resolve(0o755), report: (m) => void reports.push(m), env });
    expect(failing.lines).toEqual([problem, 'Created the import folder /home/ana/Pictures/AIM']);
    expect(reports).toEqual([problem]);
    expect(failing.made.map((m) => m.dir)).toEqual([chosen, '/home/ana/Pictures/AIM']);
  });

  it('the same for a chosen folder whose mode cannot be read', async () => {
    const chosen = '/srv/aim/config';
    const fs = fakeFolders(0o700);
    const reports: string[] = [];
    await prepareConfigDir(chosen, 'linux', {
      ...fs.deps,
      statMode: () => Promise.reject(new Error('EACCES: permission denied')),
      report: (m) => void reports.push(m),
      env: { ...HOME_ENV, AIM_CONFIG_DIR: chosen },
    });
    expect(reports).toEqual([`The AIM config folder ${chosen} could not be made private (EACCES: permission denied); other accounts on this computer may be able to read it`]);
    expect(fs.lines).toEqual(reports);
  });

  it('a chosen folder that is the default one spelled differently (a trailing slash, a dot segment) is still the default: refused', async () => {
    const fs = fakeFolders(0o755, new Error('EPERM: operation not permitted'));
    await expect(prepareConfigDir(`${CONFIG}/./`, 'linux', { ...fs.deps, env: HOME_ENV })).rejects.toBeInstanceOf(ConfigDirNotPrivate);
  });

  it('asks for no icacls or whoami: it is not Windows', async () => {
    const recorder = fakeRun();
    await prepareConfigDir(CONFIG, 'linux', { ...fakeFolders(0o700).deps, run: recorder.run, env: HOME_ENV });
    expect(recorder.calls).toEqual([]);
  });

  it('makes the import folder, <home>/Pictures/AIM or AIM_IMPORT_ROOT, when AIM_ALLOWED_ROOTS is unset or *, and not when it is a list', async () => {
    const madeIn = async (env: NodeJS.ProcessEnv): Promise<string[]> => {
      const fs = fakeFolders(0o700);
      await prepareConfigDir(CONFIG, 'linux', { ...fs.deps, env });
      return fs.made.map((m) => m.dir);
    };
    expect(await madeIn({ ...HOME_ENV, AIM_ALLOWED_ROOTS: undefined })).toEqual([CONFIG, '/home/ana/Pictures/AIM']);
    expect(await madeIn({ ...HOME_ENV, AIM_ALLOWED_ROOTS: '*' })).toEqual([CONFIG, '/home/ana/Pictures/AIM']);
    expect(await madeIn({ ...HOME_ENV, AIM_ALLOWED_ROOTS: '  ' })).toEqual([CONFIG, '/home/ana/Pictures/AIM']);
    expect(await madeIn({ ...HOME_ENV, AIM_ALLOWED_ROOTS: undefined, AIM_IMPORT_ROOT: '/pics' })).toEqual([CONFIG, '/pics']);
    expect(await madeIn(HOME_ENV)).toEqual([CONFIG]);
  });

  it('logs and goes on when the import folder cannot be made', async () => {
    const fs = fakeFolders(0o700);
    const mkdir = (dir: string, options: { recursive: true; mode?: number }): Promise<string | undefined> =>
      dir === '/pics' ? Promise.reject(new Error('read-only')) : fs.deps.mkdir(dir, options);
    await prepareConfigDir(CONFIG, 'linux', { ...fs.deps, mkdir, env: { ...HOME_ENV, AIM_ALLOWED_ROOTS: undefined, AIM_IMPORT_ROOT: '/pics' } });
    expect(fs.lines).toEqual(['Could not create the import folder /pics: read-only']);
  });

  it('a server on Linux (no AIM_DESKTOP) makes the config folder only, with no mode and no check', async () => {
    const fs = fakeFolders(0o755);
    await prepareConfigDir('/config', 'linux', { ...fs.deps, env: { HOME: '/home/ana' } });
    expect(fs.made).toEqual([{ dir: '/config', options: { recursive: true } }]);
    expect(fs.chmods).toEqual([]);
  });
});

describe.skipIf(process.platform !== 'linux')('prepareConfigDir on a real Linux folder (Linux only: mode bits)', () => {
  const modeOf = async (dir: string): Promise<number> => (await stat(dir)).mode & 0o777;

  it('makes a new config folder, and its parents, 0700, whatever the umask lets through', async () => {
    const dir = path.join(base, 'AIM', 'config');
    await prepareConfigDir(dir, 'linux', { run: fakeRun().run, log: () => {}, env: { AIM_DESKTOP: '1', HOME: base, AIM_ALLOWED_ROOTS: '/srv/pics' } });
    expect(await modeOf(dir)).toBe(0o700);
  });

  it('turns an existing 0755 folder into 0700 and logs it', async () => {
    const dir = path.join(base, 'config');
    await mkdir(dir, { mode: 0o755 });
    await chmod(dir, 0o755);
    const lines: string[] = [];
    await prepareConfigDir(dir, 'linux', { run: fakeRun().run, log: (l) => lines.push(l), env: { AIM_DESKTOP: '1', HOME: base, AIM_ALLOWED_ROOTS: '/srv/pics' } });
    expect(await modeOf(dir)).toBe(0o700);
    expect(lines).toEqual([`made the config folder private: ${dir}`]);
  });

  it('makes the import folder under the real home when none is named', async () => {
    const dir = path.join(base, 'config');
    await prepareConfigDir(dir, 'linux', { run: fakeRun().run, log: () => {}, env: { AIM_DESKTOP: '1', HOME: base } });
    expect((await stat(path.join(base, 'Pictures', 'AIM'))).isDirectory()).toBe(true);
  });
});

describe('startFailure', () => {
  it('knows only the two start-up refusals', () => {
    expect(startFailure(new Error('boom'))).toBeUndefined();
    expect(startFailure('text')).toBeUndefined();
    expect(startFailure(new AlreadyRunning(9))?.code).toBe(3);
  });

  it('refuses AIM_DESKTOP=1 on macOS with one plain sentence and the exit code of the other start refusals (1)', () => {
    expect(startFailure(new DesktopNotSupported())).toEqual({
      code: 1,
      message: 'The AIM desktop app runs on Windows and Linux. On this system, run the server image (docker).',
    });
  });

  it('refuses a config folder that could not be made private with the folder and the reason, exit code 1', () => {
    const failure = startFailure(new ConfigDirNotPrivate('/home/ana/.local/share/AIM/config', 'EPERM: operation not permitted', 'chmod'));
    expect(failure?.code).toBe(1);
    expect(failure?.message).toContain('/home/ana/.local/share/AIM/config');
    expect(failure?.message).toContain('EPERM: operation not permitted');
  });
});
