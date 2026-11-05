import { ensureEnvUser } from './auth.ts';
import { getDb } from './db.ts';
import { authDisabled } from './env.ts';

let started: Promise<void> | undefined;

/** Once per process: creates or refreshes the AIM_USERNAME user and warns when login is disabled. A failure is not cached. */
export function bootstrap(): Promise<void> {
  started ??= (async () => {
    if (authDisabled()) console.warn('Login is disabled (AIM_AUTH=off or an empty AIM_USERNAME): every request runs as an anonymous user');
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
