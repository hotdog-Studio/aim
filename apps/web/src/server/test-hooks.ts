import { z } from 'zod';
import { testHooksEnabled } from './env.ts';
import { json } from './http.ts';
import type { RouteHandler } from './http.ts';
import { SLOW_TIMEOUT_MS, forward } from './worker-client.ts';

/** A fixture card by name; the worker checks the name's characters. */
export const TestCardBodySchema = z.object({ name: z.string() });

/**
 * An e2e test hook (spec "E2E target", R153): the worker's `POST /test/<hook>` behind the session
 * and CSRF checks of every command route, its status and body relayed. Without `AIM_TEST_HOOKS=1`
 * in the web's env it answers 404 before any check, as a route that does not exist. The worker's
 * slow timeout: a plug copies a whole card, a reset waits for running jobs to stop.
 */
export function testHook(hook: 'plug' | 'unplug' | 'reset', body?: z.ZodType): RouteHandler {
  const route = forward({ method: 'POST', path: () => `/test/${hook}`, body, timeoutMs: SLOW_TIMEOUT_MS });
  return (req, ctx) =>
    testHooksEnabled() ? route(req, ctx) : Promise.resolve(json({ error: 'Not found' }, { status: 404 }));
}
