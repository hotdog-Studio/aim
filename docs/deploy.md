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

Then open `http://<host>:8090` and create the login on `/setup`. To create the login from the
environment instead, uncomment `AIM_USERNAME` and `AIM_PASSWORD` (8 characters or more) in
`docker-compose.yml`: that user is created or reset on every start, and `/setup` is closed.

`docker-compose.yml` mounts:

| Host | Container | What |
| --- | --- | --- |
| `./config` | `/config` | database, settings, worker token, `plugins/` |
| `~/.config/rclone` | `/config/rclone` | your `rclone.conf` |
| `/srv/photos/inbox` | `/import` | the folder exporter's default destination |
| `/dev` | `/dev` | cards and cameras appear as they are plugged in |
| `/run/udev` | `/run/udev` (read-only) | lets `lsblk` read labels and UUIDs |
| `/srv/photos/drop` | `/drop` (read-only, optional) | the drop folder: other tools write here, AIM imports in place |

Keep the `/run/udev` line. Without it `lsblk` cannot name a card's filesystem, and a card formatted
without a partition table, with the filesystem on the whole device, is not seen at all.

The drop folder's line and `AIM_DROP_DIR=/drop` ship commented out; uncomment both to use it. Keep
the `:ro`: AIM never writes into the drop folder, and the read-only mount makes sure of it. Create
the host folder before the first start, owned by whatever writes into it (Syncthing, the SMB share,
an rsync user), since Docker creates a missing one empty and owned by root. How AIM reads it is in
[operations.md](operations.md#drop-folder).

Set `TZ` to your time zone: the UI shows times in it, and the Immich exporter reads camera clocks
in it.

To run a release build instead of building from the checkout, replace `build: .` with
`image: <registry>/hotdogstudio/aim:<version>` (see `docs/versioning.md`) and run
`docker compose pull && docker compose up -d`. A green build of `main` or of the current sprint's
branch (`sprint-<N>/<name>`) publishes a `:<version>`; pin one of those. `:latest` is only ever the
newest build of `main`, so a sprint branch's release is never `:latest`.

## Stopping

`docker stop` sends SIGTERM. The worker gives a running import 30 s to finish the current file and
marks anything still running `failed (interrupted)`. When it had to mark a job, the job's
`job.problem` notification gets up to 5 s more to go out; then the worker closes and exits. The web
exits within about a second of SIGTERM, so the UI is down while the worker uses that time. The
compose file sets `stop_grace_period: 40s` because Docker's default of 10 s would kill the worker
part way through. If you write your own compose file, use 40 s as well: `start.mjs` kills what is
still running at 38 s, and a grace of 38 s or less can cut the worker's close short.

If either process dies on its own, `start.mjs` stops the other and the container exits non-zero,
so `restart: unless-stopped` brings both back.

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

- `AIM_PTP=1` keeps cameras on even when `AIM_FAKE_DEVICES` is set (tests and demos).
- `AIM_ALLOW_LOOP=1` treats loop devices as cards, for importing from a disk image you attach with
  `losetup`.

## rclone

The image carries rclone 1.75.2, copied from the official `rclone/rclone:1.75.2` image (Debian's
package is older). The version is pinned in one place, `ARG RCLONE_VERSION` at the top of the
`Dockerfile`, and `corepack pnpm preflight:linux` runs AIM's rclone tests against that same release. AIM reads `/config/rclone/rclone.conf`. Mount it read-only if you'd rather AIM
never touch it, but remotes whose OAuth tokens refresh need a writable file. For an encrypted
config, set `RCLONE_CONFIG_PASS` (or `RCLONE_PASSWORD_COMMAND`) in the compose `environment`. The
image itself sets no `RCLONE_*` variables.

To move to a newer rclone, set `ARG RCLONE_VERSION` to an exact `x.y.z` release, run
`corepack pnpm preflight:linux` from a commit with the change, rebuild, and check an rclone
exporter's "Test" button before the next import. Pin a full version, never `latest`, so a rebuild
cannot change rclone under you.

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
sets no `IMMICH_*` variables.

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

Set `AIM_PUBLIC_URL` to the address people use (`https://aim.example.com`) so notification links
point there.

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
on many iPhone photos, the thumbnail is a plain tile. The import is unaffected. Videos are
thumbnailed with `ffmpeg`, which the image includes.

## What is in the image

`node:24-bookworm-slim` plus `util-linux` (lsblk, blkid, mount), `exfatprogs`, `perl` (for
exiftool), `ffmpeg`, `gphoto2`, `tini`, `ca-certificates` (rclone's TLS), rclone and the Immich CLI.
`/app/web` holds the Next standalone server, and `/app/worker` holds the bundled worker
(`dist/main.mjs`, its migrations) and its production `node_modules`.

Measured on 2026-10-30 (amd64): a 344 MB download (compressed) and about 1.05 GB unpacked. Docker
Desktop's containerd store reports the two together as 1.39 GB. The unpacked layers:

| Layer | Size |
| --- | --- |
| Debian packages above | 542 MB |
| `node:24-bookworm-slim` | 250 MB |
| worker (`node_modules` 108 MB: exiftool's Perl distribution 22 MB, libvips 18 MB, drizzle-orm 17 MB, better-sqlite3 13 MB) | 113 MB |
| rclone | 84 MB |
| web (Next standalone) | 51 MB |
| Immich CLI | 8 MB |

`ffmpeg` dominates. Debian's package depends on about 200 libraries, including Mesa with LLVM
(114 MB on its own), Intel's media SDK and the flite speech synthesiser. These are hard dependencies
of the ffmpeg libraries, so `--no-install-recommends` cannot leave them out.
