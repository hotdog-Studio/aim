import { TestSeedBodySchema, testHook } from '../../../../server/test-hooks.ts';

export const runtime = 'nodejs';

/** e2e only: history written at fixed times counted back from the body's `at` (jobs, volumes, notifications); 200 with the ids written. */
export const POST = testHook('seed', TestSeedBodySchema);
