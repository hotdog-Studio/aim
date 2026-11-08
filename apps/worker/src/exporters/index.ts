import type { ExporterType } from '@aim/core/plugins';
import { folderExporter } from './folder.ts';
import { immichCliExporter } from './immich-cli.ts';
import { immichExporter } from './immich.ts';
import { manifestExporter } from './manifest.ts';
import { mediaServerExporter } from './media-server.ts';
import { rcloneExporter } from './rclone.ts';
import { resticExporter } from './restic.ts';
import { scriptExporter } from './script.ts';
import { webhookExporter } from './webhook.ts';

export const BUILTIN_EXPORTERS: ExporterType[] = [folderExporter, immichExporter, immichCliExporter, rcloneExporter, webhookExporter, scriptExporter, manifestExporter, mediaServerExporter, resticExporter];
