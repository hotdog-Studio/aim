// readSettings tells three cases apart (Task 217, fix round 3): absent, read but not usable, and could not be read. The file system is real;
// the calls that must fail are replaced.
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, SettingsReadError, readSettings } from './settings.ts';
import type { SettingsIo } from './settings.ts';

let folder: string;
let file: string;

beforeEach(async () => {
  folder = await mkdtemp(path.join(tmpdir(), 'aim-desktop-read-'));
  file = path.join(folder, 'AIM', 'desktop.json');
  await mkdir(path.dirname(file), { recursive: true });
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

const refusal = (code: string): Error => Object.assign(new Error(`${code}: held`), { code });
const GOOD = JSON.stringify({ webPort: 8070, workerPort: 8071, otherDevices: true, someNewerKey: 1 });

/** The file system itself with some calls replaced; `waits` collects the waits it was asked for. */
function io(over: Partial<SettingsIo> = {}): { io: SettingsIo; waits: number[]; moves: string[] } {
  const waits: number[] = [];
  const moves: string[] = [];
  return {
    waits,
    moves,
    io: {
      readFile: (target) => readFile(target, 'utf8'),
      writeFile: (target, text) => writeFile(target, text, 'utf8'),
      move: (from, to) => {
        moves.push(`${from} -> ${to}`);
        return rename(from, to);
      },
      mkdir: async (target) => {
        await mkdir(target, { recursive: true });
      },
      rm: (target) => rm(target, { force: true }),
      wait: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
      ...over,
    },
  };
}

describe('a file that could not be read is never taken for an unusable one', () => {
  it('a read refused twice and then allowed gives the real settings, and moves nothing', async () => {
    await writeFile(file, GOOD);
    let reads = 0;
    const world = io({ readFile: (target) => (++reads <= 2 ? Promise.reject(refusal('EBUSY')) : readFile(target, 'utf8')) });
    expect(await readSettings(file, world.io)).toEqual({ ...DEFAULT_SETTINGS, webPort: 8070, workerPort: 8071, otherDevices: true });
    expect(world.waits).toEqual([20, 40]);
    expect(world.moves).toEqual([]);
    expect(await readdir(path.dirname(file))).toEqual(['desktop.json']);
  });

  it.each(['EPERM', 'EBUSY', 'EACCES'])('a read refused for good with %s throws after the whole schedule, and leaves the file and the folder as they were', async (code) => {
    await writeFile(file, GOOD);
    const world = io({ readFile: () => Promise.reject(refusal(code)) });
    const error = await readSettings(file, world.io).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(SettingsReadError);
    expect((error as SettingsReadError).message).toContain(`${code}: held`);
    expect((error as SettingsReadError).file).toBe(file);
    expect(world.waits).toEqual([20, 40, 80, 160, 320, 400]);
    expect(world.moves).toEqual([]);
    expect(await readdir(path.dirname(file))).toEqual(['desktop.json']);
    expect(await readFile(file, 'utf8')).toBe(GOOD);
  });

  it('a folder in the file\'s place throws at once, with no wait, and no .bad', async () => {
    await mkdir(file);
    const world = io();
    await expect(readSettings(file, world.io)).rejects.toBeInstanceOf(SettingsReadError);
    expect(world.waits).toEqual([]);
    expect(world.moves).toEqual([]);
    expect(await readdir(path.dirname(file))).toEqual(['desktop.json']);
  });

  it('any other error of the read throws too, whatever its code', async () => {
    const world = io({ readFile: () => Promise.reject(new Error('something else')) });
    await expect(readSettings(file, world.io)).rejects.toThrow(SettingsReadError);
    expect(world.moves).toEqual([]);
  });
});

describe('the other two cases are as they were', () => {
  it('a file that is not there gives the defaults and is left so', async () => {
    const world = io();
    expect(await readSettings(file, world.io)).toEqual(DEFAULT_SETTINGS);
    expect(world.waits).toEqual([]);
    expect(await readdir(path.dirname(file))).toEqual([]);
  });

  it.each([['not JSON', 'this is not json'], ['empty', ''], ['a list', '[1]']])('a file that is %s gives the defaults and is kept beside as .bad', async (_name, text) => {
    await writeFile(file, text);
    expect(await readSettings(file, io().io)).toEqual(DEFAULT_SETTINGS);
    expect(await readFile(`${file}.bad`, 'utf8')).toBe(text);
    expect(await readdir(path.dirname(file))).toEqual(['desktop.json.bad']);
  });
});
