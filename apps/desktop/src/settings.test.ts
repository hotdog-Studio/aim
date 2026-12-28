import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, readSettings, sameSettings, writeSettings } from './settings.ts';
import type { DesktopSettings, SettingsIo } from './settings.ts';

let folder: string;
let file: string;

/** What the file system answers for a file that is not there. */
const absentError = (): Error => Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });

beforeEach(async () => {
  folder = await mkdtemp(path.join(tmpdir(), 'aim-desktop-settings-'));
  file = path.join(folder, 'AIM', 'desktop.json');
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

const written = (settings: Partial<DesktopSettings>): Promise<void> => mkdir(path.dirname(file), { recursive: true }).then(() => writeFile(file, JSON.stringify(settings)));

describe('the defaults', () => {
  it('are the shared names and values of the sprint', () => {
    expect(DEFAULT_SETTINGS).toEqual({ webPort: 8000, workerPort: 8001, startAtSignIn: false, showWindowAtSignIn: false, openOnCard: true, otherDevices: false, trayHintShown: false, menuEntry: true, menuEntryWritten: false, autoUpdate: true, keepAwake: true });
    expect(DEFAULT_SETTINGS.keepAwake).toBe(true);
  });
});

describe('sameSettings', () => {
  it('is true for equal documents and false when any one key differs', () => {
    expect(sameSettings({ ...DEFAULT_SETTINGS }, { ...DEFAULT_SETTINGS })).toBe(true);
    for (const key of Object.keys(DEFAULT_SETTINGS) as Array<keyof typeof DEFAULT_SETTINGS>) {
      const changed = { ...DEFAULT_SETTINGS, [key]: typeof DEFAULT_SETTINGS[key] === 'boolean' ? !DEFAULT_SETTINGS[key] : 9000 };
      expect(sameSettings({ ...DEFAULT_SETTINGS }, changed), key).toBe(false);
    }
  });
});

describe('readSettings', () => {
  it('gives the defaults for a file that is not there, and leaves nothing beside it', async () => {
    expect(await readSettings(file)).toEqual(DEFAULT_SETTINGS);
    await expect(readdir(path.dirname(file))).rejects.toThrow(/ENOENT/);
  });

  it('gives a copy, so a caller changing the result cannot change the defaults', async () => {
    const first = await readSettings(file);
    first.webPort = 1;
    expect(DEFAULT_SETTINGS.webPort).toBe(8000);
  });

  it('reads a file written by writeSettings', async () => {
    const settings = { webPort: 8010, workerPort: 8011, startAtSignIn: true, showWindowAtSignIn: true, openOnCard: false, otherDevices: true, trayHintShown: true, menuEntry: false, menuEntryWritten: true, autoUpdate: false, keepAwake: false };
    await writeSettings(file, settings);
    expect(await readSettings(file)).toEqual(settings);
  });

  it('fills what the file lacks from the defaults and ignores keys it does not know (a later release can add to it)', async () => {
    await written({ webPort: 8020, workerPort: 8021, someNewerKey: 5 } as Partial<DesktopSettings>);
    expect(await readSettings(file)).toEqual({ ...DEFAULT_SETTINGS, webPort: 8020, workerPort: 8021 });
  });

  it.each([
    ['empty', ''],
    ['not JSON', 'this is not json'],
    ['cut short', '{"webPort": 80'],
    ['a list', '[1, 2]'],
    ['a number', '42'],
    ['null', 'null'],
  ])('a file that is %s gives the defaults and is kept beside as .bad', async (_name, text) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
    expect(await readSettings(file)).toEqual(DEFAULT_SETTINGS);
    expect(await readFile(`${file}.bad`, 'utf8')).toBe(text);
    await expect(readFile(file, 'utf8')).rejects.toThrow(/ENOENT/);
  });

  it('a second bad file replaces the first .bad', async () => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'first');
    await readSettings(file);
    await writeFile(file, 'second');
    await readSettings(file);
    expect(await readFile(`${file}.bad`, 'utf8')).toBe('second');
  });

  it.each([
    ['a string', { webPort: '8000', workerPort: 8001 }],
    ['null', { webPort: null, workerPort: 8001 }],
    ['not a whole number', { webPort: 8000.5, workerPort: 8001 }],
    ['below the user ports', { webPort: 80, workerPort: 81 }],
    ['above the ports there are', { webPort: 70000, workerPort: 70001 }],
    ['the same for both', { webPort: 9000, workerPort: 9000 }],
  ])('a port that is %s gives the default pair, and the other settings are kept', async (_name, ports) => {
    await written({ ...ports, startAtSignIn: true } as Partial<DesktopSettings>);
    expect(await readSettings(file)).toEqual({ ...DEFAULT_SETTINGS, startAtSignIn: true });
  });

  it('a file from before the menu entry has no menu keys and reads them as the defaults: the switch on, nothing written yet', async () => {
    await written({ webPort: 8020, workerPort: 8021, startAtSignIn: true, openOnCard: false } as Partial<DesktopSettings>);
    const settings = await readSettings(file);
    expect(settings.menuEntry).toBe(true);
    expect(settings.menuEntryWritten).toBe(false);
    expect(settings).toEqual({ ...DEFAULT_SETTINGS, webPort: 8020, workerPort: 8021, startAtSignIn: true, openOnCard: false });
  });

  it('a menu key that is not true or false gives that key its default', async () => {
    await written({ menuEntry: 'no', menuEntryWritten: 1 } as unknown as Partial<DesktopSettings>);
    expect(await readSettings(file)).toEqual(DEFAULT_SETTINGS);
  });

  it('reads the menu keys the file has', async () => {
    await written({ menuEntry: false, menuEntryWritten: true });
    expect(await readSettings(file)).toEqual({ ...DEFAULT_SETTINGS, menuEntry: false, menuEntryWritten: true });
  });

  it('a file from before the updater has no autoUpdate and reads it as on', async () => {
    await written({ webPort: 8020, workerPort: 8021, menuEntry: false } as Partial<DesktopSettings>);
    const settings = await readSettings(file);
    expect(settings.autoUpdate).toBe(true);
    expect(settings).toEqual({ ...DEFAULT_SETTINGS, webPort: 8020, workerPort: 8021, menuEntry: false });
  });

  it('autoUpdate that is not true or false gives its default', async () => {
    await written({ autoUpdate: 'off' } as unknown as Partial<DesktopSettings>);
    expect((await readSettings(file)).autoUpdate).toBe(true);
    await written({ autoUpdate: 0 } as unknown as Partial<DesktopSettings>);
    expect((await readSettings(file)).autoUpdate).toBe(true);
  });

  it('reads an autoUpdate that is off, and writes it back', async () => {
    await written({ autoUpdate: false });
    const settings = await readSettings(file);
    expect(settings).toEqual({ ...DEFAULT_SETTINGS, autoUpdate: false });
    await writeSettings(file, settings);
    expect(JSON.parse(await readFile(file, 'utf8')).autoUpdate).toBe(false);
  });

  it('a file from before the keep-awake switch has no keepAwake and reads it as on', async () => {
    await written({ webPort: 8020, workerPort: 8021, autoUpdate: false } as Partial<DesktopSettings>);
    const settings = await readSettings(file);
    expect(settings.keepAwake).toBe(true);
    expect(settings).toEqual({ ...DEFAULT_SETTINGS, webPort: 8020, workerPort: 8021, autoUpdate: false });
  });

  it('keepAwake that is not true or false gives its default', async () => {
    await written({ keepAwake: 'off' } as unknown as Partial<DesktopSettings>);
    expect((await readSettings(file)).keepAwake).toBe(true);
    await written({ keepAwake: 0 } as unknown as Partial<DesktopSettings>);
    expect((await readSettings(file)).keepAwake).toBe(true);
  });

  it('reads a keepAwake that is off, and writes it back', async () => {
    await written({ keepAwake: false });
    const settings = await readSettings(file);
    expect(settings).toEqual({ ...DEFAULT_SETTINGS, keepAwake: false });
    await writeSettings(file, settings);
    expect(JSON.parse(await readFile(file, 'utf8')).keepAwake).toBe(false);
  });

  it('a switch that is not true or false gives that switch its default', async () => {
    await written({ startAtSignIn: 'yes', openOnCard: 0, otherDevices: true } as unknown as Partial<DesktopSettings>);
    expect(await readSettings(file)).toEqual({ ...DEFAULT_SETTINGS, otherDevices: true });
  });
});

describe('writeSettings', () => {
  it('makes the folder, writes the file as readable JSON and leaves no temporary file', async () => {
    await writeSettings(file, DEFAULT_SETTINGS);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(DEFAULT_SETTINGS);
    expect(await readdir(path.dirname(file))).toEqual(['desktop.json']);
  });

  it('replaces an earlier file', async () => {
    await writeSettings(file, DEFAULT_SETTINGS);
    await writeSettings(file, { ...DEFAULT_SETTINGS, otherDevices: true });
    expect((await readSettings(file)).otherDevices).toBe(true);
  });

  it('writes to a temporary file and renames it, so a reader never sees half a file', async () => {
    const calls: string[] = [];
    const io: SettingsIo = {
      readFile: () => Promise.reject(absentError()),
      mkdir: (dir) => {
        calls.push(`mkdir ${dir}`);
        return Promise.resolve();
      },
      writeFile: (target, text) => {
        calls.push(`write ${target}`);
        expect(JSON.parse(text)).toEqual(DEFAULT_SETTINGS);
        return Promise.resolve();
      },
      move: (from, to) => {
        calls.push(`rename ${from} ${to}`);
        return Promise.resolve();
      },
      rm: () => Promise.resolve(),
    };
    await writeSettings('/data/aim/desktop.json', DEFAULT_SETTINGS, io);
    expect(calls).toHaveLength(3);
    expect(calls[0]).toMatch(/^mkdir .*aim$/);
    const [, wrote, renamed] = calls;
    const temporary = wrote.slice('write '.length);
    expect(temporary).not.toBe('/data/aim/desktop.json');
    expect(renamed).toBe(`rename ${temporary} /data/aim/desktop.json`);
  });

  it('a rename that fails leaves the old file, removes the temporary file and reports the error', async () => {
    await writeSettings(file, { ...DEFAULT_SETTINGS, otherDevices: true });
    const removed: string[] = [];
    const io: SettingsIo = {
      readFile: () => Promise.reject(absentError()),
      mkdir: () => Promise.resolve(),
      writeFile: () => Promise.resolve(),
      move: () => Promise.reject(new Error('EBUSY')),
      rm: (target) => {
        removed.push(target);
        return Promise.resolve();
      },
    };
    await expect(writeSettings(file, DEFAULT_SETTINGS, io)).rejects.toThrow('EBUSY');
    expect(removed).toHaveLength(1);
    expect((await readSettings(file)).otherDevices).toBe(true);
  });
});

describe('writeSettings: overlapping calls (several handlers save at once)', () => {
  it('leaves the LATER call\'s whole document in the file and no temporary file, on the real file system', async () => {
    const first = writeSettings(file, { ...DEFAULT_SETTINGS, webPort: 8100, workerPort: 8101 });
    const second = writeSettings(file, { ...DEFAULT_SETTINGS, otherDevices: true });
    await Promise.all([first, second]);
    expect(await readSettings(file)).toEqual({ ...DEFAULT_SETTINGS, otherDevices: true });
    expect(await readdir(path.dirname(file))).toEqual(['desktop.json']);
  });

  it('keeps the order of ten calls started together: the last one asked is the last one written', async () => {
    const calls = Array.from({ length: 10 }, (_, i) => writeSettings(file, { ...DEFAULT_SETTINGS, webPort: 9000 + 2 * i, workerPort: 9001 + 2 * i }));
    await Promise.all(calls);
    expect(await readSettings(file)).toEqual({ ...DEFAULT_SETTINGS, webPort: 9018, workerPort: 9019 });
    expect(await readdir(path.dirname(file))).toEqual(['desktop.json']);
  });

  it('starts a call only when the one before it has finished, and a failed one does not stop the next', async () => {
    const events: string[] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let renames = 0;
    const io: SettingsIo = {
      readFile: () => Promise.reject(absentError()),
      mkdir: () => Promise.resolve(),
      writeFile: async (target) => {
        events.push(`write ${path.basename(target)}`);
        if (events.length === 1) await held;
      },
      move: (from) => {
        events.push(`rename ${path.basename(from)}`);
        return ++renames === 1 ? Promise.reject(new Error('EBUSY')) : Promise.resolve();
      },
      rm: (target) => {
        events.push(`rm ${path.basename(target)}`);
        return Promise.resolve();
      },
    };
    const first = writeSettings('/data/desktop.json', DEFAULT_SETTINGS, io);
    const firstOutcome = first.then(
      () => 'written',
      (error: Error) => error.message,
    );
    const second = writeSettings('/data/desktop.json', { ...DEFAULT_SETTINGS, otherDevices: true }, io);
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toHaveLength(1);
    release();
    await second;
    expect(await firstOutcome).toBe('EBUSY');
    const names = events.map((event) => event.split(' ')[1]);
    expect(events.map((event) => event.split(' ')[0])).toEqual(['write', 'rename', 'rm', 'write', 'rename']);
    expect(new Set([names[0], names[1], names[2]]).size).toBe(1);
    expect(names[3]).toBe(names[4]);
    expect(names[3]).not.toBe(names[0]);
  });

  it('a temporary file left by a process that died mid-write is never read, and the next write leaves it alone', async () => {
    await mkdir(path.dirname(file), { recursive: true });
    const stale = `${file}.99999.0.tmp`;
    await writeFile(stale, '{"webPort": 80');
    expect(await readSettings(file)).toEqual(DEFAULT_SETTINGS);
    await writeSettings(file, { ...DEFAULT_SETTINGS, otherDevices: true });
    expect((await readSettings(file)).otherDevices).toBe(true);
    expect(await readFile(stale, 'utf8')).toBe('{"webPort": 80');
  });
});

describe('settings a later release added', () => {
  it('are ignored when read, and kept when an older release writes the file back', async () => {
    await written({ webPort: 8040, workerPort: 8041, someNewerKey: { nested: [1, 2] }, anotherOne: 'x' } as Partial<DesktopSettings>);
    const settings = await readSettings(file);
    expect(settings).toEqual({ ...DEFAULT_SETTINGS, webPort: 8040, workerPort: 8041 });
    expect(settings).not.toHaveProperty('someNewerKey');
    await writeSettings(file, { ...settings, otherDevices: true });
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ ...DEFAULT_SETTINGS, webPort: 8040, workerPort: 8041, otherDevices: true, someNewerKey: { nested: [1, 2] }, anotherOne: 'x' });
  });

  it('never override a setting this release knows, and a file that cannot be read adds nothing', async () => {
    await written({ otherDevices: false, startAtSignIn: 'maybe' } as unknown as Partial<DesktopSettings>);
    await writeSettings(file, { ...DEFAULT_SETTINGS, otherDevices: true });
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ ...DEFAULT_SETTINGS, otherDevices: true });
    await writeFile(file, 'not json');
    await writeSettings(file, DEFAULT_SETTINGS);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(DEFAULT_SETTINGS);
  });
});

describe('the retired key `network`', () => {
  const LEGACY = { webPort: 8040, workerPort: 8041, network: true } as unknown as Partial<DesktopSettings>;

  it('is not a setting of this release: a file that holds `network: true` opens nothing, and no key of that name is read', async () => {
    await written(LEGACY);
    const settings = await readSettings(file);
    expect(settings.otherDevices).toBe(false);
    expect(settings).not.toHaveProperty('network');
    expect(DEFAULT_SETTINGS).not.toHaveProperty('network');
  });

  it('is kept in the file as a key this release does not know, and never turns into the new one', async () => {
    await written(LEGACY);
    await writeSettings(file, { ...(await readSettings(file)), startAtSignIn: true });
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ ...DEFAULT_SETTINGS, webPort: 8040, workerPort: 8041, startAtSignIn: true, otherDevices: false, network: true });
  });

  it('does not read `otherDevices` from anything but true or false', async () => {
    for (const value of ['true', 1, null, [], {}]) {
      await written({ otherDevices: value } as unknown as Partial<DesktopSettings>);
      expect((await readSettings(file)).otherDevices, JSON.stringify(value)).toBe(false);
    }
  });
});
