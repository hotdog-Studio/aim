import type { ExportContext, MediaFile } from '@aim/core/plugins';
import { errorMessage } from '../plugins/registry.ts';

/** The server's API root, as the SDK and the CLI both take it: the configured URL, then `/api`. */
export function immichApiUrl(url: string): string {
  return `${url.endsWith('/') ? url.slice(0, -1) : url}/api`;
}

/** The file's album name; '' for none. A name that cannot be rendered, or renders empty, is warned about. */
export function albumOf(template: string, file: MediaFile, ctx: ExportContext): string {
  if (template === '') return '';
  try {
    const name = ctx.render(template, file).trim();
    if (name === '') ctx.log('warn', `${file.relpath}: not added to an Immich album: the album name renders empty`);
    return name;
  } catch (err) {
    ctx.log('warn', `${file.relpath}: not added to an Immich album: ${errorMessage(err)}`);
    return '';
  }
}
