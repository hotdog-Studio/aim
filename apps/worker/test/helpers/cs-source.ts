// A scanner for the helper's C# sources (tools/win-helper), used by the source tests that pin what the portable-device code may contain.
// `codeOf` returns only the CODE of a file: comments are dropped, a string literal becomes "" and a character literal becomes '', so a
// name that appears in a comment or a message is not code, and a `//` or a quote INSIDE a literal can neither hide the rest of a line
// nor pair with a later quote. It is a small state machine, not a regular expression, because the order matters: a literal is read to its
// own end before anything else is looked for.

type Reader = { text: string; at: number };

const peek = (r: Reader, offset = 0): string => r.text[r.at + offset] ?? '';

/** Moves past a regular string literal that starts at the opening quote. */
function skipString(r: Reader): void {
  r.at += 1;
  while (r.at < r.text.length) {
    const c = peek(r);
    r.at += 1;
    if (c === '\\') r.at += 1;
    else if (c === '"' || c === '\n') return;
  }
}

/** Moves past a verbatim string `@"..."` (a doubled quote is a quote) that starts at the `@`. */
function skipVerbatim(r: Reader): void {
  r.at += 2;
  while (r.at < r.text.length) {
    if (peek(r) === '"' && peek(r, 1) === '"') r.at += 2;
    else if (peek(r) === '"') {
      r.at += 1;
      return;
    } else r.at += 1;
  }
}

/** Moves past a character literal that starts at the opening apostrophe: 'a', '\'', '"'. */
function skipChar(r: Reader): void {
  r.at += 1;
  while (r.at < r.text.length) {
    const c = peek(r);
    r.at += 1;
    if (c === '\\') r.at += 1;
    else if (c === "'" || c === '\n') return;
  }
}

/** Moves past a `//` comment (to the end of the line, which is kept) or a block comment (its newlines are kept). Returns the newlines inside. */
function skipComment(r: Reader): string {
  if (peek(r, 1) === '/') {
    while (r.at < r.text.length && peek(r) !== '\n') r.at += 1;
    return '';
  }
  let lines = '';
  r.at += 2;
  while (r.at < r.text.length && !(peek(r) === '*' && peek(r, 1) === '/')) {
    if (peek(r) === '\n') lines += '\n';
    r.at += 1;
  }
  r.at += 2;
  return lines;
}

export function codeOf(source: string): string {
  const r: Reader = { text: source, at: 0 };
  let out = '';
  while (r.at < source.length) {
    const c = peek(r);
    const next = peek(r, 1);
    if (c === '/' && (next === '/' || next === '*')) out += skipComment(r);
    else if (c === '@' && next === '"') {
      skipVerbatim(r);
      out += '""';
    } else if (c === '"') {
      skipString(r);
      out += '""';
    } else if (c === "'") {
      skipChar(r);
      out += "''";
    } else if (c === '@') {
      r.at += 1; // a verbatim identifier (@name) is the name: the @ is not part of what is called
    } else if (c === '\\' && (next === 'u' || next === 'U')) {
      out += identifierEscape(r);
    } else {
      out += c;
      r.at += 1;
    }
  }
  return out;
}

/** A unicode escape in code (outside every literal) can only be inside an identifier: `Delete` is `Delete`. Returns the character it spells. */
function identifierEscape(r: Reader): string {
  const digits = peek(r, 1) === 'u' ? 4 : 8;
  const hex = r.text.slice(r.at + 2, r.at + 2 + digits);
  if (hex.length === digits && [...hex].every((ch) => '0123456789abcdefABCDEF'.includes(ch))) {
    r.at += 2 + digits;
    return String.fromCodePoint(Number.parseInt(hex, 16));
  }
  r.at += 1;
  return '\\';
}
