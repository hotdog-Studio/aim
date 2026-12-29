// Tests for the Linux archive kinds of scripts/tools-manifest.mjs: tar.gz, tar.xz, bz2, deb and a set of Debian or Ubuntu packages,
// Node as a tar.gz on Linux, the two snapshot hosts, and the pins of the .deb and the .bz2 against the Dockerfile. The rules are tried on a made-up
// linux-x64 manifest (`sample`), so they hold whatever the real one says; scripts/tools-manifest.test.mjs pins the real entries. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { URL } from 'node:url';
import { dockerfilePin } from './lane-tools.mjs';
import { archiveIdentity, KINDS, loadManifest, manifestProblems, nodePinProblems, pinProblems, programPlaces, SNAPSHOT_HOSTS } from './tools-manifest.mjs';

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

/** A licence text a tool downloads, with the five fields of an entry. */
const text = (to) => ({ url: `https://github.com/example/x/raw/v1/${to}`, sha256: hash('8'), size: 1000, to, readOn: '2026-12-29' });
/** The package of the common licence texts a set carries: its folder alone stays from it. */
const commonPart = () => ({ ...part('base-files', '9'), keep: ['usr/share/common-licenses'] });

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
          ffmpeg: own(['ffmpeg', 'ffprobe'], { kind: 'tar.xz', url: 'https://github.com/BtbN/x/ffmpeg-1.tar.xz', file: 'ffmpeg-1.tar.xz', sha256: hash('2'), size: 5000, files: [{ from: 'ffmpeg-1/bin/ffmpeg', to: 'bin/ffmpeg' }, { from: 'ffmpeg-1/bin/ffprobe', to: 'bin/ffprobe' }, { from: 'ffmpeg-1/LICENSE.txt', to: 'LICENSE.txt' }], licenceFiles: [{ kept: 'LICENSE.txt' }] }),
          rclone: own(['rclone'], { kind: 'zip', url: 'https://github.com/rclone/x/rclone-1.zip', file: 'rclone-1.zip', sha256: hash('3'), size: 5000, files: [{ from: 'rclone-1/rclone', to: 'rclone' }], licenceFiles: [text('COPYING')] }),
          restic: own(['restic'], { kind: 'bz2', url: 'https://github.com/restic/x/restic_1.bz2', file: 'restic_1.bz2', sha256: hash('4'), size: 5000, output: 'restic', licenceFiles: [text('LICENSE')] }),
          dnglab: own(['dnglab'], { kind: 'deb', url: 'https://github.com/dnglab/x/dnglab_1_amd64.deb', file: 'dnglab_1_amd64.deb', sha256: hash('5'), size: 5000, files: [{ from: 'usr/bin/dnglab', to: 'dnglab' }], licenceFiles: [text('LICENSE')] }),
          hugin: own(['pto_gen', 'enfuse'], {
            kind: 'deb-set',
            alsoChecks: ['nona'],
            maxBytes: 8_388_608,
            parts: [part('hugin-tools', '6'), part('libaec0', '7'), commonPart()],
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
    assert.equal(archiveIdentity(hugin), archiveIdentity({ ...hugin, parts: hugin.parts.toReversed() }));
    assert.match(archiveIdentity(hugin), /^[0-9a-f]{64}$/);
    assert.notEqual(archiveIdentity(hugin), archiveIdentity({ ...hugin, parts: [hugin.parts[0]] }));
    assert.equal(archiveIdentity({ kind: 'zip', sha256: hash('9') }), hash('9'), 'a single archive is its own hash');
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
      assert.match(problemsOf((t) => (t.hugin.parts[0].url = 'https://github.com/x/hugin-tools_1.0-1%2Bb1_amd64.deb')), /parts\[0\]\.url: a package comes from snapshot\.debian\.org or snapshot\.ubuntu\.com only/);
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

  describe('the licence texts of a Linux tool: a list for a tool, the common texts one part keeps for a set', () => {
    const NO_COMMON = /hugin ships with no common licence texts: it keeps its copyright files and one part keeps usr\/share\/common-licenses/;

    it('accepts the sample: a text each tool downloads or keeps, and a set with one part that keeps usr/share/common-licenses', () => {
      assert.deepEqual(manifestProblems(sample()), []);
    });

    it('refuses a shipped tool with no licenceFiles, whatever its kind, and an empty list; a tool that is not shipped needs none', () => {
      for (const name of ['ffmpeg', 'rclone', 'restic', 'dnglab']) {
        assert.match(problemsOf((t) => delete t[name].licenceFiles), new RegExp(`linux-x64/${name} ships with no licence text: give it licenceFiles \\(a text it downloads, or one its folder keeps\\)`), name);
        assert.match(problemsOf((t) => (t[name].licenceFiles = [])), new RegExp(`linux-x64/${name}\\.licenceFiles is a non-empty list`), name);
      }
      assert.equal(problemsOf((t) => {
        delete t.rclone.licenceFiles;
        t.rclone.ships = false;
      }), '');
    });

    it('refuses a set with no part that keeps usr/share/common-licenses: no part, no keep, another folder, or keepCopyright false', () => {
      assert.match(problemsOf((t) => (t.hugin.parts = t.hugin.parts.filter((p) => p.name !== 'base-files'))), NO_COMMON);
      assert.match(problemsOf((t) => delete t.hugin.parts.find((p) => p.name === 'base-files').keep), NO_COMMON);
      assert.match(problemsOf((t) => (t.hugin.parts.find((p) => p.name === 'base-files').keep = ['usr/share/common-licenses/more'])), NO_COMMON);
      assert.match(problemsOf((t) => (t.hugin.parts.find((p) => p.name === 'base-files').keep = ['usr/share/zoneinfo'])), NO_COMMON);
      assert.match(problemsOf((t) => (t.hugin.keepCopyright = false)), NO_COMMON);
      assert.match(problemsOf((t) => delete t.hugin.keepCopyright), NO_COMMON);
      assert.equal(problemsOf((t) => (t.hugin.parts.find((p) => p.name === 'base-files').keep = ['usr/share/zoneinfo', 'usr/share/common-licenses'])), '', 'one of several folders is enough');
      assert.equal(problemsOf((t) => {
        t.hugin.parts = t.hugin.parts.filter((p) => p.name !== 'base-files');
        t.hugin.ships = false;
      }), '', 'a set that is not shipped needs none');
    });

    it('refuses a text that is the kept LICENSE.txt in another letter case, and one that lands in a folder above or inside a text', () => {
      assert.match(problemsOf((t) => (t.ffmpeg.licenceFiles = [{ kept: 'LICENSE.txt' }, text('license.TXT')])), /ffmpeg\.licenceFiles\[1\]\.to "license\.TXT" is the path of a file the tool keeps \(files\[\]\.to\), letter case aside/);
      assert.match(problemsOf((t) => (t.rclone.licenceFiles = [text('legal'), text('Legal/COPYING')])), /rclone\.licenceFiles\[1\]\.to "Legal\/COPYING" is a folder above or inside another licence text "legal"/);
    });

    it('takes the keep of any part, not only the one named base-files', () => {
      assert.equal(problemsOf((t) => {
        t.hugin.parts = t.hugin.parts.filter((p) => p.name !== 'base-files');
        t.hugin.parts[1].keep = ['usr/share/common-licenses'];
      }), '');
    });

    it('refuses licenceFiles on a set: its texts are its packages\' copyright files and the common texts', () => {
      assert.match(problemsOf((t) => (t.hugin.licenceFiles = [text('COPYING')])), /hugin: a deb set takes no licenceFiles \(its texts are its packages' copyright files and the common licence texts one part keeps\)/);
      assert.match(problemsOf((t) => (t.hugin.licenceFiles = [])), /hugin: a deb set takes no licenceFiles/);
    });

    it('checks the keep of a part: a non-empty list of safe relative folders, none twice, none inside a dropped folder', () => {
      const keepOf = (keep) => problemsOf((t) => (t.hugin.parts.find((p) => p.name === 'base-files').keep = keep));
      for (const bad of [[], 'usr/share/common-licenses', null, {}]) assert.match(keepOf(bad), /parts\[2\]\.keep is a non-empty list of safe relative folders/, JSON.stringify(bad));
      for (const bad of ['../etc', '/usr/share', 'usr/share/common-licenses/', 'usr//share', 'a\\b', 'C:/x', '', 7]) {
        assert.match(keepOf(['usr/share/common-licenses', bad]), /parts\[2\]\.keep: .* is not a safe relative folder \(no \.\. segment, no leading or trailing \/\)/, JSON.stringify(bad));
      }
      assert.match(keepOf(['usr/share/common-licenses', 'usr/share/common-licenses']), /parts\[2\]\.keep names "usr\/share\/common-licenses" twice/);
      assert.match(keepOf(['usr/share/common-licenses', 'usr/share/doc']), /parts\[2\]\.keep: "usr\/share\/doc" is inside the dropped folder usr\/share\/doc/);
      assert.match(keepOf(['usr/share/common-licenses', 'usr/share/man/man1']), /parts\[2\]\.keep: "usr\/share\/man\/man1" is inside the dropped folder usr\/share\/man/);
      assert.equal(keepOf(['usr/share/common-licenses', 'usr/share/docs']), '', 'a folder that only starts like a dropped one is fine');
    });

    it('checks keep only where the set has parts, and never throws on a drop that is no list', () => {
      assert.equal(problemsOf((t) => (t.hugin.parts[0].keep = ['usr/bin'])), '');
      assert.doesNotThrow(() => problemsOf((t) => (t.hugin.drop = 'usr/share/doc')));
      assert.match(problemsOf((t) => (t.hugin.drop = 'usr/share/doc')), /hugin\.drop is a non-empty list/);
    });
  });

  it('still refuses an unknown kind', () => {
    assert.match(problemsOf((t) => (t.ffmpeg.kind = 'rar')), /kind "rar" is none of/);
  });

  describe('the pins of the .deb and the .bz2 of Linux against the Dockerfile', () => {
    const arch = { 'linux-x64': 'AMD64', 'linux-arm64': 'ARM64' };
    // The texts are compared in the next describe; here each tool carries the one its Dockerfile ARG names, so only the hashes of the files are under test.
    const textOf = (prefix) => ({ url: 'https://example.org/LICENSE', sha256: dockerfilePin(dockerfile, `${prefix}_LICENCE_SHA256`), size: 1, to: 'LICENSE', readOn: '2026-12-29' });
    const linux = (key) => ({
      platforms: {
        [key]: {
          tools: {
            dnglab: { version: dockerfilePin(dockerfile, 'DNGLAB_VERSION'), sha256: dockerfilePin(dockerfile, `DNGLAB_SHA256_${arch[key]}`), licenceFiles: [textOf('DNGLAB')] },
            restic: { version: dockerfilePin(dockerfile, 'RESTIC_VERSION'), sha256: dockerfilePin(dockerfile, `RESTIC_SHA256_${arch[key]}`), licenceFiles: [textOf('RESTIC')] },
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

  describe('the licence texts of rclone, restic and dnglab against the Dockerfile (the image downloads the very files the fetch does)', () => {
    const TEXTS = { rclone: ['RCLONE_LICENCE_SHA256', 'COPYING'], restic: ['RESTIC_LICENCE_SHA256', 'LICENSE'], dnglab: ['DNGLAB_LICENCE_SHA256', 'LICENSE'] };
    const textOf = (tool) => tool.licenceFiles.find((entry) => entry.url !== undefined);
    const archSuffix = { 'linux-x64': 'AMD64', 'linux-arm64': 'ARM64' };
    // The versions and the hashes of the programs agree with the Dockerfile (the pins above are under test elsewhere), so what these cases change is only a text.
    const linux = (key) => ({
      platforms: {
        [key]: {
          tools: Object.fromEntries(
            Object.entries(TEXTS).map(([name, [arg, file]]) => {
              const prefix = name.toUpperCase();
              const programHash = name === 'rclone' ? undefined : dockerfilePin(dockerfile, `${prefix}_SHA256_${archSuffix[key]}`);
              const text = { url: `https://example.org/${file}`, sha256: dockerfilePin(dockerfile, arg), size: 1, to: file, readOn: '2026-12-29' };
              return [name, { version: dockerfilePin(dockerfile, `${prefix}_VERSION`), sha256: programHash, licenceFiles: [text] }];
            }),
          ),
        },
      },
    });
    const problems = (manifest, text = dockerfile) => pinProblems(manifest, text, requirements).join('\n');

    it('finds the real pins in agreement, on both architectures', () => {
      assert.deepEqual(pinProblems(linux('linux-x64'), dockerfile, requirements), []);
      assert.deepEqual(pinProblems(linux('linux-arm64'), dockerfile, requirements), []);
      const real = loadManifest();
      for (const key of ['linux-x64', 'linux-arm64']) {
        for (const [name, [arg]] of Object.entries(TEXTS)) assert.equal(textOf(real.platforms[key].tools[name]).sha256, dockerfilePin(dockerfile, arg), `${key}/${name}`);
      }
    });

    it('says which text differs when the Linux entry of either architecture has another hash', () => {
      for (const key of ['linux-x64', 'linux-arm64']) {
        const wrong = linux(key);
        textOf(wrong.platforms[key].tools.restic).sha256 = 'f'.repeat(64);
        assert.match(problems(wrong), new RegExp(`restic: ${key}'s licence text LICENSE has SHA-256 ffffffffffff but the Dockerfile's RESTIC_LICENCE_SHA256 is ${dockerfilePin(dockerfile, 'RESTIC_LICENCE_SHA256').slice(0, 12)}`));
      }
    });

    it("says which ARG differs when the Dockerfile's hash is changed", () => {
      const changed = dockerfile.replace(/^ARG RCLONE_LICENCE_SHA256=.*$/m, `ARG RCLONE_LICENCE_SHA256=${'0'.repeat(64)}`);
      const said = problems(linux('linux-x64'), changed);
      assert.match(said, /rclone: linux-x64's licence text COPYING has SHA-256 [0-9a-f]{12} but the Dockerfile's RCLONE_LICENCE_SHA256 is 000000000000/);
      assert.ok(!/restic|dnglab/.test(said), 'only the changed one is named');
    });

    it('says there is no ARG when the Dockerfile has none', () => {
      assert.match(problems(linux('linux-arm64'), dockerfile.replace(/^ARG DNGLAB_LICENCE_SHA256=.*$/m, '')), /dnglab: the Dockerfile has no ARG DNGLAB_LICENCE_SHA256 to compare linux-arm64's licence text's hash with/);
    });

    it('says so when a Linux entry downloads no text but the Dockerfile pins one', () => {
      const none = linux('linux-x64');
      none.platforms['linux-x64'].tools.dnglab.licenceFiles = [{ kept: 'LICENSE' }];
      assert.match(problems(none), /dnglab: linux-x64 downloads no licence text to compare with the Dockerfile's DNGLAB_LICENCE_SHA256/);
      delete none.platforms['linux-x64'].tools.dnglab.licenceFiles;
      assert.match(problems(none), /dnglab: linux-x64 downloads no licence text/);
    });

    it('leaves a tool the platform does not list, and the Windows keys, alone', () => {
      const partial = linux('linux-x64');
      delete partial.platforms['linux-x64'].tools.rclone;
      assert.deepEqual(pinProblems(partial, dockerfile, requirements), []);
      assert.deepEqual(pinProblems({ platforms: { 'win32-x64': linux('linux-x64').platforms['linux-x64'] } }, dockerfile, requirements), []);
    });
  });
});

describe('the Linux entries of the real manifest (every pinned value: versions, URLs, hashes and sizes)', () => {
  const real = loadManifest();
  const KEYS = ['linux-x64', 'linux-arm64'];
  const tools = (key) => real.platforms[key].tools;
  const arch = { 'linux-x64': ['x64', 'amd64', 'linux64', 'x86_64-linux-gnu'], 'linux-arm64': ['arm64', 'arm64', 'linuxarm64', 'aarch64-linux-gnu'] };
  const HASHES = {
    'linux-x64': { node: '061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2', ffmpeg: '73e29a56974ae5a651133a04584c7483b21afe941e17dc91d79814a758b608d3', rclone: '349ac8fba6ff65d6247043f1750cdcb518ec5d500ef91463a10d37c0ccdf3702' },
    'linux-arm64': { node: '261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8', ffmpeg: '6cad88ae5bcec356cfc5d7979a036cc4007128201928a0cf243df3db483276cc', rclone: '7e1e8d69654941b7b7df84ee74c5f7fb09cce7d5496947fb7bf16b55ff427d10' },
  };

  it('is sound, has the same seven tools on both architectures, and keeps Node beside them as the platform\'s own entry', () => {
    assert.deepEqual(manifestProblems(real), []);
    for (const key of KEYS) {
      assert.deepEqual(Object.keys(tools(key)), ['ffmpeg', 'rclone', 'restic', 'dnglab', 'hugin', 'gphoto2', 'perl'], key);
      assert.equal(real.platforms[key].node.provides[0], 'node');
      assert.ok(!Object.hasOwn(tools(key), 'node'));
    }
  });

  it('pins Node 24.22.3 as the official tar.gz of nodejs.org, keeping bin/node and the licence, the same major as .node-version', () => {
    const nodeVersion = readFileSync(path.join(ROOT, '.node-version'), 'utf8');
    assert.deepEqual(nodePinProblems(real, nodeVersion), []);
    for (const key of KEYS) {
      const node = real.platforms[key].node;
      const top = `node-v24.22.3-linux-${arch[key][0]}`;
      assert.equal(node.version, '24.22.3');
      assert.equal(node.kind, 'tar.gz');
      assert.equal(node.url, `https://nodejs.org/dist/v24.22.3/${top}.tar.gz`);
      assert.equal(node.sha256, HASHES[key].node);
      assert.deepEqual(node.files, [{ from: `${top}/bin/node`, to: 'bin/node' }, { from: `${top}/LICENSE`, to: 'LICENSE' }]);
    }
    assert.equal(real.platforms['linux-x64'].node.size, 58_330_843);
    assert.equal(real.platforms['linux-arm64'].node.size, 58_051_304);
  });

  it("pins BtbN's GPL static ffmpeg, monthly build autobuild-2026-10-31-12-59, and says in its note when the URL is deleted", () => {
    for (const key of KEYS) {
      const ffmpeg = tools(key).ffmpeg;
      assert.equal(ffmpeg.kind, 'tar.xz');
      assert.equal(ffmpeg.url, `https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-10-31-12-59/ffmpeg-n9.0.2-39-g7adfbe40dc-${arch[key][2]}-gpl-9.0.tar.xz`);
      assert.equal(ffmpeg.sha256, HASHES[key].ffmpeg);
      assert.deepEqual(ffmpeg.files.map((f) => f.to), ['bin/ffmpeg', 'bin/ffprobe', 'LICENSE.txt']);
      assert.deepEqual(ffmpeg.provides, ['ffmpeg', 'ffprobe']);
      assert.match(ffmpeg.builtByNote, /DELETED ABOUT 2028-10/);
      assert.match(ffmpeg.licence, /GPL/);
      assert.equal(ffmpeg.builtBy.thirdParty, true);
    }
    assert.equal(tools('linux-x64').ffmpeg.size, 153_175_100);
    assert.equal(tools('linux-arm64').ffmpeg.size, 128_664_064);
  });

  it('takes rclone as the release zip, restic as the .bz2 and dnglab as the release .deb (what the image and the lane use), each at the Dockerfile\'s version', () => {
    assert.deepEqual(pinProblems(real, dockerfile, requirements), []);
    for (const key of KEYS) {
      const [, goArch] = arch[key];
      assert.equal(tools(key).rclone.url, `https://github.com/rclone/rclone/releases/download/v1.75.2/rclone-v1.75.2-linux-${goArch}.zip`);
      assert.equal(tools(key).rclone.sha256, HASHES[key].rclone);
      assert.deepEqual(tools(key).rclone.files, [{ from: `rclone-v1.75.2-linux-${goArch}/rclone`, to: 'rclone' }]);
      assert.equal(tools(key).restic.url, `https://github.com/restic/restic/releases/download/v0.19.1/restic_0.19.1_linux_${goArch}.bz2`);
      assert.equal(tools(key).restic.output, 'restic');
      assert.equal(tools(key).dnglab.url, `https://github.com/dnglab/dnglab/releases/download/v0.8.0/dnglab_0.8.0-1_${goArch}.deb`);
      assert.deepEqual(tools(key).dnglab.files, [{ from: 'usr/bin/dnglab', to: 'dnglab' }]);
    }
  });

  describe('the Hugin set: Ubuntu 20.04 packages from one stamp of Ubuntu\'s snapshot', () => {
    const HOST = 'snapshot.ubuntu.com';
    const STAMP = '20261222T000000Z';
    const counts = { 'linux-x64': 82, 'linux-arm64': 81 };
    const sums = { 'linux-x64': 29_854_598, 'linux-arm64': 26_492_444 };
    const largest = { 'linux-x64': 4_358_812, 'linux-arm64': 3_798_356 };
    const names = (key) => tools(key).hugin.parts.map((p) => `${p.name}@${p.version}`);

    it('is 82 packages on x64 and 81 on arm64 (with base-files), with the byte sums and the largest part pinned, sorted by name, and no two with one hash', () => {
      for (const key of KEYS) {
        const { parts } = tools(key).hugin;
        assert.equal(parts.length, counts[key], key);
        assert.equal(parts.reduce((sum, p) => sum + p.size, 0), sums[key], key);
        assert.equal(Math.max(...parts.map((p) => p.size)), largest[key], key);
        assert.ok(largest[key] <= tools(key).hugin.maxBytes, 'the largest part is within the per-part cap');
        assert.deepEqual(parts.map((p) => p.name), parts.map((p) => p.name).toSorted(), 'sorted by name');
        assert.equal(new Set(parts.map((p) => p.sha256)).size, counts[key], 'no two parts share a hash');
        for (const wanted of ['hugin-tools', 'enblend', 'enfuse', 'libexpat1']) assert.ok(parts.some((p) => p.name === wanted), wanted);
      }
    });

    it('is the same names and versions on both architectures except libselinux1, which only x64 carries (Arch Linux has none; every arm64 image has it)', () => {
      const x64 = names('linux-x64');
      const arm64 = names('linux-arm64');
      assert.deepEqual(x64.filter((one) => !arm64.includes(one)), ['libselinux1@3.0-1build2']);
      assert.deepEqual(arm64.filter((one) => !x64.includes(one)), []);
    });

    it('takes every part from snapshot.ubuntu.com at the one stamp, as a file of its architecture (or _all)', () => {
      for (const key of KEYS) {
        for (const p of tools(key).hugin.parts) {
          const url = new URL(p.url);
          assert.equal(url.hostname, HOST, p.name);
          assert.ok(url.pathname.startsWith(`/ubuntu/${STAMP}/pool/`), `${p.name} is at the stamp`);
          assert.ok(p.file.endsWith(`_${arch[key][1]}.deb`) || p.file.endsWith('_all.deb'), `${p.name}: ${p.file}`);
        }
      }
    });

    it('is hugin-tools 2019.2.0+dfsg and enblend and enfuse 4.2-6build2 on both keys, the entry saying the same version', () => {
      for (const key of KEYS) {
        const { parts, version } = tools(key).hugin;
        assert.match(parts.find((p) => p.name === 'hugin-tools').version, /^2019\.2\.0\+dfsg-/);
        assert.equal(parts.find((p) => p.name === 'hugin-tools').version, '2019.2.0+dfsg-1build3');
        assert.equal(version, '2019.2.0+dfsg-1build3');
        for (const name of ['enblend', 'enfuse']) assert.equal(parts.find((p) => p.name === name).version, '4.2-6build2', name);
      }
    });
  });

  it('takes every set of packages, on either key, from one snapshot host (the sets are found by kind, so a set another task adds is checked too)', () => {
    let seen = 0;
    for (const key of KEYS) {
      for (const [name, tool] of Object.entries(tools(key)).filter(([, one]) => one.kind === 'deb-set')) {
        const used = SNAPSHOT_HOSTS.filter((host) => tool.parts.some((p) => new URL(p.url).hostname === host));
        assert.equal(used.length, 1, `${key}/${name} takes its parts from ${used.join(' and ') || 'no snapshot host'}`);
        seen += 1;
      }
    }
    assert.ok(seen >= 2, 'at least the Hugin set of each key was checked');
  });

  it('gives the set its run settings (three library directories and usr/bin on PATH), drops doc, man and locale and keeps each copyright file, and checks nona too', () => {
    for (const key of KEYS) {
      const { hugin } = tools(key);
      const multiarch = arch[key][3];
      assert.deepEqual(hugin.run, { libraryPath: [`usr/lib/${multiarch}`, `lib/${multiarch}`, 'usr/lib/hugin'], path: ['usr/bin'] });
      assert.deepEqual(hugin.drop, ['usr/share/doc', 'usr/share/man', 'usr/share/locale']);
      assert.equal(hugin.keepCopyright, true);
      assert.deepEqual(hugin.alsoChecks, ['nona']);
    }
    assert.deepEqual(tools('linux-x64').hugin.provides, loadManifest().platforms['win32-x64'].tools.hugin.provides, 'the programs of the Windows Hugin');
  });

  it('has a script beside tools:fetch that checks a fetched folder against the glibc floor, which the lane image\'s fetch step and the Linux mode of preflight:lane:native run (no package.json script names it but its own)', () => {
    const scripts = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts;
    assert.equal(scripts['tools:elf-needs'], 'node scripts/elf-needs.mjs');
    for (const [name, line] of Object.entries(scripts)) assert.ok(name === 'tools:elf-needs' || !line.includes('elf-needs'), `${name} runs the floor check`);
    const runners = readdirSync(path.join(ROOT, 'scripts')).filter((file) => file.endsWith('.mjs') && !file.endsWith('.test.mjs') && readFileSync(path.join(ROOT, 'scripts', file), 'utf8').includes("'elf-needs.mjs'") && file !== 'elf-needs.mjs');
    assert.deepEqual(runners, ['preflight-lane-native.mjs'], 'the Linux mode (step 0) runs it by file name; the image\'s step is a line of the Dockerfile text in lane-image.mjs');
    assert.match(readFileSync(path.join(ROOT, 'scripts', 'lane-image.mjs'), 'utf8'), /node \/w\/scripts\/elf-needs\.mjs "\$dir"/);
  });

  it('lists the six Ubuntu package indexes the set was resolved from (focal, focal-updates, focal-security, each main and universe) as its sources, and says in its note how the set was chosen', () => {
    for (const key of KEYS) {
      const { hugin } = tools(key);
      const indexes = ['focal', 'focal-updates', 'focal-security'].flatMap((suite) => ['main', 'universe'].map((component) => `https://snapshot.ubuntu.com/ubuntu/20261222T000000Z/dists/${suite}/${component}/binary-${arch[key][1]}/Packages.xz`));
      assert.deepEqual(hugin.sources, indexes);
      assert.equal(hugin.sourceUrl, 'https://snapshot.ubuntu.com/ubuntu/20261222T000000Z/pool/universe/h/hugin/hugin_2019.2.0+dfsg-1build3.dsc');
      assert.equal(hugin.licence, 'GPL-2.0-or-later');
      assert.deepEqual(hugin.builtBy, { name: 'Ubuntu (the Ubuntu 20.04 packages of Hugin, enblend and enfuse)', thirdParty: true, url: 'https://launchpad.net/ubuntu/+source/hugin' });
      assert.equal(hugin.readOn, '2026-12-23');
      assert.match(hugin.builtByNote, new RegExp(`^${tools(key).hugin.parts.length} Ubuntu 20\\.04 \\(focal\\) packages for ${arch[key][1]}`));
      assert.match(hugin.builtByNote, /ubuntu:20\.04@sha256:8feb4d8ca5354def3d8fce243717141ce31e2c428701f6682bd2fafe15388214/);
      assert.match(hugin.builtByNote, /ldd lists 114 libraries/);
      assert.match(hugin.builtByNote, key === 'linux-x64' ? /\(38 on x64:/ : /42 on arm64/);
      assert.match(hugin.builtByNote, /highest glibc a program asks is 2\.29 and a loaded library 2\.31/);
      assert.match(hugin.builtByNote, /Ubuntu 22\.04 has no Hugin/);
      assert.match(hugin.builtByNote, /libgomp1 and libpython3\.8 have no copyright file of their own.*gcc-10-base.*libpython3\.8-stdlib.*their licences are those packages'/);
      assert.doesNotMatch(hugin.builtByNote, /Debian 12|bookworm|libexpat1 .*floor/);
      for (const name of ['rclone', 'restic', 'dnglab']) assert.match(tools(key)[name].builtByNote, /sourceUrl .* is derived from the version, not read from a page/, name);
      assert.match(real.platforms[key].node.builtByNote, /sourceUrl .* is derived from the version/);
    }
  });

  describe('gphoto2: the Ubuntu 22.04 packages of gphoto2 and libgphoto2, one set per Linux key', () => {
    const SNAPSHOT = 'https://snapshot.ubuntu.com/ubuntu/20261222T000000Z/';
    const COUNTS = { 'linux-x64': 57, 'linux-arm64': 56 };
    const SIZES = { 'linux-x64': 22_044_734, 'linux-arm64': 21_553_660 };
    const LARGEST = { 'linux-x64': 10_582_876, 'linux-arm64': 10_511_390 };
    const dir = '$' + '{dir}';
    const names = (key) => tools(key).gphoto2.parts.map((p) => p.name);

    it('provides gphoto2 only, as a set of version 2.5.27-1 with a per-part cap above its largest part (libicu70)', () => {
      for (const key of KEYS) {
        const { gphoto2 } = tools(key);
        assert.deepEqual(gphoto2.provides, ['gphoto2'], key);
        assert.equal(gphoto2.version, '2.5.27-1');
        assert.equal(gphoto2.kind, 'deb-set');
        assert.equal(gphoto2.maxBytes, 16_777_216);
        assert.equal(Math.max(...gphoto2.parts.map((p) => p.size)), LARGEST[key]);
        assert.equal(gphoto2.parts.find((p) => p.size === LARGEST[key]).name, 'libicu70');
        assert.ok(LARGEST[key] <= gphoto2.maxBytes);
        assert.equal(gphoto2.ships, true);
      }
    });

    it('carries the packages as pinned by the resolved set of each key: every URL on snapshot.ubuntu.com at one stamp, the files of this architecture, no two parts alike', () => {
      for (const key of KEYS) {
        const { parts } = tools(key).gphoto2;
        assert.equal(parts.length, COUNTS[key], key);
        assert.equal(parts.reduce((sum, p) => sum + p.size, 0), SIZES[key], key);
        assert.ok(parts.every((p) => p.url.startsWith(`${SNAPSHOT}pool/`) && p.file.endsWith(`_${arch[key][1]}.deb`) && p.url.endsWith(p.file.replaceAll('+', '%2B'))), 'every part is a snapshot URL of this architecture');
        assert.equal(new Set(parts.map((p) => p.sha256)).size, parts.length, 'no two parts share a hash');
        assert.equal(new Set(parts.map((p) => p.name)).size, parts.length, 'no two parts share a name');
        assert.equal(parts.find((p) => p.name === 'gphoto2').version, '2.5.27-1');
        for (const name of ['libgphoto2-6', 'libgphoto2-port12']) assert.equal(parts.find((p) => p.name === name).version, '2.5.27-1ubuntu0.3', name);
        for (const name of ['libgssapi-krb5-2', 'libk5crypto3', 'libkrb5-3', 'libkrb5support0']) assert.equal(parts.find((p) => p.name === name)?.version, '1.19.2-2ubuntu0.13', name);
      }
    });

    it('differs between the two keys by libtinfo6 alone, which x64 carries and arm64 does not, the same versions of everything else', () => {
      assert.deepEqual(names('linux-x64').filter((name) => !names('linux-arm64').includes(name)), ['libtinfo6']);
      assert.deepEqual(names('linux-arm64').filter((name) => !names('linux-x64').includes(name)), []);
      const versionOf = (key, name) => tools(key).gphoto2.parts.find((p) => p.name === name).version;
      for (const name of names('linux-arm64')) assert.equal(versionOf('linux-arm64', name), versionOf('linux-x64', name), name);
    });

    it('points libgphoto2 at the set\'s own drivers (CAMLIBS and IOLIBS, below the folder of the tool), puts the library folders before the system\'s and usr/bin on PATH', () => {
      for (const key of KEYS) {
        const triplet = arch[key][3];
        assert.deepEqual(tools(key).gphoto2.run, {
          libraryPath: [`usr/lib/${triplet}`, `lib/${triplet}`],
          path: ['usr/bin'],
          env: { CAMLIBS: `${dir}/usr/lib/${triplet}/libgphoto2/2.5.27`, IOLIBS: `${dir}/usr/lib/${triplet}/libgphoto2_port/0.12.0` },
        });
      }
    });

    it('drops doc, man and locale and keeps each copyright file, with Hugin\'s limits and no program checked beyond the one it provides', () => {
      for (const key of KEYS) {
        const { gphoto2, hugin } = tools(key);
        assert.deepEqual(gphoto2.drop, ['usr/share/doc', 'usr/share/man', 'usr/share/locale']);
        assert.equal(gphoto2.keepCopyright, true);
        assert.deepEqual(gphoto2.limits, hugin.limits);
        assert.equal(Object.hasOwn(gphoto2, 'alsoChecks'), false);
      }
    });

    it('names its licences, its builder and its source, reads the six indexes of its key, and says in its note how the set was made', () => {
      for (const key of KEYS) {
        const { gphoto2 } = tools(key);
        assert.equal(gphoto2.licence, "LGPL-2.0-or-later; some camera drivers and libgphoto2's exif.c are GPL-2.0-only, GPL-2.0-or-later or GPL-3.0-or-later (libgphoto2-6's copyright file lists each)");
        assert.deepEqual(gphoto2.builtBy, { name: 'Ubuntu (the Ubuntu 22.04 packages of gphoto2 and libgphoto2)', thirdParty: true, url: 'https://launchpad.net/ubuntu/+source/libgphoto2' });
        assert.equal(gphoto2.sourceUrl, `${SNAPSHOT}pool/universe/g/gphoto2/gphoto2_2.5.27-1.dsc`);
        assert.equal(gphoto2.readOn, '2026-12-23');
        assert.deepEqual(gphoto2.sources, ['jammy', 'jammy-updates', 'jammy-security'].flatMap((suite) => ['main', 'universe'].map((component) => `${SNAPSHOT}dists/${suite}/${component}/binary-${arch[key][1]}/Packages.xz`)));
        assert.match(gphoto2.builtByNote, new RegExp(`^${COUNTS[key]} Ubuntu 22\\.04 \\(jammy\\) packages for ${arch[key][1]}, `));
        assert.match(gphoto2.builtByNote, /ubuntu:22\.04@sha256:f8094bc50f643efc04935a4bc01e4050c7e117cfaefc6653c8215aa876f7762f/);
        const IMAGES = [
          'ubuntu:22.04@sha256:f8094bc50f643efc04935a4bc01e4050c7e117cfaefc6653c8215aa876f7762f',
          'ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09',
          'debian:12@sha256:b67460dbc208490b4a9bc304fbf64bdbba683ac535343686e2fe5639eeffd9e6',
          'debian:13@sha256:db311a288aef4e4e0a3c2c1de9a948150774c7a16ac449fc117c899faff8902c',
          'fedora@sha256:a7d72ba2745b100a3351087472e5ee7b2450af7cf331e7673007e3817612839c',
        ];
        const ARCH = 'archlinux@sha256:ff915a70e9b20e35d4bd0b596df4d5955ad252c3df03b9fcc8f71890ea5ae334';
        for (const image of IMAGES) assert.ok(gphoto2.builtByNote.includes(image), `${key}: the note names ${image}`);
        assert.equal(gphoto2.builtByNote.includes(ARCH), key === 'linux-x64', `${key}: archlinux is named for x64 only`);
        assert.match(gphoto2.builtByNote, /ldd of gphoto2 and of every driver file the packages install \(27 files\) lists 72 libraries/);
        assert.match(gphoto2.builtByNote, /GLIBC_2\.35/);
        assert.match(gphoto2.builtByNote, /CAMLIBS and IOLIBS/);
        assert.match(gphoto2.builtByNote, /libncurses6 has no copyright file of its own/);
      }
    });
  });

  describe("perl: the Ubuntu 22.04 packages of Perl, which run ExifTool in the Linux app, one set per Linux key", () => {
    const SNAPSHOT = 'https://snapshot.ubuntu.com/ubuntu/20261222T000000Z/';
    const SIZES = { 'linux-x64': 10_480_652, 'linux-arm64': 10_325_174 };
    const LARGEST = { 'linux-x64': 4_796_988, 'linux-arm64': 4_696_038 };
    const PACKAGES = ['base-files', 'libbz2-1.0', 'libcrypt1', 'libdb5.3', 'libgdbm-compat4', 'libgdbm6', 'libperl5.34', 'perl-base', 'perl-modules-5.34'];
    const dir = '$' + '{dir}';
    const parts = (key) => tools(key).perl.parts;

    it('provides perl only, as a set of version 5.34.0-3ubuntu1.13 with a per-part cap above its largest part (libperl5.34)', () => {
      for (const key of KEYS) {
        const { perl } = tools(key);
        assert.deepEqual(perl.provides, ['perl'], key);
        assert.equal(perl.version, '5.34.0-3ubuntu1.13');
        assert.equal(perl.kind, 'deb-set');
        assert.equal(perl.maxBytes, 8_388_608);
        assert.equal(Math.max(...perl.parts.map((p) => p.size)), LARGEST[key]);
        assert.equal(perl.parts.find((p) => p.size === LARGEST[key]).name, 'libperl5.34');
        assert.ok(LARGEST[key] <= perl.maxBytes);
        assert.equal(perl.ships, true);
      }
    });

    it('carries nine packages (base-files among them) as pinned by the resolved set of each key: every URL on snapshot.ubuntu.com at one stamp, no two parts alike, the three of Perl at one version', () => {
      for (const key of KEYS) {
        assert.deepEqual(parts(key).map((p) => p.name), PACKAGES, key);
        assert.equal(parts(key).reduce((sum, p) => sum + p.size, 0), SIZES[key], key);
        assert.ok(parts(key).every((p) => p.url.startsWith(`${SNAPSHOT}pool/`) && p.url.endsWith(p.file.replaceAll('+', '%2B'))), 'every part is a snapshot URL');
        assert.ok(parts(key).every((p) => p.file.endsWith(p.name === 'perl-modules-5.34' ? '_all.deb' : `_${arch[key][1]}.deb`)), 'the files of this architecture, and the modules, which are the same for all');
        assert.equal(new Set(parts(key).map((p) => p.sha256)).size, parts(key).length, 'no two parts share a hash');
        for (const name of ['perl-base', 'perl-modules-5.34', 'libperl5.34']) assert.equal(parts(key).find((p) => p.name === name).version, '5.34.0-3ubuntu1.13', name);
        assert.equal(parts(key).find((p) => p.name === 'libcrypt1').version, '1:4.4.27-1');
      }
    });

    it('has the same versions on both keys, and the one file of the modules package (the same file and hash on both)', () => {
      const versions = (key) => parts(key).map((p) => `${p.name}@${p.version}`);
      assert.deepEqual(versions('linux-x64'), versions('linux-arm64'));
      const modules = (key) => parts(key).find((p) => p.name === 'perl-modules-5.34');
      assert.deepEqual(modules('linux-x64'), modules('linux-arm64'));
    });

    it("puts the set's three module folders ahead of the ones built into perl (PERL5LIB, below the folder of the tool), the library folders before the system's and usr/bin on PATH", () => {
      for (const key of KEYS) {
        const triplet = arch[key][3];
        assert.deepEqual(tools(key).perl.run, {
          libraryPath: [`usr/lib/${triplet}`, `lib/${triplet}`],
          path: ['usr/bin'],
          env: { PERL5LIB: `${dir}/usr/lib/${triplet}/perl-base:${dir}/usr/lib/${triplet}/perl/5.34:${dir}/usr/share/perl/5.34` },
        });
      }
    });

    it("drops doc, man and locale and keeps each copyright file, with Hugin's limits and no program checked beyond the one it provides", () => {
      for (const key of KEYS) {
        const { perl, hugin } = tools(key);
        assert.deepEqual(perl.drop, ['usr/share/doc', 'usr/share/man', 'usr/share/locale']);
        assert.equal(perl.keepCopyright, true);
        assert.deepEqual(perl.limits, hugin.limits);
        assert.equal(Object.hasOwn(perl, 'alsoChecks'), false);
      }
    });

    it('names its licences, its builder and its source, reads the six indexes of its key, and says in its note how the set was made', () => {
      const IMAGES = [
        'ubuntu:22.04@sha256:f8094bc50f643efc04935a4bc01e4050c7e117cfaefc6653c8215aa876f7762f',
        'ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09',
        'debian:12@sha256:b67460dbc208490b4a9bc304fbf64bdbba683ac535343686e2fe5639eeffd9e6',
        'debian:13@sha256:db311a288aef4e4e0a3c2c1de9a948150774c7a16ac449fc117c899faff8902c',
        'fedora@sha256:a7d72ba2745b100a3351087472e5ee7b2450af7cf331e7673007e3817612839c',
      ];
      const ARCH = 'archlinux@sha256:ff915a70e9b20e35d4bd0b596df4d5955ad252c3df03b9fcc8f71890ea5ae334';
      for (const key of KEYS) {
        const { perl } = tools(key);
        assert.equal(perl.licence, 'GPL-1.0-or-later OR Artistic-1.0-Perl');
        assert.deepEqual(perl.builtBy, { name: 'Ubuntu (the Ubuntu 22.04 packages of Perl)', thirdParty: true, url: 'https://launchpad.net/ubuntu/+source/perl' });
        assert.equal(perl.sourceUrl, `${SNAPSHOT}pool/main/p/perl/perl_5.34.0-3ubuntu1.13.dsc`);
        assert.equal(perl.readOn, '2026-12-23');
        assert.deepEqual(perl.sources, ['jammy', 'jammy-updates', 'jammy-security'].flatMap((suite) => ['main', 'universe'].map((component) => `${SNAPSHOT}dists/${suite}/${component}/binary-${arch[key][1]}/Packages.xz`)));
        assert.match(perl.builtByNote, new RegExp(`^9 Ubuntu 22\\.04 \\(jammy\\) packages for ${arch[key][1]}, `));
        for (const image of IMAGES) assert.ok(perl.builtByNote.includes(image), `${key}: the note names ${image}`);
        assert.equal(perl.builtByNote.includes(ARCH), key === 'linux-x64', `${key}: archlinux is named for x64 only`);
        assert.match(perl.builtByNote, /ldd of perl and of every compiled module the packages install \(64 files\) lists 8 libraries/);
        assert.match(perl.builtByNote, /libc\.so\.6, libm\.so\.6 and libz\.so\.1/);
        assert.match(perl.builtByNote, /GLIBC_2\.35/);
        assert.match(perl.builtByNote, /PERL5LIB/);
        assert.match(perl.builtByNote, /a Perl of the system is never mixed in/);
      }
    });

    it('says nothing in its note that a public file may not say: no number of a decision, a task or a sprint', () => {
      for (const key of KEYS) assert.doesNotMatch(tools(key).perl.builtByNote, /\b(?:R\d{3,4}|D\d{2,3}|Task \d+|[Ss]print \d+)\b/);
    });
  });

  describe('base-files: the common licence texts the copyright files of a set point to, one part in each set of each key', () => {
    const URL_OF = (file) => `https://snapshot.ubuntu.com/ubuntu/20261222T000000Z/pool/main/b/base-files/${file}`;
    /** base-files of the set's own release (focal for Hugin's, jammy for the others), as the Ubuntu index of the snapshot lists it. */
    const BASE = {
      focal: {
        'linux-x64': { version: '11ubuntu5.8', file: 'base-files_11ubuntu5.8_amd64.deb', sha256: 'f92bb87ad4347c4b9c33c3e4f013a483ac637d65e56d330f429b0be7c1739a74', size: 60_332 },
        'linux-arm64': { version: '11ubuntu5.8', file: 'base-files_11ubuntu5.8_arm64.deb', sha256: 'd1217a4e1cb5c984ca1d92e8b16c71934b2e66831c3d7052f4d586cb4b3278f9', size: 60_188 },
      },
      jammy: {
        'linux-x64': { version: '12ubuntu4.7', file: 'base-files_12ubuntu4.7_amd64.deb', sha256: '543f50e12da693710e1d606af61029fa599cde7eb0eaee2c0e34fa47848f4533', size: 61_894 },
        'linux-arm64': { version: '12ubuntu4.7', file: 'base-files_12ubuntu4.7_arm64.deb', sha256: 'efeb75569bd6b3dae48094109c95f02d057cf5178c090c1a13670c613b101ec1', size: 61_798 },
      },
    };
    const RELEASE = { hugin: 'focal', gphoto2: 'jammy', perl: 'jammy' };

    it('is a part with the exact pinned values of its release and architecture, and the one folder it keeps, in every set of both keys', () => {
      for (const key of KEYS) {
        for (const [name, release] of Object.entries(RELEASE)) {
          const wanted = BASE[release][key];
          const base = tools(key)[name].parts.find((p) => p.name === 'base-files');
          assert.deepEqual(base, { name: 'base-files', version: wanted.version, file: wanted.file, url: URL_OF(wanted.file), sha256: wanted.sha256, size: wanted.size, keep: ['usr/share/common-licenses'] }, `${key}/${name}`);
        }
      }
    });

    it('is the first part of its set (the parts are in name order), and the only part of a set that has a keep', () => {
      for (const key of KEYS) {
        for (const name of Object.keys(RELEASE)) {
          const { parts } = tools(key)[name];
          assert.equal(parts[0].name, 'base-files', `${key}/${name}`);
          assert.deepEqual(parts.filter((p) => p.keep !== undefined).map((p) => p.name), ['base-files'], `${key}/${name}`);
        }
      }
    });

    it('is within every per-part cap, and is no larger than the largest part the set already had', () => {
      for (const key of KEYS) {
        for (const name of Object.keys(RELEASE)) {
          const { parts, maxBytes } = tools(key)[name];
          const base = parts.find((p) => p.name === 'base-files');
          assert.ok(base.size <= maxBytes, `${key}/${name}`);
          assert.ok(base.size < Math.max(...parts.map((p) => p.size)), `${key}/${name}`);
        }
      }
    });

    it('keeps the copyright files of the set and asks no licenceFiles of it', () => {
      for (const key of KEYS) {
        for (const name of Object.keys(RELEASE)) {
          assert.equal(tools(key)[name].keepCopyright, true, `${key}/${name}`);
          assert.equal(tools(key)[name].licenceFiles, undefined, `${key}/${name}`);
        }
      }
    });

    it('says in the note of each set how many packages it has with base-files, and that it is there for its common licence texts only', () => {
      for (const key of KEYS) {
        for (const name of Object.keys(RELEASE)) {
          const { builtByNote, parts } = tools(key)[name];
          assert.match(builtByNote, new RegExp(`^${parts.length} Ubuntu`), `${key}/${name}`);
          assert.match(builtByNote, /base-files of (?:focal|jammy), which is there for its common licence texts only \(usr\/share\/common-licenses, the one folder its keep holds; the copyright files of the other packages point to those texts\)/, `${key}/${name}`);
          assert.ok(builtByNote.includes(name === 'hugin' ? 'base-files of focal' : 'base-files of jammy'), `${key}/${name} names its own release`);
        }
      }
    });
  });

  describe('the texts of the Linux tools that are not sets', () => {
    const win = () => real.platforms['win32-x64'].tools;

    it('downloads rclone\'s, restic\'s and dnglab\'s texts as Windows does (the same project, tag, file, hash and size)', () => {
      for (const key of KEYS) {
        for (const name of ['rclone', 'restic', 'dnglab']) {
          assert.deepEqual(tools(key)[name].licenceFiles, win()[name].licenceFiles, `${key}/${name}`);
          assert.equal(tools(key)[name].licenceFiles.length, 1, `${key}/${name}`);
          assert.ok(tools(key)[name].licenceFiles[0].url.includes(`/v${tools(key)[name].version}/`), `${key}/${name}: the URL names the version`);
        }
      }
    });

    it('keeps ffmpeg\'s own LICENSE.txt, the one file of the archive its entry already keeps', () => {
      for (const key of KEYS) {
        const { ffmpeg } = tools(key);
        assert.deepEqual(ffmpeg.licenceFiles, [{ kept: 'LICENSE.txt' }], key);
        assert.ok(ffmpeg.files.some((f) => f.to === 'LICENSE.txt'), `${key}: the file is one the entry keeps`);
      }
    });

    it('gives a bz2 tool a download and never a kept file (it unpacks one program)', () => {
      for (const key of KEYS) assert.equal(tools(key).restic.licenceFiles[0].kept, undefined, key);
    });
  });

  it('adds snapshot.debian.org and snapshot.ubuntu.com to both host lists, and the lists stay short', () => {
    for (const host of ['snapshot.debian.org', 'snapshot.ubuntu.com']) {
      assert.ok(real.allowedHosts.includes(host), host);
      assert.ok(real.redirectHosts.includes(host), host);
    }
    assert.ok(real.redirectHosts.length <= 5);
  });
});
