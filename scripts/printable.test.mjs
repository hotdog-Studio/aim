// Tests for scripts/printable.mjs (Task 230a, fix round 2): a name that comes out of an archive (a member, a link, a package, a string in an ELF file) is printed on one line with no control character in it.
// Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { printable } from './printable.mjs';
import { danglingLine } from './tools-fetch.mjs';
import { versionProblems } from './elf-needs.mjs';

// eslint-disable-next-line no-control-regex -- a control character in a printed line is exactly what is looked for
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const HOSTILE = 'usr/lib/nothing\n  hugin: fetched, all in place\u001b[2K\u0085\u2028end\u007f';

describe('printable', () => {
  it('leaves an ordinary name as it is, spaces and non-ASCII letters included', () => {
    assert.equal(printable('usr/lib/x86_64-linux-gnu/libz.so.1'), 'usr/lib/x86_64-linux-gnu/libz.so.1');
    assert.equal(printable('café name.txt'), 'café name.txt');
  });

  it('shows every control character as its escape: C0, DEL, C1 and the Unicode line separators, so a name cannot start a line or move the cursor', () => {
    const shown = printable(HOSTILE);
    assert.doesNotMatch(shown, CONTROL);
    assert.equal(shown, 'usr/lib/nothing\\x0a  hugin: fetched, all in place\\x1b[2K\\x85\\u2028end\\x7f');
  });

  it('shows the bidirectional overrides and isolates (U+202A to U+202E, U+2066 to U+2069) and the byte order mark (U+FEFF) as escapes: they reorder or hide what a line shows', () => {
    assert.equal(printable('evil\u202Egnp.exe\u202C'), String.raw`evil\u202egnp.exe\u202c`);
    assert.equal(printable('a\u2066b\u2069c\uFEFFd'), String.raw`a\u2066b\u2069c\ufeffd`);
    assert.doesNotMatch(printable('\u202A\u202B\u202D\u2067\u2068'), /[\u202A-\u202E\u2066-\u2069\uFEFF]/u);
  });

  it('cuts a long name and says so, and prints what is not a string', () => {
    assert.equal(printable('a'.repeat(300)), `${'a'.repeat(200)}...`);
    assert.equal(printable('abcdef', 3), 'abc...');
    assert.equal(printable(undefined), 'undefined');
  });
});

describe('what is printed from an archive', () => {
  it('the line about links that lead to nothing is ONE line with no control character, whatever the member and package are called', () => {
    const line = danglingLine('hugin', [{ at: HOSTILE, part: 'evil\npackage\u001b[31m' }]);
    assert.doesNotMatch(line, CONTROL);
    assert.match(line, /^ {2}hugin: 1 link leads to nothing/);
    assert.match(line, /usr\/lib\/nothing\\x0a {2}hugin: fetched, all in place/, 'the forged text is there, shown as text');
  });

  it('a version problem of an ELF file names its file and version without a control character', () => {
    const [problem] = versionProblems([{ file: 'libc.so.6\n  forged\u001b[2K', name: 'GLIBC_2.99' }]);
    assert.doesNotMatch(problem, CONTROL);
    assert.match(problem, /asks for GLIBC_2\.99 of libc\.so\.6\\x0a {2}forged\\x1b\[2K, above the floor GLIBC_2\.36/);
  });
});
