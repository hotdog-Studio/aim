import { settings as settingsTable } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { PluginDescription, PluginKind, PluginLoadError } from '@aim/core/plugins';
import { UNKNOWN_CONFIG_SCHEMA, maskConfig, mergeMaskedConfig } from '@aim/core/secrets';
import { AppSettingsSchema } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { readStoredSettings } from './queries.ts';
import { workerJson } from './worker-client.ts';

export interface FieldError {
  path: string;
  message: string;
}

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
 * The stored settings with every secret masked by its instance type's schema (from the worker's
 * `GET /plugins`, also returned).
 */
export async function readSettingsMasked(db: Db): Promise<MaskedSettings> {
  const { plugins, errors } = await workerJson<PluginsReply>('/plugins');
  const settings = readStoredSettings(db);
  for (const { list, kind } of INSTANCE_LISTS) {
    for (const instance of settings[list]) {
      instance.config = maskConfig(instance.config, schemaOf(plugins, kind, instance.type));
    }
  }
  return { settings, plugins, plugin_errors: errors };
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

/**
 * Validates `incoming` (the schema here, then each instance config by the worker), restores the
 * masked secrets from the stored document, writes it and has the worker reload it. A worker that
 * is down throws WorkerDownError (503); when that happens on the reload the row is already written
 * and a retried save is idempotent (ruling R53).
 */
export async function saveSettings(db: Db, incoming: unknown): Promise<{ ok: true } | { ok: false; errors: FieldError[] }> {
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
  await workerJson<undefined>('/settings/reload', { method: 'POST' });
  return { ok: true };
}
