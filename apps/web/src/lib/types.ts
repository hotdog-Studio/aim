import type { AppSettings, ExporterInstance, GeneralSettings } from '@aim/core/settings';

/**
 * What a client component may know about an exporter instance. Never its `config`: that holds
 * secrets such as the Immich API key, and the stored settings are not masked (R68).
 */
export type ExporterRef = Pick<ExporterInstance, 'id' | 'type' | 'name' | 'enabled' | 'order'>;

const refOf = ({ id, type, name, enabled, order }: ExporterRef): ExporterRef => ({ id, type, name, enabled, order });
const byOrder = (a: { order: number }, b: { order: number }): number => a.order - b.order;

/** The settings' exporters as refs, in pipeline order (list order between equal `order`s). */
export function exporterRefs(settings: AppSettings): ExporterRef[] {
  return settings.exporters.map(refOf).toSorted(byOrder);
}

/** The setting of an exporter's config that a card's rules may override: one per type, never a secret. */
export type OverrideKey = 'folder_template' | 'album_template' | 'path';

const OVERRIDE_KEYS: ReadonlyMap<string, OverrideKey> = new Map([
  ['folder', 'folder_template'],
  ['immich', 'album_template'],
  ['immich-cli', 'album_template'],
  ['rclone', 'path'],
]);

/** The `exporter_overrides` key the Cards rules form offers for an exporter of `type`, if it offers one. */
export function overrideKeyOf(type: string): OverrideKey | undefined {
  return OVERRIDE_KEYS.get(type);
}

/** An exporter as the rules form sees it: its ref, plus the global value of its type's override. */
export type RulesExporter = ExporterRef & Partial<Record<OverrideKey, string>>;

/**
 * What the Cards rules form needs of the settings, and nothing more: client components never get
 * `AppSettings` (R72). Every instance is listed, disabled ones too (`enabled: false`), so stored
 * rules that name a disabled instance can be shown and kept (R82).
 */
export interface RulesContext {
  exporters: RulesExporter[];
  transforms: ExporterRef[];
  general: Pick<GeneralSettings, 'auto_import' | 'require_dcim' | 'extensions'>;
}

function rulesExporter(exporter: ExporterInstance): RulesExporter {
  const ref = refOf(exporter);
  const key = overrideKeyOf(exporter.type);
  const value = key === undefined ? undefined : exporter.config[key];
  return key !== undefined && typeof value === 'string' ? { ...ref, [key]: value } : ref;
}

/**
 * The rules form's context: every exporter and transform, enabled or not, in pipeline order, and
 * the three behaviour defaults a card can override (R82). Of an exporter's config it copies only
 * the value of its type's override key (see `overrideKeyOf`), and only when that is a string.
 */
export function rulesContext(settings: AppSettings): RulesContext {
  const { auto_import, require_dcim, extensions } = settings.general;
  return {
    exporters: settings.exporters.toSorted(byOrder).map(rulesExporter),
    transforms: settings.transforms.toSorted(byOrder).map(refOf),
    general: { auto_import, require_dcim, extensions },
  };
}
