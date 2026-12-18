# AIM: Automatic Import Machine

AIM imports photos, videos and audio-recorder takes from memory cards and cameras as soon as you plug them into a home
server. It copies every new file to the destinations you choose (a folder or NAS share, Immich, or
any rclone remote), sorted into dated folders, and remembers what each destination has, so a card
plugged in again copies nothing twice and a destination you add later still gets the earlier files.
It runs as one Docker container on a Linux host, as a desktop app on Windows ([Install the app](#install-the-app-windows): the installer and the zip are attached to each release on the repository's GitHub Releases page, from the first release of `main` after Sprint 19; the owner tested the installers of `v1.19.24` and `v1.19.25` by hand on Windows 11), or natively on Windows from a clone ([Quick start on Windows](#quick-start-on-windows):
card readers and cameras are built there; the owner has tried the desktop app by hand on Windows 11 with a card in a USB card reader, a Sony camera over USB and an Android phone's upload through the browser, and has not tried a phone over USB or a network camera, nor Windows 10), and its web UI shows each import live, keeps a catalogue of past
imports and holds the settings. A bell in the top bar counts what needs a look, and a Notifications
page keeps a history of finished imports, problems and system errors, with or without a push
notifier.

## Install the app (Windows)

On Windows 10 or 11 (x64) AIM is also an app: a window that is already signed in, with AIM's own Node and the programs its features start inside it, so a fresh PC needs no Docker, no Node and no download. It installs for your account only and asks for no administrator rights. **Where it stands.** The installer and the zip of `v1.19.24` are on its Jenkins build page (build 59, a platform build of the commit that build 58 released; plain builds make no installer), and that installer is the wizard. The installer and the zip of `v1.19.17` (build 43) were the newest before it, and that installer was the one-click one. `v1.19.18` (released by a plain build, which makes no installer; its three platform builds failed before they archived one) changes the installer into a short wizard and adds a "Desktop app" pane to Settings, and `v1.19.19` (released by a plain build; its platform build made the wizard installer and archived none, because the lane's install check stopped at the wizard's first page) and `v1.19.20` (released by a plain build; its platform build, 51, drove the whole wizard on the Windows agent for the first time, recorded two problems that, by a reading of Electron's sources, come from the app not recognising the start entry the installer writes, and archived nothing) change nothing in the app: they fix the Windows lane that builds and tries the wizard installer. `v1.19.21` (released by a plain build; its platform build, 53, archived nothing, because the check's upgrade failed before the installer's first page) fixes the cause the sources show for them, how the app reads its "Start when I sign in" entry, and build 53 showed on the agent that the fix holds on a new install (the entry kept and the setting stored; a script, no person). `v1.19.22` (released by a plain build; its platform build, 55, archived nothing, because the lane's `test:scripts` failed after the install check had passed whole for the first time, the new install, the upgrade and the uninstall, by a script and no person) stops a first start from logging a database error (by tests only, not read in the app) and makes the lane's check wait for each installer's process. `v1.19.23` (released by a plain build; its platform build, 57, archived nothing, because the app's smoke called a restart red that, by the controller's reading, was correct, before the install check began) changes nothing in the app: it fixes three tests of the lane's clean-up that failed inside a Jenkins step. `v1.19.24` (released by a plain build, 58) changes nothing in the app either: it changes the app smoke's kill run, which, by the controller's reading, called a correct restart red in build 57, so that it decides from the worker's own refusal line and accepts a moved port that `desktop.json` records. Its platform build, 59, passed whole (the app smoke, the install check with a new install, an upgrade and an uninstall, and the Windows tests) and made the first installer that is a wizard to reach a build page. The owner installed it on the development PC and tested it by hand from 2026-12-09 to 2026-12-17 ([what the test showed](docs/testing.md#what-the-owners-test-of-11924-showed-and-the-re-check-list-for-11925)); some checks were not made. `v1.19.25` (written here, not released yet) is what that test found and decided: quitting finishes the file AIM is copying, however long that takes, with a **Quit now** button in the Stopping window; a check that finds nothing leaves no job; notifications are read when you see them; a right-click menu; a top bar that stays; and a sleep or a pulled camera cable no longer reads as a failure. None of that has run on Windows yet. What `v1.19.17` to `v1.19.25` change is in [CHANGELOG.md](CHANGELOG.md). Read what follows as what the app is built to do, and what a script has shown of it: [testing.md](docs/testing.md#what-the-desktop-app-has-and-has-not-been-shown) says which is which, and [the lane's builds](docs/testing.md#the-windows-app-lane) are where the build-by-build history is kept.

- **Two files.** `AIM-<version>-win-x64-setup.exe` is the installer, for your account only and with no administrator prompt, into `%LOCALAPPDATA%\Programs\AIM`, with a Start menu entry. Up to `v1.19.17` it is one click with no questions. From `v1.19.18` (made and unit-tested; the installer was built by a platform build and refused an `/allusers` start, and has not been installed by anyone) it is a short wizard with no folder to choose: a page "Choose what AIM installs" that lists every program with its version, what it is for, its licence and who built it, and lets you untick the optional tools (ffmpeg, rclone, restic, dnglab, Hugin; a tool left out is shown as unavailable in Settings, and running the installer again with it ticked adds it back), and an optional **Desktop shortcut**, then a progress page that names each step and each tool it installs, then a Finish page with **Run AIM** and **Start when I sign in**. `AIM-<version>-win-x64.zip` is the same app as a folder: unzip it anywhere you can write and run `AIM.exe`. **Where to get them:** every release of `main` publishes both on the repository's **GitHub Releases** page ("AIM <version>"), with a `SHA256SUMS` file to check them against (`Get-FileHash .\AIM-<version>-win-x64-setup.exe`), from the first release of `main` after Sprint 19 ([docs/versioning.md](docs/versioning.md)). Releases of a sprint branch do not publish them; their CI build keeps them as build artifacts.
- **Unsigned.** The files carry no signature (a certificate is a later decision), so Windows shows "Windows protected your PC": choose **More info**, then **Run anyway**. **Where Windows 11's Smart App Control is on, an unsigned app is blocked and there is no way past it**; the app cannot run on such a PC.
- **What starts.** When the installer ends, AIM starts and a window opens, signed in by itself, with no sign-in page. The first start takes a little longer (up to three minutes before it calls it a failure). **Closing the window hides it and AIM keeps running** (from `v1.19.5`, wave 3, released 2026-11-25; `v1.19.1` to `v1.19.4` stop AIM when the window closes): imports go on, and the first time a notification says so. The **tray icon** (the notification area, maybe behind `^`) has a menu: Open AIM, what AIM is doing, **Start when I sign in**, **Show the window at sign-in** (from `v1.19.18`; greyed while the first is off), **Open when a card is plugged in**, Other devices…, Open the log folder and **Quit AIM**. From `v1.19.18` the window's Settings has a **Desktop app** pane (only in the app's window, first on the page) that mirrors every setting of the tray menu, each switch in step with the tray both ways: the three switches above, Other devices and a button **Open the log folder**. Quit asks first while an import runs; since `v1.19.25` it then finishes the file being copied, however long that takes while AIM is sending it (it was up to half a minute, and then the copy was cancelled), and says so in the Stopping window, which names the file and has a **Quit now** button that stops at once and copies the file again next time. A card whose last file lands under the stop is done, not failed. With no file being sent for 30 seconds, AIM ends the stop itself; an app that was killed gives the file 30 seconds and then stops. While AIM finishes a file the window's close button does nothing. A second launch shows the first window; while AIM is finishing a file, a launch raises the Stopping window and ends by itself. Otherwise, since `v1.19.13`, a launch made while an AIM is still closing (killed, crashed, or showing "Stopping AIM…") shows a box **AIM is still closing** and starts by itself when the old AIM has gone, for up to 90 seconds (before it, such a launch ended silently), and an AIM older than `v1.19.13` should be quit before updating. A Windows shut-down or sign-out during a copy gets no orderly stop (a known limit): quit AIM first. While the window is hidden or behind, finished imports and problems show as Windows notifications, and a card plugged in brings the window forward. A start right after a crash waits for the old run to finish stopping and then goes on by itself.
- **Where the pictures go.** The default import folder is `Pictures\AIM` in your user folder, or `C:\Users\<you>\AIM` when your Pictures folder is inside OneDrive (OneDrive would upload your raw photos and video and replace them with online-only placeholders); Settings says so under the Root field of a Folder or Media server destination, and you can still choose any folder, with a **Choose…** button that opens Windows' own folder dialog. AIM's database, settings and log are in `%LOCALAPPDATA%\AIM`.
- **A browser on the same PC** (`http://127.0.0.1:8000`) signs in with a password you set in the app: Settings, Account, Browser sign-in (from `v1.19.17` the same place has **Change browser password**, which asks for no old password, and **Sign out all browsers**). **Other devices** (a phone, another PC on your network) can open AIM when you switch on Settings, Desktop app, Other devices (from `v1.19.5`; it sat at Settings, Other devices before `v1.19.18`; off by default, asked first, plain http on a private network only, Windows may ask about its firewall); they sign in with that browser sign-in.
- **Upgrading and removing.** Run the newer installer over the old one: it asks a running AIM to quit in order and waits (since `v1.19.25` for as long as a file being copied needs, and the installer says "setup waits"; the first upgrade from `v1.19.24` asks the old program, which still cuts a copy short). Uninstalling leaves your data. Both are in [The desktop app](docs/deploy.md#the-desktop-app), with the folders, the ports (another program on AIM's port is named and never ended, unless it is a leftover AIM of your own), what each start-up message means, two Windows accounts on one PC, how to move a `v1.18` native install's settings into the app, and how to build the app from a clone.
- **Linux.** There is no Linux desktop app: the desktop app is Windows-only (D144, `v1.19.17`), and the Linux desktop build and its code were removed. The Linux desktop app is to come back as an AppImage in the sprint after this one. **On Linux, run the server image today** ([deploy.md](docs/deploy.md), or the Quick start below). macOS waits until its owner has a Mac.

## Quick start

**Try it without hardware.** `node scripts/demo.mjs up` starts AIM with a stand-in card reader, a fake camera, drop folders and fake
destination servers, from a checkout with Docker and Node 24; see [the demo](docs/demo.md).

You need a Linux host with Docker Engine and Docker Compose v2, and a card reader or a camera on its
USB ports. AIM mounts cards itself, so the container runs privileged and uses the host's `/dev`.
Docker Desktop on macOS or Windows cannot hand USB cards to it.

```sh
git clone https://github.com/hotdog-Studio/aim.git
cd aim
```

Before the first start, edit `docker-compose.yml`:

- `TZ`: your time zone, such as `Europe/London`.
- `/srv/photos/inbox`: the host folder that receives the imports (`/import` in the container).
- `~/.config/rclone`: the host folder that holds your `rclone.conf`. Delete the line if you do not use
  rclone.
- `/srv/photos/drop`: optional, a folder that Syncthing, an SMB share, rsync or a script fills, which
  AIM imports from. Uncomment its line and `AIM_DROP_DIR` together; a script can touch `.aim-ready` in a
  finished folder to skip the settle wait; a Drop folder source can move or delete the files it has
  imported (After import), which needs the `:ro` taken off; see [Drop folder](docs/operations.md#drop-folder).
- the commented `ftp` service: optional, an FTP server for cameras that push their pictures over
  FTP into the drop folder; see [FTP push from cameras](docs/deploy.md#ftp-push-from-cameras).

The file as it ships, without its header comment and the commented-out hardened variant:

```yaml
services:
  aim:
    build: .
    container_name: aim
    privileged: true # required for mount; the hardened alternative is below
    restart: unless-stopped
    # A stop lets a running import finish the file it is copying, however long that takes; Docker's 10 s default would SIGKILL it first.
    # Docker still kills after this, so a stuck worker is ended.
    stop_grace_period: 10m
    ports: ["8090:8000"]
    environment:
      - TZ=Europe/London
      # Optional: the login, created or refreshed on every start. Leave the line out to use /setup;
      # empty, as shipped, turns the login off. Set a name and AIM_PASSWORD to keep it on.
      - AIM_USERNAME=
      # - AIM_PASSWORD=change-me
      # - AIM_DROP_DIR=/drop # optional: import from the drop folder below
    volumes:
      - ./config:/config # database, settings, worker token, plugins
      - ~/.config/rclone:/config/rclone # your existing rclone.conf
      - /srv/photos/inbox:/import # copy destination
      - /dev:/dev # hot-plugged devices appear
      - /run/udev:/run/udev:ro # lets lsblk read labels/UUIDs
      # - /srv/photos/drop:/drop:ro # optional drop folder: Syncthing, SMB, rsync or scripts write here
      #   keep :ro unless a Drop folder source's "After import" is move or delete: those write into it (docs/deploy.md)

  # Optional: an FTP server for cameras that push over FTP (docs/deploy.md, "FTP push from cameras").
  # A camera logs in as its own user and lands in that user's folder, /home/ftpusers/<camera>, which
  # is /drop/<camera> in AIM: add a Drop folder source on /drop that "keeps receiving files" in
  # Settings, and leave AIM_DROP_DIR unset. Uncomment this service and the /drop line above together.
  # The image makes each user's home itself, owned by uid 1000 (ftpuser) with files 644: the host
  # folder only has to exist, and AIM (root in its container) reads it. FTP_USER_UID/FTP_USER_GID
  # change the owner (docs/deploy.md, "Folder ownership").
  # ftp:
  #   image: stilliard/pure-ftpd:bookworm-1.0.50@sha256:f819c178fddc6720630f4638468e1cef8fb86e710e72a3deb3376ce1283c0e9e
  #   container_name: aim-ftp
  #   restart: unless-stopped
  #   ports:
  #     - "21:21"
  #     - "30000-30009:30000-30009" # passive data connections, FTP_PASSIVE_PORTS below
  #   environment:
  #     PUBLICHOST: 192.168.1.20 # this host's address as the cameras reach it
  #     FTP_USER_NAME: cam1
  #     FTP_USER_PASS: change-me
  #     FTP_USER_HOME: /home/ftpusers/cam1
  #     FTP_PASSIVE_PORTS: 30000:30009
  #     # FTPS (cameras need the certificate loaded, docs/deploy.md): uncomment these four
  #     # ADDED_FLAGS: --tls=1
  #     # TLS_CN: aim.lan
  #     # TLS_ORG: AIM
  #     # TLS_C: GB
  #   volumes:
  #     - /srv/photos/drop:/home/ftpusers # the folder AIM mounts at /drop (read-only unless After import moves or deletes)
  #     # - ./ftp-tls:/etc/ssl/private # keeps the FTPS certificate across restarts
```

Then build and start it:

```sh
docker compose up -d --build
```

The first build takes several minutes. Open `http://<host>:8090`. Once the worker has set up its
database, `docker compose ps` shows the container as `healthy` and `http://<host>:8090/api/health`
answers `{"status":"ok", …}`. To update, `git pull` and run the same command again.

A release of `main` is written to build a Linux arm64 image (`:<version>-arm64`) beside the Linux x64 one (`:<version>`, unchanged); a release of a sprint branch is the Linux x64 image only, unless the build asked for the arm64 one (the build parameter `BUILD_PLATFORMS`, D100, `v1.18.5`; it was called `BUILD_PLATFORM_IMAGES` until `v1.19.0`); since `v1.19.1` the same parameter also asks for the Windows app's installer and zip ([Install the app](#install-the-app-windows)). The build starts the arm64 image once (its start check, with the sign-in, passed after 4 seconds on Jenkins builds 8 (`v1.18.2`), 10, 11 and 13; each figure is one measurement on one agent), and nobody is recorded as having run the pushed image beyond that check. There are two images: the Windows container image of `v1.18.2` to `v1.18.6` is gone (design §6.11), so on Windows AIM runs natively, and the Docker image, on Docker Desktop, is the Linux one. See [Deploying](docs/deploy.md#the-two-images).

- `./config`, beside the compose file, holds the database, the settings and the drop-in plugins.
  Back it up and keep it across rebuilds.
- Keep the `/run/udev` line. Without it `lsblk` cannot read a card's label, UUID or filesystem, and a
  card formatted without a partition table, with the filesystem on the whole device as some cameras
  write it, is not seen at all.
- Docker creates a missing host folder as an empty one owned by root. The container runs as root, so
  the files it copies to the host are owned by root too.
- `stop_grace_period: 10m` lets a running import finish the file it is copying when the container
  stops: AIM waits for that file with no time limit of its own, and Docker kills the container only
  when this period is over. Keep it in a compose file of your own.

## Quick start on Windows

AIM also runs natively on Windows 10 or 11 (x64), directly on Node, with no Docker. Windows support arrived in five releases (`v1.18.0` to `v1.18.4`, the last a final fix wave written before its build), and
it has limits you should know before you start:

- **What this release delivers.** AIM starts, imports from a card reader (a USB card reader or stick that Windows mounts, read in place, with Unmount ejecting it), from a USB camera or phone, from a network camera, from a drop folder and a browser upload, starts the rclone remote source and says whether
  rclone is installed, takes a folder on a drive letter or a network share as a destination root, says in Settings which of the programs it can
  use are missing, and stops cleanly. The code paths for those are built, and tested on Windows with stand-ins. The programs that transforms and destinations start were run on the development PC, a Windows 11 machine, by the real-tool tests, against the builds the fetch command below downloads (ffmpeg 9.0.2, rclone 1.75.2, restic 0.19.1, dnglab 0.8.0, Hugin 2025.0.1, ASC MHL 1.2); no other build is promised, and a real network share has not been tried. The Docker image on Docker Desktop stays a second way to run it, for the same network sources.
- **The card reader has been tried on one card.** It is tested with a fake Windows helper, and the owner imported a micro SD card (exFAT) in a USB reader on Windows 11 with the desktop app (20 of 20 files), where Unmount refused while a file was held and then ejected the card ([what the owner's test showed](docs/testing.md#what-the-owners-test-of-11924-showed-and-the-re-check-list-for-11925)); other readers and cards, and Windows 10, are not tried. If a row says Windows would not let AIM eject a card, eject it in Windows.
- **The cameras are tried on one camera.** A camera or phone in PTP/MTP (file transfer) mode over USB is read through Windows Portable Devices by `aim-helper.exe`, and a network camera by address over PTP/IP; neither needs a program installed and both only read. They are tested with a fake helper and a camera stand-in written from the protocol, and **tried by hand on Windows 11: a Sony ZV-E10 over USB (an import that finished), and an Android phone's upload through the browser; not tried: a phone over USB (MTP) and a network camera**
  (owner's checks in [docs/testing.md](docs/testing.md#checks-only-the-owner-can-make)); USB is the supported way for every maker, and Sony and the current Nikon Z are recorded as not supported over the network. See [Cameras in PTP/MTP mode](#cameras-in-ptpmtp-mode).
- **The programs.** Transforms and some destinations start programs of other projects (ffmpeg, rclone, restic and the rest). On Windows one command fetches them, pinned and hash-checked, into the clone: `corepack pnpm tools:fetch` (it changes no `PATH` and never asks for administrator rights; whether Windows lets Hugin's installer unpack without them is known only for the development PC); what it downloads, what it does and does not do, and where each program ends up are in [docs/deploy.md](docs/deploy.md#tools-on-windows). Without them AIM still starts, and Settings, Tools says which
  program each feature is missing. The Immich CLI ships inside AIM, and HEIC photos are decoded by AIM itself, on every system (no libheif program is needed). The Windows desktop app carries its tools and its own Node, so a fresh machine needs nothing else ([Install the app](#install-the-app-windows); `v1.19.6` gives Hugin and dnglab the Microsoft runtime files they need, shown by build 16's fetch on the Jenkins agent and not on any other PC); there is no Linux desktop app, D144.
- **Not offered.** A Windows service, macOS, Windows on Arm. An installer exists only as the desktop app's ([Install the app](#install-the-app-windows)), published on GitHub Releases. There is no Windows container image any more (`v1.18.2` to `v1.18.6` built one; design §6.11 removed it): the desktop app, or a native run from a clone, is the way to run AIM on Windows; the Linux image on Docker Desktop is a second option for network sources. Video transforms encode in software
  on Windows.

1. Install Node 24.2 or later (64-bit), so that `node` runs in a console.
2. Build AIM's folder from a clone, in a normal console (no administrator rights): `corepack pnpm install`, then `corepack pnpm build:app` (Corepack may ask
   once whether to download pnpm: answer yes). The result, `dist\aim\`, holds
   `start.mjs` beside `worker`, `web` and `helper` ([docs/deploy.md](docs/deploy.md#build-the-folder-from-a-clone) has the details).
   To have the programs that transforms and some destinations need (ffmpeg, rclone, restic and the rest), run `corepack pnpm tools:fetch` first (about 212 MB to download): `build:app` then copies what was fetched into the folder.
3. Run `node dist\aim\start.mjs` (or `node start.mjs` in the folder). The first start creates the config folder `%ProgramData%\AIM`, which only your
   account, SYSTEM and Administrators can open (it holds the worker token and the database), and the import folder `C:\AIM\import`.
4. Open `http://127.0.0.1:8000`. A native run answers on this PC only; [docs/deploy.md](docs/deploy.md#reaching-aim-from-other-computers)
   says how to open it to your network.
5. To stop AIM, press Ctrl+C in its console (a running import finishes the file it is copying first, however long that takes; before `v1.19.25` it had up to 30 seconds), or
   run `node dist\aim\start.mjs stop` from another console (in the build folder, `node start.mjs stop`). In a shell that ignores Ctrl+C, use Ctrl+Break or the
   stop command. Closing the console window ends AIM abruptly: AIM starts its shutdown, but Windows ends the
   process within about 5 seconds, and the next start recovers as after a crash.

A card in a reader, or a USB stick, shows on the Dashboard once Windows has mounted it, if it is a removable drive or sits on a USB, SD or MMC bus (AIM never offers the system drive, or a
disk that holds AIM's own folders). **Unmount** closes AIM's reading and asks Windows to eject that one volume; the row then reads `Ejected — safe to remove`, or says why Windows refused
(a program has a file open on the card). **Unmount when done** is off on a new Windows install, so nothing ejects by itself and a finished card reads `Imported`. A computer that ran 1.18.0
keeps its old card-reader and camera entries, which no longer exist on Windows: remove them under Settings, Sources and add a Card reader (and a Camera (USB), which an install made before 1.18.3 lacks), and keeps Unmount when done on, so it then ejects finished cards by itself until you turn that off in Settings
([docs/operations.md](docs/operations.md#card-readers-on-windows)).

Then follow [First run](#first-run), with `C:\AIM\import` where it says `/import`. To start AIM when you log on, see
[Task Scheduler](docs/deploy.md#start-at-logon-with-task-scheduler).

## First run

As shipped, `docker-compose.yml` has `AIM_USERNAME=` empty, which turns the login off: every request
runs as an anonymous user, which suits a home network only. To have a login, either delete that line,
so the first visit opens `/setup`, which creates it (a username and a password of 8 characters or
more), or set `AIM_USERNAME` to a name and uncomment `AIM_PASSWORD` in the compose file. That user is
created, or its password reset, at every start, and `/setup` stays closed. A password changed in Settings for that user lasts until the next restart.
The password is changed, and every session ended, under Settings → Account and storage; see [Account and storage](docs/operations.md#account-and-storage).

Nothing is imported until a destination is set up:

1. Open Settings. Under Pipeline, pick `Folder`, press `Add exporter`, check its root (`/import` by
   default, `C:\AIM\import` on Windows) and press Save.
2. Plug in a card. The dashboard shows it importing, with live progress, then `Safe to remove`.
3. `/jobs` lists every import with its counts and per-destination results. `/cards` lists every card
   AIM has seen, with its nickname and any rules of its own (which destinations, which transforms, a folder template, a clock
   offset and more; see [A card's rules](docs/operations.md#a-cards-rules)).

By default a card is imported as soon as it is detected, only when it has a known camera folder (`DCIM`, `PRIVATE/M4ROOT`, `PRIVATE/AVCHD`, `XDROOT`, `CONTENTS`, a Zoom recorder's `FOLDER01` to `FOLDER10`, `STEREO`, `4CH` or `MULTI`, a RED `.RDM` folder or a Blackmagic `.braw` file), and is
unmounted when its import ends. Settings changes these under Import behaviour. A Tascam DR recorder keeps its
takes in a `MUSIC` folder, which every phone, stick and MP3 player has too, so it is not a known camera folder: press **Import ▾** on its Dashboard row to import it
by hand (each press reads the whole card), or turn "Only camera folders" off for that card (its rules on the Cards page) so that every import, automatic ones included, does. Over PTP/MTP the rule
applies only when the device has camera folders: a phone with `DCIM` and `Download` gives `DCIM` only, while a Sony
in MTP mode, which lists date folders and no `DCIM`, is read whole. A camera has nothing
to unmount, so it reads `Safe to remove` after every import that did not fail. Notifications (ntfy,
Gotify, Apprise or a webhook) are added under Notifications. Without one, finished imports, problems and
system errors still appear on the Notifications page, as a toast, on the bell's count and as a red
dot on the browser tab's icon; the same section chooses which events the page keeps.

## Ways in

Every way in ends in the same kind of job, with the same destinations, history and notifications.

- **A card in a reader.** AIM mounts it read-only and imports the files under its camera folders (above).
- **A camera or a phone** over USB in PTP/MTP mode, or a network camera (PTP/IP); see [Cameras in PTP/MTP mode](#cameras-in-ptpmtp-mode).
- **A drop folder.** Syncthing, an SMB share, rsync, a script or an FTP-push camera fills a folder; each folder in it is a card,
  imported in place once it has stopped changing. See [Drop folder](docs/operations.md#drop-folder).
- **A server or a cloud folder** (SFTP, FTP, SMB, WebDAV, a HyperDeck, a camera-upload folder) through an rclone remote; see
  [rclone remote as a source](docs/operations.md#rclone-remote-as-a-source).
- **A browser upload.** "Upload photos…" on the Dashboard takes photos, videos, audio and `.xmp` sidecars, or a whole folder, from any
  browser, a phone's included, by choosing them or dragging them in. The browser hashes each file, AIM checks them against that
  browser's history, and only the new ones are sent, in chunks, so a lost connection resumes where it stopped. Each browser is a
  card of its own, with a nickname, rules and history. A kept folder and the screen wake lock need HTTPS (see
  [Reverse proxy](#reverse-proxy)). See [Browser uploads](docs/operations.md#browser-uploads).

## Destinations

Each destination is an exporter in Settings → Pipeline. You can add several, of any type, such as a
NAS folder plus Immich, or two folders on different disks. They run in the order listed. A file is
recorded per exporter once that exporter has copied it or found it already there, and counts as
imported once every exporter its job ran has. A card plugged in again runs a known file only for the
exporters with no record of it, so an exporter added later, or one a manual import left out (see [Importing by hand](docs/operations.md#importing-by-hand-and-cancel)), gets
the earlier files on the next insert. "Retry failed" on a job re-runs only the exporters that failed.

### Folder

The `Folder` exporter copies into a folder inside the container, `/import` by default, which the
compose file binds to a host folder or to a NAS share mounted on the host.

- Files land in `{YYYY}/{YYYY}-{MM}-{DD}/` by capture date, such as `2026/2026-10-23/DSC00001.JPG`.
  Settings has presets and a template editor with a live preview; the presets, tokens, filters and date rules are in
  [Destination layout](docs/operations.md#destination-layout).
- Each copy is written to a hidden `.part` file and renamed into place once complete, with the card's
  file time. `verify: reread` also reads every copy back and compares its hash.
- A file already at the destination with the same size and hash is skipped (under `verify: off`, the
  same size alone, and later exporters still read the card's file). A different file with the same
  name is copied as `_1`, `_2` and so on.
- To give it a second root, such as a backup disk, bind that folder too and list both in
  `AIM_ALLOWED_ROOTS` (`/import:/backup`), so the directory picker offers them.

### Immich

AIM supports Immich 3.x. If Immich runs on the same Docker host, put AIM on Immich's network and
use `http://immich-server:2283` as the exporter's URL:

```yaml
services:
  aim:
    networks: [default, immich]
networks:
  immich:
    external: true
    name: immich_default # the network your Immich compose project created
```

- Create an API key in Immich under Account Settings → API Keys. A key with every permission is
  simplest. A narrower one needs to upload assets and manage albums, plus `user.read`, which the
  Test button and the status strip's check use.
- A file Immich already has is skipped, and still added to the album.
- `album_template` names an album per file, such as `{date}`. Left empty, files go into no album.
- The `Immich (CLI)` exporter takes the same settings and uploads with the Immich CLI that
  ships with AIM: a fallback for when the server and AIM's built-in Immich support drift apart. It does
  what the built-in exporter does, the visibility and the job's start as the date of an undated
  file included.

### rclone

The `rclone` exporter reaches any rclone remote (SFTP, SMB, S3, B2, Drive, OneDrive and more) through
the `rclone.conf` you already have.

- The compose file binds `~/.config/rclone` to `/config/rclone`. AIM reads
  `/config/rclone/rclone.conf`, and the exporter's remote list comes from it.
- Remotes must be defined in that file. A remote defined only by `RCLONE_CONFIG_<NAME>_*` variables
  does not exist for AIM.
- Keep the file writable if a remote's OAuth token refreshes.
- For an encrypted config, set `RCLONE_CONFIG_PASS` (or `RCLONE_PASSWORD_COMMAND`) in the compose
  file's `environment`.
- The same remotes can also be a source: under Settings, Sources, add an "rclone remote" to import
  from an SFTP, FTP, SMB or WebDAV server, a HyperDeck's FTP or a cloud camera-upload folder. See
  [docs/operations.md](docs/operations.md#rclone-remote-as-a-source).

### Webhook

The `Webhook (job manifest)` exporter posts the job's manifest (the card, and per file its path, size, times, hashes
and where the exporters before it put it) as JSON to a URL, to start a workflow or tell another
system the card arrived.

- It signs the body with an optional secret (`X-AIM-Signature`) and can send a bearer token. Each
  request carries an `Idempotency-Key`; answer 208 or 409 to one you have seen, and AIM marks the
  files skipped. Any other non-2xx answer fails them.
- Put it after the Folder instance so the manifest lists the copy's path. Details are in
  [docs/operations.md](docs/operations.md#webhook-and-script).

### Script

The `Script` exporter runs an executable from `/config/scripts` once per job, with the same manifest on
its standard input. A `.mjs` script runs under AIM's Node; anything else needs the execute bit.

- Exit 0 marks every file done; a script can print one JSON line per file to skip or fail it. A
  non-zero exit fails the files with the last lines of stderr. Details are in
  [docs/operations.md](docs/operations.md#webhook-and-script).

### Manifest

The `Manifest` exporter writes the job's manifest (the card, and per file its path, size, times, hashes and where the exporters
before it put it) to a folder as JSON, CSV or both, one file per job, for a record or a spreadsheet.

- Put it last in the order so it can list every earlier destination's results. A second export of a job skips what its manifest
  already lists. Details are in [docs/operations.md](docs/operations.md#manifest).

### Media server

The `Media server` exporter copies a job's files into a folder like the Folder exporter, then asks a Jellyfin, Emby or Plex server to
rescan the library so the files show up at once. It takes videos only (home videos) unless **Photos too** is on.

- Enter the server, its address and an API key (Plex: your `X-Plex-Token`), press **Test**, and pick the library from the list the
  Test loads. A rescan that fails is a warning in the job log; the files stay copied and the job succeeds. Plex scans the folders the
  job wrote, so it must see them at the same path. Details are in [docs/operations.md](docs/operations.md#media-servers).

### Restic

The `Restic` exporter backs a job's files up into a [restic](https://restic.net) repository, one snapshot per job: a folder under
`AIM_ALLOWED_ROOTS`, or an `s3:`, `b2:`, `rest:` or `rclone:<remote>:<path>` repository. The image carries restic.

- Enter the repository and its password (a secret; it goes to restic in the environment, never on a command line), press **Test**,
  and turn on **Create the repository if it does not exist** to make a new one. Snapshots are tagged with the job number and the
  card's name, and grouped by card. Each file is `done` when restic stored it and `skipped` when it was already unchanged in the
  card's last snapshot. Details are in [docs/operations.md](docs/operations.md#restic).

## Transforms

A transform runs before the destinations and makes another file from an original. Each is off until you add it under Settings →
Pipeline, which is one ordered list: the transforms in the order you give them, then the destinations. The original goes on to the
destinations beside the new file unless the transform's **Keep the original** is off; the card is never touched. The ten that ship:

| Transform | What it makes |
| --- | --- |
| [Video proxy / compatible MP4](docs/operations.md#video-proxy-and-compatible-mp4) | A small H.264 proxy of each video, or a full-resolution MP4 of a file browsers will not play (AVCHD `.MTS`, `.3GP`) |
| [HEIC/HEIF to JPEG](docs/operations.md#heic-and-heif-to-jpeg) | A JPEG of each phone `.heic` and `.heif` photo and each `.hif` still |
| [RAW/MPO to JPEG](docs/operations.md#raw-and-mpo-to-jpeg) | The JPEG a RAW file (or a 3DS `.mpo`) already holds |
| [Share copy](docs/operations.md#share-copy) | A smaller, upright sRGB JPEG to send to other people, without where it was taken |
| [Metadata stamp](docs/operations.md#metadata-stamp) | The photographer, rights notice and keywords, and a position from a GPX track, as an XMP sidecar or written into a copy |
| [DNG conversion](docs/operations.md#dng-conversion) | An Adobe DNG beside each camera RAW |
| [Timelapse](docs/operations.md#timelapse) | One MP4 from a run of interval shots |
| [HDR merge](docs/operations.md#hdr-merge) | One picture from an exposure bracket |
| [Panorama](docs/operations.md#panorama) | One wide picture stitched from overlapping shots |
| [Focus stacking](docs/operations.md#focus-stacking) | One picture that is sharp all through, from a focus bracket |

The tools they use are in the image. Derived files wait in `/config/work/<job id>` until the exports end, so `/config` needs room
for them; when it has not, the job skips its transforms, exports the originals and says so. How to write your own is in
[docs/plugins.md](docs/plugins.md).

## Cameras in PTP/MTP mode

AIM reads cameras, and phones in file-transfer mode, over USB. On Linux it uses `gphoto2`, which the image
includes, and nothing has to be turned on. On Windows the **Camera (USB)** source reads them through Windows Portable Devices (a new install has one; an older install adds it under Settings, Sources) and needs
nothing installed beyond AIM's own `aim-helper.exe`. A camera on Wi-Fi or Ethernet can also be read by the **Network camera** source on any system, which speaks PTP/IP itself. **No real camera, phone or network camera has been tried
with any of them yet**: the tests use a fake `gphoto2`, a fake helper and a camera stand-in written from the PTP/IP packet layouts ([operations.md](docs/operations.md#cameras-ptpmtp)).

- Unlock the phone and choose "File transfer" (MTP) in its USB prompt. A camera that `gphoto2`
  cannot claim, because it is locked or another program holds it, shows `Camera busy or locked`;
  one that stays busy while it is listed is asked again less often, up to every 5 minutes.
- Run AIM on a headless host, or turn the desktop's automounter off. A desktop session's `udisks2`
  mounts cards, and `gvfs-gphoto2-volume-monitor` claims cameras, before AIM can.
- On Windows, set the camera to PTP or MTP (file transfer), and unlock a phone: a locked phone, or a camera another program (Windows Photos' import, a maker's app) is using, shows `Camera busy or locked`. When some storage has a `DCIM` folder only the storages that have one are read; when none has (a Sony in MTP mode, whose card has date folders) the whole device is read, as on Linux, and "Only camera folders" decides: a phone with no `DCIM` is walked file by file, which takes minutes. A device that shows no storage at all reads `Camera busy or locked` too (a locked phone and a camera with no card look alike).
  A camera first imported on Linux is read again once on Windows (its files are downloaded again and a destination that has them skips them); see [operations.md](docs/operations.md#cameras-over-usb-on-windows).
- A camera on Wi-Fi or Ethernet (PTP/IP) is added by address in Settings → Sources → Camera →
  Network cameras (Linux, through `gphoto2`), or, on any system, as a **Network camera** source (Settings → Sources → Add source). One that does not answer shows `Camera not reachable` and is asked again less
  and less often. Some makers need a one-time pairing first; see
  [operations.md](docs/operations.md#network-cameras-ptpip).
- Over PTP/MTP "Only camera folders" applies only when the device's store holds a known camera
  folder (`DCIM`, `PRIVATE/M4ROOT`, …): a phone or a Canon or Nikon then gives its camera folders and never
  `Download` or `Screenshots`, and a device with none is read whole. One known camera folder keeps the rule for the
  WHOLE device, even an empty `DCIM`, so a phone's `Download` is never read while it has a `DCIM`. A Sony in MTP mode lists its card as
  date folders (`2025-11-09/DSC03093.ARW`), so every picture on it is imported. Set the Sony's USB mode to
  MTP: Mass Storage makes it a card reader (AIM reads it as a card, with the strict rule), and PC Remote
  lists no files.
- A camera's card shows the camera's name, the make and model it reports (`Sony ZV-E10`), not its
  `ptp-<serial>` id, which stays its key for history, rules and jobs. A nickname still wins. A camera whose
  name cannot be read shows its id.
- A camera's new files are downloaded into `/config/work/<job id>` before they are exported, so
  `/config` needs room for them. Expect roughly 10 to 40 MB/s; a card reader is faster for large
  video dumps.

## Supported devices

AIM does not look at a camera's make. It looks for the folders a maker writes, pairs each clip with the files that
belong to it, and imports the file types on the Extensions list (Settings → Import behaviour; a card's rules can set its own list; the default list is the
`AIM_EXTENSIONS` row of the environment reference below). The table is
what each family brings, with the setting that turns each extra on. Every row is covered by fixture cards or fake
devices in the test suite, laid out from the makers' manuals where they could be found and from forum descriptions of
the format otherwise; **none of these families has been verified on hardware yet**. The owner's hardware checks are
listed under [Pro media](docs/operations.md#pro-media), and each row says what is still open.

| Device | How AIM finds it | What travels with the clip | What turns it on |
| --- | --- | --- | --- |
| Stills cameras and phones (DCIM cards) | A card in a USB card reader with a `DCIM` folder, or the camera or phone over USB in PTP/MTP mode | JPEG, HEIF/HEIC, PNG, MPO, and RAW by extension: `dng cr2 cr3 nef arw raf orf rw2 gpr iiq 3fr fff pef nrw srw rwl x3f`. A same-name `.xmp`, a voice-memo `.wav` or an iPhone `.AAE` is the photo's sidecar | On by default. The Folder and rclone exporters copy sidecars with **Copy sidecar files** (`sidecars`). Not verified on hardware |
| Video cameras: Sony XAVC S and XAVC HS, AVCHD, GoPro, DJI, 360° cameras | `PRIVATE/M4ROOT`, `PRIVATE/AVCHD` or `DCIM` on the card | Clips (`mp4 mov mts m2ts avi mkv 3gp insv insp 360`) with Sony's `M01.XML` and its `SUB` proxy, GoPro's `.THM` and `.LRV` proxy, DJI's `.SRT` and `.LRF` proxy. An AVCHD card's index and playlists are copied only by the card mirror | On by default; `sidecars` for the extras; the **Card mirror** layout for the whole card. Not verified on hardware |
| Cinema cameras: Canon Cinema EOS (XF-AVC), Sony XDCAM and XAVC, Panasonic P2, RED, Blackmagic | `CONTENTS`, `XDROOT`, a top-level `.RDM` folder, or `.braw` files at the card's top level | Clips (`mxf braw r3d crm nev`) with their companions: Canon and Sony's `.XML`, a Sony `Sub` proxy, a P2 clip's audio channels (always) and its `CLIP` XML, `ICON` and `PROXY`, RED's `.RMD`, Blackmagic's `.sidecar`. The card mirror also keeps the maker's other files (`MEDIAPRO.XML`, `LASTCLIP.TXT`) | On by default; `sidecars` for the extras; the **Card mirror** layout and **Copy every file of the card** (`copy_all_files`) for the card's tree; a Folder destination with `asc_mhl` on writes ASC MHL generations. Not verified on hardware |
| Audio recorders (Zoom, Tascam) | A Zoom's `FOLDER01` to `FOLDER10`, `STEREO`, `4CH` or `MULTI`. A Tascam keeps its takes in `MUSIC`, which is no known camera folder | `wav bwf flac mp3 m4a`, a Broadcast Wave dated from its `bext` origination date and time. Folder and rclone take audio; Immich does not. Other files on the card only with the card mirror | On by default. For a Tascam, press **Import ▾** on its row, or turn **Only camera folders** off for that card (its rules, on the Cards page). Not verified on hardware |
| Network cameras (PTP/IP) | Added by address: the Network camera source (any system), or Settings, Sources, Camera, Network cameras (Linux, `gphoto2`) | As for the same camera over USB. Some makers need a one-time pairing first; Sony and a current Nikon Z are recorded as not supported over the network (use USB) | Add the address. Not tried on any camera, and not verified: whether a paired camera lets a different client in |
| Servers and cloud folders (SFTP, FTP, SMB, WebDAV, HyperDeck, camera-upload folders) | A folder under an rclone remote's path, once it has stopped changing for `settle_s` | The folder's files, downloaded first and paired with their sidecars as on any card; no camera-folder check | Settings, Sources, **rclone remote**. Tested against an SFTP server in the test suite; not verified against a HyperDeck, an FTP or SMB server or a cloud camera-upload folder |
| Cameras that push over FTP | A folder under the drop folder that the companion FTP container writes into, one per camera user | Each file once it has stopped growing, in batches | Uncomment the `ftp` service in `docker-compose.yml`, and add a drop folder source with **Keeps receiving files**. Not verified on hardware |

- Whether a Thunderbolt or PCIe CFexpress reader works with a stills card is an open question; see
  [Pro media](docs/operations.md#pro-media).
- The card mirror keeps the camera folders' whole tree and the regular files at the card's top level, which is the
  card as the camera wrote it. A file in a folder outside the camera folders is not copied. rclone takes the preset
  but has no **Copy every file of the card**, so it copies no maker file.
- Mounted cards are read as exFAT, FAT32, NTFS, and HFS+ (read-only, where the host's kernel has the `hfsplus`
  module). APFS has no Linux driver: a drive formatted APFS shows "APFS is not supported". See
  [Pro media](docs/operations.md#pro-media).
- A drive or recorder with none of the known camera folders is "No camera folders" while **Only camera folders** is
  on, and auto-import leaves it alone. **Import ▾** on its Dashboard row imports everything on it, each time you press it; turn the rule
  off for the drive on the Cards page to have every import read the whole drive.
- The detail behind each row: [Pro cameras](docs/operations.md#pro-cameras-sidecars-and-proxies),
  [the card mirror](docs/operations.md#the-card-mirror-a-cards-whole-tree),
  [audio recorders](docs/operations.md#audio-recorders),
  [network cameras](docs/operations.md#network-cameras-ptpip),
  [an rclone remote as a source](docs/operations.md#rclone-remote-as-a-source) and
  [FTP push](docs/deploy.md#ftp-push-from-cameras).

## Reverse proxy

Put AIM behind your reverse proxy for HTTPS. Kept folders and the screen wake lock in the upload panel need AIM served over HTTPS
(or on localhost). The session cookie is marked `Secure` automatically
when the request arrived over HTTPS, which the proxy reports in `X-Forwarded-Proto`. The proxy must
also append the client's address to `X-Forwarded-For`: the login limiter counts failures per client
by its last entry, and without it every client counts as one. The dashboard's live updates are
server-sent events on `/api/events`, which a buffering proxy holds back. A browser upload sends its
photos in chunks of 8 MiB, and AIM takes chunks of up to 16 MiB; nginx refuses a request body over
1 MB by default, so `/api/uploads` gets 20 MB. Write that location without a trailing slash: under
`location /api/uploads/` nginx answers the upload's `POST /api/uploads` with a 301, and its manifest
of up to 4 MiB would otherwise fall under `location /` and its 1 MB. Cloudflare's 100 MB request cap
needs nothing. On nginx:

```nginx
location / {
    proxy_pass http://127.0.0.1:8090;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}

location /api/events {
    proxy_pass http://127.0.0.1:8090;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_buffering off;
    proxy_read_timeout 1h;
}

location /api/uploads {
    proxy_pass http://127.0.0.1:8090;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    client_max_body_size 20m;
}
```

Set `AIM_PUBLIC_URL` to the address people use, such as `https://aim.example.com`, so notification
links point there.

## Environment reference

Set these in the compose file's `environment` list. For a native run on Windows, set them in the console (or as user environment variables)
before `node start.mjs`; the Windows defaults of the folders are in the table.

### Environment only

These are read at every start, and nothing in the UI changes them.

| Variable | Default | What it does |
| --- | --- | --- |
| `TZ` | UTC | The time zone, as an IANA name. The UI shows times in it, the `/jobs` date filters are days in it, and the import date and a date taken from a file's modified time render in it (there is no `{mtime}` layout token). The Immich exporter reads camera clocks in it. EXIF capture dates are never converted. |
| `AIM_USERNAME`, `AIM_PASSWORD` | unset | With both set and a password of 8 characters or more, that user is created, or its password reset, at every start, and `/setup` is closed. A shorter password changes nothing and is logged. |
| `AIM_AUTH` | on | `off` turns login off: every request runs as an anonymous user. Any Host is accepted unless `AIM_PUBLIC_URL` is set; a change needs a same-origin `Origin`. No protection against DNS rebinding while `AIM_PUBLIC_URL` is unset: a DNS-rebinding page opened in a browser that can reach AIM can change things. Set `AIM_PUBLIC_URL` (a full address with its scheme) or turn the login on. |
| `AIM_PUBLIC_URL` | unset | The address AIM is reached at, such as `https://aim.example.com`. Notifications link to the job there (the `{job_url}` token). With login off, setting it restricts AIM to that address, so opening AIM by any other host answers 403 "Host not allowed". It must be a full address with its scheme: a value without one (`aim.lan:8090`), or one with a user name or password, is ignored with a warning in the logs (never repeating it), as if unset. Links built from it use the address as AIM reads it (`HTTP:Aim.Lan/aim/` becomes `http://aim.lan/aim`); when it is ignored they are empty. |
| `AIM_ALLOWED_ROOTS` | `/import`; `C:\AIM\import` on Windows (`%SystemDrive%\AIM\import`); none on macOS; any folder with `AIM_DESKTOP=1` | The folders the Settings directory picker offers, separated by `:` (`;` on Windows, where a drive letter holds a colon). `*` alone means any folder on the computer (the picker then starts at `/` or the drives, and never offers the config folder); a `*` beside other entries is dropped and the rest is the list. See [The desktop switches](docs/deploy.md#the-desktop-switches). Roots are compared without regard to case on Windows, and `/` reads as `\`, so `d:/Photos/` and `D:\Photos` are one root. AIM does not browse the network: type a UNC root (`\\nas\share\photos`) in the field. A path is checked on its real path, so a folder that is a symlink needs its target listed too. The picker says "Cannot access <folder>" for a folder AIM may not read, and "Path is outside the allowed roots" for one that is not under a root. |
| `AIM_PTP` | unset | `1` keeps cameras on even when `AIM_FAKE_DEVICES` is set. Otherwise cameras are polled when `gphoto2` is installed, as in the image, and `AIM_FAKE_DEVICES` is unset (and the `ptp` source instance is enabled, as it is by default). |
| `AIM_ALLOW_LOOP` | unset | `1` treats loop devices as cards, for importing from a disk image attached with `losetup`. |
| `AIM_DROP_DIR` | unset | The drop folder inside the container, such as `/drop`: each folder in it is a card, imported in place. Unset turns the drop source off. Mount it read-only, unless a Drop folder source moves or deletes imported files (After import). |
| `AIM_FAKE_DEVICES` | unset | A folder whose subfolders stand in for plugged-in cards: no block devices, no mounting. For development and tests. |
| `AIM_CONFIG_DIR` | `/config`; `%ProgramData%\AIM` on Windows (`C:\ProgramData\AIM` when `ProgramData` is missing); none on macOS; with `AIM_DESKTOP=1`, the per-user folder of [The desktop switches](docs/deploy.md#the-desktop-switches) | Where the database, settings, worker token, thumbnails, camera downloads, `plugins/`, `scripts/` and `tools/` live. The image sets it. On macOS AIM does not start until this and `AIM_ALLOWED_ROOTS` are both set. |
| `AIM_DESKTOP` | unset | Exactly `1` makes the run behave as a per-user desktop install: the default config folder is in the user's own data folder (`%LOCALAPPDATA%\AIM\config`), the default import folder is `Pictures\AIM` in the user's folder, and an unset `AIM_ALLOWED_ROOTS` means any folder. **A switch of the server that the Windows desktop app sets, and for Windows only** ([Install the app](#install-the-app-windows)): since `v1.19.17` a worker started with it on Linux or macOS exits 1 with "the AIM desktop app runs on Windows only; on Linux, run the server image (docker)". Nothing is inferred from anything else, and unset changes nothing. See [The desktop switches](docs/deploy.md#the-desktop-switches). |
| `AIM_IMPORT_ROOT` | unset | The default import folder, in every mode and on every system: where a new Folder or Manifest destination starts, and the allowed folder when `AIM_ALLOWED_ROOTS` lists none. It replaces `/import`, `%SystemDrive%\AIM\import` and the desktop default. A blank value is none. |
| `AIM_PARENT_LINK`, `AIM_PARENT_WATCH`, `AIM_LOG_FILE` | unset | `AIM_PARENT_LINK=stdin`: a program that owns AIM (the desktop app) stops it by writing the line `stop` to the supervisor's standard input (the line `stop now` stops it at once, without waiting for the file being copied), or by closing it. `AIM_PARENT_WATCH=1` is set **by the supervisor** for the worker and the web server (not by you), everywhere but Windows: they end when the supervisor ends, however it ends. `AIM_LOG_FILE=<path>`: the supervisor and both children write their output to that file (kept readable by its owner, rotated at the supervisor's start over 5 MiB, three old files kept). See [The desktop switches](docs/deploy.md#the-desktop-switches). |
| `AIM_DESKTOP_SECRET` | unset | **Set by the desktop app, not by you.** A random value the app makes at each start. A web server that holds it treats a request that carries the same value in the header `x-aim-desktop` as the app's own signed-in window, and closes the setup page to everything else. See [The desktop app](docs/deploy.md#the-desktop-app). |
| `AIM_TOOLS_DIR` | `<config folder>/tools` | The folder AIM looks in for ffmpeg, rclone, restic and the other programs it starts, before it looks on `PATH`: the folder itself, then each folder inside it and each of their `bin` folders. Empty or unset means the default. See [The tools folder](docs/operations.md#the-tools-folder). |
| `AIM_BUNDLED_TOOLS_DIR` | `vendor\tools\win32-x64` in a clone, `tools\win32-x64` in a build folder (Windows x64 only; elsewhere none, unless this is set) | The folder of programs that ship with AIM, looked in after the tools folder and before `PATH`. Set it to name another folder (a checkout that fetched nothing can point at another checkout's `vendor\tools\win32-x64`); set it to nothing to say there is none. See [Tools on Windows](docs/deploy.md#tools-on-windows). |
| `AIM_HELPER_PATH` | `helper\aim-helper.exe` beside `start.mjs` | Windows only: the full path of the small helper program that ties every tool AIM starts to AIM's own life. Must be an absolute path; a relative one is refused with an alert and AIM runs without the helper. See [The Windows helper](docs/architecture.md#the-windows-helper). |
| `AIM_WORKER_URL` | `http://127.0.0.1:8001` | Where the web finds the worker. The image sets it. The worker listens on the port in it (on `127.0.0.1` only), and `node start.mjs stop` finds the worker through it, so a run with another port must give the same value to the stop command. |
| `PORT`, `HOSTNAME` | `8000`, `0.0.0.0` in the image; `8000`, `127.0.0.1` in a native run | The web server's port and address. The image sets them, and its health check calls port 8000, so change the published port (`"9000:8000"`) instead. A native run (`node start.mjs`) gives the web server `127.0.0.1` when `HOSTNAME` is unset and `8000` when `PORT` is unset (each on its own; an empty value is left as it is, which makes Next listen on every interface for `HOSTNAME` and on 3000 for `PORT`), so by default it answers on this PC only, at the same port as the image. (`corepack pnpm dev` is the development stack, at `localhost:3000`.) |
| `AIM_TEST_HOOKS` | unset | `1` adds the end-to-end tests' routes, which delete every row in the database or write history into it (`POST /test/seed`). Never set it on a real install; only the e2e stack and the local showcase's stack (`docker-compose.demo.hooks.yml`, [testing](docs/testing.md#the-local-showcase)) set it, never [the demo](docs/demo.md) a person runs. |
| `AIM_TEST_CARDS` | unset | The folder of test cards that the test routes plug in. Tests only. |
| `AIM_START_CMDS` | the worker and the web | The commands the container's supervisor (`start.mjs`) runs, as a JSON list of argument lists: the first is the worker, the rest are web processes it restarts. Its tests only. |
| `AIM_START_KILL_AFTER_MS` | `38000` | How long the supervisor waits after stopping a process before it kills it; since `v1.19.25` the wait starts again from each sign of life the worker gives while it finishes a file. A value that is not a positive whole number of milliseconds is ignored with a warning; one above 2147483647 is cut to it. Its tests only. |
| `AIM_START_WEB_BACKOFF_MS` | `1000` | The supervisor's first wait before it restarts a web process that died; each next try waits twice as long. Same rule for the value as above. Its tests only. |
| `AIM_START_WEB_BACKOFF_MAX_MS` | `30000` | The longest wait between web restarts. Same rule for the value. Its tests only. |
| `AIM_START_WEB_STABLE_MS` | `60000` | How long a web must stay up before the restart wait starts over. Same rule for the value. Its tests only. |
| `AIM_DEV_CMDS`, `AIM_DEV_KILL_AFTER_MS` | the worker and `next dev`, `10000` | `corepack pnpm dev` only (`scripts/dev.mjs`), not the container: the commands it runs as a JSON list of `{argv, cwd}` (the first is the worker), and how long a stop waits before it kills what is left. Its tests only. |

### Settings seeds

These seed settings. They are read only while the database holds no settings,
which means the first start; after that Settings wins and they are ignored. Booleans take `true` or
`false`, `1` or `0`, `on` or `off`, `yes` or `no`. A value that fails its check is logged as
`settings: ignoring AIM_<KEY>="<value>" (<reason>)` and left out.

| Variable | Default | Setting |
| --- | --- | --- |
| `AIM_AUTO_IMPORT` | `true` | Start a job as soon as a card is detected |
| `AIM_REQUIRE_DCIM` | `true` | Only treat volumes with a known camera folder (`DCIM`, `PRIVATE/M4ROOT`, …) as camera cards; Settings calls it "Only camera folders" |
| `AIM_UNMOUNT_WHEN_DONE` | `true`; `false` on a new Windows install unless this is set | Unmount the card once every exporter has finished (on Windows, eject it) |
| `AIM_ASK_ON_NEW_CARD` | `false` | Hold a card AIM has never seen until you import it or set its rules |
| `AIM_EXTENSIONS` | `jpg,jpeg,heic,heif,png,dng,cr2,cr3,nef,arw,raf,orf,rw2,mp4,mov,mts,m2ts,insv,insp,mxf,braw,r3d,crm,nev,avi,mkv,3gp,360,hif,mpo,gpr,iiq,3fr,fff,pef,nrw,srw,rwl,x3f,wav,bwf,flac,mp3,m4a` | The extensions imported, comma-separated, case-insensitive |
| `AIM_POLL_INTERVAL_S` | `3` | Seconds between device polls, 1 to 30 |
| `AIM_MAX_CONCURRENT_JOBS` | `2` | Imports that run at once, 1 to 4 |
| `AIM_THUMBNAILS` | `true` | Keep small previews of imported photos for the job page |
| `AIM_THUMB_SIZE` | `160` | Thumbnail size in pixels, 64 to 512 |
| `AIM_UPLOAD_RESUME_WINDOW_S` | `1800` | Seconds a browser upload waits for a quiet browser before it goes on without the rest, 60 to 86400 |
| `AIM_DROP_SETTLE_S` | `60` | Seconds a drop folder must stay unchanged before it is offered, 5 to 3600; a `.aim-ready` file in the folder skips the wait |
| `AIM_DROP_RESCAN_S` | `300` | Seconds between walks of an imported drop folder, looking for new files, 30 to 86400 |
| `AIM_INBOX_EVENTS` | `job.finished,job.problem,system.error` | The events the Notifications page keeps, comma-separated, from `job.finished`, `job.problem`, `card.detected`, `card.removable` and `system.error`. One unknown name rejects the whole value. An empty value keeps nothing, so do not interpolate an unset variable into it in a compose file |

The variables only the test runners read (`AIM_E2E_*`, `AIM_LOOP_SKIP` and the like) are in
[docs/testing.md](docs/testing.md#variables-the-test-runners-read). What each setting does at its
edges is in [docs/operations.md](docs/operations.md).

## Run it locally

For development, without Docker or a card reader (Node 24.2 or later, on Linux, macOS or WSL):

```sh
corepack pnpm install
corepack pnpm dev
```

`corepack pnpm dev` starts the worker and the web app together at `http://localhost:3000`, with fake devices (folders you copy a card
into) and a throwaway config folder under `.aim/dev/`; Ctrl-C stops both. The steps, the variables it sets and how to plug in a
fixture card are in [Run it locally](docs/operations.md#run-it-locally).

## Hardened compose variant

`privileged: true` gives the container full access to the host's devices, which is acceptable on a
home server. Mounting needs only `CAP_SYS_ADMIN` and access to the block devices, so you can drop
the `privileged` line and use these instead (they are in the compose file, commented out):

```yaml
cap_add: [SYS_ADMIN]
device_cgroup_rules: ['b *:* rmw', 'c 189:* rmw']
security_opt: ['apparmor:unconfined']
```

- `b *:* rmw` covers cards, which are block devices.
- `c 189:* rmw` covers USB devices, which PTP/MTP cameras are. Leave it out if you only import from
  cards.
- `security_opt` is needed on hosts with AppArmor (Debian, Ubuntu), whose default Docker profile
  refuses `mount`.

Test it on your kernel before you rely on it: plug in a card, check it mounts and imports, then do
the same with a camera.

## What AIM never does

- It never writes to a card, and never changes a drop folder unless you ask it to (a Drop folder
  source's After import, off by default). Every card is mounted read-only, and AIM only reads from it.
- It never deletes from or formats a card. Unmount when done only unmounts it (on Windows, ejects it).
- It never deletes, uploads, changes a setting or takes a picture on a camera. AIM refuses to run
  `gphoto2` with any of those options.
- It never deletes a file at a destination, apart from its own unfinished `.part` copies. The one
  way it replaces a file is the Folder exporter's `collision: overwrite`, which replaces a different
  file of the same name. The default, `suffix`, never does.

## More

- [docs/deploy.md](docs/deploy.md): deployment in more detail, including stopping, devices and
  privileges, rclone, Immich, drop-in plugins and what is in the image.
- [docs/operations.md](docs/operations.md): running AIM day to day, including what each setting does
  at its edges and what the log and the UI tell you.
- [docs/plugins.md](docs/plugins.md): writing drop-in exporters, transforms, notifiers and sources.
- [docs/testing.md](docs/testing.md): the test suites, how to run them locally, and what CI runs.
- [docs/accessibility.md](docs/accessibility.md): what the accessibility checks cover, the visual
  review's findings, the known exceptions and the measured contrast ratios.
- [docs/versioning.md](docs/versioning.md): version numbers and releases.
- [docs/api.md](docs/api.md): the HTTP API: signing in with the session cookie and the CSRF header, a
  curl example, and every operation in a table. [docs/openapi.yaml](docs/openapi.yaml) is the same API
  as an OpenAPI 3.1 document for Swagger UI, Postman or a client generator, and
  [docs/openapi-worker.yaml](docs/openapi-worker.yaml) is the worker's internal loopback API.

The documents and the code comments cite `D<n>` (the owner's decisions), `R<n>` (rulings) and "design §" (the design). Those records, with the
sprint plan, are kept outside the repository, so a clone does not hold them; each citation stands as the name of a decision, and the sentence
around it says what was decided.

Every push to the repository runs lint, typecheck, the unit and integration tests, the suites that need real
tools (rclone, restic, ffmpeg and the rest, in a cached image), the card-mount suite on loop devices where the
build host allows privileged containers (a releasing build that skipped it is marked UNSTABLE and does not release),
the image build, a smoke test against the image, and the Cypress component and end-to-end suites. A nightly
job adds an import into a real Immich server and a card plugged in as a loop device. `docs/testing.md`
covers how to run each of them locally.

The web UI aims at WCAG 2.1 AA. Every push checks each page with axe-core in light and dark, at
desktop and phone sizes, and walks it with the keyboard alone; the component tests measure the
contrast of every colour pair the UI uses. A review of screenshots of every page, down to 320 px
wide and at 200 % zoom, found fourteen problems on 2026-11-04, all fixed.
[docs/accessibility.md](docs/accessibility.md) lists them, with the few known exceptions and why.
The top bar stays at the top of the page when it scrolls (since `v1.19.25`). Dark mode follows the OS unless the theme toggle under the top bar says otherwise: System, Light
or Dark, remembered per browser.

## How AIM is built

Most of AIM's code, tests and documentation are written by Anthropic's Claude models, working as coding agents (Claude Code) under the maintainer's direction. The maintainer sets the goals, makes the product decisions and checks the behaviour on real hardware; the agents write the code and the tests and review each other's work. The history shows it: a commit written by Claude carries a `Co-Authored-By: Claude … <noreply@anthropic.com>` trailer that names the model, and most commits have one. The maintainer also built AIM to test how good AI-written code is when the interfaces it has to meet are standardised and can be known definitively.

That is not a promise that a person has read every line. What stands behind the code is what the repository holds: the automated suites and gates in [docs/testing.md](docs/testing.md), and the read-only handling of cards in [What AIM never does](#what-aim-never-does). Where the docs say a camera or a tool has not been tested, take them at their word.

Copyright and the licence are unchanged; see [License](#license). Issues and corrections are welcome, as under [Contributing](#contributing).

## Contributing

Bug reports, ideas and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers setting up, the tests and which lane runs what, the
conventions and the pull request checklist; [docs/architecture.md](docs/architecture.md) shows how the worker, the web app and the shared core fit
together; [CHANGELOG.md](CHANGELOG.md) lists what each release changed. Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
A security problem is reported privately, as [SECURITY.md](SECURITY.md) describes.

## License

AIM is released under the [MIT licence](LICENSE), copyright 2026 Thomas Southcott. Its dependencies keep their own licences. The worker imports
`@immich/sdk`, which is AGPL-3.0. AIM also ships the Immich CLI (`@immich/cli`, a dependency of the worker, AGPL-3.0) in the image and in a native build, and starts it as a separate program with its own Node. The HEIC decoder, on every system, is `libheif-js` (libheif as WebAssembly, LGPL-3.0), which the image carries too. `eslint-plugin-sonarjs`, a development dependency that is not shipped, is LGPL-3.0-only.
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) lists every package the image ships, the Linux x64 and arm64 builds of its native libraries included (the
libvips that `sharp` uses is LGPL-3.0-or-later), with its licence. The image also installs programs of its own (ffmpeg, rclone, restic and others), each under
its licence, which that file does not list. The file does list the Windows programs that `corepack pnpm tools:fetch` downloads, with who built each and under what licence; ffmpeg's and Hugin's are GPL builds, and what releasing a build folder that carries them
requires has not been settled yet.
