import path from 'node:path';
import type { ExporterInstance } from '@aim/core/settings';
import { FOLDER_TYPE, FolderConfigSchema, rootsOf } from '../exporters/folder.ts';
import type { PluginRegistry } from '../plugins/registry.ts';

/**
 * Where an instance puts its files NOW, as the after-import step needs to know it (D49, R868, R870):
 * - `local`: a Folder or a Media server, whose files are paths this process can look at again. `roots`: the folders its files go under (root,
 *   videos_root, audio_root); undefined when its config cannot be read.
 * - `identified`: a destination that is named by a setting rather than by a path (rclone `remote:path`, a restic repository, an Immich server).
 *   `identity`: that name; undefined when its config cannot be read.
 * - `other`: a type that declares nothing the step could compare (a drop-in exporter): its results are trusted as before.
 */
export type Destination =
  | { readonly kind: 'local'; readonly roots: readonly string[] | undefined }
  | { readonly kind: 'identified'; readonly identity: string | undefined }
  | { readonly kind: 'other' };

const MEDIA_SERVER_TYPE = 'media_server';

/** `value` as text, or undefined when it is not a string. */
const textOf = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** A path with no empty segment, so `a//b/` and `a/b` are one. */
const segments = (value: string): string => value.split('/').filter((s) => s !== '').join('/');

/** An address as `origin` plus its path without a trailing slash; undefined when it is not an address. */
function addressOf(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    const url = new URL(value);
    const rest = segments(url.pathname);
    return rest === '' ? url.origin : `${url.origin}/${rest}`;
  } catch {
    return undefined;
  }
}

function identityFor(type: string, config: Record<string, unknown>): string | undefined | null {
  switch (type) {
    case 'rclone': {
      const remote = textOf(config.remote);
      return remote === undefined ? undefined : `${remote}:${segments(textOf(config.path) ?? '')}`;
    }
    case 'restic':
      return textOf(config.repository);
    case 'immich':
    case 'immich-cli':
      return addressOf(textOf(config.url));
    default:
      return null;
  }
}

/** Where `instance` puts its files now. A config the type cannot read leaves the roots or the identity undefined. */
export function destinationOf(instance: ExporterInstance, plugins: PluginRegistry): Destination {
  if (instance.type === FOLDER_TYPE || instance.type === MEDIA_SERVER_TYPE) {
    // A Media server's config holds the Folder's root options under the same names.
    const parsed = FolderConfigSchema.safeParse(instance.config);
    return { kind: 'local', roots: parsed.success ? rootsOf(parsed.data) : undefined };
  }
  const parsed = plugins.exporters.get(instance.type)?.config.safeParse(instance.config);
  const config = parsed?.success === true && typeof parsed.data === 'object' && parsed.data !== null ? (parsed.data as Record<string, unknown>) : undefined;
  const known = identityFor(instance.type, config ?? {});
  if (known === null) return { kind: 'other' };
  return { kind: 'identified', identity: config === undefined ? undefined : known };
}

/** What a result of `instance` records as its destination (`export_results.destination`, R870); undefined for a local type, an unknown one or a config nobody can read. */
export function identityOf(instance: ExporterInstance, plugins: PluginRegistry): string | undefined {
  const where = destinationOf(instance, plugins);
  return where.kind === 'identified' ? where.identity : undefined;
}

/** Whether `location` lies under one of `roots` (the folders as they are configured, compared as resolved paths). */
export function underRoots(roots: readonly string[], location: string): boolean {
  const at = path.resolve(location);
  return roots.some((root) => {
    const back = path.relative(path.resolve(root), at);
    return back !== '' && back !== '..' && !back.startsWith(`..${path.sep}`) && !path.isAbsolute(back);
  });
}
