import { FolderLayoutSchema, LAYOUT_PRESETS, PRESET_IDS, validateLayout } from '@aim/core/layout';
import type { PresetId } from '@aim/core/layout';
import { ApiError } from './api.ts';
import type { JsonSchema } from './schema-form.ts';

/** The folder layout's own keys (core's `FolderLayoutSchema`): what the preview renders. */
const FOLDER_LAYOUT_KEYS: readonly string[] = FolderLayoutSchema.keyof().options;

/** Every key the layout editor shows besides the roots, in its order: the folder layout, then how files land. */
export const LAYOUT_KEYS: readonly string[] = [...FOLDER_LAYOUT_KEYS, 'collision', 'verify', 'write_manifest'];

/** The root pickers the editor shows for a type whose schema declares `root`. */
const ROOT_KEYS: readonly string[] = ['root', 'videos_root'];

export const DATE_SOURCES: readonly string[] = FolderLayoutSchema.shape.date_source.unwrap().options;
/** The folder exporter's `collision` and `verify` choices (apps/worker `FolderConfigSchema`). */
export const COLLISIONS: readonly string[] = ['suffix', 'skip', 'overwrite'];
export const VERIFY_MODES: readonly string[] = ['off', 'stream', 'reread'];

/** What the folder exporter applies while a key is unset. */
export const LAYOUT_DEFAULTS: Readonly<Record<string, string | boolean>> = {
  ...FolderLayoutSchema.parse({}),
  collision: 'suffix',
  verify: 'stream',
  write_manifest: false,
};

type Config = Readonly<Record<string, unknown>>;

const stored = (value: Config, key: string): unknown => (Object.hasOwn(value, key) ? value[key] : undefined);

/** A text setting as shown: the stored text, else (unset, or not text) its default. */
export function textSetting(value: Config, key: string): string {
  const v = stored(value, key);
  return typeof v === 'string' ? v : String(LAYOUT_DEFAULTS[key] ?? '');
}

/** A flag as shown: the stored boolean, else its default. */
export function flagSetting(value: Config, key: string): boolean {
  const v = stored(value, key);
  return typeof v === 'boolean' ? v : LAYOUT_DEFAULTS[key] === true;
}

const isPresetId = (v: unknown): v is PresetId => typeof v === 'string' && (PRESET_IDS as readonly string[]).includes(v);

/**
 * The preset the select shows: the stored one (else the default) while the folder template is
 * that preset's own; Custom for any other template, and for a preset AIM does not know.
 */
export function presetOf(preset: unknown, folderTemplate: string): PresetId {
  const id = preset ?? LAYOUT_DEFAULTS['preset'];
  if (!isPresetId(id) || id === 'custom') return 'custom';
  return LAYOUT_PRESETS[id].folderTemplate === folderTemplate ? id : 'custom';
}

/** The config with a preset chosen: a preset brings its folder template; Custom keeps the one there is. */
export function withPreset(value: Config, id: PresetId): Record<string, unknown> {
  return id === 'custom' ? { ...value, preset: id } : { ...value, preset: id, folder_template: LAYOUT_PRESETS[id].folderTemplate };
}

/** The config with a typed folder template: it keeps the shown preset while it is that preset's own, else it is Custom. */
export function withFolderTemplate(value: Config, text: string): Record<string, unknown> {
  const shown = presetOf(stored(value, 'preset'), textSetting(value, 'folder_template'));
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

/** The body of `POST /api/layout/preview`: the layout, and the root the paths start at when there is one. */
export function previewRequest(value: Config): { layout: Record<string, unknown>; root?: string } {
  const root = stored(value, 'root');
  return typeof root === 'string' ? { layout: layoutPart(value), root } : { layout: layoutPart(value) };
}

/** What is wrong with the templates, as the worker would say it (an empty list when nothing is). */
export function layoutProblems(value: Config): string[] {
  return validateLayout({
    ...FolderLayoutSchema.parse({}),
    folder_template: textSetting(value, 'folder_template'),
    filename_template: textSetting(value, 'filename_template'),
  });
}

/** Why a preview failed: a refusal's first reason; anything else (the worker down, no answer) is unavailable. */
export function previewProblem(err: unknown): string {
  if (err instanceof ApiError && err.status === 400) return err.errors?.[0]?.message ?? err.message;
  return 'Preview unavailable';
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * A folder-like type's schema split between the layout editor and SchemaForm: undefined when it
 * has no `folder_template`. Otherwise the editor shows the layout keys, and the roots when the
 * schema declares `root`; `rest` is a copy of the schema without those, for SchemaForm.
 */
export function layoutSchemaSplit(schema: JsonSchema): { showRoot: boolean; rest: JsonSchema } | undefined {
  const properties = schema['properties'];
  if (!isRecord(properties) || !Object.hasOwn(properties, 'folder_template')) return undefined;
  const showRoot = Object.hasOwn(properties, 'root');
  const edited = new Set([...LAYOUT_KEYS, ...(showRoot ? ROOT_KEYS : [])]);
  return {
    showRoot,
    rest: { ...schema, properties: Object.fromEntries(Object.entries(properties).filter(([key]) => !edited.has(key))) },
  };
}
