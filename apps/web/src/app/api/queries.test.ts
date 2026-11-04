import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportResults, jobFiles, jobLog, jobs, migrateDb, settings, volumes } from '@aim/core/db';
import { defaultSettings } from '@aim/core/settings';
import { getDb, resetDbForTests } from '../../server/db.ts';
import { GET as getFile, runtime as fileRuntime } from './jobs/[id]/files/[rowid]/route.ts';
import { GET as getFiles, runtime as filesRuntime } from './jobs/[id]/files/route.ts';
import { GET as getLog, runtime as logRuntime } from './jobs/[id]/log/route.ts';
import { GET as getJob, runtime as jobRuntime } from './jobs/[id]/route.ts';
import { GET as getJobs, runtime as jobsRuntime } from './jobs/route.ts';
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
    expect([volumesRuntime, jobsRuntime, jobRuntime, filesRuntime, fileRuntime, logRuntime]).toEqual(Array(6).fill('nodejs'));
  });

  it('answer 401 without a session', async () => {
    const calls = [
      call(getVolumes, '/api/volumes'),
      call(getJobs, '/api/jobs'),
      call(getJob, '/api/jobs/1', { id: '1' }),
      call(getFiles, '/api/jobs/1/files', { id: '1' }),
      call(getFile, '/api/jobs/1/files/10', { id: '1', rowid: '10' }),
      call(getLog, '/api/jobs/1/log', { id: '1' }),
    ];
    expect((await Promise.all(calls)).map((r) => r.status)).toEqual(Array(6).fill(401));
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

    it('reports rules that name a deleted instance or override a key the exporter does not offer (R124)', async () => {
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

    it('reads a date-only job filter as a calendar day in TZ (R80)', async () => {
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

    it('answers the page holding the file `around` names, ignoring `page`; page 1 for a file the list leaves out (R122)', async () => {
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
        tree: { name: '/', count: 1, children: [{ name: 'DCIM', count: 1, children: [{ name: '100MSDCF', count: 1 }] }] },
        counts: { all: 2, pending: 0, imported: 1, partial: 0, failed: 0, skipped: 1, ignored: 0, cancelled: 0 },
      });
      const csv = await (await call(getFiles, '/api/jobs/1/files?format=csv&q=A.ARW', { id: '1' })).text();
      expect(csv.split('\r\n')).toEqual([
        'relpath,size,status,reason,taken_at,camera,checksum,variant,nas_status,nas_location',
        'DCIM/100MSDCF/A.ARW,1,imported,,,,,,done,/x',
        '',
      ]);
    });

    it("reads the csv's locations by the exporter types in the job's snapshot: an rclone remote is no variant (R139)", async () => {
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
      // `after` keeps the cursor's own millisecond (R71); the reader de-duplicates by rowid.
      const rows = (await (await call(getLog, '/api/jobs/1/log?after=2026-10-01T10:00:02Z', { id: '1' })).json()) as Array<{ rowid: number; line: string }>;
      expect(rows.map((r) => [r.rowid, r.line])).toEqual([[2, 'second']]);
      const text = await call(getLog, '/api/jobs/1/log?format=text', { id: '1' });
      expect(text.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(await text.text()).toBe('2026-10-01T10:00:01Z [info] first\n2026-10-01T10:00:02Z [warn] second');
    });
  });
});
