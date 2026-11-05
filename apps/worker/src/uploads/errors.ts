import { JOB_PHASES } from '@aim/core/events';
import type { JobView } from '@aim/core/events';
import { ConflictError } from '../errors.ts';
import { NOT_RECEIVING } from './upload.ts';

const RECEIVING_AT = JOB_PHASES.indexOf('receiving');

/**
 * A chunk for an upload whose job has not reached `receiving` yet (queued, or running through
 * mounting and scanning, R263): 409 'Upload is not receiving' with `queued: true`, so the browser
 * keeps polling instead of resending.
 */
export class UploadQueuedError extends ConflictError {
  readonly queued = true;

  constructor() {
    super(NOT_RECEIVING);
    this.name = 'UploadQueuedError';
  }
}

/** The job is queued, or running in a phase before `receiving` (mounting, scanning): its upload takes no chunk yet (R263). */
export function beforeReceiving(view: Pick<JobView, 'status' | 'phase'> | undefined): boolean {
  if (view?.status === 'queued') return true;
  return view?.status === 'running' && JOB_PHASES.indexOf(view.phase) < RECEIVING_AT;
}
