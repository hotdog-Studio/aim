import { getTableColumns } from 'drizzle-orm';
import { indexedFilesSql, jobs } from '@aim/core/db';
import type { Db, ExportResultRow, JobFileRow, JobLogRow, JobRow, NotificationRow, VolumeRow } from '@aim/core/db';
import { isDropVolume } from '@aim/core/drop';
import { FILE_STATUSES } from '@aim/core/events';
import type { JobFilesQuery, JobsQuery, NotificationsQuery } from '@aim/core/events';
import type { TreeNode } from '@aim/core/layout';
import { mediaKindOf } from '@aim/core/media';
import type { MediaKind } from '@aim/core/media';
import { notificationHref } from '@aim/core/notifications';
import type { NotificationDelivery, NotificationLevel, NotificationView, NotifyEventName } from '@aim/core/notifications';
import { retryableCount } from '@aim/core/retry';
import { parseRules, resolveSettings, validateRules } from '@aim/core/rules';
import { THUMB_SIZE_MIN, normaliseSettings } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { isRecord } from '@aim/core/util';
import { STRIP_MAX_LIMIT, STRIP_PAGE_SIZE } from '../lib/thumb-strip.ts';
import { splitVariant } from '../lib/variant.ts';
import { localMidnightUtc, nextDate } from '../lib/zone.ts';

// The read side of the catalogue. The web never writes these tables; the worker does.

export interface VolumeListItem extends VolumeRow {
  job_count: number;
  file_count: number;
  last_job_at: string | null;
  rules_errors: string[];
}

export interface ExporterSummary {
  exporter_id: string;
  done: number;
  skipped: number;
  failed: number;
}

/** A job row for the lists. No `settings_snapshot`: list rows reach the browser, and only the detail reads it. */
export interface JobListItem extends Omit<JobRow, 'settings_snapshot'> {
  nickname: string | null;
  label: string | null;
  exporter_summary: ExporterSummary[];
}

export interface JobDetail extends Omit<JobListItem, 'exporter_summary'> {
  /**
   * Per exporter, in files; `verified` counts the files with a verified copy there, skipped ones included. `url`
   * is an Immich instance's `config.url` in the snapshot (not a secret): its result's asset link
   * starts from it. No other type's config reaches the client.
   */
  exporter_summary: Array<ExporterSummary & { name: string; type: string; url?: string; verified: number }>;
  /** Files that landed (imported or partial) with at least one verified copy that did not fail: the worker's `Counts.verified`. */
  files_verified: number;
  /** Files a retry would take (`countRetryableFiles`); Retry is disabled at zero. */
  files_retryable: number;
  /** The latest retry of this job's chain (`retriedAs`), or null when none retried it; Retry is disabled, linking it. */
  retried_as: number | null;
  snapshot: Record<string, unknown> | null;
}

/**
 * An export result as the web shows it. `destination` is left out on purpose: the worker records where a result landed (a restic
 * repository, an Immich address) to compare it later, and that may hold credentials, so it is never in a payload, an event or the UI.
 */
export type ExportResultView = Omit<ExportResultRow, 'destination'>;

export interface JobFileItem extends JobFileRow {
  results: ExportResultView[];
}

/** The files filters the list, the tree and the csv share; paging and format are the list's own. */
export type JobFilesFilter = Pick<JobFilesQuery, 'status' | 'exporter' | 'q'>;

/** A `job_log` row with SQLite's rowid, the reader's key for de-duplicating a polled log. */
export interface JobLogEntry extends JobLogRow {
  rowid: number;
}

/**
 * The settings document stored under key 'app', read as leniently as the worker reads it:
 * invalid fields fall back to their defaults, and a missing or unreadable row is the defaults.
 */
export function readStoredSettings(db: Db): AppSettings {
  return readStoredSettingsRow(db).settings;
}

/**
 * `readStoredSettings` with the row's revision (0 with no row), read in one statement so the two
 * belong together: a save compares its revision with this one.
 */
export function readStoredSettingsRow(db: Db): { settings: AppSettings; revision: number } {
  const row = db.sqlite.prepare("SELECT value, revision FROM settings WHERE key = 'app'").get() as
    | { value: string; revision: number }
    | undefined;
  return { settings: normaliseSettings(row?.value).settings, revision: row?.revision ?? 0 };
}

// --- shared helpers -------------------------------------------------------

type Param = string | number;

const LIKE_ESCAPED = String.raw`LIKE ? ESCAPE '\'`;

/** `%needle%` for a `LIKE_ESCAPED` match, with the LIKE wildcards in the needle escaped. */
function likeContains(needle: string): string {
  const escaped = needle.replaceAll(/[\\%_]/g, (c) => '\\' + c);
  return '%' + escaped + '%';
}

function whereOf(clauses: string[]): string {
  return clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
}

function pageClause(page: number, perPage: number): { sql: string; params: number[] } {
  return { sql: 'LIMIT ? OFFSET ?', params: [perPage, (page - 1) * perPage] };
}

/** `?, ?, ?` for an `IN (…)` list of `values`. */
function placeholders(values: readonly unknown[]): string {
  return values.map(() => '?').join(', ');
}

function parseJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function exporterIdsOf(job: Pick<JobRow, 'exporters'>): string[] {
  const parsed = parseJson(job.exporters);
  return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
}

/**
 * An exporter's files in a job by their results there: each file once per state, however many
 * results it has (the original's and each derived file's). A file whose original landed
 * and whose proxy failed counts as done and as failed, so the chip is red.
 */
function countResults(db: Db, jobId: number, exporterId: string): ExporterSummary & { verified: number } {
  const row = db.sqlite
    .prepare(
      `SELECT COUNT(DISTINCT CASE WHEN status = 'done' THEN file_rowid END) AS done,
              COUNT(DISTINCT CASE WHEN status = 'skipped' THEN file_rowid END) AS skipped,
              COUNT(DISTINCT CASE WHEN status = 'failed' THEN file_rowid END) AS failed,
              COUNT(DISTINCT CASE WHEN verified = 1 THEN file_rowid END) AS verified
         FROM export_results WHERE job_id = ? AND exporter_id = ?`,
    )
    .get(jobId, exporterId) as { done: number; skipped: number; failed: number; verified: number };
  return { exporter_id: exporterId, ...row };
}

/**
 * The job's verified files, each counted once however many exporters verified it: as the
 * worker's `verifiedFiles` (counters.ts), landed files (imported or partial) of this job with a
 * result that is verified and not failed (`IS NOT`, so a result with no status counts, as there).
 */
function countVerifiedFiles(db: Db, jobId: number): number {
  const row = db.sqlite
    .prepare(
      `SELECT COUNT(DISTINCT r.file_rowid) AS n
         FROM export_results r JOIN job_files f ON f.id = r.file_rowid AND f.job_id = r.job_id
        WHERE r.job_id = ? AND r.verified = 1 AND r.status IS NOT 'failed' AND f.status IN ('imported', 'partial')`,
    )
    .get(jobId) as { n: number };
  return row.n;
}

/**
 * The job's files a retry would take, by the worker's own rule (`retryRows` in `@aim/core/retry`, which the worker plans from):
 * `partial`, and `failed` with no reason (a support file whose copy failed keeps the reason `support`), and in a retry job the
 * files its cut left `cancelled` that still owe an instance that is enabled now. A card read error (`failed`/`read_error`)
 * is never retried.
 */
export function countRetryableFiles(db: Db, jobId: number): number {
  return retryableCount(db, jobId, () => enabledInstanceIds(db, jobId));
}

/** The ids of the instances enabled for the job's card now, in run order: the stored settings under the card's rules, as the worker resolves them. */
function enabledInstanceIds(db: Db, jobId: number): string[] {
  const row = db.sqlite
    .prepare('SELECT v.rules AS rules FROM jobs j LEFT JOIN volumes v ON v.id = j.volume_id WHERE j.id = ?')
    .get(jobId) as { rules: string | null } | undefined;
  return resolveSettings(readStoredSettings(db), parseRules(row?.rules ?? null)).exporters.map((i) => i.id);
}

/**
 * The latest retry of `jobId`'s chain, the job to retry instead, or null when none retried it: Retry is offered only
 * on the latest job of a chain, whatever its outcome, and the worker answers 409 "Retried as #N" for an older one. Walks from the job to
 * its retry and that one's, to the end (the worker's `retriedAs`, apps/worker/src/retry.ts).
 */
export function retriedAs(db: Db, jobId: number): number | null {
  const children = db.sqlite.prepare('SELECT id FROM jobs WHERE retry_of = ? ORDER BY id DESC');
  const seen = new Set<number>([jobId]);
  let latest: number | null = null;
  for (let id = jobId; ; ) {
    const next = (children.all(id) as Array<{ id: number }>).find((j) => !seen.has(j.id));
    if (next === undefined) return latest;
    seen.add(next.id);
    latest = next.id;
    id = next.id;
  }
}

/** Every jobs column except the settings snapshot, which only `getJob` reads. */
const JOB_COLUMNS = Object.values(getTableColumns(jobs))
  .filter((column) => column.name !== 'settings_snapshot')
  .map((column) => `j.${column.name}`)
  .join(', ');
const JOB_FROM = 'FROM jobs j LEFT JOIN volumes v ON v.id = j.volume_id';
const JOB_SELECT = `SELECT ${JOB_COLUMNS}, v.nickname AS nickname, v.label AS label ${JOB_FROM}`;

type JobBase = Omit<JobRow, 'settings_snapshot'> & { nickname: string | null; label: string | null };

function withSummary(db: Db, job: JobBase): JobListItem {
  const exporter_summary = exporterIdsOf(job).map((id) => {
    const { exporter_id, done, skipped, failed } = countResults(db, job.id, id);
    return { exporter_id, done, skipped, failed };
  });
  return { ...job, exporter_summary };
}

// --- volumes --------------------------------------------------------------

function rulesErrors(rules: string | null, settings: AppSettings): string[] {
  if (rules === null) return [];
  const parsed = parseRules(rules);
  return parsed === null ? ['Rules could not be read'] : validateRules(parsed, settings);
}

export function listVolumes(db: Db, settings: AppSettings): VolumeListItem[] {
  const rows = db.sqlite
    .prepare(
      `SELECT v.*,
              (SELECT COUNT(*) FROM jobs j WHERE j.volume_id = v.id) AS job_count,
              (${indexedFilesSql('v.id', true)}) AS file_count,
              (SELECT MAX(j.started_at) FROM jobs j WHERE j.volume_id = v.id) AS last_job_at
         FROM volumes v ORDER BY v.last_seen DESC`,
    )
    .all() as Array<VolumeRow & { job_count: number; file_count: number; last_job_at: string | null }>;
  return rows.map((row) => ({ ...row, rules_errors: rulesErrors(row.rules, settings) }));
}

// --- jobs -----------------------------------------------------------------

/**
 * A page of jobs, newest first. A date-only `from`/`to` (YYYY-MM-DD, the filter form's) is a
 * calendar day in `tz`, the container's zone in which the UI shows times: `from` starts
 * at that day's local midnight, `to` ends before the next day's. A full instant is compared as
 * given, and so is a date-shaped value that is no real date (2026-02-30).
 */
export function listJobs(
  db: Db,
  q: JobsQuery,
  tz = 'UTC',
): { items: JobListItem[]; total: number; page: number; per_page: number } {
  const clauses: string[] = [];
  const params: Param[] = [];
  if (q.status !== undefined) {
    clauses.push('j.status = ?');
    params.push(q.status);
  }
  if (q.volume !== undefined) {
    clauses.push('j.volume_id = ?');
    params.push(q.volume);
  }
  if (q.exporter !== undefined) {
    clauses.push('EXISTS (SELECT 1 FROM json_each(j.exporters) WHERE value = ?)');
    params.push(q.exporter);
  }
  if (q.q !== undefined) {
    clauses.push(`EXISTS (SELECT 1 FROM job_files f WHERE f.job_id = j.id AND f.relpath ${LIKE_ESCAPED})`);
    params.push(likeContains(q.q));
  }
  if (q.from !== undefined) {
    clauses.push('j.started_at >= ?');
    params.push(localMidnightUtc(q.from, tz) ?? q.from);
  }
  if (q.to !== undefined) {
    const next = nextDate(q.to);
    const end = next === undefined ? undefined : localMidnightUtc(next, tz);
    clauses.push(end === undefined ? 'j.started_at <= ?' : 'j.started_at < ?');
    params.push(end ?? q.to);
  }
  const where = whereOf(clauses);
  const total = (db.sqlite.prepare(`SELECT COUNT(*) AS n FROM jobs j ${where}`).get(...params) as { n: number }).n;
  const page = pageClause(q.page, q.per_page);
  const rows = db.sqlite
    .prepare(`${JOB_SELECT} ${where} ORDER BY j.started_at DESC, j.id DESC ${page.sql}`)
    .all(...params, ...page.params) as JobBase[];
  return { items: rows.map((row) => withSummary(db, row)), total, page: q.page, per_page: q.per_page };
}

export function recentJobs(db: Db, n = 5): JobListItem[] {
  const rows = db.sqlite.prepare(`${JOB_SELECT} ORDER BY j.started_at DESC, j.id DESC LIMIT ?`).all(n) as JobBase[];
  return rows.map((row) => withSummary(db, row));
}

/** The exporter types whose `config.url` the job page gets, for their results' asset links. */
const IMMICH_TYPES: ReadonlySet<string> = new Set(['immich', 'immich-cli']);

/** An Immich instance's `config.url`; undefined for any other type, or a url that is not text. */
function immichUrlOf(instance: SnapshotInstance | undefined): string | undefined {
  const url = instance?.config?.url;
  return typeof instance?.type === 'string' && IMMICH_TYPES.has(instance.type) && typeof url === 'string' ? url : undefined;
}

/** An exporter instance as a job's settings snapshot holds it; read leniently, every field may be off. */
interface SnapshotInstance {
  id?: unknown;
  name?: unknown;
  type?: unknown;
  config?: { url?: unknown } | null;
}

export function getJob(db: Db, id: number): JobDetail | null {
  const found = db.sqlite
    .prepare(`SELECT ${JOB_COLUMNS}, j.settings_snapshot, v.nickname AS nickname, v.label AS label ${JOB_FROM} WHERE j.id = ?`)
    .get(id) as (JobBase & Pick<JobRow, 'settings_snapshot'>) | undefined;
  if (!found) return null;
  // The raw text is parsed into `snapshot`; the response does not carry it twice.
  const { settings_snapshot, ...row } = found;
  const parsed = parseJson(settings_snapshot);
  const snapshot = isRecord(parsed) ? parsed : null;
  const instances = Array.isArray(snapshot?.exporters) ? (snapshot.exporters as SnapshotInstance[]) : [];
  const exporter_summary = exporterIdsOf(row).map((id) => {
    const instance = instances.find((e) => e.id === id);
    const url = immichUrlOf(instance);
    return {
      ...countResults(db, row.id, id),
      name: typeof instance?.name === 'string' ? instance.name : id,
      type: typeof instance?.type === 'string' ? instance.type : 'unknown',
      ...(url === undefined ? {} : { url }),
    };
  });
  return {
    ...row,
    exporter_summary,
    files_verified: countVerifiedFiles(db, row.id),
    files_retryable: countRetryableFiles(db, row.id),
    retried_as: retriedAs(db, row.id),
    snapshot,
  };
}

// --- notifications --------------------------------------------------------

/** A `notification_log` row as read for an entry's deliveries; `notifier_id` is never null for a row tied to an entry. */
interface DeliveryRow {
  notification_id: number;
  notifier_id: string;
  ok: number | null;
  error: string | null;
  ts: string | null;
}

/** The deliveries of these entries, per entry id, each in the order the instances were tried (insertion order). */
function deliveriesOf(db: Db, entryIds: number[]): Map<number, NotificationDelivery[]> {
  const byEntry = new Map<number, NotificationDelivery[]>();
  if (entryIds.length === 0) return byEntry;
  const rows = db.sqlite
    .prepare(
      `SELECT notification_id, notifier_id, ok, error, ts FROM notification_log
        WHERE notification_id IN (${placeholders(entryIds)}) ORDER BY rowid`,
    )
    .all(...entryIds) as DeliveryRow[];
  if (rows.length === 0) return byEntry; // no deliveries: the settings are not read
  const instances = new Map(readStoredSettings(db).notifiers.map((n) => [n.id, n]));
  for (const row of rows) {
    const instance = instances.get(row.notifier_id);
    const delivery: NotificationDelivery = {
      notifier_id: row.notifier_id,
      // A deleted instance shows its id; its type is no longer known.
      name: instance?.name ?? row.notifier_id,
      type: instance?.type ?? 'unknown',
      // null is "sending…".
      ok: row.ok === null ? null : row.ok === 1,
      ...(row.error === null ? {} : { error: row.error }),
      ...(row.ts === null ? {} : { ts: row.ts }),
    };
    const list = byEntry.get(row.notification_id) ?? [];
    list.push(delivery);
    byEntry.set(row.notification_id, list);
  }
  return byEntry;
}

type NotificationsPage = { items: NotificationView[]; total: number; page: number; per_page: number };

/** The `notifications` table is not there yet: an existing install between the container start and migration 0005. */
const noNotificationsTable = (error: unknown): boolean =>
  error instanceof Error && /no such table: notifications/.test(error.message);

/**
 * A page of the Notifications page's entries, newest first, as the live `notification` frame gives
 * them (`NotificationView`), each with its deliveries and its relative link. `show=unread`
 * lists the entries with no `read_at`. An empty page while migration 0005 has not made the table:
 * the page is guarded like the shell, and the stream fills it once the worker is up.
 */
export function listNotifications(db: Db, q: NotificationsQuery): NotificationsPage {
  try {
    return readNotifications(db, q);
  } catch (error) {
    if (noNotificationsTable(error)) return { items: [], total: 0, page: q.page, per_page: q.per_page };
    throw error;
  }
}

function readNotifications(db: Db, q: NotificationsQuery): NotificationsPage {
  const clauses: string[] = [];
  const params: Param[] = [];
  if (q.show === 'unread') clauses.push('read_at IS NULL');
  if (q.event !== undefined) {
    clauses.push('event = ?');
    params.push(q.event);
  }
  const where = whereOf(clauses);
  const total = (db.sqlite.prepare(`SELECT COUNT(*) AS n FROM notifications ${where}`).get(...params) as { n: number }).n;
  const page = pageClause(q.page, q.per_page);
  const rows = db.sqlite
    .prepare(`SELECT * FROM notifications ${where} ORDER BY id DESC ${page.sql}`)
    .all(...params, ...page.params) as NotificationRow[];
  const deliveries = deliveriesOf(db, rows.map((r) => r.id));
  const items = rows.map((row): NotificationView => {
    const href = notificationHref(row);
    return {
      id: row.id,
      ts: row.ts,
      event: row.event as NotifyEventName,
      level: row.level as NotificationLevel,
      title: row.title,
      body: row.body,
      ...(href === undefined ? {} : { href }),
      read: row.read_at !== null,
      deliveries: deliveries.get(row.id) ?? [],
    };
  });
  return { items, total, page: q.page, per_page: q.per_page };
}

/**
 * How many entries are unread: the bell's count at first paint (the worker's `countUnread` keeps it
 * live). 0 while the table does not exist yet: an existing install's shell renders between the
 * container start and the worker's migration 0005, and the bell catches up through the stream.
 */
export function unreadNotifications(db: Db): number {
  try {
    return (db.sqlite.prepare('SELECT COUNT(*) AS n FROM notifications WHERE read_at IS NULL').get() as { n: number }).n;
  } catch (error) {
    if (noNotificationsTable(error)) return 0;
    throw error;
  }
}

// --- job files ------------------------------------------------------------

/** Files per `IN (…)` list when reading their export results: well under SQLite's bound-parameter limit. */
const RESULTS_CHUNK = 500;

/** Each file with its export results, read for these files only (a page, not the whole job). */
function attachResults(db: Db, jobId: number, files: JobFileRow[]): JobFileItem[] {
  const byFile = new Map<number, ExportResultView[]>();
  for (let start = 0; start < files.length; start += RESULTS_CHUNK) {
    const ids = files.slice(start, start + RESULTS_CHUNK).map((f) => f.id);
    const results = db.sqlite
      .prepare(`SELECT job_id, file_rowid, exporter_id, status, location, verified, error, variant FROM export_results WHERE job_id = ? AND file_rowid IN (${placeholders(ids)}) ORDER BY rowid`)
      .all(jobId, ...ids) as ExportResultView[];
    for (const r of results) {
      if (r.file_rowid === null) continue; // never: IN matches no NULL; this narrows the type
      const list = byFile.get(r.file_rowid) ?? [];
      list.push(r);
      byFile.set(r.file_rowid, list);
    }
  }
  // `thumb` says where a thumbnail is kept (a folder or a size); the Files API says only whether there is one.
  return files.map((f) => ({ ...f, thumb: (f.thumb ?? 0) > 0 ? 1 : f.thumb, results: byFile.get(f.id) ?? [] }));
}

const FILE_ORDER = 'ORDER BY f.relpath, f.id';

function filesWhere(jobId: number, q: JobFilesFilter): { where: string; params: Param[] } {
  const clauses = ['f.job_id = ?'];
  const params: Param[] = [jobId];
  if (q.status !== undefined) {
    clauses.push('f.status = ?');
    params.push(q.status);
  }
  if (q.exporter !== undefined) {
    clauses.push('EXISTS (SELECT 1 FROM export_results r WHERE r.job_id = f.job_id AND r.file_rowid = f.id AND r.exporter_id = ?)');
    params.push(q.exporter);
  }
  if (q.q !== undefined) {
    clauses.push(`f.relpath ${LIKE_ESCAPED}`);
    params.push(likeContains(q.q));
  }
  return { where: whereOf(clauses), params };
}

/**
 * The job's files per state, and `all`: every state is a key, zero when the job has none. A
 * drop-folder job lists only the files it acted on: its `skipped` is the job's own
 * `files_skipped` (the files already imported, which have no rows, and any listed new file every
 * exporter found at the destination), never fewer than its skipped rows; `skippedUnlisted` is the
 * part with no rows, and `all` stays the rows it lists. Only a drop job has
 * `skippedUnlisted`.
 */
export function jobFileCounts(db: Db, jobId: number): Record<string, number> {
  const counts: Record<string, number> = { all: 0 };
  for (const status of FILE_STATUSES) counts[status] = 0;
  const grouped = db.sqlite
    .prepare('SELECT status, COUNT(*) AS n FROM job_files WHERE job_id = ? GROUP BY status')
    .all(jobId) as Array<{ status: string | null; n: number }>;
  for (const g of grouped) {
    counts.all = (counts.all ?? 0) + g.n;
    if (g.status !== null) counts[g.status] = g.n;
  }
  const job = db.sqlite.prepare('SELECT volume_id, files_skipped FROM jobs WHERE id = ?').get(jobId) as
    | { volume_id: string | null; files_skipped: number | null }
    | undefined;
  if (job !== undefined && isDropVolume(job.volume_id ?? '')) {
    const listed = counts.skipped ?? 0;
    const skipped = job.files_skipped ?? 0;
    counts.skippedUnlisted = Math.max(0, skipped - listed);
    // Never fewer than the rows the Skipped filter lists.
    counts.skipped = Math.max(skipped, listed);
  }
  return counts;
}

/** A page of the job's files that match the filters; `counts` are the whole job's. */
export function listJobFiles(
  db: Db,
  jobId: number,
  q: JobFilesQuery,
): { items: JobFileItem[]; total: number; counts: Record<string, number> } {
  const { where, params } = filesWhere(jobId, q);
  const total = (db.sqlite.prepare(`SELECT COUNT(*) AS n FROM job_files f ${where}`).get(...params) as { n: number }).n;
  const page = pageClause(q.page, q.per_page);
  const files = db.sqlite
    .prepare(`SELECT f.* FROM job_files f ${where} ${FILE_ORDER} ${page.sql}`)
    .all(...params, ...page.params) as JobFileRow[];
  return { items: attachResults(db, jobId, files), total, counts: jobFileCounts(db, jobId) };
}

/**
 * The page of the list (the filters, the order and `per_page` of `listJobFiles`) that holds the
 * job's file `rowid`; undefined when the filters leave it out or the job has no such file.
 */
export function pageOfRow(db: Db, jobId: number, rowid: number, q: JobFilesQuery): number | undefined {
  const { where, params } = filesWhere(jobId, q);
  const row = db.sqlite
    .prepare(`SELECT n FROM (SELECT f.id, ROW_NUMBER() OVER (${FILE_ORDER}) AS n FROM job_files f ${where}) WHERE id = ?`)
    .get(...params, rowid) as { n: number } | undefined;
  return row === undefined ? undefined : Math.floor((row.n - 1) / q.per_page) + 1;
}

/** Every file of the job that matches the filters, unpaged, with its results: the tree's and the csv's input. */
export function allJobFiles(db: Db, jobId: number, q: JobFilesFilter): JobFileItem[] {
  const { where, params } = filesWhere(jobId, q);
  const files = db.sqlite.prepare(`SELECT f.* FROM job_files f ${where} ${FILE_ORDER}`).all(...params) as JobFileRow[];
  return attachResults(db, jobId, files);
}

export function getJobFile(db: Db, jobId: number, rowid: number): JobFileItem | null {
  const file = db.sqlite.prepare('SELECT * FROM job_files WHERE job_id = ? AND id = ?').get(jobId, rowid) as JobFileRow | undefined;
  if (!file) return null;
  return attachResults(db, jobId, [file])[0] ?? null;
}

/**
 * Folders only: each node's `count` is the number of files beneath it and `skipped` how many of those are in state
 * `skipped` (whatever the reason), at the same depth, so the job page's "Hide skipped" can leave out a folder that
 * holds only skipped files without loading anything more. Nothing is filtered here.
 */
export function jobFilesTree(items: JobFileItem[]): TreeNode {
  interface Branch {
    count: number;
    skipped: number;
    children: Map<string, Branch>;
  }
  const root: Branch = { count: 0, skipped: 0, children: new Map() };
  for (const item of items) {
    const dirs = (item.relpath ?? '').split('/').slice(0, -1).filter((part) => part !== '');
    const skipped = item.status === 'skipped' ? 1 : 0;
    let node = root;
    node.count++;
    node.skipped += skipped;
    for (const dir of dirs) {
      let child = node.children.get(dir);
      if (!child) {
        child = { count: 0, skipped: 0, children: new Map() };
        node.children.set(dir, child);
      }
      child.count++;
      child.skipped += skipped;
      node = child;
    }
  }
  const toNode = (name: string, branch: Branch): TreeNode => {
    const node: TreeNode = { name, count: branch.count, skipped: branch.skipped };
    if (branch.children.size > 0) {
      node.children = [...branch.children]
        .sort(([a], [b]) => Number(a > b) - Number(a < b))
        .map(([childName, child]) => toNode(childName, child));
    }
    return node;
  };
  return toNode('/', root);
}

/** Text a spreadsheet would run as a formula. The relpath and camera come from the card, so anyone can plant one. */
const FORMULA_START = /^[=+\-@\t\r]/;

/** One csv cell: text that starts like a formula gets a leading `'`; quoted when it holds `"`, `,` or a line break. */
function csvField(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' && FORMULA_START.test(value) ? `'${value}` : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** An exporter with columns in the csv: its id names them; its type tells how its locations read (an rclone one is `remote:path`). */
export interface CsvExporter {
  id: string;
  type: string;
}

/** One csv line of a file: the original's or one variant's results, at most one per exporter, each location without its variant. */
interface CsvLine {
  variant: string;
  results: Map<string, { status: string | null; location: string | null }>;
}

/**
 * A file's csv lines: the original's first, always there, then one for each variant of a
 * derived file, in the order its results came; a second derived file of a variant at the same
 * exporter takes a line of its own. A derived file's failure is stored as its variant alone
 * (`proxy:`), so it lands on its variant's line too, never on the original's. Results of
 * exporters without columns are left out.
 */
function csvLines(results: readonly ExportResultView[], exporters: readonly CsvExporter[]): CsvLine[] {
  const typeOf = new Map(exporters.map((e) => [e.id, e.type]));
  const lines: CsvLine[] = [{ variant: '', results: new Map() }];
  for (const r of results) {
    const id = r.exporter_id;
    if (id === null || !typeOf.has(id)) continue;
    const split = r.location === null ? undefined : splitVariant(r.location, typeOf.get(id));
    const variant = split?.variant ?? '';
    let line = lines.find((l) => l.variant === variant && !l.results.has(id));
    if (line === undefined) {
      line = { variant, results: new Map() };
      lines.push(line);
    }
    line.results.set(id, { status: r.status, location: split?.location ?? null });
  }
  return lines;
}

/**
 * The files as csv, one line per file and variant: a file's own line holds each exporter's result
 * for the original, and each derived file's results follow on a line named by their `variant`
 * (empty for the original's), so every result shows in one cell and filtering on an empty variant
 * leaves one line per file.
 */
export function jobFilesCsv(items: JobFileItem[], exporters: readonly CsvExporter[]): string {
  const header = [
    'relpath', 'size', 'status', 'reason', 'taken_at', 'camera', 'checksum', 'variant',
    ...exporters.flatMap(({ id }) => [`${id}_status`, `${id}_location`]),
  ];
  const rows = items.flatMap((f) =>
    csvLines(f.results, exporters).map((line) => [
      f.relpath, f.size, f.status, f.reason, f.taken_at, f.camera, f.checksum, line.variant,
      ...exporters.flatMap(({ id }) => {
        const result = line.results.get(id);
        return [result?.status, result?.location];
      }),
    ]),
  );
  return [header, ...rows].map((row) => row.map((field) => csvField(field)).join(',')).join('\r\n') + '\r\n';
}

// --- thumbnails -----------------------------------------------------------

/** One tile of a job's thumbnail strip. */
export interface StripFile {
  rowid: number;
  /** The file's path on the card: its tile's name. */
  relpath: string;
  kind: MediaKind;
  /** `GET /api/thumbs/<rowid>` has a thumbnail to send. */
  thumb: boolean;
  /** The file's state is `skipped`, whatever the reason: the job page's "Hide skipped" leaves its tile out. */
  skipped: boolean;
}

/** The row whose thumbnail file a file shows: its job and id, its `thumb` (1: the job's folder; from 64: a store size) and its checksum. */
export interface ThumbSource {
  jobId: number;
  rowid: number;
  thumb: number;
  checksum: string | null;
}

/**
 * The id of the row whose thumbnail file `f` shows, else NULL: the first of these that has one.
 * 1. `f` itself, when its `thumb` is above 0 (1: the job's own folder; a size: the thumbnail store).
 * 2. For a file skipped as already imported, its row in the job that imported it (`previous_job_id`, the same relpath, size
 *    and mtime), when that row has a thumbnail.
 * 3. The lowest row that has a store thumbnail (`thumb` from 64) and the same content (the checksum): `f`'s own, or for a file
 *    skipped as already imported the importing row's. A per-job thumbnail (1) is never taken for a content.
 * SQLite finds the importing row by the (relpath, job_id) index: the job_id index alone would scan the whole importing
 * job once per skipped file (a 10,000-file card imported again: seconds, on a synchronous driver), and relpath alone every
 * job that imported a file of that name. The rows of one content are found by the checksum index.
 */
const THUMB_ROW_OF_F = `CASE
  WHEN f.thumb > 0 THEN f.id
  ELSE COALESCE(
    (SELECT p.id FROM job_files p
      WHERE f.status = 'skipped' AND f.reason = 'already_imported'
        AND p.job_id = f.previous_job_id AND p.relpath = f.relpath AND p.size = f.size AND p.mtime = f.mtime AND p.thumb > 0
      ORDER BY p.id LIMIT 1),
    (SELECT s.id FROM job_files s
      WHERE s.thumb >= ${THUMB_SIZE_MIN}
        AND s.checksum = COALESCE(f.checksum, (SELECT p.checksum FROM job_files p
          WHERE f.status = 'skipped' AND f.reason = 'already_imported'
            AND p.job_id = f.previous_job_id AND p.relpath = f.relpath AND p.size = f.size AND p.mtime = f.mtime AND p.checksum IS NOT NULL
          ORDER BY p.id LIMIT 1))
      ORDER BY s.id LIMIT 1))
END`;

/**
 * A page of the job's files for its thumbnail strip, by rowid: the `limit` (the strip's page size
 * by default, at most STRIP_MAX_LIMIT) non-ignored files after the rowid `after`, each with
 * its kind from its relpath. A cursor or limit that is not a usable whole number means the
 * defaults, so no caller can fail the statement.
 */
export function thumbStripFiles(
  db: Db,
  jobId: number,
  { after = 0, limit = STRIP_PAGE_SIZE }: { after?: number; limit?: number } = {},
): StripFile[] {
  const from = Number.isSafeInteger(after) && after > 0 ? after : 0;
  const count = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, STRIP_MAX_LIMIT) : STRIP_PAGE_SIZE;
  const rows = db.sqlite
    .prepare(
      `SELECT f.id AS rowid, f.relpath, (${THUMB_ROW_OF_F}) IS NOT NULL AS thumb, f.status = 'skipped' AS skipped
         FROM job_files f WHERE f.job_id = ? AND f.status IS NOT 'ignored' AND f.id > ?
         ORDER BY f.id LIMIT ?`,
    )
    .all(jobId, from, count) as Array<{ rowid: number; relpath: string | null; thumb: number; skipped: number }>;
  return rows.map((r) => ({
    rowid: r.rowid,
    relpath: r.relpath ?? '',
    kind: mediaKindOf(r.relpath ?? ''),
    thumb: r.thumb === 1,
    skipped: r.skipped === 1,
  }));
}

/**
 * How many of the job's own rows have a thumbnail made: with the strip's total it tells the page that
 * the strip changed. A skipped row shows an earlier job's thumbnail, which is already made, so only a
 * row's own `thumb` changes it; a tile that shows another row's thumbnail of the same content appears at
 * the next read of the page.
 */
export function thumbStripReady(db: Db, jobId: number): number {
  const row = db.sqlite
    .prepare("SELECT COUNT(*) AS n FROM job_files WHERE job_id = ? AND status IS NOT 'ignored' AND thumb > 0")
    .get(jobId) as { n: number };
  return row.n;
}

/** How many files the job's thumbnail strip holds in all: every one but the ignored ones. */
export function thumbStripTotal(db: Db, jobId: number): number {
  const row = db.sqlite
    .prepare("SELECT COUNT(*) AS n FROM job_files WHERE job_id = ? AND status IS NOT 'ignored'")
    .get(jobId) as { n: number };
  return row.n;
}

/**
 * The job, row, `thumb` and checksum of the row whose thumbnail a file shows (see THUMB_ROW_OF_F); null when it has none.
 * A `thumb` of 1 is in that job's folder; a size is the store's thumbnail of the checksum.
 */
export function thumbSource(db: Db, rowid: number): ThumbSource | null {
  const source = db.sqlite
    .prepare(
      `SELECT t.job_id AS jobId, t.id AS rowid, t.thumb AS thumb, t.checksum AS checksum FROM job_files t
        WHERE t.id = (SELECT ${THUMB_ROW_OF_F} FROM job_files f WHERE f.id = ?) AND t.job_id IS NOT NULL`,
    )
    .get(rowid) as ThumbSource | undefined;
  return source ?? null;
}

// --- log ------------------------------------------------------------------

/**
 * The job's log lines, oldest first, each with its rowid. `after` (an ISO timestamp) keeps the
 * lines at or after it: `>=`, so a line written in the cursor's own millisecond is never
 * skipped; the reader drops the ones it has by rowid.
 */
export function jobLog(db: Db, jobId: number, after?: string): JobLogEntry[] {
  const afterClause = after === undefined ? '' : 'AND ts >= ?';
  const params: Param[] = after === undefined ? [jobId] : [jobId, after];
  return db.sqlite
    .prepare(`SELECT rowid, job_id, ts, level, line FROM job_log WHERE job_id = ? ${afterClause} ORDER BY ts, rowid`)
    .all(...params) as JobLogEntry[];
}

// --- destination ----------------------------------------------------------

/** The directories shared by `a` and `b` from the start, as path segments. */
function commonSegments(a: string[], b: string[]): string[] {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return a.slice(0, n);
}

/** The deepest directory that holds every one of `locations`; undefined when there are none, or they share none. */
function commonDirectory(locations: string[]): string | undefined {
  let common: string[] | undefined;
  for (const location of locations) {
    const dir = location.split('/').slice(0, -1);
    common = common === undefined ? dir : commonSegments(common, dir);
  }
  if (common === undefined || common.length === 0) return undefined;
  // An absolute path splits into a leading '' segment: only that left is the root.
  return common.length === 1 && common[0] === '' ? '/' : common.join('/');
}

/** Where one folder exporter of a job put its files, for "Open destination folder". */
export interface DestinationFolder {
  exporterId: string;
  /** The instance's name in the job's snapshot. */
  name: string;
  path: string;
}

/**
 * Where the job's files landed on disk, one entry per folder exporter of the job, in the job's
 * exporter order: the deepest directory that holds every location it wrote (`done`), a derived
 * file's read without its `<variant>:` prefix. A folder exporter that wrote none is left
 * out. Exporters are typed by the job's snapshot (`exporter_summary`).
 */
export function destinationFolders(db: Db, job: Pick<JobDetail, 'id' | 'exporter_summary'>): DestinationFolder[] {
  const folders = job.exporter_summary.filter((e) => e.type === 'folder');
  if (folders.length === 0) return [];
  const ids = folders.map((e) => e.exporter_id);
  const rows = db.sqlite
    .prepare(
      `SELECT DISTINCT exporter_id, location FROM export_results
        WHERE job_id = ? AND status = 'done' AND location IS NOT NULL AND exporter_id IN (${placeholders(ids)})`,
    )
    .all(job.id, ...ids) as Array<{ exporter_id: string; location: string }>;
  return folders.flatMap(({ exporter_id, name, type }) => {
    const locations = rows.filter((r) => r.exporter_id === exporter_id).flatMap((r) => splitVariant(r.location, type).location ?? []);
    const path = commonDirectory(locations);
    return path === undefined ? [] : [{ exporterId: exporter_id, name, path }];
  });
}

/** A route id segment as an integer, or null when it is not a plain non-negative integer. */
export function parseRowId(raw: string): number | null {
  return /^\d+$/.test(raw) ? Number(raw) : null;
}
