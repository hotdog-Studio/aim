// The local showcase's node side outside Cypress (Task 180): the root claim that makes two states sharing an export root fail at once.
// Vitest runs this file in the web project (like tasks.test.ts); the Cypress specs are *.cy.ts.
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { showcaseTasks } from './showcase-tasks.ts';

let repoRoot: string;
let runDir: string;

beforeEach(async () => {
  repoRoot = await mkdtemp(path.join(tmpdir(), 'aim-showcase-tasks-'));
  runDir = path.join(repoRoot, 'run');
});
afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true });
});

const tasks = () => showcaseTasks(repoRoot, runDir, 'http://127.0.0.1:1', 'aim-showcase', () => Promise.resolve());

describe('claimRoot', () => {
  it('lets a state hold its root again, and refuses a second state that would use it, naming both', async () => {
    const t = tasks();
    await expect(t.claimRoot({ dir: 'upload-a-card-ab12', owner: 'upload.cy.ts: a card' })).resolves.toBeNull();
    await expect(t.claimRoot({ dir: 'upload-a-card-ab12', owner: 'upload.cy.ts: a card' })).resolves.toBeNull();
    await expect(t.claimRoot({ dir: 'upload-a-card-ab12', owner: 'upload.cy.ts: a card, again' })).rejects.toThrow(
      'Two states would use the export root /import/upload-a-card-ab12: "upload.cy.ts: a card" and "upload.cy.ts: a card, again"',
    );
  });

  it('keeps each run to its own claims', async () => {
    await tasks().claimRoot({ dir: 'x-1', owner: 'one' });
    await expect(tasks().claimRoot({ dir: 'x-1', owner: 'another run' })).resolves.toBeNull();
  });
});

describe('the other showcase tasks', () => {
  it('makes a state root under the stack import folder, and refuses a name that is not plain', async () => {
    const t = tasks();
    await t.makeRoot('drop-abc-12ef/nas');
    expect(await readdir(path.join(repoRoot, 'e2e', 'import', 'drop-abc-12ef'))).toEqual(['nas']);
    await expect(t.makeRoot('../outside')).rejects.toThrow('is letters, digits');
  });

  it('records a line of the run beside its pictures', async () => {
    await mkdir(runDir, { recursive: true });
    await writeFile(path.join(runDir, 'records.jsonl'), '');
    await tasks().showcaseRecord({ kind: 'unsettled', id: 's/slow', look: 'desktop-light' });
    expect(JSON.parse((await readFile(path.join(runDir, 'records.jsonl'), 'utf8')).trim())).toEqual({ kind: 'unsettled', id: 's/slow', look: 'desktop-light' });
  });
});
