import { TestCardBodySchema, testHook } from '../../../../server/test-hooks.ts';

export const runtime = 'nodejs';

/** e2e only: removes the card `{ name }` from the fake devices folder; 204 once the worker has seen it. */
export const POST = testHook('unplug', TestCardBodySchema);
