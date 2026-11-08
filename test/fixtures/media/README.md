# Media from real cameras

A slot for real files the transforms' lane tests can run when they are here. Everything the lane's tools can make (ffmpeg
clips, `heif-enc` HEIC files, exiftool-written metadata) is generated there and never committed (R535); a file belongs in
this folder only when no tool can make it. A case runs for each file that is present and is skipped for each that is not,
so an empty folder is fine.

| File | What it is | The case it feeds |
| --- | --- | --- |
| `phone.heic` | A HEIC from your phone (an iPhone or an Android), ideally a portrait, so it has a rotation property. | `apps/worker/src/transforms/heif.lane.test.ts`: it converts to one JPEG with the same capture time and camera as the HEIC, and the JPEG's `Orientation` is not left turned. |
| `camera.hif` | A 10-bit `.HIF` from a Canon or Sony body (HDR PQ or HLG if the camera has it on). | The same test: it converts to one JPEG with the HIF's capture time or, tagged PQ or HLG, passes through (the transform tone-maps neither). |

Two ways to use the slot, both the owner's:

- **On a machine with libheif** (`libheif-examples` on Debian or Ubuntu, `libheif` with Homebrew): copy the files in and run
  `corepack pnpm exec vitest run apps/worker/src/transforms/heif.lane.test.ts`. Nothing needs committing.
- **In the Linux lane** (`corepack pnpm preflight:linux`, which archives the committed tree): commit the files. A committed
  binary stays at or under 100 KB (R535); a phone photo is usually larger, so shoot at the lowest resolution, and
  strip the GPS position first (`exiftool -gps:all= file`), since the repository keeps what is committed.
