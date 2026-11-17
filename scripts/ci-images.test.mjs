// Tests for scripts/ci-images.mjs, the Jenkins agents' side of a release (the arm64 and the Windows image): the tag sets against ci-release.mjs's
// own plan, the engine check, the build arguments, the Windows build folder's checks, the start check's wait and its cleanup by container id, push
// and clean. Every docker call goes through a recorded fake; nothing here needs docker. `corepack pnpm test:scripts` runs it.
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { plan } from './ci-release.mjs';
import {
  PLATFORMS,
  buildArgs,
  buildFolderProblems,
  checkEngine,
  containerName,
  containerPattern,
  checkImagePlatform,
  cleanImages,
  healthCommand,
  imageRefs,
  imageTags,
  localRef,
  platformImagesMode,
  releaseGate,
  pushImages,
  pushWithRetry,
  PUSH_RETRY_WAIT_MS,
  STOP_TIMEOUT_S,
  runCommand,
  stampVersion,
  startCheck,
  summariseLog,
  sweepLeftovers,
  waitHealthy,
} from './ci-images.mjs';
import { fakeClock, fakeSpawn } from './pull-fixture.mjs';

const SHA = 'abcdef12';
const COMMIT = 'a'.repeat(40);
const TARGET = 'registry.example/hotdogstudio/aim';
const ID = 'f'.repeat(64);
const NAME = `aim-ci-arm64-${SHA}`;
/** What a container that stopped cleanly answers (the start check requires a clean stop, Task WINSTOP): exit 0 and the Windows supervisor's last line. */
const CLEAN_STOP = { 'inspect --format {{.State.ExitCode}}': '0\n', logs: 'start: stopped, exit 0\n' };
/** What the check says of a Windows container that wrote no entry line at all (the exe ran and ended at once: a base without the CLR). */
const ENTRY_DID_NOT_START = 'start check: the image\'s entry did not start: no "aim-helper entry:" line anywhere in what the container wrote (aim-helper.exe ended at once: a base without the .NET Framework 4 CLR, or a broken exe)';

const BASE = 'mcr.microsoft.com/windows:ltsc2019';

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
    it(`${platform}: the sprint branch gets :<version>-${suffix} only: no sha tag, never :latest-${suffix}`, () => {
      assert.deepEqual(imageTags({ ...CASES.sprint, platform }), [`1.18.0-${suffix}`]);
    });
    it(`${platform}: main also gets :latest-${suffix}`, () => {
      assert.deepEqual(imageTags({ ...CASES.main, platform }), [`1.18.1-${suffix}`, `latest-${suffix}`]);
    });
    it(`${platform}: are the tags ci-release's plan pushes for the amd64 image, less its sha tag, with the suffix (so the two cannot drift)`, () => {
      for (const c of Object.values(CASES)) {
        const planned = plan({ ...c, sha: SHA, tagCommit: null, headCommit: COMMIT }).steps.filter((s) => s.do === 'image').map((s) => s.tag);
        assert.deepEqual(imageTags({ ...c, platform }), planned.filter((t) => t !== SHA).map((t) => `${t}-${suffix}`));
      }
    });
  }

  it('names no sha tag with a platform suffix, in the tags, the references, or what a push sends (the owner dropped them)', () => {
    const shaTag = /^[0-9a-f]{8}-(?:arm64|win)$/;
    for (const c of Object.values(CASES)) {
      for (const platform of Object.keys(PLATFORMS)) {
        assert.ok(!imageTags({ ...c, platform }).some((t) => shaTag.test(t) || t.startsWith(SHA)), `a sha tag for ${platform}`);
        const refs = imageRefs({ ...c, sha: SHA, target: TARGET, platform }).slice(1);
        assert.ok(!refs.some((r) => r.includes(`:${SHA}`)), 'a registry reference carries the sha');
        const d = fakeDocker();
        pushImages({ ...c, sha: SHA, target: TARGET, platform, run: d.run });
        assert.ok(!d.lines().filter((l) => l.startsWith('push ')).some((l) => l.includes(SHA)), 'a push carries the sha');
      }
    }
  });

  it('never names a tag the controller pushes (the bare :<sha8>, :<version> and :latest are the amd64 image)', () => {
    for (const c of Object.values(CASES)) {
      for (const platform of Object.keys(PLATFORMS)) {
        const bare = plan({ ...c, sha: SHA, tagCommit: null, headCommit: COMMIT }).steps.filter((s) => s.do === 'image').map((s) => s.tag);
        for (const tag of imageTags({ ...c, platform })) assert.ok(!bare.includes(tag), `${tag} is the controller's`);
      }
    }
  });

  it('are refused for a branch that does not release', () => {
    for (const branch of ['feature/x', 'sprint-17/old', 'release-1.9']) {
      assert.throws(() => imageTags({ branch, version: '1.18.1', platform: 'win' }), /only those release|sprint/);
    }
  });

  it('knows two platforms and no other', () => {
    assert.deepEqual(Object.keys(PLATFORMS).sort(), ['arm64', 'win']);
    assert.throws(() => imageTags({ ...CASES.main, platform: 'amd64' }), /unknown platform/);
  });

  it('names the local image per platform and the registry references the clean removes', () => {
    assert.equal(localRef('arm64', SHA), `aim-ci-arm64:${SHA}`);
    assert.deepEqual(imageRefs({ ...CASES.main, sha: SHA, target: TARGET, platform: 'win' }), [
      `aim-ci-win:${SHA}`,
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

  it('arm64 builds the repo Dockerfile with the amd64 image build arguments and no memory option', () => {
    const args = buildArgs({ platform: 'arm64', ...input });
    assert.equal(args[0], 'build');
    assert.deepEqual(args.slice(1, 3), ['-f', 'Dockerfile']);
    assert.equal(args.at(-1), '.');
    assert.ok(!args.some((a) => /NODE_(?:BUILD_)?OPTIONS|max-old-space/.test(a)), 'no memory cap');
    for (const pair of ['APP_VERSION=1.18.1', 'NEXT_PUBLIC_APP_VERSION=1.18.1']) {
      assert.equal(args[args.indexOf(pair) - 1], '--build-arg', pair);
    }
    assert.ok(args.includes(`org.opencontainers.image.revision=${COMMIT}`));
    assert.ok(args.includes('org.opencontainers.image.version=1.18.1'));
    assert.ok(args.includes('org.opencontainers.image.source=https://github.com/hotdog-Studio/aim'));
    assert.equal(args[args.indexOf('-t') + 1], `aim-ci-arm64:${SHA}`);
    assert.ok(!args.includes('--isolation=hyperv'));
  });

  it('win builds Dockerfile.windows from dist/ under Hyper-V isolation, with classic-builder options only', () => {
    const args = buildArgs({ platform: 'win', ...input, base: BASE });
    assert.deepEqual(args.slice(0, 4), ['build', '--isolation=hyperv', '-f', path.join('dist', 'Dockerfile.windows')]);
    assert.equal(args.at(-1), 'dist');
    assert.equal(args[args.indexOf('APP_VERSION=1.18.1') - 1], '--build-arg');
    assert.equal(args[args.indexOf('-t') + 1], `aim-ci-win:${SHA}`);
    assert.ok(!args.some((a) => /buildx|--platform|--mount|--secret|--progress/.test(a)), 'no BuildKit-only option');
  });

  it("win passes the chosen base to docker build as the BASE build argument and records it as the image's base label; without a chosen base it refuses", () => {
    const args = buildArgs({ platform: 'win', ...input, base: BASE });
    assert.equal(args[args.indexOf(`BASE=${BASE}`) - 1], '--build-arg');
    assert.equal(args[args.indexOf(`org.opencontainers.image.base.name=${BASE}`) - 1], '--label');
    assert.throws(() => buildArgs({ platform: 'win', ...input }), /no chosen base: run `base win` before `build win`/);
    assert.ok(!buildArgs({ platform: 'arm64', ...input }).some((a) => a.startsWith('BASE=')), 'arm64 has no base argument');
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
    ...CLEAN_STOP,
    logs: 'aim v1.18.1\nstart: stopped, exit 0\n',
    rm: '',
    'container inspect': new Error('No such container'),
    ...extra,
  });

  it('runs the image detached, waits for health, prints the logs and removes the container by the id it printed', async () => {
    const d = fakeDocker(base());
    const said = [];
    await startCheck({ platform: 'arm64', name: NAME, ref: `aim-ci-arm64:${SHA}`, version: '1.18.1', run: d.run, ...clock(), log: (l) => said.push(l) });
    assert.equal(d.lines().find((l) => l.startsWith('run ')), `run -d --name ${NAME} aim-ci-arm64:${SHA}`);
    assert.equal(d.lines().at(-1), `rm -f -v ${ID}`);
    assert.ok(said.some((l) => /answered 200 with version 1\.18\.1/.test(l)));
    assert.ok(said.some((l) => /the container's log \(its first and last lines, repeated blocks once\):\naim v1\.18\.1/.test(l)));
  });

  it('on Windows asks for Hyper-V isolation, one container', async () => {
    const d = fakeDocker(base());
    await startCheck({ platform: 'win', name: NAME, ref: `aim-ci-win:${SHA}`, version: '1.18.1', run: d.run, ...clock(), log: () => undefined });
    assert.equal(d.lines().find((l) => l.startsWith('run ')), `run -d --name ${NAME} --isolation=hyperv --memory=2g aim-ci-win:${SHA}`);
    assert.equal(d.lines().filter((l) => l.startsWith('run ')).length, 1);
  });

  it('keeps polling until health answers, and removes the container when it does', async () => {
    let polls = 0;
    const exec = () => {
      polls += 1;
      if (polls < 4) throw new Error('503\nmore');
      return healthy;
    };
    const d = fakeDocker(base({ exec }));
    await startCheck({ platform: 'arm64', name: NAME, ref: 'r', version: '1.18.1', run: d.run, ...clock(), log: () => undefined });
    assert.equal(polls, 4);
    assert.equal(d.lines().at(-1), `rm -f -v ${ID}`);
  });

  it('times out after the platform wait with the last answer, and still removes the container (the finally)', async () => {
    const d = fakeDocker(base({ exec: new Error('connection refused') }));
    const c = clock();
    await assert.rejects(startCheck({ platform: 'arm64', name: NAME, ref: 'r', version: '1.18.1', run: d.run, ...c, log: () => undefined }), /did not answer 200 within 180 s \(last poll: connection refused\)/);
    assert.ok(c.now() >= PLATFORMS.arm64.waitMs);
    assert.equal(d.lines().at(-1), `rm -f -v ${ID}`);
  });

  it('waits longer on Windows (Hyper-V start, the database migration)', () => {
    assert.ok(PLATFORMS.win.waitMs > PLATFORMS.arm64.waitMs);
  });

  it('fails at once when the container stopped, and removes it', async () => {
    const d = fakeDocker(base({ exec: new Error('no such container'), inspect: 'false\n' }));
    const c = clock();
    await assert.rejects(startCheck({ platform: 'win', name: NAME, ref: 'r', version: '1.18.1', run: d.run, ...c, log: () => undefined }), /container stopped before \/api\/health answered/);
    assert.equal(c.now(), 0, 'no waiting after the container is gone');
    assert.equal(d.lines().at(-1), `rm -f -v ${ID}`);
  });

  it('fails when health reports another version than the build, and removes the container', async () => {
    const d = fakeDocker(base({ exec: JSON.stringify({ status: 'ok', version: '1.18.0' }) }));
    await assert.rejects(startCheck({ platform: 'win', name: NAME, ref: 'r', version: '1.18.1', run: d.run, ...clock(), log: () => undefined }), /reports version '1\.18\.0' at \/api\/health, not 1\.18\.1/);
    assert.equal(d.lines().at(-1), `rm -f -v ${ID}`);
  });

  it('removes by NAME when docker run printed no container id (the id is never guessed)', async () => {
    const d = fakeDocker({ 'run -d': 'Error: something\n' });
    await assert.rejects(startCheck({ platform: 'arm64', name: NAME, ref: 'r', version: '1.18.1', run: d.run, ...clock(), log: () => undefined }), /did not print a container id/);
    const inspect = `container inspect --format {{.Id}} ${NAME}`;
    assert.deepEqual(d.lines(), [inspect, `rm -f -v ${NAME}`, `run -d --name ${NAME} r`, inspect, `rm -f -v ${NAME}`]);
  });

  it('reports a failed removal in the log and does not mask the check result', async () => {
    const d = fakeDocker(base({ rm: new Error('engine busy') }));
    const said = [];
    await startCheck({ platform: 'arm64', name: NAME, ref: 'r', version: '1.18.1', run: d.run, ...clock(), log: (l) => said.push(l) });
    assert.ok(said.some((l) => /could not remove container .*engine busy/.test(l)));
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
    assert.equal(d.lines().filter((l) => l.startsWith('push ')).length, 1);
  });

  it('stops at the first failed push', () => {
    const d = fakeDocker({ push: new Error('denied') });
    assert.throws(() => pushImages({ ...input, platform: 'win', run: d.run }), /denied/);
    assert.equal(d.lines().filter((l) => l.startsWith('push ')).length, 1);
  });

  it('cleans the check container FIRST (by name, with its volumes), then the images by exact name, and never prunes', () => {
    const d = fakeDocker({ 'container inspect': 'abc', 'image inspect': 'sha256:1' });
    const said = [];
    assert.deepEqual(cleanImages({ ...input, platform: 'win', run: d.run, log: (l) => said.push(l) }), []);
    assert.deepEqual(d.lines(), [
      `container inspect --format {{.Id}} aim-ci-win-${SHA}`,
      `rm -f -v aim-ci-win-${SHA}`,
      `image inspect --format {{.Id}} aim-ci-win:${SHA}`,
      `image rm aim-ci-win:${SHA}`,
      `image inspect --format {{.Id}} ${TARGET}:1.18.1-win`,
      `image rm ${TARGET}:1.18.1-win`,
      `image inspect --format {{.Id}} ${TARGET}:latest-win`,
      `image rm ${TARGET}:latest-win`,
    ]);
    assert.ok(d.lines().findIndex((l) => l.startsWith('rm -f -v')) < d.lines().findIndex((l) => l.startsWith('image rm')), 'container before image');
    assert.ok(!d.lines().some((l) => /prune/.test(l)));
    assert.ok(said.includes(`removed container aim-ci-win-${SHA}`));
  });

  it('tells "not here" from "could not be removed (in use)": a missing image is quiet, a failed removal is a WARNING and is returned', () => {
    const d = fakeDocker({
      'container inspect': new Error('No such container'),
      'image inspect': (args) => {
        if (args.at(-1).endsWith(':latest-win')) throw new Error('No such image');
        return 'sha256:1';
      },
      [`image rm ${TARGET}:1.18.1-win`]: new Error('conflict: unable to remove repository reference (must force) - container abc is using its referenced image'),
    });
    const said = [];
    const stuck = cleanImages({ ...input, platform: 'win', run: d.run, log: (l) => said.push(l) });
    assert.deepEqual(stuck, [`${TARGET}:1.18.1-win`]);
    assert.ok(said.includes(`container aim-ci-win-${SHA} is not here`));
    assert.ok(said.includes(`${TARGET}:latest-win is not here`));
    assert.ok(said.some((l) => l.startsWith(`WARNING ${TARGET}:1.18.1-win was not removed (in use`) && l.includes('container abc is using')));
  });

  it('a build of a branch that does not release (a branch build that asked for the platform images) removes its check container and its LOCAL image, and never throws for the tags it does not have', () => {
    const d = fakeDocker({ 'container inspect': 'abc', 'image inspect': 'sha256:1' });
    const said = [];
    assert.deepEqual(cleanImages({ branch: 'feature/x', version: '1.18.1', sha: SHA, target: TARGET, platform: 'win', run: d.run, log: (l) => said.push(l) }), []);
    assert.deepEqual(d.lines(), [
      `container inspect --format {{.Id}} aim-ci-win-${SHA}`,
      `rm -f -v aim-ci-win-${SHA}`,
      `image inspect --format {{.Id}} aim-ci-win:${SHA}`,
      `image rm aim-ci-win:${SHA}`,
    ]);
    assert.ok(said.includes(`removed aim-ci-win:${SHA}`));
  });

  it('says before a Windows push that the base layers go up too (a large first push), and not for arm64', () => {
    const win = [];
    pushImages({ ...input, platform: 'win', run: fakeDocker().run, log: (l) => win.push(l) });
    assert.match(win[0], /base layers \(about 6\.7 GB compressed\) are uploaded too/);
    const arm = [];
    pushImages({ ...input, platform: 'arm64', run: fakeDocker().run, log: (l) => arm.push(l) });
    assert.ok(!arm.some((l) => /5 GB/.test(l)));
  });
});

describe('the check container\'s name and the leftover sweep', () => {
  it('is aim-ci-<suffix>-<sha8>, only for 8 hex characters', () => {
    assert.equal(containerName('arm64', SHA), 'aim-ci-arm64-abcdef12');
    assert.equal(containerName('win', SHA), 'aim-ci-win-abcdef12');
    assert.throws(() => containerName('win', 'abc'), /not the 8 hex/);
    assert.throws(() => containerName('win', 'ABCDEF12'), /not the 8 hex/);
  });

  it('the pattern matches only the names this pipeline makes, per platform', () => {
    const win = containerPattern('win');
    assert.ok(win.test('aim-ci-win-abcdef12'));
    for (const other of ['aim-ci-arm64-abcdef12', 'aim-ci-win-abcdef1', 'aim-ci-win-abcdef123', 'my-aim-ci-win-abcdef12', 'aim-e2e-1', 'aim-ci-win-abcdefgh', 'aim-ci-win-abcdef12-x']) {
      assert.ok(!win.test(other), other);
    }
  });

  it('sweeps by listing with the platform prefix and removing only exact matches, each with its volumes', () => {
    const d = fakeDocker({
      ps: 'aim-ci-win-0123abcd\r\naim-ci-win-notmine\r\naim-ci-win-xx\r\nunrelated\r\naim-ci-arm64-0123abcd\r\n',
      'container inspect': 'id',
    });
    const said = [];
    sweepLeftovers({ platform: 'win', run: d.run, log: (l) => said.push(l) });
    assert.equal(d.lines()[0], 'ps -a --filter name=aim-ci-win- --format {{.Names}}');
    assert.deepEqual(d.lines().slice(1), ['container inspect --format {{.Id}} aim-ci-win-0123abcd', 'rm -f -v aim-ci-win-0123abcd']);
    assert.ok(said.includes('removed container aim-ci-win-0123abcd'));
  });

  it('says so when there is nothing to sweep, and when the engine cannot list', () => {
    const said = [];
    sweepLeftovers({ platform: 'arm64', run: fakeDocker({ ps: '' }).run, log: (l) => said.push(l) });
    assert.deepEqual(said, ['sweep: no leftover aim-ci-arm64-* container']);
    const failed = fakeDocker({ ps: new Error('engine down') });
    sweepLeftovers({ platform: 'arm64', run: failed.run, log: (l) => said.push(l) });
    assert.match(said.at(-1), /could not list containers \(engine down\); nothing removed/);
    assert.deepEqual(failed.lines(), ['ps -a --filter name=aim-ci-arm64- --format {{.Names}}']);
  });

  it('startCheck removes a leftover of its own name before it runs, and by name when docker run fails', async () => {
    const left = fakeDocker({ 'run -d': `${ID}\n`, exec: JSON.stringify({ version: '1.18.1' }), inspect: 'true', ...CLEAN_STOP, rm: '', 'container inspect': 'old' });
    await startCheck({ platform: 'arm64', name: NAME, ref: 'r', version: '1.18.1', run: left.run, now: () => 0, sleep: async () => undefined, log: () => undefined });
    const lines = left.lines();
    assert.ok(lines.indexOf(`rm -f -v ${NAME}`) < lines.findIndex((l) => l.startsWith('run -d')), 'the leftover goes before the new container starts');

    let inspected = 0;
    const failing = fakeDocker({
      'run -d': new Error('timed out'),
      'container inspect': () => {
        inspected += 1;
        if (inspected === 1) throw new Error('none');
        return 'half-started';
      },
      rm: '',
    });
    await assert.rejects(startCheck({ platform: 'arm64', name: NAME, ref: 'r', version: '1.18.1', run: failing.run, now: () => 0, sleep: async () => undefined, log: () => undefined }), /timed out/);
    assert.equal(failing.lines().at(-1), `rm -f -v ${NAME}`);
  });

  it('startCheck fails with the problems the proof names, before anything is pushed, and still removes the container', async () => {
    const d = fakeDocker({ 'run -d': `${ID}\n`, exec: JSON.stringify({ version: '1.18.1' }), inspect: 'true', logs: '', rm: '', 'container inspect': new Error('none') });
    await assert.rejects(
      startCheck({ platform: 'win', name: NAME, ref: 'r', version: '1.18.1', run: d.run, now: () => 0, sleep: async () => undefined, log: () => undefined, prove: async () => ['ffmpeg: the worker did not find it'] }),
      /does not hold what it is meant to ship:\n- ffmpeg: the worker did not find it/,
    );
    assert.equal(d.lines().at(-1), `rm -f -v ${ID}`);
  });
});

describe('the platform images switch', () => {
  it('is on when unset, empty or "on"; off for "off"; and refuses anything else with the three allowed values named', () => {
    for (const v of [undefined, '', 'on']) assert.equal(platformImagesMode(v), 'on');
    assert.equal(platformImagesMode('off'), 'off');
    for (const v of ['OFF', 'false', '0', 'yes', ' on']) assert.throws(() => platformImagesMode(v), /AIM_PLATFORM_IMAGES is '.*': it must be unset, 'on'.*'off'/);
  });
});

describe('the command line', () => {
  const env = { BRANCH_NAME: 'main', VERSION: '1.18.1', SHA, COMMIT, TARGET };

  it('exits 2 for an unknown command and for a missing input, and 1 for a failure', async () => {
    const log = () => undefined;
    const usage = [];
    assert.equal(await runCommand(['frobnicate', 'win'], env, { log: (l) => usage.push(l), run: fakeDocker().run }), 2);
    assert.match(usage[0], /\(stamp, mode and chosen take no platform\)$/, 'the usage line names every command that takes no platform');
    assert.match(usage[0], /\|chosen\|/);
    assert.equal(await runCommand(['push', 'win'], { ...env, TARGET: '' }, { log, run: fakeDocker().run }), 2);
    assert.equal(await runCommand(['engine', 'win'], env, { log, run: fakeDocker({ version: 'linux/amd64' }).run }), 1);
    assert.equal(await runCommand(['engine', 'amd64'], env, { log, run: fakeDocker().run }), 1);
    assert.equal(await runCommand(['engine', 'win'], env, { log, run: fakeDocker({ version: 'windows/amd64' }).run }), 0);
  });

  it('base win reads the shipped programs\' needs, tries the candidates with the check container named for this build, writes the choice for build win, and fails with the table when none fits', async () => {
    const SERVER = 'mcr.microsoft.com/windows/server:ltsc2025';
    const CLIENT = 'mcr.microsoft.com/windows:ltsc2019';
    const lists = { [SERVER]: 'kernel32.dll\r\nmscoree.dll\r\n----\r\nclr.dll\r\nmscorlib.dll\r\nEND\r\n', [CLIENT]: 'kernel32.dll\r\ngdi32.dll\r\nmscoree.dll\r\n----\r\nclr.dll\r\nmscorlib.dll\r\nEND\r\n' };
    const images = new Set();
    const clock = fakeClock();
    const pulled = [];
    // the pull is a child process, never the real docker: it says one line and ends, and the image is then on the agent
    const spawn = fakeSpawn({ clock, calls: pulled, plan: (args) => ({ out: [[100, `${args[1]}: Pull complete
`]], end: [200, 0], done: () => images.add(args[1]) }) });
    const docker = fakeDocker({
      info: 'C:\\ProgramData\\docker\n',
      'image inspect': (args) => {
        if (!images.has(args.at(-1))) throw new Error('No such image');
        return 'x';
      },
      'image rm': (args) => images.delete(args[2]) && '',
      'container inspect': new Error('No such container'),
      run: (args) => lists[args[args.indexOf('cmd') - 1]],
    });
    const needs = { needed: new Map([['gdi32.dll', ['ffmpeg.exe']], ['kernel32.dll', ['ffmpeg.exe']]]), wanted: new Map(), apiSets: 3, programs: ['ffmpeg.exe'], installedByDockerfile: [] };
    const written = [];
    const said = [];
    const deps = { log: (l) => said.push(l), run: docker.run, spawn, timers: clock.timers, workspace: 'C:\\agent\\work', needs, statfs: () => ({ bsize: 1, bavail: 200e9 }), writeFile: (file, text) => written.push([path.basename(file), JSON.parse(text)]) };
    assert.equal(await clock.drive(runCommand(['base', 'win'], env, deps)), 0);
    assert.deepEqual(written.map(([file, state]) => [file, state.ref, state.tried.map((t) => [t.ref, t.ok])]), [['win-base.json', CLIENT, [[SERVER, false], [CLIENT, true]]]]);
    assert.deepEqual(pulled.map((c) => c.args), [['pull', SERVER], ['pull', CLIENT]], 'both pulls went through the injected child process');
    assert.ok(said.some((l) => l === `base check: docker pull [+0.0 min]: ${SERVER}: Pull complete`), 'its lines are in the log');
    const runCall = docker.calls.find((c) => c.args[0] === 'run');
    assert.equal(runCall.args[runCall.args.indexOf('--name') + 1], `aim-ci-win-${SHA}`);
    assert.ok(runCall.args.includes('--isolation=hyperv') && runCall.args.includes('--rm'));
    assert.ok(said.includes(`base check: the base for this build is ${CLIENT}`));
    assert.ok(said.some((l) => /^base check: 1 shipped programs read: 2 system DLL name\(s\) needed/.test(l)));

    const none = [];
    const all = fakeDocker({ info: 'C:\\x\n', 'image inspect': new Error('No such image'), run: () => 'kernel32.dll\r\n----\r\nEND\r\n' });
    assert.equal(await clock.drive(runCommand(['base', 'win'], env, { ...deps, run: all.run, log: (l) => none.push(l), writeFile: () => assert.fail('nothing is written when no base fits') })), 1);
    assert.match(none.at(-1), /^ci-images: base win failed: none of the candidate bases has every system DLL/);
    assert.match(none.at(-1), /gdi32\.dll .*MISSING +MISSING/);
    assert.equal(await runCommand(['base', 'arm64'], env, { log: () => undefined, run: fakeDocker().run }), 1, 'only the Windows image has a base to choose');
    assert.equal(await runCommand(['base', 'win'], { ...env, SHA: '' }, { log: () => undefined, run: fakeDocker().run }), 2);
  });

  it('base win with WIN_BASE (the base the early stage prepared) checks only that candidate, which is on the agent, so nothing is pulled; a value that is no candidate is refused; chosen prints the recorded base and nothing else', async () => {
    const SERVER = 'mcr.microsoft.com/windows/server:ltsc2025';
    const CLIENT = 'mcr.microsoft.com/windows:ltsc2019';
    const clock = fakeClock();
    const pulled = [];
    const spawn = fakeSpawn({ clock, calls: pulled, plan: () => assert.fail('a prepared base is not pulled') });
    const docker = fakeDocker({ info: 'C:\\ProgramData\\docker\n', 'image inspect': 'x', 'container inspect': new Error('No such container'), run: () => 'kernel32.dll\r\ngdi32.dll\r\nmscoree.dll\r\n----\r\nclr.dll\r\nmscorlib.dll\r\nEND\r\n' });
    const needs = { needed: new Map([['gdi32.dll', ['ffmpeg.exe']]]), wanted: new Map(), apiSets: 0, programs: ['ffmpeg.exe'], installedByDockerfile: [] };
    const written = [];
    const said = [];
    const deps = { log: (l) => said.push(l), run: docker.run, spawn, timers: clock.timers, workspace: 'C:\\agent\\work', needs, statfs: () => ({ bsize: 1, bavail: 200e9 }), writeFile: (file, text) => written.push(JSON.parse(text).ref) };
    const env = { BRANCH_NAME: 'main', VERSION: '1.18.1', SHA, COMMIT, TARGET, WIN_BASE: CLIENT };
    assert.equal(await clock.drive(runCommand(['base', 'win'], env, deps)), 0);
    assert.deepEqual(written, [CLIENT]);
    assert.equal(pulled.length, 0);
    assert.ok(said.some((l) => l.startsWith(`base check: the base was prepared at the start of the build: only ${CLIENT} is checked`)));
    assert.ok(!docker.calls.some((c) => c.args.includes(SERVER)), 'the other candidate is never touched');
    const forgot = [];
    assert.equal(await runCommand(['base', 'win'], { ...env, WIN_BASE: undefined }, { ...deps, spawn: undefined, log: (l) => forgot.push(l) }), 1, 'no injected spawn is no real docker pull: the library has no default');
    assert.match(forgot.at(-1), /^ci-images: base win failed: chooseBase needs `spawn` and `timers`/);
    assert.equal(docker.calls.filter((c) => c.args[0] === 'pull').length, 0);
    const refused = [];
    assert.equal(await runCommand(['base', 'win'], { ...env, WIN_BASE: 'mcr.microsoft.com/windows:other' }, { ...deps, log: (l) => refused.push(l) }), 1);
    assert.match(refused.at(-1), /^ci-images: base win failed: WIN_BASE is 'mcr\.microsoft\.com\/windows:other', which is not one of the candidate bases/);

    const printed = [];
    assert.equal(await runCommand(['chosen'], {}, { log: (l) => printed.push(l), run: docker.run, readFile: () => JSON.stringify({ ref: CLIENT, tried: [] }) }), 0);
    assert.deepEqual(printed, [CLIENT]);
    const missing = [];
    assert.equal(await runCommand(['chosen'], {}, { log: (l) => missing.push(l), run: docker.run, readFile: () => { throw new Error('ENOENT'); } }), 1);
    assert.match(missing.at(-1), /run 'node scripts\/ci-images\.mjs base win' before 'build win'/);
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
      baseRef: BASE,
      copyFile: (from, to) => copies.push([path.basename(from), to.split(path.sep).slice(-2).join('/')]),
    };
    assert.equal(await runCommand(['build', 'win'], env, deps), 0);
    assert.deepEqual(copies, [['Dockerfile.windows', 'dist/Dockerfile.windows']]);
    assert.equal(win.lines()[0].split(' ')[0], 'build');
    assert.ok(win.lines()[0].includes(`--build-arg BASE=${BASE}`), 'the base the stage chose reaches docker build');
    const noBase = fakeDocker({ 'image inspect': 'windows/amd64' });
    assert.equal(await runCommand(['build', 'win'], env, { ...deps, baseRef: undefined, readFile: () => { throw new Error('ENOENT'); }, run: noBase.run, copyFile: () => assert.fail('no copy without a chosen base') }), 1);
    assert.deepEqual(noBase.lines(), [], 'docker is not asked to build without a chosen base');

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
    assert.deepEqual(out, ['1.18.1-win', 'latest-win']);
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

describe('the check, sweep and mode commands', () => {
  const env = { BRANCH_NAME: 'main', VERSION: '1.18.1', SHA, COMMIT, TARGET };
  const healthy = JSON.stringify({ status: 'ok', version: '1.18.1' });

  it('check starts the named container, runs the proof inside it and passes when it finds nothing wrong', async () => {
    const d = fakeDocker({ 'run -d': `${ID}\n`, exec: healthy, inspect: 'true', ...CLEAN_STOP, rm: '', 'container inspect': new Error('none') });
    let proved = 0;
    const deps = { log: () => undefined, run: d.run, now: () => 0, sleep: async () => undefined, prove: async (exec) => { proved += 1; assert.equal(typeof exec, 'function'); return []; } };
    assert.equal(await runCommand(['check', 'arm64'], env, deps), 0);
    assert.equal(proved, 1);
    assert.ok(d.lines().includes(`run -d --name aim-ci-arm64-${SHA} aim-ci-arm64:${SHA}`));
  });

  it('check fails (exit 1) when the proof names a problem, and the container is still removed with its volumes', async () => {
    const d = fakeDocker({ 'run -d': `${ID}\n`, exec: healthy, inspect: 'true', logs: '', rm: '', 'container inspect': new Error('none') });
    const said = [];
    const code = await runCommand(['check', 'win'], env, { log: (l) => said.push(l), run: d.run, now: () => 0, sleep: async () => undefined, prove: async () => ['sharp: does not load in the container (x)'] });
    assert.equal(code, 1);
    assert.ok(said.some((l) => /ci-images: check win failed: the image does not hold what it is meant to ship:\n- sharp/.test(l)));
    assert.equal(d.lines().at(-1), `rm -f -v ${ID}`);
  });

  it('sweep needs only SHA-less input and removes only this platform\'s matching names', async () => {
    const d = fakeDocker({ ps: 'aim-ci-win-0123abcd\n', 'container inspect': 'id' });
    assert.equal(await runCommand(['sweep', 'win'], { SHA }, { log: () => undefined, run: d.run }), 0);
    assert.ok(d.lines().includes('rm -f -v aim-ci-win-0123abcd'));
  });

  it('mode prints on or off and fails (exit 1, with the message) for any other value', async () => {
    const said = [];
    assert.equal(await runCommand(['mode'], {}, { log: (l) => said.push(l), run: fakeDocker().run, modeValue: undefined }), 0);
    assert.equal(await runCommand(['mode'], {}, { log: (l) => said.push(l), run: fakeDocker().run, modeValue: 'off' }), 0);
    assert.deepEqual(said, ['on', 'off']);
    assert.equal(await runCommand(['mode'], {}, { log: (l) => said.push(l), run: fakeDocker().run, modeValue: 'maybe' }), 1);
    assert.match(said.at(-1), /AIM_PLATFORM_IMAGES is 'maybe'/);
  });
});

describe('the Release stage\'s gate (no tag unless both platform images were built, unless the switch is off)', () => {
  it('lets the tag through when both images were built and started', () => {
    assert.deepEqual(releaseGate({ mode: 'on', done: ['arm64', 'win'] }), { ok: true });
    assert.deepEqual(releaseGate({ mode: 'on', done: ['win', 'arm64'] }), { ok: true });
  });

  it('refuses when an image is missing, and the message names which one', () => {
    const win = releaseGate({ mode: 'on', done: ['arm64'] });
    assert.equal(win.ok, false);
    assert.match(win.message, /the windows\/amd64 \(:<version>-win\) image was not built and started for this release \(AIM_PLATFORM_IMAGES is on\): not tagging, no version is consumed/);
    assert.ok(!win.message.includes('arm64'));
    const arm = releaseGate({ mode: 'on', done: ['win'] });
    assert.match(arm.message, /the linux\/arm64 \(:<version>-arm64\) image was not built/);
    const both = releaseGate({ mode: 'on', done: [] });
    assert.match(both.message, /linux\/arm64 \(:<version>-arm64\) and windows\/amd64 \(:<version>-win\) image was not built/);
  });

  it('with AIM_PLATFORM_IMAGES=off it never refuses, whatever was built', () => {
    for (const done of [[], ['arm64'], ['win'], ['arm64', 'win']]) assert.deepEqual(releaseGate({ mode: 'off', done }), { ok: true });
  });

  it('the gate command exits 1 with that message (nothing else runs after it), 0 with both images or the switch off, 1 for an invalid switch', async () => {
    const said = [];
    const log = (l) => said.push(l);
    const run = fakeDocker().run;
    assert.equal(await runCommand(['gate'], {}, { log, run, gateMode: 'on', doneValue: 'arm64' }), 1);
    assert.match(said.at(-1), /ci-images: gate failed: the windows\/amd64 \(:<version>-win\) image was not built/);
    assert.equal(await runCommand(['gate'], {}, { log, run, gateMode: 'on', doneValue: 'arm64,win' }), 0);
    assert.equal(await runCommand(['gate'], {}, { log, run, gateMode: 'off', doneValue: '' }), 0);
    assert.equal(await runCommand(['gate'], {}, { log, run, gateMode: undefined, doneValue: '' }), 1, 'unset is on, and nothing was built');
    assert.equal(await runCommand(['gate'], {}, { log, run, gateMode: 'maybe', doneValue: 'arm64,win' }), 1);
    assert.match(said.at(-1), /AIM_PLATFORM_IMAGES is 'maybe'/);
  });
});

describe('the check container runs the image as shipped, with the login ON (the probe signs in)', () => {
  const healthy = JSON.stringify({ status: 'ok', version: '1.18.1' });

  it('docker run carries no -e at all on either platform: no AIM_AUTH, no AIM_USERNAME, no AIM_PUBLIC_URL (the first run of R1148 had AIM_AUTH=off, which hid a broken sign-in)', async () => {
    for (const [platform, flags] of [['arm64', []], ['win', ['--isolation=hyperv', '--memory=2g']]]) {
      const d = fakeDocker({ 'run -d': `${ID}\n`, exec: healthy, inspect: 'true', ...CLEAN_STOP, rm: '', 'container inspect': new Error('none') });
      await startCheck({ platform, name: NAME, ref: 'r', version: '1.18.1', run: d.run, now: () => 0, sleep: async () => undefined, log: () => undefined });
      const run = d.calls.find((c) => c.args[0] === 'run').args;
      assert.deepEqual(run, ['run', '-d', '--name', NAME, ...flags, 'r']);
    }
  });
});

describe('what the check prints when the container does not come up (the first Windows run printed nothing)', () => {
  const clock = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms) => void (t += ms) };
  };
  const down = (extra = {}) => ({ 'run -d': `${ID}\n`, exec: Object.assign(new Error('Command failed: docker exec x node -e y'), { stdout: 'HTTP 500\n' }), inspect: 'true', logs: '', rm: '', 'container inspect': new Error('none'), ...extra });

  it('the failed poll says why (the reason the in-container command printed), not the docker command line', async () => {
    const d = fakeDocker(down());
    await assert.rejects(startCheck({ platform: 'arm64', name: NAME, ref: 'r', version: '1.18.1', run: d.run, ...clock(), log: () => undefined }), /did not answer 200 within 180 s \(last poll: HTTP 500\)/);
  });

  it('the health command prints the HTTP status or the connection error code and exits 1, with no double quote', () => {
    const [, , script] = healthCommand('win');
    assert.match(script, /console\.log\('HTTP '\+r\.status\);process\.exitCode=1/);
    assert.ok(!script.includes('process.exit('), 'the script ends by itself: process.exit can cut output that is still being written to a pipe');
    assert.match(script, /e\.cause&&e\.cause\.code/);
    assert.ok(!script.includes('"'));
  });

  it('asks docker logs for BOTH streams of the container (stderr is where Node writes errors) and prints the summary, in the finally', async () => {
    const stack = ['⨯ Error: Failed to load external module x', '    at a', '    at b'];
    const logText = ['aim v1.18.1 starting', ...stack, ...stack, ...stack].join('\n');
    const d = fakeDocker(down({ logs: logText }));
    const said = [];
    await assert.rejects(startCheck({ platform: 'win', name: NAME, ref: 'r', version: '1.18.1', run: d.run, ...clock(), log: (l) => said.push(l) }), /did not answer/);
    const logs = d.calls.find((c) => c.args[0] === 'logs');
    assert.equal(logs.opts.both, true);
    const printed = said.find((l) => l.includes('the container\'s log'));
    assert.equal(printed.split('\n').filter((l) => l.startsWith('⨯ Error')).length, 1, 'the repeated block is printed once');
    assert.match(printed, /\(the same block again 2 more time\(s\)\)/);
    assert.equal(d.lines().at(-1), `rm -f -v ${ID}`);
  });

  it('a container that wrote nothing is said to have written nothing', async () => {
    const d = fakeDocker(down({ logs: '\n' }));
    const said = [];
    await assert.rejects(startCheck({ platform: 'win', name: NAME, ref: 'r', version: '1.18.1', run: d.run, ...clock(), log: (l) => said.push(l) }), /did not answer/);
    assert.ok(said.some((l) => l.endsWith('\n(the container wrote nothing)')));
  });

  it('when health never answered, the diagnosis runs inside the container before the failure is thrown, and its own failure does not hide the real one', async () => {
    const d = fakeDocker(down());
    let asked = 0;
    const said = [];
    // the stand-in `exec` of the poll throws for every call, so the diagnosis below fails too
    await assert.rejects(startCheck({ platform: 'arm64', name: NAME, ref: 'r', version: '1.18.1', run: d.run, ...clock(), log: (l) => said.push(l), diagnose: (exec) => { asked += 1; exec(['node', '-e', 'x']); } }), /did not answer 200/);
    assert.equal(asked, 1);
    assert.ok(d.lines().some((l) => l === `exec ${ID} node -e x`));
    assert.ok(said.some((l) => /start check: diagnosis failed: Command failed/.test(l)));
  });

  it('when health answered but the proof names a problem (a sign-in 500, a module that does not load), the diagnosis runs too, before the failure is thrown', async () => {
    const d = fakeDocker({ 'run -d': `${ID}\n`, exec: JSON.stringify({ version: '1.18.1' }), inspect: 'true', logs: '', rm: '', 'container inspect': new Error('none') });
    const order = [];
    await assert.rejects(
      startCheck({ platform: 'arm64', name: NAME, ref: 'r', version: '1.18.1', run: d.run, ...clock(), log: () => undefined, prove: async () => { order.push('prove'); return ['sign-in: x']; }, diagnose: () => { order.push('diagnose'); } }),
      /does not hold what it is meant to ship:\n- sign-in: x/,
    );
    assert.deepEqual(order, ['prove', 'diagnose']);
  });

  it('a poll that fails with docker\'s "Command failed: docker exec ..." (no reason printed) is told short, without the command line', async () => {
    const d = fakeDocker(down({ exec: Object.assign(new Error(`Command failed: docker exec ${ID} node -e ${'z'.repeat(3000)}`), { status: 1, stdout: '' }) }));
    const failure = await startCheck({ platform: 'arm64', name: NAME, ref: 'r', version: '1.18.1', run: d.run, ...clock(), log: () => undefined }).catch((error) => error);
    assert.match(failure.message, /\(last poll: the command exited 1 and printed nothing\)$/);
    assert.ok(failure.message.length < 200);
  });

  it('the proof is not asked, and the diagnosis is not run, when health answered', async () => {
    const d = fakeDocker({ 'run -d': `${ID}\n`, exec: JSON.stringify({ version: '1.18.1' }), inspect: 'true', ...CLEAN_STOP, rm: '', 'container inspect': new Error('none') });
    let diagnosed = 0;
    await startCheck({ platform: 'arm64', name: NAME, ref: 'r', version: '1.18.1', run: d.run, ...clock(), log: () => undefined, diagnose: () => { diagnosed += 1; } });
    assert.equal(diagnosed, 0);
  });

  it('an inspect that finds nothing is run quietly (no "Error response from daemon: No such container" in the build log), a removal is not', () => {
    const d = fakeDocker({ 'container inspect': new Error('none') });
    sweepLeftovers({ platform: 'arm64', run: fakeDocker({ ps: 'aim-ci-arm64-0123abcd\n', 'container inspect': new Error('none') }).run, log: () => undefined });
    cleanImages({ ...CASES.main, sha: SHA, target: TARGET, platform: 'win', run: d.run, log: () => undefined });
    const inspects = d.calls.filter((c) => c.args[1] === 'inspect' || c.args[0] === 'image');
    assert.ok(inspects.length >= 2, 'the container and the images are inspected');
    for (const c of inspects.filter((x) => x.args.includes('inspect'))) assert.equal(c.opts.quiet, true, c.args.join(' '));
    assert.ok(d.calls.filter((c) => c.args[0] === 'image' && c.args[1] === 'rm').every((c) => c.opts.quiet !== true));
  });
});

describe('summariseLog', () => {
  it('keeps a short log whole, trims trailing blank lines, and clips a very long line', () => {
    assert.equal(summariseLog('one\ntwo\n\n\n'), 'one\ntwo');
    const clipped = summariseLog(`x${'y'.repeat(500)}`);
    assert.ok(clipped.length < 400 && clipped.endsWith('...'));
  });

  it('collapses consecutive identical blocks (a header and its indented lines), counting the repeats, and keeps different ones', () => {
    const block = ['Error: boom', '    at a', '    at b'];
    const text = ['start', ...block, ...block, ...block, 'other', ...block].join('\n');
    assert.equal(summariseLog(text), ['start', ...block, '(the same block again 2 more time(s))', 'other', ...block].join('\n'));
    assert.equal(summariseLog('a\na\na'), 'a\n(the same line again 2 more time(s))');
  });

  it('a long log is its first lines, a count of what was left out, and its last lines (CRLF too)', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
    const out = summariseLog(lines.join('\r\n'), { head: 3, tail: 2 }).split('\n');
    assert.deepEqual(out, ['line 1', 'line 2', 'line 3', '... 95 line(s) left out ...', 'line 99', 'line 100']);
  });
});

describe('the last look before the tag (`ready`, I2 of the final review)', () => {
  const env = { BRANCH_NAME: 'main', VERSION: '1.18.1', SHA, COMMIT, TARGET };

  it('passes when docker answers as the platform and the image this build made is here, and says what the registry answered', async () => {
    for (const [platform, engine] of [['arm64', 'linux/arm64'], ['win', 'windows/amd64']]) {
      const d = fakeDocker({ version: `${engine}\n`, 'image inspect': `${engine}\n` });
      const said = [];
      assert.equal(await runCommand(['ready', platform], env, { log: (l) => said.push(l), run: d.run, ping: async (host) => `HTTP 401 from ${host}` }), 0, said.join('\n'));
      assert.ok(said.some((l) => l.includes(`aim-ci-${platform}:${SHA} is here`)), said.join('\n'));
      assert.ok(said.some((l) => l.includes('the registry registry.example answered HTTP 401 from registry.example')), said.join('\n'));
      assert.deepEqual(d.lines().filter((l) => /^(push|tag|rm|image rm)/.test(l)), [], 'looking changes nothing');
    }
  });

  it('refuses (exit 1, no version consumed) when the engine answers as another platform, or the image is gone from the agent', async () => {
    const wrong = [];
    assert.equal(await runCommand(['ready', 'win'], env, { log: (l) => wrong.push(l), run: fakeDocker({ version: 'linux/amd64\n' }).run, ping: async () => 'HTTP 200' }), 1);
    assert.match(wrong.join('\n'), /needs a windows\/amd64 Docker engine/);

    const gone = [];
    const noImage = fakeDocker({ version: 'linux/arm64\n', 'image inspect': new Error('Error: No such image') });
    assert.equal(await runCommand(['ready', 'arm64'], env, { log: (l) => gone.push(l), run: noImage.run, ping: async () => 'HTTP 200' }), 1);
    assert.match(gone.join('\n'), /aim-ci-arm64:abcdef12 cannot be pushed: .*No such image.*no version is consumed/);

    const down = [];
    const noDocker = fakeDocker({ version: new Error('cannot connect to the Docker daemon') });
    assert.equal(await runCommand(['ready', 'arm64'], env, { log: (l) => down.push(l), run: noDocker.run, ping: async () => 'HTTP 200' }), 1);
    assert.match(down.join('\n'), /docker does not answer on this agent/);
  });

  it('only reports a registry that does not answer: that is for the push to prove, not a reason to refuse a release', async () => {
    const d = fakeDocker({ version: 'linux/arm64\n', 'image inspect': 'linux/arm64\n' });
    const said = [];
    const ping = () => Promise.reject(new Error('connect ECONNREFUSED 100.1.2.3:443'));
    const code = await runCommand(['ready', 'arm64'], env, { log: (l) => said.push(l), run: d.run, ping });
    assert.equal(code, 0);
    assert.ok(said.some((l) => /^WARNING ready: the registry registry\.example did not answer .*ECONNREFUSED.*the push may fail/.test(l)), said.join('\n'));
  });

  it('needs SHA and TARGET (exit 2 without them)', async () => {
    assert.equal(await runCommand(['ready', 'arm64'], { ...env, TARGET: '' }, { log: () => undefined, run: fakeDocker().run }), 2);
    assert.equal(await runCommand(['ready', 'arm64'], { ...env, SHA: '' }, { log: () => undefined, run: fakeDocker().run }), 2);
  });
});

describe('the start check ends with the stop the image will get, and requires it to be clean (M9, Task WINSTOP)', () => {
  const clock = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms) => void (t += ms) };
  };
  const healthy = JSON.stringify({ status: 'ok', version: '1.18.1' });
  const cleanWin = [
    'aim-helper entry: +80.1 s: CTRL_SHUTDOWN_EVENT (6) arrived: asking AIM to stop (the line "stop" on the supervisor\'s stdin); waiting up to 60 s for it to exit',
    'aim-helper entry: +80.1 s: the stop line was written',
    'start: stop: the line "stop" on stdin',
    "start: stop: the entry's stop received; asking the worker to stop (POST /shutdown)",
    'POST /shutdown received; shutting down',
    'start: stop: the worker exited with 0 (1200 ms)',
    'start: stopped, exit 0',
    'aim-helper entry: +83.4 s: AIM exited with 0, 3.3 s after the stop began; this entry exits 0',
  ].join('\n');
  const answers = (extra = {}) => ({ 'run -d': `${ID}\n`, exec: healthy, inspect: '0\n', logs: `aim v1.18.1 starting\n${cleanWin}\n`, rm: '', stop: `${ID}\n`, 'container inspect': new Error('none'), ...extra });
  const check = (d, said, platform = 'win') => startCheck({ platform, name: NAME, ref: 'r', version: '1.18.1', run: d.run, ...clock(), log: (l) => said.push(l) });

  it('the stop timeout is what users are told, 90 s: over the entry\'s 60 s budget, under the image\'s 120 s Windows wait (Fix round 1, M6)', () => {
    assert.equal(STOP_TIMEOUT_S, 90);
  });

  it('tells the stop in time order across stdout and stderr: docker gives each stream apart, so the lines are sorted by docker\'s timestamps (Fix round 1, M3)', async () => {
    // What `docker logs --timestamps` hands over with both streams joined: all of stdout first (the worker), then all of stderr (the entry, the supervisor).
    const logs = [
      '2026-11-17T10:00:02.100000000Z POST /shutdown received; shutting down',
      '2026-11-17T10:00:01.000000000Z aim-helper entry: +80.1 s: CTRL_SHUTDOWN_EVENT (6) arrived: asking AIM to stop',
      "2026-11-17T10:00:02.000000000Z start: stop: the entry's stop received; asking the worker to stop (POST /shutdown)",
      '2026-11-17T10:00:03.000000000Z start: stopped, exit 0',
    ].join('\n');
    const d = fakeDocker(answers({ logs }));
    const said = [];
    await check(d, said);
    const story = said.find((l) => l.startsWith('start check: the stop, as the container told it (by docker\'s timestamps):')) ?? '';
    const at = (piece) => story.indexOf(piece);
    assert.ok(at('CTRL_SHUTDOWN_EVENT') > 0 && at('CTRL_SHUTDOWN_EVENT') < at('asking the worker') && at('asking the worker') < at('POST /shutdown received') && at('POST /shutdown received') < at('start: stopped'), story);
    assert.ok(story.includes('2026-11-17T10:00:02.100000000Z POST /shutdown received'), 'each line keeps its timestamp');
  });

  it('win: stops the passed container with a 90 s grace BEFORE it removes it; exit 0 and "start: stopped, exit 0" pass, and the stop is told as the container told it', async () => {
    const d = fakeDocker(answers());
    const said = [];
    await check(d, said);
    const lines = d.lines();
    assert.ok(lines.indexOf(`stop -t 90 ${ID}`) > 0 && lines.indexOf(`stop -t 90 ${ID}`) < lines.indexOf(`rm -f -v ${ID}`), lines.join('\n'));
    assert.ok(lines.includes(`logs --timestamps --tail 40 ${ID}`), 'the last 40 lines are read for the verdict');
    assert.equal(lines.at(-1), `rm -f -v ${ID}`);
    assert.ok(said.some((l) => /^start check: docker stop -t 90 took 0 s: the container exited with 0, and the supervisor said "start: stopped, exit 0": a clean stop$/.test(l)), said.join('\n'));
    const story = said.find((l) => l.startsWith("start check: the stop, as the container told it (by docker's timestamps):")) ?? '';
    for (const line of cleanWin.split('\n')) assert.ok(story.includes(line), `${line}\n${story}`);
    assert.ok(!story.includes('aim v1.18.1 starting'), 'only the stop\'s own lines');
  });

  for (const [what, extra, reason] of [
    ['the hard end of build 11 (0xC000013A, no line)', { inspect: '3221225786\n', logs: 'aim v1.18.4 starting\n' }, /exited with 3221225786, and the supervisor did NOT say "start: stopped, exit 0"/],
    ['exit 0 without the supervisor\'s last line (a stop that was not the orderly one)', { logs: 'aim v1.18.4 starting\n' }, /exited with 0, and the supervisor did NOT say "start: stopped, exit 0"/],
    ['the line without exit 0 (the entry cut the stop)', { inspect: '1\n', logs: `${cleanWin}\naim-helper entry: +135.1 s: the stop was CUT: AIM exited with 1\n` }, /exited with 1, and the supervisor said "start: stopped, exit 0"/],
  ]) {
    it(`win: ${what} FAILS the check, with the container's last 40 lines, and the container is still removed`, async () => {
      const d = fakeDocker(answers(extra));
      const said = [];
      await assert.rejects(check(d, said), /the Windows image did not stop cleanly on docker stop -t 90/);
      assert.ok(said.some((l) => reason.test(l)), said.join('\n'));
      assert.ok(said.some((l) => l.startsWith("start check: the container's last 40 lines, by docker's timestamps (the stop failed):\n")), said.join('\n'));
      assert.equal(d.lines().at(-1), `rm -f -v ${ID}`);
    });
  }

  it('win: a docker stop that fails or times out FAILS the check, and the container is still removed', async () => {
    const d = fakeDocker(answers({ stop: new Error('timed out') }));
    const said = [];
    await assert.rejects(check(d, said), /the Windows image did not stop cleanly on docker stop -t 90: docker stop -t 90 failed or took too long/);
    assert.equal(d.lines().at(-1), `rm -f -v ${ID}`);
  });

  it('arm64: exit 0 is the clean stop (the Linux supervisor exits 0 only when every child stopped cleanly after the signal, and says no last line: it has no job to let go)', async () => {
    const d = fakeDocker(answers({ logs: 'SIGTERM received; shutting down\n' }));
    const said = [];
    await check(d, said, 'arm64');
    assert.ok(said.some((l) => /^start check: docker stop -t 90 took 0 s: the container exited with 0: a clean stop$/.test(l)), said.join('\n'));
    assert.ok(said.some((l) => l.includes('SIGTERM received; shutting down')), 'the worker\'s line is part of the story');
  });

  for (const [code, why] of [['137', 'killed after the grace'], ['1', 'a child that did not stop cleanly']]) {
    it(`arm64: exit ${code} (${why}) FAILS the check`, async () => {
      const d = fakeDocker(answers({ inspect: `${code}\n`, logs: '' }));
      const said = [];
      await assert.rejects(check(d, said, 'arm64'), new RegExp(`the arm64 image did not stop cleanly on docker stop -t 90: it exited with ${code}`));
      assert.equal(d.lines().at(-1), `rm -f -v ${ID}`);
    });
  }

  it('win: a container that never answered and whose log holds no "aim-helper entry:" line is said in one line: the image\'s entry did not start (Fix round 1, I1)', async () => {
    const said = [];
    const dead = fakeDocker(answers({ exec: new Error('no such container'), inspect: 'false\n', logs: '' }));
    await assert.rejects(check(dead, said), /container stopped before \/api\/health answered/);
    assert.ok(said.includes(ENTRY_DID_NOT_START), said.join('\n'));

    const started = [];
    const alive = fakeDocker(answers({ exec: new Error('no such container'), inspect: 'false\n', logs: 'aim-helper entry: +0.0 s: Windows waits 120000 ms\n' }));
    await assert.rejects(check(alive, started), /container stopped/);
    assert.ok(!started.some((l) => l.includes('entry did not start')), 'the entry did start');

    const linux = [];
    await assert.rejects(check(fakeDocker(answers({ exec: new Error('no such container'), inspect: 'false\n', logs: '' })), linux, 'arm64'), /container stopped/);
    assert.ok(!linux.some((l) => l.includes('entry did not start')), 'the arm64 image has no entry');
  });

  /** A docker whose `logs` honours `--tail N` (the last N lines) and gives the whole log without it, as the engine does. */
  const tailing = (text) => (args) => {
    const at = args.indexOf('--tail');
    return at < 0 ? text : text.split('\n').slice(-Number(args[at + 1]) - 1).join('\n');
  };
  const entryStart = ['aim-helper entry: +0.0 s: Windows waits 120000 ms for a service process (WaitToKillServiceTimeout) and 120000 ms for an application (WaitToKillAppTimeout) at a shutdown; this entry gives a stop 60000 ms', 'aim-helper entry: +0.0 s: the hidden window for the end-session messages is ready', 'aim-helper entry: +0.1 s: started C:\\node\\node.exe start.mjs (pid 4); a stop reaches it as the line "stop" on its stdin', 'aim-helper entry: +0.1 s: this entry shuts down at level 0x3FF (set after AIM was started, which keeps the default 0x280): Windows tells it of a shutdown before AIM'];
  const noisy = [...entryStart, ...Array.from({ length: 700 }, (_, i) => `web crash ${i}`)].join('\n');

  it('win: reads the entry\'s lines from the START of the log (no --tail): a log of 704 lines, longer than any tail the check reads, is not taken for an entry that did not start (Fix round 2, n1)', async () => {
    const said = [];
    const d = fakeDocker(answers({ exec: new Error('no such container'), inspect: 'false\n', logs: tailing(noisy) }));
    await assert.rejects(check(d, said), /container stopped/);
    assert.ok(!said.some((l) => l.includes('entry did not start')), said.join('\n'));
    assert.ok(d.lines().includes(`logs ${ID}`), 'the whole log is read (bounded by the runner\'s 64 MB buffer)');
  });

  it('win: a log that cannot be read whole says nothing about the entry (never a false "did not start")', async () => {
    const said = [];
    const d = fakeDocker(answers({ exec: new Error('no such container'), inspect: 'false\n', logs: (args) => (args.includes('--tail') ? '' : (() => { throw new Error('maxBuffer length exceeded'); })()) }));
    await assert.rejects(check(d, said), /container stopped/);
    assert.ok(!said.some((l) => l.includes('entry did not start')), said.join('\n'));
  });

  it('win: prints every "aim-helper entry:" line from the start of the log in full, apart from the summary, so S1-S4 are always in the console (Fix round 2)', async () => {
    const said = [];
    await check(fakeDocker(answers({ logs: tailing(`${noisy}\n${cleanWin}`) })), said);
    const printed = said.find((l) => l.startsWith('start check: the image\'s entry said (every "aim-helper entry:" line, from the start of the log):\n')) ?? '';
    for (const line of entryStart) assert.ok(printed.includes(line), `${line}\n${printed}`);
    assert.ok(printed.includes('AIM exited with 0'), 'its stop lines too');
    assert.ok(!printed.includes('web crash'), 'nothing else');
    const summary = said.findIndex((l) => l.startsWith("start check: the container's log"));
    assert.ok(said.indexOf(printed) < summary, 'before the summary');
    const linux = [];
    await check(fakeDocker(answers({ logs: tailing(noisy) })), linux, 'arm64');
    assert.ok(!linux.some((l) => l.includes("the image's entry said")), 'the arm64 image has no entry');
  });

  it('win: a docker run that fails because the image\'s entry cannot be found is said in its own line, the daemon quoted (Fix round 2, n2)', async () => {
    const daemon = 'docker: Error response from daemon: container 4d8e encountered an error during hcs::System::CreateProcess: failure in a Windows system call: The system cannot find the file specified. (0x2)';
    const missing = Object.assign(new Error('Command failed: docker run -d ...'), { stderr: `${daemon}\nRun 'docker run --help' for more information\n` });
    const said = [];
    await assert.rejects(check(fakeDocker(answers({ 'run -d': missing })), said), /Command failed/);
    assert.ok(said.includes(`start check: docker run could not start the image's entry (C:\\aim\\helper\\aim-helper.exe, its CMD): "${daemon}"`), said.join('\n'));

    const other = [];
    await assert.rejects(check(fakeDocker(answers({ 'run -d': Object.assign(new Error('Command failed: docker run'), { stderr: 'docker: Error response from daemon: out of memory\n' }) })), other, 'arm64'), /Command failed/);
    assert.ok(other.includes('start check: docker run failed: "docker: Error response from daemon: out of memory"'), other.join('\n'));
  });

  it('docker run is asked quietly, so its error carries the daemon\'s words', async () => {
    const d = fakeDocker(answers());
    await check(d, []);
    assert.equal(d.calls.find((c) => c.args[0] === 'run').opts.quiet, true);
  });

  it(`bounds the docker stop command at ${STOP_TIMEOUT_S} + 90 s, past docker's own -t ${STOP_TIMEOUT_S} (Fix round 2, n4)`, async () => {
    const d = fakeDocker(answers());
    await check(d, []);
    const stop = d.calls.find((c) => c.args[0] === 'stop');
    assert.deepEqual(stop.args.slice(0, 3), ['stop', '-t', String(STOP_TIMEOUT_S)]);
    assert.equal(stop.opts.timeoutMs, 180_000);
    assert.ok(stop.opts.timeoutMs > STOP_TIMEOUT_S * 1000 + 60_000, 'a minute and more for the terminate and the engine\'s answer after docker\'s own wait');
  });

  it('is not run for a check that failed (the container may be dead already, and a stop would only add a minute)', async () => {
    const d = fakeDocker(answers({ exec: new Error('refused') }));
    await assert.rejects(check(d, []), /did not answer/);
    assert.ok(!d.lines().some((l) => l.startsWith('stop ')));
  });
});

describe('small things of the final review', () => {
  const fakeClockOf = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms) => void (t += ms) };
  };

  it('the health command prints the status of a bodiless non-200 answer instead of throwing on `r.body.cancel()` (M10)', async () => {
    const [, , script] = healthCommand('arm64');
    const printed = [];
    const fakeProcess = { exitCode: undefined };
    // The script is `fetch(...).then(...)`: run it with a fetch that answers 304, which has no body at all.
    new Function('fetch', 'console', 'process', script)(() => Promise.resolve({ ok: false, status: 304, body: null }), { log: (l) => printed.push(l) }, fakeProcess);
    await nextTurn();
    assert.deepEqual(printed, ['HTTP 304']);
    assert.equal(fakeProcess.exitCode, 1);
  });

  it('a Windows docker\'s carriage return does not end up in the reason a failed poll prints', async () => {
    const d = fakeDocker({ 'run -d': `${ID}\n`, exec: Object.assign(new Error('Command failed'), { stdout: 'ECONNREFUSED\r\nsecond line\r\n' }), inspect: 'true', logs: '', rm: '', 'container inspect': new Error('none') });
    const failure = await startCheck({ platform: 'win', name: NAME, ref: 'r', version: '1.18.1', run: d.run, ...fakeClockOf(), log: () => undefined }).catch((e) => e);
    assert.match(failure.message, /last poll: ECONNREFUSED\)$/);
  });

  it('the running-state inspect of the wait is quiet like the others (a container that is gone is an answer, not an error to print)', async () => {
    const d = fakeDocker({ 'run -d': `${ID}\n`, exec: new Error('x'), inspect: 'false', logs: '', rm: '', 'container inspect': new Error('none') });
    await assert.rejects(startCheck({ platform: 'arm64', name: NAME, ref: 'r', version: '1.18.1', run: d.run, now: () => 0, sleep: async () => undefined, log: () => undefined }), /container stopped/);
    const inspect = d.calls.find((c) => c.args[0] === 'inspect');
    assert.equal(inspect.opts.quiet, true);
  });
});

describe('a failed push is tried once more before the release is called incomplete (m4)', () => {
  const input = { ...CASES.main, sha: SHA, target: TARGET, platform: 'arm64' };

  it('pushes once and does not wait when the first push works', async () => {
    const d = fakeDocker();
    const waits = [];
    await pushWithRetry({ ...input, run: d.run, sleep: async (ms) => void waits.push(ms) });
    assert.deepEqual(waits, []);
    assert.equal(d.lines().filter((l) => l.startsWith('push ')).length, 2);
  });

  it('waits and pushes everything again after one failure, says so in the log, and then succeeds', async () => {
    let pushes = 0;
    const d = fakeDocker({
      push: () => {
        pushes += 1;
        if (pushes === 1) throw new Error('received unexpected HTTP status: 503\nmore');
        return '';
      },
    });
    const waits = [];
    const said = [];
    await pushWithRetry({ ...input, run: d.run, log: (l) => said.push(l), sleep: async (ms) => void waits.push(ms) });
    assert.deepEqual(waits, [PUSH_RETRY_WAIT_MS]);
    assert.ok(said.some((l) => /^push failed \(received unexpected HTTP status: 503\); trying once more in 30 s$/.test(l)), said.join('\n'));
    assert.equal(pushes, 3, 'the failed push, then the two tags again');
  });

  it('a second failure is thrown as it is (the Jenkinsfile then says the release is incomplete), after exactly one retry', async () => {
    let pushes = 0;
    const d = fakeDocker({
      push: () => {
        pushes += 1;
        throw new Error(`denied ${pushes}`);
      },
    });
    await assert.rejects(pushWithRetry({ ...input, run: d.run, sleep: async () => undefined }), /denied 2/);
    assert.equal(pushes, 2);
  });

  it('the push command goes through it (the second attempt is the same code path as the first)', async () => {
    let pushes = 0;
    const d = fakeDocker({
      version: 'linux/arm64\n',
      'image inspect': 'linux/arm64\n',
      push: () => {
        pushes += 1;
        if (pushes === 1) throw new Error('refused');
        return '';
      },
    });
    const env = { BRANCH_NAME: 'sprint-18/windows', VERSION: '1.18.0', SHA, COMMIT, TARGET };
    const code = await runCommand(['push', 'arm64'], env, { log: () => undefined, run: d.run, sleep: async () => undefined });
    assert.equal(code, 0);
    assert.equal(pushes, 2);
  });
});
