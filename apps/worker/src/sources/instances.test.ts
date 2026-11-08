import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import type { Source, SourceType } from '@aim/core/plugins';
import { defaultSettings, parseSettings } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { builtinRegistry } from '../plugins/load.ts';
import type { PluginRegistry } from '../plugins/registry.ts';
import { entryOf } from './entries.ts';
import type { SourceEntry } from './entries.ts';
import { ENV_DROP_INSTANCE, SourceSet } from './instances.ts';

const NONE = { mounts: false, camera: false, cameraFolders: false, removable: false };

interface Made extends Source {
  instance: string;
  config: unknown;
  stop?: () => Promise<void>;
  start?: () => void;
}

/** A source type that records what `create` made, so a test can tell a kept source from a rebuilt one. */
function recordingType(typeId: string, made: Made[], over: Partial<SourceType> = {}): SourceType {
  return {
    pluginKind: 'source',
    typeId,
    displayName: typeId,
    config: z.object({ dir: z.string().default('/x') }),
    capabilities: { ...NONE, camera: true },
    create: (instanceId, config) => {
      const source: Made = { kind: typeId, instance: instanceId, config, poll: async () => [], open: async () => Promise.reject(new Error('unused')) };
      made.push(source);
      return source;
    },
    ...over,
  };
}

/** `builtin`: the types are registered as the worker's own (a drop-in's start, stop and flow are not honoured). */
function setup(extra: Array<(made: Made[]) => SourceType> = [], env: NodeJS.ProcessEnv = {}, builtin = true) {
  const made: Made[] = [];
  const registry: PluginRegistry = builtinRegistry();
  for (const type of extra) registry.register(type(made), builtin);
  let doc: AppSettings = defaultSettings();
  const reports: string[] = [];
  const logs: string[] = [];
  const set = new SourceSet({
    registry,
    settings: () => doc,
    env,
    run: () => Promise.reject(new Error('no commands in this test')),
    log: (line) => logs.push(line),
    report: (message) => reports.push(message),
  });
  const save = (sources: unknown): void => {
    doc = parseSettings({ ...doc, sources });
  };
  const replace = (next: AppSettings): void => {
    doc = next;
  };
  return { set, made, reports, logs, save, registry, replace };
}

describe('SourceSet', () => {
  it('builds the card reader and the camera from a document without sources, named as the settings name them', () => {
    const { set } = setup();
    expect(set.entries().map((e) => [e.instance, e.name, e.source.kind, e.capabilities])).toEqual([
      ['block', 'Card reader', 'block', { mounts: true, camera: false, cameraFolders: true, removable: true }],
      ['ptp', 'Camera', 'ptp', { mounts: false, camera: true, cameraFolders: true, removable: true }],
    ]);
  });

  it('builds only the enabled instances, from their types, with the type\'s capabilities', () => {
    const { set, made, save } = setup([(m) => recordingType('nas', m)]);
    save([
      { id: 'studio', type: 'nas', name: 'Studio NAS', config: { dir: '/mnt/studio' } },
      { id: 'off', type: 'nas', name: 'Off', enabled: false },
    ]);
    const entries = set.entries();
    expect(entries.map((e) => [e.instance, e.name, e.capabilities.camera])).toEqual([['studio', 'Studio NAS', true]]);
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ instance: 'studio', config: { dir: '/mnt/studio' } });
  });

  it('reports an unknown type, an invalid config and a create() that throws once each, and builds the rest', () => {
    const { set, save, reports } = setup([
      (m) => recordingType('nas', m),
      () => recordingType('boom', [], { create: () => { throw new Error('no route to host'); } }),
      () => recordingType('strict', [], { config: z.object({ dir: z.string().min(1) }) }),
    ]);
    save([
      { id: 'a', type: 'gone', name: 'Old plugin' },
      { id: 'b', type: 'strict', name: 'Strict', config: { dir: '' } },
      { id: 'c', type: 'boom', name: 'Boom' },
      { id: 'd', type: 'nas', name: 'Fine' },
    ]);
    expect(set.entries().map((e) => e.instance)).toEqual(['d']);
    expect(reports).toHaveLength(3);
    expect(reports[0]).toBe('Source "Old plugin" (gone): unknown source type "gone"');
    expect(reports[1]).toMatch(/^Source "Strict" \(strict\): its settings are not valid \(dir: /);
    expect(reports[2]).toBe('Source "Boom" (boom): no route to host');
    // Asked again with the same settings, and again after a save that leaves them as they are, nothing more is said.
    set.entries();
    save([
      { id: 'a', type: 'gone', name: 'Old plugin' },
      { id: 'b', type: 'strict', name: 'Strict', config: { dir: '' } },
      { id: 'c', type: 'boom', name: 'Boom' },
      { id: 'd', type: 'nas', name: 'Fine' },
    ]);
    set.entries();
    expect(reports).toHaveLength(3);
  });

  it('reports again when the problem changes, and builds the instance once it is fixed', () => {
    const { set, save, reports } = setup([() => recordingType('strict', [], { config: z.object({ dir: z.string().min(1) }) })]);
    save([{ id: 'b', type: 'strict', name: 'Strict', config: { dir: '' } }]);
    set.entries();
    save([{ id: 'b', type: 'strict', name: 'Strict', config: {} }]);
    set.entries();
    expect(reports).toHaveLength(2);
    save([{ id: 'b', type: 'strict', name: 'Strict', config: { dir: '/ok' } }]);
    expect(set.entries().map((e) => e.instance)).toEqual(['b']);
    expect(reports).toHaveLength(2);
  });

  it('keeps the source of an instance whose type and settings did not change, and follows a rename', () => {
    const { set, made, save } = setup([(m) => recordingType('nas', m)]);
    save([{ id: 'a', type: 'nas', name: 'First', config: { dir: '/a' } }]);
    const before = set.entries()[0];
    save([{ id: 'a', type: 'nas', name: 'Renamed', config: { dir: '/a' } }]);
    const after = set.entries()[0];
    expect(after?.source).toBe(before?.source);
    expect(after?.name).toBe('Renamed');
    expect(made).toHaveLength(1);
  });

  it('rebuilds an instance whose settings changed, stops the old source, and drops one that was removed', async () => {
    const stopped: string[] = [];
    const withStop = (m: Made[]): SourceType =>
      recordingType('nas', m, {
        create: (instanceId, config) => {
          const source: Made = {
            kind: 'nas',
            instance: instanceId,
            config,
            poll: async () => [],
            open: async () => Promise.reject(new Error('unused')),
            stop: async () => {
              stopped.push(`${instanceId}:${JSON.stringify(config)}`);
            },
          };
          m.push(source);
          return source;
        },
      });
    const { set, made, save } = setup([withStop]);
    save([
      { id: 'a', type: 'nas', name: 'A', config: { dir: '/one' } },
      { id: 'b', type: 'nas', name: 'B', config: { dir: '/b' } },
    ]);
    const first = set.entries();
    save([{ id: 'a', type: 'nas', name: 'A', config: { dir: '/two' } }]);
    const second = set.entries();
    expect(second.map((e) => e.instance)).toEqual(['a']);
    expect(second[0]?.source).not.toBe(first[0]?.source);
    expect(made).toHaveLength(3);
    await set.stop();
    expect(stopped.toSorted()).toEqual(['a:{"dir":"/one"}', 'a:{"dir":"/two"}', 'b:{"dir":"/b"}']);
  });

  it('starts the sources that have a life of their own once started, and the ones added later', () => {
    const started: string[] = [];
    const ownLife = (m: Made[]): SourceType =>
      recordingType('walker', m, {
        create: (instanceId, config) => {
          const source: Made = {
            kind: 'walker',
            instance: instanceId,
            config,
            poll: async () => [],
            open: async () => Promise.reject(new Error('unused')),
            start: () => {
              started.push(instanceId);
            },
            stop: async () => undefined,
          };
          m.push(source);
          return source;
        },
      });
    const { set, save } = setup([ownLife]);
    save([{ id: 'a', type: 'walker', name: 'A' }]);
    set.entries();
    expect(started).toEqual([]);
    set.start();
    expect(started).toEqual(['a']);
    save([{ id: 'a', type: 'walker', name: 'A' }, { id: 'b', type: 'walker', name: 'B' }]);
    set.entries();
    expect(started).toEqual(['a', 'b']);
  });

  describe('the entries no type built have lives of their own too (202)', () => {
    /** A source that records its starts and stops under `name`. */
    function lived(name: string, calls: string[]): Source & { start(): void; stop(): Promise<void> } {
      return {
        kind: 'block',
        poll: async () => [],
        open: async () => Promise.reject(new Error('unused')),
        start: () => {
          calls.push(`start:${name}`);
        },
        stop: async () => {
          calls.push(`stop:${name}`);
        },
      };
    }

    const make = (calls: string[], fixed?: Source[], after?: SourceEntry[]) =>
      new SourceSet({
        registry: builtinRegistry(),
        settings: () => defaultSettings(),
        env: {},
        run: () => Promise.reject(new Error('no commands in this test')),
        log: () => {},
        report: (message) => calls.push(`report:${message}`),
        fixed,
        after,
      });

    it('starts and stops the sources it was given', async () => {
      const calls: string[] = [];
      const set = make(calls, [lived('given', calls)]);
      set.start();
      await set.stop();
      expect(calls).toEqual(['start:given', 'stop:given']);
    });

    it('starts and stops the entries that follow the instances', async () => {
      const calls: string[] = [];
      const set = make(calls, undefined, [entryOf(lived('after', calls), { name: 'Upload' })]);
      set.start();
      await set.stop();
      expect(calls).toEqual(['start:after', 'stop:after']);
    });

    it('stops each only once however often it is stopped', async () => {
      const calls: string[] = [];
      const set = make(calls, [lived('given', calls)]);
      set.start();
      await set.stop();
      await set.stop();
      expect(calls.filter((c) => c.startsWith('stop:'))).toEqual(['stop:given']);
    });

    it('starts the fake cards under AIM_FAKE_DEVICES, which have no life of their own, without a fault', () => {
      const set = new SourceSet({
        registry: builtinRegistry(),
        settings: () => defaultSettings(),
        env: { AIM_FAKE_DEVICES: '/cards' },
        run: () => Promise.reject(new Error('no commands in this test')),
        log: () => {},
        report: () => {},
      });
      expect(() => set.start()).not.toThrow();
    });

    it('reports a start that throws and goes on with the others', () => {
      const calls: string[] = [];
      const bad = {
        ...lived('bad', calls),
        start: (): void => {
          throw new Error('no walker');
        },
      };
      const set = make(calls, [bad, lived('good', calls)]);
      set.start();
      expect(calls).toEqual(['report:Source "block" (block): start failed: no walker', 'start:good']);
    });
  });

  it('replaces the stored instances with the fake cards under AIM_FAKE_DEVICES, and adds the camera only with AIM_PTP=1', () => {
    const fake = setup([], { AIM_FAKE_DEVICES: '/cards' });
    expect(fake.set.entries().map((e) => [e.instance, e.source.kind, e.capabilities.removable])).toEqual([['fake', 'fake', true]]);
    const both = setup([], { AIM_FAKE_DEVICES: '/cards', AIM_PTP: '1' });
    expect(both.set.entries().map((e) => e.source.kind)).toEqual(['fake', 'ptp']);
    // Not a stored list: a document that names an instance of its own is overridden too.
    both.save([{ id: 'x', type: 'block', name: 'X' }]);
    expect(both.set.entries().map((e) => e.source.kind)).toEqual(['fake', 'ptp']);
  });

  it('uses the sources it is given instead of the instances and the fake cards', () => {
    const given: Source = { kind: 'block', poll: async () => [], open: async () => Promise.reject(new Error('unused')) };
    const set = new SourceSet({
      registry: builtinRegistry(),
      settings: () => defaultSettings(),
      env: { AIM_FAKE_DEVICES: '/cards' },
      run: () => Promise.reject(new Error('unused')),
      log: () => undefined,
      report: () => undefined,
      fixed: [given],
    });
    expect(set.entries().map((e) => e.source)).toEqual([given]);
  });

  it('adds the environment\'s drop folder after the instances, and the upload source last', () => {
    const upload = entryOf({ kind: 'upload', poll: async () => [], open: async () => Promise.reject(new Error('unused')) }, { name: 'Upload' });
    const made: Made[] = [];
    const registry = builtinRegistry();
    registry.register(recordingType('nas', made));
    const set = new SourceSet({
      registry,
      settings: () => parseSettings({ sources: [{ id: 'a', type: 'nas', name: 'A' }] }),
      env: { AIM_DROP_DIR: '/drop' },
      run: () => Promise.reject(new Error('unused')),
      log: () => undefined,
      report: () => undefined,
      after: [upload],
    });
    expect(set.entries().map((e) => [e.instance, e.name])).toEqual([['a', 'A'], [ENV_DROP_INSTANCE, 'Drop folder'], ['upload', 'Upload']]);
    expect(set.drop?.kind).toBe('drop');
    expect(set.entries()[1]?.flow).toBe('drop');
  });

  it('leaves out a drop instance whose dir holds a folder exporter root, once, logs each clash, and builds it once the root moves', () => {
    const { set, reports, logs, replace } = setup();
    const drop = [{ id: 'phone', type: 'drop', name: 'Phone sync', config: { dir: '/srv/drop' } }];
    const folder = (root: string) => ({ id: 'nas', type: 'folder', name: 'NAS', config: { root } });
    replace(parseSettings({ exporters: [folder('/srv/drop/out')], sources: drop }));
    expect(set.entries().map((e) => e.instance)).toEqual([]);
    set.entries();
    expect(reports).toEqual(['Source "Phone sync" (drop): exporter NAS root /srv/drop/out overlaps the drop folder /srv/drop']);
    expect(logs).toEqual(['settings: exporter NAS root /srv/drop/out overlaps the drop folder /srv/drop']);
    replace(parseSettings({ exporters: [folder('/srv/inbox')], sources: drop }));
    expect(set.entries().map((e) => e.instance)).toEqual(['phone']);
    expect(reports).toHaveLength(1);
  });

  it('reports a built-in source whose start() throws once, and keeps polling it and the others', () => {
    const { set, save, reports, registry } = setup([(m) => recordingType('nas', m)]);
    const starts: string[] = [];
    registry.register(
      recordingType('walker', [], {
        create: (instanceId, config) =>
          ({
            kind: 'walker',
            instance: instanceId,
            config,
            poll: async () => [],
            open: async () => Promise.reject(new Error('unused')),
            start: () => {
              starts.push(instanceId);
              throw new Error('cannot watch');
            },
          }) as Made,
      }),
      true,
    );
    save([{ id: 'w', type: 'walker', name: 'Walker' }, { id: 'n', type: 'nas', name: 'Fine' }]);
    expect(() => set.start()).not.toThrow();
    expect(set.entries().map((e) => e.instance)).toEqual(['w', 'n']);
    expect(reports).toEqual(['Source "Walker" (walker): start failed: cannot watch']);
    save([{ id: 'w', type: 'walker', name: 'Walker' }, { id: 'n', type: 'nas', name: 'Fine' }, { id: 'n2', type: 'nas', name: 'More' }]);
    expect(() => set.entries()).not.toThrow();
    expect(starts).toEqual(['w']);
    expect(reports).toHaveLength(1);
  });

  it('never calls a start() or stop() a drop-in\'s object happens to have', async () => {
    const calls: string[] = [];
    const { set, save } = setup([
      (m) =>
        recordingType('plugin', m, {
          create: (instanceId, config) =>
            ({
              kind: 'plugin',
              instance: instanceId,
              config,
              poll: async () => [],
              open: async () => Promise.reject(new Error('unused')),
              start: () => {
                calls.push('start');
                throw new Error('not the worker\'s to call');
              },
              stop: async () => {
                calls.push('stop');
              },
            }) as Made,
        }),
    ], {}, false);
    save([{ id: 'p', type: 'plugin', name: 'Plugin' }]);
    set.start();
    expect(set.entries().map((e) => e.instance)).toEqual(['p']);
    save([]);
    set.entries();
    await set.stop();
    expect(calls).toEqual([]);
  });

  it('gives a drop-in source no flow, even when its source claims one', () => {
    const claims = (m: Made[]): SourceType =>
      recordingType('claims', m, {
        create: (instanceId, config) => {
          const source = { kind: 'claims', instance: instanceId, config, flow: 'drop', poll: async () => [], open: async () => Promise.reject(new Error('unused')) };
          return source as Made;
        },
      });
    const { set, save } = setup([claims], {}, false);
    save([{ id: 'a', type: 'claims', name: 'A' }]);
    expect(set.entries()[0]?.flow).toBeUndefined();
  });

  it('has no drop folder while AIM_DROP_DIR is unset', () => {
    const { set } = setup();
    expect(set.drop).toBeUndefined();
  });

  it('is not rebuilt by a read that finds the same settings', () => {
    const { set } = setup();
    const first = set.entries();
    expect(set.entries()).toBe(first);
    expect(first).toHaveLength(2);
  });
});
