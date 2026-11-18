# Media from real cameras

A slot for real files the transforms' lane tests can run when they are here. Everything the lane's tools can make (ffmpeg
clips, `heif-enc` HEIC files, exiftool-written metadata) is generated there and never committed (R535); a file belongs in
this folder only when no tool can make it. A case runs for each file that is present and is skipped for each that is not,
so an empty folder is fine.

| File | What it is | The case it feeds |
| --- | --- | --- |
| `phone.heic` | A HEIC from your phone (an iPhone or an Android), ideally a portrait, so it has a rotation property. | `apps/worker/src/transforms/heif.lane.test.ts`: it converts to one JPEG with the same capture time and camera as the HEIC, and the JPEG's `Orientation` is not left turned. |
| `camera.hif` | A 10-bit `.HIF` from a Canon or Sony body (HDR PQ or HLG if the camera has it on). | The same test: it converts to one JPEG with the HIF's capture time or, tagged PQ or HLG, passes through (the transform tone-maps neither). |
| `raw-<camera>.<ext>` (for example `raw-a7iii.arw`, `raw-r5.cr3`) | A RAW file from each body you own, in its own extension. Any size; a RAW is usually over 100 KB, so this slot is for running on your machine, not for committing. | `apps/worker/src/transforms/preview-jpeg.lane.test.ts`: it gives the largest embedded preview as an upright JPEG with the RAW's capture time (or passes through when the preview is under 1600 px), and converts at `min_long_edge` 1 whenever the file embeds a JPEG. The same files feed `apps/worker/src/transforms/dng.lane.test.ts` (any RAW but a `.dng`): it needs `dnglab` on the PATH (the Linux lane installs the pinned release; on your machine, the release's binary) and gives a DNG that exiftool reads with the RAW's capture time, make and model, or, for a camera dnglab does not support, passes the RAW through with dnglab's message in the job log. |
| `3d.mpo` | A 3D photo (Nintendo 3DS, Fujifilm W3). | The same test: the left eye, and with `both_eyes` the right as well, both JPEGs of one size. |

Two ways to use the slot, both the owner's:

- **On any machine** (the HEIC transform decodes with the built-in decoder, so no libheif is needed): copy the files in and run
  `corepack pnpm exec vitest run apps/worker/src/transforms/heif.lane.test.ts`. Nothing needs committing. The RAW and MPO
  files need only exiftool and sharp, which every install has: run
  `corepack pnpm exec vitest run apps/worker/src/transforms/preview-jpeg.lane.test.ts`.
- **In the Linux lane** (`corepack pnpm preflight:linux`, which archives the committed tree): commit the files. A committed
  binary stays at or under 100 KB (R535); a phone photo is usually larger, so shoot at the lowest resolution, and
  strip the GPS position first (`exiftool -gps:all= file`), since the repository keeps what is committed.
