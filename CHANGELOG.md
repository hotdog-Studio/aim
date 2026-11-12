# Changelog

All notable changes to AIM are in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the version
numbers follow AIM's own scheme, `1.<sprint>.<patch>` ([docs/versioning.md](docs/versioning.md)): the minor number is the sprint, and each
green build of a sprint's branch is a patch release. There is one section per minor version, with its patch releases summarised. The
releases are the git tags `v1.0.0` to `v1.17.2`; the tag `v0.1.0` is the first pipeline commit and stays as a record.

## [Unreleased]

The sprint's fourth wave, planned as `v1.17.3`, not tagged yet.

### Added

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

- When a card sidecar and a metadata transform's sidecar render to one destination name at a Folder or Media server destination, the card's is written first and the
  transform's over it, whatever the collision rule; the card's is then not counted as copied, so a move or delete after import keeps the clip and its sidecars. Only
  the card sidecar the same import just wrote is replaced, never a file that was there before.
- A copy's modified time is set on its temporary file before the rename, so a destination that refuses the change fails the copy without leaving a file under the final name.
- The operations guide, the README and the specification no longer say what the code does not do: a date taken from a file's modified time renders
  in `TZ` (there is no `{mtime}` token), `AIM_EXTENSIONS` only seeds the first start, the shipped compose file has the login off, the Jobs page is not an
  "Activity list", and the CI description is Jenkins' stages.
- The operations guide says what a worker restart does to an rclone remote's folders: they are listed and offered again, and with auto-import on the
  job skips the files already imported (a destination that lacks one still gets it); a drop folder keeps a stored fingerprint, so it shows as Imported without a job.

### Fixed

- The Service badge stayed "ok" when the live update stream failed before it ever opened.
- The rules form's list of reasons the server refused the rules is a valid list for screen readers.

## [1.17.x] - 2026-11-11

Sprint 17, hardening from a full review of the project. Waves 1 to 3 are tagged `v1.17.0`, `v1.17.1` and `v1.17.2`.

### Security

- A drop folder's After import step (move or delete) takes a file only when its own bytes are recorded at every enabled destination that keeps a
  copy. A file that fails the rule stays, and the job log says how many were kept and why. Sidecars, the original a transform replaced, the first
  file of a merge and files only a Manifest, Webhook or Script handled are no longer removed.
- Cards are mounted read-only after `blockdev --setro`, and only for the filesystems on an allowlist, so a dirty journal is never replayed. Any
  other filesystem reads "Unsupported filesystem" and is not mounted. Devices behind the worker's own mounts are skipped.
- An open event stream ends within 15 seconds of its session being revoked or expiring.
- Setup, login and every other mutating route refuse a cross-site "simple" request; a body must be `application/json`.
- With the login off (`AIM_AUTH=off`), AIM accepts only the host of `AIM_PUBLIC_URL` (or localhost) and sends `frame-ancestors 'none'`.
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

### Changed

- An automatic drop job waits until its folder settles; a manual Import imports at once.
- The Immich (CLI) exporter honours Cancel at any point.
- When the work folder has no room for the transforms, they are skipped with one warning and the originals are exported; the job succeeds.
- A releasing build whose loop-device stage was skipped is marked UNSTABLE and pushes no tag and no image.

### Fixed

- Two files whose folder names differ only outside ASCII no longer share one work path.
- A timelapse's `creation_time` is the true UTC instant of its first frame.
- The GPX geotag leaves a location-stripped share copy without a position.
- A cut Retry plans from the evidence of what landed, and a renamed copy is recognised by name or by content.
- The lint-rule tests lint their samples whatever `CI` says, so they pass on Jenkins as they do locally.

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

[Unreleased]: https://github.com/hotdog-Studio/aim/compare/v1.17.2...HEAD
[1.17.x]: https://github.com/hotdog-Studio/aim/compare/v1.16.3...v1.17.2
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
