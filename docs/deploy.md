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
mount: take the `:ro` off that line then. Settings refuses to save `move` or `delete` while the folder is
read-only (`The drop folder is read-only; mount it read-write, or keep "after import" at keep`). Under a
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

This section is about the image; a native Windows run stops as [Windows, Stop](#stop) says. For the Linux images `docker stop` sends SIGTERM (the Windows image is stopped through its entry: see the "Stop" bullet of [The Windows image](#the-windows-image), and stop it with `docker stop -t 90`). The worker gives a running import 30 s to finish the current file and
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

## Upgrading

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
- (1.18.2) On Linux the HEIC/HEIF to JPEG transform is unchanged: it still decodes with `heif-convert`. The image also carries `libheif-js` (about 9 MB unpacked, LGPL-3.0), which only Windows and macOS use (macOS runs the same code and has not been tried on a Mac); it is listed in [THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md).
  One finding about the Linux tool is in [operations.md](operations.md#heic-and-heif-to-jpeg).
- (1.18.2) The video transform's Hardware encoding option says "Linux only" in Settings, and on Windows and macOS (macOS: same code, not tried on a Mac) always encodes in software. Nothing changes in how it encodes on Linux.
- (1.18.2) Additive API: an entry of `health.tools` can carry `bundled`, `builtIn` and `fetchable`; an item of `GET /api/jobs/{id}/strip` carries `skipped`, and each folder of `GET /api/jobs/{id}/files?view=tree`
  carries `skipped`, the number of its files that are skipped ([api.md](api.md), [openapi.yaml](openapi.yaml)).
- (1.18.2; since 1.18.5 only for `main`, or a branch build that asks, D100) Every release is written to build a Linux arm64 image (`:<version>-arm64`) and a Windows image (`:<version>-win`) as well, and to publish them beside the Linux x64 image; `:<version>`, `:<sha8>` and `:latest` are that x64 image, exactly as before, so a box that pulls `:<version>` notices nothing. Jenkins build 8 of the Sprint 18 branch built all three images of one commit, started each once and pushed them with the tag `v1.18.2`: that was the first time all three had been built, start-checked and pushed, and build 10 (`v1.18.3`) did it a second time (one run each, on one agent each; the Windows start check took 50 s and then 84 s). The Windows image's base is `mcr.microsoft.com/windows/server:ltsc2025`, chosen at build time (builds 3 and 5 ran on Server Core, whose nine failing programs led to the choice; build 6 lost its pull to a 45-minute bound; build 7 stopped at once because the Windows agent was offline). See [The three images](#the-three-images).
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
- (1.18.5) Only the images and the pipeline change for a Linux install: a release of a sprint branch is the linux/amd64 image only (D100: the arm64 and Windows images are built on `main`, or when a branch build ticks `BUILD_PLATFORM_IMAGES`), and the release build's start check now requires a clean `docker stop -t 90` of the arm64 image (exit 0). The Windows image stops cleanly on `docker stop -t 90` (see [The Windows image](#the-windows-image)); the arm64 image's stop was already clean in build 11 and was again in build 13 (0 s).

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

## The three images

Every release of `main` (and, since `v1.18.5` and D100, a build of any other branch that asks for them: the build parameter `BUILD_PLATFORM_IMAGES`) builds three images of the same commit and version; a release of the current sprint's `sprint-<N>/<name>` branch builds the linux/amd64 image only (D100 replaced D86's "every release builds all three", see "What the release does before it tags"). They are published to the registry under `<registry>/hotdogstudio/aim`, the registry named in [versioning.md](versioning.md). Only
the first of the three has been in use before this release. Jenkins build 8 of the Sprint 18 branch (commit `a29ae2e`, `v1.18.2`) built all three images of one commit, started each once and pushed all three: it was the first
build in which every image was built, start-checked and pushed. Build 10 (commit `5a47f43`, `v1.18.3`, 70.2 minutes) did it a second time, so it has happened twice, on one agent per platform, and each figure below is one measurement. Builds 3, 5, 6 and 7 before build 8 failed or stopped in the Windows stages (below), and build 9 failed at the Sonar stage before the tag; the arm64 image passed its start check in builds 3, 5, 6, 8 and 10 (build 3 with one warning and no sign-in), and builds 4, 7 and 9 never reached an image stage. Build 11 (commit `ad0582a`, `v1.18.4`, 84.9 minutes) built, start-checked and pushed all three a third time (`:1.18.4`, `:1.18.4-arm64`, `:1.18.4-win`): arm64 health after 4 s (15 programs, 4 modules, 0 problems), Windows health after 67 s (13 programs, 4 modules, 0 problems, the sign-in worked), `Platform agents ready` ran on both agents and the registry answered HTTP 200; the Windows agent was reported offline and back five times during the image's `COPY` step and the build went on; the Windows start took 50 s, 84 s and 67 s in builds 8, 10 and 11. Build 11 also showed that `docker stop -t 60` ended the Windows container hard (below).

| Image | Tags | Pull | Status |
| --- | --- | --- | --- |
| Linux x64 (linux/amd64) | `:<version>`, `:<sha8>`, and on `main` `:latest` | `docker pull <registry>/hotdogstudio/aim:<version>` | In use, and exactly as before |
| Linux arm64 (linux/arm64) | `:<version>-arm64`, and on `main` `:latest-arm64` | `docker pull <registry>/hotdogstudio/aim:<version>-arm64` | Built, start-checked and pushed three times, by build 8 (`v1.18.2`), build 10 (`v1.18.3`) and build 11 (`v1.18.4`): health answered 200 after 4 s each time, 15 programs asked, 0 problems (4 modules loaded in build 11). Its `docker stop` was clean in build 11 (exit 0; the Linux supervisor prints no `start: stopped` line). It also passed in builds 3 (with one warning and no sign-in), 5 and 6 (both with the sign-in). No run of the pushed image beyond that check is recorded |
| Windows x64 (windows/amd64) | `:<version>-win`, and on `main` `:latest-win` | `docker pull <registry>/hotdogstudio/aim:<version>-win`, on a Windows host that runs Windows containers | Built, start-checked and pushed four times, by build 8 (`v1.18.2`), build 10 (`v1.18.3`), build 11 (`v1.18.4`) and build 13 (`v1.18.5`), on `mcr.microsoft.com/windows/server:ltsc2025` (the first of its two candidate bases): health answered 200 after 50 s in build 8, 84 s in build 10, 67 s in build 11 and 41 s in build 13 (the spread is the news; the check waits up to 420 s for health), 13 programs asked, 0 problems, the sign-in worked, the notifications list empty. Its `docker stop -t 60` ended the container hard in build 11 (exit 3221225786, 0xC000013A, no `start: stopped, exit 0`); in build 13 (`v1.18.5`, with the entry below) `docker stop -t 90` took 23 s and the container exited 0 with `start: stopped, exit 0`, once (below). Builds 3 and 5 (on Server Core) failed their start check, build 6 failed in the pull of its base and build 7 never reached it. No run of the pushed image beyond that check is recorded |

**Status of the arm64 and Windows images, as of this writing.** Everything in this paragraph and the next is what Jenkins builds 3 to 10 of the Sprint 18 branch showed; each number is one measurement on one agent, not a promise for another. The arm64 image:
build 3 passed its start check but did not check the password hash properly (the check looked in a place the web does not use); builds 5, 6, 8 and 10 passed completely: health answered 200 after 4 s,
15 programs and 2 modules were proven, and the check signed in as a throwaway first user (setup 201, login 200). The Windows image, first on Server Core: build 3 never answered
`/api/health` (the web could not load `@node-rs/argon2`; the Visual C++ runtime was added after it); build 5 answered health 200 after 44 s, signed in (setup 201, login 200), loaded `sharp` and
`@node-rs/argon2` and started with `--memory=2g`, and failed because nine programs (ffmpeg, ffprobe and Hugin's align_image_stack, pto_gen, cpfind, cpclean, autooptimiser, pano_modify and hugin_executor)
ended with 0xC0000135, "a DLL was not found". Its worker also raised the "config folder can be read by other accounts" alert on the fresh volume (the image no longer raises it). Build 6 (130 minutes) failed in the Windows stage before it built anything: `docker info`, asked once with a 60-second bound right after `pnpm install` and `tools:fetch`, did not answer (so no disk check was made), and the pull of `mcr.microsoft.com/windows/server:ltsc2025` ran into its 45-minute bound, was tried again and ran into it again; the pull's output was captured, so the log shows nothing of either attempt, and Jenkins lost and regained the agent six times meanwhile. The agent's own monitor read 7.0 GB free of 84.6 GB on the drive of its workspace during the second attempt (38 GB before the first pull of a Server Core base). The 45 minutes were simply too short for this base, as build 8 measured.

**Build 7** (the same code as build 8, `a29ae2e`) stopped at the start of its first stage because the Windows agent was offline: after 10 minutes the early `Windows base` stage failed with `ERROR: agent 'windows-x64' did not answer: the stage was not started on it within 10 minutes (it is offline, or busy with another build)`, before any pull and before the quality gate, and used no version number. It was the first real run of that bound, and it behaved as written; the console also held 58 retry lines from Jenkins's wait for the node (`Will try again after ...`, the wait growing from 0.25 s to 15 s, 35 of them at 15 s) and a line that says the work "did not finish within 360 minutes", which is misleading there. The final wave fixed both: the poll lines are `quiet`, the watcher is a deadline (10 minutes, owner decision D95) and a stage that never got a node says "the stage was stopped before it got a node"; none of that Groovy has run yet.

**Build 8** (SUCCESS after 187.9 minutes; the tag `v1.18.2` was made on `a29ae2e` and the three images pushed as `:1.18.2`, `:1.18.2-arm64` and `:1.18.2-win`):

- **The base chosen** was the first candidate, `mcr.microsoft.com/windows/server:ltsc2025`: the check read the 14 programs the image ships, found 30 system DLL names they need (plus the .NET Framework 4 CLR the helper wants), listed the base's `System32` in a short container and found every one present, so it took the first candidate. The second candidate, `mcr.microsoft.com/windows:ltsc2019`, was never pulled, listed or run, and **is still untried**.
- **The pull** started with 59.1 GB free on the agent's drive (the stage then asked for 25 GB; it asks for 30 GB now, below). Both layers had downloaded by minute 2.8 (one at 1.6, the other at 2.8); unpacking then ran until minute 51.9 (the first layer was complete at 22.6, the second at 51.9), with docker printing nothing for 20 minutes and then for 29 (its one line in between was the first layer's `Pull complete` at 22.6), so the heartbeat lines were nearly the only progress (the heartbeat lines, about every 4 minutes, showed the free space falling to 37.4 GB, 21.8 GB below the figure before the pull, between minutes 39 and 47, and recovering to 42.8 GB after it). When it ended the pull had taken **16.4 GB of the drive**, and `docker image ls` listed the image at **15.6 GB**, 2.3 times its 6.7 GB of compressed layers. Build 6's 45-minute bound was therefore too short for this base on this agent; the 120-minute bound held with margin, once.
- **The Windows start check** on that base: `/api/health` answered 200 with version 1.18.2 after 50 s (Server Core took 44 s in build 5), 13 programs were asked, 2 modules loaded, 0 problems and 0 warnings, the first-user sign-in worked (setup 201, login 200), and the notifications list was empty (the config-folder alert is gone). `enblend` is not asked because the worker does not list it.
- **Disk afterwards:** the agent held `nanoserver` (488 MB), the old `servercore:ltsc2025` (5.62 GB, build 5's base, no longer used and removable by hand) and `server:ltsc2025` (15.6 GB); 41.8 GB were free before the image was built.
- **The 26 lines at start:** the container's log at start holds 26 lines, `volumes: A:\ did not answer a stat in time; a card already identified there stays listed, nothing new is admitted until it answers` for every letter from A to Z, `C:\` included. They were noise at a cold start (the stats were answered, `C:\` among them), not "each drive letter times out inside a container"; the cause is not proven: the review named two mechanisms it could not tell apart, a held event loop that let the 5-second timer win against stat answers already there, or the four libuv pool threads busy for 5 seconds in a cold container. Build 10 logged the same 26 lines. The owner decided the Windows image keeps polling for card readers and cameras (D94), and `v1.18.4` changes two things: a timer that fires gives a stat that has already answered one more turn (it covers the first mechanism), and the line is said only when the next poll finds that letter's stat still open (it covers the second only if the backlog clears within one poll); build 11's Windows container log held none of the lines (one measurement on one agent: it shows they went, not which mechanism they were), and whether they added to the 50 seconds before health is not known ([testing.md](testing.md#checks-only-the-owner-can-make), check 18).

**Build 9** (`045425f`) failed after 35.2 minutes at the SonarQube Analysis stage, before the tag (no version number used, nothing pushed): the analyzer ran out of its Node.js heap ("Memory configuration: OS (7811 MB), Node.js (2240 MB)", 970 files; build 8 had 927 and passed at the same limit). **Build 10** (`5a47f43`, SUCCESS after 70.2 minutes, tag `v1.18.3`, pushed as `:1.18.3`, `:1.18.3-arm64` and `:1.18.3-win`) ran with `sonar.javascript.node.maxspace=4096` and passed the analysis ("Memory configuration: OS (7811 MB), Node.js (4288 MB)"; see [testing.md](testing.md#what-ci-runs)). The Windows base was already on the agent (42.7 GB free, the listing only), so nothing was pulled and the pull and disk figures above were not measured a second time. The arm64 start check answered health after 4 s (15 programs, 0 problems) and the Windows one after 84 s on `windows/server:ltsc2025` (13 programs, 0 problems, the sign-in worked, notifications empty): the Windows start took 50 s in build 8 and 84 s in build 10.

**Build 11** (`ad0582a`, SUCCESS after 84.9 minutes, tag `v1.18.4`, pushed as `:1.18.4`, `:1.18.4-arm64` and `:1.18.4-win`) was the first run of the final wave's `Jenkinsfile`: `System.currentTimeMillis()` ran in the sandbox (no approval was needed), `Platform agents ready` ran on both agents, the arm64 image's worker held 129 package versions all in the lockfile, and the Windows container's log held none of the 26 `volumes:` lines; the Windows agent was reported offline and back five times during the image's `COPY` step, the build went on. Its start checks LOGGED the stop only: arm64 exited 0 with no `start: stopped, exit 0` (the Linux supervisor never prints that line: a clean stop), Windows exited 3221225786 (0xC000013A, STATUS_CONTROL_C_EXIT), so the stop was a hard end. One measurement on one agent each.

No run of any pushed image beyond its start check is recorded. Everything below about the Windows image says what the build files and the pipeline are written to do, plus these results, not more.

- **The bare tags are the Linux x64 image.** A box that pulls `:<version>` gets what it always got. There is no single multi-platform tag: a
  `:<version>` does not pick the image for your machine, so choose the tag for it. The arm64 and Windows images carry no `:<sha8>` tag (the
  version names the release, and the image's `org.opencontainers.image.revision` label holds the commit). A sprint branch's releases never move a
  `:latest`, a `:latest-arm64` or a `:latest-win`.
- **Nothing is published to a public registry.** The release pushes to the project's own registry only. Whether the Windows image, which holds
  Microsoft's base layers and GPL builds of ffmpeg and Hugin, may be offered for public pulls is not settled.
- **The arm64 image** is the repo's `Dockerfile` built on an arm64 machine, so what it holds, and how it is run (`docker-compose.yml`, privileged,
  `/dev`), are what [What is in the image](#what-is-in-the-image) describes for x64. It is built on a Raspberry Pi with 4 GB and no memory limit
  set, so do not start a release while that Pi is busy with other work; how much memory the build needs has not been measured.

### What the release does before it tags

**Which builds make the platform images (`v1.18.5`, D100, which replaces D86).** Only a build of `main`, or a build of another branch that asked for them with the boolean build parameter **`BUILD_PLATFORM_IMAGES`** (default false), makes the arm64 and Windows images. A release of the current sprint's branch is the linux/amd64 image only (the build says so in its description), gated with the platform images off. To ask: run the branch once (a pipeline learns its parameters only from a run, so the first `buildWithParameters` of a branch answers "not parameterized"), then Build with Parameters with the box ticked, or `POST <jenkins>/job/<multibranch job>/job/<branch>/buildWithParameters?BUILD_PLATFORM_IMAGES=true` with the user's API token (a branch name with a slash is URL-encoded twice, `sprint-18%252Fwindows`; build 13 was started this way, with the box ticked, and the POST answered 201). **Each agent has one executor**: a `main` build and an asked build need the same two at the same time, so the second does not get its agent within 10 minutes and fails with `agent '...' did not answer` (D95): do not tick the box while a `main` build or another asked build is running. An asked build of a branch that does not release removes its images at once and tags nothing; one of the current sprint's branch releases like `main` but never pushes a `:latest*` tag.

**How a build with the platform images runs.** Right after the version is worked out, one top-level `parallel` (`failFast`) runs the controller's stages (install, lint, typecheck, the tests, the end-to-end suites, SonarQube and its gate) beside the platform lane: the arm64 image on the Raspberry Pi agent (`onAgentSoon('linux-arm64', 10, 120)`) and, on the Windows agent (a Windows 11 virtual machine), ONE node block (`onAgentSoon('windows-x64', 10, 600)`: 10 minutes to get the agent, 5 for the checkout, the base stage's 420, the image's 150 and 15 of slack) with one checkout and one `pnpm install` that the base check ([below](#the-windows-image)) and the image build share (the second `tools:fetch` finds each tool in place by its version-and-hash marker and downloads nothing; removing `vendor` before the image stage would restore the fresh hash check for a few minutes of download). Nothing is pushed there. The lane never throws: a platform failure is recorded, the images are cleaned up and the lane ends, so the tests' reports still publish, and the build fails when the controller's stages end (an estimate, not yet run: about 25 to 35 minutes after the platform failure) before `Platform agents ready` and the tag, with a red stage `Platform images failed`; a failed controller stage stops the platform lane at once (an agent does not build for an hour for a build that cannot release). Inside the lane one platform failing stops the other. The clean-up is one short attempt per agent (2 minutes to get the agent, 10 to clean); if it fails the build names what to remove by hand (the check container `aim-ci-<suffix>-<sha8>` and the local image). Measured, one run each on one agent: build 12, a plain sprint-branch release with no platform images, took 27.1 minutes (build 11 took 84.9 with all three images), and build 13, the same commit with `BUILD_PLATFORM_IMAGES` ticked, took 43.0 minutes (the Windows agent was the long pole). A `main` build, which makes all three images and moves `:latest`, has not run, so its time is not measured; the first build after a base change, with a pull of up to 150 minutes, is as slow as before. The arm64 build now has D95's 10-minute start bound too: a Raspberry Pi agent busy with another build or a print fails the build after 10 minutes (it used to wait up to 120). Builds 12 and 13 were the first runs of this Groovy and it ran as written: build 12 printed that no platform images, no platform agents to check and no platform images to push were wanted and used neither agent; build 13 built both images beside the tests, said `platform images: nothing stops the tag`, ran `Platform agents ready` before the tag and pushed `:1.18.5-arm64` and `:1.18.5-win` after the gate. A failing platform lane (the red stage `Platform images failed`) and a busy agent that fails after 10 minutes have not run.

Each platform image is built and then **started once** inside the platform lane, beside the tests (a platform image is never pushed before the quality gate and the tag): one container, the image as it ships
(the login on) and nothing published, whose `/api/health` must answer with this build's version. The start check also asks the running worker which programs it
found, starts each program the worker lists, by the path it resolved, holds it to the answer the real-tool tests expect of it, and
loads `sharp`. The check also signs in: it creates the first user (a throwaway name and a random password that stay inside the container) and signs in once, which makes the web hash and verify a password, and it loads the password-hash module the way the web does. A program the worker does not list (`enblend`, `heif-enc`) is not asked, and the Immich CLI, which AIM runs with its own Node, is not started; a group of programs of which the worker lists none fails the check. A program the worker lists but cannot find, or that does not start, fails the check and is named. A password hash that does not work fails the check. The container is removed afterwards, with its volumes.

Only after both checks have passed is the git tag made, and then the images are pushed: the two platform images by the agents that hold them, the
Linux x64 image as before. A platform that cannot build, or whose image does not start, therefore fails the build before the tag, and no version
number is used. Since `v1.18.4` a stage between the two, **`Platform agents ready`**, looks at both agents once more before the tag (each through the same 10-minute bound
on getting the agent, then at most 30 minutes): the engine must answer as that platform and the image this build made must still be there, or the build fails before the tag; it also
prints what the registry answers to a plain `GET /v2/`, as information only (a warning, never a refusal). A push that fails is tried once more after 30 seconds, in the script, so a
user abort or a stage bound is never retried. If a platform push still fails after the tag, the release exists without that platform's image, and the build says so and how to
repair it: `RELEASE vN IS INCOMPLETE: the git tag and the linux/amd64 image exist; the <arm64 and win> image was NOT pushed (...)`, and the same text as the build's description. **To repair, run the
build again on the SAME commit (Replay, or Build Now before the branch moves):** it finds `vN` on the commit, treats it as a rebuild, builds all three images again and pushes all three (on a branch other than `main` the repair is Build with Parameters with `BUILD_PLATFORM_IMAGES` ticked: a plain Build Now would make no platform images). When no image is missing
(both platform images were pushed and the build failed after them) it says that and tells you to check the registry for the two tags. The order (build before the tag, tag before the push) is unchanged: pushing first would leave an
image for a version that never exists, and an image kept after a failed push could not be pushed again by anything. Build 11 ran `Platform agents ready` on both agents (the engine answered as `linux/arm64` and `windows/amd64`, the image was there, the registry answered HTTP 200), and build 13 ran it again before its tag; a failed push, the INCOMPLETE text and the retry have not run in Jenkins.

The start check is not a test lane: no test suite, no SonarQube and no Cypress run on an agent, and the check does not import anything, read a card
or run a transform. It shows that the image starts and that its programs start inside it. `scripts/ci-images.test.mjs` tests the logic against a
recorded Docker; the real engines have run it five times with a result (builds 3, 5, 6, 8 and 10: arm64 passed in builds 3, 5, 6, 8 and 10; Windows failed builds 3 and 5 at its start check on Server Core, build 6 before the build, when the pull of the base ran into its then 45-minute bound, and passed in builds 8 and 10 on `windows/server:ltsc2025`; build 7 stopped at once on an offline agent and ran nothing, and build 9 failed at Sonar before any image stage). In `v1.18.4` the check, once it had passed, stopped the container with `docker stop -t 60` and only LOGGED the exit code and whether the supervisor's last lines held `start: stopped, exit 0`; build 11's log showed the Windows container's hard end (exit 3221225786). Since `v1.18.5` (D96) the stop is a REQUIREMENT of the check on both images: `docker stop -t 90` (the command bounded at 180 s) must end with exit 0 and, on Windows, with `start: stopped, exit 0` in the container's last 40 log lines (on arm64 the exit code alone: the Linux supervisor never prints that line); a stop that is not clean fails the check, so the build, before the tag (no version number is used), and prints the container's last 40 lines sorted by docker's own timestamps, so stdout (the worker) and stderr (the entry, the supervisor) read in the order they happened. Build 13 (`v1.18.5`) was the first run of the requirement and both stops were clean: arm64 in 0 s with exit 0, Windows in 23 s with exit 0 and `start: stopped, exit 0` (one run on one agent each). The check also prints every `aim-helper entry:` line of the container, in full and from the start of the whole log (up to the runner's 64 MB; no `--tail`), before the container-log summary, whatever happened. `docker run` is called quietly, so its error keeps the daemon's own stderr, and a successful run's warnings no longer reach the build log (R1230). Two failures of the entry are told apart: with `aim-helper.exe` missing from the image the daemon refuses the run (`start check: docker run could not start the image's entry (C:\aim\helper\aim-helper.exe, its CMD): "<the daemon's line>"`; any other refusal reads `start check: docker run failed: "<the daemon's line>"`), and with the exe present but ending at once (a base without the .NET Framework 4 CLR, a broken exe) the container never answers and the check says `the image's entry did not start: no "aim-helper entry:" line anywhere in what the container wrote (aim-helper.exe ended at once: ...)`. The Windows image's base is chosen in the Windows lane, before its image is built (a base check, below). When a program ends with a Windows loader
status the check says what the number means (0xC0000135 is "a DLL was not found"), and then asks the container which DLLs are missing: it reads the program's import table, and those of the DLLs it finds, and names every DLL
that is neither next to the program nor in System32 (the one extra `docker exec` is made only after that failure).

The Jenkins global **`AIM_PLATFORM_IMAGES`** decides what a build that makes platform images needs (a build of `main`, or an asked one: see above; a sprint branch's release makes none whatever it says). Unset, empty or `on`: both platform images are required, so an agent that is off
or broken blocks the release (no tag is made unless both platform images were built and started). `off`: this build makes the Linux x64 image
only; the log says "THIS BUILD HAS NO ARM64 AND NO WINDOWS IMAGE" and the build's description says so. Any other value fails the build in its Version
stage. It is there for an agent that is down for days, and is not a setting to leave on.

### The Windows image

It runs `node start.mjs`, the native Windows start (since `v1.18.5` through the helper's entry: its `CMD` is `aim-helper.exe entry C:\node\node.exe start.mjs`, see "Stop" below), in a Windows container on a Microsoft base image chosen at build time (below): the web UI on port 8000 and the worker on the container's own
loopback. It is built from the output of `corepack pnpm build:app` (the worker, the web app, the helper and the programs `corepack pnpm tools:fetch`
puts in the folder: ffmpeg, rclone, restic, dnglab and Hugin, not ASC MHL). It was built and its start check passed three times, in Jenkins builds 8 (`v1.18.2`), 10 (`v1.18.3`) and 11 (`v1.18.4`), after builds 3 and 5 had failed it on Server Core (see the status in [The three images](#the-three-images)); nobody is recorded as having run it beyond that check.

**A Windows container image is never what a Windows Home user runs.** Microsoft's requirements page says the Windows container feature is available on Windows Server 2016 and later, on Windows 10 Pro and Enterprise
(version 1607 and later) and on Windows 11 Pro and Enterprise; Windows Home is not in that list. The image is for a server, or a Pro or Enterprise PC, that runs Docker in Windows-container mode. A Home user's way
is the native install ([Windows](#windows)), which is what the native gate proves; this image proves nothing for them. Microsoft publishes no Windows Home (or other client) base image: the bases are Nano Server,
Server Core, Windows Server and Windows.

- **What it is for, and not for.** The drop folder, the browser upload, rclone remotes, the transforms and the exporters. **It is expected to see no card reader
  and no camera:** a Windows container is given none of the host's drives or USB devices by default, so the Card reader source is expected to list nothing
  and cameras are not expected to work in it (the start check does not look for either; all that builds 8 and 10's containers showed is that every drive letter A to Z "did not answer a stat in time" at start, which was noise (the cause is not proven) and which `v1.18.4` changes the code to avoid; the image keeps polling, owner decision D94). For cards and cameras use the native install ([Windows](#windows)), or the Linux image on a Linux host.
- **What it needs.** A Windows host that runs Windows containers: Docker in Windows-container mode (not the Linux-container mode most Docker Desktop
  installs use). The pipeline builds it and starts it (its start check) with `--isolation=hyperv --memory=2g` on a Windows 11 machine (the memory a Hyper-V isolated container gets without `--memory` is not documented, so the check sets one), and that is the only way it is written
  for; other hosts and isolation modes are not promised.
- **Base: chosen at build time, from two candidates, by what the shipped programs import.** The pipeline does not fix the base image. It does this at the START of the Windows lane (since `v1.18.5` beside the controller's tests, right after the version is worked out and not before them as in builds 8 to 11; build 6 learnt it last, after the whole quality gate), in the stage `Windows base: windows-x64` of the Windows agent's one node block: it runs the checkout, the engine check, the sweep, `pnpm install` (the fetch's timeout path loads a module that needs `node_modules`), `tools:fetch` and `node scripts/ci-images.mjs base win` and nothing else, and fails the build there when the base cannot be had. An agent that does not start the stage within 10 minutes (offline, or busy with another build) fails the build there with "agent 'windows-x64' did not answer" (the owner's decision D95: a build fails fast and is run again by hand, even though a `main` build that starts during a sprint build's pull and image stages on that one agent then fails; the stage that never got a node says "the stage was stopped before it got a node" and prints no poll lines): the stage asks for the agent through a short bound on getting the node, apart from its long bound on the work (the plain way, one timeout around both, would hold the build for the whole bound while Jenkins queues the request for an offline agent). The later Windows image stage runs `base win` again for the base that stage chose (`WIN_BASE`), which is on the agent by then, so that run is the listing and the disk check only. The stage runs before the quality gate, not beside it (no second load on the shared agent while the end-to-end suites run), and costs the pull's minutes (up to 150; one pull, in build 8, took 51.9) once, on the first build after a base change; on every other release it still costs its other steps (checkout, install, `tools:fetch`, the two lines of Docker's state, a listing container, the clean-up: tens of minutes by estimate: build 8's console records no time per step, only the pull's 51.9 minutes and the build's 187.9), and the Windows image stage repeats the checkout, the install and the fetch after this stage's clean-up. That is on purpose: the later stage starts from a fresh tree and the fetched tools are pinned and hash-checked again; keeping `vendor/` between the stages would let a tool that is already there skip that check. It reads the PE import tables of every program the image
  ships (ffmpeg, ffprobe, rclone, restic, dnglab and Hugin's; nothing is run) and lists the system DLLs they need that are not shipped beside them (the Visual C++ runtime DLLs, which the Dockerfile installs, are left out; names only a
  delay-load table holds are "wanted", not "needed": they matter only when a program calls into them). Then, for each candidate in order, it checks the free disk, pulls the base (unless it is already on the agent), starts one short
  Hyper-V container that lists `C:\Windows\System32`, prints a table (each needed DLL present or MISSING per candidate) and takes the first candidate that holds every needed DLL; it is passed to `docker build` as `--build-arg BASE` and
  recorded as the image label `org.opencontainers.image.base.name`. Only three outcomes move the check on to the next candidate: its listing lacks a needed DLL (the base is then removed again if this build pulled it), or it lacks the .NET Framework 4 CLR (since `v1.18.5` a REQUIREMENT: `aim-helper.exe` is the image's `CMD`, so a base on which it cannot start would give an image that never starts; the line reads `base check: <ref> has no .NET Framework 4 CLR: aim-helper.exe, the image's entry (its CMD), cannot start there, so the image would not start`, and the final message names the CLR when no candidate has it), or the engine answers the container with an error (the client-host refusal, out of memory or disk, a Hyper-V error; the match is deliberately broad because nobody has seen the real refusal's wording on this engine). A base the engine refused is KEPT, with its size on disk in the log, because a refusal for lack of memory or disk says nothing against the base; a leftover container of the same name is removed before the listing so a name conflict cannot be the refusal. A pull that fails twice, a pull that runs into its bound, a container that times out and a listing that cannot be read stop the stage with the daemon's words and keep what was pulled, so the network does not decide the base. **The pull is shown as it runs:** every line docker prints, with the minutes since the pull began, and a line at least every 5 minutes when docker is silent (it prints no progress bars when its output is not a terminal, which is why build 6's log showed nothing) that repeats its last line and says how much of the drive the pull has taken. **One bound of 150 minutes** belongs to the whole pull (build 6's 45 minutes, twice, was not enough on that VM, and a second attempt repeats the first's work; build 8's one pull took 51.9 minutes): a quick failure with an error is tried once more with what is left of the bound (not when less than 75 minutes, half of the bound, are left: a second attempt that short could not finish a pull, so the stage stops with the first error and says so; the first figures, 120 and 60, were a judgement made before any pull had finished, and build 8's one measurement, 51.9 minutes, left the 60 thin, so the final review of Sprint 18 moved them to 150 and 75, which are 2.9 and 1.45 times that one measurement), a pull that runs into the bound is not tried again, and the failure says that it was the pull's bound (not the stage's) and what docker's last line was. Docker's documentation says that ending the client ends the pull ("the Engine terminates a pull when the connection is cut or lost for any reason or the command is manually terminated") and says nothing about keeping or resuming what was fetched; the Engine's source keeps a layer only once it is downloaded and unpacked, and `windows/server:ltsc2025` is two layers of 4.5 and 2.2 GB, so a pull that is cut keeps next to nothing. No documented way to keep a timed-out pull's finished layers was found; the bound is the lever. The stage's own bound is 420 minutes, computed in one place (`worstCaseMinutes` in `scripts/ci-images-base.mjs`, and a test holds the Jenkinsfile to it): every step at its bound, 69 minutes once (the wait for the agent 10, checkout 5, engine check and sweep 7, install 20, fetch 15, Docker's state 4, the first disk reading 6, clean-up 2) and 14 per candidate that is pulled (the image check 1, the removal of the listing container before and after it 3 each, the listing 5, the removal of a rejected base 2), plus the pull's 150: one candidate is 233 minutes, both (the second is pulled only after the first was listed and rejected) 397 minutes, and 420 minutes holds both with 23 to spare, so the stage's timeout is never what ends a pull. These are the bounds of every step, not what a run is expected to take. **The free disk** is read with up to three `docker info` tries of 120 seconds each (build 6's one try, 60 seconds long, right after `tools:fetch` on the busy VM, timed out and the pull went ahead unchecked); if it never answers, the drive of the workspace is read and said to be "the workspace's drive, which may not be Docker's"; under the needed figure the stage stops. Before the first pull the log also shows `docker system df` and `docker image ls` (each bounded; a failure of either is said and tolerated), so what holds the disk is in the log. If no candidate is chosen the stage stops there (after the pulls, but at the start of the build, before the quality gate) and its message says which: every candidate listed and lacking a DLL (the table), every candidate refused by the engine (about the agent's engine or resources, nothing is known about the DLLs), or a mix. The candidates, in
  order (`scripts/windows-bases.json`): **`mcr.microsoft.com/windows/server:ltsc2025`** (Microsoft's "Windows Server" base: "full Windows API support" per Microsoft; build line 10.0.26100, the one of Windows 11 24H2 and Windows Server 2025), then
  **`mcr.microsoft.com/windows:ltsc2019`** (Microsoft's "Windows" base, "the largest image ... full Windows API support"; older, build 17763; the page that recommends it for "a Server Core image missing a dependency" is the base-images overview). Both
  are Microsoft's; Nano Server cannot run the Windows helper (a .NET Framework program) and Server Core is what build 5 ran. A file listing says a DLL is there, not that a program starts with it: the start check stays the proof. What the check cannot see: (a) it lists System32 only, so assemblies a manifest binds from WinSxS (hugin_executor.exe carries a Common-Controls 6.0 manifest) are not seen, which could accept a base that lacks one; (b) its set is the 14 programs of the fetched tools folder, not node.exe, sharp's libvips-42.dll, the SQLite binding or the password-hash binding (they do not exist before build:app; build 5 showed them starting on Server Core); (c) a DLL that is present but needs one that is missing is accepted (it reads the programs and the DLLs beside them, not System32's own DLLs), for example opengl32.dll present with a missing dependency of its own. All three fail later, at the start check, not earlier.
  **Build 8 pulled, listed and ran the first candidate, `windows/server:ltsc2025`, once (51.9 minutes to pull, every needed DLL present, the start check passed); build 10 found it on the agent and did the listing and the start check only; the second, `windows:ltsc2019`, has never been pulled, listed or run.** Builds 5 and 6 before it: build 5 ran on Server Core; build 6 stopped in the first candidate's pull. Why the base is not fixed: on Server Core (build 5; build 3 failed on the password hash before the programs were asked) nine programs (ffmpeg, ffprobe and seven of Hugin's) ended 0xC0000135, "a DLL was not found", and nobody knows which DLL: Microsoft documents no
  list of the DLLs a base image holds, and the import tables point at different DLLs per group (ffmpeg and ffprobe: the video-capture library `avicap32.dll`, among others; six Hugin tools: `opengl32.dll` and `glu32.dll`; `hugin_executor`: also
  `gdiplus.dll` and the GUI set), none confirmed; third-party reports say some of these are absent from Server Core, and nothing Microsoft publishes says either candidate has them. On top of the base the image has Node 24 from the official zip and
  the Visual C++ runtime (the v14 Redistributable, x64), each pinned in `Dockerfile.windows` by version and SHA-256 and checked before it is used; whether a candidate already carries the runtime is not known (the installer's exit 1638, "already
  installed", is accepted). The runtime is Microsoft's, under its own licence terms (<https://aka.ms/VCRedistLicense>); like the base layers it is in the image for the owner's private registry, and whether the image may be offered for public pulls stays the open question.
- **Licence of the base images.** Both are Microsoft's, under its "Microsoft Software Supplemental License for the Windows Container Base Image" (<https://aka.ms/mcr/osslegalnotice>, printed on each image's Docker Hub page). The page of `microsoft/windows`
  says: "The Container Image may only be used with a validly licensed copy of: Windows Server Standard or Windows Server Datacenter software ..., or Microsoft Windows Operating System (version 10 and 11) software ("Client Host Software"), or Windows 10 and 11 IoT
  Enterprise and Windows 10 and 11 IoT Core", and "When running a Container Image on Client Host Software you may run any number of the Container Image instantiated as Windows containers for test or development purposes only. You may not use these Windows containers
  in a production environment on Client Host Software." The page of `microsoft/windows-server` carries the same terms (the client-host sentence was read there as well). The build agent is a Windows 11 machine, so the build and the start check are test use; running
  the image in production on a Windows 10 or 11 host is not allowed by those terms. Read them before you run it. The project's registry holds the base layers too (the owner accepted that for the Server Core base, D88; it covers whichever base is chosen, and public pulls stay the open question).
- **Host.** The build agent is a Windows 11 machine (build 26300). Microsoft's compatibility table lists, for a Windows 11 host with Hyper-V isolation, Windows Server 2025 and Windows Server 2019 base images as supported (process isolation only for 2022 and 2025,
  from Windows 11 24H2); Hyper-V isolation "does not depend on the version of the host". Microsoft's base-images overview says "To use the latest Windows Server image, you need a Windows Server 2025 installation", which reads as a statement about server hosts and
  conflicts with the table for a client host: it is the first thing a run settles (a refusal would be `docker run` failing with "the operating system of the container does not match the operating system of the host", and the stage then tries the next candidate).
- **Size.** Several gigabytes. The registry's compressed layers (read 2026-11-14): `windows/server:ltsc2025` 4.5 + 2.2 = 6.7 GB; `windows:ltsc2019` 3.6 + 1.9 = 5.4 GB; `windows/servercore:ltsc2025` (build 5's base) 1.5 + 0.9 = 2.3 GB. (Microsoft's overview page gives
  3.1 GB for the Windows Server image and 3.4 GB for the Windows image, which does not agree with the registry; those figures are not used.) The size on disk after unpacking is larger: build 8 measured it once for `windows/server:ltsc2025`, **16.4 GB of the drive taken by the pull and 15.6 GB for the image in `docker image ls`** (the free space fell as low as 21.8 GB below its figure before the pull while the layers were being unpacked, and recovered), against 6.7 GB compressed, so 2.3 times, on one agent; `windows:ltsc2019` has not been measured. Build 6's reading (7.0 GB free of 84.6 GB on the drive of the agent's workspace during its second pull, 38 GB before the first Server Core pull) is the Jenkins node monitor's figure for the workspace drive, not Docker's, and what the cancelled pulls left on the disk is not known (the stage prints `docker system df` and `docker image ls` before the first pull; in build 8 they showed two images, 6.107 GB, before the pull and three, 21.69 GB, after it, all reclaimable). (The stage asks for 30 GB free before pulling the first
  candidate and 26 GB before the second, written in `windows-bases.json`: 3.25 times the compressed size, which is build 8's measured peak (21.8 GB for 6.7 GB), plus about 3 GB for what the build adds and 5 GB of margin for what runs beside it; the kept size was 2.45 times, one measurement on one agent, and the second candidate's figure is the same ratio, never measured. The first version asked for 25 GB and 20 GB, estimated at 2.5 times; the final review of Sprint 18 found 25 GB too thin (3.2 GB of slack over the 21.8 GB peak on a system drive, the build not counted) and moved them. The stage prints the free space before and after each pull). AIM with its `node_modules` and the programs comes on top. In the worst case, both bases refused by the engine, both stay on the agent: 12.1 GB compressed, by build 8's 2.3 times for the first candidate about 28 GB on disk if the second is alike (not measured), and the old Server Core base is still there; the disk check before the second pull asks for 26 GB free with the first already kept, which takes 16.4 GB, so on a VM with 38 GB free (38 - 16.4 = 21.6 GB) it would stop the stage with the numbers rather than fill the disk; it stops there when fewer than about 42.4 GB were free at the start.
  The first push of a base version uploads the base layers as well, so it is slow, and a pull downloads them all.
- **Folders and variables.** `C:\config` (the database, the settings, the worker token, thumbnails, the work files, `plugins\`, `scripts\`, `tools\`)
  and `C:\import` are declared volumes. The image sets `PORT=8000`, `HOSTNAME=0.0.0.0` (a native run listens on `127.0.0.1`; a container must
  listen on every interface for its published port), `AIM_CONFIG_DIR=C:\config`, `AIM_ALLOWED_ROOTS=C:\import` (more roots are separated by `;`)
  and `AIM_WORKER_URL=http://127.0.0.1:8001`. No variable is required. As with the Linux image the login is on until you turn it off: create the
  user on `/setup`, or set `AIM_USERNAME` and `AIM_PASSWORD`. With the login off (`AIM_AUTH=off`, or an empty `AIM_USERNAME`) set `AIM_PUBLIC_URL`
  to the address people use, as in [First run](#first-run).
- **Run it.** The pipeline's start check has run a container of this image three times with `--isolation=hyperv --memory=2g` (builds 8, 10 and 11); the command below, with volumes, is written from the build files and has not been run by hand. Whether a folder of the host can stand in for `C:\config`, where AIM
  keeps its database, is also untried, so the example uses Docker volumes:

  ```powershell
  docker run -d --isolation=hyperv --stop-timeout 90 -p 8000:8000 `
    -v aim-config:C:\config -v aim-import:C:\import `
    <registry>/hotdogstudio/aim:<version>-win
  ```

- **Stop** with **`docker stop -t 90`** (or run with `--stop-timeout 90`; since `v1.18.5`). AIM's supervisor treats SIGTERM, SIGINT, SIGBREAK and SIGHUP as a request to finish the running import and stop, but none of them reaches a Windows container. Docker stops a Windows container with a compute-system SHUTDOWN (a `-t` TERMINATE only after the wait), and Windows gives the container's processes CTRL_SHUTDOWN_EVENT and ends them after `WaitToKillServiceTimeout` (5 seconds by default): Node cannot see that event (libuv hands it to the default handler, which ends Node with 3221225786, 0xC000013A), which is what build 11 showed with `docker stop -t 60`: a hard end, no `start: stopped, exit 0`. Since `v1.18.5` (D96) the image's `CMD` is **`aim-helper.exe entry C:\node\node.exe start.mjs`**: the entry (`tools/win-helper/Entry.cs`) asks Windows to shut it down FIRST (shutdown level 0x3FF, set after AIM was started so AIM keeps the default 0x280), starts AIM with a pipe as its stdin, a process group of its own and `AIM_HELPER_ENTRY=1`, and listens by two routes, the console control events (CTRL_C and CTRL_BREAK return at once; CTRL_CLOSE, CTRL_LOGOFF and CTRL_SHUTDOWN HOLD) and the end-session messages of a hidden window (`WM_QUERYENDSESSION` only starts the stop, `WM_ENDSESSION` holds); the first one writes the line `stop` to the supervisor, which does what Ctrl+C does (`POST /shutdown` to the worker, up to 30 seconds for a running import, the web ended through its handle, and, if the kill delay of 38 s runs out, the web AND the worker ended by their handles with no process list and no `taskkill`, so that nothing is created during a shutdown; `start: stopped, exit 0`), each step logged as `start: stop: ...`; the entry then exits with AIM's exit code. A stop not done 60 seconds after it began (`AIM_ENTRY_STOP_MS`, 1 to 3,600,000) is CUT: `aim-helper entry: ... the stop was CUT`, the supervisor is ended (its job ends the worker, the web and the tools) and the entry exits 1. The image sets Windows' wait to 120 seconds (`WaitToKillServiceTimeout` under HKLM, `WaitToKillAppTimeout` under HKCU and `.DEFAULT`; the entry's first log line prints the values in effect: in build 13 the service wait was 120000 ms and the application wait 5000 ms, so the value for applications was not the one in effect there, and the 60 seconds are the entry's own bound); `-t 90` leaves 30 seconds for the shutdown to reach the entry, and Docker's default wait is shorter than the worker's 30 seconds of grace. A container started with a TTY (`docker run -t`) gets no stop event from Docker at all (moby #40678) and is ended at the timeout. The entry logs every step with the prefix `aim-helper entry:`; if it cannot make its pipe it starts AIM the plain way (one line says so, and a stop is then a hard end again), and if `aim-helper.exe` cannot start at all the container does not start. **What no test can show, and what build 13 showed.** No test can raise the real shutdown event (only Ctrl+Break and the window messages are raised against the real helper on the development PC; the hold for CLOSE, LOGOFF and SHUTDOWN is proven against a fake program). Build 13 (`v1.18.5`, the Windows image on the Windows agent) showed it inside a container, once: health after 41 s, then `docker stop -t 90` took 23 s and the container exited 0 with `start: stopped, exit 0`; the entry log has `CTRL_SHUTDOWN_EVENT (6)` arriving (the console route; no other route is in the log), the line `stop` written, the worker exited 0 and every child ended 580 ms after the line, and the entry exited 0, 0.7 s after the stop began (the rest of the 23 s is Docker's and Windows', and the build log does not split it); the shutdown level was 0x3FF and AIM's default 0x280. Not shown: the stop of a container that is importing, the cut at 60 seconds, whether the application wait matters, and any other Windows build or host. An exit other than 0, or a missing `start: stopped, exit 0`, fails the start check and the release before the tag. If AIM is ended before it finishes (a cut, a hard end), the next start recovers as after a crash.
- **The Windows helper may not start.** (Since `v1.18.5` this is about the supervisor's own copy; the image's entry is another copy of `aim-helper.exe` that holds no job, and the image does not start without it.) The supervisor's helper puts the worker in a job object, and a container's processes already live in one. If Windows refuses, AIM
  raises one alert ("The Windows helper could not be started") and goes on without it. The Windows containers that were started and asked (build 5 on Server Core, builds 8 and 10 on `windows/server:ltsc2025`) raised no such alert (the notifications lists of builds 8 and 10 were empty);
  those are the only looks at it.
- **The config folder's access list is not read inside the image.** On a native Windows install AIM reads the config folder's access list at every start and raises
  "The AIM config folder can be read by other accounts: <names>" if an account other than yours, SYSTEM and Administrators is allowed in. In build 5 that alert appeared at the first
  start of a fresh volume (`NT AUTHORITY\Authenticated Users`): the folder was there already, with the volume's default list, so AIM did not make it private as it does for a folder it creates.
  The image sets `AIM_IN_CONTAINER=1`, which makes the worker skip that read-back (one log line says so); no other account runs in a container, and who can read the volume is decided on the host.
  Native installs, and any other value of the variable, check as before. The variable is set by the image and is not for a native install: setting it there only turns the check off. AIM never rewrites the list of a folder that exists: with a bind mount of a host folder that would lock the host's own account out. The start checks of builds 8 and 10 ran with it set: the notifications list was empty and the log said the check was skipped.
- **Build it yourself.** These are the pipeline's steps, by hand, on a Windows machine with Node 24 and Docker in Windows-container mode, with no
  other container running. Nobody has run them by hand:

  ```powershell
  corepack pnpm install --frozen-lockfile
  corepack pnpm tools:fetch --skip=ascmhl
  corepack pnpm build:app
  copy Dockerfile.windows dist\
  docker build --isolation=hyperv -t aim-win --build-arg APP_VERSION=dev -f dist\Dockerfile.windows dist
  ```

  The Windows engine has no BuildKit (the classic builder only), and its base images must be `ltsc2025` or older.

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
  folder only if you fetched them before you built it: one command fetches them ([Tools on Windows](#tools-on-windows)), and `build:app` copies what was fetched into the folder. The Electron builds planned for every system
  (Linux and macOS included) are meant to carry their tools, so a fresh machine needs nothing else; none exists yet.
- **Not offered.** A Windows service and an installer do not exist. A Windows container image is built by the release pipeline (builds 8 and 10 built it on `windows/server:ltsc2025`, started it and pushed it, after builds 3 and 5 had failed its start check, build 6 had lost the pull of its base and build 7 had found the agent offline: [The three images](#the-three-images)); it is expected to see no card reader or camera. macOS and Windows on
  Arm are not supported. Video transforms encode in software only, with no hardware encoder. WSL2 with `usbipd` is neither supported nor
  tested. The Cypress end-to-end suite and the loop-device suite stay on the Linux image.
- **The image on Docker Desktop** still works as a second way to run AIM, with the same limit as before: it reaches network sources (the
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

With no variables set, AIM uses machine-wide folders:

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
only your account, SYSTEM and Administrators with access.

- If `icacls` is refused for the default folder, AIM does not start. It removes the empty folder it had just made, so the next start tries
  again, and says to set `AIM_CONFIG_DIR` to a folder in your own profile (for example `C:\Users\<you>\AppData\Local\AIM`) and start again.
  For a folder you chose with `AIM_CONFIG_DIR`, a refusal is a line in the log and one alert ("The AIM config folder <folder> could not be
  made private …"), and AIM starts.
- At every start (except inside the Windows container image, where `AIM_IN_CONTAINER=1` skips this: [The Windows image](#the-windows-image)) AIM reads the folder's access list back (it works in any language of Windows) and, if an account other than yours, SYSTEM
  and Administrators is allowed in, raises one alert, "The AIM config folder can be read by other accounts: <names>". The names are shown as
  Windows writes them (`BUILTIN\Users`, `Everyone`, or a SID). If the list cannot be read, AIM writes a line to its log and says nothing else.
- AIM never rewrites the access list of a folder that already exists, so a folder you made yourself, or changed on purpose, is only checked.
- The import folder and any destination you choose are not touched: they hold your photos, and the permissions are yours to set.

On macOS there are no default folders, and AIM refuses to start until `AIM_CONFIG_DIR` and `AIM_ALLOWED_ROOTS` are both set. macOS is not
a supported system.

### Tools

AIM does not install programs on its own. The ones a feature needs are: ffmpeg and ffprobe (thumbnails, video,
timelapse), dnglab, libheif's converter and `heif-info` (Linux only: Windows decodes HEIC itself), enfuse and align_image_stack, Hugin's tools (panorama), rclone and restic. The Immich CLI ships with AIM. On Windows `corepack pnpm tools:fetch`
fetches the programs into the clone ([Tools on Windows](#tools-on-windows)); elsewhere you install them, and the image carries them. Settings has a Tools section that says which are found and which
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

Run it in the clone, once. It fetches the zip tools first (ffmpeg, rclone, restic, dnglab), then ascmhl, then Hugin last: Hugin is the one tool that is not merely unpacked (below), and `--skip=hugin` leaves it out. The programs come with AIM in a later release (the packaging release); until then this is how a clone gets them. AIM runs without any of
them: a feature whose program is missing stays off and says which one it wants (Settings, Tools), and the Tools section shows each program that is found and where.

**What the command does**

- It downloads each file over https only. A redirect to http, to a URL with credentials or to a host outside GitHub and SourceForge is refused, a file is cut off at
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
- It prints one line per tool and a summary, and exits 0 only when every requested tool is in place (1 when one is not, 2 for a bad command line).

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
[THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md); whether a release may carry these programs is settled in the packaging release.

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
- When it does not work (or the path of the clone holds a space, which msiexec's syntax cannot take), the command says why, keeps msiexec's log as `vendor\tools\win32-x64\hugin-msi.log`, goes on with the others, exits 1 and records the state: Settings then shows Hugin's three transforms (HDR, focus stack, panorama) as "Not available on Windows", and the native gate skips their four suites for that reason only. A Hugin that was never fetched is not that state: it is a missing tool, counted as missing, and Settings says to run the command. A Hugin of your own in the tools folder (`%ProgramData%\AIM\tools\hugin\bin`) is used instead.

**ascmhl** is only used by the tests (AIM writes ASC MHL manifests itself). It needs Python 3.11 or later on `PATH` (the Microsoft Store's stub is skipped) or `--python=<python.exe>`;
without one the command says so and reports ascmhl as not fetched. It makes a private environment in `vendor\tools\win32-x64\ascmhl-env` and installs from `scripts\ascmhl-requirements.txt`
with `--isolated --no-cache-dir --require-hashes --only-binary=:all:`, so only hash-pinned wheels are installed and nothing is built, and pip keeps no cache. pip runs in an environment the command builds: every `PIP_` variable is removed and `PIP_CONFIG_FILE` is set to the null device (`nul`), which makes pip load no configuration file at all, the machine-wide `pip.ini` and a per-environment one included (checked with `pip config debug` against a stand-in file). What can still apply to pip is what is not a pip setting, for example the standard proxy and certificate variables (`HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY`, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`), Windows' own proxy settings and the Windows certificate store, which are kept so that a network behind a proxy still works. All of them only steer the connection; `--require-hashes` decides what is installed. A Python or pip step that runs past its limit is ended together with everything it started (the process tree). Whatever index pip is pointed at, a file whose hash is not in `scripts\ascmhl-requirements.txt` is refused. pip downloads from PyPI. The environment is made at its final place, with a marker file beside it while it is built, because pip's launchers hold the environment's own path; a run that fails or is killed leaves that marker and the next run removes the half-made environment. The environment
holds absolute paths, so it stays where it was made.

**Remove everything it fetched:** delete the folder `vendor\tools`. Besides that folder the command writes nothing of its own: pip keeps no cache and loads no configuration file (see ascmhl above); its scratch folders (removed when it ends) are in your temp folder, and the command's own temporary folder and msiexec's log are inside `vendor\tools`. It does not control what the two programs it starts write elsewhere (Windows Installer's own logs, for one). After `build:app`, `dist\aim\tools` holds links or copies of the shipped tools: delete `dist\aim` as well (deleting `vendor\tools` does not free the disk of a file that is also linked from there).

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
| dnglab | `dnglab`: the DNG conversion transform | the dnglab project's build, a zip | 0.8.0 (the pin) | downloads the zip, takes `dnglab.exe` and the files beside it | `vendor\tools\win32-x64\dnglab\dnglab.exe` |
| Hugin | `align_image_stack`, `enfuse` (HDR merge, focus stack); `pto_gen`, `cpfind`, `cpclean`, `autooptimiser`, `pano_modify`, `hugin_executor` (panorama); `enblend` (panorama blend) | the Hugin project's Windows installer, an MSI (no zip exists) | 2025.0.1 (no pin: the image has Debian's `hugin-tools`, `enfuse` and `enblend`) | downloads the MSI and runs Windows' installer on it (`msiexec /a`, copy-the-files mode; see Hugin above); when that does not work the transforms read "Not available on Windows" | `vendor\tools\win32-x64\hugin\bin\` |
| libheif tools | `heif-convert` (libheif 1.23 calls it `heif-dec`), `heif-info`: the HEIC/HEIF transform on Linux; `heif-enc` only in the real-tool tests there | **not used on Windows**: the HEIC/HEIF transform decodes with a decoder built into AIM there, so there is no program to fetch and Settings lists these tools as built in | 1.23.7 (no pin: the image has Debian's `libheif-examples`, 1.15) | **nothing**: AIM does the work itself | built into AIM |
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
- **Two ffmpeg 9 and Hugin 2025 differences, handled on Windows only.** For the timelapse, ffmpeg 9 tags a video made from JPEG frames as full range and adds a frame at some frame rates, so on Windows AIM adds `scale=out_range=tv` and holds the video to one frame per picture; the
  Linux lane (Debian's ffmpeg 5.1) shows neither, and the Linux arguments are unchanged. The focus stack's alignment with Hugin 2025.0.1 fails on a bracket whose frames grow slightly from step to step unless it is allowed a larger control-point error, so on Windows AIM adds `-t 5` there (the image's Hugin 2022 fits it with the default); `align_image_stack` on Windows also
  skips a frame it cannot read and exits 0, which AIM's own count check turns into "leave the bracket alone". These are measured on the one build of each program the fetch command downloads, and are not promised for another.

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

`node start.mjs` also runs on Linux outside the image (the native smoke test does it), but a native Linux run is not a supported install. On Windows the tools end with AIM, however it is ended (the helper's job). On native Linux and macOS (macOS runs the same code and has not been tried on a Mac) a worker or a supervisor that is
ended outright (SIGKILL) can leave things running. A killed supervisor leaves the worker and the web server: the worker keeps `aim.lock`, so the next start says "AIM is already running on this config folder"; `node start.mjs stop` ends the worker, and the web server
keeps its port until you end it. A killed worker can leave the programs it had started: an ffmpeg that was encoding, and rclone's service, which holds its port (5572) until you end it, so the next start meets a held port. End them yourself. Docker is not affected: the image's init ends everything when the container stops.
A normal stop, `node start.mjs stop`, leaves nothing on Linux or on Windows, and that is what the native smoke checks, with an encode running. (The smoke also ends the supervisor, the worker and, on Windows, the helper outright with an encode running. On Windows it requires that nothing is left. On Linux a killed worker may leave only the tools it started itself, the ffmpeg and rclone's service: those it reports and ends, and it fails if anything else survived; for a killed supervisor it only reports what survived and ends it.)

### Reaching AIM from other computers

A native run listens on `127.0.0.1`, which only this PC can reach. To open it to your network, set `HOSTNAME` for the web server before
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

From 1.18.4 to 1.18.5 nothing has to be done by hand on a native install (the helper's `entry` mode is used by the container image only). To run the Windows image, stop it with `docker stop -t 90` (or run it with `--stop-timeout 90`): Docker's default wait is shorter than the worker's 30 seconds of grace. The Windows image now needs the .NET Framework 4 CLR in its base (build 8's base check found it in `windows/server:ltsc2025`).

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

*Owner note, arm64.* The release pipeline is now written to build the arm64 image on a Raspberry Pi ([The three images](#the-three-images)), which was the first native use of the pinned arm64 hash: build 3 built the image on the Pi and its dnglab stage printed `dnglab_0.8.0-1_arm64.deb: OK`; the image has not been pushed. Before that the hash had been checked only once,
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
with `heif-convert` on Linux and with a decoder built into AIM on Windows (see [operations.md](operations.md#heic-and-heif-to-jpeg)); the thumbnailer does
not use it yet. Videos are thumbnailed with `ffmpeg`, which the image includes.

## What is in the image

This section describes the Linux images (x64 and arm64, built from one `Dockerfile`); the Windows image is described under [The three images](#the-three-images).

`node:24-bookworm-slim` plus `util-linux` (lsblk, blkid, mount, blockdev), `exfatprogs`, `perl` (for
exiftool), `ffmpeg`, `libheif-examples` (`heif-convert`, for the HEIC/HEIF transform), `hugin-tools`, `enfuse` and `enblend`
(`align_image_stack` and `enfuse` for the HDR merge; Hugin's command-line chain and `enblend` for the panorama), `gphoto2`, `tini`, `ca-certificates` (rclone's TLS), rclone, restic (the Restic exporter), dnglab (the DNG transform) and the Immich CLI, which is also in the worker's own `node_modules` (the copy AIM runs). The worker's `node_modules` also holds `libheif-js`, the HEIC decoder that Windows and macOS use (macOS: same code, not tried on a Mac) (a Linux worker never loads it).
`/app/web` holds the Next standalone server, and `/app/worker` holds the bundled worker
(`dist/main.mjs`, its migrations) and its production `node_modules`.

The build stage also carries a compiler toolchain (`python3`, `make`, `g++`) as a fallback for
`better-sqlite3`, whose prebuilt binary is downloaded from GitHub release assets at install time and
built from source when that download fails. No compiler or build tool ships in the runtime image; a
fallback build leaves only the compiled module there.

Measured on 2026-11-08 (amd64), on an image built with `libheif-examples`, dnglab, `hugin-tools`, `enfuse` and `enblend`: a 413 MB
download (compressed) and about 1.26 GB unpacked (`du -sx /` reads 1202 MiB). Docker Desktop's containerd store reports the
two together as about 1.67 GB. The unpacked layers, from `docker history`:

| Layer | Size |
| --- | --- |
| Debian packages above (`libheif-examples`: 0.2 MB of it; `hugin-tools`, `enfuse` and `enblend`: 203 MB of it) | 745 MB |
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

`libheif-examples` is the opposite: libheif, the HEVC decoder (libde265) and the encoder (x265) are already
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
