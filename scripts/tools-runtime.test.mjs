// Tests for scripts/tools-runtime.mjs called ALONE (Task w3vcrt, review 1): the module is safe whatever its caller does. The caller (scripts/tools-fetch.mjs)
// has measured the tree first, which refuses a link; here a link is made on purpose, and the module must refuse it itself. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { keepRuntime } from './tools-runtime.mjs';
import { peBytes } from './test-pe.mjs';

const RUNTIME = { into: 'bin', files: ['vc1.dll'], name: 'Stand-in runtime', licenceUrl: 'https://example.org/licence', note: 'a stand-in' };
const topNames = async () => 'the top of the image';

let dir;
let target;
let root;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'aim-runtime-test-'));
  target = path.join(dir, 'image');
  root = path.join(target, 'PFiles', 'Gamma');
  mkdirSync(path.join(root, 'bin'), { recursive: true });
  writeFileSync(path.join(root, 'bin', 'gamma.exe'), peBytes({ imports: ['kernel32.dll'] }));
  mkdirSync(path.join(target, 'SystemFolder'));
  writeFileSync(path.join(target, 'SystemFolder', 'vc1.dll'), peBytes({ imports: ['kernel32.dll'] }));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const keep = (over = {}) => keepRuntime({ target, root, runtime: RUNTIME, toolName: 'gamma', topNames, ...over });

describe('keepRuntime on its own', () => {
  it('keeps the file when all is plain (the control case of the refusals below)', async () => {
    const kept = await keep();
    assert.equal(kept.ok, true, kept.reason);
    assert.ok(existsSync(path.join(root, 'bin', 'vc1.dll')));
  });

  it('refuses when the product folder IS the unpacked installer: nothing is outside it', async () => {
    const result = await keep({ root: target });
    assert.equal(result.ok, false);
    assert.match(result.reason, /Stand-in runtime: the product folder is the whole unpacked installer, so there is nothing outside it to keep these files from/);
    assert.equal(existsSync(path.join(target, 'bin', 'vc1.dll')), false);
  });

  it('refuses a link at the folder the files go into, and copies nothing through it', async () => {
    const outside = path.join(dir, 'outside');
    mkdirSync(outside);
    rmSync(path.join(root, 'bin'), { recursive: true });
    symlinkSync(outside, path.join(root, 'bin'), 'junction');
    const result = await keep();
    assert.equal(result.ok, false);
    assert.match(result.reason, /Stand-in runtime: .*bin is a link \(a junction or a symbolic link\): refused, nothing is copied through it/);
    assert.deepEqual(readdirSync(outside), []);
  });

  it('refuses a link at the product folder itself, and at a folder between it and the target folder', async () => {
    const real = path.join(dir, 'real');
    mkdirSync(path.join(real, 'bin'), { recursive: true });
    const linked = path.join(target, 'Linked');
    symlinkSync(real, linked, 'junction');
    const result = await keep({ root: linked });
    assert.equal(result.ok, false);
    assert.match(result.reason, /Linked is a link \(a junction or a symbolic link\): refused/);
    assert.deepEqual(readdirSync(path.join(real, 'bin')), []);
    const deep = await keep({ runtime: { ...RUNTIME, into: 'a/b' } });
    assert.equal(deep.ok, true, 'a folder that does not exist yet is made, inside the product folder');
    assert.ok(existsSync(path.join(root, 'a', 'b', 'vc1.dll')));
  });

  it('shows the names of the image\'s own files without their control characters (they came from a folder somebody else made)', async () => {
    rmSync(path.join(target, 'SystemFolder'), { recursive: true });
    mkdirSync(path.join(target, 'Sys\u009bFolder'));
    writeFileSync(path.join(target, 'Sys\u009bFolder', 'other\u0085.dll'), peBytes({ imports: [] }));
    const result = await keep();
    assert.equal(result.ok, false);
    // eslint-disable-next-line no-control-regex -- the test looks for exactly the control characters the sentence must not carry
    assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(result.reason), JSON.stringify(result.reason));
    assert.match(result.reason, /Sys Folder\/ \(1 file\): other \.dll/);
  });
});
