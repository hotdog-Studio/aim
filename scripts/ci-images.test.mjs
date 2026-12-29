// Tests for scripts/ci-images.mjs, the Jenkins agent's side of a release (the arm64 image: the Windows container image is gone): the tag sets against ci-release.mjs's
// own plan, the engine check, the build arguments, the start check's wait and its cleanup by container id, push and clean. Every docker call goes through a recorded
// fake; nothing here needs docker. `corepack pnpm test:scripts` runs it.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { APPIMAGE_ARCHES as NAMED_ARCHES } from './appimage-names.mjs';
import { plan } from './ci-release.mjs';
import {
  APPIMAGE_ARCHES,
  PLATFORMS,
  buildArgs,
  checkEngine,
  containerName,
  containerPattern,
  appImagesMode,
  checkImagePlatform,
  cleanImages,
  desktopAppMode,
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

const SHA = 'abcdef12';
const COMMIT = 'a'.repeat(40);
const TARGET = 'registry.example/hotdogstudio/aim';
const ID = 'f'.repeat(64);
const NAME = `aim-ci-arm64-${SHA}`;
/** What a container that stopped cleanly answers (the start check requires a clean stop): exit 0 and the supervisor's own lines. */
const CLEAN_STOP = { 'inspect --format {{.State.ExitCode}}': '0\n', logs: 'SIGTERM received; shutting down\n' };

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
  for (const [platform, suffix] of [['arm64', 'arm64']]) {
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
    const shaTag = /^[0-9a-f]{8}-arm64$/;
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
      assert.throws(() => imageTags({ branch, version: '1.18.1', platform: 'arm64' }), /only those release|sprint/);
    }
  });

  it('knows one platform and no other (the Windows container image is gone)', () => {
    assert.deepEqual(Object.keys(PLATFORMS), ['arm64']);
    for (const gone of ['win', 'amd64']) assert.throws(() => imageTags({ ...CASES.main, platform: gone }), new RegExp(`unknown platform '${gone}' \\(arm64\\)`));
  });

  it('names the local image per platform and the registry references the clean removes', () => {
    assert.equal(localRef('arm64', SHA), `aim-ci-arm64:${SHA}`);
    assert.deepEqual(imageRefs({ ...CASES.main, sha: SHA, target: TARGET, platform: 'arm64' }), [
      `aim-ci-arm64:${SHA}`,
      `${TARGET}:1.18.1-arm64`,
      `${TARGET}:latest-arm64`,
    ]);
  });
});

describe('the engine check', () => {
  it('passes for the engine the platform needs, asked in one call', () => {
    const arm = fakeDocker({ version: 'linux/arm64\n' });
    assert.equal(checkEngine({ platform: 'arm64', run: arm.run }), 'linux/arm64');
    assert.deepEqual(arm.lines(), ['version --format {{.Server.Os}}/{{.Server.Arch}}']);
  });

  it('fails on an amd64 engine where arm64 images are made (an image of the wrong architecture is never pushed under -arm64)', () => {
    assert.throws(() => checkEngine({ platform: 'arm64', run: fakeDocker({ version: 'linux/amd64' }).run }), /needs a linux\/arm64 Docker engine, but docker answers 'linux\/amd64'/);
  });

  it('fails with the reason when docker does not answer at all', () => {
    assert.throws(() => checkEngine({ platform: 'arm64', run: fakeDocker({ version: new Error('connect ENOENT') }).run }), /does not answer.*connect ENOENT.*a minute or two/s);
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
    assert.equal(args[args.indexOf('org.opencontainers.image.licenses=MIT') - 1], '--label', "the image names AIM's own licence; the notices name the rest");
    assert.equal(args[args.indexOf('-t') + 1], `aim-ci-arm64:${SHA}`);
    assert.ok(!args.some((a) => a.startsWith('BASE=')), 'no base argument');
  });

  it('the start check command has no double quote (one argument for docker exec) and asks /api/health inside the container', () => {
    for (const platform of Object.keys(PLATFORMS)) {
      const [exe, flag, script] = healthCommand(platform);
      assert.equal(exe, 'node');
      assert.equal(flag, '-e');
      assert.ok(!script.includes('"'));
      assert.match(script, /127\.0\.0\.1:8000\/api\/health/);
    }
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
    assert.throws(() => checkImagePlatform({ platform: 'arm64', ref: 'r', run: fakeDocker({ 'image inspect': 'linux/amd64' }).run }), /is linux\/amd64, not linux\/arm64: it is not pushed/);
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

  it('fails at once when the container stopped, and removes it', async () => {
    const d = fakeDocker(base({ exec: new Error('no such container'), inspect: 'false\n' }));
    const c = clock();
    await assert.rejects(startCheck({ platform: 'arm64', name: NAME, ref: 'r', version: '1.18.1', run: d.run, ...c, log: () => undefined }), /container stopped before \/api\/health answered/);
    assert.equal(c.now(), 0, 'no waiting after the container is gone');
    assert.equal(d.lines().at(-1), `rm -f -v ${ID}`);
  });

  it('fails when health reports another version than the build, and removes the container', async () => {
    const d = fakeDocker(base({ exec: JSON.stringify({ status: 'ok', version: '1.18.0' }) }));
    await assert.rejects(startCheck({ platform: 'arm64', name: NAME, ref: 'r', version: '1.18.1', run: d.run, ...clock(), log: () => undefined }), /reports version '1\.18\.0' at \/api\/health, not 1\.18\.1/);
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
    pushImages({ ...CASES.sprint, sha: SHA, target: TARGET, platform: 'arm64', run: d.run });
    assert.ok(!d.lines().some((l) => l.includes('latest')));
    assert.equal(d.lines().filter((l) => l.startsWith('push ')).length, 1);
  });

  it('stops at the first failed push', () => {
    const d = fakeDocker({ push: new Error('denied') });
    assert.throws(() => pushImages({ ...input, platform: 'arm64', run: d.run }), /denied/);
    assert.equal(d.lines().filter((l) => l.startsWith('push ')).length, 1);
  });

  it('cleans the check container FIRST (by name, with its volumes), then the images by exact name, and never prunes', () => {
    const d = fakeDocker({ 'container inspect': 'abc', 'image inspect': 'sha256:1' });
    const said = [];
    assert.deepEqual(cleanImages({ ...input, platform: 'arm64', run: d.run, log: (l) => said.push(l) }), []);
    assert.deepEqual(d.lines(), [
      `container inspect --format {{.Id}} aim-ci-arm64-${SHA}`,
      `rm -f -v aim-ci-arm64-${SHA}`,
      `image inspect --format {{.Id}} aim-ci-arm64:${SHA}`,
      `image rm aim-ci-arm64:${SHA}`,
      `image inspect --format {{.Id}} ${TARGET}:1.18.1-arm64`,
      `image rm ${TARGET}:1.18.1-arm64`,
      `image inspect --format {{.Id}} ${TARGET}:latest-arm64`,
      `image rm ${TARGET}:latest-arm64`,
    ]);
    assert.ok(d.lines().findIndex((l) => l.startsWith('rm -f -v')) < d.lines().findIndex((l) => l.startsWith('image rm')), 'container before image');
    assert.ok(!d.lines().some((l) => /prune/.test(l)));
    assert.ok(said.includes(`removed container aim-ci-arm64-${SHA}`));
  });

  it('tells "not here" from "could not be removed (in use)": a missing image is quiet, a failed removal is a WARNING and is returned', () => {
    const d = fakeDocker({
      'container inspect': new Error('No such container'),
      'image inspect': (args) => {
        if (args.at(-1).endsWith(':latest-arm64')) throw new Error('No such image');
        return 'sha256:1';
      },
      [`image rm ${TARGET}:1.18.1-arm64`]: new Error('conflict: unable to remove repository reference (must force) - container abc is using its referenced image'),
    });
    const said = [];
    const stuck = cleanImages({ ...input, platform: 'arm64', run: d.run, log: (l) => said.push(l) });
    assert.deepEqual(stuck, [`${TARGET}:1.18.1-arm64`]);
    assert.ok(said.includes(`container aim-ci-arm64-${SHA} is not here`));
    assert.ok(said.includes(`${TARGET}:latest-arm64 is not here`));
    assert.ok(said.some((l) => l.startsWith(`WARNING ${TARGET}:1.18.1-arm64 was not removed (in use`) && l.includes('container abc is using')));
  });

  it('a build of a branch that does not release (a branch build that asked for the platform images) removes its check container and its LOCAL image, and never throws for the tags it does not have', () => {
    const d = fakeDocker({ 'container inspect': 'abc', 'image inspect': 'sha256:1' });
    const said = [];
    assert.deepEqual(cleanImages({ branch: 'feature/x', version: '1.18.1', sha: SHA, target: TARGET, platform: 'arm64', run: d.run, log: (l) => said.push(l) }), []);
    assert.deepEqual(d.lines(), [
      `container inspect --format {{.Id}} aim-ci-arm64-${SHA}`,
      `rm -f -v aim-ci-arm64-${SHA}`,
      `image inspect --format {{.Id}} aim-ci-arm64:${SHA}`,
      `image rm aim-ci-arm64:${SHA}`,
    ]);
    assert.ok(said.includes(`removed aim-ci-arm64:${SHA}`));
  });
});

describe('the check container\'s name and the leftover sweep', () => {
  it('is aim-ci-<suffix>-<sha8>, only for 8 hex characters', () => {
    assert.equal(containerName('arm64', SHA), 'aim-ci-arm64-abcdef12');
    assert.throws(() => containerName('arm64', 'abc'), /not the 8 hex/);
    assert.throws(() => containerName('arm64', 'ABCDEF12'), /not the 8 hex/);
  });

  it('the pattern matches only the names this pipeline makes, per platform', () => {
    const arm = containerPattern('arm64');
    assert.ok(arm.test('aim-ci-arm64-abcdef12'));
    for (const other of ['aim-ci-amd64-abcdef12', 'aim-ci-arm64-abcdef1', 'aim-ci-arm64-abcdef123', 'my-aim-ci-arm64-abcdef12', 'aim-e2e-1', 'aim-ci-arm64-abcdefgh', 'aim-ci-arm64-abcdef12-x']) {
      assert.ok(!arm.test(other), other);
    }
  });

  it('sweeps by listing with the platform prefix and removing only exact matches, each with its volumes', () => {
    const d = fakeDocker({
      ps: 'aim-ci-arm64-0123abcd\r\naim-ci-arm64-notmine\r\naim-ci-arm64-xx\r\nunrelated\r\naim-ci-amd64-0123abcd\r\n',
      'container inspect': 'id',
    });
    const said = [];
    sweepLeftovers({ platform: 'arm64', run: d.run, log: (l) => said.push(l) });
    assert.equal(d.lines()[0], 'ps -a --filter name=aim-ci-arm64- --format {{.Names}}');
    assert.deepEqual(d.lines().slice(1), ['container inspect --format {{.Id}} aim-ci-arm64-0123abcd', 'rm -f -v aim-ci-arm64-0123abcd']);
    assert.ok(said.includes('removed container aim-ci-arm64-0123abcd'));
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
      startCheck({ platform: 'arm64', name: NAME, ref: 'r', version: '1.18.1', run: d.run, now: () => 0, sleep: async () => undefined, log: () => undefined, prove: async () => ['ffmpeg: the worker did not find it'] }),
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
    assert.equal(await runCommand(['frobnicate', 'arm64'], env, { log: (l) => usage.push(l), run: fakeDocker().run }), 2);
    assert.match(usage[0], /\(mode and gate take no platform\)$/, 'the usage line names every command that takes no platform');
    assert.ok(!/\bbase\b|\bchosen\b/.test(usage[0]), 'the Windows image\'s base commands are gone');
    assert.equal(await runCommand(['push', 'arm64'], { ...env, TARGET: '' }, { log, run: fakeDocker().run }), 2);
    assert.equal(await runCommand(['engine', 'arm64'], env, { log, run: fakeDocker({ version: 'linux/amd64' }).run }), 1);
    assert.equal(await runCommand(['engine', 'amd64'], env, { log, run: fakeDocker().run }), 1);
    assert.equal(await runCommand(['engine', 'win'], env, { log, run: fakeDocker({ version: 'windows/amd64' }).run }), 1, 'the Windows engine is no platform any more');
    assert.equal(await runCommand(['engine', 'arm64'], env, { log, run: fakeDocker({ version: 'linux/arm64' }).run }), 0);
  });

  it('build arm64 builds, then checks the image platform; the Windows image\'s build and its base commands are gone', async () => {
    const arm = fakeDocker({ 'image inspect': 'linux/arm64' });
    assert.equal(await runCommand(['build', 'arm64'], env, { log: () => undefined, run: arm.run }), 0);
    assert.equal(arm.lines()[0].split(' ')[0], 'build');
    assert.equal(arm.lines()[1].split(' ')[0], 'image');
    for (const gone of [['build', 'win'], ['base', 'win'], ['chosen']]) {
      const refused = fakeDocker();
      assert.notEqual(await runCommand(gone, env, { log: () => undefined, run: refused.run }), 0, gone.join(' '));
      assert.deepEqual(refused.lines(), [], `docker is not asked for ${gone.join(' ')}`);
    }
  });

  it('push checks the image platform before it pushes anything', async () => {
    const d = fakeDocker({ 'image inspect': 'linux/amd64' });
    assert.equal(await runCommand(['push', 'arm64'], env, { log: () => undefined, run: d.run }), 1);
    assert.ok(!d.lines().some((l) => l.startsWith('push ')));
  });

  it('tags prints the tags; stamp is no command of this script any more (ci-desktop.mjs stamps), and writes nothing', async () => {
    const out = [];
    assert.equal(await runCommand(['tags', 'arm64'], env, { log: (l) => out.push(l), run: fakeDocker().run }), 0);
    assert.deepEqual(out, ['1.18.1-arm64', 'latest-arm64']);
    let written;
    const deps = { log: () => undefined, packageFile: 'p.json', readFile: () => '{\n  "version": "1.18.0"\n}\n', writeFile: (f, t) => (written = [f, t]) };
    assert.equal(await runCommand(['stamp'], { VERSION: '1.18.4' }, deps), 2);
    assert.equal(written, undefined);
  });

  it('a branch that does not release gets no tags, no push and no clean list', async () => {
    const d = fakeDocker({ 'image inspect': 'linux/arm64' });
    assert.equal(await runCommand(['push', 'arm64'], { ...env, BRANCH_NAME: 'feature/x' }, { log: () => undefined, run: d.run, sleep: async () => undefined }), 1);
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
    const code = await runCommand(['check', 'arm64'], env, { log: (l) => said.push(l), run: d.run, now: () => 0, sleep: async () => undefined, prove: async () => ['sharp: does not load in the container (x)'] });
    assert.equal(code, 1);
    assert.ok(said.some((l) => /ci-images: check arm64 failed: the image does not hold what it is meant to ship:\n- sharp/.test(l)));
    assert.equal(d.lines().at(-1), `rm -f -v ${ID}`);
  });

  it('sweep needs only SHA-less input and removes only this platform\'s matching names', async () => {
    const d = fakeDocker({ ps: 'aim-ci-arm64-0123abcd\n', 'container inspect': 'id' });
    assert.equal(await runCommand(['sweep', 'arm64'], { SHA }, { log: () => undefined, run: d.run }), 0);
    assert.ok(d.lines().includes('rm -f -v aim-ci-arm64-0123abcd'));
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

describe('the Release stage\'s gate (no tag unless the platform image was built, unless the switch is off)', () => {
  it('lets the tag through when the image was built and started', () => {
    assert.deepEqual(releaseGate({ mode: 'on', done: ['arm64'] }), { ok: true });
  });

  it('refuses when the image is missing, and the message names it', () => {
    const missing = releaseGate({ mode: 'on', done: [] });
    assert.equal(missing.ok, false);
    assert.match(missing.message, /the linux\/arm64 \(:<version>-arm64\) image was not built and started for this release \(AIM_PLATFORM_IMAGES is on\): not tagging, no version is consumed/);
    assert.ok(!/win/i.test(missing.message), 'no Windows image is asked for');
  });

  it('requires arm64 alone: an image the gate has never heard of does not stand in for it, and one it has never heard of is not asked for', () => {
    assert.equal(releaseGate({ mode: 'on', done: ['win'] }).ok, false);
    assert.deepEqual(releaseGate({ mode: 'on', done: ['arm64', 'win'] }), { ok: true });
  });

  it('with AIM_PLATFORM_IMAGES=off it never refuses, whatever was built', () => {
    for (const done of [[], ['arm64']]) assert.deepEqual(releaseGate({ mode: 'off', done }), { ok: true });
  });

  it('the gate command exits 1 with that message (nothing else runs after it), 0 with the image or the switch off, 1 for an invalid switch', async () => {
    const said = [];
    const log = (l) => said.push(l);
    const run = fakeDocker().run;
    assert.equal(await runCommand(['gate'], {}, { log, run, gateMode: 'on', doneValue: '' }), 1);
    assert.match(said.at(-1), /ci-images: gate failed: the linux\/arm64 \(:<version>-arm64\) image was not built/);
    assert.equal(await runCommand(['gate'], {}, { log, run, gateMode: 'on', doneValue: 'arm64' }), 0);
    assert.equal(await runCommand(['gate'], {}, { log, run, gateMode: 'off', doneValue: '' }), 0);
    assert.equal(await runCommand(['gate'], {}, { log, run, gateMode: undefined, doneValue: '' }), 1, 'unset is on, and nothing was built');
    assert.equal(await runCommand(['gate'], {}, { log, run, gateMode: 'maybe', doneValue: 'arm64' }), 1);
    assert.match(said.at(-1), /AIM_PLATFORM_IMAGES is 'maybe'/);
  });
});

describe('the check container runs the image as shipped, with the login ON (the probe signs in)', () => {
  const healthy = JSON.stringify({ status: 'ok', version: '1.18.1' });

  it('docker run carries no -e at all: no AIM_AUTH, no AIM_USERNAME, no AIM_PUBLIC_URL (an earlier run had AIM_AUTH=off, which hid a broken sign-in)', async () => {
    for (const [platform, flags] of [['arm64', []]]) {
      const d = fakeDocker({ 'run -d': `${ID}\n`, exec: healthy, inspect: 'true', ...CLEAN_STOP, rm: '', 'container inspect': new Error('none') });
      await startCheck({ platform, name: NAME, ref: 'r', version: '1.18.1', run: d.run, now: () => 0, sleep: async () => undefined, log: () => undefined });
      const run = d.calls.find((c) => c.args[0] === 'run').args;
      assert.deepEqual(run, ['run', '-d', '--name', NAME, ...flags, 'r']);
    }
  });
});

describe('what the check prints when the container does not come up (the first run of the check printed nothing)', () => {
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
    const [, , script] = healthCommand('arm64');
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
    await assert.rejects(startCheck({ platform: 'arm64', name: NAME, ref: 'r', version: '1.18.1', run: d.run, ...clock(), log: (l) => said.push(l) }), /did not answer/);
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
    await assert.rejects(startCheck({ platform: 'arm64', name: NAME, ref: 'r', version: '1.18.1', run: d.run, ...clock(), log: (l) => said.push(l) }), /did not answer/);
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
    cleanImages({ ...CASES.main, sha: SHA, target: TARGET, platform: 'arm64', run: d.run, log: () => undefined });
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

describe('the last look before the tag (`ready`)', () => {
  const env = { BRANCH_NAME: 'main', VERSION: '1.18.1', SHA, COMMIT, TARGET };

  it('passes when docker answers as the platform and the image this build made is here, and says what the registry answered', async () => {
    for (const [platform, engine] of [['arm64', 'linux/arm64']]) {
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
    assert.equal(await runCommand(['ready', 'arm64'], env, { log: (l) => wrong.push(l), run: fakeDocker({ version: 'linux/amd64\n' }).run, ping: async () => 'HTTP 200' }), 1);
    assert.match(wrong.join('\n'), /needs a linux\/arm64 Docker engine/);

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

describe('the start check ends with the stop the image will get, and requires it to be clean', () => {
  const clock = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms) => void (t += ms) };
  };
  const healthy = JSON.stringify({ status: 'ok', version: '1.18.1' });
  const stopLines = ['SIGTERM received; shutting down', 'POST /shutdown received; shutting down'].join('\n');
  const answers = (extra = {}) => ({ 'run -d': `${ID}\n`, exec: healthy, inspect: '0\n', logs: `aim v1.18.1 starting\n${stopLines}\n`, rm: '', stop: `${ID}\n`, 'container inspect': new Error('none'), ...extra });
  const check = (d, said) => startCheck({ platform: 'arm64', name: NAME, ref: 'r', version: '1.18.1', run: d.run, ...clock(), log: (l) => said.push(l) });

  it('the stop timeout is what users are told, 90 s: over the supervisor\'s 38 s kill delay, with room for the engine\'s own answer', () => {
    assert.equal(STOP_TIMEOUT_S, 90);
  });

  it('tells the stop in time order across stdout and stderr: docker gives each stream apart, so the lines are sorted by docker\'s timestamps', async () => {
    // What `docker logs --timestamps` hands over with both streams joined: all of stdout first (the worker), then all of stderr (the supervisor).
    const logs = [
      '2026-11-17T10:00:02.100000000Z POST /shutdown received; shutting down',
      '2026-11-17T10:00:01.000000000Z start: stop: SIGTERM arrived; asking the worker to stop',
      '2026-11-17T10:00:02.000000000Z start: stop: waiting for the worker (POST /shutdown)',
      '2026-11-17T10:00:03.000000000Z start: stopped, exit 0',
    ].join('\n');
    const d = fakeDocker(answers({ logs }));
    const said = [];
    await check(d, said);
    const story = said.find((l) => l.startsWith('start check: the stop, as the container told it (by docker\'s timestamps):')) ?? '';
    const at = (piece) => story.indexOf(piece);
    assert.ok(at('SIGTERM arrived') > 0 && at('SIGTERM arrived') < at('waiting for the worker') && at('waiting for the worker') < at('POST /shutdown received') && at('POST /shutdown received') < at('start: stopped'), story);
    assert.ok(story.includes('2026-11-17T10:00:02.100000000Z POST /shutdown received'), 'each line keeps its timestamp');
  });

  it('stops the passed container with a 90 s grace BEFORE it removes it; exit 0 passes, and the stop is told as the container told it', async () => {
    const d = fakeDocker(answers());
    const said = [];
    await check(d, said);
    const lines = d.lines();
    assert.ok(lines.indexOf(`stop -t 90 ${ID}`) > 0 && lines.indexOf(`stop -t 90 ${ID}`) < lines.indexOf(`rm -f -v ${ID}`), lines.join('\n'));
    assert.ok(lines.includes(`logs --timestamps --tail 40 ${ID}`), 'the last 40 lines are read for the verdict');
    assert.equal(lines.at(-1), `rm -f -v ${ID}`);
    assert.ok(said.some((l) => /^start check: docker stop -t 90 took 0 s: the container exited with 0: a clean stop$/.test(l)), said.join('\n'));
    const story = said.find((l) => l.startsWith("start check: the stop, as the container told it (by docker's timestamps):")) ?? '';
    for (const line of stopLines.split('\n')) assert.ok(story.includes(line), `${line}\n${story}`);
    assert.ok(!story.includes('aim v1.18.1 starting'), 'only the stop\'s own lines');
  });

  it('exit 0 is the clean stop (the Linux supervisor exits 0 only when every child stopped cleanly after the signal, and says no last line: it has no job to let go)', async () => {
    const d = fakeDocker(answers({ logs: 'SIGTERM received; shutting down\n' }));
    const said = [];
    await check(d, said);
    assert.ok(said.some((l) => /^start check: docker stop -t 90 took 0 s: the container exited with 0: a clean stop$/.test(l)), said.join('\n'));
    assert.ok(said.some((l) => l.includes('SIGTERM received; shutting down')), 'the worker\'s line is part of the story');
  });

  for (const [code, why] of [['137', 'killed after the grace'], ['1', 'a child that did not stop cleanly'], ['3221225786', 'a hard end with no line']]) {
    it(`exit ${code} (${why}) FAILS the check, with the container's last 40 lines, and the container is still removed`, async () => {
      const d = fakeDocker(answers({ inspect: `${code}\n`, logs: 'aim v1.18.4 starting\n' }));
      const said = [];
      await assert.rejects(check(d, said), new RegExp(`the arm64 image did not stop cleanly on docker stop -t 90: it exited with ${code}`));
      assert.ok(said.some((l) => l.startsWith("start check: the container's last 40 lines, by docker's timestamps (the stop failed):\n")), said.join('\n'));
      assert.equal(d.lines().at(-1), `rm -f -v ${ID}`);
    });
  }

  it('a docker stop that fails or times out FAILS the check, and the container is still removed', async () => {
    const d = fakeDocker(answers({ stop: new Error('timed out') }));
    const said = [];
    await assert.rejects(check(d, said), /the arm64 image did not stop cleanly on docker stop -t 90: docker stop -t 90 failed or took too long/);
    assert.equal(d.lines().at(-1), `rm -f -v ${ID}`);
  });

  it('a container that never answered says nothing of an image entry (the Windows image\'s entry is gone): the failure is the one line of the wait', async () => {
    const said = [];
    const dead = fakeDocker(answers({ exec: new Error('no such container'), inspect: 'false\n', logs: '' }));
    await assert.rejects(check(dead, said), /container stopped before \/api\/health answered/);
    assert.ok(!said.some((l) => /entry/i.test(l)), said.join('\n'));
  });

  it('a docker run that fails is said in one line with the daemon\'s words', async () => {
    const other = [];
    await assert.rejects(check(fakeDocker(answers({ 'run -d': Object.assign(new Error('Command failed: docker run'), { stderr: 'docker: Error response from daemon: out of memory\n' }) })), other), /Command failed/);
    assert.ok(other.includes('start check: docker run failed: "docker: Error response from daemon: out of memory"'), other.join('\n'));
  });

  it('docker run is asked quietly, so its error carries the daemon\'s words', async () => {
    const d = fakeDocker(answers());
    await check(d, []);
    assert.equal(d.calls.find((c) => c.args[0] === 'run').opts.quiet, true);
  });

  it(`bounds the docker stop command at ${STOP_TIMEOUT_S} + 90 s, past docker's own -t ${STOP_TIMEOUT_S}`, async () => {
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

describe('small cases of the health command and the start check', () => {
  const fakeClockOf = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms) => void (t += ms) };
  };

  it('the health command prints the status of a bodiless non-200 answer instead of throwing on `r.body.cancel()`', async () => {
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
    const failure = await startCheck({ platform: 'arm64', name: NAME, ref: 'r', version: '1.18.1', run: d.run, ...fakeClockOf(), log: () => undefined }).catch((e) => e);
    assert.match(failure.message, /last poll: ECONNREFUSED\)$/);
  });

  it('the running-state inspect of the wait is quiet like the others (a container that is gone is an answer, not an error to print)', async () => {
    const d = fakeDocker({ 'run -d': `${ID}\n`, exec: new Error('x'), inspect: 'false', logs: '', rm: '', 'container inspect': new Error('none') });
    await assert.rejects(startCheck({ platform: 'arm64', name: NAME, ref: 'r', version: '1.18.1', run: d.run, now: () => 0, sleep: async () => undefined, log: () => undefined }), /container stopped/);
    const inspect = d.calls.find((c) => c.args[0] === 'inspect');
    assert.equal(inspect.opts.quiet, true);
  });
});

describe('a failed push is tried once more before the release is called incomplete', () => {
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

describe('the Release stage\'s gate for the Windows app (no tag unless the lane delivered the installer and the zip)', () => {
  const on = { mode: 'on', done: false };

  it('refuses when the app is asked for and was not delivered, and the message names it and says no version is consumed', () => {
    const verdict = releaseGate({ mode: 'on', done: ['arm64'], desktop: on });
    assert.equal(verdict.ok, false);
    assert.match(verdict.message, /the Windows app \(the installer and the zip, from the windows-desktop lane\) was not delivered for this release.*not tagging, no version is consumed/);
    assert.ok(!/arm64/.test(verdict.message), 'the image was built: only the app is named');
  });

  it('lets the tag through once the lane delivered, and when no app is asked for (a build with no platform work)', () => {
    assert.deepEqual(releaseGate({ mode: 'on', done: ['arm64'], desktop: { mode: 'on', done: true } }), { ok: true });
    assert.deepEqual(releaseGate({ mode: 'off', done: [], desktop: { mode: 'off', done: false } }), { ok: true });
    assert.deepEqual(releaseGate({ mode: 'on', done: ['arm64'] }), { ok: true }, 'a caller that does not pass the app asks nothing of it');
  });

  it('names both when both are missing, and each alone when only it is', () => {
    const both = releaseGate({ mode: 'on', done: [], desktop: on });
    assert.match(both.message, /linux\/arm64 .* image was not built.*Windows app .* was not delivered/);
    assert.doesNotMatch(releaseGate({ mode: 'on', done: [], desktop: { mode: 'on', done: true } }).message, /Windows app/);
  });

  it('is asked for by DESKTOP_APP, unset or off meaning no, and anything else refused', () => {
    assert.equal(desktopAppMode(undefined), 'off');
    assert.equal(desktopAppMode(''), 'off');
    assert.equal(desktopAppMode('off'), 'off');
    assert.equal(desktopAppMode('on'), 'on');
    for (const v of ['ON', 'yes', '1', ' on']) assert.throws(() => desktopAppMode(v), /DESKTOP_APP is '.*': it must be unset, 'on'/);
  });

  it('the gate command exits 1 when the app is on and not done, 0 when done, 0 when off, 1 for an invalid switch; the image rule is as it was', async () => {
    const said = [];
    const log = (l) => said.push(l);
    const run = fakeDocker().run;
    const gate = (extra) => runCommand(['gate'], {}, { log, run, gateMode: 'on', doneValue: 'arm64', ...extra });
    assert.equal(await gate({ desktopMode: 'on', desktopDone: '' }), 1);
    assert.match(said.at(-1), /ci-images: gate failed: the Windows app/);
    assert.equal(await gate({ desktopMode: 'on', desktopDone: 'no' }), 1, 'only yes counts');
    assert.equal(await gate({ desktopMode: 'on', desktopDone: 'yes' }), 0);
    assert.match(said.at(-1), /the Windows app: delivered and checked, nothing stops the tag/);
    assert.equal(await gate({ desktopMode: 'off', desktopDone: '' }), 0);
    assert.equal(await gate({ desktopMode: undefined, desktopDone: undefined }), 0, 'unset: no app is asked for');
    assert.equal(await gate({ desktopMode: 'maybe' }), 1);
    assert.match(said.at(-1), /DESKTOP_APP is 'maybe'/);
    assert.equal(await runCommand(['gate'], {}, { log, run, gateMode: 'on', doneValue: '', desktopMode: 'on', desktopDone: 'yes' }), 1, 'the app does not stand in for the image');
  });
});

describe('the Release stage\'s gate for the Linux AppImages (no tag unless both lanes delivered theirs)', () => {
  const on = (done) => ({ mode: 'on', done });

  it('lets the tag through with both AppImages delivered, in either order, and refuses with one or none, naming what is missing', () => {
    assert.deepEqual(releaseGate({ mode: 'on', done: ['arm64'], appImages: on(['x64', 'arm64']) }), { ok: true });
    assert.deepEqual(releaseGate({ mode: 'on', done: ['arm64'], appImages: on(['arm64', 'x64']) }), { ok: true });
    const none = releaseGate({ mode: 'on', done: ['arm64'], appImages: on([]) });
    assert.equal(none.ok, false);
    assert.equal(none.message, 'the Linux AppImages (x64 and arm64, from their two lanes) were not both delivered for this release (APPIMAGES is on; missing: x64 and arm64): not tagging, no version is consumed');
    assert.match(releaseGate({ mode: 'on', done: ['arm64'], appImages: on(['x64']) }).message, /missing: arm64\): not tagging/);
    assert.match(releaseGate({ mode: 'on', done: ['arm64'], appImages: on(['arm64']) }).message, /missing: x64\): not tagging/);
  });

  it('asks nothing when it is off (a build with no platform work), or from a caller that does not pass it, whatever was delivered', () => {
    for (const done of [[], ['x64'], ['x64', 'arm64']]) assert.deepEqual(releaseGate({ mode: 'off', done: [], appImages: { mode: 'off', done } }), { ok: true });
    assert.deepEqual(releaseGate({ mode: 'on', done: ['arm64'] }), { ok: true });
  });

  it('a caller that passes the AppImages\' list of what was delivered but no mode gets the default mode, off: nothing is asked, whatever the list holds', () => {
    for (const done of [[], ['x64'], ['x64', 'arm64']]) assert.deepEqual(releaseGate({ mode: 'on', done: ['arm64'], appImages: { done } }), { ok: true });
  });

  it('asks for the architectures the AppImage names are made for: the gate keeps no list of its own that could drift (this file may import only node modules and the release rules, so the list is copied and pinned here)', () => {
    assert.deepEqual(APPIMAGE_ARCHES, NAMED_ARCHES);
  });

  it('a caller that passes the AppImages\' mode but no list of what was delivered gets the same answer as an empty list, not a throw', () => {
    const missing = releaseGate({ mode: 'on', done: ['arm64'], appImages: { mode: 'on' } });
    assert.equal(missing.ok, false);
    assert.match(missing.message, /missing: x64 and arm64\): not tagging/);
    assert.deepEqual(releaseGate({ mode: 'on', done: ['arm64'], appImages: { mode: 'off' } }), { ok: true });
    assert.deepEqual(releaseGate({ mode: 'on', done: ['arm64'], appImages: {} }), { ok: true });
  });

  it('an architecture the gate has never heard of does not stand in for one it asks for, and one it has never heard of is not asked for', () => {
    assert.equal(releaseGate({ mode: 'on', done: ['arm64'], appImages: on(['x64', 'ia32']) }).ok, false);
    assert.deepEqual(releaseGate({ mode: 'on', done: ['arm64'], appImages: on(['x64', 'arm64', 'ia32']) }), { ok: true });
  });

  it('the AppImages\' text names neither the image nor the Windows app, and theirs is not named by the others\' refusals', () => {
    const only = releaseGate({ mode: 'on', done: ['arm64'], desktop: { mode: 'on', done: true }, appImages: on(['x64']) });
    assert.doesNotMatch(only.message, /Windows app|linux\/arm64 \(/);
    assert.doesNotMatch(releaseGate({ mode: 'on', done: [], desktop: { mode: 'on', done: false }, appImages: on(['x64', 'arm64']) }).message, /AppImages/);
  });

  it('joins the refusals with the image\'s and the Windows app\'s, in that order, when all three are missing', () => {
    const all = releaseGate({ mode: 'on', done: [], desktop: { mode: 'on', done: false }, appImages: on([]) });
    assert.equal(all.ok, false);
    const parts = all.message.split('; ');
    assert.equal(parts.length, 4, 'three refusals, the AppImages\' own text holding one "; "');
    assert.match(all.message, /linux\/arm64 .* image was not built.*Windows app .* was not delivered.*Linux AppImages .* were not both delivered/);
  });

  it('is asked for by APPIMAGES, unset, empty or off meaning no, and anything else refused', () => {
    assert.equal(appImagesMode(undefined), 'off');
    assert.equal(appImagesMode(''), 'off');
    assert.equal(appImagesMode('off'), 'off');
    assert.equal(appImagesMode('on'), 'on');
    for (const v of ['ON', 'yes', '1', ' on', 'x64']) assert.throws(() => appImagesMode(v), new RegExp(`APPIMAGES is '${v}': it must be unset, 'on' \\(both AppImages required\\) or 'off'`));
  });

  it('the gate command reads APPIMAGES and APPIMAGES_DONE: exit 1 with one arch or none, 0 with both, 0 when off, 1 for an invalid switch; the image and app rules are as they were', async () => {
    const said = [];
    const log = (l) => said.push(l);
    const run = fakeDocker().run;
    const gate = (extra) => runCommand(['gate'], {}, { log, run, gateMode: 'on', doneValue: 'arm64', desktopMode: 'on', desktopDone: 'yes', ...extra });
    assert.equal(await gate({ appImagesMode: 'on', appImagesDone: '' }), 1);
    assert.match(said.at(-1), /ci-images: gate failed: the Linux AppImages \(x64 and arm64, from their two lanes\) were not both delivered .*missing: x64 and arm64/);
    assert.equal(await gate({ appImagesMode: 'on', appImagesDone: 'x64' }), 1);
    assert.match(said.at(-1), /missing: arm64\)/);
    assert.equal(await gate({ appImagesMode: 'on', appImagesDone: 'arm64' }), 1);
    assert.match(said.at(-1), /missing: x64\)/);
    assert.equal(await gate({ appImagesMode: 'on', appImagesDone: 'x64,arm64' }), 0);
    assert.equal(said.at(-1), 'the Linux AppImages: both delivered and checked, nothing stops the tag');
    assert.equal(await gate({ appImagesMode: 'on', appImagesDone: 'arm64,x64' }), 0);
    assert.equal(await gate({ appImagesMode: 'off', appImagesDone: '' }), 0);
    assert.equal(await gate({ appImagesMode: undefined, appImagesDone: undefined }), 0, 'unset: no AppImage is asked for');
    assert.equal(await gate({ appImagesMode: 'maybe' }), 1);
    assert.match(said.at(-1), /APPIMAGES is 'maybe'/);
    assert.equal(await gate({ appImagesMode: 'on', appImagesDone: 'x64,arm64', desktopDone: '' }), 1, 'the AppImages do not stand in for the Windows app');
    assert.equal(await gate({ appImagesMode: 'on', appImagesDone: 'x64,arm64', doneValue: '' }), 1, 'nor for the image');
  });

  it('says nothing of the AppImages when they are off', async () => {
    const said = [];
    const run = fakeDocker().run;
    assert.equal(await runCommand(['gate'], {}, { log: (l) => said.push(l), run, gateMode: 'on', doneValue: 'arm64', desktopMode: 'on', desktopDone: 'yes', appImagesMode: 'off' }), 0);
    assert.ok(!said.some((line) => /AppImage/.test(line)));
  });
});
