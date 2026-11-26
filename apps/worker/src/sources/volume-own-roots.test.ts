import { defaultSettings } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import type { VolumeInfo } from './volume-lister.ts';
import { drivePathsIn, ownRootsOf } from './volume-own-roots.ts';
import { VolumesSource } from './volumes.ts';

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

describe('ownRootsOf with any folder allowed (D113, review focus 5)', () => {
  const USER = { USERPROFILE: 'C:\\Users\\José Müller', LOCALAPPDATA: 'C:\\Users\\José Müller\\AppData\\Local' };
  const IMPORT = 'C:\\Users\\José Müller\\Pictures\\AIM';
  const CONFIG = 'C:\\Users\\José Müller\\AppData\\Local\\AIM\\config';

  const own = (env: NodeJS.ProcessEnv, settings: AppSettings = defaultSettings()) =>
    ownRootsOf({ configDir: CONFIG, env, platform: 'win32', settings: () => settings });

  const volume = (mount: string, serial: string): VolumeInfo => ({ mount, serial, label: mount, fstype: 'exFAT', size: 64_000_000_000, removable: true, bus: 'usb', hasMedia: true });

  /** The mounts the `volumes` source offers on a PC with these removable drives, given the settings and the environment. */
  async function offered(env: NodeJS.ProcessEnv, settings: AppSettings, mounts = ['E:\\', 'F:\\', 'G:\\']): Promise<string[]> {
    const volumes = mounts.map((mount, i) => volume(mount, `1A2B3C4${i}`));
    const source = new VolumesSource({
      lister: { list: () => Promise.resolve(volumes) },
      instance: 'volumes',
      ownRoots: () => own(env, settings),
      systemDrive: 'C:',
      log: () => undefined,
      platform: 'win32',
    });
    return (await source.poll()).map((d) => d.devPath!);
  }

  it('names the config folder and the import folder, never every drive', () => {
    for (const env of [{ ...USER, AIM_DESKTOP: '1' }, { ...USER, AIM_DESKTOP: '1', AIM_ALLOWED_ROOTS: ' * ' }]) {
      expect(own(env).map((r) => r.path)).toEqual([CONFIG, IMPORT]);
    }
    // Not desktop mode: "*" is any folder too, and the import folder is the machine-wide default.
    expect(own({ ...USER, AIM_ALLOWED_ROOTS: '*' }).map((r) => r.path)).toEqual([CONFIG, 'C:\\AIM\\import']);
    expect(own({ ...USER, AIM_DESKTOP: '1' })[1]?.why).toBe("AIM's import folder");
  });

  it('names AIM_IMPORT_ROOT when it is set', () => {
    expect(own({ ...USER, AIM_DESKTOP: '1', AIM_IMPORT_ROOT: 'F:\\Pics' }).map((r) => r.path)).toEqual([CONFIG, 'F:\\Pics']);
    expect(own({ AIM_ALLOWED_ROOTS: '*', AIM_IMPORT_ROOT: 'F:\\Pics' }).map((r) => r.path)).toEqual([CONFIG, 'F:\\Pics']);
  });

  it('keeps naming the destinations, the drop folders and the environment\'s drop folder of the settings', () => {
    const settings = defaultSettings();
    settings.exporters = [{ id: 'a', type: 'folder', name: 'Archive', enabled: true, order: 0, config: { root: 'F:\\Archive', videos_root: 'G:/Videos' } }];
    settings.sources = [{ id: 's', type: 'drop', name: 'Inbox', enabled: true, config: { dir: 'H:\\Inbox' } }];
    const found = own({ ...USER, AIM_DESKTOP: '1', AIM_ALLOWED_ROOTS: '*', AIM_DROP_DIR: 'I:\\Drop' }, settings);
    expect(found.map((r) => r.path)).toEqual([CONFIG, IMPORT, 'I:\\Drop', 'F:\\Archive', 'G:/Videos', 'H:\\Inbox']);
  });

  it("guards against 'any folder allowed means every drive is AIM's own': the card is offered, the drive that holds a destination or a drop folder is not (passes on the base too)", async () => {
    const settings = defaultSettings();
    settings.exporters = [{ id: 'a', type: 'folder', name: 'Archive', enabled: true, order: 0, config: { root: 'F:\\Archive' } }];
    settings.sources = [{ id: 's', type: 'drop', name: 'Inbox', enabled: true, config: { dir: 'G:\\Inbox' } }];
    const env = { ...USER, AIM_DESKTOP: '1', AIM_ALLOWED_ROOTS: '*' };
    // E: is a card in a reader; F: holds the Archive destination; G: holds the drop folder.
    expect(await offered(env, settings)).toEqual(['E:\\']);
    // Nothing configured on any drive: all three removable drives are cards.
    expect(await offered(env, defaultSettings())).toEqual(['E:\\', 'F:\\', 'G:\\']);
    // The same drives with the destination disabled: F: is a card again.
    const off = structuredClone(settings);
    off.exporters[0]!.enabled = false;
    expect(await offered(env, off)).toEqual(['E:\\', 'F:\\']);
  });

  it("the drive that holds AIM_IMPORT_ROOT or the environment's drop folder is not a card (the case that fails on the base, where * named no folder)", async () => {
    const settings = defaultSettings();
    expect(await offered({ ...USER, AIM_DESKTOP: '1', AIM_IMPORT_ROOT: 'F:\\Pics' }, settings)).toEqual(['E:\\', 'G:\\']);
    expect(await offered({ ...USER, AIM_ALLOWED_ROOTS: '*', AIM_DROP_DIR: 'G:\\Drop' }, settings)).toEqual(['E:\\', 'F:\\']);
  });

  it('the config folder on a removable drive keeps that drive out of the card list', async () => {
    const source = new VolumesSource({
      lister: { list: () => Promise.resolve([volume('E:\\', '1A2B3C40'), volume('F:\\', '1A2B3C41')]) },
      instance: 'volumes',
      ownRoots: () => ownRootsOf({ configDir: 'E:\\AIM\\config', env: { AIM_ALLOWED_ROOTS: '*', USERPROFILE: USER.USERPROFILE }, platform: 'win32', settings: () => defaultSettings() }),
      systemDrive: 'C:',
      log: () => undefined,
      platform: 'win32',
    });
    expect((await source.poll()).map((d) => d.devPath)).toEqual(['F:\\']);
  });

  it('"*" beside an entry is the entry alone: its drive is not a card and the others are', async () => {
    const env = { ...USER, AIM_ALLOWED_ROOTS: '*;F:\\Photos' };
    expect(own(env).map((r) => r.path)).toEqual([CONFIG, 'F:\\Photos']);
    expect(await offered(env, defaultSettings())).toEqual(['E:\\', 'G:\\']);
  });

  it('is today\'s answer when any folder is not allowed: the allowed roots are named, whatever AIM_DESKTOP says about the folders', () => {
    expect(own({ ...USER, AIM_ALLOWED_ROOTS: 'D:\\A;e:/B' }).map((r) => r.path)).toEqual([CONFIG, 'D:\\A', 'e:/B']);
    expect(own({ ...USER, AIM_DESKTOP: '1', AIM_ALLOWED_ROOTS: 'D:\\A' }).map((r) => r.path)).toEqual([CONFIG, 'D:\\A']);
    expect(own({ SystemDrive: 'C:' }).map((r) => r.path)).toEqual([CONFIG, 'C:\\AIM\\import']);
  });
});

describe('the folders AIM keeps on Linux (a destination on a removable drive keeps that drive out of the card list)', () => {
  const HOME = { HOME: '/home/alice', AIM_DESKTOP: '1' };
  const CONFIG = '/home/alice/.local/share/aim/config';

  const own = (env: NodeJS.ProcessEnv, settings: AppSettings = defaultSettings()) => ownRootsOf({ configDir: CONFIG, env, platform: 'linux', settings: () => settings });
  const volume = (devPath: string, mount: string): VolumeInfo => ({ id: devPath, devPath, mount, label: 'CARD', fstype: 'exfat', size: 64_000_000_000, removable: true, bus: 'usb', hasMedia: true });

  /** The device nodes the `volumes` source offers for two removable drives, given the settings and the environment. */
  async function offered(env: NodeJS.ProcessEnv, settings: AppSettings): Promise<string[]> {
    const source = new VolumesSource({
      lister: { list: async () => [volume('/dev/sdb1', '/media/alice/CARD'), volume('/dev/sdc1', '/media/alice/BACKUP')] },
      instance: 'volumes',
      ownRoots: () => own(env, settings),
      log: () => undefined,
      platform: 'linux',
    });
    return (await source.poll()).map((d) => d.devPath!);
  }

  it('finds the absolute POSIX paths of a config on Linux, and no relative path, URL, remote name or drive path', () => {
    const config = { root: '/media/alice/BACKUP/photos', nested: { list: ['/mnt/nas/x', 'photos/a', 'https://example.org/x', 's3:bucket/key', 'remote:/x', 'E:\\Photos', 5, null] } };
    expect(drivePathsIn(config, 'linux').toSorted()).toEqual(['/media/alice/BACKUP/photos', '/mnt/nas/x']);
  });

  it('on Windows (the default) a POSIX path is still left out, and on Linux a drive path is', () => {
    expect(drivePathsIn('/media/x', 'win32')).toEqual([]);
    expect(drivePathsIn('/media/x')).toEqual([]);
    expect(drivePathsIn('E:\\Photos', 'linux')).toEqual([]);
  });

  it('names the POSIX destination of an enabled exporter and the folder of an enabled source, and no disabled one', () => {
    const settings = defaultSettings();
    settings.exporters = [
      { id: 'a', type: 'folder', name: 'Archive', enabled: true, order: 0, config: { root: '/media/alice/BACKUP/photos' } },
      { id: 'b', type: 'folder', name: 'Off', enabled: false, order: 1, config: { root: '/mnt/off' } },
    ];
    settings.sources = [{ id: 's', type: 'drop', name: 'Inbox', enabled: true, config: { dir: '/media/alice/BACKUP/inbox' } }];
    const found = own({ ...HOME, AIM_ALLOWED_ROOTS: '/srv/import' }, settings);
    expect(found.map((r) => [r.path, r.why])).toEqual([
      [CONFIG, "AIM's config folder"],
      ['/srv/import', 'an allowed folder'],
      ['/media/alice/BACKUP/photos', 'the destination of "Archive"'],
      ['/media/alice/BACKUP/inbox', 'the folder of "Inbox"'],
    ]);
  });

  it('with any folder allowed the drive that holds a destination is not a card and the other is', async () => {
    const settings = defaultSettings();
    settings.exporters = [{ id: 'a', type: 'folder', name: 'Archive', enabled: true, order: 0, config: { root: '/media/alice/BACKUP/photos' } }];
    expect(await offered(HOME, settings)).toEqual(['/dev/sdb1']);
    expect(await offered({ ...HOME, AIM_ALLOWED_ROOTS: '*' }, settings)).toEqual(['/dev/sdb1']);
    // Nothing configured on either: both are cards, any folder being allowed.
    expect(await offered(HOME, defaultSettings())).toEqual(['/dev/sdb1', '/dev/sdc1']);
  });

  it('the drive that holds the config folder, the import folder or the drop folder is not a card', async () => {
    const settings = defaultSettings();
    expect(await offered({ ...HOME, AIM_IMPORT_ROOT: '/media/alice/BACKUP/Pics' }, settings)).toEqual(['/dev/sdb1']);
    expect(await offered({ ...HOME, AIM_DROP_DIR: '/media/alice/CARD/Drop' }, settings)).toEqual(['/dev/sdc1']);
  });
});
