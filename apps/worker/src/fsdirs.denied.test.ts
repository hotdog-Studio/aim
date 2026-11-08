import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenError, listDirs } from './fsdirs.ts';

// Both pass through to the real call; a test makes one fail with EACCES for one path (a folder without the x or r bit, which Windows cannot make).
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, realpathSync: Object.assign(vi.fn(actual.realpathSync), { native: vi.fn(actual.realpathSync.native) }) };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readdir: vi.fn(actual.readdir) };
});

const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
const actualPromises = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

const denied = (code: string): Error => Object.assign(new Error(`${code}: permission denied`), { code });

let base: string;
let root: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'aim-denied-'));
  root = path.join(base, 'import');
  await mkdir(path.join(root, 'locked', 'inner'), { recursive: true });
  await mkdir(path.join(base, 'elsewhere', 'locked'), { recursive: true });
});

afterEach(async () => {
  vi.mocked(realpathSync.native).mockReset();
  vi.mocked(readdir).mockReset();
  await rm(base, { recursive: true, force: true });
});

describe('listDirs on a folder that refuses us (110)', () => {
  it('says "Cannot access <path>" when a folder on the way to a path under a root cannot be resolved for permission', async () => {
    vi.mocked(realpathSync.native).mockImplementation(((p: string) => {
      if (p.includes('locked')) throw denied('EACCES');
      return actualFs.realpathSync.native(p);
    }) as typeof realpathSync.native);
    const target = path.join(root, 'locked', 'inner');
    await expect(listDirs(target, [root])).rejects.toEqual(new ForbiddenError(`Cannot access ${target}`));
    await expect(listDirs(target, [root])).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('keeps "outside the allowed roots" for a refused path that is not under a root, and for a symlink loop', async () => {
    vi.mocked(realpathSync.native).mockImplementation(((p: string) => {
      if (p.includes('locked')) throw denied(p.includes('elsewhere') ? 'EACCES' : 'ELOOP');
      return actualFs.realpathSync.native(p);
    }) as typeof realpathSync.native);
    await expect(listDirs(path.join(base, 'elsewhere', 'locked'), [root])).rejects.toThrow('Path is outside the allowed roots');
    await expect(listDirs(path.join(root, 'locked'), [root])).rejects.toThrow('Path is outside the allowed roots');
  });

  it('maps EACCES and EPERM from the folder read to "Cannot access <path>", and still lets another error through', async () => {
    const target = path.join(root, 'locked');
    for (const code of ['EACCES', 'EPERM']) {
      vi.mocked(readdir).mockRejectedValueOnce(denied(code));
      await expect(listDirs(target, [root]), code).rejects.toEqual(new ForbiddenError(`Cannot access ${path.resolve(target)}`));
    }
    vi.mocked(readdir).mockRejectedValueOnce(denied('EIO'));
    await expect(listDirs(target, [root])).rejects.toMatchObject({ code: 'EIO' });
    vi.mocked(readdir).mockImplementation(actualPromises.readdir as typeof readdir);
    expect((await listDirs(target, [root])).dirs.map((d) => d.name)).toEqual(['inner']);
  });
});
