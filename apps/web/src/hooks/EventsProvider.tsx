'use client';

import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useState,
  useSyncExternalStore,
} from 'react';
import type { ReactElement, ReactNode } from 'react';
import type { AimEvent } from '@aim/core/events';
import { EventHub } from './event-hub.ts';

const EventsContext = createContext<EventHub | undefined>(undefined);

/** The tab's shared hub, or undefined outside an `EventsProvider` (R336: nothing here throws). */
export function useEventHub(): EventHub | undefined {
  return useContext(EventsContext);
}

/**
 * The tab's one event stream (R322): it wraps the top bar and every page of the app layout, opens
 * the single `EventSource('/api/events')`, and keeps the unread count. `useEvents` inside it reads
 * this stream instead of opening its own (R337). `initialUnread` is the server's count at render:
 * the hub's first value, so the first client render prints what the server printed (no hydration
 * mismatch); the stream is opened in an effect, never during render.
 */
export function EventsProvider({
  initialUnread = 0,
  children,
}: Readonly<{ initialUnread?: number; children: ReactNode }>): ReactElement {
  const [hub] = useState(() => new EventHub(initialUnread));
  useEffect(() => hub.start(), [hub]);
  return <EventsContext.Provider value={hub}>{children}</EventsContext.Provider>;
}

const never = () => () => undefined;

/** Unread notifications: the server's count at first, then every frame's. 0 outside a provider. */
export function useUnreadCount(): number {
  const hub = useEventHub();
  return useSyncExternalStore(
    hub ? hub.subscribe : never,
    () => hub?.unread ?? 0,
    () => hub?.unread ?? 0,
  );
}

/**
 * `listener` for every frame the tab's stream carries from now on, in order. Not called for the
 * frames before the component mounted, and never outside a provider. The listener may change
 * between renders without resubscribing.
 */
export function useEventFrames(listener: (event: AimEvent) => void): void {
  const hub = useEventHub();
  const heard = useEffectEvent(listener);
  useEffect(
    () =>
      hub?.subscribe((signal) => {
        if (signal.type === 'frame') heard(signal.event);
      }),
    [hub],
  );
}

/**
 * `listener` each time the tab's stream comes back after a drop (not on its first open): frames
 * sent while it was down are lost, so a component that keeps a list from them fetches it again
 * (Task 127b). Never called outside a provider. The listener may change between renders without
 * resubscribing.
 */
export function useStreamReconnect(listener: () => void): void {
  const hub = useEventHub();
  const heard = useEffectEvent(listener);
  useEffect(
    () =>
      hub?.subscribe((signal) => {
        if (signal.type === 'open' && signal.reconnect) heard();
      }),
    [hub],
  );
}
