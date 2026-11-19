import { DOOR_HEADER, desktopProof } from '../../../../server/desktop.ts';
import { handle, json } from '../../../../server/http.ts';

export const runtime = 'nodejs';

// The desktop shell asks this before it attaches its secret to a request or loads the page: only the web that was started with
// the secret can answer it (design 6.4). No session: the shell has none yet. A web with no secret (a browser run, a console run) has no such route, and neither has
// a request that came through the door of the network (`x-aim-door`, design 6.7): the shell asks on 127.0.0.1, never through it.
export const GET = handle((req) => {
  if (!process.env.AIM_DESKTOP_SECRET || req.headers.get(DOOR_HEADER) !== null) return json({ error: 'Not found' }, { status: 404 });
  const proof = desktopProof(new URL(req.url).searchParams.get('nonce') ?? '', process.env);
  if (proof === null) return json({ error: 'The nonce is 32 to 128 hexadecimal characters' }, { status: 400 });
  return json({ proof }, { headers: { 'cache-control': 'no-store' } });
});
