import { z } from 'zod';
import type { TransformerType } from '@aim/core/plugins';
import { alignArgs as mergedAlignArgs, copyArgs as mergedCopyArgs, fusedTransformer, mergeDeps, refuseKind } from './merge-common.ts';
import type { FuseJob, Labels, MergeDeps } from './merge-common.ts';

/**
 * The built-in HDR merge (Task 110): one picture from an exposure bracket. `align_image_stack` (Hugin's tool) lines up
 * hand-held frames and `enfuse` blends them by exposure ("exposure fusion": the well-exposed parts of each frame are kept, so
 * there is no separate tone-mapping step). It is a grouped transform (R538): the stage hands it one bracket per call, the merged
 * file sits on the bracket's first file's row, and with `keep_original` off the frames are dropped for it.
 *
 * `enfuse` reads JPEG, TIFF and PNG, never RAW, so each shot contributes one such picture (R539): the JPEG of a RAW+JPEG
 * pair, else the largest JPEG embedded in the RAW (Task 105's extractor). The job log says which it used. A group whose files say
 * they are a FOCUS bracket passes through (R578; the focus stack takes those). What the group transforms share (the shots, the
 * align step, the scratch folder, the metadata copy, the pass-through) lives in `merge-common.ts`.
 */

export const HDR_TYPE = 'hdr';
export const HDR_VARIANT = 'hdr';

export const HdrConfigSchema = z.object({
  format: z
    .enum(['jpeg', 'tiff'])
    .default('jpeg')
    .meta({ title: 'Format', description: 'JPEG (small, 8-bit) or TIFF (large, 16-bit, for editing the merge further).' }),
  quality: z.number().int().min(1).max(100).default(92).meta({ title: 'JPEG quality', description: 'For the JPEG format, 1 to 100. A TIFF is not compressed lossily.' }),
});
export type HdrConfig = z.infer<typeof HdrConfigSchema>;

const LABELS: Labels = { label: 'HDR merge', noun: 'merge', unit: 'shots' };

// --- The arguments ---------------------------------------------------------------------------------------

/**
 * `align_image_stack`'s arguments: aligned TIFFs `<prefix>0000.tif`..., cropped to the area every frame covers, 16 control points per grid
 * cell. `retry` is the second run's, after the first did not succeed: errors up to 5 pixels kept (see `merge-common.ts`).
 */
export const alignArgs = (prefix: string, images: readonly string[], retry = false): string[] => mergedAlignArgs(prefix, images, false, retry);

/**
 * `enfuse`'s arguments: exposure weighting first (well-exposed pixels), a little saturation, no contrast weight (that is for
 * focus stacks), the output last-but-the-inputs. The extension of `out` picks the format; a TIFF is 16-bit and Deflate-compressed.
 */
export const enfuseArgs = (aligned: readonly string[], out: string, config: HdrConfig): string[] => [
  '-o',
  out,
  '--exposure-weight=1',
  '--saturation-weight=0.2',
  '--contrast-weight=0',
  ...(config.format === 'tiff' ? ['--depth=16', '--compression=deflate'] : [`--compression=${config.quality}`]),
  ...aligned,
];

/**
 * exiftool's arguments to give the merge the first frame's metadata: everything but the embedded images (they show the frame,
 * not the merge) and the pixel dimensions (the merge is cropped to the area every frame covers). The pixels are as the sensor
 * saw them (the tools do not turn them by EXIF, proven in the Linux lane), so `Orientation` is copied as it is.
 */
export const copyArgs = (src: string): string[] => mergedCopyArgs(src, 'keep');

// --- The transformer -------------------------------------------------------------------------------------

/** The things tests replace: a RAW's embedded preview and the exiftool write. */
export type HdrDeps = MergeDeps;

/** The merge's job for one instance: `<workDir>/hdr-<instance>/<folders>/<EXT>/<variant or original>/<stem>.hdr.<jpg|tif>` is where it goes (R564). */
const jobOf = (instanceId: string, config: HdrConfig, deps: HdrDeps): FuseJob => ({
  labels: LABELS,
  deps,
  typeId: HDR_TYPE,
  instanceId,
  variant: HDR_VARIANT,
  suffix: `.hdr.${config.format === 'tiff' ? 'tif' : 'jpg'}`,
  align: alignArgs,
  enfuse: (aligned, out) => enfuseArgs(aligned, out, config),
  // A focus bracket is the focus stack's (R578), the mirror of its exposure check.
  refusal: (group) => refuseKind(group, 'focus'),
});

export type HdrTransformerType = TransformerType<typeof HdrConfigSchema>;

/** The HDR merge; `overrides` replace what a unit test cannot have (a RAW with an embedded preview, exiftool on a stub file). */
export function createHdrTransformer(overrides: Partial<HdrDeps> = {}): HdrTransformerType {
  const deps = mergeDeps(overrides);
  return {
    pluginKind: 'transformer',
    typeId: HDR_TYPE,
    displayName: 'HDR merge',
    config: HdrConfigSchema,
    groups: { by: 'bracket', min_files: 3 },
    create: (instanceId, config) => fusedTransformer(jobOf(instanceId, config, deps)),
  };
}

export const hdrTransformer: HdrTransformerType = createHdrTransformer();
