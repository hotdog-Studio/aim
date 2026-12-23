import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isExecutableFile, programOnPath } from './program-path.ts';

/** A finder over a fixed set of files: the ones in `executable` are accepted, every other asked file is not. */
const accepting = (executable: string[]) => vi.fn(async (file: string) => executable.includes(file));

describe('finding a program on PATH', () => {
  it('takes each PATH entry in order and returns the first file that is executable', async () => {
    const isExecutable = accepting(['/usr/bin/dbus-send', '/usr/local/bin/dbus-send']);
    const found = await programOnPath('dbus-send', { PATH: '/home/José Müller/bin:/usr/local/bin:/usr/bin' }, isExecutable);
    expect(found).toBe('/usr/local/bin/dbus-send');
  });

  it('keeps the order of PATH when a later entry also holds the program', async () => {
    const isExecutable = accepting(['/b/gdbus', '/a/gdbus']);
    expect(await programOnPath('gdbus', { PATH: '/a:/b' }, isExecutable)).toBe('/a/gdbus');
  });

  it('skips empty and relative entries: they are never asked', async () => {
    const isExecutable = accepting(['bin/gdbus', 'gdbus', './gdbus', '/usr/bin/gdbus']);
    const found = await programOnPath('gdbus', { PATH: ':bin:.::./:/usr/bin' }, isExecutable);
    expect(found).toBe('/usr/bin/gdbus');
    expect(isExecutable.mock.calls.map(([file]) => file)).toEqual(['/usr/bin/gdbus']);
  });

  it('is undefined when no entry holds it', async () => {
    const isExecutable = accepting([]);
    expect(await programOnPath('gdbus', { PATH: '/usr/local/bin:/usr/bin' }, isExecutable)).toBeUndefined();
    expect(isExecutable).toHaveBeenCalledTimes(2);
  });

  it('is undefined without a PATH or with an empty one, and asks nothing', async () => {
    const isExecutable = accepting(['/usr/bin/gdbus']);
    expect(await programOnPath('gdbus', {}, isExecutable)).toBeUndefined();
    expect(await programOnPath('gdbus', { PATH: '' }, isExecutable)).toBeUndefined();
    expect(isExecutable).not.toHaveBeenCalled();
  });

  it.each(['../bin/gdbus', 'bin/gdbus', '/usr/bin/gdbus', 'a/b', ''])('never looks up the name %j: it is not a bare program name', async (name) => {
    const isExecutable = accepting(['/usr/bin/gdbus', '/usr/bin/']);
    expect(await programOnPath(name, { PATH: '/usr/bin' }, isExecutable)).toBeUndefined();
    expect(isExecutable).not.toHaveBeenCalled();
  });

  it('counts a check that fails as a file that is not executable, and goes on to the next entry', async () => {
    const isExecutable = vi.fn(async (file: string) => {
      if (file === '/a/gdbus') throw new Error('the folder cannot be read');
      return file === '/b/gdbus';
    });
    expect(await programOnPath('gdbus', { PATH: '/a:/b' }, isExecutable)).toBe('/b/gdbus');
  });
});

const folders: string[] = [];

afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

describe.skipIf(process.platform !== 'linux')('the real check for an executable file (Linux only: mode bits)', () => {
  /** A folder of this test, with a file `name` of the given mode in it. */
  async function fileWithMode(name: string, mode: number): Promise<string> {
    const folder = await mkdtemp(path.join(tmpdir(), 'aim-program-path-'));
    folders.push(folder);
    const file = path.join(folder, name);
    await writeFile(file, '#!/bin/sh\n');
    await chmod(file, mode);
    return file;
  }

  it('accepts a regular file this user may execute', async () => {
    expect(await isExecutableFile(await fileWithMode('tool', 0o755))).toBe(true);
  });

  it('refuses a regular file with no execute bit', async () => {
    expect(await isExecutableFile(await fileWithMode('tool', 0o644))).toBe(false);
  });

  it('refuses a folder, whatever its mode, and a file that is not there', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'aim-program-path-'));
    folders.push(folder);
    await mkdir(path.join(folder, 'tool'));
    expect(await isExecutableFile(path.join(folder, 'tool'))).toBe(false);
    expect(await isExecutableFile(path.join(folder, 'missing'))).toBe(false);
  });

  it('finds a program in the first folder of PATH that holds an executable one, over real files', async () => {
    const plain = await fileWithMode('tool', 0o644);
    const runnable = await fileWithMode('tool', 0o700);
    const env = { PATH: `${path.dirname(plain)}:${path.dirname(runnable)}` };
    expect(await programOnPath('tool', env, isExecutableFile)).toBe(runnable);
  });
});
