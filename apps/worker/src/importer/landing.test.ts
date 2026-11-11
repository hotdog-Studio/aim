import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { exportResults, jobFiles, jobs, migrateDb, openDb, sidecarCopies } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { ExporterInstance } from '@aim/core/settings';
import { hashFile } from '../hash.ts';
import { entriesToHandle } from '../sources/after-import.ts';
import { z } from 'zod';
import type { ExporterType } from '@aim/core/plugins';
import { builtinRegistry } from '../plugins/load.ts';
import { identityOf } from './destination.ts';
import { Landing, keepersOf, withLanding, withVerifiedLanding } from './landing.ts';
import type { Recheck } from './landing.ts';

// A pass-through spy, to see that a destination of another size is never hashed.
vi.mock('../hash.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../hash.ts')>();
  return { ...actual, hashFile: vi.fn(actual.hashFile) };
});

const plugins = builtinRegistry();
const VOLUME = 'drop-phone';

const instance = (id: string, type: string, config: Record<string, unknown> = {}): ExporterInstance =>
  ({ id, type, name: id, order: 0, enabled: true, config }) as ExporterInstance;

let db: Db;
let nextRow = 1;

beforeEach(() => {
  db = openDb(':memory:');
  migrateDb(db);
  nextRow = 1;
  db.insert(jobs).values({ id: 1, volume_id: VOLUME, status: 'success' }).run();
});

afterEach(() => {
  db.sqlite.close();
});

/** A `job_files` row of job `job`, and the results the given instances reported for it (`done` with variant '' unless said). */
function row(
  relpath: string,
  opts: { job?: number; status?: string; reason?: string; size?: number; mtime?: number; checksum?: string; volume?: string; results?: Array<{ id: string; status?: string; variant?: string | null; location?: string; destination?: string }> } = {},
): number {
  const job = opts.job ?? 1;
  if (job !== 1 && db.select().from(jobs).all().every((j) => j.id !== job)) db.insert(jobs).values({ id: job, volume_id: opts.volume ?? VOLUME, status: 'success' }).run();
  const id = nextRow++;
  db.insert(jobFiles)
    .values({ id, job_id: job, relpath, size: opts.size ?? 10, mtime: opts.mtime ?? 100, status: opts.status ?? 'imported', reason: opts.reason ?? null, checksum: opts.checksum ?? null })
    .run();
  for (const r of opts.results ?? []) {
    db.insert(exportResults)
      .values({ job_id: job, file_rowid: id, exporter_id: r.id, status: r.status ?? 'done', location: r.location ?? null, destination: r.destination ?? null, variant: r.variant === undefined ? '' : r.variant })
      .run();
  }
  return id;
}

const file = { relpath: 'A.JPG', size: 10, mtime: 100 };

describe('keepersOf (R744)', () => {
  it('lists, for each kind, the enabled instances whose type keeps bytes and takes the kind; Manifest, Webhook and Script never count', () => {
    const instances = [
      instance('nas', 'folder'),
      instance('immich', 'immich'),
      instance('record', 'manifest'),
      instance('hook', 'webhook'),
      instance('run', 'script'),
    ];
    const keepers = keepersOf(instances, plugins);
    // Immich takes photos and videos only (R474); the Folder takes audio too.
    expect(keepers.kinds.get('photo')).toEqual(['nas', 'immich']);
    expect(keepers.kinds.get('video')).toEqual(['nas', 'immich']);
    expect(keepers.kinds.get('audio')).toEqual(['nas']);
  });

  it('leaves out an instance of an unknown type: nothing says it keeps bytes', () => {
    expect(keepersOf([instance('ghost', 'gone-plugin'), instance('nas', 'folder')], plugins).kinds.get('photo')).toEqual(['nas']);
  });

  it('has no keeper for a kind only no-copy instances take, so the file stays (R744)', () => {
    const keepers = keepersOf([instance('record', 'manifest')], plugins);
    expect(keepers.kinds.get('photo') ?? []).toEqual([]);
    expect(new Landing(db, keepers).original(VOLUME, file, 'photo')).toBe(false);
  });

  it('follows a type whose takes depends on its config: a media server with photos off takes no photo', () => {
    const server = instance('plex', 'media_server', { server: 'plex', url: 'http://plex', api_key: 'k', library: '1', photos: false, root: '/import' });
    const keepers = keepersOf([server, instance('nas', 'folder')], plugins);
    expect(keepers.kinds.get('photo')).toEqual(['nas']);
    expect(keepers.kinds.get('video')).toEqual(['plex', 'nas']);
  });
});

describe('Landing.original: the file’s own bytes at every instance that keeps them (D1)', () => {
  const both = keepersOf([instance('nas', 'folder'), instance('backup', 'folder')], plugins);

  it('is true when each keeping instance has a done result for the original', () => {
    row('A.JPG', { results: [{ id: 'nas' }, { id: 'backup' }] });
    expect(new Landing(db, both).original(VOLUME, file, 'photo')).toBe(true);
  });

  it('is false when one keeping instance has none: an Import ▾ to some instances only (C1-05)', () => {
    row('A.JPG', { results: [{ id: 'nas' }] });
    expect(new Landing(db, both).original(VOLUME, file, 'photo')).toBe(false);
  });

  it('adds the results of several jobs for the same file: a Retry of the failed instance completes it (C1-05)', () => {
    row('A.JPG', { status: 'partial', results: [{ id: 'nas' }, { id: 'backup', status: 'failed' }] });
    expect(new Landing(db, both).original(VOLUME, file, 'photo')).toBe(false);
    row('A.JPG', { job: 2, results: [{ id: 'backup' }] });
    expect(new Landing(db, both).original(VOLUME, file, 'photo')).toBe(true);
  });

  it('does not count a skipped result (found at the destination, maybe by size alone) or a failed one', () => {
    row('A.JPG', { results: [{ id: 'nas' }, { id: 'backup', status: 'skipped' }] });
    expect(new Landing(db, both).original(VOLUME, file, 'photo')).toBe(false);
  });

  it('does not count the derived file of a variant: a transform that replaced the original (C4-01, C2-06) or a merge head (C1-04)', () => {
    row('A.JPG', { results: [{ id: 'nas', variant: 'dng' }, { id: 'backup', variant: 'dng' }] });
    expect(new Landing(db, both).original(VOLUME, file, 'photo')).toBe(false);
  });

  it('does not count a result stored before migration 0014 (no variant): it cannot tell the original from a derived file', () => {
    row('A.JPG', { results: [{ id: 'nas', variant: null }, { id: 'backup', variant: null }] });
    expect(new Landing(db, both).original(VOLUME, file, 'photo')).toBe(false);
  });

  it('keys the file by volume, relpath, size and mtime', () => {
    row('A.JPG', { results: [{ id: 'nas' }, { id: 'backup' }] });
    const landing = new Landing(db, both);
    expect(landing.original('drop-other', file, 'photo')).toBe(false);
    expect(landing.original(VOLUME, { ...file, size: 11 }, 'photo')).toBe(false);
    expect(landing.original(VOLUME, { ...file, mtime: 101 }, 'photo')).toBe(false);
    expect(landing.original(VOLUME, { ...file, relpath: 'B.JPG' }, 'photo')).toBe(false);
  });

  it('asks only the instances that take the file’s kind', () => {
    const mixed = keepersOf([instance('nas', 'folder'), instance('immich', 'immich')], plugins);
    row('A.WAV', { results: [{ id: 'nas' }] });
    expect(new Landing(db, mixed).original(VOLUME, { ...file, relpath: 'A.WAV' }, 'audio')).toBe(true);
    expect(new Landing(db, mixed).original(VOLUME, { ...file, relpath: 'A.WAV' }, 'photo')).toBe(false);
  });
});

describe('Landing.twin: a file with the same bytes that landed (C1-03, RX-11)', () => {
  const nas = keepersOf([instance('nas', 'folder')], plugins);

  it('is true when an imported row with that checksum has its original at every keeping instance', () => {
    row('Z.JPG', { checksum: 'abc', results: [{ id: 'nas' }] });
    expect(new Landing(db, nas).twin('abc', 'photo')).toBe(true);
  });

  it('is false for a twin that was a merge member, found at the destination or only reached a destination as a transform’s output', () => {
    row('M.JPG', { status: 'skipped', reason: 'merged', checksum: 'm', results: [] });
    row('X.JPG', { status: 'skipped', reason: 'at_destination', checksum: 'x', results: [{ id: 'nas', status: 'skipped' }] });
    row('R.ARW', { checksum: 'r', results: [{ id: 'nas', variant: 'dng' }] });
    const landing = new Landing(db, nas);
    expect([landing.twin('m', 'photo'), landing.twin('x', 'photo'), landing.twin('r', 'photo')]).toEqual([false, false, false]);
  });

  it('is false for no checksum or an unknown one', () => {
    row('Z.JPG', { checksum: 'abc', results: [{ id: 'nas' }] });
    const landing = new Landing(db, nas);
    expect([landing.twin(null, 'photo'), landing.twin('nope', 'photo')]).toEqual([false, false]);
  });

  it('finds a twin on another volume: the bytes landed all the same', () => {
    row('Z.JPG', { job: 2, volume: 'fake-card', checksum: 'abc', results: [{ id: 'nas' }] });
    expect(new Landing(db, nas).twin('abc', 'photo')).toBe(true);
  });
});

describe('Landing.sidecar: placed by every keeping instance that can place it (C1-01, R745, D47)', () => {
  const both = keepersOf([instance('nas', 'folder', { sidecars: true }), instance('backup', 'folder', { sidecars: true })], plugins);
  const xmp = { relpath: 'DCIM/A.xmp', size: 5, mtime: 7 };
  const placed = (exporter: string, over: Partial<typeof xmp> = {}): void => {
    db.insert(sidecarCopies).values({ volume_id: VOLUME, ...xmp, ...over, exporter_id: exporter, job_id: 1 }).run();
  };

  it('is true when each keeping instance placed it', () => {
    placed('nas');
    placed('backup');
    expect(new Landing(db, both).sidecar(VOLUME, xmp, ['photo'])).toBe(true);
  });

  it('is false when one instance did not: the Folder’s sidecars option is off, or the copy failed', () => {
    placed('nas');
    expect(new Landing(db, both).sidecar(VOLUME, xmp, ['photo'])).toBe(false);
  });

  it('is false for a sidecar of another size or time, and for no clip kind', () => {
    placed('nas');
    placed('backup');
    const landing = new Landing(db, both);
    expect([landing.sidecar(VOLUME, { ...xmp, size: 6 }, ['photo']), landing.sidecar(VOLUME, { ...xmp, mtime: 8 }, ['photo']), landing.sidecar(VOLUME, xmp, [])]).toEqual([false, false, false]);
  });
});

describe('Landing.sidecar: only instances that can place the sidecar count (D47)', () => {
  const xmp = { relpath: 'DCIM/A.xmp', size: 5, mtime: 7 };
  const wav = { relpath: 'DCIM/A.WAV', size: 6, mtime: 7 };
  const placed = (exporter: string, f: { relpath: string; size: number; mtime: number }): void => {
    db.insert(sidecarCopies).values({ volume_id: VOLUME, ...f, exporter_id: exporter, job_id: 1 }).run();
  };

  it('takes the sidecar once the Folder placed it, though Immich keeps the clip and never places a card sidecar', () => {
    const keepers = keepersOf([instance('nas', 'folder', { sidecars: true }), instance('immich', 'immich')], plugins);
    expect(new Landing(db, keepers).sidecar(VOLUME, xmp, ['photo'])).toBe(false);
    placed('nas', xmp);
    expect(new Landing(db, keepers).sidecar(VOLUME, xmp, ['photo'])).toBe(true);
  });

  it('keeps the sidecar when only instances that never place one keep the clip: Immich, Immich (CLI), restic, or a drop-in that does not declare it', () => {
    const only = keepersOf([instance('immich', 'immich'), instance('cli', 'immich-cli'), instance('snap', 'restic')], plugins);
    placed('immich', xmp);
    expect(new Landing(db, only).sidecar(VOLUME, xmp, ['photo', 'video'])).toBe(false);
  });

  it('keeps a non-essential sidecar when the Folder’s sidecars option is off: no instance can place it', () => {
    const keepers = keepersOf([instance('nas', 'folder'), instance('immich', 'immich')], plugins);
    placed('nas', wav);
    expect(new Landing(db, keepers).sidecar(VOLUME, wav, ['photo'])).toBe(false);
  });

  it('still requires every capable instance: a Folder with sidecars on that did not place it blocks', () => {
    const keepers = keepersOf([instance('nas', 'folder', { sidecars: true }), instance('backup', 'folder', { sidecars: true }), instance('immich', 'immich')], plugins);
    placed('nas', xmp);
    expect(new Landing(db, keepers).sidecar(VOLUME, xmp, ['photo'])).toBe(false);
    placed('backup', xmp);
    expect(new Landing(db, keepers).sidecar(VOLUME, xmp, ['photo'])).toBe(true);
  });

  it('counts the instances that take the clip’s kind only: a capable Folder that takes audio is not asked about a photo’s sidecar', () => {
    const keepers = keepersOf([instance('server', 'media_server', { server: 'plex', url: 'http://plex.lan:32400', api_key: 'k', library: '1', sidecars: true }), instance('nas', 'folder', { sidecars: true })], plugins);
    placed('nas', xmp);
    // The media server takes videos only (photos off): a photo's sidecar needs the Folder alone.
    expect(new Landing(db, keepers).sidecar(VOLUME, xmp, ['photo'])).toBe(true);
    expect(new Landing(db, keepers).sidecar(VOLUME, xmp, ['video'])).toBe(false);
  });
});

describe('withLanding: the rows the step is handed', () => {
  const keepers = keepersOf([instance('nas', 'folder', { sidecars: true })], plugins);
  const asRow = (id: number) => db.select().from(jobFiles).all().find((r) => r.id === id)!;
  const proof = (rows: ReturnType<typeof asRow>[]): Record<string, boolean | undefined> =>
    Object.fromEntries(withLanding(db, VOLUME, rows, keepers).map((r) => [r.relpath ?? '', r.landed]));

  it('proves an imported row by its own original’s result, and not one whose original a transform replaced', () => {
    const whole = row('A.JPG', { results: [{ id: 'nas' }] });
    const replaced = row('B.ARW', { results: [{ id: 'nas', variant: 'dng' }] });
    expect(proof([asRow(whole), asRow(replaced)])).toEqual({ 'A.JPG': true, 'B.ARW': false });
  });

  it('proves a skipped / already_imported row by its own key’s earlier results, else by a twin of its bytes (a renamed copy matched by content)', () => {
    row('A.JPG', { job: 2, results: [{ id: 'nas' }], checksum: 'abc' });
    const again = row('A.JPG', { status: 'skipped', reason: 'already_imported' });
    const renamed = row('COPY.JPG', { status: 'skipped', reason: 'already_imported', checksum: 'abc' });
    const guessed = row('GUESS.JPG', { status: 'skipped', reason: 'already_imported' });
    expect(proof([asRow(again), asRow(renamed), asRow(guessed)])).toEqual({ 'A.JPG': true, 'COPY.JPG': true, 'GUESS.JPG': false });
  });

  it('proves a duplicate by its twin’s bytes, not by the index (C1-03)', () => {
    row('M.JPG', { status: 'skipped', reason: 'merged', checksum: 'm' });
    row('T.JPG', { job: 2, checksum: 't', results: [{ id: 'nas' }] });
    const dupOfMember = row('M2.JPG', { status: 'skipped', reason: 'duplicate', checksum: 'm' });
    const dupOfLanded = row('T2.JPG', { status: 'skipped', reason: 'duplicate', checksum: 't' });
    expect(proof([asRow(dupOfMember), asRow(dupOfLanded)])).toEqual({ 'M2.JPG': false, 'T2.JPG': true });
  });

  it('proves a sidecar by its own copy records, for the kinds of the clips it pairs with', () => {
    const clip = row('DCIM/A.RAF', { results: [{ id: 'nas' }] });
    const xmp = row('DCIM/A.xmp', { status: 'ignored', reason: 'sidecar', size: 5, mtime: 7 });
    const wav = row('DCIM/A.WAV', { status: 'ignored', reason: 'sidecar', size: 6, mtime: 7 });
    db.insert(sidecarCopies).values({ volume_id: VOLUME, relpath: 'DCIM/A.WAV', size: 6, mtime: 7, exporter_id: 'nas', job_id: 1 }).run();
    expect(proof([asRow(clip), asRow(xmp), asRow(wav)])).toEqual({ 'DCIM/A.RAF': true, 'DCIM/A.xmp': false, 'DCIM/A.WAV': true });
  });

  it('proves nothing for a row with no relpath, a failed row or an ignored file', () => {
    const failed = row('F.JPG', { status: 'failed' });
    const ignored = row('n.txt', { status: 'ignored', reason: 'file_type' });
    expect(proof([asRow(failed), asRow(ignored)])).toEqual({ 'F.JPG': false, 'n.txt': false });
  });

  it('asks the instances of the kind the extension gives: an audio file needs the Folder, not Immich', () => {
    const audio = keepersOf([instance('nas', 'folder'), instance('immich', 'immich')], plugins);
    row('a.mp3', { results: [{ id: 'nas' }] });
    expect(Object.fromEntries(withLanding(db, VOLUME, [asRow(1)], audio).map((r) => [r.relpath ?? '', r.landed]))).toEqual({ 'a.mp3': true });
  });
});

describe('an earlier job’s proof at a local destination is looked at again, whatever its collision rule says (R794 1, R868)', () => {
  let dir: string;
  let seq = 0;
  /** A Folder instance `nas` under `dir` (sidecars on), with `cfg` over it. */
  const folderAt = (cfg: Record<string, unknown> = {}, id = 'nas') => instance(id, 'folder', { root: dir, sidecars: true, ...cfg });
  const keepersFor = (...instances: ExporterInstance[]) => keepersOf(instances, plugins);
  const overwrite = () => keepersFor(folderAt({ collision: 'overwrite' }));
  const suffix = () => keepersFor(folderAt({ collision: 'suffix' }));
  const asRow = (id: number) => db.select().from(jobFiles).all().find((r) => r.id === id)!;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'aim-landing-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** A destination file holding `content` under `dir`; the proof row records the size and hash of `recorded`. */
  async function destination(content: string, recorded = content, under = dir): Promise<{ at: string; size: number; checksum: string }> {
    seq += 1;
    const at = path.join(under, `dest${seq}`, 'A.JPG');
    await mkdir(path.dirname(at), { recursive: true });
    await writeFile(at, content);
    const probe = path.join(dir, `probe${seq}`);
    await writeFile(probe, recorded);
    return { at, size: Buffer.byteLength(recorded), checksum: (await hashFile(probe)).xxh128 };
  }

  /** Job 2 imported the file earlier (its proof, at `at`); job 3 is the step's job, which found it already imported. */
  function earlier(d: { at: string; size: number; checksum: string }, job = 2, id = 'nas'): number {
    row('A.JPG', { job, size: d.size, checksum: d.checksum, results: [{ id, location: d.at }] });
    return row('A.JPG', { job: 3, size: d.size, status: 'skipped', reason: 'already_imported' });
  }

  const landed = async (rowId: number, keepers = overwrite(), job = 3, extra: Partial<Recheck> = {}): Promise<boolean | undefined> =>
    (await withVerifiedLanding(db, VOLUME, [asRow(rowId)], keepers, { job, ...extra })).map((r) => r.landed)[0];

  it('takes the file when the destination still holds its size and hash', async () => {
    const d = await destination('the same bytes');
    expect(await landed(earlier(d))).toBe(true);
  });

  it('keeps the file when a later job replaced the destination with other bytes of the same size', async () => {
    const d = await destination('another bytes!', 'the same bytes');
    expect(Buffer.byteLength('another bytes!')).toBe(Buffer.byteLength('the same bytes'));
    expect(await landed(earlier(d))).toBe(false);
  });

  it('keeps the file when the destination now has another size, and never reads it', async () => {
    const d = await destination('a much longer replacement file', 'the same bytes');
    vi.mocked(hashFile).mockClear();
    // The default check compares the size before it reads a byte: hashing is the cost.
    expect(await landed(earlier(d))).toBe(false);
    expect(vi.mocked(hashFile)).not.toHaveBeenCalled();
  });

  it('keeps the file when the destination is gone, is a folder, or cannot be read', async () => {
    const gone = await destination('x');
    await rm(gone.at);
    expect(await landed(earlier(gone))).toBe(false);
    const folder = await destination('x');
    await rm(folder.at);
    await mkdir(folder.at);
    expect(await landed(earlier(folder, 4))).toBe(false);
  });

  it('keeps the file when the proof’s row recorded no checksum: nothing to compare the destination with', async () => {
    const d = await destination('the same bytes');
    row('A.JPG', { job: 2, size: d.size, results: [{ id: 'nas', location: d.at }] });
    const again = row('A.JPG', { job: 3, size: d.size, status: 'skipped', reason: 'already_imported' });
    expect(await landed(again)).toBe(false);
  });

  it('keeps the file when the check itself throws', async () => {
    const d = await destination('the same bytes');
    const id = earlier(d);
    expect(await landed(id, overwrite(), 3, { holds: () => Promise.reject(new Error('EIO')) })).toBe(false);
  });

  it('needs no look at a proof of the step’s own job: its destinations are claimed until the job ends (R791)', async () => {
    const id = row('A.JPG', { job: 3, results: [{ id: 'nas', location: path.join(dir, 'never-made.JPG') }] });
    expect(await landed(id)).toBe(true);
  });

  it('looks at the destination under EVERY collision rule: an instance switched from overwrite to suffix since a later job replaced the file stays refused (R868)', async () => {
    const replaced = await destination('another bytes!', 'the same bytes');
    expect(await landed(earlier(replaced), suffix())).toBe(false);
    const intact = await destination('the same bytes');
    expect(await landed(earlier(intact, 4), suffix())).toBe(true);
    expect(await landed(earlier(await destination('y', 'x'), 5), keepersFor(folderAt({ collision: 'skip' })))).toBe(false);
  });

  it('looks at an instance whose own rule never replaces when ANOTHER instance on its root may have (R868)', async () => {
    const both = keepersFor(folderAt({ collision: 'suffix' }, 'nas'), folderAt({ collision: 'overwrite' }, 'also'));
    const d = await destination('another bytes!', 'the same bytes');
    row('A.JPG', { job: 2, size: d.size, checksum: d.checksum, results: [{ id: 'nas', location: d.at }, { id: 'also', location: d.at }] });
    const again = row('A.JPG', { job: 3, size: d.size, status: 'skipped', reason: 'already_imported' });
    expect(await landed(again, both)).toBe(false);
  });

  it('looks at a Folder whose config cannot be read, and at a Media server', async () => {
    const d = await destination('another bytes!', 'the same bytes');
    expect(await landed(earlier(d), keepersFor(folderAt({ collision: 123 })))).toBe(false);
    const server = keepersFor(instance('plex', 'media_server', { server: 'plex', url: 'http://plex.lan:32400', api_key: 'k', library: '1', photos: true, root: dir }));
    expect(await landed(earlier(await destination('another bytes!', 'the same bytes'), 4, 'plex'), server)).toBe(false);
    const intact = await destination('the same bytes');
    expect(await landed(earlier(intact, 5, 'plex'), server)).toBe(true);
  });

  it('counts an earlier proof once any of the instance’s results for the file still holds its bytes', async () => {
    const lost = await destination('another bytes!', 'the same bytes');
    const held = await destination('the same bytes');
    row('A.JPG', { job: 2, size: lost.size, checksum: lost.checksum, results: [{ id: 'nas', location: lost.at }] });
    row('A.JPG', { job: 4, size: held.size, checksum: held.checksum, results: [{ id: 'nas', location: held.at }] });
    const again = row('A.JPG', { job: 3, size: held.size, status: 'skipped', reason: 'already_imported' });
    expect(await landed(again)).toBe(true);
  });

  it('looks at each Folder instance, and one lost copy keeps the file', async () => {
    const mixed = keepersFor(folderAt({}, 'nas'), folderAt({}, 'backup'));
    const nas = await destination('the same bytes');
    const lost = await destination('another bytes!', 'the same bytes');
    const unread = path.join(dir, 'unread.JPG');
    row('A.JPG', { job: 2, size: nas.size, checksum: nas.checksum, results: [{ id: 'nas', location: nas.at }, { id: 'backup', location: nas.at }] });
    const ok = row('A.JPG', { job: 3, size: nas.size, status: 'skipped', reason: 'already_imported' });
    expect(await landed(ok, mixed)).toBe(true);
    row('B.JPG', { job: 2, size: lost.size, checksum: lost.checksum, results: [{ id: 'nas', location: lost.at }, { id: 'backup', location: unread }] });
    const bad = row('B.JPG', { job: 3, size: lost.size, status: 'skipped', reason: 'already_imported' });
    expect(await landed(bad, mixed)).toBe(false);
  });

  it('looks at the twin’s destination for a duplicate and for a renamed copy matched by content', async () => {
    const d = await destination('the same bytes');
    row('T.JPG', { job: 2, size: d.size, checksum: d.checksum, results: [{ id: 'nas', location: d.at }] });
    const dup = row('T2.JPG', { job: 3, size: d.size, status: 'skipped', reason: 'duplicate', checksum: d.checksum });
    const renamed = row('T3.JPG', { job: 3, size: d.size, status: 'skipped', reason: 'already_imported', checksum: d.checksum });
    expect((await withVerifiedLanding(db, VOLUME, [asRow(dup), asRow(renamed)], overwrite(), { job: 3 })).map((r) => r.landed)).toEqual([true, true]);
    await writeFile(d.at, 'another bytes!');
    expect((await withVerifiedLanding(db, VOLUME, [asRow(dup), asRow(renamed)], overwrite(), { job: 3 })).map((r) => r.landed)).toEqual([false, false]);
  });

  it('leaves the scan’s listing trusting results: only the step looks again', async () => {
    const d = await destination('another bytes!', 'the same bytes');
    const id = earlier(d);
    expect(withLanding(db, VOLUME, [asRow(id)], overwrite()).map((r) => r.landed)).toEqual([true]);
  });

  describe('a proof stands only for the destination the instance has now (D49, R870)', () => {
    it('refuses an earlier job’s proof whose location is no longer under a root of the instance, though the file is intact', async () => {
      const a = path.join(dir, 'a');
      const b = path.join(dir, 'b');
      const d = await destination('the same bytes', 'the same bytes', a);
      const id = earlier(d);
      expect(await landed(id, keepersFor(folderAt({ root: b })))).toBe(false);
      expect(await landed(id, keepersFor(folderAt({ root: a })))).toBe(true);
    });

    it('counts the videos root and the audio root as roots of the instance', async () => {
      const videos = path.join(dir, 'videos');
      const d = await destination('the same bytes', 'the same bytes', videos);
      expect(await landed(earlier(d), keepersFor(folderAt({ root: path.join(dir, 'elsewhere'), videos_root: videos })))).toBe(true);
    });

    it('does not ask the step’s own job: a settings change applies to the next job', async () => {
      const id = row('A.JPG', { job: 3, results: [{ id: 'nas', location: path.join(dir, 'a', 'x.JPG') }] });
      expect(await landed(id, keepersFor(folderAt({ root: path.join(dir, 'b') })))).toBe(true);
    });

    it.each([
      ['rclone', { remote: 'nas', path: 'photos' }, { remote: 'nas', path: 'photos/' }, { remote: 'nas', path: '/photos' }, 'nas:photos'],
      ['restic', { repository: '/backups/repo', password: 'pw' }, { repository: '/backups/repo', password: 'pw' }, { repository: '/backups/other', password: 'pw' }, '/backups/repo'],
      ['immich', { url: 'http://immich.lan:2283/', api_key: 'k' }, { url: 'http://immich.lan:2283', api_key: 'k' }, { url: 'http://other.lan:2283', api_key: 'k' }, 'http://immich.lan:2283'],
      ['immich-cli', { url: 'http://immich.lan:2283', api_key: 'k' }, { url: 'http://immich.lan:2283/', api_key: 'k' }, { url: 'https://immich.lan:2283', api_key: 'k' }, 'http://immich.lan:2283'],
    ])('%s: an earlier job’s proof stands while the destination is the same one, and not after it changed', async (type, was, same, other, identity) => {
      const id = row('A.JPG', { job: 2, results: [{ id: 'dest', destination: identity }] });
      expect(id).toBeGreaterThan(0);
      const again = row('A.JPG', { job: 3, status: 'skipped', reason: 'already_imported' });
      expect(await landed(again, keepersFor(instance('dest', type, was)))).toBe(true);
      expect(await landed(again, keepersFor(instance('dest', type, same)))).toBe(true);
      expect(await landed(again, keepersFor(instance('dest', type, other)))).toBe(false);
    });

    it.each([
      ['rclone', { remote: 'nas', path: 'photos' }],
      ['restic', { repository: '/backups/repo', password: 'pw' }],
      ['immich', { url: 'http://immich.lan:2283', api_key: 'k' }],
    ])('%s: a result from before the identity was recorded is refused', async (type, config) => {
      row('A.JPG', { job: 2, results: [{ id: 'dest' }] });
      const again = row('A.JPG', { job: 3, status: 'skipped', reason: 'already_imported' });
      expect(await landed(again, keepersFor(instance('dest', type, config)))).toBe(false);
    });

    it('does not ask the step’s own job for an identity either', async () => {
      const id = row('A.JPG', { job: 3, results: [{ id: 'dest' }] });
      expect(await landed(id, keepersFor(instance('dest', 'rclone', { remote: 'nas', path: 'x' })))).toBe(true);
    });

    it('refuses a remote instance whose config cannot be read', async () => {
      row('A.JPG', { job: 2, results: [{ id: 'dest', destination: 'nas:x' }] });
      const again = row('A.JPG', { job: 3, status: 'skipped', reason: 'already_imported' });
      expect(await landed(again, keepersFor(instance('dest', 'rclone', { remote: 5 })))).toBe(false);
    });
  });

  describe('a drop-in exporter’s earlier proof stands only for the same type and non-secret config (R892)', () => {
    const vault: ExporterType = {
      pluginKind: 'exporter',
      typeId: 'vault',
      displayName: 'Vault',
      config: z.object({ path: z.string(), token: z.string().meta({ secret: true }) }),
      keepsBytes: true,
      placesSidecar: () => true,
      create: () => ({ validate: async () => [], export: async function* () {} }),
    };
    const reg = builtinRegistry();
    reg.register(vault);
    const at = (config: Record<string, unknown>) => keepersOf([instance('v', 'vault', config)], reg);
    const was = { path: '/vault/a', token: 'one' };

    it('stands when the type and the non-secret config are the same, even if the secret changed', async () => {
      row('A.JPG', { job: 2, results: [{ id: 'v', destination: identityOf(instance('v', 'vault', was), reg) }] });
      const again = row('A.JPG', { job: 3, status: 'skipped', reason: 'already_imported' });
      expect(await landed(again, at(was))).toBe(true);
      expect(await landed(again, at({ ...was, token: 'two' }))).toBe(true);
    });

    it('hashes a drop-in’s config once per step: the answer for an instance is the same object every time (Note 4)', () => {
      const keepers = at(was);
      expect(keepers.destination('v')).toBe(keepers.destination('v'));
    });

    it('is refused after a non-secret field changed', async () => {
      row('A.JPG', { job: 2, results: [{ id: 'v', destination: identityOf(instance('v', 'vault', was), reg) }] });
      const again = row('A.JPG', { job: 3, status: 'skipped', reason: 'already_imported' });
      expect(await landed(again, at({ ...was, path: '/vault/b' }))).toBe(false);
    });

    it('is refused for a result with no identity, and for a config the type cannot read', async () => {
      row('A.JPG', { job: 2, results: [{ id: 'v' }] });
      const again = row('A.JPG', { job: 3, status: 'skipped', reason: 'already_imported' });
      expect(await landed(again, at(was))).toBe(false);
      row('B.JPG', { job: 2, results: [{ id: 'v', destination: identityOf(instance('v', 'vault', was), reg) }] });
      const other = row('B.JPG', { job: 3, status: 'skipped', reason: 'already_imported' });
      expect(await landed(other, at({ path: 5 }))).toBe(false);
    });

    it('refuses a sidecar record that has no location, whatever its identity', async () => {
      const identity = identityOf(instance('v', 'vault', was), reg);
      row('A.RAF', { job: 2, results: [{ id: 'v', destination: identity }] });
      const clip = row('A.RAF', { job: 3, status: 'skipped', reason: 'already_imported' });
      const xmp = row('A.xmp', { job: 3, status: 'ignored', reason: 'sidecar', size: 5, mtime: 7 });
      db.insert(sidecarCopies).values({ volume_id: VOLUME, relpath: 'A.xmp', size: 5, mtime: 7, exporter_id: 'v', job_id: 2, location: null, destination: identity }).run();
      const judged = async () => (await withVerifiedLanding(db, VOLUME, [asRow(clip), asRow(xmp)], at(was), { job: 3 })).map((r) => r.landed);
      expect(await judged()).toEqual([true, false]);
      db.update(sidecarCopies).set({ location: 'vault://A.xmp' }).run();
      expect(await judged()).toEqual([true, true]);
    });
  });

  describe('no job signal means the earlier proofs are refused (R893)', () => {
    it('refuses an earlier job’s proof at a local destination, an identified one and a sidecar record; the step’s own job still stands', async () => {
      const d = await destination('the same bytes');
      const id = earlier(d);
      expect(await landed(id, overwrite(), 3, { refuseEarlier: true })).toBe(false);
      expect(await landed(id, overwrite(), 3)).toBe(true);

      row('R.JPG', { job: 2, results: [{ id: 'dest', destination: 'nas:x' }] });
      const remote = row('R.JPG', { job: 3, status: 'skipped', reason: 'already_imported' });
      const rclone = keepersFor(instance('dest', 'rclone', { remote: 'nas', path: 'x' }));
      expect(await landed(remote, rclone)).toBe(true);
      expect(await landed(remote, rclone, 3, { refuseEarlier: true })).toBe(false);

      const own = row('O.JPG', { job: 3, results: [{ id: 'nas', location: path.join(dir, 'never-made.JPG') }] });
      expect(await landed(own, overwrite(), 3, { refuseEarlier: true })).toBe(true);
    });
  });

  describe('a sidecar is judged like a clip, and a clip goes only with its owed sidecars (D48, R869)', () => {
    /** The clip A.RAF (job 3, own proof) and its A.xmp row, with the sidecar record `record` placed by job `job`. */
    async function pair(record: { job?: number; location?: string | null; xxh128?: string | null; destination?: string | null; mtime?: number } | undefined) {
      const clip = row('A.RAF', { job: 3, results: [{ id: 'nas', location: path.join(dir, 'A.RAF') }] });
      const xmp = row('A.xmp', { job: 3, status: 'ignored', reason: 'sidecar', size: 5, mtime: record?.mtime ?? 7 });
      if (record !== undefined) {
        db.insert(sidecarCopies)
          .values({ volume_id: VOLUME, relpath: 'A.xmp', size: 5, mtime: record.mtime ?? 7, exporter_id: 'nas', job_id: record.job ?? 3, location: record.location ?? null, xxh128: record.xxh128 ?? null, destination: record.destination ?? null })
          .run();
      }
      return [clip, xmp] as const;
    }
    const judged = async (rows: readonly (readonly [number, number])[], keepers: ReturnType<typeof overwrite>, job: number) => {
      const [clip, xmp] = rows[0]!;
      return (await withVerifiedLanding(db, VOLUME, [asRow(clip), asRow(xmp)], keepers, { job })).map((r) => [r.landed, r.owed]);
    };

    async function sidecarFile(content: string, name = 'A.xmp'): Promise<{ at: string; xxh128: string }> {
      const at = path.join(dir, 'side', name);
      await mkdir(path.dirname(at), { recursive: true });
      await writeFile(at, content);
      return { at, xxh128: (await hashFile(at)).xxh128 };
    }

    it('trusts a record of the step’s own job', async () => {
      const rows = await pair({ job: 3, location: path.join(dir, 'never-made.xmp') });
      expect(await judged([rows], suffix(), 3)).toEqual([[true, undefined], [true, true]]);
    });

    it('takes an earlier record whose destination still holds the sidecar (size and hash)', async () => {
      const s = await sidecarFile('12345');
      const rows = await pair({ job: 2, location: s.at, xxh128: s.xxh128 });
      expect((await judged([rows], suffix(), 5)).at(1)).toEqual([true, true]);
    });

    it('refuses a record with no hash, even when the destination still has its size and the sidecar’s time (R895)', async () => {
      const s = await sidecarFile('12345');
      await utimes(s.at, 7 / 1000, 7 / 1000);
      for (const xxh128 of [null, '']) {
        const rows = await pair({ job: 2, location: s.at, xxh128, mtime: 7 });
        expect((await judged([rows], suffix(), 5)).at(1)).toEqual([false, true]);
        db.delete(sidecarCopies).run();
        db.delete(jobFiles).run();
        db.delete(exportResults).run();
      }
    });

    it('refuses an earlier record whose destination was replaced, is gone, or has another size', async () => {
      const s = await sidecarFile('12345');
      const rows = await pair({ job: 2, location: s.at, xxh128: s.xxh128 });
      await writeFile(s.at, '54321');
      expect((await judged([rows], suffix(), 5)).at(1)).toEqual([false, true]);
      await writeFile(s.at, '123456');
      expect((await judged([rows], suffix(), 5)).at(1)).toEqual([false, true]);
      await rm(s.at);
      expect((await judged([rows], suffix(), 5)).at(1)).toEqual([false, true]);
    });

    it('refuses an old record with no location', async () => {
      const rows = await pair({ job: 2, location: null });
      expect((await judged([rows], suffix(), 5)).at(1)).toEqual([false, true]);
    });

    it('refuses an earlier record whose location is not under a root of the instance now', async () => {
      const s = await sidecarFile('12345');
      const rows = await pair({ job: 2, location: s.at, xxh128: s.xxh128 });
      expect((await judged([rows], keepersFor(folderAt({ root: path.join(dir, 'else') })), 5)).at(1)).toEqual([false, true]);
    });

    it('does not owe a sidecar no instance can place: it stays alone and holds nothing back', async () => {
      const rows = await pair({ job: 3, location: null });
      const none = keepersFor(folderAt({ sidecars: false }));
      expect(await judged([rows], none, 3)).toEqual([[true, undefined], [false, false]]);
    });

    /** What the step would take from the rows `pair` made, as relpaths. */
    const taken = async (rows: readonly (readonly [number, number])[], job: number, keepers = suffix()): Promise<string[]> => {
      const [clip, xmp] = rows[0]!;
      const handed = await withVerifiedLanding(db, VOLUME, [asRow(clip), asRow(xmp)], keepers, { job });
      return entriesToHandle(handed).map((e) => e.relpath);
    };

    it('takes a verified pair together', async () => {
      const s = await sidecarFile('12345');
      const verified = await pair({ job: 2, location: s.at, xxh128: s.xxh128 });
      expect(await taken([verified], 3)).toEqual(['A.RAF', 'A.xmp']);
    });

    it('keeps both the clip and the sidecar when the sidecar’s record is an old row with no location', async () => {
      const rows = await pair({ job: 2, location: null });
      expect(await taken([rows], 3)).toEqual([]);
    });

    it('keeps both when the sidecar’s destination was replaced since', async () => {
      const s = await sidecarFile('12345');
      const rows = await pair({ job: 2, location: s.at, xxh128: s.xxh128 });
      await writeFile(s.at, '54321');
      expect(await taken([rows], 3)).toEqual([]);
    });

    it('still takes the clip alone when no destination can place the sidecar', async () => {
      const rows = await pair({ job: 3, location: null });
      expect(await taken([rows], 3, keepersFor(folderAt({ sidecars: false })))).toEqual(['A.RAF']);
    });

    it('judges a remote record by its identity', async () => {
      const rclone = (path_: string) => keepersFor(instance('nas', 'rclone', { remote: 'r', path: path_, sidecars: true }));
      const rows = await pair({ job: 2, destination: 'r:x' });
      expect((await judged([rows], rclone('x'), 5)).at(1)).toEqual([true, true]);
      expect((await judged([rows], rclone('y'), 5)).at(1)).toEqual([false, true]);
    });
  });

  describe('the step claims each destination it looks at before it reads it, and stops when the job is cancelled (R871)', () => {
    it('asks the claim for the location first, and refuses the proof when another job holds it', async () => {
      const d = await destination('the same bytes');
      const calls: string[] = [];
      const holds = vi.fn(() => Promise.resolve(true));
      const claim = (location: string) => {
        calls.push(`claim ${location}`);
        return Promise.resolve(true);
      };
      expect(await landed(earlier(d), overwrite(), 3, { claim, holds })).toBe(true);
      expect(calls).toEqual([`claim ${d.at}`]);
      expect(holds).toHaveBeenCalledOnce();

      const held = await destination('the same bytes');
      const inner = vi.fn(() => Promise.resolve(true));
      expect(await landed(earlier(held, 4), overwrite(), 3, { claim: () => Promise.resolve(false), holds: inner })).toBe(false);
      expect(inner).not.toHaveBeenCalled();
    });

    it('reads nothing once the job is cancelled: every proof not yet confirmed stays refused', async () => {
      const d = await destination('the same bytes');
      const controller = new AbortController();
      controller.abort();
      const holds = vi.fn(() => Promise.resolve(true));
      expect(await landed(earlier(d), overwrite(), 3, { signal: controller.signal, holds })).toBe(false);
      expect(holds).not.toHaveBeenCalled();
    });

    it('hands the signal to the hash, so a cancel in the middle of a large file stops it', async () => {
      const d = await destination('the same bytes');
      const controller = new AbortController();
      const seen: Array<AbortSignal | undefined> = [];
      const holds = vi.fn((_location: string, _size: number, _expect: unknown, signal?: AbortSignal) => {
        seen.push(signal);
        controller.abort();
        return Promise.reject(new Error('aborted'));
      });
      expect(await landed(earlier(d), overwrite(), 3, { signal: controller.signal, holds })).toBe(false);
      expect(seen).toEqual([controller.signal]);
      // The real check passes it to hashFile.
      const real = await destination('the same bytes');
      vi.mocked(hashFile).mockClear();
      const live = new AbortController();
      expect(await landed(earlier(real, 4), overwrite(), 3, { signal: live.signal })).toBe(true);
      expect(vi.mocked(hashFile).mock.calls.at(-1)?.[1]).toMatchObject({ signal: live.signal });
    });
  });
});
