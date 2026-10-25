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

export const TransformInstanceSchema = ExporterInstanceSchema.extend({
  apply_to: z.object({
    kinds: z.array(z.enum(['photo', 'video'])).default(['photo', 'video']),
    extensions: z.array(z.string()).optional(),
  }).default({ kinds: ['photo', 'video'] }),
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
});

export type AppSettings = z.infer<typeof AppSettingsSchema>;
export type GeneralSettings = z.infer<typeof GeneralSettingsSchema>;
export type ExporterInstance = z.infer<typeof ExporterInstanceSchema>;
export type TransformInstance = z.infer<typeof TransformInstanceSchema>;
export type NotifierInstance = z.infer<typeof NotifierInstanceSchema>;

export function defaultSettings(): AppSettings {
  return AppSettingsSchema.parse({});
}

const GENERAL_KEYS = Object.keys(GeneralSettingsSchema.shape);

function normalise(json: unknown): unknown {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return {};
  const doc = json as Record<string, unknown>;
  if (!('version' in doc) && GENERAL_KEYS.some((k) => k in doc)) return { general: doc };
  return doc;
}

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

export function settingsFromEnv(env: NodeJS.ProcessEnv): Partial<GeneralSettings> {
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(GeneralSettingsSchema.shape)) {
    const raw = env[`AIM_${key.toUpperCase()}`];
    if (raw === undefined) continue;
    const inner = field.def.innerType;
    let value: unknown;
    if (inner instanceof z.ZodBoolean) value = parseEnvBool(raw);
    else if (inner instanceof z.ZodNumber) {
      const n = Number(raw);
      value = raw.trim() === '' || Number.isNaN(n) ? undefined : n;
    } else value = raw;
    if (value !== undefined) out[key] = value;
  }
  return out as Partial<GeneralSettings>;
}

export function parseExtensions(s: string): Set<string> {
  return new Set(
    s.split(/[\s,]+/).map((e) => e.trim().replace(/^\./, '').toLowerCase()).filter((e) => e.length > 0),
  );
}
