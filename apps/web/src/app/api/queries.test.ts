import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportResults, jobFiles, jobLog, jobs, migrateDb, notificationLog, notifications, settings, volumes } from '@aim/core/db';
import { AppSettingsSchema, defaultSettings } from '@aim/core/settings';
import { firstMigrations } from '@test/helpers/migrations.ts';
import { getDb, resetDbForTests } from '../../server/db.ts';
import { listNotifications, unreadNotifications } from '../../server/queries.ts';
import { GET as getFile, runtime as fileRuntime } from './jobs/[id]/files/[rowid]/route.ts';
import { GET as getFiles, runtime as filesRuntime } from './jobs/[id]/files/route.ts';
import { GET as getStrip, runtime as stripRuntime } from './jobs/[id]/strip/route.ts';
import { GET as getLog, runtime as logRuntime } from './jobs/[id]/log/route.ts';
import { GET as getJob, runtime as jobRuntime } from './jobs/[id]/route.ts';
import { GET as getJobs, runtime as jobsRuntime } from './jobs/route.ts';
import { GET as getNotifications, runtime as notificationsRuntime } from './notifications/route.ts';
import { GET as getVolumes, runtime as volumesRuntime } from './volumes/route.ts';

let configDir: string;

type Route = typeof getJobs;
const call = (route: Route, url: string, params: Record<string, string> = {}): Promise<Response> =>
  route(new Request(`http://localhost${url}`), { params: Promise.resolve(params) });

beforeEach(async () => {
  configDir = await mkdtemp(path.join(tmpdir(), 'aim-web-queryroutes-'));
  vi.stubEnv('AIM_CONFIG_DIR', configDir);
  resetDbForTests();
  const db = getDb();
  migrateDb(db);
  db.insert(volumes).values({ id: 'v1', label: 'SONY', last_seen: '2026-10-01T00:00:00Z' }).run();
  db.insert(jobs)
    .values({ id: 1, volume_id: 'v1', status: 'success', exporters: JSON.stringify(['nas']), started_at: '2026-10-01T10:00:00Z' })
    .run();
  db.insert(jobFiles)
    .values([
      { id: 10, job_id: 1, relpath: 'DCIM/100MSDCF/A.ARW', size: 1, status: 'imported' },
      { id: 11, job_id: 1, relpath: 'DCIM/100MSDCF/B.ARW', size: 2, status: 'skipped' },
    ])
    .run();
  db.insert(exportResults).values({ job_id: 1, file_rowid: 10, exporter_id: 'nas', status: 'done', location: '/x', verified: 1 }).run();
  db.insert(jobLog)
    .values([
      { job_id: 1, ts: '2026-10-01T10:00:01Z', level: 'info', line: 'first' },
      { job_id: 1, ts: '2026-10-01T10:00:02Z', level: 'warn', line: 'second' },
    ])
    .run();
});

afterEach(async () => {
  resetDbForTests();
  vi.unstubAllEnvs();
  await rm(configDir, { recursive: true, force: true });
});

describe('query routes', () => {
  it('run on the nodejs runtime', () => {
    expect([volumesRuntime, jobsRuntime, jobRuntime, filesRuntime, fileRuntime, logRuntime, notificationsRuntime, stripRuntime]).toEqual(
      Array(8).fill('nodejs'),
    );
  });

  it('answer 401 without a session', async () => {
    const calls = [
      call(getVolumes, '/api/volumes'),
      call(getJobs, '/api/jobs'),
      call(getJob, '/api/jobs/1', { id: '1' }),
      call(getFiles, '/api/jobs/1/files', { id: '1' }),
      call(getFile, '/api/jobs/1/files/10', { id: '1', rowid: '10' }),
      call(getLog, '/api/jobs/1/log', { id: '1' }),
      call(getNotifications, '/api/notifications'),
      call(getStrip, '/api/jobs/1/strip', { id: '1' }),
    ];
    expect((await Promise.all(calls)).map((r) => r.status)).toEqual(Array(8).fill(401));
  });

  describe('with auth off', () => {
    beforeEach(() => {
      vi.stubEnv('AIM_AUTH', 'off');
    });

    it('lists volumes and jobs', async () => {
      const vols = (await (await call(getVolumes, '/api/volumes')).json()) as Array<{ id: string; job_count: number }>;
      expect(vols).toMatchObject([{ id: 'v1', job_count: 1 }]);
      const list = (await (await call(getJobs, '/api/jobs?status=success&per_page=5')).json()) as { total: number; per_page: number };
      expect(list).toMatchObject({ total: 1, per_page: 5 });
      expect((await call(getJobs, '/api/jobs?per_page=0')).status).toBe(400);
    });

    describe('the job page thumbnail strip', () => {
      const strip = async (url: string, id = '1') => {
        const res = await call(getStrip, url, { id });
        return { status: res.status, body: (await res.json()) as { items: Array<{ rowid: number; relpath: string }>; total: number } };
      };

      it('answers a page of tiles after a cursor with the job total', async () => {
        getDb()
          .insert(jobFiles)
          .values(Array.from({ length: 140 }, (_, i) => ({ id: 100 + i, job_id: 1, relpath: `DCIM/IMG_${i}.JPG`, size: i, status: 'imported' })))
          .run();
        const first = await strip('/api/jobs/1/strip?limit=60');
        expect(first.status).toBe(200);
        expect(first.body.total).toBe(142); // rows 10 and 11 from the fixture, and the 140 new ones
        expect(first.body.items.map((f) => f.rowid).slice(0, 3)).toEqual([10, 11, 100]);
        expect(first.body.items).toHaveLength(60);
        const next = await strip(`/api/jobs/1/strip?after=${first.body.items.at(-1)!.rowid}&limit=60`);
        expect(next.body.items[0]).toMatchObject({ rowid: first.body.items.at(-1)!.rowid + 1 });
        expect(next.body.items).toHaveLength(60);
        expect((await strip('/api/jobs/1/strip')).body.items).toHaveLength(60); // the page size by default
      });

      it('is 404 for an unknown job and 400 for a bad cursor or limit', async () => {
        expect((await strip('/api/jobs/9/strip', '9')).status).toBe(404);
        expect((await strip('/api/jobs/x/strip', 'x')).status).toBe(404);
        for (const bad of ['after=-1', 'after=x', 'limit=0', 'limit=201']) {
          expect((await strip(`/api/jobs/1/strip?${bad}`)).status, bad).toBe(400);
        }
      });
    });

    it('reports rules that name a deleted instance or override a key the exporter does not offer', async () => {
      const db = getDb();
      const stored = defaultSettings();
      stored.exporters = [{ id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0, config: { root: '/nas' } }];
      db.insert(settings).values({ key: 'app', value: JSON.stringify(stored) }).run();
      db.insert(volumes)
        .values([
          { id: 'v2', label: 'GOPRO', last_seen: '2026-09-02T00:00:00Z', rules: JSON.stringify({ exporters: ['backup'] }) },
          {
            id: 'v3',
            label: 'DJI',
            last_seen: '2026-09-01T00:00:00Z',
            rules: JSON.stringify({ exporter_overrides: { nas: { folder_template: 'Drone', root: '/elsewhere' } } }),
          },
        ])
        .run();
      const vols = (await (await call(getVolumes, '/api/volumes')).json()) as Array<{ id: string; rules_errors: string[] }>;
      expect(vols.map(({ id, rules_errors }) => ({ id, rules_errors }))).toEqual([
        { id: 'v1', rules_errors: [] },
        { id: 'v2', rules_errors: ['Exporter "backup" no longer exists'] },
        { id: 'v3', rules_errors: ['Override "root" is not allowed for exporter "nas"'] },
      ]);
    });

    it('reads a date-only job filter as a calendar day in TZ', async () => {
      // 20:30 on 27 October in New York, already the 28th in UTC.
      getDb().insert(jobs).values({ id: 2, volume_id: 'v1', status: 'success', started_at: '2026-10-28T00:30:00.000Z' }).run();
      const ids = async (url: string) =>
        ((await (await call(getJobs, url)).json()) as { items: Array<{ id: number }> }).items.map((j) => j.id);
      vi.stubEnv('TZ', 'America/New_York');
      expect(await ids('/api/jobs?from=2026-10-27&to=2026-10-27')).toEqual([2]);
      vi.stubEnv('TZ', '');
      expect(await ids('/api/jobs?from=2026-10-27&to=2026-10-27')).toEqual([]);
      expect(await ids('/api/jobs?from=2026-10-28&to=2026-10-28')).toEqual([2]);
    });

    it('returns a job or 404', async () => {
      const ok = await call(getJob, '/api/jobs/1', { id: '1' });
      expect(await ok.json()).toMatchObject({ id: 1, exporter_summary: [{ exporter_id: 'nas', done: 1 }], files_verified: 1 });
      for (const id of ['99', 'abc', '1.5']) {
        const res = await call(getJob, `/api/jobs/${id}`, { id });
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'Job not found' });
      }
    });

    it('lists files, as a tree, or as a csv attachment', async () => {
      const list = (await (await call(getFiles, '/api/jobs/1/files?per_page=1', { id: '1' })).json()) as Record<string, unknown>;
      expect(list).toMatchObject({ total: 2, page: 1, per_page: 1, counts: { all: 2, imported: 1, skipped: 1 } });
      expect(list.items).toHaveLength(1);

      const tree = await (await call(getFiles, '/api/jobs/1/files?view=tree&per_page=1', { id: '1' })).json();
      expect(tree).toMatchObject({
        tree: { name: '/', count: 2, children: [{ name: 'DCIM', children: [{ name: '100MSDCF', count: 2 }] }] },
        counts: { all: 2 },
      });

      const csv = await call(getFiles, '/api/jobs/1/files?format=csv&per_page=1', { id: '1' });
      expect(csv.status).toBe(200);
      expect(csv.headers.get('content-type')).toBe('text/csv; charset=utf-8');
      expect(csv.headers.get('content-disposition')).toBe('attachment; filename="job-1-files.csv"');
      const lines = (await csv.text()).split('\r\n');
      expect(lines[0]).toBe('relpath,size,status,reason,taken_at,camera,checksum,variant,nas_status,nas_location');
      expect(lines).toHaveLength(4);

      expect((await call(getFiles, '/api/jobs/99/files', { id: '99' })).status).toBe(404);
    });

    it('answers the page holding the file `around` names, ignoring `page`; page 1 for a file the list leaves out', async () => {
      const db = getDb();
      db.insert(jobs).values({ id: 2, volume_id: 'v1', status: 'success', started_at: '2026-10-02T10:00:00Z' }).run();
      // Rowid order is not relpath order: 21 (A), 22 (B), then 20 (C).
      db.insert(jobFiles)
        .values([
          { id: 20, job_id: 2, relpath: 'DCIM/C.JPG', size: 1, status: 'imported' },
          { id: 21, job_id: 2, relpath: 'DCIM/A.JPG', size: 1, status: 'imported' },
          { id: 22, job_id: 2, relpath: 'DCIM/B.JPG', size: 1, status: 'skipped' },
        ])
        .run();
      type Body = { items: Array<{ id: number }>; total: number; page: number; per_page: number };
      const files = async (query: string): Promise<Body> =>
        (await (await call(getFiles, `/api/jobs/2/files?${query}`, { id: '2' })).json()) as Body;

      const held = await files('around=20&per_page=1&page=1');
      expect(held).toMatchObject({ total: 3, page: 3, per_page: 1 });
      expect(held.items.map((f) => f.id)).toEqual([20]);
      // An unknown rowid, or one the status filter leaves out, answers the first page.
      expect(await files('around=999&per_page=1&page=2')).toMatchObject({ items: [{ id: 21 }], page: 1 });
      expect(await files('around=20&per_page=1&status=skipped')).toMatchObject({ items: [{ id: 22 }], total: 1, page: 1 });
    });

    it('filters the tree and the csv like the list, and counts the whole job', async () => {
      const tree = await (await call(getFiles, '/api/jobs/1/files?view=tree&status=skipped', { id: '1' })).json();
      expect(tree).toEqual({
        tree: { name: '/', count: 1, skipped: 1, children: [{ name: 'DCIM', count: 1, skipped: 1, children: [{ name: '100MSDCF', count: 1, skipped: 1 }] }] },
        counts: { all: 2, pending: 0, imported: 1, partial: 0, failed: 0, skipped: 1, ignored: 0, cancelled: 0 },
      });
      const csv = await (await call(getFiles, '/api/jobs/1/files?format=csv&q=A.ARW', { id: '1' })).text();
      expect(csv.split('\r\n')).toEqual([
        'relpath,size,status,reason,taken_at,camera,checksum,variant,nas_status,nas_location',
        'DCIM/100MSDCF/A.ARW,1,imported,,,,,,done,/x',
        '',
      ]);
    });

    it('answers the unfiltered tree with every folder and how many of its files are skipped: the server hides nothing', async () => {
      const body = (await (await call(getFiles, '/api/jobs/1/files?view=tree', { id: '1' })).json()) as { tree: unknown };
      expect(body.tree).toEqual({
        name: '/',
        count: 2,
        skipped: 1,
        children: [{ name: 'DCIM', count: 2, skipped: 1, children: [{ name: '100MSDCF', count: 2, skipped: 1 }] }],
      });
    });

    it("reads the csv's locations by the exporter types in the job's snapshot: an rclone remote is no variant", async () => {
      const db = getDb();
      const snapshot = { exporters: [{ id: 'b2', type: 'rclone', name: 'B2', config: { remote: 'b2' } }] };
      db.insert(jobs)
        .values({ id: 2, volume_id: 'v1', status: 'success', exporters: JSON.stringify(['b2']), settings_snapshot: JSON.stringify(snapshot) })
        .run();
      db.insert(jobFiles).values({ id: 20, job_id: 2, relpath: 'DCIM/C.MOV', size: 3, status: 'imported' }).run();
      db.insert(exportResults)
        .values([
          { job_id: 2, file_rowid: 20, exporter_id: 'b2', status: 'done', location: 'b2:photos/C.MOV', verified: 1 },
          { job_id: 2, file_rowid: 20, exporter_id: 'b2', status: 'done', location: 'proxy:b2:photos/proxy/C.mp4', verified: 1 },
        ])
        .run();
      const csv = await (await call(getFiles, '/api/jobs/2/files?format=csv', { id: '2' })).text();
      expect(csv.split('\r\n')).toEqual([
        'relpath,size,status,reason,taken_at,camera,checksum,variant,b2_status,b2_location',
        'DCIM/C.MOV,3,imported,,,,,,done,b2:photos/C.MOV',
        'DCIM/C.MOV,3,imported,,,,,proxy,done,b2:photos/proxy/C.mp4',
        '',
      ]);
    });

    it('says a file has a thumbnail with 1, whether it is in the job folder (1) or the store (a size)', async () => {
      getDb().insert(jobFiles).values({ id: 12, job_id: 1, relpath: 'DCIM/100MSDCF/C.ARW', size: 3, status: 'imported', thumb: 160, checksum: 'ab0123456789abcdef0123456789abcd' }).run();
      getDb().insert(jobFiles).values({ id: 13, job_id: 1, relpath: 'DCIM/100MSDCF/D.ARW', size: 4, status: 'imported', thumb: 1 }).run();
      const one = (await (await call(getFile, '/api/jobs/1/files/12', { id: '1', rowid: '12' })).json()) as { thumb: number };
      expect(one.thumb).toBe(1);
      const list = (await (await call(getFiles, '/api/jobs/1/files', { id: '1' })).json()) as { items: Array<{ id: number; thumb: number | null }> };
      expect(list.items.map((f) => [f.id, f.thumb])).toEqual([
        [10, 0],
        [11, 0],
        [12, 1],
        [13, 1],
      ]);
    });

    it('returns one file or 404', async () => {
      const ok = await call(getFile, '/api/jobs/1/files/10', { id: '1', rowid: '10' });
      expect(await ok.json()).toMatchObject({ id: 10, results: [{ exporter_id: 'nas' }] });
      const missing = await call(getFile, '/api/jobs/1/files/99', { id: '1', rowid: '99' });
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ error: 'File not found' });
    });

    it('answers 404 for the log of an unknown or malformed job id', async () => {
      for (const id of ['99', 'abc']) {
        for (const query of ['', '?format=text']) {
          const res = await call(getLog, `/api/jobs/${id}/log${query}`, { id });
          expect(res.status).toBe(404);
          expect(await res.json()).toEqual({ error: 'Job not found' });
        }
      }
    });

    it('serves the log as json or text', async () => {
      const all = await (await call(getLog, '/api/jobs/1/log', { id: '1' })).json();
      expect(all).toEqual([
        { rowid: 1, job_id: 1, ts: '2026-10-01T10:00:01Z', level: 'info', line: 'first' },
        { rowid: 2, job_id: 1, ts: '2026-10-01T10:00:02Z', level: 'warn', line: 'second' },
      ]);
      // `after` keeps the cursor's own millisecond; the reader de-duplicates by rowid.
      const rows = (await (await call(getLog, '/api/jobs/1/log?after=2026-10-01T10:00:02Z', { id: '1' })).json()) as Array<{ rowid: number; line: string }>;
      expect(rows.map((r) => [r.rowid, r.line])).toEqual([[2, 'second']]);
      const text = await call(getLog, '/api/jobs/1/log?format=text', { id: '1' });
      expect(text.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(await text.text()).toBe('2026-10-01T10:00:01Z [info] first\n2026-10-01T10:00:02Z [warn] second');
    });

    describe('notifications', () => {
      type Delivery = { notifier_id: string; name: string; type: string; ok: boolean | null; error?: string; ts?: string };
      type Entry = {
        id: number;
        ts: string;
        event: string;
        level: string;
        title: string;
        body: string;
        href?: string;
        read: boolean;
        deliveries: Delivery[];
      };
      type Page = { items: Entry[]; total: number; page: number; per_page: number };
      const list = async (query = ''): Promise<Page> =>
        (await (await call(getNotifications, `/api/notifications${query}`)).json()) as Page;
      const ids = async (query = ''): Promise<number[]> => (await list(query)).items.map((n) => n.id);
      const PHONE = { notifier_id: 'phone', name: 'Phone', type: 'ntfy' };

      // Sixty entries: every third one is read, every fifth one is a job.problem.
      beforeEach(() => {
        const db = getDb();
        const stored = AppSettingsSchema.parse({
          notifiers: [
            { id: 'phone', type: 'ntfy', name: 'Phone', config: {} },
            { id: 'hook', type: 'webhook', name: 'Hook', config: {} },
          ],
        });
        db.insert(settings).values({ key: 'app', value: JSON.stringify(stored) }).run();
        db.insert(notifications)
          .values(
            Array.from({ length: 60 }, (_, i) => ({
              id: i + 1,
              ts: `2026-10-01T10:${String(i).padStart(2, '0')}:00Z`,
              event: (i + 1) % 5 === 0 ? 'job.problem' : 'job.finished',
              level: (i + 1) % 5 === 0 ? 'error' : 'info',
              title: `Entry ${i + 1}`,
              body: '',
              read_at: (i + 1) % 3 === 0 ? '2026-10-02T00:00:00Z' : null,
            })),
          )
          .run();
      });

      it('lists the unread entries newest first, with the total', async () => {
        const first = await list();
        expect(first).toMatchObject({ total: 40, page: 1, per_page: 50 });
        expect(first.items).toHaveLength(40);
        expect(first.items.slice(0, 3).map((n) => n.id)).toEqual([59, 58, 56]);
        expect(first.items.every((n) => !n.read)).toBe(true);
      });

      it('pages through every entry with show=all, 50 to a page', async () => {
        const page1 = await list('?show=all');
        expect(page1).toMatchObject({ total: 60, page: 1, per_page: 50 });
        expect(page1.items.map((n) => n.id)).toEqual(Array.from({ length: 50 }, (_, i) => 60 - i));
        expect(await ids('?show=all&page=2')).toEqual(Array.from({ length: 10 }, (_, i) => 10 - i));
        expect(await ids('?show=all&page=3')).toEqual([]);
        const small = await list('?show=all&per_page=5&page=2');
        expect(small).toMatchObject({ total: 60, page: 2, per_page: 5 });
        expect(small.items.map((n) => n.id)).toEqual([55, 54, 53, 52, 51]);
      });

      it('marks an entry with a read_at as read', async () => {
        const all = (await list('?show=all&per_page=3')).items;
        expect(all.map((n) => [n.id, n.read])).toEqual([
          [60, true],
          [59, false],
          [58, false],
        ]);
      });

      it('filters by event, alone and with show=all', async () => {
        expect(await list('?event=job.problem')).toMatchObject({ total: 8 });
        expect(await ids('?show=all&event=job.problem')).toEqual([60, 55, 50, 45, 40, 35, 30, 25, 20, 15, 10, 5]);
        expect(await list('?event=card.detected')).toMatchObject({ total: 0, items: [] });
      });

      it('answers 400 for a bad query', async () => {
        for (const query of ['per_page=0', 'per_page=201', 'page=0', 'show=read', 'event=', 'event=job.nope']) {
          expect((await call(getNotifications, `/api/notifications?${query}`)).status, query).toBe(400);
        }
      });

      it('gives the entry as the live frame does: no job_id, volume_id or read_at, a link only where one exists', async () => {
        const db = getDb();
        db.insert(jobs).values({ id: 7, volume_id: 'v1', status: 'failed', started_at: '2026-10-03T00:00:00Z' }).run();
        db.insert(notifications)
          .values([
            {
              id: 101, ts: '2026-10-03T01:00:00Z', event: 'job.problem', level: 'error',
              title: 'SONY import failed', body: 'Device removed.', job_id: 7, volume_id: 'v1',
            },
            { id: 102, ts: '2026-10-03T01:01:00Z', event: 'card.detected', level: 'info', title: 'SONY detected', body: '', volume_id: 'v1' },
            {
              id: 103, ts: '2026-10-03T01:02:00Z', event: 'system.error', level: 'error',
              title: 'System error', body: 'Only 3.2 GB free', read_at: '2026-10-03T02:00:00Z',
            },
          ])
          .run();
        const [system, card, job] = (await list('?show=all&per_page=3')).items;
        expect(job).toEqual({
          id: 101, ts: '2026-10-03T01:00:00Z', event: 'job.problem', level: 'error', title: 'SONY import failed',
          body: 'Device removed.', href: '/jobs/7', read: false, deliveries: [],
        });
        expect(card).toMatchObject({ id: 102, href: '/cards', read: false });
        expect(system).toMatchObject({ id: 103, read: true });
        expect(system).not.toHaveProperty('href');
      });

      it('joins each entry its deliveries: done, failed, still sending, and a deleted instance showing its id', async () => {
        getDb()
          .insert(notificationLog)
          .values([
            { notifier_id: 'hook', event: 'job.finished', ok: 0, error: 'HTTP 500', ts: '2026-10-01T11:00:09Z', notification_id: 59 },
            { notifier_id: 'phone', event: 'job.finished', ok: 1, ts: '2026-10-01T11:00:03Z', notification_id: 59 },
            { notifier_id: 'phone', event: 'job.finished', ok: null, ts: null, notification_id: 58 },
            { notifier_id: 'gone', event: 'job.finished', ok: 1, ts: '2026-10-01T11:00:04Z', notification_id: 58 },
            // Tied to no entry: from before migration 0005, or an event the page did not keep.
            { notifier_id: 'phone', event: 'job.finished', ok: 1, ts: '2026-10-01T11:00:05Z', notification_id: null },
            { notifier_id: 'phone', event: 'job.finished', ok: 1, ts: '2026-10-01T11:00:06Z', notification_id: 1 },
          ])
          .run();
        const byId = new Map((await list('?per_page=3')).items.map((n) => [n.id, n]));
        // In the order the instances were tried, whichever finished first.
        expect(byId.get(59)!.deliveries).toEqual([
          { notifier_id: 'hook', name: 'Hook', type: 'webhook', ok: false, error: 'HTTP 500', ts: '2026-10-01T11:00:09Z' },
          { ...PHONE, ok: true, ts: '2026-10-01T11:00:03Z' },
        ]);
        expect(byId.get(58)!.deliveries).toEqual([
          { ...PHONE, ok: null },
          { notifier_id: 'gone', name: 'gone', type: 'unknown', ok: true, ts: '2026-10-01T11:00:04Z' },
        ]);
        expect(byId.get(56)!.deliveries).toEqual([]);
        // An entry on a later page gets only its own.
        const far = (await list('?show=all&per_page=1&page=60')).items[0]!;
        expect(far.id).toBe(1);
        expect(far.deliveries).toEqual([{ ...PHONE, ok: true, ts: '2026-10-01T11:00:06Z' }]);
      });

      it('reads the stored settings only for a page that has deliveries', async () => {
        // Without the settings table the read throws: an empty page, or one with no log rows, must not make it.
        const db = getDb();
        db.sqlite.exec('DROP TABLE settings');
        expect((await call(getNotifications, '/api/notifications?show=all&per_page=3')).status).toBe(200);
        expect(await list('?show=all&event=card.detected')).toMatchObject({ total: 0, items: [] });
        db.insert(notificationLog)
          .values({ notifier_id: 'phone', event: 'job.finished', ok: 1, ts: '2026-10-01T11:00:03Z', notification_id: 59 })
          .run();
        expect((await call(getNotifications, '/api/notifications?show=all&per_page=3')).status).toBe(500);
      });

      it('lists nothing, with a total of 0, on show=unread when every entry is read', async () => {
        getDb().update(notifications).set({ read_at: '2026-10-02T00:00:00Z' }).run();
        expect(await list()).toEqual({ items: [], total: 0, page: 1, per_page: 50 });
        // The same entries are all there on show=all.
        expect(await list('?show=all')).toMatchObject({ total: 60 });
      });

      it('links an entry to /jobs/<id> from its stored job_id even when no jobs row has that id', async () => {
        // The link is built from the entry alone (notificationHref), without a look at `jobs`; in
        // production jobs rows are never deleted, so this is the behaviour for a dangling id.
        getDb()
          .insert(notifications)
          .values({ id: 101, ts: '2026-10-03T01:00:00Z', event: 'job.problem', level: 'error', title: 'Gone job', body: '', job_id: 9999 })
          .run();
        const [entry] = (await list('?show=all&per_page=1')).items;
        expect(entry).toMatchObject({ id: 101, href: '/jobs/9999' });
      });

      it('counts only the unread entries', () => {
        expect(unreadNotifications(getDb())).toBe(40);
        getDb().delete(notifications).run();
        expect(unreadNotifications(getDb())).toBe(0);
      });

      it('counts none, without throwing, until migration 0005 has made the table; then counts the unread', async () => {
        // An existing install between the container start and the worker's migration.
        resetDbForTests();
        const old = await mkdtemp(path.join(tmpdir(), 'aim-web-before-0005-'));
        try {
          vi.stubEnv('AIM_CONFIG_DIR', old);
          const db = getDb();
          migrateDb(db, { migrationsFolder: firstMigrations(5, old) });
          expect(() => unreadNotifications(db)).not.toThrow();
          expect(unreadNotifications(db)).toBe(0);
          migrateDb(db);
          const entry = { ts: '2026-10-01T10:00:00Z', event: 'job.finished', level: 'info', title: 'T', body: '' };
          db.insert(notifications)
            .values([entry, entry, { ...entry, read_at: '2026-10-01T10:05:00Z' }])
            .run();
          expect(unreadNotifications(db)).toBe(2);
        } finally {
          resetDbForTests();
          await rm(old, { recursive: true, force: true });
        }
      });

      it('lists none, without throwing, until migration 0005 has made the table; then lists the entries', async () => {
        resetDbForTests();
        const old = await mkdtemp(path.join(tmpdir(), 'aim-web-list-before-0005-'));
        try {
          vi.stubEnv('AIM_CONFIG_DIR', old);
          const db = getDb();
          migrateDb(db, { migrationsFolder: firstMigrations(5, old) });
          const query = { show: 'all', page: 2, per_page: 50 } as const;
          expect(listNotifications(db, query)).toEqual({ items: [], total: 0, page: 2, per_page: 50 });
          migrateDb(db);
          db.insert(notifications)
            .values({ ts: '2026-10-01T10:00:00Z', event: 'job.finished', level: 'info', title: 'T', body: '' })
            .run();
          expect(listNotifications(db, { ...query, page: 1 })).toMatchObject({ total: 1, items: [{ title: 'T' }] });
        } finally {
          resetDbForTests();
          await rm(old, { recursive: true, force: true });
        }
      });

      it('lets any other database error through a listing too', () => {
        const db = getDb();
        db.sqlite.exec('ALTER TABLE notifications RENAME COLUMN read_at TO seen_at');
        expect(() => listNotifications(db, { show: 'unread', page: 1, per_page: 50 })).toThrow(/no such column/);
      });

      it('lets any other database error through', () => {
        const db = getDb();
        db.sqlite.exec('ALTER TABLE notifications RENAME COLUMN read_at TO seen_at');
        expect(() => unreadNotifications(db)).toThrow(/no such column/);
      });
    });
  });
});
