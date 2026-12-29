import type { z } from 'zod';
import type { WallClock, TokenContext } from './layout/tokens.ts';
import type { MediaKind } from './media.ts';
import type { NotifyEvent } from './notifications.ts';
import { GroupSettingsSchema } from './settings.ts';
import type { AppSettings, GroupSettings } from './settings.ts';

/**
 * `sourcePath`: where the file was read from before any exporter moved `path` (the card path, or
 * the camera download in the work dir). `sidecars` are relpaths under the card, in the clip's folder or
 * another (P2 keeps its XML in CLIP, Sony its proxy in SUB); each is looked for beside `path` under
 * the name an earlier exporter gave it, then at its own relpath beside `sourcePath`, and lands beside
 * the copy. `cameraProxy`: the one of `sidecars` the camera made as a low-resolution copy of this
 * clip, so a proxy transform can use it instead of encoding one. Derived files have none of these.
 * `support`: a file of the card that is neither media nor a sidecar (Sony's MEDIAPRO.XML, P2's LASTCLIP.TXT); only an
 * exporter with `copy_all_files` is given one, and it lands at its folder on the card (`{card_path}`).
 * `body`: the camera body the file came from, its EXIF serial number, when it carries one; the importer skips a file whose
 * content is identical to one already imported from the same body, or from the same job.
 * `derivedSidecars`: files a transform made for this file (a metadata stamp's `.xmp`), as absolute paths in the job's work dir.
 * Every exporter that copies files copies them beside the file under its stem, whatever its `sidecars` option says, and one replaces a
 * card sidecar of the same name; the stage sets them on the file the transform was given, never on a derived file of their own.
 * `replacedSidecars`: the relpaths of card sidecars the stage took out of `sidecars` because a transform's sidecar took their name (`derivedSidecars`). They are
 * not copied (the transform's is), and an exporter that links the file into place leaves the card's names alone while one of them is owed.
 * `bracket`: what the capture tells about bracketing, read with the dates. `kind`, `index` (the shot's place in the series,
 * as the maker numbers it) and `size` (the series' length) come from the maker's bracketing tags and are present only when the camera
 * says the shot is bracketed; `ev` is the exposure compensation (the bracket's offset for the shot), kept for any photo that has one,
 * which is what the "same second, different exposure compensation" fallback of `by: 'bracket'` groups on.
 */
export interface MediaBracket { kind?: 'exposure' | 'focus'; index?: number; size?: number; ev?: number }
/**
 * One file of a job. `locationRemoved` is set by a transform whose copy has no place any more (the share copy with "Remove location" or
 * "Remove all metadata"): the metadata stamp does not geotag such a file from a GPX track, and a plugin that copies it with `{ ...file }` keeps it.
 */
export interface MediaFile { path: string; sourcePath?: string; relpath: string; size: number; mtime: number; taken_at?: string; taken?: WallClock; camera?: string; make?: string; body?: string; kind: MediaKind; checksum?: string; sha1?: string; fileRowId: number; sidecars?: string[]; derivedSidecars?: string[]; replacedSidecars?: string[]; cameraProxy?: string; support?: true; derivedFrom?: string; variant?: string; locationRemoved?: true; bracket?: MediaBracket }
/**
 * `sidecars`: the relpaths, from the `MediaFile.sidecars` the exporter was given, whose bytes it itself placed at the destination
 * for this file. An exporter reports only what it placed: a sidecar it declined, could not copy, or found already there stays unlisted. The
 * after-import step takes a sidecar from a drop folder only when every enabled instance that keeps bytes, takes the clip's kind AND is capable
 * of placing that sidecar under its config (`ExporterType.placesSidecar`) listed it; an instance that cannot place it is not counted. An
 * exporter that copies no sidecar leaves the field out.
 *
 * `aborted`: set on a `failed` result that is the job's cancel ending the file, not the destination's verdict. The importer drops
 * such a result once the job is cancelled, so the file stays unreported and ends cancelled; a `failed` result without it is recorded.
 */
/**
 * Where an exporter placed one card sidecar (`FileResult.sidecarAt`): its destination, and the XXH3-128 the copy was written with when the
 * exporter computed one. The after-import step looks at a Folder-like destination again with them before it takes the sidecar from the drop folder.
 */
export interface SidecarPlacement { location: string; xxh128?: string }
/**
 * What the after-import step asks of an exporter to place a card sidecar a clip's earlier job never delivered (`ExporterType.placeSidecarBeside`).
 * `clip`: the card path and kind of the clip, and where the exporter recorded its copy (a path for a Folder, `remote:path` for rclone). `sidecar`:
 * the drop-folder file to copy, with the size and time the job read. `signal` is the job's: the exporter claims names and stops with it.
 */
export interface SidecarBesideRequest {
  clip: { relpath: string; location: string; kind: MediaKind };
  sidecar: { relpath: string; path: string; size: number; mtime: number };
  signal?: AbortSignal;
  log(level: 'info' | 'warn', line: string): void;
}
/** `sidecarAt`: for each relpath in `sidecars`, where it was placed (and its hash when known). An exporter that reports `sidecars` should report where. */
export interface FileResult { file: MediaFile; status: 'done' | 'skipped' | 'failed'; location?: string; verified?: boolean; error?: string; sidecars?: readonly string[]; sidecarAt?: Readonly<Record<string, SidecarPlacement>>; aborted?: true }
/**
 * A `failed` result whose `error` starts with this was caused by reading the source (the card),
 * not by the destination: the importer records the file as `failed` / `read_error`.
 */
export const READ_ERROR_PREFIX = 'read error: ';
/** One choice of a list a Test answers with: `value` is what the config stores, `label` what the form shows. */
export interface TestOption { value: string; label: string }
/**
 * What a Test answers. `options` are lists the Test fetched for the form, by key: a config field marked
 * `.meta({ options: 'test:<key>' })` is a select over `options[<key>]` once a Test has answered, and a text input until then.
 */
export interface TestResult { ok: boolean; message: string; warning?: string; options?: Record<string, TestOption[]> }
/**
 * What an instance that ran earlier in the job reported for one file: its instance id, the status and where it put the file.
 * An exporter that describes the job's destinations (the webhook, the script, the manifest) reads these through `ExportContext.earlierResults`.
 */
export interface EarlierResult { exporter_id: string; status: 'done' | 'skipped' | 'failed'; location?: string; verified?: boolean; error?: string }
export interface ExportContext {
  jobId: number; volume: { id: string; label?: string; nickname?: string }; workDir: string; bytesTotal: number; wantSha1: boolean;
  cancelled(): boolean; progress(bytes: number, currentFile?: string): void; log(level: 'info' | 'warn' | 'error', line: string): void;
  render(template: string, file: MediaFile): string; tokenContext(file: MediaFile): TokenContext;
  /**
   * The worker's time zone: the IANA name in its `TZ` (e.g. `Europe/London`), or undefined when
   * `TZ` is unset, which means the process zone. A file's `taken` (and `taken_at`) is the capture
   * wall clock with no zone, and `tokenContext(file).imported` is the job's start as a wall clock
   * in this zone: an exporter whose destination wants an instant (Immich's `fileCreatedAt`) reads
   * them in `tz`. `mtime` is already an instant (epoch ms). Templates need nothing from it:
   * `render()` shows capture times as written and `{mtime}` in this zone.
   */
  tz?: string;
  /** The machine's host name (`os.hostname()`): for an exporter that signs what it writes (an ASC MHL generation's creator info). */
  host: string;
  /** AIM's version (the worker's `APP_VERSION`, `dev` when unset). */
  appVersion: string;
  /**
   * Set by the worker: aborts when the job is cancelled, so a plugin can pass it to a child process or a request.
   * A context a drop-in builds for itself may omit it; `cancelled()` always answers.
   */
  signal?: AbortSignal;
  /**
   * Set by the worker: aborts when the job is cancelled hard (a person's cancel, a pulled card, a forced stop, Quit now) but NOT when the worker only stops in an
   * orderly way (`signal` and `cancelled()` turn on both). An orderly stop starts no new file and lets the files already being sent land and be reported; an
   * exporter that can do that watches this signal for what it has in flight, and `cancelled()` for what it has yet to start. Absent: every cancel is hard.
   */
  hardSignal?: AbortSignal;
  /**
   * What the instances that ran before this one reported for `file`, in the order they ran: in a Retry, first what the jobs it
   * retries did or skipped for the file (oldest job first), then this job's earlier instances; this instance's own results are not
   * included. Empty for the first instance of a job that retries nothing, and for a file no earlier instance took. A context a drop-in
   * builds for itself may answer `[]`.
   */
  earlierResults(file: MediaFile): readonly EarlierResult[];
  /**
   * Set by the stage on the call of a transform that takes single files: the job's other ORIGINAL files that share the file's
   * folder and stem (a camera's RAW+JPEG pair, a Live Photo's still and clip), in the job's order; empty when the file has no twin. A
   * derived file gets the originals of its ROOT original's shot (`derivedFrom` followed through the derived files in between to the first original, whatever name the plugin gave any of them), never the root itself. Copies: writing into them changes nothing. Absent on the call of a
   * transform that takes groups, and on a context a drop-in builds for itself. The best metadata of a shot is usually its RAW's.
   */
  sameShot?: readonly MediaFile[];
  /**
   * Set by the worker for the files of a drop folder card, absent for every other source and on a context a drop-in builds for
   * itself: where the files come from, and the card's effective `after_import` (its rule over the drop folder's setting). It is a hint
   * for an exporter that makes a local copy: with `move` or `delete` the original is taken out of the drop folder after the import anyway,
   * so the exporter may put it in place without copying it (when both are on one device, and `path` is still the `sourcePath`): link it,
   * verify the link, and remove the original's name LAST, once the file's whole export succeeded, so a crash loses nothing.
   * `only` lists the media kinds this instance is the ONLY enabled destination of on the card (no other enabled instance of the
   * card takes them, whatever its type and whether or not the job runs it): the original may be taken away only for those, because a file
   * another destination fails for must stay in the drop folder for a Retry. `derived` lists the `fileRowId`s of the job's rows
   * that have derived files (a proxy, a preview, a converted copy) still to export: the name of such a row's original is not removed either,
   * because a derived file that fails is made again from the original by a Retry. Absent or without the file's kind, copy; so is a file in
   * `derived` (a link would share its inode with the name that stays until the After import step). The Folder exporter follows
   * all of this; one that ignores the field just copies.
   */
  source?: { kind: 'drop'; after_import: 'keep' | 'move' | 'delete'; only?: readonly MediaKind[]; derived?: ReadonlySet<number> };
}
export interface Exporter {
  validate(ctx?: Pick<ExportContext, 'bytesTotal'>): Promise<string[]>;
  test?(): Promise<TestResult>;
  export(files: MediaFile[], ctx: ExportContext): AsyncIterable<FileResult>;
  /**
   * Optional, called once per job after `export()` ended and every result was recorded, with every result it produced: an
   * exporter that writes something about the whole job (the Folder exporter's ASC MHL generation) does it here. It is not called
   * for a cancelled job, nor for an instance that took no file of the job. A throw is logged as a warning and never fails the job.
   */
  afterJob?(ctx: ExportContext, results: FileResult[]): Promise<void>;
}
/** The media kinds an exporter type with no `takes` receives: photos and videos, as before audio existed. */
export const DEFAULT_TAKES: readonly MediaKind[] = ['photo', 'video'];
/**
 * The kinds `type` receives: its `takes` (a function is called with the instance's parsed `config`), else `DEFAULT_TAKES`.
 * An unknown type, a `takes` that is no list, a function with no `config` to call it with, and one that throws all take the default.
 */
export function takesOf(type: object | undefined, config?: unknown): readonly MediaKind[] {
  const takes = (type as { takes?: unknown } | undefined)?.takes;
  if (typeof takes !== 'function') return Array.isArray(takes) ? (takes as MediaKind[]) : DEFAULT_TAKES;
  if (config === undefined) return DEFAULT_TAKES;
  try {
    const kinds: unknown = takes(config);
    return Array.isArray(kinds) ? (kinds as MediaKind[]) : DEFAULT_TAKES;
  } catch {
    return DEFAULT_TAKES;
  }
}
/**
 * A `takes` that depends on the instance's config. Declared as a method so a type with a specific config still goes in a list of
 * `ExporterType` (the way `create` does): the importer only ever calls it with the config the type's own schema parsed.
 */
export type TakesFunction<Config> = { takes(config: Config): readonly MediaKind[] }['takes'];
export interface ExporterType<C extends z.ZodType = z.ZodType> { pluginKind: 'exporter'; typeId: string; displayName: string; config: C; producesLocalCopy?: boolean;
  /**
   * The media kinds the type's instances receive; absent means `DEFAULT_TAKES`. The importer never hands an instance a
   * kind it does not take and owes no result for it; a file no instance of the job takes is skipped as `not_taken`.
   * It may be a function of the instance's parsed config: a media-server instance takes photos only when its `photos` is on.
   */
  takes?: readonly MediaKind[] | TakesFunction<z.infer<C>>;
  /**
   * Set by a type whose code reads `file.sha1` (or `ctx.wantSha1`), such as Immich's bulk-upload check or the job manifest's
   * `hashes.sha1`: when any ENABLED instance of the job declares it, `ExportContext.wantSha1` is true for every instance and
   * the Folder exporter computes SHA-1 beside the xxh128 over the bytes it streams anyway. A type that does not declare it gets no
   * SHA-1 from the importer (it may still hash a file itself).
   */
  wantsSha1?: true;
  /**
   * Set by a type whose instances keep a copy of the file's own bytes (Folder, Media server, rclone, restic, Immich, Immich (CLI)): the
   * after-import step of a drop folder takes a file away only when every enabled instance that keeps bytes and takes its kind has it.
   * A type that only describes the job (Manifest, Webhook, Script) leaves it out, and so does any type that does not
   * declare it: undeclared means no copy, and a file only such instances handled stays in the drop folder.
   */
  keepsBytes?: boolean;
  /**
   * Whether an instance, by its parsed config, places the card's sidecar `relpath` (one of `MediaFile.sidecars`) at its destination when it
   * exports the clip: the Folder exporter with `sidecars` off places only a clip's essential files, with it on all of them. The
   * after-import step takes a sidecar only when every enabled instance that keeps bytes, takes the clip's kind AND can place that sidecar
   * listed it in `FileResult.sidecars`; with no such instance the sidecar stays. A type that does not declare it never places a card sidecar
   * (Immich, Immich (CLI), restic, and any drop-in until it declares), so it does not count for sidecars.
   */
  placesSidecar?(config: z.infer<C>, relpath: string): boolean;
  /**
   * Places one card sidecar where this instance's own export would have put it for the clip it recorded at `request.clip.location` (the
   * same placement rules, a `{card_path}` layout keeps the sidecar's own card folder), never over an existing name. Declared by every type that declares
   * `placesSidecar` (Folder, Media server, rclone). Used by the after-import step, which copies an owed sidecar a clip imported before never had. Resolves with
   * where it landed; rejects, touching nothing that was there, when it cannot (a name taken, the destination unreachable, a cancel).
   */
  placeSidecarBeside?(config: z.infer<C>, request: SidecarBesideRequest): Promise<SidecarPlacement>;
  /**
   * Set by a type that sends a transform's `.xmp` itself though it copies no sidecar files (Immich's `sidecarData`): the importer
   * then counts that sidecar once in the job's bytes and the free-space check.
   */
  sendsDerivedXmp?: true;
  supportsTest?: boolean;
  /** A sentence the Settings page shows under each instance's header: how to use the type well, such as where it belongs in the order. */
  hint?: string;
  create(instanceId: string, config: z.infer<C>): Exporter;
  /**
   * Optional: problems with a config that passed its schema, judged against the settings being saved (the script exporter's
   * script must be under the scripts folder). Called by `POST /settings/validate` for every instance of the type; empty when all is
   * well. May answer asynchronously.
   */
  validate?(config: z.infer<C>, settings: AppSettings, context?: ConfigCheckContext): SourceConfigProblem[] | Promise<SourceConfigProblem[]> }
/**
 * What a transform yields besides files: `{ path, role: 'sidecar' }` is a sidecar of the file it was given, not media. The stage
 * records it on that file's `derivedSidecars`; it is never exported as a file of its own. `path` must exist when it is yielded.
 */
export interface SidecarOutput { path: string; role: 'sidecar' }
/** Whether a transform's output is a sidecar (`role: 'sidecar'`) rather than a file. Takes any object, so a partial file (a plugin's output as the contract suite sees it) needs no cast. */
export const isSidecarOutput = (out: object): out is SidecarOutput => (out as { role?: unknown }).role === 'sidecar';
export interface Transformer { transform(files: MediaFile[], ctx: ExportContext): AsyncIterable<MediaFile | SidecarOutput> }
/**
 * The group settings a transform type starts from: each field is the default of an instance that leaves it out of its own
 * `group`. A type with no `max_gap_s` here forms its sequences with the automatic gap (see `resolveGroup`).
 */
export type GroupDefaults = GroupSettings;
/**
 * A grouped transform's settings once every layer is applied. `max_gap_s` undefined is the automatic gap of `by: 'sequence'`: shots are
 * cut where neighbours are over 60 seconds apart, and each run's gap is 1.5 times its own median interval; a slower sequence needs the
 * gap set by hand, and a steady burst of ordinary shots still forms a run. For `by: 'bracket'` it is 5 seconds between shots the camera marks
 * but does not number; for `by: 'folder'` there is no gap.
 */
export interface ResolvedGroup { by: NonNullable<GroupSettings['by']>; max_gap_s?: number; min_files: number; same_camera: boolean }
/** What a grouped type with `groups: true` starts from (the plan's values; an object `groups` that names no gap forms its sequences with the automatic one). */
const GROUP_FALLBACK = { by: 'sequence', max_gap_s: 2, min_files: 3, same_camera: true } as const;
/** An instance's `group` settings over its type's `groups` over the plan's, field by field. */
export function resolveGroup(groups: true | GroupDefaults, instance?: GroupSettings): ResolvedGroup {
  const type: GroupDefaults = groups === true ? GROUP_FALLBACK : groups;
  const max_gap_s = instance?.max_gap_s ?? type.max_gap_s;
  return {
    by: instance?.by ?? type.by ?? GROUP_FALLBACK.by,
    ...(max_gap_s === undefined ? {} : { max_gap_s }),
    min_files: instance?.min_files ?? type.min_files ?? GROUP_FALLBACK.min_files,
    same_camera: instance?.same_camera ?? type.same_camera ?? GROUP_FALLBACK.same_camera,
  };
}
export interface TransformerType<C extends z.ZodType = z.ZodType> { pluginKind: 'transformer'; typeId: string; displayName: string; config: C;
  /**
   * `group` is the instance's resolved group settings (`resolveGroup`), given only to a type that has `groups`: a type may read the
   * instance's own `min_files` or gap. A type that ignores it, as most do, is unaffected.
   */
  create(instanceId: string, config: z.infer<C>, group?: ResolvedGroup): Transformer;
  /**
   * Optional: the type takes groups of files. `true` or an object of defaults; the stage then forms groups of the files an
   * instance applies to (the instance's `group` settings over these) and calls `transform(group, ctx)` once per group, not per file.
   * A file in no group is not transformed; it flows on as it was.
   */
  groups?: true | GroupDefaults;
  /**
   * Optional: problems with a config that passed its schema, judged against the settings being saved (a built-in
   * transform's path option is checked against the allowed roots). Called by `POST /settings/validate` for every instance
   * of the type; empty when all is well. May answer asynchronously.
   */
  validate?(config: z.infer<C>, settings: AppSettings, context?: ConfigCheckContext): SourceConfigProblem[] | Promise<SourceConfigProblem[]> }
export interface NotifyMessage { event: NotifyEvent; title: string; body: string; url?: string; priority: 'default' | 'high' }
export interface Notifier { validate(): Promise<string[]>; test(): Promise<TestResult>; send(msg: NotifyMessage): Promise<void> }
export interface NotifierType<C extends z.ZodType = z.ZodType> { pluginKind: 'notifier'; typeId: string; displayName: string; config: C; create(instanceId: string, config: z.infer<C>): Notifier }
/**
 * What AIM does with the cards a source finds, declared once by its type; the device manager reads these
 * and never a source's name. A source with none of them (a watched folder) is read in place and finishes `done`.
 */
export interface SourceCapabilities {
  /** AIM mounts and unmounts its cards (`-o ro`); the source's `cleanup()` runs at start and its `forceUnmount()` when a card leaves mid-job. */
  mounts: boolean;
  /** One job at a time, the camera released after every job; a camera another program holds reads "Camera busy or locked". */
  camera: boolean;
  /**
   * The card has to hold a known camera folder (DCIM, PRIVATE/M4ROOT, … `CAMERA_ROOTS`) while `require_dcim` is on, else it reads
   * "No camera folders"; only then is `hasCameraFolders()` asked, and only then does the scan keep just the files under those folders.
   */
  cameraFolders: boolean;
  /** Its `done` card reads "Safe to remove", offers Unmount, and sends `card.removable`. */
  removable: boolean;
}
/** The system-command runner a source gets (the worker's `sys.ts`; tests pass a recorder). Resolves with the output, rejects on a non-zero exit unless `allowNonZero`. */
export type SourceRunner = (
  cmd: string,
  args: string[],
  opts?: { timeoutMs?: number; cwd?: string; env?: Record<string, string | undefined>; allowNonZero?: boolean; maxBuffer?: number; encoding?: 'utf8' | 'latin1' },
) => Promise<{ stdout: string; stderr: string; code: number }>;
/** What `SourceType.create` is given besides the instance's config. */
export interface SourceDeps { run: SourceRunner; log(line: string): void }
/** A problem with a source instance's config found beyond its schema: `path` is relative to the config object (`dir`), '' for the config as a whole. */
export interface SourceConfigProblem { path: string; message: string }
/**
 * What a type's save-time check is told about the instance beside its config: `enabled` is whether the instance is switched on. A
 * switched-off instance may be saved with a folder or file that is not on this machine (a settings file brings such items in), so a
 * check that looks for one skips that look while `enabled` is false; the check runs when the instance is switched on. A check written
 * with two parameters never sees it, and the argument is absent when a caller does not know.
 */
export interface ConfigCheckContext { enabled: boolean }
export interface SourceType<C extends z.ZodType = z.ZodType> {
  pluginKind: 'source';
  typeId: string;
  displayName: string;
  config: C;
  capabilities: SourceCapabilities;
  create(instanceId: string, config: z.infer<C>, deps: SourceDeps): Source;
  /**
   * Optional: problems with a config that passed its schema, judged against the settings being
   * saved (the drop folder checks its `dir` against the exporter roots). Called by
   * `POST /settings/validate` for every instance of the type; empty when all is well. May answer asynchronously.
   */
  validate?(config: z.infer<C>, settings: AppSettings, context?: ConfigCheckContext): SourceConfigProblem[] | Promise<SourceConfigProblem[]>;
}
export type PluginType = ExporterType | TransformerType | NotifierType | SourceType;
export type PluginKind = 'exporter' | 'transformer' | 'notifier' | 'source';
/** A plugin file that failed to load, or a type whose config schema cannot be described. */
export interface PluginLoadError { file: string; error: string }
/** A plugin type as the worker's `GET /plugins` describes it; `schema` is its config's input JSON Schema, secret fields marked `secret: true`; `capabilities` is a source type's (absent for the other kinds); `groups` a transform type's, when it takes groups. */
export interface PluginDescription { kind: PluginKind; typeId: string; displayName: string; schema: Record<string, unknown>; producesLocalCopy: boolean; supportsTest: boolean; builtin: boolean; hint?: string; capabilities?: SourceCapabilities; groups?: true | GroupDefaults }

function isPluginOfKind(x: unknown, kind: string): boolean {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return false;
  const o = x as Record<string, unknown>;
  const config = o.config as { safeParse?: unknown } | null | undefined;
  return o.pluginKind === kind
    && typeof o.typeId === 'string'
    && typeof o.displayName === 'string'
    && typeof config === 'object' && config !== null && typeof config.safeParse === 'function'
    && typeof o.create === 'function';
}
/** An exporter type may also have a `validate` hook, a function when present, and a `hint`, a string when present. */
export function isExporterType(x: unknown): x is ExporterType { return isPluginOfKind(x, 'exporter') && hasOptionalFunction(x, 'validate') && hasOptionalString(x, 'hint') && hasOptionalBoolean(x, 'keepsBytes') && hasOptionalFunction(x, 'placesSidecar') && hasOptionalFunction(x, 'placeSidecarBeside'); }
/** A transformer type may also have a `validate` hook, a function when present. */
export function isTransformerType(x: unknown): x is TransformerType {
  return isPluginOfKind(x, 'transformer') && hasOptionalFunction(x, 'validate') && hasValidGroups(x);
}
/** `groups` is absent, `true`, or an object that is a valid `group`; a drop-in's wrong `groups` fails the type at load. */
function hasValidGroups(x: unknown): boolean {
  const groups = (x as Record<string, unknown>).groups;
  return groups === undefined || groups === true || GroupSettingsSchema.safeParse(groups).success;
}
function hasOptionalString(x: unknown, key: string): boolean {
  const value = (x as Record<string, unknown>)[key];
  return value === undefined || typeof value === 'string';
}
function hasOptionalBoolean(x: unknown, key: string): boolean {
  const value = (x as Record<string, unknown>)[key];
  return value === undefined || typeof value === 'boolean';
}
function hasOptionalFunction(x: unknown, key: string): boolean {
  const value = (x as Record<string, unknown>)[key];
  return value === undefined || typeof value === 'function';
}
export function isNotifierType(x: unknown): x is NotifierType { return isPluginOfKind(x, 'notifier'); }
const CAPABILITY_KEYS = ['mounts', 'camera', 'cameraFolders', 'removable'] as const;
/** A source type also declares its four capabilities, each a boolean. */
export function isSourceType(x: unknown): x is SourceType {
  if (!isPluginOfKind(x, 'source')) return false;
  const capabilities = (x as { capabilities?: unknown }).capabilities;
  if (typeof capabilities !== 'object' || capabilities === null) return false;
  if (!hasOptionalFunction(x, 'validate')) return false;
  return CAPABILITY_KEYS.every((key) => typeof (capabilities as Record<string, unknown>)[key] === 'boolean');
}

/**
 * `sourceKind`: the type id of the source that found the card; `sourceInstance`: the id of the
 * instance (the device manager sets it from the instance that was polled, whatever a source says).
 * `problem`: a camera listed `busy` that has words of its own (the program that holds it, or that the user may not use it): its card shows them
 * instead of the default busy text. `settling`: a drop folder whose fingerprint has not held for `drop_settle_s` yet: shown
 * `detected` with "Settling…", not gated. `revision`: a drop folder's fingerprint text
 * (`revisionOf`); a change on a `done` device re-admits it.
 */
export interface DeviceInfo { id: string; sourceKind: string; sourceInstance: string; devPath?: string; port?: string; label?: string; vendor?: string; model?: string; fstype?: string; size?: number; uuid?: string; busy?: boolean; problem?: string; unreachable?: true; settling?: true; revision?: string }
/** `xxh128`: 32 lower-case hex, an upload manifest's content hash (the dedupe resolves it to the key it was imported under). */
export interface SourceFile { relpath: string; size: number; mtime: number; readError?: string; xxh128?: string }
/** A file `materializeMany` was given (the same object), with its local path or why it could not be read. */
export type Materialized = { file: SourceFile; path: string } | { file: SourceFile; error: string };
/**
 * `materializeMany`, when a session has it, takes every file at once so a camera can download them
 * in batches; results may come in any order, and the next batch starts only when the consumer asks
 * for more, so one that stops iterating (a cancel) stops between batches. `signal`, the job's cancel, also ends the batch that is
 * running (a session that downloads through a child process passes it on); a session may ignore it. `note`: a line a session may
 * ask the job log to show while it works (a camera that answers busy says so once); a session may ignore it.
 *
 * `hasCameraFolders`: true when the card holds a known camera folder (a RED `.RDM` folder or a Blackmagic `.braw`
 * file at the top level too); asked only of a source whose type has `cameraFolders`.
 * `cameraRootsPresent`: for a camera over PTP/MTP, whether its store holds a known camera root. The camera-folders rule
 * holds a scan to those folders only then, and a store without one (Sony's MTP view lists date folders) is read whole; a session
 * that does not have it (a card in a reader, a fake card) keeps the rule always. A camera's `hasCameraFolders` answers true.
 * `kind`: set by the sources that are neither a mount nor a camera (they have no `cameraFolders`, so the scan
 * walks their whole volume), and the download phase is labelled `receiving` for an upload.
 */
export interface SourceSession { volumeId: string; root?: string; kind?: 'drop' | 'upload'; hasCameraFolders(): Promise<boolean>; cameraRootsPresent?(): Promise<boolean>; list(signal?: AbortSignal): AsyncIterable<SourceFile>; materialize(f: SourceFile, workDir: string): Promise<string>; materializeMany?(files: SourceFile[], workDir: string, signal?: AbortSignal, note?: (line: string) => void): AsyncIterable<Materialized>; close(): Promise<void> }
/** What a card shows when the OS refused to eject it because another program has it open (`Source.eject`'s `in_use`; also a thrown `eject`). */
export const EJECT_IN_USE_MESSAGE = 'Windows could not eject this card: another program is using it';
/** The same on a Linux worker, in words that name no system (the `block` source of a Linux server ejects through the same manager). */
export const EJECT_IN_USE_MESSAGE_LINUX = 'AIM could not eject this card: another program is using it';

/**
 * What `Source.eject` answers. `ejected: true`: the OS ejected the volume (its letter is gone, or it is still there with no media) and the
 * card is safe to remove. `in_use`: the OS refused because something holds the volume open; `message` is what the card's row then shows
 * (`EJECT_IN_USE_MESSAGE`). `unsupported`: this volume cannot be ejected by AIM; the manager then behaves as for a source without `eject`
 * (the session is closed and the card reads "Unmounted").
 */
export type EjectResult = { ejected: true } | { ejected: false; reason: 'in_use' | 'unsupported'; message: string };

/**
 * `kind`: the source's type id. `cleanup`: called at start-up, for a type with `mounts`, to undo what a dead
 * process left (stale mounts); it never throws, failures go to `log`. `forceUnmount`: for a type with `mounts`,
 * called when a card leaves mid-job; best effort.
 *
 * `eject` (optional, a drop-in may have it): asks the OS to eject the volume of card `id` (its `DeviceInfo.id`), for a source whose cards
 * the OS mounted and AIM only reads. The manager calls it only after it has closed the card's session (a failed close means no eject),
 * from the Unmount command and, when "Unmount when done" is on, after a finished job. `ejected` puts the card in the state `ejected`
 * ("Ejected — safe to remove"): its row stays although its volume has left the poll, until the same key reports media again or 24 hours
 * pass. `in_use` leaves the card as it was, with `message`. A throw reads as `in_use`: the card is never marked safe on an error.
 * It asks for the volume only, never for the device behind it. A source without `eject` behaves as it always did.
 */
export interface Source { kind: string; poll(): Promise<DeviceInfo[]>; open(dev: DeviceInfo): Promise<SourceSession>; cleanup?(log: (line: string) => void): Promise<void>; forceUnmount?(id: string): Promise<void>; eject?(id: string): Promise<EjectResult> }

/** What a device shows when its camera cannot be claimed (spec: Sources). */
export const CAMERA_BUSY_MESSAGE = 'Camera busy or locked';

/** What a device shows when a network camera does not answer on its address (spec: Sources). */
export const CAMERA_UNREACHABLE_MESSAGE = 'Camera not reachable';

/** PTP: camera claimed by another process, or locked. */
export class BusyError extends Error {
  constructor(message = CAMERA_BUSY_MESSAGE) {
    super(message);
    this.name = 'BusyError';
  }
}
