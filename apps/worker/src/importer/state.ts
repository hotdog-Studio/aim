import { eq } from 'drizzle-orm';
import { importedFileExporters, importedFiles, jobFiles, jobs } from '@aim/core/db';
import type { Db, ExportResultRow, JobRow, VolumeRow } from '@aim/core/db';
import type { JobPhase } from '@aim/core/events';
import type { WallClock } from '@aim/core/layout';
import type { NotifyEvent, NotifyEventName } from '@aim/core/notifications';
import type { ExportContext, MediaFile, SourceFile, SourceSession } from '@aim/core/plugins';
import type { ResolvedSettings } from '@aim/core/rules';
import type { ExporterInstance } from '@aim/core/settings';
import type { Bus } from '../bus.ts';
import type { JobLogger } from '../context.ts';
import { fileStatusFrom } from '../counters.ts';
import type { FlightBoard } from '../finishing.ts';
import type { FinalFileStatus } from '../counters.ts';
import type { DeviceManager } from '../devices.ts';
import { messageOf } from '../errors.ts';
import { CHECKSUM_MISMATCH } from '../hash.ts';
import { jobEvent } from '../jobs.ts';
import type { CancelToken, JobQueue, QueuedJob } from '../jobs.ts';
import type { PluginRegistry } from '../plugins/registry.ts';
import type { ScannedFile } from '../scan.ts';
import type { SettingsStore } from '../settings-store.ts';
import type { ThumbFile, ThumbsResult } from '../thumbs.ts';
import type { JobProgress } from './progress.ts';

export interface ImportDeps {
  /** Where each running job says which file it is finishing (the worker's stop reports it). */
  flights?: FlightBoard;
  db: Db;
  bus: Bus;
  devices: DeviceManager;
  settings: SettingsStore;
  plugins: PluginRegistry;
  queue: JobQueue;
  configDir: string;
  /** Zone for mtime-based dates and the import time (the worker's `TZ`). */
  tz?: string;
  /** The host name an exporter's context carries (`os.hostname()` when omitted). */
  host?: string;
  /** AIM's version an exporter's context carries (`dev` when omitted). */
  appVersion?: string;
  now?: () => Date;
  /**
   * Thumbnails: one for every file the job read the date of, made right after the dates and before anything is copied. `size` is
   * the card's `thumb_size`, `signal` the job's cancel (the step stops starting files on it) and `onDone` hears how many files are
   * done. Resolves with the checksum of every file it read in full, which the job then uses for the duplicate check, the
   * destinations that compare and the dedupe index. A step that fails is a warn line and the job goes on. Unset: no thumbnails.
   */
  makeThumbs?: (jobId: number, files: ThumbFile[], opts: { size: number; signal: AbortSignal; onDone: (done: number) => void }) => Promise<ThumbsResult>;
  notify?: (ev: NotifyEvent) => void;
  /** Bytes free where the work dir is, checked before a download. Default: the filesystem's (`statfs`). */
  freeBytes?: (dir: string) => Promise<number>;
  /** The worker's own log: where a line goes that comes after a job was removed at its finish, which has no log of its own to hold it. */
  log?: (line: string) => void;
}

/**
 * An earlier job's result for a retried file, as its row stored it: the location still carries a derived file's variant prefix
 * (`proxy:/photos/…`).
 */
export type LandedResult = Pick<ExportResultRow, 'exporter_id' | 'status' | 'location' | 'verified' | 'error' | 'variant'>;

/**
 * The files a retry re-runs (see `planRetry`): a file `partial`, or `failed` with no reason, in
 * the original job, with the instances to run for it and the instances that already landed it.
 */
export interface RetryPlan {
  /**
   * A merge's first file (`keep_original` off) carries `members`, and each of its members is a file of the plan of its own,
   * right after it, with `memberOf` naming the first file (the earlier rule that the members stay merged and unexported is gone).
   */
  files: Array<{
    /** The file's own row in the job that held it; a member's is the row the merge settled `skipped` / `merged`, which holds its checksum. */
    fileRowId: number;
    relpath: string;
    size: number;
    mtime: number;
    instances: string[];
    landed: string[];
    /** What those instances reported, oldest job first: the retry's `earlierResults` start with them. */
    landedResults: LandedResult[];
    /** Set on a first file of a merge: how many of its members this retry exports (planned members and retryable ones); 0 when a later retry settled them all. */
    members?: number;
    /** Set on a retryable member of a merge, and on the members planned: the relpath of the first file whose merge settled it. */
    memberOf?: string;
  }>;
}

/**
 * A retried file: the instances it is retried against, those that landed it before, and the
 * checksum its original job recorded.
 */
export interface RetriedFile {
  /** Only these instances run for the file, and only they settle it. */
  readonly instances: readonly string[];
  /** The instances that did or skipped it in the job retried or one it retries. */
  readonly landed: readonly string[];
  /** What they reported for it, oldest job first: the retry's exporters see these before this job's own results (`earlierResults`). */
  readonly landedResults: readonly LandedResult[];
  readonly checksum?: string;
  /**
   * Set on a merge's first file and on each of its members: the file's original is exported and the merge is not made again,
   * so a grouped transform takes none of them.
   */
  readonly originalOnly?: boolean;
  /** On the first file: how many members it has in this retry (0: all settled). */
  readonly members?: number;
  /** On a member: the relpath of the first file whose merge settled it. */
  readonly memberOf?: string;
}

/** A file the scan found new: its inventory row and what the job learned about it. */
export interface PendingFile {
  readonly scanned: ScannedFile;
  readonly rowId: number;
  /** 1-based position in the job, for `{seq}`. */
  readonly seq: number;
  /** Where the file can be read: the card itself, or the work dir for a downloaded copy. */
  localPath: string;
  /** A downloaded copy's own size and mtime; the scanned ones stay the dedupe key. */
  local?: { size: number; mtime: number };
  /** Set once its dates were read; only such files are exported. */
  media?: MediaFile;
  /**
   * Set by the transform stage: what the exporters get for this row, `media` unless a transform
   * dropped it, then the files derived from it. Unset, they get `media` alone.
   */
  outputs?: MediaFile[];
  readonly results: ExportResultRow[];
  /** Set once its row holds its final status. */
  final?: FinalFileStatus;
  /** Set in a retry job. */
  readonly retry?: RetriedFile;
  /** A known file: the instances it still runs for, those with no record of it; undefined = every instance. */
  readonly only?: readonly string[];
  /** The instances whose exporter type takes the file's kind; undefined = every instance takes it. */
  readonly takers?: readonly string[];
  /** The file's xxh128 when the duplicate check had to read it (a same-size candidate); recorded in the dedupe index. */
  hash?: string;
  /**
   * Set when the file's content is identical to one already imported from the same camera body: it is skipped, never copied.
   * `twin` is the file of this job it is identical to; the duplicate enters the dedupe index only if that one landed.
   */
  duplicate?: { readonly of: string; readonly job?: number; readonly twin?: PendingFile };
  /**
   * Set when a grouped transform replaced the file with a merged one on the group's first file's row (`twin`): the row is
   * `skipped` / `merged` and nothing of it is exported. It enters the dedupe index once the first file's row landed.
   */
  merged?: { readonly twin: PendingFile };
}

/** What the mounting phase established. */
export interface MountedCard {
  readonly volume: VolumeRow;
  readonly resolved: ResolvedSettings;
  readonly session: SourceSession;
  /** The card's source has camera folders, so "Only camera folders" applies to its scan. */
  readonly cameraFolders: boolean;
  /** Enabled instances in `order`, narrowed to the job's own list when it names one. */
  readonly instances: ExporterInstance[];
  /** An uploader follows, so local copies compute SHA-1 on their read pass. */
  readonly wantSha1: boolean;
  /** What the exporters are told of the card's source (`ExportContext.source`): set for a drop folder card only. */
  readonly source?: ExportContext['source'];
  /** A retry job's plan, read from its original job at mount. */
  readonly retry?: RetryPlan;
}

export interface JobState {
  readonly deps: ImportDeps;
  readonly job: QueuedJob;
  readonly token: CancelToken;
  readonly log: JobLogger;
  readonly now: () => Date;
  readonly workDir: string;
  readonly importedAt: WallClock;
  readonly progress: JobProgress;
  card?: MountedCard;
  pending: PendingFile[];
  /** The scan's sidecar entries (`ignored` / `sidecar`) by relpath, kept so a download session can fetch them. */
  readonly sidecarSources: Map<string, SourceFile>;
  fatal?: string;
  /** Files a transform failed for: the job ends `partial` (their originals were still exported). */
  transformFailures: number;
  /**
   * A drop folder's files already imported: skipped with no row, so the finish adds them to
   * the rows' skipped count.
   */
  unlistedSkipped: number;
  /**
   * The scan wrote a line in the job's log that is worth keeping, so the job stays (`findsNothing`): it recognised files by their content after
   * a clock or time-zone change (`rememberShifted`), or said that support files are left that no instance copies (`logLeftSupport`), which a
   * later job says no more.
   */
  scanNoted: boolean;
  /** The scan listed no file at all (`scanCard`): the card says so when the check leaves no job. */
  listedNothing: boolean;
  /** The scan (or a retry's inventory) ran to its end with no cancel: every file of the job is listed. A stop during it leaves this false. */
  scanFinished: boolean;
  /** A step the job still owed was left out because of the stop: an exporter that had not run, or the end-of-job hook of one that had. */
  stopSkipped: boolean;
}

export function updateJob(st: JobState, values: Partial<JobRow>): void {
  st.deps.db.update(jobs).set(values).where(eq(jobs.id, st.job.id)).run();
}

/** Writes the phase to the row and the live view. */
export function setPhase(st: JobState, phase: JobPhase): void {
  updateJob(st, { phase });
  st.progress.phase(phase);
}

/** Keeps the scan's sidecar entries, so a camera downloads a file's sidecars with it. */
export function keepSidecarSources(st: JobState, scanned: readonly ScannedFile[]): void {
  for (const s of scanned) {
    const c = s.classification;
    if (c.status === 'ignored' && c.reason === 'sidecar') st.sidecarSources.set(s.relpath, s);
  }
}

/** `nas: checksum mismatch; usb: …` for the failed results, or null. */
export function failureText(results: ExportResultRow[]): string | null {
  const parts = results.filter((r) => r.status === 'failed').map((r) => `${r.exporter_id}: ${r.error ?? 'failed'}`);
  return parts.length > 0 ? parts.join('; ') : null;
}

/** The job-log line for an instance that copies every file but whose layout is no card mirror: `n` support files it leaves. */
export const leftSupportLine = (instanceName: string, n: number): string =>
  `${instanceName}: support files are copied only by a card-mirror layout; ${n} skipped`;

/** A support file: it rides the pipeline like a media file, but is no photo, video or audio of the job. */
export const isSupport = (p: PendingFile): boolean => p.scanned.support !== undefined;

/** The files the job counts as its own (`files_total`): the support files are copied along and counted in the bytes only. */
export const countedFiles = (pending: readonly PendingFile[]): PendingFile[] => pending.filter((p) => !isSupport(p));

/**
 * The status and reason a settled file's row is written with. A support file that landed (or was found at the
 * destination) stays `ignored` / `support` on the Files tab, as the scan listed it: it is no imported photo. A failure
 * of its copy shows as for any file (the job is `partial`, a retry copies it), but keeps the reason `support`, so the
 * tallies never take it for a photo.
 */
function rowStatus(p: PendingFile, status: FinalFileStatus): { status: string; reason: string | null } {
  if (isSupport(p)) return { status: status === 'imported' || status === 'skipped' ? 'ignored' : status, reason: 'support' };
  return { status, reason: status === 'skipped' ? 'at_destination' : null };
}

/**
 * The checksum column a settled file's row is written with. A file that failed only because every copy of it did not match its checksum drops it
 * (null): that checksum may be the bad read, and a Retry that carried it would fail the same way for good, so the Retry reads the file again.
 * Else the file's own, when it has one; none leaves the row's.
 */
function checksumOf(status: FinalFileStatus, p: PendingFile, checksum: string | undefined): { checksum?: string | null } {
  if (status === 'failed' && p.results.length > 0 && p.results.every((r) => r.status === 'failed' && r.error === CHECKSUM_MISMATCH)) return { checksum: null };
  return checksum === undefined ? {} : { checksum };
}

/**
 * Writes a file's final status (its error: the instances' failures, else `fallback`). A file every
 * instance that ran for it did or skipped enters the dedupe index at once; one they all
 * skipped is `skipped` / `at_destination`.
 */
export function settleFile(st: JobState, p: PendingFile, status: FinalFileStatus, fallback?: string): void {
  p.final = status;
  // A file with no checksum of its own leaves the one its row holds (the thumbnails step files one on the row as it goes).
  const checksum = p.media?.checksum ?? p.hash;
  st.deps.db
    .update(jobFiles)
    .set({
      ...rowStatus(p, status),
      ...checksumOf(status, p, checksum),
      error: failureText(p.results) ?? fallback ?? null,
    })
    .where(eq(jobFiles.id, p.rowId))
    .run();
  if (status !== 'imported' && status !== 'skipped') return;
  indexImported(st, p);
  if (status === 'imported' && !isSupport(p)) st.progress.fileImported();
}

/**
 * The file's key in the dedupe index, with the xxh128 and the camera body it is known by: the checksum an
 * exporter or the duplicate check produced, else none (the finish may add it); a support file has no body.
 */
export function indexImported(st: JobState, p: PendingFile): void {
  st.deps.db
    .insert(importedFiles)
    .values({
      volume_id: st.job.volumeId,
      relpath: p.scanned.relpath,
      size: p.scanned.size,
      mtime: p.scanned.mtime,
      job_id: st.job.id,
      imported_at: st.now().toISOString(),
      checksum: p.media?.checksum ?? p.hash ?? null,
      body: isSupport(p) ? null : (p.media?.body ?? null),
    })
    .onConflictDoNothing()
    .run();
}

/**
 * Whether `instanceId` runs for the file: every instance does, except those whose exporter type does not take
 * the file's kind, for a known file all but those without a record of it and in a retry all
 * but those it is retried against.
 */
export function runsFor(p: PendingFile, instanceId: string): boolean {
  if (p.takers?.includes(instanceId) === false) return false;
  return (p.only ?? p.retry?.instances)?.includes(instanceId) ?? true;
}

/** `instanceId` has the file (it did or skipped every file of the row): its per-instance record. */
export function recordInstanceHas(st: JobState, p: PendingFile, instanceId: string): void {
  st.deps.db
    .insert(importedFileExporters)
    .values({
      volume_id: st.job.volumeId,
      relpath: p.scanned.relpath,
      size: p.scanned.size,
      mtime: p.scanned.mtime,
      exporter_id: instanceId,
      job_id: st.job.id,
      imported_at: st.now().toISOString(),
    })
    .onConflictDoNothing()
    .run();
}

/** The job's instances that run for the file, and so settle it. */
export function instanceIdsFor(card: MountedCard | undefined, p: PendingFile): string[] {
  return (card?.instances ?? []).map((i) => i.id).filter((id) => runsFor(p, id));
}

/** The files the exporters get for the row: its original and the files derived from it, or none before its dates were read. */
export function outputsOf(p: PendingFile): MediaFile[] {
  return p.outputs ?? (p.media === undefined ? [] : [p.media]);
}

/** The results each instance owes the row: one per file it gets for it. */
export const resultsOwed = (p: PendingFile): number => Math.max(1, outputsOf(p).length);

/** Settles the file once every instance that runs for it has reported each of its files. */
export function settleIfComplete(st: JobState, card: MountedCard, p: PendingFile): void {
  if (p.final !== undefined) return;
  const ids = instanceIdsFor(card, p);
  const owed = resultsOwed(p);
  if (!ids.every((id) => p.results.filter((r) => r.exporter_id === id).length >= owed)) return;
  settleFile(st, p, fileStatusFrom(p.results, ids, false, owed));
}

/**
 * The file landed somewhere: an instance other than `instanceId` did or skipped it in this
 * job, or, for a retried file, in the job it retries or one before that. A known file re-run for
 * some instances (`only`) has a record for at least one other instance, so it landed too.
 */
export function landed(p: PendingFile, instanceId?: string): boolean {
  if (p.only !== undefined) return true;
  if (p.results.some((r) => r.exporter_id !== instanceId && r.status !== 'failed')) return true;
  return (p.retry?.landed.length ?? 0) > 0;
}

/**
 * The card could not be read for this file: `failed` / `read_error`, never partial. A file
 * that landed elsewhere ends plain `failed` with the error instead, so a retry offers it again (`retryable`, which `landed(p)` decides
 * unless the caller knows better).
 */
export function markReadError(st: JobState, p: PendingFile, error: string, retryable = landed(p)): void {
  p.final = 'failed';
  st.deps.db
    .update(jobFiles)
    .set({ status: 'failed', reason: retryable ? null : 'read_error', error })
    .where(eq(jobFiles.id, p.rowId))
    .run();
  st.log('warn', `Cannot read ${p.scanned.relpath}: ${error}`);
}

/** `{card}` for layouts: nickname, label, then id. */
export function cardName(volume: VolumeRow): string {
  return volume.nickname ?? volume.label ?? volume.id;
}

/** Hands an event about this job (its current row and volume) to `notify`; a throwing hook is logged. */
export function notifyJob(st: JobState, name: NotifyEventName, message?: string): void {
  const { notify, db } = st.deps;
  if (notify === undefined) return;
  try {
    notify(jobEvent(db, st.job, name, st.now(), message));
  } catch (e) {
    st.log('warn', `Notification failed: ${messageOf(e)}`);
  }
}
