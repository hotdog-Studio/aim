import type { Db } from '@aim/core/db';
import { HttpError } from '@aim/core/events';
import type { PluginDescription, PluginKind, PluginLoadError } from '@aim/core/plugins';
import { UNKNOWN_CONFIG_SCHEMA, maskConfig, mergeMaskedConfig } from '@aim/core/secrets';
import { AppSettingsSchema } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import type { FieldError } from '@aim/core/util';
import { isRecord } from '../lib/json.ts';
import { readStoredSettings, readStoredSettingsRow } from './queries.ts';
import { WorkerDownError, workerJson } from './worker-client.ts';

export interface MaskedSettings {
  settings: AppSettings;
  plugins: PluginDescription[];
  plugin_errors: PluginLoadError[];
  /** The stored document's revision: a save sends back the one it was built on. */
  revision: number;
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
 * config, at any depth, is treated as a secret.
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
export function declaredOnly(value: unknown, schema: JsonSchema): unknown {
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
  const { settings, revision } = readStoredSettingsRow(db);
  return { settings: maskStored(settings, plugins), plugins, plugin_errors: errors, revision };
}

/** `settings` with every instance's secrets masked by its type's schema (undeclared keys left out), in place. */
function maskStored(settings: AppSettings, plugins: PluginDescription[]): AppSettings {
  for (const { list, kind } of INSTANCE_LISTS) {
    for (const instance of settings[list]) {
      const schema = schemaOf(plugins, kind, instance.type);
      instance.config = maskConfig(declaredOnly(instance.config, schema) as Config, schema);
    }
  }
  return settings;
}

/**
 * The Settings page's first read: the masked settings, or null when the worker is down,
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
 * The config for testing the saved instance `id` of `kind` with the values the browser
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

interface RevisionRow {
  revision: number;
}

/**
 * Writes the document and returns the row's new revision. An upsert, so a save before
 * the worker's first run (no row yet) persists. With `expected` (the revision the browser built
 * its save on) the write is a compare-and-swap, `WHERE revision = expected`: undefined when the
 * row moved on (or, for 0, appeared) since, and then nothing is written. This closes the window
 * the awaited worker validate opens between the stale check and the write.
 */
function writeSettings(db: Db, doc: AppSettings, expected: number | undefined): number | undefined {
  const value = JSON.stringify(doc);
  if (expected === undefined) {
    const upsert =
      "INSERT INTO settings (key, value, revision) VALUES ('app', ?, 1) ON CONFLICT (key) DO UPDATE SET value = excluded.value, revision = revision + 1 RETURNING revision";
    return (db.sqlite.prepare(upsert).get(value) as RevisionRow).revision;
  }
  const swap = db.sqlite
    .prepare("UPDATE settings SET value = ?, revision = revision + 1 WHERE key = 'app' AND revision = ? RETURNING revision")
    .get(value, expected) as RevisionRow | undefined;
  if (swap !== undefined || expected !== 0) return swap?.revision;
  // Revision 0 is also "no row yet": insert it, unless it appeared since the check.
  const first = db.sqlite
    .prepare("INSERT INTO settings (key, value, revision) VALUES ('app', ?, 1) ON CONFLICT (key) DO NOTHING RETURNING revision")
    .get(value) as RevisionRow | undefined;
  return first?.revision;
}

/**
 * A save's answer: written (whether the worker reloaded it, and the row's new revision), refused
 * with field errors, or stale: the revision it was built on is behind, so the current masked
 * document and its revision come back for the page to reload. `warnings`, only when there are some: the enabled
 * instances that need a tool which is not installed; the document is saved all the same.
 */
export type SaveResult =
  | { ok: true; reloaded: boolean; revision: number; warnings?: string[] }
  | { ok: false; errors: FieldError[] }
  | { ok: false; stale: true; settings: AppSettings; revision: number };

const NOT_A_REVISION: FieldError = { path: 'revision', message: 'Must be a non-negative integer' };

/**
 * The top-level `revision` of a PUT body, read from the raw body since the schema strips unknown
 * keys: undefined when absent (an unconditional save), else a non-negative integer or NOT_A_REVISION.
 */
function revisionOfBody(incoming: unknown): number | undefined | FieldError {
  if (!isRecord(incoming) || incoming['revision'] === undefined) return undefined;
  const revision = incoming['revision'];
  return typeof revision === 'number' && Number.isInteger(revision) && revision >= 0 ? revision : NOT_A_REVISION;
}

/**
 * Validates `incoming` (the schema here, then each instance config by the worker), restores the
 * masked secrets from the stored document, writes it and has the worker reload it. A worker that
 * is down before the write (plugins, validate) throws WorkerDownError (503): nothing is saved. On
 * the reload the row is already written, so any failure then answers `reloaded: false` rather
 * than an error that would read as "not saved": the worker picks the document up at its next
 * start, and a retried save is idempotent. A reload failure other than the
 * worker being down (an error answer, a bug) is logged, since a restart will not explain it.
 *
 * The body may carry a top-level `revision`, the one its document was built on. When it
 * differs from the stored row's, nothing is validated or written and the answer is `stale` with
 * the current masked document; the write itself is a compare-and-swap on that revision, so a row
 * that moved while the worker validated is stale too. Without a revision the write is
 * unconditional (the Dashboard's toggle, scripts), and either way the revision goes up by one.
 */
export async function saveSettings(db: Db, incoming: unknown): Promise<SaveResult> {
  const expected = revisionOfBody(incoming);
  if (typeof expected === 'object') return { ok: false, errors: [expected] };
  const parsed = AppSettingsSchema.safeParse(incoming);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message })),
    };
  }
  const { plugins } = await workerJson<PluginsReply>('/plugins');
  const stored = readStoredSettingsRow(db);
  if (expected !== undefined && expected !== stored.revision) return staleAnswer(db, plugins);
  const merged = restoreSecrets(parsed.data, stored.settings, plugins);
  const errors = await validateDocument(merged);
  if (errors.length > 0) return { ok: false, errors };
  const written = await persistSettings(db, merged, expected);
  if (written === undefined) return staleAnswer(db, plugins);
  if (!written.reloaded) return { ok: true, reloaded: false, revision: written.revision };
  const warnings = await toolWarnings(merged);
  return { ok: true, reloaded: true, revision: written.revision, ...(warnings.length > 0 ? { warnings } : {}) };
}

/** The worker's check of a whole document, plugin configs included: the field errors it finds (none: the document can be saved). */
export async function validateDocument(doc: AppSettings): Promise<FieldError[]> {
  const { errors } = await workerJson<{ errors: FieldError[] }>('/settings/validate', { method: 'POST', body: JSON.stringify(doc) });
  return errors;
}

/**
 * Writes a validated document (a compare-and-swap on `expected` when given) and has the worker reload it: the new revision, and whether
 * the worker reloaded. Undefined when the row moved on, and then nothing is written. A reload that fails does not unwrite the row:
 * `reloaded: false`, logged unless the worker was simply down.
 */
export async function persistSettings(db: Db, doc: AppSettings, expected: number | undefined): Promise<{ revision: number; reloaded: boolean } | undefined> {
  const revision = writeSettings(db, doc, expected);
  if (revision === undefined) return undefined;
  try {
    await workerJson<undefined>('/settings/reload', { method: 'POST' });
  } catch (e) {
    if (!(e instanceof WorkerDownError)) console.error('Settings saved, but the worker could not reload them:', e);
    return { revision, reloaded: false };
  }
  return { revision, reloaded: true };
}

/** What the worker says about the tools the saved document's enabled instances need; nothing when it cannot say (the save stands). */
async function toolWarnings(doc: AppSettings): Promise<string[]> {
  try {
    const answer = await workerJson<{ warnings?: unknown }>('/settings/tool-warnings', { method: 'POST', body: JSON.stringify(doc) });
    return Array.isArray(answer.warnings) ? answer.warnings.filter((line): line is string => typeof line === 'string') : [];
  } catch (e) {
    // The save stands, so no warnings is the answer; but only a worker that is down is expected here (as for the reload above).
    if (!(e instanceof WorkerDownError)) console.error('Settings saved, but the worker could not say which tools are missing (tool warnings):', e);
    return [];
  }
}

/** The stale answer: the stored document as GET answers it now (masked), with its revision. */
function staleAnswer(db: Db, plugins: PluginDescription[]): SaveResult {
  const { settings, revision } = readStoredSettingsRow(db);
  return { ok: false, stale: true, settings: maskStored(settings, plugins), revision };
}
