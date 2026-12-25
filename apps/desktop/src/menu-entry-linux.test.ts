import { describe, expect, it, vi } from 'vitest';
import { desktopEntryText } from './desktop-file.ts';
import type { EntrySyncFs, MenuEntryFs } from './desktop-file.ts';
import { ICON_SIZES, createMenuEntry, iconFile, menuEntryFile } from './menu-entry-linux.ts';
import type { MenuEntryDeps } from './menu-entry-linux.ts';

// The AppImage is under a home folder and a folder with a space and a letter outside ASCII: every path below has both.
const HOME = '/home/José Müller';
const APP_IMAGE = '/home/José Müller/AIM apps/AIM-1.20.1-linux-x86_64.AppImage';
const OLD_APP_IMAGE = '/home/José Müller/Downloads/AIM-1.20.0-linux-x86_64.AppImage';
const APPLICATIONS = '/home/José Müller/.local/share/applications';
const ENTRY = `${APPLICATIONS}/io.github.hotdog-studio.aim.desktop`;
const ICONS_DIR = '/tmp/.mount_AIMa1b2c3/resources/icons/linux';
const UPDATE_DATABASE = '/usr/bin/update-desktop-database';

const SIZES = [16, 32, 48, 64, 128, 256, 512];
const icon = (size: number): string => `/home/José Müller/.local/share/icons/hicolor/${size}x${size}/apps/io.github.hotdog-studio.aim.png`;
const ICON_FILES = SIZES.map(icon);

/** The entry text the menu has for `appImage`, written out line by line. */
const entryFor = (appImage: string): string =>
  [
    '[Desktop Entry]',
    'Type=Application',
    'Name=AIM',
    'Comment=Imports photos and videos from cards and cameras',
    `Exec="${appImage}"`,
    `TryExec=${appImage}`,
    'Icon=io.github.hotdog-studio.aim',
    'Terminal=false',
    'Categories=Graphics;Photography;',
    'StartupWMClass=io.github.hotdog-studio.aim',
    '',
  ].join('\n');

type Call = 'read' | 'write' | 'remove' | 'makeFolder' | 'list' | 'copy' | 'syncWrite';
const parentOf = (file: string): string => file.slice(0, file.lastIndexOf('/'));

/** A file system in memory that remembers every call in order; a call can be made to fail for one path (or for every path with `*`). */
function memoryFs(files: Record<string, string> = {}) {
  const held = new Map(Object.entries(files));
  const calls: string[] = [];
  const fails = new Map<string, Error>();
  const failFor = (call: Call, path: string): Error | undefined => fails.get(`${call}:${path}`) ?? fails.get(`${call}:*`);
  const fs = {
    read: vi.fn((file: string) => {
      calls.push(`read ${file}`);
      const failure = failFor('read', file);
      return failure === undefined ? Promise.resolve(held.get(file)) : Promise.reject(failure);
    }),
    write: vi.fn((file: string, text: string) => {
      calls.push(`write ${file}`);
      const failure = failFor('write', file);
      if (failure !== undefined) return Promise.reject(failure);
      held.set(file, text);
      return Promise.resolve();
    }),
    remove: vi.fn((file: string) => {
      calls.push(`remove ${file}`);
      const failure = failFor('remove', file);
      if (failure !== undefined) return Promise.reject(failure);
      held.delete(file);
      return Promise.resolve();
    }),
    makeFolder: vi.fn((folder: string) => {
      calls.push(`makeFolder ${folder}`);
      const failure = failFor('makeFolder', folder);
      return failure === undefined ? Promise.resolve() : Promise.reject(failure);
    }),
    list: vi.fn((folder: string) => {
      calls.push(`list ${folder}`);
      const failure = failFor('list', folder);
      if (failure !== undefined) return Promise.reject(failure);
      return Promise.resolve([...held.keys()].filter((file) => parentOf(file) === folder).map((file) => file.slice(folder.length + 1)));
    }),
    copy: vi.fn((from: string, to: string) => {
      calls.push(`copy ${from} ${to}`);
      const failure = failFor('copy', to);
      if (failure !== undefined) return Promise.reject(failure);
      held.set(to, `bytes of ${from}`);
      return Promise.resolve();
    }),
  } satisfies MenuEntryFs;
  /** The synchronous calls a re-point makes, on the same files. */
  const syncFs = {
    read: vi.fn((file: string) => {
      calls.push(`syncRead ${file}`);
      return held.get(file);
    }),
    write: vi.fn((file: string, text: string) => {
      calls.push(`syncWrite ${file}`);
      const failure = failFor('syncWrite', file);
      if (failure !== undefined) throw failure;
      held.set(file, text);
    }),
  } satisfies EntrySyncFs;
  return { fs, syncFs, held, calls, fails };
}

interface Options {
  files?: Record<string, string>;
  /** AIM does not run from an AppImage. */
  noAppImage?: boolean;
  /** The AppImage, when it is not the one every case uses. */
  appImage?: string;
  env?: NodeJS.ProcessEnv;
  /** The program is not on PATH. */
  noUpdateDatabase?: boolean;
}

function menuOf(options: Options = {}) {
  const memory = memoryFs(options.files);
  const find = vi.fn((name: string) => Promise.resolve(name === 'update-desktop-database' && options.noUpdateDatabase !== true ? UPDATE_DATABASE : undefined));
  const run = vi.fn<MenuEntryDeps['run']>(() => Promise.resolve(''));
  const log = vi.fn<(error: unknown) => void>();
  const appImage = options.noAppImage === true ? undefined : (options.appImage ?? APP_IMAGE);
  const control = createMenuEntry({ env: options.env ?? { HOME }, home: HOME, appImage, iconsDir: ICONS_DIR, fs: memory.fs, syncFs: memory.syncFs, run, find, log });
  return { ...memory, control, find, run, log };
}

/** Another program's entry in the applications folder, which names `appImage` the way `Exec` does. */
const foreign = (exec: string, extra: string[] = []): string => ['[Desktop Entry]', 'Type=Application', 'Name=AIM (integrated)', `Exec=${exec}`, ...extra, ''].join('\n');

const WRITTEN = { menuEntry: true, menuEntryWritten: true } as const;
const FIRST = { menuEntry: true, menuEntryWritten: false } as const;

/** What a successful switch on does to the file system, in order. */
const SWITCH_ON_CALLS = [
  `makeFolder ${APPLICATIONS}`,
  ...SIZES.map((size) => `makeFolder ${parentOf(icon(size))}`),
  ...SIZES.map((size) => `copy ${ICONS_DIR}/${size}x${size}.png ${icon(size)}`),
  `write ${ENTRY}`,
];

/** The writes only: whatever was made, changed or removed. */
const changes = (calls: string[]): string[] => calls.filter((call) => /^(write|remove|makeFolder|copy) /.test(call));

describe('where the menu entry and its icons go', () => {
  it('names the seven sizes the shell ships', () => {
    expect([...ICON_SIZES]).toEqual(SIZES);
  });

  it('puts the entry in applications/ of the data home, ~/.local/share when XDG_DATA_HOME is not set', () => {
    expect(menuEntryFile({}, '/home/anna')).toBe('/home/anna/.local/share/applications/io.github.hotdog-studio.aim.desktop');
    expect(menuEntryFile({ XDG_DATA_HOME: '' }, '/home/anna')).toBe('/home/anna/.local/share/applications/io.github.hotdog-studio.aim.desktop');
  });

  it('uses XDG_DATA_HOME when it is an absolute path and ignores a relative one', () => {
    expect(menuEntryFile({ XDG_DATA_HOME: '/data/anna-share' }, '/home/anna')).toBe('/data/anna-share/applications/io.github.hotdog-studio.aim.desktop');
    expect(menuEntryFile({ XDG_DATA_HOME: 'share' }, '/home/anna')).toBe('/home/anna/.local/share/applications/io.github.hotdog-studio.aim.desktop');
  });

  it('puts each icon in icons/hicolor/<n>x<n>/apps/ of the data home', () => {
    expect(ICON_SIZES.map((size) => iconFile({}, HOME, size))).toEqual(ICON_FILES);
    expect(iconFile({ XDG_DATA_HOME: '/data/anna-share' }, '/home/anna', 48)).toBe('/data/anna-share/icons/hicolor/48x48/apps/io.github.hotdog-studio.aim.png');
  });

  it('keeps a home with a space and a letter outside ASCII, and takes HOME before the system\'s answer', () => {
    expect(menuEntryFile({ HOME }, '')).toBe(ENTRY);
    expect(menuEntryFile({ HOME: '/home/other' }, HOME)).toBe('/home/other/.local/share/applications/io.github.hotdog-studio.aim.desktop');
  });

  it('with no home at all throws, naming the home folder', () => {
    expect(() => menuEntryFile({}, '')).toThrow(/home folder/);
    expect(() => iconFile({}, '', 16)).toThrow(/home folder/);
  });
});

describe('whose menu entry this is', () => {
  it('is AIM\'s own when no other program\'s entry names this AppImage', async () => {
    const { control } = menuOf({ files: { [`${APPLICATIONS}/gimp.desktop`]: foreign('gimp %U'), [`${APPLICATIONS}/notes.txt`]: 'x' } });
    await expect(control.kind()).resolves.toBe('own');
  });

  it('is AIM\'s own when the applications folder is not there', async () => {
    const { control } = menuOf();
    await expect(control.kind()).resolves.toBe('own');
  });

  it('is unavailable with no AppImage, and reads nothing', async () => {
    const { control, calls } = menuOf({ noAppImage: true, files: { [`${APPLICATIONS}/other.desktop`]: foreign(`"${APP_IMAGE}"`) } });
    await expect(control.kind()).resolves.toBe('unavailable');
    expect(calls).toEqual([]);
  });

  it('is elsewhere when another entry\'s Exec names this AppImage in quotes, with arguments after it', async () => {
    const { control } = menuOf({ files: { [`${APPLICATIONS}/appimagelauncher-aim.desktop`]: foreign(`"${APP_IMAGE}" %U`) } });
    await expect(control.kind()).resolves.toBe('elsewhere');
  });

  it('is elsewhere when another entry\'s Exec names it with no quotes', async () => {
    const { control } = menuOf({ appImage: '/opt/AIM/AIM.AppImage', files: { [`${APPLICATIONS}/aim-opt.desktop`]: foreign('/opt/AIM/AIM.AppImage --no-sandbox') } });
    await expect(control.kind()).resolves.toBe('elsewhere');
  });

  it('is elsewhere when another entry\'s TryExec names it', async () => {
    const { control } = menuOf({ files: { [`${APPLICATIONS}/aim-try.desktop`]: foreign('env APPIMAGE_X=1 aim', [`TryExec=${APP_IMAGE}`]) } });
    await expect(control.kind()).resolves.toBe('elsewhere');
  });

  it('reads the string escapes of TryExec before comparing: a doubled backslash and \\s for a space', async () => {
    const odd = String.raw`/home/a\b/AIM.AppImage`;
    const escaped = { [`${APPLICATIONS}/a.desktop`]: foreign('aim', [String.raw`TryExec=/home/a\\b/AIM.AppImage`]) };
    await expect(menuOf({ appImage: odd, files: escaped }).control.kind()).resolves.toBe('elsewhere');
    const spaced = { [`${APPLICATIONS}/b.desktop`]: foreign('aim', [String.raw`TryExec=/opt/My\sapps/AIM.AppImage`]) };
    await expect(menuOf({ appImage: '/opt/My apps/AIM.AppImage', files: spaced }).control.kind()).resolves.toBe('elsewhere');
  });

  it('reads an entry this program wrote for a path with every character the Exec key quotes', async () => {
    const odd = '/home/José "M" $x `y` 50%\\z/AIM apps/AIM.AppImage';
    const written = desktopEntryText({ appImage: odd, autostart: false });
    const { control } = menuOf({ appImage: odd, files: { [`${APPLICATIONS}/other-name.desktop`]: written } });
    await expect(control.kind()).resolves.toBe('elsewhere');
  });

  it('does not count a path that only contains this AppImage', async () => {
    const files = {
      [`${APPLICATIONS}/old.desktop`]: foreign(`"${APP_IMAGE}.old"`, [`TryExec=${APP_IMAGE}.old`]),
      [`${APPLICATIONS}/under.desktop`]: foreign(`"/backup${APP_IMAGE}"`),
      [`${APPLICATIONS}/argument.desktop`]: foreign(`aim-launcher "${APP_IMAGE}"`),
    };
    await expect(menuOf({ files }).control.kind()).resolves.toBe('own');
  });

  it('does not count AIM\'s own entry, or a file that is not a .desktop file', async () => {
    const files = {
      [ENTRY]: entryFor(APP_IMAGE),
      [`${ENTRY}.4242.0.tmp`]: entryFor(APP_IMAGE),
      [`${APPLICATIONS}/.hidden-copy`]: entryFor(APP_IMAGE),
      [`${APPLICATIONS}/other.desktop.bak`]: entryFor(APP_IMAGE),
    };
    await expect(menuOf({ files }).control.kind()).resolves.toBe('own');
  });

  it('skips a file that cannot be read or has no entry group', async () => {
    const files = { [`${APPLICATIONS}/locked.desktop`]: foreign(`"${APP_IMAGE}"`), [`${APPLICATIONS}/broken.desktop`]: `Exec="${APP_IMAGE}"\n` };
    const { control, fails } = menuOf({ files });
    fails.set(`read:${APPLICATIONS}/locked.desktop`, new Error('EACCES'));
    await expect(control.kind()).resolves.toBe('own');
  });

  it('keeps a folder it cannot list as its own and says why in the log', async () => {
    const { control, fails, log } = menuOf();
    fails.set(`list:${APPLICATIONS}`, new Error('EACCES'));
    await expect(control.kind()).resolves.toBe('own');
    expect(log).toHaveBeenCalledOnce();
  });
});

describe('the start: reconcile', () => {
  it('with no AppImage writes and removes nothing, and leaves the settings as they are', async () => {
    const { control, calls, run } = menuOf({ noAppImage: true, files: { [ENTRY]: entryFor(APP_IMAGE) } });
    await expect(control.reconcile(FIRST)).resolves.toEqual({ kind: 'unavailable', settings: FIRST });
    expect(changes(calls)).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it('with another program\'s entry for this AppImage removes AIM\'s own entry and icons, adds none, and marks nothing written', async () => {
    const files = {
      [`${APPLICATIONS}/aim-integrated.desktop`]: foreign(`"${APP_IMAGE}"`),
      [ENTRY]: entryFor(APP_IMAGE),
      ...Object.fromEntries(ICON_FILES.map((file) => [file, 'png'])),
    };
    const { control, calls, held, run } = menuOf({ files });
    await expect(control.reconcile(WRITTEN)).resolves.toEqual({ kind: 'elsewhere', settings: { menuEntry: true, menuEntryWritten: false } });
    expect(changes(calls)).toEqual([`remove ${ENTRY}`, ...ICON_FILES.map((file) => `remove ${file}`)]);
    expect([...held.keys()]).toEqual([`${APPLICATIONS}/aim-integrated.desktop`]);
    expect(run).toHaveBeenCalledExactlyOnceWith(UPDATE_DATABASE, [APPLICATIONS], 10_000);
  });

  it('with another program\'s entry and none of AIM\'s own writes nothing and does not refresh the menu database', async () => {
    const { control, calls, run } = menuOf({ files: { [`${APPLICATIONS}/aim-integrated.desktop`]: foreign(`"${APP_IMAGE}"`) } });
    await expect(control.reconcile(FIRST)).resolves.toEqual({ kind: 'elsewhere', settings: FIRST });
    expect(changes(calls).filter((call) => !call.startsWith('remove'))).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it('not yet written and the switch on: makes the folders, copies the seven icons, writes the entry, and says it is written', async () => {
    const { control, calls, held, run } = menuOf();
    await expect(control.reconcile(FIRST)).resolves.toEqual({ kind: 'own', settings: WRITTEN });
    expect(changes(calls)).toEqual(SWITCH_ON_CALLS);
    expect(held.get(ENTRY)).toBe(entryFor(APP_IMAGE));
    expect(held.get(ENTRY)).toBe(desktopEntryText({ appImage: APP_IMAGE, autostart: false }));
    for (const size of SIZES) expect(held.get(icon(size))).toBe(`bytes of ${ICONS_DIR}/${size}x${size}.png`);
    expect(run).toHaveBeenCalledExactlyOnceWith(UPDATE_DATABASE, [APPLICATIONS], 10_000);
  });

  it('not yet written and the switch off: writes nothing', async () => {
    const { control, calls, run } = menuOf();
    await expect(control.reconcile({ menuEntry: false, menuEntryWritten: false })).resolves.toEqual({ kind: 'own', settings: { menuEntry: false, menuEntryWritten: false } });
    expect(changes(calls)).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it('written and present for this AppImage: changes nothing', async () => {
    const { control, calls, run } = menuOf({ files: { [ENTRY]: entryFor(APP_IMAGE) } });
    await expect(control.reconcile(WRITTEN)).resolves.toEqual({ kind: 'own', settings: WRITTEN });
    expect(changes(calls)).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it('written and present for a moved AppImage: points the entry at the one that runs now, whole, and leaves the icons', async () => {
    const { control, calls, held, run } = menuOf({ files: { [ENTRY]: entryFor(OLD_APP_IMAGE) } });
    await expect(control.reconcile(WRITTEN)).resolves.toEqual({ kind: 'own', settings: WRITTEN });
    expect(changes(calls)).toEqual([`write ${ENTRY}`]);
    expect(held.get(ENTRY)).toBe(entryFor(APP_IMAGE));
    expect(run).toHaveBeenCalledExactlyOnceWith(UPDATE_DATABASE, [APPLICATIONS], 10_000);
  });

  it('written and present with only TryExec out of date: replaces it too', async () => {
    const text = entryFor(APP_IMAGE).replace(`TryExec=${APP_IMAGE}`, `TryExec=${OLD_APP_IMAGE}`);
    const { control, held } = menuOf({ files: { [ENTRY]: text } });
    await control.reconcile(WRITTEN);
    expect(held.get(ENTRY)).toBe(entryFor(APP_IMAGE));
  });

  it('written and present for this AppImage with the window class an earlier version wrote: replaces it by the current text', async () => {
    const text = entryFor(APP_IMAGE).replace('StartupWMClass=io.github.hotdog-studio.aim', 'StartupWMClass=AIM');
    const { control, calls, held } = menuOf({ files: { [ENTRY]: text } });
    await expect(control.reconcile(WRITTEN)).resolves.toEqual({ kind: 'own', settings: WRITTEN });
    expect(changes(calls)).toEqual([`write ${ENTRY}`]);
    expect(held.get(ENTRY)).toBe(entryFor(APP_IMAGE));
  });

  it('written and present as a file with no entry group: replaces it', async () => {
    const { control, held } = menuOf({ files: { [ENTRY]: 'garbage\n' } });
    await expect(control.reconcile(WRITTEN)).resolves.toMatchObject({ settings: WRITTEN });
    expect(held.get(ENTRY)).toBe(entryFor(APP_IMAGE));
  });

  it('written and present with the switch off in the settings: the entry that is there is what is true, so the switch is on', async () => {
    const { control } = menuOf({ files: { [ENTRY]: entryFor(APP_IMAGE) } });
    await expect(control.reconcile({ menuEntry: false, menuEntryWritten: true })).resolves.toEqual({ kind: 'own', settings: WRITTEN });
  });

  it('written and gone (deleted by hand): the switch is off, and nothing is created', async () => {
    const { control, calls, run } = menuOf();
    await expect(control.reconcile(WRITTEN)).resolves.toEqual({ kind: 'own', settings: { menuEntry: false, menuEntryWritten: true } });
    expect(changes(calls)).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it('written and gone, with the switch already off: stays so', async () => {
    const { control, calls } = menuOf();
    await expect(control.reconcile({ menuEntry: false, menuEntryWritten: true })).resolves.toEqual({ kind: 'own', settings: { menuEntry: false, menuEntryWritten: true } });
    expect(changes(calls)).toEqual([]);
  });

  it('an unwritable folder: the error reaches the caller and the settings given are not answered back changed', async () => {
    const { control, fails } = menuOf();
    fails.set(`makeFolder:${APPLICATIONS}`, new Error('EACCES: permission denied'));
    await expect(control.reconcile(FIRST)).rejects.toThrow('EACCES: permission denied');
  });

  it('a start after the other program\'s entry went: the menu entry is made again, because AIM never marked it written', async () => {
    const files = { [`${APPLICATIONS}/aim-integrated.desktop`]: foreign(`"${APP_IMAGE}"`), [ENTRY]: entryFor(APP_IMAGE) };
    const first = menuOf({ files });
    const { settings } = await first.control.reconcile(WRITTEN);
    first.held.delete(`${APPLICATIONS}/aim-integrated.desktop`);
    await expect(first.control.reconcile(settings)).resolves.toEqual({ kind: 'own', settings: WRITTEN });
    expect(first.held.get(ENTRY)).toBe(entryFor(APP_IMAGE));
  });
});

describe('the switch: set', () => {
  it('on makes the folders, the seven icons from the icons folder, then the entry, in that order', async () => {
    const { control, calls, held } = menuOf();
    await control.set(true);
    expect(changes(calls)).toEqual(SWITCH_ON_CALLS);
    expect(held.get(ENTRY)).toBe(entryFor(APP_IMAGE));
    expect(ICON_FILES.every((file) => held.has(file))).toBe(true);
  });

  it('on over an entry that is there writes it again', async () => {
    const { control, held } = menuOf({ files: { [ENTRY]: entryFor(OLD_APP_IMAGE) } });
    await control.set(true);
    expect(held.get(ENTRY)).toBe(entryFor(APP_IMAGE));
  });

  it('off removes the entry, then the seven icons', async () => {
    const files = { [ENTRY]: entryFor(APP_IMAGE), ...Object.fromEntries(ICON_FILES.map((file) => [file, 'png'])) };
    const { control, calls, held, run } = menuOf({ files });
    await control.set(false);
    expect(changes(calls)).toEqual([`remove ${ENTRY}`, ...ICON_FILES.map((file) => `remove ${file}`)]);
    expect(held.size).toBe(0);
    expect(run).toHaveBeenCalledExactlyOnceWith(UPDATE_DATABASE, [APPLICATIONS], 10_000);
  });

  it('off with the icons there and no entry removes the icons and does not run the database refresh (nothing about the menu changed)', async () => {
    const files = Object.fromEntries(ICON_FILES.map((file) => [file, 'png']));
    const { control, calls, held, run } = menuOf({ files });
    await control.set(false);
    expect(changes(calls)).toEqual([`remove ${ENTRY}`, ...ICON_FILES.map((file) => `remove ${file}`)]);
    expect(held.size).toBe(0);
    expect(run).not.toHaveBeenCalled();
  });

  it('off when nothing is there is no error', async () => {
    const { control } = menuOf();
    await expect(control.set(false)).resolves.toBeUndefined();
  });

  it('off still removes AIM\'s own files when another program has an entry for this AppImage', async () => {
    const { control, held } = menuOf({ files: { [ENTRY]: entryFor(APP_IMAGE), [`${APPLICATIONS}/aim-integrated.desktop`]: foreign(`"${APP_IMAGE}"`) } });
    await control.set(false);
    expect([...held.keys()]).toEqual([`${APPLICATIONS}/aim-integrated.desktop`]);
  });

  it('on is refused when another program has an entry for this AppImage, and writes nothing', async () => {
    const { control, calls } = menuOf({ files: { [`${APPLICATIONS}/aim-integrated.desktop`]: foreign(`"${APP_IMAGE}"`) } });
    await expect(control.set(true)).rejects.toThrow(/another program/i);
    expect(changes(calls)).toEqual([]);
  });

  it('on is refused with no AppImage, and writes nothing', async () => {
    const { control, calls } = menuOf({ noAppImage: true });
    await expect(control.set(true)).rejects.toThrow(/AppImage/);
    expect(changes(calls)).toEqual([]);
  });

  it('on with an unwritable folder: the error reaches the caller', async () => {
    const { control, fails } = menuOf();
    fails.set(`makeFolder:${APPLICATIONS}`, new Error('EACCES: permission denied'));
    await expect(control.set(true)).rejects.toThrow('EACCES: permission denied');
  });

  it('on with a failed icon leaves no entry, and the error reaches the caller', async () => {
    const { control, fails, held } = menuOf();
    fails.set(`copy:${icon(48)}`, new Error('ENOSPC: no space left on device'));
    await expect(control.set(true)).rejects.toThrow('ENOSPC');
    expect(held.has(ENTRY)).toBe(false);
  });

  it('on with an entry that cannot be written: the error reaches the caller', async () => {
    const { control, fails } = menuOf();
    fails.set(`write:${ENTRY}`, new Error('EROFS: read-only file system'));
    await expect(control.set(true)).rejects.toThrow('EROFS');
  });

  it('off with a file that cannot be removed: the error reaches the caller', async () => {
    const { control, fails } = menuOf({ files: { [ENTRY]: entryFor(APP_IMAGE) } });
    fails.set(`remove:${ENTRY}`, new Error('EACCES: permission denied'));
    await expect(control.set(false)).rejects.toThrow('EACCES');
  });
});

describe('the menu database', () => {
  it('is refreshed with the applications folder and a bound of ten seconds, after the entry is written', async () => {
    const { control, run } = menuOf();
    await control.set(true);
    expect(run).toHaveBeenCalledExactlyOnceWith(UPDATE_DATABASE, [APPLICATIONS], 10_000);
  });

  it('is asked for by its name on PATH', async () => {
    const { control, find } = menuOf();
    await control.set(true);
    expect(find).toHaveBeenCalledWith('update-desktop-database');
  });

  it('is no failure when the program is not on PATH: the entry is written and nothing is run', async () => {
    const { control, run, log, held } = menuOf({ noUpdateDatabase: true });
    await expect(control.set(true)).resolves.toBeUndefined();
    expect(held.get(ENTRY)).toBe(entryFor(APP_IMAGE));
    expect(run).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('is no failure when the program fails: it is logged and the switch still worked', async () => {
    const { control, run, log, held } = menuOf();
    run.mockRejectedValue(new Error('exit 1'));
    await expect(control.set(true)).resolves.toBeUndefined();
    expect(held.get(ENTRY)).toBe(entryFor(APP_IMAGE));
    expect(log).toHaveBeenCalledOnce();
  });

  it('is no failure when looking for the program fails', async () => {
    const { control, find, log } = menuOf();
    find.mockRejectedValue(new Error('PATH unreadable'));
    await expect(control.set(true)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledOnce();
  });

  it('is refreshed after a removal too', async () => {
    const { control, run } = menuOf({ files: { [ENTRY]: entryFor(APP_IMAGE) } });
    await control.set(false);
    expect(run).toHaveBeenCalledOnce();
  });
});

describe('the data home', () => {
  it('follows XDG_DATA_HOME for the entry, the icons and the database folder', async () => {
    const env = { HOME, XDG_DATA_HOME: '/data/anna share' };
    const { control, held, run } = menuOf({ env });
    await control.set(true);
    expect(held.get('/data/anna share/applications/io.github.hotdog-studio.aim.desktop')).toBe(entryFor(APP_IMAGE));
    expect(held.has('/data/anna share/icons/hicolor/512x512/apps/io.github.hotdog-studio.aim.png')).toBe(true);
    expect(run).toHaveBeenCalledWith(UPDATE_DATABASE, ['/data/anna share/applications'], 10_000);
  });
});

describe('the AppImage is renamed by an update: the entry follows, at once', () => {
  const NEW_APP_IMAGE = '/home/José Müller/AIM apps/AIM-1.20.4-linux-x86_64.AppImage';

  it('rewrites AIM\'s own entry for the new path with the synchronous calls only, and touches no icon', () => {
    const { control, held, calls } = menuOf({ files: { [ENTRY]: entryFor(APP_IMAGE) } });
    control.repoint(NEW_APP_IMAGE);
    expect(held.get(ENTRY)).toBe(desktopEntryText({ appImage: NEW_APP_IMAGE, autostart: false }));
    expect(calls).toEqual([`syncRead ${ENTRY}`, `syncWrite ${ENTRY}`]);
  });

  it("keeps the person's own lines: an extra key, a comment and a changed name stay, and only the path lines change", () => {
    const lines = entryFor(APP_IMAGE).split('\n');
    const own = ['# my menu entry', ...lines.slice(0, 2), 'Name=AIM (photos)', 'Keywords=photos;import;', ...lines.slice(3, -1), 'X-Anna-Own=1', ''].join('\n');
    const { control, held } = menuOf({ files: { [ENTRY]: own } });
    control.repoint(NEW_APP_IMAGE);
    const after = held.get(ENTRY) ?? '';
    const before = own.split('\n');
    const changed = after.split('\n').flatMap((line, i) => (line === before[i] ? [] : [line.split('=')[0]]));
    expect(changed).toEqual(['Exec', 'TryExec']);
    expect(after.split('\n')).toHaveLength(before.length);
    expect(after).toContain('# my menu entry');
    expect(after).toContain('Name=AIM (photos)');
    expect(after).toContain('Keywords=photos;import;');
    expect(after).toContain('X-Anna-Own=1');
    expect(after).not.toContain(APP_IMAGE);
  });

  it('writes the same text as a start does', async () => {
    const atStart = menuOf({ files: { [ENTRY]: entryFor(OLD_APP_IMAGE) }, appImage: APP_IMAGE });
    await atStart.control.reconcile(WRITTEN);
    const renamed = menuOf({ files: { [ENTRY]: entryFor(OLD_APP_IMAGE) }, appImage: OLD_APP_IMAGE });
    renamed.control.repoint(APP_IMAGE);
    expect(renamed.held.get(ENTRY)).toBe(atStart.held.get(ENTRY));
  });

  it('leaves an entry that is not there alone: a person who turned it off keeps it off', () => {
    const { control, held, calls } = menuOf();
    control.repoint(NEW_APP_IMAGE);
    expect(held.has(ENTRY)).toBe(false);
    expect(calls).toEqual([`syncRead ${ENTRY}`]);
  });

  it('leaves an entry alone that is not what AIM wrote for its AppImage (the person changed it)', () => {
    const edited = entryFor(APP_IMAGE).replace(`Exec="${APP_IMAGE}"`, `Exec="${APP_IMAGE}" --disable-gpu`);
    const { control, held, syncFs } = menuOf({ files: { [ENTRY]: edited } });
    control.repoint(NEW_APP_IMAGE);
    expect(held.get(ENTRY)).toBe(edited);
    expect(syncFs.write).not.toHaveBeenCalled();
  });

  it("leaves another program's entry alone: only AIM's own file is ever read or written", () => {
    const other = `${APPLICATIONS}/aim-integrated.desktop`;
    const { control, held, calls } = menuOf({ files: { [other]: foreign(`"${APP_IMAGE}"`) } });
    control.repoint(NEW_APP_IMAGE);
    expect(held.get(other)).toBe(foreign(`"${APP_IMAGE}"`));
    expect(calls.every((call) => call === `syncRead ${ENTRY}`)).toBe(true);
  });

  it('writes nothing when the path did not change', () => {
    const { control, syncFs } = menuOf({ files: { [ENTRY]: entryFor(APP_IMAGE) } });
    control.repoint(APP_IMAGE);
    expect(syncFs.write).not.toHaveBeenCalled();
  });

  it('does nothing when AIM does not run from an AppImage', () => {
    const { control, calls } = menuOf({ noAppImage: true, files: { [ENTRY]: entryFor(APP_IMAGE) } });
    control.repoint(NEW_APP_IMAGE);
    expect(calls).toEqual([]);
  });

  it('throws what the write throws, for its caller to log, and leaves the old entry', () => {
    const { control, held, fails } = menuOf({ files: { [ENTRY]: entryFor(APP_IMAGE) } });
    fails.set(`syncWrite:${ENTRY}`, new Error('EROFS: read-only file system'));
    expect(() => control.repoint(NEW_APP_IMAGE)).toThrow('EROFS');
    expect(held.get(ENTRY)).toBe(entryFor(APP_IMAGE));
  });
});
