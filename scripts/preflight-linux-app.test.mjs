// Tests for scripts/preflight-linux-app.mjs (design 6.10, Task 232): the orchestration of the Linux app stage with an injected `exec` that answers each docker command from a table: the order of the commands, the names
// and labels, the bounds, what is mounted (nothing), the smoke container's options (exactly), the clean-up on success, failure and a thrown error, `--app`, and what the stage prints. The real thing (the lane image,
// the build, the smoke on a virtual display) is only ever run by the gate and Jenkins. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { describe, it } from 'node:test';
import { LIMITS, NOT_PROVEN, SKIPPED_EXIT, SMOKE_OPTIONS, SMOKE_SCRIPT, containerNames, dockerCommands, exitCodeOf, formatElapsed, labelArgs, parseArguments, peaksLine, realExec, realFiles, runLinuxAppStage, runSmokeAlone, smokeVerdict, stageInputs, trackingFiles } from './preflight-linux-app.mjs';
import { ensureLaneImage } from './lane-image.mjs';
import { runner } from './run.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const TAG = 'aim-lane-test:0123456789ab';
const HASH = 'c'.repeat(64);
const ID = 'abc12345';
const BUILD = `aim-linuxapp-build-${ID}`;
const SMOKE = `aim-linuxapp-smoke-${ID}`;
const TEMP_TAR = path.join(path.sep, 'fake', 'temp', 'linux-unpacked.tar');

const ok = (output = '') => ({ code: 0, output, timedOut: false, sourceCode: 0 });
const PROFILE = path.join(path.sep, 'checkout', 'scripts', 'seccomp-userns-test-container.json');
/** What the app smoke prints when it passes (its own lines, then the verdict), and what the smoke container's cgroup files say. */
const SMOKE_OUTPUT = 'preflight:linux-app: the virtual display :99 is up\npreflight:app: the app\'s processes: Chromium\'s sandbox is on, proved from outside: 1 renderer(s)\npreflight:app PASSED in 2.0 min\n';
const PEAKS_OUTPUT = 'memory.peak 3901497344\nmemory.max 6442450944\npids.peak 288\npids.max 2048\n';

/** An `exec` that answers each docker command from a table (`overrides` replace a row), and records every call. */
function fakeDocker(overrides = {}) {
  const calls = [];
  const answer = (args, options) => {
    const joined = args.join(' ');
    const rules = [
      [() => args[0] === 'image' && args[3] === '{{.Architecture}}', () => ok('amd64\n'), 'architecture'],
      [() => args[0] === 'run' && args.includes('--network'), () => ok('0123456789abcdef\n'), 'smoke-run'],
      [() => args[0] === 'run', () => ok('0123456789abcdef\n'), 'run'],
      [() => args[0] === 'rm', () => ok(args[3]), 'remove'],
      [() => joined.includes('/home/node/aim-smoke/app') && joined.includes('tar -xf -'), () => ok(), 'smoke-app'],
      [() => joined.includes('preflight-app.mjs'), () => ok(SMOKE_OUTPUT), 'smoke'],
      [() => joined.includes('memory.peak'), () => ok(PEAKS_OUTPUT), 'peaks'],
      [() => joined.includes('tar -xf -'), () => ok(), 'tree'],
      [() => joined.includes('build:desktop'), () => ok('build-desktop: done'), 'build'],
      [() => args.includes('-cf') && joined.includes('/home/node/aim-linux-app.tar'), () => ok(), 'pack'],
      [() => args.includes('sha256sum'), () => ok(`${HASH}  /home/node/aim-linux-app.tar\n`), 'checksum'],
      [() => args.includes('cat') && options.stdoutFile !== undefined, () => ok(), 'copy-out'],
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
  return runLinuxAppStage({
    exec: docker.exec,
    ensureImage: () => Promise.resolve(TAG),
    tree: 'TREE',
    profile: PROFILE,
    id: ID,
    label: 'abc-1',
    log: (line) => lines.push(line),
    files,
    clock: steadyClock(),
    ...extra,
  }).then((result) => ({ ...result, files, logged: lines }));
};

const removedNames = (docker) => docker.calls.filter((call) => call.kind === 'remove').map((call) => call.args.at(-1));

describe('the stage, when everything holds', () => {
  it('issues the docker commands in this order: the image\'s architecture, the build container, the tree in, the build, the tar of the app, its checksum, the copy out, the build container removed, then the app smoke (its container, the tree, the app, the smoke, the peaks, the container removed)', async () => {
    const docker = fakeDocker();
    const result = await run(docker);
    assert.equal(result.ok, true, result.lines.join('\n'));
    assert.deepEqual(docker.kinds(), ['architecture', 'run', 'tree', 'build', 'pack', 'checksum', 'copy-out', 'remove', 'smoke-run', 'tree', 'smoke-app', 'smoke', 'peaks', 'remove']);
    assert.deepEqual(removedNames(docker), [BUILD, SMOKE], 'the build container as soon as the tar is out and compared, the smoke container as soon as it has been read');
  });

  it('runs no install and no pull: the stage has no package any more, so no image but the lane image is used and no command touches a network', async () => {
    const docker = fakeDocker();
    await run(docker);
    const text = docker.calls.map((call) => call.args.join(' ')).join('\n');
    for (const never of ['pull', 'debian:12', 'ubuntu:24.04', 'SYS_PTRACE', 'dpkg', 'deb-check', 'install-test', 'apt-get', '.deb']) assert.ok(!text.replace('--pull never', '').includes(never), never);
    const images = docker.calls.filter((call) => call.kind === 'run' || call.kind === 'smoke-run').map((call) => call.args.at(-3));
    assert.deepEqual(images, [TAG, TAG]);
  });

  it('runs the app smoke after the tar is on this machine: the app goes in from the same temporary file it was copied to', async () => {
    const docker = fakeDocker();
    await run(docker);
    const kinds = docker.kinds();
    assert.ok(kinds.indexOf('smoke') > kinds.indexOf('copy-out'));
    const put = docker.calls.find((call) => call.kind === 'smoke-app');
    assert.deepEqual(put.options.stdin, { file: TEMP_TAR });
    assert.deepEqual(put.args, dockerCommands.putSmokeApp(SMOKE));
    assert.deepEqual(put.args, ['exec', '-i', SMOKE, 'sh', '-c', 'mkdir -p /home/node/aim-smoke/app && tar -xf - -C /home/node/aim-smoke/app']);
    const trees = docker.calls.filter((call) => call.kind === 'tree');
    assert.equal(trees.length, 2);
    assert.deepEqual(trees[1].options.stdin, { argv: ['git', 'archive', '--format=tar', 'TREE'] }, 'the tree the stage tests, as the build container gets it');
    assert.deepEqual(trees[1].args, ['exec', '-i', SMOKE, 'sh', '-c', 'cd /w && tar -xf -']);
  });

  it('starts the smoke container from the lane image with EXACTLY these options (and the name, the label, the pull rule and a life of its own): no network, the unprivileged user, init, 1 GiB of shared memory, no new privileges, the repository\'s seccomp profile, every capability dropped, 2048 processes, 6 GiB; nothing mounted, no privilege', async () => {
    const docker = fakeDocker();
    await run(docker);
    const start = docker.calls.find((call) => call.kind === 'smoke-run');
    const life = LIMITS.tree + LIMITS.copy + LIMITS.smoke + 120 + 2 * LIMITS.quick;
    assert.deepEqual(start.args, [
      'run', '-d', '--rm', '--pull', 'never', '--name', SMOKE, '--label', 'aim-gate=abc-1',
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

  it('runs the smoke as the unprivileged user in the tree: a virtual display waited for with xdpyinfo, and node scripts/preflight-app.mjs --app=<the extracted app>, inside a timeout of twenty minutes', async () => {
    const docker = fakeDocker();
    await run(docker);
    const smoke = docker.calls.find((call) => call.kind === 'smoke');
    assert.deepEqual(smoke.args.slice(0, 9), ['exec', '-w', '/w', SMOKE, 'timeout', '--kill-after=60', '1200', 'sh', '-c']);
    assert.equal(smoke.args[9], SMOKE_SCRIPT);
    assert.equal(smoke.options.timeoutMs, (LIMITS.smoke + 120) * 1000);
    assert.ok(!smoke.args.includes('-u') && !smoke.args.includes('--user'), 'as the container\'s own user, node');
    assert.match(SMOKE_SCRIPT, /^set -eu\napp=\/home\/node\/aim-smoke\/app\n/);
    assert.match(SMOKE_SCRIPT, /Xvfb :99 -screen 0 1280x800x24 -nolisten tcp/);
    assert.match(SMOKE_SCRIPT, /xdpyinfo/);
    assert.ok(SMOKE_SCRIPT.includes('tries=$((tries + 1))') && SMOKE_SCRIPT.includes('[ "$tries" -ge 50 ]'), 'the wait for the display is bounded: 50 tries of 0.2 s');
    assert.match(SMOKE_SCRIPT, /node scripts\/preflight-app\.mjs --app="\$app"\s*$/, 'the last command: its exit code is the script\'s');
    for (const never of ['--no-sandbox', 'sudo', 'apt-get', 'chmod u+s', 'chmod 4755', 'chown', 'root', 'curl', 'wget', 'pnpm', 'git ', 'dpkg']) assert.ok(!SMOKE_SCRIPT.includes(never), never);
  });

  it('reads the smoke container\'s peaks after the smoke and before it is removed, as information: the memory and process peaks of its cgroup, quiet, and a line that says them', async () => {
    const docker = fakeDocker();
    const result = await run(docker);
    const kinds = docker.kinds();
    assert.equal(kinds[kinds.indexOf('smoke') + 1], 'peaks');
    assert.equal(kinds[kinds.indexOf('peaks') + 1], 'remove');
    const peaks = docker.calls.find((call) => call.kind === 'peaks');
    assert.equal(peaks.options.quiet, true);
    assert.deepEqual(peaks.args.slice(0, 4), ['exec', SMOKE, 'sh', '-c']);
    assert.match(peaks.args[4], /memory\.peak/);
    assert.match(peaks.args[4], /pids\.peak/);
    assert.ok(result.lines.includes("preflight:linux-app: the smoke container's peaks (information only, nothing asserts them): memory 3.6 GiB of 6.0 GiB (memory.peak), processes 288 of 2048 (pids.peak)"), result.lines.join('\n'));
  });

  it('says the smoke\'s requirement with the time it took, and passes the app smoke\'s own lines through to the output (they are echoed by the exec, not quiet)', async () => {
    const docker = fakeDocker();
    const result = await run(docker);
    const line = result.lines.find((l) => l.startsWith('preflight:linux-app: ok    the app smoke'));
    assert.equal(line, 'preflight:linux-app: ok    the app smoke (preflight:app) on the unpacked app: preflight:app PASSED in 2.0 min (took 2.5 s)');
    const smoke = docker.calls.find((call) => call.kind === 'smoke');
    assert.notEqual(smoke.options.quiet, true);
    assert.equal(smoke.options.tail ?? 0, 0, 'all of its output is kept for the verdict, not its tail');
  });

  it('starts the build container from the lane image as the unprivileged user, named and labelled for the gate, with a life of its own that ends it whatever happens here', async () => {
    const docker = fakeDocker();
    await run(docker);
    const start = docker.calls.find((call) => call.kind === 'run');
    assert.deepEqual(start.args.slice(0, 9), ['run', '-d', '--rm', '--name', BUILD, '--label', 'aim-gate=abc-1', '--user', 'node']);
    assert.equal(start.args[9], TAG);
    assert.deepEqual(start.args.slice(10, 11), ['sleep']);
    assert.equal(Number(start.args[11]), LIMITS.tree + LIMITS.build + LIMITS.copy + 3 * LIMITS.quick);
  });

  it('puts the tree in as a tar stream from git archive, and the app out of the build container into a file and into the smoke container from that file: no mount anywhere', async () => {
    const docker = fakeDocker();
    await run(docker);
    const tree = docker.calls.find((call) => call.kind === 'tree');
    assert.deepEqual(tree.options.stdin, { argv: ['git', 'archive', '--format=tar', 'TREE'] });
    assert.deepEqual(tree.args, ['exec', '-i', BUILD, 'sh', '-c', 'cd /w && tar -xf -']);
    const out = docker.calls.find((call) => call.kind === 'copy-out');
    assert.equal(out.options.stdoutFile, TEMP_TAR);
    assert.deepEqual(out.args, ['exec', BUILD, 'cat', '/home/node/aim-linux-app.tar']);
    // (`docker rm -f -v` has a -v of its own: it removes the container's anonymous volumes.)
    // (the smoke container's own options are pinned exactly in a test of their own: it is the one container with a network option, `none`)
    for (const call of docker.calls.filter((c) => c.kind !== 'remove' && c.kind !== 'smoke-run')) for (const flag of ['-v', '--volume', '--mount', '--privileged', '--device', '--pid', '--network', '--net']) assert.ok(!call.args.includes(flag), `${flag} in ${call.args.join(' ')}`);
    for (const flag of ['-v', '--volume', '--mount', '--privileged', '--device', '--pid']) assert.ok(!docker.calls.find((c) => c.kind === 'smoke-run').args.includes(flag), flag);
    for (const call of docker.calls.filter((c) => c.kind === 'remove')) assert.deepEqual(call.args.slice(0, 3), ['rm', '-f', '-v']);
  });

  it('builds with `corepack pnpm build:desktop --target=linux --arch=x64 --dir`, without --fetch, with the image\'s fetched tools folder, inside a timeout of its own', async () => {
    const docker = fakeDocker();
    await run(docker);
    const build = docker.calls.find((call) => call.kind === 'build');
    assert.deepEqual(build.args, [
      'exec', '-w', '/w', '-e', 'AIM_BUNDLED_TOOLS_DIR=/opt/aim-tools/linux-x64', BUILD, 'timeout', '--kill-after=60', '1800', 'corepack', 'pnpm', 'build:desktop', '--target=linux', '--arch=x64', '--dir',
    ]);
    assert.ok(!build.args.includes('--fetch'));
    assert.equal(build.options.timeoutMs, (LIMITS.build + 120) * 1000);
  });

  it('packs the unpacked app (the folder linux-unpacked of the build) as a tar in the build container and reads its checksum there, each by the right arguments', async () => {
    const docker = fakeDocker();
    await run(docker);
    assert.deepEqual(docker.calls.find((c) => c.kind === 'pack').args, ['exec', '-w', '/w', BUILD, 'tar', '-cf', '/home/node/aim-linux-app.tar', '-C', 'dist/desktop/linux-unpacked', '.']);
    assert.deepEqual(docker.calls.find((c) => c.kind === 'checksum').args, ['exec', BUILD, 'sha256sum', '/home/node/aim-linux-app.tar']);
  });

  it('bounds every command: the build and the smoke by the table, the tree and the copies by ten minutes, the quick ones by two', async () => {
    const docker = fakeDocker();
    await run(docker);
    for (const call of docker.calls) assert.ok(Number.isFinite(call.options.timeoutMs) && call.options.timeoutMs > 0, `${call.kind} has no bound`);
    const bound = (kind) => docker.calls.find((call) => call.kind === kind).options.timeoutMs;
    assert.equal(bound('tree'), LIMITS.tree * 1000);
    assert.equal(bound('pack'), LIMITS.copy * 1000);
    assert.equal(bound('copy-out'), LIMITS.copy * 1000);
    assert.equal(bound('checksum'), LIMITS.quick * 1000);
    assert.equal(bound('smoke-app'), LIMITS.copy * 1000);
    assert.deepEqual([LIMITS.build, LIMITS.smoke, LIMITS.tree, LIMITS.copy, LIMITS.quick], [1800, 1200, 600, 600, 120], 'the first bounds: 30 minutes for the build, 20 for the smoke');
  });

  it('prints one line per requirement, what is not proven, and a verdict', async () => {
    const docker = fakeDocker();
    const result = await run(docker);
    const text = result.lines.join('\n');
    assert.deepEqual(result.logged, result.lines, 'each line is also logged as it is made');
    assert.match(text, /preflight:linux-app: ok {4}build:desktop --target=linux --arch=x64 --dir without --fetch makes the unpacked app \(exit 0\)/);
    assert.match(text, /preflight:linux-app: ok {4}the unpacked app was packed as a tar in the build container \(exit 0\)/);
    assert.match(text, new RegExp(`preflight:linux-app: ok    the unpacked app left the build container intact: 123456789 bytes, SHA-256 ${HASH}`));
    assert.ok(text.includes(`preflight:linux-app: not proven by this stage: ${NOT_PROVEN.join('; ')}`));
    assert.equal(result.lines.at(-1), 'preflight:linux-app PASSED');
    assert.ok(!text.includes('preflight:linux-app: FAIL'));
  });

  it('says what is not proven: the installed app, the AppArmor route and the .deb are gone and the AppImage is Sprint 20\'s, a real desktop and a bus, and arm64', () => {
    const text = NOT_PROVEN.join('; ');
    assert.match(text, /an INSTALLED app \(the \.deb, its installs in debian:12 and ubuntu:24\.04 and the AppArmor route Ubuntu 24\.04 gave Chromium's sandbox are gone with the package/);
    assert.match(text, /root-owned/);
    assert.match(text, /the AppImage \(Sprint 20's: nothing here builds, runs or proves it\)/);
    assert.match(text, /menu entry/);
    assert.match(text, /real desktop/);
    assert.match(text, /bus/);
    assert.match(text, /arm64/);
    assert.ok(!NOT_PROVEN.some((entry) => entry.startsWith('the app starting')), 'the app starting IS what the stage proves');
  });

  it('says how long each step took, as information at the end of its line: the image check, the tree in, the build, the tar, the copy-out', async () => {
    const result = await run(fakeDocker());
    const took = (start) => result.lines.filter((line) => line.startsWith(start));
    for (const start of [
      `preflight:linux-app: the lane image ${TAG} is for amd64`, `preflight:linux-app: the tree went into ${BUILD} as a tar stream`, 'preflight:linux-app: ok    build:desktop --target=linux --arch=x64 --dir without --fetch makes',
      'preflight:linux-app: ok    the unpacked app was packed', 'preflight:linux-app: ok    the unpacked app left the build container intact', `preflight:linux-app: the tree went into ${SMOKE} as a tar stream`, `preflight:linux-app: the unpacked app went into ${SMOKE} from`,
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

  it('removes this machine\'s temporary folder at the end too', async () => {
    const result = await run(fakeDocker());
    assert.deepEqual(result.files.log, ['make', `remove ${path.join(path.sep, 'fake', 'temp')}`]);
  });
});

describe('the stage, when something fails, still removes everything it made', () => {
  const removedAll = (docker, names) => assert.deepEqual(removedNames(docker).toSorted(), names.toSorted());

  it('a build that fails: no tar, no smoke, the build container removed, a verdict that says why', async () => {
    const docker = fakeDocker({ build: () => ({ code: 2, output: 'a\nb\nbuild-desktop: electron-builder exited with 1', timedOut: false, sourceCode: 0 }) });
    const result = await run(docker);
    assert.equal(result.ok, false);
    assert.deepEqual(docker.kinds(), ['architecture', 'run', 'tree', 'build', 'remove']);
    removedAll(docker, [BUILD]);
    assert.match(result.lines.join('\n'), /preflight:linux-app: FAIL {2}build:desktop --target=linux --arch=x64 --dir without --fetch makes the unpacked app \(exit 2\): a \| b \| build-desktop: electron-builder exited with 1/);
    assert.match(result.lines.at(-1), /^preflight:linux-app FAILED \(1 requirement\(s\) not met: build:desktop/);
  });

  it('a build that timed out says so', async () => {
    const docker = fakeDocker({ build: () => ({ code: 1, output: '', timedOut: true, sourceCode: 0 }) });
    const result = await run(docker);
    assert.match(result.lines.join('\n'), /\(exit 1, timed out\)/);
  });

  it('a tar that cannot be made ends the stage before the copy and the smoke, with the container\'s words', async () => {
    const docker = fakeDocker({ pack: () => ({ code: 2, output: 'tar: dist/desktop/linux-unpacked: Cannot chdir: No such file or directory', timedOut: false, sourceCode: 0 }) });
    const result = await run(docker);
    assert.equal(result.ok, false);
    assert.deepEqual(docker.kinds(), ['architecture', 'run', 'tree', 'build', 'pack', 'remove']);
    assert.match(result.lines.join('\n'), /FAIL {2}the unpacked app was packed as a tar in the build container \(exit 2\): tar: dist\/desktop\/linux-unpacked: Cannot chdir/);
    removedAll(docker, [BUILD]);
  });

  it('an app that did not arrive intact (another SHA-256) ends the stage before the smoke, and the build container goes as soon as the checksums were compared', async () => {
    const docker = fakeDocker();
    const result = await run(docker, { files: fakeFiles({ hash: 'e'.repeat(64) }) });
    assert.deepEqual(docker.kinds().slice(-2), ['copy-out', 'remove']);
    removedAll(docker, [BUILD]);
    assert.equal(result.ok, false);
    assert.match(result.lines.join('\n'), new RegExp(`FAIL  the unpacked app left the build container intact.*the container says ${HASH}, the copy is ${'e'.repeat(64)}`));
    assert.ok(!docker.kinds().includes('smoke'));
  });

  it('a command that throws (docker is not there) is a failed requirement, and the clean-up still runs', async () => {
    const docker = fakeDocker({ tree: () => new Error('spawn docker ENOENT') });
    const result = await run(docker);
    assert.equal(result.ok, false);
    assert.match(result.lines.join('\n'), /FAIL {2}the stage ran to its end: spawn docker ENOENT/);
    removedAll(docker, [BUILD]);
    assert.deepEqual(result.files.log, ['make', `remove ${path.join(path.sep, 'fake', 'temp')}`], 'the temporary folder goes too');
  });

  it('a build container that does not start leaves nothing to remove but its name, which is removed anyway', async () => {
    const docker = fakeDocker({ run: () => ({ code: 125, output: 'docker: Error response from daemon: pull access denied', timedOut: false, sourceCode: 0 }) });
    const result = await run(docker);
    assert.equal(result.ok, false);
    assert.match(result.lines.join('\n'), /FAIL {2}the build container started: docker run ended with 125/);
    removedAll(docker, [BUILD]);
  });

  it('a lane image that is not for x64 is said and the stage is SKIPPED, not passed: it builds nothing, its verdict line says skipped and why, and its exit code is its own (the arm64 app is built on the arm64 machine and started there with --app)', async () => {
    const docker = fakeDocker({ architecture: () => ok('arm64\n') });
    const result = await run(docker);
    assert.equal(result.ok, true, 'a skip is not a failure');
    assert.equal(result.skipped, true);
    assert.deepEqual(docker.kinds(), ['architecture']);
    assert.match(result.lines[0], /^preflight:linux-app: not run: the lane image is arm64, and this stage builds the x64 app/);
    assert.equal(result.lines.at(-1), 'preflight:linux-app SKIPPED (the lane image is arm64, not amd64: nothing was built or started)');
    assert.ok(!result.lines.some((line) => line.includes('PASSED')));
    assert.deepEqual([exitCodeOf({ ok: true }), exitCodeOf({ ok: false }), exitCodeOf(result)], [0, 1, SKIPPED_EXIT]);
    assert.equal(SKIPPED_EXIT, 77);
  });

  // A read that did not succeed says nothing about the image: it is a failure of the stage (exit 1), never the skip (exit 77, which `preflight:linux` returns as 0).
  for (const [title, answer, said] of [
    ['exits non-zero', { code: 1, output: 'Error response from daemon: No such image\n', timedOut: false, sourceCode: 0 }, /docker image inspect ended with exit 1: Error response from daemon: No such image/],
    ['is ended by its bound', { code: 1, output: '', timedOut: true, sourceCode: 0 }, /docker image inspect was ended by its bound: no output/],
    ['answers nothing', ok(''), /its answer is not an architecture name: no output/],
    ['answers a sentence', ok('Error: something went wrong\n'), /its answer is not an architecture name: Error: something went wrong/],
  ]) {
    it(`an architecture read that ${title} is a FAILURE of the stage, not a skip: nothing is built, the verdict is FAILED and the exit code is 1`, async () => {
      const docker = fakeDocker({ architecture: () => answer });
      const result = await run(docker);
      assert.equal(result.ok, false);
      assert.notEqual(result.skipped, true);
      assert.deepEqual(docker.kinds(), ['architecture']);
      assert.match(result.lines.join('\n'), new RegExp(String.raw`FAIL  the lane image's architecture could be read: ` + said.source));
      assert.equal(result.lines.at(-1), "preflight:linux-app FAILED (1 requirement(s) not met: the lane image's architecture could be read)");
      assert.ok(!result.lines.some((line) => line.includes('SKIPPED')));
      assert.equal(exitCodeOf(result), 1);
    });
  }

  it('a warning line of docker\'s own before the answer does not hide it: the last line is the architecture, and the stage goes on as amd64 (or skips as another one)', async () => {
    const amd64 = await run(fakeDocker({ architecture: () => ok('WARNING: a plugin could not be loaded\namd64\n') }));
    assert.equal(amd64.ok, true, amd64.lines.join('\n'));
    assert.notEqual(amd64.skipped, true);
    assert.ok(amd64.lines.some((line) => line.includes('is for amd64')));
    const arm64 = await run(fakeDocker({ architecture: () => ok('WARNING: a plugin could not be loaded\narm64\n') }));
    assert.equal(arm64.skipped, true);
    assert.match(arm64.lines.at(-1), /^preflight:linux-app SKIPPED \(the lane image is arm64, not amd64/);
  });
});

describe('the app smoke step, when it does not pass', () => {
  const smokeLine = (result) => result.lines.find((line) => line.startsWith('preflight:linux-app: FAIL  the app smoke'));

  it('exit 0 with a SKIPPED line is a failure of the step, said as the stage\'s own mistake; the container is removed', async () => {
    const docker = fakeDocker({ smoke: () => ok('preflight:app SKIPPED (no app was given: on Linux it runs against an unpacked app; the Linux app stage gives it one, or pass --app=<folder>)\n') });
    const result = await run(docker);
    assert.equal(result.ok, false);
    assert.match(smokeLine(result), /FAIL {2}the app smoke \(preflight:app\) on the unpacked app: it ended with exit 0 and a SKIPPED line, and the stage always passes --app, so the stage is wrong: preflight:app SKIPPED/);
    assert.ok(removedNames(docker).includes(SMOKE));
    assert.match(result.lines.at(-1), /^preflight:linux-app FAILED \(1 requirement\(s\) not met: the app smoke \(preflight:app\) on the unpacked app\)$/);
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

  it('a smoke container that does not start, a tree that does not go in and an app that does not go in each fail the step with docker\'s words, the smoke does not run, and the container is removed', async () => {
    for (const [kind, override, expected] of [
      ['smoke-run', () => ({ code: 125, output: 'docker: Error response from daemon: unable to find the seccomp profile', timedOut: false, sourceCode: 0 }), /the app smoke container started: docker run ended with 125: docker: Error response/],
      ['smoke-app', () => ({ code: 1, output: 'no space left', timedOut: false, sourceCode: 0 }), /the unpacked app went into the app smoke container as a tar \(no mount\): docker exec ended with 1, the tar's source with 0: no space left/],
    ]) {
      const docker = fakeDocker({ [kind]: override });
      const result = await run(docker);
      assert.equal(result.ok, false, kind);
      assert.match(result.lines.join('\n'), expected, kind);
      assert.ok(!docker.kinds().includes('smoke'), kind);
      assert.ok(!docker.kinds().includes('peaks'), `${kind}: a smoke that did not run has no peaks to read`);
      assert.ok(!result.lines.some((line) => line.includes("the smoke container's peaks")), kind);
      assert.ok(removedNames(docker).includes(SMOKE), kind);
    }
    let trees = 0;
    const docker = fakeDocker({ tree: () => ((trees += 1) === 2 ? { code: 1, output: 'tar: short read', timedOut: false, sourceCode: 0 } : ok()) });
    const result = await run(docker);
    assert.match(result.lines.join('\n'), /FAIL {2}the tree went into the app smoke container as a tar stream: docker exec 1, git archive 0: tar: short read/);
    assert.ok(removedNames(docker).includes(SMOKE));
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
    assert.ok(removedNames(docker).includes(SMOKE));
  });

  it('a peaks read that fails does not fail the step: the line says the files could not be read', async () => {
    const result = await run(fakeDocker({ peaks: () => ({ code: 1, output: 'OCI runtime exec failed', timedOut: false, sourceCode: 0 }) }));
    assert.equal(result.ok, true, result.lines.join('\n'));
    assert.ok(result.lines.includes("preflight:linux-app: the smoke container's peaks (information only, nothing asserts them): the cgroup files could not be read"));
  });
});

describe('--app: the app smoke alone, on an unpacked app that exists', () => {
  const APP_FOLDER = path.join(path.sep, 'builds', 'linux-unpacked');
  const runAlone = (docker, extra = {}) => {
    const files = extra.files ?? fakeFiles();
    const lines = [];
    return runSmokeAlone({
      exec: docker.exec,
      ensureImage: () => Promise.resolve(TAG),
      tree: 'TREE',
      profile: PROFILE,
      id: ID,
      label: 'abc-1',
      appFolder: APP_FOLDER,
      log: (line) => lines.push(line),
      files,
      clock: steadyClock(),
      ...extra,
    }).then((result) => ({ ...result, files, logged: lines }));
  };

  it('runs ONLY the smoke: the image looked at, the container, the tree, the app tarred from the given folder, the smoke, the peaks and the removal; no build, no pull and no temporary folder', async () => {
    const docker = fakeDocker();
    const result = await runAlone(docker);
    assert.equal(result.ok, true, result.lines.join('\n'));
    assert.deepEqual(docker.kinds(), ['architecture', 'smoke-run', 'tree', 'smoke-app', 'smoke', 'peaks', 'remove']);
    assert.deepEqual(docker.calls.find((call) => call.kind === 'smoke-app').options.stdin, { argv: ['tar', '-cf', '-', '-C', APP_FOLDER, '.'] }, 'the folder it was given, read by tar, never copied');
    assert.deepEqual(result.files.log, [], 'no temporary folder made, nothing copied, and above all nothing removed: the folder is the caller\'s');
    const text = docker.calls.map((call) => call.args.join(' ')).join('\n');
    for (const never of ['pull', 'build:desktop', 'sha256sum', 'apt-get', 'SYS_PTRACE']) assert.ok(!text.replace('--pull never', '').includes(never), never);
    assert.ok(docker.calls.find((call) => call.kind === 'smoke-run').args.join(' ').includes('--pull never'), 'the pull rule of the container is `never`');
  });

  it('says its verdict as the smoke alone, naming the folder, so that nobody reads it as the whole stage; the lines before say what it did not do', async () => {
    const result = await runAlone(fakeDocker());
    assert.equal(result.lines.at(-1), `preflight:linux-app PASSED (the app smoke alone, on ${APP_FOLDER})`);
    assert.ok(!result.lines.includes('preflight:linux-app PASSED'));
    assert.ok(result.lines.includes(`preflight:linux-app: the app smoke alone, on ${APP_FOLDER}: no build and no network (the lane image ${TAG} is on this machine)`), result.lines.join('\n'));
    assert.ok(result.lines.includes(`preflight:linux-app: not proven by this stage: ${NOT_PROVEN.join('; ')}`));
    assert.deepEqual(result.logged, result.lines);
  });

  it('runs on a lane image of any architecture and says which it is', async () => {
    const result = await runAlone(fakeDocker({ architecture: () => ok('arm64\n') }));
    assert.equal(result.ok, true, result.lines.join('\n'));
    assert.ok(result.lines.some((line) => line.startsWith(`preflight:linux-app: the lane image ${TAG} is for arm64`)));
    const unknown = await runAlone(fakeDocker({ architecture: () => ok('\n') }));
    assert.ok(unknown.lines.some((line) => line.includes('is for an unknown architecture')));
    const failedRead = await runAlone(fakeDocker({ architecture: () => ({ code: 1, output: 'Error response from daemon: boom\n', timedOut: false, sourceCode: 0 }) }));
    assert.ok(failedRead.lines.some((line) => line.includes('is for an unknown architecture')), 'an error text is not printed as the architecture');
    assert.ok(!failedRead.lines.some((line) => line.includes('is for Error')));
    const warned = await runAlone(fakeDocker({ architecture: () => ok('WARNING: x\narm64\n') }));
    assert.ok(warned.lines.some((line) => line.startsWith(`preflight:linux-app: the lane image ${TAG} is for arm64`)));
  });

  it('a red smoke is a failed verdict that says it is the smoke alone', async () => {
    const result = await runAlone(fakeDocker({ smoke: () => ({ code: 1, output: 'preflight:app FAILED in 0.4 min\n', timedOut: false, sourceCode: 0 }) }));
    assert.equal(result.ok, false);
    assert.match(result.lines.at(-1), /^preflight:linux-app FAILED \(the app smoke alone, on .*; 1 requirement\(s\) not met: the app smoke \(preflight:app\) on the unpacked app\)$/);
  });

  it('a tar of the folder that fails (its source ends with an error) fails the step with the exit code of the source, and the smoke does not run', async () => {
    const docker = fakeDocker({ 'smoke-app': () => ({ code: 0, output: '', timedOut: false, sourceCode: 2 }) });
    const result = await runAlone(docker);
    assert.equal(result.ok, false);
    assert.match(result.lines.join('\n'), /FAIL {2}the unpacked app went into the app smoke container as a tar \(no mount\): docker exec ended with 0, the tar's source with 2/);
    assert.ok(!docker.kinds().includes('smoke'));
    assert.deepEqual(removedNames(docker), [SMOKE]);
  });

  it('a lane image that is not here starts nothing and says why', async () => {
    const docker = fakeDocker();
    const noImage = await runAlone(docker, { ensureImage: () => { throw new Error('the lane image aim-lane-test:0123456789ab is not on this machine, and this command builds nothing and pulls nothing: make it with `corepack pnpm preflight:lane`'); } });
    assert.equal(noImage.ok, false);
    assert.deepEqual(docker.kinds(), []);
    assert.match(noImage.lines.join('\n'), /FAIL {2}the stage ran to its end: the lane image aim-lane-test:0123456789ab is not on this machine/);
  });

  it('removes the smoke container when a command throws', async () => {
    const docker = fakeDocker({ smoke: () => new Error('spawn docker ENOENT') });
    const result = await runAlone(docker);
    assert.equal(result.ok, false);
    assert.deepEqual(removedNames(docker), [SMOKE]);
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
    assert.equal(peaksLine(PEAKS_OUTPUT), "preflight:linux-app: the smoke container's peaks (information only, nothing asserts them): memory 3.6 GiB of 6.0 GiB (memory.peak), processes 288 of 2048 (pids.peak)");
    assert.equal(peaksLine('memory.peak none\nmemory.max none\npids.peak none\npids.max none\n'), "preflight:linux-app: the smoke container's peaks (information only, nothing asserts them): memory not measured here (memory.peak needs cgroup v2 and kernel 5.19), processes not measured here (pids.peak needs cgroup v2 and kernel 6.1)");
    assert.match(peaksLine('memory.peak 1073741824\nmemory.max max\npids.peak 5\npids.max max\n'), /memory 1\.0 GiB of no limit \(memory\.peak\), processes 5 of no limit \(pids\.peak\)/);
    assert.match(peaksLine('garbage'), /the cgroup files could not be read$/);
  });
});

describe('names, labels and commands', () => {
  it('names every container aim-linuxapp-<what>-<id> and labels it for the gate only when the gate gave a label', () => {
    const names = containerNames('f00d');
    assert.deepEqual([names.build, names.smoke], ['aim-linuxapp-build-f00d', 'aim-linuxapp-smoke-f00d']);
    assert.deepEqual(Object.keys(names), ['build', 'smoke'], 'no install container any more');
    assert.deepEqual(labelArgs('abc-1'), ['--label', 'aim-gate=abc-1']);
    assert.deepEqual(labelArgs(undefined), []);
    assert.deepEqual(labelArgs(''), []);
    const without = dockerCommands.startBuild({ name: 'x', label: undefined, tag: 'img', seconds: 5 });
    assert.ok(!without.includes('--label'));
  });

  it('wires the clean-up of a signal to every name the stage can make, and nothing else of docker runs outside the stage\'s own table', () => {
    const text = readFileSync(path.join(ROOT, 'scripts', 'preflight-linux-app.mjs'), 'utf8');
    assert.match(text, /removeOnSignal\(\{ proc: process, remove: removeAllSync, exit: \(code\) => process\.exit\(code\) \}\);/);
    assert.match(text, /for \(const name of allNames\) runSync\('docker', dockerCommands\.remove\(name\), \{ stdio: 'ignore' \}\);/);
    assert.match(text, /allNames: app === undefined \? \[names\.build, names\.smoke\] : \[names\.smoke\]/);
    assert.match(text, /for \(const folder of folders\) realFiles\.remove\(folder\);/);
    assert.match(text, /const files = trackingFiles\(realFiles, folders\);/);
    assert.equal(text.includes('files: realFiles'), false, 'the stage is given the tracking files, not the plain ones');
    assert.match(text, /\.finally\(removeAllSync\)/);
    assert.ok(text.indexOf('removeOnSignal(') < text.indexOf('const stage = app === undefined'), 'the handlers are in place before the first container can exist');
    assert.match(text, /if \(process\.argv\[1\] && import\.meta\.url === pathToFileURL\(process\.argv\[1\]\)\.href\) main\(\);/);
  });

  it('runs the smoke alone without a build, a pull or a network: main asks docker only whether the lane image is there (laneImageHere)', () => {
    const text = readFileSync(path.join(ROOT, 'scripts', 'preflight-linux-app.mjs'), 'utf8');
    assert.match(text, /ensureImage: \(\) => laneImageHere\(\{ runner: \{ runSync \}, tree \}\)/);
    assert.match(text, /import \{ ensureLaneImage, laneImageHere \} from '\.\/lane-image\.mjs';/);
    assert.ok(text.indexOf('removeOnSignal(') < text.indexOf(': runSmokeAlone({'), 'the handlers are in place before the first container can exist');
  });

  it('is a script of package.json, is not run by anything but preflight:linux and a hand, and leaves no script of the removed package stage behind', () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.scripts['preflight:linux-app'], 'node scripts/preflight-linux-app.mjs');
    assert.equal(pkg.scripts['preflight:deb'], undefined);
    assert.ok(!pkg.scripts.preflight.includes('preflight:linux-app'), 'the Windows gate does not run it: it needs Linux containers and the lane image');
    for (const gone of ['preflight-deb.mjs', 'deb-check.mjs', 'deb-install.mjs', 'deb-install-test.sh', 'test-deb-install-output.mjs']) assert.equal(existsSync(path.join(ROOT, 'scripts', gone)), false, gone);
  });
});

describe('the command line', () => {
  const isFolder = (folder) => folder === path.resolve('some', 'linux-unpacked');

  it('is nothing for the whole stage and --app=<folder> for the smoke alone, the folder made an absolute path', () => {
    assert.deepEqual(parseArguments([], isFolder), { app: undefined });
    assert.deepEqual(parseArguments([`--app=${path.join('some', 'linux-unpacked')}`], isFolder), { app: path.resolve('some', 'linux-unpacked') });
  });

  it('refuses an unknown argument (the old --out and --smoke among them), an empty --app, --app twice and a folder that is not there, each as a sentence with the usage', () => {
    assert.throws(() => parseArguments(['--outt=x'], isFolder), /unknown argument '--outt=x'.*usage: corepack pnpm preflight:linux-app/);
    assert.throws(() => parseArguments(['--out=x'], isFolder), /unknown argument '--out=x'/);
    assert.throws(() => parseArguments(['--smoke=a.deb'], isFolder), /unknown argument '--smoke=a\.deb'/);
    assert.throws(() => parseArguments(['--app='], isFolder), /--app needs the folder of an unpacked Linux app: --app=<folder>/);
    assert.throws(() => parseArguments(['--app=a', '--app=b'], isFolder), /--app is given twice/);
    assert.throws(() => parseArguments(['--app=missing'], isFolder), /--app names a folder that exists: .*missing is not a folder; usage: /);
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

  it('writes the standard output of a command to a file that is complete when the result comes (an app of hundreds of megabytes is read from a pipe)', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'aim-linuxapp-exec-'));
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

// What `main` gathers before its first docker command, on the REAL repository: a real git. (A tree made by `git archive` has no .git: there only Jenkins' checkout runs this.)
describe('the stage\'s inputs, from the checkout itself', { skip: !existsSync(path.join(ROOT, '.git')) }, () => {
  const { runSync } = runner(ROOT, process.env);

  it('are a tree id, no app folder, an id, the names of the two containers the whole stage can make and the gate\'s label', () => {
    const got = stageInputs({ root: ROOT, runSync, argv: [], env: { AIM_GATE_LABEL: 'abc-1' } });
    assert.match(got.tree, /^[0-9a-f]{40,64}$/);
    assert.equal(got.app, undefined);
    assert.match(got.id, /^[0-9a-f]{8}$/);
    assert.equal(got.label, 'abc-1');
    assert.deepEqual(got.allNames, [`aim-linuxapp-build-${got.id}`, `aim-linuxapp-smoke-${got.id}`]);
    for (const name of got.allNames) assert.match(name, /^aim-linuxapp-[a-z]+-[0-9a-f]{8}$/);
  });

  it('give no label when none was given, and a new id each time', () => {
    const plain = stageInputs({ root: ROOT, runSync, argv: [], env: {} });
    assert.equal(plain.label, undefined);
    assert.notEqual(plain.id, stageInputs({ root: ROOT, runSync, argv: [], env: {} }).id);
  });

  it('read --app=<folder> as an absolute path and name only the smoke container for the clean-up on a signal', () => {
    const smoke = stageInputs({ root: ROOT, runSync, argv: [`--app=${path.join('some', 'linux-unpacked')}`], env: {}, isFolder: () => true });
    assert.equal(smoke.app, path.resolve('some', 'linux-unpacked'));
    assert.deepEqual(smoke.allNames, [`aim-linuxapp-smoke-${smoke.id}`], 'the one container this mode can make');
  });

  it('say what is wrong in a sentence (main ends with exit 2), before any container', () => {
    assert.throws(() => stageInputs({ root: ROOT, runSync, argv: ['--app=missing-folder'], env: {}, isFolder: () => false }), /--app names a folder that exists: .*missing-folder is not a folder; usage: /);
    assert.throws(() => stageInputs({ root: ROOT, runSync, argv: ['--outt=x'], env: {} }), /unknown argument '--outt=x'.*usage: corepack pnpm preflight:linux-app/);
  });
});

// The pieces of `main` that start programs, run for real on this machine without a container (a real git, a real temporary folder, node itself as the program).
describe('the host side of the stage, run for real', () => {
  it('records every temporary folder the stage makes, so that the clean-up of a signal removes it with the app\'s tar in it (the containers\' clean-up cannot reach it)', () => {
    const folders = [];
    const tracked = trackingFiles(realFiles, folders);
    const folder = tracked.makeFolder();
    try {
      assert.deepEqual(folders, [folder]);
      writeFileSync(path.join(folder, 'linux-unpacked.tar'), 'app bytes');
      assert.equal(tracked.size(path.join(folder, 'linux-unpacked.tar')), 9, 'every other operation is the real one');
      for (const each of folders) realFiles.remove(each);
      assert.equal(existsSync(folder), false, 'what main does on a signal');
    } finally {
      realFiles.remove(folder);
    }
  });

  it('hashes, sizes and removes a file in a temporary folder of this machine (the folder and the hash work from a Windows path)', async () => {
    const folder = realFiles.makeFolder();
    try {
      const file = path.join(folder, 'linux-unpacked.tar');
      writeFileSync(file, 'app bytes');
      assert.equal(realFiles.size(file), 9);
      assert.equal(realFiles.size(path.join(folder, 'missing')), 0);
      assert.equal(await realFiles.sha256(file), createHash('sha256').update('app bytes').digest('hex'));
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
      dockerCommands.inspectArchitecture('aim-lane-test:x'), dockerCommands.treeIn('n'), dockerCommands.build('n'), dockerCommands.pack('n'), dockerCommands.checksum('n'), dockerCommands.copyOut('n'),
      dockerCommands.startBuild({ name: 'n', label: 'abc-1', tag: 't', seconds: 5 }),
      dockerCommands.startSmoke({ name: 'n', label: 'abc-1', tag: 't', seconds: 5, profile: 'C:\\Users\\a b\\scripts\\seccomp.json' }), dockerCommands.putSmokeApp('n'), dockerCommands.runSmoke('n'), dockerCommands.smokePeaks('n'),
    ];
    for (const argv of commands) {
      const done = await exec({ argv: [process.execPath, '-e', echo, ...argv], timeoutMs: 30_000 });
      assert.deepEqual(JSON.parse(done.output), argv);
    }
  });

  it('ends the command itself with exit 2 and a sentence, starting nothing, for --app=<a folder that does not exist>, an unknown argument and --app twice', async () => {
    const { start } = runner(ROOT, process.env);
    const exec = realExec({ start, write: () => undefined });
    const script = path.join(ROOT, 'scripts', 'preflight-linux-app.mjs');
    const missing = path.join(tmpdir(), 'aim-linuxapp-no-such-folder');
    for (const [argv, sentence] of [
      [['--app=' + missing], /--app names a folder that exists: .*aim-linuxapp-no-such-folder is not a folder/],
      [['--smoke=x.deb'], /unknown argument '--smoke=x\.deb'/],
      [['--app=' + missing, '--app=' + missing], /--app is given twice/],
    ]) {
      const done = await exec({ argv: [process.execPath, script, ...argv], timeoutMs: 120_000, quiet: true });
      assert.equal(done.code, 2, done.output);
      assert.match(done.output, sentence);
      assert.ok(!done.output.includes('preflight:linux-app:'), 'no step of the stage was started');
    }
  });

  it('says whether a path is a folder of this machine: a folder is, a file and a missing path are not', () => {
    const folder = realFiles.makeFolder();
    try {
      const file = path.join(folder, 'aim');
      writeFileSync(file, 'x');
      assert.deepEqual([realFiles.isFolder(folder), realFiles.isFolder(file), realFiles.isFolder(path.join(folder, 'missing'))], [true, false, false]);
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
