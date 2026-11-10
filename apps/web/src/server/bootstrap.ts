import { IGNORED_PUBLIC_URL_WARNING } from '@aim/core/notifications';
import { ensureEnvUser } from './auth.ts';
import { getDb } from './db.ts';
import { authDisabled, ignoredPublicUrl } from './env.ts';

let started: Promise<void> | undefined;

/** Once per process: creates or refreshes the AIM_USERNAME user and warns when login is disabled or AIM_PUBLIC_URL is ignored (R792). A failure is not cached. */
export function bootstrap(): Promise<void> {
  started ??= (async () => {
    if (authDisabled()) console.warn('Login is disabled (AIM_AUTH=off or an empty AIM_USERNAME): every request runs as an anonymous user');
    // The value is never echoed: it may carry a password (user:pw@host).
    if (ignoredPublicUrl() !== undefined) console.warn(IGNORED_PUBLIC_URL_WARNING);
    await ensureEnvUser(getDb(), process.env);
  })().catch((err: unknown) => {
    started = undefined;
    throw err;
  });
  return started;
}

export function resetBootstrapForTests(): void {
  started = undefined;
}
