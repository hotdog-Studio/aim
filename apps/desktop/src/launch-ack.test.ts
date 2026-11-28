// The running AIM's word to a launch that found the lock taken: an empty file named by the launch's id, made whole (written under a temporary name, then moved), and the old ones swept.
// The files' behaviour runs on an in-memory folder; one case runs on a real one.
import { mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ACK_FOLDER, ACK_STALE_MS, createAckFiles, launchIdOf, nodeAckIo } from './launch-ack.ts';
import type { AckIo } from './launch-ack.ts';

const ID = '123e4567-e89b-42d3-a456-426614174000';
const OTHER = '9b2f0c1e-5d7a-4c11-8f3e-0a1b2c3d4e5f';

/** A folder in memory: name to the time it was last changed; every call is recorded in `ops`. */
function memoryIo(initial: Record<string, number> = {}) {
  const files = new Map<string, number>(Object.entries(initial));
  const ops: string[] = [];
  const base = (file: string): string => path.basename(file);
  const io: AckIo = {
    mkdir: (folder) => {
      ops.push(`mkdir ${path.basename(folder)}`);
      return Promise.resolve();
    },
    writeFile: (file) => {
      ops.push(`write ${base(file)}`);
      files.set(base(file), 1_000_000);
      return Promise.resolve();
    },
    move: (from, to) => {
      ops.push(`move ${base(from)} ${base(to)}`);
      const time = files.get(base(from));
      if (time === undefined) return Promise.reject(new Error('no such file'));
      files.delete(base(from));
      files.set(base(to), time);
      return Promise.resolve();
    },
    list: () => Promise.resolve([...files.keys()]),
    modifiedMs: (file) => {
      const time = files.get(base(file));
      return time === undefined ? Promise.reject(new Error('no such file')) : Promise.resolve(time);
    },
    remove: (file) => {
      ops.push(`remove ${base(file)}`);
      files.delete(base(file));
      return Promise.resolve();
    },
    exists: (file) => files.has(base(file)),
  };
  return { io, files, ops };
}

describe('launchIdOf: only a UUID in the `aimLaunch` field is a launch id', () => {
  it('takes a UUID', () => {
    expect(launchIdOf({ aimLaunch: ID })).toBe(ID);
  });

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['a string', ID],
    ['a number', 7],
    ['an empty object', {}],
    ['a number as the id', { aimLaunch: 5 }],
    ['an empty id', { aimLaunch: '' }],
    ['a name that is no UUID', { aimLaunch: 'launch-1' }],
    ['a path', { aimLaunch: '../../evil' }],
    ['a UUID with a path after it', { aimLaunch: `${ID}/../x` }],
    ['a UUID with a line break after it', { aimLaunch: `${ID}\n` }],
    ['an array', [ID]],
  ])('ignores %s', (_what, data) => {
    expect(launchIdOf(data)).toBeUndefined();
  });

  it('ignores every other field of the data', () => {
    expect(launchIdOf({ other: ID, aimLaunch: ID, more: 1 })).toBe(ID);
    expect(launchIdOf({ other: ID })).toBeUndefined();
  });
});

describe('writing the ack', () => {
  const folder = path.join('data', ACK_FOLDER);

  it('writes an empty file under a temporary name and moves it to the id, in a folder it has made', async () => {
    const world = memoryIo();
    await createAckFiles(folder, world.io, () => 1_000_000).write(ID);
    expect(world.ops).toEqual(['mkdir launch-acks', `write ${ID}.tmp`, `move ${ID}.tmp ${ID}`]);
    expect([...world.files.keys()]).toEqual([ID]);
  });

  it('is found by the launch that asks for the id, and not by another', async () => {
    const world = memoryIo();
    const files = createAckFiles(folder, world.io, () => 1_000_000);
    await files.write(ID);
    expect(files.exists(ID)).toBe(true);
    expect(files.exists(OTHER)).toBe(false);
  });

  it('removes an ack that is there, and says nothing when it is not (or cannot be removed)', async () => {
    const world = memoryIo({ [ID]: 1 });
    const files = createAckFiles(folder, world.io, () => 1);
    await files.remove(ID);
    expect(files.exists(ID)).toBe(false);
    await files.remove(ID);
    const broken = createAckFiles(folder, { ...world.io, remove: () => Promise.reject(new Error('busy')) }, () => 1);
    await expect(broken.remove(ID)).resolves.toBeUndefined();
  });

  it('sweeps the acks older than a minute, and the half-written ones, and nothing else', async () => {
    const now = 10_000_000;
    const world = memoryIo({
      [OTHER]: now - ACK_STALE_MS - 1,
      '00000000-0000-4000-8000-000000000001.tmp': now - ACK_STALE_MS - 1,
      '00000000-0000-4000-8000-000000000002': now - ACK_STALE_MS + 5000,
      'notes.txt': now - ACK_STALE_MS * 100,
    });
    await createAckFiles(folder, world.io, () => now).write(ID);
    expect([...world.files.keys()].sort()).toEqual(['00000000-0000-4000-8000-000000000002', 'notes.txt', ID].sort());
  });

  it('sweeps before it writes, so the ack it makes is never one of the old ones', async () => {
    const now = 10_000_000;
    const world = memoryIo({ [OTHER]: now - ACK_STALE_MS * 2 });
    await createAckFiles(folder, world.io, () => now).write(ID);
    expect(world.ops.indexOf(`remove ${OTHER}`)).toBeLessThan(world.ops.indexOf(`write ${ID}.tmp`));
  });

  it('writes the ack even when the sweep fails (the folder cannot be listed, or a file cannot be looked at or removed)', async () => {
    const world = memoryIo({ [OTHER]: 1 });
    const files = createAckFiles(folder, { ...world.io, list: () => Promise.reject(new Error('no list')) }, () => 10_000_000);
    await files.write(ID);
    expect(world.files.has(ID)).toBe(true);
    const stubborn = memoryIo({ [OTHER]: 1 });
    await createAckFiles(folder, { ...stubborn.io, remove: () => Promise.reject(new Error('busy')) }, () => 10_000_000).write(ID);
    expect(stubborn.files.has(ID)).toBe(true);
    const unreadable = memoryIo({ [OTHER]: 1 });
    await createAckFiles(folder, { ...unreadable.io, modifiedMs: () => Promise.reject(new Error('gone')) }, () => 10_000_000).write(ID);
    expect(unreadable.files.has(ID)).toBe(true);
  });

  it('fails (for the caller to log) when the ack itself cannot be written', async () => {
    const world = memoryIo();
    const files = createAckFiles(folder, { ...world.io, writeFile: () => Promise.reject(new Error('disk full')) }, () => 1);
    await expect(files.write(ID)).rejects.toThrow('disk full');
  });
});

describe('on a real folder', () => {
  it('makes the file whole, finds it, sweeps an old one and removes its own', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'aim-ack-'));
    try {
      const folder = path.join(root, ACK_FOLDER);
      const files = createAckFiles(folder, nodeAckIo, () => Date.now());
      const old = path.join(folder, OTHER);
      await files.write('00000000-0000-4000-8000-0000000000aa');
      await writeFile(old, '');
      const past = new Date(Date.now() - 10 * ACK_STALE_MS);
      await utimes(old, past, past);
      await files.write(ID);
      expect((await readdir(folder)).sort()).toEqual(['00000000-0000-4000-8000-0000000000aa', ID].sort());
      expect((await stat(path.join(folder, ID))).size).toBe(0);
      expect(files.exists(ID)).toBe(true);
      await files.remove(ID);
      expect(files.exists(ID)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
