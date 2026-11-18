import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenError, existingDrives, listDirs, pickerRoots, underAllowedFolders, underAllowedRoots } from './fsdirs.ts';

// Passes through to the real realpath; a test makes it fail for one path to stand in for ELOOP or EACCES.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, realpathSync: Object.assign(vi.fn(actual.realpathSync), { native: vi.fn(actual.realpathSync.native) }) };
});

const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');

/** Makes resolving any path that contains `part` fail with `code`. */
function failResolving(part: string, code: string): void {
  vi.mocked(realpathSync.native).mockImplementation(((p: string) => {
    if (p.includes(part)) throw Object.assign(new Error(`${code}: cannot resolve`), { code });
    return actualFs.realpathSync.native(p);
  }) as typeof realpathSync.native);
}

let base: string;
let root: string;
let outside: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'aim-fsdirs-'));
  root = path.join(base, 'import');
  outside = path.join(base, 'outside');
  await mkdir(path.join(root, 'luts'), { recursive: true });
  await mkdir(outside);
  await writeFile(path.join(root, 'luts', 'a.cube'), 'LUT');
  await writeFile(path.join(outside, 'b.cube'), 'LUT');
});

afterEach(async () => {
  vi.mocked(realpathSync.native).mockReset();
  await rm(base, { recursive: true, force: true });
});

/** A symlink to a directory (a junction on Windows, which needs no privilege); the test skips where even that fails. */
async function linkDir(target: string, link: string, ctx: { skip(): never }): Promise<void> {
  try {
    await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'UNKNOWN') ctx.skip();
    throw e;
  }
}

describe('underAllowedRoots', () => {
  it('passes a root itself, a file below it and a path not created yet', () => {
    expect(underAllowedRoots(root, [root])).toBe(true);
    expect(underAllowedRoots(path.join(root, 'luts', 'a.cube'), [root])).toBe(true);
    expect(underAllowedRoots(path.join(root, 'later', 'deeper', 'new.cube'), [root])).toBe(true);
  });

  it('refuses a path outside every root, one that climbs out with .., and one that only shares a root name as a prefix', () => {
    expect(underAllowedRoots(path.join(outside, 'b.cube'), [root])).toBe(false);
    expect(underAllowedRoots(path.join(root, '..', 'outside', 'b.cube'), [root])).toBe(false);
    expect(underAllowedRoots(`${root}-sibling`, [root])).toBe(false);
    expect(underAllowedRoots(path.join(root, 'luts'), [])).toBe(false);
  });

  it('passes a path below any one of several roots', () => {
    expect(underAllowedRoots(path.join(outside, 'b.cube'), [root, outside])).toBe(true);
  });

  it('accepts a root that does not exist yet, and a path below it', () => {
    const later = path.join(base, 'not-yet');
    expect(underAllowedRoots(path.join(later, 'a.cube'), [later])).toBe(true);
    expect(underAllowedRoots(path.join(outside, 'a.cube'), [later])).toBe(false);
  });

  it('refuses a path through a symlink that leads out of the root, and passes one that stays inside', async (ctx) => {
    await linkDir(outside, path.join(root, 'escape'), ctx);
    await linkDir(path.join(root, 'luts'), path.join(root, 'alias'), ctx);
    expect(underAllowedRoots(path.join(root, 'escape', 'b.cube'), [root])).toBe(false);
    expect(underAllowedRoots(path.join(root, 'escape', 'not-there.cube'), [root])).toBe(false);
    expect(underAllowedRoots(path.join(root, 'alias', 'a.cube'), [root])).toBe(true);
  });

  it('refuses a path it cannot resolve for a reason other than a missing file (a symlink loop, no permission), instead of trusting its spelling', () => {
    const inside = path.join(root, 'luts', 'a.cube');
    expect(underAllowedRoots(inside, [root])).toBe(true);
    for (const code of ['ELOOP', 'EACCES']) {
      failResolving('luts', code);
      expect(underAllowedRoots(inside, [root]), code).toBe(false);
      expect(underAllowedRoots(path.join(root, 'luts', 'later', 'new.cube'), [root]), code).toBe(false);
      // The other paths still resolve.
      expect(underAllowedRoots(path.join(root, 'other.cube'), [root])).toBe(true);
    }
  });

  it('does not count a root it cannot resolve, and still passes a path below another root', () => {
    failResolving('outside', 'EACCES');
    expect(underAllowedRoots(path.join(root, 'luts', 'a.cube'), [outside, root])).toBe(true);
    expect(underAllowedRoots(path.join(root, 'luts', 'a.cube'), [outside])).toBe(false);
  });

  it('judges a root that is itself a symlink by where it leads', async (ctx) => {
    const link = path.join(base, 'root-link');
    await linkDir(root, link, ctx);
    expect(underAllowedRoots(path.join(root, 'luts', 'a.cube'), [link])).toBe(true);
    expect(underAllowedRoots(path.join(link, 'luts', 'a.cube'), [root])).toBe(true);
    expect(underAllowedRoots(path.join(outside, 'b.cube'), [link])).toBe(false);
  });
});

describe('listDirs', () => {
  it('lists a folder below a root and refuses one outside it', async () => {
    expect((await listDirs(root, [root])).dirs.map((d) => d.name)).toEqual(['luts']);
    await expect(listDirs(outside, [root])).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('refuses a folder reached through a symlink that leads out of the root', async (ctx) => {
    await linkDir(outside, path.join(root, 'escape'), ctx);
    await expect(listDirs(path.join(root, 'escape'), [root])).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('any folder allowed (D113)', () => {
  const ANY = { AIM_ALLOWED_ROOTS: '*' };

  it('underAllowedRoots passes every absolute path that resolves when told any folder is allowed, and still not a relative one', () => {
    expect(underAllowedRoots(path.join(outside, 'b.cube'), [root], undefined, true)).toBe(true);
    expect(underAllowedRoots(path.join(base, 'not', 'there', 'yet.cube'), [], undefined, true)).toBe(true);
    expect(underAllowedRoots(path.join('relative', 'x.cube'), [], undefined, true)).toBe(false);
    // Without the flag the roots decide, as before.
    expect(underAllowedRoots(path.join(outside, 'b.cube'), [root])).toBe(false);
  });

  it('underAllowedRoots with any folder allowed still refuses a path it cannot resolve', () => {
    failResolving('unreadable', 'EACCES');
    expect(underAllowedRoots(path.join(outside, 'unreadable', 'x'), [], undefined, true)).toBe(false);
  });

  it('underAllowedFolders: any absolute path for "*" and for an unset value in desktop mode; the list otherwise', () => {
    const file = path.join(outside, 'b.cube');
    expect(underAllowedFolders(file, ANY)).toBe(true);
    expect(underAllowedFolders(file, { AIM_ALLOWED_ROOTS: ' * ' })).toBe(true);
    expect(underAllowedFolders(file, { AIM_DESKTOP: '1' })).toBe(true);
    expect(underAllowedFolders(file, { AIM_DESKTOP: '1', AIM_ALLOWED_ROOTS: '' })).toBe(true);
    expect(underAllowedFolders(file, { AIM_ALLOWED_ROOTS: root })).toBe(false);
    expect(underAllowedFolders(path.join(root, 'luts', 'a.cube'), { AIM_ALLOWED_ROOTS: root })).toBe(true);
    expect(underAllowedFolders(file, { AIM_DESKTOP: '1', AIM_ALLOWED_ROOTS: root })).toBe(false);
  });

  it('underAllowedFolders: "*" beside other entries is not any folder; the listed entries decide', () => {
    const list = `*${path.delimiter}${root}`;
    expect(underAllowedFolders(path.join(outside, 'b.cube'), { AIM_ALLOWED_ROOTS: list })).toBe(false);
    expect(underAllowedFolders(path.join(root, 'luts', 'a.cube'), { AIM_ALLOWED_ROOTS: list })).toBe(true);
  });

  it('underAllowedFolders: a relative path is refused when any folder is allowed, not read against the worker\'s own folder', () => {
    expect(underAllowedFolders(path.join('luts', 'a.cube'), ANY)).toBe(false);
    expect(underAllowedFolders('', ANY)).toBe(false);
  });

  it('underAllowedFolders: not any folder and nothing set is the import root alone, as before', () => {
    expect(underAllowedFolders(path.join(outside, 'b.cube'), {})).toBe(false);
  });

  it('pickerRoots: "/" on POSIX, the drives that exist on Windows, the allowed roots otherwise', () => {
    expect(pickerRoots(ANY, 'linux')).toEqual(['/']);
    expect(pickerRoots({ AIM_DESKTOP: '1' }, 'linux')).toEqual(['/']);
    const drives = new Set(['C:\\', 'E:\\']);
    expect(pickerRoots(ANY, 'win32', (r) => drives.has(r))).toEqual(['C:\\', 'E:\\']);
    expect(pickerRoots({ AIM_DESKTOP: '1' }, 'win32', (r) => r === 'D:\\')).toEqual(['D:\\']);
    // A drive that was plugged in after the first call is listed by the next one.
    drives.add('F:\\');
    expect(pickerRoots(ANY, 'win32', (r) => drives.has(r))).toEqual(['C:\\', 'E:\\', 'F:\\']);
    expect(pickerRoots({ AIM_ALLOWED_ROOTS: '/a:/b' }, 'linux')).toEqual(['/a', '/b']);
    expect(pickerRoots({ AIM_ALLOWED_ROOTS: 'D:\\x;*' }, 'win32', () => true)).toEqual(['D:\\x']);
    expect(pickerRoots({}, 'linux')).toEqual(['/import']);
  });

  it('existingDrives reads the real machine in the shape the picker needs', () => {
    for (const drive of existingDrives()) expect(drive).toMatch(/^[A-Z]:\\$/);
    expect(existingDrives(() => false)).toEqual([]);
    expect(existingDrives(() => true)).toHaveLength(26);
  });

  it('listDirs lists any folder, the roots for an empty path, and refuses a relative one', async () => {
    expect((await listDirs(outside, ['/'], undefined, ANY)).dirs).toEqual([]);
    expect((await listDirs(root, ['/'], undefined, ANY)).dirs.map((d) => d.name)).toEqual(['luts']);
    expect((await listDirs('', ['/'], undefined, ANY)).dirs).toEqual([{ name: '/', path: '/' }]);
    await expect(listDirs('luts', ['/'], undefined, ANY)).rejects.toThrow('Path must be absolute');
    // The same folder without any-folder is outside the allowed roots.
    await expect(listDirs(outside, [root], undefined, {})).rejects.toThrow('Path is outside the allowed roots');
  });

  it('listDirs says "Cannot access" for a folder that refuses us, not "outside"', async () => {
    failResolving('locked', 'EACCES');
    await expect(listDirs(path.join(outside, 'locked'), ['/'], undefined, ANY)).rejects.toThrow('Cannot access');
  });
});
