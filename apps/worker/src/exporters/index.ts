import type { ExporterType } from '@aim/core/plugins';
import { folderExporter } from './folder.ts';
import { immichCliExporter } from './immich-cli.ts';
import { immichExporter } from './immich.ts';

export const BUILTIN_EXPORTERS: ExporterType[] = [folderExporter, immichExporter, immichCliExporter];
