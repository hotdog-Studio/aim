import { requireSession, sessionStillValid } from '../../../server/auth.ts';
import { WorkerDownError } from '../../../server/errors.ts';
import { guardStream } from '../../../server/event-guard.ts';
import { handle } from '../../../server/http.ts';
import { workerFetch } from '../../../server/worker-client.ts';

export const runtime = 'nodejs';

export const GET = handle(async (req) => {
  // A (re)connect is automatic (the hub's watchdog and backoff make it routine), so it never slides the session (D60).
  const session = requireSession(req, { slide: false });
  // timeoutMs 0: the stream lives as long as the browser tab. Next aborts req.signal on disconnect,
  // which closes the upstream request too.
  const upstream = await workerFetch('/events', { signal: req.signal, timeoutMs: 0 });
  if (upstream.status !== 200 || !upstream.body) throw new WorkerDownError('event stream unavailable');
  // The login-off anonymous session has no row to lose; any other session ends the stream when it is
  // revoked or expires (C5-01), within one check (the worker's ping interval).
  const alive = session.tokenHash === '' ? () => true : () => sessionStillValid(session.tokenHash);
  return new Response(guardStream(upstream.body, alive), {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    },
  });
});
