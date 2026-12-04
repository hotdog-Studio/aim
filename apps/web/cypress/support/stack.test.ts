// What the e2e suite shares about the stack (stack.ts) that a unit test can check. Vitest runs this
// file in the web project (vitest.config.ts does not exclude cypress/ for the web project).
import { describe, expect, it } from 'vitest';
import { CSRF_HEADER, csrfHeaders } from './stack.ts';

describe('csrfHeaders (SW-A-13)', () => {
  it('carries the token alone when the caller adds no header', () => {
    expect(csrfHeaders('t0k3n')).toEqual({ [CSRF_HEADER]: 't0k3n' });
  });

  it("keeps the token beside a caller's own headers, which cannot drop it", () => {
    expect(csrfHeaders('t0k3n', { accept: 'application/json', 'x-other': '1' })).toEqual({
      [CSRF_HEADER]: 't0k3n',
      accept: 'application/json',
      'x-other': '1',
    });
  });

  it('lets a caller set the header itself, to send a wrong token on purpose', () => {
    expect(csrfHeaders('t0k3n', { [CSRF_HEADER]: 'wrong' })).toEqual({ [CSRF_HEADER]: 'wrong' });
  });
});
