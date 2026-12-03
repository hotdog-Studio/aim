import { describe, expect, it } from 'vitest';
import nextConfig from '../next.config.ts';

// D9, C5-07: no page, API answer or asset can be framed, in every login mode (AIM_AUTH=off sends no
// cookie for a framing page to be missing, so the header is the only defence).
describe('next.config headers', () => {
  it("sends frame-ancestors 'none' (and X-Frame-Options for old browsers) on every path", async () => {
    const rules = await nextConfig.headers!();
    expect(rules).toHaveLength(1);
    expect(rules[0]!.source).toBe('/:path*');
    const sent = Object.fromEntries(rules[0]!.headers.map((h) => [h.key, h.value]));
    expect(sent).toEqual({
      'Content-Security-Policy': "frame-ancestors 'none'",
      'X-Frame-Options': 'DENY',
    });
  });
});

// Design 6.10 (Task 221): the installed app's folder is never written at run time, and a system-wide install is read-only. Next's response cache wrote
// `.next/server/route-cache` into the build folder at the first request (the 404 page and `icon.svg`); with this off it keeps them in memory.
describe('next.config run-time writes', () => {
  it('does not flush the response cache to disk', () => {
    expect(nextConfig.experimental?.isrFlushToDisk).toBe(false);
  });
});

// No AIM page uses `next/image`, and Next's image optimiser, left on, answers `/_next/image` without a sign-in (the proxy does not run for
// `/_next/`) and is the only code in the web that can load `sharp` (it could only do so with the login off). With `unoptimized` the route answers 404 and loads nothing (measured on a
// production build: the same 404 signed out and signed in).
describe('next.config images', () => {
  it("turns Next's image optimiser off", () => {
    expect(nextConfig.images?.unoptimized).toBe(true);
  });
});
