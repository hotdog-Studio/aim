// Tests for the real-tool lane's tool list and loud assert: scripts/lane-tools.mjs, scripts/assert-lane-tools.mjs and
// scripts/lane-image.mjs. The docker side (building and running the image) is proven by `corepack pnpm preflight:lane` and Jenkins.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import process from 'node:process';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { checkTools, pinsOf } from './assert-lane-tools.mjs';
import { CONTEXT_FILES, createdAtMs, ensureLaneImage, FETCH_FILES, KEEP_TAGS, laneDockerfile, laneTag, MIN_AGE_MS, pinsDockerfile, staleTags, TOOLS_DIR } from './lane-image.mjs';
import { parseArgs } from './tools-fetch.mjs';
import { ascmhlVersion, BUNDLE_ONLY_PROBES, dockerfilePin, immichClosure, immichPinProblems, LINUX_ONLY_PROBES, probesFor, probesForBundle, probesForHost, toolSteps, WINDOWS_TOOL_GROUPS, windowsDocsLine } from './lane-tools.mjs';

const ROOT = join(import.meta.dirname, '..');
const dockerfile = readFileSync(join(ROOT, 'Dockerfile'), 'utf8');
const requirements = readFileSync(join(ROOT, 'scripts', 'ascmhl-requirements.txt'), 'utf8');
const PINS = pinsOf(dockerfile, requirements);

/** A tool that answers `stdout` and exits 0. */
const answers = (stdout, status = 0) => ({ status, stdout, stderr: '' });
const NOT_FOUND = { error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }), status: null, stdout: '', stderr: '' };

/** What a healthy image answers to every probe, by command. */
const HEALTHY = {
  rclone: `rclone v${PINS.rclone}\n- os/version: debian`,
  restic: `restic ${PINS.restic} compiled with go`,
  dnglab: `dnglab ${PINS.dnglab}`,
  immich: `${PINS.immich}\n`,
  ffmpeg: 'ffmpeg version 5.1.6',
  ffprobe: 'ffprobe version 5.1.6',
  'heif-enc': 'x265 HEVC encoder',
  align_image_stack: 'align_image_stack: align overlapping images',
  enfuse: 'enfuse 4.2',
  enblend: 'enblend 4.2',
  pto_gen: 'pto_gen: generate project file from images',
  cpfind: "Hugin's cpfind 2022.0.0",
  cpclean: 'cpclean: remove wrong control points',
  autooptimiser: 'autooptimiser: optimize image positions',
  pano_modify: 'pano_modify: change output parameters',
  hugin_executor: 'usage',
  ascmhl: `ascmhl, version ${PINS.ascmhl}`,
  'ascmhl-debug': 'usage',
};
const healthy = (cmd) => answers(HEALTHY[cmd] ?? '');

describe('the lane tools', () => {
  it('reads every pin the install steps and the probes need from the repo (a missing pin would make a step test an empty string)', () => {
    for (const [name, value] of Object.entries(PINS)) assert.ok(value !== undefined && value !== '', `${name} has no pin`);
    for (const name of ['RCLONE_VERSION', 'DNGLAB_VERSION', 'DNGLAB_SHA256_AMD64', 'RESTIC_VERSION', 'RESTIC_SHA256_AMD64', 'IMMICH_CLI_VERSION']) {
      assert.ok(dockerfilePin(dockerfile, name), `the Dockerfile has no ARG ${name}=`);
    }
    // The image installs the same CLI release the lane tests.
    assert.ok(dockerfile.includes('@immich/cli@${IMMICH_CLI_VERSION}'));
  });

  it('installs the Immich CLI at its pin, and fails the install when it is not that version', () => {
    const steps = toolSteps(PINS.ascmhl).join('\n');
    assert.ok(steps.includes('npm install -g "@immich/cli@$IMMICH_CLI_VERSION"'));
    assert.ok(steps.includes('immich --version | grep -qx "$IMMICH_CLI_VERSION"'));
    assert.ok(steps.includes(`Version: ${PINS.ascmhl}`));
  });

  describe('the Immich CLI that ships with AIM: one pin', () => {
    const workerPackage = JSON.parse(readFileSync(join(ROOT, 'apps', 'worker', 'package.json'), 'utf8'));
    const lockText = readFileSync(join(ROOT, 'pnpm-lock.yaml'), 'utf8');
    const pin = dockerfilePin(dockerfile, 'IMMICH_CLI_VERSION');

    it('is the same release in the Dockerfile’s ARG, the worker’s package.json (exact, no range) and the lockfile: nothing to fix', () => {
      assert.match(pin, /^\d+\.\d+\.\d+$/);
      assert.equal(workerPackage.dependencies['@immich/cli'], pin);
      assert.deepEqual(immichPinProblems({ dockerfile, workerPackage, lockText }), []);
    });

    it('fails when the two differ, when the dependency is a range, and when the lockfile resolves another release', () => {
      const other = { ...workerPackage, dependencies: { ...workerPackage.dependencies, '@immich/cli': '3.3.4' } };
      assert.match(immichPinProblems({ dockerfile, workerPackage: other, lockText }).join('\n'), /3\.3\.4.*IMMICH_CLI_VERSION=3\.3\.5|IMMICH_CLI_VERSION=3\.3\.5.*3\.3\.4/);
      for (const range of [`^${pin}`, `~${pin}`, '>=3', 'latest', `${pin} - 3.9.0`]) {
        const ranged = { ...workerPackage, dependencies: { ...workerPackage.dependencies, '@immich/cli': range } };
        assert.match(immichPinProblems({ dockerfile, workerPackage: ranged, lockText }).join('\n'), /exact/, range);
      }
      const bumped = dockerfile.replace(`ARG IMMICH_CLI_VERSION=${pin}`, 'ARG IMMICH_CLI_VERSION=3.4.0');
      assert.match(immichPinProblems({ dockerfile: bumped, workerPackage, lockText }).join('\n'), /3\.4\.0/);
      const relocked = lockText.replaceAll(`'@immich/cli@${pin}'`, `'@immich/cli@3.3.4'`);
      assert.match(immichPinProblems({ dockerfile, workerPackage, lockText: relocked }).join('\n'), /lockfile/);
      assert.match(immichPinProblems({ dockerfile: 'FROM x\n', workerPackage, lockText }).join('\n'), /IMMICH_CLI_VERSION/);
      assert.match(immichPinProblems({ dockerfile, workerPackage: { dependencies: {} }, lockText }).join('\n'), /no @immich\/cli dependency/);
    });

    it('keeps the line the lane’s sed reads (ARG IMMICH_CLI_VERSION=<version>, once, at the start of a line)', () => {
      const lines = dockerfile.split('\n').filter((line) => line.startsWith('ARG IMMICH_CLI_VERSION='));
      assert.deepEqual(lines, [`ARG IMMICH_CLI_VERSION=${pin}`]);
    });

    it('brings in only npm registry packages: the CLI and its closure each have a registry integrity hash, no tarball URL, git or folder source', () => {
      const closure = immichClosure(lockText);
      assert.ok(closure.length > 1, 'the CLI has dependencies');
      assert.ok(closure.includes(`@immich/cli@${pin}`));
      for (const entry of closure) {
        const { resolution } = parseYaml(lockText).packages[entry];
        assert.match(resolution.integrity ?? '', /^sha512-[A-Za-z0-9+/]+=*$/, entry);
        assert.deepEqual(Object.keys(resolution), ['integrity'], `${entry} names another source: ${JSON.stringify(resolution)}`);
      }
    });
  });

  it('has a probe for every command the suites need, each answering on a healthy image', () => {
    const probes = probesFor(PINS);
    assert.deepEqual(
      checkTools(probes, (cmd) => healthy(cmd)).filter((r) => !r.ok),
      [],
    );
    for (const tool of ['rclone', 'restic', 'dnglab', 'immich', 'ffmpeg', 'ffprobe', 'heif-enc', 'enfuse', 'enblend', 'hugin_executor', 'ascmhl-debug']) {
      assert.ok(probes.some((p) => p.cmd === tool), `no probe for ${tool}`);
    }
  });
});

describe('assert-lane-tools (a missing tool is a red build, never a skip)', () => {
  it('fails for each tool that is missing, naming exactly that tool', () => {
    for (const probe of probesFor(PINS)) {
      const results = checkTools(probesFor(PINS), (cmd) => (cmd === probe.cmd ? NOT_FOUND : healthy(cmd)));
      const bad = results.filter((r) => !r.ok);
      assert.deepEqual(
        bad.map((r) => r.name),
        [probe.name],
        `with only ${probe.name} missing`,
      );
      assert.match(bad[0].problem, /not found/);
    }
  });

  it('fails a tool that is there but not the pinned release, or that answers something else', () => {
    const wrongRclone = checkTools(probesFor(PINS), (cmd) => (cmd === 'rclone' ? answers('rclone v1.0.0') : healthy(cmd)));
    assert.deepEqual(wrongRclone.filter((r) => !r.ok).map((r) => r.name), ['rclone']);
    const wrongImmich = checkTools(probesFor(PINS), (cmd) => (cmd === 'immich' ? answers('2.0.0\n') : healthy(cmd)));
    assert.deepEqual(wrongImmich.filter((r) => !r.ok).map((r) => r.name), ['immich']);
    const crashing = checkTools(probesFor(PINS), (cmd) => (cmd === 'ffmpeg' ? answers('ffmpeg version 5', 1) : healthy(cmd)));
    assert.match(crashing.find((r) => r.name === 'ffmpeg').problem, /exited 1/);
  });

  it('takes the pinned release and not a longer version that starts with it', () => {
    const only = (cmd, out) => checkTools(probesFor(PINS), (c) => (c === cmd ? answers(out) : healthy(c))).filter((r) => !r.ok).map((r) => r.name);
    assert.deepEqual(only('rclone', `rclone v${PINS.rclone}0\n`), ['rclone']);
    assert.deepEqual(only('rclone', `rclone v${PINS.rclone}.1\n`), ['rclone']);
    assert.deepEqual(only('rclone', `rclone v${PINS.rclone}`), []);
    assert.deepEqual(only('restic', `restic ${PINS.restic}0 compiled`), ['restic']);
    assert.deepEqual(only('dnglab', `dnglab ${PINS.dnglab}1`), ['dnglab']);
    assert.deepEqual(only('ascmhl', `ascmhl, version ${PINS.ascmhl}.3\n`), ['ascmhl']);
    assert.deepEqual(only('ascmhl', `ascmhl, version 1${PINS.ascmhl}\n`), ['ascmhl']);
    assert.deepEqual(only('ascmhl', `ascmhl, version ${PINS.ascmhl}\n`), []);
  });

  it('fails a probe whose pin is not there instead of passing it', () => {
    const noPins = checkTools(probesFor({}), (cmd) => healthy(cmd));
    assert.deepEqual(
      noPins.filter((r) => !r.ok).map((r) => r.name),
      ['rclone', 'restic', 'dnglab', 'immich', 'ascmhl'],
    );
  });

  describe('as a program, on a machine with none of the tools', () => {
    let empty;
    before(async () => {
      empty = await mkdtemp(join(tmpdir(), 'aim-lane-path-'));
    });
    after(async () => {
      await rm(empty, { recursive: true, force: true });
    });

    it('exits 1 and lists every tool', { timeout: 30_000 }, async () => {
      // PATH under every spelling Windows may give it, so the one set below is the only one.
      const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
      const child = spawn(process.execPath, [join(ROOT, 'scripts', 'assert-lane-tools.mjs')], { env: { ...base, PATH: empty }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (c) => (stdout += c));
      child.stderr.setEncoding('utf8').on('data', (c) => (stderr += c));
      const code = await new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('exit', resolve);
      });
      assert.equal(code, 1, stderr);
      for (const { name } of probesFor(PINS)) assert.ok(stdout.includes(`MISSING  ${name}:`), `${name} not reported: ${stdout}`);
      assert.match(stderr, /never skips a tool, it fails/);
    });
  });
});

describe('the lane image', () => {
  const files = (over = {}) => new Map(CONTEXT_FILES.map((f) => [f, `content of ${f}`]).concat(Object.entries(over)));

  it('is built from the tools, then the dependencies, and runs as the unprivileged node user', () => {
    const text = laneDockerfile('1.2');
    assert.ok(text.startsWith('FROM node:24-bookworm-slim\n'));
    assert.ok(text.indexOf('install -y -qq --no-install-recommends perl') < text.indexOf('USER node'));
    assert.ok(text.indexOf('USER node') < text.indexOf('pnpm install --frozen-lockfile'));
    assert.ok(text.includes('rm -rf /w/Dockerfile /w/scripts'), 'the files the tool steps read must not stay in /w');
    assert.ok(text.includes("Version: 1.2'"));
    assert.ok(text.endsWith('\n'));
  });

  it("installs xz-utils and bzip2, the programs tools:fetch unpacks the Linux kinds with (tar, gzip and dpkg-deb are Debian's base), in the one apt step the image and preflight:linux share", () => {
    const install = (text) => text.split('\n').flatMap((line) => line.split(' && ')).find((step) => /apt-get .* install -y/.test(step));
    for (const step of [install(laneDockerfile('1.2')), toolSteps('1.2').find((s) => /apt-get .* install -y/.test(s))]) {
      const packages = step.split(/\s+/);
      for (const wanted of ['xz-utils', 'bzip2']) assert.ok(packages.includes(wanted), `${wanted} is in ${step}`);
    }
  });

  it('bounds both apt steps of the tools layer, as the desktop layer does: three retries and a 30 second time-out for http and https, so that a stalled mirror ends the step', () => {
    const apt = toolSteps('1.2').filter((step) => step.startsWith('apt-get ') || step.includes(' apt-get '));
    assert.equal(apt.length, 2, 'the update and the install');
    for (const step of apt) {
      for (const bound of ['Acquire::Retries=3', 'Acquire::http::Timeout=30', 'Acquire::https::Timeout=30']) assert.ok(step.includes('-o ' + bound), `${bound} in ${step.slice(0, 80)}`);
    }
    assert.ok(apt[0].includes(' update '));
    assert.ok(apt[1].includes(' install -y '));
  });

  it('is tagged by a hash of the lane Dockerfile and every file it is built from: any change is a new image, nothing else is', () => {
    const docker = laneDockerfile('1.2');
    const base = laneTag(docker, files());
    assert.match(base, /^aim-lane-test:[0-9a-f]{12}$/);
    assert.equal(laneTag(docker, files()), base);
    for (const file of CONTEXT_FILES) {
      assert.notEqual(laneTag(docker, files({ [file]: 'changed' })), base, `${file} is not in the hash`);
    }
    assert.notEqual(laneTag(laneDockerfile('1.3'), files()), base);
    assert.equal(laneTag(docker, files({ 'README.md': 'unrelated' })), base);
  });

  describe('the tools tools:fetch puts in the image', () => {
    const text = laneDockerfile('1.2');
    const lines = text.split('\n');
    const fetchLine = lines.find((l) => l.startsWith('RUN ') && l.includes('tools-fetch.mjs'));

    it('are fetched for the image\'s own architecture into /opt/aim-tools/linux-<arch> as root, after the tool steps and before the node user, then checked against the glibc floor, and either failing fails the build', () => {
      assert.equal(TOOLS_DIR, '/opt/aim-tools');
      assert.ok(fetchLine.startsWith('RUN set -eu && '), 'a failing step ends the build');
      assert.ok(!fetchLine.includes('||') && !fetchLine.includes(';'), 'nothing swallows a failure');
      const steps = fetchLine.slice('RUN '.length).split(' && ');
      assert.deepEqual(steps, [
        'set -eu',
        'dir=/opt/aim-tools/linux-$(node -p process.arch)',
        'mkdir -p /opt/aim-tools',
        'node /w/scripts/tools-fetch.mjs --to="$dir"',
        'node /w/scripts/elf-needs.mjs "$dir"',
        'chmod -R a+rX /opt/aim-tools',
        'rm -rf /w/scripts',
      ]);
      const argument = steps[3].split(' ').at(-1).replace('"$dir"', '/opt/aim-tools/linux-x64');
      assert.deepEqual(parseArgs([argument]), { options: { to: resolve('/opt/aim-tools/linux-x64') } }, 'the command line the step writes is one tools:fetch takes (--to=<folder>, with the equals sign)');
      assert.ok(text.indexOf('install -y -qq --no-install-recommends perl') < text.indexOf(fetchLine), 'after the tool steps (xz and bzip2 are installed by then)');
      assert.ok(fetchLine.indexOf('tools-fetch.mjs') < fetchLine.indexOf('elf-needs.mjs'), 'the floor check runs on what was fetched');
      assert.ok(text.indexOf(fetchLine) < text.indexOf('USER node'), 'root writes /opt/aim-tools');
      assert.ok(!text.includes('ENV AIM_BUNDLED_TOOLS_DIR'), 'the image\'s own tools stay what the first pass finds on PATH: the second pass sets the folder');
    });

    it('copies, for the fetch and the floor check, exactly the files the tag hash covers: the manifest and every script they load', () => {
      const copy = lines.find((l) => l.startsWith('COPY scripts/tools-manifest.json '));
      assert.ok(copy.endsWith(' /w/scripts/'), copy);
      assert.deepEqual(copy.slice('COPY '.length, -' /w/scripts/'.length).split(' '), FETCH_FILES);
      assert.ok(lines.indexOf(copy) < lines.indexOf(fetchLine));
      for (const file of FETCH_FILES) assert.ok(CONTEXT_FILES.includes(file), `${file} is not in the hash`);
    });

    it('are the manifest and the whole import closure of tools-fetch.mjs and elf-needs.mjs (a script they gain is found here, and enters the hash)', () => {
      const seen = new Set();
      const walk = (rel) => {
        if (seen.has(rel)) return;
        seen.add(rel);
        const source = readFileSync(join(ROOT, rel), 'utf8');
        for (const m of source.matchAll(/^(?:import|export)\b[^;]*?\bfrom\s+'([^']+)'/gm)) {
          if (m[1].startsWith('.')) walk(posix.join(posix.dirname(rel), m[1]));
          else assert.ok(m[1].startsWith('node:'), `${rel} imports the package ${m[1]}, which the image does not have at this step`);
        }
      };
      walk('scripts/tools-fetch.mjs');
      walk('scripts/elf-needs.mjs');
      assert.deepEqual([...FETCH_FILES].sort((a, b) => a.localeCompare(b)), [...seen, 'scripts/tools-manifest.json'].sort((a, b) => a.localeCompare(b)));
    });

    it('loads no file that changes for reasons that are not the fetch\'s: not the supervisor, the lane\'s tool list or the licence scan (each change of those would download all 110 files again)', () => {
      for (const volatile of ['scripts/start.mjs', 'scripts/lane-tools.mjs', 'scripts/third-party.mjs', 'scripts/lane-image.mjs', 'scripts/lane-run.mjs']) assert.ok(!FETCH_FILES.includes(volatile), `${volatile} is in the hash of the image`);
    });

    it('takes the creation-time conversion and the two pin readers from small modules of their own; the supervisor keeps its own copy of the text (it ships as one file) and the lane\'s tool list exports the readers as before', async () => {
      const ticks = await import('./cim-ticks.mjs');
      const start = await import('./start.mjs');
      assert.equal(start.CIM_UTC_TICKS, ticks.CIM_UTC_TICKS, 'the two copies of the conversion are one text');
      assert.match(ticks.CIM_UTC_TICKS, /^\$t=''; if \(\$s\)/);
      const pins = await import('./pin-readers.mjs');
      assert.equal(ascmhlVersion, pins.ascmhlVersion);
      assert.equal(dockerfilePin, pins.dockerfilePin);
      assert.equal(pins.dockerfilePin('ARG A=1\nARG B=2\n', 'B'), '2');
      assert.equal(pins.ascmhlVersion('ascmhl==1.2 --hash=sha256:00\n'), '1.2');
    });

    it('make a new image when the manifest or any script of the fetch changes, and the same image when none does (the hash is stable)', () => {
      const docker = laneDockerfile('1.2');
      const base = laneTag(docker, files());
      assert.equal(laneTag(laneDockerfile('1.2'), files()), base);
      for (const file of FETCH_FILES) assert.notEqual(laneTag(docker, files({ [file]: 'changed' })), base, `${file} is not in the hash`);
      assert.notEqual(laneTag(docker, files({ 'scripts/tools-manifest.json': 'content of scripts/tools-manifest.json, one pin bumped' })), base);
      assert.equal(laneTag(docker, files({ 'scripts/lane-run.mjs': 'a script the fetch does not load' })), base);
    });

    it('are read from the tree the run tests, file by file, when the image is built', async () => {
      const calls = [];
      const runner = {
        runSync: (cmd, args) => {
          calls.push([cmd, ...args]);
          return { status: 0, stdout: args[1]?.endsWith('ascmhl-requirements.txt') ? 'ascmhl==1.2 --hash=sha256:00\n' : `text of ${args[1]}\nARG RCLONE_VERSION=1\n` };
        },
        run: () => Promise.resolve({ code: 0, output: '' }),
      };
      await ensureLaneImage({ runner, tree: 'TREE', log: () => undefined, now: 0 });
      const shown = calls.filter((c) => c[0] === 'git').map((c) => c[2]);
      for (const file of FETCH_FILES) assert.ok(shown.includes(`TREE:${file}`), `${file} is not read from the tree`);
    });
  });

  describe('the lane image after the Linux desktop app', () => {
    const text = laneDockerfile('1.2');
    const lines = text.split('\n');

    it('has no apt step of its own after the tools: the desktop app\'s libraries, its virtual display, the drive tools and the packager\'s cache are not in it', () => {
      const fetchAt = lines.findIndex((l) => l.startsWith('RUN ') && l.includes('tools-fetch.mjs'));
      assert.ok(fetchAt > 0);
      assert.deepEqual(lines.slice(fetchAt + 1).filter((l) => l.includes('apt-get')), [], 'no apt step after the fetch of the tools');
      for (const gone of ['xvfb', 'xauth', 'x11-utils', 'libgtk-3-0', 'libgbm1', 'udisks2', 'packager', 'fetch-packager']) assert.ok(!text.includes(gone), `${gone} is in the lane image`);
    });

    it('is in the hash through the Dockerfile text, and the build, the packager\'s configuration and the lane\'s own scripts are not in it', () => {
      const docker = laneDockerfile('1.2');
      const base = laneTag(docker, files());
      for (const unrelated of ['scripts/build-desktop.mjs', 'apps/desktop/electron-builder.config.mjs', 'apps/desktop/packager-pins.mjs', 'scripts/lane-image.mjs']) {
        assert.ok(!CONTEXT_FILES.includes(unrelated), `${unrelated} is in the hash of the image`);
        assert.equal(laneTag(docker, files({ [unrelated]: 'changed' })), base, unrelated);
      }
      assert.equal(laneTag(laneDockerfile('1.2'), files()), base);
    });
  });

  it('names no test file that does not exist: the tests of the image\'s text and hash are in scripts/lane-tools.test.mjs', () => {
    const source = readFileSync(join(ROOT, 'scripts', 'lane-image.mjs'), 'utf8');
    assert.ok(!source.includes('lane-image.test.mjs'), 'scripts/lane-image.test.mjs does not exist');
    assert.match(source, /scripts\/lane-tools\.test\.mjs/);
  });

  describe('removing old images', () => {
    const NOW = Date.parse('2026-11-20T12:00:00Z');
    const at = (tag, created) => `${tag}\t${created}`;
    const OLD = '2026-11-01 10:00:00 +0000 GMT';
    const FRESH = '2026-11-19 10:00:00 +0000 GMT';
    const listing = [
      at('aim-lane-test:d', FRESH),
      at('aim:latest', OLD),
      at('aim-lane-test:c', FRESH),
      at('aim-lane-test:b', OLD),
      at('aim-lane-test:a', OLD),
      at('aim-lane-test:<none>', OLD),
      '',
    ].join('\n');

    it('removes the old tags past the newest three of its own repository, and no other image', () => {
      assert.equal(KEEP_TAGS, 3);
      assert.deepEqual(staleTags(listing, KEEP_TAGS, NOW), ['aim-lane-test:a']);
      assert.deepEqual(staleTags(listing, 1, NOW), ['aim-lane-test:b', 'aim-lane-test:a']);
      assert.deepEqual(staleTags('aim:latest\n', KEEP_TAGS, NOW), []);
    });

    it('keeps an image younger than a week even outside the newest three (a build may have just found it cached), and one whose date it cannot read', () => {
      const young = [at('aim-lane-test:d', FRESH), at('aim-lane-test:c', FRESH), at('aim-lane-test:b', FRESH), at('aim-lane-test:a', FRESH)].join('\n');
      assert.deepEqual(staleTags(young, KEEP_TAGS, NOW), []);
      assert.deepEqual(staleTags(young, KEEP_TAGS, NOW + MIN_AGE_MS), ['aim-lane-test:a']);
      assert.deepEqual(staleTags(['aim-lane-test:b', 'aim-lane-test:a'].join('\n'), 1, NOW), []);
      assert.ok(Number.isNaN(createdAtMs('yesterday')));
      assert.equal(createdAtMs('2026-11-11 13:54:30 +0000 GMT'), Date.parse('2026-11-11T13:54:30Z'));
    });
  });

  it('puts only the version pins of the repo Dockerfile into the image, so an edit elsewhere in it rebuilds nothing', () => {
    const excerpt = pinsDockerfile(dockerfile);
    assert.ok(excerpt.includes('ARG IMMICH_CLI_VERSION='));
    assert.ok(excerpt.includes('ARG DNGLAB_SHA256_ARM64='));
    assert.ok(!excerpt.includes('FROM '));
    for (const name of ['RCLONE_VERSION', 'DNGLAB_VERSION', 'RESTIC_VERSION', 'IMMICH_CLI_VERSION']) assert.equal(dockerfilePin(excerpt, name), PINS[name.split('_')[0].toLowerCase()]);
    assert.equal(pinsDockerfile(`${dockerfile}\n# a new comment\nRUN echo hi\n`), excerpt);
    assert.notEqual(pinsDockerfile(dockerfile.replace('ARG RCLONE_VERSION=', 'ARG RCLONE_VERSION=9')), excerpt);
  });

  describe('ensureLaneImage with a runner of its own', () => {
    const ASC = 'ascmhl==1.2 --hash=sha256:00\n';
    /** git shows a file per path; docker answers what `docker` is told to by `dockerAnswers`. */
    function fakeRunner(dockerAnswers) {
      const calls = [];
      const runSync = (cmd, args) => {
        calls.push([cmd, ...args]);
        if (cmd === 'git') return { status: 0, stdout: args[1].endsWith('ascmhl-requirements.txt') ? ASC : `text of ${args[1]}\nARG RCLONE_VERSION=1\n` };
        return dockerAnswers(args) ?? { status: 0, stdout: '' };
      };
      const run = (cmd, args) => {
        calls.push([cmd, ...args]);
        return Promise.resolve({ code: dockerAnswers(['build']) ?.code ?? 0, output: '' });
      };
      return { calls, runner: { runSync, run } };
    }
    const NOW = Date.parse('2026-12-31T00:00:00Z');
    const dockerCalls = (calls, verb) => calls.filter(([cmd, v]) => cmd === 'docker' && v === verb);

    it('builds nothing when the image for the tree is there, and says which', async () => {
      const { calls, runner } = fakeRunner(() => undefined);
      const lines = [];
      const tag = await ensureLaneImage({ runner, tree: 'TREE', log: (l) => lines.push(l), now: NOW });
      assert.match(tag, /^aim-lane-test:[0-9a-f]{12}$/);
      assert.equal(dockerCalls(calls, 'build').length, 0);
      assert.ok(lines[0].includes('is cached'));
      assert.ok(calls.some((c) => c[0] === 'git' && c[2] === `TREE:Dockerfile`));
    });

    it('builds it from a context of the tree files when it is not there, then removes the old images and only those', async () => {
      const listing = [
        'aim-lane-test:new\t2026-12-30 00:00:00 +0000 GMT',
        'aim-lane-test:b\t2026-12-29 00:00:00 +0000 GMT',
        'aim-lane-test:a\t2026-12-28 00:00:00 +0000 GMT',
        'aim-lane-test:old\t2026-01-01 00:00:00 +0000 GMT',
      ].join('\n');
      const { calls, runner } = fakeRunner((args) => {
        if (args[0] === 'image' && args[1] === 'inspect') return { status: 1, stdout: '' };
        if (args[0] === 'image' && args[1] === 'ls') return { status: 0, stdout: listing };
        return undefined;
      });
      const tag = await ensureLaneImage({ runner, tree: 'TREE', log: () => undefined, now: NOW });
      const [build] = dockerCalls(calls, 'build');
      assert.deepEqual(build.slice(1, 4), ['build', '-t', tag]);
      assert.deepEqual(
        dockerCalls(calls, 'image').filter((c) => c[2] === 'rm').map((c) => c[3]),
        ['aim-lane-test:old'],
      );
    });

    it('fails with the build’s exit code when the build fails, and with git’s message when a file is not in the tree', async () => {
      const failing = fakeRunner((args) => {
        if (args[0] === 'image' && args[1] === 'inspect') return { status: 1 };
        return args[0] === 'build' ? { code: 7 } : undefined;
      });
      await assert.rejects(ensureLaneImage({ runner: failing.runner, tree: 'TREE', log: () => undefined }), /docker build of aim-lane-test:[0-9a-f]+ failed with exit 7/);
      const runner = { runSync: () => ({ status: 128, stdout: '', stderr: 'fatal: path not in tree' }), run: () => Promise.resolve({ code: 0 }) };
      await assert.rejects(ensureLaneImage({ runner, tree: 'TREE', log: () => undefined }), /git show TREE:Dockerfile failed: fatal: path not in tree/);
    });

  });

  it('reads the ASC MHL pin like the lane always did', () => {
    assert.equal(ascmhlVersion(requirements), PINS.ascmhl);
    assert.equal(ascmhlVersion('# nothing'), undefined);
  });
});

describe('the Windows tools list: docs/deploy.md, the install groups, TOOL_NEEDS and the lane probes agree', async () => {
  const deploy = readFileSync(join(ROOT, 'docs', 'deploy.md'), 'utf8');
  const { HELPER_TOOL, allNeeds, toolNames } = await import(pathToFileURL(join(ROOT, 'apps', 'worker', 'src', 'tool-needs.ts')).href);
  /** The lines of the "Tools on Windows" section, up to the next heading of its level or above. */
  const section = (() => {
    const lines = deploy.split('\n');
    const from = lines.findIndex((l) => l === '### Tools on Windows');
    const to = lines.findIndex((l, i) => i > from && /^#{1,3} /.test(l));
    return lines.slice(from, to === -1 ? undefined : to);
  })();
  const rows = section.filter((l) => l.startsWith('| '));

  it('has the section, with a table', () => {
    assert.ok(section.length > 5, 'docs/deploy.md has no "### Tools on Windows" section');
    assert.ok(rows.length >= WINDOWS_TOOL_GROUPS.length + 1);
  });

  it('puts every lane probe in exactly one install group, and every tool AIM starts that has a Windows build in one too', () => {
    const inGroups = WINDOWS_TOOL_GROUPS.flatMap((g) => g.names);
    assert.equal(new Set(inGroups).size, inGroups.length, 'a tool is in two groups');
    // heif-enc (the lane's HEIC maker) is asked of Linux only, so no Windows group installs it.
    for (const { cmd } of probesForHost(PINS, 'win32')) assert.ok(inGroups.includes(cmd), `probe ${cmd} is in no group`);
    for (const name of LINUX_ONLY_PROBES) assert.ok(!inGroups.includes(name), `${name} is asked of Linux only and is in a Windows group`);
    // The Windows helper is built with AIM, not installed from a group: it has no row in the table. Any other tool, a Windows-only one too, does.
    const onWindows = toolNames().filter((name) => name !== HELPER_TOOL && allNeeds().some((n) => n.tools.includes(name) && n.windows !== false));
    for (const name of onWindows) assert.ok(inGroups.includes(name), `${name} (TOOL_NEEDS) is in no group`);
    const known = new Set([...probesForHost(PINS, 'win32').map((p) => p.cmd), ...toolNames()]);
    for (const name of inGroups) assert.ok(known.has(name), `${name} is in a group but is no probe and no TOOL_NEEDS tool`);
  });

  it('has one row per group, starting with the group’s label, and every tool of the group named in it (windowsDocsLine finds it)', () => {
    for (const group of WINDOWS_TOOL_GROUPS) {
      const own = rows.filter((l) => l.startsWith(`| ${group.label} |`));
      assert.equal(own.length, 1, `docs/deploy.md has ${own.length} rows for ${group.label}`);
      for (const name of group.names) assert.ok(own[0].includes(`\`${name}\``), `the ${group.label} row does not name ${name}`);
      assert.equal(deploy.split('\n')[windowsDocsLine(deploy, group.label) - 1], own[0]);
    }
    assert.equal(windowsDocsLine(deploy, 'no such group'), undefined);
  });

  it('says "Not available on Windows" for every tool whose features have no Windows build, and no row claims one', () => {
    const unavailable = toolNames().filter((name) => allNeeds().filter((n) => n.tools.includes(name)).every((n) => n.windows === false));
    assert.ok(unavailable.length > 0);
    const line = section.find((l) => l.startsWith('**Not available on Windows:**'));
    assert.ok(line, 'the section never says "Not available on Windows"');
    for (const name of unavailable) assert.ok(line.includes(`\`${name}\``), `${name} is not in the "Not available on Windows" line`);
    for (const name of unavailable) assert.ok(!rows.some((r) => r.includes(`\`${name}\``)), `${name} has no Windows build but has a row`);
  });

  it('states each pinned tool’s release as the Dockerfile pins it, in that tool’s own row (so a pin like 1.2 is not found inside 1.23.7)', () => {
    const labelOf = { rclone: 'rclone', restic: 'restic', dnglab: 'dnglab', immich: 'Immich CLI', ascmhl: 'ascmhl' };
    for (const [name, pin] of Object.entries(PINS)) {
      const row = rows.find((l) => l.startsWith(`| ${labelOf[name]} |`));
      assert.ok(row, `no row for ${name}`);
      const cells = row.split(' | ');
      const version = cells[3] ?? '';
      // The pin and then the end of the cell or a space or a bracket: not 1.23.7 for the pin 1.2.
      assert.ok(version.startsWith(pin) && !/[\w.]/.test(version.charAt(pin.length)), `the ${name} row’s version cell is "${version}", not the pin ${pin}`);
    }
  });

  it('says plainly which build is third-party (ffmpeg), so the reader can choose', () => {
    for (const label of ['ffmpeg, ffprobe']) {
      const row = rows.find((l) => l.startsWith(`| ${label} |`));
      assert.match(row, /third-party/, `the ${label} row does not say its build is third-party`);
    }
    assert.match(rows.find((l) => l.startsWith('| ffmpeg, ffprobe |')), /essentials/);
  });

  it('installs ascmhl from wheels only, with the repo’s hashes', () => {
    const row = rows.find((l) => l.startsWith('| ascmhl |'));
    assert.ok(row.includes('--only-binary=:all:') && row.includes('--require-hashes'));
  });

  describe('the one command that fetches them', () => {
    const text = section.join('\n');
    const manifest = JSON.parse(readFileSync(join(ROOT, 'scripts', 'tools-manifest.json'), 'utf8'));
    const tools = Object.entries(manifest.platforms['win32-x64'].tools);

    it('says the command, its options, what it checks before it unpacks, where the files go, how to remove them and how to check', () => {
      for (const needle of ['corepack pnpm tools:fetch', '--only=', '--dry-run', '--from=', '--python=', 'SHA-256', 'before', 'vendor\\tools\\win32-x64', 'delete the folder `vendor\\tools`', 'node scripts\\assert-lane-tools.mjs --host', 'AIM_BUNDLED_TOOLS_DIR', 'build:app']) {
        assert.ok(text.includes(needle), `the section does not say "${needle}"`);
      }
    });

    it('says what it never does: no PATH or registry change, no administrator rights, nothing downloaded is run, no http, a different folder is never overwritten', () => {
      for (const pattern of [/never changes `PATH` or the registry/, /never asks for administrator rights/, /never starts a program it downloaded/, /https only/, /never overwritten or deleted/, /HTTPS_PROXY/]) {
        assert.match(text, pattern);
      }
    });

    it('has a row per fetched tool in the "what it downloads" table, with the manifest\u2019s version, size, builder and licence', () => {
      const table = section.filter((l) => /^\| `(?:ffmpeg|rclone|restic|dnglab|hugin|ascmhl)` \|/.test(l));
      assert.equal(table.length, tools.length);
      for (const [name, tool] of tools) {
        const row = table.find((l) => l.startsWith(`| \`${name}\` |`));
        assert.ok(row, name);
        const cells = row.split(' | ').map((c) => c.replace(/^\| /, '').replace(/ \|$/, ''));
        assert.equal(cells[1], tool.version, name);
        if (tool.size !== null && tool.size !== undefined) assert.equal(cells[2], `${(tool.size / 1e6).toFixed(1)} MB`, name);
        assert.ok(cells[4].includes(tool.builtBy.name.replace(/^the /, '')), `${name}: built by ${cells[4]}`);
        assert.ok(cells[5] === tool.licence, `${name}: licence ${cells[5]}`);
      }
      assert.match(table.find((l) => l.startsWith('| `ffmpeg` |')), /third party/);
    });

    it('says Hugin is the one tool that is not merely unpacked, and what is known and not known about running its installer', () => {
      for (const pattern of [
        /then ascmhl, then Hugin last/,
        /--skip=/,
        /the one tool that is not merely unpacked/,
        /steps of its own with your rights/,
        /same trust as installing Hugin/,
        /Windows' own installer/,
        /copy-the-files mode/,
        /not known/,
        /process tree/,
        /Windows Installer service/,
        /system service/,
        /after msiexec has finished/,
        /process loader/,
      ]) {
        assert.match(text, pattern);
      }
      assert.doesNotMatch(text, /registers? nothing|no registration|registers? no\b/i, 'what the administrative mode writes outside its folder is not known: no section may say it is nothing');
    });

    it('is exactly true about what it writes: pip is told to read no configuration and keep no cache, and a build folder also holds the bytes', () => {
      assert.match(text, /--isolated --no-cache-dir/);
      assert.match(text, /PIP_CONFIG_FILE/);
      assert.match(text, /null device/);
      assert.match(text, /REQUESTS_CA_BUNDLE/);
      assert.match(text, /Whatever index pip is pointed at, a file whose hash is not in/);
      assert.doesNotMatch(text, /no pip configuration file or `PIP_` variable is read|read no configuration\b/);
      assert.match(text, /scratch folders.*temp folder/s);
      assert.match(text, /a failure there is a failing test, not a fetch failure/);
      assert.match(text, /dist\\aim\\tools/);
      assert.match(text, /links or copies/);
      assert.doesNotMatch(text, /nothing is changed anywhere else/);
    });

    it('says what only an owner\u2019s run settles about Hugin: whether msiexec /a works without administrator rights, and what then shows', () => {
      assert.match(text, /msiexec \/a/);
      assert.match(text, /not known until it is\s+run/);
      assert.match(text, /Not available on Windows/);
      assert.match(text, /hugin-msi\.log/);
    });
  });

  it('names no repackager of programs (chocolatey, scoop, PortableApps)', () => {
    const text = section.join('\n');
    assert.ok(!/portableapps|chocolatey|scoop/i.test(text), 'a repackager is named');
  });
});

describe('the ASC MHL requirements on Windows', () => {
  const text = readFileSync(join(ROOT, 'scripts', 'ascmhl-requirements.txt'), 'utf8');
  /** Each pinned requirement: its first line (with any marker) and its hashes. */
  const blocks = text.split(/\n(?=[A-Za-z0-9_.-]+==)/).filter((b) => /^[A-Za-z0-9_.-]+==/.test(b));
  const firstLine = (block) => block.split('\n')[0];

  it('holds colorama for Windows only (click needs it there), with the hashes of the two files PyPI lists for 0.4.6', () => {
    const block = blocks.find((b) => b.startsWith('colorama=='));
    assert.ok(block, 'click 8.1.8 needs colorama on Windows and pip refuses an unhashed dependency');
    assert.ok(firstLine(block).startsWith('colorama==0.4.6 ; sys_platform == "win32"'));
    assert.deepEqual(
      [...block.matchAll(/--hash=sha256:([0-9a-f]{64})/g)].map((m) => m[1]).toSorted(),
      ['08695f5cb7ed6e0531a20572697297273c47b8cae5a63ffc6d6ed5c201be6e44', '4f1d9991f5acc0ca119f9d443620b77f9d6b33703e51011c16baf57afb285fc6'],
    );
  });

  it('puts a marker on colorama and on nothing else, so the Linux install is the file as it was', () => {
    const marked = blocks.filter((b) => firstLine(b).includes(' ; '));
    assert.deepEqual(
      marked.map((b) => b.split('==')[0]),
      ['colorama'],
    );
  });

  it('gives every requirement at least one hash, and still reads the ascmhl pin', () => {
    for (const block of blocks) assert.ok(/--hash=sha256:[0-9a-f]{64}/.test(block), `${firstLine(block)} has no hash`);
    assert.equal(ascmhlVersion(text), '1.2');
  });
});

describe('the probes a host is asked for: heif-enc, which only makes the lane’s HEICs, only where it exists', () => {
  const all = probesFor(PINS).map((p) => p.name);

  it('asks Linux for every probe, as the lane image always has', () => {
    assert.deepEqual(probesForHost(PINS, 'linux').map((p) => p.name), all);
  });

  it('has no probe for a libheif converter: the HEIC transform decodes by itself on every platform', () => {
    assert.deepEqual(all.filter((name) => name.startsWith('heif')), ['heif-enc']);
  });

  for (const platform of ['win32', 'darwin']) {
    it(`leaves heif-enc out on ${platform}, where there is no libheif and the lane’s HEICs are committed files, and nothing else`, () => {
      const asked = probesForHost(PINS, platform).map((p) => p.name);
      assert.deepEqual(asked, all.filter((name) => name !== 'heif-enc'));
      assert.ok(asked.includes('ffmpeg') && asked.includes('rclone'));
    });
  }

  it('names only probes that exist, so a renamed tool cannot leave a stale entry', () => {
    for (const name of LINUX_ONLY_PROBES) assert.ok(all.includes(name), name);
  });

  it('agrees with TOOL_NEEDS, which lists no libheif program for the HEIC transform: nothing the worker asks for is left out of a host’s probes', async () => {
    const { allNeeds, toolNames } = await import(pathToFileURL(join(ROOT, 'apps', 'worker', 'src', 'tool-needs.ts')).href);
    assert.equal(allNeeds().some((need) => need.kind === 'transform' && need.typeId === 'heif'), false);
    for (const name of toolNames().filter((tool) => all.includes(tool))) assert.ok(!LINUX_ONLY_PROBES.has(name), `${name} is asked for by the worker but left out of a host's probes`);
  });
});

describe('the probes only a bundled folder is asked for: gphoto2 and perl, which ship in the Linux app and which the lane image and Windows do not have', () => {
  const GOOD = [
    'Devices found: 4',
    '',
    'Path                             Description',
    '-------------------------------------------------------------------',
    'ptpip:                           PTP/IP Connection',
    'ip:                              IP Connections',
    'serial:                          Serial Port Driver',
    'usb:                             Universal Serial Bus',
    'Number of supported cameras: 2562',
    'Supported cameras:',
    '\t"Apple iPhone (PTP mode)"',
    '\t"USB PTP Class Camera" (TESTING)',
  ].join('\n');
  /** What the program prints when CAMLIBS does not lead to the camera drivers: it exits 0 all the same. */
  const WRONG_CAMLIBS = ['Devices found: 4', 'ptpip:   PTP/IP Connection', 'usb:     Universal Serial Bus', 'Number of supported cameras: 0', 'Supported cameras:'].join('\n');
  /** What it prints when IOLIBS does not lead to the port drivers. */
  const WRONG_IOLIBS = ['Devices found: -2', 'Number of supported cameras: 2562', 'Supported cameras:', '\t"USB PTP Class Camera" (TESTING)'].join('\n');
  const probe = () => probesForBundle(PINS, 'linux').find((p) => p.name === 'gphoto2');
  const verdict = (out, status = 0) => checkTools([probe()], () => answers(out, status))[0];

  it('asks for the ports and the cameras in one call', () => {
    assert.equal(probe().cmd, 'gphoto2');
    assert.deepEqual(probe().args, ['--list-ports', '--list-cameras']);
  });

  it('accepts the answer of a program whose camera and port drivers were found, which names ptpip:, usb: and the PTP class camera', () => {
    assert.equal(verdict(GOOD).ok, true);
  });

  it('refuses the answer with no camera drivers (CAMLIBS wrong) and the answer with no port drivers (IOLIBS wrong), though both exit 0', () => {
    for (const [out, what] of [[WRONG_CAMLIBS, 'CAMLIBS'], [WRONG_IOLIBS, 'IOLIBS']]) {
      const result = verdict(out);
      assert.equal(result.ok, false, what);
      assert.match(result.problem, /answered something else than expected/, what);
    }
  });

  it('needs all three strings: each one missing from a good answer is refused', () => {
    for (const missing of ['ptpip:', 'usb:', '"USB PTP Class Camera"']) assert.equal(verdict(GOOD.replaceAll(missing, 'x')).ok, false, missing);
  });

  it('is asked of a bundled folder on Linux, after every probe of a host, and of no host on any platform', () => {
    const hostNames = probesFor(PINS).map((p) => p.name);
    assert.deepEqual(probesForBundle(PINS, 'linux').map((p) => p.name), [...hostNames, ...BUNDLE_ONLY_PROBES]);
    for (const platform of ['linux', 'win32', 'darwin']) assert.ok(!probesForHost(PINS, platform).some((p) => BUNDLE_ONLY_PROBES.has(p.name)), platform);
    assert.ok(!hostNames.some((name) => BUNDLE_ONLY_PROBES.has(name)), 'the image\'s own check never asks for it');
    for (const platform of ['win32', 'darwin']) assert.deepEqual(probesForBundle(PINS, platform).map((p) => p.name), probesForHost(PINS, platform).map((p) => p.name), platform);
  });

  it('may be bundle-only only where every need that names the program is Linux-only and only the Linux keys fetch it (the rule, checked for each such probe)', async () => {
    const { allNeeds } = await import(pathToFileURL(join(ROOT, 'apps', 'worker', 'src', 'tool-needs.ts')).href);
    const { fetchedToolsFor } = await import(pathToFileURL(join(ROOT, 'apps', 'worker', 'src', 'tool-needs.ts')).href);
    assert.ok(BUNDLE_ONLY_PROBES.size > 0);
    for (const name of BUNDLE_ONLY_PROBES) {
      const { cmd } = probesForBundle(PINS, 'linux').find((p) => p.name === name);
      const needs = allNeeds().filter((need) => need.tools.includes(cmd));
      assert.ok(needs.length > 0, `the worker asks for ${cmd}`);
      for (const need of needs) assert.equal(need.windows, false, `${need.typeId} needs ${cmd} and has a Windows build for it`);
      const keys = ['win32-x64', 'linux-x64', 'linux-arm64'].filter((key) => fetchedToolsFor(key).includes(cmd));
      assert.deepEqual(keys, ['linux-x64', 'linux-arm64'], `${cmd} is fetched by the Linux keys only`);
    }
  });
});

describe("the Perl probe of a bundled folder: perl 5.34.0 with two compiled modules loaded, which the lane image's own Perl (Debian 12's 5.36) cannot answer", () => {
  const probe = () => probesForBundle(PINS, 'linux').find((p) => p.name === 'perl');
  const verdict = (out, status = 0) => checkTools([probe()], () => answers(out, status))[0];

  it('starts perl itself, loading Encode and Digest::MD5 (both are compiled modules of libperl5.34\'s folder) and printing its version', () => {
    assert.equal(probe().cmd, 'perl');
    assert.deepEqual(probe().args, ['-MEncode', '-MDigest::MD5', '-e', 'print "perl $^V\\n"']);
  });

  it('accepts the version of the packages, perl v5.34.0', () => {
    assert.equal(verdict('perl v5.34.0\n').ok, true);
  });

  it("refuses another Perl's version, as the lane image's own (v5.36.0) and a newer one", () => {
    for (const out of ['perl v5.36.0\n', 'perl v5.38.2\n', 'perl v5.30.0\n', '']) {
      const result = verdict(out);
      assert.equal(result.ok, false, out);
      assert.match(result.problem, /answered something else than expected/, out);
    }
  });

  it('refuses a perl that cannot load the compiled modules (a wrong PERL5LIB or library path), which exits 2 without its version', () => {
    const result = verdict("Can't load '/x/auto/Digest/MD5/MD5.so' for module Digest::MD5: libperl.so.5.34: cannot open shared object file\n", 2);
    assert.equal(result.ok, false);
  });

  it('is asked of a bundled folder on Linux only, never of the image by its PATH or of a host', () => {
    assert.ok(BUNDLE_ONLY_PROBES.has('perl'));
    assert.ok(!probesFor(PINS).some((p) => p.name === 'perl'));
    for (const platform of ['linux', 'win32', 'darwin']) assert.ok(!probesForHost(PINS, platform).some((p) => p.name === 'perl'), platform);
    for (const platform of ['win32', 'darwin']) assert.ok(!probesForBundle(PINS, platform).some((p) => p.name === 'perl'), platform);
  });
});

describe("Hugin's usage banner on Windows: the builds print their own name with .exe, and the probe still pins the right program", () => {
  const BANNERS = {
    align_image_stack: 'align overlapping images for HDR creation',
    pto_gen: 'generate project file from images',
    cpclean: 'remove wrong control points by statistic method',
    autooptimiser: 'optimize image positions',
    pano_modify: 'change output parameters of project file',
  };
  /** The probes of `platform`, asked with `cmd` answering `out` and every other tool answering as a healthy Linux image does; the names that failed. */
  const failing = (platform, cmd, out) => checkTools(probesFor(PINS, platform), (c) => (c === cmd ? answers(out) : healthy(c))).filter((r) => !r.ok).map((r) => r.name);

  for (const [program, description] of Object.entries(BANNERS)) {
    it(`${program}: accepts "${program}.exe: ${description}" on win32 only, and the plain name on both`, () => {
      assert.deepEqual(failing('win32', program, `${program}.exe: ${description}\n`), []);
      assert.deepEqual(failing('win32', program, `${program}: ${description}\n`), []);
      assert.deepEqual(failing('linux', program, `${program}: ${description}\n`), []);
      assert.deepEqual(failing('darwin', program, `${program}: ${description}\n`), []);
      // The default (the lane image) is Linux: the .exe spelling is not an answer there.
      assert.deepEqual(failing('linux', program, `${program}.exe: ${description}\n`), [program]);
      assert.deepEqual(failing('darwin', program, `${program}.exe: ${description}\n`), [program]);
      assert.deepEqual(checkTools(probesFor(PINS), (c) => (c === program ? answers(`${program}.exe: ${description}`) : healthy(c))).filter((r) => !r.ok).map((r) => r.name), [program]);
    });

    it(`${program}: another program's banner, or the right name with another description, still fails on both`, () => {
      const other = Object.keys(BANNERS).find((name) => name !== program);
      for (const platform of ['linux', 'win32']) {
        assert.deepEqual(failing(platform, program, `${other}.exe: ${BANNERS[other]}\n`), [program], `${platform}: ${other}'s banner for ${program}`);
        assert.deepEqual(failing(platform, program, `${other}: ${BANNERS[other]}\n`), [program]);
        assert.deepEqual(failing(platform, program, `${program}.exe: something else entirely\n`), [program]);
        assert.deepEqual(failing(platform, program, `${program}.exe ${description}\n`), [program], 'the colon is part of the banner');
        assert.deepEqual(failing(platform, program, ''), [program]);
      }
    });
  }

  it('hands the platform from probesForHost to the probes, and leaves every other probe as it was', () => {
    const hostFails = (platform, cmd, out) =>
      checkTools(probesForHost(PINS, platform), (c) => (c === cmd ? answers(out) : healthy(c))).filter((r) => !r.ok).map((r) => r.name);
    assert.deepEqual(hostFails('win32', 'pto_gen', `pto_gen.exe: ${BANNERS.pto_gen}`), []);
    assert.deepEqual(hostFails('linux', 'pto_gen', `pto_gen.exe: ${BANNERS.pto_gen}`), ['pto_gen']);
    // Tools whose probe is a version, not a banner: unchanged on win32 (an .exe in the name is not a version).
    assert.deepEqual(hostFails('win32', 'rclone', `rclone.exe v${PINS.rclone}`), ['rclone']);
    assert.deepEqual(probesFor(PINS, 'win32').map((p) => [p.name, p.cmd, p.args]), probesFor(PINS, 'linux').map((p) => [p.name, p.cmd, p.args]));
  });

  it("the product's own tool lookup never reads a program's banner: it asks the file system (found, runnable), so a Windows build's banner cannot make it call Hugin missing", async () => {
    const { readFileSync } = await import('node:fs');
    for (const file of ['tools.ts', 'tool-needs.ts']) {
      const source = readFileSync(join(ROOT, 'apps', 'worker', 'src', file), 'utf8');
      assert.doesNotMatch(source, /align overlapping|generate project file|\.stdout|execFile\(|spawnSync\(|runSync\(/, file);
    }
  });
});
