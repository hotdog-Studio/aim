// The fetch and the build must come to the same verdict on a link (Task 230c, review 1): scripts/tools-unpack.mjs decides which links of a Debian set stay in the tools folder, scripts/tool-links.mjs
// decides which of them stay in the build folder, and the two are written apart (one async over the stage, one sync over an `io`). Each case here is ONE made tree with REAL links, fed to both: the
// unpacker gets it as the folder `dpkg-deb -x` would have written (a fake `run` writes it), the build's rule reads the same folder. They must agree with each other and with the case. Real links need
// a privilege on Windows, so the cases run on Linux (scripts/platform-skips.json); scripts/tool-links.test.mjs proves the build's rule on every machine over a made-up tree.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { findLinks } from './build-app.mjs';
import { toolLinkProblem } from './tool-links.mjs';
import { createSetUnpacker } from './tools-unpack.mjs';

const NOT_LINUX = process.platform !== 'linux' && 'Linux only: real symbolic links need a privilege on Windows (the build rule runs over a made-up tree in tool-links.test.mjs on every machine)';

let work;
beforeEach(() => {
  work = mkdtempSync(path.join(tmpdir(), 'aim-links-parity-'));
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

/** Writes the tree (`files`: names, `links`: name to target) into `folder`. */
function writeTree(folder, { files = [], links = {} }) {
  mkdirSync(folder, { recursive: true });
  for (const name of files) {
    mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    writeFileSync(path.join(folder, name), name);
  }
  for (const [name, target] of Object.entries(links)) {
    mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    symlinkSync(target, path.join(folder, name));
  }
}

/** Whether the fetch lets the tree stay: the set unpacker is given it as the one package's folder, and `add` and `finish` both run. */
async function fetchKeeps(tree) {
  const buffer = Buffer.from('a package');
  const part = { name: 'p', version: '1', file: 'p_1_amd64.deb', sha256: createHash('sha256').update(buffer).digest('hex'), size: buffer.length };
  const run = (_file, args) => {
    writeTree(args.at(-1), tree);
    return Promise.resolve({ status: 0, stdout: '', stderr: '' });
  };
  const tool = { limits: { maxEntries: 1000, maxUnpackedBytes: 10_000_000 }, drop: [], keepCopyright: false };
  const set = createSetUnpacker({ tool, tmp: path.join(work, 'tmp'), stage: path.join(work, 'stage'), tools: { 'dpkg-deb': '/usr/bin/dpkg-deb' }, run });
  try {
    await set.add(part, buffer);
    await set.finish();
    return true;
  } catch {
    return false;
  }
}

/** Whether the build lets every link of the tree stay. */
function buildKeeps(tree) {
  const folder = path.join(work, 'tool');
  writeTree(folder, tree);
  return findLinks(folder).every((link) => toolLinkProblem(folder, link) === undefined);
}

const CASES = [
  ['a library chain (libfoo.so -> libfoo.so.1 -> libfoo.so.1.2.3)', { files: ['usr/lib/libfoo.so.1.2.3'], links: { 'usr/lib/libfoo.so.1': 'libfoo.so.1.2.3', 'usr/lib/libfoo.so': 'libfoo.so.1' } }, true],
  ['a merged /lib (lib -> usr/lib)', { files: ['usr/lib/libx.so'], links: { lib: 'usr/lib' } }, true],
  ['a link up and over to a folder of the set', { files: ['usr/lib/x/libx.so'], links: { 'usr/share/doc/foo': '../../lib/x' } }, true],
  ['a link to a folder through ../..', { files: ['opt/libx.so'], links: { 'usr/lib/foo': '../../opt' } }, true],
  ['a link to nothing (dangling)', { files: ['usr/bin/x'], links: { 'usr/lib/gone': 'missing/target' } }, true],
  ['a link to the top of the set and one to its own folder', { files: ['usr/bin/x'], links: { 'usr/top': '..', 'usr/here': '.' } }, true],
  ['two links that lead to each other', { files: ['usr/bin/x'], links: { a: 'b', b: 'a' } }, true],
  ['an absolute target', { files: ['usr/bin/x'], links: { 'usr/lib/abs': '/usr/lib/libx.so.1' } }, false],
  ['a target with a backslash', { files: ['usr/bin/x'], links: { 'usr/lib/back': '..\\..\\x' } }, false],
  ['a target up past the top', { files: ['usr/bin/x'], links: { 'usr/lib/up': '../../../etc/passwd' } }, false],
  ['two links that each stay inside by their text and together leave (up -> .., esc -> up/..)', { files: ['usr/bin/x'], links: { 'a/up': '..', 'a/esc': 'up/..' } }, false],
  ['a target that leaves through a folder that is a link', { files: ['opt/real/f'], links: { 'usr/alias': '../opt/real', 'usr/lib/x': '../alias/../../../out' } }, false],
  ['a target that leaves as text but would stay by the walk (lnk -> a/b/c, x -> lnk/../..)', { files: ['a/b/c/f'], links: { lnk: 'a/b/c', x: 'lnk/../..' } }, false],
  ['a target that runs through a regular file (dang -> f/x/y)', { files: ['f'], links: { dang: 'f/x/y' } }, false],
];

describe('the fetch and the build keep the same links (Task 230c)', { skip: NOT_LINUX }, () => {
  for (const [title, tree, stays] of CASES) {
    it(`${title}: ${stays ? 'both keep it' : 'both refuse it'}`, async () => {
      assert.equal(await fetchKeeps(tree), stays, 'the fetch (tools-unpack.mjs)');
      assert.equal(buildKeeps(tree), stays, 'the build (tool-links.mjs)');
    });
  }
});
