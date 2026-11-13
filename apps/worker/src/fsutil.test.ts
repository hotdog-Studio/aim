import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { onMountedFilesystem } from './fsutil.ts';

/** A mountpoint probe that knows only `mounts` (and every filesystem root), recording what it was asked. */
function fakeProbe(mounts: string[]) {
  const known = new Set(mounts.map((m) => path.resolve(m)));
  const asked: string[] = [];
  const probe = async (dir: string): Promise<boolean> => {
    asked.push(dir);
    return known.has(dir) || dir === path.parse(dir).root;
  };
  return { probe, asked };
}

describe('onMountedFilesystem (R114)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'aim-fsutil-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('is false for a temp dir: the first mountpoint at or above it is the filesystem root', async () => {
    await expect(onMountedFilesystem(dir, undefined, 'linux')).resolves.toBe(false);
  });

  it('is false for the filesystem root itself, and for a path that cannot be read', async () => {
    await expect(onMountedFilesystem(path.parse(dir).root, undefined, 'linux')).resolves.toBe(false);
    await expect(onMountedFilesystem(path.join(dir, 'missing'), undefined, 'linux')).resolves.toBe(false);
  });

  it('is true for a subfolder of a mounted share, walking up to the nearest mountpoint', async () => {
    const { probe, asked } = fakeProbe(['/import']);
    await expect(onMountedFilesystem('/import/photos/2026', probe, 'linux')).resolves.toBe(true);
    expect(asked).toEqual([path.resolve('/import/photos/2026'), path.resolve('/import/photos'), path.resolve('/import')]);
    await expect(onMountedFilesystem('/import', probe, 'linux')).resolves.toBe(true);
  });

  it('is false when the walk reaches the filesystem root first, or the probe fails', async () => {
    await expect(onMountedFilesystem('/data/photos', fakeProbe(['/import']).probe, 'linux')).resolves.toBe(false);
    const failing = async (): Promise<boolean> => {
      throw new Error('EACCES: permission denied');
    };
    await expect(onMountedFilesystem('/import/photos', failing, 'linux')).resolves.toBe(false);
  });
});
