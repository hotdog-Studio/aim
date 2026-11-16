// Tests for the repo's own lint rules in eslint.config.js: ESLint runs on source text as
// `corepack pnpm lint` would on a file at that path. Run with `node --test scripts/lint-rules.test.mjs`
// (`corepack pnpm test:scripts` runs every scripts/*.test.mjs).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import process from 'node:process';
import { ESLint } from 'eslint';

// typescript-eslint infers a "single run" from CI=true (Jenkins sets it) and then builds its TypeScript programs from the files ON DISK, so
// `lintText` of a sample at the path of an existing file lints that file's own text, finds nothing, and every case below reads 0 messages.
// The tests lint samples, not files: switch the inference off for this process, whatever CI says. (`corepack pnpm lint` is a genuine single
// run and keeps the inference.)
process.env.TSESTREE_SINGLE_RUN = 'false';

const ROOT = join(import.meta.dirname, '..');
const eslint = new ESLint({ cwd: ROOT });

/**
 * What ESLint reports for `text` as the file at `filePath`, relative to the repo root. The path must be a file that exists: the
 * sources are linted with type information (a tsconfig `project`), which refuses a path no tsconfig covers.
 */
async function lint(text, filePath) {
  const [result] = await eslint.lintText(text, { filePath });
  return result.messages;
}

const restricted = (messages) => messages.filter((m) => m.ruleId === 'no-restricted-imports');

describe('next/link is imported only by components/ui/Link.ts (R81)', () => {
  it('refuses next/link, and next/link.js, anywhere else in the web app', async () => {
    for (const specifier of ['next/link', 'next/link.js']) {
      const found = restricted(await lint(`import Link from '${specifier}';\n`, 'apps/web/src/components/Toasts.tsx'));
      assert.equal(found.length, 1, specifier);
      assert.match(found[0].message, /Import Link from components\/ui\/Link\.ts \(R81\)/);
    }
  });

  it('lets components/ui/Link.ts import it', async () => {
    const messages = await lint("import Link from 'next/link';\n", 'apps/web/src/components/ui/Link.ts');
    // Linted, not skipped: an ignored file or a parse failure would be a message without a rule.
    assert.ok(messages.every((m) => m.ruleId !== null));
    assert.deepEqual(restricted(messages), []);
  });
});

// The Sonar rules that failed quality gates (D38, Task 174): each is an ERROR in `corepack pnpm lint`, so an implementer's own run finds
// what the 15-minute gate used to. [Sonar key, rule, a source that breaks it, the same thing written the allowed way].
const SONAR_RULES = [
  ['S3776', 'sonarjs/cognitive-complexity', `export function f(a: number[]) {
  for (const x of a) { if (x > 1) { for (const y of a) { if (y > x) { for (const z of a) { if (z > y) { if (z > 3) { if (z > 4) { return z; } } } } } } } }
  return 0;
}\n`, 'export const f = (a: number[]) => a.length;\n'],
  ['S3358', 'sonarjs/no-nested-conditional', 'export const f = (a: number) => (a > 1 ? (a > 2 ? 3 : 2) : 1);\n', 'export const f = (a: number) => (a > 1 ? 2 : 1);\n'],
  ['S4624', 'sonarjs/no-nested-template-literals', 'export const f = (a: string, b: string) => `${a}${b ? `/${b}` : \'\'}`;\n', 'export const f = (a: string, b: string) => [a, b].filter(Boolean).join(\'/\');\n'],
  ['S4043', 'sonarjs/no-misleading-array-reverse', 'export const f = (a: number[]) => { const b = a.reverse(); return [a, b]; };\n', 'export const f = (a: number[]) => a.toReversed();\n'],
  ['S4036', 'sonarjs/no-os-command-from-path', "import { execFileSync } from 'node:child_process';\nexport const f = () => execFileSync('git', ['status']);\n", "import { execFileSync } from 'node:child_process';\nexport const f = () => execFileSync('/usr/bin/git', ['status']);\n"],
  ['S4721', 'sonarjs/os-command', "import { exec } from 'node:child_process';\nexport const f = (dir: string) => exec('ls ' + dir);\n", "import { execFile } from 'node:child_process';\nexport const f = (dir: string) => execFile('/bin/ls', [dir]);\n"],
  ['S4822', 'sonarjs/no-try-promise', 'export const f = (g: () => Promise<number>) => {\n  try {\n    g().then(() => 1);\n  } catch {\n    return 0;\n  }\n  return 1;\n};\n', 'export const f = async (g: () => Promise<number>) => {\n  try {\n    await g();\n  } catch {\n    return 0;\n  }\n  return 1;\n};\n'],
  ['S4782', 'sonarjs/no-redundant-optional', 'export interface A { x?: string | undefined }\n', 'export interface A { x?: string }\n'],
  ['S5852', 'sonarjs/super-linear-regex', 'export const trim = (s: string) => s.replace(/^-+|-+$/g, \'\');\n', 'export const trim = (s: string) => s.trim();\n'],
  ['S7747', 'unicorn/no-useless-spread', 'export const f = (s: Set<number>) => { let n = 0; for (const x of [...s]) n += x; return n; };\n', 'export const f = (s: Set<number>) => { let n = 0; for (const x of s) n += x; return n; };\n'],
  ['S7755', 'unicorn/prefer-at', 'export const last = (a: number[]) => a[a.length - 1];\n', 'export const last = (a: number[]) => a.at(-1);\n'],
  ['S2871', 'sonarjs/no-alphabetical-sort', 'export const f = (a: string[]) => a.toSorted();\n', "export const f = (a: string[]) => a.toSorted((x, y) => x.localeCompare(y, 'en'));\n"],
  ['S7758', 'unicorn/prefer-code-point', 'export const f = (s: string) => String.fromCharCode(s.length);\n', 'export const f = (s: string) => String.fromCodePoint(s.length);\n'],
  ['S7758', 'unicorn/prefer-code-point', 'export const f = (s: string) => s.charCodeAt(0);\n', 'export const f = (s: string) => s.codePointAt(0);\n'],
  ['S7503', 'require-await', 'export const f = async (a: number) => a + 1;\n', 'export const f = async (a: number) => (await Promise.resolve(a)) + 1;\n'],
  ['S7727', 'unicorn/no-array-callback-reference', 'const double = (n: number) => n * 2;\nexport const f = (a: number[]) => a.map(double);\n', 'const double = (n: number) => n * 2;\nexport const f = (a: number[]) => a.map((n) => double(n));\n'],
  ['S6397', 'sonarjs/single-char-in-character-classes', 'export const f = (s: string) => / in (?![\\w])/.test(s);\n', 'export const f = (s: string) => / in (?!\\w)/.test(s);\n'],
  // Sprint 18 wave 1 (23 issues at its gate): the source samples that cannot be told apart in a plain string use String.raw.
  ['S7780', 'unicorn/prefer-string-raw', "export const root = 'C:\\\\Windows';\n", "export const root = String.raw`C:\\Windows`;\n"],
  ['S7776', 'unicorn/prefer-set-has', "const KINDS = ['a', 'b'];\nexport const has = (k: string) => KINDS.includes(k);\n", "const KINDS = new Set(['a', 'b']);\nexport const has = (k: string) => KINDS.has(k);\n"],
  [
    'S5843',
    'sonarjs/regex-complexity',
    String.raw`export const CALL = /(?:\b(?:run|stream|runTool|commandExists|resolveTool|resolveFn|capture|linesOf|tool|spawnFn)|\))\(\s*(?:chain,\s*)?(?:'([^'\n]+)'|"([^"\n]+)"|([A-Z][A-Z0-9_]*)\b)/g;` + '\n',
    String.raw`export const CALLEE = /(?:\b(?:run|stream|runTool|tool)|\))\(/g;` + '\n',
  ],
  ['S9383', '@typescript-eslint/no-floating-promises', 'export async function f() { await Promise.resolve(); }\nexport function g() { f(); }\n', 'export async function f() { await Promise.resolve(); }\nexport function g() { return f(); }\n'],
];

describe('the Sonar rules that failed gates are lint errors', () => {
  for (const [key, rule, bad, good] of SONAR_RULES) {
    it(`${key} ${rule}: reports the failing shape as an error and not the allowed one`, async () => {
      const found = (await lint(bad, 'apps/worker/src/bus.ts')).filter((m) => m.ruleId === rule);
      assert.ok(found.length >= 1, `${rule} did not report ${key}`);
      assert.equal(found[0].severity, 2);
      assert.deepEqual((await lint(good, 'apps/worker/src/bus.ts')).filter((m) => m.ruleId === rule), []);
    });
  }

  it('S2871 in the scripts, which have no types: a .sort() or .toSorted() with no compare function is an error, in a script and not in its test', async () => {
    const bare = 'export const f = (names) => names.toSorted();\nexport const g = (names) => names.sort();\n';
    const compared = "export const f = (names) => names.toSorted((a, b) => a.localeCompare(b, 'en'));\n";
    for (const file of ['scripts/showcase.mjs', 'demo/plugins/demo-reader.mjs']) {
      const found = (await lint(bare, file)).filter((m) => m.ruleId === 'no-restricted-syntax');
      assert.equal(found.length, 2, file);
      assert.equal(found[0].severity, 2);
      assert.match(found[0].message, /S2871/);
      assert.deepEqual((await lint(compared, file)).filter((m) => m.ruleId === 'no-restricted-syntax'), [], file);
    }
    assert.deepEqual((await lint(bare, 'scripts/showcase.test.mjs')).filter((m) => m.ruleId === 'no-restricted-syntax'), []);
  });

  it("S7503 and S7727 in the scripts and the demo plugin: an error there, and not in a test file (the owner's D59)", async () => {
    const bad = 'const double = (n) => n * 2;\nexport const f = async (a) => a.map(double);\n';
    const good = 'const double = (n) => n * 2;\nexport const f = (a) => Promise.resolve(a.map((n) => double(n)));\n';
    const ids = ['require-await', 'unicorn/no-array-callback-reference'];
    const flagged = async (text, file) => (await lint(text, file)).filter((m) => ids.includes(m.ruleId));
    for (const file of ['scripts/showcase.mjs', 'demo/plugins/demo-reader.mjs']) {
      const found = await flagged(bad, file);
      assert.deepEqual(found.map((m) => m.ruleId).toSorted((a, b) => a.localeCompare(b, 'en')), ['require-await', 'unicorn/no-array-callback-reference'], file);
      assert.ok(found.every((m) => m.severity === 2), file);
      assert.deepEqual(await flagged(good, file), [], file);
    }
    for (const file of ['scripts/showcase.test.mjs', 'apps/worker/src/bus.test.ts']) {
      assert.deepEqual(await flagged(bad, file), [], file);
    }
  });

  it("S7727 leaves a timer's `every` alone (the web server's ticker is not an array)", async () => {
    const text = 'const ticker = { every: (ms: number, fn: () => void) => ms + (fn(), 0) };\nconst MS = 5;\nexport const f = () => ticker.every(MS, () => undefined);\n';
    const found = (await lint(text, 'apps/web/src/server/event-guard.ts')).filter((m) => m.ruleId === 'unicorn/no-array-callback-reference');
    assert.deepEqual(found, []);
  });

  it('S2699 sonarjs/assertions-in-tests: a test with no direct assertion is an error, in a unit test and a Cypress spec', async () => {
    const bare = "import { it } from 'vitest';\nit('does a thing', () => { run(); });\n";
    const asserted = "import { expect, it } from 'vitest';\nit('does a thing', () => { expect(run()).toBe(1); });\n";
    for (const file of ['apps/worker/src/bus.test.ts', 'apps/web/src/components/Toasts.cy.tsx']) {
      assert.equal((await lint(bare, file)).filter((m) => m.ruleId === 'sonarjs/assertions-in-tests').length, 1, file);
      assert.deepEqual((await lint(asserted, file)).filter((m) => m.ruleId === 'sonarjs/assertions-in-tests'), [], file);
    }
  });

  it('S2187 sonarjs/no-empty-test-file: a test file with no test is an error', async () => {
    const empty = (await lint("import { helper } from './h.ts';\nhelper();\n", 'apps/worker/src/bus.test.ts')).filter((m) => m.ruleId === 'sonarjs/no-empty-test-file');
    assert.equal(empty.length, 1);
    const full = (await lint("it('works', () => { expect(1).toBe(1); });\n", 'apps/worker/src/bus.test.ts')).filter((m) => m.ruleId === 'sonarjs/no-empty-test-file');
    assert.deepEqual(full, []);
  });

  it('S5906 sonarjs/prefer-specific-assertions: a length asserted through the generic matcher is an error in a test file', async () => {
    const generic = "import { expect, it } from 'vitest';\nit('x', () => { expect([1].length).toBe(1); });\n";
    const specific = "import { expect, it } from 'vitest';\nit('x', () => { expect([1]).toHaveLength(1); });\n";
    const found = (await lint(generic, 'apps/worker/src/bus.test.ts')).filter((m) => m.ruleId === 'sonarjs/prefer-specific-assertions');
    assert.equal(found.length, 1);
    assert.equal(found[0].severity, 2);
    assert.deepEqual((await lint(specific, 'apps/worker/src/bus.test.ts')).filter((m) => m.ruleId === 'sonarjs/prefer-specific-assertions'), []);
  });

  it('S7780, S7776 and S5843 are errors in product code and the scripts and are off in the test files, where Sonar raised none', async () => {
    const ids = ['unicorn/prefer-string-raw', 'unicorn/prefer-set-has', 'sonarjs/regex-complexity'];
    // The regex is the S5843 sample of the list above: without one in the text, "off in the test files" would hold of a rule that never had anything to report there.
    const complexRegex = SONAR_RULES.find(([key]) => key === 'S5843')[2];
    const text = "const KINDS = ['a'];\nexport const root = 'C:\\\\Windows';\nexport const has = (k) => KINDS.includes(k);\n" + complexRegex;
    const flagged = async (file) => (await lint(text, file)).filter((m) => ids.includes(m.ruleId));
    assert.deepEqual((await flagged('scripts/start.mjs')).map((m) => m.ruleId).toSorted((a, b) => a.localeCompare(b, 'en')), ['sonarjs/regex-complexity', 'unicorn/prefer-set-has', 'unicorn/prefer-string-raw']);
    assert.deepEqual(await flagged('scripts/start.test.mjs'), []);
    assert.deepEqual(await flagged('apps/worker/src/bus.test.ts'), []);
  });

  it('keeps the test-only rules off product files', async () => {
    const messages = await lint("export const f = () => 1;\nit('x', () => {});\n", 'apps/worker/src/bus.ts');
    assert.deepEqual(messages.filter((m) => m.ruleId === 'sonarjs/assertions-in-tests'), []);
  });
});

describe('the samples are linted whatever the environment says', () => {
  it('reports a sample at the path of an existing file with CI=true, as Jenkins sets it, and without', async () => {
    const sample = 'export const f = (a: number[]) => { const b = a.reverse(); return [a, b]; };\n';
    const was = process.env.CI;
    try {
      for (const ci of ['true', undefined]) {
        if (ci === undefined) delete process.env.CI;
        else process.env.CI = ci;
        const found = (await lint(sample, 'apps/worker/src/bus.ts')).filter((m) => m.ruleId === 'sonarjs/no-misleading-array-reverse'); // NOSONAR S9382 one environment at a time: process.env is shared
        assert.equal(found.length, 1, `CI=${String(ci)}`);
      }
    } finally {
      if (was === undefined) delete process.env.CI;
      else process.env.CI = was;
    }
  });
});
