// What each feature needs, and the tools report. One table lists, for every transform, exporter and source type
// that starts an outside program, the programs it starts; the health report and the Settings page read it. It names what is needed
// and how that is worded; it does not change what a missing tool does: a feature whose tool is missing still fails on its own, with
// the wording it has always had.
import type { ToolView } from '@aim/core/events';
import { currentPlatform } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import type { AppSettings } from '@aim/core/settings';
import { cliCommandFor } from './exporters/immich-cli.ts';
import { usesRclone } from './exporters/restic.ts';
import { BUNDLED_PLATFORM_KEYS, leftOutItem } from './tools.ts';
import type { ResolvedTool } from './tools.ts';

export type NeedKind = ToolView['neededBy'][number]['kind'];

/**
 * The Windows helper (`aim-helper.exe`): not a program the runners start but the one AIM talks to through its own client
 * (`win-helper.ts`), listed here so the Tools section and the Dashboard strip say when it is missing. It is found by its path (the folder
 * the build puts it in, or `AIM_HELPER_PATH`), never by the tools folder or PATH (`helper-tool.ts`), and exists on Windows only.
 */
export const HELPER_TOOL = 'aim-helper';

/** A feature and the programs it starts. `tools` are the names asked of the resolver. */
export interface ToolNeed {
  kind: NeedKind;
  /** The plugin type id (`video`, `restic`, `ptp`); for a `core` need, the part of AIM (`thumbnails`). */
  typeId: string;
  tools: string[];
  /**
   * `false`: the tools have no build for Windows, so on a Windows worker this feature's tools are unavailable, never missing. `'when-found'`:
   * there is a build, but AIM may not be able to get it there (Hugin's only Windows file is an installer that may not unpack): on a Windows
   * worker the feature's tools are unavailable, never missing, unless every one of them was found. Absent: they have a build and are expected.
   */
  windows?: false | 'when-found';
  /** With `windows: 'when-found'`: the tool of `scripts/tools-manifest.json` that `corepack pnpm tools:fetch` fetches for this need and whose failed unpack is recorded (`hugin`). */
  fetchedBy?: string;
  /**
   * `true`: the tools exist on Windows only (the Windows helper). On any other platform the need is left out altogether: a tool only such
   * needs name is not in the report, and the need raises no warning, so Linux shows nothing new.
   */
  windowsOnly?: true;
  /**
   * `true`: the need exists on a Linux desktop only (`AIM_DESKTOP=1`): the `volumes` card reader there reads `lsblk` and asks `udisksctl`. On a Linux server and on
   * every other platform the need is left out altogether, as a `windowsOnly` one is off Windows, so a tool only such needs name is not in the report.
   */
  desktopOnly?: true;
  /**
   * `true`: the need is the server's: on a Linux desktop (`AIM_DESKTOP=1`) the feature is never registered (the desktop's card reader is `volumes`), so the need is left
   * out altogether, and a tool only such needs name is not in the report.
   */
  serverOnly?: true;
  /** Given an instance's config: whether this instance needs these tools. Absent: every instance of the type does. */
  when?: (config: Record<string, unknown>) => boolean;
}

/**
 * Every program AIM starts, by the kind of feature that starts it. exiftool itself is not here: it comes inside the install, as a Perl script; what a Linux desktop
 * needs for it is the app's own Perl, the `exiftool` core need (never a Perl of the system: `exiftool-options.ts`). restic also
 * starts rclone, but only for an `rclone:` repository: that is its second entry, with `when`.
 */
export const TOOL_NEEDS: Record<string, ToolNeed[]> = {
  core: [
    { kind: 'core', typeId: 'thumbnails', tools: ['ffmpeg'] },
    // ExifTool reads every file's capture date. On a Linux desktop it runs on the Perl the app ships; without it every read fails and says so.
    { kind: 'core', typeId: 'exiftool', tools: ['perl'], windows: false, desktopOnly: true },
  ],
  transform: [
    { kind: 'transform', typeId: 'video', tools: ['ffmpeg', 'ffprobe'] },
    { kind: 'transform', typeId: 'dng', tools: ['dnglab'] },
    { kind: 'transform', typeId: 'timelapse', tools: ['ffmpeg'] },
    { kind: 'transform', typeId: 'hdr', tools: ['align_image_stack', 'enfuse'], windows: 'when-found', fetchedBy: 'hugin' },
    { kind: 'transform', typeId: 'focus-stack', tools: ['align_image_stack', 'enfuse'], windows: 'when-found', fetchedBy: 'hugin' },
    { kind: 'transform', typeId: 'panorama', tools: ['pano_modify', 'pto_gen', 'cpfind', 'cpclean', 'autooptimiser', 'hugin_executor'], windows: 'when-found', fetchedBy: 'hugin' },
  ],
  exporter: [
    { kind: 'exporter', typeId: 'immich-cli', tools: ['immich'] },
    { kind: 'exporter', typeId: 'rclone', tools: ['rclone'] },
    { kind: 'exporter', typeId: 'restic', tools: ['restic'] },
    { kind: 'exporter', typeId: 'restic', tools: ['rclone'], when: usesRclone },
  ],
  source: [
    { kind: 'source', typeId: 'block', tools: ['lsblk', 'blkid', 'mount', 'umount', 'blockdev'], windows: false, serverOnly: true },
    { kind: 'source', typeId: 'ptp', tools: ['gphoto2'], windows: false },
    { kind: 'source', typeId: 'rclone', tools: ['rclone'] },
    // The card reader of a Linux desktop lists the volumes the desktop mounted with lsblk, and mounts a card nobody mounted (read-only) and ejects (an
    // unmount) with udisksctl. Without udisksctl only the cards the desktop mounted are read; a desktop shows no install text for it.
    { kind: 'source', typeId: 'volumes', tools: ['lsblk'], windows: false, desktopOnly: true },
    { kind: 'source', typeId: 'volumes', tools: ['udisksctl'], windows: false, desktopOnly: true },
    // The card reader's volume commands (and its eject) and the USB camera's portable-device commands are the helper's.
    { kind: 'source', typeId: 'volumes', tools: [HELPER_TOOL], windowsOnly: true },
    { kind: 'source', typeId: 'wpd', tools: [HELPER_TOOL], windowsOnly: true },
  ],
};

/**
 * Programs AIM starts only when the system has them, which no feature needs: never in the report, never warned about. `gio` is the desktop's own file manager
 * tool, which lets a Linux desktop go of a camera it mounted (`sources/camera/usb-access-linux.ts`): without it the camera works, the desktop just keeps its mount.
 * The scan test knows them, and wants each started by something; `scripts/tools-set-programs.mjs` keeps them out of every fetched set.
 */
export const OPTIONAL_PROGRAMS: ReadonlySet<string> = new Set(['gio']);

/** The table flat, in the order of its kinds. */
export const allNeeds = (): ToolNeed[] => Object.values(TOOL_NEEDS).flat();

/** Every tool name in the table, once, in the order it first appears. */
export const toolNames = (): string[] => [...new Set(allNeeds().flatMap((need) => need.tools))];

/** What every key of the manifest fetches that AIM starts. */
const FETCHED_ON_EVERY_KEY: readonly string[] = [
  'ffmpeg', 'ffprobe', 'rclone', 'restic', 'dnglab',
  'align_image_stack', 'enfuse', 'pto_gen', 'cpfind', 'cpclean', 'autooptimiser', 'pano_modify', 'hugin_executor',
];

/** The Linux keys also fetch gphoto2 and perl, which the Linux app ships (Windows has no build of either: its ExifTool is a program of its own). A set added later for Linux joins here. */
const FETCHED_ON_LINUX: readonly string[] = [...FETCHED_ON_EVERY_KEY, 'gphoto2', 'perl'];

const FETCHED_BY_KEY: Readonly<Record<string, readonly string[]>> = {
  'win32-x64': FETCHED_ON_EVERY_KEY,
  'linux-x64': FETCHED_ON_LINUX,
  'linux-arm64': FETCHED_ON_LINUX,
};

/**
 * The programs `corepack pnpm tools:fetch` fetches for `key` (the manifest's `platforms` key, `<platform>-<arch>`) that AIM starts: the manifest's `provides`, less ascmhl, which only the
 * tests use, and enblend, which no need lists. A key the manifest has not (macOS, another architecture) fetches nothing. `scripts/tools-manifest.test.mjs` pins the lists to the manifest.
 * Where the fetch has a key for the worker's system (`fetchKeyOn`), a missing one is offered with the command that gets it; no key (`undefined`) fetches nothing.
 */
export const fetchedToolsFor = (key: string | undefined): readonly string[] => (key !== undefined && Object.hasOwn(FETCHED_BY_KEY, key) ? (FETCHED_BY_KEY[key] ?? []) : []);

/**
 * What a person does to get a tool the worker cannot find, on Linux (the desktop app carries its tools and a person installs the rest). Each text
 * reads after "To install: " and is shown by the browser as it is: a command, or a noun phrase naming where the project's own release is, on one line with no
 * full stop. The Debian packages are those the Docker image's apt line installs (`Dockerfile`); the whole Hugin family shares ONE text, that line's three Hugin
 * packages, so a feature that needs several of its programs names one command. rclone, restic and dnglab are the projects' own releases, as the image and the
 * fetch use them (Debian's rclone is older than the pin, and the exit codes AIM reads are those of the pinned restic); the pages are those of
 * `scripts/tools-manifest.json` (`builtBy.url`) without the release tag. The Immich CLI ships with AIM and has none. ascmhl is no tool of the product (only
 * the tests start it), so it has none.
 */
const HUGIN_FAMILY = 'sudo apt install hugin-tools enblend enfuse';
const UTIL_LINUX = 'sudo apt install util-linux';
export const INSTALL_ON_LINUX: Readonly<Record<string, string>> = {
  ffmpeg: 'sudo apt install ffmpeg',
  ffprobe: 'sudo apt install ffmpeg',
  rclone: 'the release for Linux from https://github.com/rclone/rclone/releases',
  restic: 'the release for Linux from https://github.com/restic/restic/releases',
  dnglab: 'the release .deb from https://github.com/dnglab/dnglab/releases',
  align_image_stack: HUGIN_FAMILY,
  pto_gen: HUGIN_FAMILY,
  cpfind: HUGIN_FAMILY,
  cpclean: HUGIN_FAMILY,
  autooptimiser: HUGIN_FAMILY,
  pano_modify: HUGIN_FAMILY,
  hugin_executor: HUGIN_FAMILY,
  enfuse: HUGIN_FAMILY,
  gphoto2: 'sudo apt install gphoto2',
  lsblk: UTIL_LINUX,
  blkid: UTIL_LINUX,
  mount: UTIL_LINUX,
  umount: UTIL_LINUX,
  blockdev: UTIL_LINUX,
};

/** What to install to get the tool `name` on `platform`: only Linux has texts; undefined for any other system and for a tool with none. */
export const installText = (name: string, platform: Platform): string | undefined => (platform === 'linux' ? INSTALL_ON_LINUX[name] : undefined);

/**
 * What the worker knows, once, about the fetch command: its architecture, and whether it runs from a checkout that HAS the command (`checkoutHasFetch`: an installed
 * app and the Docker image have no `corepack pnpm tools:fetch`, so no row there says to run it, on any platform). Handed in; the report reads nothing itself.
 */
export interface ToolFetch {
  arch: string;
  checkout: boolean;
  /** Whether the worker has a bundled tools folder (`bundledDirOf`): an installed app that ships its tools does, and then a missing fetched tool is one that went missing from the install. Absent: no. */
  bundled?: boolean;
}

/**
 * The key of the manifest whose programs `corepack pnpm tools:fetch` fetches on `platform`, or undefined when a missing tool is offered no fetch: only where the command exists (a
 * checkout) and has programs for the system: Windows as it always was (win32-x64, whatever its architecture), else a platform and architecture the manifest has a key for (linux-x64,
 * linux-arm64); another architecture and macOS fetch nothing.
 */
function fetchKeyOn(platform: Platform, fetch: ToolFetch | undefined): string | undefined {
  if (fetch?.checkout !== true) return undefined;
  if (platform === 'win32') return 'win32-x64';
  const key = `${platform}-${fetch.arch}`;
  return BUNDLED_PLATFORM_KEYS.has(key) ? key : undefined;
}

/** The answer to "where is this tool": `resolveTool` in the worker. Only looks at the file system; nothing is started. */
export type ToolLookup = (name: string) => Promise<ResolvedTool | undefined>;

const LISTS = { transform: 'transforms', exporter: 'exporters', source: 'sources' } as const;

/**
 * Whether `need` is left out: its tools exist for Windows only and this is not Windows, they are a Linux desktop's and this is not one (`desktop`: `AIM_DESKTOP=1`),
 * or they are the server's and this is a Linux desktop.
 */
const absentOn = (need: ToolNeed, platform: Platform, desktop: boolean): boolean => {
  const linuxDesktop = platform === 'linux' && desktop;
  return (platform !== 'win32' && need.windowsOnly === true) || (need.desktopOnly === true && !linuxDesktop) || (need.serverOnly === true && linuxDesktop);
};

/**
 * Whether `need` does not apply on `platform`: it is a Windows-only need elsewhere, its tools have no build there, or (`'when-found'`) the fetch recorded that what stands for them did not unpack
 * (`notUnpacked` holds those tool names) and they are not all there to start. A tool that was simply never fetched is MISSING, not unavailable.
 * `usable` holds the names found and runnable.
 */
const notOn = (need: ToolNeed, platform: Platform, usable: ReadonlySet<string>, notUnpacked: ReadonlySet<string>, desktop: boolean): boolean =>
  absentOn(need, platform, desktop) ||
  (platform === 'win32' &&
    (need.windows === false || (need.windows === 'when-found' && need.fetchedBy !== undefined && notUnpacked.has(need.fetchedBy) && !need.tools.every((tool) => usable.has(tool)))));

/** Whether `instance` (of the type `need` names) needs the tools: it is on, and the need's `when` agrees with its config. */
const needsOf = (need: ToolNeed, instance: { enabled: boolean; config: Record<string, unknown> }): boolean =>
  instance.enabled && (need.when === undefined || need.when(instance.config));

/** Whether a feature is on: a `core` need always; else any instance of its type that needs the tools. */
function enabledIn(need: ToolNeed, doc: AppSettings): boolean {
  if (need.kind === 'core') return true;
  return doc[LISTS[need.kind]].some((instance) => instance.type === need.typeId && needsOf(need, instance));
}

/** An answer of the lookup as the report and the warnings read it: `runs` is set for a shim the exporter starts through its package. */
interface Settled {
  found: ResolvedTool | undefined;
  runs?: string;
}

/**
 * The Immich CLI's `.cmd` shim is not unusable when the package sits beside it: the exporter starts AIM's own Node on the package's
 * entry (`cliCommandFor`, the exporter's own decision, asked here too so the report can never disagree with it). Any other shim is unusable.
 */
function settle(found: ResolvedTool | undefined): Settled {
  if (found === undefined || found.runnable || found.name !== 'immich') return { found };
  const command = cliCommandFor(found);
  if ('problem' in command) return { found };
  return { found: { name: found.name, path: found.path, via: found.via, runnable: true }, runs: command.lead[0] };
}

/**
 * Every tool in the table with whether AIM can start it (a `.cmd` shim is found on disk but cannot be started: `problem`),
 * where it is, and the features that need it with whether one of their instances is on in `doc`.
 */
export async function toolsReport(doc: AppSettings, lookup: ToolLookup, platform: Platform = currentPlatform(), notUnpacked: ReadonlySet<string> = new Set(), fetch?: ToolFetch, leftOut: ReadonlySet<string> = new Set(), desktop = false): Promise<ToolView[]> {
  // A Windows-only need is not in the report off Windows, nor a Linux desktop's off a Linux desktop, and their tools are not looked up for them.
  const needs = allNeeds().filter((need) => !absentOn(need, platform, desktop));
  const names = [...new Set(needs.flatMap((need) => need.tools))];
  const answers = new Map(await Promise.all(names.map(async (name) => [name, settle(await lookup(name))] as const)));
  const usable = usableNames(answers);
  return names.map((name): ToolView => {
    const { found, runs } = answers.get(name) ?? {};
    const users = needs.filter((need) => need.tools.includes(name));
    // Unavailable when every feature that needs it has no build here. A tool something else also needs keeps counting for that one.
    const unavailable = users.every((need) => notOn(need, platform, usable, notUnpacked, desktop)) ? ({ unavailable: true } as const) : {};
    const neededBy = users.map((need) => ({ kind: need.kind, typeId: need.typeId, enabled: enabledIn(need, doc) && (unavailable.unavailable === true || !notOn(need, platform, usable, notUnpacked, desktop)) }));
    // Left out by the person at install (and no copy of their own anywhere): unavailable by choice, so neither missing, shipped nor fetchable.
    if (found === undefined && leftOut.has(name) && unavailable.unavailable !== true) {
      return { name, found: false, left_out: true, left_out_item: leftOutItem(name), neededBy: neededBy.map((need, i) => (users[i]!.when === undefined ? need : { ...need, conditional: true as const })) };
    }
    // Missing, and `corepack pnpm tools:fetch` gets it on this system: said so, so a user who never ran it is not told the program cannot exist here.
    const fetchable = fetchedToolsFor(fetchKeyOn(platform, fetch)).includes(name) && unavailable.unavailable !== true ? ({ fetchable: true } as const) : {};
    // Missing from an installed app that has a bundled folder: the tool came with AIM, so it was removed from the install (a scanner that quarantines `rclone.exe` is the real case); installing AIM again is the remedy, and nothing is fetched there.
    const shipped = found === undefined && fetch?.checkout === false && fetch.bundled === true && fetchedToolsFor(`${platform}-${fetch.arch}`).includes(name) && unavailable.unavailable !== true ? ({ shipped: true } as const) : {};
    // Missing, and a person can install it (Linux server): said how. A tool that is found, bundled or not, never carries it. On a Linux desktop none does: the
    // AppImage ships what AIM runs, and the rest (util-linux, the disk service) is the system's.
    const installable = desktop ? undefined : installText(name, platform);
    const install = installable === undefined ? {} : ({ install: installable } as const);
    if (found === undefined) return { name, found: false, ...unavailable, ...fetchable, ...shipped, ...install, neededBy };
    if (!found.runnable) return { name, found: false, path: found.path, problem: found.reason, ...unavailable, ...fetchable, neededBy };
    // Shipped with AIM (the Immich CLI, a fetched program).
    const bundled = found.via === 'bundled' ? ({ bundled: true } as const) : {};
    return { name, found: true, path: found.path, ...(runs === undefined ? {} : { runs }), ...bundled, ...unavailable, neededBy };
  });
}

/** The names the lookup found and AIM can start. */
const usableNames = (answers: ReadonlyMap<string, Settled>): Set<string> => new Set([...answers].filter(([, answer]) => answer.found?.runnable === true).map(([name]) => name));

/** `a`, `a and b`, `a, b and c`. */
function listed(names: readonly string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** The warnings for one enabled instance named `name` that needs `tools`: those nowhere, then each that is a `.cmd` shim. */
function warningsOf(name: string, tools: readonly string[], answers: ReadonlyMap<string, Settled>, leftOut: ReadonlySet<string>): string[] {
  const lines: string[] = [];
  const absent = tools.filter((tool) => answers.get(tool)?.found === undefined);
  // The helper is built with AIM, not installed: its absence is worded apart (the Tools section words it the same way).
  const withoutHelper = absent.filter((tool) => tool !== HELPER_TOOL);
  // A tool the person left out at install is not "not installed": a deliberate choice, said as one.
  // The person ticked an item of the installer, not a program: ffmpeg and ffprobe are one item, Hugin's programs another.
  const left = [...new Set(withoutHelper.filter((tool) => leftOut.has(tool)).map((tool) => leftOutItem(tool)))];
  const missing = withoutHelper.filter((tool) => !leftOut.has(tool));
  if (absent.includes(HELPER_TOOL)) lines.push(`${name} is on but needs ${HELPER_TOOL}, which is missing from this AIM build.`);
  if (missing.length > 0) lines.push(`${name} is on but needs ${listed(missing)}, which ${missing.length === 1 ? 'is' : 'are'} not installed.`);
  if (left.length > 0) lines.push(`${name} is on but needs ${listed(left)}, which ${left.length === 1 ? 'was' : 'were'} left out when AIM was installed.`);
  for (const tool of tools) {
    if (answers.get(tool)?.found?.runnable === false) lines.push(`${name} is on but ${tool} is a .cmd shim AIM cannot run.`);
  }
  return lines;
}

/**
 * What saving `doc` should warn about: each enabled transform, exporter and source instance (in list order) whose type needs a tool
 * that is not installed, or is a `.cmd` shim. A warning, not an error: the instance is saved and fails alone when it runs.
 */
export async function missingToolWarnings(doc: AppSettings, lookup: ToolLookup, platform: Platform = currentPlatform(), notUnpacked: ReadonlySet<string> = new Set(), leftOut: ReadonlySet<string> = new Set(), desktop = false): Promise<string[]> {
  // A Windows-only need is not looked up off Windows, nor a Linux desktop's off a Linux desktop.
  const names = [...new Set(allNeeds().filter((need) => !absentOn(need, platform, desktop)).flatMap((need) => need.tools))];
  const answers = new Map(await Promise.all(names.map(async (name) => [name, settle(await lookup(name))] as const)));
  const usable = usableNames(answers);
  const warnings: string[] = [];
  for (const kind of ['transform', 'exporter', 'source'] as const) {
    for (const instance of doc[LISTS[kind]]) {
      if (!instance.enabled) continue;
      // Every need of the type this instance has (restic: restic, and rclone for an rclone: repository), each tool once.
      const needs = (TOOL_NEEDS[kind] ?? []).filter((n) => n.typeId === instance.type && !notOn(n, platform, usable, notUnpacked, desktop) && needsOf(n, instance));
      warnings.push(...warningsOf(instance.name, [...new Set(needs.flatMap((n) => n.tools))], answers, leftOut));
    }
  }
  return warnings;
}

/** Files of the worker source that start programs: not tests, and not the runner and resolver that pass any name on. */
const NOT_PRODUCT = new Set(['sys.ts', 'tools.ts', 'tool-needs.ts']);

/** Whether `file` (relative to `apps/worker/src`, either separator) is product source the tool scan reads. */
export function isProductSource(file: string): boolean {
  const posix = file.replaceAll('\\', '/');
  return posix.endsWith('.ts') && !posix.endsWith('.test.ts') && !posix.endsWith('.d.ts') && !NOT_PRODUCT.has(posix);
}

// A runner or resolver called with a literal or a constant: by name, `tool(chain, …)`, or through a parenthesised expression
// (`(lookup ?? commandExists)(RCLONE)`). A call shape not listed here is invisible to the scan: add it with a case in the test.
// Read in two steps so each pattern stays simple: the callee and its `(`, then (sticky, from there) the first argument.
const CALLEE = /(?:\b(?:run|stream|runTool|commandExists|resolveTool|resolveFn|capture|linesOf|tool|spawnFn)|\))\(/g;
const ARGUMENT = /\s*(?:chain,\s*)?(?:'([^'\n]+)'|"([^"\n]+)"|([A-Z][A-Z0-9_]*)\b)/y;
const CONSTANT = /\bconst ([A-Z][A-Z0-9_]*) = '([^'\n]+)'/g;

/** The bare tool names a file's source hands to the runners: a string literal first argument, or a constant of the file set to one. */
export function bareToolNames(source: string): string[] {
  const code = source
    .split('\n')
    .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
    .join('\n');
  const constants = new Map([...code.matchAll(CONSTANT)].map((m) => [m[1], m[2]] as const));
  const names = new Set<string>();
  let readUntil = 0;
  for (const callee of code.matchAll(CALLEE)) {
    // A callee inside an argument already read is part of that argument, as one pattern over the whole call used to treat it.
    if (callee.index < readUntil) continue;
    ARGUMENT.lastIndex = callee.index + callee[0].length;
    const call = ARGUMENT.exec(code);
    if (call === null) continue;
    readUntil = ARGUMENT.lastIndex;
    const name = call[1] ?? call[2] ?? constants.get(call[3] ?? '');
    if (name !== undefined) names.add(name);
  }
  return [...names];
}
