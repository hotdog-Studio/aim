import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SourceFile } from '@aim/core/plugins';
import { ACLS_ON_TEMP, denyOwnAccount, restoreAllDenies } from '../../test/helpers/win-acl.ts';
import { isHiddenPath, walkDir } from './walk.ts';

async function collect(it: AsyncIterable<SourceFile>): Promise<SourceFile[]> {
  const out: SourceFile[] = [];
  for await (const f of it) out.push(f);
  return out;
}

const names = (files: SourceFile[]) => files.map((f) => f.relpath).sort();

let root: string;
let outside: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'aim-walk-'));
  outside = await mkdtemp(path.join(tmpdir(), 'aim-walk-out-'));
  await mkdir(path.join(root, 'DCIM', '100X'), { recursive: true });
  await mkdir(path.join(root, '.Trashes'));
  await mkdir(path.join(root, 'MISC'));
  await writeFile(path.join(root, 'DCIM', '100X', 'A.JPG'), 'abcde');
  await writeFile(path.join(root, 'DCIM', '100X', '._A.JPG'), 'x');
  await writeFile(path.join(root, '.Trashes', 'x'), 'x');
  await writeFile(path.join(root, 'MISC', 'y.bin'), '12');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

describe('isHiddenPath', () => {
  it('flags dot segments and ._ basenames only', () => {
    expect(isHiddenPath('.Trashes/x')).toBe(true);
    expect(isHiddenPath('DCIM/100X/._A.JPG')).toBe(true);
    expect(isHiddenPath('a/.b/c.jpg')).toBe(true);
    expect(isHiddenPath('DCIM/100X/A.JPG')).toBe(false);
    expect(isHiddenPath('a/b_.jpg')).toBe(false);
    // Path steps are not hidden names (R164): a camera listing one shows it as a read error.
    expect(isHiddenPath('DCIM/../../x.jpg')).toBe(false);
    expect(isHiddenPath('DCIM/100X/..')).toBe(false);
    expect(isHiddenPath('../.Trashes/x')).toBe(true);
  });

  it('flags the three Windows system folders at the top of a volume, in any case, and nowhere else (D63)', () => {
    for (const name of ['System Volume Information', '$RECYCLE.BIN', 'RECYCLER']) {
      expect(isHiddenPath(`${name}/x.jpg`)).toBe(true);
      expect(isHiddenPath(`${name.toLowerCase()}/deep/x.jpg`)).toBe(true);
      expect(isHiddenPath(`${name.toUpperCase()}/x.jpg`)).toBe(true);
      expect(isHiddenPath(name)).toBe(true);
      // Only the FIRST segment, exactly: a deeper folder of that name is the user's own, and a prefix is another name.
      expect(isHiddenPath(`DCIM/${name}/x.jpg`)).toBe(false);
      expect(isHiddenPath(`${name} copy/x.jpg`)).toBe(false);
      expect(isHiddenPath(`${name}2/x.jpg`)).toBe(false);
      expect(isHiddenPath(`x${name}/x.jpg`)).toBe(false);
    }
    // A leading path step is not a segment (as for the dot rule): the folder is still the first named one.
    expect(isHiddenPath('./RECYCLER/x.jpg')).toBe(true);
  });
});

describe('walkDir', () => {
  afterEach(restoreAllDenies);

  it('yields posix relpaths with size and integer ms mtime', async () => {
    const files = await collect(walkDir(root, { skipHidden: true }));
    expect(names(files)).toEqual(['DCIM/100X/A.JPG', 'MISC/y.bin']);
    for (const f of files) {
      expect(f.relpath).not.toContain('\\');
      expect(Number.isInteger(f.mtime)).toBe(true);
      expect(f.mtime).toBeGreaterThan(1_000_000_000_000);
      expect(f.readError).toBeUndefined();
    }
    expect(files.find((f) => f.relpath === 'DCIM/100X/A.JPG')?.size).toBe(5);
  });

  it('includes hidden entries when skipHidden is false', async () => {
    const files = await collect(walkDir(root, { skipHidden: false }));
    expect(names(files)).toEqual([
      '.Trashes/x',
      'DCIM/100X/._A.JPG',
      'DCIM/100X/A.JPG',
      'MISC/y.bin',
    ]);
  });

  it('restricts to a top-level directory, case-insensitively, keeping on-disk names', async () => {
    const files = await collect(walkDir(root, { skipHidden: true, under: 'dcim' }));
    expect(names(files)).toEqual(['DCIM/100X/A.JPG']);
    const exact = await collect(walkDir(root, { skipHidden: true, under: 'DCIM' }));
    expect(names(exact)).toEqual(['DCIM/100X/A.JPG']);
  });

  it('does not enter a system folder at the root, but reads the same name deeper down (D63)', async () => {
    await mkdir(path.join(root, 'System Volume Information'));
    await mkdir(path.join(root, '$RECYCLE.BIN', 'S-1-5'), { recursive: true });
    await mkdir(path.join(root, 'recycler'));
    await mkdir(path.join(root, 'DCIM', 'RECYCLER'));
    await writeFile(path.join(root, 'System Volume Information', 'tracking.log'), 'x');
    await writeFile(path.join(root, '$RECYCLE.BIN', 'S-1-5', 'old.jpg'), 'x');
    await writeFile(path.join(root, 'recycler', 'old.jpg'), 'x');
    await writeFile(path.join(root, 'DCIM', 'RECYCLER', 'mine.jpg'), 'x');
    expect(names(await collect(walkDir(root, { skipHidden: true })))).toEqual(['DCIM/100X/A.JPG', 'DCIM/RECYCLER/mine.jpg', 'MISC/y.bin']);
    expect(names(await collect(walkDir(root, { skipHidden: true, under: 'RECYCLER' })))).toEqual([]);
    const all = await collect(walkDir(root, { skipHidden: false }));
    expect(names(all)).toContain('System Volume Information/tracking.log');
  });

  it('yields nothing when under does not exist', async () => {
    expect(await collect(walkDir(root, { skipHidden: false, under: 'NOPE' }))).toEqual([]);
  });

  it('maxDepth 1 yields only the files at the root, hidden ones included, and never descends', async () => {
    await writeFile(path.join(root, 'TOP.JPG'), 'abc');
    await writeFile(path.join(root, '.stignore'), 'x');
    expect(names(await collect(walkDir(root, { skipHidden: false, maxDepth: 1 })))).toEqual(['.stignore', 'TOP.JPG']);
  });

  it('maxDepth 2 descends one level: files two segments deep, nothing deeper', async () => {
    expect(names(await collect(walkDir(root, { skipHidden: false, maxDepth: 2 })))).toEqual(['.Trashes/x', 'MISC/y.bin']);
  });

  it('maxDepth counts the under directory as the first level', async () => {
    const atDepth = async (maxDepth: number) => names(await collect(walkDir(root, { skipHidden: false, under: 'DCIM', maxDepth })));
    expect([await atDepth(2), await atDepth(3)]).toEqual([[], ['DCIM/100X/._A.JPG', 'DCIM/100X/A.JPG']]);
  });

  it('skips a symlink to a directory (a junction on Windows, which needs no privilege)', async () => {
    await writeFile(path.join(outside, 'secret.txt'), 'secret');
    await symlink(outside, path.join(root, 'linkdir'), process.platform === 'win32' ? 'junction' : 'dir');
    const files = await collect(walkDir(root, { skipHidden: false }));
    expect(names(files).filter((n) => n.startsWith('link'))).toEqual([]);
    expect(names(files)).toHaveLength(4);
  });

  it('skips a symlink to a file (skipped where the account may not make one: Windows without Developer Mode or administrator rights)', async (ctx) => {
    await writeFile(path.join(outside, 'secret.txt'), 'secret');
    try {
      await symlink(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'), 'file');
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EISDIR' || code === 'UNKNOWN') {
        ctx.skip();
        return;
      }
      throw e;
    }
    const files = await collect(walkDir(root, { skipHidden: false }));
    expect(names(files).filter((n) => n.startsWith('link'))).toEqual([]);
    expect(names(files)).toHaveLength(4);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'yields readError for an unreadable file and keeps walking (POSIX only: mode 000 and not root; the Windows twin is an unlistable folder)',
    async () => {
      const bad = path.join(root, 'MISC', 'locked.bin');
      await writeFile(bad, 'nope');
      await chmod(bad, 0o000);
      try {
        const files = await collect(walkDir(root, { skipHidden: true }));
        const locked = files.find((f) => f.relpath === 'MISC/locked.bin');
        expect(locked).toMatchObject({ size: 0, mtime: 0 });
        expect(locked?.readError).toBeTruthy();
        expect(names(files)).toContain('MISC/y.bin');
      } finally {
        await chmod(bad, 0o644);
      }
    },
  );

  // access() on Windows reads the read-only attribute, not the list, so a file the account is denied is not seen as unreadable until it is read;
  // a folder it may not list is, and is reported at once.
  it.skipIf(process.platform !== 'win32' || !ACLS_ON_TEMP)('yields readError for a folder that cannot be listed and keeps walking (Windows only: real icacls, the twin of the unreadable file; skipped where the temp folder keeps no access lists)', async () => {
    const locked = path.join(root, 'MISC', 'locked');
    await mkdir(locked);
    await writeFile(path.join(locked, 'inside.bin'), 'nope');
    const restore = await denyOwnAccount(locked, 'RD');
    try {
      const files = await collect(walkDir(root, { skipHidden: true }));
      const found = files.find((f) => f.relpath === 'MISC/locked');
      expect(found).toMatchObject({ size: 0, mtime: 0 });
      expect(found?.readError).toMatch(/^(?:EPERM|EACCES)$/);
      expect(names(files)).toContain('MISC/y.bin');
    } finally {
      await restore();
    }
  }, 20_000);
});

describe('walkDir and the file the write test makes (D116)', () => {
  const EXACT = '.aim-write-test-0123456789abcdef';

  it('never yields the zero-byte file of the exact name, hidden files or not, and yields a user file that only looks like it', async () => {
    await writeFile(path.join(root, EXACT), '');
    await writeFile(path.join(root, 'MISC', EXACT), '');
    await writeFile(path.join(root, '.aim-write-test-notes.txt'), 'mine');
    await writeFile(path.join(root, '.aim-write-test-fedcba9876543210'), 'with bytes');
    const all = names(await collect(walkDir(root, { skipHidden: false })));
    expect(all).toEqual(['.Trashes/x', '.aim-write-test-fedcba9876543210', '.aim-write-test-notes.txt', 'DCIM/100X/._A.JPG', 'DCIM/100X/A.JPG', 'MISC/y.bin']);
    expect(names(await collect(walkDir(root, { skipHidden: true })))).toEqual(['DCIM/100X/A.JPG', 'MISC/y.bin']);
  });
});
