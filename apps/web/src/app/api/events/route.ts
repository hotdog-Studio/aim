import { requireSession } from '../../../server/auth.ts';
import { WorkerDownError } from '../../../server/errors.ts';
import { handle } from '../../../server/http.ts';
import { workerFetch } from '../../../server/worker-client.ts';

export const runtime = 'nodejs';

export const GET = handle(async (req) => {
  await requireSession(req);
  // timeoutMs 0: the stream lives as long as the browser tab. Next aborts req.signal on disconnect,
  // which closes the upstream request too.
  const upstream = await workerFetch('/events', { signal: req.signal, timeoutMs: 0 });
  if (upstream.status !== 200 || !upstream.body) throw new WorkerDownError('event stream unavailable');
  return new Response(upstream.body, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    },
  });
});
