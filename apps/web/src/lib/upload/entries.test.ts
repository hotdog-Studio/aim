import { describe, expect, it } from 'vitest';
import { MAX_UPLOAD_FILES } from '@aim/core/upload';
import { filesFromDataTransfer, foldersUnsupported, pickedFromFiles, walkDirectoryHandle, walkDropped } from './entries.ts';
import type { DirectoryHandle, FileHandle } from './entries.ts';

type Entry = FileSystemEntry;

const fileEntry = (name: string, body = name): Entry => {
  const file = new File([body], name);
  return { isFile: true, isDirectory: false, name, file: (ok: (f: File) => void) => ok(file) } as unknown as Entry;
};

/** A directory whose reader hands `batches` out one per call, then empty batches for ever (readEntries is paged). */
const dirEntry = (name: string, ...batches: Entry[][]): Entry => {
  return {
    isFile: false,
    isDirectory: true,
    name,
    createReader: () => {
      let next = 0;
      return { readEntries: (ok: (e: Entry[]) => void) => ok(batches[next++] ?? []) };
    },
  } as unknown as Entry;
};

/** A DataTransferItemList-like list of the items given: an entry-backed item, or a bare file. */
function listOf(...items: Array<Entry | File>): DataTransferItemList {
  const made = items.map((item) => ({
    kind: 'file',
    getAsFile: (): File | null => (item instanceof File ? item : null),
    webkitGetAsEntry: (): Entry | null => (item instanceof File ? null : item),
  }));
  return Object.assign(made, { length: made.length }) as unknown as DataTransferItemList;
}

const pathsOf = async (list: DataTransferItemList): Promise<string[]> => (await filesFromDataTransfer(list)).map((p) => p.relpath);

describe('filesFromDataTransfer', () => {
  it('walks a dropped folder into relpaths below its name, in the order it reads, across nested folders', async () => {
    const trip = dirEntry(
      'Trip',
      [fileEntry('a.jpg'), dirEntry('100CANON', [fileEntry('b.cr3'), fileEntry('c.cr3')])],
      [fileEntry('z.mov')],
    );
    const picked = await filesFromDataTransfer(listOf(trip));
    expect(picked.map((p) => p.relpath)).toEqual(['Trip/a.jpg', 'Trip/100CANON/b.cr3', 'Trip/100CANON/c.cr3', 'Trip/z.mov']);
    expect(picked[1]!.file.name).toBe('b.cr3');
  });

  it('reads a folder until a batch is empty, however many batches come first', async () => {
    const big = dirEntry('Big', [fileEntry('1.jpg')], [fileEntry('2.jpg')], [fileEntry('3.jpg')]);
    expect(await pathsOf(listOf(big))).toEqual(['Big/1.jpg', 'Big/2.jpg', 'Big/3.jpg']);
  });

  it('skips hidden files and folders, and takes plain dropped files by their names', async () => {
    const dir = dirEntry('Card', [fileEntry('.DS_Store'), dirEntry('.Trashes', [fileEntry('x.jpg')]), fileEntry('ok.jpg')]);
    const loose = new File(['p'], 'IMG_0001.JPG');
    expect(await pathsOf(listOf(dir, loose, fileEntry('.hidden.jpg'), fileEntry('IMG_0002.JPG')))).toEqual([
      'Card/ok.jpg',
      'IMG_0001.JPG',
      'IMG_0002.JPG',
    ]);
  });

  it('ignores an item that is not a file', async () => {
    const list = Object.assign([{ kind: 'string', getAsFile: () => null, webkitGetAsEntry: () => null }], { length: 1 });
    expect(await filesFromDataTransfer(list as unknown as DataTransferItemList)).toEqual([]);
  });

  it('without the entry API takes plain files and leaves a folder-like file out (R669)', async () => {
    const photo = new File(['photo bytes'], 'a.jpg', { type: 'image/jpeg' });
    const raw = new File(['r'.repeat(5000)], 'b.cr3');
    const folder = new File([], 'Trip');
    const bare = [photo, raw, folder].map((f) => ({ kind: 'file', getAsFile: () => f }));
    const list = Object.assign(bare, { length: bare.length }) as unknown as DataTransferItemList;
    expect((await filesFromDataTransfer(list)).map((p) => p.relpath)).toEqual(['a.jpg', 'b.cr3']);
    expect(foldersUnsupported(list)).toBe(true);
    expect(foldersUnsupported(listOf(photo, dirEntry('Trip')))).toBe(false);
    expect(foldersUnsupported(Object.assign([bare[0]], { length: 1 }) as unknown as DataTransferItemList)).toBe(false);
  });
});

describe('pickedFromFiles', () => {
  it("gives a folder input's webkitRelativePath, else the name", () => {
    const inFolder = new File(['x'], 'a.jpg');
    Object.defineProperty(inFolder, 'webkitRelativePath', { value: 'DCIM/a.jpg' });
    const picked = pickedFromFiles([inFolder, new File(['y'], 'b.jpg')]);
    expect(picked.map((p) => p.relpath)).toEqual(['DCIM/a.jpg', 'b.jpg']);
    expect(picked[0]!.file).toBe(inFolder);
  });
});

describe('walkDropped', () => {
  const badFile = (name: string): Entry =>
    ({ isFile: true, isDirectory: false, name, file: (_ok: unknown, fail: (e: Error) => void) => fail(new Error('NotReadable')) }) as unknown as Entry;
  const badDir = (name: string): Entry =>
    ({
      isFile: false,
      isDirectory: true,
      name,
      createReader: () => ({ readEntries: (_ok: unknown, fail: (e: Error) => void) => fail(new Error('NotReadable')) }),
    }) as unknown as Entry;

  it('leaves out an entry it cannot read and counts it, keeping the rest', async () => {
    const trip = dirEntry('Trip', [fileEntry('a.jpg'), badFile('b.jpg'), badDir('Sub'), fileEntry('c.jpg')]);
    const found = await walkDropped(listOf(trip));
    expect(found.files.map((p) => p.relpath)).toEqual(['Trip/a.jpg', 'Trip/c.jpg']);
    expect(found.unreadable).toBe(2);
  });

  it('keeps the entries a reader gave before it failed', async () => {
    let calls = 0;
    const flaky = {
      isFile: false,
      isDirectory: true,
      name: 'Flaky',
      createReader: () => ({
        readEntries: (ok: (e: Entry[]) => void, fail: (e: Error) => void) => (calls++ === 0 ? ok([fileEntry('a.jpg')]) : fail(new Error('x'))),
      }),
    } as unknown as Entry;
    const found = await walkDropped(listOf(flaky));
    expect(found.files.map((p) => p.relpath)).toEqual(['Flaky/a.jpg']);
    expect(found.unreadable).toBe(1);
  });

  it('reports nothing read and everything unreadable when all entries fail', async () => {
    const found = await walkDropped(listOf(dirEntry('Trip', [badFile('a.jpg'), badFile('b.jpg')]), badDir('Other')));
    expect(found.files).toEqual([]);
    expect(found.unreadable).toBe(3);
  });

  it('stops reading once one file more than the cap is collected', async () => {
    let reads = 0;
    const entry = (n: number): Entry => {
      const file = new File(['x'], `f${n}.jpg`);
      return { isFile: true, isDirectory: false, name: file.name, file: (ok: (f: File) => void) => { reads += 1; ok(file); } } as unknown as Entry;
    };
    const many = Array.from({ length: MAX_UPLOAD_FILES + 500 }, (_, n) => entry(n));
    const found = await walkDropped(listOf(dirEntry('Big', many.slice(0, 6000), many.slice(6000)), dirEntry('Never', [entry(-1)])));
    expect(found.files).toHaveLength(MAX_UPLOAD_FILES + 1);
    expect(reads).toBe(MAX_UPLOAD_FILES + 1);
  });

  it('keeps two dropped folders with the same name apart: the second under "<name> (2)", the third "<name> (3)" (R738)', async () => {
    const found = await walkDropped(
      listOf(
        dirEntry('Trip', [fileEntry('a.jpg')]),
        dirEntry('Other', [fileEntry('a.jpg')]),
        dirEntry('Trip', [fileEntry('a.jpg'), dirEntry('Sub', [fileEntry('b.jpg')])]),
        dirEntry('Trip', [fileEntry('a.jpg')]),
      ),
    );
    expect(found.files.map((p) => p.relpath)).toEqual(['Trip/a.jpg', 'Other/a.jpg', 'Trip (2)/a.jpg', 'Trip (2)/Sub/b.jpg', 'Trip (3)/a.jpg']);
  });

  it('never gives a repeated folder the name of another dropped folder (a real "Trip (2)" keeps its own)', async () => {
    const found = await walkDropped(
      listOf(dirEntry('Trip', [fileEntry('a.jpg')]), dirEntry('Trip (2)', [fileEntry('a.jpg')]), dirEntry('Trip', [fileEntry('a.jpg')])),
    );
    expect(found.files.map((p) => p.relpath)).toEqual(['Trip/a.jpg', 'Trip (2)/a.jpg', 'Trip (3)/a.jpg']);
  });

  it('compares folder names without regard to case, each keeping its own spelling ("Trip" then "trip" gives "trip (2)")', async () => {
    const found = await walkDropped(listOf(dirEntry('Trip', [fileEntry('a.jpg')]), dirEntry('trip', [fileEntry('a.jpg')]), dirEntry('TRIP', [fileEntry('a.jpg')])));
    expect(found.files.map((p) => p.relpath)).toEqual(['Trip/a.jpg', 'trip (2)/a.jpg', 'TRIP (3)/a.jpg']);
  });

  it('does not count hidden entries toward the bound: 10,050 AppleDouble files before 3 photos still yield the photos', async () => {
    const hidden = Array.from({ length: 10_050 }, (_, n) => fileEntry(`._IMG_${n}.jpg`));
    const card = dirEntry('Card', hidden.slice(0, 5000), hidden.slice(5000), [fileEntry('a.jpg'), fileEntry('b.jpg'), fileEntry('c.jpg')]);
    const found = await walkDropped(listOf(card));
    expect(found.files.map((p) => p.relpath)).toEqual(['Card/a.jpg', 'Card/b.jpg', 'Card/c.jpg']);
    expect(found.unreadable).toBe(0);
  });
});

describe('walkDirectoryHandle', () => {
  type Child = FileHandle | DirectoryHandle;
  const fileHandle = (name: string, body = name): FileHandle => ({ kind: 'file', name, getFile: () => Promise.resolve(new File([body], name)) });
  const badFileHandle = (name: string): FileHandle => ({ kind: 'file', name, getFile: () => Promise.reject(new Error('NotReadable')) });
  const dirHandle = (name: string, children: Child[]): DirectoryHandle => ({
    kind: 'directory',
    name,
    entries: async function* (): AsyncGenerator<[string, Child]> {
      for (const child of children) yield [child.name, child];
    },
    requestPermission: () => Promise.resolve('granted'),
  });
  const brokenDir = (name: string): DirectoryHandle => ({
    kind: 'directory',
    name,
    entries: () => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error('NotFound')) }) }),
    requestPermission: () => Promise.resolve('granted'),
  });

  it('walks a folder into relpaths below its own name, nested folders included, in the order the handle lists them', async () => {
    const trip = dirHandle('Trip', [fileHandle('a.jpg'), dirHandle('100CANON', [fileHandle('b.cr3'), fileHandle('c.cr3')]), fileHandle('z.mov')]);
    const found = await walkDirectoryHandle(trip);
    expect(found.files.map((p) => p.relpath)).toEqual(['Trip/a.jpg', 'Trip/100CANON/b.cr3', 'Trip/100CANON/c.cr3', 'Trip/z.mov']);
    expect(found.files[1]!.file.name).toBe('b.cr3');
    expect(found.unreadable).toBe(0);
  });

  it('skips hidden files and folders, but not a hidden name the user chose as the root', async () => {
    const card = dirHandle('.card', [fileHandle('.DS_Store'), dirHandle('.Trashes', [fileHandle('x.jpg')]), fileHandle('ok.jpg')]);
    expect((await walkDirectoryHandle(card)).files.map((p) => p.relpath)).toEqual(['.card/ok.jpg']);
  });

  it('leaves out what it cannot read and counts it, keeping the rest', async () => {
    const trip = dirHandle('Trip', [fileHandle('a.jpg'), badFileHandle('b.jpg'), brokenDir('Sub'), fileHandle('c.jpg')]);
    const found = await walkDirectoryHandle(trip);
    expect(found.files.map((p) => p.relpath)).toEqual(['Trip/a.jpg', 'Trip/c.jpg']);
    expect(found.unreadable).toBe(2);
  });

  it('counts a root that cannot be listed as one unreadable entry and no files', async () => {
    expect(await walkDirectoryHandle(brokenDir('Gone'))).toEqual({ files: [], unreadable: 1 });
  });

  it('stops reading once one file more than the cap is collected', async () => {
    let reads = 0;
    const counted = (n: number): FileHandle => ({
      kind: 'file',
      name: `f${n}.jpg`,
      getFile: () => {
        reads += 1;
        return Promise.resolve(new File(['x'], `f${n}.jpg`));
      },
    });
    const many = Array.from({ length: MAX_UPLOAD_FILES + 500 }, (_, n) => counted(n));
    const found = await walkDirectoryHandle(dirHandle('Big', [dirHandle('Inner', many), dirHandle('Never', [counted(-1)])]));
    expect(found.files).toHaveLength(MAX_UPLOAD_FILES + 1);
    expect(reads).toBe(MAX_UPLOAD_FILES + 1);
  });

  it('does not count hidden entries toward the bound', async () => {
    const hidden = Array.from({ length: 10_050 }, (_, n) => fileHandle(`._IMG_${n}.jpg`));
    const card = dirHandle('Card', [...hidden, fileHandle('a.jpg'), fileHandle('b.jpg')]);
    expect((await walkDirectoryHandle(card)).files.map((p) => p.relpath)).toEqual(['Card/a.jpg', 'Card/b.jpg']);
  });
});
