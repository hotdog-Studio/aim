import { eq } from 'drizzle-orm';
import { exportResults, jobFiles, jobs, volumes } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { JobStatus } from '@aim/core/events';
import type { MediaFile } from '@aim/core/plugins';
import { countsFromRows, dateRange, fileStatusFrom, finalStatus } from '../counters.ts';
import type { Counts } from '../counters.ts';
import { messageOf } from '../errors.ts';
import { cancelOutcome } from '../jobs.ts';
import { setPhase, settleFile, updateJob } from './state.ts';
import type { JobState } from './state.ts';

interface Outcome {
  status: JobStatus;
  message: string | null;
}

/** Files the job never got to: cancelled under a cancel, else failed (with the fatal error). */
function settleRemaining(st: JobState): void {
  const ids = st.card?.instances.map((i) => i.id) ?? [];
  const cancelled = st.token.cancelled;
  for (const p of st.pending) {
    if (p.final !== undefined) continue;
    const status = fileStatusFrom(p.results, ids, cancelled);
    settleFile(st, p, status, status === 'failed' ? st.fatal : undefined);
  }
}

async function runAfterExport(st: JobState): Promise<void> {
  const { afterExport } = st.deps;
  if (afterExport === undefined) return;
  const files = st.pending
    .filter((p) => p.final === 'imported' || p.final === 'partial')
    .flatMap((p): MediaFile[] => (p.media === undefined ? [] : [p.media]));
  if (files.length === 0) return;
  try {
    await afterExport(st.job.id, files);
  } catch (e) {
    st.log('warn', `After-export step failed: ${messageOf(e)}`);
  }
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** R6: a user cancel ends `cancelled`; any other cancel reason fails the job with that reason. */
function outcomeOf(st: JobState, counts: Counts): Outcome {
  const cancel = st.token.cancelled ? cancelOutcome(st.token.reason) : undefined;
  const fatal = st.fatal ?? (cancel?.status === 'failed' ? cancel.message : undefined);
  const status = finalStatus(counts, fatal, cancel?.status === 'cancelled');
  if (fatal !== undefined) return { status, message: fatal };
  if (cancel !== undefined) return { status, message: cancel.message };
  if (counts.suspicious > 0) {
    return { status, message: plural(counts.suspicious, 'file has a suspicious date', 'files have suspicious dates') };
  }
  return { status, message: null };
}

function summaryLine(status: JobStatus, c: Counts): string {
  return (
    `Finished ${status}: ${c.imported} imported, ${c.partial} partial, ${c.failed} failed, ` +
    `${c.cancelled} cancelled, ${c.skipped} skipped, ${c.ignored} ignored`
  );
}

/** `NotifyEvent.job` never carries the settings snapshot. */
function withoutSnapshot(row: JobRow): Omit<JobRow, 'settings_snapshot'> {
  const job: Partial<JobRow> = { ...row };
  delete job.settings_snapshot;
  return job as Omit<JobRow, 'settings_snapshot'>;
}

function notifyFinished(st: JobState, outcome: Outcome): void {
  const { notify, db } = st.deps;
  if (notify === undefined) return;
  const row = db.select().from(jobs).where(eq(jobs.id, st.job.id)).get();
  const volume = db.select().from(volumes).where(eq(volumes.id, st.job.volumeId)).get();
  try {
    notify({
      name: outcome.status === 'success' ? 'job.finished' : 'job.problem',
      at: st.now().toISOString(),
      job: row === undefined ? undefined : withoutSnapshot(row),
      volume,
      message: outcome.message ?? undefined,
    });
  } catch (e) {
    st.log('warn', `Notification failed: ${messageOf(e)}`);
  }
}

/**
 * Settles every file, derives the counters from the rows, writes the terminal row and notifies.
 * The work dir is removed by the caller.
 */
export async function finishPhase(st: JobState): Promise<JobStatus> {
  setPhase(st, 'finishing');
  settleRemaining(st);
  await runAfterExport(st);
  const { db } = st.deps;
  const rows = db.select().from(jobFiles).where(eq(jobFiles.job_id, st.job.id)).all();
  const results = db.select().from(exportResults).where(eq(exportResults.job_id, st.job.id)).all();
  const counts = countsFromRows(rows, results);
  const outcome = outcomeOf(st, counts);
  updateJob(st, {
    status: outcome.status,
    message: outcome.message,
    files_done: counts.imported,
    files_skipped: counts.skipped,
    files_failed: counts.failed,
    files_ignored: counts.ignored,
    files_partial: counts.partial,
    bytes_done: counts.bytes,
    photos: counts.photos,
    videos: counts.videos,
    ...dateRange(rows),
    finished_at: st.now().toISOString(),
  });
  st.progress.finish(counts.imported, counts.bytes);
  st.log(outcome.status === 'success' ? 'info' : 'warn', summaryLine(outcome.status, counts));
  notifyFinished(st, outcome);
  return outcome.status;
}
