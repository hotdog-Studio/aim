import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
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

/** What a job's instances reported for one row (its `fileKey`): results per instance (any status), the ones that failed, the variants seen. */
interface RowResults {
  key: string;
  counts: Map<string, number>;
  failed: Set<string>;
  variants: Set<string>;
}

function resultsByRow(db: Db, jobId: number): Map<number, RowResults> {
  const rows = db
    .select({
      file: exportResults.file_rowid,
      instance: exportResults.exporter_id,
      status: exportResults.status,
      variant: exportResults.variant,
      relpath: jobFiles.relpath,
      size: jobFiles.size,
      mtime: jobFiles.mtime,
    })
    .from(exportResults)
    .innerJoin(jobFiles, eq(jobFiles.id, exportResults.file_rowid))
    .where(eq(exportResults.job_id, jobId))
    .all();
  const byRow = new Map<number, RowResults>();
  for (const { file, instance, status, variant, relpath, size, mtime } of rows) {
    if (file === null || instance === null) continue;
    const seen = byRow.get(file) ?? { key: fileKey(relpath, size, mtime), counts: new Map(), failed: new Set(), variants: new Set() };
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
function landedBy(seen: RowResults): string[] {
  const expected = Math.max(1, seen.variants.size, ...seen.counts.values());
  return [...seen.counts].filter(([id, count]) => count >= expected && !seen.failed.has(id)).map(([id]) => id);
}

/**
 * The instances that landed each file in the job (`landedBy`), by `fileKey`. A row's landing counts for every row of the job with its
 * key, two slots holding the very same file (R874): the instance holds those bytes, and copying them again would only add a duplicate.
 */
function landedByKey(db: Db, jobId: number): Map<string, Set<string>> {
  const byKey = new Map<string, Set<string>>();
  for (const seen of resultsByRow(db, jobId).values()) {
    const done = byKey.get(seen.key) ?? new Set<string>();
    for (const id of landedBy(seen)) done.add(id);
    byKey.set(seen.key, done);
  }
  return byKey;
}

/**
 * What a retry job that was cut short (a Cancel, a restart) still owes a row it left `cancelled` (R838): the instances the retry
 * planned for the file, less those that landed it (`done`, any row of the retry with its key), plus those that failed the row there,
 * of the instances enabled now. None: the row owes nothing and is not retryable (the plan drifted since the cut, say an instance was
 * disabled).
 */
function owedAfterCut(planned: string[], done: ReadonlySet<string> | undefined, recorded: string[] | undefined, enabled: string[]): string[] {
  const owed = new Set([...planned.filter((id) => done?.has(id) !== true), ...(recorded ?? [])]);
  return enabled.filter((id) => owed.has(id));
}

/** The job `jobId` retries, or undefined for a first import. */
function retryOf(db: Db, jobId: number): number | undefined {
  const of = db.select({ of: jobs.retry_of }).from(jobs).where(eq(jobs.id, jobId)).get()?.of;
  return typeof of === 'number' ? of : undefined;
}

/**
 * `jobId` and the jobs it retries, back to the first import. A `retry_of` that loops back to a job already in the chain ends it there
 * (none is written: a retry names an older job, but a damaged database must not hang a request).
 */
export function chainOf(db: Db, jobId: number): number[] {
  const chain = [jobId];
  for (let of = retryOf(db, jobId); of !== undefined && !chain.includes(of); of = retryOf(db, of)) chain.push(of);
  return chain;
}

/** Adds `ids` to the ids listed under `key`, each once, in a list of its own. */
function addAll(map: Map<string, string[]>, key: string, ids: string[]): void {
  const listed = map.get(key) ?? [];
  for (const id of ids) if (!listed.includes(id)) listed.push(id);
  map.set(key, listed);
}

/**
 * What a Retry of `chain[0]` (`chain` is its `chainOf`) plans for each file, by `fileKey`, as the worker's `planRetry` lists it: each of
 * its `rows` (`retryRows`) with the instances it is owed to (every enabled one, `now`, when none was recorded), and after a merge's first
 * file the members that merge settled `skipped` / `merged` on it (O10, by `merged_head`) with the first file's instances. A member with a
 * row of its own in the chain is not planned as one (the worker's `planMembers`): it keeps its own row's instances. When two rows share
 * the first file's relpath (a camera's two slots) the first takes the members. The retry gives every planned file a row, members
 * included, so a cut retry's member row is known here (N4). Two planned files with one key (two slots holding the very same file) are
 * listed together, owed what either was: their rows in the retry cannot be told apart, and neither may be dropped.
 */
function plannedByKey(db: Db, chain: number[], rows: RetryRow[], now: string[]): Map<string, string[]> {
  const planned = new Map<string, string[]>();
  for (const p of rows) addAll(planned, keyOf(p.row), p.instances ?? now);
  const members = db
    .select()
    .from(jobFiles)
    .where(and(inArray(jobFiles.job_id, chain), eq(jobFiles.reason, 'merged'), isNotNull(jobFiles.merged_head)))
    .orderBy(jobFiles.id)
    .all();
  if (members.length === 0) return planned;
  const own = new Set(
    db
      .select({ relpath: jobFiles.relpath, size: jobFiles.size, mtime: jobFiles.mtime })
      .from(jobFiles)
      .where(and(inArray(jobFiles.job_id, chain), or(isNull(jobFiles.reason), ne(jobFiles.reason, 'merged'))))
      .all()
      .map((r) => fileKey(r.relpath, r.size, r.mtime)),
  );
  const byHead = new Map<string, string[]>();
  for (const p of rows) {
    const head = p.row.relpath ?? '';
    if (!byHead.has(head)) byHead.set(head, p.instances ?? now);
  }
  for (const member of members) {
    // `merged_head` is not null: the query selects only rows that have one.
    const instances = byHead.get(member.merged_head!);
    if (instances !== undefined && !own.has(keyOf(member))) addAll(planned, keyOf(member), instances);
  }
  return planned;
}

/**
 * The rows a Retry of `jobId` takes, in row order, each with the instances it is owed to: `partial` and `failed` rows with no reason
 * (a `read_error` is not retryable; a support file keeps its reason `support`), and in a RETRY job the rows left `cancelled` (R838). The
 * latter, the files the retry never reached, are owed what `owedAfterCut` says, from the plan of the job it retries (`plannedByKey`
 * over this function, one level up the chain: its rows and its merges' members), and a row that owes nothing to an enabled instance is
 * left out. A job that is not a retry has no such rows: a plain Import lists its cancelled files again. `enabled` gives the ids of the
 * instances enabled for the job's card, in run order.
 */
export function retryRows(db: Db, jobId: number, enabled: () => string[]): RetryRow[] {
  return rowsAt(db, chainOf(db, jobId), 0, enabled);
}

/** `retryRows` of `chain[at]`, planning a cut retry from `chain[at + 1]`, so the recursion ends with the chain (a loop included). */
function rowsAt(db: Db, chain: number[], at: number, enabled: () => string[]): RetryRow[] {
  const jobId = chain[at]!;
  const above = chain.slice(at + 1);
  // The last job of a chain that looped back is a retry too; its cancelled rows are planned from nothing (owed only what failed them).
  const isRetry = above.length > 0 || retryOf(db, jobId) !== undefined;
  const failed = failedInstances(db, jobId);
  const selectable = and(inArray(jobFiles.status, ['partial', 'failed']), or(isNull(jobFiles.reason), eq(jobFiles.reason, 'support')));
  const cut = isRetry ? and(eq(jobFiles.status, 'cancelled'), isNull(jobFiles.reason)) : undefined;
  const rows = db
    .select()
    .from(jobFiles)
    .where(and(eq(jobFiles.job_id, jobId), or(selectable, cut)))
    .orderBy(jobFiles.id)
    .all();
  if (!rows.some((r) => r.status === 'cancelled')) return rows.map((row) => ({ row, instances: failed.get(row.id) }));
  const now = enabled();
  const planned = above.length === 0 ? new Map<string, string[]>() : plannedByKey(db, above, rowsAt(db, chain, at + 1, enabled), now);
  const landed = landedByKey(db, jobId);
  return rows.flatMap((row): RetryRow[] => {
    if (row.status !== 'cancelled') return [{ row, instances: failed.get(row.id) }];
    const owed = owedAfterCut(planned.get(keyOf(row)) ?? [], landed.get(keyOf(row)), failed.get(row.id), now);
    return owed.length === 0 ? [] : [{ row, instances: owed }];
  });
}

/** How many files a Retry of the job takes: the web app's `files_retryable`, which disables the button at zero. */
export const retryableCount = (db: Db, jobId: number, enabled: () => string[]): number => retryRows(db, jobId, enabled).length;
