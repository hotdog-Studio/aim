'use client';

import { useEffect, useRef, useState } from 'react';
import type { AimEvent, StateSnapshot } from '@aim/core/events';
import { applyEvent, emptyState } from './applyEvent.ts';

export interface LogLine {
  job_id: number;
  ts: string;
  level: string;
  line: string;
}

export interface LiveState extends StateSnapshot {
  connected: boolean;
  lastLog: LogLine[];
}

const LOG_RING = 200;
const BACKOFF_START_MS = 1000;
const BACKOFF_MAX_MS = 10_000;

type Update = (s: LiveState) => LiveState;

// State updaters, kept at module level so the effect's handlers stay shallow.
const withConnected = (connected: boolean): Update => (s) => ({ ...s, connected });
const withSnapshot = (snap: StateSnapshot): Update => (s) => ({ ...snap, connected: s.connected, lastLog: s.lastLog });
const withLog = (entry: LogLine): Update => (s) => ({ ...s, lastLog: [...s.lastLog, entry].slice(-LOG_RING) });
const withEvent = (e: AimEvent): Update => (s) => ({ ...applyEvent(s, e), connected: s.connected, lastLog: s.lastLog });

/** `GET /api/state`; undefined when it fails or answers non-2xx. */
async function fetchSnapshot(): Promise<StateSnapshot | undefined> {
  try {
    const r = await fetch('/api/state', { credentials: 'same-origin' });
    return r.ok ? ((await r.json()) as StateSnapshot) : undefined;
  } catch {
    return undefined;
  }
}

/** The state change one SSE frame makes: a log line goes to the ring, any other event to the snapshot. */
function updateFor(e: AimEvent): Update {
  if (e.type !== 'log') return withEvent(e);
  return withLog({ job_id: e.job_id, ts: e.ts, level: e.level, line: e.line });
}

export function useEvents(initial: StateSnapshot = emptyState): LiveState {
  const [live, setLive] = useState<LiveState>({ ...initial, connected: false, lastLog: [] });
  const backoff = useRef(BACKOFF_START_MS);

  useEffect(() => {
    let cancelled = false;
    let es: EventSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const onOpen = () => {
      backoff.current = BACKOFF_START_MS;
      setLive(withConnected(true));
      fetchSnapshot()
        .then((snap) => {
          if (!cancelled && snap) setLive(withSnapshot(snap));
        })
        .catch(() => undefined);
    };
    const onMessage = (m: MessageEvent<string>) => setLive(updateFor(JSON.parse(m.data) as AimEvent));
    const onError = () => {
      es?.close();
      setLive(withConnected(false));
      const delay = backoff.current;
      backoff.current = Math.min(delay * 2, BACKOFF_MAX_MS);
      timer = setTimeout(connect, delay);
    };
    function connect() {
      es = new EventSource('/api/events');
      es.onopen = onOpen;
      es.onmessage = onMessage;
      es.onerror = onError;
    }

    connect();
    return () => {
      cancelled = true;
      es?.close();
      clearTimeout(timer);
    };
  }, []);

  return live;
}
