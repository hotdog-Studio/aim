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
//   - an early `if (...platform...) return` and a static `it.skip(` / `describe.skip(` / `xit(`.
// A skip is a PLATFORM skip when its condition names the platform (`platform`, `win32`, `getuid`, `posix`, `windows`, `linux`, `darwin`, `mac`, `os.type`, `isMac`, `IS_LINUX`) or one of the
// helpers that decide by it (`realHelperSkipReason`, `caseSensitive`), directly or through ONE `const NAME = ...` in the same file.
//
// What it cannot see (the limits are the point of a pin, so they are written down): a condition that reaches the platform through a
// second constant or through a function in another module (`skip` read from an import); a skip decided inside a test body by anything
// but the one-line early-return form (`if (...) { expect(...) }` around an assertion, as `start.test.mjs` does for the signal case, and a
// multi-line `if (...) {` followed by `return` are not seen); a platform that is named by none of the words (`process.env.OS`, a bare
// `isCI`); a `{ skip: }` whose call is split over lines before its title; a title built by a template with a placeholder (it is read as written); the number of
// cases an `it.each` expands to (the list says it). Tool-missing skips (`!HAS_RCLONE`, `!referenceTool`) and the loop suite are not platform
// skips and are not listed; the real-tool lane owns them (scripts/lane-suites.mjs, junit-skips.mjs).
import console from 'node:console';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { listFiles } from './list-files.mjs';

const PLATFORM_WORDS = ['platform', 'win32', 'getuid', 'posix', 'windows', 'linux', 'darwin', 'macos', 'os.type', 'is_win', 'iswin', 'ismac', 'is_mac', 'realhelperskipreason', 'casesensitive'];
const CONDITION_FORMS = ['skipIf', 'runIf'];
const RUNTIME_RECEIVERS = ['ctx', 'context', 'task', 't', 'this'];
const TEST_CALLS = ['it', 'test', 'describe'];

/** Whether `text` names the platform (any case). */
export function namesPlatform(text) {
  const lower = text.toLowerCase();
  return PLATFORM_WORDS.some((word) => lower.includes(word)) || /\bmac\b/.test(lower);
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

/** The initializer of `const|let NAME = ...` in `text` (to the end of the statement, at most 600 characters), or undefined. */
export function initializerOf(text, name) {
  for (const keyword of ['const', 'let']) {
    const at = text.indexOf(`${keyword} ${name} =`);
    if (at >= 0) return text.slice(at, at + 600).split(/;\s*\n/)[0];
  }
  return undefined;
}

/** Whether a condition is a platform condition: it names the platform itself, or an identifier in it is a constant that does. */
export function isPlatformCondition(condition, source) {
  if (namesPlatform(condition)) return true;
  const identifiers = condition.match(/[A-Za-z_$][\w$]*/g) ?? [];
  return identifiers.some((name) => {
    const init = initializerOf(source, name);
    return init !== undefined && namesPlatform(init);
  });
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
    const call = /^\s*(?:it|test)(?:\.\w+)*\(\s*(['"`])/.exec(lines[i]);
    if (call !== null) return titleAfter(lines[i], lines[i].indexOf(call[0]) + call[0].length - 1);
  }
  return undefined;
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
        found.push({ file, line: lineOf(source, at), kind: `${call}.${form}`, title: title ?? '(no title)', condition, platform: isPlatformCondition(condition, source) });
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
    if (trimmed.startsWith('if (') && (trimmed.includes(') return') || trimmed.includes(') { return')) && namesPlatform(trimmed.split('//')[0])) {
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
