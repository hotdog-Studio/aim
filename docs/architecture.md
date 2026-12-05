# Architecture

How AIM is built, for someone who is about to change it. For what each setting does see [operations.md](operations.md); for writing a plugin see
[plugins.md](plugins.md); for the test layers see [testing.md](testing.md). This page describes the code as it stands in this repository.

## The parts

AIM is one Docker image that runs two Node processes under a small supervisor, and shares one SQLite file between them. On Windows the same two
processes run natively under `scripts/start.mjs`, with no Docker (see "The Windows helper" below), or under the desktop app, whose shell starts that same supervisor and shows the web in a window (see "The desktop app" below).

```mermaid
flowchart LR
  browser["Browser"] -->|"HTTP :8000, cookie session"| web
  subgraph container["AIM container"]
    sup["start.mjs (supervisor, under tini)"] -. starts and restarts .-> web
    sup -. starts .-> worker
    web["web: Next.js app<br/>apps/web"]
    worker["worker: Fastify on 127.0.0.1:8001<br/>apps/worker"]
    db[("aim.db (SQLite, WAL)<br/>/config")]
    web -->|"Bearer token, REST and SSE"| worker
    web <-->|"reads the catalogue,<br/>writes users, sessions, settings"| db
    worker <-->|"sole writer of the import tables"| db
  end
  worker --> sources["Sources<br/>card readers, cameras, drop folder,<br/>rclone remote, browser upload"]
  worker --> dests["Destinations<br/>Folder, Immich, rclone, Restic,<br/>Media server, Webhook, Script, Manifest"]
  worker --> notif["Notifiers<br/>ntfy, Gotify, Apprise, webhook"]
```

| Package | Path | Role |
| --- | --- | --- |
| `@aim/core` | `packages/core` | Shared, side-effect-free code: the SQLite schema and migrations, the zod schemas of settings and card rules, the plugin and event contracts, the layout (destination path) engine, notification text. Both processes import it. |
| `@aim/worker` | `apps/worker` | The long-running process. Detects cards, runs imports, writes the files, sends notifications. Its API listens on `127.0.0.1:8001` only. |
| `@aim/web` | `apps/web` | The Next.js app (App Router, `output: 'standalone'`). Login and sessions, the pages, the HTTP API the browser calls, and a relay of the worker's event stream. |
| `@aim/desktop` | `apps/desktop` | The Windows desktop app's shell (Electron's main process and one preload script). It starts `start.mjs` as a child and shows the web in a window; it holds no AIM logic and no runtime dependency. Neither the image nor a native run uses it ([The desktop app](#the-desktop-app)). |

`scripts/start.mjs` is the container's entry (`tini -- node start.mjs`). It starts the worker first and the web second. A web process that dies is
started again with a back-off, and the worker is untouched, so a running import survives a web crash. The worker dying stops the web and ends
the container, so Docker's restart policy brings both back. On SIGTERM the supervisor forwards the signal; the worker gives running jobs 30
seconds to reach a file boundary.

On Windows `start.mjs` runs from the build folder, with the Node that started it. A signal sent to a process there ends it outright, so a stop
(Ctrl+C, Ctrl+Break, the console closing) asks the worker through its token-protected `POST /shutdown` instead and waits for it; the web server
exits on the interrupt by itself, because it shares the console, and is ended once the worker is down. `node start.mjs stop` does the same for a
running AIM found through `aim.lock`. A worker that ends with exit code 0 by itself counts as a stop on Windows (the stop command asked it), any
other code as a crash, and the supervisor exits with the worker's code (true for every code but one: a worker that ends on its own with 0 makes the supervisor answer 0 on Windows; elsewhere the exit is the stopped web server's own: 1 when the signal kills it or it ends 0, and 143 if it exits after its own clean-up, which is a reading of Next that was not run; that is older than `1.19.9`, and a test with stand-in children pins both platforms). The web server listens on `127.0.0.1` unless `HOSTNAME` says otherwise.

Off Windows (Linux and the image; since `v1.19.0`) the supervisor gives each child a pipe as its standard input, never writes to it and sets `AIM_PARENT_WATCH=1` for the child. The pipe ends when the supervisor ends, however it ended, even with SIGKILL: the worker (`watchParentPipe` in `lifecycle.ts`, wired in `main.ts` only when the variable is set) takes that as the stop a SIGTERM makes, logged as `stdin end (the supervisor is gone)`, and the web server, which the supervisor now starts as `node web-entry.mjs` (a file beside `start.mjs` that the build folder and the image both carry), exits 0 as soon as the pipe ends and otherwise only loads Next's standalone `web/apps/web/server.js`. So a killed supervisor leaves no worker and no web server. Neither file touches standard input when the variable is not set (a worker started by hand, in a test or on Windows, where the helper's job does the same work, never takes a closed standard input as a stop). A parent that owns the supervisor (the desktop app, design §6.2) sets `AIM_PARENT_LINK=stdin`, and `start.mjs` then reads its own standard input for the line `stop` or the end of the input, as one more stop; `AIM_LOG_FILE=<path>` sends the supervisor's lines and both children's output to a file (rotated at the start over 5 MiB, three old files kept, mode 600), and an error on the supervisor's own stdout or stderr (a closed pipe) is swallowed and told once, never ending it. Neither is set in the image. See [deploy.md](deploy.md#the-desktop-switches).

### Who writes what

The two processes open `<AIM_CONFIG_DIR>/aim.db` (WAL mode, a 5 s busy timeout), with a split of ownership that keeps writes simple:

- The **worker** is the only writer of `volumes`, `jobs`, `job_files`, `export_results`, `imported_files`, `imported_file_exporters`,
  `sidecar_copies`, `job_log`, `notifications` and `notification_log`, and runs the migrations. It also writes the settings row back once, to
  migrate a retired default extensions list.
- The **web app** writes `users`, `sessions` and `settings` only. After a settings save it calls the worker's `POST /settings/reload`.
- The web app **reads** the catalogue (jobs, files, cards, notifications) straight from SQLite for its pages, and asks the worker for everything live:
  the device list, a running job, a command.
- `/api/health` of the web app answers 503 until the schema version the worker migrated to matches.

The schema is in `packages/core/src/db/schema.ts` (drizzle); each change is a numbered SQL file in `packages/core/migrations`.

## The worker

`apps/worker/src/main.ts` calls `createWorker` in `app.ts`, which wires everything and returns a handle that `lifecycle.ts` stops on SIGTERM.
The wiring order is the way to read it:

| Piece | Files | What it does |
| --- | --- | --- |
| Settings | `settings-store.ts` | Loads the one settings document (first run: seeded from `AIM_*` variables), repairs what it can, and tells listeners when `reload()` changes it |
| Plugins | `plugins/load.ts`, `plugins/registry.ts` | A registry of exporter, transform, notifier and source types: the built-ins, then the `.mjs` drop-ins in `/config/plugins` |
| Sources | `sources/*` | `block` (card readers) and `ptp` (cameras through gphoto2), registered on Linux only; `volumes` (the Windows card reader, [below](#the-windows-card-reader)) and `wpd` (the Windows USB camera); `ptpip` (a network camera, every system); the three cameras share [the camera core](#the-camera-core-and-its-transports); `drop` (watched folders), `rclone` (a remote as a source), `upload` (browser uploads), and `fake` (a folder standing in for cards). `SourceSet` builds an instance of each from the settings |
| Devices | `devices.ts`, `devices-gate.ts`, `devices-session.ts`, `devices-drop.ts` | The `DeviceManager` polls the sources, keeps one `Device` per card, applies the per-card rules and decides whether an import starts |
| Job queue | `jobs.ts` | Runs jobs: one per card, at most `max_concurrent_jobs` at once, PTP one at a time; handles Cancel |
| Importer | `importer.ts`, `importer/*` | One job from mount to finish; see "The import pipeline" |
| Exporters | `exporters/*` | The destinations; each is a plugin with `validate`, `test` and an `export` generator |
| Transforms | `transforms/*` | Plugins that make derived files before export (proxies, JPEG previews, merges). The HEIC/HEIF transform has one decoder on every system and in the image (D114): libheif as WebAssembly (`libheif-js`, `heif-decode.ts` and `heif-wasm.ts`) in a Node child of its own, one per file, so a Cancel or the time bound ends it outright; no libheif program is installed or asked for |
| Notifiers | `notifiers/*` | A queue with retries that delivers events to ntfy, Gotify, Apprise or a webhook, and keeps every event in the `notifications` table for the web app |
| Bus and API | `bus.ts`, `api.ts`, `commands.ts` | An in-process event bus, and the Fastify API with a bearer-token check on every request |
| Health | `health.ts` | Every minute: Immich reachable, folder roots mounted and with free space; also the daily job-log prune |
| Thumbnails | `thumbs.ts`, `previews.ts` | 160 px WebP thumbnails, made after the files are exported |
| System commands | `sys.ts` | The only way to run a program: `execFile` with an argument array, a time-out and tree-killing (`endTree`) |
| Tools | `tools.ts`, `tool-needs.ts` | The one resolver that finds each outside program (the tools folder, then what ships with AIM, then `PATH`) and refuses `.cmd` shims; the table of which feature needs which tool, behind the health report; since `1.19.18` it also reads the installer's record of the tools left out at install ([A tool left out at install](#a-tool-left-out-at-install)) |
| Config folder | `config-dir.ts` | Makes the config folder private on Windows and holds `aim.lock`, so one AIM runs per folder |
| Windows helper | `win-helper.ts` | The client of `aim-helper.exe`, and the worker's start of its two instances, the job helper and the device helper (Windows only) |

### The worker API

Every route needs `Authorization: Bearer <token>`. The token is 32 random bytes in hex, written at start to `<config>/worker.token` with mode 0600, which
is how the web process learns it. The routes are few: `GET /health`, `/state` and `/events`; commands (`POST /devices/:id/import`, `/devices/:id/unmount`,
`/jobs/:id/cancel`, `/jobs/:id/retry`, `PATCH /volumes/:id`, `DELETE /volumes/:id` and `/volumes/:id/history`, `POST /notifications/read`, `POST /layout/preview`); `POST /shutdown` (the same stop as SIGTERM, answered 202 before the listener closes; the image does not use it); `POST /settings/reload`, `/settings/validate` and `/settings/tool-warnings`; `GET /plugins`;
`POST /plugins/test`; `GET /fs/dirs`; `GET /rclone/remotes`; the upload routes; `POST /thumbs/clear`; and the test routes (`/test/plug`, `/test/unplug`, `/test/reset`)
that exist only with `AIM_TEST_HOOKS=1` (and `/test/interrupt`, which delivers SIGINT or SIGBREAK to the worker's own handlers). [api.md](api.md) lists the web app's side of the same operations.

### Processes and how they end

Every outside program the worker starts goes through `sys.ts`, and one function there, `endTree(pid, { platform, grace })`, ends it and everything
it started: when a job is cancelled, when a tool passes its time-out (a `run` that times out now ends the whole tree, on both platforms), and when
AIM shuts down.

- On Linux and macOS it sends SIGTERM to the tool's process group and to every process below it, waits two seconds, takes a fresh snapshot of the
  process table and sends SIGKILL to the union, to an old pid only while it is still the same process. A process is identified by its pid and its start time: where `/proc` exists (every Linux system) each process of the first snapshot is recorded with field 22 of its `/proc/<pid>/stat` before anything is signalled, and a pid is signalled again exactly when a fresh read gives the same start time, whoever its parent is now, so an orphan adopted by a user's `systemd --user` is ended and a stranger that took a reused pid is not. Where there is no `/proc` (macOS, the `ps` fallback) the old rule holds: the fresh table must still show the pid under the parent it had or under init, so an orphan adopted by anything else survives. `grace: false` sends the SIGKILL at once.
- On Windows it does not run `taskkill /T` (which walks parent process ids and ends a stranger that took a dead parent's id): it reads the process list ONCE with Windows PowerShell from `%SystemRoot%` (`Get-WmiObject Win32_Process`, creation times as UTC ticks
  from the raw CIM date, a 5 second bound), proves the tool's descendants (a process born before the one it names as its parent is a stranger), ends the tool through the handle the caller holds and the proven descendants with one `taskkill /F /PID ...` from `%SystemRoot%\System32`. The entry on the tool's pid is the tool only if it began no later than the instant after the
  spawn (`startedAt`, 50 ms of slack); a tool missing from the list, or recycled, has no child ended and the note names the three possible causes; a process whose creation time (or its parent's) cannot be read proves nothing, is never ended and is named once as "Left running ... pid (name)"; the note goes to the caller's log (the job log for transforms, hooks and the restic backup), to a worker-wide sink (the worker's log) and from the rclone daemon's end to stderr and the worker's log, and a sink that throws never stops the end. A console program has no SIGTERM, so there is no grace
  step. Exit 0 and exit 128 (the process is already gone) are silent; any other failure is logged once and never thrown ([operations.md](operations.md#how-a-tool-is-ended), R1186).
- It never rejects. On Windows a child that has already exited is not handed to `taskkill` (its process id may be reused at once), and a `run` child that
  has already exited is not signalled by its pid on Linux either; its pipes are closed instead.
- The rclone daemon is asked to quit first: `core/quit` on its remote-control port (one second to be accepted), then up to three seconds for it to
  exit, and only a daemon that is still running, or could not be asked, goes to `endTree`. `core/quit` is posted only to a daemon that has
  answered `core/pid` with its own pid **and with the user name and password AIM made for that child** (since `v1.19.5` every call carries them, and the password is sent only after rclone has said it listens), never to a process that merely holds the port, to a child that exited, or to one that has been distrusted.
- The supervisor scripts (`scripts/start.mjs`, `scripts/dev.mjs`) have the same function for their children, because they are plain `.mjs`
  files that cannot import the worker and the image copies `start.mjs` alone. On Linux theirs sends one signal, since the supervisor owns the
  wait (its kill timer); on Windows it takes the same list and the same rule (`pidsToEnd`: the descendants proven by creation time, deepest first, one `taskkill /F /PID ...`, no `/T`; a root that is not its parent's child, or is older than it, ends nothing) and leaves a child that has already exited alone. `scripts/tools-run.mjs` (the `tools:fetch` timeout) loads the worker's function instead. The two proofs are two copies of one rule, tied by a test (R1195, R1208).

A tool is started by its absolute path, resolved by `tools.ts`: the tools folder first, then what ships with AIM, then `PATH` (see [operations.md](operations.md#the-tools-folder)). What ships with AIM is the
Immich CLI package (`node_modules/@immich/cli` of the worker, found from the worker's own module folder, never from the working folder) and, on Windows x64 only, the folder of programs that `corepack pnpm tools:fetch` filled: `vendor/tools/win32-x64` in a checkout, `tools/win32-x64` in a
build folder, each at a known position from the worker's code and never searched for up the tree (`AIM_BUNDLED_TOOLS_DIR` names another one). Linux and the image have no such folder by position, so unless that variable is set their lookups differ from before in one place only, the Immich CLI.
No `.cmd` or `.bat` file is ever run, and no shell string is built: a program that resolves only to a shim is reported and refused, and the
Immich CLI is started as `node <its JavaScript entry>`, for the copy that ships with AIM and for npm's shim alike.

### Where the platform matters

Behaviour that differs by operating system takes a `Platform` (`'linux' | 'win32' | 'darwin'`, `@aim/core/platform`) as a parameter, or an
injected value that defaults to the real one, and its tests run every value on every machine. That is the rule for new platform-specific behaviour. The default is read in one place, `currentPlatform()` in `packages/core/src/platform.ts`, and `main.ts` and the
scripts' entry points pass it down. A few existing defaults still read the host directly: `GROUPS` in `apps/worker/src/sys.ts` (a fact about the real host) and the host `path` and `PATH` delimiter of `tools.ts` and `isMountpoint` (they read THIS machine's disk and `PATH`, where host and platform are equal in production). The Script exporter's environment (`SYSTEMROOT`, `APPDATA`, `LOCALAPPDATA`, `COMSPEC`, `PATHEXT` on Windows) and the `isFile` execute-bit check take the platform they are given, and the pure-string builders (`scriptsDir`, restic's cache folder and `rclone.conf`, the timelapse list) follow `path.win32` or `path.posix` (R1188, R1189). `packages/core/src/platform.ts` is the one place for the default folders (Linux `/config` and
`/import`; Windows `%ProgramData%\AIM` and `%SystemDrive%\AIM\import`; none on macOS, which refuses to start until `AIM_CONFIG_DIR` and
`AIM_ALLOWED_ROOTS` are set) and for the delimiter of `AIM_ALLOWED_ROOTS`; a test fails when a quoted `'/config'` or `'/import'` appears in
product source anywhere else. A new install's sources and its `unmount_when_done` depend on the platform too: `defaultSourceInstances(platform)` and `defaultGeneral(platform)` in `packages/core/src/settings.ts` (Linux `block` and `ptp`; Windows one `volumes`, one `wpd` named Camera, and "Unmount when done" off; macOS none; `ptpip` is seeded nowhere), called by `SettingsStore.seed` only with the platform the worker passes, so no parse of a stored document ever applies a platform and the browser never guesses it. `apps/worker/src/root-compare.ts` is the one comparison of two roots (on Windows without regard to case, `/`
as `\`, no trailing separator). Anything that touches the real operating system (`icacls`, `taskkill`, the helper) sits behind an injected
runner with a fake in the tests and one small real test that skips on the other platform.

### The build folder

`scripts/build-app.mjs` (`corepack pnpm build:app`) assembles what the Dockerfile puts in `/app` as one folder that starts with `node start.mjs`: `worker/` (the worker's
production deploy, `dist/main.mjs` and `node_modules`), `web/` (Next's standalone output, the server at `web/apps/web/server.js`), `start.mjs`, `helper/aim-helper.exe`
(Windows), `VERSION` (its first line is the version the supervisor gives the worker and the web as `APP_VERSION` since `1.19.9`, when it is `MAJOR.MINOR.PATCH`) and, when the tools were fetched, `tools/win32-x64/`. It links no folder and makes no symbolic link, so the folder can be moved; the one thing that is not a plain copy is a big program of the fetched tools (4 MiB and up), which is a hard link where the volume allows one. It fails when the deployed worker has no copy of the Immich CLI. The worker is deployed with pnpm's hoisted linker and the shared-lockfile deploy
(`--config.inject-workspace-packages=true --config.node-linker=hoisted`, not `--legacy`, which ignores the lockfile under a hoisted linker): a flat `node_modules` of real
folders, the same locked versions the image installs with its isolated linker, and the build checks every deployed package against the lockfile. Next's standalone output
holds absolute junctions that break Next's own dependency lookup when copied as folders, so the build flattens it into one `web/node_modules` (a package present in two
versions fails the build) and removes the `.bin` folders. Any link left under the folder, and any `.env` or log file copied into it, fails the build. The Linux Dockerfile does not
use this script. Since `v1.19.0` no image uses it (the Windows container image that `Dockerfile.windows` built from its output is gone: [deploy.md](deploy.md#the-two-images)); a native run and, since `v1.19.1`, the Windows desktop app's build do. See [deploy.md](deploy.md#build-the-folder-from-a-clone). With `--with-node` (what the desktop app's build passes, [The desktop app](#the-desktop-app)) the folder also holds `node/` with AIM's own Node, `node.exe` and its `LICENSE`, copied (not linked) from the fetched archive and pinned in `scripts/tools-manifest.json`; Node is not a tool and appears in no tools report or `tools/` folder. The build stops before it builds anything when the flag is given and no fetched Node matches the pin.

### The Windows helper

`aim-helper.exe` is one console program in C# (`tools/win-helper`; `Dispatcher.cs`, `Job.cs`, `Volumes.cs`, `Wpd.cs`, `WpdCopy.cs` and `WpdLocalFiles.cs` beside `Program.cs` and `Json.cs`), compiled by `scripts/build-win-helper.mjs` with the C# compiler of the .NET
Framework that ships with Windows, so it needs no SDK and no NuGet. The worker and the supervisor each talk to a copy of it over its
standard streams: one JSON object per line, UTF-8, ASCII on the wire (every other character leaves as `\uXXXX`).

- A request is `{ id, cmd, ...args }`; the reply is `{ id, ok: true, ...result }` or `{ id, ok: false, code, message }`. A command that
  streams sends `{ id, event, ... }` lines before its final reply. A line that is not a request is answered with `id: null` and
  `BAD_REQUEST`, and the helper goes on. The codes are `BAD_REQUEST`, `UNKNOWN_COMMAND`, `NOT_FOUND` and `FAILED` (its message holds
  `Win32 error N`), for `volume.eject` also `REFUSED`, `IN_USE` and `ACCESS_DENIED`, and for the `wpd.*` commands also `BUSY`, `CANCELLED` and `DEVICE_GONE`; the client adds `HELPER_DIED`, `HELPER_UNAVAILABLE`, `TIMEOUT` and `ABORTED`.
- Commands: `hello`, `job.adopt { pid }`, `job.release`, and the device commands `volume.info`, `volume.eject`, `wpd.list`, `wpd.files`, `wpd.copy` and `wpd.cancel` ([below](#the-device-helper)); `job.adopt` is
  sent to the job helper only and the volume and portable-device commands to the device helper only. `hello` answers its version and the sorted list of commands. `job.adopt` creates a
  job object once per helper, with kill-on-close set, and assigns the named process to it; the helper is not in the job. `job.release` only
  clears the kill-on-close flag: it ends no process and takes no pid.
- The supervisor starts its helper first, `hello`, then `job.adopt` with its own pid, and only then spawns the worker and the web server, which
  join the same job as children. The worker starts a helper of its own right after it takes the instance lock and before it opens the
  database or starts any tool, and adopts itself. A crash, a process killed in Task Manager or a closed console therefore ends the worker,
  the web server and every tool they started, within seconds, and the next start recovers as after any crash.
- A helper that dies is, by design, a hard end of AIM: the job it holds kills the adopted process. The job-holding helper is never
  restarted. The supervisor does not restart the worker either: a worker that ends on its own makes it stop the web server and exit with the worker's code (but for a worker that ends on its own with 0, which makes the supervisor answer 0 on Windows; elsewhere the exit is the stopped web server's own, 1 or, if it exits after its own clean-up, 143 (a reading of Next, not run); older than `1.19.9`, and a test with stand-in children pins both platforms), so AIM as a whole ends, and whoever started it (the user, a Task Scheduler entry) starts it again; that start recovers. The helper ends when its standard
  input closes. It is started with all three streams piped, which gives it a console of its own, and it ignores Ctrl+C, Ctrl+Break and the
  console close, so a keypress in AIM's console does not end its own job.
- An orderly stop ends the tools first, as on Linux, then the worker releases its lock, sends `job.release` and closes the helper's standard
  input. The supervisor does the same after both its children have stopped, and waits up to five seconds for the helper to exit. A process
  the job kills exits with code 0, so the supervisor logs `start: stopped, exit <code>` on that path only: the line shows the release worked.
- A build without the helper still starts. The supervisor logs one line and the worker raises one `system.error` ("The Windows helper is
  missing: tools may be left running after a crash, and card readers and USB cameras are not listed"); a helper that is present but fails
  to start raises "The Windows helper could not be started (<reason>): …", and a relative `AIM_HELPER_PATH` is refused. `AIM_HELPER_PATH`
  names the exe (an absolute path); by default it is `helper\aim-helper.exe` in the build folder, found beside `start.mjs` by the
  supervisor (who passes it to the worker) or beside `worker\` by the worker.
- Device commands run in a second instance of the same program that holds no job and is restarted at most once a minute, so a crash in device code
  cannot take AIM down ([the device helper](#the-device-helper)).
- **No entry mode (since `v1.19.0`).** `v1.18.5` gave the helper a second mode, `aim-helper.exe entry <program>`, that was the Windows container image's `CMD` and turned Windows' shutdown event into the line `stop` on the supervisor's standard input. The image is gone and so is the mode (`Entry.cs`, the `AIM_HELPER_ENTRY` variable and its self-tests): the helper has the protocol loop and nothing else. What the mode fed stays as a general mechanism of the supervisor: with `AIM_PARENT_LINK=stdin` (`scripts/start.mjs`, `underParentLink`) the line `stop` on its standard input, or the end of that input, is a stop on every system, read by `watchParentLines(input, { onStop })` and registered through `bufferStopSignals` so a stop during the helper handshake is held. The supervisor logs each step as `start: stop: ...`, and on Windows ends the web through its own child handle first (`endByHandleFirst`: the process list and `taskkill` only if it is still there after 3 seconds) and, when the kill delay runs out, both children by their handles; its children get no standard input from it (`ignore`) so they cannot read the `stop` line. The owner of that link is the Windows desktop app ([The desktop app](#the-desktop-app); built, not yet run by anyone); the Windows shutdown event is the reason the link is a pipe and not a signal (libuv gives Node no way to see CTRL_SHUTDOWN_EVENT).

### The device helper

The commands that ask Windows about drives and about portable devices run in a second instance of `aim-helper.exe` that holds no job (R1076). Wave 2 (v1.18.1) uses it for
`volume.info` and `volume.eject`; the camera wave (v1.18.3) adds `wpd.list`, `wpd.files`, `wpd.copy` and `wpd.cancel` ([below](#the-portable-device-commands)).

- **Who starts it.** `createWorker` starts it with `startDeviceHelper` right after the job helper and only when the job helper is running, from the
  same path (`AIM_HELPER_PATH` or the build folder's), so a missing or broken exe has already raised its one alert and there is no second one. It is
  started with all three streams piped, answers `hello`, and is never sent `job.adopt`: it is in no job, so nothing it does can end the worker. If only
  this instance cannot start, there is one alert of its own, `The Windows helper for card readers could not be started (<reason>): card readers are not
  listed`, and the worker goes on.
- **Restart.** A device helper that dies is started again, at most once a minute (`restart: 'once-a-minute'` in `WinHelper.died`; `hello` runs again): if the
  last restart was less than a minute ago it stays down and an alert says what it provides is not available, and a restart that fails raises its own alert
  (`The Windows helper stopped and could not be restarted (<reason>): …`) and leaves it down. Every restart is reported. While it restarts or is down,
  `has(cmd)` is false, which is how the lister knows to ask nothing.
- **What happens to cards while it is down.** A card already identified stays listed while its drive letter answers with the same volume serial, and its
  eject answers that the helper is not running; a card not yet identified waits ([the card reader](#the-windows-card-reader)). The job helper is
  never asked a volume command, and its death still ends AIM.
- **Stop.** The device helper stops after the lock, the database and the rclone daemon are done and before the job helper (the job helper is the last
  to go, as its job releases the worker only then): its `stop()` sends the no-op `job.release` and closes its standard input. The path where opening the database fails stops it before the job helper too.
- **`volume.info { letter }`** answers `driveType` (`removable`, `fixed`, `network`, `cdrom`, `ramdisk`, `unknown`), `bus` (lower case, `usb`, `sd`, `mmc`,
  `sata`, `nvme`, … or `null`), `fstype`, `label`, `serial` (upper-case hex, 8 digits, or 16 for a 64-bit NTFS serial), `size` in bytes and `hasMedia`, and
  `serialBits: 32` only when an NTFS volume gave just the 32-bit serial. It uses questions only: the volume (and, for the NTFS serial, its root folder) is opened
  asking for no access rights (desired access 0: still an open, with a sharing violation read as IN_USE), and the only control codes sent are the storage property query and the NTFS volume data query. Nothing is mounted, repaired or
  written. The low 32 bits of `serial` are what Node's `stat` of the drive root gives as `dev` (measured on fixed NTFS disks), which is how the lister
  notices a changed card without asking. An empty slot is `hasMedia: false` with every other field `null`; a volume Windows cannot read (ext4, unformatted)
  is `hasMedia: true` with no file system, label or serial; a network or RAM drive is answered with `driveType` and `hasMedia` alone, because asking a
  dead share could hold the helper; a letter that is not a drive is `NOT_FOUND`. The helper asks Windows not to show an "insert a disk" box.
- **`volume.eject { letter }`** decides before it opens the volume for the eject: it refuses (`REFUSED`) the system drive (`%SystemDrive%` and the drive of the
  system folder, whatever its type), a network, RAM, optical or unknown drive, and a fixed disk that is not on a USB, SD or MMC bus or whose bus cannot be
  read (R1106, R1112; the bus of a fixed disk is read through the same no-access handle as `volume.info`). Then it opens the volume with read and write
  access (the documented recipe for the lock; whether read alone would do is one of the owner's checks) and sends in this order and no other: lock (retried every 100 ms for 2 seconds), and only if the lock worked, dismount,
  allow removal, eject. A lock that fails is `IN_USE` and nothing else is sent; Windows refusing the open is `ACCESS_DENIED`; a refused dismount or eject, or a
  volume that still has media 3 seconds after the eject, is `FAILED`. An empty slot or a letter that went in between sends nothing and answers ok if the
  drive has no media or no letter. It never ejects a device (no handle to the disk or the reader), so a multi-slot reader's other cards stay, and no
  data is read or written through its handle. The order is in `EjectSequence`, which `tools/win-helper/selftest/EjectSequenceSelfTest.cs` runs against a
  scripted fake volume and a fake clock; the self-test is compiled by the test helper only and is never in `aim-helper.exe`.
- **`AIM_HELPER_TRACE=1`** makes the helper write one line to standard error for every volume it opens and every control code it sends to it. It is off by default
  and is how the tests, and the owner's hardware check, see exactly what reached a volume.

### The Windows card reader

The source is `sources/volumes.ts` (`VolumesSource`, type `volumes`, "Card reader", capabilities `cameraFolders` and `removable`, not `mounts`); the lister
behind it is `sources/volume-lister-win.ts`, and `sources/volume-lister.ts` holds the interface and `listerFor(platform)`, which gives a lister for
`win32` only. `builtinSourceTypes` registers `volumes` through that seam, `wpd` through its own seam (`wpdTypeFor`, every Windows worker), `ptpip` everywhere and `block` and `ptp` on Linux only. A session is a `DirSession` over the
drive root, closed by doing nothing, so a card is read in place and the source never writes, renames, deletes or sets a time (`volumes.guard.test.ts` reads
the sources and fails on a write call, an `unsupported` eject answer, or a `volume.eject` request from anywhere but one place).

- **Change detection per (letter, dev).** Every poll stats `A:\` to `Z:\` at once. A stat that fails means no volume or no media, and the letter's memory is
  dropped. A stat that answers gives `dev`, the volume serial; the lister remembers `(letter, dev)` and the answer it got for it, and asks the helper
  (`volume.info`, 5 seconds) only when `dev` differs from the remembered one. The reply is checked: an unknown drive type, a serial that is not 8 or 16 hex
  digits, a size that is not a number, or a serial whose low 32 bits are not `dev` make the volume no card, are logged once and are remembered for that `dev`.
  A volume that is not a card because of its type (network, RAM, optical, unknown) is remembered the same way and not asked again.
- **A bounded stat.** `boundedStat` in `fsutil.ts` (the check behind `mountedNow`, now also this) answers, refuses or times out after 5 seconds on an
  injectable timer. A letter whose stat has not settled is not stat'd again: later polls answer for it at once, so a dead mapped drive holds one libuv
  thread, not one per poll. A stat that throws at once counts as refused.
- **Unknown is not gone** (R1118). The helper identifies a volume, it does not keep it: with no helper, or a restarting one, a letter whose stat answers with
  the remembered `dev` keeps the remembered description (the same object); a new letter or a changed `dev` is listed only after the helper answered; a stat
  that fails removes the card at once; a stat that times out keeps an identified card for that poll and admits no new one. After an ok eject the letter's
  memory is dropped at once, so neither a helper outage nor a slow stat nor an old `dev` can bring the ejected card back.
- **The decision** is `isCardVolume` (media, and removable or a USB, SD or MMC bus) and then the drives AIM uses: the system drive plus
  `ownRootsOf` in `volume-own-roots.ts` (the config folder, `allowedRoots`, `AIM_DROP_DIR`, every drive-letter path in an enabled exporter's or source's settings),
  each compared with the drive root by `isWithinRoot(…, 'win32')` of `root-compare.ts`, the one comparison. The roots are read again on every poll.
- **The id** is `volumeIdOf`: the serial in Linux's spelling (`XXXX-XXXX`, or the 16 digits), else label and size, formed by `volumeIdFor` in `lsblk.ts`, the
  function the `block` source uses, so a card has one id on both systems. The card's key in the device manager is its drive root (`E:\`), so a new card in
  the same slot is a new plug.
- **Eject** (`WindowsLister.eject`) sends `volume.eject` from one place only, and only after: a helper that is running now and has the command (checked
  twice, the second time in the turn of the request, so a request never waits for a restart), then a fresh stat within 2 seconds that shows the same `dev` and the
  very description the source listed (`confirm`). Its budget is 11 seconds in all: the stat, a request of at most what is left less one more 2-second stat (and
  none under 5 seconds), and the stat that confirms a `NOT_FOUND`. The helper's codes become refusals: `IN_USE` is `EJECT_IN_USE_MESSAGE`; the others have
  messages of their own ([operations.md](operations.md#unmount-and-eject-on-windows)); `NOT_FOUND` is an eject only if AIM's own stat then fails. This
  source never answers `unsupported` (R1119): a volume stays mounted until Windows ejects it, so every case that is not a confirmed eject is `in_use`.

### The portable-device commands

The USB camera's four commands run in the device helper and are served by `Wpd.cs`, `WpdCopy.cs` and `WpdLocalFiles.cs`. The device argument is `device`, not `id`, because `id` is the request number that the client overwrites. **None of them has been run against a real device**: the tests use a fake helper
executable and, on Windows, the real helper with no device present (`wpd.list` is `[]`, an unknown device is `NOT_FOUND`).

- **`wpd.list`** answers `devices`: each portable device whose protocol starts `MTP` or `PTP` (never `MSC`, so a card reader or stick is never one), as `{ id, vendor, model, serial, name }`, found by opening the device once read-only and remembering what it said for the life of the helper;
  and `unreadable`, devices Windows lists but would not let the helper open (a locked phone), with a code. One request asks at most one outstanding list; it cannot be cancelled in the helper (a camera hung in `Open` pins its thread), so a list given up on costs a thread.
- **`wpd.files { device }`** answers every file under each storage that has a top-level `DCIM` (any case), and, when NO storage has one, every file under every storage (D92, R1176: `whole: true`): `{ handle, relpath, store, size, modified }`, `relpath` the object names from the storage down joined with `/` with the storage's own name dropped, `store` a token that tells the device's storages apart (made from the storage's name by the file-name rule, or replaced by its position),
  `size` 64-bit (`null` when the device gave none; the `0xFFFFFFFF` MTP size of a clip of 4 GiB or more is resolved from the stream's own length where it opens), `modified` the device's own clock as text (`yyyy-MM-ddTHH:mm:ss`) or `null`. A device that shows no storage is `BUSY` (a locked phone and a camera with no card look alike, R1177). The reply also says `storages` (the storages that have a `DCIM`), `storageCount` (all the storages the device showed) and `whole` (it was read whole); the worker logs "shows N storages and no file on them" (or "... none with a DCIM folder ...") from them when nothing is listed; a device with no storage at all is answered BUSY by the helper and the worker logs its message, "The device shows no storage: it is locked, has no card, or is in use by another program". It costs one property read per object and one listing call per 32 objects; the bulk property interface
  would be faster but needs a callback that cannot be tried without a device, so it is not used.
- **`wpd.copy { device, handles, dir, tag }`** streams each named file to `<dir>/<store>/<relpath>.part` and renames it when whole, and sends one event per file, `{ id, event: 'file', handle, path | error }`, before the final reply. `dir` is an existing absolute folder. It never replaces a file and never touches a `.part` it did not make (that file is an error and the batch goes on),
  refuses a device file name that is not a legal Windows name (or is over 240 bytes, or is a device name) as that file's error instead of changing it, removes the `.part` of a cancelled, cut-short or interrupted file, and is written to remove it within about five seconds when the helper's standard input closes (the owner's check looks). A device lost or locked as a whole, judged by a probe of the device, ends the copy `DEVICE_GONE` or `BUSY`;
  anything else is that file's error and the reply is ok (it can say `copied: 0, failed: N`); a describe or an open that fails with a FAILED code gets the device probe too, and a probe that throws means "cannot tell" (R1181).
- **`wpd.cancel { request | tag }`** tells a running copy to stop (`cancelled: true` means the request was told, its own reply is the outcome). A duplicate live tag is `BAD_REQUEST`.
- **Threads.** The commands that talk to a device run on their own MTA threads through the dispatcher, so a cancel is read while a copy runs and a camera that hangs cannot hold up `hello` or the card reader's `volume.*`, which stay inline and in order.
- **Read-only by construction.** The device is opened with read access only (`GENERIC_READ`) and never again with write access, whatever Windows answers; files are read from streams opened for reading; no Windows Portable Devices command is sent. A test reads the source and fails if it contains `Delete`, `CreateObjectWith`, `SetValues`, `WPD_COMMAND_STORAGE_FORMAT` or `WPD_COMMAND_OBJECT_MANAGEMENT_DELETE`.
  With `AIM_HELPER_TRACE=1` the helper writes every `wpd open … access=0x80000000`, `wpd enum`, `wpd values` and `wpd stream … STGM_READ` it makes, which is how the owner's check sees that nothing else reached the camera.
- **The COM declarations** (`IPortableDeviceManager`, `IPortableDevice`, `IPortableDeviceContent`, `IPortableDeviceProperties`, `IPortableDeviceResources`, `IPortableDeviceDataStream`, the value and key collections) are declared by hand, and only up to the methods the helper calls: `Delete`, `SetValues`, `CreateObjectWith…`, `Move` and `Copy` are not declared at all, and an unused slot is a `ReservedN`
  that cannot be called by mistake. A self-test that runs with no device compares each interface with the type library of `PortableDeviceApi.dll` (the IID, and every named method at its slot) and the 25 property keys with `PortableDevice.h`. It proves the declarations match Windows's own; it proves nothing about a camera.
- **A restart on request.** `WinHelper.restart()` ends the device helper and starts it as after a crash, only for a helper started with the once-a-minute rule (never the job helper), only while up, and never while a `volume.eject` has been sent to it and not answered, for 30 seconds (the worst case of an eject by `Volumes.cs`'s own windows and an allowance for its blocking calls); the old process is waited for at most five seconds, and if it does not end
  the restart is reported failed and the helper is treated as down. The worker asks for it only when a copy's reply is overdue after a cancel ([below](#the-camera-core-and-its-transports)).

### The camera core and its transports

Cameras are one source with three transports. `sources/camera/core.ts` holds `CameraSource` and `CameraSession`, which implement the `Source` contract once for every camera; `sources/camera/transport.ts` is the five-operation interface a transport implements, and a transport knows only its own wire:

```
CameraTransport { detect(): CameraPort[]; identify(port, timeoutMs): CameraIdentity; list(port, signal?): CameraFile[] | CameraListing; fetch(port, files, workDir, signal?): AsyncIterable<Materialized>; release(port) }
```

- **Transports.** `camera/gphoto2-transport.ts` (Linux, the `gphoto2` command line; `sources/ptp.ts` is the wiring of it: `PtpSource`, `PtpSession`, the `ptp` type), `sources/ptpip/transport.ts` (PTP/IP, `sources/ptpip.ts`, the `ptpip` type) and `camera/wpd-transport.ts` (Windows Portable Devices over the device helper, `sources/wpd.ts`, the `wpd` type).
  The interface has three widenings of what a first design had, for behaviour that must not change: `CameraPort.model` and `.address` are optional, `CameraFile.folder` and `.name` are required, and `list` may return a `CameraListing` (files and the folder names it saw) as well as a list. `list` takes an optional `signal` so a cancel reaches a listing.
- **What the core owns**, so that every transport has it and none can lack it. The probe cache and the busy and failed back-offs (a busy listing 30, 60, 120 and 300 seconds; an unreachable network camera the same, its connection step bounded at 10 seconds); the idle re-probe of a network camera (`reprobe_s`);
  batching (20 files and 256 MiB, a file of unknown size or 4 GiB alone in a batch); the card's id, `ptp-<serial>` whatever the transport (a blank serial is no serial; then `ptp-<model>-<port>`), so history, nickname and rules carry across transports; the tool-installed gate (the `gphoto2` command, the Windows helper); and the path rules.
  The core decides *busy* by `instanceof BusyError` and *unreachable* by `port.network`, not by which error a transport threw.
- **The path rules**, all in the core, all before a transport is asked for a file and re-checked after: a folder or name that is not a safe path is `unsafe path` (on Windows also a name Windows cannot hold, judged by the platform the copy lands on, passed down as a parameter: Linux and macOS keep the old three checks and are proved unchanged on every platform by a test that runs the Windows-only names under `linux` and `darwin`);
  for a transport that stages a copy as `<name>.part` (the helper and the PTP/IP transport pass `stagingSuffix`; `gphoto2` stages nothing and is judged as before) a name ending in the suffix is `reserved name` and a name that folds equal to an earlier one's (`foldName`: NFC, upper then lower case, on Windows and macOS only; wide on purpose, exact on Linux) is `duplicate name`, the first listed wins; and
  after the copy every `Materialized.path` must be under the work folder (`within`), or the file is refused as `unsafe path`. The USB transport yields the path it computed under the work folder after checking the file on disk, never the helper's spelling of it (the helper reports long names, the work folder may be in 8.3 form).
- **Errors.** A transport that throws from `fetch`, or yields fewer results than files, fails the unanswered files with `Download failed: <reason>` or `The camera did not hand over this file`; a cancel reads `Cancelled`.
- **Timeouts and bounds are on an injected clock** (`test/helpers/manual-timers.ts` in the tests), so the tests prove a stalled camera without waiting.

#### The PTP/IP client

`sources/ptpip/packets.ts` encodes and decodes the packets and datasets of PTP/IP and holds every bound of what a camera may send (a string of at most 255 characters, 16 storages, 100,000 handles in one answer, an object of at most 2^44 bytes: a camera's data is hostile, so a malformed packet ends the session and a listing with one corrupt object information fails whole instead of dropping the file),
and **the allow-list**: `ALLOWED_OPERATIONS` is GetDeviceInfo, OpenSession, CloseSession, GetStorageIDs, GetStorageInfo, GetObjectHandles, GetObjectInfo, GetObject and GetObjectPropValue, and `send` throws on any other code before a byte leaves, so no operation with a data phase from the initiator exists. `ptpip/session.ts` runs the two
TCP connections (command and event) and the transactions with their timeouts (connect 10 s, handshake 10 s, an operation's answer 30 s, a transaction 60 s, a minimum of 32 KiB/s averaged over 60 s, writes to the local disk 10 s) on the injected clock, streams an object to a sink, cancels by the Cancel packet on the event connection and closes after two seconds, and runs the maker hooks. `ptpip/transport.ts` lists (GetObjectHandles for the whole store, the tree rebuilt from each object's parent,
a folder the answer left without children walked by its handle, bounded, and a short answer never shown as the whole card), reads each object's size (`ObjectSize` 0xDC04 when offered, else the 32 bits of its object information), writes `<name>.part` through the local store and renames it with the work folder's `renameRetry`, and opens a session for each identify, listing and fetch batch (a batch reopens its session up to three times when a connection dies mid-file).
The listing has its own caps (30 minutes, 200,000 objects, 64 folders deep). The initiator's number (a GUID) is kept in the card's `source_state` (`ptpip-guids.ts`; `{"ptpip":{"guid","port"}}`), found by port before the card exists and saved at the first connection after its row exists. **Forget history** keeps that one key (`keepCameraState` in `ptpip-guids.ts`, called by `commands.ts`) and clears the rest, a change to a code path that Linux reaches only for a card whose state carries it.
A file's time is read from ObjectInfo's modification date, else its capture date, as if UTC whatever the suffix or the PC's zone, and a time that does not parse is 0.

`sources/ptpip/session.ts` also defines `MakerSteps` (`name`, `matches(deviceInfo)`, `extraOperations`, and the optional `beforeOpen`, `afterInit` and `beforeList` hooks, each bounded at 90 seconds on the injected clock): a maker's extra operation codes would join the allow-list for that maker's session only, none may write or delete, and `makers/guard.test.ts` makes any file under `makers/` fail until
its codes are pinned in the guard. **No maker module exists** (the owner's D76: USB is the priority and the network is best effort with the standard client), so `PINNED` is empty and the hooks are unused; a maker whose network transfer cannot be done without data sent to the camera is recorded as "not supported over the network; use USB" ([operations.md](operations.md#network-cameras-what-each-maker-needs)).

#### The USB transport

`WpdTransport` sends four commands to the device helper (`wpd.list`, `wpd.files`, `wpd.copy`, `wpd.cancel`) and no other (a source guard pins them; a camera is never ejected). The helper identifies devices; its absence is not an unplug: while the helper is down or restarting the cameras already listed stay listed and a new one waits (R1118, R1119). A copy is one request per folder batch, one at a time across
cameras; its per-file events become results as they arrive. It is bounded by progress, not size (R1137): a window of two minutes is armed when the copy is sent and again after each event, and when it runs out the transport looks at the in-flight files' `.part` and finished path under the work folder and re-arms if one grew or appeared, else cancels; a clip of unknown size or a slow link therefore
completes while bytes arrive, and a wedged driver is noticed within about two minutes. A cancel sends `wpd.cancel` by the copy's tag and waits up to 10 seconds for the copy's own reply, because the next copy would be refused as busy; if the reply never comes, or never comes after every file was done, the device helper (never the job helper) is asked to restart, once per batch, holding the camera's line until it is up.
A file's time is the helper's `modified` text turned into the PTP form and read as the PTP/IP source reads it, and the copy's own time is set to it (the importer dates a file with no date of its own from the local copy). A size the device did not say is `0xFFFFFFFF`, as for PTP/IP. The camera's port key is `wpd:<first 16 hex digits of the SHA-256 of the lower-cased device id>`, since the device id is a long path with `\`, `#` and `?`.
The type is registered on every `win32` worker, as the card reader is: with no device helper it lists nothing; with a helper that has no `wpd.list` an instance is refused once with "The Windows helper (aim-helper.exe) is older than this AIM and cannot read USB cameras; build AIM again to replace it" (R1134). `aim-helper` is a need of the card reader and the camera in `tool-needs.ts` (flag `windowsOnly`, found by its own path in `helper-tool.ts`),
which is how Settings, Tools, the Dashboard strip and the save-time warnings name it.

### Eject

`Source.eject?(id)` is the contract ([plugins.md](plugins.md#sources)); the device manager (`devices.ts`) does the rest.

- **Order.** `unmount` closes the session first (a close that throws is no eject), then asks the source. `ejectCard` sets the state `ejected` in the turn the
  answer returns, so no poll can see the card absent in between; a card that left the dashboard meanwhile is not brought back. The view of a card of a
  source that has `eject` carries `ejects: true`, which makes a finished card read `Imported` until it is ejected.
- **Exclusive** (R1117). `ejecting` is set from the first line of Unmount and of the post-job release; while it is set, a second Unmount, `openSession`, Import and Retry answer
  409 `Unmount in progress` and the gate re-evaluates nothing (the Unmount does it once the eject refused). An Unmount of a card still `detected` is refused for a source that
  ejects. The eject has a deadline, `EJECT_DEADLINE_MS` of 15 seconds, on the injected poll timer: no answer reads as a throw (refused, never safe) with its own words ("Windows did not finish ejecting this card in time."), a late answer is
  ignored, and the card's next Unmount answers 409 (and the automatic eject after a job is not made) while that eject has not settled, for at most `EJECT_STALL_HOLD_MS` of 30 seconds and not past the card's unplug (the hold's timer goes with the card); the session close inside an Unmount and the release after a job are bounded by the same deadline (R1190).
- **A logical clock.** Every listing takes `listedAt = ++seq` when it is asked for and the eject takes `ejectedSeq = ++seq` when its answer returns; a listing counts as the
  card being back only if `listedAt > ejectedSeq`, so a poll that began before the answer cannot undo the eject, and one that began after it is a new plug.
- **How long the row stays.** An `ejected` row survives polls that list nothing and polls that fail; it is dropped when a poll lists any volume at its key, or its card id under
  another key, or after `EJECTED_KEEP_MS` (24 hours, from the eject on the injected clock). It is in memory only.
- **After a job**, `releaseAfterJob` ejects only with `unmount_when_done` on, only for a card that finished (not `error`), and only once nothing of AIM holds the volume; a
  refusal leaves `done` with the reason added to the job's message and sends no `card.removable`.

### The event stream

State reaches browsers as a stream of events, so a page never polls for a job's progress.

```mermaid
sequenceDiagram
  participant W as Worker (Bus)
  participant R as Web: /api/events
  participant B as Browser (EventsProvider)
  B->>R: GET /api/events (session cookie)
  R->>W: GET /events (bearer token)
  W-->>R: data: state snapshot
  W-->>R: device, job, log, notification events
  R-->>B: the same bytes
  W-->>R: data: {"type":"ping"} every 15 s
  Note over R: every 15 s the relay checks that the session still exists,<br/>and ends the stream when it was revoked or expired
```

The worker's `Bus` throttles a job's progress to two events a second. Event types (`packages/core/src/events.ts`): `state` (the whole picture, sent first on
every connection and when health or "paused" changes), `device`, `device_removed`, `job`, `log`, `notification`, `notifications_read` and `ping` (sent every 15 s, no state: it lets the browser tell a silent stream from a lost one). In the browser one
`EventsProvider` per tab owns the connection and `applyEvent` folds each event into the state that components read through `useEvents`. When the
connection drops, or 45 s pass with no event at all, it reconnects and fetches `/api/state` again to resync.

## The desktop app

`apps/desktop` (`@aim/desktop`) is the shell of the Windows desktop app (design §6.1). Nothing of it runs in the image or in a native run. It is written to what the design says. Every module below is tested with stand-ins for Electron, and the gate's app smoke has started the unpacked app for real and read most of what is said here from the running program; nobody has run it from the installer or used it by hand ([testing.md](testing.md#what-the-desktop-app-has-and-has-not-been-shown) says which statement is which). The desktop app is Windows-only (D144, `1.19.17`): the Linux app's build, its smoke and the shell's Linux code were removed, a shell started on another system refuses with one sentence ("the AIM desktop app runs on Windows only; on Linux, run the server image (docker)"), and the Linux desktop app comes back in a later sprint as an AppImage; macOS waits (D101). The shell's platform type is `'win32'`. Wave 3 (`v1.19.5`, released 2026-11-25) added the tray, start at sign-in, the page's calls, notifications, other devices, the port module and the stop's timing; the tray, the notifications, the start entry and other devices have been run only with stand-ins for Electron and Windows, and the port and stop parts were read by the smoke. `1.19.18` (released by build 44; the app's smoke ran the settings push below in the built program in the platform builds 45 and 47, and no installer of it has been installed) adds the Settings pane "Desktop app" and the settings push below, the second sign-in switch, the installer's wizard and the record of tools left out at install ([The installer and its tools page](#the-installer-and-its-tools-page)).

### Three layers

1. **The shell**, `apps/desktop`: Electron's main process and one preload script, in TypeScript. It owns the window, the tray, the single-instance lock and the life of the server, and holds no AIM logic. Since `v1.19.5` the tray (design §6.6) keeps AIM running when the window is closed, shows what AIM is doing, and carries the two switches, Other devices, the log folder and Quit.
2. **The server folder**: `corepack pnpm build:app --with-node`'s output, which is [the build folder](#the-build-folder) plus `node/` (AIM's own Node: `node.exe` and its `LICENSE`, [deploy.md](deploy.md#building-the-app-from-a-checkout)). The shell starts `node/node.exe start.mjs` and nothing else (D106): there is no second supervisor, and the shell does not use Electron's own Node for AIM. The folder is plain files beside the shell's archive, because a program cannot be started from inside it.
3. **The tools**: `tools/win32-x64/` inside the server folder, as in a native Windows build folder.

In a packaged app the shell is `resources/app.asar` (`dist/main.cjs`, `dist/preload.cjs`, `static/`) and the server folder is `resources/aim/`; in an unpackaged run (`electron .` in `apps/desktop`) the server folder is the repository's `dist/aim`. The installer and the zip are made by `corepack pnpm build:desktop` ([deploy.md](deploy.md#building-the-app-from-a-checkout)).

**Only `src/main.ts` and `src/preload.ts` load Electron.** Every other module takes Electron's objects as parameters (the dialog, the session, the window, the lock, the clock, `fetch`, the process) and is run in the tests with fakes. Two things hold that: a lint rule on `electron` imports, and `src/imports.test.ts`, which reads every source and refuses any way of loading the package (a type-only import excepted) outside the two files. The `desktop` test project also sets `ELECTRON_SKIP_BINARY_DOWNLOAD=1`, so a slip fails instead of downloading Electron's program.

### The modules of `apps/desktop/src`

| Module | What it owns |
| --- | --- |
| `entry.ts` | How a launch begins: the plan, the folder Electron keeps the window's storage in (made with its parents, then told to Electron), and the choice between running the shell and `--quit`. Any failure of a normal launch is a message box and exit code 1; a `--quit` launch shows nothing and always exits 0 or 1. |
| `boot.ts` | The plan made before Electron is ready: the shell's folders, the window's storage folder (`%LOCALAPPDATA%\AIM\window`), the server folder, whether developer tools are allowed (an unpackaged run only), the launch mode, and the OneDrive note. A system that is not Windows has no plan: the launch ends with the sentence above (also `--quit`, which exits 1 and shows no box). |
| `paths.ts` | The folders of design §6.3: `%LOCALAPPDATA%\AIM`, `config\` inside it, the log `logs\aim.log`, the settings file `desktop.json`, and the import folder (`Pictures\AIM`, or `AIM` in the user's folder when Pictures is inside OneDrive: D119). The config folder equals the core's `defaultDirs` with `AIM_DESKTOP=1`, and a test compares them. |
| `settings.ts`, `settings-store.ts`, `rename-retry.ts` | `desktop.json`: `webPort` and `workerPort` (8000 and 8001), and the switches `startAtSignIn` (off), `showWindowAtSignIn` (off; since `1.19.18`, D148: whether a start at sign-in shows the window or stays in the tray, used only while `startAtSignIn` is on), `openOnCard` (on), `otherDevices` (off; written only by the shell, after its native question) and `trayHintShown`; a key an earlier build wrote (`network`) is ignored and kept. Every change of the file in the shell's process (the page's `setSettings`, the tray's check items, the hint, the ports, the other-devices switch) goes through the one chain of `settings-store.ts`: read, merge, write the whole document, remember it, call the hooks, one change after another, so no change is lost.  A missing file gives the defaults; a file that is not JSON or not an object is moved to `desktop.json.bad`; a bad field takes its default; keys a later release adds are kept when the file is written. A file that could not be read (refused past the retry schedule, a folder in its place) stops the start with a plain reason and moves nothing. Writes are one after another, through a temporary file and a rename; a rename or read refused by a scanner is retried 20, 40, 80, 160, 320 and 400 ms, the same schedule as the worker's (`rename-retry.ts` is the shell's copy, and a test compares it with the worker's). |
| `ports.ts`, `free-port.ts` | The pair of ports. The remembered pair if both are free, else the next pair upward, by two (8002 and 8003, ...), at most 50 pairs. A port is free when the shell can listen on it on `127.0.0.1` and a connection to `127.0.0.1:<port>` made right after, sending nothing, is refused (on Windows a bind on loopback can succeed while another program holds the wildcard address): an accepted connection, a 1 s timeout or any other error counts as taken, and a program that listens only on IPv6 or on `[::1]` reads free, since AIM's web binds `127.0.0.1` and starts beside it. The shell never listens on any other address: until `v1.19.4` it also listened on `0.0.0.0`, and the first listen of a program with no firewall rule there made Windows ask its firewall question at the first start, which belongs to the Other devices switch (a test refuses any `.listen(` in the shell's sources without a loopback host: `listen-hosts.test.ts`). A changed pair is saved. |
| `secret.ts`, `proof.ts` | The window's secret (32 random bytes, 64 hex digits, new at each start), and the proof: a nonce, the HMAC the web must answer, a constant-time compare, and the request (5 s, no redirect, at most 1024 bytes read). |
| `server.ts` | The environment the shell gives AIM (`serverEnv`) and AIM's life as a child process (`startServer`). |
| `shell.ts`, `shell-types.ts`, `texts.ts` | The state machine and its wiring (since the split of wave 3, the parts below are modules of their own that `shell.ts` joins), the shell's types, and every sentence the shell says. |
| `page-loss.ts`, `shell-log.ts`, `proxy-env.ts` | Since `1.19.17`. `page-loss.ts`: a page that is lost (the window's `render-process-gone`, other than a clean exit, or a main-frame `did-fail-load` of the app's origin that is not an abort) is loaded again while AIM runs and its web is trusted, at most 3 times in 60 seconds on the monotonic clock, and then the shell shows its failed state ("AIM's window stopped working", the server left running, a hidden window shown); proved on fakes, no real renderer was crashed. `shell-log.ts`: the shell's own bounded log `shell.log` beside `aim.log` (whole lines with a timestamp, one `.old` generation at 256 KiB, never throws). `proxy-env.ts`: with `NODE_USE_ENV_PROXY=1` and nothing exempting it, `127.0.0.1` is added to `NO_PROXY` before the shell's first request (whether Electron's Node reads that switch for `fetch` was not checked). |
| `tray.ts`, `tray-side.ts`, `window-visibility.ts`, `quit-flow.ts`, `quit-question.ts` | The tray (design §6.6): the icon and its menu rebuilt from the shell's view at every refresh, what the status line and the check marks show, a close that hides the window and the first-hide hint, Quit with its question while an import runs, and the put-back of a window a question had to show. Since `1.19.18` the menu has **Show the window at sign-in** right below **Start when I sign in**, greyed (`enabled: startAtSignIn`) while that is off, and **Other devices…** opens `/settings#desktop-app` (the pane that holds the section). |
| `notify.ts`, `page-calls.ts`, `page-notices.ts`, `page-side.ts` | What the page may tell the shell (a notification, the unread count, a device attached, what AIM is doing: each checked, none trusted), when a notice is shown (only when the window is not in front, once per id, at most five a minute) and how (a system notification, or the tray's balloon where the install has no Start menu entry), and what "open when a card is plugged in" does. |
| `autostart.ts`, `autostart-follow.ts` | Start at sign-in (design §6.6): the system's per-user start entry through Electron, read at each start and followed when the switch changes; `--hidden`. |
| `network.ts`, `status-lines.ts`, `web-trust.ts` | Other devices (design §6.7): the switch, its native question and refusals, the supervisor's `@aim ` status lines read and distrusted, and the window's trust in the web's port, which is thrown the moment the web ends. |
| `port-holder.ts`, `port-holder-judge.ts`, `port-holder-system.ts`, `previous-run.ts`, `lock-reader.ts`, `install-programs.ts` | Another program on AIM's port, and the stop's timing (design §6.2; the code's own comments cite §6.7): who holds the web's port (through PowerShell) and whether it is a leftover AIM of the user's own that may be ended; the wait for a previous run that still holds the config folder; the shell's copy of the worker's lock rules; and the listing of programs that run from the install folder, which `--quit` waits for. |
| `window.ts` | The window's options, the secret on its requests, the navigation and permission rules, the clearing of stale state, and the adapter from an Electron window to the state machine. |
| `ipc.ts`, `bridge.ts`, `pickers.ts` | The bridge `window.aimDesktop` and what answers its calls in the main process. |
| `quit-request.ts` | `AIM.exe --quit`: whether the command line asks for it, and the wait. |
| `log-tail.ts` | The last 30 lines of the log (each cut at 1000 characters, control characters removed, at most the last 64 KiB read) for the failed page. |
| `main.ts`, `preload.ts` | Wiring only. `main.ts` gives the modules Electron's objects, the real files, the real clock and `fetch`, and registers Electron's events; the one `if` of it acts on an answer a tested module gave (`before-quit`). `preload.ts` hands `installBridge` three Electron objects. No test can load either; Sonar does not count their coverage. |

### The state machine

`createShell` (`shell.ts`) has six states. **`idle`**: nothing started. **`starting`**: the window shows "Starting AIM…" and the server is coming up. **`running`**: the app's page is loaded. **`stopping`**: the window shows "Stopping AIM…" and the supervisor has not exited. **`failed`**: the failed page is shown (the server may still be ending). **`ended`**: the app was told to quit (a second launch ends here too, without starting anything).

The start, in order: ask for Electron's single-instance lock (refused: this is a second launch, which quits at once; the first instance shows its window, or with `--quit` quits in order); make the window and show the starting page; read the settings; choose the ports and save them if they changed; make the secret and start the server; wait for the web's health route; **the proof**; clear the window's stale state; attach the secret to the window's session and register its rules (`secure`); load `http://127.0.0.1:<webPort>/`. A start that fails shows the failed page with the reason and the log's last lines. If the failure left a server running (a time-out, a proof that failed) the shell asks it to stop in order, because nobody else owns it. A start that fails with no window to show it in (a window that could not be made, or a page that could not be shown) is a message box, and the app quits once no server lives.

A close of the window while there is a tray hides it and AIM goes on (without a tray, or while AIM stops, it is as below); Quit from the tray, a `--quit` launch, a system sign-out or shut-down (Windows' `query-session-end` and `session-end` events) and a stop signal to the process (`SIGINT`, `SIGTERM`, `SIGHUP`) all go through one `requestStop`: the state becomes `stopping`, the window says so, the supervisor is asked **once** to stop, and the app quits **only when the supervisor has exited** (`before-quit` is held back meanwhile). The shell never ends the server any other way: it writes `stop` and waits (since `v1.19.5` with one bound of its own, below). A supervisor that ends while the app is `running` is the failed page "AIM has stopped" with the log.

### The server as a child, and the parent link

`startServer` spawns `<server folder>\node\node.exe <server folder>\start.mjs` with the server folder as its working folder, no console window, standard input a pipe, its standard output a pipe the shell reads for as long as the supervisor lives (the `@aim ` status lines, [Other devices](deploy.md#other-devices); a line that is not exactly that is dropped, one log line for the run) and, on Windows, **detached** (`detached: deps.platform === 'win32'`, `apps/desktop/src/server.ts`; the supervisor still gets no window of its own, and the supervisor gives its own children `windowsHide` as well, `childSpawnOptions` in `scripts/start.mjs`): the supervisor writes its own log (`AIM_LOG_FILE`), so a stop that follows the shell's death is still in the file. `serverEnv` gives it `AIM_DESKTOP=1` ([deploy.md](deploy.md#the-desktop-switches)), `AIM_PARENT_LINK=stdin`, `AIM_DESKTOP_SECRET`, `PORT`, `HOSTNAME=127.0.0.1` and `AIM_WORKER_URL`, always. The folders (`AIM_CONFIG_DIR`, `AIM_IMPORT_ROOT`, `AIM_LOG_FILE`, `AIM_BUNDLED_TOOLS_DIR`, `AIM_HELPER_PATH`) are the shell's defaults and a non-blank value of the same variable in the shell's own environment wins. `AIM_ALLOWED_ROOTS` is not set (unset means any folder in desktop mode). Everything else passes through.

The **parent link** is that pipe. A `stop` line on it, or the pipe closing, makes the supervisor stop AIM in order with the usual 30 seconds for a running import ([operations.md](operations.md#how-a-stop-reaches-the-worker)). A shell that is killed outright closes the pipe, so AIM stops by itself, and in order. Detaching is what makes that true on Windows: Node starts a child that is not detached inside a job object that is closed with its parent, so a killed shell would end the supervisor at once, in the middle of the stop (the app smoke's first real run showed it; a killed app's tree was gone after 1.5 s with no stop in the log, and is gone after 7.6 to 9 s with one now). A supervisor that cannot finish ends itself: under the link it arms a bound of its own when the first stop begins, the kill delay (38 s) plus 5 s, and then logs `start: stop: the supervisor's own bound (43000 ms) ran out ...` and exits 1 with the helper's job still armed (`STOP_BOUND_MARGIN_MS` and `createSupervisor`'s `stopBoundMs` in `scripts/start.mjs`). Until `v1.19.5` the shell waited for the supervisor's exit without a bound of its own and relied on this one. **The two limits of `v1.19.1` to `v1.19.4` are closed in `v1.19.5`** (released 2026-11-25): while a stop runs (an orderly stop was measured at 7.6 to 9 s; at the worst about 45 s, because the supervisor ends itself at 43 seconds and the Windows helper's job ends the worker and the web server about 2 seconds after it (`ShutdownGraceMs` in `tools/win-helper/Program.cs`)) a new start of the app waits for the old run (`previous-run.ts`: it looks at `aim.lock` every 250 ms for at most 60 s, keeps the saved ports, then starts again), and `AIM.exe --quit` answers 0 only when the shell's lock is free, the config folder's lock is free and no program runs from the install's `resources/aim` (`quit-request.ts`, `lock-reader.ts`, `install-programs.ts`); and a stop that reaches the supervisor before the worker has written its token asks again every 200 ms for up to 10 s and then ends the worker by its handle (`scripts/start.mjs`, `stopWindows`). The shell also bounds its own wait: a supervisor that has not exited 50 s after the stop (its 43 s and 7 more) is ended by its handle (`STOP_WAIT_MS` in `server.ts`). `ready` polls `/api/health` every 500 ms (each ask cut at 10 s) for up to 180 s, and races that against the supervisor's exit: exit code 3 is "AIM is already running on this config folder", any other early exit is a failed start with its code, 180 s without an answer is a time-out (the server is then stopped).

### The secret, step by step

1. The shell makes the secret at each start and puts it in the supervisor's environment as `AIM_DESKTOP_SECRET`. The supervisor removes it from every child but the web (`childEnv` in `scripts/start.mjs`), so the worker, and the programs the worker starts, never hold it; the helper, `taskkill` and PowerShell the supervisor starts do not inherit it either.
2. The web (`apps/web/src/server/desktop.ts`) reads it, compares a request's `x-aim-desktop` header with it in constant time, and treats a request that carries it as the signed-in window, with no user ([api.md](api.md#the-desktop-apps-window)).
3. **The proof.** Whatever answers the health route may not be AIM's web: another program can take the port between the shell's free check and the server's start. So the shell sends a nonce to `GET /api/desktop/proof` and requires the HMAC-SHA256 of `aim-desktop-proof-v1:` and the nonce under the secret. A nonce that gets no answer is asked once more with a new one; a wrong answer fails at once ("Another program is answering on AIM's port"). Until the proof is right the secret is attached to nothing and the page is not loaded. The proof is made once, at the start, but the trust it gives is thrown the moment the web ends (`web-trust.ts`): under the parent link a web that ends ends AIM (exit 70, and the first act of the supervisor is the status line `@aim {"type":"web","state":"ended"}`), the shell stops attaching the secret at that line, cancels every request and response of the origin's host in any scheme and loads nothing from it, so a program that takes the port in the gap never receives the header. A start that finds the port taken looks into who holds it (`port-holder.ts`, [deploy.md](deploy.md#when-it-does-not-start)): nothing is ever sent to the holder, and only a leftover AIM of the user's own is ended.
4. **Cleared.** The window keeps its own session (`persist:aim`) between runs, so each start clears what an earlier visitor of the port could have left that runs code before the page does: service workers and cache storage, the HTTP cache and the code caches. Local storage, IndexedDB and cookies (the theme, the upload identity, kept folders) are kept. A failed clearing is a failed start.
5. **The header** is added by a listener on the window's session to every request whose URL's origin is exactly `http://127.0.0.1:<webPort>` (not `localhost`, not another port, not the worker), and taken off every other request, including one the page set itself under that name. A response of the origin that redirects a request outside it is cancelled (except a top-level navigation, which the navigation guard refuses). Electron's type file does not say what several listeners on one session do, so the shell registers exactly one listener for each of `onBeforeRequest`, `onBeforeSendHeaders` and `onHeadersReceived` on the window's session, and a test counts them.
6. The page never sees the secret: it is added in the main process, and no call of the bridge returns it or any environment variable.

### The window's rules

`contextIsolation` and `sandbox` are on, `nodeIntegration` (in the page, in workers and in frames), `webviewTag`, `experimentalFeatures` and insecure content are off, `webSecurity` and `safeDialogs` are on, there is no application menu, and developer tools exist only in an unpackaged run. The window may navigate only inside its own origin: an `http` or `https` link elsewhere that the main frame follows is opened in the system's browser (at most 3 in 60 seconds, made on `will-frame-navigate`, the one event Electron 45 fires for a main-frame navigation the shell prevents; `will-navigate` only prevents), a frame inside the page that goes elsewhere opens nothing, every new window is refused, and a redirect, a frame, `file:`, `javascript:`, a custom scheme or an address with a password opens nothing. Every permission request and device is refused except `clipboard-sanitized-write`. No client certificate is offered to any host. The shell's two own pages (`static/starting.html` and `static/failed.html`, loaded from `file:`) take their words from the address and set them as text, under a content security policy that allows only the hash of their one script; nothing in a log line can become markup.

### The packager's fuses

Electron's fuses are switches inside `AIM.exe` that the packager flips (`FUSES` in `apps/desktop/electron-builder.config.mjs`), so that a packaged AIM cannot be turned into a general-purpose runtime: `runAsNode` off (`ELECTRON_RUN_AS_NODE` is not honoured), `enableNodeOptionsEnvironmentVariable` off (`NODE_OPTIONS` is ignored), `enableNodeCliInspectArguments` off (`--inspect` is ignored), `onlyLoadAppFromAsar` on (the code is `resources/app.asar` and nothing else), `enableEmbeddedAsarIntegrityValidation` on (the archive's header hash is checked when it loads) and, since `1.19.17`, `grantFileProtocolExtraPrivileges` off (below). The server folder is outside the archive and is not covered by it: it is plain files, started by `node.exe` as a child process, never by Electron. The six are read from the built program by the app smoke, which also starts it with `ELECTRON_RUN_AS_NODE=1` and a `NODE_OPTIONS` that names a missing file and sees `--quit` exit 0 at once with no output.

**`GrantFileProtocolExtraPrivileges` is off (`1.19.17`; R1443), and the shell's two pages are unpacked.** Up to `1.19.16` this fuse was left on, Electron's default: the shell's two own pages are `file:` pages, and with the fuse off, with the pages read from inside `app.asar`, the starting page showed no text at all in the real program (measured once: three starts of three empty with it off, none of three with it on, on the same unpacked app). The final review asked for the fuse to be closed before a public release, and the order of attack was to run it off with the two pages unpacked outside the archive. Since `1.19.17` the packager unpacks `static/**` (`asarUnpack`), the shell reads its pages from `resources\app.asar.unpacked\static` when packaged (`staticDir` in `boot.ts`; from the source folder otherwise), and the fuse is off. The pages stay held tight by other means (a content security policy that allows only the hash of their one script, no bridge on them, no navigation out). **The two pages lie outside the archive's integrity check:** they are plain files beside `app.asar`, so a program that can write the install folder can change either of them without the archive's hash failing. That is bounded, by the security review's reading of the code: no bridge call is accepted from a `file:` page (a caller must be a top frame on the web's own origin), with the fuse off a `file:` page cannot read other files or frames, a request it sends to AIM's address gets the secret attached but a change needs the CSRF header, which the page cannot read, and whoever can write that folder (the same account; the install is per user and unsigned) can replace `AIM.exe` itself. **Shown in a packaged app by platform build 43 (2026-12-05, the platform build of `1.19.17`):** its `build:desktop` printed "the layout is right (21 files, ...)", the app's smoke printed "the fuses are as the packager's configuration says" (six fuses, `GrantFileProtocolExtraPrivileges` off), the smoke's first start of the shell's own file passed (it needs the starting page to show "Starting AIM…"), and its impostor step passed (it needs the failed page to show its reason, which the page's own script sets). So both pages showed their text with the fuse off, in the built program (the smoke runs the packager's unpacked app, in a copy). The smoke does not print the pages' addresses; the unpacked path is pinned by `boot.test.ts` and the layout check's two required files. The reversal that R1443 allowed for was not needed. What is still unshown: a start from the installed app (the installer was not run).

### The bridge and its calls

`window.aimDesktop` exists only on the app's own page (an `http:` page: the shell's two `file:` pages get none). It holds `version`, `platform`, `importFolderNote` (the OneDrive sentence, or `null`; these three come to the preload on the command line, not by a call) and, since `1.19.18`, twelve calls: **fifteen members in all** (thirteen before: ten calls and the three values). The calls are the first four below, and since `v1.19.5` `notify`, `setUnread`, `deviceAttached` and `setActivity`, which are fire-and-forget and checked field by field, and `getOtherDevices` and `setOtherDevices`, and since `1.19.18` `onSettingsChanged` and `openLogFolder`. Each is an IPC `invoke` (`onSettingsChanged` is a subscription, below) that the main process answers only for the window's own contents, its top frame, whose address has exactly the app's origin (anything else is refused with `AIM refused this call`, the same words for every cause):

| Call | Does |
| --- | --- |
| `getSettings()` | The shell's settings with their sequence number `revision` (below). Since `1.19.18` it first asks the real start entry (`autostart.check`, which changes nothing), so a switch turned off in Task Manager reads off and the file and the tray follow; a change of the switch that is still pending is never undone by the read. |
| `setSettings(patch)` | Changes `startAtSignIn`, `showWindowAtSignIn`, `openOnCard` or `trayHintShown` (`PAGE_SETTINGS`), each true or false, one change after another. The ports and `otherDevices` are the shell's alone and a patch that names them is refused. A change of `startAtSignIn` answers only after the start entry followed; a refusal of the entry is a `SettingsRefusedError` whose fixed sentence reaches the page ("Windows did not let AIM change its start-up entry, so the switch shows what Windows has. Check Settings, Apps, Startup, and try again."; the real error is in `shell.log`), counted only when the read-back differs from what was asked and the step was not superseded by a later change. |
| `onSettingsChanged(listener)` | Since `1.19.18`. Subscribes to the shell's push of a changed settings document and answers the function that unsubscribes. The listener gets the document only (never Electron's event). The page's bridge drops a push that is not an object or whose `revision` is not a finite number, and a listener that is not a function. |
| `openLogFolder()` | Since `1.19.18`. Opens the log folder in the file manager, as the tray's item does; it takes no argument and no path from the page. A failure answers the fixed sentence "AIM could not open the log folder." |
| `pickFolder({ defaultPath? })` | The system's folder dialog, answering the path the user chose or `null`. |
| `pickFile({ kind, defaultPath? })` | The system's file dialog for a kind from a fixed list (today `lut`: "LUT files", `*.cube`). The page names a kind and never a filter, a title or dialog options. |

`notify({ id, title, body, href })`, `setUnread(count)`, `deviceAttached()` and `setActivity(text)` tell the shell what the page knows (design §6.6); each is checked (an id that is a positive integer, a title and body of bounded length with no control characters, an `href` that is a path of the app and nothing else, a whole count, a text of at most 200 characters) and a call that fails the check is no call, with no log line. `getOtherDevices()` and `setOtherDevices(on)` answer the state of the other-devices switch; the second asks the native question first. At most one dialog is open per window; a starting folder is passed on only when it is a plain local absolute path. A failure of the file system or a dialog is logged in the main process and the page is told a fixed sentence with no path. The bridge's type is written in `bridge.ts` and mirrored in `apps/web/src/lib/desktop.ts`; `web-mirror.test.ts` compiles both and fails when the two are not the same type.

**The settings push and the sequence number (`1.19.18`, D153).** The Settings pane "Desktop app" has to stay in step with the tray both ways, and nothing told the page when the tray changed a setting. The shell now pushes the whole document over one channel, `aim:settings:changed` (`SETTINGS_CHANGED` in `bridge.ts`; it is outside `CHANNELS`, so no handler or page call can use it as a request), on every change of the document, not on the first read and not on an unchanged read, for a change of any key (the ports and `otherDevices` too). `ShellWindow.settingsChanged` sends it with `webContents.send` only when the window was secured for an origin, the web is not distrusted, the window is not destroyed and the main frame's address has exactly the app's origin: the shell's own `file:` pages, a page of another origin and a window that is gone get nothing, and a failing send is logged and never thrown. In the page the preload runs `ipcRenderer.on` only on an `http:` page and gives the listener the payload, never the event. Every answer of `getSettings` and `setSettings` and every push is a `PageSettings`: `DesktopSettings` plus `revision`, a number that grows each time the document changes in the shell's run (the first read counts, an unchanged read does not; it is built in one step by `withRevision`, kept in memory and **never written to `desktop.json`**). The pane adopts a document only when its `revision` is newer than the one it holds, so a read that was out when a push arrived cannot undo it; the held number starts again with each mount of the page. The pane also reads again when the window is focused and when the page becomes visible (the two together read once), because Task Manager's own switch for the start entry changes nothing the shell is told of until the next read. `getSettings` asks the real start entry for that reason. A start at sign-in (`AIM.exe --hidden`) shows the window, with `reveal()` (restore, show, focus: it focuses the window at sign-in), once per run and right after the settings are read, only when `showWindowAtSignIn` AND `startAtSignIn` are both on; the start entry itself is unchanged (`"<AIM.exe>" --hidden`), so an entry written by an earlier version stays current. All of this runs against stand-ins for Electron in `shell-settings-push.test.ts`, `shell-autostart.test.ts`, `window.test.ts`, `bridge.test.ts` and `ipc.test.ts`; the smoke has a probe of the push for a real window (the new line in [testing.md](testing.md#the-apps-smoke-preflightapp)); that probe ran in the built program in platform builds 45 and 47 (`the window heard its settings change (2 pushes, none after the unsubscribe)`).

**The Settings pane "Desktop app" (`1.19.18`, D153).** `apps/web/src/components/settings/DesktopAppSection.tsx` is the first section of the Settings page in the app's window (after the page-wide "part of the stored settings could not be used" warning when that shows) and is absent in a browser. Its words and anchor live in `apps/web/src/lib/desktop-pane.ts` (`DESKTOP_APP_ANCHOR` `desktop-app`; the three switches are the tray's words character for character, and `web-mirror.test.ts` compares them with `apps/desktop/src/texts.ts` because the web cannot import them): **Start when I sign in**, **Show the window at sign-in** (greyed while the first is off, with the hint `Available while "Start when I sign in" is on.`), **Open when a card is plugged in**, then the existing section **Other devices** (moved inside the pane; its heading has no ellipsis, the tray's item `Other devices…` has one; it is an `h3` under the pane's `h2`), then the button **Open the log folder**. Each switch has a status line, always mounted (`role="status"`, `aria-live="polite"`), that says `Working…` while its change is out, and its hint and refusal sentence are tied to it with `aria-describedby`. A refusal of the start entry shows under its switch (`role="alert"`) with the switch as Windows has it; a read that fails says so and a document that arrives takes that sentence away. **Open AIM** and **Quit AIM** are actions of the tray, not settings, and are not in the pane. The mirrored settings are read and written only through the bridge's `getSettings` and `setSettings`; `showWindowAtSignIn` joins `startAtSignIn`, `openOnCard` and `trayHintShown` as keys the page may set.

### Quitting from outside

`AIM.exe --quit` is a launch that starts nothing: it asks for the single-instance lock. If it gets it, no AIM is running; it lets go and exits 0. If it is refused, Electron hands the command line to the running instance, which quits in order as if its window had been closed, and the `--quit` process asks for the lock again every 500 ms for up to 90 seconds, then exits 0 (the lock was free) or 1 (an AIM is still running). It cannot end the other process. The installer uses it ([deploy.md](deploy.md#upgrade)). Since `v1.19.5` it exits 0 only when the lock is free, the config folder's lock is free and no program runs from the install's server folder, and a listing that fails counts as "a program runs" ([deploy.md](deploy.md#the-stops-timing)).

### The installer and its tools page

Up to `1.19.17` the installer was the packager's one-click NSIS installer. Since `1.19.18` (D150 to D152; **made, compiled offline and tested in unit tests; built with the real server folder by platform builds 47 and 49 (261.4 MB) and started once each, with `/allusers /S`, by the install check, which refused it; build 49's drive then had its components page on screen and stopped; never installed or driven past that page by anyone: the platform build of `1.19.20` is the next time the lane drives it**) it is an assisted installer: `oneClick: false`, `perMachine: false`, `allowElevation: false`, `multiLanguageInstaller: false` (English only, so that every page and button has one text for the install check to drive), no folder page, and `runAfterFinish` dropped because the Finish page is ours. It is still for the signed-in user only and asks for no administrator rights: `apps/desktop/build/installer.nsh` defines the packager's hook `customInstallMode` under both spellings the template uses (`customInstallMode` and `customInstallmode`; NSIS compares names without regard to case, so the second is skipped when the first defined it) so the install-mode page is answered "the current user" and never shows; a `/allusers` on the command line is refused by `preInit` with `AIM installs for the signed-in user only. Run the installer without /allusers.` and error level 1, before the packager's `initMultiUser` reads it. The standard components page (the Modern UI's `MUI_PAGE_COMPONENTS`) is used, with **empty sections as the check boxes**; the work is done in `customInstall` after the packager's own section has written the files, and the packager's section is hidden by index (`SectionSetText <index> ""`, guarded by a read that its text is still `install`). The pages: components ("Choose what AIM installs"), progress, Finish ("Run AIM" and "Start when I sign in").

- **The list is generated, not typed.** `scripts/installer-components.mjs` makes the nine lines from the tools manifest (the `win32-x64` tools with `ships !== false`, in the manifest's order), the Electron pin, the manifest's Node entry, the manifest's Visual C++ runtime entry and the `exiftool-vendored.exe` package of the server folder, and renders `apps/desktop/build/installer-components.nsh` (not committed, git-ignored; `corepack pnpm build:desktop` writes it after the server folder exists and before the packager, and a failing step stops the build before the packager). Four lines are required and greyed (labels **AIM**, **Node.js**, **ExifTool**, **Visual C++ Runtime**) and five are optional and ticked (**ffmpeg**, **rclone**, **restic**, **dnglab**, **Hugin**: `OPTIONAL_NAMES`, the words the web's "tick ..." sentences use). Each line has a description holding its version, what AIM uses it for (for an optional tool also what stops without it), its licence and who built it, at most 190 characters (`MAX_DESCRIPTION_CHARS`, derived from the page's description box read from the NSIS user-interface resource: 78 by 84 dialog units, about ten lines of 20 characters, which does not scroll) and a label at most 24 (`MAX_LABEL_CHARS`, the tree's width); the generator throws past either cap, and for a shipped tool it has no words for (`TOOL_WORDS`), so a new tool in the manifest stops the build until its words are written. The measurement of the box was made with GDI on this PC and with the stock font; whether the real page shows every line complete is for the run.
- **The record.** `customInstall` removes the folder of each unticked tool and writes the record `$INSTDIR\resources\aim\tools\win32-x64\left-out-at-install.txt` ([below](#a-tool-left-out-at-install)). The record is opened and written BEFORE any folder is removed; when it cannot be written the installer says so (`MessageBox`, or silently `IDOK` in a silent run), removes nothing and keeps every tool. A folder that survives its `RMDir /r` (a file in use) is said in the install's log and the record stands (the worker never looks in a left-out tool's folder). The program folder's `EstimatedSize` in the uninstall entry is lowered by the tools removed.
- **The choices.** A new install starts with all five ticked. An install over an older one (`$INSTDIR\AIM.exe` exists once the folder is resolved: a double click over an old install has no `--updated`) starts from the record the old install left, ticked except the tools it names; an old install with no record (`1.19.17` or earlier) starts with all ticked. The page is shown on every install, upgrades included (D152). A silent run (`/S`) shows no page: a new install installs everything, an install over keeps the choice, and it changes no start entry.
- **The Finish page** is the Modern UI's with two boxes: **Run AIM** (always ticked) and **Start when I sign in** (the show-readme box with a no-op function: unticked on a new install; on an upgrade ticked when AIM's Run-key value exists and its StartupApproved value is absent or has an even first byte). On Finish, before AIM is started (in the page's leave callback, and again at the top of the run function, which is idempotent), ticked writes `"<install>\AIM.exe" --hidden` under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` and the enabled approval, the twelve bytes `02 00 ... 00`, under `...\Explorer\StartupApproved\Run`; unticked removes both, but only when the entry was on at the start of the install (an entry that the person switched off in Task Manager is left alone). The entry is written before AIM starts because the app reads it once, at its start. The page's close box is greyed (`EnableMenuItem` on `SC_CLOSE`), so Finish is the only way out and the choice is never lost to a close; Cancel is disabled there.
- **The uninstaller** is the assisted one and shows its own pages when run from Windows' Settings; it still removes the start entry only on a real uninstall (`customUnInstall` is unchanged), and the stop of a running AIM (`customCheckAppRunning`) is as before.
- **What compiled and what ran.** The installer and the uninstaller were compiled offline with the real packager and NSIS under `-WX` (warnings are errors) against a stand-in server folder, with no warning; two scratch NSIS probes (not an AIM installer, with a scratch registry key) showed that the registry read of a binary value's first byte works, the record's exact bytes and the greyed close box. The installer has been started once, by build 47's install check with `/allusers /S`, and refused (exit 1, nothing installed); no installer of AIM has been installed or driven through its pages. The tests pin the script's text (`scripts/desktop-config.test.mjs`, `scripts/installer-components.test.mjs`), not its behaviour; the behaviour is for the lane's install check ([testing.md](testing.md#the-windows-app-lane)) and the owner.

### A tool left out at install

The interface between the installer and the worker is one file, **`left-out-at-install.txt`**, in the bundled tools folder (`resources\aim\tools\win32-x64\` in the installed app; the worker gets that folder as `AIM_BUNDLED_TOOLS_DIR` from `apps/desktop/src/server.ts`). **Written by** the installer on every install, silent ones too: ASCII, CRLF, no byte order mark; the first line is `# Written by AIM's installer: the tools left out at install, one per line.`, then one key per left-out tool in the manifest's order (`ffmpeg`, `rclone`, `restic`, `dnglab`, `hugin`); nothing left out is the comment line alone. **Read by** the worker (`LEFT_OUT_FILE`, `parseLeftOut` and `leftOutPrograms` in `apps/worker/src/tools.ts`), by the resolver, with the lookup: CRLF, LF or a lone CR, `#` lines and blank lines ignored, a leading byte order mark dropped, each line trimmed, a key counted once, an unknown word ignored and said once per word per process. **No file means nothing left out** (a checkout, Docker, a native run, the zip, an install of `1.19.17` or earlier). A key stands for its programs: `ffmpeg` is ffmpeg and ffprobe; `hugin` is align_image_stack, enfuse, enblend, pto_gen, cpfind, cpclean, autooptimiser, pano_modify, hugin_executor and `nona`; `rclone`, `restic` and `dnglab` themselves (`scripts/left-out-keys.test.mjs` pins the keys and programs to the manifest, and `LEFT_OUT_ITEMS` to the programs table).

The resolver does not look in the bundled folder for a left-out program, and searches the tools folder and `PATH` as before: **the person's own copy wins**, and the tool then reads as found. `left_out` is set only when the lookup found nothing; a tool that is unavailable on the platform is never also left out (the platform reason is the stronger fact). The record is cached like a lookup answer (30 seconds) and dropped by `forget()`, so a settings reload reads it again; the report (the health check, `POST /settings/tool-warnings`) and every run-time message read the same cached set, so they cannot disagree with the lookup. The report's `ToolView` gets `left_out` and `left_out_item` (the installer's word for it: `LEFT_OUT_ITEMS`), and a `neededBy` entry gets `conditional: true` for a left-out tool's needs that hold for some instances only, so the Add list does not disable the Restic type when only rclone was left out ([api.md](api.md#state)). The words each place uses are in [operations.md](operations.md#the-tools-report). **Four groups of tests tie the two sides and the lane together** (`scripts/installer-agreement.test.mjs`, 15 cases, which reads the real generator output, the real `installer.nsh`, the real `install-check.ahk`, the Jenkinsfile and the worker's `tools.ts`): the installer's `OPTIONAL_NAMES` equal the worker's `LEFT_OUT_ITEMS` and the page's keys equal the worker's keys; the generated record's file name, folder and first line equal what the worker reads, and the keys it writes parse with no unknown word; the install check's expectations (headings, the two Finish boxes, the four required labels, the `/allusers` it passes) equal what the installer says; and the lane's stage minutes, order and bound equal the install check's own table, and the bridge's list in the smoke equals what the web requires of the bridge.

## From a plugged card to a finished job

```mermaid
sequenceDiagram
  participant S as Source (poll)
  participant D as DeviceManager
  participant Q as JobQueue
  participant I as Importer
  participant E as Exporters
  participant N as NotifyQueue
  S->>D: DeviceInfo list, every poll_interval_s
  D->>D: new card? rules, auto-import, camera folders, gate
  D->>Q: enqueue(volume, auto or manual)
  Q->>I: runImport(job)
  I->>E: files, instance by instance
  I->>D: jobFinished (card is "Safe to remove", or error; a drop folder's after-import step runs here)
  I->>N: job.finished or job.problem
```

- A **source** answers `poll()` with the devices it can see and `open()` with a session that lists files and makes each readable on disk (`materialize`). A
  block source mounts the partition read-only; the Windows card reader lists the volumes Windows mounted and reads them in place; a camera downloads into the work folder; a drop folder is read in place.
- The **DeviceManager** gives each card a state (`detected`, `not_camera`, `ignored`, `waiting`, `importing`, `done`, `ejected`, `error`; `ejected` only for a source that can eject, [below](#eject)). It applies the card's own rules
  merged over the settings, holds a new card that is waiting for a decision, and refuses to start a job while the exporters are all disabled. A drop folder
  waits until it has stopped changing for `drop_settle_s` before an automatic job starts.
- The **JobQueue** keeps one job per card at a time, runs up to `max_concurrent_jobs`, and cancels a job when its card is pulled.

## The import pipeline

`runImport` in `apps/worker/src/importer.ts` runs these steps in order, each as a function of the job's state. Most of them set the displayed phase of the job (`JOB_PHASES` in `packages/core/src/events.ts`); the
duplicate check has none. A cancel is checked between steps and between files; a fatal error ends the job `failed`; neither stops the finish phase.

```mermaid
flowchart TD
  mount["mounting<br/>open the card, read the card's rules,<br/>pick the exporter instances"] --> scan
  scan["scanning<br/>list files, classify each:<br/>pending, skipped, ignored, failed;<br/>write the inventory (job_files)"] --> download
  download["receiving / downloading<br/>make each file readable on disk<br/>(PTP and uploads: into the work folder)"] --> dates
  dates["reading_dates<br/>exiftool: capture date, camera, body"] --> dup
  dup["duplicates (no phase of its own)<br/>skip a file whose content equals one already<br/>imported from the same camera body"] --> transform
  transform["transforming<br/>transform instances make derived files;<br/>groups merge (timelapse, HDR, panorama)"] --> export
  export["copying / uploading<br/>each exporter instance in turn,<br/>a result per file"] --> finish
  finish["finishing<br/>settle statuses, update the dedupe index,<br/>checksums, thumbnails,<br/>the job row and the notification"]
```

1. **Mounting.** The job loads the card's row and merges its rules over the settings (`resolveSettings`). It keeps a masked snapshot of the result in the job
   row, so the job page can say which settings it ran with. It picks the enabled exporter instances (or the ones a manual "Import ▾" named, or the ones a Retry
   needs) and opens a session on the source.
2. **Scanning.** The session lists the card. Each file is classified against the extension list and the rules (`file_type`, `hidden`, `sidecar`, `support` and so
   on); files already imported (by the dedupe key `(volume_id, relpath, size, mtime)`) are `skipped` as `already_imported`, unless an exporter instance has no record
   of them, in which case they run for that instance only. Every listed file becomes a `job_files` row. A Retry plans from its original job's rows instead of scanning.
3. **Downloading or receiving.** A directory session reads in place and this phase only shows progress. A camera's files, and an upload's, are brought into
   `<config>/work/<job id>` first; the folder is checked for room, and when the transforms will not fit they are skipped with one warning.
4. **Reading dates.** exiftool (four processes) gives each file its capture date, camera and body serial. A date that is missing or implausible
   falls back to the file's time and is counted as suspicious.
5. **Duplicates** (a step with no phase of its own). A dual-slot camera may write each shot to both cards. A file whose xxh128 equals one already imported from the same body is skipped as
   `duplicate`, before any transform or exporter.
6. **Transforming.** Each enabled transform instance turns a file (or a group of files) into derived files, which carry a `variant` name and ride on the original's row. A
   transform that fails leaves the file to go on as it was.
7. **Exporting.** The exporter instances run one after another in the order of the list. Each gets the files it takes (by media kind) and yields a result per file:
   `done`, `skipped` or `failed`, with a location. Later instances can see the earlier ones' results (the manifest and webhook use this). A folder-like instance is
   shown as `copying`, a network one as `uploading`.
8. **Finishing.** Remaining files are settled as cancelled or failed. A file enters the dedupe index (`imported_files`) once every instance that ran for it returned
   `done` or `skipped` (see invariant 2 for which instances those are); each instance's own record goes to `imported_file_exporters`, which is how an exporter added later still receives earlier files. The
   counters and the job status (`success`, `partial`, `failed`, `cancelled`) are derived from the rows. Thumbnails are made, the card is released, the terminal row is written,
   and `job.finished` or `job.problem` is sent.

### Plugins in the pipeline

Four plugin kinds, all defined in `packages/core/src/plugins.ts`: an `ExporterType`, a `TransformerType`, a `NotifierType` and a `SourceType`. A type has a zod `config` schema
and a `create()`; the Settings form, the save-time validation, the Test button and the masking of secrets are all driven from that schema, so a new type needs no
UI code. The registry holds the built-ins and the drop-ins; a drop-in that fails to load is shown in Settings and sent as a `system.error`, and never stops the worker.
The contract suites `describeExporter` and `describeTransformer` (`apps/worker/test/contract`) hold every type to the same behaviour.

### The after-import step

A **drop folder** can be told to move imported files to a done folder, or to delete them (`after_import`), which is the one case where AIM writes to a source. It runs when a drop
folder's job ends `success` or `partial` (`DropFolders.finish` in `devices-drop.ts`), and it is built so that a file never leaves without a record that its own bytes arrived.

```mermaid
flowchart TD
  end1["job ends success or partial"] --> held{"a settings repair<br/>dropped a destination?"}
  held -- yes --> hold["hold: nothing moved or deleted,<br/>one warn line in the job log"]
  held -- no --> rows["read the job's job_files rows,<br/>plus the sidecars of the clips it may take"]
  rows --> keepers["keepersOf: the card's enabled exporter instances<br/>that keep bytes, per media kind<br/>(Manifest, Webhook, Script never count)"]
  keepers --> proof["Landing: for each file, a done result for its own bytes<br/>at every such instance; an earlier job's proof at a local destination<br/>is checked against the destination again"]
  proof --> group["judge each clip and its sidecars as one group;<br/>a file not proven, or a group with a member that stays, stays"]
  group --> act["source.afterImport: move to the done folder, or delete;<br/>remove the card folder when only the marker is left"]
  act --> log["one line in the job log: handled, kept and why"]
```

The proof lives in `importer/landing.ts` and is read from the database (`export_results`, `sidecar_copies`); the file operations are in `sources/after-import.ts`. It may also copy an owed sidecar beside the clip's copy at a destination that lacks it, and the re-check of an earlier job's proof applies to local destinations (Folder, Media server) only. The default is to
keep: a file with no proof, a group with an unproven sidecar, a file that changed since the job read it, or an error at any step, all leave the file where it is. So does a settings repair that has
dropped a destination (an exporter instance that failed its schema, an `exporters` field that is not a list, an unreadable settings document): the files were proven only against the destinations
that survived, so the step holds (`SettingsStore.droppedDestinations`), the Folder exporter copies instead of linking, and saving Settings lifts it.

Whether a folder can be written to is proven by writing, not by asking the system (D116, `sources/write-test.ts`; before `v1.19.0` two checks asked `fs.access(W_OK)`, which on Windows says yes for every folder). `canWrite(dir)` removes a leftover of an earlier test first (a file whose name is exactly `.aim-write-test-` and 16 lower-case hex digits, a regular file with no bytes, in `dir` itself only), then makes `.aim-write-test-<16 hex digits>` with an exclusive create and removes it, on every platform, and answers `{ ok }` or the system's own words. A removal refused for a moment (EPERM, EBUSY, EACCES: a synced folder, an antivirus) is retried with the waits a rename has, and a folder that lets AIM make the file but not remove it is not given a second one. A folder that does not exist counts as writable (there is nothing in it to take yet). Tests of one folder, by its real path, run one after another in this process, so one test never finds another's file as a leftover. It is asked in four places: the save of a drop folder source whose After import is not `keep` (`validate` in `sources/index.ts`; `keep` is never tested), the save of a card's own move or delete rule (`isWritable` in `sources/drop.ts`, through `commands.ts`), the walker before a scan, only when the source's own setting moves or deletes and a card's scan is due, and at most once per `drop_rescan_s` (300 s by default: the folder is very often a synced one), and the step itself before it takes anything (`afterImport` in `sources/drop.ts`, and `doneFolderProblem` for the done folder's nearest existing ancestor, once per folder per step). A failing scan-time test is one log line (`drop: AIM cannot write to <folder>: <reason>; nothing is moved or deleted there until it can be written to`, again only when the reason changes, and `drop: <folder> can be written to again`) and does not stop the import; a failing step takes nothing and says so in the job log (`After import: AIM cannot write to <folder>: <reason>; N files stay`). The scan and every walk ignore a file of exactly the test file's shape (`isWriteTestFile`).

Moving is proven inside the drop folder after the folder exists (`contained` in `sources/after-import.ts`). A done folder, or one of its subfolders, may be a link (a symbolic link, a Windows junction) that leads anywhere, so the step proves a folder's real path inside the drop folder before it writes in it, keeps that answer only for a folder that exists, and asks again once it has made a missing folder and before the rename; a file is moved only into a folder proven inside the drop folder after it existed. After the rename it looks at where the file landed (`landingOf`, retried for a moment as a rename is): inside, it is moved; outside (the folder was swapped for a link in between) or not there, the file is put back where it was (`putBack`) and the step's error for it says so; a landing folder that cannot be looked at leaves the file counted as moved with a warning line. A file that was moved and could not be put back is named on a line of its own in the job log (`warnings`, the line says where AIM moved it and why it could not be put back) and is counted as staying. Before `v1.19.0` the proof was kept for a folder that did not exist yet and trusted after `mkdir`, so a link below a missing done subfolder let a file be moved out of the drop folder (CHANGELOG, `v1.19.0`, Fixed). A member that stays stops its group (a clip and its sidecars can end up split if an earlier member had already moved). No file is deleted without its bytes landed in either case.

## The web app

| Area | Where | Notes |
| --- | --- | --- |
| Pages | `apps/web/src/app/(app)/` | Dashboard, Jobs, a job, Cards, Notifications, Settings: server components that read SQLite, with client components for the live parts |
| Login and setup | `apps/web/src/app/(auth)/` | `/login` and `/setup` |
| API routes | `apps/web/src/app/api/**/route.ts` | Each route is a `handle(...)` wrapper that checks the session and the CSRF header, parses the body with zod and either reads SQLite or forwards to the worker |
| Server code | `apps/web/src/server/` | `auth.ts` (argon2id passwords, hashed session tokens, CSRF, the login-off Host and Origin guard), `rate-limit.ts`, `queries.ts` (the catalogue), `settings.ts` (masked read, validated save with a revision), `worker-client.ts` (the bearer token and the time-outs), `event-guard.ts` |
| Request gate | `apps/web/src/proxy.ts` | A cookie check that sends a signed-out page request to `/login` (the API answers 401 itself) |
| Components and hooks | `apps/web/src/components/`, `src/hooks/` | UI primitives, the live state (`EventsProvider`, `useEvents`) and the upload client (`src/lib/upload`: hashing in the browser, chunked sends) |

A mutating route needs a valid session, the `X-AIM-CSRF` header and a JSON body; with the login off the request must carry the app's own `Origin`. Secrets
cross the API masked (`••••` and the last four characters), and a masked value sent back keeps the stored one. The browser never sees the worker's address or token.

### Settings

Settings are one JSON document in the `settings` table, validated by the zod schemas in `packages/core/src/settings.ts` (exporter, transform, notifier and source
instances each carry a `type` and a `config` checked against that type's schema). The page loads the document, edits a copy and saves it with the revision it
read; the save is refused when another save got in first. After a write the web app tells the worker to reload, and the worker applies the change to the next job: a
running job keeps the settings it started with.

## Where to start for a change

| You want to... | Start here |
| --- | --- |
| Add a destination | A type in `apps/worker/src/exporters/`, registered in `exporters/index.ts`, with a contract test; [plugins.md](plugins.md) |
| Add a transform, notifier or source | The matching folder under `apps/worker/src/`, the `index.ts` list beside it, a contract or unit test |
| Add or change a setting | The zod schema in `packages/core/src/settings.ts` (or the plugin's `config`); the form renders from the schema: `.meta({ title, description })` gives the label and help text, `widget`, `options` and `secret` choose the control |
| Change the database | `packages/core/src/db/schema.ts`, then generate a migration with drizzle-kit (`packages/core/drizzle.config.ts`) into `packages/core/migrations`; the worker runs it at start |
| Add a page or an API route | `apps/web/src/app/`; read through `server/queries.ts`, write only users, sessions and settings from the web, and ask the worker for the rest |
| Change how a file is placed | The layout engine in `packages/core/src/layout` and the Folder exporter in `apps/worker/src/exporters/folder.ts` |
| Add a worker command | `commands.ts` and a route in `api.ts`, then a forwarding route in the web app |
| Behave differently on Windows (or another system) | Take a `Platform` from `@aim/core/platform` as a parameter and test every value on every machine ("Where the platform matters"); the default folders are in `packages/core/src/platform.ts` and nowhere else |
| Change the desktop app's window, folders or sign-in | `apps/desktop/src` (a module takes Electron's objects as parameters and a test runs it on fakes; only `main.ts` and `preload.ts` load Electron), and the web's side in `apps/web/src/server/desktop.ts`; [The desktop app](#the-desktop-app) |
| Support a new camera or card layout | The scan's folder and sidecar rules in `apps/worker/src/scan.ts` and `scan-pairing.ts`, and a fixture card in `test/fixtures/cards.ts` |
| Read cameras another way (a new transport) | Implement `CameraTransport` (`sources/camera/transport.ts`) and wire it as `PtpIpSource` and `WpdSource` are; every camera rule lives in `sources/camera/core.ts` and is tested there with a fake transport (`core.test.ts`); [the camera core](#the-camera-core-and-its-transports) |

Run the tests that sit beside the code you change, then the whole set in [CONTRIBUTING.md](../CONTRIBUTING.md#before-you-open-a-pull-request).

## Invariants

The following hold everywhere, and the code is arranged around them.

1. **A card is never written to.** Block devices are set read-only (`blockdev --setro`) and mounted `-o ro`, for the allowlisted filesystems only; gphoto2 is never given a
   delete, set-config or capture flag. The one writer of a source is the built-in drop folder's after-import step, and only that: `dropSourceOf` (`sources/after-import.ts`) answers the source only when its settings entry carries `flow: 'drop'` (the worker deletes `flow`, `start` and `stop` from the entry of every type that is not built in, a drop-in's included, so a plugin source with methods of the same names is not asked) and has the two hook methods (R1120). It is decided there, and enforced again at the two places the step acts: `exportSourceOf` in `importer/export.ts` (what exporters are told through `ctx.source`, and so what the step lists) and `DevicesDrop.afterImport`; a stored `move` or `delete` on a card of any other source is ignored, with one warning line per job from `mountPhase`. A Windows card is read in place and never written: the eject opens its volume with write access only to lock it, and no data goes through that handle. Three folders at the top of a volume (`System Volume Information`, `$RECYCLE.BIN`, `RECYCLER`) are hidden for every source on every platform (`isHiddenPath` in `sources/walk.ts`, first path segment only). The promise is tested two ways: `apps/worker/test/read-only.test.ts` runs real jobs (a good one, one whose destination breaks halfway, a cancelled one, an Unmount, a second plug after a clock shift) over the fake source, the Windows card reader (the real lister over a fake helper) and the Linux block source (mount commands stubbed), and compares a snapshot of the card tree before and after (every path's type, size, mode, modified and change time, every file's SHA-256 and every folder's listing; the change time catches a write that restores bytes and mtime), and once more with the tree locked (every file and folder without its write bits; on Windows the files' read-only attribute and, where the temp folder keeps access lists, an inherited deny of write, append, delete-child and delete for the account, which stops a write, a new file or folder, a rename and a delete, while a time change by the owner is stopped on neither system and only the snapshot catches it), on both systems and skipped only as root ([testing.md](testing.md#tests-of-platform-specific-code)); `sources/read-only.guard.test.ts` reads every file under `sources/` but `after-import.ts` and fails on a write-capable call (`writeFile`, `rename`, `rm`, `utimes`, `mkdir`, `copyFile`, `open` with a write flag and the rest) whose arguments name a card's root, mount or folder, directly or through a local variable. The guard cannot see a path that reaches a write through a function parameter or a field of another name, a call through an alias, a template with no variable, or any file outside `sources/` (the importer, the scan, the exporters); the dynamic test is the proof, the guard catches the obvious regression. Neither sees a write to another volume, a read, an access time, or a change to an access list.
2. **A file is recorded as imported only once every exporter instance that ran for it did it or skipped it** (`settleFile` and `runsFor` in `importer/state.ts`). Which instances ran for a
   file is not always every enabled one: an instance whose type does not take the file's kind is left out; a manual "Import ▾" runs only the instances it named; a Retry runs only the
   ones that failed; and a file already imported runs only for the instances with no record of it. Each instance's own record goes to `imported_file_exporters`, so an exporter added later,
   or one an Import ▾ left out, still gets the earlier files: the next job for that card (a card plugged in again, or a manual Import) finds a known file and runs it for the instances
   with no record of it only (`only` in the scan). The dedupe index is written from the run's results and read by the next scan. The after-import step
   asks for more than the index does, and reads per-file records of what landed where; its rule is in [operations.md](operations.md#after-import-move-or-delete).
3. **Commands run through `sys.ts`.** `execFile`, an argument array, a time-out, and no shell. A program is started by a computed absolute path, never a bare name, and never a `.cmd` or `.bat`.
4. **One writer per table.** The worker for the import tables, the web for users, sessions and settings.
5. **Secrets are masked** at every boundary that leaves the worker, and never leave for a host the owner did not name.
6. **Paths are made safe** before they are used: each rendered segment loses separators and control characters, is cut to a bound, and gets a leading `_` when Windows reserves its name (`CON`, `NUL`, `COM1`, …), and the result must stay under the root.
