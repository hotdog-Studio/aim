import type { JobStatus } from '@aim/core/events';
import type { DeviceInfo, Source } from '@aim/core/plugins';

/**
 * What the device manager tells a source of the worker's own about its cards, beyond polling and
 * opening. Both members are optional: a source that does not care leaves them out, and a plugin's
 * source (which only has the `Source` members) never gets either call.
 */
export interface ManagerHooks {
  /**
   * Called before each poll for every card of the source that is connected: `idle` is true when the
   * card holds a session only because it is waiting for the user (no job, not in its gate), false
   * otherwise. A network camera in that state can be asked again (R528).
   */
  sessionIdle?(info: DeviceInfo, idle: boolean): void;
  /** Called when a card's job ended with `status`, after the manager has updated the card. */
  jobEnded?(info: DeviceInfo, status: JobStatus): void;
}

/** The source's hooks, as functions bound to it (a no-op for each it does not have). */
export function hooksOf(source: Source): Required<ManagerHooks> {
  const hooks = source as Source & ManagerHooks;
  return {
    sessionIdle: (info, idle) => hooks.sessionIdle?.(info, idle),
    jobEnded: (info, status) => hooks.jobEnded?.(info, status),
  };
}
