// Tests for scripts/ci-images.mjs, the Jenkins agents' side of a release (the arm64 and the Windows image): the tag sets against ci-release.mjs's
// own plan, the engine check, the build arguments, the Windows build folder's checks, the start check's wait and its cleanup by container id, push
// and clean. Every docker call goes through a recorded fake; nothing here needs docker. `corepack pnpm test:scripts` runs it.
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import { plan } from './ci-release.mjs';
import {
  ARM64_NODE_BUILD_OPTIONS,
  PLATFORMS,
  buildArgs,
  buildFolderProblems,
  checkEngine,
  checkImagePlatform,
  cleanImages,
  healthCommand,
  imageRefs,
  imageTags,
  localRef,
  pushImages,
  runCommand,
  stampVersion,
  startCheck,
  waitHealthy,
} from './ci-images.mjs';

const SHA = 'abcdef12';
const COMMIT = 'a'.repeat(40);
const TARGET = 'registry.example/hotdogstudio/aim';
const ID = 'f'.repeat(64);

const CASES = {
  main: { branch: 'main', version: '1.18.1' },
  sprint: { branch: 'sprint-18/windows', version: '1.18.0' },
};

/** A recorded docker: `answers` maps the first words of a call to a stdout string, a function, or an Error to throw. */
function fakeDocker(answers = {}) {
  const calls = [];
  const run = (args, opts = {}) => {
    calls.push({ args, opts });
    const key = Object.keys(answers)
      .filter((k) => args.join(' ').startsWith(k))
      .sort((a, b) => b.length - a.length)[0];
    const answer = key === undefined ? '' : answers[key];
    if (answer instanceof Error) throw answer;
    return typeof answer === 'function' ? answer(args, opts) : answer;
  };
  return { calls, run, lines: () => calls.map((c) => c.args.join(' ')) };
}

describe('the tags', () => {
  for (const [platform, suffix] of [['arm64', 'arm64'], ['win', 'win']]) {
    it(`${platform}: the sprint branch gets :<sha8>-${suffix} and :<version>-${suffix}, never :latest-${suffix}`, () => {
      assert.deepEqual(imageTags({ ...CASES.sprint, sha: SHA, platform }), [`${SHA}-${suffix}`, `1.18.0-${suffix}`]);
    });
    it(`${platform}: main also gets :latest-${suffix}`, () => {
      assert.deepEqual(imageTags({ ...CASES.main, sha: SHA, platform }), [`${SHA}-${suffix}`, `1.18.1-${suffix}`, `latest-${suffix}`]);
    });
    it(`${platform}: are the tags ci-release's plan pushes for the amd64 image, with the suffix (so the two cannot drift)`, () => {
      for (const c of Object.values(CASES)) {
        const planned = plan({ ...c, sha: SHA, tagCommit: null, headCommit: COMMIT }).steps.filter((s) => s.do === 'image').map((s) => s.tag);
        assert.deepEqual(imageTags({ ...c, sha: SHA, platform }), planned.map((t) => `${t}-${suffix}`));
      }
    });
  }

  it('never names a tag the controller pushes (the bare :<sha8>, :<version> and :latest are the amd64 image)', () => {
    for (const c of Object.values(CASES)) {
      for (const platform of Object.keys(PLATFORMS)) {
        const bare = plan({ ...c, sha: SHA, tagCommit: null, headCommit: COMMIT }).steps.filter((s) => s.do === 'image').map((s) => s.tag);
        for (const tag of imageTags({ ...c, sha: SHA, platform })) assert.ok(!bare.includes(tag), `${tag} is the controller's`);
      }
    }
  });

  it('are refused for a branch that does not release', () => {
    for (const branch of ['feature/x', 'sprint-17/old', 'release-1.9']) {
      assert.throws(() => imageTags({ branch, version: '1.18.1', sha: SHA, platform: 'win' }), /only those release|sprint/);
    }
  });

  it('knows two platforms and no other', () => {
    assert.deepEqual(Object.keys(PLATFORMS).sort(), ['arm64', 'win']);
    assert.throws(() => imageTags({ ...CASES.main, sha: SHA, platform: 'amd64' }), /unknown platform/);
  });

  it('names the local image per platform and the registry references the clean removes', () => {
    assert.equal(localRef('arm64', SHA), `aim-ci-arm64:${SHA}`);
    assert.deepEqual(imageRefs({ ...CASES.main, sha: SHA, target: TARGET, platform: 'win' }), [
      `aim-ci-win:${SHA}`,
      `${TARGET}:${SHA}-win`,
      `${TARGET}:1.18.1-win`,
      `${TARGET}:latest-win`,
    ]);
  });
});

describe('the engine check', () => {
  it('passes for the engine each platform needs, asked in one call', () => {
    const arm = fakeDocker({ version: 'linux/arm64\n' });
    assert.equal(checkEngine({ platform: 'arm64', run: arm.run }), 'linux/arm64');
    assert.deepEqual(arm.lines(), ['version --format {{.Server.Os}}/{{.Server.Arch}}']);
    assert.equal(checkEngine({ platform: 'win', run: fakeDocker({ version: 'windows/amd64' }).run }), 'windows/amd64');
  });

  it('fails with a clear message on a Linux engine on the Windows agent, and says never to switch it', () => {
    assert.throws(() => checkEngine({ platform: 'win', run: fakeDocker({ version: 'linux/amd64' }).run }), /needs a windows\/amd64 Docker engine, but docker answers 'linux\/amd64'.*Never switch/s);
  });

  it('fails on an amd64 engine where arm64 images are made (an image of the wrong architecture is never pushed under -arm64)', () => {
    assert.throws(() => checkEngine({ platform: 'arm64', run: fakeDocker({ version: 'linux/amd64' }).run }), /needs a linux\/arm64 Docker engine/);
  });

  it('fails with the reason when docker does not answer at all', () => {
    assert.throws(() => checkEngine({ platform: 'win', run: fakeDocker({ version: new Error('connect ENOENT') }).run }), /does not answer.*connect ENOENT.*a minute or two/s);
  });
});

describe('the build arguments', () => {
  const input = { version: '1.18.1', sha: SHA, commit: COMMIT };

  it('arm64 builds the repo Dockerfile with the amd64 image build arguments, its labels and the heap bound', () => {
    const args = buildArgs({ platform: 'arm64', ...input });
    assert.equal(args[0], 'build');
    assert.deepEqual(args.slice(1, 3), ['-f', 'Dockerfile']);
    assert.equal(args.at(-1), '.');
    for (const pair of ['APP_VERSION=1.18.1', 'NEXT_PUBLIC_APP_VERSION=1.18.1', `NODE_BUILD_OPTIONS=${ARM64_NODE_BUILD_OPTIONS}`]) {
      assert.equal(args[args.indexOf(pair) - 1], '--build-arg', pair);
    }
    assert.ok(args.includes(`org.opencontainers.image.revision=${COMMIT}`));
    assert.ok(args.includes('org.opencontainers.image.version=1.18.1'));
    assert.ok(args.includes('org.opencontainers.image.source=https://github.com/hotdog-Studio/aim'));
    assert.equal(args[args.indexOf('-t') + 1], `aim-ci-arm64:${SHA}`);
    assert.ok(!args.includes('--isolation=hyperv'));
  });

  it('win builds Dockerfile.windows from dist/ under Hyper-V isolation, with classic-builder options only', () => {
    const args = buildArgs({ platform: 'win', ...input });
    assert.deepEqual(args.slice(0, 4), ['build', '--isolation=hyperv', '-f', path.join('dist', 'Dockerfile.windows')]);
    assert.equal(args.at(-1), 'dist');
    assert.equal(args[args.indexOf('APP_VERSION=1.18.1') - 1], '--build-arg');
    assert.equal(args[args.indexOf('-t') + 1], `aim-ci-win:${SHA}`);
    assert.ok(!args.some((a) => /buildx|--platform|--mount|--secret|--progress/.test(a)), 'no BuildKit-only option');
  });

  it('the start check command has no double quote (Windows command lines) and asks /api/health inside the container', () => {
    for (const platform of Object.keys(PLATFORMS)) {
      const [exe, flag, script] = healthCommand(platform);
      assert.equal(exe, 'node');
      assert.equal(flag, '-e');
      assert.ok(!script.includes('"'));
      assert.match(script, /127\.0\.0\.1:8000\/api\/health/);
    }
  });
});

describe('the Windows build folder', () => {
  const tools = ['ffmpeg', 'rclone', 'restic', 'dnglab', 'hugin'];
  const complete = () => {
    const present = new Map([
      [path.join('dist', 'aim', 'start.mjs'), ''],
      [path.join('dist', 'aim', 'helper', 'aim-helper.exe'), ''],
      [path.join('dist', 'aim', 'web', 'apps', 'web', 'server.js'), ''],
      [path.join('dist', 'aim', 'worker', 'dist', 'main.mjs'), ''],
      [path.join('dist', 'aim', 'VERSION'), '1.18.1\n'],
      ...tools.map((t) => [path.join('dist', 'aim', 'tools', 'win32-x64', t), '']),
    ]);
    return { present, files: { exists: (p) => present.has(p), read: (p) => present.get(p) } };
  };

  it('has no problem when everything is there and the stamp is this version', () => {
    assert.deepEqual(buildFolderProblems({ version: '1.18.1', shippedTools: tools, files: complete().files }), []);
  });

  it('names each missing piece: the helper, a tool a stopped tools:fetch left out, the start file', () => {
    const { present, files } = complete();
    present.delete(path.join('dist', 'aim', 'helper', 'aim-helper.exe'));
    present.delete(path.join('dist', 'aim', 'tools', 'win32-x64', 'ffmpeg'));
    present.delete(path.join('dist', 'aim', 'start.mjs'));
    const problems = buildFolderProblems({ version: '1.18.1', shippedTools: tools, files });
    assert.equal(problems.length, 3);
    assert.match(problems.join('\n'), /aim-helper\.exe is missing/);
    assert.match(problems.join('\n'), /ffmpeg is missing \(corepack pnpm tools:fetch did not complete\)/);
  });

  it('refuses a build folder stamped with another version (build:app ran before the stamp)', () => {
    assert.match(buildFolderProblems({ version: '1.18.2', shippedTools: tools, files: complete().files }).join('\n'), /VERSION is not 1\.18\.2/);
  });
});

describe('the version stamp', () => {
  const pkg = '{\n  "name": "aim",\n  "version": "1.18.0",\n  "private": true,\n  "scripts": { "x": "y" }\n}\n';

  it('changes the root package.json version line and nothing else', () => {
    assert.equal(stampVersion(pkg, '1.18.7'), pkg.replace('1.18.0', '1.18.7'));
  });

  it('refuses a version that is not MAJOR.MINOR.PATCH, and a file with no version line', () => {
    assert.throws(() => stampVersion(pkg, '1.18'), /not MAJOR\.MINOR\.PATCH/);
    assert.throws(() => stampVersion('{}', '1.18.1'), /no "version"/);
  });
});

describe('the image platform check', () => {
  it('passes for the platform and refuses another, so a wrong-architecture image is never pushed', () => {
    const ok = fakeDocker({ 'image inspect': 'linux/arm64\n' });
    assert.equal(checkImagePlatform({ platform: 'arm64', ref: 'r', run: ok.run }), 'linux/arm64');
    assert.deepEqual(ok.lines(), ['image inspect --format {{.Os}}/{{.Architecture}} r']);
    assert.throws(() => checkImagePlatform({ platform: 'win', ref: 'r', run: fakeDocker({ 'image inspect': 'linux/amd64' }).run }), /is linux\/amd64, not windows\/amd64: it is not pushed/);
  });
});

describe('the start check', () => {
  const healthy = JSON.stringify({ status: 'ok', version: '1.18.1', schema: 1 });
  const clock = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms) => void (t += ms) };
  };
  const base = (extra = {}) => ({
    'run -d': `${ID}\n`,
    exec: healthy,
    inspect: 'true',
    logs: 'aim v1.18.1\n',
    rm: '',
    ...extra,
  });

  it('runs the image detached, waits for health, prints the logs and removes the container by the id it printed', async () => {
    const d = fakeDocker(base());
    const said = [];
    await startCheck({ platform: 'arm64', ref: `aim-ci-arm64:${SHA}`, version: '1.18.1', run: d.run, ...clock(), log: (l) => said.push(l) });
    assert.equal(d.lines()[0], `run -d aim-ci-arm64:${SHA}`);
    assert.equal(d.lines().at(-1), `rm -f ${ID}`);
    assert.ok(said.some((l) => /answered 200 with version 1\.18\.1/.test(l)));
    assert.ok(said.some((l) => /last log lines:\naim v1\.18\.1/.test(l)));
  });

  it('on Windows asks for Hyper-V isolation, one container', async () => {
    const d = fakeDocker(base());
    await startCheck({ platform: 'win', ref: `aim-ci-win:${SHA}`, version: '1.18.1', run: d.run, ...clock(), log: () => undefined });
    assert.equal(d.lines()[0], `run -d --isolation=hyperv aim-ci-win:${SHA}`);
    assert.equal(d.lines().filter((l) => l.startsWith('run ')).length, 1);
  });

  it('keeps polling until health answers, and removes the container when it does', async () => {
    let polls = 0;
    const exec = (args) => {
      if (args.join(' ').includes('/api/notifications')) return '[]';
      polls += 1;
      if (polls < 4) throw new Error('503\nmore');
      return healthy;
    };
    const d = fakeDocker(base({ exec }));
    await startCheck({ platform: 'arm64', ref: 'r', version: '1.18.1', run: d.run, ...clock(), log: () => undefined });
    assert.equal(polls, 4);
    assert.equal(d.lines().at(-1), `rm -f ${ID}`);
  });

  it('times out after the platform wait with the last answer, and still removes the container (the finally)', async () => {
    const d = fakeDocker(base({ exec: new Error('connection refused') }));
    const c = clock();
    await assert.rejects(startCheck({ platform: 'arm64', ref: 'r', version: '1.18.1', run: d.run, ...c, log: () => undefined }), /did not answer 200 within 180 s \(last poll: connection refused\)/);
    assert.ok(c.now() >= PLATFORMS.arm64.waitMs);
    assert.equal(d.lines().at(-1), `rm -f ${ID}`);
  });

  it('waits longer on Windows (Hyper-V start, the database migration)', () => {
    assert.ok(PLATFORMS.win.waitMs > PLATFORMS.arm64.waitMs);
  });

  it('fails at once when the container stopped, and removes it', async () => {
    const d = fakeDocker(base({ exec: new Error('no such container'), inspect: 'false\n' }));
    const c = clock();
    await assert.rejects(startCheck({ platform: 'win', ref: 'r', version: '1.18.1', run: d.run, ...c, log: () => undefined }), /container stopped before \/api\/health answered/);
    assert.equal(c.now(), 0, 'no waiting after the container is gone');
    assert.equal(d.lines().at(-1), `rm -f ${ID}`);
  });

  it('fails when health reports another version than the build, and removes the container', async () => {
    const d = fakeDocker(base({ exec: JSON.stringify({ status: 'ok', version: '1.18.0' }) }));
    await assert.rejects(startCheck({ platform: 'win', ref: 'r', version: '1.18.1', run: d.run, ...clock(), log: () => undefined }), /reports version '1\.18\.0' at \/api\/health, not 1\.18\.1/);
    assert.equal(d.lines().at(-1), `rm -f ${ID}`);
  });

  it('removes nothing when docker run printed no container id (there is nothing to remove, and the id is never guessed)', async () => {
    const d = fakeDocker({ 'run -d': 'Error: something\n' });
    await assert.rejects(startCheck({ platform: 'arm64', ref: 'r', version: '1.18.1', run: d.run, ...clock(), log: () => undefined }), /did not print a container id/);
    assert.deepEqual(d.lines(), ['run -d r']);
  });

  it('reports a failed removal in the log and does not mask the check result', async () => {
    const d = fakeDocker(base({ rm: new Error('engine busy') }));
    const said = [];
    await startCheck({ platform: 'arm64', ref: 'r', version: '1.18.1', run: d.run, ...clock(), log: (l) => said.push(l) });
    assert.ok(said.some((l) => /could not remove container .*engine busy/.test(l)));
  });

  it('warns, without failing, when the notifications mention the Windows helper', async () => {
    const d = fakeDocker(base({ exec: (args) => (args.join(' ').includes('/api/notifications') ? '[{"message":"The Windows helper could not be started (nested job)"}]' : healthy) }));
    const said = [];
    await startCheck({ platform: 'win', ref: 'r', version: '1.18.1', run: d.run, ...clock(), log: (l) => said.push(l) });
    assert.ok(said.some((l) => /WARNING the worker reports a problem with the Windows helper/.test(l)));
  });
});

describe('waitHealthy', () => {
  it('polls every interval on the injected clock', async () => {
    const times = [];
    let t = 0;
    let n = 0;
    await waitHealthy({
      platform: 'arm64',
      id: ID,
      version: '1.18.1',
      run: (args) => {
        if (args[0] === 'exec') {
          times.push(t);
          n += 1;
          if (n < 3) throw new Error('not yet');
          return JSON.stringify({ version: '1.18.1' });
        }
        return 'true';
      },
      now: () => t,
      sleep: async (ms) => void (t += ms),
      timeoutMs: 60_000,
      intervalMs: 3000,
      log: () => undefined,
    });
    assert.deepEqual(times, [0, 3000, 6000]);
  });
});

describe('push and clean', () => {
  const input = { ...CASES.main, sha: SHA, target: TARGET };

  it('tags and pushes each platform tag, in order, from the local image (never a bare tag)', () => {
    const d = fakeDocker();
    pushImages({ ...input, platform: 'arm64', run: d.run });
    assert.deepEqual(d.lines(), [
      `tag aim-ci-arm64:${SHA} ${TARGET}:${SHA}-arm64`,
      `push ${TARGET}:${SHA}-arm64`,
      `tag aim-ci-arm64:${SHA} ${TARGET}:1.18.1-arm64`,
      `push ${TARGET}:1.18.1-arm64`,
      `tag aim-ci-arm64:${SHA} ${TARGET}:latest-arm64`,
      `push ${TARGET}:latest-arm64`,
    ]);
    assert.ok(d.calls.filter((c) => c.args[0] === 'push').every((c) => c.opts.show === true));
  });

  it('a sprint branch never pushes latest', () => {
    const d = fakeDocker();
    pushImages({ ...CASES.sprint, sha: SHA, target: TARGET, platform: 'win', run: d.run });
    assert.ok(!d.lines().some((l) => l.includes('latest')));
    assert.equal(d.lines().filter((l) => l.startsWith('push ')).length, 2);
  });

  it('stops at the first failed push', () => {
    const d = fakeDocker({ push: new Error('denied') });
    assert.throws(() => pushImages({ ...input, platform: 'win', run: d.run }), /denied/);
    assert.equal(d.lines().filter((l) => l.startsWith('push ')).length, 1);
  });

  it('cleans by exact image name only, ignores one that is gone, and never prunes', () => {
    const d = fakeDocker({ [`image rm ${TARGET}:1.18.1-win`]: new Error('No such image') });
    const said = [];
    cleanImages({ ...input, platform: 'win', run: d.run, log: (l) => said.push(l) });
    assert.deepEqual(d.lines(), [
      `image rm aim-ci-win:${SHA}`,
      `image rm ${TARGET}:${SHA}-win`,
      `image rm ${TARGET}:1.18.1-win`,
      `image rm ${TARGET}:latest-win`,
    ]);
    assert.ok(said.includes(`${TARGET}:1.18.1-win is not here`));
    assert.ok(!d.lines().some((l) => /prune|-f/.test(l)));
  });
});

describe('the command line', () => {
  const env = { BRANCH_NAME: 'main', VERSION: '1.18.1', SHA, COMMIT, TARGET };

  it('exits 2 for an unknown command and for a missing input, and 1 for a failure', async () => {
    const log = () => undefined;
    assert.equal(await runCommand(['frobnicate', 'win'], env, { log, run: fakeDocker().run }), 2);
    assert.equal(await runCommand(['push', 'win'], { ...env, TARGET: '' }, { log, run: fakeDocker().run }), 2);
    assert.equal(await runCommand(['engine', 'win'], env, { log, run: fakeDocker({ version: 'linux/amd64' }).run }), 1);
    assert.equal(await runCommand(['engine', 'amd64'], env, { log, run: fakeDocker().run }), 1);
    assert.equal(await runCommand(['engine', 'win'], env, { log, run: fakeDocker({ version: 'windows/amd64' }).run }), 0);
  });

  it('build arm64 builds, then checks the image platform; build win checks the folder and copies Dockerfile.windows into dist/ first', async () => {
    const arm = fakeDocker({ 'image inspect': 'linux/arm64' });
    assert.equal(await runCommand(['build', 'arm64'], env, { log: () => undefined, run: arm.run }), 0);
    assert.equal(arm.lines()[0].split(' ')[0], 'build');
    assert.equal(arm.lines()[1].split(' ')[0], 'image');

    const copies = [];
    const present = new Set(['start.mjs', 'helper/aim-helper.exe', 'web/apps/web/server.js', 'worker/dist/main.mjs', 'VERSION', 'tools/win32-x64/ffmpeg'].map((p) => path.join('dist', 'aim', p)));
    const win = fakeDocker({ 'image inspect': 'windows/amd64' });
    const deps = {
      log: () => undefined,
      run: win.run,
      manifest: { platforms: { 'win32-x64': { tools: { ffmpeg: { ships: true }, ascmhl: { ships: false } } } } },
      files: { exists: (p) => present.has(p), read: () => '1.18.1\n' },
      copyFile: (from, to) => copies.push([path.basename(from), to.split(path.sep).slice(-2).join('/')]),
    };
    assert.equal(await runCommand(['build', 'win'], env, deps), 0);
    assert.deepEqual(copies, [['Dockerfile.windows', 'dist/Dockerfile.windows']]);
    assert.equal(win.lines()[0].split(' ')[0], 'build');

    present.delete(path.join('dist', 'aim', 'tools', 'win32-x64', 'ffmpeg'));
    const refused = fakeDocker();
    assert.equal(await runCommand(['build', 'win'], env, { ...deps, run: refused.run, copyFile: () => assert.fail('nothing is copied for an incomplete folder') }), 1);
    assert.deepEqual(refused.lines(), [], 'docker is not asked about an incomplete folder');
  });

  it('push checks the image platform before it pushes anything', async () => {
    const d = fakeDocker({ 'image inspect': 'linux/amd64' });
    assert.equal(await runCommand(['push', 'arm64'], env, { log: () => undefined, run: d.run }), 1);
    assert.ok(!d.lines().some((l) => l.startsWith('push ')));
  });

  it('tags prints the tags; stamp writes the version into the package file', async () => {
    const out = [];
    assert.equal(await runCommand(['tags', 'win'], env, { log: (l) => out.push(l), run: fakeDocker().run }), 0);
    assert.deepEqual(out, [`${SHA}-win`, '1.18.1-win', 'latest-win']);
    let written;
    const deps = { log: () => undefined, packageFile: 'p.json', readFile: () => '{\n  "version": "1.18.0"\n}\n', writeFile: (f, t) => (written = [f, t]) };
    assert.equal(await runCommand(['stamp'], { VERSION: '1.18.4' }, deps), 0);
    assert.deepEqual(written, ['p.json', '{\n  "version": "1.18.4"\n}\n']);
  });

  it('a branch that does not release gets no tags, no push and no clean list', async () => {
    const d = fakeDocker({ 'image inspect': 'windows/amd64' });
    assert.equal(await runCommand(['push', 'win'], { ...env, BRANCH_NAME: 'feature/x' }, { log: () => undefined, run: d.run }), 1);
    assert.ok(!d.lines().some((l) => l.startsWith('push ')));
  });
});
