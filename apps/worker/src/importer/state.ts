import { eq } from 'drizzle-orm';
import { importedFiles, jobFiles, jobs, volumes } from '@aim/core/db';
import type { Db, ExportResultRow, JobRow, VolumeRow } from '@aim/core/db';
import type { JobPhase } from '@aim/core/events';
import type { WallClock } from '@aim/core/layout';
import type { NotifyEvent, NotifyEventName } from '@aim/core/notifications';
import type { MediaFile, SourceSession } from '@aim/core/plugins';
import type { ResolvedSettings } from '@aim/core/rules';
import type { ExporterInstance } from '@aim/core/settings';
import type { Bus } from '../bus.ts';
import type { JobLogger } from '../context.ts';
import { fileStatusFrom } from '../counters.ts';
import type { FinalFileStatus } from '../counters.ts';
import type { DeviceManager } from '../devices.ts';
import { messageOf } from '../errors.ts';
import type { CancelToken, JobQueue, QueuedJob } from '../jobs.ts';
import type { PluginRegistry } from '../plugins/registry.ts';
import type { ScannedFile } from '../scan.ts';
import type { SettingsStore } from '../settings-store.ts';
import type { JobProgress } from './progress.ts';

export interface ImportDeps {
  db: Db;
  bus: Bus;
  devices: DeviceManager;
  settings: SettingsStore;
  plugins: PluginRegistry;
  queue: JobQueue;
  configDir: string;
  /** Zone for mtime-based dates and the import time (the worker's `TZ`). */
  tz?: string;
  now?: () => Date;
  /**
   * Thumbnails (Task 49): the imported and partial files, after the exporters ran. `signal` is
   * the job's cancel: the step stops on it, and a cancel during the step leaves the job's outcome
   * as its files determined (R120).
   */
  afterExport?: (jobId: number, files: MediaFile[], signal: AbortSignal) => Promise<void>;
  notify?: (ev: NotifyEvent) => void;
}

/**
 * The files a retry re-runs (see `planRetry`): a file `partial`, or `failed` with no reason, in
 * the original job, with the instances to run for it.
 */
export interface RetryPlan {
  files: Array<{ fileRowId: number; relpath: string; size: number; mtime: number; instances: string[] }>;
}

/** A retried file: the instances it is retried against, and the checksum its original job recorded. */
export interface RetriedFile {
  /** Only these instances run for the file, and only they settle it. */
  readonly instances: readonly string[];
  readonly checksum?: string;
}

/** A file the scan found new: its inventory row and what the job learned about it. */
export interface PendingFile {
  readonly scanned: ScannedFile;
  readonly rowId: number;
  /** 1-based position in the job, for `{seq}`. */
  readonly seq: number;
  /** Where the file can be read: the card itself, or the work dir for a downloaded copy. */
  localPath: string;
  /** Set once its dates were read; only such files are exported. */
  media?: MediaFile;
  /**
   * Set by the transform stage: what the exporters get for this row, `media` unless a transform
   * dropped it, then the files derived from it (R127). Unset, they get `media` alone.
   */
  outputs?: MediaFile[];
  readonly results: ExportResultRow[];
  /** Set once its row holds its final status. */
  final?: FinalFileStatus;
  /** Set in a retry job. */
  readonly retry?: RetriedFile;
}

/** What the mounting phase established. */
export interface MountedCard {
  readonly volume: VolumeRow;
  readonly resolved: ResolvedSettings;
  readonly session: SourceSession;
  /** Enabled instances in `order`, narrowed to the job's own list when it names one. */
  readonly instances: ExporterInstance[];
  /** An uploader follows, so local copies compute SHA-1 on their read pass. */
  readonly wantSha1: boolean;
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
  fatal?: string;
  /** Files a transform failed for: the job ends `partial` (their originals were still exported). */
  transformFailures: number;
}

export function updateJob(st: JobState, values: Partial<JobRow>): void {
  st.deps.db.update(jobs).set(values).where(eq(jobs.id, st.job.id)).run();
}

/** Writes the phase to the row and the live view. */
export function setPhase(st: JobState, phase: JobPhase): void {
  updateJob(st, { phase });
  st.progress.phase(phase);
}

/** `nas: checksum mismatch; usb: …` for the failed results, or null. */
export function failureText(results: ExportResultRow[]): string | null {
  const parts = results.filter((r) => r.status === 'failed').map((r) => `${r.exporter_id}: ${r.error ?? 'failed'}`);
  return parts.length > 0 ? parts.join('; ') : null;
}

/**
 * Writes a file's final status (its error: the instances' failures, else `fallback`). A file every
 * instance did or skipped enters the dedupe index at once (R23); one they all skipped is
 * `skipped` / `at_destination` (R25).
 */
export function settleFile(st: JobState, p: PendingFile, status: FinalFileStatus, fallback?: string): void {
  p.final = status;
  st.deps.db
    .update(jobFiles)
    .set({
      status,
      reason: status === 'skipped' ? 'at_destination' : null,
      checksum: p.media?.checksum ?? null,
      error: failureText(p.results) ?? fallback ?? null,
    })
    .where(eq(jobFiles.id, p.rowId))
    .run();
  if (status !== 'imported' && status !== 'skipped') return;
  st.deps.db
    .insert(importedFiles)
    .values({
      volume_id: st.job.volumeId,
      relpath: p.scanned.relpath,
      size: p.scanned.size,
      mtime: p.scanned.mtime,
      job_id: st.job.id,
      imported_at: st.now().toISOString(),
    })
    .onConflictDoNothing()
    .run();
  if (status === 'imported') st.progress.fileImported();
}

/** Whether `instanceId` runs for the file: every instance does, except in a retry. */
export function runsFor(p: PendingFile, instanceId: string): boolean {
  return p.retry === undefined || p.retry.instances.includes(instanceId);
}

/** The job's instances that run for the file, and so settle it. */
export function instanceIdsFor(card: MountedCard | undefined, p: PendingFile): string[] {
  return (card?.instances ?? []).map((i) => i.id).filter((id) => runsFor(p, id));
}

/** The files the exporters get for the row: its original and the files derived from it, or none before its dates were read. */
export function outputsOf(p: PendingFile): MediaFile[] {
  return p.outputs ?? (p.media === undefined ? [] : [p.media]);
}

/** The results each instance owes the row: one per file it gets for it (R127). */
export const resultsOwed = (p: PendingFile): number => Math.max(1, outputsOf(p).length);

/** Settles the file once every instance that runs for it has reported each of its files. */
export function settleIfComplete(st: JobState, card: MountedCard, p: PendingFile): void {
  if (p.final !== undefined) return;
  const ids = instanceIdsFor(card, p);
  const owed = resultsOwed(p);
  if (!ids.every((id) => p.results.filter((r) => r.exporter_id === id).length >= owed)) return;
  settleFile(st, p, fileStatusFrom(p.results, ids, false, owed));
}

/** The card could not be read for this file: `failed` / `read_error`, never partial (R22). */
export function markReadError(st: JobState, p: PendingFile, error: string): void {
  p.final = 'failed';
  st.deps.db
    .update(jobFiles)
    .set({ status: 'failed', reason: 'read_error', error })
    .where(eq(jobFiles.id, p.rowId))
    .run();
  st.log('warn', `Cannot read ${p.scanned.relpath}: ${error}`);
}

/** `{card}` for layouts: nickname, label, then id. */
export function cardName(volume: VolumeRow): string {
  return volume.nickname ?? volume.label ?? volume.id;
}

/** `NotifyEvent.job` never carries the settings snapshot. */
function withoutSnapshot(row: JobRow): Omit<JobRow, 'settings_snapshot'> {
  const job: Partial<JobRow> = { ...row };
  delete job.settings_snapshot;
  return job as Omit<JobRow, 'settings_snapshot'>;
}

/** Hands an event about this job (its current row and volume) to `notify`; a throwing hook is logged. */
export function notifyJob(st: JobState, name: NotifyEventName, message?: string): void {
  const { notify, db } = st.deps;
  if (notify === undefined) return;
  const row = db.select().from(jobs).where(eq(jobs.id, st.job.id)).get();
  const volume = db.select().from(volumes).where(eq(volumes.id, st.job.volumeId)).get();
  try {
    notify({
      name,
      at: st.now().toISOString(),
      job: row === undefined ? undefined : withoutSnapshot(row),
      volume,
      message,
    });
  } catch (e) {
    st.log('warn', `Notification failed: ${messageOf(e)}`);
  }
}
