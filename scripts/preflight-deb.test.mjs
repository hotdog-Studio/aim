// Tests for scripts/preflight-deb.mjs (design 6.10, Task 231): the orchestration of the package stage with an injected `exec` that answers each docker command from a table: the order of the commands, the names and labels,
// the bounds, what is mounted (nothing), the capability (one), the clean-up on success, failure and a thrown error, `--out`, and what the stage prints. The real thing (the lane image, the packager, debian:12 and ubuntu:24.04)
// is only ever run by the gate and Jenkins. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { describe, it } from 'node:test';
import { APT_NOTE, BUILD_NUMBER, CAPABILITY_NOTE, DISTROS, LIMITS, NOT_PROVEN, SKIPPED_EXIT, SMOKE_OPTIONS, SMOKE_SCRIPT, containerNames, dockerCommands, exitCodeOf, formatElapsed, labelArgs, peaksLine, realExec, realFiles, runDebStage, runSmokeAlone, smokeVerdict, stageInputs } from './preflight-deb.mjs';
import { ensureLaneImage } from './lane-image.mjs';
import { runner } from './run.mjs';
import { VERSION, goodSteps, stepsText } from './test-deb-install-output.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const TAG = 'aim-lane-test:0123456789ab';
const HASH = 'c'.repeat(64);
const DEB = `aim_${VERSION}_amd64.deb`;
const ID = 'abc12345';
const DEBIAN_OUTPUT = stepsText(goodSteps());
const UBUNTU_OUTPUT = (() => {
  const steps = goodSteps();
  steps.set('os', ['OS Ubuntu 24.04.1 LTS\nARCH amd64\nUID 0\nCapEff:\t00000000a80c25fb', 0]);
  for (const name of ['nocap-caps', 'nocap-preinst', 'nocap-prerm']) steps.delete(name);
  return stepsText(steps);
})();

const ok = (output = '') => ({ code: 0, output, timedOut: false, sourceCode: 0 });
const PROFILE = path.join(path.sep, 'checkout', 'scripts', 'seccomp-userns-test-container.json');
/** What the app smoke prints when it passes (its own lines, then the verdict), and what the smoke container's cgroup files say. */
const SMOKE_OUTPUT = 'preflight:deb: the virtual display :99 is up\npreflight:app: the app\'s processes: Chromium\'s sandbox is on, proved from outside: 1 renderer(s)\npreflight:app PASSED in 2.0 min\n';
const PEAKS_OUTPUT = 'memory.peak 3901497344\nmemory.max 6442450944\npids.peak 288\npids.max 2048\n';

/** An `exec` that answers each docker command from a table (`overrides` replace a row), and records every call. */
function fakeDocker(overrides = {}) {
  const calls = [];
  const answer = (args, options) => {
    const joined = args.join(' ');
    const rules = [
      [() => args[0] === 'image' && args[3] === '{{.Architecture}}', () => ok('amd64\n'), 'architecture'],
      [() => args[0] === 'image' && args[3]?.startsWith('{{index'), () => ok(`${args[4].split(':')[0]}@sha256:${'d'.repeat(64)}\n`), 'digest'],
      [() => args[0] === 'pull', () => ok('Status: Downloaded newer image'), 'pull'],
      [() => args[0] === 'run' && args.includes('--network'), () => ok('0123456789abcdef\n'), 'smoke-run'],
      [() => args[0] === 'run', () => ok('0123456789abcdef\n'), 'run'],
      [() => args[0] === 'rm', () => ok(args[3]), 'remove'],
      [() => joined.includes('/home/node/aim-smoke') && joined.includes('cat >'), () => ok(), 'smoke-package'],
      [() => args.includes('dpkg-deb'), () => ok(`Package: aim\nVersion: ${VERSION}\nArchitecture: amd64\n`), 'smoke-control'],
      [() => joined.includes('preflight-app.mjs'), () => ok(SMOKE_OUTPUT), 'smoke'],
      [() => joined.includes('memory.peak'), () => ok(PEAKS_OUTPUT), 'peaks'],
      [() => joined.includes('tar -xf -'), () => ok(), 'tree'],
      [() => joined.includes('build:desktop'), () => ok('build-desktop: done'), 'build'],
      [() => joined.includes('findings-'), () => ok('== /tmp/aim-deb-ctl/findings-set-id.txt\n./opt/AIM/chrome-sandbox is -rwsr-xr-x\n'), 'findings'],
      [() => joined.includes('deb-check.mjs'), () => ok(`deb-check: ${DEB} against linux-unpacked\ndeb-check: ok    control Package is aim\ndeb-check: PASSED (30 requirements)\n`), 'check'],
      [() => args.includes('find'), () => ok('resources/aim/tools/linux-x64/hugin/lib/gone.so\n'), 'dangling'],
      [() => args.includes('sha256sum'), () => ok(`${HASH}  ${DEB}\n`), 'checksum'],
      [() => args.includes('cat') && options.stdoutFile !== undefined, () => ok(), 'copy-out'],
      [() => joined.includes('cat >') && joined.includes('aim.deb'), () => ok(), 'put-package'],
      [() => joined.includes('cat >') && joined.includes('install-test.sh'), () => ok(), 'put-script'],
      [() => args.includes('bash'), () => ok(args[1].includes('ubuntu') ? UBUNTU_OUTPUT : DEBIAN_OUTPUT), 'install'],
    ];
    const [, respond, kind] = rules.find(([matches]) => matches()) ?? [undefined, () => ({ code: 99, output: `no answer for ${joined}`, timedOut: false, sourceCode: 0 }), 'unknown'];
    return { kind, result: overrides[kind] === undefined ? respond() : overrides[kind](args, options) };
  };
  const exec = (options) => {
    const [file, ...args] = options.argv;
    assert.equal(file, 'docker');
    const { kind, result } = answer(args, options);
    calls.push({ kind, args, options });
    if (result instanceof Error) return Promise.reject(result);
    return Promise.resolve(result);
  };
  return { calls, exec, kinds: () => calls.map((call) => call.kind) };
}

/** The host's file operations as a recorder. */
function fakeFiles({ hash = HASH } = {}) {
  const log = [];
  return {
    log,
    makeFolder: () => {
      log.push('make');
      return path.join(path.sep, 'fake', 'temp');
    },
    remove: (folder) => log.push(`remove ${folder}`),
    size: () => 123_456_789,
    sha256: () => Promise.resolve(hash),
    copyTo: (file, folder) => {
      log.push(`copy ${path.basename(file)} to ${folder}`);
      return path.join(folder, path.basename(file));
    },
  };
}

/** A clock that moves 2.5 s at every reading: each timed step reads it twice and so takes exactly 2.5 s, whatever the machine does. */
const steadyClock = () => {
  let now = 0;
  return () => (now += 2500);
};

const run = (docker, extra = {}) => {
  const files = extra.files ?? fakeFiles();
  const lines = [];
  return runDebStage({
    exec: docker.exec,
    ensureImage: () => Promise.resolve(TAG),
    tree: 'TREE',
    profile: PROFILE,
    version: VERSION,
    nodeVersion: '24.22.3',
    id: ID,
    label: 'abc-1',
    log: (line) => lines.push(line),
    files,
    clock: steadyClock(),
    readTreeFile: (tree, file) => `#!/bin/bash\n# ${file} of the tree ${tree}\n`,
    ...extra,
  }).then((result) => ({ ...result, files, logged: lines }));
};

describe('the stage, when everything holds', () => {
  it('issues the docker commands in this order: the image\'s architecture, the build container, the tree in, the build, the read-back, the dangling links, the checksum, the copy out, the build container removed, the app smoke (its container, the tree, the package, the smoke, the peaks, the container removed), then for each image the pull, its digest, the container, the package, the script, the test, and the removal', async () => {
    const docker = fakeDocker();
    const result = await run(docker);
    assert.equal(result.ok, true, result.lines.join('\n'));
    assert.deepEqual(docker.kinds(), [
      'architecture', 'run', 'tree', 'build', 'check', 'dangling', 'checksum', 'copy-out', 'remove',
      'smoke-run', 'tree', 'smoke-package', 'smoke', 'peaks', 'remove',
      'pull', 'digest', 'run', 'put-package', 'put-script', 'install',
      'pull', 'digest', 'run', 'put-package', 'put-script', 'install',
      'remove', 'remove',
    ]);
    const removed = docker.calls.filter((call) => call.kind === 'remove').map((call) => call.args.at(-1));
    assert.deepEqual(removed, [`aim-deb-build-${ID}`, `aim-deb-smoke-${ID}`, `aim-deb-ubuntu-${ID}`, `aim-deb-debian-${ID}`], 'the build container as soon as the package is out and compared, the smoke container as soon as it has been read, the others last made first');
  });

  it('runs the app smoke after the package is on this machine and before the first install: the package goes in from the same temporary file the install containers get it from', async () => {
    const docker = fakeDocker();
    await run(docker);
    const kinds = docker.kinds();
    assert.ok(kinds.indexOf('smoke') > kinds.indexOf('copy-out') && kinds.indexOf('smoke') < kinds.indexOf('pull'));
    const put = docker.calls.find((call) => call.kind === 'smoke-package');
    assert.deepEqual(put.options.stdin, { file: path.join(path.sep, 'fake', 'temp', DEB) });
    assert.deepEqual(put.args, dockerCommands.putSmokePackage(`aim-deb-smoke-${ID}`));
    const trees = docker.calls.filter((call) => call.kind === 'tree');
    assert.equal(trees.length, 2);
    assert.deepEqual(trees[1].options.stdin, { argv: ['git', 'archive', '--format=tar', 'TREE'] }, 'the tree the stage tests, as the build container gets it');
    assert.deepEqual(trees[1].args, ['exec', '-i', `aim-deb-smoke-${ID}`, 'sh', '-c', 'cd /w && tar -xf -']);
  });

  it('starts the smoke container from the lane image with EXACTLY these options (and the name, the label, the pull rule and a life of its own): no network, the unprivileged user, init, 1 GiB of shared memory, no new privileges, the repository\'s seccomp profile, every capability dropped, 2048 processes, 6 GiB; nothing mounted, no privilege', async () => {
    const docker = fakeDocker();
    await run(docker);
    const start = docker.calls.find((call) => call.kind === 'smoke-run');
    const life = LIMITS.tree + LIMITS.copy + LIMITS.smoke + 120 + 2 * LIMITS.quick;
    assert.deepEqual(start.args, [
      'run', '-d', '--rm', '--pull', 'never', '--name', `aim-deb-smoke-${ID}`, '--label', 'aim-gate=abc-1',
      '--network', 'none', '--user', 'node', '--init', '--shm-size=1g', '--security-opt', 'no-new-privileges', '--security-opt', `seccomp=${PROFILE}`, '--cap-drop', 'ALL', '--pids-limit', '2048', '--memory', '6g',
      TAG, 'sleep', String(life),
    ]);
    assert.deepEqual(SMOKE_OPTIONS(PROFILE), ['--network', 'none', '--user', 'node', '--init', '--shm-size=1g', '--security-opt', 'no-new-privileges', '--security-opt', `seccomp=${PROFILE}`, '--cap-drop', 'ALL', '--pids-limit', '2048', '--memory', '6g']);
    const text = ` ${start.args.join(' ')} `;
    for (const forbidden of ['--privileged', '--cap-add', 'seccomp=unconfined', ' -v ', '--volume', '--mount', '--network host', '--device', ' --pid ', '--pid=', '--ipc', '--uts', '--userns', '--security-opt apparmor']) assert.ok(!text.includes(forbidden), `${forbidden} in ${text}`);
    assert.equal(start.args.filter((arg) => arg === '--network').length, 1);
    assert.equal(start.args.filter((arg) => arg === '--security-opt').length, 2);
    assert.equal(LIMITS.smoke, 1200, 'twenty minutes: ten times the measured 117 to 131 s of a development PC, for an agent ten times slower');
  });

  it('passes no label to the smoke container when the gate gave none, and its profile is the one the stage was told', async () => {
    const docker = fakeDocker();
    await run(docker, { label: undefined, profile: path.join(path.sep, 'other', 'profile.json') });
    const start = docker.calls.find((call) => call.kind === 'smoke-run');
    assert.ok(!start.args.includes('--label'));
    assert.ok(start.args.includes(`seccomp=${path.join(path.sep, 'other', 'profile.json')}`));
  });

  it('runs the smoke as the unprivileged user in the tree: the package unpacked with dpkg-deb -x (so chrome-sandbox is not set-uid), a virtual display waited for with xdpyinfo, and node scripts/preflight-app.mjs --app=<folder>/opt/AIM, inside a timeout of twenty minutes', async () => {
    const docker = fakeDocker();
    await run(docker);
    const smoke = docker.calls.find((call) => call.kind === 'smoke');
    assert.deepEqual(smoke.args.slice(0, 9), ['exec', '-w', '/w', `aim-deb-smoke-${ID}`, 'timeout', '--kill-after=60', '1200', 'sh', '-c']);
    assert.equal(smoke.args[9], SMOKE_SCRIPT);
    assert.equal(smoke.options.timeoutMs, (LIMITS.smoke + 120) * 1000);
    assert.ok(!smoke.args.includes('-u') && !smoke.args.includes('--user'), 'as the container\'s own user, node');
    assert.match(SMOKE_SCRIPT, /dpkg-deb -x \/home\/node\/aim-smoke\/aim\.deb "\$unpacked"/);
    assert.match(SMOKE_SCRIPT, /Xvfb :99 -screen 0 1280x800x24 -nolisten tcp/);
    assert.match(SMOKE_SCRIPT, /xdpyinfo/);
    assert.ok(SMOKE_SCRIPT.includes('tries=$((tries + 1))') && SMOKE_SCRIPT.includes('[ "$tries" -ge 50 ]'), 'the wait for the display is bounded: 50 tries of 0.2 s');
    assert.match(SMOKE_SCRIPT, /node scripts\/preflight-app\.mjs --app="\$unpacked\/opt\/AIM"\s*$/, 'the last command: its exit code is the script\'s');
    for (const never of ['--no-sandbox', 'sudo', 'apt-get', 'chmod u+s', 'chmod 4755', 'chown', 'root', 'curl', 'wget', 'pnpm', 'git ']) assert.ok(!SMOKE_SCRIPT.includes(never), never);
  });

  it('reads the smoke container\'s peaks after the smoke and before it is removed, as information: the memory and process peaks of its cgroup, quiet, and a line that says them', async () => {
    const docker = fakeDocker();
    const result = await run(docker);
    const kinds = docker.kinds();
    assert.equal(kinds[kinds.indexOf('smoke') + 1], 'peaks');
    assert.equal(kinds[kinds.indexOf('peaks') + 1], 'remove');
    const peaks = docker.calls.find((call) => call.kind === 'peaks');
    assert.equal(peaks.options.quiet, true);
    assert.deepEqual(peaks.args.slice(0, 4), ['exec', `aim-deb-smoke-${ID}`, 'sh', '-c']);
    assert.match(peaks.args[4], /memory\.peak/);
    assert.match(peaks.args[4], /pids\.peak/);
    assert.ok(result.lines.includes("preflight:deb: the smoke container's peaks (information only, nothing asserts them): memory 3.6 GiB of 6.0 GiB (memory.peak), processes 288 of 2048 (pids.peak)"), result.lines.join('\n'));
  });

  it('says the smoke\'s requirement with the time it took, and passes the app smoke\'s own lines through to the output (they are echoed by the exec, not quiet)', async () => {
    const docker = fakeDocker();
    const result = await run(docker);
    const line = result.lines.find((l) => l.startsWith('preflight:deb: ok    the app smoke'));
    assert.equal(line, 'preflight:deb: ok    the app smoke (preflight:app) on the unpacked package: preflight:app PASSED in 2.0 min (took 2.5 s)');
    const smoke = docker.calls.find((call) => call.kind === 'smoke');
    assert.notEqual(smoke.options.quiet, true);
    assert.equal(smoke.options.tail ?? 0, 0, 'all of its output is kept for the verdict, not its tail');
  });

  it('starts the build container from the lane image as the unprivileged user, named and labelled for the gate, with a life of its own that ends it whatever happens here', async () => {
    const docker = fakeDocker();
    await run(docker);
    const start = docker.calls.find((call) => call.kind === 'run');
    assert.deepEqual(start.args.slice(0, 9), ['run', '-d', '--rm', '--name', `aim-deb-build-${ID}`, '--label', 'aim-gate=abc-1', '--user', 'node']);
    assert.equal(start.args[9], TAG);
    assert.deepEqual(start.args.slice(10, 11), ['sleep']);
    assert.equal(Number(start.args[11]), LIMITS.tree + LIMITS.build + LIMITS.readBack + LIMITS.copy + LIMITS.quick);
  });

  it('puts the tree in as a tar stream from git archive, the package out of the build container into a file and into each install container from that file, and the script as text: no mount anywhere', async () => {
    const docker = fakeDocker();
    await run(docker);
    const tree = docker.calls.find((call) => call.kind === 'tree');
    assert.deepEqual(tree.options.stdin, { argv: ['git', 'archive', '--format=tar', 'TREE'] });
    assert.deepEqual(tree.args, ['exec', '-i', `aim-deb-build-${ID}`, 'sh', '-c', 'cd /w && tar -xf -']);
    const out = docker.calls.find((call) => call.kind === 'copy-out');
    assert.equal(out.options.stdoutFile, path.join(path.sep, 'fake', 'temp', DEB));
    assert.deepEqual(out.args, ['exec', `aim-deb-build-${ID}`, 'cat', `/w/dist/desktop/${DEB}`]);
    for (const call of docker.calls.filter((c) => c.kind === 'put-package')) assert.deepEqual(call.options.stdin, { file: path.join(path.sep, 'fake', 'temp', DEB) });
    for (const call of docker.calls.filter((c) => c.kind === 'put-script')) assert.equal(call.options.stdin.text, '#!/bin/bash\n# scripts/deb-install-test.sh of the tree TREE\n', 'the script of the tree under test, not of the checkout that runs the stage');
    // (`docker rm -f -v` has a -v of its own: it removes the container's anonymous volumes.)
    // (the smoke container's own options are pinned exactly in a test of their own: it is the one container with a network option, `none`)
    for (const call of docker.calls.filter((c) => c.kind !== 'remove' && c.kind !== 'smoke-run')) for (const flag of ['-v', '--volume', '--mount', '--privileged', '--device', '--pid', '--network', '--net']) assert.ok(!call.args.includes(flag), `${flag} in ${call.args.join(' ')}`);
    for (const flag of ['-v', '--volume', '--mount', '--privileged', '--device', '--pid']) assert.ok(!docker.calls.find((c) => c.kind === 'smoke-run').args.includes(flag), flag);
    for (const call of docker.calls.filter((c) => c.kind === 'remove')) assert.deepEqual(call.args.slice(0, 3), ['rm', '-f', '-v']);
  });

  it('builds with `corepack pnpm build:desktop --target=linux --arch=x64`, without --fetch, with BUILD_NUMBER in the container\'s environment and the image\'s fetched tools folder, inside a timeout of its own', async () => {
    const docker = fakeDocker();
    await run(docker);
    const build = docker.calls.find((call) => call.kind === 'build');
    assert.deepEqual(build.args, [
      'exec', '-w', '/w', '-e', `BUILD_NUMBER=${BUILD_NUMBER}`, '-e', 'AIM_BUNDLED_TOOLS_DIR=/opt/aim-tools/linux-x64', `aim-deb-build-${ID}`, 'timeout', '--kill-after=60', '1800', 'corepack', 'pnpm', 'build:desktop', '--target=linux', '--arch=x64',
    ]);
    assert.ok(!build.args.includes('--fetch'));
    assert.equal(build.options.timeoutMs, (LIMITS.build + 120) * 1000);
  });

  it('reads the package back in the same container with deb-check, the build folder\'s dangling links and the checksum, each by the right arguments', async () => {
    const docker = fakeDocker();
    await run(docker);
    const check = docker.calls.find((call) => call.kind === 'check');
    assert.deepEqual(check.args.slice(0, 5), ['exec', '-w', '/w', `aim-deb-build-${ID}`, 'sh']);
    assert.ok(check.args.at(-1).endsWith(`node scripts/deb-check.mjs --deb=dist/desktop/${DEB} --unpacked=dist/desktop/linux-unpacked --scratch=/tmp/aim-deb-ctl`));
    assert.deepEqual(docker.calls.find((c) => c.kind === 'dangling').args, dockerCommands.dangling(`aim-deb-build-${ID}`));
    assert.deepEqual(docker.calls.find((c) => c.kind === 'checksum').args, ['exec', '-w', '/w/dist/desktop', `aim-deb-build-${ID}`, 'sha256sum', DEB]);
  });

  it('starts each install container from the pulled image with Docker\'s own init and exactly ONE added capability, SYS_PTRACE, and runs the test as root with the version and whether to drop the capability for one command (debian:12 only)', async () => {
    const docker = fakeDocker();
    await run(docker);
    const starts = docker.calls.filter((call) => call.kind === 'run').slice(1);
    assert.equal(starts.length, 2);
    for (const [at, image] of [[0, 'debian:12'], [1, 'ubuntu:24.04']]) {
      const args = starts[at].args;
      assert.deepEqual(args.slice(0, 7), ['run', '-d', '--rm', '--init', '--cap-add', 'SYS_PTRACE', '--name']);
      assert.equal(args.filter((arg) => arg === '--cap-add').length, 1);
      assert.ok(args.includes(image));
      assert.ok(!args.includes('--user'), 'root, as a real machine\'s dpkg is');
      assert.ok(args.includes('--label') && args.includes('aim-gate=abc-1'));
    }
    const tests = docker.calls.filter((call) => call.kind === 'install');
    assert.deepEqual(tests.map((call) => call.args.slice(1)), [[`aim-deb-debian-${ID}`, 'bash', '/tmp/aim-deb/install-test.sh', VERSION, 'yes'], [`aim-deb-ubuntu-${ID}`, 'bash', '/tmp/aim-deb/install-test.sh', VERSION, 'no']]);
    assert.deepEqual(DISTROS.map((distro) => [distro.image, distro.dropCapability]), [['debian:12', true], ['ubuntu:24.04', false]]);
  });

  it('bounds every command: the build and the tests by the table, a pull by ten minutes, the quick ones by two', async () => {
    const docker = fakeDocker();
    await run(docker);
    for (const call of docker.calls) assert.ok(Number.isFinite(call.options.timeoutMs) && call.options.timeoutMs > 0, `${call.kind} has no bound`);
    const bound = (kind) => docker.calls.find((call) => call.kind === kind).options.timeoutMs;
    assert.equal(bound('pull'), LIMITS.pull * 1000);
    assert.equal(docker.calls.find((call) => call.kind === 'install').options.timeoutMs, LIMITS.install * 1000);
    assert.equal(bound('tree'), LIMITS.tree * 1000);
    assert.equal(bound('check'), LIMITS.readBack * 1000);
    assert.deepEqual([LIMITS.build, LIMITS.install], [1800, 900], 'the first bounds: 30 minutes for the build, 15 for each install');
  });

  it('prints one line per requirement, the digest of each image, what it adds and why, how apt-get is bounded, what is not proven, and a verdict', async () => {
    const docker = fakeDocker();
    const result = await run(docker);
    const text = result.lines.join('\n');
    assert.deepEqual(result.logged, result.lines, 'each line is also logged as it is made');
    assert.match(text, /preflight:deb: ok {4}build:desktop --target=linux --arch=x64 without --fetch makes aim_1\.19\.8_amd64\.deb \(exit 0\)/);
    assert.match(text, /preflight:deb: ok {4}the package read back by deb-check: deb-check: PASSED \(30 requirements\)/);
    assert.match(text, new RegExp(`preflight:deb: ok    the package left the build container intact: ${DEB}, 123456789 bytes, SHA-256 ${HASH}`));
    for (const image of ['debian:12', 'ubuntu:24.04']) {
      assert.ok(text.includes(`preflight:deb: ${image}: image digest ${image.split(':')[0]}@sha256:${'d'.repeat(64)}`), image);
      assert.ok(text.includes(`preflight:deb: ${image}: docker pull`), image);
      assert.ok(text.includes(`preflight:deb: ${image}: ${APT_NOTE}`));
    }
    assert.ok(text.includes(CAPABILITY_NOTE));
    assert.match(CAPABILITY_NOTE, /adds ONE capability, SYS_PTRACE.*cannot read another user's \/proc\/<pid>\/exe and environ.*refuse rather than guess/);
    assert.match(text, /preflight:deb: ok {4}\[debian:12\] a fresh debian:12 container, root, with CAP_SYS_PTRACE/);
    assert.match(text, /preflight:deb: ok {4}\[ubuntu:24\.04\] a fresh ubuntu:24\.04 container/);
    assert.ok(text.includes(`preflight:deb: not proven by this stage: ${NOT_PROVEN.join('; ')}`));
    assert.equal(result.lines.at(-1), 'preflight:deb PASSED');
    assert.ok(!text.includes('preflight:deb: FAIL'));
  });

  it('says how long each step took, as information at the end of its line: the image check, the tree in, the build, the read-back, the copy-out, each pull and each install', async () => {
    const result = await run(fakeDocker());
    const took = (start) => result.lines.filter((line) => line.startsWith(start));
    for (const start of [
      'preflight:deb: the lane image aim-lane-test:0123456789ab is for amd64', 'preflight:deb: the tree went into aim-deb-build-abc12345 as a tar stream', 'preflight:deb: ok    build:desktop --target=linux --arch=x64 without --fetch makes',
      'preflight:deb: ok    the package read back by deb-check', 'preflight:deb: ok    the package left the build container intact', 'preflight:deb: debian:12: pulled', 'preflight:deb: ubuntu:24.04: pulled',
      'preflight:deb: [debian:12] the install test ran', 'preflight:deb: [ubuntu:24.04] the install test ran',
    ]) {
      const lines = took(start);
      assert.equal(lines.length, 1, start);
      assert.ok(lines[0].endsWith(' (took 2.5 s)'), lines[0]);
    }
    assert.ok(!result.lines.at(-1).includes('took'), 'the verdict is not a step');
  });

  it('says the elapsed time in seconds below a minute and in minutes and seconds above, and an unreadable clock as nothing', () => {
    assert.deepEqual([0, 400, 2500, 59_949, 60_000, 125_000, 3_600_000].map((ms) => formatElapsed(ms)), ['0.0 s', '0.4 s', '2.5 s', '59.9 s', '1 min 0 s', '2 min 5 s', '60 min 0 s']);
    assert.equal(formatElapsed(Number.NaN), 'an unknown time');
    assert.equal(formatElapsed(-5), 'an unknown time');
  });

  it('copies the package out when --out is given, says where and its SHA-256, and not otherwise', async () => {
    const without = await run(fakeDocker());
    assert.deepEqual(without.files.log.filter((entry) => entry.startsWith('copy')), []);
    const out = path.join(path.sep, 'artefacts');
    const result = await run(fakeDocker(), { out });
    assert.deepEqual(result.files.log.filter((entry) => entry.startsWith('copy')), [`copy ${DEB} to ${out}`]);
    assert.ok(result.lines.includes(`preflight:deb: the package is at ${path.join(out, DEB)} (SHA-256 ${HASH}; Task 233 archives it from there)`));
  });

  it('removes this machine\'s temporary folder at the end too', async () => {
    const result = await run(fakeDocker());
    assert.deepEqual(result.files.log.filter((entry) => entry.startsWith('remove')), [`remove ${path.join(path.sep, 'fake', 'temp')}`]);
  });
});

describe('the stage, when something fails, still removes everything it made', () => {
  const removedAll = (docker, names) => {
    const removed = docker.calls.filter((call) => call.kind === 'remove').map((call) => call.args.at(-1));
    assert.deepEqual(removed.toSorted(), names.toSorted());
  };

  it('a build that fails: no read-back, no install, the build container removed, a verdict that says why', async () => {
    const docker = fakeDocker({ build: () => ({ code: 2, output: 'a\nb\nbuild-desktop: electron-builder exited with 1', timedOut: false, sourceCode: 0 }) });
    const result = await run(docker);
    assert.equal(result.ok, false);
    assert.deepEqual(docker.kinds(), ['architecture', 'run', 'tree', 'build', 'remove']);
    removedAll(docker, [`aim-deb-build-${ID}`]);
    assert.match(result.lines.join('\n'), /preflight:deb: FAIL {2}build:desktop --target=linux --arch=x64 without --fetch makes aim_1\.19\.8_amd64\.deb \(exit 2\): a \| b \| build-desktop: electron-builder exited with 1/);
    assert.match(result.lines.at(-1), /^preflight:deb FAILED \(1 requirement\(s\) not met: build:desktop/);
  });

  it('a build that timed out says so', async () => {
    const docker = fakeDocker({ build: () => ({ code: 1, output: '', timedOut: true, sourceCode: 0 }) });
    const result = await run(docker);
    assert.match(result.lines.join('\n'), /\(exit 1, timed out\)/);
  });

  it('a read-back that fails still goes on to the installs (the package exists), and its failed lines are in the verdict', async () => {
    const docker = fakeDocker({ check: () => ({ code: 1, output: 'deb-check: FAIL  control Version is exactly the release\'s: Version is "1.19.8-4242"\ndeb-check: FAILED (1 of 30 requirements)\n', timedOut: false, sourceCode: 0 }) });
    const result = await run(docker);
    assert.equal(result.ok, false);
    assert.ok(docker.kinds().includes('install'));
    assert.match(result.lines.join('\n'), /FAIL {2}the package read back by deb-check: deb-check: FAILED \(1 of 30 requirements\): deb-check: FAIL {2}control Version is exactly the release's/);
    removedAll(docker, [`aim-deb-build-${ID}`, `aim-deb-smoke-${ID}`, `aim-deb-debian-${ID}`, `aim-deb-ubuntu-${ID}`]);
  });

  it('a read-back that fails shows the first 40 lines of every list of findings it wrote, right after its own output, in the build container; one that passes asks for none', async () => {
    const docker = fakeDocker({ check: () => ({ code: 1, output: 'deb-check: FAILED (1 of 30 requirements)\n', timedOut: false, sourceCode: 0 }) });
    const result = await run(docker);
    const kinds = docker.kinds();
    assert.equal(kinds[kinds.indexOf('check') + 1], 'findings', 'straight after the read-back');
    const call = docker.calls.find((c) => c.kind === 'findings');
    assert.deepEqual(call.args.slice(0, 4), ['exec', `aim-deb-build-${ID}`, 'sh', '-c']);
    assert.match(call.args[4], /for f in \/tmp\/aim-deb-ctl\/findings-\*\.txt; do .*head -n 40 "\$f"/);
    assert.ok(call.options.timeoutMs > 0);
    const at = result.lines.findIndex((line) => line === 'preflight:deb: the findings the read-back kept (the first 40 lines of each):');
    assert.ok(at > 0);
    assert.deepEqual(result.lines.slice(at + 1, at + 3), ['preflight:deb:   == /tmp/aim-deb-ctl/findings-set-id.txt', 'preflight:deb:   ./opt/AIM/chrome-sandbox is -rwsr-xr-x']);
    const good = fakeDocker();
    await run(good);
    assert.ok(!good.kinds().includes('findings'));
  });

  it('a package that did not arrive intact (another SHA-256) ends the stage before the installs, and the build container goes as soon as the checksums were compared', async () => {
    const docker = fakeDocker();
    const result = await run(docker, { files: fakeFiles({ hash: 'e'.repeat(64) }) });
    assert.deepEqual(docker.kinds().slice(-2), ['copy-out', 'remove']);
    removedAll(docker, [`aim-deb-build-${ID}`]);
    assert.equal(result.ok, false);
    assert.match(result.lines.join('\n'), new RegExp(`FAIL  the package left the build container intact.*the container says ${HASH}, the copy is ${'e'.repeat(64)}`));
    assert.ok(!result.lines.join('\n').includes('docker pull'));
  });

  it('a pull that fails fails that image and goes on to the next', async () => {
    let pulls = 0;
    const docker = fakeDocker({ pull: () => ((pulls += 1) === 1 ? { code: 1, output: 'Error response from daemon: toomanyrequests: rate limit', timedOut: false, sourceCode: 0 } : ok()) });
    const result = await run(docker);
    assert.equal(result.ok, false);
    assert.match(result.lines.join('\n'), /FAIL {2}debian:12: pulled: docker pull ended with 1: Error response from daemon: toomanyrequests/);
    assert.equal(docker.kinds().filter((kind) => kind === 'install').length, 1, 'ubuntu:24.04 still ran');
    removedAll(docker, [`aim-deb-build-${ID}`, `aim-deb-smoke-${ID}`, `aim-deb-ubuntu-${ID}`]);
  });

  it('an install test that found a problem fails with the requirement\'s own line and detail, in that image only', async () => {
    const bad = goodSteps();
    bad.set('policy', ['aim:\n  Installed: (none)\n  Candidate: 9.9-1', 0]);
    const docker = fakeDocker({ install: (args) => ok(args[1].includes('ubuntu') ? UBUNTU_OUTPUT : stepsText(bad)) });
    const result = await run(docker);
    const failed = result.lines.filter((line) => line.startsWith('preflight:deb: FAIL'));
    assert.equal(failed.length, 1);
    assert.match(failed[0], /\[debian:12\] the distribution offers no package of its own named aim.*the distribution offers a package named aim \(Candidate: 9\.9-1\)/);
  });

  it('an install test that timed out says so, and what it printed before is still judged', async () => {
    const docker = fakeDocker({ install: () => ({ code: 137, output: DEBIAN_OUTPUT.slice(0, DEBIAN_OUTPUT.indexOf('@@STEP standin-install\n')), timedOut: true, sourceCode: 0 }) });
    const result = await run(docker);
    const text = result.lines.join('\n');
    assert.match(text, /FAIL {2}\[debian:12\] the install test ended inside its 15 minutes: the time-out ended it/);
    assert.match(text, /FAIL {2}\[debian:12\] an install over the running stand-in FAILS.*the step standin-install did not run/);
  });

  it('a command that throws (docker is not there) is a failed requirement, and the clean-up still runs', async () => {
    const docker = fakeDocker({ tree: () => new Error('spawn docker ENOENT') });
    const result = await run(docker);
    assert.equal(result.ok, false);
    assert.match(result.lines.join('\n'), /FAIL {2}the stage ran to its end: spawn docker ENOENT/);
    removedAll(docker, [`aim-deb-build-${ID}`]);
  });

  it('a build container that does not start leaves nothing to remove but its name, which is removed anyway', async () => {
    const docker = fakeDocker({ run: () => ({ code: 125, output: 'docker: Error response from daemon: pull access denied', timedOut: false, sourceCode: 0 }) });
    const result = await run(docker);
    assert.equal(result.ok, false);
    assert.match(result.lines.join('\n'), /FAIL {2}the build container started: docker run ended with 125/);
    removedAll(docker, [`aim-deb-build-${ID}`]);
  });

  it('a version that is not MAJOR.MINOR.PATCH (a blank, a `;`, a quote, a newline, a suffix) stops the stage with a sentence before anything is started: no image, no container, no command', async () => {
    for (const version of ['1.19.8; rm -rf /', '1.19 8', '1.19.8\n', "1.19.8'", '1.19.8-4242', '1.19', '', undefined, 1.19]) {
      const docker = fakeDocker();
      let asked = 0;
      const result = await run(docker, { version, ensureImage: () => { asked += 1; return Promise.resolve(TAG); } });
      assert.equal(result.ok, false, String(version));
      assert.deepEqual(docker.kinds(), [], String(version));
      assert.equal(asked, 0, 'the image is not even looked for');
      assert.match(result.lines[0], /^preflight:deb: FAIL {2}the release's version is MAJOR\.MINOR\.PATCH: .* is not: no container was started$/);
      assert.match(result.lines.at(-1), /^preflight:deb FAILED \(1 requirement\(s\) not met: the release's version is MAJOR\.MINOR\.PATCH\)$/);
    }
    const good = fakeDocker();
    assert.equal((await run(good, { version: '1.19.8' })).ok, true);
  });

  it('reads the install script from the tested tree by git (the same tree the package is built from), and a script the tree lacks stops the stage with a sentence and removes what it made', async () => {
    const asked = [];
    const docker = fakeDocker();
    const result = await run(docker, { readTreeFile: (tree, file) => { asked.push([tree, file]); return 'text'; } });
    assert.equal(result.ok, true);
    assert.deepEqual(asked, [['TREE', 'scripts/deb-install-test.sh']]);
    const lacking = fakeDocker();
    const failed = await run(lacking, { readTreeFile: () => { throw new Error('git show TREE:scripts/deb-install-test.sh failed: fatal: path does not exist'); } });
    assert.equal(failed.ok, false);
    assert.deepEqual(lacking.kinds().filter((kind) => kind !== 'remove'), []);
    assert.match(failed.lines.join('\n'), /FAIL {2}the stage ran to its end: git show TREE:scripts\/deb-install-test\.sh failed/);
  });

  it('does not read the install script from the checkout that runs it: the stage\'s source has no read of deb-install-test.sh from its own folder', () => {
    const text = readFileSync(path.join(ROOT, 'scripts', 'preflight-deb.mjs'), 'utf8');
    assert.ok(!/readFileSync\([^)]*deb-install-test/.test(text));
    assert.match(text, /const readTreeFile = \(at, file\) => \{\n {4}const shown = runSync\('git', \['show', `\$\{at\}:\$\{file\}`\]\);/);
  });

  it('a lane image that is not for x64 is said and the stage is SKIPPED, not passed: it builds nothing, its verdict line says skipped and why, and its exit code is its own (the arm64 package is made on the x64 machine from the arm64 machine\'s folder: Task 233)', async () => {
    const docker = fakeDocker({ architecture: () => ok('arm64\n') });
    const result = await run(docker);
    assert.equal(result.ok, true, 'a skip is not a failure');
    assert.equal(result.skipped, true);
    assert.deepEqual(docker.kinds(), ['architecture']);
    assert.match(result.lines[0], /^preflight:deb: not run: the lane image is arm64, and this stage builds and installs the x64 package/);
    assert.equal(result.lines.at(-1), 'preflight:deb SKIPPED (the lane image is arm64, not amd64: nothing was built or installed)');
    assert.ok(!result.lines.some((line) => line.includes('PASSED')));
    assert.deepEqual([exitCodeOf({ ok: true }), exitCodeOf({ ok: false }), exitCodeOf(result)], [0, 1, SKIPPED_EXIT]);
    assert.equal(SKIPPED_EXIT, 77);
  });
});

describe('the app smoke step, when it does not pass', () => {
  const smokeLine = (result) => result.lines.find((line) => line.startsWith('preflight:deb: FAIL  the app smoke'));
  const removedSmoke = (docker) => docker.calls.filter((call) => call.kind === 'remove').map((call) => call.args.at(-1)).includes(`aim-deb-smoke-${ID}`);

  it('exit 0 with a SKIPPED line is a failure of the step, said as the stage\'s own mistake; the installs do not run and the container is removed', async () => {
    const docker = fakeDocker({ smoke: () => ok('preflight:app SKIPPED (no app was given: on Linux it runs against a package\'s payload; the package stage gives it one, or pass --app=<folder>)\n') });
    const result = await run(docker);
    assert.equal(result.ok, false);
    assert.match(smokeLine(result), /FAIL {2}the app smoke \(preflight:app\) on the unpacked package: it ended with exit 0 and a SKIPPED line, and the stage always passes --app, so the stage is wrong: preflight:app SKIPPED/);
    assert.ok(!docker.kinds().includes('install') && !docker.kinds().includes('pull'), 'a package whose app does not start is not installed twice');
    assert.ok(removedSmoke(docker));
    assert.match(result.lines.at(-1), /^preflight:deb FAILED \(1 requirement\(s\) not met: the app smoke \(preflight:app\) on the unpacked package\)$/);
    assert.ok(result.lines.includes('preflight:deb: the install tests did not run: the packaged app did not pass the app smoke, so the package is not installed twice'));
  });

  it('exit 2 (a refusal) shows the sentence the smoke gave; any other exit is a failure with the smoke\'s FAILED line', async () => {
    const refused = await run(fakeDocker({ smoke: () => ({ code: 2, output: 'preflight:app: --app folder /tmp/x does not exist\n', timedOut: false, sourceCode: 0 }) }));
    assert.match(smokeLine(refused), /it refused to run \(exit 2\): preflight:app: --app folder \/tmp\/x does not exist \(took 2\.5 s\)$/);
    const red = await run(fakeDocker({ smoke: () => ({ code: 1, output: 'preflight:app: checking\npreflight:app: FAILED at the first start: no window\npreflight:app FAILED in 1.2 min\n', timedOut: false, sourceCode: 0 }) }));
    assert.match(smokeLine(red), /it ended with exit 1: preflight:app FAILED in 1\.2 min \(took 2\.5 s\)$/);
  });

  it('exit 0 without the PASSED line, a PASSED line with another exit, and a time-out are failures', async () => {
    const quiet = await run(fakeDocker({ smoke: () => ok('preflight:app: checking\n') }));
    assert.match(smokeLine(quiet), /exit 0 but no `preflight:app PASSED` line/);
    const lying = await run(fakeDocker({ smoke: () => ({ code: 1, output: 'preflight:app PASSED in 1.0 min\n', timedOut: false, sourceCode: 0 }) }));
    assert.equal(lying.ok, false);
    assert.ok(smokeLine(lying));
    const late = await run(fakeDocker({ smoke: () => ({ code: 137, output: 'preflight:app: still going\n', timedOut: true, sourceCode: 0 }) }));
    assert.match(smokeLine(late), /ended by its bound of 20 minutes/);
  });

  it('a smoke container that does not start, a tree that does not go in and a package that does not go in each fail the step with docker\'s words, and the container is removed', async () => {
    for (const [kind, override, expected] of [
      ['smoke-run', () => ({ code: 125, output: 'docker: Error response from daemon: unable to find the seccomp profile', timedOut: false, sourceCode: 0 }), /the app smoke container started: docker run ended with 125: docker: Error response/],
      ['smoke-package', () => ({ code: 1, output: 'no space left', timedOut: false, sourceCode: 0 }), /the package went into the app smoke container from a file \(no mount\): docker exec ended with 1: no space left/],
    ]) {
      const docker = fakeDocker({ [kind]: override });
      const result = await run(docker);
      assert.equal(result.ok, false, kind);
      assert.match(result.lines.join('\n'), expected, kind);
      assert.ok(!docker.kinds().includes('smoke'), kind);
      assert.ok(removedSmoke(docker), kind);
    }
    let trees = 0;
    const docker = fakeDocker({ tree: () => ((trees += 1) === 2 ? { code: 1, output: 'tar: short read', timedOut: false, sourceCode: 0 } : ok()) });
    const result = await run(docker);
    assert.match(result.lines.join('\n'), /FAIL {2}the tree went into the app smoke container as a tar stream: docker exec 1, git archive 0: tar: short read/);
    assert.ok(removedSmoke(docker));
  });

  it('says that the app smoke DID NOT RUN, and why, when its container could not be started or the tree or the package could not be put in: not that the app did not start', async () => {
    let trees = 0;
    for (const [overrides, why] of [
      [{ 'smoke-run': () => ({ code: 125, output: 'docker: Error response from daemon: no such profile', timedOut: false, sourceCode: 0 }) }, /\(the app smoke container could not be started: docker run ended with 125: docker: Error response from daemon: no such profile\)/],
      [{ tree: () => ((trees += 1) === 2 ? { code: 1, output: 'tar: short read', timedOut: false, sourceCode: 0 } : ok()) }, /\(the tree could not be put into the app smoke container: docker exec 1, git archive 0: tar: short read\)/],
      [{ 'smoke-package': () => ({ code: 1, output: 'no space left', timedOut: false, sourceCode: 0 }) }, /\(the package could not be put into the app smoke container: docker exec ended with 1: no space left\)/],
    ]) {
      trees = 0;
      const result = await run(fakeDocker(overrides));
      assert.equal(result.ok, false);
      const line = result.lines.find((l) => l.startsWith('preflight:deb: the install tests did not run'));
      assert.match(line, /^preflight:deb: the install tests did not run: the app smoke did not run /);
      assert.match(line, why);
      assert.match(line, /, so the package is not installed twice$/);
      assert.ok(!line.includes('did not start'), line);
    }
  });

  it('takes the number of the smoke\'s bound from the limits the stage was given: the in-container timeout, the line and the time-out sentence', async () => {
    const limits = { ...LIMITS, smoke: 600 };
    const docker = fakeDocker({ smoke: () => ({ code: 137, output: 'preflight:app: still going\n', timedOut: true, sourceCode: 0 }) });
    const result = await run(docker, { limits });
    const smoke = docker.calls.find((call) => call.kind === 'smoke');
    assert.deepEqual(smoke.args.slice(4, 7), ['timeout', '--kill-after=60', '600']);
    assert.equal(smoke.options.timeoutMs, (600 + 120) * 1000);
    assert.ok(result.lines.some((line) => line.includes('(bound 10 minutes; its own lines follow)')));
    assert.match(smokeLine(result), /ended by its bound of 10 minutes/);
    assert.equal(smokeVerdict({ code: 137, output: 'x\n', timedOut: true }, { smoke: 300 }).problem, 'it was ended by its bound of 5 minutes: x');
  });

  it('a smoke that throws is a failed requirement of the stage, and everything made is still removed', async () => {
    const docker = fakeDocker({ smoke: () => new Error('spawn docker ENOENT') });
    const result = await run(docker);
    assert.equal(result.ok, false);
    assert.match(result.lines.join('\n'), /FAIL {2}the stage ran to its end: spawn docker ENOENT/);
    assert.ok(removedSmoke(docker));
  });

  it('a peaks read that fails does not fail the step: the line says the files could not be read', async () => {
    const result = await run(fakeDocker({ peaks: () => ({ code: 1, output: 'OCI runtime exec failed', timedOut: false, sourceCode: 0 }) }));
    assert.equal(result.ok, true, result.lines.join('\n'));
    assert.ok(result.lines.includes("preflight:deb: the smoke container's peaks (information only, nothing asserts them): the cgroup files could not be read"));
  });
});

describe('--smoke: the app smoke alone, on a package that exists', () => {
  const SMOKE_FILE = path.join(path.sep, 'packages', `aim_${VERSION}_amd64.deb`);
  const runAlone = (docker, extra = {}) => {
    const files = extra.files ?? fakeFiles();
    const lines = [];
    return runSmokeAlone({
      exec: docker.exec,
      ensureImage: () => Promise.resolve(TAG),
      tree: 'TREE',
      profile: PROFILE,
      version: VERSION,
      id: ID,
      label: 'abc-1',
      smokeFile: SMOKE_FILE,
      log: (line) => lines.push(line),
      files,
      clock: steadyClock(),
      ...extra,
    }).then((result) => ({ ...result, files, logged: lines }));
  };

  it('runs ONLY the smoke: the image looked at, the container, the tree, the package from the given file, the control fields, the smoke, the peaks and the removal; no build, no read-back, no pull, no install and no temporary folder', async () => {
    const docker = fakeDocker();
    const result = await runAlone(docker);
    assert.equal(result.ok, true, result.lines.join('\n'));
    assert.deepEqual(docker.kinds(), ['architecture', 'smoke-run', 'tree', 'smoke-package', 'smoke-control', 'smoke', 'peaks', 'remove']);
    assert.deepEqual(docker.calls.find((call) => call.kind === 'smoke-package').options.stdin, { file: SMOKE_FILE }, 'the file it was given, not a copy');
    assert.deepEqual(result.files.log, [], 'no temporary folder made, nothing copied, and above all nothing removed: the file is the caller\'s');
    const text = docker.calls.map((call) => call.args.join(' ')).join('\n');
    for (const never of ['pull', 'build:desktop', 'deb-check', 'apt-get', 'SYS_PTRACE', 'install-test']) assert.ok(!text.replace('--pull never', '').includes(never), never);
    assert.ok(docker.calls.find((call) => call.kind === 'smoke-run').args.join(' ').includes('--pull never'), 'the pull rule of the container is `never`');
  });

  it('says its verdict as the smoke alone, naming the file, so that nobody reads it as the whole stage; the lines before say what it did not do', async () => {
    const result = await runAlone(fakeDocker());
    assert.equal(result.lines.at(-1), `preflight:deb PASSED (the app smoke alone, on ${SMOKE_FILE})`);
    assert.ok(!result.lines.includes('preflight:deb PASSED'));
    assert.ok(result.lines.includes(`preflight:deb: the app smoke alone, on ${SMOKE_FILE}: no build, no read-back, no install tests, no pull and no network (the lane image ${TAG} is on this machine)`), result.lines.join('\n'));
    assert.ok(result.lines.includes(`preflight:deb: not proven by this stage: ${NOT_PROVEN.join('; ')}`));
    assert.ok(result.lines.some((line) => line.startsWith('preflight:deb: ok    the file is the Debian package aim of this tree\'s version') && line.includes(VERSION)), 'the control fields read inside the container, against this tree\'s version');
    assert.deepEqual(result.logged, result.lines);
  });

  it('checks the control fields with dpkg-deb -f inside the container, as the unprivileged user, on the file it was put in', async () => {
    const docker = fakeDocker();
    await runAlone(docker);
    const control = docker.calls.find((call) => call.kind === 'smoke-control');
    assert.deepEqual(control.args, ['exec', `aim-deb-smoke-${ID}`, 'dpkg-deb', '-f', '/home/node/aim-smoke/aim.deb', 'Package', 'Version', 'Architecture']);
    assert.deepEqual(control.args, dockerCommands.smokeControl(`aim-deb-smoke-${ID}`));
    assert.ok(control.options.timeoutMs > 0);
  });

  it('refuses a file that dpkg-deb cannot read, a package that is not aim, and another version of the tree: its container is removed and the smoke does not run', async () => {
    const cases = [
      [() => ({ code: 2, output: 'dpkg-deb: error: aim.deb is not a Debian format archive\n', timedOut: false, sourceCode: 0 }), /FAIL {2}the file is the Debian package aim of this tree's version: it is not a Debian package that dpkg-deb can read \(dpkg-deb -f ended with 2: dpkg-deb: error: aim\.deb is not a Debian format archive\)/],
      [() => ok('Package: other\nVersion: 1.19.8\nArchitecture: amd64\n'), /FAIL {2}the file is the Debian package aim of this tree's version: it is the package other, not aim/],
      [() => ok('Package: aim\nVersion: 1.18.0\nArchitecture: amd64\n'), /FAIL {2}the file is the Debian package aim of this tree's version: it is version 1\.18\.0 and this tree's is 1\.19\.8/],
      [() => ok('Package: aim\nArchitecture: amd64\n'), /it states no Version/],
      [() => ok('Package: aim\nVersion: 1.19.8\n'), /it states no Architecture/],
      [() => ok('Package: aim\nVersion: 1.19.8\nArchitecture: arm64\n'), new RegExp(`FAIL {2}the file is the Debian package aim of this tree's version: it is built for arm64, and the lane image ${TAG} is for amd64`)],
      [() => ok('Package: aim\nVersion: 1.19.8\nArchitecture: all\n'), /it is built for all, and the lane image/],
    ];
    for (const [control, expected] of cases) {
      const docker = fakeDocker({ 'smoke-control': control });
      const result = await runAlone(docker);
      assert.equal(result.ok, false);
      assert.match(result.lines.join('\n'), expected);
      assert.ok(!docker.kinds().includes('smoke'));
      assert.deepEqual(docker.calls.filter((call) => call.kind === 'remove').map((call) => call.args.at(-1)), [`aim-deb-smoke-${ID}`]);
    }
  });

  it('a red smoke is a failed verdict that says it is the smoke alone', async () => {
    const result = await runAlone(fakeDocker({ smoke: () => ({ code: 1, output: 'preflight:app FAILED in 0.4 min\n', timedOut: false, sourceCode: 0 }) }));
    assert.equal(result.ok, false);
    assert.match(result.lines.at(-1), /^preflight:deb FAILED \(the app smoke alone, on .*; 1 requirement\(s\) not met: the app smoke \(preflight:app\) on the unpacked package\)$/);
  });

  it('a lane image that is not here starts nothing and says why', async () => {
    const docker = fakeDocker();
    const noImage = await runAlone(docker, { ensureImage: () => { throw new Error('the lane image aim-lane-test:0123456789ab is not on this machine, and this command builds nothing and pulls nothing: make it with `corepack pnpm preflight:lane`'); } });
    assert.equal(noImage.ok, false);
    assert.deepEqual(docker.kinds(), []);
    assert.match(noImage.lines.join('\n'), /FAIL {2}the stage ran to its end: the lane image aim-lane-test:0123456789ab is not on this machine/);
  });

  it('runs on a lane image of any architecture when the package is built for it (the arm64 lane calls it) and says which it is: arm64 on arm64 and amd64 on amd64 pass', async () => {
    const docker = fakeDocker({ architecture: () => ok('arm64\n'), 'smoke-control': () => ok('Package: aim\nVersion: 1.19.8\nArchitecture: arm64\n') });
    const result = await runAlone(docker);
    assert.equal(result.ok, true, result.lines.join('\n'));
    assert.ok(docker.kinds().includes('smoke'));
    assert.ok(result.lines.some((line) => line.startsWith(`preflight:deb: the lane image ${TAG} is for arm64`)));
    assert.ok(result.lines.includes("preflight:deb: ok    the file is the Debian package aim of this tree's version: 1.19.8, arm64"), result.lines.join('\n'));
    const same = await runAlone(fakeDocker());
    assert.ok(same.lines.includes("preflight:deb: ok    the file is the Debian package aim of this tree's version: 1.19.8, amd64"));
  });

  it('refuses an arm64 package for an amd64 lane image and an amd64 package for an arm64 one, naming both, before the smoke starts (exit 1: a judged package); the container is removed', async () => {
    for (const [image, built] of [['amd64', 'arm64'], ['arm64', 'amd64']]) {
      const docker = fakeDocker({ architecture: () => ok(image + '\n'), 'smoke-control': () => ok(`Package: aim\nVersion: 1.19.8\nArchitecture: ${built}\n`) });
      const result = await runAlone(docker);
      assert.equal(result.ok, false);
      assert.equal(exitCodeOf(result), 1);
      assert.ok(result.lines.some((line) => line === `preflight:deb: FAIL  the file is the Debian package aim of this tree's version: it is built for ${built}, and the lane image ${TAG} is for ${image}`), result.lines.join('\n'));
      assert.ok(!docker.kinds().includes('smoke'));
      assert.deepEqual(docker.calls.filter((call) => call.kind === 'remove').map((call) => call.args.at(-1)), [`aim-deb-smoke-${ID}`]);
    }
    const unknown = await runAlone(fakeDocker({ architecture: () => ok('\n') }));
    assert.equal(unknown.ok, false);
    assert.match(unknown.lines.join('\n'), /it is built for amd64, and the lane image .* is for an unknown architecture/);
  });

  it('removes the smoke container when a command throws', async () => {
    const docker = fakeDocker({ smoke: () => new Error('spawn docker ENOENT') });
    const result = await runAlone(docker);
    assert.equal(result.ok, false);
    assert.deepEqual(docker.calls.filter((call) => call.kind === 'remove').map((call) => call.args.at(-1)), [`aim-deb-smoke-${ID}`]);
    assert.deepEqual(result.files.log, []);
  });
});

describe('the smoke\'s verdict and peaks, as parsed results', () => {
  const result = (code, output, timedOut = false) => ({ code, output, timedOut, sourceCode: 0 });

  it('passes ONLY on exit 0 together with the line `preflight:app PASSED`', () => {
    assert.deepEqual(smokeVerdict(result(0, 'a\npreflight:app PASSED in 2.0 min\n')), { ok: true, line: 'preflight:app PASSED in 2.0 min' });
    assert.deepEqual(smokeVerdict(result(0, 'preflight:app PASSED\r\n')), { ok: true, line: 'preflight:app PASSED' });
    for (const [done, why] of [
      [result(0, 'preflight:app SKIPPED (no app was given)\n'), /SKIPPED line/],
      [result(0, ''), /no `preflight:app PASSED` line/],
      [result(0, 'preflight:app PASSEDX\n'), /no `preflight:app PASSED` line/],
      [result(0, 'xpreflight:app PASSED\n'), /no `preflight:app PASSED` line/],
      [result(0, 'preflight:app PASSED in 1 min\npreflight:app FAILED in 1 min\n'), /FAILED/],
      [result(1, 'preflight:app PASSED in 1 min\n'), /exit 1/],
      [result(2, 'sentence one\nthe refusal\n'), /refused to run \(exit 2\): the refusal$/],
      [result(3, 'x\n'), /exit 3: x$/],
      [result(137, 'x\n', true), /bound of 20 minutes/],
    ]) {
      const verdict = smokeVerdict(done);
      assert.equal(verdict.ok, false);
      assert.match(verdict.problem, why);
    }
  });

  it('says the peaks as information: memory and processes, each against its limit, and where a file does not exist, which cgroup and kernel it needs', () => {
    assert.equal(peaksLine(PEAKS_OUTPUT), "preflight:deb: the smoke container's peaks (information only, nothing asserts them): memory 3.6 GiB of 6.0 GiB (memory.peak), processes 288 of 2048 (pids.peak)");
    assert.equal(peaksLine('memory.peak none\nmemory.max none\npids.peak none\npids.max none\n'), "preflight:deb: the smoke container's peaks (information only, nothing asserts them): memory not measured here (memory.peak needs cgroup v2 and kernel 5.19), processes not measured here (pids.peak needs cgroup v2 and kernel 6.1)");
    assert.match(peaksLine('memory.peak 1073741824\nmemory.max max\npids.peak 5\npids.max max\n'), /memory 1\.0 GiB of no limit \(memory\.peak\), processes 5 of no limit \(pids\.peak\)/);
    assert.match(peaksLine('garbage'), /the cgroup files could not be read$/);
  });

  it('is told what the stage does not prove, without "the app starting", and with the INSTALLED app, a real desktop, a bus and arm64', () => {
    assert.ok(!NOT_PROVEN.some((entry) => entry.startsWith('the app starting')));
    const text = NOT_PROVEN.join('; ');
    assert.match(text, /the INSTALLED app starting/);
    assert.match(text, /root-owned/);
    assert.match(text, /AppArmor/);
    assert.match(text, /menu entry/);
    assert.match(text, /real desktop/);
    assert.match(text, /bus/);
    assert.match(text, /arm64/);
  });
});

describe('names, labels and commands', () => {
  it('names every container aim-deb-<what>-<id> and labels it for the gate only when the gate gave a label', () => {
    const names = containerNames('f00d');
    assert.deepEqual([names.build, names.install('debian:12'), names.install('ubuntu:24.04')], ['aim-deb-build-f00d', 'aim-deb-debian-f00d', 'aim-deb-ubuntu-f00d']);
    assert.deepEqual(labelArgs('abc-1'), ['--label', 'aim-gate=abc-1']);
    assert.deepEqual(labelArgs(undefined), []);
    assert.deepEqual(labelArgs(''), []);
    const without = dockerCommands.startBuild({ name: 'x', label: undefined, tag: 'img', seconds: 5 });
    assert.ok(!without.includes('--label'));
  });

  it('wires the clean-up of a signal to every name the stage can make, and nothing else of docker runs outside the stage\'s own table', () => {
    const text = readFileSync(path.join(ROOT, 'scripts', 'preflight-deb.mjs'), 'utf8');
    assert.match(text, /removeOnSignal\(\{ proc: process, remove: removeAllSync, exit: \(code\) => process\.exit\(code\) \}\);/);
    assert.match(text, /for \(const name of allNames\) runSync\('docker', dockerCommands\.remove\(name\), \{ stdio: 'ignore' \}\);/);
    assert.match(text, /const allNames = \[names\.build, names\.smoke, \.\.\.DISTROS\.map\(\(distro\) => names\.install\(distro\.image\)\)\];/);
    assert.match(text, /\.finally\(removeAllSync\)/);
    assert.ok(text.indexOf('removeOnSignal(') < text.indexOf('const stage = smoke === undefined'), 'the handlers are in place before the first container can exist');
    assert.match(text, /if \(process\.argv\[1\] && import\.meta\.url === pathToFileURL\(process\.argv\[1\]\)\.href\) main\(\);/);
  });

  it('runs the smoke alone without a build, a pull or a network: main asks docker only whether the lane image is there (laneImageHere), and a signal removes the smoke container', () => {
    const text = readFileSync(path.join(ROOT, 'scripts', 'preflight-deb.mjs'), 'utf8');
    assert.match(text, /ensureImage: \(\) => laneImageHere\(\{ runner: \{ runSync \}, tree \}\)/);
    assert.match(text, /import \{ ensureLaneImage, laneImageHere \} from '\.\/lane-image\.mjs';/);
    assert.ok(text.indexOf('removeOnSignal(') < text.indexOf(': runSmokeAlone({'), 'the handlers are in place before the first container can exist');
  });

  it('is a script of package.json and is not run by anything but preflight:linux and a hand', () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.scripts['preflight:deb'], 'node scripts/preflight-deb.mjs');
    assert.ok(!pkg.scripts.preflight.includes('preflight:deb'), 'the Windows gate does not run it: it needs Linux containers and the lane image');
  });
});

describe('the real exec', () => {
  const { start } = runner(ROOT, process.env);
  const exec = realExec({ start, write: () => undefined });
  const node = (code) => [process.execPath, '-e', code];

  it('captures what a command printed on both streams and its exit code', async () => {
    const done = await exec({ argv: node("console.log('out'); console.error('err'); process.exitCode = 3"), timeoutMs: 20_000 });
    assert.deepEqual([done.code, done.timedOut, done.output.split('\n').toSorted().join('|')], [3, false, '|err|out']);
  });

  it('feeds a text, a file and the output of another command to the standard input', async () => {
    const reader = node("let s = ''; process.stdin.on('data', (c) => (s += c)); process.stdin.on('end', () => console.log('got:' + s))");
    assert.equal((await exec({ argv: reader, stdin: { text: 'hello' }, timeoutMs: 20_000 })).output.trim(), 'got:hello');
    assert.equal((await exec({ argv: reader, stdin: { file: path.join(ROOT, 'LICENSE') }, timeoutMs: 20_000 })).output.trim().startsWith('got:MIT License'), true);
    const piped = await exec({ argv: reader, stdin: { argv: node("process.stdout.write('from a producer')") }, timeoutMs: 20_000 });
    assert.deepEqual([piped.output.trim(), piped.code, piped.sourceCode], ['got:from a producer', 0, 0]);
  });

  it('writes the standard output of a command to a file that is complete when the result comes (a package of hundreds of megabytes is read from a pipe)', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'aim-deb-exec-'));
    try {
      const file = path.join(folder, 'out.bin');
      const done = await exec({ argv: node("process.stdout.write('x'.repeat(3000000)); console.error('noted')"), stdoutFile: file, timeoutMs: 20_000 });
      assert.equal(statSync(file).size, 3_000_000);
      assert.equal(done.output.trim(), 'noted', 'the standard error is still kept as the output');
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('ends the command when the producer of its input fails, and says the producer\'s exit code', async () => {
    const waits = node('process.stdin.resume(); setTimeout(() => {}, 600000)');
    const done = await exec({ argv: waits, stdin: { argv: node('process.exit(3)') }, timeoutMs: 60_000 });
    assert.equal(done.sourceCode, 3);
    assert.notEqual(done.code, 0);
    assert.equal(done.timedOut, false);
  });

  it('ends a command that outlives its bound, and says it timed out', async () => {
    const done = await exec({ argv: node('setTimeout(() => {}, 600000)'), timeoutMs: 400 });
    assert.equal(done.timedOut, true);
    assert.notEqual(done.code, 0);
  });

  it('keeps only the last lines of a long output when asked for a tail, and echoes everything unless it is quiet', async () => {
    const echoed = [];
    const loud = realExec({ start, write: (text) => echoed.push(text) });
    const done = await loud({ argv: node("for (let i = 1; i <= 50; i++) console.log('line ' + i)"), timeoutMs: 20_000, tail: 3 });
    assert.equal(done.output, 'line 48\nline 49\nline 50');
    const shown = echoed.join('').split('\n');
    assert.ok(shown.includes('line 1') && shown.includes('line 50'), 'everything was echoed');
    const quiet = await loud({ argv: node("console.log('x')"), timeoutMs: 20_000, quiet: true });
    assert.equal(quiet.output.trim(), 'x');
    assert.ok(!echoed.join('').split('\n').includes('x'), 'the quiet command was not echoed');
  });

  it('says a command that could not start, with code 1', async () => {
    const done = await exec({ argv: [path.join(ROOT, 'no-such-program-here')], timeoutMs: 20_000 });
    assert.equal(done.code, 1);
    assert.match(done.output, /could not start/);
  });
});

// What `main` gathers before its first docker command, on the REAL repository: a real git, the real tools manifest, the real package.json. (A tree made by `git archive` has no .git: there only Jenkins' checkout runs this.)
describe('the stage\'s inputs, from the checkout itself', { skip: !existsSync(path.join(ROOT, '.git')) }, () => {
  const { runSync } = runner(ROOT, process.env);
  const inputs = () => stageInputs({ root: ROOT, runSync, argv: ['--out=' + path.join(ROOT, 'results', 'deb')], env: { AIM_GATE_LABEL: 'abc-1' } });

  it('are a tree id, the release\'s version, the bundled Node\'s version for linux-x64, the install script of that tree, the --out folder, an id, the names and the gate\'s label', () => {
    const got = inputs();
    assert.match(got.tree, /^[0-9a-f]{40,64}$/);
    assert.match(got.version, /^\d+\.\d+\.\d+$/);
    assert.equal(got.version, JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);
    assert.match(got.nodeVersion, /^\d+\.\d+\.\d+$/);
    assert.equal(got.nodeVersion, JSON.parse(readFileSync(path.join(ROOT, 'scripts', 'tools-manifest.json'), 'utf8')).platforms['linux-x64'].node.version);
    assert.ok(got.installScript.startsWith('#!/bin/bash\n'), 'a non-empty script that begins with its shebang');
    assert.ok(!got.installScript.includes('\r'), 'read from the tree it has the LF line ends bash needs, whatever the checkout\'s own conversion is');
    assert.equal(got.installScript, readFileSync(path.join(ROOT, 'scripts', 'deb-install-test.sh'), 'utf8').replaceAll('\r\n', '\n'));
    assert.equal(got.out, path.join(ROOT, 'results', 'deb'));
    assert.match(got.id, /^[0-9a-f]{8}$/);
    assert.equal(got.label, 'abc-1');
    assert.deepEqual(got.allNames, [`aim-deb-build-${got.id}`, `aim-deb-smoke-${got.id}`, `aim-deb-debian-${got.id}`, `aim-deb-ubuntu-${got.id}`]);
    for (const name of got.allNames) assert.match(name, /^aim-deb-[a-z]+-[0-9a-f]{8}$/);
    assert.equal(got.readTreeFile(got.tree, 'scripts/deb-install-test.sh'), got.installScript);
  });

  it('give no --out and no label when none was given, and a new id each time', () => {
    const plain = stageInputs({ root: ROOT, runSync, argv: [], env: {} });
    assert.equal(plain.out, undefined);
    assert.equal(plain.label, undefined);
    assert.notEqual(plain.id, inputs().id);
  });

  it('read --smoke=<file> as an absolute path, name only the smoke container for the clean-up on a signal, and refuse --smoke with --out, an empty --smoke and --smoke given twice', () => {
    const smoke = stageInputs({ root: ROOT, runSync, argv: ['--smoke=' + path.join('some', 'aim_1.19.0_amd64.deb')], env: {}, isFile: () => true });
    assert.equal(smoke.smoke, path.resolve('some', 'aim_1.19.0_amd64.deb'));
    assert.equal(smoke.out, undefined);
    assert.deepEqual(smoke.allNames, [`aim-deb-smoke-${smoke.id}`], 'the one container this mode can make');
    assert.equal(stageInputs({ root: ROOT, runSync, argv: [], env: {} }).smoke, undefined);
    assert.throws(() => stageInputs({ root: ROOT, runSync, argv: ['--smoke=a.deb', '--out=x'], env: {}, isFile: () => true }), /--smoke runs only the app smoke on a package that exists and copies nothing out: it cannot be given with --out/);
    assert.throws(() => stageInputs({ root: ROOT, runSync, argv: ['--out=x', '--smoke=a.deb'], env: {} }), /cannot be given with --out/);
    assert.throws(() => stageInputs({ root: ROOT, runSync, argv: ['--smoke='], env: {} }), /--smoke needs the path of a \.deb file: --smoke=<file>/);
    assert.throws(() => stageInputs({ root: ROOT, runSync, argv: ['--smoke=a.deb', '--smoke=b.deb'], env: {} }), /--smoke is given twice/);
  });

  it('refuse --smoke for a file that is missing, a name that is no .deb and a tree whose version is no release version, each as a sentence (main ends with exit 2), before any container', () => {
    const argv = ['--smoke=' + path.join('some', 'aim_1.19.0_amd64.deb')];
    assert.throws(() => stageInputs({ root: ROOT, runSync, argv, env: {}, isFile: () => false }), /--smoke names a file that exists: .*aim_1\.19\.0_amd64\.deb is not a file; usage: /);
    assert.throws(() => stageInputs({ root: ROOT, runSync, argv: ['--smoke=' + path.join('some', 'aim.rpm')], env: {}, isFile: () => true }), /--smoke names a Debian package: .*aim\.rpm does not end in \.deb; usage: /);
    const oddVersion = (command, args, options) => (command === 'git' && args[0] === 'show' && args[1].endsWith(':package.json') ? { status: 0, stdout: '{"version":"1.19"}' } : runSync(command, args, options));
    assert.throws(() => stageInputs({ root: ROOT, runSync: oddVersion, argv, env: {}, isFile: () => true }), /the release's version is MAJOR\.MINOR\.PATCH: "1\.19" \(from the tested tree's package\.json\) is not; usage: /);
    assert.equal(stageInputs({ root: ROOT, runSync, argv, env: {}, isFile: () => true }).version, JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);
  });

  it('needs, for --smoke, neither the install script nor a Node entry of the tools manifest: a tree without them still runs it (the whole stage still does)', () => {
    const without = (command, args, options) => (command === 'git' && args[0] === 'show' && args[1].endsWith(':scripts/deb-install-test.sh') ? { status: 128, stdout: '', stderr: 'fatal: path does not exist' } : runSync(command, args, options));
    const bare = { platforms: { 'linux-x64': { tools: {} } } };
    const argv = ['--smoke=' + path.join('some', 'aim_1.19.0_amd64.deb')];
    const got = stageInputs({ root: ROOT, runSync: without, argv, env: {}, manifest: bare, isFile: () => true });
    assert.equal(got.installScript, undefined);
    assert.equal(got.nodeVersion, undefined);
    assert.match(got.smoke, /aim_1\.19\.0_amd64\.deb$/);
    assert.throws(() => stageInputs({ root: ROOT, runSync: without, argv: [], env: {}, manifest: bare }), /deb-install-test\.sh failed|has no Node for linux-x64/);
    assert.throws(() => stageInputs({ root: ROOT, runSync, argv: [], env: {}, manifest: bare }), /has no Node for linux-x64/);
  });

  it('say what is wrong in a sentence: a file the tree lacks, a manifest with no Node for linux-x64, an unknown argument', () => {
    assert.throws(() => inputs().readTreeFile(inputs().tree, 'scripts/no-such-file.sh'), /git show .*no-such-file\.sh failed/);
    assert.throws(() => stageInputs({ root: ROOT, runSync, argv: ['--outt=x'], env: {} }), /unknown argument '--outt=x'.*usage: corepack pnpm preflight:deb \[--out=<folder>\]/);
    assert.throws(() => stageInputs({ root: ROOT, runSync, argv: [], env: {}, manifest: { platforms: { 'linux-x64': { tools: {} } } } }), /has no Node for linux-x64/);
  });
});

// The pieces of `main` that start programs, run for real on this machine without a container (a real git, a real temporary folder, node itself as the program).
describe('the host side of the stage, run for real', () => {
  it('copies, hashes, sizes and removes a file in a temporary folder of this machine (the folder, the copy and the hash work from a Windows path)', async () => {
    const folder = realFiles.makeFolder();
    try {
      const file = path.join(folder, 'aim_1.0.0_amd64.deb');
      writeFileSync(file, 'package bytes');
      assert.equal(realFiles.size(file), 13);
      assert.equal(realFiles.size(path.join(folder, 'missing')), 0);
      assert.equal(await realFiles.sha256(file), createHash('sha256').update('package bytes').digest('hex'));
      const target = realFiles.copyTo(file, path.join(folder, 'out', 'deeper'));
      assert.equal(readFileSync(target, 'utf8'), 'package bytes');
      assert.equal(path.basename(target), 'aim_1.0.0_amd64.deb');
    } finally {
      realFiles.remove(folder);
    }
    assert.equal(existsSync(folder), false);
  });

  it('hands every docker command to a program unchanged through the command line of this machine: a newline, quotes, braces and blanks in an argument arrive as they were written (a program that prints the arguments it was started with stands in for docker)', async () => {
    const { start } = runner(ROOT, process.env);
    const exec = realExec({ start, write: () => undefined });
    const echo = 'console.log(JSON.stringify(process.argv.slice(1)))';
    const commands = [
      dockerCommands.inspectArchitecture('aim-lane-test:x'), dockerCommands.digest('debian:12'), dockerCommands.treeIn('n'), dockerCommands.build('n'), dockerCommands.check('n', 'aim_1.0.0_amd64.deb'),
      dockerCommands.dangling('n'), dockerCommands.findings('n'), dockerCommands.putPackage('n'), dockerCommands.putScript('n'), dockerCommands.runInstall('n', { version: '1.0.0', dropCapability: true }),
      dockerCommands.startBuild({ name: 'n', label: 'abc-1', tag: 't', seconds: 5 }), dockerCommands.startInstall({ name: 'n', label: undefined, image: 'debian:12', seconds: 5 }),
      dockerCommands.startSmoke({ name: 'n', label: 'abc-1', tag: 't', seconds: 5, profile: 'C:\\Users\\a b\\scripts\\seccomp.json' }), dockerCommands.putSmokePackage('n'), dockerCommands.runSmoke('n'), dockerCommands.smokePeaks('n'),
    ];
    for (const argv of commands) {
      const done = await exec({ argv: [process.execPath, '-e', echo, ...argv], timeoutMs: 30_000 });
      assert.deepEqual(JSON.parse(done.output), argv);
    }
  });

  it('ends the command itself with exit 2 and a sentence, starting nothing, for --smoke=<a path that does not exist>, a name that is no .deb and --smoke with --out', async () => {
    const { start } = runner(ROOT, process.env);
    const exec = realExec({ start, write: () => undefined });
    const script = path.join(ROOT, 'scripts', 'preflight-deb.mjs');
    const missing = path.join(tmpdir(), 'aim-deb-no-such-folder', 'aim_1.19.0_amd64.deb');
    for (const [argv, sentence] of [
      [['--smoke=' + missing], /--smoke names a file that exists: .*aim_1\.19\.0_amd64\.deb is not a file/],
      [[ '--smoke=' + path.join(ROOT, 'LICENSE')], /--smoke names a Debian package: .*LICENSE does not end in \.deb/],
      [['--smoke=' + missing, '--out=x'], /cannot be given with --out/],
    ]) {
      const done = await exec({ argv: [process.execPath, script, ...argv], timeoutMs: 120_000, quiet: true });
      assert.equal(done.code, 2, done.output);
      assert.match(done.output, sentence);
      assert.ok(!done.output.includes('preflight:deb:'), 'no step of the stage was started');
    }
  });

  it('says whether a path is a file of this machine: a file is, a folder and a missing path are not', () => {
    const folder = realFiles.makeFolder();
    try {
      const file = path.join(folder, 'aim_1.0.0_amd64.deb');
      writeFileSync(file, 'x');
      assert.deepEqual([realFiles.isFile(file), realFiles.isFile(folder), realFiles.isFile(path.join(folder, 'missing'))], [true, false, false]);
    } finally {
      realFiles.remove(folder);
    }
  });

  it('reads every file the lane image is built from out of the real tree and names its tag, asking docker only whether the image is there (no build is started)', { skip: !existsSync(path.join(ROOT, '.git')) }, async () => {
    const { runSync } = runner(ROOT, process.env);
    const { tree } = stageInputs({ root: ROOT, runSync, argv: [], env: {} });
    const asked = [];
    const docker = (cmd, args) => (cmd === 'git' ? runSync(cmd, args) : (asked.push([cmd, ...args].join(' ')), { status: 0, stdout: '' }));
    const tag = await ensureLaneImage({ runner: { run: () => Promise.reject(new Error('a build was started')), runSync: docker }, tree, log: () => undefined });
    assert.match(tag, /^aim-lane-test:[0-9a-f]{12}$/);
    assert.match(asked[0], /^docker image inspect aim-lane-test:[0-9a-f]{12}$/);
  });

  it('pipes git archive of the checkout into a program\'s standard input as the tree goes into a container, and the program reads a tar stream', { skip: !existsSync(path.join(ROOT, '.git')) }, async () => {
    const { start } = runner(ROOT, process.env);
    const exec = realExec({ start, write: () => undefined });
    const count = "let n = 0; let head = Buffer.alloc(0); process.stdin.on('data', (c) => { n += c.length; if (head.length < 600) head = Buffer.concat([head, c]); }); process.stdin.on('end', () => console.log(n + ' ' + head.subarray(257, 262).toString()))";
    const done = await exec({ argv: [process.execPath, '-e', count], stdin: { argv: ['git', 'archive', '--format=tar', 'HEAD'] }, timeoutMs: 120_000 });
    assert.deepEqual([done.code, done.sourceCode], [0, 0]);
    const [bytes, magic] = done.output.trim().split(' ');
    assert.ok(Number(bytes) > 100_000, done.output);
    assert.equal(magic, 'ustar');
  });
});
