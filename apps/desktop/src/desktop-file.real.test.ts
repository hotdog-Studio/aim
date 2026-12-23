import { rename as renameFile } from 'node:fs/promises';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { nodeEntryFs, nodeEntrySyncFs, writeAtomically, writeAtomicallySync } from './desktop-file.ts';
import type { AtomicIo, AtomicSyncIo } from './desktop-file.ts';

// The real file system in a temporary folder (forward slashes, which both systems accept). The cases that need a failing system call give `writeAtomically` a
// file system of their own that does the real work and then fails where the case says.
const folders: string[] = [];
const temporary = (): string => {
  const folder = mkdtempSync(`${tmpdir()}/aim-desktop-file-`).replaceAll('\\', '/');
  folders.push(folder);
  return folder;
};
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const names = (folder: string): string[] => readdirSync(folder).toSorted();

/** The real calls an atomic write makes, with the one a case breaks replaced. */
function realIo(broken: Partial<AtomicIo>): AtomicIo {
  return {
    writeFile: (file, data) => Promise.resolve(writeFileSync(file, data)),
    move: (from, to) => renameFile(from, to),
    wait: () => Promise.resolve(),
    rm: (file) => Promise.resolve(rmSync(file, { force: true })),
    ...broken,
  };
}

describe('writing a file whole or not at all', () => {
  it('writes over a file that is there, and leaves only that file in the folder', async () => {
    const folder = temporary();
    const file = `${folder}/io.github.hotdog-studio.aim.desktop`;
    writeFileSync(file, 'old text');
    await nodeEntryFs.write(file, 'new text\n');
    expect(readFileSync(file, 'utf8')).toBe('new text\n');
    expect(names(folder)).toEqual(['io.github.hotdog-studio.aim.desktop']);
  });

  it('a write that fails after part of the text is on disk leaves the old text whole and no temporary file', async () => {
    const folder = temporary();
    const file = `${folder}/io.github.hotdog-studio.aim.desktop`;
    writeFileSync(file, 'old text');
    const seen: string[] = [];
    const io = realIo({
      writeFile: (target, data) => {
        seen.push(target);
        writeFileSync(target, String(data).slice(0, 4));
        return Promise.reject(new Error('no space left'));
      },
    });
    await expect(writeAtomically(file, 'a complete new text', io)).rejects.toThrow('no space left');
    expect(readFileSync(file, 'utf8')).toBe('old text');
    expect(names(folder)).toEqual(['io.github.hotdog-studio.aim.desktop']);
    // The part was written to a file of another name, and that name never ends in .desktop, so no menu scanner reads it.
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toBe(file);
    expect(seen[0]).not.toMatch(/\.desktop$/);
  });

  it('a rename that fails leaves the old text whole and removes the temporary file', async () => {
    const folder = temporary();
    const file = `${folder}/io.github.hotdog-studio.aim.desktop`;
    writeFileSync(file, 'old text');
    const io = realIo({ move: () => Promise.reject(new Error('refused')) });
    await expect(writeAtomically(file, 'new text', io)).rejects.toThrow('refused');
    expect(readFileSync(file, 'utf8')).toBe('old text');
    expect(names(folder)).toEqual(['io.github.hotdog-studio.aim.desktop']);
  });

  it('a rename that is refused for a moment (EPERM) is tried again, and the entry lands whole', async () => {
    const folder = temporary();
    const file = `${folder}/io.github.hotdog-studio.aim.desktop`;
    writeFileSync(file, 'old text');
    const refusal = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    const waits: number[] = [];
    let tries = 0;
    const io = realIo({
      move: (from, to) => {
        tries++;
        return tries === 1 ? Promise.reject(refusal) : renameFile(from, to);
      },
      wait: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    });
    await writeAtomically(file, 'new text', io);
    expect(tries).toBe(2);
    expect(waits).toEqual([20]);
    expect(readFileSync(file, 'utf8')).toBe('new text');
    expect(names(folder)).toEqual(['io.github.hotdog-studio.aim.desktop']);
  });

  it('a write to a folder that is not there fails and creates nothing', async () => {
    const folder = temporary();
    await expect(nodeEntryFs.write(`${folder}/missing/x.desktop`, 'text')).rejects.toThrow();
    expect(names(folder)).toEqual([]);
  });
});

describe('copying a file whole or not at all', () => {
  it('copies the bytes of a picture exactly, over a file that is there', async () => {
    const folder = temporary();
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80]);
    writeFileSync(`${folder}/from.png`, bytes);
    writeFileSync(`${folder}/to.png`, 'old');
    await nodeEntryFs.copy(`${folder}/from.png`, `${folder}/to.png`);
    expect(readFileSync(`${folder}/to.png`).equals(bytes)).toBe(true);
    expect(names(folder)).toEqual(['from.png', 'to.png']);
  });

  it('a source that is not there fails and leaves the old file whole', async () => {
    const folder = temporary();
    writeFileSync(`${folder}/to.png`, 'old');
    await expect(nodeEntryFs.copy(`${folder}/none.png`, `${folder}/to.png`)).rejects.toThrow();
    expect(readFileSync(`${folder}/to.png`, 'utf8')).toBe('old');
    expect(names(folder)).toEqual(['to.png']);
  });

  it('a write that fails part-way leaves the old bytes whole and no temporary file', async () => {
    const folder = temporary();
    writeFileSync(`${folder}/to.png`, 'old');
    const io = realIo({
      writeFile: (target, data) => {
        writeFileSync(target, data.slice(0, 2));
        return Promise.reject(new Error('disk full'));
      },
    });
    await expect(writeAtomically(`${folder}/to.png`, Buffer.from('a complete picture'), io)).rejects.toThrow('disk full');
    expect(readFileSync(`${folder}/to.png`, 'utf8')).toBe('old');
    expect(names(folder)).toEqual(['to.png']);
  });
});

describe('the names in a folder', () => {
  it('lists every name in it, and a folder that is not there as nothing', async () => {
    const folder = temporary();
    mkdirSync(`${folder}/applications`);
    writeFileSync(`${folder}/applications/a.desktop`, 'x');
    writeFileSync(`${folder}/applications/b.txt`, 'x');
    expect((await nodeEntryFs.list(`${folder}/applications`)).toSorted()).toEqual(['a.desktop', 'b.txt']);
    await expect(nodeEntryFs.list(`${folder}/none`)).resolves.toEqual([]);
  });

  it('fails for a path that is a file, not a folder', async () => {
    const folder = temporary();
    writeFileSync(`${folder}/file`, 'x');
    await expect(nodeEntryFs.list(`${folder}/file`)).rejects.toThrow();
  });
});

describe('the synchronous reads and writes of a re-point', () => {
  it('reads a file that is there, and a file that is not there as nothing', () => {
    const folder = temporary();
    writeFileSync(`${folder}/a.desktop`, 'text\n');
    expect(nodeEntrySyncFs.read(`${folder}/a.desktop`)).toBe('text\n');
    expect(nodeEntrySyncFs.read(`${folder}/none.desktop`)).toBeUndefined();
  });

  it('a read that fails for another reason throws it', () => {
    const folder = temporary();
    expect(() => nodeEntrySyncFs.read(folder)).toThrow();
  });

  it('writes over a file that is there, and leaves only that file in the folder', () => {
    const folder = temporary();
    const file = `${folder}/a.desktop`;
    writeFileSync(file, 'old text\n');
    nodeEntrySyncFs.write(file, 'new text\n');
    expect(readFileSync(file, 'utf8')).toBe('new text\n');
    expect(names(folder)).toEqual(['a.desktop']);
  });

  it('a write that fails after part of the text is on disk leaves the old text whole and no temporary file', () => {
    const folder = temporary();
    const file = `${folder}/a.desktop`;
    writeFileSync(file, 'old text\n');
    const io: AtomicSyncIo = {
      writeFile: (target, data) => {
        writeFileSync(target, String(data).slice(0, 3));
        throw new Error('ENOSPC: no space left on device');
      },
      move: renameSync,
      rm: (target) => rmSync(target, { force: true }),
    };
    expect(() => writeAtomicallySync(file, 'new text\n', io)).toThrow('ENOSPC');
    expect(readFileSync(file, 'utf8')).toBe('old text\n');
    expect(names(folder)).toEqual(['a.desktop']);
  });

  it('a rename that fails leaves the old text whole and removes the temporary file', () => {
    const folder = temporary();
    const file = `${folder}/a.desktop`;
    writeFileSync(file, 'old text\n');
    const io: AtomicSyncIo = {
      writeFile: (target, data) => writeFileSync(target, data),
      move: () => {
        throw new Error('EROFS: read-only file system');
      },
      rm: (target) => rmSync(target, { force: true }),
    };
    expect(() => writeAtomicallySync(file, 'new text\n', io)).toThrow('EROFS');
    expect(readFileSync(file, 'utf8')).toBe('old text\n');
    expect(names(folder)).toEqual(['a.desktop']);
  });

  it('a write to a folder that is not there fails and creates nothing', () => {
    const folder = temporary();
    expect(() => nodeEntrySyncFs.write(`${folder}/missing/x.desktop`, 'text')).toThrow();
    expect(names(folder)).toEqual([]);
  });
});
