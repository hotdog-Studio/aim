// Tests for scripts/exit-words.mjs (Task w3vcrt): the words for 0xC0000135 where the real-tool gate prints a tool's exit code, and that they are the worker's words too.
// Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { checkTools } from './assert-lane-tools.mjs';
import { DLL_NOT_FOUND_WORDS, exitWords } from './exit-words.mjs';
import { missingToolsMessage } from './preflight-lane-native.mjs';

const worker = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'apps', 'worker', 'src', 'exit-words.ts')).href);
const probe = [{ name: 'enfuse', cmd: 'enfuse', args: ['--version'] }];
const run = (status) => checkTools(probe, () => ({ status, stdout: '', stderr: '' }))[0];

describe('the words for an exit code', () => {
  it('names 0xC0000135, unsigned or signed, with the number kept, and nothing else', () => {
    assert.equal(DLL_NOT_FOUND_WORDS, 'Windows could not start it: a DLL it needs is missing (0xC0000135)');
    assert.equal(exitWords(3221225781), DLL_NOT_FOUND_WORDS);
    assert.equal(exitWords(-1073741515), DLL_NOT_FOUND_WORDS);
    for (const code of [0, 1, 2, 255, 3221225477, null, undefined]) assert.equal(exitWords(code), undefined, String(code));
  });

  it('are the worker\'s words, the same sentence in both places', () => {
    assert.equal(worker.DLL_NOT_FOUND_WORDS, DLL_NOT_FOUND_WORDS);
    assert.equal(worker.exitCodeWords(3221225781), exitWords(3221225781));
  });

  it('is what the real-tool gate prints where it printed "exited 3221225781", and the other exit codes are as they were', () => {
    assert.deepEqual(run(3221225781), { name: 'enfuse', ok: false, problem: 'exited 3221225781: Windows could not start it: a DLL it needs is missing (0xC0000135)' });
    assert.deepEqual(run(3), { name: 'enfuse', ok: false, problem: 'exited 3' });
    assert.deepEqual(run(null), { name: 'enfuse', ok: false, problem: 'exited by undefined' });
    assert.equal(run(0).ok, true);
    assert.equal(run(255).ok, true, 'hugin_executor answers its help with 255');
  });

  it('reaches the one message of the stage with the words in it', () => {
    const message = missingToolsMessage([run(3221225781)], 'x', 18);
    assert.match(message, /enfuse: exited 3221225781: Windows could not start it: a DLL it needs is missing \(0xC0000135\)/);
  });
});
