import { TestCardBodySchema, testHook } from '../../../../server/test-hooks.ts';

export const runtime = 'nodejs';

/** e2e only: copies the fixture card `{ name }` into the fake devices folder; 204 once the worker has seen it. */
export const POST = testHook('plug', TestCardBodySchema);
