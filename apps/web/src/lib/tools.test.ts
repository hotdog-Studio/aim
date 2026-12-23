import { describe, expect, it } from 'vitest';
import type { ToolView } from '@aim/core/events';
import { LEFT_OUT_PICKER_SUFFIX, TOOLS_ANCHOR, featureName, leftOutTypes, missingCount, needsNotes, toolLine } from './tools.ts';

const need = (kind: 'transform' | 'exporter' | 'source' | 'core', typeId: string, enabled = true) => ({ kind, typeId, enabled });
const found = (name: string, ...neededBy: ToolView['neededBy']): ToolView => ({ name, found: true, path: `/usr/bin/${name}`, neededBy });
const missing = (name: string, ...neededBy: ToolView['neededBy']): ToolView => ({ name, found: false, neededBy });
const shim = (name: string, ...neededBy: ToolView['neededBy']): ToolView => ({ name, found: false, path: `C:\\npm\\${name}.cmd`, problem: 'cmd-shim', neededBy });

describe('the tools anchor', () => {
  it('is the id of the Settings "Tools" section', () => {
    expect(TOOLS_ANCHOR).toBe('tools');
  });
});

describe('missingCount', () => {
  it('counts tools, not features: one tool needed by two enabled features is one', () => {
    const tools = [missing('ffmpeg', need('core', 'thumbnails'), need('transform', 'video')), missing('ffprobe', need('transform', 'video'))];
    expect(missingCount(tools)).toBe(2);
  });

  it('counts a missing tool only when an enabled feature needs it', () => {
    expect(missingCount([missing('dnglab', need('transform', 'dng', false))])).toBe(0);
    expect(missingCount([missing('dnglab', need('transform', 'dng', false), need('transform', 'other', true))])).toBe(1);
  });

  it('does not count a found tool, and counts a .cmd shim', () => {
    expect(missingCount([found('ffmpeg', need('core', 'thumbnails'))])).toBe(0);
    expect(missingCount([shim('immich', need('exporter', 'immich-cli'))])).toBe(1);
  });

  it('is 0 for no report (a worker older than the report)', () => {
    expect(missingCount([])).toBe(0);
  });
});

describe('needsNotes on a feature whose missing tools tools:fetch can fetch', () => {
  it('adds the command to the note, only when a missing tool is fetchable', () => {
    const tools: ToolView[] = [{ ...missing('cpfind', need('transform', 'panorama')), fetchable: true }, missing('dnglab', need('transform', 'dng'))];
    expect(needsNotes(tools, 'transform', 'panorama')).toEqual(['Needs cpfind, which is not installed (run corepack pnpm tools:fetch)']);
    expect(needsNotes(tools, 'transform', 'dng')).toEqual(['Needs dnglab, which is not installed']);
  });
});

describe('needsNotes on a feature whose missing tools a person installs (Linux)', () => {
  const apt = (name: string, install: string, ...by: ToolView['neededBy']): ToolView => ({ ...missing(name, ...by), install });

  it('ends the note with "To install: " and each distinct text once: the Hugin family is one command, a project release a phrase', () => {
    const hugin = 'sudo apt install hugin-tools enblend enfuse';
    const tools: ToolView[] = [apt('pto_gen', hugin, need('transform', 'panorama')), apt('cpfind', hugin, need('transform', 'panorama')), apt('hugin_executor', hugin, need('transform', 'panorama'))];
    expect(needsNotes(tools, 'transform', 'panorama')).toEqual(['Needs pto_gen, cpfind and hugin_executor, which are not installed. To install: sudo apt install hugin-tools enblend enfuse']);
    const dnglab = 'the release .deb from https://github.com/dnglab/dnglab/releases';
    expect(needsNotes([apt('dnglab', dnglab, need('transform', 'dng'))], 'transform', 'dng')).toEqual([`Needs dnglab, which is not installed. To install: ${dnglab}`]);
    const mixed: ToolView[] = [apt('ffmpeg', 'sudo apt install ffmpeg', need('transform', 'video')), apt('rclone', 'the release for Linux from https://github.com/rclone/rclone/releases', need('transform', 'video'))];
    expect(needsNotes(mixed, 'transform', 'video')).toEqual(['Needs ffmpeg and rclone, which are not installed. To install: sudo apt install ffmpeg; the release for Linux from https://github.com/rclone/rclone/releases']);
  });

  it('puts the fetch command first, in the brackets as before, when a tool is also fetchable', () => {
    const both: ToolView[] = [{ ...apt('ffmpeg', 'sudo apt install ffmpeg', need('transform', 'video')), fetchable: true }];
    expect(needsNotes(both, 'transform', 'video')).toEqual(['Needs ffmpeg, which is not installed (run corepack pnpm tools:fetch). To install: sudo apt install ffmpeg']);
  });

  it('adds nothing for a tool with no install text, a found tool, or a tool this system has no build of', () => {
    expect(needsNotes([missing('dnglab', need('transform', 'dng'))], 'transform', 'dng')).toEqual(['Needs dnglab, which is not installed']);
    expect(needsNotes([{ ...apt('lsblk', 'sudo apt install util-linux', need('source', 'block')), unavailable: true }], 'source', 'block')).toEqual(['Not available on Windows']);
  });
});

describe('gphoto2 on a Linux desktop and on a Linux server', () => {
  const camera = need('source', 'ptp');
  /** What the worker sends for a Linux server (the install sentence of the table) and for a Linux desktop (none: the app carries its tools). */
  const server: ToolView = { name: 'gphoto2', found: false, install: 'sudo apt install gphoto2', neededBy: [camera] };
  const desktop: ToolView = { name: 'gphoto2', found: false, neededBy: [camera] };
  const names = (n: ToolView['neededBy'][number]): string => `${n.kind}:${n.typeId}`;

  it('tells a server how to install it in the camera\'s note, and tells a desktop no such thing', () => {
    expect(needsNotes([server], 'source', 'ptp')).toEqual(['Needs gphoto2, which is not installed. To install: sudo apt install gphoto2']);
    const notes = needsNotes([desktop], 'source', 'ptp');
    expect(notes).toEqual(['Needs gphoto2, which is not installed']);
    expect(notes.join('\n')).not.toContain('To install');
    expect(notes.join('\n')).not.toContain('sudo');
  });

  it('says the same in the tool\'s own line: the install sentence on a server only', () => {
    expect(toolLine(server, names)).toContain('To install: sudo apt install gphoto2');
    expect(toolLine(desktop, names)).not.toContain('To install');
    expect(toolLine(desktop, names)).not.toContain('sudo');
  });
});

describe('needsNotes (the line on a feature that needs a tool that is not usable)', () => {
  const tools = [
    missing('pano_modify', need('transform', 'panorama')),
    missing('pto_gen', need('transform', 'panorama')),
    found('cpfind', need('transform', 'panorama')),
    missing('dnglab', need('transform', 'dng', false)),
    shim('immich', need('exporter', 'immich-cli')),
    missing('rclone', need('exporter', 'rclone'), need('source', 'rclone')),
  ];

  it('names one missing tool', () => {
    expect(needsNotes(tools, 'transform', 'dng')).toEqual(['Needs dnglab, which is not installed']);
  });

  it('lists several in the report’s order, and leaves out a found one', () => {
    expect(needsNotes(tools, 'transform', 'panorama')).toEqual(['Needs pano_modify and pto_gen, which are not installed']);
  });

  it('words a .cmd shim apart', () => {
    expect(needsNotes(tools, 'exporter', 'immich-cli')).toEqual(['Needs immich, which is a .cmd shim AIM cannot run']);
  });

  it('matches the kind as well as the type id', () => {
    expect(needsNotes(tools, 'exporter', 'rclone')).toEqual(['Needs rclone, which is not installed']);
    expect(needsNotes(tools, 'source', 'rclone')).toEqual(['Needs rclone, which is not installed']);
    expect(needsNotes(tools, 'source', 'dng')).toEqual([]);
  });

  it('is empty for a feature with nothing missing, or when there is no report', () => {
    expect(needsNotes(tools, 'transform', 'video')).toEqual([]);
    expect(needsNotes([], 'transform', 'dng')).toEqual([]);
  });
});

describe('needsNotes on a feature with a conditional need (Restic needs rclone only for an rclone: repository)', () => {
  const restic = (enabled: boolean, rclone: boolean): ToolView[] => [
    found('restic', need('exporter', 'restic', enabled)),
    missing('rclone', need('exporter', 'rclone', enabled && rclone), need('exporter', 'restic', enabled && rclone)),
  ];

  it('leaves out the tool whose condition does not hold while the feature itself is on', () => {
    expect(needsNotes(restic(true, false), 'exporter', 'restic')).toEqual([]);
  });

  it('names it when the condition holds', () => {
    expect(needsNotes(restic(true, true), 'exporter', 'restic')).toEqual(['Needs rclone, which is not installed']);
  });

  it('names every missing tool of a feature that is off (the instance may be switched on)', () => {
    expect(needsNotes(restic(false, false), 'exporter', 'restic')).toEqual(['Needs rclone, which is not installed']);
  });

  it('still names an unconditional tool that is missing while the feature is on', () => {
    const tools = [missing('restic', need('exporter', 'restic')), missing('rclone', need('exporter', 'restic', false))];
    expect(needsNotes(tools, 'exporter', 'restic')).toEqual(['Needs restic, which is not installed']);
  });
});

describe('a tool with no Windows build (unavailable)', () => {
  const lsblk: ToolView = { name: 'lsblk', found: false, unavailable: true, neededBy: [need('source', 'block')] };
  const blkid: ToolView = { name: 'blkid', found: false, unavailable: true, neededBy: [need('source', 'block')] };

  it('is never counted as missing', () => {
    expect(missingCount([lsblk, blkid])).toBe(0);
    expect(missingCount([lsblk, missing('ffmpeg', need('core', 'thumbnails'))])).toBe(1);
  });

  it('puts "Not available on Windows" on the feature that needs it, once, instead of "Needs … not installed"', () => {
    expect(needsNotes([lsblk, blkid], 'source', 'block')).toEqual(['Not available on Windows']);
    expect(needsNotes([lsblk, missing('ffmpeg', need('source', 'block'))], 'source', 'block')).toEqual([
      'Needs ffmpeg, which is not installed',
      'Not available on Windows',
    ]);
    expect(needsNotes([lsblk], 'source', 'ptp')).toEqual([]);
  });

  it('is a row of the Tools section that says so and what needs it', () => {
    const names = (n: ToolView['neededBy'][number]): string => `${n.kind}:${n.typeId}`;
    expect(toolLine(lsblk, names)).toBe('Not available on Windows — needed by source:block');
  });
});

describe('featureName', () => {
  const plugins = [
    { kind: 'transformer' as const, typeId: 'video', displayName: 'Video proxy / compatible MP4' },
    { kind: 'exporter' as const, typeId: 'rclone', displayName: 'rclone' },
    { kind: 'source' as const, typeId: 'rclone', displayName: 'rclone remote' },
  ];

  it('is the plugin’s display name for its kind, the type id for one no plugin describes, and a name for the core', () => {
    expect(featureName(plugins, need('transform', 'video'))).toBe('Video proxy / compatible MP4');
    expect(featureName(plugins, need('source', 'rclone'))).toBe('rclone remote');
    expect(featureName(plugins, need('exporter', 'rclone'))).toBe('rclone');
    expect(featureName(plugins, need('transform', 'gone'))).toBe('gone');
    expect(featureName(plugins, need('core', 'thumbnails'))).toBe('Thumbnails');
    expect(featureName(plugins, need('core', 'exiftool'))).toBe('ExifTool');
    expect(featureName(plugins, need('core', 'other'))).toBe('other');
  });
});

describe('toolLine (a row of the Tools section)', () => {
  const names = (n: ToolView['neededBy'][number]): string => `${n.kind}:${n.typeId}`;

  it('says where a found tool is', () => {
    expect(toolLine(found('ffmpeg', need('core', 'thumbnails')), names)).toBe('Found at /usr/bin/ffmpeg');
  });

  it('says a missing tool is not installed and what needs it, the enabled ones first and all of them named', () => {
    const tool = missing('ffmpeg', need('core', 'thumbnails'), need('transform', 'timelapse', false), need('transform', 'video'));
    expect(toolLine(tool, names)).toBe('Not installed — needed by core:thumbnails, transform:video, transform:timelapse (off)');
  });

  it('says how to get a missing tool that tools:fetch fetches (Windows), and nothing of the kind for one that is not fetchable', () => {
    const fetchable: ToolView = { ...missing('ffmpeg', need('core', 'thumbnails')), fetchable: true };
    expect(toolLine(fetchable, names)).toBe('Not installed — needed by core:thumbnails. Run corepack pnpm tools:fetch to get it');
    expect(toolLine({ ...fetchable, neededBy: [] }, names)).toBe('Not installed. Run corepack pnpm tools:fetch to get it');
    expect(toolLine(missing('ffmpeg', need('core', 'thumbnails')), names)).toBe('Not installed — needed by core:thumbnails');
    expect(toolLine({ ...fetchable, found: true, path: 'C:\\x\\ffmpeg.exe' }, names)).toBe('Found at C:\\x\\ffmpeg.exe');
  });

  it('says what to install for a missing tool that has an install text (Linux), after the fetch command when it has both', () => {
    const tool: ToolView = { ...missing('gphoto2', need('source', 'ptp')), install: 'sudo apt install gphoto2' };
    expect(toolLine(tool, names)).toBe('Not installed — needed by source:ptp. To install: sudo apt install gphoto2');
    expect(toolLine({ ...tool, neededBy: [] }, names)).toBe('Not installed. To install: sudo apt install gphoto2');
    expect(toolLine({ ...tool, fetchable: true }, names)).toBe('Not installed — needed by source:ptp. Run corepack pnpm tools:fetch to get it. To install: sudo apt install gphoto2');
    expect(toolLine({ ...tool, found: true, path: '/usr/bin/gphoto2' }, names)).toBe('Found at /usr/bin/gphoto2');
  });

  it('says a tool that ships with AIM is included with it, and where, on either platform\'s path style', () => {
    for (const entry of ['/app/worker/node_modules/@immich/cli/bin/immich', 'C:\\aim\\worker\\node_modules\\@immich\\cli\\bin\\immich']) {
      const tool: ToolView = { name: 'immich', found: true, path: entry, bundled: true, neededBy: [need('exporter', 'immich-cli')] };
      expect(toolLine(tool, names)).toBe(`Included with AIM at ${entry}`);
    }
  });

  it('says what a shim the exporter runs through its package starts', () => {
    const tool: ToolView = { name: 'immich', found: true, path: 'C:\\npm\\immich.cmd', runs: 'C:\\npm\\node_modules\\@immich\\cli\\bin\\immich', neededBy: [need('exporter', 'immich-cli')] };
    expect(toolLine(tool, names)).toBe('Found at C:\\npm\\immich.cmd, started through C:\\npm\\node_modules\\@immich\\cli\\bin\\immich');
    expect(missingCount([tool])).toBe(0);
  });

  it('puts a .cmd shim in the words the resolver uses', () => {
    expect(toolLine(shim('immich', need('exporter', 'immich-cli')), names)).toBe(
      'immich was found at C:\\npm\\immich.cmd, but it is a .cmd shim AIM cannot run. Install the program itself or put its .exe in the tools folder. Needed by exporter:immich-cli',
    );
  });
});

describe("ExifTool's own Perl on a Linux desktop that has lost it", () => {
  const perl: ToolView = { ...missing('perl', need('core', 'exiftool')), shipped: true };
  const names = (n: ToolView['neededBy'][number]): string => featureName([], n);

  it('shows the Tools page a row that names ExifTool, says Perl came with AIM and to install AIM again, and offers no system Perl', () => {
    const line = toolLine(perl, names);
    expect(line).toBe('Missing from this AIM install: it came with AIM, so install AIM again, or put the program in the tools folder — needed by ExifTool');
    expect(line).not.toMatch(/apt|sudo|To install:/);
  });

  it('is counted as missing', () => {
    expect(missingCount([perl])).toBe(1);
  });
});

describe('a bundled tool that is missing from an installed app (shipped)', () => {
  const names = (n: ToolView['neededBy'][number]): string => `${n.kind}:${n.typeId}`;
  const rclone: ToolView = { ...missing('rclone', need('exporter', 'rclone'), need('source', 'rclone', false)), shipped: true };

  it('is a row that says it came with AIM and to install AIM again, and what needs it', () => {
    expect(toolLine(rclone, names)).toBe(
      'Missing from this AIM install: it came with AIM, so install AIM again, or put the program in the tools folder — needed by exporter:rclone, source:rclone (off)',
    );
    expect(toolLine(rclone, names)).not.toMatch(/Not installed/);
  });

  it('is a note that says the same, apart from the tools that are not installed, and never the fetch command', () => {
    expect(needsNotes([rclone], 'exporter', 'rclone')).toEqual([
      'Needs rclone, which is missing from this AIM install (it came with AIM: install AIM again, or put the program in the tools folder)',
    ]);
    const mixed = [rclone, missing('pto_gen', need('exporter', 'rclone'))];
    expect(needsNotes(mixed, 'exporter', 'rclone')).toEqual([
      'Needs pto_gen, which is not installed',
      'Needs rclone, which is missing from this AIM install (it came with AIM: install AIM again, or put the program in the tools folder)',
    ]);
  });

  it('is still counted as missing, and a tool that is not shipped reads as before', () => {
    expect(missingCount([rclone])).toBe(1);
    expect(toolLine(missing('rclone', need('exporter', 'rclone')), names)).toBe('Not installed — needed by exporter:rclone');
  });
});

describe('the Windows helper (aim-helper): part of the AIM build, not something a user installs', () => {
  const names = (n: ToolView['neededBy'][number]): string => `${n.kind}:${n.typeId}`;
  const helper = missing('aim-helper', need('source', 'volumes'), need('source', 'wpd'));

  it('is a row that says it is missing from this AIM build, what to do, and what needs it', () => {
    expect(toolLine(helper, names)).toBe(
      'Missing from this AIM build: the helper is built with AIM, not installed separately; build AIM again, or point AIM_HELPER_PATH at aim-helper.exe — needed by source:volumes, source:wpd',
    );
  });

  it('is a note on the source that needs it that does not say "not installed"', () => {
    expect(needsNotes([helper], 'source', 'wpd')).toEqual(['Needs aim-helper, which is missing from this AIM build']);
    expect(needsNotes([helper], 'source', 'volumes')).toEqual(['Needs aim-helper, which is missing from this AIM build']);
  });

  it('is still counted as missing while a source that needs it is on, and found reads as any tool does', () => {
    expect(missingCount([helper])).toBe(1);
    expect(toolLine(found('aim-helper', need('source', 'wpd')), names)).toBe('Found at /usr/bin/aim-helper');
  });
});

describe('a tool left out when AIM was installed (left_out)', () => {
  const names = (n: ToolView['neededBy'][number]): string => `${n.kind}:${n.typeId}`;
  /** What the worker sends: the installer item the program is part of. */
  const ITEM: Record<string, string> = { ffprobe: 'ffmpeg', pano_modify: 'Hugin', enfuse: 'Hugin' };
  const leftOut = (name: string, ...neededBy: ToolView['neededBy']): ToolView => ({ name, found: false, left_out: true, left_out_item: ITEM[name] ?? name, neededBy });
  const AGAIN = "To add it, run AIM's installer again and tick it.";
  const tickItem = (item: string): string => `To add it, run AIM's installer again and tick ${item}.`;

  it('is a row that says it was left out, what needs it (the enabled ones first), and how to add it', () => {
    const rclone = leftOut('rclone', need('exporter', 'rclone'), need('source', 'rclone', false));
    expect(toolLine(rclone, names)).toBe(`Left out when AIM was installed — needed by exporter:rclone, source:rclone (off). ${tickItem('rclone')}`);
    expect(toolLine(leftOut('rclone'), names)).toBe(`Left out when AIM was installed. ${tickItem('rclone')}`);
  });

  it('names the installer item to tick in the row of a program that is part of one: ffprobe is part of ffmpeg, pano_modify of Hugin', () => {
    expect(toolLine(leftOut('ffprobe', need('transform', 'video')), names)).toBe(`Left out when AIM was installed — needed by transform:video. ${tickItem('ffmpeg')}`);
    expect(toolLine(leftOut('pano_modify', need('transform', 'panorama')), names)).toBe(`Left out when AIM was installed — needed by transform:panorama. ${tickItem('Hugin')}`);
    // A report with no item (an older worker) falls back to the tool's own name.
    expect(toolLine({ name: 'dnglab', found: false, left_out: true, neededBy: [] }, names)).toBe(`Left out when AIM was installed. ${tickItem('dnglab')}`);
  });

  it('is never counted as missing: a deliberate choice is no warning', () => {
    expect(missingCount([leftOut('ffmpeg', need('core', 'thumbnails')), leftOut('ffprobe', need('transform', 'video'))])).toBe(0);
    expect(missingCount([leftOut('ffmpeg', need('core', 'thumbnails')), missing('dnglab', need('transform', 'dng'))])).toBe(1);
  });

  it('is a note under an instance of a feature that needs it: "Needs <tool>, which was left out when AIM was installed. To add it, ..."', () => {
    expect(needsNotes([leftOut('dnglab', need('transform', 'dng'))], 'transform', 'dng')).toEqual([`Needs dnglab, which was left out when AIM was installed. ${AGAIN}`]);
    expect(needsNotes([leftOut('dnglab', need('transform', 'dng'))], 'transform', 'video')).toEqual([]);
  });

  it('names the installer item once for the programs of one item: ffmpeg and ffprobe are "ffmpeg", Hugin’s programs are "Hugin"', () => {
    const video = [leftOut('ffmpeg', need('transform', 'video')), leftOut('ffprobe', need('transform', 'video'))];
    expect(needsNotes(video, 'transform', 'video')).toEqual([`Needs ffmpeg, which was left out when AIM was installed. ${AGAIN}`]);
    const pano = [leftOut('pano_modify', need('transform', 'panorama')), leftOut('enfuse', need('transform', 'panorama'))];
    expect(needsNotes(pano, 'transform', 'panorama')).toEqual([`Needs Hugin, which was left out when AIM was installed. ${AGAIN}`]);
  });

  it('lists two or more items in one note, in the plural', () => {
    const tools = [leftOut('ffmpeg', need('transform', 'timelapse')), leftOut('pano_modify', need('transform', 'timelapse')), leftOut('dnglab', need('transform', 'timelapse'))];
    expect(needsNotes(tools, 'transform', 'timelapse')).toEqual(["Needs ffmpeg, Hugin and dnglab, which were left out when AIM was installed. To add them, run AIM's installer again and tick them."]);
    expect(needsNotes(tools.slice(0, 2), 'transform', 'timelapse')).toEqual(["Needs ffmpeg and Hugin, which were left out when AIM was installed. To add them, run AIM's installer again and tick them."]);
  });

  it('keeps the notes apart from a tool that is merely not installed, and from one with no build', () => {
    const tools = [leftOut('ffmpeg', need('transform', 'video')), missing('ffprobe', need('transform', 'video'))];
    expect(needsNotes(tools, 'transform', 'video')).toEqual(['Needs ffprobe, which is not installed', `Needs ffmpeg, which was left out when AIM was installed. ${AGAIN}`]);
    const lsblk: ToolView = { name: 'lsblk', found: false, unavailable: true, neededBy: [need('source', 'block')] };
    expect(needsNotes([lsblk, leftOut('mount', need('source', 'block'))], 'source', 'block')).toEqual([`Needs mount, which was left out when AIM was installed. ${AGAIN}`, 'Not available on Windows']);
  });

  it('leaves out the need that holds only for some instances while the feature is on (restic needs rclone only for an rclone: repository)', () => {
    const rclone = (rcloneRepo: boolean): ToolView[] => [
      found('restic', need('exporter', 'restic')),
      leftOut('rclone', need('exporter', 'rclone', false), { ...need('exporter', 'restic', rcloneRepo), conditional: true }),
    ];
    expect(needsNotes(rclone(false), 'exporter', 'restic')).toEqual([]);
    expect(needsNotes(rclone(true), 'exporter', 'restic')).toEqual([`Needs rclone, which was left out when AIM was installed. ${AGAIN}`]);
  });

  describe('leftOutTypes (the Add lists)', () => {
    it('names the plugin types that cannot work: every need of a left-out tool, by plugin kind, and no core need', () => {
      const tools = [leftOut('ffmpeg', need('core', 'thumbnails'), need('transform', 'video'), need('transform', 'timelapse', false)), leftOut('dnglab', need('transform', 'dng', false)), found('restic', need('exporter', 'restic'))];
      expect([...leftOutTypes(tools, 'transformer')].toSorted()).toEqual(['dng', 'timelapse', 'video']);
      expect(leftOutTypes(tools, 'exporter').size).toBe(0);
      expect(leftOutTypes(tools, 'source').size).toBe(0);
    });

    it('does not name a type for a need that holds only for some instances: restic stays on the list when only rclone was left out', () => {
      const tools = [leftOut('rclone', need('exporter', 'rclone'), { ...need('exporter', 'restic'), conditional: true }, need('source', 'rclone'))];
      expect([...leftOutTypes(tools, 'exporter')]).toEqual(['rclone']);
      expect([...leftOutTypes(tools, 'source')]).toEqual(['rclone']);
    });

    it('names nothing for a tool that is merely missing or unavailable, and the suffix is the words of the list', () => {
      expect(leftOutTypes([missing('ffmpeg', need('transform', 'video'))], 'transformer').size).toBe(0);
      expect(LEFT_OUT_PICKER_SUFFIX).toBe(' — left out when AIM was installed');
    });
  });
});
