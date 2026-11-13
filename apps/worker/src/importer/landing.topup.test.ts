// D52, R889: an owed sidecar of a clip an earlier job imported (or a duplicate of one) that no destination holds yet is COPIED beside the clip's
// recorded copy before the After import step takes the pair; a taken name, a destination with no folder to copy beside or a clip whose own
// proof does not stand leaves it unproven and the whole group stays. Real files, a real SQLite database.
import { statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { exportResults, jobFiles, jobs, migrateDb, openDb, sidecarCopies } from '@aim/core/db';
import type { RcClient } from '../rclone/flags.ts';
import { ClaimKeys, DestinationClaims, holdClaimsUntilJobEnds, releaseJobClaims } from '../exporters/claims.ts';
import { FolderConfigSchema, folderExporter } from '../exporters/folder.ts';
import { setRcdProvider } from '../exporters/rclone.ts';
import type { Db } from '@aim/core/db';
import { z } from 'zod';
import type { ExporterType } from '@aim/core/plugins';
import type { ExporterInstance } from '@aim/core/settings';
import { hashFile } from '../hash.ts';
import { builtinRegistry } from '../plugins/load.ts';
import { entriesToHandle } from '../sources/after-import.ts';
import { identityOf } from './destination.ts';
import { keepersOf, withVerifiedLanding } from './landing.ts';
import type { Recheck } from './landing.ts';

const plugins = builtinRegistry();
const VOLUME = 'drop-phone';
const WHEN = '2026-11-11T10:00:00.000Z';

const instance = (id: string, type: string, config: Record<string, unknown> = {}): ExporterInstance =>
  ({ id, type, name: id, order: 0, enabled: true, config }) as ExporterInstance;

let db: Db;
let dir: string;
let nas: string;
let drop: string;
let nextRow = 1;
let lines: Array<[string, string]>;

beforeEach(async () => {
  db = openDb(':memory:');
  migrateDb(db);
  nextRow = 1;
  lines = [];
  db.insert(jobs).values([{ id: 2, volume_id: VOLUME, status: 'success' }, { id: 3, volume_id: VOLUME, status: 'success' }]).run();
  dir = await mkdtemp(path.join(tmpdir(), 'aim-topup-'));
  nas = path.join(dir, 'nas');
  drop = path.join(dir, 'drop');
});

afterEach(async () => {
  setRcdProvider(null);
  db.sqlite.close();
  await rm(dir, { recursive: true, force: true });
});

/** The Card mirror layout: the card's tree under one folder per import. */
const MIRROR = { preset: 'card_mirror', folder_template: '{import_date} {card}/{card_path}' };
const folder = (over: Record<string, unknown> = {}, id = 'nas') => instance(id, 'folder', { root: nas, sidecars: true, ...over });
const topUp = (): NonNullable<Recheck['topUp']> => ({
  fileOf: (relpath) => path.join(drop, ...relpath.split('/')),
  now: () => WHEN,
  log: (level, line) => lines.push([level, line]),
});

async function put(file: string, text: string, mtime?: number): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
  if (mtime !== undefined) await utimes(file, mtime / 1000, mtime / 1000);
}

interface Landed { copy: string; size: number; checksum: string }

/** The destination copy of a clip an earlier job (2) imported, and its proof row, with `exporter` as the instance that wrote it. */
async function earlierClip(relpath: string, text: string, copy: string, exporter = 'nas', status = 'imported'): Promise<Landed> {
  await put(copy, text);
  const checksum = (await hashFile(copy)).xxh128;
  const size = Buffer.byteLength(text);
  const id = nextRow++;
  db.insert(jobFiles).values({ id, job_id: 2, relpath, size, mtime: 100, status, checksum }).run();
  db.insert(exportResults).values({ job_id: 2, file_rowid: id, exporter_id: exporter, status: 'done', location: copy, variant: '' }).run();
  return { copy, size, checksum };
}

/** The step's job (3) rows: the clip as skipped for `reason`, and the sidecar row the step synthesises. */
function stepRows(clipRelpath: string, sidecarRelpath: string, clip: Landed, reason = 'already_imported', over: { clipChecksum?: string } = {}): Array<typeof jobFiles.$inferSelect> {
  db.insert(jobFiles).values({ id: nextRow++, job_id: 3, relpath: clipRelpath, size: clip.size, mtime: 100, status: 'skipped', reason, checksum: over.clipChecksum ?? clip.checksum }).run();
  db.insert(jobFiles).values({ id: nextRow++, job_id: 3, relpath: sidecarRelpath, size: 5, mtime: 7, status: 'ignored', reason: 'sidecar' }).run();
  return db.select().from(jobFiles).where(eq(jobFiles.job_id, 3)).all();
}

const judged = async (rows: Array<typeof jobFiles.$inferSelect>, keepers = keepersOf([folder()], plugins), extra: Partial<Recheck> = {}) =>
  withVerifiedLanding(db, VOLUME, rows, keepers, { job: 3, topUp: topUp(), ...extra });

const takenBy = (handed: Awaited<ReturnType<typeof judged>>): string[] => entriesToHandle(handed, 'move').map((e) => e.relpath);

describe('Landing: an owed sidecar of a clip imported before is copied beside the clip’s copy (D52, R889)', () => {
  it('copies the sidecar next to the recorded copy under the clip’s stem, records it, and the pair is taken', async () => {
    const clip = await earlierClip('DCIM/A.CR3', 'raw clip bytes', path.join(nas, '2026', 'A.CR3'));
    await put(path.join(drop, 'DCIM', 'A.xmp'), '12345', 7);
    const handed = await judged(stepRows('DCIM/A.CR3', 'DCIM/A.xmp', clip));
    expect(takenBy(handed)).toEqual(['DCIM/A.CR3', 'DCIM/A.xmp']);
    const copy = path.join(nas, '2026', 'A.xmp');
    expect(await readFile(copy, 'utf8')).toBe('12345');
    expect(Math.round((await stat(copy)).mtimeMs)).toBe(7);
    const record = db.select().from(sidecarCopies).all();
    expect(record).toEqual([
      { volume_id: VOLUME, relpath: 'DCIM/A.xmp', size: 5, mtime: 7, exporter_id: 'nas', job_id: 3, copied_at: WHEN, location: copy, xxh128: (await hashFile(copy)).xxh128, destination: null },
    ]);
    expect(lines.some(([level, line]) => level === 'info' && line.includes('DCIM/A.xmp') && line.includes('"nas"') && line.includes(copy))).toBe(true);
  });

  it('copies beside the clip’s copy at each capable instance that has no standing record', async () => {
    const backup = path.join(dir, 'backup');
    const first = await earlierClip('DCIM/A.CR3', 'raw clip bytes', path.join(nas, 'A.CR3'));
    await earlierClip('DCIM/A.CR3', 'raw clip bytes', path.join(backup, 'x', 'A.CR3'), 'backup');
    await put(path.join(drop, 'DCIM', 'A.xmp'), '12345', 7);
    const keepers = keepersOf([folder(), folder({ root: backup }, 'backup')], plugins);
    const handed = await judged(stepRows('DCIM/A.CR3', 'DCIM/A.xmp', first), keepers);
    expect(takenBy(handed)).toEqual(['DCIM/A.CR3', 'DCIM/A.xmp']);
    expect((await readdir(nas)).toSorted()).toEqual(['A.CR3', 'A.xmp']);
    expect((await readdir(path.join(backup, 'x'))).toSorted()).toEqual(['A.CR3', 'A.xmp']);
    expect(db.select().from(sidecarCopies).all().map((r) => r.exporter_id).toSorted()).toEqual(['backup', 'nas']);
  });

  it('leaves a sidecar a destination already holds (a standing record) alone and copies only where it is missing', async () => {
    const clip = await earlierClip('DCIM/A.CR3', 'raw clip bytes', path.join(nas, 'A.CR3'));
    await put(path.join(drop, 'DCIM', 'A.xmp'), '12345', 7);
    const there = path.join(nas, 'A.xmp');
    await put(there, '12345');
    db.insert(sidecarCopies).values({ volume_id: VOLUME, relpath: 'DCIM/A.xmp', size: 5, mtime: 7, exporter_id: 'nas', job_id: 2, location: there, xxh128: (await hashFile(there)).xxh128 }).run();
    const handed = await judged(stepRows('DCIM/A.CR3', 'DCIM/A.xmp', clip));
    expect(takenBy(handed)).toEqual(['DCIM/A.CR3', 'DCIM/A.xmp']);
    expect(db.select().from(sidecarCopies).all().map((r) => r.job_id)).toEqual([2]);
    expect(lines).toEqual([]);
  });

  it('never goes over an existing name: a taken name leaves the sidecar unproven, the group stays and the log says why', async () => {
    const clip = await earlierClip('DCIM/A.CR3', 'raw clip bytes', path.join(nas, 'A.CR3'));
    await put(path.join(drop, 'DCIM', 'A.xmp'), '12345', 7);
    await put(path.join(nas, 'A.xmp'), 'another file');
    const handed = await judged(stepRows('DCIM/A.CR3', 'DCIM/A.xmp', clip));
    expect(takenBy(handed)).toEqual([]);
    expect(await readFile(path.join(nas, 'A.xmp'), 'utf8')).toBe('another file');
    expect(db.select().from(sidecarCopies).all()).toEqual([]);
    expect(lines.some(([level, line]) => level === 'warn' && line.includes('DCIM/A.xmp') && line.includes('already'))).toBe(true);
    expect((await readdir(nas)).toSorted()).toEqual(['A.CR3', 'A.xmp']);
  });

  it('replaces a record that fails its re-check by a copy only when the name is free; the replaced copy’s name is taken, so the group stays', async () => {
    const clip = await earlierClip('DCIM/A.CR3', 'raw clip bytes', path.join(nas, 'A.CR3'));
    await put(path.join(drop, 'DCIM', 'A.xmp'), '12345', 7);
    const there = path.join(nas, 'A.xmp');
    await put(there, '54321');
    db.insert(sidecarCopies).values({ volume_id: VOLUME, relpath: 'DCIM/A.xmp', size: 5, mtime: 7, exporter_id: 'nas', job_id: 2, location: there, xxh128: 'f'.repeat(32) }).run();
    expect(takenBy(await judged(stepRows('DCIM/A.CR3', 'DCIM/A.xmp', clip)))).toEqual([]);
    expect(await readFile(there, 'utf8')).toBe('54321');
  });

  it('copies beside a clip with the `_n` its copy got, for a sidecar of its own stem', async () => {
    const clip = await earlierClip('private/M4ROOT/CLIP/C0001.MP4', 'clip bytes', path.join(nas, 'C0001_1.MP4'));
    await put(path.join(drop, 'private', 'M4ROOT', 'CLIP', 'C0001M01.XML'), '12345', 7);
    const handed = await judged(stepRows('private/M4ROOT/CLIP/C0001.MP4', 'private/M4ROOT/CLIP/C0001M01.XML', clip), keepersOf([folder()], plugins));
    expect(takenBy(handed)).toEqual(['private/M4ROOT/CLIP/C0001.MP4', 'private/M4ROOT/CLIP/C0001M01.XML']);
    expect((await readdir(nas)).toSorted()).toEqual(['C0001M01_1.XML', 'C0001_1.MP4']);
  });

  it('copies nothing for a clip the job imported itself: the exporters placed its sidecar, or failed to, and the group stays', async () => {
    const copy = path.join(nas, 'A.CR3');
    await put(copy, 'raw clip bytes');
    const id = nextRow++;
    db.insert(jobFiles).values({ id, job_id: 3, relpath: 'DCIM/A.CR3', size: 14, mtime: 100, status: 'imported' }).run();
    db.insert(exportResults).values({ job_id: 3, file_rowid: id, exporter_id: 'nas', status: 'done', location: copy, variant: '' }).run();
    db.insert(jobFiles).values({ id: nextRow++, job_id: 3, relpath: 'DCIM/A.xmp', size: 5, mtime: 7, status: 'ignored', reason: 'sidecar' }).run();
    await put(path.join(drop, 'DCIM', 'A.xmp'), '12345', 7);
    const handed = await judged(db.select().from(jobFiles).where(eq(jobFiles.job_id, 3)).all());
    expect(takenBy(handed)).toEqual([]);
    expect((await readdir(nas)).toSorted()).toEqual(['A.CR3']);
  });

  it('beside the twin’s copy for a duplicate clip, under the stem the twin’s copy has', async () => {
    const twin = await earlierClip('DCIM/T.CR3', 'raw clip bytes', path.join(nas, 'T.CR3'));
    await put(path.join(drop, 'DCIM', 'D.xmp'), '12345', 7);
    const handed = await judged(stepRows('DCIM/D.CR3', 'DCIM/D.xmp', twin, 'duplicate'));
    expect(takenBy(handed)).toEqual(['DCIM/D.CR3', 'DCIM/D.xmp']);
    expect((await readdir(nas)).toSorted()).toEqual(['T.CR3', 'T.xmp']);
  });

  it('copies nothing when the clip’s own earlier proof does not stand: it was replaced at the destination', async () => {
    const clip = await earlierClip('DCIM/A.CR3', 'raw clip bytes', path.join(nas, 'A.CR3'));
    await writeFile(path.join(nas, 'A.CR3'), 'replaced bytes!');
    await put(path.join(drop, 'DCIM', 'A.xmp'), '12345', 7);
    expect(takenBy(await judged(stepRows('DCIM/A.CR3', 'DCIM/A.xmp', clip)))).toEqual([]);
    expect((await readdir(nas)).toSorted()).toEqual(['A.CR3']);
  });

  it('copies nothing at a destination whose type cannot place a sidecar beside a clip, and the log says so: the group stays', async () => {
    const vault: ExporterType = {
      pluginKind: 'exporter',
      typeId: 'vault',
      displayName: 'Vault',
      config: z.object({}),
      keepsBytes: true,
      placesSidecar: () => true,
      create: () => ({ validate: async () => [], export: async function* () {} }),
    };
    const reg = builtinRegistry();
    reg.register(vault);
    const keepers = keepersOf([instance('vault', 'vault')], reg);
    const id = nextRow++;
    db.insert(jobFiles).values({ id, job_id: 2, relpath: 'DCIM/A.CR3', size: 14, mtime: 100, status: 'imported', checksum: 'abc' }).run();
    db.insert(exportResults).values({ job_id: 2, file_rowid: id, exporter_id: 'vault', status: 'done', location: 'vault://A.CR3', destination: identityOf(instance('vault', 'vault'), reg), variant: '' }).run();
    await put(path.join(drop, 'DCIM', 'A.xmp'), '12345', 7);
    expect(takenBy(await judged(stepRows('DCIM/A.CR3', 'DCIM/A.xmp', { copy: '', size: 14, checksum: 'abc' }), keepers))).toEqual([]);
    expect(db.select().from(sidecarCopies).all()).toEqual([]);
    expect(lines.some(([level, line]) => level === 'warn' && line.includes('vault') && line.includes('DCIM/A.xmp') && line.includes('cannot'))).toBe(true);
  });

  it('copies nothing when the sidecar changed in the drop folder since the job read it, or is gone', async () => {
    const clip = await earlierClip('DCIM/A.CR3', 'raw clip bytes', path.join(nas, 'A.CR3'));
    const source = path.join(drop, 'DCIM', 'A.xmp');
    await put(source, '123456', 7);
    expect(takenBy(await judged(stepRows('DCIM/A.CR3', 'DCIM/A.xmp', clip)))).toEqual([]);
    await rm(source);
    db.delete(jobFiles).where(eq(jobFiles.job_id, 3)).run();
    expect(takenBy(await judged(stepRows('DCIM/A.CR3', 'DCIM/A.xmp', clip)))).toEqual([]);
    expect((await readdir(nas)).toSorted()).toEqual(['A.CR3']);
  });

  it('copies nothing without the step’s hook, once the job is cancelled, or when no job signal is known (R893)', async () => {
    const clip = await earlierClip('DCIM/A.CR3', 'raw clip bytes', path.join(nas, 'A.CR3'));
    await put(path.join(drop, 'DCIM', 'A.xmp'), '12345', 7);
    const rows = stepRows('DCIM/A.CR3', 'DCIM/A.xmp', clip);
    const keepers = keepersOf([folder()], plugins);
    expect(takenBy(await withVerifiedLanding(db, VOLUME, rows, keepers, { job: 3 }))).toEqual([]);
    const cancelled = new AbortController();
    cancelled.abort();
    expect(takenBy(await judged(rows, keepers, { signal: cancelled.signal }))).toEqual([]);
    expect(takenBy(await judged(rows, keepers, { refuseEarlier: true }))).toEqual([]);
    expect((await readdir(nas)).toSorted()).toEqual(['A.CR3']);
  });

  it('claims the name for the job before it writes: a name another job holds leaves the sidecar unproven', async () => {
    const clip = await earlierClip('DCIM/A.CR3', 'raw clip bytes', path.join(nas, 'A.CR3'));
    await put(path.join(drop, 'DCIM', 'A.xmp'), '12345', 7);
    const rows = stepRows('DCIM/A.CR3', 'DCIM/A.xmp', clip);
    const keepers = keepersOf([folder()], plugins);
    const other = new AbortController().signal;
    holdClaimsUntilJobEnds(other);
    const keys = new ClaimKeys();
    await keys.resolve(nas);
    new DestinationClaims(keys.keyOf, other).tryClaim(path.join(nas, 'A.xmp'));
    try {
      expect(takenBy(await judged(rows, keepers, { signal: new AbortController().signal }))).toEqual([]);
      expect(lines.some(([level, line]) => level === 'warn' && line.includes('held by another import running now'))).toBe(true);
    } finally {
      releaseJobClaims(other);
    }
    expect((await readdir(nas)).toSorted()).toEqual(['A.CR3']);
    expect(takenBy(await judged(rows, keepers, { signal: new AbortController().signal }))).toEqual(['DCIM/A.CR3', 'DCIM/A.xmp']);
  });

  it('places the sidecar at a Media server like a Folder: it declares the same placement', async () => {
    const clip = await earlierClip('DCIM/A.CR3', 'raw clip bytes', path.join(nas, 'A.CR3'), 'plex');
    await put(path.join(drop, 'DCIM', 'A.xmp'), '12345', 7);
    const server = keepersOf([instance('plex', 'media_server', { server: 'plex', url: 'http://plex.lan:32400', api_key: 'k', library: '1', photos: true, sidecars: true, root: nas })], plugins);
    expect(takenBy(await judged(stepRows('DCIM/A.CR3', 'DCIM/A.xmp', clip), server))).toEqual(['DCIM/A.CR3', 'DCIM/A.xmp']);
    expect((await readdir(nas)).toSorted()).toEqual(['A.CR3', 'A.xmp']);
  });

  describe('the instance’s root guards, its cancel and its record (Notes 6, 7, 8)', () => {
    it('refuses to copy into a root that must be a mountpoint and is not: nothing is written and the pair stays', async () => {
      const clip = await earlierClip('DCIM/A.CR3', 'raw clip bytes', path.join(nas, 'A.CR3'));
      await put(path.join(drop, 'DCIM', 'A.xmp'), '12345', 7);
      const rows = stepRows('DCIM/A.CR3', 'DCIM/A.xmp', clip);
      const guarded = keepersOf([folder({ require_mountpoint: true })], plugins);
      expect(takenBy(await judged(rows, guarded))).toEqual([]);
      expect((await readdir(nas)).toSorted()).toEqual(['A.CR3']);
      expect(lines.some(([level, line]) => level === 'warn' && line.includes('not a mountpoint'))).toBe(true);
    });

    it('refuses when the root has less free space than min_free_gb asks for', async () => {
      const clip = await earlierClip('DCIM/A.CR3', 'raw clip bytes', path.join(nas, 'A.CR3'));
      await put(path.join(drop, 'DCIM', 'A.xmp'), '12345', 7);
      const rows = stepRows('DCIM/A.CR3', 'DCIM/A.xmp', clip);
      expect(takenBy(await judged(rows, keepersOf([folder({ min_free_gb: 1e12 })], plugins)))).toEqual([]);
      expect(lines.some(([level, line]) => level === 'warn' && line.includes('Not enough free space'))).toBe(true);
      expect(takenBy(await judged(rows, keepersOf([folder({ min_free_gb: 0 })], plugins)))).toEqual(['DCIM/A.CR3', 'DCIM/A.xmp']);
    });

    it('never creates a root that does not exist, whatever create_root says: it refuses, and nothing is made (N-11)', async () => {
      const gone = path.join(dir, 'gone-root');
      await put(path.join(drop, 'DCIM', 'A.xmp'), '12345', 7);
      const request = {
        clip: { relpath: 'DCIM/A.CR3', location: path.join(gone, '2026', 'A.CR3'), kind: 'photo' as const },
        sidecar: { relpath: 'DCIM/A.xmp', path: path.join(drop, 'DCIM', 'A.xmp'), size: 5, mtime: 7 },
        log: () => undefined,
      };
      for (const create_root of [true, false]) {
        await expect(folderExporter.placeSidecarBeside!(FolderConfigSchema.parse({ root: gone, sidecars: true, create_root }), request)).rejects.toThrow('Root does not exist');
        await expect(stat(gone)).rejects.toThrow();
      }
    });

    it('stops at once when the job was cancelled, before it copies anything (the exporter checks the signal itself)', async () => {
      await put(path.join(nas, 'A.CR3'), 'raw clip bytes');
      await put(path.join(drop, 'DCIM', 'A.xmp'), '12345', 7);
      const request = {
        clip: { relpath: 'DCIM/A.CR3', location: path.join(nas, 'A.CR3'), kind: 'photo' as const },
        sidecar: { relpath: 'DCIM/A.xmp', path: path.join(drop, 'DCIM', 'A.xmp'), size: 5, mtime: 7 },
        signal: AbortSignal.abort(),
        log: () => undefined,
      };
      await expect(folderExporter.placeSidecarBeside!(FolderConfigSchema.parse({ root: nas, sidecars: true }), request)).rejects.toThrow('Cancelled');
      expect((await readdir(nas)).toSorted()).toEqual(['A.CR3']);
    });

    it('says the sidecar was copied but not recorded when the record cannot be written, and the pair stays', async () => {
      const clip = await earlierClip('DCIM/A.CR3', 'raw clip bytes', path.join(nas, 'A.CR3'));
      await put(path.join(drop, 'DCIM', 'A.xmp'), '12345', 7);
      const rows = stepRows('DCIM/A.CR3', 'DCIM/A.xmp', clip);
      db.sqlite.exec("CREATE TRIGGER refuse_record BEFORE INSERT ON sidecar_copies BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
      expect(takenBy(await judged(rows))).toEqual([]);
      expect((await readdir(nas)).toSorted()).toEqual(['A.CR3', 'A.xmp']);
      expect(lines.some(([level, line]) => level === 'warn' && line.includes('copied but not recorded') && line.includes('disk full') && line.includes('the pair stays'))).toBe(true);
      expect(lines.some(([, line]) => line.includes('was not copied'))).toBe(false);
    });
  });

  describe('the sidecar goes where the instance’s own placement would put it for the clip’s recorded copy (R909)', () => {
    const SONY_CLIP = 'private/M4ROOT/CLIP/C0001.MP4';
    const SONY_PROXY = 'private/M4ROOT/SUB/C0001S03.MP4';

    it('keeps a sidecar’s own card folder under a {card_path} layout: a proxy in SUB lands in SUB, not beside the clip in CLIP', async () => {
      const mirror = path.join(nas, '2026-11-11 card');
      const clip = await earlierClip(SONY_CLIP, 'clip bytes', path.join(mirror, 'private', 'M4ROOT', 'CLIP', 'C0001.MP4'));
      await put(path.join(drop, 'private', 'M4ROOT', 'SUB', 'C0001S03.MP4'), '12345', 7);
      const keepers = keepersOf([folder(MIRROR)], plugins);
      const handed = await judged(stepRows(SONY_CLIP, SONY_PROXY, clip), keepers);
      expect(takenBy(handed)).toEqual([SONY_CLIP, SONY_PROXY]);
      expect(await readFile(path.join(mirror, 'private', 'M4ROOT', 'SUB', 'C0001S03.MP4'), 'utf8')).toBe('12345');
      expect((await readdir(path.join(mirror, 'private', 'M4ROOT', 'CLIP'))).toSorted()).toEqual(['C0001.MP4']);
      expect(db.select().from(sidecarCopies).all().map((r) => r.location)).toEqual([path.join(mirror, 'private', 'M4ROOT', 'SUB', 'C0001S03.MP4')]);
    });

    it('puts a sidecar of the clip’s own folder beside the clip under a {card_path} layout, whatever folder above it', async () => {
      const mirror = path.join(nas, 'a', 'b');
      const clip = await earlierClip('DCIM/A.CR3', 'raw clip bytes', path.join(mirror, 'DCIM', 'A.CR3'));
      await put(path.join(drop, 'DCIM', 'A.xmp'), '12345', 7);
      const keepers = keepersOf([folder(MIRROR)], plugins);
      expect(takenBy(await judged(stepRows('DCIM/A.CR3', 'DCIM/A.xmp', clip), keepers))).toEqual(['DCIM/A.CR3', 'DCIM/A.xmp']);
      expect((await readdir(path.join(mirror, 'DCIM'))).toSorted()).toEqual(['A.CR3', 'A.xmp']);
    });

    it('puts it beside the clip under a layout that does not keep the card tree, even for a sidecar from another card folder', async () => {
      const clip = await earlierClip(SONY_CLIP, 'clip bytes', path.join(nas, '2026', 'C0001.MP4'));
      await put(path.join(drop, 'private', 'M4ROOT', 'SUB', 'C0001S03.MP4'), '12345', 7);
      const handed = await judged(stepRows(SONY_CLIP, SONY_PROXY, clip));
      expect(takenBy(handed)).toEqual([SONY_CLIP, SONY_PROXY]);
      expect((await readdir(path.join(nas, '2026'))).toSorted()).toEqual(['C0001.MP4', 'C0001S03.MP4']);
    });

    it('refuses, and the group stays, when the recorded copy is not where the layout puts that clip’s card folders', async () => {
      const clip = await earlierClip(SONY_CLIP, 'clip bytes', path.join(nas, 'elsewhere', 'C0001.MP4'));
      await put(path.join(drop, 'private', 'M4ROOT', 'SUB', 'C0001S03.MP4'), '12345', 7);
      const keepers = keepersOf([folder(MIRROR)], plugins);
      expect(takenBy(await judged(stepRows(SONY_CLIP, SONY_PROXY, clip), keepers))).toEqual([]);
      expect(lines.some(([level, line]) => level === 'warn' && line.includes('C0001S03.MP4'))).toBe(true);
    });
  });

  describe('an rclone destination (R908)', () => {
    /** A stand-in rc API with the calls a sidecar copy makes: objects by "<fs>|<remote>", copy jobs that end at once. */
    class Rc {
      readonly objects = new Map<string, number>();
      readonly copies: string[] = [];
      error = '';
      private readonly jobs = new Map<number, { dst: string; size: number }>();
      private nextId = 1;
      readonly ensure = vi.fn(async () => undefined);
      readonly stat = vi.fn(async (fs: string, remote: string) => {
        const size = this.objects.get(`${fs}|${remote}`);
        return size === undefined ? null : { Size: size, ModTime: '2026-11-11T10:00:00Z', IsDir: false };
      });
      readonly copyFile = vi.fn(async (srcFs: string, srcRemote: string, dstFs: string, dstRemote: string) => {
        const id = this.nextId++;
        this.jobs.set(id, { dst: `${dstFs}|${dstRemote}`, size: statSync(path.join(srcFs, srcRemote)).size });
        this.copies.push(dstRemote);
        return id;
      });
      readonly jobStatus = vi.fn(async (id: number) => {
        const job = this.jobs.get(id)!;
        if (this.error !== '') return { finished: true, success: false, error: this.error };
        this.objects.set(job.dst, job.size);
        return { finished: true, success: true, error: '' };
      });
      readonly stopJob = vi.fn(async () => undefined);
    }

    const cloud = () => keepersOf([instance('cloud', 'rclone', { remote: 'r', path: 'p', sidecars: true })], plugins);

    /** Job 2 put DCIM/A.CR3 at r:p/2026/A.CR3; job 3 (the step) found it already imported, with its .xmp in the drop folder. */
    async function setup(): Promise<{ rc: Rc; rows: ReturnType<typeof stepRows> }> {
      const rc = new Rc();
      setRcdProvider(() => rc as unknown as RcClient);
      const id = nextRow++;
      db.insert(jobFiles).values({ id, job_id: 2, relpath: 'DCIM/A.CR3', size: 14, mtime: 100, status: 'imported', checksum: 'abc' }).run();
      db.insert(exportResults).values({ job_id: 2, file_rowid: id, exporter_id: 'cloud', status: 'done', location: 'r:p/2026/A.CR3', destination: 'r:p', variant: '' }).run();
      await put(path.join(drop, 'DCIM', 'A.xmp'), '12345', 7);
      return { rc, rows: stepRows('DCIM/A.CR3', 'DCIM/A.xmp', { copy: '', size: 14, checksum: 'abc' }) };
    }

    it('places the missing owed sidecar beside the clip’s recorded copy through the exporter’s own runner, records its identity and location, and the pair goes', async () => {
      const { rc, rows } = await setup();
      const handed = await judged(rows, cloud(), { signal: new AbortController().signal });
      expect(takenBy(handed)).toEqual(['DCIM/A.CR3', 'DCIM/A.xmp']);
      expect(rc.copies).toEqual(['2026/A.xmp']);
      expect(db.select().from(sidecarCopies).all()).toEqual([
        { volume_id: VOLUME, relpath: 'DCIM/A.xmp', size: 5, mtime: 7, exporter_id: 'cloud', job_id: 3, copied_at: WHEN, location: 'r:p/2026/A.xmp', xxh128: null, destination: 'r:p' },
      ]);
      expect(lines.some(([level, line]) => level === 'info' && line.includes('DCIM/A.xmp') && line.includes('r:p/2026/A.xmp'))).toBe(true);
    });

    it('leaves the sidecar unproven and the group in place when the copy fails, and says why', async () => {
      const { rc, rows } = await setup();
      rc.error = 'boom: quota exceeded';
      expect(takenBy(await judged(rows, cloud(), { signal: new AbortController().signal }))).toEqual([]);
      expect(db.select().from(sidecarCopies).all()).toEqual([]);
      expect(lines.some(([level, line]) => level === 'warn' && line.includes('quota exceeded') && line.includes('stay in the drop folder'))).toBe(true);
    });

    it.each([
      ['a file of another size', 99],
      ['a file of the same size', 5],
    ])('never goes over a name that is taken (%s): nothing is copied and the group stays', async (_label, size) => {
      const { rc, rows } = await setup();
      rc.objects.set('r:p|2026/A.xmp', size);
      expect(takenBy(await judged(rows, cloud(), { signal: new AbortController().signal }))).toEqual([]);
      expect(rc.copies).toEqual([]);
      expect(db.select().from(sidecarCopies).all()).toEqual([]);
      expect(lines.some(([level, line]) => level === 'warn' && line.includes('DCIM/A.xmp') && line.includes('stay in the drop folder'))).toBe(true);
    });

    it('copies nothing when the clip’s copy is at another remote path than the instance has now', async () => {
      const { rc, rows } = await setup();
      const moved = keepersOf([instance('cloud', 'rclone', { remote: 'r', path: 'other', sidecars: true })], plugins);
      expect(takenBy(await judged(rows, moved, { signal: new AbortController().signal }))).toEqual([]);
      expect(rc.copies).toEqual([]);
    });
  });
});
