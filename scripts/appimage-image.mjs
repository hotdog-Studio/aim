// The image the Linux AppImage is built in (scripts/appimage-build.mjs runs a build in a container of it).
//
// Ubuntu 22.04 is the floor the AppImage promises to run on (glibc 2.35): everything the build links or bundles comes from this release, so the
// result starts on Ubuntu 22.04 and anything newer. The base image is pinned by its digest (an OCI index that holds amd64 and arm64, so one
// digest serves both architectures). Node is the manifest's own pin for the architecture (scripts/tools-manifest.json: the same program the app
// ships, the same major as .node-version), downloaded from nodejs.org in the image build and checked against the SHA-256 that nodejs.org
// publishes in SHASUMS256.txt, which the manifest records and the text carries. A change to that pin changes the text, so it changes the tag.
//
// The text has no COPY: `docker build -` takes it on stdin, with no build context. The image is made once per text (`ensureAppImageImage`).
import { createHash } from 'node:crypto';
import console from 'node:console';
import { loadManifest, nodeOf } from './tools-manifest.mjs';

/** Ubuntu 22.04 by digest (read with `docker pull ubuntu:22.04` on 2026-12-23). */
export const UBUNTU_IMAGE = 'ubuntu:22.04@sha256:f8094bc50f643efc04935a4bc01e4050c7e117cfaefc6653c8215aa876f7762f';

/** The architectures the AppImage is built for. */
export const APPIMAGE_ARCHES = ['x64', 'arm64'];

/** What the build itself needs: Node's native modules (python3, make, g++), the fetch's unpackers (xz, bzip2, dpkg-deb), git, and curl for the image build's Node download. */
export const BUILD_PACKAGES = ['python3', 'make', 'g++', 'dpkg-dev', 'xz-utils', 'bzip2', 'curl', 'git', 'ca-certificates'];

/** The libraries Electron and the app's own checks load. Perl and udisks2 are not here: the AppImage carries what it needs of them. */
export const APP_LIBRARIES = [
  'libgtk-3-0',
  'libnotify4',
  'libnss3',
  'libxss1',
  'libxtst6',
  'xdg-utils',
  'libatspi2.0-0',
  'libuuid1',
  'libsecret-1-0',
  'libcups2',
  'libasound2',
  'libgbm1',
];

/** The virtual display the packaged app is started on. */
export const DISPLAY_PACKAGES = ['xvfb', 'xauth', 'x11-utils'];

/** The folders a build keeps between runs (named volumes are mounted on them): the pnpm store, the fetched tools and the packager's downloads. */
export const CACHE_DIRS = { pnpm: '/caches/pnpm', tools: '/caches/tools', packager: '/caches/packager' };

const NODE_ARCHIVE = '/root/node.tar.gz';

/** `{ url, sha256 }` of the manifest's Node for `linux-<arch>`; throws for an architecture it does not build or a pin that is not an https nodejs.org address with a SHA-256. */
function nodePin(arch, manifest) {
  if (!APPIMAGE_ARCHES.includes(arch)) throw new Error(`'${arch}' is not an architecture the AppImage is built for (${APPIMAGE_ARCHES.join(' or ')})`);
  const key = `linux-${arch}`;
  const node = nodeOf(manifest, key);
  if (node === undefined) throw new Error(`the tools manifest has no Node for ${key}`);
  if (typeof node.url !== 'string' || !node.url.startsWith('https://nodejs.org/')) throw new Error(`the Node of ${key} is not an https://nodejs.org/ address: ${node.url}`);
  if (typeof node.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(node.sha256)) throw new Error(`the Node of ${key} has no sha256 (64 hex digits): ${node.sha256}`);
  return { url: node.url, sha256: node.sha256 };
}

/**
 * The Dockerfile for `arch` (`x64` or `arm64`). The manifest is read when the text is made (`manifest` is for the tests). Three layers, cached apart: the
 * packages, Node, and the user `builder` (uid 1000) with the three cache folders it owns, so that a new named volume mounted on one of them is owned by it too.
 */
export function appImageDockerfile(arch, manifest = loadManifest()) {
  const { url, sha256 } = nodePin(arch, manifest);
  const packages = [...BUILD_PACKAGES, ...APP_LIBRARIES, ...DISPLAY_PACKAGES].join(' ');
  const folders = Object.values(CACHE_DIRS).join(' ');
  return [
    `FROM ${UBUNTU_IMAGE}`,
    `RUN set -eu && apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ${packages} && rm -rf /var/lib/apt/lists/*`,
    [
      'RUN set -eu',
      `curl -fsSL --proto '=https' --tlsv1.2 -o ${NODE_ARCHIVE} ${url}`,
      `echo "${sha256}  ${NODE_ARCHIVE}" | sha256sum -c -`,
      `tar -xzf ${NODE_ARCHIVE} -C /usr/local --strip-components=1 --no-same-owner`,
      `rm -f ${NODE_ARCHIVE}`,
      'corepack enable',
    ].join(' && '),
    `RUN useradd --create-home --uid 1000 --shell /bin/bash builder && mkdir -p ${folders} && chown -R builder:builder /caches`,
    'USER builder',
    'WORKDIR /home/builder',
    '',
  ].join('\n');
}

/** `aim-appimage-build:<arch>-<first 12 hex of the text's SHA-256>`: the image of this text, so a change to the text is another tag. */
export function appImageImageTag(arch, manifest = loadManifest()) {
  const hash = createHash('sha256').update(appImageDockerfile(arch, manifest)).digest('hex');
  return `aim-appimage-build:${arch}-${hash.slice(0, 12)}`;
}

/** Resolves with the exit code of `child` when it closes; a child that could not start is code 1, with its message in the log, said as `<label> could not start` (the program's name; docker by default). */
export function exitCodeOf(child, log, label = 'docker') {
  return new Promise((resolve) => {
    child.on('error', (error) => {
      log(`${label} could not start: ${error.message}`);
      resolve(1);
    });
    child.on('close', (code) => resolve(code ?? 1));
  });
}

/**
 * Makes sure the image of `arch` exists, building it when it does not; resolves with its tag. `deps`: `runSync` and `start` are scripts/run.mjs's, `log` writes a line,
 * `manifest` is the tools manifest (read from its file when absent). Throws when the build fails. An image the text does not change is never rebuilt, so the Node download
 * and the package installs happen once per text; an older tag is left alone here (a container may be using it): the build removes them on the small board with its --remove-older-images option (scripts/appimage-build.mjs).
 */
export async function ensureAppImageImage(arch, { runSync, start, log = console.log, manifest = loadManifest() }) {
  const text = appImageDockerfile(arch, manifest);
  const tag = appImageImageTag(arch, manifest);
  if (runSync('docker', ['image', 'inspect', tag], { stdio: 'ignore' }).status === 0) {
    log(`AppImage build image ${tag} is cached`);
    return tag;
  }
  log(`AppImage build image ${tag} is not here: building it (Ubuntu's packages and Node download once; later builds find it cached)`);
  const child = start('docker', ['build', '--tag', tag, '-'], { stdio: ['pipe', 'inherit', 'inherit'] });
  const done = exitCodeOf(child, log);
  child.stdin.on('error', () => undefined); // a docker that died before it read the text says why through its exit code
  child.stdin.end(text);
  const code = await done;
  if (code !== 0) throw new Error(`docker build of ${tag} failed with exit ${code}`);
  return tag;
}
