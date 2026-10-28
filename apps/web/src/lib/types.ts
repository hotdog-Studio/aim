import type { AppSettings, ExporterInstance } from '@aim/core/settings';

/**
 * What a client component may know about an exporter instance. Never its `config`: that holds
 * secrets such as the Immich API key, and the stored settings are not masked (R68).
 */
export type ExporterRef = Pick<ExporterInstance, 'id' | 'type' | 'name' | 'enabled' | 'order'>;

/** The settings' exporters as refs, in pipeline order (list order between equal `order`s). */
export function exporterRefs(settings: AppSettings): ExporterRef[] {
  return settings.exporters
    .map(({ id, type, name, enabled, order }) => ({ id, type, name, enabled, order }))
    .toSorted((a, b) => a.order - b.order);
}
