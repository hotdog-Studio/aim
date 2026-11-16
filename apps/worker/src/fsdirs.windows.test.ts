import { realpathSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenError, listDirs, underAllowedRoots, underConfigDir } from './fsdirs.ts';

// Passes through to the real realpath; the refused-folder test makes it fail for one path.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, realpathSync: Object.assign(vi.fn(actual.realpathSync), { native: vi.fn(actual.realpathSync.native) }) };
});

const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');

// Roots on a drive no machine here has, so nothing resolves and the answer is the spelling alone: the same on a Windows host and a Linux one.
const win = 'win32';

describe('roots on Windows are compared case-insensitively, with / the same as \\ (Task 184)', () => {
  // A share is not looked up: on a Windows host that would ask the network. Drive Q: is refused by the mock itself, so a PC that has a Q: (a mapped
  // share) answers as one that has not.
  beforeEach(() => {
    vi.mocked(realpathSync.native).mockImplementation(((p: string) => {
      if (p.startsWith('\\\\') || /^q:/i.test(p)) throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
      return actualFs.realpathSync.native(p);
    }) as typeof realpathSync.native);
  });

  afterEach(() => {
    vi.mocked(realpathSync.native).mockReset();
  });

  it('underAllowedRoots: q:/Photos/ is the root Q:\\Photos', () => {
    expect(underAllowedRoots('Q:\\Photos', ['q:/Photos/'], win)).toBe(true);
    expect(underAllowedRoots('q:/photos/2026/raw.cr3', ['Q:\\Photos'], win)).toBe(true);
    expect(underAllowedRoots('Q:\\PHOTOS\\later', ['e:\\other', 'q:/Photos/'], win)).toBe(true);
    expect(underAllowedRoots('\\\\NAS\\Share\\x', ['//nas/share/'], win)).toBe(true);
  });

  it('underAllowedRoots: still refuses a sibling, another drive and a climb out', () => {
    expect(underAllowedRoots('q:\\Photos2', ['q:/Photos/'], win)).toBe(false);
    expect(underAllowedRoots('e:\\Photos', ['q:/Photos/'], win)).toBe(false);
    expect(underAllowedRoots('q:\\Photos\\..\\Other', ['q:/Photos/'], win)).toBe(false);
  });

  it('underAllowedRoots on Linux and macOS stays exact', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      expect(underAllowedRoots('/nowhere-q/Photos/x', ['/nowhere-q/Photos'], platform)).toBe(true);
      expect(underAllowedRoots('/nowhere-q/photos/x', ['/nowhere-q/Photos'], platform)).toBe(false);
    }
  });

  it('underConfigDir: a config folder typed another way is the same folder', () => {
    const env = { AIM_CONFIG_DIR: 'q:/ProgramData/AIM/' };
    expect(underConfigDir('Q:\\programdata\\aim', env, win)).toBe(true);
    expect(underConfigDir('Q:\\ProgramData\\AIM\\scripts\\x.mjs', env, win)).toBe(true);
    expect(underConfigDir('Q:\\ProgramData\\AIM2', env, win)).toBe(false);
    expect(underConfigDir('/nowhere-q/Config/aim.db', { AIM_CONFIG_DIR: '/nowhere-q/Config' }, 'linux')).toBe(true);
    expect(underConfigDir('/nowhere-q/config/aim.db', { AIM_CONFIG_DIR: '/nowhere-q/Config' }, 'linux')).toBe(false);
  });

  it('listDirs: a path outside every root is refused, one under a root by another spelling is let through to the read', async () => {
    await expect(listDirs('q:/Elsewhere', ['Q:\\Photos'], win)).rejects.toThrow('Path is outside the allowed roots');
    await expect(listDirs('Q:\\photos\\x', ['q:/Photos/'], win)).rejects.toThrow('No such folder');
  });

  it('listDirs names the platform, and lists the roots as configured for ""', async () => {
    const listing = await listDirs('', ['Q:\\Photos', '//nas/share'], win);
    expect(listing).toMatchObject({ platform: win, path: '', roots: ['Q:\\Photos', '//nas/share'] });
    expect(listing.dirs.map((d) => d.path)).toEqual(['Q:\\Photos', '//nas/share']);
    expect((await listDirs('', ['/import'], 'linux')).platform).toBe('linux');
  });

  it('listDirs: a folder that refuses us says "Cannot access" when the path as written is under a root typed another way', async () => {
    vi.mocked(realpathSync.native).mockImplementation(((p: string) => {
      if (p.toLowerCase().includes('locked')) throw Object.assign(new Error('EACCES: denied'), { code: 'EACCES' });
      return actualFs.realpathSync.native(p);
    }) as typeof realpathSync.native);
    await expect(listDirs('Q:\\PHOTOS\\locked\\inner', ['q:/photos/'], win)).rejects.toEqual(new ForbiddenError('Cannot access Q:\\PHOTOS\\locked\\inner'));
    await expect(listDirs('Q:\\Elsewhere\\locked', ['q:/photos/'], win)).rejects.toThrow('Path is outside the allowed roots');
  });
});
