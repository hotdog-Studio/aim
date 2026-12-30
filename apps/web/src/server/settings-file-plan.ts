import type { Db } from '@aim/core/db';
import { HttpError } from '@aim/core/events';
import type { PluginDescription, PluginKind } from '@aim/core/plugins';
import type { PresentInstances } from '@aim/core/rules';
import { leftOutPaths, secretPaths } from '@aim/core/secrets';
import type { JsonSchema } from '@aim/core/secrets';
import { instanceId } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { cardsToWrite, itemKey, markItems, mergeSettings, networkFolders, readSettingsFile } from '@aim/core/settings-file';
import type { ItemList, ItemMark, MergeChoice, MergeOptions, SettingsFileBody, SettingsFileCard, SettingsFileHead } from '@aim/core/settings-file';
import { isRecord } from '@aim/core/util';
import type { FieldError } from '@aim/core/util';
import { GENERAL_KEY, missingReason, networkReason, trimmedLines } from '../lib/settings-file-notes.ts';
import { readStoredSettingsRow } from './queries.ts';
import { SettingsFileLockError, unlockBody } from './settings-lock.ts';
import { SLOW_TIMEOUT_MS, workerJson } from './worker-client.ts';

// ── Names of the lists ───────────────────────────────────────────────────────

export type Config = Record<string, unknown>;
export interface Instance {
  id: string;
  type: string;
  name: string;
  enabled: boolean;
  config: Config;
}
export type Typed = Record<string, Record<string, string>>;

export const LISTS: readonly ItemList[] = ['exporters', 'transforms', 'notifiers', 'sources'];
export const KIND_OF: Readonly<Record<ItemList, PluginKind>> = { exporters: 'exporter', transforms: 'transformer', notifiers: 'notifier', sources: 'source' };
/** What the tools report calls the kinds that can need a tool (a notifier needs none). */
export const NEED_KIND: Readonly<Partial<Record<ItemList, 'exporter' | 'transform' | 'source'>>> = { exporters: 'exporter', transforms: 'transform', sources: 'source' };

export const instancesOf = (settings: AppSettings, list: ItemList): readonly Instance[] => settings[list];

/** `settings` with each of its four lists replaced by what `change` makes of it. */
export function mapLists(settings: AppSettings, change: <T extends Instance>(list: ItemList, items: readonly T[]) => T[]): AppSettings {
  return {
    ...settings,
    exporters: change('exporters', settings.exporters),
    transforms: change('transforms', settings.transforms),
    notifiers: change('notifiers', settings.notifiers),
    sources: change('sources', settings.sources),
  };
}

export const comes = (mark: ItemMark['mark']): boolean => mark === 'new' || mark === 'replaces';

export const schemaFinder =
  (plugins: readonly PluginDescription[]) =>
  (list: ItemList, type: string): JsonSchema | undefined =>
    plugins.find((plugin) => plugin.kind === KIND_OF[list] && plugin.typeId === type)?.schema;

// ── Opening a file ───────────────────────────────────────────────────────────

export interface PluginsReply {
  plugins: PluginDescription[];
}

interface Opened {
  head: SettingsFileHead;
  body: SettingsFileBody;
  /** Whether the file holds the secrets: a locked file does, one that is not locked never does. */
  secrets: boolean;
}

/** The file's content: a locked file is opened with `password`. Refusals are 400s: `password`, `locked` (with the message) and `file` (with the message). */
export async function openFile(file: unknown, password: string | undefined): Promise<Opened> {
  const read = readSettingsFile(file === undefined ? '' : JSON.stringify(file));
  if (!read.ok) throw new HttpError(400, 'file', { message: read.problem });
  const { head } = read.file;
  // A file with its content in the open holds no keys, whatever its head says: only a lock carries them.
  if ('body' in read.file) return { head, body: read.file.body, secrets: false };
  if (password === undefined || password === '') throw new HttpError(400, 'password');
  try {
    return { head, body: await unlockBody(read.head, read.file.locked, password), secrets: true };
  } catch (e) {
    if (e instanceof SettingsFileLockError) throw new HttpError(400, 'locked', { message: e.message });
    throw e;
  }
}

/** What a read and an apply both work from. The server holds nothing between the two calls, so each builds this again. */
export interface Context {
  opened: Opened;
  schemaOf: (list: ItemList, type: string) => JsonSchema | undefined;
  /** The stored document, with its secrets: a merge copies from it. */
  here: AppSettings;
  revision: number;
}

export async function loadContext(db: Db, opened: Opened): Promise<Context> {
  const { plugins } = await workerJson<PluginsReply>('/plugins');
  const { settings, revision } = readStoredSettingsRow(db);
  return { opened, schemaOf: schemaFinder(plugins), here: settings, revision };
}

export const marksOf = (ctx: Context): ItemMark[] => markItems({ settings: ctx.opened.body.settings, secrets: ctx.opened.secrets }, ctx.here, ctx.schemaOf);

// ── The keys a list offers a box for ─────────────────────────────────────────

/** Whether the schema node holds one text value (a string, or a string or null). */
function isText(node: unknown): boolean {
  if (!isRecord(node)) return false;
  if (node['type'] === 'string') return true;
  const branches = node['anyOf'] ?? node['oneOf'];
  return Array.isArray(branches) && branches.some((branch) => isText(branch)) && branches.every((branch) => isText(branch) || (isRecord(branch) && branch['type'] === 'null'));
}

function nodeAt(schema: JsonSchema, path: readonly string[]): unknown {
  let node: unknown = schema;
  for (const seg of path) {
    const props = isRecord(node) ? node['properties'] : undefined;
    node = isRecord(props) && Object.hasOwn(props, seg) ? props[seg] : undefined;
  }
  return node;
}

/** The name a field goes by in a box: its schema title, else its last segment as words. */
export function labelOf(schema: JsonSchema, path: readonly string[]): string {
  const title = nodeAt(schema, path);
  if (isRecord(title) && typeof title['title'] === 'string') return title['title'];
  const text = (path.at(-1) ?? '').replaceAll('_', ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export interface KeyBox {
  path: string;
  label: string;
  /** The field is a password or key, so the box hides what is typed; a link or a name that only the file leaves out is shown, as the Settings page shows it. */
  masked: boolean;
}

/**
 * For a new item of a file without secrets: the left-out fields (secret ones, and those marked `omit_from_file`) that are one text value
 * get a box (`boxes`); the others (`unboxed`, as the file names them) are set on the Settings page after the load. A box is at a path
 * `mergeSettings` can set: a left-out path of the type's schema with no `*` in it.
 */
export function keysOf(ctx: Context, mark: ItemMark): { boxes: KeyBox[]; unboxed: string[] } {
  const none = { boxes: [], unboxed: [] };
  const schema = ctx.schemaOf(mark.list, mark.type);
  if (ctx.opened.secrets || mark.mark !== 'new' || schema === undefined) return none;
  const { left_out: all } = ctx.opened.body;
  const leftOut = Object.hasOwn(all, mark.id) ? (all[mark.id] ?? []) : [];
  const offered = new Map(leftOutPaths(schema).map((path) => [path.join('.'), path]));
  const secret = new Set(secretPaths(schema).map((path) => path.join('.')));
  const boxes: KeyBox[] = [];
  const unboxed: string[] = [];
  for (const dotted of leftOut) {
    const path = offered.get(dotted);
    if (path === undefined) continue;
    if (path.length > 0 && !path.includes('*') && isText(nodeAt(schema, path))) boxes.push({ path: dotted, label: labelOf(schema, path), masked: secret.has(dotted) });
    else unboxed.push(dotted);
  }
  return { boxes, unboxed };
}

/** The typed keys that are for a box the list offered, and nothing else. */
export function offeredKeys(ctx: Context, marks: readonly ItemMark[], typed: Typed): Typed {
  const out: Typed = {};
  for (const mark of marks) {
    const mine = Object.hasOwn(typed, mark.key) ? typed[mark.key] : undefined;
    if (mine === undefined) continue;
    const boxes = keysOf(ctx, mark).boxes.map((box) => box.path);
    out[mark.key] = Object.fromEntries(boxes.filter((path) => Object.hasOwn(mine, path)).map((path) => [path, mine[path] ?? '']));
  }
  return out;
}

// ── The document as it would be ──────────────────────────────────────────────

/** A merge the file's items do not fit (a duplicate id, say). */
export class MergeRefusedError extends Error {}

/** What a merge made: the document, the new ids (file id → id here), and per ticked item that comes in switched off the reasons. */
export interface Plan {
  settings: AppSettings;
  ids: Record<string, string>;
  /** File item key → why it comes in switched off, one line per folder or file: not on this machine, or a network folder that was not looked for. */
  off: Map<string, string[]>;
}

interface Missing {
  list: ItemList;
  id: string;
  field: string;
  path: string;
}

/**
 * The key of the file item that the merged item `id` of `list` came from, when that item is ticked: a replacing item keeps its id, a
 * new one may have been given another (`ids`). An item that was here before keeps its own id, which a renamed file item had too.
 */
function fileKeyOf(file: AppSettings, ticked: ReadonlySet<string>, ids: Record<string, string>, list: ItemList, id: string): string | undefined {
  if (Object.hasOwn(ids, id)) return undefined;
  const fileId = Object.entries(ids).find(([, made]) => made === id)?.[0] ?? id;
  const key = itemKey(list, fileId);
  return ticked.has(key) && instancesOf(file, list).some((item) => item.id === fileId) ? key : undefined;
}

/** `mergeSettings`, with a file the merge does not fit (a duplicate id, say) told apart from a failure of anything else. */
function mergeOrRefuse(ctx: Context, choice: MergeChoice, options: MergeOptions): ReturnType<typeof mergeSettings> {
  try {
    return mergeSettings(ctx.here, { ...ctx.opened.body, secrets: ctx.opened.secrets }, choice, options);
  } catch (e) {
    throw new MergeRefusedError(e instanceof Error ? e.message : 'The file does not fit the settings here');
  }
}

/** The ticked items of the file that name a network folder, each with the values: such an item comes in switched off and is never looked up. */
function networkItems(ctx: Context, ticked: ReadonlySet<string>): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const list of LISTS) {
    for (const item of instancesOf(ctx.opened.body.settings, list)) {
      const key = itemKey(list, item.id);
      const schema = ctx.schemaOf(list, item.type);
      const folders = ticked.has(key) && schema !== undefined ? networkFolders(item.config, schema) : [];
      if (folders.length > 0) found.set(key, folders);
    }
  }
  return found;
}

/** The ticked items of the file as they stand in the merged document (a new item may have another id): the only ones the worker looks at. */
function loadedItems(file: AppSettings, ticked: ReadonlySet<string>, ids: Record<string, string>): Array<{ list: ItemList; id: string }> {
  return LISTS.flatMap((list) =>
    instancesOf(file, list)
      .filter((item) => ticked.has(itemKey(list, item.id)))
      .map((item) => ({ list, id: Object.hasOwn(ids, item.id) ? (ids[item.id] ?? item.id) : item.id })),
  );
}

/**
 * The document with the ticked items merged in. A ticked item that names a network folder comes in switched off before anything else is
 * asked, and nothing looks the folder up (looking contacts that machine, with this person's sign-in). The worker says which folders and
 * files of the loaded items are not on this machine (one call, about those items alone); each ticked item that has one comes in switched
 * off too (`mergeSettings` does it, new or replacing).
 */
export async function planMerge(ctx: Context, choice: MergeChoice, keys: Typed): Promise<Plan> {
  const file = ctx.opened.body.settings;
  const options = (switchOff: ReadonlySet<string>): MergeOptions => ({ schemaOf: ctx.schemaOf, switchOff, keys, newId: (type) => instanceId(type) });
  const ticked = new Set(choice.items);
  const network = networkItems(ctx, ticked);
  const probe = mergeOrRefuse(ctx, choice, options(new Set(network.keys())));
  const { missing } = await workerJson<{ missing: Missing[] }>('/settings/missing-paths', {
    method: 'POST',
    body: JSON.stringify({ settings: probe.settings, only: loadedItems(file, ticked, probe.ids) }),
    timeoutMs: SLOW_TIMEOUT_MS,
  });
  const off = new Map<string, string[]>();
  const because = (key: string, reason: string): void => {
    off.set(key, [...(off.get(key) ?? []), reason]);
  };
  for (const one of missing) {
    const key = fileKeyOf(file, ticked, probe.ids, one.list, one.id);
    if (key !== undefined) because(key, missingReason(one.path));
  }
  for (const [key, folders] of network) for (const folder of folders) because(key, networkReason(folder));
  const merged = mergeOrRefuse(ctx, choice, options(new Set(off.keys())));
  return { settings: merged.settings, ids: merged.ids, off };
}

/** Each error of the worker's check on the file item it is about (by its path), the rest apart. */
interface Blamed {
  /** File item key → the errors, each with the part of its path after `<list>.<index>.`. */
  byItem: Map<string, Array<{ rest: string; message: string }>>;
  loose: FieldError[];
}

const GENERAL_ERROR = /^general(?:\.(.*))?$/;
const ITEM_ERROR = /^(exporters|transforms|notifiers|sources)\.(\d+)(?:\.(.*))?$/;

/** The instance an error's path points into (`exporters.2.config.api_key`), and the rest of the path after `exporters.2.`. */
function itemAt(settings: AppSettings, path: string): { list: ItemList; item: Instance; rest: string } | undefined {
  const found = ITEM_ERROR.exec(path);
  const list = found?.[1] as ItemList | undefined;
  const item = list === undefined ? undefined : instancesOf(settings, list)[Number(found?.[2])];
  return list === undefined || item === undefined ? undefined : { list, item, rest: found?.[3] ?? '' };
}

/**
 * Each error of the worker's check on the file item it is about, put on its key. An error on a general setting goes on `general` when
 * the file's general settings are in the document (`general`), and is loose when they are not: then it is this machine's own.
 */
export function blame(errors: readonly FieldError[], ctx: Context, plan: Plan, ticked: ReadonlySet<string>, general: boolean): Blamed {
  const blamed: Blamed = { byItem: new Map(), loose: [] };
  const put = (key: string, rest: string, message: string): void => {
    blamed.byItem.set(key, [...(blamed.byItem.get(key) ?? []), { rest, message }]);
  };
  for (const error of errors) {
    const onGeneral = GENERAL_ERROR.exec(error.path);
    const target = itemAt(plan.settings, error.path);
    const key = target === undefined ? undefined : fileKeyOf(ctx.opened.body.settings, ticked, plan.ids, target.list, target.item.id);
    if (general && onGeneral !== null) put(GENERAL_KEY, onGeneral[1] ?? '', error.message);
    else if (target === undefined || key === undefined) blamed.loose.push(error);
    else put(key, target.rest, error.message);
  }
  return blamed;
}

/** The file items that are not ticked and whose id an item here has already: a card of the file that names that id meant the file's item, not this machine's. */
export const unclaimed = (marks: readonly ItemMark[], ticked: ReadonlySet<string>): ItemMark[] => marks.filter((mark) => mark.idTaken && !ticked.has(mark.key));

/** The destinations and transforms a card's rules may keep: those of `settings`, but for an id that an item of the file (`hidden`) meant, which is not coming in. */
export function presentOf(settings: AppSettings, hidden: readonly ItemMark[] = []): PresentInstances {
  const ids = (list: 'exporters' | 'transforms'): Set<string> => new Set(settings[list].map((item) => item.id).filter((id) => !hidden.some((mark) => mark.list === list && mark.id === id)));
  return { exporters: ids('exporters'), transforms: ids('transforms') };
}

export interface ImportAnswer {
  written: boolean;
  cards: Array<{ id: string; errors: FieldError[] }>;
}

export type CardToWrite = ReturnType<typeof cardsToWrite>[number];

/** The cards through the worker's trial against `settings`: nothing is written. */
export async function trialCards(cards: readonly CardToWrite[], settings: AppSettings): Promise<ImportAnswer['cards']> {
  if (cards.length === 0) return [];
  const answer = await workerJson<ImportAnswer>('/volumes/import', {
    method: 'POST',
    body: JSON.stringify({ cards: cards.map((one) => one.card), settings, trial: true }),
    timeoutMs: SLOW_TIMEOUT_MS,
  });
  return answer.cards;
}

export const unboxedNote = (path: string): string => `${path} is not in the file; set it on the Settings page`;

/** What a card's trimming says: the names its rules no longer use, and what follows when that leaves it no destination. */
export function trimNotes(ctx: Context, original: SettingsFileCard, written: CardToWrite): string[] {
  if (written.taken.length === 0) return [];
  const nameOf = (id: string): string => LISTS.flatMap((list) => instancesOf(ctx.opened.body.settings, list)).find((item) => item.id === id)?.name ?? id;
  const names = written.taken.map((id) => nameOf(id));
  const emptied = (original.rules?.exporters ?? []).length > 0 && (written.card.rules?.exporters ?? []).length === 0;
  return trimmedLines(names, emptied);
}
