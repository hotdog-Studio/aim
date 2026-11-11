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
import { eq } from 'drizzle-orm';
import { exportResults, jobFiles, jobLog, jobs, notifications, sidecarCopies, volumes } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { DeviceView } from '@aim/core/events';
import { copyCard, fixtureCard } from '../../../test/helpers/cards.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { registerTestHooks } from './test-hooks.ts';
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

  it('retries a rename denied twice, waiting 100 then 200 ms, and plugs the card', async () => {
    const waits: number[] = [];
    const fail = (): void => {
      throw denied();
    };
    const { res, attempts } = await plug([fail, fail, () => undefined], waits);
    expect(res.statusCode).toBe(204);
    expect(waits).toEqual([100, 200]);
    expect(attempts()).toBe(3);
    expect(await readFile(path.join(fake, 'basic', 'a.txt'), 'utf8')).toBe('photo');
    expect(polls).toBe(1);
  });

  it('gives up after five retries with the denial, leaving the staging copy and no card', async () => {
    const waits: number[] = [];
    const { res, attempts } = await plug([
      () => {
        throw denied();
      },
    ], waits);
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ message: expect.stringContaining('EACCES') });
    expect(waits).toEqual([100, 200, 400, 800, 1600]);
    expect(attempts()).toBe(6);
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
  const AT = '2026-03-01T12:00:00.000Z';
  const MIN = 60_000;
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
    ['a stray field', { at: AT, jobz: [] }, ''],
  ])('answers 400 for %s and writes nothing', async (_name, body, field) => {
    const res = await seed(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ errors: [{ path: field }] });
    expect(jobRows()).toEqual([]);
    expect(worker.db.select().from(volumes).all()).toEqual([]);
  });
});
