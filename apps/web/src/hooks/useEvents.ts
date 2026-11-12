'use client';

import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { useRouter } from 'next/navigation.js';
import type { AimEvent, StateSnapshot } from '@aim/core/events';
import { applyEvent, departedJobs, emptyState, liveJobIds } from './applyEvent.ts';
import { EventHub } from './event-hub.ts';
import { useEventHub } from './EventsProvider.tsx';

export interface LogLine {
  job_id: number;
  ts: string;
  level: string;
  line: string;
}

export interface LiveState extends StateSnapshot {
  connected: boolean;
  /** The stream has opened or failed at least once, so `connected` says how it is; before that it is only the default `false`. */
  reached: boolean;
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
  return { ...next, connected: s.connected, reached: s.reached, lastLog: s.lastLog, jobsEnded: s.jobsEnded + ended };
}

// State updaters, kept at module level so the effect's handlers stay shallow.
const withConnected = (connected: boolean): Update => (s) => ({ ...s, connected, reached: true });
const withSnapshot = (snap: StateSnapshot, jobId: number | undefined): Update => (s) => advance(s, snap, jobId);
const withLog = (entry: LogLine): Update => (s) => ({ ...s, lastLog: [...s.lastLog, entry].slice(-LOG_RING) });
const withEvent = (e: AimEvent, jobId: number | undefined): Update => (s) => advance(s, applyEvent(s, e), jobId);

/** The state change one SSE frame makes: a log line goes to the ring, any other event to the snapshot. */
function updateFor(e: AimEvent, jobId: number | undefined): Update {
  if (e.type !== 'log') return withEvent(e, jobId);
  return withLog({ job_id: e.job_id, ts: e.ts, level: e.level, line: e.line });
}

/**
 * The worker's live state, from the tab's one stream (R322, R337). Inside an `EventsProvider` the
 * hook reads that stream and opens none; outside one (a bare component spec) it owns a private
 * stream, as it always did. Either way a mount starts from `initial`, then from the stream's live
 * state if the stream already has the worker's (a page change under the provider), and follows its
 * frames. Each open fetches `/api/state` once, however many hooks read the stream; that snapshot
 * is applied only if no `state` frame has arrived since the open. A dropped stream is retried with
 * a backoff of 1 s doubling to 10 s, unless `/api/state` then answers 401: the session is gone, so
 * `onUnauthorized` runs. A job that leaves the live set (a `job` or `state` frame drops it: it
 * ended) leaves the page's server-rendered parts stale, the recent jobs or the job's own page:
 * `router.refresh()` runs once for each such job, or with `jobId` once for that job alone.
 */
export function useEvents(initial: StateSnapshot = emptyState, options: EventsOptions = {}): LiveState {
  const [jobId] = useState(options.jobId);
  const [live, setLive] = useState<LiveState>(() => ({ ...withJobLive(initial, jobId), connected: false, reached: false, lastLog: [], jobsEnded: 0 }));
  const shared = useEventHub();
  // Under a provider the tab's hub is read and none is made; a bare hook (a component spec) makes its own, once.
  const [hub] = useState(() => shared ?? new EventHub());
  const sessionGone = useEffectEvent(() => {
    options.onUnauthorized?.();
    return options.onUnauthorized !== undefined;
  });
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
    // Where the stream already is: connected, and the worker's state if it has it.
    const { connected, reached, snapshot } = hub.peek();
    if (reached) setLive(withConnected(connected));
    if (snapshot) setLive(withSnapshot(snapshot, jobId));
    return hub.subscribe(
      (signal) => {
        switch (signal.type) {
          case 'open':
            return setLive(withConnected(true));
          case 'closed':
            return setLive(withConnected(false));
          case 'frame':
            return setLive(updateFor(signal.event, jobId));
          case 'snapshot':
            if (signal.applied && signal.snapshot) setLive(withSnapshot(signal.snapshot, jobId));
            return snapshotDone(signal.applied);
        }
      },
      { onUnauthorized: () => sessionGone() },
    );
  }, [hub, jobId]); // set once: the subscription lasts as long as the hook

  useEffect(() => (shared ? undefined : hub.start()), [shared, hub]);

  return live;
}
