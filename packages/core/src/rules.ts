import { z } from 'zod';
import { maskConfig } from './secrets.ts';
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
}).strict();

export type CardRules = z.infer<typeof CardRulesSchema>;

export const VolumePatchSchema = z.object({
  nickname: z.string().max(80).transform((s) => (s === '' ? null : s)).nullable().optional(), // '' clears it
  ignored: z.boolean().optional(),
  clock_offset: ClockOffsetSchema.nullable().optional(),
  rules: CardRulesSchema.nullable().optional(),
});

export type VolumePatch = z.infer<typeof VolumePatchSchema>;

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

// With no schema for a type nothing says which fields are secret, so every
// string leaf of its config is masked (fail closed).
const UNKNOWN_SCHEMA: Record<string, unknown> = { secret: true };

/**
 * Snapshot for `jobs.settings_snapshot`: every instance config, and every
 * per-card exporter override, is passed through maskConfig with its plugin
 * type's schema; `extensions` becomes a sorted array. `resolved` is not changed.
 */
export function snapshotSettings(resolved: ResolvedSettings, schemaFor: PluginSchemaLookup): SettingsSnapshot {
  const mask = (kind: 'exporter' | 'transformer', typeId: string | undefined, config: Record<string, unknown>): Record<string, unknown> =>
    maskConfig(config, (typeId === undefined ? undefined : schemaFor(kind, typeId)) ?? UNKNOWN_SCHEMA);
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

export function validateRules(rules: CardRules, app: AppSettings): string[] {
  const exporterIds = new Set(app.exporters.map((e) => e.id));
  const transformIds = new Set(app.transforms.map((t) => t.id));
  const messages: string[] = [];
  const add = (m: string): void => {
    if (!messages.includes(m)) messages.push(m);
  };
  for (const id of rules.exporters ?? []) if (!exporterIds.has(id)) add(`Exporter "${id}" no longer exists`);
  for (const id of rules.transforms ?? []) if (!transformIds.has(id)) add(`Transform "${id}" no longer exists`);
  for (const id of Object.keys(rules.exporter_overrides ?? {})) {
    if (!exporterIds.has(id)) add(`Exporter "${id}" no longer exists`);
  }
  return messages;
}
