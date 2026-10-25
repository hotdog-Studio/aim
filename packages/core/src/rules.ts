import { z } from 'zod';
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
  nickname: z.string().max(80).nullable().optional(),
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
    extensions: parseExtensions(rules?.extensions ?? app.general.extensions),
    clockOffsetMs: parseClockOffset(rules?.clock_offset),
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
