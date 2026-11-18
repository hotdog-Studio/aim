import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ACLS_ON_TEMP, denyOwnAccount, restoreAllDenies } from '../../test/helpers/win-acl.ts';
import { canWrite, cannotWriteText, isWriteTestFile, isWriteTestName } from './write-test.ts';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-write-test-'));
});

afterEach(async () => {
  await restoreAllDenies();
  await rm(dir, { recursive: true, force: true });
});

const listing = async (): Promise<string[]> => (await readdir(dir)).sort();

const EXACT = '.aim-write-test-0123456789abcdef';

describe('the name of the file the write test makes', () => {
  it.each([EXACT, '.aim-write-test-ffffffffffffffff'])('is of the shape: %s', (name) => {
    expect(isWriteTestName(name)).toBe(true);
  });

  it.each([
    '.aim-write-test-notes.txt',
    '.aim-write-test-0123456789abcde',
    '.aim-write-test-0123456789abcdef0',
    '.aim-write-test-0123456789ABCDEF',
    '.aim-write-test-0123456789abcdeg',
    'aim-write-test-0123456789abcdef',
    '.aim-write-test-0123456789abcdef.txt',
    ' .aim-write-test-0123456789abcdef',
    '',
  ])('is not of the shape: %j', (name) => {
    expect(isWriteTestName(name)).toBe(false);
  });

  it('is the test file only when it is a regular file with no bytes', () => {
    const file = { isFile: () => true, size: 0 };
    expect(isWriteTestFile(EXACT, file)).toBe(true);
    expect(isWriteTestFile(EXACT, { isFile: () => true, size: 1 })).toBe(false);
    expect(isWriteTestFile(EXACT, { isFile: () => false, size: 0 })).toBe(false);
    expect(isWriteTestFile('.aim-write-test-notes.txt', file)).toBe(false);
  });
});

describe('canWrite', () => {
  it('makes a file, removes it and answers ok, leaving the folder as it was', async () => {
    await writeFile(path.join(dir, 'A.JPG'), 'abc');
    expect(await canWrite(dir)).toEqual({ ok: true });
    expect(await listing()).toEqual(['A.JPG']);
  });

  it('creates its file exclusively: a file already under the name it chose is never written over', async () => {
    await writeFile(path.join(dir, '.aim-write-test-aaaaaaaaaaaaaaaa'), 'mine');
    const answer = await canWrite(dir, { suffix: () => 'aaaaaaaaaaaaaaaa' });
    expect(answer).toMatchObject({ ok: false });
    expect(!answer.ok && answer.reason).toContain('EEXIST');
    expect(await readFile(path.join(dir, '.aim-write-test-aaaaaaaaaaaaaaaa'), 'utf8')).toBe('mine');
  });

  it('counts a folder that does not exist yet as writable: nothing in it can be moved or deleted', async () => {
    expect(await canWrite(path.join(dir, 'missing'))).toEqual({ ok: true });
    expect(await listing()).toEqual([]);
  });

  it('says why when the folder is a file, in the system words on one line', async () => {
    const file = path.join(dir, 'plain.txt');
    await writeFile(file, 'x');
    const answer = await canWrite(file);
    expect(answer.ok).toBe(false);
    expect(!answer.ok && answer.reason).toMatch(/^[^\n\r]+$/);
    expect(!answer.ok && answer.reason).toMatch(/is not a folder|ENOTDIR/);
  });

  it('removes a leftover of an earlier test: the exact name, a regular file, no bytes', async () => {
    await writeFile(path.join(dir, EXACT), '');
    await writeFile(path.join(dir, 'A.JPG'), 'abc');
    expect(await canWrite(dir)).toEqual({ ok: true });
    expect(await listing()).toEqual(['A.JPG']);
  });

  it('leaves alone a file with a name like the test only: the user\'s own notes, a file with bytes under the exact name, a folder, a name of the wrong shape', async () => {
    const mine = ['.aim-write-test-notes.txt', '.aim-write-test-0123456789abcde', '.aim-write-test-FEDCBA9876543211', '.aim-write-test-0123456789abcdef.txt'];
    for (const name of mine) await writeFile(path.join(dir, name), '');
    await writeFile(path.join(dir, EXACT), 'the user\'s data');
    await mkdir(path.join(dir, '.aim-write-test-fedcba9876543210'));
    expect(await canWrite(dir)).toEqual({ ok: true });
    expect(await listing()).toEqual([...mine, '.aim-write-test-fedcba9876543210', EXACT].sort());
    expect(await readFile(path.join(dir, EXACT), 'utf8')).toBe('the user\'s data');
    expect((await stat(path.join(dir, '.aim-write-test-fedcba9876543210'))).isDirectory()).toBe(true);
  });

  it('removes a leftover only in the folder it tests, not in the folders below it', async () => {
    await mkdir(path.join(dir, 'phone'));
    await writeFile(path.join(dir, 'phone', EXACT), '');
    expect(await canWrite(dir)).toEqual({ ok: true });
    expect(await readdir(path.join(dir, 'phone'))).toEqual([EXACT]);
  });

  // A permission bit means nothing to root or on Windows; the Linux lane runs this as the unprivileged user.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('is refused by a read-only folder with its reason (POSIX only: mode 555; the Windows twin is an ACL deny)', async () => {
    await chmod(dir, 0o555);
    try {
      const answer = await canWrite(dir);
      expect(answer).toMatchObject({ ok: false });
      expect(!answer.ok && answer.reason).toContain('EACCES');
    } finally {
      await chmod(dir, 0o755);
    }
  });

  it.skipIf(process.platform !== 'win32' || !ACLS_ON_TEMP)(
    'is refused by a folder an ACL denies writing in, which access() never saw (Windows only: real icacls, the twin of mode 555; skipped where the temp folder keeps no access lists)',
    async () => {
      await denyOwnAccount(dir, 'WD,AD');
      const answer = await canWrite(dir);
      expect(answer).toMatchObject({ ok: false });
      expect(!answer.ok && answer.reason).toMatch(/EPERM|EACCES/);
    },
    20_000,
  );
});

describe('the words of a refusal', () => {
  it('says the folder and the reason', () => {
    expect(cannotWriteText('/drop', 'EACCES: permission denied')).toBe('AIM cannot write to /drop: EACCES: permission denied');
  });
});
