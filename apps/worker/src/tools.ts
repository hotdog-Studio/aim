// One resolver for every external tool name: the tools folder first, then what ships with AIM (the Immich CLI
// package, and the programs `corepack pnpm tools:fetch` put in the checkout's `vendor` folder or a build copied into the app folder's
// `tools` folder), then PATH, always to an absolute path.
// `sys.ts` runs everything through it, so a bare name is never handed to `execFile` or `spawn` (Sonar S4036), and a `.cmd` or `.bat`
// shim, which Node cannot start without a shell, is reported instead of run.
import { constants, readFileSync, statSync } from 'node:fs';
import { access, lstat, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { configDirOf, currentPlatform } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';

/** Where a tool was found: the tools folder, what ships with AIM, or PATH. */
export type ToolSource = 'tools' | 'bundled' | 'path';

/** A tool that was found and can be started. */
export interface RunnableTool {
  name: string;
  /** Absolute. With `entry` the JavaScript entry of a package (AIM's own Node starts it), not a program. */
  path: string;
  /** Where it was found: the tools folder (itself, a subfolder or a subfolder's `bin`), what ships with AIM (the bundled place), or PATH. */
  via: ToolSource;
  runnable: true;
  /** Set for the Immich CLI that ships as a package: `path` is its JavaScript entry, never a command. A bundled program has no `entry`. */
  entry?: true;
  /** What a fetched program of a set (Hugin on Linux) needs to start, from its tool's marker: only that program's spawn gets it (`withRunSettings`). */
  run?: RunSettings;
}

/** The marker the fetch writes last in a tool's folder (`MARKER` in `scripts/tools-manifest.mjs`; a script test pins the two names together). */
export const TOOL_MARKER = '.aim-tool.json';

/**
 * The marker's `run` made absolute: library folders for `LD_LIBRARY_PATH`, program folders for `PATH`, both inside the tool's own folder, and `env`,
 * other variables the program needs (gphoto2's `CAMLIBS` and `IOLIBS`), with `${dir}` in a value already replaced by the tool's folder.
 */
export interface RunSettings {
  libraryPath?: string[];
  path?: string[];
  env?: Record<string, string>;
}

/** A tool that was found but is a `.cmd` or `.bat` shim, which AIM never runs. */
export interface ShimTool {
  name: string;
  path: string;
  via: ToolSource;
  runnable: false;
  reason: 'cmd-shim';
}

export type ResolvedTool = RunnableTool | ShimTool;

/** How long a lookup (found or missing) is remembered unless `forgetTools()` drops it first. */
export const TOOL_CACHE_MS = 30_000;

/** The tools folder: `AIM_TOOLS_DIR` when set, else `tools` in the config folder. */
export function toolsDir(configDir: string, env: NodeJS.ProcessEnv): string {
  const set = env.AIM_TOOLS_DIR;
  return set !== undefined && set !== '' ? set : path.join(configDir, 'tools');
}

/** What is said when something tries to start a bundled tool as a command: it is a Node program, started through its entry file. */
export function bundledRefusal(name: string, entry: string): string {
  return `${name} ships with AIM as a Node program (${entry}): AIM starts it with its own Node on that file, never as a command.`;
}

/** What a shim is reported as when something tries to run it. */
export function shimRefusal(tool: Pick<ResolvedTool, 'name' | 'path'>): string {
  return `${tool.name} was found at ${tool.path}, but it is a .cmd shim AIM cannot run. Install the program itself or put its .exe in the tools folder.`;
}

/** `.cmd` or `.bat`, then any trailing dots and spaces: Windows strips those when it opens a file, so `x.cmd.` is `x.cmd`. */
const SHIM = /\.(?:cmd|bat)[. ]*$/i;
const PROGRAM_EXTENSIONS = new Set(['.exe', '.com', '.cmd', '.bat']);
const DEFAULT_PATHEXT = '.EXE;.CMD;.BAT;.COM';

/** Whether `file` names a `.cmd` or `.bat` shim (a trailing dot or space does not hide it). */
export const isShimName = (file: string): boolean => SHIM.test(file);

/** The value of the variable `name`; on Windows the name matches in any case, as the system reads it. */
function envValue(env: NodeJS.ProcessEnv, name: string, platform: Platform): string | undefined {
  if (platform !== 'win32') return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/** PATHEXT reduced to what AIM can tell: the extensions of programs and shims, in the system's order. */
function programExtensions(env: NodeJS.ProcessEnv, platform: Platform): string[] {
  const listed = (envValue(env, 'PATHEXT', platform) || DEFAULT_PATHEXT)
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => PROGRAM_EXTENSIONS.has(ext));
  return listed.length > 0 ? listed : DEFAULT_PATHEXT.toLowerCase().split(';');
}

/** The extensions tried after `name`: none off Windows; there each PATHEXT one, and the name as written first when it already ends in one. */
function extensionsFor(name: string, env: NodeJS.ProcessEnv, platform: Platform): string[] {
  if (platform !== 'win32') return [''];
  const exts = programExtensions(env, platform);
  const lower = name.toLowerCase();
  return exts.some((ext) => lower.endsWith(ext)) ? ['', ...exts] : exts;
}

/** A regular file; off Windows (where PATHEXT decides) one the process may also execute, as `commandExists` has always required. */
async function runnableFile(file: string, platform: Platform): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false;
    if (platform !== 'win32') await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const byName = (a: string, b: string): number => a.localeCompare(b, 'en');

/** The folders directly inside the tools folder, by name; a link to a folder counts. */
async function subfolders(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => path.join(dir, entry.name))
      .toSorted(byName);
  } catch {
    return [];
  }
}

interface Place {
  dir: string;
  via: ToolSource;
  /** The run settings of the fetched tool whose folder this place is in (a bundled tool of a set only). */
  run?: RunSettings;
}

/** The most entries a marker's two `run` lists hold together (Hugin's has four), and the longest one: a marker beyond them is refused whole. */
const MAX_RUN_ENTRIES = 32;
const MAX_ENTRY_LENGTH = 512;
/** A backslash, either list delimiter, and any control character (NUL, a newline, a tab, DEL): none belongs in a folder entry, and a newline would split the variable's text. */
const REFUSED_IN_ENTRY = /[\\:;\p{Cc}]/u;

/** Whether `inside` (a `path.relative` result) stays in the folder it is relative to. */
const staysInside = (inside: string): boolean => inside !== '..' && !inside.startsWith(`..${path.sep}`) && !path.isAbsolute(inside);

/** A relative entry of a marker's `run` lists made absolute under `dir`, judged as text; undefined when it is not text, is empty or over-long, has a refused character, is absolute, or leaves `dir`. */
function insideTool(dir: string, entry: unknown): string | undefined {
  if (typeof entry !== 'string' || entry === '' || entry.length > MAX_ENTRY_LENGTH || REFUSED_IN_ENTRY.test(entry)) return undefined;
  if (path.posix.isAbsolute(entry) || path.win32.isAbsolute(entry)) return undefined;
  const absolute = path.resolve(dir, entry);
  return staysInside(path.relative(dir, absolute)) ? absolute : undefined;
}

/** How many links one entry may lead through before it is refused (a loop of links, or a chain no real set has). */
const MAX_LINK_DEPTH = 40;

/**
 * Whether `absolute` (a place under `realDir`, the tool folder's REAL path) really stays inside it: what exists is judged by its real path (a link that leads out is
 * refused, one that leads to another place inside is kept); what does not exist is kept as text (the merged set may not have a library folder the manifest names; nothing can
 * be loaded from a folder that is not there), but only after the part that is there has been walked name by name (`walkMissing`), so a link whose target is not there yet is judged by
 * where it points.
 */
async function reallyInside(realDir: string, absolute: string, depth = 0): Promise<boolean> {
  try {
    return staysInside(path.relative(realDir, await realpath(absolute)));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if ((code !== 'ENOENT' && code !== 'ENOTDIR') || depth > MAX_LINK_DEPTH) return false;
    try {
      const inside = path.relative(realDir, await canonicalised(absolute));
      return staysInside(inside) && (await walkMissing(realDir, realDir, inside.split(path.sep).filter((part) => part !== ''), depth));
    } catch {
      return false;
    }
  }
}

/** `absolute` with the part that exists in its real spelling (a link target may be written another way: a short Windows name, a link in the middle), and the part that does not as it is. */
async function canonicalised(absolute: string): Promise<string> {
  try {
    return await realpath(absolute);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    const parent = path.dirname(absolute);
    if ((code !== 'ENOENT' && code !== 'ENOTDIR') || parent === absolute) throw e;
    return path.join(await canonicalised(parent), path.basename(absolute));
  }
}

/**
 * Walks `rest` from `current` (a real folder inside `realDir`) one name at a time with `lstat`. A name that is not there ends the walk: what is below it does not exist either. A name that is a link is read, and
 * its target, resolved from the folder the link is in, with the rest of the names after it, is judged again (`reallyInside`): an absolute target or one that leaves is refused; a relative one that
 * stays inside and is merely missing is fine.
 */
async function walkMissing(realDir: string, current: string, rest: string[], depth: number): Promise<boolean> {
  const [part, ...after] = rest;
  if (part === undefined) return true;
  const next = path.join(current, part);
  let isLink: boolean;
  try {
    isLink = (await lstat(next)).isSymbolicLink();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
  if (!isLink) return walkMissing(realDir, next, after, depth);
  try {
    return await reallyInside(realDir, path.join(path.resolve(current, await readlink(next)), ...after), depth + 1);
  } catch {
    return false;
  }
}

/** A variable name a marker may set: capitals, digits and `_`, starting with a letter. */
const ENV_NAME = /^[A-Z][A-Z\d_]*$/;
/** The one placeholder a value may hold: the tool's own folder. */
const DIR_PLACEHOLDER = '${dir}';

/** Whether a marker may set the variable `name`: not `PATH` and `LD_LIBRARY_PATH` (the two lists own them) nor any other `LD_` name (the loader's own switches). */
const settable = (name: string): boolean => ENV_NAME.test(name) && name !== 'PATH' && !name.startsWith('LD_');

/** The value of an `env` entry with `${dir}` replaced by `dir`, judged as text; undefined when it is not text, is over-long, has a control character, or holds another `${`. */
function markerEnvValue(dir: string, value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_ENTRY_LENGTH || /\p{Cc}/u.test(value)) return undefined;
  const parts = value.split(DIR_PLACEHOLDER);
  return parts.some((part) => part.includes('${')) ? undefined : parts.join(dir);
}

/** The `env` of a marker's `run` (names to text), `{}` when it has none; undefined when it is not an object of the shape above, holds more than `MAX_RUN_ENTRIES`, or one entry is refused. */
function envEntries(dir: string, env: unknown): Record<string, string> | undefined {
  if (env === undefined) return {};
  if (typeof env !== 'object' || env === null || Array.isArray(env)) return undefined;
  const entries = Object.entries(env);
  if (entries.length > MAX_RUN_ENTRIES) return undefined;
  const values = entries.map(([name, value]) => (settable(name) ? markerEnvValue(dir, value) : undefined));
  return values.includes(undefined) ? undefined : Object.fromEntries(entries.map(([name], i) => [name, values[i] as string]));
}

/** The entries of the two lists made absolute (judged as text) and the `env` with its `${dir}`s replaced, or undefined when a list is not a list, they hold too many together, or one is refused. */
function runEntries(dir: string, run: { libraryPath?: unknown; path?: unknown; env?: unknown }): RunSettings | undefined {
  // Only a list that is missing is absent: `null` is a garbled marker, refused by the array check below.
  const lists = [run.libraryPath === undefined ? [] : run.libraryPath, run.path === undefined ? [] : run.path];
  const env = envEntries(dir, run.env);
  if (env === undefined || !lists.every((list) => Array.isArray(list))) return undefined;
  if (lists.reduce((sum, list) => sum + (list as unknown[]).length, Object.keys(env).length) > MAX_RUN_ENTRIES) return undefined;
  const [libraryPath, programs] = lists.map((list) => (list as unknown[]).map((entry) => insideTool(dir, entry)));
  if (libraryPath === undefined || programs === undefined || libraryPath.includes(undefined) || programs.includes(undefined)) return undefined;
  return { libraryPath: libraryPath as string[], path: programs as string[], ...(Object.keys(env).length === 0 ? {} : { env }) };
}

/**
 * The run settings of the fetched tool in `dir`, from its marker (`.aim-tool.json`: `run: { libraryPath, path, env }`, the lists relative to the tool's folder,
 * `env` names to values with `${dir}` as the one placeholder). Undefined, never a guess, when the tool has none (a single archive), the marker cannot be read or is
 * not the schema 1 this reads, `run` is not those, the lists and `env` hold more than `MAX_RUN_ENTRIES` together, an `env` name or value is refused
 * (`envEntries`), an entry is refused (`insideTool`: as text; `reallyInside`: a link out), or the tool folder's
 * absolute path holds the list delimiter (it would split the variable: the set then reads as missing, which is the safe side).
 */
async function readRunSettings(dir: string): Promise<RunSettings | undefined> {
  if (dir.includes(path.delimiter)) return undefined;
  let marker: unknown;
  try {
    marker = JSON.parse(await readFile(path.join(dir, TOOL_MARKER), 'utf8'));
  } catch {
    return undefined;
  }
  if (typeof marker !== 'object' || marker === null || (marker as { schema?: unknown }).schema !== 1) return undefined;
  const run: unknown = (marker as { run?: unknown }).run;
  if (typeof run !== 'object' || run === null || Array.isArray(run)) return undefined;
  const settings = runEntries(dir, run);
  if (settings === undefined || (settings.libraryPath?.length === 0 && settings.path?.length === 0 && settings.env === undefined)) return undefined;
  let realDir: string;
  try {
    realDir = await realpath(dir);
  } catch {
    return undefined;
  }
  const inside = await Promise.all([...(settings.libraryPath ?? []), ...(settings.path ?? [])].map((entry) => reallyInside(realDir, path.join(realDir, path.relative(dir, entry)))));
  return inside.every(Boolean) ? settings : undefined;
}

/** `front` and then `rest` (when there is any) as one list of the machine's delimiter. */
const listWith = (front: readonly string[], rest: string | undefined): string => [...front, ...(rest === undefined || rest === '' ? [] : [rest])].join(path.delimiter);

/**
 * `env` for ONE tool's spawn: the tool's library folders in front of `LD_LIBRARY_PATH` and its program folders in front of `PATH` (Hugin's
 * `hugin_executor` starts `nona` and `enblend` by name). A new object; `env` and the worker's own environment are never changed.
 */
export function withRunSettings<E extends Record<string, string | undefined>>(env: E, run: RunSettings | undefined): E {
  const next: Record<string, string | undefined> = { ...env };
  if (run?.libraryPath !== undefined && run.libraryPath.length > 0) next.LD_LIBRARY_PATH = listWith(run.libraryPath, env.LD_LIBRARY_PATH);
  if (run?.path !== undefined && run.path.length > 0) next.PATH = listWith(run.path, env.PATH);
  Object.assign(next, run?.env);
  return next as E;
}

/**
 * PATH split by the machine's delimiter (the variable is the host's own, whatever platform a resolver is built for: the entries are read
 * from this machine's disk); Windows lets an entry be quoted. An entry that is not an absolute path (`.`, `bin`, a variable left
 * unexpanded) is left out: it would be read against the working folder, and a name never reaches a search there (`sys.ts`).
 */
export function pathEntries(env: NodeJS.ProcessEnv, platform: Platform): string[] {
  return (envValue(env, 'PATH', platform) ?? '')
    .split(path.delimiter)
    .map((entry) => (platform === 'win32' ? entry.trim().replaceAll('"', '') : entry))
    .filter((entry) => entry !== '' && path.isAbsolute(entry));
}

/** What `createToolResolver` needs. */
export interface ToolResolverOptions {
  platform: Platform;
  /** Read at each lookup, so a change to PATH is seen (and part of what a cached answer is remembered for). */
  env: NodeJS.ProcessEnv;
  /** The tools folder, or undefined for none; a function is asked at each lookup. */
  toolsDir: string | undefined | (() => string | undefined);
  /**
   * The copy of a tool that ships with AIM: its absolute JavaScript entry, or undefined when there is none (or the tool is not one AIM
   * ships). Asked after the tools folder and before PATH. Default: none.
   */
  bundled?: (name: string) => string | undefined;
  /**
   * The folder of the programs that ship with AIM (`bundledToolsDir`), or undefined when there is none; asked at each lookup. Searched like the
   * tools folder (itself, each subfolder, each subfolder's `bin`), after `bundled` and before PATH. Default: none.
   */
  bundledDir?: () => string | undefined;
  /** Test seam: the clock the cache ages by (default `Date.now`). */
  now?: () => number;
  /** Where an unknown word of the left-out record is said (once per word per process). Default `console.warn`. */
  log?: (line: string) => void;
}

export interface ToolResolver {
  readonly platform: Platform;
  resolve(name: string): Promise<ResolvedTool | undefined>;
  /** Drops every remembered answer (the record of the tools left out at install too). */
  forget(): void;
  /**
   * The programs the installer left out (`left-out-at-install.txt` in the bundled folder, `readLeftOut`): never looked up in the bundled folder.
   * Read with the lookup, kept as long as an answer is, dropped by `forget()`. Absent on a stand-in that has no such record.
   */
  leftOut?(): ReadonlySet<string>;
  /**
   * The programs the build ships (`shipped-programs.txt` in the bundled folder, `shippedPrograms`): never looked up on PATH, unless the installer left them out. Read with the
   * lookup, kept as long as an answer is, dropped by `forget()`. Absent on a stand-in that has no such list.
   */
  shipped?(): ReadonlySet<string>;
}

/**
 * A resolver for `platform`. A name is looked up in the tools folder, then in each direct subfolder of it, then in each subfolder's
 * `bin`, then in the copy that ships with AIM (`bundled`), then on PATH (never for a program the build lists as shipped, unless the installer left it out); the first file found wins. On Windows each folder is tried with
 * the extensions of PATHEXT (`.exe`, `.com`, `.cmd`, `.bat`) in the system's order, and a `.cmd` or `.bat` that is what the name resolves to comes back as not runnable. Off
 * Windows the name is tried as written and must be executable. Answers, missing ones too, are kept for 30 s.
 */
export function createToolResolver(opts: ToolResolverOptions): ToolResolver {
  const { platform, env } = opts;
  const now = opts.now ?? Date.now;
  const cache = new Map<string, { at: number; answer: Promise<ResolvedTool | undefined> }>();
  let record: { at: number; folder: string | undefined; programs: ReadonlySet<string>; shipped: ReadonlySet<string> } | undefined;

  /** What the bundled folder records about itself: the programs the installer left out and the programs the build ships. Read together, kept for the cache time. */
  const recorded = (): NonNullable<typeof record> => {
    const at = now();
    const folder = opts.bundledDir?.();
    if (record === undefined || record.folder !== folder || at - record.at >= TOOL_CACHE_MS) record = { at, folder, programs: leftOutPrograms(folder, opts.log), shipped: shippedPrograms(folder, opts.log) };
    return record;
  };
  const leftOut = (): ReadonlySet<string> => recorded().programs;
  const shipped = (): ReadonlySet<string> => recorded().shipped;

  const toolsPlaces = async (folder: string | undefined, via: ToolSource = 'tools'): Promise<Place[]> => {
    if (folder === undefined || folder === '') return [];
    const subs = await subfolders(folder);
    return [folder, ...subs, ...subs.map((sub) => path.join(sub, 'bin'))].map((dir): Place => ({ dir, via }));
  };

  /**
   * The places of the folder of the programs that ship with AIM. Off Windows each tool's marker is read: a set adds the folders its
   * `run.path` names (Debian's `usr/bin`), and every place of a tool whose marker has run settings carries them. A tool whose marker says
   * nothing usable has the folder and its `bin` only, as a single archive does: a single archive's marker carries nothing the worker needs, so a garbled
   * one costs that tool nothing and it still resolves (Windows reads no marker at all); only a set, whose programs are in `run.path`, is lost with its marker.
   */
  const bundledPlaces = async (folder: string | undefined): Promise<Place[]> => {
    if (platform === 'win32' || folder === undefined || folder === '') return toolsPlaces(folder, 'bundled');
    const subs = await subfolders(folder);
    const runs = await Promise.all(subs.map((sub) => readRunSettings(sub)));
    const tools = subs.map((sub, i) => ({ sub, run: runs[i] }));
    const placeOf = (dir: string, run: RunSettings | undefined): Place => ({ dir, via: 'bundled', ...(run === undefined ? {} : { run }) });
    return [
      { dir: folder, via: 'bundled' },
      ...tools.map(({ sub, run }) => placeOf(sub, run)),
      ...tools.map(({ sub, run }) => placeOf(path.join(sub, 'bin'), run)),
      ...tools.flatMap(({ run }) => (run?.path === undefined ? [] : run.path.map((dir) => placeOf(dir, run)))),
    ];
  };

  /** The first file of `name` in `places`, in order. */
  const searchPlaces = async (name: string, places: Place[]): Promise<ResolvedTool | undefined> => {
    for (const place of places) {
      for (const ext of extensionsFor(name, env, platform)) {
        const file = path.resolve(place.dir, name + ext);
        if (!(await runnableFile(file, platform))) continue; // NOSONAR S9382: the first hit in the lookup order wins, so the probes are one after the other
        if (platform === 'win32' && isShimName(file)) return { name, path: file, via: place.via, runnable: false, reason: 'cmd-shim' };
        return { name, path: file, via: place.via, runnable: true, ...(place.run === undefined ? {} : { run: place.run }) };
      }
    }
    return undefined;
  };

  const search = async (name: string, folder: string | undefined): Promise<ResolvedTool | undefined> => {
    const own = await searchPlaces(name, await toolsPlaces(folder));
    if (own !== undefined) return own;
    const entry = opts.bundled?.(name);
    if (entry !== undefined) return { name, path: entry, via: 'bundled', runnable: true, entry: true };
    // A program the installer left out is never looked up in the bundled folder; the person's own copy (the tools folder above, PATH below) still counts.
    const left = leftOut().has(name);
    const found = left ? undefined : await searchPlaces(name, await bundledPlaces(opts.bundledDir?.()));
    if (found !== undefined) return found;
    // A program the build ships is the bundled one or none: a copy of the same name on PATH is the system's, built for something else. The installer's own record says otherwise
    // (the person installed it themselves).
    if (!left && shipped().has(name)) return undefined;
    return searchPlaces(name, pathEntries(env, platform).map((dir): Place => ({ dir, via: 'path' })));
  };

  return {
    platform,
    resolve: (name) => {
      // A path is no tool name: the callers that have one skip the resolver.
      if (/[\\/]/.test(name) || name === '') return Promise.resolve(undefined);
      const folder = typeof opts.toolsDir === 'function' ? opts.toolsDir() : opts.toolsDir;
      const key = [name, folder ?? '', envValue(env, 'PATH', platform) ?? '', envValue(env, 'PATHEXT', platform) ?? ''].join('\0');
      const at = now();
      const kept = cache.get(key);
      if (kept !== undefined && at - kept.at < TOOL_CACHE_MS) return kept.answer;
      const answer = search(name, folder);
      cache.set(key, { at, answer });
      return answer;
    },
    forget: () => {
      cache.clear();
      record = undefined;
    },
    leftOut,
    shipped,
  };
}

let configured: ToolResolver | undefined;
let override: ToolResolver | null = null;

/** The resolver for this machine's platform, process environment and `AIM_TOOLS_DIR`, until `configureTools` says where the config folder is. */
function defaultResolver(): ToolResolver {
  const platform = currentPlatform();
  return createToolResolver({
    platform,
    env: process.env,
    bundled: bundledEntry,
    bundledDir: () => bundledDirOf(process.env, platform),
    toolsDir: () => {
      try {
        return toolsDir(configDirOf(process.env, platform), process.env);
      } catch {
        // A system with no default config folder (macOS) and none set has no tools folder yet.
        return process.env.AIM_TOOLS_DIR || undefined;
      }
    },
  });
}

const current = (): ToolResolver => override ?? (configured ??= defaultResolver());

/** Points the module-level resolver at the worker's config folder and platform (called once from `main.ts`). */
export function configureTools(opts: { configDir: string; env: NodeJS.ProcessEnv; platform: Platform }): void {
  configured = createToolResolver({ platform: opts.platform, env: opts.env, toolsDir: toolsDir(opts.configDir, opts.env), bundled: bundledEntry, bundledDir: () => bundledDirOf(opts.env, opts.platform) });
}

/** Test seam: replace the module-level resolver; null restores the configured one. */
export function setToolResolver(resolver: ToolResolver | null): void {
  override = resolver;
}

/** The absolute path of the tool `name` (tools folder, then the copy that ships with AIM, then PATH), whether AIM can run it, or undefined when it is nowhere. */
export function resolveTool(name: string): Promise<ResolvedTool | undefined> {
  return current().resolve(name);
}

/** Drops the remembered answers (the settings reloaded, or a tool was just installed). */
export function forgetTools(): void {
  current().forget();
}

/** The programs the installer left out, by the module-level resolver's record: empty with none (a checkout, Docker, the portable zip, an older install). */
export const leftOutNow = (): ReadonlySet<string> => current().leftOut?.() ?? new Set();

/**
 * What the installer's components page calls each key (the word the person ticked or unticked): `ffmpeg` also stands for ffprobe and `Hugin` for its
 * programs. The installer exports the same values as `OPTIONAL_NAMES` (`scripts/installer-components.mjs`); a script test pins the two.
 */
export const LEFT_OUT_ITEMS: Readonly<Record<string, string>> = { ffmpeg: 'ffmpeg', rclone: 'rclone', restic: 'restic', dnglab: 'dnglab', hugin: 'Hugin' };

/** The installer's item a program belongs to (`ffprobe`: ffmpeg, `pano_modify`: Hugin); a program no key lists is its own item. */
export const leftOutItem = (program: string): string => {
  const key = Object.keys(LEFT_OUT_PROGRAMS).find((k) => LEFT_OUT_PROGRAMS[k]!.includes(program));
  return key === undefined ? program : (LEFT_OUT_ITEMS[key] ?? program);
};

/**
 * What is said at run time of a program left out at install: used where a tool that is nowhere used to be called "not found" or "not installed". The
 * installer's item follows when the program's name is not its own: "ffprobe was left out when AIM was installed (part of ffmpeg)".
 */
export function leftOutMessage(name: string): string {
  const item = leftOutItem(name);
  const part = item === name ? '' : ' (part of ' + item + ')';
  return `${name} was left out when AIM was installed${part}`;
}

/** That sentence when `name` is a tool the installer left out (and so nowhere), else undefined: the caller says what it always said. */
export const leftOutWords = (name: string): string | undefined => (leftOutNow().has(name) ? leftOutMessage(name) : undefined);

let saidKeys = new Set<string>();

/** `say(line)` the first time `key` is seen in this process; later calls say nothing. Default `console.warn`. */
export function sayOnce(key: string, line: string, say: (line: string) => void = console.warn): void {
  if (saidKeys.has(key)) return;
  saidKeys.add(key);
  say(line);
}

/** Test seam: replace the set of keys `sayOnce` has said; null restores a fresh one. */
export function setSaidLines(said: Set<string> | null): void {
  saidKeys = said ?? new Set<string>();
}

/** Why a tool cannot be used when it is nowhere: the left-out words when the installer's record names it, else "<tool> is not installed". */
export const notInstalledWords = (name: string): string => leftOutWords(name) ?? `${name} is not installed`;

/** The platform the module-level resolver resolves for. */
export const toolsPlatform = (): Platform => current().platform;

/**
 * Where the command `cmd` runs from: a name is resolved; a path is taken as written, except a `.cmd` or `.bat` on Windows, which is
 * refused. `missing` when a name is nowhere (the caller then reports what the system says, as it always has).
 */
export type Located = { file: string; run?: RunSettings } | { refused: string } | { missing: true };

export async function locateCommand(cmd: string): Promise<Located> {
  if (/[\\/]/.test(cmd)) {
    return toolsPlatform() === 'win32' && isShimName(cmd) ? { refused: shimRefusal({ name: path.basename(cmd), path: cmd }) } : { file: cmd };
  }
  const found = await resolveTool(cmd);
  if (found === undefined) return { missing: true };
  if (!found.runnable) return { refused: shimRefusal(found) };
  return found.runnable && found.entry === true ? { refused: bundledRefusal(found.name, found.path) } : { file: found.path, ...(found.run === undefined ? {} : { run: found.run }) };
}

/**
 * The JavaScript entry of the Immich CLI that npm installed beside its shim (`<npm prefix>\immich.cmd` and
 * `<npm prefix>\node_modules\@immich\cli`), from the package's own `bin` field, never from the shim's text. Undefined when the
 * package is not there, names no entry, or the entry is outside the package or missing.
 */
export function nodeEntryOf(shimPath: string): string | undefined {
  return packageEntryOf(path.join(path.dirname(shimPath), 'node_modules', '@immich', 'cli'));
}

/** The JavaScript entry the package in `packageDir` names in its own `bin` field (its `immich` entry, else its first); undefined when there is none, it is outside the package, or it is not a file. */
function packageEntryOf(packageDir: string): string | undefined {
  let bin: unknown;
  try {
    bin = (JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as { bin?: unknown }).bin;
  } catch {
    return undefined;
  }
  const entries = typeof bin === 'object' && bin !== null ? (bin as Record<string, unknown>) : {};
  const named = typeof bin === 'string' ? bin : (entries.immich ?? Object.values(entries)[0]);
  if (typeof named !== 'string' || named === '') return undefined;
  const entry = path.resolve(packageDir, named);
  const inside = path.relative(packageDir, entry);
  if (inside === '' || inside.startsWith('..') || path.isAbsolute(inside)) return undefined;
  try {
    return statSync(entry).isFile() ? entry : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Immich CLI that ships with AIM (a dependency of the worker, pinned to one release): the entry file of `node_modules/@immich/cli`,
 * found from `fromDir` (the worker's own module folder, never the working folder) upwards, the nearest package first. In the dev tree that
 * is `apps/worker/node_modules` (from `src`); in the Docker image `/app/worker/node_modules` and in the native app folder
 * `worker/node_modules` (both from `dist`, where the bundle sits). Undefined when the package is not there or has no entry file: a broken
 * install, which the tools report calls missing.
 */
export function bundledImmichEntry(fromDir: string = import.meta.dirname): string | undefined {
  for (let dir = path.resolve(fromDir); ; dir = path.dirname(dir)) {
    const entry = packageEntryOf(path.join(dir, 'node_modules', '@immich', 'cli'));
    if (entry !== undefined) return entry;
    if (path.dirname(dir) === dir) return undefined;
  }
}

/** What ships with AIM as a Node package, by tool name: the Immich CLI only. */
function bundledEntry(name: string): string | undefined {
  return name === 'immich' ? bundledImmichEntry() : undefined;
}

/**
 * The platform-arch keys that have a bundled place: the ones `scripts/tools-manifest.json` has tools for (a script test pins the two together): Windows x64 and
 * the two Linux targets (the Linux desktop app carries their tools, and a checkout that fetched them has them by position). On every other platform there is none, so no folder anywhere can change a lookup there.
 */
export const BUNDLED_PLATFORM_KEYS: ReadonlySet<string> = new Set(['win32-x64', 'linux-x64', 'linux-arm64']);

/**
 * The folder of the programs that ship with AIM for `platform` and `arch`, at a KNOWN place relative to `fromDir` (the worker's own module folder,
 * never the working folder), never searched for up the tree: in a checkout `<repo>/vendor/tools/<platform>-<arch>` (the worker's code is `<repo>/apps/worker/src`
 * or `<repo>/apps/worker/dist`: three folders up; `corepack pnpm tools:fetch` puts the programs there and git ignores it), in a build folder
 * `<app>/tools/<platform>-<arch>` (the bundle is `<app>/worker/dist`: two folders up; `scripts/build-app.mjs` copies the fetched tools there). Undefined when
 * the platform has no bundled place (`BUNDLED_PLATFORM_KEYS`: macOS and the other architectures have none) or neither folder exists. `isFolder` is the test seam.
 */
export function bundledToolsDir(fromDir: string, platform: Platform, arch: string, isFolder: (dir: string) => boolean = isDirectory): string | undefined {
  const key = `${platform}-${arch}`;
  if (!BUNDLED_PLATFORM_KEYS.has(key)) return undefined;
  const here = path.resolve(fromDir);
  return [path.resolve(here, '..', '..', '..', 'vendor', 'tools', key), path.resolve(here, '..', '..', 'tools', key)].find((candidate) => isFolder(candidate));
}

/**
 * The bundled folder for a resolver: `AIM_BUNDLED_TOOLS_DIR` when the environment sets it (set to nothing: none, which is how a test says "no
 * fetched tools here"; a packaged app that knows its own folder may name it), else the one `bundledToolsDir` finds from this module's folder.
 */
export function bundledDirOf(env: NodeJS.ProcessEnv, platform: Platform, fromDir: string = import.meta.dirname, arch: string = process.arch): string | undefined {
  const named = env.AIM_BUNDLED_TOOLS_DIR;
  if (named !== undefined) return named === '' ? undefined : named;
  return bundledToolsDir(fromDir, platform, arch);
}

/** How much of an unknown word of the record the worker's log line repeats. */
const UNKNOWN_WORD_CHARS = 40;

/** The record the Windows installer writes in the bundled tools folder: the tools the person left out, one key of `scripts/tools-manifest.json` per line. */
export const LEFT_OUT_FILE = 'left-out-at-install.txt';

/**
 * The programs each key of the record stands for (the keys are those of `scripts/tools-manifest.json`; a script test pins them): `ffmpeg` is ffmpeg and ffprobe, `hugin` its nine
 * programs and the two its executor starts (`nona`, `enblend`; `enblend` is one of the nine).
 */
export const LEFT_OUT_PROGRAMS: Readonly<Record<string, readonly string[]>> = {
  ffmpeg: ['ffmpeg', 'ffprobe'],
  hugin: ['align_image_stack', 'enfuse', 'enblend', 'pto_gen', 'cpfind', 'cpclean', 'autooptimiser', 'pano_modify', 'hugin_executor', 'nona'],
  rclone: ['rclone'],
  restic: ['restic'],
  dnglab: ['dnglab'],
};

/**
 * The list a build writes in the bundled tools folder of the programs it ships (`scripts/build-app.mjs`: every program of every tool it copied), one name a line. The worker
 * never looks a program of the list up on PATH: a copy there is the system's, not the one AIM was built and tested with. An older build, a checkout and the Docker image have no list.
 */
export const SHIPPED_FILE = 'shipped-programs.txt';

/**
 * The programs the bundled `folder` lists as shipped (`SHIPPED_FILE`): ASCII, CRLF or LF; a line that starts with `#` and a blank line say nothing; a leading byte order mark is
 * dropped. Empty with no folder, no file or one that cannot be read. A file that is not there is silent (a checkout, the Docker image and an older build have none);
 * one that is there and cannot be read is said once per process through `log` (default `console.warn`), since no program is then known as shipped and PATH is looked in
 * again. A file read, nothing started; `readText` is the test seam.
 */
export function shippedPrograms(folder: string | undefined, log?: (line: string) => void, readText: (file: string) => string = (file) => readFileSync(file, 'utf8')): ReadonlySet<string> {
  if (folder === undefined || folder === '') return new Set();
  let text: string;
  try {
    text = readText(path.join(folder, SHIPPED_FILE));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') sayOnce(`shipped:${code ?? 'unreadable'}`, `${SHIPPED_FILE} cannot be read (${code ?? 'unreadable'}), so no program is known as shipped and PATH is looked in again`, log);
    return new Set();
  }
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
  return new Set(lines.map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#')));
}

/**
 * The record's text as its keys and its unknown words: ASCII, CRLF or LF; a line that starts with `#` and a blank line say nothing; a leading byte order mark is
 * dropped; a key is read once however often it is written.
 */
export function parseLeftOut(text: string): { keys: string[]; unknown: string[] } {
  const keys = new Set<string>();
  const unknown = new Set<string>();
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)) {
    const word = raw.trim();
    if (word === '' || word.startsWith('#')) continue;
    if (Object.hasOwn(LEFT_OUT_PROGRAMS, word)) keys.add(word);
    else unknown.add(word);
  }
  return { keys: [...keys], unknown: [...unknown] };
}

/**
 * The programs of every tool the installer left out, read from the record in the bundled `folder`. Empty with no folder, no file or one that cannot be read
 * (a checkout, a Docker or native run, the portable zip and an install of 1.19.17 or earlier have none: nothing is left out). An unknown word is ignored and
 * said once per process through `log` (default `console.warn`). A file read, nothing started.
 */
export function leftOutPrograms(folder: string | undefined, log?: (line: string) => void): ReadonlySet<string> {
  if (folder === undefined || folder === '') return new Set();
  let text: string;
  try {
    text = readFileSync(path.join(folder, LEFT_OUT_FILE), 'utf8');
  } catch {
    return new Set();
  }
  const { keys, unknown } = parseLeftOut(text);
  for (const word of unknown) {
    const shown = word.length > UNKNOWN_WORD_CHARS ? `${word.slice(0, UNKNOWN_WORD_CHARS)}...` : word;
    sayOnce(`left-out:${shown}`, `${LEFT_OUT_FILE}: "${shown}" is not a tool AIM knows, so it is ignored`, log);
  }
  return new Set(keys.flatMap((key) => LEFT_OUT_PROGRAMS[key] ?? []));
}

/**
 * The names of the fetched tools that the last `corepack pnpm tools:fetch` recorded as "did not unpack" (`.fetch-state.json` in the bundled folder; Hugin's
 * installer): their features read "Not available on Windows" instead of missing. Empty with no folder, no file, a file that cannot be read, or on a platform with
 * no bundled place. A file read, nothing started.
 */
export function notUnpackedTools(env: NodeJS.ProcessEnv = process.env, platform: Platform = currentPlatform(), fromDir: string = import.meta.dirname, arch: string = process.arch): ReadonlySet<string> {
  const folder = bundledDirOf(env, platform, fromDir, arch);
  if (folder === undefined) return new Set();
  try {
    const state = JSON.parse(readFileSync(path.join(folder, '.fetch-state.json'), 'utf8')) as { tools?: Record<string, { status?: unknown }> };
    const entries = typeof state.tools === 'object' && state.tools !== null ? Object.entries(state.tools) : [];
    return new Set(entries.filter(([, entry]) => entry?.status === 'not-unpacked').map(([name]) => name));
  } catch {
    return new Set();
  }
}

/**
 * Whether the worker runs from a checkout that has the fetch command: `scripts/tools-fetch.mjs` three folders above `fromDir` (the worker's own module folder), the very place
 * `bundledToolsDir` derives `vendor/tools/<platform>-<arch>` from. False in a build folder (`<app>/worker/dist`: three up holds no `scripts`) and in the Docker image. `isFile` is the test seam.
 */
export function checkoutHasFetch(fromDir: string = import.meta.dirname, isFile: (file: string) => boolean = isRegularFile): boolean {
  return isFile(path.resolve(fromDir, '..', '..', '..', 'scripts', 'tools-fetch.mjs'));
}

function isRegularFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}
