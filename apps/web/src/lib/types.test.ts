import { describe, expect, it } from 'vitest';
import { AppSettingsSchema } from '@aim/core/settings';
import { exporterRefs } from './types.ts';

const settingsWith = (exporters: unknown[]) =>
  AppSettingsSchema.parse({
    exporters,
    transforms: [{ id: 'heic', type: 'heic-to-jpeg', name: 'HEIC to JPEG', order: 0 }],
    notifiers: [{ id: 'ntfy', type: 'ntfy', name: 'Phone', config: { token: 'n-secret' } }],
  });

describe('exporterRefs', () => {
  it('keeps id, type, name, enabled and order of each exporter, never its config', () => {
    const refs = exporterRefs(
      settingsWith([{ id: 'photos', type: 'immich', name: 'Immich', enabled: false, order: 0, config: { api_key: 'secret' } }]),
    );
    expect(refs).toEqual([{ id: 'photos', type: 'immich', name: 'Immich', enabled: false, order: 0 }]);
    expect(JSON.stringify(refs)).not.toContain('secret');
  });

  it('lists exporters only, sorted by order, keeping list order between equal orders', () => {
    const refs = exporterRefs(
      settingsWith([
        { id: 'c', type: 'folder', name: 'C', order: 2 },
        { id: 'a', type: 'folder', name: 'A', order: 1 },
        { id: 'b', type: 'folder', name: 'B', order: 1 },
      ]),
    );
    expect(refs.map((r) => r.id)).toEqual(['a', 'b', 'c']);
  });

  it('is empty when no exporter is configured', () => {
    expect(exporterRefs(settingsWith([]))).toEqual([]);
  });
});
