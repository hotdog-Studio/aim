import { z } from 'zod';
import { DEFAULT_BODY, DEFAULT_EVENTS, DEFAULT_TITLE, NOTIFY_EVENTS } from './notifications.ts';

export const DEFAULT_EXTENSIONS = 'jpg,jpeg,heic,heif,png,dng,cr2,cr3,nef,arw,raf,orf,rw2,mp4,mov,mts,m2ts,insv,insp';

export const GeneralSettingsSchema = z.object({
  auto_import: z.boolean().default(true),
  require_dcim: z.boolean().default(true),
  unmount_when_done: z.boolean().default(true),
  extensions: z.string().default(DEFAULT_EXTENSIONS),
  poll_interval_s: z.number().int().min(1).max(30).default(3),
  max_concurrent_jobs: z.number().int().min(1).max(4).default(2),
  ask_on_new_card: z.boolean().default(false),
  thumbnails: z.boolean().default(true),
  thumb_size: z.number().int().min(64).max(512).default(160),
});

export const ExporterInstanceSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  order: z.number().int().default(0),
  config: z.record(z.string(), z.unknown()).default({}),
});

const bothKinds = (): Array<'photo' | 'video'> => ['photo', 'video'];

export const TransformInstanceSchema = ExporterInstanceSchema.extend({
  // Function defaults: zod clones a value default only shallowly, so a literal
  // here would share one `kinds` array between every parsed instance.
  apply_to: z.object({
    kinds: z.array(z.enum(['photo', 'video'])).default(bothKinds),
    extensions: z.array(z.string()).optional(),
  }).default(() => ({ kinds: bothKinds() })),
  keep_original: z.boolean().default(true),
});

export const NotifierInstanceSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  events: z.array(z.enum(NOTIFY_EVENTS)).default(DEFAULT_EVENTS),
  title: z.string().default(DEFAULT_TITLE),
  body: z.string().default(DEFAULT_BODY),
  config: z.record(z.string(), z.unknown()).default({}),
});

export const AppSettingsSchema = z.object({
  version: z.literal(1).default(1),
  general: GeneralSettingsSchema.default(() => GeneralSettingsSchema.parse({})),
  exporters: z.array(ExporterInstanceSchema).default([]),
  transforms: z.array(TransformInstanceSchema).default([]),
  notifiers: z.array(NotifierInstanceSchema).default([]),
}).superRefine((doc, ctx) => {
  // One id namespace across all instance lists: rules, export_results and
  // notification_log refer to an instance by id alone.
  const seen = new Set<string>();
  for (const list of ['exporters', 'transforms', 'notifiers'] as const) {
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

export function defaultSettings(): AppSettings {
  return AppSettingsSchema.parse({});
}

const GENERAL_KEYS = new Set(Object.keys(GeneralSettingsSchema.shape));

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined; // invalid JSON reads as "no document": defaults
  }
}

function normalise(input: unknown): unknown {
  const json = typeof input === 'string' ? parseJson(input) : input;
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return {};
  const doc = json as Record<string, unknown>;
  if (Object.hasOwn(doc, 'version') || !Object.keys(doc).some((k) => GENERAL_KEYS.has(k))) return doc;
  // Legacy flat document: general keys move under `general`; the rest
  // (exporters, transforms, notifiers) stays at the top level.
  const general: Record<string, unknown> = {};
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(doc)) {
    if (GENERAL_KEYS.has(k)) general[k] = v;
    else rest[k] = v;
  }
  return { ...rest, general };
}

/** Parse a stored settings document (object or JSON text); see normalise for the legacy shape. */
export function parseSettings(json: unknown): AppSettings {
  return AppSettingsSchema.parse(normalise(json));
}

export function parseEnvBool(v: string | undefined): boolean | undefined {
  if (v === undefined) return undefined;
  const s = v.trim().toLowerCase();
  if (['true', '1', 'on', 'yes'].includes(s)) return true;
  if (['false', '0', 'off', 'no'].includes(s)) return false;
  return undefined;
}

export interface EnvRejection { env: string; value: string; message: string }

/**
 * Like settingsFromEnv, plus every AIM_* value that was dropped and why, for
 * the worker to log. Each value is checked with its field's own schema.
 */
export function settingsFromEnvReport(env: NodeJS.ProcessEnv): { values: Partial<GeneralSettings>; rejected: EnvRejection[] } {
  const values: Record<string, unknown> = {};
  const rejected: EnvRejection[] = [];
  for (const [key, field] of Object.entries(GeneralSettingsSchema.shape)) {
    const name = `AIM_${key.toUpperCase()}`;
    const raw = env[name];
    if (raw === undefined) continue;
    const inner = field.def.innerType;
    let value: unknown = raw;
    if (inner instanceof z.ZodBoolean) value = parseEnvBool(raw);
    else if (inner instanceof z.ZodNumber) value = raw.trim() === '' ? Number.NaN : Number(raw);
    if (value === undefined) {
      rejected.push({ env: name, value: raw, message: 'Expected true/false, 1/0, on/off or yes/no' });
      continue;
    }
    const result = field.safeParse(value);
    if (result.success) values[key] = result.data;
    else rejected.push({ env: name, value: raw, message: result.error.issues[0]?.message ?? 'Invalid value' });
  }
  return { values: values as Partial<GeneralSettings>, rejected };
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
