import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { stripSecrets } from '@aim/core/secrets';
import type { ExporterInstance } from '@aim/core/settings';
import { FOLDER_TYPE, FolderConfigSchema, rootsOf } from '../exporters/folder.ts';
import type { PluginRegistry } from '../plugins/registry.ts';

/**
 * Where an instance puts its files NOW, as the after-import step needs to know it (D49, R868, R870):
 * - `local`: a Folder or a Media server, whose files are paths this process can look at again. `roots`: the folders its files go under (root,
 *   videos_root, audio_root); undefined when its config cannot be read.
 * - `identified`: a destination that is named by a setting rather than by a path (rclone `remote:path`, a restic repository, an Immich server, or
 *   a drop-in exporter: a hash of its type and its non-secret config, R892). `identity`: that name; undefined when its config cannot be read.
 *   `dropIn`: the type is not one the worker names itself, so its sidecar records must carry the location they were placed at (R892).
 */
export type Destination =
  | { readonly kind: 'local'; readonly roots: readonly string[] | undefined }
  | { readonly kind: 'identified'; readonly identity: string | undefined; readonly dropIn: boolean };

const MEDIA_SERVER_TYPE = 'media_server';

/** `value` as text, or undefined when it is not a string. */
const textOf = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** A path with no empty segment, so `a//b/` and `a/b` are one. */
const segments = (value: string): string => value.split('/').filter((s) => s !== '').join('/');

/** `value` without the slashes that end it; every other slash is part of the place it names (R891: `remote:/a` and `remote:a` differ). */
function withoutTrailingSlash(value: string): string {
  let end = value.length;
  while (end > 1 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
}

/** Keys in a fixed order at every depth, so two equal configs print equal whatever order their fields were written in. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonical(item));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .toSorted(([x], [y]) => (x < y ? -1 : 1))
      .map(([key, inner]) => [key, canonical(inner)]),
  );
}

/**
 * A drop-in exporter's identity (R892): the SHA-256 of its type and the config it parsed to without its secret fields (the schema's own secret marking,
 * the one the masking uses), so the same destination reached with a new password is the same one and a changed path or server is another. Undefined
 * when the schema cannot be read: nothing says what is secret, so nothing can be compared.
 */
function dropInIdentity(type: string, config: unknown, schema: z.ZodType): string | undefined {
  try {
    const plain = stripSecrets(config as Record<string, unknown>, z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>);
    return createHash('sha256').update(JSON.stringify([type, canonical(plain)])).digest('hex');
  } catch {
    return undefined;
  }
}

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

/** The identity of one of the types the worker names itself; `null` for any other type (a drop-in). */
function identityFor(type: string, config: Record<string, unknown>): string | undefined | null {
  switch (type) {
    case 'rclone': {
      const remote = textOf(config.remote);
      return remote === undefined ? undefined : `${remote}:${withoutTrailingSlash(textOf(config.path) ?? '')}`;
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
  const type = plugins.exporters.get(instance.type);
  const parsed = type?.config.safeParse(instance.config);
  const config = parsed?.success === true && typeof parsed.data === 'object' && parsed.data !== null ? (parsed.data as Record<string, unknown>) : undefined;
  const known = identityFor(instance.type, config ?? {});
  if (known !== null) return { kind: 'identified', identity: config === undefined ? undefined : known, dropIn: false };
  return { kind: 'identified', identity: type === undefined || config === undefined ? undefined : dropInIdentity(instance.type, config, type.config), dropIn: true };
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
