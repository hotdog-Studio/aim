import fs, { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { exportResults, importedFiles, jobFiles, jobs, migrateDb, openDb, settings, volumes } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { DeviceInfo, ExportContext, ExporterType, Source, TransformerType } from '@aim/core/plugins';
import { z } from 'zod';
import { copyCard, fixtureCard } from '../../../test/helpers/cards.ts';
import { startWorker } from '../test/harness.ts';
import { declared } from '../test/helpers/entries.ts';
import type { TestWorker } from '../test/harness.ts';
import { folderExporter } from './exporters/folder.ts';
import type { FolderConfigSchema } from './exporters/folder.ts';
import { DirSession } from './sources/dir-session.ts';

const BASIC_DCIM = 'DCIM/100MSDCF';
const BASIC_MEDIA = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.ARW', 'DSC00003.JPG', 'MOV00004.MP4'];
const DUPLICATE_ID_WARNING = 'Another connected card has the same ID';

interface Instance {
  id: string;
  type: string;
  name: string;
  order: number;
  config: Record<string, unknown>;
}

const folder = (id: string, root: string, order = 0, type = 'folder'): Instance => ({
  id,
  type,
  name: id.toUpperCase(),
  order,
  config: { root },
});

/** Jobs are started by hand (auto-import off) and make no thumbnails. */
function configure(worker: TestWorker, exporters: Instance[], transforms: Array<Record<string, unknown>> = []): void {
  const doc = {
    version: 1,
    general: { auto_import: false, thumbnails: false },
    exporters: exporters.map((e) => ({ enabled: true, ...e })),
    transforms,
  };
  worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
  worker.settings.reload();
}

async function importCard(worker: TestWorker, volumeId: string): Promise<JobRow> {
  const id = await worker.queue.enqueue(volumeId, 'manual', {});
  await worker.queue.drain();
  return worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
}

const jobRow = (worker: TestWorker, id: number) => worker.db.select().from(jobs).where(eq(jobs.id, id)).get();
const filesOf = (worker: TestWorker, jobId: number) =>
  worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all();
const resultsOf = (worker: TestWorker, jobId: number) =>
  worker.db.select().from(exportResults).where(eq(exportResults.job_id, jobId)).all();
const dedupeOf = (worker: TestWorker, volumeId: string) =>
  worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, volumeId)).all();

function statusOf(worker: TestWorker, jobId: number): Record<string, string> {
  return Object.fromEntries(filesOf(worker, jobId).map((f) => [path.posix.basename(f.relpath!), f.status!]));
}

/** Every file under `root` (hidden ones included), as sorted POSIX paths relative to it; [] when it is missing. */
async function tree(root: string): Promise<string[]> {
  if (!existsSync(root)) return [];
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort((a, b) => a.localeCompare(b));
}

const partFiles = async (root: string): Promise<string[]> => (await tree(root)).filter((f) => f.endsWith('.part'));

/** The `.part` files under `root` right now, as POSIX paths; for a check inside a copy's progress callback. */
function partFilesSync(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.part'))
    .map((e) => path.join(e.parentPath, e.name).split(path.sep).join('/'));
}

describe('edge cases of an import', () => {
  const CARDS = ['full', 'shared', 'unusable', 'big', 'noexif', 'twin', 'retry'];
  let worker: TestWorker;

  beforeAll(async () => {
    worker = await startWorker({
      fixtureCards: ['big', 'noexif'],
      prepare: async (fakeDir) => {
        const basics = ['full', 'shared', 'unusable', 'twin', 'retry'];
        await Promise.all(basics.map((name) => copyCard(fixtureCard('basic'), path.join(fakeDir, name))));
      },
    });
    configure(worker, []);
    await worker.waitFor(
      (s) => CARDS.every((n) => s.devices.some((d) => d.id === `fake-${n}` && d.state === 'waiting')),
      15_000,
    );
  }, 60_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await worker?.stop();
  });

  it('fails a job whose files do not fit on the root before copying anything', async () => {
    const root = path.join(worker.configDir, 'nas-full');
    const statfs = fs.promises.statfs;
    // The root's filesystem has 1 byte free: less than the card's bytes, with min_free_gb 0.
    vi.spyOn(fs.promises, 'statfs').mockImplementation((async (p: fs.PathLike) => {
      const real = await statfs(p);
      return String(p) === root ? Object.assign(real, { bsize: 1, bavail: 1 }) : real;
    }) as typeof fs.promises.statfs);
    configure(worker, [folder('nas', root)]);

    const job = await importCard(worker, 'fake-full');

    expect(job.status).toBe('failed');
    expect(job.message).toMatch(/^Not enough free space: need [\d.]+ [KMGTP]?B, 1 B free$/);
    expect(resultsOf(worker, job.id)).toEqual([]);
    expect(await partFiles(root)).toEqual([]);
    expect(await tree(root)).toEqual([]);
    // Nothing landed, so every file stays retryable: once there is room, a retry imports them all.
    expect(filesOf(worker, job.id).filter((f) => f.status !== 'ignored').map((f) => [f.status, f.reason])).toEqual(
      BASIC_MEDIA.map(() => ['failed', null]),
    );
    expect(dedupeOf(worker, 'fake-full')).toEqual([]);
    vi.restoreAllMocks();
    const res = await worker.post(`/jobs/${job.id}/retry`);
    expect(res.status).toBe(202);
    await worker.queue.drain();
    const retry = jobRow(worker, ((await res.json()) as { job_id: number }).job_id);
    expect(retry).toMatchObject({ status: 'success', files_done: 5 });
    expect(await tree(root)).toEqual(BASIC_MEDIA.map((name) => `2026/2026-10-23/${name}`));
  });

  it('checks a later instance again at its turn, when an earlier one may have filled a disk they share', async () => {
    const nas = path.join(worker.configDir, 'nas-shared-disk');
    const usb = path.join(worker.configDir, 'usb-shared-disk');
    const statfs = fs.promises.statfs;
    // One disk for both roots, with room for the job until the first instance has copied it.
    vi.spyOn(fs.promises, 'statfs').mockImplementation((async (p: fs.PathLike) => {
      const real = await statfs(p);
      return String(p) === usb && existsSync(path.join(nas, '2026')) ? Object.assign(real, { bsize: 1, bavail: 1 }) : real;
    }) as typeof fs.promises.statfs);
    configure(worker, [folder('nas', nas, 0), folder('usb', usb, 1)]);

    const job = await importCard(worker, 'fake-shared');

    expect(job).toMatchObject({ status: 'partial', files_partial: 5 });
    const results = resultsOf(worker, job.id);
    expect(results.filter((r) => r.exporter_id === 'nas').map((r) => r.status)).toEqual(Array(5).fill('done'));
    const usbErrors = results.filter((r) => r.exporter_id === 'usb').map((r) => r.error);
    expect(usbErrors).toHaveLength(5);
    expect(usbErrors.every((e) => e?.startsWith('Not enough free space: need '))).toBe(true);
    expect(await tree(usb)).toEqual([]);
  });

  it('names each instance in the message when none of several can run', async () => {
    const notADir = path.join(worker.configDir, 'not-a-dir');
    await writeFile(notADir, 'a file where a root should be');
    configure(worker, [folder('nas', notADir), { ...folder('usb', notADir, 1), type: 'gone-drop-in' }]);

    const job = await importCard(worker, 'fake-unusable');

    expect(job).toMatchObject({
      status: 'failed',
      message: `"NAS" (nas): Root is not a directory: ${notADir}; "USB" (usb): Unknown exporter type "gone-drop-in"`,
    });
    expect(resultsOf(worker, job.id)).toEqual([]);
  });

  it('fails the job with "Device removed" when the card is pulled mid-copy; finished files stay imported', async () => {
    const root = path.join(worker.configDir, 'nas-big');
    const card = path.join(worker.fakeDir, 'big');
    const second = 'DCIM/100BIG/BIG_0002.JPG';
    let secondBytes = 0;
    let inFlight: string[] = [];
    let pulling: Promise<void> | undefined;
    /** Why removing the card's files failed, if it did; caught where the removal starts. */
    let pullError: unknown;
    // The real folder exporter. The card's files go half-way through its second file, whose `.part`
    // is on disk by then; the card itself (what the device poll sees) goes at the next file
    // boundary, where the next file waits until the poll has seen it go. So no interval poll can
    // meet the pull mid-copy, and nothing is removed inside the copy's own progress callback.
    const pullingFolder: ExporterType<typeof FolderConfigSchema> = {
      ...folderExporter,
      typeId: 'pulling-folder',
      create: (id, config) => {
        const inner = folderExporter.create(id, config);
        return {
          ...inner,
          export: async function* (files, ctx) {
            const tapped: ExportContext = {
              ...ctx,
              progress: (bytes, current) => {
                ctx.progress(bytes, current);
                if (pulling !== undefined || current !== second) return;
                secondBytes += bytes;
                if (secondBytes < 1024 * 1024) return;
                inFlight = partFilesSync(root);
                pulling = rm(path.join(card, 'DCIM'), { recursive: true, force: true, maxRetries: 5 }).catch((e: unknown) => {
                  pullError = e;
                });
              },
            };
            const unplug = async (filesGone: Promise<void>): Promise<void> => {
              await filesGone;
              await rm(card, { recursive: true, force: true, maxRetries: 5 });
              await worker.devices.pollNow();
            };
            let unplugged: Promise<void> | undefined;
            for await (const r of inner.export(files, tapped)) {
              yield r;
              if (pulling !== undefined) await (unplugged ??= unplug(pulling));
            }
          },
        };
      },
    };
    worker.plugins.register(pullingFolder);
    configure(worker, [folder('nas', root, 0, 'pulling-folder')]);

    const job = await importCard(worker, 'fake-big');

    expect(pullError).toBeUndefined();
    // A copy was in flight when the files went: the no-`.part` check below is not vacuous.
    expect(inFlight).toEqual([expect.stringMatching(/\/\.BIG_0002\.JPG\.[0-9a-f]{12}\.part$/)]);
    expect(worker.devices.get('fake-big')).toBeUndefined();
    expect(job).toMatchObject({ status: 'failed', message: 'Device removed', files_done: 2 });
    const statuses = statusOf(worker, job.id);
    expect(statuses['BIG_0001.JPG']).toBe('imported');
    expect(statuses['BIG_0002.JPG']).toBe('imported');
    expect(Object.values(statuses).filter((s) => s === 'cancelled')).toHaveLength(18);
    expect(dedupeOf(worker, 'fake-big').map((r) => r.relpath).sort()).toEqual(['DCIM/100BIG/BIG_0001.JPG', second]);
    expect(await partFiles(root)).toEqual([]);
    expect((await tree(root)).map((f) => path.posix.basename(f))).toEqual(['BIG_0001.JPG', 'BIG_0002.JPG']);
  });

  it('notes a suspicious date in the job message', async () => {
    configure(worker, [folder('nas', path.join(worker.configDir, 'nas-noexif'))]);
    const job = await importCard(worker, 'fake-noexif');
    expect(job.status).toBe('success');
    expect(job.message).toContain('1 file has a suspicious date');
  });

  it('skips every file at the second of two exporters with the same root; the job succeeds', async () => {
    const root = path.join(worker.configDir, 'nas-twin');
    configure(worker, [folder('nas', root, 0), folder('usb', root, 1)]);

    const job = await importCard(worker, 'fake-twin');

    expect(job).toMatchObject({ status: 'success', files_done: 5, files_failed: 0 });
    const results = resultsOf(worker, job.id);
    const first = results.filter((r) => r.exporter_id === 'nas');
    const second = results.filter((r) => r.exporter_id === 'usb');
    expect(first.map((r) => r.status)).toEqual(Array(5).fill('done'));
    expect(second.map((r) => [r.status, r.error])).toEqual(Array(5).fill(['skipped', null]));
    // At the very copies the first instance made: nothing was copied twice.
    expect(second.map((r) => r.location)).toEqual(first.map((r) => r.location));
    expect(await tree(root)).toEqual(BASIC_MEDIA.map((name) => `2026/2026-10-23/${name}`));
  });

  it('answers 409 Nothing to retry for a job partial only from transform failures, and queues nothing (R141)', async () => {
    const failing: TransformerType = {
      pluginKind: 'transformer',
      typeId: 'always-fails',
      displayName: 'Always fails',
      config: z.object({}),
      create: () => ({
        transform: async function* (files) {
          yield* [];
          throw new Error(`cannot transform ${files[0]?.relpath}`);
        },
      }),
    };
    worker.plugins.register(failing);
    configure(worker, [folder('nas', path.join(worker.configDir, 'nas-retry'))], [{ id: 'fail', type: 'always-fails', name: 'Fail' }]);
    const job = await importCard(worker, 'fake-retry');
    expect(job).toMatchObject({ status: 'partial', message: '5 transform failures', files_done: 5, files_failed: 0 });
    const jobsBefore = worker.db.select().from(jobs).all().length;

    const res = await worker.post(`/jobs/${job.id}/retry`);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Nothing to retry' });
    expect(worker.db.select().from(jobs).all()).toHaveLength(jobsBefore);
  });
});

describe('two connected cards with the same volume id', () => {
  let worker: TestWorker | undefined;
  let card: string;

  afterEach(async () => {
    await worker?.stop();
    worker = undefined;
    await rm(card, { recursive: true, force: true });
  });

  it('shows the warning on both cards in /state', async () => {
    card = await mkdtemp(path.join(tmpdir(), 'aim-twins-'));
    await mkdir(path.join(card, 'DCIM', '100X'), { recursive: true });
    await writeFile(path.join(card, 'DCIM', '100X', 'A.JPG'), 'x');
    const twins: DeviceInfo[] = ['/dev/sda1', '/dev/sdb1'].map((devPath) => ({
      id: 'X',
      sourceKind: 'block', sourceInstance: 'block',
      devPath,
      label: 'TWIN',
    }));
    const source: Source = {
      kind: 'block',
      poll: async () => twins,
      open: async (dev) => new DirSession(dev.id, card, async () => {}),
    };

    worker = await startWorker({ sources: [source].map((s) => declared(s)) });

    const state = await worker.waitFor((s) => s.devices.length === 2 && s.devices.every((d) => d.warning !== undefined));
    expect(state.devices.map((d) => ({ id: d.id, warning: d.warning }))).toEqual([
      { id: 'X', warning: DUPLICATE_ID_WARNING },
      { id: 'X', warning: DUPLICATE_ID_WARNING },
    ]);
    // The second card is held: it waits with the warning as its message.
    expect(state.devices[1]).toMatchObject({ state: 'waiting', message: DUPLICATE_ID_WARNING });
  });
});

describe('start-up after a crash', () => {
  let worker: TestWorker | undefined;

  afterEach(async () => {
    await worker?.stop();
    worker = undefined;
  });

  /** The basic card's file as the scan sees it: relpath, size and mtime (the dedupe key). */
  async function keyOf(name: string): Promise<{ relpath: string; size: number; mtime: number }> {
    const st = await stat(path.join(fixtureCard('basic'), ...BASIC_DCIM.split('/'), name));
    return { relpath: `${BASIC_DCIM}/${name}`, size: st.size, mtime: Math.round(st.mtimeMs) };
  }

  /** Seeds `<configDir>/aim.db` as a crash would leave it, before the worker opens it. */
  async function seed(configDir: string, fill: (db: ReturnType<typeof openDb>) => Promise<void> | void): Promise<void> {
    const db = openDb(path.join(configDir, 'aim.db'));
    try {
      migrateDb(db);
      await fill(db);
    } finally {
      db.sqlite.close();
    }
  }

  const settingsDoc = (exporters: Array<Record<string, unknown>>) =>
    JSON.stringify({ version: 1, general: { auto_import: true, thumbnails: false }, exporters });

  it('fails a job left running as interrupted; the same card then imports only what is missing', async () => {
    let crashed = 0;
    worker = await startWorker({
      prepare: async (fakeDir) => {
        const configDir = path.dirname(fakeDir);
        const done = await Promise.all(['DSC00001.JPG', 'DSC00002.JPG'].map(keyOf));
        await seed(configDir, (db) => {
          const nas = { id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: { root: path.join(configDir, 'nas') } };
          db.insert(settings).values({ key: 'app', value: settingsDoc([nas]) }).run();
          db.insert(volumes).values({ id: 'fake-basic', label: 'basic' }).run();
          crashed = db
            .insert(jobs)
            .values({ volume_id: 'fake-basic', trigger: 'auto', status: 'running', phase: 'copying', started_at: new Date().toISOString() })
            .returning({ id: jobs.id })
            .get().id;
          for (const key of done) {
            db.insert(jobFiles).values({ job_id: crashed, status: 'imported', ...key }).run();
            db.insert(importedFiles).values({ volume_id: 'fake-basic', job_id: crashed, ...key }).run();
          }
        });
      },
    });

    expect(jobRow(worker, crashed)).toMatchObject({ status: 'failed', message: 'interrupted' });

    await copyCard(fixtureCard('basic'), path.join(worker.fakeDir, 'basic'), { staged: true });
    await worker.devices.pollNow();
    const id = worker.devices.get('fake-basic')?.jobId;
    expect(id).toEqual(expect.any(Number));
    await worker.waitFor((s) => !s.jobs.some((j) => j.id === id) && !s.queue.includes(id!), 15_000);

    const job = jobRow(worker, id!)!;
    expect(job).toMatchObject({ status: 'success', files_done: 3, files_skipped: 2 });
    const rows = filesOf(worker, job.id).filter((f) => f.status !== 'ignored');
    expect(rows.filter((f) => f.status === 'skipped').map((f) => [path.posix.basename(f.relpath!), f.reason, f.previous_job_id])).toEqual([
      ['DSC00001.JPG', 'already_imported', crashed],
      ['DSC00002.JPG', 'already_imported', crashed],
    ]);
    expect(await tree(path.join(worker.configDir, 'nas'))).toEqual(
      ['DSC00003.ARW', 'DSC00003.JPG', 'MOV00004.MP4'].map((name) => `2026/2026-10-23/${name}`),
    );
  });

  /** A stale `.part` as the folder exporter names its copies in flight: `.<name>.<12 hex>.part`. */
  const STALE = '.DSC00003.JPG.0123456789ab.part';

  /**
   * Seeds settings with an enabled folder instance (root and videos_root) and a disabled one, each
   * root holding a stale `.part` beside files that are not the exporter's, and optionally a job
   * left running. Returns the roots.
   */
  async function seedRoots(configDir: string, running: boolean) {
    const roots = { nas: path.join(configDir, 'nas'), videos: path.join(configDir, 'videos'), old: path.join(configDir, 'old') };
    const dated = path.join(roots.nas, '2026', '2026-10-23');
    await mkdir(dated, { recursive: true });
    await Promise.all([
      writeFile(path.join(dated, STALE), 'half a copy'),
      writeFile(path.join(dated, 'DSC00001.JPG'), 'a copy'),
      writeFile(path.join(roots.nas, 'notes.part'), 'not ours'),
      writeFile(path.join(roots.nas, '.DSC00002.JPG.part'), 'not ours either'),
      mkdir(roots.videos).then(() => writeFile(path.join(roots.videos, '.MOV00004.MP4.abcdef012345.part'), 'half a clip')),
      mkdir(roots.old).then(() => writeFile(path.join(roots.old, STALE), 'a disabled root')),
    ]);
    await seed(configDir, (db) => {
      const exporters = [
        { id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: { root: roots.nas, videos_root: roots.videos } },
        { id: 'old', type: 'folder', name: 'Old', order: 1, enabled: false, config: { root: roots.old } },
      ];
      db.insert(settings).values({ key: 'app', value: settingsDoc(exporters) }).run();
      if (!running) return;
      db.insert(volumes).values({ id: 'fake-basic', label: 'basic' }).run();
      db.insert(jobs).values({ volume_id: 'fake-basic', trigger: 'auto', status: 'running' }).run();
    });
    return roots;
  }

  it('removes the stale .part files from the enabled folder roots after a crash (R131)', async () => {
    const lines: string[] = [];
    let roots: Awaited<ReturnType<typeof seedRoots>> | undefined;
    worker = await startWorker({
      log: (line) => lines.push(line),
      prepare: async (fakeDir) => {
        roots = await seedRoots(path.dirname(fakeDir), true);
      },
    });

    expect(await tree(roots!.nas)).toEqual(['.DSC00002.JPG.part', '2026/2026-10-23/DSC00001.JPG', 'notes.part']);
    expect(await tree(roots!.videos)).toEqual([]);
    expect(await tree(roots!.old)).toEqual([STALE]);
    const stale = [path.join(roots!.nas, '2026', '2026-10-23', STALE), path.join(roots!.videos, '.MOV00004.MP4.abcdef012345.part')];
    expect(lines.filter((l) => l.startsWith('Removed a stale partial copy')).sort()).toEqual(
      stale.map((file) => `Removed a stale partial copy: ${file}`).sort(),
    );
  });

  it('leaves .part files alone when no job was interrupted', async () => {
    let roots: Awaited<ReturnType<typeof seedRoots>> | undefined;
    worker = await startWorker({
      prepare: async (fakeDir) => {
        roots = await seedRoots(path.dirname(fakeDir), false);
      },
    });
    expect(await partFiles(roots!.nas)).toEqual(['.DSC00002.JPG.part', `2026/2026-10-23/${STALE}`, 'notes.part']);
  });
});
