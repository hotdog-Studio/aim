import { describe, expect, it, vi } from 'vitest';
import { autostartFile, linuxAutostart } from './autostart-linux.ts';
import { desktopEntryText } from './desktop-file.ts';
import type { EntryFs, EntrySyncFs } from './desktop-file.ts';

const APP_IMAGE = '/home/anna/Apps/AIM-1.20.1-linux-x86_64.AppImage';
const OLD_APP_IMAGE = '/home/anna/Apps/AIM-1.20.0-linux-x86_64.AppImage';
const FILE = '/home/anna/.config/autostart/io.github.hotdog-studio.aim.desktop';
const FOLDER = '/home/anna/.config/autostart';

const entry = (appImage: string): string => desktopEntryText({ appImage, autostart: true });

type Call = 'read' | 'write' | 'remove' | 'makeFolder' | 'syncWrite';

/** A file system in memory; a call can be made to fail with `fails`. */
function memoryFs(files: Record<string, string> = {}) {
  const held = new Map(Object.entries(files));
  const folders: string[] = [];
  const fails: Partial<Record<Call, Error>> = {};
  const fs = {
    read: vi.fn((file: string) => (fails.read === undefined ? Promise.resolve(held.get(file)) : Promise.reject(fails.read))),
    write: vi.fn((file: string, text: string) => {
      if (fails.write !== undefined) return Promise.reject(fails.write);
      held.set(file, text);
      return Promise.resolve();
    }),
    remove: vi.fn((file: string) => {
      if (fails.remove !== undefined) return Promise.reject(fails.remove);
      held.delete(file);
      return Promise.resolve();
    }),
    makeFolder: vi.fn((folder: string) => {
      if (fails.makeFolder !== undefined) return Promise.reject(fails.makeFolder);
      folders.push(folder);
      return Promise.resolve();
    }),
  } satisfies EntryFs;
  /** The synchronous calls a re-point makes, on the same files. */
  const syncFs = {
    read: vi.fn((file: string) => held.get(file)),
    write: vi.fn((file: string, text: string) => {
      if (fails.syncWrite !== undefined) throw fails.syncWrite;
      held.set(file, text);
    }),
  } satisfies EntrySyncFs;
  return { fs, syncFs, held, folders, fails };
}

function controlOf(files: Record<string, string> = {}, appImage = APP_IMAGE) {
  const memory = memoryFs(files);
  return { ...memory, control: linuxAutostart({ file: FILE, appImage, fs: memory.fs, syncFs: memory.syncFs }) };
}

/** Whether anything was changed in the file system. */
const touched = (memory: ReturnType<typeof memoryFs>): boolean =>
  memory.fs.write.mock.calls.length > 0 || memory.fs.remove.mock.calls.length > 0 || memory.fs.makeFolder.mock.calls.length > 0;

describe('the autostart entry\'s place', () => {
  it('is autostart/io.github.hotdog-studio.aim.desktop in ~/.config when XDG_CONFIG_HOME is not set', () => {
    expect(autostartFile({}, '/home/anna')).toBe(FILE);
    expect(autostartFile({ XDG_CONFIG_HOME: '' }, '/home/anna')).toBe(FILE);
  });

  it('is in XDG_CONFIG_HOME when that is an absolute path, and ignores a relative one', () => {
    expect(autostartFile({ XDG_CONFIG_HOME: '/data/anna-config' }, '/home/anna')).toBe('/data/anna-config/autostart/io.github.hotdog-studio.aim.desktop');
    expect(autostartFile({ XDG_CONFIG_HOME: 'config' }, '/home/anna')).toBe(FILE);
  });

  it('takes the home from HOME first and the system\'s own answer when the environment has none; with neither it throws', () => {
    expect(autostartFile({ HOME: '/home/other' }, '/home/anna')).toBe('/home/other/.config/autostart/io.github.hotdog-studio.aim.desktop');
    expect(autostartFile({}, '/home/anna')).toBe(FILE);
    expect(() => autostartFile({}, '')).toThrow(/home folder/);
  });

  it('keeps a home with a space and a letter outside ASCII', () => {
    expect(autostartFile({ HOME: '/home/José Müller' }, '')).toBe('/home/José Müller/.config/autostart/io.github.hotdog-studio.aim.desktop');
  });
});

describe('switching the entry on and off', () => {
  it('on: makes the folder and writes the exact text for the AppImage', async () => {
    const { control, held, folders } = controlOf();
    await control.apply(true);
    expect(folders).toEqual([FOLDER]);
    expect(held.get(FILE)).toBe(entry(APP_IMAGE));
  });

  it('names the AppImage the control was made for, whatever program is running', async () => {
    const { control, held } = controlOf({}, '/home/José Müller/AIM apps/AIM-1.20.1-linux-x86_64.AppImage');
    await control.apply(true);
    expect(held.get(FILE)?.split('\n')).toContain('Exec="/home/José Müller/AIM apps/AIM-1.20.1-linux-x86_64.AppImage" --hidden');
  });

  it('on twice leaves the one file, the same', async () => {
    const { control, held } = controlOf();
    await control.apply(true);
    await control.apply(true);
    expect([...held.keys()]).toEqual([FILE]);
    expect(held.get(FILE)).toBe(entry(APP_IMAGE));
  });

  it('on over an entry for an older file name replaces it by one for this AppImage', async () => {
    const { control, held } = controlOf({ [FILE]: entry(OLD_APP_IMAGE) });
    await control.apply(true);
    expect(held.get(FILE)).toBe(entry(APP_IMAGE));
  });

  it('on over an entry the desktop had switched off makes it a fresh, enabled one', async () => {
    const { control, held } = controlOf({ [FILE]: `${entry(APP_IMAGE)}Hidden=true\n` });
    await control.apply(true);
    expect(held.get(FILE)).toBe(entry(APP_IMAGE));
    await expect(control.read()).resolves.toBe(true);
  });

  it('off: removes the file; a file that is not there is not an error', async () => {
    const { control, held } = controlOf({ [FILE]: entry(APP_IMAGE) });
    await control.apply(false);
    expect(held.size).toBe(0);
    await expect(control.apply(false)).resolves.toBeUndefined();
  });

  it('off does not make a folder or write anything', async () => {
    const memory = controlOf({ [FILE]: entry(APP_IMAGE) });
    await memory.control.apply(false);
    expect(memory.fs.write).not.toHaveBeenCalled();
    expect(memory.fs.makeFolder).not.toHaveBeenCalled();
  });

  it('a folder or a file that cannot be written or removed reaches the caller', async () => {
    const a = controlOf();
    a.fails.makeFolder = new Error('read-only file system');
    await expect(a.control.apply(true)).rejects.toThrow('read-only file system');
    const b = controlOf();
    b.fails.write = new Error('disk full');
    await expect(b.control.apply(true)).rejects.toThrow('disk full');
    const c = controlOf({ [FILE]: 'x' });
    c.fails.remove = new Error('permission denied');
    await expect(c.control.apply(false)).rejects.toThrow('permission denied');
  });
});

describe('the real state wins', () => {
  type Seed = 'absent' | 'current' | 'other-path' | 'no-hidden' | 'switched-off' | 'switched-off-other-path' | 'garbage';
  const seeds: Record<Seed, Record<string, string>> = {
    absent: {},
    current: { [FILE]: entry(APP_IMAGE) },
    'other-path': { [FILE]: entry(OLD_APP_IMAGE) },
    'no-hidden': { [FILE]: entry(APP_IMAGE).replace(' --hidden', '') },
    'switched-off': { [FILE]: `${entry(APP_IMAGE)}Hidden=true\n` },
    'switched-off-other-path': { [FILE]: entry(OLD_APP_IMAGE).replace('X-GNOME-Autostart-enabled=true', 'X-GNOME-Autostart-enabled=false') },
    garbage: { [FILE]: 'this is not a desktop file\n' },
  };
  const system = (seed: Seed) => controlOf(seeds[seed]);

  it('no entry reads as off', async () => {
    const s = system('absent');
    await expect(s.control.sync()).resolves.toBe(false);
    await expect(s.control.read()).resolves.toBe(false);
    expect(touched(s)).toBe(false);
  });

  it('an entry for this AppImage with --hidden, enabled, reads as on and is left alone', async () => {
    const s = system('current');
    await expect(s.control.sync()).resolves.toBe(true);
    await expect(s.control.read()).resolves.toBe(true);
    expect(touched(s)).toBe(false);
  });

  it.each(['other-path', 'no-hidden', 'garbage'] as const)('an entry that names another file, lacks --hidden or has no entry group (%s) is replaced by one for this AppImage, and reads as on', async (seed) => {
    const s = system(seed);
    await expect(s.control.sync()).resolves.toBe(true);
    expect(s.held.get(FILE)).toBe(entry(APP_IMAGE));
    await expect(s.control.sync()).resolves.toBe(true);
    expect(s.fs.write).toHaveBeenCalledTimes(1);
  });

  it('read tells an entry that is stale as on and changes nothing', async () => {
    const s = system('other-path');
    await expect(s.control.read()).resolves.toBe(true);
    expect(touched(s)).toBe(false);
  });

  it.each(['switched-off', 'switched-off-other-path'] as const)('an entry the user switched off with the desktop\'s own means (%s) reads as off, and is left as the user made it', async (seed) => {
    const s = system(seed);
    const before = s.held.get(FILE);
    await expect(s.control.sync()).resolves.toBe(false);
    await expect(s.control.read()).resolves.toBe(false);
    expect(touched(s)).toBe(false);
    expect(s.held.get(FILE)).toBe(before);
  });

  it('a state that cannot be read changes nothing and the failure reaches the caller', async () => {
    const s = system('other-path');
    s.fails.read = new Error('permission denied');
    await expect(s.control.sync()).rejects.toThrow('permission denied');
    await expect(s.control.read()).rejects.toThrow('permission denied');
    expect(touched(s)).toBe(false);
  });

  it('a replacement the file system refuses reaches the caller', async () => {
    const s = system('other-path');
    s.fails.write = new Error('disk full');
    await expect(s.control.sync()).rejects.toThrow('disk full');
  });

  it('reads the one entry file and no other', async () => {
    const s = system('current');
    await s.control.read();
    expect(s.fs.read).toHaveBeenCalledExactlyOnceWith(FILE);
  });
});

describe('an AppImage that was moved', () => {
  it('makes the entry stale: it still names the old place, so the start reads it as on and re-points it', async () => {
    const moved = '/home/anna/Downloads/AIM-1.20.1-linux-x86_64.AppImage';
    const { control, held, fs } = controlOf({ [FILE]: entry(APP_IMAGE) }, moved);
    await expect(control.sync()).resolves.toBe(true);
    expect(held.get(FILE)).toBe(entry(moved));
    expect(fs.write).toHaveBeenCalledTimes(1);
  });

  it('switching on re-points an entry that names the old place', async () => {
    const moved = '/home/anna/Downloads/AIM-1.20.1-linux-x86_64.AppImage';
    const { control, held } = controlOf({ [FILE]: entry(APP_IMAGE) }, moved);
    await control.apply(true);
    expect(held.get(FILE)).toBe(entry(moved));
  });
});

describe('a desktop file as a desktop leaves it', () => {
  it('keys a desktop adds (a delay, a comment line, a localized name) do not make an entry for this AppImage stale', async () => {
    const text = `# written by a settings tool\n${entry(APP_IMAGE)}X-GNOME-Autostart-Delay=5\nName[de]=AIM\n`;
    const s = controlOf({ [FILE]: text });
    await expect(s.control.sync()).resolves.toBe(true);
    expect(s.fs.write).not.toHaveBeenCalled();
  });

  it('Hidden=true and X-GNOME-Autostart-enabled=false in the entry group switch it off; the same in another group do not', async () => {
    const other = `${entry(APP_IMAGE)}[Desktop Action x]\nHidden=true\nX-GNOME-Autostart-enabled=false\n`;
    await expect(controlOf({ [FILE]: other }).control.read()).resolves.toBe(true);
    const gnome = entry(APP_IMAGE).replace('enabled=true', 'enabled=false');
    await expect(controlOf({ [FILE]: gnome }).control.read()).resolves.toBe(false);
  });

  it('Windows line ends in the file do not matter to the reading', async () => {
    const s = controlOf({ [FILE]: entry(APP_IMAGE).replaceAll('\n', '\r\n') });
    await expect(s.control.sync()).resolves.toBe(true);
    expect(s.fs.write).not.toHaveBeenCalled();
  });

  it('an entry for a path with a space, a quote, a dollar sign and a percent sign reads as current', async () => {
    const odd = '/home/José Müller/AIM "apps"/$HOME 50%/AIM.AppImage';
    const s = controlOf({ [FILE]: entry(odd) }, odd);
    await expect(s.control.sync()).resolves.toBe(true);
    expect(s.fs.write).not.toHaveBeenCalled();
  });
});

describe('the AppImage is renamed by an update: the entry follows, at once', () => {
  const NEW_APP_IMAGE = '/home/anna/Apps/AIM-1.20.4-linux-x86_64.AppImage';

  it('rewrites AIM\'s own entry for the new path with the synchronous calls only', () => {
    const { control, held, fs, syncFs } = controlOf({ [FILE]: entry(APP_IMAGE) });
    control.repoint?.(NEW_APP_IMAGE);
    expect(held.get(FILE)).toBe(entry(NEW_APP_IMAGE));
    expect(syncFs.write).toHaveBeenCalledTimes(1);
    expect(fs.read).not.toHaveBeenCalled();
    expect(fs.write).not.toHaveBeenCalled();
  });

  it("keeps the person's own lines: an extra key, a comment and a delay stay, and only the path lines change", () => {
    const lines = entry(APP_IMAGE).split('\n');
    const own = ['# my start entry', ...lines.slice(0, 2), 'Name=AIM (photos)', 'Keywords=photos;', ...lines.slice(2, -1), 'X-GNOME-Autostart-Delay=30', ''].join('\n');
    const { control, held } = controlOf({ [FILE]: own });
    control.repoint?.(NEW_APP_IMAGE);
    const after = held.get(FILE) ?? '';
    expect(after).toBe(own.replace(`Exec="${APP_IMAGE}"`, `Exec="${NEW_APP_IMAGE}"`).replace(`TryExec=${APP_IMAGE}`, `TryExec=${NEW_APP_IMAGE}`));
    expect(after).toContain('# my start entry');
    expect(after).toContain('Keywords=photos;');
    expect(after).toContain('X-GNOME-Autostart-Delay=30');
  });

  it('writes the same text as the next start would', async () => {
    const renamed = controlOf({ [FILE]: entry(OLD_APP_IMAGE) }, OLD_APP_IMAGE);
    renamed.control.repoint?.(APP_IMAGE);
    const atStart = controlOf({ [FILE]: entry(OLD_APP_IMAGE) }, APP_IMAGE);
    await atStart.control.sync();
    expect(renamed.held.get(FILE)).toBe(atStart.held.get(FILE));
  });

  it('leaves an entry that is not there alone: a switch that is off stays off', () => {
    const { control, held } = controlOf();
    control.repoint?.(NEW_APP_IMAGE);
    expect(held.has(FILE)).toBe(false);
  });

  it('leaves an entry the desktop switched off alone', () => {
    const disabled = `${entry(APP_IMAGE)}Hidden=true\n`;
    const { control, held, syncFs } = controlOf({ [FILE]: disabled });
    control.repoint?.(NEW_APP_IMAGE);
    expect(held.get(FILE)).toBe(disabled);
    expect(syncFs.write).not.toHaveBeenCalled();
  });

  it('leaves an entry alone that is not what AIM wrote for its AppImage', () => {
    const edited = entry(APP_IMAGE).replace('--hidden', '--hidden --disable-gpu');
    const { control, held } = controlOf({ [FILE]: edited });
    control.repoint?.(NEW_APP_IMAGE);
    expect(held.get(FILE)).toBe(edited);
  });

  it('writes nothing when the path did not change', () => {
    const { control, syncFs } = controlOf({ [FILE]: entry(APP_IMAGE) });
    control.repoint?.(APP_IMAGE);
    expect(syncFs.write).not.toHaveBeenCalled();
  });

  it('throws what the write throws, for its caller to log, and leaves the old entry', () => {
    const { control, held, fails } = controlOf({ [FILE]: entry(APP_IMAGE) });
    fails.syncWrite = new Error('EROFS: read-only file system');
    expect(() => control.repoint?.(NEW_APP_IMAGE)).toThrow('EROFS');
    expect(held.get(FILE)).toBe(entry(APP_IMAGE));
  });
});
