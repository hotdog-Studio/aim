# AIM — Automatic Import Machine: Spec

Oct 23, 2026 · @Thomas

## Overview

AIM is a single Docker container that imports photos and videos from any camera or card plugged in over USB, with no clicks needed. (Since 1.18 it also runs natively on Windows, without Docker: first for the sources that need no device, then, from v1.18.1, with card readers, and from v1.18.3 with USB and network cameras, none of which has been tried on a real camera: see Deployment.) Since 1.19 (v1.19.1) there is also a Windows desktop app, a window that is signed in by itself with AIM's own Node and tools inside it; an installer and a zip of it have been built once and a script has driven the unpacked app, but nobody has installed it or used it by hand (see Deployment). It works like A.R.M. (Automatic Ripping Machine), but for camera storage: plug in, it mounts read-only, finds new files, and either copies them to a folder, uploads them to Immich, or both. It also imports from a folder that other tools fill (Syncthing, an SMB share, a script) and from photos sent through the web UI by a phone or laptop away from home; both run through the same pipeline.

**Goals**

- Zero-touch import: insert a card and it's handled.
- Never import the same file twice, even across camera counter resets.
- Never write to the card. Mounts are read-only.
- A small web UI with login, live job status, a catalogue of past imports, and settings.
- Two more ways in with the same guarantees: a drop folder that imports on its own once it stops changing, and a browser upload that is just another job.

**Non-goals (v1)**

- Deleting or formatting cards, ever. AIM never writes to a card (the one exception is a drop folder's After import step, below). Dedupe makes re-inserting a card safe, so formatting stays a manual step the user does in the camera.
- Multi-user accounts or roles.
- Editing, culling or viewing photos. That's Immich's job.

## Architecture

AIM is one container running two Node processes from one TypeScript monorepo.

- **Worker** (plain Node 24): owns the hardware and all long-running work, i.e. the poller, mounts, the drop-folder watcher, the receiving end of browser uploads, job queue, transforms, exporters and notifiers.
- **Web** (Next.js, App Router): serves the UI and the public API, handles auth, and reads SQLite directly.

Both share a `core` package and one SQLite file. Either process can restart without killing the other.

The Windows desktop app adds a third piece that is not part of AIM's logic: a **shell** (`apps/desktop`, Electron's main process and one preload script), which starts the same supervisor with AIM's own Node, keeps a pipe to it as the parent link, and shows the web in a window. It holds no AIM logic and no runtime dependency, and neither the image nor a native run contains it.

&#91;embedded content: AIM architecture · one container, worker + web processes\]

Inside the worker, the poller hands new volumes to the device manager, which mounts them read-only. The queue runs the importer, which hands files to the exporters and records every file in SQLite. The web app reads the same database for its pages, sends commands (import, cancel, unmount) to the worker's internal API, and relays the worker's event stream to the browser. An import keeps running while the UI restarts or redeploys. Restarting the whole container still ends a running import as `failed (interrupted)`.

**Suggested layout**

```
pnpm-workspace.yaml
packages/core/              # shared, no I/O side effects
  src/db/schema.ts migrations/    # Drizzle schema + migrations
  src/settings.ts            # zod settings schemas
  src/layout.ts              # token engine, presets, sanitising
  src/plugins.ts             # Exporter / Transformer / Notifier interfaces + MediaFile etc.
  src/events.ts              # event + command types shared by worker and web
apps/worker/                 # plain Node 24, runs .ts directly in dev
  src/main.ts                # open DB, migrate, load plugins, start poller + queue + API
  src/api.ts                 # internal HTTP API on 127.0.0.1 (commands + /events SSE)
  src/sys.ts                 # execFile wrapper (lsblk, mount, …) — the seam tests mock
  src/devices.ts  jobs.ts  importer.ts  bus.ts
  src/exporters/  folder.ts immich.ts rclone.ts
  src/transforms/  src/notifiers/  ntfy.ts gotify.ts webhook.ts apprise.ts
apps/web/                    # Next.js
  src/proxy.ts               # cookie gate → /login
  src/app/  (auth)/  page.tsx  jobs/  cards/  settings/
  src/app/api/**/route.ts    # queries read SQLite; commands forward to worker
  src/server/  auth.ts db.ts worker-client.ts
  src/components/  src/hooks/useEvents.ts
apps/desktop/               # the Windows app's shell (1.19): main.ts and preload.ts load Electron, every other module takes its objects as parameters
scripts/start.mjs            # container entrypoint: runs both, restarts a dead web, exits if the worker dies
```

**Process model**

- **Worker runtime:** Node 24 runs `src/main.ts` directly in dev (type stripping, `node --watch`). Use `erasableSyntaxOnly` in tsconfig, so no enums or namespaces. State is ordinary module state; no `globalThis` tricks needed.
- **Internal API:** Fastify on `127.0.0.1:8001`, never published by the container. Every request carries a bearer token that the worker writes to `/config/worker.token` at startup (defence in depth even on loopback).

  | Endpoint | Purpose |
  | --- | --- |
  | `GET /state` | Devices, running jobs, queue, the unread notification count |
  | `GET /events` | SSE stream: `state` first, then `device`, `device_removed`, `job`, `log`, `notification` and `notifications_read` events, and a `ping` every 15 s that carries no state |
  | `POST /devices/:id/import` | Start an import, with optional exporter override |
  | `POST /devices/:id/unmount` | Unmount now; for a source that can eject (the Windows card reader), eject the volume. 204 when the card is ejected and for a refused eject (the card's message says why; an eject that has not answered in 15 seconds reads "Windows did not finish ejecting this card in time. Try again in a moment."); 409 `Import in progress`, `Unmount in progress`, `This card was ejected`, `Card is still being detected` (a source that ejects), `The last eject of this card has not answered yet. Try again in a moment.` (a second Unmount of a card whose first eject missed its 15 second deadline and has not settled, for at most 30 seconds), `The card could not be released in time. Try again in a moment.` (a session that did not close within 15 seconds; nothing is ejected) or `Nothing to unmount` |
  | `POST /jobs/:id/cancel` | Cancel a job |
  | `POST /jobs/:id/retry` | Retry failed files |
  | `GET /plugins` | Plugin types, config JSON Schema, load errors |
  | `POST /plugins/test` | Exporter, notifier or remote test |
  | `POST /layout/preview` | Render a layout against sample files |
  | `GET /fs/dirs` | Directory picker |
  | `GET /rclone/remotes` | Remote list; 503 `{ error }` with rclone's own words (addresses without credentials, at most 500 characters) when rclone could not start or list |
  | `POST /settings/reload` | Pick up saved settings (and look for the outside programs again) |
  | `POST /settings/tool-warnings` | Given a settings document: the enabled instances that need a program that is not installed, as sentences; `[]` for a document the schema refuses |
  | `POST /shutdown` | Stop: the same as SIGTERM, answered 202 `{ "stopping": true }` before the listener closes; the image does not use it |
  | `POST /notifications/read` | Mark kept notifications read: `{ids}` or `{up_to}`; answers `{unread}` |
  | `POST /uploads/check` | Classify a manifest against a card's history without creating anything |
  | `POST /uploads` | Create an upload job from a manifest; answers the files to send |
  | `GET /uploads/:job` | Each file's received offset, for resume |
  | `PUT /uploads/:job/files/:n` | One chunk, streamed through by the web app |
  | `POST /uploads/:job/finish` | Go on with what has arrived |
- **Database ownership:**
  - The worker is the only writer of `volumes`, `jobs`, `job_files`, `export_results`, `imported_files`, `imported_file_exporters`, `job_log`, `notification_log` and `notifications`.
  - The web app writes `users`, `sessions` and `settings`, then calls `/settings/reload`.
  - Both open the database in WAL mode with `busy_timeout = 5000`.
- **File ownership:** only the worker writes files (destinations, the work dir, thumbnails). Browser uploads reach the disk through its API: the web app streams each chunk to `PUT /uploads/:job/files/:n` and writes nothing itself. Nothing writes into the drop folder unless a Drop folder source's "After import" is `move` or `delete`; it is mounted read-only by default, and Settings refuses those two on a read-only mount.
- **Migrations:** the worker runs them at startup. Web's `/api/health` reports unhealthy until the schema version matches.
- **Web runtime:** a normal Next app, with no `instrumentation.ts` background work. Route handlers use the nodejs runtime. `serverExternalPackages`: `better-sqlite3`, `@node-rs/argon2`. Set `transpilePackages: ['@aim/core']`.
- **Hardware:** only the worker calls the system, always via `sys.ts` (`execFile`, never a shell string).
- **Dev:** `pnpm dev` (`scripts/dev.mjs`) runs `node --watch` for the worker and `next dev` for the web app, with fake devices and a throwaway config folder under `.aim/dev/` unless the environment names them; Ctrl-C stops both. Editing UI code never interrupts an import.
- **One AIM per config folder:** the worker takes an exclusive lock, `aim.lock` (`{ pid, started, token }` and, where the system tells, the process start time and the boot id), before it opens the database or starts any tool. A second AIM on the same folder prints "AIM is already running on this config folder (process N)" and exits 3. A lock a dead process left, or one written before the machine last booted, is taken over. On Windows (from v1.18.4) the running AIM also listens on a named pipe under its lock's token and the lock records `"proof": "pipe"`: a start asks the holder over the pipe instead of trusting a process id that a stranger may have been given after a Fast Startup shut-down (nobody answers: gone; an answer, a busy pipe, an access error or 2 seconds of silence: alive); a lock without a proof keeps the pid rules, and another local account can squat the pipe after a crash (a stated limit: delete `aim.lock`).
- **Default folders** come from one function, `@aim/core/platform`: Linux `/config` and `/import`; Windows `%ProgramData%\AIM` and `%SystemDrive%\AIM\import`; macOS none (AIM refuses to start until `AIM_CONFIG_DIR` and `AIM_ALLOWED_ROOTS` are set). `AIM_CONFIG_DIR` and `AIM_ALLOWED_ROOTS` override them on every platform; platform-specific code takes a `Platform` as an input and is tested for every value on every machine.
- **Tools:** every outside program is found by one resolver: `AIM_TOOLS_DIR` (default `<config>/tools`) and its subfolders and their `bin` folders first, then what ships with AIM (the Immich CLI package, a dependency of the worker; the folder `AIM_BUNDLED_TOOLS_DIR` names, on any system; and, when that variable is unset, on Windows x64 only, the folder of programs `corepack pnpm tools:fetch` filled, at `vendor/tools/win32-x64` in a checkout or `tools/win32-x64` in a build folder), then `PATH`. A `.cmd` or `.bat` file is never run; a tool and everything it started are ended by one function (`endTree`: SIGTERM, two seconds, SIGKILL; on Windows the tool through its handle and only the processes a process list proves are its descendants, by one `taskkill /F /PID ...`, never `/T`, and a tool or a process whose creation time cannot be read is not guessed at: what is left is said in the log). The worker's health report lists the tools, which features need them and whether each is found.
- **Container supervision:** `tini` runs `scripts/start.mjs`, which spawns both processes and forwards signals. A web process that dies is restarted with a back-off (1 s doubling to 30 s) without stopping the worker or a running import; if the worker dies it stops the web and exits non-zero so Docker's restart policy recovers. On SIGTERM the worker gets 30 s to finish the current file; anything still running is marked `failed (interrupted)`.
- **Native supervision (Windows):** `node start.mjs` in the build folder starts the worker and the web server with the Node that runs it; the web server listens on `127.0.0.1` unless `HOSTNAME` says otherwise (the image sets `0.0.0.0`). Before it starts anything the supervisor joins a job object with kill-on-close set, through `aim-helper.exe`, and the worker does the same, so however AIM ends nothing it started stays running. A stop (Ctrl+C, Ctrl+Break, `node start.mjs stop`) is a `POST /shutdown` to the worker, which gives running imports 30 seconds; closing the console window or a PC shutdown is a hard end that the next start recovers from as after a crash. The config folder is made private (only the account, SYSTEM and Administrators) when AIM creates it.

## Device detection and mounting

A poller runs `lsblk` every 3 s and diffs the result against the last snapshot. Polling is used instead of udev events because udev delivery inside containers is unreliable. (This section is the Linux `block` source. The Windows card reader, which lists volumes Windows has mounted, is under Sources.)

**Detection**

1. Run `lsblk -J -b -o NAME,PATH,TYPE,FSTYPE,LABEL,UUID,SIZE,RM,HOTPLUG,TRAN,VENDOR,MODEL,MOUNTPOINTS` (`MOUNTPOINTS` needs util-linux 2.37; an older `lsblk` is asked for `MOUNTPOINT`, then for neither).
2. Walk the tree. Children inherit `tran`, `hotplug`, `rm`, `vendor` and `model` from their parent disk.
3. Candidates are partitions, or a bare disk that has an `fstype` (some cards are unpartitioned).
4. Keep a candidate only if `tran == usb`, or it is hotplug or removable. Devices that back one of the worker's own mounts (`/config`, `/import`, `/drop`, a USB-booted system disk) are not candidates: the whole disk is skipped, with one log line per device (mounts under the card mount root are AIM's own cards and do not count).
5. If `fstype` or `uuid` is empty, fall back to `blkid -p -o export <dev>` (`-p` probes the device itself; the plain `blkid` cache can return the previous card's identity for a device name reused within two seconds).
6. Normalise booleans. Depending on the lsblk version, `rm` and `hotplug` come back as `true`/`false` or `"1"`/`"0"`.

**Volume identity**

- Volume ID = filesystem UUID. If there is none, use `label + size`.
- A camera is `ptp-<serial>`, a drop folder `drop-<folder name>`, an upload card `upload-<browser id>` (see Sources).
- Volumes in the ignore list are shown in the UI but never auto-imported.

**Mounting**

- Mount with `mount -o ro -t <fs> <dev> /media/aim/<volume-id>`, after `blockdev --setro <dev>` on the partition (a journaled filesystem replays its log on a `-o ro` mount, which writes; a read-only device does not), except for a partition something outside AIM holds (below). A partition that cannot be made read-only is not mounted. AIM does not set the flag back: the partition stays read-only until the card is plugged in again. A partition something outside AIM already holds (checked with an exclusive open) keeps its flag, and is mounted `-o ro` only.
- Only the card filesystems are mounted: `vfat`, `exfat`, `ntfs` (as `ntfs3`), `hfsplus`, `udf` and `iso9660`. `apfs` reads "APFS is not supported"; any other type (ext2/3/4, XFS, btrfs, f2fs, …) reads "Unsupported filesystem <type>" on the card row and is never mounted.
- Map `ntfs` to `ntfs3`. `vfat` and `exfat` use the kernel drivers. `hfsplus` (a Mac-formatted recorder drive) mounts read-only where the host kernel has the `hfsplus` module. An `apfs` volume is not mounted at all (Linux has no APFS driver): `open` fails before any mount call and the device reads `error` with the message "APFS is not supported".
- If `require_dcim` is on and the root holds none of the known camera folders (`DCIM`, `PRIVATE/M4ROOT`, `PRIVATE/AVCHD`, `XDROOT`, `CONTENTS`, the audio recorders' `FOLDER01` to `FOLDER10`, `STEREO`, `4CH` and `MULTI`, matched in any letter case; a top level with `.RDM` folders or `.braw` files counts too), unmount and mark the device "No camera folders (DCIM, PRIVATE/M4ROOT, …)". No automatic job is created. The Dashboard row still offers **Import ▾**: a manual Import of a card whose open session finds no camera folders, now or on a later visit, runs its scan with `require_dcim` off for that one job (decided at job start; the settings snapshot shows it off, the job log says so, the card's rules are unchanged), and a Retry of that job reads the card as it did.
- When a device disappears, run `umount -l` on its mountpoint and fail any running job with "Device removed".
- Unmount after a job when `unmount_when_done` is on. Never power off the device.

**Device states** (in memory, pushed to the UI)

| State | Meaning |
| --- | --- |
| detected | Seen, not yet mounted |
| not\_camera | No known camera folder and `require_dcim` is on |
| ignored | UUID is in the ignore list |
| waiting | Auto-import is off; waiting for a manual import |
| importing | A job is running |
| done | Last job finished; safe to remove (a source that can eject, the Windows card reader, reads "Imported" instead until the card is ejected) |
| ejected | Windows ejected the card (Unmount, or after a job with "Unmount when done" on); safe to remove. The row has no buttons and starts no job (the keyboard focus moves to the row after an Unmount you pressed, and a status line says it was ejected); it stays although the volume has left the poll, until a poll lists a volume at its drive letter again (a new plug), or 24 hours have passed, or the source instance is removed from the settings, and a restart of the worker forgets it. Only a source that can eject has it |
| error | Mount or job failed; message shown |

Drop folders and uploads reuse these states: a drop folder that is still changing is `detected` with the message "Settling…", `done` reads "Imported" for a drop folder (there is nothing to remove), and an upload's row exists only while its job runs. `not_camera` never applies to either.

**Sources (mass storage, PTP/MTP, drop folder, browser upload)**

Devices come from pluggable sources behind one interface, so the importer never cares whether files sit on a mounted card, inside a camera, in a folder on the server or in a browser on the other side of the internet. Sources are a plugin kind like exporters, transforms and notifiers (`pluginKind: 'source'`): the built-in types are `block` (card readers) and `ptp` (cameras through `gphoto2`), registered on Linux only, `volumes` (the card reader of Windows, registered where a lister exists), `wpd` (a USB camera on Windows, registered on every Windows worker), `ptpip` (a network camera, registered on every system), `drop` (a watched folder) and `rclone` (a remote), and a drop-in `.mjs` file in `/config/plugins/` can add more. What a source type does with its cards is declared once, as capabilities; the device manager reads those and never a source's name.

```ts
export interface SourceType<C extends z.ZodType = z.ZodType> {
  pluginKind: 'source'; typeId: string; displayName: string; config: C;
  capabilities: SourceCapabilities;
  create(instanceId: string, config: z.infer<C>, deps: SourceDeps): Source;   // deps: { run (sys.ts), log }
  validate?(config: z.infer<C>, settings: AppSettings): Array<{ path: string; message: string }>;   // at save time, once the config passed its schema; path relative to the config (the drop type refuses a `dir` that overlaps an exporter root)
}
export interface SourceCapabilities {
  mounts: boolean;         // AIM mounts and unmounts its cards: cleanup() runs at start, forceUnmount() when a card leaves mid-job
  camera: boolean;         // one job at a time, released after every job; "Camera busy or locked"
  cameraFolders: boolean;  // the card must hold a known camera folder while require_dcim is on, else "No camera folders"
  removable: boolean;      // "Safe to remove", Unmount and card.removable apply
}
export interface Source {
  kind: string;                                  // the type id
  poll(): Promise<DeviceInfo[]>;                 // every poll_interval_s; each DeviceInfo has sourceKind and sourceInstance
  open(dev: DeviceInfo): Promise<SourceSession>;
  cleanup?(log: (line: string) => void): Promise<void>;   // start-up, for types with `mounts`
  forceUnmount?(id: string): Promise<void>;              // card gone mid-job, for types with `mounts`
  eject?(id: string): Promise<EjectResult>;              // Unmount: ask the OS to eject the card's volume (the Windows card reader)
}
export type EjectResult = { ejected: true } | { ejected: false; reason: 'in_use' | 'unsupported'; message: string };
export interface SourceSession {
  volumeId: string;                              // FS UUID, camera serial, drop-<folder>, upload-<browser id>
  root?: string;                                 // set when files are read in place (block, drop); a download source has none
  kind?: 'drop' | 'upload';                      // set by the sources that are neither a mount nor a camera
  hasCameraFolders(): Promise<boolean>;          // asked only of a source whose type has `cameraFolders`; the scan keeps only those folders' files for such a source
  list(): AsyncIterable<SourceFile>;             // relpath, size, mtime
  materialize(f: SourceFile, workDir: string): Promise<string>; // local path to read from
  materializeMany?(files: SourceFile[], workDir: string, signal?: AbortSignal, note?: (line: string) => void): AsyncIterable<Materialized>; // a camera's batches; `signal` is the job's cancel, `note` a line for the job log
  close(): Promise<void>;                        // umount / release camera
}
```

- **Instances:** instances are added, edited, enabled, disabled and removed in Settings → Sources, where a drop-in type's config form comes from its schema. The settings hold `sources: [{ id, type, name, enabled, config }]`, an instance of a source type with its own name ("Card reader", "Studio NAS"), validated against the type's config schema like any plugin instance; instance ids are unique across all four lists. A settings document with no `sources` gets the card reader (`block`) and the camera (`ptp`), both on, so an install that predates sources polls what it always did; a NEW install's sources depend on the platform (Linux `block` and `ptp`, Windows one `volumes` card reader, macOS none; the worker passes the platform when it writes the first settings, and a stored document is never changed by it); the camera is polled only while `gphoto2` is installed (or `AIM_PTP=1`). `AIM_DROP_DIR` adds a drop folder beside the instances, and the upload source is always there. `AIM_FAKE_DEVICES` (fake cards under a directory, for development and tests) and `AIM_PTP=1` replace the stored instances, as they always did. Saving Settings applies from the next poll: an instance whose type and settings did not change keeps its source, so a card on it is not pulled.
- **Failures:** an instance whose type is unknown, whose config fails its schema, or whose `create()` throws raises one `system.error` and is left out; one whose `poll()` throws raises one for the failing streak, keeps the cards it reported before, and never stops the other sources.
- **Duplicate ids:** volume ids stay unique across instances. A device whose id another connected device already has is held (`waiting`, no session, no job) and says so; when the other device belongs to another instance, both rows name it ("Another connected card has the same ID (Studio NAS)").
- **What the capabilities decide:** `mounts`: the source's `cleanup()` runs at start-up and its `forceUnmount()` when a card leaves. `camera`: a job's card is released after every job and the row cannot be opened twice (a camera another program holds reads "Camera busy or locked"). `cameraFolders`: only then is `require_dcim` checked and `not_camera` possible (never for a camera over PTP/MTP, which is held to the rule only when its store holds a known camera folder). `removable`: only then does a finished card read "Safe to remove" with Unmount and send `card.removable`. The Dashboard words a card from the capabilities the worker sends with it (`sourceName`, `capabilities`), never from `sourceKind`. Block: `mounts`, `cameraFolders`, `removable`. Volumes (Windows card reader): `cameraFolders`, `removable`; because the source has `eject`, the worker marks the card's view `ejects` and a finished card reads "Imported", not "Safe to remove", until it is ejected. PTP, WPD and PTP/IP (the three camera sources): `camera`, `cameraFolders`, `removable`. Drop and upload: none of them.
- **Block source** (mass storage, card readers): everything above. `materialize` returns the path on the read-only mount, so nothing is read twice. Linux only (macOS registers neither `block`, `ptp` nor `volumes`).
- **Card reader on Windows (`volumes`, v1.18.1):** lists the volumes Windows has already mounted and reads a card in place, as a drop folder is read (`materialize` returns the path; capabilities `cameraFolders` and `removable`, not `mounts`). Each poll stats the root of every drive letter within 5 s; only when the number `stat` gives for a drive root (the low 32 bits of the volume serial) changes does it ask the device helper (`volume.info`, a second, job-less `aim-helper.exe`) for the drive type, bus, file system, label, serial and size. A card is a volume with media that is a removable drive or sits on a USB, SD or MMC bus; never the system drive, a network, RAM or optical drive, an empty reader slot, or a drive that holds the config folder, an allowed root, the drop folder, or a path in an enabled destination's or source's settings. The helper identifies a card and does not keep it: a card already identified stays listed while the helper is down, a slow stat does not read as a pulled card, and nothing new is listed until the helper has answered. The card's id is its volume serial in Linux's spelling (`XXXX-XXXX`, or the 16 digits of an NTFS serial), else label and size, formed by the function `block` uses, so a FAT or exFAT card has one id and one history on both systems. Unmount is an eject: it closes the session, then asks Windows, through the helper, to lock, dismount and eject that one volume (never the device behind it); the card then reads `ejected`. It is refused, with the reason as the card's message and the card not marked safe, when another program has the volume open, when Windows will not let AIM, for a drive AIM never ejects, and whenever AIM cannot confirm the eject (no helper, no answer in time, the slot changed): this source never answers `unsupported`. Only one eject runs at a time for a card (409 `Unmount in progress` for a second Unmount, an Import or a Retry), and an eject that has not answered in 15 s reads as a refusal and its late answer is ignored. Details in `docs/operations.md` and `docs/architecture.md`.
- **The camera core (v1.18.3).** The three camera sources are one implementation of `Source` (`sources/camera/core.ts`) over three transports that implement five operations (detect, identify, list, fetch, release): `gphoto2` (Linux), Windows Portable Devices through the device helper, and PTP/IP. The core owns the card's id `ptp-<serial>` (so a camera's history, nickname and rules carry across the three; a blank serial is none, then `ptp-<model>-<port>`), the probe cache, the busy and failed back-offs (30, 60, 120, then 300 s), the idle re-probe of a network camera,
  batches of up to 20 files and 256 MiB, and path safety: a folder or name that is not a safe path is `unsafe path` and never fetched (on Windows also a name Windows cannot hold), and for a transport that stages a copy as `<name>.part` a name ending in it is `reserved name` and one that differs from an earlier name only by case or Unicode form (on Windows and macOS) is `duplicate name`. A camera is read-only to AIM. **None of the three transports has been tried on a real camera.**
- **Camera (USB) on Windows (`wpd`, v1.18.3):** a camera or phone in PTP or MTP mode over USB, read through Windows Portable Devices by the second, job-less `aim-helper.exe` (`wpd.list`, `wpd.files`, `wpd.copy`, `wpd.cancel`), with nothing to install. A card reader or stick (mass storage) is the Card reader's. It lists the files under each storage that has a top-level `DCIM`, and, when NO storage has one, every file under every storage (v1.18.4: a Sony in MTP mode is read whole, as on Linux, and the importer's camera-folder rule decides; a device that shows no storage at all reads busy, because a locked phone and a camera with no card look alike), opens the device for reading only and never retries with write access, copies each file to `<name>.part` and renames it, takes a clip of 4 GiB or more with its 64-bit size, and bounds a copy by progress, not by size (two minutes in which no byte arrives
  cancels it; a cancelled copy whose reply never comes has the device helper restarted, never while a card reader's eject may still be running). A phone must be unlocked; a locked phone or a camera another program holds reads "Camera busy or locked". A new Windows install has one instance, `Camera`; an older install adds it in Settings. The helper is a need of the Card reader and the camera, found by its own path and never installed or fetched. A file's date is the camera's wall clock read as if UTC (the listing's time and the history key); the copy's own time is the instant at which the worker's zone shows that wall clock (v1.18.4), so the date folder and the file name show the camera's wall clock. A device Windows refused to open is tried again by the idle poll at most every 10 seconds. A camera first imported over `gphoto2` is read again once (that tool gives a size rounded to a kilobyte and no modified time), and a destination that already holds an identical file skips it.
- **Network camera (`ptpip`, v1.18.3):** a camera by address (`host` or `host:port`, port 15740 unless given; `reprobe_s` as the camera's) over PTP/IP with a client in AIM, on every system, with no program, added to no install. The client has nine operations (GetDeviceInfo, OpenSession, CloseSession, GetStorageIDs, GetStorageInfo, GetObjectHandles, GetObjectInfo, GetObject, GetObjectPropValue) and refuses any other code before it sends a byte; a camera's data is hostile (a malformed packet ends the session, a listing that is too large or answered short fails the card and is never shown as the whole card); a clip of 4 GiB or more arrives whole;
  the pairing number the camera knows AIM by is kept with the card (Forget history keeps it; Delete card drops it, in the running worker too from v1.18.4). No maker-specific step is built: Sony and a current Nikon Z are recorded "not supported over the network; use USB", Canon and older Nikon bodies "standard connection only, not tried on any camera". **Built against a stand-in written from the packet layouts; not tried on any camera.**
- **PTP/MTP source** (cameras in PTP mode; phones and action cams in MTP / file-transfer mode), using the `gphoto2` CLI through `sys.ts`:
  - **Detect:** run `gphoto2 --auto-detect` on each poll alongside `lsblk`. It lists the model and USB port.
  - **Identity:** the serial number from `gphoto2 --port <port> --summary`, so the volume ID stays stable across ports. It falls back to model plus port.
  - **List:** `--list-files` gives folder, name, size and time. The existing dedupe key works unchanged. `require_dcim` applies only when the store holds a known camera folder (`/store_*/DCIM`, `/store_*/PRIVATE/M4ROOT`, …): the importer asks the session (`cameraRootsPresent`), and a store with none (Sony's MTP date folders) is read whole, so a PTP/MTP device is never `not_camera`. The card's `label` is the camera's name from `--summary` (`Sony ZV-E10`), else the `--auto-detect` model; the id stays `ptp-<serial>`.
  - **Read:** download only the new files (`--get-file` in batches) into the per-job work dir, then run the normal pipeline from there. Work-dir files are deleted after the job.
  - **Read-only:** never pass `--delete-*`, `--set-config` or capture commands.
  - **Speed:** about 10–40 MB/s, shown as a `downloading` phase. A card reader is still faster for big video dumps.
  - **One at a time:** only one process can talk to a camera, so a PTP device runs one job at a time.
  - **Busy cameras:** the host desktop (gvfs or a photo app) may grab the camera first; the same advice as automount applies. Some phones must be unlocked with "File transfer" selected. The device row shows "Camera busy or locked" when gphoto2 can't claim it.
  - **Network cameras (PTP/IP):** `--auto-detect` never lists a camera on the network, so the camera instance's config names it: `network_cameras`, a string of addresses (`host` or `host:port`, `[ipv6]:port`) separated by commas or line breaks (the Settings form has no list control; the source parses the text, an address given twice counts once, and an entry that is not an address is refused at save). Each address is polled on `--port ptpip:<address>` exactly as a USB port is: `--summary` gives the serial number (`ptp-<serial>`, else `ptp-<model>-ptpip:<address>`) and the model, and everything after (listing, camera folders, downloads, one job at a time, released after every job) is the same code. A network camera is a camera: the type declares the same capabilities. An address that is also configured on another enabled camera instance is refused at save (`validate`). Some makers accept a PTP/IP client only after a one-time pairing, which AIM does not do (operations.md, "Network cameras").
  - **Camera not reachable:** a network camera that does not answer `--summary` (off, asleep, out of Wi-Fi range, not paired) is listed with the address as its label and reads `error / Camera not reachable`; it has no card row, no job and no `system.error`. Its probe has a 10 s timeout, and after a failure it is asked again only after 30 s, then 60, 120 and 300 s while it stays silent, the ladder of a busy listing; the source logs one line when the streak begins and one when the camera answers again, never one per poll. An `open()` that finds a known network camera silent gives the same message and the same wait. When a probe answers, the camera is admitted as if just plugged in. A network camera has no port that goes away, so an idle one (no job running, so no session a job holds; not held busy or unreachable) is asked again the camera source's `reprobe_s` setting after its last answer (300 s by default, 60–3600; the injected clock). A session a job holds keeps the camera from being asked; the session a `waiting` card keeps from its check does not, and when that camera's `--summary` stops answering the session is released and the card reads `Camera not reachable`: an answer with the same ID changes nothing, a silent one is held as unreachable and tried on the ladder above, and the next answer admits it as if just plugged in (camera-folders check, one job at a time, auto-import), so a camera switched off and on again with new photos is imported. An `open()` that finds it silent does the same at once. A manual import of a held camera reads `Camera not reachable` (409) until it answers.
- **Tests:** captured `--auto-detect`, `--summary` and `--list-files` outputs serve as unit fixtures. A fake `gphoto2` script on `PATH` serves fixture files for integration and e2e tests.
- **Docker:** the image adds `gphoto2`. `/dev` is already mounted, which covers `/dev/bus/usb`.
- **Drop source** (`drop`): a folder other tools fill. `AIM_DROP_DIR` names it (the compose example mounts `/srv/photos/drop` read-only at `/drop`); unset turns the source off. This covers anything that can write to a folder: Syncthing from a phone, an SMB share, rsync, a script.
  - **Cards:** each top-level subfolder is one card: volume ID `drop-<folder name>`, label the folder name, model "Drop folder", `fstype` `drop`, size the folder's bytes at the last walk. Per-card rules, nicknames and history work per folder. Renaming a folder makes a new card with empty history. Files placed directly in the drop folder belong to a card of their own, `drop-` (no folder name is empty, so it never collides), labelled with the drop directory's name; its fingerprint and scan cover only those top-level files, never the subfolders, which stay their own cards.
  - **Settling:** a folder is offered for import only once its fingerprint (entry count and total bytes over everything in it, hidden entries included, so an in-flight `.syncthing.*.tmp` holds it back, and the newest mtime of anything in it but a folder, so a rename or a move inside it changes nothing) has not changed for `drop_settle_s` (default 60 s). Until then its row shows `detected` with "Settling…". A folder that was imported is re-walked every `drop_rescan_s` (default 300 s); a change puts it back to settling and then into a new job, in which dedupe skips what was already imported. Folders not yet imported are walked on every poll. Walks are stats only and run on the source's own schedule: `poll()` answers from the last walk, so a slow walk of a large folder never delays card or camera detection. The fingerprint a job imported, or a user cancelled its job at, is stored on the volume with that outcome (`volumes.source_state`, migration 0004), so after a restart or upgrade an unchanged folder shows "Imported" (or "Cancelled") at once with no job, and only a folder whose fingerprint differs from the stored one settles and imports; "new or changed" below means exactly that. A job a user cancels while it is still queued, before it has opened the folder, stores "Cancelled" against the revision last polled, so the folder stays "Cancelled" until it changes. A failed job stores nothing, so its folder imports again after a restart. Import ▾ during "Settling…" imports at once; an automatic job waits, queued, for the folder to settle when the queue would start it. A sync script or tool can say a folder is complete by creating a file named `.aim-ready` at the top level of the card folder (of the drop folder for the root card): the card is settled on the walk that sees it, whatever its fingerprint or hold time, and offered at once. The marker is hidden, so it is never a card and never a file of a job; AIM never removes it by itself, so each rescan of a marked folder finds it settled at once; it goes only with a card folder that After import has emptied. Continuous mode ignores it.
  - **In place:** there is nothing to mount; `root` is the folder itself and `materialize` returns the path, so nothing is read twice. `require_dcim` does not apply; the folder is scanned whole. `not_camera`, `unmount_when_done`, "Safe to remove" and `card.removable` do not apply, and `done` reads "Imported". `card.detected` fires when a new or changed folder has settled.
  - **Rows:** a drop-folder job lists only the files it acted on (new, failed and ignored, each ignored file once per card); the files already imported, a renamed or moved one included (a file with the basename, size and mtime of an imported one in another folder, or with another name but the XXH128 recorded for an imported file of its size and mtime), and the ignored files an earlier job listed are counted as skipped, not listed, since the folder is permanent and a camera roll of 20,000 photos would otherwise be re-listed on every burst. A card whose after-import policy is `move` or `delete` when the job starts is the exception, since the step can take only files that have rows: its job also lists a file the scan skipped as already imported when an earlier job of the card imported it under its own path, size and mtime (a `job_files` row `imported`, or `skipped` as a duplicate whose twin landed; being in the dedupe index is not enough, so a member a merge replaced and a file found at the destination stay unlisted), and lists a sidecar an earlier job listed again when it is attached to a clip this job imports anew. A file taken for a moved or renamed copy of an imported one (the same basename, size and mtime in another folder, or equal bytes under another name) is never listed, under any policy, so it stays in the folder. Size and mtime alone prove nothing: a Sony burst's shots share both. A file with another basename is read once, only when an imported file with its size and mtime has a recorded checksum, and an imported file without one (no exporter hashed it, e.g. rclone or Immich alone) is never matched by content, so a renamed copy of it imports as new; a file whose read fails imports as new with one warn line, `Could not compare <relpath> with an earlier import: <error>; it is imported as new`. The same basename, size and mtime in two folders is taken for a move even when they are two shots (two bodies, a reset counter). The content is read once per worker run (a restart reads it once more), and the worker keeps the hashes of up to 50,000 files it has read this way, the oldest dropped first. "Forget history" on a drop card records the card's newest job as a floor (`volumes.history_floor`, migration 0006), and the ignored-once rule counts only the jobs above it, so the next import lists the folder's ignored files again, as a first import does. Cards keep their full inventory.
  - **Files stay where they are.** By default (`after_import: keep`) AIM never writes into the drop folder and the compose example mounts it read-only; deleting would travel back to the sender under a two-way sync tool. Dedupe makes leaving them safe, provided the writer keeps mtimes (Syncthing and `rsync -a` do; a tool that rewrites them causes re-imports, like a camera with a reset clock).
  - **Only the built-in drop folder has the step (v1.18.1).** A card's source entry must be the built-in drop folder (its settings entry carries `flow: 'drop'`, which the worker removes from the entry of every type that is not built in, a drop-in plugin's included): that is decided in one place (`dropSourceOf` in `after-import.ts`) and enforced again where the exporters are told the policy (`exportSourceOf`) and where the step acts (`DevicesDrop.afterImport`). A card of any other source (a card reader, a camera, an rclone remote, an upload, a fake card, a plugin source) is never moved or deleted from: a stored `move` or `delete` rule on it (written by hand, or kept from an older document) is ignored, the job succeeds, the stored rules are left as they are, and the job log says once `This card's stored after-import rule (<policy>) is ignored: only a drop folder can move or delete its files after an import, so the files stay on the card`. A plugin source gets no step even if its object has `afterImport` and `afterImportFor` methods, and its exporters are not given `ctx.source`.
  - **After import:** the instance's `after_import` (`keep`, the default, `move` or `delete`) and `done_dir` (default `.aim-done`: one hidden folder name directly under the drop folder, so the move is always a rename on one file system and the folder is never a card) say what happens to the files whose own bytes are recorded as copied (below), and a card's rules gain `after_import` with the same values, overriding the instance (the Cards form shows it for a drop card only: inherit, keep, move, delete). The step runs per file when a job ends in success or partial (a retry job's end too), through the job's `job_files` rows: `imported`, or `skipped` as already imported or as a duplicate; never a failed file, a file the job did not list, an ignored one (extension, hidden) or a merged one. Because a `move` or `delete` card's job lists the files an earlier job imported (Rows above), the step takes those too: a re-delivered file, and the leftovers of a folder that was imported under `keep` once its card is switched to `move` or `delete` (taken by the card's next job, which Import ▾ on its Dashboard row starts at once, not by a job already running: the rule is read at a job's start for its rows and at its end for the step). The step holds, moving and deleting nothing, while a settings repair has dropped a destination (an exporter instance that failed its schema, an `exporters` field that is not a list, or a settings document that could not be read; a dropped transform, notifier or source does not count): the files were proven only against the destinations that survived, so the job gets one `warn` line saying why, the Folder exporter's link fast path is off for it, and saving Settings lifts the hold. The step takes a file only when AIM has a record that a copy of its own bytes completed at every enabled exporter of the CARD that keeps a copy (`keepsBytes`: Folder, Media server, rclone, Restic, Immich, Immich (CLI)) and takes the file's kind, the card's resolved instances, not the job's own list; Manifest, Webhook (job manifest) and Script never count, and when no enabled instance of the card keeps bytes for the kind the file stays (the rule is never satisfied vacuously). The proof is a `done` `export_results` row for the file's own bytes (variant empty) for each such instance, over all jobs of the card; a `skipped` result (a copy a destination found already there) never counts. A duplicate, and a renamed copy proven equal by content (the same XXH128), are taken when a file with those bytes landed that way; a copy matched by name alone, a member a merge replaced, an original a transform with "Keep original" off replaced, a file only some exporters received and a file found at the destination are not taken and stay. A sidecar is OWED when at least one enabled instance of the card that takes the clip's kind can place it under its config (`placesSidecar`: Folder, Media server and rclone with the rule that would place it; Immich, Immich (CLI) and Restic place none). An owed sidecar follows its clip only when every such instance recorded having placed it (`sidecar_copies`: per sidecar and instance, written from `FileResult.sidecars` and `sidecarAt` once the instance's export has finished, with the location, size and XXH3-128 of the copy and the destination, and only while its destination name still holds the card sidecar's bytes); one that is owed and unproven keeps its clip in the folder with it. A sidecar no enabled destination copies is not part of the proof: under `move` it moves with its clip, under `delete` it stays, because AIM never deletes bytes it did not copy. A clip and its sidecars are one group, found in the drop folder by the pairing table (so a Retry, a clip imported earlier and a duplicate are judged with theirs): a sidecar and every clip it pairs with stay together when any of them stays (failed, partial, pending, merged, found at the destination, accepted by no exporter, or changed), and the group is checked whole before its first file moves (the done-folder half for `move` only). The group acts as a unit and stops at its first member that stays; what stayed behind a moved file is logged as split. When an owed sidecar has no standing record and EVERY clip it pairs with is an earlier import or a duplicate whose own proof stands (a group that mixes in a clip of this job, or a clip that will not go, is judged by its records only and the pair stays), the step has the destination place it first, beside the clip's recorded copy, where that destination's own import would have put it and never over an existing name; a Folder, Media server or rclone destination can, and a copy that cannot be made leaves the pair (see operations.md, "After import: move or delete"). The job log says how many files were kept ("N kept (not at every destination)"). The record is read from `export_results` and `sidecar_copies`. A proof from the step's own job needs no look. A proof from an EARLIER job stands only for the destination the instance has now (its identity: the root, the rclone `remote:path`, the restic repository, the Immich server) and, at a Folder or Media server, only after the step looked at the file again: a regular file at the recorded path under a current root, with the recorded size and XXH3-128, whatever the collision rule now says; a record with no destination, hash or location is refused. rclone, restic and Immich proofs are trusted by identity. A file removed or replaced after that look is not noticed. A file that is no longer the one the job read (another size or mtime) stays. `move` renames `<card>/<relpath>` to `<drop dir>/<done_dir>/<card>/<relpath>` (the root card's files to `<done_dir>/<relpath>`), folders made as needed, a name already there getting `_1`, `_2` before the extension as the Folder exporter does; `delete` unlinks. A file is moved only into a folder proven inside the drop folder AFTER that folder existed (a done folder or a subfolder may be a link that leads anywhere; the step proves each folder's real path before it writes in it, asks again for one it made, looks at where the file landed and puts it back when the folder was swapped for a link meanwhile, and names a file it could not put back on a line of its own in the job log), and `move` and `delete` need a drop folder AIM can write to, proven by writing: a hidden file `.aim-write-test-` and 16 hex digits is made and removed in the folder (at save, before a scan of a source that takes files, at most once per rescan interval, and before the step), where the system's own answer was trusted before. The folders the step emptied are removed, and the card folder itself when it is empty and the instance is not continuous; a folder holding nothing but the `.aim-ready` marker and known junk (`.DS_Store`, AppleDouble `._*`, `Thumbs.db`, `desktop.ini`) counts as empty and goes with them, while any other file, hidden or not (a sync tool's in-flight `.syncthing.*.tmp`, an FTP server's `.pureftpd-upload.*`), keeps its folder and is never touched. The folder is then walked again and its new fingerprint stored, so what is left is not imported again; a removed card folder leaves the dashboard as any removed folder does. The job log gets one line saying what was done (files already gone, renamed into the export by the Folder exporter, counted apart), a `warn` line instead when some files stayed (with the first error), and a failing step never fails the job. What the step stores as the folder's fingerprint is the folder as it was left only when it now holds exactly what the job opened it with less what the step took or found gone and its newest mtime has not risen past the job's (so nothing arrived during the job or the step, and a file rewritten in place at the same size with a newer modified time counts as arrived); otherwise the job's own revision is stored, so the next walk sees the change and a new job imports the arrival. The step refuses to run, with a warn line and the files staying, when the card folder or the done folder leads outside the drop folder through a symbolic link, and a file under a folder that is such a link is not touched. The card's rule is read when the job ends, and the step holds the card's queue slot until the folder answers. Saving `after_import` other than `keep` on an instance proves the folder writable by writing (the hidden test file above) and refuses it with `AIM cannot write to <folder>: <the system's reason>`; a card's rule of `move` or `delete` gets the same test while the card is connected, and is refused with `The drop folder is read-only; mount it read-write, or keep "after import" at keep`, and one saved for an absent card is accepted and fails its step with one warn line per job, the files staying. The compose example keeps `:ro`, its comment saying when to drop it. When the Folder exporter is a file's only destination and the drop folder and the destination share a device, it links the file into the destination and removes the file's drop-folder name once its export succeeded instead of copying it, so the step finds it gone and `move` leaves nothing in the done folder for it (see Built-in: Folder); with a second destination for the file (a recording one included), a row that has derived files still to export, or any link refusal, it copies and the step moves or deletes the original at the job's end.
  - **Continuous mode:** the instance's `continuous` (default off) and `continuous_interval_s` (default 60, 15 to 3600) are for a folder that keeps receiving files, such as a camera's FTP folder (Deployment). Each card is polled every interval, file by file instead of by fingerprint: a file (hidden ones left out) is ready once its size and mtime equal what the previous poll saw, and the first poll of a card readies nothing, so the card shows "Settling…" until the second. The card's fingerprint is that of its ready files (count, bytes, newest mtime), so it moves when a file becomes ready, never while one is being written, and the folder is offered again exactly as a settled one is; the job's session lists only files whose size and mtime still equal the ready ones, so a file being written is never imported, even by Import ▾. Files arriving during a job are in the next batch, the dedupe index makes each import once, and `drop_settle_s` and `drop_rescan_s` do not apply. A done row reads "Receiving — N ready, M settling" while M files are settling (N: ready and not yet offered to a job), the job's own message returning when the note ends; an error row keeps its failure. Capabilities stay all false, so the card is never "Safe to remove". Limits: a visible file that stays unchanged across two polls is ready however it got there, so an upload that stalls for longer than the interval is imported partial (hidden temporary names are not polled; the 15 s floor and a longer interval for slow links are the remedy), and every poll walks the whole folder, which an FTP folder that nothing prunes makes longer over time.
  - **Edges:** deleting a folder during its import fails the job with "Device removed", like a pulled card; files landing during an import wait for the next rescan (the next batch, in continuous mode); a folder exporter root inside the drop folder, or the drop folder inside a root, is a settings validation error, otherwise exports would reappear as drop folders. A drop folder (`AIM_DROP_DIR` or a `drop` instance) whose `dir` clashes with a root already stored is left out like an instance whose config fails its schema: one `system.error` naming the exporter, its root and the folder, the other sources unaffected, and it is built once the roots are apart.
- **Upload source** (`upload`): photos sent from a browser, on a phone or a desktop. The "device" is the sending browser, and the job is an ordinary job from the moment the upload starts, so the Dashboard row, the catalogue, notifications and per-card rules need nothing new.
  - **Cards:** one card per sending browser. The browser keeps a random id in its own storage; the card is `upload-<id>`, its label defaults to what the browser can say about itself (OS and browser, e.g. "iPhone · Safari"; a browser cannot read the device's name), model "Upload", `fstype` `upload`. The nickname is editable on Cards, and the upload panel's "Upload as" chooser lists the existing upload cards (this browser's first) and "New device…", for a browser that has forgotten.
  - **Manifest first:** the browser hashes every picked file (XXH128 with `hash-wasm`, the same digest and text form the worker stores in `job_files.checksum`) and builds the manifest: relpath, size, modified time and hash per file, plus the card and an optional exporter override. Before anything is created it posts the manifest to the check call, which classifies every entry against the card's history (hidden → `ignored/hidden`, extension not in the list → `ignored/file_type`, hash already imported by this card for the exporters in play → `skipped/already_imported` linking the earlier job, else wanted) and answers the counts the panel shows; changing the exporters re-runs it. Start posts the same manifest to the create call: the worker classifies it again, creates the job, records the card, writes the whole inventory as `job_files` rows and answers which files to send. Only wanted files send a byte, and no job exists before Start.
  - **Receiving** is a job phase (`receiving`, like a camera's `downloading`): the browser sends each wanted file in chunks of up to 16 MiB, each a `PUT` with a byte range; the worker appends to `<work dir>/<n>.part`, and when the last chunk lands it hashes the file, compares it with the manifest, sets its mtime from the manifest and renames it into place. A mismatch discards the file and the browser sends it once more, then it is `failed` with "checksum mismatch". Received bytes drive the progress bar, rate and ETA. Cancel discards what arrived. The rest of the pipeline then runs as for a camera download, and the work dir is deleted after the job. There is no "Safe to remove": the row disappears when the job ends.
  - **Resume and patience:** a browser that goes quiet (the phone slept, the tab closed) leaves the job in `receiving`; after 60 s without a chunk the badge turns amber, "Waiting for the browser". The same browser resumes from each file's offset: a backgrounded desktop tab carries on by itself (a phone needs its screen awake, hence the wake lock and the warning), a reloaded page asks for the same photos to be picked again and skips what already arrived by hash. The browser calls finish once it has sent everything it can, so a partial re-pick or an unreadable file ends the wait at once; the waiting row offers "Go on without the rest" to any browser; and after `upload_resume_window_s` without a chunk (default 30 min, counted only while the job is receiving, not while it is queued) the worker finishes by itself. Finishing goes on with the complete files and marks the rest `failed/not_received`; the next upload from that card sends them again. Retry is not offered on an upload job, since its source is the browser: the hint reads "Upload the files again".
  - **Limits:** 10,000 files per upload; free space in the work dir is checked against the bytes to send before anything is sent; one receiving job per card; an upload counts as a job toward `max_concurrent_jobs` and queues like any other.
  - **Safety:** every call is session and CSRF checked. Relpaths with `..`, absolute paths, drive letters or control characters are refused at the manifest. Extensions are checked before any bytes are accepted. The chunk route streams to the worker and sits outside the web's 1 MB JSON body cap.
  - **Browsers and phones:** `<input type="file" multiple>` picks photos and videos everywhere; `webkitdirectory` adds "Choose a folder…" on desktop browsers (hidden where unsupported). The whole panel is also a drop zone: dropped files, or a dropped folder walked with `DataTransferItem.webkitGetAsEntry()` (paths below the folder's name, hidden entries left out; a second dropped folder with the same name, compared without regard to case, goes under `<name> (2)`, a third under `<name> (3)`, each keeping its own spelling), are picked as the inputs' files are; a browser without `webkitGetAsEntry` ignores a dropped folder and says to use the folder button. On Chromium, "Keep a folder…" stores a `showDirectoryPicker({ mode: 'read' })` handle in the browser's IndexedDB (database `aim-upload`, store `folders`: a `crypto.randomUUID()` id, the name, when it was kept and last sent), and the panel's "Kept folders" list offers "Send what's new" (the browser's read permission asked again, the folder walked as a drop is, the files handed to `pick`, so the server's hash check lets only the new ones send) and "Forget"; the folder is stamped as sent when that upload finishes, and the handles never leave the browser. The Photos app on iOS hands the browser a fresh copy of each shot, so its modified time is the pick time, and a HEIC may arrive as a JPEG unless the phone's Photos → Transfer to Mac or PC setting is "Keep Originals"; the hash check copes with both, and EXIF dates still apply. The page asks for a screen wake lock while uploading and tells you to keep the page open and your device awake. The uploader lives in the app shell, so moving between pages does not interrupt it.
  - **Reverse proxies:** chunks are 16 MiB, under Cloudflare's 100 MB request cap; nginx needs `client_max_body_size 20m;` for `/api/uploads`.
- **rclone remote source** (`rclone`): a remote from `rclone.conf` read as a source, which covers SFTP, FTP, SMB and WebDAV servers, a Blackmagic HyperDeck's FTP and cloud camera-upload folders. It is a built-in source type with settings of its own and no environment variable, and it reaches the remote through the worker's one rcd, the one the rclone exporter uses; it polls nothing and reports an error when rclone is not installed.
  - **Settings:** `remote` (a select filled from `GET /api/rclone/remotes`; a bare remote name, never a connection string, as for the exporter), `path` (a folder on the remote, empty for the remote itself), `cards` (`folders`, the default, or `whole`) and `settle_s` (default 60, 1 to 3600). Its capabilities are none of the four: nothing is mounted, it is never a camera, the camera-folder check does not apply, and a finished card reads "Imported", never "Safe to remove".
  - **Cards:** with `folders`, each top-level folder of the path is one card: volume ID `rclone-<remote>-<folder name>`, label the folder name, vendor the remote, model "rclone remote", `fstype` `rclone`, size the folder's bytes at the last listing. Files directly in the path and hidden folders belong to no card, and a folder holding no file is not one. With `whole` the path is one card, named for the path's last folder (`root` when the path is the remote itself) and holding every file below it, those at the top included. A file's relpath is relative to its card.
  - **Listing and settling:** the remote is listed through rcd (`operations/list`, recursive, files only, with each file's ModTime) at most every 10 s, whatever the poll interval; in between `poll()` answers from the last listing. A folder is offered once its listing (every file's relpath, size and modification time) has stayed the same from the first listing that showed it to the latest for `settle_s`; a size or time that changed, a new file or a vanished one starts the wait over. A folder that is not offered is simply absent from the poll. A card a job holds open stays offered while the job runs; if the folder changed meanwhile it leaves once the job lets go and returns as a new card when it has settled, and that job imports only what is new. Dedupe is the usual `(volume_id, relpath, size, mtime)`, with `mtime` from ModTime in epoch ms, so a second poll of an imported folder offers the same card and nothing new to import.
  - **Downloading:** like a camera, nothing is read in place: the job's `downloading` phase copies the files into the work dir under their relpaths (`operations/copyfile`, four at a time, rclone's post-transfer checksum check on), starting the next group only when the importer asks for more, and a cancel stops the copies still running. A relpath that could write outside the work dir is refused. Nothing on the remote is deleted, moved or written: only listings and copies out of it are asked.
  - **Failures:** a listing that fails (rclone missing, rcd not started, a remote `rclone.conf` does not have, a refused login, a missing path) rejects the poll, which raises one `system.error` per failing streak (`Source "<name>" (rclone) failed to poll: ...`) and keeps the other sources polling; the same error answers every poll for 30 s before the remote is asked again. Every rc call the source makes is bounded (30 s, a listing 60 s) and a call that outlives its bound is that error, so a remote that hangs cannot stall the card reader or the camera, which the device manager polls in turn.

## Import pipeline

Each job runs scan, then diff, then dates, then thumbnails (section 6 below, which runs before any copy), then export, then record, then unmount. A file is marked imported only after every enabled output has succeeded for it. An upload job scans its manifest, then spends a `receiving` phase while the browser sends the new files, and the rest follows.

**1. Scan**

- Walk the known camera folders (`DCIM`, `PRIVATE/M4ROOT`, `PRIVATE/AVCHD`, `XDROOT`, `CONTENTS`, the audio recorders' `FOLDER01` to `FOLDER10`, `STEREO`, `4CH` and `MULTI`, a RED `.RDM` folder, a Blackmagic `.braw` file at the top level), or the whole volume if `require_dcim` is off or the source has no `cameraFolders`; files outside them get no row. Skip hidden files, and the three folders Windows keeps at the top of a volume, `System Volume Information`, `$RECYCLE.BIN` and `RECYCLER` (any letter case, on every platform and for every source, v1.18.1): only the FIRST path segment is looked at, so a folder of that name deeper down, or a longer name that starts with one (`RECYCLER copy`), is read; a file at the top level with one of those names is skipped too. Where the scan lists them (a card or camera read whole, because Only camera folders is off or it has no camera folder; an upload; a drop folder that is not in continuous mode) their files get a row, `ignored` / `hidden`, and are never read; on a card or camera read for its camera folders, and in a drop folder in continuous mode, they get no row at all. Files already imported from such a folder stay in the index. A drop folder is always walked whole; an upload is not walked at all, its manifest is the inventory.
- Keep files whose extension (case-insensitive) is in the `extensions` setting.
- Default extensions: `jpg jpeg heic heif png dng cr2 cr3 nef arw raf orf rw2 mp4 mov mts m2ts insv insp mxf braw r3d crm nev avi mkv 3gp 360 hif mpo gpr iiq 3fr fff pef nrw srw rwl x3f wav bwf flac mp3 m4a`. Leave out `lrv` and `thm` (GoPro proxies and thumbnails) and `ari` (ARRI media needs Codex's own software to read). Video among them: `mp4 mov mts m2ts insv avi mkv 3gp mxf braw r3d crm nev 360`; audio among them: `wav bwf flac mp3 m4a`; every other type is a photo. A file has one of three kinds, photo, video or audio, by its extension. The pro and RAW types came in 1.13: `mxf` (Panasonic P2, Sony XDCAM), `braw` (Blackmagic), `r3d` (RED), `crm` (Canon Cinema EOS), `nev` (Nikon), `360` (GoPro Max), `hif` (HEIF), `mpo` (3DS) and the RAW formats `gpr iiq 3fr fff pef nrw srw rwl x3f` (a `raw_subfolder` layout puts them with the other RAW files). Audio recorders came with 1.13 too (see Audio below).
- A stored `extensions` that equals the previous default (`jpg jpeg heic heif png dng cr2 cr3 nef arw raf orf rw2 mp4 mov mts m2ts insv insp`) is the default saved long ago, not a choice: it reads as the current default, and the next save of Settings stores it. Any other stored list is left alone; Settings then says "Your list leaves out types AIM now imports by default: …" and offers a button that adds them to the field (unsaved until Save). A per-card `extensions` override is a different setting and is never migrated.
- **Audio.** A field recorder (Zoom, Tascam) writes `.wav`, `.bwf`, `.flac`, `.mp3` or `.m4a` takes into its own folders (above). An audio file is dated from its Broadcast Wave `bext` origination date and time as written (the recorder's wall clock, no zone, like EXIF); a file with no such chunk takes its modified time, and the usual "no usable date" and "suspicious date" rules apply. A `.wav` that shares a folder and stem with a photo or a video is that file's sidecar (a camera's voice memo: `DSC00001.JPG` with `DSC00001.WAV`), whether or not sidecars are copied, and is never imported as audio; a `.wav` with no such parent is audio. Two audio files with one stem are both audio. Audio has no thumbnail, and that is no error. A Zoom card is recognised by its folders; a Tascam DR card keeps its takes in `MUSIC`, a folder every phone, stick and MP3 player has too, so `MUSIC` is not a known camera folder (its library would import under the defaults) and a Tascam card is imported by a manual Import (which reads it whole for that job) or with "Only camera folders" off for that card (a per-card rule). An m4a's zoneless QuickTime date is read as UTC and shown in the worker's zone, like a video's (ExifTool gives audio no zone, so AIM supplies the UTC).
- **Sidecars and camera proxies.** One table (the pairing table, `apps/worker/src/scan-pairing.ts`) says which files belong to a clip; the scan marks each such file `ignored` with the reason `sidecar` and, when the clip is pending, lists it on the clip (`ScannedFile.sidecars`, relpaths under the card, in the clip's folder or another). A clip is a photo or video the job imports; matching is case-insensitive, by folder and stem (the Sony and P2 rows also where a card sits below other folders, as in a drop folder). Rows: any device, `<stem>.xmp` and `<stem>.wav` in the same folder (a `.wav` is a sidecar only beside a photo or video; two audio files with one stem are both audio); Sony XAVC S, `PRIVATE/M4ROOT/CLIP/C0001.MP4` with `CLIP/C0001M01.XML` and the proxy `SUB/C0001S<nn>.MP4`; Sony XDCAM, `XDROOT/Clip/C0001.MXF` with `Clip/C0001M01.XML` and the proxy `Sub/C0001S<nn>.MP4`; Canon Cinema EOS, `<clip>.MXF` with `<clip>.XML` in the same folder; Panasonic P2, `CONTENTS/VIDEO/0001AB.MXF` with `CLIP/0001AB.XML`, `AUDIO/0001AB<nn>.MXF`, `ICON/0001AB.BMP` and the proxy `PROXY/0001AB.MP4`; GoPro, `GX010001.MP4` (or `GH`) with `GX010001.THM` and the proxy `GL010001.LRV` (an older model's `<stem>.LRV`); DJI, `DJI_0001.MP4` with `DJI_0001.SRT` and the proxy `DJI_0001.LRF`; Blackmagic, `<clip>.braw` with `<clip>.sidecar`; iPhone, `IMG_0001.HEIC` with `IMG_0001.AAE`; RED, the clip's first segment `<clip>_001.R3D` with `<clip>.RMD` (beside the segments, or in the `.RDM` folder). A file of a type the job imports (a `.wav`, a proxy `.MP4`, a P2 audio `.MXF`) is still a sidecar when it pairs, whether or not the `sidecars` option is on, and is never imported alone (an upload lists them too: the browser sends a pending clip's sidecars, and a P2 audio channel travels as its clip's essential sidecar); one that pairs with nothing is imported as before. A rule can be **essential**: the file is part of the clip itself, not an extra. The P2 `AUDIO/*.MXF` channels are the only ones. The Folder and rclone exporters copy an essential file with its clip whatever their `sidecars` option says (Folder reads the copy back under any `verify` but `off`), the scan keeps classifying it `ignored` / `sidecar`, and the optional `CLIP`, `ICON` and `PROXY` files still follow the option. Essential files count in `bytes_total` and in each destination's free-space check; one that cannot be copied fails the clip for that destination (`failed`, the job `partial`, and a retry copies it), while a failed optional sidecar is only a warning. A retry scans with the original job's rule. A file of a type it does not import pairs only when sidecars are on, else it is `ignored` as a `file_type` (a `support` file under a camera folder, below), as is an orphan; an upload's `.xmp` with no photo in the pick is one too. A camera-made proxy (a `role: proxy` row) is also named on its clip as `cameraProxy`, so the planned proxy transform can use it instead of encoding one. An already-imported clip lists none and its sidecars stay `ignored` rows. The browser upload's check call pairs the pick with the same table (the scan's `attachSidecars` over the manifest) and sends a pending clip's sidecars with it (they are in `send`); it answers `ignored` with the reason `sidecar` only a sidecar whose clip is already imported, and with `same_path` (or `same_path_essential` for a P2 audio channel, whose clips then fail at the exporter rather than import without it) a sidecar whose own path or clip's path was picked more than once; the job log gets a warning line for each of those, `Sidecar <relpath> or its file was picked more than once under one path; it is not sent`. When an essential file's name in a destination is held by another file of a different size, Folder and rclone alike copy it under the next free `_n`, as a clip does, instead of failing the clip; an optional sidecar in that place is a warning that names the file. A Blackmagic `.sidecar` sits at the top level, outside every camera root: a top-level file whose type some row matches is kept aside during the walk and listed only if it pairs with a clip inside the roots.
- **Support files.** A file under a camera root that is not hidden and that nothing else claimed (not an importable type, not paired as a sidecar: Sony's `MEDIAPRO.XML`, P2's `LASTCLIP.TXT`, an AVCHD playlist or index, a Canon `.CIF`, an orphan `.THM`) is a **support** file, and so is a top-level regular file of a volume that has a camera root at its top level (a P2 card's `LASTCLIP.TXT` sits beside `CONTENTS`; the root directory is already listed to find the roots, so nothing outside the roots deeper than the top level is read, hidden files stay out, and a volume with no camera root at its top level lists none). With "Only camera folders" off for a card that has camera folders the whole card is the tree: every non-hidden file nothing else claimed is a support file, at any depth (Sony's `MP_ROOT` and `AVF_INFO`). In a drop folder, a subfolder that holds a camera root below the drop card's top level (`holiday/Trip/DCIM/…`) is a card of its own: its top-level regular files and the unclaimed files inside its roots are support files too, and a folder beside the roots is not. A support file is `ignored` with the reason `support` (an upload, which has no camera folders, still says `file_type`). It is inventoried and deduped like media (the index records it once an instance copied it), but only an exporter instance with the Folder option `copy_all_files` and a folder template that holds `{card_path}` is ever handed it (`MediaFile.support`; under a date layout the option copies the sidecars and the job log says once that the support files are left); it is verified like media (`verify`) and listed in `write_manifest` like media. It never counts as a photo, video or audio, never gets a thumbnail or a catalogue row, and its row stays `ignored` / `support` after a copy (a failed copy shows `failed` / `support`, the job is `partial`, and a retry copies it). Its bytes count in the job's `bytes_total` and in each copying destination's free-space check, and, with the sidecars that landed, in the finished job's `bytes_done`. A row carries a `support` marker from the inventory (`job_files.support`, migration 0008), so a job a crash interrupted still tallies it as support. A second import of the same card copies none, since every instance that copies all files has the file; an instance added later copies it. A support file is dated by its modified time (no EXIF is read).

**2. Diff (dedupe)**

- Key = `(volume_id, relpath, size, mtime)`. Cameras reset counters, so `DSC_0001.JPG` repeats; size and mtime separate those.
- **A clock shift (v1.18.1, every platform).** A FAT or exFAT card stores local time with no zone, so a PC that reads it with another zone offset than before (a clock change on Windows, or a Linux and a Windows AIM reading one card) sees every file's mtime moved by a whole number of quarter-hours and would import the card again. A file on a session read in place (a card reader, a fake card, a drop folder) with no exact key is therefore compared with the files some job imported from the same card: if one has the same path and size and an mtime that differs by a whole number of quarter-hours, 26 hours at most either way, AIM reads the file, hashes it (xxh128) and counts it as already imported only if the hash equals that file's recorded checksum; it then remembers the new time as a second index row (the remembered row's job, import time, checksum, body and instance records copied under the new mtime, in one transaction, no `job_files` row), so the next plug is an exact-key hit that reads nothing. The hash is required: size and time alone would skip a new picture that a camera wrote under a re-used fixed-size RAW name. The rule is strict about doubt, and a doubtful file is imported again, unread: only an `imported_files` row whose own `job_files` row is `imported` is a remembered file (a merged member, a file found at the destination, a duplicate, a failed or partial file is not proof that its own bytes were imported); the candidates must all carry one and the same non-null checksum (a row with no checksum, or rows that disagree, leave the file new and unread); a file that cannot be read stays new. It never deletes, moves or changes anything on the card, and a drop folder's After import takes a recognised file only under the proof any renamed copy needs (its bytes at every destination that keeps them). The job log says `N files recognised by content after a clock or time-zone change`. A retry's scan does not use the rule.
- **Identical content from one camera body is a duplicate.** A camera with two card slots in backup mode writes every shot twice. Once the dates are read and before any transform or exporter, the importer skips a file whose xxh128 equals that of a file already imported from the same body: `skipped` / `duplicate`, at every destination, copied nowhere, with no export result. The body is the EXIF serial (`SerialNumber`, `BodySerialNumber`, `InternalSerialNumber`, `CameraSerialNumber`, the first present); make and model do not identify one. Only files of equal size can match, so only they are read for the check (from the work dir for a camera download, from the card otherwise; a camera is never read twice): in one job any two files of equal size, whether or not they carry a serial, since one job is one camera, and across jobs a file with a serial against the `imported_files` rows of its body and size that hold a checksum (migration 0009 adds `checksum` and `body`, with an index on `(body, size)`; older rows hold none and match nothing). The first of a pair by relpath is kept; the row's `error` names the twin (`<relpath>`, or `<relpath> (job <id>)` for an earlier import, whose id is also the row's `previous_job_id`). A file with no checksum from any exporter gets one at the end of the job when it has a body (Folder and Immich give theirs). A duplicate of a file of the same job enters `imported_files` at the finish and only if that file landed; if it failed, the duplicate stays out of the index and the next import of its card treats it as new. A duplicate of an earlier job's file is indexed at once. Two different files that render to one path both land, the second as `_1`. A retry and a known file re-run for new exporters are not checked.
- A known file runs only for the job's exporter instances that have no record of it in `imported_file_exporters`. With none missing it counts as skipped. A key in `imported_files` with no per-instance row (indexed before migration 0003) counts for every instance. Never re-import a file to an instance that has it; a new instance gets it on the next insert.
- An upload card checks the hash first: a manifest entry whose XXH128 matches a file this card imported before resolves to that file's key, and the per-instance rule above applies to it, whatever name or modified time the browser reports. Phones hand the browser fresh copies with new modified times, so the key alone would not catch a repeat.

**File states**

Every file found on the volume gets a `job_files` row, including skipped and ignored ones. Each job's history is therefore a full inventory of the card at import time, not just what was copied. A drop-folder job is the exception: it lists only the files it acted on (new, failed and ignored, each ignored file once per card), and the already-imported files, and the ignored ones an earlier job listed, are counted as skipped without rows, because the folder is permanent and would be re-listed on every change. The exception is a card whose after-import policy is `move` or `delete` when the job starts: its job also lists the already-imported files its step takes (see Drop source: Rows).

| State | Reason | Meaning |
| --- | --- | --- |
| imported |  | New file; every enabled exporter succeeded (or found it already there) |
| partial |  | New file; at least one exporter failed. Retryable |
| failed | `read_error` or exporter errors | Couldn't be read, or every exporter failed |
| failed | `not_received` | Upload: the browser never sent it within `upload_resume_window_s`; the next upload from that card sends it |
| skipped | `already_imported` | Dedupe key matched an earlier job; links to that job |
| skipped | `at_destination` | An identical file was already at the destination or on the server |
| skipped | `duplicate` | Its content is identical to a file already imported from the same camera body, in this job or an earlier one (a dual-slot camera's second copy); copied nowhere. The Files tab says "Identical to <name>", or "Identical to <name> (job <id>), already imported" when the earlier job is known |
| skipped | `not_taken` | No exporter instance of the job takes this kind of file (Immich, for one, takes photos and videos but not audio); the Files tab says "No exporter of this job takes this kind of file." Listed and counted as skipped, never a failure; it stays out of the dedupe index, so an instance added later imports it |
| ignored | `file_type` | Extension not in the import list (e.g. `.TXT`, `.CIF`) outside the camera folders, or in an upload; under a camera folder such a file is `support`, and so is any such file of a card with camera folders when "Only camera folders" is off (the whole tree), a top-level file beside a camera root and, in a drop folder, a file beside or inside a camera root below its top level |
| ignored | `support` | A file under a camera folder that is neither media nor a sidecar (`MEDIAPRO.XML`, `LASTCLIP.TXT`, an AVCHD index, a Canon `.CIF`, an orphan `.XML` or `.THM`). Copied only by an instance with `copy_all_files` and a `{card_path}` layout, which leaves the row `ignored`; not a photo, video or audio, no thumbnail, no catalogue row |
| ignored | `sidecar` | A file the pairing table puts with a clip: its `.xmp`, a camera's metadata, thumbnail, GPS track, edit list or proxy, a voice memo `.wav`, a P2 audio channel. Listed on the clip when it is pending and copied by an exporter whose `sidecars` option is on (an essential file, a P2 audio channel, is copied whatever the option says); not counted as imported and not in the dedupe index |
| ignored | `hidden` | Hidden or system files (`._*`, `.Trashes`, camera index files) |
| cancelled |  | Not processed because the job was cancelled |

- Ignored files are recorded with path and size only. EXIF is not read for them, so they cost almost nothing to log.
- The job's counters (on card, imported, partial, skipped, ignored, failed, cancelled) are derived from these rows when the job finishes, and kept on `jobs` for fast catalogue queries.

**3. Dates and metadata**

- Use `exiftool-vendored`, which keeps a long-running exiftool process (`-stay_open`) so per-file reads are cheap. Read with a concurrency of about 4:

```ts
import { exiftool } from 'exiftool-vendored';
const t = await exiftool.read(file.path, { readArgs: ['-fast'] });
const taken = t.DateTimeOriginal ?? t.CreateDate ?? t.MediaCreateDate; // ExifDateTime | undefined
const camera = t.Model;
// on shutdown: await exiftool.end()
```

- Take the first of DateTimeOriginal, CreateDate and MediaCreateDate. Fall back to the file's mtime.

**4. Export**

- Hand the batch of new files and their metadata to each enabled exporter, in the configured order. See Exporters.
- When the folder exporter runs first, later exporters receive the copied paths instead of card paths, so the card can be removed sooner.
- If checksum verification is on, each copy is verified before the next exporter sees it. See Checksum verification.

**5. Record and finish**

- Insert a row into `imported_file_exporters` as each instance succeeds or skips a file, and into `imported_files` once every instance the job ran for it has, so a crash mid-job loses nothing.
- Final job status: `success` (0 failed), `partial` (some failed), `failed` (all failed or a fatal error), or `cancelled`.
- Cancelling sets a flag that is checked between files and between upload chunks. A cancelled job keeps whatever it already completed.
- Run at most one job per volume at a time, with a global limit of 2 concurrent jobs.

**6. Thumbnails (low-res)**

- Right after the dates are read and before anything is copied, the worker makes a 160 px WebP (quality about 60, roughly 3–6 KB) for every file whose date was read: new, found at a destination or skipped as a duplicate. It runs as its own step (the phase `making_thumbnails`) with a concurrency of 2. Each file is read in full once for its XXH128, unless it carries one, and that checksum is the job's from then on (the duplicate check, the destinations that compare, the dedupe index). A file whose content already has a thumbnail of the size is not made again. A job that fails or is cancelled afterwards keeps its thumbnails.
- Photos and RAW files: extract the camera's embedded preview with exiftool (`-PreviewImage`, falling back to `-ThumbnailImage`), so no RAW decoding is needed, then resize with `sharp`. HEIC and PNG files go straight through `sharp`.
- Video: grab one frame at 1 s with `ffmpeg`, which is included in the image for this. If it fails, the UI shows a plain "video" tile.
- Audio has no thumbnail: the step skips it without a warning and leaves it out of the count ("Made N of M"); the UI shows a plain "audio" tile.
- Stored by content at `/config/thumbs/by-checksum/<size>/<first two characters of the checksum>/<checksum>.webp` (renders wait in `/config/thumbs/tmp`), one file per content and size, shared by every job, and flagged on `job_files.thumb` (the size; 0 for none) with the file's `checksum`. 10,000 files is roughly 50 MB.
- The web app serves them from `GET /api/thumbs/{file_rowid}` with `Cache-Control: immutable` (session required).
- Settings: `thumbnails` (on by default) and `thumb_size` (default 160). A "Clear thumbnails" button sits under Account and storage.

## Exporters (plugin system)

Every output is an exporter plugin behind one interface. v1 shipped three: Folder, Immich and rclone. That includes the folder copy, so the core never special-cases a destination. Immich is a plugin like any other, and adding PhotoPrism, native S3 or Nextcloud later means adding one file.

**Interface** (`packages/core/src/plugins.ts`)

```ts
export interface ExporterType<C extends z.ZodType = z.ZodType> {
  pluginKind: 'exporter';            // the loader routes a drop-in by this (docs/plugins.md)
  typeId: string;                    // 'folder', 'immich'
  displayName: string;               // 'Folder', 'Immich'
  config: C;                         // zod schema -> validation + UI form (z.toJSONSchema)
  producesLocalCopy?: boolean;
  takes?: readonly MediaKind[] | ((config: z.infer<C>) => readonly MediaKind[]);  // the kinds it receives; absent = ['photo', 'video']
  supportsTest?: boolean;
  hint?: string;                     // a sentence Settings shows under each instance's name
  create(instanceId: string, config: z.infer<C>): Exporter;
  validate?(config: z.infer<C>, settings: AppSettings): SourceConfigProblem[] | Promise<SourceConfigProblem[]>; // on save (optional)
}

export interface Exporter {
  validate(ctx?: Pick<ExportContext, 'bytesTotal'>): Promise<string[]>; // at job start, and again at the instance's turn
  test?(): Promise<TestResult>;                        // "Test connection" button
  export(files: MediaFile[], ctx: ExportContext): AsyncIterable<FileResult>;
  afterJob?(ctx: ExportContext, results: FileResult[]): Promise<void>; // once per job, not for a cancelled one
}
```

- The type's `validate?` hook is the save-time check (the settings form's problems, by field `path`), called by `POST /settings/validate` after the config passed its schema, like a transform's or a source's. The instance's `validate()` runs only at job start (Folder's free-space check needs the job's bytes).

- `MediaFile`: `path, relpath, size, mtime, taken_at, camera, kind (photo|video|audio), checksum?`. Also `sidecars?` (relpaths of the files that belong to it, which may be in other folders of the card) and `cameraProxy?` (the one of them the camera made as a low-resolution copy).
- `takes`: the importer never hands an instance a kind its type does not take and owes no result for it. Folder, rclone, Webhook (job manifest), Script, Manifest and Restic take all three kinds; Immich and Immich (CLI) take photos and videos; a drop-in that says nothing takes photos and videos only. `takes` may be a function of the instance's parsed config: Media server takes videos, and photos when its `photos` is on. A file no instance of the job takes is `skipped` / `not_taken` and does not fail or partial the job: a card of recorder takes imported to Immich alone ends `success` with every take skipped.
- `ExportContext`: `job_id`, `volume`, `cancelled()`, `progress(bytes, current_file)`, `log`, and `render(template, file)` for the shared token engine. Also `signal`, `host`, `appVersion` and `earlierResults(file)`: what the instances that ran before this one in the job reported for the file (`{ exporter_id, status, location?, verified?, error? }`, in the order they ran, never the instance's own, a derived file's apart from its source's; in a Retry first what the jobs it retries landed for the file, oldest job first, then this job's earlier instances), for an exporter that describes the job's destinations.
- `FileResult`: `file, status (done|skipped|failed), location, error`. `location` is the final path or remote ID shown in the job detail.
- Exporters yield results as they go, so progress and `export_results` rows stream. Batching is internal (Immich chunks 100 files per CLI call).

**Registry and discovery**

- Built-ins live in `apps/worker/src/exporters/` and are listed in a static registry array. Plugins load only in the worker; the web app fetches their config JSON Schema from the worker to build the settings forms.
- Third-party plugins: drop-in ESM files (`.mjs`, default export an `ExporterType`, `TransformerType`, `NotifierType` or `SourceType`) in `/config/plugins/`, loaded at startup with `import(pathToFileURL(f))`. They are validated against the interface before registering; a source type must also declare its four capabilities.
- Load errors are logged and shown on the Settings page; a broken plugin never stops the app.

**Instances**

- Settings hold a list of exporter instances, not one mode. You can run two folder exporters (NAS and backup drive) or two Immich servers.
- Instance shape: `{id, type, name, enabled, order, config}`.
- Run instances in `order`. An instance with `producesLocalCopy` replaces each file's `path` for the instances after it.
- Secret fields are marked `.meta({ secret: true }) in their zod schema`: masked in the API and kept if the masked value is sent back.

**Failure semantics**

- Each instance's result is recorded per file in `export_results`.
- A file is recorded per instance (`imported_file_exporters`) as each one succeeds or skips it, and goes into `imported_files` once every instance its job ran for it has. A new instance, or one a manual import left out, gets the file on the next insert.
- "Retry failed" re-runs only the instances that failed for each file. A job that already has a retry is not retried again; the worker answers 409 `Retried as #N` naming the latest retry of its chain, whatever that retry's outcome. The files a cut-short retry left cancelled are retryable from that retry, for the instances it had planned them for.
- If an instance fails `validate()` at job start, that instance is skipped with an error and the others still run.

**Built-in: Folder** (`folder`)

- Config: `root`, `layout` (see Destination layout), `collision` (`suffix|skip|overwrite`, default `suffix`), `verify` (see Checksum verification), `write_manifest` and `asc_mhl` (see Checksum verification).
- Behaviour: stream-copy with fs.createReadStream / pipeline, hashing on the way. Write to `.part`, `fs.utimes (keep mtime)` on the verified `.part`, then `fs.rename`, and skip if a same-size file already exists. `producesLocalCopy: true`.
- Link fast path: for a file of a drop folder card whose effective `after_import` is `move` or `delete` (the importer sets `ExportContext.source` for drop cards only), when the instance is the sole destination of the file's kind (`source.only`: no other enabled instance of the CARD takes it, a recording Manifest, Webhook or Script included and whether or not the job runs it, so none can fail for it and leave a Retry without the original; and `source.derived` does not list the file's row, because a derived file that fails is made again from the original), `file.path === file.sourcePath` (the first instance to make a local copy), no settings repair has dropped a destination (the policy the exporters are told is `keep` while one has) and `stat(src).dev` equals the destination folder's, the exporter does not copy: `hashingLink` hard-links the source to a hidden `.part` beside the final name (any link error, such as EXDEV, EPERM, EACCES, EROFS or ENOTSUP, touches nothing and the file is copied as usual), refuses a link whose size or mtime differs from the job's read, hashes it in one streamed read (xxh128, SHA-1 when wanted), runs `verify` on the `.part` (so `reread` reads it), applies `utimes` and only then gives it the final name by the collision rules of a copy (link and unlink, else reserve and rename; `overwrite` renames over): the destination is never touched before the file is verified. The clip's source name is removed after every step of the file's export in the instance has succeeded (the manifest line included), and its sidecars' names only after that (a clip that stays keeps its sidecars' names; a clip with a card sidecar the instance owes it but did not place, because its copy failed or was refused or a transform's sidecar took its name, keeps every drop-folder name too, and the step judges the clip with its sidecars); a name that cannot be removed leaves the file `done` and the original for the after-import step, with one `info` line, and the destination is then given a file of its own: the link is turned into a copy that is checked against the file the job read (a changed drop file fails the file and the folder keeps it). A crash before that leaves the source, and the `.part` the next start sweeps is only a second name for it. The result is `done` at the destination as for a copy and `file.path` is the destination. Every other case copies.

**Built-in: Immich** (`immich`)

- Config: `url`, `api_key` (secret), `album_template`, `concurrency` (1–16, default 4), `visibility` (`timeline|archive`).
- Client: `@immich/sdk`, the official TypeScript client. Pin it to the server's major version. `init({ baseUrl: url + '/api', apiKey })`.
- Upload flow:
  1. Immich dedupes by SHA-1, so compute SHA-1 per file. The folder exporter computes it during its copy pass alongside xxhash; otherwise compute it here.
  2. Call `checkBulkUpload` in batches of up to 1,000 `{id, checksum}` items. Files the server already has become `skipped`, with the existing asset ID kept.
  3. Call `uploadAsset` for the rest, with `assetData` from `fs.openAsBlob(path)` and `fileCreatedAt` from the capture date (`fileModifiedAt` from mtime). Pass `xImmichChecksum` so a race with another uploader still dedupes. Limit concurrency with `p-limit`.
- Albums: render `album_template` per file. Find or create albums with `getAllAlbums` / `createAlbum`, cached per job. Then `addAssetsToAlbum` with the asset IDs, including skipped duplicates, so re-imports still land in the album.
- `test()` calls `getServerVersion` and `getMyUser` (which proves the key works) and fails with `Immich server major N differs from AIM's SDK major M; use the Immich (CLI) exporter` if the server's major version differs from the SDK's; each job asks the version once before it reads any file and fails the destination with the same sentence (one warn line in the job log, then every file failed).
- Never deletes anything, on the server or the card.
- Optional `immich-cli` exporter: the same config, but shells out to `immich upload -j`. Useful as a fallback if the SDK and server drift apart. The CLI (`@immich/cli`, one pinned release) ships inside AIM as a dependency of the worker and is started with AIM's own Node; a copy in the tools folder is used instead when there is one.

**Adding an exporter (checklist)**

1. Write an `ExporterType`: a zod `config` schema and a `create()` that returns `validate`, optional `test`, and `export` as an async generator.
2. Add it to the registry array, or drop it into `/config/plugins/` as an `.mjs` file.
3. The UI form, validation, test button, catalogue columns and retry all work automatically.
4. Copy the shared exporter contract test suite (see Testing) and point it at the new type.

**Built-in: rclone** (`rclone`)

Ships in v1 alongside Folder and Immich. One exporter reaches every rclone backend (NAS over SFTP/SMB, S3, B2, Drive, OneDrive and more), and it reuses the `rclone.conf` you already have.

- Config:
  - `remote`: a remote name, picked from a dropdown filled by `config/listremotes`.
  - `layout`: the same folder and filename templates as the Folder exporter (see Destination layout), including `sidecars`: after a clip lands, each sidecar is copied to beside it with `operations/copyfile` (named as the Folder exporter names it; a different file under that name is left alone, an unreadable or failed one is a warning, never a failed clip).
  - `transfers` (default 4), `checksum` (bool, default on), `bwlimit` (e.g. `20M`, or a timetable like `08:00,5M 23:00,off`).
  - `extra_flags`: allowlisted flags only, e.g. `--s3-storage-class`, `--drive-chunk-size`.
- Config file: mount yours at `/config/rclone/rclone.conf` (AIM starts rcd with `--config` pointing there, so a `RCLONE_CONFIG` in the environment has no effect). Mount it read-only if you'd rather AIM never touch it. Remotes with OAuth tokens that refresh need a writable file.
- Engine: AIM starts `rclone rcd --rc-addr 127.0.0.1:5572` as a child process on first use (from `v1.19.5` with a user name and password of its own for each start, in `RCLONE_RC_USER` and `RCLONE_RC_PASS` of the child's environment, no `--rc-no-auth`, and on one free loopback port when 5572 is held; the original design ran it with `--rc-no-auth`), then drives it over its HTTP API instead of parsing CLI output:
  - `operations/copyfile` per file (`srcFs` = the local dir, `dstFs` = `remote:` + rendered dir), run with `_async: true` under a `p-limit` of `transfers`.
  - `job/status` gives the per-file result, and `core/stats` (polled about 1 s) gives byte progress and the current file for the UI.
  - `job/stop` handles cancel.
- Source: the local copy when a Folder exporter ran earlier in the order (`producesLocalCopy`), otherwise the card.
- Verify: with `checksum` on, rclone compares hashes where the backend supports one, and size plus modtime otherwise. The result is recorded in `export_results.verified`.
- Collision: rely on rclone's own skip-if-identical behaviour, so a matching file counts as `skipped`. A different file with the same name gets the `_1` suffix rule, applied before the copy.
- `test()`: `operations/list` on the destination root with `maxDepth: 1`. Shows the remote type and whether the path exists.
- Docker: copy the binary from the official image rather than Debian's older package: `COPY --from=rclone/rclone:<pinned tag> /usr/local/bin/rclone /usr/local/bin/rclone`.
- Tests: integration runs against a `local` remote and an in-process `rclone serve sftp` remote; no cloud credentials needed in CI.

**Built-in: Webhook and Script** (`webhook`, `script`; 1.15)

The escape hatch for anything AIM does not export to. Both take all three kinds, make no copy of their own, run once per job with every file, and share one job manifest (`schema_version: 1`, snake_case, ISO-8601 times): the job (`id`, `volume_id`, `card`, `nickname?`, `started_at`, `host`, `app_version`, `idempotency_key`) and per file (and per derived variant) its `relpath`, `size`, `mtime`, `taken_at?`, `kind`, `variant?`, `derived_from?`, `hashes` (`xxh128?`, `sha1?`) and `locations`, what the instances before it reported (`ExportContext.earlierResults`). Both declare `wantsSha1: true`, which turns `wantSha1` on for their jobs (having no local copy no longer does). The idempotency key is the hex SHA-256 of the job id and the sorted `relpath[/variant]` list.

- Webhook (`displayName` "Webhook (job manifest)", so the pickers do not mix it up with the generic webhook notifier): `url`, `token` (secret, sent as a bearer), `secret` (secret, signs the body: `X-AIM-Signature: sha256=<HMAC-SHA256 hex>`) and `timeout_s` (5–300, default 30). It POSTs the manifest with an `Idempotency-Key`. A 2xx marks every file `done` at the URL; a 208 or 409 marks them `skipped`, which is how a receiver answers a key it has seen and how the contract's second export is met; anything else, or no answer, fails them with the status line or the error. No retries, no redirects. `test()` posts a sample manifest (job 0, `test: true`) and shows the status.
- Script: `script` (a file under `<config>/scripts/`; an absolute path, `..` and a symlink out of the folder are refused on save by the type's `validate`, at job start and by `test()`) and `timeout_s` (10–3600, default 600). It runs through `sys.ts` (never a shell), a `.mjs`, `.cjs` or `.js` under the worker's Node and anything else directly, with the manifest on stdin, the key in `AIM_IDEMPOTENCY_KEY` and a curated environment (`PATH`, `HOME`, the temp dir variables, `TZ`, `LANG`, `LC_*`, `USER`, `LOGNAME`, `SHELL`, the proxy and CA variables, `AIM_PUBLIC_URL`, then `AIM_CONFIG_DIR` and `AIM_JOB_ID`; never `AIM_PASSWORD`, `AIM_USERNAME`, `NODE_OPTIONS` or the worker's other variables). Exit 0 marks every file `done`; a script may print one `{ relpath, status, location?, error? }` line per file to report `skipped` or `failed`; files it names no verdict for get the exit code's, a non-zero one with the last stderr lines. A timeout or a cancel kills the process tree. `test()` checks the file and runs nothing.

**Built-in: Manifest** (`manifest`; 1.15)

Writes the job manifest above to a folder, one file per job, for a record or a spreadsheet. It takes all three kinds and makes no copy of its own; it declares `wantsSha1: true` like the Webhook, which turns `wantSha1` on for its jobs. Because it lists what the instances before it reported, it belongs last in the order: the type carries a `hint` that Settings shows under each instance (`ExporterType.hint` reaches the web as `PluginDescription.hint`), and nothing enforces it, so an instance placed earlier lists only what ran before it.

- Config: `root` (default `/import`; an absolute path under `AIM_ALLOWED_ROOTS`, refused on save by the type's `validate`, checked again at job start and by `test()`; it must exist and is never created), `format` (`json` default, `csv` or `both`) and `name_template` (default `{YYYY}-{MM}-{DD} {card} job-{job}`, rendered with the first file's tokens, the date from its capture time or else its modification time; each `/`-separated part goes through `sanitizeSegment`, so a name stays under the root; `.json` and `.csv` are appended).
- It writes `<root>/<name>.json` (the manifest, indented by two spaces) and/or `<root>/<name>.csv` (header `job_id,relpath,size,mtime,taken_at,kind,variant,derived_from,xxh128,sha1,locations`, one row per entry, RFC 4180; `locations` is `exporter=status[:verified|:unverified][@location]` joined by `;`, with `%`, `;` and `=` in a value written `%XX`; a text cell that begins with `=`, `+`, `-`, `@`, a tab or a carriage return gets one leading `'` inside its quoted field against spreadsheet formula injection, and the reader strips it), each through a `.part` file renamed into place. Every file is `done` with the JSON path as its location (the CSV's for `csv`). Progress is per landed file.
- A second export of a job's files finds the manifest already at the rendered path and trusts the file on disk, not memory: when its job id is this job's, every file it lists is `skipped` with the manifest's path as location and nothing is rewritten; a file it does not list is added to it, earlier entries kept (their `locations` refreshed from what this export knows), and is `done`. A manifest of another job at the path is replaced, and a file that is no manifest is overwritten. The contract fixture omits `breakFile`: a manifest has no per-file failure path. A root that is outside the allowed roots, missing or not a folder, or a write that fails, fails every file with the reason. `test()` checks the root and writes and removes a probe file.

**Built-in: Media server** (`media_server`; 1.15)

Jellyfin, Emby and Plex in one type, for home videos. It composes the Folder exporter (`folderExporter.create(id, <the Folder fields of its config>)`) for the copy, so every result is the Folder's and the location is the destination path, and asks the server to rescan in `afterJob`. `producesLocalCopy: true`, `supportsTest: true`. `takes` is a function of the config: `['video']`, and `['photo', 'video']` when `photos` is on; a photo no other instance takes is `skipped` / `not_taken`.

- Config: the Folder exporter's fields without `write_manifest`, `asc_mhl` and `copy_all_files` (the layout editor and the layout check are the Folder's), plus `server` (`jellyfin`, `emby` or `plex`), `url` (http or https), `api_key` (secret), `library` (the VirtualFolder's `ItemId` on Jellyfin and Emby, the section `key` on Plex; empty until picked) and `photos` (default false). `library` is `.meta({ options: 'test:libraries' })`: `TestResult.options?: Record<string, Array<{ value, label }>>` carries the list from `test()` and SchemaForm renders the field as a select over the instance's last Test result, a text input with the hint "Press Test to load the list" until there is one. `validate()` stays offline (the Folder's checks and a library chosen).
- The key goes in a request header, never in the address, a log or an error: `X-Emby-Token` (Jellyfin also gets `Authorization: MediaBrowser Token="…"`) or `X-Plex-Token`, with `Accept: application/json`. Redirects are not followed.
- Rescan, once the job's files are copied, when at least one file is `done` or `skipped` (a second export rescans, cheaply, so a Retry heals a lost rescan; a job where every file failed asks nothing): Jellyfin and Emby `POST /Items/{library}/Refresh?Recursive=true&MetadataRefreshMode=Default&ImageRefreshMode=Default&ReplaceAllMetadata=false&ReplaceAllImages=false`, one call for the job; Plex `GET /library/sections/{key}/refresh?path=<folder>`, one call per distinct folder the job wrote, one after the other, the first failure ending them. A failed rescan (a non-2xx answer, a timeout of 30 s, a network error, a cancel) is ONE `warn` job-log line, `<Server> rescan of <library> failed: <reason>`: the files stay `done`, the job's status does not change and nobody is notified.
- `test()` runs the Folder's checks first, then lists the libraries (`GET /Library/VirtualFolders` on Jellyfin and Emby, `GET /library/sections` on Plex) and reads the version (`GET /System/Info/Public`, Plex `GET /identity`), each call bounded at 8 s: `ok` with `Jellyfin 10.10.3, 3 libraries; <the Folder's message>` and the list in `options`; a refused key is `ok: false` with `refused the API key (HTTP 401 …)`; a chosen library the server lacks is `ok: false` and still lists; no library chosen yet is `ok` with a warning.

**Transform plugins**

A second plugin type runs *before* the exporters and turns files into other files. Exporters don't need to know about it.

**In v1:** the transform stage, its interface and plugin loading ship, but no built-in transforms do. With none configured, files go straight from the importer to the exporters and the stage costs nothing. A drop-in `.mjs` transform in `/config/plugins/` works from day one. Video proxy / compatible MP4, HEIC/HEIF → JPEG, RAW/MPO → JPEG, the share copy, the metadata stamp, the DNG conversion, the timelapse, the HDR merge, the panorama and the focus stack are the first built-ins, shipped in 1.14 (see Candidate plugins). 1.14 adds the built-in transforms one release at a time: each is a `TransformerType` in `BUILTIN_TRANSFORMERS`, registered as built in the way the built-in exporters are, off until the user adds an instance, and runs its tools through the worker's streaming runner, which stops them when the job is cancelled.

```ts
export interface TransformerType<C extends z.ZodType = z.ZodType> {
  pluginKind: 'transformer'; typeId: string; displayName: string; config: C;
  create(instanceId: string, config: z.infer<C>): Transformer;
  // optional, at save time, after the schema: problems with the config against the whole settings document
  validate?(config: z.infer<C>, settings: AppSettings): Problem[] | Promise<Problem[]>;
  // optional: the type takes one group of files per call; true, or defaults for the instance's `group` settings
  groups?: true | { by?: 'sequence' | 'bracket' | 'folder'; max_gap_s?: number; min_files?: number; same_camera?: boolean };
}
export interface Transformer {
  // yield the original (kept / dropped) plus any derived files, and sidecars of the file: { path, role: 'sidecar' }
  // ctx.signal (an AbortSignal) aborts when the job is cancelled; ctx.progress(bytes) counts the stage's input
  transform(files: MediaFile[], ctx: ExportContext): AsyncIterable<MediaFile | { path: string; role: 'sidecar' }>;
}
```

- Output goes to a per-job work dir (`/config/work/<job>`), cleaned up after the exporters finish.
- Derived files carry `derivedFrom` (the source relpath) and a `variant` token (`proxy`, `jpeg`, `dng`). Layouts can use it, e.g. `{YYYY}/{date}/{variant|default:originals}/{filename}`.
- Each transform has an apply-to filter (photos / videos / audio / extensions; a new one applies to photos and videos) and a `keep_original` flag.
- Failures are per file. The original still flows on to the exporters, and the job is marked `partial`.
- Settings shows one ordered pipeline: transforms, then exporters.
- The files of one shot (a camera's RAW and its JPEG: the same folder and name) are one picture, and its RAW is its best source of metadata (1.16): a single-file transform sees the other originals of its shot as `ctx.sameShot`, a merge (HDR, panorama, focus stack) copies the metadata of its first shot's RAW, the metadata stamp seeds a JPEG's sidecar or copy from its RAW, and the timelapse's MP4 carries the first frame's capture time and camera.

**Built-in: Restic** (`restic`; 1.15)

An encrypted, deduplicated snapshot per job. Takes all three kinds, makes no copy of its own (`producesLocalCopy` unset, and no `wantsSha1`: restic reads no SHA-1, so a Restic instance does not turn `wantSha1` on), `supportsTest: true`. The binary is restic 0.19.1, copied into the image from `restic/restic:<pinned>` (`/usr/bin/restic`) and pinned in the Dockerfile with the SHA-256 of the release's linux `.bz2` files, which the Linux lane downloads, checks and tests against.

- Config: `repository` (an absolute folder path, checked under `AIM_ALLOWED_ROOTS` by the type's `validate` and again at job start and by `test()`; or `s3:`, `b2:`, `rest:` or `rclone:<remote>:<path>`; the rest is refused on save. `sftp:` is refused with "sftp: repositories need an ssh client the image does not have — use an rclone: repository over an rclone sftp remote" (at save by the schema and the type's `validate`, at job start and by `test()`), and so is any address carrying `user:pass@` ("put REST credentials in the REST user and password fields")), `password` (secret), `rest_user` and `rest_password` (optional; the second secret; passed as `RESTIC_REST_USERNAME` and `RESTIC_REST_PASSWORD`), `tags` (templates, default `job-{job}` and `{card}`, rendered with the job's first file, commas become `_`) and `init_if_missing` (default false).
- Every call runs through `sys.ts` with the repository and password in the child's environment (`RESTIC_REPOSITORY`, `RESTIC_PASSWORD`), never in a command line, a log or an error. Inherited `RESTIC_*` and `RCLONE_*` variables are unset (an encrypted `rclone.conf`'s two stay); `RESTIC_CACHE_DIR` is `<config>/restic-cache`; `RCLONE_CONFIG` is `<config>/rclone/rclone.conf` for an `rclone:` repository; `AWS_*`, `B2_*` and the like are inherited, which is how `s3:` and `b2:` get their credentials.
- `validate()` and `test()` run `restic cat config` (30 s; the `restic init` after it gets 120 s, and the job's cancel ends either, `RunOptions.signal`; a job opens once per instance, `validate`, the recheck and the backup sharing one `cat config`, and `test()` always opens afresh): exit 0 opens it; exit 10 (no repository) runs `restic init` first when `init_if_missing` is on (the Test says it created one) and otherwise fails; exit 12 (or "wrong password") fails with "Wrong password for the repository". A missing binary is "restic is not installed".
- One `restic backup --json --verbose=2 --host <volume id> --group-by host --ignore-inode --tag … --files-from-raw -` per job with the files' paths on stdin, each followed by a NUL (restic's `--files-from-raw` contract: a NUL after every path, the last included; a job can hold more files than argv carries). A file that cannot be read is failed before the call as a read error. `verbose_status` gives each file's verdict (`new`, `modified` or `changed` → `done`, `unchanged` → `skipped`), `status` gives progress (`bytes_done` as deltas, capped at the job's total and topped up per settled file), `error` messages with an `item` fail that file as a read error, and the final `summary`'s `snapshot_id` makes the location `<first 8 characters>:<path restic recorded>`. The files settle once the snapshot is saved, since the location names it; no snapshot (a non-zero exit other than 3 with no summary) fails every file with restic's last stderr lines. A second export makes a new snapshot of the same files and skips them.
- Paths: restic records absolute paths and reads each file where it stands when the instance's turn comes: on the card (`/media/aim/<volume id>/…`, the filesystem UUID, stable across mounts) when Restic runs first, at the earlier instance's destination (the Folder's or a media server's copy, such as `/import/…`) when one ran before it. The snapshot's host is the card; `--group-by host` makes restic compare with the card's latest snapshot whatever files it held, and `--ignore-inode` keeps FAT and exFAT inode changes between mounts from reading every file as changed. Those recorded paths are what `unchanged` compares on a later job, so they are stable once a Folder or media-server copy runs before Restic; a camera, rclone or upload file read first from the work folder has a path per job and is reported `done` each time.
- Retention: AIM makes one snapshot per job and never runs `restic forget` or `prune`; keeping or thinning snapshots is the owner's, on the repository and on their own schedule.
- A password or REST password shorter than four characters is not masked in error text (URL credentials always are).

**Candidate plugins (after v1)**

Exporters:

| Plugin | What it does | Priority |
| --- | --- | --- |
| PhotoPrism | Upload via its API, then trigger an index | Medium |
| Nextcloud | WebDAV upload into a user's Photos folder (rclone covers the plain copy) | Low |
| S3 native | `@aws-sdk/client-s3` multipart with checksum metadata; only if rclone's progress isn't good enough | Low |
| Google Photos | Upload into an app-created album; API limits make it backup-only | Low |

Transforms:

| Plugin | What it does | Needs | Priority |
| --- | --- | --- | --- |
| Video proxy / compatible MP4 | One type with two presets. **Proxy:** 1080p H.264 copies of 4K, HEVC or 10-bit clips for scrubbing, editing and sharing, with an optional `.cube` LUT for log footage. **Compatible:** full-resolution H.264 MP4s of files browsers won't play (AVCHD `.MTS`, the 3DS's Motion-JPEG `.AVI`, `.3GP`), repackaged without re-encoding when the video is already H.264 | ffmpeg (in the image) | High |
| HEIC/HEIF → JPEG | JPEG copies of phone HEIC and Canon/Sony `.HIF` stills, with the EXIF copied across so the capture date and camera survive | every system and the Docker image (Linux used Debian's `heif-convert` until `v1.19.0`, sharp's prebuilt libvips cannot decode HEIC): a decoder built into AIM (libheif 1.23.5 as WebAssembly, `libheif-js`, in a Node child per file; pictures to 64 MP, files to 256 MiB, 180 s a file, strict decoding), with no program to install; every system: exiftool | High |
| RAW/MPO → JPEG | The largest JPEG the camera embedded in a RAW file, read the way the thumbnailer already reads it (full size on some bodies, screen size on others; a full-resolution render needs a RAW decoder such as LibRaw), or the left-eye image of a 3D `.MPO` (Nintendo 3DS, Fujifilm W3) | exiftool (in the image) | Medium |
| Share copy | A resized JPEG (long edge configurable) with GPS and other location data removed, for sending or posting. Placed after the HEIC and RAW transforms, it takes their JPEGs too | sharp (in the image) | Medium |
| Metadata stamp | Artist, copyright, keywords, card nickname, job ID, or GPS from a GPX track, written as XMP sidecars. Originals are never written to | exiftool (in the image) | Low |
| DNG conversion | `dnglab` to standardise RAW files as DNG | dnglab (Debian does not package it) | Low |
| Timelapse | Assemble an interval sequence into an H.264 video | ffmpeg (in the image) | Low |
| HDR merge | Merge a bracketed exposure set into one HDR or tone-mapped image | `align_image_stack` and `enfuse` (Debian's `hugin-tools` and `enfuse` packages) | Low |
| Panorama | Stitch an overlapping sequence into one panorama | Hugin's command-line tools (`hugin-tools`, with `enblend`) | Low |
| Focus stacking | Merge a focus-bracketed macro set into one sharp image | `align_image_stack` and `enfuse` | Low |

- **Multi-file merges.** Timelapse, HDR, panorama and focus stacking each need a group of files at once. A transform type that declares `groups` (`true`, or defaults) is called once per group instead of once per file. The instance's `group` settings say how groups form: `by` consecutive shots (`sequence`: a gap of at most `max_gap_s` between neighbours, absent meaning automatic: shots over 60 seconds apart are never one run and each candidate run's gap is 1.5 times its own median interval), the camera's bracketing data in EXIF (`bracket`, falling back to the same second with a different exposure compensation) or one card folder (`folder`); `min_files` (a smaller group dissolves) and `same_camera`. Groups form from originals only, a file is in at most one, and a file in none passes through untransformed. The merged file sits on the row of the group's first file, with that file's relpath as `derivedFrom`; the members the transform yields back are its consumed set and, with `keep_original` off, are dropped for it (those after the first settle `skipped` / `merged`, naming the merged file), while a member it does not yield is left as it is. A throw fails every member for that instance and their originals go on. A transform whose group is not what it makes (the panorama's pictures that do not form one: too few control points, unconnected frames, a failed canvas or crop) returns nothing and logs one warning: the members go on untouched and the job does not end `partial`; a tool crash or a timeout is still a throw. A Retry of a failed merged first row, with `keep_original` off, exports every member's original: the members are planned as files of their own for the instances that failed the merged file, the merge is not made again (a grouped transform takes neither the first file nor its members in that Retry), and each member is recorded as imported when its own copy lands, never without one.
- **Sidecar output.** A transform that has something to say about a file but no new picture (the metadata stamp's `.xmp`) yields `{ path, role: 'sidecar' }`. The stage records it on the real source as `MediaFile.derivedSidecars` (absolute work-dir paths), never as derived media, so it has no row, variant or export result and `keep_original` does not count it. The Folder and rclone exporters copy it beside the file under the file's stem (`<stem>.xmp`; the stamp's `sidecar_naming: full` names it `<file>.<ext>.xmp`) whatever their `sidecars` option says, count it in the job's bytes and list it in an ASC MHL generation; it replaces a card sidecar of the same name, which the stage takes out of `sidecars` and lists in `MediaFile.replacedSidecars`, so an exporter that links the clip into place keeps the clip and that card file together in the drop folder. The Immich exporter sends a `.xmp` as the asset's `sidecarData`; the Immich (CLI) exporter cannot and says so once. A failed sidecar copy is a warning, never the file's failure.
- **Extensions.** The HEIF, MPO and compatible-MP4 rows need `hif`, `mpo` and `avi` (and `3gp`, `mkv`) in `extensions`, or those files never reach the stage. They are in the default list since 1.13; a list saved before then gets them through the stored-default migration or the Settings button (see Scan).
- **Pro footage and stills.** A proxy keeps its source's timecode, frame rate and audio channel count, or editing software will not relink it, and a camera-made proxy (`.LRV`, `.LRF`, Sony `SUB`, P2 `PROXY`, paired with its clip in 1.13 and named `cameraProxy` on it) is used instead of encoding one. HDR video (HLG, PQ, Dolby Vision from phones) and 10-bit HDR HEIF are tone-mapped to SDR, or the copies look washed out. Compatible MP4s get a constant frame rate: phones record a variable one, which drifts out of sync in editors. RAW video (`.braw`, `.r3d`, `.crm`, `.nev`, ProRes RAW) is left out: the image's ffmpeg cannot decode it, and the makers' decoders are SDKs. The share copy converts to sRGB before it removes metadata, or Display P3 and Adobe RGB photos look dull. The metadata stamp writes the IPTC Core fields press agencies read.

## Per-card rules

Any card can override the global pipeline. A camera card can go to Immich plus the NAS, while a drone card goes to a separate folder. Rules are keyed by the volume ID, so renaming the nickname keeps them.

**What a card can override** (anything unset inherits the global setting):

| Setting | Example |
| --- | --- |
| Exporters and transforms to run | Only Folder and rclone for this card |
| Per-exporter layout | Folder template `Drone/{YYYY}/{date}`, for a Folder or a Media server destination |
| Per-exporter Immich album template | `{date} DJI` |
| Per-exporter rclone destination path | `b2:photos/drone` |
| Auto-import | Off: always wait for a manual import |
| Only camera folders | Off, for a recorder or camera that writes somewhere else |
| Extensions | Add `lrv` to import a GoPro's proxy files |
| Clock offset | `+1h` for a camera stuck on GMT |
| After import (drop folder cards) | `move`, while the rest of the drop folder keeps its files |

- Resolution: global settings, then the card's overrides on top. The resolved result is what's saved as the job's `settings_snapshot`, so job history shows exactly what ran.
- New cards: an optional global setting, `ask_on_new_card`, holds a never-seen card in a `waiting` state. Its row offers "Import with defaults" or "Set rules first".
- Validation: overrides are checked against the same zod schemas, and a rule that names a deleted exporter instance is flagged on the Cards page.
- UI: the Cards page shows a card's rules form inline with "inherits: …" placeholders. Device rows on the dashboard show a small "rules" tag when a card has overrides.

## Destination layout

Each folder exporter has a root directory plus a layout, which is a folder template and a filename template. You can pick a preset or write your own. The same token engine also renders Immich album names.

**Root directory**

- `root`: any path inside the container, normally a bind mount such as `/import` or `/backup`.
- Directory picker in the UI: `GET /api/fs/dirs?path=` lists subfolders, restricted to the paths in `AIM_ALLOWED_ROOTS` (default `/import`). In the Windows desktop app (1.19) a folder field (`widget: 'dir'`) is the typed value and a **Choose…** button that opens the system's folder dialog at the field's value (a starting place that is not a plain local path is dropped), and a file field (`widget: 'file'` with an `extension`, today `.cube` for the video transform's LUT) has one for a file; the web's own list is not shown there, and in a browser a file field is a typed path. A value that is an address, such as restic's repository, is typed, and Browse on it opens the allowed roots instead of answering with an error.
- Options: `create_root` (create if missing); `min_free_gb`, a refusal floor (shown as "Refuse below (GB free)"): a job whose root has less free space than that, or than the job's own size, is refused for that destination, and the status strip's low-disk alert is a separate fixed 5 GiB; `require_mountpoint`, which refuses to run if the root is not a mountpoint. That last one catches a NAS that failed to mount and stops files filling the container's disk; the health check (every minute) raises the same fault as a `system.error` ("Destination not mounted"), at most once an hour per root, without waiting for a job.
- `videos_root` (optional): send videos to a different root, e.g. a faster disk for editing.
- `audio_root` (optional): send audio to a different root. With none, audio goes under `root`, in an `Audio/` folder when `split_kind` is on.

**Folder presets**

| Preset | Folder template | Example |
| --- | --- | --- |
| Flat | (none) | `DSC04512.ARW` |
| Year / Month | `{YYYY}/{MM}` | `2026/10/` |
| Year / Month name | `{YYYY}/{MM} {MMMM}` | `2026/10 October/` |
| Month-Year | `{MM}-{YY}` | `10-26/` |
| Year / Date | `{YYYY}/{YYYY}-{MM}-{DD}` | `2026/2026-10-23/` |
| Year / Month / Day | `{YYYY}/{MM}/{DD}` | `2026/10/23/` |
| Camera / Year / Month | `{camera}/{YYYY}/{MM}` | `X-T4/2026/10/` |
| Card / Date | `{card}/{date}` | `Card A/2026-10-23/` |
| Import batch | `{import_date} {card}` | `2026-10-23 Card A/` |
| Card mirror | `{import_date} {card}/{card_path}` | `2026-10-23 Card A/PRIVATE/M4ROOT/CLIP/C0001.MP4` |
| Custom | anything |  |

**Card mirror.** The preset offloads a card's whole tree byte for byte: one folder per import, named by the job's start date (`{import_date}`, so the same card imported on another day lands in a folder of its own, and a card whose tree grew imports only the new files into the same day's folder) and the card, with the card's own folders beneath it (`{card_path}`) and every file under its own name. The clips, their sidecars (each at its own folder: P2 keeps its XML in `CLIP` and its proxy in `PROXY`, Sony its proxy in `SUB`) and the card's support files all land where the card has them, so a spanned clip (P2, XF-AVC, AVCHD, GoPro chapters, RED segments) stays together. The preset ignores `videos_root`, `audio_root`, `split_kind` and `raw_subfolder`: Settings hides those fields while it is chosen. Choosing it in Settings turns `copy_all_files` on (the option stays the user's afterwards); with the option off the preset still keeps the tree for the clips and their essential files. `cardRootFor(root, layout, ctx)` in `@aim/core/layout` is the folder one card's tree starts at, `<root>/<import_date> <card>` for the preset, and the root for every other layout, a template with a date or the camera above `{card_path}` included, since only `{card}`, `{label}`, `{job}` and the import-time tokens are the same for every file of a card (the ASC MHL history of `asc_mhl` sits there).

**Tokens**

| Group | Tokens |
| --- | --- |
| Date (capture) | `{YYYY} {YY} {MM} {M} {MMM} {MMMM} {DD} {D} {ddd} {dddd} {HH} {mm} {ss} {date} {week} {quarter}` |
| Import time | `{import_date} {import_YYYY} {import_MM} {import_DD}` |
| Source | `{camera} {make} {card} {label} {job}` |
| File | `{filename} {stem} {ext} {EXT} {kind} {seq} {variant} {card_path}` |

- `{MMM}` = Oct, `{MMMM}` = October, `{ddd}` = Fri, `{quarter}` = Q4, `{kind}` = photos, videos or audio, `{seq}` = a 4-digit counter within the job.
- `{card_path}` = the file's folder on the card, `/`-joined, one folder level per folder (`PRIVATE/M4ROOT/CLIP`), nothing at the card's root. Each folder is made safe like any token, and a `..` or an absolute path can never lead out of the root (`..` becomes `_`). A notification has no file, so it leaves the token as written.
- Filters: `{camera|lower}`, `{camera|slug}`, `{camera|default:Unknown}`.
- Use `{{` and `}}` for literal braces.

**Filename template**

- Default: `{filename}`, which keeps the camera's name.
- Example rename: `{YYYY}{MM}{DD}_{HH}{mm}{ss}_{stem}.{ext}` gives `20261023_143012_DSC04512.ARW`.
- RAW+JPEG pairs share a stem, so they stay paired after a rename.
- `lowercase_ext`: write `.arw` instead of `.ARW`.

**Splitting**

- `split_kind`: insert `Photos/`, `Videos/` or `Audio/` after the folder template.
- `raw_subfolder`: put RAW files in a subfolder, e.g. `RAW/`, beside the JPEGs.
- `sidecars`: copy the files that belong to an imported clip (the pairing table, see Scan: `.xmp` and `.wav` beside a photo or video, and a pro camera's XML, thumbnail, GPS track, proxy and audio channels, which may sit in other folders of the card) next to it. One with the clip's stem follows the clip's new name; one with a stem of its own keeps its name, and takes the clip's `_n` when the clip got one. Folder and rclone both read this option. At an rclone destination a sidecar never takes the name of a clip of its own job that has not landed yet, and a clip never takes a name a sidecar holds: an optional sidecar is left out (an info line says so), an essential one takes the next `_n`.
- `copy_all_files` (Folder only, default off): copy every file under the camera folders, not only the media and their sidecars. It implies `sidecars`, and it is the only way a **support** file (Scan: `MEDIAPRO.XML`, `LASTCLIP.TXT`, an AVCHD index, a Canon `.CIF`) leaves the card. A support file is verified (`verify`) and listed in the manifest like any copy, and keeps the card's own file name (the filename template, `lowercase_ext`, `split_kind` and `raw_subfolder` do not touch it). It lands where the folder template holding `{card_path}` puts it (the Card mirror preset, or a template of the user's own): only such an instance is handed a support file, and under any other layout the option copies the sidecars but no support file. An instance without the option, or without `{card_path}` in its template, is never handed one: a date-layout instance of the same job receives none.

**Dates**

- `date_source`: `capture` (EXIF, falling back to mtime, the default), `mtime`, or `import`.
- `clock_offset`: per-card correction such as `+1h` or `-3m`, set on the Cards page, for cameras with a wrong clock.
- `unknown_date_folder`: where files with no usable date go (default `Unsorted`).

**Validation and preview**

- The full path must end in a filename token. Each segment is sanitised (`/`, `\`, `:`, control characters removed, trimmed, cut at 240 UTF-8 bytes on a code-point boundary), a segment that Windows reserves (`CON`, `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`, `COM0`-`COM9`, `LPT0`-`LPT9` and `COM¹`-`COM³`, `LPT¹`-`LPT³`, in any case, alone or before an extension) gets a leading `_` on every platform (a trailing dot or space is dropped first), and the resolved path must stay under the root. A root is a POSIX path, a drive-letter path (`D:\Photos`) or a UNC path (`\\nas\share\photos`); roots compare without case on Windows.
- Live preview in Settings (`POST /api/layout/preview`) renders the layout against files from the last job, or built-in samples. It shows a small folder tree, not just one path.

## Checksum verification

The folder exporter can prove every copy matches the card, using XXH3-128 from `@node-rs/xxhash` (`xxh3.Xxh3` streaming hasher). It runs at disk speed. The same read pass feeds Node's `crypto` SHA-1 for the Immich exporter, so the card is read once.

- `verify`: `off`, `stream` or `reread` (default `stream`).
  - `stream`: hash the source while copying; no extra read of the card.
  - `reread`: also re-read the written file from the destination and compare. This catches bad writes and flaky NAS links, at the cost of one extra read of the destination.
- On a mismatch: delete the destination file, retry once, then mark the file `failed` with "checksum mismatch". Never `fs.rename` an unverified `.part` file.
- Store the source hash in `job_files.checksum`. Later exporters can reuse it (an S3 exporter can send it as metadata).
- Optional `write_manifest`: write `.aim-manifest.xxh128` in each destination folder, in `xxhsum` format, so you can check it with standard tools.
- Optional `asc_mhl` (Folder only, default off; turns `verify` on, an `off` is read as `stream`): the proof of copy as an [ASC MHL](https://www.ascmitc.org/) 2.0 history. After each job the instance appends one generation, `<root>/ascmhl/NNNN_<folder>_<UTC timestamp>.mhl`, and keeps `ascmhl_chain.xml` (each generation's C4 ID) beside it. `<root>` is the card's own folder under the Card mirror (`cardRootOf`), else the instance's root (a videos or audio root has its own generation). It is written by `Exporter.afterJob`, which the importer calls once per instance after `export()` ended and every result is recorded, not for a cancelled job and not for an instance that took no file of the job; a throw is a warning in the job log and never fails the job. Each entry is a file of the job that is in the destination and verified (a `done` result, or a `skipped` one found in place by hash: clips, support files, and every sidecar the instance copied), as the destination file is: relative path, size, last-modified time and `xxh128` (the verified hash the exporter already has, else the file is hashed at manifest time: an optional sidecar is copied without verification, so the generation carries the destination's own hash, taken when it is written). The creator info is AIM, its version (`ExportContext.appVersion`), the host name (`ExportContext.host`) and the job id (the creatorinfo comment, `AIM job <id>`). A failed file is left out and the job log says so; so is a file whose name XML cannot hold and a file whose size, time (outside the years 0000 to 9999) or hash the writer refuses; with nothing to record no generation is written. `.aim-manifest.xxh128` is in the generation's ignore list. Generations for one root are written one at a time. `ascmhl-debug verify <root>` (the reference tool) passes on the destination after each job; a job that finds a file already in place (a retry) lists it again as `original`.
- Collision check upgrade: when a same-named file already exists at the destination, compare hashes instead of just sizes before deciding it's a duplicate.
- Show verification status in the job summary as "340 verified", and per file in the file list.

## Notifications

Notifiers use the same plugin pattern as exporters: a `Notifier` base class with a zod `Config`, `test()` and `send(event)`, with instances configured in Settings. Built-ins are ntfy, Gotify, a generic webhook and Apprise.

**Events**

| Event | Default | Fires when |
| --- | --- | --- |
| `job.finished` | on | Status is `success` |
| `job.problem` | on | Status is `partial` or `failed` |
| `card.removable` | off | All exporters done and unmounted ("safe to remove"), or ejected by Windows after a job (the Windows card reader with "Unmount when done" on); never for a drop folder or an upload |
| `card.detected` | off | A camera card is detected, or a new or changed drop folder has settled |
| `system.error` | on | Destination not mounted (a `require_mountpoint` root that is not a mountpoint), disk nearly full (under 5 GiB free), plugin failed to load |

- Each notifier instance chooses which events it receives.
- Message templates use the token engine plus job tokens: `{card} {status} {files_done} {files_failed} {size} {duration} {date_range} {job_url}`.
- Default title: `AIM: {card} imported`. Default body: `{files_done} files ({size}) in {duration}. {files_failed} failed.`
- `job_url` needs `AIM_PUBLIC_URL` set so the link opens the job detail page.

**Built-ins**

- `ntfy`: server URL, topic, optional token. Priority: high for `job.problem`, default otherwise. Adds a click action to `job_url`.
- `gotify`: server URL and app token. Priority setting per event. An event left empty keeps the default or problem level.
- `webhook`: URL, method, extra headers (secret), plus an option to send the raw JSON event body. This covers Home Assistant, Discord via a bridge, and so on.
- `apprise`: an Apprise API server's address, and either a saved config key or the Apprise URLs to notify (a secret); it covers 100+ services.

**Delivery**

- Send asynchronously from a small queue. 3 retries with backoff, timeout 10 s.
- Failures are logged to the job log and shown in Settings as "last delivery failed". They never fail the job.

**The Notifications page**

AIM also keeps its events itself, so they are visible with no notifier configured. The page is a destination of its own (see UI), not a notifier.

- The worker writes a `notifications` row for each event named in `inbox_events` (a setting, default `job.finished`, `job.problem` and `system.error`; an empty list keeps nothing). It writes the row before it queues any instance's delivery, so a notifier that is down never costs an entry.
- The entry's text is fixed, never an instance's templates and without the `AIM: ` prefix. `{card}` is the nickname, else the label, else the volume ID (`Card` when there is none).

  | Event | Title | Body | Level |
  | --- | --- | --- | --- |
  | `job.finished` | `{card} imported` | The counts: `340 files (6.4 GB) in 4 min 12 s.` | `info` |
  | `job.problem` | `{card} import partial` or `{card} import failed` | The reason as a sentence, then the counts and `2 failed.` when any | `warn` for `partial`, else `error` |
  | `card.detected` | `{card} detected` | Empty | `info` |
  | `card.removable` | `{card} safe to remove` | Empty | `info` |
  | `system.error` | `System error` | The message | `error` |

- The entry links to the job (`/jobs/<id>`) whenever the event carries one, including an exporter or transform `system.error`; a card event links to `/cards`; a low-disk or plugin-load error has no link.
- Each instance that takes the event gets a `notification_log` row linked to the entry, written as pending when the delivery is queued and settled when it ends: sent, or failed with its error. At start-up a delivery left unfinished by a crash or restart is marked failed with "Interrupted by a restart".
- An entry is unread until it is marked read (one entry, all up to the newest shown, or by following its link). Read state is global. Read entries stay.
- The history keeps nothing older than 90 days and at most 1,000 entries, whichever removes more, oldest first, read or not. Both limits are constants, not settings. The entry's `notification_log` rows go with it, and so does a log row no entry holds (an event the page did not keep, or an outcome that ended after its entry was pruned) once it is 90 days old. The prune runs at start-up and after each insert.
- Every new entry, every delivery outcome and every mark-read is pushed on the event stream, so the Notifications page, the bell's count, the toasts and the tab icon follow it live.

## Authentication

There is one admin account. Login uses a username and password, with a server-side session in a cookie. Every route except `/login`, `/setup`, `/api/health` and the desktop app's `/api/desktop/proof` requires a valid session (and `POST /api/auth/logout` takes one when there is one).

**First run**

- If `AIM_USERNAME` and `AIM_PASSWORD` are set, create or overwrite the user from them at startup.
- Otherwise, if no user exists, redirect everything to `/setup`. That page creates the account once and then disables itself.

**Passwords**

- Hash with argon2id (`@node-rs/argon2`). Minimum length 8.
- Users can change their password from Settings; the current password is required.

**Sessions**

- Generate a random 32-byte token. Store only its SHA-256 hash in the `sessions` table.
- Cookie: `aim_session`, `HttpOnly`, `SameSite=Lax`, and `Secure` when the request came over HTTPS (honour `X-Forwarded-Proto`).
- Lifetime: 30 days with "remember me", 12 h without. Slide the expiry on a person's activity. Nothing automatic counts: not an open live event stream, not a (re)connect of it, and not a request marked `X-AIM-Automatic: 1` (the event hub's `/api/state` probes, the live log's poll and its re-read when the job ends, a notifications resync); such a request is authenticated in full and moves no expiry. The stream ends within 15 s of its session ending (sign-out, "Log out everywhere", expiry).
- Logout deletes the session row. "Log out everywhere" deletes all of them.

**In the desktop app (1.19)**

- The app's window is signed in by itself. At each start the shell makes a random secret and gives it to the web server as `AIM_DESKTOP_SECRET` (the supervisor removes it from the worker's environment); the window's own session adds it as the header `x-aim-desktop` to every request to its own address, and to nothing else. The web compares it in constant time and treats a request that carries it as signed in with no user, no cookie and no session row: no `/login`, no `/setup`, no user name and no Sign out in the top bar. The CSRF check stays: the window's token is random, made once per start, and put in the page. Before the shell sends the secret anywhere it asks `GET /api/desktop/proof` for the HMAC of a nonce under the secret, so a program that took the port gets neither the secret nor the window.
- A browser signs in with a user name and password as above. In the app that user is created in Settings, Account ("Browser sign-in"): while the secret is set, `POST /api/auth/setup` is `403` for everything but the window (before its `409` test), the setup page shows no form, and the window's own request makes the user and answers `201 {username}` with no cookie. The window has no way to change or reset that password; `AIM_USERNAME` and `AIM_PASSWORD` in the environment the app is started in still create that user, or reset its password, at each start. A server with no `AIM_DESKTOP_SECRET`, the image and a native run included, behaves exactly as the rest of this section says.

**Hardening**

- Rate-limit logins: 5 failures per IP per 15 min, then return 429.
- CSRF: every mutating `/api` call requires the `X-AIM-CSRF` header to match a token issued at login and embedded in the page.
- The Immich API key is never returned to the browser. The API returns `"••••1a2b"`, and saving the masked value keeps the existing key.

**Escape hatch**

- `AIM_AUTH=off` disables login entirely, for setups behind an auth proxy such as Authelia or Tailscale. Log a warning at startup when it's set. With the login off, a request that changes anything must carry an `Origin` whose host and port are the request's `Host`; with `AIM_PUBLIC_URL` set, only that address is answered (`Host` and `Origin`). AIM does not guard against DNS rebinding when `AIM_PUBLIC_URL` is unset. Every response forbids framing (`frame-ancestors 'none'`, `X-Frame-Options: DENY`).

**In Next.js**

- `proxy.ts` (called `middleware.ts` before Next 16) only checks that the session cookie exists and redirects to `/login`. It does not touch the database.
- The real check is a `requireSession()` helper, called at the top of every route handler and in the server layout. It looks up the session in SQLite and returns the user and CSRF token.
- Pages render the CSRF token into the HTML. A small `api()` fetch wrapper on the client adds the `X-AIM-CSRF` header.
- If your existing repos already have a tested session/argon2 module, reuse it as-is and keep it behind the `requireSession()` signature.

## Data model

One SQLite file at `/config/aim.db`, opened in WAL mode. Settings live in the `settings` table as JSON, so a single file holds all state.

Both processes open the same file with `better-sqlite3`, through Drizzle, using the schema in `packages/core`. Migrations are generated by `drizzle-kit` and run by the worker at startup. Write ownership is split by table (see Process model), so the two processes rarely contend. The tables below show the target schema.

```sql
CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  csrf TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  ip TEXT, user_agent TEXT
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,          -- single row: 'app'
  value TEXT NOT NULL            -- JSON: general, exporters[], notifiers[]
);

CREATE TABLE volumes (           -- every card ever seen
  id TEXT PRIMARY KEY,           -- FS UUID; ptp-<serial>; drop-<folder>; upload-<browser id>
  label TEXT, vendor TEXT, model TEXT, fstype TEXT, size INTEGER,  -- fstype is 'drop', 'upload' or 'fake' for the non-mount sources
  nickname TEXT,                 -- user-editable, e.g. "X-T4 card A"
  ignored INTEGER DEFAULT 0,
  rules TEXT,                    -- JSON per-card overrides (see Per-card rules)
  source_state TEXT,             -- JSON for non-mount sources: a drop folder's last imported or cancelled-at fingerprint, with its outcome (migration 0004)
  first_seen TEXT, last_seen TEXT,
  history_floor INTEGER          -- the card's newest job id when "Forget history" last ran; the drop folder's ignored-once rule counts only jobs above it (migration 0006)
);

CREATE TABLE jobs (
  id INTEGER PRIMARY KEY,
  volume_id TEXT,                -- a card's id; no foreign key (migration 0013), so deleting a card keeps its jobs
  trigger TEXT,                  -- auto | manual
  exporters TEXT,                -- JSON list of instance ids used
  status TEXT,                   -- queued | running | success | partial | failed | cancelled
  phase TEXT,                    -- mounting | downloading | scanning | receiving | reading_dates | copying | uploading | finishing
  files_total INTEGER DEFAULT 0, files_done INTEGER DEFAULT 0,
  files_skipped INTEGER DEFAULT 0, files_failed INTEGER DEFAULT 0,
  files_ignored INTEGER DEFAULT 0, files_partial INTEGER DEFAULT 0,
  bytes_total INTEGER DEFAULT 0, bytes_done INTEGER DEFAULT 0,
  photos INTEGER DEFAULT 0, videos INTEGER DEFAULT 0, audio INTEGER DEFAULT 0,
  date_min TEXT, date_max TEXT,  -- capture range, for the catalogue
  settings_snapshot TEXT,        -- JSON of settings used
  message TEXT,
  started_at TEXT, finished_at TEXT
);

CREATE TABLE job_files (
  job_id INTEGER REFERENCES jobs(id),
  relpath TEXT, size INTEGER, mtime INTEGER,
  taken_at TEXT, camera TEXT,
  thumb INTEGER DEFAULT 0,       -- the size of its thumbnail in the store (64-512), 1 for an older per-job file, 0 for none
  checksum TEXT,                 -- xxh128 of source, if verified
  status TEXT,                   -- imported | partial | failed | skipped | ignored | cancelled
  reason TEXT,                   -- already_imported | at_destination | duplicate | file_type | sidecar | support | hidden | read_error | not_received | not_taken
  previous_job_id INTEGER,       -- for already_imported: the job that imported it
  error TEXT
);

CREATE TABLE export_results (    -- one row per file per exporter instance
  job_id INTEGER, file_rowid INTEGER,
  exporter_id TEXT,
  status TEXT,                   -- done | skipped | failed
  location TEXT,                 -- path or remote asset id
  verified INTEGER, error TEXT
);

CREATE TABLE notification_log (
  ts TEXT, notifier_id TEXT, event TEXT, job_id INTEGER,
  ok INTEGER,                    -- NULL while a kept entry's delivery is still being sent
  error TEXT,
  notification_id INTEGER        -- the kept entry (migration 0005); NULL when the page did not keep the event and for older rows; no foreign key
);

CREATE TABLE notifications (     -- what the Notifications page lists (migration 0005)
  id INTEGER PRIMARY KEY,
  ts TEXT NOT NULL,
  event TEXT NOT NULL,           -- job.finished | job.problem | card.detected | card.removable | system.error
  level TEXT NOT NULL,           -- info | warn | error
  title TEXT NOT NULL, body TEXT NOT NULL,
  job_id INTEGER, volume_id TEXT,
  read_at TEXT                   -- NULL while unread
);

CREATE TABLE imported_files (    -- dedupe index
  volume_id TEXT, relpath TEXT, size INTEGER, mtime INTEGER,
  job_id INTEGER, imported_at TEXT,
  checksum TEXT,                 -- xxh128 hex, when known (migration 0009)
  body TEXT,                     -- the EXIF serial of the camera body, when the file carried one (indexed with size)
  PRIMARY KEY (volume_id, relpath, size, mtime)
);

CREATE TABLE imported_file_exporters (  -- dedupe index per exporter instance
  volume_id TEXT, relpath TEXT, size INTEGER, mtime INTEGER,
  exporter_id TEXT,              -- the instance that did or skipped the file
  job_id INTEGER, imported_at TEXT,
  PRIMARY KEY (volume_id, relpath, size, mtime, exporter_id)
);

CREATE TABLE job_log (
  job_id INTEGER, ts TEXT, level TEXT, line TEXT
);

CREATE INDEX ix_jobs_started ON jobs(started_at DESC);
CREATE INDEX ix_job_files_job ON job_files(job_id);
CREATE INDEX ix_notifications_unread ON notifications(id) WHERE read_at IS NULL;
CREATE INDEX ix_notification_log_notification ON notification_log(notification_id);  -- migration 0006
```

- Prune `job_log` for jobs older than 90 days. Keep `jobs` and `job_files` forever; they're the catalogue.
- Prune `notifications` older than 90 days or beyond the newest 1,000, with their `notification_log` rows, and the `notification_log` rows no entry holds once they are 90 days old (see Notifications).
- "Forget this card" in the UI deletes its `imported_files` and `imported_file_exporters` rows, so the next import treats every file as new, and sets its `history_floor` to its newest job.

## API

The API is JSON under `/api`. All routes require a session unless marked public. Live status comes from a Server-Sent Events stream, which pushes changes instantly and is simpler than websockets. Polling `/api/state` is the fallback.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/health` | Public. Returns 200 plus version |
| POST | `/api/auth/setup` | Public, first run only. Creates the user |
| POST | `/api/auth/login` | Public. Body `{username, password, remember}`; sets cookie, returns CSRF token |
| POST | `/api/auth/logout` | Ends this session; `?all=1` ends all sessions |
| POST | `/api/auth/password` | Change password `{current, new}` |
| GET | `/api/state` | Snapshot: devices, running jobs, queue, the unread notification count |
| GET | `/api/events` | SSE stream: `state` first, then `device`, `device_removed`, `job`, `log`, `notification` and `notifications_read` events, and a `ping` every 15 s that carries no state |
| POST | `/api/devices/{id}/import` | Start a manual import; optional `{exporters: [ids]}` override |
| POST | `/api/devices/{id}/unmount` | Unmount now; for the Windows card reader, eject the volume (answers as the worker's route does) |
| GET | `/api/volumes` | Every card ever seen, with job counts |
| PATCH | `/api/volumes/{id}` | `{nickname, ignored, clock_offset, rules}` |
| DELETE | `/api/volumes/{id}` | Delete the card's record and import history; its jobs stay. 409 while an import of it runs or the card is present, 404 unknown. `200 {deleted: {files}}` |
| DELETE | `/api/volumes/{id}/history` | Forget the dedupe index for this card |
| GET | `/api/jobs` | Catalogue. Query: `status, volume, exporter, q, from, to, page, per_page` |
| GET | `/api/jobs/{id}` | Job detail plus summary per exporter |
| GET | `/api/jobs/{id}/files` | Paged list of every file found on the card, with state, reason and per-exporter results (also format=csv, view=tree). Query: `status, exporter, page` |
| GET | `/api/jobs/{id}/log` | Log lines; `?after=<ts>` for incremental reads |
| POST | `/api/jobs/{id}/cancel` | Cancel a running or queued job |
| POST | `/api/jobs/{id}/retry` | New job: failed files, failed exporters only |
| GET | `/api/notifications` | Kept notifications, newest first. Query: `show` (`unread`, the default, or `all`), `event`, `page`, `per_page` (50, at most 200). Returns `{items, total, page, per_page}`; an item is `{id, ts, event, level, title, body, href?, read, deliveries}` and a delivery `{notifier_id, name, type, ok, error?, ts?}`, with `ok` null while it is being sent and a deleted instance shown by its ID with type `unknown` |
| POST | `/api/notifications/read` | Body `{ids: [n]}` or `{up_to: n}`. Marks those entries read; returns `{unread}` |
| GET | `/api/settings` | General settings plus exporter and notifier instances, secrets masked |
| PUT | `/api/settings` | Validate and save; returns errors per field |
| POST | `/api/settings/file` | Build a settings file of the set-up and the cards: locked with a password, or without passwords and keys (the links and topics that work as a password are left out too) |
| POST | `/api/settings/file/read` | Read a settings file into the list of what would come in; writes nothing |
| POST | `/api/settings/file/apply` | Bring in the ticked items and cards of a settings file |
| GET | `/api/plugins` | Exporter, transform, notifier and source types (a source's with its capabilities), with config JSON Schema for the UI forms and load errors |
| POST | `/api/exporters/test` | Body `{type, config}`. Runs that exporter's `test()` |
| POST | `/api/notifiers/test` | Body `{type, config}`. Sends a test message |
| POST | `/api/layout/preview` | Body `{layout}`. Rendered paths and a folder tree for sample files |
| GET | `/api/fs/dirs` | `?path=`. Subfolders under the allowed roots, with free space |
| POST | `/api/uploads/check` | Classify a manifest against a card's history without creating anything. Body `{card: {id, name}, exporters?, files: [{n, relpath, size, mtime, xxh128}]}`, at most 10,000 files; returns `{send: [n], skipped: [{n, job_id}], ignored: [{n, reason}], bytes_to_send}` |
| POST | `/api/uploads` | Start an upload job from the same manifest; returns 202 `{job_id, send: [n]}` |
| GET | `/api/uploads/{job}` | Received offset per file, for resume |
| PUT | `/api/uploads/{job}/files/{n}` | One chunk: raw body up to 16 MiB with `Content-Range`, streamed to the worker; returns `{offset}` |
| POST | `/api/uploads/{job}/finish` | Go on with what has arrived; the rest becomes `not_received`. Called by the browser once it has sent all it can, or by the waiting row's "Go on without the rest" |

SSE payload shape (one event per change):

```json
{"type":"job","job":{"id":42,"status":"running","phase":"copying",
 "files_done":118,"files_total":340,"bytes_done":2.1e9,"bytes_total":6.4e9,
 "rate_bps":84000000,"eta_s":51,"current_file":"DCIM/100MSDCF/DSC04512.ARW"}}
```

Throttle progress events to 2 per second per job.

- Each endpoint is an App Router route handler (`apps/web/src/app/api/**/route.ts`) using the nodejs runtime. Bodies are validated with the zod schemas from `@aim/core`.
- Query endpoints (jobs, files, logs, volumes, notifications, `GET` settings) read SQLite directly.
- Command endpoints (import, unmount, cancel, retry, mark read, tests, previews, the directory picker, plugins) check session and CSRF, then forward to the worker through `worker-client.ts`. A worker that's down becomes a clear 503 "Import service restarting".
- Upload routes are command routes with two differences: `POST /api/uploads/check` and `POST /api/uploads` read a manifest of up to 4 MB (its own cap, above the 1 MB JSON cap) and checks every relpath before forwarding; `PUT /api/uploads/{job}/files/{n}` pipes its raw body to the worker as it arrives, never buffering it, and refuses a body over 16 MiB or without a `Content-Range` with 413 or 400. Cancel is the job's cancel.
- `/api/events` checks the session, then pipes the worker's `/events` stream through with `Content-Type: text/event-stream`, `Cache-Control: no-cache` and `X-Accel-Buffering: no`. It closes the upstream when `request.signal` aborts. The worker sends a `{"type":"ping"}` data event every 15 s (a data event, not a `: ping` comment: a browser's EventSource shows scripts no comments); the page's event hub takes 45 s (three pings) with no event of any kind as a lost stream, so the Service badge reads "down" and the hub reconnects.
- On the client, an `EventsProvider` in the app layout opens one `EventSource` per browser tab, and a `useEvents()` hook reads it. The stream resyncs from `/api/state` on every (re)connect, including after a worker restart, which also corrects the bell's count. Outside the provider (a component spec) `useEvents()` opens a stream of its own.
- A `notification` frame carries the whole entry and the unread count; `update: true` marks a delivery's outcome for an entry already sent, not a new one. A `notifications_read` frame carries the count after a mark-read.

## UI

The UI is the Next.js App Router frontend, styled with plain Tailwind and no component library. Server components render the catalogue, cards and settings pages straight from SQLite. Client components handle anything live (device rows, progress, log tail) through `useEvents()`. There are five screens behind a simple top menu: Dashboard, Jobs, Cards, Settings and Notifications (opened from the bell).

**Look and feel**

Old-school dev-tool style: dense, plain, fast. Think a tidy Jenkins or router admin page, not a SaaS dashboard.

- Tailwind CSS only. A handful of hand-written primitives live in `components/ui/`: Button, Badge, Table, Details, Field, ProgressBar.
- Top bar, one line: "AIM" on the left, text links `Dashboard · Jobs · Cards · Settings` (active one bold), and on the right the username, a bell with its unread count and a Log out icon button, each with a text name and a tooltip ("Notifications, 3 unread", "Log out"). The bell is a link to the Notifications page, with a red count that is hidden at zero and reads "99+" above 99. The four sections stay text links: no sidebar, no icon-only nav, no hamburger; the bar never wraps: on a phone (below `sm`) the "AIM" wordmark shows as its icon alone (still named "AIM" in text) and the username is hidden (Log out's tooltip and description still name the user), the pills tighten (12 px text, 2 px side padding, no gap) so that all four fit the 328 px of bar that a 375 px screen leaves after the page gutter and a classic scrollbar, with login on and an unread count, and a 15 % wider font still fits, and where they still do not fit the links scroll sideways in their own row so the bell and Log out stay beside them.
- Footer: a muted `v<version>` at the foot of every signed-in page, the running build (`NEXT_PUBLIC_APP_VERSION`), hidden for a build with no version or `dev`.
- Type: the system UI font at 14px for text, and `font-mono` for paths, filenames, sizes, hashes, IDs and log lines.
- Colour: neutral `zinc` greys, 1px borders, `rounded-sm` corners. No shadows, gradients or decorative animation; the progress bar is the only motion. One accent (blue) for links and primary buttons; red marks only the unread count, the red dot on the tab icon and the error level of a toast, a notification and a failed badge, and never alone (the count is a number, the level a word).
- Status colour only on badges: green ok or safe to remove, amber partial or skipped, red failed, grey ignored.
- Tables are the main layout primitive: compact rows (`py-1`), hairline dividers, sticky header, text left-aligned, numbers right-aligned.
- Links look like links. Buttons are small and bordered. Destructive actions use red text and a plain confirm step.
- Dark mode follows the OS, with the same layout.
- **Mobile is zero extra work:**
  - One centred column (`max-w-5xl px-4`).
  - Wide tables sit in an `overflow-x-auto` wrapper and scroll sideways.
  - The top bar never wraps: below `sm` the brand is its icon alone, the nav compacts and, where it still does not fit, scrolls sideways inside its row.
  - No mobile-specific layouts or components, and no breakpoints beyond the top bar's `sm` (where the username hides and the pills loosen).

**See details… (progressive disclosure)**

Show everything inline by default. "See details…" is used only on really long lists, where full rows would bury the page: the job Files tab, the job log, Cards history, and the Notifications page's Deliveries.

- In those lists, each row is one line, and "See details…" expands inline under it (a styled `<details>`, with the detail fetched from the API on open). Never a modal.
- Everywhere else, device rows, settings, exporter forms, job summaries and errors show in full.

**Login** (`/login`, `/setup`)

- Username, password and a "Remember me" checkbox. Show errors inline, and a clear message when rate-limited.
- `/setup` is the same form with a password confirmation field. It's only reachable when no user exists.

**Dashboard** (`/`): live status

- Status strip: service healthy, Immich reachable (checked every 60 s), free space on `dest_root`, and auto-import on/off (a toggle). It also shows "N tools missing", linking to the Settings Tools section, while a feature that is switched on needs a program that is not installed (`GET /state` `health.tools`: every outside program AIM can start, with `found`, `path`, `problem` (`cmd-shim`), `unavailable` (no build for this system, such as the Linux card tools on Windows), `builtIn` (AIM does this tool's work itself here: the HEIC decoder on Windows and macOS; macOS: same code, not tried on a Mac), `bundled` (found among what ships with AIM), `fetchable` (missing, and `corepack pnpm tools:fetch` fetches it: Windows), `runs` (the file a shim starts through) and `neededBy` (`kind`, `typeId`, `enabled`); refreshed with the health check and on `POST /settings/reload`).
- Device cards, one per connected volume:
  - One bordered row per volume: nickname or label, model, size and a state badge, with actions on the right (Import ▾, Unmount, Ignore).
  - While importing, the row gains a thin progress bar and one line: `copying · 118/340 · 84 MB/s · ETA 51 s` plus Cancel. Below that: the current file, and one progress line per exporter.
  - Idle, the row shows "N new files" once scanned. When done, the badge reads "Safe to remove" in green; an ejected Windows card reads "Ejected — safe to remove".
- If no exporter is enabled, a banner reads "No exporters enabled. Imports are paused." with a link to Settings.
- Upload: an "Upload photos…" button at the head of the device list opens an inline panel (never a modal): "Upload as" (this browser's card first, then the other upload cards, then "New device…"), "Choose photos…" and, where the browser can pick folders, "Choose a folder…"; the whole panel is a drop zone for photos or a folder (a ring while they are dragged over it, and the hint "Or drop photos or a folder anywhere on this panel."); on Chromium also "Keep a folder…" and, once a folder is kept, a "Kept folders" list (name, kept, last sent) with "Send what's new" and "Forget" per folder. After picking, the panel shows `218 files · 1.9 GB`, then, once every file is hashed and checked against the card's history, `203 new · 15 already imported · 1.7 GB to send`, an exporters line ("inherits card rules: Immich, NAS" with a change link that opens the same checkbox menu as Import ▾ and re-runs the check), the warning "Keep this page open and your device awake until the upload finishes.", Start upload and Cancel. The page holds a screen wake lock while it uploads. The uploader is mounted in the app shell, above the pages, so moving between Dashboard, Jobs and Cards never interrupts it; while this browser uploads, a one-line mono status under the top bar on every page reads `Uploading · 118/203 · 4.2 MB/s` and links to the Dashboard.
- An upload in progress is an ordinary device row: the card's name, model "Upload", the bar, `receiving · 118/203 · 4.2 MB/s · ETA 6 min`, the current file, one line per exporter once exporting, and Cancel; no Unmount. A browser gone quiet turns the badge amber, "Waiting for the browser", with `receiving · paused · 118/203 · resumes when the page reopens · gives up in 28 min` and a "Go on without the rest" button beside Cancel. When the job ends the row disappears and the job sits in Recent jobs.
- A drop folder is a row like a card's: "Settling…" while it changes (Import ▾ then imports at once), Import ▾ and Ignore but no Unmount, "Imported" when done. The row stays while the folder exists.
- Recent jobs: the last 5, linking into the catalogue.
- Empty state: "Plug in a camera or card reader, or upload photos."

**Jobs** (`/jobs`): catalogue

- Table columns: date, card (nickname), exporters (icons, red if one failed), status badge, files (on card / imported / skipped / ignored / failed), size, capture date range, duration.
- Filters: status, card, exporter, date range, and a filename search (searches `job_files`). Paginate 50 per page.
- Job detail (`/jobs/:id`):
  - Summary tiles: files on card, imported, skipped, ignored, failed, bytes, photos / videos / audio, duration, average speed. Below them, a strip of low-res thumbnails (96 px square tiles, lazy-loaded, the first 60 tiles, then the rest as the strip scrolls ("Load more (N more)" for the keyboard)). Clicking one jumps to its row in the Files tab. A **Hide skipped** box at the top right of the job heading (on by default, remembered in the browser as `aim-hide-skipped`, never sent to the server) leaves the tiles, the Files list rows and the Files tree folders of skipped files out: a view filter of the browser only, with a line saying how many are hidden; while it hides, the page keeps asking for further pages by itself until a page's worth of files shows ("Looking through N of M files…"); selecting Skipped in the Files list shows them (the box reads off and disabled); a file the person opens (a tile click or a `#file-<rowid>` link) is never hidden. `GET /api/jobs/{id}/strip` items carry `skipped`, and each folder of the files tree carries `skipped` (its skipped files, beside `count`); the server filters nothing.
  - The settings used (from the snapshot), as a small key/value table.
  - **Files tab**: every file found on the card in a compact table of path, size and state. Filter links with counts run across the top (`All 340 · Imported 118 · Skipped 210 · Ignored 12 · Failed 0`), Partial and Skipped only when there is something to filter, and a toggle switches to a folder tree that mirrors the card. Each row's "See details…" expands inline: capture date, camera, checksum, reason, each exporter's result (destination path or Immich asset link, verified) and the full error. "Already imported" links to the job that imported it. Search by filename; download the current view as CSV. A drop-folder job lists only the files it acted on, each ignored file once per card; its Skipped count comes from the job and has no rows behind it, and its All link reads Listed while some skipped files have no rows (a `move` or `delete` card lists the already-imported files its step takes, so only the rest have none).
  - The full log, with a download link.
  - Actions: Retry failed, and Open destination folder (shows the path to copy).

**Cards** (`/cards`)

- Every card ever seen: nickname (inline edit), label, model, last seen, number of imports, total files. Upload cards (model "Upload") and drop folders (model "Drop folder") are listed with the rest and take the same rules; "Forget history" on an upload card makes the next upload send everything again.
- Per card: the rules form (see Per-card rules), an ignore toggle, "Forget history" (with a confirmation explaining it will re-import everything) and "Delete card" (with a confirmation saying the card's record, nickname, rules and import history go and its jobs stay; refused while the card is present or importing).

**Settings** (`/settings`)

- Grouped into sections, saved per section, with validation errors shown under each field. Groups:
  1. **Import behaviour**: auto-import, only camera folders, unmount when done, extensions, the drop folder's settle and rescan times, how long an upload waits for a quiet browser.
  2. **Sources**: an unordered list of source instances (the card reader, the camera, drop folders and any drop-in source), each with its name, enable toggle and the form of its type's config generated from its JSON Schema (a drop folder's `dir` is the directory picker), Remove, and Add source (choose a type: the built-in ones and the drop-ins). The internal fake and upload sources are not listed. Saving checks each config against its type, and a drop folder's `dir` against the folder exporters' roots, with the errors under its fields. With no instance enabled it says "No source is enabled: AIM will detect nothing."; a source switched off or removed while a job reads its card fails that job. Plugin load errors, of every kind of plugin, show at the top of this section.
  3. **Exporters**: an ordered list of instances (drag to reorder) with enable toggles and Add exporter (choose a type). Each instance shows its full form directly (enable toggle, name, fields, last test result), generated from its JSON Schema, with a Test button where supported. First run starts with no exporters enabled; until one is, auto-import never starts and the dashboard shows the paused banner.
  4. **Folder layout** (inside a folder instance): a root picker with free space, a preset dropdown, folder and filename template fields with a clickable token palette, split and date options, verify mode, and a live tree preview.
  5. **Notifications**: an "AIM" row above the instances with the five event checkboxes for what the Notifications page keeps (`inbox_events`, "Kept on the Notifications page"), then the notifier instances, their event checkboxes, title and body templates, and a Send test button.
  6. **Tools** (read-only, `/settings#tools`): every program as "Found at <path>", "Included with AIM at <path>" (what ships with AIM) or "Not installed — needed by <features>" (with "Run corepack pnpm tools:fetch to get it" on Windows where that fetches it), the Linux device tools as "Not available on Windows" on a Windows worker, and a `.cmd` shim as such (until `v1.18.6` libheif's tools read "Built in on this system" where AIM decoded HEIC itself; no program is read that way now). Each source, transform and exporter header that needs a missing program says "Needs <tool>, which is not installed"; saving with such an instance enabled still saves, and `PUT /api/settings` answers `warnings` naming it.
  7. **Account**: change password, log out everywhere.
- Changes apply to the next job, not to a running one.

**Notifications** (`/notifications`)

- Everything AIM kept for the events the Settings "AIM" row selects, newest first, 50 to a page. "Unread" and "All" switch the list (Unread first and the default; "No unread notifications" and "No notifications yet" are the empty states), and an event select narrows either one.
- An entry shows a level mark (blue info, amber warn, red error, the level written in the mark, never colour alone), the title, the body, the time (exact, with how long ago beside it), a link to the job (or the Cards page for a card event) and "Mark read" while it is unread. Read entries stay in the list, greyed. Following an entry's link, by click or middle-click, marks it read.
- "Deliveries" opens a `<details>` with one line per notifier instance that took the event: its name and type, then "sent 14:02:11", "failed: Timed out after 10 s" or "sending…". An entry no instance took says "Shown here only".
- "Mark all read" marks the entries up to the newest one shown. Read state is global, not per user.
- The list follows the tab's one event stream: on page 1 of either list a new entry appears at the top without a reload, and a delivery's outcome updates its line. The live list is capped at the page size: as an entry is added at the top the oldest beyond 50 drops off the bottom, while the count line and the page links stay as the server rendered them until a reload. When the stream reconnects after a drop, an open page fetches its current query again and replaces its list, so the entries of the gap appear without a reload (the count line and page links are still the loaded page's).

**Toasts and the tab icon**

- A new entry pops up a toast in every open AIM tab: a bordered box at the bottom right (no shadow, no animation, never a modal) with the level word, the title, the body, a link to the job (or the Cards page) and Close. Error toasts stack above the info and warn ones; within each group the newest is on top, and the groups are also the Tab order, with the "N more" line last. At most three show, and one on a short viewport (480 px of height or less, such as a phone held sideways), so a persistent toast never covers more of the page than it must; the rest collapse into one "N more" line that links to the Notifications page.
- Only a live entry raises one: entries already unread when a tab opens do not, a delivery's outcome for an entry does not, and the Notifications page shows none (it lists the entry itself). A toast never takes the keyboard focus.
- An `info` toast hides after 8 seconds counted from its arrival (a toast collapsed into "N more" is timed too, and one whose time runs out never shows), and not while the pointer is over it or the focus is in it; after a pause the 8 seconds start again. A `warn` or `error` toast stays until it is closed. `info` and `warn` are announced politely (`status`), `error` at once (`alert`).
- Close only hides the toast; the entry stays unread and the bell keeps counting it. Following the toast's link, by click or middle-click, marks the entry read.
- While anything is unread the tab's icon carries a red dot (`public/icon-unread.svg`: the site icon with a red-600 dot, ringed in the page background so it reads at 16 px in both colour schemes); at zero it is the site icon again. The browser's Badging API is not used.

## Settings reference

All settings are editable in the UI. An env var of the same name in caps (e.g. `AIM_AUTO_IMPORT`) sets the value on first run only; after that the UI wins.

| Key | Type | Default | Notes |
| --- | --- | --- | --- |
| `auto_import` | bool | `true` | Start a job as soon as a card is detected. No job starts while no exporter is enabled |
| `require_dcim` | bool | `true` | Settings label "Only camera folders" (the stored key is unchanged). Only treat volumes with a known camera folder as camera cards (`DCIM`, `PRIVATE/M4ROOT`, `PRIVATE/AVCHD`, `XDROOT`, `CONTENTS`, the audio recorders' `FOLDER01` to `FOLDER10`, `STEREO`, `4CH` and `MULTI`, a RED `.RDM` folder or a Blackmagic `.braw` file), and import only the files under them. A drop folder and an upload are never held to it |
| `unmount_when_done` | bool | `true`; `false` on a new Windows install | Unmount after all exporters finish; for the Windows card reader, eject |
| `extensions` | string | see Import pipeline | Comma-separated, case-insensitive. A stored copy of the previous default reads as the current one; Settings offers to add the default types a customised list leaves out |
| `poll_interval_s` | int | `3` | 1–30 |
| `max_concurrent_jobs` | int | `2` | 1–4 |
| `ask_on_new_card` | bool | `false` | Hold a never-seen card in `waiting` until it is imported or its rules are set (see Per-card rules) |
| `thumbnails` | bool | `true` | Keep a small preview of every file a job reads, for the job page |
| `thumb_size` | int | `160` | 64–512, in pixels |
| `drop_settle_s` | int | `60` | 5–3600. A drop folder is offered once its fingerprint has held this long |
| `drop_rescan_s` | int | `300` | 30–86400. How often an imported drop folder is re-walked for new files |
| `upload_resume_window_s` | int | `1800` | 60–86400. How long a receiving upload waits for a quiet browser before going on without the rest |
| `exporters` | list | none | Ordered instances `{id, type, name, enabled, order, config}` |
| `transforms` | list | none | Ordered instances `{id, type, name, enabled, order, config, apply_to, keep_original, group}` of a transform type; run before the exporters |
| folder `config` | object | root `/import`, preset Year / Date, verify `stream` | `root, videos_root, audio_root, create_root` (on), `require_mountpoint` (off), `min_free_gb` (0; a job-start refusal floor, shown as "Refuse below (GB free)"), `preset, folder_template, filename_template, split_kind, raw_subfolder, sidecars, copy_all_files, lowercase_ext, date_source, unknown_date_folder, collision, verify, write_manifest, asc_mhl` |
| rclone `config` | object | none | `remote, path, transfers` (4), `checksum` (on), `bwlimit, extra_flags`, and the layout fields |
| immich `config` | object | none | `url, api_key, album_template, concurrency, visibility` |
| `sources` | list | `block` "Card reader" and `ptp` "Camera", both on, on a new Linux install; `volumes` "Card reader" and `wpd` "Camera", both on, on a new Windows install; none on macOS | Instances `{id, type, name, enabled, config}` of a source type (`block`, `ptp`, `volumes`, `wpd`, `ptpip`, `drop`, `rclone` or a drop-in); no `order` |
| `notifiers` | list | empty | Instances `{id, type, name, enabled, events, title, body, config}` |
| `inbox_events` | list | `job.finished`, `job.problem`, `system.error` | The events the Notifications page keeps (see Notifications). An empty list keeps nothing. As `AIM_INBOX_EVENTS`: comma-separated; an unknown name rejects the whole value |

Env-only settings: `AIM_USERNAME`, `AIM_PASSWORD`, `AIM_AUTH` (`on`/`off`), `AIM_CONFIG_DIR` (default `/config`; `%ProgramData%\AIM` on Windows; the per-user folder with `AIM_DESKTOP=1`; none on macOS), `AIM_TOOLS_DIR` (default `<config>/tools`), `AIM_BUNDLED_TOOLS_DIR` (the folder of programs that ship with AIM; set: that folder, on any system; unset: the one `tools:fetch` filled, Windows x64 only; empty: none), `AIM_HELPER_PATH` (Windows: the absolute path of `aim-helper.exe`), `AIM_DESKTOP` (exactly `1`: the run behaves as a per-user desktop install: the per-user default folders, `Pictures\AIM` as the default import folder, any folder allowed when `AIM_ALLOWED_ROOTS` is unset; a switch of the server that the Windows desktop app sets, see Deployment), `AIM_IMPORT_ROOT` (the default import folder, in every mode), `AIM_PARENT_LINK` (`stdin`: an owner stops the supervisor by the line `stop` on its standard input or by closing it), `AIM_PARENT_WATCH` (`1`, set by the supervisor for its children off Windows, never by a user: they end when the supervisor does), `AIM_LOG_FILE` (a file the supervisor and its children write their output to, rotated at the start over 5 MiB), `AIM_WORKER_URL` (default `http://127.0.0.1:8001`; the worker listens on its port), `PORT` and `HOSTNAME` (the web server's; `8000` and `127.0.0.1` in a native run, `8000` and `0.0.0.0` in the image), `AIM_FAKE_DEVICES` (dev mode: a directory whose subfolders are treated as volumes, skipping mount), AIM\_ALLOWED\_ROOTS (colon-separated, semicolon-separated on Windows; default `/import`, `%SystemDrive%\AIM\import` on Windows, for the directory picker; `*` alone: any folder on the computer except the config folder; a `*` beside other entries is dropped), AIM\_PUBLIC\_URL (for links in notifications), `AIM_DROP_DIR` (the drop folder; unset turns that source off), `TZ`.

## Deployment

The image is Node only, built in stages: the Next standalone output for web, and a single bundled file for the worker. Measured on 2026-11-08 (amd64): a 413 MB download (compressed) and about 1.26 GB unpacked, mostly Debian, ffmpeg, Perl for exiftool, rclone, restic, dnglab, Hugin and the native modules (docs/deploy.md has the breakdown).

```dockerfile
FROM node:24-bookworm-slim AS deps
WORKDIR /app
RUN corepack enable \
 && apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*          # only if a native prebuild is missing
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/core/package.json packages/core/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile

FROM deps AS build
COPY . .
RUN pnpm --filter web build                 # output: 'standalone', outputFileTracingRoot = repo root
RUN pnpm --filter worker build              # tsup -> dist/main.mjs (natives + exiftool-vendored external)
RUN pnpm --filter worker deploy --prod /out/worker

FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
      util-linux exfatprogs perl ffmpeg gphoto2 tini \
 && rm -rf /var/lib/apt/lists/*
COPY --from=rclone/rclone:<pinned tag> /usr/local/bin/rclone /usr/local/bin/rclone
WORKDIR /app
ENV NODE_ENV=production PORT=8000 HOSTNAME=0.0.0.0 AIM_WORKER_URL=http://127.0.0.1:8001
COPY --from=build /app/apps/web/.next/standalone ./web
COPY --from=build /app/apps/web/.next/static ./web/apps/web/.next/static
COPY --from=build /app/apps/web/public ./web/apps/web/public
COPY --from=build /out/worker ./worker
COPY scripts/start.mjs ./
EXPOSE 8000
ENTRYPOINT ["tini","--"]
CMD ["node","start.mjs"]               # worker/dist/main.mjs + web/apps/web/server.js
HEALTHCHECK CMD node -e "fetch('http://localhost:8000/api/health').then(r=>process.exit(r.ok?0:1))"
```

```yaml
services:
  aim:
    build: .
    container_name: aim
    privileged: true                # required for mount
    restart: unless-stopped
    stop_grace_period: 10m          # AIM waits for the file in flight with no limit of its own; Docker kills only after this
    ports: ["8090:8000"]
    environment:
      - TZ=Europe/London
      - AIM_USERNAME=               # empty, as shipped, turns the login off; omit the line to use /setup
      # - AIM_PASSWORD=change-me    # with a name in AIM_USERNAME: that user is created at every start
      # - AIM_DROP_DIR=/drop        # optional: import from the drop folder below
    volumes:
      - ./config:/config            # db + settings
      - ~/.config/rclone:/config/rclone   # your existing rclone.conf
      - /srv/photos/inbox:/import   # copy destination
      - /dev:/dev                   # hot-plugged devices appear
      - /run/udev:/run/udev:ro      # lets lsblk read labels/UUIDs
      # - /srv/photos/drop:/drop:ro # optional drop folder: Syncthing, SMB, rsync or scripts write here
      #   keep :ro unless a Drop folder source's "After import" is move or delete: those write into it (docs/deploy.md)

  # Optional: an FTP server for cameras that push over FTP. A camera logs in as its own user and
  # lands in /home/ftpusers/<camera>, which AIM reads as /drop/<camera> in a Drop folder source that
  # "keeps receiving files" (Settings, Sources); leave AIM_DROP_DIR unset for it.
  # ftp:
  #   image: stilliard/pure-ftpd:bookworm-1.0.50@sha256:f819c178fddc6720630f4638468e1cef8fb86e710e72a3deb3376ce1283c0e9e
  #   container_name: aim-ftp
  #   restart: unless-stopped
  #   ports:
  #     - "21:21"
  #     - "30000-30009:30000-30009" # passive data connections, FTP_PASSIVE_PORTS below
  #   environment:
  #     PUBLICHOST: 192.168.1.20    # this host's address as the cameras reach it
  #     FTP_USER_NAME: cam1
  #     FTP_USER_PASS: change-me
  #     FTP_USER_HOME: /home/ftpusers/cam1
  #     FTP_PASSIVE_PORTS: 30000:30009
  #     # FTPS: ADDED_FLAGS: --tls=1, with TLS_CN, TLS_ORG and TLS_C set (the camera loads the certificate)
  #   volumes:
  #     - /srv/photos/drop:/home/ftpusers   # the folder AIM mounts at /drop (read-only unless After import moves or deletes)
  #     # - ./ftp-tls:/etc/ssl/private      # keeps the FTPS certificate across restarts
```

- **FTP push from cameras:** AIM has no FTP listener. The optional `ftp` service (a pinned `stilliard/pure-ftpd`: FTP and FTPS, passive mode) writes into the host folder AIM mounts as the drop folder (read-only, unless After import moves or deletes), one user per camera or one shared user with a destination folder per camera. `docs/deploy.md` has the passive ports, the FTPS certificate, the folder ownership (the image makes each user's home as uid 1000, files 644; AIM runs as root and reads them) and the camera menus (Canon, Nikon, Sony, Fujifilm), marking what was and was not verified, including what a local Docker run proved. The folder is read by a Drop folder source with `continuous` on (Sources → Drop source).

- The worker is bundled for production because Node won't strip types from files inside `node_modules`, which is where `pnpm deploy` puts `@aim/core`. In dev, workspace symlinks resolve outside `node_modules`, so `.ts` runs as-is.
- Only port 8000 (web) is exposed. The worker's 8001 stays on loopback inside the container.
- **Native Windows (1.18):** Windows 10 or 11 on x64 with Node 24, running a build folder (`start.mjs`, `worker/`, `web/`, `helper/`, built by `corepack pnpm build:app` into `dist/aim`) with `node start.mjs`, the web at `http://127.0.0.1:8000`; no service or installer (the desktop app below has an installer). A Linux arm64 image is built by the release pipeline beside the Linux x64 one, since `v1.18.5` only on `main` or when a branch build asks (the build parameter `BUILD_PLATFORMS`, called `BUILD_PLATFORM_IMAGES` until `v1.19.0`), in a platform lane beside the tests and pushed only after the quality gate and the tag; a sprint branch's release is the linux/amd64 image only. `v1.18.2` to `v1.18.6` also built a Windows container image (it was built, started and pushed); `v1.19.0` removed it, and with it `aim-helper.exe entry`, the helper mode that turned Windows' shutdown event into the supervisor's orderly stop: on Windows AIM runs natively, and the Docker image, on Docker Desktop, is the Linux one. The release build's start check requires a clean stop of the arm64 image (`docker stop -t 90`, exit 0, which it got in 0 s on one agent) and, since `v1.19.0`, proves the HEIC decoder inside it: `docs/deploy.md`, "The two images". The drop folder, browser uploads, the rclone remote source and the destinations are built and tested on Windows with stand-ins (the real programs ran on the development PC from v1.18.2, by the real-tool tests against the builds `corepack pnpm tools:fetch` downloads: ffmpeg 9.0.2, rclone 1.75.2, restic 0.19.1, dnglab 0.8.0, Hugin 2025.0.1, ASC MHL 1.2; a real network share has not been tried); card readers work from v1.18.1 (the Card reader source, with eject; see Sources) and cameras are built from v1.18.3 (USB and network; see Sources) with no real camera tried (v1.18.4 is the final fix wave), and the tools are fetched by that one command (or placed in the tools folder) and reported by Settings. The Immich CLI ships inside AIM, and HEIC is decoded by AIM itself, on every system. Video transforms encode in software on Windows. WSL2 with usbipd, Windows on Arm and macOS are not supported. The image on Docker Desktop stays a second option for network sources. `docs/deploy.md` has the folders and their privacy, the tools folder, start, stop, the firewall command and Task Scheduler.
- **The Windows desktop app (1.19, first in `v1.19.1`; `v1.19.5`, released 2026-11-25 (its platform build failed at Hugin, so no installer of it exists; `v1.19.6`, released 2026-11-26, fixed that, as the next platform build showed on the Jenkins agent, which then failed in the test harness; `v1.19.7` is being built)**: Windows 10 or 11 on x64; a per-user installer (`AIM-<version>-win-x64-setup.exe`, no administrator rights, `%LOCALAPPDATA%\Programs\AIM`) and a zip of the same folder (`AIM-<version>-win-x64.zip`), both unsigned (where Smart App Control is on an unsigned app is blocked), kept on the Jenkins build page of a release with a `SHA256SUMS` file and offered nowhere public. The app is `resources/app.asar` (the shell) beside `resources/aim/`, the server folder with AIM's own Node (`node/node.exe`), the fetched tools, the helper and the worker and web builds. It keeps its data in `%LOCALAPPDATA%\AIM` (`config\`, `desktop.json`, `logs\aim.log`, `window\`), imports by default into `Pictures\AIM` (`C:\Users\<you>\AIM` when Pictures is inside OneDrive), may use any folder (`AIM_ALLOWED_ROOTS` unset with `AIM_DESKTOP=1`), uses ports 8000 and 8001 and the next free pair when they are busy, remembered, and listens on `127.0.0.1` only (since `v1.19.5`, unless the user switches on "Let other devices open AIM", which starts a forwarder on the PC's private addresses; the web itself stays on `127.0.0.1`). In `v1.19.1` to `v1.19.4` closing the window stops AIM in order; since `v1.19.5` it hides the window to a tray icon and AIM keeps running (the tray menu has Open AIM, a status line, Start when I sign in, Open when a card is plugged in, Other devices…, Open the log folder and Quit AIM, which asks first while an import runs), notifications and the window's coming forward for a card are the shell's, and the stop is as before; a second launch shows the first window; `AIM.exe --quit` asks a running one to quit, which the installer uses to stop an AIM before an upgrade or an uninstall. Native pickers open the system's folder and file dialogs. The packager has run on this configuration once (the owner's first build made both files and the installer script compiled), the gate's app smoke has started the unpacked app in a real Electron and read most of what is said above of it, and nobody has installed it, run its installer or used it by hand; a killed app is stopped in order by its supervisor, which ends itself at the latest 43 seconds after the stop began (everything of the old server is gone about 45 seconds after at the worst), and in that time a new start of `v1.19.1` to `v1.19.4` answers that AIM is already running (since `v1.19.5` it waits up to a minute for the old run, and `AIM.exe --quit` waits until the old server and the programs of the install folder are gone); `docs/deploy.md`, "The desktop app", describes what it is built to do and `docs/testing.md` what has and has not been shown. The Linux app is a later release of the sprint and macOS waits.
- If Immich runs on the same host, put both on a shared Docker network and use `http://immich-server:2283` as the URL.
- Put it behind your reverse proxy for HTTPS. The session cookie is marked `Secure` automatically. On nginx, turn off buffering for `/api/events`.
- Behind nginx, allow 20 MB bodies on `/api/uploads` (`client_max_body_size 20m;`), since each upload chunk is up to 16 MiB; no trailing slash, or nginx answers the create's `POST /api/uploads` with a 301. Cloudflare's 100 MB request cap needs nothing.

## Testing

There are four layers. Vitest (one workspace config across core, worker, web and, since 1.19, the desktop shell, which is run on fakes with no Electron program) runs unit and integration, and Cypress runs component and e2e. Everything except the nightly Immich job runs on every push without hardware, using fake devices and loop images.

| Layer | Tool | Runs | Covers |
| --- | --- | --- | --- |
| Unit | Vitest | every save, under 5 s | Pure logic: layout tokens, `lsblk` parsing, dedupe keys, zod schemas, SDK response mapping |
| Integration / DB | Vitest + real SQLite + temp dirs | every push, under 1 min | Importer pipeline, exporters, DB queries, migrations, route handlers, SSE |
| Component | Cypress component testing | every push | Client components in isolation, with props and mocked events |
| E2E | Cypress against the built Docker image | every push (core), nightly (Immich + loop devices) | Real flows through the browser |

**1. Unit (Vitest)**

- `layout.ts`: every token and filter, every preset against fixed dates, sanitising, and path traversal (`{camera}` = `../../etc` must stay under the root).
- `devices.ts` parsing: real `lsblk -J` captures as fixtures (card reader, camera, USB stick, NTFS drive, unpartitioned card, `rm`/`hotplug` as both bool and string). Assert the candidates, IDs and states.
- Dedupe: counter reset (same name, different size or mtime), and the same file seen twice.
- Settings zod schemas: defaults, migration of older settings JSON, secret masking round-trip.
- Immich mapping: `checkBulkUpload` / `uploadAsset` responses mapped to `FileResult`, plus version-mismatch detection.
- Notifier templates: rendering and per-event filtering. The Notifications page's fixed text: each event's title, body, level and link.
- Upload manifests: classification (hidden, extension, a hash that resolves to an earlier key), relpath safety (`..`, absolute paths, drive letters, control characters), `Content-Range` parsing and the chunk cap, the user-agent label. Drop folders: the fingerprint and the settle decision against a fake clock.
- Mock only at the edges: `sys.ts` (`execFile`), the clock and `fetch`. Pure modules need no mocks.

**2. Integration / DB (Vitest)**

- Each test gets a fresh SQLite file in a temp dir, with migrations applied (or `:memory:` where speed matters). The schema is real; no mocked DB.
- Fake cards: `test/fixtures/cards/<name>/DCIM/...`, built by a script from tiny JPEG/MP4/ARW files with dates and models set by `exiftool` (no EXIF, 1970 date, RAW+JPEG pairs, duplicate names across folders). Run them through `AIM_FAKE_DEVICES`.
- Importer: full jobs into a temp root, then assert the folder tree, `job_files`, `export_results` and `imported_files`. A second run imports nothing. Retry only re-runs failed exporters.
- **Exporter contract suite**: a shared `describeExporter(type, setup)` that every exporter must pass (yields one result per file, honours cancel, reports progress, never throws on a per-file error, has a stable `validate()`). New plugins copy it in.
- Folder exporter faults: a tiny tmpfs or a quota dir for disk full, a byte-flipping write stub for checksum mismatch, a root that isn't a mountpoint, name collisions.
- Immich exporter: run against an MSW (Mock Service Worker) handler set mimicking the Immich API (duplicate, success, 500, auth failure, version mismatch). That gives fast, deterministic coverage of the HTTP behaviour.
- Route handlers: call the exported `GET`/`POST` directly with a `Request` (no server needed). Check auth, CSRF, validation errors and pagination. Command routes run against a stub worker (a tiny HTTP server started in the test) to check forwarding, the 503 when the worker is down, and SSE pass-through.
- Worker API: start the worker in-process on a random port with a temp config dir and fake devices, drive commands over HTTP, and read its events stream (frames, throttling, cleanup on abort). This is the contract the web app depends on.
- Auth: login rate limit, session expiry and sliding, logout everywhere.
- Drop source: a temp folder as `AIM_DROP_DIR` with a fake clock. A folder still growing is not offered; it settles after `drop_settle_s` and imports whole without DCIM; new files after the job re-admit it at the rescan and the second job imports only them, lists only them and counts the rest as skipped (on a `move` or `delete` card it also lists the files imported before, and its step takes them with the newcomers, a sidecar an earlier job listed included when its clip was copied again, and leaves a renamed copy, a file found at the destination and the sidecar of a clip imported before); files at the top level import as the root card and never appear in a subfolder's job; after a worker restart an unchanged folder is Imported with no job and a changed one imports (migration 0004 stores the fingerprint and has its own test); a folder deleted mid-import fails the job with "Device removed"; a folder exporter root inside the drop folder is refused by settings validation; a slow walk does not delay the other sources' poll. A continuous drop folder (a fake clock, the walker polled by hand): a file whose size changed between two polls is not listed and not imported; a file that arrives while a job runs is imported by the next batch alone while the first file is counted as skipped; every file is imported exactly once however many batches; the done row's "Receiving — N ready, M settling" note gives way to the job's message and never hides an error.
- Upload: the in-process worker driven over HTTP. Check classifies a manifest without creating a job or a card; create from the same manifest (ignored, skipped and wanted rows; the skipped rows link to the earlier job), chunked `PUT`s with resume from the reported offset, a hash mismatch resent once then `failed`, finish by the browser and by the waiting row's button, the files in the work dir with the manifest's mtimes, a second manifest of the same photos under new names and mtimes sends nothing; the patience timer (fake clock) marks `not_received` and the job goes on; the caps (files, free space, one per card); the web routes' auth, CSRF, 413 on an oversized chunk, and streaming without buffering (a stub worker records the bytes as they arrive).
- Notifications: the worker keeps an entry for each event `inbox_events` names, before any delivery is queued; a delivery is pending, then sent or failed, and a restart marks unfinished ones failed; the 90-day and 1,000-entry prune takes the entry's log rows with it; mark-read by `ids` and by `up_to`; `GET /api/notifications` filters, paging and deliveries (a deleted instance, a delivery still sending); migration 0005 leaves older log rows with no entry.
- **Linux-only suite** (`describe.runIf(process.platform === 'linux' && isRoot)`): exFAT, FAT32 and NTFS loop images through the real `lsblk` → `blkid` → `mount -o ro` path, with `AIM_ALLOW_LOOP=1`. Detach mid-copy to simulate a card being pulled.

**3. Component (Cypress component testing)**

- Configure Cypress CT with the Next.js framework preset. It mounts client components; async server components aren't supported, so keep them thin and test their data functions in layer 2.
- `DeviceCard`: every state badge, progress and ETA formatting, buttons per state, and the "Safe to remove" banner.
- `JobTable`: filters, status badges, the per-exporter icons (red on failure), empty and paginated states.
- `SchemaForm`: generated from exporter and notifier JSON Schema. Secret fields mask; validation errors land under the right field; the Test button shows the result.
- `LayoutEditor`: preset to template sync, the token palette inserts at the cursor, the tree preview updates (with `cy.intercept` on `/api/layout/preview`).
- `useEvents()`: a stubbed `EventSource` drives a live progress bar. A reconnect triggers the resync fetch. `EventsProvider`: one stream per tab however many hooks read it, and a late `/api/state` answer never lowers a newer count.
- Notifications: the list (filters, empty states, a live entry and a delivery's outcome, mark read), the bell (names, count, "99+"), the toast stack (three shown and "N more", `info` hides after 8 s unless hovered or focused, `warn` and `error` stay, `status` and `alert`) and the tab icon swap.
- `UploadPanel`: every state (empty, hashing, checked, queued, receiving, waiting for the browser) with stubbed `fetch` and `File`s; the "Upload as" chooser; the warning; the folder button hidden where unsupported.
- `DeviceCard`: the drop-folder row ("Settling…", "Imported", no Unmount) and the upload row ("Waiting for the browser" with "Go on without the rest", no Unmount); the top-bar status line while this browser uploads.

**4. E2E (Cypress)**

- Target: the real Docker image, built once in CI, started with `AIM_FAKE_DEVICES` and fixture cards mounted. Use `cypress run` with `baseUrl` pointing at it.
- Test hooks: in test builds only (`AIM_TEST_HOOKS=1`), expose `POST /api/test/plug` and `POST /api/test/unplug`, which move a fixture card into and out of the fake devices folder. Call them through `cy.request`. Use `cy.task` for DB resets and filesystem asserts.
- Core flows (every push):
  1. First run: `/setup`, then login, logout and the rate-limit message.
  2. Plug a card, auto-import, watch live progress, "Safe to remove", then the job appears in the catalogue with the right counts.
  3. Plug the same card again: zero new files.
  4. Settings: change the layout preset, plug a new card, assert the folder tree on disk via `cy.task`.
  5. Add a second folder exporter, run an import, then check the per-exporter results in the job detail.
  6. A failed exporter goes red, then Retry failed succeeds after the fault is removed.
  7. Cancel mid-job keeps the completed files.
  8. Upload: pick the `basic` card's files in the panel (`cy.selectFile`), watch `receiving`, then the job in the catalogue with the right counts and the files on disk via `cy.task`; pick them again: zero new.
  9. Drop folder: a `cy.task` copies a fixture card into the stack's `/drop` bind; the row settles into a job without DCIM; one more file lands and a second job imports only it.
  10. Notifications: plug a card with no notifier configured; when the job ends a toast reads `"{card} imported"`, the bell shows 1 and the tab's icon is the unread one, all without a reload; closing the toast leaves the count; the Notifications page lists the entry as "Shown here only"; "Mark all read" clears the count and restores the site icon, and a reload keeps both; the entry's link opens the job.
- Nightly:
  - A real Immich stack (the official compose: server, Postgres, Redis). A `cy.task` bootstraps an admin and API key. Import, then assert the assets and album through the API.
  - A privileged runner with loop devices instead of fake devices.
- Phone viewport (`cy.viewport('iphone-x')`) runs for the dashboard, job detail and the upload panel. The accessibility suite covers the panel and the drop-folder and upload rows.

**CI (Jenkins)** — the repo's `Jenkinsfile`; there is no GitHub Actions workflow (docs/testing.md has the stages)

- Every push: lint and typecheck, Vitest unit and integration, the real-tool tests (rclone, restic, ffmpeg and the rest in a cached image; they fail rather than skip when a tool is missing), the Linux loop suite in a privileged container on an agent that allows one (a releasing build that skipped it is UNSTABLE and does not release), the Docker build, a smoke test of the image, Cypress component and e2e (core, with a fake camera), then the SonarQube gate.
- Nightly (`Jenkinsfile.nightly`): e2e against real Immich, and the loop-device e2e.
- Coverage gates: Vitest fails `test:ci` under 80% lines for `apps/web/src/server/**`, and SonarQube's new-code gate wants 80% of new lines (from the Vitest report) and no new issues. UI coverage comes from the component layer.
- Tests the existing repos already have (auth, sessions, form helpers) drop straight into layers 1 and 2 if they're Vitest or Jest. Vitest runs most Jest suites with `globals: true`.

## Edge cases, risks and future ideas

**Edge cases to handle**

- Card pulled mid-copy: catch the I/O error, delete the `.part` file, and fail the job with "Device removed". Completed files stay recorded.
- Destination disk full: check free space against `bytes_total` before copying. Fail fast with a clear message.
- Two cards with the same UUID (cloned cards, or freshly formatted cards from the same camera): the size/mtime dedupe key still protects files. Show a warning in the UI.
- Camera clock wrong or unset (dates in 1970 or 2000): files still import. Flag the job with "N files have suspicious dates".
- Paired RAW+JPEG files: imported as independent files, which keeps them in the same folder via the template. Immich stacks them on its own.
- Host automounter (desktop udisks) mounts the card too: document that you should run AIM on a headless box or disable automount for removable drives.
- Container restarts mid-job: on startup, mark any `running` jobs as `failed (interrupted)`. Re-detected cards import again, and dedupe skips what was already done. A drop folder whose stored fingerprint still matches shows Imported (or Cancelled, when a user cancelled its job there) with no job, and a changed one settles and imports again; an upload interrupted this way is gone with its work dir, and the next upload from that card sends what never landed.
- Browser gone mid-upload: the job waits `upload_resume_window_s`, then goes on with what arrived (see Sources). A drop folder deleted mid-import fails like a pulled card.

**Risks**

- `privileged: true` gives the container full device access. That's acceptable on a home server. A hardened setup could use `cap_add: [SYS_ADMIN]` with `device_cgroup_rules: ['b *:* rmw']` instead; test it per kernel.
- `@immich/sdk` tracks the server API. A server upgrade can break uploads until the SDK is bumped. `test()` and the start of each job compare major versions and fail clearly. The `immich-cli` exporter is the fallback.
- Two processes share one SQLite file. Keep write transactions short on both sides. Since the worker owns all job tables, contention is limited to settings saves and logins.

**Future ideas:** everything earlier on this list has moved into v1, and the drop folder and browser upload moved into the body in 1.10 (Sources, Import pipeline, API, UI, Settings reference, Deployment, Testing). Still open for later:

- Relaying an upload to Immich as it arrives, so the server never holds the bytes.
- The Candidate plugins table under Exporters.
- Windows: 1.18 delivered the native start, stop and import, the card reader, the real tools (the fetch command, the built-in HEIC decoder, the Immich CLI shipped inside AIM, the real-tool suites run on the development PC) and the cameras (a USB camera through Windows Portable Devices and a network camera over PTP/IP, built against stand-ins; the owner's hardware checks with a real camera, phone and network camera are in docs/testing.md). Nothing of the packaged builds, a fresh machine, a real camera or a Mac has been tried.
