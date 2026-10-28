import { forward } from '../../../../server/worker-client.ts';

export const runtime = 'nodejs';

/** Settings › Account and storage: "Clear thumbnails" (R73). The worker empties thumbs/ and answers 204. */
export const POST = forward({ method: 'POST', path: () => '/thumbs/clear' });
