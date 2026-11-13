// POST /test/reset with a drop folder (R305, R311). The hook never empties the drop folder (production
// mounts it read-only by default; the e2e stack has mounted it read-write since Task 137, and the e2e
// runner empties it before the hook, R291), so a reset leaves it as it is: it deletes every row first,
// then forgets the drop cards with the revisions they acted on and walks the folder before its poll,
// so whatever the folder holds then comes back as a new card with a row, and nothing "Imported"
// survives without one. The other hooks are tested beside the commands (commands.test.ts).
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { eq, getTableName } from 'drizzle-orm';
import { exportResults, importedFileExporters, importedFiles, jobFiles, jobLog, jobs, notifications, sidecarCopies, volumes } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { DeviceView } from '@aim/core/events';
import { copyCard, fixtureCard } from '../../../test/helpers/cards.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { Landing, NO_KEEPERS } from './importer/landing.ts';
import { pruneJobLog } from './lifecycle.ts';
import { pruneNotifications } from './notifiers/retention.ts';
import { RESET_TABLES, registerTestHooks } from './test-hooks.ts';
import type { TestHookDeps } from './test-hooks.ts';

describe('POST /test/reset with a drop folder (R305, R311)', () => {
  const SETTLE_MS = 5000;
  /** How far the drop walker's clock runs ahead of the real one, so a folder settles at once. */
  let skew = 0;
  let worker: TestWorker;
  let phone: string;

  beforeEach(async () => {
    skew = 0;
    // The drop source alone (and the upload source every worker has).
    worker = await startWorker({ dropDir: true, sources: [], dropNow: () => Date.now() + skew, env: { AIM_TEST_HOOKS: '1' } });
    phone = path.join(worker.dropDir!, 'phone');
  }, 60_000);

  afterEach(async () => {
    await worker?.stop();
  });

  /** A walk that began after this call (one in flight may predate the last change), then a poll. */
  async function walk(): Promise<void> {
    await worker.drop!.walkNow();
    await worker.drop!.walkNow();
    await worker.devices.pollNow();
  }

  /**
   * `nodcim` dropped as `phone` with a folder exporter into `<config>/<root>` (a reset keeps what an
   * exporter wrote, so each import gets its own), settled by the walker's clock: its job.
   */
  async function dropAndImport(root: string): Promise<JobRow> {
    worker.writeSettings({
      version: 1,
      general: { auto_import: true, drop_settle_s: SETTLE_MS / 1000 },
      exporters: [{ id: 'nas', type: 'folder', name: 'nas', order: 0, enabled: true, config: { root: path.join(worker.configDir, root) } }],
    });
    await copyCard(fixtureCard('nodcim'), phone, { staged: true });
    await walk();
    skew += SETTLE_MS;
    await walk();
    return worker.finishedJob('drop-phone');
  }

  const deviceOf = async (id: string): Promise<DeviceView | undefined> => (await worker.state()).devices.find((d) => d.id === id);
  const rowOf = (id: string) => worker.db.select().from(volumes).where(eq(volumes.id, id)).get();

  it('leaves no drop card once the folder is emptied, and imports the same folder dropped again', { timeout: 20_000 }, async () => {
    expect(await dropAndImport('before')).toMatchObject({ status: 'success', files_done: 1 });

    // As cy.resetAim() does: the folder emptied, then the hook, well inside the walker's 2 s tick.
    await rm(phone, { recursive: true, force: true, maxRetries: 5 });
    expect((await worker.post('/test/reset')).status).toBe(204);
    expect((await worker.state()).devices).toEqual([]);

    // The same files with the same mtimes, so the same fingerprint: a new card all the same.
    expect(await dropAndImport('after')).toMatchObject({ status: 'success', volume_id: 'drop-phone', files_done: 1, files_skipped: 0 });
  });

  it('brings a folder still there back as a new card with a row: settling at the default settle, never "Imported" without a row', { timeout: 20_000 }, async () => {
    expect(await dropAndImport('before')).toMatchObject({ status: 'success', files_done: 1 });
    expect(await deviceOf('drop-phone')).toMatchObject({ state: 'done' });

    expect((await worker.post('/test/reset')).status).toBe(204);
    expect(await deviceOf('drop-phone')).toMatchObject({ state: 'detected', message: 'Settling…' });
    expect(rowOf('drop-phone')).toMatchObject({ id: 'drop-phone', source_state: null });
  });

  // SH-07: how a stack holds a card at "Settling…": a drop_settle_s of an hour (the settings' maximum), no hook needed.
  it('holds a dropped folder at "Settling…" for as long as drop_settle_s says', { timeout: 20_000 }, async () => {
    worker.writeSettings({ version: 1, general: { auto_import: true, drop_settle_s: 3600 } });
    await copyCard(fixtureCard('nodcim'), phone, { staged: true });
    await walk();
    skew += 10 * 60_000;
    await walk();
    expect(await deviceOf('drop-phone')).toMatchObject({ state: 'detected', message: 'Settling…' });
    expect(rowOf('drop-phone')).toMatchObject({ id: 'drop-phone' });
  });
});

// The plug hook's final rename can be denied for a moment on a Windows Docker bind mount (EACCES);
// it retries with a growing wait before it gives up. The rename and the waits are seams.
describe('POST /test/plug, the rename', () => {
  let root: string;
  let fake: string;
  let polls: number;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'aim-plug-'));
    fake = path.join(root, 'fake');
    await mkdir(fake);
    await mkdir(path.join(root, 'cards', 'basic'), { recursive: true });
    await writeFile(path.join(root, 'cards', 'basic', 'a.txt'), 'photo');
    polls = 0;
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const denied = (): NodeJS.ErrnoException => Object.assign(new Error('EACCES: permission denied, rename'), { code: 'EACCES' });

  /** A bare app with only the hooks; `renames` decides each attempt, `waits` records each backoff. */
  async function plug(renames: Array<() => void>, waits: number[]) {
    const app = Fastify();
    let attempt = 0;
    const deps = {
      env: { AIM_TEST_HOOKS: '1', AIM_TEST_CARDS: path.join(root, 'cards'), AIM_FAKE_DEVICES: fake },
      devices: { pollNow: async () => void (polls += 1) },
      rename: async (from: string, to: string) => {
        attempt += 1;
        renames[Math.min(attempt, renames.length) - 1]?.();
        await rename(from, to);
      },
      sleep: async (ms: number) => void waits.push(ms),
    } as unknown as TestHookDeps;
    registerTestHooks(app, deps);
    try {
      return { res: await app.inject({ method: 'POST', url: '/test/plug', payload: { name: 'basic' } }), attempts: () => attempt };
    } finally {
      await app.close();
    }
  }

  it('retries a rename denied twice, waiting 20 then 40 ms, and plugs the card', async () => {
    const waits: number[] = [];
    const fail = (): void => {
      throw denied();
    };
    const { res, attempts } = await plug([fail, fail, () => undefined], waits);
    expect(res.statusCode).toBe(204);
    expect(waits).toEqual([20, 40]);
    expect(attempts()).toBe(3);
    expect(await readFile(path.join(fake, 'basic', 'a.txt'), 'utf8')).toBe('photo');
    expect(polls).toBe(1);
  });

  it('gives up after six retries with the denial, leaving the staging copy and no card', async () => {
    const waits: number[] = [];
    const { res, attempts } = await plug([
      () => {
        throw denied();
      },
    ], waits);
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ message: expect.stringContaining('EACCES') });
    expect(waits).toEqual([20, 40, 80, 160, 320, 400]);
    expect(attempts()).toBe(7);
    await expect(stat(path.join(fake, 'basic'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(polls).toBe(0);
  });

  it('does not retry an error that is not a denial', async () => {
    const waits: number[] = [];
    const { res, attempts } = await plug([
      () => {
        throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });
      },
    ], waits);
    expect(res.statusCode).toBe(500);
    expect(waits).toEqual([]);
    expect(attempts()).toBe(1);
  });
});

// The hooks exist only with AIM_TEST_HOOKS=1 (Task 178, D35): without it every one answers 404 as a route that does not exist, and
// leaves the database as it was. The production image never sets the variable.
describe('the hooks without AIM_TEST_HOOKS=1', () => {
  const BODIES = [
    { url: '/test/plug', payload: { name: 'basic' } },
    { url: '/test/unplug', payload: { name: 'basic' } },
    { url: '/test/reset', payload: undefined },
    { url: '/test/interrupt', payload: { signal: 'SIGINT' } },
    { url: '/test/seed', payload: { at: '2026-03-01T12:00:00.000Z', jobs: [{ volume: 'v1' }] } },
  ];

  it.each([undefined, '0', 'true', ''])('answer 404 for every route when the variable is %j', async (value) => {
    const worker = await startWorker({ sources: [], env: { AIM_TEST_HOOKS: value } });
    try {
      for (const { url, payload } of BODIES) {
        const res = await worker.post(url, payload);
        expect(res.status, url).toBe(404);
      }
      expect(worker.db.select().from(volumes).all()).toEqual([]);
      expect(worker.db.select().from(jobs).all()).toEqual([]);
      expect(worker.db.select().from(notifications).all()).toEqual([]);
    } finally {
      await worker.stop();
    }
  }, 20_000);

  it('register no route on a bare app, whatever the other deps hold', async () => {
    const app = Fastify();
    registerTestHooks(app, { env: { AIM_TEST_HOOKS: '2' } } as unknown as TestHookDeps);
    for (const { url, payload } of BODIES) {
      const res = await app.inject({ method: 'POST', url, payload });
      expect(res.statusCode, url).toBe(404);
    }
    await app.close();
  });
});

// Windows cannot send a console interrupt to another process (a signal sent to it ends it outright), so the stop tests of Task 189
// reach the worker's own SIGINT/SIGBREAK handler through this hook: it emits the signal on the process, as the console would.
describe('POST /test/interrupt (Task 189)', () => {
  async function app(emit: TestHookDeps['emit']) {
    const fastify = Fastify();
    registerTestHooks(fastify, { env: { AIM_TEST_HOOKS: '1' }, emit } as unknown as TestHookDeps);
    return fastify;
  }

  it('emits the named signal on the process and answers 204', async () => {
    const emitted: string[] = [];
    const fastify = await app((signal) => emitted.push(signal));
    for (const signal of ['SIGINT', 'SIGBREAK']) {
      const res = await fastify.inject({ method: 'POST', url: '/test/interrupt', payload: { signal } });
      expect(res.statusCode, signal).toBe(204);
    }
    expect(emitted).toEqual(['SIGINT', 'SIGBREAK']);
    await fastify.close();
  });

  it('takes SIGINT when no signal is named, and refuses any other body with a 400', async () => {
    const emitted: string[] = [];
    const fastify = await app((signal) => emitted.push(signal));
    expect((await fastify.inject({ method: 'POST', url: '/test/interrupt' })).statusCode).toBe(204);
    for (const payload of [{ signal: 'SIGKILL' }, { signal: 'SIGTERM' }, { signal: 5 }, { other: 1 }]) {
      const res = await fastify.inject({ method: 'POST', url: '/test/interrupt', payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(emitted).toEqual(['SIGINT']);
    await fastify.close();
  });
});

// SH-05: the stored sources (a drop folder, an rclone remote, a network camera) poll only while AIM_FAKE_DEVICES is unset, so the demo
// and the showcase run with it unset, and the reset hook must work there. Plug and unplug act on the fake folder and still need it.
describe('POST /test/reset without AIM_FAKE_DEVICES (SH-05)', () => {
  let worker: TestWorker;

  beforeEach(async () => {
    worker = await startWorker({ sources: [], env: { AIM_TEST_HOOKS: '1', AIM_FAKE_DEVICES: undefined } });
  }, 20_000);
  afterEach(async () => {
    await worker?.stop();
  });

  it('answers 204, empties the database and the work and thumbs folders, and leaves the unused fake folder alone', async () => {
    worker.db.insert(volumes).values({ id: 'kept-by-nobody', label: 'old' }).run();
    worker.db.insert(sidecarCopies).values({ volume_id: 'v', relpath: 'a.xmp', size: 1, mtime: 2, exporter_id: 'x' }).run();
    await mkdir(path.join(worker.configDir, 'work', '7'), { recursive: true });
    await mkdir(path.join(worker.configDir, 'thumbs'), { recursive: true });
    await writeFile(path.join(worker.configDir, 'thumbs', 't.webp'), 'x');
    await writeFile(path.join(worker.fakeDir, 'stay.txt'), 'x');

    expect((await worker.post('/test/reset')).status).toBe(204);

    expect(worker.db.select().from(volumes).all()).toEqual([]);
    expect(worker.db.select().from(sidecarCopies).all()).toEqual([]);
    expect(await readdir(path.join(worker.configDir, 'thumbs'))).toEqual([]);
    expect(await readdir(path.join(worker.configDir, 'work'))).toEqual([]);
    expect(await readdir(worker.fakeDir)).toEqual(['stay.txt']);
  }, 20_000);

  it('still answers 409 for plug and unplug, which need the fake folder', async () => {
    const plugged = await worker.post('/test/plug', { name: 'basic' });
    expect(plugged.status).toBe(409);
    expect(await plugged.json()).toEqual({ error: 'AIM_TEST_CARDS is not set' });
    const unplugged = await worker.post('/test/unplug', { name: 'basic' });
    expect(unplugged.status).toBe(409);
    expect(await unplugged.json()).toEqual({ error: 'AIM_FAKE_DEVICES is not set' });
  });
});

// Task 178, D35, SH-07: history no test could produce without hundreds of real jobs, written at fixed timestamps taken from the body
// (never from a clock, R501), so two seeds of one body give the same rows and a screenshot reads the same every run.
describe('POST /test/seed (SH-07)', () => {
  const MIN = 60_000;
  const DAY = 24 * 60 * MIN;
  // A whole minute two days before this run: the seed refuses a row the worker would prune (90 days), so the instant is counted from today.
  const AT = new Date(Math.floor((Date.now() - 2 * DAY) / MIN) * MIN).toISOString();
  let worker: TestWorker;

  beforeEach(async () => {
    worker = await startWorker({ sources: [], env: { AIM_TEST_HOOKS: '1', AIM_FAKE_DEVICES: undefined } });
  }, 20_000);
  afterEach(async () => {
    await worker?.stop();
  });

  const seed = (body: unknown) => worker.post('/test/seed', body);
  const jobRows = () => worker.db.select().from(jobs).orderBy(jobs.id).all();
  const iso = (ms: number): string => new Date(Date.parse(AT) + ms).toISOString();

  it('writes finished jobs oldest first at fixed times counted back from "at", with the volume, files, results and log they need', async () => {
    const res = await seed({ at: AT, jobs: [{ volume: 'cardA', count: 3, files: 2 }] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ jobs: { count: 3, first_id: 1, last_id: 3 }, notifications: { count: 0 } });

    const rows = jobRows();
    expect(rows.map((j) => [j.id, j.started_at, j.finished_at])).toEqual([
      [1, iso(-30 * MIN), iso(-28 * MIN)],
      [2, iso(-20 * MIN), iso(-18 * MIN)],
      [3, iso(-10 * MIN), iso(-8 * MIN)],
    ]);
    expect(rows[0]).toMatchObject({
      volume_id: 'cardA',
      status: 'success',
      phase: 'finishing',
      trigger: 'auto',
      files_total: 2,
      files_done: 2,
      files_failed: 0,
      photos: 2,
      bytes_total: 8_000_001,
      bytes_done: 8_000_001,
      date_min: iso(-30 * MIN),
      exporters: '["seed-folder"]',
    });
    expect(JSON.parse(rows[0]!.settings_snapshot!)).toMatchObject({ exporters: [{ id: 'seed-folder', name: 'Seed folder', type: 'folder' }] });
    expect(worker.db.select().from(volumes).all()).toMatchObject([{ id: 'cardA', label: 'cardA', first_seen: iso(-30 * MIN), last_seen: AT }]);

    const files = worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, 1)).orderBy(jobFiles.id).all();
    expect(files.map((f) => [f.relpath, f.status, f.size])).toEqual([
      ['DCIM/100SEED/SEED0001_0001.JPG', 'imported', 4_000_000],
      ['DCIM/100SEED/SEED0001_0002.JPG', 'imported', 4_000_001],
    ]);
    const results = worker.db.select().from(exportResults).where(eq(exportResults.job_id, 1)).all();
    expect(results.map((r) => [r.exporter_id, r.status, r.verified])).toEqual([
      ['seed-folder', 'done', 1],
      ['seed-folder', 'done', 1],
    ]);
    expect(worker.db.select().from(jobLog).where(eq(jobLog.job_id, 1)).all().map((l) => l.ts)).toEqual([iso(-30 * MIN), iso(-28 * MIN)]);
  });

  // Task 178 ruling: a seed writes no landing proof. The dedupe index, the per-instance index and the sidecar copies stay empty, every result names
  // the exporter "seed-folder" under /seed/, and no file row carries a checksum (the content-twin lookups read it).
  it('writes no dedupe, per-instance or sidecar record, no checksum, and only results of "seed-folder" under /seed/', async () => {
    await seed({ at: AT, jobs: [{ volume: 'cardA', count: 3, files: 4, status: 'partial' }, { volume: 'cardA', status: 'success', files: 2 }] });
    expect(worker.db.select().from(importedFiles).all()).toEqual([]);
    expect(worker.db.select().from(importedFileExporters).all()).toEqual([]);
    expect(worker.db.select().from(sidecarCopies).all()).toEqual([]);
    const files = worker.db.select().from(jobFiles).all();
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((f) => f.checksum !== null)).toEqual([]);
    const results = worker.db.select().from(exportResults).all();
    expect(results.length).toBeGreaterThan(0);
    expect(new Set(results.map((r) => r.exporter_id))).toEqual(new Set(['seed-folder']));
    expect(results.filter((r) => r.status === 'done').map((r) => r.location!.startsWith('/seed/'))).not.toContain(false);
    expect(results.filter((r) => r.destination !== null)).toEqual([]);
  });

  // The one question that matters for a drop folder: could a seeded row ever let the after-import step take a REAL file of the same volume?
  // A seeded file's key (volume, relpath, size, mtime) is read back and asked as a real file of that card would be: with the stack's real
  // instance as the keeper it has no proof; only an instance NAMED "seed-folder" would, which is why no stack names one.
  it('never lets a real drop file go: a real keeper has no proof for a file of the seeded key', async () => {
    await seed({ at: AT, jobs: [{ volume: 'drop-phone', files: 2 }] });
    const [seeded] = worker.db.select().from(jobFiles).orderBy(jobFiles.id).all();
    const file = { relpath: seeded!.relpath!, size: seeded!.size!, mtime: seeded!.mtime! };
    const keepers = (id: string) => ({ ...NO_KEEPERS, kinds: new Map([['photo' as const, [id]]]) });
    expect(new Landing(worker.db, keepers('nas')).original('drop-phone', file, 'photo')).toBe(false);
    // The control: the question can be answered yes, by the one name the seed writes.
    expect(new Landing(worker.db, keepers('seed-folder')).original('drop-phone', file, 'photo')).toBe(true);
  });

  it('gives each status the counters and file rows the app would have written', async () => {
    await seed({
      at: AT,
      jobs: [
        { volume: 'v', status: 'partial', files: 4 },
        { volume: 'v', status: 'failed', files: 2, message: 'Disk full' },
        { volume: 'v', status: 'cancelled', files: 4 },
        { volume: 'v', status: 'interrupted', files: 3 },
      ],
    });
    const [partial, failed, cancelled, interrupted] = jobRows();
    expect(partial).toMatchObject({ status: 'partial', files_total: 4, files_done: 3, files_failed: 1 });
    expect(failed).toMatchObject({ status: 'failed', message: 'Disk full', files_done: 0, files_failed: 2, photos: 2 });
    expect(cancelled).toMatchObject({ status: 'cancelled', files_done: 2, files_failed: 0 });
    // What a restart leaves (lifecycle.ts): failed, "interrupted", the unfinished files cancelled.
    expect(interrupted).toMatchObject({ status: 'failed', message: 'interrupted', files_done: 1, files_total: 3 });
    const statusesOf = (id: number) => worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, id)).orderBy(jobFiles.id).all().map((f) => f.status);
    expect(statusesOf(partial!.id)).toEqual(['imported', 'imported', 'imported', 'failed']);
    expect(statusesOf(failed!.id)).toEqual(['failed', 'failed']);
    expect(statusesOf(cancelled!.id)).toEqual(['imported', 'imported', 'cancelled', 'cancelled']);
    expect(statusesOf(interrupted!.id)).toEqual(['imported', 'cancelled', 'cancelled']);
    const failedResults = worker.db.select().from(exportResults).where(eq(exportResults.job_id, failed!.id)).all();
    expect(failedResults.map((r) => [r.status, r.error])).toEqual([
      ['failed', 'Disk full'],
      ['failed', 'Disk full'],
    ]);
  });

  it('writes the kept volumes as given, and a volume a job names alone gets a plain row', async () => {
    const res = await seed({
      at: AT,
      volumes: [{ id: 'cardA', label: 'EOS_DIGITAL', nickname: 'Studio body', vendor: 'Canon', model: 'EOS 90D', fstype: 'exfat', size: 64_000_000_000 }],
      jobs: [{ volume: 'cardA' }, { volume: 'cardB' }],
    });
    expect(res.status).toBe(200);
    expect(worker.db.select().from(volumes).orderBy(volumes.id).all()).toMatchObject([
      { id: 'cardA', label: 'EOS_DIGITAL', nickname: 'Studio body', vendor: 'Canon', model: 'EOS 90D', fstype: 'exfat', size: 64_000_000_000, last_seen: AT },
      { id: 'cardB', label: 'cardB', nickname: null },
    ]);
  });

  it('writes notifications oldest first with a time and a level for their event, unread unless "read" is set', async () => {
    const res = await seed({
      at: AT,
      notifications: [
        { count: 2, event: 'job.finished', read: true },
        { count: 1, event: 'job.problem' },
        { event: 'system.error', title: 'Disk almost full', body: '2 GB free on /import' },
      ],
    });
    expect(await res.json()).toEqual({ jobs: { count: 0 }, notifications: { count: 4, first_id: 1, last_id: 4 } });
    const rows = worker.db.select().from(notifications).orderBy(notifications.id).all();
    expect(rows.map((n) => [n.id, n.ts, n.event, n.level, n.read_at])).toEqual([
      [1, iso(-40 * MIN), 'job.finished', 'info', iso(-39 * MIN)],
      [2, iso(-30 * MIN), 'job.finished', 'info', iso(-29 * MIN)],
      [3, iso(-20 * MIN), 'job.problem', 'error', null],
      [4, iso(-10 * MIN), 'system.error', 'error', null],
    ]);
    expect(rows[3]).toMatchObject({ title: 'Disk almost full', body: '2 GB free on /import' });
    expect(rows[0]!.title).toBe('Seeded notification 1');
    expect((await worker.state()).unread_notifications).toBe(2);
  });

  it('seeds more than a page of history: 600 jobs and 120 unread notifications, at the step "step_min" sets', async () => {
    const res = await seed({ at: AT, step_min: 5, jobs: [{ volume: 'v', count: 600, files: 1 }], notifications: [{ count: 120 }] });
    expect(res.status).toBe(200);
    expect(jobRows()).toHaveLength(600);
    expect(jobRows()[599]!.started_at).toBe(iso(-5 * MIN));
    expect(jobRows()[0]!.started_at).toBe(iso(-600 * 5 * MIN));
    expect((await worker.state()).unread_notifications).toBe(120);
  }, 20_000);

  it('gives the same rows for the same body after a reset, ids and all', async () => {
    const body = { at: AT, jobs: [{ volume: 'v', count: 2, status: 'partial' }], notifications: [{ count: 2 }] };
    const dump = () => ({
      jobs: jobRows(),
      files: worker.db.select().from(jobFiles).all(),
      notifications: worker.db.select().from(notifications).all(),
      results: worker.db.select().from(exportResults).all(),
      log: worker.db.select().from(jobLog).all(),
      volumes: worker.db.select().from(volumes).all(),
    });
    await seed(body);
    const first = dump();
    expect((await worker.post('/test/reset')).status).toBe(204);
    expect(jobRows()).toEqual([]);
    await seed(body);
    expect(dump()).toEqual(first);
  }, 20_000);

  it('adds to what the database holds, continuing the ids', async () => {
    await seed({ at: AT, jobs: [{ volume: 'v', count: 2 }], notifications: [{ count: 1 }] });
    const res = await seed({ at: AT, jobs: [{ volume: 'v', count: 1 }], notifications: [{ count: 1 }] });
    expect(await res.json()).toEqual({ jobs: { count: 1, first_id: 3, last_id: 3 }, notifications: { count: 1, first_id: 2, last_id: 2 } });
    expect(jobRows()).toHaveLength(3);
  });

  it.each([
    ['no "at"', { jobs: [{ volume: 'v' }] }, 'at'],
    ['an "at" that is not a UTC instant', { at: 'yesterday' }, 'at'],
    ['an unknown status', { at: AT, jobs: [{ volume: 'v', status: 'running' }] }, 'jobs.0.status'],
    ['no volume for a job', { at: AT, jobs: [{ status: 'success' }] }, 'jobs.0.volume'],
    ['more than 2000 jobs', { at: AT, jobs: [{ volume: 'v', count: 1500 }, { volume: 'v', count: 501 }] }, 'jobs'],
    ['an unknown event', { at: AT, notifications: [{ event: 'job.nope' }] }, 'notifications.0.event'],
    ['more notifications than the page keeps', { at: AT, notifications: [{ count: 600 }, { count: 601 }] }, 'notifications'],
    ['more files than one transaction should write', { at: AT, jobs: [{ volume: 'v', count: 500, files: 50 }] }, 'jobs'],
    ['a partial job of one file', { at: AT, jobs: [{ volume: 'v', status: 'partial', files: 1 }] }, 'jobs.0.files'],
    ['an "at" older than the worker keeps rows', { at: new Date(Date.now() - 100 * DAY).toISOString(), jobs: [{ volume: 'v' }] }, 'at'],
    ['rows that start more than 90 days back', { at: AT, step_min: 1440, jobs: [{ volume: 'v', count: 100 }] }, 'at'],
    ['a stray field', { at: AT, jobz: [] }, ''],
  ])('answers 400 for %s and writes nothing', async (_name, body, field) => {
    const res = await seed(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ errors: [{ path: field }] });
    expect(jobRows()).toEqual([]);
    expect(worker.db.select().from(volumes).all()).toEqual([]);
  });

  // What the worker deletes later (the docs block states it): every real event prunes notifications to 90 days and the newest 1000 (R321),
  // and the job-log pruner drops the lines of jobs that finished more than 90 days ago while the jobs and their files stay.
  describe('what the worker prunes after a seed', () => {
    const at = (days: number): Date => new Date(Date.parse(AT) + days * DAY);

    it('keeps every seeded notification within 90 days and loses them all once the worker is 90 days past the newest', async () => {
      await seed({ at: AT, notifications: [{ count: 5 }] });
      expect(pruneNotifications(worker.db, at(1))).toBe(0);
      expect(worker.db.select().from(notifications).all()).toHaveLength(5);
      expect(pruneNotifications(worker.db, at(91))).toBe(5);
    });

    it('keeps the newest 1000 of a full seed, which is the most the hook writes', async () => {
      await seed({ at: AT, notifications: [{ count: 1000 }] });
      expect(pruneNotifications(worker.db, at(1))).toBe(0);
      worker.db.insert(notifications).values({ ts: iso(0), event: 'job.finished', level: 'info', title: 'a real one', body: '' }).run();
      expect(pruneNotifications(worker.db, at(1))).toBe(1);
      expect(worker.db.select().from(notifications).all()).toHaveLength(1000);
      expect(worker.db.select().from(notifications).where(eq(notifications.title, 'Seeded notification 1')).all()).toEqual([]);
    });

    it('drops the job-log lines of seeded jobs after 90 days, and keeps the jobs and their files', async () => {
      await seed({ at: AT, jobs: [{ volume: 'v', count: 2, files: 2 }] });
      expect(pruneJobLog(worker.db, 90, at(1))).toBe(0);
      expect(pruneJobLog(worker.db, 90, at(91))).toBe(4);
      expect(worker.db.select().from(jobLog).all()).toEqual([]);
      expect(jobRows()).toHaveLength(2);
      expect(worker.db.select().from(jobFiles).all()).toHaveLength(4);
    });
  });
});

// A table the schema gains must join the reset list (sidecar_copies once did not): the list is the database's own table list.
describe('the reset hook empties every table', () => {
  it('lists each table of the migrated database, and nothing else', async () => {
    const worker = await startWorker({ sources: [], env: { AIM_TEST_HOOKS: '1' } });
    try {
      const names = (worker.db.sqlite.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '%migrations%'").all() as Array<{ name: string }>).map((r) => r.name);
      expect(RESET_TABLES.map((t) => getTableName(t)).toSorted((a, b) => a.localeCompare(b))).toEqual(names.toSorted((a, b) => a.localeCompare(b)));
    } finally {
      await worker.stop();
    }
  }, 20_000);
});
