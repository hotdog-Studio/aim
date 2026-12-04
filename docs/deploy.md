# Deploying AIM

AIM runs as one container: the web UI on port 8000 and the import worker on loopback port 8001,
both started by `start.mjs` under `tini`. Plug a card or a camera into the host and the container
sees it through `/dev`. On Windows AIM also runs without Docker, started by `start.mjs` directly: see [Windows](#windows). Settings and plugins are covered in the app itself; day-to-day operation is
in [operations.md](operations.md).

## First run

```sh
git clone https://github.com/hotdog-Studio/aim.git && cd aim
docker compose up -d --build
```

Then open `http://<host>:8090`. As shipped, `docker-compose.yml` has `AIM_USERNAME=` empty, which
turns the login off: every request runs as an anonymous user, which suits a home network only. A page on another
site that simply posts to AIM cannot change anything (a change needs a same-origin `Origin`). A DNS-rebinding page can: with the
login off and `AIM_PUBLIC_URL` unset, a DNS-rebinding web page opened in a browser that can reach AIM, one on your own home network included,
can change settings and start imports. Set `AIM_PUBLIC_URL` to the address you use (a full address with its scheme, such as
`http://aim.lan:8090`), or turn the login on. To
have a login, delete that line and create it on `/setup`, or set `AIM_USERNAME` to a name and
uncomment `AIM_PASSWORD` (8 characters or more): that user is created or reset on every start, and
`/setup` is closed.

`docker-compose.yml` mounts:

| Host | Container | What |
| --- | --- | --- |
| `./config` | `/config` | database, settings, worker token, `plugins/`, `scripts/` (the hooks the [Script exporter](operations.md#webhook-and-script) may run) |
| `~/.config/rclone` | `/config/rclone` | your `rclone.conf` |
| `/srv/photos/inbox` | `/import` | the folder exporter's default destination |
| `/dev` | `/dev` | cards and cameras appear as they are plugged in |
| `/run/udev` | `/run/udev` (read-only) | lets `lsblk` read labels and UUIDs |
| `/srv/photos/drop` | `/drop` (read-only by default, optional) | the drop folder: other tools write here, AIM imports in place. The optional FTP container ([below](#ftp-push-from-cameras)) mounts the same host folder read-write at `/home/ftpusers`, so it is the one that writes |

Keep the `/run/udev` line. Without it `lsblk` cannot name a card's filesystem, and a card formatted
without a partition table, with the filesystem on the whole device, is not seen at all.

The drop folder's line and `AIM_DROP_DIR=/drop` ship commented out; uncomment both to use it. Keep
the `:ro` unless you ask AIM to change the drop folder: by default AIM never writes into it, and the read-only mount
makes sure of it. A Drop folder source whose "After import" is `move` or `delete` (Settings, Sources; or one
card's rule on the Cards page) moves or deletes the files a job has imported, and cannot on a read-only
mount: take the `:ro` off that line then. Settings refuses to save `move` or `delete` while AIM cannot write to the folder: AIM proves it by making and removing a hidden file in it, and says `AIM cannot write to <folder>: <the system's reason>` (a card's rule on the Cards page gets `The drop folder is read-only; mount it read-write, or keep "after import" at keep`). Under a
two-way sync tool a move or a delete travels back to the sender, so give the folder a one-way role there
(Syncthing's receive-only type). Create
the host folder before the first start, owned by whatever writes into it (Syncthing, the SMB share,
an rsync user, the FTP container), since Docker creates a missing one empty and owned by root. How AIM reads it is in
[operations.md](operations.md#drop-folder).

Set `TZ` to your time zone: the UI shows times in it, and the Immich exporter reads camera clocks
in it.

To run a release build instead of building from the checkout, replace `build: .` with
`image: <registry>/hotdogstudio/aim:<version>` (see `docs/versioning.md`) and run
`docker compose pull && docker compose up -d`. A green build of `main` or of the current sprint's
branch (`sprint-<N>/<name>`) publishes a `:<version>`; pin one of those. `:latest` is only ever the
newest build of `main`, so a sprint branch's release is never `:latest`.

## FTP push from cameras

Some cameras can send each picture over FTP as it is shot. AIM has no FTP listener of its own: a
companion FTP container receives the files into the drop folder's host path, and AIM reads them
there as a drop folder that keeps receiving files. The camera never talks to AIM.

```
camera --FTP/FTPS--> aim-ftp  --writes-->  /srv/photos/drop/<camera>/  <--reads-- aim at /drop/<camera>
```

### The service

`docker-compose.yml` ships a second service, `ftp`, commented out. It runs
[`stilliard/pure-ftpd`](https://github.com/stilliard/docker-pure-ftpd), pinned to a tag and its
digest (`bookworm-1.0.50`, the Debian 12 build of pure-ftpd 1.0.50; its digest was read from Docker
Hub when this was written). Why that image: it is maintained (its latest tags are from 2026-11-01),
it speaks plain FTP and FTPS with passive mode, and it creates a user from three environment
variables. To use it:

1. Create the host folder, `/srv/photos/drop`, and uncomment AIM's `/srv/photos/drop:/drop:ro` line
   (the same folder as the drop folder above) and the `ftp` service. Leave `AIM_DROP_DIR` commented
   out: the next step adds the folder as a source that keeps receiving files, and two sources on
   one folder show the same cards twice.
2. Set `PUBLICHOST` to the host's address as the cameras reach it (an IP address, or a name the
   cameras can resolve), and `FTP_USER_PASS` to a password of your own.
3. `docker compose up -d`. In AIM open Settings, Sources, add a "Drop folder", set Folder to
   `/drop`, tick "Keeps receiving files", and save.
4. Point the camera at the host: port 21, user `cam1`, passive mode on. A first picture lands in
   `/srv/photos/drop/cam1/` and AIM shows a card `cam1` ("drop-cam1") that reads "Settling…" until
   the folder has been looked at twice, then imports it.

`docker compose logs ftp` shows each login and upload (`docker compose logs -f ftp` follows them).
If a camera logs in and the transfer then hangs, the passive ports are the first suspect.

| Setting | Meaning |
| --- | --- |
| `21:21` | the control connection |
| `30000-30009:30000-30009` and `FTP_PASSIVE_PORTS: 30000:30009` | the data connections of passive mode. Both sides have to name the same range, and the host's firewall has to let it through. The image allows 5 clients at once (`FTP_MAX_CLIENTS`); a bigger number needs a bigger range. |
| `PUBLICHOST` | the address the server tells a camera to connect to for data. A wrong address connects and then hangs. |
| `FTP_USER_NAME`, `FTP_USER_PASS`, `FTP_USER_HOME` | one user, locked into its home folder. |
| `/srv/photos/drop:/home/ftpusers` | the shared folder: the image makes each user's home inside it, and AIM mounts the same folder (read-only, unless After import moves or deletes). See "Folder ownership" below. |

### Folder ownership

A local run of this service (Docker 29.7.2 on Windows with Docker Desktop, the pinned image, a
fresh empty host folder, 2026-11-07) showed this:

- On start the image creates the user's home (`/home/ftpusers/cam1`) inside the mounted folder and
  hands it to its own user, `ftpuser` (uid 1000, gid 1000 `ftpgroup`). The folder is left with
  owner 1000, group 0 (root), mode 755; a file the camera sends is owned `1000:1000`, mode 644.
  The container's root does the creating, so the host folder only has to exist and be writable by
  root inside a container: a folder Docker makes for you (owned by root) works, and no `chown` or
  `chmod` of the folder is needed for the FTP container.
- AIM's container runs as root (the Dockerfile has no `USER`), and the files are world-readable
  (644, folders 755), so AIM reads them whatever uid the host maps. The read-only mount was checked
  with a root container (`alpine`), not the AIM image.
- If Syncthing, an SMB share or a script also writes into the same folder, or if the host's other
  users need to own the pictures, set `FTP_USER_UID` and `FTP_USER_GID` on the service to the owner's
  ids (the image's own variables; not tried here). Do not `chmod -R` the drop folder to make the FTP
  container work: it does not need it.
- Passive mode through Docker's published ports worked: `curl --ftp-pasv -T file
  ftp://cam1:change-me@127.0.0.1/` ended `226` and the 200 000-byte file was complete.
- What this run could not prove: Docker Desktop on Windows shows the host owner of the folder as
  the Windows user whatever uid the container wrote, so the host-side ownership on a Linux server
  is still to be confirmed (`ls -ln /srv/photos/drop/cam1` after the first picture; expect uid
  1000). It also could not prove a real camera, or the image's temporary upload name.

### One user per camera, or one for all

A user lands in its home folder, and the folder under the drop folder is the card, so one user per
camera gives each camera a card of its own (`/home/ftpusers/cam1` is `drop-cam1`, with its own name,
nickname and rules). Add the second camera inside the running container:

```sh
docker exec -it aim-ftp pure-pw useradd cam2 -f /etc/pure-ftpd/passwd/pureftpd.passwd -m -u ftpuser -d /home/ftpusers/cam2
```

and add `- ./ftp-users:/etc/pure-ftpd/passwd` to the service's volumes so that users made this way
survive the container being recreated. (The command is the image's own; the user and group name
`ftpuser` is the image's.) The alternative is one shared user whose home is `/home/ftpusers`, with
every camera told its own destination folder (`cam1`, `cam2`); that works only for bodies with a
destination folder setting (Nikon, Sony and Fujifilm below), and the folder has to exist.

### FTPS

Plain FTP sends the password and the pictures unencrypted. On a trusted home network that may do;
everywhere else use FTPS, and never expose port 21 to the internet either way. To turn it on,
uncomment the four lines under "FTPS" and the `./ftp-tls:/etc/ssl/private` volume. `--tls=1`
allows FTPS and plain FTP side by side, `--tls=2` refuses plain FTP (not tried here). With `TLS_CN`, `TLS_ORG` and
`TLS_C` all set, the image makes a self-signed certificate the first time it starts and keeps it in
the volume; delete `pure-ftpd.pem` there to make a new one. In the local run above, with
`--tls=1`, `TLS_CN: aim.lan`, `TLS_ORG: AIM` and `TLS_C: GB`, the certificate was made at the
first start (a 5-year certificate for `CN=aim.lan`, with `CA:TRUE`), `curl --ssl-reqd` uploaded
over FTPS, and plain FTP was still accepted beside it.

A camera checks the server's certificate against a root certificate that you load into the
camera, so FTPS means copying the certificate to the camera once. Take it from the volume:

```sh
openssl x509 -in ftp-tls/pure-ftpd.pem -out aim-ftp.crt
```

and put `aim-ftp.crt` on the camera's card where its manual says. Which file format and folder each
body wants is in its manual; that was not verified here. Set `TLS_CN` to the name the camera is
given as the server's address, since a certificate for another name is refused: in the local run
`openssl x509 -in ftp-tls/pure-ftpd.pem -out aim-ftp.crt` gave a certificate that curl accepted
with `--cacert aim-ftp.crt` when it connected to `aim.lan`, and refused when it connected to the
IP address `127.0.0.1`. A camera's own checking of the name was not tested (so a camera may or may
not accept an address that is not the CN).

### Camera settings

Menu names differ between models and firmware, so these are the menus of the manuals named, with
what was read in them. "Not verified" marks a setting the manual page read here did not state.

What AIM wants of any body is the same few values (Canon's manual pages read here do not show the server items, so for Canon these are what to look for):

- Server: the host's address, port 21, **passive mode on** (the server is in a container, and passive
  mode is the one where the camera makes every connection; Sony's newer help guides say the body
  has no active mode).
- Login: the user name and password above (not anonymous).
- Destination: the user's home (the camera's "root" or "home" folder), or a folder you made inside
  it for a shared user. A camera that copies its card's folders (Sony's "Same as in Camera") makes
  them under that folder, and AIM reads them whatever their depth.
- Secure connection: off for plain FTP, or FTPS (explicit, FTPES) with the root certificate loaded.
  SFTP is a different protocol and the container does not offer it.
- Automatic transfer on, so each picture is sent as it is shot.

| Maker | Where | What was confirmed | Not verified |
| --- | --- | --- | --- |
| Canon (EOS R5, R5 C) | Network settings, Connection option settings, FTP transfer settings: Automatic transfer, Transfer type/size (JPEG size, RAW+JPEG). | FTP and FTPS are offered, FTPS needs a root certificate loaded into the camera (R5 C: Network Settings, Advanced Settings, FTP Transfer Settings, Read Root Certificate). Canon suggests passive mode when a firewall blocks a transfer. SFTP is on newer bodies (R5 Mark II, R6 Mark II, R3, per Canon's community answer). | The menu items for the server address, port, login and target folder; which of FTP and FTPS a given body shows. |
| Nikon (Z9) | Network menu, Connect to FTP server, Network settings, Create profile: General, Wireless, TCP/IP, FTP. | The FTP step takes the server type, URL or IP address, destination folder and port; a "PASV mode" switch; FTPS: Connect to FTP server, Options, Manage root certificate, Import root certificate. "Auto upload" marks each photo as it is taken (videos are not uploaded automatically); "Overwrite if same name": off adds a number. | The list of server types; how the destination folder is chosen on firmware newer than the manual read. |
| Sony (the Alpha bodies with FTP transfer) | MENU, Network, FTP Transfer, FTP Transfer Func., Server Setting, Server 1 to 9 (some newer bodies call the menu Transfer/Remote). | Display Name (8 characters), Host Name, Port, Secure Protocol (Off, On: FTPES, On: SFTP), Root Certificate Error, Specify Directory, Directory Hierarchy (Standard puts everything in that folder; Same as in Camera copies the card's folder tree), Same File Name, User, Password, Passive Mode (On, or Off for active mode). Newer help guides say active mode is not supported. | Which bodies have which of these items. |
| Fujifilm (X-H2, X-H2S, GFX100 II) | Network/USB setting, Create/Edit connection setting, Create using wizard, FTP transfer. | The X-H2 and X-H2S need the optional FT-XH file transmitter. FTP server settings: server type, address, port, proxy, PASV mode, user name and password or anonymous, FTP optional setting, Root certificate (FTPS), destination Root folder or Specify folder, duplicate file names (Yes overwrites, No adds a number). Auto image transfer order sends new pictures as they are shot. | Whether the GFX100 II needs the transmitter; the other X bodies. |

Sources, read 2026-11-07: Canon, [R5 C advanced user guide](https://www.manualowl.com/m/Canon/EOS-R5-C/Manual/659786?page=536)
and [start.canon](https://cam.start.canon/et/A001/manual/html/UG-02_FTPserver_0030.html);
Nikon, [Z9 reference manual, Connect to FTP server](https://onlinemanual.nikonimglib.com/z9/en/nwm_connect_to_ftp_server_325.html);
Sony, [FTP help guide, registering an FTP server](https://helpguide.sony.net/di/ftp_2620/v1/en/contents/FTP_server_registration.html);
Fujifilm, [X-H2 manual, FTP upload](https://fujifilm-dsc.com/en/manual/x-h2_connection/overview_usage/ftp_upload/).

### What AIM does with the files

- A file the camera is still sending is not imported. AIM looks at the folder every "Seconds between
  batches" (60 by default); a file is ready once its size and modified time are the same at two
  looks in a row, and a job imports only the ready ones. Pictures that arrive while a job runs are
  imported by the next one, and a file is imported once however many batches see it.
- pure-ftpd writes an upload under a hidden name until it is complete (documented by the project,
  not checked here); AIM ignores hidden files in any case, so the common case is covered.
- **A stalled upload is read as finished.** AIM cannot tell a file that has stopped growing from one
  whose camera has paused. If a visible file keeps the same size and modified time across two looks
  in a row, for example because the link stalled for longer than the interval, it is ready and a
  job imports it partial. The server's hidden temporary name does not help for a stall inside a
  file the server already shows. A camera that sends over a slow or flaky link wants a longer
  interval ("Seconds between batches" is at least 15, 60 by default); a partial file is then in
  the destination and a later complete version, which has another size and time, imports again as
  a changed file.
- A continuous folder is walked whole every interval, and an FTP folder is never pruned by AIM, so
  the walk grows with the pictures. See [operations.md](operations.md#folders-that-keep-receiving-files).
- The card reads "Receiving — N ready, M settling" while files are still arriving, and a batch is
  one job on the Jobs page. [operations.md](operations.md#folders-that-keep-receiving-files)
  has the details.

## Stopping

This section is about the image; a native Windows run stops as [Windows, Stop](#stop) says. For the Linux images `docker stop` sends SIGTERM. The worker gives a running import 30 s to finish the current file and
marks anything still running `failed (interrupted)`. When it had to mark a job, the job's
`job.problem` notification gets up to 5 s more to go out; then the worker closes and exits. The web
exits within about a second of SIGTERM, so the UI is down while the worker uses that time. The
compose file sets `stop_grace_period: 40s` because Docker's default of 10 s would kill the worker
part way through. If you write your own compose file, use 40 s as well: `start.mjs` kills what is
still running at 38 s, and a grace of 38 s or less can cut the worker's close short.

If the web process dies on its own, `start.mjs` starts it again after 1 s, then 2 s, 4 s and so on up to 30 s between tries (the
wait starts over once the web has stayed up for a minute). The worker is not touched, so a running import carries on while the UI
is down; the log shows `restarting in … ms` for each try. While the web is waiting to restart, or if it cannot start at all, the
container's health check (`/api/health`) fails and `docker ps` shows it unhealthy. `restart: unless-stopped` does not act on
health, so nothing restarts the container for a web that stays down; fix the cause (the log names it) or restart the container
yourself. If the worker dies on its own, `start.mjs` stops the web and the container exits non-zero, so
`restart: unless-stopped` brings both back. Restarting the whole container still ends a running import as
`failed (interrupted)`.

If `start.mjs` itself is ended outright (`kill -9`, an out-of-memory kill), the worker and the web server do not stay behind: each holds a pipe the supervisor made as its standard input, and the worker stops as it does for SIGTERM and the web server exits when the pipe ends ([The desktop switches](#the-desktop-switches), `AIM_PARENT_WATCH`).

## Upgrading

### To 1.19.17

`1.19.17` is the release the final review and its wave make, and **it is not released yet as this is written**: the next push of the sprint's branch is released as `1.19.17` (by Jenkins' plain build, which makes no installer), and a platform build of it then makes the Windows installer and zip the owner tests (D121); until that build has run, `1.19.15`'s installer is the newest. `main` and `:latest` stay at `v1.18.6` until the app has been installed and tested by hand (D121). Nothing in it needs a setting or a migration, with one exception below for anyone who set `AIM_DESKTOP=1` by hand on Linux.

**If you run AIM on Linux (the server image, or natively):** nothing changes, with one exception. **The desktop app is Windows-only (D144).** The Linux desktop build, its smoke stage and the Linux code of the desktop shell and of the worker are removed, and the Linux desktop app is to be built anew, as an AppImage, in the sprint after this one. On Linux, run the server image ([First run](#first-run), [The two images](#the-two-images)). The exception: **`AIM_DESKTOP=1` is for the Windows app only now.** A worker started with it on Linux or macOS exits with code 1 and the sentence "the AIM desktop app runs on Windows only; on Linux, run the server image (docker)". Up to `1.19.16` [The desktop switches](#the-desktop-switches) documented it as something a person could set by hand on Linux (per-user folders under `~/.local/share/aim`, any folder allowed); if you did, remove the variable and set `AIM_CONFIG_DIR` and `AIM_ALLOWED_ROOTS` yourself. The Linux server image, the supervisor, the Linux tools pipeline (`tools:fetch`'s Linux keys, the lane's `--bundled` pass) and the `block` and `ptp` sources are untouched.

**If you use the Windows app** (what the next installer will hold; none of it has been shown in an installed app, and the platform build is what first builds it):

- **The window reloads a page that crashed or failed to load.** Before, a page that crashed left a blank window for good, and a hidden window stopped notifying. Now the app loads the page again, at most 3 times in 60 seconds, and only then shows a page of its own, "AIM's window stopped working. AIM itself is still running, and an import that is running goes on until you close this window. Then start AIM again." ([When it does not start](#when-it-does-not-start)). Proved with stand-ins only.
- **A stop that arrives while the app is starting no longer leaves AIM running.** A quit, a closed window or `--quit` landing in the instant the app read the lock file's token used to start the server and leave "Stopping AIM…" on the window for good.
- **Settings, Account has Change browser password and Sign out all browsers in the window (D145)** ([The window and the sign-in](#the-window-and-the-sign-in)): the window asks for no old password, so a forgotten browser password is reset from the window, and Sign out all browsers ends every browser session, whoever's. The two environment variables stay as the fallback.
- **Settings, Tools says "Checking…" until the worker has made its first report (or, when every report so far has failed, "The worker could not check the tools: <message>"), and names a bundled program that is missing from the install** ("it came with AIM, so install AIM again, or put the program in the tools folder") instead of sending an installed app to a fetch command it does not have ([operations.md](operations.md#the-tools-report)).
- **A relative `AIM_CONFIG_DIR`, `AIM_IMPORT_ROOT`, `AIM_LOG_FILE`, `AIM_BUNDLED_TOOLS_DIR` or `AIM_HELPER_PATH` is refused with a sentence** instead of being read in two folders; `AIM_LOG_FILE` now also moves the app's failed page and the tray's log folder. The app writes its own `shell.log` beside `aim.log` ([The folders](#the-folders)), keeps the loopback address out of a proxy (`NODE_USE_ENV_PROXY=1` gets `127.0.0.1` added to `NO_PROXY`: defensive, not run against Electron's Node here) and turns the window's spell checker off.
- **The shell's two pages are unpacked and the `GrantFileProtocolExtraPrivileges` fuse is off** ([What is in it](#what-is-in-it), the fuses bullet). The final review asked for it before a public release; **nobody has run it in a packaged app**, and if the platform build's smoke finds a page with no text the change is reverted and the fuse recorded as one that stays on (R1443).
- A lock file whose token is not the shape AIM makes (a lower-case UUID) is taken as held, and no pipe named after it is asked (the app's reader and the worker's agree).

**For everyone** (the image included), small: the first alignment run of a focus stack or an HDR merge reads at most the first 8 MiB of a picture to learn its size (a picture whose size is not in them gets the long bound, as before); a drop folder's after-import step forgets what it had learned about the folder a file landed in (and the folders above and below it) once the file is there; `/api/state`'s `health` has `tools_checked`, an optional `tools_error` (why every report so far failed, one plain line cut to 200 characters; absent otherwise) and a missing tool may carry `shipped` ([api.md](api.md#state)). The lane image's apt steps changed (retries and time-outs), so the first `preflight:linux` or `preflight:lane` after this release rebuilds the lane image once, with its downloads, on each machine.

### To 1.19.16

`1.19.16` was **released by Jenkins build 41**, a plain build of `6f2a6c51` that the owner started by hand (SonarQube's quality gate OK; the Release stage's last line says "released v1.19.16 (6f2a6c51): git tag v1.19.16, registry :6f2a6c51 + :1.19.16"). Build 40, the plain build of the same commit that the push started, failed in the image build: `apt-get update` in the Dockerfile's runtime stage could not reach `deb.debian.org` ("connection timed out"), so it made no tag and consumed no version, and build 41 made it. A plain build makes no installer, so `1.19.16` has none: **the last installer and zip are `1.19.15`'s** (build 39). It is the removal of the Linux `.deb` (D140) and the sprint's workflow records leaving the repository (D141) ([CHANGELOG.md](../CHANGELOG.md)). Neither changes anything a user installs or runs; the second changes what a clone of the repository holds (the plan and the rulings register are kept outside it, and `test:scripts` no longer checks that a ruling number cited in a comment exists). `main` and `:latest` stay at `v1.18.6` until the app has been installed and tested by hand (D121).

**The Linux `.deb` is removed (`1.19.16`).** The owner decided on 2026-12-03 (D140) to make no Debian package of the app: AppImages are the Linux desktop's standard, and the Linux app will ship as one in the sprint after this. Nothing a user ever installed goes: no Jenkins lane built or archived a `.deb`, it was built only by the local gate's package stage. What goes is the package and everything that existed only for it: the packager's `deb` target, its Depends and Recommends, the maintainer scripts that asked a running AIM to stop, the AppArmor profile, the packager's `fpm` and 7-Zip archives in the lane image, and the gate's read-back and install tests in `debian:12` and `ubuntu:24.04`. What stayed in `1.19.16`, and went in `1.19.17` ([To 1.19.17](#to-11917)): the Linux app built as an unpacked folder (`build:desktop --target=linux --dir`) and started by the gate's Linux half in a container (`preflight:linux-app`). The Linux tools that `tools:fetch` unpacks from Debian packages are not the app's package and are unchanged. **There is nothing to change and nothing to migrate.**

### To 1.19.15

`1.19.15` was **released by Jenkins build 38 (2026-11-28, 14:20Z to 14:52Z; the tag `v1.19.15` on `a3002aaa`), and its Windows installer and zip were archived by build 39** (`BUILD_PLATFORMS` on the same commit: SUCCESS after 118 minutes, at 16:51:52Z; `AIM-1.19.15-win-x64-setup.exe`, 274055391 bytes, and `AIM-1.19.15-win-x64.zip`, 406135470 bytes, with `SHA256SUMS`, in `aim-desktop/`). It is Task w4hand's change to the Windows lane's hand-over and the documents of builds 35 to 37 ([CHANGELOG.md](../CHANGELOG.md)). `main` and `:latest` stay at `v1.18.6` until the app has been installed and tested by hand (D121). **There is no setting to change and no migration, and it changes nothing a user runs.** It changes how the build is made: the Windows lane's `Windows app: hand over` has 45 minutes (it had 15, which ran out in build 37), prints the size of what it stashes and its own seconds and MB/s, and a stage of the lane that runs out of its bound ends with an error naming it (`<stage> did not finish within <n> minutes`; a failure by design, probes 2 and 3 showed the message and ended SUCCESS, so no probe showed a build's own result) where build 37 ended ABORTED naming the lane's outer bound; the lane's total is 384 minutes (it was 354). Before build 39 the newest installer on a build page was `1.19.12`'s (build 30). **Build 39 is the first platform build that ran the hand-over's new lines, and its console shows**: `hand over: stashing 648.7 MB (680190861 bytes) of aim-desktop/ and aim-desktop-record.json`, then `hand over: stashed 648.7 MB in 971.0 s (0.67 MB/s)`, inside the 45 minutes (the stage printed `Timeout set to expire in 45 min`); 971.0 s is 16.2 minutes, which is more than the 15 build 37 had. The controller had measured the link from the agent at 0.73 MB/s for 100 MB (why it is slow is not known; the owner's server work); build 39's own figure is near it, from one run. The stage's named error for a stage that runs out has not been seen in a build (build 39 did not run out). Build 38 made the tag (its console: `[new tag] v1.19.15 -> v1.19.15`); build 39's release step printed "tag v1.19.15 already on HEAD" and re-pushed the same two registry tags with the same digest, though its last line, "released v1.19.15 (a3002aaa): git tag v1.19.15, registry :a3002aaa + :1.19.15", is the same text as build 38's. The installer in build 39 is the one to install and test (D121); the owner has not said that the test is done.

### To 1.19.14

`1.19.14` was **released on 2026-11-28 by Jenkins build 36** (the plain build of `be4ce83e`: SUCCESS after 35 minutes; the tag is on `be4ce83e`) **and has no installer and no zip**: its platform build, 37, passed every test stage of the Windows lane and was aborted in the hand-over, whose stash ran out of its 15 minutes ([the lane](#the-windows-apps-lane)). It is the release of the sprint's branch that joins the Linux waves' line to the release line (R1430) and carries the fixes that builds 33 to 35 and the Linux gate asked for ([CHANGELOG.md](../CHANGELOG.md)). `main` and `:latest` stay at `v1.18.6` until the app has been installed and tested by hand (D121). **There is no setting to change and no migration.** What it changes for someone who runs AIM:

- **The Linux app's package, a `.deb` (x64)**, was built and read by the gate in containers; no build page ever held one and it was never installed on a desktop. **It was removed in `1.19.16`** (see above): the Linux app will ship as an AppImage, and until then the server image is the way to run AIM on Linux. The card reader on desktop Linux (`AIM_DESKTOP=1` made the card source `volumes`: the removable volumes the desktop mounted, a present but unmounted card mounted read-only through `udisksctl`) was built and tested with stand-ins, never tried with a card, and **it was removed in `1.19.17` with the rest of the Linux desktop code (D144)**: the worker's tools list no longer has `udisksctl` and a worker started with `AIM_DESKTOP=1` off Windows refuses to start. The Linux server image's `block` source is unchanged.
- **The Linux app bundles no `gphoto2`** (D131; there is no Linux app since `1.19.17`, D144) and uses the distribution's: without it a USB camera source says "Needs gphoto2, which is not installed. To install: sudo apt install gphoto2" while everything else works. Nothing of gphoto2 is bundled; its libraries and the camera rules are the distribution's.
- **On Linux, a taken web port is named and a leftover AIM of your own is ended** (D133 (b); this was the Linux app's shell, which `1.19.17` removed, D144; the Windows app does the same through PowerShell): at the start, AIM reads from `/proc` which program holds its web port without talking to it; a leftover AIM of the same user (this install's server Node, an orphan, no live AIM holding the config folder) is ended by SIGTERM and the saved port kept, and any other holder is named on the failed page (a socket that cannot be read is named by its port only). Before, a Linux AIM stepped around a taken port and ended nothing.
- **The worker's log says why a tools report failed** (`health check: the tools report failed: <message>`, `health check: the settings could not be read: <message>`, `health check failed: <message>`, each once per distinct message): a failed first report used to show as an empty tools list with no word (the cause of Jenkins build 33's failure was not readable).

It also changes testers' infrastructure only: the app smoke's first start waits for the worker's tools report, its relaunch-during-a-quit step plugs one 4 GiB photo and needs up to 8 GiB of free disk for a while, and, until `1.19.16`, the Linux smoke made the relaunch demands too ([testing.md](testing.md#the-apps-smoke-preflightapp)); its script tests skip where the machine is root or lacks a program, which the Jenkins controller's container is. One change is not infrastructure: `tools:fetch`'s downloader closes a download it refuses (a 404, a length over the cap, a redirect it will not follow) instead of reading the rest of its body in the background; nothing visible changes for a download that is accepted (a redirect that is followed also has its body closed instead of read). **Shown in builds 36 and 37:** the waves' tests on the controller (build 36: 3127 tests, 3124 passed, 0 failed, 3 skipped) and the relaunch step with the 4 GiB copy on the agent (the old stop took 33341 ms in build 37, one run; the Linux gates' runs: 11796 ms and 15627 ms). **Not shown yet:** an installer of `1.19.14` (there is none), and the Linux app on a real desktop.

### To 1.19.13

`1.19.13` was **released on 2026-11-28 by Jenkins build 32** (the plain build of `d7b6086b`: SUCCESS after 28 minutes; the tag is on `d7b6086b`) **and has no installer and no zip**: its two platform builds, 33 and 34, failed in the Windows app smoke ([the lane](#the-windows-apps-lane)). It is the release of the sprint's branch that follows the controller's investigation of the killed AIM.exe's slow exit and the owner's decisions of 2026-11-27 and 2026-11-28 (D130 to D137, [CHANGELOG.md](../CHANGELOG.md)). `main` and `:latest` stay at `v1.18.6` until the app has been installed and tested by hand (D121). **There is no setting to change and no migration.** What it changes for someone who runs AIM:

- **A launch of AIM that finds an AIM still closing waits for it and starts** (the Windows app; D134). In `1.19.1` to `1.19.12` a launch soon after AIM was killed or crashed, or while the window shows "Stopping AIM…", ended silently, as a second launch does, and starting AIM again worked. Now the new launch asks the running AIM whether it is alive (a running AIM answers within 3 seconds by writing a small file, `launch-acks/<id>`, in AIM's data folder) and, when nothing answers, shows a box **AIM is still closing** with one button, **Cancel**, and starts by itself as soon as the old AIM has gone, for up to 90 seconds; Cancel closes it with no AIM started by this launch; after 90 seconds a box says "AIM could not start: a previous AIM did not finish closing within 90 seconds. Wait a moment, then start AIM again." (with, on Windows, "If AIM's window does not respond, end AIM in Task Manager.") and the launch ends. A start at sign-in waits the same way with no waiting box. A launch that reaches a running AIM still just shows that AIM's window, as before. **Quit AIM before updating:** an AIM older than `1.19.13` that is still running never answers, so a `1.19.13` AIM started beside it waits the 90 seconds and shows the error box, and the old window is raised again and again meanwhile (the design reader's reading of the code; not run). The Windows installer quits the installed AIM first, so an upgrade through it is not affected; start the new AIM only after the old one is gone. **Not shown:** any of it in the built app; the smoke's steps (below) are what will show it on the agent.
- **Next's image optimiser is off** (D133a): the web's route `/_next/image` answers 404, signed in or not, in the image and in the app, and nothing in AIM uses it. [CHANGELOG.md](../CHANGELOG.md) says what the releases before it exposed (with sign-in on, an unauthenticated endpoint that did nothing; with sign-in off and `AIM_PUBLIC_URL` unset, a way for anyone who could reach the port to make the web run its image library on AIM's own thumbnails, read from the code and not measured; with it set the request would probably be refused, an inference). The web's copy of that library is still in the image and the app, because Next's own trace needs it; it is never loaded.
- **The first alignment run of a focus stack or an HDR merge is bounded by the pictures** (D133c): `min(20 minutes, max(2 minutes, 10 x 312 ms x megapixels x shots))` where the largest picture's megapixels count; a picture whose size cannot be read keeps the 20 minutes; the retry with `-t 5` keeps its 20 minutes ([operations.md](operations.md#focus-stacking)).
- **On Windows the config folder is made private by the account of AIM's own token** (not `USERDOMAIN` and `USERNAME` of the environment, which in an ssh session name an account that does not exist): the folder is as private as before. If `whoami.exe` cannot be run, a default folder stops the start with a sentence that says so ([Folders and their privacy](#folders-and-their-privacy)).

It also changes testers' infrastructure only: the app smoke's kill run samples the killed AIM.exe while it waits, says whether Defender's real-time protection is on, starts the app again at once after the kill, and has two more steps that prove the waiting launch ([testing.md](testing.md#the-apps-smoke-preflightapp)). **Shown on the agent so far (build 34, 2026-11-28, the first with Defender off and at 6 GB):** the second launch was acknowledged and a restart made at the kill was refused the lock, waited and started; the relaunch during a quit failed, because the old AIM's stop (5010 ms, read from the log's order: the failure sentence carries no number) ended before the launch asked for the lock (`1.19.14` changes that step). **Defender was not the cause of the slow exit** of a killed AIM.exe (44049 ms with it off, in build 34's one run; Smart App Control was not excluded); the owner may turn it back on. **Not shown:** the relaunch during a quit on the agent, and an installer of `1.19.13`.

### To 1.19.12

`1.19.12` was **released on 2026-11-27 by Jenkins build 30**, the platform build of `8b4fc5ef` (SUCCESS after 134 minutes; the tag is on `8b4fc5ef`; it archived the first installer and zip, [the lane](#the-windows-apps-lane)); build 31, the plain build of the same commit, was SUCCESS after 26 minutes ("tag v1.19.12 already on HEAD — a rebuild of the release") and made no Windows app. It is the release of the sprint's branch that answers what the platform build of `v1.19.11` (Jenkins build 28) showed. Build 28 failed in the app smoke's kill run on the build agent, before any installer was built, so again no installer exists; the plain build 29 of the same commit made the tag `v1.19.11`. `main` and `:latest` stay at `v1.18.6` until the app has been installed and tested by hand (D121). **There is nothing for you to do and nothing a user runs changes**: no setting, no migration, no change to the image, to Linux or to the app. It changes the app smoke's kill run only: the restart after the kill now begins when the smoke sees the killed AIM.exe's own exit (up to 60 seconds; the smoke prints how long it took and whether the process is still in the process listing then), where `1.19.10` waited for the process to leave the listing, which did not happen within 60 seconds on the agent in build 28 although the old run's supervisor had stopped in about 8.5 seconds ([testing.md](testing.md#the-windows-app-lane)). Why the agent lists a killed AIM.exe for so long is not known. **The limit of the app recorded in `1.19.10` was unchanged in this release (`1.19.13` removes it, above):** how long the window lasts in which a launch right after a killed or crashed AIM can end silently is not known. **Shown on the agent by build 30:** the smoke saw the killed AIM.exe's own exit 36975 ms after the kill and printed that it was no longer listed, the restart that began then loaded the app signed in, and the whole smoke passed ("preflight:app PASSED in 16.2 min"). **Not shown:** why the exit takes that long, and a restart refused the lock after the exit (the restart of build 30 was not).

### To 1.19.11

`1.19.11` was **released on 2026-11-27 by Jenkins build 29** (a plain build of `9d188001`: SUCCESS at 19:16:15Z after 27 minutes; the tag is on `9d188001`; a plain build makes no installer, and its platform build, 28, failed in the app smoke's kill run, so no installer of it exists): it is the release of the sprint's branch that answers what the platform build of `v1.19.10` (Jenkins build 26) showed. Build 26 passed the whole app smoke on the build agent for the first time and built the first installer and zip there, and then failed in the lane's first test stage after the build, on one script test; the plain build 27 of the same commit made the tag `v1.19.10`. `main` and `:latest` stay at `v1.18.6` until the app has been installed and tested by hand (D121). **There is nothing for you to do and nothing a user runs changes**: no setting, no migration, no change to the image, to Linux or to the app. It changes test code only: the fetch test of a killed run's leftover folder (`scripts/tools-fetch.test.mjs`) and two tests of the config folder's lock (`apps/worker/src/config-dir.test.ts`) state their clocks from the real modification time of the file they compare with, so that a slow machine cannot fail them ([testing.md](testing.md#the-windows-app-lane)). **Not shown yet:** that the lane's `test:scripts` passes on the agent after the change (build 28 failed in the smoke and never reached it), and anything of the lane after that stage there (the next platform build that gets through the smoke).

### To 1.19.10

`1.19.10` was **released on 2026-11-27 by Jenkins build 27** (a plain build of `8f7c42c1`: SUCCESS at 17:52:43Z after 27 minutes; the tag is on `8f7c42c1`; a plain build makes no installer, and its platform build, 26, failed in the lane's first test stage after the build, so no installer of it was archived): it is the release of the sprint's branch that answers what the platform build of `v1.19.9` (Jenkins build 24) showed. Build 24 started the Windows app fully on the build agent, a Windows 11 with nothing but Windows, for the first time, and then failed in the app smoke's kill run; the plain build 25 of the same commit made the tag `v1.19.9`. Build 26 then passed the whole app smoke, kill run included, on the agent (below). `main` and `:latest` stay at `v1.18.6` until the app has been installed and tested by hand (D121). **There is nothing for you to do and nothing a user runs changes**: no setting, no migration, no change to the image, to Linux or to the app. It changes the app smoke's kill run (the smoke ends AIM.exe outright while an encode runs and starts the app again right after): the restart now waits until the killed AIM.exe is no longer in the process listing (up to 60 seconds; the smoke prints how long it took; since `1.19.12` it waits for the process's own exit instead, because the listing did not end within 60 seconds on the agent in build 28), a start that ends while starting says in the failure what Chromium's single-instance code and the launch's own smoke-mode lines printed, and in smoke mode (never otherwise) the shell prints one line when its single-instance lock is refused ([testing.md](testing.md#the-apps-smoke-preflightapp)). **A limit of the app, in plain words, recorded and not changed:** if you start AIM shortly after an AIM was killed or crashed (in Task Manager, say), while Windows is still ending it, the new launch can end silently, as a second launch does (by the controller's reading, because the old one still holds the profile); start AIM again and it works. **How long that window lasts is not known:** build 24 showed a launch end with exit 0 and Chromium's lock line about five seconds after a kill (by the controller's reading, refused the profile's lock); where the window ends was not measured; and in build 26 the killed AIM.exe stayed listed for 44.6 s (about as long as the whole tree's orderly stop took, 45.5 s). Build 24 showed a launch that ended with exit 0 and Chromium's "Lock file can not be created" line, about five seconds after a kill, on the build agent (by the controller's reading of the console and of the kept output, the old instance's lock file was still held; whether the killed process was still listed then was not measured). Whether to make the app tell this case from "another AIM is running" and to retry for a bounded time is for the owner to decide. **Seen in build 26, on the agent:** the smoke's wait for the killed AIM.exe ran (the killed AIM.exe was gone 44627 ms after the kill), the restart then loaded the app signed in, and the kill run and the whole smoke passed. **Not shown:** that the previous run's wait is exercised on the agent (in build 26 the old run had stopped before the restart began, so the smoke said there was nothing to wait for), that a start that ended while starting names Chromium's lines in its sentence, and that the shell's refusal line arrives from the built AIM.exe (no start ended while starting in build 26; the second launch was refused its lock, as the step intends, but the smoke does not log that launch's lines, so whether the refusal line arrived was not read), how long the lock is held after a kill, any installer on a build page, and an install of the app on any PC.

### To 1.19.9

`1.19.9` was **released on 2026-11-27 by Jenkins build 25** (a plain build of `6b44a5ea`: SUCCESS after 27 minutes; the tag is on `6b44a5ea`; a plain build makes no installer, and its platform builds, 22 and 24, failed, so no installer of it exists). Build 22 passed the step that failed in build 20 and failed one step further, at the first start of the app's smoke, and the plain build 23 of the same commit failed in its SonarQube stage for lack of memory on the Jenkins controller (a failed release build makes no tag); build 24 then started the Windows app fully on the build agent and failed in the smoke's kill run (`1.19.10`, above). It is the release of the sprint's branch that answers what the platform build of `v1.19.8`'s candidate (Jenkins build 20) showed, and what build 22 showed after it, and what a measurement on the Linux package showed: the app's smoke was reached nine minutes into build 20 and the program answered 1 at its first `--quit` both times, because, as the controller found it, **AIM did not start on a PC where the system cannot name the Pictures folder**; build 22 showed that fix take effect on the agent (its first `--quit` answered 0 where it had answered 1; its first full start then failed, for another reason); and **AIM's web did not start on a PC that has nothing but Windows**, and **an installed AIM did not know its version**. `main` and `:latest` stay at `v1.18.6` until the app has been installed and tested by hand (D121). **There is nothing for you to do**: no setting, no migration, no change to the image. What changes, for someone who runs AIM:

- **The Windows app is changed to start where the system cannot name the Pictures folder (it took effect on the agent in build 22).** On a PC whose system cannot name the user's Pictures folder (the folder was deleted, or it is registered on a drive or in a folder that is not there), `v1.19.1` to `v1.19.8` would show a box with Electron's own bare words and end, and `AIM.exe --quit`, which the installer runs before it replaces files, would answer 1 every time ("AIM is still running"). Now the code takes the Pictures folder the system cannot name as none: the default import folder is `<your user folder>\Pictures\AIM` and AIM's first start makes the `Pictures` folder as its parent (read in the code, not run on a PC without one; the same rule already applied when Windows named an empty folder). A home folder the system cannot name still ends the launch, and the box now says "AIM cannot find the user's home folder to keep its data in" with the system's words after it. Where the system names the Pictures folder, nothing changes. **Shown:** on the agent in build 22 the first `--quit` answered 0 (it answered 1 in builds 19 and 20), and the shell's report file from that run says `paths.pictures` = `(the system names none: Failed to get 'pictures' path)`, so Electron does throw there for it, and the first `--quit` answered 0 all the same (the first full start then failed, for the next change below).
- **The Windows app is built to start on a PC that has nothing but Windows (shown on the build agent by build 24; on no other PC).** The web's password module, `@node-rs/argon2`, imports two files of Microsoft's Visual C++ runtime (`VCRUNTIME140.dll` and `VCRUNTIME140_1.dll`) that Windows does not carry. In the app of `v1.19.1` to `v1.19.8` on a PC with no such runtime the web did not answer, and AIM showed its failure page ("AIM did not answer within 180 seconds and is being stopped") after three minutes: seen on the agent in build 22, in the unpacked app that the smoke starts, and not in an installed app (the owner had not installed one then); the loader's own cause text on the agent was not measured. Now `build:app` copies the two files beside that module, from the files `tools:fetch` kept from Hugin's installer, so that the installer and the zip carry them: about 19.5 MB more in all with the second copy of the sharp image library's DLLs that the same build adds to the web (its binding lay without them; since `1.19.13` Next's image optimiser, the one place that could load that library in the web, is off, and the copy stays because Next's own trace needs it: it is never loaded at run time, and the app is not smaller for it). They are Microsoft's, under [Microsoft's licence terms](https://visualstudio.microsoft.com/license-terms/vs2022-cruntime/) ([THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md)); the owner decided that the same files are carried for Hugin and dnglab (D128). **Shown:** by Jenkins build 24 on the agent, a Windows 11 with no Visual C++ runtime: the build placed `vcruntime140.dll` (124544 bytes) and `vcruntime140_1.dll` (49792 bytes) beside the argon2 binding and the sharp files beside the web's sharp, said "the native modules of resources/aim meet their imports (6 native modules read)", and the unpacked app's web answered: the window loaded the app signed in, the smoke script signed in as a browser, and the app quit in order. **Not shown:** that it works on any PC but the agent, the installer and any install (the app the smoke starts is the unpacked one). **For someone who builds the app or runs a built folder on Windows:** `build:app` needs the fetched tools to place them, and on a clone whose `vendor\tools\win32-x64\hugin` was fetched before the fetch kept the runtime files `build:app` says so and goes on (the folder is then for a PC that has Microsoft's runtime), `build:desktop` refuses, and `preflight:native` fails before it starts a web that cannot answer; delete that `hugin` folder and run `corepack pnpm tools:fetch` ([Tools on Windows](#tools-on-windows)).
- **An installed AIM, and a native run of a built folder, knows its version (shown by a measurement of the Linux package and by tests; the Windows app on a PC not yet).** The worker's version was `APP_VERSION`, else `dev`, and nothing set it for a built folder (the image sets its own), so the app and `dist/aim` logged `aim vdev starting` and wrote `dev` as the version into every job manifest (`app_version`) and ASC MHL file. From this release `start.mjs` reads the `VERSION` file beside itself once and gives the worker and the web that version as `APP_VERSION`, whatever the environment holds; a folder with no `VERSION` file (the image, a checkout in development) is unchanged, and a `VERSION` file that is no version, or cannot be read, makes one line in the log (`start: the VERSION file beside start.mjs does not hold a version ...`) and leaves the environment as it is. Job manifests and ASC MHL files written by an installed AIM or a native run before this release hold `dev`, and nothing rewrites them; those the image wrote hold the image's version, as before. Nothing to do; if you set `APP_VERSION` yourself for a built folder, the folder's file now wins (nobody is meant to). The web's footer and `/api/health` always showed the version, from the one built into the web.

**Not shown:** the smoke past its kill run on the agent (build 24 failed there, `1.19.10`), `build:desktop`'s installer there and so any installer, and an install of the app on any PC. Tests and the smokes also change (the smoke prints every smoke-mode line of a failed launch and one line with the folders the app reported, its first `--quit` has 440 seconds, both smokes require the worker's start line to name the app's version, and the SonarQube analyzer's heap limit is 3072 MB, not 4096), nothing a user runs ([testing.md](testing.md#the-apps-smoke-preflightapp)).

### To 1.19.8

`1.19.8` was **released on 2026-11-26 by Jenkins build 21** (a plain build of `67aa11b8`: SUCCESS at 10:06:25Z after 28 minutes; the tag is on `67aa11b8`; a plain build makes no installer): it is the release of the sprint's branch that answers what the platform build of `v1.19.7` (Jenkins build 19) showed: the app's smoke was reached on the agent for the first time and failed at its first launch. Its platform build, build 20, then said what had happened, and the code of `1.19.9` is changed for it (above). `main` and `:latest` stay at `v1.18.6` until the app has been installed and tested by hand (D121). **There is nothing for you to do and nothing a user runs changes**: no setting, no migration, no change to the image, to Linux or to the app. It changes what the app smoke says when a program could not be started, and the order of the Windows lane: the app's smoke and the installer build run right after `tools:fetch` and the stamp, a new stage puts the release number back out of the manifests before the tests, and the hand-over's stash of the installer and the zip is the last stage; the lane's bound is 354 minutes (it was 350) ([testing.md](testing.md#the-windows-app-lane)). Build 20 ran this order on the agent as far as the smoke (entered nine minutes into the build); the stages after it have not run there.

### To 1.19.7

`1.19.7` was **released on 2026-11-26** (the tag is on `12900f90`): it is the release of the sprint's branch that answers what the platform build of `v1.19.6` (Jenkins build 16) showed in the test harness. `main` and `:latest` stay at `v1.18.6` until the app has been installed and tested by hand (D121). **There is nothing for you to do and nothing a user runs changes**: no setting, no migration, no change to the image, to Linux or to the app. It changes how the Windows lane and the test scripts behave: a report path on Vitest's command line wins with `CI` set or not, the real-tool lanes give a hook 180 seconds, the app smoke's early-quit limit is what the same run measured for the warm bare quit (the shorter of the first run's two) plus 25 seconds, and the Windows lane's stage bounds are `test:scripts` 30, `preflight:app` 45 and `build:desktop` 60 minutes in a lane of 350 (354 since `1.19.8`) ([testing.md](testing.md#the-windows-app-lane)). Jenkins build 19 ran it on the agent: the report path and the 180-second hooks held (`preflight:lane:native` passed there), the four stage times it measured are in testing.md, and no bound was changed; the app smoke's early-quit limit was not reached.

### To 1.19.6

`1.19.6` was **released on 2026-11-26 by Jenkins build 15** (a plain build of `fda5d4ec`; build 14, the first plain build of that commit, failed in its SonarQube stage and consumed no version): it is the release of the sprint's branch that answers what the platform build of `v1.19.5` (Jenkins build 13) showed. `main` and `:latest` stay at `v1.18.6` until the app has been installed and tested by hand (D121). Nothing in it needs a setting or a migration, and for an install in the image or on Linux nothing changes. For a native Windows run and the desktop app:

- **`tools:fetch` gives Hugin and dnglab Microsoft's Visual C++ runtime files.** It keeps the four files Hugin's own installer carries (`vcruntime140.dll`, `vcruntime140_1.dll`, `msvcp140.dll`, `vcomp140.dll`) beside Hugin's programs, and gives dnglab `vcruntime140.dll` beside its program from Hugin's folder, so that both are meant to start on a PC that has nothing but Windows ([Tools on Windows](#tools-on-windows)). **Shown by Jenkins build 16 on the agent, and on no other PC:** the agent has no Visual C++ runtime, Hugin's installer holds the four files in a folder `System64` of its unpacked image, the fetch kept them and completed dnglab, and all 17 tools then started. **In `v1.19.1` to `v1.19.5` they did not:** on a PC with no Visual C++ runtime Hugin (focus stack, HDR merge, panorama) could not start (Windows' exit 0xC0000135, "a DLL it needs is missing"), and dnglab (the DNG conversion) started only if some folder on the PC's `PATH` held a `vcruntime140.dll`. The focus-stack suite, whose test hook timed out in build 16, is covered by build 19's passing `preflight:lane:native`. **Not shown when `1.19.6` was released, and shown since:** `preflight:app` on the agent past its first launch (builds 19 and 20 failed at the first launch, the cause being a Pictures folder the system cannot name, fixed in the code of `1.19.9`; builds 26, 30, 37 and 39 passed the whole smoke), `build:desktop`'s installer stage there (build 26 built an installer and a zip that were not archived; builds 30 and 39 archived them) and an install of the app on a PC (the owner installed `1.19.12` on the development PC; the hands-on checks of it are still to come). **Still not shown:** a PC without the runtime other than the agent, and a fetch on the development PC, whose owner has yet to fetch Hugin again.
- **If you already fetched the tools** (a clone's `vendor\tools`): `tools:fetch` refuses the Hugin folder as not current and leaves it alone. Delete `vendor\tools\win32-x64\hugin`, then run `corepack pnpm tools:fetch` (it fetches Hugin with its four files and in its last pass completes dnglab with no download: build 16 saw a fetch of both on the agent; a fetch on your PC has not been seen, nor the completion of an old dnglab folder), then `corepack pnpm tools:pe-needs`, which must say `ok` for every tool. `corepack pnpm build:app` (and so `build:desktop`) now fails on an old Hugin folder and says the command.
- **A job's log says what 0xC0000135 is:** `<tool> exited with code 3221225781: Windows could not start it: a DLL it needs is missing (0xC0000135)`.

### To 1.19.5

`1.19.5` is wave 3 of Sprint 19 and **was released on 2026-11-25 by Jenkins build 12**, a plain build of the branch; its platform build, build 13, failed at Hugin, so no installer of it exists, and [`v1.19.6`](#to-1196) fixed it (`v1.19.4`, released 2026-11-21 by Jenkins build 10, is a test fix: the worker's 4 GiB camera-transfer test has a 120 s bound where the two-core Windows agent could not meet 20 s; nothing a user runs changed in it). It is a release of the sprint's branch: `main` and `:latest` stay at `v1.18.6` until the app has been installed and tested by hand (D121). Nothing in it needs a setting or a migration. Most of it is the desktop app's (the tray, start at sign-in, notifications, other devices, another program on AIM's port, the stop's timing: [The desktop app](#the-desktop-app)). For an install in the image, on Linux or in a native Windows run these are the changes:

- **rclone's service has a password of its own, and a port that can move.** The worker starts `rclone rcd` with a user name and a password made anew for each start (192 random bits each, in the child's environment as `RCLONE_RC_USER` and `RCLONE_RC_PASS`, never on its command line, kept in memory only), and no longer with `--rc-no-auth`: the service could read and write every remote of `rclone.conf`, and before this release any program on the computer that could reach `127.0.0.1:5572` could use it. The port is `5572` when it is free and, when another program holds it, one free loopback port found at that moment (one retry); each later start asks for `5572` first again. AIM sends the password only after rclone has said on its standard error that it listens on the address it was given, and a service that refuses it is replaced at the next call. Nothing to set. In the log: `rclone rcd could not use 127.0.0.1:5572 (its port is held by another program); starting it on 127.0.0.1:<port>`, then the usual `rclone rcd answered on <address> after N ms (pid P)`. [operations.md](operations.md#one-rcd-for-every-instance) has the rest; with `NODE_USE_ENV_PROXY=1` and no loopback entry in `NO_PROXY` the calls, which now carry that password, would go to the proxy: [Behind a proxy for AIM's own requests](#behind-a-proxy-for-aims-own-requests).
- **A supervisor under a parent link ends AIM when its web server ends, and speaks on its standard output.** With `AIM_PARENT_LINK=stdin` (the app sets it; nothing else does) a web server that ends on its own is no longer started again after 1 to 30 s: the supervisor writes the status line `@aim {"type":"web","state":"ended"}` as its first act, stops the worker in order (a running import gets its 30 s), and exits with code `70`. It also reads the lines `lan on` and `lan off` and starts and ends the door that serves other devices ([Other devices](#other-devices)); its standard output carries `@aim ` lines, one JSON object each, and nothing else. In the image and in a native run nothing changes: a web that ends is started again as before, and nothing is written to standard output that was not.
- **A stop of the supervisor on Windows no longer waits out the kill delay for a worker that is not up yet.** A stop that reaches the supervisor (Ctrl+C or Break in its console, a termination signal, the app's `stop` line on the link) asks the worker again every 200 ms for up to 10 s while its token file is missing or its port refuses, and then ends the worker through the handle the supervisor holds (an early close of the app took 35 to 37 s before and took 0.6 to 1.8 s in the app's smoke). What a worker that was cut there leaves is the same as after a crash: the next start recovers it ([operations.md](operations.md#how-a-stop-reaches-the-worker)).
- **New variables of the supervisor, for the app and its tests only:** `AIM_DOOR_PORT` (the door's own, set by the supervisor for the door), `AIM_START_DOOR_CMD` and `AIM_START_ASK_WAIT_MS` (tests; the app's server environment drops every `AIM_START_*` name).

### To 1.19.1

`1.19.1` is the second release of Sprint 19 and the first with the Windows desktop app ([The desktop app](#the-desktop-app); `1.19.1` itself put no installer on a build page; the first to do so is `1.19.12`, [To 1.19.12](#to-11912)). It is a release of the sprint's branch: `main` and `:latest` stay at `v1.18.6` until the app has been installed and tested by hand (D121). Nothing in it needs a setting or a migration, and for an install in the image, on Linux or in a native Windows run these are the changes:

- **The sign-in of an install that is not the app does not change.** The window's sign-in needs `AIM_DESKTOP_SECRET`, which only the app sets; without it every sign-in, the setup page and the login page behave as before, and the setup page is still open for the first user. The one thing a browser or a script can see is a new route, `GET /api/desktop/proof`, that answers 404 ([api.md](api.md#the-desktop-apps-window)).
- **The folder list answers a typed address.** Browse on a folder field whose value is an address (anything that starts with a scheme and a colon, `s3:bucket`, `rest:https://host/`; `C:\` is not one) now opens the allowed folders and leaves the typed value alone, where it answered with an error. restic's repository field is now a folder field (`widget: 'dir'`), so a browser shows its Browse button too; a typed address is saved as typed and is judged by restic's own check as before ([plugins.md](plugins.md)). The LUT field is unchanged in a browser.
- **The web server writes nothing into its own folder while it runs.** Next kept a page cache in `.next/server/route-cache` there (`isrFlushToDisk`); it is now kept in memory, in the image and in a native run as well. The first request of the 404 page after a start is rendered again instead of read back.
- **A build folder can carry AIM's own Node.** `corepack pnpm build:app --with-node` adds `node\` (`node.exe` and its `LICENSE`); without the flag the folder is as before. `corepack pnpm tools:fetch` fetches Node with the others and alone with `--only=node`, `--to=<folder>` names the tools folder, and nodejs.org is a fourth allowed host (for Node only). Node is not a tool: it is in no tools report and no `tools\` folder ([Building the app from a checkout](#building-the-app-from-a-checkout)).
- **`AIM_PLATFORM_IMAGES=off` also removes the Windows app** from a build that does platform work, not the arm64 image alone ([The two images](#the-two-images)). The build parameter `BUILD_PLATFORMS` asks for the app as well.
- **`build:app` no longer fails on two versions of one package when only one is depended on.** The web's output can hold a second version of a package that only pnpm's hoisting folder leads to (a fallback no package declares); the flat `node_modules` keeps the version the output depends on, says in one line which version it left out, and still fails the build when packages of the output depend on both (`scripts/build-app.mjs`). The image does not use this script.
- **A supervisor under a parent link ends itself at the latest 5 seconds after its kill delay.** With `AIM_PARENT_LINK=stdin` (the app sets it; nothing else does) a stop that cannot end its children no longer waits for ever: 38 s after the stop began the supervisor ends what is left by force (as before), and 5 s later it writes `start: stop: the supervisor's own bound (43000 ms) ran out with N child(ren) still running: ending now, exit 1` and exits. Without the link nothing changes ([operations.md](operations.md#how-a-stop-reaches-the-worker)).

### To 1.19

`1.19.0` is the first release of Sprint 19, which prepared the ground for a desktop app (the first release of the Windows app is `1.19.1`, [To 1.19.1](#to-1191)). Nothing in it needs a setting or a migration. For an install on Linux or in the image these are the changes:

- **Two images, not three.** The Windows container image of `v1.18.2` to `v1.18.6` is gone, and no `-win` tag is pushed any more ([The two images](#the-two-images)). The build parameter that asks a branch build for the platform image is now `BUILD_PLATFORMS` (it was `BUILD_PLATFORM_IMAGES`); a branch learns the new name from its first build. Nothing about the Linux x64 or arm64 image's tags changes.
- **One HEIC decoder.** The HEIC/HEIF to JPEG transform decodes with the decoder built into AIM (libheif 1.23.5 as WebAssembly, `libheif-js`) on every system, the image included. The image no longer installs `libheif-examples`, so it has no `heif-convert`, `heif-info` or `heif-enc`, and no program is needed for the transform: Settings, Tools no longer lists libheif's programs, and its "Built in on this system" row is gone (`health.tools[].builtIn` is gone from the API, [api.md](api.md#state)). What it costs: on a Linux machine the whole transform of a photo-sized picture took 2.0 to 2.8 times as long as it did with `heif-convert` (measured once, on a development PC's Docker; [operations.md](operations.md#heic-and-heif-to-jpeg) has the figures and what they do not say). A 4032 x 3024 picture took about 1.8 s instead of 0.9 s. A picture that is a grid of tiles with the colour description on the grid item only, which `heif-convert` 1.15 turned out with the wrong colours, is now read right on Linux too.
- **The same tool arguments everywhere.** ffmpeg's timelapse run always gets `scale=out_range=tv` and `-frames:v <number of pictures>` (the two additions were Windows-only until now), so a timelapse from Debian's ffmpeg 5.1 is made with the same arguments as one from ffmpeg 9. Every `align_image_stack` run AIM makes (the focus stack's, with `-m`, and the HDR merge's) is run once as before and, when it does not succeed (it fails, it runs past its bound, or it exits 0 and writes a different number of pictures than there are shots), once more with `-t 5`. The first run's bound is scaled to the pictures since `v1.19.13`: `min(20 minutes, max(2 minutes, 10 x 312 ms x megapixels x shots))`, the megapixels being the largest picture's, and 20 minutes when a picture's size cannot be read; the retry keeps its 20 minutes. A stack that fails both times therefore takes up to 26.2 minutes before it is reported for 5 shots of 24 MP (a first bound of 374.4 s, which the log rounds to 375 s, and the retry's 20 minutes), and up to 40 minutes only for a bracket whose picture sizes cannot be read (before `v1.19.13`: up to 40 minutes for every bracket). A cancel is never retried. The job log says so ([operations.md](operations.md#hdr-merge)).
- **A drop folder is proven writable by writing a file.** Saving a drop folder source whose After import is `move` or `delete`, and each scan and each After import step of one, makes and removes a hidden file `.aim-write-test-<16 hex digits>` in the folder. Windows no longer answers "writable" for every folder, and a Linux folder mounted read-only or read-write is told by what the system says about the file. The save now says `AIM cannot write to <folder>: <the system's reason>` where it said `The drop folder is read-only; …`. A source set to keep never writes to the folder on its own (a card rule that says move or delete tests it too). A synced folder (Syncthing, a cloud client) sees the hidden file for a moment ([operations.md](operations.md#after-import-move-or-delete)).
- **A fix for a defect in released versions.** The step that moves a file after its import could, before this release, move a file out of the drop folder when a link (a symbolic link on Linux, a junction on Windows) stood where a not yet existing subfolder of the done folder was to be made: the proof that the folder was inside the drop folder was made before the folder existed and trusted afterwards. The step now proves a folder inside the drop folder after it exists, before it moves a file into it, and looks again at where the file landed (see [operations.md](operations.md#after-import-move-or-delete)). No file was lost: it landed where the link pointed.
- **A killed supervisor leaves nothing on Linux.** In the image and in a native Linux run the supervisor (`start.mjs`) now gives each of its children a pipe as its standard input; the worker and the web server end when it ends, however it ended, even with `kill -9`. Before, a killed supervisor left the worker (which kept the lock, so the next start said "AIM is already running") and the web server (which kept its port). `docker stop` and `node start.mjs stop` are unchanged. The new variables behind it are in [README.md](../README.md#environment-only) and [operations.md](operations.md#how-a-stop-reaches-the-worker).
- **A tool that was adopted by a per-user service manager is ended too.** When a job is cancelled or a tool passes its time-out, a descendant of the tool that the system's `systemd --user` had adopted used to survive the SIGKILL; where `/proc` exists (every Linux system) a process is now identified by its pid and its start time, so it is ended ([operations.md](operations.md#how-a-tool-is-ended)).
- **Desktop switches.** `AIM_DESKTOP=1`, `AIM_IMPORT_ROOT` and `AIM_ALLOWED_ROOTS=*` exist as switches of the server, which the desktop app sets. Unset, nothing about a Linux install or the image changes ([The desktop switches](#the-desktop-switches)).

### To 1.18

AIM now also runs natively on Windows ([Windows](#windows)). On a Linux install these are the changes:

- A folder or file name that Windows reserves (`CON`, `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`, `COM0` to `COM9`, `LPT0` to `LPT9`, and
  `COM¹` to `COM³`, `LPT¹` to `LPT³`, in any case, alone or before an extension) gets a `_` in front at the destination (`AUX.JPG` is
  copied as `_AUX.JPG`), because a Windows machine may read the share. Nothing else about a name changes ([operations.md](operations.md#making-the-names-safe)).
- A rename into place that fails with `EPERM`, `EBUSY` or `EACCES` is retried for about a second before it fails, and emptying the work folder
  at start-up retries a few times (Node's own `rm` retry).
- A second AIM started on the same config folder prints "AIM is already running on this config folder (process N)" and exits with code 3
  instead of running; the lock is `aim.lock` in the config folder ([operations.md](operations.md#one-aim-per-config-folder)). A lock a crash
  left behind is taken over when its process is gone; the limits (a reused process id) are in operations.md.
- AIM looks for each outside program in `<config folder>/tools` (`AIM_TOOLS_DIR`) before `PATH`; the folder is empty unless you fill it, so
  nothing changes until you do. The Dashboard's status strip shows "N tools missing" and Settings has a Tools section
  ([operations.md](operations.md#tools)). A restic repository `rclone:` is started with `-o rclone.program=<path>` only when the rclone comes
  from the tools folder.
- On shutdown, and when a settings change restarts it, the rclone daemon is asked to quit before it is signalled, and a tool that outlives its
  own time-out is now ended together with everything it started, not only itself.
- The worker has a `POST /shutdown` route (the same stop as SIGTERM; the image does not use it) and listens on the port of `AIM_WORKER_URL`
  (8001 in the image, as before). `node start.mjs` with any argument other than `stop` prints a usage line and exits 2; the image passes none.
- `GET /state` carries `health.tools`, `GET /fs/dirs` carries `platform`, and a `PUT /api/settings` answer can carry `warnings`
  ([api.md](api.md#reading-and-saving-the-settings)).
- (1.18.1) A file on a card whose modified time moved by a whole number of quarter-hours, up to 26 hours, since it was imported (a clock or time-zone change on the PC
  that reads a FAT or exFAT card) is read once and recognised by its checksum instead of being imported again; a file whose bytes differ is imported as before
  ([operations.md](operations.md#a-cards-history-across-clock-and-time-zone-changes)). The Cards page's file count, and the number Forget history and Delete card report,
  count a recognised file once, so a card whose index holds such a file twice shows one file less. Nothing else changes on Linux: `block` and `ptp` are still the sources of a
  new install, and Unmount and "Safe to remove" read as before.
- (1.18.2) The Immich CLI now ships inside AIM, as a dependency of the worker (`@immich/cli` 3.3.5), and the Immich (CLI) exporter starts it with AIM's own Node.
  AIM looks for it in the tools folder first, then at the shipped copy, then on `PATH`, so on Linux a copy of the CLI on `PATH` no longer wins over the shipped one. In the
  image both are the same release, so nothing differs there. To use another release (the CLI's major follows the Immich server's), put it in the tools folder
  ([operations.md](operations.md#the-tools-folder)). Settings, Tools now reads "Included with AIM at <path>" for it where it read "Found at /usr/local/bin/immich"; the image still
  installs the CLI globally, so `docker exec <container> immich` works as before. When the exporter finds no copy at all, its message is `immich CLI not found: it ships with AIM, but this install has no copy, and none is in the tools folder or on PATH`.
- (1.18.2) The job page has a **Hide skipped** box at the top right of its heading, on by default and remembered by the browser: it leaves skipped files out of the thumbnails, the Files list and the
  Files tree. It changes the view only (no count, export or record changes). What it does and where it stops are in [operations.md](operations.md#hide-skipped).
- (1.18.2; changed in 1.19.0, see "To 1.19") On Linux the HEIC/HEIF to JPEG transform was unchanged in this release: it still decoded with `heif-convert`. The image also carried `libheif-js` (about 9 MB unpacked, LGPL-3.0), which only Windows and macOS used (macOS runs the same code and has not been tried on a Mac); it is listed in [THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md). Since `v1.19.0` every system decodes with it and the image has no `heif-convert`.
- (1.18.2) The video transform's Hardware encoding option says "Linux only" in Settings, and on Windows and macOS (macOS: same code, not tried on a Mac) always encodes in software. Nothing changes in how it encodes on Linux.
- (1.18.2) Additive API: an entry of `health.tools` can carry `bundled`, `builtIn` and `fetchable` (`builtIn` went again in 1.19.0); an item of `GET /api/jobs/{id}/strip` carries `skipped`, and each folder of `GET /api/jobs/{id}/files?view=tree`
  carries `skipped`, the number of its files that are skipped ([api.md](api.md), [openapi.yaml](openapi.yaml)).
- (1.18.2; since 1.18.5 only for `main`, or a branch build that asks, D100) Every release is written to build a Linux arm64 image (`:<version>-arm64`) and a Windows image (`:<version>-win`) as well (the Windows image went again in 1.19.0), and to publish them beside the Linux x64 image; `:<version>`, `:<sha8>` and `:latest` are that x64 image, exactly as before, so a box that pulls `:<version>` notices nothing. Jenkins build 8 of the Sprint 18 branch built all three images of one commit, started each once and pushed them with the tag `v1.18.2`: that was the first time all three had been built, start-checked and pushed, and build 10 (`v1.18.3`) did it a second time (one run each, on one agent each; the Windows start check took 50 s and then 84 s). The Windows image's base is `mcr.microsoft.com/windows/server:ltsc2025`, chosen at build time (builds 3 and 5 ran on Server Core, whose nine failing programs led to the choice; build 6 lost its pull to a 45-minute bound; build 7 stopped at once because the Windows agent was offline). See [The two images](#the-two-images) for what is left.
- (1.18.3) Cameras. Everything the **Camera (PTP/MTP)** source (`ptp`, through `gphoto2`) does on Linux is unchanged; its code now sits on a camera core that two more transports share (a network
  camera, and a USB camera on Windows), and its tests pass as they did. Two things are new on a Linux install. A source type, **Network camera** (`ptpip`), is registered: it reads a camera by address over
  PTP/IP with a client written inside AIM and needs no program, it is not added to any install, and nothing runs until you add one under Settings, Sources
  ([operations.md](operations.md#network-cameras-ptpip)). And **Forget history** on a card of a Network camera keeps the camera's pairing key (a number the camera knows AIM by), so the camera does not ask to
  pair again; **Delete card** removes it. A card of any other source is cleared exactly as before. A camera address cannot be on both a Camera (PTP/MTP) and a Network camera that are enabled: Settings refuses the save. No stored setting is
  changed. Nothing here has been tried on a camera.
- (1.18.4) The final wave after the whole-branch review; a Linux install gets only these (the Windows items are marked): the Files tab's pager and `#file-` link, the Tools hint and the "Unmount when done" help text, the Forget history and Delete card answer's number (one count with the Cards page), the POSIX SIGKILL rule ([operations.md](operations.md#how-a-tool-is-ended)), the lock-debris sweep, and the rest of this list. A job's log says `1 file recognised ...` for one file. A Windows eject that
  does not answer reads "Windows did not finish ejecting this card in time. Try again in a moment." and blocks a second Unmount of that card for up to 30 seconds. With **Sidecars** on, an rclone
  destination leaves out a sidecar whose name a clip of the same job has taken (an info line says so; an essential sidecar takes the next `_n`), so rclone never writes two files of one job to one name. A script hook on Windows keeps
  five more variables and a `PATH` entry that is not an absolute path is never searched. `GET /api/rclone/remotes` can answer a 503 with rclone's own words, which Settings shows in place of "Internal error". The device helper's `wpd.files` reply has two more
  fields. **Delete card** on a network camera makes the camera a stranger again in the running worker (the next connection presents a new pairing number); **Forget history** still keeps the key. None of it needs a setting or a migration.
- (1.18.5) Only the images and the pipeline change for a Linux install: a release of a sprint branch is the linux/amd64 image only (D100: the arm64 and Windows images are built on `main`, or when a branch build ticks `BUILD_PLATFORM_IMAGES`, which `v1.19.0` renamed `BUILD_PLATFORMS`), and the release build's start check now requires a clean `docker stop -t 90` of the arm64 image (exit 0). The Windows image of that release stopped cleanly on `docker stop -t 90`; the arm64 image's stop was already clean in build 11 and was again in build 13 (0 s).

### To 1.17

- A Folder or Media-server destination whose root (or videos or audio root) is inside the config folder (`/config`) is no
  longer accepted. Its jobs fail that destination with `Must not be inside AIM's config folder …` until the root is moved, and
  Settings cannot be saved until it is changed ([operations.md](operations.md#destinations)).
- A destination, notifier or Immich or media-server address that carries `user:pass@`, or a restic `rclone:` repository written as
  a connection string, is refused the same way. The first never worked: Node's `fetch` rejects such an address.
- With the login off and `AIM_PUBLIC_URL` set, AIM now answers only that address: a LAN address you used before gets 403
  "Host not allowed". With `AIM_PUBLIC_URL` unset nothing changes for a browser; a script that changes something must send an
  `Origin` header ([operations.md](operations.md#login-and-sessions)).
- A drop folder with After import `move` or `delete` now takes a file only when AIM has a record that a copy of its own bytes completed at every enabled destination of the card that keeps a copy (Folder, Media server, rclone, Restic, Immich, Immich (CLI)); a record from an earlier job (a Retry, a file delivered again) stands only if the destination is the one the instance has now, and a Folder or Media server copy is checked again (path, size and XXH3-128 hash) before the file is taken; a file only a Manifest, Webhook or Script handled and one a transform replaced stay in the folder, and the job log says how many were kept. An `.xmp` or voice memo beside a photo that no destination copies (the Folder's "Sidecars" option is off) moves with its clip under `move` and stays under `delete` ([operations.md](operations.md#after-import-move-or-delete)).
- The fifth wrong password in 15 minutes now blocks the client (it was the sixth).
- Only card filesystems are mounted (FAT, exFAT, NTFS, HFS+, UDF, ISO 9660); an ext4 or other Linux-formatted drive now reads
  `Unsupported filesystem <type>` ([operations.md](operations.md#mounting)).

## The two images

Every release of `main` (and, since `v1.18.5` and D100, a build of any other branch that asks for it: the build parameter `BUILD_PLATFORMS`) builds two images of the same commit and version, the Linux x64 one and the Linux arm64 one; a release of the current sprint's `sprint-<N>/<name>` branch builds the linux/amd64 image only (see "What the release does before it tags"). They are published to the registry under `<registry>/hotdogstudio/aim`, the registry named in [versioning.md](versioning.md). Only the x64 image has been in use for any length of time.

**There used to be a third image.** Releases `v1.18.2` to `v1.18.6` also built a Windows container image (`:<version>-win`). `v1.19.0` removes it (design §6.11 of the desktop design): no pipeline stage builds it, no `Dockerfile.windows` exists, and no `-win` tag is pushed any more. Tags that were pushed stay in the registry and are not removed. On Windows AIM runs natively ([Windows](#windows)); Docker on Windows is the Linux image, in Docker Desktop's Linux mode.

| Image | Tags | Pull | Status |
| --- | --- | --- | --- |
| Linux x64 (linux/amd64) | `:<version>`, `:<sha8>`, and on `main` `:latest` | `docker pull <registry>/hotdogstudio/aim:<version>` | In use, and exactly as before |
| Linux arm64 (linux/arm64) | `:<version>-arm64`, and on `main` `:latest-arm64` | `docker pull <registry>/hotdogstudio/aim:<version>-arm64` | Built, start-checked and pushed by Jenkins builds 8 (`v1.18.2`), 10 (`v1.18.3`), 11 (`v1.18.4`) and 13 (`v1.18.5`): health answered 200 after 4 s each time, 15 programs asked, 0 problems (4 modules loaded in builds 11 and 13). Its `docker stop` was clean in builds 11 and 13 (exit 0; the Linux supervisor prints no `start: stopped` line). Since `v1.19.0`: build 2 of the Sprint 19 branch (`:1.19.0-arm64`, pushed on a commit that already had its tag, so without a new number): health 200 with version `1.19.0` after 4 s, 14 programs asked, 4 modules, 0 problems, the HEIC decoder child decoded a picture to a JPEG in the container, and `docker stop -t 90` took 0 s and exited 0. Builds 3 (with one warning and no sign-in), 5 and 6 (both with the sign-in) also passed it. No run of the pushed image beyond that check is recorded |

Each figure is one measurement on one agent, not a promise for another. In build 3 the arm64 check passed but did not check the password hash properly (it looked in a place the web does not use); from build 5 on the check signs in as a throwaway first user (setup 201, login 200). Build 11's worker held 129 package versions, all in the lockfile.

- **The bare tags are the Linux x64 image.** A box that pulls `:<version>` gets what it always got. There is no single multi-platform tag: a `:<version>` does not pick the image for your machine, so choose the tag for it. The arm64 image carries no `:<sha8>` tag (the version names the release, and the image's `org.opencontainers.image.revision` label holds the commit). A sprint branch's releases never move a `:latest` or a `:latest-arm64`.
- **Nothing is published to a public registry.** The release pushes to the project's own registry only.
- **The arm64 image** is the repo's `Dockerfile` built on an arm64 machine (a Raspberry Pi 5 that is a Jenkins agent), so what it holds, and how it is run (`docker-compose.yml`, privileged, `/dev`), are what [What is in the image](#what-is-in-the-image) describes for x64. The Pi has 4 GB and no memory limit is set, so do not start a release while that Pi is busy with other work; how much memory the build needs has not been measured.

### What the release does before it tags

**Which builds make the arm64 image (`v1.18.5`, D100, which replaces D86; the parameter was `BUILD_PLATFORM_IMAGES` until `v1.19.0`).** Only a build of `main`, or a build of another branch that asked for it with the boolean build parameter **`BUILD_PLATFORMS`** (default false), makes the arm64 image and, since `v1.19.1`, the Windows app ([The Windows app's lane](#the-windows-apps-lane)). A release of the current sprint's branch is the linux/amd64 image only (the build says so in its description), gated with the platform image off. To ask: run the branch once (a pipeline learns its parameters only from a run, so the first `buildWithParameters` of a branch answers "not parameterized", and a branch that last ran under the old name learns the new one from its first run too), then Build with Parameters with the box ticked, or `POST <jenkins>/job/<multibranch job>/job/<branch>/buildWithParameters?BUILD_PLATFORMS=true` with the user's API token (a branch name with a slash is URL-encoded twice, `sprint-19%252Fdesktop`). **The agent has one executor**: a `main` build and an asked build need the same agent at the same time, so the second does not get it within 10 minutes and fails with `agent '...' did not answer` (D95): do not tick the box while a `main` build or another asked build is running. An asked build of a branch that does not release removes its image at once and tags nothing; one of the current sprint's branch releases like `main` but never pushes a `:latest*` tag.

**How a build with the platform image runs.** Right after the version is worked out, one top-level `parallel` (`failFast`) runs the controller's stages (install, lint, typecheck, the tests, the end-to-end suites, SonarQube and its gate) beside the platform lane: the arm64 image, built and started on the Raspberry Pi agent (`onAgentSoon('linux-arm64', 10, 120)`: 10 minutes to get the agent, 120 for the work), and, since `v1.19.1`, a third lane that builds the Windows app ([The Windows app's lane](#the-windows-apps-lane)). Nothing is pushed there. The lane never throws: a platform failure is recorded, the image is cleaned up and the lane ends, so the tests' reports still publish, and the build fails when the controller's stages end, before `Platform agents ready` and the tag, with a red stage `Platform images failed`; a failed controller stage stops the platform lane at once (an agent does not build for an hour for a build that cannot release). The clean-up is one short attempt on the agent (2 minutes to get it, 10 to clean); if it fails the build names what to remove by hand (the check container `aim-ci-<suffix>-<sha8>` and the local image). The arm64 build has D95's 10-minute start bound: a Raspberry Pi agent busy with another build or a print fails the build after 10 minutes. Measured, one run each on one agent, with the Windows image still in the lane: build 12, a plain sprint-branch release with no platform image, took 27.1 minutes, and build 13, the same commit with the platform images ticked, took 43.0 minutes (the Windows agent was the long pole). With the Windows image gone, the Sprint 19 branch's Jenkins build 1 (a plain release of `v1.19.0`) took 29.3 minutes and build 2 (the same commit with `BUILD_PLATFORMS` ticked: the one-image lane, the arm64 image only) took 32.4 minutes, both green; build 2 is the first run of the one-image lane and of the renamed parameter, and the Windows app's lane is not in either. A `main` build under the new pipeline has not run, so its time is not measured. A failing platform lane (the red stage `Platform images failed`) and a busy agent that fails after 10 minutes have not run.

The arm64 image is built and then **started once** inside the platform lane, beside the tests (it is never pushed before the quality gate and the tag): one container, the image as it ships (the login on) and nothing published, whose `/api/health` must answer with this build's version. The start check also asks the running worker which programs it found, starts each program the worker lists, by the path it resolved, holds it to the answer the real-tool tests expect of it, and loads `sharp`. The check also signs in: it creates the first user (a throwaway name and a random password that stay inside the container) and signs in once, which makes the web hash and verify a password, and it loads the password-hash module the way the web does. Since `v1.19.0` it also proves the HEIC decoder: it makes the worker's decoder child decode a small committed HEIC picture (`test/fixtures/heic/scene-320.heic`) to a JPEG inside the container, with the same Node and the same arguments the worker uses (`scripts/heif-child-proof.mjs`), and fails the build when the child is missing from the image, exits with an error, writes no file, or writes something that does not start like a JPEG. (The x64 image gets the same check in `scripts/smoke.mjs`.) A program the worker does not list (`enblend`, `heif-enc`) is not asked, and the Immich CLI, which AIM runs with its own Node, is not started; a group of programs of which the worker lists none fails the check. A program the worker lists but cannot find, or that does not start, fails the check and is named. A password hash that does not work fails the check. The container is removed afterwards, with its volumes.

Only after the check has passed is the git tag made, and then the images are pushed: the arm64 image by the agent that holds it, the Linux x64 image as before. A platform that cannot build, or whose image does not start, therefore fails the build before the tag, and no version number is used. A stage between the two, **`Platform agents ready`** (since `v1.18.4`), looks at the agent once more before the tag (through the same 10-minute bound on getting the agent, then at most 30 minutes): the engine must answer as `linux/arm64` and the image this build made must still be there, or the build fails before the tag; it also prints what the registry answers to a plain `GET /v2/`, as information only (a warning, never a refusal). A push that fails is tried once more after 30 seconds, in the script, so a user abort or a stage bound is never retried. If the platform push still fails after the tag, the release exists without the arm64 image, and the build says so and how to repair it: a stage `Release verdict`, after the push and the Windows app's archive, writes one text, `RELEASE vN IS INCOMPLETE: the git tag and the linux/amd64 image exist; the arm64 image was NOT pushed (...)` (naming the Windows app too when its archive failed), and the same text as the build's description. **To repair, run the build again on the SAME commit (Replay, or Build Now before the branch moves):** it finds `vN` on the commit, treats it as a rebuild, builds both images again and pushes both (on a branch other than `main` the repair is Build with Parameters with `BUILD_PLATFORMS` ticked: a plain Build Now would make no platform image). When no image is missing (the arm64 image was pushed and the build failed after it) it says that and tells you to check the registry for the `-arm64` tag. The order (build before the tag, tag before the push) is unchanged: pushing first would leave an image for a version that never exists, and an image kept after a failed push could not be pushed again by anything. A failed push, the INCOMPLETE text and the retry have not run in Jenkins.

The start check is not a test lane: no test suite, no SonarQube and no Cypress run on the agent, and the check does not import anything, read a card or run a transform. It shows that the image starts and that its programs start inside it. `scripts/ci-images.test.mjs` tests the logic against a recorded Docker. Since `v1.18.5` (D96) the stop is a REQUIREMENT of the check: `docker stop -t 90` (the command bounded at 180 s) must end with exit 0 (the Linux supervisor never prints a `start: stopped` line, so the exit code alone decides); a stop that is not clean fails the check, so the build, before the tag (no version number is used), and prints the container's last 40 lines sorted by docker's own timestamps, so stdout and stderr read in the order they happened. `docker run` is called quietly, so its error keeps the daemon's own stderr, and a successful run's warnings no longer reach the build log. When a program ends with a loader status the check says what the number means.

The Jenkins global **`AIM_PLATFORM_IMAGES`** decides what a build that does platform work needs (a build of `main`, or an asked one: see above; a sprint branch's release makes none whatever it says). Unset, empty or `on`: the arm64 image **and the Windows app** (the installer and the zip, [The Windows app's lane](#the-windows-apps-lane)) are required, so an agent that is off or broken blocks the release (no tag is made unless both were built and checked). `off`: this build makes the Linux x64 image only, with no arm64 image and no Windows app; the log says "THIS BUILD HAS NO ARM64 IMAGE AND NO WINDOWS APP" and the build's description says so. Any other value fails the build in its Version stage. It is there for an agent that is down for days, and is not a setting to leave on.

### The Windows app's lane

Since `v1.19.1` a build that does platform work also builds the Windows app (design §6.11, D112). It is the same decision as the arm64 image's: `main`, or a branch build with the parameter **`BUILD_PLATFORMS`** ticked, and not when `AIM_PLATFORM_IMAGES` is `off`, which takes both away. The lane is the third of the top-level `parallel`, beside the controller's stages and `Image: linux-arm64`, and runs on the agent `windows-desktop` (a Windows 11 machine with a logged-in desktop, one executor, 2 cores, 6 GB since 2026-11-28 00:55Z and 8 GB before (D136): 10 minutes to get it, 384 for the work since `1.19.15` and 354 before; builds 33, 34 and 37 ran in 6 GB). Its stages are in [testing.md](testing.md#the-windows-app-lane). **Where it stands (after Jenkins build 41).** The lane has run on `the-windows-agent` eighteen times (builds 4, 7, 9, 11, 13, 16, 18, 19, 20, 22, 24, 26, 28, 30, 33, 34, 37 and 39 of the sprint's branch, each asked for with `BUILD_PLATFORMS`; one measurement each, on the one agent). Two of them archived the app: **build 30 (`v1.19.12`) and build 39 (`v1.19.15`)**. The others failed or were cut short before the hand-over (builds 4 to 28, 33 and 34), or were aborted in it (build 37). **`v1.19.15` is the last release with an installer and a zip**: `v1.19.16` was released by build 41, a plain build, which makes none. `1.19.17` is written to be released by a plain build and then to get a platform build, which makes the installer the owner tests next (written before that build has run: until it has, `1.19.15`'s is the newest). The owner has installed `v1.19.12` on the development PC and has not yet made the hands-on checks of an installed app (D121). What each build showed, with its figures, is in [testing.md](testing.md#the-windows-app-lane) (the table of builds 4 to 39 and the account of each one's failure); the figures are of one agent on one day and are not guarantees.

What it delivers and how the release treats it:

- **Before the tag.** A lane that fails (any stage, a process of the built app left running on the shared desktop, or, since `v1.19.5`, a system dialog on that desktop that was not there when the lane began) fails the build and no version is used. The stage `Windows app ready` unstashes the lane's installer and zip on the controller and checks them against the lane's own record (the version in their names, exactly those two files, neither empty, each size and SHA-256); the Release stage's gate then refuses a platform release whose app was not delivered ("the Windows app ... was not delivered for this release ... not tagging, no version is consumed").
- **After the tag.** `Archive Windows app` writes `SHA256SUMS` from the bytes it holds and archives `aim-desktop/*` on the build page ("Build Artifacts"). The build that archived them is marked "Keep this build forever", because the job keeps the artifacts of its **five newest builds** only (every build record is kept) and a release must not lose its installers to five later builds; to let one go, open its page and press "Keep this build forever" again (it toggles), or delete the build. The stage prints a warning line if Jenkins does not accept the mark; the consoles of builds 30 and 39, which archived the app, hold none (read in the console text; the mark on the build page itself was not looked at).
- **A failed archive and a failed arm64 push are independent.** Each is attempted whatever happened to the other, and the stage `Release verdict` says once what did not arrive: `RELEASE vN IS INCOMPLETE: the git tag and the linux/amd64 image exist; <what is missing>. To repair: run this build again on the SAME commit ...` (Replay on `main`, Build with Parameters with `BUILD_PLATFORMS` ticked on a branch): it finds `vN` on the commit, treats it as a rebuild, makes the app again and archives it, and builds the arm64 image again and pushes it. The build then fails.
- **The files**: `aim-desktop/AIM-<version>-win-x64-setup.exe`, `aim-desktop/AIM-<version>-win-x64.zip` and `aim-desktop/SHA256SUMS` (`<sha256>  <name>`, two spaces, sorted by name; check with `sha256sum -c SHA256SUMS` in that folder, or `Get-FileHash`). A build that did not release has none.

## The desktop app

The Windows desktop app (Windows 10 or 11, x64) is AIM with a window. A per-user installer, or a zip, puts on a PC that has nothing else AIM itself, its own Node, the programs its features start and a small Electron shell; the shell starts AIM, shows it in a window that is already signed in, keeps it running in the system tray when the window is closed, and stops it in order when you choose Quit. **`v1.19.6` includes the Microsoft runtime files that Hugin and dnglab need (shown by build 16's fetch on the Jenkins agent, which has no Visual C++ runtime, and on no other PC); in `v1.19.1` to `v1.19.5` Hugin started only on a PC that had a Visual C++ runtime installed, and dnglab only if a folder on its `PATH` held `vcruntime140.dll`** ([Tools on Windows](#tools-on-windows)). The first release that has the app is `v1.19.1` (closing the window stopped AIM then); the tray, start at sign-in, notifications, other devices, the handling of another program on AIM's port and the stop's new timing came with `v1.19.5`. **Releases `v1.19.12` and `v1.19.15` carry an installer and a zip** on their Jenkins build pages (`aim-desktop/`, builds 30 and 39, [below](#the-windows-apps-lane)); every other release has none: the platform builds before build 30 failed or were cut short, those of `v1.19.13` (builds 33 and 34) failed in the smoke, that of `v1.19.14` (build 37) was aborted in the hand-over, and `v1.19.13`, `v1.19.14` and `v1.19.16` were released by plain builds, which make no installer. **`v1.19.15`'s is the newest.** The release-by-release account is in [CHANGELOG.md](../CHANGELOG.md) and [testing.md](testing.md#the-windows-app-lane). **Linux: there is no desktop app, and none to install.** The desktop app is Windows-only (D144, `1.19.17`): the Linux desktop build, its smoke and the shell's Linux code were removed, and a desktop shell or a worker started with `AIM_DESKTOP=1` on another system refuses to start with the sentence "the AIM desktop app runs on Windows only; on Linux, run the server image (docker)" (exit 1). The Linux desktop app is to be built anew, as an AppImage, in the sprint after this one. **Today, on Linux, run the server image ([First run](#first-run), [The two images](#the-two-images)).** macOS waits until its owner has a Mac (D101).

**Read this first.** An installer and a zip have been built once, on the development PC from the sprint's branch before `v1.19.1` (`AIM-1.19.0-win-x64-setup.exe`, 273,268,603 bytes or 261 MiB; `AIM-1.19.0-win-x64.zip`, 397,692,585 bytes or 379 MiB; the unpacked app is 1.1 GB in 11,152 files; the installer's script compiled at its first compile, and both files are unsigned). Releases `1.19.12` and `1.19.15` carry the files (builds 30 and 39, above), and **the owner has installed `1.19.12` on the development PC (the installed program's file version reads 1.19.12.30) and has not yet made the checks of the installed app**. The owner's installed test is the next step, and the list for it is in [testing.md](testing.md#checks-only-the-owner-can-make). A script has started the unpacked app for real, from a folder with a space and a non-ASCII letter in its name, and driven it (`corepack pnpm preflight:app`, [testing.md](testing.md#the-apps-smoke-preflightapp)); where a statement below was read by that run, it says so. Every other statement says what the app is *built* to do, from its code and the tests that run the code with stand-ins for Electron, Windows and the installer. Wave 3's sections below (the tray, start at sign-in, notifications, other devices, another program on AIM's port, the stop's timing) are checked the same way: the smoke read the port and stop parts for real, and the tray, the notifications, the start entry and other devices have been run only with stand-ins for Electron and Windows. What has and has not been shown is in [testing.md](testing.md#what-the-desktop-app-has-and-has-not-been-shown), and the first hands-on test is still to come. The app is offered nowhere public: its files are on the build page of a Jenkins release that did platform work (since `1.19.12`; below), and a release of the project is a later decision (D77).

### What is in it

- **The shell**: Electron 45, in `resources\app.asar`. It owns the window and the life of the server and holds no AIM logic ([architecture.md](architecture.md#the-desktop-app)).
- **AIM's own Node** (`resources\aim\node\node.exe`, Node 24.22.3 from nodejs.org, with its `LICENSE`): the shell starts `node.exe start.mjs`, the same supervisor a native run uses (D106). A fresh PC needs no Node, no `corepack` and no download.
- **The programs the features start**, `resources\aim\tools\win32-x64\`: ffmpeg, rclone, restic, dnglab and Hugin, as `tools:fetch` fetched them when the app was built ([Tools on Windows](#tools-on-windows)); ASC MHL is a test-only tool and is not in it. `resources\aim\helper\aim-helper.exe` (the [Windows helper](#the-windows-helper)) is there too. The Immich CLI is inside the worker and HEIC photos are decoded by AIM itself.
- `resources\THIRD-PARTY-NOTICES.md` and `resources\LICENSE.txt` (AIM's MIT licence), and Electron's own licence files beside `AIM.exe`. The programs' own licence texts (ffmpeg, rclone, restic, dnglab, Hugin) are **not** carried in the app: the notices file says each one is "not carried in the app (the source has it)". Whether a build may be offered publicly with them is the releases sprint's question (D77), which is why nothing is offered publicly yet.
- It writes nothing into its own folder while it runs (the web server is told not to keep its page cache there, `isrFlushToDisk: false`): everything it writes is in the data folder below. The app's smoke served six pages to a signed-in browser from a copy of the unpacked app that nothing could write to, and the copy's manifest of 11,152 files was the same afterwards.
- **Its fuses** (Electron's switches in `AIM.exe`, set by the packager): `AIM.exe` does not run as plain Node for `ELECTRON_RUN_AS_NODE`, ignores `NODE_OPTIONS` and `--inspect`, loads its code only from `resources\app.asar` and checks that archive's hash. Since `1.19.17` `GrantFileProtocolExtraPrivileges` is **off** too (up to `1.19.16` it was left on, because the starting page showed no text with it off when the page was read from inside the archive: measured once on the unpacked app, three starts of three empty). The shell's two own pages (the starting page and the failed page) are `file:` pages, and they are now unpacked beside the archive (`resources\app.asar.unpacked\static`), so they lie outside the archive's hash check; what that allows is bounded and is said in [architecture.md](architecture.md#the-packagers-fuses). **Not yet shown in a packaged app:** the platform build of `1.19.17` is the first run that can show both pages' text with the fuse off. The app's smoke reads the built program's fuses, and `AIM.exe --quit` under `ELECTRON_RUN_AS_NODE=1` and a `NODE_OPTIONS` that names a missing file exits 0 at once with no output.

### Install

**Where the files are.** A release that did platform work (the build parameter `BUILD_PLATFORMS`, [The Windows app's lane](#the-windows-apps-lane)) has, on its Jenkins build page under "Build Artifacts", the folder `aim-desktop/` with `AIM-<version>-win-x64-setup.exe` (the installer), `AIM-<version>-win-x64.zip` (the same app as a folder, unzipped) and `SHA256SUMS` (the SHA-256 of both). Check a download with `Get-FileHash <file>` against that file. There is no other place yet: no website, no GitHub release. Builds 30 (`v1.19.12`) and 39 (`v1.19.15`) put the files there; a release made by a plain build, such as `v1.19.16`, has none.

**The installer** (D110). Double-click it. It installs for the signed-in user only and asks for no administrator rights, and it asks nothing else: one click, no folder to choose. It puts the app in `%LOCALAPPDATA%\Programs\AIM`, adds a Start menu entry `AIM` and an entry in Windows' installed apps with the publisher Thomas Southcott, makes no desktop shortcut, and starts AIM when it ends.

**The zip.** Unzip it to any folder you can write to (not Program Files) and run `AIM.exe` in it. There is no Start menu entry and no uninstall entry; to remove it, close AIM and delete the folder. A zip copy and an installed copy used by one Windows account share that account's data folder, so run only one of them at a time (a second launch shows the first window, below).

**The warning, and Smart App Control (D111, D120).** The installer and `AIM.exe` are **not signed** with a certificate; a certificate is a decision of the releases sprint. Windows therefore shows its "Windows protected your PC" window for an unsigned program it has not seen before: choose **More info**, then **Run anyway** (two clicks). **Where Windows 11's Smart App Control is on, that way does not exist**: Smart App Control blocks an unsigned program outright, with no button past it, and the app cannot run on that PC. Nothing in AIM works around it. (Windows Security, App & browser control, says whether it is on.)

**What starts.** A window titled AIM, no menu bar, with the page "Starting AIM…" and the line "The first start takes a little longer: AIM is preparing its database." When AIM answers, the window loads it, already signed in. The first start has up to 180 seconds before the app calls it failed. From `v1.19.5` a tray icon is in the notification area as well ([The tray](#the-tray-and-closing-the-window)).

### The folders

| What | Where |
| --- | --- |
| The app | `%LOCALAPPDATA%\Programs\AIM` (installer), or the folder the zip was unzipped to. Never written at run time. |
| The app's data | `%LOCALAPPDATA%\AIM` (local, not roaming: a database must not follow a roaming profile) |
| AIM's config folder: the database, the settings, the worker token, the lock, thumbnails, work files, `plugins\`, `scripts\`, `tools\` | `%LOCALAPPDATA%\AIM\config` |
| The app's own settings | `%LOCALAPPDATA%\AIM\desktop.json` (`webPort` and `workerPort`, and since `v1.19.5` the switches `startAtSignIn` (off), `openOnCard` (on), `otherDevices` (off) and `trayHintShown` (off); the file is made the first time there is something to remember, and when it is absent the pair is 8000 and 8001 and the switches are as in brackets) |
| The log | `%LOCALAPPDATA%\AIM\logs\aim.log` (rotated at the start of AIM over 5 MiB; `aim.log.1` to `aim.log.3` are the old ones) |
| The app's own log, since `1.19.17` | `%LOCALAPPDATA%\AIM\logs\shell.log` (what the shell did and why, one line each with a timestamp: a leftover AIM it ended, a tray that could not be made, a settings write that failed, a start entry the system refused; at 256 KiB it becomes `shell.log.old`, one generation; an installed Windows program writes its standard error nowhere, so these lines had no place before). The tray's **Open the log folder** opens the folder that holds both |
| The window's own storage (its theme, the upload identity, kept folders) | `%LOCALAPPDATA%\AIM\window` |
| The default import folder | `Pictures\AIM` in your user folder |

`%LOCALAPPDATA%` is where Windows says it is; when the variable is missing the app uses `%USERPROFILE%\AppData\Local`. AIM makes the config folder private (only your account, SYSTEM and Administrators) when it creates it, as in [Folders and their privacy](#folders-and-their-privacy).

**Any folder may be used (D113).** The app has no allowed-folders list: a destination's root, a drop folder and the rest can be any folder on any drive that your account can use, and a network share is typed. The config folder is the one folder that is never offered or allowed ([The desktop switches](#the-desktop-switches)).

**The OneDrive rule (D119).** Windows' folder backup moves Pictures into OneDrive on many PCs. Raw files and video there would upload, fill the quota and be replaced by online-only placeholders that AIM then downloads again whenever it re-reads a file. So when your Pictures folder is inside a OneDrive folder (the folder one of `OneDrive`, `OneDriveConsumer` or `OneDriveCommercial` names, or any folder under it) the default import folder is **`AIM` directly in your user folder**, `C:\Users\<you>\AIM`, and not `Pictures\AIM`. The app tells you why: under the **Root** field of a Folder or Media server destination in Settings it shows

> Your Pictures folder is inside OneDrive, so the default import folder is the AIM folder in your user folder instead: OneDrive would upload your raw photos and video and replace them with online-only placeholders. You can still choose a OneDrive folder yourself.

You can still choose a folder in OneDrive by hand. The default import folder is created at the first start, and it is the folder a new Folder destination starts with; a destination that already exists keeps its root. Only those two destination types show the note: a Manifest destination's own **Folder** field starts with the same default and shows no note, because it is an ordinary folder field of the type's form and not the layout editor's Root (`apps/web/src/components/settings/LayoutEditor.tsx`, `ExporterInstanceForm.tsx`).

### The window and the sign-in

- **The window is signed in by itself (D104).** At each start the app makes a random secret, gives it to the web server and adds it to every request the window sends to AIM's own address, and to nothing else. The pages `/login` and `/setup` send the window on to the app, and the top bar shows no user name and no Sign out. The secret lives for one start and is never in a page; before the app sends it anywhere it asks the server to prove that it holds it, so a program that took AIM's port gets neither the secret nor the window ([architecture.md](architecture.md#the-secret-step-by-step), [api.md](api.md#the-desktop-apps-window)).
- **A browser on the same PC signs in with a password.** AIM answers at `http://127.0.0.1:8000` (the port is in [Ports](#ports)). The password is set in the app, not in a browser: **Settings, Account** shows **Browser sign-in** with a user name, a password of at least 8 characters, a confirmation and **Create browser sign-in**. Until it is made, the setup page is closed to browsers (it would let any program on the PC claim AIM), and a browser that asks for it is told "Set a password in the AIM app: Settings, Account". Once it exists, the same place says "Browser sign-in is set up for <name>. This window needs no password." and, since `1.19.17` (D145), two actions for the browser sign-in: **Change browser password** (a new password of at least 8 characters and its confirmation; the window asks for no old password, so a forgotten one is reset here) and **Sign out all browsers** (it asks first, "Sign out every browser? This window stays signed in.", then says "Every browser is signed out"; it ends every browser session, whoever's, and not the window's, which has none). Changing the password does not sign a browser out: use Sign out all browsers for that. Both are the window's alone: a browser still changes its password with the old one (Settings, Account). The password changed is the browser sign-in user's, the first user's; when the environment's `AIM_USERNAME` names that user, the section warns that the environment resets that password at each start. Up to `1.19.16` the window offered neither. These were checked by route tests and Cypress component tests; nobody has used them in an installed app. **The two variables are the fallback**, for a PC where the window cannot be used: the variables `AIM_USERNAME` and `AIM_PASSWORD` do pass through to AIM unchanged (the app sets neither), and AIM creates that user, or resets its password to `AIM_PASSWORD` (8 characters or more), at each start ([operations.md](operations.md#login-and-sessions)): set both for your Windows user, close the app and start it again, and sign in from a browser with them; a password changed in the browser for that user is reset at the next start again. The gate's app smoke starts the app with both set and signs in as a browser with them, which shows the route; setting them through Windows' own dialog has not been tried by anyone.
- **Only this PC, unless you switch on other devices.** The server listens on `127.0.0.1` only, so no other device reaches it. Since `v1.19.5` Settings, Other devices has a switch that lets other devices in through a forwarder ([Other devices](#other-devices)); setting `HOSTNAME` yourself changes nothing, because the app sets it.
- **No menu, no developer tools.** The app removes the menu bar, so there is no Reload or developer tools in an installed app. A link to another site (a click, a form posted elsewhere, a new window) opens in your own browser, at most three a minute; nothing else leaves the window's own address, and a frame inside the page that goes elsewhere is refused and opens nothing. The open is made on Electron's `will-frame-navigate` event for the main frame (`apps/desktop/src/window.ts`), the one event Electron 45 fires for a navigation the window prevents. The app's smoke saw each of the three kinds ask for exactly one open, with a recorder in place of the browser; nobody has seen a real browser open.

### Choose… in Settings

Every folder field in Settings has a **Choose…** button in the app. It opens Windows' own folder dialog at the field's current value and puts the folder you pick in the field; you can still type, and cancelling changes nothing. The LUT field of the video transform has one too, for a file, and its dialog lists `*.cube`. The web's own Browse list is not shown in the app. **Choose… starts in the field's folder only when that is a plain local path** (a drive letter and a folder): it does not start in a network folder (`\\nas\share`), at a URL or at a relative path, and opens where Windows puts it instead, from where you can still choose a network folder. restic's repository is a folder field that also takes an address (`s3:`, `rest:`, ...), which you type. If a dialog cannot open, the field says so ("AIM could not open the folder dialog. Type the folder instead.") and keeps its value. The LUT field is a plain text input in a browser ([plugins.md](plugins.md)).

### The tray, and closing the window

Since `v1.19.5`. `v1.19.1` to `v1.19.4` have no tray: closing the window stopped AIM.

- **Closing the window hides it, and AIM keeps running.** An import goes on, and a card or camera plugged in is still imported. The first time a close hides the window AIM says so in a notification titled **AIM is still running**: "AIM stays in the tray so imports keep going. To stop it, choose Quit AIM from the tray icon's menu." It is shown once (`trayHintShown` in `desktop.json` remembers; a settings file that cannot be read shows it once for that run and writes nothing). From the installer it is a Windows notification; from the zip, which has no Start menu entry, Windows would not show one for AIM, so it is the tray icon's own balloon. A close hides the window only while AIM starts or runs and only when the system gave AIM a tray icon: with no tray every close stops AIM, as in `v1.19.1`. While AIM is stopping the close is refused. If AIM stops by itself while the window is hidden, the window comes back showing the page "AIM has stopped" with the log's last lines.
- **The icon** has the tooltip `AIM`. On Windows it is in the notification area, perhaps behind the `^` arrow; a left click shows the window and a right click shows the menu. While a notification is unread the icon is AIM's dot picture, the same one the browser tab gets, and it goes back to the plain icon when you have read them all or AIM stops.
- **The menu**, in this order: **Open AIM** (shows the window, restored if it was minimised); a grey status line; a line; **Start when I sign in** and **Open when a card is plugged in** (check marks); **Other devices…** (opens AIM's Settings at its "Other devices" section); **Open the log folder** (`%LOCALAPPDATA%\AIM\logs` in the file manager); a line; **Quit AIM**. The status line reads `Starting…`, `Idle`, `Importing 41 of 120` (one import running), `2 imports running`, `Stopping…`, `AIM could not start` or `AIM has stopped`. The two check marks are the settings `startAtSignIn` and `openOnCard` of `desktop.json`; they show what is stored, and a click that cannot be saved leaves the mark as it was.
- **Quit AIM** with nothing running shows the window with "Stopping AIM…" until AIM has stopped, then the app goes. **While an import runs** (the status line shows one) it asks first: the message is **An import is running**, the buttons **Quit AIM** and **Cancel** (Cancel is the default and what Escape gives): "Quitting ends the import after the file AIM is copying now, which can take up to half a minute, and the import is recorded as failed (interrupted). The files already copied stay copied. The next time AIM starts, a card or camera that is still plugged in imports again if automatic import is on, and skips the files already imported; otherwise start the import yourself." Cancel changes nothing, and the window is hidden again if it was hidden. A question that cannot be shown counts as Cancel once, and the next Quit asks nothing, so a person can always quit. Whether an import runs is what the page last told the app: while the page's event stream is down (the PC slept, the worker restarted) the app keeps the last text, so a Quit may ask a question that is no longer true or not ask one that is.
- **The stop itself is as before.** The app writes a `stop` line to the supervisor, which gives a running import its 30 seconds ([operations.md](operations.md#how-a-stop-reaches-the-worker)); the app never ends AIM by force, except that a supervisor that has not exited 50 seconds after the stop is ended through its handle ([The stop's timing](#the-stops-timing)), and exits only when the supervisor has.
- **A second launch** (the Start menu again, a double click on `AIM.exe`) shows the first window, restored if it was minimised or hidden, and starts nothing. **Since `1.19.13` (D134) a launch made while the AIM that held the lock is still ending** (killed or crashed, or showing "Stopping AIM…") **waits for it instead of ending silently:** the running AIM answers a launch within 3 seconds by writing a small file (`launch-acks/<id>` in AIM's data folder) and an AIM that is ending answers nothing, so the launch shows a box **AIM is still closing** (button **Cancel**), asks for the lock again every half second and starts by itself when it is free, for up to 90 seconds, then shows "AIM could not start: a previous AIM did not finish closing within 90 seconds. Wait a moment, then start AIM again." and ends ([To 1.19.13](#to-11913); run in the built app on the agent in build 34 for the second launch and the restart at the kill (and, until `1.19.16`, on Linux in a container); the relaunch during a quit, with a 4 GiB file being copied, passed in the app's smoke on the agent in builds 37 and 39). **`AIM.exe --hidden`** starts AIM with no window (it is what start at sign-in runs; a second `--hidden` launch while AIM runs does nothing). `--quit` wins over `--hidden`.
- **`AIM.exe --quit`** asks a running AIM to quit in order, without the question, and waits for it ([The stop's timing](#the-stops-timing)). It starts nothing and cannot end the other one. It is what the installer uses.
- **Shut-down and sign-out.** The app holds Windows' shut-down back while AIM stops, so a running import is ended in order, and quits when AIM has stopped; Windows then goes on. It does not hold back a shut-down Windows calls critical. The price: if you start a shut-down and then cancel it, AIM is closed. How long Windows gives a held-back shut-down is Windows's; if the process is ended before AIM has stopped, the pipe the app holds closes and AIM stops by itself, and if that cut an import off the next start recovers as after a crash ([operations.md](operations.md#start-up)). Whether Windows delivers these events to a hidden window has not been shown.

### The stop's timing

Since `v1.19.5`. In `v1.19.1` to `v1.19.4` an early close and a start right after a crash waited out a long bound; now:

- **An early close does not wait.** A stop that reaches the supervisor before the worker has written its token asks the worker again every 200 ms for up to 10 seconds, then ends the worker through the handle the supervisor holds. The app's smoke saw the quit of a start that had failed (the impostor run) take 0.6 to 1.8 s where it had taken 35 to 37 s. A job queued in those moments is recovered as interrupted at the next start, as after a crash.
- **A start right after a killed or crashed AIM waits for the old run.** If the app is ended outright (Task Manager, a crash) its supervisor stops AIM in order and is gone in 8 to 9 seconds (measured with an encode running; 45 at the worst, because it ends itself at 43 seconds). A new start in that time finds the settings folder still locked. The starting page then says: "Another run of AIM is still using this settings folder, most likely the previous run, still stopping. AIM waits up to a minute and starts by itself when the folder is free." and the app's output gets `aim: another run of AIM still uses the config folder (most likely the previous run, still stopping): waiting for the folder to be free`, then `aim: the config folder is free (waited N ms); starting`. The wait looks at `aim.lock` every 250 ms for at most 60 seconds, keeps the saved ports (a first start that had stepped around the old web's port is undone), and starts again by itself; after 60 seconds with the folder still locked, or when the window cannot begin the start again, it is the page "AIM is already running on this config folder…" ([When it does not start](#when-it-does-not-start)); a Quit during the wait quits the app with no page (a close of the window only hides it, and the wait goes on). The sentence is true whoever holds the folder (a console run of `node start.mjs`, another install on the same folder): the wait does not tell them apart. The app's smoke started the app 200 to 300 ms after a kill: it waited 0.8 to 1.0 s while the old tree took about 10 s to end, and loaded signed in. Since the race fix, after the web is healthy the app also waits until the start's own worker holds the settings folder (the lock names another token than before the start), up to 60 seconds, before it gives the proof and loads the page: a start that is refused at that point is the same wait for the previous run, with the same sentence, and a second refusal in one run is waited for too (one 60 second budget, at most three waits). Before, a start whose web was healthy before its worker reached the lock could end on "AIM stopped unexpectedly (exit code 3)" (one of three smoke runs on 2026-11-25 did). **Every lock the app reads (this wait, the wait for the previous run, `AIM.exe --quit`, the port check) is the config folder the worker really uses**: the app's own `AIM_CONFIG_DIR` when it is set and not blank, else `%LOCALAPPDATA%\AIM\config`. **Since `1.19.13`** a launch made while Windows is still ending the killed `AIM.exe`, which still holds Electron's single-instance lock, first shows the box **AIM is still closing** and waits for that lock (up to 90 seconds), and goes through the wait above only if the settings folder is still locked when it has the lock ([To 1.19.13](#to-11913)); before, such a launch ended silently.
- **`AIM.exe --quit` and the installer wait for the server and the install folder.** It answers 0 only when the app's own lock is free, no live AIM holds the config folder's lock, and no program runs from the install's `resources\aim` folder (the supervisor, the worker, the web server, the door, the helper and the tools run from there), within 90 seconds; otherwise it answers 1. The lock is judged with the worker's own evidence (a stale `aim.lock` whose process id another program has taken is free; one that is unreadable or damaged counts as held). The listing of programs is Windows PowerShell's `Get-WmiObject Win32_Process` with a 10 second bound, and **a listing that fails, is blocked or is empty counts as "a program runs"**: the installer's "AIM cannot be closed" (below) also appears when PowerShell or WMI cannot list processes, or when `aim.lock` is damaged (start AIM once, or delete the file with AIM stopped). In the smoke a `--quit` launched at once after a second kill answered 0 6.9 to 7.4 s after the kill; 15 of the killed tree's 19 processes were still running when it began and none when it answered. With nothing running it takes about 2.3 s.
- **The app's own bound.** A supervisor that has not exited 50 seconds after a stop was asked (its own 43 seconds and 7 more) is ended through its handle, and the app's output says `aim: the supervisor had not exited 50000 ms after the stop was asked ... ending it by its handle`.
- **If the app is ended outright** (Task Manager, a crash), the pipe it holds to the supervisor closes and the supervisor stops AIM in order by itself: it logs `start: stop: stdin closed: the parent is gone`, gives a running import its 30 seconds and logs `start: stopped, exit 0` (the app starts the supervisor as a detached process on Windows so that the end of the app does not end it in the middle of that stop, `apps/desktop/src/server.ts`; a supervisor that cannot finish ends itself 43 seconds after the stop began, `scripts/start.mjs`). The app's smoke killed the shell with `taskkill /F` while an ffmpeg was encoding a long clip: nothing of the app was left after 7.6 to 9 seconds, the log said the stop was in order and ended with `exit 0`, and the next start found the job already ended as failed by that stop.

### Start when I sign in

Since `v1.19.5`. The switch is the tray menu's **Start when I sign in** (and the `startAtSignIn` setting); it is off by default and Settings has no control of its own for it.

- **On** adds a start entry for your Windows account only (no administrator rights): a value under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` that runs `AIM.exe --hidden`, and its approval under `...\Explorer\StartupApproved\Run`, named after AIM's application id. The next time you sign in, Windows starts AIM and AIM goes straight to the tray icon with no window; click the icon, or choose Open AIM, to open it. No hint is shown for a hidden start.
- **Windows' own switch wins.** The entry is listed in Task Manager under Startup apps and in Settings, Apps, Startup. If you switch it off there, AIM reads that at its next start, shows its own switch as off and does not turn it back on by itself; switching it on again in AIM does. If Windows keeps the entry from being written (a policy, a virus scanner) the switch goes back to off and the log says why.
- **An upgrade** keeps the entry as it was (on, off, or switched off in Task Manager). **An uninstall** removes it (both values). **A zip** moved to another folder: the entry still names the old place until AIM runs from the new one, and then AIM replaces it with one for that place; until then a sign-in starts nothing (the old folder is empty) or the old copy; delete the zip's folder without switching the switch off and a dead entry is left (Windows ignores it).
- A run of the app from a clone (`electron .`) never writes an entry: the switch is stored and one log line says why. (Until `1.19.16` the unpacked Linux app wrote `~/.config/autostart/aim.desktop` for the same switch; the Linux desktop app is gone until the AppImage, D144.)
- Not shown by anyone: that a sign-in starts AIM hidden with the icon present, that the entry shows in Task Manager and a switch-off there is read, what an install over an older version does to it, and that the uninstaller removes both values. The owner's list has each ([testing.md](testing.md#checks-only-the-owner-can-make)).

### Notifications, and "Open when a card is plugged in"

Since `v1.19.5`.

- **Notifications.** While AIM's window is hidden, minimised or not the window in front, AIM shows the notices it records on its Notifications page (an import finished or failed, a card needs attention) as a Windows notification. Clicking one brings the window to the front at that notice's page (the job, or the Cards page). While the window is in front and focused nothing is shown, since AIM's own pop-up is on the page. At most five a minute and one per notice are shown; the rest are on the Notifications page, and the tray icon shows they are unread. An installed AIM shows a notification; a zip (no Start menu entry) shows the tray icon's balloon, which behaves the same when clicked. The text is the entry's own, cut at 200 characters for the title and 1000 for the body; a link that is not a page of AIM opens the Notifications page.
- **Open when a card is plugged in** (the tray's check mark, on by default). When AIM has taken a card, a camera or a phone as something to import (the card is waiting, importing or done), the window comes to the front, restored if minimised, as Open AIM does, and stays on the page it was on; at most once in five seconds. It does not open for a stick that is no camera card, a device you told AIM to ignore, one AIM could not read, a drop folder, an upload or a network source. A network camera AIM finds by its address does open it. **The limit:** a card that was in when AIM started, that came while the page's event stream was down (the PC slept, the worker restarted), or that a pushed state listed before its own first notice, is taken as already there and opens nothing. Windows may refuse to bring a window forward for a program in the background; the AIM button on the taskbar then flashes instead (not yet seen).
- The page keeps its event stream alive in a hidden window (background throttling is off for the window), which is why a hidden AIM still hears a card. The cost is that a hidden window keeps painting and its page believes it is visible.

### Other devices

Since `v1.19.5`. **Settings, Other devices** has the switch **Let other devices open AIM**, off by default (the tray's **Other devices…** opens it). It lets a phone or another PC on your network open AIM in a browser. The window itself never changes: AIM's web server still listens on `127.0.0.1` only, and a small forwarder, the door, which the supervisor starts when the switch is on, is what listens on the PC's private addresses.

- **It needs a browser sign-in first** (Settings, Account and storage, Browser sign-in: a name and a password), because another device signs in with them; without one the switch is grey and says "Other devices sign in with a name and password. Create the browser sign-in first." with a link to that section. It is also grey and says "Other devices need the sign-in to be on." when the login is off (`AIM_AUTH=off`, or an empty `AIM_USERNAME`).
- **Turning it on asks first**, in AIM's own window: **Let other devices open AIM?** "Anyone on your network can then reach AIM's sign-in page at this computer's address. They need the browser sign-in's name and password. The connection is not encrypted: use it only on a network you trust." with **Allow** and **Keep off** (Keep off is the default and what Escape gives). After Keep off AIM does not ask again for a minute, then for 2, 4, 8, 16 and at most 32 minutes after each further Keep off, and says "You chose to keep other devices off a moment ago. Try again in N minutes."; an Allow, or a new start, resets it. AIM asks only while its window is shown ("Show the AIM window first: AIM asks this question only while its window is shown."). The choice is remembered (`otherDevices` in `desktop.json`, written only by the app, after the question): at each start AIM opens to other devices without asking again once its page is up. **Turning it off** needs no question, closes the door at once and restarts nothing; if the settings file cannot be written, the page says "Other devices are off now, but AIM could not save that: it will open to them again at its next start. Turn it off again then." and AIM tries again at the next change and when it stops.
- **What is shown:** addresses such as `http://192.168.0.3:8000`, each with the network connection it belongs to ("Ethernet", "Wi-Fi"), to type in the other device's browser, with "Type one of these addresses in a browser on the other device, then sign in with the browser sign-in's name and password." The port is the web's real one (not 8000 when 8000 was taken). Only addresses on private networks are served: `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10` (Tailscale's) and the IPv6 unique-local `fd00::/8`, at most 16, never loopback, link-local, public or global ones; an IPv6 address is in square brackets. The computer's name (`http://<name>:<port>`: "This computer's name works as well") is shown only while every address the door could use is open, and whether it works depends on your router and the other device. If another program already answers at an address, Settings warns "Another program is answering at <address>. Do not sign in there." The names of network connections are the system's own: only an administrator can name one, so a name that reads like an instruction is the machine's own doing, and the environment you start AIM in is trusted (it is your own account's).
- **When it does not open**, Settings says one of: "Other devices need the sign-in to be on."; "AIM could not open itself to other devices."; "The part of AIM that other devices connect through stopped, and AIM is starting it again."; "AIM could not start listening for other devices." (after 10 seconds without an answer; the switch stays on and the addresses appear when it answers); "AIM is not listening on any address of this computer yet."; "AIM found no address of this computer on a private network, so no other device can reach it yet."
- **The connection is plain http**, so anyone on that network can read what is sent, the password included, and a browser that is not on `localhost` cannot use the secure-context features of the page (clipboard copy, keeping a folder, the upload's wake lock). **The first time the door listens, Windows may ask to allow "Node.js JavaScript Runtime" through its firewall: that is AIM's own `resources\aim\node\node.exe`**, and an administrator has to allow it for private networks. The rule is for that program, so it also allows every Node script AIM's Node runs (the worker's children included).
- **What stays closed.** The door refuses WebSockets and any `Upgrade`, every method but GET, HEAD, POST, PUT, PATCH, DELETE and OPTIONS, a body over 17 MiB (413), more than 256 connections (32 from one address) and a request the web should not see; it adds `x-forwarded-for` and `x-aim-door` itself and removes any copy a client sent, and the web treats a request that carries `x-aim-door` as never the window, never the proof and never the setup ([api.md](api.md#the-desktop-apps-window)). **The setup page stays closed to browsers** (the browser sign-in is made in the app). The web's own sign-in limits apply (5 failed sign-ins per address in 15 minutes, 50 in all): anyone on the network can use up the 50 and block browser sign-ins for 15 minutes; the window is not affected.
- **When the web ends** while AIM runs, AIM ends everything in order and the window says "AIM's web part stopped, so AIM is being ended in order. Close this window or quit AIM from the tray, then start it again. An import that was running is being ended and is recorded as failed (interrupted); the files already copied stay copied. The next time AIM starts, a card or camera that is still plugged in imports again if automatic import is on, and skips the files already imported; otherwise start the import yourself." From the moment the web ends the window sends nothing to its port (another program could take it), and the supervisor no longer starts only the web again after 1 to 30 seconds.
- **The settings file.** The old `network` key of an earlier build is ignored and left where it is. Editing `otherDevices` to `true` by hand opens the door at the next start with no question: it is your own file.
- Nothing of this has run for real: the door, the question, the firewall prompt and a phone signing in are for the owner's list ([testing.md](testing.md#checks-only-the-owner-can-make)). The door's code ran against real sockets on loopback addresses in `test:scripts`.

### When it does not start

The window then shows a page with a heading ("AIM could not start", or "AIM has stopped" when AIM ended while it ran), the reason, the last 30 lines of the log and "Close this window to quit AIM." There is no Try again: close the window and start the app again. The reasons, in the words the page uses:

- **AIM is already running on this config folder. Another AIM, in a window, in the system tray or started from a console, holds it. Close that one, then start this one again.** A native run (`node start.mjs`) or another copy of the app holds the same `%LOCALAPPDATA%\AIM\config`, for example one started by Task Scheduler. Since `v1.19.5`, when the holder is an earlier run that is still stopping (the common case after a crash), the app first waits up to a minute for it and shows the starting page's sentence from [The stop's timing](#the-stops-timing); this page is what is left after that minute.
- **AIM could not start: Another program is using port N, which AIM needs (the program "name.exe", process P). Close that program and start AIM again; if it is still running then, AIM moves to the next free ports.** Since `v1.19.5`. The port is the web's. The part in brackets is there when Windows names the program (a name is cut at 64 characters and shown as a quoted label; control and direction characters are taken out), and is left out when it does not. How AIM gets there: at **every start** it looks at the saved web port (Windows' `netstat.exe` and PowerShell's `Get-WmiObject Win32_Process`, by absolute path; nothing is ever sent to the program that holds it). An **own leftover** (this install's own `node.exe`, run by your account, whose parent is not a live AIM of this install, with no live AIM holding the config folder's `aim.lock`) is ended, through the handle PowerShell holds for it (never its children), the saved port is kept and the app's output says `aim: ended a leftover AIM that held port N: process P (path)`. **Anything else is never ended**: AIM steps around it to the next free pair and remembers that, as in [Ports](#ports). The same look is made when the web could not bind its port after the check, or when the program on the port answered the health route and gave the wrong proof: a leftover of your own is ended and AIM starts again once (at most one end per run), a stranger gets this page, and where the table cannot be read the older sentence below is shown. To find the program yourself: `netstat -ano | findstr :N`, then `tasklist /FI "PID eq P"`. The smoke ran both leftover cases for real with a stand-in made from the app's own `node.exe` and ended it; it ran the stranger with an impostor, which got no request that carried the secret and no page, and was not ended.
- **Another program is answering on AIM's port, so AIM did not open its page and sent it nothing. Close that program, or restart the computer, then start AIM again.** Something other than AIM's web answered on the port, and the app stopped the server it had started. Since `v1.19.5` this page is shown only where no holder can be found or named (the table cannot be read, or it is not Windows); otherwise the page above names the program. The second form, "AIM's web did not give its proof in time, so AIM did not open its page and sent it nothing. Start AIM again. If this keeps happening, another program may be using AIM's port.", is the same check getting no answer twice.
- **AIM could not read its settings file, so it did not start. Nothing was changed. Another program, such as a virus scanner, may be holding the file for a moment: start AIM again.** The app waits about a second for a file a scanner holds; it moves nothing and starts on no default ports.
- **AIM could not clear what an earlier visit left in its window, so it did not open its page. Start AIM again. If this keeps happening, close AIM and delete the window folder in its data folder.** That is `%LOCALAPPDATA%\AIM\window`.
- **AIM stopped while it was starting (exit code N).** AIM ended before it answered; the log's lines say why.
- **AIM did not answer within 180 seconds and is being stopped.**
- **AIM could not start: No free pair of ports between 8000 and 8099: another program holds them. Close it, or free a port, and start AIM again.** (The numbers are the range it tried.)
- **AIM's window stopped working. AIM itself is still running, and an import that is running goes on until you close this window. Then start AIM again.** Since `1.19.17`. The window's page crashed (the renderer ended for any reason but a clean exit) or the app's page failed to load. The app first loads the page again, at most 3 times in 60 seconds; only past that does it show this page (a hidden window is shown then), and the server is left running and closing the window quits AIM in order, as on the other failed pages. It was proved with stand-ins only: nobody has crashed a real renderer (the owner's check is to end one with the Task Manager). Before `1.19.17` a crashed page was never noticed: the window stayed blank, and a hidden window stopped notifying.
- **AIM stopped unexpectedly (exit code N).** AIM ended while it ran. A refusal of the worker (exit code 3: another AIM holds the folder) in a window that is already running shows "AIM is already running on this config folder…" instead, never this page.
- **AIM's web part stopped, so AIM is being ended in order. Close this window or quit AIM from the tray, then start it again. ...** (heading "AIM has stopped"; the whole sentence is in [Other devices](#other-devices).) Since `v1.19.5`: under the app a web server that ends on its own ends AIM, because in the gap before a restart another program could take its port.
- **AIM could not be started: <the system's own message>.** The app could not start `node.exe` at all, so the words after the colon are the system's own.
- **AIM was stopped while it started.** A stop (the window closed, `--quit`, a sign-out) arrived before AIM answered. Since `1.19.17` this also holds for a stop that arrives in the instant the app reads the lock file's token: before, the app then started the server and nothing stopped it (the window said "Stopping AIM…" for good); now it quits.
- **<NAME> must be a full path, and it is "…". Set it to the full name of the folder or file, or remove it.** Since `1.19.17`. One of `AIM_CONFIG_DIR`, `AIM_IMPORT_ROOT`, `AIM_LOG_FILE`, `AIM_BUNDLED_TOOLS_DIR` or `AIM_HELPER_PATH` in the environment the app is started in names a relative path (on Windows a full path is a drive and a slash, or a server name: `\x`, `/x` and `C:x` are not). The box is for a normal launch; `AIM.exe --quit` shows nothing and goes on without the bad variable, so the installer can still stop a running AIM. `AIM_LOG_FILE` also moves the failed page's log lines and the tray's "Open the log folder".

Where there is no window to show a page in (the window could not be made, a system that is not Windows (the box is the sentence "the AIM desktop app runs on Windows only; on Linux, run the server image (docker)", and a `--quit` launch exits 1 and shows nothing), no home folder, the window's folder could not be made), a message box titled AIM says the reason and the app exits. The log is `%LOCALAPPDATA%\AIM\logs\aim.log`.

### Upgrade

Run the newer installer. It first runs the installed `AIM.exe --quit` and waits (up to 90 seconds) for AIM to stop in order, so a running import is not cut off, **and, since `v1.19.5`, until the server has let go of the config folder and no program runs from the install folder** ([The stop's timing](#the-stops-timing)); then it replaces the files and starts AIM. If AIM has not stopped in that time (or, since `v1.19.5`, if PowerShell or WMI cannot list processes, or `aim.lock` is damaged) the installer says "AIM cannot be closed. Please close it manually and click Retry to continue." with Retry and Cancel; a silent install (`/S`) in that case stops with exit code 1 and leaves the old version. Nothing in the installer ends a process by force, which the packager's own installer would have (that step is replaced). The old version's uninstaller, which an install over it starts, asks the same way, so the question is put at most twice and both answer at once when AIM is not running. The data stays, and the database migrates at the next start as in any upgrade ([Upgrading](#upgrading)). A zip is upgraded by closing AIM and unzipping the new one into a folder of its own; the data folder is shared. **Quit AIM before updating from a version older than `1.19.13`** (the installer does it for you; with a zip or a package, quit it yourself): an AIM that old never answers a launch of the new one, so the new AIM waits the 90 seconds of its relaunch wait and then shows its error box ([To 1.19.13](#to-11913)).

### Uninstall

Windows' installed apps, **AIM**, Uninstall. It asks the running AIM to quit in the same way, removes the app, its Start menu entry and, since `v1.19.5`, the start-at-sign-in entry (an upgrade keeps it), and **leaves your data** (`%LOCALAPPDATA%\AIM`: the database, the settings, the logs): delete that folder yourself to remove everything. The uninstaller's `--delete-app-data` is not a way to do that; the app keeps the window's storage under AIM's own data folder, not in the folder that option clears.

### Ports

The app uses **8000** for the web server and **8001** for the worker, both on `127.0.0.1` only. Before it starts AIM it checks that each of them is free: a port is free when the shell can listen on it on `127.0.0.1` and a connection to `127.0.0.1:<port>` made right after (it sends nothing) is refused; an accepted connection, a 1 s timeout or any other error counts as taken, so a program on the wildcard address (IPv4, or IPv6 dual-stack) is seen, and one that listens only on IPv6 or on `[::1]` reads free (AIM's web binds `127.0.0.1` and starts beside it). The shell never listens on any other address. Until `v1.19.4` the check also listened on every address (`0.0.0.0`), and the first listen of a program with no firewall rule there made Windows ask its firewall question at the first start; that question belongs to turning Other devices on ([Other devices](#other-devices)). When one is held it takes **the next free pair**, 8002 and 8003, then 8004 and 8005, and so on, up to 50 pairs, and **remembers** the pair in `desktop.json` (`webPort` and `workerPort`), because the web's address is the page's origin and the window keeps its theme, its upload identity and its kept folders per origin: the port does not change from one start to the next without a reason. A remembered pair is tried first at each start. **A held saved port that is a leftover AIM of your own is ended and kept, not stepped around** (since `v1.19.5`; [When it does not start](#when-it-does-not-start)); a program that is not AIM's is never ended. The window's own address is `http://127.0.0.1:<webPort>`; the app shows it nowhere, except that Settings, Other devices lists the addresses other devices type when that switch is on ([Other devices](#other-devices)). A page cannot change the ports; edit `desktop.json` with the app closed, and with two different ports that are free, to move them.

### Two Windows accounts signed in at once

Each Windows account that runs the app has **its own** AIM: its own `%LOCALAPPDATA%\AIM` (database, settings, history, log, `desktop.json`), its own single-instance lock and its own `aim.lock`, so neither refuses the other as "already running" and neither sees the other's imports. What they share is the PC's ports. The account that starts first takes 8000 and 8001. **rclone's service no longer collides** (since `v1.19.5`; `v1.19.1` to `v1.19.4` had a fixed port and the second account's rclone jobs failed): the worker's rclone daemon asks for `127.0.0.1:5572` first and, when another program holds it (the other account's daemon, say), starts on one free loopback port found at that moment, with a password of its own made for each start that only that worker knows (`apps/worker/src/rclone/rcd.ts`; [operations.md](operations.md#one-rcd-for-every-instance)). Which of the two accounts has 5572 is whoever started rclone first. The worker's tests, and the real-tool suites against the real rclone 1.75.2 on the development PC, showed that a held 5572 gets one retry on another port and that a daemon refuses another one's password (rclone's wording on Linux is for the Linux lane to show); **nobody has run two accounts**, so the other account's real program taking the port has not been seen (an optional check in the owner's list tries it). The second account's app finds them held, takes 8002 and 8003 and remembers that in its own `desktop.json`: its browser address is `http://127.0.0.1:8002`, and it keeps that pair even when the first account later closes AIM. Which account's AIM answers at 8000 is whichever started first, so two people on one PC should not rely on the address; each reads `webPort` in its own `desktop.json` (no file means 8000). Both read removable drives, and nothing in AIM tells one account's AIM about the other's, so a card that both are set to import is read by both. That has not been tried; what is built is the separation above.

### Moving a native install's settings into the app

A native Windows run of `v1.18` (`node start.mjs` from a build folder) keeps its data in the config folder `%ProgramData%\AIM` (or the folder `AIM_CONFIG_DIR` named). The app keeps its own in `%LOCALAPPDATA%\AIM\config`, and **does not move anything by itself**. Settings, destinations, card history and the browser user all live in the database, so moving the database moves them. Do this by hand, with AIM stopped, **before the first start of the app** (the app makes a new empty database at its first start):

1. Stop the native AIM: `node start.mjs stop` in its build folder, until it prints `AIM stopped`. If Task Scheduler starts it at logon, disable that task, or it will start again and take port 8000. Remove any user environment variable you set for it, `AIM_CONFIG_DIR` in particular: the app obeys it ([the switches](#the-switches-of-the-server-under-the-app)) and would use that folder instead.
2. Make the folder `%LOCALAPPDATA%\AIM\config` if it is not there.
3. **Copy** (do not move: keep the old folder until you are sure) these from the old config folder into it: `aim.db` and, if they are there, `aim.db-wal` and `aim.db-shm` (all three or none; they are one database); and, if you use them, `thumbs\` (the thumbnails of past jobs), `plugins\`, `scripts\` and `tools\`; and **`rclone\`** if you use an rclone destination or the rclone remote source: it holds `rclone\rclone.conf`, the remote definitions and their credentials, which the worker reads from `<config folder>\rclone\rclone.conf` (`apps/worker/src/app.ts`, `SharedRcd`'s `configPath`). Without it a destination or source that names a remote finds no such remote in the app.
4. Do **not** copy `aim.lock`, `worker.token` or `work\`: the lock belongs to a running AIM, the token is made by the app's own first start and `work\` holds only a running job's files.
5. Start the app. The database migrates at the start as in any upgrade; the older AIM is not made to read it again, which is why the old folder stays.

If you already started the app once, close it, and delete `aim.db`, `aim.db-wal` and `aim.db-shm` from `%LOCALAPPDATA%\AIM\config` first: the new empty database would otherwise be mixed with the copied one.

**What this moves**: the settings (destinations, sources, transforms, notifiers, import behaviour), every card's nickname, rules and history, the record of what each destination holds (so nothing is copied twice), the job history and the browser sign-in; with `rclone\` also the rclone remotes. A native run that kept `AIM_CONFIG_DIR` somewhere else keeps `rclone\rclone.conf` in that folder. **What it does not move**: the build folder and its programs (the app carries its own); environment variables and Task Scheduler entries; the app's own `desktop.json` and window storage (new); the files already imported (they stay where they are). A destination whose root was `C:\AIM\import` keeps working, because the app allows any folder; the app's *default* import folder for a new destination is the one in [The folders](#the-folders) and the old `C:\AIM\import` is not moved or deleted. The browser's saved theme for `http://127.0.0.1:8000` stays in that browser.

### The switches of the server under the app

The app starts the server through [the desktop switches](#the-desktop-switches). It always sets `AIM_DESKTOP=1` (the one thing that makes the server a per-user desktop install: D122), `AIM_PARENT_LINK=stdin` (the pipe through which it stops AIM), `AIM_DESKTOP_SECRET`, `PORT`, `HOSTNAME=127.0.0.1` and `AIM_WORKER_URL`, and a value you set for any of those in your own environment is replaced. It sets these folders and paths by default, and **a non-blank value of the same variable in the environment the app is started in wins**, so a user environment variable reaches the app: `AIM_CONFIG_DIR` (default `%LOCALAPPDATA%\AIM\config`; the app's own waits, `--quit` and its port check read the lock in that folder too), `AIM_IMPORT_ROOT` (the import folder above), `AIM_LOG_FILE` (`%LOCALAPPDATA%\AIM\logs\aim.log`), `AIM_BUNDLED_TOOLS_DIR` (`resources\aim\tools\win32-x64`) and `AIM_HELPER_PATH` (`resources\aim\helper\aim-helper.exe`). It does not set `AIM_ALLOWED_ROOTS`, which unset means any folder in desktop mode. Every other variable passes through to AIM unchanged (`AIM_AUTH`, `TZ`, a proxy's, ...), **except that, since `v1.19.5`, every variable whose name begins with `AIM_START_` (in any case) is dropped**: those are the supervisor's test seams (`AIM_START_CMDS`, `AIM_START_DOOR_CMD`, `AIM_START_ASK_WAIT_MS`, ...), and an environment of yours must not be able to change what the app starts.

**The secret is the app's own.** `AIM_DESKTOP_SECRET` is made at each start and is never kept; do not set it yourself. Set in a console run of a build folder it would close that run's setup page to browsers and sign in any request that carries the header, which is what it is for and not a way to have a password.

**`AIM_DESKTOP_SMOKE` is the gate's, not yours.** The app reads one variable for the app smoke, `AIM_DESKTOP_SMOKE=<file>` ([testing.md](testing.md#variables-the-test-runners-read) says exactly what it makes the app do). If it is set in your environment, the app writes that file and **opens no link of the page in your browser** (it records the address instead), so a link to another site seems to do nothing. The app says so in one line that starts `aim smoke:` and names the file, on its own standard error (not in `aim.log`): the gate reads it through a pipe it opened (`AIM.exe --quit` with nothing running must print exactly one; a launch that cannot go on prints a second line saying why); whether a console shows it to a person who starts `AIM.exe` from one is not shown. A blank value counts as unset: remove the variable.

### Building the app from a checkout

You need Windows 10 or 11 x64, Node 24.2 or later, a clone, and network access the first time. In the clone's root, in PowerShell:

```powershell
corepack pnpm install
corepack pnpm tools:fetch --only=node     # once: AIM's own Node
corepack pnpm build:desktop --dir --fetch  # the unpacked app first
corepack pnpm build:desktop --fetch        # then the installer and the zip
```

- **Node and the tools come from where `tools:fetch` put them**: `vendor\tools\win32-x64` of the clone, or the folder `AIM_BUNDLED_TOOLS_DIR` names (set it first, in the same window, in a checkout that has no `vendor\tools`: `$env:AIM_BUNDLED_TOOLS_DIR = '<the win32-x64 folder>'`). `--only=node` fetches only Node (one file: `https://nodejs.org/dist/v24.22.3/node-v24.22.3-win-x64.zip`, 37,762,649 bytes, SHA-256 `e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f`, checked before it is unpacked; it keeps `node.exe` and `LICENSE`), and `--to=<folder>` names the tools folder to put it in. A bare `corepack pnpm tools:fetch` fetches Node and every program ([Tools on Windows](#tools-on-windows)), which includes running Python's `pip` and Windows' `msiexec`. The app build wants Node and every shipped tool (ffmpeg, rclone, restic, dnglab, Hugin) and stops, before it builds anything, saying which is missing and where it looked.
- **`build:desktop` downloads nothing unless you pass `--fetch`.** Without it, it first checks that every file the packager would fetch is in the packager's caches and stops with the list and the command if one is not. With `--fetch` the packager may download these (each from github.com, redirected to `release-assets.githubusercontent.com`, each checked against the hash written in the packager's source or in this repository):

| For | File | SHA-256 | Cache |
| --- | --- | --- | --- |
| `--dir` and the full build | `electron-v45.3.4-win32-x64.zip`, from `github.com/electron/electron/releases/download/v45.3.4/` | `b177908b5c48dad990612d7861fc8f03f8c06be0ca3351383a83cc11dd8e9144` (pinned in the configuration, so the release's `SHASUMS256.txt` is not fetched) | `%LOCALAPPDATA%\electron\Cache` |
| the full build only | `7zip-win-x64.tar.gz` (release `7zip@1.0.0` of `electron-builder-binaries`) | `be071f15bd6da2f78fe81c6ddef2009b0c4d8a51f36b780cb806c7e6df95e1b3` | `%LOCALAPPDATA%\electron-builder\Cache` |
| the full build only | `nsis-3.0.4.1.7z` | `9877df902530f96357d13a7a31ae2b9df67f48b11ffc9a1700a7c961574ec5fa` | the same |
| the full build only | `nsis-resources-3.4.1.7z` | `593a9a92ef958321293ac6a2ee61e64bf1bd543142a5bd6b3d310709cc924103` | the same |

  `ELECTRON_CACHE` and `ELECTRON_BUILDER_CACHE` move the caches; `ELECTRON_BUILDER_7ZIP_PATH`, `ELECTRON_BUILDER_NSIS_DIR` and `ELECTRON_BUILDER_NSIS_RESOURCES_DIR` name local copies. The packager downloads no `winCodeSign` archive, icon tool, `fpm`, signtool, Windows Kit or Electron header for an unsigned Windows build of this configuration (read from the packager's source, not from a run). Without `--fetch` the packager step starts no request the script did not account for and downloads no program, unless a cache file is removed between the check and the packager's read; that is a statement about the packager step only, because `corepack`, `pnpm` and the web build before it use the lockfile and their own store, and the whole script is not offline.
- **What it does**, in order: the icons, the shell's bundles, the server folder with Node (`build:app --with-node`, into `dist\desktop-aim`), then electron-builder, then a check of the result (the layout, the shell's archive, the tools, no link). The owner's first build took about 6 minutes from the packager's start to the installer on the development PC (the web build before it was not timed); the unpacked app is 1.1 GB in 11,152 files, and the installer is 261 MiB and the zip 379 MiB (one build, one PC). The output is `dist\desktop\win-unpacked\` (the app, unpacked), `dist\desktop\AIM-<version>-win-x64-setup.exe` and `dist\desktop\AIM-<version>-win-x64.zip`; `--dir` stops after `win-unpacked`. `dist\desktop\builder-effective-config.yaml` appears when the output is a terminal: the packager's record of the configuration it used, not an artifact. `build:desktop` builds for Windows x64 only (D144, `1.19.17`): `--target=linux` is refused with one sentence ("the desktop app is built for Windows only; the Linux app returns as an AppImage") and so is `--arch=arm64`, because Windows has no arm64 app (design 6.10); the usage line is `[--dir] [--fetch] [--target=win] [--arch=x64]`. The version is the root `package.json`'s (a release's number is stamped into every `package.json` by the pipeline, [The Windows app's lane](#the-windows-apps-lane)). Exit codes: 0 done, 1 the app is wrong or a download is needed and was not asked for, 2 a refused argument.
- **A warning in the installer's script fails the build**: the NSIS compiler's warnings are errors on purpose, so a mistake in `apps/desktop/build/installer.nsh` stops the installer step with the compiler's own text. That script compiled at the first real build, which stops on a warning, so it had none (the installer exists); a change to it is compiled by the next build. If a message does not name the line, run again with `$env:DEBUG = 'electron-builder'`. The `--dir` build does not run the installer step.
- **The first real build has run, once.** The owner ran `node scripts/build-desktop.mjs --fetch` on the development PC and it ended with the installer and the zip; what it showed and what it did not is in [testing.md](testing.md#what-the-owners-first-build-must-show). A build that produced the files is not a test of the installed app.

`corepack pnpm build:app --with-node` alone builds the server folder with `node\` in it (without the flag the folder is as it was). It stops before touching its output folder when no fetched Node matches the pin, and says `corepack pnpm tools:fetch --only=node` (and `--to=<folder>` when `AIM_BUNDLED_TOOLS_DIR` names the folder).

## Windows

AIM runs natively on Windows 10 and 11 (x64): the worker and the web server run directly on Node, started by `start.mjs`, with no Docker. It
covers card readers, USB and network cameras, the drop folder, browser uploads and rclone remotes; no card reader and no camera has been tried on real hardware yet (the owner's checks are in [testing.md](testing.md#checks-only-the-owner-can-make)):

- **What this release delivers.** AIM starts, creates a private config folder, imports from a card reader (a USB card reader or stick that Windows mounts), a USB camera or phone, a network camera, a drop folder and a browser upload, starts the rclone
  remote source and says whether rclone is installed, takes a folder on a drive letter or a network share as a destination root, lists the
  programs it can use and which are missing, and stops cleanly (with the 30 second grace for a running import) or, when it is ended outright, ends the
  tools it had started (with the helper below; a helper that dies ends AIM). The code paths for those are built, and tested on Windows with stand-ins. The programs that transforms and destinations start were run on the development PC, a Windows 11 machine with the builds
  `corepack pnpm tools:fetch` downloads (ffmpeg 9.0.2, rclone 1.75.2, restic 0.19.1, dnglab 0.8.0, Hugin 2025.0.1 and ASC MHL 1.2), by the real-tool tests ([testing.md](testing.md#the-native-real-tool-gate-preflightlanenative)); no other build of them is promised. A real network share has not been tried.
- **The card reader** reads a card in place, as a drop folder is read, and Unmount ejects the volume; both are built and tested with a fake helper and without a card. The first real eject on
  a card is the owner's check ([testing.md](testing.md#checks-only-the-owner-can-make)), so if a row says Windows would not let AIM eject a card, eject it in Windows. It needs the
  device helper ([below](#the-windows-helper)); what counts as a card is in [operations.md](operations.md#card-readers-on-windows).
- **The cameras** are two sources. **Camera (USB)** reads a camera or phone plugged in over USB in PTP or MTP (file transfer) mode through Windows Portable Devices, by the same second copy of `aim-helper.exe` that the card reader uses; it is
  added to a new Windows install, and an install made before it has to add it (Settings, Sources, Add source, Camera (USB)). **Network camera** reads a camera by address over PTP/IP with a client inside AIM and needs nothing installed. Both only read: a camera's card is read-only to AIM, and no command that
  writes, formats or deletes on a device is built in. **Both are built and tested with stand-ins (a fake helper, and a camera written from the protocol's own packet layouts) and have not been tried on any real camera or phone.** USB is the supported way for every maker; a Sony, and a current Nikon Z, are recorded as "not supported over the network; use USB"
  ([operations.md](operations.md#network-cameras-what-each-maker-needs)). Both need no tool from you; the USB camera needs the helper ([below](#the-windows-helper)).
- **Not yet.** The programs the transforms and some destinations start (ffmpeg, rclone, restic and the rest) come with a build
  folder only if you fetched them before you built it: one command fetches them ([Tools on Windows](#tools-on-windows)), and `build:app` copies what was fetched into the folder. The Windows desktop app carries its tools and its own Node, so a fresh machine needs nothing else ([The desktop app](#the-desktop-app); built in `v1.19.1`; a script has run the unpacked app; the owner has installed `v1.19.12` and has not yet used it by hand; `v1.19.6` gives Hugin and dnglab the Microsoft runtime files they need, shown by build 16's fetch on the Jenkins agent and not on any other PC). There is no Linux desktop app (D144); on Linux the server image is the way to run AIM.
- **Not offered.** A Windows service does not exist. An installer exists only as the desktop app's, which is not offered publicly ([The desktop app](#the-desktop-app)). There is no Windows container image any more (`v1.18.2` to `v1.18.6` built one; `v1.19.0` removed it: [The two images](#the-two-images)). macOS and Windows on
  Arm are not supported. Video transforms encode in software only, with no hardware encoder. WSL2 with `usbipd` is neither supported nor
  tested. The Cypress end-to-end suite and the loop-device suite stay on the Linux image.
- **The Linux image on Docker Desktop** still works as a second way to run AIM (it is the only image there is for Windows), with the same limit as before: it reaches network sources (the
  drop folder, browser uploads, rclone remotes) but cannot be handed a USB card or camera. The rest of this page describes that
  image.

### What you need

- Windows 10 or 11, 64-bit Intel or AMD (x64).
- Node 24.2 or later, 64-bit, from nodejs.org, so `node` runs in a console.
- AIM's build folder, which you build from a clone ([below](#build-the-folder-from-a-clone)). It holds `start.mjs` and, beside it, `worker\`
  (the worker, `worker\dist\main.mjs`), `web\` (the Next.js server, `web\apps\web\server.js`) and `helper\` (`helper\aim-helper.exe`, see
  [The Windows helper](#the-windows-helper)), and a `VERSION` file. `start.mjs` starts the worker and the web server with the Node that runs it.
- Optionally, the programs the features you use need ([Tools](#tools)). AIM starts without any of them.

### Build the folder from a clone

You need Node 24.2 or later, a clone of the repository and network access (no SDK, no administrator rights; run it in a normal console). Every command is
`corepack pnpm …`, which needs no set-up step; Corepack may ask once whether to download pnpm.
In the clone:

```powershell
corepack pnpm install
corepack pnpm build:app
```

`build:app` took under a minute on the development PC when the clone had been built once before (the whole native smoke, which includes this build and also encodes a clip, took about 1.5 minutes there); a first build, and `corepack pnpm install`, take longer. It builds the web app and the worker, deploys the worker with its production dependencies, compiles the
helper with the C# compiler that ships with Windows, and writes `dist\aim\`: `worker\`, `web\`, `start.mjs`, `helper\aim-helper.exe`, `VERSION` (the version of the clone)
and, when you fetched the tools first ([Tools on Windows](#tools-on-windows)), `tools\win32-x64\` with them. The build fails when the deployed worker holds no copy of the Immich CLI, which ships inside it, and (since `v1.18.4`) when the built HEIC decoder is missing (`worker/dist/heif-wasm-child.mjs` beside `main.mjs`, or `libheif-js`'s `.js` and `.wasm` not resolving to a file inside the deployed worker). With nothing fetched on Windows, the build says there are no fetched tools (and to run `tools:fetch`); on Linux, where the manifest lists none, it says so instead of telling you to run `tools:fetch`, and when `AIM_BUNDLED_TOOLS_DIR` is set it adds that a run from the folder finds the programs there and the folder carries none of its own.
The folder holds copies, with no symbolic link or junction to the clone, so it can be moved to another place on the same machine
type; the one thing that is not a plain copy is each big program of the fetched tools (4 MiB and up), which is a hard link to the file in `vendor\tools` where the volume allows one (a hard link is a real file
that two paths name; deleting one path leaves the file under the other). Start it with `node dist\aim\start.mjs`; the web server is at `http://127.0.0.1:8000`, and `node dist\aim\start.mjs stop` stops it.
`corepack pnpm build:app --out=<folder>` builds somewhere else.

On Windows `build:app` also reads the load-time imports of every native module (`.node` file) it built into the folder, except the fetched programs under `tools\`, and copies beside a module the files of Microsoft's Visual C++ runtime that it imports and Windows does not carry, from the files `tools:fetch` kept from Hugin's installer (today that is the web's password module, which imports `VCRUNTIME140.dll` and `VCRUNTIME140_1.dll`; the web's sharp binding is completed from the worker's copy of the same version); an import that nothing carries fails the build. Without the fetched tools, or with a Hugin folder fetched before the fetch kept those files, it says so (with the command that fetches them) and goes on: that folder starts on a PC that has Microsoft's runtime, and `build:desktop` and `preflight:native` refuse it ([Tools on Windows](#tools-on-windows)). The folder's `VERSION` file is what its supervisor gives the worker and the web as `APP_VERSION` (since `1.19.9`; with no `VERSION` file the supervisor changes nothing, as in the image, and an environment that sets `APP_VERSION` for a folder that has the file no longer wins).

- **Build on the machine type that will run it.** The folder holds native modules (SQLite, the password hash, the image library) built for the
  platform and Node version that built it, and the Node that runs it must be the Node that built it. Fetching them needs network access (better-sqlite3's
  prebuilt binary; without it the build needs Visual Studio Build Tools).
- **`--out`** on Windows is refused at once, before any build step runs, when the path from the clone to `<out>\worker` holds a space or one of ``& | < > ^ " % !``
  (pnpm runs through `cmd.exe` there, and that path is given to it as a command-line argument). Only the part of the path below the folder `--out` shares with the clone
  counts, so a space in the clone's own path does not matter: with the clone at `C:\src\aim`, `--out=C:\Program Files\AIM` is refused (the path is `..\..\Program Files\AIM\worker`) and
  `--out=D:\Users\Jo Smith\aim` too (another drive: the whole path counts), while `--out=C:\aim-build`, `--out=C:\src\aim-build` and the default `dist\aim` are accepted; with the clone at
  `C:\Users\Jo Smith\aim-src`, `--out=C:\Users\Jo Smith\aim-build` is accepted (the path is `..\aim-build\worker`). The message is "the build folder … must have no space or shell
  character in its path relative to the repo". Build in a folder without one, then move the result. It must also be a missing or empty folder, or an earlier build folder (one holding `VERSION` and `start.mjs`); the build refuses a drive root,
  the clone, a folder that holds it and any other folder with files in it, before it deletes anything.
- The build never copies `.env` files, `.env.*` files or `*.log` files into the folder, checks the version of every deployed package against the
  lockfile and fails if one differs (or if a package folder has a missing or unreadable `package.json`), and fails if a link is left anywhere under the folder.

### Folders and their privacy

With no variables set, AIM uses machine-wide folders (with `AIM_DESKTOP=1` it uses per-user ones, and with `AIM_ALLOWED_ROOTS=*` any folder: [The desktop switches](#the-desktop-switches)):

| What | Default | Override |
| --- | --- | --- |
| Config folder: the database, the settings, the worker token, thumbnails, work files, `plugins\`, `scripts\`, `tools\` | `%ProgramData%\AIM` (`C:\ProgramData\AIM` when `ProgramData` is missing) | `AIM_CONFIG_DIR` |
| Import root: the folder a new Folder or Manifest destination starts with, and the only root the folder picker offers | `%SystemDrive%\AIM\import` (`C:\AIM\import` when `SystemDrive` is missing) | `AIM_ALLOWED_ROOTS`, separated by `;` (a drive letter holds a colon) |

Both are created at the first start when they are missing; the import folder only while `AIM_ALLOWED_ROOTS` is not set. A Folder
destination's root can be any folder on a drive letter or a network share that you type into the field, but the picker lists only the roots
in `AIM_ALLOWED_ROOTS`, and some settings (the Manifest root, the Restic repository folder, a LUT or a GPX folder) must be under one. AIM
does not browse the network: type a UNC root (`\\nas\share\photos`) in the field; the picker lists its folders once the root is under an
allowed root. Roots are compared without regard to case, and `/` reads as `\`, so `d:/Photos/` and `D:\Photos` are one root everywhere AIM
compares them (the picker, the checks of the Manifest and Restic roots, the destination claims, the start-up `.part` sweep). A root in a
case-sensitive folder on Windows is not supported.

`%ProgramData%` is readable by every account on the PC, and the config folder holds the worker token and the database (the password hash and
the API keys). So when AIM creates the config folder itself it makes it private: it runs `icacls` with `/inheritance:r`, which leaves
only your account, SYSTEM and Administrators with access. On Windows the account is the one of AIM's own token, named by its SID from `whoami /user /fo csv /nh` (since `1.19.13`; before, it was built from `USERDOMAIN` and `USERNAME`, which in an ssh session name an account that does not exist): a PC where `whoami` cannot be run stops the start for the default folder with "AIM could not read which Windows account it runs as (<reason>), so it did not make its config folder <folder> private."

- If `icacls` is refused for the default folder, AIM does not start. It removes the empty folder it had just made, so the next start tries
  again, and says to set `AIM_CONFIG_DIR` to a folder in your own profile (for example `C:\Users\<you>\AppData\Local\AIM`) and start again.
  For a folder you chose with `AIM_CONFIG_DIR`, a refusal is a line in the log and one alert ("The AIM config folder <folder> could not be
  made private …"), and AIM starts.
- At every start AIM reads the folder's access list back (it works in any language of Windows) and, if an account other than yours, SYSTEM
  and Administrators is allowed in, raises one alert, "The AIM config folder can be read by other accounts: <names>". The names are shown as
  Windows writes them (`BUILTIN\Users`, `Everyone`, or a SID). If the list cannot be read, AIM writes a line to its log and says nothing else.
- AIM never rewrites the access list of a folder that already exists, so a folder you made yourself, or changed on purpose, is only checked.
- The import folder and any destination you choose are not touched: they hold your photos, and the permissions are yours to set.

On macOS there are no default folders, and AIM refuses to start until `AIM_CONFIG_DIR` and `AIM_ALLOWED_ROOTS` are both set. macOS is not
a supported system.

### Tools

AIM does not install programs on its own. The ones a feature needs are: ffmpeg and ffprobe (thumbnails, video,
timelapse), dnglab, enfuse and align_image_stack, Hugin's tools (panorama), rclone and restic. The Immich CLI ships with AIM. On Windows `corepack pnpm tools:fetch`
fetches the programs into the clone ([Tools on Windows](#tools-on-windows)); elsewhere you install them, and the image carries them. On Linux the same command fetches the manifest's Linux tools (`linux-x64` and `linux-arm64`: ffmpeg, rclone, restic, dnglab and the Hugin set of 105 Debian packages) when the machine has `tar`, `gzip`, `xz`, `bzip2` and `dpkg-deb` in `/usr/bin`, `/bin` or `/usr/local/bin` (it says which Debian package to install when one is missing); the real-tool lane image does it when it is built (`/opt/aim-tools/linux-<arch>`, [testing.md](testing.md#the-real-tool-lane-preflightlane)) and checks what it fetched with `corepack pnpm tools:elf-needs <folder>`, which fails when a program asks more of the system than glibc 2.36 (Debian 12, Ubuntu 24.04, Debian 13 and Raspberry Pi OS "bookworm" and "trixie" are the supported systems). That fetch is written, not yet shown: no real image has been built with it. Settings has a Tools section that says which are found and which
features a missing one turns off ([operations.md](operations.md#tools)).

For each name AIM looks in its tools folder first, then at what ships with AIM (the Immich CLI package, and on Windows the programs `tools:fetch` put in `vendor\tools\win32-x64`, or a build folder's `tools\win32-x64`), then on `PATH`.
The tools folder is `tools\` in the config folder
(`%ProgramData%\AIM\tools`) unless `AIM_TOOLS_DIR` names another. Unzip a program into it, or into a folder of its own inside it (for
example `tools\ffmpeg\bin\ffmpeg.exe`, `tools\hugin\hugin_executor.exe`): AIM looks in the folder itself, in each folder directly inside it
and in each of their `bin` folders, and the first match wins. The details, the `.cmd` shim rule and the Immich CLI are in
[operations.md](operations.md#the-tools-folder). On Windows, [Tools on Windows](#tools-on-windows) below says what the fetch command downloads and where each program ends up.

### Tools on Windows

Some features start programs of other projects: ffmpeg (thumbnails, video, timelapse), rclone, restic, dnglab (DNG conversion) and Hugin (HDR merge, focus stack,
panorama). On Windows **one command fetches them**, pinned and hash-checked, into AIM's own folder, and AIM finds them there: no checklist, no change to `PATH`, and the command never asks for
administrator rights (Hugin's installer unpacked without them on the development PC, the only PC that is known for).

```powershell
corepack pnpm tools:fetch
```

Run it in the clone, once. It fetches the zip tools first (ffmpeg, rclone, restic, dnglab), then ascmhl, then Hugin last: Hugin is the one tool that is not merely unpacked (below), and `--skip=hugin` leaves it out. The desktop app carries them ([The desktop app](#the-desktop-app)); for a native run from a clone this is how it gets them. AIM runs without any of
them: a feature whose program is missing stays off and says which one it wants (Settings, Tools), and the Tools section shows each program that is found and where.

**What the command does**

- It downloads each file over https only. A redirect to http, to a URL with credentials or to a host outside GitHub and SourceForge (and nodejs.org, for AIM's own Node only) is refused, a file is cut off at
  a size limit, and a transfer that stalls (30 seconds with no data) or runs past 15 minutes is ended. It reads no proxy variable: `HTTPS_PROXY` has no effect unless you set
  Node's own `NODE_USE_ENV_PROXY=1`. Behind a proxy that does not work, download the files by hand (the URLs are in `scripts/tools-manifest.json` and in the table below) into a
  folder and run `corepack pnpm tools:fetch --from=<that folder>`: the same hash check applies, and a file of yours is never deleted.
- It checks the SHA-256 against `scripts/tools-manifest.json` **before** anything is unpacked. A file that does not match is deleted, nothing is unpacked, and the message
  shows both hashes.
- It unpacks only the files the manifest names, to the paths the manifest gives, after checking every entry of the archive: an entry with `..`, an absolute or drive-qualified
  name, a symbolic link or junction, a device, a name twice, more entries or more bytes than the limits refuses the whole archive. The files are unpacked into a temporary
  folder under `vendor\tools\win32-x64` that is renamed into place only when it is complete, so a run that is killed leaves nothing AIM would find (the next run reports the
  leftover folder, and removes it once it is an hour old).
- A second run skips what is already there (the folder carries a marker with the archive's hash). A folder that is there but is not what the manifest says (yours, another
  version, a missing program) is refused with a message and is never overwritten or deleted.
- It never starts a program it downloaded, never changes `PATH` or the registry itself, and never asks for administrator rights. Two programs it starts are not under its control, and are said plainly: your Python's `pip` (ascmhl, below) and Windows' own installer, `msiexec` (Hugin, below), each by its full path.
- It reads the archive once into memory, checks its size and SHA-256 on those bytes and unpacks those same bytes: a file swapped on disk after the check cannot be what is unpacked. A second run at the same time stops with a message (a lock file in `vendor\tools\win32-x64`; a lock left by a killed run is recognised as stale by its process's identity, not by the pid alone). It refuses to fetch while `NODE_TLS_REJECT_UNAUTHORIZED=0` is set, which would turn certificate checking off.
- **It checks what every Windows program it unpacked needs to start** (`scripts\pe-needs.mjs`, since Jenkins build 13). Each program of a zip or installer tool (ffmpeg, rclone, restic, dnglab, Hugin, and AIM's own Node) is read, before the marker is written: the load-time DLLs it imports must be **in its own folder** (and what those DLLs import in turn) **or Windows' own** (the `api-ms-win-*` and `ext-ms-*` sets and a list of 35 DLLs in `scripts\pe-needs.mjs`: 34 read from a fresh Windows 11 and `dnsapi.dll`, which joined with `1.19.9`); a DLL of Microsoft's Visual C++ redistributable families (`vcruntime*`, `msvcp*`, `vcomp*`, `concrt*`, `vccorlib*`, `mfc*`, `atl*`) is never taken as Windows' own. A program that needs one that is neither is refused, with its name and the DLLs: an installer tool (Hugin) is "did not unpack", an archive tool fails. The reason is that without this check a PC that happens to have Microsoft's Visual C++ runtime (any PC that ever installed a game or a Python) passes every gate, and a fresh Windows does not: Hugin's programs exited `3221225781` (0xC0000135, "a DLL it needs is missing") on the agent in build 13. A DLL that is only delay-loaded is not a failure: the fetch's own check does not report it, and `corepack pnpm tools:pe-needs` prints one `note` line for it. `corepack pnpm tools:pe-needs` runs the same reading over the tools folder already in place (`--dir=<folder>` names another), and `preflight:lane:native` runs it before it asks any tool.
- It prints one line per tool and a summary, and exits 0 only when every requested tool is in place (1 when one is not, 2 for a bad command line).

AIM's own Node (the desktop app's, pinned beside the tools in the manifest and not a tool: it is in no tools report) is fetched with the others and alone by `--only=node`; `--to=<folder>` names the platform's folder of fetched tools (the folder `AIM_BUNDLED_TOOLS_DIR` names) when it is not the clone's own `vendor\tools\win32-x64`.

Options: `--only=ffmpeg,rclone` fetches just those; `--skip=hugin` fetches all but those; `--dry-run` says what it would fetch, from where and how large, and changes nothing; `--from=<folder>` uses files already
downloaded; `--python=<python.exe>` names the Python for ascmhl.

**What it downloads** (the manifest is the source of every value; each was read from the publisher's own page, release record or a winget-pkgs manifest on 2026-11-13)

| Tool | Version | Download | From | Built by | Licence |
| --- | --- | --- | --- | --- | --- |
| `ffmpeg` | 9.0.2 | 114.8 MB | GitHub (GyanD/codexffmpeg release, the "essentials" zip) | gyan.dev, a third party | GPL-3.0 |
| `rclone` | 1.75.2 | 31.6 MB | GitHub (rclone/rclone release) | the rclone project | MIT |
| `restic` | 0.19.1 | 11.2 MB | GitHub (restic/restic release) | the restic project | BSD-2-Clause |
| `dnglab` | 0.8.0 | 4.4 MB | GitHub (dnglab/dnglab release) | the dnglab project | LGPL-2.1 |
| `hugin` | 2025.0.1 | 50.4 MB | SourceForge (the Hugin project's MSI) | the Hugin project | GPL-2.0 |
| `ascmhl` | 1.2 | pip, from PyPI | the Python Package Index (hashes in `scripts\ascmhl-requirements.txt`) | the ASC MHL project (PyPI) | MIT |

The downloads add up to about 212 MB. What they take unpacked is not measured (an ffmpeg executable alone is around 100 MB, Hugin's files a few hundred MB): plan on 1 GB, and
on minutes rather than seconds on an ordinary connection. ffmpeg is a **third-party** GPL build (ffmpeg.org publishes source only); its smaller "essentials" variant is used because
it holds everything AIM's argument lists use (libx264, the native AAC encoder, zscale, tonemap, lut3d, the PNG encoder). The licences and where each source is are in
[THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md); whether a release may carry these programs publicly, which the desktop app does, is the releases sprint's question (D77).

**Where the programs go.** `vendor\tools\win32-x64\<tool>\` in the clone (git and Docker ignore `vendor`). AIM's worker looks for a program in the tools folder first (your own
builds: `%ProgramData%\AIM\tools`, or `AIM_TOOLS_DIR`), then in this bundled folder, then on `PATH`. It knows the bundled folder by its own position: `vendor\tools\win32-x64` three folders above
the worker's code in a clone, `tools\win32-x64` two folders above `worker\dist` in a build folder; it never searches up the tree and never reads the working folder, and only Windows on x64 has a
bundled place by position (Linux and the Docker image have none, whatever folder is there). `corepack pnpm build:app` copies the tools a build ships into `tools\win32-x64\` of the build folder (a big file is a hard link where the volume allows, so
nothing large is copied; after a build `dist\aim\tools` holds links or copies of what is in `vendor\tools`), and a built AIM finds them there the same way; the test-only ascmhl is never copied. `AIM_BUNDLED_TOOLS_DIR` names another bundled
folder on any system (set to nothing: none).

**Hugin is the one tool that is not merely unpacked.** Its only Windows file is an installer (MSI), so the command runs Windows' own installer on it, `msiexec /a`, in its copy-the-files mode, into a temporary folder inside the clone, and keeps the folder that holds Hugin's programs (the nine
the gate asks for, and `nona`, which `hugin_executor` starts, are checked). What that means, said plainly:

- Just before it starts msiexec the command prints what it is about to run, that the file's SHA-256 matched, that an installer can run steps of its own with your rights, that this is the same trust as installing Hugin yourself, and how to skip it. msiexec is started from a copy of the verified file in the command's own folder, re-hashed right before it starts, and by the path under the Windows directory that the process loader reports (not from `SystemRoot` or any variable).
- Known: the program is `msiexec`, started without elevation, with a timeout of 10 minutes; at the timeout the command ends the program and the descendants the process list proves are its own (the product's tree end, with no `/T`, never by image name: it passes no handle and no spawn bound, so the program is ended by its pid when the list matches it, or by its pid alone when the list cannot be read, and the entry is accepted if it began before the timeout, a weaker test than a tool's; a program that has already exited when the timeout comes is left alone) and removes the unpack folder. The Windows Installer service, a system service that msiexec may have asked to do part of the work, is not a child of it, is never touched, and may finish or time out by itself.
- What is not known: whether the MSI has steps of its own in its administrative sequence (they would run with your rights); whether the administrative mode writes anything outside the folder it is given (registry, installer logs); whether Windows allows it without administrator rights for this MSI: it did on the development PC, from a normal account, and that is the only PC it is known for; elsewhere it is not known until it is
  run (a refusal reads 1925 or 740 and is reported). The size and entry limits are checked after msiexec has finished, so they do not bound the disk during the run.
- **It keeps Microsoft's Visual C++ runtime files that Hugin's installer carries** (Microsoft Visual C++ Runtime 2015-2022: `vcruntime140.dll`, `vcruntime140_1.dll`, `msvcp140.dll`, `vcomp140.dll`, named in the manifest's `runtime` entry of Hugin). Hugin's programs import them and Windows does not carry them, so a Hugin without them starts only on a PC that has a Visual C++ runtime of its own. The Hugin project's installer source merges Microsoft's two merge modules (`Microsoft_VC143_CRT_x64.msm`, `Microsoft_VC143_OpenMP_x64.msm`) into the MSI, so the MSI was expected to carry the files (build 16 showed that it does, below); an administrative install is expected to put a merge module's files in a directory of the image outside the folder the command keeps, which is why the command searches the whole image outside the kept folder. **Seen in Jenkins build 16 on the agent:** the MSI holds all four, in a folder `System64` of the image (`vcruntime140.dll` 124544 bytes, `vcruntime140_1.dll` 49792, `msvcp140.dll` 557728, `vcomp140.dll` 193152). After `msiexec` and before the folder is moved, the command looks for each name (exact name, any case, no link followed, to the same depth as the root search) in the unpacked installer **outside** the kept folder, takes only an x64 PE file, treats several files with the same bytes as one, and copies it into Hugin's `bin`, beside the programs, where Windows looks first. Nothing else is downloaded for them (they come out of the MSI whose SHA-256 already matched), nothing is copied from the PC's own `System32` (another version, and not pinned by the manifest), no Microsoft installer is run and no administrator rights are asked for. A file of that name already in `bin` is left alone and said; a name that is nowhere, or two x64 files of one name that differ in bytes, make the installer "did not unpack", with the file named and the places of the image's `.dll` files listed. The marker records each file (its name, where in the installer it was found, size and SHA-256), and one line names them. **Known and not known:** known, from build 16's fetch on the agent (a Windows 11 with no Visual C++ runtime) and from nowhere else: the MSI the manifest pins holds the four files, in `System64`, and the fetch kept them. Not known: a fetch on any other PC, including the development PC's own tools folder, which its owner has yet to fetch again; the MSI is still not kept after a fetch, and when a fetch fails its reason says what the image holds. The files are Microsoft's, under [Microsoft's licence terms](https://visualstudio.microsoft.com/license-terms/vs2022-cruntime/) ([THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md)). The owner decided that they are carried (D128); the other way (not carried, and the app tells a user to install Microsoft's runtime) was the alternative.
- **dnglab gets `vcruntime140.dll` beside its program too: the same file, taken from Hugin's folder in a last pass.** `dnglab.exe` 0.8.0 imports `VCRUNTIME140.dll` at load time and its zip carries only `dnglab.exe` (the build agent started it only because some other folder on `PATH` held a copy), so the manifest gives dnglab a `runtime` that names the file and `fromTool: hugin`. After every tool has been handled, on every run (also with `--only` or `--skip`, also when everything was already there), the command gives each tool that is in place and borrows such a file its copy: Hugin must be in place and current, with its marker recording the file; the source, `hugin\bin\vcruntime140.dll`, must lie on a way with no link, be a regular file and an x64 PE image, and hash to what Hugin's marker recorded when Hugin was fetched (that is what is checked: a change to the file alone is caught, and the marker is the user's own file, so there is no new pin in the manifest); the destination is checked down every folder for a link, the file is copied with the exclusive flag, a file already there with the same bytes is left alone, and one with other bytes is refused and never overwritten. dnglab's marker then records `runtime: [{ name, from: "hugin", size, sha256 }]` (written atomically, only when it changes), one line per kept file says where it came from and links Microsoft's licence page, and dnglab's programs are read by the guard, strictly. A second run copies and rewrites nothing; a recorded file that is gone is copied again; `--dry-run` says what the pass would do and changes nothing. The pass is for Windows (nothing is read or written for another platform's folder); the tool's own folder, and Hugin's, are checked for a link from the tools folder down, and a folder that is a link is refused (the fetch's general view of a tool folder that is a link is unchanged); an error in the pass (a busy file, a refused write) makes that tool \"failed\" with the error named, the summary and the other tools' results stay, and a file the pass copied in that run is removed again, so the folder is as it was. **Hugin not in place** (left out with `--skip`, did not unpack, or a folder that is not current): dnglab stays as it is, the pass says what it lacks, that the file comes from Hugin's installer, that dnglab starts only on a PC that has Microsoft's Visual C++ runtime until then, and to run `corepack pnpm tools:fetch` once Hugin is in place (for an old Hugin folder that is not current it gives Hugin's own fix first: delete the folder, then fetch it), and the command exits 1 ("not ready") like any tool that is not in place. dnglab's own fetch step does not fail on the borrowed name (it says in a progress line that the file comes with hugin and is placed at the end of the command); no other name is waived anywhere. A dnglab folder fetched before this (2026-11-17) is **completed** by the pass once Hugin is in place: no download of dnglab, nothing to delete.
- **A Hugin folder fetched before this** (its marker names none of the four files) is not current: `tools:fetch` refuses it ("was fetched before AIM kept the Microsoft Visual C++ Runtime 2015-2022 files") and leaves it alone, like any folder that is not what the manifest says. Delete `vendor\tools\win32-x64\hugin`, then run `corepack pnpm tools:fetch --only=hugin`. Until then `corepack pnpm tools:pe-needs` (and so `preflight:lane:native`) names the four DLLs for each Hugin program on any PC, one that has the runtime installed included.
- **`build:app` places the same files a third place: beside a native module of the app folder that imports them** (since `1.19.9`; shown on the agent by build 24, where the web answered with the files placed: [To 1.19.9](#to-1199)). Jenkins build 22 showed on the agent that the web's password module, `@node-rs/argon2`, whose Windows binding imports `VCRUNTIME140.dll` and `VCRUNTIME140_1.dll`, could not load there, so the app's web never answered and AIM showed its failure page after three minutes. `build:app` now copies those two files beside the binding (and the files an import of the web's sharp binding needs from the worker's copy of the same module and version) from Hugin's folder, checked as dnglab's borrowed file is (no link on the way, a regular x64 file, the bytes Hugin's marker recorded), and never over a file that is there; the same reading of every `.node` file's imports decides what is placed, and another unmet import fails the build. So the tools folder must hold a current Hugin when the folder for a PC with nothing but Windows is built; with one fetched before the fetch kept the files, `build:app` says so and goes on, and `build:desktop` and `preflight:native` refuse ("delete the folder of hugin under the tools folder, then run `corepack pnpm tools:fetch --only=hugin`", with `--to=<folder>` added when `AIM_BUNDLED_TOOLS_DIR` names the folder).
- When it does not work (or the path of the clone holds a space, which msiexec's syntax cannot take), the command says why, keeps msiexec's log as `vendor\tools\win32-x64\hugin-msi.log`, goes on with the others, exits 1 and records the state: Settings then shows Hugin's three transforms (HDR, focus stack, panorama) as "Not available on Windows", and the native gate skips their four suites for that reason only. A Hugin that was never fetched is not that state: it is a missing tool, counted as missing, and Settings says to run the command. A Hugin of your own in the tools folder (`%ProgramData%\AIM\tools\hugin\bin`) is used instead.

**ascmhl** is only used by the tests (AIM writes ASC MHL manifests itself). It needs Python 3.11 or later on `PATH` (the Microsoft Store's stub is skipped) or `--python=<python.exe>`;
without one the command says so and reports ascmhl as not fetched. It makes a private environment in `vendor\tools\win32-x64\ascmhl-env` and installs from `scripts\ascmhl-requirements.txt`
with `--isolated --no-cache-dir --require-hashes --only-binary=:all:`, so only hash-pinned wheels are installed and nothing is built, and pip keeps no cache. pip runs in an environment the command builds: every `PIP_` variable is removed and `PIP_CONFIG_FILE` is set to the null device (`nul`), which makes pip load no configuration file at all, the machine-wide `pip.ini` and a per-environment one included (checked with `pip config debug` against a stand-in file). What can still apply to pip is what is not a pip setting, for example the standard proxy and certificate variables (`HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY`, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`), Windows' own proxy settings and the Windows certificate store, which are kept so that a network behind a proxy still works. All of them only steer the connection; `--require-hashes` decides what is installed. A Python or pip step that runs past its limit is ended together with everything it started (the process tree). Whatever index pip is pointed at, a file whose hash is not in `scripts\ascmhl-requirements.txt` is refused. pip downloads from PyPI. The environment is made at its final place, with a marker file beside it while it is built, because pip's launchers hold the environment's own path; a run that fails or is killed leaves that marker and the next run removes the half-made environment. The environment
holds absolute paths, so it stays where it was made.

**Remove everything it fetched:** delete the folder `vendor\tools`. Besides that folder the command writes nothing of its own: pip keeps no cache and loads no configuration file (see ascmhl above); its scratch folders (removed when it ends) are in your temp folder, and the command's own temporary folder and msiexec's log are inside `vendor\tools`. It does not control what the two programs it starts write elsewhere (Windows Installer's own logs, for one). After `build:app`, `dist\aim\tools` holds links or copies of the shipped tools: delete `dist\aim` as well (deleting `vendor\tools` does not free the disk of a file that is also linked from there).

**What the programs need to start:** `corepack pnpm tools:pe-needs` reads the import tables of the fetched programs (the guard above) and prints one line per tool: `ok`, `NEEDS` with the program and the DLLs that are neither beside it nor Windows' own, `note` for a program's delay-loaded DLLs that are nowhere (not a failure), or `not in place` (there is no folder; a folder that exists is checked whether or not it has a marker). Exit 1 when a program needs a DLL it will not find, and the error says the one command for each such tool. **The guard is strict: there is no way to accept a gap** (an earlier build of it let the manifest accept dnglab's `VCRUNTIME140.dll`; the owner decided that dnglab carries it, see above). `corepack pnpm build:app` (and so `build:desktop`) runs the same guard over the tools it placed, and AIM's own Node when the build carries it, in the build folder, after the copy, and fails the build with the guard's lines and the command per tool, so a build never packages a Windows program the guard refuses (an old Hugin folder fails it until Hugin is fetched again). A program that cannot start for that reason is reported as "Windows could not start it: a DLL it needs is missing (0xC0000135)" with the number kept, by the real-tool gate and by the worker's job logs.

**Check the result:** `node scripts\assert-lane-tools.mjs --host` asks each program, the way AIM finds it, and prints where it was found; on a development PC the gate that runs the real-tool
tests against them is `corepack pnpm preflight:lane:native` ([testing.md](testing.md#the-native-real-tool-gate-preflightlanenative)). A tool that is missing is reported as `MISSING` with the one command
that fetches it. A complete fetch is checked by `node scripts\assert-lane-tools.mjs --host`; `corepack pnpm preflight:lane:native` then runs the real-tool suites, and a failure there is a failing test, not a fetch failure. In a clone, both commands and `corepack pnpm preflight:native` find the fetched programs in `vendor\tools`; another checkout that has fetched nothing (a clean clone for a gate, say) finds them only when `AIM_BUNDLED_TOOLS_DIR` names a fetched `vendor\tools\win32-x64` folder in the shell that starts the command, and otherwise stops at once saying which programs it cannot find.

The table is the list of programs: for each, the Windows build AIM is tested with, how its version compares with the release the repo's `Dockerfile` pins for the Linux image, what the command does
for it, and where AIM finds the file. All of them are 64-bit builds for Windows 10 or 11 on Intel or AMD.

| Group | Programs and what AIM uses them for | Windows build | Version (the Dockerfile's pin) | What `tools:fetch` does | Where AIM finds it |
| --- | --- | --- | --- | --- | --- |
| ffmpeg, ffprobe | `ffmpeg`, `ffprobe`: video thumbnails, the video and timelapse transforms | **third-party build** by gyan.dev (ffmpeg.org publishes source only), its "essentials" zip; GPL | 9.0.2 (no pin: the image has Debian's 5.1; the real-tool tests ran AIM's ffmpeg arguments against 9.0.2 on the development PC, and the timelapse needed two additions there, below) | downloads the zip, takes `ffmpeg.exe` and `ffprobe.exe` | `vendor\tools\win32-x64\ffmpeg\bin\` |
| rclone | `rclone`: the rclone source and exporter, and restic's `rclone:` repositories | the rclone project's own build, a zip | 1.75.2 (the pin) | downloads the zip, takes `rclone.exe` | `vendor\tools\win32-x64\rclone\rclone.exe` |
| restic | `restic`: the Restic exporter | the restic project's build, a zip with one exe | 0.19.1 (the pin) | downloads the zip and stores its exe as `restic.exe` (AIM looks for that name) | `vendor\tools\win32-x64\restic\restic.exe` |
| dnglab | `dnglab`: the DNG conversion transform | the dnglab project's build, a zip | 0.8.0 (the pin) | downloads the zip, takes `dnglab.exe` and the files beside it; once Hugin is in place the last pass of the command adds Microsoft's `vcruntime140.dll`, the same file Hugin's installer carries (see Hugin above) | `vendor\tools\win32-x64\dnglab\dnglab.exe` |
| Hugin | `align_image_stack`, `enfuse` (HDR merge, focus stack); `pto_gen`, `cpfind`, `cpclean`, `autooptimiser`, `pano_modify`, `hugin_executor` (panorama); `enblend` (panorama blend) | the Hugin project's Windows installer, an MSI (no zip exists) | 2025.0.1 (no pin: the image has Debian's `hugin-tools`, `enfuse` and `enblend`) | downloads the MSI and runs Windows' installer on it (`msiexec /a`, copy-the-files mode; see Hugin above), keeps the four Visual C++ runtime files the installer carries beside the programs, and checks what the programs need; when that does not work the transforms read "Not available on Windows" | `vendor\tools\win32-x64\hugin\bin\` |
| ascmhl | `ascmhl`, `ascmhl-debug`: the real-tool tests of the ASC MHL manifest; AIM itself writes manifests without it | the PyPI package `ascmhl`, a pure-Python wheel (Python 3.11 or later) | 1.2 (the pin, with the hashes in `scripts\ascmhl-requirements.txt`) | makes a private environment and runs `pip install --only-binary=:all: --require-hashes -r scripts\ascmhl-requirements.txt` in it (the file also holds `colorama`, which only Windows installs), then copies pip's two launchers | `vendor\tools\win32-x64\ascmhl\bin\ascmhl.exe`, `ascmhl-debug.exe` (they start the environment's Python by its full path) |
| Immich CLI | `immich`: the Immich (CLI) exporter | the Immich project's npm package `@immich/cli`, **shipped inside AIM** as a dependency of the worker (AGPL-3.0; AIM starts it as a separate program with its own Node) | 3.3.5 (the pin: the `Dockerfile`'s `ARG IMMICH_CLI_VERSION` and the worker's `package.json` name one release; the CLI's major follows the Immich server's) | nothing: it is already in the clone's `pnpm install`. To use another release (a server of another major): `npm install -g --prefix "$env:ProgramData\AIM\tools\immich" @immich/cli@<release>`, which leaves a global CLI alone | `worker\node_modules\@immich\cli\bin\immich` in the AIM folder (`apps\worker\node_modules\@immich\cli\bin\immich` in a clone), used after the tools folder and before `PATH`; a copy in the tools folder (`tools\immich\immich.cmd` when put there with the npm line) is read first and wins: a shim AIM never runs itself, so the exporter starts AIM's own Node on the package's entry beside it |
| exiftool | `exiftool`: capture dates and camera data | comes inside AIM (`exiftool-vendored.exe`) | 13.59.3 (the Linux image has the same release) | nothing to fetch | inside the install |
| aim-helper | `aim-helper.exe`: ends what AIM started when AIM dies; lists the card-reader volumes and ejects one; lists and copies the files of USB cameras | **built with AIM** from `tools\win-helper` by the C# compiler that ships with Windows (`corepack pnpm build:app` does it); **never installed and never fetched**; Windows only (no row on any other system) | not versioned apart from AIM | nothing to fetch | `helper\aim-helper.exe` in the build folder, or the absolute path in `AIM_HELPER_PATH`; found by that path only, never in the tools folder or on `PATH`. Settings, Tools shows it as "Found at …", or "Missing from this AIM build" with the Card reader and Camera (USB) it is needed by ([The Windows helper](#the-windows-helper)) |

**Not available on Windows:** `lsblk`, `blkid`, `mount`, `umount` and `blockdev` (the Block source: card readers are the Card reader source on Windows) and `gphoto2` (the Camera (PTP/MTP) source of Linux: on Windows a USB camera is the Camera (USB) source, which needs no program of yours but `aim-helper.exe`, and a network camera is the Network camera source, which needs none). Settings shows them as "Not available on Windows" and does not count them as missing. Hugin's tools read the same way when the fetch recorded that Hugin did not unpack (a Hugin that was never fetched is a missing tool).

- **The tools folder** is `%ProgramData%\AIM\tools` (or `AIM_TOOLS_DIR`) and stays for your own builds: a program in it is used before the fetched one. AIM looks inside a
  folder directly in the tools folder and in its `bin` folder, so a folder junction (made with `New-Item -ItemType Junction`, which needs no administrator rights) to an install of
  yours is read like a folder placed there. Start AIM once before you make the folder, so AIM creates `%ProgramData%\AIM` as a private folder, or set `AIM_TOOLS_DIR` to a folder of your
  own. Remove a link with `cmd /c rmdir "<the link>"`, which removes the link and never what it points to. If PowerShell says "running scripts is disabled" for `npm`, use `npm.cmd`
  (and `immich.cmd`): the policy refuses the `.ps1` scripts npm installs, not the `.cmd` ones.
- **Software encoding only.** The ffmpeg build lists hardware encoders, but the video transform's hardware option needs a Linux render device, so on Windows the video transform encodes with x264 in software whatever that option says. When the option is on, the job log carries one warning line, `Hardware encoding (vaapi) is not available: VAAPI and QSV need a Linux render device, which Windows does not have; encoding in software` (`qsv` in place of `vaapi` when that is the option), and the setting's own text in Settings begins "Linux only".
- **Restic and rclone.** A restic repository `rclone:` is started with the rclone AIM found: when that one is in the tools folder or the bundled folder AIM tells restic its path; when it is on `PATH`, restic finds it itself.
  restic prints each file it saved as a snapshot path, which on Windows is not the path AIM sent (`C:\Users\me\a.jpg` is `/C/Users/me/a.jpg`); AIM maps it back before it decides a file was saved. The paths in a snapshot keep the drive letter, which can change
  between plugs of a card, so a snapshot's paths are not stable; restic's de-duplication is by content and is not affected ([operations.md](operations.md#restic-on-windows)).
- **Two ffmpeg 9 and Hugin 2025 differences, handled the same way on every system since `v1.19.0` (D115, D125).** For the timelapse, ffmpeg 9 tags a video made from JPEG frames as full range and adds a frame at some frame rates, so AIM always adds `scale=out_range=tv` and `-frames:v <the number of pictures>` (the image's Debian ffmpeg 5.1 shows neither problem and makes the same video with them; before `v1.19.0` the two arguments were added on Windows only). The alignment (`align_image_stack`, which the focus stack and the HDR merge run) with Hugin 2025.0.1 fails on a bracket whose frames grow slightly from step to step unless it is allowed a larger control-point error (`-t 5`), and the image's Hugin 2022 fits it with the default. So every alignment is run without `-t` first and, when that run does not succeed (it exits with an error, it runs past its bound, or it exits 0 and writes a different number of aligned pictures than there are shots, which is what Hugin on Windows does with a frame it cannot read), once more with `-t 5` under 20 minutes. Since `v1.19.13` the first run's bound is scaled to the pictures, `min(20 minutes, max(2 minutes, 10 x 312 ms x megapixels x shots))` (312 ms per megapixel per shot is the slowest ending run of 32 measured with Hugin 2022 in the lane image; one picture whose size cannot be read gives the first run the 20 minutes as before), and the retry keeps the 20 minutes. A cancel starts no second run, and neither does a missing program. A stack that times out twice therefore takes up to 26.2 minutes before it is reported for 5 shots of 24 MP (374.4 s and 20 minutes), and up to 40 minutes for a bracket whose picture sizes cannot be read; what the job log says is in [operations.md](operations.md#focus-stacking). These are measured on the one build of each program the fetch command downloads (and on Debian's in the Linux lane), and are not promised for another.

### Start

In a console, in the build folder:

```powershell
node start.mjs
```

`start.mjs` first joins the helper's kill-on-close job (below), then starts the worker and the web server. The web server answers on
`http://127.0.0.1:8000`: a native run gives the web server `HOSTNAME=127.0.0.1` when `HOSTNAME` is unset and `PORT=8000` when `PORT` is unset (each on its own), so it
listens on this PC only, at the same port as the image (set `PORT` to use another). Set either one *empty* and it is left empty, which makes Next listen on
every interface (`HOSTNAME`) or on port 3000 (`PORT`): do not. Open it and
follow [First run](../README.md#first-run) in the README; the login is created on `/setup` as in the image.

The config folder holds a lock, `aim.lock`: a second AIM started on the same config folder (a Task Scheduler entry plus a start by hand,
say) prints "AIM is already running on this config folder (process <pid>)" and exits with code 3 ([operations.md](operations.md#one-aim-per-config-folder)).

### Stop

- **Ctrl+C** in AIM's console. The supervisor asks the worker to stop through its own loopback route, and the worker gives a running
  import up to 30 seconds to reach a file boundary, marks what is still running `failed (interrupted)` and exits. Then the web server is
  ended and the console prompt returns. In a shell that ignores Ctrl+C, use **Ctrl+Break**, or the stop command.
- **`node start.mjs stop`**, from another console in the build folder. It finds the running AIM through `aim.lock` and asks the same way,
  then waits up to 45 seconds for it to be gone. It prints `AIM stopped` and exits 0; it prints `AIM is not running` (no lock, a lock whose
  process is gone, or nothing answering) or `AIM did not stop within 45 s` and exits 1. It also exits 1, after it found a live lock, with one of three messages: `The worker answered <status> to the stop request` (the worker answered the request with anything but 202, a 401 for a token that is not its own, say), `Could not read the worker token: …` (only when `worker.token`, which is read from the same folder as the lock, does not exist: a deleted or half-made config folder) or `Could not ask AIM to stop: …` (every other failure: the token exists but cannot be read, say for lack of permission, the worker does not answer within 10 seconds, or the connection fails some way other than being refused). A refused connection reads `AIM is not running`, as does a different `AIM_CONFIG_DIR` than the running AIM's, which finds no lock. It finds the lock through `AIM_CONFIG_DIR` and the
  worker through `AIM_WORKER_URL`, so give it the same values as the running AIM if you changed them.
- **Closing the console window** or logging off is a hard end. AIM starts its shutdown, but Windows gives the process about 5 seconds,
  so a running import is cut off; the helper's job ends every tool AIM had started, and the next start recovers as after a crash
  ([operations.md](operations.md#start-up)). Use the stop command instead.
- **Task Manager, or any outright end** of `node.exe`, is the same hard end: the helper's job ends the worker, the web server and every
  tool they had started, within seconds.
- **A PC shutdown or restart** is a hard end too.
- **The helper dying** is a hard end by design: the job it holds ends the worker and everything under it. Nothing restarts AIM; whoever started it (you, or
  the Task Scheduler entry at the next logon) starts it again, and that start recovers as after a crash.
- **The lock after a hard end (Windows).** Since `v1.18.4` a running AIM listens on a named pipe, `\\.\pipe\aim-lock-<token>`, before it publishes `aim.lock`, and the lock says `"proof": "pipe"`; the next
  start asks the holder over that pipe instead of trusting a process id that another program may have been given, so a lock left by a crash or a Fast Startup "shutdown" is taken over: nobody answers on the pipe, AIM is gone. A start that finds an answer (or a busy pipe, or silence for 2 seconds) exits
  with code 3 and "AIM is already running on this config folder (process <pid>)". **A lock without a proof** (written by an older AIM, or by one whose pipe could not be made) keeps the old rule: its process id may be some other program since the same boot, and AIM then also exits with code 3 until you
  delete `aim.lock` in the config folder and start again. A start that holds the lock also removes `aim.lock.*.tmp` and `aim.lock.stale.*` files older than a minute; if a displaced lock could not be put back, the start fails with the error and leaves the file as `aim.lock.stale.<uuid>` (a start a minute or more later sweeps it).
  **A limit:** any local account can list `\\.\pipe\` and read a running AIM's token, so after that AIM has ended another account could listen on the same name and make the next start refuse with code 3; the remedy is the same, delete `aim.lock` and end that account's process (Node cannot set a pipe's access list). A pipe that fails while AIM runs is logged, and the next start may then take the lock over that running AIM. A real Fast Startup shut-down has not been tried.

### A native run on Linux

`node start.mjs` also runs on Linux outside the image (the native smoke test does it), but a native Linux run is not a supported install. On Windows the tools end with AIM, however it is ended (the helper's job). On native Linux and macOS (macOS runs the same code and has not been tried on a Mac) a worker that is
ended outright (SIGKILL) can leave things running. A killed supervisor leaves nothing since `v1.19.0`: off Windows the supervisor gives the worker and the web server a pipe as their standard input and sets `AIM_PARENT_WATCH=1` for them (a variable the supervisor sets, not one to set yourself); when the supervisor ends, however it ends, the pipe ends, the worker stops as it does for SIGTERM (a running import gets its 30 seconds, then the lock is released) and the web server exits at once. The web server is started through `web-entry.mjs`, which sits beside `start.mjs` and holds that watch. Before `v1.19.0` a killed supervisor left the worker (which kept `aim.lock`, so the next start said "AIM is already running on this config folder") and the web server (which kept its port). A killed worker can still leave the programs it had started: an ffmpeg that was encoding, and rclone's service, which holds its port (5572) until you end it, so the next start meets a held port. End them yourself. Docker is not affected: the image's init ends everything when the container stops.
A normal stop, `node start.mjs stop`, leaves nothing on Linux or on Windows, and that is what the native smoke checks, with an encode running. (The smoke also ends the supervisor, the worker and, on Windows, the helper outright with an encode running. On Windows it requires that nothing is left. On Linux a killed worker may leave only the tools it started itself, the ffmpeg and rclone's service: those it reports and ends, and it fails if anything else survived; for a killed supervisor it requires that nothing is left within 15 seconds, the time an orderly stop is given. A test that runs on Linux only, with the real worker and the real web entry, kills the supervisor with SIGKILL and requires the same.)

### Reaching AIM from other computers

(The desktop app does this with its own switch, Settings, Other devices, and ignores `HOSTNAME`: [Other devices](#other-devices).) A native run listens on `127.0.0.1`, which only this PC can reach. To open it to your network, set `HOSTNAME` for the web server before
starting (the image sets `HOSTNAME=0.0.0.0` itself, which is why the image answers on every interface):

```powershell
$env:HOSTNAME = '0.0.0.0'
node start.mjs
```

and, once, in a console run as administrator, allow the web server's port through the Windows firewall (use the port the web server
listens on; `profile=private` limits the rule to private networks):

```powershell
netsh advfirewall firewall add rule name="AIM" dir=in action=allow protocol=TCP localport=8000 profile=private
```

Open to a network, AIM wants a login ([First run](../README.md#first-run)) and, behind a proxy or under a name, `AIM_PUBLIC_URL`
([operations.md](operations.md#login-and-sessions)). The worker's own port, 8001, stays on `127.0.0.1` whatever `HOSTNAME` says.

### Start at logon with Task Scheduler

There is no Windows service. To start AIM when you log on, create a task in Task Scheduler (Create Task, not Create Basic Task) that runs
in your user session:

1. General: a name such as `AIM`, and "Run only when user is logged on".
2. Triggers: New, "At log on", for your user.
3. Actions: New, "Start a program". Program: the full path of `node.exe` (for example `C:\Program Files\nodejs\node.exe`); arguments:
   `start.mjs`; "Start in": the build folder.
4. Conditions: untick "Start the task only if the computer is on AC power" and "Stop if the computer switches to battery power", so a
   laptop on battery still runs AIM.
5. Settings: untick "Stop the task if it runs longer than". Task Scheduler's default ends a task after 72 hours, and AIM is meant to
   run for much longer than that.

The task's console window is visible, and closing it is the hard end described under [Stop](#stop). Task Scheduler cannot set a task's environment: set `AIM_CONFIG_DIR`, `HOSTNAME`, `PORT` and the like as user environment variables
(search the Start menu for "environment variables") before the task starts.

A task has no graceful stop: "End" in Task Scheduler ends `node.exe` outright, which is the hard end described under [Stop](#stop). For a
graceful one, make a second task named `AIM stop` with no trigger, "Start a program" `node.exe`, arguments `start.mjs stop` and the same
"Start in" folder, and run it when you want AIM to stop (right-click, Run, or `schtasks /run /tn "AIM stop"`). A task that runs while nobody
is logged on is not documented or checked.

### The Windows helper

`helper\aim-helper.exe` is a small program compiled from `tools\win-helper` with the C# compiler that ships with Windows (no SDK is
needed): `node scripts\build-win-helper.mjs` builds it, to `tools\win-helper\bin\aim-helper.exe` or to `--out=<file>`. The supervisor
and the worker each put themselves in a job object with it, so that however AIM ends, nothing it started stays running
([architecture.md](architecture.md#the-windows-helper)). `AIM_HELPER_PATH` overrides where AIM looks for it; it must be an absolute path.

A build folder without the helper still starts, with limits: `start.mjs` logs that the helper is missing, the worker raises one alert ("The
Windows helper is missing: tools may be left running after a crash, and card readers and USB cameras are not listed"), and a crash or a
killed process can leave a tool running. A relative `AIM_HELPER_PATH` is refused with an alert and the same limits. A helper that is present
but cannot start (for instance a parent job that forbids nesting) raises "The Windows helper could not be started (<reason>): …" with the
same limits.

The card reader and the USB camera need a second copy of the helper: the worker starts one more `aim-helper.exe`, with no job, to ask Windows about drive letters, to eject a volume and, for Camera (USB), to list the portable devices and read their files (`wpd.list`, `wpd.files`, `wpd.copy`, `wpd.cancel`; it opens a camera for reading only). If a crash
ends it, AIM starts it again, at most once a minute; a second crash within a minute of the restart (or a restart that fails) leaves it down until AIM is restarted. It never ends AIM (only the helper that holds the job does), but with it down no
new card or camera is listed (a camera already listed stays listed), a USB camera's copy fails with "The Windows helper is not running, so AIM cannot read USB cameras right now" and an eject answers that the helper is not running ([operations.md](operations.md#card-readers-on-windows)). `AIM_HELPER_TRACE=1` in the environment makes the helper
write every volume it opens and every control code it sends to its standard error, which the worker's log shows as `win-helper: aim-helper: trace: …` lines, for finding out what reached a card.

### Upgrading on Windows

The database, the settings and the history live in the config folder, not in the build folder. Stop AIM (`node start.mjs stop`), put the new
build folder where the old one was, and start it: the worker migrates the database at its start, and Task Scheduler's task needs no change.

From 1.18.0 to 1.18.1 one thing is left for you to do. A 1.18.0 install on Windows stored the Linux card reader and camera (`block` and `ptp`) as its sources, and Windows has neither type,
so each raises one alert at the first start, `Source "Card reader" (block): unknown source type "block"`, and no card reader is on. Under Settings, Sources, remove those two and add a
Card reader. That install also keeps `Unmount when done` on (only a new install starts with it off), so once a Card reader is added every finished card is ejected by itself: turn it off under Settings, Import behaviour, if you want to press Unmount yourself. A new install gets a Card reader by itself and starts with Unmount when done off, and an install's stored sources and settings are never changed by the platform.

From 1.18.2 to 1.18.3 (cameras) the same rule means that **an install made before this release has no USB camera source until you add one**: Settings, Sources, Add source, **Camera (USB)**. A new install has one named Camera. Build the folder again so that `helper\aim-helper.exe` is the new one (an older helper has no camera commands: the source is then reported once as unusable, with "The Windows helper (aim-helper.exe) is older than this AIM and cannot read USB cameras; build AIM again to replace it", and Settings, Tools does not notice it, because it looks for the file only). A **Network camera** is added the same way, with the camera's address. A camera's id is the same on every transport, so a camera that was imported on Linux keeps its nickname, rules and history on Windows, and **is read again once** (see [operations.md](operations.md#cameras-over-usb-on-windows)).

From 1.18.3 to 1.18.4 (the final wave) nothing has to be done by hand. Build the folder again so that `helper\aim-helper.exe` is the new one (a USB camera or phone with no `DCIM` is read whole only with the new helper; an older one lists nothing for it, as before); the first start with the new build writes a lock with a pipe proof, and a lock an older AIM left is read by the old rules, so after a crash with an old lock the advice to delete `aim.lock` still applies once. A camera that was imported before keeps its history: the copy's time changed, the record of what was imported did not.

From 1.18.4 to 1.18.5 nothing has to be done by hand on a native install.

## The desktop switches

The desktop app (an installer and a window for Windows 10 and 11 x64, built in `v1.19.1`; the installer of `v1.19.15` is on its build page, and the owner has installed `v1.19.12` on the development PC, not yet checked by hand; there is no Linux desktop app, D144) starts AIM with a few switches of the server, which `v1.19.0` built. They are documented here because they are real, they can be set by hand, and they change nothing at all while unset. Nothing here makes AIM a desktop program by itself: there is no window, no tray and no installer in them, and `AIM_DESKTOP=1` changes which folders AIM uses, not which sources exist, and it is for Windows only: since `1.19.17` a worker started with it on another system exits 1 with "the AIM desktop app runs on Windows only; on Linux, run the server image (docker)" (D144). What the app sets, and which of them a variable of yours can replace, is in [The switches of the server under the app](#the-switches-of-the-server-under-the-app).

| Variable | What it does |
| --- | --- |
| `AIM_DESKTOP` | Exactly `1` makes the run behave as a per-user desktop install; any other value, or none, does not. It is the only thing that does: nothing is guessed from the user's id, a display or a container. It changes the **default folders** and the **default allowed folders**, below. |
| `AIM_IMPORT_ROOT` | The default import folder: the folder a new Folder or Manifest destination starts with, and the allowed folder when `AIM_ALLOWED_ROOTS` lists none. A value with spaces around it is trimmed and a blank value is the same as none. It is honoured in every mode and on every system, with or without `AIM_DESKTOP`. |
| `AIM_ALLOWED_ROOTS` | `*` (and nothing else but spaces) means **any folder on the computer** may be used. Unset or blank also means any folder, but only with `AIM_DESKTOP=1`. A `*` beside other entries (`*;D:\Photos`) is not that: it is dropped and the rest is read as the list, so the list is never wider than it is written. The ordinary list (`/import:/backup`, `;` on Windows) is as before. |
| `AIM_PARENT_LINK` | `stdin`: a program that owns AIM (the desktop app) tells the supervisor to stop by writing the line `stop` to its standard input, and the end of that input (the owner is gone, however it went) is the same stop: the worker gets its 30 seconds for a running import, the web server is ended, and the supervisor logs each step (`start: stop: ...`, then `start: stopped, exit N`). On every system. Under the link a stop that cannot end its children ends the supervisor itself 43 seconds after the stop began (the 38 second kill delay and 5 more), with the line `start: stop: the supervisor's own bound (43000 ms) ran out with N child(ren) still running: ending now, exit 1`. Since `v1.19.5`, under the link, a web server that ends on its own ends AIM too (the status line `@aim {"type":"web","state":"ended"}` first, then an orderly stop, exit code 70), the supervisor reads the lines `lan on` and `lan off` to start and end the door for other devices, and its standard output carries `@aim ` status lines and nothing else. Without the variable nothing reads standard input, and a container's closed one stops nothing. |
| `AIM_PARENT_WATCH` | `1`, **set by the supervisor for the worker and the web server, not by you**, on every system but Windows (where the helper's job does the same): the child's standard input is a pipe the supervisor holds, and the child ends when the pipe ends. This is why a killed supervisor leaves nothing on Linux ([A native run on Linux](#a-native-run-on-linux)). The supervisor sets it in the image too; the variable is removed from a child's environment on Windows. |
| `AIM_LOG_FILE` | A path: the supervisor's own lines and the output of the worker and the web server are appended to that file, not written to the console. The folder is made; the file is made readable by its owner only (mode 600, where the system has modes). A file over 5 MiB is rotated **at the supervisor's start**: it becomes `<name>.1`, an older `.1` becomes `.2` and then `.3`, and the oldest is dropped, so at most three old files stay. A file that cannot be opened is one line on the console and the output stays there. A second supervisor started on the same file while the first runs rotates a log the first one's children still write to, and their output then continues in `.1`. Unset: as before, everything goes to the console. |

`AIM_DESKTOP_SECRET` is the app's own and is not for setting by hand: the secret (made by the app at each start, read by the web server only: the supervisor takes it out of the worker's environment) makes the web server treat a request that carries the same value in the header `x-aim-desktop` as the app's signed-in window and closes the setup page to everyone else ([The desktop app](#the-desktop-app)).

A closed console never ends the supervisor either: an error on its own output (a closed pipe) is swallowed and told once, to the log file when there is one, and what is written to that output is dropped from then on.

**The default folders in desktop mode.** With `AIM_DESKTOP=1`, and `AIM_CONFIG_DIR` and `AIM_IMPORT_ROOT` unset:

| System | Config folder | Import folder |
| --- | --- | --- |
| Windows | `%LOCALAPPDATA%\AIM\config` (`%USERPROFILE%\AppData\Local\AIM\config` when `LOCALAPPDATA` is missing) | `%USERPROFILE%\Pictures\AIM` |

With no home folder to build them from, AIM refuses to start and says to set `AIM_CONFIG_DIR`. `AIM_CONFIG_DIR` still wins for the config folder everywhere. The import folder is **created at the first start** when the allowed folders are unset, blank or `*` (on Windows; the image's `/import` is a mounted volume and is never created by AIM).

**Any folder allowed.** The directory picker then starts at the drives that answer on Windows (each is asked for at most 5 seconds, and a drive that does not answer is left out and not asked again until its first question ends) and, on Linux with `AIM_ALLOWED_ROOTS=*` set by hand (the image or a native run; the desktop app is Windows-only), at `/`, and a Folder, Manifest, Restic, LUT or GPX path may be any absolute path. **The config folder is never one of them**, nor anything inside it: the four checks that take a path (the Manifest root, the Restic repository, a LUT file, the GPX folder), the Folder exporter and the picker refuse it, because it holds the database and the worker token. The picker does not list it as a subfolder either. A relative path is refused as written. On the Windows card list, the drive that holds the config folder, the import folder, the environment's drop folder or the folder of any enabled destination or source is never offered as a card, and every other removable drive is (so a destination on a USB drive is never taken for a card).

Nothing of this is on by default: a run without `AIM_DESKTOP=1` and without `AIM_ALLOWED_ROOTS=*` behaves as it did.

## Devices and privileges

Mounting a card needs `CAP_SYS_ADMIN` and access to the block devices, so the compose file uses
`privileged: true`. That gives the container full access to the host's devices, which is
acceptable on a home server.

A hardened alternative is commented out in `docker-compose.yml`. Drop `privileged: true` and use:

```yaml
cap_add: [SYS_ADMIN]
device_cgroup_rules: ['b *:* rmw', 'c 189:* rmw']
security_opt: ['apparmor:unconfined']
```

`b *:* rmw` covers cards (block devices). `c 189:* rmw` covers USB devices, which PTP/MTP cameras
are; leave it out if you only import from cards. `security_opt` is needed on hosts with AppArmor
(Debian, Ubuntu), whose default Docker profile refuses `mount`. Test it on your kernel before you
rely on it: plug a card, check it mounts and imports, then do the same with a camera.

### Headless host, automount and cameras

Run AIM on a host that does not grab removable media itself. A desktop session's `udisks2`
automounts cards, and `gvfs-gphoto2-volume-monitor` claims cameras, before AIM can. A camera that
is already claimed shows as "Camera busy or locked". On a headless server neither normally runs. If
yours does, disable automounting or stop the gvfs monitor.

Cameras (PTP/MTP over USB, via `gphoto2`) are on by default in the image. Two switches exist for
special cases:

- `AIM_PTP=1` keeps cameras on even when `AIM_FAKE_DEVICES` is set (the end-to-end stack); [the demo](demo.md) sets it too, for its fake `gphoto2`, and has no `AIM_FAKE_DEVICES`.
- `AIM_ALLOW_LOOP=1` treats loop devices as cards, for importing from a disk image you attach with
  `losetup`.

## rclone

The image carries rclone 1.75.2, copied from the official `rclone/rclone:1.75.2` image (Debian's
package is older). The version is pinned in one place, `ARG RCLONE_VERSION` at the top of the
`Dockerfile`, and `corepack pnpm preflight:linux` and the real-tool lane (`corepack pnpm preflight:lane`, which Jenkins runs on
every push) run AIM's rclone tests against that same release. AIM reads `/config/rclone/rclone.conf`. Mount it read-only if you'd rather AIM
never touch it, but remotes whose OAuth tokens refresh need a writable file. For an encrypted
config, set `RCLONE_CONFIG_PASS` (or `RCLONE_PASSWORD_COMMAND`) in the compose `environment`. The
image itself sets no `RCLONE_*` variables.

To move to a newer rclone, set `ARG RCLONE_VERSION` to an exact `x.y.z` release, run
`corepack pnpm preflight:linux` from a commit with the change, rebuild, and check an rclone
exporter's "Test" button before the next import. Pin a full version, never `latest`, so a rebuild
cannot change rclone under you.

## dnglab

The DNG conversion transform runs [dnglab](https://github.com/dnglab/dnglab), which Debian does not package. The image
carries release 0.8.0, downloaded while the image is built: a `dnglab` stage of the `Dockerfile` fetches the release's `.deb`
for the build's architecture from GitHub, refuses it unless its SHA-256 matches, unpacks the one binary, and the runtime
stage copies it to `/usr/local/bin/dnglab`. A changed or truncated download fails the build; nothing is trusted on the way.
The release is pinned in three one-line `ARG`s at the top of the `Dockerfile`: `DNGLAB_VERSION` and the checksums of the
amd64 and arm64 packages (`DNGLAB_SHA256_AMD64`, `DNGLAB_SHA256_ARM64`). `corepack pnpm preflight:linux` reads the same
lines, downloads the same package, checks the same hash and runs AIM's DNG tests against that dnglab (`dnglab --version`
must say the pinned release), and `scripts/smoke.mjs` runs `dnglab --version` in the built image.

To move to a newer dnglab, take the release's two `dnglab_<version>-1_amd64.deb` and `..._arm64.deb` assets from its release
page, compute `sha256sum` of each yourself, and change all
three lines together; the file name is built as `dnglab_<version>-1_<arch>.deb`, so a release that changes the `-1` revision
needs the `Dockerfile` and `scripts/preflight-linux.mjs` edited as well. Then run `corepack pnpm preflight:linux`, rebuild, and
convert a RAW of each camera you own before the next import.

*Owner note, arm64.* The release pipeline is now written to build the arm64 image on a Raspberry Pi ([The two images](#the-two-images)), which was the first native use of the pinned arm64 hash: build 3 built the image on the Pi and its dnglab stage printed `dnglab_0.8.0-1_arm64.deb: OK`; the image has not been pushed. Before that the hash had been checked only once,
when the pin was made: `docker build --platform linux/arm64 --target dnglab .` (under emulation) printed
`dnglab_0.8.0-1_arm64.deb: OK`. A Raspberry Pi or an Apple-silicon host builds the arm64 package; if a hash is ever wrong, the
build stops at that line, and the fix is the checksum, not turning the check off. The
[dnglab README](https://github.com/dnglab/dnglab/blob/main/README.md) (its note on malformed input) recommends not using dnglab where malformed files could do harm or where panics and aborts are unacceptable; AIM runs it on a
card's files inside the container as a child of the worker, and a crash fails that one file.

## restic

The Restic exporter runs [restic](https://restic.net), a static Go binary. The image carries release 0.19.1, copied from the
project's own image: a `restic` stage of the `Dockerfile` is `FROM restic/restic:0.19.1` and the runtime stage copies its
`/usr/bin/restic` to `/usr/local/bin/restic`, as it does for rclone. The release is pinned in three one-line `ARG`s at the top of the
`Dockerfile`: `RESTIC_VERSION` and the SHA-256 of the linux amd64 and arm64 `.bz2` on the release page (`RESTIC_SHA256_AMD64`,
`RESTIC_SHA256_ARM64`). The image build does not use the hashes; `corepack pnpm preflight:linux` does: it reads the same lines,
downloads `restic_<version>_linux_<arch>.bz2` from GitHub, checks the hash, unpacks it with `bzip2` and runs AIM's restic tests
against that binary (`restic version` must say the pinned release), and `scripts/smoke.mjs` runs `restic version` in the built image.
The project builds the image's binary and the release's `.bz2` with the same release script (its image build file says so), so the
lane tests the release the image ships, though not the very file: the image copies its binary and does not check the hash.

To move to a newer restic, take the two `restic_<version>_linux_amd64.bz2` and `..._arm64.bz2` lines from the release's `SHA256SUMS`,
and change all three lines together. Then run `corepack pnpm preflight:linux`, rebuild, and press Test on a Restic exporter.

The image has no `ssh` client, so the exporter refuses a `sftp:` repository; reach an SFTP server through an `rclone:`
repository and an rclone `sftp` remote instead. `s3:` and `b2:` repositories read their credentials (`AWS_ACCESS_KEY_ID`,
`B2_ACCOUNT_ID` and the like) from the worker's environment, which is the container's `environment:` in Compose. restic keeps its
cache in `/config/restic-cache`.

## Immich

If Immich runs on the same host, put both containers on a shared Docker network and use
`http://immich-server:2283` as the server URL in the Immich exporter:

```yaml
services:
  aim:
    networks: [default, immich]
networks:
  immich:
    external: true
    name: immich_default # the network your Immich compose project created
```

AIM ships the Immich CLI (`@immich/cli` 3.3.5) as a dependency of the worker, in the image and in a native build, so the `immich-cli` exporter, the
fallback for when the server and the bundled SDK drift apart, works without extra setup; AIM starts it with its own Node. The image also installs it globally, so `docker exec <container> immich` works. The image
sets no `IMMICH_*` variables. The release is the `Dockerfile`'s `ARG IMMICH_CLI_VERSION`: the image's `npm install -g`, the worker's `package.json` (which pins the same release exactly, with no range) and the
real-tool lane that tests the CLI (`corepack pnpm preflight:lane`) read the same number, `scripts/lane-tools.test.mjs` fails when the `Dockerfile`, `package.json` and the lockfile differ, and the lane asserts that the CLI it
installed answers that version. To bump it, on purpose and together with the Immich server major the exporter targets: change the `ARG`, run `corepack pnpm --filter @aim/worker add --save-exact @immich/cli@<release>`, then
`node scripts/third-party.mjs --refresh`, then `corepack pnpm preflight:lane` from a commit with the change.

## Behind a reverse proxy

Put AIM behind your reverse proxy for HTTPS. The session cookie is marked `Secure` when the request
arrives over HTTPS, so the proxy must say so with `X-Forwarded-Proto`. The login limiter counts
failures per client by the last `X-Forwarded-For` entry, so the proxy must append the client's
address there too. The live dashboard uses server-sent events on `/api/events`, which a buffering
proxy holds back. A browser upload sends its photos in chunks of 8 MiB, and AIM takes chunks of up
to 16 MiB; nginx refuses a request body over 1 MB by default (`413 Request Entity Too Large`), so
`/api/uploads` gets 20 MB. Write that location without a trailing slash: under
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

When a proxy in front of AIM answers with a body that is not JSON, the message AIM shows is the HTTP status text, or
`AIM answered <status>` where the connection has none (HTTP/2). Kept folders and the screen wake lock in the upload panel need
AIM served over HTTPS (or on localhost).

Set `AIM_PUBLIC_URL` to the address people use (`https://aim.example.com`) so notification links
point there. With the login off it also restricts AIM to that address: opening it by any other host answers 403
"Host not allowed". The proxy must send the original `Host` (`proxy_set_header Host $host;`, as above). It must be a full
address with its scheme, such as `http://aim.lan:8090`: a value without one (`aim.lan:8090`), or one that carries a user name
or password, is ignored with a warning in the web and worker logs (the value is never repeated), as if it were unset, so the
Host check is off while it is ignored. Notification links (`{job_url}`) are built from the address as AIM reads it
(`HTTP:Aim.Lan/aim/` becomes `http://aim.lan/aim`); when it is ignored they are empty.

## Behind a proxy for AIM's own requests

When AIM's host reaches the network only through a forward proxy, set these in the compose `environment`:

- `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY`. Set `NO_PROXY=127.0.0.1,localhost` at least, and add your NAS, Immich and
  media-server hosts when they are on the local network. With `NODE_USE_ENV_PROXY=1` Node does not exempt loopback, so without
  those two names AIM's own calls (the web app to the worker on 127.0.0.1, the worker to rclone's daemon) go to the proxy and the
  app breaks.
- `NODE_USE_ENV_PROXY=1`. Node's `fetch` ignores the three variables above without it. The worker's own requests (the webhook
  exporter, the media-server and Immich calls, the Immich CLI fallback, which inherits the variable) and node hooks (`.mjs`,
  `.js` and `.cjs` scripts, which run under the worker's own Node) then use the proxy. Tools that read the variables themselves,
  such as curl, need nothing more.
- `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` (a file mounted into the container) when the proxy or a server you reach uses a private
  CA.

AIM passes the proxy variables, `NODE_USE_ENV_PROXY` and the CA variables on to script hooks, with the rest of the curated list in
[docs/operations.md](operations.md#script). The image does not set `NODE_USE_ENV_PROXY` itself.

The worker checks these variables once at start and writes one line to its log for each mistake it can see, so a proxy that is
set up half way does not fail quietly:

- `proxy variables are set but NODE_USE_ENV_PROXY is not 1: AIM's own requests ignore the proxy (docs/deploy.md, Behind a proxy)`
  appears when `HTTP_PROXY` or `HTTPS_PROXY` is set (in either letter case, and not empty) and `NODE_USE_ENV_PROXY` is not `1`.
- `NODE_USE_ENV_PROXY=1 without 127.0.0.1,localhost in NO_PROXY: AIM's loopback calls would go to the proxy` appears when
  `NODE_USE_ENV_PROXY=1` and the `NO_PROXY` list (commas between the names) holds neither `127.0.0.1` nor `localhost`. One of the
  two is enough, and a `*` entry exempts every address.

Both are warnings only: the worker starts and nothing else changes.

Since `v1.19.5` every call to rclone's service carries that service's password in an `Authorization` header (a password made anew for each start, [operations.md](operations.md#one-rcd-for-every-instance)). With `NODE_USE_ENV_PROXY=1` and no loopback name in `NO_PROXY` the second warning therefore also means that this password would go to your proxy: put `127.0.0.1` or `localhost` in `NO_PROXY`.

## Drop-in plugins

Drop-in exporters, transforms, notifiers and sources go in `./config/plugins` (`/config/plugins` in the
container) as `.mjs` files, loaded at start. At start the worker also creates
`/config/plugins/node_modules` as a link to its own `node_modules`, so a drop-in can
`import { z } from 'zod'` like the built-in plugins do. An existing `node_modules` there is left
alone. If the link cannot be made (a filesystem without symlinks), the log says so and drop-ins that
import packages fail to load. How to write them is in [plugins.md](plugins.md).

## Thumbnails

Photos are thumbnailed with sharp's prebuilt libvips, which cannot decode HEIC. For a HEIC file AIM
falls back to the preview embedded in its EXIF data. When that preview is itself HEVC-encoded, as
on many iPhone photos, the thumbnail is a plain tile. The import is unaffected, and the HEIC/HEIF to
JPEG transform, once you add an instance under Settings > Transforms, converts the photo itself
with a decoder built into AIM, on every system (see [operations.md](operations.md#heic-and-heif-to-jpeg)); the thumbnailer does
not use it yet. Videos are thumbnailed with `ffmpeg`, which the image includes.

## What is in the image

This section describes the Linux images (x64 and arm64, built from one `Dockerfile`; [The two images](#the-two-images) says how they are released).

`node:24-bookworm-slim` plus `util-linux` (lsblk, blkid, mount, blockdev), `exfatprogs`, `perl` (for
exiftool), `ffmpeg`, `hugin-tools`, `enfuse` and `enblend`
(`align_image_stack` and `enfuse` for the HDR merge; Hugin's command-line chain and `enblend` for the panorama), `gphoto2`, `tini`, `ca-certificates` (rclone's TLS), rclone, restic (the Restic exporter), dnglab (the DNG transform) and the Immich CLI, which is also in the worker's own `node_modules` (the copy AIM runs). The worker's `node_modules` also holds `libheif-js`, the HEIC decoder of every system (D114): the image has no libheif program, and the HEIC/HEIF transform needs none. The image's check proves the decoder: it makes the decoder child decode a small picture inside the built image ([What the release does before it tags](#what-the-release-does-before-it-tags)).
`/app/web` holds the Next standalone server, and `/app/worker` holds the bundled worker
(`dist/main.mjs`, its migrations) and its production `node_modules`.

The build stage also carries a compiler toolchain (`python3`, `make`, `g++`) as a fallback for
`better-sqlite3`, whose prebuilt binary is downloaded from GitHub release assets at install time and
built from source when that download fails. No compiler or build tool ships in the runtime image; a
fallback build leaves only the compiled module there.

Measured on 2026-11-08 (amd64), on an image that still had the `libheif-examples` package (it is gone since `v1.19.0`, so the figures below are about 0.2 MB too large and have not been measured again), dnglab, `hugin-tools`, `enfuse` and `enblend`: a 413 MB
download (compressed) and about 1.26 GB unpacked (`du -sx /` reads 1202 MiB). Docker Desktop's containerd store reports the
two together as about 1.67 GB. The unpacked layers, from `docker history`:

| Layer | Size |
| --- | --- |
| Debian packages above (`libheif-examples`, since removed: 0.2 MB of it; `hugin-tools`, `enfuse` and `enblend`: 203 MB of it) | 745 MB |
| `node:24-bookworm-slim` | 250 MB |
| worker (`node_modules` 108 MB: exiftool's Perl distribution 22 MB, libvips 18 MB, drizzle-orm 17 MB, better-sqlite3 13 MB) | 114 MB |
| rclone | 84 MB |
| dnglab | 13 MB |
| restic | 31 MB |
| web (Next standalone) | 51 MB |
| Immich CLI (the global install) | 8 MB |

The table was measured before the Immich CLI and `libheif-js` became dependencies of the worker, and has not been measured again. Since then the worker's `node_modules` also holds the shipped copy of the CLI (its 16 packages that were not already in the lockfile add 1.73 MB unpacked, by the npm package sizes) and `libheif-js` (9 MB unpacked, read with `du` on a development install), so the worker row is roughly 11 MB larger than the table reads; the global install of the CLI is still there.

`ffmpeg` dominates. Debian's package depends on about 200 libraries, including Mesa with LLVM
(114 MB on its own), Intel's media SDK and the flite speech synthesiser. These are hard dependencies
of the ffmpeg libraries, so `--no-install-recommends` cannot leave them out.

`libheif-examples` was the opposite while the image had it (it was removed in `v1.19.0`, D114): libheif, the HEVC decoder (libde265) and the encoder (x265) are already
there as ffmpeg dependencies, so the HEIC/HEIF transform's `heif-convert` added one package, 174 KiB
unpacked and about 80 KB compressed, so the image stayed at 344 MB compressed. That was measured on
2026-11-08 by building the image with and without the package and comparing `docker image inspect` sizes and
`dpkg-query` lists. The worker row reads 114 MB where the 2026-10-30 table said 113 MB: the worker layer
holds no libheif, so that difference comes from other changes to the worker since then.

dnglab adds one static binary, 13.1 MB unpacked (its layer in `docker history`) and 4.9 MB
compressed. The same method measured it on 2026-11-08: the image built with the `COPY` line and without it, the tree
identical otherwise, gave 349,225,693 and 344,296,227 bytes by `docker image inspect` (4,929,466 bytes more), and `du -sx /`
inside the two containers read 1009 and 997 MiB. Nothing else is added to the image, because the download stage that fetches
it (it needs `curl`) is not part of the runtime image.

restic adds one static binary and nothing else: the `restic` stage that supplies it is not part of the runtime image. The release's
amd64 `.bz2` is 10.1 MB; the layer, and so the image's growth, is 31 MB (`docker history` of the `v1.15.2` build: one `COPY` layer).

`hugin-tools` and `enfuse` (the HDR merge) are the largest addition since ffmpeg: Debian's `hugin-tools` depends on the GTK 3, wxWidgets,
Python 3.11 and Exiv2 libraries even though only its command-line programs are used, and `--no-install-recommends` cannot leave them
out. Installing the two on top of the image's other packages adds 80 packages (the apt layer in `docker history` goes from 542 MB to
743 MB, `du -sx /` from 1009 to 1201 MiB), and the image goes from 349,225,440 to 412,526,264 bytes by `docker image inspect`
(63.3 MB compressed; apt itself reports 55.2 MB to download). The biggest of them are GTK's shared files (26.5 MB), the Adwaita icon
theme (20.9 MB), wxWidgets (17.8 MB), `hugin-data` (17.8 MB) and `hugin-tools` itself (16.7 MB). The Debian package names are
`hugin-tools` and `enfuse`; there is no `enblend-enfuse` package in bookworm. `scripts/smoke.mjs` runs `align_image_stack -h` (it has no
`--version`) and `enfuse --version` in the built image, and the Linux lane installs the same two packages and checks the same way.

`enblend` (the panorama's blender, which `hugin_executor --stitching` runs) is a package of its own in bookworm, not pulled in by
`hugin-tools` (which only recommends `libpano13-bin`), so the Dockerfile and the Linux lane install it by name. It shares every
library with `enfuse` (the two come from one source), so it adds only its own files: 3.97 MB unpacked, 2.0 MB to download. Measured on
2026-11-08 with the method above (the same Dockerfile built with and without `enblend` on the apt line, side tags `aim:t111-with` and
`aim:t111-without`, removed after): 413,363,036 and 412,527,579 bytes by `docker image inspect` (835,457 bytes more), the apt layer
745 and 743 MB in `docker history`, and `du -sx /` 1,231,268 and 1,229,036 KiB (1202.4 and 1200.2 MiB). The built image answers
`enblend --version` (`enblend 4.2`) and `pano_modify -h`; `scripts/smoke.mjs` runs both (`hugin_executor` exits 255 for its help, so the
smoke does not ask it), and the Linux lane also checks that `hugin_executor`, `pto_gen`, `cpfind`, `cpclean` and `autooptimiser` are there.
