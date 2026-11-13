import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ToolView } from '@aim/core/events';
import { AppSettingsSchema } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { builtinRegistry } from './plugins/load.ts';
import { TOOL_NEEDS, allNeeds, bareToolNames, isProductSource, missingToolWarnings, toolNames, toolsReport } from './tool-needs.ts';
import type { ToolLookup } from './tool-needs.ts';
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

const doc = (parts: Record<string, unknown>): AppSettings => AppSettingsSchema.parse({ sources: [], ...parts });
const instance = (id: string, type: string, extra: Record<string, unknown> = {}) => ({ id, type, name: `${id} name`, config: {}, ...extra });

describe('TOOL_NEEDS', () => {
  it('lists every tool the process map names, under the kinds the brief gives', () => {
    expect(new Set(toolNames())).toEqual(
      new Set([
        'ffmpeg',
        'ffprobe',
        'dnglab',
        'heif-convert',
        'heif-info',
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
        'lsblk',
        'blkid',
        'mount',
        'umount',
        'blockdev',
      ]),
    );
    expect(TOOL_NEEDS.core).toEqual([{ kind: 'core', typeId: 'thumbnails', tools: ['ffmpeg'] }]);
  });

  it('keys each list by the kind its entries carry, and no entry is empty', () => {
    for (const [kind, needs] of Object.entries(TOOL_NEEDS)) {
      for (const need of needs) {
        expect(need.kind).toBe(kind);
        expect(need.tools.length).toBeGreaterThan(0);
      }
    }
    expect(allNeeds().length).toBe(Object.values(TOOL_NEEDS).flat().length);
  });

  it('names only type ids that exist: each transform, exporter and source entry matches a built-in type', () => {
    const registry = builtinRegistry();
    const typeIds = {
      transform: new Set(registry.transformers.keys()),
      exporter: new Set(registry.exporters.keys()),
      source: new Set(registry.sources.keys()),
    };
    for (const need of allNeeds()) {
      if (need.kind === 'core') continue;
      expect(typeIds[need.kind].has(need.typeId), `${need.kind} ${need.typeId}`).toBe(true);
    }
  });

  it('has no type twice within a kind', () => {
    for (const needs of Object.values(TOOL_NEEDS)) {
      const ids = needs.map((n) => n.typeId);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });
});

describe('toolsReport', () => {
  const all = lookupOf({});

  it('lists every tool once, missing ones included, in the registry order', async () => {
    const report = await toolsReport(doc({}), all);
    expect(report.map((t) => t.name)).toEqual(toolNames());
    expect(new Set(report.map((t) => t.name)).size).toBe(report.length);
    expect(report.every((t) => !t.found)).toBe(true);
  });

  it('gives a found tool its path and no problem; a missing one neither', async () => {
    const report = await toolsReport(doc({}), lookupOf({ ffmpeg: '/usr/bin/ffmpeg' }));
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

  it('keys on the name asked for: a heif-dec.exe found for heif-convert is still heif-convert', async () => {
    const lookup: ToolLookup = async (name) =>
      name === 'heif-convert' ? { name, path: 'C:\\tools\\heif-dec.exe', via: 'tools', runnable: true } : undefined;
    const report = await toolsReport(doc({}), lookup);
    expect(report.find((t) => t.name === 'heif-convert')).toMatchObject({ found: true, path: 'C:\\tools\\heif-dec.exe' });
    expect(report.some((t) => t.name === 'heif-dec')).toBe(false);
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
    await toolsReport(doc({}), async (name) => {
      asked.push(name);
      return undefined;
    });
    expect(asked.toSorted()).toEqual(toolNames().toSorted());
  });
});

describe('tools with no Windows build (windows: false)', () => {
  const none = lookupOf({});
  const DEVICE_TOOLS = ['lsblk', 'blkid', 'mount', 'umount', 'blockdev', 'gphoto2'];
  /** What the strip counts: not usable, not unavailable, and needed by something that is on. */
  const counted = (tools: ToolView[]): string[] => tools.filter((t) => !t.found && t.unavailable !== true && t.neededBy.some((n) => n.enabled)).map((t) => t.name);

  it('marks the Linux device sources and nothing else', () => {
    const flagged = allNeeds().filter((need) => need.windows === false);
    expect(flagged.map((need) => `${need.kind}:${need.typeId}`)).toEqual(['source:block', 'source:ptp']);
    expect(flagged.flatMap((need) => need.tools).toSorted()).toEqual(DEVICE_TOOLS.toSorted());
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

describe('missingToolWarnings', () => {
  it('names an enabled instance whose tool is missing, once per instance, in list order', async () => {
    const warnings = await missingToolWarnings(
      doc({ transforms: [instance('t1', 'panorama'), instance('t2', 'dng')], exporters: [instance('e1', 'restic')] }),
      lookupOf({ cpfind: '/x/cpfind', dnglab: '/x/dnglab' }),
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
      "await linesOf('heif-info', [file], ctx);",
      "db.update(jobs).run();",
      "await run(cmd, args);",
      "// await run('commented-out', [])",
    ].join('\n');
    expect(bareToolNames(source).toSorted()).toEqual(['cpfind', 'dnglab', 'ffmpeg', 'ffprobe', 'gphoto2', 'heif-info', 'lsblk', 'restic']);
  });

  it('finds every bare tool name in the worker source in the registry', () => {
    const files = readdirSync(WORKER_SRC, { recursive: true, encoding: 'utf8' }).filter(isProductSource);
    expect(files.length).toBeGreaterThan(20);
    const known = new Set(toolNames());
    const unknown: string[] = [];
    const seen = new Set<string>();
    for (const file of files) {
      for (const name of bareToolNames(readFileSync(path.join(WORKER_SRC, file), 'utf8'))) {
        seen.add(name);
        if (!known.has(name)) unknown.push(`${file}: ${name}`);
      }
    }
    expect(unknown).toEqual([]);
    // The other way round: a name in the table that nothing runs is a dead entry (or the scan lost a call shape).
    expect(toolNames().filter((name) => !seen.has(name))).toEqual([]);
  }, 20_000);
});
