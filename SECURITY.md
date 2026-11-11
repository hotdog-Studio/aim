# Security policy

## Supported versions

AIM numbers its releases `1.<sprint>.<patch>` (see [docs/versioning.md](docs/versioning.md)). Only the newest release gets security fixes;
fixes are not backported to an older minor version. If you run an older version, update to the newest one before you report a problem
that may already be fixed.

| Version | Supported |
| --- | --- |
| The newest `1.x` release | Yes |
| Any older release | No |

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Report it privately through GitHub: open the repository's **Security** tab, choose **Report a vulnerability**
(<https://github.com/hotdog-Studio/aim/security/advisories/new>) and describe the problem. Only the maintainers can read the report.
Include:

- the version (the footer of any page, or `/api/health`);
- how AIM was started (the compose file with secrets removed, and whether the login is on);
- what you did, what you saw and what you expected;
- a proof of concept or the requests involved, if you have them.

AIM is maintained by one person in their spare time. A report is read as soon as it can be, and the reporter is told what is decided, but
there is no promised response time. Once a fix is released, the advisory is published and the reporter is credited unless they ask not to be.

## What AIM protects, and from whom

AIM is an application for a home or office network. It runs privileged in a container on a server with a card reader, reads memory cards and
cameras, and writes to destinations the owner sets up. The model below says what the code defends and what it leaves to the deployment.

**Trusted:** the person who runs the container and edits its compose file, anyone with a login, the files in `/config` (the database, the
settings, the worker token, `plugins/` and `scripts/`), and the destinations the owner configures.

**Not trusted:** the content of a card, a camera or an uploaded file; the network between the browser and AIM; a web page that the owner has
open in the same browser.

### The login and the web app

- The web app is the only listener on the network (port 8000 in the container). Passwords are hashed with argon2id. A session cookie is
  `HttpOnly` and `SameSite=Lax`, marked `Secure` when the request arrived over HTTPS (through a proxy that sends `X-Forwarded-Proto`), and
  lasts 12 hours, or 30 days with "remember me", sliding. Sessions are stored hashed. Logging out, "log out everywhere" and an expired session
  also close that session's open event stream within 15 seconds.
- Every route that changes something needs a session, and a mutating request needs the CSRF token in `X-AIM-CSRF` and a body of type
  `application/json`, which a cross-site page cannot send without a preflight the app never grants. Pages send `frame-ancestors 'none'`.
- Failed logins are counted per client address and the fifth in 15 minutes blocks that address (HTTP 429), with a global limit behind it. The count
  is by the last `X-Forwarded-For` entry, so a reverse proxy must append the client's address.
- A request body over 1 MB is refused (a browser upload's manifest and chunks have their own larger bounds).
- **Login off.** `AIM_AUTH=off`, or an empty `AIM_USERNAME` (the shipped compose file), turns the login off: every request runs as one anonymous user. That
  suits a trusted home network only. Mutations then need an `Origin` equal to the page's own host, so a page on another site cannot drive AIM. A
  DNS-rebinding page arrives with its own host name and is same-origin with itself, so only `AIM_PUBLIC_URL` (which pins the Host and the Origin to one
  address) stops it. Set `AIM_PUBLIC_URL`, or turn the login on, if the host is on a network that other people use.
- **Do not expose AIM to the internet directly.** Put a reverse proxy with HTTPS in front of it (the README has an nginx example) and keep the login on.
  Without HTTPS a login and its session cookie cross the network in clear text.

### The worker

- The worker's API listens on `127.0.0.1:8001` inside the container. Every request needs `Authorization: Bearer <token>`. The token is 32 random
  bytes written at start to `<config>/worker.token` with mode 0600 for the web process to read. Anyone who can read `/config` can call the worker, so
  keep the folder to the person who runs AIM.
- The test routes (`/api/test/*`, which can delete every row) exist only when `AIM_TEST_HOOKS=1`. Never set it on a real install.

### Cards and the files on them

- AIM never writes to a card. Before a card is mounted AIM sets its partition read-only (`blockdev --setro`), because a read-only mount alone
  still replays a dirty ext4, XFS or btrfs journal; it then mounts `-o ro`, and only filesystems on an allowlist (exFAT, FAT32, NTFS, HFS+,
  UDF, ISO 9660). A card of any other filesystem is refused and its bytes are not touched. Cameras are read through `gphoto2`, which is never
  given a delete, set-config or capture flag.
- The exception is a drop folder whose After import rule is move or delete: AIM then moves or deletes a file there, and only after its own bytes
  are recorded at every enabled destination that keeps a copy.
- The container runs `privileged` with the host's `/dev`, because mounting cards needs it. A hardened variant with narrower capabilities is in the
  README. A malicious card is therefore handled by a privileged process: AIM reads names, sizes and metadata from it with `exiftool`, `ffmpeg` and
  `libheif`, and an unpatched bug in one of those tools is a risk AIM inherits. Keep the image up to date.
- File names from a card are made safe before they become a path: separators, control characters and `:` are stripped, a segment is cut to a fixed
  length, and the resolved path must stay under the destination's root.

### Secrets

- An exporter's or a notifier's secret (a field marked secret in its schema) is returned by the API as `••••` plus its last four characters; saving the
  masked value keeps the stored one. Secrets are also masked in the settings snapshot a job keeps. The Immich API key never reaches the browser.
- Secrets are stored in the settings row of `aim.db` as written, not encrypted. Anyone who can read `/config`, or a backup of it, can read them.
- A secret is meant to go only to the host the owner entered: an HTTP request from a notifier, a webhook or an Immich exporter does not follow a
  redirect to another host, the restic exporter refuses an rclone connection string that would send its password elsewhere, and a URL's user name
  and password are kept out of stored errors.

### Plugins and scripts

- A drop-in in `/config/plugins` and a script in `/config/scripts` runs with the worker's privileges, which are root in the container. AIM does
  not sandbox either. Treat `/config` as code you trust, and install only plugins you have read. The Script exporter runs what the owner put there,
  once per job, with the job's manifest on its standard input.

## Out of scope

These are not vulnerabilities in AIM, though a report that shows a way around a protection above is welcome:

- A problem that needs the attacker to read `/config`, edit the compose file, or run code in the container already.
- A deployment that exposes the login-off app, or plain HTTP, to an untrusted network.
- A weakness in a tool the image ships (ffmpeg, rclone, restic, exiftool and the rest) that AIM does not make worse; report it to that project.
- A weakness in a service AIM sends files to (Immich, a media server, an rclone remote).
- Denial of service by a user who is already logged in, or by a very large card.
