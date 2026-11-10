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
