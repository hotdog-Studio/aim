// Tests for scripts/plain-text.mjs: text another program or a file chose, made safe for ONE line of a log or a message.
// Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { plain } from './plain-text.mjs';

describe('plain', () => {
  it('leaves an ordinary title as it is, and turns control characters and line breaks into single spaces', () => {
    assert.equal(plain('Windows Security'), 'Windows Security');
    assert.equal(plain('a\n\u001b[2K\tb\u0085c\u2028d'), 'a [2K b c d');
  });

  it('turns the bidirectional overrides and isolates (U+202A to U+202E, U+2066 to U+2069) and the byte order mark (U+FEFF) into spaces: they reorder or hide what a log line shows', () => {
    assert.equal(plain('evil\u202Egnp.exe\u202C name'), 'evil gnp.exe name');
    assert.equal(plain('a\u2066b\u2067c\u2068d\u2069e'), 'a b c d e');
    assert.equal(plain('\uFEFFtitle\uFEFF'), 'title');
  });

  it('cuts at 120 characters, and prints what is not a string', () => {
    assert.equal(plain('a'.repeat(130)), `${'a'.repeat(120)}...`);
    assert.equal(plain(undefined), '');
  });
});
