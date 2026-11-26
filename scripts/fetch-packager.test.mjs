// Tests for scripts/fetch-packager.mjs (design 6.10, Task 231): the layer of the lane image that puts the packager's Linux archives where `build:desktop` looks for them. A fake
// transport (no connection is made, nothing listens), a made-up list of files with the hashes of made-up bytes, and the real pins compared with the build's own pre-check.
// Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { URL } from 'node:url';
import { ELECTRON_CHECKSUMS, ELECTRON_RELEASE_URL, LINUX_ARCHIVES, PACKAGER_HOSTS, electronZipName } from '../apps/desktop/packager-pins.mjs';
import { packagerCaches } from './build-desktop.mjs';
import { MAX_BYTES, cacheRoots, fetchPackager, packagerFiles, placeOf } from './fetch-packager.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const APP = path.join(ROOT, 'apps', 'desktop');
const sha = (buffer) => createHash('sha256').update(buffer).digest('hex');

let home;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), 'aim-fetch-packager-'));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const BYTES = Buffer.from('stand-in archive bytes '.repeat(50));
/** One made-up file of the electron kind and one of the builder kind, with the hash of BYTES. */
const MADE_UP = () => [
  { label: 'Electron made-up.zip', url: 'https://github.com/electron/electron/releases/download/v0/made-up.zip', root: 'electron', dir: 'ab12', file: 'made-up.zip', sha256: sha(BYTES) },
  { label: '7-Zip made-up.tar.gz', url: 'https://github.com/electron-userland/electron-builder-binaries/releases/download/7zip@0/made-up.tar.gz', root: 'builder', dir: '7zip@0', file: 'made-up.tar.gz', sha256: sha(BYTES) },
];

/** A transport that answers every request from `answer(url)` (`{ statusCode, headers, body }`) and records the URLs it was asked for. */
function transport(answer) {
  const asked = [];
  const request = (url) => {
    asked.push(url.href);
    const { statusCode = 200, headers = {}, body = BYTES } = answer(url, asked.length);
    return Promise.resolve({ statusCode, headers, body: Readable.from([body]) });
  };
  return { asked, request };
}

/** `fetchPackager` over the made-up list in `home`, with the transport and no waiting between retries. */
const run = (request, files = MADE_UP()) => fetchPackager({ files, env: {}, home, deps: { request, sleep: () => Promise.resolve() }, log: () => undefined });
const leftovers = (folder) => (existsSync(folder) ? readdirSync(folder, { recursive: true }).filter((name) => name.endsWith('.part')) : []);

describe('the places', () => {
  it('are the packager\'s own for Linux: XDG_CACHE_HOME or ~/.cache, then electron/<hash of the release folder> and electron-builder/<release>', () => {
    assert.deepEqual(cacheRoots({ env: {}, home: '/home/node' }), { electron: path.join('/home/node', '.cache', 'electron'), builder: path.join('/home/node', '.cache', 'electron-builder') });
    const xdg = path.resolve('/var/xdg');
    assert.deepEqual(cacheRoots({ env: { XDG_CACHE_HOME: xdg }, home: '/home/node' }), { electron: path.join(xdg, 'electron'), builder: path.join(xdg, 'electron-builder') });
    const own = path.resolve('/var/builder-cache');
    assert.equal(cacheRoots({ env: { ELECTRON_BUILDER_CACHE: own }, home: '/home/node' }).builder, own);
    assert.equal(cacheRoots({ env: { XDG_CACHE_HOME: 'relative', ELECTRON_BUILDER_CACHE: ' ' }, home: '/home/node' }).builder, path.join('/home/node', '.cache', 'electron-builder'), 'a blank or relative value counts as unset');
  });

  it('hold, for an x64 machine, Electron\'s zip for x64 and for arm64 and the packager\'s 7-Zip and fpm for x64; for an arm64 machine Electron\'s arm64 zip only; for any other machine nothing', () => {
    const names = (arch) => packagerFiles(arch).map((entry) => `${entry.root}:${entry.file}`);
    assert.deepEqual(names('x64'), [`electron:${electronZipName('linux', 'x64')}`, `electron:${electronZipName('linux', 'arm64')}`, 'builder:7zip-linux-x64.tar.gz', 'builder:fpm-1.17.0-ruby-3.4.3-linux-amd64.7z']);
    assert.deepEqual(names('arm64'), [`electron:${electronZipName('linux', 'arm64')}`]);
    assert.deepEqual(names('ia32'), []);
  });

  it('take the address of each file from the pins: Electron\'s from its release folder, each builder archive from the builder release named for it, and all on the one host the downloader may ask', () => {
    for (const entry of packagerFiles('x64')) {
      const url = new URL(entry.url);
      assert.equal(url.protocol, 'https:');
      assert.ok(PACKAGER_HOSTS.allowed.includes(url.hostname), entry.url);
      assert.equal(url.href.endsWith(`/${entry.file}`), true);
      assert.match(entry.sha256, /^[0-9a-f]{64}$/);
    }
    const zip = packagerFiles('x64')[0];
    assert.equal(zip.url, `${ELECTRON_RELEASE_URL}/${zip.file}`);
    assert.equal(zip.sha256, ELECTRON_CHECKSUMS[zip.file]);
    assert.equal(zip.dir, sha(Buffer.from(ELECTRON_RELEASE_URL)), 'the packager\'s cache folder is the SHA-256 of the release\'s folder address');
    const fpm = packagerFiles('x64').at(-1);
    assert.equal(fpm.url, `https://github.com/electron-userland/electron-builder-binaries/releases/download/fpm@2.1.4/${fpm.file}`);
    assert.equal(fpm.dir, 'fpm@2.1.4');
    assert.deepEqual(PACKAGER_HOSTS, { allowed: ['github.com'], redirects: ['github.com', 'githubusercontent.com'] });
  });

  for (const hostArch of ['x64', 'arm64']) {
    it(`are the very files the build's pre-check asks for on an ${hostArch} machine, at the same places below the cache folders, with the same hashes`, async () => {
      const wanted = new Map();
      // What the pre-check asks for, for every package or unpacked app this machine can make: an x64 machine makes the x64 and the arm64 app and package, an arm64 one only the unpacked arm64 app.
      const targets = hostArch === 'x64' ? [['x64', false], ['x64', true], ['arm64', true]] : [['arm64', false]];
      for (const [arch, full] of targets) {
        const caches = await packagerCaches({ app: APP, target: 'linux', arch, hostArch });
        wanted.set(`electron/${path.basename(path.dirname(caches.electron.file))}/${path.basename(caches.electron.file)}`, caches.electron.sha256);
        if (full) for (const archive of caches.archives) wanted.set(`builder/${archive.release}/${archive.file}`, archive.sha256);
      }
      const fetched = new Map(packagerFiles(hostArch).map((entry) => [`${entry.root}/${entry.dir}/${entry.file}`, entry.sha256]));
      assert.deepEqual([...fetched].toSorted(), [...wanted].toSorted());
    });
  }

  it('are the same list as the pins hold for each host architecture (a bump of a pin is one edit, in apps/desktop/packager-pins.mjs)', () => {
    assert.deepEqual(packagerFiles('x64').filter((entry) => entry.root === 'builder').map((entry) => [entry.dir, entry.file, entry.sha256]), LINUX_ARCHIVES.x64.map((a) => [a.release, a.file, a.sha256]));
  });
});

describe('placing the files', () => {
  it('puts each at the path of its place with exactly the bytes asked for, and leaves nothing beside it', async () => {
    const { asked, request } = transport(() => ({}));
    const placed = await run(request);
    assert.deepEqual(asked, MADE_UP().map((entry) => entry.url));
    const roots = cacheRoots({ env: {}, home });
    for (const entry of MADE_UP()) assert.deepEqual(readFileSync(placeOf(entry, roots)), BYTES);
    assert.deepEqual(placed.map((p) => p.status), ['fetched', 'fetched']);
    assert.deepEqual(leftovers(home), []);
  });

  it('does not fetch a file that is there with its hash again, and fetches only the others', async () => {
    const roots = cacheRoots({ env: {}, home });
    const [first, second] = MADE_UP();
    mkdirSync(path.dirname(placeOf(first, roots)), { recursive: true });
    writeFileSync(placeOf(first, roots), BYTES);
    const { asked, request } = transport(() => ({}));
    const placed = await run(request);
    assert.deepEqual(asked, [second.url]);
    assert.deepEqual(placed.map((p) => p.status), ['present', 'fetched']);
    const again = transport(() => ({}));
    assert.deepEqual((await run(again.request)).map((p) => p.status), ['present', 'present']);
    assert.deepEqual(again.asked, [], 'a second run makes no request at all');
  });

  it('replaces a file that is there with another hash (a half file of an earlier run) instead of trusting it', async () => {
    const roots = cacheRoots({ env: {}, home });
    const [first] = MADE_UP();
    mkdirSync(path.dirname(placeOf(first, roots)), { recursive: true });
    writeFileSync(placeOf(first, roots), 'half');
    const { asked, request } = transport(() => ({}));
    await run(request, [first]);
    assert.equal(asked.length, 1);
    assert.deepEqual(readFileSync(placeOf(first, roots)), BYTES);
  });

  it('refuses a download whose SHA-256 is not the pin, names the file, and leaves nothing: no file, no half file, no empty folder', async () => {
    const { request } = transport(() => ({ body: Buffer.from('not the file') }));
    await assert.rejects(run(request), /fetch-packager: Electron made-up\.zip .*SHA-256 mismatch/);
    const roots = cacheRoots({ env: {}, home });
    assert.equal(existsSync(placeOf(MADE_UP()[0], roots)), false);
    assert.deepEqual(leftovers(home), []);
    assert.deepEqual(readdirSync(path.join(home, '.cache', 'electron')), [], 'the folder made for the file holds nothing');
  });

  it('refuses a redirect to a host that is not named (and asks nobody else), a redirect to http, and a host off the list at the first address', async () => {
    const places = [];
    const evil = transport((url) => (url.hostname === 'github.com' ? { statusCode: 302, headers: { location: 'https://downloads.example.org/x.zip' } } : (places.push(url.href), {})));
    await assert.rejects(run(evil.request, [MADE_UP()[0]]), /refused a redirect to https:\/\/downloads\.example\.org\/x\.zip.*not on the list/);
    assert.deepEqual(places, [], 'the unnamed host was never asked');
    const plain = transport(() => ({ statusCode: 302, headers: { location: 'http://github.com/x.zip' } }));
    await assert.rejects(run(plain.request, [MADE_UP()[0]]), /refused a redirect to http:\/\/github\.com\/x\.zip.*not https/);
    const off = transport(() => ({}));
    await assert.rejects(run(off.request, [{ ...MADE_UP()[0], url: 'https://downloads.example.org/x.zip' }]), /host downloads\.example\.org is not on the list/);
    assert.deepEqual(off.asked, []);
    assert.deepEqual(leftovers(home), []);
  });

  it('follows a redirect to a named host (GitHub sends its release assets to githubusercontent.com)', async () => {
    const { asked, request } = transport((url) => (url.hostname === 'github.com' ? { statusCode: 302, headers: { location: 'https://release-assets.githubusercontent.com/x/y.zip?sig=1' } } : {}));
    await run(request, [MADE_UP()[0]]);
    assert.deepEqual(asked.map((href) => new URL(href).hostname), ['github.com', 'release-assets.githubusercontent.com']);
  });

  it('tries a failure that may pass again (a 503) up to three times in all, and gives up with the file\'s name', async () => {
    const waits = [];
    const { asked, request } = transport(() => ({ statusCode: 503 }));
    await assert.rejects(
      fetchPackager({ files: [MADE_UP()[0]], env: {}, home, deps: { request, sleep: (ms) => (waits.push(ms), Promise.resolve()) }, log: () => undefined }),
      /fetch-packager: Electron made-up\.zip .*HTTP 503.*tried 3 times/,
    );
    assert.equal(asked.length, 3);
    assert.equal(waits.length, 2);
  });

  it('caps what it will take at 256 MB, so a server that does not stop cannot fill the disk', () => {
    assert.equal(MAX_BYTES, 268_435_456);
  });
});

describe('the script', () => {
  const text = readFileSync(path.join(ROOT, 'scripts', 'fetch-packager.mjs'), 'utf8');

  it('reads the pins from apps/desktop/packager-pins.mjs and downloads through the repository\'s own downloader only: no other import, no other way to the network', () => {
    const imports = text.split('\n').map((line) => /^import .* from '([^']+)';$/.exec(line)?.[1]).filter((name) => name !== undefined);
    assert.deepEqual(imports.filter((name) => name.startsWith('.')).toSorted(), ['../apps/desktop/packager-pins.mjs', './tools-download.mjs']);
    const code = text.split('\n').filter((line) => !line.trimStart().startsWith('//')).join('\n');
    assert.ok(!/node:https?|node:net|fetch\(|child_process/.test(code), 'no connection of its own, no program started');
  });

  it('starts nothing when it is only imported', () => {
    assert.match(text, /const isMain = import\.meta\.url === pathToFileURL\(process\.argv\[1\] \?\? ''\)\.href;/);
  });
});
