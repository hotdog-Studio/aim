# Writing plugins

AIM has four kinds of plugin. An exporter copies the files of an import to a destination. A
transform runs before the exporters and makes other files from them, such as a video proxy. A
notifier sends messages about jobs and cards. A source finds the cards to import: a card reader, a
camera, a folder, a remote. The built-ins are plugins too: the `folder`, `immich`, `immich-cli`,
`rclone`, `webhook`, `script`, `manifest`, `media_server` and `restic` exporters, the `ntfy`, `gotify`, `webhook` and `apprise` notifiers, and the `block` (card reader),
`ptp` (camera) and `drop` (watched folder) sources, and the ten transforms `video` (video proxy and compatible MP4),
`heif` (HEIC/HEIF to JPEG), `preview-jpeg` (RAW/MPO to JPEG), `share` (share copy), `metadata` (metadata stamp), `dng` (DNG
conversion), `timelapse`, `hdr` (HDR merge), `panorama` and `focus-stack` (focus stacking), described under
[Built-in transforms](#built-in-transforms).

A drop-in is one ES module file, `.mjs`, whose default export is a plugin type. This guide covers
where drop-ins go, the shapes AIM expects, how AIM runs each kind, and how to test an exporter or a
transform with the contract suite every one passes. Installing AIM is in [deploy.md](deploy.md), and running it
in [operations.md](operations.md).

## Adding an exporter (checklist)

1. Write an `ExporterType`: a zod `config` schema, and a `create()` that returns `validate`, an
   optional `test`, and `export` as an async generator.
2. Drop it into `/config/plugins/` as an `.mjs` file. A built-in goes into the `BUILTIN_EXPORTERS`
   list in `apps/worker/src/exporters/index.ts` instead.
3. The Settings form, the settings check on save, the Test button (with `supportsTest: true`), the
   job page's per-exporter results and "Retry failed" all work without more code.
4. Run the shared exporter contract suite, `describeExporter`, against the new type: see
   [Testing an exporter](#testing-an-exporter-describeexporter).

## Where drop-ins go

Drop-ins live in `/config/plugins`, which is `./config/plugins` beside the compose file. The worker
loads every `*.mjs` file there once, at start, in file-name order. Restart the container after you
add or change one (`docker compose restart aim`). Settings lists the drop-ins' types beside the
built-ins under the names they give themselves.

At start the worker also creates `/config/plugins/node_modules` as a link to its own `node_modules`,
so a drop-in can `import { z } from 'zod'` as the built-ins do. The worker's other dependencies
(such as `p-limit` and `sharp`) resolve the same way, and Node's built-in modules always do.

- An existing `node_modules` there is left alone, whether it is the link from an earlier start or a
  folder of your own.
- If the link cannot be made (on a filesystem without symlinks), the log says
  `Could not link /config/plugins/node_modules to …` and drop-ins that import packages fail to load.
- The link is made only when `/config/plugins` exists at start.
- On a native Windows run the folder is `plugins` in the config folder (`%ProgramData%\AIM\plugins` by default), created by you, and the link is a junction. A drop-in
  is loaded at the next start of AIM. The build folder's worker has a flat `node_modules` of real folders, so the same imports resolve.
- Do not import `@aim/core`. In the image it is TypeScript source inside `node_modules`, which Node
  refuses to load (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`). A plugin needs only the shapes
  below; AIM checks the default export's fields, not its class.

### Loading and errors

- The default export must have `pluginKind`, a string `typeId` and `displayName`, a zod `config` and
  a `create` function. Anything else fails with
  `Default export is not a valid exporter, transformer, notifier or source type`. A source type also
  needs its four `capabilities`, each a boolean.
- A type whose `typeId` is already taken for its kind, by a built-in or by a file loaded earlier, is
  refused with `Duplicate plugin type id "<id>"`.
- A drop-in that fails to load raises a `system.error`, `Plugin <file>: <error>`, and Settings shows
  the error. A broken plugin never stops AIM from starting.
- A throw of anything other than an `Error` or a string is reported as `Unknown error`.
- An instance whose settings fail the type's schema reports
  `Invalid settings: <field>: <reason>; …`, with dotted field paths and `config` for the whole
  object. The job log, the notification log and the status strip use the same words.
- An unhandled promise rejection or an uncaught exception in the worker, a plugin's included, shuts
  the worker down and restarts the container (see [operations.md](operations.md#crashes)). Await
  every promise you start.

## The shapes

These are AIM's own definitions, from `packages/core/src/plugins.ts`. `z` is zod 4.

```ts
interface ExporterType<C extends z.ZodType = z.ZodType> {
  pluginKind: 'exporter';
  typeId: string;
  displayName: string;
  config: C;
  producesLocalCopy?: boolean;
  wantsSha1?: true; // the type reads file.sha1: any enabled instance of it makes the job compute SHA-1, see Exporters
  sendsDerivedXmp?: true; // the type sends a transform's .xmp itself though it copies no sidecars, see Exporters
  keepsBytes?: boolean; // the type keeps a copy of the file's own bytes: a drop folder's After import step takes a file only once every enabled instance that keeps bytes and takes its kind has it; undeclared = no
    placesSidecar?(config: z.infer<C>, relpath: string): boolean; // does an instance with this config place the card's sidecar relpath; undeclared = never
  placeSidecarBeside?(config: z.infer<C>, request: SidecarBesideRequest): Promise<SidecarPlacement>; // place one card sidecar beside a clip's recorded copy, for the After import step; declare it with placesSidecar
  takes?: readonly ('photo' | 'video' | 'audio')[]
    | ((config: z.infer<C>) => readonly ('photo' | 'video' | 'audio')[]); // the kinds it receives; absent = photo and video
  supportsTest?: boolean;
  hint?: string; // a sentence Settings shows under each instance's name, see Exporters
  create(instanceId: string, config: z.infer<C>): Exporter;
  validate?(config: z.infer<C>, settings: AppSettings, context?: { enabled: boolean }): Problems | Promise<Problems>; // on save, see Exporters
}
interface Exporter {
  validate(ctx?: Pick<ExportContext, 'bytesTotal'>): Promise<string[]>;
  test?(): Promise<TestResult>;
  export(files: MediaFile[], ctx: ExportContext): AsyncIterable<FileResult>;
  afterJob?(ctx: ExportContext, results: FileResult[]): Promise<void>; // once per job, see below
}

interface TransformerType<C extends z.ZodType = z.ZodType> {
  pluginKind: 'transformer';
  typeId: string;
  displayName: string;
  config: C;
  create(instanceId: string, config: z.infer<C>, group?: ResolvedGroup): Transformer; // `group`: see Groups
  validate?(config: z.infer<C>, settings: AppSettings, context?: { enabled: boolean }): Problems | Promise<Problems>; // see Transforms
  groups?: true | GroupDefaults; // the type takes one group of files per call (Groups)
}
interface GroupDefaults { by?: 'sequence' | 'bracket' | 'folder'; max_gap_s?: number; min_files?: number; same_camera?: boolean }
interface Transformer {
  // yields the original, derived files, and sidecars of the file: { path, role: 'sidecar' } (Sidecar outputs)
  // files: one file; for a type with `groups`, one group of files in capture order (Groups)
  transform(files: MediaFile[], ctx: ExportContext): AsyncIterable<MediaFile | { path: string; role: 'sidecar' }>;
}

interface NotifierType<C extends z.ZodType = z.ZodType> {
  pluginKind: 'notifier';
  typeId: string;
  displayName: string;
  config: C;
  create(instanceId: string, config: z.infer<C>): Notifier;
}
interface Notifier {
  validate(): Promise<string[]>;
  test(): Promise<TestResult>;
  send(msg: NotifyMessage): Promise<void>;
}

interface SourceType<C extends z.ZodType = z.ZodType> {
  pluginKind: 'source';
  typeId: string;
  displayName: string;
  config: C;
  capabilities: SourceCapabilities;
  create(instanceId: string, config: z.infer<C>, deps: SourceDeps): Source;
  validate?(config: z.infer<C>, settings: AppSettings, context?: { enabled: boolean }): Problems | Promise<Problems>;
}
type Problems = Array<{ path: string; message: string }>;
interface SourceCapabilities {
  mounts: boolean;        // AIM mounts and unmounts its cards
  camera: boolean;        // one job at a time; the camera is released after every job
  cameraFolders: boolean; // the card has to hold a known camera folder while Only camera folders is on
  removable: boolean;     // a finished card reads "Safe to remove", with Unmount
}
interface SourceDeps { run: SourceRunner; log(line: string): void }   // run: execFile, never a shell
interface Source {
  kind: string;          // the type id
  poll(): Promise<DeviceInfo[]>;
  open(dev: DeviceInfo): Promise<SourceSession>;
  cleanup?(log: (line: string) => void): Promise<void>;   // start-up, with `mounts`
  forceUnmount?(id: string): Promise<void>;               // a card left mid-job, with `mounts`
  eject?(id: string): Promise<EjectResult>;               // Unmount: ask the OS to eject the card's volume
}
type EjectResult =
  | { ejected: true }
  | { ejected: false; reason: 'in_use' | 'unsupported'; message: string };
interface DeviceInfo {
  id: string;            // the volume id: unique among every connected card
  sourceKind: string;    // your type id
  sourceInstance: string; // the instance id `create()` was given
  label?: string; vendor?: string; model?: string; fstype?: string; size?: number;
  // …and, for the built-ins, devPath, port, uuid, busy, settling, revision
}
interface SourceSession {
  volumeId: string;
  root?: string;         // set when files are read in place
  hasCameraFolders(): Promise<boolean>;  // asked only when `capabilities.cameraFolders`
  list(signal?: AbortSignal): AsyncIterable<SourceFile>;  // { relpath, size, mtime }, '/'-separated, relative to the card; the signal is the job's cancel, which a source may ignore (a camera's listing honours it)
  materialize(f: SourceFile, workDir: string): Promise<string>;  // a local path to read it from
  // Optional: every file at once, for a source that downloads in batches (a camera). Results may come in any order, and the next batch starts only when the caller asks for more.
  // `signal` is the job's cancel and also ends the batch that is running; `note` is a line the session may ask the job log to show while it works (a camera that answers busy says so once). A session may ignore both.
  materializeMany?(files: SourceFile[], workDir: string, signal?: AbortSignal, note?: (line: string) => void): AsyncIterable<Materialized>;
  close(): Promise<void>;
}

interface MediaFile {
  path: string;          // where to read the file now
  sourcePath?: string;   // where it was read from before an exporter moved `path`: the card, or the
                         // camera download; a sidecar is looked for beside `path` under the name an earlier
                         // exporter gave it, then at its own relpath beside this
  relpath: string;       // its path on the card, '/'-separated: 'DCIM/100MSDCF/DSC00001.JPG'
  size: number;          // bytes
  mtime: number;         // epoch milliseconds
  taken_at?: string;     // the EXIF capture time as the camera wrote it, with no zone
  taken?: WallClock;     // the same, as parts
  camera?: string;
  make?: string;
  kind: 'photo' | 'video' | 'audio';  // by extension: wav bwf flac mp3 m4a are audio
  checksum?: string;     // XXH3-128 hex, once an earlier exporter has hashed the file
  sha1?: string;
  fileRowId: number;     // the file's row in the job
  sidecars?: string[];   // relpaths of the files that belong to it: .xmp, .wav, a camera's XML, THM, SRT or
                         // proxy; they may be in another folder of the card (P2 CLIP, Sony SUB)
  cameraProxy?: string;  // the one of `sidecars` the camera made as a low-resolution copy of this clip
  support?: true;        // a file of the card that is neither media nor a sidecar (MEDIAPRO.XML, LASTCLIP.TXT):
                         // only an exporter whose config has `copy_all_files: true` is ever given one
  derivedSidecars?: string[]; // sidecars a transform made for it (absolute paths in the work dir); every exporter that
                         // copies files copies them beside it under its stem, whatever its `sidecars` option says
  replacedSidecars?: string[]; // card sidecars the stage took out of `sidecars` because a transform's sidecar took their name
                         // (they are not copied; a clip linked into place keeps its drop-folder names while one is owed)
  derivedFrom?: string;  // a derived file's source relpath
  variant?: string;      // a derived file's variant, such as 'proxy'
  locationRemoved?: true; // set by a transform whose copy has no place (the share copy with Remove location or Remove
                         // all metadata): the metadata stamp does not geotag such a file from a GPX track. A transform
                         // that copies a file with `{ ...file }` keeps it
}
interface FileResult {
  file: MediaFile;
  status: 'done' | 'skipped' | 'failed';
  location?: string;     // where it went: a path, an asset id, a remote path
  verified?: boolean;
  error?: string;
    sidecars?: readonly string[]; // the relpaths (from file.sidecars) this exporter itself placed in this run
  sidecarAt?: Readonly<Record<string, { location: string; xxh128?: string }>>; // for each relpath in sidecars: where it was placed, and the XXH3-128 it was written with when known
  aborted?: true;        // set on a failed result that is the job's cancel ending the file (ctx.signal aborted), not the destination's failure: the importer leaves such a file unreported, so it ends cancelled; a failed result without it is recorded even after a cancel
}
interface TestResult {
  ok: boolean;
  message: string;
  warning?: string;
  options?: Record<string, Array<{ value: string; label: string }>>; // lists for the form, see Settings forms
}

interface ExportContext {
  jobId: number;
  volume: { id: string; label?: string; nickname?: string };
  workDir: string;       // /config/work/<job id>
  bytesTotal: number;
  wantSha1: boolean;
  cancelled(): boolean;
  signal?: AbortSignal;  // aborts when the job is cancelled or AIM stops in order; AIM always sets it, a context you build yourself may omit it
  hardSignal?: AbortSignal; // aborts only on a hard end (a person's cancel, a pulled card, Quit now), not on an orderly stop; absent: every cancel is hard
  progress(bytes: number, currentFile?: string): void;
  log(level: 'info' | 'warn' | 'error', line: string): void;
  render(template: string, file: MediaFile): string;
  tokenContext(file: MediaFile): TokenContext;
  earlierResults(file: MediaFile): readonly EarlierResult[]; // what the instances before this one reported for it
  sameShot?: readonly MediaFile[]; // a single-file transform's call only: the job's other originals of the file's shot
  source?: { kind: 'drop'; after_import: 'keep' | 'move' | 'delete'; only?: readonly MediaKind[]; derived?: ReadonlySet<number> }; // set for a drop folder card only: where its files come from
  tz?: string;
  host: string;          // the machine's host name
  appVersion: string;    // AIM's version ("dev" when the worker has none)
}
interface EarlierResult { exporter_id: string; status: 'done' | 'skipped' | 'failed'; location?: string; verified?: boolean; error?: string }

interface NotifyMessage {
  event: NotifyEvent;    // { name, at, job?, volume?, message? }
  title: string;
  body: string;
  url?: string;
  priority: 'default' | 'high';
}
```

### Every type

- `typeId` is stored in each instance's `type`, so keep it stable. `displayName` is what the
  Settings type picker shows.
- `config` is checked when Settings are saved, and parsed, with its defaults, before `create()` gets
  it.
- AIM calls `create()` whenever it needs an instance: for each job (exporters and transforms), for
  each message (notifiers) and for each press of a Test button. Keep no state that matters between
  calls.
- An instance in the settings document is `{ id, type, name, enabled, order, config }`. A transform
  instance adds `apply_to` and `keep_original`; a notifier instance adds `events`, `title` and `body`
  in place of `order`; a source instance is `{ id, type, name, enabled, config }`, with no `order`
  (sources are not a pipeline). Instance ids are unique across all four lists.

### Settings forms

The Settings form for an instance is generated from the input JSON Schema of `config`
(`z.toJSONSchema`):

- A field's label is its `title` (`.meta({ title: '…' })`), else its key in words. Its
  `description` is the help text under it.
- A field shows its `.default(…)` until it is set, and an emptied text or number field goes back to
  it.
- `.meta({ secret: true })` on a string makes a password input. The API answers `••••` and the last
  four characters, and saving that masked value keeps the stored secret.
- `.meta({ omit_from_file: true })` on a string marks a field that works as a password without being one: a webhook's link, which
  carries its token in the address, or a topic name that is the only access control of a public server. A settings file saved
  without passwords and keys leaves the field out (as it does a `secret` one), the Save window lists it, and loading such a file
  asks for it in the box it shows for keys. Unlike `secret` the mark changes nothing else: the Settings page shows the field and
  stores it as it does any other, in a plain input. The built-in Webhook exporter's **URL**, the Webhook notifier's **URL** and
  ntfy's **Topic** carry it. Mark a field of your own when an address or a name in it would let someone use a service.
- `.meta({ widget: 'dir' })` adds a directory picker over `AIM_ALLOWED_ROOTS`. In a browser it is the web's own folder list (a **Browse** button). In the desktop apps (Windows and Linux) it is the text input and a **Choose…** button that opens the system's folder dialog at the field's current value, and the web's folder list is not shown. In both the typed value still works.
  The widget is a hint for the page only. A field that also takes something that is not a folder, such as restic's **Repository** (a folder, or an `s3:`, `b2:`, `rest:` or `rclone:` address), keeps taking it: the value is saved as typed, the plugin's own check judges it, and no folder check of the page applies to it. **Browse** on a value that is a URL (anything that starts with a scheme and a colon, two letters or more: `s3:bucket`, `rest:https://host/`; `C:\` is not one) opens the allowed roots and leaves the typed value as it is until a folder is clicked, with no error. **Choose…** starts its dialog at the field's value only when that is a plain local absolute path (a drive letter and a separator on Windows, a path with one leading `/` on Linux); a network path (`\\nas\share`), a URL or a relative path is dropped as the starting place and the dialog opens where the system puts it, and the user may still choose a network folder in it.
- `.meta({ widget: 'file', extension: '.cube' })` is a file path. In the desktop apps (Windows and Linux) it is the text input and a **Choose…** button that opens the system's file dialog, named "LUT files" and showing `*.cube`, at the field's value (with the same rule for the starting place as a folder field). The page names the extension; the app has a fixed list of kinds of file it can open a dialog for, and today that list is one, `.cube` (with or without the dot, in any case), so a field that declares another extension is a plain text input in the app too. In a browser the field is a plain text input and the path is typed, as it was before the widget existed. The field's own checks (the video transform's LUT must be a `.cube` file under an allowed root) are not changed by the widget.
- `.meta({ options: 'rclone/remotes' })` makes a select filled with the remotes in `rclone.conf`.
- `.meta({ options: 'test:<key>' })` makes a select filled from the instance's last Test: the form
  holds the `options[<key>]` list of the most recent `TestResult` that had one, each entry's `value`
  is what the config stores and its `label` what the select shows. Until a Test has answered with
  the list (or when it is empty) the field is a text input holding the stored value, with the field's
  `description` as help (the media-server exporter's says "Press Test to load the list"). A later
  Test that fails without a list leaves the last one in place, and a stored value the list does not
  hold stays offered. Only exporter instances have a Test button here, so the form is for exporters.
  The built-in `media_server` type's `library` is such a field: its `test()` lists the server's
  libraries as `options: { libraries: [{ value: '<id>', label: '<name>' }] }`.
- An enum is a select, a boolean a checkbox, a number or integer a number input, a string a text
  input, an array of strings one entry per line, and a nested object a group of fields. Anything else
  shows as read-only JSON. The built-in camera source's `network_cameras` is such an array
  (`z.array(z.string())`, one address per line); a value saved earlier as comma- or line-separated
  text still parses to the same list, which a preprocess on the field does. The camera source also
  has `reprobe_s`, an integer (60 to 3600, default 300) shown as a number input.

### Exporters

- `takes` names the kinds your type receives: `photo`, `video`, `audio`. Without it, the importer hands
  your instances photos and videos only, so a drop-in written before audio recorders existed never
  sees a `.wav`. Declare `audio` to receive it. The importer never hands an instance a kind its type
  does not take and owes no result for it. A file that no instance of the job takes is listed as
  `skipped` with the reason `not_taken`: it is counted, never a failure, and the job can still be
  `success`. Built in: Folder, rclone, Webhook (job manifest), Script, Manifest and Restic take all three kinds; Immich and Immich (CLI)
  take photos and videos. `takes` may also be a function of the instance's parsed config, which the importer
  calls for each instance (one that throws, or answers no list, takes photos and videos): the Media server
  type takes videos, and photos too when its `photos` is on. A kind the config leaves out is
  `skipped` as `not_taken` unless another instance takes it.
- `hint` on the type is optional: one sentence Settings shows as small help text under each instance's
  name, for what the config form cannot say. The built-in Manifest type uses it to ask for a place last in the
  order. It reaches the page as `hint` in `GET /plugins`.
- `validate(config, settings)` on the type is optional and runs when Settings are saved, once the
  config has passed its schema: it returns `{ path, message }` problems, `path` relative to the
  config (the Script exporter refuses a script outside `/config/scripts` there, at `script`, and the
  Manifest exporter a folder outside `AIM_ALLOWED_ROOTS`, at `root`). It
  is the same hook transforms and sources have, and may be async. The instance's own `validate()`
  still runs at job start. The hook's third argument, `context`, says whether the instance is switched
  on (`{ enabled: boolean }`); it is absent when the caller does not know, and a hook written with two
  parameters keeps working. A check that looks for a folder or file on this machine should skip that look
  while `enabled` is false: a switched-off instance is saved even when its folder or file is missing, and
  the check runs when it is switched on. Checks of a value's shape stay the same either way.
- An exporter instance gets one `export(files, ctx)` call per job, with the job's files (on a
  retry, only the ones it failed) and the files transforms derived from them. Instances run one
  after another, in their `order`.
- Every exporter instance's `validate()` runs before the first file is copied, not when Settings are
  saved (the type's `validate` hook above is the save-time check). An instance that runs after another is validated again at its turn, since the first may
  have filled a shared disk. `validate()` can therefore run twice per job.
- `validate()` returns problems as strings. Any problem, or a throw from `validate()` or `create()`,
  skips the instance for this job and fails its files with the problems joined by `; `. The other
  instances still run; when none can, the job fails at once.
- Yield one `FileResult` per file as each finishes. A per-file problem is a `failed` result with an
  `error`, never a throw. A failed result whose `error` starts with `read error: ` blames the source
  (the card), not the destination.
- A throw from `export()` stops the instance. The job log says
  `Exporter "<name>" (<id>) stopped: Exporter error: <error>`, and every file it had not reported
  fails with `Exporter error: <error>`. Returning without reporting a file fails it with
  `No result from exporter`.
- A file already at the destination is `skipped`, with its `location`. A second export of the same
  files must skip every one.
- `afterJob(ctx, results)` is optional. AIM calls it once per job, after `export()` ended and every
  result is recorded, with every `FileResult` the exporter reported (including `failed` and
  `skipped` ones). Use it for something that describes the whole job; the built-in Folder exporter
  writes its ASC MHL generation there and the Media server exporter asks its server to rescan. It is not called for a cancelled job, nor for an instance
  that took no file of the job. A throw is a warning in the job log
  (`Exporter "<name>" (<id>) could not finish the job: <error>`) and never fails the job or its
  files. `ctx.host` and `ctx.appVersion` are there for what it signs.
- Check `ctx.cancelled()` between files, and stop yielding once it is true. **An orderly stop (Quit AIM, a container stop) turns `cancelled()` on too, and since `1.19.25` it waits for the exporters to finish the files they have in hand: an exporter that never checks `ctx.cancelled()` makes the stop wait for its whole export** (a stop has no time limit of its own while an exporter is sending a file, and ends after 30 seconds with none; the person's way out is Quit now, and the image's `stop_grace_period`). To let the file in flight land on an orderly stop, and still end at once on a person's cancel, watch `ctx.hardSignal` for what you have in flight and `ctx.cancelled()` for what you have yet to start; AIM's own Folder, Immich (HTTP) and rclone exporters do so. **What a stop waits for is what an exporter reports:** a file counts as in flight from the exporter's first `ctx.progress(bytes, relpath)` report for it until it reports the file's result, and a stop in which no exporter reports any file for 30 seconds is ended by the worker, the job failed `interrupted`. So a drop-in that sends a long file should report as it goes (whole numbers of bytes; the worker floors and clamps what it is given), and one that reports no file at all for 30 seconds during a stop is ended. A file you were given
    but did not report then ends `cancelled`, and an abort error reported after the cancel is not
  counted as a failure. A result you yield after the cancel is dropped by the importer only when it carries `aborted: true`.
- Report bytes with `ctx.progress(bytes, relpath)` as they move: each call adds `bytes` to the
  exporter's total. `ctx.bytesTotal` is the total of the files it was given.
- Treat the files you are given as read-only. An exporter that reports a copy rather than the file
  object it was given must keep the file's `relpath` and `variant`: AIM matches each result to its
  file by them. A result for a file it was not given is logged and dropped.
- `producesLocalCopy: true` means the exporter leaves a complete local copy of each file. The
  exporters after it then read that copy: the `path` of the file in each result that did not fail.
  The job's phase shows `copying` rather than `uploading`.
- `wantSha1` on the context asks the built-in Folder exporter to compute SHA-1 as it copies, for an
  Immich exporter after it. It is on for any job with an enabled instance whose type declares
  `wantsSha1: true`. Built in, Immich, Webhook, Script and Manifest declare it (they read `file.sha1`, and the job
  manifest lists it as `hashes.sha1`); Restic, rclone, Immich (CLI) and the Media server do not, and
  whether a type makes a local copy has no part in it. A drop-in exporter that reads `file.sha1`
  declares `wantsSha1: true`; one that does not declare it may be given a file with no `sha1`, and
  hashes the file itself when it needs one (Immich does when no earlier exporter left it).
- `keepsBytes: true`: declare it if an instance of your type stores the file's bytes somewhere you can restore them from (a
  copy, an upload, a snapshot). A type that only reports on the job (a webhook, a script, a manifest) leaves it out. Undeclared
  means no: files only your type handled stay in the drop folder, because a drop folder's After import step takes a file only
  once every enabled instance of the card that keeps bytes and takes its kind has it. Built in, Folder, Media server, rclone,
  Restic, Immich and Immich (CLI) declare it.
- `placesSidecar(config, relpath)`: declare it if your type copies the card's sidecars next to the clip (the `relpath`s in
  `file.sidecars`), and return whether THIS instance, by its config, copies THIS one (the Folder returns false for an optional
  sidecar when its Sidecars option and "Copy every file of the card" are both off). A type that does not declare it never counts for sidecars: a sidecar that no enabled destination places moves with its clip
  under After import `move` and stays under `delete`.
- `FileResult.sidecars`: an exporter that copies the card's sidecars lists, in each result, the relpaths (from `file.sidecars`)
  it actually placed; list only what this run copied (not one it declined, could not copy, or found already there). A type
  that places none omits the field. After import deletes or moves a sidecar only when every instance that keeps bytes and
    places it listed it.
- `FileResult.sidecarAt` gives, for each relpath in `sidecars`, where the exporter placed it and the XXH3-128 it was written
  with when known. A Folder-like exporter should report it: the After import step looks at the file again before it takes the
  sidecar from the drop folder, and refuses a record without a location. For a drop-in exporter a sidecar record without a
  location is not trusted (its sidecar and clip stay).
- `placeSidecarBeside(config, request)` places one card sidecar for a clip whose copy the instance recorded: `request.clip` has
  the clip's card `relpath`, its `kind` and the `location` the instance reported for its copy; `request.sidecar` has the
  drop-folder `path`, the `relpath`, `size` and `mtime`; `request.signal` is the job's and `request.log` writes to the job log.
  It must put the sidecar where the instance's own export would, never over an existing name, and resolve with
  `{ location, xxh128? }` or reject with the reason. Declare it when you declare `placesSidecar`; without it the After import
  step cannot copy a sidecar a clip imported earlier never had, and keeps that clip and its sidecars in the drop folder.
- The After import step recognises a drop-in's destination by a hash of its type and its non-secret config, using the `secret`
  marking of its config schema: changing a secret field keeps the earlier records, changing any other setting does not. A record
  from a drop-in exporter made before v1.17.1 has no identity and is not trusted.
- An exporter that sends the derived `.xmp` of a transform itself, though it copies no sidecar files
  (Immich does, as the asset's `sidecarData`), declares `sendsDerivedXmp: true`; the importer then
  counts that sidecar once in the job's bytes and in the free-space check.
- `ctx.earlierResults(file)` answers what the instances that ran before this one in the job
  reported for `file`: `{ exporter_id, status, location?, verified?, error? }`, in the order they ran
  (empty for the first instance, and never this instance's own). In a Retry the list starts with what the jobs it retries landed
  for the file, oldest job first (an instance that answered the same location in two jobs of the chain is listed once), then this job's earlier instances; the variant prefix is stripped from those locations. A derived file has its own, apart
  from its source's, with the variant left off the `location`. Ask with the very `MediaFile` object
  `export()` was given (the match is by identity), not a copy of it. An exporter that describes where the
  job's files went reads them: the Webhook, Script and Manifest exporters list them in the job manifest, so
  put such an instance last in the order. A test context from `makeTestContext()` answers `[]`
  unless you pass `earlierResults` (a function of the file, or a Map by `fileRowId`).
- `ctx.sameShot` (a transform that takes single files; absent on a group call and on a context you build yourself) lists the job's
  other ORIGINAL files that share the file's folder and name, in the job's order: the RAW of a camera JPEG, the JPEG of a RAW, a
  Live Photo's clip. It is empty when the file has no twin, and a derived file gets the originals of its ROOT original's shot: `derivedFrom` followed through the
  derived files in between to the first original, whatever name the plugin gave any of them. The root itself is never among them
  (no file is its own twin). When two derived files of one job share a relpath, the lookup follows the one derived first (an
  original wins over a derived file with the same relpath), so only in that case can the list name another shot's files. They are
  copies: changing them changes nothing. A transform that wants the best metadata of a shot reads the
  twin's file from it (AIM's own metadata stamp copies a RAW's tags into the JPEG's sidecar this way). To test such a
  transform, call it with `{ ...makeTestContext(), sameShot: [...] }`.
- `ctx.source` is set by AIM for the files of a drop folder card and absent for every other source (and on a context you build
  yourself): `{ kind: 'drop', after_import, only, derived }`, the card's effective "After import" (its own rule, else the drop folder's setting)
  and `only`, the media kinds this instance is the ONLY enabled destination of on the card (no other enabled instance
  takes them, whatever its type and whether or not the job runs it), and `derived`, the `fileRowId`s of the job's rows that have
  derived files still to export (a proxy, a preview, a conversion). It is a hint for an exporter that makes a local copy. With `move` or `delete` AIM takes the original out of the drop folder
  once the job has landed it, so an exporter may put the file in place WITHOUT copying it, but only when `source.only` includes
  the file's kind (another destination that fails for the file would leave a Retry without the original),
  `file.path === file.sourcePath` (no earlier instance made a copy) and both sit on one device (`stat().dev`). Do it so that a
  crash leaves either the original or the finished file, never a partial file under the final name: hard-link the original to a hidden `.part` beside the destination (any link error means copy instead),
  check it is still the size and mtime the job read (`file.size`, `file.mtime`), hash and verify the link, give it the final name,
  and remove the original's name LAST, after everything else of the file's export succeeded (a name that cannot be removed leaves
  the file done and the original for the after-import step). Do not link a file whose `fileRowId` is in `source.derived`, and do
  not remove its name: copy it. A derived file that fails is made again from the original by a Retry, and a link would share one
  inode with the name that stays until the After import step, so a rewrite of the drop file in place would change your copy. If a
  name you linked from stays for any other reason, copy the destination over its link. The Folder exporter does all this; one that ignores the field copies,
  which is always correct.
- `ctx.log(level, line)` writes to the job log.
- `ctx.render(template, file)` renders a layout template with the same tokens as the Folder exporter
  (`{YYYY}/{date}/{filename}`), and `ctx.tokenContext(file)` gives the values behind them.
- `ExportContext.tz` is the IANA name in the worker's `TZ`, or undefined when `TZ` is unset, which
  means the process zone.
- A file's `taken` and `taken_at` are the capture clock with no zone.
  `tokenContext(file).imported` is the job's start as a clock time in `tz`.
- An exporter whose destination wants an instant (as Immich's `fileCreatedAt` does) reads those in
  `tz`. `mtime` is already an instant, in epoch milliseconds.
- Templates need nothing from `tz`: `render()` shows capture times as written, and a date taken from the
  file's modified time, a QuickTime video's capture time and the import date in `tz`.

### Transforms

A transform instance runs on the files its `apply_to` takes: `kinds` (`photo`, `video`, `audio`; a new instance has the first two) and,
when it lists any, `extensions`. Instances run in their order, and a later one also takes the files
an earlier one derived.

- The stage calls `transform([file], ctx)` once per file, with a one-element array. A type that declares `groups`
  is called once per group of files instead (see "Groups" below).
- The file object a transform receives is a deep copy. Changing it changes nothing; derive new
  files and yield them.
- Yielding a file with the input's `relpath` and `path` means "the original". The stage keeps or
  drops it by the instance's `keep_original`; the plugin does not.
- Any other yielded file is a derived file. It needs a `path`.
- A transform can also yield a sidecar of the file it was given: `{ path, role: 'sidecar' }` (see
  "Sidecar outputs" below). It is not a derived file.
- A derived file keeps its own `size`, read from disk, and its kind follows its own extension.
- It has no `sidecars`, `derivedSidecars`, `cameraProxy`, `sourcePath`, `checksum` or `sha1`, even when
  the plugin copied them from its source.
- `derivedFrom` defaults to the source's `relpath`.
- A derived file without a `relpath`, or with the source's, gets the source's `relpath` with the
  derived file's extension. With the same extension in any case, it is the source's `relpath`.
- `variant` is lower-cased and must match `[a-z0-9_-]+`. A derived file without one gets the
  instance id, lower-cased with every run of other characters turned into `-`, and the job log
  says so once.
- A `variant` outside that set fails the source file, `invalid variant "<variant>"`.
- `ctx.workDir` exists only for camera imports, where it holds the downloaded files and their
  sidecars. A transform that needs temporary files creates it. It is removed when the job ends.
- `ctx.signal` is an `AbortSignal` that aborts when the job is cancelled or AIM stops in order, and `ctx.hardSignal` aborts only when the job is cancelled hard (a person's cancel, a pulled card, Quit now; absent when the context is built without one, where every cancel is hard). Pass `signal` to a child process or a request that may end at once on any stop, and `hardSignal` to one that should be allowed to land on an orderly stop; `ctx.cancelled()` always answers too, and a context you
  build yourself in a test may have no `signal`. A transform that starts a tool should stop it on a
  cancel and may throw: a throw after the job was cancelled is not counted as a failure. Remove a
  half-written output yourself.
- `ctx.progress(bytes, currentFile)` counts the stage's input while the job is `transforming`. Report
  byte deltas proportional to the size of the source you work on as the work advances (half the clip
  encoded, half its size reported), so the total never passes the source's size. The job's progress
  bar, rate and ETA follow from it; the exporters' own totals take over when the stage ends.
- `validate(config, settings)` is optional, as for a source type (see Sources): it runs when Settings
  are saved, after the config passed its schema, with the whole settings document, and may be
  `async`. It returns `{ path, message }` problems, `path` relative to the config. A built-in
  transform uses it to refuse a path option (a LUT file, a GPX folder) outside `AIM_ALLOWED_ROOTS`. As
  for an exporter, a third argument `{ enabled: boolean }` says whether the instance is switched on: the
  built-in transforms leave a missing GPX folder or LUT file unreported while it is off and report it
  when it is switched on.
- A transform that throws fails that file only. The original goes on to the exporters unchanged,
  and the job ends `partial` at best.
- The job log names the failure, with the variant for a derived file:
  `Transform "<name>" (<id>) failed for DCIM/…/MOV00004.MP4 (proxy): <error>`.
- A throw after the job was cancelled is not counted as a failure.
- An unknown transformer type, invalid settings or a `create()` that throws fails every file the
  instance applies to, and raises one `system.error`, `Transform "<name>" (<id>): <error>`.
- A job that is `partial` only because of transform failures has nothing to retry.
- A derived file's export results store their location as `<variant>:<location>`. A failed one
  stores `<variant>:`.
- The job's CSV export has a `variant` column, with one line per file and variant.

#### Sidecar outputs

A transform that has something to say about a file, but no new picture to make, yields a sidecar instead of a
derived file (the metadata stamp's `.xmp` is the built-in case):

```js
yield file;                                         // the original, as always
yield { path: xmpInWorkDir, role: 'sidecar' };      // a sidecar of `file`
```

- `path` is a file that exists; one that does not fails the source file (`ENOENT`). Nothing but `path` and
  `role` is read.
- The stage records the path on the real source file's `derivedSidecars`, once the transform finished the
  file without a throw: a file that failed keeps none of the sidecars it yielded. The sidecar is never
  media: it has no row of its own, no variant, no export result and no place in `keep_original`'s count, so
  with `keep_original` off and only sidecars yielded the original stays.
- A sidecar yielded for a derived file (a stamp placed after a proxy) belongs to that derived file.
- The Folder and rclone exporters copy every `derivedSidecars` entry beside the file they copy, named with the
  file's stem (`DSC04512.xmp` for `DSC04512.ARW`, whatever a layout renames it to, `_1` included), whatever
  their `sidecars` option says, and count them in the job's bytes. The Folder exporter's ASC MHL generation
  lists them and verifies them like an essential sidecar. A failed copy is a warning in the job log; the file
  is still `done`. A name a different file already holds is never overwritten, except
  that a sidecar a transform made replaces the card sidecar of the same name that the same import just copied
  there (the card's is then not counted as copied, and stays on the card with its clip). When two files of one job
  would place sidecars under one name (a RAW and a JPEG of one shot), the first keeps it and the other is
  left out with an information line.
- A sidecar replaces a card sidecar of the same name (compared without case): the stage takes that card file
  out of the source's `sidecars` and lists it in `replacedSidecars` (so an exporter that links the file into place
  knows the card's file is still owed and stays in the drop folder with its clip), so the copy set holds one file
  under that name. It also replaces a sidecar of
  that name an earlier instance made (the last wins); the file a transform is given lists the earlier ones in
  `derivedSidecars`, so a later instance can start from them.
- The Immich exporter sends a `.xmp` as the asset's `sidecarData`. Immich takes one XMP sidecar per asset;
  other kinds are not sent (said once in the job log). The Immich (CLI) exporter cannot send sidecars and says so
  once.
- Name the sidecar `<stem>.<ext>` and put it in a work-dir folder of its own, as for a derived file (the source's
  folders, its extension and its variant, `original` when it has none: a derived file of the same extension shares
  its source's relpath), so two files with one stem do not write one path.

#### Groups

A transform that needs several files at once (a timelapse, the HDR merge, the panorama and the focus stack) declares
`groups: true`, or an object of defaults (`{ by: 'sequence', min_files: 24 }`). The stage then forms groups from the files the
instance applies to and calls `transform(group, ctx)` once per group, with deep copies of the group's files in capture order.
Nothing else about the contract changes, except that you yield only the originals you used: yield the group's members you
consume, then the derived files (see "The merged file" below).

- **Which files.** Only originals take part: a file an earlier instance derived (`derivedFrom` set) never joins a group. Files are
  ordered by capture time (the wall clock the dates phase read, one-second resolution), then relpath; a file with no capture time
  goes last and joins no `sequence` or `bracket` group. A file is in at most one group. A file in no group is not transformed
  and goes on as it was.
- **The `group` settings** of an instance (every field optional, each falling back to the type's `groups` defaults, then to the
  plan's values: `sequence`, 3 files, the same camera, and 2 seconds for a type that declared `groups: true`):

  | Field | Meaning |
  | --- | --- |
  | `by: 'sequence'` | Consecutive shots whose gap to the neighbour is at most `max_gap_s`. |
  | `by: 'bracket'` | A bracketed series. The camera's own data first: the makers' bracketing tags are read with the dates (Canon's `BracketMode`, `BracketShotNumber`, `AEBBracketValue` and `FocusBracketing`, Nikon's `ExposureBracketValue`, Sony's bracketing release mode with `SequenceImageNumber` and `SequenceLength`, Fujifilm's `AutoBracketing` and `SequenceNumber`, Olympus's drive mode when its value says bracket). Where they number the shots, a series ends where the numbering starts over or reaches its size. A shot the camera marks but does not number joins the series before it while it is within `max_gap_s` (the type's gap, else 5 seconds) and, for an exposure bracket, has an offset the series lacks; the shots of a focus bracket (Canon's `FocusBracketing`) have no offset to tell them apart, so they join on time alone: the same camera, within the gap. An offset-only maker (Nikon's `ExposureBracketValue`: non-zero on the outer shots, 0 on the middle one, no mode tag) marks its outer shots by their non-zero offsets, and the zero-offset shot within the gap joins when its offset is new to the series, in either shooting order; a zero offset alone marks nothing (Canon writes `AEBBracketValue` 0 on every photo), and a stray shot taken within the gap with a compensation the bracket lacks can join it. Fractional compensations (`+1/3`, `-2/3`, `+1/2`, as exiftool prints them) are read as numbers. The files of one shot (the same folder and name, a RAW+JPEG pair) enter and leave a series together, and the first file's tags state the shot. A file with no such tags falls back to "the same second and a different exposure compensation". A focus series without a marked tag needs `by: 'sequence'`. The tag names are best effort until checked on real files of each maker. |
  | `by: 'folder'` | The files of one card folder, whatever their times. |
  | `max_gap_s` | The largest gap between neighbours, in seconds. **For `by: 'sequence'`, absent means automatic, per run:** the shots are first cut wherever two neighbours are more than 60 seconds apart, then each candidate run's gap is 1.5 times its own median interval (zero intervals, several shots in one second, are left out), so a card of ordinary shots does not set the pace of a sequence on it, and a candidate under `min_files` dissolves. Limits: a sequence with an interval above 60 seconds needs the gap set by hand, and a burst of ordinary shots at a steady cadence for `min_files` frames or more still forms a run (set the gap, or enable the instance for the cards that need it). A type whose `groups` is an object that names no gap is automatic; one with `groups: true` starts from 2 seconds. For `by: 'bracket'` an absent gap is the type's gap, else 5 seconds, and it applies only between marked shots the camera does not number (numbered shots follow the camera's numbering); `by: 'folder'` has no gap. |
  | `min_files` | A group of fewer files dissolves and its files pass through (at least 2). It counts files: in a bracket group a RAW+JPEG pair is one shot but two files (a three-shot RAW+JPEG bracket is six). A type with `groups: true` starts from 3, so a two-shot bracket needs `min_files: 2`. |
  | `same_camera` | On by default: shots are grouped per camera (make and model); a mix of cameras never shares a group. A camera JPEG with no make and model counts as a camera of its own, so it is split from its RAWs; turn this off to keep such a pair together. |

- **The merged file, one row, and the consumed set.** The merged file sits on the row of the group's **first** file, with that
  file's relpath as `derivedFrom`; it is named like any derived file (its `relpath`, if you give one, else the first file's with
  your file's extension) and exported with the location `<variant>:<location>`. **The members you yield back are the group's
  consumed set; a member you do not yield is left as it is** (a RAW a timelapse has no use for, a clip, a picture it cannot
  decode): the stage never drops it or marks it merged, whatever `keep_original` says. The consumed members' originals go on
  beside the merged file when `keep_original` is on. With it off, the consumed members are dropped for the merged file (the first
  one too, though its row carries the merge): the rows of those after the first end `skipped` with the reason `merged` and the
  merged file's name, which the Jobs page shows as "Merged into …". They are exported nowhere and are remembered as imported
  once the first file's row landed, so the card is not offered again. If the transform yielded no derived file for the group
  (a timelapse with too few frames), nothing is dropped.
- **Failure.** A throw fails every file of the group for that instance (one entry in the job log for each); their originals go on.
  A throw after the job was cancelled is the cancel, as ever. The job log lists each group:
  `Transform "<name>" (<id>): group of 30, DCIM/…/IMG_0001.JPG to DCIM/…/IMG_0030.JPG`.
- **The instance's group settings.** A type with `groups` is also given the instance's resolved group settings (its `group` over the
  type's defaults over AIM's: `{ by, max_gap_s?, min_files, same_camera }`) as the optional third argument of `create(instanceId, config, group)`,
  so a type can read what its instance asked for (the built-in panorama uses `min_files` as the fewest pictures its optimised project
  must hold). A `create` that takes two parameters simply ignores it.
- **Sidecar outputs** of a group call belong to the group's first file (the merged file's row).
- **Progress.** `ctx.progress(bytes, current)` counts as ever; the stage reports the group's first file when it starts the group.
  Report deltas proportional to the group's total size.
- **Settings.** The web Settings page shows the group fields for a type that has `groups` ("Group by": Consecutive shots, Bracketed shots or One card folder; "Largest gap", hidden for a folder; "Fewest files"; "Same camera only"), with the type's defaults as
  placeholders, and the gap's help and placeholder follow "Group by"; `GET /plugins` carries `groups` for it. `POST /settings/validate` validates the `group` object.
- **Testing.** Give `describeTransformer` a fixture with `groups: true` and it calls `transform(files, ctx)` once over all the
  fixture's files and expects at least one derived file ([below](#testing-a-transform-describetransformer)).

#### Built-in transforms

AIM ships ten built-in transforms: `video` (Video proxy / compatible MP4; its settings are in
[operations](operations.md#video-proxy-and-compatible-mp4)), `heif` (HEIC/HEIF to JPEG; its settings are
in [operations](operations.md#heic-and-heif-to-jpeg)), `preview-jpeg` (RAW/MPO to JPEG; in
[operations](operations.md#raw-and-mpo-to-jpeg)) and `share` (Share copy; in
[operations](operations.md#share-copy)), `metadata` (Metadata stamp; in
[operations](operations.md#metadata-stamp)) and `dng` (DNG conversion with dnglab; in
[operations](operations.md#dng-conversion)), `timelapse` (Timelapse, the first that takes groups; in
[operations](operations.md#timelapse)), `hdr` (HDR merge with `align_image_stack` and `enfuse`; it passes a focus bracket through, as that is the focus stack's; in [operations](operations.md#hdr-merge)), `panorama` (Panorama with Hugin's command-line chain and `enblend`; in [operations](operations.md#panorama)) and `focus-stack` (Focus stacking with `align_image_stack -m` and `enfuse`; it passes an exposure bracket through; in [operations](operations.md#focus-stacking)). Their code, `apps/worker/src/transforms/video.ts`,
`heif.ts`, `preview-jpeg.ts`, `share.ts`, `metadata.ts`, `dng.ts`, `timelapse.ts`, `hdr.ts`, `panorama.ts` and `focus-stack.ts`, is the model for the next. Each is off until you add an instance in Settings and keeps the originals by
default. A built-in is a
`TransformerType` listed in `BUILTIN_TRANSFORMERS` (`apps/worker/src/transforms/index.ts`), which the
worker registers as built in the way it does `BUILTIN_EXPORTERS`; Settings shows it beside the
drop-ins, marked built-in. It is written like a drop-in, and passes the same contract suite
([Testing a transform](#testing-a-transform-describetransformer)).

The built-ins run their tools (ffmpeg, dnglab, align_image_stack, enfuse and Hugin's chain; exiftool through the
worker's shared `getExiftool()`; the `heif` transform runs no program: its built-in decoder is a Node child of its own, on every system) through
`apps/worker/src/transforms/tools.ts` and `sys.ts`, never a shell. `runTool(tool, args, { ctx, … })`
stops the child when the job is cancelled (`ctx.signal`, or a poll of `ctx.cancelled()` without one),
reads ffmpeg's `-progress pipe:1` output into byte deltas for `ctx.progress`, and fails with
`<tool> exited with code N` and the tool's last 20 stderr lines, or `<tool> not found` when the
binary is missing.

### Notifiers

- `send(msg)` delivers one message and rejects on any failure. `title` and `body` arrive rendered
  from the instance's templates, and `url` is the job's page when `AIM_PUBLIC_URL` is set.
  `priority` is `high` for `job.problem`.
- The events are `job.finished`, `job.problem`, `card.detected`, `card.removable` and
  `system.error`. An instance receives only the events it lists.
- Messages go out one at a time, in the order they were raised. Each gets one attempt and up to 3
  retries, after 1, 5 and 20 seconds. An attempt still running after 10 seconds is abandoned.
- `test()` backs the Test button, which every notifier has. Send a test message and report the
  outcome as a `TestResult`, never a throw.
- `validate()` is part of the shape, but AIM does not call it yet. Check settings in the `config`
  schema.

### Sources

A source type finds the cards AIM imports from. Settings has a Sources section: one instance per
card reader, camera, folder or remote, each with its own name ("Card reader", "Studio NAS"), an
enable toggle and the form of its type's `config`. A new install has a `block` and a `ptp` instance
on Linux, a `volumes` card reader on Windows, and none on macOS; all on. An existing install's stored sources are never changed by
the platform.

What AIM does with a source's cards is declared once, as four capabilities. AIM reads these and
never the source's name:

- `mounts`: AIM mounts and unmounts the source's cards, read-only. Its `cleanup()` runs at start-up,
  to undo what a dead process left, and its `forceUnmount(id)` when a card leaves in the middle of a
  job. Both are best effort and never throw.
- `camera`: only one process can talk to a camera, so a job runs on its card alone and the card is
  released after it. A camera another program holds reads "Camera busy or locked".
- `cameraFolders`: while Only camera folders is on, the card has to hold a known camera folder
  (`DCIM`, `PRIVATE/M4ROOT`, …) or it reads "No camera folders", and only those folders are
  scanned. `hasCameraFolders()` is asked only of a source with this capability. Without it the
  whole card is scanned.
- `removable`: a finished card reads "Safe to remove", offers Unmount and sends `card.removable`.
  Without it a finished card reads "Imported", and Unmount is refused. A source that also has `eject` (below)
  reads "Imported" until the card is ejected, whatever it declares.

The rules:

- `poll()` runs every `poll_interval_s` and returns every card the instance can see now. Cards that
  stop appearing are treated as pulled. Keep it quick: it shares the poll with the other sources.
  A throw from `poll()` raises one `system.error` per failing streak, `Source "<name>" (<type>)
  failed to poll: <error>`, keeps the cards it reported before and stops no other source. A poll
  that fails after AIM's own program files have gone (an AppImage closed under it, as Game Mode
  does) is written to the log only.
- `create()` runs once per instance and again only when the instance's type or settings change; a
  rename keeps the source. An instance whose type is unknown, whose config fails the schema, or
  whose `create()` throws raises one `system.error`, `Source "<name>" (<type>): <problem>`, and is
  left out; the others run.
- `DeviceInfo.id` is the volume id, and it has to be unique among every connected card, across
  instances. A card whose id another connected card already has is held, with a warning naming the
  other card. Build ids from something stable, and from the instance id when two instances of your
  type can see folders of the same name.
- `eject(id)` is optional, for a source whose cards the operating system mounted and AIM only
  reads (a card reader on Windows). `id` is the `DeviceInfo.id` of the card. AIM calls it from
  Unmount, and after a finished job only when "Unmount when done" is on, and never before it has
  closed the card's session: a session that will not close means no eject. Answer
  `{ ejected: true }` once the volume is ejected (its drive letter is gone, or the letter is still
  there with no media in it) and the card reads "Ejected — safe to remove". Its row then stays,
  although the volume has left the poll, until the same key reports media again (a new plug) or 24
  hours have passed, or a listing has the same card id under another key; it starts no job and offers no Unmount, and a restart of the worker forgets
  it. Answer `{ ejected: false, reason: 'in_use', message }` when the system refused because
  another program has the volume open: the card keeps its state and shows `message`, and is not
  marked safe. `reason: 'unsupported'` says the volume cannot be ejected, and AIM then treats the
  card like one of a source without `eject`: the session is closed and the card reads "Unmounted".
  A throw counts as `in_use`, with the message `Windows could not eject this card: another program is using it` (`EJECT_IN_USE_MESSAGE`
  in `@aim/core/plugins`). An `eject` that has not answered in 15 seconds reads `Windows did not finish ejecting this card in time. Try again in a moment.` (`EJECT_TIMEOUT_MESSAGE`; not "in use", because the system may still be at it): its late answer is ignored, and a second Unmount of that card answers 409 `The last eject of this card has not answered yet. Try again in a moment.` until your promise settles, for at most 30 seconds and not past the card's unplug, so an `eject` that never settles holds the block for 30 seconds. A session that does not close within 15 seconds inside an Unmount answers a 409 `The card could not be released in time. Try again in a moment.` and your `eject` is not called. Ask for the one volume only, never for the device behind it.
  A source without `eject` behaves as before. While an `eject` runs the card is busy: a second Unmount, an Import and a Retry of its jobs
  answer 409 `Unmount in progress`, so `eject` is not called twice for one card.
  - **Answer `unsupported` only for a card that can never be ejected.** An eject you could not confirm now (your helper is down, no
    answer in time, the slot changed) is `in_use`, with a message that says what to do; `unsupported` makes AIM call the card "Unmounted"
    and announce it safe to remove. The built-in Windows card reader never answers `unsupported`: a volume stays mounted until Windows ejects it.
  - **Settle every call.** An `eject` that you start must settle or reject at some point, because the card cannot be ejected again until it does (the built-in Windows source gives its helper call a client timeout of at least 3 seconds under the 15). The rule about listing the volume after an eject is the next bullet.
  - **Do not list the volume again until it has media again.** After you answer `{ ejected: true }`, the next `poll()` must not list that
    volume (its letter is gone, or the slot has no media). A listing at the card's key, or of its id under another key, is a new plug and
    brings the card back as a waiting card: with Auto-import on that is a new job, and with "Unmount when done" on an eject, a relist and
    a job again, round and round. AIM keys a card by its `devPath`, else its `port`, else the instance and the id; keep the key the same for one plug (the built-in reader
    sets `devPath` to the drive root), so that a different card in the same slot is a new plug. A listing that AIM began before your `eject` answered is ignored; one it
    began after is not.
- Files are read in place when the session has a `root`, or through `materialize`, which returns a
  local path (copy the file into `workDir` first when it is not local). AIM never writes to a card,
  and a source must not either.
- **A source plugin never gets the After import step** (v1.18.1). Only the built-in drop folder moves or deletes files after an import: AIM runs the step only for a
  source whose settings entry is the built-in drop folder's, and removes the drop folder's `flow`, `start` and `stop` from the entry of every type that is not built in, yours
  included. A `Source` object that defines `afterImport` and `afterImportFor` is not asked, whatever a card's rules say; a stored `move` or `delete` on one of your
  cards is ignored with one warning line in the job log, and its files stay. What that takes from an author is only the step and the hint that went with it: your
  exporters no longer receive `ctx.source` (`{ kind: 'drop', after_import, … }`) for your cards, so a Folder-like exporter does not link a card's original into place
  for them (an earlier release would have told such a source's exporters that, although no step ever ran for it). Nothing else changes for a source. The scan
  also treats a `System Volume Information`, `$RECYCLE.BIN` or `RECYCLER` folder at the top of your source's root as hidden: where the scan lists it (a card or camera read whole, because Only camera folders is off or it has no camera folder), its files get an `ignored` / `hidden` row; they are never read, and on a card or camera read for its camera folders they lie outside those folders and get no row.
- A source that has something to plug in (`mounts`, `camera` or `removable`) names the hardware in
  `vendor` and `model`, and Dashboard shows those. For any other source the Dashboard row shows the
  instance's name ("Studio NAS"), so `vendor` and `model` can stay empty.
- `validate(config, settings, context)` is optional. It runs when Settings are saved, after the config has
  passed its schema. `settings` is the whole settings document being saved (`exporters`, `sources`,
  …), so a type can check its config against the rest. `context` is `{ enabled: boolean }`, whether the
  instance is switched on, as for an exporter (a check of two parameters never sees it). It returns problems as `{ path, message }` with `path` relative to the config
  (`dir`, or `''` for the whole config); Settings shows them under the field. The built-in `drop`
  type uses it to refuse a folder that overlaps a folder exporter's root. It may be an `async`
  function: AIM awaits it. A throw or a rejection, or an answer that is not a list of such problems,
  is reported as `Could not be checked: <reason>`.
- A source cannot start background work of its own: a drop-in's `start()` and `stop()` are never
  called. Do your work in `poll()` and the session.
- `AIM_FAKE_DEVICES` (fake cards under a directory, for development and tests) and `AIM_PTP=1`
  replace the stored source instances, and `AIM_DROP_DIR` adds a drop folder beside them. A drop-in
  source is replaced like the rest when `AIM_FAKE_DEVICES` is set.
- Saving Settings applies from the next poll. A source switched off or removed while a job reads
  its card fails that job with "Device removed", as a pulled card does.

## Examples

These load as drop-ins as they are. Each depends only on Node and `zod`.

A source that treats each folder inside a directory as a card, reading the files where they are. A
drop-in cannot import `@aim/core`, so it writes the `SourceSession` itself:

```js
// /config/plugins/folder-cards.mjs
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

async function* walk(root, rel = '') {
  for (const name of (await readdir(path.join(root, rel))).sort()) {
    const relpath = rel === '' ? name : `${rel}/${name}`;
    const info = await lstat(path.join(root, relpath));
    if (info.isDirectory()) yield* walk(root, relpath);
    else if (info.isFile()) yield { relpath, size: info.size, mtime: Math.round(info.mtimeMs) };
  }
}

async function bytesIn(folder) {
  let total = 0;
  for await (const file of walk(folder)) total += file.size;
  return total;
}

export default {
  pluginKind: 'source',
  typeId: 'folder-cards',
  displayName: 'Folder of cards',
  config: z.object({
    dir: z.string().min(1).meta({ widget: 'dir', title: 'Folder', description: 'Each folder inside it is one card.' }),
  }),
  // A watched folder: nothing to mount, not a camera, scanned whole, nothing to remove.
  capabilities: { mounts: false, camera: false, cameraFolders: false, removable: false },
  create: (instanceId, config, deps) => ({
    kind: 'folder-cards',
    async poll() {
      let entries;
      try {
        entries = await readdir(config.dir, { withFileTypes: true });
      } catch (e) {
        if (e.code === 'ENOENT') return []; // not created yet
        throw e; // one system.error for the streak
      }
      const cards = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        cards.push({
          id: `${instanceId}-${entry.name}`,
          sourceKind: 'folder-cards',
          sourceInstance: instanceId,
          label: entry.name,
          fstype: 'dir',
          size: await bytesIn(path.join(config.dir, entry.name)),
        });
      }
      return cards;
    },
    async open(dev) {
      const root = path.join(config.dir, dev.label);
      deps.log(`folder-cards: opening ${root}`);
      return {
        volumeId: dev.id,
        root,
        hasCameraFolders: async () => true, // never asked: `cameraFolders` is false
        list: () => walk(root),
        materialize: async (file) => path.join(root, ...file.relpath.split('/')),
        close: async () => {},
      };
    },
  }),
};
```

An exporter that copies each file to `<root>/<relpath>`, skipping a file already there at the same
size:

```js
// /config/plugins/copy-exporter.mjs
import { copyFile, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

async function sizeOf(file) {
  try {
    return (await stat(file)).size;
  } catch {
    return undefined;
  }
}

export default {
  pluginKind: 'exporter',
  typeId: 'copy',
  displayName: 'Plain copy',
  config: z.object({
    root: z.string().min(1).meta({ widget: 'dir', description: 'Where the files go.' }),
  }),
  create: (_instanceId, { root }) => ({
    async validate() {
      return path.isAbsolute(root) ? [] : [`Root must be an absolute path: ${root}`];
    },
    async *export(files, ctx) {
      for (const file of files) {
        if (ctx.cancelled()) return;
        const location = path.join(root, ...file.relpath.split('/'));
        try {
          if ((await sizeOf(location)) === file.size) {
            yield { file, status: 'skipped', location };
            continue;
          }
          await mkdir(path.dirname(location), { recursive: true });
          await copyFile(file.path, location);
          ctx.progress(file.size, file.relpath);
          yield { file, status: 'done', location };
        } catch (e) {
          yield { file, status: 'failed', error: e instanceof Error ? e.message : String(e) };
        }
      }
    },
  }),
};
```

A transform that adds a copy of each file as the `copy` variant. With `keep_original` on, the
default, the exporters get both:

```js
// /config/plugins/copy-transform.mjs
import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

export default {
  pluginKind: 'transformer',
  typeId: 'copy-variant',
  displayName: 'Copy variant',
  config: z.object({}),
  create: () => ({
    async *transform(files, ctx) {
      await mkdir(ctx.workDir, { recursive: true });
      for (const file of files) {
        yield file; // the original
        if (ctx.cancelled()) return; // a cancelled job derives nothing more
        const { name, ext } = path.parse(file.path);
        const copy = path.join(ctx.workDir, `${name}.copy${ext}`);
        await copyFile(file.path, copy);
        yield { path: copy, relpath: file.relpath, variant: 'copy' };
      }
    },
  }),
};
```

A notifier that posts each message as JSON:

```js
// /config/plugins/json-notifier.mjs
import { z } from 'zod';

export default {
  pluginKind: 'notifier',
  typeId: 'json-post',
  displayName: 'JSON POST',
  config: z.object({
    url: z.url({ protocol: /^https?$/ }),
    token: z.string().optional().meta({ secret: true }),
  }),
  create: (_instanceId, { url, token }) => {
    async function send(msg) {
      const headers = { 'content-type': 'application/json' };
      if (token) headers.authorization = `Bearer ${token}`;
      const { event, title, body, priority } = msg;
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ event: event.name, title, body, url: msg.url, priority }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    }
    return {
      validate: async () => [],
      async test() {
        const event = { name: 'system.error', at: new Date().toISOString(), message: 'Test' };
        try {
          await send({ event, title: 'AIM: test', body: 'A test notification from AIM.', priority: 'default' });
          return { ok: true, message: 'Test notification sent' };
        } catch (e) {
          return { ok: false, message: e instanceof Error ? e.message : String(e) };
        }
      },
      send,
    };
  },
};
```

## Testing an exporter: `describeExporter`

`describeExporter(name, setup)` in `apps/worker/test/contract/describeExporter.ts` is the contract
every exporter passes, the built-ins included. For each case it calls `setup()` for a fresh fixture,
parses the fixture's `config` with the type's schema, creates an instance and checks that:

- `validate()` gives the same answer twice;
- an export yields exactly one result per file, each `done` or `skipped` with a `location`;
- a file that cannot be read (`breakFile`) is `failed` with an `error`, the others `done`, and
  nothing throws;
- `ctx.progress` is called at least once;
- a cancel after the first result stops the export with that one result;
- a second export of the same files skips every one, each with a `location`.

To run it against a drop-in, in a checkout of this repository (with Node 24.2 or newer and
`corepack pnpm install`):

1. Put the plugin in a folder of its own under the worker, such as
   `apps/worker/test/my-plugins/copy-exporter.mjs`. It resolves `zod` from the worker's
   `node_modules` there, as in the image. Keep it out of `apps/worker/test/fixtures/plugins`, which
   other tests load whole.
2. Write `apps/worker/src/plugins/copy-exporter.contract.test.ts`. It loads the folder the way the
   worker loads `/config/plugins`, so a default export AIM would refuse fails here too:

   ```ts
   import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
   import { tmpdir } from 'node:os';
   import path from 'node:path';
   import { fileURLToPath } from 'node:url';
   import type { MediaFile } from '@aim/core/plugins';
   import { describeExporter } from '../../test/contract/describeExporter.ts';
   import type { ExporterFixture } from '../../test/contract/describeExporter.ts';
   import { makeTestContext } from '../../test/helpers/context.ts';
   import { loadDropIns } from './load.ts';
   import { PluginRegistry } from './registry.ts';

   const PLUGINS = fileURLToPath(new URL('../../test/my-plugins', import.meta.url));

   async function setup(): Promise<ExporterFixture> {
     const reg = new PluginRegistry();
     await loadDropIns(PLUGINS, reg);
     const type = reg.exporters.get('copy');
     if (type === undefined) throw new Error(`copy-exporter.mjs did not load: ${JSON.stringify(reg.errors)}`);
     const card = await mkdtemp(path.join(tmpdir(), 'card-'));
     const root = await mkdtemp(path.join(tmpdir(), 'root-'));
     const files: MediaFile[] = await Promise.all(
       ['A.JPG', 'B.JPG', 'C.JPG'].map(async (name, i) => {
         const relpath = `DCIM/100TEST/${name}`;
         const file = path.join(card, ...relpath.split('/'));
         await mkdir(path.dirname(file), { recursive: true });
         await writeFile(file, Buffer.alloc(100 + i, i));
         return { path: file, relpath, size: (await stat(file)).size, mtime: 0, kind: 'photo', fileRowId: i + 1 };
       }),
     );
     const ctx = makeTestContext();
     return {
       type,
       config: { root },
       files,
       ctx,
       teardown: async () => {
         await Promise.all([rm(card, { recursive: true, force: true }), rm(root, { recursive: true, force: true }), ctx.cleanup()]);
       },
       breakFile: (f) => rm(f.path, { force: true }),
     };
   }

   describeExporter('copy', setup);
   ```

3. Run it:

   ```sh
   corepack pnpm exec vitest run --project worker apps/worker/src/plugins/copy-exporter.contract.test.ts
   ```

`setup()` must give at least three readable files, a context from `makeTestContext()` (which counts
progress calls and adds `cancel()`), a `teardown()` that removes what it made and, if the exporter
can meet an unreadable file, a `breakFile()`. A built-in exporter's contract test sits beside it, as
`apps/worker/src/exporters/folder.contract.test.ts` does. For a plugin kept in a repository of its
own, copy `describeExporter.ts` and `apps/worker/test/helpers/context.ts` into its Vitest tests.
How the rest of AIM's suites run is in [testing.md](testing.md).

## Testing a transform: `describeTransformer`

`describeTransformer(name, setup)` in `apps/worker/test/contract/describeTransformer.ts` is the
contract every transform passes, the built-ins included. It calls the transform the way the stage
does: once per file, with a one-element array holding a copy of the file, or, for a fixture with `groups: true`, once with copies
of all its files. For each case it calls
`setup()` for a fresh fixture, parses the fixture's `config` with the type's schema, creates an
instance and checks that:

- the transform yields the original, compared by `relpath` and `path` as the stage does, exactly once
  for each file it is given;
- for a grouped fixture, it yields at least one derived file for the group, and hands back each original at most once, and at
  least one (it may leave members out: the stage leaves those as they are);
- every derived file has a `path` that exists on disk, and a `variant` that is a lower-case token
  (`[a-z0-9_-]+`) or none;
- a file that cannot be read (`breakFile`) makes it throw, which the stage records as that file's
  failure, while the other files still work;
- once the job is cancelled (`ctx.cancel()` after the first yield) it yields no further derived file or sidecar;
  it may throw instead;
- every `{ path, role: 'sidecar' }` it yields has a `path` that exists on disk, is never also yielded as a
  file, and has no other field; a fixture that sets `expect: { sidecars: true }` must be seen to yield at
  least one;
- it creates `ctx.workDir` itself when that folder does not exist, and puts its output there;
- run twice over the same work dir, it gives the same derived and sidecar paths: files are overwritten,
  never written beside the old ones as `_1`.

The example of this guide, `copy-variant` ("Examples"), is run through the suite by
`apps/worker/src/transforms/docs-copy-variant.contract.test.ts`, which loads the code block from this
file as a drop-in; the check after the first yield, `if (ctx.cancelled()) return`, is there because
of the cancel case.

To run it against a drop-in, put the plugin in a folder of its own under the worker (see
[Testing an exporter](#testing-an-exporter-describeexporter) for the layout and the `loadDropIns`
loader) and write `apps/worker/src/plugins/my-transform.contract.test.ts`:

```ts
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MediaFile } from '@aim/core/plugins';
import { describeTransformer } from '../../test/contract/describeTransformer.ts';
import type { TransformerFixture } from '../../test/contract/describeTransformer.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import { loadDropIns } from './load.ts';
import { PluginRegistry } from './registry.ts';

const PLUGINS = fileURLToPath(new URL('../../test/my-plugins', import.meta.url));

async function setup(): Promise<TransformerFixture> {
  const reg = new PluginRegistry();
  await loadDropIns(PLUGINS, reg);
  const type = reg.transformers.get('copy-variant');
  if (type === undefined) throw new Error(`the plugin did not load: ${JSON.stringify(reg.errors)}`);
  const card = await mkdtemp(path.join(tmpdir(), 'card-'));
  const files: MediaFile[] = await Promise.all(
    ['A.JPG', 'B.JPG'].map(async (name, i) => {
      const relpath = `DCIM/100TEST/${name}`;
      const file = path.join(card, ...relpath.split('/'));
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, Buffer.alloc(100 + i, i));
      return { path: file, relpath, size: (await stat(file)).size, mtime: 0, kind: 'photo', fileRowId: i + 1 };
    }),
  );
  const ctx = makeTestContext();
  return {
    type,
    config: {},
    files,
    ctx,
    teardown: async () => {
      await Promise.all([rm(card, { recursive: true, force: true }), ctx.cleanup()]);
    },
    breakFile: (f) => rm(f.path, { force: true }),
  };
}

describeTransformer('copy-variant', setup);
```

`setup()` must give at least two readable files the transform applies to, a context from
`makeTestContext()` (which counts progress calls, adds `cancel()` and a `signal` that `cancel()`
aborts), a `teardown()` that removes what it made and, if the transform can meet an unreadable file,
a `breakFile()`. A built-in transform's contract test sits beside it, as the exporters' do.
