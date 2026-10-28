import { settings as settingsTable } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { PluginDescription, PluginKind, PluginLoadError } from '@aim/core/plugins';
import { maskConfig, mergeMaskedConfig } from '@aim/core/secrets';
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
 * Ruling R51: an instance whose type no plugin describes has no schema to say which fields are
 * secret, so every string-valued key of `config` is treated as one.
 */
export function syntheticSecretSchema(config: Config): JsonSchema {
  const properties = Object.fromEntries(
    Object.entries(config)
      .filter(([, value]) => typeof value === 'string')
      .map(([key]) => [key, { type: 'string', secret: true }]),
  );
  return { type: 'object', properties };
}

/** The config schema of `type`, or undefined when the worker describes no such type of that kind. */
function schemaOf(plugins: PluginDescription[], kind: PluginKind, type: string): JsonSchema | undefined {
  return plugins.find((p) => p.kind === kind && p.typeId === type)?.schema;
}

/**
 * The stored settings with every secret masked by its instance type's schema (from the worker's
 * `GET /plugins`, also returned), or by `syntheticSecretSchema` for a type it does not describe.
 */
export async function readSettingsMasked(db: Db): Promise<MaskedSettings> {
  const { plugins, errors } = await workerJson<PluginsReply>('/plugins');
  const settings = readStoredSettings(db);
  for (const { list, kind } of INSTANCE_LISTS) {
    for (const instance of settings[list]) {
      const schema = schemaOf(plugins, kind, instance.type) ?? syntheticSecretSchema(instance.config);
      instance.config = maskConfig(instance.config, schema);
    }
  }
  return { settings, plugins, plugin_errors: errors };
}

/**
 * Each incoming instance's masked values restored from the stored instance with the same id in the
 * same list. A new instance has nothing to restore from, so a masked value in it is dropped.
 */
function restoreSecrets(incoming: AppSettings, stored: AppSettings, plugins: PluginDescription[]): AppSettings {
  const merged = structuredClone(incoming);
  for (const { list, kind } of INSTANCE_LISTS) {
    const before = new Map<string, Config>(stored[list].map((i) => [i.id, i.config]));
    for (const instance of merged[list]) {
      const prior = before.get(instance.id);
      const schema = schemaOf(plugins, kind, instance.type) ?? syntheticSecretSchema(prior ?? {});
      instance.config = mergeMaskedConfig(instance.config, prior, schema);
    }
  }
  return merged;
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
