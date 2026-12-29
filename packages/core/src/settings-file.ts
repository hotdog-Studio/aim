import { z } from 'zod';
import { CardRulesSchema } from './rules.ts';
import type { CardRules } from './rules.ts';
import { stripSecrets } from './secrets.ts';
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
 * What "the same" compares: every value of the item but its place (`order`), the config without its secret fields when `schema` is given
 * (a file that holds no secrets is compared with what is here without them).
 */
function comparable(item: Item, schema: JsonSchema | undefined): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...item };
  delete copy.order;
  if (schema !== undefined) copy.config = stripSecrets(item.config, schema);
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
