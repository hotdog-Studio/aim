import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SourceFile } from '@aim/core/plugins';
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
});

describe('walkDir', () => {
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

  it('skips symlinks to files and directories', async (ctx) => {
    await writeFile(path.join(outside, 'secret.txt'), 'secret');
    try {
      await symlink(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'), 'file');
      await symlink(outside, path.join(root, 'linkdir'), 'dir');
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
    'yields readError for an unreadable file and keeps walking',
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
});
