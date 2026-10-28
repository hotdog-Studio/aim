import { getTableColumns } from 'drizzle-orm';
import { jobs } from '@aim/core/db';
import type { Db, ExportResultRow, JobFileRow, JobLogRow, JobRow, VolumeRow } from '@aim/core/db';
import type { JobFilesQuery, JobsQuery } from '@aim/core/events';
import type { TreeNode } from '@aim/core/layout';
import { CardRulesSchema, validateRules } from '@aim/core/rules';
import { normaliseSettings } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';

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

/** A job row for the lists. No `settings_snapshot`: list rows reach the browser, and only the detail reads it (R69). */
export interface JobListItem extends Omit<JobRow, 'settings_snapshot'> {
  nickname: string | null;
  label: string | null;
  exporter_summary: ExporterSummary[];
}

export interface JobDetail extends Omit<JobListItem, 'exporter_summary'> {
  exporter_summary: Array<ExporterSummary & { name: string; type: string; verified: number }>;
  snapshot: Record<string, unknown> | null;
}

export interface JobFileItem extends JobFileRow {
  results: ExportResultRow[];
}

const FILE_STATUSES = ['pending', 'imported', 'partial', 'failed', 'skipped', 'ignored', 'cancelled'];

/**
 * The settings document stored under key 'app', read as leniently as the worker reads it:
 * invalid fields fall back to their defaults, and a missing or unreadable row is the defaults.
 */
export function readStoredSettings(db: Db): AppSettings {
  const row = db.sqlite.prepare("SELECT value FROM settings WHERE key = 'app'").get() as { value: string } | undefined;
  return normaliseSettings(row?.value).settings;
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

function countResults(db: Db, jobId: number, exporterId: string): ExporterSummary & { verified: number } {
  const row = db.sqlite
    .prepare(
      `SELECT COALESCE(SUM(status = 'done'), 0) AS done,
              COALESCE(SUM(status = 'skipped'), 0) AS skipped,
              COALESCE(SUM(status = 'failed'), 0) AS failed,
              COALESCE(SUM(verified = 1), 0) AS verified
         FROM export_results WHERE job_id = ? AND exporter_id = ?`,
    )
    .get(jobId, exporterId) as { done: number; skipped: number; failed: number; verified: number };
  return { exporter_id: exporterId, ...row };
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
  const parsed = CardRulesSchema.safeParse(parseJson(rules));
  return parsed.success ? validateRules(parsed.data, settings) : ['Rules could not be read'];
}

export function listVolumes(db: Db, settings: AppSettings): VolumeListItem[] {
  const rows = db.sqlite
    .prepare(
      `SELECT v.*,
              (SELECT COUNT(*) FROM jobs j WHERE j.volume_id = v.id) AS job_count,
              (SELECT COUNT(*) FROM imported_files i WHERE i.volume_id = v.id) AS file_count,
              (SELECT MAX(j.started_at) FROM jobs j WHERE j.volume_id = v.id) AS last_job_at
         FROM volumes v ORDER BY v.last_seen DESC`,
    )
    .all() as Array<VolumeRow & { job_count: number; file_count: number; last_job_at: string | null }>;
  return rows.map((row) => ({ ...row, rules_errors: rulesErrors(row.rules, settings) }));
}

// --- jobs -----------------------------------------------------------------

const DAY_MS = 86_400_000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The UTC day after a `YYYY-MM-DD` date, as `YYYY-MM-DD`; undefined for anything else: a full
 * instant, a date that does not exist (Date.parse would roll 30 February over to March), or
 * 9999-12-31, whose next day has no four-digit year to compare as text.
 * `started_at` is a UTC ISO string, so `started_at < dayAfter(d)` covers all of day `d`.
 */
function dayAfter(value: string): string | undefined {
  if (!DATE_ONLY.test(value)) return undefined;
  const start = Date.parse(`${value}T00:00:00Z`);
  if (Number.isNaN(start) || new Date(start).toISOString().slice(0, 10) !== value) return undefined;
  const next = new Date(start + DAY_MS).toISOString().slice(0, 10);
  return DATE_ONLY.test(next) ? next : undefined;
}

export function listJobs(
  db: Db,
  q: JobsQuery,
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
    params.push(q.from);
  }
  if (q.to !== undefined) {
    // A date-only `to` (the filter form's) includes that whole day: before the next one starts (R70).
    const next = dayAfter(q.to);
    clauses.push(next === undefined ? 'j.started_at <= ?' : 'j.started_at < ?');
    params.push(next ?? q.to);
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

export function getJob(db: Db, id: number): JobDetail | null {
  const found = db.sqlite
    .prepare(`SELECT ${JOB_COLUMNS}, j.settings_snapshot, v.nickname AS nickname, v.label AS label ${JOB_FROM} WHERE j.id = ?`)
    .get(id) as (JobBase & Pick<JobRow, 'settings_snapshot'>) | undefined;
  if (!found) return null;
  // The raw text is parsed into `snapshot`; the response does not carry it twice.
  const { settings_snapshot, ...row } = found;
  const parsed = parseJson(settings_snapshot);
  const snapshot = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  const instances = Array.isArray(snapshot?.exporters) ? (snapshot.exporters as Array<{ id?: unknown; name?: unknown; type?: unknown }>) : [];
  const exporter_summary = exporterIdsOf(row).map((id) => {
    const instance = instances.find((e) => e.id === id);
    return {
      ...countResults(db, row.id, id),
      name: typeof instance?.name === 'string' ? instance.name : id,
      type: typeof instance?.type === 'string' ? instance.type : 'unknown',
    };
  });
  return { ...row, exporter_summary, snapshot };
}

// --- job files ------------------------------------------------------------

function attachResults(db: Db, jobId: number, files: JobFileRow[]): JobFileItem[] {
  if (files.length === 0) return [];
  const results = db.sqlite.prepare('SELECT * FROM export_results WHERE job_id = ?').all(jobId) as ExportResultRow[];
  const byFile = new Map<number, ExportResultRow[]>();
  for (const r of results) {
    if (r.file_rowid === null) continue;
    const list = byFile.get(r.file_rowid) ?? [];
    list.push(r);
    byFile.set(r.file_rowid, list);
  }
  return files.map((f) => ({ ...f, results: byFile.get(f.id) ?? [] }));
}

export function listJobFiles(
  db: Db,
  jobId: number,
  q: JobFilesQuery,
): { items: JobFileItem[]; total: number; counts: Record<string, number> } {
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
  const where = whereOf(clauses);
  const total = (db.sqlite.prepare(`SELECT COUNT(*) AS n FROM job_files f ${where}`).get(...params) as { n: number }).n;
  const page = pageClause(q.page, q.per_page);
  const files = db.sqlite
    .prepare(`SELECT f.* FROM job_files f ${where} ORDER BY f.relpath, f.id ${page.sql}`)
    .all(...params, ...page.params) as JobFileRow[];

  const counts: Record<string, number> = { all: 0 };
  for (const status of FILE_STATUSES) counts[status] = 0;
  const grouped = db.sqlite
    .prepare('SELECT status, COUNT(*) AS n FROM job_files WHERE job_id = ? GROUP BY status')
    .all(jobId) as Array<{ status: string | null; n: number }>;
  for (const g of grouped) {
    counts.all = (counts.all ?? 0) + g.n;
    if (g.status !== null) counts[g.status] = g.n;
  }
  return { items: attachResults(db, jobId, files), total, counts };
}

export function getJobFile(db: Db, jobId: number, rowid: number): JobFileItem | null {
  const file = db.sqlite.prepare('SELECT * FROM job_files WHERE job_id = ? AND id = ?').get(jobId, rowid) as JobFileRow | undefined;
  if (!file) return null;
  return attachResults(db, jobId, [file])[0] ?? null;
}

/** Folders only: each node's `count` is the number of files beneath it. */
export function jobFilesTree(items: JobFileItem[]): TreeNode {
  interface Branch {
    count: number;
    children: Map<string, Branch>;
  }
  const root: Branch = { count: 0, children: new Map() };
  for (const item of items) {
    const dirs = (item.relpath ?? '').split('/').slice(0, -1).filter((part) => part !== '');
    let node = root;
    node.count++;
    for (const dir of dirs) {
      let child = node.children.get(dir);
      if (!child) {
        child = { count: 0, children: new Map() };
        node.children.set(dir, child);
      }
      child.count++;
      node = child;
    }
  }
  const toNode = (name: string, branch: Branch): TreeNode => {
    const node: TreeNode = { name, count: branch.count };
    if (branch.children.size > 0) {
      node.children = [...branch.children]
        .sort(([a], [b]) => Number(a > b) - Number(a < b))
        .map(([childName, child]) => toNode(childName, child));
    }
    return node;
  };
  return toNode('/', root);
}

function csvField(value: string | number | null | undefined): string {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function jobFilesCsv(items: JobFileItem[], exporterIds: string[]): string {
  const header = [
    'relpath', 'size', 'status', 'reason', 'taken_at', 'camera', 'checksum',
    ...exporterIds.flatMap((id) => [`${id}_status`, `${id}_location`]),
  ];
  const rows = items.map((f) => [
    f.relpath, f.size, f.status, f.reason, f.taken_at, f.camera, f.checksum,
    ...exporterIds.flatMap((id) => {
      const result = f.results.find((r) => r.exporter_id === id);
      return [result?.status, result?.location];
    }),
  ]);
  return [header, ...rows].map((row) => row.map(csvField).join(',')).join('\r\n') + '\r\n';
}

// --- log ------------------------------------------------------------------

export function jobLog(db: Db, jobId: number, after?: string): JobLogRow[] {
  const afterClause = after === undefined ? '' : 'AND ts > ?';
  const params: Param[] = after === undefined ? [jobId] : [jobId, after];
  return db.sqlite
    .prepare(`SELECT * FROM job_log WHERE job_id = ? ${afterClause} ORDER BY ts, rowid`)
    .all(...params) as JobLogRow[];
}

/** A route id segment as an integer, or null when it is not a plain non-negative integer. */
export function parseRowId(raw: string): number | null {
  return /^\d+$/.test(raw) ? Number(raw) : null;
}
