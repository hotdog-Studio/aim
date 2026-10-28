// Env-only process configuration, read on every call so tests can stub it.
export const configDir = (): string => process.env.AIM_CONFIG_DIR ?? '/config';
export const workerUrl = (): string => process.env.AIM_WORKER_URL ?? 'http://127.0.0.1:8001';
export const authDisabled = (): boolean => process.env.AIM_AUTH === 'off';
export const publicUrl = (): string | undefined => process.env.AIM_PUBLIC_URL || undefined;
/** The container's time zone (`TZ`), in which the UI shows instants; UTC when unset (R78). */
export const timeZone = (): string => process.env.TZ || 'UTC';
