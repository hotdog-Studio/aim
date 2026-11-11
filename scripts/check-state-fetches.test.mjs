// Tests for scripts/check-state-fetches.mjs, and the check itself over this checkout: a component spec that counts `/api/state` requests
// calls holdStateFetches() (R743). `corepack pnpm test:scripts` runs every scripts/*.test.mjs.
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { countsStateFetches, holdsStateFetches, loadSpecs, offenders, stateAliases } from './check-state-fetches.mjs';

const COUNTING = `
  it('fetches once', () => {
    cy.intercept('GET', '/api/state', { body: state() }).as('state');
    cy.get('@state.all').should('have.length', 1);
  });
`;

describe('countsStateFetches', () => {
  it('is true when the alias of a /api/state intercept has its .all read', () => {
    assert.equal(countsStateFetches(COUNTING), true);
    assert.equal(countsStateFetches(COUNTING.replaceAll("'", '"')), true);
  });

  it('is false for an intercept nobody counts, or a count of some other route', () => {
    assert.equal(countsStateFetches("cy.intercept('GET', '/api/state', { body: {} }).as('state');\ncy.wait('@state');"), false);
    assert.equal(countsStateFetches("cy.intercept('GET', '/api/state', { body: {} });\ncy.get('@state.all');"), false);
    assert.equal(countsStateFetches("cy.intercept('GET', '/api/state', {});\ncy.intercept('GET', '/api/files').as('files');\ncy.get('@files.all');"), false);
  });

  it('reads the alias from a multi-line intercept, and keeps one intercept’s alias off the next', () => {
    const text = "cy.intercept('GET', '/api/state', {\n  body: state(),\n}).as('a');\ncy.intercept('GET', '/api/other').as('b');\ncy.get('@b.all');";
    assert.deepEqual([...stateAliases(text)], ['a']);
    assert.equal(countsStateFetches(text), false);
  });
});

describe('offenders', () => {
  it('names a counting spec without a holdStateFetches() call, not one that holds, mentions or does not count', () => {
    assert.equal(holdsStateFetches("import { holdStateFetches } from 'x';"), false);
    assert.equal(holdsStateFetches('describe("a", () => {\n  holdStateFetches();\n});'), true);
    const files = [
      { file: 'bad.cy.tsx', text: COUNTING },
      { file: 'imports-only.cy.tsx', text: `import { holdStateFetches } from 'x';\n${COUNTING}` },
      { file: 'good.cy.tsx', text: `${COUNTING}\nholdStateFetches();` },
      { file: 'no-count.cy.tsx', text: "cy.intercept('GET', '/api/state', {});" },
    ];
    assert.deepEqual(offenders(files), ['bad.cy.tsx', 'imports-only.cy.tsx']);
  });
});

describe('this checkout', () => {
  it('has no component spec that counts /api/state calls without holding them', () => {
    const specs = loadSpecs(path.resolve(import.meta.dirname, '..'));
    assert.ok(specs.length > 30, `${specs.length} specs were read`);
    assert.ok(specs.some((s) => countsStateFetches(s.text)), 'at least one spec counts the state fetches (else the check reads nothing)');
    assert.deepEqual(offenders(specs), []);
  });
});
