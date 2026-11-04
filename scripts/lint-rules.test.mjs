// Tests for the repo's own lint rules in eslint.config.js: ESLint runs on source text as
// `corepack pnpm lint` would on a file at that path. Run with `node --test scripts/lint-rules.test.mjs`
// (`corepack pnpm test:scripts` runs every scripts/*.test.mjs).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ESLint } from 'eslint';

const ROOT = join(import.meta.dirname, '..');
const eslint = new ESLint({ cwd: ROOT });

/** What ESLint reports for `text` as the file at `filePath`, relative to the repo root. */
async function lint(text, filePath) {
  const [result] = await eslint.lintText(text, { filePath });
  return result.messages;
}

const restricted = (messages) => messages.filter((m) => m.ruleId === 'no-restricted-imports');

describe('next/link is imported only by components/ui/Link.ts (R81)', () => {
  it('refuses next/link, and next/link.js, anywhere else in the web app', async () => {
    for (const specifier of ['next/link', 'next/link.js']) {
      const found = restricted(await lint(`import Link from '${specifier}';\n`, 'apps/web/src/x.tsx'));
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
