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

export function useEvents(initial: StateSnapshot = emptyState): LiveState {
  const [live, setLive] = useState<LiveState>({ ...initial, connected: false, lastLog: [] });
  const backoff = useRef(BACKOFF_START_MS);

  useEffect(() => {
    let cancelled = false;
    let es: EventSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const connect = () => {
      es = new EventSource('/api/events');
      es.onopen = () => {
        backoff.current = BACKOFF_START_MS;
        setLive((s) => ({ ...s, connected: true }));
        fetch('/api/state', { credentials: 'same-origin' })
          .then((r) => (r.ok ? (r.json() as Promise<StateSnapshot>) : undefined))
          .then((snap) => {
            if (!cancelled && snap) setLive((s) => ({ ...snap, connected: s.connected, lastLog: s.lastLog }));
          })
          .catch(() => undefined);
      };
      es.onmessage = (m: MessageEvent<string>) => {
        const e = JSON.parse(m.data) as AimEvent;
        if (e.type === 'log') {
          const entry: LogLine = { job_id: e.job_id, ts: e.ts, level: e.level, line: e.line };
          setLive((s) => ({ ...s, lastLog: [...s.lastLog, entry].slice(-LOG_RING) }));
        } else {
          setLive((s) => ({ ...applyEvent(s, e), connected: s.connected, lastLog: s.lastLog }));
        }
      };
      es.onerror = () => {
        es?.close();
        setLive((s) => ({ ...s, connected: false }));
        const delay = backoff.current;
        backoff.current = Math.min(delay * 2, BACKOFF_MAX_MS);
        timer = setTimeout(connect, delay);
      };
    };

    connect();
    return () => {
      cancelled = true;
      es?.close();
      clearTimeout(timer);
    };
  }, []);

  return live;
}
