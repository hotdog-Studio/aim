import { z } from 'zod';
import type { Db } from '@aim/core/db';
import { HttpError } from '@aim/core/events';
import type { ToolView } from '@aim/core/events';
import { currentPlatform, isDesktop } from '@aim/core/platform';
import type { PluginDescription, PluginKind } from '@aim/core/plugins';
import { parseRules } from '@aim/core/rules';
import type { PresentInstances } from '@aim/core/rules';
import { secretPaths, stripSecrets } from '@aim/core/secrets';
import type { JsonSchema } from '@aim/core/secrets';
import { instanceId } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { SETTINGS_FILE_FORMAT, cardsToWrite, itemKey, markCards, markGeneral, markItems, mergeSettings, readSettingsFile } from '@aim/core/settings-file';
import type { CardMark, ItemList, ItemMark, MergeChoice, MergeOptions, SettingsFile, SettingsFileBody, SettingsFileCard, SettingsFileHead } from '@aim/core/settings-file';
import { isRecord } from '@aim/core/util';
import type { FieldError } from '@aim/core/util';
import { needsNotes } from '../lib/tools.ts';
import { PasswordSchema } from './auth.ts';
import { settingsHealth } from './dashboard.ts';
import { readStoredSettingsRow } from './queries.ts';
import { declaredOnly, persistSettings, validateDocument } from './settings.ts';
import { SettingsFileLockError, lockBody, unlockBody } from './settings-lock.ts';
import { SLOW_TIMEOUT_MS, WorkerDownError, workerJson } from './worker-client.ts';

// ── What the routes take ─────────────────────────────────────────────────────

/** The password's rule is the login's (`PasswordSchema`); a file's lock has no weaker one. */
const SHORT_PASSWORD = 'Use at least 8 characters';
const LockPasswordSchema = z.string().refine((password) => PasswordSchema.safeParse(password).success, SHORT_PASSWORD);

export const SettingsFileSaveBodySchema = z.discriminatedUnion('secrets', [
  z.object({ secrets: z.literal(false) }),
  z.object({ secrets: z.literal(true), password: LockPasswordSchema }),
]);
export type SettingsFileSaveBody = z.infer<typeof SettingsFileSaveBodySchema>;

export const SettingsFileReadBodySchema = z.object({ file: z.unknown(), password: z.string().optional() });

export const SettingsFileApplyBodySchema = z.object({
  file: z.unknown(),
  password: z.string().optional(),
  revision: z.number().int().min(0),
  ticked: z.object({ items: z.array(z.string()), general: z.boolean(), cards: z.array(z.string()) }),
  keys: z.record(z.string(), z.record(z.string(), z.string())),
});
export type SettingsFileApplyBody = z.infer<typeof SettingsFileApplyBodySchema>;

/** The largest body the read and the apply take: a settings file with its cards. */
export const SETTINGS_FILE_MAX_BYTES = 8 * 1024 * 1024;

// ── Names of the lists ───────────────────────────────────────────────────────

type Config = Record<string, unknown>;
interface Instance {
  id: string;
  type: string;
  name: string;
  enabled: boolean;
  config: Config;
}
type Typed = Record<string, Record<string, string>>;

const LISTS: readonly ItemList[] = ['exporters', 'transforms', 'notifiers', 'sources'];
const KIND_OF: Readonly<Record<ItemList, PluginKind>> = { exporters: 'exporter', transforms: 'transformer', notifiers: 'notifier', sources: 'source' };
/** What the tools report calls the kinds that can need a tool (a notifier needs none). */
const NEED_KIND: Readonly<Partial<Record<ItemList, 'exporter' | 'transform' | 'source'>>> = { exporters: 'exporter', transforms: 'transform', sources: 'source' };

const instancesOf = (settings: AppSettings, list: ItemList): readonly Instance[] => settings[list];

const comes = (mark: ItemMark['mark']): boolean => mark === 'new' || mark === 'replaces';

/** Text of a file that reaches the console: its shape cut down, so a line of the log is never what the file says. */
const plain = (text: string): string => text.replaceAll(/[^\w.+-]/g, '?').slice(0, 40);

// ── Saving ───────────────────────────────────────────────────────────────────

/** Whether `value` holds anything at `path` (`*` is every element or value): a field that was never set is not "left out". */
function holdsValue(value: unknown, path: readonly string[]): boolean {
  const [seg, ...rest] = path;
  if (seg === undefined) return filled(value);
  if (seg === '*') {
    return childrenOf(value).some((child) => holdsValue(child, rest));
  }
  return isRecord(value) && Object.hasOwn(value, seg) && holdsValue(value[seg], rest);
}

/** The elements of a list or the values of a record; nothing else has any. */
function childrenOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return isRecord(value) ? Object.values(value) : [];
}

function filled(value: unknown): boolean {
  if (typeof value === 'string') return value !== '';
  if (Array.isArray(value) || isRecord(value)) return childrenOf(value).some((child) => filled(child));
  return value !== undefined && value !== null;
}

const schemaFinder =
  (plugins: readonly PluginDescription[]) =>
  (list: ItemList, type: string): JsonSchema | undefined =>
    plugins.find((plugin) => plugin.kind === KIND_OF[list] && plugin.typeId === type)?.schema;

/**
 * The settings without a secret. A key the type's schema does not declare is dropped first (an older version of the type may have kept
 * one), then each secret field by the schema. An instance of a type this AIM does not describe is left out whole: nothing says which of
 * its fields are secret. `leftOut` names, per kept instance, the dotted paths of the secret fields that held a value; `omitted` the
 * instances left out, as "<name> (<type>)".
 */
function withoutSecrets(settings: AppSettings, plugins: readonly PluginDescription[]): { settings: AppSettings; leftOut: Record<string, string[]>; omitted: string[] } {
  const schemaOf = schemaFinder(plugins);
  const leftOut: Record<string, string[]> = {};
  const omitted: string[] = [];
  const strip = <T extends Instance>(list: ItemList, items: readonly T[]): T[] =>
    items.flatMap((item) => {
      const schema = schemaOf(list, item.type);
      if (schema === undefined) {
        omitted.push(`${item.name} (${item.type})`);
        return [];
      }
      const declared = declaredOnly(item.config, schema) as Config;
      const paths = secretPaths(schema).filter((path) => holdsValue(declared, path));
      if (paths.length > 0) leftOut[item.id] = paths.map((path) => path.join('.'));
      return [{ ...item, config: stripSecrets(declared, schema) }];
    });
  const stripped: AppSettings = {
    ...settings,
    exporters: strip('exporters', settings.exporters),
    transforms: strip('transforms', settings.transforms),
    notifiers: strip('notifiers', settings.notifiers),
    sources: strip('sources', settings.sources),
  };
  return { settings: stripped, leftOut, omitted };
}

interface VolumeRow {
  id: string;
  label: string | null;
  vendor: string | null;
  model: string | null;
  fstype: string | null;
  size: number | null;
  nickname: string | null;
  ignored: number | null;
  rules: string | null;
}

/** Every card of the database as the file holds one (the rules read; unreadable rules are none). */
function volumeCards(db: Db): SettingsFileCard[] {
  const rows = db.sqlite.prepare('SELECT id, label, vendor, model, fstype, size, nickname, ignored, rules FROM volumes ORDER BY id').all() as VolumeRow[];
  return rows.map((row) => ({
    id: row.id,
    nickname: row.nickname === '' ? null : row.nickname,
    ignored: row.ignored === 1,
    rules: parseRules(row.rules),
    label: row.label,
    vendor: row.vendor,
    model: row.model,
    fstype: row.fstype,
    size: row.size,
  }));
}

/** A card is in a file when something is set on it: a nickname, the ignored flag, or rules. */
const hasSettings = (card: SettingsFileCard): boolean => card.nickname !== null || card.ignored || (card.rules !== null && Object.keys(card.rules).length > 0);

const pad = (n: number): string => String(n).padStart(2, '0');
const fileName = (at: Date): string => `aim-settings-${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}.json`;

const countItems = (settings: AppSettings): number => LISTS.reduce((sum, list) => sum + settings[list].length, 0);

/**
 * The file this AIM would save now: the stored document and the cards that have something set on them. With a password the whole
 * content is locked; without one every secret is taken out and the head says so. Only the first needs no worker. The answer's
 * `left_out` names the instances a file without keys left out because this AIM cannot describe their type.
 */
export async function saveToFile(db: Db, body: SettingsFileSaveBody): Promise<{ name: string; file: SettingsFile; left_out: string[] }> {
  const at = new Date();
  const head: SettingsFileHead = {
    kind: 'aim-settings',
    format: SETTINGS_FILE_FORMAT,
    aim_version: process.env.NEXT_PUBLIC_APP_VERSION || 'dev',
    platform: currentPlatform(),
    packaging: isDesktop(process.env) ? 'desktop' : 'server',
    saved_at: at.toISOString(),
    secrets: body.secrets,
  };
  const { settings } = readStoredSettingsRow(db);
  const cards = volumeCards(db).filter((card) => hasSettings(card));
  let file: SettingsFile;
  let omitted: string[] = [];
  if (body.secrets) {
    file = await lockBody(head, { settings, left_out: {}, cards }, body.password);
  } else {
    const { plugins } = await workerJson<PluginsReply>('/plugins');
    const stripped = withoutSecrets(settings, plugins);
    omitted = stripped.omitted;
    file = { head, body: { settings: stripped.settings, left_out: stripped.leftOut, cards } };
  }
  console.info(`Settings saved to a file: ${countItems(settings) - omitted.length} items, ${cards.length} cards, ${body.secrets ? 'with' : 'without'} passwords and keys`);
  return { name: fileName(at), file, left_out: omitted };
}

// ── Opening a file ───────────────────────────────────────────────────────────

interface PluginsReply {
  plugins: PluginDescription[];
}

interface Opened {
  head: SettingsFileHead;
  body: SettingsFileBody;
  /** Whether the file holds the secrets: a locked file always does. */
  secrets: boolean;
}

/** The file's content: a locked file is opened with `password`. Refusals are 400s: `password`, `locked` (with the message) and `file` (with the message). */
async function openFile(file: unknown, password: string | undefined): Promise<Opened> {
  const read = readSettingsFile(file === undefined ? '' : JSON.stringify(file));
  if (!read.ok) throw new HttpError(400, 'file', { message: read.problem });
  const { head } = read.file;
  if ('body' in read.file) return { head, body: read.file.body, secrets: head.secrets };
  if (password === undefined || password === '') throw new HttpError(400, 'password');
  try {
    return { head, body: await unlockBody(read.head, read.file.locked, password), secrets: true };
  } catch (e) {
    if (e instanceof SettingsFileLockError) throw new HttpError(400, 'locked', { message: e.message });
    throw e;
  }
}

/** What a read and an apply both work from. The server holds nothing between the two calls, so each builds this again. */
interface Context {
  opened: Opened;
  schemaOf: (list: ItemList, type: string) => JsonSchema | undefined;
  /** The stored document, with its secrets: a merge copies from it. */
  here: AppSettings;
  revision: number;
}

async function loadContext(db: Db, opened: Opened): Promise<Context> {
  const { plugins } = await workerJson<PluginsReply>('/plugins');
  const { settings, revision } = readStoredSettingsRow(db);
  return { opened, schemaOf: schemaFinder(plugins), here: settings, revision };
}

const marksOf = (ctx: Context): ItemMark[] => markItems({ settings: ctx.opened.body.settings, secrets: ctx.opened.secrets }, ctx.here, ctx.schemaOf);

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

function labelOf(schema: JsonSchema, path: readonly string[]): string {
  const title = nodeAt(schema, path);
  if (isRecord(title) && typeof title['title'] === 'string') return title['title'];
  const text = (path.at(-1) ?? '').replaceAll('_', ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

interface KeyBox {
  path: string;
  label: string;
}

/**
 * For a new item of a file without secrets: the left-out secret fields that are one text value get a box (`boxes`); the others
 * (`unboxed`, as the file names them) are set on the Settings page after the load. A box is at a path `mergeSettings` can set: a secret
 * path of the type's schema with no `*` in it.
 */
function keysOf(ctx: Context, mark: ItemMark): { boxes: KeyBox[]; unboxed: string[] } {
  const none = { boxes: [], unboxed: [] };
  const schema = ctx.schemaOf(mark.list, mark.type);
  if (ctx.opened.secrets || mark.mark !== 'new' || schema === undefined) return none;
  const leftOut = ctx.opened.body.left_out[mark.id] ?? [];
  const offered = new Map(secretPaths(schema).map((path) => [path.join('.'), path]));
  const boxes: KeyBox[] = [];
  const unboxed: string[] = [];
  for (const dotted of leftOut) {
    const path = offered.get(dotted);
    if (path === undefined) continue;
    if (path.length > 0 && !path.includes('*') && isText(nodeAt(schema, path))) boxes.push({ path: dotted, label: labelOf(schema, path) });
    else unboxed.push(dotted);
  }
  return { boxes, unboxed };
}

/** The typed keys that are for a box the list offered, and nothing else. */
function offeredKeys(ctx: Context, marks: readonly ItemMark[], typed: Typed): Typed {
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
class MergeRefusedError extends Error {}

/** What a merge made: the document, the new ids (file id → id here), and per ticked item whose folder is missing the paths. */
interface Plan {
  settings: AppSettings;
  ids: Record<string, string>;
  /** File item key → the paths of its that are not on this machine. */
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

/**
 * The document with the ticked items merged in. The worker says which folders and files of the merged document are not on this machine
 * (one call); each ticked item that has one comes in switched off, a replacing item too (`mergeSettings` does it for a new one).
 */
async function planMerge(ctx: Context, choice: MergeChoice, keys: Typed): Promise<Plan> {
  const file = ctx.opened.body.settings;
  const options = (switchOff: ReadonlySet<string>): MergeOptions => ({ schemaOf: ctx.schemaOf, switchOff, keys, newId: (type) => instanceId(type) });
  const ticked = new Set(choice.items);
  const probe = mergeOrRefuse(ctx, choice, options(new Set()));
  const { missing } = await workerJson<{ missing: Missing[] }>('/settings/missing-paths', {
    method: 'POST',
    body: JSON.stringify({ settings: probe.settings }),
    timeoutMs: SLOW_TIMEOUT_MS,
  });
  const off = new Map<string, string[]>();
  for (const one of missing) {
    const key = fileKeyOf(file, ticked, probe.ids, one.list, one.id);
    if (key !== undefined) off.set(key, [...(off.get(key) ?? []), one.path]);
  }
  const merged = mergeOrRefuse(ctx, choice, options(new Set(off.keys())));
  for (const list of LISTS) {
    for (const item of merged.settings[list]) {
      const key = fileKeyOf(file, ticked, merged.ids, list, item.id);
      if (key !== undefined && off.has(key)) item.enabled = false;
    }
  }
  return { settings: merged.settings, ids: merged.ids, off };
}

/** Each error of the worker's check on the file item it is about (by its path), the rest apart. */
interface Blamed {
  /** File item key → the errors, each with the part of its path after `<list>.<index>.`. */
  byItem: Map<string, Array<{ rest: string; message: string }>>;
  loose: FieldError[];
}

const ITEM_ERROR = /^(exporters|transforms|notifiers|sources)\.(\d+)(?:\.(.*))?$/;

/** The instance an error's path points into (`exporters.2.config.api_key`), and the rest of the path after `exporters.2.`. */
function itemAt(settings: AppSettings, path: string): { list: ItemList; item: Instance; rest: string } | undefined {
  const found = ITEM_ERROR.exec(path);
  const list = found?.[1] as ItemList | undefined;
  const item = list === undefined ? undefined : instancesOf(settings, list)[Number(found?.[2])];
  return list === undefined || item === undefined ? undefined : { list, item, rest: found?.[3] ?? '' };
}

function blame(errors: readonly FieldError[], ctx: Context, plan: Plan, ticked: ReadonlySet<string>): Blamed {
  const blamed: Blamed = { byItem: new Map(), loose: [] };
  for (const error of errors) {
    const target = itemAt(plan.settings, error.path);
    const key = target === undefined ? undefined : fileKeyOf(ctx.opened.body.settings, ticked, plan.ids, target.list, target.item.id);
    if (target === undefined || key === undefined) {
      blamed.loose.push(error);
    } else {
      blamed.byItem.set(key, [...(blamed.byItem.get(key) ?? []), { rest: target.rest, message: error.message }]);
    }
  }
  return blamed;
}

const presentOf = (settings: AppSettings): PresentInstances => ({
  exporters: new Set(settings.exporters.map((item) => item.id)),
  transforms: new Set(settings.transforms.map((item) => item.id)),
});

interface ImportAnswer {
  written: boolean;
  cards: Array<{ id: string; errors: FieldError[] }>;
}

type CardToWrite = ReturnType<typeof cardsToWrite>[number];

/** The cards through the worker's trial against `settings`: nothing is written. */
async function trialCards(cards: readonly CardToWrite[], settings: AppSettings): Promise<ImportAnswer['cards']> {
  if (cards.length === 0) return [];
  const answer = await workerJson<ImportAnswer>('/volumes/import', {
    method: 'POST',
    body: JSON.stringify({ cards: cards.map((one) => one.card), settings, trial: true }),
    timeoutMs: SLOW_TIMEOUT_MS,
  });
  return answer.cards;
}

// ── The list ─────────────────────────────────────────────────────────────────

type ViewMark = ItemMark['mark'] | 'cannot_come_in';

export interface ItemView extends Omit<ItemMark, 'mark'> {
  mark: ViewMark;
  notes: string[];
  keys: Array<{ path: string; label: string; required: boolean }>;
  /** The item's config without its secrets. */
  values: Config;
  tickable: boolean;
  ticked: boolean;
}

export interface CardView extends Omit<CardMark, 'mark'> {
  mark: CardMark['mark'] | 'cannot_come_in';
  label: string | null;
  nickname: string | null;
  notes: string[];
  tickable: boolean;
  ticked: boolean;
}

export interface FileList {
  head: Pick<SettingsFileHead, 'aim_version' | 'platform' | 'packaging' | 'saved_at' | 'secrets'>;
  revision: number;
  items: ItemView[];
  general: { mark: 'replaces'; changes: string[] } | null;
  cards: CardView[];
}

/** What the check says of one item of the file: its boxes, the keys it cannot be saved without, and the words that stop it. */
interface ItemState {
  mark: ItemMark;
  boxes: KeyBox[];
  unboxed: string[];
  required: ReadonlySet<string>;
  problem: string | undefined;
}

function stateOf(ctx: Context, mark: ItemMark, errors: ReadonlyArray<{ rest: string; message: string }>): ItemState {
  const { boxes, unboxed } = keysOf(ctx, mark);
  const onBox = (rest: string): boolean => boxes.some((box) => rest === `config.${box.path}`);
  return {
    mark,
    boxes,
    unboxed,
    required: new Set(boxes.filter((box) => errors.some((error) => error.rest === `config.${box.path}`)).map((box) => box.path)),
    problem: errors.find((error) => !onBox(error.rest))?.message,
  };
}

async function toolsReport(): Promise<ToolView[]> {
  return (await settingsHealth()).tools;
}

function valuesOf(item: Instance, schema: JsonSchema | undefined): Config {
  return schema === undefined ? {} : stripSecrets(declaredOnly(item.config, schema) as Config, schema);
}

function noteLines(state: ItemState, plan: Plan, tools: readonly ToolView[]): string[] {
  const { mark } = state;
  const needs = NEED_KIND[mark.list];
  return [
    ...(plan.off.get(mark.key) ?? []).map((path) => `comes in switched off: ${path} is not on this machine`),
    ...(comes(mark.mark) && needs !== undefined ? needsNotes(tools, needs, mark.type) : []),
    ...(mark.mark === 'new' && mark.sameName ? ['another one here has the same name'] : []),
    ...state.unboxed.map((path) => unboxedNote(path)),
    ...(state.problem === undefined ? [] : [`cannot come in: ${state.problem}`]),
  ];
}

const unboxedNote = (path: string): string => `${path} is not in the file; set it on the Settings page`;

function itemView(ctx: Context, state: ItemState, plan: Plan, tools: readonly ToolView[]): ItemView {
  const { mark } = state;
  const item = instancesOf(ctx.opened.body.settings, mark.list).find((one) => one.id === mark.id);
  const blocked = state.problem !== undefined;
  const tickable = comes(mark.mark) && !blocked;
  return {
    ...mark,
    mark: blocked ? 'cannot_come_in' : mark.mark,
    notes: noteLines(state, plan, tools),
    keys: state.boxes.map((box) => ({ ...box, required: state.required.has(box.path) })),
    values: item === undefined ? {} : valuesOf(item, ctx.schemaOf(mark.list, mark.type)),
    tickable,
    ticked: tickable && mark.mark === 'new' && state.required.size === 0,
  };
}

/** The settings with the file's items that cannot come in (by their merged ids) taken out: what a card's rules are checked against. */
function withoutItems(settings: AppSettings, gone: ReadonlySet<string>): AppSettings {
  return {
    ...settings,
    exporters: settings.exporters.filter((item) => !gone.has(item.id)),
    transforms: settings.transforms.filter((item) => !gone.has(item.id)),
    notifiers: settings.notifiers.filter((item) => !gone.has(item.id)),
    sources: settings.sources.filter((item) => !gone.has(item.id)),
  };
}

/** `"a"`, `"a" and "b"`, `"a", "b" and "c"`. */
function listed(names: readonly string[]): string {
  const quoted = names.map((name) => `"${name}"`);
  return quoted.length < 2 ? quoted.join('') : `${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)}`;
}

/** What a card's trimming says: the names taken out of its rules, and what follows when that leaves it no destination. */
function trimNotes(ctx: Context, original: SettingsFileCard, written: CardToWrite): string[] {
  if (written.taken.length === 0) return [];
  const nameOf = (id: string): string => LISTS.flatMap((list) => instancesOf(ctx.opened.body.settings, list)).find((item) => item.id === id)?.name ?? id;
  const names = written.taken.map((id) => nameOf(id));
  const emptied = (original.rules?.exporters ?? []).length > 0 && (written.card.rules?.exporters ?? []).length === 0;
  return [`${listed(names)} ${names.length === 1 ? 'is' : 'are'} taken out of its rules`, ...(emptied ? ['it copies nothing here until a destination is set'] : [])];
}

function cardViews(ctx: Context, marks: readonly CardMark[], written: readonly CardToWrite[], trial: ImportAnswer['cards']): CardView[] {
  return marks.map((mark) => {
    const card = ctx.opened.body.cards.find((one) => one.id === mark.id);
    const mine = written.find((one) => one.card.id === mark.id);
    const problem = trial.find((one) => one.id === mark.id)?.errors[0]?.message;
    const tickable = mark.mark !== 'same' && problem === undefined;
    return {
      ...mark,
      mark: problem === undefined ? mark.mark : 'cannot_come_in',
      label: card?.label ?? null,
      nickname: card?.nickname ?? null,
      notes: [...(card === undefined || mine === undefined ? [] : trimNotes(ctx, card, mine)), ...(problem === undefined ? [] : [`cannot come in: ${problem}`])],
      tickable,
      ticked: tickable && mark.mark === 'new',
    };
  });
}

/**
 * The list a load shows: each item, the general settings and each card of the file with its mark, notes and boxes. The worker is asked
 * about the folders and for one check of the document as it would be with every item that can come in; a card's rules are checked
 * against that document too, without the items that failed it.
 */
async function buildList(db: Db, ctx: Context): Promise<FileList> {
  const { body, head } = ctx.opened;
  const marks = marksOf(ctx);
  const general = markGeneral(body.settings.general, ctx.here.general);
  const choice: MergeChoice = { items: marks.filter((mark) => comes(mark.mark)).map((mark) => mark.key), general: general.mark === 'replaces' };
  const plan = await planOrRefuse(ctx, choice, {});
  const blamed = blame(await validateDocument(plan.settings), ctx, plan, new Set(choice.items));
  const states = marks.map((mark) => stateOf(ctx, mark, blamed.byItem.get(mark.key) ?? []));
  const gone = new Set(states.filter((state) => state.problem !== undefined && state.mark.mark === 'new').map((state) => plan.ids[state.mark.id] ?? state.mark.id));
  const here = volumeCards(db);
  const cardMarks = markCards(body.cards, here);
  const written = cardsToWrite(body.cards, body.cards.map((card) => card.id), presentOf(withoutItems(plan.settings, gone)), plan.ids);
  const trial = await trialCards(written, withoutItems(plan.settings, gone));
  const tools = await toolsReport();
  return {
    head: { aim_version: head.aim_version, platform: head.platform, packaging: head.packaging, saved_at: head.saved_at, secrets: ctx.opened.secrets },
    revision: ctx.revision,
    items: states.map((state) => itemView(ctx, state, plan, tools)),
    general: general.mark === 'replaces' ? { mark: 'replaces', changes: general.changes } : null,
    cards: cardViews(ctx, cardMarks, written, trial),
  };
}

/** `planMerge`, with a file the merge does not fit refused as a file. */
async function planOrRefuse(ctx: Context, choice: MergeChoice, keys: Typed): Promise<Plan> {
  try {
    return await planMerge(ctx, choice, keys);
  } catch (e) {
    if (e instanceof MergeRefusedError) throw new HttpError(400, 'file', { message: `This file does not fit the settings here: ${e.message}` });
    throw e;
  }
}

/** A file read into the list the owner ticks. Refusals (400): `password`, `locked` and `file`, as `openFile` gives them. */
export async function readToList(db: Db, input: z.infer<typeof SettingsFileReadBodySchema>): Promise<FileList> {
  return buildList(db, await loadContext(db, await openFile(input.file, input.password)));
}

// ── Applying ─────────────────────────────────────────────────────────────────

export interface ApplyAnswer {
  ok: true;
  revision: number;
  reloaded: boolean;
  came_in: string[];
  switched_off: Array<{ key: string; why: string }>;
  left_out: Array<{ key: string; why: string }>;
  cards: { written: boolean; count: number };
  /** Only when the settings came in and the cards did not. */
  message?: string;
}

export type ApplyResult =
  | { kind: 'applied'; answer: ApplyAnswer }
  | { kind: 'stale'; list: FileList }
  | { kind: 'refused'; items: Array<{ key: string; errors: string[] }>; cards: Array<{ id: string; errors: string[] }>; errors: FieldError[] };

export const CARDS_NOT_WRITTEN = 'The settings came in; the cards did not. Load the file again for the cards.';

interface Checked {
  plan: Plan;
  cards: CardToWrite[];
  marks: ItemMark[];
}

/** The whole of what is ticked, checked as one: the document by the worker's validate, the cards by its trial. A refusal saves nothing. */
async function checkTicked(ctx: Context, input: SettingsFileApplyBody): Promise<Checked | Extract<ApplyResult, { kind: 'refused' }>> {
  const marks = marksOf(ctx);
  const choice: MergeChoice = { items: input.ticked.items, general: input.ticked.general };
  let plan: Plan;
  try {
    plan = await planMerge(ctx, choice, offeredKeys(ctx, marks, input.keys));
  } catch (e) {
    if (e instanceof MergeRefusedError) return { kind: 'refused', items: [], cards: [], errors: [{ path: '', message: e.message }] };
    throw e;
  }
  const blamed = blame(await validateDocument(plan.settings), ctx, plan, new Set(input.ticked.items));
  const cards = cardsToWrite(ctx.opened.body.cards, input.ticked.cards, presentOf(plan.settings), plan.ids);
  const refused = (await trialCards(cards, plan.settings)).filter((one) => one.errors.length > 0);
  if (blamed.byItem.size === 0 && blamed.loose.length === 0 && refused.length === 0) return { plan, cards, marks };
  return {
    kind: 'refused',
    items: [...blamed.byItem].map(([key, errors]) => ({ key, errors: errors.map((error) => error.message) })),
    cards: refused.map((one) => ({ id: one.id, errors: one.errors.map((error) => error.message) })),
    errors: blamed.loose,
  };
}

/** The cards written in one call after the document was. Whatever goes wrong here is told, never thrown: the settings are already in. */
async function writeCards(cards: readonly CardToWrite[], settings: AppSettings): Promise<{ written: boolean; count: number }> {
  if (cards.length === 0) return { written: true, count: 0 };
  try {
    const answer = await workerJson<ImportAnswer>('/volumes/import', {
      method: 'POST',
      body: JSON.stringify({ cards: cards.map((one) => one.card), settings, trial: false }),
      timeoutMs: SLOW_TIMEOUT_MS,
    });
    if (answer.written) return { written: true, count: cards.length };
  } catch (e) {
    if (!(e instanceof WorkerDownError)) console.error('The settings came in, but the cards could not be written:', e);
  }
  return { written: false, count: cards.length };
}

/** Why a card's rules lost names: what `trimNotes` says of it, in one line. */
function trimmedWhy(ctx: Context, one: CardToWrite): string {
  const original = ctx.opened.body.cards.find((card) => card.id === one.card.id) ?? one.card;
  return trimNotes(ctx, original, one).join('; ');
}

function answerOf(ctx: Context, input: SettingsFileApplyBody, checked: Checked, written: { revision: number; reloaded: boolean }, cards: { written: boolean; count: number }): ApplyAnswer {
  const ticked = new Set(input.ticked.items);
  const members = checked.marks.filter((mark) => ticked.has(mark.key));
  const unlisted = members.filter((mark) => mark.mark === 'not_on_system').map((mark) => ({ key: mark.key, why: 'not on this system' }));
  const unboxed = members.flatMap((mark) => {
    const paths = keysOf(ctx, mark).unboxed;
    return paths.length === 0 ? [] : [{ key: mark.key, why: paths.map((path) => unboxedNote(path)).join('; ') }];
  });
  const trimmed = checked.cards.filter((one) => one.taken.length > 0).map((one) => ({ key: `cards:${one.card.id}`, why: trimmedWhy(ctx, one) }));
  return {
    ok: true,
    revision: written.revision,
    reloaded: written.reloaded,
    came_in: members.filter((mark) => comes(mark.mark)).map((mark) => mark.key),
    switched_off: [...checked.plan.off].map(([key, paths]) => ({ key, why: paths.map((path) => `${path} is not on this machine`).join('; ') })),
    left_out: [...unlisted, ...unboxed, ...trimmed],
    cards,
    ...(cards.written ? {} : { message: CARDS_NOT_WRITTEN }),
  };
}

/**
 * Brings in what was ticked, through the checks a save on the Settings page runs. The file is opened again (the server holds nothing
 * between the calls). A revision other than the stored one gives a new list and saves nothing, and so does a refusal in the check.
 * Then, in order: the document (one compare-and-swap write and the reload), then the cards in one call. A worker that is down before
 * the document is written throws, with nothing saved; one lost after it answers with `cards.written: false` and the message.
 */
export async function applyFromFile(db: Db, input: SettingsFileApplyBody): Promise<ApplyResult> {
  const opened = await openFile(input.file, input.password);
  const ctx = await loadContext(db, opened);
  if (input.revision !== ctx.revision) return { kind: 'stale', list: await buildList(db, ctx) };
  const checked = await checkTicked(ctx, input);
  if ('kind' in checked) return checked;
  const written = await persistSettings(db, checked.plan.settings, input.revision);
  if (written === undefined) return { kind: 'stale', list: await buildList(db, await loadContext(db, opened)) };
  const cards = await writeCards(checked.cards, checked.plan.settings);
  const answer = answerOf(ctx, input, checked, written, cards);
  const { head } = opened;
  console.info(
    `Settings loaded from a file made by AIM ${plain(head.aim_version)} on ${plain(head.platform)}: ${answer.came_in.length} items and ${cards.written ? cards.count : 0} cards in, ${answer.switched_off.length} switched off, ${answer.left_out.length} left out`,
  );
  return { kind: 'applied', answer };
}
