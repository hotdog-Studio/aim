# Try AIM without hardware: the demo

The demo is a running AIM that needs no card reader, no camera and no USB passthrough. With a checkout of this repository, Node 24 and
Docker (Docker Desktop is fine, on Windows, macOS or Linux) one command starts it, and a second "inserts" a card. It has a card reader
to put cards in, a camera to connect, two drop folders, an rclone remote, browser upload, every built-in destination writing
somewhere you can open, every notifier delivering somewhere you can read, transforms working on real-looking media and a history to
browse. Nothing in it is part of the AIM image: the demo lives in `demo/`, `docker-compose.demo.yml` and `scripts/demo*`, and the
Dockerfile copies none of it (a test checks that).

```sh
corepack pnpm install          # once: the card builders and the demo script run from the checkout
node scripts/demo.mjs up       # builds the image when it is missing, makes the cards, starts the stack, applies demo/settings.json
```

Open <http://127.0.0.1:8090> and log in as `demo` with the password `demo-demo-1`. Then:

```sh
node scripts/demo.mjs plug holiday      # insert a card: AIM sees it within three seconds and imports it
node scripts/demo.mjs history           # or let a scripted tour import one of everything
node scripts/demo.mjs down              # stop (the folders in ./demo keep what AIM wrote)
node scripts/demo.mjs reset             # stop and empty ./demo
```

`up` needs the first run to download the tools of the card builder and to build the image (a few minutes); later runs reuse both.
Set `AIM_DEMO_IMAGE` to use an image you built yourself (`docker build -t aim .`, the default name), and `AIM_DEMO_PORT` (8090),
`AIM_DEMO_SINK_PORT` (8092) or `AIM_DEMO_NTFY_PORT` (8091) when a port is taken.

## What to look at

| Where | What it shows |
| --- | --- |
| <http://127.0.0.1:8090> | AIM: the Dashboard (cards, running jobs), Jobs, Cards, Notifications and Settings |
| `./demo/import/` | what the destinations wrote: `photos` (Year / Date, with the `.xmp` stamps), `mirror` (the card's own tree with an ASC MHL history), `rclone`, `restic` (a repository: browse it with `restic`), `jellyfin`, `manifests` (the job manifest as JSON and CSV), `script` (what the Script exporter was given) |
| <http://127.0.0.1:8091/aim-demo> | ntfy's own web page, with the messages AIM sends |
| <http://127.0.0.1:8092> | the webhook sink: every request the Webhook exporter and the Webhook notifier sent, newest first (`/requests` as JSON; add `?delay=3000` to a URL in Settings to hold the answer for three seconds) |

## Commands

| Command | What it does |
| --- | --- |
| `up [--build]` | makes `./demo/*`, builds the fixture cards and the demo cards, builds the image when it is missing (or with `--build`), starts the stack, then logs in and applies `demo/settings.json` |
| `plug <card>` / `unplug [<card>]` | puts a card in the demo card reader (a folder in `./demo/reader`) and takes it out; no name takes out every card |
| `camera on [<card>]` | connects the fake camera with the card's `DCIM` folder (default `second-camera`); AIM polls it like a real PTP camera |
| `camera off` / `camera busy [on\|off]` | disconnects it / makes another program "hold" it, so AIM shows "Camera busy or locked" |
| `drop <card> [inbox\|moved]` | copies a card into a drop folder: `inbox` keeps what was imported, `moved` moves it into `.aim-done` afterwards |
| `remote <card>` | copies a card into the folder the rclone source lists |
| `history` | the scripted tour below |
| `cards` | lists every card you can plug |
| `down` / `reset` | stops the stack / stops it and empties `./demo` (through the image: what AIM wrote there is root-owned on Linux) |

A card is copied through a dot folder and one rename, with its file times kept: a file's modification time is part of AIM's
dedupe key and dates files that carry no EXIF, so a card plugged in a second time imports nothing new, as in life. To import the same card
again, `reset`, or plug a different one.

## The cards

`node scripts/demo.mjs cards` lists them. Two are made for the demo, in `test/fixtures/demo-cards/` (gitignored, rebuilt when the
generators change), by the same tools as the transform tests; they are built in a throwaway container, so the host needs only Docker:

- `holiday`: 24 photos of 1600 by 1200 on two days with Canon EXIF and a position (Rio de Janeiro), a RAW and JPEG pair, an iPhone HEIC,
  a 3DS-style MPO, an H.264 and an HEVC clip and a voice memo. Photos are minutes apart, so no group transform takes them for a set.
- `brackets`: an HDR bracket (three exposures), a three-frame panorama, a four-frame focus stack and thirty interval frames: the HDR merge,
  the panorama, the focus stack and the timelapse each produce their file.

The others are the test fixture cards (`test/fixtures/cards`, built by `node scripts/make-fixture-cards.mjs`): `basic`, the
pro-camera layouts (`braw`, `red`, `p2`, `xdroot`, `canon-cinema`, `sony-xavc`, `avchd`), `zoom-recorder`, `noexif`, `dupes`, `many`, `big`,
a `usb-stick` with no camera folder (AIM leaves it alone: "not a camera"), `nodcim`, and more.

## The tour

`node scripts/demo.mjs history` plugs cards in one after the other, waits for each job, prints what happened to it, and leaves: a plain success;
the same card put in again (every file is remembered, so nothing is imported; **since `1.19.25` such a check leaves no job** ([operations.md](operations.md#a-check-that-finds-nothing)), so the tour's step waits instead for the card's row to read "Checked: nothing new to import", then reads the job list to see that none was added and says so, and fails the step if one was; the step has not been run); `holiday` and `brackets` with every
transform; each pro camera card; a photo with no EXIF date; duplicate names together with a **partial** job (the `Backup (needs a mount)`
destination is switched on for one import: its folder is not a mount point); a stick AIM ignores; a big card **cancelled** and a card
**pulled out**, each once it has copied its first files; a folder dropped into the inbox and one moved aside after import; a folder on the
rclone remote; an **interrupted** job (the AIM container is restarted in the middle of an import: the stop waits for the file a running job is copying, so
the step reads the job back and says what became of it); and a camera import. A step that cannot finish says so and the tour goes on;
one that was too quick to interrupt says that. Browser upload is not scripted: use the Upload button on the Dashboard.

## What is real and what is faked

- **Real**: AIM itself (the image), its worker, database, transforms (ffmpeg, libheif, Hugin, enfuse and enblend are in the image), the Folder,
  rclone, Restic, Manifest, Script and Webhook exporters writing to their destinations, ntfy (the real server), the drop folders, the rclone
  source (a `local` remote, `demo/rclone.conf`), and the notification inbox.
- **Faked**: the card reader and the camera. The reader is a plug-in source (`demo/plugins/demo-reader.mjs`, model "Demo card reader") over a
  folder: it behaves like a reader (checks the camera folders, "Safe to remove", Unmount) but mounts nothing, which is also why the `block`
  source is switched off in the demo. The camera is the test suite's fake `gphoto2` (`test/fixtures/bin/gphoto2`), driven by a state file.
- **Stand-ins**: Immich, Jellyfin, Emby, Plex and Gotify are the test suite's models (`apps/worker/test/msw`), served by a small container
  (`scripts/demo/services.mjs`). They check API keys and answer the calls AIM makes; they are not the real servers. Immich is the model of
  its upload API (a bulk check, an upload, albums), not a server with a library to browse; Jellyfin is enabled, Emby and Plex are set up and
  switched off. The Immich (CLI) exporter is left out of the demo.
- **Limits of the media**: no RAW file can be made, so the "RAW" of `holiday` is a JPEG under a `.CR3` name: it has no thumbnail, and the DNG
  transform is switched off. The pro-camera fixture cards hold stand-in bytes, so a transform that reads them (the video proxy of an
  `action-cams` clip) reports a failure: that is what a failed transform looks like.

## Where things are set

`demo/settings.json` is applied by `up` through the same API the Settings page uses; open Settings to see (and change) all of it. The
login is `demo` / `demo-demo-1`. Sources: the demo reader, the camera, two drop folders, an rclone remote. Destinations: twelve are set up and nine are on (Emby, Plex and the backup destination are off), in the
order the manifest, script and webhook (which list what the others did) come last. The notifiers (ntfy, Gotify, Webhook) hear all five
events. To start again from a clean slate, `reset`, then `up`.

On Linux, Docker creates the folders in `./demo` as root unless they exist: `up` makes them as you first. The container writes as root, so
use `reset` (which empties them through the image) instead of `rm -rf`.
