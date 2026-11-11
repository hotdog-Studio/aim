# Deploying AIM

AIM runs as one container: the web UI on port 8000 and the import worker on loopback port 8001,
both started by `start.mjs` under `tini`. Plug a card or a camera into the host and the container
sees it through `/dev`. Settings and plugins are covered in the app itself; day-to-day operation is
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

`docker stop` sends SIGTERM. The worker gives a running import 30 s to finish the current file and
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

*Owner note, arm64.* CI builds amd64 only, so the pinned arm64 hash is not exercised by a build there. It was checked once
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

The image also includes the Immich CLI (`@immich/cli` 3.3.5), so the `immich-cli` exporter, the
fallback for when the server and the bundled SDK drift apart, works without extra setup. The image
sets no `IMMICH_*` variables. The release is the `Dockerfile`'s `ARG IMMICH_CLI_VERSION`: the image's `npm install -g` and the
real-tool lane that tests the CLI (`corepack pnpm preflight:lane`) read the same line, and the lane asserts that the CLI it
installed answers that version. Bump it on purpose, together with the Immich server major the exporter targets, and run
`corepack pnpm preflight:lane` from a commit with the change.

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
with `heif-convert` (see [operations.md](operations.md#heic-and-heif-to-jpeg)); the thumbnailer does
not use it yet. Videos are thumbnailed with `ffmpeg`, which the image includes.

## What is in the image

`node:24-bookworm-slim` plus `util-linux` (lsblk, blkid, mount, blockdev), `exfatprogs`, `perl` (for
exiftool), `ffmpeg`, `libheif-examples` (`heif-convert`, for the HEIC/HEIF transform), `hugin-tools`, `enfuse` and `enblend`
(`align_image_stack` and `enfuse` for the HDR merge; Hugin's command-line chain and `enblend` for the panorama), `gphoto2`, `tini`, `ca-certificates` (rclone's TLS), rclone, restic (the Restic exporter), dnglab (the DNG transform) and the Immich CLI.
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
| Immich CLI | 8 MB |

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
