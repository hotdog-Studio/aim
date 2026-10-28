import { NextResponse } from 'next/server.js';
import type { NextRequest } from 'next/server.js';
import { authDisabled } from './server/env.ts';

// Cookie presence only: validity is checked by requireSession / requireSessionRSC, never here.
export function proxy(req: NextRequest): NextResponse {
  if (authDisabled() || req.cookies.has('aim_session')) return NextResponse.next();
  return NextResponse.redirect(new URL('/login', req.url));
}

// Pages only: /api/* answers 401 JSON itself and the login/setup posts carry no cookie yet.
export const config = {
  matcher: ['/((?!api/|_next/|(?:login|setup|favicon\\.ico)(?:/|$)).*)'],
};
