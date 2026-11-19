import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, readSettings, writeSettings } from './settings.ts';
import type { DesktopSettings, SettingsIo } from './settings.ts';

let folder: string;
let file: string;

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
    expect(DEFAULT_SETTINGS).toEqual({ webPort: 8000, workerPort: 8001, startAtSignIn: false, openOnCard: true, network: false, trayHintShown: false });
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
    const settings = { webPort: 8010, workerPort: 8011, startAtSignIn: true, openOnCard: false, network: true, trayHintShown: true };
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

  it('a switch that is not true or false gives that switch its default', async () => {
    await written({ startAtSignIn: 'yes', openOnCard: 0, network: true } as unknown as Partial<DesktopSettings>);
    expect(await readSettings(file)).toEqual({ ...DEFAULT_SETTINGS, network: true });
  });

  it('a file that cannot be read for another reason than being absent gives the defaults and says so by not throwing', async () => {
    const io: SettingsIo = {
      readFile: () => Promise.reject(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })),
      writeFile: () => Promise.resolve(),
      rename: () => Promise.reject(new Error('EACCES')),
      mkdir: () => Promise.resolve(),
      rm: () => Promise.resolve(),
    };
    expect(await readSettings(file, io)).toEqual(DEFAULT_SETTINGS);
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
    await writeSettings(file, { ...DEFAULT_SETTINGS, network: true });
    expect((await readSettings(file)).network).toBe(true);
  });

  it('writes to a temporary file and renames it, so a reader never sees half a file', async () => {
    const calls: string[] = [];
    const io: SettingsIo = {
      readFile: () => Promise.reject(new Error('unused')),
      mkdir: (dir) => {
        calls.push(`mkdir ${dir}`);
        return Promise.resolve();
      },
      writeFile: (target, text) => {
        calls.push(`write ${target}`);
        expect(JSON.parse(text)).toEqual(DEFAULT_SETTINGS);
        return Promise.resolve();
      },
      rename: (from, to) => {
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
    await writeSettings(file, { ...DEFAULT_SETTINGS, network: true });
    const removed: string[] = [];
    const io: SettingsIo = {
      readFile: () => Promise.reject(new Error('unused')),
      mkdir: () => Promise.resolve(),
      writeFile: () => Promise.resolve(),
      rename: () => Promise.reject(new Error('EBUSY')),
      rm: (target) => {
        removed.push(target);
        return Promise.resolve();
      },
    };
    await expect(writeSettings(file, DEFAULT_SETTINGS, io)).rejects.toThrow('EBUSY');
    expect(removed).toHaveLength(1);
    expect((await readSettings(file)).network).toBe(true);
  });
});
