# Fixture cards

Fake camera cards for the worker tests, run through `AIM_FAKE_DEVICES`. The card directories next to this file are generated and gitignored (`test/fixtures/cards/*/`); only this README is committed.

They are built from a 1x1 JPEG and a 2 s, 16x16 MP4 clip that ffmpeg can decode, with dates and models written by `exiftool` and file mtimes fixed, so dedupe keys are stable across regenerations. The Vitest `globalSetup` (`test/global-setup.ts`) builds any card that is missing before the worker tests start.

Regenerate everything:

    node scripts/make-fixture-cards.mjs --force

or one card: `node scripts/make-fixture-cards.mjs --force dupes`. Definitions live in `test/fixtures/cards.ts`.

| Card | Purpose |
| --- | --- |
| `basic` | Four photos (one RAW), a clip, a GoPro `.LRV` proxy and an AppleDouble file, all dated 2026-10-23. Imports to five files. |
| `noexif` | One JPEG with no EXIF and a 1970 mtime: date fallback. |
| `dupes` | `DCIM/100A/DSC_0001.JPG` (1 KiB) and `DCIM/101A/DSC_0001.JPG` (2 KiB): the in-job duplicate rule (`_1`). |
| `nodcim` | `REC001.MP4` at the card root, no `DCIM`. |
| `second-camera` | Three JPEGs from a `DJI Mini 4`, dated 2026-10-24. |
| `big` | Twenty 2 MiB JPEGs, long enough to cancel or interrupt an import. |
| `many` | Sixty-one tiny JPEGs without EXIF, dated 2026-10-23 by their mtime: one more than the job page thumbnail strip carries in its first 60, so the last tile loads through the strip route. |
| `pair-sidecar` | `DSC.ARW`, `DSC.JPG` and `DSC.xmp`: a RAW+JPEG pair with a sidecar. |
| `sony-xavc` | A Sony XAVC S card: a `DCIM` still, `PRIVATE/M4ROOT/CLIP/C0001.MP4` with `C0001M01.XML`, the `PRIVATE/M4ROOT/SUB/C0001S03.MP4` proxy, and `PRIVATE/M4ROOT/MEDIAPRO.XML`, a support file. |
| `avchd` | `PRIVATE/AVCHD/BDMV`: two `.MTS` streams in `STREAM`, `CLIPINF`, `PLAYLIST`, `INDEX.BDM` and `MOVIEOBJ.BDM`. |
| `canon-cinema` | Canon Cinema EOS XF-AVC: `CONTENTS/CLIPS001/<clip>/<clip>.MXF` with `.XML` and `.CIF` beside it (stub bytes). |
| `p2` | Panasonic P2: `CONTENTS/VIDEO` and `AUDIO` MXF, `CLIP` XML, a `PROXY` MP4, an `ICON` BMP and `LASTCLIP.TXT` at the card root, a support file (stub bytes). |
| `xdroot` | Sony XDCAM / XAVC: `XDROOT/Clip/C0001.MXF` and its XML, an `XDROOT/Sub` proxy, `MEDIAPRO.XML` and `DISCMETA.XML` (stub bytes). |
| `braw` | Blackmagic: two `.braw` clips and a `.sidecar` at the card root (stub bytes). |
| `red` | RED: `A001_C001_0101XX.RDM/A001_C001_0101XX.RDC/` with two `.R3D` segments and an `.RMD` (stub bytes). |
| `action-cams` | A GoPro, a DJI and an iPhone under `DCIM`: `GX010001.MP4` with its `.THM` and the `GL010001.LRV` proxy, `DJI_0001.MP4` with its `.SRT` and `.LRF` proxy, `IMG_0001.HEIC` with its `.AAE` (stub bytes, one playable DJI clip). |
| `usb-stick` | A USB stick: two JPEGs and a clip under `Backup/` and no camera folder. It stays `not_camera`. |
| `zoom-recorder` | A Zoom field recorder: `FOLDER01/ZOOM0001.WAV` is a Broadcast Wave with a `bext` date (2026-10-23 10:00:01, its mtime a day later), `FOLDER02/ZOOM0002.WAV` a plain WAV dated by its mtime, and `ZOOM0001.hprj` an ignored project file. |
