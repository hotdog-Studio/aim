// writeSettings against a refused rename, a failing write, a read that is refused, and two spellings of one path (Task 217, fix round 2).
// settings.test.ts has the rest. The file system is real; the calls that must fail are replaced.
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, queueKey, readSettings, writeSettings } from './settings.ts';
import type { DesktopSettings, SettingsIo } from './settings.ts';

let folder: string;
let file: string;

beforeEach(async () => {
  folder = await mkdtemp(path.join(tmpdir(), 'aim-desktop-write-'));
  file = path.join(folder, 'AIM', 'desktop.json');
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

/** What the file system answers for a file that is not there. */
const absentError = (): Error => Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
/** What it answers while a scanner holds the file. */
const busyError = (code = 'EBUSY'): Error => Object.assign(new Error(`${code}: held`), { code });
/** The file system itself, with some calls replaced; the wait is skipped. */
const fsIo = (over: Partial<SettingsIo> = {}): SettingsIo => ({
  readFile: (target) => readFile(target, 'utf8'),
  writeFile: (target, text) => writeFile(target, text, 'utf8'),
  move: (from, to) => rename(from, to),
  mkdir: async (target) => {
    await mkdir(target, { recursive: true });
  },
  rm: (target) => rm(target, { force: true }),
  wait: () => Promise.resolve(),
  ...over,
});
/** A file holding `settings` as the file system has it, with a key of a later release beside them. */
const written = async (settings: Record<string, unknown>): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(settings));
};
/** An io that records the waits it was asked for. */
const recording = (over: Partial<SettingsIo> = {}): { io: SettingsIo; waits: number[] } => {
  const waits: number[] = [];
  const io = fsIo({
    wait: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
    ...over,
  });
  return { io, waits };
};

describe('writeSettings: a refused rename (a scanner holds the file), retried as the worker retries it', () => {
  it('lands the file when the rename is refused once and then allowed, after the schedule\'s 20 ms through the injected wait', async () => {
    let moves = 0;
    const { io, waits } = recording({ move: (from, to) => (++moves === 1 ? Promise.reject(busyError()) : rename(from, to)) });
    await writeSettings(file, { ...DEFAULT_SETTINGS, otherDevices: true }, io);
    expect(moves).toBe(2);
    expect(waits).toEqual([20]);
    expect((await readSettings(file)).otherDevices).toBe(true);
    expect(await readdir(path.dirname(file))).toEqual(['desktop.json']);
  });

  it.each(['EPERM', 'EBUSY', 'EACCES'])('retries %s', async (code) => {
    let moves = 0;
    const { io } = recording({ move: (from, to) => (++moves <= 2 ? Promise.reject(busyError(code)) : rename(from, to)) });
    await writeSettings(file, DEFAULT_SETTINGS, io);
    expect(moves).toBe(3);
  });

  it('refused past the schedule, fails with the refusal, removes its temporary file and leaves the settings file as it was', async () => {
    await writeSettings(file, { ...DEFAULT_SETTINGS, webPort: 8050, workerPort: 8051 });
    const { io, waits } = recording({ move: () => Promise.reject(busyError('EPERM')) });
    await expect(writeSettings(file, { ...DEFAULT_SETTINGS, otherDevices: true }, io)).rejects.toThrow('EPERM: held');
    expect(waits).toEqual([20, 40, 80, 160, 320, 400]);
    expect(await readdir(path.dirname(file))).toEqual(['desktop.json']);
    expect(await readSettings(file)).toEqual({ ...DEFAULT_SETTINGS, webPort: 8050, workerPort: 8051 });
  });

  it('a code outside the list fails at once, with no wait', async () => {
    const { io, waits } = recording({ move: () => Promise.reject(busyError('ENOSPC')) });
    await expect(writeSettings(file, DEFAULT_SETTINGS, io)).rejects.toThrow('ENOSPC');
    expect(waits).toEqual([]);
    expect(await readdir(path.dirname(file))).toEqual([]);
  });
});

describe('writeSettings: a temporary file whose write fails', () => {
  it('is removed, and the error is the write\'s', async () => {
    const io = fsIo({
      writeFile: async (target, text) => {
        await writeFile(target, text.slice(0, 5), 'utf8');
        throw busyError('ENOSPC');
      },
    });
    await expect(writeSettings(file, DEFAULT_SETTINGS, io)).rejects.toThrow('ENOSPC');
    expect(await readdir(path.dirname(file))).toEqual([]);
  });

  it('leaves an earlier settings file untouched', async () => {
    await writeSettings(file, { ...DEFAULT_SETTINGS, otherDevices: true });
    const io = fsIo({ writeFile: () => Promise.reject(new Error('EIO')) });
    await expect(writeSettings(file, DEFAULT_SETTINGS, io)).rejects.toThrow('EIO');
    expect(await readdir(path.dirname(file))).toEqual(['desktop.json']);
    expect((await readSettings(file)).otherDevices).toBe(true);
  });
});

describe('writeSettings: the read of the file as it is, to keep a later release\'s keys', () => {
  const withNewerKey = (): Promise<void> => written({ webPort: 8060, workerPort: 8061, newerKey: 7 });

  it('is retried on the same schedule, and the keys are kept when a later read works', async () => {
    await withNewerKey();
    let reads = 0;
    const { io, waits } = recording({ readFile: (target) => (++reads <= 2 ? Promise.reject(busyError('EPERM')) : readFile(target, 'utf8')) });
    await writeSettings(file, { ...DEFAULT_SETTINGS, webPort: 8060, workerPort: 8061, otherDevices: true }, io);
    expect(waits).toEqual([20, 40]);
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ newerKey: 7, otherDevices: true });
  });

  it('that still fails makes the write fail, and the file keeps its keys', async () => {
    await withNewerKey();
    const before = await readFile(file, 'utf8');
    const { io, waits } = recording({ readFile: () => Promise.reject(busyError('EBUSY')) });
    await expect(writeSettings(file, { ...DEFAULT_SETTINGS, otherDevices: true }, io)).rejects.toThrow('EBUSY');
    expect(waits).toEqual([20, 40, 80, 160, 320, 400]);
    expect(await readFile(file, 'utf8')).toBe(before);
    expect(await readdir(path.dirname(file))).toEqual(['desktop.json']);
  });

  it('with another error than a refusal or an absence fails the write at once, leaving no temporary file', async () => {
    await mkdir(file, { recursive: true });
    const { io, waits } = recording();
    await expect(writeSettings(file, DEFAULT_SETTINGS, io)).rejects.toThrow();
    expect(waits).toEqual([]);
    expect((await readdir(path.dirname(file))).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('of a file that is not there, or is not valid JSON, or is not an object, is written over', async () => {
    await writeSettings(file, DEFAULT_SETTINGS);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(DEFAULT_SETTINGS);
    for (const text of ['', 'not json', '[1]', 'null']) {
      await writeFile(file, text);
      await writeSettings(file, { ...DEFAULT_SETTINGS, otherDevices: true } satisfies DesktopSettings);
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ ...DEFAULT_SETTINGS, otherDevices: true });
    }
  });
});

describe('writeSettings: one queue for one file, whatever its spelling', () => {
  it('keys by the resolved path, so a relative and an absolute spelling of one file share a queue', () => {
    expect(queueKey('desktop.json')).toBe(queueKey(path.resolve('desktop.json')));
    expect(queueKey('a/../b/desktop.json')).toBe(queueKey('b/desktop.json'));
  });

  it('on a Windows path, letter case and the kind of slash do not make a second queue; on a POSIX one the case does (that file system tells them apart)', () => {
    const win = (target: string): string => queueKey(target, path.win32.resolve);
    expect(win(String.raw`C:\Data\AIM\desktop.json`)).toBe(win(String.raw`c:\data\aim\..\AIM\DESKTOP.json`));
    expect(win('C:/Data/AIM/desktop.json')).toBe(win(String.raw`c:\data\aim\desktop.json`));
    expect(win(String.raw`\\Server\Share\a.json`)).toBe(win(String.raw`\\server\share\A.json`));
    const posix = (target: string): string => queueKey(target, path.posix.resolve);
    expect(posix('/data/aim/Desktop.json')).not.toBe(posix('/data/aim/desktop.json'));
  });

  it('a second spelling of the same file waits for the first write', async () => {
    const events: string[] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const io = fsIo({
      readFile: () => Promise.reject(absentError()),
      mkdir: () => Promise.resolve(),
      writeFile: async (target) => {
        events.push(`write ${path.basename(target)}`);
        if (events.length === 1) await held;
      },
      move: (from) => {
        events.push(`move ${path.basename(from)}`);
        return Promise.resolve();
      },
    });
    const relative = path.join('queue-test', 'desktop.json');
    const first = writeSettings(relative, DEFAULT_SETTINGS, io);
    const second = writeSettings(path.resolve(relative), { ...DEFAULT_SETTINGS, otherDevices: true }, io);
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toHaveLength(1);
    release();
    await Promise.all([first, second]);
    expect(events.map((event) => event.split(' ')[0])).toEqual(['write', 'move', 'write', 'move']);
  });
});
