import { defaultSettings } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { drivePathsIn, ownRootsOf } from './volume-own-roots.ts';

/** The folders AIM keeps (Task 193): what the `volumes` source reads to keep their drives out of the card list. Pure string work, both machines. */

const paths = (settings: AppSettings, env: NodeJS.ProcessEnv = { AIM_ALLOWED_ROOTS: 'D:\\Import' }): string[] =>
  ownRootsOf({ configDir: 'C:\\ProgramData\\AIM', env, platform: 'win32', settings: () => settings }).map((r) => r.path);

describe('drivePathsIn', () => {
  it('finds every drive-letter path anywhere in a config, whatever the spelling', () => {
    const config = { root: 'E:\\Photos', videos_root: 'f:/Videos/', nested: { list: ['G:\\a', 'not a path', 5, null] }, deep: [{ x: 'H:\\' }] };
    expect(drivePathsIn(config).toSorted()).toEqual(['E:\\Photos', 'G:\\a', 'H:\\', 'f:/Videos/']);
  });

  it('leaves out a share, a relative path, a URL, a remote name and a bare drive', () => {
    for (const other of ['\\\\nas\\share\\x', 'photos\\a', 's3:bucket/key', 'https://example.org/E:\\x', 'e:photos', 'E:', 'remote:E:\\x', '/media/x']) {
      expect(drivePathsIn(other), other).toEqual([]);
    }
  });

  it('is empty for values that hold no text', () => {
    expect(drivePathsIn(undefined)).toEqual([]);
    expect(drivePathsIn(null)).toEqual([]);
    expect(drivePathsIn(12)).toEqual([]);
    expect(drivePathsIn({})).toEqual([]);
  });
});

describe('ownRootsOf', () => {
  it('names the config folder and the allowed roots', () => {
    expect(paths(defaultSettings())).toEqual(['C:\\ProgramData\\AIM', 'D:\\Import']);
  });

  it('names every allowed root of a list, and the default import root when AIM_ALLOWED_ROOTS is unset', () => {
    expect(paths(defaultSettings(), { AIM_ALLOWED_ROOTS: 'D:\\A;e:/B' })).toEqual(['C:\\ProgramData\\AIM', 'D:\\A', 'e:/B']);
    expect(paths(defaultSettings(), { SystemDrive: 'C:' })).toEqual(['C:\\ProgramData\\AIM', 'C:\\AIM\\import']);
  });

  it('names the environment\'s drop folder', () => {
    expect(paths(defaultSettings(), { AIM_ALLOWED_ROOTS: 'D:\\I', AIM_DROP_DIR: 'F:\\Drop' })).toContain('F:\\Drop');
  });

  it('names the drive paths of the enabled exporters and sources only', () => {
    const settings = defaultSettings();
    settings.exporters = [
      { id: 'a', type: 'folder', name: 'Archive', enabled: true, order: 0, config: { root: 'E:\\Archive', videos_root: 'F:/Videos' } },
      { id: 'b', type: 'folder', name: 'Off', enabled: false, order: 1, config: { root: 'G:\\Off' } },
      { id: 'c', type: 'restic', name: 'Backup', enabled: true, order: 2, config: { repository: 'H:\\repo' } },
      { id: 'd', type: 'immich', name: 'Immich', enabled: true, order: 3, config: { url: 'https://immich.example' } },
    ];
    settings.sources = [
      { id: 's1', type: 'drop', name: 'Inbox', enabled: true, config: { dir: 'I:\\Inbox' } },
      { id: 's2', type: 'drop', name: 'Old', enabled: false, config: { dir: 'J:\\Old' } },
    ];
    const found = ownRootsOf({ configDir: 'C:\\x', env: { AIM_ALLOWED_ROOTS: 'D:\\I' }, platform: 'win32', settings: () => settings });
    expect(found.map((r) => r.path)).toEqual(['C:\\x', 'D:\\I', 'E:\\Archive', 'F:/Videos', 'H:\\repo', 'I:\\Inbox']);
    expect(found.find((r) => r.path === 'E:\\Archive')?.why).toBe('the destination of "Archive"');
    expect(found.find((r) => r.path === 'I:\\Inbox')?.why).toBe('the folder of "Inbox"');
  });

  it('reads the settings again on every call', () => {
    const settings = defaultSettings();
    const read = (): string[] => ownRootsOf({ configDir: 'C:\\x', env: { AIM_ALLOWED_ROOTS: 'D:\\I' }, platform: 'win32', settings: () => settings }).map((r) => r.path);
    expect(read()).toEqual(['C:\\x', 'D:\\I']);
    settings.exporters = [{ id: 'a', type: 'folder', name: 'Archive', enabled: true, order: 0, config: { root: 'E:\\Archive' } }];
    expect(read()).toEqual(['C:\\x', 'D:\\I', 'E:\\Archive']);
  });
});
