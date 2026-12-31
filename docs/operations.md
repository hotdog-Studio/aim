# Operating AIM

This guide is for running AIM day to day: what the logs and the UI show and why, what each setting
does at its edges, and what to do about it. Installing, the compose file, devices and privileges,
the reverse proxy and what the image contains are in [deploy.md](deploy.md).

Setting names below are the keys of the settings document (`general.poll_interval_s`) or of an
instance's `config` (`collision`). Messages in code spans are quoted as AIM writes them, with
`<...>` and `N` standing for the parts that vary.

## Time zones

Set `TZ` to an IANA zone name such as `Europe/London`. When it is unset, AIM uses UTC.

- The UI shows every instant (job start and end, a card's last seen time, job log timestamps) in
  `TZ`.
- The `from` and `to` date filters on `/jobs` are whole calendar days in `TZ`.
- EXIF capture dates are shown as the camera wrote them. They are never converted to or from
  `TZ`.
- Folder and rclone layouts render capture-date tokens as the camera wrote them. A date taken from the
  file's modified time (a file with no capture date, or **Date source** `mtime`), a QuickTime video's or an m4a's
  capture time (stored in UTC) and the import date render in `TZ`. There is no `{mtime}` token; see
  [Destination layout](#destination-layout).
- The Immich exporter reads the camera's capture clock in `TZ` to give Immich an instant. A wrong
  `TZ` shifts every photo in Immich's timeline by the difference.
- A file without a capture date goes to Immich at its file time. A file time before 1990, as a
  camera without a set clock writes, is replaced by the job's start. Both Immich exporters do
  this: `immich-cli` uploads a copy whose file time is the job's start.

## Login and sessions

- One client may fail 5 logins in 15 minutes. The 5th failure blocks that client: it, and every
  later attempt even with the right password, answers 429 with `Too many attempts. Try again in N
  min` and a `Retry-After` header. The 4th failure is the last one that answers 401.
- Refused attempts are not counted. The block lifts when the oldest of those failures is 15 minutes
  old. A successful login clears that client's count.
- AIM takes the client's address from the last `X-Forwarded-For` entry. A request without that
  header counts as the client `local`.
- Without a reverse proxy, or behind one that does not set `X-Forwarded-For`, every login counts as
  the same client, so 5 failures from anyone block everyone. On nginx, add
  `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` to the locations in
  [deploy.md](deploy.md#behind-a-reverse-proxy).
- A second limit counts the failures of all clients together. The 50th failure in 15 minutes blocks every
  login, for every user, for up to 15 minutes.
- Anyone who can reach the login page can trigger that block. Sessions that already exist keep
  working while it lasts.
- A client's failures are forgotten 15 minutes after its last one. Idle clients are dropped from
  memory, at most once every 15 minutes, when the next login fails.
- A session lasts 12 hours, or 30 days with "Remember me". What a person does extends it, at most
  once every 5 minutes: loading a page or making a change (a save, a button). Nothing a page does
  on its own extends it: the live update stream (connecting and reconnecting included), the checks
  the page makes when that stream drops or opens, a live job log's polling and re-reading when the
  job ends, and the notifications list catching up after a reconnect all prove the session without
  moving its end. A tab left open and idle therefore expires after the 12 hours or 30 days, however
  often its stream reconnects. A person who only watches a live job log, without touching the page,
  is signed out when the session's lifetime ends (12 hours, or 30 days with "Remember me").
- Each login, and the first-run setup, deletes every expired session of every user.
- When a session has ended, every app page, Settings and Cards included, returns to the login page:
  the page's event stream finds the session gone and sends the tab there. The stream ends with its
  session, whether you sign out, use "Log out everywhere" or the session expires. AIM checks every
  15 seconds, so a stream never outlives its session by more than one check.
- JSON request bodies must be `application/json` (the upload chunk route takes `application/octet-stream`). A
  request whose body has another type answers 415, and an empty body is read as no body, whatever its type.
- When `AIM_USERNAME` and `AIM_PASSWORD` are both set, the web creates that user, or resets its
  password to `AIM_PASSWORD`, once per start, before it answers the first login or page.
- An `AIM_PASSWORD` shorter than 8 characters creates and changes nothing. The web logs
  `AIM_PASSWORD is shorter than 8 characters; not creating or updating the AIM_USERNAME user`.
- A password changed in Settings for the `AIM_USERNAME` user lasts until the next restart. Settings
  says so under "Account and storage".
- Removing `AIM_USERNAME` and `AIM_PASSWORD` keeps the user, with the password it last had.
- `AIM_AUTH=off`, or an `AIM_USERNAME` set to an empty string (`AIM_USERNAME=`), turns login off.
  Every request then runs as an anonymous user, and the web logs
  `Login is disabled (AIM_AUTH=off or an empty AIM_USERNAME): every request runs as an anonymous user`.
  An unset `AIM_USERNAME` is not the same: it leaves login on, with `/setup` for the first user.
- With the login off and `AIM_PUBLIC_URL` unset, AIM answers any `Host`, so `http://<host>:8090` works
  from your LAN as shipped. A request that changes anything (POST, PUT, PATCH, DELETE) must carry an
  `Origin` whose host and port are the `Host` it was sent to, which a browser does by itself on AIM's
  own pages. A form on another site, or a script with no `Origin` header, gets 403
  `Origin not allowed`; a script adds `-H 'Origin: http://<host>:8090'` as well as `X-AIM-CSRF: off`.
  **This does not protect against DNS rebinding:** a page that rebinds its own name to your server is
  same-origin with that name, so it passes both checks. A DNS-rebinding web page opened in a browser that can reach
  AIM, one on your own home network included, can then change settings and start imports. Set
  `AIM_PUBLIC_URL` (a full address with its scheme, such as `http://aim.lan:8090`) or turn the login on. A value
  that is not an `http://` or `https://` address with a host, or that carries a user name or password
  (`https://user:pw@aim.lan`), is ignored with one warning in the web log (and one in the worker's) that never repeats
  the value, and AIM then behaves as if it were unset: any Host is answered, so the Host check is off while it is ignored.
- With the login off and `AIM_PUBLIC_URL` set, AIM answers only that address. The `Host` must be its
  host (anything else gets 403 `Host not allowed`, also for a LAN address you used before) and the
  `Origin` of a change its origin. Behind a reverse proxy the proxy must pass the original `Host`
  (`proxy_set_header Host $host;`); `X-Forwarded-Host` is not read.
- In every mode AIM sends `Content-Security-Policy: frame-ancestors 'none'` and
  `X-Frame-Options: DENY`, so no other site can frame it.

## Account and storage

The last section of the Settings page. It has no Save button: each action runs when you press it, and the two that
delete something ask first, inline, on the same line.

- **Signed in as** names the account. With the login off (`AIM_AUTH=off`, or `AIM_USERNAME` set empty) the section says
  `Login is disabled (AIM_AUTH=off).` and offers only Clear thumbnails.
- In a desktop app's own window (Windows: [deploy.md](deploy.md#the-desktop-app); Linux: [deploy.md](deploy.md#the-linux-desktop-app)) the window is signed in by itself and has no account, so this section shows **Browser sign-in** instead: with no browser user yet, a user name, a password (8 characters or more), a confirmation and **Create browser sign-in** (the only way to give a browser a password from the window, because the setup page is closed to browsers while the app runs; `AIM_USERNAME` and `AIM_PASSWORD` in the environment the app is started in are the other, [above](#login-and-sessions)); with one, `Browser sign-in is set up for <name>. This window needs no password.` and, since `1.19.17`, two actions. **Change browser password** takes a new password (8 characters or more) and its confirmation and asks for no old one, so a forgotten browser password is reset from the window; it sets the browser sign-in user's password (the first user's) and signs nobody out. **Sign out all browsers** asks first (`Sign out every browser? This window stays signed in.`) and then ends every browser session, whoever's, with `Every browser is signed out`; the window has no session of its own to end. When `AIM_USERNAME` names that user the section warns that the environment resets the password at each start, and the two environment variables ([above](#login-and-sessions)) stay the other way to set it. A browser that is signed in still changes its password with the old one and has its own Log out everywhere. Up to `1.19.16` the window offered neither action. These were checked by route tests and Cypress component tests, not by a person in an installed app. In the window the top bar shows no user name and no Sign out. Under `AIM_AUTH=off` the app's window is the anonymous session and the section is the one above.
- An account created from `AIM_USERNAME` carries a warning: a password changed here is reset at the next restart (see
  [Login and sessions](#login-and-sessions)).
- **Change password** asks for the current password, then the new one twice. The new one needs 8 characters or more; the
  form says `Use at least 8 characters` or `The passwords do not match` before it sends anything, and the server answers
  `Current password is wrong` for a wrong current one. Changing the password ends no session: the other browsers stay
  signed in. To end them, use the next button.
- **Log out everywhere** (`Log out on every device, this one too?`) deletes every session of the account, this browser's
  included, and goes to the login page. Open event streams end with their sessions (see
  [Login and sessions](#login-and-sessions)).
- **Clear thumbnails** deletes every stored thumbnail (the store kept by content included); past jobs show none afterwards (see [Thumbnails](#thumbnails)).
- Every signed-in page ends with a muted `v<version>` line (`v1.17.3`), the build that is running, for a bug report. A
  build made without a version (a local `corepack pnpm dev`) shows nothing. `GET /api/health` answers the same `version`.

## Immich

- AIM is built against Immich 3.x. On a server of another major (a 2.x server), the Test button fails with
  `Immich server major 2 differs from AIM's SDK major 3; use the Immich (CLI) exporter`, and the status strip's Immich check
  shows the same sentence. A job asks the server's version once, before it reads any file, and fails that destination, every
  file of it, with the same sentence (one warning line with it goes to the job log); the other destinations of the job run. A
  version call that fails (an unreachable server, an error status) fails the destination the way any connection failure does.
  Use the `immich-cli` exporter against a server of another major: its Test does not compare majors.
- When the server and AIM's built-in Immich support drift apart, use the `immich-cli` exporter
  instead. It takes the same settings and uploads with the Immich CLI that ships with AIM (see
  [deploy.md](deploy.md#immich)).
- Set `url` to the server's root, such as `http://immich-server:2283`. It may end in one `/`. Both
  exporters add `/api` themselves, so a `url` that already ends in `/api` fails.
- Neither Immich exporter follows a redirect. A server that answers 301, 302, 303, 307 or 308 (typically http
  redirected to https) fails the destination with `301 Moved Permanently — set the final address`; enter the address
  Immich finally answers at. Followed, the redirect would carry the API key to another address.
- The Test button reports an unreachable server as `fetch failed: connect ECONNREFUSED <address>:<port>`.
- The status strip runs the `immich` exporter's connection test every 60 seconds. A test still
  unanswered after 15 seconds shows `Timed out after 15 s`.

### API keys

- The `immich` exporter uploads with a key that lacks `user.read`. Its Test button and the status
  strip's check then fail with HTTP 403, because both ask the server who the key belongs to.
- The `immich-cli` exporter's key needs `user.read`. The CLI asks who the key belongs to whenever it
  connects.
- A key missing a permission the CLI needs fails with the CLI's own line, such as
  `Missing required permission: "asset.upload".`

### Uploads

- Before each batch of up to 1,000 files, the `immich` exporter calls `GET /api/users/me`.
- A 401 answer fails that batch, and every later file for that exporter in the job, with
  `Invalid API key`, before anything is read from the card.
- A 403 answer lets the batch go ahead, so a key scoped to uploads still imports.
- Any other failure (an unreachable server, an error status) fails that batch with the reason. The
  next batch tries again.
- A file Immich already holds is `skipped`. When that asset is in Immich's trash, the job log says
  `<relpath>: not uploaded: Immich already has it as asset <id>, which is in its trash`. The file
  shows in no timeline until you restore it in Immich.
- A file whose size changed between the scan and the upload fails, and it is not counted as a card
  read error. A file that grew reads `<path> is longer than the N bytes it had when scanned`. One
  that shrank reads `<path> ended after X of N bytes`.

### Albums

- When `album_template` renders empty for a file (`{camera}` for a file with no camera model), the
  file still uploads, outside any album. The job log says
  `<relpath>: not added to an Immich album: the album name renders empty`.
- When Immich's albums cannot be listed, no file of the job joins an album. The job log says once
    `Immich albums could not be listed, so no file was added to one: <reason>`.
- Two jobs that finish together on one Immich server (and key) make their albums one after the other, so a name like
  `{import_date}` gives one album that both jobs' files join, not two albums of one name. When several albums each fail, all the
  "could not be created" lines come before the "not updated" lines of the adds in the job log.

### The `immich-cli` exporter

- It runs `immich upload -j --no-progress --concurrency <n> --visibility <visibility>
  [--album-name <album>] <paths>`, with at most 100 paths per call.
- The server URL and key reach the CLI in `IMMICH_INSTANCE_URL` and `IMMICH_API_KEY`, never on its
  command line. Every other `IMMICH_*` variable of the container is removed from the CLI's
  environment.
- The CLI ships with AIM (the worker's `node_modules/@immich/cli`, pinned to one release) and AIM starts it with its own Node on the package's entry file, not through a shell and not from `PATH`. A copy in the
  [tools folder](#the-tools-folder) is used instead when there is one, and a copy on `PATH` is used only when the shipped one is missing. On an install with no copy at all, a broken one, the exporter fails with
  `immich CLI not found: it ships with AIM, but this install has no copy, and none is in the tools folder or on PATH`.
- The CLI would follow a redirect with the API key, and AIM cannot configure it. So the exporter first sends one
  unauthenticated `GET /api/server/ping` per job (and in Test, before `immich server-info`) and fails every file with
  `<status> <reason> — set the final address` on a 3xx, before any `immich` program starts. A ping that fails or times
  out says nothing: the CLI then reports what it sees.
- Its Test button runs `immich server-info` and gives up after 30 seconds.
- Cancel ends the running `immich upload` and what it started; the files of that call fail as `Cancelled` and no further call
  starts. An upload has no time limit of its own: a stalled server holds the job until Cancel or until the CLI gives up.
- Each file's result comes from the JSON that `-j` prints, not from the CLI's exit code. A CLI
  without `-j` cannot be used.
- No JSON at all fails every file of that call with `immich-cli gave no JSON result`.
- A file the JSON lists without an asset id fails with `immich-cli gave no asset id`. It may still
  have reached Immich.
- A file the JSON does not list fails with the CLI's error for it, or `Not uploaded by immich-cli`.
- A CLI that exits non-zero fails every file of that call, even files it uploaded. A retry finds
  them in Immich and marks them `skipped`.
- A CLI crash shows its cause, such as `Error: connect ECONNREFUSED 127.0.0.1:2283`. On a host
  that resolves `localhost` to two addresses, it shows the last address refused.
- `visibility` reaches the CLI as `--visibility timeline` or `--visibility archive`, which the
  shipped `@immich/cli` 3.3.5 accepts.
- The CLI dates an asset by its file time. A file whose file time is before 1990 is uploaded from
  a copy in `<AIM_CONFIG_DIR>/work/<job id>/immich-cli/` whose file time is the job's start; the
  file itself is never changed. The copies go when their call ends, whether it worked or not. Before
  staging a batch the exporter reads the free space of `/config/work` less a 1 GiB reserve and stages only as many copies as
  fit, in smaller calls when it must (the job log says once `Immich (CLI): staging in smaller batches, the work dir has room for
  X of copies beyond its reserve`). A file whose copy alone does not fit fails with `No room to stage: needs X, Y free beyond
  the reserve`, and the rest of the job goes on; a Retry stages it again once there is room.
- A copy that cannot be made fails that file alone. A card that cannot be read fails it as a read
  error.

## rclone

### One rcd for every instance

- The worker runs one `rclone rcd` for all rclone exporters. It starts on first use and stops at shutdown. Since `v1.19.5` it has **a user name and a password of its own, made anew for each start** (192 random bits each, base64url), passed to rclone in the child's environment (`RCLONE_RC_USER`, `RCLONE_RC_PASS`) and never on its command line (`rclone rcd --rc-addr <address> --config <file> ...`, no `--rc-no-auth`); they live in memory only, in the worker and in the child. Every call, the readiness probe and `core/quit` carry the child's `Authorization` header, a call is sent only to a child that has answered `core/pid` with its own pid, and nothing is sent before rclone has written `NOTICE: Serving remote control on http://<its address>/` to its standard error (a program that holds the port is therefore never sent a password: the new child cannot bind, exits within about 130 ms and the start reads rclone's bind error). A service that answers 401, or the 403 of a service with no authentication, is `something other than AIM's own rclone answered on <address> and refused the password made for it; AIM will start rclone again`: it is ended without `core/quit` and replaced at the next call (its jobs are lost, as in any restart). Credentials, their base64 and the user are masked in every error and log text AIM builds from rclone's output.
- **The port is `127.0.0.1:5572` when it is free**, and when another program holds it (a second account's AIM, an rclone of your own) the one retry uses one free loopback port found at that moment; each later start of the same worker asks for 5572 first again. A held port is told by the child's exit, so the first log line is `rclone rcd could not use 127.0.0.1:5572 (its port is held by another program); starting it on 127.0.0.1:<port>`. A second AIM on the same computer (for example the desktop app of a second Windows account) therefore no longer fails its rclone destinations and its rclone remote source. In the image the address is only inside the container. An orphaned service of a killed worker keeps its port, but its password was in the dead worker's memory, so nothing can use it, and the next start takes another port. Which of the two start errors of [rcd errors](#rcd-errors) a held port gives no longer matters, since the start is retried; two Windows accounts at once have not been tried; the case is covered by the worker's tests and by the real rclone with another program on 5572.
- rcd starts with the `extra_flags` of every enabled rclone instance and one `--bwlimit`. Each
  option therefore applies to every instance, and to every remote of its backend.
- When instances set different `bwlimit` values, the instance with the lowest `order` wins. The log
  says `rclone instances set different bandwidth limits (...); rclone keeps one for all, so "<name>"'s <limit> applies`.
- A settings save that changes rcd's options (an `extra_flags` or `bwlimit` change, or enabling,
  disabling or reordering an instance that sets one) restarts rcd.
- Copies in flight during that restart fail with `rclone restarted`. They can be retried.
- AIM asks the daemon to quit through its own `core/quit` call before it signals it, at shutdown, at that restart and after a failed start; see
  [How a tool is ended](#how-a-tool-is-ended).

### `extra_flags`

- An entry is `--<backend>-<option>=<value>` for the backends `s3`, `drive`, `b2`, `sftp`, `smb`,
  `onedrive`, `azureblob`, `gcs`, `webdav` and `ftp`.
- The value always follows `=`. A boolean option is written `=true` or `=false`.
- The four bare switches `--fast-list`, `--no-check-dest`, `--ignore-checksum` and `--size-only`
  are also allowed.
- Anything else is refused with `Flag not allowed`. `--s3-storage-class STANDARD_IA` as two entries
  is refused; write `--s3-storage-class=STANDARD_IA`.
- Options that run a program, point a backend elsewhere or carry a credential are refused even in
  that form. That covers names ending in `-command`, `-host`, `-url`, `-endpoint`, `-proxy`,
  `-socks-proxy` or `-port`, the credential endings (`-user`, `-pass`, `-key`, `-token` and the
  like), and `--sftp-ssh`.
- Put those settings in `rclone.conf` instead.
- An entry that fails both rules gets one `Flag not allowed` error.
- When rclone refuses an option at start, every rclone instance fails with a message that names the
  instances that set it, followed by rclone's own error output:
  `rclone rcd did not start: unknown flag --x in the extra_flags of "NAS" (nas)`, or
  `rclone rcd did not start: invalid value for --sftp-set-modtime in the extra_flags of "NAS" (nas)`.

### `bwlimit`

- `bwlimit` takes one rate (`20M`), an upload and download pair (`10M:1M`), `off`, or a timetable
  such as `08:00,5M 23:00,off`.
- Spaces around the value are ignored. The entries of a timetable are separated by single spaces.

### Remotes

- Remotes must be defined in `rclone.conf` (`/config/rclone/rclone.conf`).
- rcd starts with `--config` pointing at that file, so `RCLONE_CONFIG` has no effect.
- rcd starts without the container's `RCLONE_*` variables, except `RCLONE_CONFIG_PASS` and
  `RCLONE_PASSWORD_COMMAND` (and the two `RCLONE_RC_USER` and `RCLONE_RC_PASS` AIM adds itself: a stray `RCLONE_RC_*` of the environment, in any case, never weakens or replaces them). A remote defined only by `RCLONE_CONFIG_<NAME>_*` variables does not
  exist for AIM.
- `remote` is a bare remote name. It starts with an ASCII letter, digit or `_`, and holds only
  those, spaces, `.`, `@`, `+` and `-`.
- A name `rclone.conf` does not hold fails with `Unknown rclone remote "<name>"`.
- When the Settings page cannot load the remote list, it says why and offers Try again. Since `v1.18.4` the reason is rclone's own: `GET /api/rclone/remotes` answers a 503 `{ error }` when rclone could not start or list (for example `rclone rcd did not start: ...`), with any `user:pass@` of an address removed and at most 500 characters; before, the page read "Could not load the choices: Internal error" and the cause was in the worker's log only. Shown with an address function that throws, not with a real rclone that fails to start.

### Copies

- A file already at the destination name is the same file when its size matches and its modtime
  is within the backend's modtime precision of the source's, with at least 1 second allowed. The
  copy is then `skipped`.
- On a backend that keeps no modtimes, the size alone decides.
- Any other file at that name sends the copy to `_1`, `_2` and so on. rclone has no `collision`
  setting.
- With `--sftp-set-modtime=false`, uploaded files keep the server's time. Every re-run then lands
  new `_n` copies.
- With the layout's `sidecars` on, each of a clip's sidecars (see [Pro cameras](#pro-cameras-sidecars-and-proxies))
  is copied after the clip lands, to beside it under the same naming as the Folder exporter's. A sidecar whose name
  holds a different file is not overwritten; one that cannot be read or copied is a warning in the job log
  (`Sidecar <relpath> not copied: <reason>`) and never fails the clip. Sidecars add no bytes to the progress. It is
  off by default. A sidecar never shares a name with a clip of its OWN job that has not landed yet, and a clip never takes a name a sidecar holds (since `v1.18.4`; before, a photo's voice memo `100X/IMG_0001.WAV` and a standalone `101X/IMG_0001.WAV` of the same job could both be written to one name and one file lost): an optional sidecar whose name a clip of the job has claimed is left out with the info line `<relpath> is the name of a file of this job`, an essential one takes the next free `_n`, and the clip takes `_n` where a sidecar got the name first. So "rclone never overwrites a file" holds inside one job as well as against another job. The Folder exporter places exclusively and is unchanged. Shown with held stats; the real rclone was not run for it.
- A cancelled copy may leave a partial file at the destination (seen with rclone 1.60).
- When rcd will not stop a cancelled copy, AIM does not wait for it. The job log says
  `rclone job N was not stopped: …`, and the file may still appear at the destination.

### rcd errors

- Each call to rcd gives up after 120 seconds with `rclone rcd did not answer <path> within 120 s`.
- A call that cannot connect reads `rclone rcd unreachable: fetch failed (ECONNREFUSED)`.
- A new rcd has 20 seconds to answer with its own process id, and each probe may take 1 second. Starting rclone takes a fraction of a second on an idle PC and
  several seconds on a busy one (every core taken, as during a transcode), so the wait is long; a child that exits ends it at once. Each start that answers is
  logged once, `rclone rcd answered on 127.0.0.1:5572 after 230 ms (pid 4242)` (the address is the one it really got), so a slow start shows before it fails. The 20 seconds include the wait for the line `Serving remote control`.
- An rcd that never answers fails with `rclone rcd did not answer on <address> within 20 s`.
  A held port is normally told by `rclone rcd exited with code 1 before answering: <rclone's bind error>` and retried once on another port (above). `; the port is held by another process (pid N)` is added only when **another pid answers an authenticated probe** (a shim in front of rclone, below), and `(it refused the password)` when the answer was a refusal. rclone's own error output, if any, follows. A call made while a restart is under way, or after the child exited, is `rclone rcd unreachable: it is not running, so it has no address yet` and sends nothing; an exited child is replaced at the next call.

## Webhook and script

Two exporters tell something else that a job's files arrived. Both send the same job manifest, take photos, videos and audio, make
no copy of their own, and have a Test button. Neither moves a file: put them after the Folder or rclone instance in the order, so
the manifest lists where that instance put each file.

- A webhook or script instance makes the Folder exporter compute SHA-1 as it copies, as an Immich or a Manifest instance does,
  and the manifest lists it. It costs one extra hash per copied file. Restic, rclone, Immich (CLI) and the Media server do not
  ask for it, so a job with only those computes none.
- Both run once per job, with every file of the job, and report every file alike unless a script says otherwise.

### The job manifest

One JSON document, `schema_version` 1. Keys are snake_case and times are ISO 8601. A change of shape bumps `schema_version`.

```json
{
  "schema_version": 1,
  "job": {
    "id": 42,
    "volume_id": "7A3B-91C2",
    "card": "Camera A",
    "nickname": "Camera A",
    "started_at": "2026-11-08T09:30:00.000Z",
    "host": "aim",
    "app_version": "1.15.0",
    "idempotency_key": "9f2c…"
  },
  "files": [
    {
      "relpath": "DCIM/100MSDCF/DSC00001.JPG",
      "size": 8453120,
      "mtime": "2026-11-08T09:12:44.000Z",
      "taken_at": "2026-11-08T10:12:41",
      "kind": "photo",
      "hashes": { "xxh128": "…", "sha1": "…" },
      "locations": [
        { "exporter_id": "nas", "status": "done", "location": "/photos/2026/2026-11-08/DSC00001.JPG", "verified": true }
      ]
    }
  ]
}
```

- `card` is the nickname, else the label, else the volume id. `nickname` is there only when the card has one.
- There is one entry for each file and for each file a transform derived from it. A derived file has `variant` (`proxy`, say) and
  `derived_from` (its source's `relpath`); its `relpath` may equal its source's when the format is the same.
- `taken_at` is the capture time as the camera wrote it, with no time zone. A file with none has no `taken_at`. `hashes` holds
  what AIM has computed: `xxh128` once the Folder exporter copied the file, `sha1` too (see above).
- `locations` lists, in the order they ran, what the exporter instances before this one reported for the file: their id, the
  `status` (`done`, `skipped` or `failed`) and the `location` and `verified` they gave. In a Retry it starts with what the jobs
  it retries did or skipped for the file (a failed result never appears there, because the Retry re-runs that instance), and an
  instance that gave the same `location` in two jobs of the chain is listed once, where the oldest job put it. It is
  empty for the first instance in the order of a first run, and it never lists the webhook or script itself.
- The Test button sends a sample of the same shape: job 0, `"test": true` at the top level, two sample files.

### Webhook

Settings lists this exporter as "Webhook (job manifest)", because the generic webhook notifier is the other Webhook.

- The manifest is POSTed as `application/json` to `url` (http or https, no user name or password in it) with these headers:
  - `Idempotency-Key`: the hex SHA-256 of the job id, a newline and the job's files sorted as `relpath` (`relpath/variant` for a
    derived file) and joined by newlines. The same job and the same files give the same key; it is also `job.idempotency_key`.
  - `Authorization: Bearer <token>`, when a bearer token is set.
  - `X-AIM-Signature: sha256=<hex>`, when a signing secret is set: the HMAC-SHA256 of the exact request body with that secret.
    Verify it over the raw bytes before parsing. The signature covers the exact body and nothing else, and it carries no timestamp:
    verify it, then refuse an `Idempotency-Key` you have already seen. That is the replay guard (a receiver written to another
    convention that expects a timestamp will find none).
- The answer decides every file at once:
  - Any 2xx but 208: every file is `done`, with the URL (without its query string) as the location. The location is the URL as a
    browser normalises it (lower-case host, default port dropped, dot segments resolved; percent-escapes are left as written).
  - 208 or 409: every file is `skipped`, at the same location. **Answer 208 or 409 when you have seen the `Idempotency-Key`
    already.** The key is the same only for the same job and the same files, so it protects a request AIM sends twice. A Retry
    is a new job with a new key: a receiver that must never act twice on a file also keys on the file itself (`relpath`,
    `size`, `mtime`, `hashes`).
  - A Retry re-runs only the instances that failed. Its webhook instance still lists where the original job (and any earlier Retry
    in the chain) put each file: `locations` starts with the destinations the chain's earlier jobs landed, oldest job first, then
    this job's own. So a receiver that was down sees the files' real locations when the Retry reaches it.
  - Anything else: every file fails with `HTTP <status> <status text>`, such as `HTTP 500 Internal Server Error`.
  - No answer within `timeout_s` (5 to 300, default 30), or a network failure: every file fails with the reason
    (`request timed out after 30 s`).
- A redirect is not followed: it fails the files with its status (`HTTP 302 Found`), so the body and signature never go to an
  address nobody set. Put the final address in `url`.
- Behind a proxy, the webhook needs `NODE_USE_ENV_PROXY=1` on the container: Node's `fetch`, which the worker uses for it, follows
  `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` only then (see [Behind a proxy](deploy.md#behind-a-proxy-for-aims-own-requests)).
- There are no retries and `Retry-After` is not read. A failed job's files are retried with Retry failed on the job page.
- The token and the secret never appear in the job log, in a file's error or in a Test result. The address does appear in the
  location, minus its query string; keep a secret that a URL carries in the query, not the path.
- The Test button posts the sample manifest and shows the status line; 2xx, 208 and 409 count as working.

### Script

- Put executables in `/config/scripts/` (the `scripts` folder beside `aim.db` on the config volume; create it in the volume you
  mount at `/config`). AIM reads the folder when a job runs, so a script can be added or edited while AIM is running. `script` is
  the file's name, or its path below that folder (`team/notify.sh`). An absolute path, a path with `..` and a symlink in the
  folder that leads out of it are refused: when Settings are saved (`The script must be a file in /config/scripts…`), when the
  job starts and by the Test button.
- A file ending in `.mjs`, `.cjs` or `.js` is run under AIM's own Node (`node <file>`) and needs no execute bit. Any other file is
  run directly, so it needs the execute bit and a `#!` line (`chmod +x`), and the interpreter it names must be in the image: it
  has `sh` and `node`, not Python. Nothing is run through a shell, and the script gets no arguments.
- On Windows a script must end `.mjs`, `.cjs`, `.js` (run with AIM's own Node) or `.exe` (run directly). A `.cmd`, `.bat`, `.ps1` or any other file is
  refused when Settings are saved, when the job starts and by the Test button: `On Windows a script must be a .mjs, .cjs, .js or .exe file; <name> is not one`.
  On Linux and macOS nothing changes. The scripts folder is `scripts` in the config folder (`/config/scripts` in the image,
  `%ProgramData%\AIM\scripts` on Windows), and the Script field and the save-time message `The script must be a file in <folder>…` name the real one.
- It runs in `/config/scripts` as its working directory, once per job, with:
  - the manifest on **stdin**, as one JSON document. Read it to the end;
  - the job's idempotency key in `AIM_IDEMPOTENCY_KEY` (the webhook's `Idempotency-Key`). **A script owns its idempotency:** AIM
    may run it again for the same job and files, and a Retry of failed files is a new job, with a new key, that sends them again.
    Remember the keys (or the files) you have handled and answer `skipped` for a repeat. The Retry's manifest lists where the
    original job (and any earlier Retry in the chain) put each file, oldest job first, before this job's own.
- Exit 0 marks every file `done`, with `script:<name>` as its location. A non-zero exit fails every file with
  `exit <code>: <the last 10 lines of stderr>`.
- A script that wants to say more prints one JSON object per file on stdout, one per line:
  `{ "relpath": "DCIM/100MSDCF/DSC00001.JPG", "status": "done", "location": "https://…" }`. `status` is `done`, `skipped` or
  `failed`; `location` is what the job page shows; `error` is the reason for a `failed` line. A line may add `variant` to name
  a derived file; without it the line covers every entry with that `relpath`. Lines that are not such an object (chatter, progress,
  a JSON line with no `relpath` or an unknown `status`) are ignored. A file that no line names gets the exit code's verdict, so a
  script that prints lines for the files it handled and then exits non-zero fails only the rest.
- `timeout_s` (10 to 3600, default 600) bounds the run. A script that outlives it is killed with everything it started, and the
  files fail with `script timed out after N s` and the last stderr lines. Cancelling the job kills it the same way.
- The Test button checks that the file is there, is a file and, for a script that runs directly, is executable. It runs nothing.
- A script runs as the worker's user (in the container on Linux), so only put there what you would run yourself. It does not get the
  worker's environment: it sees `PATH`, `HOME`, `TMPDIR`/`TEMP`/`TMP`, `TZ`, `LANG` and every `LC_*` the worker has,
  `USER`, `LOGNAME` and `SHELL`, on Windows also `SYSTEMROOT`, `APPDATA`, `LOCALAPPDATA`, `COMSPEC` and `PATHEXT` (decided by the platform AIM is given, not read at load; Node itself copies `USERPROFILE`, `USERNAME`, `SYSTEMDRIVE`, `WINDIR`, `HOMEDRIVE`, `HOMEPATH`, `USERDOMAIN` and `LOGONSERVER` from the worker's own environment into any program it starts on Windows), the proxy settings (`HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY`, in either case, and
  `NODE_USE_ENV_PROXY`), the certificate settings (`SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`, `CURL_CA_BUNDLE` and
  `REQUESTS_CA_BUNDLE`) and AIM's `AIM_PUBLIC_URL` when it is set (a link to `<url>/jobs/<AIM_JOB_ID>` takes you to the job). A hook receives the
  address as AIM reads it, with no trailing slash (`https://aim.example/` arrives as `https://aim.example`); a value that is
  not a full `http://` or `https://` address, or carries a user name or password, is ignored with one warning in the log that
  never repeats the value, and the hook does not get the variable.
  AIM adds `AIM_CONFIG_DIR`, `AIM_IDEMPOTENCY_KEY` and `AIM_JOB_ID` (the job's number). It still never sees `AIM_PASSWORD`,
  `AIM_USERNAME` or `NODE_OPTIONS`, nor any other variable the container was started with. A script that needs a secret reads
  it from a file in the scripts folder.
- Behind a proxy, what a hook does depends on the tool. curl and similar tools follow the proxy variables and the CA settings
  they are handed, and need nothing more. Node's `fetch` follows `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` only when
  `NODE_USE_ENV_PROXY=1` is set on the container (AIM then passes it to a node hook), or when the hook calls
  `http.setGlobalProxyFromEnv()` first (Node 24.5 or later). The image has no Python, so `REQUESTS_CA_BUNDLE` matters only to a
  hook that brings its own interpreter. See [Behind a proxy](deploy.md#behind-a-proxy-for-aims-own-requests).

## Manifest

The `Manifest` exporter writes the [job manifest](#the-job-manifest) to a folder, one file per job, as JSON, CSV or both. Use it for
a record of what a card brought in and where every file went, or a spreadsheet to sort and filter. It takes photos, videos and
audio, makes no copy of its own, and has a Test button. Like the webhook and the script it makes the Folder exporter compute SHA-1,
and the manifest lists it.

- **Put it last in the order.** It lists what the instances before it reported (`locations`), so an instance placed earlier lists
  only what ran before it, and one placed first lists no location at all. AIM does not move it for you: Settings shows a note
  under the instance's name, and the order is yours to set (drag it to the end).
- **Folder** is where the files go. It must be an absolute path under `AIM_ALLOWED_ROOTS` (Settings refuses it otherwise), and it
  must exist when the job runs: AIM does not create it, so an unmounted share is an error and not a stray folder on the
  container's disk. The default is `/import`.
- **Format** is `json` (the default), `csv` or `both`.
- **File name** is a template without the extension, which AIM adds (`.json`, `.csv`). The default is
  `{YYYY}-{MM}-{DD} {card} job-{job}`, which makes `2026-11-08 Camera A job-42.json`. It takes the layout tokens (the same ones
  as the Folder exporter's templates: `{job}` is the job's number, `{card}`, `{import_date}` and the date tokens work), rendered
  with the first file of the job. The date tokens use its capture date, and its modification time when it has none. A `/`
  makes a subfolder, which AIM creates. Every part is made safe as a file name (no separators, no `..`), so a name cannot leave the
  folder. Keep `{job}` in it: two jobs with the same name replace each other's manifest. The name is rendered from the job's
  first file, so a card that spans midnight, or a Retry over a subset of the files, can render a different date and leave a
  second manifest for the same job; keep date tokens out of the name when a card can span days, or accept the second file.
- The **JSON** file is the document in [The job manifest](#the-job-manifest), indented by two spaces, with one entry for each file
  and each derived file.
- The **CSV** file has the header
  `job_id,relpath,size,mtime,taken_at,kind,variant,derived_from,xxh128,sha1,locations` and one row per entry, in the order of the
  JSON `files` (RFC 4180: CRLF line ends, a field with a comma, a quote or a line break in quotes). `job_id` repeats on every row so
  a file says which job it belongs to. An empty cell is a field the entry does not have. `locations` is
  `exporter=status[:verified|:unverified][@location]` for each earlier instance, joined by `;`, such as
  `nas=done:verified@/photos/2026/DSC00001.JPG;hook=skipped@https://example.test/hook`. A `%`, a `;` or (in the exporter's id) a `=`
  inside a value is written `%25`, `%3B` or `%3D`. A spreadsheet runs a cell that starts with `=`, `+`, `-`, `@`, a tab or a
  carriage return as a formula, and a file name on a card can be anything, so AIM writes such a text cell (any column but
  `job_id` and `size`) with one `'` in front, in quotes: a file called `=SUM(1)` shows as `'=SUM(1)` in the CSV, and a
  spreadsheet shows it as text. Strip that one leading `'` if a script reads the CSV; the JSON file has no such change.
- Both files are written whole to a hidden `.part` file and renamed into place, so a reader sees the old file or the new one. The
  job page shows the JSON path (the CSV's when the format is `csv`) as every file's location.
- **A second export of the same job** skips. The file on disk is the record: when the manifest at the name's path is this job's
  (`job.id`, or the `job_id` column of a CSV) and lists a file, that file is `skipped` at the manifest's path and nothing is
  rewritten; a file it does not list (one a second export of the same job adds) is added to it, and its result is `done`. The
  earlier entries are kept as they were, except for their `locations`: when the second export knows any destination of a
  listed file, those replace what the first wrote (an instance that reported later shows up), and the manifest is rewritten
  if that changed an entry. Because the disk decides, a restart between the two exports makes no difference. A
  manifest of another job at the same path is replaced, and a file there that is no manifest is overwritten. With `both`, a
  missing second file is written again; when that is the JSON and only the CSV is left, the `job` block is rebuilt with a fresh
  `started_at`, since a CSV carries none.
- A failure fails every file of the job with the reason (the folder is missing or outside the allowed roots, the disk refused the
  write). A Retry writes it again.
- A Retry is a new job, so it writes a second file, named for the Retry's job id with the default name (`job-<retry id>`), and its `idempotency_key` is new.
  Its manifest lists where the original job (and any earlier Retry in the chain) put each file, oldest job first, before this job's
  own, so a Retry that reaches a destination that was down records the files' real locations. Key on the file as well as the job.
- The Test button checks the folder the same way a job does and writes and removes a small probe file in it.

## Media servers

The `Media server` exporter copies a job's files into a folder the way the Folder exporter does, then asks a Jellyfin, Emby or Plex
server to rescan that library so the new files show up without waiting for the server's own schedule. Use it for home videos: it
takes **videos only** by default, and photos too when **Photos too** is on (a photo no other instance takes is then listed as
`skipped`, reason `not_taken`). It has a Test button.

- **Server**, **URL** and **API key** say which server answers and how to reach it. Jellyfin and Emby: make a key in the
  Dashboard (Advanced, API Keys); Jellyfin 12 no longer accepts the `X-Emby-Token` header alone, so AIM sends the
  `Authorization: MediaBrowser Token` header as well. Plex: the key is your `X-Plex-Token`. The key is a secret like the Immich one: Settings shows
  only its last four characters, and AIM sends it in a request header and nowhere else (never in the address, the job log or an
  error). AIM does not follow a redirect from the server, since it would carry the key to another address.
- **Library** is picked from the server's own list. Fill in the server, address and key, press **Test**, and the field turns into a
  select of the libraries by name (it stores the library's id: the item id on Jellyfin and Emby, the section key on Plex). Until a
  Test has answered, the field is a text box holding what is saved. A new instance can be tested before it has a library: the Test
  lists them and warns that none is chosen. An instance with none chosen copies nothing and reports "Choose a library" at job
  start. A library the server does not have makes the Test fail, and still lists the ones it has. The list stays in the form after
  you change the server, address or key, so press **Test** again to load the new server's libraries; it is gone when the page is
  reloaded. The server's list is read up to 4 MiB, so a Jellyfin or Emby server with many libraries (each carries its full
  options) still lists them all on Test; an answer larger than that is cut and reads as "not a library list".
- **Folder, layout and the rest** are the Folder exporter's settings (root, videos root, folder and file name templates, collision,
  verify, free space), and the copy is the Folder exporter's: the same results, the same skipping of a file already there, the same
  location on the job page. This type leaves out the Folder exporter's manifest, ASC MHL and "copy every file of the card" options.
  Point the folder at a path the media server reads, and add that folder to the library on the server.
  A card may give this instance its own **Folder template** (Cards, the card's rules: the row "<instance> · Folder template"), as
  it may for a Folder instance; the template is checked like the Folder's, and the server, address, key and library stay the
  instance's. A card that should land in a library folder of its own therefore needs no second instance.
- **The rescan** runs once the job's files are copied.
  - Jellyfin and Emby: `POST /Items/<library id>/Refresh?Recursive=true` (with `MetadataRefreshMode=Default` and
    `ImageRefreshMode=Default`, so new files get their metadata and nothing existing is replaced), one call for the whole job.
  - Plex: a partial scan, `GET /library/sections/<key>/refresh?path=<folder>`, one call for each distinct folder the job wrote to.
    The server reads the path as **it** sees it, and AIM sends the path it wrote to. The folder must therefore be mounted at exactly
    the same path inside the Plex server as inside AIM (for a Docker Plex, mount the same host folder at the same container path);
    there is no path-mapping setting. If the paths differ, Plex answers the scan with success and indexes nothing, and nothing in
    its answer says so. AIM therefore compares the folder with the library's own folders, which Plex lists with the section: when
    the folder is under none of them, **Test** answers ok with the warning `The folder /import/plex is not one of the library's
    folders (/data/photos): Plex will not index it` (the library's folders joined with commas), and a job writes the same sentence
    to its log as a warning, once per job, before the first scan. Either warning is advice, not a refusal: the scans still run,
    since the Plex server may map paths AIM cannot see (a Docker mount, a share under another name). A Test with no library
    chosen has nothing to compare and says nothing about the folder. A Test with a root that holds a template checks its fixed
    part, cut at the segment with the first `{` on either `/` or `\`, so a Windows-style root such as `D:\Photos\{YYYY}` is
    checked as `D:\Photos`. A layout that files by date makes one folder per day, so a card that spans many days makes many calls,
    one after the other.
  - The rescan runs when the job has at least one file at the destination, copied now or already there (a second export that skips
    every file still asks, which is cheap and makes a Retry heal a rescan that failed the first time), and not when every file
    failed.
  - A Jellyfin or Plex library that was created over an empty folder ignores the rescan (Jellyfin answers 204 and Plex 200, and
    nothing is indexed) until the server has had one full scan. After the first import, press **Scan All Libraries** in the Jellyfin
    Dashboard (Libraries), or **Scan Library Files** on the library in Plex, once; every rescan after that works. A library created
    over a folder that already had files is not affected, nor is Emby.
- **A failed rescan does not fail the job.** The files stay `done`, the job's status does not change and nobody is notified; the job
  log gets one warning, `Jellyfin rescan of <library> failed: HTTP 401 Unauthorized` (or `Plex`, `Emby`, with the reason: a refused
  key, another status, a timeout after 30 seconds, an unreachable server). Plex stops at the first folder that fails. The server
  scans on its own schedule anyway, and **Retry** on the job asks again. For Plex, the one request that lists the sections before
  the first scan (the folder check above) is only advice: a list the server refuses or does not answer is its own warning,
  `Plex library list failed, the folder check was skipped: <reason>`, and the scans are made anyway; a scan that fails is a second line.
- **Test** checks the folder like a job does, then asks the server for its libraries with the key and for its version, and answers
  for example `Jellyfin 10.10.3, 3 libraries; Writable, 412 GB free`. A refused key reads `Jellyfin refused the API key (HTTP 401
  Unauthorized)` (never the key), and a server that does not answer reads `Cannot reach Jellyfin: <reason>`. Each request in a Test
  gives up after 8 seconds. For Plex it also checks the folder the job would write to (the videos root, and the root too when
  photos are taken) against the chosen library's folders, as the rescan bullet above describes; a root written with a template is
  cut at the segment before its first `{`.
- It is not part of the health strip.

## Restic

The `Restic` exporter backs a job's files up into a [restic](https://restic.net) repository: one snapshot per job, with every file
of the job in it. It takes photos, videos and audio, keeps no copy of its own, and has a Test button. The image carries restic
([deploy](deploy.md#restic)).

- **Repository** is a folder (under `AIM_ALLOWED_ROOTS`, like the Manifest root), or `s3:`, `b2:`, `rest:` or
  `rclone:<remote>:<path>`; a path that is none of them is refused at save. `sftp:` is refused too (at save, at job start and by
  Test) because it needs an `ssh` client the image does not have: use an `rclone:` repository over an rclone `sftp` remote. A
  repository address that carries `user:pass@` is refused as well: put a REST server's login in the **REST user** and **REST
  password** fields. An `rclone:` repository is `rclone:<remote>:<path>`, where `<remote>` is the name of a remote in
  AIM's `/config/rclone/rclone.conf` (starting with a letter, digit or `_`, then also spaces, `.`, `@`, `+` and `-`, as for the rclone exporter), and
  uses it through the image's rclone. rclone connection strings (`rclone:nas,host=other.example:repo`,
  `rclone::sftp,host=…:repo`) are refused, as they are for the rclone exporter and source: an option appended to a
  remote's name could send that remote's stored password to another host. `s3:` and `b2:` repositories take their credentials (`AWS_ACCESS_KEY_ID`,
  `AWS_SECRET_ACCESS_KEY`, `B2_ACCOUNT_ID`, `B2_ACCOUNT_KEY`) from the container's environment.
- **rclone for an `rclone:` repository.** restic starts rclone itself. When the rclone AIM resolved is in the tools folder or, on Windows, in the folder of programs that ship with AIM
  ([The tools folder](#the-tools-folder)), restic is started with `-o rclone.program=<that rclone>`, so that rclone is the one it
  uses; an rclone found on `PATH` is left for restic to find, as before. On Windows an rclone that is only a `.cmd` shim is refused with the
  shim message before restic runs.
- **Password** is a secret like the Immich key: Settings shows only its last four characters. AIM hands it to restic in the
  environment (`RESTIC_PASSWORD`), never in a command line, and it is masked in the job log and in an error (see Error text below). Any `RESTIC_*` or
  `RCLONE_*` variable the container itself has is removed for restic's calls (an encrypted `rclone.conf`'s `RCLONE_CONFIG_PASS`
  stays), so a stray `RESTIC_PASSWORD_FILE` cannot change what a call does. There is no way to recover a lost password.
- **REST user** and **REST password** (both optional) are for a `rest:` repository that asks for a login. The password is a secret
  like the repository password; both go to restic in the environment (`RESTIC_REST_USERNAME`, `RESTIC_REST_PASSWORD`), never in a
  command line or in the address.
- **Tags** are templates rendered once per job, with the job's first file: the default `job-{job}` and `{card}` (the card's nickname,
  else its label) tag a snapshot with the job number and the card's name. Commas become `_`.
- **Create the repository if it does not exist** (off by default) runs `restic init` when the location holds no repository. With it
  off, a location with no repository fails with "There is no repository at that location".
- **Start and Test** open the repository with `restic cat config` (30 seconds), and `restic init` for a repository AIM creates
  gets 120 seconds. A job's cancel ends either at once. A wrong password reads "Wrong password for the
  repository", a local folder outside the allowed roots is refused, and a missing restic reads "restic is not installed". The Test
  says when it created the repository. A job opens the repository once for each Restic instance: the check at its start, the one
  made again when an instance before it has run, and the backup share a single `cat config` (and a single `init`); the Test always
  opens it afresh.
- **Results.** The job's files go to restic in one `restic backup`, and the files settle when the snapshot is saved, since their
  location names it. A new or modified file is `done`, an unchanged one `skipped`, each at `<snapshot id>:<path>` (the short
  snapshot id and the path restic recorded). A file restic could not read is `failed` and the rest are still saved (the snapshot is
  then incomplete, which restic reports as exit code 3). A failure of the whole backup (a locked repository, a full disk, a
  connection that dropped) fails every file of the job with restic's last lines, and **Retry** runs it again.
- **Every snapshot is made, even when nothing changed.** A second export of the same files makes a new snapshot that holds the same
  files, and lists each as `skipped`; restic stores the data once.
- **Paths and hosts.** restic records absolute paths, and reads each file where it stands when its turn comes. With Restic first in
  the order that is on the card, at `/media/aim/<volume id>/…`: the volume id is the filesystem's UUID, so the same card has the
  same paths from one mount to the next. With an instance before it, it is that instance's copy, at the Folder's or a media
  server's destination (`/import/…`, say). The snapshot records those paths, and `unchanged` on a later job compares them, so they
  are stable whenever a Folder or media-server copy runs first, whatever the source, a camera over PTP included. With Restic first,
  a camera, an rclone source or a browser upload is backed up from the job's work folder (`/config/work/<job>/…`), which is different
  for each job, so those files are `done` each time (restic still stores the data once). The snapshot's *host* is the card (its volume id), and restic compares a
  new snapshot with the card's latest one whatever files that one held, with inodes ignored (FAT and exFAT inode numbers change
  between mounts), so a file still unchanged is `skipped`. A drop folder has its folder as the path. In the repository, `restic
  snapshots --host <volume id>` lists a card's snapshots, and `--tag job-<n>` finds a job.
- **Derived files.** A snapshot of a derived file (a share copy, a conversion, a merge, a sidecar the stamp made) carries AIM's
  work path as the file's path, because restic backs up the file where AIM made it. In that path a folder (or source-extension)
  name with a character outside letters, digits, `.`, `_` and `-` is written as its cleaned name followed by `~` and eight hex
  digits (`Zo_~1a2b3c4d`). A file name keeps its name unless it passes 240 bytes, when it is cut and ends in the same kind of
  hash. On a `/config` whose file system ignores case (a Windows or macOS volume, never an ordinary Linux install), a folder
  with a capital letter gets the hash too (`DCIM~363284b0`) and a file name with a capital gets a folder of its own; the file
  keeps its name. AIM checks this once when it starts. If it cannot tell (the probe fails), it assumes the file system ignores
  case, so names with capitals get the hash, and the worker's log says so.
- **Retention is yours.** AIM makes one snapshot per job and never runs `restic forget` or `prune`. Thin the repository on your own
  schedule, with `restic forget --keep-… --prune` against it.
- **Error text.** A password or REST password is masked in error text and the job log only when it is at least four characters; a
  shorter one is not replaced. A login carried in a URL is always masked.
- **restic's cache** is kept in `/config/restic-cache`.

### Restic on Windows

The same exporter runs on Windows, with the program from [Tools on Windows](deploy.md#tools-on-windows) (restic 0.19.1, the version the real-tool tests run). What differs:

- **A snapshot's paths.** restic reports each file it saved as a path inside the snapshot, and on Windows that is not the path AIM sent: `C:\Users\me\a.jpg` is `/C/Users/me/a.jpg`, a share `\\host\share\a.jpg` is `/\\host\share/a.jpg`, and `\\?\C:\a.jpg` is `/\\?\C:/a.jpg`. AIM maps each report back to the file it sent (a drive letter
  in either case counts as one) before it decides that restic saved it; without that every file would read as not reported. The drive-letter form was measured with restic 0.19.1; a share and an extended path were measured through `\\localhost\C$` and `\\?\C:\` and are covered by tests of the mapping,
  not by a test against a real network share.
- **Paths are not stable between plugs.** restic records absolute paths. A card read in place has its drive letter in them, and the letter can change from one plug to the next, so a snapshot of the card's files has different paths each time. restic's de-duplication is by content, so the data is still stored once; what
  changes is a file's path in the snapshot, and so `unchanged`, which compares paths (Paths and hosts above says the same for a work folder).
- **Long paths, spaces and non-ASCII names** went through `--files-from-raw` in a test against the real restic: a drive letter, a folder with spaces, letters outside ASCII, an 8.3 temp folder and a path past 260 characters each gave one verdict, and the second job skipped all of them.
- **A restic that is ended mid-backup** leaves one stale lock in the repository. The next job backs up normally, because a backup takes only a shared lock and AIM never runs a command that needs the exclusive one (`forget`, `prune`, `check`);
  the stale lock stays in the repository until you run `restic unlock` yourself, which you may want to do before you run one of those by hand. This was observed on Windows with a real restic that AIM's own tree kill ended while it held the repository lock.
- **An `rclone:` repository** is started with `-o rclone.program=<path>` when AIM's rclone is in the tools folder or the bundled folder, quoted for restic's own splitting; a path with a drive letter, backslashes and a space worked against the real restic and rclone.

## Notifications and health

### Delivery

- Notifications go out one at a time, in the order they were raised, for all instances together.
- Each message to an instance gets one attempt and up to 3 retries, after 1, 5 and 20 seconds.
  Each attempt is abandoned after 10 seconds.
- A dead instance therefore holds the queue for up to about 66 seconds per message. Every other
  instance waits behind it.
- An instance whose settings fail its schema fails at once with `Invalid settings: …`, without
  holding the queue.
- Every delivery's outcome is written to the notification log, and the Notifications page shows it
  (below). A failed message about a job also adds `Notification "<name>" failed: <error>` to that
  job's log.
- An answer outside 2xx fails with its status line only, such as `503 Service Unavailable`. Its body
  is not read.
- A notifier (ntfy, Gotify, the webhook notifier, Apprise, and Test) does not follow redirects. A server that answers 301,
  302, 303, 307 or 308 (typically http redirected to https) fails the delivery with `301 Moved Permanently — set the
  final address`; enter the address the server finally answers at. Followed, a redirect would have turned the message
  into a body-less GET that counts as delivered, and a custom header such as `X-Gotify-Key` would be sent to the other
  host. An answer with no reason phrase (HTTP/2) reads just the status, `502`.
- Two wordings name a refused redirect. The notifiers, the Immich exporter and the Immich (CLI) exporter say
  `<status> <reason> — set the final address`; the Webhook (job manifest) exporter and the media servers say
  `HTTP <status> <reason>` (`HTTP 302 Found`). Neither group follows a redirect.
- A connection failure reads `fetch failed (<code>)`, such as `fetch failed (ECONNREFUSED)`.
- An instance's "last delivery" badge shows the outcome of its newest message.
- At shutdown, notifications get at most 5 seconds and no retries. What is left is dropped, and the
  log says `N notifications dropped at shutdown`.

### Events and templates

- A new instance sends `job.finished`, `job.problem` and `system.error`. `card.detected` and
  `card.removable` must be picked.
- `job.problem` covers jobs that end `partial` or `failed`, and goes out with high priority. A job
  you cancel sends nothing.
- `job.finished` goes out for a job that ends `success` and imported at least one file (since `1.19.25`). A job that
  succeeds with no file imported sends nothing: no entry on the Notifications page, no Windows pop-up, no unread dot and no
  message to ntfy, Gotify, a webhook or Apprise. That holds for a job that is kept because a file was left unsent, and for one whose
  files were all at the destination already. A check that finds nothing new leaves no job at all
  ([A check that finds nothing](#a-check-that-finds-nothing)).
- The default `title` and `body` describe a finished job. While an instance keeps them, the other
  events use their own:

  | Event | Title | Body |
  | --- | --- | --- |
  | `system.error` | `AIM: system error` | `{message}` |
  | `card.detected` | `AIM: {card} detected` | empty |
  | `card.removable` | `AIM: {card} safe to remove` | empty |

- A custom `title` or `body` is used for every event.
- Gotify gets the app token in the `X-Gotify-Key` header, not in the URL. A message for
  `job.problem` uses `priority_problem` (default 8), others `priority_default` (default 5). **Priority per event** (Settings,
  the Gotify instance) gives any of `job.finished`, `job.problem`, `card.removable`, `card.detected` and `system.error` a
  priority of its own, over those two levels; an event left empty keeps its level.

### Notifier settings

Every instance (Settings, Notifications) has a name, an enabled switch, the **Events** it receives, a **Title** and a **Body**, then the
fields of its type. **Send test** sends a fixed test message and shows the answer.

- The **Title** and **Body** are templates. Their tokens; one the event has no value for is empty, except the two counts, which are `0`:

  | Token | Value |
  | --- | --- |
  | `{card}` | The card's nickname, else its label, else its id |
  | `{label}` | The card's filesystem label |
  | `{job}` | The job number |
  | `{status}` | The job's status (`success`, `partial`, `failed`) |
  | `{files_done}`, `{files_failed}` | The job's counts of imported and of failed files |
  | `{size}` | The bytes imported, in decimal units (`6.4 GB`) |
  | `{duration}` | The job's run time (`4 min 12 s`) |
  | `{date_range}` | The capture days of the files, cut and never converted (`2026-10-01 – 2026-10-03`) |
  | `{job_url}` | A link to the job page; empty unless `AIM_PUBLIC_URL` is set |
  | `{message}` | The text of a `system.error`; empty for other events |
  | `{event}` | The event's name (`job.finished`) |

  A name that is not on the list stays as written, and so does a date or file token of a layout (`{YYYY}`, `{filename}`), which has no value here. The layout's other tokens render (`{import_date}` is today's date, `{camera}` is empty), and its filters (`{card|upper}`) work. The defaults are the title
  `AIM: {card} imported` and the body `{files_done} files ({size}) in {duration}. {files_failed} failed.`; the other events
  use their own while an instance keeps them (see above).
- **ntfy** takes `server` (the server's root; `https://ntfy.sh` unless you run your own), `topic` (required) and an optional `token`,
  sent as a bearer token for a protected topic. The rendered title goes in the `Title` header (text with accents or an en dash is
  sent as an encoded word, which ntfy decodes), the body is the message, `Priority` is `high` for `job.problem` and `default`
  otherwise, and `Click` is the job link when `AIM_PUBLIC_URL` is set.
- **Gotify** takes `server`, the application's `app_token`, `priority_default` (5), `priority_problem` (8) and **Priority per
  event**; see above.
- **Webhook** takes `url`, `method` (`POST`, or `PUT`), `headers` (extra request headers, such as an `Authorization` for a
  bridge; a secret, so Settings shows only the last four characters of each value) and `raw_json` (off). It sends JSON, and it is
  for Home Assistant, a Discord bridge or any server that takes a JSON body. Any 2xx answer is delivered. The body is a summary:

  ```json
  { "title": "AIM: Card A imported",
    "body": "118 files (6.4 GB) in 4 min 12 s. 0 failed.",
    "event": "job.finished",
    "job_url": "https://aim.example.com/jobs/42",
    "job": { "id": 42, "status": "success", "files_done": 118, "files_failed": 0 } }
  ```

  `job_url` is `null` without `AIM_PUBLIC_URL`, and `job` is `null` for an event with no job (`card.detected`, `system.error`). With
  `raw_json` on, the body is the event itself instead: `name`, `at` (an ISO time), then `job` (the job's row without its settings
  snapshot), `volume` (the card's row) and `message` where the event has them, so a receiver gets every count and time.

### Apprise

- The `Apprise` notifier posts to an [Apprise API](https://github.com/caronc/apprise-api) server, which reaches the 100-odd
  services Apprise knows. Set **Apprise API address** to the server's root, such as `http://apprise:8000` (a path is kept; a user
  name and password in the address are refused, as for the other notifiers).
- **Config key** names a configuration saved on the server: AIM posts to `<address>/notify/<key>` and the server decides where
  it goes. Leave it empty to post to `<address>/notify` with **Apprise URLs** instead: the services to notify, such as
  `ntfys://ntfy.sh/aim`, separated by commas or spaces. The key and the URLs are secrets like a token: Settings shows only their
  last four characters. One of the two is required; when both are set the key is used and the URLs are ignored.
- The message is the rendered title and body as plain text, with the job's link on its own line under the body. A message about
  a job with problems has Apprise type `failure`, any other `info`.
- The notifier follows the others' rules: a redirect is not followed (`301 Moved Permanently — set the final address`), an
  answer outside 2xx fails with its status line only (`424 Failed Dependency`, which an Apprise server answers when a service
  behind it refused), three retries, and Test sends the fixed test message. A failure never names the key or the URLs.

### The Notifications page

- The bell in the top bar opens it. The red number on the bell is the unread count, and the browser
  tab's icon carries a red dot while anything is unread.
- Settings → Notifications → AIM picks what the page keeps. The default is `job.finished`,
  `job.problem` and `system.error`. The page needs no notifier: with none configured, each entry
  says `Shown here only`. A new entry also pops up as a toast in every open AIM tab; entries that
  were already unread when a tab opened raise none, but the bell counts them.
- An entry is unread until you press `Mark read`,
  press `Mark all read` (which marks every unread
  entry up to the newest one shown, on any page; under an event filter it marks only that event's entries, and the other
  events' unread entries stay unread and the bell keeps counting them) or follow its link,
  or the link of its toast, with a click or a middle-click. Read entries stay, greyed.
  The state is shared by everyone who signs in.
- **Opening the page reads nothing**: opening the page changes no entry: it keeps its unread look and its `Mark read` button, the bell keeps its count, the
  tab's icon its red dot and, in the app, the tray its dot, until an entry is followed (its link), marked with `Mark read` or
  `Mark all read`, or its Windows notification is clicked (below). **Mark all read** is offered while the list holds an unread entry.
- **A click on a desktop notification reads its entry** (the app: a Windows notification, or the zip's tray balloon). The click
  opens the entry's page with `aim_read=<id>` in the address. The page, only inside the app's window, marks that one entry read
  and takes the word out of the address. A link from another site marks nothing. A notification left over from an earlier run of
  AIM cannot name its entry, so that entry may stay unread. [deploy.md](deploy.md#notifications-and-open-when-a-card-is-plugged-in) has the app's side.
- `Unread` is the default list and `All` adds the read entries; the event select narrows either one.
- Page 1 follows new entries live: one that fits the list appears at the top without a reload, and
  the page keeps its 50, so the oldest entry drops off the bottom as a new one arrives. The count
  above the list and the page links stay as the page was loaded until you reload it.
- The history keeps nothing older than 90 days and at most 1,000 entries, whichever removes more,
  oldest first, read or not: with more than 1,000 entries, unread ones are removed too. An entry's
  delivery lines go with it, and the delivery lines of events the page did not keep go once they
  are 90 days old. AIM checks this at start-up and after each new entry, and the two limits are
  not settings. An event stamped more than 90 days before it is dispatched is not kept on the page (the history limit removes it
  at once); its notifiers still get it. For the seconds between a new container's start and the database migration the page shows
  an empty list instead of an error.
- Turning an event off in the AIM row stops new entries for it. The entries already kept age out as
  above. An empty selection keeps nothing.

**When a phone missed a push.** Open Notifications, find the entry (`All` if it is read), and open
its `Deliveries`. Each notifier instance that took the event has one line:

- `sent 14:02:11`: the instance accepted it. If the phone still missed it, the fault is past AIM
  (the ntfy topic, the Gotify app, the phone's own settings).
- `failed: <error>`: the message after its retries, as in the job log (`503 Service Unavailable`,
  `fetch failed (ECONNREFUSED)`).
- `sending…`: the message is queued or being retried. A dead instance can hold the queue for about
  a minute per message, so a line may stay here that long.
- `failed: Interrupted by a restart`: the worker stopped or crashed while the message was still
  queued, and AIM does not send it again. This line is written when the worker next starts.
- `Shown here only` instead of lines means no instance took that event: none is enabled, or none
  has the event ticked in its Events.

An instance you deleted since shows under its ID.

**Tabs and a restart.** Each signed-in tab keeps one event-stream connection open, shared by the
bell, the toasts and the page. AIM serves HTTP/1.1, and a browser allows six connections per host
across all its tabs, so with more than five AIM tabs open in one browser the other requests wait
behind the streams and pages load slowly or not at all. After a worker restart or a dropped
connection the bell's count catches up by itself, and an open Notifications page fetches its list
again, so entries that arrived meanwhile appear without a reload. The count line and the page links
above and below it keep the loaded page's numbers until you reload.

### Health checks and the status strip

- Health checks run every 60 seconds, and again after every settings save.
- A save that lands while a check runs gets one more check right after it.
- Each enabled folder exporter's root shows its free space and whether it is `mounted`.
- `mounted` means the root sits on a mounted filesystem other than the container's own disk:
  the root itself, or a folder above it, is a mountpoint. On Windows it means the root's drive (or share) answers within 5 seconds;
  see [Roots on Windows](#roots-on-windows).
- A root that cannot be read shows 0 free and not mounted, and raises no low-disk alert. If the instance has `require_mountpoint`
  on, the check raises a `system.error`, `Destination not mounted: <root> is not a mountpoint`, for each of its roots (`root`,
  `videos_root`, `audio_root`) that is not itself a mountpoint, at most once an hour per instance and root. Without
  `require_mountpoint` no such alert is raised: a plain folder on the container's disk is not a fault.
- A Folder root whose folder does not exist yet, below a mounted filesystem, shows "folder not created yet" instead of "0 B free ·
  not mounted"; the Folder exporter creates it on its first copy when Create root is on. Below an unmounted share's missing mountpoint the root keeps
  "0 B free · not mounted".
- When the stored settings could not be read as saved (an exporter, transform, notifier or source instance that failed its schema
  is dropped, any other invalid field falls back to its default), AIM shows a warning: a "Settings repaired" badge in the status
  strip, the list of what was repaired at the top of the Settings page, and one `system.error`, "Settings were repaired when AIM
  started: …" (the text names the first repair, for a dropped instance by its name and type, and how many more), at each start. A
  dropped instance is not in use, so jobs run without that destination until you fix it. A save in Settings clears the warning,
  but it does not bring back what was dropped: add a missing destination (or other item) again, then save. The list is the page as
  it loaded; it does not update after a save.
  While a destination is dropped (an exporter instance that failed its schema, an `exporters` field that is not a list, or a document
  that could not be read), a drop folder's After import moves and deletes nothing (see [After import](#after-import-move-or-delete));
  saving Settings lifts the hold.
- A root with less than 5 GiB free raises a `system.error`, `Only <free> free on <root>`, at most
  once an hour per instance (the check looks at `root` only, not the videos or audio root).
- Pointing an instance at a new root alerts at once. Disabling or deleting an instance forgets its
  hour. No alert is sent while the worker shuts down.
- The strip updates when a root's free space changes at the precision it shows (`123 GB`), when a
  check result changes, or when a notifier's result changes.
- A deleted notifier's last result is dropped from the health view.
- The strip shows "N tools missing", linking to Settings, Tools, while a feature that is switched on needs a program that is not installed
  (see [Tools](#tools)); it shows nothing at zero. The health view carries the report as `tools`, refreshed with the check and on every settings
  save.
- The `Service` badge in the strip follows the page's live update stream (`/api/events`). Until the stream has opened or failed once, it
  shows what the server said when it rendered the page. After that it reads `down` whenever the stream is not open: it shows `down` as soon
  as the browser sees the stream end (the worker or the web server stopped), and `ok` again when the page has reconnected (the page
  retries after 1 second, then 2, up to 10).
- A worker that hangs without closing the connection is noticed too. The worker sends a `ping` event on the stream every 15 seconds, and
  the page treats 45 seconds (three pings) with nothing on the stream, from any event, as a lost stream: the badge reads `down` within
  about a minute, and the page reconnects. The same holds for a connection that never opens. The 45 seconds hold for a visible tab on an
  awake computer: a hidden tab's timers are slowed by the browser, so `down` can come later there, and when a sleeping computer or a
  frozen tab resumes, the badge can read `down` for a moment before the queued pings arrive and the page reconnects. A reverse proxy that buffers the stream
  holds the pings back and makes the badge flip every 45 seconds: switch buffering off for `/api/events` (see [deploy.md](deploy.md)).

## Network cameras: what each maker needs

The "Network camera" source reads a camera over Wi-Fi or Ethernet and never writes to it. It speaks the standard picture-transfer protocol (PTP/IP) and no step that a maker added to it. **Nothing in this table has been tried on any camera, and nothing here says that a maker's cameras work over the network.** USB is what AIM supports for every maker: the Camera (PTP/MTP) source on Linux and the Camera (USB) source on Windows read the camera as a USB device, and the Network camera source is best effort. It was written from the protocol's own packet layouts and tested against a camera stand-in written from them as well, which shares no code with the client; that shows the client does what it was written to do and nothing about a maker's camera.

The sources AIM could read give two different answers:

- **Not supported over the network; use USB.** For Sony, because libgphoto2's source shows that its exchange for Sony over PTP/IP sends data to the camera, which AIM never does. For Nikon's current Z-series bodies, because Nikon's manuals are reported to have the pairing done in Nikon's own program (not confirmed) and no source describes it, so AIM cannot do it; if it uses the camera's Wi-Fi profile operations, those write to the camera, and AIM may not send them.
- **Standard connection only: not tried on any camera; use USB if it does not connect.** For Canon, and for any older body said to accept a plain PTP/IP connection, nothing beyond the standard connection is known to be needed from AIM. That is not the same as knowing it works.

| Maker | What the camera must be set to | Status |
|---|---|---|
| Canon (EOS) | Wi-Fi or LAN set to connect to a computer through EOS Utility, on the same network as the PC. Canon's manuals are reported to have you confirm a new computer on the camera's own screen the first time (not confirmed). Whether that prompt appears for AIM's connection, and whether the camera asks once or at every connection, is not confirmed. What AIM does today: it tries the standard connection and gives the whole connection step ten seconds. A camera that is waiting for a person to confirm on its screen will most likely read "Camera not reachable" on that try, because AIM hangs up at ten seconds; AIM then tries again after 30 seconds, 60, 120, and then every 300 seconds. Whether a confirmation made after AIM hung up is remembered is not known. | Standard connection only: not tried on any camera; use USB if it does not connect. |
| Nikon, older bodies | No model is confirmed. The only evidence, as reported and not confirmed, is an early list of Nikon CoolPix models (P1 to P4, S6) said to use PTP/IP, which says nothing about any DSLR or current model. A camera owner should treat this row as "unknown". If you try it: put the camera in its network mode on the same network as the PC. One report says a Z50 dropped its own saved Wi-Fi setup when a plain client disconnected (a single report, not confirmed): do not try it on a body whose Wi-Fi setup you do not want to redo. | Standard connection only: not tried on any camera; use USB if it does not connect. |
| Nikon, current Z-series | Nikon's manuals are reported to pair the camera with Nikon's Wireless Transmitter Utility, which asks for a code shown on the camera (not confirmed). No source describes that exchange. If it uses the camera's Wi-Fi profile operations (the only operations known from libgphoto2's source that would write a profile to a camera), those write to the camera and AIM may not send them. | Not supported over the network; use USB. |
| Sony (Alpha) | Sony's current guides are reported to describe controlling a camera from a computer (Remote Shoot or PC Remote) through Sony's own program, with a user name, a password and a fingerprint or a pairing (not confirmed). libgphoto2's source shows that its exchange for Sony over PTP/IP sends data to the camera, which AIM never does. A community write-up reports, without confirmation, that older "Send to Computer" bodies are linked to a computer by Sony's program. Which bodies need the exchange is not known: libgphoto2's source sends it only when the camera lists the two operations concerned. | Not supported over the network; use USB. |

If a camera in the Canon or Nikon-older rows does not connect, its card reads "Camera not reachable", and the worker's log has one line for the streak: `ptpip: network camera <address> is not reachable: <reason>` (the reason is the camera's own refusal or a timeout). Send that line with the camera's model; it is what decides the next step.

## Tools

Some features start programs that are not part of AIM: ffmpeg and ffprobe (thumbnails, and the video and timelapse transforms), dnglab, `align_image_stack` and `enfuse` (HDR, focus stacking), Hugin's tools
(`pano_modify`, `pto_gen`, `cpfind`, `cpclean`, `autooptimiser` and `hugin_executor`, for panoramas), rclone, restic, gphoto2
(cameras on Linux) and the Linux block tools (`lsblk`, `blkid`, `mount`, `umount`, `blockdev`). exiftool is not among them: it comes inside the
install, and neither is the Immich CLI, which ships with AIM as a Node package. The Linux image carries all of these ([deploy.md](deploy.md#what-is-in-the-image)). HEIC and HEIF pictures need no program on any system: AIM decodes them itself (since `v1.19.0`; Debian's `libheif-examples` and its `heif-convert` are no longer in the image). On Windows `corepack pnpm tools:fetch` fetches ffmpeg, rclone, restic, dnglab and Hugin into the clone,
and AIM finds them there ([deploy.md](deploy.md#tools-on-windows)). The Linux desktop app carries every one of them, `gphoto2` and the Perl that runs ExifTool included, for its own architecture; on Linux the block tools (`lsblk` and the rest) are the system's, and a desktop uses `lsblk` and `udisksctl`, not `mount` and `blockdev` ([A Linux desktop's cards](#a-linux-desktops-cards)). Settings, Tools on a Linux desktop therefore lists `lsblk` (needed by the Card reader) and `udisksctl`, and does not list `blkid`, `mount`, `umount` or `blockdev`, which only the server's card reader uses; a Linux server still lists all five block tools.

### The tools report

- **Settings, Tools.** The Tools section lists every one of those programs as `Found at <path>` or `Not installed — needed by <features>`
  (the features by their names in Settings, with `(off)` after one that is switched off). A program that ships with AIM reads `Included with AIM at <path>`: the Immich CLI, and on Windows a program that `tools:fetch` put in the folder of programs that ship with AIM. In an installed app (since `1.19.17`) a program that ships with AIM and is missing from the install reads `Missing from this AIM install: it came with AIM, so install AIM again, or put the program in the tools folder`, and a feature that needs it says `Needs <tool>, which is missing from this AIM install (it came with AIM: install AIM again, or put the program in the tools folder)`; the bundled program that is present but fails to start has no words of its own, because the worker cannot see that. On
  Windows a missing program that `tools:fetch` fetches also says `Run corepack pnpm tools:fetch to get it`. (Until `v1.18.6` a program AIM did not need because it did the work itself, libheif's tools on Windows, read `Built in on this system`; no program is read that way now, and the API's `health.tools[].builtIn` is gone.) A tool that is missing turns off only the features that
  need it: a video transform fails its files with "ffmpeg not found" and the rest of the import carries on. A tool is looked at again
  after at most about a minute (lookups are remembered for 30 seconds and the report is refreshed with the 60 second health check), and at once after a save of Settings. The tools report and the save-time warnings read the environment the worker was built with (`PATH` included), not whatever it later inherits. The section is the page as it loaded; it does not update live, so after you install a program (or put it in the tools folder) AIM finds it within a minute but the section shows it only once you reload the page, and its hint says so (on Windows a row that can be fetched also names `corepack pnpm tools:fetch`).
- **Before the first report, and when it fails (since `v1.19.14`).** The worker starts listening before its first health check has looked up every tool (about 21 of them, one after the other), so for as long as the first report's lookups run (how long that takes on a slow machine is not measured) its state answers with an empty tools list, and Settings, Tools said "The worker has not reported its tools yet." **Since `1.19.17`** the worker's state carries `health.tools_checked`, false until the first report has been made, and while it is false Settings, Tools reads **Checking…** instead; once a report has been made an empty list reads as the empty report it is. When every report so far has failed the worker's state also carries `health.tools_error` (the lookup's message on one plain line, cut to 200 characters; absent otherwise) and the section reads **The worker could not check the tools: <message>** (**The worker could not check the tools.** when the message is empty) instead of "Checking…"; once a report succeeds the field is gone and the list shows. The section fills in once the first report ends, and the page shows it when it is loaded again. **A report that fails** (or a settings read that fails in a health check) is now said in the worker's log, once per distinct message per part: `health check: the tools report failed: <message>`, `health check: the settings could not be read: <message>` or `health check failed: <message>` (the last 8 distinct messages of a part are remembered, and a clean check of that part forgets them, so a failure that comes back is said again); before, the last list stayed (empty at first) and nothing said why. The desktop app's smoke waits for the first report and says when it never came ([testing.md](testing.md#the-desktop-app)).
- **A `.cmd` shim.** A tool whose only match is a `.cmd` or `.bat` file reads "`<tool>` was found at `<path>`, but it is a .cmd shim AIM cannot run.
  Install the program itself or put its .exe in the tools folder." Typical cases are npm's and Scoop's shims. The `.exe` shims that Scoop and
  Chocolatey leave are real executables, so AIM starts them, but each starts the real program as a child: rclone's daemon then fails to start
  with `the port is held by another process (pid N)`, so put the real `rclone.exe` in the tools folder.
- **The Immich CLI.** It ships inside AIM and needs no install; the Tools section lists it as `Included with AIM at <the package's entry>`. To use another release (the CLI's major follows the Immich server's), install it under the tools folder
  (on Windows `npm install -g --prefix "$env:ProgramData\AIM\tools\immich" @immich/cli@<release>`): the tools folder is read first. npm leaves `immich.cmd` there, which AIM never runs; it finds the package's JavaScript entry beside it
  (`node_modules\@immich\cli`, from the `bin` of its `package.json`) and runs it with its own Node, so the section reads "Found at <shim>, started through <entry>". If the package is not beside the shim (pnpm or yarn global, a moved
  folder) the shim message applies: put the CLI's own install next to the shim, or remove the copy from the tools folder.
- **The Windows helper.** On Windows the list also has one row, `aim-helper`, which is not a program you install: `aim-helper.exe` is built with AIM (by `corepack pnpm build:app`, from `tools\win-helper`) and is found by its own path (`helper\aim-helper.exe` in the build folder, or `AIM_HELPER_PATH`), never in the tools folder or on `PATH`. It is needed by the Card reader and
  Camera (USB) sources and is the only tool that exists on Windows alone: on any other system there is no row and no warning for it. Present, the row reads "Found at <path>"; missing, "Missing from this AIM build: the helper is built with AIM, not installed separately; build AIM again, or point AIM_HELPER_PATH at aim-helper.exe — needed by <features>",
  the strip counts it, and saving Settings with such a source on says "<name> is on but needs aim-helper, which is missing from this AIM build." The row looks at the file only, so an `aim-helper.exe` from an older build reads "Found" although it has no camera commands (the camera source then says so itself).
- **Linux tools on Windows.** The card-reader and camera programs (`lsblk`, `blkid`, `mount`, `umount`, `blockdev`, `gphoto2`) have no build for
  Windows (their work is the Card reader, Camera (USB) and Network camera sources there). They are listed as "Not available on Windows — needed by <features>", in the muted colour, and are never counted as missing. With
  the default settings and nothing installed, a Windows run counts one tool missing (`ffmpeg`, for thumbnails) and a Linux one counts seven. Every other program is in the list with its Windows build and what the fetch command does for it in
  [deploy.md](deploy.md#tools-on-windows).
- **Hugin on Windows.** Its three transforms (HDR merge, focus stack, panorama) read "Not available on Windows" when `tools:fetch` ran and recorded that Hugin's installer did not unpack and the tools a transform needs are not all there; they are then not counted as missing. A Hugin that was never fetched is a missing tool and the
  row says to run the command.
- **A tool left out at install (since `1.19.18`; Windows installer).** The wizard's "Choose what AIM installs" page lets a person untick an optional tool (ffmpeg with ffprobe, rclone, restic, dnglab, Hugin). The installer then deletes that tool's folder and writes the record `left-out-at-install.txt` in the bundled tools folder (`resources\aim\tools\win32-x64\` of the installed app; [architecture.md](architecture.md#a-tool-left-out-at-install)). The worker reads the record with the lookup (remembered 30 seconds, read again after a save of Settings) and never looks for a left-out program in the bundled folder; a copy the person puts in the tools folder or on `PATH` still wins, and the tool then reads as found. A left-out tool is its own state, not "missing" and not "not available on this system": the tools report carries `left_out: true` and `left_out_item` for it ([api.md](api.md#state)), and the words are fixed.
  - **Settings, Tools** (muted, like "Not available on Windows"): `Left out when AIM was installed — needed by <features>. To add it, run AIM's installer again and tick <item>.` (`<item>` is the installer's word: `ffmpeg`, `rclone`, `restic`, `dnglab` or `Hugin`; ffprobe is part of `ffmpeg` and Hugin's programs of `Hugin`). The section's hint says a left-out tool comes back by running the installer again, and that a copy of your own in the tools folder works too.
  - **Under an instance:** `Needs <items>, which was left out when AIM was installed. To add it, run AIM's installer again and tick it.` (two or more items: `Needs ffmpeg and Hugin, which were left out when AIM was installed. To add them, run AIM's installer again and tick them.`; each item once). **On Save:** `<feature> is on but needs <items>, which was left out when AIM was installed.` A tool that is merely missing keeps its old words, and both can show for one instance.
  - **At run time** a program says `<program> was left out when AIM was installed`, followed by ` (part of <item>)` when the program is not the item's own name (`ffprobe was left out when AIM was installed (part of ffmpeg)`, `nona ... (part of Hugin)`), in a job's log and wherever a tool's failure was worded before: a video, timelapse, HDR, focus-stack, panorama or DNG transform fails that file or group with those words and the original flows on, as for a missing tool; the rclone and restic exporters refuse at validate, test and export; the rclone source's poll fails with them; a restic destination with an `rclone:` repository is refused with `rclone was left out when AIM was installed` before restic starts. Video thumbnails are skipped with ONE worker line per run, `Video thumbnails are skipped: ffmpeg was left out when AIM was installed`, and no line per file. `/rclone/remotes` still answers an empty list.
  - **The Add list** shows a type whose need is a left-out tool disabled, its name followed by ` — left out when AIM was installed` (a type that needs it only for some instances, such as Restic, stays enabled); it starts on the first type that can be added. **The strip** does not count a left-out tool as missing: leaving a tool out was a choice.
  - An unknown word in the record is ignored and said once per word per run in the worker's log (cut at about 40 characters). No record (a checkout, Docker, a native run, the zip, an install of `1.19.17` or earlier) means nothing was left out.
- **The strip.** The Dashboard's status strip shows "N tools missing" with a "see Tools" link to `/settings#tools`, only while a feature that is
  switched on needs a tool that is not installed. N counts tools, not features; a `.cmd` shim counts; a tool with no build for this system does
  not. It shows nothing when every tool a switched-on feature needs is there. A tool counts as needed when any instance of its type is
  enabled; thumbnails always count. A need can be conditional: restic needs rclone only for an `rclone:` repository.
- **Each instance.** A source, transform or exporter whose tool is missing shows "Needs <tool>, which is not installed" (several: "Needs a and b,
  which are not installed"; a shim: "which is a .cmd shim AIM cannot run") under its header, switched on or off, in the warning colour. While the instance is on, a need whose condition does not hold is left out (a Restic destination with a local or sftp repository is not told it needs rclone); an instance that is off, or not yet saved as on, names every need, so the warning shows before Save. The rule is one for all instances of a type, so with several of them it shows the union (the worker could send the per-instance answer, which it does not).
- **Saving.** Saving Settings with an enabled transform, exporter or source that needs a missing tool still saves, and the Sources and Pipeline
  sections say which, beside "Saved" ("Proxy is on but needs ffmpeg and ffprobe, which are not installed."); the next edit drops the note. A
  restic exporter with an `rclone:` repository also needs rclone, and says so.

### The tools folder

- **Where.** `AIM_TOOLS_DIR`, else `tools` in the config folder (`/config/tools` in the image, `%ProgramData%\AIM\tools` on Windows). Empty or
  unset means the default. The folder need not exist.
- **Order, and what ships with a build.** A program a build ships is looked for only in the tools folder and in the folder of what ships with AIM, and **never on `PATH`**: the build writes `shipped-programs.txt` (one name a line) into that folder, and a listed program that is gone from the install reads as missing even when a copy of the same name is on `PATH`, because a copy there is the system's and not the one the build was made and tested with. This holds on Windows and in the Linux desktop app. The exceptions: your own tools folder is searched before the shipped folder, so a copy you put there counts; a program the Windows installer left out ([deploy.md](deploy.md#install)) is not "shipped" for that install, so `PATH` is searched and the words are `<name> was left out when AIM was installed (part of <item>)`; a build with no list (a checkout, the Docker image, the portable zip, and installs of `1.19.17` or earlier) has none of this, so `PATH` counts there; and `AIM_BUNDLED_TOOLS_DIR` repoints the shipped folder and its list. ExifTool in the Linux app runs on the app's own Perl, never `/usr/bin/perl`: a missing one reads "ExifTool cannot start: the app's own Perl is missing" when it is needed, and the worker still starts. It also runs only the ExifTool script the app ships (the one in `exiftool-vendored.pl`): any other script, such as a system `exiftool`, is refused with "ExifTool cannot start: its script, <path>, is not the one the app ships (exiftool-vendored.pl)". When `shipped-programs.txt` is there and cannot be read (a permission, say), the log says once per run `shipped-programs.txt cannot be read (<code>), so no program is known as shipped and PATH is looked in again`; a missing file says nothing.
  For every tool name, in that order, AIM looks in the tools folder itself; in each folder directly inside it, sorted by name; in each of those
  folders' `bin` folder; then at what ships with AIM (the Immich CLI package, and, in the Windows app, the Linux app and a clone that fetched its tools, the folder of programs the build carries, searched the same way); and then on `PATH` (an entry of `PATH` that is not an absolute path, such as `.`, `bin` or `%SystemRoot%`, is never searched, so a program is never found by a folder relative to the working directory). The first match wins, so several unzipped programs can sit side by side
  (`tools\ffmpeg\bin\ffmpeg.exe`, `tools\hugin\hugin_executor.exe`). The order is literal: with two layouts side by side the flat one wins.
  **What that means for each kind of install.** The Linux app and the Windows app carry every tool in the folder of programs that ship with AIM, and a list of them (`shipped-programs.txt`): a listed tool is found there or reads as missing, and is never taken from `PATH` (the exceptions are in the bullet above). A checkout and the server image have no such list, so a tool that is in neither the tools folder nor the shipped folder is taken from `PATH`, as before (a clone looks in the folder `tools:fetch` filled, `vendor\tools\win32-x64` on Windows and `vendor/tools/linux-<arch>` on Linux, between the two, and so a checkout, Windows or Linux, has a shipped folder once its tools were fetched; the image has none by position, and either can have one if `AIM_BUNDLED_TOOLS_DIR` names a folder); the one change there is the Immich CLI: the copy that ships with AIM is found before `PATH`, so a copy on `PATH` no longer
  wins over it (in the image both are the same release); put the release you want in the tools folder. A folder that is a link counts as a folder here: on
  Windows a folder junction (made with `New-Item -ItemType Junction`, which needs no administrator rights) to a program's install, such as Hugin's, is read like a folder placed in the tools folder, and
  `cmd /c rmdir "<the link>"` removes the link and never what it points to ([deploy.md](deploy.md#tools-on-windows)).
- **Windows file names.** In each folder AIM tries `.exe`, `.com`, `.cmd` and `.bat`, in the order of `PATHEXT` (the default is `.EXE;.CMD;.BAT;.COM`);
  a file with no extension is not a program, and a `.js` or `.vbs` in `PATHEXT` is never a tool. An `.exe` that comes earlier wins over a
  later shim. On Linux the name as written must be executable.
- **`.cmd` and `.bat` are never run.** Node cannot start them without a shell, and AIM builds no shell string. A shim is reported (above) and
  refused before anything starts: a job that needs it fails with the shim message. restic with an `rclone:` repository is refused the same way
  when the only rclone is a shim, because restic would otherwise find it itself and run it through `cmd.exe`.
- **Remembered for 30 seconds.** Both found and missing answers; a save of Settings (`POST /settings/reload`) or a restart looks again.
- **A tool's own run settings (the build's, not yours).** A program that needs libraries or variables of its own (Hugin's libraries, gphoto2's `CAMLIBS` and `IOLIBS`, Perl's `PERL5LIB`) has a marker, `.aim-tool.json`, in its folder in the folder of programs that ship with AIM. The build's `tools:fetch` writes it (`"schema": 1` and a `run` part); AIM reads it only there, and only off Windows (the Linux app). A marker in your own tools folder is not read, so it is not a way to give a program of yours settings. `run` lists library folders (put in front of `LD_LIBRARY_PATH`), program folders (in front of `PATH`) and an `env` of other variables, with `${dir}` as the one placeholder (replaced by the tool's folder). An `env` name is upper case, letters, digits and underscores and starts with a letter, and is never `PATH`, `LD_LIBRARY_PATH` or any other name that starts `LD_` (the loader's own switches); a marker with a refused name or value, or with another `schema`, is taken as having no run settings.
- **The folder of programs that ship with AIM.** Windows on x64 and the Linux desktop app (x64 and arm64) have one. In a clone it is `vendor\tools\win32-x64` (three folders above the worker's code), in a build folder `tools\win32-x64` (two above `worker\dist`); AIM knows it by that position and never
  searches up the tree or reads the working folder. `AIM_BUNDLED_TOOLS_DIR` names another folder instead, on any system (set to nothing: none). In a Linux desktop install the shell names the folder with that variable (`resources/aim/tools/linux-<arch>` of the AppImage); the image has no such folder by position, and a Linux checkout has one only where `corepack pnpm tools:fetch` put the Linux tools into `vendor/tools/linux-<arch>`, so unless that variable is set or the tools were fetched nothing there can change what is found. The Settings text for a program found in it is `Included with AIM at <path>`.
- **restic and rclone.** An `rclone:` repository is started with `-o rclone.program=<the rclone AIM resolved>` only when that rclone is in the
  tools folder or the folder of programs that ship with AIM (an rclone on `PATH` is found by restic itself, so an existing install's arguments do not change). The path is quoted for
  restic's own splitting. A path that cannot be written that way (it holds both kinds of quote mark, or ends in a backslash) is refused with
  "The rclone at <path> cannot be given to restic: …".
- **argv[0].** A tool is started by its absolute path, so the first word of its command line is the full path, where it used to be the bare
  name; only a tool's usage text shows the difference.

## For plugin authors

Writing drop-in exporters, transforms, notifiers and sources, and how AIM runs them, is in
[plugins.md](plugins.md).

## Thumbnails

- `general.thumbnails` (default on) and `general.thumb_size` (64 to 512 pixels, default 160) are
  read for each job as the card's rules resolve them, so a card rule that changes them is followed.
- Thumbnails are made right after the dates are read and before anything is copied, for every file
  whose date was read: the new files, the ones found already at a destination and the ones skipped as
  duplicates, from the file where the job reads it (on the card, or in the work folder for a camera or
  an upload). Audio and support files get none. While they are made the job's phase is
  `making_thumbnails` and its card's live line reads `making_thumbnails · 12/284 thumbnails`, with no
  rate.
- Each file is read in full once for its checksum (XXH128) at that point, unless it carries one
  already (an upload's manifest, a Retry's; a Retry after a `checksum mismatch` carries none, so it reads the file again). The job then uses that checksum for the rest of its
  work: the duplicate check, the destinations that compare and the dedupe index read nothing again,
  and neither does the finish. A card file is therefore read twice before it lands, once for the
  checksum and once for the copy. A Folder destination whose verify is `stream` or `reread` compares
  each copy with that checksum, so a file that changed between the two reads fails as
  `checksum mismatch` (after one more try, which the log notes as
  `Checksum mismatch copying … (attempt 1 of 2)`).
- A thumbnail is kept by its content: one WebP for each checksum and size, shared by every job, at
  `/config/thumbs/by-checksum/<size>/<first two characters of the checksum>/<checksum>.webp`. A file
  whose content already has a thumbnail of the size (the same photo on another card, an earlier job)
  is not rendered again, but its row is flagged the same: `job_files.thumb` holds the size (0 for
  none) and `checksum` the checksum. A file shown with no thumbnail of its own shows the one of a file
  with the same content, when there is one. Thumbnails an earlier version made per job, under
  `/config/thumbs/<job id>/`, still show, and the next start moves each into the store under its own size,
  in the background, and says `Thumbnails: moved N into the store by checksum; K stay in their job folders (no checksum)`;
  a file whose row has no checksum stays where it is. A file that cannot be read as a picture is not filed: the row shows
  the store's thumbnail of the setting's size when there is one, else none. A row whose move fails stays as it was and the
  next start tries it again, with one line, `Thumbnails: N could not be moved into the store and will be tried again at the next start: <reason>`;
  a stop ends the move at the end of a batch and the next start goes on.
- A render waits in `/config/thumbs/tmp` and is moved into the store once it is whole, so the web
  never serves half a file; a start removes what a killed worker left there. A file in the store with
  no bytes in it (a disk that filled, a crash at the wrong moment) is no thumbnail: the next job that
  meets that content renders it again, and the move of an earlier version's thumbnails puts the old
  thumbnail in its place.
- The store keeps one file for each checksum and size, and AIM never prunes it. After you change the
  **Thumbnail size (px)** setting, the new files are made at the new size and the earlier ones stay
  on the disk, so a store takes room for each size you used until you press Clear thumbnails.
- A job that fails, is cancelled or has its card pulled after this step keeps its thumbnails and the
  flags on its rows. A cancel (or a pulled card) while they are made stops the step and the job
  ends as that cancel: the thumbnails made stay.
- A file without a thumbnail gets one warning in the job log, `No thumbnail for <relpath>: <reason>`.
  Reasons include `no embedded preview`, `cannot decode the embedded preview: …`, `ffmpeg not found`,
  ffmpeg's own error, and the read error when the file could not be read for its checksum. A step
  that fails as a whole is one line, `Thumbnails failed: <message>`, and the job goes on.
- The job log ends the step with `Made N of M thumbnails`, and `; K already had one` after it when
  K of the files already had a thumbnail of this size. If the card is pulled while a job's thumbnails are being made, the log
  gets one line, "Thumbnails stopped: the card was removed (N of M made)", and no further thumbnail is tried. A cancel gives
  `Thumbnails stopped by the cancel: N of M made`.
- The job page's thumbnail strip shows the first 60 tiles and loads the rest as you scroll to its end (see
  [Jobs and retries](#jobs-and-retries)).
- Audio has no thumbnail, and that is not an error: audio files are left out of the step, with no warning
  and out of N and M, and the job page shows a plain "audio" tile for them.
- A RAW file, or a photo the image library cannot decode, uses its embedded `PreviewImage`, else
  its `ThumbnailImage` (the RAW/MPO to JPEG transform reads the same embedded images, see
  [below](#raw-and-mpo-to-jpeg)). The RAW types are `dng cr2 cr3 nef arw raf orf rw2` and, since 1.13.0,
  `gpr iiq 3fr fff pef nrw srw rwl x3f`.
- Cinema video (`mxf braw r3d crm nev`) and `360` files get a frame from ffmpeg when it can read
  them. A codec it cannot decode (BRAW and R3D, for one) leaves the tile plain and one warning in
  the log.
- HEIC photos may show a plain tile, because the image's libvips cannot decode HEVC; see
  [deploy.md](deploy.md#thumbnails). The HEIC/HEIF to JPEG transform
  ([below](#heic-and-heif-to-jpeg)) converts the photo itself on import; thumbnails still come from
  the original file.
- A video thumbnail is one frame at 1 second, made by `ffmpeg`, which the image includes.
- "Clear thumbnails" in Settings, under "Account and storage", deletes every thumbnail: the store,
  the temporary folder and the per-job folders of earlier versions. Jobs that already ran get no new
  ones; the next job makes them again for its own files.

## Settings, jobs and retries

### Saving Settings

- A save is checked, written, and then sent to the worker to reload.
- When the worker is down before the write, the save answers 503 and nothing is written.
- When the worker does not take the reload after the write, the save answers
  `{ ok: true, reloaded: false, revision }` (the answer is `{ ok, reloaded, revision }`, `revision` being the
  one the save wrote). The page says
  "Saved, but the worker did not reload; it picks the change up at its next start."
- When the worker answered the reload with an error or refused the web's token, the web also logs
  `Settings saved, but the worker could not reload them: …`.
- Folder, Media server and rclone `folder_template` and `filename_template` are checked at save, and when a
  card's override sets them. A bad template is a field error such as `Unknown token {x}` or
  `Unbalanced or malformed token near "…"`.
- A template stored by a version before 1.7.0 stays stored. If it cannot render, that exporter
  fails at job start with `Invalid settings: folder_template: …`.
- Emptying a number field saves its default. A number field holding text the browser cannot read
  counts as empty.
- A Test result disappears once the instance's settings are edited.
- The stored document has a revision, a counter in the settings row that goes up by one with every
  save. `GET /api/settings` answers it beside the document, and a save from the Settings page sends
  back the revision its document was built on. A save whose revision is behind the stored one (the
  document was changed meanwhile from another tab, the Dashboard's auto-import toggle or the API)
  answers 409 `{ "error": "stale", "settings": …, "revision": … }` with the current document, as
  `GET` would show it, and writes nothing. The write itself checks the revision too, so two saves
  that land within the same moment cannot both win: the second one is told it is stale.
- On a 409 the Settings page reloads every section from the answer and keeps your unsaved edits
  wherever the key did not change on the server; a key the server changed shows the server's value.
  The section you saved says "Settings changed elsewhere; reloaded", the save did not happen, and
  the section stays unsaved so you can look and save again.
- A save without a `revision` (scripts) is not checked: it writes the
  document it sends, over whatever is stored. It still raises the revision, so an open Settings
  page finds out on its next save. The Dashboard's auto-import toggle sends the revision it read with the document. If that answers
  409 it reads the settings again and applies its one change once more; a second 409 shows `Auto-import not saved: settings
  changed elsewhere; try again.` and puts the toggle back.
- When the merge keeps your edits to a list of exporters, transforms or notifiers, their order numbers are renumbered 0, 1, 2, … in
  the merged list's order, so two people adding or moving instances at once never leave two with the same position.
- The layout preview of an rclone instance starts at `/<path>`, its path under the remote. A folder
  instance's starts at its `root`, `/import` while unset.
- The Settings page still renders when the worker's state cannot be read.
- Auto-import is paused while no exporter is enabled. A card then waits with
  `No exporters enabled`.

### Stored settings and the environment

- The `AIM_<KEY>` variables (`AIM_POLL_INTERVAL_S`, `AIM_THUMB_SIZE` and the other `general`
  keys) seed the settings only when the database holds none yet. After that, Settings wins.
- A seed value that fails its field's check is logged as
  `settings: ignoring AIM_<KEY>="<value>" (<reason>)` and left out.
- A list value left empty, as `AIM_INBOX_EVENTS=""` is, is taken as an empty list, which turns
  that setting off (the Notifications page keeps nothing). It is logged as
  `settings: AIM_INBOX_EVENTS="" accepted as an empty list (off)`, so the empty value shows in the
  log.
- Whenever the worker loads the settings, a stored field that fails its check is replaced by its
  default, and an instance that fails its check is dropped. Each gets a
  `settings: replaced <field> (<reason>) with default` line. Nothing is written back, with one exception (the next item).
- Types are added to the default `extensions` from time to time (1.13.0 added the pro video, RAW,
  3DS and HEIF types). A stored list that is exactly the previous default was never a choice, so
  the worker and Settings read it as the current default. The worker also rewrites the stored
  document once, in its current (normalised) shape with that list replaced (a row an older release wrote with its settings flat is
  moved under `general` by the same write; nothing else is repaired or dropped), and logs
  `settings: general.extensions was the earlier default list; using the current default` that one
  time; the row then holds the current default, so neither a later start nor a save of Settings
  (which makes the worker reload) logs it again. The rewrite is skipped if Settings saved in the
  meantime, and a failed rewrite is logged (`settings: could not write the current default
  extensions back (<reason>)`) without stopping the start; the next load tries again. This is the
  one thing the worker writes into the settings besides the first-run seed. A list you edited is never touched; Settings
  says "Your list leaves out types AIM now imports by default: …" under the Extensions field, and
  its "Add them" button appends those types to the field (press Save to keep them). A card's own
  `extensions` override (Cards, rules) is not migrated and has no such hint.

### Copying a set-up to another AIM

The Settings page's **Settings file** section, after Notifications and above [Tools](#tools), copies a set-up from one AIM to another, between the Docker image, the Windows app and the Linux AppImage in any direction. **Save to a file…** writes one file; **Load from a file…** on another AIM lists what is in it and brings in what you tick. Both buttons are off, with a line that says why, while a section of the page has changes that are not saved (`Save or undo the changes above first`) and while the import service cannot be reached (`The import service is not reachable`).

- **What the file holds.** Everything on the Settings page (the general settings, the destinations, the transforms, the notifiers and the sources) and, for each card that has a nickname, the Ignored box or rules, those three and the card's label, maker, model, file system and size (the rules include the clock offset and the after-import rule). It never holds a card's import history, the login, or the desktop app's own switches (its ports, start at sign-in, open on card, keep awake and the rest of `desktop.json`). The other AIM treats a card's files as new to it.
- **The file** is one text file, `aim-settings-<date>.json`. Its head can be read without the password and says what it is: a format number, the AIM version, the system, whether it was made by the desktop app or the server image, when, and whether it is locked. A file with a newer format number than the AIM knows is refused (`This file was made by a newer AIM; update this one first`), and so is a file that is not a settings file (`This is not an AIM settings file`).
- **Two kinds of file.** The save window offers **Without passwords and keys** and **With passwords and keys, locked with a password**.
  - Without: every password and key is taken out of the file, by what each type of destination, notifier and source says is secret. So is each link or name that works as a password without being one: the Webhook destination's URL and the Webhook notifier's URL (a chat app's or a home-automation hook's link carries its token in the address) and the ntfy topic (on a public server the topic's name is the only access control). The file lists, for each item, the names of the fields it left out (never a value), and the Save window names the links and topics after the save (`These were left out of the file, because a link or a name can work as a password. Loading the file asks for them:`, then one line for each, `<name> (<type>): <field>`). What the file still holds is the addresses of your servers and your folders, none of which works as a key, so it is safe to hand to someone. An item whose type this AIM cannot describe is left out of such a file, because nothing says which of its fields are secret; the window names it after the save. A plugin of your own marks such a field in its schema ([plugins.md](plugins.md#settings-forms)).
  - With: the whole content is locked with a password you choose (8 characters or more, typed twice). AIM does not keep the password or log it, and a lost password cannot be recovered. The key comes from the password with scrypt and the content is sealed with AES-256-GCM, using Node's own crypto; only the head stays readable, and the seal covers the head, so a changed head fails the unlock. A wrong password and a damaged file give the same message. A locked file holds every key of the set-up, and anyone who has the file can try passwords against it away from AIM, as long as they like: the only rule on the password is its length, so choose a long one, and keep the file as you would keep the keys themselves.
  - In the desktop app the system's own Save dialog opens, starting in your Downloads folder with the file's name; a browser saves the file the way it saves any download. The Save window then says `Choose where to save <name> in the window that opens.` in the desktop app, because cancelling that dialog saves nothing, and `Saved as <name>` in a browser, whose download starts at once. Where a file of that name is already in the folder (a second save on the same day), the dialog asks before it replaces it, on Linux as on Windows.
- **The list.** **Load from a file…** asks for the file (a locked one asks for its password first), then shows who made it (`From: AIM <version> on <system>, <date>, with or without passwords and keys`) and one row for each item, grouped as Destinations, Transforms, Notifiers, Sources, General and Cards. The window warns first: `Only load a file you made or trust: a destination in it sends your photos where it says`. Each row has a mark, and the box is ticked or not as the mark says:

  | Mark | When | Box |
  | --- | --- | --- |
  | `new` | nothing here matches it | ticked |
  | `replaces the one here` (a card: `replaces what is set here`) | the same list, id and type are here with other values | not ticked |
  | `already the same` | the same list, id and type are here with the same values | none |
  | `not on this system` | this AIM has no such type of destination, transform, notifier or source (the Linux card reader source, on Windows) | none |
  | `cannot come in: <reason>` | the checks a save on the Settings page runs refuse it on this machine | none |

  A new or replacing item (a drop folder source) or card whose after-import rule moves or deletes its files says so on its row (`moves its files to the done folder after import`, `deletes its files from the drop folder after import`) and starts **not ticked**, so removing the originals takes a tick you give on purpose; new cards folded into one row say how many of them do (`2 move or delete their files after import`); each of those cards starts unticked, so the folded box is ticked when none of them does, unticked when all of them do, and partly ticked when only some do. The general settings are one row, `changes <n> values: <names>`, and are never ticked at first. An item matches by its list, id and type, so something copied once is recognised the next time; "the same" leaves a secret out of both sides when the file holds none, and ignores an item's place in its list. A file item whose id is in use here by something else comes in under a new id, and the rules of the cards in the file that name it follow the new id. A new item with the same name as another one here gets the note `another one here has the same name`. **See details…** on a row shows its values without any secret, so you can see where a destination sends files before you tick it. Each row is judged on its own: one that cannot come in never stops another. The list is worked out before anything is written, and the **Load** button counts what is ticked (`Load 6 items and 11 cards`). Cards new to this machine are folded into one row (`11 new cards`) with a box for all of them, and **See the cards…** opens one box for each.
- **Folders that are not here.** A destination or source whose folder or file is not on this machine (`D:\Photos` from a Windows AIM, loaded on a Linux one) comes in **switched off**, with the note `comes in switched off: <path> is not on this machine`, so it never starts copying into a place that does not exist. Fix the path on the Settings page and switch it on. The worker answers whether each folder exists; that is the only thing the load learns about the machine's folders. It is asked about the items being loaded only, never about the ones this machine already has, and about each distinct path once, whatever number of fields name it. A path that does not answer in time, or one whose earlier look-up is still open, counts as not here. A web address or a restic repository (`s3:`, `rest:`, `rclone:`) is not a folder and is not looked up. A replacing item whose folder is not here comes in switched off as well. Where an item needs a program that is not installed here, the row says so, as the Settings page does.
- **Network folders are never looked up.** A folder on another machine (`\\nas\photos`, `//nas/photos`) that a file names is not asked about while the list is built: on Windows, looking for it makes Windows contact that machine with your sign-in, whatever a file says. Any value that starts with two separators (`\\` or `//`, or a mix of them) or with the device prefix `\??\` counts as one, so the device spellings do too (`\\?\UNC\nas\photos`, `\\?\GLOBALROOT\...`, `\\.\pipe\...`, `\\?\Volume{...}\...`, `\??\UNC\nas\photos`), on every system; only a drive path in the long form (`\\?\C:\photos`, `\\.\C:\photos`, `\??\C:\photos`) is a folder of this machine. An item that names one, new or replacing, comes in switched off with `comes in switched off: <path> is a network folder, which AIM did not look for (switch it on in Settings)`, and the checks of the load see it switched off. Switch it on on the Settings page once you know where it points. A source that is switched off is not asked whether its drop folder can be written to either.
- **Typed keys.** From a file without keys, a new item that had a password, a key, a link or a topic left out (the fields above) gets a box for each of them, when that field is a single piece of text, labelled by the field's own title (`URL`, `Topic`, `Bearer token`; its accessible name is the title and the item, `URL for hook`). The box of a password or key hides what is typed; the box of a link or a topic shows it, so you can check the address. Where the type cannot be saved without the key, the box is required (`<field> is needed to load this`) and the item can be ticked only once it holds something; where the key is optional, the box may stay empty. A left-out secret that is not a single piece of text (a webhook notifier's headers) has no box: the item comes in without it when its type allows that, with the note `<field> is not in the file; set it on the Settings page`, and otherwise cannot come in. A typed key is sent with the load as a key typed on the Settings page is, and is never shown again; an item that replaces one here from a file without keys keeps the secrets, links and topics this machine already has for it, with no box. With a locked file there are no boxes: the keys, links and topics come out of the file.
- **Rules trimmed.** A card's rules name destinations and transforms by id. A name that will not be on this machine once the load is done is taken out of the rules and the rest comes in: the card's row says `no longer uses "<name>"`. The words are the same for a destination and for a transform, and several names are joined: `no longer uses "<a>" and "<b>"`. A destination that comes in switched off counts as here, so the card keeps its name and copies to it when it is switched on. When that leaves a card with no destination at all, the card's list stays empty and the row adds `sends its files nowhere until you pick a destination`: the card shows `No exporters enabled` on the Dashboard until you pick a destination on the Cards page, and the list warns you before the load. A transform list left empty runs no transform. The notes follow the ticks as you change them.
- **A card this machine has not seen.** The load writes the card's row from the file: its id, nickname, Ignored box and rules, and its label, maker, model, file system and size. The Cards page reads `Not seen on this machine yet` where the last-seen time goes ([The Cards page](#the-cards-page)); at the card's first plug-in here its first-seen time is set, and it counts as a known card, so **Ask on new card** does not hold it. A card that is here too is `replaces what is set here`: the file's nickname, Ignored box and rules replace this machine's, all three, once you tick it.
- **What a load does.** It is saved at once, through the checks a save on the Settings page runs, and what is not ticked stays as it is. The whole of what is ticked is checked first, with nothing written; a refusal says so on each item (`Nothing was loaded.`). Then the document is written in one step and the import service reloads it, then the cards are written in one call that is all or nothing. If the settings changed while the list was open, the window shows a new list (`The settings changed meanwhile; here is the list again`) and saves nothing. If the import service is lost between the two writes, the window says `The settings came in; the cards did not. Load the file again for the cards.`; loading the same file twice is harmless. The window then lists what came in, what came in switched off and why, and what was left out and why (`Came in`, `Came in switched off`, `Left out`), under `Settings loaded.`. A load that ticks nothing for the document writes no new revision.
- **The log.** A save writes one line, `Settings saved to a file: <n> items, <m> cards, with passwords and keys` (or `without`), and a load writes one, `Settings loaded from a file made by AIM <version> on <system>: <n> items and <m> cards in, <k> switched off, <j> left out`. Neither holds a value from the file. A load whose cards the import service refused at the write (a card's check failed then, for example a card that connected since the list was made: the line names each card and its errors, `<card id>: <field>: <message>`) or failed on (another error) also logs `The settings came in, but the cards could not be written:` and the reason; when the import service is lost between the two writes there is only the load's line, with `0 cards in`, and the window's own message.
- **Over HTTP** the same three calls are in [the API reference](api.md#copying-a-set-up-with-a-settings-file), with the order a load follows.

### Database

- The schema version is the number of migrations applied, and the build expects every migration it
  ships. Migration `0002` replaces the `job_files` relpath index with
  `ix_job_files_relpath_job (relpath, job_id)`.
- Migration `0003` adds `imported_file_exporters`, the import index per exporter. It fills it from
  past results: each file on the index gets a row for every exporter whose results for it in a job
  were all `done` or `skipped`. A file on the index with no such row counts as imported for every
  exporter.
- Migration `0010` rewrites the volume IDs of rclone cards whose remote name has a `-` from
  `rclone-a-b-folder` to `rclone-a~b-folder` in `volumes`, `jobs`, `imported_files`,
  `imported_file_exporters` and `notifications`, using the remotes of the configured rclone
  sources; a source in the settings that is not an object is skipped. A card seen under both forms is merged into the
  `~` one: it keeps its own label, vendor, model and last-seen time; the nickname and rules come from the old one when it
  has none, the first-seen time is the earlier of the two, the history floor the later, and the card is ignored if either
  was.
- Migration `0011` adds `job_files.merged_head`: when a merge settles, the relpath of the group's first file is written on
  each merged member's row, and a Retry uses it to find the members of a merged first row and export their originals. It
  runs at the first start of the worker and needs no backfill. Member rows from before `0011` have no head, so a Retry of
  them finds no members: it retries the first file alone and logs no warning.
- Migration `0012` adds `settings.revision`, the counter a Settings save is checked against (see
  Saving Settings). The existing row starts at revision 0. It runs at the first start of the worker
  and needs no backfill.
- Migration `0013` rebuilds `jobs` without the foreign key on `volume_id`, so the id is a plain text column
  (nothing else changes: the rows, the indexes and `job_files.job_id`'s reference to `jobs` stay). It is what lets
  the Cards page delete a card while its jobs stay: with the key in place no card that ever had a job could be removed.
  It runs at the first start of the worker and needs no backfill.
- Migration `0014` adds `export_results.variant`, the variant of the derived file a result is about (`proxy`), empty (an
  empty string) for the original and null only on rows from before `0014`. A Retry reads it to tell a derived file's earlier results from the original's, so the results of a variant the Retry no
  longer derives (its transform was removed) are left out. Rows from before `0014` have it null; for those a Retry still goes
  by the `proxy:` prefix of the location, and only for a variant it derives itself. It runs at the first start of the worker and
  needs no backfill.
- Migration `0017` (since `1.19.25`, schema version 18) rebuilds `jobs` with `AUTOINCREMENT` on `id`, so that the number of a job that
  was removed is never given to a later job (SQLite gives a removed highest number to the next row otherwise, and a link, a log line
  or a notification that still names the old number would then show another job). It rebuilds the table the way `0013` did (foreign
  keys off, copy, drop, rename, the index `ix_jobs_started` made again, `job_files`' reference kept) at the first start of the worker.
  It needs no backfill and keeps every row; it ran on a copy of a database of 42 jobs and 3,712 job rows in 12 ms, with every table
  the same afterwards and no foreign-key or integrity error (one run, by a script, on a copy).
- The worker migrates the database at start.
- Until it has, `/api/health` answers 503 with `"status": "migrating"`, so the image's Docker health
  check fails. Since `1.19.22` it answers 503 with `"status": "starting"` (and logs nothing) while the database's
  folder does not exist yet, which only happens at the first start of a fresh per-user install (the desktop app: the worker
  makes the folder a moment after the web server is up); the web server never makes that folder. Before `1.19.22` that
  moment answered 500 and logged `TypeError: Cannot open database because the directory does not exist`. Another route
  that reads the database in that moment answers 503 `AIM is starting`.

### The Jobs page and a job's page

**Jobs** (`/jobs`) lists every import, newest first, 50 to a page. A check that finds nothing to import is not an import: it leaves no
job ([A check that finds nothing](#a-check-that-finds-nothing)).

- The filters at the top are a plain form: **Status** (`queued`, `running`, `success`, `partial`, `failed`, `cancelled`), **Card**,
  **Exporter**, **From** and **To** (whole days in `TZ`) and **Filename** (jobs with a file whose path contains the text). **Apply**
  starts again at page 1 and **Reset** clears them. The address holds the filters, so a filtered list can be bookmarked.
- A row shows the start time (the link to the job), the card (`retry of #N` under it for a retry), the destinations as chips, the
  status, **Files** as `to import / imported / skipped / ignored / failed` (`340 / 118 / 210 / 12 / 0`), the size, the capture range
  and the run time. The list reloads itself when a job it shows as queued or running ends. The Dashboard's **Recent jobs** is the
  last few rows of the same list, with a link to it.

A job's page (`/jobs/<n>`) reads from the top:

- The header: the job's number, its card, its status, one chip per destination, when it started and finished (in `TZ`), the range of
  capture days, `retry of #N`, and the job's message (a failure's reason, a count of transform failures or of suspicious dates).
- **Retry failed** (see [Jobs and retries](#jobs-and-retries)) and, for each Folder destination that wrote files, **Open destination
  folder**. A browser cannot open a folder on the server, so the button shows the path that holds everything the destination wrote, to copy.
- The summary tiles: **Files to import**, **Imported**, **Skipped**, **Ignored**, **Failed**, **Verified** (files verified at a
  destination, each counted once however many destinations verified it), **Bytes**, **Photos / videos / audio**, **Duration** and
  **Average speed**. Under them, in amber, the suspicious-dates note (see [Dates in a layout](#dates-in-a-layout)).
- The thumbnail strip: the first 60 tiles, then the rest as you scroll to its end or press **Load more (N more)**, which a keyboard can reach (while skipped files are hidden the button reads **Load more (N left to look through)**). A tile is a link to its
  file's row below.
- **Hide skipped**, a box at the top right of the heading: on by default, it leaves the skipped files out of the thumbnails, the Files list and the Files tree, in this browser only ([below](#hide-skipped)).
- **Settings used**: the settings the job ran with, one row per key (`general`, `exporters`, `transforms`, `extensions`,
  `clockOffsetMs`, `rules`), as they were when it started. Secrets are masked.
- **Files**: every file the scan found. The links above the list filter by state and show their counts (`All 340 · Imported 118 ·
  Skipped 210 · Ignored 12 · Failed 0`); Partial and Skipped appear only when above 0. A drop folder's job reads **Listed** for All
  while some of its already imported files have no row. **Filename contains** searches, **List** and **Tree** switch the view (the
  tree shows the folders of every match, each with its number of files), and **Download CSV** saves the list under the filter in force. The list pages 200 at a
  time. A row is the path, size, state and reason, and **See details…** opens the capture date, camera, checksum, and for each
  destination the result: its status, the location (an Immich asset is a link to its page in Immich), whether it was verified and
  its error. While a page, a filter or a search loads, the table stays on screen under a polite "Loading…" line (a live region, so a screen reader hears it) with the rows marked busy, and the pager stays mounted and does nothing until the answer arrives, so the keyboard focus stays on **Next** or **Prev**; before `v1.18.4` the table and the pager vanished while the next page loaded and the focus fell to the page. A link `#file-<rowid>` that is in the address when the job page opens makes the first request ask for the page that holds that row and scrolls to it (it used to open page 1).
- The log: one line per step with its time and level, live while the job runs, and **Download log** for the whole text.

The state and the reason of a file:

| State | Reason | Meaning |
| --- | --- | --- |
| `imported` | | A new file that every destination of the job took (or found already in place). |
| `partial` | | A new file that at least one destination failed. Retryable. |
| `failed` | | Every destination failed it. Retryable. |
| `failed` | `read_error` | The card could not be read. Not retryable. |
| `failed` | `not_received` | An upload the browser never sent in time; the next upload from that card sends it. |
| `skipped` | `already_imported` | An earlier job imported it (the row links to that job). |
| `skipped` | `at_destination` | An identical file was already at every destination. |
| `skipped` | `duplicate` | Its content is identical to a file already imported from the same camera body (a second card slot's copy). The row names the twin. |
| `skipped` | `not_taken` | No destination of the job takes this kind of file (Immich takes no audio). Never a failure. |
| `ignored` | `file_type` | An extension that is not in the import list, or a file outside the camera folders. |
| `ignored` | `sidecar` | A file that belongs to a clip (an `.xmp`, a camera's proxy); copied with the clip by a destination whose `sidecars` option is on. |
| `ignored` | `support` | A file of a camera folder that is neither media nor a sidecar; copied only by `copy_all_files`. |
| `ignored` | `hidden` | A hidden or system file (`._*`, `.Trashes`), or a file under `System Volume Information`, `$RECYCLE.BIN` or `RECYCLER` at the top of the card, where the scan lists it at all (a card or camera read whole, an upload, an rclone remote, a drop folder not in continuous mode; [AIM never writes to a card](#aim-never-writes-to-a-card)). |
| `skipped` | `merged` | A transform with **Keep the original** off replaced the file with a merged one; the row names it (`Merged into …`). |
| `cancelled` | | Not reached before the job was cancelled. |

### Hide skipped

A job that finds mostly files it already imported has pages of tiles and rows nobody needs to see. **Hide skipped**, a box at the top right of a job page's heading (under it on a narrow screen), leaves them out. It is on by default, and the browser remembers the choice for every job (in its local storage, under `aim-hide-skipped`; nothing is stored on the server, and a browser that blocks storage simply reads it as on). It changes what this browser shows, never the data: the counts, the exports and the job's record stay as they were.

- **What counts as skipped.** A file whose state is `skipped`, whatever the reason (already imported, at the destination, not taken, a duplicate, merged): the files the **Skipped** figure counts. `ignored`, `failed`, `partial` and the other states are never hidden. A drop folder's files that are "skipped, not listed" have no row, so there is nothing to hide for them, and the box's line does not count them.
- **Where it hides.** The thumbnails and the rows of the Files list. In the Files **tree** a folder whose files, at any depth, are all skipped is left out, and a folder with some skipped files shows how many of its files show and how many are hidden (`5 of 12, 7 skipped hidden`); when every folder is all skipped the tree says `No folders to show: every file in them was skipped.` It does not touch the summary tiles, the state links' counts (`All 158 · Skipped 154`), **Settings used**, the log, **Download CSV** or the Jobs list.
- **A line under the box** says what is hidden (`154 skipped files hidden`, `1 skipped file hidden`, with `so far` while more files are still to be looked through). Nothing says so when no file is skipped.
- **Looking further.** The server sends the thumbnails 60 at a time (a page of 200 when the page asks for itself) and the Files list 200 rows a page, whatever the box says, and the filtering is in the browser. So while skipped files are hidden and fewer than a screenful of files show, the page asks for the next page by itself, one at a time, and says `Looking through 120 of 158 files…` until a page's worth shows or the last page is reached;
  unchecking the box, or leaving the page, stops it. A job of 10,000 skipped files and 4 new ones takes about 50 further requests for the thumbnails and 51 pages in all for the list (the count follows from the page sizes; the server side of those answers took 18 ms and 436 ms in a test against a real database file, and the round trips were not timed). A job with nothing skipped makes the requests it always did.
- **Asking for skipped files wins.** With **Skipped** selected among the Files list's state links the box reads unchecked and disabled, with the line `Skipped files show while Skipped is selected in Files.`: the thumbnails, the list and the tree show them, and the stored choice is not changed. Selecting another state brings the choice back.
- **A file you open is never hidden.** Click a thumbnail of a skipped file, or follow a `#file-<n>` link to one (also when the page opens with it: the page that holds the row is asked for, and the line says so; a link typed while Skipped is selected keeps Skipped for a skipped row the list holds and clears it for one it does not), and that file's row shows although it is skipped, the line says `1 skipped file shown because you opened it`, and the other skipped files stay hidden. The exception ends when you open another file or change the Files filter or the search. A thumbnail clicked while Skipped is selected keeps that selection. In the tree the folders on the way to a skipped file you opened stay (the lookup that finds them is the page's own request, marked automatic, so it does not extend the sign-in session; the tree request itself still does), and a file at the top level, which has no folder, leaves nothing to show. A folder hidden at the top level leaves no trace in the tree; the box's line carries the count.
- **Screen readers** get one polite status line: it says when the page starts looking for files that show and what it found, and not each page it loads. The box is a plain checkbox. A folder's count in the tree reads `B/ 2 of 4` with a text space after the slash so a screen reader hears a separator, and the tree's list carries `data-files-tree`.
- **Over the API** (the page does the hiding, not the server): each item of `GET /api/jobs/<n>/strip` carries `skipped`, and each folder of `GET /api/jobs/<n>/files?view=tree` carries `skipped`, the number of its files that are skipped, next to `count`; an older server's tree without it is shown whole ([api.md](api.md)).

### The Dashboard's card rows

Each card, camera, drop folder and upload that AIM knows of is a row on the Dashboard: its name (the nickname, else the label, else the
id), a `rules` tag when the card has [rules](#a-cards-rules), what it is, its size, and a badge for its state.

| Badge | The card is |
| --- | --- |
| `Detected` | Being opened and checked, or a drop folder still settling |
| `No camera folders (DCIM, PRIVATE/M4ROOT, …)` | Mounted but holds none of the known camera folders while **Only camera folders** is on. Auto-import leaves it alone and it is unmounted; **Import ▾** on the row imports the whole card for that one job |
| `Ignored` | Marked Ignored on Cards |
| `Waiting` | Ready but not importing: auto-import is off (`Auto-import is off`), it is new and **Ask on new card** is on, or no destination is enabled (`No exporters enabled`) |
| `Importing` | Running a job, with its progress |
| `Safe to remove` | Done, and unmounted or a camera; `Imported` for a drop folder or an upload, which are not removed, and for a finished card of a source that ejects (the Windows Card reader) until it is ejected |
| `Ejected — safe to remove` | Windows has ejected the card ([Unmount and eject on Windows](#unmount-and-eject-on-windows)); the row has no buttons and stays until the card is put back in or 24 hours have passed |
| the error, in red | Its source could not open it (`Camera busy or locked`, an unsupported filesystem) |

- A note under the name says more when there is more (`Unmounted`, `Settling…`, or the reason Windows would not eject a card). After a job the row says `N new files`: how many files that
  job's scan found to import. After a check that found nothing (no job, since `1.19.25`) it says `0 new files` and, as its note,
  `Checked: nothing new to import`, or `Checked: no photos or videos found on it` when the scan listed no file at all.
- While a job copies, the row's line reads `copying · 118/340 · 84 MB/s · ETA 51 s`: the first count is of files every destination has settled (copied, skipped or failed), not of files copied to the first destination, so with several destinations it moves when the slowest one finishes a file.
- An ejected row keeps the keyboard focus (since `v1.18.4`): when you press Unmount and the answer is that card's ejection, its buttons go and the row itself (focusable by script only) takes the focus if it was lost, and a status line that is always on the page (an `<output>`, a polite live region), hidden visually, says "<name> was ejected: safe to remove" for a screen reader. An eject you did not ask for (Windows', or the automatic one) moves nothing; an Unmount that changes neither the state nor the message leaves the wait open, so a later unasked ejection with the focus on the page then takes the focus, which does no harm. The ejected row has an axe check in light and dark. No screen reader was run.
- The buttons: **Import ▾** (see below), **Set rules first** (a link to Cards, on every card that waits, such as a new card held by **Ask on new card**), **Unmount** (a card that is mounted and
  idle, or for the Windows Card reader a card that is not ejected yet), **Ignore**, and **Cancel** while it imports. An ejected card has none of them.

### Importing by hand, and Cancel

- A card's Dashboard row shows **Import ▾** while the card waits, is done or has failed, and while it is detected (a drop folder still settling is imported at once; any other card still being detected answers `Card is still being detected`), and when it reads `No camera folders` (that Import reads the whole card for that job, see [Drives and filesystems](#drives-and-filesystems)). It opens a panel on the
  same line: an **Import** button, then one tick box for each enabled destination, all ticked. Import with all ticked runs the
  destinations the card has (its rules apply); untick some and only the ticked ones run for this job. A disabled destination is
  not offered, and with none enabled the panel points to Settings.
- Over the API this is `POST /api/devices/<card id>/import` with `{"exporters": ["nas"]}`; no body, or no `exporters`, runs them all. An
  id that is not an enabled destination of the card is ignored, with a warning in the job log.
- A destination left out of a manual import has no record of those files, so the next insert of the card (or the next Import ▾)
  runs them for it, as for a destination added later. A file counts as fully imported once every destination its job ran has it
  (see the README's [Destinations](../README.md#destinations)); a drop folder's After import keeps a file until every enabled destination that
  copies its kind holds it (see [After import](#after-import-move-or-delete)).
- **Cancel** is on the row of a running import. It asks `Cancel this import?`; **Yes, cancel** stops the job, **No** keeps it
  running. The importer looks at the flag between files (and a running tool such as `gphoto2`, `rclone` or `ffmpeg` is stopped at once).
- A cancelled job keeps what it completed. Every file that finished before the cancel stays at its destinations and is recorded as
  imported, so the next insert does not copy it again. A file in the middle of a copy is dropped (a Folder copy is a hidden `.part`
  file, removed), and the files not reached are `cancelled` and recorded nowhere: the next insert, or Import ▾, copies them. The job
  ends `cancelled`, offers no Retry for them, keeps the thumbnails it had made before the cancel, writes no ASC MHL generation, and sends no notification.
- Cancel on an upload discards what had arrived; see [Browser uploads](#browser-uploads).

### A check that finds nothing

Since `1.19.25`. A check of a card, a camera or a drop folder that finds **nothing to import, retry or export** leaves no job. It adds nothing to the Jobs list or to the Dashboard's Recent jobs, and it makes no notification: no entry on the Notifications page, no Windows pop-up, no unread dot and no message to ntfy, Gotify, a webhook or Apprise. The card's row says what happened, in its note under the name, beside `0 new files`: `Checked: nothing new to import`, or `Checked: no photos or videos found on it` when the scan listed no file at all (a camera in the wrong USB mode, an empty card). It reads the same for a check you start with **Import ▾** and for an automatic one. A manual check has no job to link to; the row keeps the sentence.

A job is **kept** in every other case, so that a failure is never hidden:

- the scan failed, the card could not be mounted or read, or no destination was enabled;
- the job was cancelled (by a person, a pulled card or a shutdown), or it is a Retry, or it is a browser upload;
- any file was imported, failed, ended partial or is still pending, or a transform failed;
- a file that no destination takes (`skipped`, reason `not_taken`) is listed for the first time: the row says why the file was left. A job keeps once for each such file, so the next plug of the same card finds it already listed and leaves no job;
- the scan wrote a line that a later scan reads: files recognised by their content after a clock or time-zone change, or the note about support files left on the card;
- it is a drop folder's check that moved or deleted files that were already imported ("After import"), or that listed an ignored file for the first time;
- anything else points at the job: a notification, a delivery record, a row of the dedupe index or a sidecar record.

When a job is removed, its rows, their export results and its log go with it, in one step. Nothing else is touched: the dedupe index, a drop folder's stored fingerprint and the card's last-seen time are written as for any check, so a card is not checked again for nothing. A line that the finish would have written to its log afterwards goes to the worker's own log with the job's number (`Job 7, which found nothing and was removed: …`). An older link to such a job opens "Job not found", which says why, and an open log page reads "This job is gone: a check that finds nothing new leaves no job." Jobs that were already empty stay. Job numbers are never given again, since migration `0017` ([Database](#database)).

A job that is kept and imported no file (a card whose files no destination takes, a drop folder's moved files) sends no `job.finished`. The opt-in `card.removable` ("safe to remove") notification is about the card, not the job, and is still sent after a check that found nothing.


### Jobs and retries

- The jobs list reloads itself when a job it shows as queued or running ends.
- A job's results show a location of the form `<scheme>://…` whole, never as a derived file's
  variant.
- The job page's thumbnail strip is described under [The Jobs page and a job's page](#the-jobs-page-and-a-jobs-page). A running job's strip updates when the page
  refreshes at the job's end (the thumbnails are made before the copy, so a refresh during it already shows them).
- Retry needs the card plugged in (`Card not connected`), and is refused for an ignored card
  (`Card is ignored`). Its webhook, script and manifest instances report the destinations the earlier jobs landed, each once.
- Files that ended `partial`, or `failed` without a card read error, can be retried, and so can the cancelled files of a
  retry that was cut short. A card read error is not retryable. With none left, the job page disables Retry and its tooltip says why; a
  retry sent anyway answers `Nothing to retry`.
- A read error on a file another exporter already has is not a card read error. That holds in a
  retry too, for an exporter that copied the file in the job retried or an earlier one, or that holds
  it by its record from any earlier import (a destination added later and re-run for the card): the file ends `failed` without
  a reason and can be retried again. A camera download that fails for such a file in a Retry or in a re-run for new destinations
  is recorded as failed for exactly the destinations that ran for it, with the download error, so the next Retry asks only them.
  A file no instance runs for stays a card read error.
- Retry is offered only on the latest job of a retry chain, whatever its outcome (partial, failed or cancelled). Every older job
  of the chain shows `Retried as #N`, linking the latest, with Retry disabled, and a retry sent anyway answers 409
  `Retried as #N`. When the latest has nothing left to retry, no job of the chain offers Retry. Re-running an older job would run
  again the files a later retry already landed. In a retry that was cut short by Cancel or a restart, the files it never reached
  are retryable from that retry: Retry on it sends only those files, to the destinations that retry meant for them. A destination
  that already received a file in the cut retry is not run for it again; one that failed it there, and one the cut kept from
  reaching it, both are. A cut retry's file that owes nothing to a destination that is enabled now (it was disabled after the
  cut) is not retried, and the job page shows Retry disabled for it. A cancelled job that is not a retry keeps no Retry for its
  cancelled files; a normal Import lists them again.
- A drop job cut by a restart keeps its skipped count (the files of the folder that were already imported) and the bytes of the
  sidecars and support files it had copied.
- A Retry of a merged file that failed at a destination exports every original of the group to that destination. This
  applies when the transform's "Keep the original" is off: the group's other members were settled "skipped, merged" and
  exported nowhere, so the retry plans each of them as a file of its own, right after the group's first file, for the
  instances that failed the merged file. The merge is not made again: a transform that takes groups is not called for the
  first file or its members (a transform of single files still is). The job log says so with one line per such transform,
  `Transform "<name>" (<id>): retry of a merged group of 3 — the merge is not re-made; the 3 originals are exported`, where
  the number is the first file and its members; with more groups it ends "(2 more groups the same)". AIM finds the members
  through the first file recorded on their rows; when a RAW and the JPEG of one shot both failed, the retry exports both
  originals and the line is for the file that carried the merge. A member that is no longer on the card fails "missing from card" for
  each of those instances and stays retryable, like any file of a retry. Each member is recorded as imported when its own
  copy lands, with its camera body read again from the card (as for any retried file, so a later import's duplicate check by
  body finds it), so nothing is recorded without a copy and a member that failed is offered again by the next import of the
  card; the instances that kept the merged file are not offered the members.
- A camera with two card slots can hold two different files with the same path and size (identical
  ones are skipped as duplicates, see [Cameras with two card slots](#cameras-with-two-card-slots)). A
  retry of both re-reads each from its own slot. A retry of only one of them may read the other slot's
  copy.
- A file is recorded per exporter as each exporter copies it or finds it already there. A card
  plugged in again runs a known file only for the job's exporters with no record of it, so an
  exporter added later, or one a manual import left out, gets the earlier files on the next insert.
  The exporters that already have a file are not run for it again. The scan's log line counts these
  files as `N for new exporters`.

## Start-up, shutdown and crashes

### Start-up

Before anything else the worker prepares its config folder (on Windows it makes a folder it created private, [deploy.md](deploy.md#folders-and-their-privacy)),
takes the lock that allows one AIM per config folder ([below](#one-aim-per-config-folder)) and, on Windows, starts the helper and adopts itself into its
job ([architecture.md](architecture.md#the-windows-helper)). A second AIM, or a config folder that cannot be made private, stops here with a message. Then the
worker migrates the database, loads the settings and recovers from the last run, in this order:

1. Every job still `running` or `queued` is marked `failed` with the message `interrupted`. The log
   says `N interrupted jobs marked failed`, and each of those jobs sends one `job.problem`.
2. If any were, or if the last shutdown was forced or a crash (the worker then leaves a hidden `.dirty-shutdown` file in the
   config folder, which the sweep removes), the worker sweeps for its own partial copies the root of every enabled Folder, Media
   server and Manifest exporter, the videos and audio roots included. Each removal is logged as
   `Removed a stale partial copy: <path>`.
3. `/config/work` is emptied (a folder that is held for a moment, by antivirus say, is retried by Node's `rm`: `maxRetries: 5`, `retryDelay: 100`, for the errors it retries such as `EBUSY` and `EPERM`, instead of failing the start).
4. Job log lines of jobs that finished more than 90 days ago are deleted. The same prune runs again once a day while the worker
   runs, on the health check's timer; it logs `N job log lines older than 90 days pruned` when it removed any, and
   `job log prune failed: <reason>` when it could not. The `jobs` and `job_files` rows are kept.
5. Card mounts left under `/media/aim` are unmounted.

Then it starts device polling and its API. Right after the `aim v<version> starting` line the worker checks the proxy variables
and writes one line for each mistake: `proxy variables are set but NODE_USE_ENV_PROXY is not 1: AIM's own requests ignore the
proxy (docs/deploy.md, Behind a proxy for AIM's own requests)` when `HTTP_PROXY` or `HTTPS_PROXY` is set without `NODE_USE_ENV_PROXY=1`, and
`NODE_USE_ENV_PROXY=1 without 127.0.0.1,localhost in NO_PROXY: AIM's loopback calls would go to the proxy` when the switch is on
and `NO_PROXY` names neither. Neither stops the start; see [Behind a proxy](deploy.md#behind-a-proxy-for-aims-own-requests).

- Cards and cameras still plugged in are detected again. With `auto_import` on, they import again,
  and the files the interrupted job finished are skipped as already imported. A file it finished
  for only some exporters runs for the rest.
- A drop folder shows "Imported" with no job when its stored fingerprint still matches, and settles
  and imports again when its fingerprint differs from the stored one. An interrupted job stored
  nothing, so its folder usually does; see [The stored fingerprint](#the-stored-fingerprint).
- The partial-copy sweep walks each root completely before the API listens. It has no time limit,
  so a root with many files on a NAS delays the start by that walk.
- A root that is not mounted at that moment is not swept, and its partial copies stay. They are swept at the next start that
  finds the root mounted.
- A job cut off by a forced shutdown (Quit now, a worker that gave no sign of life for 38 seconds, Docker's kill after its grace, or a
  worker that crashed) can leave a partial copy that no
  job row tells the next start about. That is what the `.dirty-shutdown` file is for: it is written when the shutdown fails the
  running jobs, and the next start sweeps whatever the jobs table says, then deletes it. A clean stop writes none, and neither
  does an orderly stop that waited for the file in flight ([below](#what-an-orderly-stop-does-with-the-file-in-flight)). A folder that must be a mount point (Require mountpoint) and is not one at
  that moment, or that cannot be walked, is not swept; the worker then keeps the file (or writes it, when it found a job
  running) and says `N folders could not be swept for partial copies; the next start tries again`, so a share that is mounted
  later is swept at the next start. A folder that does not exist has nothing to sweep.
- **A Windows shut-down or sign-out during a copy is not an orderly stop (a known limit).** The desktop app asks for
  the orderly stop when Windows announces the shut-down, but it was seen not to happen: in one case the copy was cut, the log
  holds no stop, the job was left `running` and a `.part` file stayed in the destination; the file on the card was safe. The next
  start does what it does after a crash: it marks the job `failed (interrupted)` and sweeps the `.part`, and the card imports again
  with the files already done skipped. Why is a reading, not proven: Windows ends AIM's `node.exe` processes itself before the stop
  reaches them. It is not fixed. **Quit AIM before you shut down or sign out while an import runs.**
- Partial copies are hidden files named `.<name>.<12 hex digits>.part`. They are safe to delete by
  hand while no job runs. A copy gets the source's modified time on its `.part`, after it is verified and before the rename, so the final name
  never carries another writer's time; a destination that refuses the change fails the copy every time, with the final name untouched.
- On Windows, a failed copy can leave its `.part` file behind while its file handle is still
  closing. Only the sweep after a crash removes it.
- **A rename that antivirus or the indexer holds up.** On every platform AIM retries a rename into place (a finished copy, a manifest, an ASC MHL
  file, a transform's output, an upload, a drop-folder move) when the system answers `EPERM`, `EBUSY` or `EACCES`: six retries over about one second
  (20, 40, 80, 160, 320 and 400 ms). A file still refused after that fails as before, with the system's own message. On Linux a real permission
  error therefore waits about a second before it shows. Exclusive placement by hard link ("name already taken") is never retried: that answer stays
  an answer.

### One AIM per config folder

AIM keeps a lock file, `aim.lock`, in its config folder: `{ "pid": …, "started": …, "token": … }`, and on Linux also the start time of the
process (`procStart`) and the machine's boot id (`bootId`). The worker takes it first, before it opens the database, empties the work folder or
starts any tool. A second AIM started on the same folder (a Task Scheduler entry plus a start by hand, say) prints "AIM is already running on
this config folder (process <pid>)" on stderr and exits with code 3, touching nothing. The lock is removed on a clean stop. Each config folder has
its own lock, so several AIMs on different folders do not interfere.

- **A lock a dead process left is taken over** when nothing says its process id is in use: a crash, Task Manager or a power cut leaves a lock that the
  next start takes over, unless another program has since been given that process id (below). A lock naming this very process id is stale too (a restarted
  container reuses process ids).
- **A lock from before the machine started is never a running AIM.** A lock whose `started` is more than ten minutes before the machine's last
  boot is taken over whatever its process id says (the ten minutes allow for a clock that was corrected after boot). Where the system can
  tell exactly, that outranks the clock: on Linux a lock written under another boot id is stale, and one with the same boot id and start
  time is held; a process id that another program has been given since is told apart by its start time.
- **On Windows the holder is asked, not trusted (since `v1.18.4`).** A running AIM on Windows listens on a named pipe, `\\.\pipe\aim-lock-<token>`, under its lock's token BEFORE it
  publishes the lock, and the lock records `"proof": "pipe"`. A start that finds a lock with a proof asks the holder over that pipe instead of reading the process id: nobody
  answers (the pipe does not exist) means the holder is gone and the lock is taken over, which is what a crash, Task Manager, a power cut or a Fast Startup "shutdown" (Windows 11's default, which does not reset the machine's uptime, so
  a stranger may have been given the old process id) leaves; an answer, a busy pipe, "access denied" or silence for 2 seconds all count as alive, and the start exits with code 3. The token is random and part of the pipe's name, so the name
  cannot be guessed, but **any local account can list `\\.\pipe\` and read it**: after the AIM that held it has ended, another account could listen on that name and make a later start refuse with code 3 until you delete
  `aim.lock` and end that account's process. Node cannot set a pipe's access list and a secret in the lock file would prove nothing (a squatter can stay silent, and silence counts as alive), so this is a stated limit. A pipe that fails while AIM runs is logged ("the next start may
  take the lock over this running AIM"). A Fast Startup shut-down has not been tried; the pipe goes with its process, which is the system's doing.
- **The case that can still refuse a start wrongly** is a lock WITHOUT a proof (written by an older AIM, or by one whose pipe could not be made) whose process id another program has been given since, in the same boot.
  On Windows and macOS such a lock has no process start time and no boot id, so nothing tells that program from the dead worker, and a lock whose process is alive
  and whose `started` is after the boot reads as a running AIM: any kill or crash can do it, and a Fast Startup "shutdown" makes it likelier. AIM then exits with code 3 and the message names the pid; if you know no AIM is running
  (the pid is some other program, which Task Manager shows), delete `aim.lock` in the config folder and start again. On Linux the start time and the boot id tell the
  two apart. On macOS (not tried on a Mac) there is no pipe proof yet.
- **A lock file that cannot be read** is waited for a few seconds (another start may be writing it) and then taken over; one with a
  modification time in the future counts as old.
- **The desktop app asks too** (since `v1.19.5`): to wait for a previous run that is still stopping, for `AIM.exe --quit` and to judge a leftover on its port, the app's shell reads `aim.lock` with a copy of these rules in the worker's order (the pid must be alive; a pipe proof is asked; another boot id is stale; a known process start time decides; otherwise the time of `started` against the boot) in `apps/desktop/src/lock-reader.ts`, and a test reads the worker's source so the two cannot drift. It differs in one thing, on purpose: a lock that is unreadable or damaged counts as **held** (the worker waits for it and takes it over), because the shell must never call a folder free that a live AIM may hold. After a hard end the app therefore says "waiting" for up to a minute at a damaged lock; delete `aim.lock` with AIM stopped, or start AIM once. [deploy.md](deploy.md#the-stops-timing) has what each wait says.
- **The token.** The lock also carries a random token that the starting AIM reads back, to be sure that the lock it wrote is the one on disk;
  a start that finds another token is refused as above. The lock appears whole (it is written under a temporary name and linked into place),
  and a stale one is moved aside in one step; a crash in between can leave a small `aim.lock.*.tmp` or `aim.lock.stale.*` file, which is
  harmless. A start that holds the lock removes such files older than a minute (it never fails for it). If a displaced lock cannot be put back (the put-back throws), the start fails with that error and the moved file stays as `aim.lock.stale.<uuid>`: a refusal is better than a
  second AIM, and the kept copy is an aid for a person, because a start a minute or more later finds no `aim.lock`, takes the lock freely and sweeps it. On Windows two renames can both succeed, which is why the take-over is checked by the token.

### Shutdown

An orderly stop (`docker stop`, SIGTERM, Ctrl+C, the desktop app's Quit AIM) waits for the file being copied to land, however long that takes, and from `1.19.25` has no time limit of its own while an exporter is sending that file (a stop with no file in flight for 30 seconds is ended by the worker): [What an orderly stop does with the file in flight](#what-an-orderly-stop-does-with-the-file-in-flight). See [deploy.md](deploy.md#stopping) for the image. On Windows see [deploy.md](deploy.md#stop) and [How a stop reaches the worker](#how-a-stop-reaches-the-worker).

- Once shutdown starts, device polling stops for good. No card is mounted, checked or queued
  after that, and a settings reload does not restart polling.
- Stopping the worker waits at most 10 s for card admissions in progress (a camera listing its files, a mount still pending); the
  database and rclone are closed after that, so a slow phone no longer turns a restart into a kill.

### What an orderly stop does with the file in flight

Since `1.19.25`. An orderly stop is the desktop app's **Quit AIM**, `docker stop`, SIGTERM, Ctrl+C, `node start.mjs stop` and `POST /shutdown`. It **waits for the file being copied to land, however long that takes** (as long as an exporter says it is sending that file: see "A stop with nothing in flight" below), and then stops. Up to `1.19.24` the worker gave a running import 30 seconds, and a file that needed more (an 8 GiB clip on a hard disk took longer) was cut off and copied again at the next start. Nothing was lost by that rule, since the original stays where it was; the new rule saves the second copy.

- **What happens.** AIM starts no new file. The file in flight lands: it is copied, checked, given its name and recorded as imported. The files that had not started are cancelled. How the job ends depends on what the stop reached:
  - **A job whose files all landed ends as its files say**, `success` or `partial` (a `success` sends `job.finished`, a `partial` sends `job.problem`, as for any job), when all of this holds: the stop was an orderly one (no Quit now, no person's cancel, no pulled card), the scan had finished, every destination ran for every file (the stop left none out), no destination's end-of-job step was left out (the Folder destination has such a step only when ASC MHL is on, writing its ASC MHL file; the media server destination always has one, its rescan), no file ended cancelled, and at least one file was imported. A job where such a step was skipped ends `failed (interrupted)` although every file landed. A card whose last file landed under the stop is therefore done, not failed.
  - **Every other job the stop touches ends `failed` with the message `interrupted`**, as before: one stopped while it was still scanning, reading dates, making thumbnails or copying files that had not landed, or one with a destination that did not run.
  - **The after-import step never runs for a job that ended under a stop.** A drop folder's files are not moved or deleted and no state is stored for the folder, so the next start's job takes them again (files already imported are skipped by the dedupe index).
  - **What the stop leaves out of a job that ended whole is not made up later:** the second read for the checksum a later import compares by (it is taken only for a file of a known camera body that no destination hashed and that the job did not read in full before the copy: with thumbnails on, which read every file then, that is a file whose read failed; with them off, an rclone copy). Retry only re-runs failed files. The file stays in the dedupe index by name, size and time, so the next import of the card does not take it again; it could be taken a second time only if the card's clock or zone later moves its time. The job's log says that the stop left it out.
  - **`unmount_when_done` and the "safe to remove" notice still run for such a successful job**, during the stop: the card really is finished with.
  Then notifications get up to 5 seconds, the database closes and the worker exits 0. A stop that waited for its file and found nothing left to fail writes no `.dirty-shutdown` mark and leaves nothing to sweep.
- **What finishes its file, and what ends at once.** Each destination does what suits its unit of work:

  | Destination or step | At an orderly stop |
  | --- | --- |
  | Folder | The file in hand lands and is recorded. No next file starts. |
  | Immich (HTTP) | Every upload in flight lands, is recorded and joins its album. Uploads that were waiting for a free slot never start (they are not reported, so the next import sends them). The key check and the duplicate check in flight run to their own end; a hash ends at once with the stop and its file stays for the next import. |
  | rclone | The copies in flight finish (with the essential sidecars that follow a landed clip), each recorded. Waiting files never start. |
  | Immich (CLI), restic | Ended at once: the chunk of 100 files, or the snapshot. What they had stored stays; the next run sends only what is missing. |
  | Script, Webhook, Manifest, Media servers | Ended at once: each runs once for the whole job. A manifest that has not been written yet writes nothing. |
  | A camera's or a browser upload's files still being fetched; transforms; hashing; a scan | Ended at once, and not counted as a file in flight. Everything is fetched into the work folder before the first file is exported, so a fetch that finished during the stop would be thrown away. The originals stay on the camera or in the browser. "In flight" means what an exporter is sending, and nothing else. |

  A drop-in exporter that never checks `ctx.cancelled()` makes a stop wait for its whole export, because the importer no longer stops reading it at an orderly stop ([plugins.md](plugins.md)); a file counts as in flight from the exporter's first `ctx.progress` report for it until it reports the file's result, and a stop in which no exporter has a file in flight for 30 seconds is ended (below). Quit now still ends any of them.
- **A person's cancel and a pulled card are not an orderly stop.** They work as before: an Immich upload in flight is aborted at once, rclone is told `job/stop`, a Folder copy in hand still lands and is recorded, and a file that had landed in Immich is recorded and joins its album.
- **Quit now** ends the wait. It is `POST /shutdown` with the body `{ "now": true }`, the supervisor's line `stop now` and, in the app, the button in the Stopping window. The jobs end `failed` with `interrupted` at once, the `.dirty-shutdown` mark is written first (so the next start sweeps the half copy), notifications get 5 seconds and the worker exits 0. The copy in hand is cut with the process. Sent after an orderly stop has begun, it makes what is still in flight hard: Immich uploads are aborted and rclone is told `job/stop`. Sent as the first request, it is a stop that does not wait. No body, `{}` and `{ "now": false }` are the orderly stop; any other body is a 400 and stops nothing. A second signal is ignored, as before.
- **A known limit of Quit now, in the Immich album step.** Only the end of the process cuts that step short, never a person's cancel or a pulled card. A file that had landed is already recorded as imported, so no later import joins it to its album: after **Quit now** in that short step, photos that landed stay out of their album for good (they are uploaded and in Immich).
- **The ways out of a long wait are two:** Quit now, and Docker's own kill after `stop_grace_period` (`10m` in the compose files, [deploy.md](deploy.md#stopping)). A copy that hangs for ever on a dead network share keeps an orderly stop waiting, and so does an Immich server that never answers the album call: there is no stall detector, because AIM sets no time limit on a finishing file.
- **The supervisor learns that the worker is alive from the worker's reports.** While an orderly stop waits, the worker sends one report a second over Node's own message channel to its parent, which no tool the worker starts can see: the file's name, the bytes moved, its size or `null`, and how many files are in flight. The supervisor counts its 38 second kill delay, and under a parent link its own 43 second bound, from the last report (the stop itself is the first sign). A report with no file in flight, as a scan, a hash, a download or a mount gives, is no sign of life. So a worker that says nothing about a file for 38 seconds, a stuck one, is ended as before, and a worker that is finishing a file is not. The reports are whole, non-negative numbers of bytes whatever an exporter reported. Under the parent link the supervisor writes each report as a status line, at most twice a second: `{"type":"finishing","file":…,"bytesDone":…,"bytesTotal":…,"files":…}`, after `{"type":"stopping"}` (written first when the stop did not come from the parent).
- **`node start.mjs stop`** asks the worker whether a job is running (`GET /state`, from 2 seconds on and then every 5). It prints each of two lines at most once (the "finishing" line first, then, if the job stops naming a file, the other). For a job that is copying or uploading a named file: "AIM is finishing the file it is copying, which can take a while. Ctrl+C stops waiting here; AIM goes on stopping." For a job that is listed but names no such file: "AIM is still stopping a running import. Ctrl+C stops waiting here; AIM goes on stopping." It gives up 45 seconds after it last saw a file being finished (each such look counts the 45 seconds again; the second line does not), or 45 seconds after its ask when it saw none, as it always did. The worker ends a quiet stop after 30 seconds of quiet plus a few seconds to close (below), inside those 45.
- **The crash path is unchanged:** a worker that crashes gives its jobs 5 seconds, and its whole shutdown is cut off at 15 ([Crashes](#crashes)).
- **A stop with nothing in flight for 30 seconds is ended by the worker itself.** Whoever asked for the stop, the worker looks once a second for a file that an exporter is sending. When it finds none for 30 seconds in a row it stops waiting: the jobs still running end `failed` with `interrupted` (in order), the `.dirty-shutdown` mark is written, `job.problem` is sent and the worker closes. A file that appears again starts the 30 seconds over, and a file that is being sent for an hour never ends the stop. The layers are 30 s (the worker) < 38 s (the supervisor's kill delay) < 43 s (its own bound) < 50 s (the shell's wait, counted from the last sign of life). This also covers a job in a step that names no file, such as a slow scan of a huge card, a mount that hangs or an after-import step on a dead share: it is failed after 30 seconds of a stop, as it was before 1.19.25. The scan is not waited for.
- **A killed app gives the file in flight 30 seconds, then Quit now (not run on Windows).** When the desktop app is ended by Task Manager or a crash, the pipe to the supervisor closes (on Linux and in the image, the supervisor's end closes the worker's). The supervisor logs `start: stop: the parent is gone: the file in flight gets 30 s, then Quit now; the bounds count from now`, and after 30 seconds from the end of the pipe `start: stop: the parent has been gone for 30 s: Quit now`. Its kill delay (38 s) and bound (43 s) count from the end of the pipe and are then frozen, so the whole stop is over within 43 seconds, inside the 60 seconds the next start of the app waits for the old run. The worker has the same 30 seconds when its own pipe ends. Only a stop that was asked for, with the `stop` line, a signal or the route, has no time limit.
- **A web server that ignores the stop is not ended while the worker keeps reporting.** One kill timer covers the worker and the web, and each report from the worker starts it again, so a web server that did not end on the stop signal stays until the worker ends (a review's reading of the code; not seen).


### How a stop reaches the worker

`docker stop` is SIGTERM; so is `kill`. The worker also has `POST /shutdown` on `127.0.0.1:8001` (the bearer token from `worker.token`, like every
route): it answers 202 `{ "stopping": true }` and then does exactly what SIGTERM does (stop taking work, let the file in flight land, however long
that takes, close, exit 0). The body `{ "now": true }` is Quit now ([above](#what-an-orderly-stop-does-with-the-file-in-flight)). The answer is on the wire before the listener closes. SIGTERM, SIGINT, the route and, on Windows, SIGBREAK and SIGHUP share one
"already stopping" state: whichever comes first starts the shutdown and every later one is logged as `<source> received during shutdown; ignored`,
so a second Ctrl+C or a second call changes nothing. The image does not use the route. The worker listens on the port in `AIM_WORKER_URL`
(8001 by default, always on `127.0.0.1`), and `node start.mjs stop` reaches it through that same variable; a stop run with a different
`AIM_WORKER_URL` than the running AIM's reads "AIM is not running".

On Windows a signal sent to a process ends it outright, so the supervisor does not forward Ctrl+C: it posts `/shutdown`, signals nobody,
and waits for the worker. **Since `v1.19.5` it asks again** every 200 ms for up to 10 seconds while the worker is not up yet (its token file is missing, or its port refuses: a start that was stopped early, or a token left by an earlier run), and, when none of the asks was taken, ends the worker through the handle it holds at once, where `v1.19.1` to `v1.19.4` waited out the whole 38 second kill delay (35 to 37 seconds measured on a start that had failed; 0.6 to 1.8 seconds now). A worker that is up is asked as before; an ask in flight at the 10 seconds finishes; any other failure keeps the old wait. A worker cut there is recovered by the next start like any hard end: it takes the lock over, marks the jobs it finds running as interrupted, sweeps the `.part` copies, and a job queued in the moments before the worker listens (the sources are polled just before it) is one of them. `AIM_START_ASK_WAIT_MS` is a test seam of this wait. The web server exits on the interrupt by itself (it shares the console) and is ended as soon as the worker is gone.
The supervisor then exits with the worker's code; the web server's code never counts once a stop is under way. A worker that ends with 0 on
its own is read as a stop, any other code as a crash. Under a parent that owns the supervisor (`AIM_PARENT_LINK=stdin`, set by the desktop apps; [deploy.md](deploy.md#the-desktop-switches)) the stop does not come from a console or a signal but as the line `stop` on the supervisor's standard input, or as the end of that input (the parent is gone, however it went): the supervisor logs `start: stop: the line "stop" on stdin` (or `start: stop: stdin closed: the parent is gone`), runs the same stop and logs each step as `start: stop: ...` and, at the end, `start: stopped, exit N`. (`v1.18.5` to `v1.18.6` had this for the Windows container image, whose `aim-helper.exe entry` wrote the line when Windows gave the container its shutdown event; the image and the entry are gone.) The only force is the 38 second kill delay and, under a parent link only, the supervisor's own bound: 5 seconds after the kill delay (43 seconds after the stop began, or after the worker's last report of a file in flight, [above](#what-an-orderly-stop-does-with-the-file-in-flight)) it logs `start: stop: the supervisor's own bound (43000 ms) ran out with N child(ren) still running: ending now, exit 1` and ends itself, so a stop that cannot finish never leaves a supervisor behind. What the kill delay ends it ends by the same rule as a tool (the processes a process list proves are below the child, one `taskkill /F /PID ...`, never `/T`, a child that has already exited left alone); a process below it whose creation time cannot be read is left running and named in the console (`start: left running, because the creation time ... could not be read ...: pid (name)`). [deploy.md](deploy.md#stop) has what the user
types.

- Ctrl+C or Ctrl+Break in the console, and `node start.mjs stop` from another console, are graceful: a running import finishes the file it is copying first, however long that takes (`node start.mjs stop` says so once).
- Closing the console window or logging off starts the same shutdown, but Windows ends the process within about five seconds, so it is a hard
  end: the helper's job ends the tools and the next start recovers as after a crash. The same holds for Task Manager, a Task Scheduler "End"
  and a PC shutdown.
- A shell that ignores Ctrl+C (an inherited "Ctrl+C ignored" state) never delivers it: use Ctrl+Break or the stop command.
- A supervisor killed outright (SIGKILL, an out-of-memory kill) leaves nothing, on Linux and in the image, since `v1.19.0`. Off Windows the supervisor gives the worker and the web server a pipe as their standard input and sets `AIM_PARENT_WATCH=1` for them (the supervisor sets it; you do not): when the supervisor ends, however it ends, the pipe ends, the worker stops as it does for SIGTERM (a running import finishes its file; the log line reads `stdin end (the supervisor is gone)`) and the web server, which the supervisor starts through `web-entry.mjs`, exits at once. Before `v1.19.0` a killed supervisor on native Linux left the worker (which kept the lock, so the next start said "AIM is already running") and the web server (which kept its port). On Windows the helper's job does the same work. A worker or a web server started by hand, without the variable, never takes a closed standard input as a stop.
- On Windows the tools end with AIM, however it is ended. On a native Linux or macOS run (macOS runs the same code and has not been tried on a Mac) a worker that is killed outright (its supervisor still alive, or both) can also leave the programs it had started: an ffmpeg that was encoding and rclone's service, which keeps its port (5572), so the next start finds that port held and, since `v1.19.5`, starts its own service on another free port (the orphan cannot be used: its password died with the worker). End them yourself. Docker is not affected. (A killed supervisor is not that case: its worker stops in order and ends its tools.) A normal stop (`node start.mjs stop`) leaves nothing on both systems, and that is what the native smoke checks, with an encode running. The limit was measured on Linux in the lane image.
- The helper dying is also a hard end, by design ([architecture.md](architecture.md#the-windows-helper)).

### How a tool is ended

When a job is cancelled, a tool passes its time-out or AIM shuts down, AIM ends the tool and everything it started. On Linux and macOS it sends
SIGTERM to the tool's process group and to every process below it, waits two seconds, then sends SIGKILL; at the SIGKILL an old process id is signalled only while it is still the same process, so a process id that a stranger took during the grace is left. On Linux a process is identified by its pid AND its start time: each process of the first snapshot is recorded with field 22 of its `/proc/<pid>/stat` before anything is signalled, and at the SIGKILL a pid is signalled again exactly when a fresh read gives the same start time, whoever its parent is now. So an orphan adopted by a subreaper that is not process 1, such as a Linux user's `systemd --user`, **is** ended, a stranger that took a reused pid is not, and a process that is gone is left; since `v1.19.0`. A process whose start time could not be read when the snapshot was taken is left. **The old limit holds only where there is no `/proc`**, the `ps` fallback of macOS (not tried on a Mac): there a pid is signalled at the SIGKILL only while the fresh process table still shows it under the parent it had or under process 1, so an orphan adopted by anything else survives a cancelled tool; the limit is written above `endPosixTree` in `apps/worker/src/sys.ts`. On Windows AIM no longer runs `taskkill /T`, which walks parent process ids with no check of creation times, and
Windows keeps a dead parent's id in its children, so a process id that a stranger had been given could be ended with the tree. It asks Windows PowerShell (from `%SystemRoot%`) ONCE for the process list with each creation time (`Get-WmiObject Win32_Process`; the raw CIM
date converted to UTC, so the repeated autumn hour cannot reorder anything), proves the descendants of the tool (a process that began before the one it names as its parent is a stranger and is left), ends the tool
through the handle AIM holds and the proven descendants by process id in one `taskkill /F /PID ...` (no `/T`), and reads nothing again: what a tool started after that one read is missed. The entry on the tool's own id counts as the tool only if it began no later than the
instant just after AIM spawned it (plus 50 ms of clock slack). A tool that is NOT in the list that way (it had ended, its id is another program's now, or the clock moved: the note names all three, "The tool could not be matched to an entry of the process list ...") has nothing below it ended, by guesswork or otherwise, and the note says what it started may still be running; the tool itself is still ended through its handle if AIM holds one and has not seen it exit. A tool AIM already knew had exited when it was to be stopped is not signalled at all (its id may be someone else's now) and the note says "The tool had already ended when it was to be stopped: what it started may still be running". A process whose creation time PowerShell could not read, or whose parent's it could not read, proves nothing: it is never ended and never counts as proof for a child, and the end says once, by id and name, "Left running, because the creation time of the process or of its parent could not be read and nothing proves it is below the tool (pid N): pid (name), ..." (the supervisor's stop says the same, prefixed `start:` or `note:`). A list that cannot be read in 5 seconds (the rclone daemon asks for at most 1 second, so
its stop stays inside the web's 30 seconds) ends the tool through its handle alone and says "what it started may be left running". Every one of these notes reaches the job log of a transform, a hook or a restic backup and, through a worker-wide sink, the worker's log on every path (the rclone daemon's end writes to stderr and to the worker's log); a sink that throws (a log that cannot be written) never stops the tool from being ended. This is the price of never ending a stranger, where `taskkill /T` would have ended the children. A console program has no SIGTERM on Windows, so there is no grace step. The tools AIM runs write only `.part` or scratch
files that AIM discards, so nothing is lost. A `run` that hits its own time-out ends the whole tool tree on both platforms (it used to end only the
tool). If `taskkill` fails for any reason other than the process already being gone, AIM logs one warning and goes on. A tool that outlives AIM
itself is ended by the helper's job on Windows when AIM dies, however it dies. `Get-WmiObject` is a Windows PowerShell 5.1 cmdlet at the fixed `powershell.exe` path: a machine with no WMI service fails every list, and the tool is then ended through its handle alone with the job log saying what may be left. `taskkill` ending a stranger whose recorded parent is a tool's id has been tried by no test (no test can make Windows hand out a given id); the rule is shown on injected lists and a real list and grandchild tree on Windows, and a PC in a non-UTC zone was not tried.

The rclone daemon is asked first. On shutdown, when a settings change restarts it, or after a failed start, AIM posts rclone's own `core/quit`
(one second to be accepted) and waits up to three seconds for the daemon to exit; only a daemon that is still running, or could not be asked, is
ended with the tree killer. `core/quit` is sent only to a daemon that has answered `core/pid` with its own pid, never to one that may belong to
someone else.

### The log file, the parent link and the desktop switches

Three variables of the supervisor (`start.mjs`) and three of the folders exist for the desktop app, which sets them, and change nothing while they are unset. [deploy.md](deploy.md#the-desktop-switches) has the table; this is how they show in a run:

- **`AIM_LOG_FILE=<path>`.** The supervisor's own lines and everything the worker and the web server print are appended to that file and not written to the console. The file is made readable by its owner only (mode 600 where the system has modes, when it is made), its folder is made, and at the supervisor's start a file over 5 MiB is rotated: it becomes `<name>.1`, an older `.1` becomes `.2` and then `.3`, and the oldest goes. A file that cannot be opened is one line on the console (`start: could not open the log file <path> (<reason>); logging to the console instead`), and a rotation that fails one line too (`start: could not rotate <path> (<reason>); appending to it`); neither stops AIM. A second supervisor on the same file rotates what the first one's children still write, and their lines then land in `.1`. The file is never trimmed while AIM runs.
- **A closed console never ends the supervisor.** An error on the supervisor's own standard output or error (a pipe whose reader has gone, `EPIPE`) is swallowed and told once (`start: stdout failed (EPIPE); what is written to it is dropped from now on`, to the log file when there is one, else to the other stream), so a supervisor that lost its console is not ended by it and, on Windows, does not release the helper's job in the middle of a stop.
- **`AIM_PARENT_LINK=stdin`.** An owner (the desktop app) stops the supervisor by writing the line `stop` to its standard input, or by closing that input. The line `stop now` is Quit now ([above](#what-an-orderly-stop-does-with-the-file-in-flight)): it is also a stop if none came before, and it is heard each time it comes. Since `v1.19.5` it also reads `lan on` and `lan off` (start and end the door that serves other devices, [deploy.md](deploy.md#other-devices)), writes `@aim ` status lines (one JSON object each) to its standard output and nothing else there, and a web server that ends on its own **ends AIM**: the first act is the line `@aim {"type":"web","state":"ended"}`, the door is ended at once, the worker is stopped in order (a running import finishes its file) and the supervisor exits with code `70`, because the parent must stop trusting the web's port at once (another program could take it) and a restart would leave that gap; a child's own exit code 70 is passed on as 1. Without the variable nothing reads standard input, and a container's closed one stops nothing. Under the link a stop that cannot end its children ends the supervisor itself 43 seconds after the stop began (the kill delay of 38 s and 5 more). How the stop runs is under [How a stop reaches the worker](#how-a-stop-reaches-the-worker).
- **`AIM_PARENT_WATCH=1`.** The supervisor sets it for the worker and the web server off Windows; you never do. See [How a stop reaches the worker](#how-a-stop-reaches-the-worker): a supervisor that dies, however it dies, takes its two children with it.
- **`AIM_DESKTOP`, `AIM_IMPORT_ROOT`, `AIM_ALLOWED_ROOTS=*`.** `AIM_DESKTOP=1` selects the per-user default folders and, with `AIM_ALLOWED_ROOTS` unset, any folder, and it is for the two desktop apps, Windows and Linux: on macOS the worker refuses to start with exit 1 and `The AIM desktop app runs on Windows and Linux. On this system, run the server image (docker).`; on Linux it also makes the Card reader source `volumes` (read through `lsblk` and udisks) take the place of `block` ([A Linux desktop's cards](#a-linux-desktops-cards)); `AIM_IMPORT_ROOT` names the default import folder; `*` allows any folder on the computer, except AIM's own config folder. The worker creates the import folder at its start when `AIM_ALLOWED_ROOTS` is unset or `*` (on Windows and in a Linux desktop install as before; the image's `/import` is a volume you mounted, and AIM never creates it), and logs `Created the import folder <path>` when it did. A start with no home folder to build the desktop defaults from stops with `Set AIM_CONFIG_DIR and AIM_ALLOWED_ROOTS: AIM has no default folders on this system` (the worker) or `Set AIM_CONFIG_DIR: AIM has no default folders on this system` (the supervisor). What the Settings picker offers, and what it never offers, with any folder allowed is in [deploy.md](deploy.md#the-desktop-switches).

### Where a Linux desktop install keeps its files

The Linux desktop app (an AppImage, [deploy.md](deploy.md#the-linux-desktop-app)) keeps nothing in the file you run. Each folder below counts a `XDG_` variable only when it is an absolute path; otherwise the default.

| What | Where |
| --- | --- |
| Data, and what the shell keeps | `$XDG_DATA_HOME/AIM`, else `~/.local/share/AIM` |
| AIM's config folder (the database, the worker token, `aim.lock`, thumbnails, `plugins/`, `scripts/`, `tools/`) | `<data>/config`, mode 0700 |
| The shell's settings | `<data>/desktop.json` |
| The window's own storage | `<data>/window` |
| The logs: `aim.log` (the server and what it starts; rotated at the start of AIM over 5 MiB into `aim.log.1` to `.3`) and `shell.log` (the shell's own lines; at 256 KiB it is copied to `shell.log.old` and emptied) | `$XDG_STATE_HOME/AIM/logs`, else `~/.local/state/AIM/logs` |
| The default import folder | `AIM` in the Pictures folder as the desktop names it (what Electron reports), else `~/Pictures/AIM`. The shell hands it to the server as `AIM_IMPORT_ROOT`; a server run with `AIM_DESKTOP=1` and no shell uses `$HOME/Pictures/AIM` |
| The applications-menu entry and its seven icons | `<data home>/applications/io.github.hotdog-studio.aim.desktop` and `<data home>/icons/hicolor/<n>x<n>/apps/io.github.hotdog-studio.aim.png`, with `<data home>` the `XDG_DATA_HOME` or `~/.local/share` (n is 16, 32, 48, 64, 128, 256 and 512) |
| The start-at-sign-in entry | `$XDG_CONFIG_HOME/autostart/io.github.hotdog-studio.aim.desktop`, else `~/.config/autostart/…` |
| The updater's cache (a downloaded update, until it is installed; after an update onto another disk than this one the downloaded file is removed once the update is in place) | `$XDG_CACHE_HOME/aim-updater`, else `~/.cache/aim-updater` |

The variables that move things: `XDG_DATA_HOME` (data, config, window, the menu entry and its icons), `XDG_STATE_HOME` (logs), `XDG_CONFIG_HOME` (the start entry) and `XDG_CACHE_HOME` (the updater's cache). `AIM_CONFIG_DIR`, `AIM_IMPORT_ROOT` and `AIM_LOG_FILE` in the environment the app is started in win over the defaults, as on Windows ([deploy.md](deploy.md#the-switches-of-the-server-under-the-app)). `HOME` must be an absolute path (else the system's own home folder is used); with no home at all the start fails with "AIM cannot find the user's home folder to keep its data in". A settings file that is read but unusable is moved to `desktop.json.bad` and AIM starts with the defaults; one that cannot be read stops the start. The menu and sign-in entries are rewritten by AIM when the file it runs from has another path (a move, or an update's rename).

The lines of the updater, on both desktop systems, begin `aim: update: ` and are in `shell.log` ([Updates of the desktop apps](deploy.md#updates-of-the-desktop-apps) says what they mean); a line `Chromium's sandbox is off on this system` at the start of an AppImage run says the system refused the sandbox ([deploy.md](deploy.md#chromiums-sandbox-on-linux)); and `tray: no tray host on this desktop; closing the window quits AIM` says the desktop has no tray.

A Linux desktop install is seeded with a Card reader (`volumes`) and a Camera (`ptp`) and **Unmount when done** off. The server's own seeds, `block` and `ptp` with Unmount when done on, are the Docker image's.

### Crashes

An unhandled promise rejection or an uncaught exception in the worker is treated as fatal.

- The worker logs `Unhandled rejection; shutting down, then exiting 1: <reason>` (or
  `Uncaught exception; …`) with the stack, to stderr.
- It asks running jobs to stop and gives them 5 seconds. They end `failed` with `interrupted`,
  either on their own or marked so when the 5 seconds are up, and each sends one `job.problem`.
  A job marked so keeps that end if its run still finishes later: only its file counts change.
- Notifications get what is left of those 5 seconds. When jobs had to be marked, the 5 seconds are
  spent, and notifications get up to 5 seconds more of their own. A job still `running` when the
  worker exits sends its `job.problem` at the next start.
- It then stops rcd and closes the database. Cards it leaves mounted are cleaned up at the next
  start.
- The whole shutdown is cut off after 15 seconds. The worker exits with code 1, the container exits,
  and Docker's restart policy starts it again.
- A failure during any shutdown, a crash one or a `docker stop`, exits with code 1 at once.
- The worker handles crashes only once it has started. A crash during start-up ends it at once,
  without these steps.

## Card readers and polling

### Polling

- Devices are polled every `general.poll_interval_s` seconds (1 to 30, default 3).
- The sources are the instances in the settings' `sources` list. A new install on a Linux server gets one
  `block` (Card reader) and one `ptp` (Camera), both on; on a Linux desktop the card reader is one `volumes` ([below](#a-linux-desktops-cards)) and the camera the same `ptp`; on Windows one `volumes` (Card reader,
  [below](#card-readers-on-windows)) and one `wpd` (Camera, shown as Camera (USB), [below](#cameras-over-usb-on-windows)), both on; on macOS none. A Network camera is added by hand on any system. Only a new install is seeded by platform: the sources an existing install stored are never
  changed. A settings change is applied from the next poll; an
  instance whose type and settings did not change keeps its source, so a card on it is not pulled.
  `AIM_FAKE_DEVICES` and `AIM_PTP` replace the list, as they always did. `AIM_DROP_DIR` adds a drop
  folder beside it.
- An instance whose type is unknown (a drop-in that failed to load), whose settings fail its type's
  schema, or that cannot be started is left out and raises one `system.error` ("Source <name>
  (<type>): <problem>"). One whose poll fails raises one `system.error` for the streak, keeps the
  cards it showed, and never stops the other sources. A poll that fails after AIM's own program
  files have gone (an AppImage closed under it, as Game Mode does) is written to the log only.
- A volume id belongs to one connected card. A card whose id another one already has, from the same
  or from another instance, is held and its row says so; across instances the row names the other
  instance.
- Settings has a Sources section (after Import behaviour) for the list. To add a source, pick its
  type under the list (the built-in ones and any drop-in in `/config/plugins`, see
  [plugins.md](plugins.md#sources)), press Add source, fill in its form and Save. To stop watching
  one without losing its settings, switch it off with its Enabled box; Remove deletes the instance.
  With none enabled the section warns "No source is enabled: AIM will detect nothing."
  A source switched off or removed while a job reads its card fails that job with
  `Device removed`, as a pulled card does. A stored drop folder whose `dir` overlaps a folder
  exporter's root is refused at save, at its folder field.
- On Linux a poll asks the card readers (`lsblk`) and then the cameras (`gphoto2`), and handles what it
  found only once both have answered. (Windows has its own card reader, [below](#card-readers-on-windows); its poll asks Windows about drive letters.)
- Card readers are therefore held up by the camera calls a poll makes: `gphoto2 --auto-detect` on
  every poll, and `--summary` for a newly seen camera. Each may take up to 30 seconds.
- A camera that does not answer `--summary` is asked again 30 seconds after its last try ended,
  not on every poll. A camera that always runs into the 30-second limit is tried about once a
  minute, and each try holds the card readers up to 30 seconds.
- A camera whose `--summary` is busy is asked on every poll.
- A camera whose file listing was busy is not asked again for 30 seconds. While its listing stays
  busy, the wait grows to 60, 120 and then 300 seconds, and stays at 300. A listing that works, or
    a re-plug, starts it over at 30 seconds. The wait also starts again at 30 seconds once the camera's last busy listing is
  more than ten minutes old.
- Opening a newly found card and checking it for camera folders run outside the poll, one card at a time per
  source.
- A camera's open (`--summary`, up to 30 seconds) and its file listing (`--list-files`, up to
  5 minutes) hold up neither the card readers nor later polls.
- A card queued behind a slow card from the same source shows `detected` until its own check
  starts.
- A card plugged back in while the job of its previous plug is still running (a camera whose uploads continue after you unplug
  it) reads "Waiting for the previous job" and starts its automatic import when that job ends; it no longer ends in an error.
  The worker also looks again at every poll, so a missed end-of-job event never strands it.

### Card commands

- Every system command for cards on Linux has a time limit: `lsblk` 5 s, `blkid` 10 s, `blockdev` 10 s,
  `mount` 30 s, `umount` 30 s. A command that runs out of time fails only that step.
- When `lsblk` does not report a card's filesystem type or UUID, AIM falls back to `blkid -p`, which probes the device
  itself. The plain `blkid` keeps a cache and can return the previous card's identity for a device name reused
  within two seconds, which would give a card swapped into the same slot the old card's volume id.
- When `blkid` fails for a card, the poll keeps what it last knew about that card, or skips a card it
  has never seen. It is not treated as pulled.
- The log says `blkid failed for <device> (skipped): <reason>` or
  `blkid failed for <device> (kept as <id>): <reason>`, once each time a card starts failing.

### Mounting

- Cards are mounted read-only under `/media/aim/<volume id>`.
- **Supported card filesystems.** AIM mounts FAT (`vfat`), exFAT, NTFS (with the kernel's `ntfs3` driver),
  HFS+, UDF and ISO 9660 cards. An APFS volume reads `APFS is not supported`. ext2/3/4, XFS, btrfs,
  f2fs and anything else read `Unsupported filesystem <type>` on the card row and are never mounted,
  because a journaled Linux filesystem replays its log on mount, which writes to the drive. See
  [Drives and filesystems](#drives-and-filesystems) for HFS+ and APFS.
- **Read-only means read-only.** Before every mount (except for a partition something outside AIM holds, below) AIM runs
  `blockdev --setro` on the partition, then
  `mount -o ro`. If the partition cannot be made read-only the card is not mounted, and its row says
  `Cannot make <device> read-only, so it is not mounted: <reason>`. AIM does not set the flag back after it
  unmounts: the partition stays read-only to the host until it is plugged in again (for a card in a
  reader slot, until the reader is re-plugged). Someone who writes to a card from the host while it is
  still plugged in must re-plug it first.
- **A card something else holds.** If something outside AIM already holds a card's partition (a desktop
  that mounted it, the host's own EFI partition), AIM does not change the partition's read-only flag,
  because the flag belongs to the device and would reach that mount too. It mounts the card `-o ro` and
  logs `<device> is in use outside AIM; mounted read-only without changing the device's read-only flag`
  once per device per run. A partition the other side mounted read-write cannot be shared read-only by
  the kernel, so the card reads `<device> is in use (outside AIM, or an earlier mount is still releasing)
  and cannot be mounted read-only: …`. AIM does not try that card again on the next poll: it is tried
  again when the card is unplugged and plugged in again, when the worker restarts, or when you press Import on it.
- **A short window remains.** Between AIM's in-use check and `blockdev --setro` there is the time between
  two system calls. If the host mounts the card read-write in that instant, the flag flips under it: the
  host's writes to the card fail until the card is re-plugged, and AIM's own mount then fails as busy.
- **Drives the worker already uses.** A disk, or any partition of a disk, that backs one of the worker's
  own mounts (`/config`, `/import`, `/drop`, a USB-booted system disk) is not a card. AIM skips it and logs
  one line per device, the first time a poll sees it: `skipping /dev/sdX1: it is on a disk behind /import,
  a mount of the worker itself (not a card)`. Mounts under `/media/aim` are AIM's own cards and do not
  count. The skip covers every partition of the disk, and a loop image the same way.
- **Needs util-linux 2.37.** The worker asks `lsblk` for its `MOUNTPOINTS` column to tell its own disks from
  cards. The shipped image has 2.38.1. An `lsblk` that lacks the column (util-linux 2.34) is asked for
  `MOUNTPOINT`, which lists one mount per device, so the skip still works for a drive whose first mount is
  the worker's. Without either column the worker logs `lsblk lists no mount points …` once and treats every
  device as a card, as before: the drive behind `/import` or `/config` then shows up as a card. `lsblk` runs
  with `LC_ALL=C`. A filesystem that has no device number of its own (btrfs subvolumes, NFS, FUSE, overlay,
  virtiofs, 9p) cannot be traced to a disk by `lsblk`, so a mount of one is not attributed.
- At start, AIM lazily unmounts and removes the directories it finds under `/media/aim`. Files there
  are left alone.
- A card pulled while it is being mounted is unmounted again as soon as the mount returns. A job
  waiting on that mount fails with `Device removed`.
- Unmount pressed while AIM is still opening a card releases the card as soon as the open finishes; the row never reads
  "Unmounted" while the card stays mounted.
- A card pulled while the job still reads it fails the job with `Device removed`. The worker notices a pull at its next poll
  (`general.poll_interval_s`, 3 seconds by default); until then a job in its transform phase keeps working on the missing folder, so its
  log can show `Transform … failed for …` warnings before the job fails. Nothing that had already landed is lost. The job stops
  reading a card once no file it has left reads it: every file it still exports comes from a copy an earlier exporter made, no
  later instance still reads a sidecar beside the original, and the finish phase (the checksums a later import compares against)
  has read the files it needs; a camera once its downloads end. A pull after that lets the job finish as
  usual. If the drop folder is gone when the After import step runs, the step takes nothing: the files stay, the job log says so
  with one line, and the job is not failed.
- Once a card's unmount starts, AIM reads nothing more from it. The card shows "Safe to remove" only
  after the unmount has finished. A Windows card reader's card reads "Ejected — safe to remove" only after Windows has ejected the
  volume ([below](#unmount-and-eject-on-windows)).
- A camera has nothing to unmount. It shows "Safe to remove", and sends `card.removable`, after every
  job that did not fail, whatever Unmount when done says.

### A Linux desktop's cards

On a Linux desktop (`AIM_DESKTOP=1`, the AppImage) the Card reader is the `volumes` source, which reads the volumes the desktop already has (`lsblk`) and mounts the ones it has not (udisks). There is no `/media/aim` mount, no `blockdev --setro`, no `mount` and no privileged container: the user's own session does it. The rules, as a person sees them, are in [deploy.md](deploy.md#card-readers-on-a-linux-desktop); the points that matter for an operator:

- **Read-only is udisks' `--options ro`**, and only that: `udisksctl mount --block-device <node> --options ro --no-user-interaction` (30 s bound). `blockdev --setro` (above) is the image's way. A card the desktop mounted is read as it was mounted: AIM cannot make it read-only, and it never writes to it ([AIM never writes to a card](#aim-never-writes-to-a-card)).
- **Which volumes.** Removable by transport, hot-plug or the removable flag, and a built-in `mmcblk*` slot only with FAT or exFAT; only FAT, exFAT, NTFS, `ntfs3`, HFS+, UDF and ISO 9660, so an ext4 stick or games card is never offered; never a disk that holds `/`, a swap, `/boot`, `/usr`, `/var` or `/home`, an encrypted volume, or a disk that holds a folder AIM writes. A card not offered for a reason that does not change (encrypted, a file system outside the list, a mount AIM cannot list) is logged once.
- **Unmount** is the unmount of that one file system, whoever mounted it, never a power-off (other slots of a reader stay): `udisksctl unmount --block-device <node> --no-user-interaction` (10 s bound). When the app ends it unmounts only what it mounted. The slot is read again first, from what the system says is mounted and not from what AIM can read: a gone card, or the same card with nothing mounted, answers ejected and nothing is run; the same card mounted is unmounted, also where AIM cannot read the mount just now, and the answer of the unmount is shown (a busy card is refused with the "Another program is using this card" words below); another card, or a disk AIM no longer offers, is refused with "The card in this slot has changed. Check it, then press Unmount again." and an answer that cannot be got (`lsblk` fails or lists no mount points) is "AIM could not check the card in this slot. Try again in a moment.", with nothing run. An ejected card stays listed and is not offered again until it is pulled or changed.
- **When it cannot**: busy (`Another program is using this card, so AIM could not mount it. Close what is using it, then try again.`), refused by the desktop (`The desktop did not allow AIM to mount this card, and AIM never shows a password dialog. Open the card in your file manager and AIM will read it there.`), no disk service (`AIM cannot reach the desktop's disk service (udisks), so it cannot mount this card. Open it in your file manager and AIM will read it there.`), no `udisksctl` (`This system has no udisksctl, so AIM cannot mount this card. Open it in your file manager and AIM will read it there.`), a slow answer (`The desktop's disk service did not answer in time. Try again in a moment.`) and a card mounted where AIM cannot read it (`AIM mounted this card but cannot read it where the desktop put it. Open the card in your file manager, or eject and plug it in again.`). Without `udisksctl` Settings, Tools reports it missing for the Card reader and only the cards the desktop mounted are read; an `lsblk` older than util-linux 2.37 has no mount column, and AIM then offers no card and says so in the log.
- **Cameras** on a Linux desktop use the app's own `gphoto2`; the desktop's file manager may hold a camera, and AIM asks it to let go first ([Camera busy or locked](#camera-busy-or-locked) and [deploy.md](deploy.md#cameras-on-linux)).


### Card readers on Windows

On Windows the source type `volumes`, shown as **Card reader**, takes the place of `block`, and the Camera (USB) source of `ptp`; `block` and `ptp` are registered on Linux only. It
mounts nothing: Windows has already put the card under a drive letter, and AIM reads it in place, as it reads a drop folder. The type has no
settings of its own. AIM writes nothing to a card ([AIM never writes to a card](#aim-never-writes-to-a-card)); the card's folders `System Volume Information`,
`$RECYCLE.BIN` and `RECYCLER` are not read.

- **Which install gets it.** A new Windows install has one Card reader and one Camera (USB), both on (a new Linux install keeps `block` and `ptp`, macOS gets none). An install that
  already stores its sources keeps them. The first run of 1.18.0 on Windows stored a `block` and a `ptp`; Windows has neither type, so after the
  upgrade each raises one alert, `Source "Card reader" (block): unknown source type "block"` and the same for `ptp`. Remove both under
  Settings, Sources, and add a Card reader. That install also keeps `Unmount when done` on (only a new install starts with it off), so once a Card reader is added every finished card is ejected by itself: turn it off under Settings, Import behaviour, if you want to press Unmount yourself.
- **What counts as a card.** A drive that has media in it and is a removable drive, or sits on a USB, SD or MMC bus (a USB hard disk counts, and so does a
  reader slot that Windows reports as a fixed disk on one of those buses). Never a network, RAM or optical drive, a drive whose type AIM could not read,
  or an empty reader slot: Windows keeps a slot's drive letter while it is empty, and AIM notices the card at the first poll after it goes in. A reader
  that reports itself as a fixed disk on another bus (some laptops' internal SD readers) is not a card either.
- **A disk AIM uses is never a card.** The Windows system drive is not offered, nor is any drive that holds the config folder, an allowed root
  (`AIM_ALLOWED_ROOTS`, else the import folder; with any folder allowed, `AIM_ALLOWED_ROOTS=*`, which would otherwise make every drive AIM's own and no card could be offered, the import folder alone, `AIM_IMPORT_ROOT` or the per-user default), the drop folder (`AIM_DROP_DIR`), or a path on that drive in the settings of an enabled destination or
  an enabled source (a Folder destination's root, a drop source's folder). A disk with your library on it is therefore never read as a card, and AIM
  never imports a library from itself. The poll reads these settings every time: adding such a root on the drive of a card that is listed drops the card
  at the next poll, as if it had been pulled, and a job running on it fails with `Device removed`. The log says once for each card, `volumes: E:\ is not
  offered as a card: it holds <what>`. The comparison is by the drive letter as it is typed (`E:\…` or `E:/…`, any case): a UNC root, a relative path or a
  `\\?\` spelling is not compared, and a drive that is a `subst` of a folder, a junction or a folder mount point is not followed.
- **The poll.** Each poll asks Windows for the root of every drive letter, `A:` to `Z:`, all at once and each within 5 seconds. A letter with no volume,
  or an empty slot, fails the question and is no card. A volume answers with a number that is the low 32 bits of its serial (what `stat` gives for the drive root); only when a
  letter's number differs from the last poll's does AIM ask Windows for the details (drive type, bus, file system, label, size), so a quiet poll costs 26 file-system questions and no helper traffic.
  A letter that does not answer in time (a network drive that is down) is not asked again until its first question has returned. An empty optical drive is stat'ed like any letter before AIM knows its type; it is never a card, and a slow one can still make the line below. That is left as it is (since `1.19.25`): an empty drive's stat fails and the helper is not asked, so there is nothing to remember, and the helper has no cheaper question for the type. For that poll a card
  already identified there stays listed and nothing new is admitted: a drive that is slow is not a card that is gone. The log says once, in a line that begins `volumes: E:\ did
  not answer a stat in time`, and (since `v1.18.4`) only when the NEXT poll finds that letter's question still open: a timer that fires gives a stat that has already answered one more turn of the event loop, so a loop held for a moment no longer makes the timer win against answers that had arrived.
- **The device helper.** The details come from a second, job-less instance of `aim-helper.exe` ([architecture.md](architecture.md#the-device-helper)). It
  identifies a card; it does not keep one. A new or changed card waits, unlisted, until the helper has answered for it (5 seconds at most, and a try
  that failed is made again at the next poll, with one log line). A card AIM has already identified stays listed while the helper is down or
  restarting, as long as its drive still answers with the same serial, so a helper restart does not fail a running import. With no helper nothing new is
  listed: AIM does not guess a card from the file system alone. If the helper cannot be started, the worker raises one alert, `The Windows helper for
  card readers could not be started (<reason>): card readers are not listed`; if `aim-helper.exe` is missing, the alert is the job helper's
  ([deploy.md](deploy.md#the-windows-helper)). A device helper that dies is started again, unless it was already restarted less than a minute earlier;
  then it stays down until AIM is restarted, with the alert `The Windows helper stopped again within a minute and was not restarted: what it provides is not
  available.` A restart that itself fails raises `The Windows helper stopped and could not be restarted (<reason>): what it provides is not available.` and leaves it
  down too. Each successful restart raises `The Windows helper stopped and was restarted.` The device helper's death does not end AIM (only the job helper's
  does).
- **What a card is called.** Its id is the volume serial written as Linux writes it: `XXXX-XXXX` for a FAT or exFAT volume, the 16 hex digits of the 64-bit
  serial for NTFS (read without administrator rights, as far as measured: on fixed NTFS disks; a card whose 64-bit serial cannot be read uses the 32-bit
  one). The same FAT, exFAT or NTFS card therefore has the same id and the same history on a Linux AIM and a Windows one, except an NTFS card whose
  64-bit serial could not be read, which imports again on the other system. A volume with no serial is identified by its label and size, as on Linux, but
  the two systems measure the size differently, so that card imports again on the other system; two cards with one id are held, the second saying
  `Another connected card has the same ID`. The row shows the volume label, a model that is the bus (`USB drive`, `SD card`, `MMC card`, or `Removable
  drive`), the file system and the size. Only camera folders applies as on Linux: a card without any reads `No camera folders`, and Import ▾ imports it whole.
- **When a card is left out.** A volume whose answer AIM cannot read, or whose serial does not end in the number Windows gives for the drive root (the
  low 32 bits of the serial are that number on the fixed NTFS disks it was measured on; a removable FAT, exFAT or NTFS card has not been checked, [testing.md](testing.md#the-desktop-app)), is not offered. The log says so once, `volumes: E:\ was not understood (…)` or `the serial of
  E:\ does not match its stat; it is not offered as a card until the next change`, and the letter is asked again when its serial changes.

### Unmount and eject on Windows

**Unmount** on a Card reader's card closes AIM's session, so that AIM reads nothing more from the card, and then asks Windows, through the device
helper, to eject that one volume. It never asks for the device behind it, so the other cards of a multi-slot reader stay. Before it opens the volume
to eject it, the helper refuses the system drive, a network, RAM, optical or unknown drive, and a fixed disk that is not on a USB, SD or MMC bus or
whose bus it cannot read (to read a fixed disk's bus it opens the volume for a question only, with no access to its data). Otherwise it opens the
volume for the eject, locks it (retrying for 2 seconds), and only if the lock worked it dismounts it, allows its removal and ejects the media; no data
is read or written through that handle. It then waits up to 3 seconds
for the drive to have no media or no letter. Those two are the outcomes that count as ejected: the letter is gone (a USB stick) or it is still there with
nothing in it (a reader slot). Just before the request AIM asks the slot once more, within 2 seconds, and sends nothing unless it still holds the card
the row shows; the whole eject has one budget of 11 seconds, and the device manager gives up on a source that has not answered in 15.

- **Ejected.** The row reads `Ejected — safe to remove` and loses its buttons: it starts no job, an Import or a Retry of one of its jobs answers 409 `This
  card was ejected` (a Retry says `Card not connected`), and Unmount answers `This card was ejected`. The row stays although the volume has left the poll,
  and a poll that lists nothing, or fails, keeps it. It goes when a poll lists any volume at its drive letter (the same card or another put in: a new
  plug, a new row), or the same card id under another letter, or 24 hours after the eject. It is kept in memory only, so a restart of AIM forgets it, and
  a source that is switched off meanwhile leaves it until the 24 hours pass, but one whose source INSTANCE has been removed from the settings goes at the next poll (compared by instance id: a rebuilt entry of the same id keeps it). While it stays, Delete card on the Cards page answers `Unplug it first`.
- **Refused.** The card keeps its state, the row shows the reason, nothing is marked safe, and the command still answers 204 (a refusal is not an error);
  press Unmount again once it is dealt with. The reasons, as the row reads them:

  | The row says | Why |
  | --- | --- |
  | `Windows could not eject this card: another program is using it` | The volume could not be locked within 2 seconds: a program has a file open on it (a File Explorer window sitting in the card, for one). Also what an eject that threw reads |
  | `Windows did not finish ejecting this card in time. Try again in a moment.` | The eject did not answer within its 15 second deadline: Windows may still be at it, so this is not "in use" (a late answer is still ignored and never marks the card safe) |
  | `The last eject of this card has not answered yet. Try again in a moment.` | Only on a card the AUTOMATIC eject after a job was refused for the stall below: written to the row. A second Unmount you press answers 409 with this text instead (see "Under way") |
  | `Windows did not let AIM eject this card. Eject it in Windows before removing it.` | Windows refused to open the volume for the eject, which the account AIM runs as may not be allowed ([testing.md](testing.md#the-desktop-app)) |
  | `AIM does not eject this drive. Eject it in Windows before removing it.` | The helper's refusal list above: a drive that is not a card, or a fixed disk on a bus AIM does not trust |
  | `Windows could not eject this card. Eject it in Windows before removing it.` | The dismount or the eject call failed, Windows would not open the volume for a reason other than a refusal, or the eject was accepted and the volume still had media after 3 seconds |
  | `Windows did not answer the eject. Eject it in Windows before removing it.` | The helper took too long, died, or could not be asked, the slot did not answer AIM's own question within 2 seconds, or too little of the 11 seconds was left to ask the helper (nothing is sent then) |
  | `Windows still shows this drive. Eject it in Windows before removing it.` | The helper said the drive is gone but AIM's own question still finds it |
  | `The card in this slot has changed. Check it, then press Unmount again.` | The slot holds another card, or the same one listed again, since the row was made; nothing is sent |
  | `The Windows helper is not running, so AIM cannot eject this card now. Eject it in Windows before removing it.` | The device helper is down, restarting, or lacks the eject command |
  | `AIM no longer lists this card. Eject it in Windows before removing it.` | The card's id matches no volume, or two |

  AIM never says `Unmounted` or `safe to remove` for a Card reader's card it did not eject: Windows keeps the volume mounted until Windows ejects it, so
  when AIM cannot confirm an eject it says so and leaves the card as it was. The text the user then follows is Windows' own: File Explorer's Eject, or
  the tray's Safely Remove Hardware.
- **Under way.** While an eject runs the card is busy (the window is always closed again, also when the source is swapped for one that cannot eject in the middle of an Unmount, and the session close inside an Unmount is bounded by the same 15 seconds: a card that will not release answers 409 `The card could not be released in time. Try again in a moment.` and nothing is ejected; the release after a job is bounded the same way): a second Unmount, an Import and a Retry of its jobs answer 409 `Unmount in progress`, and a second Unmount of a card whose first eject missed its 15 second deadline and has not settled answers 409 `The last eject of this card has not answered yet. Try again in a moment.` (two ejects never overlap; the block lasts until the first call settles, at most 30 seconds, and not past the card's unplug), no
  session is opened on it, a poll cannot drop it, and only the first Unmount decides the row. A listing that was begun before the eject answered is
  ignored, so a card AIM has just ejected does not come back as a new plug. An Unmount of a card still being checked answers 409 `Card is still being
  detected`.
- **Unmount when done** is off by default on a new Windows install, so nothing ejects by itself and a finished card reads `Imported`, not `Safe to
  remove`, until Unmount ejects it. An install that exists keeps its value; `AIM_UNMOUNT_WHEN_DONE` seeds a new one and wins over the platform's default.
  With it on, a job that did not fail (success, partial or cancelled) closes the session and ejects the card the same way: ejected, the row reads `Ejected
  — safe to remove` and `card.removable` is sent; refused, the card stays `Imported` with the reason added to the job's message, and no notification says
  it is safe. A job that finishes while an earlier eject of that card has not answered (the stalled block above) leaves the card `done` with `The last eject of this card has not answered yet. Try again in a moment.` appended and sends no `card.removable`.

### AIM never writes to a card

AIM reads a card and never writes to it. For every source but a drop folder nothing is created, renamed, deleted, locked or touched under a card's
root: no file or folder, no temp or lock file, no change of a modified or change time or of an attribute, and nothing left behind, in an import that succeeds, one that fails
halfway, one that is cancelled, an Unmount, and the second plug that reads the files again after a clock change. The card's own files are read through
`materialize` or in place, and AIM's work happens in its own work folder and the destinations. (On Windows the eject opens the volume with write access
only to lock it; no data goes through that handle, [above](#unmount-and-eject-on-windows).)

- **The one exception** is a drop folder: its After import step can move or delete a file whose bytes landed at every destination that keeps a copy
  ([After import](#after-import-move-or-delete)). A drop folder is a folder other tools fill, not a card.
- **A stored After import on any other source is ignored.** A card reader, a camera, an rclone remote, an upload, a fake card and a plugin source have no step.
  If a `move` or `delete` is stored on such a card's rules (written by hand, or kept from an older document), the job still runs and succeeds, the files stay
  on the card, the stored rules are left as they are, and the job log says once, `This card's stored after-import rule (delete) is ignored: only a drop
  folder can move or delete its files after an import, so the files stay on the card`. Saving such a rule through the API is refused (`After import applies to
  drop folder cards only`). A plugin source gets no step even if its object has the step's methods ([plugins.md](plugins.md#sources)).
- **Three folders are skipped.** `System Volume Information`, `$RECYCLE.BIN` and `RECYCLER` (in any letter case) at the top of a card are treated as hidden
  files: on every platform and for every source, a card reader, a camera listing, an rclone remote or an upload alike, and never read. Where the scan lists them (a card or camera read whole, because Only camera folders is off or it has no camera folder; an upload; a drop folder that is not in continuous mode) their files get a row, `ignored` / `hidden`, and are never read; on a card or camera read for its camera folders, and in a drop folder in continuous mode, they get no row at all. (For a drop folder "the top" is the top of each card's folder; a top-level folder of the drop folder with such a name is a card of its own.) Only the first segment of a path counts: a folder of that name deeper down (`DCIM/RECYCLER`), or a longer name that starts with
  one (`RECYCLER copy`), is read. A file at the top level named `RECYCLER` is skipped too. Files already imported from such a folder stay in the history.
- **What AIM cannot prevent.** Windows itself may write to a card it mounts (a `System Volume Information` folder, for instance), and any program can. The
  card's write-protect switch is the only guarantee in hardware.
- **Reading may touch an access time.** The promise and its test cover content, size, mode, modified time, change time and each folder's listing; a file system that records the time a file was last read may update that time when AIM reads the file, which AIM does not count as a write.
- **How it is tested.** A test hashes and timestamps a card's whole tree before and after each kind of job, for three sources: the fake card, the Windows card reader (the real lister over a pretend drive and helper) and the Linux card reader (`block`, its mount commands stubbed) ([architecture.md](architecture.md#invariants)).

### The Cards page

- Cards lists every card AIM has seen, with its counts, whether or not it is plugged in. A card's file count is the number of
  distinct files AIM has recorded for it, including files that only some of the enabled destinations have received so far. A file counts once by its
  path, size and checksum, so a file that AIM recognised by its content after a clock change ([below](#a-cards-history-across-clock-and-time-zone-changes)),
  which the index holds under two times, is one file; a record with no checksum is told apart by its time. Forget history and Delete card count the
  same way, except that they leave out a file only some of the destinations have received. On a database made before 1.18.1 a card whose index holds two records of one path, size and checksum now shows one file less for each;
  nothing is deleted or imported differently. Each row has a nickname (the
  card's name in the Jobs list and the rest of the app while the card exists), its rules (the per-card overrides of the
  settings), an Ignored box (AIM then leaves the card alone) and two red buttons, Forget history and
  Delete card. Each takes an inline confirmation; none opens a dialog.
- Under a card's row, **History** lists its latest 20 imports (date, status, files, size), each linking to the job, and a link to all of
  them on the Jobs page filtered to the card.
- A card that has not been plugged in on this machine yet (its record came from a settings file) reads "Not seen on this machine yet"
  where the last-seen time goes. At its first plug-in its first-seen time is set, and it counts as a known card: "Ask on new card" does not hold it.
- A card's rules are what it overrides of the settings: see [A card's rules](#a-cards-rules).
- Delete card, Forget history and Clear thumbnails (Settings, Account and storage) wait up to 30 seconds for the import service
  (other calls to it wait 10).
- Forget history drops the card's record of what it imported, so the next import takes every file again. It keeps the
  card, its nickname and rules. What it means for each source is under [Cameras](#cameras-ptpmtp),
  [Browser uploads](#browser-uploads) and [Drop folder](#drop-folder).
- Delete card removes the card itself: its row with the nickname and rules, a drop folder's stored fingerprint and the
  history that Forget history would drop. The copies AIM made are not touched, and neither are the card's jobs and
  notifications: they stay in the Jobs list, labelled with the card's id where they used the card's name, and a Retry of
  one of them answers "Card not connected" until the card is plugged in again. The confirmation says so.
- Delete card is refused with a message, and nothing is changed, while an import of the card is queued or running
  ("Import in progress"), while the card is plugged in or listed by its source in any state, `done` and `error`
  included ("Unplug it first"; an ejected card still counts as listed until its row goes), and for a drop folder while its folder is there ("Remove or disable its folder first").
  Pull the card, remove the folder or turn its drop source off, wait a poll and delete it then. An upload card is present
  only while its upload runs, so it can be deleted between uploads.
- A card that is plugged in again after the delete starts fresh: a new row with no nickname, no rules and an empty
  history, so its files import in full. A browser that uploads under the same card id gets the same fresh card with its
  next upload.
- Over the API this is `DELETE /api/volumes/{id}`; it answers `200 {"deleted": {"files": n}}`, `n` the number of files on
  the card's index, or 404 for an unknown card.

### A card's history across clock and time-zone changes

AIM knows a file on a card by the card, the file's path, its size and its modified time. A FAT or exFAT card stores that time as local
time with no zone, and the computer that reads it turns it into a real time with the zone offset it has at that moment. So the same file can
show a modified time one hour later after a daylight-saving change, or eight hours earlier on a computer set to another zone. This happens
on Windows at each clock change, and between a Linux AIM (which reads the stamps as UTC while its zone is unset, as in the image) and a Windows
one that read the same card. Without a rule the whole card would look new and import again.

AIM therefore checks a file by its content when its time alone no longer matches. For a file that is not in the card's history under its
own time, AIM looks for a file it imported from the same card with the same path and the same size whose time differs by a whole number of
quarter-hours, 26 hours at most in either direction. If there is one, AIM reads the file from the card, computes its checksum (xxh128) and
compares it with the checksum that import recorded. Only equal bytes make the file "already imported"; AIM then also remembers the new time,
so the next plug matches by time as usual and reads nothing.

- Size and time alone never decide: a camera that re-uses a file name for a fixed-size RAW would otherwise lose a new picture. A file whose
  bytes differ is imported as new, as before.
- Only a file that an earlier import actually imported counts. A file that was merged into another, found already at the destination or
  skipped as a duplicate is not a record that its own bytes were imported, so a shifted copy of one of those is imported again, as before.
- Any doubt means "new": an earlier import that recorded no checksum (some exporters report none), earlier entries that disagree about
  the bytes, a file that cannot be read, a time that moved by something other than whole quarter-hours or by more than 26 hours.
- The reads cost time, once per file: a card of large clips whose times all moved is read in full once. The job log says so in one line,
  `N files recognised by content after a clock or time-zone change` (`1 file recognised ...` for one), and nothing is copied again. A recognised file is remembered under its new
  time, so later plugs match it by time and read nothing. A file that was read and did not match is imported, and is then known by its
  own time too; if that import did not finish, the checksum AIM computed stays in memory (for that path, size and time) until the worker
  restarts, so another job in the same run does not read it again, and the first job after a restart does. The cache keeps at most 50,000
  checksums, the oldest going first.
- The rule only decides that a file is already imported. It never moves, deletes or changes anything on the card. On a drop folder with
  **After import** set to move or delete, such a file leaves the folder only under the same condition as any other already-imported file:
  its bytes are found at every destination that keeps them.
- It applies to every source that AIM reads in place (a card reader, a fake card, a drop folder) on every platform. A camera over PTP and
  a browser upload do not use it.

### A card's rules

Open **Rules** under a card's row on the Cards page. A rule overrides one global setting for that card. A field left on
`inherits` (or blank) follows Settings, and a form with nothing set stores no rules. A card with rules carries a `rules` tag, on
Cards and on the Dashboard. A job's **Settings used** shows the rules it ran with.

| Rule | In the form | What it does |
| --- | --- | --- |
| `exporters` | Exporters | **Use the global list** (ticked by default) stores no list: the card runs every enabled destination, and the boxes show that (every enabled one ticked, greyed, not editable). Untick it and the boxes become the card's own list, starting from the enabled ones; a save stores exactly the ticked destinations, in pipeline order. An empty own list is kept: the card is not imported and waits with `No exporters enabled`, and the form says so. A disabled destination is listed as `(disabled)`: a rule that names one is kept for when it is enabled again. |
| `transforms` | Transforms | The same for transforms, with the same **Use the global list** switch; an empty own list runs no transform on the card. The section shows only when transforms exist, or when the card's rules already hold a list. |
| `exporter_overrides` | Per-exporter overrides | One setting for a destination of these types, with the global value as the placeholder: **Folder template** for a Folder or a Media server, **Album template** for Immich and Immich (CLI), **Path** for rclone. Nothing else of a destination (a root, an address, a key) is a card's to change: `Override "<key>" is not allowed for exporter "<id>"`. A drop-in destination type offers none. A template that cannot render is refused as it is in Settings. |
| `auto_import` | Auto-import | `on` or `off` for this card. Off, the card waits (`Auto-import is off`) until you press Import ▾. |
| `require_dcim` | Only camera folders | `on` or `off` for this card. Off is how every import of a Tascam recorder's takes in `MUSIC`, or of a stick with none of the known camera folders, reads the whole card (see [Audio recorders](#audio-recorders)); for one import, **Import ▾** on its Dashboard row does the same. |
| `extensions` | Extensions | The comma-separated list of file types for this card, instead of Settings'. It is not updated when the default list grows, and has no hint about it. |
| `clock_offset` | Clock offset | `+1h`, `-30m` or `+90s` (a sign, up to three digits, then `h`, `m` or `s`). It moves the capture date AIM works out for every file of the card, for a camera whose clock is wrong: the dated folders, and the capture time the destinations get, follow. The copied files are not changed. |
| `after_import` | After import | A drop folder's card only; see [After import: move or delete](#after-import-move-or-delete). |

- With **Ask on new card** on (Settings, Import behaviour), a card AIM has never seen waits with `New card: set rules or import`.
  Its Dashboard row offers **Import ▾** (import with the defaults) and a **Set rules first** link to Cards. Saving the rules
  starts the import if they allow it.
- A rule that names a destination or transform since deleted shows in the form as `removed on save`, and the card is
  flagged `rules invalid` with `Exporter "<id>" no longer exists`; the card imports to the destinations of its list that
  remain, and waits with `No exporters enabled` when none does. A save drops the dead names.
- A card judged "No camera folders" is left alone by auto-import, and its Dashboard row offers **Import ▾**: each manual Import
  of it runs with **Only camera folders** off for that job (the job log says `Camera-folders rule off for this manual import`),
  and a Retry of that job reads the card the same way. Turning the rule off in the card's rules makes every import, automatic
  ones included, read the whole card.

## Destination layout

The Folder, Media server and rclone destinations name every copy from two templates, set under Settings, Pipeline, in
the instance's **Folder layout** box. The **Preview** under it lays six sample files out with your settings as you type;
a template that cannot render is refused at Save with the reason under the field. A card can swap in a template of its
own (see [A card's rules](#a-cards-rules)). Immich's **Album template** uses the same tokens and filters.

- **Folder template** is the folders above the file, separated by `/`: `{YYYY}/{YYYY}-{MM}-{DD}`. A level that renders
  empty (`{camera}` for a file with no camera model) is left out, so the other levels move up; `{camera|default:Unknown}`
  gives it a name instead. Empty gives no folders at all.
- **Filename template** is the file's name, `{filename}` by default (the name it has on the card). It must contain
  `{filename}`, `{stem}` or `{seq}`, else Save says `Filename template must contain {filename}, {stem} or {seq}`.
  `{stem}_{seq}.{ext}` gives `DSC04512_0001.ARW`. A name stays one name: a `/` in it is dropped, not a folder.
- **Preset** fills in the folder template. Edit the template by hand and the preset reads **Custom**.

| Preset | Folder template | A photo taken 2026-10-23 with an X-T4, card `Card A`, imported 2026-10-25 |
| --- | --- | --- |
| Flat | empty | `DSC04512.ARW` in the root |
| Year / Month | `{YYYY}/{MM}` | `2026/10/` |
| Year / Month name | `{YYYY}/{MM} {MMMM}` | `2026/10 October/` |
| Month-Year | `{MM}-{YY}` | `10-26/` |
| Year / Date (the default) | `{YYYY}/{YYYY}-{MM}-{DD}` | `2026/2026-10-23/` |
| Year / Month / Day | `{YYYY}/{MM}/{DD}` | `2026/10/23/` |
| Camera / Year / Month | `{camera}/{YYYY}/{MM}` | `X-T4/2026/10/` |
| Card / Date | `{card}/{date}` | `Card A/2026-10-23/` |
| Import batch | `{import_date} {card}` | `2026-10-25 Card A/` |
| Card mirror | `{import_date} {card}/{card_path}` | `2026-10-25 Card A/DCIM/100MSDCF/`; see [the card mirror](#the-card-mirror-a-cards-whole-tree) |
| Custom | your own | |

### Tokens

A token is a name in braces. The Settings page lists them as buttons that insert one at the cursor.

| Group | Tokens |
| --- | --- |
| Date, from the capture date (see [Dates](#dates-in-a-layout)) | `{YYYY}` 2026, `{YY}` 26, `{MM}` 10 (two digits), `{M}` 10 (3 for March), `{MMM}` Oct, `{MMMM}` October, `{DD}` 23, `{D}` 23 (3 for the 3rd), `{ddd}` Fri, `{dddd}` Friday, `{HH}` 14, `{mm}` 30, `{ss}` 12 (hours, minutes and seconds), `{date}` 2026-10-23, `{week}` 43 (the ISO week, two digits), `{quarter}` Q4 |
| Import, the job's start in `TZ` | `{import_date}` 2026-10-25, `{import_YYYY}`, `{import_MM}`, `{import_DD}` |
| Source | `{camera}` the camera model from the file's EXIF (empty when it has none), `{make}` the maker (empty likewise), `{card}` the card's nickname, else its label, else its id, `{label}` the filesystem label (empty when it has none), `{job}` the job number |
| File | `{filename}` `DSC04512.ARW`, `{stem}` `DSC04512`, `{ext}` `ARW` as the card spells it, `{EXT}` upper case, `{kind}` `photos`, `videos` or `audio`, `{seq}` the file's place in the job, four digits (`0001`), `{variant}` empty for an original and `proxy`, `mp4` and so on for a file a transform made (see [Transforms](#transforms)), `{card_path}` the file's folder on the card, each of its folders a level of its own |

- There is no `{mtime}` token. A name that is not on the list is refused: `Unknown token {mtime}`.
- A date token in the **Filename template** never fails: a file with no capture date uses its modified time there.
- **Filters** go after a pipe, one per token: `{camera|slug}`. `lower` and `upper` change the case; `slug` lower-cases and turns
  every run of anything but `a` to `z` and `0` to `9` into one `-`, trimming the dashes at the ends (`iPhone 15 Pro`
  becomes `iphone-15-pro`; a letter outside ASCII becomes a dash); `default:text` gives `text` when the value is empty. On
  `{card_path}` a filter applies to each folder in turn, and `default` to the whole path. Another filter name is refused:
  `Unknown filter "x"`.
- **`{{` and `}}`** write a literal `{` and `}`. A lone brace is refused: `Unbalanced or malformed token near "…"`.

### Making the names safe

Every rendered level and the file name are made safe as one path segment. AIM drops `/`, `\`, `:`, `<`, `>`, `"`, `|`,
`?`, `*` and control characters, cuts what is left at 240 bytes of UTF-8 (never in the middle of a character), strips
spaces at the start and dots and spaces at the end, and writes `_` for a name with nothing left (`.` and `..` included).
A segment that Windows reserves gets a `_` in front on every platform, because a Windows machine may read the share: `CON`, `PRN`, `AUX`, `NUL`,
`CONIN$`, `CONOUT$`, `COM0` to `COM9`, `LPT0` to `LPT9` and `COM¹` to `COM³`, `LPT¹` to `LPT³`, in any case, alone or followed by extensions
(`AUX.JPG` is copied as `_AUX.JPG`, `nul.tar.gz` as `_nul.tar.gz`; spaces before the first dot count as part of the name, so `CON .txt` becomes `_CON .txt`).
A name that ends in a dot or a space loses it first (`IMG. ` becomes `IMG`, `CON.` becomes `_CON`), and the 240-byte limit still holds, so a very long
reserved name loses one byte at its end. `CONSOLE`, `COM10` and `a.CON` are ordinary names. A path that would leave the root is refused. Within one job two files never get one name; the second takes `_1` (see
[Destinations](#destinations)).

### Dates in a layout

- The **capture date** is the first of the file's EXIF `DateTimeOriginal`, `CreateDate` and `MediaCreateDate` that is a date
  and time, as the camera wrote it, plus the card's **Clock offset** (see [A card's rules](#a-cards-rules)). A QuickTime
  video, and an m4a, store it in UTC; AIM shows it in `TZ`. A file with no capture date uses its modified time, in
  `TZ`.
- **Date source** picks the date the date tokens use. `capture` (the default) is the capture date, else the modified
  time. `mtime` is always the modified time. `import` is the job's start.
- **No usable date** means no capture date and a modified time before 1990, such as a camera whose clock was never set.
  Under `capture`, such a file goes into the **Unknown date folder** (`Unsorted` by default) instead of the folder
  template, when that template holds a date token. A template with no date token (`{camera}/{card}`) is laid out as written.
  Under `mtime` a 1970 file lands under 1970.
- A **suspicious date** is a capture date before 2001, or none. The file imports where its date puts it, and the job is
  flagged: `N of M files have a suspicious or missing capture date` in the job log, the job's message (`1 file has a suspicious date`, `3 files have suspicious dates`),
  shown in amber on the job page. The flag asks you to check the camera's clock.

### The options beside the templates

| Setting (key) | What it does |
| --- | --- |
| Photos, videos and audio in separate folders (`split_kind`) | Adds `Photos/`, `Videos/` or `Audio/` after the folder template. |
| RAW subfolder (`raw_subfolder`) | A RAW file (`dng cr2 cr3 nef arw raf orf rw2 gpr iiq 3fr fff pef nrw srw rwl x3f`) goes into this subfolder, after the kind folder. A JPEG of the same shot stays beside the others. Empty keeps them together. |
| Copy sidecar files (`sidecars`) | A clip's sidecars (an `.xmp`, a voice memo, a camera's proxy) go beside it. See [Pro cameras](#pro-cameras-sidecars-and-proxies). |
| Lowercase extensions (`lowercase_ext`) | Writes `.arw` for `.ARW`. |
| Date source (`date_source`) | `capture`, `mtime` or `import`, above. |
| Unknown date folder (`unknown_date_folder`) | The folder for a file with no usable date, `Unsorted`. |

The Card mirror preset copies the card's tree whole: `split_kind`, `raw_subfolder` and the videos and audio roots do not apply to it.
The rclone destination has a **Path** under its remote where the Folder has a root, and the Media server has the Folder's options except
`write_manifest`, `asc_mhl` and `copy_all_files`.

## Destinations

These apply to the folder exporter. rclone's rules are under [rclone](#copies).

- No address in Settings may carry a user name and password (`https://user:pass@host`): ntfy, Gotify, the webhook
  notifier, Apprise, Immich, Immich (CLI), the media servers and the Webhook (job manifest) exporter refuse it at the field,
  because Node's `fetch` rejects such an address and repeats it, password included, in the error that is stored and
  shown. Put the login in the token or API-key field, or in the reverse proxy's own header. API keys and tokens are
  trimmed and must be one line. An address stored with a login before 1.17 fails its instance with the same
  refusal; edit it in Settings.
- The Folder exporter's `root`, the Media server's, and the `videos_root` and `audio_root` of both must not be AIM's
  config folder (`AIM_CONFIG_DIR`, `/config` in the image) or a folder inside it: that folder holds the database, the
  settings and the scripts. Settings refuses such a root at its field with `Must not be inside AIM's config folder
  (AIM_CONFIG_DIR), which holds the database, the settings and the scripts`. A destination stored under it earlier stays
  in the settings but fails at job start, in the health check and in Test with that message until its root is moved.
  `AIM_ALLOWED_ROOTS` is not required of these roots.

- `collision` decides what happens when a different file already has the name:
  `suffix` (the default) copies to `_1`, `_2` and so on before the extension; `skip` fails the file
  with `A different file already has this name (collision: skip)` and leaves it retryable;
  `overwrite` replaces the file.
- A name that already holds the same file is not copied again, and the result is `skipped`. Same
  means the same size and, unless `verify` is `off`, the same XXH3-128 hash. A match on size alone
  never sends the exporters after it to that file: they read the card's.
- A name that another export in the worker has claimed, this job's earlier files included, always
  takes `_n`, whatever `collision` says. Within one job a different file at a path that an earlier file or an earlier
  Folder instance of the job placed takes `_n` too, under every `collision` rule, `skip` included: when two Folder
  destinations of one card share a root, the second's file takes the next free `_n`, and `overwrite` only replaces files that
  were there before the job. A claim lasts until the job has ended, its After import step included, not until one
  destination has finished: another import running at the same time never overwrites the names this one has written, through
  the same path spelling and whatever `collision` says; a folder reached through a symbolic link, and a name
  written in another Unicode form (accented letters composed or decomposed), are the same destination. Its file of the same name gets the next free `_n`, and its sidecar of the same name is not
  copied (a P2 audio channel takes `_n`). Once the first import has finished, `overwrite` replaces as usual.
- A file from a [drop folder](#after-import-move-or-delete) card whose "After import" is `move` or
  `delete` is not copied when the drop folder and the destination folder are on one device, this is
  the first Folder instance to make a local copy of it, no other enabled destination of the card takes the file's kind
  (photo, video or audio), one that only records the job (Manifest, Webhook, Script) included, whether or not the job runs
  it (an Import to some destinations does not make the Folder the only one), and the file has no derived files still to
  export (a proxy, a preview or a converted copy made by a transform), and no settings repair has dropped a destination: the Folder is the
  file's only destination and nothing more of the file is owed. While a settings repair has dropped a destination, the Folder exporter copies a drop
  folder's originals instead of linking them into place, whatever the card's After import says. AIM makes a second
  name for the file (a hard link) in a hidden `.part` beside its final name, checks that the file is
  still the size and time the job read, reads it once to hash it (`verify` and `sha1` work as for a
  copy; `reread` reads it again), sets its modified time, and only then gives it the final name, with the collision rules
  above. Nothing at the destination is touched before the file is
  verified, also under `collision: overwrite`. The clip's name in the drop folder is removed once the
  whole export of the file in this instance has succeeded, and its sidecars' names (which are linked
  and removed the same way) only after that, so a clip that stays keeps its sidecars' names, and a crash or a
  failure at any earlier point leaves the original where it was. A clip with a card sidecar that this destination is set to copy but
  did not (the copy failed, its name at the destination is held by another file, or a metadata transform's sidecar took the name) keeps its drop-folder
  name, and so do all its sidecars: the destination is given a file of its own, as below, and the After import step decides the
  clip and its sidecars together. If the name has to stay all the same (it cannot be
  removed, or the clip failed for a missing essential file and is kept for a Retry), the destination is given a file of
  its own, so that a later rewrite of the file in the drop folder does not change the copy, once the copy is made and
  checked. That copy is checked against the file the job read; if the file in the drop folder changed meanwhile, the file
  fails (the folder keeps it) and a Retry reads it again. If the copy itself cannot be made (no space, say), the file stays
  `done` and keeps sharing its bytes with the name in the drop folder, and the job log warns; a Retry that finds the destination still sharing its bytes
  with the drop name turns it into a copy of its own first (the copy is checked against the file the job read; if the drop file
  changed meanwhile, the file fails). The sharing lasts for as long as the drop name stays: the After import step removes it only once the
  file's bytes are recorded as copied at every destination, and keeps it otherwise. The name is removed only while it is still
  the file the job read: if the drop file was rewritten in place between the link and the removal (the same file with another size
  or time), the name stays, the job log warns and the file fails ("… changed in the drop folder while it was being exported").
  If it was rewritten, the destination name AIM linked for this job is removed (the bytes stay under the drop name), so a Retry
  lands a verified copy. A Retry of that file reports it missing from the card, because the file in the folder is another file
  now; the folder's next scan imports the new one. On a file system that reports no inode, a name whose size or time moved fails
  the file the same way. A rewrite that keeps the size and puts the old modified time back is not seen, as with every change check
  in AIM; the destination holds a verified copy before the name is removed. The result is
  `done` at the destination, and the instances after this one copy from there. Everything else copies as before:
  `keep`, a card that is no drop folder, a file another destination also takes, a second Folder instance, a file that
  changed since the job read it, and any destination where the link is refused (another device or a
  bind mount, a file system without hard links, a read-only or protected folder). A file whose row has derived files is
  copied, never linked, and its name stays for the After import step, which takes it once everything of the file has
  landed. A Retry of a derived file that failed therefore finds the original on the card.
- Finding a free `_n` reads every existing candidate of the same size in full, unless `verify` is
  `off`. Uncompressed RAW files of one camera are often all the same size, so a folder holding many
  `_n` copies of one name makes each new copy read them all first.
- Destination paths that differ only in case (`IMG_0001.JPG` and `IMG_0001.jpg`, or `DCIM/` and `dcim/` folders) count as one path within a job on every system,
  because the destination may ignore case (an exFAT or NTFS drive, an SMB share): the second file gets `_1`, whatever
  `collision` says. The same holds for rclone.
- Against a file that was already at the destination before the job, AIM compares names case-sensitively on Linux. A
  destination that ignores case treats `DSC_0001.JPG` and `dsc_0001.jpg` as one file there: a different file whose name
  differs only in case gets `_1` under `suffix` and fails under `skip`, and under `overwrite` it replaces the earlier one.
- `videos_root` and `audio_root` (both optional) send videos and audio to a root of their own. With no
  `audio_root`, audio goes under `root`, in an `Audio/` folder when `split_kind` is on. Each root is
  checked, swept and tested like `root`.
- `create_root` (default on) creates a missing root.
- `min_free_gb` (shown as **Refuse below (GB free)**, default 0) is a floor checked when a job starts: a root with less free space
  than this, or than the job's own size, refuses the job for that destination with a `system.error`; the other destinations
  still run. It is not a warning; the low-disk alert is separate (a fixed 5 GiB on the instance's `root`, at most once an hour per instance). 0 checks the job size
  only.
- `require_mountpoint` (default off) refuses a root that is not itself a mountpoint, with
  `Root is not a mountpoint: <root>`. A folder below a mountpoint does not pass.
- The status strip's `mounted` is looser: it is true when the root or any folder above it is a
  mountpoint. `/import/photos` under a mounted `/import` shows `mounted`, and fails
  `require_mountpoint`.
- In the container, a bind-mounted root such as `/import` is a mountpoint whether or not the host
  has its share mounted behind it.
- To catch a share the host failed to mount, turn `require_mountpoint` on: the exporter then refuses with
  `Root is not a mountpoint: <root>` at job start, and the health check (every minute) raises `Destination not mounted: <root> is not a
  mountpoint`, at most once an hour per root, without waiting for a job. Pointing `root` at a folder that exists only on the share with `create_root` off also
  works (`Root does not exist: <root>`), but raises no alert until a job runs.

### Roots on Windows

A root is read in the notation it is typed in, on any platform, and the same rules hold for the Folder, Media server, Manifest and Restic roots.

- **Notations.** `/photos`, a drive letter (`D:\Photos` or `D:/Photos`) or a network share (`\\nas\share\photos`). The layout preview shows its paths
  in the notation you typed. A drive root is `D:\`; a share needs a host and a share name. A drive without a separator (`D:photos`), `\photos`, a
  share with no name (`\\nas`) and a device path (`\\?\…`, `\\.\…`) are refused with `Root must be an absolute path`. A UNC root needs backslashes:
  `//nas/share` stays a Linux path.
- **One root, however it is spelled.** On Windows roots are compared without regard to case, with `/` read as `\` and no trailing separator, so
  `d:/Photos/` and `D:\Photos` are one root: in the folder picker, in the checks of the transforms' path options and of the Manifest and Restic
  roots, in the exporters' destination claims (two instances that write to one root claim one set of names), in the start-up `.part` sweep (a
  root is swept once), and in the low-disk alert. A root in a case-sensitive folder on Windows is not supported: two such roots would read as one.
- **Typed, not browsed.** `AIM_ALLOWED_ROOTS` is separated by `;` on Windows, `:` elsewhere. AIM does not browse the network: type a UNC root in the
  field; the picker lists its folders once the root is under an allowed root, and a share root is the top of what it browses. The picker says
  "not a mountpoint" only for a Linux worker.
- **Require mountpoint.** On Windows a root passes `require_mountpoint` when it is on a drive other than the system drive (`%SystemDrive%`, `C:`
  when unset) or on a UNC share (`\\host\share\…`). A root on the system drive fails with `Root is not a mountpoint: <root>`. This check does not
  ask the disk whether the drive exists: the export's own error says so. Its purpose is unchanged, to catch a missing external disk before
  writing to the system disk.
- **Is the drive there now.** The start-up `.part` sweep and the status strip's `mounted` ask more: on Windows the root's drive (or the share's
  root) must answer within 5 seconds. An unplugged drive, an empty reader slot or a share that is down reads "not mounted", raises the
  "Destination not mounted" alert for a root with `require_mountpoint`, and its root is not counted as swept (its partial copies wait for the next
  start that finds it). A root on the system drive reads as not mounted, as a folder on the container's own disk does.

### Destination fields

Every field of the three built-in copy destinations, with its default. The Webhook, Script, Manifest, Media server and Restic
destinations have their own sections.

**Folder** (`folder`; the Media server has the same fields except `write_manifest`, `asc_mhl` and `copy_all_files`)

| Field | Default | What it does |
| --- | --- | --- |
| `root`, `videos_root`, `audio_root` | `/import`, none, none | Where files land; the last two send videos and audio elsewhere (above). |
| `create_root` | on | Creates a missing root (above). |
| `require_mountpoint` | off | Refuses a root that is not a mountpoint (above). |
| `min_free_gb` | 0 | **Refuse below (GB free)**: a floor checked at job start (above). |
| `collision` | `suffix` | What happens when a different file has the name (above). |
| `verify` | `stream` | `off` copies without a check and treats a file of the same size as the same file. `stream` hashes (XXH3-128) while it copies. `reread` also reads the copy back and compares. A destination of the same name is judged by size and hash. |
| `write_manifest` | off | Keeps a `.aim-manifest.xxh128` in each folder a file lands in: one line per file, the hash, two spaces, the name, the layout `xxhsum` writes. A file replaced under `collision: overwrite` has its line replaced. |
| `asc_mhl` | off | An ASC MHL history; see [ASC MHL manifests](#asc-mhl-manifests). |
| `copy_all_files` | off | Every file of the card, not only the media; see [the card mirror](#the-card-mirror-a-cards-whole-tree). |
| the layout | | `preset`, `folder_template`, `filename_template`, `split_kind`, `raw_subfolder`, `sidecars`, `lowercase_ext`, `date_source`, `unknown_date_folder`; see [Destination layout](#destination-layout). |

**rclone** (`rclone`)

| Field | Default | What it does |
| --- | --- | --- |
| `remote` | | The remote's name, picked from the list AIM reads out of `rclone.conf` (see [Remotes](#remotes)). |
| `path` | empty | The folder under the remote that the layout starts in, as rclone reads `remote:path` (`photos/inbox`). Empty is the remote's default folder, `/` is its root, a leading `/` matters, and trailing slashes are ignored. |
| `transfers` | 4 | How many files copy at once, 1 to 32. |
| `checksum` | on | rclone checks each copy against the remote's checksum when the remote has one, and the result counts as verified. Off skips the check (`--ignore-checksum`); a remote with no checksums is never verified. |
| `bwlimit`, `extra_flags` | none | Shared by every rclone instance; see [`extra_flags`](#extra_flags) and [`bwlimit`](#bwlimit). |
| the layout | | As for the Folder, less the folder-only fields. |

**Immich** (`immich`, and `immich-cli`, which takes the same fields)

| Field | Default | What it does |
| --- | --- | --- |
| `url`, `api_key` | | The server's root and an API key (see [API keys](#api-keys)). The key is a secret and never reaches the browser. |
| `album_template` | empty | An album per file, in the layout's tokens (`{date}`); empty puts files in no album (see [Albums](#albums)). |
| `concurrency` | 4 | How many files are read and uploaded at once, 1 to 16 (the CLI's `--concurrency`). |
| `visibility` | `timeline` | Where an uploaded asset shows in Immich: `timeline`, or `archive` to keep it out of the timeline (the CLI's `--visibility`). |

### ASC MHL manifests

`asc_mhl` (default off) makes a Folder instance keep an [ASC MHL](https://www.ascmitc.org/) history of
what it copied, the proof of copy that post-production and insurers ask for. It turns `verify` on (an
`off` is read as `stream`), and the layout editor shows it as the checkbox "ASC MHL manifests".

- After each job the instance appends one generation to `<root>/ascmhl/`: a file named
  `NNNN_<folder>_<UTC timestamp>.mhl` (`0001_2026-11-07 Card A_2026-11-07_115536Z.mhl`) and the chain file
  `ascmhl_chain.xml` beside it, which lists every generation with its C4 ID. `<root>` is the
  card's own folder under the [Card mirror](#the-card-mirror-a-cards-whole-tree)
  (`<root>/2026-11-07 Card A`), else the instance's root (the videos or audio root of a file that
  goes there). A layout that puts a date above `{card_path}` has no one folder for a card, so its
  history sits in the root.
- A generation lists the files this job put in the destination and verified: each clip, each
  support file and every sidecar the instance copied, with its path relative to `<root>`, its size,
  its modified time and its `xxh128`, as the file is on disk. An optional sidecar is copied without
  verification, so its `xxh128` is the destination's own hash, taken when the generation is written.
  A file the instance found already in place (a retry) is listed too. The creator info names AIM,
  its version, the host name and the job (`AIM job 42`).
- A file that failed is left out, and the job log says so: `ASC MHL: DCIM/A.ARW is left out of the
  generation: checksum mismatch`. So is a file whose name XML cannot hold (a control character,
  U+FFFE, U+FFFF) and a file whose size, modified time (outside the years 0000 to 9999) or hash the
  writer refuses, each left out with its own log line: the rest is still recorded. When every file
  failed, no generation is written and the log warns. A cancelled job writes none, and a cancel
  stops the reading of the files for the generation within a few files; while it reads, the job's
  current file shows `ASC MHL: <file>`. A generation that cannot be written is a warning in the job
  log and never fails the job.
- To check a destination with the reference tool (`pip install ascmhl`), run
  `ascmhl-debug verify <root>`. In release 1.2 `verify` is on that second command; `ascmhl` has
  `create`, `diff`, `info` and `flatten`. It hashes every file under `<root>` and reports a changed
  or missing file, and any file no generation lists as a new file.
- AIM's `.aim-manifest.xxh128` (the `write_manifest` option) is named in each generation's ignore
  list, so the two options can be on together. Nothing else of AIM's lands in the tree.
- The tool counts every file under `<root>`, not only the ones AIM wrote. Turn the option on for a
  destination from its first import, and keep other programs' files out of it; the Card mirror,
  which has a folder per card, makes this easy. A file replaced later (`collision: overwrite`, or by
  hand) no longer matches the generation that recorded it.
- A retry that finds a file already in place lists it again in its own generation, as `original`;
  the reference tool accepts that. Two instances or jobs that write into one root add their
  generations one at a time.

## Transforms

A transform runs before the exporters and turns a file into another file. AIM ships transforms as
built-ins, each off until you add an instance under Settings > Transforms. Settings shows one
ordered pipeline: the transforms in the order you list them, then the exporters. A later transform
takes what an earlier one made.

- **Applies to.** Each instance has an "Applies to" filter (Photos, Videos, Audio and an optional
  list of extensions). A new instance applies to photos and videos, so tick only Videos for the video
  transform; it ignores a photo that reaches it anyway.
- **Keep the original.** On by default: the original goes on to the exporters beside the new file. Turn
  it off and the new file replaces the original for the exporters (the card is never touched either
  way).
- **Where the new file lands.** A derived file keeps its source's name and capture time and gets a
  variant: `proxy`, `mp4` and so on. The folder and rclone layouts render it as `{variant}`, so
  `{YYYY}/{date}/{variant|default:originals}/{filename}` puts originals and proxies in separate
  folders. The job's Files tab and CSV list each variant on its clip's row, and its results are
  stored as `<variant>:<location>`.
- **The best source of a shot.** The files of one shot (a camera's RAW and its JPEG, the same folder and name) are one picture, and
  the RAW carries the most metadata: the lens, the position, the maker's notes. AIM treats the RAW as the best source of its
  shot, else the first file by name. Three places use it. A merge (HDR, panorama, focus stack) copies its metadata from the best
  source of its first shot, so a Nikon or Olympus bracket (`.NEF`, `.ORF`: the JPEG sorts first) carries the RAW's tags as a
  Sony or Canon one does, while the pixels stay the JPEGs'. The metadata stamp gives a JPEG its RAW's tags (below). A timelapse
  takes the camera from the best source of its first frame (below). A drop-in transform can read the other originals of the
  file's shot as `ctx.sameShot` (see plugins.md). Copied tags never include the embedded previews or the RAW's pixel sizes.
- **Failures are per file.** A file a transform cannot handle is reported in the job log, the
  original still goes on to the exporters, and the job ends `partial`.
- **Progress and cancel.** While a job is `transforming`, its bar counts the bytes of the files going
  into the stage, advancing as ffmpeg encodes (a photo converter counts a photo when it is done).
  With several transform instances the bar counts each instance's input once (the files it applies to), so it
  reaches 100 % with the last instance, not the first. Cancelling a job stops ffmpeg or the HEIC decoder's process and removes the
  half-written file.
- **Groups.** A few transforms work on several files at once (the timelapse, the HDR merge, the panorama and the focus stack).
  For those the instance has a "Groups" box in Settings: "Group by" (Consecutive shots, Bracketed shots or One card folder),
  "Largest gap" (seconds), "Fewest files" and "Same camera only". The merged file is exported on the row of the
  group's first file; the other members keep their originals when "Keep the original" is on. With it off, the files the merge
  used are replaced by the merged file: their rows read "skipped, merged" with the merged file's name, and nothing of them is
  exported. A file of the run the transform had no use for (a RAW, a clip) is never replaced: it goes on as it was. A group
  that fails fails all its files, and their originals go on.
  - **Largest gap** follows "Group by", and the field's help and placeholder say which applies. For *Consecutive shots* an
    empty gap is automatic: shots more than a minute apart never join, and each run's gap is 1.5 times its own median
    interval, so a slower pace needs the gap typed in, and a steady burst of ordinary shots still forms a run (enable the
    transform only where it is wanted). For *Bracketed shots* an empty gap is 5 seconds, between shots the camera marks as a
    bracket but does not number; shots the camera numbers follow its numbering. *One card folder* has no gap, and the field is
    hidden. A transform that names its own gap shows it as the placeholder.
  - **Fewest files** counts files: a smaller group dissolves and its files go on as they were. In a bracket group the RAW and
    the JPEG of one shot (the same folder and name) are one shot, and they join or leave a series together, but they count as
    two files, so a three-shot RAW+JPEG bracket is six.
  - **Same camera only** keeps cameras apart. A picture with no make and model that shares its folder and name with a RAW
    that has them (a camera JPEG stripped of its metadata beside its RAW) takes the RAW's camera, so the pair stays one
    shot. A stray picture with no make and model and no RAW of its name counts as a camera of its own and is split from
    the rest; turn the option off to keep it with them.
- The work files live in `/config/work/<job>` and are removed when the job ends. Every derived file of a job sits there until the exports end, so size it for the whole job, not the largest clip. A
  realistic rule: free space on the `/config` volume of at least the sum of the sizes of the files a transform applies to,
  times its factor, plus 1 GiB (the factors: DNG conversion 1, or 1.5 uncompressed and +1 with the original embedded; HEIC to JPEG
  3; video proxy 0.5 and compatible MP4 1; HDR merge and focus stack 1 as JPEG and 4 as TIFF; metadata stamp 0 as sidecars and 1
  as copies; RAW/MPO to JPEG, share copy, panorama and timelapse 1; a drop-in transform 1). A 128 GB AVCHD card through
  "compatible MP4" wants about 130 GB free. When the estimate does not fit in the free space less 1 GiB, the job skips ALL its
  transforms, exports the originals and logs one warning: `Transforms skipped: they need about X, Y free in /config/work/<job id>
  beyond the 1 GiB reserve; the originals are exported. Free space, then Forget history on the card and import again to make
  them`. The job still succeeds; a transform with "Keep the original" off exports the original instead. Free room on the volume (or
  point `/config` at a larger disk), then Forget history on the card and import again to get the derived files: the job
  succeeded, so every file is imported and neither Retry (which offers only files that failed) nor a plain import offers it
  again; the destinations that already hold the originals skip them and the transforms run. Inside it each transform instance has a folder; in that the file's own folders follow,
  then a folder for the source extension, then one for the variant. The extension folder is written as the card spells
  it when it is all upper case (`JPG`, `CR3`, `360`). Any other spelling gets an
  `@` and a mask of its letters' case (`jpg@lll`, `Jpg@ull`), so `IMG_1.JPG` and `IMG_1.jpg` never share a work folder
  on a file system that ignores case, and a file with no extension is `@none`, which no extension can be.
- A folder (or source extension) whose name has a character other than letters, digits, `.`, `_` and `-` is written in the
  work folder as its cleaned name followed by `~` and eight hex digits of the original name (`Zo_~1a2b3c4d`), so two
  folders that differ only in such characters (`Zoë` and `Zoé`) never share a derived file. A name over 240 bytes is cut and
  ends in the same hash, for a file name too. A `%` in a folder or file name is fine: AIM reads such a source through a
  temporary alias beside the work file, and a worker that was killed leaves none behind past its next start. On a `/config`
  whose file system ignores case the work path also tells names apart by case; see
  the Derived files item under [Restic](#restic).

### Video proxy and compatible MP4

One transform type, **Video proxy / compatible MP4**, with two presets. It needs ffmpeg, which is in
the image.

| Setting | Default | What it does |
| --- | --- | --- |
| Preset | Proxy | Proxy: a small copy for scrubbing and editing. Compatible: a full-resolution MP4 of a file browsers will not play. |
| Proxy height | 1080 | Proxy only, at least 240. A clip that is already smaller is never scaled up. |
| Quality | Balanced | Small, balanced or high; see below. |
| LUT | none | A `.cube` file under `AIM_ALLOWED_ROOTS`, applied before scaling, for log footage. |
| Use the camera proxy | on | Proxy only: copy the camera's own proxy instead of encoding one. |
| Hardware encoding | off | `vaapi` or `qsv`; see below. |

**Proxy** (variant `proxy`) is an H.264 and AAC MP4 scaled to the proxy height. It keeps what editing
software relinks on: the file's name (with `.mp4`), its timecode, its frame rate and its audio
channel count (a mono recorder stays mono, a 5.1 clip stays 5.1). A clip with a variable frame rate,
which phones record, gets a constant one at its nominal rate (29.97 and 30 are told apart). Streams an
MP4 cannot carry, such as a GoPro's telemetry track, are left out.

**Names.** The new file keeps the clip's name with `.mp4`. A clip that is already an `.mp4` (a GoPro,
DJI, Sony or phone clip) therefore gets a derived MP4 with the same relative path as its original, and so
does a copied camera proxy. A layout without `{variant}` would put both at one destination, the second
as `_1`: use a template such as `{YYYY}/{date}/{variant|default:originals}/{filename}` so the
proxies get a folder of their own.

**Compatible** (variant `mp4`) is for files browsers will not play: AVCHD `.MTS`, the 3DS's
Motion-JPEG `.AVI`, `.3GP`. It keeps the full resolution and writes a constant frame rate, because a
variable one drifts out of sync in editors. What is already H.264 is repackaged without
re-encoding: 8-bit 4:2:0 H.264 at a constant rate goes into the MP4 as it is, and AAC audio is copied
too. An `.MTS` with AC-3 audio keeps its video untouched and has its audio transcoded to AAC. Anything
else (10-bit or HDR video, a variable rate, Motion-JPEG) is encoded to 8-bit H.264. Interlaced AVCHD can report a nominal
frame rate that differs from its average; AIM then counts it as variable-rate and re-encodes it instead of copying the
video. A compatible MP4 of a clip that is already a compatible MP4 is a copy; apply the instance to the extensions that
need it (`mts`, `avi`, `3gp`, `mkv`).

**Quality.** The numbers are x264's CRF (lower is cleaner), the AAC bitrate is per channel, and
"high" also uses the slower x264 preset.

| Quality | Proxy CRF | Compatible CRF | AAC (stereo) | x264 preset |
| --- | --- | --- | --- | --- |
| Small | 28 | 23 | 96 kbit/s | medium |
| Balanced | 23 | 18 | 128 kbit/s | medium |
| High | 18 | 15 | 192 kbit/s | slow |

**HDR.** HLG, PQ (HDR10) and Dolby Vision clips (a phone's HDR video) are tone-mapped to SDR Rec.709
with ffmpeg's `zscale` and `tonemap` filters, or the copies look washed out. If the image's ffmpeg had
no `zscale`, the clip would be converted with the `colorspace` filter instead (no tone curve, so
highlights clip) and the job log would say so once. With a LUT set, the LUT is the conversion and
nothing is tone-mapped. A Dolby Vision profile 5 clip (no HDR10 or HLG base layer) may not decode
correctly in ffmpeg, so its colours can be wrong.

**RAW video** (`.braw`, `.r3d`, `.crm`, `.nev`, ProRes RAW) cannot be decoded by the image's ffmpeg,
and the makers' decoders are SDKs. Such a clip passes through untouched, with one log line per job;
it is not a failure, and its original goes on to the exporters as usual. The RAW check comes first,
so a RAW clip that has a camera-made proxy passes through too: no proxy is copied for it.

**The camera proxy.** With the proxy preset and Use the camera proxy on, a clip whose card has a
camera-made proxy (a GoPro `.LRV`, a DJI `.LRF`, Sony's `SUB` folder, P2's `PROXY`; see
[Pro cameras](#pro-cameras-sidecars-and-proxies)) gets that file copied as `<name>.mp4` instead of
being encoded. The proxy height, quality and LUT do not apply to it. A proxy that is not on disk is
logged once and the clip is encoded as usual. The compatible preset never uses it.

**Timecode.** A timecode found in the clip (on a stream or the container) is written to the MP4's
timecode track.

**Hardware encoding.** `vaapi` (Intel and AMD GPUs) and `qsv` (Intel Quick Sync) move the encode to
the GPU; decoding and the filters stay in software, so every codec, LUT and HDR clip works. It
needs the render node `/dev/dri/renderD128` inside the container. The shipped compose file maps
`/dev:/dev` under `privileged`, which has it; a hardened container needs `--device /dev/dri` (or
`devices: ["/dev/dri:/dev/dri"]`) and, where it restricts devices by cgroup, the rule `c 226:* rmw`.
When the render node or the encoder is missing, the job falls back to software with one log line
saying why. On Windows and macOS (macOS: same code, not tried on a Mac) the option does nothing: there is no render device there, so the transform always encodes in software and the log line says so
(`Hardware encoding (vaapi) is not available: VAAPI and QSV need a Linux render device, which Windows does not have; encoding in software`, `qsv` in place of `vaapi` for that option), without asking ffmpeg which encoders it has. The setting's text in Settings begins "Linux only".

**LUT.** The file must be a `.cube` under `AIM_ALLOWED_ROOTS` and exist; Settings refuses it
otherwise when you save, and the transform checks again when the job starts. A switched-off transform is saved even
when its LUT file is missing (the name and place are still checked); the check for the file runs when it is switched on.

### HEIC and HEIF to JPEG

One transform type, **HEIC/HEIF to JPEG**, makes a JPEG copy of each phone `.heic` and `.heif` photo and each Canon or
Sony `.hif` still, for software and browsers that cannot open HEVC pictures. It needs no program on any system (since `v1.19.0`): AIM decodes the picture itself, on Linux, in the image and on Windows ([below](#the-decoder-is-built-into-aim)). Before `v1.19.0` Linux used Debian's `heif-convert`, which the image no longer has. Every system needs exiftool, which comes inside AIM.

| Setting | Default | What it does |
| --- | --- | --- |
| JPEG quality | 90 | 1 (smallest) to 100 (cleanest). 90 is visually lossless for a phone photo. |

The copy has the variant `jpeg` and keeps the photo's name with `.jpg` (`IMG_0001.HEIC` gives `IMG_0001.jpg`). Only
`.heic`, `.heif` and `.hif` files are converted, in any letter case; every other file reaches the exporters as it was.
Tick only Photos under "Applies to". Keep the original stays on unless you want the exporters to get the JPEG alone. A card
that holds both `IMG_0001.HEIC` and `IMG_0001.JPG` would put the JPEG copy and the camera's own JPEG at one destination: use a
layout such as `{YYYY}/{date}/{variant|default:originals}/{filename}` so the copies get a folder of their own.

**What the JPEG keeps.** The capture time, the camera make and model, the UTC offset (`OffsetTime*`), the exposure, the GPS
position, the copyright, the XMP and the ICC profile are copied from the HEIC with exiftool, so the date folder, the camera
name and Immich's timeline come out the same as for the original.

**Orientation is applied once.** A phone writes a portrait as a picture plus a rotation property, and also the same turn in
its EXIF data. The decoder applies the property, so the JPEG's pixels are upright, but it leaves the EXIF turn in the
JPEG, and a viewer would turn the picture a second time. AIM sets the JPEG's `Orientation` to 1 after the copy. The HEIF
standard says a viewer takes the rotation from the property and ignores the EXIF turn, so a HEIC with an EXIF turn and no
rotation property (the lane's encoder makes one; phones do not) comes out as a standards-following viewer shows it, unturned.

**10-bit and HDR.** Canon and Sony `.hif` files, and some phones, store 10 bits. A 10-bit file in an ordinary (SDR) colour
description converts like any other: the decoder writes an 8-bit JPEG. A file whose colour description says PQ (HDR10) or
HLG passes through: the original goes on to the exporters, there is no JPEG, and the job log says so once. That is not a
failure.

> Why HDR passes through rather than being tone-mapped (the choice made for HDR, from files made with `heif-enc -b 10` and tagged
> as PQ and HLG in the Linux lane). libheif does not tone-map: the JPEG of a PQ file and of an HLG file hold the very
> same pixels (the Linux lane still shows that with the built-in decoder), so neither transfer curve is applied, and the picture would look flat and dull as an 8-bit JPEG. Nothing
> else in the image can do the job: ffmpeg cannot open HEIC, and sharp cannot decode HEVC. A copy that looks wrong is worse than
> none, and the original is always kept. When the image gains a decoder that can tone-map, HDR files can be converted and
> this paragraph changes.

**A file with several images** (a collection, not a Live Photo) gets one JPEG, of the primary image; the job log says so.

**Failures** are per file, like every transform's: the decoder refusing the file (its reason is in the job log, in libheif's own words where it has them) fails that file, the
original still goes on and the job ends `partial`. The new JPEG is removed when anything goes wrong, and Cancel stops
the decoder's process.

**Thumbnails** are not changed by this transform: the Thumbnails section still says a HEVC HEIC may show a plain tile.
Making the thumbnailer use the built-in decoder is a possible later change.

#### The decoder is built into AIM

There is no libheif program on any system, so AIM decodes the picture itself with libheif 1.23.5 compiled to WebAssembly (the npm package `libheif-js`, LGPL-3.0, which ships inside AIM and in the image; nothing to install and no program for Settings, Tools to ask for). The built image proves it before a release is tagged: its start check makes the decoder's process decode a small picture ([deploy.md](deploy.md#what-the-release-does-before-it-tags)). The decoder runs in a process of its own, AIM's own Node, for each file, so a Cancel or the time limit ends it outright and the memory goes back. Everything above holds: the JPEG's name, quality and metadata (exiftool copies them from the HEIC, as on Linux), the orientation applied once, HDR files passed through, one JPEG of a
file with several images. What is particular to it:

- **Limits.** A picture of more than 64 megapixels, a file of more than 256 MiB, or a decode that takes longer than 180 seconds is not converted: that file fails the transform with the reason in the job log, the original is imported as always, and the job ends `partial`, as for any transform failure. A 61 MP file fits and a 102 MP one is refused.
- **Strict.** A file that is cut short (a card pulled in the middle of a copy) or whose tiles cannot be read is refused with libheif's own message, and the original still imports. libheif's default would hide an unreadable tile and write a picture with a green-filled part, with no error: the decoder is told not to. A file
  damaged inside its picture data without being cut short decodes with visible damage, as it did with `heif-convert`; neither setting detects that.
- **Colour.** The pixels follow the file's colour matrix and range. No wide-gamut conversion is made: the ICC profile is copied to the JPEG by exiftool, carried and not applied, as on Linux. Alpha is dropped, not blended. A picture coded with AV1 and named `.heic` is refused (libheif-js has no AV1 decoder).
- **10-bit** files are converted. The evidence is the Linux lane, which judges this decoder (the same WebAssembly on every system) on a real 10-bit file made by `heif-enc` against the known picture it was made from (the mean difference measured 1.12 of 255, the worst quarter 1.0); nothing has proved the picture on Windows, because no encoder available to the Windows tests makes a 10-bit HEIF. If you see a wrong tone from a 10-bit `.hif`, that is a finding to report.
- **Speed (measured once, `v1.19.0`).** The built-in decoder replaced `heif-convert` on Linux, so both were timed on the same files, with the Linux lane's image (Debian bookworm, `heif-convert` 1.15.1 against `libheif-js` 1.23.5 in a Node child), on a Windows 11 PC's Docker Desktop (a WSL2 machine that showed 12 cores): the whole transform, the HDR check by exiftool and the decode and the metadata copy, averaged over three runs, took 0.88 s with the tool and 1.80 s with the built-in decoder for a 4032 x 3024 single picture (2.04 times), 0.13 s against 0.36 s for a 2048 x 1536 picture of 12 tiles (2.78 times), 0.07 s against 0.21 s for a 320 x 240 picture (2.99 times) and 0.06 s against 0.23 s for a 10-bit 320 x 240 picture (3.56 times, the worst). On a photo-sized picture the whole transform takes two to three times as long, 0.2 to 0.9 s a picture more; on a tiny picture the ratio is large and the difference is a fixed cost of about 0.15 to 0.2 s per picture, the start of the decoder's process and the compiling of the WebAssembly, which a job of many pictures pays for each. The first run of a file was the slowest. This is one machine on one afternoon: **the box AIM runs on, a Raspberry Pi or an NAS, was not measured**, and its own hardware will give other absolute numbers.
- **Time and memory.** On a Windows 11 PC a 12 MP picture decoded in about 2 s (290 MB at the peak), a 48 MP one in about 7 s (870 MB) and a 100 MP one, which the cap refuses, in 13 s (1.7 GB), about 17 bytes of memory per pixel while a file decodes. A job converts one file at a time, and up to `max_concurrent_jobs` jobs run together (1 to 4, 2 by default), so up to that many decodes can be under way at once: about 2.2 GB with the default and 4.4 GB with four jobs of 64 MP pictures, on top of the
  worker's own memory.
- **What was tested.** The decoder is tested on small pictures made with the Windows HEIF encoder (a flat picture, rotated and mirrored ones, a 12-tile grid, a file with two images, one with an ICC profile and EXIF), judged against the known source picture in the test runs on both systems; it has not been run on a real phone's file on Windows. Do put one through (below).

#### A finding about the old Linux tool

Until `v1.19.0` the image used Debian's `heif-convert` (libheif 1.15.1), which was measured converting a HEIC **grid** (a picture stored as tiles, as phones store large ones) whose colour matrix is not BT.601 and whose colour description is on the grid item only: it converts as if the matrix were BT.601. Measured on the test picture: its saturated colours came out 20 to 30 of 255 off, and the whole picture 12 of 255 on average. That greys are right and skin and sky come out about 5 off, foliage about 12, is worked out from the matrix, not measured. The built-in decoder reads the same file right, measured against the known source picture, and Windows' own decoder (the one its photo apps use) shows the same wrong colours as `heif-convert` for such a file. The file was made by the Windows HEIF encoder, with the colour description added to the grid item by the test, and it is not established that any real phone or camera writes this shape. That is why Linux takes the built-in decoder too, and the image no longer has the tool.

**What to check on your own files.** The lane proves all of this on files `heif-enc` makes and on the small files above. Real phone and camera files
differ, so put one HEIC from your phone and one 10-bit `.HIF` from your Canon or Sony body through the transform: the JPEG
should open upright, show the right date and camera, and a `.hif` tagged HDR should be left alone. A visible shift of colour against the phone's own gallery is a finding. The folder
`test/fixtures/media/` holds a README that says where to put them for the lane's test to run them.

### RAW and MPO to JPEG

One transform type, **RAW/MPO to JPEG**, hands on the JPEG a camera already holds. It is not a RAW decoder: it does not
develop the sensor data, so there is no white balance, lens correction or noise reduction of yours in the result. A RAW file
carries the camera's own rendering as an embedded JPEG, and an `.mpo` (a 3D photo from a Nintendo 3DS or a Fujifilm W3) is two
JPEGs in one file. The transform needs only exiftool and sharp, which the image already has.

| Setting | Default | What it does |
| --- | --- | --- |
| Smallest preview, long edge in pixels | 1600 | A RAW whose largest embedded preview is shorter than this passes through as it is. |
| Keep both eyes of a 3D photo | off | An `.mpo` gives its left eye as a JPEG; with this on, its right eye is added as a second file. |

**A RAW** (any of the RAW types AIM imports: `dng cr2 cr3 nef arw raf orf rw2 gpr iiq 3fr fff pef nrw srw rwl x3f`) gives one
JPEG with the variant `jpeg`, named `<name>.jpg`. AIM lists the JPEGs the file embeds (`JpgFromRaw`, `PreviewImage`,
`OtherImage`, `ThumbnailImage`) with their sizes in bytes, takes the largest one that decodes (bytes decide, not pixels;
equal sizes go by that order of tags), and measures it. The
thumbnailer reads the same embedded images. The capture time, camera make and model, exposure, GPS position, copyright and
XMP are copied from the RAW with exiftool, so the date folder, the camera name and Immich's timeline come out the same as for
the original; the RAW's embedded images are not copied into the JPEG.

**Orientation.** The RAW's `Orientation` tag says how the camera was held, and AIM applies it to the pixels of the preview
and sets the JPEG's `Orientation` to 1, so the picture is upright in every viewer. Only when the RAW has no `Orientation`
does AIM use the one the preview carries itself, if it has one; when both have one, the RAW's wins. Cameras differ in whether
the embedded preview is stored turned already, which no test here can tell, so the first portrait shot from each body is a
check to make by hand. A preview that needs no turn is copied byte for byte; one that needs turning or mirroring is encoded again once,
at JPEG quality 95, keeping its colour profile.

**A preview too small is not used.** When the largest embedded preview is shorter than the setting on its long edge, or the
file embeds no JPEG at all, the RAW passes through: the original goes on to the exporters, there is no JPEG, and the job log
says so once, naming the camera. That is not a failure. Lower the setting to take whatever preview a camera embeds.

What exiftool reports for these makers (a guide, not a guarantee: bodies and firmware differ, and `Smallest preview` is the
guard):

| Maker | RAW types | Usually embedded |
| --- | --- | --- |
| Sony | `ARW` | `PreviewImage` of 1616x1080 on most bodies (full size on some); a `ThumbnailImage`. |
| Canon | `CR2`, `CR3` | `JpgFromRaw` or `PreviewImage`, full size on most bodies. |
| Nikon | `NEF` | `JpgFromRaw`, full size on most bodies; a smaller `PreviewImage`. |
| Fujifilm | `RAF` | `PreviewImage` of about 1920 px or full size. |
| Olympus, OM System | `ORF` | `PreviewImage` of about 1600 px. |
| Panasonic | `RW2` | `JpgFromRaw`. |
| Pentax | `PEF`, `DNG` | `JpgFromRaw`. |
| Leica, Hasselblad, Phase One | `DNG`, `3FR`, `IIQ` | Varies by body and firmware. |

With the default of 1600, a Sony 1616x1080 preview is used (its long edge is 1616) and an Olympus 1600 px one just passes. If
you want full-size pictures from a body that embeds only a screen-size preview, develop the RAW in your own software; this
transform will not.

**A 3D photo** (`.mpo`) is found by reading the JPEG segments of the file, not the index that the MPO format keeps, which
cameras write inconsistently. The left eye is the first image, copied exactly as it lies in the file with its own EXIF
(variant `jpeg`, `<name>.jpg`). With **Keep both eyes** on, the second image is added as variant `jpeg-right`, named
`<name>.right.jpg`, with the left eye's metadata copied onto it. The first image still carries the camera's index of the two
images, which means nothing in a file of its own; viewers ignore it. A file with one image gives the left eye only, with one
line in the job log. The preview-size setting does not apply to an MPO.

**Naming and layout.** A JPEG made from `DSC00001.ARW` is `DSC00001.jpg`, and a JPEG made from `IMG_0001.DNG` is
`IMG_0001.jpg`. A card that holds both `DSC00001.ARW` and a camera JPEG named `DSC00001.JPG` (RAW+JPEG) would put the two
JPEGs at one destination: use a layout such as `{YYYY}/{date}/{variant|default:originals}/{filename}`, and tick only Photos
under "Applies to". Keep the original stays on unless you want the exporters to get the JPEG alone.

**Failures** are per file, like every transform's: a RAW exiftool cannot open fails that file, the original still goes on and
the job ends `partial`; the new JPEG is removed when anything goes wrong.

**What to check on your own files.** The tests prove the transform on a DNG built with a large `PreviewImage` and on an MPO
built from bytes, not on a real body's file. Put one RAW from each camera you own, and a 3D photo if you take them, through the
transform: the JPEG should open upright, show the right date and camera, and be as large as the table says. The folder
`test/fixtures/media/` holds a README that says where to put them for the test that runs them.

### Share copy

One transform type, **Share copy**, makes a smaller JPEG of each photo to send to other people: upright, in sRGB, at most
2048 px on the long side, and without the place it was taken. It uses sharp (which also runs on Windows) and exiftool, both
already in the image. Its result has the variant `share`, named `<name>.jpg`; the original is never touched.

| Setting | Default | What it does |
| --- | --- | --- |
| Long edge in pixels | 2048 | The longer side of the copy (at least 320); the other side follows. A picture already smaller is not enlarged. |
| JPEG quality | 85 | From 1 (smallest) to 100 (cleanest). |
| Remove the location | on | Leaves the place out of the metadata that is kept. |
| Remove all metadata | off | Off keeps the capture time, camera and copyright; on keeps nothing but the sRGB colour profile. |

**The picture.** The orientation tag is applied to the pixels, so a portrait photo is upright in every viewer. Colours are
converted to sRGB from the file's own profile (a Display P3 photo from a phone looks the same, not washed out) and an sRGB
profile is embedded. A transparent PNG is put on white.

**Metadata.** With **Remove all metadata** off, exiftool copies everything from the source except the colour profile, the
embedded thumbnail and preview and the stale pixel size: this keeps the capture time and its `OffsetTime`, the camera make and
model, the lens and exposure, `Artist`, the copyright and the keywords and XMP. `Orientation` is set to 1 and `ColorSpace` to
sRGB. With **Remove location** on, these are also left out: the GPS tags (`GPS*`, EXIF's position, altitude and direction, and
XMP's copy of them), the city, state or province, country and country code (IPTC and XMP), the IPTC sub-location and content
location (`ContentLocationName`, `ContentLocationCode`), XMP's `Location*` and its `LocationShown*`/`LocationCreated*`
structures, and **the whole maker note**. Cameras keep private data there, and some record the place in it (Panasonic Lumix
bodies write the city, state, country and landmark, and some phones and drones write a position), in a form the other exclusions
cannot reach. The kept set above lives in the standard EXIF and is not affected; what is lost is the maker's own settings
(focus points, picture style, lens details some makers keep there). Turn **Remove location** off and the maker note is copied
as it is. **Free text is copied as written:** `ImageDescription`, `UserComment`, XMP `Description` and an IPTC caption can name
a place in words, and AIM cannot tell; use **Remove all metadata** when you cannot be sure what the text says. With
**Remove all metadata** on, no EXIF, XMP or IPTC is written at all; the colour profile is the only thing left, and
**Remove location** has nothing to do.

**What it takes.** JPEG, PNG, WebP, TIFF and AVIF, decided by what is in the file, not by its name. Everything else passes
through: the original goes on to the exporters, there is no copy, and the job log says so once. That covers HEIC/HEIF, RAW
(including DNG) and MPO files, a file sharp cannot decode, and a file over 1 GiB. None is a failure. A file that cannot be
read at all, or a copy that cannot be written (a full disk), fails that file only. An animated WebP or AVIF gives its first
frame as a still picture.

**Order.** The transforms run in the order you list them, and a later one takes what an earlier one made. Put the share copy
**after** the HEIC/HEIF and the RAW/MPO transforms and it also takes their JPEGs (a derived `.jpg` is a photo like any other), so one pipeline gives a share
copy of an iPhone shot and of a RAW. Placed before them, it sees only the originals and passes those files through.

**Location and the metadata stamp.** A share copy whose place was removed (the default, or with "Remove all metadata") is never
geotagged by the metadata stamp's GPX folder, whichever of the two runs first: the stamp skips a copy marked as
location-removed, also with "Let a track replace the camera’s position" on. Turn off "Remove location" and "Remove all metadata" on the
share copy if you want the track to place it.

**Naming and layout.** A share copy of `IMG_0001.JPG` is again `IMG_0001.jpg`, with the same name as the original, so a layout
such as `{YYYY}/{date}/{variant|default:originals}/{filename}` keeps them apart; tick only Photos under "Applies to". Keep
original stays on unless you want the exporters to get the copy alone.

**What to check on your own files.** Send one share copy of a phone photo to yourself: it should open upright with the right
colours, and a metadata viewer (or `exiftool -a -G1 yourfile.jpg`) should show no GPS tags and no place names. The tests prove
the maker-note removal on a maker note built by hand (a Panasonic one), not on a file from a real body: run the check on a
photo from each camera and phone you share from.

### Metadata stamp

One transform type, **Metadata stamp**, writes who took a photo and where into XMP, without touching the original. It uses
exiftool, already in the image. By default it hands back an `.xmp` **sidecar** for each file; the exporters copy it beside the
file under the file's stem (`IMG_0001.xmp` for `IMG_0001.JPG`), whatever their "sidecars" option says. Lightroom and Immich read
a sidecar by that name. darktable names its own sidecars with the whole file name (`IMG_0001.CR3.xmp`); choose **Full** under
"Sidecar name" to write that form. Whether darktable then reads the stamp has not been checked on real files (see below).
Applies to photos and videos; an audio file passes through.

| Setting | Default | What it does |
| --- | --- | --- |
| Artist | empty | The creator (XMP `Creator`). A layout template, so `{card}`, `{camera}` and the date tokens work. |
| Copyright | empty | The rights notice (XMP `Rights`), also a template: `© {YYYY} Jane Doe` gives each photo its own year. |
| Keywords | none | One per line, added to the keywords the file has (XMP `Subject`). Templates work: `{card}`, `{camera}`. |
| Tag the job and the card | off | Adds the keywords `aim:job=<id>` and the card's nickname (its label when it has no nickname). |
| GPX tracks folder | none | A folder under `AIM_ALLOWED_ROOTS` with `.gpx` files. A photo taken while a track covers it is geotagged. A switched-off stamp is saved even when its folder is missing; the check runs when it is switched on. |
| Let a track replace the camera’s position | off | Off: a file that already has a GPS position (a phone, a camera with GPS) keeps it, and the track geotags only the others. On: the track’s position replaces it. |
| Longest gap to a track point (s) | 300 | A photo further than this from the nearest track point gets no position. |
| Write | Sidecar | **Sidecar**: an `.xmp` beside each file. **Copy**: a stamped copy of each file (variant `stamped`, or `<variant>-stamped` for a derived file such as a share copy). |
| Sidecar name | Stem | **Stem**: `IMG_0001.xmp` for `IMG_0001.CR3`. **Full**: `IMG_0001.CR3.xmp`, the `<file>.<ext>.xmp` form darktable writes. |

A template that cannot be rendered for a file (`{YYYY}` on a file with no capture date) fails that file only. A file that
would get no field at all passes through with no sidecar, and the job log says so once.

**Sidecar or copy.** The sidecar never touches the file, and it is small: nothing is copied but a few hundred bytes. The
exporters give it the file's name with `.xmp`, so a RAW and a JPEG of one shot (`DSC0001.ARW`, `DSC0001.JPG`) share one
sidecar name: the first to be exported keeps it, and the other's is left out with a line in the job log (information, not
a warning). Stamp the JPEGs with **Copy** (or apply the stamp to the RAW only, with "Applies to" extensions) when you
shoot RAW+JPEG. With **Full** a RAW and a JPEG of one shot get two sidecars (`DSC0001.ARW.xmp`, `DSC0001.JPG.xmp`)
instead of fighting over `DSC0001.xmp`. **Copy** writes the
fields into a copy of the file (EXIF `Artist`, `Copyright` and the GPS IFD as well as the XMP), which is as large as the file and
needs a format exiftool can write: JPEG, TIFF, DNG, HEIC and most RAW formats; another fails that file with exiftool's message.
In both modes the original is read, never written, and the card is never touched.

**A camera's own `.xmp`.** When the card holds `IMG_0001.xmp` for `IMG_0001.ARW` (Lightroom or the camera wrote it), the stamp
is merged into a **copy** of it: the develop settings (`crs:`), the rating, the label and the keywords stay, the artist and
copyright are replaced, and keywords are added (none twice). The merged file replaces the camera's under that name in the
destination; the card's file is untouched. This is checked against exiftool's reading of the result and against a hand-made
Lightroom-style file, not against Lightroom itself: open one stamped RAW in Lightroom and check that its edits are still there
and the new keywords show. The stamp starts from whichever of the two names the card holds, `IMG_0001.xmp` or
`IMG_0001.ARW.xmp`, whatever the Sidecar name setting; with **Full** the camera's own `IMG_0001.xmp` is still copied beside
the file, next to the stamped `IMG_0001.ARW.xmp`.

**A RAW+JPEG pair.** A camera's JPEG often lacks what only the RAW holds (the lens, the position, the maker's notes), and the
stamp makes the pair agree. When the RAW of a JPEG's shot is in the job, the JPEG's sidecar starts from the RAW's tags (every
tag XMP can hold: the camera, the lens, the position, the exposure) before the stamp's own fields, and with **Copy** the stamped
copy of the JPEG takes the RAW's tags the same way. The RAW's value wins a conflict with the JPEG's own EXIF; the JPEG keeps
its own orientation and pixel size (the RAW's describe the RAW), and the embedded previews are left out. The order, lowest to
highest: the RAW's tags, then the camera's own `.xmp`, then the stamp's fields. A camera's `.xmp` on the card (`IMG_0001.xmp`)
is attached to one file of the pair by the scan; both members start from it. A RAW's position counts as the JPEG's own, so a GPX
track does not replace it unless "Let a track replace the camera’s position" is on. The camera's JPEG itself is never rewritten
(it is copied byte for byte and checked), and a derived file (a share copy that dropped the position on purpose) takes nothing
from the RAW. If exiftool cannot read the RAW, the job log gets a warning and the stamp goes on with its own fields only.

**Several instances and derived files.** Two stamp instances on one file make one sidecar between them: the later one starts from the earlier one's, so both instances' fields are kept, and only its `.xmp` is copied. A stamp placed after a transform that makes a same-format copy (the share copy, a HEIC conversion) stamps the copy as well as the original, each with a sidecar or copy of its own (the copy's variant is `share-stamped` and so on). Text that comes from the files (`{camera}`, a card name) has control characters and line breaks turned into spaces before it is written. **Copy** of a video writes the XMP fields only (artist, rights, keywords, position): MP4 and MOV have no EXIF block.

**Geotagging.** The capture time in a file has no time zone. AIM reads it in the server's zone (`TZ`, the process zone when it is
not set), with the card's clock offset (the card's setting) already applied, and compares that instant with the track's, which is
in UTC. A wrong `TZ`, or a camera clock set to another zone, shifts every photo by the difference: if photos land hours from where
they were, the zone is the first thing to check. A photo between two track points both within the gap is placed on the line
between them in proportion to the time; one with a single point within the gap takes that point; one beyond the gap on both sides
gets no position. The tracks folder is read once per job; it takes every `.gpx` file in it (not its subfolders), up to 500 files
of 64 MB each. A file that cannot be read is named in the job log and skipped. **A file that already has a position keeps it** (its own GPS tags, or the GPS in the `.xmp` the sidecar starts from); the track geotags only the others, and the job log says so once. Turn on "Let a track replace the camera's position" to have the track win. The file is read only when a track covers its time.

**A share copy is not geotagged.** A copy that a transform made without its place (a share copy with "Remove location" or "Remove all
metadata") is skipped by the GPX folder in either order, even with "Let a track replace the camera’s position" on, and the job log says
so once. See [Share copy](#share-copy).

**What to check on your own files.** Stamp one photo and read it back with `exiftool -a -G1 IMG_0001.xmp`: the creator, rights,
keywords and, with a track, `GPSLatitude` and `GPSLongitude` should show; compare the position with a map for the time the photo
was taken. If you use darktable, choose **Full** under "Sidecar name" and check that it shows the stamped creator and
keywords on one RAW.

### DNG conversion

One transform type, **DNG conversion**, makes an Adobe DNG from each camera RAW with [dnglab](https://github.com/dnglab/dnglab),
a converter the image carries (its release and how it is pinned are in [deploy.md](deploy.md#dnglab)). A DNG is an open RAW
format that Lightroom, darktable, RawTherapee and most editors read, including for cameras whose own format they do not yet
know. The DNG is an extra file: it goes beside the camera's RAW, and the exporters copy both.

| Setting | Default | What it does |
| --- | --- | --- |
| Compression | Lossless | **Lossless** stores the sensor values exactly, in less space. **None** stores them uncompressed: the largest files, the quickest to open. |
| Embed the original RAW | off | Puts the camera's own file inside each DNG, so Adobe's DNG Converter can extract it again. It roughly doubles the DNG's size. |
| Include a preview | on | Puts a JPEG preview in the DNG, for viewers that do not decode RAW. |

**What is converted.** Every RAW type AIM imports except DNG: `cr2 cr3 nef arw raf orf rw2 gpr iiq 3fr fff pef nrw srw rwl x3f`.
A file that is already a DNG, and every JPEG, video and sidecar, goes on as it is and no tool runs. A DNG made from
`DSC00001.ARW` is `DSC00001.dng` with the variant `dng`; it sits beside `DSC00001.ARW` and a camera JPEG `DSC00001.JPG`
without a clash, since the three names differ by extension. **The DNG carries the original's metadata, not its embedded images.**
dnglab writes the DNG's make and model from its own camera table (`Sony` for a file that says `SONY`) and only the tags it
understands besides, so once dnglab has run AIM copies every tag of the original into the DNG with exiftool, the capture time,
the camera's make and model as the camera wrote them, the lens, the exposure, the position and the maker notes exiftool can
carry, but not the RAW's embedded preview, thumbnail and full-size JPEG (so "Include a preview" alone decides whether the DNG has
a preview). The original is the source of truth: every tool sees one camera and the same picture data in the RAW and its DNG.
exiftool leaves out the tags that are unsafe or structural to copy, and the DNG's own tags (`UniqueCameraModel`, `DNGVersion`,
the colour matrices) stay as dnglab wrote them, since the original holds none of them. If exiftool cannot read the original
nothing is copied; if the copy fails the job log says so in one warning and the DNG goes on with dnglab's tags. The tests cannot
show it on a real RAW (see "What to check on your own files" below), so confirm it with one of yours before relying on it.

**Turning "Keep the original" off discards the camera's own file.** Each transform instance has a "Keep the original" setting. With it
off, the exporters receive the DNG and the camera's RAW is not copied anywhere: AIM never writes to the card, so the RAW then
exists only on the card until you format it, and nowhere in your library. A DNG is a conversion made by a program written
without the camera makers' help, not the camera's file: the metadata is copied from the original, but the picture itself is
dnglab's reading of the sensor data, and what dnglab does not understand (an in-camera setting that changes the processing, a
maker's own embedded images) may not come across. Leave "Keep the original" on unless you have compared DNGs from your cameras with their
RAWs and want to give up the originals; **Embed the original RAW** is the middle way when you want one file that still holds
the camera's own.

**Which cameras.** The list is dnglab's: [SUPPORTED_CAMERAS.md](https://github.com/dnglab/dnglab/blob/main/SUPPORTED_CAMERAS.md)
in its repository, or `docker exec aim dnglab cameras` for the release in your image. A camera dnglab cannot read, or a mode
of a known camera it cannot read (its message names the model and the mode), is not a failure. The original goes on to the
exporters, there is no DNG, and the job log says so once with dnglab's own words, for example
`dnglab cannot convert DCIM/100NIKON/DSC_0001.NEF, the original goes on unconverted: No decoder found, model 'Z 9', make: 'NIKON CORPORATION', mode: ''`.
Because the file is not converted, "Keep the original" off does not discard it either: only the original is there to export.
dnglab adds cameras with each release; moving the pin is in [deploy.md](deploy.md#dnglab).

**Failures** are per file, like every transform's: a RAW dnglab cannot read (a truncated copy, a missing file) fails that file,
the original still goes on and the job ends `partial`; a half-made DNG is removed, as is one from a cancelled job. If the
binary is missing from the image, each RAW fails with "dnglab not found".

**What to check on your own files.** The tests prove the command line, the pinned release and the refusal of an unsupported file,
and the Linux lane runs them with the real dnglab; they do not convert a RAW, because no tool can make one with real sensor
data. Put one RAW from each camera you own through the transform: the DNG should open in your editor looking like the RAW, show
the same capture time and camera (`exiftool -a -G1 DSC00001.dng`), and compare in size as the settings say. The folder
`test/fixtures/media/` holds a README that says where to put the files for the test that does this.

### Timelapse

One transform type, **Timelapse**, turns a run of interval shots into one H.264 MP4 with ffmpeg (in the image). It is the first
transform that takes groups (see Transforms above): the files of a run are handed over together, and the video is exported on
the row of the run's first picture, named `<first name>.timelapse.mp4` with the variant `timelapse`, dated at its first frame.
The MP4's container says so too: its `creation_time` is the first frame's capture time as the true UTC instant. The wall
clock the camera recorded is read in the worker's time zone (`TZ`; the process zone when it is unset) and written as an
ISO-8601 time ending in `Z`. QuickTime stores creation times in UTC, and AIM shows them in your zone, so the
first frame's own time reads back (a 10:00 frame in Europe/London in summer is stored as 09:00Z and shows as 10:00). Its make and model are the first frame's camera, written as the QuickTime keys a phone or camera
writes (`com.apple.quicktime.make` and `.model`, `Keys:Make` and `Keys:Model` in exiftool). A JPEG with no make or model takes
them from the RAW of its shot. A frame that knows neither leaves that tag out.

| Setting | Default | What it does |
| --- | --- | --- |
| Frame rate | 24 | Frames per second of the video. A shot every 10 seconds at 24 fps is one second of video per 4 minutes. |
| Largest height | 2160 | Frames taller than this are scaled down to it (never up); the width follows, both made even. |
| Fewest frames | 24 | A run with fewer usable pictures than this is left as it is. |
| Groups > Group by | Consecutive shots | See Transforms above. |
| Groups > Largest gap | automatic | Empty finds the gap for each run: shots more than 60 seconds apart are never one run, and a run's gap is 1.5 times its own median interval, so a 10-second timelapse tolerates a 15-second gap whatever else is on the card, and stray shots minutes apart form no run. An interval over 60 seconds needs the gap typed in. A burst of ordinary shots at a steady pace for 24 frames or more would also form a run: type a gap, or add the instance only for the cards that need it. |
| Groups > Fewest files | 24 | A run shorter than this is not a group at all. The larger of the two minimums wins. |
| Groups > Same camera only | on | Two cameras shooting at once make two timelapses, not one. |

**Set "Applies to" to Photos.** A new instance applies to photos and videos; a video shot in the middle of the run would break
its rhythm. Frames are the run's JPEG, PNG, TIFF, BMP and WebP files, one per name: of a RAW+JPEG pair the JPEG is the frame. A run
of RAW files with no JPEGs has no frames (ffmpeg cannot decode RAW) and is left as it is; so are a RAW, a clip or a picture ffmpeg
cannot decode inside a run, even with "Keep the original" off (only the pictures the video is made of are replaced by it); shoot RAW+JPEG, or make JPEGs with a
RAW to JPEG transform and run the timelapse on those cards in a second pass. Frames are taken to be of one size and
orientation (one camera, one framing): a mix is scaled to the first frame's size by ffmpeg, and ffmpeg 5.1 may ignore the camera's rotation flag, so a portrait
frame can come out sideways (check yours, below). The video has no sound.

**Capture time has one-second resolution.** A timelapse faster than one frame per second repeats seconds, which the automatic gap
ignores; set the gap by hand for those. **Keep the original** is on by default and should stay on until you have looked at a result:
off, the frames are replaced for the exporters by the video (their rows read "skipped, merged") and the pictures exist only on the
card.

**A frame with a line break in its path.** ffmpeg's concat list cannot hold a line break, so a run with such a frame is left as
it is: the originals are imported and the job log says which frame (a panorama does the same).

**Progress and failure.** The job's bar advances as ffmpeg works; a cancel stops it and removes the half-made video. A run with a
picture missing or unreadable, or one ffmpeg cannot encode, fails all its files: the originals go on and the job ends `partial`
(a corrupt picture that still opens may be skipped by ffmpeg, so check the frame count as below). The list ffmpeg reads is
`<work dir>/timelapse-<instance>/…/<name>.timelapse.txt`, removed when the encode ends.

**On every system** (since `v1.19.0`; before it only on Windows) AIM adds two things to the encode that ffmpeg 9 (the build `tools:fetch` downloads) needs: the JPEG frames, which are full range, are converted to the video's limited range (`scale=out_range=tv`), because ffmpeg 9 would otherwise tag the video as full range; and the video is held to one frame per picture (`-frames:v`), because ffmpeg 9 adds a frame at some frame rates (45 pictures at 30 fps gave 46). The image's ffmpeg (Debian's 5.1) needs neither and makes the same limited-range video with them (the real-tool lane reads the clip's colour range back and expects `tv`). Measured on the two builds; another ffmpeg is not promised.

**What to check on your own files.** Run one timelapse card through it and play the video: the frame count should be the number of
JPEGs in the run (`ffprobe -count_frames`), the orientation upright and the date on the Jobs page that of the first picture. Bracket
grouping reads the makers' bracketing tags, which are best effort: shoot one bracket on each body you own and see whether it forms a
group before relying on it.

### HDR merge

One transform type, **HDR merge**, blends an exposure bracket (the same scene shot at several exposures) into one picture with
`align_image_stack` and `enfuse`, both in the image. It is a grouped transform (see Transforms above): the shots of a bracket
are handed over together, and the merge is exported on the row of the bracket's first file, named `<first name>.hdr.jpg` (or
`.hdr.tif`) with the variant `hdr`, dated at the first shot.

`align_image_stack` first lines up hand-held shots (it finds the same details in each and shifts them into register, then crops
to the area every shot covers, so the merge is a few pixels smaller than a shot). `enfuse` then blends them by **exposure
fusion**: for every part of the picture it keeps the shot in which that part is best exposed. There is no separate
tone-mapping step and no 32-bit HDR file; the result looks like an ordinary photograph with the highlights and shadows of the
whole bracket.

| Setting | Default | What it does |
| --- | --- | --- |
| Format | JPEG | JPEG (8-bit) or TIFF (16-bit, Deflate-compressed, large, for editing the merge further). A TIFF carries an extra alpha channel. |
| JPEG quality | 92 | 1 to 100, for the JPEG format only. |
| Groups > Group by | Bracketed shots | See Transforms above. |
| Groups > Largest gap | 5 seconds | Empty is 5 seconds, for shots a camera marks as a bracket but does not number; shots it numbers follow its numbering. |
| Groups > Fewest files | 3 | A bracket with fewer files than this is not a group at all. It counts files, so a RAW+JPEG pair counts twice: three shots of RAW+JPEG are six files, and a two-shot JPEG-only bracket needs 2 here. |
| Groups > Same camera only | on | Two cameras shooting at once make two brackets, not one. |

**Set "Applies to" to Photos.** A new instance applies to photos and videos, and a clip shot inside a bracket's time would split it.

**How a bracket is found.** The camera's own data first: the bracketing tags the makers write mark the shots (Canon, Nikon, Sony, Fujifilm and
Olympus's drive mode when it says bracket; see "Groups" in [plugins](plugins.md#groups)), and where they also number them (Canon's
`BracketShotNumber`, Sony's `SequenceImageNumber`, Fujifilm's `SequenceNumber`) a series ends where the numbering starts over or
reaches its declared size. A maker that writes only the offset (Nikon's `ExposureBracketValue` is 0
on the middle shot and has no mode tag) is found by the offsets: the non-zero outer shots mark the bracket, and the zero-offset shot
within the gap joins it, in either shooting order. A zero offset alone marks nothing, because Canon writes `AEBBracketValue` 0 on
every photo; so a stray shot taken within the gap with a compensation the bracket lacks can join it. The RAW and the JPEG of one shot (the same folder and name) are one shot here: the first file's tags state it, so the pair does not look like a repeated exposure. A file with no such tags falls back to "the same second and an exposure compensation the series does
not have yet", which is what many cameras' bracket shots look like. Third- and half-stop brackets work: exiftool reports `-2/3`, `+1/3` and `+1/2` as text, AIM reads them as numbers, and the Linux lane proves it with a -2/3, 0, +2/3 bracket written and read back by the real exiftool, then merged by the real tools. The tag names are best effort, so **shoot one bracket on each
body you own and see whether it forms a group** before relying on it (the Linux lane proves the fallback and the fractional stops only: ExifTool cannot
write a maker's bracketing tags into a generated JPEG).

A bracket is judged shot by shot and its length is bounded by the time between neighbouring shots, not by its total span,
so an ordinary shot taken within the gap of a bracket joins it when the shot carries an exposure compensation the series
does not have yet. A repeated compensation (the usual 0) never does. Set a smaller "Largest gap" to keep strays out.

**RAW+JPEG and RAW.** `enfuse` reads JPEG, TIFF and PNG, never RAW, so each shot contributes one such picture: the camera's
JPEG of a RAW+JPEG pair, or, for a RAW with no JPEG beside it, the largest JPEG embedded in the RAW (the same extraction as the
RAW/MPO to JPEG transform; its size is whatever the maker embeds, see that section). The job log says which were used, for
example `HDR merge: DCIM/100CANON/IMG_0001.CR3 from 3 shots (2 camera JPEGs and 1 RAW preview)`. **Only the files that were
used count as merged:** with "Keep the original" off, the JPEGs (or the RAWs whose previews were used) are replaced by the merge,
while the RAW beside a used JPEG is left as it is and goes on to the exporters. The merge carries the metadata of the best
source of the bracket's first shot (its RAW, else its first file), whichever of the pair sorts first, without the stale pixel
sizes and embedded thumbnails. Neither
tool turns a picture by its EXIF orientation, so a portrait bracket is merged as the sensor saw it and keeps the first shot's
orientation tag, which turns it upright in viewers (the Linux lane checks this).

**What is left as it is.** The originals go on, there is no merge and no failure, and the job log says why, when:

- the camera says the bracket had more shots than are here (an incomplete bracket: a card swapped mid-series, a missed file), or
  fewer than two different shots are left once a RAW+JPEG pair counts as one;
- the shots are marked as a focus bracket (Canon's `FocusBracketing`): that is the Focus stacking transform's. The log line reads
  `HDR merge: <first file> and N more are left as they are: it is a focus bracket (for the focus stack), not an exposure bracket`;
- a shot gives no picture the tools can read (a RAW with no embedded JPEG, a HEIC or another format `enfuse` cannot decode); the
  log names the file;
- `align_image_stack` cannot align the shots (it finds too few matching details in a featureless scene, say) or runs longer than
  its bound (since `v1.19.13` a first run is bounded by the pictures, at most 20 minutes; the retry has 20), and the second run with `-t 5` does not either ([Focus stacking](#focus-stacking) says how the two runs are told); the log carries the tool's own words. A tripod bracket that does not align is therefore not merged unaligned; the
  originals are there to merge by hand.

Because nothing is consumed in those cases, "Keep the original" off does not discard them either.

**The metadata copy** is the last step: if ExifTool cannot copy the metadata of the first shot's best source onto the merge (a RAW it cannot read), it tries the shot's other file, the JPEG, and the job log says which one was used; if none of them can be copied, the job log gets a warning naming the best source and ExifTool's message, and the merge is kept without that metadata (it is a good picture).

**Failures** are per bracket, like every grouped transform's: a shot that is gone from the card, or an `enfuse` that fails,
fails all of the bracket's files; the originals go on and the job ends `partial`. A half-made merge is removed, as is one from a
cancelled job. If a tool is missing from the image, the bracket fails with "align_image_stack not found" or "enfuse not found".

**Work files.** The intermediates (the aligned TIFFs, which are as large as the shots, and any extracted previews) are in
`<work dir>/hdr-<instance>/…/<name>.hdr.<jpg|tif>.work`, removed when the bracket is done. Plan for room for one bracket's aligned
shots in the work directory.

**What to check on your own files.** Put one bracket from each camera through it and look at the result: the shadows and the
highlights should both be open, nothing doubled at the edges (moving subjects ghost, as in every exposure fusion), the date and
camera those of the first shot, and the picture upright.

### Panorama

One transform type, **Panorama**, stitches a sequence of overlapping shots into one wide picture with Hugin's command-line
tools and `enblend`, all in the image. It is a grouped transform (see Transforms above): the shots of a sequence are handed over
together, and the panorama is exported on the row of the sequence's first file, named `<first name>.panorama.jpg` with the
variant `panorama`, dated at the first shot.

The chain is the one Hugin's own assistant runs, one program per step, and the job's current-file text names the step
(`Step 3 of 6 (cleaning control points): DCIM/100CANON/IMG_0001.JPG`) while the progress bar moves a sixth of the sequence's
bytes per step:

1. `pto_gen` makes a Hugin project from the pictures and their EXIF (the lens and the orientation);
2. `cpfind --multirow` finds **control points**, the same details found in two neighbouring pictures;
3. `cpclean` drops the control points that disagree with the rest;
4. `autooptimiser -a -m -l -s` places the pictures, evens out their exposure, levels the horizon and picks the projection and size;
5. `pano_modify` sets the canvas (`--canvas=AUTO`) and crops to the area every picture covers (`--crop=AUTO`), as a JPEG at your
   quality;
6. `hugin_executor --stitching` remaps the pictures and blends them with `enblend`.

| Setting | Default | What it does |
| --- | --- | --- |
| JPEG quality | 92 | 1 to 100. |
| Widest canvas | 16000 | A panorama whose canvas Hugin would make wider is scaled down to this many pixels before the crop (the picture can be narrower still, by the crop), and the job log says so. At least 1000. |
| Groups > Group by | Consecutive shots | See Transforms above. |
| Groups > Largest gap | 3 seconds | Shots further apart than this start a new sequence. |
| Groups > Fewest files | 2 | A sequence with fewer files than this is not a group at all. It counts files, so a RAW+JPEG pair counts twice. It is also the fewest pictures the optimised project must still hold: when Hugin drops pictures and fewer are left, the sequence is left as it is. |
| Groups > Same camera only | on | Two cameras shooting at once make two sequences, not one. |

**Enable it per card, and set "Applies to" to Photos.** A new instance applies to photos and videos, and a clip shot inside a
sequence would stop it being stitched. A sequence is nothing but "shots at most 3 seconds apart", so on a card of ordinary
burst shooting every burst is a "panorama" that is left as it is, with a warning in the job log for each (see below): use
a rule that selects the instance for the cards on which you shoot panoramas, as for any transform, or shorten the gap. Shoot panoramas with a pause of more than the gap
before and after, so a neighbouring sequence is not pulled in.

**RAW+JPEG and RAW.** Hugin reads JPEG, TIFF and PNG, never RAW, so each shot contributes one such picture: the camera's JPEG
of a RAW+JPEG pair, or, for a RAW with no JPEG beside it, the largest JPEG embedded in the RAW (the same extraction as the
RAW/MPO to JPEG transform; its size is whatever the maker embeds, see that section), given the RAW's lens and orientation tags so
Hugin can place it. The job log says which were used, for example `Panorama: DCIM/100CANON/IMG_0001.CR3 from 5 pictures (4
camera JPEGs and 1 RAW preview)`. **Only the files that were used count as merged:** with "Keep the original" off, the pictures
that went into the panorama are replaced by it, while a RAW beside a used JPEG is left as it is and goes on to the exporters.
The panorama carries the metadata of the best source of the sequence's first shot (its RAW, else its first file), without the
stale pixel sizes and embedded thumbnails; if ExifTool cannot read that RAW the shot's JPEG gives it instead (the log says so), and if no file of the shot can be copied the job log gets a warning and the panorama is kept without it.

**Orientation.** Hugin turns each picture upright by its EXIF orientation while it stitches (a sequence shot with the camera held
upright is stored sideways and tagged "rotate 90 CW"; the Linux lane stitches such a sequence and checks the result), so the
panorama's pixels are already upright and its orientation tag is written as 1. Copying the first picture's tag instead would turn
it a second time. (The HDR merge is the opposite: its tools do not turn pictures, so it keeps the tag.)

**When the pictures do not form a panorama.** The panorama needs control points that join every picture to its
neighbours: `cpfind` looks for the same details in the overlap, and a sequence it cannot join is not a panorama. Typical
causes are too little overlap (aim for 30 to 50 %), a featureless scene (sky, water, a plain wall), shots that are not a
sequence at all (two bursts inside the gap), or a moving crowd. A sequence in which only some of the pictures are joined
is not a panorama either, nor is one with fewer than 3 control points in all; a half-joined panorama would put the other
pictures wherever the optimiser left them. Line constraints in the project (control points of type `t1` and up, or with
both ends on one picture) are not counted: the minimum of 3 and the "every picture joined" test count only points that
join two pictures. **Such a sequence is not a failure.** Its pictures go on to the exporters untouched, no panorama is
made, the job does not end `partial`, and the job log carries one warning:
`Panorama: DCIM/100CANON/IMG_0001.JPG and 2 more are left as they are, they do not form a panorama: too few control points to join the pictures (0 control points, 1 of 3 pictures joined): Panorama should contain at least 3 control point`.
The same happens when fewer pictures are left once Hugin has positioned them than the instance's **Groups > Fewest files** (2
unless you changed it, and never below 2), and when `pano_modify` cannot work out the canvas or the crop.

**What still fails the sequence** (the job ends `partial`; the originals go on as they were): a tool that crashes or runs out
of time, `autooptimiser` or `hugin_executor` exiting with an error (`hugin_executor exited with code 1: enblend: error: …`), a
stitch that writes no picture, a picture that is gone, and a missing tool (`pto_gen not found`). A failed sequence fails all of
its files for this instance, as every grouped transform does.

**What is left as it is** (the originals go on, no failure, the job log says why): fewer than two different pictures once a
RAW+JPEG pair counts as one, and a sequence in which a file gives no picture Hugin reads (a RAW with no embedded JPEG, a video,
a format it cannot decode; the log names the file), and a sequence with a **double quote or a line break in a file's path** (a
Hugin project holds picture names between double quotes, so such a name would corrupt it; spaces, `#`, `'` and the like are
fine, and the Linux lane stitches a sequence named `Pano #1 it's.JPG` in `My card (2)/DCIM/100 CANON`; the log says so, and the
panorama does not support such names). Because nothing is consumed then, "Keep the original" off does not discard them.

**Time and memory.** Three small pictures take a few seconds. The time grows with the pixel count and the number of pictures:
`cpfind` and the blend are the long parts. Nothing here is measured on a real card, so expect minutes for a dozen 24-megapixel
pictures and plan the first run accordingly. Each of the first five steps is stopped after 20 minutes and the stitch after 60
(the sequence then fails with "timed out"); a half-made panorama is removed, as is one from a cancelled job. A cancel or a time
limit stops the program and everything it started (`hugin_executor` runs `nona` and `enblend` below itself), so none keeps
running into the removed work folder. **The canvas cap
matters:** Hugin's own "optimal" canvas for a sequence it positioned badly can be hundreds of thousands of pixels wide (measured
in a test container: 233,524 pixels, from a sequence whose frames were tagged with the wrong orientation), and cropping such a
canvas used 6.6 GB of memory before it was stopped. The cap (16000 by default) is applied before the crop for that reason; lower
it on a machine with little memory.

**Work files.** The project files, the remapped pictures (as large as the canvas) and any extracted previews are in
`<work dir>/panorama-<instance>/…/<name>.panorama.jpg.work`, removed when the sequence is done. Plan for room for one
panorama's remapped pictures in the work directory.

**What to check on your own files.** Put one panorama from each camera through it and look at the result: the seams should not
show, straight lines should be straight (a wide panorama in the automatic projection curves the horizon), nothing doubled where
something moved, the date and camera those of the first shot, and the picture upright.

### Focus stacking

One transform type, **Focus stacking**, merges a focus bracket (the same scene shot several times with the focus moved a step
each time, as macro and landscape shooters do) into one picture that is sharp all through, with `align_image_stack` and
`enfuse`, both in the image. It is the HDR merge's sibling (see "HDR merge" above for the rules they share) and a grouped
transform: the shots of a bracket are handed over together, and the stack is exported on the row of the bracket's first file,
named `<first name>.stacked.jpg` (or `.stacked.tif`) with the variant `stacked`, dated at the first shot.

`align_image_stack` first lines the shots up with `-m`: a lens that moves its focus also changes the picture's size a little
("focus breathing"), and `-m` corrects that magnification change as well as the shift between hand-held shots, then crops to
the area every shot covers, so the stack is a few pixels smaller than a shot. `enfuse` then blends by **contrast** with **hard
masks**: for every part of the picture it takes the shot in which that part is sharpest, whole, and does not average it with the
others (an average of a sharp and a blurred shot is half blurred). Exposure and colour play no part, so the shots should share
one exposure (lock it while shooting).

| Setting | Default | What it does |
| --- | --- | --- |
| Format | JPEG | JPEG (8-bit) or TIFF (16-bit, Deflate-compressed, large, for editing the stack further). A TIFF carries an extra alpha channel. |
| JPEG quality | 92 | 1 to 100, for the JPEG format only. |
| Groups > Group by | Bracketed shots | Or "Consecutive shots" (see below). |
| Groups > Largest gap | 5 seconds | For "Bracketed shots", empty is 5 seconds, between shots the camera marks as a bracket but does not number (Canon's `FocusBracketing` shots join on time alone within it); for "Consecutive shots", the largest gap between neighbours (automatic when left empty). |
| Groups > Fewest files | 3 | A bracket with fewer files than this is not a group at all. It counts files, so a RAW+JPEG pair counts twice: three shots of RAW+JPEG are six files, and a two-shot JPEG-only stack needs 2 here. |
| Groups > Same camera only | on | Two cameras shooting at once make two brackets, not one. |

**Set "Applies to" to Photos.** A new instance applies to photos and videos, and a clip shot inside a bracket's time would split it.

**How a focus bracket is found, and why you will probably group by "Consecutive shots".** "Bracketed shots" needs the camera to
say, in the file, that the shot is part of a focus bracket. AIM reads Canon's `FocusBracketing` tag (`Enable` or `Disable`); shots it marks `Enable` are joined on time alone, because a Canon
focus bracket leaves the exposure compensation at 0 on every shot: the same camera, within the gap (5 seconds unless you set one), with no offset test, and a
numbered series follows the camera's numbering. Panasonic's `FocusBracket`, Olympus's `FocusBracketStepSize` and Nikon's `FocusShiftShooting` exist, but ExifTool does not say
what their values mean, so AIM does not read them and does not guess. A file that says nothing falls back to "the same second
and an exposure compensation the series does not have yet", and **a focus bracket never differs in exposure compensation**,
so that fallback finds no focus bracket. For most cameras the way to stack is therefore to set the instance's Groups > Group by
to **Consecutive shots**, with the largest gap a little more than the camera's interval between the shots of a bracket (focus
bracketing fires a second or two apart; the automatic gap, 1.5 times the median interval, usually does the same). Consecutive
shots are grouped whatever they are, so keep other photos out of the run: a stack made of a bracket and the shot after it has a
blurred frame in it. A bracket the camera calls an exposure bracket is never stacked (it is left to the HDR merge), and the HDR merge likewise leaves a focus bracket to the stack. Shoot one
bracket on each body you own and see which way it forms a group before relying on it. The Linux lane proves the consecutive-shots
way on generated frames one second apart; ExifTool cannot write a maker's bracketing tags into a generated JPEG, so the makers'
tags stay your check.

A focus bracket's shots carry nothing that says where one bracket ends and the next begins, so two focus brackets shot
less than the gap apart (5 seconds unless you set it) are one run and make one stack. Set "Largest gap" larger than the
spacing inside a bracket and smaller than the pause between two brackets.

**RAW+JPEG and RAW.** As for the HDR merge: each shot contributes one picture, the camera's JPEG of a RAW+JPEG pair or, for a
RAW with no JPEG beside it, the largest JPEG embedded in the RAW. The job log says which were used, for example `Focus stack:
DCIM/100OLYMP/P0001.ORF from 4 shots (4 camera JPEGs)`. **Only the files that were used count as stacked:** with "Keep the original"
off, those are replaced by the stack, while the RAW beside a used JPEG is left as it is and goes on to the exporters. The stack
has the resolution and the JPEG quality of the pictures it was made from, not of the RAW. It carries the metadata of the
best source of the bracket's first shot (its RAW, else its first file; without the stale pixel sizes and embedded thumbnails) and,
as the HDR merge does, that file's orientation tag: neither tool turns a picture by its EXIF orientation.

**Every alignment is run once more with `-t 5` when its first run does not succeed (since `v1.19.0`; before it only on Windows, and only for this transform).** `-t 5` is the largest control-point error `align_image_stack` keeps, 5 pixels where the default is 3. Hugin 2025.0.1, the build `tools:fetch` downloads, could not fit the field of view with the default on a bracket whose frames grow by 1.2 % a step ("An error occurred during optimization"); with `-t 5`, growth from 0.3 % to 5 % fitted in the test, and the plain stack stayed sharp. The image's Hugin (2022) fits it with the default. So AIM does not decide by the system: it runs the alignment the old way first and, when that run does not succeed, runs it once more with `-t 5` under a 20-minute bound. **The first run's bound is scaled to the pictures (since `v1.19.13`):** `min(20 minutes, max(2 minutes, ceil(10 x 312 ms x megapixels x shots)))`, the megapixels being the largest picture's, read by sharp from each picture (a RAW's embedded preview is the picture `align_image_stack` reads); one picture whose size cannot be read gives the first run the 20 minutes. 312 ms per megapixel per shot is the slowest ending run of 32 measured with Hugin 2022 in the lane image (2 to 24 MP, 3 and 5 shots, plain and focus mode, none hung; 24 MP with 5 shots took about 22 s), so a first run is given about ten times what the slowest measured one took, and no less than 2 minutes: 5 shots of 24 MP get 374.4 s, 3 shots of 24 MP 225 s, and the 20-minute cap is reached at about 385 megapixel-shots. Why: Hugin 2022's `-m` optimiser can loop without end on some brackets (a breathing focus bracket whose frames grow by 1.2 % a step hung in one measurement; the input sits on a knife-edge, and 1.2 % is an example and not the cause), and its `-t 5` retry ends in about a second, so a hang now costs at most the first bound and not 20 minutes. **A first run that is cut short** because the machine is much slower than the one measured does not lose the stack: the result comes from the `-t 5` run, whose control points are filtered more loosely (the picture is still aligned), and the log says so. One measurement on a container with a 2-CPU quota and 12 threads ran up to 4 times slower per megapixel than the constant (the first bound was then about 5 times the run at 24 MP with 5 shots, 374 s against 74 s, and 3.1 times at 6 MP with 5 shots); a Raspberry Pi and Hugin 2025 were not measured. **Not succeeding** is a non-zero exit, a timeout, or an exit 0 that wrote a different number of aligned pictures than there are shots (the Windows build, given a frame it cannot read, says "Could not read file", skips the frame and exits 0 with fewer pictures, where the image's build exits non-zero). **No second run** follows a cancel (a retry would undo the stop you asked for) or a missing program. The same rule serves the HDR merge, which runs the same tool. A stack that times out twice takes up to 26.2 minutes before it is reported for 5 shots of 24 MP (the first bound, 374.4 s, and the retry's 20 minutes), and up to 40 minutes for a bracket whose picture sizes cannot be read (before `v1.19.13`: up to 40 minutes for every bracket). The job log says what happens, in these words (with `Focus stack` or `HDR merge` in front): `<label>: aligning <n> <shots|pictures> of up to <MP> MP; the first run is given <seconds> s` once before the first run (only when the first bound was scaled from readable sizes; for 5 shots of 24 MP: `Focus stack: aligning 5 shots of up to 24 MP; the first run is given 375 s`), `<what the first run said>; running the alignment once more with -t 5` before the second run starts (it may take as long as the first), then either `<what the first run said>; the alignment was retried with -t 5, which worked` and the job goes on, or, with the bracket left as it is, `<what the first run said>; the retry with -t 5 failed too (<what the second said>)` (`timed out too` when the second ran out of time). What the first run said reads like `align_image_stack exited with code 255: <its last line>`, `align_image_stack timed out after 374400ms` (the first run's own bound, here for 5 shots of 24 MP; `1200000ms` when the sizes could not be read and for the retry; the "375 s" of the line before is the same 374.4 s, rounded up) or `align_image_stack wrote 2 aligned pictures for 3`. If both runs leave the bracket as it is, AIM's own count check and the tool's words are what the log carries (below).

**What is left as it is.** The originals go on, there is no stack and no failure, and the job log says why, when:

- the camera says the bracket had more shots than are here (a card swapped mid-series, a missed file), or fewer than two
  different shots are left once a RAW+JPEG pair counts as one;
- the shots are marked as an exposure bracket (use the HDR merge for those);
- a shot gives no picture the tools can read (a RAW with no embedded JPEG, a HEIC or another format `enfuse` cannot decode);
  the log names the file;
- `align_image_stack` cannot align the shots (too few matching details in a featureless scene, say) or runs longer than 20
  minutes; the log carries the tool's own words. A tripod bracket that does not align is not stacked unaligned; the originals
  are there to stack by hand.

Because nothing is consumed in those cases, "Keep the original" off does not discard them either. The metadata copy is the last
step: if ExifTool cannot copy the first shot's best source onto the stack, the shot's JPEG gives it instead (the log says so), and
if no file of the shot can be copied the job log gets a warning and the stack is kept without it.

**Failures** are per bracket, like every grouped transform's: a shot that is gone from the card, or an `enfuse` that fails,
fails all of the bracket's files; the originals go on and the job ends `partial`. A half-made stack is removed, as is one from
a cancelled job. If a tool is missing from the image, the bracket fails with "align_image_stack not found" or "enfuse not found".

**Work files.** The intermediates (the aligned TIFFs, as large as the shots, and any extracted previews) are in
`<work dir>/focus-stack-<instance>/…/<name>.stacked.<jpg|tif>.work`, removed when the bracket is done. Plan for room for one
bracket's aligned shots in the work directory.

**What to check on your own files.** Put one bracket from each camera through it and look at the result at full size: the whole
subject should be sharp, with no halo or ghost where it meets a blurred background (the usual faults of a stack), the date and
camera those of the first shot, and the picture upright. A subject that moved between the shots shows as a smear; a stack
cannot fix that.

## Pro cameras: sidecars and proxies

A pro camera writes more than the clip: a metadata file, a thumbnail, a GPS track, sometimes a low-resolution
proxy, often in a folder of their own. AIM pairs each such file with its clip by the table below, case-insensitively
(a card is FAT or exFAT), and the pair travels together. A file that pairs is not a media file of its own: its row is
`ignored` with the reason `sidecar` (even when its type is one the job imports, a proxy `.MP4` or a P2 audio `.MXF`),
it is not counted as an imported file, and it is not in the dedupe index. A file that pairs with nothing is as it
was: an importable one (a lone proxy) is imported, any other is `ignored` as a `file_type`.

| Device | Clip | Pairs with |
| --- | --- | --- |
| Any | `<stem>.<ext>` | `<stem>.xmp`, `<stem>.wav` in the same folder |
| Sony XAVC S | `PRIVATE/M4ROOT/CLIP/C0001.MP4` | `CLIP/C0001M01.XML`; proxy `SUB/C0001S03.MP4` (`S01` to `S99`) |
| Sony XDCAM | `XDROOT/Clip/C0001.MXF` | `Clip/C0001M01.XML`; proxy `Sub/C0001S01.MP4` |
| Canon Cinema EOS | `<clip>.MXF` | `<clip>.XML` in the same folder |
| Panasonic P2 | `CONTENTS/VIDEO/0001AB.MXF` | `CLIP/0001AB.XML`, `AUDIO/0001AB<nn>.MXF`, `ICON/0001AB.BMP`; proxy `PROXY/0001AB.MP4` |
| GoPro | `GX010001.MP4` (or `GH`) | `GX010001.THM`; proxy `GL010001.LRV` (an older model: `<stem>.LRV`) |
| DJI | `DJI_0001.MP4` | `DJI_0001.SRT`; proxy `DJI_0001.LRF` |
| Blackmagic | `<clip>.braw` | `<clip>.sidecar` |
| iPhone | `IMG_0001.HEIC` | `IMG_0001.AAE` |
| RED | `A001_C001_0101XX_001.R3D` | `A001_C001_0101XX.RMD`, beside the segments or in the `.RDM` folder; the clip's other segments are plain files |

- The Sony and P2 rows match wherever the camera's folders sit, so a card copied into a drop folder under other folders
  pairs too.
- The clip is the photo or video the job imports; a sidecar is never the clip of another. A clip already imported
  keeps its sidecars as `ignored` (`sidecar`) rows and lists none.
- A clip lists its sidecars on every card, camera, drop folder and browser upload. In an upload the sidecars the pick holds
  (an `.xmp` beside its RAW, a voice memo beside its photo, a camera proxy) are sent with their clip and copied beside it as on
  a card; a sidecar whose photo or clip was already imported is not sent. If the pick holds two files of one path (two picked
  folders flattened), or a clip whose path is held twice, their sidecars cannot be told apart: they are not sent and the panel
  says "sidecars picked more than once under one path". An essential audio channel of such a clip is not sent either, so those clips fail with the essential error rather than import without their audio, and the panel adds "a clip that needs one (a P2
  audio channel) will fail without it". The job log gets a warning line for each such sidecar, `Sidecar <relpath> or its file
  was picked more than once under one path; it is not sent` (with "and its clips fail without it" for an essential one). Whether they are copied is each exporter's `sidecars` option, except for the essential ones. The camera's proxy is marked on its clip (`cameraProxy`), so
  the planned proxy transform can use it instead of encoding one.
- On a Blackmagic card the `.sidecar` is at the top level, outside every camera folder; it is kept with its `.braw`.
  A top-level file that pairs with nothing is still not listed.
- Essential files: a P2 clip's `AUDIO/*.MXF` channels are the clip's own audio, not an extra, so the Folder and rclone
  exporters copy them with the clip even when their `sidecars` option is off (the default), read each Folder copy back
  under any `verify` but `off`, and the scan still keeps them out of the media (`ignored`, `sidecar`). The P2 `CLIP`
  XML, `ICON` and `PROXY` stay optional. Nothing else in the table is essential. Their sizes count in the job's
  bytes and in the free-space check of every destination that copies them. An essential file that cannot be copied
  (no room, a failed read-back, gone from the card) makes the clip `failed` for that destination, with the reason as
  the error, so the job is `partial` and Retry copies the file; a failed optional sidecar is a warning only. When the
  channel's name in the destination is held by another file of a different size (another card's, an earlier import), the
  channel takes the next free `_n` (`0001AB00_1.MXF`, Folder and rclone alike) instead of failing the clip; an optional
  sidecar in that place is a warning that names the file that holds the name. In a
  browser upload the audio channel is the clip's sidecar, as on a card.
- Copying: the Folder and rclone exporters copy the others when their `sidecars` option is on. An upload's sidecars are sent
  whatever the options say; with `sidecars` off they are received and left out, as on a card. Each lands beside the
  clip's copy. A sidecar with the clip's own name (`.xmp`, `.XML`, `.THM`, `.SRT`, `.AAE`, `.sidecar`, a P2
  `CLIP/0001AB.XML`) is renamed with the clip, so a layout that renames the clip renames it; one with a name of its
  own (Sony's `C0001M01.XML` and `C0001S03.MP4`, GoPro's `GL010001.LRV`, a P2 audio channel) keeps it. When the
  clip's name was taken and it became `<name>_1`, such a sidecar becomes `<name>_1` too, so the pair stays together.
  The sidecar is read from its own place on the card (or the camera download) first; only when that is gone is it
  taken from beside the copy an earlier exporter wrote, under the name that exporter gave it (`_1` included), never
  under the bare name another card's file may have taken. One found nowhere is a warning in the job log.
  The card's own folder structure is not kept by a date layout: a P2 card needs the
  [card mirror](#the-card-mirror-a-cards-whole-tree) to be read as P2 again.
- A camera job downloads a clip's sidecars from their folders along with it (see
  [Importing from a camera](#importing-from-a-camera)).
- Browser uploads: the check call pairs the pick the way the job's scan does, so a voice memo, an `.xmp` or a camera proxy whose
  clip is in the pick is sent with it as its sidecar. A `.wav` picked without its photo is a recording of its own and is sent;
  an `.xmp` with no photo in the pick is ignored as a file type. A clip path picked twice makes its sidecars ambiguous even
  when one of the two files was imported by an earlier job: the sidecar is not sent and the check says `sidecars picked more
  than once under one path`.

## The card mirror: a card's whole tree

A date layout files each photo and clip by its date. A pro workflow often wants the opposite: the card exactly as the
camera wrote it, so the editing software, a P2 or XDCAM browser or an archive can read it. Choose the **Card mirror**
preset in Settings for a Folder instance.

- Layout: `<root>/<import date> <card>/<the card's own folders>/<file>`, for example
  `/import/2026-10-23 Card A/PRIVATE/M4ROOT/CLIP/C0001.MP4`. The import date is the date the job started, so a card
  imported on another day lands in a new folder, and a card that gained files since an earlier import (the same day)
  copies only the new ones into the same folder. The folder template is `{import_date} {card}/{card_path}`;
  `{card_path}` is the file's folder on the card and is a token you can use in any template.
- Everything the card has under its camera folders comes along: the clips, every sidecar and proxy, each at its own
  folder (a P2 card's `CLIP`, `AUDIO`, `ICON` and `PROXY`; Sony's `SUB`), and the **support files** (Sony's
  `MEDIAPRO.XML`, P2's `LASTCLIP.TXT`, an AVCHD card's playlists and index, a Canon `.CIF`), which the other layouts
  leave out, and the regular files at the card's root beside the camera folders (P2's `LASTCLIP.TXT`, which sits
  next to `CONTENTS`). A spanned clip (P2, XF-AVC, AVCHD, GoPro chapters, RED segments) stays together. A hidden
  file and a card with no camera folder at its root are not copied, and with **Only camera folders** on (the default)
  neither is a folder outside the camera folders.
- With **Only camera folders** off (in Settings, or in the card's rules on the Cards page), the whole card is the tree:
  every file that is not hidden is copied at its own place, so the mirror is complete even for a camera whose files
  sit outside the camera folders (Sony's `MP_ROOT` and `AVF_INFO`). A drop folder or an upload is not affected: the
  setting applies to a card with camera folders.
- A card copied into a subfolder of a drop card (`holiday/Trip/DCIM/…`) is a card of its own: the subfolder holding
  its camera folders counts as the card's top level, so the regular files beside the camera folders
  (`holiday/Trip/NOTES.TXT`) and the files inside them are copied like a card's. A folder with no camera folder in it
  is not a card, and a file in a folder beside the camera folders (`holiday/Trip/other/…`) is not copied. This holds for
  a drop folder only.
- The **Copy every file of the card** option (`copy_all_files`) is what copies the sidecars and the support files.
  Choosing the preset turns it on; you can turn it off (the preset then keeps the tree for the clips and their
  essential audio files only) or turn it on under another preset. The support files are copied only by a layout that
  holds `{card_path}`, the Card mirror or a template of your own with it: under a date layout they are not copied (the
  sidecars still are), and the job log says so once for the instance (`<name>: support files are copied only by a
  card-mirror layout; N skipped`) — in the first job that finds the files; N counts only the support files the card
  has not shown before, so a second import of the unchanged card adds no such line. The files are listed as `ignored`
  with the reason `support` as always.
- Turning `copy_all_files` on later fetches sidecars only for clips imported from then on: a clip already imported to
  that instance without its sidecars is not imported again, so it never gets them (the same as turning `sidecars` on).
  Support files are different: the instance has no record of them yet, so the next import of the card copies them.
- Under a template with a date token and `{card_path}`, a support file with no usable date (a modified time before
  1990) lands in the unknown-date folder, as a media file with no date does, without its folders on the card.
- A filter on `{card_path}` applies to each folder of the path: `{card_path|slug}` keeps the card's folders as separate
  levels, and `{card_path|default:Root}` supplies a folder only at the card's root, where the path is empty.
- Under a template of your own with `{card_path}` and a RAW subfolder, a RAW clip's sidecars follow it into the RAW
  folder, and under the kind folders a video clip's go in `Videos/`, beside the clip.
- A card read error on a support file is `failed` / `read_error` like a media file's and is not retried; a copy that
  fails for another reason (a checksum mismatch, a full disk) is `failed` / `support` and Retry copies it.
- The preset ignores `videos_root`, `audio_root`, `split_kind` and the RAW subfolder, and Settings hides them while it
  is chosen: the tree is copied whole under `root`.
- A second import of the same card copies nothing, support files included. Another Folder instance of the same job
  with a date layout receives no support file, whatever its `copy_all_files` says.
- A support file is verified (`verify`), counts in the manifest (`write_manifest`) and in the job's bytes and the
  destination's free-space check like a clip. The job's Files tab lists it as `ignored` with the reason `support`, and
  it is never a photo, video or audio, a thumbnail or a catalogue entry (nor a sample file in the layout preview, nor a
  verified file in the job's counts). If its copy fails, the job is `partial` and Retry copies it (not for an instance
  whose layout is no card mirror any more: Retry leaves the file alone and logs the same line). A job that copied
  the whole card ends with the bytes it moved equal to its total: the sidecars and support files that landed are in
  the bytes done as well as the clips; a file that failed or was found at the destination leaves its bytes out.
- rclone also takes the preset: a clip and its sidecars land in the card's tree, but rclone has no
  `copy_all_files`, so it copies no support file.

## Audio recorders

A field recorder is a card like any other: AIM reads it read-only and imports what it has not imported before.

- The folders it walks, besides the camera ones: `FOLDER01` to `FOLDER10` (Zoom H1n, H2n, H5, H6 and the
  F-series write each project in the folder you chose), `STEREO`, `4CH` and `MULTI` (Zoom H4n and H5 mode
  folders, which hold `FOLDER01` and so on). A card with none of them and none of the camera folders is not a
  camera card while "Only camera folders" is on.
- A Tascam DR card (DR-05, DR-40) keeps its takes in `MUSIC`, which is not a known camera folder: every phone, USB
  stick and MP3 player has one, and its music library would import under the defaults (`mp3` and `m4a` are default
  types). Press **Import ▾** on its Dashboard row (it reads `No camera folders`) to read the whole card: a manual
  import of such a card, each time you press it, runs with "Only camera folders" off for that job. To have every import
  read the whole card, turn that rule off for the card in its rules on the Cards page; the same goes for any recorder
  that writes elsewhere.
- `wav`, `bwf`, `flac`, `mp3` and `m4a` import by default. A Broadcast Wave is dated from its `bext`
  origination date and time; any other audio file takes its modified time. An m4a carries a zoneless QuickTime date,
  which is UTC: AIM reads it as UTC and shows it in the worker's time zone, as a video's is (ExifTool gives the date no
  zone for audio, so AIM supplies the UTC).
- A `.wav` beside a photo or video with the same name (a camera's voice memo, `DSC00001.JPG` with
  `DSC00001.WAV`) stays that file's sidecar, copied with it when the folder exporter's `sidecars` is on, and is
  never imported as audio of its own, whether or not sidecars are copied. A `.wav` with no such partner is audio.
- Audio goes to the folder exporter's `audio_root` (see [Destinations](#destinations)). Immich takes no audio: an
  Immich instance is never handed a recording, and a job whose files only Immich could take ends `success`,
  with those files `skipped` for the reason `not_taken`. Add a Folder or rclone instance to keep them. An instance that
  has no file to take in a job is not validated; it shows `skipped` on the dashboard and the job log says
  `<name>: skipped — no file of this job is its to take`.
- The Summary tiles read "Photos / videos / audio". Settings > Transforms offers an Audio box beside Photos and
  Videos; a new transform leaves it off.

## Cameras (PTP/MTP)

Cameras, and phones in file-transfer mode, come into AIM through three sources. They share one set of rules (the camera core, `apps/worker/src/sources/camera/core.ts`: ids, the camera-folder rule, the busy and
unreachable back-offs, batches, path safety, the duplicate and `.part` rules below) and differ only in how they talk to the camera:

| Source | Where | How it reads the camera | Added to a new install |
| --- | --- | --- | --- |
| **Camera (PTP/MTP)** (`ptp`) | Linux | `gphoto2`, over USB, and over PTP/IP for the addresses in its own list | yes, as `Camera` |
| **Camera (USB)** (`wpd`) | Windows | Windows Portable Devices, through the device helper ([below](#cameras-over-usb-on-windows)) | yes, as `Camera`; an install made before 1.18.3 has to add it |
| **Network camera** (`ptpip`) | every system | PTP/IP, by address, with a client written inside AIM and no program ([below](#network-cameras-ptpip)) | no |

**None of the three has been tried on a real camera or phone.** What exists is tests: `gphoto2` is exercised through a fake `gphoto2` script, the USB camera through a fake helper and, on Windows, the real helper
against a machine with no device, and the network camera through a camera stand-in written from the PTP/IP packet layouts. The hardware checks are in
[testing.md](testing.md#the-desktop-app).

- The Linux bullets below that name `gphoto2` are about the Camera (PTP/MTP) source; the rest (ids, names, the camera-folder rule, importing, two slots) hold for all three.
- The camera source (the `ptp` instance, on by default on Linux) polls while `gphoto2` is on `PATH` and
  `AIM_FAKE_DEVICES` is unset. `AIM_PTP=1` polls it in any case. Without `gphoto2` it lists nothing
  and the log says so once.
- A camera's id is `ptp-<serial>`, whichever source read it. A camera that reports no serial number is `ptp-<model>-<port>`,
  which changes when it is plugged into another port (over USB on Windows the port is a digest of the device's path, `wpd:<16 hex digits>`).
  The three sources give one camera one id, so its card, nickname, rules and history carry from one source to another; what that means for
  files already imported is under [Switching a camera between sources](#switching-a-camera-between-sources).
- A camera's card shows its name, not its id: the make and model `gphoto2 --summary` reports, without the
  maker's company suffix (`Sony Corporation` and `ZV-E10` give `Sony ZV-E10`), else the model `--auto-detect`
  printed, else the id. The other two sources name a camera the same way from what the camera reports about itself. The name is set at each detection, so a card seen before takes it at its next plug.
  The id, history and rules keep their key, and a nickname still wins.
- "Only camera folders" applies to a camera only when its store holds a known camera folder (`DCIM`,
  `PRIVATE/M4ROOT`, … as for a card). A phone, a Canon or a Nikon then gives its camera folders and never
  `Download` or `Screenshots`; a device whose listing holds none is read whole, and a camera is never "No
  camera folders". One known camera folder anywhere in the store keeps the rule for the whole device, and an empty
  `DCIM` counts (AIM reads the folder names the listing prints), so a phone's `Download` is never read while it
  has a `DCIM`. A Sony in MTP mode lists its card as `<date>/<file>` folders with no `DCIM`, so all of it is
  imported. A card in a reader keeps the strict rule.
- A Sony camera's USB mode decides what AIM sees: Mass Storage presents a card reader (AIM mounts it as a
  card), MTP is this source, and PC Remote lists no files.
- AIM runs `gphoto2` with `LC_ALL=C`, so its messages in the log are in English.
- AIM never deletes, uploads, configures or captures on a camera. For the two sources written inside AIM that is built in, not only promised: the network camera's client has nine operations and refuses any other
  code before a byte is sent, and the USB camera's helper opens a device for reading only, reads files from streams opened for reading and sends no command that writes, formats or deletes; a test of each source file fails on the names of such calls.
- **File names.** A camera file whose folder or name is not a safe path is listed with the read error `unsafe path` and is never fetched. On Windows that includes a name Windows cannot hold (`:`, `<>"|?*`,
  a control character, a trailing dot or space, a device name such as `NUL` or `CON.jpg`); on Linux the same name is legal and imports. Where a source writes each file as `<name>.part` and renames it (the USB camera and
  the network camera), a camera file whose own name ends in `.part` is refused (`reserved name`), and a second file whose folder and name differ from an earlier one's only by case or Unicode form (on Windows and macOS) is refused (`duplicate name`; the first listed is the one that imports), because it
  could be written over the first. Refusing one file is the safe side; the rest of the card imports.

### "Camera busy or locked"

A camera shows `Camera busy or locked` when `gphoto2` cannot claim it.

- Unlock the phone and choose "File transfer" (MTP) in its USB prompt.
- Stop whatever on the host has claimed the camera: a desktop's gvfs volume monitor or a photo app.
  See [deploy.md](deploy.md#headless-host-automount-and-cameras).
- In the Linux desktop app AIM does the first of those itself, before it claims a USB camera: it asks the desktop to let go (`gio mount -li`, then `gio mount -u <address>` for the `gphoto2://` and `mtp://` mounts of that camera only, told apart by the USB bus and device of the mounted volume or the `[usb:<bus>,<device>]` of an older address; a phone or another camera the desktop has open stays open, and a mount whose camera cannot be told is left alone with one line in the log; then one more try). A camera still held shows `AIM cannot open the camera: <program> (pid N) is using it. Close that program and try again.`, with the program the system names and no signal sent. One the signed-in user may not open at all shows `AIM cannot open the camera: this system does not let your user use it. The one-time fix is in AIM's docs: deploy, "Cameras on Linux".`, and no retry follows: the fix is a udev rule ([deploy.md](deploy.md#cameras-on-linux)).
- A camera whose `--summary` is busy is asked again on every poll, and is picked up as soon as it
  answers.
- A camera that answers `--summary` but whose file listing is busy is asked again after 30
  seconds, then after 60, 120 and 300 seconds while its listing stays busy. Until then it stays
  `Camera busy or locked`, and no import starts.
- **A camera that turns busy in the middle of a download** (a USB camera that answers "I/O in
  progress", for one) is waited for, on every system and for every kind of camera (USB, a phone and
  a network camera). The files that already landed stay; AIM waits 1, 2, 4, 8 and 16 seconds, then
  30 seconds each time, and asks for the files that are left. It gives up when 2 minutes have passed
  since the busy answer that began the wait with no file landing: each file left then reads
  `Download failed: the camera stayed busy for 2 minutes: <detail>`. The 2 minutes are one for the
  whole import, not for each batch of files: once they have run out, every file still waiting fails
  at once with the same words, so the import ends about 2 minutes after the camera went busy, and a
  Retry fetches those files later. A file that lands ends the
  wait, and a later busy answer begins a new one, with the pauses from 1 second again. A cancel, or
  unplugging the camera, ends a wait at once (the files left read `Download failed: Cancelled`). The
  server's own log has a line for each wait (`camera <name>: busy while downloading; trying the <n>
  files left again in <s> s`) and one when it gives up (`camera <name>: still busy after 2 minutes;
  <n> files not downloaded`); the job's log has the first busy answer of a wait (`The camera is busy; AIM tries again for up to 2 minutes`, once for each wait) and the files' own text. gphoto2's `-110` ("I/O in
  progress") and `-7` ("PTP I/O Error") during a download count as busy.
- Re-plug it if it stays busy. A re-plugged camera is asked at once.
- A camera that is busy when first seen is listed under `ptp-<model>-<port>`, without its card
  settings. Once it answers, it is listed under `ptp-<serial>`.

### Network cameras (PTP/IP)

A camera on Wi-Fi or Ethernet is added by address, in one of two sources. On Linux the Camera (PTP/MTP) source has a list for it: Settings → Sources → the camera instance →
**Network cameras**. Enter `host` or `host:port`, one address per line (the field is a list; a list
saved earlier as text, with commas, reads as the same list); IPv6 as `[address]:port`. AIM polls each
with `gphoto2 --port ptpip:<address> --summary`, and from there the
camera is a camera like any other: the same folders check, downloads, one job at a time. USB cameras
need no entry. An address another camera instance already lists is refused when you save.

**The Network camera source** (`ptpip`, from 1.18.3) is the same idea on every system, Windows included, with no `gphoto2`: AIM speaks PTP/IP to the camera itself. Add it under Settings → Sources → Add source →
**Network camera** (no install has one until you do), and enter the same addresses (`host`, or `host:port`; port 15740 unless given) and the same **Re-probe idle network cameras after (s)**. Everything above and
below about a network camera's behaviour holds for it: the card, its name and id (`ptp-<serial>`), the folders check, the busy and unreachable states and their back-off, one job at a time. **It has not been tried on any camera.** What differs:

- **It never writes.** Its client has nine operations (GetDeviceInfo, OpenSession, CloseSession, GetStorageIDs, GetStorageInfo, GetObjectHandles, GetObjectInfo, GetObject and GetObjectPropValue) and refuses any
  other code before it leaves, so a camera's card is read-only to AIM by construction. It runs no step that a camera maker added to the protocol; what each maker needs is in
  [Network cameras: what each maker needs](#network-cameras-what-each-maker-needs), where Sony and a current Nikon Z are recorded as "not supported over the network; use USB" and Canon as untried.
- **The camera must be in its network transfer mode**, on the same network as AIM, awake, and not held by another program: most cameras hold one connection at a time, so a camera that another app is connected to reads "Camera busy or locked". AIM connects out; nothing listens for the camera.
  A camera that asks the user to approve a new connection shows "AIM" as the computer's name. It does not answer within 10 seconds for the whole connection step (connect, handshake, device information, session) reads "Camera not reachable", and is asked again after 30 seconds, then 60, 120 and 300, as above.
- **The pairing key stays.** The camera knows AIM by a number AIM made for it, kept with the camera's card (in the card's stored state, as `{"ptpip":{"guid","port"}}`; it crosses the network in clear and is not a secret), so after a restart of AIM the camera does not ask to pair again. **Forget history** on the card keeps it (decided: the camera does not ask to pair again after it);
  **Delete card** removes it, in the running AIM too: the next connection presents a NEW number, as after a restart (a connection already open when the card is deleted finishes with the old one, and the new number is stored with the new card when the camera is listed again). A store that is busy or locked for a moment, when the number is saved or when AIM asks whether the card is still there, is logged (`ptpip: <address>: the GUID could not be offered to the store (...); this connection goes on` for the save, `ptpip: <address>: the store could not be asked for the GUID (...); this connection goes on with the one in use` for the question whether the card's row has gone) and never fails a connection that works; a store that fails before the number has ever been saved fails that connection and closes its session. At each connection's identify AIM logs once, and again only when it changes, what the camera says it is: `ptpip: <address> says its maker is "..." and its model "...", with vendor extension 0x... "..."` (no serial number), for the first hardware check to read. Two AIM installs that present the same number to one camera look like one computer to it, and the second may be refused as busy while the first is connected.
- **Dates are the camera's clock.** A file's date is read as the camera's wall-clock time, as if it were UTC, whatever zone the camera's text carries and whatever zone the PC is in: that is the LISTING's time, which is part of the history key (volume, path, size, time), so a file has the same key on every machine and through every source. The COPY's own time is the instant at which the worker's zone (`TZ`) shows that wall clock, so the date folder, the file name and the destination's "Date modified" show the camera's wall clock through every source (through USB and the network they were shifted by the PC's UTC offset before `v1.18.4`; through `gphoto2` they were right). A wall clock the zone skips (02:30 where the clocks go from 02:00 to 03:00) is shown an hour later, on the same calendar day (a skipped hour that ends at midnight keeps the clock on its own day), and one the zone shows twice gets its first instant; this assumes the camera's clock follows the change or not at all, and nothing else. A date that does not exist, or one before 1970,
  gives no date at all (a file listed with time 0, as `gphoto2` lists them); if the camera gives one later the file is imported again rather than skipped by a wrong match.
- **Sizes.** A file's size is the camera's 64-bit object size when it offers one, else the 32-bit size of its object information; a size the camera cannot say (all ones) is kept as that stable value and the copy is checked against the size the camera announces at the start of the data. A clip of 4 GiB or more arrives whole:
  a test sends a sparse object of 4 GiB and one byte through the real client and checks its size and hash.
- **Limits, every one of which fails the card with a message and never shows a short list as the whole card.** The listing must finish within 30 minutes (a card of about 50,000 files can be too big for a slow link: two requests per file, and it then reads "Camera not reachable", which is the wrong wording for a card that is merely too large); one answer may hold at most
  100,000 object handles; at most 200,000 files and folders are read; folders nest at most 64 deep. A camera that answers "everything" to the first request with a short list is walked folder by folder, and one that refuses reads "The camera refused GetObjectHandles" with its response code. A camera that lists a folder without its files and also reports the folder empty cannot be told from an empty folder: if a count looks wrong, open the card on a computer and compare the files in each folder.
- **A copy ends** when the camera sends less than 32 KiB a second on average over 60 seconds, or says nothing for 30 seconds, or closes the connection; the file is then an error ("The camera closed the connection", "did not answer in time"), no `.part` or short file is left, and a dropped connection is reopened up to three times within one batch. A slow disk on the PC never ends a copy.
  A **Cancel** stops a listing at once and a copy through the protocol's own cancel; if the camera keeps sending for 2 seconds, the connection is closed.
- **One session per step.** AIM opens a session for each identify, listing and batch and closes it, so a camera that asks to approve every connection asks more often.
- **The same address cannot be on both** the Camera (PTP/MTP) list and a Network camera that are enabled (the same host and port, the port left out meaning 15740): Settings refuses the save.

- Find the camera's address in its network menu, or in the router's client list. Give it a fixed
  address (a DHCP reservation), or use its host name, because a changed address is a different,
  silent camera.
- The camera must be awake and on the same network as AIM. In a container that means a network the
  camera can be reached from; `network_mode: host` is not needed, but the container has to route to
  the camera's subnet.
- A camera that does not answer shows `Camera not reachable`, with its address as the name. It is
  asked again after 30 seconds, then 60, 120 and 300 while it stays silent, and the log has one line
  when the silence begins and one when it ends. It raises no error notification. When it answers, it
  is imported as if just plugged in.
- AIM has no USB port to watch for a network camera, so an idle one (no job running; not busy or
  unreachable) is asked again every **Re-probe idle network cameras after (s)** seconds after its
  last answer (`reprobe_s` on the camera instance: 300 by default, 60 to 3600). That is a camera whose
  import is `Done`, one that turned out not to be a camera, one that failed, and one shown as
  `Waiting` (auto-import off, no destinations, or a new card held for its rules), whose session from
  the check does not keep it from being asked. One that answers as before changes nothing, a waiting
  camera stays waiting. One that is silent is held as `Camera not reachable`, a waiting camera lets
  go of its session, and it is asked again on the back-off above; when it answers, it is checked and
  imported as if just plugged in. A camera that is asleep when a probe comes is therefore
  imported within about the interval after waking, and one that never sleeps is asked once every
  interval (with the default, about as often as a silent one is tried). A camera that sleeps and
  wakes again between two probes is never seen silent: it answers as before, so nothing new is
  noticed until you import by hand. Nothing is asked while a job runs or while the camera is held
  busy. Asking a camera that sleeps may wake it; a longer interval asks less often.
- A network camera another program holds (its `--summary` answers busy) and that AIM has not seen
  answer yet is not asked on every poll: it waits the same back-off, 30 seconds and up to 300. Only
  one `--summary` runs on a camera at a time, so a poll and an import never read each other as busy.
- Some makers refuse a PTP/IP client until the camera has been paired with the computer once. AIM
  cannot pair. What the makers' own documentation says:
  - Canon (EOS Utility, "Connect to EOS Utility" in the camera's wireless menu): on the computer,
    EOS Utility's "Pairing over Wi-Fi/LAN" step selects the camera and pairs it
    ([Canon: Connecting to EOS Utility](https://cam.start.canon/en/C026/manual/html/UG-07_Network_0050.html)).
  - Nikon Z (Network menu → Connect to computer): the camera must first be paired with a computer
    using Nikon's Wireless Transmitter Utility, which asks for the authentication code the camera
    shows ([Nikon Z 30 manual](https://onlinemanual.nikonimglib.com/z30/en/10-02.html)).
  - Sony: no pairing step is verified, and the Network camera source records Sony as "not supported over the network; use USB" ([the maker table](#network-cameras-what-each-maker-needs)).
  - Not verified for any maker: whether a camera paired for the maker's software lets AIM's client (or `gphoto2`, a different one) in, and how long a pairing lasts. No hardware check has settled it
    (the network camera check in [testing.md](testing.md#the-desktop-app) is the first that would); a camera that stays `Camera not reachable` with the right
    address and the right network is the sign that it refuses the client.
- IPv6 and non-default ports are passed to `gphoto2` as written and have not been tried on a camera.

### Cameras over USB on Windows

On Windows the **Camera (USB)** source (`wpd`) reads a camera, or a phone in file-transfer mode, plugged in over USB, through Windows Portable Devices. It asks the second copy of `aim-helper.exe`, the device helper
that also serves the card reader ([architecture.md](architecture.md#the-device-helper)), and needs nothing installed. The type has no settings of its own: every device that speaks PTP or MTP is a camera, and one can be ignored per card as any card can. **It has not been tried on any real
camera or phone.**

- **Which devices.** A device whose Windows protocol is PTP or MTP. A camera set to its card-reader (mass storage) mode, a card reader and a USB stick are the **Card reader** source's and are never listed here, so no card shows twice. Set the camera to PTP or MTP (file transfer).
- **Which files.** The files under each storage of the device that has a `DCIM` folder at its top (any case). **A device on which NO storage has a `DCIM` is read whole**, every storage, as the Linux Camera (PTP/MTP) reads a device with no known camera folder (since `v1.18.4`; `v1.18.3` listed nothing for it): a Sony in MTP mode, which lists date folders, now imports over this source. A device with a `DCIM` on some storage still lists only the storages that have one. The camera-folder rule ("Only camera folders") then applies as for any card. The log tells the cases apart: `wpd: <model>: The device shows no storage: it is locked, has no card, or is in use by another program` (a locked phone, a camera with no card, a device another program holds: it reads busy, see below) and `wpd: <model> shows N storages and no file on them: nothing to import from it` (or `wpd: <model> shows N storages, none with a DCIM folder, and no file on any of them: nothing to import from it` when the device was read whole). A phone with no `DCIM` is walked file by file, one property read per object: minutes on a large phone. None of it has been tried on a device.
- **A new Windows install has a source called Camera; an install made before this release has none until you add one:** Settings, Sources, Add source, **Camera (USB)**. If `aim-helper.exe` is missing, the card reader and the camera are both unlisted and the worker raises its one alert about the helper; Settings, Tools shows `aim-helper` as "Missing from this AIM build", needed by Card reader and Camera (USB), and saving with such a source on warns
  "<name> is on but needs aim-helper, which is missing from this AIM build." A helper older than this release (no camera commands) leaves the source unusable: it is reported once, "The Windows helper (aim-helper.exe) is older than this AIM and cannot read USB cameras; build AIM again to replace it". Tools can not tell: it looks for the file, not for what it can do.
- **A phone must be unlocked** while AIM reads it; a locked phone shows as a busy card ("Camera busy or locked") and imports nothing until it is unlocked, when it becomes a normal card on a following poll. Two different waits apply. A device that Windows refused to OPEN is opened again by the idle poll at most every 10 seconds (a copy or a listing you start is never held back by that wait). A phone that opens but shows NO storage reads busy as well, because AIM cannot tell a locked phone from a camera with no card, and busy is what makes it look again after the 30, 60, 120 and 300 second back-off or a re-plug (a camera with no card therefore reads "Camera busy or locked" rather than empty: this is a judgement call). A camera another program is using (Windows Photos' import, a maker's app, another importer) is busy the same way: close it and AIM reads the camera.
  A phone locked during a copy ends the copy "busy" if the helper's check of the whole device fails, and otherwise shows as a run of per-file errors. When the copy ends "busy", the file that was being copied at that moment is not failed: it is asked for again with the files after it, like the others, under the wait described in [Camera busy or locked](#camera-busy-or-locked) (so a camera that is busy for a moment no longer loses a file for each busy answer).
- **Nothing is written to the camera**, by design (by construction and by tests with a stand-in; what only a real camera can show is in [testing.md](testing.md#the-desktop-app)): not even a "last connected" mark. If you pull the cable during an import, the files already copied should stay, the file in flight and the rest fail with "The camera was disconnected" (job page: "Download failed: The camera was disconnected"; since `1.19.25`, before it Windows' own text reached the page), no `.part` is left in the job's work folder, the card goes at the next poll, and the next import copies only what is left.
- **What a file that fails says (since `1.19.25`).** A file that fails while the camera is still connected gets plain words on the job's page, never Windows' text: "the camera stopped giving this file's data after N bytes", "the camera could not read this file", "the camera stopped answering for this file", "the camera would not give this file: it may be protected, or in use by another program" (one file refused with Busy while the camera still answers; Windows' code is in the log), "the camera is locked or in use by another program" (the whole camera is locked or busy) or "AIM could not read this file from the camera", and, for the other single-file failures, when the helper's own check shows the device is still there, "(the device itself is still connected and answering, so only this file failed)". A file the helper's check finds the camera gone under says "The camera was disconnected". Windows' own text ("A device attached to the system is not functioning. (Exception from HRESULT: 0x8007001F)") is in AIM's log, in a line `wpd: <path>: <words> (<Windows' text>)`, and nowhere else. This needs the new `aim-helper.exe` of `1.19.25`: the helper now says `detail` (Windows' text) and `gone` (the device is gone) on a failed file's event ([architecture.md](architecture.md#the-portable-device-commands)); an older helper still works and its text is shown as before, with only the files after the first gone one worded "The camera was disconnected". Not tried on a real pulled cable since the change: the words are proved on a fake helper and on the helper's own self-test.
- **A cancel** ends the copy within a few seconds ("Cancelled"). If the camera does not answer the cancel, AIM waits 10 seconds and then asks the device helper to restart (never while the card reader may still be ejecting a card, never the helper that holds the job), so later copies are not left "busy"; the user gets one notification, "The Windows helper was restarted (a copy did not answer its cancel).", for that (a helper that dies on its own gives "The Windows helper stopped and was restarted."; a restart after a missing final reply, with every file done, is only logged).
  A camera that is listed stays listed while the helper restarts, and a new one waits for it.
- **A copy is bounded by progress, not by size.** While bytes keep arriving (the `.part` file growing) a copy of any length goes on, so a clip of tens of gigabytes over USB 2 completes; if nothing arrives for 2 minutes the file fails with "The camera did not answer in time" and the camera's line is given back. A clip of 4 GiB or more is supported (sizes are 64-bit through the helper); one whose stream will not open lists with no size and is copied in a batch of its own, checked against the bytes written.
- **Dates and ids.** A file is dated by the camera's own clock, read as the PTP/IP source reads it (as if UTC, whatever zone the PC is in) for the listing and the history, and the copy's own time is the instant at which the worker's zone shows that wall clock (see "Dates are the camera's clock" above). A listed size that differs from the copy's own announcement is that file's error. A helper that loses a device from Windows's list forgets what it knew of it, so a different body that gets the same id is identified afresh. The id is `ptp-<serial>`, as over Linux USB and the network.
- **Two card slots.** A camera with two storages that both hold `DCIM` is listed with the files of both, and a file with the same path on both is read from each (each storage has its own folder in the work folder, so they never meet). Backup-mode twins are then skipped as duplicates by the rules in [Cameras with two card slots](#cameras-with-two-card-slots).
- **The same camera reached two ways.** A camera over USB and over the network at once, or in a reader and over USB, gives the same id: one card is shown and the other is held with "Another connected card has the same ID".

#### Switching a camera between sources

Because the id is the same, a camera that was imported over Linux USB (`gphoto2`) and is now read over Windows USB or the network keeps its card, nickname and rules. Its files are known to the history by path, size and modified time, and `gphoto2` reports a size rounded to a kilobyte and no modified time, while the
other two report the exact size and the camera's time: so **a camera first imported on Linux is read again once on Windows** (every file is downloaded to the work folder again and judged new), and a destination that already holds an identical file skips it as it does for any file imported twice (the job's file rows read `skipped`, "An identical file was already at every destination", as in [the Jobs page](#the-jobs-page-and-a-jobs-page)). This has not been tried with a real camera. One exception to "the id is the same": a camera that reports no serial number is keyed by its address, `ptpip:<host>` through `gphoto2` and `ptpip:<host>:15740` through the PTP/IP source, so its card id differs between the two and each has its own card.

### Importing from a camera

- A camera runs one job at a time, as every card does. A second import answers
  `A job for this card is already queued or running`.
- An auto-import reuses the file list from the camera-folders check if its scan starts within 60 seconds of
  it. After that, the camera is listed again.
- Only the files AIM has not imported before are downloaded, during a `downloading` phase, into
  `/config/work/<job id>`. The directory is deleted when the job ends.
- A downloaded file's sidecars (`.xmp`, `.wav`, and a pro camera's: see
  [Pro cameras](#pro-cameras-sidecars-and-proxies), which may be in another folder) are downloaded with it on every
  camera job, in a retry too, so a folder exporter with `sidecars` on can copy them. A job without one (Immich
  alone, say) downloads them as well and needs the room. One that fails to download is logged,
  `Sidecar <relpath> not downloaded: <error>`, and its file imports as usual.
- Every new file and its sidecars are downloaded before the export starts, so `/config` needs room
  for all of them. Without it, the job fails before the first download with
  `Not enough free space in /config/work/<job id>: need X, Y free`.
- Downloads go in batches of up to 20 files, and up to 256 MiB unless one file is bigger, from one
  camera folder. Progress moves once per batch, with the rate and time left counted from the
  phase's start.
- Expect roughly 10 to 40 MB/s. A card reader is faster for large video dumps.
- Each batch may take 10 minutes, or as long as its files take at 2 MiB/s when that is longer. A
  batch that runs out of time fails the files it did not download, as card read errors.
- A cancel ends the batch in progress: gphoto2 is stopped, the files of that batch that had not landed read
  `Download failed: Cancelled`, and no further batch starts.
- A camera that answers busy in the middle of a batch is waited for, not failed: the files that landed
  stay, and the files left are asked for again after a pause, up to 2 minutes without a file landing
  ([Camera busy or locked](#camera-busy-or-locked)).
- A listed file whose folder or name is not a safe path is not downloaded. It is recorded as a read
  error, `unsafe path`.

### Cameras with two card slots

- A camera that writes to both slots (backup mode) lists each photo twice, under the same name in
  two folders or two storages.
- A file whose content is identical to a file already imported from the same camera body is
  `skipped` with the reason `duplicate`, at every destination: it is copied nowhere, never as a
  `_1` copy, and its row on the Files tab says which file it is identical to ("Identical to
  `DCIM/100A/IMG_0001.JPG`" when no earlier job is named, or "Identical to
  `DCIM/100A/IMG_0001.JPG (job 12)`, already imported" when one is). It counts as skipped and moves no bytes. The first
  of a pair by path is the one imported.
- Content is compared by its XXH128 hash, and only between files of the same size, so a card with
  no twins costs no extra read. A camera over USB is read once: the hash is taken from the copy in
  the work dir. From a card reader the pair is read once more from the card.
- The camera body is the serial number in the file's EXIF (`SerialNumber`, `BodySerialNumber`,
  `InternalSerialNumber` or `CameraSerialNumber`, the first present). A photo with a serial also
  matches an earlier job's file of the same body, so two readers, one per slot, import the shot
  once. A file with no serial (most video, and some cameras' photos) is compared only with the
  other files of its own job, which is what a camera over USB gives you. Make and model do not
  identify a body.
- Two different files that render to the same name in a destination both land: the second takes
  `_1`.
- A checksum and a body are recorded for each file from this version on. Files imported by an
  earlier version have none, so they match nothing until they are imported again. A copy sent to an
  rclone destination alone is read once more at the end of the job so it can be found later; Folder
  and Immich destinations already have the hash.
- A skipped copy counts as imported for later jobs only if the file it is identical to landed. If that
  one failed, the next import of the card (or of the other slot's card) treats the copy as a new file.
- Later imports skip the files of a card already imported, as before: they share one dedupe key, so
  an exporter that has either copy counts as having both.
- A camera's already-imported check is by name and size, so a file re-shot on the same camera with the
  same name and size counts as imported; Forget history on the card imports it again.

## Pro media

What a pro workflow needs beyond a consumer camera's card, in one place. The README's
[Supported devices](../README.md#supported-devices) table lists each device family and the setting that turns its extras
on; the sections it links to hold the detail: [Pro cameras](#pro-cameras-sidecars-and-proxies),
[the card mirror](#the-card-mirror-a-cards-whole-tree), [Audio recorders](#audio-recorders) and
[Cameras with two card slots](#cameras-with-two-card-slots).

### Drives and filesystems

- AIM mounts every drive read-only, as `exfat`, `vfat` (FAT32), `ntfs3` (NTFS), `hfsplus`, `udf` or `iso9660`, after
  `blockdev --setro` (unless something outside AIM holds the partition; [Mounting](#mounting)). Any other filesystem reads `Unsupported filesystem <type>` and is never
  mounted. It never writes to a card.
- A Mac-formatted drive from a Blackmagic camera or an Atomos recorder is HFS+ (Mac OS Extended) when it was formatted
  in the recorder or in Disk Utility as such. It mounts as `hfsplus`, **read-only**, and only where the host's kernel
  has the `hfsplus` module: the container mounts with the host's kernel. `grep hfsplus /proc/filesystems` on the host
  lists it, and `sudo modprobe hfsplus` loads it if it is missing. Without it the drive shows `mount`'s own error.
- Linux has no APFS driver. A volume that `lsblk` or `blkid` reports as `apfs` is not mounted at all: its row reads
  `error` with the message `APFS is not supported`. Format the drive as exFAT in the recorder or camera, which AIM
  reads everywhere, or copy its files over by another route. AIM never formats a drive.
- A drive whose root holds none of the [known camera folders](../README.md#first-run) reads `No camera folders`
  while "Only camera folders" is on. It is left alone: auto-import never starts on it. **Import ▾** on its Dashboard row
  imports everything on the drive, and does so each time you press it (also on a later visit, when the row reads `Safe to
  remove`): a manual import of a drive with no camera folders runs with "Only camera folders" off for that job only. The
  job log says `Camera-folders rule off for this manual import`, the job's **Settings used** shows the rule off, and the
  card's own rules are not changed. A **Retry** of that job reads the drive as it did. A recorder or SSD that always
  writes its clips to the top level of the drive needs the setting off for it, in its rules on the Cards page, so its
  imports start by themselves.
- AIM admits a drive as a card when `lsblk` reports it with a `usb` transport, as hotplug, or as removable. A
  Thunderbolt or PCIe card reader may report none of the three; the first hardware check below settles what to do about
  that. To see what a reader reports, run `lsblk -o NAME,TRAN,HOTPLUG,RM` on the host with a card in it.

### Offloading a pro card

- **Sidecars and proxies**: the Folder and rclone exporters copy a clip's companion files with it when **Copy sidecar
  files** (`sidecars`) is on; a P2 clip's audio channels are always copied.
- **The whole card**: the **Card mirror** preset, with **Copy every file of the card** (`copy_all_files`), copies the camera
  folders' tree and the regular files at the card's top level, each file at its own place, so the maker's own software
  can read the copy. A file in a folder outside the camera folders is not copied while "Only camera folders" is on, and
  a hidden file never is. rclone takes the preset but not `copy_all_files`. The support files are copied only under a
  layout that holds `{card_path}`, and what the options do with them, are under
  [the card mirror](#the-card-mirror-a-cards-whole-tree).
- **Proof of copy**: a Folder destination with `asc_mhl` on writes ASC MHL generations. See
  [Destinations](#destinations).
- **Default types**: `mxf braw r3d crm nev` and the other pro types import by default. A list saved under the earlier
  default is read as the current default; a customised list keeps what it has, and Settings offers to add the types it
  leaves out.

### Hardware checks

The pro-media features above have not been checked against the devices themselves yet. There are three checks; this section says how to run each one and what the device row should read.

- **A Thunderbolt or PCIe CFexpress reader.** Plug in the reader with a card. On the host run
  `lsblk -o NAME,TRAN,HOTPLUG,RM`, then look at the dashboard. The card should appear, which it does when the reader's
  disk reports `usb` as its transport, or hotplug or removable. If it reports none, AIM does not see the card.
- **A Mac-formatted drive from a Blackmagic camera or an Atomos recorder.** Plug in a drive formatted HFS+, then one
  formatted APFS. The HFS+ drive mounts read-only as `hfsplus`. The APFS drive's row reads "APFS is not supported",
  not a mount error.
- **A dual-slot body in backup mode.** Import the camera over USB (PTP) with a card in each slot, and look in the
  Folder destination. Each photo lands once; the second copy is `skipped` as a `duplicate` on the Files tab.

The dual-slot check has two parts. A camera over USB lists each photo twice in one job, and the copy identical to
one already listed is skipped (see [Cameras with two card slots](#cameras-with-two-card-slots)). Two cards plugged
into readers are two jobs: a photo with a body serial in its EXIF is skipped as a duplicate of the other card's, and
a file with no serial is not matched across jobs, so a Folder destination that already holds a file with the same
name, size and hash skips it ([Destinations](#destinations)); what the folder holds after two cards is part of what
the check records.

## Browser uploads

- "Upload photos…" at the head of the Dashboard's device list opens the upload panel in the page.
    "Choose photos…" picks photos, videos and audio, RAW files included, and `.xmp` sidecars; "Choose a folder…" picks a folder,
  on browsers that can (desktop ones), and is not shown on the others.
- Drag and drop: the whole panel is a drop zone. Drop photos, or a whole folder from the file manager, and
  a blue ring shows while they are over the panel. A dropped folder is walked into its sub-folders and
  keeps its paths (`Trip/100CANON/IMG_0001.CR3`), exactly as "Choose a folder…" does; hidden files and
  folders (a name starting with `.`) are left out. Two folders dropped together with the same name, compared without regard to
  case, stay apart: the second goes under `Trip (2)/`, the third under `Trip (3)/`, each keeping its own spelling. A drop is a
  pick: it resumes a paused upload that
  waits for its photos, and it is ignored while an upload runs. Browsers that cannot walk a dropped
  folder (no `webkitGetAsEntry`; all current desktop browsers have it) take dropped files but ignore a
  dropped folder and say `Dropped folders are not supported in this browser; use the folder button
  instead.`
- The uploader belongs to the app, not the Dashboard: moving between Dashboard, Jobs and Cards does
  not stop it. While it runs, a line under the top bar reads `Uploading · 118/203 · 4.2 MB/s` and
  links to the Dashboard.
- An upload is an ordinary job from Start upload on, so its Dashboard row, the catalogue,
  notifications and per-card rules work as they do for a card. The row's model reads `Upload`; it
  has Cancel but no Unmount and no Import ▾ (the upload starts its own job), and it goes away when
  the job ends.
- At most 10,000 files at a time. A card has one upload at a time: a second answers
  `An upload from this device is already running`. An upload counts toward
  `general.max_concurrent_jobs` and queues like any other job; the panel then says
    `Queued behind other imports`.
- A file name, and each folder name above it, can be at most 240 bytes in UTF-8 (a character outside ASCII takes two to four
  bytes). A pick holding a longer one is refused at the check as an unsafe path.
- Close hides the panel for the rest of the browser session: a reload while an upload waits for its photos does not open it
  again. The Dashboard then shows one line, "An upload is waiting — Open", that brings it back. "Upload photos…" opens it as
  well.
- The files arrive in `/config/work/<job id>`, which is deleted when the job ends, so `/config` needs
  room for them. Without it, Start upload answers `Not enough free space for this upload: need X, Y
  free` and nothing is sent.

### The card per browser

- Each browser is a card of its own, `upload-<id>`: the id is random and kept in the browser's
  storage. Its label is what the browser says about itself, such as `iPhone · Safari` or
  `Windows · Chrome`, since a browser cannot read the device's name. Give it a nickname on Cards.
- Safari on an iPad (iPadOS 13 and later) says it is a Mac, so an iPad's card is labelled
  `macOS · Safari`; rename it on Cards.
- Nicknames, per-card rules and history work as for any card. "Forget history" on an upload card
  makes its next upload send everything again.
- "Upload as" lists this browser's card first, as `<name> (this device)`, then the other upload
  cards. A browser that has lost its storage (cleared, or a private window) has no card yet: pick
  its old card in the list to keep that card's history, or "New device…" for a new one.
- A card keeps the label it was first given; a later upload as that card never renames it.
- An ignored upload card is left out of "Upload as", and an upload to it is refused with
  `This device is ignored. Un-ignore it on Cards.`

### The hash check

- Before anything is created, the browser hashes every picked file (XXH128, the digest the folder
  exporter stores) and AIM checks the list against the card's history. The panel shows
  `218 files · 1.9 GB`, then `203 new · 15 already imported · 1.7 GB to send`.
- Hidden files (`._*` and the like) and extensions outside the import list are ignored, and counted
  under that line, with sidecars of files already imported and sidecars picked more than once under one path (not sent; with a
  P2 audio channel among them the panel adds that the clip will fail without it). An `.xmp` or voice memo that belongs to a
  photo in the pick travels with it and is counted among the files to send; the job counts the photo alone. An `.xmp` with no
  photo in the pick is ignored as a file type.
- A file whose hash this card has imported before, for the exporters in play, is already imported,
  whatever name or modified time the browser gives it. Phones hand over fresh copies with new times,
  so the name and time alone would not catch a repeat.
- The exporters line reads `inherits card rules: Immich, NAS`. Its change link picks the exporters
  for this upload and checks the files again for them.
- Only new files send a byte, and no job exists before Start upload. With nothing new, Start upload
  is off and the panel says "Nothing new to upload".
- Each file is hashed again when its last chunk lands. A file that changed after it was picked is
  sent once more, then fails with `checksum mismatch`; it never lands under its name.

### Kept folders

- On desktop Chromium (Chrome, Edge and the browsers built on them; the others never show it) the panel's
  "Keep a folder…" opens the browser's folder picker, keeps the folder and picks its files at once.
  The panel then lists it under "Kept folders" with its name, when it was kept and when it last sent
    (`never` until an upload from it finishes).
- "Keep a folder…" needs a secure context: AIM over HTTPS (the reverse proxy) or on localhost. Over plain http on the LAN the
  browser hides the folder picker, and where the button would be the panel says "Keep a folder… needs AIM over HTTPS".
- "Send what's new" walks the folder again, as a dropped folder is (paths below its name, hidden
  files and folders left out), and hands the files to the same hash check: the card answers which
  it has imported, so the panel reads `3 new · 215 already imported` and Start upload sends only the
  three. Nothing is compared on the browser's side, and nothing but those files leaves the browser.
- The browser asks for permission to read the folder again in each new session; "Send what's new"
  shows that question. If it is refused, the panel says so in one line and sends nothing. A folder
  that was moved or deleted usually reads `<name> could not be read; forget it and keep it again if it
  was moved.`; `<name> could not be opened; forget it and keep it again.` appears when the browser's
  permission request or the walk of the folder fails outright. Either way, forget it and keep the new place.
- "Forget" removes the record from this browser; the folder and the photos already imported are
  untouched. Keeping the same folder twice keeps one record.
- The folders are kept in this browser's IndexedDB (database `aim-upload`), as the card id is kept in
  its localStorage: per browser and per profile, never on the server, gone with the site data, and
  not shared between a laptop and a phone. The "last sent" time is set when the upload that came from
  the folder finishes, not when it starts.

### Resume, and the 30 minutes

- A browser that goes quiet (the phone slept, the tab closed) leaves the job `receiving`. After 60
  seconds without a chunk the row's badge turns amber, `Waiting for the browser`, and the row reads
  `receiving · paused · 118/203 · resumes when the page reopens · gives up in 28 min`.
- On a desktop, a tab that went to the background carries on by itself. A phone may stop sending
  once its screen goes off or the browser goes to the background, so keep its screen awake: the
  page holds a wake lock where the browser has one, and the panel asks you to. Back on the page,
  the upload goes on from where each file had got to.
- A reloaded page finds its upload and opens the panel (unless you closed it, see above) with "Pick the same photos again to resume;
  what already arrived is kept." The files picked again are matched by hash, and only what has not
  arrived is sent.
- The browser tells AIM once it has sent everything it can, so picking only some of the photos
  again, or a file it cannot read, does not leave the job waiting.
- After `general.upload_resume_window_s` without a chunk (Upload patience in Settings, Import
  behaviour; 1800 seconds by default, 30 minutes) the job goes on by itself. The worker logs
  `Upload of job <id>: no chunk for 30 min; going on without the files not received`, the job's own log says
  `No chunk for 30 min; going on without the files not received` (a warning), and the job page shows a `<file> was not received from the browser` warning for each file left out. The time
  counts only while the job is receiving, not while it is queued.
- Going on imports the complete files and marks the rest `failed` with `not received`. The next
  upload from that card sends them again.
- A dropped connection shows "Reconnecting…", and the browser tries again, waiting longer each
  time a file's chunk fails in a row. A chunk that gets no answer for a long time (30 seconds plus its size at 32 KiB/s, and
  for the chunk that completes a file the time to hash the whole file at 16 MiB/s) is given up on and treated the same way. A
  "chunk is already arriving" answer that follows a timed-out chunk is waited out rather than counted against the file, for
  twice that time. A file that can no longer be read after the pick (moved, deleted or locked) is skipped and counted in the
  panel's line, and the import goes on without it. An expired session, or a login in another tab, shows "Signed out. Log in again to
  continue." and sends nothing more; the upload is kept for a page that signs in again. If the
  worker restarts during an upload, the job ends `failed` (interrupted) and the panel says "The
  import service restarted; start the upload again."

### Phones and HEIC

- On a phone, "Choose photos…" opens the phone's own picker. The panel asks you to "Keep this page
  open and your device awake until the upload finishes.", and the page holds a screen wake lock
  while it uploads, where the browser has one. The screen wake lock needs the same secure
  context; over plain http the page cannot hold it, so keep the screen on yourself.
- The iOS Photos app gives the browser a fresh copy of each shot, so its modified time is the time
  you picked it. A HEIC may arrive as a JPEG unless Settings, Photos, Transfer to Mac or PC is set
  to Keep Originals. The hash check does not look at the time, so both are fine, and EXIF capture
  dates still date the photos. A file with no capture date in it is dated by that pick time.
- A HEIC that does arrive can be converted to a JPEG on import by the HEIC/HEIF to JPEG transform;
  see [HEIC and HEIF to JPEG](#heic-and-heif-to-jpeg).

### "Go on without the rest"

- A waiting row has "Go on without the rest" beside Cancel, in any browser, so a desktop can finish
  what a phone started. The job goes on at once with the complete files, and the rest are
  `not received`, as when the patience runs out.
- The panel has "Import what arrived" beside Cancel at any time while an upload runs, including after a reload while the job
  waits for its photos. It does the same as "Go on without the rest" from this browser: the file being sent is left out, the
  files that arrived whole go on as a job, the rest are `not received`. A kept folder it came from is not marked as sent.
  Pressed while the job is still queued, it ends the job done with nothing imported.
- If AIM cannot be reached, the panel says why and the button stays for another press.
- Cancel, on the row or in the panel, cancels the job and discards what had arrived.

### Why Retry is off

- An upload's files come from the browser, and AIM keeps none of them after the job, so there is
  nothing to retry from. Retry failed is off on an upload's job, with the hint "Upload the files
  again".
- Uploading the same photos again sends only what the card is missing: the files that failed or
  were not received, and those an exporter failed, for that exporter.

## Drop folder

- The drop folder is a folder other tools fill: Syncthing from a phone, an SMB share, rsync, a
  script. AIM imports what lands there and reads it in place. `AIM_DROP_DIR` names it inside the
  container (`/drop` in the compose file, mounted read-only from `/srv/photos/drop`, which is right
  unless you set After import below); unset, the drop source is off. Mounting it is in [deploy.md](deploy.md#first-run).
- Browser uploads never go through the drop folder.

### Cards

- Each folder at the top of the drop folder is a card, `drop-<folder name>`, labelled with the
  folder's name, model "Drop folder". Nicknames, per-card rules, Ignore and history work per folder,
  as for any card.
- Files placed directly in the drop folder are a card of their own, `drop-`, labelled with the drop
  folder's name (`drop` for `/drop`). It covers only those files, never the folders beside them,
  which stay their own cards, and it shows while at least one of those files is not hidden.
- A card copied into a subfolder of a drop card (`holiday/Trip/DCIM/…`) is read as a card of its own: the subfolder
  holding the camera folders counts as the card's top level, so the card mirror copies the regular files beside them
  and inside them (`holiday/Trip/NOTES.TXT`), as it does for a card in a reader. The drop card's other subfolders are
  not part of it.
- Hidden entries at the top, such as Syncthing's `.stfolder` and `.stversions`, are never cards.
  Nor is a symlink at the top, even one to a folder, and one alone does not bring the `drop-` card.
- Renaming a folder makes a new card with an empty history: its next job treats every file in it as
  new.
- The row has Import ▾ and Ignore but no Unmount, and reads "Imported" when done; there is nothing
  to remove. It stays while the folder exists. `general.unmount_when_done`, "Safe to remove" and
  `card.removable` do not apply.
- A drop folder is scanned whole: `general.require_dcim` does not apply. Hidden files, and
  extensions outside the import list, are ignored as on a card.
- With `general.ask_on_new_card` on, a new folder with no rules waits for you once. As soon as a
  job of it has started, it is no longer new: later changes import as they would on a known card.

### Settling

- A folder is offered for import only once its fingerprint has held for `general.drop_settle_s`
  (Drop folder settle in Settings, Import behaviour; 60 seconds by default, 5 to 3600). The
  fingerprint is the number of entries and their total bytes over everything in the folder, hidden
  entries included, and the newest modified time of anything in it but a folder.
- Until then the folder is `detected` and its row reads "Settling…". Syncthing writes a file in
  transit as a hidden `.syncthing.*.tmp`, which changes the fingerprint as it grows, so a folder
  mid-sync keeps settling.
- Import ▾ on a settling row imports at once, without waiting.
- An automatic import of a drop folder checks the folder again when the queue would start it: if the folder is changing again,
  the job stays queued and the card reads "Settling…" (Cancel works as on any queued job), other jobs run meanwhile, and it
  starts once the folder has settled; the job log says once, `Waiting for the drop folder to settle`. If AIM cannot tell,
  the job stays queued rather than start.
- A script can say a folder is complete: a file named exactly `.aim-ready` at the top level of a
  card folder (or of the drop folder, for the root card) settles it on the walk that sees it,
  whatever its fingerprint and however short the time it has held. A sync script or tool touches
  it when its last file is in place (`touch /srv/photos/drop/phone/.aim-ready`), so the folder is
  offered within one walk instead of after `drop_settle_s`. The marker is a hidden file: it is not
  a card, it is not listed in the job, and AIM never removes it by itself (it goes only with a card
  folder that After import has emptied, below), so a folder that keeps its marker is settled at every walk. A folder that receives files after its
  import is rescanned every `drop_rescan_s` as before and each rescan finds it settled at once, so
  remove the marker, or do not write one, for a folder that is still filling. A marker in a
  subfolder, or a folder named `.aim-ready`, does nothing. Folders that keep receiving files
  (continuous mode) ignore it.
- Once a new or changed folder has settled, it is handled as a card just plugged in: with
  auto-import on its job starts, and `card.detected` goes out.
- The walks read sizes and times only, on the drop folder's own schedule, so a slow walk of a large
  folder never holds up the card readers or the cameras. The folders due for a walk are walked one
  after another, never two at once: a round of walks takes as long as its walks together, and the
  number of entries read at once stays bounded however many folders there are.
- A symlink counts as an entry and is never followed. An entry that cannot be read counts as empty.
  The worker log names up to five of a folder's unreadable entries, counting the rest, whenever
  they differ from the last walk's, and says once when none is left.
- The drop folder itself is listed before every round. A listing that fails (a network share's
  passing I/O error) leaves its folders as they were, unwalked, with their imports still running;
  the worker log says so once. At the fourth failed listing in a row the folders go, as a pulled
  card does (a running import fails `Device removed`), and the log says that too; they come back
  once the drop folder can be read. A drop folder that no longer exists takes them at once.
- At shutdown the worker waits at most 10 seconds for a walk in progress, such as one stuck on a
  hung network share, then logs it and shuts down anyway.
- No folder's modified time is part of the fingerprint, the card folder's own included, so renaming
  a file anywhere in a card folder changes nothing it measures and starts no job. Moving one into a
  new subfolder adds an entry, so the folder settles and is offered again; that job, and any later
  one, finds the file already imported (see "Files stay where they are").

### The stored fingerprint

- A job that ends `success` or `partial` stores the fingerprint it started from on the card
  (`volumes.source_state`) as imported. A job you cancel stores it as cancelled (one cancelled before
  it opened the folder, the fingerprint the folder had then); a failed or interrupted one stores
  nothing.
- A retry that ends `success` or `partial` stores the fingerprint of the job it retries, when that
  job, or a retry of it, is the folder's latest and the worker has run since it finished; a retry
  after a restart stores nothing, so the folder settles once more at the next restart and its job
  skips everything. A retry you cancel leaves the stored fingerprint as it was.
- A cancelled or failed job leaves the row at "Cancelled" or the job's error, and the folder is not
  offered again until its fingerprint changes or you use Import ▾ or Retry failed on the job. A
  cancel holds across a restart too; a failure does not: after a restart the folder settles and
  imports again, its job skipping what landed. A card is plugged in again; a folder is not, so a
  folder whose import failed while a destination was down waits for one of those.
- After a restart or an upgrade, a folder whose fingerprint matches the stored one shows "Imported",
  or "Cancelled" when you cancelled its job there, at once, with no job and no notification; any
  other settles and imports.

### Rescans and new files

- A settled folder, imported or not, is walked again every `general.drop_rescan_s` (Drop folder
  rescan in Settings, Import behaviour; 300 seconds by default, 30 to 86400). A change puts it back
  to "Settling…", and once it settles the folder is offered again (with auto-import on, a new job
  runs; an ignored folder stays ignored). Dedupe skips what earlier jobs imported, so the new job
  imports only the new files. With auto-import off, files added to a folder waiting for Import ▾ are
  noticed up to a rescan late.
- Files that land while a job runs wait for the next rescan.
- A drop-folder job lists only the files it acted on: the new ones, those that failed, and those it
  ignored or that no exporter takes (`skipped`, `not_taken`), each of those once per card. The files it skipped as
  already imported, and the ignored or untaken files an earlier job of the card listed, have no rows, so a camera
  roll of 20,000 photos is not listed again on every burst. A card whose After import is `move` or `delete` when its
  job starts is the exception (see [After import](#after-import-move-or-delete)), because the step takes only
  files that have rows: its job also lists a file it skipped as already imported when an earlier job of the card
  imported it under the same path, size and modified time (or skipped it as a duplicate whose twin landed) and whose
  own bytes were recorded as copied at every destination that keeps a copy, and
  lists a sidecar an earlier job listed again when the clip it belongs to is imported anew. A file taken for a
  renamed copy of an imported one by its name alone (below) is never listed, under any policy; one proven by its content is
  listed, under `move` or `delete` only, when a file with its bytes was recorded as copied at every destination that keeps a copy (see [After import](#after-import-move-or-delete)). Forget history on a drop card starts that count over: the
  next job lists the folder's ignored files again, as the card's first job did, and the job after
  it lists them no more.
- Skipped counts the files already imported and the ignored files listed before, which have no
  rows, and any new file every exporter found already at the destination, which is listed. When
  some were skipped and none is listed, the job page's Files tab reads `Skipped N (not listed)`,
  with no filter behind it; otherwise the Skipped filter lists the rows there are and
  `(M not listed)` follows it when some are not listed. The Skipped tile shows N. On a card whose After import is
  `move` or `delete`, the already-imported files its step takes are listed, so the Skipped filter lists them and
  `(M not listed)` counts only the rest.
- A card's job still lists every file found on it.

### Files stay where they are

- By default AIM never moves, renames or deletes a file in the drop folder, and the compose file
  mounts it read-only. Under a two-way sync tool a delete would travel back to the sender. Dedupe
  makes leaving the files there safe. Moving or deleting them after import is a choice you make,
  per folder or per card (below).
- Dedupe keys on each file's path, size and modified time, so whatever writes the folder must keep
  modified times. Syncthing and `rsync -a` do. A tool that rewrites them makes AIM import the files
  again, as a camera with a reset clock does.
- In a drop folder a file counts as a copy of one the card already imported when it has the same name, size and modified time in
  another folder (a move), or another name but the same bytes: AIM reads it once and compares its checksum with the one recorded
  for an imported file of that size and modified time. The size and modified time alone are never enough, so the second shot of a
  burst of fixed-size files with one-second times imports. An imported file AIM has no checksum for (no exporter hashed it, for
  example rclone or Immich alone) is matched only by its name, so a renamed copy of it imports again. A file AIM cannot read for
  the comparison imports as new, with one warning in the job log, `Could not compare <path> with an earlier import: …; it is
  imported as new`. AIM reads such a file once per run of the worker (a restart reads it once more) and keeps the checksums of up
  to 50,000 files it has read this way; with more than that, the oldest are read again on later jobs. A different shot with the
  same name, size and modified time in two folders (two camera bodies with a reset counter) is taken for a move. A file taken for
  a copy by its name alone is not handed to After import under any policy: it stays in its card folder, so under `move` or
  `delete` a folder holding one is not emptied or removed until you clear it. A copy proven equal by its contents is handed
  over only when a file with those bytes is recorded as copied at every destination that keeps a copy (After import, below).

### After import: move or delete

Only the built-in drop folder has this step. For a card of any other source a stored rule is ignored with one line in the job log ([AIM never writes to a card](#aim-never-writes-to-a-card)).

- A Drop folder source (Settings, Sources) has two fields for it. "After import" (`after_import`)
  is `keep` (the default: the files stay where they are), `move` or `delete`. "Done folder"
  (`done_dir`, `.aim-done` by default) is where `move` puts the files: one folder name inside the
  drop folder, starting with a dot so it is hidden and never a card, with no slash and no `..`
  (Settings refuses anything else). The Cards page rules of a drop card have "After import" too:
  "inherits: the folder's setting", keep, move or delete. A card's choice overrides the folder's,
  so one folder can be moved while the rest stay. The folder `AIM_DROP_DIR` names is always `keep`
  at this level (a card's rule can still say move); use a source instance to set it for the whole
  folder.
- The step runs when a job ends in success or partial, and when a retry ends. It takes a file out of the drop folder only
  when AIM has a record that a copy of the file's own bytes completed at every enabled destination of the card that keeps a
  copy and takes that kind of file (the record may come from any earlier job of the same card that ran the same destination instance). The record is trusted in full only for the step's own job, whose destination names the job holds until it has ended. A record from an EARLIER job (a Retry, a file delivered again) stands only if the destination is the one the instance has now, and, at a Folder or Media server, only after the step looked at the file again: it must still be at the recorded path, under one of the instance's current folders (root, videos root, audio root), with the recorded size and XXH3-128 hash. This is checked whatever the instance's collision setting is now, because a later job, another instance on the same folder or a person may have replaced the file, and the setting may have changed since. The destination is the Folder or Media server root, the rclone `remote:path` (the path as written: a leading slash matters, only trailing slashes are ignored, and a path of just `/` is the root of the remote, not its default folder), the restic repository or the Immich server address. A destination that comes from a drop-in exporter type is identified by a hash of its type and the settings of its instance other than the ones its schema marks secret: changing a password or key keeps the earlier records, changing any other setting does not. A record from before v1.17.1 has no destination to compare with and is not trusted at an rclone, restic or Immich destination, or at a drop-in; at a Folder or Media server it is checked by its path and checksum. When the check cannot be made, or the destination moved (a changed root, remote path, repository or Immich server), the file stays and counts in "N kept (not at every destination)". The step claims each path it looks at for its job before it reads it, so a job running at the same time that renders the same path takes `_n`, and a cancel of the job stops the reading (the files not yet confirmed stay). A file removed or replaced at a destination after the step has looked at it is not noticed.
  Destinations that keep a copy are Folder, Media server, rclone, Restic, Immich and Immich (CLI); Manifest, Webhook (job
  manifest) and Script keep none of the file and never count (a Manifest, Webhook or Script instance records or reports the
  job; it is not a place the file is safe), and neither does a destination you disabled or one whose type is not installed.
  The destinations counted are the card's own enabled instances (its per-card exporter choice applied), not just the ones the
  job ran. A file stays in the folder when it failed anywhere; when only some destinations received it (an Import ▾ to some
  destinations, or a Retry that has not yet landed the others); when a transform with "Keep the original" off replaced it (the RAW
  behind a DNG, the first file of a panorama, HDR or timelapse, and its other frames); when a destination found it already
  there without copying it; and when only a no-copy destination handled it (an audio file when only Manifest takes audio). A
  card with no destination that keeps a copy for a kind keeps all files of that kind. A destination that found the file
  already there (a copy it recognised by its hash, or an Immich duplicate) did not copy it this time, so it does not count:
  the file stays in the folder and the "kept" count says so (the proof is a completed copy, never a skip).
- The proof is per destination instance, like the record that stops a file being imported twice, and it counts only
  for the place the copy went to: if you change a Folder's root (or an rclone remote path, a restic repository or the Immich
  server), files copied to the old place no longer count, and the drop files stay until a Retry or a new import lands them at the
  new one. A file the job did not list, one it ignored
  (its extension, a hidden file) and one that is no longer the one the job read, with another size or modified time, stay.
  A failed or cancelled job runs nothing.
- The step also runs nothing while a settings repair has dropped a destination, whatever the policy says. That happens when the stored
  settings were read and an exporter instance failed its schema (it is dropped), the `exporters` field was not a list, or the whole
  document could not be read (see [Settings repaired](#health-checks-and-the-status-strip)). The files were proven only against the
  destinations that survived, so none leaves the drop folder. A job that landed files then has one line in its log, "After import: the
  files stay until Settings are saved, because a destination was dropped from the settings: 'NAS'" (the name, or "number 2" when the
  entry had none), and the Folder exporter copies the files instead of linking them into place. Saving Settings clears the repair and
  the next job's step runs as usual. The files the held job left stay in the folder until a later job or a Retry takes them, which it
  does only once every destination holds them. A dropped notifier, transform or source, or a field that fell back to its default,
  does not hold the step.
- A sidecar (`.xmp`, `.wav`, `.AAE`, `.SRT`, ...) goes only with its clip, and only when every enabled destination that
  keeps a copy of the clip and can place that sidecar did place it. Folder, Media server and rclone always place a clip's
  essential files (a P2 clip's audio channels) and the other sidecars only with their "Sidecars" option on (the Folder also with "Copy every file of the card" on), which
  is off by default, so by default nothing owes an `.xmp` or a voice memo beside a photo. Immich, Immich (CLI) and Restic never
  place a card's sidecars and do not count for them. A sidecar that no enabled destination copies is not part of the proof: with
  After import = `move` it moves with its clip into the done folder, so nothing is left alone; with `delete` the clip goes and the
  sidecar stays, because AIM never deletes bytes it did not copy. A sidecar that pairs with
  one clip only (a `.wav` paired with a RAW) is copied only by the destinations that take that clip's kind, so a destination
  that takes only the other kind (videos only, say) never receives it, and a sidecar that no destination
  taking the clip's kind can place is treated as above (it moves with its clip under `move`, and stays under `delete`). When a card sidecar and one a metadata transform wrote would take the same name at a Folder or Media server destination,
  within one file's export the card's is always written first and the transform's sidecar is written over it,
  under every collision rule ("overwrite", "suffix" and "skip") and whether the clip is new or replaces an older copy (two sidecars of
  different names are still written together). The transform's sidecar wins the name, so the card's is not counted as copied and stays in the
  drop folder, and its clip stays with it. The transform's sidecar replaces only the card sidecar this import just wrote there: a file that was at
  the name before the import, or one that changed it since, is never replaced by it (the collision rule's own replacing of an older copy of the clip
  and its sidecars is a separate thing). A transform's sidecar that cannot be written leaves the card's, and then the card's counts. If an earlier
  file's card sidecar placed the name, the transform's is left out and the card's counts; if an earlier file's transform
  sidecar did, the card's is written over it (a clip that replaces an older copy) or refused (a clip new at its name) and is not counted either way.
  Names that differ only in case count as one name for the order and for what is counted (the card's is not counted), but a case-sensitive destination keeps two
  files, and the transform's sidecar then never replaces a file of its own case that was there before the import. On rclone the first to claim the name keeps it; the other waits for the
  outcome and is left out if the first was copied, or takes the name if the first failed. A later Folder
  instance of the same job that replaces files never overwrites a sidecar an earlier instance placed: an optional sidecar of the
  same name is left out, an essential one takes the next free `_n`. At a Folder or Media server
  destination, when another file of a different size already holds the name, a clip's essential files (a P2 clip's audio
  channels) take the next free `_n` name instead of overwriting it; a file of the same size there refuses the copy on a first
  run, and under `collision: overwrite` the name is replaced. rclone has no `collision` and leaves a same-size file as it is. While another running job holds a card sidecar's name at a destination, an
  optional sidecar is not written there, so it records no placement and stays in its drop folder, and its clip stays with it. A sidecar counts as placed
  only if its destination name still holds the card sidecar's bytes when the instance's export has finished. A clip and its sidecars are decided together, whatever
  the clip's status (imported by this job, imported by an earlier job, or a duplicate of an imported file): a sidecar that some
  enabled destination was to receive and whose record is missing, has no destination, hash or location recorded (a record from
  before v1.17.1), was replaced since, or cannot be checked, keeps its clip and every other sidecar in the folder with it, and a
  clip never goes while such a sidecar stays; a sidecar stays while any clip it belongs to stays (failed, partial, merged, found
  at the destination, or accepted by no exporter). A sidecar and every clip it pairs with form one group (a RAW and a JPEG sharing
  an `.xmp`, or a GoPro `.LRV` that pairs with the `GX` and `GH` clip of its number): if any of them stays, all stay. The
  step finds a clip's sidecars in the drop folder by the pairing table, not only in the job's rows, so a Retry (whose job lists no
  sidecars) and a clip imported by an earlier job (After import was `keep`, or Sidecars was off) are judged with them too. The
  sidecar's destination, size and hash are recorded with the placement, and an earlier job's record is checked like a clip's.
  When a sidecar that a destination should now hold has no standing record there and every clip it pairs with was imported earlier
  (or is a duplicate of an imported file) and has its own proof standing, the step has that destination place it before it takes
  the pair (a group that also holds a clip of this job, or a clip that will not go, is judged by its records and stays), where the destination's own import would have put it for that clip: a
  Folder, Media server or rclone destination copies it next to the clip's recorded copy under the name that copy gives it (the
  clip's stem and its `_n` if it has one), and with a layout that keeps the card's folders (`{card_path}`) into the sidecar's
  own card folder (a Sony proxy goes to SUB, not CLIP). The copy never goes over an existing name: if the name is taken, the
  sidecar is not copied, nothing is overwritten, the clip and its sidecars stay and the job log says so. A layout whose later
  folders depend on per-file values (a date or the camera after `{card_path}`) cannot be reproduced for an earlier import; the
  pair then stays and the log says why. A Folder or Media server root is checked as a normal import checks it (not the AIM config
  folder, a directory, a mountpoint when "Require mountpoint" is on, and "Refuse below (GB free)"); a missing root is not
  created. A Folder copy is read back and recorded with its location, size and XXH3-128 hash; an rclone copy is recorded with the
  remote's identity and the location it was placed at, and goes through rclone as a copy does (a cancel of the job stops it); one
  that has not ended after two minutes is stopped (by that bound or by a Cancel of the job), and if rclone does not report it
  stopped within two more minutes it is given up on; the sidecar is then not placed, the pair stays and the job log says so. A
  copy that lands late, after it was given up on, is found as a taken name by the next top-up, which keeps the pair. A copy
  that was made but could not be recorded leaves the pair in the folder and the log says "copied but not recorded". Restic and
  Immich keep no sidecars, so nothing is owed there. Any copy that fails leaves the pair in the folder, and the job log names the
  sidecar and the destination. Two Folder instances on one root that are both owed the same sidecar find the name taken by the
  second top-up, and the pair stays.
- A duplicate, and a renamed copy of an imported file whose contents match it exactly, are taken when a file with those bytes
  recorded as copied everywhere by this rule; a file matched only by its name stays. Files that stay are counted in the job's log: `After
  import: 3 files deleted; 2 kept (not at every destination)`. A file that fails the proof in a later job is not listed again:
  only the job that first kept it logs "N kept (not at every destination)", so look there; files whose export records come from before v1.16 (they have no variant) stay too. A folder whose files all stay is not removed.
- A card set to `move` or `delete` has its earlier files taken too, because its job lists them (see
  [Rescans and new files](#rescans-and-new-files)): a file delivered again, and the leftovers of a folder
  imported under `keep` once its card is switched. The card's next job takes them, not a job already
  running, because a job lists its rows from the rule it started with; Import ▾ on the card's Dashboard
  row starts that job at once. A file AIM took for a renamed copy of an imported one by its name alone, a file a panorama
  or timelapse merged, and a file found already at the destination are not taken and stay in the
  folder, which then is not emptied or removed until you clear them. A sidecar an earlier job listed is
  taken again when its clip is imported anew, for example a RAW that failed with a read error and was
  copied again.
- `move` renames `<card>/<path>` to `<drop folder>/<done folder>/<card>/<path>` (files at the top of
  the drop folder go to `<done folder>/<path>`), making folders as needed. A name already there gets
  `_1`, `_2` before the extension, as the Folder exporter does. A clip and its sidecars moved to the done folder take one
  suffix for the whole group, so they stay paired there (`A_1.CR3` with `A_1.xmp`). `delete` removes the file.
  The step acts on a clip and its sidecars as a unit. Before the first file of a group moves, the step checks every one of
  them: if one has changed since the job read it, cannot be looked at (an error other than "gone"), sits in a folder that is a
  link out of the card folder, or (with `move`) would go to a done folder that is a link leading out of the drop folder, is
  not writable, or has a file in its way (the done folder or a folder above it is a file, judged the same on every platform), the whole group stays, before any file moves. (A member that is already gone is not itself a problem, but with `move` its
  done folder is still checked, and `delete` has no done folder to check.) The clips then move first and the sidecars after them,
  and the group stops at its first member that stays: the files after it are not tried. If AIM itself had already moved or
  deleted a file of the group, the job log lists what stayed behind it as `left behind a moved file of its group: <files>`; a
  member that was already gone makes no such split, because nothing was moved.
- When the drop folder and a Folder destination are on one device, the Folder exporter does not
  copy the file: it links it into the destination and removes its name in the drop folder (see
  [Destinations](#destinations)), so the step finds it gone and has nothing to move or delete. This
  is the whole point of `move` and `delete` there: no second copy of the bytes. It also means a
  `move` leaves nothing in the done folder for those files: the file exists only at the
  destination. This applies only when the Folder is the file's only destination (no other enabled
  destination of the card takes its kind, one that only records the job included) and the file has no derived files to
  export, because a Retry reads the drop folder again and a file that another destination refused, or a derived file that
  failed, must still find the original there. With two destinations, or a derived file, the Folder copies, and the step
  moves or deletes the original at the job's end, once everything of the file has landed.
- Folders the step emptied are removed, and the card's own folder too when nothing is left in it
  and the source is not one that keeps receiving files (such a folder stays, since a camera may
  push into it again). A folder holding nothing but the `.aim-ready` marker and known junk
  (`.DS_Store`, AppleDouble `._*` files, `Thumbs.db`, `desktop.ini`) counts as empty and goes with
  them. Any other file, hidden or not, keeps its folder and is never touched: a sync tool's
  half-written `.syncthing.*.tmp` or an FTP server's `.pureftpd-upload.*` is not AIM's to remove. A
  folder removed leaves the dashboard as any deleted folder does.
- The job log gets one line saying what was moved or deleted, and how many files were already gone
  (the Folder exporter links a file into its destination and removes its drop-folder name when it can, so the
  step often finds them gone); when some files stayed it gets one `warn` line instead, with the
  count and the first error. A step that fails never fails the job.
  AIM then looks at the folder again and, when nothing arrived while the job and the step ran,
  stores what is left as the fingerprint, so those files are not imported again (the folder must now
  hold exactly what the job opened it with, less the files the step took or found gone, and no
  file's modified time may be newer than the newest the job opened it with). A file that
  arrived meanwhile, or one a sync tool rewrote in place at the same size with a newer modified time, is not stored as seen: the
  folder reads as changed and the next job imports it.
- The step refuses to run (one `warn` line, the files stay) when the card's folder or the done
  folder leads outside the drop folder through a symbolic link, and AIM does not move or delete a
  file found under a folder that does. Never a link out.
- **A file is moved only into a folder proven inside the drop folder after that folder existed** (`v1.19.0`; see the CHANGELOG, Fixed). A done folder, or a subfolder of it, may be a link (a symbolic link on Linux, a junction on Windows) that leads anywhere, and one that does not exist yet cannot be proven: AIM makes it, proves its real path inside the drop folder, and only then moves the file in. After the move it looks at where the file landed, for a moment longer when a scanner or a sync tool holds the folder. If the folder was swapped for a link in between and the file landed outside the drop folder (or in a folder that is not there), AIM moves it back where it was, and the job log says `its done folder leads outside the drop folder (it changed while the file was moved; the file is back where it was)`. If AIM could not put it back it names the file on a line of its own (a `warn` line that says where AIM moved it, in which folder that is, and why it could not put it back: `<file>: AIM moved this file to <path>, which is in <folder>, outside the drop folder, and could not put it back: <reason>`) and counts it as staying; if the folder it landed in could not be looked at at all, the file counts as moved and the line says that the check afterwards could not be made. Before `v1.19.0` a link below a done subfolder that did not exist yet could have the file moved out of the drop folder, to where the link pointed (no file was lost).
- The card's rule is read when the job ends, so a rule edited while a job runs applies to that
  job's step. The step runs at the end of the job and holds the card's place in the queue until it
  is done: on a network mount that has stopped answering, that card's next job waits for the mount.
- **AIM proves it can write to the drop folder by writing a file** (`v1.19.0`), on every system. A source whose After import is `move` or `delete` needs a folder AIM can write to, and what the system says about a mount or an access list is not trusted (on Windows it used to say yes for every folder). The test makes one hidden file in the folder, `.aim-write-test-` and 16 hex digits (for example `.aim-write-test-9f3a0c2b7e41d856`), with nothing in it, and removes it at once. A move into the done folder is tested the same way in the nearest existing folder of the done folder, once per folder for a step.
  - **When.** Saving a source with After import `move` or `delete` (a source set to `keep` never writes to the folder, and one that is switched off is not tested at its save: the test runs when it is switched on). Saving a card's own `move` or `delete` rule while the card is on the dashboard. Before a scan, only for a source that itself moves or deletes: at most once per "Drop folder rescan (seconds)" (`drop_rescan_s`, 300 by default, 30 to 86400), not at every tick, because a drop folder is very often a synced one (Syncthing, a cloud client) that would pick the hidden pair up each time. And when the After import step runs, before it takes anything. A folder that does not exist counts as writable (there is nothing to take yet).
  - **What you see when it fails.** The save is refused at the After import field with `AIM cannot write to <folder>: <the system's reason>` (a card's rule gets `The drop folder is read-only; mount it read-write, or keep "after import" at keep`); a rule saved for a card that is not connected is accepted. At a scan the worker's log says once per reason `drop: AIM cannot write to <folder>: <reason>; nothing is moved or deleted there until it can be written to`, and `drop: <folder> can be written to again` when it can; the scan and the import still run. At the step nothing is moved or deleted, the files stay, and the job log has a `warn` line `After import: AIM cannot write to <folder>: <reason>; N files stay` (`1 file stays`). The reason is the system's own words (`EACCES`, `EROFS`, "access denied"); a folder that lets AIM make the file but not remove it says so and keeps the one file, and is not given a second. [deploy.md](deploy.md#first-run) says when to take the `:ro` off a mounted folder. There is no notification for a failed scan-time test: only the logs say why files stay.
  - **A moment's refusal is retried.** A synced folder or an antivirus that holds the just-made file for a moment (`EPERM`, `EBUSY`, `EACCES`) is retried with the short waits a rename has, for about a second, before the test calls the folder unwritable.
  - **The one leftover rule.** If AIM is ended between making the file and removing it, the next test removes it first, but only when its name is exactly that shape, it is a regular file with nothing in it, and it is in the folder itself (never below). A file with a similar name (`.aim-write-test-notes.txt`), the exact name with bytes in it, a folder or a link is yours: it is never removed or written, and the scan treats it as any other file. The scan does not list the test file itself.
  - A drop folder's After import under a two-way sync tool is another matter (below). The sync tool sees the hidden file for a moment at each test.
  - On Windows the step's own move into a done folder the account may not write now fails before any file moves (the test fails), where before it failed when it ran with the file staying; the job log names the reason ([architecture.md](architecture.md#the-after-import-step)).
- Under a two-way sync tool a move or a delete travels back to the sender. Make the drop folder
  receive-only there (Syncthing's "Receive Only" folder type), or keep the files.
- The done folder keeps what was imported, and nothing prunes it. It is inside the drop folder but
  hidden, so AIM does not look at it; clear it when you no longer need the originals.

### Deleting a folder during its import

- A folder deleted while its job runs fails the job with `Device removed`, as a pulled card does.
  The files the job had finished stay recorded.
- A folder re-created under the same name is the same card: it settles and imports again, and
  dedupe skips the files the failed job had finished.

### Folders that keep receiving files

- A camera that pushes pictures over FTP keeps writing into its folder, so the folder never holds
  still for `drop_settle_s`. A Drop folder source (Settings, Sources) has two fields for it:
  "Keeps receiving files" (`continuous`, off by default) and "Seconds between batches"
  (`continuous_interval_s`, 60 by default, 15 to 3600). The companion FTP container that fills such
  a folder is in [deploy.md](deploy.md#ftp-push-from-cameras). `AIM_DROP_DIR` is always the plain
  mode above; use a source instance for this one, and not both on one folder.
- Each card is looked at every interval, file by file instead of as a folder: a file is ready once
  its size and modified time are the same as at the look before, and a file still changing is not.
  Hidden files, such as an FTP server's upload in progress, are not looked at. The first look at a
  card finds nothing ready, so the card reads "Settling…" until the second.
- The card's fingerprint is that of its ready files only, so it changes when a file becomes ready,
  not while one is being written. A change offers the folder as it would a settled one: it is
  handled as a card just plugged in, and the job lists only the ready files. A file whose size or
  modified time changed since the look is left out even if it was ready, so a file is never read
  while it is being written. `drop_settle_s` and `drop_rescan_s` do not apply to such a folder.
- Files that arrive while a job runs wait for the next batch: the job, which stores the fingerprint
  it opened at, ends, the folder's fingerprint has moved on, and a new job follows. The dedupe
  index skips what an earlier batch imported, so every file is imported once however many batches
  list it. A file the camera later overwrites in place has a new size and time and is imported as
  a changed file.
- While files are arriving, a finished folder's row reads "Receiving — N ready, M settling": N
  files are ready for the next batch, M are not yet. The line gives way to the job's own message
  when a job ends and comes back when the next look finds files settling; a folder that failed
  keeps showing its failure. Import ▾ imports the ready files, never one still changing.
- Latency is one to two intervals plus the poll: a file sent just after a look is first seen at the
  next one and ready at the one after.
- A job that ends other than in success (failed, cancelled, partial) leaves no file counted as ready
  in the row's line: the files it was opened with read as ready again, as they are still to import.
  A change to the folder that adds no file a job has not had (a file moved out of it, say) does not
  offer the folder again: the log has one line saying its files changed but every one was already
  imported, and no job starts.
- **A stalled upload is read as finished.** A file that keeps the same size and modified time across
  two looks in a row is ready, however it got there: a camera that pauses, or a link that stalls,
  for longer than the interval leaves a visible, unchanged, partial file, and the next job imports
  it partial. An FTP server's hidden temporary name (pure-ftpd's `.pureftpd-upload.*`, per its
  documentation) covers the common case, since AIM does not look at hidden files; a stall inside a
  file the server already shows is not covered. The interval therefore has a floor of 15 seconds;
  on a slow link raise it. The complete file that follows has another size and time and imports
  as a changed file.
- **The cost of a look.** Every look walks the whole folder, listing and checking each file, and
  does so every interval (60 seconds by default). Unless After import is `move` or `delete`, AIM
  never deletes from a drop folder and nothing prunes an FTP folder, so it keeps growing and each
  look takes longer; set After import (the folder must then be mounted read-write, and a card
  folder is never removed here), or move or clear old pictures from it now and then (a file removed
  from the folder is simply no longer there to import; the dedupe index keeps what was imported).
- Like any drop folder, nothing here is "Safe to remove", and AIM writes into it only when After
  import says so.

### Export folders and the drop folder

- A folder exporter whose root is inside the drop folder, or holds it, would bring its own copies
  back as drop cards. Settings refuses to save one, with the error under the root or videos root
  field. One already in the stored settings (saved before the drop folder was set up) is logged and
  raises a `system.error`, and the drop folder is left out until the roots are apart: it holds for
  `AIM_DROP_DIR` and for every `drop` source instance alike, and the error reads
  `Source "<name>" (drop): exporter <name> root <root> overlaps the drop folder <dir>`. The other
  sources keep running.
- AIM compares the paths inside the container. Keep the host folders apart as well: an export
  folder bound from a path under `/srv/photos/drop` on the host comes back as drop cards all the
  same.

## rclone remote as a source

- An rclone remote can be a source: an SFTP, FTP, SMB or WebDAV server, a Blackmagic HyperDeck's
  FTP, a cloud folder a camera or phone uploads to. Add it in Settings under Sources, type
  "rclone remote". It uses the `rclone.conf` and the one rcd of [the rclone exporter](#rclone); the
  remote has to be defined in that file, and rclone has to be installed (the image has it).
- Nothing on the remote is deleted, moved or written. AIM lists it and copies files out of it.

### Settings

- `remote`: a remote from `rclone.conf`. The list comes from the file, as for the exporter.
- `path`: a folder on the remote. Empty is the remote itself.
- `cards`: `folders` (the default) makes each top-level folder of the path a card, volume ID
  `rclone-<remote>-<folder name>`; a `-` in the remote's name is written `~` there
  (`rclone-my~nas-Trip`), so remote `a-b` with folder `c` and remote `a` with folder `b-c` are two
  cards and not one. A remote with no `-` in its name keeps the ID it had. One with a `-` had its IDs
  written with `-` by releases before 1.14; the upgrade rewrites the stored IDs of the remotes your
  rclone sources name to this form, history included, so nothing is offered twice. An ID that two of
  your remotes could have written (remotes `a-b` and `a` both set up) keeps its old form and shows as a new card
  once (a destination that already holds a file skips it). An ID whose remote has no source any more keeps its
  old form and is not listed again unless the remote is added back. Files lying directly in the path and hidden
  folders are not cards. `whole` makes the path
  itself one card, named for its last folder (`root` for the remote
  itself), holding every file below it. On Windows a path of a `local` remote reads `D:\Photos\Trip`, and the folder is named for `Trip`: a backslash separates folders there, and on Linux it stays a character of a name.
- `settle_s`: how long a folder has to stay as it is before it is offered. Default 60 s, 1 to
  3600.

### Listing and settling

- The remote is listed whole, with each file's size and modification time, at most every 10 s,
  however fast the card readers are polled. A big remote is a big listing: keep `path` as narrow as
  the cards allow.
- A folder is offered once its files, sizes and times have been the same in every listing for
  `settle_s`. A file still uploading, one that grew, a new file or a deleted one starts the wait
  over, and until the wait is over the folder is not on the Dashboard at all.
- A folder stays on the Dashboard as Imported after its job. When new files land in it, it leaves,
  and comes back when it has settled again, as a new job that imports only the new files (the usual
  dedupe by card, path, size and time; the remote's modification times have to stay put).
- After a worker restart or an upgrade every folder is listed again and offered once it has settled, like a card that was just
  plugged in: unlike a [drop folder](#the-stored-fingerprint), an rclone source keeps no fingerprint of what it last showed, so
  the Dashboard does not remember the folder as Imported. With auto-import on, a job starts for each folder; dedupe skips the
  files already imported, so a folder every enabled destination holds completely ends `success` with all of them skipped and nothing
  copied again (a destination that lacks a file, one added since or one that failed, still gets it). With auto-import off the folder
  waits for Import ▾.
- A job reading a folder keeps its card until it lets go, so a folder that changes during its own
  import does not fail the job.

### Downloads

- Like a camera, the files are copied into `/config/work/<job id>` before they are exported (the
  `downloading` phase), so `/config` needs room for the biggest folder. The copies run four at a
  time, and rclone checks each against the remote's checksum when the remote has one. Cancel stops
  the copies still running.
- There is no "Safe to remove": nothing is mounted and nothing to unplug. A finished folder reads
  "Imported".

### Errors

- One `system.error` is raised for each stretch of failures, naming the source, for example
  `Source "HyperDeck" (rclone) failed to poll: Cannot list "hyperdeck:": ...`. The other sources keep
  polling. The same error answers every poll for 30 s before the remote is asked again.
- `rclone is not installed`: the binary is not on `PATH`. `Unknown rclone remote "<name>"`: the
  name is not in `rclone.conf`. `No rclone rcd is set up in this process`: the worker has no rcd.
- Saving the settings checks the remote name: a source whose `remote` is not in `rclone.conf` is refused at that
  field with `Unknown rclone remote "<name>"`. When `rclone` is not installed, rcd cannot start or rcd does not
  answer within 10 s, the save goes through and the first poll reports it as above.
- A remote that does not answer is cut off, not waited for: rcd start and the remote list at 30 s,
  a listing at 60 s, a copy or its status at 30 s. The error then reads
  `rclone did not answer ... within ... s`. Since `1.19.25` these bounds, rcd's own call bound (120 s) and the 90 s below count the time the PC is awake, not the time it slept: a poll that was out when the PC went to sleep is not called hung at the wake (a sleep costs a deadline at most 5 seconds more). A listing that really needs longer (a very large remote
  on a slow link) never succeeds, so narrow `path`.
- Behind those bounds AIM allows any source's poll 90 s of awake time in all (since `1.19.25`; the time asleep does not count, so the false "Source ... failed to poll: the source did not answer within 90 s" at a wake from sleep, and the unread dot it lit, are gone). A source that takes longer fails its
  poll like one that throws (one `system.error`, its cards kept), and the other sources' cards no
  longer wait for it. While that poll is still out the source is not polled again, so a hung source
  costs the 90 s once, and the other sources are polled at their usual pace; it is polled again when
  the old poll ends.
- A copy whose start rcd did not answer in time (as opposed to refusing it) is stopped at that moment,
  by the stats group it was started in, and the source also stops a copy whose start is answered
  after its own 30 s bound. A copy that rcd only begins after both is not caught. A copy's
  stats group is forgotten when its job ends.

## Developing AIM

### Run it locally

You need Node 24.2 or later and corepack (`corepack enable`). On Linux, macOS or WSL:

```sh
corepack pnpm install
node scripts/make-fixture-cards.mjs basic   # one fake card under test/fixtures/cards/ (the test suites build all of them)
corepack pnpm dev
```

- `corepack pnpm dev` (`scripts/dev.mjs`) starts the worker (`node --watch`, which restarts it when its source or `@aim/core`
  changes) and the web app (`next dev`, at `http://localhost:3000`; `PORT=3100 corepack pnpm dev` moves it) together. The worker's API is
  on `127.0.0.1:8001`. Ctrl-C stops both; if the worker ends, the web app is stopped with it, and a web app that dies is started again.
  Editing web code never interrupts an import, because the worker is its own process; a change to the worker's source restarts it,
  which interrupts a running import (see [Shutdown](#shutdown)).
- It sets three variables for you unless you have, all under `.aim/dev/` in the checkout (gitignored): `AIM_CONFIG_DIR`
  (`.aim/dev/config`: the database, the settings and the worker token), `AIM_FAKE_DEVICES` (`.aim/dev/devices`) and
  `AIM_ALLOWED_ROOTS` (`.aim/dev/import`). The first line it prints names them. Any other variable of the
  [environment reference](../README.md#environment-reference) works as in the image, `AIM_AUTH=off` for one.
- The first visit opens `/setup`, which creates the login. Under Settings, Pipeline, add a **Folder** destination whose root is the
  `.aim/dev/import` path from the first line.
- A card is a subfolder of the fake devices folder, with a known camera folder such as `DCIM` inside:
  `cp -r test/fixtures/cards/basic .aim/dev/devices/basic`. It appears on the Dashboard within a poll and imports as a real card
  would; delete the folder to unplug it. A large card copied in place can be seen half copied: copy it beside the folder and `mv`
  it in.
- There are no block devices, no mounting and no `gphoto2` camera in this mode (`AIM_FAKE_DEVICES` is set; `AIM_PTP=1` keeps the cameras on).
  `docker compose up --build` runs the real thing; see [deploy.md](deploy.md).
- The `dev` script is `node scripts/dev.mjs`; its test is `scripts/dev.test.mjs`, part of `corepack pnpm test:scripts`.
- `corepack pnpm build` builds what the image holds: the web app (`next build`, its standalone output) and the worker (`tsup`, to
  `apps/worker/dist/main.mjs`). The `Dockerfile` runs the same two builds; run the result with `docker compose up --build`.

### Tests and lanes

- How to run each test suite, and what each preflight and CI lane proves, is in
  [testing.md](testing.md).
- AIM's layout code reads a root in any notation (POSIX, drive letter, UNC) on any machine, and its tests build Windows paths with
  `path.win32` and Linux ones with `path.posix`, never the host's. A test fails when a quoted `'/config'` or `'/import'` appears in product source
  outside `packages/core/src/platform.ts`.
- The rclone integration suites skip when `rclone` is not on `PATH`.
- The fake-`gphoto2` camera suite and other POSIX-only tests (file modes, symlinks, mountpoints)
  skip on Windows.
- `corepack pnpm preflight:linux` runs all of them in a Linux container, against the rclone version
  the `Dockerfile` pins. It tests the committed tree (`git archive HEAD`), not uncommitted changes.
- The CI runs the rclone suites in its "Run Real-Tool Tests" stage (`corepack pnpm preflight:lane` locally), which fails when
  rclone is missing instead of skipping them; see [testing.md](testing.md#the-preflights).
- On Windows, an `rclone` installed by Scoop or Chocolatey is a shim that starts the real rclone as
  a child. AIM drives only the rcd it started itself, so rcd fails to start with
  `the port is held by another process (pid N)`. Put the real `rclone.exe` ahead of the shim on
  `PATH`.
- Thumbnail orientation assumes sharp mirrors a photo before it rotates it (checked with sharp
  0.35.5). After a sharp upgrade, the `thumbs.test.ts` test "sharp, as the UPRIGHT table relies on
  it" fails if that changed.

## Security notes

- Every signed-in user can do everything; AIM has no roles.
- The Test buttons for exporters and notifiers (`POST /api/exporters/test`,
  `POST /api/notifiers/test`) make the worker call whatever URL the form holds. A signed-in user
  can therefore make the worker request any address it can reach, including services on the
  host's private network.
- The worker's API listens on `127.0.0.1:8001` only (the port of `AIM_WORKER_URL`). Every request needs the bearer token in
  `/config/worker.token`, which the worker keeps at mode 0600 and reuses across restarts. That includes `POST /shutdown`. On Windows the
  protection is the config folder's access list (only your account, SYSTEM and Administrators; [deploy.md](deploy.md#folders-and-their-privacy)), and a
  native run's web server also listens on `127.0.0.1` only, unless `HOSTNAME` is set. On a
  filesystem that cannot hold modes (vfat, exFAT, some CIFS mounts) it logs
  `Could not set mode 0600 on /config/worker.token: …` and starts anyway.
- rclone's remote-control API can read and write every remote in `rclone.conf`. Before `v1.19.5` it listened on `127.0.0.1:5572` without authentication, so any program that could reach that port could use it. Since `v1.19.5` it needs a user name and a password made anew for each start, passed in the child's environment (never its command line) and kept in memory only; it listens on 5572 when that is free and on another free loopback port when it is not.
- With the compose file's own network, only processes inside the container reach those two
  ports. With `network_mode: host`, every process on the host can reach the worker's port (which needs the token) and rclone's (which, since `v1.19.5`, needs the password it was started with).
- `AIM_AUTH=off` removes login altogether; see [Login and sessions](#login-and-sessions).
- Never set `AIM_TEST_HOOKS=1` on a production stack. It adds the end-to-end tests' routes, one of
  which deletes every row in the database (`POST /test/seed` adds rows to a running instance), and with `AIM_AUTH=off` anyone on the network can call
  them (from a browser, only through the accepted host and a same-origin `Origin`).
