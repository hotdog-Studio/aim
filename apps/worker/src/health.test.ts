import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { z } from 'zod';
import { migrateDb, openDb, settings as settingsTable } from '@aim/core/db';
import type { AimEvent, HealthView, StateSnapshot } from '@aim/core/events';
import { formatBytes } from '@aim/core/notifications';
import type { NotifyEvent } from '@aim/core/notifications';
import type { ExporterType, TestResult } from '@aim/core/plugins';
import { AppSettingsSchema } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { folderExporter } from './exporters/folder.ts';
import { IMMICH_SDK_MAJOR, immichExporter } from './exporters/immich.ts';
import { HealthMonitor } from './health.ts';
import { INSTALL_ON_LINUX } from './tool-needs.ts';
import type { HealthMonitorDeps } from './health.ts';
import { PluginRegistry } from './plugins/registry.ts';

const T0 = Date.parse('2026-10-29T10:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const MINUTE = 60_000;

let clock: number;
let dir: string;
let registry: PluginRegistry;
let settings: AppSettings;
/** Instance ids whose `test()` ran, in call order. */
let tested: string[];
let testImpl: () => Promise<TestResult>;
let dispatched: NotifyEvent[];
let notifierResults: HealthView['notifiers'];
let monitor: HealthMonitor | undefined;
/** The tools the stub lookup finds, by name, with their paths; none by default. */
let foundTools: Record<string, string>;

const stubImmich: ExporterType = {
  pluginKind: 'exporter',
  typeId: 'immich',
  displayName: 'Immich (stub)',
  config: z.object({ url: z.url() }),
  supportsTest: true,
  create: (id) => ({
    validate: async () => [],
    test: () => {
      tested.push(id);
      return testImpl();
    },
    export: async function* () {},
  }),
};

beforeEach(async () => {
  clock = T0;
  dir = await mkdtemp(path.join(tmpdir(), 'aim-health-'));
  registry = new PluginRegistry();
  registry.register(stubImmich);
  registry.register(folderExporter);
  tested = [];
  testImpl = async () => ({ ok: true, message: 'Immich 1.2.3 as Admin' });
  dispatched = [];
  notifierResults = {};
  foundTools = {};
});

afterEach(async () => {
  monitor?.stop();
  monitor = undefined;
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

function monitorWith(exporters: unknown[], extra: Partial<HealthMonitorDeps> = {}): HealthMonitor {
  settings = AppSettingsSchema.parse({ exporters });
  monitor = new HealthMonitor({
    registry,
    settings: () => settings,
    notify: {
      dispatch: (ev) => {
        dispatched.push(ev);
      },
      lastResults: () => notifierResults,
    },
    version: '1.5.0',
    schema: 7,
    now: () => new Date(clock),
    resolveTool: async (name) => (name in foundTools ? { name, path: foundTools[name]!, via: 'path', runnable: true } : undefined),
    log: () => undefined,
    ...extra,
  });
  return monitor;
}

const immich = (extra: Record<string, unknown> = {}) => ({
  id: 'im1',
  type: 'immich',
  name: 'Immich',
  config: { url: 'http://immich.local' },
  ...extra,
});
const nas = (root: string, extra: Record<string, unknown> = {}) => ({
  id: 'nas',
  type: 'folder',
  name: 'NAS',
  config: { root },
  ...extra,
});

describe('HealthMonitor', () => {
  it('view() before the first check: version, schema, empty maps and the notifier results', () => {
    notifierResults = { phone: { ok: true, at: iso(T0) } };
    expect(monitorWith([immich(), nas(dir)]).view()).toEqual({
      worker_version: '1.5.0',
      schema: 7,
      immich: {},
      roots: {},
      tools: [],
      tools_checked: false,
      notifiers: { phone: { ok: true, at: iso(T0) } },
      settings_repairs: [],
    });
    expect(tested).toEqual([]);
  });

  describe('the settings repairs', () => {
    it('are the settings store’s, read at every view(); none without a source of them', () => {
      expect(monitorWith([]).view().settings_repairs).toEqual([]);
      let repairs = ['exporters[0]: Invalid input; this one is not in use'];
      const m = monitorWith([], { repairs: () => repairs });
      expect(m.view().settings_repairs).toEqual(repairs);
      repairs = [];
      expect(m.view().settings_repairs).toEqual([]);
    });

    it('show ten at most, then how many more there are', () => {
      const many = Array.from({ length: 13 }, (_, i) => `exporters[${i}]: Invalid input; this one is not in use`);
      const shown = monitorWith([], { repairs: () => many }).view().settings_repairs;
      expect(shown).toEqual([...many.slice(0, 10), 'and 3 more']);
    });

    it('push a state frame when they change, and not again while they stay', async () => {
      let repairs: string[] = [];
      const changes: HealthView[] = [];
      const m = monitorWith([], { repairs: () => repairs, onChange: (v) => changes.push(v) });
      await m.check();
      changes.length = 0; // the first check brings the tools list (one frame); the repairs are what is asserted here
      repairs = ['exporters[0]: Invalid input; this one is not in use'];
      await m.check();
      await m.check();
      expect(changes.map((v) => v.settings_repairs)).toEqual([repairs]);
      repairs = [];
      await m.check();
      expect(changes.map((v) => v.settings_repairs)).toEqual([['exporters[0]: Invalid input; this one is not in use'], []]);
    });
  });

  describe('the tools report', () => {
    const dnglabTransform = (extra: Record<string, unknown> = {}) => ({ id: 'dng1', type: 'dng', name: 'DNG', config: {}, ...extra });
    const withTransforms = (transforms: unknown[], extra: Partial<HealthMonitorDeps> = {}): HealthMonitor => {
      const m = monitorWith([], extra);
      settings = AppSettingsSchema.parse({ transforms, sources: [] });
      return m;
    };

    it('is empty before the first check, then lists every tool with its path or its absence', async () => {
      foundTools = { ffmpeg: '/usr/bin/ffmpeg' };
      const m = monitorWith([], { platform: 'linux' });
      expect(m.view().tools).toEqual([]);
      expect(m.view().tools_checked).toBe(false);
      await m.check();
      expect(m.view().tools_checked).toBe(true);
      const { tools } = m.view();
      expect(tools.find((t) => t.name === 'ffmpeg')).toEqual({
        name: 'ffmpeg',
        found: true,
        path: '/usr/bin/ffmpeg',
        neededBy: expect.arrayContaining([{ kind: 'core', typeId: 'thumbnails', enabled: true }]),
      });
      // A missing tool on Linux carries what to install; this monitor was given no word that the fetch command exists, so nothing says to fetch.
      expect(tools.find((t) => t.name === 'dnglab')).toEqual({ name: 'dnglab', found: false, install: INSTALL_ON_LINUX.dnglab, neededBy: [{ kind: 'transform', typeId: 'dng', enabled: false }] });
    });

    it('says the report was not made, rather than that there are no tools, when the first report fails; a later one that works says it was', async () => {
      let broken = true;
      const m = monitorWith([], { log: () => undefined, resolveTool: async (name) => { if (broken) throw new Error('lookup failed'); return { name, path: `/usr/bin/${name}`, via: 'path', runnable: true }; } });
      await m.check();
      expect(m.view()).toMatchObject({ tools: [], tools_checked: false });
      broken = false;
      await m.check();
      expect(m.view().tools_checked).toBe(true);
      expect(m.view()).not.toHaveProperty('tools_error');
    });

    it('carries the reason while no report has been made, so the page says the check failed and not that it is still checking; it goes with the first report', async () => {
      let broken = true;
      const m = monitorWith([], { log: () => undefined, resolveTool: async (name) => { if (broken) throw new Error('lookup failed'); return { name, path: `/usr/bin/${name}`, via: 'path', runnable: true }; } });
      expect(m.view()).not.toHaveProperty('tools_error');
      await m.check();
      expect(m.view()).toMatchObject({ tools_checked: false, tools_error: 'lookup failed' });
      await m.check();
      expect(m.view().tools_error).toBe('lookup failed');
      broken = false;
      await m.check();
      expect(m.view()).toMatchObject({ tools_checked: true });
      expect(m.view()).not.toHaveProperty('tools_error');
      broken = true;
      await m.check();
      expect(m.view()).toMatchObject({ tools_checked: true });
      expect(m.view()).not.toHaveProperty('tools_error');
    });

    it('sends the failure reason as one plain line: control characters, an escape and a bidi override become spaces, then it is cut', async () => {
      const message = 'first\nsecond \u001b[31mred\u001b[0m \u202Eevil\u2028end';
      const m = monitorWith([], { log: () => undefined, resolveTool: async () => { throw new Error(message); } });
      await m.check();
      expect(m.view().tools_error).toBe('first second [31mred [0m evil end');
      const long = monitorWith([], { log: () => undefined, resolveTool: async () => { throw new Error('x'.repeat(500)); } });
      await long.check();
      expect(long.view().tools_error).toBe('x'.repeat(200));
    });

    it('marks a feature enabled from the stored instances', async () => {
      const m = withTransforms([dnglabTransform()]);
      await m.check();
      expect(m.view().tools.find((t) => t.name === 'dnglab')?.neededBy).toEqual([{ kind: 'transform', typeId: 'dng', enabled: true }]);
    });

    it('reports a .cmd shim as not found, with the problem', async () => {
      const m = monitorWith([], { resolveTool: async (name) => ({ name, path: `C:\\npm\\${name}.cmd`, via: 'path', runnable: false, reason: 'cmd-shim' }) });
      await m.check();
      expect(m.view().tools[0]).toMatchObject({ found: false, problem: 'cmd-shim', path: expect.stringMatching(/\.cmd$/) });
    });

    it('is refreshed at each check: a tool installed in between shows at the next one, and pushes one state frame', async () => {
      const changes: HealthView[] = [];
      const m = withTransforms([dnglabTransform()], { onChange: (v) => changes.push(v) });
      await m.check();
      changes.length = 0;
      foundTools = { dnglab: '/opt/dnglab' };
      await m.check();
      await m.check();
      expect(changes).toHaveLength(1);
      expect(changes[0]?.tools.find((t) => t.name === 'dnglab')).toMatchObject({ found: true, path: '/opt/dnglab' });
    });

    it('on a Linux desktop (AIM_DESKTOP=1) the card reader of the volumes type needs lsblk, and no tool is offered an install text', async () => {
      const volumes = AppSettingsSchema.parse({ sources: [{ id: 'volumes', type: 'volumes', name: 'Card reader' }] });
      const desktop = monitorWith([], { platform: 'linux', env: { AIM_DESKTOP: '1' }, settings: () => volumes });
      await desktop.check();
      expect(desktop.view().tools.find((t) => t.name === 'lsblk')).toEqual({
        name: 'lsblk',
        found: false,
        neededBy: [{ kind: 'source', typeId: 'volumes', enabled: true }],
      });
      expect(desktop.view().tools.some((t) => 'install' in t)).toBe(false);
      expect(desktop.view().tools.some((t) => ['blkid', 'mount', 'umount', 'blockdev'].includes(t.name))).toBe(false);
      const server = monitorWith([], { platform: 'linux', env: {}, settings: () => volumes });
      await server.check();
      expect(server.view().tools.find((t) => t.name === 'lsblk')).toMatchObject({ neededBy: [{ kind: 'source', typeId: 'block', enabled: false }], install: expect.any(String) });
    });

    it('asks only the lookup: it starts nothing, once per tool per check', async () => {
      const asked: string[] = [];
      const m = monitorWith([], { resolveTool: async (name) => { asked.push(name); return undefined; } });
      await m.check();
      expect(asked).toHaveLength(m.view().tools.length);
      expect(new Set(asked).size).toBe(asked.length);
    });

    it('does not wait for a slow Immich test: the tools are in the view while it is still running', async () => {
      foundTools = { ffmpeg: '/usr/bin/ffmpeg' };
      const gate = Promise.withResolvers<TestResult>();
      testImpl = () => gate.promise;
      const m = monitorWith([immich()]);
      const pending = m.check();
      await vi.waitFor(() => expect(m.view().tools.length).toBeGreaterThan(0));
      expect(m.view().tools.find((t) => t.name === 'ffmpeg')).toMatchObject({ found: true });
      expect(m.view().immich).toEqual({});
      gate.resolve({ ok: true, message: 'Immich 1.2.3 as Admin' });
      await pending;
      expect(m.view().immich.im1?.ok).toBe(true);
      expect(m.view().tools.find((t) => t.name === 'ffmpeg')).toMatchObject({ found: true });
    });

    it('keeps the last report when the lookup throws', async () => {
      foundTools = { ffmpeg: '/usr/bin/ffmpeg' };
      let broken = false;
      const m = monitorWith([], { resolveTool: async (name) => { if (broken) throw new Error('disk gone'); return name in foundTools ? { name, path: foundTools[name]!, via: 'path', runnable: true } : undefined; } });
      await m.check();
      const before = m.view().tools;
      broken = true;
      await m.check();
      expect(m.view().tools).toEqual(before);
    });

    it('today: the view holds no tools while the first report\'s lookups run (a state asked then holds an empty list), and the whole report once they end', async () => {
      const gate = Promise.withResolvers<void>();
      const m = monitorWith([], {
        resolveTool: async (name) => {
          await gate.promise;
          return { name, path: `/opt/${name}`, via: 'path', runnable: true };
        },
      });
      const first = m.check();
      await Promise.resolve();
      expect(m.view().tools).toEqual([]);
      gate.resolve();
      await first;
      expect(m.view().tools.length).toBeGreaterThan(10);
    });

    it('logs a tools report that fails, once per distinct message, and keeps the last report standing', async () => {
      foundTools = { ffmpeg: '/usr/bin/ffmpeg' };
      let failure: string | undefined;
      const lines: string[] = [];
      const m = monitorWith([], {
        log: (line) => lines.push(line),
        resolveTool: async (name) => {
          if (failure !== undefined) throw new Error(failure);
          return name in foundTools ? { name, path: foundTools[name]!, via: 'path', runnable: true } : undefined;
        },
      });
      await m.check();
      const before = m.view().tools;
      expect(lines).toEqual([]);
      failure = 'disk gone';
      await m.check();
      await m.check();
      await m.check();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('tools report');
      expect(lines[0]).toContain('disk gone');
      expect(m.view().tools).toEqual(before);
      failure = 'access denied';
      await m.check();
      await m.check();
      expect(lines).toHaveLength(2);
      expect(lines[1]).toContain('access denied');
      // A report that works again clears the memory: the same failure after it is news again.
      failure = undefined;
      await m.check();
      failure = 'access denied';
      await m.check();
      expect(lines).toHaveLength(3);
      expect(lines[2]).toContain('access denied');
    });

    it('does not log once per interval for ever when failures take turns: the last 8 distinct messages are remembered, so a ninth one evicts the oldest', async () => {
      let failure = 'A';
      const lines: string[] = [];
      const m = monitorWith([], {
        log: (line) => lines.push(line),
        resolveTool: async () => {
          throw new Error(failure);
        },
      });
      for (const next of ['A', 'B', 'A', 'B', 'A', 'B']) {
        failure = next;
        await m.check();
      }
      expect(lines).toHaveLength(2);
      for (const next of ['C', 'D', 'E', 'F', 'G', 'H']) {
        failure = next;
        await m.check();
      }
      expect(lines).toHaveLength(8);
      // A to H are remembered: A is not said again; the ninth message, I, pushes A out, and A is then news.
      failure = 'A';
      await m.check();
      expect(lines).toHaveLength(8);
      failure = 'I';
      await m.check();
      expect(lines).toHaveLength(9);
      failure = 'A';
      await m.check();
      expect(lines).toHaveLength(10);
      expect(lines[9]).toContain(': A');
    });

    it('logs a settings read that fails in a check, once per distinct message, and keeps the last result', async () => {
      foundTools = { ffmpeg: '/usr/bin/ffmpeg' };
      const lines: string[] = [];
      const good = AppSettingsSchema.parse({ exporters: [] });
      let unreadable: string | undefined;
      const m = monitorWith([], {
        log: (line) => lines.push(line),
        settings: () => {
          if (unreadable !== undefined) throw new Error(unreadable);
          return good;
        },
      });
      await m.check();
      const before = m.view().tools;
      expect(before.length).toBeGreaterThan(0);
      unreadable = 'settings not ready';
      await m.check();
      await m.check();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('settings');
      expect(lines[0]).toContain('settings not ready');
      expect(m.view().tools).toEqual(before);
      unreadable = undefined;
      await m.check();
      expect(lines).toHaveLength(1);
    });

    it.each(['win32', 'linux'] as const)('offers the fetch on %s only when the monitor was told the worker runs from a checkout with the command, and says so for no one else', async (platform) => {
      settings = AppSettingsSchema.parse({});
      const fetchables = async (toolFetch?: { arch: string; checkout: boolean }): Promise<string[]> => {
        const m = monitorWith([], { platform, toolFetch });
        await m.check();
        return m.view().tools.filter((t) => t.fetchable === true).map((t) => t.name);
      };
      expect((await fetchables({ arch: 'x64', checkout: true })).toSorted()).toContain('ffmpeg');
      expect(await fetchables({ arch: 'x64', checkout: false })).toEqual([]);
      expect(await fetchables()).toEqual([]);
    });

    it.each([
      { platform: 'win32' as const, unavailable: ['blkid', 'blockdev', 'gphoto2', 'lsblk', 'mount', 'umount'] },
      { platform: 'linux' as const, unavailable: [] },
    ])('marks the tools only the Linux device sources use unavailable on $platform, from the monitor’s platform', async ({ platform, unavailable }) => {
      const m = monitorWith([], { platform });
      settings = AppSettingsSchema.parse({});
      await m.check();
      expect(m.view().tools.filter((t) => t.unavailable === true).map((t) => t.name).toSorted()).toEqual(unavailable);
    });

    it('marks Hugin\u2019s eight tools unavailable on win32 only when the fetch recorded that its installer did not unpack (the injected record), and not otherwise', async () => {
      settings = AppSettingsSchema.parse({});
      const without = monitorWith([], { platform: 'win32' });
      await without.check();
      expect(without.view().tools.filter((t) => t.unavailable === true).map((t) => t.name)).not.toContain('enfuse');
      const recorded = monitorWith([], { platform: 'win32', notUnpacked: () => new Set(['hugin']) });
      await recorded.check();
      expect(recorded.view().tools.filter((t) => t.unavailable === true).map((t) => t.name)).toContain('enfuse');
      const linux = monitorWith([], { platform: 'linux', notUnpacked: () => new Set(['hugin']) });
      await linux.check();
      expect(linux.view().tools.some((t) => t.unavailable === true)).toBe(false);
    });

    it('reports a tool the installer left out as `left_out` (the injected record), not as missing, and not at all on a Linux checkout with no record', async () => {
      settings = AppSettingsSchema.parse({});
      const m = monitorWith([], { platform: 'win32', leftOut: () => new Set(['ffmpeg', 'ffprobe']), toolFetch: { arch: 'x64', checkout: false, bundled: true } });
      await m.check();
      const tools = m.view().tools;
      expect(tools.find((t) => t.name === 'ffmpeg')).toMatchObject({ found: false, left_out: true });
      expect(tools.find((t) => t.name === 'ffmpeg')).not.toHaveProperty('shipped');
      expect(tools.find((t) => t.name === 'rclone')).toMatchObject({ found: false, shipped: true });
      const plain = monitorWith([], { platform: 'linux' });
      await plain.check();
      expect(plain.view().tools.some((t) => 'left_out' in t)).toBe(false);
    });

    it('reads the fetch record from the environment the monitor was built with, as the lookups do, not from the process', async () => {
      const bundled = await mkdtemp(path.join(tmpdir(), 'aim-health-bundled-'));
      try {
        await writeFile(path.join(bundled, '.fetch-state.json'), JSON.stringify({ schema: 1, tools: { hugin: { status: 'not-unpacked' } } }));
        settings = AppSettingsSchema.parse({});
        const m = monitorWith([], { platform: 'win32', env: { AIM_BUNDLED_TOOLS_DIR: bundled } });
        await m.check();
        expect(m.view().tools.filter((t) => t.unavailable === true).map((t) => t.name)).toContain('enfuse');
      } finally {
        await rm(bundled, { recursive: true, force: true });
      }
    });

    it('uses the worker’s own resolver when none is injected (nothing is started: no throw, one entry per tool)', async () => {
      const m = monitorWith([], { resolveTool: undefined });
      await m.check();
      expect(m.view().tools.length).toBeGreaterThan(10);
    });
  });

  it('tests each enabled Immich instance; a disabled one is left out', async () => {
    const m = monitorWith([immich(), immich({ id: 'im2', enabled: false })]);
    await m.check();
    expect(tested).toEqual(['im1']);
    expect(m.view().immich).toEqual({
      im1: { ok: true, message: 'Immich 1.2.3 as Admin', checked_at: iso(T0) },
    });
  });

  it('a test() that rejects, or throws, is ok false with its message', async () => {
    testImpl = () => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:2283'));
    const m = monitorWith([immich()]);
    await m.check();
    expect(m.view().immich).toEqual({
      im1: { ok: false, message: 'connect ECONNREFUSED 127.0.0.1:2283', checked_at: iso(T0) },
    });

    testImpl = () => {
      throw new Error('no client');
    };
    clock = T0 + MINUTE;
    await m.check();
    expect(m.view().immich).toEqual({ im1: { ok: false, message: 'no client', checked_at: iso(T0 + MINUTE) } });
  });

  it('a test() still pending after 15 s is ok false: Timed out after 15 s', async () => {
    vi.useFakeTimers({ now: T0 });
    testImpl = () => new Promise<TestResult>(() => {});
    const m = monitorWith([immich()]);
    const done = m.check();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(m.view().immich).toEqual({});
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(m.view().immich).toEqual({ im1: { ok: false, message: 'Timed out after 15 s', checked_at: iso(T0) } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an Immich instance whose config does not parse is ok false and never tested', async () => {
    const m = monitorWith([immich({ config: { url: 'not a url' } })]);
    await m.check();
    expect(tested).toEqual([]);
    expect(m.view().immich.im1).toEqual({
      ok: false,
      message: expect.stringMatching(/^Invalid settings: url: /),
      checked_at: iso(T0),
    });
  });

  it('reports each enabled folder root with its free space and mount state', async () => {
    const m = monitorWith([nas(dir), nas(dir, { id: 'off', enabled: false })], { lowDiskBytes: 0 });
    await m.check();
    // A temp dir sits on the filesystem the root is mounted from, not on a mount of its own.
    expect(m.view().roots).toEqual({ nas: { path: dir, free_bytes: expect.any(Number), mounted: false } });
    expect(m.view().roots.nas?.free_bytes).toBeGreaterThan(0);
    expect(dispatched).toEqual([]);
  });

  it('reports a root that is the filesystem root itself as not mounted: that is the container disk', async () => {
    const top = path.parse(dir).root;
    const m = monitorWith([nas(top)], { lowDiskBytes: 0 });
    await m.check();
    expect(m.view().roots).toEqual({ nas: { path: top, free_bytes: expect.any(Number), mounted: false } });
  });

  it('a root that does not exist yet, below a mounted filesystem, is exists false and raises no alert', async () => {
    const missing = path.join(dir, 'missing', 'deeper');
    const asked: string[] = [];
    const m = monitorWith([nas(missing)], {
      lowDiskBytes: Number.MAX_SAFE_INTEGER,
      // The tmp dir stands in for a mounted share: the probe says so for it, and only it.
      onMounted: (p) => {
        asked.push(p);
        return Promise.resolve(p === dir);
      },
    });
    await m.check();
    expect(m.view().roots).toEqual({ nas: { path: missing, free_bytes: 0, mounted: false, exists: false } });
    expect(asked).toContain(dir); // the nearest existing ancestor, two levels up
    expect(dispatched).toEqual([]);
  });

  it('a root below an unmounted share, whose mountpoint is missing, still reads not mounted: no exists flag', async () => {
    const missing = path.join(dir, 'share', 'AIM');
    const m = monitorWith([nas(missing)], {
      lowDiskBytes: Number.MAX_SAFE_INTEGER,
      onMounted: () => Promise.resolve(false), // nothing above the root is a mount
    });
    await m.check();
    expect(m.view().roots).toEqual({ nas: { path: missing, free_bytes: 0, mounted: false } });
    expect(dispatched).toEqual([]);
  });

  it('a root that exists but cannot be read is free_bytes 0 and unmounted with no exists flag, and raises no alert', async () => {
    const denied = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    const m = monitorWith([nas(dir)], {
      lowDiskBytes: Number.MAX_SAFE_INTEGER,
      freeBytes: () => Promise.reject(denied),
    });
    await m.check();
    expect(m.view().roots).toEqual({ nas: { path: dir, free_bytes: 0, mounted: false } });
    expect(dispatched).toEqual([]);
  });

  it('low free space sends one system.error per root per hour', async () => {
    const m = monitorWith([nas(dir)], { lowDiskBytes: Number.MAX_SAFE_INTEGER });
    await m.check();
    const free = m.view().roots.nas?.free_bytes ?? 0;
    clock = T0 + 59 * MINUTE;
    await m.check();
    expect(dispatched).toEqual([
      { name: 'system.error', at: iso(T0), message: `Only ${formatBytes(free)} free on ${dir}` },
    ]);

    clock = T0 + 60 * MINUTE;
    await m.check();
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]).toMatchObject({ name: 'system.error', at: iso(T0 + 60 * MINUTE) });
  });

  it('a check() while one runs gets one more run after it, shared by every such call, so a settings change shows', async () => {
    const gate = Promise.withResolvers<TestResult>();
    testImpl = () => gate.promise;
    const m = monitorWith([immich()]);
    const first = m.check();
    // The settings change lands after the running check read its settings.
    settings = AppSettingsSchema.parse({ exporters: [immich(), immich({ id: 'im2' })] });
    const second = m.check();
    const third = m.check();
    gate.resolve({ ok: true, message: 'up' });
    await Promise.all([first, second, third]);
    expect(tested).toEqual(['im1', 'im1', 'im2']);
    expect(Object.keys(m.view().immich)).toEqual(['im1', 'im2']);

    await m.check();
    expect(tested).toHaveLength(5);
  });

  it('a run-once-more asked for before stop() does not run after it', async () => {
    const gate = Promise.withResolvers<TestResult>();
    testImpl = () => gate.promise;
    const m = monitorWith([immich()]);
    const first = m.check();
    const again = m.check();
    m.stop();
    gate.resolve({ ok: true, message: 'up' });
    await Promise.all([first, again]);
    expect(tested).toEqual(['im1']);
  });

  it('an Immich instance whose type is not registered is ok false, naming the type; a folder one is left out', async () => {
    registry = new PluginRegistry();
    const m = monitorWith([immich(), nas(dir)]);
    await m.check();
    expect(m.view().immich).toEqual({ im1: { ok: false, message: 'Unknown exporter type "immich"', checked_at: iso(T0) } });
    expect(m.view().roots).toEqual({});
  });

  it('an Immich type without a connection test is ok false: This exporter has no connection test', async () => {
    registry = new PluginRegistry();
    registry.register({ ...stubImmich, supportsTest: false, create: () => ({ validate: async () => [], export: async function* () {} }) });
    const m = monitorWith([immich()]);
    await m.check();
    expect(m.view().immich).toEqual({
      im1: { ok: false, message: 'This exporter has no connection test', checked_at: iso(T0) },
    });
  });

  it('a folder instance whose config does not parse is left out of the roots and raises no alert', async () => {
    // Any root read would be short of space here; the Immich instance shows the check ran.
    const m = monitorWith([immich(), nas(dir, { config: { root: 5 } })], { lowDiskBytes: Number.MAX_SAFE_INTEGER });
    await m.check();
    expect(m.view().immich.im1?.ok).toBe(true);
    expect(m.view().roots).toEqual({});
    expect(dispatched).toEqual([]);
  });

  describe('a require_mountpoint root that is not a mountpoint', () => {
    const cfg = (root: string, extra: Record<string, unknown> = {}, top: Record<string, unknown> = {}) =>
      nas(root, { config: { root, require_mountpoint: true, ...extra }, ...top });
    const message = (root: string) => `Destination not mounted: ${root} is not a mountpoint`;
    const never = () => Promise.resolve(false);

    it('raises one system.error, and the strip still shows the root as read', async () => {
      const m = monitorWith([cfg(dir)], { isMountpoint: never });
      await m.check();
      expect(dispatched).toEqual([{ name: 'system.error', at: iso(T0), message: message(dir) }]);
      expect(m.view().roots.nas).toMatchObject({ path: dir, mounted: false });
    });

    it('raises none for a root that is a mountpoint, or when require_mountpoint is off', async () => {
      const mounted = monitorWith([cfg(dir)], { isMountpoint: () => Promise.resolve(true) });
      await mounted.check();
      expect(dispatched).toEqual([]);
      mounted.stop();
      const plain = monitorWith([nas(dir)], { isMountpoint: never });
      await plain.check();
      expect(dispatched).toEqual([]);
    });

    it('on Windows reads D:\\Photos and d:/photos/ as one root: one probe and one alert, then none within the hour', async () => {
      const asked: string[] = [];
      const probe = (p: string) => {
        asked.push(p);
        return Promise.resolve(false);
      };
      const m = monitorWith([cfg('D:\\Photos', { videos_root: 'd:/photos/' })], {
        platform: 'win32',
        isMountpoint: probe,
        freeBytes: () => Promise.resolve(Number.MAX_SAFE_INTEGER),
        onMounted: never,
      });
      await m.check();
      clock = T0 + MINUTE;
      await m.check();
      expect(asked).toEqual(['D:\\Photos', 'D:\\Photos']);
      expect(dispatched.map((e) => e.message)).toEqual([message('D:\\Photos')]);
    });

    describe('on Windows a drive that went away is not mounted', () => {
      const gone = (code: string) => (): Promise<unknown> => Promise.reject(Object.assign(new Error(`${code}: gone`), { code }));
      const disk = { freeBytes: () => Promise.reject(Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' })) };

      /** A stat of every folder of the walk that finds none, and the paths it was asked, in order. */
      const walk = () => {
        const asked: string[] = [];
        const statPath = (p: string): Promise<unknown> => {
          asked.push(p);
          return Promise.reject(Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }));
        };
        return { asked, statPath };
      };

      it.each(['ENOENT', 'UNKNOWN'])('an unplugged letter or an empty reader slot (%s) raises the alert and is not "folder not created yet"', async (code) => {
        const m = monitorWith([cfg('E:\\Photos')], { platform: 'win32', statRoot: gone(code), statPath: walk().statPath, ...disk });
        await m.check();
        expect(dispatched.map((e) => e.message)).toEqual([message('E:\\Photos')]);
        expect(m.view().roots.nas).toEqual({ path: 'E:\\Photos', free_bytes: 0, mounted: false });
      });

      it('an unplugged letter whose root is gone walks up with the monitor\u2019s own stat, from the folder to the drive root', async () => {
        const { asked, statPath } = walk();
        const m = monitorWith([cfg('E:\\Photos')], { platform: 'win32', statRoot: gone('ENOENT'), statPath, ...disk });
        await m.check();
        expect(asked).toEqual(['E:\\Photos', 'E:\\']);
      });

      it('a share that does not answer is not mounted either, and its walk never leaves the process', async () => {
        const { asked, statPath } = walk();
        const m = monitorWith([cfg('\\\\nas\\share\\photos')], { platform: 'win32', statRoot: gone('ENOENT'), statPath, ...disk });
        await m.check();
        expect(dispatched.map((e) => e.message)).toEqual([message('\\\\nas\\share\\photos')]);
        expect(asked).toEqual(['\\\\nas\\share\\photos', '\\\\nas\\share\\']);
      });

      it('a present drive raises nothing and reads as mounted', async () => {
        const asked: string[] = [];
        const present = (root: string) => {
          asked.push(root);
          return Promise.resolve({});
        };
        const m = monitorWith([cfg('E:\\Photos')], { platform: 'win32', statRoot: present, freeBytes: () => Promise.resolve(Number.MAX_SAFE_INTEGER) });
        await m.check();
        expect(dispatched).toEqual([]);
        expect(m.view().roots.nas).toMatchObject({ path: 'E:\\Photos', mounted: true });
        expect(new Set(asked)).toEqual(new Set(['E:\\']));
      });
    });

    describe('the low-disk alert reads one Windows root spelled two ways as one', () => {
      const low = { freeBytes: () => Promise.resolve(1), onMounted: never };

      it('on Windows a respelled root does not alert again within the hour', async () => {
        const m = monitorWith([nas('D:\\Photos')], { platform: 'win32', ...low });
        await m.check();
        settings = AppSettingsSchema.parse({ exporters: [nas('d:/photos/')] });
        clock = T0 + MINUTE;
        await m.check();
        expect(dispatched.map((e) => e.message)).toEqual(['Only 1 B free on D:\\Photos']);
      });

      it('on Linux a root that differs in case is another root and alerts again', async () => {
        const m = monitorWith([nas('/Photos')], { platform: 'linux', ...low });
        await m.check();
        settings = AppSettingsSchema.parse({ exporters: [nas('/photos')] });
        clock = T0 + MINUTE;
        await m.check();
        expect(dispatched.map((e) => e.message)).toEqual(['Only 1 B free on /Photos', 'Only 1 B free on /photos']);
      });
    });

    it('on Linux /Photos and /photos are two roots, each probed and alerted', async () => {
      const m = monitorWith([cfg('/Photos', { videos_root: '/photos' })], {
        platform: 'linux',
        isMountpoint: never,
        freeBytes: () => Promise.resolve(Number.MAX_SAFE_INTEGER),
        onMounted: never,
      });
      await m.check();
      expect(dispatched.map((e) => e.message).toSorted()).toEqual([message('/Photos'), message('/photos')].toSorted());
    });

    it('raises none for a disabled instance', async () => {
      const m = monitorWith([cfg(dir, {}, { enabled: false })], { isMountpoint: never });
      await m.check();
      expect(dispatched).toEqual([]);
    });

    it('sends once an hour per root, and again when the hour has passed', async () => {
      const m = monitorWith([cfg(dir)], { isMountpoint: never });
      await m.check();
      clock = T0 + 59 * MINUTE;
      await m.check();
      expect(dispatched).toHaveLength(1);
      clock = T0 + 60 * MINUTE;
      await m.check();
      expect(dispatched.map((e) => e.at)).toEqual([iso(T0), iso(T0 + 60 * MINUTE)]);
    });

    it('a root that does not exist yet is not a mountpoint either: it alerts (the real probe)', async () => {
      const missing = path.join(dir, 'missing');
      const m = monitorWith([cfg(missing)]);
      await m.check();
      expect(dispatched.map((e) => e.message)).toEqual([message(missing)]);
    });

    it('checks the videos and audio roots too, each on its own', async () => {
      const videos = path.join(dir, 'videos');
      const audio = path.join(dir, 'audio');
      const m = monitorWith([cfg(dir, { videos_root: videos, audio_root: audio })], { isMountpoint: (p) => Promise.resolve(p === audio) });
      await m.check();
      expect(dispatched.map((e) => e.message).toSorted()).toEqual([message(dir), message(videos)].toSorted());
    });

    it('forgets the alert of an instance gone from the settings: back within the hour, it alerts again', async () => {
      const m = monitorWith([cfg(dir)], { isMountpoint: never });
      await m.check();
      settings = AppSettingsSchema.parse({ exporters: [cfg(dir, {}, { enabled: false })] });
      clock = T0 + MINUTE;
      await m.check();
      settings = AppSettingsSchema.parse({ exporters: [cfg(dir)] });
      clock = T0 + 2 * MINUTE;
      await m.check();
      expect(dispatched.map((e) => e.at)).toEqual([iso(T0), iso(T0 + 2 * MINUTE)]);
    });

    it('a check that ends after stop() raises none, and an alert that throws leaves the root as read', async () => {
      const m = monitorWith([cfg(dir)], { isMountpoint: never });
      const pending = m.check();
      m.stop();
      await pending;
      expect(dispatched).toEqual([]);
      const thrower = monitorWith([cfg(dir)], {
        isMountpoint: never,
        notify: {
          dispatch: () => {
            throw new Error('queue gone');
          },
          lastResults: () => ({}),
        },
      });
      await thrower.check();
      expect(thrower.view().roots.nas?.free_bytes).toBeGreaterThan(0);
    });
  });

  describe('the daily task on the health timer', () => {
    const DAY = 24 * 60 * MINUTE;

    it('runs once a day by the injected clock, not at the first check, and a throw does not stop the check', async () => {
      const ran: number[] = [];
      const m = monitorWith([nas(dir)], {
        daily: () => {
          ran.push(clock);
          throw new Error('db busy');
        },
      });
      await m.check();
      clock = T0 + DAY - MINUTE;
      await m.check();
      expect(ran).toEqual([]);
      clock = T0 + DAY;
      await m.check();
      clock = T0 + DAY + MINUTE;
      await m.check();
      expect(ran).toEqual([T0 + DAY]);
      clock = T0 + 2 * DAY;
      await m.check();
      expect(ran).toEqual([T0 + DAY, T0 + 2 * DAY]);
      expect(m.view().roots.nas?.free_bytes).toBeGreaterThan(0);
    });

    it('an async rejection is swallowed too, and the next day still runs it', async () => {
      const ran: number[] = [];
      const m = monitorWith([nas(dir)], {
        daily: () => {
          ran.push(clock);
          return Promise.reject(new Error('db busy'));
        },
      });
      await m.check();
      clock = T0 + DAY;
      await m.check();
      clock = T0 + 2 * DAY;
      await m.check();
      expect(ran).toEqual([T0 + DAY, T0 + 2 * DAY]);
    });

    it('start() begins a new day: a restart long after the last run does not run it at once', async () => {
      const daily = vi.fn();
      const m = monitorWith([nas(dir)], { daily });
      await m.check();
      m.stop();
      clock = T0 + 5 * DAY;
      m.start();
      await m.check();
      expect(daily).not.toHaveBeenCalled();
      clock = T0 + 6 * DAY;
      await m.check();
      expect(daily).toHaveBeenCalledTimes(1);
    });

    it('is not run once stop() was called', async () => {
      const daily = vi.fn();
      const m = monitorWith([nas(dir)], { daily });
      await m.check();
      m.stop();
      clock = T0 + 30 * DAY;
      await m.check();
      expect(daily).not.toHaveBeenCalled();
    });
  });

  it('a check that ends after stop() raises no low-disk alert', async () => {
    const m = monitorWith([nas(dir)], { lowDiskBytes: Number.MAX_SAFE_INTEGER });
    const pending = m.check();
    m.stop();
    await pending;
    expect(dispatched).toEqual([]);
    expect(m.view().roots.nas?.free_bytes).toBeGreaterThan(0);
  });

  it('a low-disk alert that throws leaves the root as read, never unreadable', async () => {
    const m = monitorWith([nas(dir)], {
      lowDiskBytes: Number.MAX_SAFE_INTEGER,
      notify: {
        dispatch: () => {
          throw new Error('queue gone');
        },
        lastResults: () => ({}),
      },
    });
    await m.check();
    expect(m.view().roots).toEqual({ nas: { path: dir, free_bytes: expect.any(Number), mounted: false } });
    expect(m.view().roots.nas?.free_bytes).toBeGreaterThan(0);
  });

  it('forgets the alert of an instance gone from the settings: back within the hour, it alerts again', async () => {
    const m = monitorWith([nas(dir)], { lowDiskBytes: Number.MAX_SAFE_INTEGER });
    await m.check();
    settings = AppSettingsSchema.parse({ exporters: [nas(dir, { enabled: false })] });
    clock = T0 + MINUTE;
    await m.check();
    settings = AppSettingsSchema.parse({ exporters: [nas(dir)] });
    clock = T0 + 2 * MINUTE;
    await m.check();
    expect(dispatched.map((e) => e.at)).toEqual([iso(T0), iso(T0 + 2 * MINUTE)]);
  });

  it('a new root under the same instance id starts its own hour: it alerts at once', async () => {
    const other = path.join(dir, 'other');
    await mkdir(other);
    const m = monitorWith([nas(dir)], { lowDiskBytes: Number.MAX_SAFE_INTEGER });
    await m.check();
    settings = AppSettingsSchema.parse({ exporters: [nas(other)] });
    clock = T0 + MINUTE;
    await m.check();
    expect(dispatched.map((e) => e.message?.split(' free on ')[1])).toEqual([dir, other]);
  });

  it('calls no onChange while free_bytes moves less than the status strip shows it (formatBytes)', async () => {
    let free = 123_456_000_000;
    const changes: HealthView[] = [];
    const m = monitorWith([nas(dir)], { lowDiskBytes: 0, freeBytes: async () => free, onChange: (v) => changes.push(v) });
    await m.check();
    expect(changes).toHaveLength(1);

    free = 123_401_000_000; // still "123 GB"
    await m.check();
    expect(changes).toHaveLength(1);
    expect(m.view().roots.nas?.free_bytes).toBe(123_401_000_000);

    free = 122_000_000_000;
    await m.check();
    expect(changes).toHaveLength(2);
    expect(changes[1]?.roots.nas?.free_bytes).toBe(122_000_000_000);
  });

  it('says a check that fails for another reason once, and again after a clean check', async () => {
    let probeBroken = true;
    const lines: string[] = [];
    const m = monitorWith([nas(dir)], {
      log: (line) => lines.push(line),
      freeBytes: () => Promise.reject(Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' })),
      onMounted: () => (probeBroken ? Promise.reject(new Error('mount probe failed')) : Promise.resolve(false)),
    });
    await m.check();
    await m.check();
    expect(lines).toEqual(['health check failed: mount probe failed']);
    probeBroken = false;
    await m.check();
    probeBroken = true;
    await m.check();
    expect(lines).toEqual(['health check failed: mount probe failed', 'health check failed: mount probe failed']);
  });

  it('check() never throws; unreadable settings keep the last result', async () => {
    let readable = true;
    const m = monitorWith([immich()], {
      settings: () => {
        if (!readable) throw new Error('settings row unreadable');
        return settings;
      },
    });
    await m.check();
    readable = false;
    await expect(m.check()).resolves.toBeUndefined();
    expect(m.view().immich).toEqual({ im1: { ok: true, message: 'Immich 1.2.3 as Admin', checked_at: iso(T0) } });
  });

  it('start() checks at once, then every intervalMs; stop() ends it and is idempotent', async () => {
    vi.useFakeTimers({ now: T0 });
    const m = monitorWith([immich()], { intervalMs: 1000 });
    m.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(tested).toEqual(['im1']);
    await vi.advanceTimersByTimeAsync(1000);
    expect(tested).toEqual(['im1', 'im1']);
    m.stop();
    m.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(tested).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('calls onChange after a check whose view differs from the last, notifier results included', async () => {
    const changes: HealthView[] = [];
    const m = monitorWith([], { onChange: (v) => changes.push(v) });
    await m.check();
    changes.length = 0; // the first check brings the tools list (one frame); what follows is asserted here

    settings = AppSettingsSchema.parse({ exporters: [immich()] });
    await m.check();
    expect(changes).toEqual([m.view()]);
    await m.check();
    expect(changes).toHaveLength(1);

    notifierResults = { phone: { ok: false, error: 'offline', at: iso(T0) } };
    await m.check();
    expect(changes).toHaveLength(2);
    expect(changes[1]?.notifiers).toEqual(notifierResults);
  });

  it('calls no onChange for a check whose only change is checked_at, so no state frame goes out every interval', async () => {
    const changes: HealthView[] = [];
    const m = monitorWith([immich()], { onChange: (v) => changes.push(v) });
    await m.check();
    expect(changes).toHaveLength(1);

    clock = T0 + MINUTE;
    await m.check();
    expect(changes).toHaveLength(1);
    expect(m.view().immich.im1?.checked_at).toBe(iso(T0 + MINUTE));

    testImpl = async () => ({ ok: false, message: 'connect ECONNREFUSED' });
    clock = T0 + 2 * MINUTE;
    await m.check();
    expect(changes).toHaveLength(2);
    expect(changes[1]?.immich.im1).toEqual({ ok: false, message: 'connect ECONNREFUSED', checked_at: iso(T0 + 2 * MINUTE) });
  });

  it('a check that ends after stop() calls no onChange; a throwing onChange does not fail check()', async () => {
    const gate = Promise.withResolvers<TestResult>();
    testImpl = () => gate.promise;
    const onChange = vi.fn();
    const m = monitorWith([immich()], { onChange });
    const pending = m.check();
    m.stop();
    gate.resolve({ ok: true, message: 'up' });
    await pending;
    expect(onChange).not.toHaveBeenCalled();

    const throwing = monitorWith([immich()], {
      onChange: () => {
        throw new Error('listener broke');
      },
    });
    await expect(throwing.check()).resolves.toBeUndefined();
  });
});

describe('health in the worker', () => {
  let worker: TestWorker | undefined;

  afterEach(async () => {
    await worker?.stop();
    worker = undefined;
  });

  /** The settings row the worker reads at start-up. */
  function seedSettings(configDir: string, doc: unknown): void {
    const db = openDb(path.join(configDir, 'aim.db'));
    try {
      migrateDb(db);
      db.insert(settingsTable).values({ key: 'app', value: JSON.stringify(doc) }).run();
    } finally {
      db.sqlite.close();
    }
  }

  async function reloadWith(w: TestWorker, doc: unknown): Promise<void> {
    w.db.sqlite.prepare("update settings set value = ? where key = 'app'").run(JSON.stringify(doc));
    expect((await w.post('/settings/reload')).status).toBe(204);
  }

  /** The next `state` frame for which `pred` holds, within `ms`; other frames are skipped. */
  async function stateWhere(
    stream: AsyncIterator<AimEvent>,
    pred: (s: StateSnapshot) => boolean = () => true,
    ms = 5000,
  ): Promise<StateSnapshot> {
    const deadline = Date.now() + ms;
    for (;;) {
      const timer = new AbortController();
      const next = await Promise.race([
        stream.next(),
        delay(Math.max(0, deadline - Date.now()), 'late' as const, { signal: timer.signal }),
      ]).finally(() => timer.abort());
      if (next === 'late') throw new Error(`no matching state frame within ${ms} ms`);
      if (next.done) throw new Error('the event stream ended');
      if (next.value.type === 'state' && pred(next.value.state)) return next.value.state;
    }
  }

  it('ships folder roots and paused in /state, and pushes a state frame when a reload flips paused', async () => {
    let root = '';
    const docWith = (enabled: boolean) => ({
      version: 1,
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', enabled, config: { root } }],
    });
    worker = await startWorker({
      prepare: async (fakeDir) => {
        const configDir = path.dirname(fakeDir);
        root = path.join(configDir, 'nas');
        await mkdir(root);
        seedSettings(configDir, docWith(true));
      },
    });

    const state = await worker.waitFor((s) => s.health.roots.nas !== undefined);
    expect(state.paused).toBe(false);
    expect(state.health.roots).toEqual({ nas: { path: root, free_bytes: expect.any(Number), mounted: false } });
    expect(state.health.roots.nas?.free_bytes).toBeGreaterThan(0);

    const stream = worker.events()[Symbol.asyncIterator]();
    try {
      expect(await stateWhere(stream)).toMatchObject({ paused: false });
      await reloadWith(worker, docWith(false));
      await stateWhere(stream, (s) => s.paused);
      await reloadWith(worker, docWith(true));
      expect(await stateWhere(stream, (s) => !s.paused && s.health.roots.nas !== undefined)).toMatchObject({
        health: { roots: { nas: { path: root } } },
      });
    } finally {
      await stream.return?.();
    }
  }, 15_000);

  it('re-checks health on a settings change: a reload adding a folder instance pushes its root at once', async () => {
    let configDir = '';
    const folder = (id: string) => ({ id, type: 'folder', name: id.toUpperCase(), config: { root: path.join(configDir, id) } });
    worker = await startWorker({
      prepare: async (fakeDir) => {
        configDir = path.dirname(fakeDir);
        await Promise.all(['nas', 'usb'].map((id) => mkdir(path.join(configDir, id))));
        seedSettings(configDir, { version: 1, exporters: [folder('nas')] });
      },
    });
    await worker.waitFor((s) => s.health.roots.nas !== undefined);

    const stream = worker.events()[Symbol.asyncIterator]();
    try {
      expect((await stateWhere(stream)).health.roots.usb).toBeUndefined();
      // Paused stays false, so only the health re-check can push this frame; the interval is 60 s.
      await reloadWith(worker, { version: 1, exporters: [folder('nas'), folder('usb')] });
      const state = await stateWhere(stream, (s) => s.health.roots.usb !== undefined);
      expect(state.health.roots.usb).toEqual({ path: path.join(configDir, 'usb'), free_bytes: expect.any(Number), mounted: false });
    } finally {
      await stream.return?.();
    }
  }, 15_000);

  it("pushes a state frame for a change the monitor's own interval check finds: a root gone", async () => {
    let root = '';
    worker = await startWorker({
      healthIntervalMs: 100,
      prepare: async (fakeDir) => {
        const configDir = path.dirname(fakeDir);
        root = path.join(configDir, 'nas');
        await mkdir(root);
        seedSettings(configDir, { version: 1, exporters: [{ id: 'nas', type: 'folder', name: 'NAS', config: { root } }] });
      },
    });
    await worker.waitFor((s) => (s.health.roots.nas?.free_bytes ?? 0) > 0);

    const stream = worker.events()[Symbol.asyncIterator]();
    try {
      expect((await stateWhere(stream)).health.roots.nas?.free_bytes).toBeGreaterThan(0);
      // No reload and no paused flip: only a health check can push the next frame.
      await rm(root, { recursive: true });
      const state = await stateWhere(stream, (s) => s.health.roots.nas?.free_bytes === 0);
      expect(state.health.roots.nas).toEqual({ path: root, free_bytes: 0, mounted: false });
    } finally {
      await stream.return?.();
    }
  }, 15_000);
});

describe('the Immich check against a server of another major', () => {
  const mock = setupServer();
  beforeAll(() => mock.listen({ onUnhandledRequest: 'error' }));
  afterAll(() => mock.close());

  it('records the mismatch as not ok with the job’s sentence, and raises no system.error', async () => {
    const other = IMMICH_SDK_MAJOR + 1;
    mock.use(
      http.get('*/api/server/version', () => HttpResponse.json({ major: other, minor: 0, patch: 0 })),
      http.get('*/api/users/me', () => HttpResponse.json({ id: 'u', name: 'tom', email: 'tom@example.com' })),
    );
    registry = new PluginRegistry(); // the real type, not the stub the other cases use
    registry.register(immichExporter);
    const m = monitorWith([immich({ config: { url: 'http://immich.test', api_key: 'k' } })]);

    await m.check();

    expect(m.view().immich).toEqual({
      im1: {
        ok: false,
        message: `Immich server major ${other} differs from AIM's SDK major ${IMMICH_SDK_MAJOR}; use the Immich (CLI) exporter`,
        checked_at: iso(T0),
      },
    });
    expect(dispatched.filter((ev) => ev.name === 'system.error')).toEqual([]);
  });
});
