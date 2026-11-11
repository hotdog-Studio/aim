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

/** The two things the Settings page reads from the worker's health. */
export interface SettingsHealth {
  /** The worker's last delivery per notifier (R117); undefined when the worker cannot say. */
  deliveries: HealthView['notifiers'] | undefined;
  /** What the worker repaired when it read the stored settings (SW-A-01); empty when nothing was or the worker cannot say. */
  repairs: string[];
}

/**
 * The Settings page's view of `/state` `health`, from one request: the last delivery per notifier (`health.notifiers`, R117) and
 * what the worker repaired in the stored settings (`health.settings_repairs`, SW-A-01). Whatever the worker cannot say (down, an error
 * answer as `dashboardState`, a body without it, an older worker) is undefined or empty, so the page still renders; an entry that
 * is not a delivery, or a repair that is not text, is left out. Any other failure propagates.
 */
export async function settingsHealth(): Promise<SettingsHealth> {
  const { state, serviceOk } = await dashboardState();
  const health: unknown = isRecord(state) ? state['health'] : undefined;
  if (!serviceOk || !isRecord(health)) return { deliveries: undefined, repairs: [] };
  const notifiers: unknown = health['notifiers'];
  const repairs: unknown = health['settings_repairs'];
  return {
    deliveries: isRecord(notifiers)
      ? Object.fromEntries(Object.entries(notifiers).filter((entry): entry is [string, Delivery] => isDelivery(entry[1])))
      : undefined,
    repairs: Array.isArray(repairs) ? repairs.filter((line): line is string => typeof line === 'string') : [],
  };
}

/** The last delivery per notifier alone: `settingsHealth().deliveries`. */
export async function notifierHealth(): Promise<HealthView['notifiers'] | undefined> {
  return (await settingsHealth()).deliveries;
}

/** The settings repairs alone: `settingsHealth().repairs`. */
export async function settingsRepairs(): Promise<string[]> {
  return (await settingsHealth()).repairs;
}
