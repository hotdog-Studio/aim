import type { ExportResultRow, JobFileRow, JobRow } from '@aim/core/db';
import type { JobStatus } from '@aim/core/events';
import { mediaKindOf } from '@aim/core/media';

/**
 * A finished job's inventory. `total` is every row (the card as found); `bytes` is the size of
 * the files that landed somewhere (imported or partial); `verified` and `suspicious` count
 * landed files with a verified copy and with no capture date or one before 2001;
 * `atDestination` is the part of `skipped` that every instance found already there (R25).
 */
export interface Counts {
  total: number;
  imported: number;
  partial: number;
  skipped: number;
  atDestination: number;
  ignored: number;
  failed: number;
  cancelled: number;
  photos: number;
  videos: number;
  audio: number;
  bytes: number;
  verified: number;
  suspicious: number;
}

/** What a processed file ends as; `skipped` means every instance found it already there (R25). */
export type FinalFileStatus = 'imported' | 'skipped' | 'partial' | 'failed' | 'cancelled';

type StatusCount = 'imported' | 'partial' | 'skipped' | 'ignored' | 'failed' | 'cancelled';

const STATUS_COUNTS: ReadonlyMap<string, StatusCount> = new Map<string, StatusCount>([
  ['imported', 'imported'],
  ['partial', 'partial'],
  ['skipped', 'skipped'],
  ['ignored', 'ignored'],
  ['failed', 'failed'],
  ['cancelled', 'cancelled'],
]);

/** The tally a media kind adds to. */
const COUNT_OF_KIND = { photo: 'photos', video: 'videos', audio: 'audio' } as const;

const landed = (row: JobFileRow): boolean => row.status === 'imported' || row.status === 'partial';

/** No capture date, or one before 2001 (a camera whose clock was never set). */
function hasSuspiciousDate(takenAt: string | null): boolean {
  return takenAt === null || Number(takenAt.slice(0, 4)) < 2001;
}

function tally(c: Counts, row: JobFileRow, support: boolean): void {
  const key = STATUS_COUNTS.get(row.status ?? '');
  if (key !== undefined) c[key]++;
  if (row.reason === 'at_destination') c.atDestination++;
  // A support file is no media: no kind, no capture date to be suspicious about, whatever became of its copy.
  if (support) return;
  // Every media file on the card counts, skipped ones included; ignored files are not media.
  if (row.status !== 'ignored') {
    c[COUNT_OF_KIND[mediaKindOf(row.relpath ?? '')]]++;
  }
  if (!landed(row)) return;
  c.bytes += row.size ?? 0;
  if (hasSuspiciousDate(row.taken_at)) c.suspicious++;
}

/** A support file's row: the marker written with the inventory (M7), the reason it settles with, or an id the run names. */
const isSupportRow = (row: JobFileRow, supportRows: ReadonlySet<number>): boolean =>
  row.support === 1 || row.reason === 'support' || supportRows.has(row.id);

/** Landed media files with at least one verified copy: a support file is no media (511). */
function verifiedFiles(rows: JobFileRow[], results: ExportResultRow[], supportRows: ReadonlySet<number>): number {
  const landedIds = new Set(rows.filter((r) => landed(r) && !isSupportRow(r, supportRows)).map((r) => r.id));
  const verified = new Set<number>();
  for (const r of results) {
    if (r.verified === 1 && r.status !== 'failed' && r.file_rowid !== null && landedIds.has(r.file_rowid)) {
      verified.add(r.file_rowid);
    }
  }
  return verified.size;
}

/**
 * A support file's row is told by its `support` marker (written with the inventory, so a crash recovery needs no run state;
 * null on a row of an older job), by the reason `support`, or by `supportRows`: the ids of the rows the run knows for one.
 */
export function countsFromRows(rows: JobFileRow[], results: ExportResultRow[], supportRows: ReadonlySet<number> = new Set()): Counts {
  const c: Counts = {
    total: rows.length,
    imported: 0,
    partial: 0,
    skipped: 0,
    atDestination: 0,
    ignored: 0,
    failed: 0,
    cancelled: 0,
    photos: 0,
    videos: 0,
    audio: 0,
    bytes: 0,
    verified: 0,
    suspicious: 0,
  };
  for (const row of rows) tally(c, row, isSupportRow(row, supportRows));
  c.verified = verifiedFiles(rows, results, supportRows);
  return c;
}

/** Capture range of the rows that have a capture time (the files whose dates were read). */
export function dateRange(rows: JobFileRow[]): { date_min: string | null; date_max: string | null } {
  let min: string | null = null;
  let max: string | null = null;
  for (const { taken_at: t } of rows) {
    if (t === null) continue;
    // ISO wall clocks of one width sort as text.
    if (min === null || t < min) min = t;
    if (max === null || t > max) max = t;
  }
  return { date_min: min, date_max: max };
}

export type CounterColumns = Pick<
  JobRow,
  | 'files_done'
  | 'files_skipped'
  | 'files_failed'
  | 'files_ignored'
  | 'files_partial'
  | 'bytes_done'
  | 'photos'
  | 'videos'
  | 'audio'
  | 'date_min'
  | 'date_max'
>;

/** The `jobs` counter and capture-range columns for `c`, the counts of `rows`. */
export function counterColumns(c: Counts, rows: JobFileRow[]): CounterColumns {
  return {
    files_done: c.imported,
    files_skipped: c.skipped,
    files_failed: c.failed,
    files_ignored: c.ignored,
    files_partial: c.partial,
    bytes_done: c.bytes,
    photos: c.photos,
    videos: c.videos,
    audio: c.audio,
    ...dateRange(rows),
  };
}

/**
 * `cancelled` wins; a fatal error, or failures with nothing landed (a file found already at the
 * destination counts as landed), is `failed`; any partial or failed file, or any file a transform
 * failed for (`transformFailures`, not a row count), makes the job `partial`; otherwise `success`.
 */
export function finalStatus(c: Counts, fatal?: string, cancelled?: boolean, transformFailures = 0): JobStatus {
  if (cancelled) return 'cancelled';
  if (fatal || (c.imported + c.partial + c.atDestination === 0 && c.failed > 0)) return 'failed';
  if (c.partial > 0 || c.failed > 0 || transformFailures > 0) return 'partial';
  return 'success';
}

/**
 * One file's status from its export results. Only the enabled instances count, each over all its
 * rows for the file: one per file it exports, the original and each derived file (`expected`,
 * R127). Any failed row fails the instance; done and skipped rows make it done, skipped rows alone
 * skipped. Every instance did or skipped it: `imported`, or `skipped` (at_destination) when all of
 * them skipped it. An instance short of its results did not process the file: `cancelled` when
 * the job was cancelled, else a failure. With no instance at all a file was sent nowhere, so it
 * is never `imported`.
 */
export function fileStatusFrom(
  results: ExportResultRow[],
  enabledInstanceIds: string[],
  cancelled: boolean,
  expected = 1,
): FinalFileStatus {
  const all = enabledInstanceIds.length;
  let ok = 0;
  let skipped = 0;
  let missing = 0;
  for (const id of enabledInstanceIds) {
    const statuses = results.filter((r) => r.exporter_id === id).map((r) => r.status);
    if (statuses.length === 0 || statuses.length < expected) missing++;
    else if (!statuses.includes('failed')) {
      ok++;
      if (statuses.every((s) => s === 'skipped')) skipped++;
    }
  }
  if (cancelled && (missing > 0 || all === 0)) return 'cancelled';
  if (all > 0 && ok === all) return skipped === all ? 'skipped' : 'imported';
  return ok > 0 ? 'partial' : 'failed';
}
