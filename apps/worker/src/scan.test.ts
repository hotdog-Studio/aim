import { importedFileExporters, importedFiles, jobFiles, jobs, migrateDb, openDb, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { SourceFile, SourceSession } from '@aim/core/plugins';
import { DEFAULT_EXTENSIONS, parseExtensions } from '@aim/core/settings';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fixtureCard } from '../../../test/helpers/cards.ts';
import { hashFile } from './hash.ts';
import { DirSession } from './sources/dir-session.ts';
import {
  ContentHashes,
  classifyFile,
  dedupeKey,
  loadImportedHashes,
  loadImportedIndex,
  loadImportedKeys,
  loadImportedRows,
  loadListedIgnored,
  scanVolume,
  sizeMtimeKey,
} from './scan.ts';
import type { ImportedEntry, ScannedFile } from './scan.ts';

const extensions = new Set(['jpg', 'arw', 'mp4']);
const f = (relpath: string, size = 10, mtime = 100, readError?: string): SourceFile =>
  readError === undefined ? { relpath, size, mtime } : { relpath, size, mtime, readError };
const HASH = 'a'.repeat(32);
const OTHER_HASH = 'b'.repeat(32);

function stub(files: SourceFile[], kind?: SourceSession['kind']): SourceSession {
  return {
    volumeId: 'vol',
    kind,
    hasCameraFolders: () => Promise.resolve(true),
    list: async function* () {
      for (const file of files) yield file;
    },
    materialize: () => Promise.reject(new Error('unused')),
    close: () => Promise.resolve(),
  } as unknown as SourceSession;
}

/** The index holding `relpath` (size 10, mtime 100) from job `jobId`, for `exporters`: every instance by default (indexed before 0003). */
const indexed = (relpath: string, jobId: number, exporters: ImportedEntry['exporters'] = 'all'): Map<string, ImportedEntry> =>
  new Map([[dedupeKey('vol', relpath, 10, 100), { jobId, exporters }]]);

const base = { requireDcim: true, extensions, sidecars: true, imported: new Map<string, ImportedEntry>(), instances: ['nas'] };

describe('classifyFile', () => {
  const opts = { volumeId: 'vol', extensions, imported: new Map<string, ImportedEntry>(), instances: ['nas'] };

  it('ignores non-listed extensions as file_type', () => {
    expect(classifyFile(f('DCIM/100/GOPR0001.LRV'), opts)).toEqual({
      status: 'ignored',
      reason: 'file_type',
    });
  });

  it('ignores hidden files', () => {
    expect(classifyFile(f('DCIM/100/._DSC.JPG'), opts)).toEqual({
      status: 'ignored',
      reason: 'hidden',
    });
  });

  it('ignores a file in a Windows system folder at the top of the volume, like a hidden one (D63)', () => {
    expect(classifyFile(f('System Volume Information/x.jpg'), opts)).toEqual({ status: 'ignored', reason: 'hidden' });
    expect(classifyFile(f('$RECYCLE.BIN/S-1-5/x.jpg'), opts)).toEqual({ status: 'ignored', reason: 'hidden' });
    expect(classifyFile(f('recycler/x.jpg'), opts)).toEqual({ status: 'ignored', reason: 'hidden' });
    expect(classifyFile(f('DCIM/RECYCLER/x.jpg'), opts)).toEqual({ status: 'pending' });
  });

  it('skips already imported files with the previous job id', () => {
    const imported = indexed('DCIM/100/A.JPG', 7);
    expect(classifyFile(f('DCIM/100/A.JPG'), { ...opts, imported })).toEqual({
      status: 'skipped',
      reason: 'already_imported',
      previousJobId: 7,
    });
  });

  it('treats a different size as pending', () => {
    const imported = indexed('DCIM/100/A.JPG', 7);
    expect(classifyFile(f('DCIM/100/A.JPG', 11), { ...opts, imported })).toEqual({
      status: 'pending',
    });
  });

  it('runs a known file only for the instances without a record', () => {
    const two = { ...opts, instances: ['nas', 'backup'] };
    const a = f('DCIM/100/A.JPG');
    expect(classifyFile(a, { ...two, imported: indexed(a.relpath, 1, new Set(['nas'])) })).toEqual({
      status: 'pending',
      only: ['backup'],
    });
    const skipped = { status: 'skipped', reason: 'already_imported', previousJobId: 1 };
    expect(classifyFile(a, { ...two, imported: indexed(a.relpath, 1, new Set(['nas', 'backup'])) })).toEqual(skipped);
    expect(classifyFile(a, { ...two, imported: indexed(a.relpath, 1, 'all') })).toEqual(skipped);
    expect(classifyFile(a, two)).toEqual({ status: 'pending' });
  });

  it('lists the missing instances in the job order, ignoring records of instances the job does not run', () => {
    const imported = indexed('DCIM/100/A.JPG', 2, new Set(['usb', 'cloud']));
    expect(classifyFile(f('DCIM/100/A.JPG'), { ...opts, imported, instances: ['nas', 'cloud', 'backup'] })).toEqual({
      status: 'pending',
      only: ['nas', 'backup'],
    });
  });

  describe('with the imported files by size and mtime (a drop folder, R345, R728)', () => {
    const imported = { relpath: 'Camera/A.JPG', jobId: 4, checksum: HASH };
    const bySizeMtime = new Map([[sizeMtimeKey(10, 100), [imported]]]);
    const skipped = { status: 'skipped', reason: 'already_imported', previousJobId: 4 };

    it('skips a file new by its key with the basename, size and mtime of an imported file: a move, already imported', () => {
      expect(classifyFile(f('Trip/A.JPG'), { ...opts, bySizeMtime })).toEqual(skipped);
    });

    it('keeps a file with another basename pending: the size and mtime alone are not a rename (a burst twin)', () => {
      expect(classifyFile(f('B.JPG'), { ...opts, bySizeMtime })).toEqual({ status: 'pending' });
    });

    it('skips a file with another basename whose bytes the scan found equal to the imported file (sameContent)', () => {
      const sameContent = new Map([['A renamed.JPG', imported]]);
      expect(classifyFile(f('A renamed.JPG'), { ...opts, bySizeMtime, sameContent })).toEqual(skipped);
    });

    it('takes the imported file of the same basename among several that share the size and mtime', () => {
      const burst = new Map([[sizeMtimeKey(10, 100), [{ relpath: 'Camera/B.JPG', jobId: 3, checksum: OTHER_HASH }, imported]]]);
      expect(classifyFile(f('Trip/A.JPG'), { ...opts, bySizeMtime: burst })).toEqual(skipped);
    });

    it('keeps a file with another size or mtime pending', () => {
      expect(classifyFile(f('A.JPG', 11), { ...opts, bySizeMtime })).toEqual({ status: 'pending' });
      expect(classifyFile(f('A.JPG', 10, 101), { ...opts, bySizeMtime })).toEqual({ status: 'pending' });
    });

    it('runs a moved file for the instances that lack the imported file, an exporter added since its import', () => {
      const two = { ...opts, bySizeMtime, instances: ['nas', 'backup'] };
      const record = indexed('Camera/A.JPG', 4, new Set(['nas']));
      expect(classifyFile(f('Trip/A.JPG'), { ...two, imported: record })).toEqual({ status: 'pending', only: ['backup'] });
    });

    it('skips a moved file every instance has, with the old job id', () => {
      const two = { ...opts, bySizeMtime, instances: ['nas', 'backup'] };
      const all = indexed('Camera/A.JPG', 4, new Set(['nas', 'backup']));
      expect(classifyFile(f('Trip/A.JPG'), { ...two, imported: all })).toEqual(skipped);
      expect(classifyFile(f('Trip/A.JPG'), { ...two, imported: indexed('Camera/A.JPG', 4, 'all') })).toEqual(skipped);
    });

    it('classifies a file known by its own key by that key: re-run for the instances without a record of it', () => {
      const two = { ...opts, bySizeMtime, instances: ['nas', 'backup'] };
      expect(classifyFile(f('Camera/A.JPG'), { ...two, imported: indexed('Camera/A.JPG', 4, new Set(['nas'])) })).toEqual({ status: 'pending', only: ['backup'] });
    });
  });

  it('fails entries with a readError', () => {
    expect(classifyFile(f('DCIM/100/A.JPG', 0, 0, 'EIO'), opts)).toEqual({
      status: 'failed',
      reason: 'read_error',
      error: 'EIO',
    });
  });

  it('calls a hidden file that cannot be read hidden, not failed: nobody asked for it', () => {
    expect(classifyFile(f('DCIM/100/._DSC.JPG', 0, 0, 'EACCES'), opts)).toEqual({ status: 'ignored', reason: 'hidden' });
  });

  it('fails a file of a type nobody lists when it cannot be read, as it fails any other: the read error comes before the type', () => {
    expect(classifyFile(f('DCIM/100/GOPR0001.LRV', 0, 0, 'EIO'), opts)).toEqual({ status: 'failed', reason: 'read_error', error: 'EIO' });
  });

  it('takes a file of size 0 and mtime 0 as a file with that key: pending, then already imported', () => {
    expect(classifyFile(f('DCIM/100/Z.JPG', 0, 0), opts)).toEqual({ status: 'pending' });
    const imported = new Map([[dedupeKey('vol', 'DCIM/100/Z.JPG', 0, 0), { jobId: 3, exporters: 'all' as const }]]);
    expect(classifyFile(f('DCIM/100/Z.JPG', 0, 0), { ...opts, imported })).toEqual({ status: 'skipped', reason: 'already_imported', previousJobId: 3 });
  });

  it('fails an unreadable directory entry whatever its name', () => {
    expect(classifyFile(f('DCIM/101X', 0, 0, 'EACCES'), opts)).toEqual({
      status: 'failed',
      reason: 'read_error',
      error: 'EACCES',
    });
  });

  describe('with the card’s hashes (an upload, R251)', () => {
    const hashes = new Map([[HASH, [dedupeKey('vol', 'DCIM/100/A.JPG', 10, 100)]]]);
    /** A fresh copy of A.JPG as a phone hands it over: a new name and modified time, the same bytes. */
    const copy: SourceFile = { relpath: 'IMG_0001.JPG', size: 10, mtime: 999, xxh128: HASH };
    const two = { ...opts, hashes, instances: ['nas', 'immich'] };

    it('skips a file whose hash maps to a key every instance has, with that key’s job, although its own key is new', () => {
      const imported = indexed('DCIM/100/A.JPG', 7, new Set(['nas', 'immich']));
      expect(classifyFile(copy, { ...two, imported })).toEqual({ status: 'skipped', reason: 'already_imported', previousJobId: 7 });
    });

    it('runs a file whose hash maps to a key one instance has only for the others (GC7)', () => {
      const imported = indexed('DCIM/100/A.JPG', 7, new Set(['nas']));
      expect(classifyFile(copy, { ...two, imported })).toEqual({ status: 'pending', only: ['immich'] });
    });

    it('classifies a file whose hash is unknown, or maps to a key the index lacks, by its own key', () => {
      const own = { ...f('DCIM/100/B.JPG'), xxh128: OTHER_HASH };
      const imported = indexed('DCIM/100/B.JPG', 4);
      expect(classifyFile(own, { ...two, imported })).toEqual({ status: 'skipped', reason: 'already_imported', previousJobId: 4 });
      const stale = new Map([[OTHER_HASH, [dedupeKey('vol', 'FORGOTTEN.JPG', 1, 1)]]]);
      expect(classifyFile(own, { ...two, hashes: stale, imported })).toEqual({ status: 'skipped', reason: 'already_imported', previousJobId: 4 });
      expect(classifyFile({ ...copy, xxh128: OTHER_HASH }, { ...two, imported })).toEqual({ status: 'pending' });
    });

    it('merges every key the hash was imported under with its own key: an instance that has the bytes under any name has them (R253)', () => {
      const [k1, k2, own] = [dedupeKey('vol', 'IMG_0001.JPG', 10, 1), dedupeKey('vol', 'IMG_0001.JPG', 10, 2), dedupeKey('vol', copy.relpath, 10, 999)];
      const across = new Map([[HASH, [k1, k2]]]);
      const entries = (...e: Array<[string, ImportedEntry]>) => new Map<string, ImportedEntry>(e);
      // Each instance under a different key of the same bytes: the latest job is the one linked.
      const split = entries([k1, { jobId: 1, exporters: new Set(['nas']) }], [k2, { jobId: 2, exporters: new Set(['immich']) }]);
      expect(classifyFile(copy, { ...two, hashes: across, imported: split })).toEqual({ status: 'skipped', reason: 'already_imported', previousJobId: 2 });
      // The file's own key counts as well as the hash's.
      const withOwn = entries([k1, { jobId: 1, exporters: new Set(['nas']) }], [own, { jobId: 5, exporters: new Set(['immich']) }]);
      expect(classifyFile(copy, { ...two, hashes: across, imported: withOwn })).toEqual({ status: 'skipped', reason: 'already_imported', previousJobId: 5 });
      // A key indexed before migration 0003 counts for every instance.
      const legacy = entries([k1, { jobId: 3, exporters: new Set(['usb']) }], [k2, { jobId: 1, exporters: 'all' }]);
      expect(classifyFile(copy, { ...two, hashes: across, imported: legacy })).toEqual({ status: 'skipped', reason: 'already_imported', previousJobId: 3 });
      // The union still lacks `immich`.
      const nasOnly = entries([k1, { jobId: 1, exporters: new Set(['nas']) }], [k2, { jobId: 2, exporters: new Set(['usb']) }]);
      expect(classifyFile(copy, { ...two, hashes: across, imported: nasOnly })).toEqual({ status: 'pending', only: ['immich'] });
    });
  });

  describe('three uploads of the same bytes, each with a new modified time (R253)', () => {
    let db: Db | undefined;
    afterEach(() => {
      db?.sqlite.close();
      db = undefined;
    });

    /** The photo as the phone hands it over on pick `pick`: the same name, size and bytes, a new modified time. */
    const pick = (n: number): SourceFile => ({ relpath: 'IMG_0001.JPG', size: 5, mtime: 1000 * n, xxh128: HASH });
    const key = (n: number) => ({ volume_id: 'vol', relpath: 'IMG_0001.JPG', size: 5, mtime: 1000 * n });

    it('exports to each instance once: the third pick is already imported, linked to the second job', () => {
      db = openDb(':memory:');
      migrateDb(db);
      const d = db;
      const classify = (n: number) =>
        classifyFile(pick(n), { ...opts, instances: ['nas', 'immich'], imported: loadImportedKeys(d, 'vol'), hashes: loadImportedHashes(d, 'vol') });
      d.insert(volumes).values({ id: 'vol' }).run();
      d.insert(jobs).values([{ id: 1, volume_id: 'vol', status: 'partial' }, { id: 2, volume_id: 'vol', status: 'success' }]).run();
      // Job 1 sent pick 1: nas did it, immich failed, so the row is partial and only nas has a record.
      d.insert(jobFiles).values({ job_id: 1, relpath: 'IMG_0001.JPG', size: 5, mtime: 1000, checksum: HASH, status: 'partial' }).run();
      d.insert(importedFileExporters).values({ ...key(1), exporter_id: 'nas', job_id: 1 }).run();
      expect(classify(2)).toEqual({ status: 'pending', only: ['immich'] });
      // Job 2 sent pick 2 to immich alone; its records sit under pick 2's key.
      d.insert(jobFiles).values({ job_id: 2, relpath: 'IMG_0001.JPG', size: 5, mtime: 2000, checksum: HASH, status: 'imported' }).run();
      d.insert(importedFiles).values({ ...key(2), job_id: 2 }).run();
      d.insert(importedFileExporters).values({ ...key(2), exporter_id: 'immich', job_id: 2 }).run();
      expect(classify(3)).toEqual({ status: 'skipped', reason: 'already_imported', previousJobId: 2 });
    });
  });
});

describe('scanVolume', () => {
  it('hands the job’s cancel to the session’s listing (Task 202 fix round 2), so a listing that can stop is stopped by it', async () => {
    const seen: Array<AbortSignal | undefined> = [];
    const session: SourceSession = {
      ...stub([f('DCIM/100/A.JPG')]),
      list: async function* (signal?: AbortSignal) {
        seen.push(signal);
        yield f('DCIM/100/A.JPG');
      },
    };
    const controller = new AbortController();

    await scanVolume(session, { ...base, signal: controller.signal });
    await scanVolume(session, base);
    expect(seen).toEqual([controller.signal, undefined]);
  });

  it('requireDcim true scans only DCIM (case-insensitive)', async () => {
    const out = await scanVolume(
      stub([f('DCIM/100/A.JPG'), f('dcim/100/B.JPG'), f('REC001.MP4')]),
      base,
    );
    expect(out.map((x) => x.relpath)).toEqual(['DCIM/100/A.JPG', 'dcim/100/B.JPG']);
  });

  it('requireDcim true scans every known camera root, a RED .RDM folder and a top-level .braw file', async () => {
    const relpaths = [
      'PRIVATE/M4ROOT/CLIP/C0001.MP4',
      'private/avchd/BDMV/STREAM/00000.MTS',
      'XDROOT/Clip/C0001.MXF',
      'CONTENTS/VIDEO/0001AB.MXF',
      'A001_C001.RDM/A001_C001.RDC/A001_C001_001.R3D',
      'POCKET_C0001.braw',
    ];
    const out = await scanVolume(stub(relpaths.map((r) => f(r))), { ...base, extensions: new Set(['mp4', 'mts', 'mxf', 'r3d', 'braw']) });
    expect(out.map((x) => x.relpath).sort((a, b) => a.localeCompare(b))).toEqual([...relpaths].sort((a, b) => a.localeCompare(b)));
  });

  it('requireDcim true leaves out media outside the camera roots', async () => {
    const out = await scanVolume(stub([f('Backup/IMG_1.JPG'), f('PRIVATE/OTHER/A.MP4'), f('REC001.MP4')]), base);
    expect(out).toEqual([]);
  });

  it('requireDcim true leaves out a DCIM folder that is not at the top of the card', async () => {
    const out = await scanVolume(stub([f('MISC/DCIM/x.jpg'), f('Backup/dcim/y.jpg'), f('DCIM/100/A.JPG')]), base);
    expect(out.map((x) => x.relpath)).toEqual(['DCIM/100/A.JPG']);
  });

  it('finds nothing on an empty volume, whether or not it needs DCIM', async () => {
    expect(await scanVolume(stub([]), base)).toEqual([]);
    expect(await scanVolume(stub([]), { ...base, requireDcim: false })).toEqual([]);
  });

  it('requireDcim true inventories an unreadable camera root as failed', async () => {
    const out = await scanVolume(stub([f('PRIVATE/M4ROOT', 0, 0, 'EACCES'), f('DCIM', 0, 0, 'EACCES')]), base);
    expect(out.map((x) => [x.relpath, x.classification.status])).toEqual([
      ['DCIM', 'failed'],
      ['PRIVATE/M4ROOT', 'failed'],
    ]);
  });

  it('trusts the flag: a session with a kind is scanned whole when requireDcim is false', async () => {
    const out = await scanVolume(stub([f('IMG_1.JPG')], 'drop'), { ...base, requireDcim: false });
    expect(out.map((x) => x.relpath)).toEqual(['IMG_1.JPG']);
  });

  it('requireDcim false scans everything', async () => {
    const out = await scanVolume(stub([f('REC001.MP4'), f('DCIM/100/A.JPG')]), {
      ...base,
      requireDcim: false,
    });
    expect(out.map((x) => x.relpath)).toEqual(['DCIM/100/A.JPG', 'REC001.MP4']);
  });

  describe('a drop folder’s file with the size and mtime of an imported one (R345, R728)', () => {
    const SIZE = 10;
    const MTIME = 100;
    let dir: string | undefined;
    afterEach(async () => {
      if (dir !== undefined) await rm(dir, { recursive: true, force: true });
      dir = undefined;
    });

    /** A drop folder holding `files` (bytes by relpath, each of size 10 and mtime 100), and a session over it that records its reads. */
    async function dropOf(files: Record<string, string>): Promise<{ session: DirSession; reads: string[] }> {
      dir = await mkdtemp(path.join(tmpdir(), 'aim-scan-drop-'));
      for (const [relpath, bytes] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(dir, relpath)), { recursive: true });
        await writeFile(path.join(dir, relpath), bytes);
        await utimes(path.join(dir, relpath), MTIME / 1000, MTIME / 1000);
      }
      const session = new DirSession('vol', dir, () => Promise.resolve(), { kind: 'drop' });
      const reads: string[] = [];
      const materialize = session.materialize.bind(session);
      session.materialize = (file: SourceFile) => {
        reads.push(file.relpath);
        return materialize(file);
      };
      return { session, reads };
    }

    const BYTES = '0123456789';
    const OTHER_BYTES = 'abcdefghij';
    const sumOf = async (bytes: string): Promise<string> => {
      const folder = await mkdtemp(path.join(tmpdir(), 'aim-scan-sum-'));
      try {
        await writeFile(path.join(folder, 'f'), bytes);
        return (await hashFile(path.join(folder, 'f'))).xxh128;
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    };
    /** `Camera/IMG_1.JPG` imported in job 2 with `checksum` (none: null). */
    const importedWith = (checksum: string | null) => new Map([[sizeMtimeKey(SIZE, MTIME), [{ relpath: 'Camera/IMG_1.JPG', jobId: 2, checksum }]]]);
    const opts = (bySizeMtime: ReturnType<typeof importedWith>) => ({ ...base, requireDcim: false, bySizeMtime });

    it('skips a moved file, the same basename in another folder, without reading it', async () => {
      const { session, reads } = await dropOf({ 'Holiday/IMG_1.JPG': OTHER_BYTES });
      const [moved] = await scanVolume(session, opts(importedWith(await sumOf(BYTES))));
      expect(moved?.classification).toEqual({ status: 'skipped', reason: 'already_imported', previousJobId: 2 });
      expect(reads).toEqual([]);
    });

    it('skips a renamed copy: another basename whose bytes hash to the imported file’s checksum', async () => {
      const { session, reads } = await dropOf({ 'Holiday/Day 1.JPG': BYTES });
      const [copy] = await scanVolume(session, opts(importedWith(await sumOf(BYTES))));
      expect(copy?.classification).toEqual({ status: 'skipped', reason: 'already_imported', previousJobId: 2 });
      expect(reads).toEqual(['Holiday/Day 1.JPG']);
    });

    it('carries the XXH128 that proved a renamed copy, and none for a moved file matched by its name alone (RX-11, R720)', async () => {
      const { session } = await dropOf({ 'Holiday/Day 1.JPG': BYTES, 'Trip/IMG_1.JPG': OTHER_BYTES });
      const files = await scanVolume(session, opts(importedWith(await sumOf(BYTES))));
      expect(files.map((x) => [x.relpath, x.contentSum])).toEqual([
        ['Holiday/Day 1.JPG', await sumOf(BYTES)],
        ['Trip/IMG_1.JPG', undefined],
      ]);
    });

    it('imports a burst twin: another basename, the same size and mtime, other bytes', async () => {
      const { session } = await dropOf({ 'DSC00002.ARW': OTHER_BYTES });
      const [twin] = await scanVolume(session, opts(importedWith(await sumOf(BYTES))));
      expect(twin?.classification).toEqual({ status: 'pending' });
    });

    it('matches no other basename by content when the imported record has no checksum, and does not read the file', async () => {
      const { session, reads } = await dropOf({ 'Day 1.JPG': BYTES });
      const [file] = await scanVolume(session, opts(importedWith(null)));
      expect(file?.classification).toEqual({ status: 'pending' });
      expect(reads).toEqual([]);
    });

    it('compares with every imported file of that size and mtime, the second shot of a burst too', async () => {
      const burst = new Map([
        [
          sizeMtimeKey(SIZE, MTIME),
          [
            { relpath: 'Camera/IMG_1.JPG', jobId: 2, checksum: await sumOf(OTHER_BYTES) },
            { relpath: 'Camera/IMG_2.JPG', jobId: 3, checksum: await sumOf(BYTES) },
          ],
        ],
      ]);
      const { session, reads } = await dropOf({ 'Day 1.JPG': BYTES });
      const [copy] = await scanVolume(session, opts(burst));
      expect(copy?.classification).toEqual({ status: 'skipped', reason: 'already_imported', previousJobId: 3 });
      // Two checksummed candidates, one read of the new file.
      expect(reads).toEqual(['Day 1.JPG']);
    });

    it('reads a renamed copy once per worker run: a later scan takes its hash from the cache (R742)', async () => {
      const { session, reads } = await dropOf({ 'Day 1.JPG': BYTES });
      const hashCache = new ContentHashes();
      const checksum = await sumOf(BYTES);
      const scan = () => scanVolume(session, { ...opts(importedWith(checksum)), hashCache });
      const [first] = await scan();
      const [again] = await scan();
      expect([first?.classification, again?.classification]).toEqual(Array(2).fill({ status: 'skipped', reason: 'already_imported', previousJobId: 2 }));
      expect(reads).toEqual(['Day 1.JPG']);
    });

    it('reads a renamed copy again once its size or mtime changed after the cached read (the cache key is the dedupe key)', async () => {
      const { session, reads } = await dropOf({ 'Day 1.JPG': BYTES });
      const hashCache = new ContentHashes();
      const checksum = await sumOf(BYTES);
      const candidates = (size: number, mtime: number) => new Map([[sizeMtimeKey(size, mtime), [{ relpath: 'Camera/IMG_1.JPG', jobId: 2, checksum }]]]);
      await scanVolume(session, { ...opts(candidates(SIZE, MTIME)), hashCache });
      const file = path.join(dir ?? '', 'Day 1.JPG');

      await utimes(file, 2, 2);
      await scanVolume(session, { ...opts(candidates(SIZE, 2000)), hashCache });
      await writeFile(file, `${BYTES}!`);
      await utimes(file, 2, 2);
      await scanVolume(session, { ...opts(candidates(SIZE + 1, 2000)), hashCache });
      expect(reads).toEqual(['Day 1.JPG', 'Day 1.JPG', 'Day 1.JPG']);
    });

    it('drops the oldest hash first once the cache is full', () => {
      const cache = new ContentHashes(2);
      cache.set('a', '1');
      cache.set('b', '2');
      cache.set('a', '1');
      cache.set('c', '3');
      expect([cache.size, cache.get('a'), cache.get('b'), cache.get('c')]).toEqual([2, '1', undefined, '3']);
    });

    it('leaves a file it cannot read unmatched: it imports, and its export reports the read error', async () => {
      const { session } = await dropOf({ 'Day 1.JPG': BYTES });
      session.materialize = () => Promise.resolve(path.join(dir ?? '', 'missing.JPG'));
      const warnings: string[] = [];
      const [file] = await scanVolume(session, { ...opts(importedWith(await sumOf(BYTES))), warn: (line) => warnings.push(line) });
      expect(file?.classification).toEqual({ status: 'pending' });
      expect(warnings).toEqual([expect.stringMatching(/^Could not compare Day 1\.JPG with an earlier import: .*; it is imported as new$/)]);
    });

    it('stops under the job’s cancel instead of leaving the file unmatched', async () => {
      const { session } = await dropOf({ 'Day 1.JPG': BYTES });
      const controller = new AbortController();
      controller.abort();
      await expect(scanVolume(session, { ...opts(importedWith(await sumOf(BYTES))), signal: controller.signal })).rejects.toThrow();
    });

    it('runs a renamed copy for an exporter added since its import', async () => {
      const { session } = await dropOf({ 'Day 1.JPG': BYTES });
      const imported = new Map([[dedupeKey('vol', 'Camera/IMG_1.JPG', SIZE, MTIME), { jobId: 2, exporters: new Set(['nas']) }]]);
      const [copy] = await scanVolume(session, { ...opts(importedWith(await sumOf(BYTES))), imported, instances: ['nas', 'backup'] });
      expect(copy?.classification).toEqual({ status: 'pending', only: ['backup'] });
    });

    it('reads nothing on a card or an upload, which keep such a file pending', async () => {
      const candidates = importedWith(await sumOf(BYTES));
      const [card] = await scanVolume(stub([f('DCIM/100/IMG_1 copy.JPG')]), opts(candidates));
      expect(card?.classification).toEqual({ status: 'pending' });
      const [upload] = await scanVolume(stub([f('IMG_1 copy.JPG')], 'upload'), opts(candidates));
      expect(upload?.classification).toEqual({ status: 'pending' });
    });
  });

  it('classifies with the card’s hashes when it is given them', async () => {
    const out = await scanVolume(stub([{ relpath: 'IMG_1.JPG', size: 10, mtime: 5, xxh128: HASH }], 'upload'), {
      ...base,
      requireDcim: false,
      imported: indexed('DCIM/100/A.JPG', 3),
      hashes: new Map([[HASH, [dedupeKey('vol', 'DCIM/100/A.JPG', 10, 100)]]]),
    });
    expect(out[0]?.classification).toEqual({ status: 'skipped', reason: 'already_imported', previousJobId: 3 });
  });

  it('marks videos', async () => {
    const [v, p] = await scanVolume(stub([f('DCIM/1/A.MP4'), f('DCIM/1/B.JPG')]), base);
    expect(v?.kind).toBe('video');
    expect(p?.kind).toBe('photo');
    expect(v?.ext).toBe('mp4');
  });

  it('attaches sidecars to a pending parent', async () => {
    const out = await scanVolume(stub([f('DCIM/100/DSC.xmp'), f('DCIM/100/DSC.ARW')]), base);
    expect(out[0]?.relpath).toBe('DCIM/100/DSC.ARW');
    expect(out[0]?.sidecars).toEqual(['DCIM/100/DSC.xmp']);
    expect(out[1]?.classification).toEqual({ status: 'ignored', reason: 'sidecar' });
  });

  it('leaves sidecars as file_type when sidecars is false', async () => {
    const out = await scanVolume(stub([f('DCIM/100/DSC.ARW'), f('DCIM/100/DSC.xmp')]), {
      ...base,
      sidecars: false,
    });
    expect(out[0]?.sidecars).toEqual([]);
    expect(out[1]?.classification).toEqual({ status: 'ignored', reason: 'file_type' });
  });

  it('marks but does not attach a sidecar of a skipped parent', async () => {
    const imported = indexed('DCIM/100/DSC.ARW', 3);
    const out = await scanVolume(stub([f('DCIM/100/DSC.ARW'), f('DCIM/100/DSC.xmp')]), {
      ...base,
      imported,
    });
    expect(out[0]?.classification.status).toBe('skipped');
    expect(out[0]?.sidecars).toEqual([]);
    expect(out[1]?.classification).toEqual({ status: 'ignored', reason: 'sidecar' });
  });

  it('attaches sidecars to a file re-run for a new instance', async () => {
    const out = await scanVolume(stub([f('DCIM/100/DSC.ARW'), f('DCIM/100/DSC.xmp')]), {
      ...base,
      imported: indexed('DCIM/100/DSC.ARW', 3, new Set(['nas'])),
      instances: ['nas', 'backup'],
    });
    expect(out[0]).toMatchObject({ classification: { status: 'pending', only: ['backup'] }, sidecars: ['DCIM/100/DSC.xmp'] });
    expect(out[1]?.classification).toEqual({ status: 'ignored', reason: 'sidecar' });
  });

  it('gives the sidecar to a pending parent over a skipped one with the same stem', async () => {
    const imported = indexed('DCIM/100/DSC.ARW', 3);
    const out = await scanVolume(stub([f('DCIM/100/DSC.ARW'), f('DCIM/100/DSC.JPG'), f('DCIM/100/DSC.xmp')]), {
      ...base,
      imported,
    });
    expect(out.map((x) => [x.relpath, x.classification.status, x.sidecars])).toEqual([
      ['DCIM/100/DSC.ARW', 'skipped', []],
      ['DCIM/100/DSC.JPG', 'pending', ['DCIM/100/DSC.xmp']],
      ['DCIM/100/DSC.xmp', 'ignored', []],
    ]);
  });

  it('keeps an orphan sidecar as file_type', async () => {
    const out = await scanVolume(stub([f('DCIM/100/LONE.xmp')]), base);
    expect(out[0]?.classification).toEqual({ status: 'ignored', reason: 'file_type' });
  });

  it('does not match a sidecar across directories', async () => {
    const out = await scanVolume(stub([f('DCIM/100/DSC.ARW'), f('DCIM/101/DSC.xmp')]), base);
    expect(out[1]?.classification).toEqual({ status: 'ignored', reason: 'file_type' });
    expect(out[0]?.sidecars).toEqual([]);
  });

  it('matches dir and stem case-insensitively', async () => {
    const out = await scanVolume(stub([f('DCIM/100/dsc.XMP'), f('DCIM/100/DSC.ARW')]), base);
    expect(out[0]?.sidecars).toEqual(['DCIM/100/dsc.XMP']);
  });

  describe('a .wav the extensions list (audio)', () => {
    const withWav = { ...base, extensions: new Set(['jpg', 'mp4', 'wav', 'mp3']) };

    it('stays the sidecar of a photo with its stem: a camera voice memo', async () => {
      const out = await scanVolume(stub([f('DCIM/1/A.JPG'), f('DCIM/1/A.wav')]), withWav);
      expect(out[1]?.classification).toEqual({ status: 'ignored', reason: 'sidecar' });
    });

    it('is listed on its photo as a sidecar', async () => {
      const out = await scanVolume(stub([f('DCIM/1/A.JPG'), f('DCIM/1/A.wav')]), withWav);
      expect(out[0]?.sidecars).toEqual(['DCIM/1/A.wav']);
    });

    it('stays the sidecar of a video with its stem', async () => {
      const out = await scanVolume(stub([f('DCIM/1/C.MP4'), f('DCIM/1/C.WAV')]), withWav);
      expect(out.map((x) => [x.relpath, x.classification.status, x.sidecars])).toEqual([
        ['DCIM/1/C.MP4', 'pending', ['DCIM/1/C.WAV']],
        ['DCIM/1/C.WAV', 'ignored', []],
      ]);
    });

    it('stays a sidecar, not imported alone, when sidecars are off', async () => {
      const out = await scanVolume(stub([f('DCIM/1/A.JPG'), f('DCIM/1/A.wav')]), { ...withWav, sidecars: false });
      expect(out.map((x) => [x.classification.status, x.sidecars])).toEqual([['pending', []], ['ignored', []]]);
    });

    it('stays the sidecar of a photo that is already imported', async () => {
      const out = await scanVolume(stub([f('DCIM/1/A.JPG'), f('DCIM/1/A.wav')]), { ...withWav, imported: indexed('DCIM/1/A.JPG', 3) });
      expect(out[1]?.classification).toEqual({ status: 'ignored', reason: 'sidecar' });
    });

    it('is audio, pending, when no photo or video has its stem', async () => {
      const out = await scanVolume(stub([f('FOLDER01/ZOOM0001.WAV')]), withWav);
      expect(out[0]).toMatchObject({ classification: { status: 'pending' }, kind: 'audio', ext: 'wav' });
    });

    it('is audio when the photo with its stem is in another folder', async () => {
      const out = await scanVolume(stub([f('DCIM/1/A.JPG'), f('DCIM/2/A.wav')]), withWav);
      expect(out[1]?.classification).toEqual({ status: 'pending' });
    });

    it('is audio beside an audio file with its stem: an mp3 is no parent', async () => {
      const out = await scanVolume(stub([f('FOLDER01/T.mp3'), f('FOLDER01/T.wav')]), withWav);
      expect(out.map((x) => [x.classification.status, x.sidecars])).toEqual([['pending', []], ['pending', []]]);
    });

    it('keeps a wav not in the extensions an ignored file_type when nothing has its stem', async () => {
      const out = await scanVolume(stub([f('DCIM/1/LONE.wav')]), base);
      expect(out[0]?.classification).toEqual({ status: 'ignored', reason: 'file_type' });
    });
  });

  it('throws when the card root itself cannot be read', async () => {
    await expect(scanVolume(stub([f('.', 0, 0, 'EACCES')]), base)).rejects.toThrow('Cannot read the card: EACCES');
    await expect(scanVolume(stub([f('', 0, 0, 'EIO')]), { ...base, requireDcim: false })).rejects.toThrow('EIO');
  });

  it('inventories an unreadable directory as failed', async () => {
    const out = await scanVolume(stub([f('DCIM/101X', 0, 0, 'EACCES')]), base);
    expect(out[0]?.classification).toEqual({
      status: 'failed',
      reason: 'read_error',
      error: 'EACCES',
    });
    expect(out[0]?.readError).toBe('EACCES');
  });

  it('sorts output and sidecars by code unit', async () => {
    const out = await scanVolume(
      stub([
        f('DCIM/b.JPG'),
        f('DCIM/B.JPG'),
        f('DCIM/a.JPG'),
        f('DCIM/c.wav'),
        f('DCIM/c.xmp'),
        f('DCIM/c.ARW'),
      ]),
      base,
    );
    expect(out.map((x) => x.relpath)).toEqual([
      'DCIM/B.JPG',
      'DCIM/a.JPG',
      'DCIM/b.JPG',
      'DCIM/c.ARW',
      'DCIM/c.wav',
      'DCIM/c.xmp',
    ]);
    expect(out[3]?.sidecars).toEqual(['DCIM/c.wav', 'DCIM/c.xmp']);
  });
});

describe('loadImportedKeys', () => {
  let db: Db | undefined;
  afterEach(() => {
    db?.sqlite.close();
    db = undefined;
  });

  it('maps keys to job ids for the volume only, null job as 0', () => {
    db = openDb(':memory:');
    migrateDb(db);
    db.insert(importedFiles)
      .values([
        { volume_id: 'v1', relpath: 'a', size: 1, mtime: 2, job_id: 5 },
        { volume_id: 'v1', relpath: 'b', size: 1, mtime: 2, job_id: null },
        { volume_id: 'v2', relpath: 'c', size: 1, mtime: 2, job_id: 9 },
      ])
      .run();
    const keys = loadImportedKeys(db, 'v1');
    expect(keys.size).toBe(2);
    expect(keys.get(dedupeKey('v1', 'a', 1, 2))).toEqual({ jobId: 5, exporters: 'all' });
    expect(keys.get(dedupeKey('v1', 'b', 1, 2))).toEqual({ jobId: 0, exporters: 'all' });
  });

  it('reads the per-instance rows first; a key only in imported_files is imported for every instance', () => {
    db = openDb(':memory:');
    migrateDb(db);
    const key = { volume_id: 'v1', size: 1, mtime: 2 };
    db.insert(importedFileExporters)
      .values([
        { ...key, relpath: 'a', exporter_id: 'nas', job_id: 3 },
        { ...key, relpath: 'a', exporter_id: 'backup', job_id: 6 },
        { ...key, volume_id: 'v2', relpath: 'a', exporter_id: 'usb', job_id: 7 },
      ])
      .run();
    db.insert(importedFiles)
      .values([
        { ...key, relpath: 'a', job_id: 3 },
        { ...key, relpath: 'legacy', job_id: 1 },
      ])
      .run();
    const keys = loadImportedKeys(db, 'v1');
    expect(keys.size).toBe(2);
    expect(keys.get(dedupeKey('v1', 'a', 1, 2))).toEqual({ jobId: 6, exporters: new Set(['nas', 'backup']) });
    expect(keys.get(dedupeKey('v1', 'legacy', 1, 2))).toEqual({ jobId: 1, exporters: 'all' });
  });
});

describe('loadImportedIndex', () => {
  let db: Db | undefined;
  afterEach(() => {
    db?.sqlite.close();
    db = undefined;
  });

  it('lists the keys as loadImportedKeys does, and every imported file by size and mtime with its checksum (R345, R728)', () => {
    db = openDb(':memory:');
    migrateDb(db);
    db.insert(importedFileExporters)
      .values([
        { volume_id: 'v1', relpath: 'a', size: 1, mtime: 2, exporter_id: 'nas', job_id: 3 },
        // Only some instances have it: not an imported file yet.
        { volume_id: 'v1', relpath: 'part', size: 7, mtime: 8, exporter_id: 'nas', job_id: 3 },
      ])
      .run();
    db.insert(importedFiles)
      .values([
        { volume_id: 'v1', relpath: 'a', size: 1, mtime: 2, job_id: 3, checksum: HASH },
        { volume_id: 'v1', relpath: 'b', size: 1, mtime: 2, job_id: 5 },
        { volume_id: 'v1', relpath: 'c', size: 4, mtime: 5, job_id: null },
        { volume_id: 'v2', relpath: 'd', size: 9, mtime: 9, job_id: 9 },
      ])
      .run();
    const index = loadImportedIndex(db, 'v1');
    expect(index.keys).toEqual(loadImportedKeys(db, 'v1'));
    expect(index.bySizeMtime).toEqual(
      new Map([
        [
          sizeMtimeKey(1, 2),
          [
            { relpath: 'a', jobId: 3, checksum: HASH },
            { relpath: 'b', jobId: 5, checksum: null },
          ],
        ],
        [sizeMtimeKey(4, 5), [{ relpath: 'c', jobId: 0, checksum: null }]],
      ]),
    );
  });
});

describe('loadListedIgnored', () => {
  let db: Db | undefined;
  afterEach(() => {
    db?.sqlite.close();
    db = undefined;
  });

  it("keys the files the volume's earlier jobs listed as ignored, whatever the reason (R347)", () => {
    db = openDb(':memory:');
    migrateDb(db);
    db.insert(volumes).values([{ id: 'v1' }, { id: 'v2' }]).run();
    db.insert(jobs)
      .values([
        { id: 1, volume_id: 'v1', status: 'cancelled' },
        { id: 2, volume_id: 'v2', status: 'success' },
        { id: 3, volume_id: 'v1', status: 'running' },
      ])
      .run();
    db.insert(jobFiles)
      .values([
        { job_id: 1, relpath: 'GOPR0005.LRV', size: 5, mtime: 20, status: 'ignored', reason: 'file_type' },
        { job_id: 1, relpath: '._A.JPG', size: 6, mtime: 20, status: 'ignored', reason: 'hidden' },
        { job_id: 1, relpath: 'A.JPG', size: 7, mtime: 20, status: 'imported' },
        // A file no exporter took (406) is listed once too; one skipped as already imported is not.
        { job_id: 1, relpath: 'TAKE.WAV', size: 10, mtime: 20, status: 'skipped', reason: 'not_taken' },
        { job_id: 1, relpath: 'B.JPG', size: 11, mtime: 20, status: 'skipped', reason: 'already_imported' },
        { job_id: 2, relpath: 'other.LRV', size: 8, mtime: 20, status: 'ignored', reason: 'file_type' },
        // The job asking: its own rows never count.
        { job_id: 3, relpath: 'new.LRV', size: 9, mtime: 20, status: 'ignored', reason: 'file_type' },
      ])
      .run();
    expect(loadListedIgnored(db, 'v1', 3)).toEqual(
      new Set([dedupeKey('v1', 'GOPR0005.LRV', 5, 20), dedupeKey('v1', '._A.JPG', 6, 20), dedupeKey('v1', 'TAKE.WAV', 10, 20)]),
    );
  });

  it("looks only at jobs above the card's history floor, which Forget history sets (decision 4)", () => {
    db = openDb(':memory:');
    migrateDb(db);
    db.insert(volumes).values([{ id: 'v1', history_floor: 2 }, { id: 'v2' }]).run();
    db.insert(jobs)
      .values([
        { id: 1, volume_id: 'v1', status: 'success' },
        { id: 2, volume_id: 'v1', status: 'success' },
        { id: 3, volume_id: 'v1', status: 'success' },
        { id: 4, volume_id: 'v1', status: 'running' },
        { id: 5, volume_id: 'v2', status: 'success' },
        { id: 6, volume_id: 'v2', status: 'running' },
      ])
      .run();
    db.insert(jobFiles)
      .values([
        // At or below the floor: forgotten with the rest of the history.
        { job_id: 1, relpath: 'old.LRV', size: 1, mtime: 20, status: 'ignored', reason: 'file_type' },
        { job_id: 2, relpath: 'floor.LRV', size: 2, mtime: 20, status: 'ignored', reason: 'file_type' },
        { job_id: 3, relpath: 'after.LRV', size: 3, mtime: 20, status: 'ignored', reason: 'file_type' },
        // A card that was never forgotten keeps every earlier job.
        { job_id: 5, relpath: 'other.LRV', size: 4, mtime: 20, status: 'ignored', reason: 'file_type' },
      ])
      .run();
    expect(loadListedIgnored(db, 'v1', 4)).toEqual(new Set([dedupeKey('v1', 'after.LRV', 3, 20)]));
    expect(loadListedIgnored(db, 'v2', 6)).toEqual(new Set([dedupeKey('v2', 'other.LRV', 4, 20)]));
  });
});

describe('loadImportedRows', () => {
  let db: Db | undefined;
  afterEach(() => {
    db?.sqlite.close();
    db = undefined;
  });

  it("keys the files some job of the volume imported, or skipped as the duplicate of one that landed (R724), and no other", () => {
    db = openDb(':memory:');
    migrateDb(db);
    db.insert(volumes).values([{ id: 'v1', history_floor: 5 }, { id: 'v2' }]).run();
    db.insert(jobs)
      .values([
        { id: 1, volume_id: 'v1', status: 'success' },
        { id: 2, volume_id: 'v2', status: 'success' },
        { id: 7, volume_id: 'v1', status: 'failed', retry_of: 1 },
      ])
      .run();
    db.insert(jobFiles)
      .values([
        { job_id: 1, relpath: 'A.JPG', size: 1, mtime: 20, status: 'imported', checksum: 'aa' },
        { job_id: 1, relpath: 'TWIN.JPG', size: 2, mtime: 20, status: 'skipped', reason: 'duplicate', checksum: 'bb' },
        // Indexed without their own bytes reaching a destination, or not landed at all: not counted.
        { job_id: 1, relpath: 'MEMBER.JPG', size: 3, mtime: 20, status: 'skipped', reason: 'merged' },
        { job_id: 1, relpath: 'THERE.JPG', size: 4, mtime: 20, status: 'skipped', reason: 'at_destination' },
        { job_id: 1, relpath: 'AGAIN.JPG', size: 5, mtime: 20, status: 'skipped', reason: 'already_imported' },
        { job_id: 1, relpath: 'BAD.JPG', size: 6, mtime: 20, status: 'failed', reason: 'read_error' },
        { job_id: 1, relpath: 'X.XMP', size: 7, mtime: 20, status: 'ignored', reason: 'sidecar' },
        // A retry job's row counts, and so does a job at or below the history floor; another volume's does not.
        { job_id: 7, relpath: 'RETRIED.JPG', size: 8, mtime: 20, status: 'imported' },
        { job_id: 2, relpath: 'OTHER.JPG', size: 9, mtime: 20, status: 'imported' },
      ])
      .run();
    // Each key with the checksum its row carries (the bytes the after-import step looks for a landed twin of), null when it has none.
    expect(loadImportedRows(db, 'v1')).toEqual(
      new Map([
        [dedupeKey('v1', 'A.JPG', 1, 20), 'aa'],
        [dedupeKey('v1', 'TWIN.JPG', 2, 20), 'bb'],
        [dedupeKey('v1', 'RETRIED.JPG', 8, 20), null],
      ]),
    );
  });
});

describe('loadImportedHashes', () => {
  let db: Db | undefined;
  afterEach(() => {
    db?.sqlite.close();
    db = undefined;
  });

  /** A migrated in-memory DB with volumes v1 and v2 and a job per entry of `jobVolumes` (job id → volume). */
  function withJobs(jobVolumes: Record<number, string>): Db {
    db = openDb(':memory:');
    migrateDb(db);
    db.insert(volumes).values([{ id: 'v1' }, { id: 'v2' }]).run();
    db.insert(jobs).values(Object.entries(jobVolumes).map(([id, volume_id]) => ({ id: Number(id), volume_id, status: 'success' }))).run();
    return db;
  }

  it('maps a hash to every key it was imported under, in job order, each once (R253)', () => {
    const d = withJobs({ 1: 'v1', 2: 'v1' });
    // The later job's row goes in first: the job, not the row order, decides; job 2 also re-lists job 1's key.
    d.insert(jobFiles)
      .values([
        { job_id: 2, relpath: 'IMG_0001.JPG', size: 5, mtime: 30, checksum: HASH, status: 'imported' },
        { job_id: 1, relpath: 'DCIM/100/A.JPG', size: 5, mtime: 20, checksum: HASH, status: 'imported' },
        { job_id: 2, relpath: 'DCIM/100/A.JPG', size: 5, mtime: 20, checksum: HASH, status: 'partial' },
      ])
      .run();
    expect(loadImportedHashes(d, 'v1')).toEqual(
      new Map([[HASH, [dedupeKey('v1', 'DCIM/100/A.JPG', 5, 20), dedupeKey('v1', 'IMG_0001.JPG', 5, 30)]]]),
    );
  });

  it('maps only the card’s imported, partial and at-destination rows: a later skipped, ignored or failed row never hides the key (R251)', () => {
    const d = withJobs({ 1: 'v1', 2: 'v1', 3: 'v2' });
    const partialHash = 'c'.repeat(32);
    d.insert(jobFiles)
      .values([
        { job_id: 1, relpath: 'A.JPG', size: 5, mtime: 20, checksum: HASH, status: 'imported' },
        { job_id: 1, relpath: 'B.JPG', size: 6, mtime: 20, checksum: partialHash, status: 'partial' },
        { job_id: 1, relpath: 'C.JPG', size: 7, mtime: 20, checksum: null, status: 'imported' },
        { job_id: 2, relpath: 'A copy.JPG', size: 5, mtime: 40, checksum: HASH, status: 'skipped', reason: 'already_imported' },
        { job_id: 2, relpath: 'B copy.JPG', size: 6, mtime: 40, checksum: partialHash, status: 'failed', reason: 'not_received' },
        { job_id: 2, relpath: 'D.JPG', size: 8, mtime: 40, checksum: OTHER_HASH, status: 'ignored', reason: 'file_type' },
        { job_id: 3, relpath: 'E.JPG', size: 9, mtime: 40, checksum: 'd'.repeat(32), status: 'imported' },
      ])
      .run();
    expect(loadImportedHashes(d, 'v1')).toEqual(
      new Map([
        [HASH, [dedupeKey('v1', 'A.JPG', 5, 20)]],
        [partialHash, [dedupeKey('v1', 'B.JPG', 6, 20)]],
      ]),
    );
  });

  it('maps a row skipped as already at the destination, so the next pick of the same bytes is skipped (R251)', () => {
    const d = withJobs({ 1: 'v1' });
    // The phone's Immich already held the photo: every instance skipped it, and its key was indexed (R25).
    const key = { volume_id: 'v1', relpath: 'IMG_0001.JPG', size: 5, mtime: 1000 };
    d.insert(jobFiles).values({ job_id: 1, relpath: key.relpath, size: 5, mtime: 1000, checksum: HASH, status: 'skipped', reason: 'at_destination' }).run();
    d.insert(importedFiles).values({ ...key, job_id: 1 }).run();
    d.insert(importedFileExporters).values({ ...key, exporter_id: 'immich', job_id: 1 }).run();

    const hashes = loadImportedHashes(d, 'v1');
    expect(hashes).toEqual(new Map([[HASH, [dedupeKey('v1', 'IMG_0001.JPG', 5, 1000)]]]));
    // The next pick hands the same bytes over with a new modified time: nothing is sent again.
    const again: SourceFile = { relpath: 'IMG_0001.JPG', size: 5, mtime: 2000, xxh128: HASH };
    const opts = { volumeId: 'v1', extensions, imported: loadImportedKeys(d, 'v1'), instances: ['immich'], hashes };
    expect(classifyFile(again, opts)).toEqual({ status: 'skipped', reason: 'already_imported', previousJobId: 1 });
  });
});

describe('scanVolume over the fixture cards', () => {
  const defaults = { ...base, extensions: parseExtensions(DEFAULT_EXTENSIONS) };
  const pendingOf = async (card: string, opts = defaults): Promise<string[]> =>
    (await scanVolume(new DirSession(card, fixtureCard(card), () => Promise.resolve()), opts))
      .filter((x) => x.classification.status === 'pending')
      .map((x) => x.relpath);

  const CLIPS: Array<[string, string[]]> = [
    ['sony-xavc', ['DCIM/100MSDCF/DSC00001.JPG', 'PRIVATE/M4ROOT/CLIP/C0001.MP4']], // the SUB proxy is its sidecar (Task 95)
    ['avchd', ['PRIVATE/AVCHD/BDMV/STREAM/00000.MTS', 'PRIVATE/AVCHD/BDMV/STREAM/00001.MTS']],
    [
      'canon-cinema',
      [
        'CONTENTS/CLIPS001/A001C001_261023AB_CANON/A001C001_261023AB_CANON.MXF',
        'CONTENTS/CLIPS001/A001C002_261023AB_CANON/A001C002_261023AB_CANON.MXF',
      ],
    ],
    ['p2', ['CONTENTS/VIDEO/0001AB.MXF']], // its audio channels and proxy are sidecars
    ['xdroot', ['XDROOT/Clip/C0001.MXF']],
    ['zoom-recorder', ['FOLDER01/ZOOM0001.WAV', 'FOLDER02/ZOOM0002.WAV']],
    ['braw', ['Pocket4K_2026-10-23_1042_C0001.braw', 'Pocket4K_2026-10-23_1043_C0002.braw']],
    [
      'red',
      [
        'A001_C001_0101XX.RDM/A001_C001_0101XX.RDC/A001_C001_0101XX_001.R3D',
        'A001_C001_0101XX.RDM/A001_C001_0101XX.RDC/A001_C001_0101XX_002.R3D',
      ],
    ],
  ];

  it.each(CLIPS)('has every clip of the %s card pending with the default settings', async (card, expected) => {
    expect(await pendingOf(card)).toEqual(expected);
  });

  it('has the takes of the recorder card as audio, and ignores its project file', async () => {
    const out = await scanVolume(new DirSession('zoom-recorder', fixtureCard('zoom-recorder'), () => Promise.resolve()), defaults);
    expect(out.map((x) => [x.relpath, x.kind, x.classification.status])).toEqual([
      ['FOLDER01/ZOOM0001.WAV', 'audio', 'pending'],
      ['FOLDER01/ZOOM0001.hprj', 'photo', 'ignored'],
      ['FOLDER02/ZOOM0002.WAV', 'audio', 'pending'],
    ]);
  });

  it('lists nothing of the usb-stick card: its media is under Backup/', async () => {
    expect(await pendingOf('usb-stick')).toEqual([]);
  });

  it('has the Backup/ media of the usb-stick card pending when the rule is off', async () => {
    expect(await pendingOf('usb-stick', { ...defaults, requireDcim: false })).toEqual([
      'Backup/2026/HOLIDAY.MP4',
      'Backup/2026/IMG_0001.JPG',
      'Backup/2026/IMG_0002.JPG',
    ]);
  });
});

describe('the card as a whole under "Only camera folders" off (decision 3)', () => {
  const marking = { ...base, supportInstances: ['mirror'] };
  const supportOf = (files: ScannedFile[]): string[] => files.filter((x) => x.support !== undefined).map((x) => x.relpath);
  const SONY = [
    'PRIVATE/M4ROOT/CLIP/C0001.MP4',
    'PRIVATE/M4ROOT/MEDIAPRO.XML',
    'MP_ROOT/100ANV01/MAH00001.MP4',
    'MP_ROOT/MEDIAPRO.XML',
    'AVF_INFO/AVIN0001.INP',
    'NOTES/readme.txt',
    '.Trashes/x',
    'AVF_INFO/._AVIN0001.INP',
  ];

  it('lists every non-hidden file outside the camera roots as support, at any depth, when the whole tree follows the option', async () => {
    const out = await scanVolume(stub(SONY.map((r) => f(r))), { ...marking, requireDcim: false, wholeTree: true });
    expect(supportOf(out)).toEqual(['AVF_INFO/AVIN0001.INP', 'MP_ROOT/MEDIAPRO.XML', 'NOTES/readme.txt', 'PRIVATE/M4ROOT/MEDIAPRO.XML']);
  });

  it('keeps hidden files hidden and media pending as before', async () => {
    const out = await scanVolume(stub(SONY.map((r) => f(r))), { ...marking, requireDcim: false, wholeTree: true });
    expect(out.find((x) => x.relpath === 'PRIVATE/M4ROOT/CLIP/C0001.MP4')?.classification.status).toBe('pending');
    expect(out.find((x) => x.relpath === '.Trashes/x')?.classification).toEqual({ status: 'ignored', reason: 'hidden' });
    expect(out.find((x) => x.relpath === 'AVF_INFO/._AVIN0001.INP')?.classification).toEqual({ status: 'ignored', reason: 'hidden' });
  });

  it('is due the instances that copy every file, like any support file', async () => {
    const out = await scanVolume(stub([f('MP_ROOT/MEDIAPRO.XML')]), { ...marking, requireDcim: false, wholeTree: true });
    expect(out[0]?.support).toEqual({ due: ['mirror'] });
  });

  it('changes nothing with the option on: the camera roots and the top-level files of a card with a root, as today (R522)', async () => {
    const out = await scanVolume(stub(SONY.map((r) => f(r))), marking);
    expect(supportOf(out)).toEqual(['PRIVATE/M4ROOT/MEDIAPRO.XML']);
  });

  it('changes nothing for a scan without the whole-tree flag, though the card is listed whole (a drop folder, a retry)', async () => {
    const out = await scanVolume(stub(SONY.map((r) => f(r))), { ...marking, requireDcim: false });
    expect(supportOf(out)).toEqual(['PRIVATE/M4ROOT/MEDIAPRO.XML']);
  });
});

describe('a drop subfolder is a card root (decision 4, R522 amended)', () => {
  const marking = { ...base, requireDcim: false, supportInstances: ['mirror'] };
  const supportOf = (files: ScannedFile[]): string[] => files.filter((x) => x.support !== undefined).map((x) => x.relpath);
  const HOLIDAY = [
    'holiday/DCIM/100A/A.JPG',
    'holiday/DCIM/100A/notes.txt',
    'holiday/NOTES.TXT',
    'holiday/._NOTES.TXT',
    'holiday/sub/deeper.txt',
    'loose.txt',
    'plain/readme.txt',
  ];

  it('lists the files beside a camera root that sits below the drop folder’s top level, and the files under the root, as support', async () => {
    const out = await scanVolume(stub(HOLIDAY.map((r) => f(r)), 'drop'), marking);
    expect(supportOf(out)).toEqual(['holiday/DCIM/100A/notes.txt', 'holiday/NOTES.TXT']);
  });

  it('leaves a folder without a camera root, the drop folder’s own top level and deeper folders beside a root alone', async () => {
    const out = await scanVolume(stub(HOLIDAY.map((r) => f(r)), 'drop'), marking);
    const kinds = new Map(out.map((x) => [x.relpath, x.classification]));
    expect([kinds.get('loose.txt'), kinds.get('plain/readme.txt'), kinds.get('holiday/sub/deeper.txt')]).toEqual([
      { status: 'ignored', reason: 'file_type' },
      { status: 'ignored', reason: 'file_type' },
      { status: 'ignored', reason: 'file_type' },
    ]);
  });

  it('counts the drop folder’s own top level as a card’s when it holds a root itself, as for a volume', async () => {
    const out = await scanVolume(stub([f('DCIM/100A/A.JPG'), f('NOTES.TXT'), f('holiday/b.txt')], 'drop'), marking);
    expect(supportOf(out)).toEqual(['NOTES.TXT']);
  });

  it('applies to a drop folder only: another source’s nested root is no card root', async () => {
    const out = await scanVolume(stub(HOLIDAY.map((r) => f(r))), marking);
    expect(supportOf(out)).toEqual([]);
  });

  it('marks the support files of two cards copied into two subfolders each against its own folder', async () => {
    const out = await scanVolume(stub([f('a/DCIM/1/X.JPG'), f('a/N.TXT'), f('b/PRIVATE/M4ROOT/CLIP/C1.MP4'), f('b/MEDIAPRO.XML')], 'drop'), marking);
    expect(supportOf(out)).toEqual(['a/N.TXT', 'b/MEDIAPRO.XML']);
  });
});
