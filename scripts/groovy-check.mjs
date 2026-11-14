// scripts/groovy-check.mjs — a small lexical check for a Groovy file this repo cannot run (the Jenkinsfile): the code with its comments blanked, and
// whether every string, block comment, bracket, brace and parenthesis closes. It is no parser: it cannot tell a wrong keyword from a right one. It
// reads `'..'`, `".."` (with `${ .. }` interpolations, which may hold strings of their own) and the triple-quoted forms. Used by
// scripts/jenkinsfile.test.mjs.

/** The index just past the string that opens at `start`, and what is wrong with it (undefined when it closes). Interpolations are skipped whole. */
function skipString(text, start) {
  const quote = text[start];
  const triple = text.startsWith(quote.repeat(3), start);
  const end = triple ? quote.repeat(3) : quote;
  let i = start + end.length;
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2;
    } else if (text.startsWith(end, i)) {
      return { next: i + end.length };
    } else if (quote === '"' && text.startsWith('${', i)) {
      const inner = skipInterpolation(text, i + 2);
      if (inner.problem) return inner;
      i = inner.next;
    } else if (text[i] === '\n' && !triple) {
      return { next: i, problem: 'a string never closes' };
    } else {
      i += 1;
    }
  }
  return { next: i, problem: 'a string never closes' };
}

/** The index just past the `}` that closes an interpolation whose body starts at `start`. */
function skipInterpolation(text, start) {
  let depth = 1;
  let i = start;
  while (i < text.length) {
    const c = text[i];
    if (c === "'" || c === '"') {
      const inner = skipString(text, i);
      if (inner.problem) return inner;
      i = inner.next;
      continue;
    }
    if (c === '{') depth += 1;
    if (c === '}') depth -= 1;
    i += 1;
    if (depth === 0) return { next: i };
  }
  return { next: i, problem: 'an interpolation never closes' };
}

/** What starts at `i` when it is not code: a line comment, a block comment or a string, as `{ kind, next, problem? }`; undefined for code. */
function nonCodeAt(text, i) {
  if (text.startsWith('//', i)) {
    const eol = text.indexOf('\n', i);
    return { kind: 'comment', next: eol < 0 ? text.length : eol };
  }
  if (text.startsWith('/*', i)) {
    const close = text.indexOf('*/', i + 2);
    return close < 0 ? { kind: 'comment', next: text.length, problem: 'a block comment never closes' } : { kind: 'comment', next: close + 2 };
  }
  if (text[i] === "'" || text[i] === '"') return { kind: 'string', ...skipString(text, i) };
  return undefined;
}

/** Splits the text into `{ kind: 'code' | 'comment' | 'string', from, to }` pieces, plus the problems found (with 1-based lines). */
export function segments(text) {
  const pieces = [];
  const problems = [];
  let codeFrom = 0;
  let i = 0;
  while (i < text.length) {
    const found = nonCodeAt(text, i);
    if (found === undefined) {
      i += 1;
      continue;
    }
    if (found.problem) problems.push(`line ${text.slice(0, i).split('\n').length}: ${found.problem}`);
    if (i > codeFrom) pieces.push({ kind: 'code', from: codeFrom, to: i });
    pieces.push({ kind: found.kind, from: i, to: found.next });
    codeFrom = found.next;
    i = found.next;
  }
  if (codeFrom < text.length) pieces.push({ kind: 'code', from: codeFrom, to: text.length });
  return { pieces, problems };
}

/** The text with every comment replaced by spaces (newlines kept), so indexes and lines stay where they were; strings are left as they are. */
export function withoutComments(text) {
  const { pieces } = segments(text);
  return pieces.map((p) => (p.kind === 'comment' ? text.slice(p.from, p.to).replaceAll(/[^\n]/g, ' ') : text.slice(p.from, p.to))).join('');
}

const OPENERS = { ')': '(', ']': '[', '}': '{' };

/** Every problem: an unclosed string or comment, and the brackets of the code (strings and comments left out) that do not pair. */
export function groovyProblems(text) {
  const { pieces, problems } = segments(text);
  const stack = [];
  for (const piece of pieces.filter((p) => p.kind === 'code')) {
    for (let i = piece.from; i < piece.to; i += 1) {
      const c = text[i];
      if ('([{'.includes(c)) stack.push(c);
      else if (c in OPENERS && stack.pop() !== OPENERS[c]) problems.push(`line ${text.slice(0, i).split('\n').length}: unbalanced ${c}`);
    }
  }
  if (stack.length > 0) problems.push(`${stack.length} bracket(s) never close`);
  return problems;
}
