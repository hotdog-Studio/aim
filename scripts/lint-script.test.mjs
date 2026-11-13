// Pins how the root package.json starts ESLint. The type-reading rule `@typescript-eslint/no-floating-promises` lifts lint's peak heap above
// the ~2 GB a Linux container's Node allows by default (eslint aborted with a V8 out-of-memory, exit 134), so `lint` and `lint:report` start
// ESLint through node with an explicit 4096 MB bound: the same command in cmd, PowerShell and sh, with no inline environment variable.
// Run with `node --test scripts/lint-script.test.mjs` (`corepack pnpm test:scripts` runs every scripts/*.test.mjs).
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';

const ROOT = resolve(import.meta.dirname, '..');
const ESLINT_BIN = 'node_modules/eslint/bin/eslint.js';
const HEAP = '--max-old-space-size=4096';

async function scripts() {
  return JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')).scripts;
}

describe('the root lint scripts', () => {
  it('start ESLint through node with the 4096 MB heap bound', async () => {
    const { lint, 'lint:report': report } = await scripts();
    assert.ok(lint.startsWith(`node ${HEAP} ${ESLINT_BIN} .`), lint);
    assert.ok(report.startsWith(`node ${HEAP} ${ESLINT_BIN} . `), report);
  });

  it('carry no inline environment variable, so cmd, PowerShell and sh run them alike', async () => {
    const { lint, 'lint:report': report } = await scripts();
    for (const text of [lint, report]) {
      assert.doesNotMatch(text, /^\s*\w+=/, text);
      assert.doesNotMatch(text, /NODE_OPTIONS|cross-env/, text);
    }
  });

  it('keep the report written where Sonar and Jenkins read it', async () => {
    const { 'lint:report': report } = await scripts();
    assert.ok(report.endsWith(' -f json -o results/eslint/eslint-report.json'), report);
  });

  it('name an ESLint program that exists in this install', () => {
    assert.ok(existsSync(join(ROOT, ESLINT_BIN)), ESLINT_BIN);
  });
});
