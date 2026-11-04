// The e2e suite's node side outside Cypress (R182): every path a spec hands a `cy.task` resolves
// against the repo root and must stay under e2e/. Vitest runs this file in the web project
// (vitest.config.ts lifts the default exclude of cypress/ there); the Cypress specs are *.cy.ts.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { e2eTasks } from './tasks.ts';

let repoRoot: string;

beforeEach(async () => {
  repoRoot = await mkdtemp(path.join(tmpdir(), 'aim-e2e-tasks-'));
});
afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true });
});

describe('cy.task paths (R182)', () => {
  it.each(['../x', '/abs', 'e2e/../apps'])('refuses %s, which leaves e2e/', async (p) => {
    await expect(e2eTasks(repoRoot, '').readTree(p)).rejects.toThrow('cy.task paths stay under e2e/');
  });

  it('answers for a path under e2e/', async () => {
    await expect(e2eTasks(repoRoot, '').exists('e2e/import/x')).resolves.toBe(false);
  });
});
