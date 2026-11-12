// The local showcase's node side outside Cypress (Task 180): the root claim that makes two states sharing an export root fail at once.
// Vitest runs this file in the web project (like tasks.test.ts); the Cypress specs are *.cy.ts.
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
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

describe('readerPlug', () => {
  async function card(name: string): Promise<void> {
    const dir = path.join(repoRoot, 'test', 'fixtures', 'cards', name, 'DCIM', '100OLD');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'OLD00001.JPG'), 'jpeg');
    await utimes(path.join(dir, 'OLD00001.JPG'), new Date('2026-10-23T10:00:00Z'), new Date('2026-10-23T10:00:00Z'));
  }

  it('keeps the file times of the card', async () => {
    await card('plain');
    await tasks().readerPlug({ name: 'plain' });
    const file = path.join(repoRoot, 'e2e', 'reader', 'plain', 'DCIM', '100OLD', 'OLD00001.JPG');
    expect((await stat(file)).mtime.toISOString()).toBe('2026-10-23T10:00:00.000Z');
  });

  it('stamps every file of the card with the time asked for, so a state can show a date the app calls suspicious', async () => {
    await card('old');
    await tasks().readerPlug({ name: 'old', mtime: '1999-06-15T12:00:00Z' });
    const file = path.join(repoRoot, 'e2e', 'reader', 'old', 'DCIM', '100OLD', 'OLD00001.JPG');
    expect((await stat(file)).mtime.toISOString()).toBe('1999-06-15T12:00:00.000Z');
    await card('later');
    await expect(tasks().readerPlug({ name: 'later', mtime: 'last week' })).rejects.toThrow('is an ISO instant');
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
