import type { ExporterType } from '@aim/core/plugins';
import { folderExporter } from './folder.ts';

export const BUILTIN_EXPORTERS: ExporterType[] = [folderExporter];
