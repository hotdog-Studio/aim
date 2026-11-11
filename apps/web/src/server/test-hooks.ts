import { z } from 'zod';
import { testHooksEnabled } from './env.ts';
import { json } from './http.ts';
import type { RouteHandler } from './http.ts';
import { globalLoginLimiter, loginLimiter } from './rate-limit.ts';
import { SLOW_TIMEOUT_MS, forward } from './worker-client.ts';

/** A fixture card by name; the worker checks the name's characters. */
export const TestCardBodySchema = z.object({ name: z.string() });

/** The seed's body goes to the worker whole: it holds the schema (`apps/worker/src/test-seed.ts`) and answers 400 with the field paths. */
export const TestSeedBodySchema = z.looseObject({});

/**
 * An e2e test hook (spec "E2E target", R153): the worker's `POST /test/<hook>` behind the session
 * and CSRF checks of every command route, its status and body relayed. Without `AIM_TEST_HOOKS=1`
 * in the web's env it answers 404 before any check, as a route that does not exist. The worker's
 * slow timeout: a plug copies a whole card, a reset waits for running jobs to stop, a seed writes up to
 * two thousand jobs.
 *
 * A reset the worker carried out also forgets every failed login (both limiters live in this
 * process, R179), so one spec's lockout cannot lock the next spec out of the session its own
 * reset needs.
 */
export function testHook(hook: 'plug' | 'unplug' | 'reset' | 'seed', body?: z.ZodType): RouteHandler {
  const route = forward({ method: 'POST', path: () => `/test/${hook}`, body, timeoutMs: SLOW_TIMEOUT_MS });
  return async (req, ctx) => {
    if (!testHooksEnabled()) return json({ error: 'Not found' }, { status: 404 });
    const res = await route(req, ctx);
    if (hook === 'reset' && res.ok) {
      loginLimiter.clear();
      globalLoginLimiter.clear();
    }
    return res;
  };
}
