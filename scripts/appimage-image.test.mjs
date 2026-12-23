// Tests for the AppImage build image (scripts/appimage-image.mjs): its Dockerfile text, its tag and the build-once rule. Nothing here starts Docker:
// the image check and the image build go through a runner of the test's own.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { setImmediate } from 'node:timers';
import { URL } from 'node:url';
import { APP_LIBRARIES, appImageDockerfile, appImageImageTag, BUILD_PACKAGES, CACHE_DIRS, DISPLAY_PACKAGES, ensureAppImageImage, UBUNTU_IMAGE } from './appimage-image.mjs';
import { loadManifest } from './tools-manifest.mjs';

const { structuredClone } = globalThis;
const MANIFEST = loadManifest();
const NODE_MAJOR = readFileSync(new URL('../.node-version', import.meta.url), 'utf8').trim();
const ARCHES = ['x64', 'arm64'];
const DIGEST = 'sha256:f8094bc50f643efc04935a4bc01e4050c7e117cfaefc6653c8215aa876f7762f';

/** The manifest with the Node pin of `linux-<arch>` changed by `change`. */
function withNode(arch, change) {
  const copy = structuredClone(MANIFEST);
  Object.assign(copy.platforms[`linux-${arch}`].node, change);
  return copy;
}

/** The lines of the Dockerfile that start with `word`. */
const linesOf = (text, word) => text.split('\n').filter((line) => line.startsWith(`${word} `));

describe('appImageDockerfile', () => {
  it('starts from Ubuntu 22.04 pinned by its digest, for both architectures', () => {
    for (const arch of ARCHES) {
      const text = appImageDockerfile(arch);
      assert.equal(text.split('\n')[0], `FROM ubuntu:22.04@${DIGEST}`);
      assert.equal(UBUNTU_IMAGE, `ubuntu:22.04@${DIGEST}`);
      assert.equal(linesOf(text, 'FROM').length, 1);
    }
  });

  it("installs the manifest's Node for the architecture, checked against the SHA-256 written in the text", () => {
    for (const arch of ARCHES) {
      const node = MANIFEST.platforms[`linux-${arch}`].node;
      const text = appImageDockerfile(arch);
      assert.ok(node.url.startsWith(`https://nodejs.org/dist/v${NODE_MAJOR}.`), `${node.url} is the major of .node-version`);
      assert.match(node.sha256, /^[0-9a-f]{64}$/);
      assert.ok(text.includes(node.url), `the text downloads ${node.url}`);
      assert.ok(text.includes(`echo "${node.sha256}  /root/node.tar.gz" | sha256sum -c -`), 'the text checks the tarball against the value written in it');
      assert.ok(text.indexOf('sha256sum -c') < text.indexOf('tar -xzf'), 'the check comes before the unpack');
      assert.ok(text.includes('--strip-components=1'));
      assert.ok(text.includes('-C /usr/local'));
      assert.ok(!text.includes(arch === 'x64' ? 'linux-arm64' : 'linux-x64.tar'), 'only the architecture of the image is named');
    }
  });

  it('reads the Node pin when the text is made: a changed manifest changes the text', () => {
    const changed = withNode('x64', { url: 'https://nodejs.org/dist/v24.99.0/node-v24.99.0-linux-x64.tar.gz', sha256: 'a'.repeat(64) });
    const text = appImageDockerfile('x64', changed);
    assert.ok(text.includes('node-v24.99.0-linux-x64.tar.gz'));
    assert.ok(text.includes(`${'a'.repeat(64)}  /root/node.tar.gz`));
  });

  it('refuses a Node pin that is not an https nodejs.org address with a SHA-256', () => {
    assert.throws(() => appImageDockerfile('x64', withNode('x64', { sha256: 'abc' })), /sha256/);
    assert.throws(() => appImageDockerfile('x64', withNode('x64', { url: 'http://nodejs.org/dist/v24.22.3/node-v24.22.3-linux-x64.tar.gz' })), /https:\/\/nodejs\.org/);
    assert.throws(() => appImageDockerfile('x64', withNode('x64', { url: 'https://example.com/node.tar.gz' })), /https:\/\/nodejs\.org/);
    const noNode = structuredClone(MANIFEST);
    delete noNode.platforms['linux-arm64'].node;
    assert.throws(() => appImageDockerfile('arm64', noNode), /linux-arm64/);
  });

  it('refuses an architecture it does not build', () => {
    assert.throws(() => appImageDockerfile('riscv64'), /x64|arm64/);
    assert.throws(() => appImageImageTag('ppc64'), /x64|arm64/);
  });

  it('installs the build packages, the app libraries and the virtual display in one layer, without recommends', () => {
    assert.deepEqual(BUILD_PACKAGES, ['python3', 'make', 'g++', 'dpkg-dev', 'xz-utils', 'bzip2', 'curl', 'git', 'ca-certificates']);
    assert.deepEqual(DISPLAY_PACKAGES, ['xvfb', 'xauth', 'x11-utils']);
    assert.deepEqual(APP_LIBRARIES, ['libgtk-3-0', 'libnotify4', 'libnss3', 'libxss1', 'libxtst6', 'xdg-utils', 'libatspi2.0-0', 'libuuid1', 'libsecret-1-0', 'libcups2', 'libasound2', 'libgbm1']);
    const text = appImageDockerfile('x64');
    const installs = text.split('\n').filter((line) => line.includes('apt-get install'));
    assert.equal(installs.length, 1);
    assert.ok(installs[0].includes('--no-install-recommends'));
    for (const name of [...BUILD_PACKAGES, ...APP_LIBRARIES, ...DISPLAY_PACKAGES]) assert.ok(installs[0].split(' ').includes(name), `${name} is installed`);
    assert.ok(installs[0].includes('rm -rf /var/lib/apt/lists/*'), 'the package lists are not kept in the layer');
  });

  it('leaves out what the AppImage carries itself: perl and udisks2', () => {
    for (const arch of ARCHES) {
      const text = appImageDockerfile(arch);
      assert.ok(!/\bperl\b/.test(text));
      assert.ok(!text.includes('udisks2'));
    }
  });

  it('makes the user builder with uid 1000, owning the three cache folders, and ends as that user', () => {
    const text = appImageDockerfile('arm64');
    assert.ok(text.includes('useradd --create-home --uid 1000 --shell /bin/bash builder'));
    assert.deepEqual(CACHE_DIRS, { pnpm: '/caches/pnpm', tools: '/caches/tools', packager: '/caches/packager' });
    assert.ok(text.includes('mkdir -p /caches/pnpm /caches/tools /caches/packager'));
    assert.ok(text.includes('chown -R builder:builder /caches'));
    assert.deepEqual(linesOf(text, 'USER'), ['USER builder']);
    assert.ok(text.indexOf('USER builder') > text.lastIndexOf('apt-get'), 'the packages are installed as root');
  });

  it('downloads nothing but Node, and only over https', () => {
    const text = appImageDockerfile('x64');
    assert.equal(text.split('curl -').length, 2, 'one curl call');
    assert.ok(text.includes("--proto '=https'"));
    assert.ok(!/\bwget\b/.test(text));
    assert.ok(!text.includes('http://'));
  });

  it('is the same text every time and ends with a newline', () => {
    assert.equal(appImageDockerfile('x64'), appImageDockerfile('x64'));
    assert.notEqual(appImageDockerfile('x64'), appImageDockerfile('arm64'));
    assert.ok(appImageDockerfile('x64').endsWith('\n'));
  });
});

describe('appImageImageTag', () => {
  it('is aim-appimage-build:<arch>-<first 12 hex of the text SHA-256>', () => {
    for (const arch of ARCHES) {
      const hex = createHash('sha256').update(appImageDockerfile(arch)).digest('hex').slice(0, 12);
      assert.equal(appImageImageTag(arch), `aim-appimage-build:${arch}-${hex}`);
      assert.match(appImageImageTag(arch), /^aim-appimage-build:(x64|arm64)-[0-9a-f]{12}$/);
    }
  });

  it('follows the text: a changed Node pin is another tag', () => {
    const changed = withNode('x64', { sha256: 'b'.repeat(64) });
    assert.notEqual(appImageImageTag('x64', changed), appImageImageTag('x64'));
    assert.equal(appImageImageTag('x64', structuredClone(MANIFEST)), appImageImageTag('x64'));
  });

  it('differs between the architectures', () => {
    assert.notEqual(appImageImageTag('x64'), appImageImageTag('arm64'));
  });
});

/**
 * Stand-ins for the runner: `runSync` answers `docker image inspect` with `inspectStatus`; `start` is a child whose stdin keeps what was written and that closes with
 * `buildCode`. `calls` holds every command in order.
 */
function fakeDeps({ inspectStatus = 1, buildCode = 0 } = {}) {
  const calls = [];
  const logs = [];
  const written = [];
  return {
    calls,
    logs,
    written,
    deps: {
      manifest: MANIFEST,
      log: (line) => logs.push(line),
      runSync: (command, args) => {
        calls.push([command, ...args]);
        return { status: inspectStatus, stdout: '', stderr: '' };
      },
      start: (command, args) => {
        calls.push([command, ...args]);
        const child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stdin.on('data', (chunk) => written.push(chunk.toString()));
        setImmediate(() => child.stdin.end());
        child.stdin.on('finish', () => setImmediate(() => child.emit('close', buildCode)));
        return child;
      },
    },
  };
}

describe('ensureAppImageImage', () => {
  it('finds the image when it is there and builds nothing', async () => {
    const { calls, deps, logs } = fakeDeps({ inspectStatus: 0 });
    const tag = await ensureAppImageImage('x64', deps);
    assert.equal(tag, appImageImageTag('x64'));
    assert.deepEqual(calls, [['docker', 'image', 'inspect', tag]]);
    assert.ok(logs.some((line) => line.includes(tag) && line.includes('cached')));
  });

  it('builds it once when it is not there: the text goes in on stdin, no build context', async () => {
    const { calls, deps, written } = fakeDeps();
    const tag = await ensureAppImageImage('arm64', deps);
    assert.equal(tag, appImageImageTag('arm64'));
    assert.deepEqual(calls, [
      ['docker', 'image', 'inspect', tag],
      ['docker', 'build', '--tag', tag, '-'],
    ]);
    assert.equal(written.join(''), appImageDockerfile('arm64'));
  });

  it('fails naming the image when the build ends non-zero', async () => {
    const { deps } = fakeDeps({ buildCode: 1 });
    await assert.rejects(() => ensureAppImageImage('x64', deps), new RegExp(`docker build of ${appImageImageTag('x64')} failed with exit 1`));
  });

  it('fails, saying why in the log, when docker cannot be started at all', async () => {
    const { deps, logs } = fakeDeps();
    deps.start = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      setImmediate(() => child.emit('error', new Error('spawn docker ENOENT')));
      return child;
    };
    await assert.rejects(() => ensureAppImageImage('x64', deps), /docker build of aim-appimage-build:x64-[0-9a-f]{12} failed with exit 1/);
    assert.ok(logs.includes('docker could not start: spawn docker ENOENT'));
  });
});
