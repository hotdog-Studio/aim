import { z } from 'zod';
import type { MediaKind } from './media.ts';
import type { Platform } from './platform.ts';
import { isRecord } from './util.ts';
import { DEFAULT_BODY, DEFAULT_EVENTS, DEFAULT_TITLE, NOTIFY_EVENTS, type NotifyEventName } from './notifications.ts';

/**
 * The earlier default `extensions` (pro video, RAW, 3DS and HEIF types). A stored list equal to it is the default saved long ago, not a choice, so it
 * reads as the current default (see migrateExtensions). Keep each retired default as its own constant.
 */
export const OLD_DEFAULT_EXTENSIONS = 'jpg,jpeg,heic,heif,png,dng,cr2,cr3,nef,arw,raf,orf,rw2,mp4,mov,mts,m2ts,insv,insp';

/** Camera stills and video, and the audio recorders' takes. `.ari` is left out: ARRI media needs Codex's own software to read. */
export const DEFAULT_EXTENSIONS = `${OLD_DEFAULT_EXTENSIONS},mxf,braw,r3d,crm,nev,avi,mkv,3gp,360,hif,mpo,gpr,iiq,3fr,fff,pef,nrw,srw,rwl,x3f,wav,bwf,flac,mp3,m4a`;

// A function default, so no two parsed documents share an array (see TransformInstanceSchema).
const defaultEvents = (): NotifyEventName[] => [...DEFAULT_EVENTS];

/** The smallest and the largest thumbnail side, in pixels, the `thumb_size` setting allows (and the sizes the thumbnail store keeps). */
export const THUMB_SIZE_MIN = 64;
export const THUMB_SIZE_MAX = 512;

export const GeneralSettingsSchema = z.object({
  auto_import: z.boolean().default(true),
  require_dcim: z.boolean().default(true),
  unmount_when_done: z.boolean().default(true),
  extensions: z.string().default(DEFAULT_EXTENSIONS),
  poll_interval_s: z.number().int().min(1).max(30).default(3),
  max_concurrent_jobs: z.number().int().min(1).max(4).default(2),
  ask_on_new_card: z.boolean().default(false),
  thumbnails: z.boolean().default(true),
  thumb_size: z.number().int().min(THUMB_SIZE_MIN).max(THUMB_SIZE_MAX).default(160),
  drop_settle_s: z.number().int().min(5).max(3600).default(60),
  drop_rescan_s: z.number().int().min(30).max(86400).default(300),
  upload_resume_window_s: z.number().int().min(60).max(86400).default(1800),
  /** The events the notifications page keeps; a new notifier's default. */
  inbox_events: z.array(z.enum(NOTIFY_EVENTS)).default(defaultEvents),
});

export const ExporterInstanceSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  order: z.number().int().default(0),
  config: z.record(z.string(), z.unknown()).default({}),
});

// A transform's default kinds stay photos and videos: a converter or proxy maker has nothing to do with audio.
const bothKinds = (): MediaKind[] => ['photo', 'video'];
// The kinds a transform can be limited to: every MediaKind (a typo or a kind dropped from MediaKind fails to compile).
const KINDS = ['photo', 'video', 'audio'] as const satisfies readonly MediaKind[];

/** How a grouped transform forms its groups: consecutive shots, the camera's bracketing data, or one card folder. */
export const GROUP_BY = ['sequence', 'bracket', 'folder'] as const;
export type GroupBy = (typeof GROUP_BY)[number];

/**
 * A grouped transform's `group` settings. Every field is optional and falls back to the transform type's own defaults, then
 * to `resolveGroup`'s: `by` sequence, `min_files` 3, `same_camera` on. `max_gap_s` (the largest gap between neighbours, in seconds)
 * absent means auto for `sequence`: shots over 60 seconds apart are never one run, and each run's gap is 1.5 times its own median
 * interval, unless the type declares a gap; a sequence slower than 60 seconds needs the gap set by hand, and a steady burst of ordinary
 * shots still forms a run (enable the transform where it is wanted). For `bracket` absent means 5 seconds, between shots the camera
 * marks but does not number; `folder` has no gap. `max_gap_s` must be positive.
 */
export const GroupSettingsSchema = z.object({
  by: z.enum(GROUP_BY).optional(),
  max_gap_s: z.number().positive().optional(),
  min_files: z.number().int().min(2).optional(),
  same_camera: z.boolean().optional(),
});
export type GroupSettings = z.infer<typeof GroupSettingsSchema>;

export const TransformInstanceSchema = ExporterInstanceSchema.extend({
  // Function defaults: zod clones a value default only shallowly, so a literal
  // here would share one `kinds` array between every parsed instance.
  apply_to: z.object({
    kinds: z.array(z.enum(KINDS)).default(bothKinds),
    extensions: z.array(z.string()).optional(),
  }).default(() => ({ kinds: bothKinds() })),
  keep_original: z.boolean().default(true),
  /** Only for a transform type that takes groups (`TransformerType.groups`); the web shows these fields for such a type alone. */
  group: GroupSettingsSchema.optional(),
});

export const NotifierInstanceSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  events: z.array(z.enum(NOTIFY_EVENTS)).default(defaultEvents),
  title: z.string().default(DEFAULT_TITLE),
  body: z.string().default(DEFAULT_BODY),
  config: z.record(z.string(), z.unknown()).default({}),
});

/** A source instance: the notifier's shape without its message fields, and no `order` (a card is polled, not ranked). */
export const SourceInstanceSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  config: z.record(z.string(), z.unknown()).default({}),
});

type SourceInstanceValue = z.infer<typeof SourceInstanceSchema>;

/**
 * The instances a NEW install starts with, by platform. Linux: the card reader and the camera, so an install
 * that predates sources as a plugin kind polls what it always did (the camera is on, but the worker polls it only when gphoto2 is
 * installed, or `AIM_PTP=1`). Linux in desktop mode (`desktop`, from `AIM_DESKTOP=1`): the card reader is of the `volumes` type, the volumes the
 * desktop mounted, and not `block`, which a desktop user cannot run; the camera as above. Windows: the card reader of the `volumes` type and the USB camera of the `wpd` type (an install made before it
 * has no camera source until the user adds one in Settings, as this function is read only when a new install is seeded). macOS: none, the owner adds sources.
 *
 * Only the worker's `SettingsStore.seed` calls this with a platform; a parse of a stored document (the worker's, the web server's, the
 * browser's) never does, so a document with no `sources` reads as the Linux pair everywhere and a stored list is never changed by the
 * platform. A function, so no two documents share the array.
 */
export function defaultSourceInstances(platform: Platform = 'linux', desktop = false): SourceInstanceValue[] {
  if (platform === 'win32') {
    return [
      { id: 'volumes', type: 'volumes', name: 'Card reader', enabled: true, config: {} },
      { id: 'wpd', type: 'wpd', name: 'Camera', enabled: true, config: {} },
    ];
  }
  if (platform === 'darwin') return [];
  return [
    desktop ? { id: 'volumes', type: 'volumes', name: 'Card reader', enabled: true, config: {} } : { id: 'block', type: 'block', name: 'Card reader', enabled: true, config: {} },
    { id: 'ptp', type: 'ptp', name: 'Camera', enabled: true, config: {} },
  ];
}

/**
 * The general settings a NEW install starts with where the platform decides: on Windows nothing ejects a card by
 * itself, so "Unmount when done" is off; it is off on a Linux desktop (`desktop`) too: the desktop mounted the card and the user may be looking at
 * it. A Linux server and macOS change nothing (an empty object), so a Linux seed is the document it always was.
 * Applied under the env seed (an `AIM_UNMOUNT_WHEN_DONE` still wins) by `SettingsStore.seed` only.
 */
export function defaultGeneral(platform: Platform = 'linux', desktop = false): Partial<GeneralSettings> {
  return platform === 'win32' || (platform === 'linux' && desktop) ? { unmount_when_done: false } : {};
}

export const AppSettingsSchema = z.object({
  version: z.literal(1).default(1),
  general: GeneralSettingsSchema.default(() => GeneralSettingsSchema.parse({})),
  exporters: z.array(ExporterInstanceSchema).default([]),
  transforms: z.array(TransformInstanceSchema).default([]),
  notifiers: z.array(NotifierInstanceSchema).default([]),
  sources: z.array(SourceInstanceSchema).default(() => defaultSourceInstances()),
}).superRefine((doc, ctx) => {
  // One id namespace across all instance lists: rules, export_results and
  // notification_log refer to an instance by id alone.
  const seen = new Set<string>();
  for (const list of ['exporters', 'transforms', 'notifiers', 'sources'] as const) {
    doc[list].forEach((instance, i) => {
      if (seen.has(instance.id)) {
        ctx.addIssue({ code: 'custom', message: `Duplicate instance id "${instance.id}"`, path: [list, i, 'id'] });
      }
      seen.add(instance.id);
    });
  }
});

export type AppSettings = z.infer<typeof AppSettingsSchema>;
export type GeneralSettings = z.infer<typeof GeneralSettingsSchema>;
export type ExporterInstance = z.infer<typeof ExporterInstanceSchema>;
export type TransformInstance = z.infer<typeof TransformInstanceSchema>;
export type NotifierInstance = z.infer<typeof NotifierInstanceSchema>;
export type SourceInstance = z.infer<typeof SourceInstanceSchema>;

export function defaultSettings(): AppSettings {
  return AppSettingsSchema.parse({});
}

const randomBytes = (): Uint8Array => crypto.getRandomValues(new Uint8Array(3));

/** A new instance id: the type, a dash and six random hex digits (`immich-3fa2c1`). */
export function instanceId(typeId: string, random: () => Uint8Array = randomBytes): string {
  const hex = [...random()].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${typeId}-${hex}`;
}

const GENERAL_KEYS = new Set(Object.keys(GeneralSettingsSchema.shape));
const INSTANCE_LISTS: ReadonlySet<string> = new Set<InstanceListName>(['exporters', 'transforms', 'notifiers', 'sources']);
const MAX_REPAIR_ROUNDS = 10;

type Json = Record<string, unknown>;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined; // invalid JSON reads as "no document": defaults
  }
}

/**
 * Legacy flat document: general keys move under `general`; the rest
 * (exporters, transforms, notifiers) stays at the top level.
 */
function liftGeneralKeys(doc: Json): Json {
  if (Object.hasOwn(doc, 'version') || !Object.keys(doc).some((k) => GENERAL_KEYS.has(k))) return doc;
  const general: Json = {};
  const rest: Json = {};
  for (const [k, v] of Object.entries(doc)) {
    if (GENERAL_KEYS.has(k)) general[k] = v;
    else rest[k] = v;
  }
  return { ...rest, general };
}

/**
 * A stored `general.extensions` equal to a retired default is the default itself, not a choice:
 * the current default replaces it, so a new default reaches whoever saved Settings once. Any
 * other list is kept. Returns a copy with the list replaced, or undefined when nothing applies;
 * `doc` is not changed.
 */
function migrateExtensions(doc: Json): Json | undefined {
  const general = doc.general;
  if (!isRecord(general) || typeof general.extensions !== 'string') return undefined;
  if (general.extensions.trim() !== OLD_DEFAULT_EXTENSIONS) return undefined;
  return { ...doc, general: { ...general, extensions: DEFAULT_EXTENSIONS } };
}

function normalise(input: unknown): unknown {
  const json = typeof input === 'string' ? parseJson(input) : input;
  if (!isRecord(json)) return {};
  const lifted = liftGeneralKeys(json);
  return migrateExtensions(lifted) ?? lifted;
}

/** Parse a stored settings document (object or JSON text); see liftGeneralKeys for the legacy shape. */
export function parseSettings(json: unknown): AppSettings {
  return AppSettingsSchema.parse(normalise(json));
}

/** The four instance lists of the document. */
export type InstanceListName = 'exporters' | 'transforms' | 'notifiers' | 'sources';

/**
 * One repair of the lenient read, structured so a caller can word it without reading `replaced`. `message` is the schema's own
 * wording of what was wrong, never the value: a config's secrets are not validated here, so none can be in it.
 * - `instance_dropped`: the entry `index` of `list` failed the schema and is not in use. `name` and `type` are the raw entry's, when
 *   they are text (neither is a secret); a wrong-typed one is left out.
 * - `default_used`: the field at `path` (dotted) was invalid and its default applies.
 * - `unreadable`: the whole document could not be read; the defaults apply.
 */
export type SettingsRepair =
  | { kind: 'instance_dropped'; list: InstanceListName; index: number; message: string; name?: string; type?: string }
  | { kind: 'default_used'; path: string; message: string }
  | { kind: 'unreadable'; message: string };

export interface NormalisedSettings {
  settings: AppSettings;
  /** One line per thing that was wrong with the document and what was used instead. */
  replaced: string[];
  /** The same, structured, for what is a loss: every entry of `replaced` but the extensions migration, which loses nothing. */
  repairs: SettingsRepair[];
  /**
   * Set only when the stored list was a retired default and was replaced by the current one: the stored document, as JSON
   * text, with just that list changed, for whoever owns the row to write back so the migration happens once. Nothing else of the
   * document is repaired in it.
   */
  migrated?: string;
}

const EXTENSIONS_MIGRATED = 'general.extensions was the earlier default list; using the current default';

/**
 * The lenient read of a stored settings document (JSON text or a parsed object), shared by the
 * worker and the web. A legacy flat document is lifted as by parseSettings; then each invalid
 * field is replaced by its default and each invalid instance-list entry dropped, round by round.
 * Text that is not JSON, a document that is not an object, or one that cannot be repaired reads
 * as the defaults; no document at all (undefined) is the defaults with nothing to report.
 * `input` is never changed, and nothing is written back: a migrated extensions list is reported in `migrated` for the caller to store.
 */
export function normaliseSettings(input: unknown): NormalisedSettings {
  if (input === undefined) return { settings: defaultSettings(), replaced: [], repairs: [] };
  let json = input;
  if (typeof input === 'string') {
    try {
      json = JSON.parse(input);
    } catch {
      return unreadable('stored document is not valid JSON; using defaults');
    }
  }
  if (!isRecord(json)) {
    return unreadable('stored document is not an object; using defaults');
  }
  const lifted = liftGeneralKeys(json);
  const migrated = migrateExtensions(lifted);
  const result = repair(structuredClone(migrated ?? lifted));
  if (migrated) {
    result.replaced.unshift(EXTENSIONS_MIGRATED);
    result.migrated = JSON.stringify(migrated);
  }
  return result;
}

/** The defaults for a document that could not be read at all, with `message` as the one repair. */
function unreadable(message: string): NormalisedSettings {
  return { settings: defaultSettings(), replaced: [message], repairs: [{ kind: 'unreadable', message }] };
}

const textOf = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** The instance-list entry a schema issue's path points into, if it points into one. */
function instanceAt(path: string[]): { list: InstanceListName; index: number } | undefined {
  const [top, second] = path;
  if (top === undefined || second === undefined || !INSTANCE_LISTS.has(top) || !/^\d+$/.test(second)) return undefined;
  return { list: top as InstanceListName, index: Number(second) };
}

/** What one schema issue is, read from `doc` before the issue is applied: the same split as `applyIssue`. */
function repairOf(doc: Json, path: string[], message: string, origins: Map<string, number[]>): SettingsRepair {
  const at = instanceAt(path);
  if (at !== undefined) {
    const { list } = at;
    const items = doc[list];
    const raw: unknown = Array.isArray(items) ? items[at.index] : undefined;
    // The entry's place in the STORED list: earlier rounds may already have removed entries before it.
    const index = origins.get(list)?.[at.index] ?? at.index;
    const name = isRecord(raw) ? textOf(raw.name) : undefined;
    const type = isRecord(raw) ? textOf(raw.type) : undefined;
    return { kind: 'instance_dropped', list, index, message, ...(name === undefined ? {} : { name }), ...(type === undefined ? {} : { type }) };
  }
  return { kind: 'default_used', path: path.join('.'), message };
}

/** Parses `doc` (a copy: it is changed), removing what each round's issues point at. */
function repair(doc: Json): NormalisedSettings {
  const replaced: string[] = [];
  const repairs: SettingsRepair[] = [];
  /** Per instance list, each entry still in `doc`'s place in the stored list; absent while nothing was dropped from it. */
  const origins = new Map<string, number[]>();
  for (let round = 0; round < MAX_REPAIR_ROUNDS; round++) {
    const result = AppSettingsSchema.safeParse(doc);
    if (result.success) return { settings: result.data, replaced, repairs };
    const dropped = new Map<string, Set<number>>();
    let changed = false;
    for (const issue of result.error.issues) {
      const path = issue.path.map(String);
      replaced.push(`replaced ${path.join('.')} (${issue.message}) with default`);
      repairs.push(repairOf(doc, path, issue.message, origins));
      changed = applyIssue(doc, path, dropped) || changed;
    }
    dropFlagged(doc, dropped, origins);
    if (!changed) break;
  }
  replaced.push('stored document could not be repaired; using defaults');
  repairs.push({ kind: 'unreadable', message: 'stored document could not be repaired; using defaults' });
  return { settings: defaultSettings(), replaced, repairs };
}

/**
 * Removes the field one schema issue points at, so its default applies on the next round.
 * Instance-list entries are only collected in `dropped`. Returns whether `doc` changed.
 */
function applyIssue(doc: Json, path: string[], dropped: Map<string, Set<number>>): boolean {
  const [top, second] = path;
  if (top === undefined) return false;
  if (top === 'general' && second !== undefined && isRecord(doc.general)) {
    return delete doc.general[second];
  }
  const entry = instanceAt(path);
  if (entry !== undefined) {
    const set = dropped.get(entry.list) ?? new Set<number>();
    set.add(entry.index);
    dropped.set(entry.list, set);
    return true;
  }
  if (top in doc) {
    delete doc[top];
    return true;
  }
  return false;
}

/** Drops the flagged entries of each instance list in one pass, so the indexes stay valid. */
function dropFlagged(doc: Json, dropped: Map<string, Set<number>>, origins: Map<string, number[]>): void {
  for (const [list, indexes] of dropped) {
    const items = doc[list];
    if (!Array.isArray(items)) continue;
    const was = origins.get(list) ?? items.map((_, i) => i);
    origins.set(list, was.filter((_, i) => !indexes.has(i)));
    doc[list] = items.filter((_, i) => !indexes.has(i));
  }
}

export function parseEnvBool(v: string | undefined): boolean | undefined {
  if (v === undefined) return undefined;
  const s = v.trim().toLowerCase();
  if (['true', '1', 'on', 'yes'].includes(s)) return true;
  if (['false', '0', 'off', 'no'].includes(s)) return false;
  return undefined;
}

export interface EnvRejection { env: string; value: string; message: string }

/** An env value as its field's schema takes it: a boolean, a number, a list, else the text; undefined for a boolean it cannot read. */
function envValue(inner: unknown, raw: string): unknown {
  if (inner instanceof z.ZodBoolean) return parseEnvBool(raw);
  if (inner instanceof z.ZodNumber) return raw.trim() === '' ? Number.NaN : Number(raw);
  if (inner instanceof z.ZodArray) return raw.split(',').map((item) => item.trim()).filter((item) => item !== '');
  return raw;
}

/**
 * Like settingsFromEnv, plus every AIM_* value that was dropped and why (`rejected`), and every
 * one that was taken in a way worth saying (`accepted`: a list left empty seeds an empty list, which
 * turns its setting off), for the worker to log. Each value is checked with its field's own schema;
 * a list (`AIM_INBOX_EVENTS`) is comma-separated, and one bad item rejects the whole value.
 */
export function settingsFromEnvReport(env: NodeJS.ProcessEnv): {
  values: Partial<GeneralSettings>;
  rejected: EnvRejection[];
  accepted: EnvRejection[];
} {
  const values: Record<string, unknown> = {};
  const rejected: EnvRejection[] = [];
  const accepted: EnvRejection[] = [];
  for (const [key, field] of Object.entries(GeneralSettingsSchema.shape)) {
    const name = `AIM_${key.toUpperCase()}`;
    const raw = env[name];
    if (raw === undefined) continue;
    const value = envValue(field.def.innerType, raw);
    if (value === undefined) {
      rejected.push({ env: name, value: raw, message: 'Expected true/false, 1/0, on/off or yes/no' });
      continue;
    }
    const result = field.safeParse(value);
    if (!result.success) {
      rejected.push({ env: name, value: raw, message: result.error.issues[0]?.message ?? 'Invalid value' });
      continue;
    }
    values[key] = result.data;
    if (Array.isArray(value) && value.length === 0) accepted.push({ env: name, value: raw, message: 'accepted as an empty list (off)' });
  }
  return { values: values as Partial<GeneralSettings>, rejected, accepted };
}

/** AIM_<KEY_UPPER> seed values; anything its field schema rejects is dropped. */
export function settingsFromEnv(env: NodeJS.ProcessEnv): Partial<GeneralSettings> {
  return settingsFromEnvReport(env).values;
}

export function parseExtensions(s: string): Set<string> {
  return new Set(
    s.split(/[\s,]+/).map((e) => e.trim().replace(/^\./, '').toLowerCase()).filter((e) => e.length > 0),
  );
}

/**
 * The types of the current default list that `list` (a comma-separated extensions setting) leaves
 * out, in the default's order; Settings offers to add them.
 */
export function missingDefaultExtensions(list: string): string[] {
  const have = parseExtensions(list);
  return [...parseExtensions(DEFAULT_EXTENSIONS)].filter((e) => !have.has(e));
}
