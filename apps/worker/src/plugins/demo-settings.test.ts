import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AppSettingsSchema } from '@aim/core/settings';
import type { PluginType } from '@aim/core/plugins';
import { builtinRegistry, loadDropIns } from './load.ts';
import { PluginRegistry } from './registry.ts';

// demo/settings.json (Task 179, SH-08) is what `node scripts/demo.mjs up` PUTs to a fresh demo stack: it must stay a document the worker
// accepts, every instance of a type that exists with a config its type's schema takes. The settings route runs the same two checks.
const DEMO = fileURLToPath(new URL('../../../../demo/', import.meta.url));
const doc = AppSettingsSchema.parse(JSON.parse(readFileSync(`${DEMO}settings.json`, 'utf8')));

async function registry(): Promise<PluginRegistry> {
  const reg = builtinRegistry({ drop: { settings: () => ({ general: { drop_settle_s: 60, drop_rescan_s: 300, poll_interval_s: 3 } }), storedState: () => undefined } });
  await loadDropIns(`${DEMO}plugins`, reg);
  expect(reg.errors).toEqual([]);
  return reg;
}

const typeOf = (reg: PluginRegistry, list: 'exporters' | 'transforms' | 'notifiers' | 'sources', typeId: string): PluginType | undefined =>
  ({ exporters: reg.exporters, transforms: reg.transformers, notifiers: reg.notifiers, sources: reg.sources })[list].get(typeId);

describe('demo/settings.json', () => {
  it('is a settings document, with the login-free defaults of the demo and no duplicate ids', () => {
    expect(doc.general).toMatchObject({ auto_import: true, drop_settle_s: 5, inbox_events: ['job.finished', 'job.problem', 'card.removable', 'card.detected', 'system.error'] });
  });

  it.each(['exporters', 'transforms', 'notifiers', 'sources'] as const)('has only %s of known types, with configs their schemas accept', async (list) => {
    const reg = await registry();
    const problems = doc[list].flatMap((instance) => {
      const type = typeOf(reg, list, instance.type);
      if (type === undefined) return [`${instance.id}: no ${list} type "${instance.type}"`];
      const parsed = type.config.safeParse(instance.config);
      return parsed.success ? [] : [`${instance.id}: ${parsed.error.message}`];
    });
    expect(problems).toEqual([]);
  });

  it('shows what the tour needs: the card reader, a camera, two drop folders and an rclone source; the block source off', () => {
    const byId = new Map(doc.sources.map((s) => [s.id, s]));
    expect(byId.get('reader')).toMatchObject({ type: 'demo-reader', enabled: true, config: { dir: '/reader' } });
    expect(byId.get('camera')).toMatchObject({ type: 'ptp', enabled: true });
    expect(byId.get('inbox')).toMatchObject({ type: 'drop', config: { dir: '/drop/inbox', continuous: true } });
    expect(byId.get('moved')).toMatchObject({ type: 'drop', config: { dir: '/drop/moved', after_import: 'move' } });
    expect(byId.get('remote')).toMatchObject({ type: 'rclone', config: { remote: 'demo-local' } });
    expect(byId.get('block')).toMatchObject({ type: 'block', enabled: false });
  });

  it('writes every enabled folder-like exporter under /import, keeps the Immich CLI out (D34) and names no exporter "seed-folder"', () => {
    expect(doc.exporters.some((e) => e.type === 'immich-cli')).toBe(false);
    expect(doc.exporters.some((e) => e.id === 'seed-folder')).toBe(false);
    const roots = doc.exporters.flatMap((e) => (typeof e.config.root === 'string' ? [e.config.root] : []));
    expect(roots.length).toBeGreaterThan(3);
    expect(roots.filter((r) => !r.startsWith('/import/'))).toEqual([]);
  });

  it('puts the instances that list what the others did (manifest, script, webhook) after every copying one', () => {
    const order = doc.exporters.toSorted((a, b) => a.order - b.order).map((e) => e.type);
    const firstReporter = order.findIndex((t) => ['manifest', 'script', 'webhook'].includes(t));
    expect(order.slice(firstReporter).every((t) => ['manifest', 'script', 'webhook'].includes(t))).toBe(true);
  });

  it('turns on every built-in transform but the DNG one (no RAW can be made), and each instance of a group type carries its group', () => {
    const on = doc.transforms.filter((t) => t.enabled).map((t) => t.type).toSorted((a, b) => a.localeCompare(b));
    const all = ['dng', 'focus-stack', 'hdr', 'heif', 'metadata', 'panorama', 'preview-jpeg', 'share', 'timelapse', 'video'];
    expect(on).toEqual(all.filter((t) => t !== 'dng'));
    expect(doc.transforms.find((t) => t.id === 'dng')?.enabled).toBe(false);
    expect(doc.transforms.find((t) => t.id === 'panorama')?.group).toEqual({ max_gap_s: 1 });
    expect(doc.transforms.find((t) => t.id === 'focus')?.group).toEqual({ by: 'sequence', max_gap_s: 3, min_files: 4 });
  });

  it('reaches the services by their compose names and the keys scripts/demo/services.mjs accepts', () => {
    const text = readFileSync(`${DEMO}settings.json`, 'utf8');
    const hosts = new Set([...text.matchAll(/https?:\/\/([a-z-]+):\d+/g)].map((m) => m[1]));
    expect(hosts).toEqual(new Set(['demo-services', 'ntfy']));
    for (const key of ['demo-immich-key', 'demo-jellyfin-key', 'demo-gotify-key']) expect(text).toContain(key);
  });
});
