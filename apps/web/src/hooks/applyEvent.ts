import type { AimEvent, JobView, StateSnapshot } from '@aim/core/events';

export const emptyState: StateSnapshot = Object.freeze({
  devices: [],
  jobs: [],
  queue: [],
  paused: false,
  health: { worker_version: '', schema: 0, immich: {}, roots: {}, notifiers: {} },
});

const FINISHED: ReadonlySet<JobView['status']> = new Set(['success', 'partial', 'failed', 'cancelled']);

function upsert<T extends { id: string | number }>(list: T[], item: T): T[] {
  return list.some((x) => x.id === item.id) ? list.map((x) => (x.id === item.id ? item : x)) : [...list, item];
}

/** Pure reducer for worker events; `log` is the hook's concern, not part of the snapshot. */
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
    case 'log':
      return state;
  }
}
