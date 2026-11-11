// check-state-fetches.mjs — a component spec that counts `/api/state` requests calls `holdStateFetches()` (R743, Task 174).
//
//   node scripts/check-state-fetches.mjs      # exit 1 listing each spec that counts the page's /api/state calls without holding them
//
// R743: an in-flight `/api/state` fetch of one case can land in the NEXT case's `cy.intercept`, so an exact `@state.all` count reads 3
// for 1. `holdStateFetches()` (apps/web/cypress/support/fake-event-source.ts) waits for each case's fetches to be answered. A spec
// "counts" when it intercepts `/api/state` under an alias and reads that alias's `.all` (`cy.get('@state.all')`). `corepack pnpm
// test:scripts` runs this through `check-state-fetches.test.mjs`.
//
// Limits: the check is per file, so a spec with two `describe`s of which one holds passes; a `holdStateFetches()` in a comment counts;
// an alias created in a shared support helper is not seen. Without a `.git` (the archive tree of `preflight:linux`) the specs are found
// by walking the directory.
import console from 'node:console';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { listFiles } from './list-files.mjs';

const STATE_URL = /['"`]\/api\/state['"`]/g;
const ALIAS = /\.as\(\s*['"]([\w-]+)['"]\s*\)/;

/** The aliases a spec gives its `/api/state` intercepts: the first `.as('x')` after each `'/api/state'` and before the next `cy.intercept(`. */
export function stateAliases(text) {
  const aliases = new Set();
  for (const m of text.matchAll(STATE_URL)) {
    const rest = text.slice(m.index + m[0].length);
    const next = rest.indexOf('cy.intercept(');
    const alias = ALIAS.exec(next < 0 ? rest : rest.slice(0, next))?.[1];
    if (alias !== undefined) aliases.add(alias);
  }
  return aliases;
}

/** Whether the spec reads the number of `/api/state` requests (`'@state.all'` of an alias that intercepts it). */
export function countsStateFetches(text) {
  return [...stateAliases(text)].some((alias) => text.includes(`'@${alias}.all'`) || text.includes(`"@${alias}.all"`));
}

/** Whether the spec calls `holdStateFetches()` (a call, not an import or a mention). */
export const holdsStateFetches = (text) => /\bholdStateFetches\(\)/.test(text);

/** The specs of `files` ({ file, text }) that count the state fetches without holding them. */
export const offenders = (files) => files.filter(({ text }) => countsStateFetches(text) && !holdsStateFetches(text)).map(({ file }) => file);

/** The tracked `*.cy.tsx` component specs of the checkout at `root`. */
export function loadSpecs(root) {
  return listFiles(root)
    .filter((file) => file.endsWith('.cy.tsx'))
    .map((file) => ({ file, text: readFileSync(path.join(root, file), 'utf8') }));
}

if (import.meta.main) {
  const specs = loadSpecs(path.resolve(import.meta.dirname, '..'));
  const bad = offenders(specs);
  for (const file of bad) console.error(`${file}: counts /api/state calls (R743) but never calls holdStateFetches()`);
  console.log(`check-state-fetches: ${specs.length} component specs, ${specs.filter((s) => countsStateFetches(s.text)).length} count /api/state, ${bad.length} without holdStateFetches()`);
  process.exit(bad.length === 0 ? 0 : 1);
}
