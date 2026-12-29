import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import type { ExporterType } from '@aim/core/plugins';
import { AppSettingsSchema } from '@aim/core/settings';
import { ROOT_STAT_TIMEOUT_MS } from './fsutil.ts';
import { missingPaths } from './missing-paths.ts';
import { PluginRegistry } from './plugins/registry.ts';

// The folder check is bounded: a path whose stat never answers (a share that is down) counts as missing once the bound passes, all paths asked together.
const place: ExporterType = {
  pluginKind: 'exporter',
  typeId: 'place',
  displayName: 'Place',
  config: z.object({ root: z.string().meta({ widget: 'dir' }) }),
  create: () => ({ validate: async () => [], export: async function* () {} }),
};

const registry = new PluginRegistry();
registry.register(place);

const documentOf = (roots: Record<string, string>) =>
  AppSettingsSchema.parse({ exporters: Object.entries(roots).map(([id, root]) => ({ id, type: 'place', name: id, config: { root } })) });

/** A stat whose answer is chosen per path; a path not named never settles. Records what it was asked. */
function fakeStat(answers: Record<string, 'there' | 'ENOENT' | 'EACCES' | 'ENAMETOOLONG' | 'EINVAL'>) {
  const asked: string[] = [];
  const stat = (file: string): Promise<unknown> => {
    asked.push(file);
    const answer = answers[file];
    if (answer === undefined) return new Promise(() => {});
    return answer === 'there' ? Promise.resolve({}) : Promise.reject(Object.assign(new Error(answer), { code: answer }));
  };
  return { stat, asked };
}

/** A timer that fires by hand, remembering each bound it was set for. */
function handTimer() {
  const fire: Array<() => void> = [];
  const bounds: number[] = [];
  const timer = (fn: () => void, ms: number) => {
    fire.push(fn);
    bounds.push(ms);
    return () => {};
  };
  return { timer, fire, bounds };
}

describe('missingPaths', () => {
  it('reports a path whose stat never answers once the bound has passed, and one that answers or is refused as before', async () => {
    const { stat } = fakeStat({ '/there': 'there', '/gone': 'ENOENT', '/denied': 'EACCES' });
    const { timer, fire, bounds } = handTimer();
    const result = missingPaths(documentOf({ a: '/there', b: '/gone', c: '/hangs', d: '/denied' }), registry, {}, { stat, timer });
    // Every path was asked at once, each under the worker's root bound.
    await Promise.resolve();
    expect(bounds).toEqual([ROOT_STAT_TIMEOUT_MS, ROOT_STAT_TIMEOUT_MS, ROOT_STAT_TIMEOUT_MS, ROOT_STAT_TIMEOUT_MS]);
    fire[2]!();
    expect(await result).toEqual([
      { list: 'exporters', id: 'b', field: 'root', path: '/gone' },
      { list: 'exporters', id: 'c', field: 'root', path: '/hangs' },
    ]);
  });

  it('takes one bound for two paths that never answer, not two', async () => {
    const { stat, asked } = fakeStat({});
    const { timer, fire, bounds } = handTimer();
    const result = missingPaths(documentOf({ a: '/hangs-1', b: '/hangs-2' }), registry, {}, { stat, timer });
    // Both stats are open and both timers set before either bound has passed.
    expect(asked).toEqual(['/hangs-1', '/hangs-2']);
    expect(bounds).toEqual([ROOT_STAT_TIMEOUT_MS, ROOT_STAT_TIMEOUT_MS]);
    for (const fireOne of fire) fireOne();
    expect((await result).map((m) => m.id)).toEqual(['a', 'b']);
  });

  it('counts a path that is refused for its permission as there, as it did', async () => {
    const { stat } = fakeStat({ '/denied': 'EACCES' });
    const { timer } = handTimer();
    expect(await missingPaths(documentOf({ a: '/denied' }), registry, {}, { stat, timer })).toEqual([]);
  });

  it('counts a name that cannot exist here, too long or not a name, as missing', async () => {
    const { stat } = fakeStat({ '/too-long': 'ENAMETOOLONG', '/not-a-name': 'EINVAL' });
    const { timer } = handTimer();
    const missing = await missingPaths(documentOf({ a: '/too-long', b: '/not-a-name' }), registry, {}, { stat, timer });
    expect(missing.map((m) => m.id)).toEqual(['a', 'b']);
  });

  it('finds a marked field inside a list of objects and one that is nullable, and reports each by its dotted field', async () => {
    const nested: ExporterType = {
      pluginKind: 'exporter',
      typeId: 'nested',
      displayName: 'Nested',
      config: z.object({
        outputs: z.array(z.object({ dir: z.string().meta({ widget: 'dir' }) })),
        key_file: z.string().meta({ widget: 'file' }).nullable().optional(),
      }),
      create: () => ({ validate: async () => [], export: async function* () {} }),
    };
    const nestedRegistry = new PluginRegistry();
    nestedRegistry.register(nested);
    const app = AppSettingsSchema.parse({
      exporters: [{ id: 'n', type: 'nested', name: 'n', config: { outputs: [{ dir: '/gone-1' }, { dir: '/there' }, { dir: '/gone-2' }], key_file: '/gone-key' } }],
    });
    const { stat } = fakeStat({ '/gone-1': 'ENOENT', '/there': 'there', '/gone-2': 'ENOENT', '/gone-key': 'ENOENT' });
    const { timer } = handTimer();
    expect(await missingPaths(app, nestedRegistry, {}, { stat, timer })).toEqual([
      { list: 'exporters', id: 'n', field: 'outputs.0.dir', path: '/gone-1' },
      { list: 'exporters', id: 'n', field: 'outputs.2.dir', path: '/gone-2' },
      { list: 'exporters', id: 'n', field: 'key_file', path: '/gone-key' },
    ]);
  });

  it('never asks about a network folder, whatever the platform: its stat is not called', async () => {
    const { stat, asked } = fakeStat({ '/there': 'there', '\\\\?\\C:\\photos': 'ENOENT' });
    const { timer } = handTimer();
    const doc = documentOf({
      a: '\\\\nas\\photos',
      b: '//nas/share',
      c: '\\\\?\\UNC\\nas\\photos',
      d: '\\\\.\\UNC\\nas\\photos',
      e: '  \\\\nas\\padded  ',
      f: '/there',
      g: '\\\\?\\C:\\photos',
      h: '\\??\\UNC\\nas\\photos',
      i: '\\\\?\\GLOBALROOT\\Device\\Mup\\nas\\photos',
      j: '/??/UNC/nas/photos',
    });
    const missing = await missingPaths(doc, registry, {}, { stat, timer });
    // Only the local ones were asked; a drive path in the long form is one of them. The network ones are not reported either: nothing was learnt about them.
    expect(asked).toEqual(['/there', '\\\\?\\C:\\photos']);
    expect(missing.map((one) => one.id)).toEqual(['g']);
  });

  it('looks only at the items it is told of, and at none of the others', async () => {
    const { stat, asked } = fakeStat({ '/a': 'ENOENT', '/b': 'ENOENT', '/c': 'there' });
    const { timer } = handTimer();
    const doc = documentOf({ a: '/a', b: '/b', c: '/c' });
    const missing = await missingPaths(doc, registry, {}, { stat, timer }, new Set(['exporters:a', 'exporters:c']));
    expect(asked).toEqual(['/a', '/c']);
    expect(missing.map((one) => one.id)).toEqual(['a']);
    expect(await missingPaths(doc, registry, {}, { stat, timer }, new Set())).toEqual([]);
  });

  it('looks at each distinct path once, and reports every item that names it', async () => {
    const { stat, asked } = fakeStat({ '/shared': 'ENOENT', '/other': 'there' });
    const { timer } = handTimer();
    const missing = await missingPaths(documentOf({ a: '/shared', b: '/shared', c: '/other', d: ' /shared ' }), registry, {}, { stat, timer });
    expect(asked).toEqual(['/shared', '/other']);
    expect(missing.map((one) => one.id)).toEqual(['a', 'b', 'd']);
  });

  it('starts no second stat of a path whose first is still open, and counts that path as missing', async () => {
    const { stat, asked } = fakeStat({ '/free': 'there' });
    const { timer, fire } = handTimer();
    const open = new Set<string>();
    const first = missingPaths(documentOf({ a: '/hangs' }), registry, {}, { stat, timer, open });
    await Promise.resolve();
    fire[0]!();
    expect((await first).map((one) => one.id)).toEqual(['a']);
    expect(asked).toEqual(['/hangs']);
    // The stat of the first call never settled: the second call's path is missing at once, with no stat and no bound of its own.
    const again = await missingPaths(documentOf({ b: '/hangs', c: '/free' }), registry, {}, { stat, timer, open });
    expect(asked).toEqual(['/hangs', '/free']);
    expect(again.map((one) => one.id)).toEqual(['b']);
  });

  it('forgets a path once its stat has settled, so the next call asks again', async () => {
    const asked: string[] = [];
    const stat = (file: string): Promise<unknown> => {
      asked.push(file);
      return Promise.resolve({});
    };
    const { timer } = handTimer();
    const open = new Set<string>();
    expect(await missingPaths(documentOf({ a: '/there' }), registry, {}, { stat, timer, open })).toEqual([]);
    expect(await missingPaths(documentOf({ a: '/there' }), registry, {}, { stat, timer, open })).toEqual([]);
    expect(asked).toEqual(['/there', '/there']);
    expect(open.size).toBe(0);
  });
});
