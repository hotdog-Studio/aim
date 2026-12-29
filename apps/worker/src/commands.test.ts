import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  exportResults,
  importedFileExporters,
  importedFiles,
  jobFiles,
  jobLog,
  jobs,
  notificationLog,
  notifications,
  settings,
  volumes,
} from '@aim/core/db';
import type { JobRow, VolumeRow } from '@aim/core/db';
import type { DeviceView, StateSnapshot } from '@aim/core/events';
import type { TreeNode } from '@aim/core/layout';
import { formatBytes } from '@aim/core/notifications';
import { currentPlatform } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import { EJECT_IN_USE_MESSAGE } from '@aim/core/plugins';
import type { EjectResult, ExporterType, Source } from '@aim/core/plugins';
import { uploadVolumeId } from '@aim/core/upload';
import type { ManifestFile, UploadCheck, UploadOffsets } from '@aim/core/upload';
import { writeTinyJpeg } from '../../../test/helpers/media.ts';
import { startWorker } from '../test/harness.ts';
import { ACLS_ON_TEMP, denyOwnAccount, restoreAllDenies } from '../test/helpers/win-acl.ts';
import { declared } from '../test/helpers/entries.ts';
import type { TestWorker } from '../test/harness.ts';
import { makeCommands } from './commands.ts';
import { ConflictError, ForbiddenError } from './errors.ts';
import { setCommandExists } from './exporters/rclone.ts';
import { allowedRoots, listDirs } from './fsdirs.ts';
import { hashFile } from './hash.ts';
import { NOTHING_NEW_MESSAGE } from './importer/empty.ts';
import { recordShifted } from './scan-shift.ts';
import { DirSession } from './sources/dir-session.ts';
import { UploadSession, UploadSource } from './sources/upload.ts';

const DCIM = 'DCIM/100MSDCF';
const NAMES = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.JPG', 'DSC00004.JPG', 'DSC00005.JPG'];
/** Whole seconds, so a copy that keeps mtimes compares equal. */
const MTIME = Date.parse('2026-10-23T14:30:00Z');

/** Five dated JPEGs under DCIM, the `five` test card. */
async function writeFiveCard(dir: string): Promise<void> {
  const dcim = path.join(dir, ...DCIM.split('/'));
  await mkdir(dcim, { recursive: true });
  for (const [i, name] of NAMES.entries()) {
    await writeTinyJpeg(
      path.join(dcim, name),
      { DateTimeOriginal: `2026:10:23 14:30:0${i + 1}`, Model: 'ILCE-7M4' },
      new Date(MTIME + i * 1000),
    );
  }
}

/** Test cards under `cards`: `five` and a copy of it per name. */
async function writeCards(cards: string, names: string[]): Promise<void> {
  await writeFiveCard(path.join(cards, 'five'));
  for (const name of names) {
    await cp(path.join(cards, 'five'), path.join(cards, name), { recursive: true, preserveTimestamps: true });
  }
}

/** While false, the `gated` exporter holds its job in `uploading` until the job is cancelled. */
let gateOpen = false;

const gated: ExporterType = {
  pluginKind: 'exporter',
  typeId: 'gated',
  displayName: 'Gated',
  config: z.object({}),
  create: () => ({
    validate: async () => [],
    export: async function* (files, ctx) {
      while (!gateOpen && !ctx.cancelled()) await delay(20);
      for (const file of files) {
        if (ctx.cancelled()) return;
        yield { file, status: 'done' as const, location: `gate:${file.relpath}` };
      }
    },
  }),
};

/** Fails every file, so its jobs leave something to retry. */
const broken: ExporterType = {
  pluginKind: 'exporter',
  typeId: 'broken',
  displayName: 'Broken',
  config: z.object({}),
  create: () => ({
    validate: async () => [],
    export: async function* (files) {
      for (const file of files) yield { file, status: 'failed' as const, error: 'offline' };
    },
  }),
};

/** A connection test that throws. */
const flaky: ExporterType = {
  pluginKind: 'exporter',
  typeId: 'flaky',
  displayName: 'Flaky',
  supportsTest: true,
  config: z.object({}),
  create: () => ({
    validate: async () => [],
    export: async function* () {},
    test: async () => {
      throw new Error('host unreachable');
    },
  }),
};

function configure(worker: TestWorker, doc: Record<string, unknown>): void {
  worker.db.update(settings).set({ value: JSON.stringify({ version: 1, ...doc }) }).where(eq(settings.key, 'app')).run();
  worker.settings.reload();
}

/** A request with the bearer token; a body is sent as JSON. */
function send(worker: TestWorker, method: string, route: string, body?: unknown): Promise<Response> {
  const auth = { Authorization: `Bearer ${worker.token}` };
  if (body === undefined) return fetch(worker.url + route, { method, headers: auth });
  return fetch(worker.url + route, {
    method,
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function json<T>(res: Response | Promise<Response>): Promise<T> {
  return (await (await res).json()) as T;
}

async function stateOf(worker: TestWorker): Promise<StateSnapshot> {
  return json<StateSnapshot>(worker.get('/state'));
}

const deviceIn = (s: StateSnapshot, id: string): DeviceView | undefined => s.devices.find((d) => d.id === id);
const jobOf = (worker: TestWorker, id: number): JobRow | undefined =>
  worker.db.select().from(jobs).where(eq(jobs.id, id)).get();
const jobsOfVolume = (worker: TestWorker, volumeId: string): JobRow[] =>
  worker.db.select().from(jobs).where(eq(jobs.volume_id, volumeId)).all();
const volumeOf = (worker: TestWorker, id: string): VolumeRow | undefined =>
  worker.db.select().from(volumes).where(eq(volumes.id, id)).get();
const dedupeOf = (worker: TestWorker, volumeId: string) =>
  worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, volumeId)).all();
/** Gives each indexed file of the card a checksum and a second index row one hour later, as a recognised file has after a clock change. */
function shiftAll(worker: TestWorker, volumeId: string): void {
  const rows = dedupeOf(worker, volumeId);
  rows.forEach((r, i) => {
    worker.db.update(importedFiles).set({ checksum: String(i).padStart(32, 'c') }).where(and(eq(importedFiles.volume_id, volumeId), eq(importedFiles.relpath, r.relpath))).run();
  });
  recordShifted(worker.db, volumeId, rows.map((r) => ({ relpath: r.relpath, size: r.size, mtime: r.mtime + 3_600_000, shiftedFrom: r.mtime })));
}
const recordsOf = (worker: TestWorker, volumeId: string) =>
  worker.db.select().from(importedFileExporters).where(eq(importedFileExporters.volume_id, volumeId)).all();

/** Plugs a test card through the hook and waits until it is waiting. */
async function plug(worker: TestWorker, name: string): Promise<DeviceView> {
  const res = await worker.post('/test/plug', { name });
  expect(res.status, await res.clone().text()).toBe(204);
  const s = await worker.waitFor((st) => deviceIn(st, `fake-${name}`)?.state === 'waiting');
  return deviceIn(s, `fake-${name}`)!;
}

/** POSTs a manual import and returns the new job's id. */
async function startImport(worker: TestWorker, card: string, exporters: string[]): Promise<number> {
  const res = await worker.post(`/devices/fake-${card}/import`, { exporters });
  expect(res.status, await res.clone().text()).toBe(202);
  const { job_id } = await json<{ job_id: number }>(res);
  expect(job_id).toEqual(expect.any(Number));
  return job_id;
}

/**
 * Waits for the job's terminal row and for the queue to let the job go: the importer writes the
 * row before the queue runs `onFinished` and drops its running entry, and a command issued in
 * between still finds the card busy.
 */
async function jobEnds(worker: TestWorker, id: number, status: string): Promise<JobRow> {
  await worker.waitFor(
    (s) => jobOf(worker, id)?.status === status && !s.jobs.some((j) => j.id === id) && !s.queue.includes(id),
    15_000,
  );
  return jobOf(worker, id)!;
}

/** Waits until the gated job `id` is running in its exporter. */
async function held(worker: TestWorker, id: number): Promise<void> {
  await worker.waitFor((s) => s.jobs.some((j) => j.id === id && j.phase === 'uploading'));
}

// Each case plugs a card in and imports it over HTTP: file copies and child processes, which a loaded box needs longer than vitest's 5 s for.
describe('worker commands', { timeout: 20_000 }, () => {
  const CARDS = ['import', 'busy', 'holder', 'queued', 'pulled', 'failing', 'retry', 'patch', 'rules', 'ignore', 'skipped', 'reignore', 'history', 'floor', 'forget', 'twice', 'subset', 'erase', 'erase2', 'renew', 'preview', 'unmount', 'plugme', 'guid', 'impknown', 'impconn'];
  let scratch: string;
  let cards: string;
  let roots: string;
  let worker: TestWorker;
  const lines: string[] = [];

  beforeAll(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), 'aim-commands-'));
    cards = path.join(scratch, 'cards');
    roots = path.join(scratch, 'roots');
    await writeCards(cards, CARDS);
    await mkdir(roots);
    worker = await startWorker({
      env: { AIM_TEST_HOOKS: '1', AIM_TEST_CARDS: cards, AIM_ALLOWED_ROOTS: roots, AIM_AUTO_IMPORT: '0' },
      log: (line) => lines.push(line),
    });
    worker.plugins.register(gated);
    worker.plugins.register(broken);
    worker.plugins.register(flaky);
    // Each card lands in its own folder, so no import collides with another card's files.
    const nas = { root: path.join(scratch, 'nas'), folder_template: '{label}/{YYYY}-{MM}-{DD}' };
    configure(worker, {
      general: { auto_import: false, max_concurrent_jobs: 1 },
      exporters: [
        { id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: nas },
        { id: 'gate', type: 'gated', name: 'Gate', order: 1, enabled: true, config: {} },
        { id: 'broken', type: 'broken', name: 'Broken', order: 2, enabled: true, config: {} },
      ],
    });
  }, 60_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    gateOpen = true;
    await worker.queue.drain();
    gateOpen = false;
  });

  afterAll(async () => {
    await worker?.stop();
    await rm(scratch, { recursive: true, force: true });
  });

  describe('POST /devices/:id/import', () => {
    it('imports a waiting card: 202 with the job id, then the job succeeds', async () => {
      expect(await plug(worker, 'import')).toMatchObject({ state: 'waiting', message: 'Auto-import is off' });
      const id = await startImport(worker, 'import', ['nas']);
      const job = await jobEnds(worker, id, 'success');
      expect(job).toMatchObject({ volume_id: 'fake-import', trigger: 'manual', files_done: 5, exporters: JSON.stringify(['nas']) });
    });

    it('answers 409 while the card is importing; POST /jobs/:id/cancel cancels the running job', async () => {
      await plug(worker, 'busy');
      const id = await startImport(worker, 'busy', ['gate']);
      await held(worker, id);
      const again = await worker.post('/devices/fake-busy/import', {});
      expect(again.status).toBe(409);
      expect(await again.json()).toEqual({ error: 'Import in progress' });

      const cancel = await worker.post(`/jobs/${id}/cancel`);
      expect(cancel.status).toBe(204);
      expect(await jobEnds(worker, id, 'cancelled')).toMatchObject({ message: 'Cancelled' });
    });

    it('cancels a queued job, and a queued manual job fails when its card is pulled', async () => {
      await plug(worker, 'holder');
      await plug(worker, 'queued');
      await plug(worker, 'pulled');
      const running = await startImport(worker, 'holder', ['gate']);
      await held(worker, running);
      const queued = await startImport(worker, 'queued', ['nas']);
      const pulled = await startImport(worker, 'pulled', ['nas']);
      expect((await stateOf(worker)).queue).toEqual([queued, pulled]);

      expect((await worker.post(`/jobs/${queued}/cancel`)).status).toBe(204);
      expect(jobOf(worker, queued)).toMatchObject({ status: 'cancelled', message: 'Cancelled' });
      expect(deviceIn(await stateOf(worker), 'fake-queued')).toMatchObject({ state: 'done', message: 'Cancelled' });

      expect((await worker.post('/test/unplug', { name: 'pulled' })).status).toBe(204);
      expect(await jobEnds(worker, pulled, 'failed')).toMatchObject({ message: 'Device removed' });
      expect((await stateOf(worker)).queue).toEqual([]);
    });

    it('answers 409 for an ignored card and 404 for an unknown one', async () => {
      await plug(worker, 'skipped');
      expect((await send(worker, 'PATCH', '/volumes/fake-skipped', { ignored: true })).status).toBe(200);
      const ignored = await worker.post('/devices/fake-skipped/import');
      expect(ignored.status).toBe(409);
      expect(await ignored.json()).toEqual({ error: 'Card is ignored' });
      const unknown = await worker.post('/devices/fake-nope/import', {});
      expect(unknown.status).toBe(404);
      expect(await unknown.json()).toEqual({ error: 'Unknown device fake-nope' });
      expect((await worker.post('/devices/fake-nope/import', { exporters: 'nas' })).status).toBe(400);
    });

    it('decides "ignored" from the volume row: a finished card ignored since is refused, imported once cleared', async () => {
      await plug(worker, 'reignore');
      await jobEnds(worker, await startImport(worker, 'reignore', ['nas']), 'success');
      // A re-evaluation leaves a finished card's state alone; only its row says it is ignored now.
      expect((await send(worker, 'PATCH', '/volumes/fake-reignore', { ignored: true })).status).toBe(200);
      expect(deviceIn(await stateOf(worker), 'fake-reignore')).toMatchObject({ state: 'done' });
      const refused = await worker.post('/devices/fake-reignore/import', { exporters: ['nas'] });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: 'Card is ignored' });
      expect(jobsOfVolume(worker, 'fake-reignore')).toHaveLength(1);

      expect((await send(worker, 'PATCH', '/volumes/fake-reignore', { ignored: false })).status).toBe(200);
      // Every file was imported before, so the check finds nothing and leaves no job: the card's row says so.
      const againId = await startImport(worker, 'reignore', ['nas']);
      await worker.waitFor((s) => deviceIn(s, 'fake-reignore')?.message === NOTHING_NEW_MESSAGE && !s.jobs.some((j) => j.id === againId), 15_000);
      expect(jobOf(worker, againId)).toBeUndefined();
      expect(jobsOfVolume(worker, 'fake-reignore')).toHaveLength(1);
    });
  });

  describe('POST /jobs/:id/retry and /cancel', () => {
    it('queues a retry of failed files: 202 with the new job id', async () => {
      await plug(worker, 'failing');
      const id = await startImport(worker, 'failing', ['broken']);
      await jobEnds(worker, id, 'failed');
      const res = await worker.post(`/jobs/${id}/retry`);
      expect(res.status).toBe(202);
      const { job_id } = await json<{ job_id: number }>(res);
      expect(jobOf(worker, job_id)).toMatchObject({ retry_of: id, trigger: 'manual' });
    });

    it('answers 409 with nothing to retry, 400 for a bad id and 404 for an unknown job', async () => {
      await plug(worker, 'retry');
      const id = await startImport(worker, 'retry', ['nas']);
      await jobEnds(worker, id, 'success');
      const nothing = await worker.post(`/jobs/${id}/retry`);
      expect(nothing.status).toBe(409);
      expect(await nothing.json()).toEqual({ error: 'Nothing to retry' });

      const bad = await worker.post('/jobs/abc/cancel');
      expect(bad.status).toBe(400);
      expect(await bad.json()).toEqual({ errors: [{ path: 'id', message: expect.any(String) }] });
      const unknown = await worker.post('/jobs/9999/cancel');
      expect(unknown.status).toBe(404);
      expect(await unknown.json()).toEqual({ error: 'Unknown job 9999' });
      const finished = await worker.post(`/jobs/${id}/cancel`);
      expect(finished.status).toBe(409);
    });
  });

  describe('POST /devices/:id/unmount', () => {
    it('unmounts a waiting card with 204; 404 for an unknown card', async () => {
      await plug(worker, 'unmount');
      expect((await worker.post('/devices/fake-unmount/unmount')).status).toBe(204);
      expect(deviceIn(await stateOf(worker), 'fake-unmount')).toMatchObject({ state: 'done', message: 'Unmounted' });
      expect((await worker.post('/devices/fake-nope/unmount')).status).toBe(404);
    });
  });

  describe('PATCH /volumes/:id', () => {
    it('stores the nickname, and the clock offset inside the rules', async () => {
      await plug(worker, 'patch');
      const res = await send(worker, 'PATCH', '/volumes/fake-patch', { nickname: 'Card A', clock_offset: '+1h' });
      expect(res.status).toBe(200);
      const row = await json<VolumeRow>(res);
      expect(row).toMatchObject({ id: 'fake-patch', nickname: 'Card A', ignored: 0 });
      expect(JSON.parse(row.rules ?? 'null')).toEqual({ clock_offset: '+1h' });
      expect(deviceIn(await stateOf(worker), 'fake-patch')).toMatchObject({ nickname: 'Card A', hasRules: true });

      const replaced = await json<VolumeRow>(send(worker, 'PATCH', '/volumes/fake-patch', { rules: { auto_import: false } }));
      expect(JSON.parse(replaced.rules ?? 'null')).toEqual({ auto_import: false, clock_offset: '+1h' });
      const empty = await json<VolumeRow>(send(worker, 'PATCH', '/volumes/fake-patch', { rules: { exporters: [], transforms: [] } }));
      expect(JSON.parse(empty.rules ?? 'null')).toEqual({ exporters: [], transforms: [], clock_offset: '+1h' });
      const back = await json<VolumeRow>(send(worker, 'PATCH', '/volumes/fake-patch', { rules: { auto_import: false } }));
      expect(JSON.parse(back.rules ?? 'null')).toEqual({ auto_import: false, clock_offset: '+1h' });
      const noOffset = await json<VolumeRow>(send(worker, 'PATCH', '/volumes/fake-patch', { clock_offset: null }));
      expect(JSON.parse(noOffset.rules ?? 'null')).toEqual({ auto_import: false });
      const cleared = await json<VolumeRow>(send(worker, 'PATCH', '/volumes/fake-patch', { rules: null, nickname: '' }));
      expect(cleared).toMatchObject({ rules: null, nickname: null });
      expect(deviceIn(await stateOf(worker), 'fake-patch')).toMatchObject({ hasRules: false });
    });

    it('answers 400 { errors } for a rule naming an unknown exporter or a bad offset, 404 for an unknown card', async () => {
      await plug(worker, 'rules');
      const unknown = await send(worker, 'PATCH', '/volumes/fake-rules', { rules: { exporters: ['nope'] } });
      expect(unknown.status).toBe(400);
      expect(await unknown.json()).toEqual({ errors: [{ path: 'rules', message: 'Exporter "nope" no longer exists' }] });
      const offset = await send(worker, 'PATCH', '/volumes/fake-rules', { clock_offset: 'soon' });
      expect(offset.status).toBe(400);
      expect(await offset.json()).toEqual({ errors: [{ path: 'clock_offset', message: expect.any(String) }] });
      expect(worker.db.select().from(volumes).where(eq(volumes.id, 'fake-rules')).get()?.rules).toBeNull();
      const missing = await send(worker, 'PATCH', '/volumes/fake-nope', { nickname: 'X' });
      expect(missing.status).toBe(404);

      // Stored rules that went stale (their exporter was deleted) do not block a rename.
      const stale = JSON.stringify({ exporters: ['gone'] });
      worker.db.update(volumes).set({ rules: stale }).where(eq(volumes.id, 'fake-rules')).run();
      const renamed = await send(worker, 'PATCH', '/volumes/fake-rules', { nickname: 'Old card' });
      expect(renamed.status).toBe(200);
      expect(await renamed.json()).toMatchObject({ nickname: 'Old card', rules: stale });
    });

    it('ignores a waiting card and lets it wait again when the flag is cleared', async () => {
      await plug(worker, 'ignore');
      const on = await json<VolumeRow>(send(worker, 'PATCH', '/volumes/fake-ignore', { ignored: true }));
      expect(on.ignored).toBe(1);
      expect(deviceIn(await stateOf(worker), 'fake-ignore')).toMatchObject({ state: 'ignored' });
      await send(worker, 'PATCH', '/volumes/fake-ignore', { ignored: false });
      expect(deviceIn(await stateOf(worker), 'fake-ignore')).toMatchObject({ state: 'waiting', message: 'Auto-import is off' });
    });
  });

  describe('POST /volumes/import', () => {
    type Answer = { written: boolean; cards: Array<{ id: string; errors: Array<{ path: string; message: string }> }> };
    const fileCard = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      nickname: 'From file',
      ignored: false,
      rules: null,
      label: 'FILE_LABEL',
      vendor: 'FileVendor',
      model: 'FileModel',
      fstype: 'exfat',
      size: 1234,
      ...extra,
    });
    const folderAt = (id: string, root: string) => ({ id, type: 'folder', name: id, order: 0, enabled: true, config: { root } });
    const importCards = (cardsIn: unknown[], doc: Record<string, unknown> = {}, trial = false) =>
      json<Answer>(worker.post('/volumes/import', { cards: cardsIn, settings: doc, trial }));

    it('writes a new card with its nickname, ignored flag and rules, and no seen times', async () => {
      const rules = { auto_import: false, clock_offset: '+1h' };
      const answer = await importCards([fileCard('imp-new', { rules, ignored: true })]);
      expect(answer).toEqual({ written: true, cards: [{ id: 'imp-new', errors: [] }] });
      expect(volumeOf(worker, 'imp-new')).toEqual({
        id: 'imp-new',
        label: 'FILE_LABEL',
        vendor: 'FileVendor',
        model: 'FileModel',
        fstype: 'exfat',
        size: 1234,
        nickname: 'From file',
        ignored: 1,
        rules: JSON.stringify(rules),
        first_seen: null,
        last_seen: null,
        source_state: null,
        history_floor: null,
      });
    });

    it('stores no rules for a card whose rules are empty', async () => {
      await importCards([fileCard('imp-bare', { rules: {} })]);
      expect(volumeOf(worker, 'imp-bare')?.rules).toBeNull();
    });

    it('replaces a known card\'s nickname, ignored flag and rules, and nothing else of it', async () => {
      await plug(worker, 'impknown');
      const before = volumeOf(worker, 'fake-impknown')!;
      worker.db.update(volumes).set({ nickname: 'Old', rules: JSON.stringify({ auto_import: true }) }).where(eq(volumes.id, 'fake-impknown')).run();
      const answer = await importCards([fileCard('fake-impknown', { rules: { auto_import: false }, nickname: 'New' })]);
      expect(answer.written).toBe(true);
      expect(volumeOf(worker, 'fake-impknown')).toEqual({ ...before, nickname: 'New', ignored: 0, rules: JSON.stringify({ auto_import: false }) });
    });

    it('checks the rules against the document as it will be, not the one loaded', async () => {
      // `extra` is in the document sent, not in the loaded one; `nas` is loaded, not in the one sent.
      const doc = { exporters: [folderAt('extra', path.join(scratch, 'extra'))] };
      const accepted = await importCards([fileCard('imp-extra', { rules: { exporters: ['extra'] } })], doc);
      expect(accepted).toEqual({ written: true, cards: [{ id: 'imp-extra', errors: [] }] });
      expect(JSON.parse(volumeOf(worker, 'imp-extra')?.rules ?? 'null')).toEqual({ exporters: ['extra'] });
      const refused = await importCards([fileCard('imp-loaded', { rules: { exporters: ['nas'] } })], doc);
      expect(refused).toEqual({ written: false, cards: [{ id: 'imp-loaded', errors: [{ path: 'rules', message: 'Exporter "nas" no longer exists' }] }] });
      expect(volumeOf(worker, 'imp-loaded')).toBeUndefined();
    });

    it('refuses rules naming an exporter that is in neither document, and writes no card at all, giving every card\'s errors', async () => {
      worker.db.insert(volumes).values({ id: 'imp-known-row', nickname: 'Before' }).run();
      const answer = await importCards([
        fileCard('imp-fine', { nickname: 'Fine' }),
        fileCard('imp-bad', { rules: { exporters: ['nope'] } }),
        fileCard('imp-known-row', { nickname: 'Not written' }),
        fileCard('imp-after', { rules: { after_import: 'move' } }),
      ]);
      expect(answer).toEqual({
        written: false,
        cards: [
          { id: 'imp-fine', errors: [] },
          { id: 'imp-bad', errors: [{ path: 'rules', message: 'Exporter "nope" no longer exists' }] },
          { id: 'imp-known-row', errors: [] },
          { id: 'imp-after', errors: [{ path: 'rules', message: 'After import applies to drop folder cards only' }] },
        ],
      });
      expect(volumeOf(worker, 'imp-fine')).toBeUndefined();
      expect(volumeOf(worker, 'imp-bad')).toBeUndefined();
      expect(volumeOf(worker, 'imp-known-row')?.nickname).toBe('Before');
    });

    it('writes no card at all when a write fails midway: the second card\'s insert throws and the first is rolled back', async () => {
      worker.db.sqlite.exec("CREATE TRIGGER fail_second BEFORE INSERT ON volumes WHEN NEW.id = 'imp-boom' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
      try {
        worker.db.insert(volumes).values({ id: 'imp-known-mid', nickname: 'Before' }).run();
        const res = await worker.post('/volumes/import', { cards: [fileCard('imp-first'), fileCard('imp-known-mid', { nickname: 'Changed' }), fileCard('imp-boom')], settings: {}, trial: false });
        expect(res.status).toBe(500);
        expect(volumeOf(worker, 'imp-first')).toBeUndefined();
        expect(volumeOf(worker, 'imp-boom')).toBeUndefined();
        expect(volumeOf(worker, 'imp-known-mid')?.nickname).toBe('Before');
      } finally {
        worker.db.sqlite.exec('DROP TRIGGER fail_second');
      }
    });

    it("checks an exporter override with the type's own config schema, on the document sent", async () => {
      const doc = { exporters: [folderAt('extra', path.join(scratch, 'extra'))] };
      const answer = await importCards([fileCard('imp-override', { rules: { exporter_overrides: { extra: { folder_template: '{YYYY}/{nope}' } } } })], doc);
      expect(answer.written).toBe(false);
      expect(answer.cards[0]?.errors).toEqual([{ path: 'rules.exporter_overrides.extra.folder_template', message: expect.any(String) }]);
    });

    it('writes nothing in a trial and answers no errors for valid cards, and the errors for invalid ones', async () => {
      const valid = await importCards([fileCard('imp-trial')], {}, true);
      expect(valid).toEqual({ written: false, cards: [{ id: 'imp-trial', errors: [] }] });
      expect(volumeOf(worker, 'imp-trial')).toBeUndefined();
      const invalid = await importCards([fileCard('imp-trial-bad', { rules: { exporters: ['nope'] } })], {}, true);
      expect(invalid.cards[0]?.errors).toEqual([{ path: 'rules', message: 'Exporter "nope" no longer exists' }]);
      expect(volumeOf(worker, 'imp-trial-bad')).toBeUndefined();
    });

    it('re-evaluates a connected card: the nickname shows and an ignored flag takes it off the waiting list', async () => {
      await plug(worker, 'impconn');
      const answer = await importCards([fileCard('fake-impconn', { nickname: 'Plugged', ignored: true })]);
      expect(answer.written).toBe(true);
      expect(deviceIn(await stateOf(worker), 'fake-impconn')).toMatchObject({ nickname: 'Plugged', state: 'ignored' });
      await importCards([fileCard('fake-impconn', { nickname: 'Plugged', ignored: false })]);
      expect(deviceIn(await stateOf(worker), 'fake-impconn')).toMatchObject({ state: 'waiting', message: 'Auto-import is off' });
    });
  });

  describe('DELETE /volumes/:id/history', () => {
    it('answers 409 while a job runs, then deletes the dedupe index: { deleted: 5 }', async () => {
      await plug(worker, 'history');
      const running = await startImport(worker, 'history', ['gate']);
      await held(worker, running);
      const busy = await send(worker, 'DELETE', '/volumes/fake-history/history');
      expect(busy.status).toBe(409);
      expect(await busy.json()).toEqual({ error: 'Import in progress' });
      await worker.post(`/jobs/${running}/cancel`);
      await jobEnds(worker, running, 'cancelled');

      await jobEnds(worker, await startImport(worker, 'history', ['nas']), 'success');
      expect(dedupeOf(worker, 'fake-history')).toHaveLength(5);
      const res = await send(worker, 'DELETE', '/volumes/fake-history/history');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ deleted: 5 });
      expect(dedupeOf(worker, 'fake-history')).toEqual([]);
      expect((await send(worker, 'DELETE', '/volumes/fake-nope/history')).status).toBe(404);
    });

    it('reports a recognised file once when it forgets: a shifted second index row is not a second file', async () => {
      await plug(worker, 'twice');
      await jobEnds(worker, await startImport(worker, 'twice', ['nas']), 'success');
      shiftAll(worker, 'fake-twice');
      expect(dedupeOf(worker, 'fake-twice')).toHaveLength(10);
      const res = await send(worker, 'DELETE', '/volumes/fake-twice/history');
      expect(await res.json()).toEqual({ deleted: 5 });
      expect(dedupeOf(worker, 'fake-twice')).toEqual([]);
    });

    it('reports the number the Cards page showed when it forgets: a file only some instances took counts, as it does there', async () => {
      await plug(worker, 'subset');
      await jobEnds(worker, await startImport(worker, 'subset', ['nas']), 'success');
      expect(dedupeOf(worker, 'fake-subset')).toHaveLength(5);
      // One file's `imported_files` row is gone and its instance row stays: the state of a file only some instances covered.
      const [first] = dedupeOf(worker, 'fake-subset');
      worker.db.delete(importedFiles).where(and(eq(importedFiles.volume_id, 'fake-subset'), eq(importedFiles.relpath, first!.relpath))).run();
      expect(recordsOf(worker, 'fake-subset')).toHaveLength(5);
      const res = await send(worker, 'DELETE', '/volumes/fake-subset/history');
      expect(await res.json()).toEqual({ deleted: 5 });
    });

    it("records the card's newest job as the history floor, with the history it forgets", async () => {
      await plug(worker, 'floor');
      const floorOf = () => worker.db.select({ floor: volumes.history_floor }).from(volumes).where(eq(volumes.id, 'fake-floor')).get()?.floor;
      expect(floorOf()).toBeNull();
      await send(worker, 'DELETE', '/volumes/fake-floor/history');
      // No job yet: nothing to put a floor under.
      expect(floorOf()).toBeNull();

      const first = await jobEnds(worker, await startImport(worker, 'floor', ['nas']), 'success');
      // The second import finds nothing and leaves no job, so the first is still the card's newest.
      const secondId = await startImport(worker, 'floor', ['nas']);
      await worker.waitFor((s) => !s.jobs.some((j) => j.id === secondId) && !s.queue.includes(secondId), 15_000);
      expect(jobOf(worker, secondId)).toBeUndefined();
      await send(worker, 'DELETE', '/volumes/fake-floor/history');
      expect(floorOf()).toBe(first.id);
    });

    it('keeps the network camera GUID in source_state when it forgets, and clears everything else there', async () => {
      await plug(worker, 'guid');
      const stateOf = () => worker.db.select({ state: volumes.source_state }).from(volumes).where(eq(volumes.id, 'fake-guid')).get()?.state;
      const camera = { guid: 'ab'.repeat(16), port: 'ptpip:192.168.1.5:15740' };
      worker.db
        .update(volumes)
        .set({ source_state: JSON.stringify({ imported_at: 'x', ptpip: camera }) })
        .where(eq(volumes.id, 'fake-guid'))
        .run();
      expect((await send(worker, 'DELETE', '/volumes/fake-guid/history')).status).toBe(200);
      expect(JSON.parse(stateOf() ?? 'null')).toEqual({ ptpip: camera });

      worker.db.update(volumes).set({ source_state: JSON.stringify({ imported_at: 'x' }) }).where(eq(volumes.id, 'fake-guid')).run();
      await send(worker, 'DELETE', '/volumes/fake-guid/history');
      expect(stateOf()).toBeNull();
    });

    it('clears the per-instance rows too, so the next import runs every exporter again', async () => {
      await plug(worker, 'forget');
      await jobEnds(worker, await startImport(worker, 'forget', ['nas']), 'success');
      expect(recordsOf(worker, 'fake-forget').map((r) => r.exporter_id)).toEqual(Array(5).fill('nas'));
      const res = await send(worker, 'DELETE', '/volumes/fake-forget/history');
      expect(await res.json()).toEqual({ deleted: 5 });
      expect(recordsOf(worker, 'fake-forget')).toEqual([]);
      expect(dedupeOf(worker, 'fake-forget')).toEqual([]);

      const again = await jobEnds(worker, await startImport(worker, 'forget', ['nas']), 'success');
      expect(again).toMatchObject({ files_total: 5, files_skipped: 5 });
      expect(recordsOf(worker, 'fake-forget').map((r) => r.job_id)).toEqual(Array(5).fill(again.id));
    });
  });

  describe('DELETE /volumes/:id', () => {
    it('reports a recognised file once when it deletes the card: a shifted second index row is not a second file', async () => {
      await plug(worker, 'erase2');
      await jobEnds(worker, await startImport(worker, 'erase2', ['nas']), 'success');
      shiftAll(worker, 'fake-erase2');
      expect((await worker.post('/test/unplug', { name: 'erase2' })).status).toBe(204);
      const res = await send(worker, 'DELETE', '/volumes/fake-erase2');
      expect(await res.json()).toEqual({ deleted: { files: 5 } });
    });

    it('answers 409 while a job runs, then 409 while the card is plugged in, then removes the record and its history but keeps its jobs', async () => {
      await plug(worker, 'erase');
      const running = await startImport(worker, 'erase', ['gate']);
      await held(worker, running);
      const busy = await send(worker, 'DELETE', '/volumes/fake-erase');
      expect(busy.status).toBe(409);
      expect(await busy.json()).toEqual({ error: 'Import in progress' });
      await worker.post(`/jobs/${running}/cancel`);
      await jobEnds(worker, running, 'cancelled');

      const imported = await jobEnds(worker, await startImport(worker, 'erase', ['nas']), 'success');
      expect((await send(worker, 'PATCH', '/volumes/fake-erase', { nickname: 'Holiday' })).status).toBe(200);
      expect(dedupeOf(worker, 'fake-erase')).toHaveLength(5);

      const present = await send(worker, 'DELETE', '/volumes/fake-erase');
      expect(present.status).toBe(409);
      expect(await present.json()).toEqual({ error: 'Unplug it first' });
      expect(volumeOf(worker, 'fake-erase')).toBeDefined();

      expect((await worker.post('/test/unplug', { name: 'erase' })).status).toBe(204);
      const res = await send(worker, 'DELETE', '/volumes/fake-erase');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ deleted: { files: 5 } });
      expect(volumeOf(worker, 'fake-erase')).toBeUndefined();
      expect(dedupeOf(worker, 'fake-erase')).toEqual([]);
      expect(recordsOf(worker, 'fake-erase')).toEqual([]);
      // A job is history, not the card's: both stay, with the id they were run under.
      expect(jobsOfVolume(worker, 'fake-erase').map((j) => j.id)).toEqual([running, imported.id]);
      expect((await send(worker, 'DELETE', '/volumes/fake-erase')).status).toBe(404);
    });

    it('answers 404 for a card it never saw', async () => {
      const res = await send(worker, 'DELETE', '/volumes/fake-nope');
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Unknown card fake-nope' });
    });

    it('starts a card it deleted fresh when it is plugged in again', async () => {
      await plug(worker, 'renew');
      expect((await send(worker, 'PATCH', '/volumes/fake-renew', { nickname: 'Holiday' })).status).toBe(200);
      expect((await worker.post('/test/unplug', { name: 'renew' })).status).toBe(204);
      expect((await send(worker, 'DELETE', '/volumes/fake-renew')).status).toBe(200);
      expect(volumeOf(worker, 'fake-renew')).toBeUndefined();

      await plug(worker, 'renew');
      expect(volumeOf(worker, 'fake-renew')).toMatchObject({ id: 'fake-renew', nickname: null, ignored: 0, rules: null });
    });
  });

  describe('POST /layout/preview', () => {
    const YEAR_DATE = { preset: 'year_date', folder_template: '{YYYY}/{YYYY}-{MM}-{DD}' };

    it('renders the year_date layout over the last successful job’s files', async () => {
      await plug(worker, 'preview');
      const job = await jobEnds(worker, await startImport(worker, 'preview', ['nas']), 'success');
      // A support file that did not end ignored (a partial copy) is still no sample file.
      worker.db
        .insert(jobFiles)
        .values({ job_id: job.id, relpath: 'MP_ROOT/LASTCLIP.TXT', size: 4, mtime: 0, status: 'partial', reason: 'support', support: 1 })
        .run();
      const res = await worker.post('/layout/preview', { layout: YEAR_DATE });
      expect(res.status).toBe(200);
      const { paths, tree } = await json<{ paths: string[]; tree: TreeNode }>(res);
      expect(paths).toEqual(NAMES.map((n) => `/2026/2026-10-23/${n}`));
      expect(tree.children?.map((c) => c.name)).toEqual(['2026']);

      const under = await json<{ paths: string[] }>(worker.post('/layout/preview', { layout: YEAR_DATE, root: '/photos' }));
      expect(under.paths[0]).toBe('/photos/2026/2026-10-23/DSC00001.JPG');

      // A drive-letter or share root answers in its own notation, whatever platform the worker runs on.
      const drive = await json<{ paths: string[]; tree: TreeNode }>(worker.post('/layout/preview', { layout: YEAR_DATE, root: 'D:\\Photos' }));
      expect(drive.paths).toEqual(NAMES.map((n) => `D:\\Photos\\2026\\2026-10-23\\${n}`));
      expect(drive.tree.children?.map((c) => c.name)).toEqual(['2026']);
      const share = await json<{ paths: string[] }>(worker.post('/layout/preview', { layout: YEAR_DATE, root: '\\\\nas\\share\\photos' }));
      expect(share.paths).toEqual(NAMES.map((n) => `\\\\nas\\share\\photos\\2026\\2026-10-23\\${n}`));
      const slashes = await json<{ paths: string[] }>(worker.post('/layout/preview', { layout: YEAR_DATE, root: 'd:/Photos/' }));
      expect(slashes.paths[0]).toBe('d:/Photos/2026/2026-10-23/DSC00001.JPG');
    });

    it('answers 400 for a root that is not absolute: a drive-relative path, a bare backslash, a share without a name', async () => {
      const roots = ['D:photos', '\\photos', '\\\\nas', 'photos'];
      const answers = await Promise.all(roots.map(async (root) => {
        const res = await worker.post('/layout/preview', { layout: YEAR_DATE, root });
        return { root, status: res.status, body: await res.json() };
      }));
      for (const { root, status, body } of answers) {
        expect(status, root).toBe(400);
        expect(body, root).toEqual({ errors: [{ path: 'layout', message: 'Root must be an absolute path' }] });
      }
    });

    it('answers 400 { errors } for a bad layout', async () => {
      const token = await worker.post('/layout/preview', { layout: { folder_template: '{nope}' } });
      expect(token.status).toBe(400);
      expect(await token.json()).toEqual({ errors: [{ path: 'layout', message: 'Unknown token {nope}' }] });
      const field = await worker.post('/layout/preview', { layout: { date_source: 'never' } });
      expect(field.status).toBe(400);
      expect(await field.json()).toEqual({ errors: [{ path: 'layout.date_source', message: expect.any(String) }] });
    });
  });

  describe('POST /plugins/test', () => {
    it('runs the folder exporter’s test against a temp root', async () => {
      const res = await worker.post('/plugins/test', { kind: 'exporter', type: 'folder', config: { root: path.join(scratch, 'probe') } });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, message: expect.stringMatching(/^Writable, /) });
    });

    it('answers 404 for an unknown type and 400 for a config its schema rejects', async () => {
      const unknown = await worker.post('/plugins/test', { kind: 'exporter', type: 'nope', config: {} });
      expect(unknown.status).toBe(404);
      expect(await unknown.json()).toEqual({ error: 'Unknown exporter type "nope"' });
      const bad = await worker.post('/plugins/test', { kind: 'exporter', type: 'folder', config: { root: 5 } });
      expect(bad.status).toBe(400);
      expect(await bad.json()).toEqual({ errors: [{ path: 'config.root', message: expect.any(String) }] });
      expect((await worker.post('/plugins/test', { kind: 'transformer', type: 'x', config: {} })).status).toBe(400);
    });

    it('reports a type without a test, and a test that throws, as not ok', async () => {
      expect(await json(worker.post('/plugins/test', { kind: 'exporter', type: 'gated', config: {} }))).toEqual({
        ok: false,
        message: 'No connection test for this type',
      });
      expect(await json(worker.post('/plugins/test', { kind: 'exporter', type: 'flaky', config: {} }))).toEqual({
        ok: false,
        message: 'host unreachable',
      });
    });
  });

  describe('GET /fs/dirs', () => {
    afterEach(restoreAllDenies);

    it('answers a query the schema refuses with 400 and its field errors (the handler throws before it returns a promise)', async () => {
      const res = await worker.get('/fs/dirs?path=a&path=b');
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ errors: [{ path: 'path' }] });
    });

    it('lists the allowed roots without a path', async () => {
      const res = await worker.get('/fs/dirs');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ path: '', dirs: [{ name: roots, path: roots }], free_bytes: 0, is_mountpoint: false, roots: [roots], platform: currentPlatform() });
    });

    it('names the platform the commands were built for, and splits the roots on its delimiter', async () => {
      const commands = makeCommands({
        db: worker.db,
        devices: worker.devices,
        queue: worker.queue,
        settings: worker.settings,
        plugins: worker.plugins,
        bus: worker.bus,
        configDir: worker.configDir,
        env: { AIM_ALLOWED_ROOTS: 'Q:\\Photos;//nas/share' },
        platform: 'win32',
        rcd: () => {
          throw new Error('No rclone in this test');
        },
        uploads: worker.uploads,
        uploadSource: new UploadSource(worker.uploads),
      });
      expect(await commands.listDirs(undefined)).toMatchObject({ path: '', platform: 'win32', roots: ['Q:\\Photos', '//nas/share'] });
    });

    it('starts the picker from "/" (any folder allowed) and lists a folder outside the import root; a list of roots still limits it', async () => {
      const commandsFor = (env: NodeJS.ProcessEnv, platform: Platform = currentPlatform()) =>
        makeCommands({
          db: worker.db,
          devices: worker.devices,
          queue: worker.queue,
          settings: worker.settings,
          plugins: worker.plugins,
          bus: worker.bus,
          configDir: worker.configDir,
          env,
          platform,
          rcd: () => {
            throw new Error('No rclone in this test');
          },
          uploads: worker.uploads,
          uploadSource: new UploadSource(worker.uploads),
        });
      await mkdir(path.join(roots, 'a'), { recursive: true });
      const any = { AIM_ALLOWED_ROOTS: '*' };
      expect(await commandsFor(any, 'linux').listDirs(undefined)).toMatchObject({ path: '', roots: ['/'], dirs: [{ name: '/', path: '/' }] });
      expect((await commandsFor(any).listDirs(roots)).dirs.map((d) => d.name)).toEqual(['a']);
      // An unset list is any folder in the desktop app, which runs on every system but macOS.
      if (process.platform !== 'darwin') {
        const desktop = { AIM_DESKTOP: '1', HOME: roots, USERPROFILE: roots, LOCALAPPDATA: roots };
        expect((await commandsFor(desktop).listDirs(roots)).dirs.map((d) => d.name)).toEqual(['a']);
      }
      await expect(commandsFor({ AIM_ALLOWED_ROOTS: path.join(roots, 'a') }).listDirs(roots)).rejects.toThrow('Path is outside the allowed roots');
    });

    it('lists the subfolders of a root, hidden ones and files left out, with its free space', async () => {
      for (const name of ['b', 'a', '.hidden']) await mkdir(path.join(roots, name), { recursive: true });
      await writeFile(path.join(roots, 'f.txt'), 'x');
      const res = await worker.get(`/fs/dirs?path=${encodeURIComponent(roots)}`);
      expect(res.status).toBe(200);
      const listing = await json<{ path: string; dirs: unknown[]; free_bytes: number; is_mountpoint: boolean; roots: string[] }>(res);
      expect(listing).toMatchObject({
        path: path.resolve(roots),
        dirs: [
          { name: 'a', path: path.join(path.resolve(roots), 'a') },
          { name: 'b', path: path.join(path.resolve(roots), 'b') },
        ],
        is_mountpoint: false,
        roots: [roots],
      });
      expect(listing.free_bytes).toBeGreaterThan(0);
    });

    it('answers 403 outside the roots (a climb out included) and 404 for a missing folder', async () => {
      for (const p of ['/etc', '/import/../etc', `${roots}/../outside`, `${roots}/a/../../outside`]) {
        const res = await worker.get(`/fs/dirs?path=${encodeURIComponent(p)}`);
        expect(res.status, p).toBe(403);
        expect(await res.json(), p).toEqual({ error: 'Path is outside the allowed roots' });
      }
      const missing = await worker.get(`/fs/dirs?path=${encodeURIComponent(path.join(roots, 'missing'))}`);
      expect(missing.status).toBe(404);
    });

    // A mode-000 folder reads as readable to root and does not exist as such on Windows: the Linux lane runs it as the node user.
    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('answers 403 "Cannot access <folder>" for a folder it may not read or pass through (POSIX only: mode 000 and not root; the Windows twin is an ACL deny)', async () => {
      const locked = path.join(roots, 'locked');
      await mkdir(path.join(locked, 'inner'), { recursive: true });
      await chmod(locked, 0o000);
      try {
        for (const p of [locked, path.join(locked, 'inner')]) {
          const res = await worker.get(`/fs/dirs?path=${encodeURIComponent(p)}`);
          expect(res.status, p).toBe(403);
          expect(await res.json(), p).toEqual({ error: `Cannot access ${path.resolve(p)}` });
        }
      } finally {
        await chmod(locked, 0o755);
      }
    });

    // Windows lets an account through a folder it may not list ("bypass traverse checking"), so only the denied folder itself answers 403.
    it.skipIf(process.platform !== 'win32' || !ACLS_ON_TEMP)('answers 403 "Cannot access <folder>" for a folder its account is denied (Windows only: real icacls, the twin of mode 000; skipped where the temp folder keeps no access lists)', async () => {
      const locked = path.join(roots, 'locked');
      await mkdir(locked, { recursive: true });
      const restore = await denyOwnAccount(locked, 'RD');
      try {
        const res = await worker.get(`/fs/dirs?path=${encodeURIComponent(locked)}`);
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: `Cannot access ${path.resolve(locked)}` });
      } finally {
        await restore();
      }
    }, 20_000);
  });

  describe('other routes', () => {
    // The branch of a PC with no rclone, whatever this machine has: a real rclone here would be started (and the answer would wait on the start of a
    // 70 MB program, which a busy PC takes seconds over). The real rclone with no rclone.conf is a lane case (exporters/rclone.test.ts).
    it('GET /rclone/remotes lists no remotes without rclone, and starts no rcd', async () => {
      setCommandExists(() => Promise.resolve(false));
      try {
        const res = await worker.get('/rclone/remotes');
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ remotes: [] });
        expect(lines.filter((line) => line.includes('rclone rcd'))).toEqual([]);
      } finally {
        setCommandExists(null);
      }
    });

    it('GET /rclone/remotes keeps the credentials of an address out of the 503 it answers, and bounds its length', async () => {
      const failing = await startWorker({
        rcloneAddr: () => {
          throw new Error(`rclone rcd failed: could not open sftp://backup:hunter2@nas.lan:22/photos ${'x'.repeat(2000)}`);
        },
      });
      setCommandExists(() => Promise.resolve(true));
      try {
        const res = await failing.get('/rclone/remotes');
        expect(res.status).toBe(503);
        const { error } = (await res.json()) as { error: string };
        expect(error).toContain('sftp://nas.lan:22/photos');
        expect(error).not.toContain('hunter2');
        expect(error).not.toContain('backup:');
        expect(error.length).toBeLessThanOrEqual(500);
      } finally {
        setCommandExists(null);
        await failing.stop();
      }
    });

    it('GET /rclone/remotes answers a 503 with rclone’s own words when rclone would not start, not "Internal error"', async () => {
      const failing = await startWorker({
        rcloneAddr: () => {
          throw new Error('rclone rcd did not answer on 127.0.0.1:5572 within 20 s (stderr: boom)');
        },
      });
      setCommandExists(() => Promise.resolve(true));
      try {
        const res = await failing.get('/rclone/remotes');
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ error: expect.stringContaining('did not answer on 127.0.0.1:5572') });
      } finally {
        setCommandExists(null);
        await failing.stop();
      }
    });

    it('POST /thumbs/clear removes thumbs/ and resets job_files.thumb', async () => {
      const thumbs = path.join(worker.configDir, 'thumbs');
      await mkdir(path.join(thumbs, '7'), { recursive: true });
      await writeFile(path.join(thumbs, '7', '1.webp'), 'x');
      const job = worker.db.insert(jobs).values({ status: 'success' }).returning({ id: jobs.id }).get();
      worker.db.insert(jobFiles).values({ job_id: job.id, relpath: 'A.JPG', thumb: 1 }).run();
      const res = await worker.post('/thumbs/clear');
      expect(res.status).toBe(204);
      await expect(stat(thumbs)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(worker.db.select({ thumb: jobFiles.thumb }).from(jobFiles).all().every((r) => r.thumb === 0)).toBe(true);
    });
  });

  describe('test hooks', () => {
    it('plug copies a test card in with its mtimes; unplug takes it out', async () => {
      const res = await worker.post('/test/plug', { name: 'plugme' });
      expect(res.status).toBe(204);
      // The hook polls before it answers, so the card is listed at once.
      expect(deviceIn(await stateOf(worker), 'fake-plugme')).toMatchObject({ sourceKind: 'fake', label: 'plugme' });
      const file = path.join(...DCIM.split('/'), 'DSC00003.JPG');
      const copied = await stat(path.join(worker.fakeDir, 'plugme', file));
      expect(copied.mtimeMs).toBe((await stat(path.join(cards, 'plugme', file))).mtimeMs);
      expect(await readdir(worker.fakeDir)).not.toContain('.plug-plugme');

      const again = await worker.post('/test/plug', { name: 'plugme' });
      expect(again.status).toBe(409);
      expect(await again.json()).toEqual({ error: 'Card "plugme" is already plugged in' });

      expect((await worker.post('/test/unplug', { name: 'plugme' })).status).toBe(204);
      expect(deviceIn(await stateOf(worker), 'fake-plugme')).toBeUndefined();
      expect((await worker.post('/test/unplug', { name: 'plugme' })).status).toBe(404);
    });

    it('plug answers 404 for an unknown test card and 400 for a bad name', async () => {
      expect((await worker.post('/test/plug', { name: 'nope' })).status).toBe(404);
      for (const body of [{ name: '../five' }, { name: '.five' }, { name: '' }, undefined]) {
        const res = await worker.post('/test/plug', body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(await res.json()).toEqual({ errors: [expect.objectContaining({ message: expect.any(String) })] });
      }
    });
  });

  describe('errors', () => {
    it('answers 500 { error: "Internal error" } to an unmapped error and logs it', async () => {
      vi.spyOn(worker.devices, 'list').mockImplementationOnce(() => {
        throw new Error('boom');
      });
      const res = await worker.get('/state');
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'Internal error' });
      expect(lines).toContain('GET /state failed: boom');
    });

    it('passes Fastify’s own 4xx through as { error }', async () => {
      const badJson = await fetch(`${worker.url}/layout/preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${worker.token}`, 'Content-Type': 'application/json' },
        body: '{',
      });
      expect(badJson.status).toBe(400);
      expect(await badJson.json()).toEqual({ error: expect.any(String) });
      const route = await worker.get('/nope');
      expect(route.status).toBe(404);
      expect(await route.json()).toEqual({ error: 'Route GET /nope not found' });
      expect((await fetch(`${worker.url}/nope`)).status).toBe(401);
    });
  });
});

describe('fsdirs', () => {
  it('allowedRoots splits AIM_ALLOWED_ROOTS on the platform delimiter, the import root by default', () => {
    expect(allowedRoots({}, 'linux')).toEqual(['/import']);
    expect(allowedRoots({ AIM_ALLOWED_ROOTS: ' ' }, 'linux')).toEqual(['/import']);
    expect(allowedRoots({}, 'win32')).toEqual(['C:\\AIM\\import']);
    const roots = ['/import', '/backup'];
    expect(allowedRoots({ AIM_ALLOWED_ROOTS: ' /import : /backup:' }, 'linux')).toEqual(roots);
    expect(allowedRoots({ AIM_ALLOWED_ROOTS: ' D:\\Photos ; E:\\Backup;' }, 'win32')).toEqual(['D:\\Photos', 'E:\\Backup']);
    expect(allowedRoots({ AIM_ALLOWED_ROOTS: roots.join(path.delimiter) })).toEqual(roots);
  });

  it('listDirs refuses a path that climbs out of a root or only shares its prefix', async () => {
    await expect(listDirs('/import/../etc', ['/import'])).rejects.toBeInstanceOf(ForbiddenError);
    await expect(listDirs('/importer', ['/import'])).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('without AIM_TEST_HOOKS', () => {
  let worker: TestWorker;

  beforeAll(async () => {
    worker = await startWorker();
  });

  afterAll(async () => {
    await worker?.stop();
  });

  it('has no test hook routes', async () => {
    for (const route of ['/test/plug', '/test/unplug', '/test/reset']) {
      const res = await worker.post(route, { name: 'five' });
      expect(res.status, route).toBe(404);
      expect(await res.json(), route).toEqual({ error: `Route POST ${route} not found` });
    }
  });

  it('previews a layout over the built-in samples while no job has succeeded', async () => {
    const res = await worker.post('/layout/preview', { layout: { preset: 'year_date' } });
    expect(res.status).toBe(200);
    const { paths, tree } = await json<{ paths: string[]; tree: TreeNode }>(res);
    expect(paths).toHaveLength(6);
    expect(paths).toContain('/2026/2026-10-23/DSC04512.ARW');
    expect(tree.children?.map((c) => c.name)).toContain('2026');
  });
});

describe('a manual import while the card is still being opened', () => {
  const ID = 'stub-card';
  let scratch: string;
  let worker: TestWorker;
  let opens = 0;
  let finishOpen = (): void => {};
  /** The card's states as device events reported them. */
  const states: string[] = [];

  beforeAll(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), 'aim-opening-'));
    const card = path.join(scratch, 'card');
    await writeFiveCard(card);
    const opened = new Promise<void>((resolve) => {
      finishOpen = resolve;
    });
    // The first open, the add-time one, waits until the test lets it finish.
    const source: Source = {
      kind: 'fake',
      poll: async () => [{ id: ID, sourceKind: 'fake', sourceInstance: 'fake', label: 'stub' }],
      open: async (dev) => {
        opens++;
        if (opens === 1) await opened;
        return new DirSession(dev.id, card, async () => {});
      },
    };
    worker = await startWorker({ sources: [source].map((s) => declared(s)), env: { AIM_AUTO_IMPORT: '0' } });
    worker.bus.on((e) => {
      if (e.type === 'device' && e.device.id === ID) states.push(e.device.state);
    });
  }, 60_000);

  afterAll(async () => {
    finishOpen();
    await worker?.stop();
    await rm(scratch, { recursive: true, force: true });
  });

  it('answers 409, then the card waits per its settings and never shows an error', async () => {
    await worker.waitFor((s) => deviceIn(s, ID)?.state === 'detected' && opens === 1);
    configure(worker, {
      general: { auto_import: false },
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', config: { root: path.join(scratch, 'nas') } }],
    });

    const early = await worker.post(`/devices/${ID}/import`, { exporters: ['nas'] });
    expect(early.status).toBe(409);
    expect(await early.json()).toEqual({ error: 'Card is still being detected' });
    expect(worker.db.select().from(jobs).all()).toEqual([]);

    finishOpen();
    const s = await worker.waitFor((st) => deviceIn(st, ID)?.state === 'waiting');
    expect(deviceIn(s, ID)).toMatchObject({ state: 'waiting', message: 'Auto-import is off' });

    // Once the gate has run, the import goes ahead and the card follows its job.
    const res = await worker.post(`/devices/${ID}/import`, { exporters: ['nas'] });
    expect(res.status).toBe(202);
    const { job_id } = await json<{ job_id: number }>(res);
    expect(await jobEnds(worker, job_id, 'success')).toMatchObject({ files_done: 5 });
    await worker.waitFor((st) => deviceIn(st, ID)?.state === 'done');
    // The listener may join after the first `detected` frame; repeats (progress) are folded.
    const seen = states.filter((st, i) => st !== 'detected' && st !== states[i - 1]);
    expect(seen).toEqual(['waiting', 'importing', 'done']);
  });
});

// The case starts a worker and imports five files over HTTP: a cold ExifTool, file copies with fsync, renames and thumbnails, which a loaded box needs longer than vitest's 5 s for.
describe('a manual import while an un-ignored card is still being unmounted', { timeout: 20_000 }, () => {
  const ID = 'slow-close';
  let scratch: string;
  let worker: TestWorker;
  /** While set, a session's close waits for `endClose()`; `closing` says one is waiting. */
  let holdClose = false;
  let closing = false;
  let endClose = (): void => {};

  beforeAll(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), 'aim-unignore-'));
    const card = path.join(scratch, 'card');
    await writeFiveCard(card);
    const source: Source = {
      kind: 'fake',
      poll: async () => [{ id: ID, sourceKind: 'fake', sourceInstance: 'fake', label: 'stub' }],
      open: async (dev) =>
        new DirSession(dev.id, card, async () => {
          if (!holdClose) return;
          closing = true;
          await new Promise<void>((resolve) => {
            endClose = resolve;
          });
        }),
    };
    worker = await startWorker({ sources: [source].map((s) => declared(s)), env: { AIM_AUTO_IMPORT: '0' } });
    configure(worker, {
      general: { auto_import: false },
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', config: { root: path.join(scratch, 'nas') } }],
    });
  }, 60_000);

  afterAll(async () => {
    endClose();
    await worker?.stop();
    await rm(scratch, { recursive: true, force: true });
  });

  it('answers 409 until its gate has opened it again, then imports it', async () => {
    await worker.waitFor((s) => deviceIn(s, ID)?.state === 'waiting');
    holdClose = true;
    // Answered once the unmount ends: the PATCH waits for the card's re-evaluation.
    const ignoring = send(worker, 'PATCH', `/volumes/${ID}`, { ignored: true });
    await vi.waitFor(() => expect(closing).toBe(true));
    expect(deviceIn(await stateOf(worker), ID)?.state).toBe('ignored');

    // Cleared while the card unmounts: its gate opens it again once the unmount ends.
    expect((await send(worker, 'PATCH', `/volumes/${ID}`, { ignored: false })).status).toBe(200);
    const early = await worker.post(`/devices/${ID}/import`, { exporters: ['nas'] });
    expect(early.status).toBe(409);
    expect(await early.json()).toEqual({ error: 'Card is still being detected' });
    expect(worker.db.select().from(jobs).all()).toEqual([]);

    holdClose = false;
    endClose();
    expect((await ignoring).status).toBe(200);
    await worker.waitFor((s) => deviceIn(s, ID)?.state === 'waiting');
    const res = await worker.post(`/devices/${ID}/import`, { exporters: ['nas'] });
    expect(res.status).toBe(202);
    const { job_id } = await json<{ job_id: number }>(res);
    expect(await jobEnds(worker, job_id, 'success')).toMatchObject({ files_done: 5 });
  });
});

describe('a drop folder through the commands', () => {
  const ID = 'drop-phone';
  let scratch: string;
  let worker: TestWorker;

  beforeAll(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), 'aim-drop-commands-'));
    const folder = path.join(scratch, 'phone');
    await mkdir(folder);
    await writeTinyJpeg(path.join(folder, 'IMG_0001.JPG'), { DateTimeOriginal: '2026:10:23 14:30:01' });
    // A folder that never stops changing: the source polls it settling for good.
    const source: Source = {
      kind: 'drop',
      poll: async () => [
        { id: ID, sourceKind: 'drop', sourceInstance: 'drop', label: 'phone', model: 'Drop folder', fstype: 'drop', size: 1, revision: '1:1:1', settling: true },
      ],
      open: async (dev) => new DirSession(dev.id, folder, async () => {}, { kind: 'drop' }),
    };
    worker = await startWorker({ sources: [source].map((s) => declared(s)), env: { AIM_AUTO_IMPORT: '0' } });
    configure(worker, {
      general: { auto_import: false },
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', config: { root: path.join(scratch, 'nas') } }],
    });
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await rm(scratch, { recursive: true, force: true });
  });

  it('imports a folder still settling at once: Import ▾ during "Settling…"', async () => {
    await worker.waitFor((s) => deviceIn(s, ID)?.message === 'Settling…');
    const res = await worker.post(`/devices/${ID}/import`, { exporters: ['nas'] });
    expect(res.status, await res.clone().text()).toBe(202);
    const { job_id } = await json<{ job_id: number }>(res);
    expect(await jobEnds(worker, job_id, 'success')).toMatchObject({ volume_id: ID, trigger: 'manual', files_done: 1 });
  });

  it('answers 409 to an unmount: a drop folder has nothing to unmount', async () => {
    await worker.waitFor((s) => deviceIn(s, ID) !== undefined);
    const res = await worker.post(`/devices/${ID}/unmount`);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Nothing to unmount' });
    expect(deviceIn(await stateOf(worker), ID)?.message).not.toBe('Unmounted');
  });
});

describe('PATCH /volumes/:id: after_import on a drop card', () => {
  let worker: TestWorker;
  let dropDir: string;

  const patch = (id: string, rules: unknown) => send(worker, 'PATCH', `/volumes/${id}`, { rules });

  beforeAll(async () => {
    worker = await startWorker({ dropDir: true, sources: [], env: { AIM_AUTO_IMPORT: '0' } });
    dropDir = worker.dropDir!;
    await mkdir(path.join(dropDir, 'phone'));
    await writeFile(path.join(dropDir, 'phone', 'A.JPG'), 'x');
    await worker.drop!.walkNow();
    await worker.devices.pollNow();
    worker.db.insert(volumes).values([{ id: 'drop-gone' }, { id: 'fake-cam' }]).run();
  }, 60_000);

  afterAll(async () => {
    await chmod(dropDir, 0o755).catch(() => undefined);
    await worker?.stop();
  });

  it('stores move and delete for a connected drop card on a writable folder, and keep', async () => {
    for (const after_import of ['move', 'delete', 'keep']) {
      const res = await patch('drop-phone', { after_import });
      expect(res.status, await res.clone().text()).toBe(200);
      expect(JSON.parse((await json<VolumeRow>(res)).rules ?? 'null')).toEqual({ after_import });
    }
  });

  it('refuses a rule for a card that is not a drop card', async () => {
    const res = await patch('fake-cam', { after_import: 'move' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ errors: [{ path: 'rules', message: 'After import applies to drop folder cards only' }] });
    expect(worker.db.select().from(volumes).where(eq(volumes.id, 'fake-cam')).get()?.rules).toBeNull();
  });

  it('accepts move for a drop card that is not connected: the folder is checked when the card next appears', async () => {
    const res = await patch('drop-gone', { after_import: 'delete' });
    expect(res.status).toBe(200);
  });

  // A permission bit means nothing to root or on Windows; the Linux lane runs these as the unprivileged user.
  describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('on a read-only drop folder (POSIX only: the check reads mode bits, which Windows folders do not have, and root ignores them)', () => {
    beforeAll(async () => {
      await chmod(dropDir, 0o555);
    });

    afterAll(async () => {
      await chmod(dropDir, 0o755);
    });

    it.each(['move', 'delete'])('refuses %s with the same text as the instance, naming rules', async (after_import) => {
      const res = await patch('drop-phone', { after_import });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        errors: [{ path: 'rules', message: 'The drop folder is read-only; mount it read-write, or keep "after import" at keep' }],
      });
    });

    it('still accepts keep, and a rename that leaves a stored move alone', async () => {
      expect((await patch('drop-phone', { after_import: 'keep' })).status).toBe(200);
      worker.db.update(volumes).set({ rules: JSON.stringify({ after_import: 'move' }) }).where(eq(volumes.id, 'drop-phone')).run();
      expect((await send(worker, 'PATCH', '/volumes/drop-phone', { nickname: 'Phone' })).status).toBe(200);
    });
  });
});

describe('POST /devices/:id/unmount follows the source\'s capabilities', () => {
  let scratch: string;
  let worker: TestWorker | undefined;

  beforeEach(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), 'aim-unmount-'));
    await mkdir(path.join(scratch, 'card'), { recursive: true });
  });
  afterEach(async () => {
    await worker?.stop();
    worker = undefined;
    await rm(scratch, { recursive: true, force: true });
  });

  const NONE = { mounts: false, camera: false, cameraFolders: false, removable: false };

  /** A worker whose only source reports one card `ID`, declared as `capabilities` say; auto-import off, so the card waits. */
  async function withSource(kind: string, capabilities: typeof NONE): Promise<void> {
    const source: Source = {
      kind,
      poll: async () => [{ id: 'x-1', sourceKind: kind, sourceInstance: kind, label: 'one' }],
      open: async (dev) => new DirSession(dev.id, path.join(scratch, 'card'), async () => {}),
    };
    worker = await startWorker({ sources: [declared(source, { capabilities })], env: { AIM_AUTO_IMPORT: '0' } });
    await worker.waitFor((s) => deviceIn(s, 'x-1')?.state === 'waiting');
  }

  it('refuses a card whose source is not removable, whatever its kind', async () => {
    await withSource('fake', NONE);
    const res = await worker!.post('/devices/x-1/unmount');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Nothing to unmount' });
    expect(deviceIn(await stateOf(worker!), 'x-1')?.message).not.toBe('Unmounted');
  });

  it('refuses a drop-in\'s card with removable false', async () => {
    await withSource('weird', { ...NONE, mounts: true });
    expect((await worker!.post('/devices/x-1/unmount')).status).toBe(409);
  });

  it('allows a drop-in\'s card with removable true', async () => {
    await withSource('weird', { ...NONE, removable: true });
    expect((await worker!.post('/devices/x-1/unmount')).status).toBe(204);
  });

  it('allows a card reader', async () => {
    await withSource('block', { mounts: true, camera: false, cameraFolders: false, removable: true });
    expect((await worker!.post('/devices/x-1/unmount')).status).toBe(204);
  });

  it('allows a camera', async () => {
    await withSource('ptp', { mounts: false, camera: true, cameraFolders: false, removable: true });
    expect((await worker!.post('/devices/x-1/unmount')).status).toBe(204);
    expect(deviceIn(await stateOf(worker!), 'x-1')).toMatchObject({ state: 'done', message: 'Unmounted' });
  });

  it('refuses a waiting upload card (an upload has no Unmount)', async () => {
    worker = await startWorker({ sources: [], env: { AIM_AUTO_IMPORT: '0' } });
    const id = uploadVolumeId('e'.repeat(32));
    const upload = worker.sources.entries().at(-1)!;
    worker.devices.attach({ id, sourceKind: 'upload', sourceInstance: 'upload', label: 'iPhone', model: 'Upload', fstype: 'upload' }, upload, 'Upload');
    expect(deviceIn(await stateOf(worker), id)?.state).toBe('waiting');
    const res = await worker.post(`/devices/${encodeURIComponent(id)}/unmount`);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Nothing to unmount' });
    expect(deviceIn(await stateOf(worker), id)).toMatchObject({ state: 'waiting', message: 'Upload' });
  });
});

describe('Unmount and the commands of a card whose source can eject', { timeout: 30_000 }, () => { // whole-worker imports with a real exiftool under the lane's load (2.0 s measured)
  let scratch: string;
  let worker: TestWorker | undefined;
  /** What the stand-in volume does: the card is listed until it is ejected, the way Windows drops a volume's letter. */
  let listed: boolean;
  let ejectAnswer: EjectResult;
  /** While set, the stand-in's eject waits for it, and `ejectAsked` says it was asked. */
  let holdEject: Promise<void> | undefined;
  let ejectAsked: () => void;
  let asked: Promise<void>;

  const ID = 'E1E1-0001';
  const CAPS = { mounts: false, camera: false, cameraFolders: true, removable: true };

  beforeEach(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), 'aim-eject-'));
    await writeFiveCard(path.join(scratch, 'card'));
    listed = true;
    ejectAnswer = { ejected: true };
    holdEject = undefined;
    asked = new Promise<void>((resolve) => {
      ejectAsked = resolve;
    });
  });
  afterEach(async () => {
    await worker?.stop();
    worker = undefined;
    await rm(scratch, { recursive: true, force: true });
  });

  /** A worker whose only source is an ejecting reader with one card, auto-import off so the card waits, and the `broken` destination. */
  async function withEjectingReader(): Promise<TestWorker> {
    const source: Source = {
      kind: 'volumes',
      poll: async () => (listed ? [{ id: ID, sourceKind: 'volumes', sourceInstance: 'volumes', devPath: 'volume:E', label: 'one' }] : []),
      open: async (dev) => new DirSession(dev.id, path.join(scratch, 'card'), async () => {}),
      eject: async () => {
        ejectAsked();
        await holdEject;
        const answer = ejectAnswer;
        if (answer.ejected) listed = false;
        return answer;
      },
    };
    const started = await startWorker({ sources: [declared(source, { capabilities: CAPS })], env: { AIM_AUTO_IMPORT: '0' } });
    worker = started;
    started.plugins.register(broken);
    configure(started, { general: { auto_import: false }, exporters: [{ id: 'broken', type: 'broken', name: 'Broken', order: 0, enabled: true, config: {} }] });
    await started.waitFor((s) => deviceIn(s, ID)?.state === 'waiting');
    return started;
  }

  it('answers 204 and shows the card ejected, which stays after the polls that list nothing', async () => {
    const w = await withEjectingReader();
    expect((await w.post(`/devices/${ID}/unmount`)).status).toBe(204);
    expect(deviceIn(await stateOf(w), ID)).toMatchObject({ state: 'ejected', ejects: true });
    await w.devices.pollNow();
    await w.devices.pollNow();
    expect(deviceIn(await stateOf(w), ID)).toMatchObject({ state: 'ejected' });
  });

  it('answers 204 for a refusal too, and the card keeps its state with the message', async () => {
    const w = await withEjectingReader();
    ejectAnswer = { ejected: false, reason: 'in_use', message: EJECT_IN_USE_MESSAGE };
    expect((await w.post(`/devices/${ID}/unmount`)).status).toBe(204);
    expect(deviceIn(await stateOf(w), ID)).toMatchObject({ state: 'waiting', message: EJECT_IN_USE_MESSAGE });
  });

  it('answers 409 to an Import and to a retry while the card is being ejected, leaves its state, and the refusal then decides the row', async () => {
    const w = await withEjectingReader();
    const started = await w.post(`/devices/${ID}/import`, { exporters: ['broken'] });
    const { job_id: jobId } = await json<{ job_id: number }>(started);
    await jobEnds(w, jobId, 'failed');
    let release: () => void = () => undefined;
    holdEject = new Promise<void>((resolve) => {
      release = resolve;
    });
    ejectAnswer = { ejected: false, reason: 'in_use', message: EJECT_IN_USE_MESSAGE };
    const unmounting = w.post(`/devices/${ID}/unmount`);
    await asked;
    for (const refused of [await w.post(`/devices/${ID}/import`, {}), await w.post(`/jobs/${jobId}/retry`), await w.post(`/devices/${ID}/unmount`)]) {
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: 'Unmount in progress' });
    }
    expect(deviceIn(await stateOf(w), ID)?.state).toBe('error');
    release();
    expect((await unmounting).status).toBe(204);
    expect(deviceIn(await stateOf(w), ID)).toMatchObject({ state: 'error', message: EJECT_IN_USE_MESSAGE });
    expect(jobsOfVolume(w, ID)).toHaveLength(1);
  });

  it('answers 409 to a second Unmount, to an Import and to a retry of the card\'s failed job: an ejected card starts nothing', async () => {
    const w = await withEjectingReader();
    const started = await w.post(`/devices/${ID}/import`, { exporters: ['broken'] });
    expect(started.status).toBe(202);
    const { job_id: jobId } = await json<{ job_id: number }>(started);
    await jobEnds(w, jobId, 'failed');
    expect((await w.post(`/devices/${ID}/unmount`)).status).toBe(204);
    expect(deviceIn(await stateOf(w), ID)?.state).toBe('ejected');

    const again = await w.post(`/devices/${ID}/unmount`);
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'This card was ejected' });
    const imported = await w.post(`/devices/${ID}/import`, {});
    expect(imported.status).toBe(409);
    expect(await imported.json()).toEqual({ error: 'This card was ejected' });
    const retried = await w.post(`/jobs/${jobId}/retry`);
    expect(retried.status).toBe(409);
    expect(await retried.json()).toEqual({ error: 'Card not connected' });
    expect(jobsOfVolume(w, ID)).toHaveLength(1);
  });
});

describe('settings reload and POST /test/reset', { timeout: 15_000 }, () => { // a whole-worker import with a real exiftool under the lane's load (0.6 s measured)
  let scratch: string;
  let worker: TestWorker;

  beforeAll(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), 'aim-reset-'));
    await writeCards(path.join(scratch, 'cards'), ['one', 'two']);
    worker = await startWorker({
      env: { AIM_TEST_HOOKS: '1', AIM_TEST_CARDS: path.join(scratch, 'cards'), AIM_AUTO_IMPORT: '0' },
    });
    worker.plugins.register(gated);
  }, 60_000);

  afterAll(async () => {
    gateOpen = true;
    await worker?.stop();
    gateOpen = false;
    await rm(scratch, { recursive: true, force: true });
  });

  it('starts a card that waits for an exporter once a reload enables one', async () => {
    configure(worker, { general: { auto_import: true } });
    expect(await plug(worker, 'one')).toMatchObject({ message: 'No exporters enabled' });
    configure(worker, {
      general: { auto_import: true },
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', config: { root: path.join(scratch, 'nas') } }],
    });
    const s = await worker.waitFor((st) => deviceIn(st, 'fake-one')?.state === 'done', 15_000);
    const jobId = deviceIn(s, 'fake-one')?.jobId;
    const row = worker.db.select().from(jobs).where(eq(jobs.volume_id, 'fake-one')).get();
    expect(row).toMatchObject({ trigger: 'auto', status: 'success' });
    expect(jobId).toBeUndefined();
  });

  it('fails running jobs, removes every card and row, re-seeds settings from env and empties thumbs/ and work/', async () => {
    configure(worker, {
      general: { auto_import: true },
      exporters: [{ id: 'gate', type: 'gated', name: 'Gate', config: {} }],
    });
    await worker.post('/test/plug', { name: 'two' });
    await worker.waitFor((s) => s.jobs.some((j) => j.volume_id === 'fake-two' && j.phase === 'uploading'));
    for (const dir of ['thumbs', 'work']) {
      await mkdir(path.join(worker.configDir, dir, '1'), { recursive: true });
      await writeFile(path.join(worker.configDir, dir, '1', 'x'), 'x');
    }

    worker.db.insert(importedFileExporters).values({ volume_id: 'fake-two', relpath: 'DCIM/a.jpg', size: 1, mtime: 2, exporter_id: 'gate' }).run();
    worker.db.insert(notifications).values({ ts: '2026-11-06T10:00:00.000Z', event: 'job.finished', level: 'info', title: 'Card A imported', body: '' }).run();
    worker.db.insert(notificationLog).values({ ts: '2026-11-06T10:00:00.000Z', notifier_id: 'phone', event: 'job.finished', ok: 1, notification_id: 1 }).run();

    const res = await worker.post('/test/reset');
    expect(res.status).toBe(204);
    for (const table of [jobs, jobFiles, exportResults, jobLog, importedFiles, importedFileExporters, notifications, notificationLog, volumes]) {
      expect(worker.db.select().from(table).all()).toEqual([]);
    }
    expect(worker.settings.get()).toMatchObject({ general: { auto_import: false }, exporters: [] });
    const stored = worker.db.select().from(settings).all();
    expect(stored).toHaveLength(1);
    expect(JSON.parse(stored[0]?.value ?? '{}')).toMatchObject({ general: { auto_import: false }, exporters: [] });
    expect(await readdir(worker.fakeDir)).toEqual([]);
    expect(await readdir(path.join(worker.configDir, 'thumbs'))).toEqual([]);
    expect(await readdir(path.join(worker.configDir, 'work'))).toEqual([]);
    expect(await stateOf(worker)).toMatchObject({ devices: [], jobs: [], queue: [] });
  });
});

describe('upload commands', { timeout: 15_000 }, () => { // whole-worker imports with a real exiftool under the lane's load (1.0 s measured)
  /** One sending browser per test, so no test sees another's card, job or history. */
  const BROWSERS = {
    check: 'f'.repeat(32),
    create: 'a'.repeat(32),
    twice: 'b'.repeat(32),
    space: 'c'.repeat(32),
    rollback: 'd'.repeat(32),
    first: 'e'.repeat(32),
    queued: '0'.repeat(32),
    scanning: '3'.repeat(32),
    named: '4'.repeat(32),
    ignored: '5'.repeat(32),
    concurrent: '6'.repeat(32),
    giveup: '8'.repeat(32),
    rules: '7'.repeat(32),
  };
  let scratch: string;
  /** A folder of this test's own: its destinations live here, so no test finds another's copies. */
  let roots: string;
  let worker: TestWorker;
  /** The `five` card's photos as a browser hashes them, and their bytes. */
  let files: ManifestFile[];
  let bytes: Buffer[];
  let total: number;

  const nameOf = (browser: string): string => `Browser ${browser.slice(0, 4)}`;
  const manifestOf = (browser: string, exporters?: string[]) => ({ card: { id: browser, name: nameOf(browser) }, exporters, files });
  const volumeOf = (id: string): VolumeRow | undefined => worker.db.select().from(volumes).where(eq(volumes.id, id)).get();

  /** POSTs the browser's manifest and returns the new job's id. */
  async function createUpload(browser: string): Promise<number> {
    const res = await worker.post('/uploads', manifestOf(browser));
    expect(res.status, await res.clone().text()).toBe(202);
    return (await json<{ job_id: number }>(res)).job_id;
  }

  async function offsetsOf(jobId: number): Promise<UploadOffsets> {
    return json<UploadOffsets>(worker.get(`/uploads/${jobId}`));
  }

  /** The browser's "done": the files not sent are not received, and the job goes on and ends. */
  async function finishUpload(jobId: number): Promise<JobRow> {
    expect((await worker.post(`/uploads/${jobId}/finish`)).status).toBe(204);
    const ended = (s: StateSnapshot) => !s.jobs.some((j) => j.id === jobId) && !s.queue.includes(jobId);
    await worker.waitFor((s) => ended(s) && !['queued', 'running'].includes(jobOf(worker, jobId)?.status ?? 'queued'), 15_000);
    return jobOf(worker, jobId)!;
  }

  beforeAll(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), 'aim-upload-commands-'));
    const card = path.join(scratch, 'card');
    await writeFiveCard(card);
    const paths = NAMES.map((name) => path.join(card, ...DCIM.split('/'), name));
    bytes = await Promise.all(paths.map((p) => readFile(p)));
    const hashes = await Promise.all(paths.map((p) => hashFile(p)));
    files = NAMES.map((name, n) => ({ n, relpath: `${DCIM}/${name}`, size: bytes[n]!.length, mtime: MTIME + n * 1000, xxh128: hashes[n]!.xxh128 }));
    total = files.reduce((sum, f) => sum + f.size, 0);
  }, 60_000);

  // A worker of its own for each test: no job, card, history or queue place carries over from another.
  beforeEach(async () => {
    roots = await mkdtemp(path.join(scratch, 'run-'));
    worker = await startWorker({ sources: [], env: { AIM_AUTO_IMPORT: '0' } });
    configure(worker, {
      // One job at a time: an upload behind a receiving one stays queued.
      general: { auto_import: false, max_concurrent_jobs: 1 },
      exporters: [
        { id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: { root: path.join(roots, 'nas') } },
        { id: 'usb', type: 'folder', name: 'USB', order: 1, enabled: true, config: { root: path.join(roots, 'usb') } },
      ],
    });
  }, 60_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    await worker?.stop();
    await rm(roots, { recursive: true, force: true });
  });

  afterAll(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  it('POST /uploads/check classifies the manifest and creates nothing: no job, no card, no device', async () => {
    const volumeId = uploadVolumeId(BROWSERS.check);
    const res = await worker.post('/uploads/check', manifestOf(BROWSERS.check, ['usb']));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ send: [0, 1, 2, 3, 4], skipped: [], ignored: [], bytes_to_send: total });

    expect(jobsOfVolume(worker, volumeId)).toEqual([]);
    expect(volumeOf(volumeId)).toBeUndefined();
    expect(deviceIn(await stateOf(worker), volumeId)).toBeUndefined();
    expect(worker.uploads.entries()).toEqual([]);
  });

  it('POST /uploads answers 202 { job_id, send }: the card is importing and its job is queued with the override', async () => {
    const volumeId = uploadVolumeId(BROWSERS.create);
    const res = await worker.post('/uploads', manifestOf(BROWSERS.create, ['usb']));
    expect(res.status).toBe(202);
    const { job_id: jobId, send } = await json<{ job_id: number; send: number[] }>(res);
    expect(send).toEqual([0, 1, 2, 3, 4]);

    expect(jobOf(worker, jobId)).toMatchObject({ volume_id: volumeId, trigger: 'manual', exporters: JSON.stringify(['usb']) });
    expect(deviceIn(await stateOf(worker), volumeId)).toMatchObject({
      state: 'importing',
      jobId,
      sourceKind: 'upload',
      sourceName: 'Upload',
      label: nameOf(BROWSERS.create),
      model: 'Upload',
    });
    expect(volumeOf(volumeId)).toMatchObject({ label: nameOf(BROWSERS.create), model: 'Upload', fstype: 'upload' });
    expect(worker.uploads.entryOf(jobId)).toMatchObject({ volumeId, send: [0, 1, 2, 3, 4], jobId });

    // Nothing was sent: the job goes on without the files and the card leaves with it.
    const ended = await finishUpload(jobId);
    expect(ended).toMatchObject({ status: 'failed', exporters: JSON.stringify(['usb']) });
    expect(deviceIn(await stateOf(worker), volumeId)).toBeUndefined();
  });

  it('refuses a second upload from the same card while the first runs', async () => {
    const volumeId = uploadVolumeId(BROWSERS.twice);
    const jobId = await createUpload(BROWSERS.twice);

    const second = await worker.post('/uploads', manifestOf(BROWSERS.twice));
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: 'An upload from this device is already running' });
    expect(jobsOfVolume(worker, volumeId).map((j) => j.id)).toEqual([jobId]);
    expect(worker.uploads.entries().map((e) => e.jobId)).toEqual([jobId]);
    expect(deviceIn(await stateOf(worker), volumeId)).toMatchObject({ state: 'importing', jobId });

    await finishUpload(jobId);
  });

  it('refuses an upload larger than the work dir’s free space and creates nothing', async () => {
    const volumeId = uploadVolumeId(BROWSERS.space);
    const asked: string[] = [];
    let free = 10;
    const commands = makeCommands({
      db: worker.db,
      devices: worker.devices,
      queue: worker.queue,
      settings: worker.settings,
      plugins: worker.plugins,
      bus: worker.bus,
      configDir: worker.configDir,
      env: {},
      rcd: () => {
        throw new Error('No rclone in this test');
      },
      uploads: worker.uploads,
      uploadSource: new UploadSource(worker.uploads),
      freeBytes: (dir) => {
        asked.push(dir);
        return Promise.resolve(free);
      },
    });

    await expect(commands.createUpload(manifestOf(BROWSERS.space))).rejects.toMatchObject({
      name: 'ConflictError',
      message: `Not enough free space for this upload: need ${formatBytes(total)}, 10 B free`,
    });
    expect(asked).toEqual([path.join(worker.configDir, 'work')]);
    expect(jobsOfVolume(worker, volumeId)).toEqual([]);
    expect(volumeOf(volumeId)).toBeUndefined();
    expect(deviceIn(await stateOf(worker), volumeId)).toBeUndefined();
    expect(worker.uploads.entries()).toEqual([]);

    // Exactly the bytes to send is enough.
    free = total;
    const { job_id: jobId, send } = await commands.createUpload(manifestOf(BROWSERS.space));
    expect(send).toEqual([0, 1, 2, 3, 4]);
    expect(jobOf(worker, jobId)).toMatchObject({ volume_id: volumeId });
    await finishUpload(jobId);
  });

  it('names an existing card by its stored label; the manifest’s name names only a new card', async () => {
    const volumeId = uploadVolumeId(BROWSERS.named);
    const first = await createUpload(BROWSERS.named);
    expect(volumeOf(volumeId)).toMatchObject({ label: nameOf(BROWSERS.named) });
    await finishUpload(first);

    // The same browser, now sending another name (a remembered card the Dashboard could not read).
    const renamed = await worker.post('/uploads', { ...manifestOf(BROWSERS.named), card: { id: BROWSERS.named, name: 'Kitchen iPad' } });
    expect(renamed.status, await renamed.clone().text()).toBe(202);
    const { job_id: second } = await json<{ job_id: number }>(renamed);

    expect(volumeOf(volumeId)).toMatchObject({ label: nameOf(BROWSERS.named) });
    expect(deviceIn(await stateOf(worker), volumeId)).toMatchObject({ jobId: second, label: nameOf(BROWSERS.named) });
    // What the device manager's next poll takes as the row's label.
    const polled = await new UploadSource(worker.uploads).poll();
    expect(polled.find((d) => d.id === volumeId)).toMatchObject({ label: nameOf(BROWSERS.named) });
    expect(worker.uploads.entryOf(second)?.manifest.card).toEqual({ id: BROWSERS.named, name: nameOf(BROWSERS.named) });
    await finishUpload(second);
  });

  it('refuses the check and the create for an ignored card, creating nothing', async () => {
    const volumeId = uploadVolumeId(BROWSERS.ignored);
    worker.db.insert(volumes).values({ id: volumeId, label: nameOf(BROWSERS.ignored), model: 'Upload', fstype: 'upload', ignored: 1 }).run();
    const refusal = { error: 'This device is ignored. Un-ignore it on Cards.' };

    const check = await worker.post('/uploads/check', manifestOf(BROWSERS.ignored));
    expect(check.status).toBe(409);
    expect(await check.json()).toEqual(refusal);
    const create = await worker.post('/uploads', manifestOf(BROWSERS.ignored));
    expect(create.status).toBe(409);
    expect(await create.json()).toEqual(refusal);

    expect(jobsOfVolume(worker, volumeId)).toEqual([]);
    expect(deviceIn(await stateOf(worker), volumeId)).toBeUndefined();
    expect(worker.uploads.entries()).toEqual([]);
    expect(volumeOf(volumeId)).toMatchObject({ ignored: 1 });
  });

  it('lets two creates for one card started together make one job, the other refused', async () => {
    const volumeId = uploadVolumeId(BROWSERS.concurrent);
    const [one, two] = await Promise.all([worker.post('/uploads', manifestOf(BROWSERS.concurrent)), worker.post('/uploads', manifestOf(BROWSERS.concurrent))]);

    // Both pass the free-space wait before either registers: the registry's refusal decides, and takes nothing of the winner's back.
    expect([one.status, two.status].toSorted((x, y) => x - y)).toEqual([202, 409]);
    const refused = one.status === 409 ? one : two;
    const created = one.status === 202 ? one : two;
    expect(await refused.json()).toEqual({ error: 'An upload from this device is already running' });
    const { job_id: jobId } = await json<{ job_id: number }>(created);
    expect(jobsOfVolume(worker, volumeId).map((j) => j.id)).toEqual([jobId]);
    expect(worker.uploads.entries().map((e) => e.jobId)).toEqual([jobId]);
    expect(deviceIn(await stateOf(worker), volumeId)).toMatchObject({ state: 'importing', jobId });

    await finishUpload(jobId);
  });

  it('stores the line for files the browser never sent in the job_log table, not only on the event stream', async () => {
    const jobId = await createUpload(BROWSERS.giveup);
    await vi.waitFor(async () => expect((await offsetsOf(jobId)).phase).toBe('receiving'), { timeout: 10_000, interval: 50 });

    // The patience window ends (its real timer is 30 minutes; registry.test.ts:239-325 drives that timer with a fake clock):
    // here the registry the worker built, with its real job log, is made to give up, which is what only this wiring test can see.
    const held = worker.uploads as unknown as { byJob: Map<number, { giveUp(): void }> };
    held.byJob.get(jobId)!.giveUp();

    await finishUpload(jobId);
    const rows = worker.db.select().from(jobLog).where(eq(jobLog.job_id, jobId)).all();
    expect(rows.filter((r) => r.line?.startsWith('No chunk for '))).toEqual([
      expect.objectContaining({ level: 'warn', line: 'No chunk for 30 min; going on without the files not received' }),
    ]);
  });

  describe("the card's own rules in the check", () => {
    const setRules = (browser: string, rules: unknown): void => {
      worker.db
        .insert(volumes)
        .values({ id: uploadVolumeId(browser), label: nameOf(browser), model: 'Upload', fstype: 'upload', rules: JSON.stringify(rules) })
        .run();
    };

    it("reads the card's extensions rule: a list that names no photo type sends nothing", async () => {
      setRules(BROWSERS.rules, { extensions: 'png' });
      const res = await worker.post('/uploads/check', manifestOf(BROWSERS.rules));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        send: [],
        skipped: [],
        ignored: files.map((f) => ({ n: f.n, reason: 'file_type' })),
        bytes_to_send: 0,
      });
    });

    it("reads the card's exporters rule: a file the card's own destinations have is skipped, one they lack is sent", async () => {
      const volumeId = uploadVolumeId(BROWSERS.rules);
      setRules(BROWSERS.rules, { exporters: ['nas'] });
      // The first photo is imported to the NAS only.
      const first = files[0]!;
      const key = { volume_id: volumeId, relpath: first.relpath, size: first.size, mtime: first.mtime };
      worker.db.insert(jobs).values({ id: 90, volume_id: volumeId, status: 'success' }).run();
      worker.db.insert(jobFiles).values({ job_id: 90, relpath: key.relpath, size: key.size, mtime: key.mtime, checksum: first.xxh128, status: 'imported' }).run();
      worker.db.insert(importedFiles).values({ ...key, job_id: 90 }).run();
      worker.db.insert(importedFileExporters).values({ ...key, exporter_id: 'nas', job_id: 90 }).run();

      const check = await json<UploadCheck>(worker.post('/uploads/check', manifestOf(BROWSERS.rules)));
      expect(check.skipped).toEqual([{ n: 0, job_id: 90 }]);
      expect(check.send).toEqual([1, 2, 3, 4]);

      // Without the rule the card also owes the USB drive that photo, so it is sent again.
      worker.db.update(volumes).set({ rules: null }).where(eq(volumes.id, volumeId)).run();
      const plain = await json<UploadCheck>(worker.post('/uploads/check', manifestOf(BROWSERS.rules)));
      expect(plain.send).toEqual([0, 1, 2, 3, 4]);
    });
  });

  it('takes the card and the registry entry back when the job cannot be queued', async () => {
    const volumeId = uploadVolumeId(BROWSERS.rollback);
    vi.spyOn(worker.queue, 'enqueue').mockRejectedValueOnce(new ConflictError('Worker is stopping'));

    const refused = await worker.post('/uploads', manifestOf(BROWSERS.rollback));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'Worker is stopping' });
    expect(deviceIn(await stateOf(worker), volumeId)).toBeUndefined();
    expect(worker.uploads.entries()).toEqual([]);
    expect(jobsOfVolume(worker, volumeId)).toEqual([]);

    // Nothing is left behind to block the next try.
    const jobId = await createUpload(BROWSERS.rollback);
    expect(deviceIn(await stateOf(worker), volumeId)).toMatchObject({ state: 'importing', jobId });
    await finishUpload(jobId);
  });

  it('answers a chunk for a queued upload 409 with queued: true, and takes it once the job receives', async () => {
    const running = await createUpload(BROWSERS.first);
    await vi.waitFor(async () => expect((await offsetsOf(running)).phase).toBe('receiving'), { timeout: 10_000, interval: 50 });
    const queued = await createUpload(BROWSERS.queued);
    expect(await offsetsOf(queued)).toMatchObject({ status: 'queued', files: files.map((f) => ({ n: f.n, offset: 0, done: false })) });

    const range = { 'Content-Range': `bytes 0-${files[0]!.size - 1}/${files[0]!.size}` };
    const early = await worker.put(`/uploads/${queued}/files/0`, bytes[0]!, range);
    expect(early.status).toBe(409);
    expect(await early.json()).toEqual({ error: 'Upload is not receiving', queued: true });

    expect((await finishUpload(running)).status).toBe('failed');
    await vi.waitFor(async () => expect((await offsetsOf(queued)).phase).toBe('receiving'), { timeout: 10_000, interval: 50 });
    const chunk = await worker.put(`/uploads/${queued}/files/0`, bytes[0]!, range);
    expect(chunk.status).toBe(200);
    expect(await chunk.json()).toEqual({ offset: files[0]!.size, done: true });
    // One photo arrived and was exported; the other four were never sent.
    expect(await finishUpload(queued)).toMatchObject({ status: 'partial', files_done: 1, files_failed: 4 });
  });

  it('answers a chunk while the job is still scanning 409 with queued: true', async () => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const list = UploadSession.prototype.list;
    // The scan reads the listing only once the gate opens, so the job stays in `scanning`.
    vi.spyOn(UploadSession.prototype, 'list').mockImplementation(function (this: UploadSession) {
      return afterGate(gate, list.call(this));
    });
    const jobId = await createUpload(BROWSERS.scanning);
    await vi.waitFor(async () => expect(await offsetsOf(jobId)).toMatchObject({ status: 'running', phase: 'scanning' }), {
      timeout: 10_000,
      interval: 50,
    });

    const range = { 'Content-Range': `bytes 0-${files[0]!.size - 1}/${files[0]!.size}` };
    const early = await worker.put(`/uploads/${jobId}/files/0`, bytes[0]!, range);
    expect(early.status).toBe(409);
    expect(await early.json()).toEqual({ error: 'Upload is not receiving', queued: true });

    release();
    await vi.waitFor(async () => expect((await offsetsOf(jobId)).phase).toBe('receiving'), { timeout: 10_000, interval: 50 });
    const chunk = await worker.put(`/uploads/${jobId}/files/0`, bytes[0]!, range);
    expect(await chunk.json()).toEqual({ offset: files[0]!.size, done: true });
    // The photo landed; four never came.
    expect(await finishUpload(jobId)).toMatchObject({ status: 'partial', files_failed: 4 });
  });
});

/** `items`, once `gate` has opened. */
async function* afterGate<T>(gate: Promise<void>, items: AsyncIterable<T>): AsyncGenerator<T> {
  await gate;
  yield* items;
}

describe('POST /settings/missing-paths', { timeout: 20_000 }, () => {
  type Missing = Array<{ list: string; id: string; field: string; path: string }>;
  let scratch: string;
  let configDir: string;
  let worker: TestWorker;

  beforeAll(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), 'aim-missing-'));
    configDir = path.join(scratch, 'config');
    await mkdir(path.join(configDir, 'scripts'), { recursive: true });
    // The scripts folder is the config folder's, read from the environment as the Script exporter reads it.
    worker = await startWorker({ configDir, env: { AIM_CONFIG_DIR: configDir } });
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await rm(scratch, { recursive: true, force: true });
  });

  const missingIn = async (doc: Record<string, unknown>, only?: Array<{ list: string; id: string }>): Promise<Missing> => {
    const res = await worker.post('/settings/missing-paths', { settings: { version: 1, ...doc }, ...(only === undefined ? {} : { only }) });
    expect(res.status, await res.clone().text()).toBe(200);
    return ((await res.json()) as { missing: Missing }).missing;
  };
  const instance = (id: string, type: string, config: Record<string, unknown>) => ({ id, type, name: id, config });

  it('reports a Folder exporter whose root is missing, and not one whose root exists', async () => {
    const here = path.join(scratch, 'here');
    const gone = path.join(scratch, 'gone');
    await mkdir(here);
    const missing = await missingIn({ exporters: [instance('present', 'folder', { root: here }), instance('absent', 'folder', { root: gone })] });
    expect(missing).toEqual([{ list: 'exporters', id: 'absent', field: 'root', path: gone }]);
  });

  it('reports each marked field of an instance on its own, and never an empty or unset one', async () => {
    const videos = path.join(scratch, 'videos-gone');
    const missing = await missingIn({ exporters: [instance('nas', 'folder', { root: scratch, videos_root: videos, audio_root: '' })] });
    expect(missing).toEqual([{ list: 'exporters', id: 'nas', field: 'videos_root', path: videos }]);
  });

  it('reports a restic folder repository that is missing and never a remote one', async () => {
    const local = path.join(scratch, 'restic-gone');
    const remotes = ['s3:s3.example.com/bucket', 'b2:bucket:path', 'rest:https://host/repo', 'rclone:remote:path', 'sftp:user@host:/srv/repo', 'azure:container:/', 'https://host/path'];
    const exporters = [
      instance('local', 'restic', { repository: local, password: 'pw' }),
      ...remotes.map((repository, i) => instance(`remote${i}`, 'restic', { repository, password: 'pw' })),
    ];
    expect(await missingIn({ exporters })).toEqual([{ list: 'exporters', id: 'local', field: 'repository', path: local }]);
  });

  it('counts a Windows drive path as local', async () => {
    const drive = 'Z:\\no\\such\\place';
    const missing = await missingIn({ exporters: [instance('drive', 'restic', { repository: drive, password: 'pw' })] });
    expect(missing).toEqual([{ list: 'exporters', id: 'drive', field: 'repository', path: drive }]);
  });

  it('reports a script that is not in the scripts folder, with its field, and not one that is', async () => {
    await writeFile(path.join(configDir, 'scripts', 'there.sh'), '#!/bin/sh\n');
    await mkdir(path.join(configDir, 'scripts', 'team'));
    await writeFile(path.join(configDir, 'scripts', 'team', 'deep.sh'), '#!/bin/sh\n');
    const missing = await missingIn({
      exporters: [instance('here', 'script', { script: 'there.sh' }), instance('deep', 'script', { script: 'team/deep.sh' }), instance('gone', 'script', { script: 'gone.sh' })],
    });
    expect(missing).toEqual([{ list: 'exporters', id: 'gone', field: 'script', path: 'gone.sh' }]);
  });

  it('does not report a script the type itself refuses by its place: an absolute path or one with ..', async () => {
    const missing = await missingIn({
      exporters: [instance('abs', 'script', { script: path.join(scratch, 'nowhere.sh') }), instance('up', 'script', { script: '../up.sh' })],
    });
    expect(missing).toEqual([]);
  });

  it('walks every list: a transform folder, a transform file and a drop folder, in list order', async () => {
    const tracks = path.join(scratch, 'tracks-gone');
    const lut = path.join(scratch, 'gone.cube');
    const drop = path.join(scratch, 'drop-gone');
    const missing = await missingIn({
      transforms: [instance('stamp', 'metadata', { gpx_dir: tracks }), instance('video', 'video', { lut })],
      sources: [instance('watch', 'drop', { dir: drop })],
    });
    expect(missing).toEqual([
      { list: 'transforms', id: 'stamp', field: 'gpx_dir', path: tracks },
      { list: 'transforms', id: 'video', field: 'lut', path: lut },
      { list: 'sources', id: 'watch', field: 'dir', path: drop },
    ]);
  });

  it('never looks up or reports a network folder, and looks at the items it is told of and no others', async () => {
    const gone = path.join(scratch, 'only-gone');
    const other = path.join(scratch, 'other-gone');
    const exporters = [
      instance('share', 'folder', { root: '\\\\nas.invalid\\photos' }),
      instance('slashes', 'folder', { root: '//nas.invalid/photos' }),
      instance('wanted', 'folder', { root: gone }),
      instance('mine', 'folder', { root: other }),
    ];
    expect(await missingIn({ exporters })).toEqual([
      { list: 'exporters', id: 'wanted', field: 'root', path: gone },
      { list: 'exporters', id: 'mine', field: 'root', path: other },
    ]);
    expect(await missingIn({ exporters }, [{ list: 'exporters', id: 'share' }, { list: 'exporters', id: 'wanted' }])).toEqual([{ list: 'exporters', id: 'wanted', field: 'root', path: gone }]);
    expect(await missingIn({ exporters }, [])).toEqual([]);
  });

  it('answers 400 for an `only` that is not a list of list and id', async () => {
    const res = await worker.post('/settings/missing-paths', { settings: { version: 1 }, only: [{ list: 'cards', id: 'x' }] });
    expect(res.status).toBe(400);
  });

  it('reports a switched-off instance too, and passes over an instance of a type nobody provides', async () => {
    const gone = path.join(scratch, 'off-gone');
    const missing = await missingIn({
      exporters: [{ ...instance('off', 'folder', { root: gone }), enabled: false }, instance('mystery', 'no-such-type', { root: path.join(scratch, 'x') })],
    });
    expect(missing).toEqual([{ list: 'exporters', id: 'off', field: 'root', path: gone }]);
  });
});
