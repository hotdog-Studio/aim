import { z } from 'zod';
import { CardRulesSchema, trimRules } from './rules.ts';
import type { CardRules, PresentInstances } from './rules.ts';
import { copyLeftOut, leftOutPaths, stripLeftOut } from './secrets.ts';
import type { JsonSchema } from './secrets.ts';
import { AppSettingsSchema, GeneralSettingsSchema } from './settings.ts';
import type { AppSettings, ExporterInstance, GeneralSettings, NotifierInstance, SourceInstance, TransformInstance } from './settings.ts';
import { isRecord } from './util.ts';

/**
 * The format number a settings file carries. A file with a larger one was made by a newer AIM and is refused; a change that an
 * older AIM could not read is a new number.
 */
export const SETTINGS_FILE_FORMAT = 1;

const KIND = 'aim-settings';
const NOT_A_FILE = 'This is not an AIM settings file';
const TOO_NEW = 'This file was made by a newer AIM; update this one first';

/**
 * What the file says about itself, readable without the password. Strict: the lock's check covers the head as it stands, so a key
 * this AIM does not know is not something to pass over.
 */
export const SettingsFileHeadSchema = z.strictObject({
  kind: z.literal(KIND),
  format: z.number().int().min(1),
  aim_version: z.string(),
  platform: z.enum(['win32', 'linux', 'darwin']),
  packaging: z.enum(['desktop', 'server']),
  saved_at: z.iso.datetime({ offset: true }),
  secrets: z.boolean(),
});

/** What is set on one card, with the facts the list and a new row need (the clock offset and the after-import rule travel inside `rules`). */
export const SettingsFileCardSchema = z.object({
  id: z.string().min(1),
  nickname: z.string().max(80).nullable(),
  ignored: z.boolean(),
  rules: CardRulesSchema.nullable(),
  label: z.string().nullable(),
  vendor: z.string().nullable(),
  model: z.string().nullable(),
  fstype: z.string().nullable(),
  size: z.number().nullable(),
});

/**
 * The content. `left_out` holds, for each instance id, the dotted paths of the secret fields removed from it: names, never values.
 */
export const SettingsFileBodySchema = z.object({
  settings: AppSettingsSchema,
  left_out: z.record(z.string(), z.array(z.string())),
  cards: z.array(SettingsFileCardSchema),
});

/** The content sealed with a password (base64 parts); core reads only the shape, the lock itself is the web server's. */
export const SettingsFileLockSchema = z.strictObject({
  kdf: z.literal('scrypt'),
  salt: z.string(),
  iv: z.string(),
  tag: z.string(),
  data: z.string(),
});

export const SettingsFileSchema = z.union([
  z.strictObject({ head: SettingsFileHeadSchema, body: SettingsFileBodySchema }),
  z.strictObject({ head: SettingsFileHeadSchema, locked: SettingsFileLockSchema }),
]);

export type SettingsFileHead = z.infer<typeof SettingsFileHeadSchema>;
export type SettingsFileCard = z.infer<typeof SettingsFileCardSchema>;
export type SettingsFileBody = z.infer<typeof SettingsFileBodySchema>;
export type SettingsFileLock = z.infer<typeof SettingsFileLockSchema>;
export type SettingsFile = z.infer<typeof SettingsFileSchema>;

export type ReadSettingsFile = { ok: true; file: SettingsFile; head: unknown } | { ok: false; problem: string };

const refused = (problem: string): ReadSettingsFile => ({ ok: false, problem });

/**
 * A settings file from its text. `head` is the head exactly as parsed from the JSON, before any schema default, for the lock's
 * check to cover. A format above this AIM's is told apart before the shape is judged: a newer file may well have another shape.
 */
export function readSettingsFile(text: string): ReadSettingsFile {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return refused(NOT_A_FILE);
  }
  const head = isRecord(json) ? json.head : undefined;
  if (!isRecord(head) || head.kind !== KIND) return refused(NOT_A_FILE);
  if (typeof head.format === 'number' && head.format > SETTINGS_FILE_FORMAT) return refused(TOO_NEW);
  const parsed = SettingsFileSchema.safeParse(json);
  return parsed.success ? { ok: true, file: parsed.data, head } : refused(NOT_A_FILE);
}

// ── The marks a load shows ───────────────────────────────────────────────────

export type ItemList = 'exporters' | 'transforms' | 'notifiers' | 'sources';
const LISTS: readonly ItemList[] = ['exporters', 'transforms', 'notifiers', 'sources'];

type Item = ExporterInstance | TransformInstance | NotifierInstance | SourceInstance;
type ItemMarkName = 'new' | 'replaces' | 'same' | 'not_on_system';

/** One item of a file as the list shows it. */
export interface ItemMark {
  /** `itemKey(list, id)`. */
  key: string;
  list: ItemList;
  id: string;
  type: string;
  name: string;
  mark: ItemMarkName;
  /** Another item of the same list here has this name under another id. Set on every mark but `replaces` (so also on `same` and `not_on_system`); the list shows it for a new item. */
  sameName: boolean;
  /** A new item whose id is used here by an item of another type or in another list: it comes in under a new id. */
  idTaken: boolean;
}

export const itemKey = (list: ItemList, id: string): string => `${list}:${id}`;

const definedKeys = (record: Record<string, unknown>): string[] => Object.keys(record).filter((key) => record[key] !== undefined);

/** Structural equality of parsed JSON: an object's key order does not matter, and a key holding `undefined` is a key not there. */
function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  }
  if (isRecord(a) && isRecord(b)) {
    const keys = definedKeys(a);
    return keys.length === definedKeys(b).length && keys.every((key) => deepEqual(a[key], b[key]));
  }
  return false;
}

/**
 * What "the same" compares: every value of the item but its place (`order`), the config without the fields a file without secrets leaves
 * out (secret ones and those marked `omit_from_file`) when `schema` is given: such a file is compared with what is here without them.
 */
function comparable(item: Item, schema: JsonSchema | undefined): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...item };
  delete copy.order;
  if (schema !== undefined) copy.config = stripLeftOut(item.config, schema);
  return copy;
}

function markOf(item: Item, match: Item | undefined, schema: JsonSchema | undefined, secrets: boolean): ItemMarkName {
  if (schema === undefined) return 'not_on_system';
  if (match === undefined) return 'new';
  const strip = secrets ? undefined : schema;
  return deepEqual(comparable(item, strip), comparable(match, strip)) ? 'same' : 'replaces';
}

function markItem(
  list: ItemList,
  item: Item,
  here: AppSettings,
  secrets: boolean,
  schemaOf: (list: ItemList, type: string) => JsonSchema | undefined,
): ItemMark {
  const hereList: readonly Item[] = here[list];
  const match = hereList.find((other) => other.id === item.id && other.type === item.type);
  const mark = markOf(item, match, schemaOf(list, item.type), secrets);
  return {
    key: itemKey(list, item.id),
    list,
    id: item.id,
    type: item.type,
    name: item.name,
    mark,
    sameName: mark !== 'replaces' && hereList.some((other) => other.name === item.name && other.id !== item.id),
    idTaken: mark === 'new' && LISTS.some((other) => here[other].some((used) => used.id === item.id)),
  };
}

/**
 * The mark of every item of a file, list by list in the file's order. A file item matches one here when the list, the id and the type
 * are all the same. `schemaOf` gives the config schema of a type on this system, or undefined for a type it has not: `not_on_system`.
 * A file with secrets is compared value for value; one without leaves the secret fields (by the type's schema) out of both sides. An
 * item's place in its list is never compared.
 */
export function markItems(
  file: { settings: AppSettings; secrets: boolean },
  here: AppSettings,
  schemaOf: (list: ItemList, type: string) => JsonSchema | undefined,
): ItemMark[] {
  return LISTS.flatMap((list) => {
    const items: readonly Item[] = file.settings[list];
    return items.map((item) => markItem(list, item, here, file.secrets, schemaOf));
  });
}

const GENERAL_KEYS = Object.keys(GeneralSettingsSchema.shape) as Array<keyof GeneralSettings>;

/** The general settings as one item: `replaces` with the keys whose values would change (in the schema's order), else `same`. */
export function markGeneral(file: GeneralSettings, here: GeneralSettings): { mark: 'replaces' | 'same'; changes: Array<keyof GeneralSettings> } {
  const changes = GENERAL_KEYS.filter((key) => !deepEqual(file[key], here[key]));
  return { mark: changes.length === 0 ? 'same' : 'replaces', changes };
}

/** What this machine holds of a card that a file also sets. */
export interface HereCard {
  id: string;
  nickname: string | null;
  ignored: boolean;
  rules: CardRules | null;
}

export interface CardMark {
  id: string;
  mark: 'new' | 'replaces' | 'same';
}

/** The mark of each card of a file, in the file's order. A card matches by its id; it is the same when its nickname, ignored flag and rules (none and empty alike) are. */
export function markCards(file: readonly SettingsFileCard[], here: readonly HereCard[]): CardMark[] {
  const known = new Map(here.map((card) => [card.id, card]));
  return file.map((card) => {
    const mine = known.get(card.id);
    if (mine === undefined) return { id: card.id, mark: 'new' };
    const same = card.nickname === mine.nickname && card.ignored === mine.ignored && deepEqual(card.rules ?? {}, mine.rules ?? {});
    return { id: card.id, mark: same ? 'same' : 'replaces' };
  });
}

// ── Applying the ticked items ────────────────────────────────────────────────

/** What the owner ticked: item keys (`itemKey(list, id)` of the file's id) and whether the general settings come in too. */
export interface MergeChoice {
  items: string[];
  general: boolean;
}

export interface MergeOptions {
  /** As `markItems` takes it. An item whose type it does not describe never comes in. */
  schemaOf: (list: ItemList, type: string) => JsonSchema | undefined;
  /** Keys of ticked items, new or replacing, that come in switched off (their folder is not on this machine). */
  switchOff: ReadonlySet<string>;
  /** Item key → dotted secret path → the value typed for it, for a new item from a file without secrets. */
  keys: Record<string, Record<string, string>>;
  /** A new id for an item of this type; asked again when the id it gives is used. */
  newId: (type: string) => string;
}

/** How many ids `newId` is asked for before one that is unused is given up on. */
const ID_TRIES = 100;

interface MergeContext {
  file: SettingsFileBody & { secrets: boolean };
  ticked: ReadonlySet<string>;
  opts: MergeOptions;
  /** The ids of every list here before the merge: a new item with one of these comes in under a new id. */
  hereIds: ReadonlySet<string>;
  /** Every id here, in the file or made so far: a new id may not be one of them. */
  used: Set<string>;
  ids: Record<string, string>;
}

const sameItem = (a: Item, b: Item): boolean => a.id === b.id && a.type === b.type;

/** A new id from `newId` that nothing here, in the file or made before uses. */
function freshId(type: string, ctx: MergeContext): string {
  for (let tries = 0; tries < ID_TRIES; tries += 1) {
    const id = ctx.opts.newId(type);
    if (!ctx.used.has(id)) {
      ctx.used.add(id);
      return id;
    }
  }
  throw new Error(`No unused id was found for an item of type "${type}"`);
}

/** `value` set at `path` in `config`, making the records on the way where there are none. */
function setAt(config: Record<string, unknown>, path: readonly string[], value: string): void {
  let node = config;
  for (const seg of path.slice(0, -1)) {
    const next = node[seg];
    if (isRecord(next)) {
      node = next;
    } else {
      node[seg] = {};
      node = node[seg] as Record<string, unknown>;
    }
  }
  const last = path.at(-1);
  if (last !== undefined) node[last] = value;
}

/** `config` with each typed key set at its path, for the paths a file without secrets leaves out that are single fields of the type's schema (no list or record). */
function withTypedKeys(config: Record<string, unknown>, typed: Record<string, string> | undefined, schema: JsonSchema): Record<string, unknown> {
  const copy = structuredClone(config);
  if (typed === undefined) return copy;
  for (const path of leftOutPaths(schema)) {
    const dotted = path.join('.');
    const value = Object.hasOwn(typed, dotted) ? typed[dotted] : undefined;
    if (value !== undefined && value !== '' && path.length > 0 && !path.includes('*')) setAt(copy, path, value);
  }
  return copy;
}

const isRanked = (list: ItemList): boolean => list === 'exporters' || list === 'transforms';

/** A file item that is ticked and whose type this system describes, with that schema. */
interface Picked<T> {
  item: T;
  schema: JsonSchema;
}

function replacing<T extends Item>(list: ItemList, here: T, picked: Picked<T>, ctx: MergeContext): T {
  const { item, schema } = picked;
  const config = ctx.file.secrets ? structuredClone(item.config) : copyLeftOut(here.config, item.config, schema);
  const place = 'order' in here ? { order: here.order } : {};
  const enabled = ctx.opts.switchOff.has(itemKey(list, item.id)) ? false : item.enabled;
  return { ...structuredClone(item), ...place, enabled, config };
}

function adding<T extends Item>(list: ItemList, picked: Picked<T>, order: number, ctx: MergeContext): T {
  const { item, schema } = picked;
  const key = itemKey(list, item.id);
  const id = ctx.hereIds.has(item.id) ? freshId(item.type, ctx) : item.id;
  if (id !== item.id) ctx.ids[item.id] = id;
  const config = ctx.file.secrets ? structuredClone(item.config) : withTypedKeys(item.config, ctx.opts.keys[key], schema);
  const place = isRanked(list) ? { order } : {};
  return { ...structuredClone(item), id, enabled: ctx.opts.switchOff.has(key) ? false : item.enabled, ...place, config };
}

function mergeList<T extends Item>(list: ItemList, here: readonly T[], file: readonly T[], ctx: MergeContext): T[] {
  const picked = file.flatMap((item): Array<Picked<T>> => {
    const schema = ctx.opts.schemaOf(list, item.type);
    return ctx.ticked.has(itemKey(list, item.id)) && schema !== undefined ? [{ item, schema }] : [];
  });
  const kept = here.map((item) => {
    const match = picked.find((other) => sameItem(other.item, item));
    return match === undefined ? item : replacing(list, item, match, ctx);
  });
  const nextOrder = here.reduce((max, item) => ('order' in item ? Math.max(max, item.order + 1) : max), 0);
  const added = picked.filter(({ item }) => !here.some((other) => sameItem(other, item))).map((one, i) => adding(list, one, nextOrder + i, ctx));
  return [...kept, ...added];
}

const everyId = (settings: AppSettings): string[] => LISTS.flatMap((list) => settings[list].map((item) => item.id));

/**
 * The settings as they will be after a load: `here` with the ticked items of `file` merged in, and the ids that changed (file id → new
 * id). A replacing item (same list, id and type) keeps its place here and takes the rest from the file; from a file without secrets it
 * keeps this machine's secret fields. A ticked item, new or replacing, comes in switched off when `switchOff` holds its key. A new item goes after its
 * list's own, in the file's order; one whose id is used here by another item gets `newId(type)`. Typed keys go on new items from a file without secrets only. Everything not ticked is
 * left as it is. The result is parsed, so a duplicate id throws an `Error` whose message is the first issue's path and message.
 */
export function mergeSettings(
  here: AppSettings,
  file: SettingsFileBody & { secrets: boolean },
  choice: MergeChoice,
  opts: MergeOptions,
): { settings: AppSettings; ids: Record<string, string> } {
  // No prototype: an id from a file such as `__proto__` is a key like any other, never the object's own prototype.
  const ids: Record<string, string> = Object.create(null) as Record<string, string>;
  const ctx: MergeContext = {
    file,
    ticked: new Set(choice.items),
    opts,
    hereIds: new Set(everyId(here)),
    used: new Set([...everyId(here), ...everyId(file.settings)]),
    ids,
  };
  const merged = {
    ...here,
    general: choice.general ? structuredClone(file.settings.general) : here.general,
    exporters: mergeList('exporters', here.exporters, file.settings.exporters, ctx),
    transforms: mergeList('transforms', here.transforms, file.settings.transforms, ctx),
    notifiers: mergeList('notifiers', here.notifiers, file.settings.notifiers, ctx),
    sources: mergeList('sources', here.sources, file.settings.sources, ctx),
  };
  const parsed = AppSettingsSchema.safeParse(merged);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(issue === undefined ? 'The settings do not read' : `${issue.path.join('.')}: ${issue.message}`);
  }
  return { settings: parsed.data, ids };
}

/** `rules` with each name in its lists and each key of its overrides replaced by its entry in `ids`, where it has one. */
function renamed(rules: CardRules, ids: Record<string, string>): CardRules {
  const newName = (name: string): string => (Object.hasOwn(ids, name) ? (ids[name] ?? name) : name);
  const out: CardRules = { ...rules };
  if (rules.exporters !== undefined) out.exporters = rules.exporters.map((name) => newName(name));
  if (rules.transforms !== undefined) out.transforms = rules.transforms.map((name) => newName(name));
  if (rules.exporter_overrides !== undefined) {
    out.exporter_overrides = Object.fromEntries(Object.entries(rules.exporter_overrides).map(([name, override]) => [newName(name), override]));
  }
  return out;
}

/**
 * The ticked cards (by id), in the file's order, each with its rules following the ids that changed and then trimmed to `present`, the
 * instances of the document after the merge. `taken` names what the trimming took out. The card's own fields stay as the file has them.
 */
export function cardsToWrite(
  cards: readonly SettingsFileCard[],
  ticked: readonly string[],
  present: PresentInstances,
  ids: Record<string, string>,
): Array<{ card: SettingsFileCard; taken: string[] }> {
  const wanted = new Set(ticked);
  return cards
    .filter((card) => wanted.has(card.id))
    .map((card) => {
      if (card.rules === null) return { card, taken: [] };
      const { rules, taken } = trimRules(renamed(card.rules, ids), present);
      return { card: { ...card, rules }, taken };
    });
}

// ── What a file's item does to files, and where it points ───────────────────

/** What an after-import rule does that a person did not ask for by loading a file: it takes the files away from where they were imported from. */
export type RemovingAfterImport = 'move' | 'delete';

/** `value` when it is the after-import rule `move` or `delete`; `keep`, no rule and anything else are undefined. */
export function removingAfterImport(value: unknown): RemovingAfterImport | undefined {
  return value === 'move' || value === 'delete' ? value : undefined;
}

/**
 * What the item of a file does to its files after an import, when it takes them away: a source's `after_import` setting (a drop folder's).
 * Only a source has one, and a file item that is not a source has none whatever its config holds.
 */
export function itemRemovesFiles(list: ItemList, config: Record<string, unknown>): RemovingAfterImport | undefined {
  return list === 'sources' ? removingAfterImport(config['after_import']) : undefined;
}

/** The segment standing for every element of a list in a path through a schema. */
const EACH = '*';
const BRANCHES = ['anyOf', 'oneOf', 'allOf'] as const;

/** The schema's paths (segments, `*` for each element of a list) to every string it marks `widget: 'dir'` or `'file'`: a folder or a file on the machine. */
function fileFieldPaths(node: unknown, at: string[] = []): string[][] {
  if (!isRecord(node)) return [];
  if (node['widget'] === 'dir' || node['widget'] === 'file') return [at];
  const props = node['properties'];
  const ofProps = isRecord(props) ? Object.entries(props).flatMap(([key, sub]) => fileFieldPaths(sub, [...at, key])) : [];
  const ofBranches = BRANCHES.flatMap((branch) => {
    const list = node[branch];
    return Array.isArray(list) ? list.flatMap((sub) => fileFieldPaths(sub, at)) : [];
  });
  const ofItems = node['items'] === undefined ? [] : fileFieldPaths(node['items'], [...at, EACH]);
  return [...ofProps, ...ofBranches, ...ofItems];
}

/** The values at `segments` in `value`, each with its dotted field (a list's elements by index). */
function valuesAt(value: unknown, segments: readonly string[], field: readonly string[] = []): Array<{ field: string; value: unknown }> {
  const [seg, ...rest] = segments;
  if (seg === undefined) return [{ field: field.join('.'), value }];
  if (seg === EACH) return Array.isArray(value) ? value.flatMap((v, i) => valuesAt(v, rest, [...field, String(i)])) : [];
  return isRecord(value) && Object.hasOwn(value, seg) ? valuesAt(value[seg], rest, [...field, seg]) : [];
}

/** Every folder or file field of `config` (the fields `schema` marks `widget: 'dir'` or `'file'`) that is set, each with its dotted field and its value. */
export function fileFieldValues(config: Record<string, unknown>, schema: JsonSchema): Array<{ field: string; value: unknown }> {
  return fileFieldPaths(schema).flatMap((segments) => valuesAt(config, segments));
}

/**
 * Whether a folder or file value may reach another machine. A list that names the shares would miss a spelling (the device namespace has
 * many), so this is the other way round: a value (trimmed) that starts with two separators, \\ or // or any mix of them, or with the
 * device prefix \??\ (either separator), counts, unless it is a drive path in the long form: \\?\C:\…, \\.\C:\… or \??\C:\…
 * (a letter and a colon, either separator), which is on this machine. Every other value (a drive path, a POSIX path, a relative one) is
 * not. The same on every platform: on Windows looking such a path up contacts the machine, and on Linux it is not a folder of this one
 * either. Pure string work.
 */
export function isNetworkPath(value: string): boolean {
  const text = value.trim();
  const long = /^[\\/]{2}[?.][\\/][A-Za-z]:/.test(text) || /^[\\/]\?\?[\\/][A-Za-z]:/.test(text);
  if (long) return false;
  return /^[\\/]{2}/.test(text) || /^[\\/]\?\?[\\/]/.test(text);
}

/** The values of the folder and file fields of `config` that are a network folder, each as the config has it. */
export function networkFolders(config: Record<string, unknown>, schema: JsonSchema): string[] {
  return fileFieldValues(config, schema).flatMap(({ value }) => (typeof value === 'string' && isNetworkPath(value) ? [value] : []));
}
