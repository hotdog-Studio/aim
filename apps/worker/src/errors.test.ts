import { describe, expect, it } from 'vitest';
import { messageOf } from './errors.ts';
import { errorMessage } from './plugins/registry.ts';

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

  it('is a value that is not an Error as text', () => {
    expect(messageOf('plain')).toBe('plain');
    expect(messageOf(7)).toBe('7');
  });
});

describe('errorMessage', () => {
  it("adds the cause's code like messageOf, for the rclone rcd unreachable texts", () => {
    expect(errorMessage(fetchFailed('ECONNREFUSED'))).toBe('fetch failed (ECONNREFUSED)');
    expect(errorMessage('plain')).toBe('plain');
    expect(errorMessage(7)).toBe('Unknown error');
  });
});
