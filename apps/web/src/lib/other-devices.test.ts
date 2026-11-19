import { describe, expect, it } from 'vitest';
import { ACCOUNT_ANCHOR, CALL_FAILED, FIREWALL, LOGIN_OFF, NEEDS_SIGN_IN, NOT_ENCRYPTED, OTHER_DEVICES_ANCHOR, POLL_MS, sentenceOf } from './other-devices.ts';

describe('sentenceOf', () => {
  it('is the message of an error, trimmed: the shell\'s own sentence', () => {
    expect(sentenceOf(new Error('Other devices need the sign-in to be on.'))).toBe('Other devices need the sign-in to be on.');
    expect(sentenceOf(new Error('  AIM is not running.  '))).toBe('AIM is not running.');
  });

  it.each([
    ['an error with no message', new Error('')],
    ['an error with only blanks', new Error('   ')],
    ['an error with a long message (not a sentence of the shell\'s)', new Error('x'.repeat(301))],
    ['text', 'a string'],
    ['nothing', undefined],
    ['an object that has a message but is no error', { message: 'text' }],
  ])('is the general sentence for %s', (_name, thrown) => {
    expect(sentenceOf(thrown)).toBe(CALL_FAILED);
  });

  it('keeps a message of exactly 300 characters', () => {
    expect(sentenceOf(new Error('x'.repeat(300)))).toHaveLength(300);
  });
});

describe('the section\'s fixed words and anchors (design 6.7)', () => {
  it('are the sentences the design gives, and the anchors the tray and the link use', () => {
    expect(NEEDS_SIGN_IN).toBe('Other devices sign in with a name and password. Create the browser sign-in first.');
    expect(NOT_ENCRYPTED).toBe('The connection is not encrypted. Use this only on a network you trust.');
    expect(FIREWALL).toBe('Windows may ask to allow "Node.js JavaScript Runtime" through its firewall: that is AIM. An administrator has to allow it for private networks.');
    expect(OTHER_DEVICES_ANCHOR).toBe('other-devices');
    expect(ACCOUNT_ANCHOR).toBe('account');
    expect(POLL_MS).toBe(3000);
    expect(LOGIN_OFF).toBe('Other devices need the sign-in to be on.');
  });
});
