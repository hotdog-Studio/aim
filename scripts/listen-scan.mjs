// scripts/listen-scan.mjs — the one reading of source text that both repository guards of "nothing listens beyond loopback" use:
// `apps/desktop/src/listen-hosts.test.ts` (the shell's own sources) and `scripts/listen-guard.test.mjs` (every test and script). It is
// a tokenizer, not a parser: comments and strings are told from code, so that a word inside a string is never read as code and a quote
// inside a comment never starts a string. It runs nothing and listens on nothing.
//
// What it cannot see (the guards say it again where it matters): a regular expression literal that holds a quote or `//` (it is read as
// a string or a comment up to the end of its line), and the strings nested inside a template literal's `${ }`.

/** What a quoted string that is exactly a loopback address becomes in the skeleton (no real source spells this). */
export const LOOPBACK_LITERAL = '__LOOPBACK_LITERAL__';

/** The default loopback test: exactly the IPv4 loopback address the shell binds. */
const IPV4_LOOPBACK = (text) => text === '127.0.0.1';

/** Where the string that starts at `start` ends: at its closing quote, or (single and double quotes) at the end of the line. */
export function stringEnd(text, start) {
  const quote = text.charAt(start);
  let at = start + 1;
  while (at < text.length) {
    const ch = text.charAt(at);
    if (ch === '\\') at += 2;
    else if (ch === quote) return at + 1;
    else if (ch === '\n' && quote !== '`') return at;
    else at += 1;
  }
  return text.length;
}

/** Where the comment that starts at `at` ends (a line comment stops before its newline), or undefined when none starts there. */
export function commentEnd(text, at) {
  if (text.startsWith('//', at)) {
    const newline = text.indexOf('\n', at);
    return newline === -1 ? text.length : newline;
  }
  if (text.startsWith('/*', at)) {
    const close = text.indexOf('*/', at + 2);
    return close === -1 ? text.length : close + 2;
  }
  return undefined;
}

/** The line feeds of `text`, and nothing else: what a replaced comment or string keeps, so a line number read from the skeleton is the source's. */
const linesOf = (text) => '\n'.repeat(text.split('\n').length - 1);

/**
 * The source read once, with strings respected.
 * `stripped`: comments removed, strings kept.
 * `skeleton`: comments removed and each string replaced (by `""`, or by the loopback token when `isLoopbackLiteral` says its content is a loopback
 *   address), so that brackets, commas and words inside a string are never read as code. Line feeds are kept, so a position in the skeleton is on the source's line.
 * `strings`: the content (without its quotes) of every string and template literal, in order, with the line it starts on.
 * @param {string} text
 * @param {(content: string) => boolean} [isLoopbackLiteral] what a string's content must be for the skeleton to call it loopback (default: `127.0.0.1`)
 * @returns {{ stripped: string, skeleton: string, strings: { text: string, line: number }[] }}
 */
export function scan(text, isLoopbackLiteral = IPV4_LOOPBACK) {
  let stripped = '';
  let skeleton = '';
  const strings = [];
  let line = 1;
  let at = 0;
  while (at < text.length) {
    const ch = text.charAt(at);
    const endOfComment = commentEnd(text, at);
    if (endOfComment !== undefined) {
      const comment = text.slice(at, endOfComment);
      stripped += ` ${linesOf(comment)}`;
      skeleton += ` ${linesOf(comment)}`;
      line += comment.split('\n').length - 1;
      at = endOfComment;
    } else if (ch === "'" || ch === '"' || ch === '`') {
      const end = stringEnd(text, at);
      const literal = text.slice(at, end);
      const content = literal.slice(1, -1);
      stripped += literal;
      skeleton += (isLoopbackLiteral(content) ? LOOPBACK_LITERAL : '""') + linesOf(literal);
      strings.push({ text: content, line });
      line += literal.split('\n').length - 1;
      at = end;
    } else {
      stripped += ch;
      skeleton += ch;
      if (ch === '\n') line += 1;
      at += 1;
    }
  }
  return { stripped, skeleton, strings };
}

/** The line (from 1) of `index` in `text`. */
export const lineAt = (text, index) => text.slice(0, index).split('\n').length;

/** The ways to call `.listen`: plain, optional (`?.(`), non-null (`!(`), or the method taken in parentheses first (`(x.listen)(`). The match ends on the opening parenthesis of the arguments. */
const LISTEN_CALL = /\.listen\s*(?:\?\.\s*|!\s*)?\(|\.listen\s*\)\s*\(/g;

/**
 * Every call of a method named `listen` in a skeleton: `.listen(`, the optional `.listen?.(`, the TypeScript non-null `.listen!(` and the parenthesised `(x.listen)(`. Each is
 * `{ args, line }`: `args` is the argument text from the opening parenthesis to its closing one, `line` the line of the `.listen`.
 * @param {string} skeleton
 * @returns {{ args: string, line: number }[]}
 */
export function listenSites(skeleton) {
  const sites = [];
  for (const found of skeleton.matchAll(LISTEN_CALL)) {
    const open = found.index + found[0].length;
    let depth = 1;
    let at = open;
    while (at < skeleton.length && depth > 0) {
      const ch = skeleton.charAt(at);
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      at += 1;
    }
    sites.push({ args: skeleton.slice(open, at - 1), line: lineAt(skeleton, found.index) });
  }
  return sites;
}

/** The argument text of every `.listen(` call in a skeleton: from the opening parenthesis to its closing one. */
export const listenCalls = (skeleton) => listenSites(skeleton).map((site) => site.args);

/** Splits `text` at its top-level commas (inside no bracket), each part trimmed; the empty parts of a trailing comma are dropped. */
function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let at = 0; at < text.length; at += 1) {
    const ch = text.charAt(at);
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(text.slice(from, at).trim());
      from = at + 1;
    }
  }
  parts.push(text.slice(from).trim());
  return parts.filter((part) => part !== '');
}

/** The arguments of a call, as the text between its parentheses split at the top-level commas (see `listenSites`). */
export const argumentsOf = (args) => splitTopLevel(args);

/** The members of the object literal an argument starts with, trimmed, or undefined when it does not start with one. */
export function objectMembers(argument) {
  const text = argument.trim();
  if (!text.startsWith('{')) return undefined;
  const members = [];
  let depth = 0;
  let from = 1;
  for (let at = 0; at < text.length; at += 1) {
    const ch = text.charAt(at);
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ',' && depth === 1) {
      members.push(text.slice(from, at).trim());
      from = at + 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) {
        members.push(text.slice(from, at).trim());
        return members.filter((member) => member !== '');
      }
    }
  }
  return undefined;
}
