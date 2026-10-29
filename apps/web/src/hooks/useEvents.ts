'use client';

import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { useRouter } from 'next/navigation.js';
import type { AimEvent, StateSnapshot } from '@aim/core/events';
import { sessionExpired } from '../lib/api.ts';
import { applyEvent, departedJobs, emptyState, liveJobIds, parseFrame } from './applyEvent.ts';

export interface LogLine {
  job_id: number;
  ts: string;
  level: string;
  line: string;
}

export interface LiveState extends StateSnapshot {
  connected: boolean;
  lastLog: LogLine[];
  /** How many jobs have left the live set (ended) since the hook started, each counted once; with `jobId`, that job only. */
  jobsEnded: number;
}

export interface EventsOptions {
  /** Runs instead of a reconnect when the stream failed because the session is gone. Default: go to /login. */
  onUnauthorized?: () => void;
  /** Runs once an open's `/api/state` answer has been dealt with: `applied` is false when it was not used. */
  onSnapshot?: (applied: boolean) => void;
  /**
   * The job a live job page shows (R132). Only its end counts in `jobsEnded`, so another job
   * ending does not refresh that page. The page believes it live, so the hook starts with it
   * live (in `queue`, when `initial` holds it nowhere): a first snapshot or frame without it
   * (it ended before the stream opened) is its end. Read once, like `initial`. Without it, every
   * job that leaves the live set counts (the dashboard's recent jobs).
   */
  jobId?: number;
}

const LOG_RING = 200;
const BACKOFF_START_MS = 1000;
const BACKOFF_MAX_MS = 10_000;

type Update = (s: LiveState) => LiveState;

/** `initial`, holding `jobId` (when given) among its live jobs: in its queue, if it holds it nowhere yet. */
function withJobLive(initial: StateSnapshot, jobId: number | undefined): StateSnapshot {
  if (jobId === undefined || liveJobIds(initial).has(jobId)) return initial;
  return { ...initial, queue: [...initial.queue, jobId] };
}

/**
 * `next` as the live state after `s`, counting the jobs that left the live set between the two:
 * every one, or only `jobId` when given. Counted here, on every transition, so two frames that
 * React renders together (a job that appears and ends at once) still count their job.
 */
function advance(s: LiveState, next: StateSnapshot, jobId: number | undefined): LiveState {
  const departed = departedJobs(liveJobIds(s), liveJobIds(next));
  const ended = jobId === undefined ? departed.length : departed.filter((id) => id === jobId).length;
  return { ...next, connected: s.connected, lastLog: s.lastLog, jobsEnded: s.jobsEnded + ended };
}

// State updaters, kept at module level so the effect's handlers stay shallow.
const withConnected = (connected: boolean): Update => (s) => ({ ...s, connected });
const withSnapshot = (snap: StateSnapshot, jobId: number | undefined): Update => (s) => advance(s, snap, jobId);
const withLog = (entry: LogLine): Update => (s) => ({ ...s, lastLog: [...s.lastLog, entry].slice(-LOG_RING) });
const withEvent = (e: AimEvent, jobId: number | undefined): Update => (s) => advance(s, applyEvent(s, e), jobId);

const toLogin = (): void => window.location.assign('/login');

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
function updateFor(e: AimEvent, jobId: number | undefined): Update {
  if (e.type !== 'log') return withEvent(e, jobId);
  return withLog({ job_id: e.job_id, ts: e.ts, level: e.level, line: e.line });
}

/**
 * The worker's live state over `/api/events`. Each open also fetches `/api/state`; that
 * snapshot is applied only if no `state` frame has arrived since the open (the worker's stream
 * starts with one, which is fresher). A dropped stream is retried with a backoff of 1 s doubling
 * to 10 s, unless `/api/state` then answers 401: the session is gone, so `onUnauthorized` runs.
 * A job that leaves the live set (a `job` or `state` frame drops it: it ended) leaves the page's
 * server-rendered parts stale, the recent jobs or the job's own page: `router.refresh()` runs once
 * for each such job, or with `jobId` once for that job alone.
 */
export function useEvents(initial: StateSnapshot = emptyState, options: EventsOptions = {}): LiveState {
  const [jobId] = useState(options.jobId);
  const [live, setLive] = useState<LiveState>(() => ({ ...withJobLive(initial, jobId), connected: false, lastLog: [], jobsEnded: 0 }));
  const backoff = useRef(BACKOFF_START_MS);
  const sessionGone = useEffectEvent(() => (options.onUnauthorized ?? toLogin)());
  const snapshotDone = useEffectEvent((applied: boolean) => options.onSnapshot?.(applied));
  const router = useRouter();
  const refreshed = useRef(0);

  useEffect(() => {
    while (refreshed.current < live.jobsEnded) {
      refreshed.current += 1;
      router.refresh();
    }
  }, [live.jobsEnded, router]);

  useEffect(() => {
    let cancelled = false;
    let es: EventSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The current open, and whether a state frame has arrived since it.
    let current: { stateFrame: boolean } | undefined;

    const onOpen = () => {
      const open = { stateFrame: false };
      current = open;
      backoff.current = BACKOFF_START_MS;
      setLive(withConnected(true));
      fetchSnapshot()
        .then((snap) => {
          if (cancelled) return;
          const applied = snap !== undefined && current === open && !open.stateFrame;
          if (applied) setLive(withSnapshot(snap, jobId));
          snapshotDone(applied);
        })
        .catch(() => undefined);
    };
    const onMessage = (m: MessageEvent<string>) => {
      const e = parseFrame(m.data);
      if (!e) return;
      if (e.type === 'state' && current) current.stateFrame = true;
      setLive(updateFor(e, jobId));
    };
    const reconnectLater = () => {
      const delay = backoff.current;
      backoff.current = Math.min(delay * 2, BACKOFF_MAX_MS);
      timer = setTimeout(connect, delay);
    };
    const onError = () => {
      es?.close();
      setLive(withConnected(false));
      // An EventSource cannot see the status code, so ask whether the session is what failed.
      sessionExpired()
        .then((expired) => {
          if (cancelled) return;
          if (expired) sessionGone();
          else reconnectLater();
        })
        .catch(() => undefined);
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
  }, [jobId]); // set once: the stream opens once

  return live;
}
