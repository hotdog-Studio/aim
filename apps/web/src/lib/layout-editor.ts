import { FolderLayoutSchema, LAYOUT_PRESETS, PRESET_IDS, validateLayout } from '@aim/core/layout';
import type { PresetId } from '@aim/core/layout';
import { ApiError } from './api.ts';
import { isRecord } from './json.ts';
import type { JsonSchema } from './schema-form.ts';

/** The folder layout's own keys (core's `FolderLayoutSchema`): what the preview renders. */
const FOLDER_LAYOUT_KEYS: readonly string[] = FolderLayoutSchema.keyof().options;

/** Every key the layout editor shows besides the roots, in its order: the folder layout, then how files land. */
export const LAYOUT_KEYS: readonly string[] = [...FOLDER_LAYOUT_KEYS, 'copy_all_files', 'collision', 'verify', 'write_manifest', 'asc_mhl'];

/** The root pickers the editor shows for a type whose schema declares `root`. */
const ROOT_KEYS: readonly string[] = ['root', 'videos_root', 'audio_root'];

/** What the folder exporter applies while a key is unset, for a key whose property declares no default. */
export const LAYOUT_DEFAULTS: Readonly<Record<string, string | boolean>> = {
  ...FolderLayoutSchema.parse({}),
  copy_all_files: false,
  collision: 'suffix',
  verify: 'stream',
  write_manifest: false,
  asc_mhl: false,
};

/**
 * The editor's keys a type's config schema declares, each with its property schema: what the
 * layout editor shows and emits. The folder exporter declares them all; rclone has no roots,
 * `collision`, `verify` or `write_manifest`.
 */
export type LayoutFields = Readonly<Record<string, JsonSchema>>;

type Config = Readonly<Record<string, unknown>>;

const stored = (value: Config, key: string): unknown => (Object.hasOwn(value, key) ? value[key] : undefined);

/** A text setting as shown: the stored text, else (unset, or not text) the default `prop` declares, else the editor's. */
export function textSetting(value: Config, key: string, prop?: JsonSchema): string {
  const v = stored(value, key);
  if (typeof v === 'string') return v;
  const declared = prop?.['default'];
  return typeof declared === 'string' ? declared : String(LAYOUT_DEFAULTS[key] ?? '');
}

/** A flag as shown: the stored boolean, else (unset, or not a flag) the default `prop` declares, else the editor's. */
export function flagSetting(value: Config, key: string, prop?: JsonSchema): boolean {
  const v = stored(value, key);
  if (typeof v === 'boolean') return v;
  const declared = prop?.['default'];
  return typeof declared === 'boolean' ? declared : LAYOUT_DEFAULTS[key] === true;
}

/** `verify` as the worker applies it: ASC MHL manifests need a verified copy, so `off` reads `stream` while `asc_mhl` is on. */
export function verifySetting(value: Config, fields: LayoutFields): string {
  const shown = textSetting(value, 'verify', fields['verify']);
  return shown === 'off' && flagSetting(value, 'asc_mhl', fields['asc_mhl']) ? 'stream' : shown;
}

/** The `verify` choices the type declares, without `off` while `asc_mhl` is on. */
export function verifyChoices(value: Config, fields: LayoutFields): string[] {
  const all = choicesOf(fields['verify']);
  return flagSetting(value, 'asc_mhl', fields['asc_mhl']) ? all.filter((choice) => choice !== 'off') : all;
}

/** The config with ASC MHL manifests switched: turning them on moves an `off` verify to `stream`, as the worker would apply it. */
export function withAscMhl(value: Config, on: boolean, fields: LayoutFields): Record<string, unknown> {
  const raise = on && Object.hasOwn(fields, 'verify') && textSetting(value, 'verify', fields['verify']) === 'off';
  return { ...value, asc_mhl: on, ...(raise ? { verify: 'stream' } : {}) };
}

/** A property's choices, as text: its `enum`; none when it has no enum. */
export function choicesOf(prop: JsonSchema | undefined): string[] {
  const options = prop?.['enum'];
  return Array.isArray(options) ? options.map(String) : [];
}

const isPresetId = (v: unknown): v is PresetId => typeof v === 'string' && (PRESET_IDS as readonly string[]).includes(v);

/**
 * The preset the select shows: the stored one (else the default `prop` declares, else the
 * editor's) while the folder template is that preset's own; Custom for any other template, and
 * for a preset AIM does not know.
 */
export function presetOf(preset: unknown, folderTemplate: string, prop?: JsonSchema): PresetId {
  const id = preset ?? textSetting({}, 'preset', prop);
  if (!isPresetId(id) || id === 'custom') return 'custom';
  return LAYOUT_PRESETS[id].folderTemplate === folderTemplate ? id : 'custom';
}

/**
 * The keys the Card mirror preset leaves unused, because it copies the card's tree whole under one root: the roots by kind,
 * the kind folders and the RAW subfolder. The editor hides them while the preset is shown.
 */
export const MIRRORED_KEYS: readonly string[] = ['videos_root', 'audio_root', 'split_kind', 'raw_subfolder'];

/** Whether the shown preset is the Card mirror. */
export const isMirror = (preset: PresetId): boolean => preset === 'card_mirror';

/**
 * The config with a preset chosen: a preset brings its folder template; Custom keeps the one there is. The Card mirror
 * also turns `copy_all_files` on when the type has the option (`fields`): a mirror that left the card's other files behind
 * would not be one. The option stays independent afterwards.
 */
export function withPreset(value: Config, id: PresetId, fields: LayoutFields = {}): Record<string, unknown> {
  const chosen = id === 'custom' ? { ...value, preset: id } : { ...value, preset: id, folder_template: LAYOUT_PRESETS[id].folderTemplate };
  return isMirror(id) && Object.hasOwn(fields, 'copy_all_files') ? { ...chosen, copy_all_files: true } : chosen;
}

/**
 * The config with a typed folder template: it keeps the shown preset (read with the defaults
 * `fields` declares) while it is that preset's own, else it is Custom.
 */
export function withFolderTemplate(value: Config, text: string, fields: LayoutFields = {}): Record<string, unknown> {
  const shown = presetOf(stored(value, 'preset'), textSetting(value, 'folder_template', fields['folder_template']), fields['preset']);
  return { ...value, preset: LAYOUT_PRESETS[shown].folderTemplate === text ? shown : 'custom', folder_template: text };
}

/** `text` with `insert` put over [start, end), and the caret just after it. */
export function insertAt(text: string, start: number, end: number, insert: string): { text: string; caret: number } {
  return { text: text.slice(0, start) + insert + text.slice(end), caret: start + insert.length };
}

/** The config's folder layout keys, as the preview takes them (the worker fills in the rest). */
export function layoutPart(value: Config): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([key]) => FOLDER_LAYOUT_KEYS.includes(key)));
}

/**
 * Where the preview's paths start. A type with roots: the root as its picker shows it (the
 * stored text, else the schema default). A type without (rclone): its `path` under the remote,
 * made absolute, so the paths read as they land there; `/` while it has none.
 */
function previewRoot(value: Config, fields: LayoutFields): string | undefined {
  if (Object.hasOwn(fields, 'root')) {
    const root = stored(value, 'root');
    const shown = typeof root === 'string' ? root : fields['root']?.['default'];
    return typeof shown === 'string' ? shown : undefined;
  }
  const remotePath = stored(value, 'path');
  return typeof remotePath === 'string' ? `/${remotePath.split('/').filter(Boolean).join('/')}` : undefined;
}

/** The body of `POST /api/layout/preview`: the layout, and the root the paths start at when there is one (`previewRoot`). */
export function previewRequest(value: Config, fields: LayoutFields = {}): { layout: Record<string, unknown>; root?: string } {
  const root = previewRoot(value, fields);
  return root === undefined ? { layout: layoutPart(value) } : { layout: layoutPart(value), root };
}

/** What is wrong with the templates as shown (an unset one is its declared default), as the worker would say it; none: an empty list. */
export function layoutProblems(value: Config, fields: LayoutFields = {}): string[] {
  return validateLayout({
    ...FolderLayoutSchema.parse({}),
    folder_template: textSetting(value, 'folder_template', fields['folder_template']),
    filename_template: textSetting(value, 'filename_template', fields['filename_template']),
  });
}

/** Why a preview failed: a refusal's first reason; anything else (the worker down, no answer) is unavailable. */
export function previewProblem(err: unknown): string {
  if (err instanceof ApiError && err.status === 400) return err.errors?.[0]?.message ?? err.message;
  return 'Preview unavailable';
}

/** The keys the editor owns: the layout keys, and the roots when the type declares `root` (else they are the generated form's). */
function editorKeys(declaresRoot: boolean): ReadonlySet<string> {
  return new Set([...LAYOUT_KEYS, ...(declaresRoot ? ROOT_KEYS : [])]);
}

/**
 * `config` as the layout editor emits it: without the keys it owns that `fields` leaves out, so
 * a key the type does not declare is never saved with it. Every other key passes through.
 */
export function withoutUndeclared(config: Config, fields: LayoutFields): Record<string, unknown> {
  const owned = editorKeys(Object.hasOwn(fields, 'root'));
  return Object.fromEntries(Object.entries(config).filter(([key]) => !owned.has(key) || Object.hasOwn(fields, key)));
}

/**
 * A folder-like type's schema split between the layout editor and SchemaForm: undefined when it
 * has no `folder_template`. Otherwise `fields` are the editor's keys the schema declares (the
 * roots among them when it declares `root`), and `rest` is a copy of the schema without those,
 * for SchemaForm.
 */
export function layoutSchemaSplit(schema: JsonSchema): { fields: LayoutFields; rest: JsonSchema } | undefined {
  const properties = schema['properties'];
  if (!isRecord(properties) || !Object.hasOwn(properties, 'folder_template')) return undefined;
  const owned = editorKeys(Object.hasOwn(properties, 'root'));
  const entries = Object.entries(properties);
  return {
    fields: Object.fromEntries(entries.filter((e): e is [string, JsonSchema] => owned.has(e[0]) && isRecord(e[1]))),
    rest: { ...schema, properties: Object.fromEntries(entries.filter(([key]) => !owned.has(key))) },
  };
}
