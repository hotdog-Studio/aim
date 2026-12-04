import type { AimEvent, JobView, StateSnapshot } from '@aim/core/events';

export const emptyState: StateSnapshot = Object.freeze({
  devices: [],
  jobs: [],
  queue: [],
  paused: false,
  health: { worker_version: '', schema: 0, immich: {}, roots: {}, notifiers: {}, settings_repairs: [], tools: [], tools_checked: false },
  unread_notifications: 0,
});

const FINISHED: ReadonlySet<JobView['status']> = new Set(['success', 'partial', 'failed', 'cancelled']);
const EVENT_TYPES: ReadonlySet<string> = new Set<AimEvent['type']>([
  'device',
  'device_removed',
  'job',
  'log',
  'state',
  'notification',
  'notifications_read',
  'ping',
]);

/**
 * One SSE frame's data as an event. A frame that is not JSON, or not an event this UI knows
 * (a newer worker's, say), is undefined: the stream skips it rather than failing.
 */
export function parseFrame(data: string): AimEvent | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return undefined;
  }
  const type = (parsed as { type?: unknown } | null)?.type;
  return typeof type === 'string' && EVENT_TYPES.has(type) ? (parsed as AimEvent) : undefined;
}

/** The ids of the jobs the worker has in hand: running, or waiting in the queue. */
export function liveJobIds(state: Pick<StateSnapshot, 'jobs' | 'queue'>): ReadonlySet<number> {
  return new Set([...state.jobs.map((j) => j.id), ...state.queue]);
}

/** The ids in `before` that `after` no longer has: the jobs that left the live set between the two. */
export function departedJobs(before: ReadonlySet<number>, after: ReadonlySet<number>): number[] {
  return [...before].filter((id) => !after.has(id));
}

function upsert<T extends { id: string | number }>(list: T[], item: T): T[] {
  return list.some((x) => x.id === item.id) ? list.map((x) => (x.id === item.id ? item : x)) : [...list, item];
}

/**
 * Pure reducer for worker events; `log` is the hook's concern, not part of the snapshot, and a `ping` changes nothing.
 * `health` and `paused` (and `queue`, but for dropping a finished job's id) change only
 * through a `state` frame: the worker sends no event of their own. A notification frame
 * changes only the unread count here; its entry is the toasts' and the page's concern.
 */
export function applyEvent(state: StateSnapshot, e: AimEvent): StateSnapshot {
  switch (e.type) {
    case 'device':
      return { ...state, devices: upsert(state.devices, e.device) };
    case 'device_removed':
      return { ...state, devices: state.devices.filter((d) => d.id !== e.id) };
    case 'job':
      if (FINISHED.has(e.job.status)) {
        return {
          ...state,
          jobs: state.jobs.filter((j) => j.id !== e.job.id),
          queue: state.queue.filter((id) => id !== e.job.id),
        };
      }
      return { ...state, jobs: upsert(state.jobs, e.job) };
    case 'state':
      return e.state;
    case 'notification':
    case 'notifications_read':
      return { ...state, unread_notifications: e.unread };
    case 'log':
    case 'ping':
      return state;
  }
}
