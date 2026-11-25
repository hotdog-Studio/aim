// Tests for the Linux archive kinds of scripts/tools-manifest.mjs (Task 230a, design 6.8): tar.gz, tar.xz, bz2, deb and a set of Debian packages,
// Node as a tar.gz on Linux, snapshot.debian.org as a host, and the pins of the .deb and the .bz2 against the Dockerfile. The rules are tried on a made-up
// linux-x64 manifest (`sample`), so they hold whatever the real one says; scripts/tools-manifest.test.mjs pins the real entries. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { dockerfilePin } from './lane-tools.mjs';
import { identityOf, KINDS, loadManifest, manifestProblems, pinProblems, programPlaces } from './tools-manifest.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const dockerfile = readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
const requirements = readFileSync(path.join(ROOT, 'scripts', 'ascmhl-requirements.txt'), 'utf8');
const { structuredClone } = globalThis;

const hash = (digit) => digit.repeat(64);
const own = (provides, fields) => ({
  provides,
  version: '1.0',
  ships: true,
  licence: 'MIT',
  sourceUrl: 'https://example.org/src',
  builtBy: { name: 'the project', thirdParty: false, url: 'https://example.org/build' },
  builtByNote: 'a stand-in',
  readOn: '2026-11-18',
  sources: ['https://example.org/source'],
  maxBytes: 1_000_000,
  limits: { maxEntries: 100, maxUnpackedBytes: 5_000_000 },
  ...fields,
});
const part = (name, digit) => ({
  name,
  version: '1.0-1+b1',
  file: `${name}_1.0-1+b1_amd64.deb`,
  url: `https://snapshot.debian.org/archive/debian/20230113T215719Z/pool/main/${name[0]}/${name}/${name}_1.0-1%2Bb1_amd64.deb`,
  sha256: hash(digit),
  size: 1000,
});

/** A linux-x64 platform with Node and one tool of each kind. */
const sample = () => {
  const node = own(['node'], {
    kind: 'tar.gz',
    url: 'https://nodejs.org/dist/v1/node-v1-linux-x64.tar.gz',
    file: 'node-v1-linux-x64.tar.gz',
    sha256: hash('1'),
    size: 5000,
    files: [{ from: 'node-v1-linux-x64/bin/node', to: 'bin/node' }, { from: 'node-v1-linux-x64/LICENSE', to: 'LICENSE' }],
  });
  delete node.ships;
  return {
    schema: 1,
    allowedHosts: ['github.com', 'nodejs.org', 'snapshot.debian.org'],
    redirectHosts: ['github.com', 'snapshot.debian.org'],
    platforms: {
      'linux-x64': {
        node,
        tools: {
          ffmpeg: own(['ffmpeg', 'ffprobe'], { kind: 'tar.xz', url: 'https://github.com/BtbN/x/ffmpeg-1.tar.xz', file: 'ffmpeg-1.tar.xz', sha256: hash('2'), size: 5000, files: [{ from: 'ffmpeg-1/bin/ffmpeg', to: 'bin/ffmpeg' }, { from: 'ffmpeg-1/bin/ffprobe', to: 'bin/ffprobe' }] }),
          rclone: own(['rclone'], { kind: 'zip', url: 'https://github.com/rclone/x/rclone-1.zip', file: 'rclone-1.zip', sha256: hash('3'), size: 5000, files: [{ from: 'rclone-1/rclone', to: 'rclone' }] }),
          restic: own(['restic'], { kind: 'bz2', url: 'https://github.com/restic/x/restic_1.bz2', file: 'restic_1.bz2', sha256: hash('4'), size: 5000, output: 'restic' }),
          dnglab: own(['dnglab'], { kind: 'deb', url: 'https://github.com/dnglab/x/dnglab_1_amd64.deb', file: 'dnglab_1_amd64.deb', sha256: hash('5'), size: 5000, files: [{ from: 'usr/bin/dnglab', to: 'dnglab' }] }),
          hugin: own(['pto_gen', 'enfuse'], {
            kind: 'deb-set',
            alsoChecks: ['nona'],
            maxBytes: 8_388_608,
            parts: [part('hugin-tools', '6'), part('libaec0', '7')],
            run: { libraryPath: ['usr/lib/x86_64-linux-gnu', 'lib/x86_64-linux-gnu', 'usr/lib/hugin'], path: ['usr/bin'] },
            drop: ['usr/share/doc', 'usr/share/man', 'usr/share/locale'],
            keepCopyright: true,
          }),
        },
      },
    },
  };
};

/** The problems of the sample after `change(tools, node, manifest)` has broken it. */
const problemsOf = (change) => {
  const m = sample();
  change(m.platforms['linux-x64'].tools, m.platforms['linux-x64'].node, m);
  return manifestProblems(m).join('\n');
};

describe('the Linux archive kinds of the tools manifest', () => {
  it('accepts Node as a tar.gz and one entry of each new kind, with snapshot.debian.org for the parts of a set', () => {
    assert.deepEqual(manifestProblems(sample()), []);
    for (const kind of ['tar.gz', 'tar.xz', 'bz2', 'deb', 'deb-set']) assert.ok(KINDS.includes(kind), kind);
  });

  it("takes a set's programs from its run path as well as the tool folder and `bin`, and gives its identity: a hash over the sorted part hashes, whatever their order", () => {
    const { hugin } = sample().platforms['linux-x64'].tools;
    assert.deepEqual(programPlaces(hugin), ['.', 'bin', 'usr/bin']);
    assert.deepEqual(programPlaces({ kind: 'zip' }), ['.', 'bin']);
    assert.equal(identityOf(hugin), identityOf({ ...hugin, parts: hugin.parts.toReversed() }));
    assert.match(identityOf(hugin), /^[0-9a-f]{64}$/);
    assert.notEqual(identityOf(hugin), identityOf({ ...hugin, parts: [hugin.parts[0]] }));
    assert.equal(identityOf({ kind: 'zip', sha256: hash('9') }), hash('9'), 'a single archive is its own hash');
  });

  it('refuses a Node that is a zip on Linux or a tar.gz on Windows, and a Linux Node that keeps no bin/node', () => {
    assert.match(problemsOf((_, node) => (node.kind = 'zip')), /linux-x64\/node\.kind is tar\.gz/);
    assert.match(problemsOf((_, node) => (node.files = node.files.filter((f) => f.to !== 'bin/node'))), /keeps no bin\/node/);
    const win32 = structuredClone(loadManifest());
    win32.platforms['win32-x64'].node.kind = 'tar.gz';
    assert.match(manifestProblems(win32).join('\n'), /win32-x64\/node\.kind is zip/);
  });

  it('refuses a tar or deb entry that takes files by `find` or `beside`, or by an unsafe path (the fetch extracts exact member names)', () => {
    assert.match(problemsOf((t) => (t.ffmpeg.files = [{ find: 'ffmpeg', to: 'bin/ffmpeg' }])), /ffmpeg\.files\[0\]: a tar\.xz takes files by from/);
    assert.match(problemsOf((t) => (t.dnglab.files = [{ from: 'usr/bin/dnglab', to: 'dnglab', beside: true }])), /dnglab\.files\[0\]: a deb takes files by from/);
    assert.match(problemsOf((t) => (t.ffmpeg.files = [{ from: '../ffmpeg', to: 'bin/ffmpeg' }])), /not a safe relative path/);
    assert.match(problemsOf((t) => (t.ffmpeg.files = [{ from: 'a/ffmpeg', to: '/bin/ffmpeg' }])), /not a safe relative path/);
    assert.match(problemsOf((t) => (t.ffmpeg.files = [])), /files is a non-empty list/);
    assert.match(problemsOf((t) => (t.ffmpeg.files.push({ from: 'x/ffmpeg', to: 'bin/ffmpeg' }))), /lands two files at one path/);
  });

  it('refuses a bz2 without a plain output name, one whose output is not a program it provides, and a file that is not .bz2', () => {
    assert.match(problemsOf((t) => delete t.restic.output), /restic\.output/);
    assert.match(problemsOf((t) => (t.restic.output = '../restic')), /restic\.output/);
    assert.match(problemsOf((t) => (t.restic.output = 'other')), /output other is not among what it provides/);
    assert.match(problemsOf((t) => (t.restic.file = 'restic_1.gz')), /file .* ends in \.bz2/);
  });

  describe('a set of Debian packages', () => {
    it('refuses a part that is not on snapshot.debian.org, or http, or whose URL names another file', () => {
      assert.match(problemsOf((t) => (t.hugin.parts[0].url = 'https://github.com/x/hugin-tools_1.0-1%2Bb1_amd64.deb')), /parts\[0\]\.url: a Debian package comes from snapshot\.debian\.org only/);
      assert.match(problemsOf((t) => (t.hugin.parts[0].url = t.hugin.parts[0].url.replace('https:', 'http:'))), /is not https/);
      assert.match(problemsOf((t) => (t.hugin.parts[1].url = t.hugin.parts[1].url.replace('libaec0_1.0', 'libaec9_1.0'))), /parts\[1\]\.url ends in .* not in libaec0_1\.0-1\+b1_amd64\.deb/);
      assert.match(problemsOf((_, __, m) => (m.allowedHosts = ['github.com', 'nodejs.org'])), /host snapshot\.debian\.org is not on the allow-list/);
    });

    it('refuses a part with a bad hash, size, name or file, a part twice, an empty set and a missing per-part cap', () => {
      assert.match(problemsOf((t) => (t.hugin.parts[0].sha256 = 'ABC')), /parts\[0\]\.sha256/);
      assert.match(problemsOf((t) => (t.hugin.parts[0].size = 0)), /parts\[0\]\.size is a positive integer/);
      assert.match(problemsOf((t) => (t.hugin.parts[0].size = 9_000_000)), /parts\[0\]\.size 9000000 is above its maxBytes 8388608/);
      assert.match(problemsOf((t) => (t.hugin.parts[0].name = '../x')), /parts\[0\]\.name/);
      assert.match(problemsOf((t) => (t.hugin.parts[0].file = 'x/y.deb')), /parts\[0\]\.file/);
      assert.match(problemsOf((t) => (t.hugin.parts[1].name = 'hugin-tools')), /two parts are named hugin-tools/);
      assert.match(problemsOf((t) => (t.hugin.parts[1].file = t.hugin.parts[0].file)), /two parts have the file name/);
      assert.match(problemsOf((t) => (t.hugin.parts = [])), /parts is a non-empty list/);
      assert.match(problemsOf((t) => delete t.hugin.maxBytes), /hugin\.maxBytes is a positive integer/);
      assert.match(problemsOf((t) => delete t.hugin.limits), /hugin\.limits needs integer/);
    });

    it('refuses run settings that leave the tool folder, a missing run, and a drop list that is not safe paths', () => {
      assert.match(problemsOf((t) => (t.hugin.run.libraryPath = ['../lib'])), /run\.libraryPath/);
      assert.match(problemsOf((t) => (t.hugin.run.libraryPath = ['/usr/lib'])), /run\.libraryPath/);
      assert.match(problemsOf((t) => (t.hugin.run.libraryPath = [])), /run\.libraryPath is a non-empty list/);
      assert.match(problemsOf((t) => (t.hugin.run.path = ['a:b'])), /run\.path/);
      assert.match(problemsOf((t) => delete t.hugin.run), /hugin\.run/);
      assert.match(problemsOf((t) => (t.hugin.drop = ['usr/../x'])), /hugin\.drop/);
      assert.match(problemsOf((t) => (t.hugin.keepCopyright = 'yes')), /keepCopyright is true or false/);
    });

    it('does not take the single-archive fields: a set has parts, not a url, file or sha256 of its own', () => {
      assert.match(problemsOf((t) => (t.hugin.sha256 = hash('a'))), /hugin: a set has parts, not a sha256/);
      assert.match(problemsOf((t) => (t.hugin.url = 'https://github.com/x')), /hugin: a set has parts, not a url/);
    });
  });

  it('still refuses an unknown kind', () => {
    assert.match(problemsOf((t) => (t.ffmpeg.kind = 'rar')), /kind "rar" is none of/);
  });

  describe('the pins of the .deb and the .bz2 of Linux against the Dockerfile', () => {
    const arch = { 'linux-x64': 'AMD64', 'linux-arm64': 'ARM64' };
    const linux = (key) => ({
      platforms: {
        [key]: {
          tools: {
            dnglab: { version: dockerfilePin(dockerfile, 'DNGLAB_VERSION'), sha256: dockerfilePin(dockerfile, `DNGLAB_SHA256_${arch[key]}`) },
            restic: { version: dockerfilePin(dockerfile, 'RESTIC_VERSION'), sha256: dockerfilePin(dockerfile, `RESTIC_SHA256_${arch[key]}`) },
          },
        },
      },
    });

    it('compares each hash with the Dockerfile ARG of that architecture (the image and the lane check those very files)', () => {
      assert.deepEqual(pinProblems(linux('linux-x64'), dockerfile, requirements), []);
      assert.deepEqual(pinProblems(linux('linux-arm64'), dockerfile, requirements), []);
      const wrong = linux('linux-arm64');
      wrong.platforms['linux-arm64'].tools.dnglab.sha256 = dockerfilePin(dockerfile, 'DNGLAB_SHA256_AMD64');
      assert.match(pinProblems(wrong, dockerfile, requirements).join('\n'), /dnglab: linux-arm64 has SHA-256 8d21eebdf827 but the Dockerfile's DNGLAB_SHA256_ARM64 is 5cf649d521aa/);
      assert.match(pinProblems(linux('linux-x64'), dockerfile.replace(/ARG RESTIC_SHA256_AMD64=.*/, ''), requirements).join('\n'), /restic: .*no ARG RESTIC_SHA256_AMD64/);
    });

    it('leaves Windows alone (its tools are other files than the ones the Dockerfile fetches)', () => {
      assert.deepEqual(pinProblems(loadManifest(), dockerfile, requirements), []);
    });
  });
});
