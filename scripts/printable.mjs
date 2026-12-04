// What may be printed of a name that came out of an archive (Task 230a, fix round 2). The members, links and packages of an archive and the strings of an ELF file are data from outside: a name
// with a newline and an escape sequence in it could write a line of its own to the console (`hugin: fetched, all in place`) or move the cursor. Every such name goes through `printable` before it is
// in a message or a progress line: a control character (C0, DEL, C1, U+2028 and U+2029), a bidirectional override or isolate (U+202A to U+202E, U+2066 to U+2069) and the byte order mark (U+FEFF) is shown as its escape, and a name over `max` characters is cut.

// eslint-disable-next-line no-control-regex -- the control characters are exactly what is replaced
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/gu;

/** The escape that shows `character`: `\x1b` below 0x100, `\u2028` above. */
const escaped = (character) => {
  const code = character.codePointAt(0);
  return code < 0x100 ? String.raw`\x${code.toString(16).padStart(2, '0')}` : String.raw`\u${code.toString(16).padStart(4, '0')}`;
};

/** `value` as one printable line: control characters shown as escapes, cut at `max` characters with `...`. */
export function printable(value, max = 200) {
  const text = String(value);
  const cut = text.length > max ? `${text.slice(0, max)}...` : text;
  return cut.replace(UNSAFE, escaped);
}
