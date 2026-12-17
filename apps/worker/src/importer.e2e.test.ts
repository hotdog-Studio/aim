import fs from 'node:fs';
import { appendFile, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { importedFiles, jobFiles, jobLog, jobs, volumes } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import { dropVolumeId } from '@aim/core/drop';
import type { DeviceView } from '@aim/core/events';
import type { ExporterType } from '@aim/core/plugins';
import { uploadVolumeId } from '@aim/core/upload';
import type { ManifestFile, UploadCheck, UploadOffsets } from '@aim/core/upload';
import { copyCard, fixtureCard, stageCard } from '../../../test/helpers/cards.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { tree } from '../test/helpers/tree.ts';
import { hashFile } from './hash.ts';
import { NOTHING_NEW_MESSAGE } from './importer/empty.ts';
import { DropSource } from './sources/drop.ts';
import type { ChunkAnswer } from './uploads/types.ts';

const BASIC_FILES = [
  '2026/2026-10-23/DSC00001.JPG',
  '2026/2026-10-23/DSC00002.JPG',
  '2026/2026-10-23/DSC00003.ARW',
  '2026/2026-10-23/DSC00003.JPG',
  '2026/2026-10-23/MOV00004.MP4',
];

const byName = (a: string, b: string): number => a.localeCompare(b);

/** `a/b.JPG` → `a/b_1.JPG`. */
const suffixed = (relpath: string): string => relpath.replace(/(\.[^./]+)$/, '_1$1');

/** Appends one byte to every file of a card and keeps its mtime, so no file equals the original. */
async function changeEveryFile(dir: string): Promise<void> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = entries.filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
  await Promise.all(
    files.map(async (file) => {
      const { mtime } = await stat(file);
      await appendFile(file, Buffer.from([0x42]));
      await utimes(file, mtime, mtime);
    }),
  );
}

const xxh128Of = async (file: string): Promise<string> => (await hashFile(file)).xxh128;

describe('worker end to end on generated fixture cards', () => {
  let worker: TestWorker;
  let root: string;

  function configure(nas: string, general: Record<string, unknown> = {}): void {
    worker.writeSettings({
      version: 1,
      general: { auto_import: true, poll_interval_s: 1, ...general },
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: { root: nas } }],
    });
  }

  beforeAll(async () => {
    worker = await startWorker({ fixtureCards: ['basic'] });
    root = path.join(worker.configDir, 'nas');
    // Auto-import is on by default: configuring the exporter starts the waiting card (R33).
    configure(root);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it('imports the basic card into the date layout', { timeout: 30_000 }, async () => {
    const job = await worker.finishedJob('fake-basic', 1);
    expect(job).toMatchObject({ status: 'success', files_done: 5, files_skipped: 0 });
    expect(await tree(root)).toEqual(BASIC_FILES);
  });

  it('imports nothing when the same card is unplugged and plugged again', { timeout: 30_000 }, async () => {
    await rm(path.join(worker.fakeDir, 'basic'), { recursive: true, force: true });
    await worker.waitFor((s) => !s.devices.some((d) => d.id === 'fake-basic'), 15_000);
    await copyCard(fixtureCard('basic'), path.join(worker.fakeDir, 'basic'), { staged: true });

    // The card is checked at its plug and has nothing new: its row says so, and the check leaves no job.
    const state = await worker.waitFor((s) => s.devices.some((d) => d.id === 'fake-basic' && d.message === NOTHING_NEW_MESSAGE), 15_000);
    expect(state.devices.find((d) => d.id === 'fake-basic')).toMatchObject({ state: 'done', newFiles: 0 });
    expect(state.jobs).toEqual([]);
    expect(worker.db.select().from(jobs).where(eq(jobs.volume_id, 'fake-basic')).all().map((j) => j.id)).toEqual([(await worker.finishedJob('fake-basic', 1)).id]);
    expect(await tree(root)).toEqual(BASIC_FILES);
  });

  it('keeps both files of a card with duplicate names', { timeout: 30_000 }, async () => {
    await copyCard(fixtureCard('dupes'), path.join(worker.fakeDir, 'dupes'), { staged: true });

    const job = await worker.finishedJob('fake-dupes', 1);
    expect(job).toMatchObject({ status: 'success', files_done: 2, files_skipped: 0 });
    const dupes = (await tree(root)).filter((f) => f.includes('DSC_0001'));
    expect(dupes).toHaveLength(2);
    expect(dupes).toContain('2026/2026-10-23/DSC_0001.JPG');
    expect(dupes).toContain('2026/2026-10-23/DSC_0001_1.JPG');
  });

  it('imports two cards with the same file names at once into one root, one set as _1 (R38)', { timeout: 30_000 }, async () => {
    const shared = path.join(worker.configDir, 'nas-shared');
    configure(shared, { max_concurrent_jobs: 2 });
    // The basic card twice; every file of the second differs by a byte, so neither card's copy
    // can pass for the other's and each must land intact under its own name.
    const cards = { a: path.join(worker.fakeDir, 'basicA'), b: path.join(worker.fakeDir, 'basicB') };
    const plugs = await Promise.all([
      stageCard(fixtureCard('basic'), cards.a),
      stageCard(fixtureCard('basic'), cards.b, changeEveryFile),
    ]);
    await Promise.all(plugs.map((plug) => plug()));

    const [a, b] = await Promise.all([worker.finishedJob('fake-basicA', 1), worker.finishedJob('fake-basicB', 1)]);
    for (const job of [a, b]) expect(job).toMatchObject({ status: 'success', files_done: 5, files_failed: 0 });
    expect(await tree(shared)).toEqual([...BASIC_FILES, ...BASIC_FILES.map(suffixed)].sort(byName));

    // Which card won each name depends on timing; each name and its _1 hold the two sources.
    const pairs = await Promise.all(
      BASIC_FILES.map(async (relpath) => {
        const source = path.join('DCIM', '100MSDCF', path.posix.basename(relpath));
        const landed = [relpath, suffixed(relpath)].map((f) => path.join(shared, ...f.split('/')));
        const [onDisk, sources] = await Promise.all([
          Promise.all(landed.map(xxh128Of)),
          Promise.all([cards.a, cards.b].map((card) => xxh128Of(path.join(card, source)))),
        ]);
        return { relpath, onDisk: onDisk.toSorted(byName), sources: sources.toSorted(byName) };
      }),
    );
    for (const pair of pairs) {
      expect(pair.sources[0], pair.relpath).not.toBe(pair.sources[1]);
      expect(pair.onDisk, pair.relpath).toEqual(pair.sources);
    }
    for (const volumeId of ['fake-basicA', 'fake-basicB']) {
      expect(worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, volumeId)).all()).toHaveLength(5);
    }
  });
});

describe('drop folder', () => {
  const SETTLE_MS = 5000;
  const RESCAN_MS = 30_000;
  const GENERAL = { auto_import: true, poll_interval_s: 1, drop_settle_s: SETTLE_MS / 1000, drop_rescan_s: RESCAN_MS / 1000 };
  /** Holds its job in the export until the job is cancelled. */
  const held: ExporterType = {
    pluginKind: 'exporter',
    typeId: 'held',
    displayName: 'Held',
    config: z.object({}),
    create: () => ({
      validate: async () => [],
      export: async function* (_files, ctx) {
        while (!ctx.cancelled()) await delay(20);
        yield* []; // cancelled: it reports no file
      },
    }),
  };
  /** The basic card's video: `nodcim`'s REC001.MP4 has its size and mtime. */
  const SECOND_VIDEO = path.join(fixtureCard('basic'), 'DCIM', '100MSDCF', 'MOV00004.MP4');
  /** The second video's own mtime, later the same day. */
  const SECOND_VIDEO_AT = new Date('2026-10-23T12:00:00.000Z');
  /**
   * How far the drop walker's clock runs ahead of the real one, so a test reaches a settle or a
   * rescan at once. It only ever grows: a folder walked before a step back would never come due.
   */
  let skew = 0;
  let worker: TestWorker;
  let dropDir: string;
  let tests = 0;
  /** This test's own export root: no test meets another's copies at the destination. */
  let nas: string;

  const folderExporter = (id: string) => ({ id, type: 'folder', name: id, order: 0, enabled: true, config: { root: path.join(worker.configDir, id) } });
  const configure = (exporters: unknown[]): void => worker.writeSettings({ version: 1, general: GENERAL, exporters });
  const deviceOf = async (id: string): Promise<DeviceView | undefined> => (await worker.state()).devices.find((d) => d.id === id);
  const jobsOf = (volumeId: string) => worker.db.select().from(jobs).where(eq(jobs.volume_id, volumeId)).all();
  const sourceStateOf = (volumeId: string) => worker.db.select().from(volumes).where(eq(volumes.id, volumeId)).get()?.source_state;

  /** A walk that began after this call (one in flight may have begun before the last change), then a poll of the cards. */
  async function walk(): Promise<void> {
    await worker.drop!.walkNow();
    await worker.drop!.walkNow();
    await worker.devices.pollNow();
  }

  /** The folders walked now and again `drop_settle_s` later by the walker's clock: unchanged, they have settled. */
  async function settle(): Promise<void> {
    await walk();
    skew += SETTLE_MS;
    await walk();
  }

  /**
   * A new file `<folder>/REC002.MP4`: the second video with its own mtime. A copy keeping
   * MOV00004.MP4's mtime and bytes (as Windows' CopyFile does) would be REC001.MP4 renamed, which never imports (R345, R728).
   */
  async function addSecondVideo(folder: string): Promise<void> {
    const file = path.join(folder, 'REC002.MP4');
    await copyFile(SECOND_VIDEO, file);
    // A `free` box after the movie: a clip of other content than the first, which the fixture clips all share (Decision 5).
    await appendFile(file, Buffer.concat([Buffer.from([0, 0, 0, 14]), Buffer.from('freesecond')]));
    await utimes(file, SECOND_VIDEO_AT, SECOND_VIDEO_AT);
  }

  /** `nodcim`, altered by `alter`, dropped as <drop>/<name> and settled; its first job once it has ended. */
  async function importedFolder(name: string, alter?: (dir: string) => Promise<void>): Promise<JobRow> {
    const plug = await stageCard(fixtureCard('nodcim'), path.join(dropDir, name), alter);
    await plug();
    await settle();
    return worker.finishedJob(dropVolumeId(name), 1);
  }

  beforeAll(async () => {
    // Only the drop source (and the upload source the worker always has).
    worker = await startWorker({ dropDir: true, sources: [], dropNow: () => Date.now() + skew });
    dropDir = worker.dropDir!;
    worker.plugins.register(held);
  }, 60_000);

  // Each test starts from the plain exporter, whatever the test before it configured, with a root of its own.
  beforeEach(() => {
    tests += 1;
    nas = path.join(worker.configDir, `nas-${tests}`);
    configure([folderExporter(`nas-${tests}`)]);
  });

  // No folder of a test is left for the next: each test drops folders of its own names into an empty drop folder.
  afterEach(async () => {
    const names = await readdir(dropDir);
    await Promise.all(names.map((name) => rm(path.join(dropDir, name), { recursive: true, force: true, maxRetries: 5 })));
    await walk();
  });

  afterAll(async () => {
    await worker?.stop();
  });

  it('imports a card copied into <drop>/phone whole, without DCIM, once it has settled, and stores its fingerprint', { timeout: 20_000 }, async () => {
    await copyCard(fixtureCard('nodcim'), path.join(dropDir, 'phone'), { staged: true });
    await walk();
    expect(await deviceOf('drop-phone')).toMatchObject({ state: 'detected', message: 'Settling…', model: 'Drop folder' });
    expect(jobsOf('drop-phone')).toEqual([]);

    skew += SETTLE_MS;
    await walk();
    const job = await worker.finishedJob('drop-phone', 1);
    expect(job).toMatchObject({ status: 'success', files_done: 1, files_skipped: 0 });
    expect(await tree(nas)).toEqual(['2026/2026-10-23/REC001.MP4']);
    expect(await deviceOf('drop-phone')).toMatchObject({ state: 'done' });
    expect(JSON.parse(sourceStateOf('drop-phone') ?? 'null')).toMatchObject({ fingerprint: { count: 1 } });
  });

  it('imports a file added later in a second job after the rescan, listing only it (review focus 4)', { timeout: 20_000 }, async () => {
    expect(await importedFolder('roll')).toMatchObject({ status: 'success', files_done: 1 });
    await addSecondVideo(path.join(dropDir, 'roll'));
    // Not walked before the rescan: the folder stays imported.
    await walk();
    expect(await deviceOf('drop-roll')).toMatchObject({ state: 'done' });
    expect(jobsOf('drop-roll')).toHaveLength(1);

    skew += RESCAN_MS;
    await settle();
    const job = await worker.finishedJob('drop-roll', 2);
    expect(job).toMatchObject({ status: 'success', files_done: 1, files_skipped: 1 });
    const rows = worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, job.id)).all();
    expect(rows.map((r) => [r.relpath, r.status])).toEqual([['REC002.MP4', 'imported']]);
  });

  it('stores the fingerprint of a check that found nothing and leaves no job, so the folder is not checked again at every rescan (Task w10empty)', { timeout: 30_000 }, async () => {
    expect(await importedFolder('quiet')).toMatchObject({ status: 'success', files_done: 1 });
    const stored = () => JSON.parse(sourceStateOf('drop-quiet') ?? 'null') as { fingerprint: { count: number }; outcome: string } | null;
    expect(stored()).toMatchObject({ fingerprint: { count: 1 }, outcome: 'imported' });
    const started: number[] = [];
    const stop = worker.bus.on((e) => {
      if (e.type === 'job' && e.job.volume_id === 'drop-quiet' && e.job.status === 'queued') started.push(e.job.id);
    });
    try {
      // A copy of the imported file under another name, with its bytes and its time: the folder changed and nothing in it is new (R345, R728).
      const original = path.join(dropDir, 'quiet', 'REC001.MP4');
      const copy = path.join(dropDir, 'quiet', 'REC001 copy.MP4');
      const { mtime } = await stat(original);
      await copyFile(original, copy);
      await utimes(copy, mtime, mtime);
      skew += RESCAN_MS;
      await settle();

      await worker.waitFor((s) => s.devices.some((d) => d.id === 'drop-quiet' && d.message === NOTHING_NEW_MESSAGE), 15_000);
      expect(started).toHaveLength(1);
      expect(jobsOf('drop-quiet')).toHaveLength(1);
      expect(await deviceOf('drop-quiet')).toMatchObject({ state: 'done', newFiles: 0 });
      // The finish stored what it always stores: the fingerprint of the folder as the check saw it.
      expect(stored()).toMatchObject({ fingerprint: { count: 2 }, outcome: 'imported' });

      // Nothing starts again at the next rescans.
      for (let again = 0; again < 2; again += 1) {
        skew += RESCAN_MS;
        await settle();
      }
      expect(started).toHaveLength(1);
      expect(jobsOf('drop-quiet')).toHaveLength(1);
      expect(await deviceOf('drop-quiet')).toMatchObject({ state: 'done' });
    } finally {
      stop();
    }
  });

  it('imports the unchanged folder again in full after Forget history, its stored fingerprint gone first (R304)', { timeout: 20_000 }, async () => {
    expect(await importedFolder('camera', addSecondVideo)).toMatchObject({ status: 'success', files_done: 2 });
    const forget = await worker.send('DELETE', '/volumes/drop-camera/history');
    expect(forget.status).toBe(200);
    expect(sourceStateOf('drop-camera')).toBeNull();

    await walk();
    // Both files run again; the copies already at the destination are skipped there.
    expect(await worker.finishedJob('drop-camera', 2)).toMatchObject({ status: 'success', files_total: 2 });
  });

  it('fails the job "Device removed" when the folder is deleted during its import, and imports it again once re-created (review focus 3)', { timeout: 20_000 }, async () => {
    configure([{ id: 'hold', type: 'held', name: 'Hold', order: 0, enabled: true, config: {} }]);
    await copyCard(fixtureCard('nodcim'), path.join(dropDir, 'pulled'), { staged: true });
    await settle();
    await worker.waitFor((s) => s.jobs.some((j) => j.volume_id === 'drop-pulled' && j.phase === 'uploading'), 15_000);

    await rm(path.join(dropDir, 'pulled'), { recursive: true, force: true, maxRetries: 5 });
    await walk();
    expect(await worker.finishedJob('drop-pulled', 1)).toMatchObject({ status: 'failed', message: 'Device removed' });
    expect(await deviceOf('drop-pulled')).toBeUndefined();

    configure([folderExporter('again')]);
    await copyCard(fixtureCard('nodcim'), path.join(dropDir, 'pulled'), { staged: true });
    await settle();
    expect(await worker.finishedJob('drop-pulled', 2)).toMatchObject({ status: 'success', files_done: 1 });
  });

  describe('after import (Task 137)', () => {
    /**
     * The drop folder and the exports on different devices (`stat` reports it): the link fast path (Task 138) needs one device,
     * so the exporter copies and the step moves the originals itself. Without it, a test machine's one disk links them in.
     */
    let devices: { mockRestore(): void } | undefined;
    const apart = (): void => {
      const real = fs.promises.stat.bind(fs.promises);
      devices = vi.spyOn(fs.promises, 'stat').mockImplementation((async (p: fs.PathLike, o?: unknown) => {
        const st = await real(p, o as never);
        return Object.assign(st, { dev: String(p).startsWith(dropDir) ? 1 : 2 });
      }) as never);
    };
    afterEach(() => {
      devices?.mockRestore();
      devices = undefined;
    });

    /** `nodcim` plus a second video and a text file, dropped as <drop>/<name>; the card's rule is set once its row exists, then the folder settles. */
    async function importedWith(name: string, rules: unknown, alter: (dir: string) => Promise<void> = withNotes): Promise<JobRow> {
      const plug = await stageCard(fixtureCard('nodcim'), path.join(dropDir, name), alter);
      await plug();
      await walk();
      const patched = await worker.send('PATCH', `/volumes/${dropVolumeId(name)}`, { rules });
      expect(patched.status, await patched.clone().text()).toBe(200);
      return settled(name);
    }

    /** Settles the folder and returns its first job once it has ended (and the step with it). */
    async function settled(name: string): Promise<JobRow> {
      await settle();
      return worker.finishedJob(dropVolumeId(name), 1);
    }

    async function withNotes(dir: string): Promise<void> {
      await addSecondVideo(dir);
      await writeFile(path.join(dir, 'notes.txt'), 'not media');
    }

    const logOf = (jobId: number): string[] => worker.db.select().from(jobLog).where(eq(jobLog.job_id, jobId)).all().map((r) => r.line ?? '');

    it('keeps the files where they are by default', { timeout: 20_000 }, async () => {
      expect(await importedFolder('kept', withNotes)).toMatchObject({ status: 'success', files_done: 2 });
      expect(await tree(path.join(dropDir, 'kept'))).toEqual(['notes.txt', 'REC001.MP4', 'REC002.MP4']);
    });

    it("moves what a job landed into <drop>/.aim-done/<card>, leaves the file it ignored, and does not import the folder again", { timeout: 30_000 }, async () => {
      apart();
      const job = await importedWith('moved', { after_import: 'move' });
      expect(job).toMatchObject({ status: 'success', files_done: 2 });
      expect(await tree(nas)).toEqual(['2026/2026-10-23/REC001.MP4', '2026/2026-10-23/REC002.MP4']);
      expect(await tree(dropDir)).toEqual(['.aim-done/moved/REC001.MP4', '.aim-done/moved/REC002.MP4', 'moved/notes.txt']);
      expect(logOf(job.id)).toContain('After import: 2 files moved to .aim-done/moved');
      expect(await deviceOf('drop-moved')).toMatchObject({ state: 'done' });

      skew += RESCAN_MS;
      await settle();
      expect(jobsOf('drop-moved')).toHaveLength(1);
      expect(await deviceOf('drop-moved')).toMatchObject({ state: 'done' });
      expect(JSON.parse(sourceStateOf('drop-moved') ?? 'null')).toMatchObject({ fingerprint: { count: 1 } });
    });

    it('deletes the files and the folder they emptied: the card leaves the dashboard', { timeout: 30_000 }, async () => {
      const job = await importedWith('deleted', { after_import: 'delete' }, addSecondVideo);
      expect(job).toMatchObject({ status: 'success', files_done: 2 });
      expect(await tree(nas)).toEqual(['2026/2026-10-23/REC001.MP4', '2026/2026-10-23/REC002.MP4']);
      expect(await readdir(dropDir)).toEqual([]);
      // The Folder exporter may already have linked the originals into the destination and removed their names (Task 138): then the step finds them gone.
      expect(logOf(job.id).filter((line) => /^After import: .*, the emptied folder removed$/.test(line))).toHaveLength(1);
      await walk();
      expect(await deviceOf('drop-deleted')).toBeUndefined();
    });

    it('removes a card folder left holding only the marker, and names a file already in the done folder _1 (R656, R666)', { timeout: 30_000 }, async () => {
      apart();
      await importedWith('twice', { after_import: 'move' }, async (dir) => {
        await writeFile(path.join(dir, '.aim-ready'), '');
      });
      expect(await tree(dropDir)).toEqual(['.aim-done/twice/REC001.MP4']);

      // The same name dropped again with other bytes imports as a new file and is moved beside the first.
      const again = await stageCard(fixtureCard('nodcim'), path.join(dropDir, 'twice'), async (dir) => {
        await appendFile(path.join(dir, 'REC001.MP4'), Buffer.from([0x42]));
      });
      await again();
      await settle();
      const second = await worker.finishedJob('drop-twice', 2);
      expect(second).toMatchObject({ status: 'success', files_done: 1 });
      expect(await tree(dropDir)).toEqual(['.aim-done/twice/REC001_1.MP4', '.aim-done/twice/REC001.MP4']);
    });

    describe('the link fast path (Task 138): on one device the exporter links what the step would move anyway', () => {
      const REC001 = path.join(fixtureCard('nodcim'), 'REC001.MP4');

      it.each(['move', 'delete'] as const)(
        'with after_import %s the files land by link: hashes recorded, nothing left to move',
        { timeout: 30_000 },
        async (policy) => {
          const name = `renamed-${policy}`;
          const job = await importedWith(name, { after_import: policy });
          expect(job).toMatchObject({ status: 'success', files_done: 2 });
          expect(await tree(nas)).toEqual(['2026/2026-10-23/REC001.MP4', '2026/2026-10-23/REC002.MP4']);
          // The originals went into the destination, not the done folder; the file nobody took stays.
          expect(await tree(dropDir)).toEqual([`${name}/notes.txt`]);
          expect(await xxh128Of(path.join(nas, '2026', '2026-10-23', 'REC001.MP4'))).toBe(await xxh128Of(REC001));
          const rows = worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, job.id)).all();
          expect(rows.filter((r) => r.status === 'imported').map((r) => r.relpath ?? '').sort(byName)).toEqual(['REC001.MP4', 'REC002.MP4']);
          expect(worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, dropVolumeId(name))).all()).toHaveLength(2);
          // A file that is already gone counts as handled: the step has nothing to warn about.
          expect(logOf(job.id).filter((line) => /stay/i.test(line))).toEqual([]);
        },
      );

      it.each(['move', 'delete'] as const)(
        'with after_import %s the folder is not imported again once its originals are gone: no second job at the rescan',
        { timeout: 30_000 },
        async (policy) => {
          const name = `renamed-again-${policy}`;
          await importedWith(name, { after_import: policy });
          expect(await tree(dropDir)).toEqual([`${name}/notes.txt`]);

          skew += RESCAN_MS;
          await settle();
          expect(jobsOf(dropVolumeId(name))).toHaveLength(1);
          expect(await deviceOf(dropVolumeId(name))).toMatchObject({ state: 'done' });
        },
      );

      /** Refuses every file, as a destination that is down does. */
      const failing: ExporterType = {
        pluginKind: 'exporter',
        typeId: 'failing',
        displayName: 'Failing',
        config: z.object({}),
        create: () => ({
          validate: async () => [],
          export: async function* (files) {
            for (const file of files) yield { file, status: 'failed' as const, error: 'refused' };
          },
        }),
      };
      /** A destination of audio only: it takes none of the folder's photos and videos. */
      const audioOnly: ExporterType = { ...failing, typeId: 'audio-only', displayName: 'Audio only', takes: ['audio'] };
      const instance = (id: string, type: string, order: number) => ({ id, type, name: id, order, enabled: true, config: {} });

      beforeAll(() => {
        worker.plugins.register(failing);
        worker.plugins.register(audioOnly);
      });

      it('copies when another destination takes the same files too: one that fails leaves the originals for a Retry (R704)', { timeout: 30_000 }, async () => {
        configure([folderExporter(`nas-${tests}`), instance('down', 'failing', 1)]);
        const job = await importedWith('sole-not', { after_import: 'delete' });
        expect(job.status).not.toBe('success');
        expect(await tree(nas)).toEqual(['2026/2026-10-23/REC001.MP4', '2026/2026-10-23/REC002.MP4']);
        expect(await tree(dropDir)).toEqual(['sole-not/notes.txt', 'sole-not/REC001.MP4', 'sole-not/REC002.MP4']);
      });

      it('links when the other destinations take other kinds only', { timeout: 30_000 }, async () => {
        configure([folderExporter(`nas-${tests}`), instance('rec', 'audio-only', 1)]);
        const job = await importedWith('sole-kinds', { after_import: 'delete' });
        expect(job).toMatchObject({ status: 'success', files_done: 2 });
        expect(await tree(nas)).toEqual(['2026/2026-10-23/REC001.MP4', '2026/2026-10-23/REC002.MP4']);
        expect(await tree(dropDir)).toEqual(['sole-kinds/notes.txt']);
      });

      it('copies with after_import keep, as before: the originals stay', { timeout: 30_000 }, async () => {
        const job = await importedWith('copied', { after_import: 'keep' });
        expect(job).toMatchObject({ status: 'success', files_done: 2 });
        expect(await tree(nas)).toEqual(['2026/2026-10-23/REC001.MP4', '2026/2026-10-23/REC002.MP4']);
        expect(await tree(dropDir)).toEqual(['copied/notes.txt', 'copied/REC001.MP4', 'copied/REC002.MP4']);
      });

      it('copies when the folder and the destination are on different devices, then moves the originals itself', { timeout: 30_000 }, async () => {
        apart();
        const job = await importedWith('apart', { after_import: 'move' });
        expect(job).toMatchObject({ status: 'success', files_done: 2 });
        expect(await tree(nas)).toEqual(['2026/2026-10-23/REC001.MP4', '2026/2026-10-23/REC002.MP4']);
        expect(await tree(dropDir)).toEqual(['.aim-done/apart/REC001.MP4', '.aim-done/apart/REC002.MP4', 'apart/notes.txt']);
      });
    });
  });
});

describe('a drop folder that keeps receiving files (FTP push from a camera)', () => {
  const INTERVAL_MS = 5000;
  /** The longest a timer may be set for (about 25 days): the walker's own tick never comes within a test. */
  const PARKED_MS = 2 ** 31 - 1;
  const GENERAL = { auto_import: true, poll_interval_s: 1, drop_settle_s: 60, drop_rescan_s: 300 };
  const REC001 = path.join(fixtureCard('nodcim'), 'REC001.MP4');
  const VIDEO = path.join(fixtureCard('basic'), 'DCIM', '100MSDCF', 'MOV00004.MP4');
  /** Each file is dated by hand, so no copy reads as a rename of another (R345). */
  const DATED = { REC001: new Date('2026-10-23T11:00:00.000Z'), REC002: new Date('2026-10-23T12:00:00.000Z'), REC003: new Date('2026-10-23T13:00:00.000Z'), NEXT_DAY: new Date('2026-10-24T11:00:00.000Z') };
  let worker: TestWorker;
  let ftp: string;
  let source: DropSource;
  let clock: number;
  /** Runs inside the next job's export: the camera sends a file while the job runs. */
  let duringJob: (() => Promise<void>) | undefined;

  /** The folder exporter, running `duringJob` (once) as a job's export begins. */
  const hooked = (folder: ExporterType): ExporterType => ({
    ...folder,
    typeId: 'folder-hooked',
    displayName: 'Folder (hooked)',
    supportsTest: false,
    create: (id, config) => {
      const inner = folder.create(id, config);
      return {
        validate: (ctx) => inner.validate(ctx),
        export: async function* (files, ctx) {
          const hook = duringJob;
          duringJob = undefined;
          await hook?.();
          yield* inner.export(files, ctx);
        },
      };
    },
  });

  const importedOf = (volumeId: string): string[] =>
    worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, volumeId)).all().map((r) => r.relpath ?? '').sort(byName);
  const rowsOf = (job: JobRow): Array<[string, string]> =>
    worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, job.id)).all().map((r) => [r.relpath ?? '', r.status ?? '']);

  /** Writes `bytes` to `<ftp>/<card>/<name>` dated `at`, as a camera's upload leaves it. */
  async function send(card: string, name: string, bytes: Buffer, at: Date): Promise<void> {
    const file = path.join(ftp, card, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
    await utimes(file, at, at);
  }

  /** `count` polls of the folder, a continuous interval apart on the walker's clock. */
  async function polls(count: number): Promise<void> {
    if (count === 0) return;
    await source.walkNow();
    clock += INTERVAL_MS;
    await polls(count - 1);
  }

  beforeAll(async () => {
    ftp = await mkdtemp(path.join(tmpdir(), 'aim-ftp-'));
    clock = Date.now();
    source = new DropSource({
      dir: ftp,
      instance: 'ftp',
      settleMs: () => GENERAL.drop_settle_s * 1000,
      rescanMs: () => GENERAL.drop_rescan_s * 1000,
      continuousMs: INTERVAL_MS,
      // The walker's own timer is parked: this test walks by `walkNow` on its injected clock, and a real tick after `clock += INTERVAL_MS` would count as an extra poll (R501).
      tickMs: () => PARKED_MS,
      now: () => clock,
      storedState: () => undefined,
      log: () => undefined,
    });
    worker = await startWorker({ sources: [source] });
    // The walker's walk at start has ended (it joins one in flight), so no walk of its own is left to land between two of the test's.
    await source.walkNow();
    worker.plugins.register(hooked(worker.plugins.exporters.get('folder') as ExporterType));
    const root = path.join(worker.configDir, 'nas');
    worker.writeSettings({ version: 1, general: GENERAL, exporters: [{ id: 'nas', type: 'folder-hooked', name: 'nas', order: 0, enabled: true, config: { root } }] });
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await rm(ftp, { recursive: true, force: true, maxRetries: 5 });
  });

  describe('a file that is still growing', () => {
    let first: JobRow;
    let second: JobRow;

    beforeAll(async () => {
      const video = await readFile(VIDEO);
      await send('growing', 'REC001.MP4', await readFile(REC001), DATED.REC001);
      await send('growing', 'REC003.MP4', video.subarray(0, 100), DATED.REC003);
      await polls(1);
      await send('growing', 'REC003.MP4', video.subarray(0, 200), DATED.REC003);
      await polls(1);
      await worker.devices.pollNow();
      first = await worker.finishedJob('drop-growing', 1);
      await send('growing', 'REC003.MP4', video, DATED.REC003);
      await polls(2);
      await worker.devices.pollNow();
      second = await worker.finishedJob('drop-growing', 2);
    }, 60_000);

    it('is left out of the first batch, which imports the files that are whole', () => {
      expect(rowsOf(first)).toEqual([['REC001.MP4', 'imported']]);
    });

    it('is imported by the next batch once it is whole and has held for two polls', () => {
      expect(rowsOf(second)).toEqual([['REC003.MP4', 'imported']]);
    });

    it('leaves every file imported exactly once', () => {
      expect(importedOf('drop-growing')).toEqual(['REC001.MP4', 'REC003.MP4']);
    });
  });

  describe('a file that arrives while a job runs', () => {
    let first: JobRow;
    let second: JobRow;

    beforeAll(async () => {
      await send('arriving', 'REC001.MP4', await readFile(REC001), DATED.NEXT_DAY);
      duringJob = async () => {
        await send('arriving', 'REC002.MP4', await readFile(VIDEO), DATED.REC002);
        await polls(2);
      };
      await polls(2);
      await worker.devices.pollNow();
      first = await worker.finishedJob('drop-arriving', 1);
      await worker.devices.pollNow();
      second = await worker.finishedJob('drop-arriving', 2);
      await polls(2);
      await worker.devices.pollNow();
    }, 60_000);

    it('is not in the job that was running', () => {
      expect(rowsOf(first)).toEqual([['REC001.MP4', 'imported']]);
    });

    it('is imported by the next batch', () => {
      expect(rowsOf(second)).toEqual([['REC002.MP4', 'imported']]);
    });

    it('is the next batch that finds the first file already imported', () => {
      expect(second.files_skipped).toBe(1);
    });

    it('leaves every file imported exactly once, and no third job', () => {
      expect({ files: importedOf('drop-arriving'), jobs: worker.db.select().from(jobs).where(eq(jobs.volume_id, 'drop-arriving')).all().length }).toEqual({
        files: ['REC001.MP4', 'REC002.MP4'],
        jobs: 2,
      });
    });
  });
});

describe('upload', () => {
  /** The basic card as a browser picks it: the five media files first, then the GoPro proxy and the AppleDouble file. */
  const PICKED = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.ARW', 'DSC00003.JPG', 'MOV00004.MP4', 'GOPR0005.LRV', '._DSC00001.JPG'];
  /** The same photos as a phone hands them over again: other names, the extension kept. */
  const RENAMED = ['IMG_1001.JPG', 'IMG_1002.JPG', 'IMG_1003.ARW', 'IMG_1003.JPG', 'IMG_1004.MP4', 'IMG_1005.LRV', '._IMG_1001.JPG'];
  const WANTED = [0, 1, 2, 3, 4];
  const IGNORED: UploadCheck['ignored'] = [
    { n: 5, reason: 'file_type' },
    { n: 6, reason: 'hidden' },
  ];
  /** Sent in one chunk; every other wanted file goes in three, one request after the answer to the one before. */
  const WHOLE = 2;
  const chunkSizeOf = (n: number): number => (n === WHOLE ? files[n]!.size : Math.ceil(files[n]!.size / 3));
  const PHONE = '1'.repeat(32);
  const LAPTOP = '2'.repeat(32);
  let worker: TestWorker;
  let root: string;
  let files: ManifestFile[];
  let bytes: Buffer[];
  let firstJob: number;

  const manifestOf = (browser: string, picked = files) => ({ card: { id: browser, name: 'iPhone · Safari' }, files: picked });

  async function check(manifest: unknown): Promise<UploadCheck> {
    const res = await worker.post('/uploads/check', manifest);
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as UploadCheck;
  }

  async function create(browser: string): Promise<{ job_id: number; send: number[] }> {
    const res = await worker.post('/uploads', manifestOf(browser));
    expect(res.status, await res.clone().text()).toBe(202);
    return (await res.json()) as { job_id: number; send: number[] };
  }

  /** PUTs file `n` in chunks of at most `size` bytes, each after the answer to the one before, as a browser does. */
  function sendFile(jobId: number, n: number, size: number): Promise<Array<ChunkAnswer & { status: number }>> {
    const data = bytes[n]!;
    const starts = Array.from({ length: Math.ceil(data.length / size) }, (_, i) => i * size);
    return starts.reduce<Promise<Array<ChunkAnswer & { status: number }>>>(
      (previous, start) =>
        previous.then(async (answers) => {
          const end = Math.min(start + size, data.length) - 1;
          const res = await worker.put(`/uploads/${jobId}/files/${n}`, data.subarray(start, end + 1), {
            'Content-Range': `bytes ${start}-${end}/${data.length}`,
          });
          answers.push({ status: res.status, ...((await res.json()) as ChunkAnswer) });
          return answers;
        }),
      Promise.resolve([]),
    );
  }

  /** What `sendFile` answers when every chunk is taken: the running offset, then `done` with the last one. */
  function runningOffsets(length: number, size: number): Array<ChunkAnswer & { status: number }> {
    return Array.from({ length: Math.ceil(length / size) }, (_, i) => {
      const offset = Math.min((i + 1) * size, length);
      return { status: 200, offset, done: offset === length };
    });
  }

  beforeAll(async () => {
    const dir = path.join(fixtureCard('basic'), 'DCIM', '100MSDCF');
    const paths = PICKED.map((name) => path.join(dir, name));
    const [stats, hashes] = await Promise.all([Promise.all(paths.map((p) => stat(p))), Promise.all(paths.map((p) => hashFile(p)))]);
    bytes = await Promise.all(paths.map((p) => readFile(p)));
    files = PICKED.map((name, n) => ({
      n,
      relpath: `DCIM/100MSDCF/${name}`,
      size: stats[n]!.size,
      mtime: Math.trunc(stats[n]!.mtimeMs),
      xxh128: hashes[n]!.xxh128,
    }));
    // No card source: only the upload source the worker always has.
    worker = await startWorker({ sources: [] });
    root = path.join(worker.configDir, 'nas');
    worker.writeSettings({
      version: 1,
      general: { auto_import: false },
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: { root } }],
    });
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it('checks the basic card, receives its media files in chunks and imports them under their capture dates', { timeout: 30_000 }, async () => {
    const volumeId = uploadVolumeId(PHONE);
    const bytesToSend = WANTED.reduce((sum, n) => sum + files[n]!.size, 0);
    expect(await check(manifestOf(PHONE))).toEqual({ send: WANTED, skipped: [], ignored: IGNORED, bytes_to_send: bytesToSend });

    const { job_id: jobId, send } = await create(PHONE);
    expect(send).toEqual(WANTED);
    firstJob = jobId;
    await vi.waitFor(
      async () => {
        const offsets = (await (await worker.get(`/uploads/${jobId}`)).json()) as UploadOffsets;
        expect(offsets).toMatchObject({ job_id: jobId, phase: 'receiving' });
      },
      { timeout: 20_000, interval: 50 },
    );

    const answers = await Promise.all(WANTED.map((n) => sendFile(jobId, n, chunkSizeOf(n))));
    for (const n of WANTED) {
      const expected = runningOffsets(files[n]!.size, chunkSizeOf(n));
      expect(answers[n], PICKED[n]).toEqual(expected);
    }

    const job = await worker.finishedJob(volumeId);
    expect(job).toMatchObject({ id: jobId, status: 'success', files_done: 5, files_skipped: 0, files_ignored: 2 });
    expect(await tree(root)).toEqual(BASIC_FILES);
    expect((await worker.state()).devices.map((d) => d.id)).not.toContain(volumeId);
  });

  it('answers a second check of the same files, and of the same photos under new names and mtimes, with nothing to send (R239)', async () => {
    const expected = { send: [], skipped: WANTED.map((n) => ({ n, job_id: firstJob })), ignored: IGNORED, bytes_to_send: 0 };
    expect(await check(manifestOf(PHONE))).toEqual(expected);

    const renamed = files.map((f) => ({ ...f, relpath: `Camera Roll/${RENAMED[f.n]}`, mtime: f.mtime + 86_400_000 }));
    expect(await check(manifestOf(PHONE, renamed))).toEqual(expected);
  });

  it('goes on without the files when the browser finishes before sending any; a later chunk finds nothing', { timeout: 30_000 }, async () => {
    const { job_id: jobId, send } = await create(LAPTOP);
    expect(send).toEqual(WANTED);
    expect((await worker.post(`/uploads/${jobId}/finish`)).status).toBe(204);

    const job = await worker.finishedJob(uploadVolumeId(LAPTOP));
    // Nothing arrived, so nothing was imported: `finalStatus` fails a job whose every new file failed.
    expect(job).toMatchObject({ id: jobId, status: 'failed', files_done: 0, files_failed: 5, files_ignored: 2 });
    const rows = worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all();
    expect(Object.fromEntries(rows.map((r) => [path.posix.basename(r.relpath ?? ''), [r.status, r.reason]]))).toEqual({
      ...Object.fromEntries(WANTED.map((n) => [PICKED[n], ['failed', 'not_received']])),
      'GOPR0005.LRV': ['ignored', 'file_type'],
      '._DSC00001.JPG': ['ignored', 'hidden'],
    });
    expect(rows).toHaveLength(PICKED.length);

    const late = await worker.put(`/uploads/${jobId}/files/0`, bytes[0]!.subarray(0, 2), { 'Content-Range': `bytes 0-1/${files[0]!.size}` });
    expect(late.status).toBe(404);
    expect(await late.json()).toEqual({ error: `No upload for job ${jobId}` });
  });
});
