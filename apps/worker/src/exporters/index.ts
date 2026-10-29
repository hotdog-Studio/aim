import type { ExporterType } from '@aim/core/plugins';
import { folderExporter } from './folder.ts';
import { immichExporter } from './immich.ts';

export const BUILTIN_EXPORTERS: ExporterType[] = [folderExporter, immichExporter];
