import type { TransformerType } from '@aim/core/plugins';
import { dngTransformer } from './dng.ts';
import { focusStackTransformer } from './focus-stack.ts';
import { hdrTransformer } from './hdr.ts';
import { heifTransformer } from './heif.ts';
import { metadataTransformer } from './metadata.ts';
import { panoramaTransformer } from './panorama.ts';
import { previewJpegTransformer } from './preview-jpeg.ts';
import { shareTransformer } from './share.ts';
import { timelapseTransformer } from './timelapse.ts';
import { videoTransformer } from './video.ts';

/**
 * The transforms AIM ships, registered as built-ins by `builtinRegistry` the way `BUILTIN_EXPORTERS` are.
 * Each later transform adds one entry here.
 */
export const BUILTIN_TRANSFORMERS: TransformerType[] = [videoTransformer, heifTransformer, previewJpegTransformer, shareTransformer, metadataTransformer, dngTransformer, timelapseTransformer, hdrTransformer, panoramaTransformer, focusStackTransformer];
