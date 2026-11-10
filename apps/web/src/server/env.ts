// Env-only process configuration, read on every call so tests can stub it.
export const configDir = (): string => process.env.AIM_CONFIG_DIR ?? '/config';
/** Without trailing slashes: callers append a path that starts with `/`. */
export const workerUrl = (): string => withoutTrailingSlashes(process.env.AIM_WORKER_URL ?? 'http://127.0.0.1:8001');
/** No login: `AIM_AUTH=off`, or `AIM_USERNAME` set to an empty string (unset still means /setup). */
export const authDisabled = (): boolean => process.env.AIM_AUTH === 'off' || process.env.AIM_USERNAME === '';
/** AIM_PUBLIC_URL as the owner wrote it; undefined when unset or empty. Use `publicUrl` / `publicOrigin` for the validated value. */
export const rawPublicUrl = (): string | undefined => process.env.AIM_PUBLIC_URL || undefined;

/**
 * `raw` as a URL when it is a full http(s) address with a host; otherwise undefined (R792). A value
 * with no scheme parses in `new URL()` as a different protocol with an empty host (`aim.lan:8090`
 * is protocol `aim.lan:`), which would refuse every request, so it counts as unset like one that
 * does not parse at all.
 */
export function parsePublicUrl(raw: string | undefined): URL | undefined {
  if (raw === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  return (url.protocol === 'http:' || url.protocol === 'https:') && url.host !== '' ? url : undefined;
}

/** The one reader of AIM_PUBLIC_URL for the web: the address as a URL, or undefined (unset, or not a full http(s) address, R792). */
export const publicOrigin = (): URL | undefined => parsePublicUrl(rawPublicUrl());
/** The validated AIM_PUBLIC_URL as the owner wrote it; undefined when unset or ignored. */
export const publicUrl = (): string | undefined => (publicOrigin() === undefined ? undefined : rawPublicUrl());
/** The AIM_PUBLIC_URL value that is set but ignored (not a full http(s) address), else undefined. */
export const ignoredPublicUrl = (): string | undefined => (rawPublicUrl() !== undefined && publicOrigin() === undefined ? rawPublicUrl() : undefined);
/** The e2e test hooks (`/api/test/*`) exist only in a test stack started with `AIM_TEST_HOOKS=1`. */
export const testHooksEnabled = (): boolean => process.env.AIM_TEST_HOOKS === '1';
/** The container's time zone (`TZ`), in which the UI shows instants; UTC when unset (R78). */
export const timeZone = (): string => process.env.TZ || 'UTC';

function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (url[end - 1] === '/') end--;
  return url.slice(0, end);
}
