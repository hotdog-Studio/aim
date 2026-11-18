import { z } from 'zod';
import type { TransformerType } from '@aim/core/plugins';
import { alignArgs as mergedAlignArgs, fusedTransformer, mergeDeps, refuseKind } from './merge-common.ts';
import type { FuseJob, Labels, MergeDeps } from './merge-common.ts';

/**
 * The built-in focus stack (Task 112): one picture, sharp all through, from a focus bracket (the same scene shot with the focus
 * moved a step each time, as macro and landscape shooters do). `align_image_stack -m` lines the frames up and corrects the
 * change of magnification a focus step causes ("focus breathing"); `enfuse` then blends them by contrast with hard masks, so
 * every part of the picture comes whole from the one frame in which it is sharpest. It is the HDR merge's twin (Task 110) with
 * other tool settings: a grouped transform (R538) that hands the stage one bracket per call, the stack sits on the first file's
 * row, and with `keep_original` off the frames it used are dropped for it (R570). Both run on the shared flow in `merge-common.ts`.
 *
 * `enfuse` reads JPEG, TIFF and PNG, never RAW, so each shot contributes one such picture (R539): the JPEG of a RAW+JPEG pair,
 * else the largest JPEG embedded in the RAW (Task 105's extractor). The job log says which it used.
 */

export const FOCUS_STACK_TYPE = 'focus-stack';
export const FOCUS_STACK_VARIANT = 'stacked';

export const FocusStackConfigSchema = z.object({
  format: z
    .enum(['jpeg', 'tiff'])
    .default('jpeg')
    .meta({ title: 'Format', description: 'JPEG (small, 8-bit) or TIFF (large, 16-bit, for editing the stack further).' }),
  quality: z.number().int().min(1).max(100).default(92).meta({ title: 'JPEG quality', description: 'For the JPEG format, 1 to 100. A TIFF is not compressed lossily.' }),
});
export type FocusStackConfig = z.infer<typeof FocusStackConfigSchema>;

const LABELS: Labels = { label: 'Focus stack', noun: 'stack', unit: 'shots' };

// --- The arguments ---------------------------------------------------------------------------------------

/**
 * `align_image_stack`'s arguments: aligned TIFFs `<prefix>0000.tif`..., `-m` to optimise the field of view of every frame but
 * the first (the magnification change between focus steps), cropped to the area every frame covers, 16 control points per cell. `retry` is
 * the second run's, after the first one failed: errors up to 5 pixels kept (see `merge-common.ts`).
 */
export const alignArgs = (prefix: string, images: readonly string[], retry = false): string[] => mergedAlignArgs(prefix, images, true, retry);

/**
 * `enfuse`'s arguments: only the contrast weight counts (the sharpest frame wins at each pixel), the window it judges contrast in
 * is 5 pixels, and `--hard-mask` takes each pixel whole from one frame instead of averaging neighbours (an average of a sharp and a
 * blurred frame is half blurred). The extension of `out` picks the format; a TIFF is 16-bit and Deflate-compressed.
 */
export const enfuseArgs = (aligned: readonly string[], out: string, config: FocusStackConfig): string[] => [
  '-o',
  out,
  '--exposure-weight=0',
  '--saturation-weight=0',
  '--contrast-weight=1',
  '--hard-mask',
  '--contrast-window-size=5',
  ...(config.format === 'tiff' ? ['--depth=16', '--compression=deflate'] : [`--compression=${config.quality}`]),
  ...aligned,
];

// --- The transformer -------------------------------------------------------------------------------------

/** The things tests replace: a RAW's embedded preview and the exiftool write. */
export type FocusStackDeps = MergeDeps;

/** The stack's job for one instance: `<workDir>/focus-stack-<instance>/<folders>/<EXT>/<variant or original>/<stem>.stacked.<jpg|tif>` is where it goes (R564). */
const jobOf = (instanceId: string, config: FocusStackConfig, deps: FocusStackDeps): FuseJob => ({
  labels: LABELS,
  deps,
  typeId: FOCUS_STACK_TYPE,
  instanceId,
  variant: FOCUS_STACK_VARIANT,
  suffix: `.stacked.${config.format === 'tiff' ? 'tif' : 'jpg'}`,
  align: (prefix, images) => alignArgs(prefix, images),
  alignRetry: (prefix, images) => alignArgs(prefix, images, true),
  enfuse: (aligned, out) => enfuseArgs(aligned, out, config),
  refusal: (group) => refuseKind(group, 'exposure'),
});

export type FocusStackTransformerType = TransformerType<typeof FocusStackConfigSchema>;

/** The focus stack; `overrides` replace what a unit test cannot have (a RAW with an embedded preview, exiftool on a stub file). */
export function createFocusStackTransformer(overrides: Partial<FocusStackDeps> = {}): FocusStackTransformerType {
  const deps = mergeDeps(overrides);
  return {
    pluginKind: 'transformer',
    typeId: FOCUS_STACK_TYPE,
    displayName: 'Focus stacking',
    config: FocusStackConfigSchema,
    groups: { by: 'bracket', min_files: 3 },
    create: (instanceId, config) => fusedTransformer(jobOf(instanceId, config, deps)),
  };
}

export const focusStackTransformer: FocusStackTransformerType = createFocusStackTransformer();
