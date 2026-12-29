'use client';

import { useEffect, useState } from 'react';
import { useEventHub } from './EventsProvider.tsx';

/**
 * Whether the import service is reachable, as the tab's one event stream says: true until the stream has opened or failed once, then
 * whether it is open (the reading the dashboard shows as "Service"). Outside an `EventsProvider` there is no stream, so it stays as
 * `initial` says; it needs no router and opens no stream of its own.
 */
export function useServiceUp(initial = true): boolean {
  const hub = useEventHub();
  const [up, setUp] = useState(initial);
  useEffect(() => {
    if (hub === undefined) return undefined;
    const { connected, reached } = hub.peek();
    if (reached) setUp(connected);
    return hub.subscribe((signal) => {
      if (signal.type === 'open') setUp(true);
      else if (signal.type === 'closed') setUp(false);
    });
  }, [hub]);
  return up;
}
