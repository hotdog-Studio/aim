import { HttpError } from '@aim/core/events';
import type { StateSnapshot } from '@aim/core/events';
import { emptyState } from '../hooks/applyEvent.ts';
import { WorkerDownError, workerJson } from './worker-client.ts';

/**
 * The worker's state for the dashboard's first render. When the worker is down, answers
 * non-2xx or rejects the web's token, the page still renders: the empty state with the service
 * shown down, and the live stream catches up once the worker is back (R79). Any other failure
 * is a bug and propagates.
 */
export async function dashboardState(): Promise<{ state: StateSnapshot; serviceOk: boolean }> {
  try {
    return { state: await workerJson<StateSnapshot>('/state'), serviceOk: true };
  } catch (e) {
    if (e instanceof WorkerDownError || e instanceof HttpError) return { state: emptyState, serviceOk: false };
    throw e;
  }
}
