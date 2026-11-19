import { desktopProof } from '../../../../server/desktop.ts';
import { handle, json } from '../../../../server/http.ts';

export const runtime = 'nodejs';

// The desktop shell asks this before it attaches its secret to a request or loads the page: only the web that was started with
// the secret can answer it (design 6.4). No session: the shell has none yet. A web with no secret (a browser run, a console run) has no such route.
export const GET = handle((req) => {
  if (!process.env.AIM_DESKTOP_SECRET) return json({ error: 'Not found' }, { status: 404 });
  const proof = desktopProof(new URL(req.url).searchParams.get('nonce') ?? '', process.env);
  if (proof === null) return json({ error: 'The nonce is 32 to 128 hexadecimal characters' }, { status: 400 });
  return json({ proof }, { headers: { 'cache-control': 'no-store' } });
});
