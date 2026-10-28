// Env-only process configuration, read on every call so tests can stub it.
export const configDir = (): string => process.env.AIM_CONFIG_DIR ?? '/config';
export const workerUrl = (): string => process.env.AIM_WORKER_URL ?? 'http://127.0.0.1:8001';
export const authDisabled = (): boolean => process.env.AIM_AUTH === 'off';
export const publicUrl = (): string | undefined => process.env.AIM_PUBLIC_URL || undefined;
