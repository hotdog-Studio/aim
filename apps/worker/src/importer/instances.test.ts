import { describe, expect, it } from 'vitest';
import { ExporterInstanceSchema } from '@aim/core/settings';
import type { ExporterInstance } from '@aim/core/settings';
import { pickInstances } from './instances.ts';

const instance = (id: string): ExporterInstance => ExporterInstanceSchema.parse({ id, type: 'folder', name: id, config: {} });
const enabled = ['nas', 'immich', 'cloud'].map(instance);

describe('pickInstances', () => {
  it('is every enabled instance when the job names none', () => {
    expect(pickInstances(enabled, undefined)).toEqual(enabled);
  });

  it('narrows to the named instances, in the enabled order', () => {
    expect(pickInstances(enabled, ['cloud', 'nas']).map((i) => i.id)).toEqual(['nas', 'cloud']);
  });

  it('ignores a named instance that is not enabled, telling the caller once per name', () => {
    const lines: string[] = [];
    const picked = pickInstances(enabled, ['nas', 'gone', 'also-gone'], (line) => lines.push(line));
    expect(picked.map((i) => i.id)).toEqual(['nas']);
    expect(lines).toEqual(['Exporter "gone" is not enabled; ignored', 'Exporter "also-gone" is not enabled; ignored']);
  });

  it('picks silently without a callback (the upload check only asks)', () => {
    expect(pickInstances(enabled, ['gone']).map((i) => i.id)).toEqual([]);
  });
});
