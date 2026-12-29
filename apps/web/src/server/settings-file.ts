import { z } from 'zod';
import type { Db } from '@aim/core/db';
import { currentPlatform, isDesktop } from '@aim/core/platform';
import type { PluginDescription } from '@aim/core/plugins';
import { parseRules } from '@aim/core/rules';
import { secretPaths, stripSecrets } from '@aim/core/secrets';
import type { AppSettings } from '@aim/core/settings';
import { SETTINGS_FILE_FORMAT } from '@aim/core/settings-file';
import type { ItemList, SettingsFile, SettingsFileCard, SettingsFileHead } from '@aim/core/settings-file';
import { isRecord } from '@aim/core/util';
import { PasswordSchema } from './auth.ts';
import { readStoredSettingsRow } from './queries.ts';
import { LISTS, schemaFinder } from './settings-file-plan.ts';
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
