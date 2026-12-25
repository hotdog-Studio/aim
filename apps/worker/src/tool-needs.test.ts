import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ToolView } from '@aim/core/events';
import { z } from 'zod';
import type { SourceType } from '@aim/core/plugins';
import { AppSettingsSchema } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { usesRclone } from './exporters/restic.ts';
import { builtinRegistry } from './plugins/load.ts';
import { HELPER_TOOL, fetchedToolsFor, INSTALL_ON_LINUX, OPTIONAL_PROGRAMS, TOOL_NEEDS, allNeeds, bareToolNames, installText, isProductSource, missingToolWarnings, toolNames, toolsReport } from './tool-needs.ts';
import type { ToolLookup } from './tool-needs.ts';
import { LEFT_OUT_PROGRAMS } from './tools.ts';
import type { ResolvedTool } from './tools.ts';

/** A lookup over fixed answers: a name not listed is nowhere; `shim` names are `.cmd` shims. */
function lookupOf(found: Record<string, string>, shims: string[] = []): ToolLookup {
  return async (name): Promise<ResolvedTool | undefined> => {
    const file = found[name];
    if (file === undefined) return undefined;
    if (shims.includes(name)) return { name, path: file, via: 'path', runnable: false, reason: 'cmd-shim' };
    return { name, path: file, via: 'path', runnable: true };
  };
}

/** The programs only a Linux desktop's report names: the report of any other system leaves them out. */
const DESKTOP_TOOLS = ['udisksctl', 'perl'];

/** The keys of the manifest, which the worker's lists of fetched programs are per. */
const KEYS = ['win32-x64', 'linux-x64', 'linux-arm64'];

/** The fact the worker is given when it runs from a checkout that has `scripts/tools-fetch.mjs` (x64): the fetch command exists. */
const CHECKOUT = { arch: 'x64', checkout: true };

const doc = (parts: Record<string, unknown>): AppSettings => AppSettingsSchema.parse({ sources: [], ...parts });
const instance = (id: string, type: string, extra: Record<string, unknown> = {}) => ({ id, type, name: `${id} name`, config: {}, ...extra });

describe('TOOL_NEEDS', () => {
  it('lists every tool the process map names, under their kinds', () => {
    expect(new Set(toolNames())).toEqual(
      new Set([
        'ffmpeg',
        'ffprobe',
        'dnglab',
        'align_image_stack',
        'enfuse',
        'pano_modify',
        'pto_gen',
        'cpfind',
        'cpclean',
        'autooptimiser',
        'hugin_executor',
        'restic',
        'immich',
        'rclone',
        'gphoto2',
        'perl',
        'lsblk',
        'blkid',
        'mount',
        'umount',
        'blockdev',
        'udisksctl',
        HELPER_TOOL,
      ]),
    );
    expect(TOOL_NEEDS.core).toEqual([
      { kind: 'core', typeId: 'thumbnails', tools: ['ffmpeg'] },
      { kind: 'core', typeId: 'exiftool', tools: ['perl'], windows: false, desktopOnly: true },
    ]);
  });

  it('keys each list by the kind its entries carry, and no entry is empty', () => {
    for (const [kind, needs] of Object.entries(TOOL_NEEDS)) {
      for (const need of needs) {
        expect(need.kind).toBe(kind);
        expect(need.tools.length).toBeGreaterThan(0);
      }
    }
    expect(allNeeds()).toHaveLength(Object.values(TOOL_NEEDS).flat().length);
  });

  it('names only type ids that exist: each transform, exporter and source entry matches a built-in type', () => {
    const registry = builtinRegistry();
    // The Windows sources are registered where the platform has them: a Windows registry with both seams given (stand-ins; only the ids matter).
    const stand = (typeId: string): SourceType => ({ pluginKind: 'source', typeId, displayName: typeId, config: z.object({}), capabilities: { mounts: false, camera: false, cameraFolders: true, removable: true }, create: () => ({ kind: typeId, poll: async () => [], open: () => Promise.reject(new Error('not opened')) }) });
    const windows = builtinRegistry({ platform: 'win32', volumes: () => stand('volumes'), wpd: () => stand('wpd') });
    const typeIds = {
      transform: new Set(registry.transformers.keys()),
      exporter: new Set(registry.exporters.keys()),
      source: new Set([...registry.sources.keys(), ...windows.sources.keys()]),
    };
    for (const need of allNeeds()) {
      if (need.kind === 'core') continue;
      expect(typeIds[need.kind].has(need.typeId), `${need.kind} ${need.typeId}`).toBe(true);
    }
  });

  it('has no type twice within a kind with the same tools (restic has a second entry, for rclone)', () => {
    for (const needs of Object.values(TOOL_NEEDS)) {
      const ids = needs.map((n) => `${n.typeId}:${n.tools.join(',')}`);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it('keeps a windowsOnly need (the helper) apart from the other rules: no windows or fetchedBy, and none of its tools is fetched by tools:fetch', () => {
    const windowsOnly = allNeeds().filter((n) => n.windowsOnly === true);
    expect(windowsOnly.map((n) => `${n.kind}:${n.typeId}`)).toEqual(['source:volumes', 'source:wpd']);
    for (const need of windowsOnly) {
      expect(need.tools).toEqual([HELPER_TOOL]);
      expect(need.windows).toBeUndefined();
      expect(need.fetchedBy).toBeUndefined();
      expect(need.when).toBeUndefined();
      for (const tool of need.tools) for (const key of KEYS) expect(fetchedToolsFor(key), key).not.toContain(tool);
    }
  });
});

describe('restic with an rclone: repository needs rclone (the exporter’s own test of the repository)', () => {
  const restic = (repository: string, extra: Record<string, unknown> = {}) =>
    instance('bk', 'restic', { config: { repository, password: 'secret-pass' }, ...extra });
  const rcloneNeeds = async (parts: Record<string, unknown>, lookup: ToolLookup = lookupOf({})): Promise<ToolView['neededBy']> =>
    (await toolsReport(doc(parts), lookup, 'linux')).find((t) => t.name === 'rclone')!.neededBy;

  it('is decided by the same function the exporter uses', () => {
    expect(usesRclone({ repository: 'rclone:remote:photos' })).toBe(true);
    expect(usesRclone({ repository: '/srv/restic' })).toBe(false);
    expect(usesRclone({ repository: 's3:host/bucket' })).toBe(false);
    expect(usesRclone({})).toBe(false);
    expect(usesRclone({ repository: 4 })).toBe(false);
  });

  it('counts the need only for an enabled restic instance whose repository is rclone:', async () => {
    const on = { kind: 'exporter', typeId: 'restic', enabled: true };
    const off = { ...on, enabled: false };
    expect(await rcloneNeeds({ exporters: [restic('rclone:remote:photos')] })).toContainEqual(on);
    expect(await rcloneNeeds({ exporters: [restic('/srv/restic')] })).toContainEqual(off);
    expect(await rcloneNeeds({ exporters: [restic('rclone:remote:photos', { enabled: false })] })).toContainEqual(off);
    expect(await rcloneNeeds({})).toContainEqual(off);
  });

  it('is one need of restic whether or not rclone is needed: restic still needs restic', async () => {
    const report = await toolsReport(doc({ exporters: [restic('/srv/restic')] }), lookupOf({}), 'linux');
    expect(report.find((t) => t.name === 'restic')!.neededBy).toEqual([{ kind: 'exporter', typeId: 'restic', enabled: true }]);
  });

  it('warns once, naming both tools, for an rclone: repository with neither installed; only restic for another repository', async () => {
    expect(await missingToolWarnings(doc({ exporters: [restic('rclone:remote:photos')] }), lookupOf({}), 'linux')).toEqual([
      'bk name is on but needs restic and rclone, which are not installed.',
    ]);
    expect(await missingToolWarnings(doc({ exporters: [restic('rclone:remote:photos')] }), lookupOf({ restic: '/x/restic' }), 'linux')).toEqual([
      'bk name is on but needs rclone, which is not installed.',
    ]);
    expect(await missingToolWarnings(doc({ exporters: [restic('/srv/restic')] }), lookupOf({}), 'linux')).toEqual([
      'bk name is on but needs restic, which is not installed.',
    ]);
  });
});

describe('the Immich CLI shim npm leaves on Windows (the exporter runs it through the package beside it)', () => {
  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), 'aim-immich-shim-'));
  });
  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  /** `immich.cmd` in the folder, and (when `withPackage`) npm's package beside it with a `bin` entry that exists. */
  function npmPrefix(withPackage: boolean): { shim: string; entry: string } {
    const shim = path.join(folder, 'immich.cmd');
    writeFileSync(shim, '');
    const packageDir = path.join(folder, 'node_modules', '@immich', 'cli');
    const entry = path.join(packageDir, 'bin', 'immich');
    if (withPackage) {
      mkdirSync(path.dirname(entry), { recursive: true });
      writeFileSync(entry, '');
      writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ name: '@immich/cli', bin: { immich: 'bin/immich' } }));
    }
    return { shim, entry };
  }
  const exporterDoc = () => doc({ exporters: [instance('im', 'immich-cli')] });

  it.each(['win32', 'linux'] as const)('is found, with the entry it will run, when the package sits beside the shim (%s)', async (platform) => {
    const { shim, entry } = npmPrefix(true);
    const lookup = lookupOf({ immich: shim }, ['immich']);
    const report = await toolsReport(exporterDoc(), lookup, platform);
    expect(report.find((t) => t.name === 'immich')).toEqual({
      name: 'immich',
      found: true,
      path: shim,
      runs: entry,
      neededBy: [{ kind: 'exporter', typeId: 'immich-cli', enabled: true }],
    });
    expect(await missingToolWarnings(exporterDoc(), lookup, platform)).toEqual([]);
  });

  it.each(['win32', 'linux'] as const)('stays a .cmd shim with no package beside it (%s)', async (platform) => {
    const { shim } = npmPrefix(false);
    const lookup = lookupOf({ immich: shim }, ['immich']);
    const entry = (await toolsReport(exporterDoc(), lookup, platform)).find((t) => t.name === 'immich');
    expect(entry).toMatchObject({ found: false, path: shim, problem: 'cmd-shim' });
    expect(entry).not.toHaveProperty('runs');
    expect(await missingToolWarnings(exporterDoc(), lookup, platform)).toEqual(['im name is on but immich is a .cmd shim AIM cannot run.']);
  });

  it('is the exporter’s decision, only for immich: another tool’s shim stays unusable with the package beside it', async () => {
    const { shim } = npmPrefix(true);
    const report = await toolsReport(doc({}), lookupOf({ ffmpeg: shim }, ['ffmpeg']), 'win32');
    expect(report.find((t) => t.name === 'ffmpeg')).toMatchObject({ found: false, problem: 'cmd-shim' });
  });
});

describe('the Immich CLI that ships with AIM', () => {
  const ENTRY = path.join('app', 'worker', 'node_modules', '@immich', 'cli', 'bin', 'immich');
  const bundled: ToolLookup = async (name) => (name === 'immich' ? { name, path: ENTRY, via: 'bundled', runnable: true, entry: true } : undefined);
  const exporterDoc = () => doc({ exporters: [instance('im', 'immich-cli')] });

  it.each(['win32', 'linux'] as const)('is found and marked as included with AIM, with no warning, whether or not the feature is on (%s)', async (platform) => {
    const on = (await toolsReport(exporterDoc(), bundled, platform)).find((t) => t.name === 'immich');
    expect(on).toEqual({ name: 'immich', found: true, path: ENTRY, bundled: true, neededBy: [{ kind: 'exporter', typeId: 'immich-cli', enabled: true }] });
    expect(on).not.toHaveProperty('runs');
    const off = (await toolsReport(doc({}), bundled, platform)).find((t) => t.name === 'immich');
    expect(off).toMatchObject({ found: true, bundled: true, neededBy: [{ kind: 'exporter', typeId: 'immich-cli', enabled: false }] });
    expect(await missingToolWarnings(exporterDoc(), bundled, platform)).toEqual([]);
  });

  it.each(['win32', 'linux'] as const)('is missing, and warned about, when the bundled package is absent and nothing else has it (%s)', async (platform) => {
    const entry = (await toolsReport(exporterDoc(), lookupOf({}), platform)).find((t) => t.name === 'immich');
    expect(entry).toEqual({ name: 'immich', found: false, neededBy: [{ kind: 'exporter', typeId: 'immich-cli', enabled: true }] });
    expect(await missingToolWarnings(exporterDoc(), lookupOf({}), platform)).toEqual(['im name is on but needs immich, which is not installed.']);
  });

  it('a copy of immich in the tools folder or on PATH is not marked as bundled', async () => {
    for (const via of ['tools', 'path'] as const) {
      const lookup: ToolLookup = async (name) => (name === 'immich' ? { name, path: '/opt/immich', via, runnable: true } : undefined);
      const entry = (await toolsReport(doc({}), lookup, 'linux')).find((t) => t.name === 'immich');
      expect(entry, via).toMatchObject({ found: true, path: '/opt/immich' });
      expect(entry, via).not.toHaveProperty('bundled');
    }
  });
});

describe('toolsReport', () => {
  const all = lookupOf({});

  it('lists every tool once, missing ones included, in the registry order', async () => {
    const report = await toolsReport(doc({}), all, 'win32');
    // udisksctl and perl are a Linux desktop's tools: the report of any other system leaves them out.
    expect(report.map((t) => t.name)).toEqual(toolNames().filter((name) => !DESKTOP_TOOLS.includes(name)));
    expect(new Set(report.map((t) => t.name)).size).toBe(report.length);
    expect(report.every((t) => !t.found)).toBe(true);
  });

  it('gives a found tool its path and no problem; a missing one neither', async () => {
    const report = await toolsReport(doc({}), lookupOf({ ffmpeg: '/usr/bin/ffmpeg' }), 'darwin'); // on win32 and linux a missing tool also says how to get it
    const ffmpeg = report.find((t) => t.name === 'ffmpeg');
    expect(ffmpeg).toEqual({ name: 'ffmpeg', found: true, path: '/usr/bin/ffmpeg', neededBy: expect.any(Array) });
    expect(ffmpeg).not.toHaveProperty('problem');
    const dnglab = report.find((t) => t.name === 'dnglab');
    expect(dnglab).toEqual({ name: 'dnglab', found: false, neededBy: expect.any(Array) });
  });

  it('reports a .cmd shim as not found, with its path and the problem', async () => {
    const report = await toolsReport(doc({}), lookupOf({ immich: 'C:\\npm\\immich.cmd' }, ['immich']));
    expect(report.find((t) => t.name === 'immich')).toMatchObject({ found: false, path: 'C:\\npm\\immich.cmd', problem: 'cmd-shim' });
  });

  it('marks neededBy enabled from the stored instances: one that exists and is on; a core need always', async () => {
    const report = await toolsReport(
      doc({
        transforms: [instance('v', 'video'), instance('d', 'dng', { enabled: false })],
        exporters: [instance('r', 'rclone')],
        sources: [instance('p', 'ptp', { enabled: false })],
      }),
      all,
    );
    const by = (name: string): ToolView['neededBy'] => report.find((t) => t.name === name)!.neededBy;
    expect(by('ffmpeg')).toEqual([
      { kind: 'core', typeId: 'thumbnails', enabled: true },
      { kind: 'transform', typeId: 'video', enabled: true },
      { kind: 'transform', typeId: 'timelapse', enabled: false },
    ]);
    expect(by('dnglab')).toEqual([{ kind: 'transform', typeId: 'dng', enabled: false }]);
    expect(by('rclone')).toEqual([
      { kind: 'exporter', typeId: 'rclone', enabled: true },
      { kind: 'exporter', typeId: 'restic', enabled: false },
      { kind: 'source', typeId: 'rclone', enabled: false },
    ]);
    expect(by('gphoto2')).toEqual([{ kind: 'source', typeId: 'ptp', enabled: false }]);
  });

  it('counts a type enabled when any one of its instances is', async () => {
    const report = await toolsReport(doc({ transforms: [instance('a', 'dng', { enabled: false }), instance('b', 'dng')] }), all);
    expect(report.find((t) => t.name === 'dnglab')!.neededBy).toEqual([{ kind: 'transform', typeId: 'dng', enabled: true }]);
  });

  it('asks the lookup once per tool, and never to run anything', async () => {
    const asked: string[] = [];
    await toolsReport(
      doc({}),
      async (name) => {
        asked.push(name);
        return undefined;
      },
      'win32',
    );
    expect(asked.toSorted()).toEqual(toolNames().filter((name) => !DESKTOP_TOOLS.includes(name)).toSorted());
  });
});

describe('tools with no Windows build (windows: false)', () => {
  const none = lookupOf({});
  const DEVICE_TOOLS = ['lsblk', 'blkid', 'mount', 'umount', 'blockdev', 'gphoto2'];
  /** What the strip counts: not usable, not unavailable, and needed by something that is on. */
  const counted = (tools: ToolView[]): string[] => tools.filter((t) => !t.found && t.unavailable !== true && t.neededBy.some((n) => n.enabled)).map((t) => t.name);

  it("marks the Linux device sources (a Linux desktop's card reader too) and nothing else", () => {
    const flagged = allNeeds().filter((need) => need.windows === false);
    expect(flagged.map((need) => `${need.kind}:${need.typeId}`)).toEqual(['core:exiftool', 'source:block', 'source:ptp', 'source:volumes', 'source:volumes']);
    expect([...new Set(flagged.flatMap((need) => need.tools))].toSorted()).toEqual([...DEVICE_TOOLS, 'perl', 'udisksctl'].toSorted());
  });

  it('on win32 with the default settings and nothing installed: the six device tools are unavailable, only ffmpeg is counted', async () => {
    const report = await toolsReport(AppSettingsSchema.parse({}), none, 'win32');
    expect(report.filter((t) => t.unavailable === true).map((t) => t.name).toSorted()).toEqual(DEVICE_TOOLS.toSorted());
    expect(counted(report)).toEqual(['ffmpeg']);
    // They still say what needs them, as the settings have it.
    expect(report.find((t) => t.name === 'lsblk')).toEqual({ name: 'lsblk', found: false, unavailable: true, neededBy: [{ kind: 'source', typeId: 'block', enabled: true }] });
  });

  it('on linux the same settings count as before: ffmpeg and the six device tools, none unavailable', async () => {
    const report = await toolsReport(AppSettingsSchema.parse({}), none, 'linux');
    expect(report.some((t) => 'unavailable' in t)).toBe(false);
    expect(counted(report).toSorted()).toEqual(['ffmpeg', ...DEVICE_TOOLS].toSorted());
  });

  it('is the platform given that decides, not the machine running the test (darwin counts as linux)', async () => {
    expect((await toolsReport(AppSettingsSchema.parse({}), none, 'darwin')).some((t) => t.unavailable === true)).toBe(false);
  });

  it('keeps a found device tool found on win32, still flagged unavailable for the features that need it', async () => {
    const report = await toolsReport(AppSettingsSchema.parse({}), lookupOf({ gphoto2: 'C:\\tools\\gphoto2.exe' }), 'win32');
    expect(report.find((t) => t.name === 'gphoto2')).toMatchObject({ found: true, path: 'C:\\tools\\gphoto2.exe', unavailable: true });
  });

  it('warns about a missing device tool on linux and not on win32', async () => {
    const dflt = AppSettingsSchema.parse({});
    expect(await missingToolWarnings(dflt, none, 'win32')).toEqual([]);
    expect((await missingToolWarnings(dflt, none, 'linux')).map((w) => w.split(' ')[0])).toEqual(['Card', 'Camera']);
  });
});

describe('the HEIC/HEIF transform needs no tool (the built-in decoder serves every platform)', () => {
  const none = lookupOf({});
  const heifOn = doc({ transforms: [instance('h1', 'heif')] });
  /** What the strip counts: not usable, not unavailable, and needed by something that is on. */
  const counted = (tools: ToolView[]): string[] => tools.filter((t) => !t.found && t.unavailable !== true && t.neededBy.some((n) => n.enabled)).map((t) => t.name);

  it('has no row in the table, and so names no libheif program', () => {
    expect(allNeeds().some((need) => need.typeId === 'heif')).toBe(false);
    expect(toolNames().filter((name) => name.startsWith('heif'))).toEqual([]);
  });

  it.each(['linux', 'win32', 'darwin'] as const)('%s: the tools report lists no HEIC tool, and the transform being on adds nothing to what is counted missing', async (platform) => {
    const report = await toolsReport(heifOn, none, platform);
    expect(report.filter((t) => t.name.startsWith('heif')).map((t) => t.name)).toEqual([]);
    expect(report.some((t) => t.neededBy.some((n) => n.typeId === 'heif'))).toBe(false);
    expect(counted(report)).toEqual(['ffmpeg']);
    expect(report.some((t) => 'builtIn' in t)).toBe(false);
  });

  it.each(['linux', 'win32', 'darwin'] as const)('%s: warns about nothing when the transform is on and no libheif program is installed', async (platform) => {
    expect(await missingToolWarnings(heifOn, none, platform)).toEqual([]);
  });

  it('does not look a libheif program up, wherever one might be installed', async () => {
    const asked: string[] = [];
    const lookup: ToolLookup = async (name) => {
      asked.push(name);
      return undefined;
    };
    await toolsReport(heifOn, lookup, 'linux');
    await missingToolWarnings(heifOn, lookup, 'linux');
    expect(asked.filter((name) => name.startsWith('heif'))).toEqual([]);
  });
});

describe('a bundled program is reported as bundled', () => {
  const bundledAnswer: ToolLookup = async (name) => ({ name, path: path.win32.join('C:\\', 'aim', 'tools', `${name}.exe`), via: 'bundled', runnable: true });

  it('a program found in the bundled folder is bundled', async () => {
    const ffmpeg = (await toolsReport(doc({}), bundledAnswer, 'win32')).find((t) => t.name === 'ffmpeg');
    expect(ffmpeg).toMatchObject({ found: true, bundled: true });
    expect(ffmpeg).not.toHaveProperty('builtIn');
  });
});

describe("Hugin's tools on Windows: 'Not available on Windows' only when its installer did not unpack (windows: 'when-found')", () => {
  const HUGIN = ['align_image_stack', 'enfuse', 'pto_gen', 'cpfind', 'cpclean', 'autooptimiser', 'pano_modify', 'hugin_executor'];
  const hugin = (names: string[]): ToolLookup => lookupOf(Object.fromEntries(names.map((n) => [n, path.win32.join('C:\\', 'vendor', 'hugin', 'bin', `${n}.exe`)])));
  const on = doc({ transforms: [instance('t1', 'hdr'), instance('t2', 'focus-stack'), instance('t3', 'panorama')] });
  const unavailable = (tools: ToolView[]): string[] => tools.filter((t) => t.unavailable === true).map((t) => t.name).toSorted();
  const counted = (tools: ToolView[]): string[] => tools.filter((t) => !t.found && t.unavailable !== true && t.neededBy.some((n) => n.enabled)).map((t) => t.name);
  const DID_NOT_UNPACK: ReadonlySet<string> = new Set(['hugin']);

  it('marks the three Hugin transforms, and only them, with the conditional state (the device sources keep false), each naming the fetched tool that stands for it', () => {
    const conditional = allNeeds().filter((need) => need.windows === 'when-found');
    expect(conditional.map((need) => need.typeId)).toEqual(['hdr', 'focus-stack', 'panorama']);
    expect(conditional.every((need) => need.fetchedBy === 'hugin')).toBe(true);
    expect(allNeeds().filter((need) => need.windows === false).map((need) => need.typeId)).toEqual(['exiftool', 'block', 'ptp', 'volumes', 'volumes']);
  });

  it('NEVER fetched (no record that the installer failed): the eight tools are missing, counted, warned about and say they can be fetched: nothing reads "Not available"', async () => {
    const report = await toolsReport(on, lookupOf({}), 'win32', new Set(), CHECKOUT);
    expect(unavailable(report.filter((t) => HUGIN.includes(t.name)))).toEqual([]);
    expect(counted(report).toSorted()).toEqual(['ffmpeg', ...HUGIN].toSorted());
    expect(report.filter((t) => HUGIN.includes(t.name)).every((t) => t.fetchable === true)).toBe(true);
    expect(await missingToolWarnings(on, lookupOf({}), 'win32')).toHaveLength(3);
  });

  it('the installer did NOT unpack (the fetch recorded it): all eight are unavailable ("Not available on Windows"), not counted, no warning, and not offered for fetching', async () => {
    const report = await toolsReport(on, lookupOf({}), 'win32', DID_NOT_UNPACK);
    expect(unavailable(report.filter((t) => HUGIN.includes(t.name)))).toEqual(HUGIN.toSorted());
    expect(counted(report)).toEqual(['ffmpeg']);
    expect(report.filter((t) => HUGIN.includes(t.name)).some((t) => 'fetchable' in t)).toBe(false);
    expect(await missingToolWarnings(on, lookupOf({}), 'win32', DID_NOT_UNPACK)).toEqual([]);
  });

  it('with all of them found: found, not unavailable, nothing to fetch, whatever the record says (a stale record does not hide a Hugin that is there)', async () => {
    for (const state of [new Set<string>(), DID_NOT_UNPACK]) {
      const report = await toolsReport(on, hugin(HUGIN), 'win32', state);
      expect(report.filter((t) => HUGIN.includes(t.name)).every((t) => t.found && t.unavailable === undefined && !('fetchable' in t))).toBe(true);
      expect(await missingToolWarnings(on, hugin(HUGIN), 'win32', state)).toEqual([]);
    }
  });

  it('did not unpack but the panorama chain is incomplete: those tools are unavailable, the HDR pair that is found stays available', async () => {
    const some = HUGIN.filter((n) => n !== 'cpfind');
    const report = await toolsReport(on, hugin(some), 'win32', DID_NOT_UNPACK);
    expect(unavailable(report.filter((t) => HUGIN.includes(t.name)))).toEqual(['autooptimiser', 'cpclean', 'cpfind', 'hugin_executor', 'pano_modify', 'pto_gen']);
    expect(report.filter((t) => ['align_image_stack', 'enfuse'].includes(t.name)).every((t) => t.found && t.unavailable === undefined)).toBe(true);
  });

  it('says a missing fetched tool came with AIM when the worker is an installed app with a bundled folder, and never offers the fetch there', async () => {
    const APP = { arch: 'x64', checkout: false, bundled: true };
    for (const platform of ['win32', 'linux'] as const) {
      const report = await toolsReport(on, lookupOf({}), platform, new Set(), APP);
      const ffmpeg = report.find((t) => t.name === 'ffmpeg');
      expect(ffmpeg, platform).toMatchObject({ found: false, shipped: true });
      expect(ffmpeg, platform).not.toHaveProperty('fetchable');
      expect(report.find((t) => t.name === 'lsblk'), platform).not.toHaveProperty('shipped');
    }
    // A tool that is found, a checkout, an install with no bundled folder (the Docker image), and a system with no bundled place say nothing of it.
    expect((await toolsReport(on, lookupOf({ ffmpeg: '/usr/bin/ffmpeg' }), 'linux', new Set(), APP)).find((t) => t.name === 'ffmpeg')).not.toHaveProperty('shipped');
    expect((await toolsReport(on, lookupOf({}), 'linux', new Set(), { ...APP, checkout: true })).some((t) => 'shipped' in t)).toBe(false);
    expect((await toolsReport(on, lookupOf({}), 'linux', new Set(), { ...APP, bundled: false })).some((t) => 'shipped' in t)).toBe(false);
    expect((await toolsReport(on, lookupOf({}), 'linux', new Set())).some((t) => 'shipped' in t)).toBe(false);
    expect((await toolsReport(on, lookupOf({}), 'darwin', new Set(), { arch: 'arm64', checkout: false, bundled: true })).some((t) => 'shipped' in t)).toBe(false);
  });

  it('offers the fetch for the other fetched programs too (ffmpeg here), only on win32 and only while they are missing', async () => {
    const win = await toolsReport(on, lookupOf({}), 'win32', new Set(), CHECKOUT);
    expect(win.find((t) => t.name === 'ffmpeg')?.fetchable).toBe(true);
    expect(win.find((t) => t.name === 'lsblk')).not.toHaveProperty('fetchable');
    expect((await toolsReport(on, lookupOf({ ffmpeg: 'C:\\x\\ffmpeg.exe' }), 'win32', new Set(), CHECKOUT)).find((t) => t.name === 'ffmpeg')).not.toHaveProperty('fetchable');
    expect((await toolsReport(on, lookupOf({}), 'darwin', new Set(), { arch: 'arm64', checkout: true })).some((t) => 'fetchable' in t)).toBe(false);
  });

  it('on linux nothing changes: missing Hugin tools are counted and warned about, none is unavailable, the record is ignored', async () => {
    for (const state of [new Set<string>(), DID_NOT_UNPACK]) {
      const report = await toolsReport(on, lookupOf({}), 'linux', state);
      expect(report.some((t) => t.unavailable === true)).toBe(false);
      expect(counted(report).toSorted()).toEqual(['ffmpeg', ...HUGIN].toSorted());
      expect(await missingToolWarnings(on, lookupOf({}), 'linux', state)).toHaveLength(3);
    }
  });

  it('is exactly the programs the fetch command provides for each key that AIM starts (a script test pins the same lists against the manifest)', () => {
    const everywhere = ['cpclean', 'cpfind', 'dnglab', 'enfuse', 'ffmpeg', 'ffprobe', 'hugin_executor', 'pano_modify', 'pto_gen', 'rclone', 'restic', 'autooptimiser', 'align_image_stack'];
    expect([...fetchedToolsFor('win32-x64')].toSorted()).toEqual(everywhere.toSorted());
    for (const key of ['linux-x64', 'linux-arm64']) expect([...fetchedToolsFor(key)].toSorted(), key).toEqual([...everywhere, 'gphoto2', 'perl'].toSorted());
  });

  it('fetches gphoto2 and perl for both Linux keys and not for win32-x64, and nothing for a key the manifest has not', () => {
    for (const program of ['gphoto2', 'perl']) {
      expect(fetchedToolsFor('linux-x64'), program).toContain(program);
      expect(fetchedToolsFor('linux-arm64'), program).toContain(program);
      expect(fetchedToolsFor('win32-x64'), program).not.toContain(program);
    }
    for (const key of ['darwin-arm64', 'linux-riscv64', 'win32-arm64', 'toString', '']) expect(fetchedToolsFor(key), key).toEqual([]);
    // No key at all (the system has none the fetch knows) is undefined, not an empty name.
    expect(fetchedToolsFor(undefined)).toEqual([]);
  });
});

describe('toolsReport on Linux: what is fetched, what a person installs', () => {
  const everything = doc({
    transforms: [instance('v', 'video'), instance('d', 'dng'), instance('t', 'timelapse'), instance('h', 'hdr'), instance('f', 'focus-stack'), instance('p', 'panorama')],
    exporters: [instance('i', 'immich-cli'), instance('r', 'rclone'), instance('s', 'restic')],
    sources: [instance('b', 'block'), instance('g', 'ptp')],
  });
  const report = (found: Record<string, string> = {}, arch = 'x64', platform: 'linux' | 'darwin' = 'linux', checkout = true) =>
    toolsReport(everything, lookupOf(found), platform, new Set(), { arch, checkout });
  const BUNDLED_TOOLS = ['ffmpeg', 'ffprobe', 'gphoto2', 'dnglab', 'rclone', 'restic', 'align_image_stack', 'enfuse', 'pto_gen', 'cpfind', 'cpclean', 'autooptimiser', 'pano_modify', 'hugin_executor'];

  it('offers the fetch for a missing tool the fetch provides, on both bundled architectures (x64, arm64), and for nothing else', async () => {
    for (const arch of ['x64', 'arm64']) {
      const tools = await report({}, arch);
      expect(tools.filter((t) => t.fetchable === true).map((t) => t.name).toSorted(), arch).toEqual(BUNDLED_TOOLS.toSorted());
    }
  });

  it('offers no fetch where the manifest has no key (another architecture, macOS), and no install text off Linux', async () => {
    for (const [arch, platform] of [['riscv64', 'linux'], ['arm', 'linux'], ['arm64', 'darwin']] as const) {
      const tools = await report({}, arch, platform);
      expect(tools.some((t) => 'fetchable' in t), `${platform}-${arch}`).toBe(false);
    }
    expect((await report({}, 'arm64', 'darwin')).some((t) => 'install' in t)).toBe(false);
    expect((await toolsReport(everything, lookupOf({}), 'win32', new Set(), CHECKOUT)).some((t) => 'install' in t)).toBe(false);
  });

  it('offers no fetch outside a checkout that has the command (an installed app, the image), on any platform, Windows included, and keeps the install text on Linux', async () => {
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      for (const fact of [undefined, { arch: 'x64', checkout: false }, { arch: 'arm64', checkout: false }]) {
        const tools = await toolsReport(everything, lookupOf({}), platform, new Set(), fact);
        expect(tools.some((t) => 'fetchable' in t), `${platform} ${JSON.stringify(fact)}`).toBe(false);
      }
    }
    const linux = await report({}, 'x64', 'linux', false);
    expect(linux.find((t) => t.name === 'ffmpeg')).toMatchObject({ found: false, install: 'sudo apt install ffmpeg' });
    expect(linux.find((t) => t.name === 'ffmpeg')).not.toHaveProperty('fetchable');
    // The same missing tool on Windows reads as any missing tool does, with nothing to run.
    expect((await toolsReport(everything, lookupOf({}), 'win32', new Set(), { arch: 'x64', checkout: false })).find((t) => t.name === 'ffmpeg')).toEqual({ name: 'ffmpeg', found: false, neededBy: expect.any(Array) });
  });

  it('says what to install for every missing tool but the Immich CLI (which ships with AIM), the fetched ones included', async () => {
    const tools = await report();
    for (const tool of tools.filter((t) => t.name !== 'immich')) expect(tool.install, tool.name).toBe(installText(tool.name, 'linux'));
    expect(tools.find((t) => t.name === 'immich')).not.toHaveProperty('install');
    expect(Object.fromEntries(tools.map((t) => [t.name, t.install]))).toMatchObject({
      ffmpeg: 'sudo apt install ffmpeg',
      ffprobe: 'sudo apt install ffmpeg',
      rclone: 'the release for Linux from https://github.com/rclone/rclone/releases',
      restic: 'the release for Linux from https://github.com/restic/restic/releases',
      dnglab: 'the release .deb from https://github.com/dnglab/dnglab/releases',
      gphoto2: 'sudo apt install gphoto2',
      lsblk: 'sudo apt install util-linux',
    });
  });

  it('gives the whole Hugin family one text, the three packages of the Docker image apt line, so a feature names one command', async () => {
    const tools = await report();
    const family = ['align_image_stack', 'pto_gen', 'cpfind', 'cpclean', 'autooptimiser', 'pano_modify', 'hugin_executor', 'enfuse'];
    for (const name of family) expect(tools.find((t) => t.name === name)?.install, name).toBe('sudo apt install hugin-tools enblend enfuse');
    expect(new Set(family.map((name) => installText(name, 'linux'))).size).toBe(1);
  });

  // A Debian package name may hold a dot or a plus inside, never at its end; a text ends in a letter or a digit, so no full stop and no space.
  const READS_AFTER_TO_INSTALL = /^(sudo apt install [a-z0-9][a-z0-9 .+-]*[a-z0-9]|the release( \.deb| for Linux)? from https:\/\/github\.com\/[a-z0-9-]+\/[a-z0-9-]+\/releases)$/;

  it('writes each text so that it reads after "To install: ": a command, or a noun phrase naming where the project release is, on one line with no full stop', () => {
    for (const [name, text] of Object.entries(INSTALL_ON_LINUX)) expect(text, name).toMatch(READS_AFTER_TO_INSTALL);
  });

  it('has a pin that refuses a trailing full stop or space, a second line, and a text that is not one of the two shapes', () => {
    const bad = ['sudo apt install ffmpeg.', 'sudo apt install ffmpeg ', 'sudo apt install ffmpeg\nsudo apt install x', 'sudo apt install', 'the release for Linux from https://github.com/rclone/rclone/releases.', 'download ffmpeg'];
    for (const text of bad) expect(text).not.toMatch(READS_AFTER_TO_INSTALL);
    for (const good of ['sudo apt install ffmpeg', 'sudo apt install hugin-tools enblend enfuse', 'sudo apt install libfoo1.2+dfsg']) expect(good).toMatch(READS_AFTER_TO_INSTALL);
  });

  it('says nothing to install for a tool that is found, bundled or not', async () => {
    const found = Object.fromEntries(['ffmpeg', 'ffprobe', 'gphoto2'].map((n) => [n, `/x/${n}`]));
    const tools = await report(found);
    for (const name of Object.keys(found)) expect(tools.find((t) => t.name === name), name).not.toHaveProperty('install');
    expect(tools.find((t) => t.name === 'lsblk')?.install).toBe('sudo apt install util-linux');
  });

  it('marks no tool unavailable on Linux (the device tools and Hugin are there to be had), and a fetched tool is not fetchable once found', async () => {
    expect((await report()).some((t) => t.unavailable === true)).toBe(false);
    const tools = await report({ ffmpeg: '/x/ffmpeg' });
    expect(tools.find((t) => t.name === 'ffmpeg')).not.toHaveProperty('fetchable');
    expect(tools.find((t) => t.name === 'gphoto2')).toMatchObject({ found: false, fetchable: true });
    expect(tools.find((t) => t.name === 'lsblk')).not.toHaveProperty('fetchable');
  });

  it('has a text for every tool the table names but the helper, the Immich CLI, udisksctl and perl (a desktop never shows an install text, and those two are desktop tools), and for nothing else (ascmhl is a checker the tests start, not a tool of the product)', () => {
    const named = toolNames().filter((name) => name !== HELPER_TOOL && name !== 'immich' && !DESKTOP_TOOLS.includes(name));
    for (const name of named) expect(INSTALL_ON_LINUX[name], name).toBeTruthy();
    expect(Object.keys(INSTALL_ON_LINUX).toSorted()).toEqual(named.toSorted());
    expect(installText('ascmhl', 'linux')).toBeUndefined();
    expect(installText('ffmpeg', 'win32')).toBeUndefined();
    expect(installText('ffmpeg', 'darwin')).toBeUndefined();
    expect(installText('immich', 'linux')).toBeUndefined();
  });
});

describe('missingToolWarnings', () => {
  it('names an enabled instance whose tool is missing, once per instance, in list order', async () => {
    const warnings = await missingToolWarnings(
      doc({ transforms: [instance('t1', 'panorama'), instance('t2', 'dng')], exporters: [instance('e1', 'restic')] }),
      lookupOf({ cpfind: '/x/cpfind', dnglab: '/x/dnglab' }),
      'linux', // on win32 Hugin's tools are unavailable when not all are found, not missing
    );
    expect(warnings).toEqual([
      't1 name is on but needs pano_modify, pto_gen, cpclean, autooptimiser and hugin_executor, which are not installed.',
      'e1 name is on but needs restic, which is not installed.',
    ]);
  });

  it('says nothing for a disabled instance, a found tool, or a type with no tools', async () => {
    const warnings = await missingToolWarnings(
      doc({ transforms: [instance('t1', 'dng', { enabled: false }), instance('t2', 'video'), instance('t3', 'share')] }),
      lookupOf({ ffmpeg: '/x/ffmpeg', ffprobe: '/x/ffprobe' }),
    );
    expect(warnings).toEqual([]);
  });

  it('words a .cmd shim as one AIM cannot run', async () => {
    const warnings = await missingToolWarnings(doc({ exporters: [instance('i', 'immich-cli')] }), lookupOf({ immich: 'C:\\npm\\immich.cmd' }, ['immich']));
    expect(warnings).toEqual(['i name is on but immich is a .cmd shim AIM cannot run.']);
  });

  it('reads the source and exporter lists too', async () => {
    const warnings = await missingToolWarnings(doc({ sources: [instance('c', 'ptp')], exporters: [instance('r', 'rclone')] }), lookupOf({}), 'linux');
    expect(warnings).toEqual(['r name is on but needs rclone, which is not installed.', 'c name is on but needs gphoto2, which is not installed.']);
  });
});

describe('every tool the product source runs is in TOOL_NEEDS', () => {
  const WORKER_SRC = path.resolve(import.meta.dirname);
  /** Files that start a tool and the names the scan must read from each: one per call shape the worker uses today. */
  const MUST_YIELD: Record<string, string[]> = {
    'thumbs.ts': ['ffmpeg'],
    'transforms/dng.ts': ['dnglab'],
    'transforms/panorama.ts': ['cpfind', 'hugin_executor'],
    'transforms/video.ts': ['ffmpeg', 'ffprobe'],
    'exporters/restic.ts': ['restic'],
    'exporters/immich-cli.ts': ['immich'],
    'exporters/rclone.ts': ['rclone'],
    'rclone/rcd.ts': ['rclone'],
    'lsblk.ts': ['lsblk'],
    'sources/block.ts': ['blkid', 'mount', 'umount', 'blockdev'],
    'sources/udisks.ts': ['udisksctl'],
    'sources/camera/gphoto2-transport.ts': ['gphoto2'],
    'sources/camera/usb-access-linux.ts': ['gio'],
    'sources/index.ts': ['gphoto2'],
    'exiftool-options.ts': ['perl'],
  };

  it('picks product files only: no tests, no test seams, none of the resolver itself', () => {
    expect(isProductSource('exporters/restic.ts')).toBe(true);
    expect(isProductSource('thumbs.ts')).toBe(true);
    expect(isProductSource('sources\\block.ts')).toBe(true);
    expect(isProductSource('thumbs.test.ts')).toBe(false);
    expect(isProductSource('transforms/video.lane.test.ts')).toBe(false);
    expect(isProductSource('exporters/restic.ts.orig')).toBe(false);
    expect(isProductSource('sys.ts')).toBe(false);
    expect(isProductSource('tools.ts')).toBe(false);
    expect(isProductSource('tool-needs.ts')).toBe(false);
  });

  it('reads the bare names a file passes to the runners, and the constants it passes', () => {
    const source = [
      "const RESTIC = 'restic';",
      "await run('ffmpeg', args);",
      "await this.run('lsblk', []);",
      "await stream(RESTIC, args);",
      "await runTool('dnglab', args, { ctx });",
      "await tool(chain, 'cpfind', args);",
      // Split so this file does not itself look like a real-tool test to scripts/lane-suites.test.mjs.
      "if (!(await commandExists" + "('gphoto2'))) return;",
      "await capture('ffprobe', ['-v']);",
      "await linesOf('enfuse', [file], ctx);",
      "const RCLONE = 'rclone';",
      "const found = await this.resolveFn(RCLONE);",
      "return (lookup ?? commandExists)(RCLONE);",
      'await run("blkid", args);',
      "db.update(jobs).run();",
      "await run(cmd, args);",
      "path.join(DIR);",
      "// await run('commented-out', [])",
    ].join('\n');
    expect(bareToolNames(source).toSorted()).toEqual(['blkid', 'cpfind', 'dnglab', 'enfuse', 'ffmpeg', 'ffprobe', 'gphoto2', 'lsblk', 'rclone', 'restic']);
  });

  it('reads a call once: a call written inside the quoted argument of another is part of that argument', () => {
    expect(bareToolNames(`await tool("run('lsblk')");`)).toEqual(["run('lsblk')"]);
    expect(bareToolNames("await run('ffmpeg', [run('cpfind', [])]);")).toEqual(['ffmpeg', 'cpfind']);
  });

  it('finds every bare tool name in the worker source in the registry', () => {
    const files = readdirSync(WORKER_SRC, { recursive: true, encoding: 'utf8' }).filter(isProductSource);
    // A floor, not a count to match: the worker has about a hundred product files, and the scan reaches into each folder.
    expect(files.length).toBeGreaterThan(80);
    const known = new Set([...toolNames(), ...OPTIONAL_PROGRAMS]);
    const unknown: string[] = [];
    const seen = new Set<string>();
    const yielded = new Map<string, string[]>();
    for (const file of files) {
      const names = bareToolNames(readFileSync(path.join(WORKER_SRC, file), 'utf8'));
      yielded.set(file.replaceAll('\\', '/'), names);
      for (const name of names) {
        seen.add(name);
        if (!known.has(name)) unknown.push(`${file}: ${name}`);
      }
    }
    expect(unknown).toEqual([]);
    // Each file that starts a tool must be read for it, by the call shape it uses (a literal, a constant, a resolver function).
    for (const [file, tools] of Object.entries(MUST_YIELD)) {
      expect(yielded.get(file), file).toEqual(expect.arrayContaining(tools));
    }
    // The other way round: a name in the table that nothing runs is a dead entry (or the scan lost a call shape).
    // The Windows helper is a file AIM starts through its own client (win-helper.ts), found by its path and never by this scan's runners.
    expect(toolNames().filter((name) => name !== HELPER_TOOL && !seen.has(name))).toEqual([]);
    // An optional program is no row, but something must still start it, or it is dead too.
    expect([...OPTIONAL_PROGRAMS].filter((name) => !seen.has(name))).toEqual([]);
  }, 20_000);
});

describe('the Windows helper as a need of the Windows sources', () => {
  const sources = (...types: string[]): AppSettings => doc({ sources: types.map((type) => instance(type, type)) });
  const helper = (report: ToolView[]): ToolView | undefined => report.find((t) => t.name === HELPER_TOOL);
  const FILE = String.raw`C:\aim\helper\aim-helper.exe`;

  it('is a need of the card reader (volumes) and of the USB camera (wpd), both Windows-only', () => {
    const needs = allNeeds().filter((need) => need.tools.includes(HELPER_TOOL));
    expect(needs.map((need) => [need.kind, need.typeId, need.windowsOnly])).toEqual([
      ['source', 'volumes', true],
      ['source', 'wpd', true],
    ]);
  });

  it('on win32 with the helper found: found at its path, needed by both, enabled as the instances are', async () => {
    const found: ToolLookup = async (name) => (name === HELPER_TOOL ? { name, path: FILE, via: 'tools', runnable: true } : undefined);
    const report = await toolsReport(sources('volumes', 'wpd'), found, 'win32');
    expect(helper(report)).toEqual({
      name: HELPER_TOOL,
      found: true,
      path: FILE,
      neededBy: [
        { kind: 'source', typeId: 'volumes', enabled: true },
        { kind: 'source', typeId: 'wpd', enabled: true },
      ],
    });
    expect(await missingToolWarnings(sources('volumes', 'wpd'), found, 'win32')).toEqual([]);
  });

  it('on win32 with the helper missing: not found, counted by the strip while a Windows source is on, and one warning for each source that is on', async () => {
    const report = await toolsReport(sources('volumes', 'wpd'), lookupOf({}), 'win32');
    expect(helper(report)).toEqual({ name: HELPER_TOOL, found: false, neededBy: [{ kind: 'source', typeId: 'volumes', enabled: true }, { kind: 'source', typeId: 'wpd', enabled: true }] });
    expect(await missingToolWarnings(sources('volumes', 'wpd'), lookupOf({}), 'win32')).toEqual([
      'volumes name is on but needs aim-helper, which is missing from this AIM build.',
      'wpd name is on but needs aim-helper, which is missing from this AIM build.',
    ]);
    // Neither instance on: the helper is listed as missing but nothing is counted or warned about.
    const off = await toolsReport(doc({ sources: [instance('volumes', 'volumes', { enabled: false })] }), lookupOf({}), 'win32');
    expect(helper(off)?.neededBy.map((n) => n.enabled)).toEqual([false, false]);
  });

  it('a helper that is there but too old for cameras is found: the report says what is on disk, and the camera type reads unknown (the log and one report say why)', async () => {
    // The tools report looks at the file system only (nothing is started), so a helper with no wpd.* commands is found like any other.
    const found: ToolLookup = async (name) => (name === HELPER_TOOL ? { name, path: FILE, via: 'tools', runnable: true } : undefined);
    expect(helper(await toolsReport(sources('wpd'), found, 'win32'))?.found).toBe(true);
  });

  it.each(['linux', 'darwin'] as const)('on %s shows nothing new: no helper in the report, no warning for a stored Windows source', async (platform) => {
    const report = await toolsReport(sources('volumes', 'wpd'), lookupOf({}), platform);
    expect(report.map((t) => t.name)).toEqual(toolNames().filter((name) => name !== HELPER_TOOL && !DESKTOP_TOOLS.includes(name)));
    expect(helper(report)).toBeUndefined();
    expect(await missingToolWarnings(sources('volumes', 'wpd'), lookupOf({}), platform)).toEqual([]);
  });

  it.each(['linux', 'darwin'] as const)('does not ask the lookup for the helper when saving settings on %s either', async (platform) => {
    const asked: string[] = [];
    await missingToolWarnings(sources('volumes', 'wpd'), async (name) => {
      asked.push(name);
      return undefined;
    }, platform);
    expect(asked).not.toContain(HELPER_TOOL);
    asked.length = 0;
    await missingToolWarnings(sources('volumes', 'wpd'), async (name) => {
      asked.push(name);
      return undefined;
    }, 'win32');
    expect(asked).toContain(HELPER_TOOL);
  });

  it('does not ask the lookup for the helper off Windows', async () => {
    const asked: string[] = [];
    await toolsReport(doc({}), async (name) => {
      asked.push(name);
      return undefined;
    }, 'linux');
    expect(asked).not.toContain(HELPER_TOOL);
  });
});

describe('the card reader of the volumes type: the helper on Windows, lsblk and udisksctl on a Linux desktop', () => {
  const sources = (...types: string[]): AppSettings => doc({ sources: types.map((type) => instance(type, type)) });
  const lsblk = (report: ToolView[]): ToolView | undefined => report.find((t) => t.name === 'lsblk');
  const none = lookupOf({});

  it('has three needs: lsblk and udisksctl (a Linux desktop only, each its own row) and the helper (Windows only)', () => {
    const needs = TOOL_NEEDS.source!.filter((need) => need.typeId === 'volumes');
    expect(needs).toEqual([
      { kind: 'source', typeId: 'volumes', tools: ['lsblk'], windows: false, desktopOnly: true },
      { kind: 'source', typeId: 'volumes', tools: ['udisksctl'], windows: false, desktopOnly: true },
      { kind: 'source', typeId: 'volumes', tools: [HELPER_TOOL], windowsOnly: true },
    ]);
  });

  it('on a Linux server, macOS and Windows lsblk is needed by block alone, and a stored volumes source asks for no Linux tool', async () => {
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      const report = await toolsReport(sources('volumes'), none, platform);
      expect(lsblk(report)?.neededBy.map((n) => n.typeId), platform).toEqual(['block']);
      expect(report.some((t) => t.name === 'udisksctl'), platform).toBe(false);
    }
    expect(await missingToolWarnings(sources('volumes'), none, 'linux')).toEqual([]);
    expect(await missingToolWarnings(sources('volumes'), none, 'win32')).toEqual(['volumes name is on but needs aim-helper, which is missing from this AIM build.']);
  });

  it('on a Linux desktop lsblk is needed by volumes alone, enabled as the instance is, the server card reader (block) and its programs are not in the report, and no helper is', async () => {
    const report = await toolsReport(sources('volumes'), none, 'linux', new Set(), undefined, new Set(), true);
    expect(lsblk(report)?.neededBy).toEqual([{ kind: 'source', typeId: 'volumes', enabled: true }]);
    for (const name of ['blkid', 'mount', 'umount', 'blockdev']) expect(report.some((t) => t.name === name), name).toBe(false);
    expect(report.some((t) => t.name === 'gphoto2')).toBe(true);
    expect(report.some((t) => t.name === HELPER_TOOL)).toBe(false);
  });

  it('the block row is the server card reader: a mark says so, and a Linux server still lists its programs', async () => {
    expect(TOOL_NEEDS.source?.find((need) => need.typeId === 'block')).toMatchObject({ serverOnly: true });
    const report = await toolsReport(sources('volumes'), none, 'linux', new Set(), undefined, new Set(), false);
    for (const name of ['lsblk', 'blkid', 'mount', 'umount', 'blockdev']) expect(report.some((t) => t.name === name), name).toBe(true);
  });

  it('on a Linux desktop a volumes source that is on warns when lsblk or udisksctl is missing, and says nothing when both are found', async () => {
    expect(await missingToolWarnings(sources('volumes'), none, 'linux', new Set(), new Set(), true)).toEqual(['volumes name is on but needs lsblk and udisksctl, which are not installed.']);
    expect(await missingToolWarnings(sources('volumes'), lookupOf({ lsblk: '/usr/bin/lsblk' }), 'linux', new Set(), new Set(), true)).toEqual(['volumes name is on but needs udisksctl, which is not installed.']);
    expect(await missingToolWarnings(sources('volumes'), lookupOf({ lsblk: '/usr/bin/lsblk', udisksctl: '/usr/bin/udisksctl' }), 'linux', new Set(), new Set(), true)).toEqual([]);
    expect(await missingToolWarnings(doc({ sources: [instance('volumes', 'volumes', { enabled: false })] }), none, 'linux', new Set(), new Set(), true)).toEqual([]);
  });

  it('desktop mode changes nothing off Linux: Windows keeps the helper and no lsblk need, macOS shows no volumes need', async () => {
    const win = await toolsReport(sources('volumes'), none, 'win32', new Set(), undefined, new Set(), true);
    expect(lsblk(win)?.neededBy.map((n) => n.typeId)).toEqual(['block']);
    expect(win.find((t) => t.name === HELPER_TOOL)?.neededBy.map((n) => n.typeId)).toEqual(['volumes', 'wpd']);
    expect(await missingToolWarnings(sources('volumes'), none, 'win32', new Set(), new Set(), true)).toEqual(['volumes name is on but needs aim-helper, which is missing from this AIM build.']);
    const mac = await toolsReport(sources('volumes'), none, 'darwin', new Set(), undefined, new Set(), true);
    expect(lsblk(mac)?.neededBy.map((n) => n.typeId)).toEqual(['block']);
  });

  it('on a Linux desktop no tool carries an install text, while a Linux server keeps every one it has', async () => {
    const everything = doc({
      transforms: [instance('v', 'video')],
      sources: [instance('volumes', 'volumes'), instance('g', 'ptp')],
    });
    const desktop = await toolsReport(everything, none, 'linux', new Set(), { arch: 'x64', checkout: false }, new Set(), true);
    expect(desktop.some((t) => 'install' in t)).toBe(false);
    expect(desktop.find((t) => t.name === 'lsblk')).toMatchObject({ found: false });
    expect(desktop.find((t) => t.name === 'udisksctl')).toEqual({ name: 'udisksctl', found: false, neededBy: [{ kind: 'source', typeId: 'volumes', enabled: true }] });
    const server = await toolsReport(everything, none, 'linux', new Set(), { arch: 'x64', checkout: false });
    expect(server.find((t) => t.name === 'lsblk')).toMatchObject({ install: INSTALL_ON_LINUX.lsblk });
    expect(server.find((t) => t.name === 'gphoto2')).toMatchObject({ install: INSTALL_ON_LINUX.gphoto2 });
  });
});

describe('programs AIM starts only when the system has them (OPTIONAL_PROGRAMS)', () => {
  const sources = (...types: string[]): AppSettings => doc({ sources: types.map((type) => instance(type, type)) });

  it('is gio, which lets the Linux desktop go of a camera it holds', () => {
    expect([...OPTIONAL_PROGRAMS]).toEqual(['gio']);
  });

  it('is no row of the table: a tool the report or the warnings could ask about', () => {
    for (const name of OPTIONAL_PROGRAMS) expect(toolNames()).not.toContain(name);
  });

  it('is never in the report, on any platform, and never warned about, found or not', async () => {
    const lookups = [lookupOf({}), lookupOf({ gio: '/usr/bin/gio', gphoto2: '/usr/bin/gphoto2' })];
    const doc = sources('ptp', 'volumes', 'block');
    for (const lookup of lookups) {
      for (const platform of ['linux', 'win32', 'darwin'] as const) {
        for (const desktop of [false, true]) {
          const report = await toolsReport(doc, lookup, platform, new Set(), undefined, new Set(), desktop);
          expect(report.map((t) => t.name), `${platform} ${desktop}`).not.toContain('gio');
          expect((await missingToolWarnings(doc, lookup, platform, new Set(), new Set(), desktop)).join('\n')).not.toContain('gio');
        }
      }
    }
  });

  it('is not asked of the lookup by the report', async () => {
    const asked: string[] = [];
    await toolsReport(sources('ptp'), (name) => {
      asked.push(name);
      return Promise.resolve(undefined);
    }, 'linux', new Set(), undefined, new Set(), true);
    expect(asked).not.toContain('gio');
  });
});

describe('gphoto2 on a Linux desktop and on a Linux server', () => {
  const cameras = doc({ sources: [instance('g', 'ptp')] });
  const none = lookupOf({});

  it('is shipped on an installed Linux app of either architecture (it went missing from the install) and fetched in a checkout, never on Windows', async () => {
    for (const arch of ['x64', 'arm64']) {
      const app = await toolsReport(cameras, none, 'linux', new Set(), { arch, checkout: false, bundled: true }, new Set(), true);
      expect(app.find((t) => t.name === 'gphoto2'), arch).toMatchObject({ found: false, shipped: true });
      const checkout = await toolsReport(cameras, none, 'linux', new Set(), { arch, checkout: true });
      expect(checkout.find((t) => t.name === 'gphoto2'), arch).toMatchObject({ found: false, fetchable: true });
    }
    const docker = await toolsReport(cameras, none, 'linux', new Set(), { arch: 'x64', checkout: false });
    expect(docker.find((t) => t.name === 'gphoto2')).not.toHaveProperty('shipped');
    expect(docker.find((t) => t.name === 'gphoto2')).not.toHaveProperty('fetchable');
    const windows = await toolsReport(cameras, none, 'win32', new Set(), { arch: 'x64', checkout: true, bundled: true });
    expect(windows.find((t) => t.name === 'gphoto2')).not.toHaveProperty('fetchable');
    expect(windows.find((t) => t.name === 'gphoto2')).not.toHaveProperty('shipped');
  });

  it('has an install sentence on the server and none on the desktop, which carries gphoto2 itself', async () => {
    const server = await toolsReport(cameras, none, 'linux', new Set(), { arch: 'x64', checkout: false });
    expect(server.find((t) => t.name === 'gphoto2')).toMatchObject({ found: false, install: 'sudo apt install gphoto2' });
    const desktop = await toolsReport(cameras, none, 'linux', new Set(), { arch: 'x64', checkout: false }, new Set(), true);
    expect(desktop.find((t) => t.name === 'gphoto2')).toMatchObject({ found: false });
    expect(desktop.find((t) => t.name === 'gphoto2')).not.toHaveProperty('install');
  });

  it('is still a need of the camera type on both, and the camera is enabled by its instance', async () => {
    for (const desktop of [false, true]) {
      const report = await toolsReport(cameras, none, 'linux', new Set(), undefined, new Set(), desktop);
      expect(report.find((t) => t.name === 'gphoto2')?.neededBy).toEqual([{ kind: 'source', typeId: 'ptp', enabled: true }]);
    }
  });
});

describe("ExifTool on a Linux desktop: it runs on the app's own Perl, which the Tools page lists", () => {
  const empty = doc({});
  const none = lookupOf({});
  const exiftool = { kind: 'core', typeId: 'exiftool', enabled: true };
  const perlOf = (tools: ToolView[]): ToolView | undefined => tools.find((t) => t.name === 'perl');

  it('is a need of the app itself, always on, of the Linux desktop only and with no Windows build', () => {
    expect(TOOL_NEEDS.core?.find((need) => need.typeId === 'exiftool')).toEqual({ kind: 'core', typeId: 'exiftool', tools: ['perl'], windows: false, desktopOnly: true });
  });

  it('lists perl as missing and shipped when an installed Linux app of either architecture has lost it, so the page says to install AIM again', async () => {
    for (const arch of ['x64', 'arm64']) {
      const tools = await toolsReport(empty, none, 'linux', new Set(), { arch, checkout: false, bundled: true }, new Set(), true);
      expect(perlOf(tools), arch).toEqual({ name: 'perl', found: false, shipped: true, neededBy: [exiftool] });
    }
  });

  it('offers the fetch from a checkout and gives no install sentence on a desktop, which carries its Perl itself', async () => {
    const tools = await toolsReport(empty, none, 'linux', new Set(), { arch: 'x64', checkout: true }, new Set(), true);
    expect(perlOf(tools)).toEqual({ name: 'perl', found: false, fetchable: true, neededBy: [exiftool] });
    expect(perlOf(tools)).not.toHaveProperty('install');
  });

  it('shows the program as found, and as shipped with the app, when it is in the app\'s own folder', async () => {
    const bundled = async (name: string): Promise<ResolvedTool | undefined> => (name === 'perl' ? { name, path: '/opt/aim/tools/perl/usr/bin/perl', via: 'bundled', runnable: true } : undefined);
    const tools = await toolsReport(empty, bundled, 'linux', new Set(), { arch: 'x64', checkout: false, bundled: true }, new Set(), true);
    expect(perlOf(tools)).toEqual({ name: 'perl', found: true, path: '/opt/aim/tools/perl/usr/bin/perl', bundled: true, neededBy: [exiftool] });
  });

  it('is not in the report of a Linux server, the Docker image, Windows or macOS, and never looked up there', async () => {
    for (const platform of ['linux', 'win32', 'darwin'] as const) {
      const asked: string[] = [];
      const lookup: ToolLookup = (name) => {
        asked.push(name);
        return Promise.resolve(undefined);
      };
      const tools = await toolsReport(empty, lookup, platform, new Set(), { arch: 'x64', checkout: true, bundled: true }, new Set(), false);
      expect(perlOf(tools), platform).toBeUndefined();
      expect(asked, platform).not.toContain('perl');
    }
    expect(perlOf(await toolsReport(empty, none, 'win32', new Set(), undefined, new Set(), true))).toBeUndefined();
  });

  it('is a need of no instance, so it adds no warning to a settings save', async () => {
    const everything = doc({ transforms: [instance('v', 'video')], sources: [instance('g', 'ptp')] });
    for (const lookup of [none, lookupOf({ perl: '/opt/aim/tools/perl/usr/bin/perl' })]) {
      const warnings = await missingToolWarnings(everything, lookup, 'linux', new Set(), new Set(), true);
      expect(warnings.join('\n')).not.toContain('perl');
    }
  });
});

describe('a tool left out when AIM was installed (the installer\'s record)', () => {
  const FFMPEG_OUT: ReadonlySet<string> = new Set(['ffmpeg', 'ffprobe']);
  const INSTALLED = { arch: 'x64', checkout: false, bundled: true };
  const report = (parts: Record<string, unknown>, found: Record<string, string>, leftOut: ReadonlySet<string>, platform: 'win32' | 'linux' = 'win32') =>
    toolsReport(doc(parts), lookupOf(found), platform, new Set(), INSTALLED, leftOut);
  const row = (tools: ToolView[], name: string): ToolView => tools.find((t) => t.name === name)!;

  it('is `left_out`, never shipped, fetchable or installable, and its needs are the ones it always had', async () => {
    const tools = await report({ transforms: [instance('v', 'video')] }, { rclone: 'C:/aim/rclone.exe' }, FFMPEG_OUT);
    expect(row(tools, 'ffmpeg')).toEqual({
      name: 'ffmpeg',
      found: false,
      left_out: true,
      left_out_item: 'ffmpeg',
      neededBy: [
        { kind: 'core', typeId: 'thumbnails', enabled: true },
        { kind: 'transform', typeId: 'video', enabled: true },
        { kind: 'transform', typeId: 'timelapse', enabled: false },
      ],
    });
    expect(row(tools, 'ffprobe')).toMatchObject({ found: false, left_out: true, left_out_item: 'ffmpeg' });
    expect(row(tools, 'ffprobe')).not.toHaveProperty('shipped');
    expect(row(tools, 'ffprobe')).not.toHaveProperty('fetchable');
    // A tool that is merely missing from the same install is still `shipped`.
    expect(row(tools, 'restic')).toMatchObject({ found: false, shipped: true });
    expect(row(tools, 'restic')).not.toHaveProperty('left_out');
  });

  it('is not `fetchable` in a checkout either, and keeps no install text on Linux', async () => {
    const tools = await toolsReport(doc({}), lookupOf({}), 'linux', new Set(), { arch: 'x64', checkout: true }, new Set(['dnglab']));
    expect(row(tools, 'dnglab')).toEqual({ name: 'dnglab', found: false, left_out: true, left_out_item: 'dnglab', neededBy: [{ kind: 'transform', typeId: 'dng', enabled: false }] });
    expect(row(tools, 'rclone')).toMatchObject({ fetchable: true });
  });

  it("the person's own copy is found and the row says nothing of it", async () => {
    const tools = await report({}, { ffmpeg: 'C:/mine/ffmpeg.exe' }, FFMPEG_OUT);
    expect(row(tools, 'ffmpeg')).toMatchObject({ found: true, path: 'C:/mine/ffmpeg.exe' });
    expect(row(tools, 'ffmpeg')).not.toHaveProperty('left_out');
    expect(row(tools, 'ffprobe')).toMatchObject({ found: false, left_out: true });
  });

  it('marks the need that holds only for some instances: restic needs rclone only for an rclone: repository', async () => {
    const tools = await report({}, { restic: 'C:/aim/restic.exe' }, new Set(['rclone']));
    expect(row(tools, 'rclone').neededBy).toEqual([
      { kind: 'exporter', typeId: 'rclone', enabled: false },
      { kind: 'exporter', typeId: 'restic', enabled: false, conditional: true },
      { kind: 'source', typeId: 'rclone', enabled: false },
    ]);
  });

  it('is not left out where the tool has no build: the unavailable reading stays', async () => {
    const tools = await report({}, {}, new Set(['gphoto2', 'lsblk']));
    expect(row(tools, 'gphoto2')).toMatchObject({ unavailable: true });
    expect(row(tools, 'gphoto2')).not.toHaveProperty('left_out');
  });

  it('names the installer item of each program: ffprobe is part of ffmpeg, the Hugin programs of Hugin', async () => {
    const hugin = LEFT_OUT_PROGRAMS.hugin!;
    const tools = await report({}, {}, new Set([...FFMPEG_OUT, ...hugin]));
    expect(row(tools, 'ffprobe').left_out_item).toBe('ffmpeg');
    expect(row(tools, 'pano_modify').left_out_item).toBe('Hugin');
    expect(row(tools, 'enfuse').left_out_item).toBe('Hugin');
  });

  it('reads unavailable, not left out, for Hugin on Windows when the fetch recorded that its installer did not unpack AND the record names hugin', async () => {
    const hugin = new Set(LEFT_OUT_PROGRAMS.hugin!);
    const tools = await toolsReport(doc({ transforms: [instance('p', 'panorama')] }), lookupOf({}), 'win32', new Set(['hugin']), INSTALLED, hugin);
    for (const name of ['enfuse', 'pano_modify', 'hugin_executor']) {
      expect(row(tools, name), name).toMatchObject({ found: false, unavailable: true });
      expect(row(tools, name), name).not.toHaveProperty('left_out');
    }
  });

  it('with the hugin key and one program the person supplied: that program is found, the others are left out', async () => {
    const hugin = new Set(LEFT_OUT_PROGRAMS.hugin!);
    const tools = await report({ transforms: [instance('p', 'panorama')] }, { enfuse: 'C:/mine/enfuse.exe' }, hugin);
    expect(row(tools, 'enfuse')).toMatchObject({ found: true, path: 'C:/mine/enfuse.exe' });
    expect(row(tools, 'enfuse')).not.toHaveProperty('left_out');
    for (const name of ['align_image_stack', 'pto_gen', 'cpfind', 'cpclean', 'autooptimiser', 'pano_modify', 'hugin_executor']) {
      expect(row(tools, name), name).toMatchObject({ found: false, left_out: true, left_out_item: 'Hugin' });
    }
  });

  it('is nothing at all with no record', async () => {
    const tools = await toolsReport(doc({}), lookupOf({}), 'win32', new Set(), INSTALLED);
    expect(tools.some((t) => 'left_out' in t)).toBe(false);
  });

  describe('the save warning', () => {
    const warn = (parts: Record<string, unknown>, found: Record<string, string>, leftOut: ReadonlySet<string>) =>
      missingToolWarnings(doc(parts), lookupOf(found), 'win32', new Set(), leftOut);

    it('says "<feature> is on but needs <tool>, which was left out when AIM was installed."', async () => {
      expect(await warn({ exporters: [instance('r', 'rclone')] }, {}, new Set(['rclone']))).toEqual(['r name is on but needs rclone, which was left out when AIM was installed.']);
    });

    it('names the installer item, once, for the programs of one key: ffmpeg for ffmpeg and ffprobe, Hugin for its programs', async () => {
      expect(await warn({ transforms: [instance('v', 'video')] }, {}, FFMPEG_OUT)).toEqual(['v name is on but needs ffmpeg, which was left out when AIM was installed.']);
      expect(await warn({ transforms: [instance('p', 'panorama')] }, {}, new Set(LEFT_OUT_PROGRAMS.hugin!))).toEqual(['p name is on but needs Hugin, which was left out when AIM was installed.']);
    });

    it('lists the items of two keys in the plural', async () => {
      const both = { exporters: [instance('b', 'restic', { config: { repository: 'rclone:r:p', password: 'secret-pass' } })] };
      expect(await warn(both, {}, new Set(['restic', 'rclone']))).toEqual(['b name is on but needs restic and rclone, which were left out when AIM was installed.']);
    });

    it('keeps the two apart: one left out, one simply not installed', async () => {
      expect(await warn({ transforms: [instance('v', 'video')] }, { ffprobe: 'C:/x/ffprobe.exe' }, new Set(['ffmpeg']))).toEqual(['v name is on but needs ffmpeg, which was left out when AIM was installed.']);
      expect(await warn({ exporters: [instance('b', 'restic', { config: { repository: 'rclone:r:p', password: 'secret-pass' } })] }, {}, new Set(['rclone']))).toEqual([
        'b name is on but needs restic, which is not installed.',
        'b name is on but needs rclone, which was left out when AIM was installed.',
      ]);
    });

    it('says nothing for a copy the person put there, a disabled instance, or an instance that does not need the tool', async () => {
      expect(await warn({ exporters: [instance('r', 'rclone')] }, { rclone: 'C:/mine/rclone.exe' }, new Set(['rclone']))).toEqual([]);
      expect(await warn({ exporters: [instance('r', 'rclone', { enabled: false })] }, {}, new Set(['rclone']))).toEqual([]);
      expect(await warn({ exporters: [instance('b', 'restic', { config: { repository: '/srv/restic', password: 'secret-pass' } })] }, { restic: 'C:/x/restic.exe' }, new Set(['rclone']))).toEqual([]);
    });
  });
});
