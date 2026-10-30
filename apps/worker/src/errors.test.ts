import { describe, expect, it } from 'vitest';
import { invalidSettings, messageOf } from './errors.ts';

/** What undici's fetch throws when nothing listens: the code is on the cause, the address in its message. */
function fetchFailed(code: unknown): TypeError {
  const cause = Object.assign(new Error('connect ECONNREFUSED 10.0.0.7:5572'), { code });
  return new TypeError('fetch failed', { cause });
}

describe('messageOf', () => {
  it("adds the cause's code to the message, and nothing else of the cause", () => {
    expect(messageOf(fetchFailed('ECONNREFUSED'))).toBe('fetch failed (ECONNREFUSED)');
    expect(messageOf(fetchFailed('UND_ERR_CONNECT_TIMEOUT'))).toBe('fetch failed (UND_ERR_CONNECT_TIMEOUT)');
  });

  it('is the message alone without a cause, or a cause without a code-like code', () => {
    expect(messageOf(new Error('boom'))).toBe('boom');
    expect(messageOf(new Error('boom', { cause: 'just text' }))).toBe('boom');
    expect(messageOf(new Error('boom', { cause: null }))).toBe('boom');
    for (const code of [undefined, 42, '', 'connect to 10.0.0.7 refused']) {
      expect(messageOf(fetchFailed(code))).toBe('fetch failed');
    }
  });

  it('is a thrown string as is, and anything else that is not an Error Unknown error', () => {
    expect(messageOf('plain')).toBe('plain');
    for (const value of [7, undefined, null, { code: 'EIO' }]) expect(messageOf(value)).toBe('Unknown error');
  });
});

describe('invalidSettings', () => {
  it('words a config its schema refused, one way for every caller (R155): dotted paths, config for the root', () => {
    const issues = [
      { path: ['url'], message: 'Invalid URL' },
      { path: ['headers', 'X-Token'], message: 'Not a valid header value' },
      { path: [], message: 'Expected object' },
    ];
    expect(invalidSettings(issues)).toBe(
      'Invalid settings: url: Invalid URL; headers.X-Token: Not a valid header value; config: Expected object',
    );
  });
});
