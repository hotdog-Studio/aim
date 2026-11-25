# Changelog

All notable changes to AIM are in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the version
numbers follow AIM's own scheme, `1.<sprint>.<patch>` ([docs/versioning.md](docs/versioning.md)): the minor number is the sprint, and each
green build of a sprint's branch is a patch release. There is one section per minor version, with its patch releases summarised. The
releases are the git tags `v1.0.0` to `v1.18.6` (`v1.18.6` is the closing docs commit of Sprint 18, which changed only documents) and, on the sprint's branch, `v1.19.0` to `v1.19.4`; `v1.19.5`, below, is not released yet; the tag `v0.1.0` is the first pipeline commit and stays as a record.

## [1.19.x] - in progress

Sprint 19, AIM as a desktop app. **Released on the sprint's branch** (tags; `main` and `:latest` stay at `v1.18.6` until the owner has installed and tested the app, D121): `v1.19.0` (2026-11-19, Jenkins builds 1 and 2), the first wave and the ground under the app: it changes the Docker image and a native run in the ways below (the items with no mark), and nothing in it needs a setting or a migration (build 1 made the linux/amd64 image, build 2 asked for the arm64 image too); `v1.19.1` (2026-11-21, build 3), the second wave, the **Windows desktop app** (the items marked `v1.19.1`); `v1.19.2` (2026-11-21, build 6), three script tests that assumed Git Bash's `PATH` and a test that wrote its index across filesystems, found by the Windows agent's and the Jenkins controller's first runs: no change to the product; `v1.19.3` (2026-11-21, build 8), the Windows lane's own test stage (Vitest without coverage, two workers, under 75 minutes, the lane's total 290). `v1.19.4` (2026-11-21, build 10) is a test fix: the worker's 4 GiB camera-transfer test has a 120 s bound where the two-core Windows agent could not meet 20 s; nothing a user runs changed. **Being built, not released: `v1.19.5`**, wave 3, the app's tray and what hangs on it (the items marked `v1.19.5`). An installer and a zip of the app have been built once, on the development PC, and a script (the gate's app smoke) has started the unpacked app and driven it; **nobody has installed the app or used it by hand**. The Jenkins lane that builds it for a release has run four times (builds 4, 7, 9 and 11) and has not yet reached the app's smoke or the build there: no build has archived an installer. Build 11 (`BUILD_PLATFORMS` on `v1.19.4`, FAILURE after 56 minutes, no version consumed) passed the whole test suite for the first time and failed in `preflight:native` making its long test clip, which the controller reads as the script's 30 s bound ending ffmpeg on the two-core agent. The Linux app follows in a later wave and macOS waits until its owner has a Mac. For an install in the image, on Linux or in a native Windows run, `v1.19.1` changes the small things marked Changed and nothing about the sign-in; `v1.19.5` changes rclone's service (a password, a port that can move) and what the supervisor does under a parent link.

### Added

- **Desktop switches of the server**, for the desktop app (`v1.19.1`) to set; they change nothing while they are unset. `AIM_DESKTOP=1` makes a run behave as a per-user desktop install: the config folder is in the user's own data folder (`%LOCALAPPDATA%\AIM\config`, or `~/.local/share/aim/config` on Linux), the default import folder is `Pictures\AIM` (`~/Pictures/AIM`), and an unset `AIM_ALLOWED_ROOTS` means any folder. `AIM_IMPORT_ROOT` names the default import folder in every mode. `AIM_ALLOWED_ROOTS=*` allows any folder on the computer except AIM's own config folder, which no folder setting and no picker listing ever offers; the picker then starts at `/` or at the drives that answer, and the Windows card list still keeps a destination's drive out. A `*` beside other entries is dropped, so a list is never wider than it is written. The import folder is made at the start when `AIM_ALLOWED_ROOTS` is unset or `*` (on Linux only in desktop mode). `docs/deploy.md`, "The desktop switches".
- **A supervisor that can be owned and logged.** `AIM_PARENT_LINK=stdin` lets a parent program stop AIM by writing the line `stop` to the supervisor's standard input, or by closing it. `AIM_LOG_FILE=<path>` sends the supervisor's lines and the worker's and the web server's output to a file (readable by its owner, rotated at the start when over 5 MiB, three old files kept). An error on the supervisor's own console (a closed pipe) no longer ends it. `AIM_PARENT_WATCH=1` is set by the supervisor, not by you (see Changed).
- **The drop folder is proven writable by writing a file.** A drop folder source set to move or delete after import is tested by making and removing a hidden file `.aim-write-test-<16 hex digits>` in the folder, when the source is saved, at a scan (at most once per rescan interval) and before the step; a refusal reads `AIM cannot write to <folder>: <reason>`, the job log says `After import: AIM cannot write to <folder>: <reason>; N files stay`, and a short refusal by a synced folder or an antivirus is retried. A folder set to keep is never written to. A leftover of a crash is removed by the next test only when it is exactly that name, a regular file and empty. `docs/operations.md`, "After import: move or delete".
- The release build's start check, and the x64 image's smoke check, now make the image's HEIC decoder decode a small picture inside the built image, and fail the build when the decoder's file is missing, exits with an error or writes no JPEG.
- (`v1.19.1`) **The Windows desktop app** (Windows 10 or 11, x64), built, and not yet installed or used by hand. A per-user installer (`AIM-<version>-win-x64-setup.exe`: no administrator rights, one click, `%LOCALAPPDATA%\Programs\AIM`, a Start menu entry) and a zip of the same folder (`AIM-<version>-win-x64.zip`) put AIM, its own Node, ffmpeg, rclone, restic, dnglab and Hugin and a small Electron shell on a PC that has nothing else. The app starts AIM and shows it in a window that is already signed in; closing the window stops AIM in order (a running import gets its half minute; the window says "Stopping AIM…"; `v1.19.5` hides the window to the tray instead); a second launch shows the first window; `AIM.exe --quit` asks a running one to quit. It keeps its data in `%LOCALAPPDATA%\AIM` (the database and settings in `config\`, the log in `logs\aim.log`), imports by default into `Pictures\AIM` (or `C:\Users\<you>\AIM` when Pictures is inside OneDrive, and Settings says why), may use any folder, and uses ports 8000 and 8001 or the next free pair, remembered. A start that fails shows why and the last lines of the log. **Both files are unsigned**: Windows shows its "protected your PC" window (More info, Run anyway), and where Windows 11's Smart App Control is on an unsigned app is blocked with no way through. They are offered nowhere public; a release build that does platform work puts them on its Jenkins build page (below), and none has yet: the lane has not got past its tests. The owner's first build, on the development PC, made both (273,268,603 and 397,692,585 bytes, unsigned) and the installer's script compiled at its first compile. An install over a running AIM asks it to quit and waits, and nothing in the installer ends a process by force; uninstalling leaves the data. `docs/deploy.md`, "The desktop app" (including the manual step that moves a `v1.18` native install's settings into the app, and two Windows accounts at once), `docs/testing.md`, "The desktop app" (what is proved with stand-ins, what the owner's first build and hands must settle).
- (`v1.19.1`) **The window's sign-in, and a browser's.** The app's window is signed in by a secret it makes at each start and sends to its own address only; before it does, the web proves it holds the secret, so a program that took AIM's port gets neither the secret nor the window. A browser still signs in with a password, which is set in the app (Settings, Account, "Browser sign-in"); while the app runs the setup page is closed to browsers (`POST /api/auth/setup` answers 403 to anything but the window, which gets `201` with no cookie), because any program on the PC could otherwise claim it. **For an install that is not the app nothing about the sign-in changes**: every one of these branches needs `AIM_DESKTOP_SECRET`, which only the app sets, and the one thing a browser or a script can see is a new route, `GET /api/desktop/proof`, which answers 404 without it. `docs/api.md`, "The desktop app's window".
- (`v1.19.1`) **Choose… in the app's Settings.** Every folder field has a button that opens Windows' own folder dialog at the field's value, and the LUT field a file dialog for `.cube`; typing still works and cancelling changes nothing. The dialog does not start in a network folder (nor at an address or a relative path). A new field type for plugin authors, `.meta({ widget: 'file', extension: '.cube' })`, and restic's repository is a folder field that also takes an address, which is typed (`docs/plugins.md`). In a browser nothing changes for the LUT field.
- (`v1.19.1`) **AIM's own Node in the build folder.** `corepack pnpm build:app --with-node` adds `node\` (Node 24.22.3, `node.exe` and its licence); `corepack pnpm tools:fetch` fetches it with the other programs and alone with `--only=node`, `--to=<folder>` names the tools folder, and nodejs.org is a fourth host it may download from, for Node only. `corepack pnpm preflight:native` starts AIM with that Node when it is fetched and checks that the supervisor, the worker and the web server run it. The first real build fetched the real Node (24.22.3) and built the app with it; the app's smoke checks that the supervisor, the worker and the web server of the running app run it.
- (`v1.19.1`) **`corepack pnpm build:desktop`** builds the installer and the zip (`--dir` stops at the unpacked app) from a Windows x64 clone, and downloads nothing unless told to with `--fetch`; its first real run (on the development PC, with `--fetch`) ended with the installer and the zip, in about 6 minutes from the packager's start (`docs/deploy.md`, "Building the app from a checkout"; `docs/testing.md`, "What the owner's first build must show"). `THIRD-PARTY-NOTICES.md` has a section for Electron, Node and the shipped programs; the programs' own licence texts are not carried in the app, and nothing is offered publicly before the releases sprint decides on them.
- (`v1.19.1`) **A release build that does platform work also builds the Windows app** and keeps it on its build page: `aim-desktop/AIM-<version>-win-x64-setup.exe`, `aim-desktop/AIM-<version>-win-x64.zip` and `aim-desktop/SHA256SUMS`, with a gate that refuses to tag a release whose app was not delivered and a stage `Release verdict` that says once what a release lacks. The lane has run on the Windows agent four times (Jenkins builds 4, 7, 9 and 11, each with `BUILD_PLATFORMS`): build 4 (`v1.19.1`) stopped at `test:scripts` on three test assumptions of Git Bash's tools (fixed in `v1.19.2`), build 7 (`v1.19.2`) ran out of the 40 minutes its first test stage had, with coverage on one worker, after 332 of about 388 files and none failed (aborted, no version consumed; `v1.19.3` gave the lane a stage of its own, `test:ci:lane`, bound 75 minutes), and build 9 (`v1.19.3`) ran that stage whole in 29 minutes, with 9430 tests passed and one failed, a 4 GiB camera-transfer test that missed its 20 s bound on the two-core agent (120 s since `v1.19.4`). Build 11 (`v1.19.4`) then passed the whole suite (about 30 minutes) and failed in `preflight:native`, which makes a 150-second test clip with ffmpeg, and failed there with the line "Command failed" (the controller's reading: the script's 30 s bound ended ffmpeg on the two-core agent; a timed-out run gives exactly that line) (`v1.19.5` widens it, below). **It has not yet reached `preflight:app` or `build:desktop` on the agent.** `docs/deploy.md`, "The Windows app's lane"; `docs/testing.md`, "The Windows app lane".
- (`v1.19.1`) **`corepack pnpm preflight:app`, the app's smoke**, a new stage of the gate (`preflight` runs it after `preflight:lane:native`, and the Jenkins Windows lane before it builds the installer; on a system but Windows it prints one line and passes). It builds the unpacked app, copies it to a folder with a space and a non-ASCII letter in its name and starts it for real, with a throw-away profile, fake devices and a `PATH` that holds none of the tools: the window loads AIM signed in, the secret is in the supervisor's and the web server's environment and nowhere else, a request without it is refused, the window's header rule holds through a real redirect, a second launch starts nothing, `AIM.exe --quit` stops everything in order, a killed app leaves nothing and its encode is ended in order, a copy of the app that nothing may write to still serves its pages, and an impostor on AIM's port gets no secret and no page. On the development PC it ran green twice in a row (3.0 and 3.1 minutes). It needs a logged-in desktop and the fetched Node and tools, and the variable `AIM_DESKTOP_SMOKE`, which is the gate's and not for a user (if it is left set, the app opens no link in the browser). `docs/testing.md`, "The app's smoke" says what each run reads and what it cannot.
- (`v1.19.1`) **A killed app is stopped in order by its supervisor.** If the app is ended outright (Task Manager, a crash), the supervisor sees its standard input end and stops AIM in order (a running import gets its half minute), as it does for a closed window; the app starts it detached on Windows for that, and a supervisor that cannot finish ends itself 43 seconds after the stop began (38 s of kill delay and 5 s; under `AIM_PARENT_LINK` only). The app's smoke killed the app during an encode: nothing was left after 7.6 to 9 seconds and the job was ended as failed by the stop. **The limit of `v1.19.1` to `v1.19.4`, closed in `v1.19.5` (below):** in those seconds (at the worst about 45: the supervisor ends itself at 43 s and the Windows helper's job ends the worker and the web server about 2 s after it) a new start of the app answered "AIM is already running", and `AIM.exe --quit` answered 0 while the old server still held files of the install folder, so an installer run in that gap could meet open files; and an app closed in the first seconds of its start could take up to 38 seconds to stop and ended its worker by force.
- (`v1.19.1`) **A link to another site opens in the system's browser** from the app's window (a click, a form posted elsewhere, a new window; at most three a minute); a frame inside the page that goes elsewhere opens nothing. The smoke saw each kind ask for exactly one open, with a recorder in place of the browser.

- (`v1.19.5`) **The tray.** Closing the app's window hides it and AIM keeps running; the first time, a notification says "AIM is still running" (from the zip, which has no Start menu entry, the tray icon's balloon). The tray icon's menu has Open AIM, a status line (`Starting…`, `Idle`, `Importing 41 of 120`, `2 imports running`, `Stopping…`), the switches Start when I sign in and Open when a card is plugged in, Other devices…, Open the log folder and Quit AIM; Quit asks first while an import runs ("An import is running", Quit AIM or Cancel). The icon shows AIM's dot picture while a notification is unread. With no tray every close stops AIM as before. Run only with stand-ins for Electron and Windows; the owner's list has each check. `docs/deploy.md`, "The tray, and closing the window".
- (`v1.19.5`) **Start when I sign in.** The tray's switch adds a per-user start entry (no administrator rights) that runs `AIM.exe --hidden`: AIM then starts with no window, in the tray. Windows' own switch (Task Manager, Startup apps) wins; an upgrade keeps the entry and an uninstall removes it. `docs/deploy.md`, "Start when I sign in".
- (`v1.19.5`) **Notifications from the window's page, and "Open when a card is plugged in".** While the window is hidden, minimised or behind, the notices AIM records are shown as Windows notifications (at most five a minute, one per notice; a click brings the window to that notice's page); when AIM takes a card, a camera or a phone as something to import the window comes to the front (on by default, at most once in five seconds). **The limit:** a card that was there when AIM started, or came while the page's event stream was down (a sleep, a worker restart), opens nothing. The window's page keeps its event stream alive while hidden. `docs/deploy.md`, "Notifications, and Open when a card is plugged in".
- (`v1.19.5`) **Other devices.** Settings, Other devices has a switch, off by default and asked in a native question, that lets a phone or another PC on a private network open AIM in a browser, signing in with the browser sign-in; a small forwarder, started by the supervisor, listens on the PC's private addresses (`10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `fd00::/8`) while the web stays on `127.0.0.1`. The connection is plain http; Windows may ask to allow AIM's own `node.exe` through its firewall (not yet seen by anyone). The setup page stays closed to browsers. `docs/deploy.md`, "Other devices"; `docs/api.md`, "The desktop app's window".
- (`v1.19.5`) **Another program on AIM's port.** At every start the app looks at who holds the saved web port: a leftover AIM of the user's own (this install's `node.exe`, the user's, with no live AIM holding the lock) is ended and the port kept; any other holder is never ended and never sent anything (AIM steps around it, or, when it takes the port later, the failed page says "Another program is using port N, which AIM needs (the program \"name.exe\", process P). ..."). `docs/deploy.md`, "When it does not start".
- (`v1.19.5`) **The stop's timing.** An early close no longer waits out the 38 s kill delay (the supervisor asks the worker again for up to 10 s, then ends it: 0.6 to 1.8 s instead of 35 to 37 s in the smoke); a start right after a killed or crashed AIM waits up to a minute for the old run, with a sentence on the starting page, and loads by itself; `AIM.exe --quit` and the installer wait until the server has let go of the config folder and no program runs from the install folder (the installer's "AIM cannot be closed" also when PowerShell or WMI cannot list processes, or `aim.lock` is damaged); the app ends a supervisor that has not exited 50 s after a stop; after the web is healthy the start waits until its own worker holds the settings folder (up to 60 s) before it loads the page, so a start right after a kill cannot end on "AIM stopped unexpectedly (exit code 3)" (it did in one of three smoke runs); and every lock the app reads is the config folder the worker really uses (`AIM_CONFIG_DIR` when it is set). `docs/deploy.md`, "The stop's timing".
- (`v1.19.5`) **The app's smoke grew** to seven steps: the restart right after the kill (it must wait and load signed in), the `--quit` after a second kill with an encode (it answers 0 only after the old tree is gone, and a listing taken while it runs must find part of that tree alive), the impostor that answers the health route (it gets no secret and no page, is not ended, and the window names the port and the program), and two leftover AIMs of its own that the app must end; Chromium's own log lines in a launch's output are kept apart from the app's. `docs/testing.md`, "The app's smoke".
- (`v1.19.5`) **The smokes have room for a slow machine, and say when a bound ended something.** Testers' infrastructure; nothing a user runs. The long test clip has a bound of its own (600 s), the native smoke's first start waits 300 s and its encode wait 180 s, `scripts/smoke.mjs` waits 180 s for health, 120 s for the worker and 300 s for an import, and a bound that ends a tool or a wait names it ("... did not finish within N s (the machine may be slow)"); the app smoke waits up to 60 s for a worker that answers later than the web before it judges the page, which recovers by itself. `docs/testing.md`, "The smokes' bounds on a slow machine".
- (`v1.19.5`) **No test or script listens beyond loopback by default, and the lane fails on a system dialog.** Testers' infrastructure; nothing a user runs. `scripts/listen-guard.test.mjs` refuses any `.listen(` without a written loopback host; the two cases that need a real wildcard holder run only with `AIM_TEST_WILDCARD_LISTEN=1`; the Windows lane's `ci-desktop.mjs baseline` records the system dialogs open when it begins and `clean` fails when a new one is there (it never clicks it). It follows a "Windows Security" dialog reported on the Jenkins agent on 2026-11-25 (a reading, not a proven cause: the firewall question of a test that listened on `0.0.0.0`). `docs/testing.md`, "Tests that skip on some machines" and "The Windows app lane".
- (`v1.19.3`) **The Windows lane's test stage.** `corepack pnpm test:ci:lane` is `vitest run --maxWorkers=2` (no coverage); the lane runs it in place of the controller's `test:ci`, which keeps the coverage that feeds SonarQube. `docs/testing.md`, "The Windows app lane".

### Changed

- (`v1.19.5`) **rclone's service has a password of its own and a port that can move.** The worker starts `rclone rcd` with a user name and password made anew for each start (in the child's environment, never its command line, in memory only) and no longer with `--rc-no-auth`, and when `127.0.0.1:5572` is held by another program (a second Windows account's AIM) it retries once on a free loopback port. Before, any program that could reach 5572 could read and write every remote of `rclone.conf`, and a second account's rclone destinations failed. Nothing to set. `docs/operations.md`, "One rcd for every instance"; `docs/deploy.md`, "To 1.19.5".
- (`v1.19.5`) **A supervisor under a parent link ends AIM when its web ends**, and says so on its standard output (`@aim ` status lines; `lan on` and `lan off` start and end the door for other devices); a Windows stop asks a worker that is not up yet again for up to 10 s instead of waiting out the kill delay. In the image and a native run nothing changes. `docs/operations.md`, "How a stop reaches the worker".
- **The Windows container image is gone.** `v1.18.2` to `v1.18.6` built a Windows image (`:<version>-win`); there are two images now, Linux x64 and Linux arm64 (`docs/deploy.md`, "The two images"). On Windows AIM runs natively, and the Docker image, on Docker Desktop, is the Linux one. No `-win` tag is pushed, `Dockerfile.windows`, its base check, its stage and the helper's `entry` mode (`aim-helper.exe entry`) are removed, and so is the variable `AIM_IN_CONTAINER`. The build parameter that asks a branch build for the arm64 image is `BUILD_PLATFORMS` (it was `BUILD_PLATFORM_IMAGES`); a branch learns the new name from its first build.
- **One HEIC decoder, everywhere (D114).** HEIC and HEIF pictures are decoded by the decoder built into AIM (libheif as WebAssembly) on Linux and in the image too; the image no longer installs `libheif-examples`, so it has no `heif-convert`. No program is needed for the transform, Settings, Tools no longer lists libheif's programs and no longer has a "Built in on this system" row, and the API's `health.tools[].builtIn` is gone. Measured once, on the Linux lane image of a development PC's Docker: on a photo-sized picture the whole transform takes 2.0 to 2.8 times as long as `heif-convert` did (a 4032 x 3024 picture 1.8 s instead of 0.9 s), and on a tiny one about 3 to 3.6 times (about 0.15 s more: the start of the decoder's process); the box AIM runs on was not measured. A picture of tiles with its colour description on the grid item, which `heif-convert` 1.15 turned out with wrong colours, now converts right on Linux (`docs/operations.md`, "HEIC and HEIF to JPEG").
- **The same tool arguments on every system (D115, D125).** ffmpeg's timelapse always gets `scale=out_range=tv` and `-frames:v <pictures>`, which were Windows-only. Every `align_image_stack` run (the focus stack's and the HDR merge's) is run once as before and, when it fails, runs out of its 20 minutes or exits 0 with a different number of pictures than shots, once more with `-t 5`; a cancel is never retried. The job log says `<first outcome>; running the alignment once more with -t 5` and then that it worked or `the retry with -t 5 failed too (...)`. A stack that times out twice takes up to 40 minutes before it is reported.
- **A killed supervisor leaves nothing on Linux.** In the image and in a native Linux run the supervisor gives the worker and the web server a pipe as their standard input (`AIM_PARENT_WATCH=1`), and they end when it ends, however it ended: the worker stops as it does for SIGTERM and the web server exits (it is started through the new `web-entry.mjs`, beside `start.mjs` in the image and the build folder). Before, a killed supervisor left the worker, which kept the lock ("AIM is already running"), and the web server, which kept port 8000. A killed worker can still leave an ffmpeg it started and rclone's service.
- **A process is a pid and a start time.** On Linux the end of a cancelled or timed-out tool signals a process of its tree at the SIGKILL when the pid still has the start time recorded before the first signal, whoever its parent is now. A grandchild adopted by a per-user service manager (`systemd --user`) is therefore ended too, which `v1.18.4` gave up; the old rule (the pid must still be under the parent it had, or under pid 1) holds only where there is no `/proc` (macOS, not tried on a Mac).
- Development and test packages (D117): `pnpm audit` reported 31 advisories (2 critical, 8 high) in the packages that build and test AIM, and reports none now. The test runner and its coverage tool are vitest 4.1.12 (were 3.2.7: the only patched line), `@sonar/scan` is 5.1 (it carried `node-forge`), and three version overrides keep patched `esbuild` (in the bundler and in the migration generator's old loader) and `minimatch` (in the lint tools) in place. Coverage is still measured over every source file of the three source trees, loaded by a test or not, and the 80 % rule on the web's server code is unchanged: `vitest.config.ts` names the three trees (D127) because vitest 4 has no all-files default, and the lines SonarQube counts moved by under a point for vitest 4's way of counting (`docs/testing.md`, "Coverage"). Nothing a user runs, and nothing shipped in the image or the build folder, changed.
- (`v1.19.1`) **`build:app` copes with a second version of a package that only pnpm's hoisting folder leads to.** The web's output can hold two versions of one package when one of them is pnpm's fallback for packages that require what they do not declare; the flat `node_modules` keeps the version the output depends on and says in one line which it left out. Two versions that packages of the output depend on still fail the build. The image does not use this script.
- (`v1.19.1`) **The folder list no longer answers a typed address with an error.** Browse on a folder field whose value is an address (`s3:bucket`, `rest:https://host/`) in a browser opens the allowed folders and leaves the typed value alone; it answered with an error about the path. restic's repository, which takes such an address, is now a folder field and shows Browse in a browser too; its value is saved as typed and judged as before.
- (`v1.19.1`) **The web server writes nothing into its own folder while it runs.** Next kept a page cache in `.next/server/route-cache` there; it is kept in memory now, in the image and in a native run as well (the first request of the 404 page after a start is rendered again).
- (`v1.19.1`) **`AIM_PLATFORM_IMAGES=off`** now takes the Windows app away with the arm64 image from a build that does platform work, and the Jenkins job keeps the artifacts of its five newest builds (every build record is kept; a build that archived the app is marked to be kept), which also limits the older archived reports of its other builds.

### Fixed

- (`v1.19.5`) **The app no longer asks Windows' firewall question at its first start.** `v1.19.1` to `v1.19.4` checked that AIM's ports were free by listening on `127.0.0.1` and on every address, and the first listen on every address by a program with no firewall rule made Windows show its "Windows Security Alert" naming AIM at the first start, with Other devices off (measured with a program that had no firewall rule). Since `v1.19.5` the check listens on `127.0.0.1` only, closes, and connects to `127.0.0.1:<port>` (sending nothing): refused means free, anything else means taken; a program on the wildcard address is still seen, and one that listens only on IPv6 or `[::1]` reads free. The firewall question belongs to turning Other devices on, which is the one thing that listens on the PC's private addresses (it names AIM's own `node.exe`; "may ask", not yet seen). A Windows Security Alert naming AIM at the first start is a result for the owner to report ([testing.md](docs/testing.md#checks-only-the-owner-can-make), sitting 1).
- **A file could be moved out of a drop folder through a link.** In every released version since the After import step began to move files (Sprint 16, `v1.16`), a link (a symbolic link on Linux, a junction on Windows) standing where a subfolder of the done folder had not been made yet let the step move a file out of the drop folder, to where the link pointed: the check that the folder was inside the drop folder was made before the folder existed and trusted after it was made. No file was lost, and the step moved only files it had proven copied everywhere. It now proves a folder inside the drop folder after it exists and before a file is moved into it, looks at where the file landed, puts it back when the folder was swapped for a link meanwhile, and says so in the job log (a file it could not put back is named on a line of its own). `docs/operations.md`, "After import: move or delete".
- On Windows a drop folder AIM could not write to (an access list that denies writing) was never refused at save, because the check could not tell; the move then failed when it ran. It is refused at save now (see Added).

## [1.18.x] - 2026-11-13

Sprint 18, AIM runs natively on Windows. The first wave is `v1.18.0`: AIM starts, imports and stops on Windows 10 and 11 (x64) with Node 24. The second wave is `v1.18.1`: card readers (below). The third wave, `v1.18.2`, is the real tools: one command that fetches them on Windows, the Immich CLI and a HEIC decoder inside AIM, and the real-tool tests run on a Windows machine (items marked `v1.18.2`); they ran on one development PC, against one build of each program, and nothing of a packaged build or a fresh machine has been tried. The fourth wave, `v1.18.3`, is cameras: a USB camera or phone on Windows, and a network camera on any system (items marked `v1.18.3`); **both are built and tested only against stand-ins, and no real camera, phone or network camera has been tried**. There is still no Windows service or installer, no macOS or Windows on Arm, and video transforms encode in software on Windows. The fifth wave, `v1.18.4`, is the final wave after the whole-branch review: fixes and checks, no new feature (items marked `v1.18.4`), released by Jenkins build 11 (commit `ad0582a`, 84.9 minutes, tag `v1.18.4`, pushed as `:1.18.4`, `:1.18.4-arm64` and `:1.18.4-win`): the first run of the final wave's `Jenkinsfile` changes, with no refusal of `System.currentTimeMillis()` by the script sandbox, `Platform agents ready` run on both agents (the registry answered HTTP 200), the arm64 image healthy after 4 s (15 programs, 4 modules, 0 problems; the worker's 129 package versions all in the lockfile) and the Windows image after 67 s (13 programs, 4 modules, 0 problems, the sign-in worked); the Windows agent `the-windows-agent` was reported offline and back five times during the image's `COPY` step and the build went on; each figure is one measurement on one agent. Build 11 also found that `docker stop -t 60` ended the Windows container hard (exit 3221225786, 0xC000013A, and no `start: stopped, exit 0`), where the arm64 container exited 0 (the Linux supervisor never prints that line: a clean stop); the sixth wave, `v1.18.5`, fixes that and makes the build faster (items marked `v1.18.5`), and it is released: Jenkins build 12 (commit `bef5a70`, 27.1 minutes, a plain branch build, so the Linux x64 image only: tag `v1.18.5`, pushed as `:bef5a706` and `:1.18.5`) and build 13 (the same commit, asked for the platform images with `BUILD_PLATFORM_IMAGES`, 43.0 minutes, a rebuild of the release, which pushed `:1.18.5-arm64` and `:1.18.5-win`) were the first runs of the new pipeline and of the stop. Build 13 showed the Windows container stopping cleanly (below, in the first `v1.18.5` item); each figure is one measurement on one agent. From `v1.18.2` the release pipeline also makes a Linux arm64 image and a Windows container image (below; from `v1.18.5` only on `main` or on request); Jenkins build 8 built all three images of one commit, started each once and pushed them with the tag `v1.18.2`, which is the first run in which all three were built, start-checked and pushed, and build 10 did it a second time for `v1.18.3` (commit `5a47f43`, 70.2 minutes; the Windows base was already on the agent): each run was one run on one agent each, and the Windows image's health took 50 s in build 8 and 84 s in build 10, so the figures are measurements, not promises; no run of a pushed image beyond its start check is recorded.

### Added

- A native Windows run: `node start.mjs` in a build folder starts the worker and the web server directly on Node, and the web server listens on `127.0.0.1` unless `HOSTNAME` says
  otherwise (the image keeps `0.0.0.0`). The drop folder and browser uploads import, the rclone remote source starts and reports whether rclone is installed, and a Folder destination takes a root on a drive letter or a network share. The code paths for those are built, and tested on Windows with stand-ins; the real programs were run on Windows in a later wave (wave 3, one development PC), and **a real network share has not been tried by any test, gate or Jenkins run**: a root typed as `\\nas\share\photos` is handled by the path rules and tested as a string, and the owner's check for it is in `docs/testing.md`. `docs/deploy.md` has a Windows section (the folders and their privacy, the tools folder, start, stop, the firewall command for reaching AIM from other computers,
  and Task Scheduler at logon with the 72-hour limit and the battery conditions off), and the README a Windows quick start. Card readers came with `v1.18.1` and cameras with `v1.18.3`.
- Default folders per system, from one place: `%ProgramData%\AIM` and `%SystemDrive%\AIM\import` on Windows (the picker offers only that root until `AIM_ALLOWED_ROOTS` is set,
  separated by `;` there), `/config` and `/import` on Linux, and none on macOS, where AIM refuses to start until both variables are set. A new Folder or Manifest destination starts with the
  platform's import root.
- On Windows AIM makes a config folder it creates private (only your account, SYSTEM and Administrators, through `icacls`), refuses to start with the default folder when that is refused,
  and at every start reads the access list back and raises one alert if another account can read the folder.
- Drive-letter (`D:\Photos`, `D:/Photos`) and UNC (`\\nas\share\photos`) roots in the layout preview and everywhere a root is used. Roots compare without regard to case on Windows, with `/` read as `\`, so
  `d:/Photos/` and `D:\Photos` are one root (the picker, the Manifest and Restic root checks, destination claims, the start-up `.part` sweep, the low-disk alert). `require_mountpoint` means a drive other than the
  system drive or a UNC share on Windows, and the start-up sweep and the strip's `mounted` ask the drive to answer within 5 seconds.
- One tools folder (`AIM_TOOLS_DIR`, default `<config folder>/tools`) is looked in before `PATH` for every outside program, with each folder inside it and its `bin`. A `.cmd` or `.bat` shim is reported and
  never run; the Immich CLI that npm installs on Windows is started through its JavaScript entry with AIM's own Node.
- A tools report: Settings has a Tools section (each program found, not installed, a `.cmd` shim, or "Not available on Windows" for the Linux card and camera programs), the Dashboard's strip shows
  "N tools missing" while a feature that is switched on needs one, each source, transform and exporter says "Needs <tool>, which is not installed", and saving Settings with such an instance enabled
  answers with a warning. `GET /state` carries `health.tools`, `PUT /api/settings` can carry `warnings`, and `GET /fs/dirs` carries `platform`.
- A build folder: `corepack pnpm build:app` writes `dist/aim/` (the worker, the web app, `start.mjs`, the helper and a `VERSION` file; copies only, checked against the lockfile),
  and `corepack pnpm preflight:native` builds it, starts it, runs the smoke test against it, stops it and ends it outright to check nothing stays running. A native run gives the web
  server `127.0.0.1` and port `8000` when `HOSTNAME` and `PORT` are unset. On Linux outside the image a killed supervisor left the worker and the web server running (a known
  limit; `v1.19.0` ends them with the supervisor).
- A Windows helper, `aim-helper.exe` (built from `tools/win-helper` with the C# compiler that ships with Windows by `scripts/build-win-helper.mjs`), puts the supervisor and the worker in a job that ends everything AIM
  started when AIM is killed or crashes (a helper that dies ends AIM as a whole; nothing restarts it, and the next start recovers). `AIM_HELPER_PATH` names it.
- A stop on Windows: Ctrl+C or Ctrl+Break in the console, or `node start.mjs stop` from another one (it prints "AIM stopped", or "AIM is not running" or "AIM did not stop within 45 s" and exits 1), gives a running import
  its 30 seconds. Closing the console window, Task Manager and a PC shutdown are hard ends that the next start recovers from.
- On Windows a Script exporter's file must be `.mjs`, `.cjs`, `.js` or `.exe`; any other file is refused when Settings are saved.
- (`v1.18.1`) A card reader on Windows. A new source, **Card reader** (`volumes`), lists the volumes Windows has mounted that are removable drives or sit on a USB, SD or MMC bus, and reads a card in
  place; it is what a new Windows install has, and Linux keeps `block` and `ptp`. It never offers the system drive, a network, RAM or optical drive, an empty reader slot, or a disk that holds AIM's config
  folder, an allowed root, the drop folder, or a destination's or source's folder. A card has the same id as on Linux (`XXXX-XXXX` for FAT and exFAT, 16 digits for NTFS), so its history is shared with a Linux AIM.
  It asks Windows about a drive only when the drive's serial changes, through a second copy of `aim-helper.exe` that holds no job and is started again, at most once a minute, if it dies (a card already identified stays
  listed while the helper is down). The real eject has not been tried on a card yet; it is the owner's check.
- (`v1.18.1`) Unmount ejects the volume on Windows: it closes AIM's reading and asks Windows to lock, dismount and eject that one volume (never the reader behind it). The card then reads "Ejected — safe to
  remove" and stays until it is put back or 24 hours have passed; if another program has a file open on it, or Windows or the helper refuses or does not answer, the row says why and the card is not marked
  safe. While an eject runs, a second Unmount, an Import or a Retry answers 409 "Unmount in progress". "Unmount when done" is off on a new Windows install, so a finished card reads "Imported" until you
  press Unmount; an install that exists keeps its value. A 1.18.0 Windows install stored the Linux `block` and `ptp` sources, which no longer exist there: remove them and add a Card reader. That install also keeps "Unmount when done" on, so it ejects finished cards by itself once a Card reader is added; turn it off in Settings to press Unmount yourself.
- (`v1.18.1`) The aim-helper has two commands, `volume.info` and `volume.eject`, and `AIM_HELPER_TRACE=1` makes it write every volume it opens and every control code it sends to standard error.
- (`v1.18.2`) `corepack pnpm tools:fetch` on Windows fetches ffmpeg 9.0.2, rclone 1.75.2, restic 0.19.1, dnglab 0.8.0, Hugin 2025.0.1 and, for the tests, ASC MHL 1.2 into `vendor\tools` of the clone: pinned in `scripts/tools-manifest.json`, the five programs downloaded over https from GitHub and
  SourceForge only (ASC MHL's wheels come from PyPI, hash-pinned), checked against a SHA-256 before anything is unpacked, unpacked only to the paths the manifest names, never overwriting a folder it did not make, with no change to `PATH` or the registry made by the command itself, and it never requests administrator rights (Hugin's installer unpacked without them on the development PC) (`--only`, `--skip`, `--dry-run`, `--from=<folder>` and `--python`). Hugin has only an installer,
  so the command hands its hash-checked MSI to Windows' own installer in its copy-the-files mode, says first what that runs and that an installer's own steps run with your rights, and records when it did not unpack (Hugin's transforms then read "Not available on Windows"); ASC MHL goes into a private Python environment from hash-pinned wheels.
  `docs/deploy.md`, "Tools on Windows", has the table of what is downloaded (size, builder, licence; ffmpeg is a third-party GPL build), what the command does and does not do, where each program ends up and how to remove it all. AIM looks in its tools folder, then at what ships with AIM, then on `PATH`; `corepack pnpm build:app`
  copies the fetched programs into the build folder (`tools\win32-x64`; a big file is a hard link) and fails when the worker holds no Immich CLI, and `AIM_BUNDLED_TOOLS_DIR` names another folder of such programs. Settings, Tools shows them as "Included with AIM", and a missing one says to run the command.
- (`v1.18.2`) `corepack pnpm preflight:lane:native`, in `preflight` on Windows and a one-line no-op elsewhere: it asks each of the 17 programs of the real-tool lane that Windows uses (19 on Linux) for its version the way AIM finds it (the worker's resolver, a
  30 second bound each), stops with one message naming every program that is missing or wrong and the command that fetches them, and only then runs the 20 real-tool suites and checks their skips; the only skips it allows are
  the lane's own (cases that need the owner's camera files) and `WINDOWS_ALLOWED_SKIPS` (what cannot exist on Windows, each with its reason: one ASC MHL case, one restic case and the HEIC cases that need libheif's programs). `node scripts\assert-lane-tools.mjs --host` is the program check alone.
  On the development PC it ended green: 876 cases ran and 41 were skipped on purpose, all on those lists. The suites started programs by a bare name or a fixed Linux path in places; they now find every program the way AIM does.
- (`v1.18.2`) The platform-only test skips are counted and pinned: `scripts/platform-skips.json` lists each one with its group and reason, a test in `test:scripts` fails on a skip that is not listed, and `docs/testing.md` holds the counts. There
  are Windows twins for what can be proved there (the token's privacy, listing, linking and walking a folder under a real access-list deny, shell hooks as `.mjs`, the e2e camera task scripts as Node), and the "AIM never writes to a card"
  test's locked half now runs on Windows.
- (`v1.18.2`) The Immich CLI (`@immich/cli` 3.3.5, AGPL-3.0) ships inside AIM as an exact-version dependency of the worker, in the image and in a build folder, and the Immich (CLI) exporter starts it with AIM's own Node: nothing to install on Windows, and a copy in the tools folder still overrides it.
  The `Dockerfile`'s `ARG IMMICH_CLI_VERSION`, the worker's `package.json` and the lockfile name one release, and a test fails when they differ.
- (`v1.18.2`) HEIC and HEIF pictures convert on Windows and macOS with a decoder built into AIM (macOS runs the same code and has not been tried on a Mac): libheif 1.23.5 as WebAssembly (`libheif-js`, LGPL-3.0, accepted by the maintainer), in a Node process per file, to a JPEG with the metadata and orientation of the Linux transform. Pictures to 64 MP, files to 256 MiB and 180 s a file;
  a file that is cut short is refused (libheif's default would write a picture with a green-filled part) and the original is imported. It is tested on small pictures made with the Windows HEIF encoder, judged against the known source picture; a real phone's file on Windows and a real 10-bit file have not been tried. Linux keeps `heif-convert`:
  a measurement found that Debian's `heif-convert` 1.15.1 mis-reads the colours of a tiled picture whose colour description is on the grid item (saturated colours 20 to 30 of 255 off); whether Linux takes the built-in decoder too is undecided (`docs/operations.md`, "HEIC and HEIF to JPEG").
- (`v1.18.2`) The job page has a **Hide skipped** box, on by default and remembered by the browser: it leaves skipped files out of the thumbnails, the Files list and the Files tree (a folder of only skipped files is left out; a mixed one reads `5 of 12, 7 skipped hidden`), says how many are hidden, keeps asking for further pages by itself
  until a page's worth of files shows, shows skipped files while Skipped is selected in Files, and never hides a file you open. It changes the view only. The strip's items and the files tree's folders gain `skipped`; the server filters nothing.
- (`v1.18.2`) What the real programs showed on Windows: restic reports each file as a snapshot path (`/C/Users/...`) and every restic job failed until AIM mapped it back; the timelapse needs `scale=out_range=tv` and one frame per picture with ffmpeg 9 and the focus stack `-t 5` with Hugin 2025, both on Windows only (the Linux arguments are unchanged);
  an rclone remote's `D:\Photos\Trip` is named for `Trip` as a card; the hardware-encoding warning on Windows no longer tells the reader to map `/dev/dri` into a container, and the setting's text begins "Linux only".
- (`v1.18.2`) The native smoke test needs ffmpeg, ffprobe and rclone and never skips: it encodes a real clip with the video transform, writes it with the rclone exporter, and ends AIM outright with an encode running. On Windows nothing may be left within 10 seconds. On native Linux and macOS (macOS runs the same code and has not been tried on a Mac)
  a worker or supervisor that is ended outright can leave a running ffmpeg and the rclone service (port 5572), a known limit that is documented (Docker is not affected); the smoke reports it and does not fail. A normal stop (`node start.mjs stop`) leaves nothing on both systems, and that is what the smoke checks, with an encode running.
- (`v1.18.2`) For people who run the gates on Linux: `scripts/ascmhl-requirements.txt` gains a `colorama` line with its hashes, marked for Windows only, so a Linux install of it is the same set as before; the file is part of the lane
  image's tag, so the cached image is rebuilt once. The e2e stack's camera tasks run as `node -e` scripts inside the container instead of `sh`.

- (`v1.18.2`) Every release is written to build and publish three images of the same commit: Linux x64 (`:<version>`, `:<sha8>` and on `main` `:latest`, exactly as before), Linux arm64 (`:<version>-arm64`, on `main` also `:latest-arm64`) and Windows x64 (`:<version>-win`, on `main` also `:latest-win`), with no `:<sha8>` tag for the last two and no single multi-platform tag. The arm64 image is built on a Raspberry Pi agent and the Windows image, a Windows container (on a Microsoft base image the build chooses, below) that runs AIM's native Windows start, on a Windows agent. Each is started once before the release's git tag, and the start check, which is not a test lane, shows that the container answers `/api/health` with the build's version and that the programs the image ships start inside it; a platform that fails it stops the release before any version number is used. The Jenkins global `AIM_PLATFORM_IMAGES` set to `off` makes a release linux/amd64 only, said loudly. A Windows container is given none of the host's drives or USB devices by default, so the Windows image is expected to see no card reader or camera (build 8's container logged a time-out for every drive letter and showed no card; nothing was plugged in to see): it is for the drop folder, browser uploads, transforms and exporters. **The release that carries them, `v1.18.2` (Jenkins build 8, commit `a29ae2e`, 187.9 minutes), is the first in which all three images were built, start-checked and pushed (`:1.18.2`, `:1.18.2-arm64`, `:1.18.2-win`); each figure here is one measurement on one agent. Jenkins build 10 (`v1.18.3`, commit `5a47f43`, 70.2 minutes, `:1.18.3`, `:1.18.3-arm64`, `:1.18.3-win`) built, start-checked and pushed all three a second time, with the base already on the agent: arm64 health after 4 s (15 programs, 0 problems), Windows on `windows/server:ltsc2025` health after 84 s (13 programs, 0 problems, the sign-in worked, notifications empty), so the Windows start took 50 s once and 84 s once. Build 9 (`045425f`) had failed at the Sonar stage before the tag (the analyzer ran out of its 2240 MB heap; `sonar.javascript.node.maxspace=4096` fixed it, and build 10's analysis reported 4288 MB of Node.js heap). Before them, builds 3 and 5 had failed the Windows image on Server Core (build 3: the web could not load its password hash; build 5: it started and signed in but nine programs, ffmpeg, ffprobe and Hugin's, ended 0xC0000135, "a DLL was not found"), build 6 had lost the pull of the Windows base to a 45-minute bound twice, unseen, and failed after 130 minutes, and build 7 stopped after 10 minutes because the Windows agent was offline ("agent 'windows-x64' did not answer"). The Windows image's base is chosen at build time and prepared at the START of the release build (a `Windows base` stage before install, lint and the tests): the build reads the system DLLs the shipped programs import and takes the first of `mcr.microsoft.com/windows/server:ltsc2025` and `mcr.microsoft.com/windows:ltsc2019` whose System32 holds them all (free disk checked before each pull, a table printed, a base that lacks a DLL and was pulled by this build removed, a base the engine refused kept, the stage failing at the start of the build with the whole table if neither fits). In build 8 the first candidate was chosen (every needed DLL present; the second candidate has never been pulled and is untried); its pull showed its output as it ran, both layers were downloaded by minute 2.8 and unpacked by minute 51.9, the pull took 16.4 GB of the drive and the image is 15.6 GB (compressed layers 6.7 GB); the Windows start check answered health after 50 s, asked 13 programs, found 0 problems and signed in; the arm64 start check answered after 4 s with 15 programs. The start check says in words what a Windows loader status means and names the DLLs that are missing, and inside the image the worker no longer raises "the config folder can be read by other accounts" for the volume (`AIM_IN_CONTAINER=1`, set by the image, not for a native install). The container's log holds 26 lines, `volumes: A:\ did not answer a stat in time`, one per drive letter, in builds 8 and 10; they were noise at a cold start (the stats were answered); the cause is not proven (a held event loop letting the timer win, or the libuv pool threads busy for 5 seconds in a cold container, which the review could not tell apart), and `v1.18.4` changes the code against the first and, if the backlog clears within one poll, the second (D94, below); build 11's Windows container log (`v1.18.4`) held none of the 26 lines, one measurement on one agent, which shows the lines went but not which mechanism they were.** `docs/deploy.md`, "The three images", has the tags, how to pull them and what the Windows image needs. From `v1.18.5` (D100) only `main`, and a branch build that asks for them, make the arm64 and Windows images: a sprint branch's release is the linux/amd64 image only.

- (`v1.18.3`) A **USB camera on Windows**: a new source, **Camera (USB)** (`wpd`), reads a camera or phone plugged in over USB in PTP or MTP (file transfer) mode through Windows Portable Devices, with the second copy of `aim-helper.exe` and nothing installed. A card reader or stick (mass storage) stays the Card reader's. A new Windows install has one, named Camera; an install made before this release adds it under Settings, Sources
  (the helper must be this release's: an older `aim-helper.exe` makes the source report once that AIM must be built again). It lists the files under each storage that has a `DCIM` folder at its top (in `v1.18.3` a device with no `DCIM` on any storage listed nothing; from `v1.18.4` it is read whole, below), reads only (the device is opened for reading, never retried with write access, and no command that writes, formats or deletes is built in, which a test of the source pins),
  copies each file to `<name>.part` and renames it, reads a clip of 4 GiB or more with its true 64-bit size, bounds a copy by progress (two minutes with no byte arriving, however long the clip), cancels within seconds, restarts the device helper when a cancelled copy's reply never comes, and keeps a listed camera listed while the helper restarts. A phone must be unlocked; a locked phone or a camera another program holds reads "Camera busy or locked".
  The helper gains `wpd.list`, `wpd.files`, `wpd.copy` and `wpd.cancel` and the codes `BUSY`, `CANCELLED` and `DEVICE_GONE` (`docs/architecture.md`, "The portable-device commands"). **Tested with a fake helper and, on Windows, the real helper with no device; not tried on any camera or phone.**
- (`v1.18.3`) A **Network camera** source (`ptpip`) on every system: AIM speaks PTP/IP to a camera by address (`host` or `host:port`, port 15740 unless given) with a client written inside AIM, no `gphoto2` and nothing installed. It is registered everywhere and added to no install. The client has nine operations and refuses any other before a byte is sent, so a camera's card is read-only to AIM by construction;
  it keeps the pairing number the camera knows AIM by with the card's stored state (**Forget history** keeps it, Delete card removes it), reads a file's date as the camera's wall clock whatever zone the PC is in, receives a clip of 4 GiB or more whole, fails a listing that is too large or answered short instead of showing a short list as the whole card, and ends a copy that is slower than 32 KiB/s over a minute or silent for 30 seconds. **Tested against a camera
  stand-in written from the packet layouts; not tried on any camera.** What each maker needs is a table in `docs/operations.md`: no maker-specific step is built (Sony and a current Nikon Z are recorded "not supported over the network; use USB", Canon and older Nikon bodies "standard connection only: not tried on any camera"), and USB is what AIM supports for every maker.
- (`v1.18.3`) One camera core under three transports. The rules every camera shares (the id `ptp-<serial>`, the busy and unreachable back-offs, batches of 20 files and 256 MiB, the camera-folder rule, path safety) moved into `sources/camera/core.ts`; the Linux `gphoto2` camera is now a transport of it, with its tests unchanged. A camera has the same id over Linux USB, Windows USB and the network, so its card, nickname, rules and history carry across; **a camera first imported on Linux is read again once** on the others, because `gphoto2` reports a size rounded to a kilobyte and no modified time, and a destination that already holds an identical file skips it.
  On Windows a camera file whose name Windows cannot hold (`:`, `<>"|?*`, a trailing dot or space, a device name) is listed `unsafe path` and never fetched; a name ending in `.part`, or one that differs from an earlier file's only by case or Unicode form, is refused as `reserved name` or `duplicate name` for the two sources that stage a copy.
- (`v1.18.3`) `aim-helper` joins the tools report on Windows: it is a need of the Card reader and Camera (USB) sources, found by its own path (`helper\aim-helper.exe`, or `AIM_HELPER_PATH`) and never in the tools folder or on `PATH`, built with AIM and never installed or fetched. Settings, Tools reads "Missing from this AIM build" when it is absent, the Dashboard's strip counts it, and saving with such a source on warns "<name> is on but needs aim-helper, which is missing from this AIM build." On any other system it has no row.

### Changed

These are the changes to how a Linux install (the image) behaves. Of the Added items, the tools folder, the tools report, roots in drive-letter and UNC notation (read on any system), the build folder, the shipped Immich CLI, the Hide skipped box and the Network camera source reach a Linux install too; the rest are Windows-only. Of the `v1.18.4` items below, these also reach a Linux install: the Files tab's pager and `#file-` link, the Tools hint and the "Unmount when done" help text, the Forget history and Delete card number, the "1 file recognised" line, the rclone sidecar rule, the 503 of the rclone remotes, the POSIX SIGKILL rule and the lock-file sweep; the others are Windows-only. The API additions are listed at the end:

- A folder or file name that Windows reserves (`CON`, `NUL`, `COM1`, `LPT1`, in any case, alone or before an extension) gets a `_` in front at the destination (`AUX.JPG` is copied as `_AUX.JPG`). A name ending in a dot or a space already
  lost it.
- A rename into place that fails with `EPERM`, `EBUSY` or `EACCES` is retried for about a second (antivirus and the indexer hold files for a moment on Windows), and emptying the work folder at start-up retries a few times (Node's own `rm` retry).
- On shutdown, on the restart a settings change causes, and after a failed start, the rclone daemon is asked to quit through its own `core/quit` before it is signalled. A tool that passes its time-out is now ended together
  with everything it started, not only itself; an output overflow of a tool run with a time-out is now reported as `failed`, not as a time-out.
- Tools are looked up in the tools folder before `PATH` (empty by default, so nothing changes until it is filled), each is started by its absolute path, and the health report lists them. restic starts an `rclone:` repository's rclone with
  `-o rclone.program=<path>` only when that rclone is in the tools folder.
- A second AIM started on one config folder prints "AIM is already running on this config folder (process N)" and exits with code 3, before it touches the database. The lock, `aim.lock`, is taken over when its process is gone or
  the machine has rebooted since it was written; a process id that another program has been given since can still refuse a start on Windows and macOS (delete `aim.lock`).
- The worker has `POST /shutdown` (the same stop as SIGTERM, unused by the image) and listens on the port of `AIM_WORKER_URL` (8001 by default). `node start.mjs` with an argument other than `stop` prints a usage line and exits 2.
- (`v1.18.1`) A file on a card whose modified time moved by a whole number of quarter-hours (up to 26 hours) since it was imported, after a clock or time-zone change on the PC that reads a FAT or exFAT card or
  between a Linux and a Windows AIM, is recognised by its content instead of being imported again: AIM reads the file once, and only a file whose checksum equals the one recorded is counted as imported (the
  hash is required, because size and time alone would skip a new picture under a re-used name). It applies to every source read in place, on every platform, and never changes the card.
- (`v1.18.1`) A card's file count on the Cards page, and the numbers Forget history and Delete card report, count a file once by its path, size and checksum, so a file recognised under two times is one file. A card whose
  index already held two records of one path, size and checksum now shows one file less for each; nothing is deleted or imported differently.
- (`v1.18.1`) Additive API: `DeviceState` gains `ejected`, a device's view can carry `ejects: true` (a source that can eject), and Unmount, Import and Retry can answer 409 `Unmount in progress` (Unmount and Import also `This card was ejected`; a Retry of an ejected card says `Card not connected`).
- (`v1.18.1`) `System Volume Information`, `$RECYCLE.BIN` and `RECYCLER` at the top of a card (any letter case) are no longer scanned, on every platform and for every source: their files are never read, and where the scan lists them (a card or camera read whole, an upload, an rclone remote, a drop folder that is not in continuous mode) they are recorded `ignored` / `hidden`;
  on a card or camera read for its camera folders, and in a drop folder in continuous mode, they get no row. Only the first path segment counts (`DCIM/RECYCLER` and `RECYCLER copy` are read); a file named `RECYCLER` at the top is skipped too; files already imported from such a folder stay in the history.
- (`v1.18.1`) The after-import step (move or delete) runs only for the built-in drop folder. A stored `move` or `delete` on a card of any other source is ignored, with one warning line in the job log, and the files stay;
  a plugin source gets no step even if it defines `afterImport` and `afterImportFor`, and its exporters no longer receive `ctx.source` (so a Folder destination does not link its originals into place). No built-in
  source other than the drop folder ever ran the step; a test now proves that AIM never writes to a card (a card tree hashed and timestamped before and after, for the fake card, the Windows card reader and the Linux
  block source), and a source guard fails on a write call under a card's root.
- The tools report reaches the image: Settings has a Tools section, and the Dashboard's strip shows "N tools missing" when a feature that is switched on needs a program that is not installed (the image carries them, so
  it shows nothing unless one is missing). Additive API: `GET /state` carries `health.tools`, `PUT /api/settings` can answer `warnings`, `GET /fs/dirs` carries `platform`, and the worker has `POST /settings/tool-warnings`.
- (`v1.18.2`) The Immich CLI is looked up in the tools folder, then at the copy that ships with AIM, then on `PATH`, on Linux too: a copy on `PATH` no longer wins over the shipped one (in the image both are the same release, and the image still installs it globally for `docker exec`); Settings, Tools reads "Included with AIM at <path>" for it, and its missing-copy message is `immich CLI not found: it ships with AIM, but this install has no copy, and none is in the tools folder or on PATH`.
- (`v1.18.2`) The job page's Hide skipped box (above) changes the image's UI: skipped files are hidden by default until the box is unticked.
- (`v1.18.2`) Additive API: an entry of `health.tools` can carry `bundled`, `builtIn` and `fetchable`; an item of `GET /api/jobs/{id}/strip` carries `skipped`; each folder of `GET /api/jobs/{id}/files?view=tree` carries `skipped`. The image also carries `libheif-js` (9 MB unpacked), which a Linux worker never loads.
- (`v1.18.3`) On a Linux install: a source type, Network camera, is registered (and added to nothing); **Forget history** on a card of a Network camera keeps the camera's pairing key; Settings refuses a camera address that is on both an enabled Camera (PTP/MTP) list and an enabled Network camera. The Camera (PTP/MTP) source behaves as before. The plugin contract's `SourceSession.list` takes an optional `AbortSignal` (the job's cancel), which a source may ignore.
- (`v1.18.4`) A USB camera or phone on Windows with **no `DCIM` folder on any storage** is read whole, as on Linux (the owner's decision D92): every storage is listed and "Only camera folders" decides what is imported, so a Sony in MTP mode, whose card has date folders, now imports over Camera (USB); a device with a `DCIM` on some storage lists only the storages that have one, as before. A device that shows no storage at all reads busy (a locked phone and a camera with no card look alike to AIM, and busy is what makes it look again), and the log says `wpd: <model>: The device shows no storage: it is locked, has no card, or is in use by another program`; storages with nothing to list log `wpd: <model> shows N storages and no file on them: nothing to import from it`. A phone with no `DCIM` is walked file by file, which takes minutes on a large phone. Nothing has run against a real device.
- (`v1.18.4`) A file copied from a USB or network camera now carries the camera's wall clock in the worker's time zone: before, through those two sources the date folder, the file name and the destination's "Date modified" could be shifted by the PC's UTC offset (through `gphoto2` they were right). The record AIM keeps of what it imported is untouched, so nothing already imported is imported again. A wall clock the zone skips (02:30 where the clocks go from 02:00 to 03:00) is shown an hour later and one it shows twice gets its first instant.
- (`v1.18.4`) **Delete card** on a network camera now makes the camera a stranger again at once: the next connection of the running worker presents a new pairing number (before, only a restart did). **Forget history** still keeps it (D93). A store that is busy for a moment never fails a connection that works.
- (`v1.18.4`) A Windows eject that does not answer in 15 seconds reads "Windows did not finish ejecting this card in time. Try again in a moment." (not "another program is using it"); a second Unmount of that card answers 409 "The last eject of this card has not answered yet. Try again in a moment." until the first one settles (at most 30 seconds, and not past the card's unplug); a card that will not release inside an Unmount answers 409 "The card could not be released in time. Try again in a moment." and ejects nothing; a job that finishes while an eject has not answered no longer says "Safe to remove". An ejected row whose source was removed from the settings goes at the next poll. Nothing was ejected to see these.
- (`v1.18.4`) **Forget history** and **Delete card** answer the number the Cards page shows (one count of a card's files, made before the instance rows go, so a file whose index row is gone and whose instance row stays counts once); the two used to count differently.
- (`v1.18.4`) The job log says `1 file recognised by content after a clock or time-zone change` for one file (it said "1 files").
- (`v1.18.4`) The rclone destination with Sidecars on: a sidecar whose name a clip of the same job has taken (a photo's voice memo `IMG_0001.WAV` beside a standalone `IMG_0001.WAV` from another folder) is left out with the info line `... is the name of a file of this job` (an essential sidecar takes the next `_n`), and the clip never takes a name a sidecar holds, so rclone never writes two files of one job to one name. Folder destinations are unchanged.
- (`v1.18.4`) On Windows a second start no longer trusts a process id after a Fast Startup shut-down: the running AIM listens on a named pipe (`\\.\pipe\aim-lock-<token>`) and its lock file says `"proof": "pipe"`; a start asks the holder, and "nobody answers" means the lock is taken over. A lock with no proof (an older AIM) keeps the old rules and the advice to delete `aim.lock`. On every system a start that holds the lock sweeps stale lock files (`aim.lock.*.tmp`, `aim.lock.stale.*`) older than a minute. Limit: another local account can listen on that pipe name after AIM has ended and make a start exit 3 until you delete `aim.lock` and end that account's process; Node cannot set the pipe's access list.
- (`v1.18.4`) On Windows a tool that is stopped or cancelled is ended through its own handle and only the processes AIM can prove are its descendants (a process that began before the one it names as its parent is a stranger and is left), with no `taskkill /T`; the supervisor and the native check end their trees by the same rule. A process list that cannot be read ends the tool alone and says so in the job log ("what it started may be left running"); a tool the list does not match has nothing below it ended, and a process whose creation time cannot be read is never ended and is named ("Left running, because the creation time ... could not be read ...: pid (name)"); these notes reach the job log of a transform, a hook or a restic backup and the worker's log on every other path. On Linux (v1.18.4 and later) a process id is signalled at the hard stop only while it is still under the parent it had or under pid 1, so a process id that a stranger took during the two seconds of grace is left alone; the price was that on a native Linux run under `systemd --user` (not the image, not macOS) an orphan adopted by that subreaper was no longer signalled, where the whole first snapshot was before (`v1.19.0` identifies a process by its pid and its start time where `/proc` exists, and ends it; the limit holds only where there is none).
- (`v1.18.4`) A script hook on Windows also keeps `SYSTEMROOT`, `APPDATA`, `LOCALAPPDATA`, `COMSPEC` and `PATHEXT`; a `PATH` entry that is not an absolute path is never searched for a program.
- (`v1.18.4`) The Windows image keeps polling for card readers and cameras (D94), and the 26 start-up lines `volumes: A:\ did not answer a stat in time` are no longer made by the code: a stat that has not answered is said once, when the next poll finds it still open, and a timer that fires gives an answered stat one more turn. Build 11's container log had none of the 26 lines (one measurement on one agent).
- (`v1.18.4`) A release build still fails after 10 minutes when the Windows agent has not started its stage, busy or offline (D95); the stage now says "the stage was stopped before it got a node" when it never got one, prints no poll lines, and a user abort stays an abort. A new stage, `Platform agents ready`, checks both agents and both images before the tag, so a missing agent stops the release before a version number is used; a push that fails is tried once more after 30 seconds, and a release whose tag exists but whose image was not pushed says `RELEASE vN IS INCOMPLETE ...` with the repair (run the build again on the same commit). The disk the Windows base check asks for is 30 GB (26 for the second candidate), a pull is bounded at 150 minutes with a retry floor of 75, and the stage's bound is 420 minutes; the Sonar analyzer prints its heap use. Build 11 was the first run of them (see the top of this section): no sandbox refusal, `Platform agents ready` ran on both agents; not seen: a failed push, the INCOMPLETE text, a user abort.
- (`v1.18.4`) The image start checks load `libheif-js` and find the Immich CLI as required modules, the arm64 check warns when the worker holds a package the lockfile does not list, and a start check that passed also stops the container with `docker stop -t 60` and logs how it ended; `build:app` fails when the built HEIC decoder (`heif-wasm-child.mjs`, libheif's `.wasm`) is missing and the native check runs the built decoder on a committed picture. Build 11's start checks loaded 4 modules on each image with 0 problems, and the arm64 check found all 129 package versions of the worker in the lockfile; `docker stop -t 60` was only logged then, and it showed the Windows container's hard stop (below, `v1.18.5`).
- (`v1.18.4`) Additive API and protocol: `GET /api/rclone/remotes` can answer 503 `{ error }` with rclone's own words when rclone could not start or list (addresses carry no credentials, at most 500 characters), where Settings said "Could not load the choices: Internal error"; the device helper's `wpd.files` reply carries `storageCount` and `whole`. The web: the Files list and its pager stay on screen while the next page loads (the keyboard focus stays on Next), a link `#file-<rowid>` opened with the job page loads the page that holds the row and scrolls to it, the Tools hint says the list is as the page loaded, "Unmount when done" says "(on Windows, eject it)", an ejected card keeps the keyboard focus and says "<name> was ejected: safe to remove", and a Restic destination with a local repository is no longer told it needs rclone.
- (`v1.18.5`) **A Windows container's `docker stop` ends AIM cleanly** (the owner's decision D96; the finding of build 11). Docker stops a Windows container with a compute-system shutdown: Windows gives the container's processes CTRL_SHUTDOWN_EVENT and ends them after a wait (5 seconds unless the image raises it), libuv gives Node no way to see that event, and Node's default handler ends it (exit 3221225786, 0xC000013A), so the supervisor's stop never ran. The image's `CMD` is now `aim-helper.exe entry C:\node\node.exe start.mjs`: the helper asks Windows to shut it down FIRST (shutdown level 0x3FF, set after AIM was started so AIM keeps the default level), listens for the console control events (Ctrl+C and Ctrl+Break return at once; close, log-off and shutdown HOLD) and, through a hidden window, for `WM_QUERYENDSESSION` and `WM_ENDSESSION`, and on the first one writes the line `stop` to the supervisor's stdin; `start.mjs`, only under the entry (`AIM_HELPER_ENTRY=1`), treats that line (or stdin closing) as a stop and runs the same orderly stop as Ctrl+C (the worker's 30 seconds of grace, `start: stopped, exit 0`), each step logged (`start: stop: ...`), then the helper exits with AIM's code. A stop that has not finished 60 seconds after it began (`AIM_ENTRY_STOP_MS`) is CUT: the helper ends the supervisor, its job ends everything below it, and the helper exits 1 and says so. The image raises Windows' wait to 120 seconds (`WaitToKillServiceTimeout` and `WaitToKillAppTimeout`), so **stop the container with `docker stop -t 90`** (or `--stop-timeout 90`; Docker's default wait is shorter than the worker's grace); a container run with a TTY (`-t`) gets no stop event from Docker and is ended at the timeout. The Windows image now REQUIRES `aim-helper.exe` and the .NET Framework 4 CLR in its base (an exec-form `CMD` has no fallback; the base check refuses a base without the CLR like one that lacks a DLL), and the release build's start check now REQUIRES a clean stop on both images (`docker stop -t 90`: exit 0 and, on Windows, `start: stopped, exit 0`), so a release whose Windows image cannot stop cleanly is not tagged. The arm64 image's stop was already clean in build 11. Under the entry, when the supervisor's kill delay of 38 seconds runs out it ends BOTH the web and the worker by their handles (no process list and no `taskkill` during a shutdown). The release build's start check prints every `aim-helper entry:` line of the container from the start of its log (whole, before the summary), calls `docker run` quietly (a successful run's daemon warnings no longer reach the build log, R1230) and tells a missing `aim-helper.exe` (the daemon's `docker run` error, quoted) from an exe that ends at once. **What no test could show, and what build 13 showed.** No test can raise the real shutdown event (`GenerateConsoleCtrlEvent` sends only Ctrl+C and Ctrl+Break, so the hold is proven against a fake program, and the window route and Ctrl+Break against the real helper on the development PC). Build 13 (commit `bef5a70`, the Windows image on the Windows agent) showed it inside a container, once: the image answered `/api/health` after 41 s, and `docker stop -t 90` took 23 s and ended with exit 0 and the supervisor's own `start: stopped, exit 0`, so the release's start check passed. The entry's log: Windows' wait for a service process was 120000 ms (the image's registry value was in effect) and its wait for an application 5000 ms (Windows' default: the value for applications was not the one in effect, and no run has shown whether that matters); the entry shut down at level 0x3FF where AIM keeps the default 0x280; the event that reached it was `CTRL_SHUTDOWN_EVENT (6)` (the console route; its log shows no other), 50.3 s after the container started; the entry wrote `stop`, the worker took the request in 364 ms and exited 0, the web app was ended by SIGTERM, every child had ended 580 ms after the line, AIM exited 0 and the entry exited 0, 0.7 s after the stop began. AIM's own stop is that 0.7 s of the 23: the rest is Docker's and Windows' (the build log does not split it). The arm64 container's stop was clean in 0 s. Still not shown: the stop of a container that is importing, a stop at the 60-second cut, and a stop on another Windows build or another host; one run on one agent is not a promise.
- (`v1.18.5`) **A faster build (D100, which replaces D86's "every release builds all three images").** The arm64 and Windows images are built only on `main`, or on a branch build that asks for them (the boolean build parameter `BUILD_PLATFORM_IMAGES`, default false); a release of a sprint branch is the linux/amd64 image only. On `main` the two platform images are built beside the tests, right after the version is worked out (one top-level `parallel`: the controller's stages and the platform lane, `failFast`), and are pushed only after the quality gate and the tag; on the Windows agent the base check and the image share one node block, one checkout and one `pnpm install` (the second `tools:fetch` finds each tool in place by its marker and downloads nothing). Both agents keep D95's 10-minute start bound, so a busy Raspberry Pi agent now fails the build after 10 minutes where the arm64 build used to wait up to 120. A platform failure fails the build when the controller's stages end (so the tests' reports still publish), before `Platform agents ready` and the tag, and shows as a red stage `Platform images failed`; a failed controller stage stops the platform builds at once. Clean-up is one short attempt per agent (2 minutes to get the agent, 10 to clean) and names what to remove by hand if it fails; the Windows block is bounded at 600 minutes. To build the images on a branch: run the branch once (a pipeline learns its parameters from a run), then Build with Parameters with `BUILD_PLATFORM_IMAGES` ticked, or `POST .../job/<branch>/buildWithParameters?BUILD_PLATFORM_IMAGES=true` (a branch with a slash is URL-encoded twice); each agent has one executor, so a `main` build and an asked build wait for each other and the second fails after 10 minutes. Measured, one run each on one agent: build 12, a plain sprint-branch release with no platform images, took 27.1 minutes (build 11 took 84.9 with all three images); build 13, the same commit with `BUILD_PLATFORM_IMAGES` ticked, took 43.0 minutes. Both ran the new Groovy for the first time and went as written: build 12 printed `no platform images for branch ...`, `no platform agents to check before the tag` and `no platform images to push`, and used neither platform agent; build 13 built the two platform images beside the tests, said `platform images: nothing stops the tag`, ran `Platform agents ready` before the tag and pushed `:1.18.5-arm64` and `:1.18.5-win` after the gate. The parameter was declared by the first run of the branch, and `buildWithParameters` answered 201. A `main` build, which builds all three images and moves `:latest`, has not run yet, so its time is not measured.
- (`v1.18.5`) Next.js is 16.4.5 (was 16.4.3) for the advisory GHSA-mfr8-8qww-v76h (moderate; Next.js 16.3.0 to 16.4.4; information disclosure across root params when a `'use cache'` function is called through `unstable_cache()`): `next build` refused to run on 16.4.3 once the advisory was published. AIM uses neither feature; the lockfile changed for `next` and `@next/*` only, and the third-party notices were regenerated.

## [1.17.4] - 2026-11-12

The final wave of Sprint 17, tag `v1.17.4`; the rest of Sprint 17 is under [1.17.x].

### Changed

- After import moves and deletes nothing while a settings repair has dropped a destination (an exporter instance that failed its schema, an `exporters` field that is not a list, or a
  settings document that could not be read). The files were proven only against the destinations that survived; the job log says why in one line, saving Settings lifts the hold, and
  meanwhile the Folder exporter copies a drop folder's originals instead of linking them into place.
- No automatic request extends a session any more: the live update stream (connecting and reconnecting), the checks the page makes when it drops or opens, a live job log's polling and
  its re-read when the job ends, and the notifications list's catch-up after a reconnect. An open tab left idle now signs out on schedule (12 hours, or 30 days with "Remember me"), and a person who
  only watches a live job log, without touching the page, is signed out when the lifetime ends. A page load, a click or a save still extends it. A client that polls on its own can send
  `X-AIM-Automatic: 1` to be authenticated without extending the session.
- The After import log line for a sidecar that is not proven says that the sidecar stays, and that the clips it goes with that are still in the folder stay with it.
- A plugin's exporter sees `MediaFile.replacedSidecars`, the card sidecars a transform's sidecar took the name of.
- `corepack pnpm lint` also refuses an `async` function with no `await` (S7503) and a function passed straight to `.map`, `.filter` and the like (S7727) outside the tests; the places that had
  them are fixed, with no change in behaviour, and `promised()` in `@aim/core/util` turns a synchronous body behind a Promise-returning interface into a rejection when it throws.

### Fixed

- A drop-folder clip that a Folder or Media server destination linked into place is no longer taken from the drop folder while a camera sidecar of it was not copied (the copy failed, its name at
  the destination was held by another file, or a metadata transform's `.xmp` took the name). The clip and its sidecars stay together for the After import step, and the destination gets a file of its own.
- The job page's log box, a read-only value on the Settings page, the config block of an unknown plugin instance and the layout preview are scroll boxes a keyboard can reach: each is a Tab stop
  with a name and a focus ring. A long read-only value on a phone scrolls in its box instead of widening the page.
- The tests of the slow fixture plugins (`apps/worker/test/fixtures/plugins/`) no longer depend on timing.

## [1.17.x] - 2026-11-11

Sprint 17, hardening from a full review of the project. The tags are `v1.17.0`, `v1.17.1`, `v1.17.2` and `v1.17.3`; the final wave is `v1.17.4`, above.

### Security

- A drop folder's After import step (move or delete) takes a file only when its own bytes are recorded at every enabled destination that keeps a
  copy. A file that fails the rule stays, and the job log says how many were kept and why. Sidecars, the original a transform replaced, the first
  file of a merge and files only a Manifest, Webhook or Script handled are no longer removed.
- Cards are mounted read-only after `blockdev --setro`, and only for the filesystems on an allowlist, so a dirty journal is never replayed. Any
  other filesystem reads "Unsupported filesystem" and is not mounted. Devices behind the worker's own mounts are skipped.
- An open event stream ends within 15 seconds of its session being revoked or expiring.
- Setup, login and every other mutating route refuse a cross-site "simple" request; a body must be `application/json`.
- With the login off (`AIM_AUTH=off`), AIM accepts any Host while `AIM_PUBLIC_URL` is unset, and a request that changes something needs an `Origin` of the same host and port as the request; setting `AIM_PUBLIC_URL` pins both to its address. AIM sends `frame-ancestors 'none'` in every mode. A DNS-rebinding page is stopped only by setting `AIM_PUBLIC_URL`.
- Login blocks at the fifth failed attempt in 15 minutes.
- Restic refuses an rclone connection string that would send its password to another host; notifiers and webhooks do not follow redirects; a URL's
  user name and password are kept out of stored errors.

### Added

- Retry of an already-retried job is disabled and reads "Retried as #N".
- "Import what arrived" beside Cancel on a browser upload, a Close that sticks for the browser session, and a hint when the page is not served over HTTPS.
- A browser upload's `.xmp` and `.wav` files are sidecars, sent with their clip and copied beside it.
- An Apprise notifier, and Gotify's priority per event.
- A "Destination not mounted" alert from the hourly health check, and Folder's "Refuse below (GB free)" label.
- Immich checks the server's major version at the start of a job and fails the instance on a mismatch.
- A card may override the Media server's folder template.
- The job page shows its first 60 thumbnails and loads the rest on demand.
- The settings AIM repaired at start are visible in the status strip and on the Settings page.
- The web process restarts on its own with a back-off, without stopping an import.
- A `v<version>` footer (hidden for a development build), and the job log is pruned daily as well as at start.
- Migrations 0015 (`sidecar_copies`, the record of which destination placed which sidecar) and 0016 (the sidecar copy's location, hash and destination, and a destination on `export_results`).
- The real-tool tests (rclone, restic, ffmpeg, Hugin, dnglab and the rest) run as a stage of the main `Jenkinsfile` instead of only by hand.
- A fake camera joins the push end-to-end stack, with camera and phone journeys, and a first-destination journey through the Settings UI.
- `corepack pnpm lint` carries the SonarQube rules that kept failing the quality gate (complexity, nested conditionals and templates, mutating sorts,
  bare command names, a test with no assertion, backtracking regular expressions) as errors.
- `corepack pnpm test:scripts` checks that every ruling number cited in code resolves to the rulings register, and that no component test counts
  `/api/state` requests without holding them.
- The sprint controller's tools are committed under `scripts/sdd/`.
- An API reference for the web app's HTTP API: [`docs/api.md`](docs/api.md), and OpenAPI 3.1 documents for it ([`docs/openapi.yaml`](docs/openapi.yaml)) and for
  the worker's loopback API ([`docs/openapi-worker.yaml`](docs/openapi-worker.yaml)). Tests keep them true: every route is in the document and the
  other way round, and a request body that has a zod schema is generated from it.
- The open-source set: `LICENSE` (MIT), `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, this changelog, `THIRD-PARTY-NOTICES.md` (generated, and
  checked by `test:scripts`), `docs/architecture.md`, and issue and pull request templates.
- A demo: `node scripts/demo.mjs up` starts AIM from a checkout with Docker and Node 24, with a stand-in card reader, a fake camera, two drop folders, an rclone
  remote and stand-in destination servers, and `history` plays a tour of jobs ([`docs/demo.md`](docs/demo.md)).
- `corepack pnpm dev` starts the worker and the web app together, with a config folder, fake devices and allowed roots under `.aim/dev/`.
- Test hooks: `POST /api/test/seed` writes finished jobs, volumes and notifications at fixed times, `seed` and `reset` work on a stack without
  `AIM_FAKE_DEVICES` (`plug` and `unplug` still need it), and two drop-in plugins hold the `transforming` and `uploading` phases for a screenshot.
- A card that shows "No camera folders" offers **Import ▾** on the Dashboard. A manual Import of it reads the whole card for that one job; an automatic
  import still skips it, and the card's rules are not changed.
- A local showcase: `corepack pnpm showcase` takes a screenshot of every state of every screen a stack can produce, in four looks (desktop and phone, light and dark),
  runs axe on each state and lists what changed since the last run in one page ([`docs/testing.md`](docs/testing.md#the-local-showcase)). It is run by hand and is no part
  of any gate. Its two "Service down" states come from real outages, a killed container and a paused one.
- The worker sends a `ping` event on the live update stream every 15 seconds (it was a `: ping` comment, which a browser does not show a page), and the page takes 45
  seconds without any event as a lost stream and reconnects, so the Service badge reads "down" within a minute when the worker hangs or the network drops without a reset.
  A reverse proxy that buffers `/api/events` holds the pings back and now makes the badge flip to "down" every 45 seconds: switch buffering off for that path ([`docs/deploy.md`](docs/deploy.md)).
- New sections in the operations guide for a card's rules, destination layout, notifier settings, destination fields, the Jobs page and a job's page,
  the Dashboard's card rows, importing by hand and running AIM locally; the README names the ways in and the ten built-in transforms.

### Changed

- An automatic drop job waits until its folder settles; a manual Import imports at once.
- The Immich (CLI) exporter honours Cancel at any point.
- When the work folder has no room for the transforms, they are skipped with one warning and the originals are exported; the job succeeds.
- A releasing build whose loop-device stage was skipped is marked UNSTABLE and pushes no tag and no image.
- When a card sidecar and a metadata transform's sidecar render to one destination name at a Folder or Media server destination, the card's is written first and the
  transform's over it, whatever the collision rule; the card's is then not counted as copied, so a move or delete after import keeps the clip and its sidecars. Only
  the card sidecar the same import just wrote is replaced, never a file that was there before.
- A copy's modified time is set on its temporary file before the rename, so a destination that refuses the change fails the copy without leaving a file under the final name.
- The operations guide, the README and the specification no longer say what the code does not do: a date taken from a file's modified time renders
  in `TZ` (there is no `{mtime}` token), `AIM_EXTENSIONS` only seeds the first start, the shipped compose file has the login off, the Jobs page is not an
  "Activity list", and the CI description is Jenkins' stages.
- The operations guide says what a worker restart does to an rclone remote's folders: they are listed and offered again, and with auto-import on the
  job skips the files already imported (a destination that lacks one still gets it); a drop folder keeps a stored fingerprint, so it shows as Imported without a job.
- `corepack pnpm lint` also refuses a sort of names with no compare function (S2871; names are sorted with `localeCompare(b, 'en')`, so an output file lists in one order on every machine), `String.fromCharCode` and `charCodeAt` (S7758) and a one-character class such as `[\w]` (S6397).

### Fixed

- Two files whose folder names differ only outside ASCII no longer share one work path.
- A timelapse's `creation_time` is the true UTC instant of its first frame.
- The GPX geotag leaves a location-stripped share copy without a position.
- A cut Retry plans from the evidence of what landed, and a renamed copy is recognised by name or by content.
- The lint-rule tests lint their samples whatever `CI` says, so they pass on Jenkins as they do locally.
- The Service badge stayed "ok" when the live update stream failed before it ever opened.
- The rules form's list of reasons the server refused the rules is a valid list for screen readers.
- A Ctrl-C or SIGTERM during `corepack pnpm showcase` whose teardown fails is reported on stderr, where it was lost as an unhandled rejection; the run still ends with 130.
- Three tests that raced were made to wait for what they check (a supervised child's start, an over-limit request's close on Windows, a card leaving "detected"); none was a defect in AIM.

## [1.16.x] - 2026-11-10

Sprint 16 (`v1.16.0` to `v1.16.3`), clean-up and quality.

### Added

- A drop folder's After import rule: move imported files to a done folder, or delete them, per source or per card; the Folder exporter's
  rename fast path for those files; a `.aim-ready` marker that skips the settle wait.
- Kept folders and drag-and-drop of a folder onto the upload panel, sending what is new.
- A card can be deleted from the Cards page; a stale Settings page is told and reloaded, and a save never overwrites a newer one.
- Over PTP the camera-folders rule applies only when the device has camera folders, and a camera's card carries its name.
- Start-up warnings about proxy variables that AIM's own requests would ignore, or that would send its loopback calls to the proxy.
- Same-shot metadata: a RAW is the source for its pair and for every merge.
- The settings revision (migration 0012), jobs that keep their volume id without a foreign key (migration 0013), and a variant column on `export_results` (migration 0014).

### Fixed

- A drop folder's job lists the files it imported before, so the After import step takes them; an arrival is never stored as seen.
- Many flaky timer-bound tests now drive an injected clock.

## [1.15.x] - 2026-11-09

Sprint 15 (`v1.15.0` to `v1.15.4`), built-in exporters.

### Added

- The Manifest exporter (the job's manifest as JSON or CSV), and the Webhook (job manifest) and Script exporters.
- The Media server exporter for Jellyfin, Emby and Plex, which asks the server to rescan.
- The Restic exporter: one snapshot per job into a restic repository.
- A Retry exports every merged member's original; a stored rclone card id migrates from `-` to `~` (migration 0010).

### Fixed

- `NODE_USE_ENV_PROXY` and `REQUESTS_CA_BUNDLE` reach the scripts the Script exporter runs, and the proxy note says to exempt loopback in `NO_PROXY`.

## [1.14.x] - 2026-11-08

Sprint 14 (`v1.14.0` to `v1.14.9`), built-in transforms.

### Added

- Ten built-in transforms: video proxy and compatible MP4, HEIC/HEIF to JPEG, RAW and MPO to JPEG, share copy, metadata stamp, DNG
  conversion, timelapse, HDR merge, panorama and focus stacking.
- A transform can return sidecars and work on a group of files.
- A file whose content is identical to one already imported from the same camera body (a dual-slot camera's mirror) is skipped as a duplicate.
- The generated fixture cards rebuild themselves when their definition changes.

## [1.13.x] - 2026-11-07

Sprint 13 (`v1.13.0` to `v1.13.2`), sources as plugins and pro devices.

### Added

- Sources are a plugin kind with declared capabilities; an rclone remote can be a source.
- Network cameras over PTP/IP, and an FTP push from cameras through a companion container.
- Audio recorders as a third media kind, and pro camera sidecars and camera-made proxies that travel with their clips.
- A card-mirror layout that offloads a card's whole tree, and ASC MHL proof-of-copy manifests for Folder destinations.
- Pro video, RAW, 3DS and HEIF types import by default (a stored old default list migrates on load).
- Sprint branches release `1.<sprint>.<patch>` builds.

## [1.12.x] - 2026-11-07

Sprint 12 (`v1.12.0`), notifications in the web app.

### Added

- A bell with an unread count, toasts and a red dot on the browser tab, and a Notifications page that keeps finished imports, problems and system
  errors, with or without a push notifier (migration 0005).

## [1.11.x] - 2026-11-06

Sprint 11 (`v1.11.0`), the drop folder.

### Added

- A drop folder source: each folder in a watched folder is a card, imported in place once it has stopped changing, with its settings, rows
  on the Dashboard and Cards, and a record of what it last imported (migration 0004).

## [1.10.x] - 2026-11-05

Sprint 10 (`v1.10.0` and `v1.10.1`), browser upload.

### Added

- Upload photos from the browser: files are hashed in the page, checked against what AIM has, sent in chunks and imported through the same pipeline.
- An empty `AIM_USERNAME` turns the login off, like `AIM_AUTH=off`.

## [1.9.x] - 2026-11-04

Sprint 9 (`v1.9.0` and `v1.9.1`), hardening from an audit of every ruling made so far.

### Added

- A System, Light and Dark theme toggle, and the site icon.
- A per-exporter import index: an exporter added later receives the files already imported.

### Changed

- Four exiftool processes read dates concurrently.

### Fixed

- An interrupted job ends with one terminal event and one problem notification; a camera retry downloads the retried files' sidecars; a busy camera
  listing backs off; Retry follows the retryable count; a card read error stays retryable.

## [1.8.x] - 2026-11-04

Sprint 8 (`v1.8.0`), end-to-end tests, nightly lanes and hardening.

### Added

- Cypress end-to-end flows against the built image, an axe and keyboard accessibility suite with a visual review, and a coverage gate on the web's server code.
- A nightly job with an import into a real Immich server and a card plugged in as a loop device.
- The loop-device suite on exFAT, FAT32 and NTFS images; the README, plugin guide and testing guide.

## [1.7.x] - 2026-10-30

Sprint 7 (`v1.7.0`), PTP cameras and the container.

### Added

- Cameras and phones in PTP/MTP mode import through `gphoto2`.
- The production Docker image, started by a supervisor that runs the worker and the web app together.

## [1.6.x] - 2026-10-29

Sprint 6 (`v1.6.0`), thumbnails, per-card rules and transforms.

### Added

- Low-resolution WebP thumbnails for imported files, shown on the job page.
- Per-card rules, honoured by the device manager and the importer.
- The transform stage, with drop-in transformers.

## [1.5.x] - 2026-10-29

Sprint 5 (`v1.5.0`), Immich, rclone and notifications.

### Added

- The Immich exporter (SHA-1 dedupe, albums, a version check) and an Immich CLI fallback; the rclone exporter over its remote-control API.
- ntfy, Gotify and webhook notifiers, with a queue that retries.
- Periodic Immich and disk health checks.

## [1.4.x] - 2026-10-29

Sprint 4 (`v1.4.0`), the four screens.

### Added

- The Dashboard, Jobs, job detail, Cards and Settings pages, with schema-driven forms and a layout editor with a live preview; the login and setup pages.

## [1.3.x] - 2026-10-28

Sprint 3 (`v1.3.0`), the secured API over the shared database.

### Added

- The Next.js app: argon2 passwords, hashed sessions, CSRF tokens and login rate limiting, the catalogue read from SQLite, commands forwarded to the
  worker, and the worker's event stream relayed to the browser.

## [1.2.x] - 2026-10-28

Sprint 2 (`v1.2.0`), Folder import end to end.

### Added

- The import pipeline with its inventory, the dedupe index and per-exporter results; the Folder exporter with verified copies, collisions and sidecars.
- Streaming copies hashed with XXH3-128 and SHA-1, a job queue with per-card and global limits, Retry for failed files, Cancel, and a graceful shutdown.
- The plugin registry with drop-in loading.

## [1.1.x] - 2026-10-26

Sprint 1 (`v1.1.0`), detect, mount and scan.

### Added

- The worker: card detection with `lsblk`, read-only mounts, fake devices from a folder, the scan and file classification, capture dates through
  exiftool with a clock offset, a loopback API and the event stream.

## [1.0.x] - 2026-10-25

Sprint 0 (`v1.0.0`), the core that compiles and tests.

### Added

- The monorepo, the shared core package (the SQLite schema and migrations, settings schemas with secret masking, the layout engine, the plugin and
  event contracts), and the Jenkins and SonarQube pipeline.

[Unreleased]: https://github.com/hotdog-Studio/aim/compare/v1.17.3...HEAD
[1.17.x]: https://github.com/hotdog-Studio/aim/compare/v1.16.3...v1.17.3
[1.16.x]: https://github.com/hotdog-Studio/aim/compare/v1.15.4...v1.16.3
[1.15.x]: https://github.com/hotdog-Studio/aim/compare/v1.14.9...v1.15.4
[1.14.x]: https://github.com/hotdog-Studio/aim/compare/v1.13.2...v1.14.9
[1.13.x]: https://github.com/hotdog-Studio/aim/compare/v1.12.0...v1.13.2
[1.12.x]: https://github.com/hotdog-Studio/aim/compare/v1.11.0...v1.12.0
[1.11.x]: https://github.com/hotdog-Studio/aim/compare/v1.10.1...v1.11.0
[1.10.x]: https://github.com/hotdog-Studio/aim/compare/v1.9.1...v1.10.1
[1.9.x]: https://github.com/hotdog-Studio/aim/compare/v1.8.0...v1.9.1
[1.8.x]: https://github.com/hotdog-Studio/aim/compare/v1.7.0...v1.8.0
[1.7.x]: https://github.com/hotdog-Studio/aim/compare/v1.6.0...v1.7.0
[1.6.x]: https://github.com/hotdog-Studio/aim/compare/v1.5.0...v1.6.0
[1.5.x]: https://github.com/hotdog-Studio/aim/compare/v1.4.0...v1.5.0
[1.4.x]: https://github.com/hotdog-Studio/aim/compare/v1.3.0...v1.4.0
[1.3.x]: https://github.com/hotdog-Studio/aim/compare/v1.2.0...v1.3.0
[1.2.x]: https://github.com/hotdog-Studio/aim/compare/v1.1.0...v1.2.0
[1.1.x]: https://github.com/hotdog-Studio/aim/compare/v1.0.0...v1.1.0
[1.0.x]: https://github.com/hotdog-Studio/aim/releases/tag/v1.0.0
