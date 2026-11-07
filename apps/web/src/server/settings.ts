import { settings as settingsTable } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { HttpError } from '@aim/core/events';
import type { PluginDescription, PluginKind, PluginLoadError } from '@aim/core/plugins';
import { UNKNOWN_CONFIG_SCHEMA, maskConfig, mergeMaskedConfig } from '@aim/core/secrets';
import { AppSettingsSchema } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import type { FieldError } from '../lib/api.ts';
import { isRecord } from '../lib/json.ts';
import { readStoredSettings } from './queries.ts';
import { WorkerDownError, workerJson } from './worker-client.ts';

export interface MaskedSettings {
  settings: AppSettings;
  plugins: PluginDescription[];
  plugin_errors: PluginLoadError[];
}

type Config = Record<string, unknown>;
type JsonSchema = Record<string, unknown>;

interface PluginsReply {
  plugins: PluginDescription[];
  errors: PluginLoadError[];
}

const INSTANCE_LISTS = [
  { list: 'exporters', kind: 'exporter' },
  { list: 'transforms', kind: 'transformer' },
  { list: 'notifiers', kind: 'notifier' },
  { list: 'sources', kind: 'source' },
] as const;

/**
 * The config schema of `type` as the worker describes it. A type it does not describe (its drop-in
 * is gone, or its schema could not be described) gets UNKNOWN_CONFIG_SCHEMA: every string of the
 * config, at any depth, is treated as a secret (ruling R51).
 */
function schemaOf(plugins: PluginDescription[], kind: PluginKind, type: string): JsonSchema {
  return plugins.find((p) => p.kind === kind && p.typeId === type)?.schema ?? UNKNOWN_CONFIG_SCHEMA;
}

/**
 * `value` with only the keys `schema` declares: at every object node that lists `properties`, a
 * key it does not list is dropped, unless the node allows more (`additionalProperties` other than
 * false, which maskConfig walks). Array items follow `items`. A node that lists no properties
 * (UNKNOWN_CONFIG_SCHEMA among them) keeps its value whole.
 */
function declaredOnly(value: unknown, schema: JsonSchema): unknown {
  if (Array.isArray(value)) {
    const items = schema['items'];
    return isRecord(items) ? value.map((v) => declaredOnly(v, items)) : value;
  }
  const props = schema['properties'];
  if (!isRecord(value) || !isRecord(props)) return value;
  const extra = schema['additionalProperties'];
  const keepExtra = extra !== undefined && extra !== false;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    const sub = Object.hasOwn(props, key) ? props[key] : undefined;
    if (isRecord(sub)) out[key] = declaredOnly(v, sub);
    else if (keepExtra) out[key] = v;
  }
  return out;
}

/**
 * The stored settings with every secret masked by its instance type's schema (from the worker's
 * `GET /plugins`, also returned). Config keys a known type's schema does not declare are left
 * out (stored by an older version of the plugin, say): they would otherwise reach the browser
 * unmasked, and the next save, which sends only what this returned, drops them.
 */
export async function readSettingsMasked(db: Db): Promise<MaskedSettings> {
  const { plugins, errors } = await workerJson<PluginsReply>('/plugins');
  const settings = readStoredSettings(db);
  for (const { list, kind } of INSTANCE_LISTS) {
    for (const instance of settings[list]) {
      const schema = schemaOf(plugins, kind, instance.type);
      instance.config = maskConfig(declaredOnly(instance.config, schema) as Config, schema);
    }
  }
  return { settings, plugins, plugin_errors: errors };
}

/**
 * The Settings page's first read (R79): the masked settings, or null when the worker is down,
 * answers an error or rejects the web's token. Without the worker's schemas no secret can be
 * masked, so the page then offers no settings to edit. Any other failure propagates.
 */
export async function settingsForPage(db: Db): Promise<MaskedSettings | null> {
  try {
    return await readSettingsMasked(db);
  } catch (e) {
    if (e instanceof WorkerDownError || e instanceof HttpError) return null;
    throw e;
  }
}

interface InstanceConfig {
  type: string;
  config: Config;
}

/**
 * `incoming`'s config with its masked values restored from `prior`, the stored instance with the
 * same id, by the schema of `incoming.type`. With no prior, or a prior of another type, there is
 * nothing to restore from, so a masked value is dropped: one plugin type never inherits another's
 * secret.
 */
function restoreConfig(
  incoming: InstanceConfig,
  prior: InstanceConfig | undefined,
  kind: PluginKind,
  plugins: PluginDescription[],
): Config {
  const existing = prior?.type === incoming.type ? prior.config : undefined;
  return mergeMaskedConfig(incoming.config, existing, schemaOf(plugins, kind, incoming.type));
}

/**
 * Each incoming instance's masked values restored from the stored instance with the same id and
 * type in the same list; a new instance, or one whose type changed, keeps no masked value.
 */
function restoreSecrets(incoming: AppSettings, stored: AppSettings, plugins: PluginDescription[]): AppSettings {
  const merged = structuredClone(incoming);
  for (const { list, kind } of INSTANCE_LISTS) {
    const before = new Map<string, InstanceConfig>(stored[list].map((i) => [i.id, i]));
    for (const instance of merged[list]) {
      instance.config = restoreConfig(instance, before.get(instance.id), kind, plugins);
    }
  }
  return merged;
}

/**
 * Ruling R66: the config for testing the saved instance `id` of `kind` with the values the browser
 * sent. Its masked values are restored from the stored instance of that id and type in `kind`'s
 * list (exporters or notifiers), by the type's schema from the worker's `GET /plugins` (or
 * UNKNOWN_CONFIG_SCHEMA), exactly as a save restores them.
 */
export async function restoreTestConfig(
  db: Db,
  kind: 'exporter' | 'notifier',
  id: string,
  incoming: InstanceConfig,
): Promise<Config> {
  const { plugins } = await workerJson<PluginsReply>('/plugins');
  const stored = readStoredSettings(db);
  const list: Array<InstanceConfig & { id: string }> = kind === 'exporter' ? stored.exporters : stored.notifiers;
  return restoreConfig(incoming, list.find((i) => i.id === id), kind, plugins);
}

/** Ruling R52: an upsert, so a save before the worker's first run (no row yet) persists. */
function writeSettings(db: Db, doc: AppSettings): void {
  const value = JSON.stringify(doc);
  db.insert(settingsTable)
    .values({ key: 'app', value })
    .onConflictDoUpdate({ target: settingsTable.key, set: { value } })
    .run();
}

/** A save's answer: written (and whether the worker reloaded it), or refused with field errors. */
export type SaveResult = { ok: true; reloaded: boolean } | { ok: false; errors: FieldError[] };

/**
 * Validates `incoming` (the schema here, then each instance config by the worker), restores the
 * masked secrets from the stored document, writes it and has the worker reload it. A worker that
 * is down before the write (plugins, validate) throws WorkerDownError (503): nothing is saved. On
 * the reload the row is already written, so any failure then answers `reloaded: false` rather
 * than an error that would read as "not saved": the worker picks the document up at its next
 * start, and a retried save is idempotent (ruling R85). A reload failure other than the
 * worker being down (an error answer, a bug) is logged, since a restart will not explain it.
 */
export async function saveSettings(db: Db, incoming: unknown): Promise<SaveResult> {
  const parsed = AppSettingsSchema.safeParse(incoming);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message })),
    };
  }
  const { plugins } = await workerJson<PluginsReply>('/plugins');
  const merged = restoreSecrets(parsed.data, readStoredSettings(db), plugins);
  const { errors } = await workerJson<{ errors: FieldError[] }>('/settings/validate', {
    method: 'POST',
    body: JSON.stringify(merged),
  });
  if (errors.length > 0) return { ok: false, errors };
  writeSettings(db, merged);
  try {
    await workerJson<undefined>('/settings/reload', { method: 'POST' });
  } catch (e) {
    if (!(e instanceof WorkerDownError)) console.error('Settings saved, but the worker could not reload them:', e);
    return { ok: true, reloaded: false };
  }
  return { ok: true, reloaded: true };
}
