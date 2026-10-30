'use client';

import { emptyState } from '../../hooks/applyEvent.ts';
import { useEvents } from '../../hooks/useEvents.ts';

/**
 * Keeps the server-rendered jobs list current while it shows live jobs (`jobIds`: the listed
 * jobs that are queued or running). The event stream refreshes the page once for each job that
 * leaves the live set (useEvents' `jobsEnded`), a listed one that ended before the stream opened
 * among them, since the hook starts with them live. Renders nothing; the page mounts it only
 * while it lists a live job, so a list of finished jobs opens no stream.
 */
export function LiveJobsRefresh({ jobIds }: Readonly<{ jobIds: number[] }>): null {
  useEvents({ ...emptyState, queue: jobIds });
  return null;
}
