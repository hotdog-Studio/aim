import { HttpError } from '@aim/core/events';
import type { HealthView, StateSnapshot } from '@aim/core/events';
import { emptyState } from '../hooks/applyEvent.ts';
import { isRecord } from '../lib/json.ts';
import { WorkerDownError, workerJson } from './worker-client.ts';

/**
 * The worker's state for the dashboard's first render. When the worker is down, answers
 * non-2xx or rejects the web's token, the page still renders: the empty state with the service
 * shown down, and the live stream catches up once the worker is back (R79). Any other failure
 * is a bug and propagates.
 */
export async function dashboardState(): Promise<{ state: StateSnapshot; serviceOk: boolean }> {
  try {
    return { state: await workerJson<StateSnapshot>('/state'), serviceOk: true };
  } catch (e) {
    if (e instanceof WorkerDownError || e instanceof HttpError) return { state: emptyState, serviceOk: false };
    throw e;
  }
}

type Delivery = HealthView['notifiers'][string];

const isDelivery = (v: unknown): v is Delivery =>
  isRecord(v) && typeof v['ok'] === 'boolean' && typeof v['at'] === 'string' && (v['error'] === undefined || typeof v['error'] === 'string');

/**
 * What the worker repaired when it read the stored settings (`/state` `health.settings_repairs`, SW-A-01), for the Settings page;
 * empty when the worker cannot say or answers a body without them. Entries that are not text are left out. Any other failure
 * propagates.
 */
export async function settingsRepairs(): Promise<string[]> {
  const { state, serviceOk } = await dashboardState();
  const health: unknown = isRecord(state) ? state['health'] : undefined;
  const repairs: unknown = isRecord(health) ? health['settings_repairs'] : undefined;
  if (!serviceOk || !Array.isArray(repairs)) return [];
  return repairs.filter((line): line is string => typeof line === 'string');
}

/**
 * The worker's last delivery per notifier (`/state` `health.notifiers`, R117), for the Settings
 * page; undefined when the worker cannot say (down, an error answer, as `dashboardState`) or
 * answers a body without them, so the page renders with no notifier flagged. An entry that is
 * not a delivery is left out. Any other failure propagates.
 */
export async function notifierHealth(): Promise<HealthView['notifiers'] | undefined> {
  const { state, serviceOk } = await dashboardState();
  const health: unknown = isRecord(state) ? state['health'] : undefined;
  const notifiers: unknown = isRecord(health) ? health['notifiers'] : undefined;
  if (!serviceOk || !isRecord(notifiers)) return undefined;
  return Object.fromEntries(Object.entries(notifiers).filter((entry): entry is [string, Delivery] => isDelivery(entry[1])));
}
