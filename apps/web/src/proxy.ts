import { NextResponse } from 'next/server.js';
import type { NextRequest } from 'next/server.js';
import { desktopRequest } from './server/desktop.ts';
import { authDisabled } from './server/env.ts';
import { hostAllowed } from './server/host-guard.ts';

// Cookie presence only (or the app window's secret): validity is checked by requireSession / requireSessionRSC, never here.
// With the login off and AIM_PUBLIC_URL set, the page's Host must be its host (D9, D45, C5-07; the API
// routes check it in requireSession), so a DNS-rebinding page cannot read AIM's pages either.
export function proxy(req: NextRequest): NextResponse {
  if (authDisabled()) {
    const host = req.headers.get('host') ?? req.nextUrl.host;
    return hostAllowed(host) ? NextResponse.next() : new NextResponse('Host not allowed', { status: 403 });
  }
  // The app window's own request (design 6.4, D104) needs no cookie. The proxy runs on the Node.js runtime (Next 16), so the
  // constant-time compare is made here; requireSessionRSC makes it again for the page itself.
  if (desktopRequest(req.headers)) return NextResponse.next();
  if (req.cookies.has('aim_session')) return NextResponse.next();
  return NextResponse.redirect(new URL('/login', req.url));
}

// Pages only: /api/* answers 401 JSON itself and the login/setup posts carry no cookie yet. The site
// icons are linked from /login and /setup, so a signed-out browser must get the SVG (C5-03).
export const config = {
  matcher: ['/((?!api/|_next/|(?:login|setup|favicon[.]ico|icon[.]svg|icon-unread[.]svg)(?:/|$)).*)'],
};
