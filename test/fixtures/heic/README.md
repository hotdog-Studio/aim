# HEIC files for machines with no libheif tool

Four small HEVC HEIC files, committed because Windows has no `heif-enc` to make them: the Linux lane generates its HEICs with `heif-enc`
and never commits them (R535), and the tests that run on both machines need real files. Each is under 100 KB. They are what the
built-in HEIC decoder (libheif as WebAssembly, `apps/worker/src/transforms/heif-wasm.ts`) is tested on, on Windows and on Linux.

| File | What it is |
| --- | --- |
| `scene-320.heic` | One 320x240 image: the lane's scene, red on the left half, blue top right, green bottom right. No EXIF. |
| `scene-320-exif.heic` | The same image with the colour description added (see below) and EXIF, XMP and a GPS position written by exiftool: Canon EOS R5, `2026:10:23 14:05:06` at +02:00, a synthetic position in Rio de Janeiro (the lane's own `LANE_PLACE`), copyright `AIM lane`, title `Lane scene`, `Orientation` 6 with no rotation property. |
| `scene-grid.heic` | The scene at 2048x1536, which the encoder stores as a grid of twelve 512x512 tiles, as a phone does for a large photo. |
| `scene-two.heic` | Two images (the scene twice) in one file, the first the primary one: an image collection. |

`test/helpers/heic-fixtures.ts` makes the variants the tests use (a rotation, a mirror, an ICC profile, a PQ or HLG colour description) by
adding an item property to a copy, the way `test/helpers/heic-patch.ts` does for the lane's files. No encoder is needed.

## How they were made

By the Windows HEIF encoder (Microsoft's, through the Windows Imaging Component; the Store's HEIF and HEVC extensions), on Windows 11, by
`wic-encode.ps1` in this folder: `-Width 320 -Height 240`, `-Width 2048 -Height 1536`, and `-Frames 2` for the collection. Encoding again
gives the same bytes for two of the three and differs by eight bytes of tile data in the grid (the encoder is hardware): the committed
bytes are the fixtures.

Two facts about this encoder's files the tests rely on:

- It codes BT.709 full-range YCbCr and writes no `colr` box, so a decoder that assumes another matrix shows the red as (203, 10, 31)
  instead of (220, 30, 30). The tests add the `colr` `nclx` property (BT.709 matrix, full range) the way a phone's file has it, and then
  libheif's red is (220, 30, 29): the file's colour as the encoder meant it. `scene-320-exif.heic` already has it.
- exiftool's own HEIC writing is not repeatable on its files (in 9 of 22 runs measured it left an unreadable `iloc` box, which libheif
  refuses), so the EXIF file was written once, checked (libheif, exiftool and Windows' own decoder read it), and committed; nothing writes
  EXIF into these files at test time.

## Checked against

libheif 1.23.5 (`libheif-js` 1.23.5) and Windows' own HEIF decoder decode these files to the same picture: a mean difference of 0.22 of
255 over the single image (the difference is the chroma edges of the three flat regions, where the two upsample differently). For the
grid, Windows' decoder ignores the `colr` property of the grid item and shows other colours; libheif's pixels are within 3 of the scene's
known colours.
