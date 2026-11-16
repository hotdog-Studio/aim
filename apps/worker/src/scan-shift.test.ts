import { importedFileExporters, importedFiles, jobFiles, jobs, migrateDb, openDb, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { SourceFile, SourceSession } from '@aim/core/plugins';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hashFile } from './hash.ts';
import { ContentHashes, dedupeKey, scanVolume } from './scan.ts';
import type { ImportedEntry } from './scan.ts';
import { SHIFT_MAX_MS, SHIFT_STEP_MS, isClockShift, loadShiftIndex, recordShifted, shiftKey } from './scan-shift.ts';
import type { ShiftIndex, ShiftRow } from './scan-shift.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
// Made-up times: no card, no clock. The listed mtime is what the card reports now; the row's is what was remembered.
const REMEMBERED = 1_760_000_000_000;
const BYTES = '0123456789';
const OTHER_BYTES = 'abcdefghij';
const RELPATH = 'DCIM/100/IMG_0001.JPG';
const extensions = new Set(['jpg']);

describe('isClockShift', () => {
  it.each([
    ['one hour', HOUR],
    ['minus eight hours', -8 * HOUR],
    ['plus 26 hours', 26 * HOUR],
    ['minus 26 hours', -26 * HOUR],
    ['one quarter-hour', 15 * MIN],
    ['plus 5 h 30 min', 5.5 * HOUR],
  ])('accepts %s', (_name, delta) => {
    expect(isClockShift(delta)).toBe(true);
  });

  it.each([
    ['no shift at all', 0],
    ['59 minutes', 59 * MIN],
    ['26 h 15 min', 26 * HOUR + 15 * MIN],
    ['minus 26 h 15 min', -(26 * HOUR + 15 * MIN)],
    ['an hour and one second', HOUR + 1000],
    ['one millisecond', 1],
    ['a day and a half', 36 * HOUR],
    ['not a number', Number.NaN],
    ['infinity', Number.POSITIVE_INFINITY],
  ])('refuses %s', (_name, delta) => {
    expect(isClockShift(delta)).toBe(false);
  });

  it('holds the design’s two numbers', () => {
    expect([SHIFT_STEP_MS, SHIFT_MAX_MS]).toEqual([900_000, 93_600_000]);
  });
});

describe('loadShiftIndex: which remembered rows may stand for a file', () => {
  let db: Db;
  beforeEach(() => {
    db = openDb(':memory:');
    migrateDb(db);
    db.insert(volumes).values({ id: 'vol', first_seen: 'x', last_seen: 'x' }).run();
    db.insert(volumes).values({ id: 'other', first_seen: 'x', last_seen: 'x' }).run();
  });
  afterEach(() => db.sqlite.close());

  /** A job of `volumeId` with one `job_files` row of the given status and one dedupe-index row (the pair a settled file leaves). */
  function remember(opts: { volumeId?: string; relpath: string; size?: number; mtime?: number; status: string; reason?: string; checksum?: string | null; jobId?: number | null }): void {
    const volumeId = opts.volumeId ?? 'vol';
    const job = db.insert(jobs).values({ volume_id: volumeId, trigger: 'manual', status: 'success' }).returning({ id: jobs.id }).get().id;
    const size = opts.size ?? 10;
    const mtime = opts.mtime ?? REMEMBERED;
    db.insert(jobFiles).values({ job_id: job, relpath: opts.relpath, size, mtime, status: opts.status, reason: opts.reason ?? null, checksum: opts.checksum ?? null }).run();
    db.insert(importedFiles)
      .values({ volume_id: volumeId, relpath: opts.relpath, size, mtime, job_id: opts.jobId === undefined ? job : opts.jobId, imported_at: 'y', checksum: opts.checksum === undefined ? 'a'.repeat(32) : opts.checksum })
      .run();
  }

  const rowsOf = (relpath: string, size = 10): readonly ShiftRow[] => loadShiftIndex(db, 'vol').get(shiftKey(relpath, size)) ?? [];

  it('takes a file some job imported, with the checksum its row carries and the job', () => {
    remember({ relpath: 'a.jpg', status: 'imported', checksum: 'c'.repeat(32) });
    expect(rowsOf('a.jpg')).toEqual([{ mtime: REMEMBERED, jobId: expect.any(Number), checksum: 'c'.repeat(32) }]);
  });

  it('takes a row that has no checksum, as a doubt the scan refuses on', () => {
    remember({ relpath: 'a.jpg', status: 'imported', checksum: null });
    expect(rowsOf('a.jpg')).toEqual([expect.objectContaining({ checksum: null })]);
  });

  it.each([
    ['a merge member', 'skipped', 'merged'],
    ['a file found at the destination', 'skipped', 'at_destination'],
    ['a duplicate, whose own bytes never landed', 'skipped', 'duplicate'],
    ['an earlier skip as already imported', 'skipped', 'already_imported'],
    ['a failed file', 'failed', 'read_error'],
    ['a partial file', 'partial', ''],
  ])('does not take %s', (_name, status, reason) => {
    remember({ relpath: 'a.jpg', status, reason });
    expect(rowsOf('a.jpg')).toEqual([]);
  });

  it('does not take a row of another card, nor a row no job recorded as imported (no job id)', () => {
    remember({ volumeId: 'other', relpath: 'a.jpg', status: 'imported' });
    remember({ relpath: 'b.jpg', status: 'imported', jobId: null });
    expect([rowsOf('a.jpg'), rowsOf('b.jpg')]).toEqual([[], []]);
  });

  it('does not take an index row whose own job row is another file’s (the join is on the whole key)', () => {
    remember({ relpath: 'a.jpg', status: 'imported', mtime: REMEMBERED });
    db.insert(importedFiles).values({ volume_id: 'vol', relpath: 'a.jpg', size: 10, mtime: REMEMBERED + HOUR, job_id: 1, imported_at: 'y', checksum: 'd'.repeat(32) }).run();
    expect(rowsOf('a.jpg')).toEqual([expect.objectContaining({ mtime: REMEMBERED })]);
  });

  it('keeps a file’s size apart: the same path with another size is another file', () => {
    remember({ relpath: 'a.jpg', status: 'imported', size: 11 });
    expect([rowsOf('a.jpg', 10), rowsOf('a.jpg', 11)].map((r) => r.length)).toEqual([0, 1]);
  });

  it('lists a file remembered at two times once each, newest first', () => {
    remember({ relpath: 'a.jpg', status: 'imported', mtime: REMEMBERED, checksum: 'c'.repeat(32) });
    remember({ relpath: 'a.jpg', status: 'imported', mtime: REMEMBERED + HOUR, checksum: 'c'.repeat(32) });
    expect(rowsOf('a.jpg').map((r) => r.mtime)).toEqual([REMEMBERED + HOUR, REMEMBERED]);
  });
});

describe('scanVolume: a file whose time moved by whole quarter-hours', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'aim-scan-shift-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const sumOf = async (bytes: string): Promise<string> => {
    await writeFile(path.join(dir, 'sum.tmp'), bytes);
    return (await hashFile(path.join(dir, 'sum.tmp'))).xxh128;
  };

  /** A card holding `files` (bytes by relpath), listed with the made-up `mtime`s; the session records every read of a file's bytes. */
  async function cardOf(
    files: Record<string, { bytes: string; mtime: number }>,
    over: Partial<SourceSession> = {},
  ): Promise<{ session: SourceSession; reads: string[] }> {
    const reads: string[] = [];
    for (const [relpath, { bytes }] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, relpath)), { recursive: true });
      await writeFile(path.join(dir, relpath), bytes);
    }
    const session: SourceSession = {
      volumeId: 'vol',
      root: dir,
      hasCameraFolders: () => Promise.resolve(true),
      list: async function* () {
        for (const [relpath, { bytes, mtime }] of Object.entries(files)) yield { relpath, size: bytes.length, mtime } satisfies SourceFile;
      },
      materialize: (f) => {
        reads.push(f.relpath);
        return Promise.resolve(path.join(dir, f.relpath));
      },
      close: () => Promise.resolve(),
      ...over,
    };
    return { session, reads };
  }

  const rowAt = async (mtime: number, bytes = BYTES, over: Partial<ShiftRow> = {}): Promise<ShiftRow> => ({ mtime, jobId: 7, checksum: await sumOf(bytes), ...over });
  const shiftIndex = (...rows: ShiftRow[]): ShiftIndex => new Map([[shiftKey(RELPATH, BYTES.length), rows]]);
  const importedAt = (mtime: number, exporters: ImportedEntry['exporters'] = 'all'): Map<string, ImportedEntry> =>
    new Map([[dedupeKey('vol', RELPATH, BYTES.length, mtime), { jobId: 7, exporters }]]);
  const base = { requireDcim: true, extensions, sidecars: true, instances: ['nas'] };

  async function scan(
    listedAt: number,
    row: ShiftRow | undefined,
    bytes = BYTES,
    over: Partial<Parameters<typeof scanVolume>[1]> = {},
    sessionOver: Partial<SourceSession> = {},
  ) {
    const { session, reads } = await cardOf({ [RELPATH]: { bytes, mtime: listedAt } }, sessionOver);
    const rows = row === undefined ? [] : [row];
    const files = await scanVolume(session, { ...base, imported: importedAt(REMEMBERED), shifted: shiftIndex(...rows), ...over });
    return { file: files[0], reads, files };
  }

  it.each([
    ['one hour later', HOUR],
    ['eight hours earlier', -8 * HOUR],
    ['26 hours later', 26 * HOUR],
  ])('is already imported when its time is %s and its bytes are the remembered ones', async (_name, delta) => {
    const row = await rowAt(REMEMBERED);
    const { file, reads } = await scan(REMEMBERED + delta, row);
    expect(file?.classification).toEqual({ status: 'skipped', reason: 'already_imported', previousJobId: 7 });
    expect(file?.shiftedFrom).toBe(REMEMBERED);
    expect(file?.contentSum).toBe(row.checksum);
    expect(reads).toEqual([RELPATH]);
  });

  it.each([
    ['26 h 15 min later', 26 * HOUR + 15 * MIN],
    ['59 minutes later', 59 * MIN],
    ['an hour and a second later', HOUR + 1000],
  ])('is pending when its time is %s, and nothing is read', async (_name, delta) => {
    const { file, reads } = await scan(REMEMBERED + delta, await rowAt(REMEMBERED));
    expect(file?.classification).toEqual({ status: 'pending' });
    expect(file?.shiftedFrom).toBeUndefined();
    expect(reads).toEqual([]);
  });

  it('is pending when the bytes differ though the name, the size and a legal shift match (a re-used name)', async () => {
    const { file, reads } = await scan(REMEMBERED + HOUR, await rowAt(REMEMBERED), OTHER_BYTES);
    expect(file?.classification).toEqual({ status: 'pending' });
    expect(file?.shiftedFrom).toBeUndefined();
    expect(file?.contentSum).toBeUndefined();
    // The hash was needed to know.
    expect(reads).toEqual([RELPATH]);
  });

  it('is pending, unread, when the remembered row has no checksum', async () => {
    const { file, reads } = await scan(REMEMBERED + HOUR, await rowAt(REMEMBERED, BYTES, { checksum: null }));
    expect(file?.classification).toEqual({ status: 'pending' });
    expect(reads).toEqual([]);
  });

  it('is pending when it cannot be read, and says so once', async () => {
    const warnings: string[] = [];
    const { file } = await scan(REMEMBERED + HOUR, await rowAt(REMEMBERED), BYTES, { warn: (line) => warnings.push(line) }, {
      materialize: () => Promise.resolve(path.join(dir, 'missing.JPG')),
    });
    expect(file?.classification).toEqual({ status: 'pending' });
    expect(warnings).toEqual([expect.stringMatching(/^Could not compare DCIM\/100\/IMG_0001\.JPG with an earlier import: .*; it is imported as new$/)]);
  });

  it('stops under the job’s cancel instead of importing it again', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(scan(REMEMBERED + HOUR, await rowAt(REMEMBERED), BYTES, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('matches when the file is remembered at two times with one checksum, and reads it once', async () => {
    const { file, reads } = await scan(REMEMBERED + 2 * HOUR, undefined, BYTES, {
      shifted: shiftIndex(await rowAt(REMEMBERED), await rowAt(REMEMBERED + HOUR)),
    });
    expect(file?.classification).toEqual({ status: 'skipped', reason: 'already_imported', previousJobId: 7 });
    expect(reads).toEqual([RELPATH]);
  });

  it('is pending, unread, when the remembered rows disagree about the bytes (any doubt)', async () => {
    const { file, reads } = await scan(REMEMBERED + 2 * HOUR, undefined, BYTES, {
      shifted: shiftIndex(await rowAt(REMEMBERED), await rowAt(REMEMBERED + HOUR, OTHER_BYTES)),
    });
    expect(file?.classification).toEqual({ status: 'pending' });
    expect(reads).toEqual([]);
  });

  it('is pending, unread, when one of two remembered rows has no checksum', async () => {
    const { file, reads } = await scan(REMEMBERED + 2 * HOUR, undefined, BYTES, {
      shifted: shiftIndex(await rowAt(REMEMBERED), await rowAt(REMEMBERED + HOUR, BYTES, { checksum: null })),
    });
    expect(file?.classification).toEqual({ status: 'pending' });
    expect(reads).toEqual([]);
  });

  it('does not look at a remembered row whose time is out of reach, though another row is in reach', async () => {
    const { file } = await scan(REMEMBERED + HOUR, undefined, BYTES, {
      shifted: shiftIndex(await rowAt(REMEMBERED - 30 * HOUR, OTHER_BYTES), await rowAt(REMEMBERED)),
    });
    expect(file?.classification).toEqual({ status: 'skipped', reason: 'already_imported', previousJobId: 7 });
  });

  it('leaves a file with an exact key alone: no hash, no marker', async () => {
    const { file, reads } = await scan(REMEMBERED, await rowAt(REMEMBERED + HOUR, OTHER_BYTES));
    expect(file?.classification).toEqual({ status: 'skipped', reason: 'already_imported', previousJobId: 7 });
    expect(file?.shiftedFrom).toBeUndefined();
    expect(reads).toEqual([]);
  });

  it('leaves a file with an exact key alone that is pending only for an exporter added since: no hash, no marker', async () => {
    const { file, reads } = await scan(REMEMBERED, await rowAt(REMEMBERED + HOUR), BYTES, {
      imported: importedAt(REMEMBERED, new Set(['nas'])),
      instances: ['nas', 'backup'],
    });
    expect(file?.classification).toEqual({ status: 'pending', only: ['backup'] });
    expect(file?.shiftedFrom).toBeUndefined();
    expect(file?.contentSum).toBeUndefined();
    expect(reads).toEqual([]);
  });

  it('leaves a file with a different path or size alone', async () => {
    const row = await rowAt(REMEMBERED);
    const other = await cardOf({ 'DCIM/100/IMG_0002.JPG': { bytes: BYTES, mtime: REMEMBERED + HOUR }, [RELPATH]: { bytes: `${BYTES}!`, mtime: REMEMBERED + HOUR } });
    const files = await scanVolume(other.session, { ...base, imported: importedAt(REMEMBERED), shifted: shiftIndex(row) });
    expect(files.map((f) => f.classification.status)).toEqual(['pending', 'pending']);
    expect(other.reads).toEqual([]);
  });

  it('runs a recognised file for an exporter added since its import, as a renamed copy does', async () => {
    const { file } = await scan(REMEMBERED + HOUR, await rowAt(REMEMBERED), BYTES, {
      imported: importedAt(REMEMBERED, new Set(['nas'])),
      instances: ['nas', 'backup'],
    });
    expect(file?.classification).toEqual({ status: 'pending', only: ['backup'] });
    expect(file?.shiftedFrom).toBe(REMEMBERED);
  });

  it('is already imported when every instance of the job has the file', async () => {
    const { file } = await scan(REMEMBERED + HOUR, await rowAt(REMEMBERED), BYTES, { imported: importedAt(REMEMBERED, new Set(['nas', 'backup'])), instances: ['nas', 'backup'] });
    expect(file?.classification.status).toBe('skipped');
  });

  it('applies to a session with a root only: an upload or a camera keeps the file pending, unread', async () => {
    const { file, reads } = await scan(REMEMBERED + HOUR, await rowAt(REMEMBERED), BYTES, {}, { root: undefined });
    expect(file?.classification).toEqual({ status: 'pending' });
    expect(reads).toEqual([]);
  });

  it('is off when the caller gives no remembered rows (a retry’s scan)', async () => {
    const { file, reads } = await scan(REMEMBERED + HOUR, await rowAt(REMEMBERED), BYTES, { shifted: undefined });
    expect(file?.classification).toEqual({ status: 'pending' });
    expect(reads).toEqual([]);
  });

  it('applies to a drop folder as well, after its own renamed-copy rule found nothing', async () => {
    const { file, reads } = await scan(REMEMBERED + HOUR, await rowAt(REMEMBERED), BYTES, { requireDcim: false }, { kind: 'drop' });
    expect(file?.classification).toEqual({ status: 'skipped', reason: 'already_imported', previousJobId: 7 });
    expect(reads).toEqual([RELPATH]);
  });

  it('reads the file once per worker run: a second scan takes the hash from the cache (R742)', async () => {
    const hashCache = new ContentHashes();
    const { session, reads } = await cardOf({ [RELPATH]: { bytes: BYTES, mtime: REMEMBERED + HOUR } });
    const row = await rowAt(REMEMBERED);
    const run = () => scanVolume(session, { ...base, imported: importedAt(REMEMBERED), shifted: shiftIndex(row), hashCache });
    await run();
    const [again] = await run();
    expect(again?.classification.status).toBe('skipped');
    expect(reads).toEqual([RELPATH]);
  });

  it('reads many shifted files once each, one after the other', async () => {
    const names = ['DCIM/100/A.JPG', 'DCIM/100/B.JPG', 'DCIM/100/C.JPG'];
    const { session, reads } = await cardOf(Object.fromEntries(names.map((n) => [n, { bytes: BYTES, mtime: REMEMBERED + HOUR }])));
    const checksum = await sumOf(BYTES);
    const shifted: ShiftIndex = new Map(names.map((n) => [shiftKey(n, BYTES.length), [{ mtime: REMEMBERED, jobId: 7, checksum }]]));
    const imported = new Map(names.map((n) => [dedupeKey('vol', n, BYTES.length, REMEMBERED), { jobId: 7, exporters: 'all' as const }]));
    const files = await scanVolume(session, { ...base, imported, shifted });
    expect(files.map((f) => f.shiftedFrom)).toEqual([REMEMBERED, REMEMBERED, REMEMBERED]);
    expect(reads).toEqual(names);
  });

  it.each([undefined, 'America/New_York', 'Pacific/Kiritimati'])('decides on instants alone, so the process’s time zone (TZ=%s) changes no answer: the rule reads no zone, and this guards it staying so', async (zone) => {
    const before = process.env.TZ;
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
    try {
      const row = await rowAt(REMEMBERED);
      const matched = await scan(REMEMBERED + 8 * HOUR, row);
      const refused = await scan(REMEMBERED + 8 * HOUR + 15 * MIN + 1, row);
      expect([matched.file?.classification.status, refused.file?.classification.status]).toEqual(['skipped', 'pending']);
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });
});

describe('recordShifted: the second index row', () => {
  let db: Db;
  beforeEach(() => {
    db = openDb(':memory:');
    migrateDb(db);
    db.insert(volumes).values({ id: 'vol', first_seen: 'x', last_seen: 'x' }).run();
  });
  afterEach(() => db.sqlite.close());

  const SIZE = 10;
  const seed = (exporters: string[] = []): void => {
    db.insert(importedFiles).values({ volume_id: 'vol', relpath: RELPATH, size: SIZE, mtime: REMEMBERED, job_id: 3, imported_at: 'orig', checksum: 'c'.repeat(32), body: 'serial-1' }).run();
    for (const id of exporters) db.insert(importedFileExporters).values({ volume_id: 'vol', relpath: RELPATH, size: SIZE, mtime: REMEMBERED, exporter_id: id, job_id: 3, imported_at: 'orig' }).run();
  };
  const found = [{ relpath: RELPATH, size: SIZE, mtime: REMEMBERED + HOUR, shiftedFrom: REMEMBERED }];

  it('copies the remembered row under the new time, with its job, checksum, body and instances, and returns how many', () => {
    seed(['nas', 'backup']);
    expect(recordShifted(db, 'vol', found)).toBe(1);
    const rows = db.select().from(importedFiles).all();
    expect(rows.map((r) => [r.mtime, r.job_id, r.imported_at, r.checksum, r.body])).toEqual([
      [REMEMBERED, 3, 'orig', 'c'.repeat(32), 'serial-1'],
      [REMEMBERED + HOUR, 3, 'orig', 'c'.repeat(32), 'serial-1'],
    ]);
    const exporters = db.select().from(importedFileExporters).all();
    expect(exporters.map((r) => [r.mtime, r.exporter_id, r.job_id]).sort()).toEqual(
      [
        [REMEMBERED, 'backup', 3],
        [REMEMBERED, 'nas', 3],
        [REMEMBERED + HOUR, 'backup', 3],
        [REMEMBERED + HOUR, 'nas', 3],
      ].sort(),
    );
  });

  it('writes no instance rows for a row that has none (indexed before migration 0003)', () => {
    seed();
    recordShifted(db, 'vol', found);
    expect(db.select().from(importedFileExporters).all()).toEqual([]);
  });

  it('changes nothing when the new key is there already, and counts only the rows it wrote', () => {
    seed(['nas']);
    expect(recordShifted(db, 'vol', found)).toBe(1);
    expect(recordShifted(db, 'vol', found)).toBe(0);
    expect(db.select().from(importedFiles).all()).toHaveLength(2);
    expect(db.select().from(importedFileExporters).all()).toHaveLength(2);
  });

  it('writes nothing for a remembered row that is gone (a Forget history in between)', () => {
    expect(recordShifted(db, 'vol', found)).toBe(0);
    expect(db.select().from(importedFiles).all()).toEqual([]);
  });

  it('touches no job row and no other file', () => {
    seed(['nas']);
    recordShifted(db, 'vol', found);
    expect(db.select().from(jobFiles).all()).toEqual([]);
  });
});
