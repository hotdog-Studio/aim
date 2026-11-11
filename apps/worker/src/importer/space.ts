import path from 'node:path';
import type { MediaFile } from '@aim/core/plugins';
import type { TransformInstance } from '@aim/core/settings';
import type { PluginRegistry } from '../plugins/registry.ts';
import { appliesTo } from '../transforms/stage.ts';
import { isDngInput } from '../transforms/dng.ts';

/**
 * The work-space estimate before the transform phase (D5, C4-04). Every derived file of a job sits in `<config>/work/<job>` until the
 * export phase ends, and that volume also holds the database, so the phase asks first: the sum, over the enabled instances, of the
 * sizes of the files each applies to times the instance's output factor. When it does not fit in the free space less
 * `WORK_RESERVE_BYTES`, the transforms are skipped and the originals are exported.
 *
 * The factors are one table, `OUTPUT_FACTORS`, a technical choice (D5): a derived file is never taken for smaller than its
 * input unless the type guarantees it. What the estimate leaves out on purpose: a merge's aligned TIFFs and a tool's scratch (they are
 * removed per group; the reserve covers a group's), and a chain (a later instance reading what an earlier one derived: each instance
 * is counted over the originals, which the factors' slack covers).
 */

/** What an instance's settings say about its output: the `config` is as stored, so a field may be missing (the schema's default holds). */
type Config = Readonly<Record<string, unknown>>;

/**
 * Output bytes per input byte, by transform type. 1 is "as big as its input", the floor for everything that re-encodes or copies:
 * - `dng`: lossless DNG is about the RAW's size; uncompressed is larger (1.5); embedding the original adds its size (+1).
 * - `heif`: a quality-90 JPEG of a HEIC is 2-3 times larger than the HEIC.
 * - `video`: a proxy is a 1080p H.264 encode or the camera's own proxy, guaranteed smaller than camera footage (0.5); a compatible MP4
 *   is full resolution (1, "about the card's size").
 * - `hdr` and `focus-stack`: one merged picture per group, a JPEG (1) or a 16-bit TIFF (4: deflate does not make it small).
 * - `metadata`: an `.xmp` sidecar by default (0, a few hundred bytes), a stamped copy of the file with `write: copy` (1).
 * - `preview-jpeg`, `share`, `panorama`, `timelapse` and any drop-in the table does not know: 1.
 */
const OUTPUT_FACTORS: Readonly<Record<string, (config: Config) => number>> = {
  dng: (c) => (c.compression === 'none' ? 1.5 : 1) + (c.embed_original === true ? 1 : 0),
  heif: () => 3,
  video: (c) => (c.preset === 'compatible' ? 1 : 0.5),
  hdr: (c) => (c.format === 'tiff' ? 4 : 1),
  'focus-stack': (c) => (c.format === 'tiff' ? 4 : 1),
  metadata: (c) => (c.write === 'copy' ? 1 : 0),
};

/** Output bytes per input byte for `instance` (`OUTPUT_FACTORS`; 1 for a type the table does not list). */
export function outputFactorOf(instance: TransformInstance): number {
  return OUTPUT_FACTORS[instance.type]?.(instance.config) ?? 1;
}

const HEIF_EXTENSIONS: ReadonlySet<string> = new Set(['heic', 'heif', 'hif']);

/** Whether the type reads `file` at all, beyond what the instance's "applies to" says: a default instance applies to photos and videos alike. */
function readsFile(instance: TransformInstance, file: MediaFile): boolean {
  switch (instance.type) {
    case 'dng':
      return isDngInput(file.relpath);
    case 'heif':
      return HEIF_EXTENSIONS.has(path.posix.extname(file.relpath).slice(1).toLowerCase());
    case 'video':
      return file.kind === 'video';
    default:
      return true;
  }
}

/**
 * The bytes the enabled `instances` are expected to write for `files`. `originalOnly` holds the rows of a retried merge group, which a
 * type that takes groups forms none over (O10): they count for the single-file types only.
 */
export function estimateOutputBytes(
  instances: readonly TransformInstance[],
  files: readonly MediaFile[],
  registry: PluginRegistry,
  originalOnly: ReadonlySet<number>,
): number {
  let total = 0;
  for (const instance of instances) {
    if (!instance.enabled) continue;
    const factor = outputFactorOf(instance);
    const grouped = registry.transformers.get(instance.type)?.groups !== undefined;
    for (const file of files) {
      if (grouped && originalOnly.has(file.fileRowId)) continue;
      if (appliesTo(instance, file) && readsFile(instance, file)) total += file.size * factor;
    }
  }
  return total;
}
