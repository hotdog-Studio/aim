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
| `./config` | `/config` | database, settings, worker token, thumbnails (`thumbs/by-checksum`, and `thumbs/tmp` while they are made), `plugins/`, `scripts/` (the hooks the [Script exporter](operations.md#webhook-and-script) may run) |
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

**Pull it instead of building it.** Every release of `main` publishes the image on GitHub's container registry as `ghcr.io/hotdog-studio/aim`, from `1.19.29` on. One tag holds both the linux/amd64 and the linux/arm64 image, so `docker pull` takes the one for your machine:

```sh
docker pull ghcr.io/hotdog-studio/aim:1.19.29
```

To run it, put that line in `docker-compose.yml` in place of `build: .`: `image: ghcr.io/hotdog-studio/aim:1.19.29`. Update with `docker compose pull && docker compose up -d`. `:latest` is the newest release; pin a version when you want to know what you run, and read "Upgrading" before you change it. Building from the checkout, as above (`docker compose up -d --build`; update with `git pull` and the same command), stays an option, and is the way to run a version older than `1.19.29` or a change that is not released yet. More in [The two images](#the-two-images).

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
| Canon (EOS R5, R5 C) | Network settings, Connection option settings, FTP transfer settings: Automatic transfer, Transfer type/size (JPEG size, RAW+JPEG). | FTP and FTPS are offered, FTPS needs a root certificate loaded into the camera (R5 C: Network Settings, Advanced Settings, FTP Transfer Settings, Read Root Certificate). Canon suggests passive mode when a firewall blocks a transfer. SFTP is on newer bodies (R5 Mark II, R6 Mark II, per Canon's community answer). | The menu items for the server address, port, login and target folder; which of FTP and FTPS a given body shows. |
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

This section is about the image; a native Windows run stops as [Windows, Stop](#stop) says. For the Linux images `docker stop` sends SIGTERM. Since `1.19.25` the worker lets a running import finish the file it is copying, **however long that takes** as long as an exporter is sending it (up to `1.19.24` it gave the file 30 s; a stop with no file in flight for 30 s is ended by the worker itself, below), and then ends the job as its files say: a job whose last files landed is `success` or `partial`, any other job the stop touched is marked `failed (interrupted)`, and the files that had not started are imported at the next plug. [What an orderly stop does with the file in flight](operations.md#what-an-orderly-stop-does-with-the-file-in-flight) says which destinations finish their file and which end at once. The job's
`job.problem` notification gets up to 5 s to go out; then the worker closes and exits. The web
exits within about a second of SIGTERM, so the UI is down while the worker uses that time. The
compose files (`docker-compose.yml` and the demo's) set `stop_grace_period: 10m`, because Docker's default of 10 s would kill the worker
part way through a long file. Docker still kills the container when that time is over, and that is the way out of a copy that hangs for ever on a
dead network share (nothing else ends it: AIM sets no limit of its own, and the app's **Quit now** has no button in a container). If you write your own compose file, keep a long grace: a
grace shorter than the copy is a kill, as before. The worker ends a stop that has no file in flight for 30 seconds, and `start.mjs` ends a worker that has said nothing about a file for 38 seconds, so a stuck worker is still ended inside the grace. (The two end-to-end stacks keep 40 s and 30 s: their specs restart or stop an idle container.)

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

### To 1.19.x

1.19 added the Windows desktop app ([The desktop app](#the-desktop-app)) and changed these things for an install in the image, on Linux or in a native run (the changes inside the app are described under the desktop app):

- **Migration `0017` (`jobs_autoincrement`).** The first start of a release from `1.19.25` on rebuilds the `jobs` table so job numbers are never reused, and the schema goes from version 17 to 18. After it, an older AIM refuses to open the database, as with every migration: keep a copy of `aim.db` if you may go back.
- **The Windows container image is gone** and no `-win` tag is pushed; the images are Linux (amd64 and arm64) ([The two images](#the-two-images)). The build parameter that asks a branch build for the platform image is `BUILD_PLATFORMS`.
- **The web server writes nothing into its own folder while it runs**, and Next's image optimiser is off (`/_next/image` answers 404).
- **The folder list answers a typed address** (such as `s3:bucket`) by opening the allowed folders and leaving the value alone; restic's repository field is a folder field.
- **A supervisor under a parent link ends itself** 5 seconds after its kill delay (`AIM_PARENT_LINK=stdin`, which the app sets).
- **The desktop switches** `AIM_DESKTOP=1`, `AIM_IMPORT_ROOT` and `AIM_ALLOWED_ROOTS=*` exist for the app; unset, nothing changes.
- **Quitting finishes the file in flight.** The image's `stop_grace_period` is `10m` in the compose files, and Windows' shut-down and sign-out get no orderly stop in the middle of a copy (a known limit).
- **Authentication.** The window's sign-in needs `AIM_DESKTOP_SECRET`, which only the app sets; every other install behaves as before.


### To 1.19

`1.19.0` is the first release of 1.19, which prepared the ground for a desktop app (the first release of the Windows app is `1.19.1`, [To 1.19.x](#to-119x)). Nothing in it needs a setting or a migration. For an install on Linux or in the image these are the changes:

- **Two images, not three.** The Windows container image of `v1.18.2` to `v1.18.6` is gone, and no `-win` tag is pushed any more ([The two images](#the-two-images)). The build parameter that asks a branch build for the platform image is now `BUILD_PLATFORMS` (it was `BUILD_PLATFORM_IMAGES`); a branch learns the new name from its first build. Nothing about the Linux x64 or arm64 image's tags changes.
- **One HEIC decoder.** The HEIC/HEIF to JPEG transform decodes with the decoder built into AIM (libheif 1.23.5 as WebAssembly, `libheif-js`) on every system, the image included. The image no longer installs `libheif-examples`, so it has no `heif-convert`, `heif-info` or `heif-enc`, and no program is needed for the transform: Settings, Tools no longer lists libheif's programs, and its "Built in on this system" row is gone (`health.tools[].builtIn` is gone from the API, [api.md](api.md#state)). What it costs: on a Linux machine the whole transform of a photo-sized picture took 2.0 to 2.8 times as long as it did with `heif-convert` (measured once, on Docker on Linux; [operations.md](operations.md#heic-and-heif-to-jpeg) has the figures and what they do not say). A 4032 x 3024 picture took about 1.8 s instead of 0.9 s. A picture that is a grid of tiles with the colour description on the grid item only, which `heif-convert` 1.15 turned out with the wrong colours, is now read right on Linux too.
- **The same tool arguments everywhere.** ffmpeg's timelapse run always gets `scale=out_range=tv` and `-frames:v <number of pictures>` (the two additions were Windows-only until now), so a timelapse from Debian's ffmpeg 5.1 is made with the same arguments as one from ffmpeg 9. Every `align_image_stack` run AIM makes (the focus stack's, with `-m`, and the HDR merge's) is run once as before and, when it does not succeed (it fails, it runs past its bound, or it exits 0 and writes a different number of pictures than there are shots), once more with `-t 5`. The first run's bound is scaled to the pictures since `v1.19.13`: `min(20 minutes, max(2 minutes, 10 x 312 ms x megapixels x shots))`, the megapixels being the largest picture's, and 20 minutes when a picture's size cannot be read; the retry keeps its 20 minutes. A stack that fails both times therefore takes up to 26.2 minutes before it is reported for 5 shots of 24 MP (a first bound of 374.4 s, which the log rounds to 375 s, and the retry's 20 minutes), and up to 40 minutes only for a bracket whose picture sizes cannot be read (before `v1.19.13`: up to 40 minutes for every bracket). A cancel is never retried. The job log says so ([operations.md](operations.md#hdr-merge)).
- **A drop folder is proven writable by writing a file.** Saving a drop folder source whose After import is `move` or `delete`, and each scan and each After import step of one, makes and removes a hidden file `.aim-write-test-<16 hex digits>` in the folder. Windows no longer answers "writable" for every folder, and a Linux folder mounted read-only or read-write is told by what the system says about the file. The save now says `AIM cannot write to <folder>: <the system's reason>` where it said `The drop folder is read-only; …`. A source set to keep never writes to the folder on its own (a card rule that says move or delete tests it too), and a source that is switched off is not tested at its save either: the test runs when it is switched on. A synced folder (Syncthing, a cloud client) sees the hidden file for a moment ([operations.md](operations.md#after-import-move-or-delete)).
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
- A file on a card whose modified time moved by a whole number of quarter-hours, up to 26 hours, since it was imported (a clock or time-zone change on the PC
  that reads a FAT or exFAT card) is read once and recognised by its checksum instead of being imported again; a file whose bytes differ is imported as before
  ([operations.md](operations.md#a-cards-history-across-clock-and-time-zone-changes)). The Cards page's file count, and the number Forget history and Delete card report,
  count a recognised file once, so a card whose index holds such a file twice shows one file less. Nothing else changes on Linux: `block` and `ptp` are still the sources of a
  new install, and Unmount and "Safe to remove" read as before.
- The Immich CLI ships inside AIM, as a dependency of the worker (`@immich/cli` 3.3.5), and the Immich (CLI) exporter starts it with AIM's own Node.
  AIM looks for it in the tools folder first, then at the shipped copy, then on `PATH`, so on Linux a copy of the CLI on `PATH` no longer wins over the shipped one. In the
  image both are the same release, so nothing differs there. To use another release (the CLI's major follows the Immich server's), put it in the tools folder
  ([operations.md](operations.md#the-tools-folder)). Settings, Tools reads "Included with AIM at <path>" for it where it read "Found at /usr/local/bin/immich"; the image still
  installs the CLI globally, so `docker exec <container> immich` works as before. When the exporter finds no copy at all, its message is `immich CLI not found: it ships with AIM, but this install has no copy, and none is in the tools folder or on PATH`.
- The job page has a **Hide skipped** box at the top right of its heading, on by default and remembered by the browser: it leaves skipped files out of the thumbnails, the Files list and the
  Files tree. It changes the view only (no count, export or record changes). What it does and where it stops are in [operations.md](operations.md#hide-skipped).
- The HEIC/HEIF to JPEG transform decoded with `heif-convert` on Linux in 1.18; from `v1.19.0` every system decodes with `libheif-js` (about 9 MB unpacked, LGPL-3.0, listed in [THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md)) and the image has no `heif-convert` (see "To 1.19"). Not yet tried on macOS.
- The video transform's Hardware encoding option says "Linux only" in Settings, and on Windows and macOS (not yet tried on a Mac) always encodes in software. Nothing changes in how it encodes on Linux.
- Additive API: an entry of `health.tools` can carry `bundled` and `fetchable`; an item of `GET /api/jobs/{id}/strip` carries `skipped`, and each folder of `GET /api/jobs/{id}/files?view=tree`
  carries `skipped`, the number of its files that are skipped ([api.md](api.md), [openapi.yaml](openapi.yaml)).
- Releases are written to build a Linux arm64 image (`:<version>-arm64`) as well, and to publish it beside the Linux x64 image; `:<version>`, `:<sha8>` and `:latest` are the x64 image, exactly as before, so a box that pulls `:<version>` notices nothing. Only `main` (or a branch build that asks) builds the extra images. See [The two images](#the-two-images).
- Cameras. Everything the **Camera (PTP/MTP)** source (`ptp`, through `gphoto2`) does on Linux is unchanged; its code now sits on a camera core that two more transports share (a network
  camera, and a USB camera on Windows). Two things are new on a Linux install. A source type, **Network camera** (`ptpip`), is registered: it reads a camera by address over
  PTP/IP with a client written inside AIM and needs no program, it is not added to any install, and nothing runs until you add one under Settings, Sources
  ([operations.md](operations.md#network-cameras-ptpip)). And **Forget history** on a card of a Network camera keeps the camera's pairing key (a number the camera knows AIM by), so the camera does not ask to
  pair again; **Delete card** removes it. A card of any other source is cleared exactly as before. A camera address cannot be on both a Camera (PTP/MTP) and a Network camera that are enabled: Settings refuses the save. No stored setting is
  changed. Not yet tried on a real network camera.
- Smaller changes: the Files tab's pager and `#file-` link, the Tools hint and the "Unmount when done" help text, the Forget history and Delete card answer's number (one count with the Cards page), the POSIX SIGKILL rule ([operations.md](operations.md#how-a-tool-is-ended)) and the lock-debris sweep. A job's log says `1 file recognised ...` for one file. A Windows eject that
  does not answer reads "Windows did not finish ejecting this card in time. Try again in a moment." and blocks a second Unmount of that card for up to 30 seconds. With **Sidecars** on, an rclone
  destination leaves out a sidecar whose name a clip of the same job has taken (an info line says so; an essential sidecar takes the next `_n`), so rclone never writes two files of one job to one name. A script hook on Windows keeps
  five more variables and a `PATH` entry that is not an absolute path is never searched. `GET /api/rclone/remotes` can answer a 503 with rclone's own words, which Settings shows in place of "Internal error". The device helper's `wpd.files` reply has two more
  fields. **Delete card** on a network camera makes the camera a stranger again in the running worker (the next connection presents a new pairing number); **Forget history** still keeps the key. None of it needs a setting or a migration.
- A release of a sprint branch is the linux/amd64 image only; the arm64 image is built on `main`, or when a branch build ticks `BUILD_PLATFORMS`. The release build's start check requires a clean `docker stop -t 90` of the arm64 image (exit 0).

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

Every release of `main` builds two images of the same commit and version, the Linux x64 one and the Linux arm64 one, and a release of a sprint branch builds the linux/amd64 image only (a branch build can ask for the arm64 image, the Windows app and the two Linux AppImages with the build parameter `BUILD_PLATFORMS`). From `1.19.29` the CI publishes both to GitHub's container registry as `ghcr.io/hotdog-studio/aim`, in one multi-platform tag, and you can also build the image from the repository's `Dockerfile` (`docker build -t aim .`). The maintainer's CI keeps its own private registry as well, with tags of its own ([versioning.md](versioning.md)); you do not need it. On Windows, AIM runs natively ([Windows](#windows)); Docker on Windows is the Linux image, in Docker Desktop's Linux mode.

| Image | Pull it | Build it yourself | Status |
| --- | --- | --- | --- |
| Linux x64 (linux/amd64) | `docker pull ghcr.io/hotdog-studio/aim:<version>` (or `:latest`) | `docker build -t aim .` on an amd64 machine | In use |
| Linux arm64 (linux/arm64) | the same tag, which holds both | `docker build -t aim .` on an arm64 machine | Built and start-checked by the CI before it is published; little hands-on use so far |

- **One tag for both platforms.** `ghcr.io/hotdog-studio/aim:<version>` and `:latest` each list a linux/amd64 and a linux/arm64 image, and Docker pulls the one that matches your machine (`docker buildx imagetools inspect ghcr.io/hotdog-studio/aim:<version>` lists them). There is no minor-version tag such as `:1.19` and no tag per commit. The registry also shows `:<version>-amd64` and `:<version>-arm64`: they are the two images the combined tag is made from, left in place, and you should pull the combined tag. The first release published there is `1.19.29`; nothing is published for an earlier version, and a release of a sprint branch publishes nothing there.
- **The maintainer's private registry** has the tags its own hosts pull (`:<version>`, `:<sha8>` and `:latest` for the Linux x64 image, `:<version>-arm64` and `:latest-arm64` for the arm64 one); they are not for readers. The arm64 image carries no `:<sha8>` tag (the image's `org.opencontainers.image.revision` label holds the commit). A sprint branch's releases never move a `:latest` or a `:latest-arm64`.
- **The arm64 image** is the repository's `Dockerfile` built on an arm64 machine, so what it holds, and how it is run (`docker-compose.yml`, privileged, `/dev`), are what [What is in the image](#what-is-in-the-image) describes for x64.

### What the release does before it tags

A build that does platform work starts the arm64 image once and checks that it answers its health check and signs in, builds the Windows app and runs its install check on a Windows test machine, and builds the two AppImages and checks them ([The AppImage lanes](#the-appimage-lanes)), beside the tests. Only then is the git tag made, and then the images are pushed (to the maintainer's private registry, and for a release of `main` to GitHub's container registry too) and the release's files are archived and attached to the GitHub release: the Windows installer and zip, the two AppImages, the three update files the apps read, and a `SHA256SUMS` file ([versioning.md](versioning.md#the-github-release)). A platform that cannot build or whose check fails stops the release before the tag. The CI setting `AIM_PLATFORM_IMAGES` (`off`) is a kill switch that takes away all of the platform work when a build machine is down for days.

### The Windows app's lane

The Windows app is built by the same decision as the arm64 image's (`main`, or a branch build that asked with `BUILD_PLATFORMS`). It delivers `AIM-<version>-win-x64-setup.exe`, `AIM-<version>-win-x64.zip` and its update file `latest.yml` (the file the installed app reads to find a newer release). The lane runs the desktop app's smoke and the installer's install check ([testing.md](testing.md#the-desktop-app)); the install check also runs the app's own update, twice ([Updates](#updates-of-the-desktop-apps)): the installed app is started with a release feed on the test machine's own loopback address that offers the lane's installer as the next patch version, and once the update is ready one run quits the app and the other restarts it. The check shows that the update ran without a window, kept what the install chose (the tools left out, the desktop shortcut, the start entry), and that after a restart exactly one AIM came back and its page answers with the build's version. A lane that fails, or that leaves a process of the built app running, stops the release before the tag.

### The AppImage lanes

The two AppImages are built by the same decision again (`main`, or a branch build that asked with `BUILD_PLATFORMS`), each on a machine of its own architecture.

- **The x64 build.** The AppImage is built in a container of a build image made on Ubuntu 22.04, which is why it runs on that system and on newer ones ([The Linux desktop app](#the-linux-desktop-app)). The build checks the floor first: it reads every program and library inside the unpacked app and fails when one asks for more than glibc 2.35 or GCC 12's C++ library. Then it starts the AppImage twice in containers with no network: once with Chromium's sandbox on (under a seccomp profile that lets Chromium make the user namespace it needs) and once with it off (under Docker's own profile, where the launcher turns the sandbox off). The AppImage is copied out only when both runs passed.
- **The arm64 build.** The same script runs on the arm64 board, in a container of the arm64 build image. The board has no desktop and little memory, so the build starts the app once with the sandbox off, headless, to see that the window's page is served and the tray is made or reported absent, and does not run the whole smoke. The board's one disk holds the system, Docker's data and the workspace, so before the build the lane trims Docker's build cache to its most recently used 3 GB, the script removes the board's older build images (by tag; a change to the build image's inputs makes a new tag and nothing else removes the old one), and the build then refuses to start, with one line, when the disk has less than 10 GiB free for a build that has to make its build image, or less than 9 GiB free for one that finds it already there. The arm64 AppImage is built and checked to start on the board, and there has been no arm64 desktop test.
- **The "runs anywhere" check.** The programs inside the AppImage (AIM's Node, ffmpeg, rclone, restic, dnglab, Hugin, gphoto2 and Perl) are started in clean containers of Ubuntu 22.04 and 24.04, Debian 12 and 13, Fedora and Arch (x64), and of Ubuntu 22.04, Debian 12 and Fedora (arm64), so that a library a program needs and a clean system lacks is found before a release. Electron itself is not run there.
- **The Linux desktop check.** The x64 AppImage is started the way a person starts it, on a shared Linux test desktop with a signed-in session, a tray and a notification service, and a script checks what a person sees there: the first start, the menu entry, the tray, a second launch, Quit, the start entry and the sandbox line. Its last steps are the update round: the AppImage is told to update itself from a release feed on that machine's own loopback, replaces its file with the next version's name, restarts, and the menu entry and the start entry follow the new name. At its end the check removes the folders it made in the workspace: the downloads folder whenever nothing of the run is left alive, and its own folder after a run that passed every step. That desktop's system refuses the sandbox to an AppImage (it is Ubuntu 24.04), so every platform build checks the sandbox-off path there.
- **What none of it proves.** No lane has a Steam Deck, a card reader, a camera, or an arm64 desktop. [testing.md](testing.md#the-desktop-app) has the two sittings that cover them, by hand.


## The desktop app

The Windows desktop app (Windows 10 or 11, x64) is AIM with a window. A per-user installer, or a zip, puts on a PC that has nothing else AIM itself, its own Node, the programs its features start and a small Electron shell; the shell starts AIM, shows it in a window that is already signed in, keeps it running in the system tray when the window is closed, and stops it in order when you choose Quit. The Microsoft runtime files that Hugin and dnglab need are included ([Tools on Windows](#tools-on-windows)). The release-by-release account is in [CHANGELOG.md](../CHANGELOG.md).

**Linux has a desktop app of its own, an AppImage:** [The Linux desktop app](#the-linux-desktop-app) is its section, and this one is the Windows app's. There is no macOS app: a desktop shell on another system says "The AIM desktop app runs on Windows and Linux.", and a worker started with `AIM_DESKTOP=1` on macOS refuses to start with "The AIM desktop app runs on Windows and Linux. On this system, run the server image (docker)." (exit 1). Both desktop apps update themselves: [Updates of the desktop apps](#updates-of-the-desktop-apps). On a Linux server, or wherever you want the server without a window, run the server image ([First run](#first-run), [The two images](#the-two-images)).

**What is checked.** The installer and the zip are built for each release that does platform work, and an automated run starts the unpacked app on Windows, drives it, checks the installer and runs the app's update ([testing.md](testing.md#the-desktop-app)). Some behaviour below, such as the tray, notifications and other devices, has not yet been tried by hand on real hardware; where that matters, the section says so in one sentence. The installer, its pages included (the tools page, the desktop shortcut box and the status lines), has been tried by hand on a real Windows 11 PC. Both files are unsigned (see "The warning, and Smart App Control" below).

### What is in it

- **The shell**: Electron 45, in `resources\app.asar`. It owns the window and the life of the server and holds no AIM logic ([architecture.md](architecture.md#the-desktop-app)).
- **AIM's own Node** (`resources\aim\node\node.exe`, Node 24.22.3 from nodejs.org, with its `LICENSE`): the shell starts `node.exe start.mjs`, the same supervisor a native run uses. A fresh PC needs no Node, no `corepack` and no download.
- **The programs the features start**, `resources\aim\tools\win32-x64\`: ffmpeg, rclone, restic, dnglab and Hugin, as `tools:fetch` fetched them when the app was built ([Tools on Windows](#tools-on-windows)); ASC MHL is a test-only tool and is not in it. The installer lets you leave any of the five out ([Install](#install)); the installed app then holds the others and a record of what was left out. `resources\aim\helper\aim-helper.exe` (the [Windows helper](#the-windows-helper)) is there too. The Immich CLI is inside the worker and HEIC photos are decoded by AIM itself.
- `resources\THIRD-PARTY-NOTICES.md` and `resources\LICENSE.txt` (AIM's MIT licence), and Electron's own licence files beside `AIM.exe`. Each program's licence text is in its own folder under `resources\aim\tools\win32-x64\` (ffmpeg, rclone, restic, dnglab and Hugin; ffmpeg's and Hugin's folders hold two each), and the notices file names each file in its "Licence text in the app" column.
- It writes nothing into its own folder while it runs (the web server is told not to keep its page cache there, `isrFlushToDisk: false`): everything it writes is in the data folder below.
- **Its fuses** (Electron's switches in `AIM.exe`, set by the packager): `AIM.exe` does not run as plain Node for `ELECTRON_RUN_AS_NODE`, ignores `NODE_OPTIONS` and `--inspect`, loads its code only from `resources\app.asar` and checks that archive's hash. `GrantFileProtocolExtraPrivileges` is off. The shell's two own pages (the starting page and the failed page) are `file:` pages, and they are unpacked beside the archive (`resources\app.asar.unpacked\static`), so they lie outside the archive's hash check; what that allows is bounded and is said in [architecture.md](architecture.md#the-packagers-fuses). `AIM.exe --quit` under `ELECTRON_RUN_AS_NODE=1` and a `NODE_OPTIONS` that names a missing file exits 0 at once with no output.

### Install

**Where the files are.** A release that did platform work (the build parameter `BUILD_PLATFORMS`, [The Windows app's lane](#the-windows-apps-lane)) has, among the CI build's archived files, the folder `aim-desktop/` with `AIM-<version>-win-x64-setup.exe` (the installer), `AIM-<version>-win-x64.zip` (the same app as a folder, unzipped), the two AppImages, the three update files and `SHA256SUMS` (the SHA-256 of each of the seven other files). Check a download with `Get-FileHash <file>` against that file. The same files are also attached to the public GitHub release of the tag, "AIM <version>" ([versioning.md](versioning.md#the-github-release)), for a release of `main`; a sprint branch's release has none. A release made by a plain build has no installer.

**The installer** is a short wizard. It installs for the signed-in user only and asks for no administrator rights, and it has no folder to choose: the app goes in `%LOCALAPPDATA%\Programs\AIM`. It adds a Start menu entry `AIM` and an entry in Windows' installed apps with the publisher Thomas Southcott, and makes a desktop shortcut only if you tick it (below). The window is titled `AIM Setup`, in English only. The installer does not check its own file for damage before it starts, so a damaged download fails while it unpacks, not with an "installer is damaged" message; download it again. There is no welcome, licence, folder or install-mode page; an `/allusers` on the command line is refused with "AIM installs for the signed-in user only. Run the installer without /allusers." and exit code 1; no page and no step asks for administrator rights.

  1. **Choose what AIM installs** ("AIM and every program it installs are listed here."). Ten lines. Four are ticked and greyed and always installed: **AIM** (the app, with Electron), **Node.js** (the program that runs AIM's server), **ExifTool** (reads and writes photo and video metadata) and **Visual C++ Runtime** (Microsoft's, needed by the web's password module, Hugin and dnglab). Five are optional and ticked: **ffmpeg** (with ffprobe: video thumbnails and the video and timelapse transforms), **rclone** (the rclone exporter and source, and restic repositories reached through it), **restic** (the restic exporter), **dnglab** (the DNG transform) and **Hugin** (the HDR, focus-stack and panorama transforms). The tenth, **Desktop shortcut**, puts an **AIM** shortcut on your desktop: unticked on a first install, ticked on an upgrade when the shortcut is there (untick it to remove the shortcut); an upgrade keeps it and uninstalling removes it. Pointing at a line, with the mouse or the keyboard, shows in the description box its version, what AIM uses it for (for an optional tool, what stops without it), its licence and who built it (for example `ffmpeg 9.0.2 (ffmpeg, ffprobe)`, GPL-3.0, "Built by gyan.dev (a third party)"); a label under "Space required" follows the boxes. The page's text says the licences in full are in `resources\THIRD-PARTY-NOTICES.md` in the install folder, which [THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md) is. The same facts, from the same sources, are in that file's desktop table. Buttons: Install, Cancel, Back (disabled).
  2. **Installing**, a progress bar, and above it a line that says what the installer is doing: "AIM is being closed…" when AIM is running, "Removing the old version…" on an upgrade, "Installing AIM…", then "Installing ffmpeg…", "Installing rclone…" and so on for each tool you kept ticked, then "Creating shortcuts…". The bar can start again from the left when the installer moves to the next tool.
  3. **Finish**, "Completing AIM Setup", with two boxes: **Run AIM** (always ticked) and **Start when I sign in** (unticked on a new install; on an install over an older one ticked when AIM's start entry is there and enabled, so leaving the box as it starts keeps what you had). On Finish the entry is written or removed **before** AIM starts, exactly as the tray's switch writes it ([Start when I sign in](#start-when-i-sign-in)); an entry that you switched off in Task Manager is left alone. The window's close box is greyed there so that Finish is the way out.
- **On every install the components page shows, an upgrade included**, because the tools can change between versions. An install over an older one starts from the choice you have: ticked except what the old install left out. An old install with no record (or the zip) starts with everything ticked.
- **Leaving a tool out.** After the files are written the installer removes the folder of each unticked tool and writes the record `left-out-at-install.txt` in `resources\aim\tools\win32-x64\` of the install folder ([architecture.md](architecture.md#a-tool-left-out-at-install)). AIM then shows the features of that tool as unavailable, "left out when AIM was installed", and nothing else changes ([operations.md](operations.md#the-tools-report)). Each tool is an archive of its own inside the installer, and an unticked tool is never unpacked. A tool that fails to unpack is named in a message and recorded as left out, so AIM shows it as unavailable. If the record cannot be written the installer says so, removes nothing and keeps every tool.
- **Adding a left-out tool later.** Run the installer again (the current one or a newer one, over the installed app; AIM is asked to quit as for any upgrade) and tick the tool on the components page: the tool is back at the end of the install and its features work. Or put the program in AIM's tools folder (`%LOCALAPPDATA%\AIM\config\tools`) or on `PATH` yourself: AIM prefers your copy and reads the tool as found. Unticking a tool in the installer later removes it the same way.
- **A silent install (`/S`)** shows no page: a new install installs everything; an install over an older one keeps the choice it had; and it never changes the start entry.
- **Removing it** is Windows' Settings, Installed apps (or the uninstaller), which shows its own pages (welcome, progress, finish); it leaves your data and removes the start entry only on a real uninstall ([Uninstall](#uninstall)).

**The zip.** Unzip it to any folder you can write to (not Program Files) and run `AIM.exe` in it. There is no Start menu entry and no uninstall entry; to remove it, close AIM and delete the folder. A zip copy and an installed copy used by one Windows account share that account's data folder, so run only one of them at a time (a second launch shows the first window, below).

**The warning, and Smart App Control.** The installer and `AIM.exe` are **not signed** with a certificate. Windows therefore shows its "Windows protected your PC" window for an unsigned program it has not seen before: choose **More info**, then **Run anyway** (two clicks). **Where Windows 11's Smart App Control is on, that way does not exist**: Smart App Control blocks an unsigned program outright, with no button past it, and the app cannot run on that PC. Nothing in AIM works around it. (Windows Security, App & browser control, says whether it is on.)

**What starts.** A window titled AIM, no menu bar, with the page "Starting AIM…" and the line "The first start takes a little longer: AIM is preparing its database." When AIM answers, the window loads it, already signed in. The first start has up to 180 seconds before the app calls it failed. A tray icon is in the notification area as well ([The tray](#the-tray-and-closing-the-window)).

### The folders

| What | Where |
| --- | --- |
| The app | `%LOCALAPPDATA%\Programs\AIM` (installer), or the folder the zip was unzipped to. Never written at run time. |
| The app's data | `%LOCALAPPDATA%\AIM` (local, not roaming: a database must not follow a roaming profile) |
| AIM's config folder: the database, the settings, the worker token, the lock, thumbnails (`thumbs\by-checksum`, and `thumbs\tmp` while they are made), work files, `plugins\`, `scripts\`, `tools\` | `%LOCALAPPDATA%\AIM\config` |
| The app's own settings | `%LOCALAPPDATA%\AIM\desktop.json` (`webPort` and `workerPort`, and the switches `startAtSignIn` (off), `showWindowAtSignIn` (off), `openOnCard` (on), `keepAwake` (on: [Keep the computer awake during imports](#keep-the-computer-awake-during-imports)), `otherDevices` (off), `trayHintShown` (off) and `autoUpdate` (on: [Updates of the desktop apps](#updates-of-the-desktop-apps)); the file is made the first time there is something to remember, and when it is absent the pair is 8000 and 8001 and the switches are as in brackets) |
| The log | `%LOCALAPPDATA%\AIM\logs\aim.log` (rotated at the start of AIM over 5 MiB; `aim.log.1` to `aim.log.3` are the old ones) |
| The app's own log | `%LOCALAPPDATA%\AIM\logs\shell.log` (what the shell did and why, one line each with a timestamp: a leftover AIM it ended, a tray that could not be made, a settings write that failed, a start entry the system refused; at 256 KiB it becomes `shell.log.old`, one generation; an installed Windows program writes its standard error nowhere, so these lines have no other place). The tray's **Open the log folder** opens the folder that holds both |
| The window's own storage (its theme, the upload identity, kept folders) | `%LOCALAPPDATA%\AIM\window` |
| The default import folder | `Pictures\AIM` in your user folder |

`%LOCALAPPDATA%` is where Windows says it is; when the variable is missing the app uses `%USERPROFILE%\AppData\Local`. AIM makes the config folder private (only your account, SYSTEM and Administrators) when it creates it, as in [Folders and their privacy](#folders-and-their-privacy).

**Any folder may be used.** The app has no allowed-folders list: a destination's root, a drop folder and the rest can be any folder on any drive that your account can use, and a network share is typed. The config folder is the one folder that is never offered or allowed ([The desktop switches](#the-desktop-switches)).

**The OneDrive rule.** Windows' folder backup moves Pictures into OneDrive on many PCs. Raw files and video there would upload, fill the quota and be replaced by online-only placeholders that AIM then downloads again whenever it re-reads a file. So when your Pictures folder is inside a OneDrive folder (the folder one of `OneDrive`, `OneDriveConsumer` or `OneDriveCommercial` names, or any folder under it) the default import folder is **`AIM` directly in your user folder**, `C:\Users\<you>\AIM`, and not `Pictures\AIM`. The app tells you why: under the **Root** field of a Folder or Media server destination in Settings it shows

> Your Pictures folder is inside OneDrive, so the default import folder is the AIM folder in your user folder instead: OneDrive would upload your raw photos and video and replace them with online-only placeholders. You can still choose a OneDrive folder yourself.

You can still choose a folder in OneDrive by hand. The default import folder is created at the first start, and it is the folder a new Folder destination starts with; a destination that already exists keeps its root. Only those two destination types show the note: a Manifest destination's own **Folder** field starts with the same default and shows no note.

### The window and the sign-in

- **The window is signed in by itself.** At each start the app makes a random secret, gives it to the web server and adds it to every request the window sends to AIM's own address, and to nothing else. The pages `/login` and `/setup` send the window on to the app, and the top bar shows no user name and no Sign out. The secret lives for one start and is never in a page; before the app sends it anywhere it asks the server to prove that it holds it, so a program that took AIM's port gets neither the secret nor the window ([architecture.md](architecture.md#the-secret-step-by-step), [api.md](api.md#the-desktop-apps-window)).
- **A browser on the same PC signs in with a password.** AIM answers at `http://127.0.0.1:8000` (the port is in [Ports](#ports)). The password is set in the app, not in a browser: **Settings, Account** shows **Browser sign-in** with a user name, a password of at least 8 characters, a confirmation and **Create browser sign-in**. Until it is made, the setup page is closed to browsers (it would let any program on the PC claim AIM), and a browser that asks for it is told "Set a password in the AIM app: Settings, Account". Once it exists, the same place says "Browser sign-in is set up for <name>. This window needs no password." and offers two actions for the browser sign-in: **Change browser password** (a new password of at least 8 characters and its confirmation; the window asks for no old password, so a forgotten one is reset here) and **Sign out all browsers** (it asks first, "Sign out every browser? This window stays signed in.", then says "Every browser is signed out"; it ends every browser session, whoever's, and not the window's, which has none). Changing the password does not sign a browser out: use Sign out all browsers for that. Both are the window's alone: a browser still changes its password with the old one (Settings, Account). The password changed is the browser sign-in user's, the first user's; when the environment's `AIM_USERNAME` names that user, the section warns that the environment resets that password at each start. **The two variables are the fallback**, for a PC where the window cannot be used: the variables `AIM_USERNAME` and `AIM_PASSWORD` do pass through to AIM unchanged (the app sets neither), and AIM creates that user, or resets its password to `AIM_PASSWORD` (8 characters or more), at each start ([operations.md](operations.md#login-and-sessions)): set both for your Windows user, close the app and start it again, and sign in from a browser with them; a password changed in the browser for that user is reset at the next start again. Setting them through Windows' own dialog has not been tried.
- **Only this PC, unless you switch on other devices.** The server listens on `127.0.0.1` only, so no other device reaches it. Settings, Desktop app, Other devices has a switch that lets other devices in through a forwarder ([Other devices](#other-devices)); setting `HOSTNAME` yourself changes nothing, because the app sets it.
- **No menu bar and no developer tools; a right-click menu.** The app has no menu bar, and F5, Ctrl+R and Ctrl+Shift+I do nothing. A right-click (or the menu key) in the window opens a native menu of ten words and no more, by what is under the pointer: **in a field** Undo, Cut, Copy, Paste and Select all, each grey when the field cannot do it (Cut and Copy never in a password field); **on selected text** Copy; **on a link** Copy link (http and https only), and Open in browser for a link out of AIM; **on the page** (no field, selection or link) Back, Forward and Reload. A link with selected text gets the link's group, a line, then Copy. A menu that would be empty is not shown. Back and Forward are offered only where the next page is AIM's own (never the Starting or Stopping page, never another site), so Back is grey straight after a start. Reload is the page's own reload: it uses none of the "lost page" count, but if the reload cannot load the page the shell counts that as a lost page like any other. Open in browser shares the three-a-minute limit below with clicked links, and Copy link and Open in browser are judged again at the click (after a stop begins they do nothing); a link the system cannot open is one plain line in the log, without the address. The menu appears only on a page of AIM's own address that is still trusted. On the Starting, Stopping and failed pages the only item is Copy for selected text (the log on the failed page). There is no developer tools, new window, Save as, search, share or spelling item, and the window's permission rules are unchanged (Paste goes through the window's own edit command, not the page's clipboard permission). Where the menu key puts the menu and Paste from the real clipboard have not been tried by hand. A link to another site (a click, a form posted elsewhere, a new window) opens in your own browser, at most three a minute; nothing else leaves the window's own address, and a frame inside the page that goes elsewhere is refused and opens nothing.
- **A file the page saves goes where you choose.** A download from AIM's own address, such as a settings file ([Copying a set-up to another AIM](operations.md#copying-a-set-up-to-another-aim)), opens the system's Save dialog on the file's own name in your Downloads folder; a download from any other address is cancelled. Where a file of that name is already there, the dialog asks before it replaces it: Windows' own dialog always does, and on Linux the app asks for the question too.
- **The top bar stays at the top when the page scrolls.** The row with the page links is fixed at the top of the window; the theme row scrolls away. Pages that jump to a heading, a form field or a row (a link to a job, a keyboard Tab) keep the target below the bar: the page reserves the bar's measured height plus 8 pixels (3.5 rem until it is measured), and the controls in the bar are not hidden under it. It has been checked in Chromium and in the app's Electron only, not in Firefox or Safari, and not with Windows' forced colours or 200 % text zoom. The page sets its colour scheme on itself, so with System picked the window's scroll bar follows the theme.

### Choose… in Settings

Every folder field in Settings has a **Choose…** button in the app. It opens Windows' own folder dialog at the field's current value and puts the folder you pick in the field; you can still type, and cancelling changes nothing. The LUT field of the video transform has one too, for a file, and its dialog lists `*.cube`. The web's own Browse list is not shown in the app. **Choose… starts in the field's folder only when that is a plain local path** (a drive letter and a folder): it does not start in a network folder (`\\nas\share`), at a URL or at a relative path, and opens where Windows puts it instead, from where you can still choose a network folder. restic's repository is a folder field that also takes an address (`s3:`, `rest:`, ...), which you type. If a dialog cannot open, the field says so ("AIM could not open the folder dialog. Type the folder instead.") and keeps its value. The LUT field is a plain text input in a browser ([plugins.md](plugins.md)).

### The tray, and closing the window

- **Closing the window hides it, and AIM keeps running.** An import goes on, and a card or camera plugged in is still imported. The first time a close hides the window AIM says so in a notification titled **AIM is still running**: "AIM stays in the tray so imports keep going. To stop it, choose Quit AIM from the tray icon's menu." It is shown once (`trayHintShown` in `desktop.json` remembers; a settings file that cannot be read shows it once for that run and writes nothing). From the installer it is a Windows notification; from the zip, which has no Start menu entry, Windows would not show one for AIM, so it is the tray icon's own balloon. A close hides the window only while AIM starts or runs and only when the system gave AIM a tray icon: with no tray every close stops AIM. While AIM is stopping the close is refused. If AIM stops by itself while the window is hidden, the window comes back showing the page "AIM has stopped" with the log's last lines.
- **The icon** has the tooltip `AIM`. On Windows it is in the notification area, perhaps behind the `^` arrow; a left click shows the window and a right click shows the menu. While a notification is unread the icon is AIM's dot picture, the same one the browser tab gets, and it goes back to the plain icon when you have read them all or AIM stops.
- **The menu**, in this order: **Open AIM** (shows the window, restored if it was minimised); a grey status line; a line; **Start when I sign in**, **Show the window at sign-in** (greyed while the first is off) and **Open when a card is plugged in** (check marks); **Other devices…** (opens AIM's Settings at its "Other devices" section, inside the pane "Desktop app": the item opens `/settings#desktop-app`); **Open the log folder** (`%LOCALAPPDATA%\AIM\logs` in the file manager); **Check for updates** (greyed while a check runs, an update downloads, is being got ready or is ready: [Updates of the desktop apps](#updates-of-the-desktop-apps)); a line; the update item, only while there is something to do about an update (**Restart to update to AIM <version>** when one is ready, **Update to AIM <version>** when one is on offer and the install is allowed, **Get AIM <version>** where only the release's page can be opened: the zip, or an AppImage that cannot replace its own file); **Quit AIM**. The status line reads `Starting…`, `Idle`, `Importing 41 of 120` (one import running), `2 imports running`, `Stopping…` (and `Finishing a file…` or `Finishing N files…` while a stop finishes its file), `AIM could not start` or `AIM has stopped`. The three check marks are the settings `startAtSignIn`, `showWindowAtSignIn` and `openOnCard` of `desktop.json`; they show what is stored, and a click that cannot be saved leaves the mark as it was. The window's Settings mirrors the menu in the pane "Desktop app" ([Start when I sign in](#start-when-i-sign-in)); a change in either place reaches the other (the pane is told by a push, and reads again when the window is focused). **Open AIM** and **Quit AIM** are actions of the tray and are not in the pane.
- **Quit AIM** with nothing running shows the window with "Stopping AIM…" until AIM has stopped, then the app goes. **While an import runs** (the status line shows one) it asks first: the message is **An import is running**, the buttons **Quit AIM** and **Cancel** (Cancel is the default and what Escape gives): "Quitting first finishes the file AIM is copying now, however long that takes, and then ends the import, which is recorded as failed (interrupted). The files already copied stay copied. The next time AIM starts, a card or camera that is still plugged in imports again if automatic import is on, and skips the files already imported; otherwise start the import yourself. While AIM finishes the file, its window offers Quit now, which stops at once." Cancel changes nothing, and the window is hidden again if it was hidden. A question that cannot be shown counts as Cancel once, and the next Quit asks nothing, so a person can always quit. Whether an import runs is what the page last told the app: while the page's event stream is down (the PC slept, the worker restarted) the app keeps the last text, so a Quit may ask a question that is no longer true or not ask one that is.
- **The Stopping window while a file is finished.** The app writes a `stop` line to the supervisor, which waits for the file in flight, with no time limit while an exporter is sending it; with no file in flight for 30 seconds the worker ends the stop itself ([operations.md](operations.md#what-an-orderly-stop-does-with-the-file-in-flight)). The window says "AIM is stopping. A file that is being copied is finished first, however long that takes, so that no file is lost. This window closes by itself." As soon as the worker reports a file it adds a line, "Finishing BIG_0001.MOV (3.2 GB of 8 GB)" (with several files "Finishing 3 files. The one with most left is …", with no size known "3.2 GB done"; a name over 80 characters is cut in the middle and keeps its ending), and a button **Quit now** with its cost beside it: "Stops AIM at once. The file being copied is not finished: AIM removes the half copy and copies the file again next time." One press writes `stop now` to the supervisor; the window then says "Stopping now. This window closes by itself." Only the shell's own Stopping page can press the button; a web page gets no new power. The progress line is not a live region: a separate status line names the file and the count when they change, never the sizes, so a screen reader does not read twice a second. After the file lands the window and the tray keep the last numbers for the few seconds until AIM ends (the worker sends no line when no file is in flight), and the button is still right then. The app never ends AIM by force, except that a supervisor that has said nothing for 50 seconds (counted from the stop or from its last `finishing` line) is ended through its handle ([The stop's timing](#the-stops-timing)), and it exits only when the supervisor has. The window's close button does nothing during the stop; the window can be minimised.
- **A second launch** (the Start menu again, a double click on `AIM.exe`) shows the first window, restored if it was minimised or hidden, and starts nothing. **A launch made while the AIM that held the lock is still ending** (killed or crashed, or showing "Stopping AIM…") **waits for it:** the running AIM answers a launch within 3 seconds by writing a small file (`launch-acks/<id>` in AIM's data folder) and an AIM that is ending answers nothing, so the launch shows a box **AIM is still closing** (button **Cancel**), asks for the lock again every half second and starts by itself when it is free, for up to 90 seconds, then shows "AIM could not start: a previous AIM did not finish closing within 90 seconds. Wait a moment, then start AIM again." and ends ([To 1.19.x](#to-119x)). **A launch made while AIM is finishing a file in a stop does not wait and starts no second AIM:** the stopping AIM answers it (the same small file), raises its Stopping window once for that launch, and the launch ends by itself with no box. The old AIM then ends and **no AIM is running**: start it again. **With nothing in flight** (the stop is quick, or has not yet reported a file) the launch waits for the old AIM and starts; one made before the first report is answered at its next ask, once a file is reported. A launch after a killed or crashed AIM waits as above. **`AIM.exe --hidden`** starts AIM with no window (it is what start at sign-in runs; a second `--hidden` launch while AIM runs does nothing, and none raises the Stopping window). `--quit` wins over `--hidden`.
- **`AIM.exe --quit`** asks a running AIM to quit in order, without the question, and waits for it ([The stop's timing](#the-stops-timing)). It starts nothing and cannot end the other one. It is what the installer uses. It waits as long as the running AIM says it is finishing a file, and 90 seconds otherwise; `--quit --bounded` always gives up after about 90 seconds (the silent installer's) and raises no window. A plain `--quit` brings the Stopping window forward once per stop, when a file is being finished; Windows may only flash the taskbar button while the installer holds the foreground.
- **Shut-down and sign-out do not give an orderly stop during a copy (a known limit).** The app is built to hold Windows' shut-down back while AIM stops (its `query-session-end` and `session-end` events ask the stop), but **a shut-down with an import running was tried on a real PC, and it did not happen**: the copy was cut, the log has no stop line, the job stayed `running` and a `.part` file stayed in the destination, and the original on the card (here, a drop folder) was safe. Windows logged the shut-down and, a fraction of a second later, "AIM.exe attempted to veto the shutdown"; the copy had stopped about 0.1 s before that event was logged, and AIM was gone about 0.15 s after it. The likely cause, not proven, is that Windows ends AIM's `node.exe` processes itself (Node gets no shut-down event on Windows) before the stop reaches them. The next start does what it does after a crash: the job is marked `failed (interrupted)`, the `.part` is swept and the card imports again, with the files already done skipped ([operations.md](operations.md#start-up)); the cost is one file copied again. **Quit AIM before you shut down or sign out while an import runs.** What the app does with no import running (it quits when AIM has stopped, and a shut-down that is then cancelled leaves AIM closed) has not yet been tried.

### The stop's timing

- **An early close does not wait.** A stop that reaches the supervisor before the worker has written its token asks the worker again every 200 ms for up to 10 seconds, then ends the worker through the handle the supervisor holds. A job queued in those moments is recovered as interrupted at the next start, as after a crash.
- **A start right after a killed or crashed AIM waits for the old run.** If the app is ended outright (Task Manager, a crash) its supervisor stops AIM in order; the file in flight gets 30 seconds from the end of the supervisor's pipe, then the stop is Quit now, and the supervisor's kill delay and bound count from the pipe's end: **the whole stop is over within 43 seconds, inside the 60 seconds the next start waits**. A new start in that time finds the settings folder still locked. The starting page then says: "Another run of AIM is still using this settings folder, most likely the previous run, still stopping. AIM waits up to a minute and starts by itself when the folder is free." and the app's output gets `aim: another run of AIM still uses the config folder (most likely the previous run, still stopping): waiting for the folder to be free`, then `aim: the config folder is free (waited N ms); starting`. The wait looks at `aim.lock` every 250 ms for at most 60 seconds, keeps the saved ports (a first start that had stepped around the old web's port is undone), and starts again by itself; after 60 seconds with the folder still locked, or when the window cannot begin the start again, it is the page "AIM is already running on this config folder…" ([When it does not start](#when-it-does-not-start)); a Quit during the wait quits the app with no page (a close of the window only hides it, and the wait goes on). The sentence is true whoever holds the folder (a console run of `node start.mjs`, another install on the same folder): the wait does not tell them apart. After the web is healthy the app also waits until the start's own worker holds the settings folder (the lock names another token than before the start), up to 60 seconds, before it gives the proof and loads the page: a start that is refused at that point is the same wait for the previous run, with the same sentence, and a second refusal in one run is waited for too (one 60 second budget, at most three waits). **Every lock the app reads (this wait, the wait for the previous run, `AIM.exe --quit`, the port check) is the config folder the worker really uses**: the app's own `AIM_CONFIG_DIR` when it is set and not blank, else `%LOCALAPPDATA%\AIM\config`. A launch made while Windows is still ending the killed `AIM.exe`, which still holds Electron's single-instance lock, first shows the box **AIM is still closing** and waits for that lock (up to 90 seconds), and goes through the wait above only if the settings folder is still locked when it has the lock ([To 1.19.x](#to-119x)).
- **`AIM.exe --quit` and the installer wait for the server and the install folder.** It answers 0 only when the app's own lock is free, no live AIM holds the config folder's lock, and no program runs from the install's `resources\aim` folder (the supervisor, the worker, the web server, the door, the helper and the tools run from there), within 90 seconds; otherwise it answers 1. **Those 90 seconds start again each time the stopping AIM says it is finishing a file**: a stopping AIM keeps an empty file, `finishing-mark`, in its user-data folder, touched at most every 2 seconds while a file is reported and removed at the end and at the next start, and plain `--quit` waits as long as the mark is under 15 seconds old (a mark dated more than 2 seconds in the future counts as old), so it gives up 90 seconds after the last sign. `AIM.exe --quit --bounded` never looks at the mark. `--quit` also brings the stopping window to the front, once for each stop, when a file is being finished (never with `--bounded`). The lock is judged with the worker's own evidence (a stale `aim.lock` whose process id another program has taken is free; one that is unreadable or damaged counts as held). The listing of programs is Windows PowerShell's `Get-WmiObject Win32_Process` with a 10 second bound, and **a listing that fails, is blocked or is empty counts as "a program runs"**: the installer's "AIM did not close" box (below) also appears when PowerShell or WMI cannot list processes, or when `aim.lock` is damaged (start AIM once, or delete the file with AIM stopped). With nothing running it takes about 2.3 s.
- **The app's own bound.** A supervisor that has not exited 50 seconds after its last sign of life (its own 43 seconds and 7 more; the stop itself and each `finishing` line count as a sign, and Quit now restarts the count) is ended through its handle. The app's output says `aim: the supervisor had not exited 50000 ms after its last sign of life (its own bound is 43000 ms): ending it by its handle ...`.
- **If the app is ended outright** (Task Manager, a crash), the pipe it holds to the supervisor closes and the supervisor stops AIM in order by itself: it logs `start: stop: stdin closed: the parent is gone`, lets a running import finish its file (it gives it 30 seconds) and logs `start: stopped, exit 0` (the app starts the supervisor as a detached process on Windows so that the end of the app does not end it in the middle of that stop, `apps/desktop/src/server.ts`; a supervisor that cannot finish ends itself 43 seconds after the stop began, or after the worker's last report of a file in flight, `scripts/start.mjs`). The next start finds the job already ended as failed by that stop.

### Start when I sign in

The switch is the tray menu's **Start when I sign in** (and the `startAtSignIn` setting); it is off by default. Settings has the same switch, in the pane **Desktop app** (first on the page, only in the app's window), with the same name, in step with the tray's check mark and with Task Manager's own switch: a change in the tray reaches the open pane at once (the shell pushes it), a switch turned off in Task Manager shows off when the window is focused or Settings is opened (the shell asks the real entry), and the window's switch changes the entry before it answers. If Windows or a policy refuses the entry, the sentence "Windows did not let AIM change its start-up entry, so the switch shows what Windows has. Check Settings, Apps, Startup, and try again." appears under the switch and the switch shows what Windows has; the real error is in `shell.log`. The installer's Finish page has the same switch ([Install](#install)).

- **Show the window at sign-in** is the second switch, in the pane and in the tray right below the first, greyed while the first is off (the pane says `Available while "Start when I sign in" is on.`). Off (the default): a start at sign-in goes straight to the tray as below. On: the window is shown (restored, shown and focused, once per run, right after the settings are read, so nothing flashes) and, because it is focused, it may take the keyboard from what you were typing at sign-in. It matters only while **Start when I sign in** is on: a hand-made `AIM.exe --hidden` with the first switch off stays in the tray. The start entry itself is `AIM.exe --hidden`; AIM decides at start. A second launch with `--hidden` still shows nothing.

- **How AIM reads the entry.** The state of the entry is Electron's own answer (`app.getLoginItemSettings`, `openAtLogin`): the `Run` value named after AIM's application id is exactly the command line Electron writes for this program and `--hidden`. An entry the installer's Finish page wrote reads as on, nothing is written at the start, its approval stays as the installer wrote it, and the first start stores `startAtSignIn: true` in `desktop.json`. An entry **for this program** that is not the one AIM writes (no `--hidden`, other arguments, other quoting or case, which only a hand edit makes) is replaced once at a start, and the read-back must show the one AIM writes. An entry that you switched off in Task Manager reads as off and is left as you made it. **An entry for ANOTHER program under AIM's name** (an older install, a zip that was moved) is not listed by Electron, which lists only the entries for the program it is asked about, so the switch reads off, nothing is written and the setting is stored as off; the old entry stays until you turn the switch on (written over, by name) or on and then off (deleted, by name).

- **On** adds a start entry for your Windows account only (no administrator rights): a value under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, named after AIM's application id, that runs `AIM.exe --hidden`. Its approval is under `...\Explorer\StartupApproved\Run` (what Task Manager's Startup apps shows and switches), and **who writes it depends on who turned the entry on:** the installer's Finish page writes it, twelve bytes `02 00 ... 00` (enabled); the app, turning the switch on through Electron, writes the `Run` value and Electron deletes the approval (no approval counts as enabled). The next time you sign in, Windows starts AIM and AIM goes straight to the tray icon with no window; click the icon, or choose Open AIM, to open it. No hint is shown for a hidden start.
- **Windows' own switch wins.** The entry is listed in Task Manager under Startup apps and in Settings, Apps, Startup. If you switch it off there, AIM reads that at its next start, shows its own switch as off and does not turn it back on by itself; switching it on again in AIM does. If Windows keeps the entry from being written (a policy, a virus scanner) the switch goes back to off and the log says why.
- **An upgrade** keeps the entry as it was (on, off, or switched off in Task Manager). **An uninstall** removes it (both values). **A zip** moved to another folder: the entry still names the old place. AIM does not see it (Electron lists only the entries for the program it is asked about), so **the switch reads off at the next start, nothing is replaced and the old entry stays**; turning the switch on writes the entry for the new place over the old one (by name), turning it on and then off deletes it. Until then a sign-in starts nothing (the old folder is empty) or the old copy; delete the zip's folder without switching the switch off and a dead entry is left (Windows ignores it).
- A run of the app from a clone (`electron .`) never writes an entry: the switch is stored and one log line says why.
- Not yet tried by hand on a real PC: a sign-in starting AIM hidden with the icon present, the entry in Task Manager, the Settings pane, the tray and Task Manager staying in step, and the uninstaller removing both values.

### Notifications, and "Open when a card is plugged in"

- **Notifications.** While AIM's window is hidden, minimised or not the window in front, AIM shows the notices it records on its Notifications page (an import finished or failed, a card needs attention) as a Windows notification. Clicking one brings the window to the front at that notice's page (the job, or the Cards page) and marks that one entry read: the bell, the tab's dot and the tray's dot follow. The click opens the page with `aim_read=<id>` in the address; the page, inside the app's window only, marks the entry and takes the word out. A notification left over from an earlier run of AIM cannot name its entry, so its entry may stay unread. Opening the Notifications page reads what the page lists, in the app only while the window is in front and has the focus ([operations.md](operations.md#the-notifications-page)). While the window is in front and focused nothing is shown, since AIM's own pop-up is on the page. At most five a minute and one per notice are shown; the rest are on the Notifications page, and the tray icon shows they are unread. An installed AIM shows a notification; a zip (no Start menu entry) shows the tray icon's balloon, which behaves the same when clicked. The text is the entry's own, cut at 200 characters for the title and 1000 for the body; a link that is not a page of AIM opens the Notifications page.
- **Open when a card is plugged in** (the tray's check mark, on by default). When AIM has taken a card, a camera or a phone as something to import (the card is waiting, importing or done), the window comes to the front, restored if minimised, as Open AIM does, and stays on the page it was on; at most once in five seconds. It does not open for a stick that is no camera card, a device you told AIM to ignore, one AIM could not read, a drop folder, an upload or a network source. A network camera AIM finds by its address does open it. **The limit:** a card that was in when AIM started, that came while the page's event stream was down (the PC slept, the worker restarted), or that a pushed state listed before its own first notice, is taken as already there and opens nothing. Windows may refuse to bring a window forward for a program in the background; the AIM button on the taskbar then flashes instead (not yet seen).
- The page keeps its event stream alive in a hidden window (background throttling is off for the window), which is why a hidden AIM still hears a card. The cost is that a hidden window keeps painting and its page believes it is visible.

### Keep the computer awake during imports

**Settings, Desktop app, Keep the computer awake during imports** (`keepAwake` in `desktop.json`; on by default, on Windows and on Linux; there is no tray item for it). Its hint under the switch reads "The screen may still turn off."

- **What it holds off.** While an import runs, AIM asks the system not to go to sleep on its own idle timer, so that a long import of a card or camera does not stop because nobody touched the computer. It is held while an import runs, of any source, also with the window closed to the tray (the same import that the tray's status line shows and the Quit question asks about), and it is let go when no import runs, when you turn the switch off (at once, also in the middle of an import), and when AIM stops or quits. On Windows AIM asks Windows not to sleep; on Linux it is the desktop's inhibit call over D-Bus. Only the computer's sleep is held off, never the display's.
- **What it does not.** It does not keep the screen on: the screen may dim and turn off, as the system's settings say. It does not stop a sleep that you ask for (closing the lid, the power button, Sleep in a menu). A queued job on its own, a card that is waiting and an open job page hold nothing.
- **The log.** `shell.log` says `keep awake: on while an import runs` and `keep awake: off`; a request the system refuses is one line (`keep awake: the system refused the request (<reason>)`) and the import goes on.

### Other devices

**Settings, Desktop app, Other devices** (it keeps its anchor `#other-devices`) has the switch **Let other devices open AIM**, off by default (the tray's **Other devices…** opens Settings at the pane). The browser sign-in it needs is made in Settings, Account. It lets a phone or another PC on your network open AIM in a browser. The window itself never changes: AIM's web server still listens on `127.0.0.1` only, and a small forwarder, the door, which the supervisor starts when the switch is on, is what listens on the PC's private addresses.

- **It needs a browser sign-in first** (Settings, Account and storage, Browser sign-in: a name and a password), because another device signs in with them; without one the switch is grey and says "Other devices sign in with a name and password. Create the browser sign-in first." with a link to that section. It is also grey and says "Other devices need the sign-in to be on." when the login is off (`AIM_AUTH=off`, or an empty `AIM_USERNAME`).
- **Turning it on asks first**, in AIM's own window: **Let other devices open AIM?** "Anyone on your network can then reach AIM's sign-in page at this computer's address. They need the browser sign-in's name and password. The connection is not encrypted: use it only on a network you trust." with **Allow** and **Keep off** (Keep off is the default and what Escape gives). After Keep off AIM does not ask again for a minute, then for 2, 4, 8, 16 and at most 32 minutes after each further Keep off, and says "You chose to keep other devices off a moment ago. Try again in N minutes."; an Allow, or a new start, resets it. AIM asks only while its window is shown ("Show the AIM window first: AIM asks this question only while its window is shown."). The choice is remembered (`otherDevices` in `desktop.json`, written only by the app, after the question): at each start AIM opens to other devices without asking again once its page is up. **Turning it off** needs no question, closes the door at once and restarts nothing; if the settings file cannot be written, the page says "Other devices are off now, but AIM could not save that: it will open to them again at its next start. Turn it off again then." and AIM tries again at the next change and when it stops.
- **What is shown:** addresses such as `http://192.168.0.3:8000`, each with the network connection it belongs to ("Ethernet", "Wi-Fi"), to type in the other device's browser, with "Type one of these addresses in a browser on the other device, then sign in with the browser sign-in's name and password." The port is the web's real one (not 8000 when 8000 was taken). Only addresses on private networks are served: `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10` (Tailscale's) and the IPv6 unique-local `fd00::/8`, at most 16, never loopback, link-local, public or global ones; an IPv6 address is in square brackets. The computer's name (`http://<name>:<port>`: "This computer's name works as well") is shown only while every address the door could use is open, and whether it works depends on your router and the other device. If another program already answers at an address, Settings warns "Another program is answering at <address>. Do not sign in there." The names of network connections are the system's own: only an administrator can name one, so a name that reads like an instruction is the machine's own doing, and the environment you start AIM in is trusted (it is your own account's).
- **When it does not open**, Settings says one of: "Other devices need the sign-in to be on."; "AIM could not open itself to other devices."; "The part of AIM that other devices connect through stopped, and AIM is starting it again."; "AIM could not start listening for other devices." (after 10 seconds without an answer; the switch stays on and the addresses appear when it answers); "AIM is not listening on any address of this computer yet."; "AIM found no address of this computer on a private network, so no other device can reach it yet."
- **The connection is plain http**, so anyone on that network can read what is sent, the password included, and a browser that is not on `localhost` cannot use the secure-context features of the page (clipboard copy, keeping a folder, the upload's wake lock). **The first time the door listens, Windows may ask to allow "Node.js JavaScript Runtime" through its firewall: that is AIM's own `resources\aim\node\node.exe`**, and an administrator has to allow it for private networks. The rule is for that program, so it also allows every Node script AIM's Node runs (the worker's children included).
- **What stays closed.** The door refuses WebSockets and any `Upgrade`, every method but GET, HEAD, POST, PUT, PATCH, DELETE and OPTIONS, a body over 17 MiB (413), more than 256 connections (32 from one address) and a request the web should not see; it adds `x-forwarded-for` and `x-aim-door` itself and removes any copy a client sent, and the web treats a request that carries `x-aim-door` as never the window, never the proof and never the setup ([api.md](api.md#the-desktop-apps-window)). **The setup page stays closed to browsers** (the browser sign-in is made in the app). The web's own sign-in limits apply (5 failed sign-ins per address in 15 minutes, 50 in all): anyone on the network can use up the 50 and block browser sign-ins for 15 minutes; the window is not affected.
- **When the web ends** while AIM runs, AIM ends everything in order and the window says "AIM's web part stopped, so AIM is being ended in order. Close this window or quit AIM from the tray, then start it again. An import that was running is being ended and is recorded as failed (interrupted); the files already copied stay copied. The next time AIM starts, a card or camera that is still plugged in imports again if automatic import is on, and skips the files already imported; otherwise start the import yourself." From the moment the web ends the window sends nothing to its port (another program could take it), and the supervisor no longer starts only the web again after 1 to 30 seconds.
- **The settings file.** The old `network` key of an earlier build is ignored and left where it is. Editing `otherDevices` to `true` by hand opens the door at the next start with no question: it is your own file.
- Not yet tried on real hardware: the firewall prompt and a phone signing in.

### When it does not start

The window then shows a page with a heading ("AIM could not start", or "AIM has stopped" when AIM ended while it ran), the reason, the last 30 lines of the log and "Close this window to quit AIM." There is no Try again: close the window and start the app again. The reasons, in the words the page uses:

- **AIM is already running on this config folder. Another AIM, in a window, in the system tray or started from a console, holds it. Close that one, then start this one again.** A native run (`node start.mjs`) or another copy of the app holds the same `%LOCALAPPDATA%\AIM\config`, for example one started by Task Scheduler. When the holder is an earlier run that is still stopping (the common case after a crash), the app first waits up to a minute for it and shows the starting page's sentence from [The stop's timing](#the-stops-timing); this page is what is left after that minute.
- **AIM could not start: Another program is using port N, which AIM needs (the program "name.exe", process P). Close that program and start AIM again; if it is still running then, AIM moves to the next free ports.** The port is the web's. The part in brackets is there when Windows names the program (a name is cut at 64 characters and shown as a quoted label; control and direction characters are taken out), and is left out when it does not. How AIM gets there: at **every start** it looks at the saved web port (Windows' `netstat.exe` and PowerShell's `Get-WmiObject Win32_Process`, by absolute path; nothing is ever sent to the program that holds it). An **own leftover** (this install's own `node.exe`, run by your account, whose parent is not a live AIM of this install, with no live AIM holding the config folder's `aim.lock`) is ended, through the handle PowerShell holds for it (never its children), the saved port is kept and the app's output says `aim: ended a leftover AIM that held port N: process P (path)`. **Anything else is never ended**: AIM steps around it to the next free pair and remembers that, as in [Ports](#ports). The same look is made when the web could not bind its port after the check, or when the program on the port answered the health route and gave the wrong proof: a leftover of your own is ended and AIM starts again once (at most one end per run), a stranger gets this page, and where the table cannot be read the older sentence below is shown. To find the program yourself: `netstat -ano | findstr :N`, then `tasklist /FI "PID eq P"`.
- **Another program is answering on AIM's port, so AIM did not open its page and sent it nothing. Close that program, or restart the computer, then start AIM again.** Something other than AIM's web answered on the port, and the app stopped the server it had started. This page is shown only where no holder can be found or named (the table cannot be read, or it is not Windows); otherwise the page above names the program. The second form, "AIM's web did not give its proof in time, so AIM did not open its page and sent it nothing. Start AIM again. If this keeps happening, another program may be using AIM's port.", is the same check getting no answer twice.
- **AIM could not read its settings file, so it did not start. Nothing was changed. Another program, such as a virus scanner, may be holding the file for a moment: start AIM again.** The app waits about a second for a file a scanner holds; it moves nothing and starts on no default ports.
- **AIM could not clear what an earlier visit left in its window, so it did not open its page. Start AIM again. If this keeps happening, close AIM and delete the window folder in its data folder.** That is `%LOCALAPPDATA%\AIM\window`.
- **AIM stopped while it was starting (exit code N).** AIM ended before it answered; the log's lines say why.
- **AIM did not answer within 180 seconds and is being stopped.**
- **AIM could not start: No free pair of ports between 8000 and 8099: another program holds them. Close it, or free a port, and start AIM again.** (The numbers are the range it tried.)
- **AIM's window stopped working. AIM itself is still running, and an import that is running goes on until you close this window. Then start AIM again.** The window's page crashed (the renderer ended for any reason but a clean exit) or the app's page failed to load. The app first loads the page again, at most 3 times in 60 seconds; only past that does it show this page (a hidden window is shown then), and the server is left running and closing the window quits AIM in order, as on the other failed pages. A crashed page has been simulated only; ending a real renderer in the Task Manager has not yet been tried.
- **AIM stopped unexpectedly (exit code N).** AIM ended while it ran. A refusal of the worker (exit code 3: another AIM holds the folder) in a window that is already running shows "AIM is already running on this config folder…" instead, never this page.
- **AIM's web part stopped, so AIM is being ended in order. Close this window or quit AIM from the tray, then start it again. ...** (heading "AIM has stopped"; the whole sentence is in [Other devices](#other-devices).) Under the app a web server that ends on its own ends AIM, because in the gap before a restart another program could take its port.
- **AIM could not be started: <the system's own message>.** The app could not start `node.exe` at all, so the words after the colon are the system's own.
- **AIM was stopped while it started.** A stop (the window closed, `--quit`, a sign-out) arrived before AIM answered; the app then quits.
- **<NAME> must be a full path, and it is "…". Set it to the full name of the folder or file, or remove it.** One of `AIM_CONFIG_DIR`, `AIM_IMPORT_ROOT`, `AIM_LOG_FILE`, `AIM_BUNDLED_TOOLS_DIR` or `AIM_HELPER_PATH` in the environment the app is started in names a relative path (on Windows a full path is a drive and a slash, or a server name: `\x`, `/x` and `C:x` are not). The box is for a normal launch; `AIM.exe --quit` shows nothing and goes on without the bad variable, so the installer can still stop a running AIM. `AIM_LOG_FILE` also moves the failed page's log lines and the tray's "Open the log folder".

Where there is no window to show a page in (the window could not be made, a system that is neither Windows nor Linux (the box is the sentence "The AIM desktop app runs on Windows and Linux.", and a `--quit` launch exits 1 and shows nothing), no home folder, the window's folder could not be made), a message box titled AIM says the reason and the app exits. The log is `%LOCALAPPDATA%\AIM\logs\aim.log`.

### Upgrade

**From 1.20 the installed app updates itself** ([Updates of the desktop apps](#updates-of-the-desktop-apps) says when, how and what it trusts). **A copy of 1.19.30 or older has no updater, so install 1.20 by hand, once**, as below. The zip only tells you that a newer release exists. To upgrade by hand at any time:

Run the newer installer. It first runs the installed `AIM.exe --quit` and waits for AIM to stop in order (as long as AIM says it is finishing a file, and up to 90 seconds otherwise; a silent install, `/S`, runs `--quit --bounded` and waits up to 90 seconds), so a running import is not cut off, **and until the server has let go of the config folder and no program runs from the install folder** ([The stop's timing](#the-stops-timing)); then it replaces the files and starts AIM (the wizard's pages come with it, the components page starting from the choice the old install had, and AIM starts at Finish when **Run AIM** is ticked, with `--updated`). If AIM has not stopped in that time (or if PowerShell or WMI cannot list processes, or `aim.lock` is damaged) the installer says "AIM did not close." and: "Close AIM yourself: choose Quit AIM in its tray menu, then wait until its window has gone. AIM finishes the file it is copying first, which can take a while. Click Retry when AIM has gone, or Cancel to stop the installation." with Retry and Cancel; a silent install (`/S`) in that case stops with exit code 1 and leaves the old version. While it waits the installer's status text above the bar says "AIM is being closed. If it is finishing a file, setup waits for it and goes on by itself." (a silent uninstall has no page to show it on, and the assisted uninstaller shows it in its Uninstall section). **An upgrade from an older version asks the old program to quit, and an old `AIM.exe` may know neither the mark nor `--bounded`: the installer's wait for a file in flight applies only over an installed AIM that has them.** Nothing in the installer ends a process by force. The old version's uninstaller, which an install over it starts, asks the same way, so the question is put at most twice and both answer at once when AIM is not running. The data stays, and the database migrates at the next start as in any upgrade ([Upgrading](#upgrading)). A zip is upgraded by closing AIM and unzipping the new one into a folder of its own; the data folder is shared. **Quit AIM before updating from a version older than `1.19.13`** (the installer does it for you; with a zip or a package, quit it yourself): an AIM that old never answers a launch of the new one, so the new AIM waits the 90 seconds of its relaunch wait and then shows its error box ([To 1.19.x](#to-119x)).

### Uninstall

Windows' installed apps, **AIM**, Uninstall. It asks the running AIM to quit in the same way, removes the app, its Start menu entry and the start-at-sign-in entry (an upgrade keeps it), and **leaves your data** (`%LOCALAPPDATA%\AIM`: the database, the settings, the logs): delete that folder yourself to remove everything. The uninstaller is the assisted one and shows its own pages (welcome, progress, finish) when run from Windows' Settings (not yet tried by hand). The uninstaller's `--delete-app-data` is not a way to do that; the app keeps the window's storage under AIM's own data folder, not in the folder that option clears.

### Ports

The app uses **8000** for the web server and **8001** for the worker, both on `127.0.0.1` only. Before it starts AIM it checks that each of them is free: a port is free when the shell can listen on it on `127.0.0.1` and a connection to `127.0.0.1:<port>` made right after (it sends nothing) is refused; an accepted connection, a 1 s timeout or any other error counts as taken, so a program on the wildcard address (IPv4, or IPv6 dual-stack) is seen, and one that listens only on IPv6 or on `[::1]` reads free (AIM's web binds `127.0.0.1` and starts beside it). The shell never listens on any other address, so the check does not make Windows ask its firewall question; that question belongs to turning Other devices on ([Other devices](#other-devices)). When one is held it takes **the next free pair**, 8002 and 8003, then 8004 and 8005, and so on, up to 50 pairs, and **remembers** the pair in `desktop.json` (`webPort` and `workerPort`), because the web's address is the page's origin and the window keeps its theme, its upload identity and its kept folders per origin: the port does not change from one start to the next without a reason. A remembered pair is tried first at each start. **A held saved port that is a leftover AIM of your own is ended and kept, not stepped around** ([When it does not start](#when-it-does-not-start)); a program that is not AIM's is never ended. The window's own address is `http://127.0.0.1:<webPort>`; the app shows it nowhere, except that Settings, Desktop app, Other devices lists the addresses other devices type when that switch is on ([Other devices](#other-devices)). A page cannot change the ports; edit `desktop.json` with the app closed, and with two different ports that are free, to move them.

### Two Windows accounts signed in at once

Each Windows account that runs the app has **its own** AIM: its own `%LOCALAPPDATA%\AIM` (database, settings, history, log, `desktop.json`), its own single-instance lock and its own `aim.lock`, so neither refuses the other as "already running" and neither sees the other's imports. What they share is the PC's ports. The account that starts first takes 8000 and 8001. **rclone's service does not collide**: the worker's rclone daemon asks for `127.0.0.1:5572` first and, when another program holds it (the other account's daemon, say), starts on one free loopback port found at that moment, with a password of its own made for each start that only that worker knows (`apps/worker/src/rclone/rcd.ts`; [operations.md](operations.md#one-rcd-for-every-instance)). Which of the two accounts has 5572 is whoever started rclone first. The second account's app finds the first's ports held, takes 8002 and 8003 and remembers that in its own `desktop.json`: its browser address is `http://127.0.0.1:8002`, and it keeps that pair even when the first account later closes AIM. Which account's AIM answers at 8000 is whichever started first, so two people on one PC should not rely on the address; each reads `webPort` in its own `desktop.json` (no file means 8000). Both read removable drives, and nothing in AIM tells one account's AIM about the other's, so a card that both are set to import is read by both. Two accounts running at once have not been tried by hand.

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

The app starts the server through [the desktop switches](#the-desktop-switches). It always sets `AIM_DESKTOP=1` (the one thing that makes the server a per-user desktop install), `AIM_PARENT_LINK=stdin` (the pipe through which it stops AIM), `AIM_DESKTOP_SECRET`, `PORT`, `HOSTNAME=127.0.0.1` and `AIM_WORKER_URL`, and a value you set for any of those in your own environment is replaced. It sets these folders and paths by default, and **a non-blank value of the same variable in the environment the app is started in wins**, so a user environment variable reaches the app: `AIM_CONFIG_DIR` (default `%LOCALAPPDATA%\AIM\config`; the app's own waits, `--quit` and its port check read the lock in that folder too), `AIM_IMPORT_ROOT` (the import folder above), `AIM_LOG_FILE` (`%LOCALAPPDATA%\AIM\logs\aim.log`), `AIM_BUNDLED_TOOLS_DIR` (`resources\aim\tools\win32-x64`) and `AIM_HELPER_PATH` (`resources\aim\helper\aim-helper.exe`). It does not set `AIM_ALLOWED_ROOTS`, which unset means any folder in desktop mode. Every other variable passes through to AIM unchanged (`AIM_AUTH`, `TZ`, a proxy's, ...), **except that every variable whose name begins with `AIM_START_` (in any case) is dropped**: those are the supervisor's test seams (`AIM_START_CMDS`, `AIM_START_DOOR_CMD`, `AIM_START_ASK_WAIT_MS`, ...), and an environment of yours must not be able to change what the app starts.

**The secret is the app's own.** `AIM_DESKTOP_SECRET` is made at each start and is never kept; do not set it yourself. Set in a console run of a build folder it would close that run's setup page to browsers and sign in any request that carries the header, which is what it is for and not a way to have a password.

**`AIM_DESKTOP_SMOKE` is for the test runs, not for you.** The app reads one variable for the app smoke, `AIM_DESKTOP_SMOKE=<file>` ([testing.md](testing.md#variables-the-test-runners-read) says exactly what it makes the app do). If it is set in your environment, the app writes that file and **opens no link of the page in your browser** (it records the address instead), so a link to another site seems to do nothing. The app says so in one line that starts `aim smoke:` and names the file, on its own standard error (not in `aim.log`). A blank value counts as unset: remove the variable.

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

  `ELECTRON_CACHE` and `ELECTRON_BUILDER_CACHE` move the caches; `ELECTRON_BUILDER_7ZIP_PATH`, `ELECTRON_BUILDER_NSIS_DIR` and `ELECTRON_BUILDER_NSIS_RESOURCES_DIR` name local copies. The packager downloads no `winCodeSign` archive, icon tool, `fpm`, signtool, Windows Kit or Electron header for an unsigned Windows build of this configuration. Without `--fetch` the packager step starts no request the script did not account for and downloads no program, unless a cache file is removed between the check and the packager's read; that is a statement about the packager step only, because `corepack`, `pnpm` and the web build before it use the lockfile and their own store, and the whole script is not offline.
- **What it does**, in order: the icons, the shell's bundles, the server folder with Node (`build:app --with-node`, into `dist\desktop-aim`), the installer's components list (`scripts/installer-components.mjs` writes `apps/desktop/build/installer-components.nsh`, which git ignores, from the tools manifest, Electron's pin, the Node entry and the ExifTool package of the server folder; it stops the build before the packager when a fact or a tool's words are missing or a line would not fit the page; the fetched Hugin folder must keep the Visual C++ runtime files, so an old `vendor\tools` needs `tools:fetch --only=hugin` once), then electron-builder, then a check of the result (the layout, the shell's archive, the tools, no link). The output is `dist\desktop\win-unpacked\` (the app, unpacked), `dist\desktop\AIM-<version>-win-x64-setup.exe` and `dist\desktop\AIM-<version>-win-x64.zip`; `--dir` stops after `win-unpacked`. `dist\desktop\builder-effective-config.yaml` appears when the output is a terminal: the packager's record of the configuration it used, not an artifact. The Windows build is for x64 only: `--arch=arm64` with the Windows target is refused, because Windows has no arm64 app. The Linux app is built with `--target=linux` on a Linux machine of the architecture it is for, and in practice in a container ([Building the AppImage from a checkout](#building-the-appimage-from-a-checkout)); the usage line is `[--dir] [--fetch] [--target=win|linux] [--arch=x64|arm64]`. The version is the root `package.json`'s (a release's number is stamped into every `package.json` by the pipeline, [The Windows app's lane](#the-windows-apps-lane)). Exit codes: 0 done, 1 the app is wrong or a download is needed and was not asked for, 2 a refused argument.
- **A warning in the installer's script fails the build**: the NSIS compiler's warnings are errors on purpose, so a mistake in `apps/desktop/build/installer.nsh` stops the installer step with the compiler's own text. If a message does not name the line, run again with `$env:DEBUG = 'electron-builder'`. The `--dir` build does not run the installer step.

`corepack pnpm build:app --with-node` alone builds the server folder with `node\` in it (without the flag the folder is as it was). It stops before touching its output folder when no fetched Node matches the pin, and says `corepack pnpm tools:fetch --only=node` (and `--to=<folder>` when `AIM_BUNDLED_TOOLS_DIR` names the folder).

## The Linux desktop app

The Linux desktop app is the same AIM as the Windows one: a window that is already signed in, a tray icon when the desktop has one, and a server that runs under the window with its own Node and the programs its features start. It comes as one file, an **AppImage**, for x64 (`AIM-<version>-linux-x86_64.AppImage`) and for arm64 (`AIM-<version>-linux-arm64.AppImage`). Nothing is installed: the file is the app, and it adds an entry to the applications menu by itself ([The entries](#the-entries-on-linux)). It targets a desktop session: the Steam Deck's Desktop mode is such a desktop (KDE Plasma). In the Deck's Game Mode AIM runs as a non-Steam game (add the AppImage to the Steam library): there is no tray there, so closing its window quits AIM, and it does not start at sign-in. It runs only while it is the game in front, so leave it in front during an import: Steam can close it when it is not. [testing.md](testing.md#the-desktop-app) has the two sittings by hand, for a Steam Deck and an Ubuntu 22.04 machine.

### What it runs on, and what it needs from the system

- **Ubuntu 22.04 or newer, or any Linux at least as new** (Debian 12 and 13, Fedora, Arch, SteamOS, Linux Mint 21). The floor is glibc 2.35 and GCC 12's C++ library: the build reads every program and library inside the app and fails when one asks for more. The programs inside are started on clean Ubuntu, Debian, Fedora and Arch images before each release ([The AppImage lanes](#the-appimage-lanes)).
- **x64 and arm64.** The arm64 AppImage is built on an arm64 board and its first start is checked there, with no screen. There has been no arm64 desktop test; say so to anyone you hand it to.
- **What the app does not need:** no installer, no administrator, no `libfuse2`, no `gphoto2`, no Perl, no ffmpeg or any other program of AIM's features: they are inside the file ([Tools](#tools); Node, ffmpeg, rclone, restic, dnglab, Hugin, gphoto2 and Perl, each for the architecture of the file). Nothing is looked up on `PATH` for a program that is inside ([operations.md](operations.md#the-tools-folder)).
- **What it takes from the system**, which every desktop Linux has:
  - **glibc 2.35 or newer**, and the libraries Electron loads, which are the ones electron-builder lists for its own Linux packages: GTK 3, NSS, libnotify, libsecret, AT-SPI, libuuid and X11's `libxss` and `libxtst`, with `xdg-utils`. A desktop install of Ubuntu 22.04 has them. The AppImage itself is run on a real Ubuntu 24.04 desktop by every platform build, and its programs are started on clean systems of six kinds ([The AppImage lanes](#the-appimage-lanes)).
  - **FUSE through `fusermount3`** (the `fuse3` package): the AppImage mounts itself to start. It needs no `libfuse2`. [When it does not start, on Linux](#when-it-does-not-start-on-linux) says what to do without it.
  - **A session D-Bus**: notifications go through the desktop's notification service, and AIM asks the bus whether the desktop has a tray (`dbus-send` or `gdbus`, either one; with neither, AIM acts as if there is no tray).
  - **util-linux**: `lsblk` lists the cards (a util-linux older than 2.37 shows no mount points, and AIM then offers no card), and `unshare` is how the launcher finds out whether Chromium's sandbox can be used ([Chromium's sandbox on Linux](#chromiums-sandbox-on-linux)).
  - **udisks2**: `udisksctl` mounts a card that nobody mounted ([Card readers on a Linux desktop](#card-readers-on-a-linux-desktop)). Without it AIM still reads the cards the desktop mounted.
  - **Optional:** `gio` (lets AIM ask the desktop to let go of a camera it holds, [Cameras on Linux](#cameras-on-linux)) and `update-desktop-database` (run after the menu entry changes; a failure is only logged).
- **Where the licence texts lie.** Each program's texts are in its own folder under `resources/aim/tools/linux-<arch>/<program>/` (`COPYING` for rclone, `LICENSE` for restic and dnglab, `LICENSE.txt` for ffmpeg). The Hugin, gphoto2 and Perl sets are Ubuntu packages: each package keeps its `usr/share/doc/<package>/copyright` in the set's folder, with the common texts those files point to in `usr/share/common-licenses/` beside it (a package whose doc folder is a link has none of its own). The AppImage also carries `resources/THIRD-PARTY-NOTICES.md` and `resources/LICENSE.txt` (AIM's MIT licence); the notices name each file in their "Licence text in the app" column.

### Get it, make it executable, run it

1. Download the file for your machine from the release's page, and check it against `SHA256SUMS` of the same release (`sha256sum -c SHA256SUMS --ignore-missing` in the folder that holds both).
2. Keep it in a folder you can write to, for example `~/Applications`, and never in a folder that is read-only to you: **an AppImage that cannot write to its own folder cannot update itself** ([Updates of the desktop apps](#updates-of-the-desktop-apps)). Keep the name it has: an update replaces the file with the next version's name in the same folder.
3. Make it executable and run it:

```sh
chmod +x AIM-<version>-linux-x86_64.AppImage
./AIM-<version>-linux-x86_64.AppImage
```

(or tick "Allow executing file as program" in the file's properties in the file manager, and open it.) Do not run it as root. A second launch shows the first window and starts nothing; `AIM-<version>-linux-x86_64.AppImage --quit` asks a running AIM to quit in order.

**What starts.** A window titled AIM that says "Starting AIM…" and then loads AIM, already signed in, as on Windows ([The window and the sign-in](#the-window-and-the-sign-in): the secret, the proof, the browser sign-in are the same). The first start has up to 180 seconds before the app calls it failed. The server listens on `127.0.0.1` only, on 8000 and 8001 or the next free pair, as in [Ports](#ports). With a tray, closing the window hides it ([The tray, and closing the window, on Linux](#the-tray-and-closing-the-window-on-linux)). Every folder field in Settings has a **Choose…** button that opens the desktop's own folder dialog, as on Windows ([Choose… in Settings](#choose-in-settings)); a starting folder is passed on only when it is a plain local path.

### The folders on Linux

| What | Where |
| --- | --- |
| The app | the AppImage file, wherever you keep it. It is never written to except by an update. |
| The app's data | `$XDG_DATA_HOME/AIM` when that variable is an absolute path, else `~/.local/share/AIM` |
| AIM's config folder: the database, the settings, the worker token, the lock, thumbnails (`thumbs/by-checksum`, and `thumbs/tmp` while they are made), work files, `plugins/`, `scripts/`, `tools/` | `<data>/config`, made private (mode 0700) |
| The app's own settings | `<data>/desktop.json` (the same keys as on Windows, [The folders](#the-folders), and `menuEntry` (on) and `menuEntryWritten` (off: AIM sets it once it has written the menu entry, and an entry that was written and is gone is not made again); `autoUpdate` is a key on both systems); a file that cannot be used is moved to `desktop.json.bad`, and one that cannot be read stops the start |
| The log | `$XDG_STATE_HOME/AIM/logs/aim.log` when that variable is an absolute path, else `~/.local/state/AIM/logs/aim.log` (over 5 MiB it is rotated at the start of AIM: `aim.log.1` to `aim.log.3` are the old ones) |
| The app's own log | `<state>/AIM/logs/shell.log` (what the shell did and why, one line each; at 256 KiB it becomes `shell.log.old`). The tray's and Settings' **Open the log folder** opens the folder that holds both |
| The window's own storage | `<data>/window` |
| The default import folder | `AIM` in your Pictures folder as the desktop names it, else `~/Pictures/AIM` |
| The menu entry and its icons | `<data home>/applications/io.github.hotdog-studio.aim.desktop` and `<data home>/icons/hicolor/<n>x<n>/apps/io.github.hotdog-studio.aim.png` for 16, 32, 48, 64, 128, 256 and 512 (`<data home>` is `$XDG_DATA_HOME` or `~/.local/share`) |
| The start-at-sign-in entry | `$XDG_CONFIG_HOME/autostart/io.github.hotdog-studio.aim.desktop`, else `~/.config/autostart/…` |
| The updater's cache | `$XDG_CACHE_HOME/aim-updater` when that variable is set and not empty (as it is, even when it is not an absolute path), else `~/.cache/aim-updater` (the downloaded update waits there until it is installed; after an update onto another disk than the cache's, the downloaded file is removed once the new AppImage is in place) |

`XDG_DATA_HOME`, `XDG_STATE_HOME` and `XDG_CONFIG_HOME` count only when they are an absolute path. The updater's cache is the update library's own choice, not AIM's: it uses `XDG_CACHE_HOME` when the variable is set and not empty, as it is, so keep it an absolute path. With no home folder to build them from AIM refuses to start with "AIM cannot find the user's home folder to keep its data in". The config folder is made 0700, and a default folder that cannot be made private stops the start; a folder you chose with `AIM_CONFIG_DIR` is only reported and the start goes on. Any folder may be used for a destination, a drop folder and the rest, as on Windows ([Any folder may be used](#the-folders)). [operations.md](operations.md#where-a-linux-desktop-install-keeps-its-files) says the same for an operator.

### The entries on Linux

- **The applications menu.** At its first start AIM writes `io.github.hotdog-studio.aim.desktop` and the seven icons, so that it is found in the menu as **AIM** (Categories `Graphics;Photography;`, comment "Imports photos and videos from cards and cameras"). It runs the AppImage by its path as it was started. At every later start AIM points the entry at the file again if the path changed. An entry you deleted is not made again. The switch **Show AIM in the applications menu** (Settings, Desktop app; on by default) writes or removes the entry and the icons. It is greyed with "Only the AppImage adds itself to the menu." when AIM was not started as an AppImage (AIM counts a `$APPIMAGE` only when it runs from under its own `$APPDIR`, so an unpacked copy started from a shell that inherited the variable from another AppImage writes no entry, no start entry and has no updater), and with "Another program manages AIM's menu entry." when another desktop file in the menu folder already starts the same AppImage (AIM then removes its own). If the system refuses a change the pane says "The system did not let AIM change its menu entry, so the switch shows what the system has. Try again."
- **Start when I sign in** (Settings, Desktop app, and the tray; off by default) writes `autostart/io.github.hotdog-studio.aim.desktop` with the AppImage and `--hidden`, as on Windows ([Start when I sign in](#start-when-i-sign-in)); **Show the window at sign-in** is the second switch. At each start the real file wins: no file reads as off; a file the desktop switched off (`Hidden=true` or `X-GNOME-Autostart-enabled=false`) reads as off and is left as the desktop made it; a file that does not name this AppImage with `--hidden` is rewritten. An AIM that was not started as an AppImage writes no entry and says so once in its log.
- **An update renames the file** (`AIM-<new version>-linux-<arch>.AppImage` in the same folder; a file you renamed so that its name holds no version number is replaced in place under its own name and nothing is renamed), so after an update both entries are pointed at the new name by AIM itself, and a line says so in `shell.log`: `aim: update: the AppImage is now <path>: the menu entry and the start entry follow`. A file you move yourself is followed the same way at the next start of the moved file.
- The window is grouped under the entry's icon by the entry's `StartupWMClass`, which is the app id `io.github.hotdog-studio.aim`.

### The tray, and closing the window, on Linux

A tray exists only when the desktop has one: AIM asks the session bus whether `org.kde.StatusNotifierWatcher` has an owner. KDE Plasma, which the Steam Deck's Desktop mode runs, has one; many GNOME desktops need an extension. A normal start asks once; a start at sign-in (`--hidden`) asks every second for up to 20 seconds, because the panel may not be up yet.

- **With a tray**, everything is as on Windows ([The tray, and closing the window](#the-tray-and-closing-the-window)): closing the window hides it, and the menu has Open AIM, the status line, the three switches, Other devices…, Open the log folder, **Check for updates**, an update item while one is on offer or ready, and Quit AIM. The first time a close hides the window the notification says "AIM is still running".
- **Without a tray**, closing the window quits AIM: AIM stops in order, finishing the file it is copying, as a Quit does. The log says so at the start: `tray: no tray host on this desktop; closing the window quits AIM` (with one: `tray: a tray host answered`). Settings says nothing about it. A start at sign-in with `--hidden` shows the window anyway, since there would be no way to reach AIM. There is no tray menu then, so end AIM by closing the window, or by `AIM-<version>-linux-<arch>.AppImage --quit`.
- A quit that takes a long time (a file is being copied) shows the Stopping window with its **Quit now**, as on Windows. If a launch is refused while an earlier AIM is still ending, it waits up to 90 seconds and then says "AIM could not start: a previous AIM did not finish closing within 90 seconds. Wait a moment, then start AIM again." and, on Linux, "If AIM's window does not respond, end the program aim in your system monitor."

### When it does not start, on Linux

The failed-start pages are the same as on Windows ([When it does not start](#when-it-does-not-start): the window shows the reason and the last lines of the log). What is different is what happens before AIM has started at all.

- **Nothing opens, and the terminal says something about FUSE or `fusermount`.** The AppImage mounts itself with FUSE, and the system has no `fusermount3`. The message is the AppImage runtime's, not AIM's, and its words depend on the runtime: AIM has not started, so it has written no log. Install the `fuse3` package (`sudo apt install fuse3` on Ubuntu and Debian; Fedora and Arch have it under the same name) and start it again; `libfuse2` is not needed. Without administrator rights, start the file once with `--appimage-extract-and-run` (`./AIM-<version>-linux-x86_64.AppImage --appimage-extract-and-run`): the runtime unpacks AIM into a temporary folder and runs it from there, with no FUSE, and every start that way takes longer.
- **The window opens, and Settings, Desktop app has the line "Chromium's sandbox is off: this system does not let AIM use it."** AIM works; the line says what the system does. [Chromium's sandbox on Linux](#chromiums-sandbox-on-linux) has the one-time fix for an administrator, with its AppArmor part.
- **A window that opens and says AIM could not start.** The log is `~/.local/state/AIM/logs/aim.log` (the server) and `shell.log` beside it (the app's own lines), or the folder `XDG_STATE_HOME` names; the tray's **Open the log folder** opens the folder when there is a tray. The reasons on the page are the ones in [When it does not start](#when-it-does-not-start), and the log is the one above.

### Chromium's sandbox on Linux

**What it is.** The window is Chromium. Chromium keeps each page's process in a **user namespace**, a part of the Linux kernel that gives a process a room of its own with fewer rights than the program that made it, so that a flaw in the page cannot reach your files. This is Chromium's own barrier, and it is separate from the rules AIM sets on its window ([architecture.md](architecture.md#the-windows-rules)).

**Which systems refuse it to an AppImage.** Ubuntu 24.04 and newer: the kernel restricts unprivileged user namespaces (`kernel.apparmor_restrict_unprivileged_userns`), and a program that has no AppArmor profile allowing `userns` is refused. Ubuntu ships profiles for programs it knows; an AppImage in your home folder has none. Ubuntu 22.04, Debian, Fedora, Arch and SteamOS allow it, and there the sandbox is on and none of what follows is needed.

**What AIM does there.** The launcher inside the AppImage tries `unshare -Ur true` before it starts AIM, and when that fails it adds `--no-sandbox`. AIM starts with the sandbox off, writes `Chromium's sandbox is off on this system` to `shell.log` at every start, and Settings, Desktop app shows "Chromium's sandbox is off: this system does not let AIM use it." with the link **How to turn it on**, which is this section. AIM is usable meanwhile: nothing is refused and no button changes. What the missing barrier costs is the one above: a flaw in Chromium itself, reached through a page, would meet no kernel barrier. What still holds is what the window's own rules enforce: it loads only AIM's own address on `127.0.0.1` (a link to another site opens in your own browser, and a frame or a new window that goes elsewhere opens nothing), the page has no Node and runs under context isolation, every permission request is refused except writing sanitised text to the clipboard, and the server it shows listens on this PC only (while Other devices is off; with it on, on the network too).

**The one-time fix, for an administrator.** An AppArmor profile that names the AppImage and allows `userns` lets the launcher's probe and Chromium make the namespace. The profile is written from AppArmor's and Ubuntu's own documentation; it is a text file, and nothing in AIM changes. Edit the first path to the folder that holds the AppImage (`/home/alex/Applications` here); the name part `AIM-*-linux-*.AppImage` matches every version and both architectures, so the profile stays right after an update renames the file.

1. As an administrator make `/etc/apparmor.d/aim-appimage` with this text:

```
abi <abi/4.0>,
include <tunables/global>

profile aim-appimage /home/alex/Applications/AIM-*-linux-*.AppImage flags=(unconfined) {
  userns,
}
```

2. Load it:

```sh
sudo apparmor_parser -r /etc/apparmor.d/aim-appimage
```

3. Check it. Start the AppImage again: the log has no `Chromium's sandbox is off on this system` line at that start, and Settings, Desktop app has no sandbox line. `sudo aa-status` lists `aim-appimage` among the loaded profiles. A profile that has a typing mistake is refused by the load command with its line.
4. To remove it: `sudo apparmor_parser -R /etc/apparmor.d/aim-appimage`, then delete the file. The next start of AIM is as before.

What each line does: `abi <abi/4.0>,` says which version of the profile language the file uses (the one that has the `userns` rule); `include <tunables/global>` is the stock first lines of Ubuntu's profiles, which define the variables other profiles share; the `profile` line gives the profile a name (`aim-appimage`) and attaches it to the programs whose path matches, so that it applies when the AppImage file is started, and `flags=(unconfined)` makes the program behave as though it were not confined at all, apart from the one rule below (Ubuntu's Noble Numbat release notes, in the section on unprivileged user namespace restrictions, give this form for a Chrome profile and recommend it; the older Ubuntu 23.10 post on the same restriction gives `flags=(default_allow)` for the same kind of profile, and says it effectively allows the program to remain unconfined; this profile is written with the form of the newer release notes, the one for the systems that have the restriction); `userns,` allows making a user namespace, the one thing the system refused. The launcher's `unshare` and AIM are started by the AppImage, so they should run under the same profile: step 3 is how you see that they do. A profile that is attached to a path is matched by the path the file is started from: **if you move the file to another folder, change the path and load the profile again**; **a file you have renamed** (for example to `AIM.AppImage`) no longer matches `AIM-*-linux-*.AppImage`, so keep the file name the release gave it or change the profile's path to your name and load it again; and a folder whose name has a space in it needs the whole path in double quotes.

**Without a profile.** An administrator who accepts the cost for every program can turn the restriction off for the whole system instead (`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` until the next boot, or the same setting in a file under `/etc/sysctl.d/` for good). Ubuntu's release notes advise a profile for a program in preference to that, and to `--no-sandbox`.

The profile follows the examples in Ubuntu's documentation and AppArmor's.

### Card readers on a Linux desktop

On a Linux desktop (`AIM_DESKTOP=1`) the Card reader source (`volumes`) reads `lsblk`, as the Windows one reads the drive letters, and mounts through udisks. The Docker image's `block` and `ptp` sources are the server image's and are not used here ([architecture.md](architecture.md#the-sources-by-platform)).

- **What is listed.** A removable disk (a USB transport, or the hot-plug or removable flag) whose file system is FAT, exFAT, NTFS, `ntfs3`, HFS+, UDF or ISO 9660, whether it is mounted or not. An ext4 stick is not offered. Never offered: a disk that holds `/`, an active swap, `/boot`, `/usr`, `/var` or `/home` (so a Raspberry Pi's SD system disk is not a card), a disk with a folder AIM writes on any of its mounts, an encrypted volume (`crypto_LUKS`, logged once), a file system outside the list (logged once), and a mount AIM cannot list (logged once).
- **The Steam Deck's own slot.** A node named `mmcblk*` is a built-in slot that says it is not removable. AIM counts it as a card only when its file system is FAT or exFAT; the Deck's ext4 games card is never offered.
- **Mounting.** A card nobody mounted is mounted by AIM through udisks, read-only: `udisksctl mount --block-device <node> --options ro --no-user-interaction` (it gives up after 30 seconds), and AIM reads where it was mounted from a fresh `lsblk`. A card the desktop mounted is read where it is, and is not AIM's to unmount; when AIM ends it unmounts only the mounts it made. `--no-user-interaction` means no password dialog is ever shown. Nothing writes to a card ([operations.md](operations.md#aim-never-writes-to-a-card)).
- **Eject** (Unmount) is an unmount of that one file system (`udisksctl unmount --block-device <node> --no-user-interaction`), whoever mounted it. It is **never a power-off**, so the other slots of a reader stay. AIM looks at the slot again first, and decides from what the system says is mounted, not from whether AIM can read it: a card that is gone, or the same card with nothing mounted, answers "ejected" and nothing is run; the same card mounted is unmounted, even where AIM cannot read the mount just now, and the unmount's own answer is shown (a busy card is refused with the words below); a different card in the slot, or a disk that AIM no longer offers, is refused ("The card in this slot has changed. Check it, then press Unmount again."); and when the system cannot be asked (`lsblk` fails, or lists no mount points) it is refused with "AIM could not check the card in this slot. Try again in a moment." and nothing is run.
- **What it says when it cannot:** "Another program is using this card, so AIM could not mount it. Close what is using it, then try again." (for an eject: "…so it was not ejected. Close what is using it, then try again."); "The desktop did not allow AIM to mount this card, and AIM never shows a password dialog. Open the card in your file manager and AIM will read it there."; "AIM cannot reach the desktop's disk service (udisks), so it cannot mount this card. Open it in your file manager and AIM will read it there."; "This system has no udisksctl, so AIM cannot mount this card. Open it in your file manager and AIM will read it there."; "The desktop's disk service did not answer in time. Try again in a moment."; "AIM mounted this card but cannot read it where the desktop put it. Open the card in your file manager, or eject and plug it in again."
- **Without udisks**, Settings, Tools says "Needs udisksctl, which is not installed" for the Card reader source, with no install text (a desktop gives none), and only the cards the desktop mounted are read. On a Linux desktop the Tools page lists `lsblk` and `udisksctl` for the Card reader, and not `blkid`, `mount`, `umount` or `blockdev`: those belong to the server image's card reader, which a desktop does not use.

### Cameras on Linux

A USB camera in PTP or MTP mode is read by `gphoto2`, which is **inside the AppImage** (version 2.5.27 with its libraries and camera drivers from Ubuntu 22.04's packages, started with `CAMLIBS` and `IOLIBS` set for them): nothing to install. The Docker image and a checkout use the system's `gphoto2` instead (`sudo apt install gphoto2`).

- **A desktop that already holds the camera.** A Linux desktop's file manager (its `gvfs` service) claims a camera it sees. Before AIM opens a camera session it asks the desktop to let go: it lists the mounts with `gio mount -li` and unmounts, with `gio mount -u <address>`, only the `gphoto2://` and `mtp://` mounts of **the camera it is about to read**. It tells the camera's mounts from another device's by the USB bus and device the mounted volume reports, or else by the `[usb:<bus>,<device>]` that older versions of the desktop's service put in the mount's address. A phone or another camera that the desktop has open stays open; a mount that AIM cannot tell the camera of is left alone, with one line in the log (`ptp: the desktop has <address> mounted and AIM cannot tell which camera it is, so it is left alone`). Then AIM tries once more. Without `gio` there is no release and no second try. A camera that is still held is named: "AIM cannot open the camera: <program> (pid 1234) is using it. Close that program and try again." (AIM signals nothing and never uses `sudo`.) On the dashboard the sentence follows the holder the latest check names: when another program, or the same program with another process, takes the camera, the sentence changes to that one. A busy camera that no program names is shown as "Camera busy or locked" ([operations.md](operations.md#cameras-ptpmtp)).
- **A camera the user cannot open.** When the user may not read and write the camera's USB device, AIM says: "AIM cannot open the camera: this system does not let your user use it. The one-time fix is in AIM's docs: deploy, "Cameras on Linux"." That is this section. A desktop normally gives the signed-in user a camera through the udev rules that come with the system's own `libgphoto2` package. The AppImage brings its own `libgphoto2` and cannot install udev rules, so a system without that package, or with a camera its rules do not know, can refuse. The one-time fix, for an administrator, is a udev rule file that gives the user any camera that speaks PTP, or the cameras of one maker:

```
# /etc/udev/rules.d/70-aim-camera.rules
SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ENV{ID_USB_INTERFACES}=="*:060101:*", TAG+="uaccess"
# or, for one maker, by vendor id (04a9 is Canon's; `lsusb` shows yours):
# SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ATTR{idVendor}=="04a9", TAG+="uaccess"
```

  Then reload the rules and replay the USB devices' events, and **plug the camera in again**: a reload changes nothing for a device that is already there, and the user's access to it is given when it appears.

```sh
sudo udevadm control --reload
sudo udevadm trigger --subsystem-match=usb
```

  What each part does: the file name starts with `70` because the `uaccess` tag is turned into an access right for the signed-in user by `73-seat-late.rules`, and rules run in name order, so the tag must be set before that; `SUBSYSTEM=="usb"` and `ENV{DEVTYPE}=="usb_device"` pick the camera's USB device and not its interfaces; `ENV{ID_USB_INTERFACES}=="*:060101:*"` is libgphoto2's own test for a device with a still-image interface (class 06, subclass 01, protocol 01: PTP); `TAG+="uaccess"` gives the user signed in at the seat access to the device while they are signed in, and to nobody else. Check with `udevadm info --query=property --name=/dev/bus/usb/<bus>/<device>` (the bus and device numbers are in `lsusb`): the properties list `TAGS=` with `uaccess` in it. To remove it, delete the file and run the first command again.
- The rule follows the documentation of udev and libgphoto2.

### Uninstall on Linux

There is no uninstaller. In this order:

1. In Settings, Desktop app, switch off **Show AIM in the applications menu** (it removes the entry and the seven icons) and **Start when I sign in** (it removes the start entry). If you skip this, an entry that is left names a file that is gone and does nothing: delete it yourself.
2. Quit AIM (the tray's Quit AIM, or `AIM-<version>-linux-<arch>.AppImage --quit`).
3. Delete the AppImage file. If you added the AppArmor profile or the udev rule, delete those too (above).
4. Your data stays until you delete it: `~/.local/share/AIM` (the database, the settings, the window's storage), `~/.local/state/AIM` (the logs) and `~/.cache/aim-updater` (a downloaded update), or the folders your `XDG_` variables name. The import folder and what you imported are yours and are never touched.

### Building the AppImage from a checkout

You need a Linux machine of the architecture you build for, Docker, and a clone. The AppImage is built in a container of an Ubuntu 22.04 image, so that it runs on that system and newer ones, and the build image is made on the first run (it is pinned by digest; the first run downloads Ubuntu, Node and the tools, and later runs reuse three named volumes: the pnpm store, the fetched tools and the packager's downloads). In the clone's root:

```sh
corepack pnpm install
node scripts/appimage-build.mjs --arch x64 --version <MAJOR.MINOR.PATCH> --out aim-appimage --memory 3g
```

`--arch` is `x64` or `arm64` (on a machine of that architecture), `--out` is the folder the result goes in, `--min-free <size>` refuses to start when the disk of `--out` has less free space than that (with `--min-free-cached <size>`, a lower floor for a build whose build image is already here), `--remove-older-images` first removes the build images of that architecture older than the one this build uses, and `--headless-start` makes the sandbox-off smoke alone, for a board with no screen. Inside the container the build runs the steps `build:desktop` has for Linux: the tools are fetched, then `corepack pnpm build:desktop --target=linux --arch=<arch> --fetch` builds the unpacked app, checks its layout and the glibc floor, and makes the AppImage from it. Its layout check refuses an app whose Hugin, gphoto2 or Perl set lacks the copyright file of any package whose own file stayed (`resources/aim/tools/<key>/<set>/usr/share/doc/<package>/copyright`), or whose marker `.aim-tool.json` is missing or lists no packages, and it proves in the app that each `/usr/share/common-licenses/<text>` a kept copyright file points to is carried by the set, as `tools:fetch` does. It leaves in the output folder the AppImage and the update file the app reads (`latest-linux.yml`, or `latest-linux-arm64.yml`), and only after the app started twice in containers (once with the sandbox on, once off). Nothing else is installed on the machine, and the containers are removed at the end of every run, a failed one included.

## Updates of the desktop apps

Both desktop apps look for a newer release by themselves. **What they trust:** the GitHub release of `main` over HTTPS, and the SHA-512 that its update file holds for the file. **There is no publisher signature**, so an update is as trustworthy as a download by hand from the release's page: the Windows installer is not signed ([The warning, and Smart App Control](#install)), and the AppImage has never been. The updater checks the downloaded file against that SHA-512 and refuses a file that does not match; the release scripts check the same hash and version, and for an AppImage's update file its size and the size of the block map inside the AppImage too (the installer's file has neither, because the installer is built without a blockmap). They check them where the file is made, and again where the release's files are gathered, before anything is published.

- **What is read.** The app's own feed is the GitHub repository's latest release, and the file named for the app: `latest.yml` (the Windows installer), `latest-linux.yml` (the x64 AppImage) or `latest-linux-arm64.yml` (the arm64 AppImage). Only the releases of `main` have them: a build of a sprint branch makes no GitHub release, so an app never updates from one. A release is a draft until every file is on it and is published only then, so an app never finds a release whose files are half there.
- **When.** The first check is made when AIM's server is running, then one every 6 hours after a check ends. A check that fails is tried once more after 15 minutes, then every 6 hours. The button **Check for updates** in Settings, Desktop app (Updates) and the tray's item of the same name check at once; they are grey while a check runs, an update downloads, is being got ready or is ready to install. Nothing is checked in an unpacked run, while the app smoke is on, or when the updater could not be made.
- **Install updates automatically** (Settings, Desktop app, Updates; on by default). On: AIM downloads the update in the background when it finds one, and installs it only after AIM's own stop (below). Off: AIM only tells you that one is out, with the button **Update to AIM <version>**. Nothing is ever downloaded or installed in a way these two do not say.
- **What you see** in Settings, Desktop app, Updates (one line, with the button that goes with it): "Checking for updates…", "AIM <version> is out.", "Downloading AIM <version>: <n>%" (<n> goes up in tens, 10, 20, 30 and so on, so that a screen reader does not speak every percent; a progress bar beside it follows every percent), "Getting AIM <version> ready…" (an AppImage only: the new file is being put next to the old one, see the AppImage below; there is no button then), "AIM <version> is ready.", "AIM is up to date. Last checked <time>.", and, when something fails, one of three lines by the step that failed: "AIM could not check for updates: the release could not be read. AIM tries again later.", "AIM could not download the update: the new version did not download. AIM tries again later." and "AIM could not update: <reason> Your AIM stays as it is, and AIM tries again later." (the reasons of the last are under "If the install does not go ahead"). What the updater itself said is in the log only, because it can name a folder. When an update is ready a notification says "AIM <version> is ready" with "AIM updates when you next quit AIM, or now with "Restart to update"." (or, with the switch off, "AIM updates when you choose "Restart to update"."); a click opens Settings. The button is **Restart to update to AIM <version>**.
- **Only after AIM has stopped.** An update installs only through AIM's own stop, which finishes the file it is copying however long that takes. Two things start it: **Restart to update** (the same question as Quit while an import runs; it installs and starts the new AIM), and your own Quit, from the tray or the window (with the switch on; it installs and starts nothing). With the switch off a quit installs nothing and the log says so (`<version> stays ready: automatic updates are off, so a quit installs nothing`); if a **Restart to update** had begun to put the new file in place (below), the quit waits for that copy to end and then removes it, so a quit never ends in the middle of a copy. **Restart to update looks first** whether the install can go ahead; when it cannot, AIM is not stopped: it keeps running and the pane says why. A stop of any other kind (a sign-out, a signal, an AIM that is ended) installs nothing, and a second launch's `--quit` never installs. Closing the "stopping" window while a restart-to-update is pending turns it into a plain quit.
- **If the install does not go ahead**, AIM quits as usual: an install that throws is logged (`aim: update: install of <version> failed: …`) and does not leave AIM stuck, and an AIM that is still running 10 seconds after an install was asked quits as usual with a line that says so. The new AIM waits up to 30 seconds for the old one to end before it starts. If the new AppImage's clean start (the one that keeps it from holding the old file's mount) cannot be made, AIM starts the new AppImage once more the plain way, so a quit never ends with no AIM started; `shell.log` has the line `aim: update: the clean start failed (<error>): starting the new AppImage the plain way`.
- **An AppImage update that cannot be installed changes nothing.** The AppImage updater deletes the old file as it installs, so AIM looks first, and installs only from a new file that is already whole in the AppImage's own folder (the AppImage item below). When that cannot be had, nothing is installed and the old AIM and its file stay as they are: the pane says "AIM could not update: <reason> Your AIM stays as it is, and AIM tries again later." with the button **Check for updates**, the log has one line (`aim: update: <version> is not installed: <detail>. The AppImage is not touched`), the new file that was being put in place is removed, and the next check (after 15 minutes, then every 6 hours) tries again, downloading the update again when the cache has lost it. The reasons, in the pane's words: "AIM lost track of the downloaded file.", "the downloaded file is gone.", "the downloaded file is not a file." and "the downloaded file is not the size it should be." (the cache lost or changed it); "AIM cannot look at the AppImage's folder."; "the disk that holds the AppImage has no room for the new version.", "AIM may not write next to its AppImage." and "AIM could not copy the new version next to its AppImage." (the new file could not be put beside the old one); "this copy of AIM cannot be told which file to move, so it cannot install the new version." (the update library inside this copy cannot be told which file to move; a build made with the library AIM was tested with does not have this). **A Restart to update that cannot install does not stop AIM**: it looks, and puts the new file in place, before it asks AIM to stop, so it keeps running with the line above. A **Quit** that has no new file in place yet puts it there after the stop (and waits for the copy), and if that fails it quits as usual with the old file whole.
- **The Windows installer** is run silently over the installed app, and shows no window: its own check of its file is turned off, because that check shows a "verifying installer" window whenever it takes more than a second, and the updater has already checked the file's SHA-512. It keeps what the install chose (the tools left out, the desktop shortcut, the start entry), asks AIM to stop the usual way, and starts the new AIM with `--updated`. Windows installs that are 1.19.30 or older have no updater: **install 1.20 by hand once**, as in [Upgrade](#upgrade).
- **The zip** only tells: it shows **Get AIM <version>** under "AIM <version> is out.", which opens the release's page in your browser, and no automatic switch.
- **The AppImage** replaces its own file with the next version's name in the same folder (an AppImage that you renamed so that its name holds no version number is replaced in place, under its own name), and the menu entry and the start entry follow ([The entries on Linux](#the-entries-on-linux)). Windows always downloads the whole installer; an AppImage first downloads only the parts of the file that changed, and falls back to the whole file when that cannot be done.
  - **Put in place first.** The updater deletes the old file before it moves the new one in, so AIM first puts the downloaded file into a folder of its own, `.aim-update-copy`, next to the AppImage, checks that it is whole (its size), and only then lets the updater replace the old file with it. When the update's download folder is on the same file system as the AppImage the file is renamed there and nothing is copied. Otherwise it is copied whole (a few seconds, and longer on a slow memory card; the pane says "Getting AIM <version> ready…", the window keeps answering, and a second press of the button starts nothing). `.aim-update-copy` is removed after the install, after a refusal and when AIM ends. **The update cache is emptied after a copy:** when the file had to be copied (another disk than the cache), the downloaded file, about the size of the AppImage, would otherwise stay in the updater's cache for good, so once the new file is in place AIM removes it and `shell.log` says `aim: update: removed the downloaded <version> from the update cache` (`aim: update: could not remove the downloaded <version> from the update cache: <reason>` if it cannot, and the update goes on). An update that is given up, refused or fails keeps its download, so the next try needs no new one; a file that was renamed into place leaves nothing in the cache.
  - **Room.** When the file is copied, the disk that holds the AppImage needs room for the whole new file beside the old one: an AppImage kept on a Steam Deck's SD card, with the download folder in the home folder, is such a case. With no room the pane says so ("the disk that holds the AppImage has no room for the new version.") and nothing is changed.
  - **Writable.** The AppImage and its folder must be writable. If not, the pane says "AIM cannot replace its own file here." beside **Get AIM <version>** (the release's page); it says the same when the file was moved or renamed while AIM runs. The install is looked at again when it is asked (Restart to update, or a quit), in case the folder became read-only after the download: AIM is then not stopped, the pane goes back to "AIM <version> is out." with the same line and button, and nothing is installed.
- Every line of the updater in the logs begins `aim: update: ` (in `shell.log`), and the updater library's own lines begin `aim: update: updater: `.

The release's files and how a release is made are in [versioning.md](versioning.md#the-github-release). The test switches `AIM_UPDATE_FEED` (a feed on `127.0.0.1`, `[::1]` or `localhost` only) and `AIM_UPDATE_TEST_ACT` are for the test runs and are not for you.

## Windows

AIM runs natively on Windows 10 and 11 (x64): the worker and the web server run directly on Node, started by `start.mjs`, with no Docker. It
covers card readers, USB and network cameras, the drop folder, browser uploads and rclone remotes. By hand on Windows 11 with the desktop app, one exFAT micro SD card in a USB reader has been imported from (20 of 20 files) and one camera, a Sony ZV-E10 over USB, has been imported from; no other reader, card or camera has been tried (the checks still to do are in [testing.md](testing.md#the-desktop-app)):

- **What this release delivers.** AIM starts, creates a private config folder, imports from a card reader (a USB card reader or stick that Windows mounts), a USB camera or phone, a network camera, a drop folder and a browser upload, starts the rclone
  remote source and says whether rclone is installed, takes a folder on a drive letter or a network share as a destination root, lists the
  programs it can use and which are missing, and stops cleanly (a running import finishes its file first) or, when it is ended outright, ends the
  tools it had started (with the helper below; a helper that dies ends AIM). The code paths for those are built, and tested on Windows with stand-ins. The programs that transforms and destinations start were run on a Windows 11 machine with the builds
  `corepack pnpm tools:fetch` downloads (ffmpeg 9.0.2, rclone 1.75.2, restic 0.19.1, dnglab 0.8.0, Hugin 2025.0.1 and ASC MHL 1.2), by the real-tool tests ([testing.md](testing.md#the-preflights)); no other build of them is promised. A real network share has not been tried.
- **The card reader** reads a card in place, as a drop folder is read, and Unmount ejects the volume; both are built and tested with a fake helper and without a card. An eject was tried by hand on one exFAT micro SD card in a USB reader on Windows 11: Unmount refused while a file was held and then ejected the card. Other readers and cards are not tried ([testing.md](testing.md#the-desktop-app)), so if a row says Windows would not let AIM eject a card, eject it in Windows. It needs the
  device helper ([below](#the-windows-helper)); what counts as a card is in [operations.md](operations.md#card-readers-on-windows).
- **The cameras** are two sources. **Camera (USB)** reads a camera or phone plugged in over USB in PTP or MTP (file transfer) mode through Windows Portable Devices, by the same second copy of `aim-helper.exe` that the card reader uses; it is
  added to a new Windows install, and an install made before it has to add it (Settings, Sources, Add source, Camera (USB)). **Network camera** reads a camera by address over PTP/IP with a client inside AIM and needs nothing installed. Both only read: a camera's card is read-only to AIM, and no command that
  writes, formats or deletes on a device is built in. **Both are built and tested with stand-ins (a fake helper, and a camera written from the protocol's own packet layouts). By hand on Windows 11, a Sony ZV-E10 over USB has been imported from; a phone over USB and a network camera have not been tried.** USB is the supported way for every maker; a Sony, and a current Nikon Z, are recorded as "not supported over the network; use USB"
  ([operations.md](operations.md#network-cameras-what-each-maker-needs)). Both need no tool from you; the USB camera needs the helper ([below](#the-windows-helper)).
- **Not yet.** The programs the transforms and some destinations start (ffmpeg, rclone, restic and the rest) come with a build
  folder only if you fetched them before you built it: one command fetches them ([Tools on Windows](#tools-on-windows)), and `build:app` copies what was fetched into the folder. The Windows desktop app carries its tools and its own Node, so a fresh machine needs nothing else ([The desktop app](#the-desktop-app); built in `v1.19.1`; a script has run the unpacked app; `v1.19.6` gives Hugin and dnglab the Microsoft runtime files they need, checked on one clean Windows 11 test machine and not on any other PC). The Linux desktop app carries its tools and its own Node the same way ([The Linux desktop app](#the-linux-desktop-app)); on a Linux server the server image is the way to run AIM.
- **Not offered.** A Windows service does not exist. An installer exists only as the desktop app's, which is published on GitHub Releases ([The desktop app](#the-desktop-app)). There is no Windows container image any more (`v1.18.2` to `v1.18.6` built one; `v1.19.0` removed it: [The two images](#the-two-images)). macOS and Windows on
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

`build:app` takes under a minute on an ordinary PC when the clone had been built once before (the whole native smoke, which includes this build and also encodes a clip, took about 1.5 minutes there); a first build, and `corepack pnpm install`, take longer. It builds the web app and the worker, deploys the worker with its production dependencies, compiles the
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
| Config folder: the database, the settings, the worker token, thumbnails (`thumbs\by-checksum`, and `thumbs\tmp` while they are made), work files, `plugins\`, `scripts\`, `tools\` | `%ProgramData%\AIM` (`C:\ProgramData\AIM` when `ProgramData` is missing) | `AIM_CONFIG_DIR` |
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
fetches the programs into the clone ([Tools on Windows](#tools-on-windows)); elsewhere you install them, and the image carries them. On Linux the same command fetches the manifest's Linux tools (`linux-x64` and `linux-arm64`: AIM's own Node, ffmpeg and ffprobe, rclone, restic, dnglab, the Hugin set, gphoto2 and Perl) when the machine has `tar`, `gzip`, `xz`, `bzip2` and `dpkg-deb` in `/usr/bin`, `/bin` or `/usr/local/bin` (it says which Debian package to install when one is missing). Where each comes from: the Hugin programs are Hugin 2019.2.0 as 82 packages (81 on arm64) of Ubuntu 20.04, because Ubuntu 22.04 has no Hugin; gphoto2 2.5.27 with its libraries and drivers (57 packages, 56 on arm64) and the Perl that runs ExifTool (9 packages) are from Ubuntu 22.04, each count including `base-files`, which is there for the common licence texts only (`usr/share/common-licenses`); all of them are taken from one snapshot archive of Ubuntu, and a build of the Linux app puts them inside the AppImage ([The Linux desktop app](#the-linux-desktop-app)). `corepack pnpm tools:elf-needs <folder>` reads every program of a fetched folder and fails when one asks more of the system than glibc 2.35 (Ubuntu 22.04's), the floor the AppImage promises; the AppImage build runs it on the whole unpacked app. The real-tool lane image does the fetch when it is built (`/opt/aim-tools/linux-<arch>`, [testing.md](testing.md#the-preflights)). Settings has a Tools section that says which are found and which
features a missing one turns off ([operations.md](operations.md#tools)).

For each name AIM looks in its tools folder first, then at what ships with AIM (the Immich CLI package, and in a desktop app or a build folder the programs `tools:fetch` put in `tools\<system>-<architecture>`), then on `PATH`. **A program that ships with a build is never looked for on `PATH`**: the build writes the list of what it ships (`shipped-programs.txt`, one name a line, in that folder), and a listed program missing from the install reads as missing even when a copy of the same name is on `PATH`, because a copy there is the system's and not the one AIM was built and tested with. Your own tools folder still comes first, so a copy you put there counts. [operations.md](operations.md#the-tools-folder) has the exceptions on Windows.
The tools folder is `tools\` in the config folder
(`%ProgramData%\AIM\tools`) unless `AIM_TOOLS_DIR` names another. Unzip a program into it, or into a folder of its own inside it (for
example `tools\ffmpeg\bin\ffmpeg.exe`, `tools\hugin\hugin_executor.exe`): AIM looks in the folder itself, in each folder directly inside it
and in each of their `bin` folders, and the first match wins. The details, the `.cmd` shim rule and the Immich CLI are in
[operations.md](operations.md#the-tools-folder). On Windows, [Tools on Windows](#tools-on-windows) below says what the fetch command downloads and where each program ends up.

### Tools on Windows

Some features start programs of other projects: ffmpeg (thumbnails, video, timelapse), rclone, restic, dnglab (DNG conversion) and Hugin (HDR merge, focus stack,
panorama). On Windows **one command fetches them**, pinned and hash-checked, into AIM's own folder, and AIM finds them there: no checklist, no change to `PATH`, and the command never asks for
administrator rights (Hugin's installer unpacked without them on one Windows 11 PC, the only PC that is known for).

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
- It downloads the licence text of ffmpeg, rclone, restic and dnglab beside the program, from the URL the manifest lists for it (`licenceFiles`), and checks its SHA-256 and size the same way. Hugin's two texts come with its installer and have no URL of their own. A downloaded text's URL names its program's version (ffmpeg's, the commit of the source), so a version bump reads each text again at its new URL and checks its `sha256` and `size` again; they change only when the text does.
- A second run skips what is already there (the folder carries a marker with the archive's hash). A folder that is there but is not what the manifest says (yours, another
  version, a missing program) is refused with a message and is never overwritten or deleted. A folder fetched before AIM kept the licence texts is not fetched again: the texts the fetch downloads (ffmpeg's, rclone's, restic's and dnglab's) are added to it without a new download of the program, and the run says `<version>: already in place (<folder>); its licence texts were added`. Hugin's two texts come with its installer, so a folder fetched before already holds them. A folder that lacks a text its own download carries is refused like any other that is not what the manifest says: delete it and run the command again, or pass `--replace`. The same goes for a Hugin, gphoto2 or Perl set that lacks the copyright file of a package whose own file stayed (`usr/share/doc/<package>/copyright`): it reads as different (`lacks its licence text usr/share/doc/<package>/copyright although its marker says it is complete`) and the AppImage build's `--replace` fetches it again, as for a missing common text. `--replace` is for a build that owns its folder (the AppImage build's tools volume): a folder that is there but is not what the manifest says is removed and fetched again, and a folder that is in place is never touched.
- It never starts a program it downloaded, never changes `PATH` or the registry itself, and never asks for administrator rights. Two programs it starts are not under its control, and are said plainly: your Python's `pip` (ascmhl, below) and Windows' own installer, `msiexec` (Hugin, below), each by its full path.
- It reads the archive once into memory, checks its size and SHA-256 on those bytes and unpacks those same bytes: a file swapped on disk after the check cannot be what is unpacked. A second run at the same time stops with a message (a lock file in `vendor\tools\win32-x64`; a lock left by a killed run is recognised as stale by its process's identity, not by the pid alone). It refuses to fetch while `NODE_TLS_REJECT_UNAUTHORIZED=0` is set, which would turn certificate checking off.
- **It checks what every Windows program it unpacked needs to start** (`scripts\pe-needs.mjs`). Each program of a zip or installer tool (ffmpeg, rclone, restic, dnglab, Hugin, and AIM's own Node) is read, before the marker is written: the load-time DLLs it imports must be **in its own folder** (and what those DLLs import in turn) **or Windows' own** (the `api-ms-win-*` and `ext-ms-*` sets and a list of 35 DLLs in `scripts\pe-needs.mjs`: 34 read from a fresh Windows 11 and `dnsapi.dll`, which joined with `1.19.9`); a DLL of Microsoft's Visual C++ redistributable families (`vcruntime*`, `msvcp*`, `vcomp*`, `concrt*`, `vccorlib*`, `mfc*`, `atl*`) is never taken as Windows' own. A program that needs one that is neither is refused, with its name and the DLLs: an installer tool (Hugin) is "did not unpack", an archive tool fails. The reason is that without this check a PC that happens to have Microsoft's Visual C++ runtime (any PC that ever installed a game or a Python) passes every gate, and a fresh Windows does not: Hugin's programs exited `3221225781` (0xC0000135, "a DLL it needs is missing") on a test machine. A DLL that is only delay-loaded is not a failure: the fetch's own check does not report it, and `corepack pnpm tools:pe-needs` prints one `note` line for it. `corepack pnpm tools:pe-needs` runs the same reading over the tools folder already in place (`--dir=<folder>` names another), and `preflight:lane:native` runs it before it asks any tool.
- It prints one line per tool and a summary, and exits 0 only when every requested tool is in place (1 when one is not, 2 for a bad command line).

AIM's own Node (the desktop app's, pinned beside the tools in the manifest and not a tool: it is in no tools report) is fetched with the others and alone by `--only=node`; `--to=<folder>` names the platform's folder of fetched tools (the folder `AIM_BUNDLED_TOOLS_DIR` names) when it is not the clone's own `vendor\tools\win32-x64`.

Options: `--only=ffmpeg,rclone` fetches just those; `--skip=hugin` fetches all but those; `--dry-run` says what it would fetch, from where and how large, and changes nothing; `--from=<folder>` uses files already
downloaded; `--replace` removes a folder that is there but differs and fetches it again (for a build that owns its folder); `--python=<python.exe>` names the Python for ascmhl.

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
[THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md); whether a release may carry these programs publicly, which the desktop app does, is the releases sprint's question.

**Where the programs go.** `vendor\tools\win32-x64\<tool>\` in the clone (git and Docker ignore `vendor`). AIM's worker looks for a program in the tools folder first (your own
builds: `%ProgramData%\AIM\tools`, or `AIM_TOOLS_DIR`), then in this bundled folder, then on `PATH`. It knows the bundled folder by its own position: `vendor\tools\win32-x64` three folders above
the worker's code in a clone, `tools\win32-x64` two folders above `worker\dist` in a build folder; it never searches up the tree and never reads the working folder, and only Windows on x64, Linux on x64 and Linux on arm64 have a
bundled place by position (`tools\linux-x64` or `tools\linux-arm64` in the same two places, `vendor/tools/linux-<arch>` in a clone that fetched its tools; the Docker image and every other system have none, whatever folder is there). `corepack pnpm build:app` copies the tools a build ships into `tools\win32-x64\` of the build folder (a big file is a hard link where the volume allows, so
nothing large is copied; after a build `dist\aim\tools` holds links or copies of what is in `vendor\tools`), and a built AIM finds them there the same way; the test-only ascmhl is never copied. `AIM_BUNDLED_TOOLS_DIR` names another bundled
folder on any system (set to nothing: none).

**Hugin is the one tool that is not merely unpacked.** Its only Windows file is an installer (MSI), so the command runs Windows' own installer on it, `msiexec /a`, in its copy-the-files mode, into a temporary folder inside the clone, and keeps the folder that holds Hugin's programs (the nine
the gate asks for, and `nona`, which `hugin_executor` starts, are checked). What that means, said plainly:

- Just before it starts msiexec the command prints what it is about to run, that the file's SHA-256 matched, that an installer can run steps of its own with your rights, that this is the same trust as installing Hugin yourself, and how to skip it. msiexec is started from a copy of the verified file in the command's own folder, re-hashed right before it starts, and by the path under the Windows directory that the process loader reports (not from `SystemRoot` or any variable).
- Known: the program is `msiexec`, started without elevation, with a timeout of 10 minutes; at the timeout the command ends the program and the descendants the process list proves are its own (the product's tree end, with no `/T`, never by image name: it passes no handle and no spawn bound, so the program is ended by its pid when the list matches it, or by its pid alone when the list cannot be read, and the entry is accepted if it began before the timeout, a weaker test than a tool's; a program that has already exited when the timeout comes is left alone) and removes the unpack folder. The Windows Installer service, a system service that msiexec may have asked to do part of the work, is not a child of it, is never touched, and may finish or time out by itself.
- What is not known: whether the MSI has steps of its own in its administrative sequence (they would run with your rights); whether the administrative mode writes anything outside the folder it is given (registry, installer logs); whether Windows allows it without administrator rights for this MSI: it did on one Windows 11 PC, from a normal account, and that is the only PC it is known for; elsewhere it is not known until it is
  run (a refusal reads 1925 or 740 and is reported). The size and entry limits are checked after msiexec has finished, so they do not bound the disk during the run.
- **It keeps Microsoft's Visual C++ runtime files that Hugin's installer carries** (Microsoft Visual C++ Runtime 2015-2022: `vcruntime140.dll`, `vcruntime140_1.dll`, `msvcp140.dll`, `vcomp140.dll`, named in the manifest's `runtime` entry of Hugin). Hugin's programs import them and Windows does not carry them, so a Hugin without them starts only on a PC that has a Visual C++ runtime of its own. The Hugin project's installer source merges Microsoft's two merge modules (`Microsoft_VC143_CRT_x64.msm`, `Microsoft_VC143_OpenMP_x64.msm`) into the MSI, so the MSI was expected to carry the files (it does, below); an administrative install is expected to put a merge module's files in a directory of the image outside the folder the command keeps, which is why the command searches the whole image outside the kept folder. **Seen on a clean Windows 11 test machine:** the MSI holds all four, in a folder `System64` of the image (`vcruntime140.dll` 124544 bytes, `vcruntime140_1.dll` 49792, `msvcp140.dll` 557728, `vcomp140.dll` 193152). After `msiexec` and before the folder is moved, the command looks for each name (exact name, any case, no link followed, to the same depth as the root search) in the unpacked installer **outside** the kept folder, takes only an x64 PE file, treats several files with the same bytes as one, and copies it into Hugin's `bin`, beside the programs, where Windows looks first. Nothing else is downloaded for them (they come out of the MSI whose SHA-256 already matched), nothing is copied from the PC's own `System32` (another version, and not pinned by the manifest), no Microsoft installer is run and no administrator rights are asked for. A file of that name already in `bin` is left alone and said; a name that is nowhere, or two x64 files of one name that differ in bytes, make the installer "did not unpack", with the file named and the places of the image's `.dll` files listed. The marker records each file (its name, where in the installer it was found, size and SHA-256), and one line names them. **Known and not known:** known, from a fetch on a Windows 11 with no Visual C++ runtime and from nowhere else: the MSI the manifest pins holds the four files, in `System64`, and the fetch kept them. Not known: a fetch on any other PC; the MSI is still not kept after a fetch, and when a fetch fails its reason says what the image holds. The files are Microsoft's, under [Microsoft's licence terms](https://visualstudio.microsoft.com/license-terms/vs2022-cruntime/) ([THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md)).
- **dnglab gets `vcruntime140.dll` beside its program too: the same file, taken from Hugin's folder in a last pass.** `dnglab.exe` 0.8.0 imports `VCRUNTIME140.dll` at load time and its zip carries only `dnglab.exe` (the build agent started it only because some other folder on `PATH` held a copy), so the manifest gives dnglab a `runtime` that names the file and `fromTool: hugin`. After every tool has been handled, on every run (also with `--only` or `--skip`, also when everything was already there), the command gives each tool that is in place and borrows such a file its copy: Hugin must be in place and current, with its marker recording the file; the source, `hugin\bin\vcruntime140.dll`, must lie on a way with no link, be a regular file and an x64 PE image, and hash to what Hugin's marker recorded when Hugin was fetched (that is what is checked: a change to the file alone is caught, and the marker is the user's own file, so there is no new pin in the manifest); the destination is checked down every folder for a link, the file is copied with the exclusive flag, a file already there with the same bytes is left alone, and one with other bytes is refused and never overwritten. dnglab's marker then records `runtime: [{ name, from: "hugin", size, sha256 }]` (written atomically, only when it changes), one line per kept file says where it came from and links Microsoft's licence page, and dnglab's programs are read by the guard, strictly. A second run copies and rewrites nothing; a recorded file that is gone is copied again; `--dry-run` says what the pass would do and changes nothing. The pass is for Windows (nothing is read or written for another platform's folder); the tool's own folder, and Hugin's, are checked for a link from the tools folder down, and a folder that is a link is refused (the fetch's general view of a tool folder that is a link is unchanged); an error in the pass (a busy file, a refused write) makes that tool \"failed\" with the error named, the summary and the other tools' results stay, and a file the pass copied in that run is removed again, so the folder is as it was. **Hugin not in place** (left out with `--skip`, did not unpack, or a folder that is not current): dnglab stays as it is, the pass says what it lacks, that the file comes from Hugin's installer, that dnglab starts only on a PC that has Microsoft's Visual C++ runtime until then, and to run `corepack pnpm tools:fetch` once Hugin is in place (for an old Hugin folder that is not current it gives Hugin's own fix first: delete the folder, then fetch it), and the command exits 1 ("not ready") like any tool that is not in place. dnglab's own fetch step does not fail on the borrowed name (it says in a progress line that the file comes with hugin and is placed at the end of the command); no other name is waived anywhere. A dnglab folder fetched before this (2026-11-17) is **completed** by the pass once Hugin is in place: no download of dnglab, nothing to delete.
- **A Hugin folder fetched before this** (its marker names none of the four files) is not current: `tools:fetch` refuses it ("was fetched before AIM kept the Microsoft Visual C++ Runtime 2015-2022 files") and leaves it alone, like any folder that is not what the manifest says. Delete `vendor\tools\win32-x64\hugin`, then run `corepack pnpm tools:fetch --only=hugin`. Until then `corepack pnpm tools:pe-needs` (and so `preflight:lane:native`) names the four DLLs for each Hugin program on any PC, one that has the runtime installed included.
- **`build:app` places the same files a third place: beside a native module of the app folder that imports them** (since `1.19.9`; with the files placed the web answered on a clean test machine: [To 1.19.x](#to-119x)). Without them the web's password module, `@node-rs/argon2`, whose Windows binding imports `VCRUNTIME140.dll` and `VCRUNTIME140_1.dll`, could not load on a PC with no Visual C++ runtime, so the app's web never answered and AIM showed its failure page after three minutes. `build:app` now copies those two files beside the binding (and the files an import of the web's sharp binding needs from the worker's copy of the same module and version) from Hugin's folder, checked as dnglab's borrowed file is (no link on the way, a regular x64 file, the bytes Hugin's marker recorded), and never over a file that is there; the same reading of every `.node` file's imports decides what is placed, and another unmet import fails the build. So the tools folder must hold a current Hugin when the folder for a PC with nothing but Windows is built; with one fetched before the fetch kept the files, `build:app` says so and goes on, and `build:desktop` and `preflight:native` refuse ("delete the folder of hugin under the tools folder, then run `corepack pnpm tools:fetch --only=hugin`", with `--to=<folder>` added when `AIM_BUNDLED_TOOLS_DIR` names the folder).
- When it does not work (or the path of the clone holds a space, which msiexec's syntax cannot take), the command says why, keeps msiexec's log as `vendor\tools\win32-x64\hugin-msi.log`, goes on with the others, exits 1 and records the state: Settings then shows Hugin's three transforms (HDR, focus stack, panorama) as "Not available on Windows", and the native gate skips their four suites for that reason only. A Hugin that was never fetched is not that state: it is a missing tool, counted as missing, and Settings says to run the command. A Hugin of your own in the tools folder (`%ProgramData%\AIM\tools\hugin\bin`) is used instead.

**ascmhl** is only used by the tests (AIM writes ASC MHL manifests itself). It needs Python 3.11 or later on `PATH` (the Microsoft Store's stub is skipped) or `--python=<python.exe>`;
without one the command says so and reports ascmhl as not fetched. It makes a private environment in `vendor\tools\win32-x64\ascmhl-env` and installs from `scripts\ascmhl-requirements.txt`
with `--isolated --no-cache-dir --require-hashes --only-binary=:all:`, so only hash-pinned wheels are installed and nothing is built, and pip keeps no cache. pip runs in an environment the command builds: every `PIP_` variable is removed and `PIP_CONFIG_FILE` is set to the null device (`nul`), which makes pip load no configuration file at all, the machine-wide `pip.ini` and a per-environment one included (checked with `pip config debug` against a stand-in file). What can still apply to pip is what is not a pip setting, for example the standard proxy and certificate variables (`HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY`, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`), Windows' own proxy settings and the Windows certificate store, which are kept so that a network behind a proxy still works. All of them only steer the connection; `--require-hashes` decides what is installed. A Python or pip step that runs past its limit is ended together with everything it started (the process tree). Whatever index pip is pointed at, a file whose hash is not in `scripts\ascmhl-requirements.txt` is refused. pip downloads from PyPI. The environment is made at its final place, with a marker file beside it while it is built, because pip's launchers hold the environment's own path; a run that fails or is killed leaves that marker and the next run removes the half-made environment. The environment
holds absolute paths, so it stays where it was made.

**Remove everything it fetched:** delete the folder `vendor\tools`. Besides that folder the command writes nothing of its own: pip keeps no cache and loads no configuration file (see ascmhl above); its scratch folders (removed when it ends) are in your temp folder, and the command's own temporary folder and msiexec's log are inside `vendor\tools`. It does not control what the two programs it starts write elsewhere (Windows Installer's own logs, for one). After `build:app`, `dist\aim\tools` holds links or copies of the shipped tools: delete `dist\aim` as well (deleting `vendor\tools` does not free the disk of a file that is also linked from there).

**What the programs need to start:** `corepack pnpm tools:pe-needs` reads the import tables of the fetched programs (the guard above) and prints one line per tool: `ok`, `NEEDS` with the program and the DLLs that are neither beside it nor Windows' own, `note` for a program's delay-loaded DLLs that are nowhere (not a failure), or `not in place` (there is no folder; a folder that exists is checked whether or not it has a marker). Exit 1 when a program needs a DLL it will not find, and the error says the one command for each such tool. **The guard is strict: there is no way to accept a gap** (an earlier build of it let the manifest accept dnglab's `VCRUNTIME140.dll`; dnglab now carries it, see above). `corepack pnpm build:app` (and so `build:desktop`) runs the same guard over the tools it placed, and AIM's own Node when the build carries it, in the build folder, after the copy, and fails the build with the guard's lines and the command per tool, so a build never packages a Windows program the guard refuses (an old Hugin folder fails it until Hugin is fetched again). A program that cannot start for that reason is reported as "Windows could not start it: a DLL it needs is missing (0xC0000135)" with the number kept, by the real-tool gate and by the worker's job logs.

**Check the result:** `node scripts\assert-lane-tools.mjs --host` asks each program, the way AIM finds it, and prints where it was found; on a Windows PC the gate that runs the real-tool
tests against them is `corepack pnpm preflight:lane:native` ([testing.md](testing.md#the-preflights)). A tool that is missing is reported as `MISSING` with the one command
that fetches it. A complete fetch is checked by `node scripts\assert-lane-tools.mjs --host`; `corepack pnpm preflight:lane:native` then runs the real-tool suites, and a failure there is a failing test, not a fetch failure. In a clone, both commands and `corepack pnpm preflight:native` find the fetched programs in `vendor\tools`; another checkout that has fetched nothing (a clean clone for a gate, say) finds them only when `AIM_BUNDLED_TOOLS_DIR` names a fetched `vendor\tools\win32-x64` folder in the shell that starts the command, and otherwise stops at once saying which programs it cannot find.

The table is the list of programs: for each, the Windows build AIM is tested with, how its version compares with the release the repo's `Dockerfile` pins for the Linux image, what the command does
for it, and where AIM finds the file. All of them are 64-bit builds for Windows 10 or 11 on Intel or AMD.

| Group | Programs and what AIM uses them for | Windows build | Version (the Dockerfile's pin) | What `tools:fetch` does | Where AIM finds it |
| --- | --- | --- | --- | --- | --- |
| ffmpeg, ffprobe | `ffmpeg`, `ffprobe`: video thumbnails, the video and timelapse transforms | **third-party build** by gyan.dev (ffmpeg.org publishes source only), its "essentials" zip; GPL | 9.0.2 (no pin: the image has Debian's 5.1; the real-tool tests ran AIM's ffmpeg arguments against 9.0.2 on a Windows 11 PC, and the timelapse needed two additions there, below) | downloads the zip, takes `ffmpeg.exe` and `ffprobe.exe` | `vendor\tools\win32-x64\ffmpeg\bin\` |
| rclone | `rclone`: the rclone source and exporter, and restic's `rclone:` repositories | the rclone project's own build, a zip | 1.75.2 (the pin) | downloads the zip, takes `rclone.exe` | `vendor\tools\win32-x64\rclone\rclone.exe` |
| restic | `restic`: the Restic exporter | the restic project's build, a zip with one exe | 0.19.1 (the pin) | downloads the zip and stores its exe as `restic.exe` (AIM looks for that name) | `vendor\tools\win32-x64\restic\restic.exe` |
| dnglab | `dnglab`: the DNG conversion transform | the dnglab project's build, a zip | 0.8.0 (the pin) | downloads the zip, takes `dnglab.exe` and the files beside it; once Hugin is in place the last pass of the command adds Microsoft's `vcruntime140.dll`, the same file Hugin's installer carries (see Hugin above) | `vendor\tools\win32-x64\dnglab\dnglab.exe` |
| Hugin | `align_image_stack`, `enfuse` (HDR merge, focus stack); `pto_gen`, `cpfind`, `cpclean`, `autooptimiser`, `pano_modify`, `hugin_executor` (panorama); `enblend` (panorama blend) | the Hugin project's Windows installer, an MSI (no zip exists) | 2025.0.1 (no pin: the image has Debian's `hugin-tools`, `enfuse` and `enblend`) | downloads the MSI and runs Windows' installer on it (`msiexec /a`, copy-the-files mode; see Hugin above), keeps the four Visual C++ runtime files the installer carries beside the programs, and checks what the programs need; when that does not work the transforms read "Not available on Windows" | `vendor\tools\win32-x64\hugin\bin\` |
| ascmhl | `ascmhl`, `ascmhl-debug`: the real-tool tests of the ASC MHL manifest; AIM itself writes manifests without it | the PyPI package `ascmhl`, a pure-Python wheel (Python 3.11 or later) | 1.2 (the pin, with the hashes in `scripts\ascmhl-requirements.txt`) | makes a private environment and runs `pip install --only-binary=:all: --require-hashes -r scripts\ascmhl-requirements.txt` in it (the file also holds `colorama`, which only Windows installs), then copies pip's two launchers | `vendor\tools\win32-x64\ascmhl\bin\ascmhl.exe`, `ascmhl-debug.exe` (they start the environment's Python by its full path) |
| Immich CLI | `immich`: the Immich (CLI) exporter | the Immich project's npm package `@immich/cli`, **shipped inside AIM** as a dependency of the worker (AGPL-3.0; AIM starts it as a separate program with its own Node) | 3.3.5 (the pin: the `Dockerfile`'s `ARG IMMICH_CLI_VERSION` and the worker's `package.json` name one release; the CLI's major follows the Immich server's) | nothing: it is already in the clone's `pnpm install`. To use another release (a server of another major): `npm install -g --prefix "$env:ProgramData\AIM\tools\immich" @immich/cli@<release>`, which leaves a global CLI alone | `worker\node_modules\@immich\cli\bin\immich` in the AIM folder (`apps\worker\node_modules\@immich\cli\bin\immich` in a clone), used after the tools folder and before `PATH`; a copy in the tools folder (`tools\immich\immich.cmd` when put there with the npm line) is read first and wins: a shim AIM never runs itself, so the exporter starts AIM's own Node on the package's entry beside it |
| exiftool | `exiftool`: capture dates and camera data | comes inside AIM (`exiftool-vendored.exe`) | 13.59.3 (the Linux image has the same release) | nothing to fetch | inside the install |
| aim-helper | `aim-helper.exe`: ends what AIM started when AIM dies; lists the card-reader volumes and ejects one; lists and copies the files of USB cameras | **built with AIM** from `tools\win-helper` by the C# compiler that ships with Windows (`corepack pnpm build:app` does it); **never installed and never fetched**; Windows only (no row on any other system) | not versioned apart from AIM | nothing to fetch | `helper\aim-helper.exe` in the build folder, or the absolute path in `AIM_HELPER_PATH`; found by that path only, never in the tools folder or on `PATH`. Settings, Tools shows it as "Found at …", or "Missing from this AIM build" with the Card reader and Camera (USB) it is needed by ([The Windows helper](#the-windows-helper)) |

**Not available on Windows:** `lsblk`, `blkid`, `mount`, `umount`, `blockdev` (the Block source: card readers are the Card reader source on Windows), `udisksctl` (the Card reader source of a Linux desktop, which mounts a card read-only and ejects it through the desktop's disk service; on Windows the helper does that), `perl` (the Perl the Linux desktop app ships to run ExifTool; the Windows app's ExifTool is a program of its own and needs none) and `gphoto2` (the Camera (PTP/MTP) source of Linux: on Windows a USB camera is the Camera (USB) source, which needs no program of yours but `aim-helper.exe`, and a network camera is the Network camera source, which needs none). Settings shows them as "Not available on Windows" and does not count them as missing. Hugin's tools read the same way when the fetch recorded that Hugin did not unpack (a Hugin that was never fetched is a missing tool).

- **The tools folder** is `%ProgramData%\AIM\tools` (or `AIM_TOOLS_DIR`) and stays for your own builds: a program in it is used before the fetched one. AIM looks inside a
  folder directly in the tools folder and in its `bin` folder, so a folder junction (made with `New-Item -ItemType Junction`, which needs no administrator rights) to an install of
  yours is read like a folder placed there. Start AIM once before you make the folder, so AIM creates `%ProgramData%\AIM` as a private folder, or set `AIM_TOOLS_DIR` to a folder of your
  own. Remove a link with `cmd /c rmdir "<the link>"`, which removes the link and never what it points to. If PowerShell says "running scripts is disabled" for `npm`, use `npm.cmd`
  (and `immich.cmd`): the policy refuses the `.ps1` scripts npm installs, not the `.cmd` ones.
- **Software encoding only.** The ffmpeg build lists hardware encoders, but the video transform's hardware option needs a Linux render device, so on Windows the video transform encodes with x264 in software whatever that option says. When the option is on, the job log carries one warning line, `Hardware encoding (vaapi) is not available: VAAPI and QSV need a Linux render device, which Windows does not have; encoding in software` (`qsv` in place of `vaapi` when that is the option), and the setting's own text in Settings begins "Linux only".
- **Restic and rclone.** A restic repository `rclone:` is started with the rclone AIM found: when that one is in the tools folder or the bundled folder AIM tells restic its path; when it is on `PATH`, restic finds it itself.
  restic prints each file it saved as a snapshot path, which on Windows is not the path AIM sent (`C:\Users\me\a.jpg` is `/C/Users/me/a.jpg`); AIM maps it back before it decides a file was saved. The paths in a snapshot keep the drive letter, which can change
  between plugs of a card, so a snapshot's paths are not stable; restic's de-duplication is by content and is not affected ([operations.md](operations.md#restic-on-windows)).
- **Two ffmpeg 9 and Hugin 2025 differences, handled the same way on every system since `v1.19.0`.** For the timelapse, ffmpeg 9 tags a video made from JPEG frames as full range and adds a frame at some frame rates, so AIM always adds `scale=out_range=tv` and `-frames:v <the number of pictures>` (the image's Debian ffmpeg 5.1 shows neither problem and makes the same video with them; before `v1.19.0` the two arguments were added on Windows only). The alignment (`align_image_stack`, which the focus stack and the HDR merge run) with Hugin 2025.0.1 fails on a bracket whose frames grow slightly from step to step unless it is allowed a larger control-point error (`-t 5`), and the image's Hugin 2022 fits it with the default. So every alignment is run without `-t` first and, when that run does not succeed (it exits with an error, it runs past its bound, or it exits 0 and writes a different number of aligned pictures than there are shots, which is what Hugin on Windows does with a frame it cannot read), once more with `-t 5` under 20 minutes. Since `v1.19.13` the first run's bound is scaled to the pictures, `min(20 minutes, max(2 minutes, 10 x 312 ms x megapixels x shots))` (312 ms per megapixel per shot is the slowest ending run of 32 measured with Hugin 2022 in the lane image; one picture whose size cannot be read gives the first run the 20 minutes as before), and the retry keeps the 20 minutes. A cancel starts no second run, and neither does a missing program. A stack that times out twice therefore takes up to 26.2 minutes before it is reported for 5 shots of 24 MP (374.4 s and 20 minutes), and up to 40 minutes for a bracket whose picture sizes cannot be read; what the job log says is in [operations.md](operations.md#focus-stacking). These are measured on the one build of each program the fetch command downloads (and on Debian's in the Linux lane), and are not promised for another.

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

- **Ctrl+C** in AIM's console. The supervisor asks the worker to stop through its own loopback route, and the worker lets a running
  import finish the file it is copying (since `1.19.25`, however long that takes while an exporter is sending it; it was 30 seconds), ends what is still running (as its files say, or `failed (interrupted)`) and exits. Then the web server is
  ended and the console prompt returns. In a shell that ignores Ctrl+C, use **Ctrl+Break**, or the stop command.
- **`node start.mjs stop`**, from another console in the build folder. It finds the running AIM through `aim.lock` and asks the same way,
  then waits up to 45 seconds for it to be gone. Since `1.19.25`, while a job is running (it asks the worker, from 2 seconds on and then every 5) it goes on waiting and says once either "AIM is finishing the file it is copying, which can take a while. Ctrl+C stops waiting here; AIM goes on stopping." (a job that is copying or uploading a named file; each such look counts its 45 seconds again) or "AIM is still stopping a running import. Ctrl+C stops waiting here; AIM goes on stopping." (a job listed with no such file; its 45 seconds are not extended, and the worker ends a quiet stop after 30 seconds of quiet plus a few seconds to close). It prints `AIM stopped` and exits 0; it prints `AIM is not running` (no lock, a lock whose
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
  **A limit:** any local account can list `\\.\pipe\` and read a running AIM's token, so after that AIM has ended another account could listen on the same name and make the next start refuse with code 3; the remedy is the same, delete `aim.lock` and end that account's process (Node cannot set a pipe's access list). A pipe that fails while AIM runs is logged, and the next start may then take the lock over that running AIM. A real Fast Startup shut-down has not yet been tried.

### A native run on Linux

`node start.mjs` also runs on Linux outside the image (the native smoke test does it), but running AIM that way, from a checkout or a build folder, is not a supported install (the AppImage is the supported native install on Linux, [The Linux desktop app](#the-linux-desktop-app)). On Windows the tools end with AIM, however it is ended (the helper's job). On native Linux and macOS (macOS runs the same code and has not been tried on a Mac) a worker that is
ended outright (SIGKILL) can leave things running. A killed supervisor leaves nothing since `v1.19.0`: off Windows the supervisor gives the worker and the web server a pipe as their standard input and sets `AIM_PARENT_WATCH=1` for them (a variable the supervisor sets, not one to set yourself); when the supervisor ends, however it ends, the pipe ends, the worker stops as it does for SIGTERM (a running import finishes its file first, then the lock is released) and the web server exits at once. The web server is started through `web-entry.mjs`, which sits beside `start.mjs` and holds that watch. Before `v1.19.0` a killed supervisor left the worker (which kept `aim.lock`, so the next start said "AIM is already running on this config folder") and the web server (which kept its port). A killed worker can still leave the programs it had started: an ffmpeg that was encoding, and rclone's service, which holds its port (5572) until you end it, so the next start meets a held port. End them yourself. Docker is not affected: the image's init ends everything when the container stops.
A normal stop, `node start.mjs stop`, leaves nothing on Linux or on Windows, and that is what the native smoke checks, with an encode running. (The smoke also ends the supervisor, the worker and, on Windows, the helper outright with an encode running. On Windows it requires that nothing is left. On Linux a killed worker may leave only the tools it started itself, the ffmpeg and rclone's service: those it reports and ends, and it fails if anything else survived; for a killed supervisor it requires that nothing is left within 15 seconds, the time an orderly stop is given. A test that runs on Linux only, with the real worker and the real web entry, kills the supervisor with SIGKILL and requires the same.)

### Reaching AIM from other computers

(The desktop app does this with its own switch, Settings, Desktop app, Other devices, and ignores `HOSTNAME`: [Other devices](#other-devices).) A native run listens on `127.0.0.1`, which only this PC can reach. To open it to your network, set `HOSTNAME` for the web server before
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

The desktop apps (an installer and a window for Windows 10 and 11 x64, built in `v1.19.1`, and an AppImage for Linux, x64 and arm64, since 1.20) start AIM with a few switches of the server, which `v1.19.0` built. They are documented here because they are real, they can be set by hand, and they change nothing at all while unset. Nothing here makes AIM a desktop program by itself: there is no window, no tray and no installer in them, and `AIM_DESKTOP=1` changes which folders AIM uses and, on Linux, how a card is read ([Card readers on a Linux desktop](#card-readers-on-a-linux-desktop)), and it is for Windows and Linux: a worker started with it on macOS exits 1 with "The AIM desktop app runs on Windows and Linux. On this system, run the server image (docker)." What the app sets, and which of them a variable of yours can replace, is in [The switches of the server under the app](#the-switches-of-the-server-under-the-app).

| Variable | What it does |
| --- | --- |
| `AIM_DESKTOP` | Exactly `1` makes the run behave as a per-user desktop install; any other value, or none, does not. It is the only thing that does: nothing is guessed from the user's id, a display or a container. It changes the **default folders** and the **default allowed folders**, below. |
| `AIM_IMPORT_ROOT` | The default import folder: the folder a new Folder or Manifest destination starts with, and the allowed folder when `AIM_ALLOWED_ROOTS` lists none. A value with spaces around it is trimmed and a blank value is the same as none. It is honoured in every mode and on every system, with or without `AIM_DESKTOP`. |
| `AIM_ALLOWED_ROOTS` | `*` (and nothing else but spaces) means **any folder on the computer** may be used. Unset or blank also means any folder, but only with `AIM_DESKTOP=1`. A `*` beside other entries (`*;D:\Photos`) is not that: it is dropped and the rest is read as the list, so the list is never wider than it is written. The ordinary list (`/import:/backup`, `;` on Windows) is as before. |
| `AIM_PARENT_LINK` | `stdin`: a program that owns AIM (the desktop app) tells the supervisor to stop by writing the line `stop` to its standard input, and the end of that input (the parent is gone, however it went) is the same stop: the worker lets a running import finish its file (since `1.19.25`; it gave it 30 seconds), the web server is ended, and the supervisor logs each step (`start: stop: ...`, then `start: stopped, exit N`). On every system. Since `1.19.25` the line `stop now` is Quit now (the worker ends the wait for the file in flight, the job fails `interrupted` at once), and the supervisor writes the status lines `{"type":"finishing","file":…,"bytesDone":…,"bytesTotal":…,"files":…}` while a file is finished (an older shell drops a type it does not know). Under the link a stop that cannot end its children ends the supervisor itself 43 seconds after the stop began (the 38 second kill delay and 5 more), with the line `start: stop: the supervisor's own bound (43000 ms) ran out with N child(ren) still running: ending now, exit 1`. Since `v1.19.5`, under the link, a web server that ends on its own ends AIM too (the status line `@aim {"type":"web","state":"ended"}` first, then an orderly stop, exit code 70), the supervisor reads the lines `lan on` and `lan off` to start and end the door for other devices, and its standard output carries `@aim ` status lines and nothing else. Without the variable nothing reads standard input, and a container's closed one stops nothing. |
| `AIM_PARENT_WATCH` | `1`, **set by the supervisor for the worker and the web server, not by you**, on every system but Windows (where the helper's job does the same): the child's standard input is a pipe the supervisor holds, and the child ends when the pipe ends. This is why a killed supervisor leaves nothing on Linux ([A native run on Linux](#a-native-run-on-linux)). The supervisor sets it in the image too; the variable is removed from a child's environment on Windows. |
| `AIM_LOG_FILE` | A path: the supervisor's own lines and the output of the worker and the web server are appended to that file, not written to the console. The folder is made; the file is made readable by its owner only (mode 600, where the system has modes). A file over 5 MiB is rotated **at the supervisor's start**: it becomes `<name>.1`, an older `.1` becomes `.2` and then `.3`, and the oldest is dropped, so at most three old files stay. A file that cannot be opened is one line on the console and the output stays there. A second supervisor started on the same file while the first runs rotates a log the first one's children still write to, and their output then continues in `.1`. Unset: as before, everything goes to the console. |

`AIM_DESKTOP_SECRET` is the app's own and is not for setting by hand: the secret (made by the app at each start, read by the web server only: the supervisor takes it out of the worker's environment) makes the web server treat a request that carries the same value in the header `x-aim-desktop` as the app's signed-in window and closes the setup page to everyone else ([The desktop app](#the-desktop-app)).

A closed console never ends the supervisor either: an error on its own output (a closed pipe) is swallowed and told once, to the log file when there is one, and what is written to that output is dropped from then on.

**The default folders in desktop mode.** With `AIM_DESKTOP=1`, and `AIM_CONFIG_DIR` and `AIM_IMPORT_ROOT` unset:

| System | Config folder | Import folder |
| --- | --- | --- |
| Windows | `%LOCALAPPDATA%\AIM\config` (`%USERPROFILE%\AppData\Local\AIM\config` when `LOCALAPPDATA` is missing) | `%USERPROFILE%\Pictures\AIM` |
| Linux | `$XDG_DATA_HOME/AIM/config` when that variable is an absolute path, else `~/.local/share/AIM/config` (made private, mode 0700) | `AIM` in the Pictures folder the desktop names, else `~/Pictures/AIM` (the app hands it to the server as `AIM_IMPORT_ROOT`; with no app the server itself uses `$HOME/Pictures/AIM`) |

With no home folder to build them from, AIM refuses to start and says to set `AIM_CONFIG_DIR`. `AIM_CONFIG_DIR` still wins for the config folder everywhere. The import folder is **created at the first start** when the allowed folders are unset, blank or `*` (on Windows and in a Linux desktop install; the image's `/import` is a mounted volume and is never created by AIM).

**Any folder allowed.** The directory picker then starts at the drives that answer on Windows (each is asked for at most 5 seconds, and a drive that does not answer is left out and not asked again until its first question ends) and, on Linux with `AIM_ALLOWED_ROOTS=*` set by hand (the image or a native run), at `/`, and a Folder, Manifest, Restic, LUT or GPX path may be any absolute path. **The config folder is never one of them**, nor anything inside it: the four checks that take a path (the Manifest root, the Restic repository, a LUT file, the GPX folder), the Folder exporter and the picker refuse it, because it holds the database and the worker token. The picker does not list it as a subfolder either. A relative path is refused as written. On the Windows card list, the drive that holds the config folder, the import folder, the environment's drop folder or the folder of any enabled destination or source is never offered as a card, and every other removable drive is (so a destination on a USB drive is never taken for a card).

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
yours does, disable automounting or stop the gvfs monitor. (The Linux desktop app is the opposite case: it runs on the desktop that automounts and claims, and it works with it: [Card readers on a Linux desktop](#card-readers-on-a-linux-desktop), [Cameras on Linux](#cameras-on-linux).)

Cameras (PTP/MTP over USB, via `gphoto2`) are on by default in the image. Two switches exist for
special cases:

- `AIM_PTP=1` keeps cameras on even when `AIM_FAKE_DEVICES` is set (the end-to-end stack); [the demo](demo.md) sets it too, for its fake `gphoto2`, and has no `AIM_FAKE_DEVICES`.
- `AIM_ALLOW_LOOP=1` treats loop devices as cards, for importing from a disk image you attach with
  `losetup`.

## rclone

The image carries rclone 1.75.2, copied from the official `rclone/rclone:1.75.2` image (Debian's
package is older). The version is pinned in one place, `ARG RCLONE_VERSION` at the top of the
`Dockerfile`, and `corepack pnpm preflight:linux` and the real-tool lane (`corepack pnpm preflight:lane`, which CI runs on
every push) run AIM's rclone tests against that same release. AIM reads `/config/rclone/rclone.conf`. Mount it read-only if you'd rather AIM
never touch it, but remotes whose OAuth tokens refresh need a writable file. For an encrypted
config, set `RCLONE_CONFIG_PASS` (or `RCLONE_PASSWORD_COMMAND`) in the compose `environment`. The
image itself sets no `RCLONE_*` variables.

To move to a newer rclone, set `ARG RCLONE_VERSION` to an exact `x.y.z` release, run
`corepack pnpm preflight:linux` from a commit with the change, rebuild, and check an rclone
exporter's "Test" button before the next import. Pin a full version, never `latest`, so a rebuild
cannot change rclone under you. Each licence text is pinned with the version, so read the new text's hash at the new tag too: `curl -fsSL https://github.com/rclone/rclone/raw/v<version>/COPYING | sha256sum` (and its size in bytes). Set the hash in `ARG RCLONE_LICENCE_SHA256` of the `Dockerfile`, and the hash, the size and the tag in the URL in rclone's entry of `scripts/tools-manifest.json`: the `licenceFiles` entry of the tool on both Linux keys (`linux-x64` and `linux-arm64`), and on the `win32-x64` key, whose entry names the same text. `corepack pnpm test:scripts` fails when the `Dockerfile`'s hash and a Linux key's differ.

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
needs the `Dockerfile` and `scripts/preflight-linux.mjs` edited as well. Each licence text is pinned with the version, so read the new text's hash at the new tag too: `curl -fsSL https://github.com/dnglab/dnglab/raw/v<version>/LICENSE | sha256sum` (and its size in bytes). Set the hash in `ARG DNGLAB_LICENCE_SHA256` of the `Dockerfile`, and the hash, the size and the tag in the URL in dnglab's entry of `scripts/tools-manifest.json`: the `licenceFiles` entry of the tool on both Linux keys (`linux-x64` and `linux-arm64`), and on the `win32-x64` key, whose entry names the same text. `corepack pnpm test:scripts` fails when the `Dockerfile`'s hash and a Linux key's differ. Then run `corepack pnpm preflight:linux`, rebuild, and
convert a RAW of each camera you own before the next import.

**The arm64 build.** The dnglab package for arm64 is downloaded and checked against a pinned SHA-256 when the image is built (`docker build --platform linux/arm64 --target dnglab .` prints `dnglab_0.8.0-1_arm64.deb: OK`). A Raspberry Pi or an Apple-silicon host builds the arm64 package; if a hash is ever wrong, the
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
and change all three lines together. Each licence text is pinned with the version, so read the new text's hash at the new tag too: `curl -fsSL https://github.com/restic/restic/raw/v<version>/LICENSE | sha256sum` (and its size in bytes). Set the hash in `ARG RESTIC_LICENCE_SHA256` of the `Dockerfile`, and the hash, the size and the tag in the URL in restic's entry of `scripts/tools-manifest.json`: the `licenceFiles` entry of the tool on both Linux keys (`linux-x64` and `linux-arm64`), and on the `win32-x64` key, whose entry names the same text. `corepack pnpm test:scripts` fails when the `Dockerfile`'s hash and a Linux key's differ. Then run `corepack pnpm preflight:linux`, rebuild, and press Test on a Restic exporter.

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

- `proxy variables are set but NODE_USE_ENV_PROXY is not 1: AIM's own requests ignore the proxy (docs/deploy.md, Behind a proxy for AIM's own requests)`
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

The thumbnails are kept in the config folder, `thumbs/by-checksum/<size>/<first two characters of the checksum>/<checksum>.webp`, one for each content and size, shared by every job; the renders wait in `thumbs/tmp` until they are whole and a start empties it. They are made right after a job reads its files' dates, before anything is copied, so a job reads each card file once more for the checksum that names its thumbnail ([operations.md](operations.md#thumbnails)).

## What is in the image

This section describes the Linux images (x64 and arm64, built from one `Dockerfile`; [The two images](#the-two-images) says how they are released).

`node:24-bookworm-slim` plus `util-linux` (lsblk, blkid, mount, blockdev), `exfatprogs`, `perl` (for
exiftool), `ffmpeg`, `hugin-tools`, `enfuse` and `enblend`
(`align_image_stack` and `enfuse` for the HDR merge; Hugin's command-line chain and `enblend` for the panorama), `gphoto2`, `tini`, `ca-certificates` (rclone's TLS), rclone, restic (the Restic exporter), dnglab (the DNG transform) and the Immich CLI, which is also in the worker's own `node_modules` (the copy AIM runs). The worker's `node_modules` also holds `libheif-js`, the HEIC decoder of every system: the image has no libheif program, and the HEIC/HEIF transform needs none. The image's check proves the decoder: it makes the decoder child decode a small picture inside the built image ([What the release does before it tags](#what-the-release-does-before-it-tags)).
`/app/web` holds the Next standalone server, and `/app/worker` holds the bundled worker
(`dist/main.mjs`, its migrations) and its production `node_modules`.

The image carries the licence texts: AIM's own `LICENSE` and `THIRD-PARTY-NOTICES.md` are in `/app`; rclone's, restic's and dnglab's texts are in `/usr/share/doc/<name>/` (`COPYING` for rclone, `LICENSE` for the other two); and the programs from Debian keep their packages' `/usr/share/doc/<package>/copyright` files, with the common licence texts they point to in `/usr/share/common-licenses`. The notices file names each place, and the image smoke (`scripts/smoke.mjs`) checks that these files are there.

The build stage also carries a compiler toolchain (`python3`, `make`, `g++`) as a fallback for
`better-sqlite3`, whose prebuilt binary is downloaded from GitHub release assets at install time and
built from source when that download fails. No compiler or build tool ships in the runtime image; a
fallback build leaves only the compiled module there.

Sizes for amd64, on an image that still had the `libheif-examples` package (it is gone since `v1.19.0`, so the figures below are about 0.2 MB too large and have not been measured again), dnglab, `hugin-tools`, `enfuse` and `enblend`: a 413 MB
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

`libheif-examples` was the opposite while the image had it (it was removed in `v1.19.0`): libheif, the HEVC decoder (libde265) and the encoder (x265) are already
there as ffmpeg dependencies, so the HEIC/HEIF transform's `heif-convert` added one package, 174 KiB
unpacked and about 80 KB compressed, so the image stayed at 344 MB compressed. That was measured by building the image with and without the package and comparing `docker image inspect` sizes and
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
library with `enfuse` (the two come from one source), so it adds only its own files: 3.97 MB unpacked, 2.0 MB to download. Measured
with the method above (the same Dockerfile built with and without `enblend` on the apt line): 413,363,036 and 412,527,579 bytes by `docker image inspect` (835,457 bytes more), the apt layer
745 and 743 MB in `docker history`, and `du -sx /` 1,231,268 and 1,229,036 KiB (1202.4 and 1200.2 MiB). The built image answers
`enblend --version` (`enblend 4.2`) and `pano_modify -h`; `scripts/smoke.mjs` runs both (`hugin_executor` exits 255 for its help, so the
smoke does not ask it), and the Linux lane also checks that `hugin_executor`, `pto_gen`, `cpfind`, `cpclean` and `autooptimiser` are there.
