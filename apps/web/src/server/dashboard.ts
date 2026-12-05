import { HttpError } from '@aim/core/events';
import type { HealthView, StateSnapshot, ToolView } from '@aim/core/events';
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

const NEED_KINDS: ReadonlySet<unknown> = new Set(['transform', 'exporter', 'source', 'core']);

const isNeed = (v: unknown): boolean =>
  isRecord(v) && NEED_KINDS.has(v['kind']) && typeof v['typeId'] === 'string' && typeof v['enabled'] === 'boolean' && (v['conditional'] === undefined || v['conditional'] === true);

const isTool = (v: unknown): v is ToolView =>
  isRecord(v) &&
  typeof v['name'] === 'string' &&
  typeof v['found'] === 'boolean' &&
  (v['path'] === undefined || typeof v['path'] === 'string') &&
  (v['problem'] === undefined || v['problem'] === 'cmd-shim') &&
  (v['unavailable'] === undefined || v['unavailable'] === true) &&
  (v['bundled'] === undefined || v['bundled'] === true) &&
  (v['fetchable'] === undefined || v['fetchable'] === true) &&
  (v['shipped'] === undefined || v['shipped'] === true) &&
  (v['left_out'] === undefined || v['left_out'] === true) &&
  (v['left_out_item'] === undefined || typeof v['left_out_item'] === 'string') &&
  (v['install'] === undefined || typeof v['install'] === 'string') &&
  (v['runs'] === undefined || typeof v['runs'] === 'string') &&
  Array.isArray(v['neededBy']) &&
  v['neededBy'].every((need) => isNeed(need));

/** The things the Settings page reads from the worker's health. */
export interface SettingsHealth {
  /** The worker's last delivery per notifier (R117); undefined when the worker cannot say. */
  deliveries: HealthView['notifiers'] | undefined;
  /** What the worker repaired when it read the stored settings (SW-A-01); empty when nothing was or the worker cannot say. */
  repairs: string[];
  /** The worker's tools report (Task 190); empty when it cannot say or is older than the report. */
  tools: ToolView[];
  /** Whether the worker has made its first tools report (`health.tools_checked`): false means `tools` is empty because it has not looked yet. True when the worker cannot say. */
  toolsChecked: boolean;
  /** Why the tools report failed (`health.tools_error`), while no report has been made; undefined otherwise. */
  toolsError?: string;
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
  if (!serviceOk || !isRecord(health)) return { deliveries: undefined, repairs: [], tools: [], toolsChecked: true };
  const notifiers: unknown = health['notifiers'];
  const repairs: unknown = health['settings_repairs'];
  const tools: unknown = health['tools'];
  return {
    deliveries: isRecord(notifiers)
      ? Object.fromEntries(Object.entries(notifiers).filter((entry): entry is [string, Delivery] => isDelivery(entry[1])))
      : undefined,
    repairs: Array.isArray(repairs) ? repairs.filter((line): line is string => typeof line === 'string') : [],
    tools: Array.isArray(tools) ? tools.filter(isTool) : [],
    toolsChecked: health['tools_checked'] !== false,
    ...(health['tools_checked'] === false && typeof health['tools_error'] === 'string' ? { toolsError: health['tools_error'] } : {}),
  };
}
