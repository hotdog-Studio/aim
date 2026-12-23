// Tests for apps/desktop/packager-pins.mjs: the facts about the packager's downloads that more than one file reads. Electron's version and the SHA-256 of each of its zips (Windows x64 and the two
// Linux ones) are checked against the hashes the installed Electron package publishes (its `checksums.json`), and the module is a data module: it imports nothing. Nothing is downloaded.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ELECTRON_CHECKSUMS, ELECTRON_RELEASE_URL, ELECTRON_VERSION, PACKAGER_HOSTS, electronZipName } from '../apps/desktop/packager-pins.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const fromDesktop = createRequire(path.join(ROOT, 'apps', 'desktop', 'package.json'));
const published = JSON.parse(readFileSync(fromDesktop.resolve('electron/checksums.json'), 'utf8'));

describe('Electron\'s version and zips', () => {
  it('is the installed Electron package\'s version, and each zip is named the way the packager names it', () => {
    assert.equal(ELECTRON_VERSION, JSON.parse(readFileSync(fromDesktop.resolve('electron/package.json'), 'utf8')).version);
    assert.equal(electronZipName('win32', 'x64'), 'electron-v45.3.4-win32-x64.zip');
    assert.equal(electronZipName('linux', 'x64'), 'electron-v45.3.4-linux-x64.zip');
    assert.equal(electronZipName('linux', 'arm64'), 'electron-v45.3.4-linux-arm64.zip');
    assert.equal(ELECTRON_RELEASE_URL, 'https://github.com/electron/electron/releases/download/v45.3.4');
  });

  it('pins the zip of Windows x64 and of Linux x64 and arm64, and no other', () => {
    assert.deepEqual(Object.keys(ELECTRON_CHECKSUMS).toSorted(), [electronZipName('linux', 'arm64'), electronZipName('linux', 'x64'), electronZipName('win32', 'x64')].toSorted());
  });

  it('holds, for each zip, the hash the Electron release publishes (the installed package\'s checksums.json)', () => {
    for (const [name, sha256] of Object.entries(ELECTRON_CHECKSUMS)) {
      assert.match(sha256, /^[0-9a-f]{64}$/, name);
      assert.equal(sha256, published[name], name);
    }
  });

  it('holds the two Linux hashes as the Electron release text gives them', () => {
    assert.equal(ELECTRON_CHECKSUMS['electron-v45.3.4-linux-x64.zip'], '696689916f56fc12dd3085527351751ff0845c37eda45df420fc0d7aecc841f3');
    assert.equal(ELECTRON_CHECKSUMS['electron-v45.3.4-linux-arm64.zip'], '619d0431bc7653acb10af4f803538322b8665926daf0938b87e6139ffb004b9d');
    assert.equal(ELECTRON_CHECKSUMS['electron-v45.3.4-win32-x64.zip'], 'b177908b5c48dad990612d7861fc8f03f8c06be0ca3351383a83cc11dd8e9144');
  });
});

describe('the module', () => {
  it('is a data module: it imports nothing and reads nothing, so that a pin changes nothing else', () => {
    const source = readFileSync(path.join(ROOT, 'apps', 'desktop', 'packager-pins.mjs'), 'utf8');
    assert.equal(source.split('\n').some((line) => line.trimStart().startsWith('import ')), false);
    assert.doesNotMatch(source, /\brequire\(|\bprocess\./);
  });

  it('names github.com alone as the host the downloads may come from, and its content hosts for a redirect', () => {
    assert.deepEqual(PACKAGER_HOSTS, { allowed: ['github.com'], redirects: ['github.com', 'githubusercontent.com'] });
  });
});
