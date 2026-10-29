import type { ExporterType } from '@aim/core/plugins';
import { folderExporter } from './folder.ts';
import { immichCliExporter } from './immich-cli.ts';
import { immichExporter } from './immich.ts';
import { rcloneExporter } from './rclone.ts';

export const BUILTIN_EXPORTERS: ExporterType[] = [folderExporter, immichExporter, immichCliExporter, rcloneExporter];
