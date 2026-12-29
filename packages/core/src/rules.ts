import { z } from 'zod';
import { AFTER_IMPORT } from './drop.ts';
import { UNKNOWN_CONFIG_SCHEMA, maskConfig } from './secrets.ts';
import { parseExtensions } from './settings.ts';
import type { AppSettings, ExporterInstance, GeneralSettings, TransformInstance } from './settings.ts';

export const ClockOffsetSchema = z.string().regex(/^[+-]\d{1,3}[hms]$/);

export const CardRulesSchema = z.object({
  exporters: z.array(z.string()).optional(),
  transforms: z.array(z.string()).optional(),
  exporter_overrides: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  auto_import: z.boolean().optional(),
  require_dcim: z.boolean().optional(),
  extensions: z.string().optional(),
  clock_offset: ClockOffsetSchema.optional(),
  // A drop folder card only: overrides the source instance's setting. Not a pipeline setting, so `resolveSettings` ignores it.
  after_import: z.enum(AFTER_IMPORT).optional(),
}).strict();

export type CardRules = z.infer<typeof CardRulesSchema>;

/** Text of `volumes.rules` as CardRules; no text, or text that is not valid rules, counts as no rules. The one parser, for the worker and the web. */
export function parseRules(text: string | null | undefined): CardRules | null {
  if (!text) return null;
  try {
    const parsed = CardRulesSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export const VolumePatchSchema = z.object({
  nickname: z.string().max(80).transform((s) => (s === '' ? null : s)).nullable().optional(), // '' clears it
  ignored: z.boolean().optional(),
  clock_offset: ClockOffsetSchema.nullable().optional(),
  rules: CardRulesSchema.nullable().optional(),
});

export type VolumePatch = z.infer<typeof VolumePatchSchema>;

/** The setting of an exporter's config that a card's rules may override: one per type, never a secret. */
export type OverrideKey = 'folder_template' | 'album_template' | 'path';

/**
 * Exporter type → the one config key a card's `exporter_overrides` may set for an instance of it,
 * the key the Cards rules form offers. A type not listed (a drop-in) allows none, so no card
 * can override a secret such as the Immich API key, or the process-wide rclone `bwlimit`.
 */
export const OVERRIDE_KEYS: ReadonlyMap<string, OverrideKey> = new Map([
  ['folder', 'folder_template'],
  ['immich', 'album_template'],
  ['immich-cli', 'album_template'],
  ['rclone', 'path'],
  // The Media server's layout is the Folder's: the same key, checked by the same schema; its server, address and key stay the instance's.
  ['media_server', 'folder_template'],
]);

export interface ResolvedSettings {
  general: GeneralSettings;
  exporters: ExporterInstance[];
  transforms: TransformInstance[];
  extensions: Set<string>;
  clockOffsetMs: number;
  rules: CardRules | null;
}

/** JSON-safe, secret-masked form of ResolvedSettings, stored as `jobs.settings_snapshot`. */
export interface SettingsSnapshot {
  general: GeneralSettings;
  exporters: ExporterInstance[];
  transforms: TransformInstance[];
  extensions: string[];
  clockOffsetMs: number;
  rules: CardRules | null;
}

/** JSON schema of a plugin type's config (`z.toJSONSchema(type.config)`), or undefined when the type is unknown. */
export type PluginSchemaLookup = (kind: 'exporter' | 'transformer', typeId: string) => Record<string, unknown> | undefined;

const UNIT_MS: Record<string, number> = { h: 3600000, m: 60000, s: 1000 };

export function parseClockOffset(s: string | undefined | null): number {
  if (s === undefined || s === null || s === '') return 0;
  const m = /^([+-])(\d{1,3})([hms])$/.exec(s);
  if (!m) throw new RangeError(`Invalid clock offset: ${s}`);
  const sign = m[1] === '-' ? -1 : 1;
  return sign * Number(m[2]) * UNIT_MS[m[3]!]!;
}

function select<T extends { enabled: boolean; order: number; id: string }>(items: T[], ids: string[] | undefined): T[] {
  return items
    .filter((i) => i.enabled && (ids === undefined || ids.includes(i.id)))
    .sort((a, b) => a.order - b.order);
}

export function resolveSettings(app: AppSettings, rules: CardRules | null): ResolvedSettings {
  const general: GeneralSettings = { ...app.general };
  if (rules?.auto_import !== undefined) general.auto_import = rules.auto_import;
  if (rules?.require_dcim !== undefined) general.require_dcim = rules.require_dcim;
  if (rules?.extensions !== undefined) general.extensions = rules.extensions;

  const overrides = rules?.exporter_overrides ?? {};
  const exporters = select(app.exporters, rules?.exporters).map((e) => {
    const override = overrides[e.id];
    return { ...e, config: override ? { ...e.config, ...override } : { ...e.config } };
  });
  const transforms = select(app.transforms, rules?.transforms).map((t) => ({ ...t, config: { ...t.config } }));

  return {
    general,
    exporters,
    transforms,
    extensions: parseExtensions(general.extensions),
    clockOffsetMs: parseClockOffset(rules?.clock_offset),
    rules,
  };
}

/**
 * Snapshot for `jobs.settings_snapshot`: every instance config, and every
 * per-card exporter override, is passed through maskConfig with its plugin
 * type's schema; `extensions` becomes a sorted array. `resolved` is not changed.
 */
export function snapshotSettings(resolved: ResolvedSettings, schemaFor: PluginSchemaLookup): SettingsSnapshot {
  const mask = (kind: 'exporter' | 'transformer', typeId: string | undefined, config: Record<string, unknown>): Record<string, unknown> =>
    maskConfig(config, (typeId === undefined ? undefined : schemaFor(kind, typeId)) ?? UNKNOWN_CONFIG_SCHEMA);
  const exporterTypes = new Map(resolved.exporters.map((e) => [e.id, e.type]));
  const rules = resolved.rules === null ? null : structuredClone(resolved.rules);
  if (rules?.exporter_overrides) {
    rules.exporter_overrides = Object.fromEntries(
      Object.entries(rules.exporter_overrides).map(([id, o]) => [id, mask('exporter', exporterTypes.get(id), o)]),
    );
  }
  return {
    general: { ...resolved.general },
    exporters: resolved.exporters.map((e) => ({ ...structuredClone(e), config: mask('exporter', e.type, e.config) })),
    transforms: resolved.transforms.map((t) => ({ ...structuredClone(t), config: mask('transformer', t.type, t.config) })),
    extensions: [...resolved.extensions].sort((a, b) => a.localeCompare(b, 'en')),
    clockOffsetMs: resolved.clockOffsetMs,
    rules,
  };
}

/** The ids of the destinations and transforms that will be there; a switched-off one counts. */
export interface PresentInstances {
  exporters: ReadonlySet<string>;
  transforms: ReadonlySet<string>;
}

/**
 * `rules` without the names of destinations and transforms that are not in `present` (in the two lists and as the keys of the overrides),
 * and each name taken, once, in the order exporters, transforms, overrides. A list left with no name stays an empty list, never a missing
 * one: an absent list means every instance, an empty one means none. Overrides left with no key are dropped, as the rules form does.
 */
export function trimRules(rules: CardRules, present: PresentInstances): { rules: CardRules; taken: string[] } {
  const named = [
    ...(rules.exporters ?? []).filter((id) => !present.exporters.has(id)),
    ...(rules.transforms ?? []).filter((id) => !present.transforms.has(id)),
    ...Object.keys(rules.exporter_overrides ?? {}).filter((id) => !present.exporters.has(id)),
  ];
  const taken = [...new Set(named)];
  const out: CardRules = { ...rules };
  if (rules.exporters !== undefined) out.exporters = rules.exporters.filter((id) => present.exporters.has(id));
  if (rules.transforms !== undefined) out.transforms = rules.transforms.filter((id) => present.transforms.has(id));
  if (rules.exporter_overrides !== undefined) {
    const kept = Object.entries(rules.exporter_overrides).filter(([id]) => present.exporters.has(id));
    if (kept.length === 0 && kept.length < Object.keys(rules.exporter_overrides).length) delete out.exporter_overrides;
    else out.exporter_overrides = Object.fromEntries(kept);
  }
  return { rules: out, taken };
}

/**
 * What is wrong with a card's rules under `app`: instances they name that no longer exist, and
 * override keys the instance's exporter type does not offer (`OVERRIDE_KEYS`). A disabled
 * instance is not an error: the rules keep it for when it is enabled again.
 */
export function validateRules(rules: CardRules, app: AppSettings): string[] {
  const exporterTypes = new Map(app.exporters.map((e) => [e.id, e.type]));
  const transformIds = new Set(app.transforms.map((t) => t.id));
  const messages: string[] = [];
  const add = (m: string): void => {
    if (!messages.includes(m)) messages.push(m);
  };
  for (const id of rules.exporters ?? []) if (!exporterTypes.has(id)) add(`Exporter "${id}" no longer exists`);
  for (const id of rules.transforms ?? []) if (!transformIds.has(id)) add(`Transform "${id}" no longer exists`);
  for (const [id, override] of Object.entries(rules.exporter_overrides ?? {})) {
    const type = exporterTypes.get(id);
    if (type === undefined) {
      add(`Exporter "${id}" no longer exists`);
      continue;
    }
    const allowed = OVERRIDE_KEYS.get(type);
    for (const key of Object.keys(override)) {
      if (key !== allowed) add(`Override "${key}" is not allowed for exporter "${id}"`);
    }
  }
  return messages;
}
