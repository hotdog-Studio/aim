// Tests for the container build of the AppImage (scripts/appimage-build.mjs): the file names, the script the container runs, the arguments of `docker run`, the two smoke
// containers made from the built tree, the copy-out and the clean-up. Nothing here starts Docker or git: every command goes through a runner of the test's own that records what was asked and fails the step it is told to.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { setImmediate } from 'node:timers';
import { appImageImageTag } from './appimage-image.mjs';
import { appImageFileName, buildAppImage, buildScript, buildSteps, CONTAINER_OUT, optionProblem, parseArgs, PEAK_FUNCTION, roomProblem, sizeBytes, removalArgs, runArgs, SECCOMP_FILE, smokeImageTag, smokeModes, smokeName, smokeRunArgs, STEP_EXIT_BASE, stopRemovals, updateFileName } from './appimage-build.mjs';

const OUT = path.resolve('aim-appimage-out');
const NAME = 'aim-appimage-test';
const TAG = appImageImageTag('x64');
const O = { arch: 'x64', version: '1.20.0', out: OUT, memory: '3g', name: NAME };
const DOCKER_OF = (calls, verb) => calls.filter((call) => call[0] === 'docker' && call[1] === verb);
const SMOKE_IMAGE = `aim-appimage-smoke:${NAME}`;
const SMOKE_ON = `${NAME}-smoke-on`;
const SMOKE_OFF = `${NAME}-smoke-off`;
const COPY = `${NAME}-copy`;
const APPIMAGE = 'AIM-1.20.0-linux-x86_64.AppImage';
const smokeArgs = (mode) => smokeRunArgs({ image: SMOKE_IMAGE, ...O, mode });
const LOGS = (mode) => path.join(OUT, `smoke-logs-sandbox-${mode}`);

describe('the artifact names', () => {
  it('names the AppImage of each architecture the way the packager does (x64 is x86_64)', () => {
    assert.equal(appImageFileName('1.20.0', 'x64'), 'AIM-1.20.0-linux-x86_64.AppImage');
    assert.equal(appImageFileName('1.20.0', 'arm64'), 'AIM-1.20.0-linux-arm64.AppImage');
  });

  it("names the update file of each architecture (electron-builder's latest-linux files)", () => {
    assert.equal(updateFileName('x64'), 'latest-linux.yml');
    assert.equal(updateFileName('arm64'), 'latest-linux-arm64.yml');
  });

  it('refuses an architecture it does not know', () => {
    assert.throws(() => appImageFileName('1.20.0', 'ia32'), /ia32/);
    assert.throws(() => updateFileName('ia32'), /ia32/);
  });
});

describe('buildSteps and buildScript', () => {
  it('lists the steps in order, each with a name and its command', () => {
    assert.deepEqual(buildSteps({ arch: 'x64', version: '1.20.0' }), [
      { name: 'unpack the source', command: 'tar -xf -' },
      { name: 'stamp the version', command: 'env VERSION=1.20.0 node scripts/ci-desktop.mjs stamp' },
      { name: 'install the dependencies', command: 'corepack pnpm install --frozen-lockfile' },
      { name: 'fetch the tools', command: 'corepack pnpm tools:fetch --replace --to=/caches/tools/linux-x64' },
      { name: 'build the AppImage', command: 'corepack pnpm build:desktop --target=linux --arch=x64 --fetch' },
    ]);
  });

  it('fetches into the tools volume with --replace: the build owns that folder, and a folder of an older fetch is removed and fetched again with no step by hand', () => {
    for (const arch of ['x64', 'arm64']) {
      const fetch = buildSteps({ arch, version: '1.20.0' }).find((step) => step.name === 'fetch the tools');
      assert.deepEqual(fetch.command.split(' '), ['corepack', 'pnpm', 'tools:fetch', '--replace', `--to=/caches/tools/linux-${arch}`]);
    }
    assert.ok(buildScript({ arch: 'x64', version: '1.20.0' }).includes('tools:fetch --replace --to=/caches/tools/linux-x64'));
  });

  it('has no step of build:app of its own: build:desktop makes its own server folder, which nothing else reads', () => {
    const commands = buildSteps({ arch: 'x64', version: '1.20.0' }).map((step) => step.command);
    assert.equal(commands.some((command) => command.includes('build:app')), false);
  });

  it('builds for the architecture it is asked for', () => {
    const steps = buildSteps({ arch: 'arm64', version: '2.0.1' });
    assert.ok(steps.some((step) => step.command === 'corepack pnpm build:desktop --target=linux --arch=arm64 --fetch'));
    assert.ok(steps.some((step) => step.command === 'corepack pnpm tools:fetch --replace --to=/caches/tools/linux-arm64'));
    assert.ok(steps.some((step) => step.command === 'env VERSION=2.0.1 node scripts/ci-desktop.mjs stamp'));
  });

  it('runs each step under its own exit code, so a failure names itself', () => {
    const script = buildScript({ arch: 'x64', version: '1.20.0' });
    buildSteps({ arch: 'x64', version: '1.20.0' }).forEach((step, index) => {
      assert.ok(script.includes(`step ${STEP_EXIT_BASE + index} '${step.name}' ${step.command}`), `${step.name} runs as exit ${STEP_EXIT_BASE + index}`);
    });
    assert.ok(script.includes('aim-appimage: step failed: $name'));
    assert.ok(script.includes('exit "$code"'));
  });

  it('keeps the three caches where the volumes are mounted, and points the tools at them', () => {
    const script = buildScript({ arch: 'arm64', version: '1.20.0' });
    for (const line of ['npm_config_store_dir=/caches/pnpm/store', 'COREPACK_HOME=/caches/pnpm/corepack', 'ELECTRON_CACHE=/caches/packager/electron', 'ELECTRON_BUILDER_CACHE=/caches/packager/builder', 'AIM_BUNDLED_TOOLS_DIR=/caches/tools/linux-arm64']) {
      assert.ok(script.includes(line), `${line} is set`);
    }
  });

  it('prints the peak memory of the container from its own cgroup at every end, through an EXIT trap (a failed step prints it too), and judges nothing', () => {
    const script = buildScript({ arch: 'arm64', version: '1.20.0' });
    assert.ok(script.includes(PEAK_FUNCTION));
    assert.ok(script.indexOf(PEAK_FUNCTION) < script.indexOf("trap 'peak_line \"the build container\"' EXIT"), 'the function is defined before the trap that calls it');
    assert.ok(script.indexOf("trap 'peak_line") < script.indexOf("step 20 '"), 'the trap is set before the first step');
    assert.ok(script.indexOf('exit "$code"') < script.indexOf("trap 'peak_line"), 'the step function that ends the container is defined before the trap, and the trap still runs on its exit');
  });

  it('reads the cgroup v2 file, else the cgroup v1 file, else says the peak is unknown, in MiB with the file named', () => {
    assert.ok(PEAK_FUNCTION.indexOf('/sys/fs/cgroup/memory.peak') < PEAK_FUNCTION.indexOf('/sys/fs/cgroup/memory/memory.max_usage_in_bytes'));
    assert.ok(PEAK_FUNCTION.includes('echo "aim-appimage: peak memory of $1, page cache included (an upper bound): $((bytes / 1048576)) MiB ($f)" >&2'));
    assert.ok(PEAK_FUNCTION.includes('echo "aim-appimage: peak memory of $1: unknown" >&2'));
    assert.ok(PEAK_FUNCTION.startsWith('peak_line() {') && PEAK_FUNCTION.endsWith('return 0; }'), 'the function never fails the container: its status is 0');
    assert.ok(!PEAK_FUNCTION.includes('\n'), 'one line');
  });

  it('does not run the smoke in the build container: the smoke has containers of its own, made from the built tree', () => {
    assert.ok(!buildScript({ arch: 'x64', version: '1.20.0' }).includes('smoke'));
    assert.ok(!buildSteps({ arch: 'x64', version: '1.20.0' }).some((step) => step.command.includes('preflight')));
  });

  it('puts the artifacts where the packager writes them, under the folder the archive was unpacked in', () => {
    assert.equal(CONTAINER_OUT, '/home/builder/src/dist/desktop');
    assert.ok(buildScript({ arch: 'x64', version: '1.20.0' }).includes('cd /home/builder/src'));
  });
});

describe('runArgs', () => {
  const args = runArgs({ tag: TAG, ...O });

  it('names the container, caps its memory as both limits and runs as builder', () => {
    assert.deepEqual(args.slice(0, 8), ['run', '-i', '--name', NAME, '--memory', '3g', '--memory-swap', '3g']);
    assert.equal(args[args.indexOf('--user') + 1], 'builder');
  });

  it('mounts the three named volumes of the architecture', () => {
    const mounts = args.flatMap((arg, at) => (args[at - 1] === '-v' ? [arg] : []));
    assert.deepEqual(mounts, ['aim-appimage-pnpm-x64:/caches/pnpm', 'aim-appimage-tools-x64:/caches/tools', 'aim-appimage-packager-x64:/caches/packager']);
    assert.deepEqual(runArgs({ tag: appImageImageTag('arm64'), ...O, arch: 'arm64' }).filter((arg) => arg.includes(':/caches/')), ['aim-appimage-pnpm-arm64:/caches/pnpm', 'aim-appimage-tools-arm64:/caches/tools', 'aim-appimage-packager-arm64:/caches/packager']);
  });

  it('never runs privileged, never removes the container itself and does not detach', () => {
    for (const flag of ['--privileged', '--rm', '-d', '--detach', '--cap-add', '--device', '--network', '--pid', '--security-opt']) assert.ok(!args.includes(flag), `${flag} is not used`);
    assert.ok(!args.some((arg) => arg.startsWith('--privileged')));
  });

  it('ends with the image, then the shell that runs the script', () => {
    assert.deepEqual(args.slice(-4, -1), [TAG, 'sh', '-c']);
    assert.equal(args.at(-1), buildScript({ arch: 'x64', version: '1.20.0' }));
  });
});

describe('smokeRunArgs', () => {
  const on = smokeArgs('on');
  const off = smokeArgs('off');
  const after = (args, flag) => args[args.indexOf(flag) + 1];
  /** The smoke's own words: what follows the shell's name (its $0) after the image, the shell and the script. */
  const wordsOf = (args) => args.slice(args.indexOf(SMOKE_IMAGE) + 5);

  it('names the container after the build container and the run, and the image after the build container', () => {
    assert.equal(smokeName(NAME, 'on'), SMOKE_ON);
    assert.equal(smokeName(NAME, 'off'), SMOKE_OFF);
    assert.equal(smokeImageTag(NAME), SMOKE_IMAGE);
    assert.equal(after(on, '--name'), SMOKE_ON);
    assert.equal(after(off, '--name'), SMOKE_OFF);
  });

  it('starts from the committed image in the tree the build left, with the AppImage it made, under a virtual display, and says which sandbox the run expects', () => {
    const command = ['xvfb-run', '-a', 'node', 'scripts/preflight-app.mjs'];
    assert.deepEqual(wordsOf(on), [...command, `--appimage=dist/desktop/${APPIMAGE}`, '--expect-sandbox=on']);
    assert.deepEqual(wordsOf(off), [...command, `--appimage=dist/desktop/${APPIMAGE}`, '--expect-sandbox=off', '--first-start-only']);
    assert.equal(after(on, '--workdir'), '/home/builder/src');
  });

  it('starts the smoke through a shell of the image that runs the same words, prints the run\'s own peak memory line naming it, and ends with the smoke\'s own exit code', () => {
    for (const [args, mode] of [[on, 'on'], [off, 'off']]) {
      const at = args.indexOf(SMOKE_IMAGE);
      assert.deepEqual(args.slice(at, at + 3), [SMOKE_IMAGE, 'sh', '-c']);
      assert.equal(args[at + 4], 'sh', 'the shell\'s own name ($0), so the smoke\'s words are "$@"');
      const script = args[at + 3];
      assert.ok(script.startsWith(PEAK_FUNCTION), 'the same function as the build container\'s');
      assert.ok(script.includes('"$@"'), 'the smoke\'s words run as they are');
      assert.ok(script.includes(`peak_line "the smoke run with the sandbox ${mode}"`), 'its peak line names the run');
      const run = script.indexOf('"$@"');
      assert.ok(run < script.indexOf('peak_line "the smoke run'), 'the line is printed after the smoke ended');
      assert.match(script.slice(run), /^"\$@"\n(?:status|code)=\$\?\n[^\n]+\nexit "\$(?:status|code)"\n?$/, 'the exit code is read right after the smoke and is what the shell ends with');
    }
  });

  it('takes the arm64 AppImage for arm64', () => {
    const arm = smokeRunArgs({ image: SMOKE_IMAGE, ...O, arch: 'arm64', version: '1.21.3', mode: 'on' });
    assert.ok(arm.includes('--appimage=dist/desktop/AIM-1.21.3-linux-arm64.AppImage'));
  });

  it('gives each run the same limits: no network, the builder user, an init, 1 GiB of shared memory, no new privileges, no capability, 2048 processes, the build\'s memory as both limits', () => {
    for (const args of [on, off]) {
      assert.equal(after(args, '--network'), 'none');
      assert.equal(after(args, '--user'), 'builder');
      assert.ok(args.includes('--init'));
      assert.ok(args.includes('--shm-size=1g'));
      assert.equal(after(args, '--cap-drop'), 'ALL');
      assert.equal(after(args, '--pids-limit'), '2048');
      assert.equal(after(args, '--memory'), '3g');
      assert.equal(after(args, '--memory-swap'), '3g');
      assert.ok(args.some((arg, at) => arg === 'no-new-privileges' && args[at - 1] === '--security-opt'));
    }
  });

  it('gives only the sandbox-on run the seccomp profile of the checkout, and leaves the other to Docker\'s own', () => {
    assert.ok(SECCOMP_FILE.endsWith(path.join('scripts', 'seccomp-userns.json')));
    assert.ok(path.isAbsolute(SECCOMP_FILE));
    const profiles = (args) => args.filter((arg, at) => args[at - 1] === '--security-opt' && arg.startsWith('seccomp='));
    assert.deepEqual(profiles(on), [`seccomp=${SECCOMP_FILE}`]);
    assert.deepEqual(profiles(off), []);
    assert.ok(!off.some((arg) => arg.includes('seccomp') || arg === 'unconfined'));
  });

  it('is never privileged, mounts nothing, adds no capability or device, and does not remove itself (its logs are copied out first)', () => {
    for (const args of [on, off]) {
      for (const flag of ['--privileged', '--rm', '-v', '--volume', '--mount', '--cap-add', '--device', '--pid', '--ipc', '-d', '--detach', '-i', '-t']) assert.ok(!args.includes(flag), `${flag} is not used`);
      assert.ok(!args.some((arg) => arg.startsWith('--privileged') || arg.startsWith('--volume') || arg.startsWith('--mount')));
    }
  });
});

describe('sizeBytes', () => {
  it('reads a size as docker does: k, m and g are powers of 1024, in either case', () => {
    assert.equal(sizeBytes('1k'), 1024);
    assert.equal(sizeBytes('2500m'), 2500 * 1024 ** 2);
    assert.equal(sizeBytes('10g'), 10 * 1024 ** 3);
    assert.equal(sizeBytes('10G'), 10 * 1024 ** 3);
  });
});

/** A `statfs` of the test's own: the folders that exist answer with `free` bytes in blocks of 4096; any other path is refused as a missing folder. `asked` lists the paths it was asked for. */
function fakeStatfs({ free, folders }) {
  const asked = [];
  const statfs = (folder) => {
    asked.push(folder);
    if (!folders.includes(folder)) return Promise.reject(Object.assign(new Error(`ENOENT: no such file or directory, statfs '${folder}'`), { code: 'ENOENT' }));
    return Promise.resolve({ bavail: free / 4096, bsize: 4096 });
  };
  return { statfs, asked };
}
const GIB = 1024 ** 3;

describe('roomProblem (the free-space floor of --min-free)', () => {
  it('is undefined when the filesystem of the output folder has the floor or more: exactly the floor passes, and the free space is available blocks times block size', async () => {
    const at = fakeStatfs({ free: 10 * GIB, folders: [OUT] });
    assert.equal(await roomProblem({ out: OUT, minFree: '10g', statfs: at.statfs }), undefined);
    assert.equal(await roomProblem({ out: OUT, minFree: '10g', statfs: fakeStatfs({ free: 10 * GIB + 4096, folders: [OUT] }).statfs }), undefined);
    assert.deepEqual(at.asked, [OUT]);
  });

  it('names the folder, the free space and the floor, and what makes room, when there is one block less than the floor', async () => {
    const line = await roomProblem({ out: OUT, minFree: '10g', statfs: fakeStatfs({ free: 10 * GIB - 4096, folders: [OUT] }).statfs });
    assert.equal(line, `not enough room: ${OUT} has 10.0 GiB (${10 * GIB - 4096} bytes) free and the floor is 10g (10.0 GiB, ${10 * GIB} bytes); make room on that disk`, 'the two numbers differ in bytes even when they read alike in GiB');
    const low = await roomProblem({ out: OUT, minFree: '10g', statfs: fakeStatfs({ free: 4.5 * GIB, folders: [OUT] }).statfs });
    assert.ok(low.includes('has 4.5 GiB (4831838208 bytes) free and the floor is 10g (10.0 GiB, 10737418240 bytes)'));
    assert.ok(!low.includes('trim'), 'no word of a cache trim: where it matters the trim has already run');
  });

  it('says which floor applied and why when it is told (the build image is here, or has to be made)', async () => {
    const line = await roomProblem({ out: OUT, minFree: '9g', because: 'the build image is here', statfs: fakeStatfs({ free: 9 * GIB - 4096, folders: [OUT] }).statfs });
    assert.equal(line, `not enough room: ${OUT} has 9.0 GiB (${9 * GIB - 4096} bytes) free and the floor is 9g (9.0 GiB, ${9 * GIB} bytes: the build image is here); make room on that disk`);
    const made = await roomProblem({ out: OUT, minFree: '10g', because: 'the build image has to be made', statfs: fakeStatfs({ free: 9.6 * GIB, folders: [OUT] }).statfs });
    assert.ok(made.includes('and the floor is 10g (10.0 GiB, 10737418240 bytes: the build image has to be made); make room on that disk'));
    assert.equal(await roomProblem({ out: OUT, minFree: '9g', because: 'the build image is here', statfs: fakeStatfs({ free: 9 * GIB, folders: [OUT] }).statfs }), undefined);
  });

  it('measures the nearest folder that exists when the output folder does not yet (and says that folder)', async () => {
    const parent = path.dirname(OUT);
    const at = fakeStatfs({ free: 1 * GIB, folders: [parent] });
    const line = await roomProblem({ out: OUT, minFree: '2g', statfs: at.statfs });
    assert.deepEqual(at.asked, [OUT, parent]);
    assert.ok(line.startsWith(`not enough room: ${parent} has 1.0 GiB (${GIB} bytes) free`));
    const deep = fakeStatfs({ free: 5 * GIB, folders: [parent] });
    assert.equal(await roomProblem({ out: path.join(OUT, 'a', 'b'), minFree: '2g', statfs: deep.statfs }), undefined);
    assert.deepEqual(deep.asked, [path.join(OUT, 'a', 'b'), path.join(OUT, 'a'), OUT, parent]);
  });

  it('passes on any other error of statfs, and fails when no folder up to the root exists', async () => {
    const broken = () => Promise.reject(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }));
    await assert.rejects(() => roomProblem({ out: OUT, minFree: '1g', statfs: broken }), /EACCES/);
    await assert.rejects(() => roomProblem({ out: OUT, minFree: '1g', statfs: fakeStatfs({ free: 0, folders: [] }).statfs }), /ENOENT/);
  });
});

describe('smokeModes', () => {
  it('is both runs of the smoke, the sandbox on then off, and with a headless start the sandbox-off run alone', () => {
    assert.deepEqual(smokeModes({}), ['on', 'off']);
    assert.deepEqual(smokeModes({ headlessStart: false }), ['on', 'off']);
    assert.deepEqual(smokeModes({ headlessStart: true }), ['off']);
  });
});

describe('removalArgs', () => {
  it('removes the smoke containers, then the smoke image, then the build container, and says nothing of what was never made', () => {
    assert.deepEqual(removalArgs({ name: NAME, smokes: ['on', 'off'], copy: true, image: true }), [['rm', '-f', SMOKE_ON], ['rm', '-f', SMOKE_OFF], ['rm', '-f', COPY], ['image', 'rm', '-f', SMOKE_IMAGE], ['rm', '-f', NAME]]);
    assert.deepEqual(removalArgs({ name: NAME, smokes: ['on'], copy: false, image: true }), [['rm', '-f', SMOKE_ON], ['image', 'rm', '-f', SMOKE_IMAGE], ['rm', '-f', NAME]]);
    assert.deepEqual(removalArgs({ name: NAME, smokes: [], copy: false, image: false }), [['rm', '-f', NAME]]);
  });

  it('removes the copy-out container after the smoke containers and before the image it was made from', () => {
    const list = removalArgs({ name: NAME, smokes: ['off'], copy: true, image: true }).map((args) => args.join(' '));
    assert.ok(list.indexOf(`rm -f ${SMOKE_OFF}`) < list.indexOf(`rm -f ${COPY}`) && list.indexOf(`rm -f ${COPY}`) < list.indexOf(`image rm -f ${SMOKE_IMAGE}`));
  });
});

describe('stopRemovals (what a stop signal removes, from the options of the build)', () => {
  it('is everything a build may have made: both smoke containers, the copy-out container, the smoke image and the build container, in the order of the removals', () => {
    assert.deepEqual(stopRemovals({ name: NAME, headlessStart: false }), [['rm', '-f', SMOKE_ON], ['rm', '-f', SMOKE_OFF], ['rm', '-f', COPY], ['image', 'rm', '-f', SMOKE_IMAGE], ['rm', '-f', NAME]]);
  });

  it('leaves the sandbox-on container out of a headless start, which never makes it', () => {
    assert.deepEqual(stopRemovals({ name: NAME, headlessStart: true }), [['rm', '-f', SMOKE_OFF], ['rm', '-f', COPY], ['image', 'rm', '-f', SMOKE_IMAGE], ['rm', '-f', NAME]]);
    assert.deepEqual(stopRemovals({ name: NAME }), stopRemovals({ name: NAME, headlessStart: false }));
  });
});

describe('optionProblem', () => {
  it('accepts the options of a build', () => {
    assert.equal(optionProblem(O), undefined);
    assert.equal(optionProblem({ ...O, arch: 'arm64', memory: '512m' }), undefined);
  });

  it('names the option that is wrong', () => {
    assert.match(optionProblem({ ...O, arch: 'x86' }), /arch/);
    assert.match(optionProblem({ ...O, version: '1.20' }), /version/);
    assert.match(optionProblem({ ...O, version: '1.20.0; rm -rf /' }), /version/);
    assert.match(optionProblem({ ...O, memory: '3' }), /memory/);
    assert.match(optionProblem({ ...O, memory: '0g' }), /memory/);
    assert.match(optionProblem({ ...O, memory: '3g --privileged' }), /memory/);
    assert.match(optionProblem({ ...O, name: '-x' }), /name/);
    assert.match(optionProblem({ ...O, name: 'a b' }), /name/);
    assert.match(optionProblem({ ...O, out: '' }), /out/);
    assert.match(optionProblem({ ...O, minFree: '10' }), /min-free/);
    assert.equal(optionProblem({ ...O, minFree: '10g' }), undefined);
    assert.equal(optionProblem({ ...O, minFree: undefined }), undefined);
    assert.equal(optionProblem({ ...O, minFree: '10g', minFreeCached: '9g' }), undefined);
    assert.equal(optionProblem({ ...O, minFree: '10g', minFreeCached: '10g' }), undefined);
    assert.match(optionProblem({ ...O, minFree: '10g', minFreeCached: '9' }), /min-free-cached/);
    assert.match(optionProblem({ ...O, minFreeCached: '9g' }), /--min-free-cached needs --min-free/);
    assert.match(optionProblem({ ...O, minFree: '9g', minFreeCached: '10g' }), /--min-free-cached .* not .* above --min-free/);
  });
});

describe('parseArgs', () => {
  it('reads a full command line, with the defaults for memory', () => {
    assert.deepEqual(parseArgs(['--arch', 'arm64', '--version', '1.20.0', '--out', 'dist/appimage'], '/work'), {
      options: { arch: 'arm64', version: '1.20.0', out: path.resolve('/work', 'dist/appimage'), memory: '3g', name: undefined, headlessStart: false, minFree: undefined, minFreeCached: undefined, removeOlderImages: false },
    });
    assert.deepEqual(parseArgs(['--arch', 'x64', '--version', '1.20.0', '--out', OUT, '--memory', '6g', '--name', 'mine'], '/work'), {
      options: { arch: 'x64', version: '1.20.0', out: OUT, memory: '6g', name: 'mine', headlessStart: false, minFree: undefined, minFreeCached: undefined, removeOlderImages: false },
    });
  });

  it('takes --headless-start, a flag with no value, anywhere among the options, and it is false when the flag is absent', () => {
    const pairs = ['--arch', 'arm64', '--version', '1.20.0', '--out', OUT, '--memory', '2500m', '--name', 'mine'];
    const wanted = { arch: 'arm64', version: '1.20.0', out: OUT, memory: '2500m', name: 'mine', headlessStart: true, minFree: undefined, minFreeCached: undefined, removeOlderImages: false };
    assert.deepEqual(parseArgs([...pairs, '--headless-start'], '/work'), { options: wanted });
    assert.deepEqual(parseArgs(['--headless-start', ...pairs], '/work'), { options: wanted });
    assert.deepEqual(parseArgs([...pairs.slice(0, 4), '--headless-start', ...pairs.slice(4)], '/work'), { options: wanted });
    assert.equal(parseArgs(pairs, '/work').options.headlessStart, false);
  });

  it('takes --min-free as a size in the syntax of --memory, undefined when it is absent, and refuses a malformed one before anything starts', () => {
    const base = ['--arch', 'arm64', '--version', '1.20.0', '--out', OUT];
    assert.equal(parseArgs(base, '/work').options.minFree, undefined);
    assert.equal(parseArgs([...base, '--min-free', '10g'], '/work').options.minFree, '10g');
    assert.equal(parseArgs(['--min-free', '512M', ...base, '--headless-start'], '/work').options.minFree, '512M');
    for (const bad of ['10', '0g', 'lots', '10gb', '-1g', '']) assert.match(parseArgs([...base, '--min-free', bad], '/work').error, /--min-free/, bad);
    assert.match(parseArgs([...base, '--min-free'], '/work').error, /--min-free needs a value/);
  });

  it('takes --min-free-cached as a size, and --remove-older-images as a flag with no value, anywhere among the options', () => {
    const base = ['--arch', 'arm64', '--version', '1.20.0', '--out', OUT];
    const parsed = parseArgs(['--remove-older-images', ...base, '--min-free', '10g', '--min-free-cached', '9g', '--headless-start'], '/work');
    assert.equal(parsed.options.minFreeCached, '9g');
    assert.equal(parsed.options.minFree, '10g');
    assert.equal(parsed.options.removeOlderImages, true);
    assert.equal(parseArgs(base, '/work').options.removeOlderImages, false);
    assert.equal(parseArgs(base, '/work').options.minFreeCached, undefined);
    assert.match(parseArgs([...base, '--min-free-cached', '9g'], '/work').error, /--min-free-cached needs --min-free/);
    assert.match(parseArgs([...base, '--remove-older-images', 'yes'], '/work').error, /yes/);
    assert.match(parseArgs([...base, '--min-free', '10g', '--min-free-cached', 'lots'], '/work').error, /--min-free-cached/);
  });

  it('still refuses an unknown option, a value given to the flag, and what is missing, with the flag given', () => {
    const base = ['--arch', 'arm64', '--version', '1.20.0', '--out', OUT];
    assert.match(parseArgs([...base, '--headless-start', '--colour'], '/work').error, /--colour/);
    assert.match(parseArgs([...base, '--headless-start', 'true'], '/work').error, /true/);
    assert.match(parseArgs(['--headless-start', '--version', '1.20.0', '--out', OUT], '/work').error, /--arch/);
    assert.match(parseArgs([...base, '--headless-start', '--memory', 'lots'], '/work').error, /memory/);
  });

  it('refuses what is missing or wrong before anything starts', () => {
    assert.match(parseArgs(['--version', '1.20.0', '--out', OUT], '/work').error, /--arch/);
    assert.match(parseArgs(['--arch', 'x64', '--out', OUT], '/work').error, /--version/);
    assert.match(parseArgs(['--arch', 'x64', '--version', '1.20.0'], '/work').error, /--out/);
    assert.match(parseArgs(['--arch', 'mips', '--version', '1.20.0', '--out', OUT], '/work').error, /arch/);
    assert.match(parseArgs(['--arch', 'x64', '--version', 'v1', '--out', OUT], '/work').error, /version/);
    assert.match(parseArgs(['--arch', 'x64', '--version', '1.20.0', '--out', OUT, '--memory', 'lots'], '/work').error, /memory/);
    assert.match(parseArgs(['--arch', 'x64', '--version', '1.20.0', '--out', OUT, '--colour'], '/work').error, /--colour/);
    assert.match(parseArgs(['--arch', 'x64', '--version'], '/work').error, /--version/);
  });
});

const answer = (status, stderr = '') => ({ status, stdout: '', stderr: status === 0 ? '' : stderr });
const NO_SPACE = 'Error response from daemon: no space left on device';

/** What `docker cp` answers: the logs of a red smoke run (unless `noLogs`), or a file of the container's tree (unless it is one of `missing`). */
function copyAnswer(args, { noLogs, missing }) {
  if (args[1].includes('desktop-smoke-logs')) return noLogs ? answer(1, 'Error: No such container:path') : answer(0);
  const source = args[1].slice(args[1].indexOf(':') + 1);
  return missing.includes(source) ? answer(1, `Error: No such container:path: ${args[1]}`) : answer(0);
}

/** What a synchronous `docker` command answers in the tests: the options of `fakeDeps` say which ones end badly. */
function dockerAnswer(args, options) {
  const [verb, second, third] = args;
  if (verb === 'image' && second === 'inspect') return answer(options.imageHere ? 0 : 1);
  if (verb === 'create') return answer(options.createCode, NO_SPACE);
  if (verb === 'commit') return answer(options.commitCode, NO_SPACE);
  if (verb === 'image' && second === 'ls') return { status: 0, stdout: `${options.listedImages.join('\n')}\n`, stderr: '' };
  if (verb === 'image' && second === 'rm' && options.failImageRm.includes(third)) return answer(1, `Error response from daemon: conflict: unable to delete ${third} (must be forced) - image is being used by stopped container 0a1b2c`);
  if (verb === 'rm' && options.failRm.includes(third)) return answer(1, 'Error: removal of container is already in progress');
  if (verb === 'cp') return copyAnswer(args, options);
  return answer(0);
}

/**
 * Stand-ins for the runner. `runExit` is the exit code `docker run` ends with; `missing` lists the container paths `docker cp` cannot find; `imageHere` is whether the image is
 * cached; `archiveCode` is git archive's exit code; `gitCannotStart` makes `git` fail to start (it sends nothing and never closes); `buildCode` is `docker build`'s; `cannotStart` makes `docker run` fail to start; `commitCode` is `docker commit`'s; `createCode` is `docker create`'s (the copy-out container); `failRm` lists the containers `docker rm` cannot remove; `listedImages` is what `docker image ls` prints (one `repository:tag` per line); `failImageRm` lists the tags `docker image rm` cannot remove; `smokeExit` maps the run (`on`, `off`)
 * to the exit code its container ends with; `noLogs` makes `docker cp` of a red run's logs fail. `calls` holds every command in order
 * (`[command, ...args]`), `stdin` what the container's stdin received, `dirs` the folders made.
 */
function fakeDeps({ runExit = 0, missing = [], imageHere = true, archiveCode = 0, gitCannotStart = false, buildCode = 0, cannotStart = false, commitCode = 0, smokeExit = {}, noLogs = false, createCode = 0, failRm = [], listedImages = [], failImageRm = [] } = {}) {
  const calls = [];
  const logs = [];
  const dirs = [];
  const stdin = [];
  const deps = {
    log: (line) => logs.push(line),
    mkdir: (dir) => {
      calls.push(['mkdir', dir]);
      dirs.push(dir);
      return Promise.resolve();
    },
    removeFile: (file) => {
      calls.push(['remove', file]);
      return Promise.resolve();
    },
    runSync: (command, args) => {
      calls.push([command, ...args]);
      return dockerAnswer(args, { imageHere, commitCode, createCode, failRm, noLogs, missing, listedImages, failImageRm });
    },
    start: (command, args) => {
      calls.push([command, ...args]);
      const child = new EventEmitter();
      if (command === 'git') {
        child.stdout = new PassThrough();
        if (gitCannotStart) {
          setImmediate(() => child.emit('error', new Error('spawn git ENOENT')));
          return child;
        }
        setImmediate(() => {
          child.stdout.end('TAR');
          child.emit('close', archiveCode);
        });
        return child;
      }
      const named = args[0] === 'run' ? args[args.indexOf('--name') + 1] : '';
      if (named.includes('-smoke-')) {
        setImmediate(() => child.emit('close', smokeExit[named.slice(named.lastIndexOf('-') + 1)] ?? 0));
        return child;
      }
      child.stdin = new PassThrough();
      child.stdin.on('data', (chunk) => stdin.push(chunk.toString()));
      child.kill = () => calls.push(['kill']);
      const isBuild = args[0] === 'build';
      child.stdin.on('finish', () =>
        setImmediate(() => {
          if (cannotStart && !isBuild) child.emit('error', new Error('spawn docker ENOENT'));
          else child.emit('close', isBuild ? buildCode : runExit);
        }),
      );
      return child;
    },
  };
  return { calls, logs, dirs, stdin, deps };
}

describe('buildAppImage', () => {
  it('checks the image, pipes git archive into docker run, copies the artifacts out and removes the container', async () => {
    const { calls, deps, stdin } = fakeDeps();
    const result = await buildAppImage(O, deps);
    const appImage = APPIMAGE;
    assert.deepEqual(result, { appImage: path.join(OUT, appImage), updateFile: path.join(OUT, 'latest-linux.yml') });
    assert.deepEqual(calls, [
      ['docker', 'image', 'inspect', TAG],
      ['git', 'archive', '--format=tar', 'HEAD'],
      ['docker', ...runArgs({ tag: TAG, ...O })],
      ['docker', 'commit', NAME, SMOKE_IMAGE],
      ['docker', 'rm', '-f', NAME],
      ['docker', ...smokeArgs('on')],
      ['docker', ...smokeArgs('off')],
      ['mkdir', OUT],
      ['remove', path.join(OUT, 'latest-linux.yml')],
      ['docker', 'create', '--name', COPY, SMOKE_IMAGE],
      ['docker', 'cp', `${COPY}:/home/builder/src/dist/desktop/${appImage}`, path.join(OUT, appImage)],
      ['docker', 'cp', `${COPY}:/home/builder/src/dist/desktop/latest-linux.yml`, path.join(OUT, 'latest-linux.yml')],
      ['docker', 'rm', '-f', SMOKE_ON],
      ['docker', 'rm', '-f', SMOKE_OFF],
      ['docker', 'rm', '-f', COPY],
      ['docker', 'image', 'rm', '-f', SMOKE_IMAGE],
      ['docker', 'rm', '-f', NAME],
    ]);
    assert.equal(stdin.join(''), 'TAR', 'the archive is the container’s stdin');
  });

  it('copies the arm64 names', async () => {
    const { calls, deps } = fakeDeps();
    const result = await buildAppImage({ ...O, arch: 'arm64', version: '1.21.3' }, deps);
    assert.deepEqual(result, { appImage: path.join(OUT, 'AIM-1.21.3-linux-arm64.AppImage'), updateFile: path.join(OUT, 'latest-linux-arm64.yml') });
    assert.deepEqual(
      DOCKER_OF(calls, 'cp').map((call) => call[2]),
      [`${COPY}:/home/builder/src/dist/desktop/AIM-1.21.3-linux-arm64.AppImage`, `${COPY}:/home/builder/src/dist/desktop/latest-linux-arm64.yml`],
    );
  });

  it('fails naming the update file when the build made none: the release needs one, and the container is still removed', async () => {
    const missing = `${CONTAINER_OUT}/latest-linux.yml`;
    const { deps, calls } = fakeDeps({ missing: [missing] });
    await assert.rejects(() => buildAppImage(O, deps), (error) => error.message.includes('no update file at') && error.message.includes(missing));
    assert.deepEqual(calls.at(-1), ['docker', 'rm', '-f', NAME]);
  });

  it('removes the update file of its architecture that is already in the output folder before it copies anything out, so a build that makes none leaves none', async () => {
    for (const [arch, update] of [['x64', 'latest-linux.yml'], ['arm64', 'latest-linux-arm64.yml']]) {
      const { deps, calls } = fakeDeps({ missing: [`${CONTAINER_OUT}/${update}`] });
      await assert.rejects(() => buildAppImage({ ...O, arch }, deps), /no update file/);
      const removed = calls.findIndex((call) => call[0] === 'remove');
      assert.deepEqual(calls[removed], ['remove', path.join(OUT, update)], arch);
      assert.ok(removed > calls.findIndex((call) => call[1] === 'run' && call.includes(SMOKE_OFF)), 'after the smoke runs');
      assert.ok(removed < calls.findIndex((call) => call[1] === 'create'), 'before the copy-out container is made');
      assert.equal(calls.filter((call) => call[0] === 'remove').length, 1, 'only the update file: nothing else of the folder is touched');
    }
  });

  it('builds the image first when it is not there', async () => {
    const { calls, deps } = fakeDeps({ imageHere: false });
    await buildAppImage(O, deps);
    assert.deepEqual(calls.slice(0, 2), [
      ['docker', 'image', 'inspect', TAG],
      ['docker', 'build', '--tag', TAG, '-'],
    ]);
    assert.equal(DOCKER_OF(calls, 'run').filter((call) => call[call.indexOf('--name') + 1] === NAME).length, 1, 'one build container');
  });

  it('fails naming the step that failed, copies nothing and still removes the container', async () => {
    const names = buildSteps({ arch: 'x64', version: '1.20.0' }).map((step) => step.name);
    for (const [index, name] of names.entries()) {
      const { calls, deps } = fakeDeps({ runExit: STEP_EXIT_BASE + index });
      await assert.rejects(() => buildAppImage(O, deps), (error) => error.message.includes(`the step '${name}' failed`) && error.message.includes(String(STEP_EXIT_BASE + index)), name);
      assert.equal(DOCKER_OF(calls, 'cp').length, 0, `${name}: nothing is copied`);
      assert.deepEqual(calls.at(-1), ['docker', 'rm', '-f', NAME], `${name}: the container is removed`);
    }
  });

  it('says so when the container ends with a code that is no step (killed for memory, for one)', async () => {
    const { calls, deps } = fakeDeps({ runExit: 137 });
    await assert.rejects(() => buildAppImage(O, deps), /exit 137.*memory limit 3g/);
    assert.deepEqual(calls.at(-1), ['docker', 'rm', '-f', NAME]);
  });

  it('fails naming the path looked for when the AppImage is not in the container, and removes the container', async () => {
    const missing = `${CONTAINER_OUT}/AIM-1.20.0-linux-x86_64.AppImage`;
    const { calls, deps } = fakeDeps({ missing: [missing] });
    await assert.rejects(() => buildAppImage(O, deps), (error) => error.message.includes(missing) && error.message.includes('AppImage'));
    assert.deepEqual(DOCKER_OF(calls, 'cp').length, 1, 'the update file is not looked for without an AppImage');
    assert.deepEqual(calls.at(-1), ['docker', 'rm', '-f', NAME]);
  });

  it('fails when git archive failed although the container ended well, and removes the container', async () => {
    const { calls, deps } = fakeDeps({ archiveCode: 128 });
    await assert.rejects(() => buildAppImage(O, deps), /git archive.*exit 128/);
    assert.deepEqual(DOCKER_OF(calls, 'cp').length, 0);
    assert.deepEqual(calls.at(-1), ['docker', 'rm', '-f', NAME]);
  });

  it('reports the container’s own failure when both ended badly (a container that died makes git archive fail on its pipe)', async () => {
    const { deps } = fakeDeps({ archiveCode: 141, runExit: STEP_EXIT_BASE + 2 });
    await assert.rejects(() => buildAppImage(O, deps), /the step 'install the dependencies' failed/);
  });

  it('fails and removes the container when docker cannot start', async () => {
    const { calls, deps, logs } = fakeDeps({ cannotStart: true });
    await assert.rejects(() => buildAppImage(O, deps), /exit 1/);
    assert.ok(logs.includes('docker could not start: spawn docker ENOENT'));
    assert.deepEqual(calls.at(-1), ['docker', 'rm', '-f', NAME]);
  });

  it('git that cannot start ends the container\'s stdin at once, fails the build with "git could not start", and still removes the container', { timeout: 10_000 }, async () => {
    const { calls, deps, logs, stdin } = fakeDeps({ gitCannotStart: true });
    await assert.rejects(() => buildAppImage(O, deps), /AppImage build failed: git could not start: spawn git ENOENT/);
    assert.ok(logs.includes('git could not start: spawn git ENOENT'), logs.join(' | '));
    assert.ok(!logs.some((line) => line.startsWith('docker could not start')), 'docker did start');
    assert.equal(stdin.join(''), '', 'no archive reached the container');
    assert.equal(DOCKER_OF(calls, 'commit').length, 0, 'nothing was smoked');
    assert.deepEqual(calls.at(-1), ['docker', 'rm', '-f', NAME]);
  });

  it('starts nothing when an option is wrong', async () => {
    for (const bad of [{ arch: 'x86' }, { version: '1.20' }, { memory: '3' }, { name: 'a b' }]) {
      const { calls, deps } = fakeDeps();
      await assert.rejects(() => buildAppImage({ ...O, ...bad }, deps), new RegExp(Object.keys(bad)[0]));
      assert.deepEqual(calls, []);
    }
  });

  it('stops before the container when the image cannot be built, and has no container to remove', async () => {
    const { calls, deps } = fakeDeps({ imageHere: false, buildCode: 1 });
    await assert.rejects(() => buildAppImage(O, deps), /docker build of/);
    assert.equal(DOCKER_OF(calls, 'run').length, 0);
    assert.equal(DOCKER_OF(calls, 'rm').length, 0);
  });

  it('copies the AppImage and the update file out only after both smoke runs passed', async () => {
    const { calls, deps } = fakeDeps();
    await buildAppImage(O, deps);
    const at = (match) => calls.findIndex(match);
    const lastRun = at((call) => call[1] === 'run' && call.includes(SMOKE_OFF));
    assert.ok(lastRun > at((call) => call[1] === 'run' && call.includes(SMOKE_ON)));
    assert.ok(at((call) => call[1] === 'cp') > lastRun, 'nothing is copied before the second run ended');
  });

  it('commits the build container once it ended well, and not before', async () => {
    const { calls, deps } = fakeDeps();
    await buildAppImage(O, deps);
    assert.ok(calls.findIndex((call) => call[1] === 'commit') > calls.findIndex((call) => call[1] === 'run' && call.includes(NAME)));
  });

  it('copies the logs of a red sandbox-on run to the output folder before its container goes, names the run, starts no second run and copies no AppImage', async () => {
    const { calls, deps, logs } = fakeDeps({ smokeExit: { on: 1 } });
    await assert.rejects(() => buildAppImage(O, deps), (error) => error.message.includes('the smoke with the sandbox on failed (exit 1)') && error.message.includes(LOGS('on')));
    assert.deepEqual(calls.slice(-6), [
      ['docker', ...smokeArgs('on')],
      ['mkdir', OUT],
      ['docker', 'cp', `${SMOKE_ON}:/home/builder/src/dist/desktop-smoke-logs`, LOGS('on')],
      ['docker', 'rm', '-f', SMOKE_ON],
      ['docker', 'image', 'rm', '-f', SMOKE_IMAGE],
      ['docker', 'rm', '-f', NAME],
    ]);
    assert.equal(DOCKER_OF(calls, 'run').length, 2, 'the build and the first smoke run: the second is not started');
    assert.ok(!calls.some((call) => call[0] === 'docker' && call.includes(`${COPY}:/home/builder/src/dist/desktop/${APPIMAGE}`) || call[1] === 'create'));
    assert.ok(logs.some((line) => line.includes(LOGS('on'))), 'the path of the logs is printed');
  });

  it('does the same for a red sandbox-off run: the first run passed, its logs are the second run\'s, and nothing is copied out', async () => {
    const { calls, deps, logs } = fakeDeps({ smokeExit: { off: 3 } });
    await assert.rejects(() => buildAppImage(O, deps), (error) => error.message.includes('the smoke with the sandbox off failed (exit 3)') && error.message.includes(LOGS('off')));
    assert.deepEqual(calls.slice(-5), [
      ['docker', 'cp', `${SMOKE_OFF}:/home/builder/src/dist/desktop-smoke-logs`, LOGS('off')],
      ['docker', 'rm', '-f', SMOKE_ON],
      ['docker', 'rm', '-f', SMOKE_OFF],
      ['docker', 'image', 'rm', '-f', SMOKE_IMAGE],
      ['docker', 'rm', '-f', NAME],
    ]);
    assert.equal(DOCKER_OF(calls, 'cp').length, 1, 'only the logs are copied');
    assert.ok(logs.some((line) => line.includes(LOGS('off'))));
  });

  it('says so, and still fails with the run, when the logs of a red run cannot be copied (the smoke died before it made any)', async () => {
    const { calls, deps, logs } = fakeDeps({ smokeExit: { on: 1 }, noLogs: true });
    await assert.rejects(() => buildAppImage(O, deps), /the smoke with the sandbox on failed \(exit 1\)/);
    assert.ok(logs.some((line) => line.includes('no logs') && line.includes(SMOKE_ON)));
    assert.deepEqual(calls.at(-1), ['docker', 'rm', '-f', NAME]);
  });

  it('fails naming docker commit, with what docker said, when the built tree cannot be committed; no smoke run starts and no image is left to remove', async () => {
    const { calls, deps } = fakeDeps({ commitCode: 1 });
    await assert.rejects(() => buildAppImage(O, deps), /docker commit of .* ended with exit 1.*no space left on device/);
    assert.equal(DOCKER_OF(calls, 'run').length, 1);
    assert.equal(DOCKER_OF(calls, 'image').filter((call) => call[2] === 'rm').length, 0);
    assert.deepEqual(calls.at(-1), ['docker', 'rm', '-f', NAME]);
  });

  it('never starts a container with the smoke when the build failed', async () => {
    const { calls, deps } = fakeDeps({ runExit: STEP_EXIT_BASE + 4 });
    await assert.rejects(() => buildAppImage(O, deps), /the step 'build the AppImage' failed/);
    assert.equal(DOCKER_OF(calls, 'commit').length, 0);
    assert.equal(DOCKER_OF(calls, 'run').length, 1);
  });

  describe('with a headless start (the sandbox-off run alone)', () => {
    const H = { ...O, arch: 'arm64', memory: '2500m', headlessStart: true };
    const ARM_FILE = 'AIM-1.20.0-linux-arm64.AppImage';
    const armOff = smokeRunArgs({ image: SMOKE_IMAGE, ...H, mode: 'off' });

    it('makes one smoke run, the sandbox-off one as it is today, under the build\'s memory cap, then copies out and removes only what it made', async () => {
      const { calls, deps } = fakeDeps();
      const result = await buildAppImage(H, deps);
      assert.deepEqual(result, { appImage: path.join(OUT, ARM_FILE), updateFile: path.join(OUT, 'latest-linux-arm64.yml') });
      assert.deepEqual(calls, [
        ['docker', 'image', 'inspect', appImageImageTag('arm64')],
        ['git', 'archive', '--format=tar', 'HEAD'],
        ['docker', ...runArgs({ tag: appImageImageTag('arm64'), ...H })],
        ['docker', 'commit', NAME, SMOKE_IMAGE],
        ['docker', 'rm', '-f', NAME],
        ['docker', ...armOff],
        ['mkdir', OUT],
        ['remove', path.join(OUT, 'latest-linux-arm64.yml')],
        ['docker', 'create', '--name', COPY, SMOKE_IMAGE],
        ['docker', 'cp', `${COPY}:/home/builder/src/dist/desktop/${ARM_FILE}`, path.join(OUT, ARM_FILE)],
        ['docker', 'cp', `${COPY}:/home/builder/src/dist/desktop/latest-linux-arm64.yml`, path.join(OUT, 'latest-linux-arm64.yml')],
        ['docker', 'rm', '-f', SMOKE_OFF],
        ['docker', 'rm', '-f', COPY],
        ['docker', 'image', 'rm', '-f', SMOKE_IMAGE],
        ['docker', 'rm', '-f', NAME],
      ]);
      assert.equal(DOCKER_OF(calls, 'run').filter((call) => call.includes(SMOKE_ON)).length, 0, 'no sandbox-on run is made');
    });

    it('runs the one smoke under Docker\'s own profile, expecting the sandbox off, for the first start only, with the cap of the build', () => {
      assert.equal(armOff[armOff.indexOf('--name') + 1], SMOKE_OFF);
      assert.ok(!armOff.some((arg) => arg.includes('seccomp')));
      assert.deepEqual(armOff.slice(armOff.indexOf('--memory'), armOff.indexOf('--memory') + 4), ['--memory', '2500m', '--memory-swap', '2500m']);
      assert.deepEqual(armOff.slice(-3), [`--appimage=dist/desktop/${ARM_FILE}`, '--expect-sandbox=off', '--first-start-only']);
    });

    it('builds with the same steps and the same build container as a full build', async () => {
      const full = fakeDeps();
      await buildAppImage({ ...H, headlessStart: false }, full.deps);
      const headless = fakeDeps();
      await buildAppImage(H, headless.deps);
      const buildRun = (calls) => DOCKER_OF(calls, 'run').find((call) => call[call.indexOf('--name') + 1] === NAME);
      assert.deepEqual(buildRun(headless.calls), buildRun(full.calls));
      assert.deepEqual(buildSteps({ arch: 'arm64', version: '1.20.0' }).map((step) => step.name), ['unpack the source', 'stamp the version', 'install the dependencies', 'fetch the tools', 'build the AppImage']);
    });

    it('copies the logs of a red run, names the run, copies no AppImage and removes only the run it made', async () => {
      const { calls, deps } = fakeDeps({ smokeExit: { off: 1 } });
      await assert.rejects(() => buildAppImage(H, deps), (error) => error.message.includes('the smoke with the sandbox off failed (exit 1)') && error.message.includes(LOGS('off')));
      assert.deepEqual(calls.slice(-4), [
        ['docker', 'cp', `${SMOKE_OFF}:/home/builder/src/dist/desktop-smoke-logs`, LOGS('off')],
        ['docker', 'rm', '-f', SMOKE_OFF],
        ['docker', 'image', 'rm', '-f', SMOKE_IMAGE],
        ['docker', 'rm', '-f', NAME],
      ]);
      assert.equal(DOCKER_OF(calls, 'cp').length, 1, 'only the logs');
    });

    it('is a full build when the flag is absent: both runs, as before', async () => {
      const { calls, deps } = fakeDeps();
      await buildAppImage({ ...H, headlessStart: false }, deps);
      assert.deepEqual(DOCKER_OF(calls, 'run').filter((call) => call.includes('--network')).map((call) => call[call.indexOf('--name') + 1]), [SMOKE_ON, SMOKE_OFF]);
    });
  });

  describe('with a floor of free space (--min-free)', () => {
    const FLOOR = { ...O, minFree: '10g' };

    it('checks the room before anything starts, then builds as it always does', async () => {
      const at = fakeStatfs({ free: 11 * GIB, folders: [OUT] });
      const { calls, deps } = fakeDeps();
      await buildAppImage(FLOOR, { ...deps, statfs: at.statfs });
      assert.deepEqual(at.asked, [OUT]);
      assert.deepEqual(calls[0], ['docker', 'image', 'inspect', TAG], 'the image check is the first command');
    });

    it('fails at once with the one line when there is no room: nothing is started and nothing is removed (nothing was made)', async () => {
      const at = fakeStatfs({ free: 4.5 * GIB, folders: [OUT] });
      const { calls, deps } = fakeDeps();
      await assert.rejects(() => buildAppImage(FLOOR, { ...deps, statfs: at.statfs }), (error) => error.message === `AppImage build failed: not enough room: ${OUT} has 4.5 GiB (${4.5 * GIB} bytes) free and the floor is 10g (10.0 GiB, ${10 * GIB} bytes); make room on that disk`);
      assert.deepEqual(calls, []);
    });

    it('measures the parent when the output folder is not there yet', async () => {
      const parent = path.dirname(OUT);
      const at = fakeStatfs({ free: 2 * GIB, folders: [parent] });
      const { calls, deps } = fakeDeps();
      await assert.rejects(() => buildAppImage(FLOOR, { ...deps, statfs: at.statfs }), (error) => error.message.includes(`not enough room: ${parent} has 2.0 GiB`));
      assert.deepEqual(calls, []);
    });

    it('refuses a malformed floor before it measures or starts anything', async () => {
      const at = fakeStatfs({ free: 99 * GIB, folders: [OUT] });
      const { calls, deps } = fakeDeps();
      await assert.rejects(() => buildAppImage({ ...O, minFree: 'lots' }, { ...deps, statfs: at.statfs }), /min-free/);
      assert.deepEqual(at.asked, []);
      assert.deepEqual(calls, []);
    });

    it('asks statfs nothing at all without the option, whatever the build', async () => {
      const at = fakeStatfs({ free: 0, folders: [OUT] });
      const { deps } = fakeDeps();
      await buildAppImage({ ...O, headlessStart: true }, { ...deps, statfs: at.statfs });
      assert.deepEqual(at.asked, []);
    });
  });

  describe('the build container goes after its commit, and the copy-out reads a container made from the committed image', () => {
    it('removes the build container right after the commit succeeded, before the first smoke run, and not before', async () => {
      const { calls, deps } = fakeDeps();
      await buildAppImage(O, deps);
      const at = (match) => calls.findIndex(match);
      const commit = at((call) => call[1] === 'commit');
      const removed = at((call) => call[1] === 'rm' && call[3] === NAME);
      assert.equal(removed, commit + 1, 'the very next command');
      assert.ok(removed < at((call) => call[1] === 'run' && call.includes(SMOKE_ON)));
    });

    it('logs a failed removal of the build container and goes on: the build still passes and the finally tries again', async () => {
      const { calls, deps, logs } = fakeDeps({ failRm: [NAME] });
      const result = await buildAppImage(O, deps);
      assert.equal(result.appImage, path.join(OUT, APPIMAGE));
      assert.equal(logs.filter((line) => line === `docker rm -f ${NAME} ended with exit 1`).length, 2, 'once after the commit, once in the finally');
      assert.equal(calls.filter((call) => call[1] === 'rm' && call[3] === NAME).length, 2);
    });

    it('does not remove the build container after a failed commit (the finally does)', async () => {
      const { calls, deps } = fakeDeps({ commitCode: 1 });
      await assert.rejects(() => buildAppImage(O, deps), /docker commit/);
      assert.equal(calls.filter((call) => call[1] === 'rm' && call[3] === NAME).length, 1, 'the finally\'s alone');
    });

    it('makes the copy-out container with docker create from the smoke image, only after every smoke run passed, and copies from it', async () => {
      const { calls, deps } = fakeDeps();
      await buildAppImage(O, deps);
      const at = (match) => calls.findIndex(match);
      assert.deepEqual(calls[at((call) => call[1] === 'create')], ['docker', 'create', '--name', COPY, SMOKE_IMAGE]);
      assert.ok(at((call) => call[1] === 'create') > at((call) => call[1] === 'run' && call.includes(SMOKE_OFF)), 'after the last smoke run');
      assert.ok(at((call) => call[1] === 'create') < at((call) => call[1] === 'cp'), 'before the first copy');
      assert.ok(DOCKER_OF(calls, 'cp').every((call) => call[2].startsWith(`${COPY}:`)), 'every copy reads the copy-out container');
    });

    it('does not make it when a smoke run failed: only the logs are copied, from the smoke container', async () => {
      const { calls, deps } = fakeDeps({ smokeExit: { off: 1 } });
      await assert.rejects(() => buildAppImage(O, deps), /smoke with the sandbox off failed/);
      assert.equal(DOCKER_OF(calls, 'create').length, 0);
      assert.ok(!calls.some((call) => call.includes(COPY)), 'no removal of a container that was never made');
    });

    it('throws naming the container and docker\'s words when docker create fails, copies nothing, and removes what was made (the copy-out container was not)', async () => {
      const { calls, deps } = fakeDeps({ createCode: 1 });
      await assert.rejects(() => buildAppImage(O, deps), (error) => error.message === `AppImage build failed: docker create of ${COPY} ended with exit 1: Error response from daemon: no space left on device`);
      assert.equal(DOCKER_OF(calls, 'cp').length, 0);
      assert.deepEqual(calls.slice(-4), [['docker', 'rm', '-f', SMOKE_ON], ['docker', 'rm', '-f', SMOKE_OFF], ['docker', 'image', 'rm', '-f', SMOKE_IMAGE], ['docker', 'rm', '-f', NAME]]);
    });

    it('removes, once the build is over: the smoke containers, then the copy-out container, then the image, then the build container', async () => {
      const { calls, deps } = fakeDeps();
      await buildAppImage(O, deps);
      assert.deepEqual(calls.slice(-5), [['docker', 'rm', '-f', SMOKE_ON], ['docker', 'rm', '-f', SMOKE_OFF], ['docker', 'rm', '-f', COPY], ['docker', 'image', 'rm', '-f', SMOKE_IMAGE], ['docker', 'rm', '-f', NAME]]);
    });

    it('removes the copy-out container when a copy fails after it was made', async () => {
      const { calls, deps } = fakeDeps({ missing: [`${CONTAINER_OUT}/${APPIMAGE}`] });
      await assert.rejects(() => buildAppImage(O, deps), /no AppImage at/);
      assert.ok(calls.some((call) => call[1] === 'rm' && call[3] === COPY));
    });
  });

  describe('with a floor that follows what is cached (--min-free and --min-free-cached)', () => {
    const ARM = { ...O, arch: 'arm64', headlessStart: true, minFree: '10g', minFreeCached: '9g' };
    const ARM_TAG = appImageImageTag('arm64');
    const refusal = (free, because, floor) => `AppImage build failed: not enough room: ${OUT} has ${(free / GIB).toFixed(1)} GiB (${free} bytes) free and the floor is ${floor}g (${floor}.0 GiB, ${floor * GIB} bytes: ${because}); make room on that disk`;

    it('the image there: the lower floor decides (9.5 GiB passes), and the build goes on', async () => {
      const at = fakeStatfs({ free: 9.5 * GIB, folders: [OUT] });
      const { calls, deps } = fakeDeps({ imageHere: true });
      await buildAppImage(ARM, { ...deps, statfs: at.statfs });
      assert.deepEqual(at.asked, [OUT]);
      assert.deepEqual(calls[0], ['docker', 'image', 'inspect', ARM_TAG]);
      assert.equal(DOCKER_OF(calls, 'run').length, 2, 'the build container and the one smoke container were started');
    });

    it('the image there, less than the lower floor: one line says the lower floor applied because the image is here, and nothing is started', async () => {
      const at = fakeStatfs({ free: 8.5 * GIB, folders: [OUT] });
      const { calls, deps } = fakeDeps({ imageHere: true });
      await assert.rejects(() => buildAppImage(ARM, { ...deps, statfs: at.statfs }), (error) => error.message === refusal(8.5 * GIB, 'the build image is here', 9));
      assert.deepEqual(calls, [['docker', 'image', 'inspect', ARM_TAG]], 'only the read-only look at the image: no container, no output folder, no image build');
    });

    it('the image absent: the higher floor decides, so 9.5 GiB is refused with the line that says the image has to be made', async () => {
      const at = fakeStatfs({ free: 9.5 * GIB, folders: [OUT] });
      const { calls, dirs, deps } = fakeDeps({ imageHere: false });
      await assert.rejects(() => buildAppImage(ARM, { ...deps, statfs: at.statfs }), (error) => error.message === refusal(9.5 * GIB, 'the build image has to be made', 10));
      assert.deepEqual(calls, [['docker', 'image', 'inspect', ARM_TAG]], 'the image is not built when there is no room');
      assert.deepEqual(dirs, [], 'no output folder is made');
    });

    it('the image absent, room for the higher floor: it is built, then the build goes on', async () => {
      const at = fakeStatfs({ free: 10 * GIB, folders: [OUT] });
      const { calls, deps } = fakeDeps({ imageHere: false });
      await buildAppImage(ARM, { ...deps, statfs: at.statfs });
      assert.ok(calls.some((call) => call[1] === 'build' && call.includes(ARM_TAG)));
    });

    it('looks at the image only when it has two floors to choose from: one --min-free alone is the one floor, with no reason said, and no extra look', async () => {
      const at = fakeStatfs({ free: 4.5 * GIB, folders: [OUT] });
      const { calls, deps } = fakeDeps();
      await assert.rejects(() => buildAppImage({ ...O, minFree: '10g' }, { ...deps, statfs: at.statfs }), (error) => !error.message.includes('build image') && error.message.endsWith('make room on that disk'));
      assert.deepEqual(calls, []);
    });
  });

  describe('with the removal of older build images (--remove-older-images)', () => {
    const ARM = { ...O, arch: 'arm64', removeOlderImages: true, minFree: '10g', minFreeCached: '9g' };
    const ARM_TAG = appImageImageTag('arm64');
    const OLD_A = 'aim-appimage-build:arm64-aaaaaaaaaaaa';
    const OLD_B = 'aim-appimage-build:arm64-0123456789ab';
    const LISTED = [ARM_TAG, OLD_A, OLD_B, 'aim-appimage-build:x64-cccccccccccc', 'aim-appimage:arm64-aaaaaaaaaaaa', 'foreign-image-name:arm64-aaaaaaaaaaaa', 'aim-appimage-build:arm64-notahash', 'aim-appimage-build:arm64-aaaaaaaaaaaa-extra', 'aim-appimage-smoke:aim-appimage-arm64-7', 'aim-appimage-build:<none>', '<none>:<none>', ''];
    const LISTING = ['docker', 'image', 'ls', '--format', '{{.Repository}}:{{.Tag}}', '--filter', 'reference=aim-appimage-build:arm64-*'];
    const removals = (calls) => calls.filter((call) => call[1] === 'image' && call[2] === 'rm' && call.at(-1).startsWith('aim-appimage-build:'));

    it('lists the build images of its architecture and removes only the older ones, by tag: never the current tag, never another image, never with -f and never a prune', async () => {
      const at = fakeStatfs({ free: 20 * GIB, folders: [OUT] });
      const { calls, deps } = fakeDeps({ listedImages: LISTED });
      await buildAppImage(ARM, { ...deps, statfs: at.statfs });
      assert.deepEqual(calls.slice(0, 3), [LISTING, ['docker', 'image', 'rm', OLD_A], ['docker', 'image', 'rm', OLD_B]]);
      assert.deepEqual(removals(calls).map((call) => call.at(-1)), [OLD_A, OLD_B]);
      assert.deepEqual(calls.filter((call) => call[1] === 'image' && call[2] === 'rm' && !call.includes('-f')).map((call) => call.at(-1)), [OLD_A, OLD_B], 'no image of any other name is removed, whatever its tag looks like');
      assert.ok(!calls.some((call) => call.includes('prune') || (call[2] === 'rm' && call.includes('-f') && call[1] === 'image' && call.at(-1).startsWith('aim-appimage-build:'))));
      assert.ok(!calls.some((call) => call[1] === 'image' && call[2] === 'rm' && call.at(-1) === ARM_TAG), 'the tag it uses is kept');
    });

    it('prints one line for each: the tag, and that it is an older build image', async () => {
      const { deps, logs } = fakeDeps({ listedImages: LISTED });
      await buildAppImage(ARM, { ...deps, statfs: fakeStatfs({ free: 20 * GIB, folders: [OUT] }).statfs });
      assert.deepEqual(logs.filter((line) => line.includes('older build image')), [`removing an older build image: ${OLD_A}`, `removing an older build image: ${OLD_B}`]);
    });

    it('does it before the room check, so that the space it frees counts', async () => {
      const { calls, deps } = fakeDeps({ listedImages: LISTED });
      const statfs = (folder) => {
        calls.push(['statfs', folder]);
        return Promise.resolve({ bavail: (20 * GIB) / 4096, bsize: 4096 });
      };
      await buildAppImage(ARM, { ...deps, statfs });
      const at = (match) => calls.findIndex(match);
      assert.ok(at((call) => call[0] === 'docker' && call[2] === 'rm' && call.at(-1) === OLD_B) >= 0, 'the removals are made');
      assert.ok(at((call) => call[0] === 'docker' && call[2] === 'rm' && call.at(-1) === OLD_B) < at((call) => call[0] === 'statfs'), 'the removals first');
      assert.ok(at((call) => call[0] === 'statfs') < at((call) => call[0] === 'git'), 'the check before anything starts');
    });

    it('prints a line for a removal that fails and goes on to the room check, which decides', async () => {
      const at = fakeStatfs({ free: 20 * GIB, folders: [OUT] });
      const { calls, deps, logs } = fakeDeps({ listedImages: LISTED, failImageRm: [OLD_A] });
      await buildAppImage(ARM, { ...deps, statfs: at.statfs });
      assert.ok(logs.some((line) => line.startsWith(`could not remove the older build image ${OLD_A}: `) && line.includes('being used by stopped container')));
      assert.deepEqual(removals(calls).map((call) => call.at(-1)), [OLD_A, OLD_B], 'the next one is still tried');
      assert.deepEqual(at.asked, [OUT], 'the room check ran');
      const low = fakeStatfs({ free: 5 * GIB, folders: [OUT] });
      await assert.rejects(() => buildAppImage(ARM, { ...fakeDeps({ listedImages: LISTED, failImageRm: [OLD_A] }).deps, statfs: low.statfs }), /not enough room/);
    });

    it('goes on when the listing itself fails', async () => {
      const { deps, logs } = fakeDeps({ listedImages: LISTED });
      const failing = { ...deps, runSync: (command, args) => (args[1] === 'ls' ? { status: 1, stdout: '', stderr: 'Cannot connect' } : deps.runSync(command, args)) };
      await buildAppImage(ARM, { ...failing, statfs: fakeStatfs({ free: 20 * GIB, folders: [OUT] }).statfs });
      assert.ok(logs.some((line) => line.startsWith('could not list the older build images: Cannot connect')));
    });

    it('sends a forced image removal only for its own smoke image, and any other image removal only for an older build image of its architecture, however the build ends', async () => {
      const ways = [{}, { runExit: STEP_EXIT_BASE + 2 }, { commitCode: 1 }, { smokeExit: { on: 1 } }, { archiveCode: 128 }, { createCode: 1 }];
      for (const way of ways) {
        const { calls, deps } = fakeDeps({ listedImages: LISTED, ...way });
        await buildAppImage(ARM, { ...deps, statfs: fakeStatfs({ free: 20 * GIB, folders: [OUT] }).statfs }).catch(() => undefined);
        const removed = calls.filter((call) => call[0] === 'docker' && call[1] === 'image' && call[2] === 'rm');
        assert.ok(removed.length >= 2, `an image is removed in ${JSON.stringify(way)}`);
        for (const call of removed) {
          const target = call.at(-1);
          if (call.includes('-f')) assert.equal(target, SMOKE_IMAGE, `a forced removal names the smoke image: ${call.join(' ')}`);
          else assert.ok(target.startsWith('aim-appimage-build:arm64-') && target !== ARM_TAG, `an unforced removal names an older build image of its architecture: ${call.join(' ')}`);
        }
      }
    });

    it('removes a build image of the architecture it builds for, and only with the option', async () => {
      const { calls, deps } = fakeDeps({ listedImages: LISTED });
      await buildAppImage({ ...O, arch: 'arm64' }, deps);
      assert.equal(calls.filter((call) => call[1] === 'image' && call[2] === 'ls').length, 0, 'no listing without the option');
      assert.equal(removals(calls).length, 0);
      const x64 = fakeDeps({ listedImages: [TAG, 'aim-appimage-build:x64-bbbbbbbbbbbb', OLD_A] });
      await buildAppImage({ ...O, removeOlderImages: true }, x64.deps);
      assert.deepEqual(removals(x64.calls).map((call) => call.at(-1)), ['aim-appimage-build:x64-bbbbbbbbbbbb']);
      assert.ok(x64.calls[0].includes('reference=aim-appimage-build:x64-*'));
    });
  });

  it('never starts a privileged container', async () => {
    const { calls, deps } = fakeDeps();
    await buildAppImage(O, deps);
    assert.ok(calls.every((call) => !call.includes('--privileged')));
  });
});
