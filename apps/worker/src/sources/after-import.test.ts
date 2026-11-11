import { chmod, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DEFAULT_DONE_DIR, effectiveAfterImport, entriesToHandle, isDoneDirName, keptRows, runAfterImport, dropFolderWritable, sidecarsOfClips } from './after-import.ts';
import type { AfterImportEntry, AfterImportPlan, AfterImportRow } from './after-import.ts';

const MTIME = Date.parse('2026-10-23T14:30:00Z');

let drop: string;

beforeEach(async () => {
  drop = await mkdtemp(path.join(tmpdir(), 'aim-after-import-'));
});

afterEach(async () => {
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

  it('lets a sidecar row follow a clip the job IMPORTED (R664, R725), and only then', () => {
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
    // IMG_4.CR3 is taken (imported before), but its sidecar may never have been offered to an exporter: it stays (R725).
    expect(entriesToHandle(rows).map((e) => e.relpath)).toEqual(['DCIM/IMG_1.CR3', 'DCIM/IMG_4.CR3', 'DCIM/IMG_1.xmp']);
  });

  it('keeps a sidecar that also pairs with a clip the step does not take (R725)', () => {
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
    expect(entriesToHandle(rows).map((e) => e.relpath)).toEqual(['DCIM/A.CR3', 'DCIM/B.CR3', 'DCIM/C.CR3', 'DCIM/D.CR3', 'DCIM/D.xmp']);
  });

  it('carries the size and mtime the job saw, and ignores rows with no relpath', () => {
    expect(entriesToHandle([row('a.jpg', 'imported'), { relpath: null, size: 1, mtime: 1, status: 'imported', reason: null, landed: true }])).toEqual([
      { relpath: 'a.jpg', size: 3, mtime: MTIME },
    ]);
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

  it('moves it with a clip imported before too: the sidecar was never offered to a destination, so there is nothing to prove', () => {
    const rows = [row('DCIM/A.CR3', 'skipped', 'already_imported'), unowed('DCIM/A.xmp')];
    expect(entriesToHandle(rows, 'move').map((e) => e.relpath)).toEqual(['DCIM/A.CR3', 'DCIM/A.xmp']);
  });

  it('does not make an owed sidecar of a clip imported before hold the clip back, and does not take it', () => {
    const rows = [row('DCIM/A.CR3', 'skipped', 'already_imported'), { ...row('DCIM/A.xmp', 'ignored', 'sidecar', false), owed: true }];
    expect(entriesToHandle(rows, 'move').map((e) => e.relpath)).toEqual(['DCIM/A.CR3']);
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

describe('dropFolderWritable', () => {
  it('is true for a folder the process can write, and for one that does not exist yet', async () => {
    expect(await dropFolderWritable(drop)).toBe(true);
    expect(await dropFolderWritable(path.join(drop, 'missing'))).toBe(true);
  });

  // A permission bit means nothing to root or on Windows; the Linux lane runs this as the unprivileged user.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('is false for a read-only folder', async () => {
    const ro = path.join(drop, 'ro');
    await mkdir(ro);
    await chmod(ro, 0o555);
    expect(await dropFolderWritable(ro)).toBe(false);
    await chmod(ro, 0o755);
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
