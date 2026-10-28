import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportResults, importedFiles, jobFiles, jobLog, jobs, migrateDb, settings, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { JobFilesQuery, JobsQuery } from '@aim/core/events';
import { defaultSettings } from '@aim/core/settings';
import { getDb, resetDbForTests } from './db.ts';
import {
  getJob,
  getJobFile,
  jobFilesCsv,
  jobFilesTree,
  jobLog as readJobLog,
  listJobFiles,
  listJobs,
  listVolumes,
  readStoredSettings,
  recentJobs,
} from './queries.ts';

let configDir: string;
let db: Db;

const fq = (o: Partial<JobFilesQuery> = {}): JobFilesQuery => ({ page: 1, per_page: 200, format: 'json', view: 'list', ...o });
const jq = (o: Partial<JobsQuery> = {}): JobsQuery => ({ page: 1, per_page: 50, ...o });

// What a list row carries besides the volume join and the exporter summary: every jobs column but the snapshot.
const JOB_COLUMNS = [
  'id', 'volume_id', 'trigger', 'exporters', 'status', 'phase', 'files_total', 'files_done', 'files_skipped',
  'files_failed', 'files_ignored', 'files_partial', 'bytes_total', 'bytes_done', 'photos', 'videos', 'date_min',
  'date_max', 'message', 'started_at', 'finished_at', 'retry_of', 'nickname', 'label', 'exporter_summary',
];

const snapshot = {
  general: {},
  exporters: [
    { id: 'nas', type: 'rclone', name: 'NAS', enabled: true, order: 0, config: {} },
    { id: 'cloud', type: 's3', name: 'Cloud', enabled: true, order: 1, config: {} },
  ],
  transforms: [],
  extensions: '',
  clockOffsetMs: 0,
  rules: null,
};

beforeEach(async () => {
  configDir = await mkdtemp(path.join(tmpdir(), 'aim-web-queries-'));
  vi.stubEnv('AIM_CONFIG_DIR', configDir);
  resetDbForTests();
  db = getDb();
  migrateDb(db);
  db.insert(volumes)
    .values([
      { id: 'v1', label: 'SONY_A7', nickname: 'Sony', last_seen: '2026-10-03T00:00:00Z', rules: JSON.stringify({ exporters: ['gone'] }) },
      { id: 'v2', label: 'GOPRO', nickname: null, last_seen: '2026-10-01T00:00:00Z', rules: '{nope' },
      { id: 'v3', label: 'EMPTY', last_seen: '2026-09-01T00:00:00Z' },
    ])
    .run();
  db.insert(jobs)
    .values([
      { id: 1, volume_id: 'v1', status: 'success', exporters: JSON.stringify(['nas']), started_at: '2026-10-01T10:00:00Z', settings_snapshot: JSON.stringify(snapshot) },
      { id: 2, volume_id: 'v1', status: 'partial', exporters: JSON.stringify(['nas', 'cloud']), started_at: '2026-10-02T10:00:00Z', settings_snapshot: JSON.stringify(snapshot) },
      { id: 3, volume_id: 'v2', status: 'failed', exporters: null, started_at: '2026-10-03T10:00:00Z' },
    ])
    .run();
  db.insert(jobFiles)
    .values([
      { id: 10, job_id: 1, relpath: 'DCIM/100MSDCF/DSC04512.ARW', size: 100, status: 'imported', camera: 'A7' },
      { id: 11, job_id: 1, relpath: 'DCIM/100MSDCF/DSC04513.ARW', size: 100, status: 'skipped', reason: 'already_imported' },
      { id: 12, job_id: 2, relpath: 'DCIM/101MSDCF/IMG_1.JPG', size: 5, status: 'partial' },
      { id: 13, job_id: 2, relpath: 'DCIM/101MSDCF/a%b,"c".JPG', size: 5, status: 'imported', camera: 'x,y' },
      { id: 14, job_id: 2, relpath: 'MISC/readme.txt', size: 1, status: 'ignored', reason: 'file_type' },
      { id: 15, job_id: 3, relpath: 'GP/GOPR0001.MP4', size: 9, status: 'failed' },
    ])
    .run();
  db.insert(exportResults)
    .values([
      { job_id: 1, file_rowid: 10, exporter_id: 'nas', status: 'done', location: '/nas/a', verified: 1 },
      { job_id: 2, file_rowid: 12, exporter_id: 'nas', status: 'done', location: '/nas/b', verified: 0 },
      { job_id: 2, file_rowid: 12, exporter_id: 'cloud', status: 'failed', error: 'boom', verified: 0 },
      { job_id: 2, file_rowid: 13, exporter_id: 'nas', status: 'skipped', location: 'has,comma', verified: 0 },
    ])
    .run();
  db.insert(importedFiles)
    .values([
      { volume_id: 'v1', relpath: 'a', size: 1, mtime: 1 },
      { volume_id: 'v1', relpath: 'b', size: 1, mtime: 1 },
    ])
    .run();
  db.insert(jobLog)
    .values([
      { job_id: 1, ts: '2026-10-01T10:00:01Z', level: 'info', line: 'one' },
      { job_id: 1, ts: '2026-10-01T10:00:02Z', level: 'warn', line: 'two' },
      { job_id: 1, ts: '2026-10-01T10:00:02Z', level: 'error', line: 'three' },
      { job_id: 2, ts: '2026-10-02T10:00:01Z', level: 'info', line: 'other' },
    ])
    .run();
});

afterEach(async () => {
  resetDbForTests();
  vi.unstubAllEnvs();
  await rm(configDir, { recursive: true, force: true });
});

describe('readStoredSettings', () => {
  it('falls back to defaults when the row is missing or unreadable, else parses it', () => {
    expect(readStoredSettings(db)).toEqual(defaultSettings());
    db.insert(settings).values({ key: 'app', value: '{bad' }).run();
    expect(readStoredSettings(db)).toEqual(defaultSettings());
    const stored = defaultSettings();
    stored.exporters = [{ id: 'nas', type: 'rclone', name: 'NAS', enabled: true, order: 0, config: {} }];
    db.update(settings).set({ value: JSON.stringify(stored) }).run();
    const read = readStoredSettings(db);
    expect(read).not.toEqual(defaultSettings());
    expect(read.exporters.map((e) => e.id)).toEqual(['nas']);
  });

  it('replaces an invalid field with its default and keeps the rest, as the worker does', () => {
    const stored = { ...defaultSettings(), general: { ...defaultSettings().general, poll_interval_s: 99, auto_import: false } };
    stored.exporters = [{ id: 'nas', type: 'rclone', name: 'NAS', enabled: true, order: 0, config: {} }];
    db.insert(settings).values({ key: 'app', value: JSON.stringify(stored) }).run();
    const read = readStoredSettings(db);
    expect(read.general).toMatchObject({ poll_interval_s: 3, auto_import: false });
    expect(read.exporters.map((e) => e.id)).toEqual(['nas']);
  });
});

describe('listVolumes', () => {
  it('counts jobs and files and reports rule errors', () => {
    const list = listVolumes(db, defaultSettings());
    expect(list.map((v) => v.id)).toEqual(['v1', 'v2', 'v3']);
    const [v1, v2, v3] = list;
    expect(v1).toMatchObject({ job_count: 2, file_count: 2, last_job_at: '2026-10-02T10:00:00Z' });
    expect(v1!.rules_errors).toEqual(['Exporter "gone" no longer exists']);
    expect(v2!.rules_errors).toEqual(['Rules could not be read']);
    expect(v3).toMatchObject({ job_count: 0, file_count: 0, last_job_at: null, rules_errors: [] });
  });
});

describe('listJobs', () => {
  it('pages newest first with the filtered total', () => {
    const r = listJobs(db, jq({ per_page: 2 }));
    expect(r.items.map((j) => j.id)).toEqual([3, 2]);
    expect(r).toMatchObject({ total: 3, page: 1, per_page: 2 });
    expect(listJobs(db, jq({ per_page: 2, page: 2 })).items.map((j) => j.id)).toEqual([1]);
    expect(listJobs(db, jq({ per_page: 2, page: 3 }))).toMatchObject({ items: [], total: 3, page: 3 });
  });

  it('joins the volume and summarises exporters in order', () => {
    const j = listJobs(db, jq()).items.find((i) => i.id === 2)!;
    expect(j).toMatchObject({ nickname: 'Sony', label: 'SONY_A7' });
    expect(j.exporter_summary).toEqual([
      { exporter_id: 'nas', done: 1, skipped: 1, failed: 0 },
      { exporter_id: 'cloud', done: 0, skipped: 0, failed: 1 },
    ]);
    expect(listJobs(db, jq()).items.find((i) => i.id === 3)!.exporter_summary).toEqual([]);
  });

  it('filters by q, exporter, status, volume and date', () => {
    expect(listJobs(db, jq({ q: 'DSC04512' })).items.map((j) => j.id)).toEqual([1]);
    expect(listJobs(db, jq({ q: 'a%b' })).items.map((j) => j.id)).toEqual([2]);
    expect(listJobs(db, jq({ q: '%' })).total).toBe(1);
    expect(listJobs(db, jq({ exporter: 'nas' })).items.map((j) => j.id)).toEqual([2, 1]);
    expect(listJobs(db, jq({ exporter: 'cloud' })).total).toBe(1);
    expect(listJobs(db, jq({ status: 'partial' })).items.map((j) => j.id)).toEqual([2]);
    expect(listJobs(db, jq({ volume: 'v2' })).items.map((j) => j.id)).toEqual([3]);
    expect(listJobs(db, jq({ from: '2026-10-02T00:00:00Z', to: '2026-10-02T23:59:59Z' })).items.map((j) => j.id)).toEqual([2]);
  });

  it('takes a date-only `to` as the whole of that day (R70)', () => {
    db.insert(jobs).values({ id: 4, volume_id: 'v2', status: 'success', started_at: '2026-10-27T18:42:00.000Z' }).run();
    expect(listJobs(db, jq({ to: '2026-10-27' })).items.map((j) => j.id)).toEqual([4, 3, 2, 1]);
    expect(listJobs(db, jq({ to: '2026-10-26' })).items.map((j) => j.id)).toEqual([3, 2, 1]);
    // A job at midnight UTC belongs to the next day, also at a month's end.
    db.insert(jobs).values({ id: 5, volume_id: 'v2', status: 'success', started_at: '2026-11-01T00:00:00.000Z' }).run();
    expect(listJobs(db, jq({ from: '2026-10-27', to: '2026-10-31' })).items.map((j) => j.id)).toEqual([4]);
    expect(listJobs(db, jq({ from: '2026-11-01', to: '2026-11-01' })).items.map((j) => j.id)).toEqual([5]);
    // A full instant keeps its exact, inclusive bound.
    expect(listJobs(db, jq({ to: '2026-10-27T18:42:00.000Z' })).items.map((j) => j.id)).toEqual([4, 3, 2, 1]);
    expect(listJobs(db, jq({ to: '2026-10-27T18:41:59.999Z' })).items.map((j) => j.id)).toEqual([3, 2, 1]);
  });

  it('compares a date-shaped `to` that is no real date as given, without throwing', () => {
    expect(listJobs(db, jq({ to: '2026-13-45' })).total).toBe(3);
    expect(listJobs(db, jq({ to: '2026-00-01' })).total).toBe(0);
    expect(listJobs(db, jq({ to: '9999-12-31' })).total).toBe(3); // the next day's year has five digits
    // Date.parse rolls 30 February over to 2 March; the bound must not.
    db.insert(jobs).values({ id: 4, volume_id: 'v2', status: 'success', started_at: '2026-03-01T12:00:00.000Z' }).run();
    expect(listJobs(db, jq({ to: '2026-02-30' })).total).toBe(0);
    expect(listJobs(db, jq({ to: '2026-03-01' })).items.map((j) => j.id)).toEqual([4]);
    // The same in any zone, and for `from`: '2026-03-01T…' >= '2026-02-30' as text.
    expect(listJobs(db, jq({ to: '2026-02-30' }), 'America/New_York').total).toBe(0);
    expect(listJobs(db, jq({ from: '2026-02-30' }), 'America/New_York').total).toBe(4);
  });

  describe('in a time zone (R80)', () => {
    const ids = (o: Partial<JobsQuery>, tz?: string) => listJobs(db, jq(o), tz).items.map((j) => j.id);

    it('reads a date-only bound as that calendar day in the zone', () => {
      // 20:30 on 27 October in New York (EDT, UTC-4), already the 28th in UTC.
      db.insert(jobs).values({ id: 4, volume_id: 'v2', status: 'success', started_at: '2026-10-28T00:30:00.000Z' }).run();
      expect(ids({ from: '2026-10-27', to: '2026-10-27' }, 'America/New_York')).toEqual([4]);
      expect(ids({ to: '2026-10-27' }, 'America/New_York')).toEqual([4, 3, 2, 1]);
      expect(ids({ to: '2026-10-26' }, 'America/New_York')).toEqual([3, 2, 1]);
      expect(ids({ from: '2026-10-28' }, 'America/New_York')).toEqual([]);
      // UTC, the default, puts it on the 28th.
      expect(ids({ from: '2026-10-27', to: '2026-10-27' })).toEqual([]);
      expect(ids({ from: '2026-10-28' })).toEqual([4]);
      // A full instant is compared as given, whatever the zone.
      expect(ids({ to: '2026-10-28T00:29:59.999Z' }, 'America/New_York')).toEqual([3, 2, 1]);
      expect(ids({ from: '2026-10-28T00:30:00.000Z' }, 'America/New_York')).toEqual([4]);
    });

    it('gives a DST change day its own length', () => {
      // Europe/Berlin springs forward on 29 March 2026: that day runs 23:00Z on the 28th to 22:00Z on the 29th.
      db.insert(jobs)
        .values([
          { id: 4, volume_id: 'v2', status: 'success', started_at: '2026-03-28T22:59:00.000Z' }, // 23:59 on the 28th (CET)
          { id: 5, volume_id: 'v2', status: 'success', started_at: '2026-03-28T23:00:00.000Z' }, // 00:00 on the 29th
          { id: 6, volume_id: 'v2', status: 'success', started_at: '2026-03-29T21:59:00.000Z' }, // 23:59 on the 29th (CEST)
          { id: 7, volume_id: 'v2', status: 'success', started_at: '2026-03-29T22:00:00.000Z' }, // 00:00 on the 30th
        ])
        .run();
      expect(ids({ from: '2026-03-29', to: '2026-03-29' }, 'Europe/Berlin')).toEqual([6, 5]);
      expect(ids({ from: '2026-03-28', to: '2026-03-28' }, 'Europe/Berlin')).toEqual([4]);
      expect(ids({ from: '2026-03-30', to: '2026-03-30' }, 'Europe/Berlin')).toEqual([7]);
    });

    it('falls back to UTC for a zone it does not know', () => {
      db.insert(jobs).values({ id: 4, volume_id: 'v2', status: 'success', started_at: '2026-10-28T00:30:00.000Z' }).run();
      expect(ids({ from: '2026-10-28', to: '2026-10-28' }, 'Not/AZone')).toEqual([4]);
      expect(ids({ from: '2026-10-27', to: '2026-10-27' }, 'Not/AZone')).toEqual([]);
    });
  });

  it('leaves the settings snapshot out of every row but keeps the other job columns (R69)', () => {
    const items = listJobs(db, jq()).items;
    expect(items).toHaveLength(3);
    for (const item of items) {
      expect(item).not.toHaveProperty('settings_snapshot');
      expect(Object.keys(item)).toEqual(expect.arrayContaining(JOB_COLUMNS));
    }
  });
});

describe('getJob', () => {
  it('returns null for an unknown id', () => {
    expect(getJob(db, 99)).toBeNull();
  });

  it('adds snapshot names, types and verified counts', () => {
    const j = getJob(db, 2)!;
    expect(j.snapshot).toMatchObject({ clockOffsetMs: 0 });
    expect(j.exporter_summary).toEqual([
      { exporter_id: 'nas', name: 'NAS', type: 'rclone', done: 1, skipped: 1, failed: 0, verified: 0 },
      { exporter_id: 'cloud', name: 'Cloud', type: 's3', done: 0, skipped: 0, failed: 1, verified: 0 },
    ]);
    expect(getJob(db, 1)!.exporter_summary[0]!.verified).toBe(1);
  });

  it('parses the settings snapshot into snapshot and does not repeat the raw column', () => {
    const j = getJob(db, 1)!;
    expect(j.snapshot).toEqual(snapshot);
    expect(j).not.toHaveProperty('settings_snapshot');
    expect(j).toMatchObject({ id: 1, status: 'success', nickname: 'Sony', label: 'SONY_A7' });
  });

  it('falls back when there is no snapshot', () => {
    db.sqlite.prepare("update jobs set exporters = '[\"x\"]' where id = 3").run();
    const j = getJob(db, 3)!;
    expect(j.snapshot).toBeNull();
    expect(j.exporter_summary).toEqual([{ exporter_id: 'x', name: 'x', type: 'unknown', done: 0, skipped: 0, failed: 0, verified: 0 }]);
  });
});

describe('listJobFiles', () => {
  it('counts the whole job regardless of filters', () => {
    const r = listJobFiles(db, 2, fq({ status: 'imported' }));
    expect(r.items.map((f) => f.id)).toEqual([13]);
    expect(r.total).toBe(1);
    expect(r.counts).toEqual({ all: 3, pending: 0, imported: 1, partial: 1, failed: 0, skipped: 0, ignored: 1, cancelled: 0 });
  });

  it('attaches results and filters by exporter and q', () => {
    const all = listJobFiles(db, 2, fq());
    expect(all.items.map((f) => f.relpath)).toEqual(['DCIM/101MSDCF/IMG_1.JPG', 'DCIM/101MSDCF/a%b,"c".JPG', 'MISC/readme.txt'].sort());
    expect(all.items.find((f) => f.id === 12)!.results).toHaveLength(2);
    expect(listJobFiles(db, 2, fq({ exporter: 'cloud' })).items.map((f) => f.id)).toEqual([12]);
    expect(listJobFiles(db, 2, fq({ q: 'readme' })).total).toBe(1);
    expect(listJobFiles(db, 1, fq({ status: 'skipped' })).counts.all).toBe(2);
  });

  it('pages items but reports the filtered total', () => {
    const r = listJobFiles(db, 2, fq({ per_page: 1, page: 2 }));
    expect(r.items).toHaveLength(1);
    expect(r.total).toBe(3);
    expect(listJobFiles(db, 2, fq({ per_page: 2, page: 5 }))).toMatchObject({ items: [], total: 3 });
  });
});

describe('getJobFile', () => {
  it('returns the file with results, or null', () => {
    expect(getJobFile(db, 2, 12)!.results).toHaveLength(2);
    expect(getJobFile(db, 1, 12)).toBeNull();
    expect(getJobFile(db, 2, 999)).toBeNull();
  });
});

describe('jobFilesTree', () => {
  it('nests folders with recursive counts, sorted', () => {
    const tree = jobFilesTree(listJobFiles(db, 1, fq()).items.concat(listJobFiles(db, 2, fq()).items));
    expect(tree).toEqual({
      name: '/',
      count: 5,
      children: [
        {
          name: 'DCIM',
          count: 4,
          children: [
            { name: '100MSDCF', count: 2 },
            { name: '101MSDCF', count: 2 },
          ],
        },
        { name: 'MISC', count: 1 },
      ],
    });
  });
});

describe('jobFilesCsv', () => {
  it('starts with the header, quotes fields and ends with a newline', () => {
    const items = listJobFiles(db, 2, fq()).items;
    const csv = jobFilesCsv(items, ['nas', 'cloud']);
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe('relpath,size,status,reason,taken_at,camera,checksum,nas_status,nas_location,cloud_status,cloud_location');
    expect(lines).toHaveLength(5);
    expect(lines[2]).toBe('"DCIM/101MSDCF/a%b,""c"".JPG",5,imported,,,"x,y",,skipped,"has,comma",,');
    expect(lines[1]).toBe('DCIM/101MSDCF/IMG_1.JPG,5,partial,,,,,done,/nas/b,failed,');
    expect(lines[4]).toBe('');
  });
});

describe('jobLog', () => {
  it('orders by ts then insertion and filters after', () => {
    expect(readJobLog(db, 1).map((l) => l.line)).toEqual(['one', 'two', 'three']);
    expect(readJobLog(db, 1, '2026-10-01T10:00:01Z').map((l) => l.line)).toEqual(['two', 'three']);
  });
});

describe('recentJobs', () => {
  it('returns the newest n jobs', () => {
    expect(recentJobs(db, 2).map((j) => j.id)).toEqual([3, 2]);
    expect(recentJobs(db).map((j) => j.id)).toEqual([3, 2, 1]);
  });

  it('ships no settings snapshot to the dashboard (R69)', () => {
    for (const item of recentJobs(db)) {
      expect(item).not.toHaveProperty('settings_snapshot');
      expect(Object.keys(item)).toEqual(expect.arrayContaining(JOB_COLUMNS));
    }
  });
});
