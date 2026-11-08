import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ForbiddenError, listDirs, underAllowedRoots } from './fsdirs.ts';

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
