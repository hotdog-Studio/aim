// The e2e suite's node side outside Cypress (R182): every path a spec hands a `cy.task` resolves
// against the repo root and must stay under e2e/. Vitest runs this file in the web project
// (vitest.config.ts lifts the default exclude of cypress/ there); the Cypress specs are *.cy.ts.
import { chmod, mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { e2eTasks } from './tasks.ts';
import type { DropCard, DropFile, E2eTasks } from './tasks.ts';

let repoRoot: string;

beforeEach(async () => {
  repoRoot = await mkdtemp(path.join(tmpdir(), 'aim-e2e-tasks-'));
});
afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true });
});

describe('cy.task paths (R182)', () => {
  it.each(['../x', '/abs', 'e2e/../apps'])('refuses %s, which leaves e2e/', async (p) => {
    await expect(e2eTasks(repoRoot, '').readTree(p)).rejects.toThrow('cy.task paths stay under e2e/');
  });

  it('answers for a path under e2e/', async () => {
    await expect(e2eTasks(repoRoot, '').exists('e2e/import/x')).resolves.toBe(false);
  });
});

describe('the drop folder (flow 9, R291)', () => {
  /** The fixture cards' mtime: whole seconds, so a copy that keeps it compares equal. */
  const OCT_23 = new Date('2026-10-23T10:00:00Z');
  const OCT_24 = new Date('2026-10-24T10:00:00Z');
  let tasks: E2eTasks;
  let drop: string;

  /** A file of fixture card `card` at `relpath`, with `mtime`. */
  async function cardFile(card: string, relpath: string, mtime: Date): Promise<void> {
    const file = path.join(repoRoot, 'test', 'fixtures', 'cards', card, ...relpath.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, relpath);
    await utimes(file, mtime, mtime);
  }

  const mtimeOf = async (...segments: string[]): Promise<number> => (await stat(path.join(drop, ...segments))).mtimeMs;

  beforeEach(async () => {
    await cardFile('nodcim', 'REC001.MP4', OCT_23);
    await cardFile('second-camera', 'DCIM/100DJI/DJI_0001.JPG', OCT_24);
    tasks = e2eTasks(repoRoot, '');
    drop = path.join(repoRoot, 'e2e', 'drop');
  });

  it('copies a fixture card into e2e/drop/<folder> whole, leaving nothing staged beside it', async () => {
    await expect(tasks.dropCard({ name: 'nodcim', folder: 'phone' })).resolves.toBeNull();
    expect(await readdir(drop)).toEqual(['phone']);
    expect(await tasks.readTree('e2e/drop')).toEqual(['phone/REC001.MP4']);
  });

  it('puts the .aim-ready marker beside the files of a marked card, in the same rename', async () => {
    await tasks.dropCard({ name: 'nodcim', folder: 'phone', marked: true });
    expect({ tree: await tasks.readTree('e2e/drop'), top: await readdir(drop) }).toEqual({ tree: ['phone/.aim-ready', 'phone/REC001.MP4'], top: ['phone'] });
  });

  it("keeps the card's mtimes, the dedupe key", async () => {
    await tasks.dropCard({ name: 'nodcim', folder: 'phone' });
    expect(await mtimeOf('phone', 'REC001.MP4')).toBe(OCT_23.getTime());
  });

  it('refuses a folder that is there already', async () => {
    await tasks.dropCard({ name: 'nodcim', folder: 'phone' });
    await expect(tasks.dropCard({ name: 'nodcim', folder: 'phone' })).rejects.toThrow('e2e/drop/phone is there already');
  });

  it.each<DropCard>([
    { name: '../nodcim', folder: 'phone' },
    { name: '.hidden', folder: 'phone' },
    { name: 'nodcim', folder: '../import' },
    { name: 'nodcim', folder: 'a/b' },
    { name: 'nodcim', folder: '' },
  ])('refuses card $name into folder "$folder"', async (card) => {
    await expect(tasks.dropCard(card)).rejects.toThrow('is letters, digits');
  });

  it('copies one file of a card into a folder under another name, its mtime kept', async () => {
    await tasks.dropCard({ name: 'nodcim', folder: 'phone' });
    await tasks.dropFile({ name: 'second-camera', relpath: 'DCIM/100DJI/DJI_0001.JPG', folder: 'phone', as: 'DJI_0001.JPG' });
    expect(await tasks.readTree('e2e/drop')).toEqual(['phone/DJI_0001.JPG', 'phone/REC001.MP4']);
    expect(await mtimeOf('phone', 'DJI_0001.JPG')).toBe(OCT_24.getTime());
  });

  it('brings a folder not there yet in whole with the file, its subfolders too', async () => {
    await tasks.dropFile({ name: 'second-camera', relpath: 'DCIM/100DJI/DJI_0001.JPG', folder: 'tablet', as: 'sub/DJI_0001.JPG' });
    expect(await readdir(drop)).toEqual(['tablet']);
    expect(await tasks.readTree('e2e/drop')).toEqual(['tablet/sub/DJI_0001.JPG']);
  });

  it('adds a new subfolder to a folder already there', async () => {
    await tasks.dropCard({ name: 'nodcim', folder: 'phone' });
    await tasks.dropFile({ name: 'second-camera', relpath: 'DCIM/100DJI/DJI_0001.JPG', folder: 'phone', as: 'sub/DJI_0001.JPG' });
    expect(await tasks.readTree('e2e/drop')).toEqual(['phone/REC001.MP4', 'phone/sub/DJI_0001.JPG']);
  });

  it('replaces a file already there, its mtime kept', async () => {
    await tasks.dropFile({ name: 'nodcim', relpath: 'REC001.MP4', folder: '' });
    await tasks.dropFile({ name: 'second-camera', relpath: 'DCIM/100DJI/DJI_0001.JPG', folder: '', as: 'REC001.MP4' });
    expect(await readdir(drop)).toEqual(['REC001.MP4']);
    expect(await mtimeOf('REC001.MP4')).toBe(OCT_24.getTime());
  });

  it("copies a file to the drop folder's top level for folder '', under its relpath by default", async () => {
    await tasks.dropFile({ name: 'nodcim', relpath: 'REC001.MP4', folder: '' });
    expect(await readdir(drop)).toEqual(['REC001.MP4']);
  });

  it.each<DropFile>([
    { name: 'nodcim', relpath: '../second-camera/DCIM/100DJI/DJI_0001.JPG', folder: 'phone' },
    { name: 'nodcim', relpath: 'REC001.MP4', folder: 'phone', as: '../REC001.MP4' },
    { name: 'nodcim', relpath: 'REC001.MP4', folder: '', as: '../import/REC001.MP4' },
  ])('refuses a file that leaves its card or its folder: $relpath as $as', async (file) => {
    await expect(tasks.dropFile(file)).rejects.toThrow('must name something inside');
  });

  it('removes one folder and leaves the rest', async () => {
    await tasks.dropCard({ name: 'nodcim', folder: 'phone' });
    await tasks.dropCard({ name: 'nodcim', folder: 'tablet' });
    await expect(tasks.dropRemove({ folder: 'phone' })).resolves.toBeNull();
    expect(await readdir(drop)).toEqual(['tablet']);
  });

  it('never removes the drop folder itself', async () => {
    await expect(tasks.dropRemove({ folder: '' })).rejects.toThrow('is letters, digits');
  });

  it("empties the drop folder and keeps it: the stack's bind holds it", async () => {
    await tasks.dropCard({ name: 'nodcim', folder: 'phone' });
    await tasks.dropFile({ name: 'nodcim', relpath: 'REC001.MP4', folder: '' });
    await expect(tasks.dropClear()).resolves.toBeNull();
    expect(await readdir(drop)).toEqual([]);
  });

  // A permission bit means nothing to root or on Windows; the Linux lane runs this as the unprivileged user.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'asks the stack to remove what the worker wrote there and the runner may not (the done folder)',
    async () => {
      await mkdir(path.join(drop, '.aim-done', 'phone'), { recursive: true });
      await writeFile(path.join(drop, '.aim-done', 'phone', 'REC001.MP4'), 'x');
      await tasks.dropCard({ name: 'nodcim', folder: 'other' });
      await chmod(path.join(drop, '.aim-done', 'phone'), 0o555);
      const asked: string[] = [];
      const clearing = e2eTasks(repoRoot, '', (name) => Promise.resolve(asked.push(name)));
      try {
        await expect(clearing.dropClear()).resolves.toBeNull();
        expect(asked).toEqual(['.aim-done']);
        expect(await readdir(drop)).toEqual(['.aim-done']);
      } finally {
        await chmod(path.join(drop, '.aim-done', 'phone'), 0o755);
      }
    },
  );

  it('has nothing to empty when there is no drop folder', async () => {
    await expect(tasks.dropClear()).resolves.toBeNull();
  });
});

describe('readTree order (SW-A-10)', () => {
  it('lists the files by code point: capitals before lower case, as the specs write their expected lists', async () => {
    const root = path.join(repoRoot, 'e2e', 'import', 'order');
    await mkdir(path.join(root, 'b'), { recursive: true });
    await Promise.all(['a.txt', 'B.txt', 'b/z.txt', 'b/A.txt', '2026.txt'].map((name) => writeFile(path.join(root, name), '')));
    expect(await e2eTasks(repoRoot, '').readTree('e2e/import/order')).toEqual([
      '2026.txt',
      'B.txt',
      'a.txt',
      'b/A.txt',
      'b/z.txt',
    ]);
  });
});
