import { parsePublicUrl } from '@aim/core/notifications';
import { configDirOf } from '@aim/core/platform';

// Env-only process configuration, read on every call so tests can stub it.
export const configDir = (): string => configDirOf(process.env);
/** Without trailing slashes: callers append a path that starts with `/`. */
export const workerUrl = (): string => withoutTrailingSlashes(process.env.AIM_WORKER_URL ?? 'http://127.0.0.1:8001');
/** No login: `AIM_AUTH=off`, or `AIM_USERNAME` set to an empty string (unset still means /setup). */
export const authDisabled = (): boolean => process.env.AIM_AUTH === 'off' || process.env.AIM_USERNAME === '';
/**
 * Whether the desktop shell's per-start secret is configured (`AIM_DESKTOP_SECRET`, design 6.4, D104). While it is, the
 * first-run setup is closed to a request that does not carry it. Unset or empty: nothing about sign-in changes.
 */
export const desktopSecretSet = (): boolean => !!process.env.AIM_DESKTOP_SECRET;
/** AIM_PUBLIC_URL as the owner wrote it; undefined when unset or empty. Use `publicOrigin` for the validated value. */
export const rawPublicUrl = (): string | undefined => process.env.AIM_PUBLIC_URL || undefined;

/** The one reader of AIM_PUBLIC_URL for the web: the address as a URL, or undefined (unset, or not a full http(s) address, R792). */
export const publicOrigin = (): URL | undefined => parsePublicUrl(rawPublicUrl());
/** Whether AIM_PUBLIC_URL is set but ignored (not a full http(s) address). A flag, never the value: it may hold a password (`user:pw@host`). */
export const ignoredPublicUrl = (): boolean => rawPublicUrl() !== undefined && publicOrigin() === undefined;
/** The e2e test hooks (`/api/test/*`) exist only in a test stack started with `AIM_TEST_HOOKS=1`. */
export const testHooksEnabled = (): boolean => process.env.AIM_TEST_HOOKS === '1';
/** The container's time zone (`TZ`), in which the UI shows instants; UTC when unset (R78). */
export const timeZone = (): string => process.env.TZ || 'UTC';

function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (url[end - 1] === '/') end--;
  return url.slice(0, end);
}
