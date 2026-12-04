// Text that another program or a file chose (a window's title, a DLL's file name), made safe for ONE line of a log or a message. It was ci-desktop.mjs's own;
// scripts/pe-needs.mjs shows names that come from a folder and needs the same thing, so it is here once.

/** A control character: C0, DEL, C1, the Unicode line and paragraph separators, a bidirectional override or isolate (U+202A to U+202E, U+2066 to U+2069) or the byte order mark (U+FEFF). */
function isControlCharacter(char) {
  const code = char.codePointAt(0);
  return code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029 || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069) || code === 0xfeff;
}

/** `text` for one line: control characters and line breaks become spaces, runs of spaces become one, and it is cut at 120 characters. */
export function plain(text) {
  const cleaned = [...String(text ?? '')].map((char) => (isControlCharacter(char) ? ' ' : char)).join('').replaceAll(/ {2,}/g, ' ').trim();
  return cleaned.length > 120 ? `${cleaned.slice(0, 120)}...` : cleaned;
}
