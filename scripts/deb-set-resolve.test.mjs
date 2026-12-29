// Tests for scripts/deb-set-resolve.mjs: the resolver that turns a list of Ubuntu packages into the pinned parts of a tool set, from the archive's own
// package indexes on snapshot.ubuntu.com. No test touches the network: every index comes through the injected fetcher from the fixtures in
// scripts/test-fixtures/deb-index/ (each one plain and as `.xz`, which is how the archive serves it). The plain ones run everywhere with a stand-in decompressor;
// the `.xz` ones run through the real `xz` wherever the machine has one. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers';
import { describe, it } from 'node:test';
import {
  compareVersions,
  fetchOver,
  findXz,
  indexUrl,
  main,
  parseArgs,
  parsePackages,
  requestProblems,
  resolveParts,
  USAGE,
  xzDecompressor,
} from './deb-set-resolve.mjs';
import { loadManifest, manifestProblems } from './tools-manifest.mjs';

const FIXTURES = path.join(import.meta.dirname, 'test-fixtures', 'deb-index');
const { structuredClone } = globalThis;
const STAMP = '20250101T000000Z';
const sha = (text) => createHash('sha256').update(text).digest('hex');

/** The request of most tests: jammy and its two update suites on the main archive for amd64. */
const request = (over = {}) => ({
  host: 'snapshot.ubuntu.com',
  archive: 'ubuntu',
  stamp: STAMP,
  suites: ['jammy', 'jammy-updates', 'jammy-security'],
  components: ['main', 'universe'],
  arch: 'amd64',
  packages: ['gphoto2'],
  ...over,
});

/** The fixture file an index URL stands for (`.../dists/<suite>/<component>/binary-<arch>/Packages.xz`), as plain text or as the `.xz` bytes. */
function fixtureOf(url, compressed) {
  const match = /\/dists\/([^/]+)\/([^/]+)\/binary-[^/]+\/Packages\.xz$/.exec(url);
  if (match === null) throw new Error(`no fixture for ${url}`);
  return readFileSync(path.join(FIXTURES, match[1], match[2], compressed ? 'Packages.xz' : 'Packages'));
}

/** A fetcher over the fixtures that records what was asked. `compressed` is whether it serves the `.xz` bytes (the real thing) or the plain text (a stand-in). */
function fixtureFetcher({ compressed = false, calls = [] } = {}) {
  return { calls, fetchBytes: (url) => { calls.push(url); return Promise.resolve(fixtureOf(url, compressed)); } };
}

/** What the stand-in decompressor does: the plain fixtures are already text. */
const plain = (buffer) => Promise.resolve(buffer.toString('utf8'));

const ALL = ['fonts-dejavu-core', 'gphoto2', 'libembree3-3', 'libepoch', 'libgphoto2-6', 'libimage-exiftool-perl', 'libtilde', 'perl-base', 'zlib1g'];
const at = (rest) => `https://snapshot.ubuntu.com/ubuntu/${STAMP}/${rest}`;
/** What the fixtures say the highest version of each package is, across the three suites. */
const EXPECTED = [
  { name: 'fonts-dejavu-core', version: '2.37-2build1', file: 'fonts-dejavu-core_2.37-2build1_all.deb', url: at('pool/main/f/fonts-dejavu/fonts-dejavu-core_2.37-2build1_all.deb'), sha256: sha('fonts-dejavu-core 2.37-2build1'), size: 1777 },
  { name: 'gphoto2', version: '2.5.27-1build2', file: 'gphoto2_2.5.27-1build2_amd64.deb', url: at('pool/universe/g/gphoto2/gphoto2_2.5.27-1build2_amd64.deb'), sha256: sha('gphoto2 2.5.27-1build2'), size: 1888 },
  { name: 'libembree3-3', version: '2021.0.0+dfsg-3ubuntu0.22.04.1', file: 'libembree3-3_2021.0.0+dfsg-3ubuntu0.22.04.1_amd64.deb', url: at('pool/universe/e/embree/libembree3-3_2021.0.0%2Bdfsg-3ubuntu0.22.04.1_amd64.deb'), sha256: sha('libembree3-3 2021.0.0+dfsg-3ubuntu0.22.04.1'), size: 2443 },
  { name: 'libepoch', version: '1:0.9-1', file: 'libepoch_0.9-1_amd64.deb', url: at('pool/main/libe/libepoch/libepoch_0.9-1_amd64.deb'), sha256: sha('libepoch 1:0.9-1'), size: 2332 },
  { name: 'libgphoto2-6', version: '2.5.28.1-1', file: 'libgphoto2-6_2.5.28.1-1_amd64.deb', url: at('pool/main/libg/libgphoto2/libgphoto2-6_2.5.28.1-1_amd64.deb'), sha256: sha('libgphoto2-6 2.5.28.1-1'), size: 1111 },
  { name: 'libimage-exiftool-perl', version: '12.40+dfsg-1', file: 'libimage-exiftool-perl_12.40+dfsg-1_all.deb', url: at('pool/universe/e/exiftool/libimage-exiftool-perl_12.40%2Bdfsg-1_all.deb'), sha256: sha('libimage-exiftool-perl 12.40+dfsg-1'), size: 1999 },
  { name: 'libtilde', version: '1.0-1', file: 'libtilde_1.0-1_amd64.deb', url: at('pool/main/libt/libtilde/libtilde_1.0-1_amd64.deb'), sha256: sha('libtilde 1.0-1'), size: 2776 },
  { name: 'perl-base', version: '5.34.0-3ubuntu1.3', file: 'perl-base_5.34.0-3ubuntu1.3_amd64.deb', url: at('pool/main/p/perl/perl-base_5.34.0-3ubuntu1.3_amd64.deb'), sha256: sha('perl-base 5.34.0-3ubuntu1.3'), size: 2110 },
  { name: 'zlib1g', version: '1:1.2.11.dfsg-2ubuntu9.2', file: 'zlib1g_1.2.11.dfsg-2ubuntu9.2_amd64.deb', url: at('pool/main/z/zlib/zlib1g_1.2.11.dfsg-2ubuntu9.2_amd64.deb'), sha256: sha('zlib1g 1:1.2.11.dfsg-2ubuntu9.2'), size: 2221 },
];

describe("dpkg's order of versions", () => {
  /** Each pair is `[lower, higher]`: the order must hold both ways round, and each equals itself. */
  const ORDERED = [
    ['2.0', '1:0.9'],
    ['1.0~rc1', '1.0'],
    ['1.0~~', '1.0~'],
    ['1.0~', '1.0'],
    ['2021.0.0+dfsg-3', '2021.0.0+dfsg-3ubuntu0.22.04.1'],
    ['1.0a', '1.0+'],
    ['1.0', '1.0a'],
    ['1.9', '1.10'],
    ['1.2.3', '1.2.3.1'],
    ['5.34.0-3ubuntu1', '5.34.0-3ubuntu1.3'],
    ['1.0-1', '1.0-2'],
    ['1.0-9', '1.0-10'],
    ['1:1.2.11.dfsg-2ubuntu9', '1:1.2.11.dfsg-2ubuntu9.2'],
    ['0:5.0', '1:1.0'],
    ['1.0-1~bpo1', '1.0-1'],
    ['12.40+dfsg-1', '12.40+dfsg-1build1'],
  ];

  for (const [lower, higher] of ORDERED) {
    it(`puts ${lower} below ${higher}`, () => {
      assert.ok(compareVersions(lower, higher) < 0);
      assert.ok(compareVersions(higher, lower) > 0);
    });
  }

  it('counts leading zeros and a missing epoch or revision as nothing', () => {
    assert.equal(compareVersions('1.01', '1.1'), 0);
    assert.equal(compareVersions('0:1.0', '1.0'), 0);
    assert.equal(compareVersions('1.0', '1.0-0'), 0);
    assert.equal(compareVersions('1.0-1', '1.0-1'), 0);
  });

  it('takes the last hyphen for the revision, and only the first colon for the epoch', () => {
    assert.ok(compareVersions('1.0-1-2', '1.0-1-1') > 0);
    assert.ok(compareVersions('1.0-3', '1.0-1-2') < 0, 'upstream 1.0 is below upstream 1.0-1, whatever the revisions');
  });
});

describe('the index of one suite and component', () => {
  const text = readFileSync(path.join(FIXTURES, 'jammy', 'main', 'Packages'), 'utf8');

  it('reads the records of the packages asked for, with their file, hash and size, and skips the rest', () => {
    const found = parsePackages(text, new Set(['perl-base', 'zlib1g']));
    assert.deepEqual(found.map((r) => [r.name, r.version, r.filename, r.size, r.sha256]), [
      ['perl-base', '5.34.0-3ubuntu1', 'pool/main/p/perl/perl-base_5.34.0-3ubuntu1_amd64.deb', 1222, sha('perl-base 5.34.0-3ubuntu1')],
      ['zlib1g', '1:1.2.11.dfsg-2ubuntu9', 'pool/main/z/zlib/zlib1g_1.2.11.dfsg-2ubuntu9_amd64.deb', 1333, sha('zlib1g 1:1.2.11.dfsg-2ubuntu9')],
    ]);
  });

  it('reads a record past the indented lines of a description, and an index with no records', () => {
    assert.deepEqual(parsePackages(text, new Set(['fonts-dejavu-core'])).map((r) => r.name), ['fonts-dejavu-core']);
    assert.deepEqual(parsePackages('', new Set(['gphoto2'])), []);
  });

  it('reads Windows line endings and more than one blank line between records', () => {
    const crlf = text.replaceAll('\n', '\r\n').replaceAll('\r\n\r\n', '\r\n\r\n\r\n');
    assert.deepEqual(parsePackages(crlf, new Set(['libepoch'])).map((r) => r.version), ['2.0-1']);
  });

  it('keeps a record that lacks a field it needs, so the resolver can name the package it cannot use', () => {
    const [record] = parsePackages('Package: gphoto2\nVersion: 1.0\n', new Set(['gphoto2']));
    assert.equal(record.name, 'gphoto2');
    assert.equal(record.filename, undefined);
  });

  it('says where an index lives: host, archive, stamp, suite, component and architecture', () => {
    assert.equal(indexUrl(request({ archive: 'ubuntu-ports', arch: 'arm64' }), 'jammy-updates', 'universe'), `https://snapshot.ubuntu.com/ubuntu-ports/${STAMP}/dists/jammy-updates/universe/binary-arm64/Packages.xz`);
  });
});

describe('the resolver', () => {
  it('takes each package at its highest version across the suites, with that record\'s url, hash and size, sorted by name', async () => {
    const { fetchBytes } = fixtureFetcher();
    const parts = await resolveParts(request({ packages: ALL.toReversed() }), { fetchBytes, decompress: plain });
    assert.deepEqual(parts, EXPECTED);
  });

  it('gives the parts in the manifest\'s own shape, and nothing else', async () => {
    const { fetchBytes } = fixtureFetcher();
    const [part] = await resolveParts(request(), { fetchBytes, decompress: plain });
    assert.deepEqual(Object.keys(part), ['name', 'version', 'file', 'url', 'sha256', 'size']);
  });

  it('does not let the order of the suites decide: the highest wins whichever suite is listed first', async () => {
    const { fetchBytes } = fixtureFetcher();
    const reversed = await resolveParts(request({ packages: ALL, suites: ['jammy-security', 'jammy-updates', 'jammy'] }), { fetchBytes, decompress: plain });
    const byName = Object.fromEntries(reversed.map((p) => [p.name, p.version]));
    assert.equal(byName['libgphoto2-6'], '2.5.28.1-1', 'the release has 2.5.28.1-1 and the security suite the older 2.5.27-1');
    assert.equal(byName.libepoch, '1:0.9-1', 'an epoch outranks a higher upstream number');
    assert.equal(byName.libtilde, '1.0-1', 'a tilde version is below the plain one');
    assert.equal(byName['libembree3-3'], '2021.0.0+dfsg-3ubuntu0.22.04.1');
  });

  it('keeps the first suite\'s record when a package is listed twice at one version', async () => {
    const { fetchBytes } = fixtureFetcher();
    const updatesFirst = await resolveParts(request({ packages: ['perl-base'] }), { fetchBytes, decompress: plain });
    assert.equal(updatesFirst[0].url, at('pool/main/p/perl/perl-base_5.34.0-3ubuntu1.3_amd64.deb'), 'jammy-updates comes before jammy-security');
    const securityFirst = await resolveParts(request({ packages: ['perl-base'], suites: ['jammy-security', 'jammy-updates'] }), { fetchBytes, decompress: plain });
    assert.equal(securityFirst[0].url, at('pool/main/p/perl-security/perl-base_5.34.0-3ubuntu1.3_amd64.deb'));
    assert.equal(securityFirst[0].size, 2665);
  });

  it('asks for the Packages.xz of every suite and component, once each, and for nothing else', async () => {
    const fetcher = fixtureFetcher();
    await resolveParts(request(), { fetchBytes: fetcher.fetchBytes, decompress: plain });
    const wanted = ['jammy', 'jammy-updates', 'jammy-security'].flatMap((suite) => ['main', 'universe'].map((component) => `https://snapshot.ubuntu.com/ubuntu/${STAMP}/dists/${suite}/${component}/binary-amd64/Packages.xz`));
    assert.deepEqual(fetcher.calls.toSorted((a, b) => a.localeCompare(b)), wanted.toSorted((a, b) => a.localeCompare(b)));
  });

  it('refuses a package no suite lists, naming it, and says all that are missing at once', async () => {
    const { fetchBytes } = fixtureFetcher();
    await assert.rejects(resolveParts(request({ packages: ['gphoto2', 'no-such-package'] }), { fetchBytes, decompress: plain }), /no-such-package is in none of the suites jammy, jammy-updates, jammy-security/);
    await assert.rejects(resolveParts(request({ packages: ['zz-missing', 'gphoto2', 'aa-missing'] }), { fetchBytes, decompress: plain }), /aa-missing, zz-missing/);
  });

  it('does not take a package of another name for the one asked for', async () => {
    const { fetchBytes } = fixtureFetcher();
    await assert.rejects(resolveParts(request({ packages: ['libgphoto2'] }), { fetchBytes, decompress: plain }), /libgphoto2 is in none of the suites/);
  });

  it('refuses a chosen record that has no usable file, hash or size, naming the package and the field', async () => {
    const bad = (record) => ({ fetchBytes: () => Promise.resolve(Buffer.from(record)), decompress: plain });
    const one = request({ suites: ['jammy'], components: ['main'], packages: ['gphoto2'] });
    const good = ['Package: gphoto2', 'Version: 1.0-1', 'Filename: pool/universe/g/gphoto2/gphoto2_1.0-1_amd64.deb', `SHA256: ${'a'.repeat(64)}`, 'Size: 10'];
    assert.equal((await resolveParts(one, bad(good.join('\n')))).length, 1);
    await assert.rejects(resolveParts(one, bad(good.filter((l) => !l.startsWith('Filename')).join('\n'))), /gphoto2: the record has no Filename/);
    await assert.rejects(resolveParts(one, bad(good.map((l) => (l.startsWith('SHA256') ? 'SHA256: ABC' : l)).join('\n'))), /gphoto2: SHA256 is not 64 lower-case hex digits/);
    await assert.rejects(resolveParts(one, bad(good.map((l) => (l.startsWith('Size') ? 'Size: 0' : l)).join('\n'))), /gphoto2: Size is not a positive integer/);
    await assert.rejects(resolveParts(one, bad(good.map((l) => (l.startsWith('Filename') ? 'Filename: ../etc/gphoto2_1.0-1_amd64.deb' : l)).join('\n'))), /gphoto2: Filename .* is not a safe path under pool\//);
    await assert.rejects(resolveParts(one, bad(good.map((l) => (l.startsWith('Filename') ? 'Filename: pool/g/gphoto2/gphoto2_1.0-1_amd64.udeb' : l)).join('\n'))), /gphoto2: Filename .* is not a \.deb/);
  });

  it('names the index it could not fetch', async () => {
    const failing = { fetchBytes: (url) => Promise.reject(new Error(`HTTP 404 for ${url}`)), decompress: plain };
    await assert.rejects(resolveParts(request(), failing), /HTTP 404 for https:\/\/snapshot\.ubuntu\.com\/ubuntu\/20250101T000000Z\/dists\/jammy\/main\/binary-amd64\/Packages\.xz/);
  });

  it('refuses a request that is malformed before it fetches anything', async () => {
    const fetcher = fixtureFetcher();
    const deps = { fetchBytes: fetcher.fetchBytes, decompress: plain };
    const refused = [
      [{ host: 'example.org' }, /host example\.org/],
      [{ host: 'snapshot.debian.org' }, /host snapshot\.debian\.org/],
      [{ archive: 'debian' }, /archive debian/],
      [{ stamp: '2025-01-01' }, /stamp 2025-01-01/],
      [{ stamp: '20250101T000000' }, /stamp 20250101T000000/],
      [{ stamp: '20250101T000000Z/../x' }, /stamp/],
      [{ arch: 'i386' }, /arch i386/],
      [{ suites: [] }, /suites/],
      [{ suites: ['jammy/../x'] }, /suites/],
      [{ components: ['main universe'] }, /components/],
      [{ packages: [] }, /packages/],
      [{ packages: ['Bad_Name'] }, /package Bad_Name/],
      [{ packages: ['../x'] }, /package \.\.\/x/],
    ];
    for (const [over, pattern] of refused) {
      assert.ok(requestProblems(request(over)).length > 0, JSON.stringify(over));
      await assert.rejects(resolveParts(request(over), deps), pattern, JSON.stringify(over)); // NOSONAR S9382: one refusal after the other keeps the failing case in the message
    }
    assert.deepEqual(fetcher.calls, [], 'nothing was fetched');
    assert.deepEqual(requestProblems(request({ archive: 'ubuntu-ports', arch: 'arm64' })), []);
  });

  it('fits the manifest: its parts make a set the manifest accepts, on the Ubuntu host', async () => {
    const { fetchBytes } = fixtureFetcher();
    const parts = await resolveParts(request({ packages: ALL }), { fetchBytes, decompress: plain });
    const manifest = structuredClone(loadManifest());
    const { hugin } = manifest.platforms['linux-x64'].tools;
    // The resolver pins packages and says nothing of what stays from each: a shipped set names the one part that keeps the common licence texts.
    hugin.parts = parts.map((part, i) => (i === 0 ? { ...part, keep: ['usr/share/common-licenses'] } : part));
    assert.deepEqual(manifestProblems(manifest), []);
  });
});

describe('the compressed index, as the archive serves it', () => {
  const xz = findXz(process.platform, process.env);
  const skipWhy = xz === undefined ? 'this machine has no xz program (the system\'s on Linux, Git for Windows\' on Windows)' : false;

  it('reads every `.xz` fixture to the very text of its plain twin, and resolves the same parts from them', { skip: skipWhy }, async () => {
    const decompress = xzDecompressor(xz);
    for (const suite of ['jammy', 'jammy-updates', 'jammy-security']) {
      for (const component of ['main', 'universe']) {
        const compressed = readFileSync(path.join(FIXTURES, suite, component, 'Packages.xz'));
        const twin = readFileSync(path.join(FIXTURES, suite, component, 'Packages'), 'utf8');
        assert.equal(await decompress(compressed), twin, `${suite}/${component}`); // NOSONAR S9382: one index after the other keeps the failing one in the message
      }
    }
    const { fetchBytes } = fixtureFetcher({ compressed: true });
    assert.deepEqual(await resolveParts(request({ packages: ALL }), { fetchBytes, decompress }), EXPECTED);
  });

  it('says what xz said when the bytes are not a compressed index', { skip: skipWhy }, async () => {
    await assert.rejects(xzDecompressor(xz)(Buffer.from('this is not xz data')), /xz failed/);
  });

  /** A stand-in for `spawn`: records how it was called and gives a child that ends as `end` says (`close` with a code and a signal) once its input is closed. */
  const fakeSpawn = (end) => {
    const calls = [];
    const spawnFn = (program, args, options) => {
      calls.push({ program, args, options });
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.stdin.on('finish', () => setImmediate(() => child.emit('close', ...end)));
      return child;
    };
    return { spawnFn, calls };
  };

  it('says "timed out after N s" when xz was ended at the bound, and not "exit null"', async () => {
    const { spawnFn, calls } = fakeSpawn([null, 'SIGTERM']);
    await assert.rejects(xzDecompressor('/usr/bin/xz', 90_000, spawnFn)(Buffer.from('x')), (error) => error.message.startsWith('xz failed (timed out after 90 s)') && !error.message.includes('null'));
    assert.deepEqual([calls[0].program, calls[0].args, calls[0].options.timeout], ['/usr/bin/xz', ['-dc'], 90_000], 'the bound is the one given to the child');
  });

  it('says which signal ended xz when it was not the bound, and its exit status when it ended on its own', async () => {
    await assert.rejects(xzDecompressor('/usr/bin/xz', 90_000, fakeSpawn([null, 'SIGKILL']).spawnFn)(Buffer.from('x')), /xz failed \(ended by SIGKILL\)/);
    await assert.rejects(xzDecompressor('/usr/bin/xz', 90_000, fakeSpawn([1, null]).spawnFn)(Buffer.from('x')), /xz failed \(exit 1\)/);
  });

  it('is found by absolute path: the system folders on Linux, Git for Windows\' folders on Windows, nowhere else', () => {
    const present = (set) => (file) => set.includes(file);
    assert.equal(findXz('linux', {}, present(['/usr/bin/xz', '/bin/xz'])), '/usr/bin/xz');
    assert.equal(findXz('linux', {}, present(['/bin/xz'])), '/bin/xz');
    assert.equal(findXz('linux', {}, present([])), undefined);
    assert.equal(findXz('win32', { ProgramFiles: 'D:\\Programs' }, present(['D:\\Programs\\Git\\mingw64\\bin\\xz.exe'])), 'D:\\Programs\\Git\\mingw64\\bin\\xz.exe');
    assert.equal(findXz('win32', {}, present(['C:\\Program Files\\Git\\usr\\bin\\xz.exe'])), 'C:\\Program Files\\Git\\usr\\bin\\xz.exe');
    assert.equal(findXz('win32', {}, present([])), undefined);
    assert.equal(findXz('darwin', {}, present(['/usr/bin/xz'])), undefined, 'only the two systems the tools are fetched on');
  });
});

describe('the real fetcher, over an injected fetch', () => {
  const reply = (body, over = {}) => ({ ok: true, status: 200, url: 'https://snapshot.ubuntu.com/x', arrayBuffer: () => Promise.resolve(new Uint8Array(body).buffer), ...over });

  it('returns the bytes of an https answer from the snapshot host', async () => {
    const asked = [];
    const fetchBytes = fetchOver((url, options) => { asked.push([url, options.redirect]); return Promise.resolve(reply([1, 2, 3])); });
    assert.deepEqual([...(await fetchBytes('https://snapshot.ubuntu.com/ubuntu/x'))], [1, 2, 3]);
    assert.deepEqual(asked, [['https://snapshot.ubuntu.com/ubuntu/x', 'follow']]);
  });

  it('refuses a URL off the snapshot hosts or not https, an error status, an answer that came from another host, and an answer past the cap', async () => {
    const never = fetchOver(() => { throw new Error('must not be called'); });
    await assert.rejects(never('https://example.org/x'), /example\.org is not a snapshot host/);
    await assert.rejects(never('http://snapshot.ubuntu.com/x'), /not https/);
    await assert.rejects(fetchOver(() => Promise.resolve(reply([], { ok: false, status: 404 })))('https://snapshot.ubuntu.com/x'), /HTTP 404 for https:\/\/snapshot\.ubuntu\.com\/x/);
    await assert.rejects(fetchOver(() => Promise.resolve(reply([1], { url: 'https://example.org/y' })))('https://snapshot.ubuntu.com/x'), /answered from example\.org/);
    await assert.rejects(fetchOver(() => Promise.resolve(reply([1, 2, 3])), { maxBytes: 2 })('https://snapshot.ubuntu.com/x'), /more than 2 bytes/);
  });

  it('turns a network failure into an error that names the URL', async () => {
    await assert.rejects(fetchOver(() => Promise.reject(new Error('socket hang up')))('https://snapshot.ubuntu.com/x'), /https:\/\/snapshot\.ubuntu\.com\/x: socket hang up/);
  });
});

describe('the command line', () => {
  const ARGV = ['--host', 'snapshot.ubuntu.com', '--archive', 'ubuntu-ports', '--stamp', STAMP, '--suites', 'jammy,jammy-updates', '--components', 'main,universe', '--arch', 'arm64', '--packages', 'gphoto2,perl-base'];

  it('reads every option, and splits the lists at the commas', () => {
    assert.deepEqual(parseArgs(ARGV), { request: { host: 'snapshot.ubuntu.com', archive: 'ubuntu-ports', stamp: STAMP, suites: ['jammy', 'jammy-updates'], components: ['main', 'universe'], arch: 'arm64', packages: ['gphoto2', 'perl-base'] } });
    assert.deepEqual(parseArgs([...ARGV, '--xz', '/usr/bin/xz']).xz, '/usr/bin/xz');
  });

  it('refuses an --xz that is not an absolute path: a bare name would be looked up on PATH', () => {
    for (const bad of ['xz', 'xz.exe', './xz', 'bin/xz', '']) assert.match(parseArgs([...ARGV, '--xz', bad]).error, /--xz needs an absolute path/, bad);
    assert.equal(parseArgs([...ARGV, '--xz', path.resolve('xz')]).xz, path.resolve('xz'));
  });

  it('refuses a bare --xz with exit 2 and the usage line, before it fetches anything or starts a program', async () => {
    const { code, err, calls, out } = await run([...ARGV, '--xz', 'xz'], { decompress: undefined });
    assert.equal(code, 2);
    assert.match(err, /--xz needs an absolute path/);
    assert.ok(err.includes(USAGE), 'the usage line is printed');
    assert.deepEqual(calls, []);
    assert.equal(out, '');
  });

  it('refuses a missing option, an unknown one, an option without a value, and one given twice', () => {
    assert.match(parseArgs(ARGV.slice(2)).error, /--host is missing/);
    assert.match(parseArgs([...ARGV, '--mirror', 'x']).error, /unknown option --mirror/);
    assert.match(parseArgs(ARGV.slice(0, -1)).error, /--packages needs a value/);
    assert.match(parseArgs([...ARGV, '--arch', 'amd64']).error, /--arch is given twice/);
    assert.match(parseArgs([...ARGV, 'extra']).error, /unexpected argument extra/);
  });

  /** The io of one run of `main`: what it printed, and what it fetched. */
  const run = (argv, over = {}) => {
    const out = [];
    const err = [];
    const fetcher = fixtureFetcher();
    const io = { out: (t) => out.push(t), err: (t) => err.push(t), fetchBytes: fetcher.fetchBytes, decompress: plain, ...over };
    return main(argv, io).then((code) => ({ code, out: out.join(''), err: err.join(''), calls: fetcher.calls }));
  };

  it('prints the parts as a JSON array the manifest takes as it is, and ends with status 0', async () => {
    const done = await run(['--host', 'snapshot.ubuntu.com', '--archive', 'ubuntu', '--stamp', STAMP, '--suites', 'jammy,jammy-updates,jammy-security', '--components', 'main,universe', '--arch', 'amd64', '--packages', 'gphoto2,perl-base']);
    assert.equal(done.code, 0, done.err);
    assert.deepEqual(JSON.parse(done.out), EXPECTED.filter((p) => ['gphoto2', 'perl-base'].includes(p.name)));
    assert.ok(done.out.endsWith('\n'));
    assert.equal(done.err, '');
  });

  it('ends with status 2 and the usage on a bad command line, and fetches nothing', async () => {
    const done = await run(['--host', 'example.org']);
    assert.equal(done.code, 2);
    assert.match(done.err, /deb-set-resolve: --archive is missing/);
    assert.match(done.err, /usage: node scripts\/deb-set-resolve\.mjs --host snapshot\.ubuntu\.com/);
    assert.equal(done.out, '');
    assert.deepEqual(done.calls, []);
  });

  it('ends with status 2 for a request the resolver refuses, before any fetch', async () => {
    const done = await run(ARGV.map((a) => (a === 'arm64' ? 'riscv64' : a)));
    assert.equal(done.code, 2);
    assert.match(done.err, /arch riscv64/);
    assert.deepEqual(done.calls, []);
  });

  it('ends with status 1 and names the missing package, printing nothing', async () => {
    const done = await run([...ARGV.slice(0, -1), 'gphoto2,not-here']);
    assert.equal(done.code, 1);
    assert.match(done.err, /not-here is in none of the suites jammy, jammy-updates/);
    assert.equal(done.out, '');
  });

  it('says so when it has no xz program and was given no index decompressor', async () => {
    const done = await run(ARGV, { decompress: undefined, platform: 'linux', exists: () => false });
    assert.equal(done.code, 1);
    assert.match(done.err, /needs the system's xz program/);
    assert.deepEqual(done.calls, []);
  });
});
