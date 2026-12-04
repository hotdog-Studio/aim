// platform-skips.mjs — the tests that do not run on one of the two machines for a platform reason (Task 199, design §7).
//
//   node scripts/platform-skips.mjs      # prints every platform skip found in the test sources, one line each
//
// `scripts/platform-skips.json` lists each one with a group and the reason; `platform-skips.test.mjs` fails when a skip is found that is
// not listed (a new, unexplained one), when a listed one is gone, and when the counts in docs/testing.md differ from the list. This file
// only READS sources: it runs nothing, so it gives the same answer on Windows and on Linux.
//
// The forms it sees, in vitest and in node:test:
//   - `it.skipIf(cond)(`, `describe.skipIf(cond)(`, `test.skipIf(cond)(`, and the same with `runIf(cond)`;
//   - a runtime `ctx.skip()` (also `context`, `task`, `t`, `this.skip()`);
//   - a node:test `{ skip: <expression> }` (also `{skip:`) on the line of its `it(`/`describe(`/`test(`;
//   - an early `if (<condition>) return` (the condition judged like a `skipIf` one) and a static `it.skip(` / `describe.skip(` / `xit(`.
// A skip is a PLATFORM skip when its condition reads the HOST's platform (`process.platform`, `os.platform()`, `currentPlatform()`, `getuid`, `posix`, `os.type`, `isMac`, `IS_LINUX`; NOT a bare
// `platform` parameter or loop variable, which is an injected value: see PLATFORM_WORDS), `process['platform']`, `process.env.OS`, a name such as `onWindows` or `isMac`, or one of the
// helpers that decide by it (`realHelperSkipReason`, `caseSensitive`), directly or through a name the file binds from the host: ONE `const NAME = <host read>` (typed or not), `const { platform } = process`,
// `import { platform } from 'node:os'` (and `as`), a `for (const NAME of [<host read>])`. A host binding and a parameter of the same name in one file: the site is counted (safe side).
//
// What it cannot see (the limits are the point of a pin, so they are written down): a condition that reaches the platform through a
// second constant, an alias (`const p = process; p.platform`) or a function in another module (`skip` read from an import); a skip decided inside a test body by anything
// but the one-line early-return form (`if (...) { expect(...) }` around an assertion, as `start.test.mjs` does for the signal case, and a
// multi-line `if (...) {` followed by `return` are not seen); a platform that is named by none of the words (a bare `isCI`, `navigator.platform`); a `{ skip: }` whose call is split over lines before its title; a title built by a template with a placeholder (it is read as written); the number of
// cases an `it.each` expands to (the list says it); the tests a loop makes when its `it(` is more than one line below its `for (`; tests made by a helper function (`const check = (...) => it(...)`, called
// from a loop or a list); and a `describe` whose header ends on a line that starts with `}` at the describe's own indent (the count of the cases below it stops there). A count that is wrong for one of these fails the
// pin against the list, which is noise to be settled by hand: it cannot pass silently. Tool-missing skips (`!HAS_RCLONE`, `!referenceTool`) and the loop suite are not platform
// skips and are not listed; the real-tool lane owns them (scripts/lane-suites.mjs, junit-skips.mjs).
import console from 'node:console';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { listFiles } from './list-files.mjs';

// The HOST's platform: what the machine running the suite is, read through one of these. A bare `platform` (a parameter, a loop variable) and a
// bare `'win32'` literal are NOT on the list: code that branches on an injected platform runs every value on every machine, so it skips nothing.
// A bare `platform` that is a `const` of the file holding one of these is still found (through the constant).
const PLATFORM_WORDS = [
  'process.platform',
  'os.platform',
  'currentplatform',
  'hostplatform',
  'getuid',
  'posix',
  'macos',
  'os.type',
  'process.env.os',
  'is_win',
  'iswin',
  'ismac',
  'is_mac',
  'is_linux',
  'islinux',
  'realhelperskipreason',
  'casesensitive',
];
// A name that says it is about the machine: isMac, onWindows, WINDOWS, IS_LINUX, posixOnly. Read on identifiers, never on quoted text.
const HOST_NAME = /^(?:is|on)?_?(?:windows|linux|mac|macos|darwin|posix)(?:_?only)?$/i;
const QUOTED = /'[^']*'|"[^"]*"|`[^`]*`/g;
const HOST_MODULES = new Set(['node:os', 'os', 'node:process', 'process']);
const CONDITION_FORMS = ['skipIf', 'runIf'];
const RUNTIME_RECEIVERS = ['ctx', 'context', 'task', 't', 'this'];
const TEST_CALLS = ['it', 'test', 'describe'];

/** Whether `text` names the platform (any case). */
export function namesPlatform(text) {
  const lower = text.toLowerCase().replaceAll('"', "'");
  return PLATFORM_WORDS.some((word) => lower.includes(word)) || lower.includes("process['platform']") || /\bmac\b/.test(lower);
}

/** The pin's own test: its made-up sources hold every form of a skip as text, so it is the one file never read. */
const OWN_TEST = 'scripts/platform-skips.test.mjs';

/** The source files whose skips are read: tests, and what sits in a `test` folder (helpers, fixtures). */
export function isTestSource(file) {
  const ext = path.extname(file);
  if (!['.ts', '.tsx', '.mjs'].includes(ext) || file === OWN_TEST) return false;
  return /\.test\.[^/]+$/.test(file) || file.split('/').includes('test') || file.startsWith('apps/web/cypress/');
}

/** The text between the bracket at `open` and its matching close (strings are skipped), or undefined when it never closes. */
export function balanced(text, open) {
  const pairs = { '(': ')', '{': '}', '[': ']' };
  const closeOf = pairs[text[open]];
  if (closeOf === undefined) return undefined;
  let depth = 0;
  let quote = '';
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (quote !== '') {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = '';
    } else if ("'\"`".includes(ch)) {
      quote = ch;
    } else if (ch === text[open]) {
      depth += 1;
    } else if (ch === closeOf) {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return undefined;
}

/** The first string literal at or after `from` (skipping spaces and one opening bracket), as written but with `\'` and `\"` unescaped. */
export function titleAfter(text, from) {
  let i = from;
  while (i < text.length && /[\s(]/.test(text[i])) i += 1;
  const quote = text[i];
  if (!"'\"`".includes(quote ?? 'x')) return undefined;
  let out = '';
  for (let j = i + 1; j < text.length; j += 1) {
    if (text[j] === '\\' && "'\"`".includes(text[j + 1])) {
      out += text[j + 1];
      j += 1;
    } else if (text[j] === quote) {
      return out;
    } else {
      out += text[j];
    }
  }
  return undefined;
}

/** The statement that starts at `at`: whole lines up to the first one that ends with `;` (a trailing comment is not read), at most 600 characters. */
function statementFrom(text, at) {
  const lines = text.slice(at, at + 600).split('\n');
  const end = lines.findIndex((line) => line.split(' //')[0].trimEnd().endsWith(';'));
  return (end < 0 ? lines : lines.slice(0, end + 1)).join('\n');
}

/** Every initializer of `const|let NAME = ...` (or `NAME: Type = ...`) in `text`, each to the end of its statement. */
export function initializersOf(text, name) {
  const found = [];
  for (const keyword of ['const', 'let']) {
    const needle = `${keyword} ${name}`;
    for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
      const next = text.slice(at + needle.length).trimStart()[0];
      if (next === '=' || next === ':') found.push(statementFrom(text, at));
    }
  }
  return found;
}

/** The first initializer of `const|let NAME` in `text`, or undefined. */
export function initializerOf(text, name) {
  return initializersOf(text, name)[0];
}

/** The `[from, to]` pairs of a destructuring or import pattern: `platform`, `platform: host` and `platform as host`. */
function pairsOf(pattern) {
  return pattern.split(',').map((entry) => {
    const [from, to] = entry.replaceAll(' as ', ':').split(':').map((part) => part.trim());
    return [from, to ?? from];
  });
}

/** Whether the file binds `name` from the host: `const { platform [: name] } = process|os`, or `import { platform [as name] } from` os or process. */
function bindsFromHost(source, name) {
  for (const keyword of ['const', 'let', 'import']) {
    const needle = `${keyword} {`;
    for (let at = source.indexOf(needle); at >= 0; at = source.indexOf(needle, at + needle.length)) {
      const pattern = balanced(source, at + needle.length - 1);
      if (pattern === undefined) continue;
      const after = source.slice(at + needle.length + pattern.length + 1).trimStart();
      const fromHost = keyword === 'import' ? HOST_MODULES.has(titleAfter(after, 4) ?? '') && after.startsWith('from') : /^=\s*(?:process|os)\b/.test(after);
      if (fromHost && pairsOf(pattern).some(([from, to]) => from === 'platform' && to === name)) return true;
    }
  }
  return false;
}

/** Whether the file loops `for (const NAME of <a list that holds a host read>)`. */
function iteratesHost(source, name) {
  const needle = `for (const ${name} of `;
  for (let at = source.indexOf(needle); at >= 0; at = source.indexOf(needle, at + needle.length)) {
    if (namesPlatform(balanced(source, at + 4) ?? '')) return true;
  }
  return false;
}

/**
 * Whether a condition is a platform condition: it reads the HOST's platform, or an identifier in it is a name that does: a name like
 * `onWindows` or `isMac`, a `const` of the file initialised from the host (every `const` of that name is looked at), or a name the file
 * binds from the host (a destructured or imported `platform`, a `for…of` over a host read). A parameter, a loop variable over literals and a
 * `describe.each` argument are injected values and are not; when one file has both a host binding and a parameter of the same name the site
 * is counted, which is the safe side (the list's reason says it). Quoted text is not read for names.
 */
export function isPlatformCondition(condition, source) {
  if (namesPlatform(condition)) return true;
  const identifiers = condition.replace(QUOTED, '').match(/[A-Za-z_$][\w$]*/g) ?? [];
  return identifiers.some(
    (name) => HOST_NAME.test(name) || initializersOf(source, name).some((init) => namesPlatform(init)) || bindsFromHost(source, name) || iteratesHost(source, name),
  );
}

/** Whether `index` sits inside a quoted string of its own line (an odd number of quote marks of one kind before it on the line). */
function insideQuotes(text, index) {
  const lineStart = text.lastIndexOf('\n', index) + 1;
  const before = text.slice(lineStart, index);
  return ["'", '"', '`'].some((quote) => before.split(quote).length % 2 === 0);
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

/** The title of the test that holds the runtime skip at `index`: the nearest `it(`, `test(` or `function NAME` above it. */
function enclosingTitle(text, index) {
  const lines = text.slice(0, index).split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const fn = /^\s*(?:export\s+)?(?:async\s+)?function\s+([\w$]+)/.exec(lines[i]);
    if (fn !== null) return `function ${fn[1]}`;
    const hook = /^\s*(before|after)(All|Each)\(/.exec(lines[i]);
    if (hook !== null) return `${hook[1]}${hook[2]}`;
    const call = /^\s*(?:it|test)(?:\.\w+)*\(\s*(['"`])/.exec(lines[i]);
    if (call !== null) return titleAfter(lines[i], lines[i].indexOf(call[0]) + call[0].length - 1);
  }
  return undefined;
}

/** A line that starts a test: `it(`, `test(`, or a dotted form (`it.skipIf(c)(`, `it.concurrent(`). */
const TEST_START = /^(?:it|test)(?:\.\w+)*\(/;

/** Whether the lines make tests from data: an `.each`, a title built with a template literal, or a loop (`for (...)`, `.forEach(...)`) whose body starts with `it(` or `test(`. */
function makesTests(lines) {
  return lines.some((raw, i) => {
    const text = raw.trim();
    const start = TEST_START.exec(text);
    if (text.includes('.each(') || text.includes('.each`') || (start !== null && text.slice(start[0].length).trimStart().startsWith('`'))) return true;
    const at = Math.max(text.indexOf('for ('), text.indexOf('.forEach('));
    return at >= 0 && (TEST_START.test(text.slice(at)) || /[{>] *(?:it|test)\b/.test(text) || TEST_START.test((lines[i + 1] ?? '').trim()));
  });
}

/**
 * The number of tests under the describe that starts on the 1-based `line` of `source`: the `it(` and `test(` calls (dotted forms too, nested describes included) between that line and
 * the first line that closes it (a `}` at the describe's own indent: found by indent, not by brackets, so a quote in a comment cannot move the end), or undefined when the text does not say:
 * an `.each`, a title made with a template literal or a loop that makes tests builds them from data, and the list's `cases` then holds what the writer counted. The pin compares the list
 * with this wherever the text holds the answer, so a test added under a skipped describe cannot leave a count behind.
 */
export function casesBelow(source, line) {
  const lines = source.split('\n');
  const first = lines[line - 1] ?? '';
  const prefix = ' '.repeat(first.length - first.trimStart().length);
  if (first.trimEnd().endsWith('});')) return 0;
  const end = lines.findIndex((text, i) => i >= line && text.startsWith(`${prefix}}`));
  if (end === -1) return undefined;
  const body = lines.slice(line, end);
  return makesTests(body) ? undefined : body.filter((text) => TEST_START.test(text.trim())).length;
}

/** A skipIf / runIf call's own title: the first string after the call's closing bracket (`it.skipIf(c)('title', ...)`). */
function conditionForms(file, source) {
  const found = [];
  for (const form of CONDITION_FORMS) {
    for (const call of TEST_CALLS) {
      const needle = `${call}.${form}(`;
      let from = 0;
      for (let at = source.indexOf(needle, from); at >= 0; at = source.indexOf(needle, from)) {
        from = at + needle.length;
        const condition = balanced(source, at + needle.length - 1);
        if (condition === undefined) continue;
        const title = titleAfter(source, at + needle.length + condition.length + 1);
        const line = lineOf(source, at);
        const cases = call === 'describe' ? casesBelow(source, line) : undefined;
        found.push({ file, line, kind: `${call}.${form}`, title: title ?? '(no title)', condition, platform: isPlatformCondition(condition, source), cases });
      }
    }
  }
  return found;
}

/** `ctx.skip()` and its receivers, as a runtime skip of the test around it. */
function runtimeForms(file, source) {
  const found = [];
  for (const receiver of RUNTIME_RECEIVERS) {
    const needle = `${receiver}.skip()`;
    let from = 0;
    for (let at = source.indexOf(needle, from); at >= 0; at = source.indexOf(needle, from)) {
      from = at + needle.length;
      const before = source[at - 1] ?? ' ';
      if (/[\w$.]/.test(before)) continue; // `this.ctx.skip()` or `act.skip()` is not the test context
      if (insideQuotes(source, at)) continue; // the text of a message or a pattern that names it
      found.push({ file, line: lineOf(source, at), kind: 'ctx.skip', title: enclosingTitle(source, at) ?? '(no title)', condition: needle, platform: true });
    }
  }
  return found;
}

/** A node:test `{ skip: <expression> ... }` on the line of its call. */
function nodeTestForms(file, source) {
  const found = [];
  const lines = source.split('\n');
  lines.forEach((text, i) => {
    const at = Math.min(...[text.indexOf('{ skip:'), text.indexOf('{skip:')].filter((index) => index >= 0));
    if (!Number.isFinite(at)) return;
    const call = TEST_CALLS.map((name) => ({ name, at: text.indexOf(`${name}(`) })).find((c) => c.at >= 0 && c.at < at);
    if (call === undefined) return;
    const object = balanced(text, at);
    if (object === undefined) return;
    const expression = object.replace(/^\s*skip:\s*/, '').split(/,\s*timeout/)[0];
    found.push({
      file,
      line: i + 1,
      kind: 'node:test skip',
      cases: call.name === 'describe' ? casesBelow(source, i + 1) : undefined,
      title: titleAfter(text, call.at + call.name.length) ?? '(no title)',
      condition: expression.trim(),
      platform: isPlatformCondition(expression, source),
    });
  });
  return found;
}

/** `if (...platform...) return` and the static skips. */
function earlyForms(file, source) {
  const found = [];
  let offset = 0;
  source.split('\n').forEach((text, i) => {
    const lineStart = offset;
    offset += text.length + 1;
    const trimmed = text.trim();
    const condition = trimmed.startsWith('if (') ? balanced(trimmed, 3) : undefined;
    const after = condition === undefined ? '' : trimmed.slice(3 + condition.length + 2).trimStart();
    if (condition !== undefined && (after.startsWith('return') || after.startsWith('{ return')) && isPlatformCondition(condition, source)) {
      found.push({ file, line: i + 1, kind: 'early return', title: enclosingTitle(source, lineStart) ?? '(no title)', condition: trimmed, platform: true });
    }
    if (trimmed.startsWith('xit(') || TEST_CALLS.some((name) => trimmed.startsWith(`${name}.skip(`))) {
      found.push({ file, line: i + 1, kind: 'static skip', title: titleAfter(trimmed, trimmed.indexOf('(') + 1) ?? '(no title)', condition: 'skip', platform: true });
    }
  });
  return found;
}

/** Every skip form of one source file, platform or not (`platform` says which). */
export function scanSource(file, source) {
  const all = [...conditionForms(file, source), ...runtimeForms(file, source), ...nodeTestForms(file, source), ...earlyForms(file, source)];
  return all.toSorted((a, b) => a.line - b.line);
}

/** The platform skips of the test sources under `root`, in file and line order. */
export function platformSkips(root) {
  const found = [];
  for (const file of listFiles(root).filter((name) => isTestSource(name))) {
    for (const skip of scanSource(file, readFileSync(path.join(root, file), 'utf8'))) if (skip.platform) found.push(skip);
  }
  return found.toSorted((a, b) => (a.file === b.file ? a.line - b.line : Number(a.file > b.file) * 2 - 1));
}

if (import.meta.main) {
  for (const skip of platformSkips(path.resolve(import.meta.dirname, '..'))) console.log(`${skip.file}:${skip.line} [${skip.kind}] ${skip.title}`);
}
