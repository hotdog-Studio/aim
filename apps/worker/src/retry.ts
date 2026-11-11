import { and, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import { exportResults, importedFileExporters, jobFiles, jobs, volumes } from '@aim/core/db';
import type { Db, ExportResultRow, JobFileRow } from '@aim/core/db';
import { extOf, mediaKindOf } from '@aim/core/media';
import { resolveSettings } from '@aim/core/rules';
import type { AppSettings, ExporterInstance } from '@aim/core/settings';
import { isUploadVolume } from '@aim/core/upload';
import { parseRules } from './devices.ts';
import type { DeviceManager } from './devices.ts';
import { ConflictError, NotFoundError } from './errors.ts';
import { keepSidecarSources, leftSupportLine, listsSidecars } from './importer/state.ts';
import { instancesCopyingAll, instancesLeavingSupport } from './importer/takes.ts';
import type { JobState, LandedResult, MountedCard, PendingFile, RetriedFile, RetryPlan } from './importer/state.ts';
import type { JobQueue } from './jobs.ts';
import { loadImportedKeys, scanVolume } from './scan.ts';
import type { ScannedFile } from './scan.ts';
import { SettingsStore } from './settings-store.ts';

export type { RetryPlan } from './importer/state.ts';

type PlannedFile = RetryPlan['files'][number];

/** A planned file the card no longer holds as the same file. */
const MISSING_FROM_CARD = 'missing from card';

/** Whether `jobId` is itself a retry. */
function isRetryJob(db: Db, jobId: number): boolean {
  return typeof db.select({ of: jobs.retry_of }).from(jobs).where(eq(jobs.id, jobId)).get()?.of === 'number';
}

/**
 * Retryable rows: `partial`, and `failed` with no reason (a `read_error` is not retryable); a support file keeps its reason `support`.
 * In a RETRY job, a row left `cancelled` too (R838): a Cancel or a restart cut the retry, and these are the files it never reached; a
 * chain whose latest job was cut would otherwise offer Retry nowhere (R823). Any other job's cancelled rows are not retryable: a plain
 * Import lists them again.
 */
function retryableRows(db: Db, jobId: number): JobFileRow[] {
  const cut = isRetryJob(db, jobId) ? and(eq(jobFiles.status, 'cancelled'), isNull(jobFiles.reason)) : undefined;
  return db
    .select()
    .from(jobFiles)
    .where(
      and(
        eq(jobFiles.job_id, jobId),
        or(and(inArray(jobFiles.status, ['partial', 'failed']), or(isNull(jobFiles.reason), eq(jobFiles.reason, 'support'))), cut),
      ),
    )
    .orderBy(jobFiles.id)
    .all();
}

/** Adds `id` to the ids listed under `key`, once. */
function addOnce<K>(map: Map<K, string[]>, key: K, id: string): void {
  const ids = map.get(key) ?? [];
  if (!ids.includes(id)) ids.push(id);
  map.set(key, ids);
}

/** Each file's failed instances in the job, in the order they were recorded. */
function failedInstances(db: Db, jobId: number): Map<number, string[]> {
  const rows = db
    .select({ file: exportResults.file_rowid, instance: exportResults.exporter_id })
    .from(exportResults)
    .where(and(eq(exportResults.job_id, jobId), eq(exportResults.status, 'failed')))
    .orderBy(sql`rowid`)
    .all();
  const byFile = new Map<number, string[]>();
  for (const { file, instance } of rows) {
    if (file !== null && instance !== null) addOnce(byFile, file, instance);
  }
  return byFile;
}

/**
 * The instances a cut retry's cancelled row is planned for (R838): those the retry planned for the file, less those that already did
 * or skipped it in the retry, plus those that failed it there. When that leaves none the planned ones stand; undefined when the
 * retry's plan does not know the file and nothing failed it, so the caller falls back to the enabled instances.
 */
function owedAfterCut(planned: string[] | undefined, done: ReadonlySet<string> | undefined, failed: string[] | undefined): string[] | undefined {
  const owed = [...new Set([...(planned ?? []).filter((id) => done?.has(id) !== true), ...(failed ?? [])])];
  if (owed.length > 0) return owed;
  return planned === undefined ? undefined : [...planned];
}

/** Each file's instances that did or skipped it in the job itself, by row id: what a cut retry had already landed. */
function landedInJob(db: Db, jobId: number): Map<number, Set<string>> {
  const rows = db
    .select({ file: exportResults.file_rowid, instance: exportResults.exporter_id })
    .from(exportResults)
    .where(and(eq(exportResults.job_id, jobId), ne(exportResults.status, 'failed')))
    .all();
  const byFile = new Map<number, Set<string>>();
  for (const { file, instance } of rows) {
    if (file === null || instance === null) continue;
    byFile.set(file, (byFile.get(file) ?? new Set()).add(instance));
  }
  return byFile;
}

/** A file as a job and its retries all know it (each job has its own rows): its relpath, size and mtime. */
const fileKey = (relpath: string | null, size: number | null, mtime: number | null): string =>
  `${relpath ?? ''}\0${size ?? 0}\0${mtime ?? 0}`;

/** `jobId` and the jobs it retries, back to the first import. */
function retryChain(db: Db, jobId: number): number[] {
  const chain: number[] = [];
  let id: number | null | undefined = jobId;
  while (typeof id === 'number' && !chain.includes(id)) {
    chain.push(id);
    id = db.select({ of: jobs.retry_of }).from(jobs).where(eq(jobs.id, id)).get()?.of;
  }
  return chain;
}

/** The results of the instances that did or skipped a file in `jobId` or a job it retries, oldest first, with the file's key. */
function landedRows(db: Db, jobId: number, chain: readonly number[] = retryChain(db, jobId)) {
  return db
    .select({
      relpath: jobFiles.relpath,
      size: jobFiles.size,
      mtime: jobFiles.mtime,
      exporter_id: exportResults.exporter_id,
      status: exportResults.status,
      location: exportResults.location,
      verified: exportResults.verified,
      error: exportResults.error,
      variant: exportResults.variant,
    })
    .from(exportResults)
    .innerJoin(jobFiles, eq(jobFiles.id, exportResults.file_rowid))
    .where(and(inArray(exportResults.job_id, [...chain]), ne(exportResults.status, 'failed')))
    .orderBy(sql`${exportResults}.rowid`)
    .all();
}

type LandedRows = ReturnType<typeof landedRows>;

/**
 * The instances that hold each file of the chain's jobs by their per-instance record (GC7, `imported_file_exporters`), keyed by
 * `fileKey`, in the order recorded. A re-run for new instances is a job of its own, whose chain holds none of the results of the
 * instances that landed the file in an earlier job (R232): their records are what says they have it.
 */
function recordedInstances(db: Db, jobId: number, chain: readonly number[]): Map<string, string[]> {
  const volume = db.select({ id: jobs.volume_id }).from(jobs).where(eq(jobs.id, jobId)).get()?.id;
  const byFile = new Map<string, string[]>();
  if (volume === null || volume === undefined) return byFile;
  const rows = db
    .selectDistinct({ relpath: jobFiles.relpath, size: jobFiles.size, mtime: jobFiles.mtime, exporter_id: importedFileExporters.exporter_id })
    .from(importedFileExporters)
    .innerJoin(
      jobFiles,
      and(
        eq(jobFiles.relpath, importedFileExporters.relpath),
        eq(jobFiles.size, importedFileExporters.size),
        eq(jobFiles.mtime, importedFileExporters.mtime),
      ),
    )
    .where(and(eq(importedFileExporters.volume_id, volume), inArray(jobFiles.job_id, [...chain])))
    .orderBy(sql`${importedFileExporters}.rowid`)
    .all();
  for (const { relpath, size, mtime, exporter_id } of rows) addOnce(byFile, fileKey(relpath, size, mtime), exporter_id);
  return byFile;
}

/**
 * Each file's landed instances (R22): those that did or skipped it in `jobId` or in a job it
 * retries, in the order they were recorded, keyed by `fileKey`, then the other instances whose per-instance record says they hold
 * the file (R232). `rows` are the chain's `landedRows` when the caller already holds them (`planRetry` reads them once for the
 * instances and the results). `chain` is the retry chain when the caller has walked it already.
 */
export function landedInstances(
  db: Db,
  jobId: number,
  rows: LandedRows = landedRows(db, jobId),
  chain: readonly number[] = retryChain(db, jobId),
): Map<string, string[]> {
  const byFile = new Map<string, string[]>();
  for (const { relpath, size, mtime, exporter_id } of rows) {
    if (exporter_id !== null) addOnce(byFile, fileKey(relpath, size, mtime), exporter_id);
  }
  for (const [key, ids] of recordedInstances(db, jobId, chain)) {
    for (const id of ids) addOnce(byFile, key, id);
  }
  return byFile;
}

/**
 * Each file's landed results (final review I-1): what those instances reported, oldest job first and in the order recorded, keyed by
 * `fileKey`. A retry's exporters that describe the job's destinations (the webhook, the script, the manifest) read them through
 * `ExportContext.earlierResults`, since the instances that landed the file ran in an earlier job of the chain. The location is as
 * stored, with a derived file's variant prefix (R127), which `earlierResults` strips for the file it is asked about.
 *
 * A destination the chain reports twice (an instance that answered the same location again in a later retry: a webhook's URL, the
 * manifest's path) appears once, where the oldest job put it (R636): the key is the exporter and the location as stored.
 */
export function landedResults(db: Db, jobId: number, rows: LandedRows = landedRows(db, jobId)): Map<string, LandedResult[]> {
  const byFile = new Map<string, Map<string, LandedResult>>();
  for (const { relpath, size, mtime, ...result } of rows) {
    if (result.exporter_id === null) continue;
    const key = fileKey(relpath, size, mtime);
    const results = byFile.get(key) ?? new Map<string, LandedResult>();
    const once = `${result.exporter_id}\0${result.location ?? ''}`;
    if (!results.has(once)) results.set(once, result);
    byFile.set(key, results);
  }
  return new Map([...byFile].map(([key, results]) => [key, [...results.values()]]));
}

/** The settings as stored, parsed (and repaired) the way the worker's store does it. */
function storedSettings(db: Db): AppSettings {
  return new SettingsStore(db, {}, {
    log: () => {
      // The worker's own store reports a damaged document when it reads it.
    },
  }).get();
}

/** The ids of the instances now enabled for the job's card, in run order. */
function enabledInstanceIds(db: Db, jobId: number, app: AppSettings): string[] {
  const row = db
    .select({ rules: volumes.rules })
    .from(jobs)
    .leftJoin(volumes, eq(volumes.id, jobs.volume_id))
    .where(eq(jobs.id, jobId))
    .get();
  return resolveSettings(app, parseRules(row?.rules)).exporters.map((i) => i.id);
}

/** A row a merge settled `skipped` / `merged`: a member of the group whose first file's relpath it records (`merged_head`). */
interface MemberRow {
  id: number;
  relpath: string;
  size: number;
  mtime: number;
}

/**
 * The members a merge settled `skipped` / `merged` in `jobId` or a job it retries, by the relpath of their group's first file
 * (`merged_head`), the file whose row the merged file sits on: the merged file's own name (`IMG_1.hdr.jpg`) is not read for it, so a
 * RAW that shares the first file's stem is no match. A first file that carried two merges (an HDR, then a panorama) lists the members
 * of both (O10), each once by its `fileKey`. A member row from before migration 0011 has no head: not found, and the retry is of the
 * first file alone.
 */
function mergedMembers(db: Db, chain: readonly number[]): Map<string, MemberRow[]> {
  const named = db
    .select({ head: jobFiles.merged_head, id: jobFiles.id, relpath: jobFiles.relpath, size: jobFiles.size, mtime: jobFiles.mtime })
    .from(jobFiles)
    .where(and(inArray(jobFiles.job_id, [...chain]), eq(jobFiles.reason, 'merged'), isNotNull(jobFiles.merged_head)))
    .orderBy(jobFiles.id)
    .all();
  const byHead = new Map<string, Map<string, MemberRow>>();
  for (const { head, id, relpath, size, mtime } of named) {
    // `merged_head` is not null: the query above selects only rows that have one.
    const members = byHead.get(head!) ?? new Map<string, MemberRow>();
    const key = fileKey(relpath, size, mtime);
    if (!members.has(key)) members.set(key, { id, relpath: relpath ?? '', size: size ?? 0, mtime: mtime ?? 0 });
    byHead.set(head!, members);
  }
  return new Map([...byHead].map(([head, members]) => [head, [...members.values()]]));
}

/** The keys of the files `jobId` or a job it retries holds as a row of their own (not as a merged member): a later retry already handled them. */
function ownRowKeys(db: Db, chain: readonly number[]): Set<string> {
  const rows = db
    .select({ relpath: jobFiles.relpath, size: jobFiles.size, mtime: jobFiles.mtime })
    .from(jobFiles)
    .where(and(inArray(jobFiles.job_id, [...chain]), or(isNull(jobFiles.reason), ne(jobFiles.reason, 'merged'))))
    .all();
  return new Set(rows.map((r) => fileKey(r.relpath, r.size, r.mtime)));
}

/** What a retry does with the members of the merges a retryable first file carried (O10). */
interface MemberPlan {
  /** Members with no row of their own: planned as files of their own, right after their first file. */
  planned: Map<number, MemberRow[]>;
  /** Retryable rows that are merged members, by the relpath of the first file of their merge, whether or not that file is retried too. */
  flagged: Map<number, string>;
  /** Members per retryable first file (zero when every member was settled by a later retry), the retryable ones included. */
  counts: Map<number, number>;
}

const rowKey = (r: JobFileRow): string => fileKey(r.relpath, r.size, r.mtime);
const memberKey = (m: MemberRow): string => fileKey(m.relpath, m.size, m.mtime);

/** The retryable rows that are members of any merge in the chain (a retry of a retry): the relpath of their first file, by row id. */
function flagMembers(rows: JobFileRow[], byHead: Map<string, MemberRow[]>): Map<number, string> {
  const headOf = new Map<string, string>();
  for (const [head, members] of byHead) {
    for (const member of members) headOf.set(memberKey(member), head);
  }
  const flagged = new Map<number, string>();
  for (const row of rows) {
    const head = headOf.get(rowKey(row));
    if (head !== undefined) flagged.set(row.id, head);
  }
  return flagged;
}

/**
 * O10: a Retry of a failed merged first row with `keep_original` off exports every member's original. Each retryable row that is the
 * `merged_head` of merged members gets them: a member with a row of its own in the chain (retryable: it stays that ordinary retried
 * file; settled by a later retry: it is left alone) is not planned twice, and every other member becomes a planned file of its own.
 * A first file with all its members settled still counts zero members, so it is known as one. When two retryable rows share a relpath
 * (a camera's two slots) the first takes the members.
 */
function planMembers(db: Db, chain: readonly number[], rows: JobFileRow[]): MemberPlan {
  const plan: MemberPlan = { planned: new Map(), flagged: new Map(), counts: new Map() };
  const byHead = mergedMembers(db, chain);
  if (byHead.size === 0) return plan;
  plan.flagged = flagMembers(rows, byHead);
  const retryable = new Set(rows.map(rowKey));
  const own = ownRowKeys(db, chain);
  // A camera's second slot shares the first file's relpath: its row counts 0 members (it has no merge of its own), which only marks it.
  const handled = new Set<string>();
  for (const row of rows) {
    const head = row.relpath ?? '';
    const members = byHead.get(head);
    if (members === undefined) continue;
    const mine = handled.has(head) ? [] : members;
    handled.add(head);
    const toPlan = mine.filter((m) => !own.has(memberKey(m)));
    if (toPlan.length > 0) plan.planned.set(row.id, toPlan);
    plan.counts.set(row.id, toPlan.length + mine.filter((m) => retryable.has(memberKey(m))).length);
  }
  return plan;
}

/** A retryable row or a merged member as the plan lists it: its own key's landed instances and results. */
function plannedFile(
  file: { id: number; relpath: string | null; size: number | null; mtime: number | null },
  instances: string[],
  landed: { instances: Map<string, string[]>; results: Map<string, LandedResult[]> },
): PlannedFile {
  const key = fileKey(file.relpath, file.size, file.mtime);
  return {
    fileRowId: file.id,
    relpath: file.relpath ?? '',
    size: file.size ?? 0,
    mtime: file.mtime ?? 0,
    instances,
    landed: landed.instances.get(key) ?? [],
    landedResults: landed.results.get(key) ?? [],
  };
}

/** The instances the plan of the job `jobId` retries gave each file, by key: what a retry cut short had meant for the files it left. */
function plannedInstances(db: Db, jobId: number, app: AppSettings | undefined): Map<string, string[]> {
  const of = db.select({ of: jobs.retry_of }).from(jobs).where(eq(jobs.id, jobId)).get()?.of;
  const plan = typeof of === 'number' ? planRetry(db, of, app) : { files: [] };
  return new Map(plan.files.map((f) => [fileKey(f.relpath, f.size, f.mtime), f.instances]));
}

/**
 * What a retry of `jobId` re-runs: each retryable file with the instances that failed it, or
 * every instance now enabled for the card when none was recorded (the job never got to it), and
 * the instances that landed it (`landedInstances`). `app` defaults to the stored settings.
 *
 * A retryable file that is the first file of a merge (`keep_original` off) is followed by the group's members, which that merge
 * settled `skipped` / `merged` (O10): each is planned as a file of its own, with the first file's instances, its own row's checksum
 * (`fileRowId` is that row's id), and `memberOf` naming the first file, which gets `members`. No merge is made again: a retry exports
 * each member's original beside the first file's. Every retryable row that is a first file or a member of a merge anywhere in the
 * chain is marked (`members`, which may be 0, or `memberOf`), so none of them is grouped again.
 */
export function planRetry(db: Db, jobId: number, app?: AppSettings): RetryPlan {
  const rows = retryableRows(db, jobId);
  if (rows.length === 0) return { files: [] };
  const failed = failedInstances(db, jobId);
  // One query for the instances and the results alike (R636).
  // The chain is walked once for the results, the records and the merge members.
  const chain = retryChain(db, jobId);
  const landedAll = landedRows(db, jobId, chain);
  const landed = { instances: landedInstances(db, jobId, landedAll, chain), results: landedResults(db, jobId, landedAll) };
  let enabled: string[] | undefined;
  let meant: Map<string, string[]> | undefined;
  let landedHere: Map<number, Set<string>> | undefined;
  const instancesOf = (row: JobFileRow): string[] => {
    const recorded = failed.get(row.id);
    if (row.status === 'cancelled') {
      // A file the cut retry never reached (R838): the instances that retry planned it for (the chain's failures for its key), less
      // those that already did or skipped it in this job, plus the ones that failed it here. Both halves of a partly done row count:
      // an instance that failed it is retried, one that was cut off is run, one that landed it is not run again.
      meant ??= plannedInstances(db, jobId, app);
      landedHere ??= landedInJob(db, jobId);
      const owed = owedAfterCut(meant.get(rowKey(row)), landedHere.get(row.id), recorded);
      if (owed !== undefined) return owed;
    }
    if (recorded !== undefined) return [...recorded];
    enabled ??= enabledInstanceIds(db, jobId, app ?? storedSettings(db));
    return [...enabled];
  };
  const members = planMembers(db, chain, rows);
  return {
    files: rows.flatMap((row) => {
      const instances = instancesOf(row);
      const head: PlannedFile = {
        ...plannedFile(row, instances, landed),
        members: members.counts.get(row.id),
        memberOf: members.flagged.get(row.id),
      };
      const after = (members.planned.get(row.id) ?? []).map((m): PlannedFile => ({ ...plannedFile(m, [...instances], landed), memberOf: row.relpath ?? '' }));
      return [head, ...after];
    }),
  };
}

/**
 * The latest retry of `jobId`'s chain, the job to retry instead, or undefined when none retried it (D7, C1-09, R823): Retry is offered
 * only on the latest job of a chain, whatever its outcome (cancelled, failed, partial), because re-running an older job would run again
 * the files its retry already landed, and on a move/delete drop card find them taken. Walks from the job to its retry, and that
 * one's, to the end. When the latest has nothing retryable, no job of the chain can be retried. Its web twin is `retriedAs` in
 * `apps/web/src/server/queries.ts`.
 */
export function retriedAs(db: Db, jobId: number): number | undefined {
  const seen = new Set<number>([jobId]);
  let latest: number | undefined;
  for (let id = jobId; ; ) {
    const next = db
      .select({ id: jobs.id })
      .from(jobs)
      .where(eq(jobs.retry_of, id))
      .orderBy(desc(jobs.id))
      .all()
      .find((j) => !seen.has(j.id));
    if (next === undefined) return latest;
    seen.add(next.id);
    latest = next.id;
    id = next.id;
  }
}

/**
 * Queues a retry of `jobId` on its card and returns the new job's id. NotFoundError for an
 * unknown job; ConflictError for an upload's job ("Upload the files again"), for a job that was already retried
 * ("Retried as #N", the latest retry of its chain, D7), when the card is not
 * connected, when it is ignored (as for an import), when nothing is retryable, or (from the
 * queue) when the card is busy.
 */
export async function requestRetry(
  deps: { db: Db; devices: DeviceManager; queue: JobQueue },
  jobId: number,
): Promise<number> {
  const job = deps.db
    .select({ volumeId: jobs.volume_id, ignored: volumes.ignored })
    .from(jobs)
    .leftJoin(volumes, eq(volumes.id, jobs.volume_id))
    .where(eq(jobs.id, jobId))
    .get();
  if (job === undefined) throw new NotFoundError(`Unknown job ${jobId}`);
  const { volumeId } = job;
  // An upload's files come from the browser, which sends them again with its next upload.
  if (volumeId !== null && isUploadVolume(volumeId)) throw new ConflictError('Upload the files again');
  // The job's retry already took its files; the latest of the chain is the one to retry (D7).
  const later = retriedAs(deps.db, jobId);
  if (later !== undefined) throw new ConflictError(`Retried as #${later}`);
  if (volumeId === null || deps.devices.get(volumeId) === undefined) throw new ConflictError('Card not connected');
  if (job.ignored) throw new ConflictError('Card is ignored');
  // The plan's files, without resolving their instances.
  if (retryableRows(deps.db, jobId).length === 0) throw new ConflictError('Nothing to retry');
  const id = await deps.queue.enqueue(volumeId, 'manual', { retryOf: jobId });
  // The card tracks auto imports by itself; tracking this one too cancels it if the card is pulled.
  deps.devices.jobStarted(volumeId, id);
  return id;
}

/**
 * The instances a retry runs: the picked ones that some planned file failed. A failed instance
 * that is not picked any more is logged; its files are left for a later retry.
 */
export function retryInstances(st: JobState, picked: ExporterInstance[], plan: RetryPlan): ExporterInstance[] {
  const wanted = new Set(plan.files.flatMap((f) => f.instances));
  for (const id of wanted) {
    if (!picked.some((i) => i.id === id)) st.log('warn', `Exporter "${id}" is not enabled; its failed files are not retried`);
  }
  return picked.filter((i) => wanted.has(i.id));
}

/** A listed file is the planned one only with the same relpath, size and mtime (the dedupe key). */
function isSameFile(f: PlannedFile, listed: ScannedFile): boolean {
  return listed.relpath === f.relpath && listed.size === f.size && listed.mtime === f.mtime;
}

/**
 * Each planned file's own listed file, or none: in plan order, each takes the first listed file
 * that is the same file and that no planned file took before it. A camera's two card slots can
 * hold one relpath (R163), listed in slot order as the job's rows were; keyed by relpath alone,
 * both rows would read the last slot's file.
 */
function pairWithListing(plan: PlannedFile[], listed: ScannedFile[]): Map<PlannedFile, ScannedFile> {
  const byRelpath = Map.groupBy(listed, (s) => s.relpath);
  const taken = new Set<ScannedFile>();
  const pairs = new Map<PlannedFile, ScannedFile>();
  for (const f of plan) {
    const own = byRelpath.get(f.relpath)?.find((s) => !taken.has(s) && isSameFile(f, s));
    if (own === undefined) continue;
    taken.add(own);
    pairs.set(f, own);
  }
  return pairs;
}

/** A planned file the card no longer has, described from its plan. */
function unlisted(f: PlannedFile): ScannedFile {
  const ext = extOf(f.relpath);
  const kind = mediaKindOf(f.relpath);
  return { relpath: f.relpath, size: f.size, mtime: f.mtime, classification: { status: 'pending' }, ext, kind, sidecars: [] };
}

/**
 * The new job's row: pending, or failed when not on the card (`found` is its listed file). Only the checksum is carried over
 * (the copy still verifies against it); dates and camera are read again (R28).
 */
function copiedRow(jobId: number, f: PlannedFile, checksum: string | null, found: ScannedFile | undefined) {
  return {
    job_id: jobId,
    relpath: f.relpath,
    size: f.size,
    mtime: f.mtime,
    checksum,
    ...(found === undefined ? { status: 'failed', error: MISSING_FROM_CARD } : { status: 'pending' }),
    // A support file a retry re-runs keeps its marker, so a crash during the retry never takes it for a photo (M7).
    ...(found?.support === undefined ? {} : { support: 1 }),
  };
}

/**
 * A file's failure, before any export, for one instance it was run for: the original's result, with the reason in `error`. A later
 * Retry asks only the instances that have one (R29, R233).
 */
export function failedResult(jobId: number, rowId: number, instanceId: string, error: string): ExportResultRow {
  return {
    job_id: jobId,
    file_rowid: rowId,
    exporter_id: instanceId,
    status: 'failed',
    location: null,
    verified: null,
    error,
    variant: '',
  };
}

/** A missing file's failure for one instance it was retried against (R29). */
const missingResult = (jobId: number, rowId: number, instanceId: string): ExportResultRow => failedResult(jobId, rowId, instanceId, MISSING_FROM_CARD);

/** A planned file as the job retries it: a merge's first file and its members are exported as the originals they are (O10). */
function retriedOf(f: PlannedFile, instances: string[], checksum: string | null): RetriedFile {
  return {
    instances,
    landed: f.landed,
    landedResults: f.landedResults,
    checksum: checksum ?? undefined,
    originalOnly: f.members !== undefined || f.memberOf !== undefined ? true : undefined,
    members: f.members,
    memberOf: f.memberOf,
  };
}

/**
 * A retry's inventory, in place of the scan: one `job_files` row per planned file that an
 * instance of this job retries. The card is listed once (as a scan lists it, so sidecars still
 * go with their media file, R26, and a camera downloads them with it, DO5). A planned file it no
 * longer holds as the same file fails `missing from card` with no reason, so it stays retryable,
 * and gets a failed result for each of its instances, so a later retry asks only them again (R29).
 */
export async function retryInventory(st: JobState, card: MountedCard, plan: RetryPlan): Promise<PendingFile[]> {
  const { db } = st.deps;
  const listed = await scanVolume(card.session, {
    requireDcim: false,
    extensions: card.resolved.extensions,
    // As the original job's scan: an upload lists none, so its essential files stay media.
    sidecars: listsSidecars(card.session),
    // A support file a retry re-runs is still one: it stays `ignored` / `support` once it lands. No instance is due it here; the plan names them.
    supportInstances: listsSidecars(card.session) ? [] : undefined,
    wholeTree: card.cameraFolders && !card.resolved.general.require_dcim,
    imported: loadImportedKeys(db, st.job.volumeId),
    instances: card.instances.map((i) => i.id),
  });
  keepSidecarSources(st, listed);
  const onCard = pairWithListing(plan.files, listed);
  const running = new Set(card.instances.map((i) => i.id));
  // A support file is copied only by an instance whose layout keeps the card's tree (decision 2): one whose layout changed since is left alone.
  const mirrors = new Set(instancesCopyingAll(card.instances, st.deps.plugins));
  const left = new Map<string, number>();
  const work = plan.files.flatMap((f) => {
    const s = onCard.get(f);
    const support = s?.support !== undefined;
    const instances = f.instances.filter((id) => running.has(id) && (!support || mirrors.has(id)));
    if (support) {
      for (const id of f.instances.filter((i) => running.has(i) && !mirrors.has(i))) left.set(id, (left.get(id) ?? 0) + 1);
    }
    if (instances.length === 0) return [];
    const found: ScannedFile | undefined = s === undefined ? undefined : { ...s, classification: { status: 'pending' } };
    return [{ f, instances, found }];
  });
  const pending = db.transaction((tx) =>
    work.map(({ f, instances, found }, i): PendingFile => {
      const from = tx
        .select({ checksum: jobFiles.checksum })
        .from(jobFiles)
        .where(eq(jobFiles.id, f.fileRowId))
        .get();
      const checksum = from?.checksum ?? null;
      const row = copiedRow(st.job.id, f, checksum, found);
      const rowId = tx.insert(jobFiles).values(row).returning({ id: jobFiles.id }).get().id;
      const p: PendingFile = {
        scanned: found ?? unlisted(f),
        rowId,
        seq: i + 1,
        localPath: '',
        results: [],
        // A card read error on a file another instance landed is not the card's (R22).
        retry: retriedOf(f, instances, checksum),
      };
      if (found === undefined) {
        // `instances` is never empty here: files no instance of this job retries were left out.
        const failures = instances.map((id) => missingResult(st.job.id, rowId, id));
        tx.insert(exportResults).values(failures).run();
        p.results.push(...failures);
        p.final = 'failed';
      }
      return p;
    }),
  );
  const missing = pending.filter((p) => p.final !== undefined).length;
  st.log('info', `Retrying ${pending.length} files: ${missing} missing from card`);
  for (const instance of instancesLeavingSupport(card.instances, st.deps.plugins)) {
    const n = left.get(instance.id) ?? 0;
    if (n > 0) st.log('info', leftSupportLine(instance.name, n));
  }
  return pending;
}
