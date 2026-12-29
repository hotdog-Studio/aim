// Tests for scripts/ci-ghcr.mjs, the controller's publication of a main release's images on GitHub's container registry. Every docker call goes through a recorded fake
// (nothing here runs docker, reaches a registry or needs a token); the temporary Docker config the script makes is a real folder in the system's temp folder, which the
// tests look at while the fake runs and after it. `corepack pnpm test:scripts` runs it.
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { describe, it } from 'node:test';

import {
  DESCRIPTION,
  EXIT_FAILED,
  EXIT_PUBLISHED,
  EXIT_REFUSED,
  IMAGE,
  SOURCE_URL,
  commandsFor,
  ghcrTags,
  isRefusal,
  publishImages,
  runCommand,
} from './ci-ghcr.mjs';
import { imageTags } from './ci-images.mjs';

const VERSION = '1.19.29';
const TARGET = '127.0.0.1:5000/hotdogstudio/aim';
const TOKEN = 'ghp_aFakeTokenForTheTests0123456789abcdef';
const ENV = { VERSION, TARGET, GITHUB_USER: 'someone', GITHUB_TOKEN: TOKEN };
const INSPECT_BOTH = 'Name:      ghcr.io/hotdog-studio/aim:1.19.29\nMediaType: application/vnd.oci.image.index.v1+json\n\nManifests:\n  Name:      x@sha256:1\n  Platform:  linux/amd64\n\n  Name:      y@sha256:2\n  Platform:  linux/arm64\n';

/** A real, empty folder for one test: stands in for the controller's own Docker config (and its buildx plugin, when `withPlugin`). Returns its path. */
function realConfig({ withPlugin, configJson }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ci-ghcr-test-real-'));
  if (configJson !== undefined) writeFileSync(path.join(dir, 'config.json'), JSON.stringify(configJson));
  if (withPlugin) {
    mkdirSync(path.join(dir, 'cli-plugins'));
    writeFileSync(path.join(dir, 'cli-plugins', 'docker-buildx'), 'plugin');
  }
  return dir;
}

/**
 * A recorded docker. `answers` maps the first words of a call to a stdout string, a function, or an Error to throw (the longest key that fits wins). Each call keeps
 * its arguments, its options and what the temporary Docker config looked like at that moment.
 */
function fakeDocker(answers = {}) {
  const calls = [];
  const run = (args, opts = {}) => {
    const configDir = opts.env?.DOCKER_CONFIG;
    calls.push({ args, opts, configDir, configThere: configDir !== undefined && existsSync(configDir), configJson: configDir !== undefined && existsSync(path.join(configDir, 'config.json')) ? readFileSync(path.join(configDir, 'config.json'), 'utf8') : null, pluginThere: configDir !== undefined && existsSync(path.join(configDir, 'cli-plugins', 'docker-buildx')) });
    const key = Object.keys(answers)
      .filter((k) => args.join(' ').startsWith(k))
      .sort((a, b) => b.length - a.length)[0];
    const answer = key === undefined ? '' : answers[key];
    if (answer instanceof Error) throw answer;
    return typeof answer === 'function' ? answer(args, opts) : answer;
  };
  return { calls, run, lines: () => calls.map((c) => c.args.join(' ')) };
}

/** The answers of a docker that is happy with everything. */
const HAPPY = {
  'buildx version': 'github.com/docker/buildx v0.20.0\n',
  'image inspect --format {{.Os}}/{{.Architecture}} 127.0.0.1:5000/hotdogstudio/aim:1.19.29-arm64': 'linux/arm64\n',
  'image inspect --format {{.Os}}/{{.Architecture}} 127.0.0.1:5000/hotdogstudio/aim:1.19.29': 'linux/amd64\n',
  'buildx imagetools inspect': INSPECT_BOTH,
};

const refusal = (text) => Object.assign(new Error(`docker exited 1: ${text}`), { stderr: text, status: 1 });

/** Runs `publishImages` with a fake docker and a real temporary folder for the controller's own config; returns what happened. */
async function publishWith({ answers = {}, env = ENV, withPlugin = true, configJson } = {}) {
  const real = realConfig({ withPlugin, configJson });
  const docker = fakeDocker({ ...HAPPY, ...answers });
  const out = [];
  try {
    const code = await publishImages({ env, run: docker.run, log: (line) => out.push(line), realConfigDir: real });
    return { code, docker, out, text: out.join('\n') };
  } finally {
    rmSync(real, { recursive: true, force: true });
  }
}

describe('the names', () => {
  it('the image is ghcr.io/hotdog-studio/aim in lower case, the only name GHCR accepts', () => {
    assert.equal(IMAGE, 'ghcr.io/hotdog-studio/aim');
    assert.equal(IMAGE, IMAGE.toLowerCase());
  });

  it('a release has two per-arch tags and the two index tags :<version> and :latest: no minor tag, no sha tag', () => {
    assert.deepEqual(ghcrTags(VERSION), {
      amd64: `${IMAGE}:1.19.29-amd64`,
      arm64: `${IMAGE}:1.19.29-arm64`,
      index: [`${IMAGE}:1.19.29`, `${IMAGE}:latest`],
    });
  });

  it('the private registry\'s arm64 tag it pulls is the one ci-images pushes on main (so the two cannot drift)', () => {
    const pushed = imageTags({ branch: 'main', version: VERSION, platform: 'arm64' });
    assert.ok(pushed.includes(`${VERSION}-arm64`));
    assert.equal(commandsFor({ version: VERSION, target: TARGET }).pull.at(-1), `${TARGET}:${VERSION}-arm64`);
  });
});

describe('the commands, as argument arrays', () => {
  const c = commandsFor({ version: VERSION, target: TARGET });

  it('amd64: tag the controller\'s own image, then push the per-arch tag', () => {
    assert.deepEqual(c.tagAmd64, ['tag', `${TARGET}:${VERSION}`, `${IMAGE}:${VERSION}-amd64`]);
    assert.deepEqual(c.pushAmd64, ['push', `${IMAGE}:${VERSION}-amd64`]);
  });

  it('arm64: the daemon pulls the private registry\'s arm64 image (never buildx), then it is tagged and pushed', () => {
    assert.deepEqual(c.pull, ['pull', '--platform', 'linux/arm64', `${TARGET}:${VERSION}-arm64`]);
    assert.deepEqual(c.tagArm64, ['tag', `${TARGET}:${VERSION}-arm64`, `${IMAGE}:${VERSION}-arm64`]);
    assert.deepEqual(c.pushArm64, ['push', `${IMAGE}:${VERSION}-arm64`]);
  });

  it('the index: both tags from the two per-arch images, with the source, description, version and licence annotations on the index', () => {
    assert.deepEqual(c.create, [
      'buildx', 'imagetools', 'create',
      '-t', `${IMAGE}:${VERSION}`,
      '-t', `${IMAGE}:latest`,
      '--annotation', `index:org.opencontainers.image.source=${SOURCE_URL}`,
      '--annotation', `index:org.opencontainers.image.description=${DESCRIPTION}`,
      '--annotation', `index:org.opencontainers.image.version=${VERSION}`,
      '--annotation', 'index:org.opencontainers.image.licenses=MIT',
      `${IMAGE}:${VERSION}-amd64`,
      `${IMAGE}:${VERSION}-arm64`,
    ]);
    assert.equal(SOURCE_URL, 'https://github.com/hotdog-Studio/aim');
    assert.equal(DESCRIPTION, 'AIM imports photos and videos from cards, cameras and phones and sends them where you choose');
  });

  it('the login reads the token from stdin: the arguments hold the user name and the flag, never the token', () => {
    assert.deepEqual(c.login('someone'), ['login', 'ghcr.io', '-u', 'someone', '--password-stdin']);
  });

  it('cleans by name only: the two ghcr tags and the pulled arm64 image, never a prune', () => {
    assert.deepEqual(c.remove, [
      ['image', 'rm', `${IMAGE}:${VERSION}-amd64`],
      ['image', 'rm', `${IMAGE}:${VERSION}-arm64`],
      ['image', 'rm', `${TARGET}:${VERSION}-arm64`],
    ]);
    assert.ok(!JSON.stringify(c).includes('prune'));
  });
});

describe('what counts as GitHub refusing the credential', () => {
  it('unauthorized, denied:, 403 and forbidden are a refusal', () => {
    for (const text of ['unauthorized: unauthenticated', 'denied: permission_denied: write_package', 'ERROR: failed to authorize: 403 Forbidden', 'unexpected status: 401 Unauthorized', 'denied: installation not allowed to Write organization package']) {
      assert.equal(isRefusal(refusal(text)), true, text);
    }
  });

  it('a Docker daemon that cannot be reached, or any other failure, is not', () => {
    for (const text of ['permission denied while trying to connect to the Docker daemon socket', 'no such image', 'connection reset by peer', 'blob upload invalid']) {
      assert.equal(isRefusal(refusal(text)), false, text);
    }
  });

  it('reads the error\'s stderr as well as its message', () => {
    assert.equal(isRefusal(Object.assign(new Error('Command failed'), { stderr: 'denied: requested access to the resource is denied' })), true);
  });
});

describe('publishing', () => {
  it('runs the steps in order and exits 0: login, plugin check, amd64, arm64, index, verify, then the clean-up', async () => {
    const { code, docker } = await publishWith();
    assert.equal(code, EXIT_PUBLISHED);
    const c = commandsFor({ version: VERSION, target: TARGET });
    const want = [
      c.version.join(' '),
      c.login('someone').join(' '),
      c.checkAmd64.join(' '),
      c.tagAmd64.join(' '),
      c.pushAmd64.join(' '),
      c.pull.join(' '),
      c.checkArm64.join(' '),
      c.tagArm64.join(' '),
      c.pushArm64.join(' '),
      c.create.join(' '),
      c.inspect.join(' '),
      c.inspectLatest.join(' '),
      ...c.remove.map((a) => a.join(' ')),
    ];
    assert.deepEqual(docker.lines(), want);
  });

  it('checks that buildx answers under the temporary config BEFORE it logs in or pushes anything', async () => {
    const { docker } = await publishWith();
    const lines = docker.lines();
    assert.equal(lines[0], 'buildx version');
    assert.ok(lines.findIndex((l) => l.startsWith('login')) > 0);
    assert.ok(docker.calls[0].pluginThere, 'the controller\'s buildx plugin is linked into the temporary config when the call runs');
  });

  it('stops with exit 1 and a clear line when buildx does not answer, before anything is pushed or logged in', async () => {
    const { code, docker, text } = await publishWith({ answers: { 'buildx version': new Error('docker: unknown command: docker buildx') }, withPlugin: false });
    assert.equal(code, EXIT_FAILED);
    assert.match(text, /buildx does not answer/);
    assert.ok(!docker.lines().some((l) => l.startsWith('login') || l.startsWith('push')));
  });

  it('every call runs with the temporary DOCKER_CONFIG, a folder made for this run and gone after it (the credential stays nowhere)', async () => {
    const { docker } = await publishWith();
    const dirs = new Set(docker.calls.map((call) => call.configDir));
    assert.equal(dirs.size, 1);
    const [dir] = [...dirs];
    assert.ok(dir && !dir.includes('ci-ghcr-test-real'), 'not the controller\'s own config');
    assert.ok(docker.calls.every((call) => call.configThere), 'there while the calls run');
    assert.equal(existsSync(dir), false, 'removed in the finally');
  });

  it('leaves the controller\'s own config folder and its plugin alone (the plugin was linked, not moved)', async () => {
    const real = realConfig({ withPlugin: true });
    try {
      const docker = fakeDocker(HAPPY);
      await publishImages({ env: ENV, run: docker.run, log: () => undefined, realConfigDir: real });
      assert.ok(existsSync(path.join(real, 'cli-plugins', 'docker-buildx')));
      assert.equal(lstatSync(path.join(real, 'cli-plugins', 'docker-buildx')).isFile(), true);
    } finally {
      rmSync(real, { recursive: true, force: true });
    }
  });

  it('sends the token on stdin to `docker login` and never in an argument, an environment value or a log line', async () => {
    const { docker, out } = await publishWith();
    const login = docker.calls.find((call) => call.args[0] === 'login');
    assert.equal(login.opts.input, TOKEN);
    for (const call of docker.calls) {
      assert.ok(!call.args.join(' ').includes(TOKEN), 'not in an argument');
      assert.ok(!JSON.stringify(call.opts.env ?? {}).includes(TOKEN), 'not in the environment of a call');
      if (call.args[0] !== 'login') assert.equal(call.opts.input, undefined);
    }
    assert.ok(!out.join('\n').includes(TOKEN));
  });

  it('a token that turns up in an error is not printed', async () => {
    const leaky = new Error(`push failed, the token ${TOKEN} was sent`);
    const { text, code } = await publishWith({ answers: { [`push ${IMAGE}:${VERSION}-amd64`]: leaky } });
    assert.equal(code, EXIT_FAILED);
    assert.ok(!text.includes(TOKEN));
  });

  it('refuses an image that is not the platform it is pushed as: the arm64 pull must be linux/arm64, the controller\'s image linux/amd64', async () => {
    const wrongArm = await publishWith({ answers: { 'image inspect --format {{.Os}}/{{.Architecture}} 127.0.0.1:5000/hotdogstudio/aim:1.19.29-arm64': 'linux/amd64\n' } });
    assert.equal(wrongArm.code, EXIT_FAILED);
    assert.match(wrongArm.text, /is linux\/amd64, not linux\/arm64/);
    assert.ok(!wrongArm.docker.lines().some((l) => l.startsWith(`push ${IMAGE}:${VERSION}-arm64`)));
    const wrongAmd = await publishWith({ answers: { 'image inspect --format {{.Os}}/{{.Architecture}} 127.0.0.1:5000/hotdogstudio/aim:1.19.29': 'linux/arm64\n' } });
    assert.equal(wrongAmd.code, EXIT_FAILED);
    assert.ok(!wrongAmd.docker.lines().some((l) => l.startsWith('push')), 'nothing is pushed');
  });

  it('exits 1 when the arm64 image cannot be pulled from the private registry, and says it is the private registry, not GitHub', async () => {
    const { code, text } = await publishWith({ answers: { 'pull --platform': refusal('unauthorized: authentication required') } });
    assert.equal(code, EXIT_FAILED, 'a private registry\'s refusal is not GitHub\'s');
    assert.match(text, /pull/);
  });

  it('exits 3 when the login is refused, before anything is pushed', async () => {
    const { code, docker, text } = await publishWith({ answers: { login: refusal('Error response from daemon: Get "https://ghcr.io/v2/": denied: denied') } });
    assert.equal(code, EXIT_REFUSED);
    assert.match(text, /write:packages/);
    assert.ok(!docker.lines().some((l) => l.startsWith('push') || l.startsWith('tag')));
  });

  it('exits 3 when a push answers denied or unauthorized, 403 included', async () => {
    for (const text of ['denied: permission_denied: The token provided does not match expected scopes.', 'unauthorized: unauthenticated: User cannot be authenticated with the token provided.', 'received unexpected HTTP status: 403 Forbidden']) {
      const amd = await publishWith({ answers: { [`push ${IMAGE}:${VERSION}-amd64`]: refusal(text) } });
      assert.equal(amd.code, EXIT_REFUSED, text);
      const arm = await publishWith({ answers: { [`push ${IMAGE}:${VERSION}-arm64`]: refusal(text) } });
      assert.equal(arm.code, EXIT_REFUSED, text);
    }
  });

  it('exits 3 when making the index is refused', async () => {
    const { code } = await publishWith({ answers: { 'buildx imagetools create': refusal('ERROR: failed to authorize: failed to fetch oauth token: 403 Forbidden') } });
    assert.equal(code, EXIT_REFUSED);
  });

  it('exits 1 for any other push failure, with the failing step named', async () => {
    const { code, text } = await publishWith({ answers: { [`push ${IMAGE}:${VERSION}-arm64`]: refusal('blob upload unknown') } });
    assert.equal(code, EXIT_FAILED);
    assert.match(text, /GitHub images FAILED|failed/);
  });

  it('exits 1 when the published index does not list both platforms, whatever create said', async () => {
    const { code, text } = await publishWith({ answers: { 'buildx imagetools inspect': 'Name: x\n\nManifests:\n  Platform:  linux/amd64\n' } });
    assert.equal(code, EXIT_FAILED);
    assert.match(text, /linux\/arm64/);
  });

  it('verifies :latest as well as :<version>', async () => {
    const { docker } = await publishWith();
    assert.ok(docker.lines().includes(`buildx imagetools inspect ${IMAGE}:${VERSION}`));
    assert.ok(docker.lines().includes(`buildx imagetools inspect ${IMAGE}:latest`));
  });

  it('removes what it made by name after a success AND after a failure, then the temporary config; a removal that fails does not change the exit code', async () => {
    const failed = await publishWith({ answers: { [`push ${IMAGE}:${VERSION}-arm64`]: refusal('blob upload unknown') } });
    assert.deepEqual(failed.docker.lines().slice(-3), [
      `image rm ${IMAGE}:${VERSION}-amd64`,
      `image rm ${IMAGE}:${VERSION}-arm64`,
      `image rm ${TARGET}:${VERSION}-arm64`,
    ]);
    const stuck = await publishWith({ answers: { 'image rm': new Error('image is in use') } });
    assert.equal(stuck.code, EXIT_PUBLISHED);
    assert.match(stuck.text, /WARNING/);
    assert.ok(!stuck.docker.lines().some((l) => /prune/.test(l)));
  });

  it('removes the temporary config even when a step throws', async () => {
    const { docker } = await publishWith({ answers: { 'buildx imagetools create': new Error('boom') } });
    assert.equal(existsSync(docker.calls[0].configDir), false);
  });

  it('says each step as it goes and names the published tags at the end', async () => {
    const { text } = await publishWith();
    for (const part of ['logging in to ghcr.io', `${IMAGE}:${VERSION}-amd64`, `${IMAGE}:${VERSION}-arm64`, `${IMAGE}:latest`, 'published']) {
      assert.ok(text.includes(part), part);
    }
  });
});

describe('a platform that buildx lists with a variant, and entries that are not platforms (the images are live: it must not report a failure)', () => {
  const entry = (p, i) => `  Name:      m${i}@sha256:${i}\n  Platform:  ${p}\n`;
  const listing = (...platforms) => `Name: x\n\nManifests:\n${platforms.map(entry).join('\n')}`;

  it('linux/arm64/v8 counts as linux/arm64', async () => {
    const { code } = await publishWith({ answers: { 'buildx imagetools inspect': listing('linux/amd64', 'linux/arm64/v8') } });
    assert.equal(code, EXIT_PUBLISHED);
  });

  it('an unknown/unknown attestation entry is ignored: it neither fails the check nor satisfies it', async () => {
    const both = await publishWith({ answers: { 'buildx imagetools inspect': listing('linux/amd64', 'linux/arm64', 'unknown/unknown') } });
    assert.equal(both.code, EXIT_PUBLISHED);
    assert.ok(!both.text.includes('unknown/unknown'), 'not said as a platform the tag lists');
    const missing = await publishWith({ answers: { 'buildx imagetools inspect': listing('linux/amd64', 'unknown/unknown') } });
    assert.equal(missing.code, EXIT_FAILED);
    assert.match(missing.text, /linux\/arm64/);
  });

  it('an arm64 that is really missing, or a linux/arm/v7 that is not it, is still a failure', async () => {
    for (const text of [listing('linux/amd64'), listing('linux/amd64', 'linux/arm/v7'), listing('linux/arm64')]) {
      const { code } = await publishWith({ answers: { 'buildx imagetools inspect': text } });
      assert.equal(code, EXIT_FAILED);
    }
  });

  it('linux/arm64x is not linux/arm64', async () => {
    const { code } = await publishWith({ answers: { 'buildx imagetools inspect': listing('linux/amd64', 'linux/arm64x') } });
    assert.equal(code, EXIT_FAILED);
  });
});

describe('the temporary config carries the controller\'s proxies and plugin folders, nothing else of its config', () => {
  const own = {
    proxies: { default: { httpProxy: 'http://proxy.example:3128' } },
    cliPluginsExtraDirs: ['/opt/docker-plugins'],
    currentContext: 'somewhere',
    auths: { 'ghcr.io': { auth: 'c2VjcmV0' } },
    credsStore: 'secretservice',
  };

  it('copies proxies and cliPluginsExtraDirs into the config.json the calls see, and leaves the contexts and every credential behind', async () => {
    const { docker, code } = await publishWith({ configJson: own });
    assert.equal(code, EXIT_PUBLISHED);
    const first = JSON.parse(docker.calls[0].configJson);
    assert.deepEqual(first, { proxies: own.proxies, cliPluginsExtraDirs: own.cliPluginsExtraDirs });
  });

  it('makes no config.json when the controller\'s has none of the two, or cannot be read', async () => {
    const plain = await publishWith({ configJson: { currentContext: 'x', auths: {} } });
    assert.equal(plain.docker.calls[0].configJson, null);
    const none = await publishWith();
    assert.equal(none.docker.calls[0].configJson, null);
    const real = realConfig({ withPlugin: true });
    writeFileSync(path.join(real, 'config.json'), '{ not json');
    try {
      const docker = fakeDocker(HAPPY);
      const code = await publishImages({ env: ENV, run: docker.run, log: () => undefined, realConfigDir: real });
      assert.equal(code, EXIT_PUBLISHED);
      assert.equal(docker.calls[0].configJson, null);
    } finally {
      rmSync(real, { recursive: true, force: true });
    }
  });
});

describe('a config folder the Jenkinsfile names (AIM_GHCR_CONFIG): it can be removed even when this process is killed', () => {
  const base = () => mkdtempSync(path.join(tmpdir(), 'ci-ghcr-test-given-'));

  it('uses that folder, made fresh with mode 0700 and emptied when it existed, instead of a folder of its own', async () => {
    const parent = base();
    const given = path.join(parent, 'aim-ghcr-42');
    mkdirSync(given);
    writeFileSync(path.join(given, 'config.json'), '{"auths":{"ghcr.io":{"auth":"old"}}}');
    try {
      const { docker, code } = await publishWith({ env: { ...ENV, AIM_GHCR_CONFIG: given } });
      assert.equal(code, EXIT_PUBLISHED);
      assert.ok(docker.calls.every((call) => call.configDir === given));
      assert.equal(docker.calls[0].configJson, null, 'what an earlier run left in it is gone before the first call');
      assert.equal(existsSync(given), false, 'removed in the finally as well');
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('the folder is private while the calls run (mode 0700 where the system has modes)', async () => {
    const parent = base();
    const given = path.join(parent, 'aim-ghcr-7');
    let mode;
    const docker = fakeDocker({ ...HAPPY, login: () => { mode = statSync(given).mode & 0o777; return ''; } });
    const real = realConfig({ withPlugin: true });
    try {
      await publishImages({ env: { ...ENV, AIM_GHCR_CONFIG: given }, run: docker.run, log: () => undefined, realConfigDir: real });
      if (process.platform !== 'win32') assert.equal(mode, 0o700);
      assert.ok(mode !== undefined);
    } finally {
      rmSync(real, { recursive: true, force: true });
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('makes the folders above it when they are not there', async () => {
    const parent = base();
    const given = path.join(parent, 'tmp', 'aim-ghcr-9');
    try {
      const { code } = await publishWith({ env: { ...ENV, AIM_GHCR_CONFIG: given } });
      assert.equal(code, EXIT_PUBLISHED);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('refuses a path that is not absolute or whose last name does not start with aim-ghcr-: it removes nothing it did not make', async () => {
    const parent = base();
    const keep = path.join(parent, 'precious');
    mkdirSync(keep);
    writeFileSync(path.join(keep, 'file'), 'x');
    try {
      for (const bad of ['relative/aim-ghcr-1', keep, parent, '/']) {
        const { code, docker } = await publishWith({ env: { ...ENV, AIM_GHCR_CONFIG: bad } });
        assert.equal(code, EXIT_FAILED, bad);
        assert.equal(docker.calls.length, 0);
      }
      assert.ok(existsSync(path.join(keep, 'file')));
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('without it the script still makes a folder of its own and removes it', async () => {
    const { docker } = await publishWith();
    assert.equal(existsSync(docker.calls[0].configDir), false);
  });
});

describe('what it needs before it starts', () => {
  it('a VERSION that is not digits.digits.digits fails first, with no docker call at all', async () => {
    for (const bad of ['1.19', '1.19.29-rc1', 'latest', '', '1.19.x', '1.19.29\n']) {
      const { code, docker } = await publishWith({ env: { ...ENV, VERSION: bad } });
      assert.equal(code, EXIT_FAILED, JSON.stringify(bad));
      assert.equal(docker.calls.length, 0);
    }
  });

  it('an empty user or token is exit 3 (the credential is not usable), and no docker call is made', async () => {
    for (const env of [{ ...ENV, GITHUB_TOKEN: '' }, { ...ENV, GITHUB_USER: '' }, { ...ENV, GITHUB_TOKEN: undefined }]) {
      const { code, docker, text } = await publishWith({ env });
      assert.equal(code, EXIT_REFUSED);
      assert.equal(docker.calls.length, 0);
      assert.match(text, /write:packages/);
    }
  });

  it('a missing TARGET is exit 1', async () => {
    const { code, docker } = await publishWith({ env: { ...ENV, TARGET: '' } });
    assert.equal(code, EXIT_FAILED);
    assert.equal(docker.calls.length, 0);
  });
});

describe('the command line', () => {
  it('`tags` prints the per-arch tags and the two index tags from VERSION alone, running no docker', async () => {
    const out = [];
    const docker = fakeDocker();
    const code = await runCommand(['tags'], { VERSION }, { run: docker.run, log: (l) => out.push(l) });
    assert.equal(code, 0);
    assert.deepEqual(out, [`${IMAGE}:1.19.29-amd64`, `${IMAGE}:1.19.29-arm64`, `${IMAGE}:1.19.29`, `${IMAGE}:latest`]);
    assert.equal(docker.calls.length, 0);
  });

  it('`tags` with a bad VERSION exits 1', async () => {
    assert.equal(await runCommand(['tags'], { VERSION: 'x' }, { log: () => undefined }), 1);
    assert.equal(await runCommand(['tags'], {}, { log: () => undefined }), 1);
  });

  it('an unknown or missing command is a usage error: exit 2', async () => {
    assert.equal(await runCommand([], ENV, { log: () => undefined }), 2);
    assert.equal(await runCommand(['push'], ENV, { log: () => undefined }), 2);
  });

  it('`publish` runs the whole thing with the injected docker and returns its exit code', async () => {
    const real = realConfig({ withPlugin: true });
    try {
      const docker = fakeDocker(HAPPY);
      const code = await runCommand(['publish'], ENV, { run: docker.run, log: () => undefined, realConfigDir: real });
      assert.equal(code, 0);
      assert.ok(docker.lines().includes(`push ${IMAGE}:${VERSION}-amd64`));
    } finally {
      rmSync(real, { recursive: true, force: true });
    }
  });
});

describe('the script as a file', () => {
  it('names no email address, no private address and no decision numbers (the repository is public)', async () => {
    const { readFileSync } = await import('node:fs');
    const text = readFileSync(path.join(import.meta.dirname, 'ci-ghcr.mjs'), 'utf8');
    assert.ok(!/@[a-z0-9-]+\.[a-z]+/i.test(text), 'no email address');
    assert.ok(!/\b(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+/.test(text));
    assert.ok(!/\b(?:D\d{2,3}|R\d{3,4}|Task \d+)\b/.test(text));
  });
});
