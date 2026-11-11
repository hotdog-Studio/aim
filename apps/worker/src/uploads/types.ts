import type { JobView } from '@aim/core/events';
import type { UploadManifest } from '@aim/core/upload';
import type { LogLevel } from '../bus.ts';

/** From `Content-Range: bytes start-end/total` (end inclusive). */
export interface ChunkRange {
  start: number;
  end: number;
  total: number;
}

export interface RegistryDeps {
  /** The job's work dir, where its files are received: `<workDir>/<n>.part`, then `<workDir>/<n>/<relpath>`. */
  workDirOf(jobId: number): string;
  /** `upload_resume_window_s` in ms, read at each check. */
  resumeWindowMs(): number;
  now?(): number;
  updateView(jobId: number, patch: Partial<JobView>): void;
  /**
   * The job's live view, for the status and phase `offsets` reports. Undefined once the job is gone
   * (it ended, or was cancelled while queued, before the registry dropped the upload): `offsets` then
   * answers 404 (R293).
   */
  jobView(jobId: number): Pick<JobView, 'status' | 'phase'> | undefined;
  log(line: string): void;
  /** A line in the job's own log (the job page shows it), for what the owner would ask about: files given up on. */
  jobLog(jobId: number, level: LogLevel, line: string): void;
}

/** An upload: its card's volume, the manifest, the files to send and its job (0 until `bind`). */
export interface UploadEntry {
  readonly volumeId: string;
  readonly manifest: UploadManifest;
  readonly send: readonly number[];
  readonly jobId: number;
}

/** A wanted file as it landed in the work dir, or why it never will. */
export type Received = { n: number; relpath: string; path: string } | { n: number; relpath: string; error: string };

/** What a chunk's `PUT` answers. */
export interface ChunkAnswer {
  offset: number;
  done: boolean;
  mismatch?: boolean;
}

/** Hears each accepted chunk: its bytes and the file's relpath. */
export type ChunkListener = (bytes: number, relpath: string) => void;
