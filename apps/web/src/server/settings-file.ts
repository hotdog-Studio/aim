import { z } from 'zod';
import type { Db } from '@aim/core/db';
import { currentPlatform, isDesktop } from '@aim/core/platform';
import type { PluginDescription } from '@aim/core/plugins';
import { parseRules } from '@aim/core/rules';
import { fileOnlyPaths, leftOutPaths, stripLeftOut } from '@aim/core/secrets';
import type { AppSettings } from '@aim/core/settings';
import { SETTINGS_FILE_FORMAT } from '@aim/core/settings-file';
import type { ItemList, SettingsFile, SettingsFileCard, SettingsFileHead } from '@aim/core/settings-file';
import { isRecord } from '@aim/core/util';
import { PasswordSchema } from './auth.ts';
import { readStoredSettingsRow } from './queries.ts';
import { LISTS, labelOf, mapLists, schemaFinder } from './settings-file-plan.ts';
import type { Config, Instance, PluginsReply } from './settings-file-plan.ts';
import { declaredOnly } from './settings.ts';
import { lockBody } from './settings-lock.ts';
import { workerJson } from './worker-client.ts';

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

/** What `withoutSecrets` made: the settings, what it left out of each kept instance, and what it left out whole or in part by name. */
interface WithoutSecrets {
  settings: AppSettings;
  /** Instance id → the dotted paths of the fields left out of it that held a value. */
  leftOut: Record<string, string[]>;
  /** The instances left out whole, as "<name> (<type>)". */
  omitted: string[];
  /** The fields marked `omit_from_file` that held a value, as "<name> (<type>): <label>": a link or a name that works as a password, not a secret field. */
  fields: string[];
}

/**
 * The settings without a secret, and without the fields a type marks `omit_from_file` (a hook address and an ntfy topic work as a password).
 * A key the type's schema does not declare is dropped first (an older version of the type may have kept one), then each field to leave
 * out by the schema. An instance of a type this AIM does not describe is left out whole: nothing says which of its fields are secret.
 */
function withoutSecrets(settings: AppSettings, plugins: readonly PluginDescription[]): WithoutSecrets {
  const schemaOf = schemaFinder(plugins);
  const leftOut: Array<[string, string[]]> = [];
  const omitted: string[] = [];
  const fields: string[] = [];
  const strip = <T extends Instance>(list: ItemList, items: readonly T[]): T[] =>
    items.flatMap((item) => {
      const schema = schemaOf(list, item.type);
      if (schema === undefined) {
        omitted.push(`${item.name} (${item.type})`);
        return [];
      }
      const declared = declaredOnly(item.config, schema) as Config;
      const paths = leftOutPaths(schema).filter((path) => holdsValue(declared, path));
      if (paths.length > 0) leftOut.push([item.id, paths.map((path) => path.join('.'))]);
      const asFields = new Set(fileOnlyPaths(schema).map((path) => path.join('.')));
      fields.push(...paths.filter((path) => asFields.has(path.join('.'))).map((path) => `${item.name} (${item.type}): ${labelOf(schema, path)}`));
      return [{ ...item, config: stripLeftOut(declared, schema) }];
    });
  // An id from anywhere is a key like any other, `__proto__` too: the record is made by its entries.
  return { settings: mapLists(settings, strip), leftOut: Object.fromEntries(leftOut), omitted, fields };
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
export function volumeCards(db: Db): SettingsFileCard[] {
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
 * `left_out` names the instances a file without keys left out because this AIM cannot describe their type, and `left_out_fields` the
 * links and names (not secrets) it left out because they work as a password.
 */
export async function saveToFile(db: Db, body: SettingsFileSaveBody): Promise<{ name: string; file: SettingsFile; left_out: string[]; left_out_fields: string[] }> {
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
  let fields: string[] = [];
  if (body.secrets) {
    file = await lockBody(head, { settings, left_out: {}, cards }, body.password);
  } else {
    const { plugins } = await workerJson<PluginsReply>('/plugins');
    const stripped = withoutSecrets(settings, plugins);
    omitted = stripped.omitted;
    fields = stripped.fields;
    file = { head, body: { settings: stripped.settings, left_out: stripped.leftOut, cards } };
  }
  console.info(`Settings saved to a file: ${countItems(settings) - omitted.length} items, ${cards.length} cards, ${body.secrets ? 'with' : 'without'} passwords and keys`);
  return { name: fileName(at), file, left_out: omitted, left_out_fields: fields };
}
