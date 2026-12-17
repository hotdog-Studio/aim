import { and, eq, isNull } from 'drizzle-orm';
import pLimit from 'p-limit';
import { exportResults, importedFiles, jobFiles, jobs } from '@aim/core/db';
import type { JobFileRow } from '@aim/core/db';
import type { JobStatus } from '@aim/core/events';
import type { NotifyEventName } from '@aim/core/notifications';
import type { MediaFile } from '@aim/core/plugins';
import { counterColumns, countsFromRows, fileStatusFrom, finalStatus } from '../counters.ts';
import type { Counts } from '../counters.ts';
import { messageOf } from '../errors.ts';
import { hashFile } from '../hash.ts';
import { cancelOutcome } from '../jobs.ts';
import { sidecarCounter } from './export.ts';
import { findingsOf, findsNothing, removeJob } from './empty.ts';
import { releaseCard } from './release.ts';
import { countedFiles, indexImported, instanceIdsFor, isSupport, notifyJob, recordInstanceHas, resultsOwed, setPhase, settleFile, updateJob } from './state.ts';
import type { JobState, PendingFile } from './state.ts';

interface Outcome {
  status: JobStatus;
  message: string | null;
}

/** Files the job never got to: cancelled under a cancel, else failed (with the fatal error). */
function settleRemaining(st: JobState): void {
  const cancelled = st.token.cancelled;
  for (const p of st.pending) {
    if (p.final !== undefined) continue;
    const status = fileStatusFrom(p.results, instanceIdsFor(st.card, p), cancelled, resultsOwed(p));
    settleFile(st, p, status, status === 'failed' ? st.fatal : undefined);
  }
}

/** A file in the dedupe index whose camera body is known but that no exporter hashed and the duplicate check did not read. */
const lacksChecksum = (p: PendingFile): boolean =>
  (p.final === 'imported' || p.final === 'skipped') &&
  !isSupport(p) &&
  p.media?.body !== undefined &&
  p.media.checksum === undefined &&
  p.hash === undefined;

/** Reads the file once for its xxh128 and writes it to the file's two rows; an unreadable file is left without one. */
async function recordChecksum(st: JobState, p: PendingFile & { media: NonNullable<PendingFile['media']> }): Promise<void> {
  if (st.token.cancelled) return;
  try {
    st.deps.queue.updateView(st.job.id, { current_file: p.scanned.relpath });
    const hash = (await hashFile(p.media.path, { signal: st.token.signal })).xxh128;
    p.hash = hash;
    const { db } = st.deps;
    db.update(importedFiles)
      .set({ checksum: hash })
      .where(
        and(
          eq(importedFiles.volume_id, st.job.volumeId),
          eq(importedFiles.relpath, p.scanned.relpath),
          eq(importedFiles.size, p.scanned.size),
          eq(importedFiles.mtime, p.scanned.mtime),
          isNull(importedFiles.checksum),
        ),
      )
      .run();
    db.update(jobFiles).set({ checksum: hash }).where(and(eq(jobFiles.id, p.rowId), isNull(jobFiles.checksum))).run();
  } catch (e) {
    if (!st.token.cancelled) st.log('warn', `Could not read ${p.scanned.relpath} for its checksum: ${messageOf(e)}`);
  }
}

/**
 * The checksum a later job compares a file of the same camera body against (Decision 5): an exporter that hashes (Folder)
 * or the duplicate check has given most files theirs; the rest (an rclone or Immich copy) are read once here, with a
 * body known. Never for a file without one, which no earlier job could match.
 */
async function recordChecksums(st: JobState): Promise<void> {
  const files = st.pending.filter((pending) => lacksChecksum(pending)).filter((p): p is PendingFile & { media: NonNullable<PendingFile['media']> } => p.media !== undefined);
  if (files.length === 0 || st.token.cancelled) return;
  st.log('info', `Reading ${files.length} ${files.length === 1 ? 'file' : 'files'} once more for the checksum that finds a copy of it later`);
  const limit = pLimit(2);
  await Promise.all(files.map((p) => limit(() => recordChecksum(st, p))));
}

async function runAfterExport(st: JobState): Promise<void> {
  const { afterExport } = st.deps;
  // R134: a job that ends cancelled (a user cancel, a pulled card, a shutdown) skips the step.
  if (afterExport === undefined || st.token.cancelled) return;
  // A support file has no thumbnail and no place in the catalogue.
  const files = countedFiles(st.pending)
    .filter((p) => p.final === 'imported' || p.final === 'partial')
    .flatMap((p): MediaFile[] => (p.media === undefined ? [] : [p.media]));
  if (files.length === 0) return;
  try {
    await afterExport(st.job.id, files, st.token.signal);
  } catch (e) {
    st.log('warn', `After-export step failed: ${messageOf(e)}`);
  }
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * Whether the orderly stop found nothing left to do (D154): every file the job listed has its final result and the last ones landed while the stop waited for them.
 * ALL of this must hold, and in any doubt the job ends `failed` / "interrupted" as it always did: the reason is the orderly stop's and it never became hard (no Quit now, no
 * person's cancel, no pulled card); the scan ran to its end; no file is cancelled (an unfinished file, a file of an exporter that did not run, one a stop during the download, the
 * dates or the transforms left, all read cancelled); no step the job still owed was left out (an exporter that did not run, an exporter's end-of-job hook); the job had no fatal
 * error; and this job imported at least one file, so a stop never turns a job that did nothing into a success.
 */
function endedWholeUnderStop(st: JobState, counts: Counts): boolean {
  return st.token.orderlyStop && st.fatal === undefined && st.scanFinished && !st.stopSkipped && counts.cancelled === 0 && counts.imported > 0;
}

/** The one line of the job's log for a job that ended that way: what the stop still left out. */
const STOP_LEFT_OUT_LINE = 'The stop came while the last files landed, and every file is imported; the stop left out the second read for the checksum a later import compares by, and the thumbnails';

/**
 * R6: a user cancel ends `cancelled`; any other cancel reason fails the job with that reason, except an orderly stop that found
 * nothing left to do (`endedWholeUnderStop`): that job ends as what its files say.
 * Otherwise the message names the transform failures and the suspicious dates, if any.
 */
function outcomeOf(st: JobState, counts: Counts, whole: boolean): Outcome {
  const cancel = st.token.cancelled && !whole ? cancelOutcome(st.token.reason) : undefined;
  const fatal = st.fatal ?? (cancel?.status === 'failed' ? cancel.message : undefined);
  const status = finalStatus(counts, fatal, cancel?.status === 'cancelled', st.transformFailures);
  if (fatal !== undefined) return { status, message: fatal };
  if (cancel !== undefined) return { status, message: cancel.message };
  const notes: string[] = [];
  if (st.transformFailures > 0) notes.push(plural(st.transformFailures, 'transform failure', 'transform failures'));
  if (counts.suspicious > 0) {
    notes.push(plural(counts.suspicious, 'file has a suspicious date', 'files have suspicious dates'));
  }
  return { status, message: notes.length > 0 ? notes.join('; ') : null };
}

function summaryLine(status: JobStatus, c: Counts): string {
  return (
    `Finished ${status}: ${c.imported} imported, ${c.partial} partial, ${c.failed} failed, ` +
    `${c.cancelled} cancelled, ${c.skipped} skipped, ${c.ignored} ignored`
  );
}

/**
 * `job.finished` for a success that imported a file, `job.problem` for partial or failed; a cancelled job sends nothing, and neither does
 * a success with nothing imported, even a job that was kept (a file no exporter takes, a drop folder's moved files): nothing happened that a
 * person needs told, and a failure never ends in `success`.
 */
function finishEvent(status: JobStatus, counts: Counts): NotifyEventName | undefined {
  if (status === 'success') return counts.imported > 0 ? 'job.finished' : undefined;
  if (status === 'partial' || status === 'failed') return 'job.problem';
  return undefined;
}

const TERMINAL: ReadonlySet<JobStatus> = new Set(['success', 'partial', 'failed', 'cancelled']);

const isTerminal = (status: string | null | undefined): status is JobStatus => TERMINAL.has(status as JobStatus);

/**
 * The bytes the run moved beyond its media files' own (M8): the sidecars of the files that landed, as the instances copy them,
 * and the support files that landed. Only what landed counts, so a job that copied everything ends with `bytes_done` equal to
 * `bytes_total`, and a file that failed or was found at the destination leaves its bytes out.
 */
function movedExtraBytes(st: JobState): number {
  if (st.card === undefined) return 0;
  const sidecarsOf = sidecarCounter(st, st.card);
  return st.pending.reduce((sum, p) => {
    if (p.final !== 'imported' && p.final !== 'partial') return sum;
    return sum + (isSupport(p) ? p.scanned.size : sidecarsOf(p));
  }, 0);
}

/**
 * A duplicate of a file of this job, or a member a merge replaced, enters the dedupe index only when that file landed (imported, or
 * found at every destination): if the twin failed, the content is nowhere, and the next import of its card must treat it as a new file.
 */
function indexDuplicates(st: JobState): void {
  for (const p of st.pending) {
    const twin = p.duplicate?.twin ?? p.merged?.twin;
    if (twin !== undefined && (twin.final === 'imported' || twin.final === 'skipped')) indexImported(st, p);
  }
}

/**
 * O10: a retried member's original is exported to the instances that failed the merged file, while the others hold the member as part
 * of the merge they landed. They have the file too (their per-instance record, GC7), whatever became of the member in this retry:
 * a member that failed is still inside the merged file they keep, and the next import must not offer it to them, though
 * `keep_original` is off for it (it stays retryable for the instances that failed it). The holders are the instances that landed
 * the first file in the jobs retried.
 */
function recordMergeHolders(st: JobState): void {
  const heads = new Map(st.pending.filter((p) => p.retry?.members !== undefined).map((p) => [p.scanned.relpath, p]));
  for (const p of st.pending) {
    const head = p.retry?.memberOf === undefined ? undefined : heads.get(p.retry.memberOf);
    if (head === undefined) continue;
    for (const id of head.retry!.landed) recordInstanceHas(st, p, id);
  }
}

/**
 * Settles the files left and derives the counters from the rows, plus a drop folder's skipped
 * files that have none (R285): every write of the counters, and the summary line, goes through
 * here. The photo and video tallies count rows only; the bytes add the sidecars and support files that landed.
 */
function settledCounts(st: JobState): { rows: JobFileRow[]; counts: Counts } {
  settleRemaining(st);
  indexDuplicates(st);
  recordMergeHolders(st);
  const { db } = st.deps;
  const rows = db.select().from(jobFiles).where(eq(jobFiles.job_id, st.job.id)).all();
  const results = db.select().from(exportResults).where(eq(exportResults.job_id, st.job.id)).all();
  const counts = countsFromRows(rows, results, new Set(st.pending.filter((p) => isSupport(p)).map((p) => p.rowId)));
  counts.skipped += st.unlistedSkipped;
  counts.bytes += movedExtraBytes(st);
  return { rows, counts };
}

/** The status the job's row already ended with, if it has: a forced shutdown failed it (R209). */
function storedEnd(st: JobState): JobStatus | undefined {
  const stored = st.deps.db.select({ status: jobs.status }).from(jobs).where(eq(jobs.id, st.job.id)).get()?.status;
  return isTerminal(stored) ? stored : undefined;
}

/** A job that has already ended keeps that end: its files settle and its counters follow them. */
function keepEnd(st: JobState, ended: JobStatus): JobStatus {
  const { rows, counts } = settledCounts(st);
  updateJob(st, counterColumns(counts, rows));
  return ended;
}

/**
 * A check that found nothing (`findsNothing`) leaves no job: the row is removed with everything that hangs on it in one transaction, the card is
 * released once the removal is certain (a job that is kept goes on to its own release, after its finish reads), and nothing is sent. What a finish
 * stores besides the job is stored by the caller as for any job that succeeded (the drop folder's fingerprint, the card's state), so the same
 * check does not run again. There is no await between the check of the row's end and the removal, so a job a forced shutdown failed
 * meanwhile is never removed. True when the job was removed.
 */
function leavesNoJob(st: JobState, rows: readonly JobFileRow[]): boolean {
  if (st.card === undefined || !findsNothing(findingsOf(st, rows))) return false;
  if (!removeJob(st.deps.db, st.job.id)) return false;
  releaseCard(st, st.card, true);
  st.job.removed = true;
  st.job.noFiles = st.listedNothing;
  return true;
}

/**
 * Settles every file and derives the counters from the rows. A check that finds nothing (`leavesNoJob`) ends there: its job is removed and the
 * caller learns of it from `job.removed`. Any other job gets its outcome, runs the after-export step (thumbnails), then writes the terminal
 * row and notifies (a success that imported a file sends `job.finished`, a failed or partial one `job.problem`). The work dir is removed by the caller.
 * A job whose row has already ended (a forced shutdown failed it while this run went on, R209)
 * keeps that end: its files settle and its counters follow them, nothing else is written or sent.
 */
export async function finishPhase(st: JobState): Promise<JobStatus> {
  const ended = storedEnd(st);
  if (ended !== undefined) return keepEnd(st, ended);
  setPhase(st, 'finishing');
  const { rows, counts } = settledCounts(st);
  if (leavesNoJob(st, rows)) return 'success';
  await recordChecksums(st);
  const whole = endedWholeUnderStop(st, counts);
  const outcome = outcomeOf(st, counts, whole);
  if (whole) st.log('info', STOP_LEFT_OUT_LINE);
  // R120: every file has settled, so the outcome is fixed before the after-export step; a cancel
  // or a pulled card while it runs stops it and leaves the job as its files determined.
  await runAfterExport(st);
  // The finish phase's reads (checksums, thumbnails) are over: only now may a pull of the card stop mattering to the job (C1-07).
  if (st.card !== undefined) releaseCard(st, st.card, true);
  // The shutdown may have failed the job while the step ran (R224); this read and the write below
  // run with no await between them.
  const endedMeanwhile = storedEnd(st);
  if (endedMeanwhile !== undefined) return keepEnd(st, endedMeanwhile);
  updateJob(st, {
    status: outcome.status,
    message: outcome.message,
    ...counterColumns(counts, rows),
    finished_at: st.now().toISOString(),
  });
  st.progress.finish(counts.imported, counts.bytes);
  st.log(outcome.status === 'success' ? 'info' : 'warn', summaryLine(outcome.status, counts));
  const event = finishEvent(outcome.status, counts);
  if (event !== undefined) notifyJob(st, event, outcome.message ?? undefined);
  return outcome.status;
}
