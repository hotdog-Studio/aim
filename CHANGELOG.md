# Changelog

All notable changes to AIM are in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the version
numbers follow AIM's own scheme, `1.<sprint>.<patch>` ([docs/versioning.md](docs/versioning.md)): the minor number is the sprint, and each
green release build is a patch release. There is one section per minor version, with its patch releases summarised. The releases are the git tags
`v1.0.0` onward; 1.19 and later are released from `main`.

## [1.20.x] - released up to `v1.20.11`

AIM as a desktop app on Linux, and a desktop app that updates itself. The 1.20 releases are tagged from `v1.20.0`; the GitHub releases, with the Windows installer and zip, the two Linux AppImages, the three update files and `SHA256SUMS`, start at `v1.20.11`. The release notes are in [docs/release-notes/1.20.md](docs/release-notes/1.20.md).

### Added

- **Every program AIM ships carries its licence text.** ffmpeg, rclone, restic, dnglab and Hugin in the Windows app and the AppImage, the common licence texts the Linux packages point to, and the Docker image's programs. The image also carries AIM's licence and the notices, which say where each text lies. The AppImage build refuses an app whose Hugin, gphoto2 or Perl set lacks the copyright file of one of its packages.
- **Copy a set-up to another AIM with a settings file.** "Save to a file" on the Settings page writes everything set there and on each card. With passwords and keys the file is locked with a password; without, it leaves out every password and key and also the webhook links and the ntfy topic name, which can work as a password (loading such a file asks for them), so it is safe to hand to someone. "Load from a file" lists what would come in, with a tick box per item: an item or card that moves or deletes its files after an import says so and starts unticked, and a network folder is never looked up, so an item that names one comes in switched off with a note. The desktop app saves the file through the system's Save dialog, and refuses a download from anywhere but its own address. [docs/operations.md](docs/operations.md#copying-a-set-up-to-another-aim) says what the file holds and what the list's marks mean.
- **The shell's `shell.log` names a Chromium helper process that ended abnormally** (the GPU process, the network service), why it ended and its exit code, so a window whose page did not load can be explained after the fact.
- **Keep the computer awake during imports** (Settings, Desktop app; on by default, `keepAwake` in `desktop.json`). While an import runs the desktop app asks the system not to sleep on its idle timer, also with the window closed to the tray; the screen may still turn off, and a sleep you ask for still happens. [docs/deploy.md](docs/deploy.md#keep-the-computer-awake-during-imports) says what it holds off and what it does not.
- **The Linux desktop app, an AppImage** for x64 and for arm64: one file you make executable and run, built on Ubuntu 22.04 so it runs there and on newer systems. It is AIM with a window, AIM's own Node and every program the features start (ffmpeg, rclone, restic, dnglab, Hugin, gphoto2 and ExifTool on its own Perl). It adds itself to the applications menu, has a tray where the desktop has one (and quits when its window is closed where there is none), can start when you sign in, and sends notifications through the desktop. Cards come from the desktop's drives (`lsblk` and `udisksctl`), the Steam Deck's own card slot offers FAT and exFAT cards only, and Eject unmounts a card without powering the reader off ([docs/deploy.md](docs/deploy.md#the-linux-desktop-app)). The arm64 AppImage is built and checked to start on an arm64 board, and there has been no arm64 desktop test.
- **Chromium's sandbox on Linux.** The app uses it where the system allows it. Where the system refuses it to an AppImage (Ubuntu 24.04 and newer), the launcher turns it off, Settings, Desktop app says so with a link, and [docs/deploy.md](docs/deploy.md#chromiums-sandbox-on-linux) has the one-time fix for an administrator.
- **Cameras on Linux.** The AppImage carries gphoto2 and asks the desktop to let go of a camera it holds, and only of the camera AIM is about to read: a phone or another camera that the desktop has open stays open. A camera the user may not open is named in words, with the udev rule that fixes it ([docs/deploy.md](docs/deploy.md#cameras-on-linux)).
- **Both desktop apps update themselves**, the Windows app and the Linux one, only after AIM's own stop: a check when AIM is up and every six hours, a download, and a Restart to update button (Settings, Desktop app, and the tray), with a switch to turn automatic installs off. An update is trusted as a download by hand is: it comes from the GitHub release over HTTPS and its SHA-512 is in the update file, and there is no publisher signature. The zip only tells you a new version is out. A Windows app of 1.19.30 or older has no updater: install 1.20 by hand once ([docs/deploy.md](docs/deploy.md#updates-of-the-desktop-apps)).
- **An AppImage update that cannot be installed keeps the old AIM, and says why.** The AppImage updater deletes the old file before it puts the new one in, so AIM now puts the downloaded file next to the AppImage first (a folder `.aim-update-copy`, removed afterwards), checks that it is whole, and installs only from that. If the file is gone, has the wrong size, cannot be copied or there is no room beside the AppImage, nothing is changed: Settings, Desktop app says "AIM could not update: ...", AIM keeps running and tries again later. While a copy to another disk runs, the pane says "Getting AIM <version> ready…" and the window keeps answering. A restart to update that cannot install does not stop AIM, and a quit with automatic updates off installs nothing and does not end in the middle of a copy.
- **The release has update files** (`latest.yml`, `latest-linux.yml` and `latest-linux-arm64.yml`) beside the four programs and `SHA256SUMS`, eight files in all. A release is made as a draft and published only when every file is on it, so an app never sees a half-finished release. A build of a sprint branch makes no GitHub release.
- **`shipped-programs.txt`**, the list of the programs that come inside a build. A program on that list is never looked up on `PATH`, so a copy on the machine cannot stand in for the one the build carries; the exceptions are the tools folder a person fills, the installer's record of a tool left out, a build with no list, and `AIM_BUNDLED_TOOLS_DIR`.
- **A shipped program's run settings can set environment variables.** The marker `.aim-tool.json` that the build writes beside each program it ships (it is read only in the folder of shipped programs, and not on Windows) may carry an `env` of upper-case names, except `PATH` and names starting `LD_`, with `${dir}` for the program's own folder. gphoto2 and Perl use it in the Linux app.
- **The Linux app smoke and its seccomp profile** (`scripts/seccomp-userns.json`): the AppImage build starts the app twice in containers with no network, once with Chromium's sandbox on and once off, a "runs anywhere" check starts its programs in clean containers of six systems, and a Linux desktop check runs the whole app on a real desktop, update included ([docs/testing.md](docs/testing.md#the-desktop-app)).

### Changed

- **A camera that is busy in the middle of a download is waited for**, on every system and for every kind of camera. The files that landed stay; AIM pauses 1, 2, 4, 8 and 16 seconds, then 30 seconds each time, and asks for the files that are left, and gives up after 2 minutes without a file landing (`Download failed: the camera stayed busy for 2 minutes: <reason>`). The 2 minutes are one for the whole import, not one for each batch of files: once they have run out the files still waiting fail at once, so the import ends about 2 minutes after the camera went busy, and a Retry fetches them later. The job's log says once when the camera is busy and AIM tries again. On Windows the file being copied when a camera turns busy is fetched again with the rest, not failed. Cancel and unplug end a wait at once. gphoto2's "I/O in progress" and "PTP I/O Error" count as busy during a download. [docs/operations.md](docs/operations.md#camera-busy-or-locked) has the details.
- **The pages fill the window below 1536 pixels** (16 pixels on each side), where they sat in a centred column of 1024 pixels; from 1536 pixels the column is centred as before. The sign-in card and the forms with their own widths are unchanged.
- **The Steam Deck's Game Mode is described**: AIM runs there as a non-Steam game, has no tray (closing its window quits AIM), does not start at sign-in and runs only while it is the game in front, so leave it in front during an import ([docs/deploy.md](docs/deploy.md#the-linux-desktop-app)).
- **The desktop app is no longer Windows only.** The README, the deployment notes and the architecture notes describe both apps. macOS still has no app.
- **A card on a Linux desktop is read through the desktop's drives** (`volumes`) in place of the raw block devices, and a mount is always read-only. Unmount decides from what the system says is mounted: a card that is mounted where AIM cannot read it is still unmounted, and a card that is not mounted is ejected without running anything. Settings, Tools on a Linux desktop no longer lists the programs of the server's card reader (`blkid`, `mount`, `umount`, `blockdev`).
- **A rerun of a release leaves its files as they are.** A build that finds its tag already published writes the release notes again and attaches only a file the release lacks; it never replaces or deletes a file that was published, so a rebuild cannot change what people downloaded and checked. The one thing it deletes is an upload that never finished, and it attaches that file again.
- **The update progress is shown in whole tens** ("Downloading AIM 1.20.4: 40%"), so a screen reader does not speak every percent, and a progress bar follows each one. A failed update says by its first words which step failed (checking, downloading or installing), and shows a fixed sentence: what the updater itself said, which can name a folder, goes to the log only.
- **The Windows real-tool lane's allow list can let a whole suite run no case**, with the reason beside it. The one suite on it is `exiftool-options.lane.test.ts`, which runs ExifTool on the shipped Perl and has no form on Windows, where no Perl is fetched.
- **The proxy line in the log names the real heading** of [docs/deploy.md](docs/deploy.md#behind-a-proxy-for-aims-own-requests).
- **A kept release is bigger**: about 1.5 GB instead of about 0.65 GB with the Linux files ([docs/versioning.md](docs/versioning.md)).
- **Thumbnails are made for every file a job reads, right after its date is read, and never twice.** They used to be made at the end of a job, for the files it imported only, so a job that failed, was cancelled or skipped its files left none. Now the job's phase `making_thumbnails` runs before anything is copied, over every photo and clip whose date was read (the files found at a destination and the duplicates too), and a failed or cancelled job keeps the thumbnails it made. A thumbnail is kept by content, one WebP for each checksum and size in `thumbs/by-checksum`, shared by every job, so a file whose content already has one is not rendered again, and a file on an older job's page shows the thumbnail of a file with the same content; the thumbnails an earlier version made per job move into that store at the first start, each under its own size. Each card file is read in full once more before copying starts, for the checksum that keys the thumbnail and that the duplicate check, the dedupe index and the destinations then use; a Folder destination with `stream` or `reread` verify compares each copy with that checksum, so a file that changed between the two reads fails as `checksum mismatch`. The card's live line counts `12/284 thumbnails` while they are made ([docs/operations.md](docs/operations.md#thumbnails)).

### Fixed

- **A file that failed on a checksum mismatch is read again by its Retry.** Its row no longer keeps the checksum that did not match, so a flaky read does not fail the file for good.
- **An empty file in the thumbnail store counts as no thumbnail**, and the next job that meets that content makes it again. The same holds for the move of an earlier version's thumbnails at the first start.
- **The Settings page labels the Webhook notifier's link URL**, as the Webhook destination's, and a settings file's key box and Save window use the same word.
- **On Linux the desktop app's Save dialog asks before it replaces a file of the same name**, as Windows' own dialog does; a second settings file saved the same day is such a case.
- **No false "System error" when the AppImage is closed under AIM** (Game Mode closing it, for one): a check of a camera or card that fails because AIM's own files have gone is written to the log, not raised.
- **A downloaded update no longer stays in the update cache** after an update onto another disk (an AppImage on an SD card, for one): once the new file is in place AIM removes the downloaded file (about 436 MB) from `~/.cache/aim-updater/pending`. An update that is given up, refused or fails keeps its download.
- **The real-tool lane on Windows** no longer reports the ExifTool-on-Perl suite as having run no case on every run.
- **ExifTool on a Linux desktop starts only the script the app ships**, and a list of shipped programs that is there and cannot be read is said once in the log.
- **A camera shown as held shows the holder the latest check names**, when another program or another process takes it.
- **Two tests have plain titles** and the packager pins' comment names what fetches the files now.

## [1.19.x] - released up to `v1.19.30`

AIM as a Windows desktop app. The 1.19 releases are tagged from `v1.19.0`; the GitHub releases with the Windows installer, the zip and `SHA256SUMS` start at `v1.19.27`; the full per-release history of these releases is kept outside the repository. What a user meets, in short:

### Added

- **The Windows desktop app** (Windows 10 or 11, x64): a per-user installer and a zip, built by the CI and attached to the GitHub release. It runs the same AIM as the image, with AIM's own Node and the bundled tools, no administrator rights and no Docker. The installer is unsigned, so Windows SmartScreen warns on first run ([docs/deploy.md](docs/deploy.md)).
- **A short installer wizard** with a page of optional tools (left-out tools can be fetched later from Settings, Tools) and a Finish page that can start AIM when you sign in. Since `v1.19.27` it names each step and each tool while it installs (each tool is an archive of its own, so an unticked tool is never unpacked) and has an optional **Desktop shortcut**.
- **A tray icon.** Closing the window hides it and AIM keeps importing; the tray menu opens the window, quits, and switches "Start when I sign in" and "Open when a card is plugged in".
- **Settings, Desktop app**, mirroring the tray, with "Show the window at sign-in", folder pickers (Choose...) and **Other devices**: a switch, off by default, that lets a phone or another PC on the same network open AIM, with the addresses to type.
- **Notifications from the window**, and a bell that clears when a notification is clicked.
- **A right-click menu** in the window (Copy, Paste, Back, Reload, Copy link, Open in browser) and a top bar that stays at the top.
- **Quitting finishes the file AIM is copying**, however long that takes, with the file's progress and a **Quit now** button in the Stopping window; the installer waits for AIM to close and says so.
- **Change browser password and Sign out all browsers**, in the window's Settings, Account.
- **An app log**, `shell.log`, beside `aim.log`.
- **`AIM_PARENT_LINK`, a supervisor that a parent program can own**, and desktop switches of the server (for the app to set).
- **`corepack pnpm build:desktop`, `preflight:app`** and the Windows lane's install check, for contributors ([docs/testing.md](docs/testing.md)).
- **Every green build of `main` publishes a GitHub release** with notes, the installer and the zip attached, from `v1.19.27`.
- **The Docker image is published on GitHub** (`v1.19.29`). Every release of `main` publishes `ghcr.io/hotdog-studio/aim:<version>` and `:latest`, each one tag for Linux x64 and Linux arm64, so `docker pull ghcr.io/hotdog-studio/aim:1.19.29` works without building; the GitHub release's notes carry the pull. Nothing is published for an earlier version, and building from a clone still works ([docs/deploy.md](docs/deploy.md#the-two-images)).
- **A card's Exporters and Transforms can use the global list, pick some, or pick none** (`v1.19.28`). In a card's Rules each has a **Use the global list** switch; unticked, the boxes are the card's own list, and an empty own list means none: a card with no exporter ticked is not imported, and one with no transform ticked runs none.

### Changed

- **Code comments and test names give their reasons in plain words**, without internal reference numbers, and a test keeps those numbers out (`v1.19.30`); no change in behaviour.
- **One HEIC decoder on every system.** HEIC and HEIF pictures are decoded by the decoder built into AIM (no libheif program needed).
- **The same tool arguments on every system**, and a stop that leaves nothing behind: a killed supervisor ends its tools on Linux, and a process is told apart by its pid and start time.
- **rclone's service has a password of its own and a port that can move.**
- **A check that finds nothing leaves no job and no "0 files" notification.**
- **The poll and the rclone source count the time the PC was awake**, so a sleep is not a failed poll; a pulled camera cable gives plain words.
- **The desktop app is Windows only for now.** The Linux desktop app (an AppImage) and macOS come later. The Windows container image is gone: the Docker image is Linux (amd64 and arm64).
- **Next's image optimiser is off** (`/_next/image` answers 404).
- **Development and test packages were updated** after `pnpm audit` found advisories.

### Fixed

- A file could be moved out of a drop folder through a link (a symbolic link or junction). It is refused now; on Windows a drop folder AIM cannot write to is refused when you save it.
- **AIM starts on a PC that has nothing but Windows** (its two Microsoft runtime files ship beside it) **and on one where the system cannot name the Pictures folder.**
- **The app no longer asks Windows' firewall question at its first start.**
- **"Start when I sign in" holds** after an install with the box ticked, and an entry under AIM's name for another program reads as off.
- **A first start no longer logs a database error**, and `/api/health` answers 503 "starting" until the worker is ready.
- **The window reloads a page that crashed**, and a stop that arrives while the app reads its lock file no longer starts a server that nothing stops.
- **The config folder is made private by the account of AIM's own token** on Windows.
- The Forget history and Delete card buttons have a gap, and the window's scroll bar follows the theme.
- Smaller fixes in the app, the web and the tools; test and CI changes that no user runs are left out of this list.


## [1.18.x] - 2026-11-13

In 1.18, AIM runs natively on Windows 10 and 11 (x64) with Node 24: starting, importing and stopping (`v1.18.0`), card readers (`v1.18.1`), the real tools through one fetch command with the Immich CLI and a HEIC decoder inside AIM (`v1.18.2`), cameras (`v1.18.3`: a USB camera or phone on Windows and a network camera on any system, built and tested against stand-ins), and a final wave of fixes and checks (`v1.18.4`). There was no Windows service or installer in the 1.18 releases, no macOS or Windows on Arm, and video transforms encode in software on Windows.

### Added

- A native Windows run: `node start.mjs` in a build folder starts the worker and the web server directly on Node, and the web server listens on `127.0.0.1` unless `HOSTNAME` says
  otherwise (the image keeps `0.0.0.0`). The drop folder and browser uploads import, the rclone remote source starts and reports whether rclone is installed, and a Folder destination takes a root on a drive letter or a network share. The code paths for those are built, and tested on Windows with stand-ins; the real programs were run on Windows in a later wave , and **a real network share has not been tried by any test, gate or Jenkins run**: a root typed as `\\nas\share\photos` is handled by the path rules and tested as a string, and it is a by-hand check listed in `docs/testing.md`. `docs/deploy.md` has a Windows section (the folders and their privacy, the tools folder, start, stop, the firewall command for reaching AIM from other computers,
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
  listed while the helper is down). The real eject has not been tried on a card yet.
- (`v1.18.1`) Unmount ejects the volume on Windows: it closes AIM's reading and asks Windows to lock, dismount and eject that one volume (never the reader behind it). The card then reads "Ejected — safe to
  remove" and stays until it is put back or 24 hours have passed; if another program has a file open on it, or Windows or the helper refuses or does not answer, the row says why and the card is not marked
  safe. While an eject runs, a second Unmount, an Import or a Retry answers 409 "Unmount in progress". "Unmount when done" is off on a new Windows install, so a finished card reads "Imported" until you
  press Unmount; an install that exists keeps its value. A 1.18.0 Windows install stored the Linux `block` and `ptp` sources, which no longer exist there: remove them and add a Card reader. That install also keeps "Unmount when done" on, so it ejects finished cards by itself once a Card reader is added; turn it off in Settings to press Unmount yourself.
- (`v1.18.1`) The aim-helper has two commands, `volume.info` and `volume.eject`, and `AIM_HELPER_TRACE=1` makes it write every volume it opens and every control code it sends to standard error.
- (`v1.18.2`) `corepack pnpm tools:fetch` on Windows fetches ffmpeg 9.0.2, rclone 1.75.2, restic 0.19.1, dnglab 0.8.0, Hugin 2025.0.1 and, for the tests, ASC MHL 1.2 into `vendor\tools` of the clone: pinned in `scripts/tools-manifest.json`, the five programs downloaded over https from GitHub and
  SourceForge only (ASC MHL's wheels come from PyPI, hash-pinned), checked against a SHA-256 before anything is unpacked, unpacked only to the paths the manifest names, never overwriting a folder it did not make, with no change to `PATH` or the registry made by the command itself, and it never requests administrator rights (Hugin's installer unpacks without them) (`--only`, `--skip`, `--dry-run`, `--from=<folder>` and `--python`). Hugin has only an installer,
  so the command hands its hash-checked MSI to Windows' own installer in its copy-the-files mode, says first what that runs and that an installer's own steps run with your rights, and records when it did not unpack (Hugin's transforms then read "Not available on Windows"); ASC MHL goes into a private Python environment from hash-pinned wheels.
  `docs/deploy.md`, "Tools on Windows", has the table of what is downloaded (size, builder, licence; ffmpeg is a third-party GPL build), what the command does and does not do, where each program ends up and how to remove it all. AIM looks in its tools folder, then at what ships with AIM, then on `PATH`; `corepack pnpm build:app`
  copies the fetched programs into the build folder (`tools\win32-x64`; a big file is a hard link) and fails when the worker holds no Immich CLI, and `AIM_BUNDLED_TOOLS_DIR` names another folder of such programs. Settings, Tools shows them as "Included with AIM", and a missing one says to run the command.
- (`v1.18.2`) `corepack pnpm preflight:lane:native`, in `preflight` on Windows and a one-line no-op elsewhere: it asks each of the 17 programs of the real-tool lane that Windows uses (19 on Linux) for its version the way AIM finds it (the worker's resolver, a
  30 second bound each), stops with one message naming every program that is missing or wrong and the command that fetches them, and only then runs the 20 real-tool suites and checks their skips; the only skips it allows are
  the lane's own (cases that need real camera files) and `WINDOWS_ALLOWED_SKIPS` (what cannot exist on Windows, each with its reason: one ASC MHL case, one restic case and the HEIC cases that need libheif's programs). `node scripts\assert-lane-tools.mjs --host` is the program check alone.
  It ended green: 876 cases ran and 41 were skipped on purpose, all on those lists. The suites started programs by a bare name or a fixed Linux path in places; they now find every program the way AIM does.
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

- (`v1.18.2`) Every release builds and publishes three images of the same commit: Linux x64 (`:<version>`, `:<sha8>` and on `main` `:latest`), Linux arm64 (`:<version>-arm64`) and a Windows container (`:<version>-win`), each started once before the release's git tag as a check that `/api/health` answers with the build's version and that the programs the image ships start. A platform that fails the check stops the release before any version number is used, and the Jenkins global `AIM_PLATFORM_IMAGES=off` makes a release linux/amd64 only. The Windows image was removed again in `v1.19.0`.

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
- (`v1.18.4`) A USB camera or phone on Windows with **no `DCIM` folder on any storage** is read whole, as on Linux (decided): every storage is listed and "Only camera folders" decides what is imported, so a Sony in MTP mode, whose card has date folders, now imports over Camera (USB); a device with a `DCIM` on some storage lists only the storages that have one, as before. A device that shows no storage at all reads busy (a locked phone and a camera with no card look alike to AIM, and busy is what makes it look again), and the log says `wpd: <model>: The device shows no storage: it is locked, has no card, or is in use by another program`; storages with nothing to list log `wpd: <model> shows N storages and no file on them: nothing to import from it`. A phone with no `DCIM` is walked file by file, which takes minutes on a large phone. Nothing has run against a real device.
- (`v1.18.4`) A file copied from a USB or network camera now carries the camera's wall clock in the worker's time zone: before, through those two sources the date folder, the file name and the destination's "Date modified" could be shifted by the PC's UTC offset (through `gphoto2` they were right). The record AIM keeps of what it imported is untouched, so nothing already imported is imported again. A wall clock the zone skips (02:30 where the clocks go from 02:00 to 03:00) is shown an hour later and one it shows twice gets its first instant.
- (`v1.18.4`) **Delete card** on a network camera now makes the camera a stranger again at once: the next connection of the running worker presents a new pairing number (before, only a restart did). **Forget history** still keeps it. A store that is busy for a moment never fails a connection that works.
- (`v1.18.4`) A Windows eject that does not answer in 15 seconds reads "Windows did not finish ejecting this card in time. Try again in a moment." (not "another program is using it"); a second Unmount of that card answers 409 "The last eject of this card has not answered yet. Try again in a moment." until the first one settles (at most 30 seconds, and not past the card's unplug); a card that will not release inside an Unmount answers 409 "The card could not be released in time. Try again in a moment." and ejects nothing; a job that finishes while an eject has not answered no longer says "Safe to remove". An ejected row whose source was removed from the settings goes at the next poll. Nothing was ejected to see these.
- (`v1.18.4`) **Forget history** and **Delete card** answer the number the Cards page shows (one count of a card's files, made before the instance rows go, so a file whose index row is gone and whose instance row stays counts once); the two used to count differently.
- (`v1.18.4`) The job log says `1 file recognised by content after a clock or time-zone change` for one file (it said "1 files").
- (`v1.18.4`) The rclone destination with Sidecars on: a sidecar whose name a clip of the same job has taken (a photo's voice memo `IMG_0001.WAV` beside a standalone `IMG_0001.WAV` from another folder) is left out with the info line `... is the name of a file of this job` (an essential sidecar takes the next `_n`), and the clip never takes a name a sidecar holds, so rclone never writes two files of one job to one name. Folder destinations are unchanged.
- (`v1.18.4`) On Windows a second start no longer trusts a process id after a Fast Startup shut-down: the running AIM listens on a named pipe (`\\.\pipe\aim-lock-<token>`) and its lock file says `"proof": "pipe"`; a start asks the holder, and "nobody answers" means the lock is taken over. A lock with no proof (an older AIM) keeps the old rules and the advice to delete `aim.lock`. On every system a start that holds the lock sweeps stale lock files (`aim.lock.*.tmp`, `aim.lock.stale.*`) older than a minute. Limit: another local account can listen on that pipe name after AIM has ended and make a start exit 3 until you delete `aim.lock` and end that account's process; Node cannot set the pipe's access list.
- (`v1.18.4`) On Windows a tool that is stopped or cancelled is ended through its own handle and only the processes AIM can prove are its descendants (a process that began before the one it names as its parent is a stranger and is left), with no `taskkill /T`; the supervisor and the native check end their trees by the same rule. A process list that cannot be read ends the tool alone and says so in the job log ("what it started may be left running"); a tool the list does not match has nothing below it ended, and a process whose creation time cannot be read is never ended and is named ("Left running, because the creation time ... could not be read ...: pid (name)"); these notes reach the job log of a transform, a hook or a restic backup and the worker's log on every other path. On Linux (v1.18.4 and later) a process id is signalled at the hard stop only while it is still under the parent it had or under pid 1, so a process id that a stranger took during the two seconds of grace is left alone; the price was that on a native Linux run under `systemd --user` (not the image, not macOS) an orphan adopted by that subreaper was no longer signalled, where the whole first snapshot was before (`v1.19.0` identifies a process by its pid and its start time where `/proc` exists, and ends it; the limit holds only where there is none).
- (`v1.18.4`) A script hook on Windows also keeps `SYSTEMROOT`, `APPDATA`, `LOCALAPPDATA`, `COMSPEC` and `PATHEXT`; a `PATH` entry that is not an absolute path is never searched for a program.
- (`v1.18.4`) The Windows image keeps polling for card readers and cameras, and a drive that has not answered a stat is reported once, when the next poll finds it still open, instead of 26 start-up lines.
- (`v1.18.4`) A release build still fails after 10 minutes when the Windows agent has not started its stage, busy or offline; the stage now says "the stage was stopped before it got a node" when it never got one, prints no poll lines, and a user abort stays an abort. A new stage, `Platform agents ready`, checks both agents and both images before the tag, so a missing agent stops the release before a version number is used; a push that fails is tried once more after 30 seconds, and a release whose tag exists but whose image was not pushed says `RELEASE vN IS INCOMPLETE ...` with the repair (run the build again on the same commit). The disk the Windows base check asks for is 30 GB (26 for the second candidate), a pull is bounded at 150 minutes with a retry floor of 75, and the stage's bound is 420 minutes; the Sonar analyzer prints its heap use.
- (`v1.18.4`) The image start checks load `libheif-js` and find the Immich CLI as required modules, the arm64 check warns when the worker holds a package the lockfile does not list, and a start check that passed also stops the container with `docker stop -t 60` and logs how it ended; `build:app` fails when the built HEIC decoder (`heif-wasm-child.mjs`, libheif's `.wasm`) is missing and the native check runs the built decoder on a committed picture.
- (`v1.18.4`) Additive API and protocol: `GET /api/rclone/remotes` can answer 503 `{ error }` with rclone's own words when rclone could not start or list (addresses carry no credentials, at most 500 characters), where Settings said "Could not load the choices: Internal error"; the device helper's `wpd.files` reply carries `storageCount` and `whole`. The web: the Files list and its pager stay on screen while the next page loads (the keyboard focus stays on Next), a link `#file-<rowid>` opened with the job page loads the page that holds the row and scrolls to it, the Tools hint says the list is as the page loaded, "Unmount when done" says "(on Windows, eject it)", an ejected card keeps the keyboard focus and says "<name> was ejected: safe to remove", and a Restic destination with a local repository is no longer told it needs rclone.
- (`v1.18.5`) **A Windows container's `docker stop` ends AIM cleanly.** The Windows image started AIM through `aim-helper.exe entry`, which turns the console and session-end events Windows sends a container into the supervisor's orderly stop (the worker's grace, then `start: stopped, exit 0`); the image raised Windows' wait to 120 seconds, so the container was stopped with `docker stop -t 90`. The Windows image was removed in `v1.19.0`; the desktop app uses the same stop path.
- (`v1.18.5`) **A faster build.** The arm64 and Windows images are built only on `main`, or on a branch build that asks for them (the boolean build parameter `BUILD_PLATFORM_IMAGES`, default false); a release of a sprint branch is the linux/amd64 image only. On `main` the platform images are built beside the tests and pushed only after the quality gate and the tag. A platform failure fails the build when the controller's stages end, so the tests' reports still publish, before the tag. Clean-up is one short attempt per agent.
- (`v1.18.5`) Next.js is 16.4.5 (was 16.4.3) for the advisory GHSA-mfr8-8qww-v76h (moderate; Next.js 16.3.0 to 16.4.4; information disclosure across root params when a `'use cache'` function is called through `unstable_cache()`): `next build` refused to run on 16.4.3 once the advisory was published. AIM uses neither feature; the lockfile changed for `next` and `@next/*` only, and the third-party notices were regenerated.

## [1.17.4] - 2026-11-12

The last release of 1.17, tag `v1.17.4`; the rest of 1.17 is under [1.17.x].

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

1.17, hardening across the whole project. The tags are `v1.17.0`, `v1.17.1`, `v1.17.2` and `v1.17.3`; the last release is `v1.17.4`, above.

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
- `corepack pnpm test:scripts` checks that no component test counts `/api/state` requests without holding them.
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

1.16 (`v1.16.0` to `v1.16.3`), clean-up and quality.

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

1.15 (`v1.15.0` to `v1.15.4`), built-in exporters.

### Added

- The Manifest exporter (the job's manifest as JSON or CSV), and the Webhook (job manifest) and Script exporters.
- The Media server exporter for Jellyfin, Emby and Plex, which asks the server to rescan.
- The Restic exporter: one snapshot per job into a restic repository.
- A Retry exports every merged member's original; a stored rclone card id migrates from `-` to `~` (migration 0010).

### Fixed

- `NODE_USE_ENV_PROXY` and `REQUESTS_CA_BUNDLE` reach the scripts the Script exporter runs, and the proxy note says to exempt loopback in `NO_PROXY`.

## [1.14.x] - 2026-11-08

1.14 (`v1.14.0` to `v1.14.9`), built-in transforms.

### Added

- Ten built-in transforms: video proxy and compatible MP4, HEIC/HEIF to JPEG, RAW and MPO to JPEG, share copy, metadata stamp, DNG
  conversion, timelapse, HDR merge, panorama and focus stacking.
- A transform can return sidecars and work on a group of files.
- A file whose content is identical to one already imported from the same camera body (a dual-slot camera's mirror) is skipped as a duplicate.
- The generated fixture cards rebuild themselves when their definition changes.

## [1.13.x] - 2026-11-07

1.13 (`v1.13.0` to `v1.13.2`), sources as plugins and pro devices.

### Added

- Sources are a plugin kind with declared capabilities; an rclone remote can be a source.
- Network cameras over PTP/IP, and an FTP push from cameras through a companion container.
- Audio recorders as a third media kind, and pro camera sidecars and camera-made proxies that travel with their clips.
- A card-mirror layout that offloads a card's whole tree, and ASC MHL proof-of-copy manifests for Folder destinations.
- Pro video, RAW, 3DS and HEIF types import by default (a stored old default list migrates on load).
- Sprint branches release `1.<sprint>.<patch>` builds.

## [1.12.x] - 2026-11-07

1.12 (`v1.12.0`), notifications in the web app.

### Added

- A bell with an unread count, toasts and a red dot on the browser tab, and a Notifications page that keeps finished imports, problems and system
  errors, with or without a push notifier (migration 0005).

## [1.11.x] - 2026-11-06

1.11 (`v1.11.0`), the drop folder.

### Added

- A drop folder source: each folder in a watched folder is a card, imported in place once it has stopped changing, with its settings, rows
  on the Dashboard and Cards, and a record of what it last imported (migration 0004).

## [1.10.x] - 2026-11-05

1.10 (`v1.10.0` and `v1.10.1`), browser upload.

### Added

- Upload photos from the browser: files are hashed in the page, checked against what AIM has, sent in chunks and imported through the same pipeline.
- An empty `AIM_USERNAME` turns the login off, like `AIM_AUTH=off`.

## [1.9.x] - 2026-11-04

1.9 (`v1.9.0` and `v1.9.1`), hardening from an audit of the design decisions made so far.

### Added

- A System, Light and Dark theme toggle, and the site icon.
- A per-exporter import index: an exporter added later receives the files already imported.

### Changed

- Four exiftool processes read dates concurrently.

### Fixed

- An interrupted job ends with one terminal event and one problem notification; a camera retry downloads the retried files' sidecars; a busy camera
  listing backs off; Retry follows the retryable count; a card read error stays retryable.

## [1.8.x] - 2026-11-04

1.8 (`v1.8.0`), end-to-end tests, nightly lanes and hardening.

### Added

- Cypress end-to-end flows against the built image, an axe and keyboard accessibility suite with a visual review, and a coverage gate on the web's server code.
- A nightly job with an import into a real Immich server and a card plugged in as a loop device.
- The loop-device suite on exFAT, FAT32 and NTFS images; the README, plugin guide and testing guide.

## [1.7.x] - 2026-10-30

1.7 (`v1.7.0`), PTP cameras and the container.

### Added

- Cameras and phones in PTP/MTP mode import through `gphoto2`.
- The production Docker image, started by a supervisor that runs the worker and the web app together.

## [1.6.x] - 2026-10-29

1.6 (`v1.6.0`), thumbnails, per-card rules and transforms.

### Added

- Low-resolution WebP thumbnails for imported files, shown on the job page.
- Per-card rules, honoured by the device manager and the importer.
- The transform stage, with drop-in transformers.

## [1.5.x] - 2026-10-29

1.5 (`v1.5.0`), Immich, rclone and notifications.

### Added

- The Immich exporter (SHA-1 dedupe, albums, a version check) and an Immich CLI fallback; the rclone exporter over its remote-control API.
- ntfy, Gotify and webhook notifiers, with a queue that retries.
- Periodic Immich and disk health checks.

## [1.4.x] - 2026-10-29

1.4 (`v1.4.0`), the four screens.

### Added

- The Dashboard, Jobs, job detail, Cards and Settings pages, with schema-driven forms and a layout editor with a live preview; the login and setup pages.

## [1.3.x] - 2026-10-28

1.3 (`v1.3.0`), the secured API over the shared database.

### Added

- The Next.js app: argon2 passwords, hashed sessions, CSRF tokens and login rate limiting, the catalogue read from SQLite, commands forwarded to the
  worker, and the worker's event stream relayed to the browser.

## [1.2.x] - 2026-10-28

1.2 (`v1.2.0`), Folder import end to end.

### Added

- The import pipeline with its inventory, the dedupe index and per-exporter results; the Folder exporter with verified copies, collisions and sidecars.
- Streaming copies hashed with XXH3-128 and SHA-1, a job queue with per-card and global limits, Retry for failed files, Cancel, and a graceful shutdown.
- The plugin registry with drop-in loading.

## [1.1.x] - 2026-10-26

1.1 (`v1.1.0`), detect, mount and scan.

### Added

- The worker: card detection with `lsblk`, read-only mounts, fake devices from a folder, the scan and file classification, capture dates through
  exiftool with a clock offset, a loopback API and the event stream.

## [1.0.x] - 2026-10-25

1.0 (`v1.0.0`), the core that compiles and tests.

### Added

- The monorepo, the shared core package (the SQLite schema and migrations, settings schemas with secret masking, the layout engine, the plugin and
  event contracts), and the Jenkins and SonarQube pipeline.

[Unreleased]: https://github.com/hotdog-Studio/aim/compare/v1.20.11...HEAD
[1.20.x]: https://github.com/hotdog-Studio/aim/compare/v1.19.30...v1.20.11
[1.19.x]: https://github.com/hotdog-Studio/aim/compare/v1.18.6...v1.19.30
[1.18.x]: https://github.com/hotdog-Studio/aim/compare/v1.17.4...v1.18.6
[1.17.x]: https://github.com/hotdog-Studio/aim/compare/v1.16.3...v1.17.4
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
