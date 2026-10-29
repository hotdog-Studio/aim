/** A variant token and the rest of the location, as the worker writes a derived file's result (R127). */
const VARIANT_PREFIX = /^([a-z0-9_-]+):(.*)$/s;
/** URL schemes an original's location may start with; never a variant. */
const SCHEMES: ReadonlySet<string> = new Set(['http', 'https']);
/** An rclone location's own head, `<remote>:` (the worker's remote-name rule): its originals all start with one. */
const RCLONE_REMOTE = /^\w[\w .@+-]*:/;

/**
 * A result location split into the variant of the derived file it belongs to and the location
 * itself (R139). The worker stores a derived file's location as `<variant>:<location>` (`proxy:abc123`
 * for an Immich asset, `proxy:/srv/photos/proxy/…` for a folder copy); an original's has no variant.
 * A failed derived file's is the variant alone (`proxy:`, R143): its location is null.
 * `http:`/`https:` start a URL, not a variant. An rclone location is `<remote>:<path>` itself, so
 * for that type only a prefix with a remote after it, or nothing, is a variant (`proxy:b2:photos/…`).
 */
export function splitVariant(location: string, exporterType?: string): { variant?: string; location: string | null } {
  const match = VARIANT_PREFIX.exec(location);
  if (match === null) return { location };
  const [, variant, rest] = match;
  const bare = rest === '';
  if (SCHEMES.has(variant) || (exporterType === 'rclone' && !bare && !RCLONE_REMOTE.test(rest))) return { location };
  return { variant, location: bare ? null : rest };
}
