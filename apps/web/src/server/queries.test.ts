import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { exportResults, importedFileExporters, importedFiles, jobFiles, jobLog, jobs, migrateDb, settings, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { JobFilesQuery, JobsQuery } from '@aim/core/events';
import type { TreeNode } from '@aim/core/layout';
import { defaultSettings } from '@aim/core/settings';
import { getDb, resetDbForTests } from './db.ts';
import {
  allJobFiles,
  countRetryableFiles,
  destinationFolders,
  getJob,
  getJobFile,
  jobFileCounts,
  jobFilesCsv,
  jobFilesTree,
  jobLog as readJobLog,
  listJobFiles,
  listJobs,
  listVolumes,
  pageOfRow,
  readStoredSettings,
  recentJobs,
  retriedAs,
  thumbSource,
  thumbStripFiles,
  thumbStripReady,
  thumbStripTotal,
} from './queries.ts';
import type { DestinationFolder, JobFileItem } from './queries.ts';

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
  it('counts a file only a subset of the instances covered once, and a file in both tables once', () => {
    db.insert(importedFileExporters)
      .values([
        { volume_id: 'v1', relpath: 'a', size: 1, mtime: 1, exporter_id: 'nas' }, // also in imported_files
        { volume_id: 'v1', relpath: 'a', size: 1, mtime: 1, exporter_id: 'cloud' },
        { volume_id: 'v1', relpath: 'c', size: 1, mtime: 1, exporter_id: 'nas' }, // a subset-covered file: no imported_files row
        { volume_id: 'v1', relpath: 'c', size: 1, mtime: 1, exporter_id: 'cloud' },
        { volume_id: 'v1', relpath: 'a', size: 2, mtime: 1, exporter_id: 'nas' }, // another size is another file
        { volume_id: 'v2', relpath: 'z', size: 1, mtime: 1, exporter_id: 'nas' },
        { volume_id: 'v2', relpath: 'a', size: 1, mtime: 1, exporter_id: 'nas' }, // the same key on another card is its own file
      ])
      .run();
    const counts = Object.fromEntries(listVolumes(db, defaultSettings()).map((v) => [v.id, v.file_count]));
    expect(counts).toEqual({ v1: 4, v2: 2, v3: 0 });
  });

  it('counts a recognised file once: a second index row with the same bytes under a shifted time is not another file', () => {
    const hour = 3_600_000;
    db.insert(importedFiles)
      .values([
        { volume_id: 'v2', relpath: 'a', size: 1, mtime: 1000, job_id: 1, checksum: 'a'.repeat(32) },
        { volume_id: 'v2', relpath: 'a', size: 1, mtime: 1000 + hour, job_id: 1, checksum: 'a'.repeat(32) }, // the same file, recognised later
        { volume_id: 'v2', relpath: 'b', size: 1, mtime: 1000, job_id: 1, checksum: 'b'.repeat(32) },
        // A name re-used with other bytes is another file, though path and size are equal.
        { volume_id: 'v2', relpath: 'b', size: 1, mtime: 1000 + hour, job_id: 2, checksum: 'c'.repeat(32) },
      ])
      .run();
    db.insert(importedFileExporters)
      .values([
        { volume_id: 'v2', relpath: 'a', size: 1, mtime: 1000, exporter_id: 'nas', job_id: 1 },
        { volume_id: 'v2', relpath: 'a', size: 1, mtime: 1000 + hour, exporter_id: 'nas', job_id: 1 },
      ])
      .run();
    const counts = Object.fromEntries(listVolumes(db, defaultSettings()).map((v) => [v.id, v.file_count]));
    expect(counts).toMatchObject({ v1: 2, v2: 3 });
  });

  it('counts jobs and files and reports rule errors', () => {
    const list = listVolumes(db, defaultSettings());
    expect(list.map((v) => v.id)).toEqual(['v1', 'v2', 'v3']);
    const [v1, v2, v3] = list;
    expect(v1).toMatchObject({ job_count: 2, file_count: 2, last_job_at: '2026-10-02T10:00:00Z' });
    expect(v1!.rules_errors).toEqual(['Exporter "gone" no longer exists']);
    expect(v2!.rules_errors).toEqual(['Rules could not be read']);
    expect(v3).toMatchObject({ job_count: 0, file_count: 0, last_job_at: null, rules_errors: [] });
  });

  it('flags a stored rule document that is not a rules object as unreadable', () => {
    db.sqlite.prepare("UPDATE volumes SET rules = 'null' WHERE id = 'v3'").run();
    expect(listVolumes(db, defaultSettings())[2]!.rules_errors).toEqual(['Rules could not be read']);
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

  it('takes a date-only `to` as the whole of that day', () => {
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

  describe('in a time zone', () => {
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

  it('leaves the settings snapshot out of every row but keeps the other job columns', () => {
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

  it("counts an exporter's files once each, however many derived results a file has there", () => {
    db.insert(exportResults)
      .values([
        // File 12 landed at NAS as itself (done in the fixture), a proxy and a still.
        { job_id: 2, file_rowid: 12, exporter_id: 'nas', status: 'done', location: 'proxy:/nas/proxy/b.mp4', verified: 1 },
        { job_id: 2, file_rowid: 12, exporter_id: 'nas', status: 'done', location: 'still:/nas/still/b.jpg', verified: 1 },
        // File 13 was skipped at NAS (in the fixture); its proxy failed there: the chip turns red.
        { job_id: 2, file_rowid: 13, exporter_id: 'nas', status: 'failed', error: 'No space left on device', verified: 0 },
      ])
      .run();
    expect(getJob(db, 2)!.exporter_summary[0]).toEqual({
      exporter_id: 'nas', name: 'NAS', type: 'rclone', done: 1, skipped: 1, failed: 1, verified: 1,
    });
    expect(listJobs(db, jq()).items.find((j) => j.id === 2)!.exporter_summary[0]).toEqual({ exporter_id: 'nas', done: 1, skipped: 1, failed: 1 });
  });

  it("adds an Immich instance's snapshot url, which its result's link starts from, and no other type's", () => {
    const immich = {
      ...snapshot,
      exporters: [
        { id: 'photos', type: 'immich', name: 'Photos', enabled: true, order: 0, config: { url: 'http://immich.lan:2283', api_key: '••••1a2b' } },
        { id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 1, config: { root: '/mnt/nas' } },
        { id: 'odd', type: 'immich', name: 'Odd', enabled: true, order: 2, config: { url: 42 } },
        { id: 'cli', type: 'immich-cli', name: 'CLI', enabled: true, order: 3, config: { url: 'http://immich.lan:2283/api', api_key: '••••1a2b' } },
        { id: 'dav', type: 'webdav', name: 'DAV', enabled: true, order: 4, config: { url: 'https://user:pw@dav.example/photos' } },
      ],
    };
    db.insert(jobs)
      .values({
        id: 4,
        volume_id: 'v1',
        status: 'success',
        exporters: JSON.stringify(['photos', 'nas', 'odd', 'cli', 'dav']),
        settings_snapshot: JSON.stringify(immich),
      })
      .run();
    const summary = getJob(db, 4)!.exporter_summary;
    expect(summary.map(({ exporter_id, url }) => ({ exporter_id, url }))).toEqual([
      { exporter_id: 'photos', url: 'http://immich.lan:2283' },
      { exporter_id: 'nas', url: undefined },
      { exporter_id: 'odd', url: undefined },
      { exporter_id: 'cli', url: 'http://immich.lan:2283/api' },
      { exporter_id: 'dav', url: undefined },
    ]);
    expect(summary.find((e) => e.exporter_id === 'dav')).not.toHaveProperty('url');
    expect(getJob(db, 1)!.exporter_summary[0]).not.toHaveProperty('url');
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
    expect(j.files_verified).toBe(0);
  });

  it('counts verified files once each, as the worker does: landed, with a verified copy that did not fail', () => {
    db.insert(jobs).values({ id: 6, volume_id: 'v1', status: 'partial', exporters: JSON.stringify(['nas', 'usb']) }).run();
    const files: Array<[number, string]> = [
      [60, 'imported'], [61, 'partial'], [62, 'imported'], [63, 'imported'], [64, 'skipped'], [65, 'imported'], [66, 'imported'],
    ];
    db.insert(jobFiles).values(files.map(([id, status]) => ({ id, job_id: 6, relpath: `DCIM/${id}.JPG`, status }))).run();
    db.insert(exportResults)
      .values([
        { file_rowid: 60, exporter_id: 'nas', status: 'done', verified: 1 }, // two verified copies: one file
        { file_rowid: 60, exporter_id: 'usb', status: 'done', verified: 1 },
        { file_rowid: 61, exporter_id: 'nas', status: 'done', verified: 1 }, // partial still landed
        { file_rowid: 61, exporter_id: 'usb', status: 'failed', verified: 0 },
        { file_rowid: 62, exporter_id: 'nas', status: 'skipped', verified: 1 }, // already there, verified
        { file_rowid: 62, exporter_id: 'usb', status: 'done', verified: 0 },
        { file_rowid: 63, exporter_id: 'nas', status: 'failed', verified: 1 }, // a failed copy does not count
        { file_rowid: 64, exporter_id: 'nas', status: 'skipped', verified: 1 }, // the file did not land
        { file_rowid: 65, exporter_id: 'nas', status: 'done', verified: 0 },
        { file_rowid: 66, exporter_id: 'nas', status: null, verified: 1 }, // no status is not 'failed'
        { file_rowid: 60, exporter_id: 'nas', status: 'done', verified: 1, job_id: 1 }, // another job's row
      ].map((r) => ({ job_id: 6, ...r })))
      .run();
    const j = getJob(db, 6)!;
    expect(j.files_verified).toBe(4); // 60, 61, 62 and 66
    expect(j.exporter_summary.map((e) => e.verified)).toEqual([6, 1]); // copies per exporter, unchanged
    expect(getJob(db, 1)!.files_verified).toBe(1);
    expect(getJob(db, 2)!.files_verified).toBe(0);
  });
});

describe('countRetryableFiles', () => {
  it('counts what the worker retries: partial, and failed without a card read error', () => {
    // Job 3 has one plain failure (row 15); a card read error beside it is not retryable.
    db.insert(jobFiles)
      .values({ id: 16, job_id: 3, relpath: 'GP/GOPR0002.MP4', size: 9, status: 'failed', reason: 'read_error', error: 'read error: EIO' })
      .run();
    expect(countRetryableFiles(db, 3)).toBe(1);
    expect(getJob(db, 3)!.files_retryable).toBe(1);
    expect(countRetryableFiles(db, 2)).toBe(1); // row 12 partial; imported and ignored rows are not retried
    expect(getJob(db, 1)!.files_retryable).toBe(0);
  });

  it('counts the files a cut retry never reached that still owe an enabled instance, in a retry job only', () => {
    const store = (enabled: boolean): void => {
      const exporters = [{ id: 'nas', type: 'stub', name: 'NAS', order: 0, enabled, config: {} }];
      db.delete(settings).run();
      db.insert(settings).values({ key: 'app', value: JSON.stringify({ version: 1, exporters }) }).run();
    };
    store(true);
    // Job 3 is no retry: its cancelled row stays uncounted. Job 4 retries it and was cut off.
    db.insert(jobFiles).values({ id: 16, job_id: 3, relpath: 'A.ARW', size: 1, status: 'cancelled' }).run();
    db.insert(exportResults).values({ job_id: 3, file_rowid: 15, exporter_id: 'nas', status: 'failed' }).run();
    expect(countRetryableFiles(db, 3)).toBe(1);
    db.insert(jobs).values({ id: 4, volume_id: 'v2', status: 'cancelled', retry_of: 3 }).run();
    db.insert(jobFiles)
      .values([
        // The file job 3 failed at nas, which the cut retry never reached; a file job 3 did not plan; and a read error.
        { id: 40, job_id: 4, relpath: 'GP/GOPR0001.MP4', size: 9, status: 'cancelled' },
        { id: 41, job_id: 4, relpath: 'B.ARW', size: 1, status: 'cancelled' },
        { id: 42, job_id: 4, relpath: 'C.ARW', size: 1, status: 'cancelled', reason: 'read_error' },
      ])
      .run();
    expect(countRetryableFiles(db, 4)).toBe(1);
    expect(getJob(db, 4)!.files_retryable).toBe(1);
    expect(getJob(db, 3)!.retried_as).toBe(4);
    // Instance nas disabled since: the retry owes nothing to an enabled instance, as the worker's plan says.
    store(false);
    expect(countRetryableFiles(db, 4)).toBe(0);
  });

  it("does not count a cut retry's file an instance landed in the retry already", () => {
    const exporters = [{ id: 'nas', type: 'stub', name: 'NAS', order: 0, enabled: true, config: {} }];
    db.insert(settings).values({ key: 'app', value: JSON.stringify({ version: 1, exporters }) }).run();
    db.insert(exportResults).values({ job_id: 3, file_rowid: 15, exporter_id: 'nas', status: 'failed' }).run();
    db.insert(jobs).values({ id: 4, volume_id: 'v2', status: 'cancelled', retry_of: 3 }).run();
    db.insert(jobFiles).values({ id: 40, job_id: 4, relpath: 'GP/GOPR0001.MP4', size: 9, status: 'cancelled' }).run();
    db.insert(exportResults).values({ job_id: 4, file_rowid: 40, exporter_id: 'nas', status: 'done' }).run();
    expect(countRetryableFiles(db, 4)).toBe(0);
  });

  it("counts a cut retry's merged member beside its first file, as the worker plans both", () => {
    const exporters = [{ id: 'nas', type: 'stub', name: 'NAS', order: 0, enabled: true, config: {} }];
    db.insert(settings).values({ key: 'app', value: JSON.stringify({ version: 1, exporters }) }).run();
    // Job 3 failed its first file at nas; the merge settled GOPR0002 on it. Retry 4 planned both and was cut before either.
    db.insert(exportResults).values({ job_id: 3, file_rowid: 15, exporter_id: 'nas', status: 'failed' }).run();
    db.insert(jobFiles)
      .values({ id: 16, job_id: 3, relpath: 'GP/GOPR0002.MP4', size: 9, status: 'skipped', reason: 'merged', merged_head: 'GP/GOPR0001.MP4' })
      .run();
    db.insert(jobs).values({ id: 4, volume_id: 'v2', status: 'cancelled', retry_of: 3 }).run();
    db.insert(jobFiles)
      .values([
        { id: 40, job_id: 4, relpath: 'GP/GOPR0001.MP4', size: 9, status: 'cancelled' },
        { id: 41, job_id: 4, relpath: 'GP/GOPR0002.MP4', size: 9, status: 'cancelled' },
      ])
      .run();
    expect(countRetryableFiles(db, 4)).toBe(2);
    expect(getJob(db, 4)!.files_retryable).toBe(2);
  });

  it("counts both of a cut retry's two mirrored rows (a camera's two slots holding one file), each owing what either slot was planned for", () => {
    const exporters = ['nas', 'cloud'].map((id, order) => ({ id, type: 'stub', name: id, order, enabled: true, config: {} }));
    db.insert(settings).values({ key: 'app', value: JSON.stringify({ version: 1, exporters }) }).run();
    // Job 3's two slots hold one file: slot 1 (row 15) failed at nas, slot 2 at cloud. Retry 4 was cut before either.
    db.insert(jobFiles).values({ id: 16, job_id: 3, relpath: 'GP/GOPR0001.MP4', size: 9, status: 'failed' }).run();
    db.insert(exportResults)
      .values([
        { job_id: 3, file_rowid: 15, exporter_id: 'nas', status: 'failed' },
        { job_id: 3, file_rowid: 16, exporter_id: 'cloud', status: 'failed' },
      ])
      .run();
    db.insert(jobs).values({ id: 4, volume_id: 'v2', status: 'cancelled', retry_of: 3 }).run();
    db.insert(jobFiles)
      .values([
        { id: 40, job_id: 4, relpath: 'GP/GOPR0001.MP4', size: 9, status: 'cancelled' },
        { id: 41, job_id: 4, relpath: 'GP/GOPR0001.MP4', size: 9, status: 'cancelled' },
      ])
      .run();
    expect(countRetryableFiles(db, 4)).toBe(2);
    // With cloud disabled, each row still owes nas, which slot 1 was planned for: one key cannot tell the rows apart, so neither is dropped.
    db.delete(settings).run();
    db.insert(settings).values({ key: 'app', value: JSON.stringify({ version: 1, exporters: [exporters[0]] }) }).run();
    expect(countRetryableFiles(db, 4)).toBe(2);
  });

  it("does not count a mirrored row for an instance its twin landed in the cut retry", () => {
    const exporters = ['nas', 'cloud'].map((id, order) => ({ id, type: 'stub', name: id, order, enabled: true, config: {} }));
    db.insert(settings).values({ key: 'app', value: JSON.stringify({ version: 1, exporters }) }).run();
    // Job 3's two slots hold one file, failed at nas and at cloud. Retry 4 landed slot 1 at nas, then was cut.
    db.insert(jobFiles).values({ id: 16, job_id: 3, relpath: 'GP/GOPR0001.MP4', size: 9, status: 'failed' }).run();
    db.insert(exportResults)
      .values([
        { job_id: 3, file_rowid: 15, exporter_id: 'nas', status: 'failed' },
        { job_id: 3, file_rowid: 16, exporter_id: 'cloud', status: 'failed' },
      ])
      .run();
    db.insert(jobs).values({ id: 4, volume_id: 'v2', status: 'cancelled', retry_of: 3 }).run();
    db.insert(jobFiles)
      .values([
        { id: 40, job_id: 4, relpath: 'GP/GOPR0001.MP4', size: 9, status: 'cancelled' },
        { id: 41, job_id: 4, relpath: 'GP/GOPR0001.MP4', size: 9, status: 'cancelled' },
      ])
      .run();
    db.insert(exportResults).values({ job_id: 4, file_rowid: 40, exporter_id: 'nas', status: 'done' }).run();
    expect(countRetryableFiles(db, 4)).toBe(2);
    // With cloud disabled nothing is owed: nas holds the bytes both rows carry.
    db.delete(settings).run();
    db.insert(settings).values({ key: 'app', value: JSON.stringify({ version: 1, exporters: [exporters[0]] }) }).run();
    expect(countRetryableFiles(db, 4)).toBe(0);
  });

  it('counts a support file whose copy failed, which keeps its reason, but not one that landed', () => {
    db.insert(jobFiles)
      .values([
        { id: 16, job_id: 3, relpath: 'XDROOT/MEDIAPRO.XML', size: 9, status: 'failed', reason: 'support', error: 'nas: checksum mismatch' },
        { id: 17, job_id: 3, relpath: 'XDROOT/DISCMETA.XML', size: 9, status: 'ignored', reason: 'support' },
      ])
      .run();
    expect(countRetryableFiles(db, 3)).toBe(2);
  });
});

describe('retriedAs', () => {
  /** A retry of `of` on v1, ending `status`; `retryable` gives it a failed file. */
  function retry(id: number, of: number, status: string, retryable = false): void {
    db.insert(jobs).values({ id, volume_id: 'v1', status, retry_of: of }).run();
    db.insert(jobFiles).values({ id: id * 10, job_id: id, relpath: 'A.ARW', size: 1, status: retryable ? 'failed' : 'imported' }).run();
  }

  it('is null for a job nobody retried, and getJob carries it', () => {
    expect(retriedAs(db, 2)).toBeNull();
    expect(getJob(db, 2)!.retried_as).toBeNull();
  });

  it('is the latest retry of the chain, from any job in it', () => {
    retry(4, 2, 'partial', true);
    retry(5, 4, 'success');
    expect(retriedAs(db, 2)).toBe(5);
    expect(getJob(db, 2)!.retried_as).toBe(5);
    expect(getJob(db, 4)!.retried_as).toBe(5);
    expect(getJob(db, 5)!.retried_as).toBeNull();
  });

  it('counts a retry whatever its outcome, so every older job of the chain points at the latest', () => {
    for (const status of ['queued', 'running', 'success', 'partial', 'cancelled', 'failed']) {
      db.delete(jobFiles).where(eq(jobFiles.job_id, 4)).run();
      db.delete(jobs).where(eq(jobs.id, 4)).run();
      retry(4, 2, status);
      expect(retriedAs(db, 2), status).toBe(4);
    }
    retry(5, 4, 'cancelled');
    expect(retriedAs(db, 2)).toBe(5);
    expect(getJob(db, 4)!.retried_as).toBe(5);
    expect(getJob(db, 5)!.retried_as).toBeNull();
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

  it('never carries the destination a result recorded: a restic repository or an Immich address may hold credentials', () => {
    db.sqlite.prepare("UPDATE export_results SET destination = 'https://user:secret@immich.lan' WHERE job_id = 2").run();
    const everywhere = [
      listJobFiles(db, 2, fq()).items,
      allJobFiles(db, 2, fq()),
      [getJobFile(db, 2, 12)!],
    ].flat();
    const results = everywhere.flatMap((f) => f.results);
    expect(results.length).toBeGreaterThan(0);
    expect(results.filter((r) => 'destination' in r)).toEqual([]);
    expect(JSON.stringify(everywhere)).not.toContain('secret');
  });

  it('reads the export results of the page’s own files only', () => {
    const prepare = vi.spyOn(db.sqlite, 'prepare');
    const r = listJobFiles(db, 2, fq({ per_page: 1 }));
    expect(r.items.map((f) => [f.id, f.results.map((x) => x.exporter_id)])).toEqual([[12, ['nas', 'cloud']]]);
    const reads = prepare.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes('export_results'));
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatch(/file_rowid IN \(\?\)/);
  });
});

describe('pageOfRow', () => {
  it('is the page of the list that holds the row, in relpath order under the same filters', () => {
    // Job 2 in relpath order: 12, 13, then 14 (MISC/readme.txt, ignored).
    expect(pageOfRow(db, 2, 14, fq({ per_page: 1 }))).toBe(3);
    expect(pageOfRow(db, 2, 12, fq({ per_page: 1 }))).toBe(1);
    expect(pageOfRow(db, 2, 14, fq({ per_page: 2 }))).toBe(2);
    expect(pageOfRow(db, 2, 14, fq({ per_page: 1, q: 'readme' }))).toBe(1);
  });

  it('is undefined for a row the filters leave out, or one the job does not have', () => {
    expect(pageOfRow(db, 2, 14, fq({ per_page: 1, status: 'imported' }))).toBeUndefined();
    expect(pageOfRow(db, 2, 10, fq({ per_page: 1 }))).toBeUndefined(); // job 1's
    expect(pageOfRow(db, 2, 999, fq())).toBeUndefined();
  });
});

describe('jobFileCounts', () => {
  const none = { all: 0, pending: 0, imported: 0, partial: 0, failed: 0, skipped: 0, ignored: 0, cancelled: 0 };

  it('counts every state of the job, zero for those it has none of', () => {
    expect(jobFileCounts(db, 2)).toEqual({ ...none, all: 3, imported: 1, partial: 1, ignored: 1 });
    expect(jobFileCounts(db, 1)).toEqual({ ...none, all: 2, imported: 1, skipped: 1 });
    expect(jobFileCounts(db, 99)).toEqual(none);
  });

  it('is what a filtered page of files reports', () => {
    expect(listJobFiles(db, 1, fq({ q: 'nothing like it' })).counts).toEqual(jobFileCounts(db, 1));
  });

  it('counts a card job’s skipped rows, whatever its files_skipped column holds, with no unlisted count', () => {
    db.sqlite.prepare('UPDATE jobs SET files_skipped = 7 WHERE id = 1').run();
    expect(jobFileCounts(db, 1)).toEqual({ ...none, all: 2, imported: 1, skipped: 1 });
  });

  describe('a drop-folder job, which lists only the files it acted on', () => {
    beforeEach(() => {
      db.insert(volumes)
        .values([
          { id: 'drop-phone', label: 'phone', model: 'Drop folder', fstype: 'drop' },
          { id: 'drop-', label: 'drop', model: 'Drop folder', fstype: 'drop' },
        ])
        .run();
      db.insert(jobs)
        .values([
          { id: 4, volume_id: 'drop-phone', status: 'success', files_done: 1, files_skipped: 3 },
          { id: 5, volume_id: 'drop-', status: 'success', files_done: 1, files_skipped: 2 },
          { id: 6, volume_id: 'drop-phone', status: 'success', files_done: 1, files_skipped: 3 },
          { id: 7, volume_id: 'drop-phone', status: 'success', files_skipped: 1 },
        ])
        .run();
      db.insert(jobFiles)
        .values([
          { id: 16, job_id: 4, relpath: 'IMG_0004.HEIC', size: 7, status: 'imported' },
          { id: 17, job_id: 5, relpath: 'IMG_0005.HEIC', size: 7, status: 'imported' },
          { id: 18, job_id: 6, relpath: 'IMG_0006.HEIC', size: 7, status: 'imported' },
          // A new file every exporter found already at the destination: listed, and counted as skipped.
          { id: 19, job_id: 6, relpath: 'IMG_0007.HEIC', size: 7, status: 'skipped', reason: 'at_destination' },
          { id: 20, job_id: 7, relpath: 'IMG_0008.HEIC', size: 7, status: 'skipped', reason: 'at_destination' },
        ])
        .run();
    });

    it('takes Skipped from the job, every one of them unlisted; All stays the listed rows', () => {
      expect(jobFileCounts(db, 4)).toEqual({ ...none, all: 1, imported: 1, skipped: 3, skippedUnlisted: 3 });
    });

    it('does the same for the root card, drop-', () => {
      expect(jobFileCounts(db, 5)).toEqual({ ...none, all: 1, imported: 1, skipped: 2, skippedUnlisted: 2 });
    });

    it('tells the listed skipped rows (at_destination) from the unlisted ones', () => {
      expect(jobFileCounts(db, 6)).toEqual({ ...none, all: 2, imported: 1, skipped: 3, skippedUnlisted: 2 });
    });

    it('has none unlisted when every skipped file is listed', () => {
      expect(jobFileCounts(db, 7)).toEqual({ ...none, all: 1, skipped: 1, skippedUnlisted: 0 });
    });

    it('never counts fewer skipped than the listed rows, nor below zero unlisted', () => {
      db.sqlite.prepare('UPDATE jobs SET files_skipped = 0 WHERE id = 7').run();
      expect(jobFileCounts(db, 7)).toEqual({ ...none, all: 1, skipped: 1, skippedUnlisted: 0 });
    });

    it('is what the job’s files API reports beside its one listed row', () => {
      expect(listJobFiles(db, 4, fq())).toMatchObject({ total: 1, counts: { all: 1, skipped: 3, skippedUnlisted: 3 } });
    });
  });
});

describe('allJobFiles', () => {
  it('returns every file matching the filters, unpaged, with its results', () => {
    const all = allJobFiles(db, 2, {});
    expect(all.map((f) => f.id)).toEqual([12, 13, 14]);
    expect(all.find((f) => f.id === 12)!.results.map((r) => r.exporter_id)).toEqual(['nas', 'cloud']);
    expect(allJobFiles(db, 2, { status: 'imported' }).map((f) => f.id)).toEqual([13]);
    expect(allJobFiles(db, 2, { exporter: 'cloud' }).map((f) => f.id)).toEqual([12]);
    expect(allJobFiles(db, 2, { q: 'README' }).map((f) => f.id)).toEqual([14]);
    expect(allJobFiles(db, 99, {})).toEqual([]);
  });

  it('attaches results across more files than one IN list holds', () => {
    db.insert(jobs).values({ id: 5, volume_id: 'v1', status: 'success', exporters: JSON.stringify(['nas']) }).run();
    const file = db.sqlite.prepare("INSERT INTO job_files (id, job_id, relpath, size, status) VALUES (?, 5, ?, 1, 'imported')");
    const result = db.sqlite.prepare(
      "INSERT INTO export_results (job_id, file_rowid, exporter_id, status, location, verified) VALUES (5, ?, 'nas', 'done', ?, 1)",
    );
    db.sqlite.transaction(() => {
      for (let i = 0; i < 1203; i++) {
        file.run(1000 + i, `DCIM/${String(i).padStart(4, '0')}.JPG`);
        result.run(1000 + i, `/dest/${1000 + i}`);
      }
    })();
    const items = allJobFiles(db, 5, {});
    expect(items).toHaveLength(1203);
    expect(items.filter((f) => f.results.length !== 1 || f.results[0]!.location !== `/dest/${f.id}`)).toEqual([]);
  });
});

describe('getJobFile', () => {
  it('returns the file with results, or null', () => {
    expect(getJobFile(db, 2, 12)!.results).toHaveLength(2);
    expect(getJobFile(db, 1, 12)).toBeNull();
    expect(getJobFile(db, 2, 999)).toBeNull();
  });
});

describe('thumbStripFiles', () => {
  beforeEach(() => {
    db.insert(jobs)
      .values([
        { id: 5, volume_id: 'v1', status: 'success', started_at: '2026-10-04T10:00:00Z' },
        { id: 6, volume_id: 'v1', status: 'partial', started_at: '2026-10-05T10:00:00Z' },
      ])
      .run();
    const again = { status: 'skipped', reason: 'already_imported', previous_job_id: 5 };
    db.insert(jobFiles)
      .values([
        { id: 50, job_id: 5, relpath: 'DCIM/A.JPG', size: 1, mtime: 1, status: 'imported', thumb: 1 },
        { id: 51, job_id: 5, relpath: 'DCIM/B.MP4', size: 2, mtime: 2, status: 'imported', thumb: 0 },
        { id: 60, job_id: 6, relpath: 'DCIM/Z.JPG', size: 3, mtime: 3, status: 'imported', thumb: 1 },
        { id: 61, job_id: 6, relpath: 'DCIM/A.JPG', size: 1, mtime: 1, ...again },
        { id: 62, job_id: 6, relpath: 'DCIM/B.MP4', size: 2, mtime: 2, ...again },
        { id: 63, job_id: 6, relpath: 'MISC/notes.txt', size: 4, mtime: 4, status: 'ignored', reason: 'file_type' },
        { id: 64, job_id: 6, relpath: 'DCIM/C.mov', size: 5, mtime: 5, status: 'failed', thumb: 0 },
        { id: 65, job_id: 6, relpath: 'DCIM/A.JPG', size: 1, mtime: 9, ...again },
      ])
      .run();
  });

  it('lists every file but the ignored ones by rowid, with its relpath (its tile name) and its kind from it', () => {
    expect(thumbStripFiles(db, 6).map(({ rowid, relpath, kind }) => ({ rowid, relpath, kind }))).toEqual([
      { rowid: 60, relpath: 'DCIM/Z.JPG', kind: 'photo' },
      { rowid: 61, relpath: 'DCIM/A.JPG', kind: 'photo' },
      { rowid: 62, relpath: 'DCIM/B.MP4', kind: 'video' },
      { rowid: 64, relpath: 'DCIM/C.mov', kind: 'video' },
      { rowid: 65, relpath: 'DCIM/A.JPG', kind: 'photo' },
    ]);
    expect(thumbStripFiles(db, 99)).toEqual([]);
  });

  it('marks a tile skipped by the file\'s own state, whatever the reason, for the job page\'s "Hide skipped"', () => {
    db.sqlite.prepare("UPDATE job_files SET status = 'skipped', reason = 'not_taken' WHERE id = 64").run();
    db.sqlite.prepare("UPDATE job_files SET status = 'skipped', reason = 'duplicate' WHERE id = 60").run();
    db.sqlite.prepare('UPDATE job_files SET status = NULL, reason = NULL WHERE id = 65').run();
    expect(thumbStripFiles(db, 6).map(({ rowid, skipped }) => [rowid, skipped])).toEqual([
      [60, true], // duplicate
      [61, true], // already imported
      [62, true],
      [64, true], // not taken
      [65, false], // no state yet
    ]);
    expect(thumbStripFiles(db, 5).map(({ rowid, skipped }) => [rowid, skipped])).toEqual([
      [50, false],
      [51, false],
    ]);
  });

  it('pages the strip by rowid: a limit, and the rows after a cursor, ignored ones never counted', () => {
    db.insert(jobs).values({ id: 8, volume_id: 'v1', status: 'success', started_at: '2026-10-07T10:00:00Z' }).run();
    db.insert(jobFiles)
      .values(
        Array.from({ length: 150 }, (_, i) => ({
          id: 1000 + i,
          job_id: 8,
          relpath: `DCIM/IMG_${i}.JPG`,
          size: i,
          mtime: i,
          // Every 10th file is ignored: it is neither in a page nor in the total.
          status: i % 10 === 0 ? 'ignored' : 'imported',
        })),
      )
      .run();
    expect(thumbStripTotal(db, 8)).toBe(135);
    const first = thumbStripFiles(db, 8, { limit: 60 });
    expect(first).toHaveLength(60);
    expect(first.some((f) => f.relpath === 'DCIM/IMG_10.JPG')).toBe(false);
    const second = thumbStripFiles(db, 8, { after: first.at(-1)!.rowid, limit: 60 });
    const third = thumbStripFiles(db, 8, { after: second.at(-1)!.rowid, limit: 60 });
    expect([second.length, third.length]).toEqual([60, 15]);
    const rowids = [...first, ...second, ...third].map((f) => f.rowid);
    expect(rowids).toEqual(rowids.toSorted((a, b) => a - b)); // in order, none twice
    expect(new Set(rowids).size).toBe(135);
    expect(thumbStripFiles(db, 8, { after: third.at(-1)!.rowid })).toEqual([]);
    expect(thumbStripFiles(db, 8)).toHaveLength(60); // the page size is the default
    // The page function guards its own numbers: a NaN, negative or oversized one means the defaults, never a failed statement.
    expect(thumbStripFiles(db, 8, { after: Number.NaN, limit: Number.NaN })).toHaveLength(60);
    expect(thumbStripFiles(db, 8, { after: -5, limit: 0 })).toHaveLength(60);
    expect(thumbStripTotal(db, 6)).toBe(5);
    expect(thumbStripTotal(db, 99)).toBe(0);
  });

  it('caps a page at 200 tiles, however many are asked for', () => {
    db.insert(jobs).values({ id: 9, volume_id: 'v1', status: 'success', started_at: '2026-10-08T10:00:00Z' }).run();
    db.insert(jobFiles)
      .values(Array.from({ length: 250 }, (_, i) => ({ id: 2000 + i, job_id: 9, relpath: `DCIM/IMG_${i}.JPG`, size: i, mtime: i, status: 'imported' })))
      .run();
    expect(thumbStripFiles(db, 9, { limit: 100_000 })).toHaveLength(200);
    expect(thumbStripFiles(db, 9, { limit: 200 })).toHaveLength(200);
    expect(thumbStripFiles(db, 9, { limit: 201 })).toHaveLength(200);
    expect(thumbStripFiles(db, 9, { limit: 120 })).toHaveLength(120);
  });

  it('counts the job’s own rows with a thumbnail made, ignored rows left out: the strip refreshes when it changes', () => {
    // Job 6 has one thumbnail of its own (row 60); its skipped rows take theirs from job 5 and never change.
    expect(thumbStripReady(db, 6)).toBe(1);
    db.sqlite.prepare('UPDATE job_files SET thumb = 1 WHERE id IN (63, 64)').run(); // 63 is ignored: not counted
    expect(thumbStripReady(db, 6)).toBe(2);
    expect(thumbStripReady(db, 99)).toBe(0);
  });

  it('flags a thumbnail by the file’s own row, or for one skipped as already imported by the importing job’s matching row', () => {
    expect(thumbStripFiles(db, 6).map(({ rowid, thumb }) => ({ rowid, thumb }))).toEqual([
      { rowid: 60, thumb: true },
      { rowid: 61, thumb: true }, // job 5's row 50 has one
      { rowid: 62, thumb: false }, // job 5's row 51 has none
      { rowid: 64, thumb: false },
      { rowid: 65, thumb: false }, // another mtime: no row of job 5 matches
    ]);
  });

  it('takes a skipped file’s thumbnail from the importing job, or the store’s of the same content, never from another job’s row by its name alone', () => {
    // Job 7 imported B.MP4 again (its history forgotten) and made a thumbnail; row 62 names job 5.
    db.insert(jobs).values({ id: 7, volume_id: 'v1', status: 'success', started_at: '2026-10-06T10:00:00Z' }).run();
    db.insert(jobFiles).values({ id: 70, job_id: 7, relpath: 'DCIM/B.MP4', size: 2, mtime: 2, status: 'imported', thumb: 1 }).run();

    expect(thumbStripFiles(db, 6).find((f) => f.rowid === 62)).toMatchObject({ thumb: false });
    expect(thumbSource(db, 62)).toBeNull();
    expect(thumbSource(db, 61)).toEqual({ jobId: 5, rowid: 50, thumb: 1, checksum: null });
  });

  it('finds the importing row by relpath and job, not by scanning the importing job (and the route’s lookup too)', () => {
    // A 10,000-file card imported again would otherwise scan job 5's rows once per skipped file,
    // and a relpath alone would walk every job that imported a file of that name.
    const prepare = vi.spyOn(db.sqlite, 'prepare');
    thumbStripFiles(db, 6);
    thumbSource(db, 61);
    const statements = prepare.mock.calls.map(([sql]) => sql);
    prepare.mockRestore();
    expect(statements).toHaveLength(2);
    // thumbStripFiles binds the job, the cursor and the limit; thumbSource its one rowid.
    for (const [i, sql] of statements.entries()) {
      const bindings = i === 0 ? [6, 0, 60] : [6];
      const plan = (db.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...bindings) as Array<{ detail: string }>).map((r) => r.detail);
      // The importing row is looked for twice (its thumbnail, then its checksum), each time by the relpath-job index;
      // the rows of the same content by the checksum index.
      const searches = plan.filter((d) => /\b[ps]\b/.test(d));
      expect(searches, sql).toEqual([
        'SEARCH p USING INDEX ix_job_files_relpath_job (relpath=? AND job_id=?)',
        'SEARCH s USING INDEX ix_job_files_checksum (checksum=?)',
        'SEARCH p USING INDEX ix_job_files_relpath_job (relpath=? AND job_id=?)',
      ]);
    }
  });

  describe('a thumbnail kept by checksum', () => {
    const sum = (c: string): string => c.repeat(32);
    const again = { status: 'skipped', reason: 'already_imported', previous_job_id: 12 };

    beforeEach(() => {
      db.insert(jobs)
        .values([11, 12, 13].map((id) => ({ id, volume_id: 'v1', status: 'success', started_at: `2026-10-${id}T10:00:00Z` })))
        .run();
      db.insert(jobFiles)
        .values([
          // Job 11, the job whose strip is read.
          { id: 300, job_id: 11, relpath: 'DCIM/own-store.JPG', size: 300, mtime: 300, status: 'imported', thumb: 160, checksum: sum('a') },
          { id: 301, job_id: 11, relpath: 'DCIM/own-folder.JPG', size: 301, mtime: 301, status: 'imported', thumb: 1 },
          { id: 302, job_id: 11, relpath: 'DCIM/I1.JPG', size: 11, mtime: 11, ...again },
          { id: 303, job_id: 11, relpath: 'DCIM/I2.JPG', size: 12, mtime: 12, ...again },
          { id: 304, job_id: 11, relpath: 'DCIM/old.JPG', size: 304, mtime: 304, status: 'imported', thumb: 0, checksum: sum('d') },
          { id: 305, job_id: 11, relpath: 'DCIM/no-sum.JPG', size: 305, mtime: 305, status: 'imported', thumb: 0 },
          { id: 306, job_id: 11, relpath: 'DCIM/alone.JPG', size: 306, mtime: 306, status: 'imported', thumb: 0, checksum: sum('e') },
          // Job 12 imported I1 (its thumbnail is the store's) and I2 (it made none, but its checksum is another row's).
          { id: 310, job_id: 12, relpath: 'DCIM/I1.JPG', size: 11, mtime: 11, status: 'imported', thumb: 160, checksum: sum('b') },
          { id: 311, job_id: 12, relpath: 'DCIM/I2.JPG', size: 12, mtime: 12, status: 'imported', thumb: 0, checksum: sum('c') },
          // Job 13 holds the same contents: a per-job thumbnail is never taken for a content, the lowest store row is.
          { id: 312, job_id: 13, relpath: 'DCIM/x1.JPG', size: 1, mtime: 1, status: 'imported', thumb: 160, checksum: sum('c') },
          { id: 313, job_id: 13, relpath: 'DCIM/x2.JPG', size: 2, mtime: 2, status: 'imported', thumb: 1, checksum: sum('d') },
          { id: 314, job_id: 13, relpath: 'DCIM/x3.JPG', size: 3, mtime: 3, status: 'imported', thumb: 96, checksum: sum('d') },
          { id: 315, job_id: 13, relpath: 'DCIM/x4.JPG', size: 4, mtime: 4, status: 'imported', thumb: 160, checksum: sum('d') },
        ])
        .run();
    });

    it('shows the row’s own thumbnail first: a store size or the job’s folder', () => {
      expect(thumbSource(db, 300)).toEqual({ jobId: 11, rowid: 300, thumb: 160, checksum: sum('a') });
      expect(thumbSource(db, 301)).toEqual({ jobId: 11, rowid: 301, thumb: 1, checksum: null });
    });

    it('shows a file skipped as already imported the importing row’s thumbnail, else the store’s of the importing row’s checksum', () => {
      expect(thumbSource(db, 302)).toEqual({ jobId: 12, rowid: 310, thumb: 160, checksum: sum('b') });
      expect(thumbSource(db, 303)).toEqual({ jobId: 13, rowid: 312, thumb: 160, checksum: sum('c') });
    });

    it('shows an older row with a checksum and none of its own the lowest row of the same content that has a store thumbnail', () => {
      // Row 313 holds the content too but has a per-job thumbnail (1): it is not taken. 314 and 315 are higher.
      expect(thumbSource(db, 304)).toEqual({ jobId: 13, rowid: 314, thumb: 96, checksum: sum('d') });
    });

    it('shows a skipped file the store thumbnail of its own checksum before the importing row’s, when the two differ', () => {
      db.insert(jobFiles)
        .values([
          { id: 316, job_id: 12, relpath: 'DCIM/I3.JPG', size: 13, mtime: 13, status: 'imported', thumb: 0, checksum: sum('g') },
          { id: 317, job_id: 13, relpath: 'DCIM/x5.JPG', size: 5, mtime: 5, status: 'imported', thumb: 160, checksum: sum('g') },
          { id: 318, job_id: 13, relpath: 'DCIM/x6.JPG', size: 6, mtime: 6, status: 'imported', thumb: 160, checksum: sum('f') },
          { id: 320, job_id: 11, relpath: 'DCIM/I3.JPG', size: 13, mtime: 13, ...again, checksum: sum('f') },
        ])
        .run();
      expect(thumbSource(db, 320)).toEqual({ jobId: 13, rowid: 318, thumb: 160, checksum: sum('f') });
    });

    it('shows nothing for a row with no thumbnail and no checksum, or a content nobody has a store thumbnail of', () => {
      expect(thumbSource(db, 305)).toBeNull();
      expect(thumbSource(db, 306)).toBeNull();
    });

    it('flags the strip’s tiles the same way', () => {
      expect(thumbStripFiles(db, 11).map(({ rowid, thumb }) => [rowid, thumb])).toEqual([
        [300, true],
        [301, true],
        [302, true],
        [303, true],
        [304, true],
        [305, false],
        [306, false],
      ]);
    });

    it('counts the job’s rows with any thumbnail, a store one too', () => {
      expect(thumbStripReady(db, 11)).toBe(2); // 300 and 301; the others show another row's
    });
  });
});

describe('jobFilesTree', () => {
  it('nests folders with recursive counts, sorted', () => {
    const tree = jobFilesTree(listJobFiles(db, 1, fq()).items.concat(listJobFiles(db, 2, fq()).items));
    expect(tree).toEqual({
      name: '/',
      count: 5,
      skipped: 1,
      children: [
        {
          name: 'DCIM',
          count: 4,
          skipped: 1,
          children: [
            { name: '100MSDCF', count: 2, skipped: 1 },
            { name: '101MSDCF', count: 2, skipped: 0 },
          ],
        },
        { name: 'MISC', count: 1, skipped: 0 },
      ],
    });
  });

  describe('the skipped files beneath each folder (what the job page Hide skipped box needs, additive)', () => {
    /** A job of its own: folders all skipped, mixed, nested all-skipped inside a mixed one, one with none, a file at the root. */
    function skippedJob(): number {
      db.insert(jobs).values({ id: 4, volume_id: 'v3', status: 'success', started_at: '2026-10-04T10:00:00Z' }).run();
      const file = (relpath: string, status: string | null, reason: string | null = null) => ({ job_id: 4, relpath, size: 1, status, reason });
      db.insert(jobFiles)
        .values([
          file('A/s1.JPG', 'skipped', 'already_imported'),
          file('A/s2.JPG', 'skipped', 'at_destination'),
          file('B/i.JPG', 'imported'),
          file('B/s.JPG', 'skipped', 'duplicate'),
          file('C/ok.JPG', 'imported'),
          file('C/inner/s1.JPG', 'skipped', 'not_taken'),
          file('C/inner/s2.JPG', 'skipped', 'merged'),
          file('D/x.JPG', 'imported'),
          file('E/f.JPG', 'failed'),
          file('E/n.JPG', null),
          file('E/g.JPG', 'ignored', 'file_type'),
          file('root.JPG', 'skipped', 'already_imported'),
        ])
        .run();
      return 4;
    }
    const treeOf = (id: number, o: Partial<JobFilesQuery> = {}) => jobFilesTree(allJobFiles(db, id, fq(o)));
    const find = (nodes: TreeNode[] | undefined, name: string): TreeNode | undefined => nodes?.find((n) => n.name === name);

    it('counts skipped files at the depth it counts files: an all-skipped folder, a mixed one, a nested all-skipped one in a mixed one', () => {
      const tree = treeOf(skippedJob());
      expect(tree).toMatchObject({ name: '/', count: 12, skipped: 6 });
      expect(find(tree.children, 'A')).toEqual({ name: 'A', count: 2, skipped: 2 });
      expect(find(tree.children, 'B')).toEqual({ name: 'B', count: 2, skipped: 1 });
      const c = find(tree.children, 'C');
      expect(c).toMatchObject({ count: 3, skipped: 2 });
      expect(find(c?.children, 'inner')).toEqual({ name: 'inner', count: 2, skipped: 2 });
      expect(find(tree.children, 'D')).toEqual({ name: 'D', count: 1, skipped: 0 });
    });

    it('counts only status skipped: failed, ignored and no status at all are not skipped', () => {
      const tree = treeOf(skippedJob());
      expect(find(tree.children, 'E')).toEqual({ name: 'E', count: 3, skipped: 0 });
    });

    it('follows the filters the tree already takes: Imported has none, Skipped is every file, a search narrows both numbers', () => {
      const id = skippedJob();
      expect(treeOf(id, { status: 'imported' })).toMatchObject({ count: 3, skipped: 0 });
      const onlySkipped = treeOf(id, { status: 'skipped' });
      expect(onlySkipped).toMatchObject({ count: 6, skipped: 6 });
      expect(find(onlySkipped.children, 'B')).toEqual({ name: 'B', count: 1, skipped: 1 });
      const searched = treeOf(id, { q: 's1' });
      expect(find(searched.children, 'A')).toEqual({ name: 'A', count: 1, skipped: 1 });
      expect(find(searched.children, 'B')).toBeUndefined();
    });

    it('changes nothing an existing client reads: the names, the counts and the nesting are what they were, the order too', () => {
      const bare = (node: TreeNode): unknown => ({
        name: node.name,
        count: node.count,
        ...(node.children === undefined ? {} : { children: node.children.map(bare) }),
      });
      expect(bare(treeOf(skippedJob()))).toEqual({
        name: '/',
        count: 12,
        children: [
          { name: 'A', count: 2 },
          { name: 'B', count: 2 },
          { name: 'C', count: 3, children: [{ name: 'inner', count: 2 }] },
          { name: 'D', count: 1 },
          { name: 'E', count: 3 },
        ],
      });
    });

    it('is zero everywhere for a job with nothing skipped, and says so rather than leaving the field out', () => {
      const tree = treeOf(2);
      expect(tree.skipped).toBe(0);
      expect(find(tree.children, 'MISC')?.skipped).toBe(0);
    });
  });
});

describe('jobFilesCsv', () => {
  const nasAndCloud = [
    { id: 'nas', type: 'rclone' },
    { id: 'cloud', type: 's3' },
  ];

  it('starts with the header, quotes fields and ends with a newline', () => {
    const items = listJobFiles(db, 2, fq()).items;
    const csv = jobFilesCsv(items, nasAndCloud);
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe('relpath,size,status,reason,taken_at,camera,checksum,variant,nas_status,nas_location,cloud_status,cloud_location');
    expect(lines).toHaveLength(5);
    expect(lines[2]).toBe('"DCIM/101MSDCF/a%b,""c"".JPG",5,imported,,,"x,y",,,skipped,"has,comma",,');
    expect(lines[1]).toBe('DCIM/101MSDCF/IMG_1.JPG,5,partial,,,,,,done,/nas/b,failed,');
    expect(lines[4]).toBe('');
  });

  it("gives each derived file's results a line of their own, under the original's and named by their variant", () => {
    db.insert(jobs)
      .values({
        id: 4, volume_id: 'v1', status: 'partial', exporters: JSON.stringify(['nas', 'photos', 'b2']),
        started_at: '2026-10-04T10:00:00Z',
      })
      .run();
    db.insert(jobFiles)
      .values([
        { id: 40, job_id: 4, relpath: 'DCIM/MOV00004.MOV', size: 9, status: 'imported' },
        { id: 41, job_id: 4, relpath: 'DCIM/DSC04512.JPG', size: 5, status: 'skipped', reason: 'already_imported' },
      ])
      .run();
    db.insert(exportResults)
      .values([
        { file_rowid: 40, exporter_id: 'nas', status: 'done', location: '/nas/2026/MOV00004.MOV' },
        { file_rowid: 40, exporter_id: 'photos', status: 'done', location: 'asset-1' },
        { file_rowid: 40, exporter_id: 'b2', status: 'done', location: 'b2:photos/2026/MOV00004.MOV' },
        { file_rowid: 40, exporter_id: 'nas', status: 'done', location: 'proxy:/nas/proxy/2026/MOV00004.mp4' },
        { file_rowid: 40, exporter_id: 'photos', status: 'done', location: 'proxy:asset-2' },
        // A failed derived result is stored as its bare variant, so it lands on that variant's line.
        { file_rowid: 40, exporter_id: 'b2', status: 'failed', location: 'proxy:', error: 'quota exceeded' },
        { file_rowid: 40, exporter_id: 'gone', status: 'done', location: 'proxy:elsewhere' },
      ].map((r) => ({ job_id: 4, verified: 0, ...r })))
      .run();
    const exporters = [
      { id: 'nas', type: 'folder' },
      { id: 'photos', type: 'immich' },
      { id: 'b2', type: 'rclone' },
    ];
    expect(jobFilesCsv(allJobFiles(db, 4, {}), exporters).split('\r\n')).toEqual([
      'relpath,size,status,reason,taken_at,camera,checksum,variant,nas_status,nas_location,photos_status,photos_location,b2_status,b2_location',
      'DCIM/DSC04512.JPG,5,skipped,already_imported,,,,,,,,,,',
      'DCIM/MOV00004.MOV,9,imported,,,,,,done,/nas/2026/MOV00004.MOV,done,asset-1,done,b2:photos/2026/MOV00004.MOV',
      'DCIM/MOV00004.MOV,9,imported,,,,,proxy,done,/nas/proxy/2026/MOV00004.mp4,done,asset-2,failed,',
      '',
    ]);
  });

  it("keeps the original's line for its own results when a derived file's failure came first", () => {
    db.insert(jobs).values({ id: 4, volume_id: 'v1', status: 'partial', exporters: JSON.stringify(['nas']) }).run();
    db.insert(jobFiles).values({ id: 40, job_id: 4, relpath: 'DCIM/MOV00004.MOV', size: 9, status: 'failed' }).run();
    db.insert(exportResults)
      .values([
        { file_rowid: 40, exporter_id: 'nas', status: 'failed', location: 'proxy:', error: 'disk full' },
        { file_rowid: 40, exporter_id: 'nas', status: 'done', location: '/nas/2026/MOV00004.MOV' },
      ].map((r) => ({ job_id: 4, verified: 0, ...r })))
      .run();
    expect(jobFilesCsv(allJobFiles(db, 4, {}), [{ id: 'nas', type: 'folder' }]).split('\r\n')).toEqual([
      'relpath,size,status,reason,taken_at,camera,checksum,variant,nas_status,nas_location',
      'DCIM/MOV00004.MOV,9,failed,,,,,,done,/nas/2026/MOV00004.MOV',
      'DCIM/MOV00004.MOV,9,failed,,,,,proxy,failed,',
      '',
    ]);
  });

  it("prefixes a cell a spreadsheet would read as a formula with '", () => {
    const file = (o: Partial<JobFileItem>): JobFileItem => ({
      id: 1, job_id: 1, relpath: null, size: 5, mtime: null, taken_at: null, camera: null, thumb: 0, checksum: null,
      status: 'imported', reason: null, previous_job_id: null, error: null, support: null, merged_head: null, results: [], ...o,
    });
    const result = { job_id: 1, file_rowid: 1, exporter_id: 'nas', status: 'done', verified: 1, error: null, variant: null };
    const csv = jobFilesCsv(
      [
        file({ relpath: '=HYPERLINK("http://x")', camera: '+cmd' }),
        file({
          relpath: '-2+3',
          camera: '@SUM(A1)',
          results: [
            { ...result, location: '=evil' },
            { ...result, location: 'proxy:=evil' },
          ],
        }),
        file({ relpath: '\tTAB', camera: '\rCR' }),
        file({ relpath: 'DCIM/=ok.JPG', camera: 'A7 -2', size: -1, results: [{ ...result, location: '/nas/a' }] }),
      ],
      [{ id: 'nas', type: 'folder' }],
    );
    expect(csv.split('\r\n')).toEqual([
      'relpath,size,status,reason,taken_at,camera,checksum,variant,nas_status,nas_location',
      `"'=HYPERLINK(""http://x"")",5,imported,,,'+cmd,,,,`,
      "'-2+3,5,imported,,,'@SUM(A1),,,done,'=evil",
      "'-2+3,5,imported,,,'@SUM(A1),,proxy,done,'=evil",
      `'\tTAB,5,imported,,,"'\rCR",,,,`,
      'DCIM/=ok.JPG,-1,imported,,,A7 -2,,,done,/nas/a',
      '',
    ]);
  });
});

describe('jobLog', () => {
  it('orders by ts then insertion, each row with its rowid', () => {
    const rows = readJobLog(db, 1);
    expect(rows.map((l) => [l.rowid, l.line])).toEqual([[1, 'one'], [2, 'two'], [3, 'three']]);
    expect(rows[0]).toEqual({ rowid: 1, job_id: 1, ts: '2026-10-01T10:00:01Z', level: 'info', line: 'one' });
  });

  it('keeps the lines written in the cursor’s own millisecond', () => {
    expect(readJobLog(db, 1, '2026-10-01T10:00:02Z').map((l) => [l.rowid, l.line])).toEqual([[2, 'two'], [3, 'three']]);
    expect(readJobLog(db, 1, '2026-10-01T10:00:01Z').map((l) => l.line)).toEqual(['one', 'two', 'three']);
    expect(readJobLog(db, 1, '2026-10-01T10:00:03Z')).toEqual([]);
  });
});

describe('destinationFolders', () => {
  const folders = {
    ...snapshot,
    exporters: [
      { id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0, config: {} },
      { id: 'usb', type: 'folder', name: 'USB', enabled: true, order: 1, config: {} },
      { id: 'cloud', type: 'immich', name: 'Cloud', enabled: true, order: 2, config: {} },
    ],
  };
  type Result = typeof exportResults.$inferInsert;
  const destinationOf = (...rows: Result[]): DestinationFolder[] => {
    if (rows.length > 0) db.insert(exportResults).values(rows.map((r) => ({ job_id: 4, ...r }))).run();
    return destinationFolders(db, getJob(db, 4)!);
  };

  beforeEach(() => {
    db.insert(jobs)
      .values({
        id: 4, volume_id: 'v1', status: 'partial', exporters: JSON.stringify(['nas', 'usb', 'cloud']),
        started_at: '2026-10-04T10:00:00Z', settings_snapshot: JSON.stringify(folders),
      })
      .run();
    db.insert(jobFiles)
      .values([40, 41, 42].map((id) => ({ id, job_id: 4, relpath: `DCIM/${id}.JPG`, status: 'imported' })))
      .run();
  });

  it('is the deepest directory shared by every done location of a folder exporter', () => {
    expect(
      destinationOf(
        { file_rowid: 40, exporter_id: 'nas', status: 'done', location: '/photos/2026/10/01/40.JPG' },
        { file_rowid: 41, exporter_id: 'nas', status: 'done', location: '/photos/2026/10/02/41.JPG' },
        { file_rowid: 42, exporter_id: 'nas', status: 'skipped', location: '/old/42.JPG' },
        { file_rowid: 42, exporter_id: 'nas', status: 'failed', location: '/tmp/42.JPG' },
        { file_rowid: 40, exporter_id: 'cloud', status: 'done', location: 'asset-40' },
      ),
    ).toEqual([{ exporterId: 'nas', name: 'NAS', path: '/photos/2026/10' }]);
  });

  it('is the file’s own directory when one file landed', () => {
    expect(destinationOf({ file_rowid: 40, exporter_id: 'usb', status: 'done', location: '/mnt/usb/2026/40.JPG' })).toEqual([
      { exporterId: 'usb', name: 'USB', path: '/mnt/usb/2026' },
    ]);
  });

  it('gives each folder exporter its own folder, in the job’s exporter order, down to the root', () => {
    expect(
      destinationOf(
        { file_rowid: 40, exporter_id: 'usb', status: 'done', location: '/mnt/usb/2026/40.JPG' },
        { file_rowid: 40, exporter_id: 'nas', status: 'done', location: '/mnt/nas/2026/40.JPG' },
        { file_rowid: 41, exporter_id: 'nas', status: 'done', location: '/mnt/nas/2026/10/41.JPG' },
      ),
    ).toEqual([
      { exporterId: 'nas', name: 'NAS', path: '/mnt/nas/2026' },
      { exporterId: 'usb', name: 'USB', path: '/mnt/usb/2026' },
    ]);
    expect(destinationOf({ file_rowid: 41, exporter_id: 'usb', status: 'done', location: '/srv/41.JPG' })).toEqual([
      { exporterId: 'nas', name: 'NAS', path: '/mnt/nas/2026' },
      { exporterId: 'usb', name: 'USB', path: '/' },
    ]);
  });

  it('leaves out a folder exporter without a done location: none at all until one has', () => {
    expect(destinationOf()).toEqual([]);
    expect(
      destinationOf(
        { file_rowid: 40, exporter_id: 'cloud', status: 'done', location: 'asset-40' },
        { file_rowid: 41, exporter_id: 'nas', status: 'failed', location: '/photos/41.JPG' },
        { file_rowid: 42, exporter_id: 'nas', status: 'done', location: null },
      ),
    ).toEqual([]);
    expect(destinationOf({ file_rowid: 42, exporter_id: 'usb', status: 'done', location: 'relative/42.JPG' })).toEqual([
      { exporterId: 'usb', name: 'USB', path: 'relative' },
    ]);
    // Job 1's only exporter is not a folder; job 3 has none.
    expect(destinationFolders(db, getJob(db, 1)!)).toEqual([]);
    expect(destinationFolders(db, getJob(db, 3)!)).toEqual([]);
  });

  it("reads a derived file's location without its variant prefix", () => {
    expect(
      destinationOf(
        { file_rowid: 40, exporter_id: 'nas', status: 'done', location: '/mnt/nas/2026/10/01/40.MOV' },
        { file_rowid: 40, exporter_id: 'nas', status: 'done', location: 'proxy:/mnt/nas/proxy/2026/10/01/40.mp4' },
        // keep_original off: the derived file is all the exporter wrote.
        { file_rowid: 41, exporter_id: 'usb', status: 'done', location: 'proxy:/mnt/usb/proxy/2026/10/01/41.mp4' },
        { file_rowid: 42, exporter_id: 'usb', status: 'done', location: 'proxy:/mnt/usb/proxy/2026/10/02/42.mp4' },
      ),
    ).toEqual([
      { exporterId: 'nas', name: 'NAS', path: '/mnt/nas' },
      { exporterId: 'usb', name: 'USB', path: '/mnt/usb/proxy/2026/10' },
    ]);
  });
});

describe('recentJobs', () => {
  it('returns the newest n jobs', () => {
    expect(recentJobs(db, 2).map((j) => j.id)).toEqual([3, 2]);
    expect(recentJobs(db).map((j) => j.id)).toEqual([3, 2, 1]);
  });

  it('ships no settings snapshot to the dashboard', () => {
    for (const item of recentJobs(db)) {
      expect(item).not.toHaveProperty('settings_snapshot');
      expect(Object.keys(item)).toEqual(expect.arrayContaining(JOB_COLUMNS));
    }
  });
});
