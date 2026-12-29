// Tests for `corepack pnpm tools:fetch` on a Linux key: every archive kind of the Linux manifest (a tar.gz Node, a tar.xz, a zip, a bz2, a .deb and
// a set of Debian packages) is fetched from a `--from` folder with NO network (the download seam throws if it is called), marked, found "in place" on the next run and
// refused when it differs. The system's tar, dpkg-deb and bzip2 are the fakes of scripts/test-linux-fakes.mjs, so every machine runs all of it; the real programs, on real
// archives, are in scripts/tools-unpack-real.test.mjs. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fakeBz2, fakeDeb, fakeTar, fakeUnpackRun, SYSTEM_TOOLS } from './test-linux-fakes.mjs';
import { makeZip } from './test-zip.mjs';
import { fetchTools, TEMP_SENTINEL, unrunnablePrograms } from './tools-fetch.mjs';
import { setProgramNames } from './tools-set-programs.mjs';
import { archiveIdentity, MARKER, manifestProblems, vendorToolsDir } from './tools-manifest.mjs';

const sha = (buffer) => createHash('sha256').update(buffer).digest('hex');
const sorted = (list) => list.toSorted();

let root;
let from;
let clock;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'aim-fetch-linux-'));
  from = path.join(root, 'downloads');
  mkdirSync(from);
  clock = Date.now();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const own = (provides, fields) => ({
  provides,
  version: '1.0',
  ships: true,
  licence: 'MIT',
  sourceUrl: 'https://example.org/src',
  builtBy: { name: 'the project', thirdParty: false, url: 'https://example.org/build' },
  builtByNote: 'a stand-in for a test',
  readOn: '2026-11-18',
  sources: ['https://example.org/source'],
  limits: { maxEntries: 1000, maxUnpackedBytes: 1_000_000 },
  maxBytes: 1_000_000,
  ...fields,
});

const NODE = fakeTar({ 'node-v1-linux-x64/bin/node': { data: 'NODE', mode: 0o755 }, 'node-v1-linux-x64/LICENSE': { data: 'NODE LICENCE' }, 'node-v1-linux-x64/include/x.h': { data: 'not taken' } });
const FFMPEG = fakeTar({ 'ff/bin/ffmpeg': { data: 'FFMPEG', mode: 0o755 }, 'ff/bin/ffprobe': { data: 'FFPROBE', mode: 0o755 } });
const RCLONE = makeZip([{ name: 'rclone-1/rclone', data: 'RCLONE', unixMode: 0o100755 }, { name: 'rclone-1/README.txt', data: 'readme' }]);
const RESTIC = fakeBz2('RESTIC');
const DNGLAB = fakeDeb({ 'usr/bin/dnglab': { data: 'DNGLAB', mode: 0o755 }, 'usr/share/doc/dnglab/copyright': 'c' });
/** The package every set takes the common licence texts from: only its `usr/share/common-licenses` (and its copyright file) stays, the rest of it is left out. */
const BASE_FILES = fakeDeb({ 'usr/share/common-licenses/GPL-3': 'THE GPL-3', 'usr/share/common-licenses/Apache-2.0': 'THE APACHE-2.0', 'etc/issue': 'Ubuntu', 'etc/os-release': 'NAME=Ubuntu', 'usr/share/base-files/motd': 'motd', 'usr/share/doc/base-files/copyright': 'BASE COPYRIGHT' });
const PART_BYTES = {
  'hugin-tools': fakeDeb({ 'usr/bin/pto_gen': { data: 'PTO', mode: 0o755 }, 'usr/bin/nona': { data: 'NONA', mode: 0o755 }, 'usr/bin/pto_var': { data: 'VAR', mode: 0o755 }, 'usr/lib/x86_64-linux-gnu/libhugin.so.1': 'LIBHUGIN', 'usr/share/doc/hugin-tools/copyright': 'COPY\nOn Debian systems the full text is in /usr/share/common-licenses/GPL-3.\n', 'usr/share/man/man1/pto_gen.1.gz': 'MAN' }),
  libaec0: fakeDeb({ 'usr/lib/x86_64-linux-gnu/libaec.so.0': 'LIBAEC', 'usr/share/doc/libaec0/copyright': 'COPY2' }),
  libgomp1: fakeDeb({ 'usr/lib/x86_64-linux-gnu/libgomp.so.1': 'LIBGOMP' }),
  'base-files': BASE_FILES,
};

/** The licence text of the bz2 tool, which it downloads (from the `--from` folder here, as `restic-LICENSE`). */
const RESTIC_TEXT = Buffer.from('RESTIC LICENCE\n');
const STAND_IN_TEXT = { url: 'https://example.org/restic-LICENSE', sha256: sha(RESTIC_TEXT), size: RESTIC_TEXT.length, to: 'LICENSE', readOn: '2026-12-29' };

/** The Debian part of a made-up set. */
const partOf = (name, bytes) => ({
  name,
  version: '1.0-1',
  file: `${name}_1.0-1_amd64.deb`,
  url: `https://snapshot.debian.org/archive/debian/20230101T000000Z/pool/main/${name[0]}/${name}/${name}_1.0-1_amd64.deb`,
  sha256: sha(bytes),
  size: bytes.length,
});

/** The files the manifest names, written to the `--from` folder. */
function writeDownloads(extra = {}) {
  const files = { 'node-v1-linux-x64.tar.gz': NODE, 'ffmpeg-1.tar.xz': FFMPEG, 'rclone-1.zip': RCLONE, 'restic_1_linux_amd64.bz2': RESTIC, 'dnglab_1_amd64.deb': DNGLAB, 'restic-LICENSE': RESTIC_TEXT, ...extra };
  for (const [name, bytes] of Object.entries(PART_BYTES)) files[`${name}_1.0-1_amd64.deb`] = bytes;
  for (const [name, bytes] of Object.entries(files)) writeFileSync(path.join(from, name), bytes);
}

/** A linux-x64 manifest of one tool of each kind, over the fixtures. */
function manifestFor({ hugin = {} } = {}) {
  const archive = (kind, file, bytes, fields) => own(fields.provides, { kind, url: `https://example.org/${file}`, file, sha256: sha(bytes), size: bytes.length, ...fields.rest });
  const parts = Object.entries(PART_BYTES).map(([name, bytes]) => (name === 'base-files' ? { ...partOf(name, bytes), keep: ['usr/share/common-licenses'] } : partOf(name, bytes)));
  return {
    schema: 1,
    allowedHosts: ['example.org', 'nodejs.org', 'snapshot.debian.org'],
    redirectHosts: ['example.org', 'snapshot.debian.org'],
    platforms: {
      'linux-x64': {
        node: { ...archive('tar.gz', 'node-v1-linux-x64.tar.gz', NODE, { provides: ['node'], rest: { files: [{ from: 'node-v1-linux-x64/bin/node', to: 'bin/node' }, { from: 'node-v1-linux-x64/LICENSE', to: 'LICENSE' }] } }), url: 'https://nodejs.org/dist/v1/node-v1-linux-x64.tar.gz', ships: undefined },
        tools: {
          ffmpeg: archive('tar.xz', 'ffmpeg-1.tar.xz', FFMPEG, { provides: ['ffmpeg', 'ffprobe'], rest: { files: [{ from: 'ff/bin/ffmpeg', to: 'bin/ffmpeg' }, { from: 'ff/bin/ffprobe', to: 'bin/ffprobe' }], licenceFiles: [{ kept: 'bin/ffmpeg' }] } }),
          rclone: archive('zip', 'rclone-1.zip', RCLONE, { provides: ['rclone'], rest: { files: [{ from: 'rclone-1/rclone', to: 'rclone' }], licenceFiles: [{ kept: 'rclone' }] } }),
          restic: archive('bz2', 'restic_1_linux_amd64.bz2', RESTIC, { provides: ['restic'], rest: { output: 'restic', licenceFiles: [STAND_IN_TEXT] } }),
          dnglab: archive('deb', 'dnglab_1_amd64.deb', DNGLAB, { provides: ['dnglab'], rest: { files: [{ from: 'usr/bin/dnglab', to: 'dnglab' }], licenceFiles: [{ kept: 'dnglab' }] } }),
          hugin: own(['pto_gen'], {
            kind: 'deb-set',
            alsoChecks: ['nona'],
            parts,
            run: { libraryPath: ['usr/lib/x86_64-linux-gnu', 'lib/x86_64-linux-gnu', 'usr/lib/hugin'], path: ['usr/bin'] },
            drop: ['usr/share/doc', 'usr/share/man', 'usr/share/locale'],
            keepCopyright: true,
            ...hugin,
          }),
        },
      },
    },
  };
}

/** The deps of a run on Linux: the fake programs, a download that must never happen, the clock, no waiting, and the lines the command prints. */
function depsFor(manifest, { systemTools = SYSTEM_TOOLS, download, unpack = fakeUnpackRun() } = {}) {
  const lines = [];
  const progress = [];
  const deps = {
    manifest,
    download: download ?? (() => Promise.reject(new Error('the network was used'))),
    run: unpack.run,
    systemTools,
    now: () => clock,
    sleep: () => Promise.resolve(),
    identityOf: (pid) => Promise.resolve(pid === process.pid ? 'self' : undefined),
    env: {},
    log: (line) => lines.push(line),
    progress: (line) => progress.push(line),
  };
  return { deps, lines, progress, unpack };
}

const options = (over = {}) => ({ root, platform: 'linux', arch: 'x64', from, ...over });
const platformDir = () => vendorToolsDir(root, 'linux-x64');
const marker = (name) => JSON.parse(readFileSync(path.join(platformDir(), name, MARKER), 'utf8'));
const statuses = (done) => Object.fromEntries(done.results.map((r) => [r.name, r.status]));
const folderNames = (dir) => sorted(readdirSync(dir, { recursive: true }).map((n) => n.replaceAll('\\', '/')));

describe('tools:fetch for a Linux key, from a folder of downloads, with no network', () => {
  it('fetches every kind: a tar.gz Node, a tar.xz, a zip, a bz2, a .deb and a set of Debian packages, each in a folder of its own with a marker', async () => {
    writeDownloads();
    const { deps, lines } = depsFor(manifestFor());
    const done = await fetchTools(options(), deps);
    assert.equal(done.exitCode, 0, lines.join('\n'));
    assert.deepEqual(statuses(done), { ffmpeg: 'fetched', rclone: 'fetched', restic: 'fetched', dnglab: 'fetched', node: 'fetched', hugin: 'fetched' });
    assert.equal(readFileSync(path.join(platformDir(), 'node', 'bin', 'node'), 'utf8'), 'NODE');
    assert.deepEqual(folderNames(path.join(platformDir(), 'node')), ['.aim-tool.json', 'LICENSE', 'bin', 'bin/node']);
    assert.deepEqual(folderNames(path.join(platformDir(), 'ffmpeg')), ['.aim-tool.json', 'bin', 'bin/ffmpeg', 'bin/ffprobe']);
    assert.deepEqual(folderNames(path.join(platformDir(), 'restic')), ['.aim-tool.json', 'LICENSE', 'restic']);
    assert.deepEqual(folderNames(path.join(platformDir(), 'dnglab')), ['.aim-tool.json', 'dnglab']);
    assert.equal(readFileSync(path.join(platformDir(), 'rclone', 'rclone'), 'utf8'), 'RCLONE');
    assert.equal(existsSync(path.join(platformDir(), 'hugin', 'usr', 'bin', 'pto_gen')), true, 'Debian\'s layout is kept');
    assert.equal(existsSync(path.join(platformDir(), 'hugin', 'usr', 'share', 'man')), false, 'man is dropped');
    assert.equal(readFileSync(path.join(platformDir(), 'hugin', 'usr', 'share', 'doc', 'libaec0', 'copyright'), 'utf8'), 'COPY2', 'a package\'s own copyright file stays');
    assert.equal(readdirSync(platformDir()).filter((n) => n.startsWith('.tmp-')).length, 0, 'no temporary folder is left');
  });

  it('writes the marker of a single archive as it always did, and the marker of a set with its identity, parts and run settings', async () => {
    writeDownloads();
    const manifest = manifestFor();
    await fetchTools(options(), depsFor(manifest).deps);
    const ffmpeg = marker('ffmpeg');
    assert.deepEqual(Object.keys(ffmpeg), ['schema', 'tool', 'version', 'kind', 'sha256', 'sourceUrl', 'archiveBytes', 'fetchedAt', 'files', 'licenceFiles']);
    assert.deepEqual(ffmpeg.licenceFiles, [{ path: 'bin/ffmpeg', sha256: sha('FFMPEG') }]);
    assert.equal(ffmpeg.sha256, sha(FFMPEG));
    assert.deepEqual(ffmpeg.files.map((f) => f.to), ['bin/ffmpeg', 'bin/ffprobe']);
    const hugin = marker('hugin');
    assert.deepEqual(Object.keys(hugin), ['schema', 'tool', 'version', 'kind', 'sha256', 'archiveBytes', 'fetchedAt', 'files', 'parts', 'run', 'programNames', 'danglingLinks']);
    assert.equal(hugin.kind, 'deb-set');
    assert.equal(hugin.sha256, archiveIdentity(manifest.platforms['linux-x64'].tools.hugin), 'the identity is a hash over the sorted part hashes');
    assert.equal(hugin.sourceUrl, undefined, 'a set has no URL of its own');
    assert.deepEqual(hugin.run, { libraryPath: ['usr/lib/x86_64-linux-gnu', 'lib/x86_64-linux-gnu', 'usr/lib/hugin'], path: ['usr/bin'] });
    assert.deepEqual(hugin.parts.map((p) => [p.name, p.copyright]), [['hugin-tools', true], ['libaec0', true], ['libgomp1', false], ['base-files', true]], 'a package with no copyright file of its own is said so');
    assert.deepEqual(hugin.parts.map((p) => p.sha256), manifest.platforms['linux-x64'].tools.hugin.parts.map((p) => p.sha256));
    assert.equal(hugin.archiveBytes, Object.values(PART_BYTES).reduce((sum, bytes) => sum + bytes.length, 0));
    assert.equal(hugin.files[0].to, '.');
    assert.equal(hugin.danglingLinks, 0, 'no link of this set leads to nothing');
  });

  it('writes the environment entries of a set into its marker as they stand, the placeholder for the tool\'s folder unexpanded (the worker expands it)', async () => {
    writeDownloads();
    const dir = ['$', '{dir}'].join('');
    const run = { libraryPath: ['usr/lib/x86_64-linux-gnu'], path: ['usr/bin'], env: { LANG: 'C', PERL5LIB: `${dir}/usr/share/perl5:${dir}/usr/lib/x86_64-linux-gnu/perl5/5.34` } };
    const manifest = manifestFor({ hugin: { run } });
    assert.deepEqual(manifestProblems(manifest), []);
    const done = await fetchTools(options({ only: ['hugin'] }), depsFor(manifest).deps);
    assert.equal(done.exitCode, 0);
    assert.deepEqual(marker('hugin').run, run);
    assert.equal(marker('hugin').run.env.PERL5LIB.startsWith(`${dir}/`), true);
  });

  it('says it is in place on the next run (a set by its identity and every part\'s hash) and unpacks nothing then', async () => {
    writeDownloads();
    const manifest = manifestFor();
    await fetchTools(options(), depsFor(manifest).deps);
    const second = depsFor(manifest);
    const done = await fetchTools(options(), second.deps);
    assert.equal(done.exitCode, 0);
    assert.deepEqual(Object.values(statuses(done)), ['skipped', 'skipped', 'skipped', 'skipped', 'skipped', 'skipped']);
    assert.equal(second.unpack.calls.length, 0, 'no program was started');
  });

  it('refuses a set whose marker has another identity, another part hash or a missing program, and leaves the folder alone', async () => {
    writeDownloads();
    const manifest = manifestFor();
    await fetchTools(options({ only: ['hugin'] }), depsFor(manifest).deps);
    const markerFile = path.join(platformDir(), 'hugin', MARKER);
    const original = readFileSync(markerFile, 'utf8');
    const trial = async (change) => {
      const data = JSON.parse(original);
      change(data);
      writeFileSync(markerFile, JSON.stringify(data));
      const run = depsFor(manifest);
      const done = await fetchTools(options({ only: ['hugin'] }), run.deps);
      return { done, run };
    };
    for (const [what, change] of [['the identity', (m) => (m.sha256 = '0'.repeat(64))], ['a part\'s hash', (m) => (m.parts[1].sha256 = '1'.repeat(64))], ['a part', (m) => m.parts.pop()]]) {
      const { done, run } = await trial(change); // NOSONAR S9382: each trial changes the one marker file and reads the answer, one after the other
      assert.equal(done.exitCode, 1, what);
      assert.equal(done.results[0].status, 'refused', what);
      assert.equal(run.unpack.calls.length, 0, what);
    }
    writeFileSync(markerFile, original);
    rmSync(path.join(platformDir(), 'hugin', 'usr', 'bin', 'pto_gen'));
    const missing = await fetchTools(options({ only: ['hugin'] }), depsFor(manifest).deps);
    assert.equal(missing.results[0].status, 'refused');
    assert.match(missing.results[0].message, /lacks pto_gen although its marker says it is complete/);
  });

  it('refuses a set whose manifest names other parts than the folder holds (a bumped package changes the identity)', async () => {
    writeDownloads();
    await fetchTools(options({ only: ['hugin'] }), depsFor(manifestFor()).deps);
    const bumped = manifestFor();
    const { parts } = bumped.platforms['linux-x64'].tools.hugin;
    const replacement = fakeDeb({ 'usr/lib/x86_64-linux-gnu/libaec.so.0': 'NEWER', 'usr/share/doc/libaec0/copyright': 'COPY3' });
    parts[1] = { ...parts[1], sha256: sha(replacement), size: replacement.length };
    const done = await fetchTools(options({ only: ['hugin'] }), depsFor(bumped).deps);
    assert.equal(done.results[0].status, 'refused');
    assert.match(done.results[0].message, /is there and holds hugin 1\.0 .* not hugin 1\.0/);
  });

  it('refuses a part file whose hash is not the manifest\'s, names the file, and leaves nothing in place or behind', async () => {
    writeDownloads();
    writeFileSync(path.join(from, 'libaec0_1.0-1_amd64.deb'), Buffer.from(PART_BYTES.libaec0.toString().replace('LIBAEC', 'LIBAEX')));
    const { deps } = depsFor(manifestFor());
    const done = await fetchTools(options({ only: ['hugin'] }), deps);
    assert.equal(done.exitCode, 1);
    assert.equal(done.results[0].status, 'failed');
    assert.match(done.results[0].message, /SHA-256 mismatch/);
    assert.equal(existsSync(path.join(platformDir(), 'hugin')), false);
    assert.equal(readdirSync(platformDir()).filter((n) => n.startsWith('.tmp-')).length, 0);
    assert.equal(existsSync(path.join(from, 'libaec0_1.0-1_amd64.deb')), true, 'a file given with --from is never deleted');
  });

  it('says which file is missing from the --from folder, by the exact name the manifest wants', async () => {
    writeDownloads();
    rmSync(path.join(from, 'libgomp1_1.0-1_amd64.deb'));
    const done = await fetchTools(options({ only: ['hugin'] }), depsFor(manifestFor()).deps);
    assert.equal(done.results[0].status, 'failed');
    assert.match(done.results[0].message, /libgomp1_1\.0-1_amd64\.deb is not in .*downloads/);
  });

  it('keeps every file of --from and removes none after a set is merged', async () => {
    writeDownloads();
    await fetchTools(options({ only: ['hugin'] }), depsFor(manifestFor()).deps);
    assert.deepEqual(readdirSync(from).filter((n) => n.endsWith('.deb')).length, 5);
  });

  it('fails the program that is not there, with the package to install, before anything is downloaded or created', async () => {
    writeDownloads();
    const withoutXz = { ...SYSTEM_TOOLS };
    delete withoutXz.xz;
    const run = depsFor(manifestFor(), { systemTools: withoutXz });
    const done = await fetchTools(options(), run.deps);
    assert.equal(done.exitCode, 1);
    assert.equal(statuses(done).ffmpeg, 'failed');
    assert.match(done.results.find((r) => r.name === 'ffmpeg').message, /xz.*Debian package xz-utils.*install it in the image/s);
    assert.equal(existsSync(path.join(platformDir(), 'ffmpeg')), false);
    assert.equal(statuses(done).hugin, 'fetched', 'the others are fetched all the same');
    const none = await fetchTools(options({ only: ['hugin', 'restic'], to: path.join(root, 'elsewhere') }), depsFor(manifestFor(), { systemTools: {} }).deps);
    assert.deepEqual(Object.values(statuses(none)), ['failed', 'failed']);
  });

  it('refuses a set whose packages do not make the programs the manifest provides (the manifest and the packages disagree)', async () => {
    writeDownloads();
    const manifest = manifestFor({ hugin: { provides: ['pto_gen', 'cpfind'] } });
    const done = await fetchTools(options({ only: ['hugin'] }), depsFor(manifest).deps);
    assert.equal(done.results[0].status, 'failed');
    assert.match(done.results[0].message, /cpfind is not among the files/);
    assert.equal(existsSync(path.join(platformDir(), 'hugin')), false);
  });

  it('takes each part from the network one at a time when there is no --from (the seam sees the part URL, its cap and its size), and does not keep what it downloaded', async () => {
    const manifest = manifestFor();
    const seen = [];
    const download = ({ url, dest, maxBytes, expectedSize, allowedHosts }) => {
      seen.push({ url, maxBytes, expectedSize, allowedHosts });
      const name = decodeURIComponent(url.split('/').at(-1));
      writeFileSync(dest, Buffer.from(readFileSync(path.join(root, 'served', name))), { flag: 'wx' });
      return Promise.resolve({ bytes: 0, finalUrl: url });
    };
    mkdirSync(path.join(root, 'served'));
    for (const [name, bytes] of Object.entries(PART_BYTES)) writeFileSync(path.join(root, 'served', `${name}_1.0-1_amd64.deb`), bytes);
    const { deps } = depsFor(manifest, { download });
    const done = await fetchTools({ ...options({ only: ['hugin'] }), from: undefined }, deps);
    assert.equal(done.exitCode, 0);
    assert.deepEqual(seen.map((s) => s.url), manifest.platforms['linux-x64'].tools.hugin.parts.map((p) => p.url));
    assert.ok(seen.every((s) => s.maxBytes === manifest.platforms['linux-x64'].tools.hugin.maxBytes && s.allowedHosts.includes('snapshot.debian.org')));
    assert.deepEqual(seen.map((s) => s.expectedSize), manifest.platforms['linux-x64'].tools.hugin.parts.map((p) => p.size));
    assert.equal(readdirSync(platformDir()).filter((n) => n.startsWith('.tmp-')).length, 0);
  });

  it('a set whose third package fails twice on the network and passes the third time keeps the packages already merged: each package is tried again, the earlier ones are not fetched again', async () => {
    const manifest = manifestFor();
    const { parts } = manifest.platforms['linux-x64'].tools.hugin;
    const seen = [];
    let failures = 2;
    const download = ({ url, dest }) => {
      seen.push(url);
      if (url === parts[2].url && failures > 0) {
        failures -= 1;
        return Promise.reject(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
      }
      const name = decodeURIComponent(url.split('/').at(-1));
      writeFileSync(dest, readFileSync(path.join(root, 'served', name)), { flag: 'wx' });
      return Promise.resolve({ bytes: 0, finalUrl: url });
    };
    mkdirSync(path.join(root, 'served'));
    for (const [name, bytes] of Object.entries(PART_BYTES)) writeFileSync(path.join(root, 'served', `${name}_1.0-1_amd64.deb`), bytes);
    const { deps, progress, unpack } = depsFor(manifest, { download });
    const slept = [];
    deps.sleep = (ms) => Promise.resolve(slept.push(ms));
    const done = await fetchTools({ ...options({ only: ['hugin'] }), from: undefined }, deps);
    assert.equal(done.exitCode, 0, JSON.stringify(done.results));
    assert.deepEqual(seen, [parts[0].url, parts[1].url, parts[2].url, parts[2].url, parts[2].url, parts[3].url], 'parts 1 and 2 once each, part 3 three times, then part 4');
    assert.deepEqual(slept, [5000, 20_000]);
    assert.equal(progress.filter((l) => /libgomp1_1\.0-1_amd64\.deb: attempt \d of 3 failed \(read ECONNRESET\)/.test(l)).length, 2);
    assert.equal(unpack.calls.length, 4, 'each package was unpacked once');
    assert.equal(marker('hugin').parts.length, 4);
    assert.equal(existsSync(path.join(platformDir(), 'hugin', 'usr', 'lib', 'x86_64-linux-gnu', 'libaec.so.0')), true, 'a package merged before the failures is in the folder');
  });

  it('a set whose package keeps failing on the network fails after three tries with the attempts said, and leaves nothing in place', async () => {
    const manifest = manifestFor();
    const seen = [];
    const download = ({ url }) => {
      seen.push(url);
      return Promise.reject(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
    };
    const { deps } = depsFor(manifest, { download });
    const done = await fetchTools({ ...options({ only: ['hugin'] }), from: undefined }, deps);
    assert.equal(done.exitCode, 1);
    assert.match(done.results[0].message, /read ECONNRESET \(tried 3 times\)/);
    assert.equal(seen.length, 3);
    assert.equal(existsSync(path.join(platformDir(), 'hugin')), false);
    assert.equal(readdirSync(platformDir()).filter((n) => n.startsWith('.tmp-')).length, 0);
  });

  it('says in one line which names the set\'s program folders hold, and records them in the marker (the first real fetch shows what Hugin\'s usr/bin holds)', async () => {
    writeDownloads();
    const { deps, progress } = depsFor(manifestFor());
    const done = await fetchTools(options({ only: ['hugin'] }), deps);
    assert.equal(done.exitCode, 0, JSON.stringify(done.results));
    assert.deepEqual(marker('hugin').programNames, ['nona', 'pto_gen', 'pto_var']);
    const lines = progress.filter((l) => l.includes('program folder'));
    assert.deepEqual(lines, ['  hugin: the program folder usr/bin holds 3 names: nona, pto_gen, pto_var']);
  });

  it('refuses a set whose program folder holds the name of a program another tool of the key provides (the resolver searches that folder before PATH for any name), and puts nothing in place', async () => {
    writeDownloads();
    const manifest = manifestFor();
    const extra = fakeDeb({ 'usr/bin/ffmpeg': { data: 'NOT-FFMPEG', mode: 0o755 } });
    const { parts } = manifest.platforms['linux-x64'].tools.hugin;
    parts[2] = { ...partOf('libgomp1', extra) };
    writeFileSync(path.join(from, parts[2].file), extra);
    const { deps, progress } = depsFor(manifest);
    const done = await fetchTools(options({ only: ['hugin'] }), deps);
    assert.equal(done.exitCode, 1);
    assert.equal(done.results[0].status, 'failed');
    assert.match(done.results[0].message, /the program folder usr\/bin of hugin holds ffmpeg, the name of a program of the tool ffmpeg: refused/);
    assert.equal(existsSync(path.join(platformDir(), 'hugin')), false);
    assert.equal(readdirSync(platformDir()).filter((n) => n.startsWith('.tmp-')).length, 0);
    assert.ok(progress.some((l) => /the program folder usr\/bin holds 4 names: .*ffmpeg/.test(l)), 'the names are said even when the set is refused');
  });

  it('refuses a set whose program folder holds the name of a program of Node, or one the worker asks the system for (mount, lsblk, udisksctl ...)', async () => {
    for (const [name, pattern] of [['node', /the name of a program of the tool node: refused/], ['mount', /the name of a system program the worker asks for by name: refused/], ['udisksctl', /system program/]]) {
      const manifest = manifestFor();
      const extra = fakeDeb({ [`usr/bin/${name}`]: { data: 'X', mode: 0o755 } });
      manifest.platforms['linux-x64'].tools.hugin.parts[2] = partOf('libgomp1', extra);
      writeDownloads();
      writeFileSync(path.join(from, 'libgomp1_1.0-1_amd64.deb'), extra);
      const done = await fetchTools(options({ only: ['hugin'] }), depsFor(manifest).deps); // NOSONAR S9382: one name after the other over the one folder
      assert.equal(done.results[0].status, 'failed', name);
      assert.match(done.results[0].message, pattern, name);
    }
  });

  it('reads every folder the resolver searches for the tool (its own folder and its bin as well as run.path), and counts only files and links as names', async () => {
    const trial = async (files, links = {}) => {
      const manifest = manifestFor();
      const extra = fakeDeb(files, links);
      manifest.platforms['linux-x64'].tools.hugin.parts[2] = partOf('libgomp1', extra);
      writeDownloads();
      writeFileSync(path.join(from, 'libgomp1_1.0-1_amd64.deb'), extra);
      return fetchTools(options({ only: ['hugin'] }), depsFor(manifest).deps);
    };
    const inBin = await trial({ 'bin/ffmpeg': { data: 'X', mode: 0o755 } });
    assert.equal(inBin.results[0].status, 'failed');
    assert.match(inBin.results[0].message, /the program folder bin of hugin holds ffmpeg, the name of a program of the tool ffmpeg: refused/);
    const atTop = await trial({ restic: { data: 'X', mode: 0o755 } });
    assert.match(atTop.results[0].message, /the program folder \. of hugin holds restic/);
    const aFolder = await trial({ 'usr/bin/mount/inner': { data: 'X', mode: 0o755 }, 'usr/bin/ffmpeg/inner': { data: 'X', mode: 0o755 } });
    assert.equal(aFolder.results[0].status, 'fetched', 'a sub-folder named like a program is not a program');
    assert.deepEqual(marker('hugin').programNames, ['nona', 'pto_gen', 'pto_var']);
  });

  it('counts a file as a name and a folder as none, and a link as what it points at (a junction stands for a link on every machine)', async () => {
    const stage = path.join(root, 'names');
    mkdirSync(path.join(stage, 'usr', 'bin', 'a-folder'), { recursive: true });
    mkdirSync(path.join(stage, 'usr', 'sbin'));
    mkdirSync(path.join(root, 'outside'));
    writeFileSync(path.join(stage, 'usr', 'bin', 'a-file'), 'x');
    // links of a merged /usr: a folder inside the tool's folder is not a program, however the link is spelled (one link, a link to a link, a link to the tool's own folder)
    symlinkSync(path.join(stage, 'usr', 'sbin'), path.join(stage, 'usr', 'bin', 'to-a-folder'), 'junction');
    symlinkSync(path.join(stage, 'usr', 'bin', 'to-a-folder'), path.join(stage, 'usr', 'bin', 'to-a-link-to-a-folder'), 'junction');
    symlinkSync(stage, path.join(stage, 'usr', 'bin', 'to-the-tool'), 'junction');
    // a link that leaves the tool's folder is not followed, and one that cannot be read is not judged a folder: both stay names
    symlinkSync(path.join(root, 'outside'), path.join(stage, 'usr', 'bin', 'to-outside'), 'junction');
    symlinkSync(path.join(root, 'nothing-here'), path.join(stage, 'usr', 'bin', 'to-nothing'), 'junction');
    assert.deepEqual(await setProgramNames(stage, ['usr/bin', 'bin', '.']), [['usr/bin', ['a-file', 'to-nothing', 'to-outside']], ['bin', []], ['.', []]]);
    assert.deepEqual(await setProgramNames(path.join(root, 'not-there'), ['usr/bin']), [['usr/bin', []]], 'a tool folder that is not there holds no names');
  });

  it('refuses the names the lane\'s suites ask for that are not in the worker\'s table (heif-enc, ascmhl, ascmhl-debug) as it refuses the system\'s', async () => {
    for (const name of ['heif-enc', 'ascmhl', 'ascmhl-debug']) {
      const manifest = manifestFor();
      const extra = fakeDeb({ [`usr/bin/${name}`]: { data: 'X', mode: 0o755 } });
      manifest.platforms['linux-x64'].tools.hugin.parts[2] = partOf('libgomp1', extra);
      writeDownloads();
      writeFileSync(path.join(from, 'libgomp1_1.0-1_amd64.deb'), extra);
      const done = await fetchTools(options({ only: ['hugin'] }), depsFor(manifest).deps); // NOSONAR S9382: one name after the other over the one folder
      assert.equal(done.results[0].status, 'failed', name);
      assert.match(done.results[0].message, /the name of a program the lane's suites ask for by name: refused/, name);
    }
  });

  it('allows a set the names of its own programs and of what it checks (pto_gen, nona) and any name that is no tool\'s and no system program\'s', async () => {
    writeDownloads();
    const done = await fetchTools(options({ only: ['hugin'] }), depsFor(manifestFor()).deps);
    assert.equal(done.results[0].status, 'fetched');
  });

  it('refuses a program with no execute bit on every machine: the refusal asks a seam for the bit, and Windows is never asked', async () => {
    writeDownloads();
    const asked = [];
    const { deps } = depsFor(manifestFor());
    deps.access = (file) => {
      asked.push(path.basename(file));
      if (path.basename(file) === 'pto_gen') throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    };
    const done = await fetchTools(options({ only: ['hugin'] }), deps);
    assert.equal(done.results[0].status, 'failed');
    assert.match(done.results[0].message, /pto_gen has no execute bit: the program was packed so; the manifest and the archive disagree/);
    assert.ok(asked.includes('pto_gen'));
    assert.equal(existsSync(path.join(platformDir(), 'hugin')), false);
    const here = path.join(root, 'bits');
    mkdirSync(here);
    writeFileSync(path.join(here, 'prog'), 'x');
    const none = () => {
      throw new Error('no bit');
    };
    assert.deepEqual(unrunnablePrograms(here, ['prog'], 'linux', ['.'], none), ['prog']);
    assert.deepEqual(unrunnablePrograms(here, ['prog'], 'linux', ['.'], () => undefined), []);
    assert.deepEqual(unrunnablePrograms(here, ['prog'], 'win32', ['.'], none), [], 'a Windows file is run by its name: nothing is asked');
    assert.deepEqual(unrunnablePrograms(here, ['absent'], 'linux', ['.'], none), [], 'a program that is not there is another refusal\'s business');
  });

  it('says in a dry run what it would fetch, from where and how, for every kind, and touches nothing', async () => {
    const { deps, lines } = depsFor(manifestFor());
    const done = await fetchTools({ ...options({ dryRun: true }), from: undefined }, deps);
    assert.equal(done.exitCode, 0);
    const text = lines.join('\n');
    assert.match(text, /tools:fetch --dry-run for linux-x64/);
    assert.match(text, /node 1\.0: .*node-v1-linux-x64\.tar\.gz .*the system's tar and gzip/);
    assert.match(text, /ffmpeg 1\.0: .* the system's tar and xz/);
    assert.match(text, /restic 1\.0: .* the system's bzip2/);
    assert.match(text, /dnglab 1\.0: .* the system's dpkg-deb -x, the named members only/);
    assert.match(text, /hugin 1\.0: 4 Debian packages from snapshot\.debian\.org \(.* MB, the system's dpkg-deb -x on each package, merged into one folder, set identity SHA-256 [0-9a-f]{12}\.\.\.\)/);
    assert.match(text, /total download: up to /);
    assert.equal(existsSync(platformDir()), false);
  });

  it('refuses a manifest whose set is broken before it touches anything (the command runs the manifest rules first)', async () => {
    const manifest = manifestFor();
    manifest.platforms['linux-x64'].tools.hugin.parts[0].url = 'https://example.org/x/hugin-tools_1.0-1_amd64.deb';
    assert.match(manifestProblems(manifest).join('\n'), /comes from snapshot\.debian\.org or snapshot\.ubuntu\.com only/);
    const { deps, lines } = depsFor(manifest);
    const done = await fetchTools(options(), deps);
    assert.equal(done.exitCode, 1);
    assert.match(lines.join('\n'), /manifest: .*comes from snapshot\.debian\.org or snapshot\.ubuntu\.com only/);
    assert.equal(existsSync(platformDir()), false);
  });

  it('leaves the temporary folder marked as the command\'s own while it works (so a killed run is cleaned up the usual way)', async () => {
    writeDownloads();
    let seen;
    const unpack = fakeUnpackRun({
      before: () => {
        seen ??= readdirSync(platformDir()).filter((n) => n.startsWith('.tmp-')).map((n) => existsSync(path.join(platformDir(), n, TEMP_SENTINEL)));
      },
    });
    await fetchTools(options({ only: ['restic'] }), depsFor(manifestFor(), { unpack }).deps);
    assert.deepEqual(seen, [true]);
  });
});

describe('the licence texts of a Linux tool and of a set', () => {
  /** The manifest with the copyright file of `hugin-tools` replaced by `text`, and the file of the part written to the `--from` folder. */
  function withCopyright(text) {
    const manifest = manifestFor();
    const bytes = fakeDeb({ 'usr/bin/pto_gen': { data: 'PTO', mode: 0o755 }, 'usr/bin/nona': { data: 'NONA', mode: 0o755 }, 'usr/bin/pto_var': { data: 'VAR', mode: 0o755 }, 'usr/share/doc/hugin-tools/copyright': text });
    manifest.platforms['linux-x64'].tools.hugin.parts[0] = partOf('hugin-tools', bytes);
    writeDownloads();
    writeFileSync(path.join(from, 'hugin-tools_1.0-1_amd64.deb'), bytes);
    return manifest;
  }

  it('keeps only usr/share/common-licenses and its own copyright file of a package whose part has keep, and every file of the others', async () => {
    writeDownloads();
    const done = await fetchTools(options({ only: ['hugin'] }), depsFor(manifestFor()).deps);
    assert.equal(done.exitCode, 0, JSON.stringify(done.results));
    const hugin = path.join(platformDir(), 'hugin');
    assert.deepEqual(folderNames(path.join(hugin, 'usr', 'share', 'common-licenses')), ['Apache-2.0', 'GPL-3']);
    assert.equal(readFileSync(path.join(hugin, 'usr', 'share', 'common-licenses', 'GPL-3'), 'utf8'), 'THE GPL-3');
    assert.equal(readFileSync(path.join(hugin, 'usr', 'share', 'doc', 'base-files', 'copyright'), 'utf8'), 'BASE COPYRIGHT', 'its own copyright file stays, as every package\'s does');
    for (const gone of ['etc', 'usr/share/base-files']) assert.equal(existsSync(path.join(hugin, ...gone.split('/'))), false, `${gone} of base-files is left out`);
    assert.equal(existsSync(path.join(hugin, 'usr', 'bin', 'pto_gen')), true, 'a package without keep keeps all it keeps today');
    assert.equal(existsSync(path.join(hugin, 'usr', 'lib', 'x86_64-linux-gnu', 'libhugin.so.1')), true);
    assert.equal(marker('hugin').parts.at(-1).name, 'base-files');
  });

  it('leaves only the copyright file of a part with keep when the set does not keep copyright files', async () => {
    writeDownloads();
    const manifest = manifestFor({ hugin: { keepCopyright: false, ships: false } });
    const done = await fetchTools(options({ only: ['hugin'] }), depsFor(manifest).deps);
    assert.equal(done.exitCode, 0, JSON.stringify(done.results));
    assert.equal(existsSync(path.join(platformDir(), 'hugin', 'usr', 'share', 'doc')), false);
    assert.equal(existsSync(path.join(platformDir(), 'hugin', 'usr', 'share', 'common-licenses', 'GPL-3')), true);
  });

  it('passes the pointer check when every text a kept copyright file names is in the set (a name that ends a sentence has its dot dropped)', async () => {
    const manifest = withCopyright('See /usr/share/common-licenses/GPL-3. Also /usr/share/common-licenses/Apache-2.0, and "/usr/share/common-licenses/GPL-3".\n');
    const done = await fetchTools(options({ only: ['hugin'] }), depsFor(manifest).deps);
    assert.equal(done.exitCode, 0, JSON.stringify(done.results));
    assert.equal(done.results[0].status, 'fetched');
  });

  it('fails the set naming the package and the text when a kept copyright file points to a text the set does not carry, and puts nothing in place', async () => {
    const manifest = withCopyright('This package is under /usr/share/common-licenses/MPL-1.1.\n');
    const done = await fetchTools(options({ only: ['hugin'] }), depsFor(manifest).deps);
    assert.equal(done.exitCode, 1);
    assert.equal(done.results[0].status, 'failed');
    assert.match(done.results[0].message, /hugin: hugin-tools's copyright file points to \/usr\/share\/common-licenses\/MPL-1\.1, which the set does not carry$/);
    assert.equal(existsSync(path.join(platformDir(), 'hugin')), false);
    assert.deepEqual(readdirSync(platformDir()).filter((n) => n.startsWith('.tmp-')), []);
  });

  it('says each missing text once for each package that names it, and reads a name by its letters, digits, dot, plus and minus', async () => {
    const manifest = withCopyright('A /usr/share/common-licenses/LGPL-2.1+ B /usr/share/common-licenses/GFDL-1.3. C /usr/share/common-licenses/LGPL-2.1+ D /usr/share/common-licenses/GPL-3');
    const done = await fetchTools(options({ only: ['hugin'] }), depsFor(manifest).deps);
    const lines = done.results[0].message.split('; ');
    assert.equal(lines.length, 2, done.results[0].message);
    assert.match(lines[0], /hugin-tools's copyright file points to \/usr\/share\/common-licenses\/LGPL-2\.1\+, which the set does not carry$/);
    assert.match(lines[1], /hugin-tools's copyright file points to \/usr\/share\/common-licenses\/GFDL-1\.3, which the set does not carry$/);
  });

  it('does not read the copyright file of a package whose copyright file did not stay (a package with no file of its own is no pointer)', async () => {
    const manifest = manifestFor();
    const bytes = fakeDeb({ 'usr/lib/x86_64-linux-gnu/libgomp.so.1': 'LIBGOMP', 'usr/share/doc/libgomp1/README': 'see /usr/share/common-licenses/MPL-1.1' });
    manifest.platforms['linux-x64'].tools.hugin.parts[2] = partOf('libgomp1', bytes);
    writeDownloads();
    writeFileSync(path.join(from, 'libgomp1_1.0-1_amd64.deb'), bytes);
    const done = await fetchTools(options({ only: ['hugin'] }), depsFor(manifest).deps);
    assert.equal(done.exitCode, 0, JSON.stringify(done.results));
  });

  it('refuses a set that is in place but whose common licence texts are gone, as a missing program is', async () => {
    writeDownloads();
    const manifest = manifestFor();
    await fetchTools(options({ only: ['hugin'] }), depsFor(manifest).deps);
    rmSync(path.join(platformDir(), 'hugin', 'usr', 'share', 'common-licenses'), { recursive: true });
    const run = depsFor(manifest);
    const done = await fetchTools(options({ only: ['hugin'] }), run.deps);
    assert.equal(done.results[0].status, 'refused');
    assert.match(done.results[0].message, /lacks its licence text usr\/share\/common-licenses although its marker says it is complete/);
    assert.equal(run.unpack.calls.length, 0);
  });

  it('refuses a set that is in place but lacks the copyright file of a package whose own file stayed, and leaves one alone for a package that has none', async () => {
    writeDownloads();
    const manifest = manifestFor();
    await fetchTools(options({ only: ['hugin'] }), depsFor(manifest).deps);
    const doc = path.join(platformDir(), 'hugin', 'usr', 'share', 'doc');
    assert.equal(existsSync(path.join(doc, 'libgomp1')), false, 'a package with no copyright file of its own has none in the set');
    const settled = await fetchTools(options({ only: ['hugin'] }), depsFor(manifest).deps);
    assert.equal(settled.results[0].status, 'skipped', 'the set as it was made is in place');
    rmSync(path.join(doc, 'libaec0', 'copyright'));
    const run = depsFor(manifest);
    const done = await fetchTools(options({ only: ['hugin'] }), run.deps);
    assert.equal(done.results[0].status, 'refused');
    assert.match(done.results[0].message, /lacks its licence text usr\/share\/doc\/libaec0\/copyright although its marker says it is complete/);
    assert.equal(run.unpack.calls.length, 0);
  });

  it('puts the text a bz2 tool downloads beside its program, and a --from file named <tool>-<file> is what it reads', async () => {
    writeDownloads();
    const done = await fetchTools(options({ only: ['restic'] }), depsFor(manifestFor()).deps);
    assert.equal(done.exitCode, 0, JSON.stringify(done.results));
    assert.deepEqual(folderNames(path.join(platformDir(), 'restic')), ['.aim-tool.json', 'LICENSE', 'restic']);
    assert.equal(readFileSync(path.join(platformDir(), 'restic', 'LICENSE'), 'utf8'), RESTIC_TEXT.toString());
    assert.deepEqual(marker('restic').licenceFiles, [{ path: 'LICENSE', sha256: sha(RESTIC_TEXT) }]);
  });

  it('adds the text to a restic folder fetched before it, without unpacking the program again', async () => {
    writeDownloads();
    const old = manifestFor();
    delete old.platforms['linux-x64'].tools.restic.licenceFiles;
    old.platforms['linux-x64'].tools.restic.ships = false;
    await fetchTools(options({ only: ['restic'] }), depsFor(old).deps);
    assert.equal(existsSync(path.join(platformDir(), 'restic', 'LICENSE')), false);
    const run = depsFor(manifestFor());
    const done = await fetchTools(options({ only: ['restic'] }), run.deps);
    assert.equal(done.results[0].status, 'skipped');
    assert.match(done.results[0].message, /already in place .*; its licence texts were added$/);
    assert.equal(run.unpack.calls.length, 0, 'bzip2 was not run again');
    assert.equal(readFileSync(path.join(platformDir(), 'restic', 'LICENSE'), 'utf8'), RESTIC_TEXT.toString());
  });
});
