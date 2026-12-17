import { eq } from 'drizzle-orm';
import { exportResults, importedFileExporters, importedFiles, jobFiles, jobLog, jobs, notificationLog, notifications, sidecarCopies } from '@aim/core/db';
import type { Db, JobFileRow } from '@aim/core/db';
import { reached } from '../sources/after-import.ts';
import { dedupeKey, loadListedIgnored } from '../scan.ts';
import type { JobState } from './state.ts';

/** What a manual or automatic check that found nothing tells the card's row, in place of a job's message. */
export const NOTHING_NEW_MESSAGE = 'Checked: nothing new to import';

/** The same, when the scan listed no file at all (a camera in the wrong USB mode, an empty card): nothing new is not the whole of it. */
export const NO_FILES_MESSAGE = 'Checked: no photos or videos found on it';

/**
 * What decides whether a finished job found nothing and so leaves no trace. Every field is a fact the finish already holds, so the
 * decision is one pure function (`findsNothing`) a table of cases can pin.
 */
export interface Findings {
  /** The job ended on an error (a failed mount, a scan that threw, no exporter enabled). */
  fatal: boolean;
  /** The job was cancelled, by a person, a pulled card or a shutdown. */
  cancelled: boolean;
  /** The job is a retry: it exists to re-run files of an earlier job. */
  retry: boolean;
  /** The card was never mounted: the job did not get to look at it. */
  mounted: boolean;
  /** An upload's job: its files come from a browser that may have sent none of them, which is a failure to report. */
  upload: boolean;
  /** A drop folder's job. */
  drop: boolean;
  /** Files the job had to import, retry or export (support files included). */
  pending: number;
  /** Files whose transform failed. */
  transformFailures: number;
  /** The job's rows, as the scan and the finish left them; `listed`: an earlier job of the card already listed the file (as not taken or ignored). */
  rows: ReadonlyArray<Pick<JobFileRow, 'status' | 'reason'> & { listed?: boolean }>;
  /** The scan wrote a log line worth keeping: files recognised by their content after a clock change, or support files left that a later job says no more. */
  scanNoted: boolean;
}

/**
 * Whether a finished job found nothing: the scan succeeded, nothing was to import, retry or export, nothing failed. When in doubt it did
 * not, because a job kept by mistake is an annoyance and a failure hidden by mistake is a lie.
 *
 * A file no exporter takes (`skipped` / `not_taken`) that no earlier job of the card listed keeps the job: the row is what tells a person why
 * the file was left, once, and the dedupe index has no row for it; at the next plug the same file is listed already and the check is as empty
 * as any other. Rows that later scans read stay a reason to keep the job too, so that deleting them cannot change a later
 * import. A drop folder's job lists an ignored file once, and the next job leaves it out: the job that lists it first is kept (`loadListedIgnored`).
 * Any other card lists them at every scan, and the one thing a later job reads of them is that the left-over support files were said
 * once (`logLeftSupport`). A drop folder's file the after-import step is to move or delete is a row the job reached: that job is kept
 * whatever the card's rule says now, since the rule is read when the job ends.
 */
export function findsNothing(f: Findings): boolean {
  if (f.fatal || f.cancelled || f.retry || !f.mounted || f.upload || f.pending > 0 || f.transformFailures > 0) return false;
  if (f.scanNoted) return false;
  return f.rows.every((row) => {
    if (row.status !== 'skipped' && row.status !== 'ignored') return false;
    // A file no exporter takes was left on the card on purpose of the settings, and its row is what says why, the first time.
    if (row.status === 'skipped' && row.reason === 'not_taken' && row.listed !== true) return false;
    return !f.drop || (!reached(row) && row.status !== 'ignored');
  });
}

/** The rows, each told whether an earlier job of the card already listed its file (`loadListedIgnored`: the history floor applies). */
function withListed(st: JobState, rows: readonly JobFileRow[]): Findings['rows'] {
  if (!rows.some((r) => r.status === 'skipped' && r.reason === 'not_taken')) return rows;
  const { volumeId, id } = st.job;
  const listedEarlier = loadListedIgnored(st.deps.db, volumeId, id);
  return rows.map((r) => ({ status: r.status, reason: r.reason, listed: listedEarlier.has(dedupeKey(volumeId, r.relpath ?? '', r.size ?? 0, r.mtime ?? 0)) }));
}

/** The facts `findsNothing` reads, from the job's state and its settled rows. */
export function findingsOf(st: JobState, rows: readonly JobFileRow[]): Findings {
  const { card } = st;
  return {
    fatal: st.fatal !== undefined,
    cancelled: st.token.cancelled,
    retry: st.job.retryOf !== undefined,
    mounted: card !== undefined,
    upload: card?.session.kind === 'upload',
    drop: card?.session.kind === 'drop',
    pending: st.pending.length,
    transformFailures: st.transformFailures,
    rows: withListed(st, rows),
    scanNoted: st.scanNoted,
  };
}

/** Whether anything else points at the job: a notification, a delivery, or a row of the dedupe index it wrote. */
function hangsOn(db: Db, jobId: number): boolean {
  const any = (rows: unknown[]): boolean => rows.length > 0;
  return (
    any(db.select({ id: notifications.id }).from(notifications).where(eq(notifications.job_id, jobId)).limit(1).all()) ||
    any(db.select({ ts: notificationLog.ts }).from(notificationLog).where(eq(notificationLog.job_id, jobId)).limit(1).all()) ||
    any(db.select({ key: importedFiles.relpath }).from(importedFiles).where(eq(importedFiles.job_id, jobId)).limit(1).all()) ||
    any(db.select({ key: importedFileExporters.relpath }).from(importedFileExporters).where(eq(importedFileExporters.job_id, jobId)).limit(1).all()) ||
    any(db.select({ key: sidecarCopies.relpath }).from(sidecarCopies).where(eq(sidecarCopies.job_id, jobId)).limit(1).all())
  );
}

/**
 * Removes the job and everything that hangs on it (its rows, their export results, its log) in one transaction, and says whether it did.
 * It does nothing, and answers false, when a notification, a delivery or a row of the dedupe index names the job: such a job is kept.
 * The dedupe index, the stored fingerprint and every other row of the card are not touched.
 */
export function removeJob(db: Db, jobId: number): boolean {
  return db.transaction((tx) => {
    // One connection: the reads through `db` are inside this transaction.
    if (hangsOn(db, jobId)) return false;
    tx.delete(exportResults).where(eq(exportResults.job_id, jobId)).run();
    tx.delete(jobFiles).where(eq(jobFiles.job_id, jobId)).run();
    tx.delete(jobLog).where(eq(jobLog.job_id, jobId)).run();
    tx.delete(jobs).where(eq(jobs.id, jobId)).run();
    return true;
  });
}
