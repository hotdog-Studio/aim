import { testHook } from '../../../../server/test-hooks.ts';

export const runtime = 'nodejs';

/** e2e only: back to a first start (no jobs, cards, users or other rows; settings from env); 204. */
export const POST = testHook('reset');
