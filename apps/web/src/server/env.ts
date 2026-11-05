// Env-only process configuration, read on every call so tests can stub it.
export const configDir = (): string => process.env.AIM_CONFIG_DIR ?? '/config';
/** Without trailing slashes: callers append a path that starts with `/`. */
export const workerUrl = (): string => withoutTrailingSlashes(process.env.AIM_WORKER_URL ?? 'http://127.0.0.1:8001');
/** No login: `AIM_AUTH=off`, or `AIM_USERNAME` set to an empty string (unset still means /setup). */
export const authDisabled = (): boolean => process.env.AIM_AUTH === 'off' || process.env.AIM_USERNAME === '';
export const publicUrl = (): string | undefined => process.env.AIM_PUBLIC_URL || undefined;
/** The e2e test hooks (`/api/test/*`) exist only in a test stack started with `AIM_TEST_HOOKS=1`. */
export const testHooksEnabled = (): boolean => process.env.AIM_TEST_HOOKS === '1';
/** The container's time zone (`TZ`), in which the UI shows instants; UTC when unset (R78). */
export const timeZone = (): string => process.env.TZ || 'UTC';

function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (url[end - 1] === '/') end--;
  return url.slice(0, end);
}
