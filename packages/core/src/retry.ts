import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { exportResults, jobFiles, jobs } from './db/index.ts';
import type { Db, JobFileRow } from './db/index.ts';

/**
 * Which files a Retry of a job takes, and for which instances, in one place for the worker (which plans the retry) and the web app
 * (which disables the button when there is nothing to retry): the two must agree, or the button offers a Retry that answers 409.
 */

/** A file as a job and its retries all know it (each job has its own rows): its relpath, size and mtime. */
export const fileKey = (relpath: string | null, size: number | null, mtime: number | null): string =>
  `${relpath ?? ''}\0${size ?? 0}\0${mtime ?? 0}`;

const keyOf = (r: JobFileRow): string => fileKey(r.relpath, r.size, r.mtime);

/** One file a Retry takes. `instances` is what it is owed to; undefined for a failed file with no recorded failure (the job never got to it): every enabled instance. */
export interface RetryRow {
  row: JobFileRow;
  instances: string[] | undefined;
}

/** Each retryable row's failed instances in the job, in the order they were recorded. */
function failedInstances(db: Db, jobId: number): Map<number, string[]> {
  const rows = db
    .select({ file: exportResults.file_rowid, instance: exportResults.exporter_id })
    .from(exportResults)
    .where(and(eq(exportResults.job_id, jobId), eq(exportResults.status, 'failed')))
    .orderBy(sql`rowid`)
    .all();
  const byFile = new Map<number, string[]>();
  for (const { file, instance } of rows) {
    if (file === null || instance === null) continue;
    const ids = byFile.get(file) ?? [];
    if (!ids.includes(instance)) ids.push(instance);
    byFile.set(file, ids);
  }
  return byFile;
}

/** What a job's instances reported for one row: results per instance (any status), the ones that failed, the variants seen. */
interface RowResults {
  counts: Map<string, number>;
  failed: Set<string>;
  variants: Set<string>;
}

function resultsByRow(db: Db, jobId: number): Map<number, RowResults> {
  const rows = db
    .select({ file: exportResults.file_rowid, instance: exportResults.exporter_id, status: exportResults.status, variant: exportResults.variant })
    .from(exportResults)
    .where(eq(exportResults.job_id, jobId))
    .all();
  const byRow = new Map<number, RowResults>();
  for (const { file, instance, status, variant } of rows) {
    if (file === null || instance === null) continue;
    const seen = byRow.get(file) ?? { counts: new Map(), failed: new Set(), variants: new Set() };
    seen.counts.set(instance, (seen.counts.get(instance) ?? 0) + 1);
    if (status === 'failed') seen.failed.add(instance);
    seen.variants.add(variant ?? '');
    byRow.set(file, seen);
  }
  return byRow;
}

/**
 * The instances that have landed a row in the job: a result for every file of the row (its original and each derived file, R127, as
 * the importer's `fileStatusFrom` counts them) and none of them failed. How many files the row has is read off what the instances
 * reported: the most results any instance gave it, or the distinct variants seen, and at least one.
 */
function landedBy(seen: RowResults | undefined): Set<string> {
  if (seen === undefined) return new Set();
  const expected = Math.max(1, seen.variants.size, ...seen.counts.values());
  return new Set([...seen.counts].filter(([id, count]) => count >= expected && !seen.failed.has(id)).map(([id]) => id));
}

/**
 * What a retry job that was cut short (a Cancel, a restart) still owes a row it left `cancelled` (R838): the instances the retry
 * planned for the file, less those that landed it in the retry, plus those that failed it there, of the instances enabled now. None:
 * the row owes nothing and is not retryable (the plan drifted since the cut, say an instance was disabled).
 */
function owedAfterCut(planned: string[], seen: RowResults | undefined, recorded: string[] | undefined, enabled: string[]): string[] {
  const done = landedBy(seen);
  const owed = new Set([...planned.filter((id) => !done.has(id)), ...(recorded ?? [])]);
  return enabled.filter((id) => owed.has(id));
}

/**
 * The rows a Retry of \`jobId\` takes, in row order, each with the instances it is owed to: \`partial\` and \`failed\` rows with no reason
 * (a \`read_error\` is not retryable; a support file keeps its reason \`support\`), and in a RETRY job the rows left \`cancelled\` (R838). The
 * latter, the files the retry never reached, are owed what \`owedAfterCut\` says, from the plan of the job it retries (this function, one
 * level up the chain), and a row that owes nothing to an enabled instance is left out. A job that is not a retry has no such rows: a
 * plain Import lists its cancelled files again. \`enabled\` gives the ids of the instances enabled for the job's card, in run order.
 */
export function retryRows(db: Db, jobId: number, enabled: () => string[]): RetryRow[] {
  const job = db.select({ of: jobs.retry_of }).from(jobs).where(eq(jobs.id, jobId)).get();
  const parent = typeof job?.of === 'number' ? job.of : undefined;
  const failed = failedInstances(db, jobId);
  const selectable = and(inArray(jobFiles.status, ['partial', 'failed']), or(isNull(jobFiles.reason), eq(jobFiles.reason, 'support')));
  const cut = parent === undefined ? undefined : and(eq(jobFiles.status, 'cancelled'), isNull(jobFiles.reason));
  const rows = db
    .select()
    .from(jobFiles)
    .where(and(eq(jobFiles.job_id, jobId), or(selectable, cut)))
    .orderBy(jobFiles.id)
    .all();
  if (!rows.some((r) => r.status === 'cancelled')) return rows.map((row) => ({ row, instances: failed.get(row.id) }));
  const now = enabled();
  const planned = new Map(retryRows(db, parent!, enabled).map((p) => [keyOf(p.row), p.instances ?? now]));
  const results = resultsByRow(db, jobId);
  return rows.flatMap((row): RetryRow[] => {
    if (row.status !== 'cancelled') return [{ row, instances: failed.get(row.id) }];
    const owed = owedAfterCut(planned.get(keyOf(row)) ?? [], results.get(row.id), failed.get(row.id), now);
    return owed.length === 0 ? [] : [{ row, instances: owed }];
  });
}

/** How many files a Retry of the job takes: the web app's `files_retryable`, which disables the button at zero. */
export const retryableCount = (db: Db, jobId: number, enabled: () => string[]): number => retryRows(db, jobId, enabled).length;
