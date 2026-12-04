import fs from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DEFAULT_DONE_DIR, effectiveAfterImport, entriesToHandle, isDoneDirName, keptRows, runAfterImport, sidecarsOfClips } from './after-import.ts';
import type { AfterImportEntry, AfterImportPlan, AfterImportRow } from './after-import.ts';
import { ACLS_ON_TEMP, denyOwnAccount, restoreAllDenies } from '../../test/helpers/win-acl.ts';

// A pass-through that fails one call on a name the test sets: a move that breaks (EIO), a delete that breaks and a look at a file that cannot be read (EACCES).
const broken = vi.hoisted(() => ({ rename: undefined as string | undefined, lstat: undefined as string | undefined, unlink: undefined as string | undefined, before: undefined as (() => Promise<void>) | undefined, after: undefined as (() => Promise<void>) | undefined, failNth: undefined as number | undefined, failWithNothing: false, calls: 0, realpath: undefined as { folder: string; times: number; code: string } | undefined }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    unlink: vi.fn(async (file: string) => {
      if (broken.unlink !== undefined && String(file).endsWith(broken.unlink)) throw Object.assign(new Error('EIO: i/o error, unlink'), { code: 'EIO' });
      return actual.unlink(file);
    }),
    lstat: vi.fn(async (file: string, ...rest: unknown[]) => {
      if (broken.lstat !== undefined && String(file) === broken.lstat) throw Object.assign(new Error('EACCES: permission denied, lstat'), { code: 'EACCES' });
      return (actual.lstat as (...args: unknown[]) => Promise<unknown>)(file, ...rest);
    }),
    // A look at one folder's real path that fails the given number of times (a sync tool or an antivirus holding it).
    realpath: vi.fn(async (file: string, ...rest: unknown[]) => {
      const fail = broken.realpath;
      if (fail !== undefined && String(file) === fail.folder && fail.times > 0) {
        fail.times -= 1;
        throw Object.assign(new Error(`${fail.code}: held by another program, realpath '${file}'`), { code: fail.code });
      }
      return (actual.realpath as (...args: unknown[]) => Promise<unknown>)(file, ...rest);
    }),
  };
});
// The move goes through `renameRetry` (Task 185), which calls the file system's rename itself: the break is injected there.
vi.mock('../fsutil.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../fsutil.ts')>();
  return {
    ...actual,
    renameRetry: vi.fn(async (src: string, dst: string, deps?: Parameters<typeof actual.renameRetry>[2]) => {
      if (broken.before !== undefined) {
        const hook = broken.before;
        broken.before = undefined;
        await hook(); // something changes the folders between the proof and the move (a sync tool, another program)
      }
      broken.calls += 1;
      // A rename that rejects with nothing at all.
      if (broken.failNth === broken.calls && broken.failWithNothing) throw undefined;
      if (broken.failNth === broken.calls) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
      if (broken.rename !== undefined && String(src).endsWith(broken.rename)) throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' });
      const moved = await actual.renameRetry(src, dst, { wait: async () => undefined, ...deps }); // instant waits (R501)
      if (broken.after !== undefined) {
        const hook = broken.after;
        broken.after = undefined;
        await hook(); // something changes the folders right after the move
      }
      return moved;
    }),
  };
});

// The write test is let through, and the folders it is asked about are recorded: none may lie outside the drop folder (Task 214, review 1).
const writeTests = vi.hoisted(() => ({ asked: [] as string[] }));
vi.mock('./write-test.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./write-test.ts')>();
  return {
    ...actual,
    canWrite: vi.fn(async (folder: string, deps?: Parameters<typeof actual.canWrite>[1]) => {
      writeTests.asked.push(folder);
      return actual.canWrite(folder, deps);
    }),
  };
});

const MTIME = Date.parse('2026-10-23T14:30:00Z');

let drop: string;

beforeEach(async () => {
  drop = await mkdtemp(path.join(tmpdir(), 'aim-after-import-'));
});

afterEach(async () => {
  broken.rename = undefined;
  broken.lstat = undefined;
  broken.unlink = undefined;
  broken.before = undefined;
  broken.after = undefined;
  broken.failNth = undefined;
  broken.failWithNothing = false;
  broken.calls = 0;
  broken.realpath = undefined;
  await rm(drop, { recursive: true, force: true });
});

/** Writes `<drop>/<rel>` with `text`, dated MTIME, and returns the entry a job would have listed for it. */
async function put(rel: string, text = rel): Promise<AfterImportEntry> {
  const file = path.join(drop, ...rel.split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
  await utimes(file, new Date(MTIME), new Date(MTIME));
  return { relpath: rel.split('/').slice(1).join('/'), size: Buffer.byteLength(text), mtime: MTIME };
}

/** Every file under the drop folder, as POSIX relpaths. */
async function tree(): Promise<string[]> {
  const entries = await readdir(drop, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(drop, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort((a, b) => (a < b ? -1 : 1));
}

const folders = async (): Promise<string[]> => (await readdir(drop, { recursive: true, withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => path.relative(drop, path.join(e.parentPath, e.name)).split(path.sep).join('/')).sort((a, b) => (a < b ? -1 : 1));

function plan(over: Partial<AfterImportPlan> & Pick<AfterImportPlan, 'entries'>): AfterImportPlan {
  return { dropDir: drop, doneDir: DEFAULT_DONE_DIR, card: 'phone', policy: 'move', removeCardFolder: true, ...over };
}

/** A row of the job; `landed` is what the worker proved for it (own bytes at every enabled destination that keeps them, D1). */
const row = (relpath: string, status: string, reason: string | null = null, landed = true): AfterImportRow => ({ relpath, size: 3, mtime: MTIME, status, reason, landed });

describe('effectiveAfterImport', () => {
  it('takes the card rule over the instance setting, else the instance, else keep', () => {
    expect(effectiveAfterImport('move', 'delete')).toBe('delete');
    expect(effectiveAfterImport('move', 'keep')).toBe('keep');
    expect(effectiveAfterImport('move', undefined)).toBe('move');
    expect(effectiveAfterImport(undefined, undefined)).toBe('keep');
  });
});

describe('isDoneDirName', () => {
  it.each(['.aim-done', '.done', '.a'])('accepts the hidden folder name %s', (name) => {
    expect(isDoneDirName(name)).toBe(true);
  });

  it.each(['', '.', '..', 'done', 'aim-done', '.a/b', '.a\\b', '../x', '/abs', 'C:\\x', '.a:b', '.\0'])('refuses %j', (name) => {
    expect(isDoneDirName(name)).toBe(false);
  });
});

describe('entriesToHandle', () => {
  it('takes the files a job landed: imported, or skipped as already imported or as a duplicate', () => {
    const rows = [
      row('a.jpg', 'imported'),
      row('b.jpg', 'skipped', 'already_imported'),
      row('c.jpg', 'skipped', 'duplicate'),
      row('d.jpg', 'failed', 'read_error'),
      row('e.jpg', 'skipped', 'at_destination'),
      row('f.jpg', 'skipped', 'merged'),
      row('g.txt', 'ignored', 'file_type'),
      row('.hidden', 'ignored', 'hidden'),
      row('h.jpg', 'partial'),
      row('i.jpg', 'cancelled'),
    ];
    expect(entriesToHandle(rows).map((e) => e.relpath)).toEqual(['a.jpg', 'b.jpg', 'c.jpg']);
  });

  it('lets a sidecar row follow a clip the step takes: imported, imported before or a duplicate (R664, R725, R889)', () => {
    const rows = [
      row('DCIM/IMG_1.CR3', 'imported'),
      row('DCIM/IMG_1.xmp', 'ignored', 'sidecar'),
      row('DCIM/IMG_2.CR3', 'failed', 'read_error'),
      row('DCIM/IMG_2.xmp', 'ignored', 'sidecar'),
      row('DCIM/IMG_3.xmp', 'ignored', 'sidecar'),
      row('DCIM/IMG_4.CR3', 'skipped', 'already_imported'),
      row('DCIM/IMG_4.XMP', 'ignored', 'sidecar'),
      row('DCIM/notes.txt', 'ignored', 'file_type'),
    ];
    // IMG_4.CR3 is taken (imported before) and its sidecar row (the step finds it in the folder, R883) is proven: they go together (D52, R889).
    expect(entriesToHandle(rows).map((e) => e.relpath)).toEqual(['DCIM/IMG_1.CR3', 'DCIM/IMG_4.CR3', 'DCIM/IMG_1.xmp', 'DCIM/IMG_4.XMP']);
  });

  it('keeps the whole stem when one clip of it stays: a sidecar that pairs with several clips makes them one group (R725, Note 3)', () => {
    const rows = [
      row('DCIM/A.CR3', 'imported'),
      row('DCIM/A.JPG', 'failed', 'read_error'),
      row('DCIM/A.xmp', 'ignored', 'sidecar'),
      row('DCIM/B.CR3', 'imported'),
      row('DCIM/B.JPG', 'skipped', 'at_destination'),
      row('DCIM/B.xmp', 'ignored', 'sidecar'),
      row('DCIM/C.CR3', 'imported'),
      row('DCIM/C.JPG', 'skipped', 'merged'),
      row('DCIM/C.xmp', 'ignored', 'sidecar'),
      row('DCIM/D.CR3', 'imported'),
      row('DCIM/D.xmp', 'ignored', 'sidecar'),
    ];
    // A.CR3, B.CR3 and C.CR3 share a sidecar with a clip that stays, so they stay with it; D has no such clip.
    expect(entriesToHandle(rows).map((e) => e.relpath)).toEqual(['DCIM/D.CR3', 'DCIM/D.xmp']);
  });

  it('carries the size and mtime the job saw, and ignores rows with no relpath', () => {
    expect(entriesToHandle([row('a.jpg', 'imported'), { relpath: null, size: 1, mtime: 1, status: 'imported', reason: null, landed: true }])).toEqual([
      { relpath: 'a.jpg', size: 3, mtime: MTIME },
    ]);
  });
});

describe('entriesToHandle: a sidecar and every clip it pairs with are one group (Note 3)', () => {
  const owed = (relpath: string): AfterImportRow => ({ ...row(relpath, 'ignored', 'sidecar', true), owed: true });

  it('keeps the JPG and the sidecar with a CR2 that failed', () => {
    const rows = [row('DCIM/IMG_1.JPG', 'imported'), row('DCIM/IMG_1.CR2', 'failed', 'read_error'), owed('DCIM/IMG_1.xmp'), row('DCIM/IMG_2.JPG', 'imported'), owed('DCIM/IMG_2.xmp')];
    expect(entriesToHandle(rows, 'move').map((e) => e.relpath)).toEqual(['DCIM/IMG_2.JPG', 'DCIM/IMG_2.xmp']);
    expect(keptRows(rows, 'move')).toBe(0);
  });

  it('joins two stems that share a sidecar: GL010001.LRV pairs with GX010001 and GH010001, and if either stays all stay', () => {
    const rows = [row('GX010001.MP4', 'imported'), row('GH010001.MP4', 'failed', 'read_error'), owed('GL010001.LRV'), row('GX020002.MP4', 'imported'), owed('GL020002.LRV')];
    expect(entriesToHandle(rows, 'move').map((e) => e.relpath)).toEqual(['GX020002.MP4', 'GL020002.LRV']);
  });

  it('leaves a clip with no sidecar on its own: another clip of its stem that stays does not hold it', () => {
    const rows = [row('DCIM/IMG_3.JPG', 'imported'), row('DCIM/IMG_3.CR2', 'failed', 'read_error')];
    expect(entriesToHandle(rows, 'move').map((e) => e.relpath)).toEqual(['DCIM/IMG_3.JPG']);
  });
});

describe('entriesToHandle: a clip goes only together with its owed sidecars (D48, R869)', () => {
  /** A sidecar row; `owed`: some destination can place it, `landed`: every such destination holds it as recorded. */
  const sidecar = (relpath: string, landed: boolean, owed: boolean): AfterImportRow => ({ ...row(relpath, 'ignored', 'sidecar', landed), owed });

  it('takes the clip and its sidecar together when the sidecar is proven', () => {
    const rows = [row('DCIM/A.CR3', 'imported'), sidecar('DCIM/A.xmp', true, true)];
    expect(entriesToHandle(rows).map((e) => e.relpath)).toEqual(['DCIM/A.CR3', 'DCIM/A.xmp']);
  });

  it('keeps the clip too when a sidecar that is owed is not proven (a refused record, a failed look): neither goes', () => {
    const rows = [row('DCIM/A.CR3', 'imported'), sidecar('DCIM/A.xmp', false, true), row('DCIM/B.CR3', 'imported'), sidecar('DCIM/B.xmp', true, true)];
    expect(entriesToHandle(rows).map((e) => e.relpath)).toEqual(['DCIM/B.CR3', 'DCIM/B.xmp']);
  });

  it('holds back every clip of the stem the sidecar pairs with, and counts them as kept', () => {
    const rows = [row('DCIM/A.CR3', 'imported'), row('DCIM/A.JPG', 'imported'), sidecar('DCIM/A.xmp', false, true)];
    expect(entriesToHandle(rows)).toEqual([]);
    expect(keptRows(rows)).toBe(3);
  });

  it('leaves a sidecar nobody can place alone: it stays and the clip goes (D47, R744)', () => {
    const rows = [row('DCIM/A.CR3', 'imported'), sidecar('DCIM/A.xmp', false, false)];
    expect(entriesToHandle(rows).map((e) => e.relpath)).toEqual(['DCIM/A.CR3']);
    expect(keptRows(rows)).toBe(1);
  });

  it('does not let a sidecar of another stem hold a clip back', () => {
    const rows = [row('DCIM/A.CR3', 'imported'), sidecar('DCIM/B.xmp', false, true)];
    expect(entriesToHandle(rows).map((e) => e.relpath)).toEqual(['DCIM/A.CR3']);
  });
});

describe('entriesToHandle: a sidecar no destination copies moves with its clip and stays on delete (D51, R883)', () => {
  const unowed = (relpath: string): AfterImportRow => ({ ...row(relpath, 'ignored', 'sidecar', false), owed: false });

  it('moves the un-owed sidecar with a clip that goes: nothing is left alone', () => {
    const rows = [row('DCIM/A.CR3', 'imported'), unowed('DCIM/A.xmp')];
    expect(entriesToHandle(rows, 'move').map((e) => e.relpath)).toEqual(['DCIM/A.CR3', 'DCIM/A.xmp']);
    expect(keptRows(rows, 'move')).toBe(0);
  });

  it('leaves it under delete: AIM never deletes bytes it did not copy', () => {
    const rows = [row('DCIM/A.CR3', 'imported'), unowed('DCIM/A.xmp')];
    expect(entriesToHandle(rows, 'delete').map((e) => e.relpath)).toEqual(['DCIM/A.CR3']);
    expect(entriesToHandle(rows).map((e) => e.relpath)).toEqual(['DCIM/A.CR3']);
    expect(keptRows(rows, 'delete')).toBe(1);
  });

  it('moves it only with a clip that goes', () => {
    const rows = [row('DCIM/A.CR3', 'failed', 'read_error'), unowed('DCIM/A.xmp'), row('DCIM/B.CR3', 'imported', null, false), unowed('DCIM/B.xmp')];
    expect(entriesToHandle(rows, 'move')).toEqual([]);
  });

  it.each([
    ['imported before', 'already_imported'],
    ['a duplicate', 'duplicate'],
  ])('moves it with a clip that is %s: the step finds the sidecar in the folder, so nothing is left alone (D51, R889)', (_label, reason) => {
    const rows = [row('DCIM/A.CR3', 'skipped', reason), unowed('DCIM/A.xmp')];
    expect(entriesToHandle(rows, 'move').map((e) => e.relpath)).toEqual(['DCIM/A.CR3', 'DCIM/A.xmp']);
    expect(keptRows(rows, 'move')).toBe(0);
  });

  it.each([
    ['imported before', 'already_imported'],
    ['a duplicate', 'duplicate'],
  ])('leaves it under delete with a clip that is %s: AIM never deletes bytes it did not copy (D51)', (_label, reason) => {
    const rows = [row('DCIM/A.CR3', 'skipped', reason), unowed('DCIM/A.xmp')];
    expect(entriesToHandle(rows, 'delete').map((e) => e.relpath)).toEqual(['DCIM/A.CR3']);
  });
});

describe('entriesToHandle: the group covers every clip the step may take (D52, R889)', () => {
  const owed = (relpath: string, landed: boolean): AfterImportRow => ({ ...row(relpath, 'ignored', 'sidecar', landed), owed: true });

  it.each([
    ['imported before', 'already_imported'],
    ['a duplicate', 'duplicate'],
  ])('keeps a clip that is %s when an owed sidecar of it is not proven: neither goes, under both policies', (_label, reason) => {
    const rows = [row('DCIM/A.CR3', 'skipped', reason), owed('DCIM/A.xmp', false), row('DCIM/B.CR3', 'skipped', reason), owed('DCIM/B.xmp', true)];
    for (const policy of ['move', 'delete'] as const) {
      expect(entriesToHandle(rows, policy).map((e) => e.relpath)).toEqual(['DCIM/B.CR3', 'DCIM/B.xmp']);
    }
    expect(keptRows(rows, 'move')).toBe(2);
  });

  it('takes an owed, proven sidecar with a clip imported before, and never alone', () => {
    const rows = [row('DCIM/A.CR3', 'skipped', 'already_imported', false), owed('DCIM/A.xmp', true)];
    expect(entriesToHandle(rows, 'move')).toEqual([]);
  });

  it('holds back every clip of the stem, whatever its status, when an owed sidecar is not proven', () => {
    const rows = [row('DCIM/A.CR3', 'imported'), row('DCIM/A.JPG', 'skipped', 'already_imported'), owed('DCIM/A.xmp', false)];
    expect(entriesToHandle(rows, 'move')).toEqual([]);
  });

  it('marks a sidecar entry, so the step can keep it with its clip', () => {
    const rows = [row('DCIM/A.CR3', 'skipped', 'already_imported'), owed('DCIM/A.xmp', true)];
    expect(entriesToHandle(rows, 'move').map((e) => [e.relpath, e.sidecar === true])).toEqual([
      ['DCIM/A.CR3', false],
      ['DCIM/A.xmp', true],
    ]);
  });
});

describe('entriesToHandle: only a file whose own bytes landed at every destination that keeps them (D1, R724)', () => {
  it('leaves a row the worker did not prove, whatever its status (C1-04, C2-01, C2-06, C4-01, C1-05)', () => {
    const rows = [
      row('whole.jpg', 'imported'),
      row('replaced.arw', 'imported', null, false), // keep_original off: only the DNG landed (C4-01, C2-06)
      row('head.jpg', 'imported', null, false), // the first file of a merge (C1-04)
      row('manifest-only.wav', 'imported', null, false), // only a Manifest handled it (C2-01)
      row('partial-run.jpg', 'imported', null, false), // an Import ▾ to some instances only (C1-05)
    ];
    expect(entriesToHandle(rows).map((e) => e.relpath)).toEqual(['whole.jpg']);
  });

  it('leaves a row that carries no proof at all: undefined is not landed', () => {
    const unproven: AfterImportRow = { relpath: 'a.jpg', size: 3, mtime: MTIME, status: 'imported', reason: null };
    expect(entriesToHandle([unproven])).toEqual([]);
  });

  it('takes a duplicate or an already-imported row only when its own proof holds (C1-03, RX-11)', () => {
    const rows = [
      row('dup-ok.jpg', 'skipped', 'duplicate'),
      row('dup-twin-kept.jpg', 'skipped', 'duplicate', false),
      row('renamed-ok.jpg', 'skipped', 'already_imported'),
      row('renamed-guess.jpg', 'skipped', 'already_imported', false),
    ];
    expect(entriesToHandle(rows).map((e) => e.relpath)).toEqual(['dup-ok.jpg', 'renamed-ok.jpg']);
  });

  it('takes a sidecar only when it landed itself, and only with a clip the step takes (C1-01)', () => {
    const rows = [
      row('DCIM/A.RAF', 'imported'),
      row('DCIM/A.xmp', 'ignored', 'sidecar', false), // the Folder exporter's sidecars option is off: never copied
      row('DCIM/A.WAV', 'ignored', 'sidecar'), // copied
      row('DCIM/B.RAF', 'imported', null, false), // the clip's own bytes did not land everywhere
      row('DCIM/B.xmp', 'ignored', 'sidecar'), // copied, but its clip stays, so it does
    ];
    expect(entriesToHandle(rows).map((e) => e.relpath)).toEqual(['DCIM/A.RAF', 'DCIM/A.WAV']);
  });

  it('counts what it keeps for want of proof, not the files that stay for another reason (the job log line)', () => {
    const rows = [
      row('a.jpg', 'imported'),
      row('b.jpg', 'imported', null, false),
      row('c.jpg', 'skipped', 'duplicate', false),
      row('d.jpg', 'failed', 'read_error', false),
      row('e.jpg', 'skipped', 'merged', false),
      row('f.jpg', 'skipped', 'at_destination', false),
      row('DCIM/G.RAF', 'imported'),
      row('DCIM/G.xmp', 'ignored', 'sidecar', false),
      row('DCIM/H.RAF', 'imported', null, false),
      row('DCIM/H.xmp', 'ignored', 'sidecar', true),
      row('i.txt', 'ignored', 'file_type', false),
    ];
    // b, c, G.xmp, H.RAF and H.xmp (a landed sidecar of a clip that stays).
    expect(keptRows(rows)).toBe(5);
  });
});

describe('runAfterImport: move', () => {
  it('renames each file to <drop>/<done>/<card>/<relpath>, folders made, and removes the emptied card folder', async () => {
    const entries = [await put('phone/DCIM/A.JPG'), await put('phone/B.JPG')];
    const out = await runAfterImport(plan({ entries }));
    expect(out).toMatchObject({ handled: 2, stayed: 0, cardRemoved: true });
    expect(await tree()).toEqual(['.aim-done/phone/B.JPG', '.aim-done/phone/DCIM/A.JPG']);
    expect(await folders()).toEqual(['.aim-done', '.aim-done/phone', '.aim-done/phone/DCIM']);
    expect(await readFile(path.join(drop, '.aim-done', 'phone', 'DCIM', 'A.JPG'), 'utf8')).toBe('phone/DCIM/A.JPG');
  });

  it('says how many files were kept for want of proof that they landed at every destination', async () => {
    const entries = [await put('phone/A.JPG')];
    const out = await runAfterImport(plan({ entries, policy: 'delete', kept: 2 }));
    expect(out.summary).toBe('After import: 1 file deleted, the emptied folder removed; 2 kept (not at every destination)');
    expect(out.kept).toBe(2);
  });

  it('says so even when it takes nothing', async () => {
    const out = await runAfterImport(plan({ entries: [], policy: 'delete', kept: 1 }));
    expect(out).toMatchObject({ handled: 0, stayed: 0, kept: 1 });
    expect(out.summary).toBe('After import: 0 files deleted; 1 kept (not at every destination)');
  });

  it('names a file that is already in the done folder with _1, then _2, before the extension (R666)', async () => {
    await put('.aim-done/phone/B.JPG', 'old');
    await put('.aim-done/phone/B_1.JPG', 'older');
    const entries = [await put('phone/B.JPG', 'new')];
    await runAfterImport(plan({ entries }));
    expect(await tree()).toEqual(['.aim-done/phone/B.JPG', '.aim-done/phone/B_1.JPG', '.aim-done/phone/B_2.JPG']);
    expect(await readFile(path.join(drop, '.aim-done', 'phone', 'B_2.JPG'), 'utf8')).toBe('new');
    expect(await readFile(path.join(drop, '.aim-done', 'phone', 'B.JPG'), 'utf8')).toBe('old');
  });

  it('uses the instance\'s done folder name', async () => {
    const entries = [await put('phone/B.JPG')];
    await runAfterImport(plan({ entries, doneDir: '.imported' }));
    expect(await tree()).toEqual(['.imported/phone/B.JPG']);
  });

  it("moves the root card's files to <done>/<relpath> and never removes the drop folder", async () => {
    await put('top.JPG');
    await put('.aim-ready', '');
    const root = { relpath: 'top.JPG', size: Buffer.byteLength('top.JPG'), mtime: MTIME };
    const out = await runAfterImport(plan({ card: '', entries: [root], removeCardFolder: false }));
    expect(out).toMatchObject({ handled: 1, cardRemoved: false });
    expect(await tree()).toEqual(['.aim-done/top.JPG', '.aim-ready']);
  });
});

describe('runAfterImport: delete', () => {
  it('unlinks the file and removes the folders it emptied, up to the card folder', async () => {
    const entries = [await put('phone/DCIM/100/A.JPG'), await put('phone/DCIM/100/B.JPG')];
    const out = await runAfterImport(plan({ entries, policy: 'delete' }));
    expect(out).toMatchObject({ handled: 2, cardRemoved: true });
    expect(await tree()).toEqual([]);
    expect(await folders()).toEqual([]);
  });
});

describe('runAfterImport: what stays', () => {
  it('leaves a file the job did not list, and the folders that still hold it', async () => {
    const entries = [await put('phone/DCIM/A.JPG')];
    await put('phone/DCIM/NEW.JPG');
    await put('phone/other/C.JPG');
    const out = await runAfterImport(plan({ entries, policy: 'delete' }));
    expect(out).toMatchObject({ handled: 1, cardRemoved: false });
    expect(await tree()).toEqual(['phone/DCIM/NEW.JPG', 'phone/other/C.JPG']);
  });

  it('leaves a file whose size or mtime is no longer the one the job read, and says so', async () => {
    const entries = [await put('phone/A.JPG'), await put('phone/B.JPG')];
    await writeFile(path.join(drop, 'phone', 'A.JPG'), 'rewritten longer');
    const out = await runAfterImport(plan({ entries, policy: 'delete' }));
    expect(out).toMatchObject({ handled: 1, stayed: 1, cardRemoved: false });
    expect(out.summary).toContain('1 file stay');
    expect(await tree()).toEqual(['phone/A.JPG']);
  });

  it('does nothing when the card folder is gone by the time the step runs: its files stay, the outcome says why, and it never rejects (R824)', async () => {
    const entries = [await put('phone/A.JPG')];
    await rm(path.join(drop, 'phone'), { recursive: true, force: true });
    const out = await runAfterImport(plan({ entries, policy: 'delete' }));
    expect(out).toMatchObject({ handled: 0, stayed: 1, cardRemoved: false, done: [] });
    expect(out.error).toMatch(/ENOENT|no such file/i);
    expect(out.summary).toContain('1 file stay');
  });

  it('counts a file that is already gone as handled, apart from the ones it moved or deleted', async () => {
    const entries = [await put('phone/A.JPG'), await put('phone/B.JPG', 'bb')];
    await rm(path.join(drop, 'phone', 'A.JPG'));
    const out = await runAfterImport(plan({ entries, policy: 'delete' }));
    expect(out).toMatchObject({ handled: 2, stayed: 0, gone: 1, cardRemoved: true, taken: { count: 2, bytes: 13 } });
    expect(out.summary).toBe('After import: 1 file deleted, 1 file already gone, the emptied folder removed');
  });

  it('keeps the card folder when the plan says so (a continuous card), but removes the folders inside it', async () => {
    const entries = [await put('phone/DCIM/A.JPG')];
    const out = await runAfterImport(plan({ entries, policy: 'delete', removeCardFolder: false }));
    expect(out.cardRemoved).toBe(false);
    expect(await folders()).toEqual(['phone']);
  });

  it('removes a card folder holding only hidden files, the marker included (R656), and a folder inside it holding only a hidden file', async () => {
    const entries = [await put('phone/DCIM/A.JPG')];
    await put('phone/.aim-ready', '');
    await put('phone/DCIM/.DS_Store', 'x');
    const out = await runAfterImport(plan({ entries }));
    expect(out).toMatchObject({ handled: 1, cardRemoved: true });
    expect(await tree()).toEqual(['.aim-done/phone/DCIM/A.JPG']);
  });

  it.each(['.syncthing.A.JPG.tmp', '.pureftpd-upload.1f2e', '.hidden-by-the-user', 'notes.txt'])(
    'never unlinks %s, a file AIM does not know: the emptied folder and the card folder stay with it (R700)',
    async (name) => {
      const entries = [await put('phone/DCIM/100/A.JPG')];
      await put(`phone/DCIM/100/${name}`, 'in flight');
      const out = await runAfterImport(plan({ entries }));
      expect(out).toMatchObject({ handled: 1, cardRemoved: false });
      expect(await tree()).toEqual([`phone/DCIM/100/${name}`, '.aim-done/phone/DCIM/100/A.JPG'].sort((a, b) => (a < b ? -1 : 1)));
      expect(await readFile(path.join(drop, 'phone', 'DCIM', '100', name), 'utf8')).toBe('in flight');
    },
  );

  it('removes the marker and the known junk with an emptied folder: .DS_Store, AppleDouble, Thumbs.db, desktop.ini', async () => {
    const entries = [await put('phone/DCIM/A.JPG')];
    for (const junk of ['.aim-ready', 'DCIM/.DS_Store', 'DCIM/._A.JPG', 'DCIM/Thumbs.db', 'DCIM/desktop.ini', '.DS_Store']) await put(`phone/${junk}`, 'j');
    const out = await runAfterImport(plan({ entries }));
    expect(out).toMatchObject({ handled: 1, cardRemoved: true });
    expect(await tree()).toEqual(['.aim-done/phone/DCIM/A.JPG']);
  });

  it('counts what it takes out of the card as the folder fingerprint does: files, removed folders and junk files, with their bytes', async () => {
    const entries = [await put('phone/DCIM/100/A.JPG', 'abcd')];
    await put('phone/DCIM/100/.DS_Store', 'xy');
    await put('phone/B.JPG', 'keep');
    const out = await runAfterImport(plan({ entries }));
    // A.JPG, .DS_Store, and the folders 100 and DCIM.
    expect(out.taken).toEqual({ count: 4, bytes: 6 });
  });

  it('keeps a card folder that holds a hidden folder, and the hidden files with it', async () => {
    const entries = [await put('phone/A.JPG')];
    await put('phone/.thumbs/t.bin', 'x');
    await put('phone/.aim-ready', '');
    const out = await runAfterImport(plan({ entries, policy: 'delete' }));
    expect(out.cardRemoved).toBe(false);
    expect(await tree()).toEqual(['phone/.aim-ready', 'phone/.thumbs/t.bin']);
  });

  it('never follows a relpath out of the card: ../ and absolute paths stay', async () => {
    await put('outside.JPG');
    await put('phone/A.JPG');
    const bad = [
      { relpath: '../outside.JPG', size: 11, mtime: MTIME },
      { relpath: path.join(drop, 'outside.JPG').split(path.sep).join('/'), size: 11, mtime: MTIME },
      { relpath: 'a/../../outside.JPG', size: 11, mtime: MTIME },
      { relpath: '', size: null, mtime: null },
    ];
    const out = await runAfterImport(plan({ entries: bad, policy: 'delete' }));
    expect(out).toMatchObject({ handled: 0, stayed: 4 });
    expect(await tree()).toEqual(['outside.JPG', 'phone/A.JPG']);
  });

  it('refuses a done folder name that is not one hidden name, touching nothing', async () => {
    const entries = [await put('phone/A.JPG')];
    const out = await runAfterImport(plan({ entries, doneDir: '../escape' }));
    expect(out).toMatchObject({ handled: 0, stayed: 1, cardRemoved: false });
    expect(await tree()).toEqual(['phone/A.JPG']);
  });
});

describe('runAfterImport: a clip and its sidecars are one group at run time (R890, R894)', () => {
  const side = (e: AfterImportEntry): AfterImportEntry => ({ ...e, sidecar: true });

  it.each(['move', 'delete'] as const)('keeps the sidecar when its clip changed since the job read it (%s): both stay', async (policy) => {
    const clip = await put('phone/A.CR3', 'raw');
    const xmp = side(await put('phone/A.xmp', '<x/>'));
    await writeFile(path.join(drop, 'phone', 'A.CR3'), 'rewritten longer');
    const out = await runAfterImport(plan({ entries: [clip, xmp], policy }));
    expect(out).toMatchObject({ handled: 0, stayed: 2, split: [] });
    expect(await tree()).toEqual(['phone/A.CR3', 'phone/A.xmp']);
  });

  it('keeps the sidecar when the clip cannot be moved (its done folder is blocked): both stay and the first error names the clip', async () => {
    const clip = await put('phone/A.CR3', 'raw');
    const xmp = side(await put('phone/A.xmp', '<x/>'));
    await put('.aim-done/phone', 'a file where the done folder should be');
    const out = await runAfterImport(plan({ entries: [clip, xmp] }));
    expect(out).toMatchObject({ handled: 0, stayed: 2, split: [] });
    expect(out.error).toContain('A.CR3');
    expect(await tree()).toEqual(['.aim-done/phone', 'phone/A.CR3', 'phone/A.xmp']);
  });

  it('keeps the sidecar of a clip that stayed even when the sidecar itself is unchanged and the clip is listed after it', async () => {
    const clip = await put('phone/A.CR3', 'raw');
    const other = await put('phone/B.CR3', 'raw2');
    const xmp = side(await put('phone/A.xmp', '<x/>'));
    await writeFile(path.join(drop, 'phone', 'A.CR3'), 'rewritten longer');
    const out = await runAfterImport(plan({ entries: [xmp, other, clip] }));
    expect(out).toMatchObject({ handled: 1, stayed: 2 });
    expect(await tree()).toEqual(['.aim-done/phone/B.CR3', 'phone/A.CR3', 'phone/A.xmp']);
  });

  it('logs a split when a sidecar fails after its clip went: the clip is gone, the sidecar stays, and the summary names it', async () => {
    const clip = await put('phone/private/M4ROOT/CLIP/C0001.MP4', 'clip');
    const proxy = side(await put('phone/private/M4ROOT/SUB/C0001S03.MP4', 'proxy'));
    // The proxy's rename itself fails (the seam is the mocked rename): nothing before the move could have told, so the clip is gone and the proxy stays.
    broken.rename = 'C0001S03.MP4';
    const out = await runAfterImport(plan({ entries: [clip, proxy] }));
    expect(out).toMatchObject({ handled: 1, stayed: 1, split: ['private/M4ROOT/SUB/C0001S03.MP4'] });
    expect(out.error).toContain('C0001S03.MP4');
    expect(out.summary).toContain('left behind a moved file of its group: private/M4ROOT/SUB/C0001S03.MP4');
    expect(await tree()).toEqual(['.aim-done/phone/private/M4ROOT/CLIP/C0001.MP4', 'phone/private/M4ROOT/SUB/C0001S03.MP4']);
  });

  it('logs no split when the member that was gone is the only one that "went": nothing was physically moved, so a stay behind it is not a split', async () => {
    const clip = await put('phone/A.CR3', 'raw');
    const xmp = side(await put('phone/A.xmp', '<x/>'));
    // An exporter linked the clip away before the step: it is already gone. The sidecar's rename fails, so it stays.
    await rm(path.join(drop, 'phone', 'A.CR3'));
    broken.rename = 'A.xmp';
    const out = await runAfterImport(plan({ entries: [clip, xmp] }));
    expect(out).toMatchObject({ handled: 1, gone: 1, stayed: 1, split: [] });
    expect(out.summary).not.toContain('left behind');
    expect(await tree()).toEqual(['phone/A.xmp']);
  });

  it.each(['move', 'delete'] as const)('keeps the whole group in place when a sidecar changed since the job read it (%s): the clip does not go first (N-8)', async (policy) => {
    const clip = await put('phone/A.CR3', 'raw');
    const xmp = side(await put('phone/A.xmp', '<x/>'));
    await writeFile(path.join(drop, 'phone', 'A.xmp'), '<x>edited meanwhile</x>');
    const out = await runAfterImport(plan({ entries: [clip, xmp], policy }));
    expect(out).toMatchObject({ handled: 0, stayed: 2, split: [] });
    expect(await tree()).toEqual(['phone/A.CR3', 'phone/A.xmp']);
  });

  it('keeps every clip and sidecar of a merged group when one member changed, and gives the merged group one suffix when it moves (Note 3)', async () => {
    const entries = [await put('phone/GX010001.MP4', 'gx'), await put('phone/GH010001.MP4', 'gh'), side(await put('phone/GL010001.LRV', 'lrv'))];
    await writeFile(path.join(drop, 'phone', 'GH010001.MP4'), 'gh rewritten longer');
    const stayed = await runAfterImport(plan({ entries }));
    expect(stayed).toMatchObject({ handled: 0, stayed: 3 });
    await put('phone/GH010001.MP4', 'gh');
    await put('.aim-done/phone/GL010001.LRV', 'older');
    const moved = await runAfterImport(plan({ entries }));
    expect(moved).toMatchObject({ handled: 3, stayed: 0 });
    expect(await tree()).toEqual(['.aim-done/phone/GH010001_1.MP4', '.aim-done/phone/GL010001.LRV', '.aim-done/phone/GL010001_1.LRV', '.aim-done/phone/GX010001_1.MP4']);
  });

  it('gives a moved group ONE free suffix: the clip and its sidecars stay paired when the done folder holds an older clip (R894)', async () => {
    await put('.aim-done/phone/A.CR3', 'older');
    const clip = await put('phone/A.CR3', 'raw');
    const xmp = side(await put('phone/A.xmp', '<x/>'));
    const out = await runAfterImport(plan({ entries: [clip, xmp] }));
    expect(out).toMatchObject({ handled: 2, stayed: 0 });
    expect(await tree()).toEqual(['.aim-done/phone/A.CR3', '.aim-done/phone/A_1.CR3', '.aim-done/phone/A_1.xmp']);
  });

  it('takes the suffix a sidecar needs too: a free clip name does not pair it with a taken sidecar name (R894)', async () => {
    await put('.aim-done/phone/A.xmp', 'older sidecar');
    const clip = await put('phone/A.CR3', 'raw');
    const xmp = side(await put('phone/A.xmp', '<x/>'));
    await runAfterImport(plan({ entries: [clip, xmp] }));
    expect(await tree()).toEqual(['.aim-done/phone/A.xmp', '.aim-done/phone/A_1.CR3', '.aim-done/phone/A_1.xmp']);
  });

  it('keeps separate groups on separate suffixes', async () => {
    await put('.aim-done/phone/A.CR3', 'older');
    const entries = [await put('phone/A.CR3', 'raw'), side(await put('phone/A.xmp', '<x/>')), await put('phone/B.CR3', 'b'), side(await put('phone/B.xmp', '<y/>'))];
    await runAfterImport(plan({ entries }));
    expect(await tree()).toEqual(['.aim-done/phone/A.CR3', '.aim-done/phone/A_1.CR3', '.aim-done/phone/A_1.xmp', '.aim-done/phone/B.CR3', '.aim-done/phone/B.xmp']);
  });
});

describe('runAfterImport: once a group has a member it cannot move, no member moves after it (N-9)', () => {
  const side = (e: AfterImportEntry): AfterImportEntry => ({ ...e, sidecar: true });

  it.each([
    ['the second clip', 'GH010001.MP4', ['GX010001.MP4', 'GH010001.MP4'], 1, ['.aim-done/phone/GX010001.MP4', 'phone/GH010001.MP4', 'phone/GL010001.LRV'], ['GH010001.MP4', 'GL010001.LRV']],
    ['the first clip', 'GX010001.MP4', ['GX010001.MP4', 'GH010001.MP4'], 0, ['phone/GH010001.MP4', 'phone/GL010001.LRV', 'phone/GX010001.MP4'], []],
  ])('keeps every member not yet moved when %s fails to move, and lists what stayed behind a moved member as the split', async (_label, failing, clips, handled, left, split) => {
    const entries = [] as AfterImportEntry[];
    for (const name of clips) entries.push(await put(`phone/${name}`, name));
    entries.push(side(await put('phone/GL010001.LRV', 'lrv')));
    broken.rename = failing;
    const out = await runAfterImport(plan({ entries }));
    expect(out).toMatchObject({ handled, stayed: 3 - handled, split });
    expect(out.error).toContain(failing);
    expect(await tree()).toEqual(left);
    if (split.length > 0) expect(out.summary).toContain(`left behind a moved file of its group: ${split.join(', ')}`);
    expect(out.summary).not.toContain('split from its clip');
  });

  it.each([
    ['the second clip', 'GH010001.MP4', ['GX010001.MP4', 'GH010001.MP4'], 1, ['phone/GH010001.MP4', 'phone/GL010001.LRV'], ['GH010001.MP4', 'GL010001.LRV']],
    ['the first clip', 'GX010001.MP4', ['GX010001.MP4', 'GH010001.MP4'], 0, ['phone/GH010001.MP4', 'phone/GL010001.LRV', 'phone/GX010001.MP4'], []],
  ])('under delete, nothing after %s that fails to be deleted is deleted, and the member already deleted is the split (N-9)', async (_label, failing, clips, handled, left, split) => {
    const entries = [] as AfterImportEntry[];
    for (const name of clips) entries.push(await put(`phone/${name}`, name));
    entries.push(side(await put('phone/GL010001.LRV', 'lrv')));
    broken.unlink = failing;
    const out = await runAfterImport(plan({ entries, policy: 'delete' }));
    expect(out).toMatchObject({ handled, stayed: 3 - handled, split });
    expect(out.error).toContain(failing);
    expect(await tree()).toEqual(left);
  });
});

describe('runAfterImport: the whole group is judged before its first member moves (R926)', () => {
  const side = (e: AfterImportEntry): AfterImportEntry => ({ ...e, sidecar: true });
  const CLIP = 'private/M4ROOT/CLIP/C0001.MP4';
  const PROXY = 'private/M4ROOT/SUB/C0001S03.MP4';
  let outside: string;

  beforeEach(async () => {
    outside = await mkdtemp(path.join(tmpdir(), 'aim-outside-'));
  });
  afterEach(async () => {
    await chmod(path.join(drop, '.aim-done', 'phone', 'private', 'M4ROOT', 'SUB'), 0o755).catch(() => undefined);
    await rm(outside, { recursive: true, force: true });
  });

  async function pair(): Promise<AfterImportEntry[]> {
    return [await put(`phone/${CLIP}`, 'clip'), side(await put(`phone/${PROXY}`, 'proxy'))];
  }

  it('keeps the group when a member cannot be looked at (an error other than "not there"): the clip does not go first', async () => {
    const entries = await pair();
    broken.lstat = path.join(drop, 'phone', ...PROXY.split('/'));
    const out = await runAfterImport(plan({ entries }));
    expect(out).toMatchObject({ handled: 0, stayed: 2, split: [] });
    expect(out.error).toContain('EACCES');
    expect(await tree()).toEqual([`phone/${CLIP}`, `phone/${PROXY}`]);
  });

  it('keeps the group when a member’s source folder is a link out of the card folder', async () => {
    await mkdir(path.join(drop, 'phone', 'private', 'M4ROOT'), { recursive: true });
    await symlink(outside, path.join(drop, 'phone', 'private', 'M4ROOT', 'SUB'), 'junction');
    const entries = await pair();
    const out = await runAfterImport(plan({ entries }));
    expect(out).toMatchObject({ handled: 0, stayed: 2, split: [] });
    expect(await tree()).toEqual([`phone/${CLIP}`]);
    expect(await readdir(outside)).toEqual(['C0001S03.MP4']);
  });

  it('keeps the group when the done folder of a member is a link out of the drop folder', async () => {
    const entries = await pair();
    await mkdir(path.join(drop, '.aim-done', 'phone', 'private', 'M4ROOT'), { recursive: true });
    await symlink(outside, path.join(drop, '.aim-done', 'phone', 'private', 'M4ROOT', 'SUB'), 'junction');
    const out = await runAfterImport(plan({ entries }));
    expect(out).toMatchObject({ handled: 0, stayed: 2, split: [] });
    expect(await tree()).toEqual([`phone/${CLIP}`, `phone/${PROXY}`]);
    expect(await readdir(outside)).toEqual([]);
  });

  // A permission bit means nothing to root or on Windows; the Linux lane runs this as the unprivileged user.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('keeps the group when the done folder of a member is not writable (POSIX only: a mode 555 folder; the Windows twin is an ACL deny)', async () => {
    const entries = await pair();
    const sub = path.join(drop, '.aim-done', 'phone', 'private', 'M4ROOT', 'SUB');
    await mkdir(sub, { recursive: true });
    await chmod(sub, 0o555);
    const out = await runAfterImport(plan({ entries }));
    expect(out).toMatchObject({ handled: 0, stayed: 2, split: [] });
    expect(out.error).toContain('not writable');
    expect(await tree()).toEqual([`phone/${CLIP}`, `phone/${PROXY}`]);
  });

  describe('on Windows, an ACL that denies writing in a done folder (Task 214)', () => {
    afterEach(restoreAllDenies);

    it.skipIf(process.platform !== 'win32' || !ACLS_ON_TEMP)(
      'keeps the group when the done folder of a member is not writable (Windows only: real icacls, the twin of mode 555; skipped where the temp folder keeps no access lists)',
      async () => {
        const entries = await pair();
        const sub = path.join(drop, '.aim-done', 'phone', 'private', 'M4ROOT', 'SUB');
        await mkdir(sub, { recursive: true });
        await denyOwnAccount(sub, 'WD,AD');
        const out = await runAfterImport(plan({ entries }));
        expect(out).toMatchObject({ handled: 0, stayed: 2, split: [] });
        expect(out.error).toContain('not writable');
        expect(await tree()).toEqual([`phone/${CLIP}`, `phone/${PROXY}`]);
      },
      20_000,
    );
  });

  it.each([
    ['the proxy’s own done folder', '.aim-done/phone/private/M4ROOT/SUB'],
    ['a folder above both done folders', '.aim-done/phone/private/M4ROOT'],
    ['a folder above that', '.aim-done/phone/private'],
  ])('keeps the group before any move when %s cannot be made because a segment of it is a file, on every platform', async (_label, blocker) => {
    const entries = await pair();
    await put(blocker, 'blocked');
    const out = await runAfterImport(plan({ entries }));
    expect(out).toMatchObject({ handled: 0, stayed: 2, split: [] });
    expect(out.error).toContain('not a folder');
    expect(await tree()).toEqual([blocker, `phone/${CLIP}`, `phone/${PROXY}`].toSorted((x, y) => (x < y ? -1 : 1)));
  });

  it('never makes the write test in a folder that is not inside the drop folder by its real path: a link or junction below the done folder is refused first', async () => {
    const entries = await pair();
    await mkdir(path.join(drop, '.aim-done', 'phone', 'private', 'M4ROOT'), { recursive: true });
    await symlink(outside, path.join(drop, '.aim-done', 'phone', 'private', 'M4ROOT', 'SUB'), 'junction');
    writeTests.asked.length = 0;
    const out = await runAfterImport(plan({ entries }));
    expect(out).toMatchObject({ handled: 0, stayed: 2, error: expect.stringContaining('leads outside the drop folder') });
    const realDrop = await fs.promises.realpath(drop);
    for (const folder of writeTests.asked) {
      const back = path.relative(realDrop, await fs.promises.realpath(folder));
      expect(back === '' || !(back === '..' || back.startsWith(`..${path.sep}`) || path.isAbsolute(back))).toBe(true);
    }
    expect(await readdir(outside)).toEqual([]);
  });

  describe.each([
    ['a link as the folder of the file', ['DCIM'], 'DCIM/A.JPG'],
    ['a link above a done subfolder that does not exist yet', ['DCIM'], 'DCIM/100/A.JPG'],
    ['a link several folders above', ['a', 'b'], 'a/b/c/d/A.JPG'],
  ] as const)('a move through %s (a file is moved only into a folder proven inside the drop folder after it existed)', (_name, linkAt, relpath) => {
    it('keeps the file where it is, says the done folder leads outside the drop folder, and puts nothing in the outside folder, ever', async () => {
      const entry = await put(`phone/${relpath}`, 'abc');
      const link = path.join(drop, '.aim-done', 'phone', ...linkAt);
      await mkdir(path.dirname(link), { recursive: true });
      await symlink(outside, link, 'junction');
      writeTests.asked.length = 0;
      const out = await runAfterImport(plan({ entries: [entry] }));
      expect(out).toMatchObject({ handled: 0, stayed: 1, error: expect.stringContaining('leads outside the drop folder') });
      expect(await tree()).toEqual([`phone/${relpath}`]);
      expect(await readdir(outside, { recursive: true })).toEqual([]);
      const realDrop = await fs.promises.realpath(drop);
      for (const folder of writeTests.asked) {
        const back = path.relative(realDrop, await fs.promises.realpath(folder));
        expect(back === '' || !(back === '..' || back.startsWith(`..${path.sep}`) || path.isAbsolute(back))).toBe(true);
      }
    });
  });

  it('puts the file back when the done subfolder is swapped for a link between the proof and the move', async () => {
    const entry = await put('phone/DCIM/A.JPG', 'abc');
    const done = path.join(drop, '.aim-done', 'phone', 'DCIM');
    broken.before = async () => {
      await rm(done, { recursive: true, force: true });
      await symlink(outside, done, 'junction');
    };
    const out = await runAfterImport(plan({ entries: [entry] }));
    expect(out).toMatchObject({ handled: 0, stayed: 1 });
    expect(out.error).toContain('leads outside the drop folder');
    expect(await tree()).toEqual(['phone/DCIM/A.JPG']);
    expect(await readFile(path.join(drop, 'phone', 'DCIM', 'A.JPG'), 'utf8')).toBe('abc');
    expect(await readdir(outside, { recursive: true })).toEqual([]);
  });

  it('asks again about a done folder found swapped for a link: the next group into it is refused before anything moves', async () => {
    const first = await put('phone/DCIM/A.JPG', 'abc');
    const second = await put('phone/DCIM/B.JPG', 'defg');
    const done = path.join(drop, '.aim-done', 'phone', 'DCIM');
    broken.before = async () => {
      await rm(done, { recursive: true, force: true });
      await symlink(outside, done, 'junction');
    };
    const out = await runAfterImport(plan({ entries: [first, second] }));
    expect(out).toMatchObject({ handled: 0, stayed: 2 });
    expect(out.error).toContain('leads outside the drop folder');
    expect(broken.calls).toBe(2); // the first file's move and its put-back; the second never leaves
    expect(await tree()).toEqual(['phone/DCIM/A.JPG', 'phone/DCIM/B.JPG']);
    expect(await readdir(outside, { recursive: true })).toEqual([]);
  });

  describe('a file AIM moved out of the drop folder and could not put back is always reported (Task 214, review 3)', () => {
    const instant = (): Promise<void> => Promise.resolve();
    const swapDoneFolder = (): (() => Promise<void>) => async () => {
      const done = path.join(drop, '.aim-done', 'phone', 'DCIM');
      await rm(done, { recursive: true, force: true });
      await symlink(outside, done, 'junction');
    };

    it('says where the file is, by the real folder it landed in, and why it could not be put back', async () => {
      const entry = await put('phone/DCIM/A.JPG', 'abc');
      broken.before = swapDoneFolder();
      broken.failNth = 2; // the move is the first rename, the put-back the second
      const out = await runAfterImport(plan({ entries: [entry], wait: instant }));
      const landing = path.join(drop, '.aim-done', 'phone', 'DCIM', 'A.JPG');
      expect(out).toMatchObject({ handled: 0, stayed: 1 });
      expect(out.warnings).toHaveLength(1);
      expect(out.warnings?.[0]).toContain(landing);
      expect(out.warnings?.[0]).toContain(await fs.promises.realpath(outside));
      expect(out.warnings?.[0]).toContain('could not put it back');
      expect(out.warnings?.[0]).toContain('EPERM');
      expect(await readdir(outside)).toEqual(['A.JPG']);
      // The step's error points the right way: the warning is on a line of its own ABOVE the summary that carries this error.
      expect(out.error).toContain('named on a line of its own above');
      expect(out.error).not.toContain('next line');
    });

    it('still produces the warning when the put-back rejects with nothing at all', async () => {
      const entry = await put('phone/DCIM/A.JPG', 'abc');
      broken.before = swapDoneFolder();
      broken.failNth = 2;
      broken.failWithNothing = true;
      const out = await runAfterImport(plan({ entries: [entry], wait: instant }));
      expect(out).toMatchObject({ handled: 0, stayed: 1 });
      expect(out.warnings).toHaveLength(1);
      expect(out.warnings?.[0]).toContain('could not put it back');
      expect(out.warnings?.[0]).toContain(path.join(drop, '.aim-done', 'phone', 'DCIM', 'A.JPG'));
    });

    it('says it too when an earlier member of the step has already failed: the first error does not hide it', async () => {
      const first = await put('phone/A.JPG', 'abc');
      const second = await put('phone/DCIM/B.JPG', 'defg');
      broken.lstat = path.join(drop, 'phone', 'A.JPG');
      broken.before = swapDoneFolder();
      broken.failNth = 2;
      const out = await runAfterImport(plan({ entries: [first, second], wait: instant }));
      expect(out).toMatchObject({ handled: 0, stayed: 2 });
      expect(out.error).toContain('A.JPG');
      expect(out.error).toContain('EACCES');
      expect(out.warnings).toHaveLength(1);
      expect(out.warnings?.[0]).toContain(path.join(drop, '.aim-done', 'phone', 'DCIM', 'B.JPG'));
      expect(await readdir(outside)).toEqual(['B.JPG']);
    });

    it('says the folder the file came from is gone when that is why it could not be put back', async () => {
      const entry = await put('phone/DCIM/A.JPG', 'abc');
      broken.before = swapDoneFolder();
      broken.after = () => rm(path.join(drop, 'phone', 'DCIM'), { recursive: true, force: true });
      const out = await runAfterImport(plan({ entries: [entry], wait: instant }));
      expect(out).toMatchObject({ handled: 0, stayed: 1 });
      expect(out.warnings).toHaveLength(1);
      expect(out.warnings?.[0]).toContain('could not put it back');
      expect(out.warnings?.[0]).toContain('ENOENT');
      expect(out.warnings?.[0]).toContain('the folder it came from is not there any more');
    });

    it('claims no place for the file when the folder it was moved into is not there to be looked at afterwards', async () => {
      const entry = await put('phone/DCIM/A.JPG', 'abc');
      const done = path.join(drop, '.aim-done', 'phone', 'DCIM');
      broken.after = () => fs.promises.rename(done, `${done}-away`);
      const out = await runAfterImport(plan({ entries: [entry], wait: instant }));
      expect(out).toMatchObject({ handled: 0, stayed: 1 });
      expect(out.warnings).toHaveLength(1);
      expect(out.warnings?.[0]).toContain('was not there when looked at');
      expect(out.warnings?.[0]).toContain('does not know where the file is');
      expect(out.warnings?.[0]).not.toMatch(/ is at /);
    });

    it('retries a look at the landing folder that a sync tool or an antivirus holds for a moment, and counts the file as moved', async () => {
      const entry = await put('phone/DCIM/A.JPG', 'abc');
      const done = path.join(drop, '.aim-done', 'phone', 'DCIM');
      broken.after = () => {
        broken.realpath = { folder: done, times: 2, code: 'EBUSY' };
        return Promise.resolve();
      };
      const waits: number[] = [];
      const out = await runAfterImport(plan({ entries: [entry], wait: (ms) => { waits.push(ms); return Promise.resolve(); } }));
      expect(out).toMatchObject({ handled: 1, stayed: 0 });
      expect(out.warnings).toBeUndefined();
      expect(waits).toEqual([20, 40]);
      expect(await tree()).toEqual(['.aim-done/phone/DCIM/A.JPG']);
    });

    it('counts a file moved when the landing folder still cannot be looked at, says the check could not be made, and does not move it back on a guess', async () => {
      const entry = await put('phone/DCIM/A.JPG', 'abc');
      const done = path.join(drop, '.aim-done', 'phone', 'DCIM');
      broken.after = () => {
        broken.realpath = { folder: done, times: Number.POSITIVE_INFINITY, code: 'EPERM' };
        return Promise.resolve();
      };
      const out = await runAfterImport(plan({ entries: [entry], wait: instant }));
      expect(out).toMatchObject({ handled: 1, stayed: 0 });
      expect(out.warnings).toHaveLength(1);
      expect(out.warnings?.[0]).toContain('could not be made');
      expect(out.warnings?.[0]).toContain('proven inside the drop folder earlier in this step');
      expect(out.warnings?.[0]).not.toContain('a moment before');
      expect(out.warnings?.[0]).toContain('EPERM');
      expect(out.warnings?.[0]).toContain(path.join(done, 'A.JPG'));
      expect(await tree()).toEqual(['.aim-done/phone/DCIM/A.JPG']);
    });

    it('does not retry a look that fails with a code that is no transient refusal (EIO), counts the file moved and says why the check could not be made', async () => {
      const entry = await put('phone/DCIM/A.JPG', 'abc');
      const done = path.join(drop, '.aim-done', 'phone', 'DCIM');
      broken.after = () => {
        broken.realpath = { folder: done, times: 1, code: 'EIO' };
        return Promise.resolve();
      };
      const waits: number[] = [];
      const out = await runAfterImport(plan({ entries: [entry], wait: (ms) => { waits.push(ms); return Promise.resolve(); } }));
      expect(out).toMatchObject({ handled: 1, stayed: 0 });
      expect(waits).toEqual([]);
      expect(out.warnings).toHaveLength(1);
      expect(out.warnings?.[0]).toContain('could not be made');
      expect(out.warnings?.[0]).toContain('EIO');
      expect(await tree()).toEqual(['.aim-done/phone/DCIM/A.JPG']);
    });
  });

  it('has no done folder under delete: a done folder that is a link out does not keep a group that is deleted (R928)', async () => {
    const entries = await pair();
    await mkdir(path.join(drop, '.aim-done', 'phone', 'private', 'M4ROOT'), { recursive: true });
    await symlink(outside, path.join(drop, '.aim-done', 'phone', 'private', 'M4ROOT', 'SUB'), 'junction');
    const out = await runAfterImport(plan({ entries, policy: 'delete' }));
    expect(out).toMatchObject({ handled: 2, stayed: 0, split: [] });
    expect(await tree()).toEqual([]);
    expect(await readdir(outside)).toEqual([]);
  });

  it('still moves a group whose members can all be judged', async () => {
    const entries = await pair();
    const out = await runAfterImport(plan({ entries }));
    expect(out).toMatchObject({ handled: 2, stayed: 0, split: [] });
  });
});

describe('sidecarsOfClips: the group of a clip in the folder (R883)', () => {
  it('finds the files the pairing table ties to the clips, with their size and time now, and nothing else', async () => {
    await put('phone/DCIM/A.CR3');
    await put('phone/DCIM/A.xmp', '<x/>');
    await put('phone/DCIM/B.xmp', '<y/>');
    await put('phone/DCIM/A.txt');
    await put('phone/DCIM/.hidden/A.xmp');
    const found = await sidecarsOfClips(path.join(drop, 'phone'), true, ['DCIM/A.CR3']);
    expect(found).toEqual([{ relpath: 'DCIM/A.xmp', size: 4, mtime: MTIME }]);
  });

  it('lists the top level only for the root card, and none for a folder that is not there or no clip', async () => {
    await put('top.CR3');
    await put('top.xmp');
    await put('inner/top.xmp');
    expect((await sidecarsOfClips(drop, false, ['top.CR3'])).map((e) => e.relpath)).toEqual(['top.xmp']);
    expect(await sidecarsOfClips(path.join(drop, 'missing'), true, ['top.CR3'])).toEqual([]);
    expect(await sidecarsOfClips(drop, false, [])).toEqual([]);
  });
});

describe('runAfterImport: a move the system refuses for a moment is retried (Task 185)', () => {
  const refused = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: operation not permitted, rename`), { code });

  /** Refuses the first `failures` renames of the file system with `code`, then calls through. */
  function refuseFirst(failures: number, code: string) {
    const real = fs.promises.rename.bind(fs.promises);
    let n = 0;
    return vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      n += 1;
      if (n <= failures) throw refused(code);
      return real(from, to);
    });
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([1, 3, 6])('moves the file once, nothing lost or duplicated, when the rename is refused %i times first', async (failures) => {
    const clip = await put('phone/A.CR3', 'raw');
    const spy = refuseFirst(failures, 'EBUSY');
    const out = await runAfterImport(plan({ entries: [clip] }));
    expect(out).toMatchObject({ handled: 1, stayed: 0 });
    expect(spy).toHaveBeenCalledTimes(failures + 1);
    expect(await tree()).toEqual(['.aim-done/phone/A.CR3']);
    expect(await readFile(path.join(drop, '.aim-done', 'phone', 'A.CR3'), 'utf8')).toBe('raw');
  });

  it('refused seven times: the original error surfaces and the source file is still in place', async () => {
    const clip = await put('phone/A.CR3', 'raw');
    const spy = refuseFirst(Infinity, 'EPERM');
    const out = await runAfterImport(plan({ entries: [clip] }));
    expect(spy).toHaveBeenCalledTimes(7);
    expect(out).toMatchObject({ handled: 0, stayed: 1 });
    expect(out.error).toContain('EPERM');
    expect(await tree()).toEqual(['phone/A.CR3']);
    expect(await readFile(path.join(drop, 'phone', 'A.CR3'), 'utf8')).toBe('raw');
  });
});
