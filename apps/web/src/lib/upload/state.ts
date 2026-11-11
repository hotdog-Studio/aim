import type { UploadCheck } from '@aim/core/upload';

// The upload engine's state, as the panel, the status line and a transfer see it. Its own module so
// that the engine and its Transfer share it without importing each other; engine.ts re-exports it.

export type EnginePhase = 'idle' | 'hashing' | 'checked' | 'starting' | 'queued' | 'receiving' | 'paused' | 'finishing' | 'done' | 'failed';

/** The card the upload goes to: `id` is a browser id (the volume `upload-<id>`), `name` its label for a new card. */
export interface UploadCard {
  id: string;
  name: string;
  isNew: boolean;
}

export interface EngineState {
  phase: EnginePhase;
  picked: number;
  hashed: number;
  bytesPicked: number;
  check?: UploadCheck;
  jobId?: number;
  /** Files of `check.send` that have arrived whole (an empty one counts at once). */
  filesDone: number;
  bytesSent: number;
  bytesToSend: number;
  rateBps: number;
  message?: string;
  /**
   * Waiting to ask for the offsets again after a lost answer or a 5xx (phase paused): the wake lock
   * is held and the message line is a status, not an alert, whatever `message` says meanwhile (R294).
   */
  reconnecting: boolean;
  /** The server refused the check of the picked files (idle, `message` says why): a retry may pass (R296). */
  checkRefused: boolean;
  card: UploadCard;
  exporters?: string[];
}

/**
 * A reloaded page found its upload waiting (R250): a job exists, nothing is picked, and it needs the same
 * photos picked again. The one definition: the engine, the panel and the Dashboard all ask it (SW-B-20).
 */
export const awaitsRepick = (state: EngineState): boolean => state.phase === 'paused' && state.jobId !== undefined && state.picked === 0;
