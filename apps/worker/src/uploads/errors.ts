import { JOB_PHASES } from '@aim/core/events';
import type { JobView } from '@aim/core/events';
import { ConflictError } from '../errors.ts';

const RECEIVING_AT = JOB_PHASES.indexOf('receiving');

/** What a chunk for an upload that is not taking chunks (still queued, or past its receive) answers: 409. */
export const NOT_RECEIVING = 'Upload is not receiving';

/** A chunk for an upload that takes none now: before its receive started, or after it ended. A type, so no caller matches the text (SW-B-14). */
export class NotReceivingError extends ConflictError {
  constructor() {
    super(NOT_RECEIVING);
    this.name = 'NotReceivingError';
  }
}

/**
 * A chunk for an upload whose job has not reached `receiving` yet (queued, or running through
 * mounting and scanning, R263): 409 'Upload is not receiving' with `queued: true`, so the browser
 * keeps polling instead of resending.
 */
export class UploadQueuedError extends NotReceivingError {
  readonly queued = true;

  constructor() {
    super();
    this.name = 'UploadQueuedError';
  }
}

/** The job is queued, or running in a phase before `receiving` (mounting, scanning): its upload takes no chunk yet (R263). */
export function beforeReceiving(view: Pick<JobView, 'status' | 'phase'> | undefined): boolean {
  if (view?.status === 'queued') return true;
  return view?.status === 'running' && JOB_PHASES.indexOf(view.phase) < RECEIVING_AT;
}
