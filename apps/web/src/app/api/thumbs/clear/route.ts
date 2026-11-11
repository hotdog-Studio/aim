import { SLOW_TIMEOUT_MS, forward } from '../../../../server/worker-client.ts';

export const runtime = 'nodejs';

/**
 * Settings › Account and storage: "Clear thumbnails" (R73). The worker empties thumbs/ and answers 204 after an
 * UPDATE over every row, which can pass the 10 s default on a large library (C5-05).
 */
export const POST = forward({ method: 'POST', path: () => '/thumbs/clear', timeoutMs: SLOW_TIMEOUT_MS });
