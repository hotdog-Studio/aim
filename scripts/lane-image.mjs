// The cached image of the real-tool lane (Task 171, D25): node:24-bookworm-slim with every tool of scripts/lane-tools.mjs installed
// (rclone, restic, dnglab, the Immich CLI, ffmpeg, heif-enc (libheif-examples, which makes the lane's HEICs), Hugin, enfuse, enblend, the ASC MHL reference tool, Perl for exiftool) and
// the workspace's dependencies installed for the unprivileged `node` user, so a run only has to extract the tree and start the suites.
// It also carries the Linux tools of scripts/tools-manifest.json, fetched by `tools:fetch` for the image's own architecture into /opt/aim-tools/linux-<arch> and checked
// against the glibc floor (`elf-needs`) as one step of the build (design 6.8, 6.10): a fetch that is not whole, or a program over the floor, is a failed image and never a tagged one.
// For the desktop app (design 6.10, Task 231) it also carries, as layers of their own after the tools: the libraries the Linux app loads (APP_LIBRARIES below), a virtual display and the small X
// programs; and, as the node user, the programs the packager downloads for a Linux build (Electron's zips), placed in the packager's cache by scripts/fetch-packager.mjs at the pins of
// apps/desktop/packager-pins.mjs, so that `preflight:linux-app` builds the unpacked app in a container with no download. Only those two files (the fetcher and the pins) are in the hash with their imports: the build and the configuration are not.
// The layer is the cache: nothing else persists between runs, and about 300 MB over 110 requests on every run would fit no stage's bound. The image's own tools (apt and the
// projects' releases, found on PATH) stay as they are: the Docker lane's first pass proves them, its second pass the fetched ones (scripts/lane-run.mjs).
// Tagged `aim-lane-test:<hash>` where the hash covers the lane's Dockerfile text and every file the image is built from (the repo's
// Dockerfile for the version pins, the ASC MHL requirements, the lockfile and the manifests, the tools manifest and every script the fetch and the floor check load): a bump of any pin or dependency builds a
// new image, anything else finds the old one, and the three newest tags are kept (older ones go after a week) so the Docker host's disk does not fill. The repo's Dockerfile enters the
// image only as its version pins (`pinsDockerfile`), so an edit elsewhere in it rebuilds nothing.
//
// The pure parts (the Dockerfile, the tag, which tags are stale) are exported for scripts/lane-tools.test.mjs; `ensureLaneImage` is the
// docker side, used by scripts/preflight-lane.mjs (Jenkins' "Run Real-Tool Tests", `corepack pnpm preflight:lane`).
import { createHash } from 'node:crypto';
import console from 'node:console';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ascmhlVersion, toolSteps } from './lane-tools.mjs';

export const LANE_REPO = 'aim-lane-test';
/** How many lane images stay on the Docker host (the newest). */
export const KEEP_TAGS = 3;
/** An image outside the newest three is removed only when it is older than this: a build that just found it cached is still starting. */
export const MIN_AGE_MS = 7 * 24 * 3600 * 1000;

/** Where the image keeps the tools it fetched: `<this>/linux-<arch>`, the image's own architecture (what AIM_BUNDLED_TOOLS_DIR names for the second pass). */
export const TOOLS_DIR = '/opt/aim-tools';

/**
 * What the fetch step runs from: the tools manifest and every script `tools-fetch.mjs` and `elf-needs.mjs` load (their import closure; scripts/lane-tools.test.mjs reads the
 * imports and pins this list to it). They are copied into the image for that one step and removed after, and they are in the tag's hash, so a change to the manifest or to
 * any of them is a new image and downloads everything again: which is why none of them may be a file that changes for reasons that are not the fetch's (the supervisor, the
 * lane's tool list, the licence scan: the conversion and the pin readers they were loaded for have small modules of their own). Why each is there:
 *   tools-manifest.json   what is fetched, from where, with which hash
 *   tools-fetch.mjs       the command
 *   tools-download.mjs    the https downloader, the retry and the SHA-256 checks
 *   tools-unpack.mjs      the system tar, gzip, xz, bzip2 and dpkg-deb runs, and the merge of a set
 *   tools-zip.mjs         rclone's zip, unpacked in JavaScript
 *   tools-manifest.mjs    the manifest's reader and rules, the marker and the paths
 *   tools-set-programs.mjs  the names a set's program folders hold, and the refusal
 *   tools-run.mjs         starts the system programs with a time-out
 *   tools-borrow.mjs, tools-runtime.mjs  the Windows runtime files (loaded by the fetch on every platform)
 *   pe-needs.mjs          the Windows import guard of the fetch, and plain-text.mjs its text helper
 *   printable.mjs         names out of an archive, made safe to print
 *   test-processes.mjs    the fetch lock's process identity, and cim-ticks.mjs the creation-time conversion it asks Windows with
 *   pin-readers.mjs       the Dockerfile and ASC MHL pins the manifest's checks read
 *   elf-needs.mjs         the floor check
 */
export const FETCH_FILES = [
  'scripts/tools-manifest.json',
  'scripts/cim-ticks.mjs',
  'scripts/elf-needs.mjs',
  'scripts/pe-needs.mjs',
  'scripts/pin-readers.mjs',
  'scripts/plain-text.mjs',
  'scripts/printable.mjs',
  'scripts/test-processes.mjs',
  'scripts/tools-borrow.mjs',
  'scripts/tools-download.mjs',
  'scripts/tools-fetch.mjs',
  'scripts/tools-manifest.mjs',
  'scripts/tools-run.mjs',
  'scripts/tools-runtime.mjs',
  'scripts/tools-set-programs.mjs',
  'scripts/tools-unpack.mjs',
  'scripts/tools-zip.mjs',
];

/**
 * What the packager layer runs from: the fetcher, the downloader it uses (and what that imports) and the pins module (the import closure of scripts/fetch-packager.mjs; scripts/lane-tools.test.mjs reads the imports and
 * pins this list to it). They are copied into the image for that one step, under /tmp/aim-packager, and removed after, and they are in the tag's hash: a pin bumped is a new image and fetches the archives again,
 * and nothing else that touches the packager (the build, its configuration) is.
 */
export const PACKAGER_FILES = ['scripts/fetch-packager.mjs', 'scripts/pin-readers.mjs', 'scripts/tools-download.mjs', 'scripts/tools-manifest.mjs', 'apps/desktop/packager-pins.mjs'];

/** Where the packager layer's files are put while it runs. */
const PACKAGER_DIR = '/tmp/aim-packager';

/** What the desktop app's tests need in the lane image besides the libraries of APP_LIBRARIES: a virtual display and the small X programs. */
export const DESKTOP_PACKAGES = ['xvfb', 'xauth', 'x11-utils'];

/**
 * The libraries and programs the Linux app loads or runs, as Debian 12 packages (the lane image is Debian 12): the libraries Electron loads (GTK 3, the notification and tray libraries, NSS, the
 * accessibility bus, the sound, print and graphics libraries, libsecret), `xdg-utils`, `perl` (exiftool's) and `udisks2` (drives). The list is the one the app smoke ran on while the app had a package,
 * unchanged: the image runs the app on what it has always had. The list was the Debian package's Depends (first alternatives), which went with the package; the AppImage of Sprint 20 revisits it.
 */
export const APP_LIBRARIES = ['libgtk-3-0', 'libnotify4', 'libnss3', 'libxss1', 'libxtst6', 'xdg-utils', 'libatspi2.0-0', 'libuuid1', 'libsecret-1-0', 'perl', 'udisks2', 'libcups2', 'libasound2', 'libgbm1'];

/** The files the image is built from, read from the tree the run tests, relative to the repo root. */
export const CONTEXT_FILES = [
  'Dockerfile',
  'scripts/ascmhl-requirements.txt',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'package.json',
  'packages/core/package.json',
  'apps/worker/package.json',
  'apps/web/package.json',
  'apps/desktop/package.json',
  ...FETCH_FILES,
  ...PACKAGER_FILES.filter((file) => !FETCH_FILES.includes(file)),
];

/**
 * The lane image's Dockerfile for the ASC MHL pin `ascmhlPin`. Two layers do the work and are cached apart: the tools (changes with the
 * repo Dockerfile's pins) and the dependencies (changes with the lockfile). The tool steps run in /w beside a copy of the repo's
 * Dockerfile (their pins) and the requirements file, which are removed after, so the run's `tar -xf -` as `node` can fill /w. The fetch is the next step, as root and
 * before `USER node`: its own layer, so a change to the manifest repeats it and not the apt installs.
 */
export function laneDockerfile(ascmhlPin, libraries = APP_LIBRARIES) {
  const tools = ['set -eu', ...toolSteps(ascmhlPin)].join(' && ');
  const packagerScripts = PACKAGER_FILES.filter((file) => file.startsWith('scripts/'));
  return [
    'FROM node:24-bookworm-slim',
    'WORKDIR /w',
    'COPY Dockerfile /w/Dockerfile',
    'COPY scripts/ascmhl-requirements.txt /w/scripts/ascmhl-requirements.txt',
    `RUN ${tools} && rm -rf /w/Dockerfile /w/scripts && corepack enable`,
    `COPY ${FETCH_FILES.join(' ')} /w/scripts/`,
    `RUN ${fetchSteps().join(' && ')}`,
    `RUN ${desktopAptStep(libraries)}`,
    'RUN chown node:node /w',
    `RUN mkdir -p ${PACKAGER_DIR}/scripts ${PACKAGER_DIR}/apps/desktop && chown -R node:node ${PACKAGER_DIR}`,
    'USER node',
    'ENV CYPRESS_INSTALL_BINARY=0 npm_config_update_notifier=false',
    `COPY --chown=node:node ${packagerScripts.join(' ')} ${PACKAGER_DIR}/scripts/`,
    `COPY --chown=node:node apps/desktop/packager-pins.mjs ${PACKAGER_DIR}/apps/desktop/`,
    `RUN node ${PACKAGER_DIR}/scripts/fetch-packager.mjs && rm -rf ${PACKAGER_DIR}`,
    'COPY --chown=node:node pnpm-lock.yaml pnpm-workspace.yaml package.json /w/',
    'COPY --chown=node:node packages/core/package.json /w/packages/core/',
    'COPY --chown=node:node apps/worker/package.json /w/apps/worker/',
    'COPY --chown=node:node apps/web/package.json /w/apps/web/',
    'COPY --chown=node:node apps/desktop/package.json /w/apps/desktop/',
    // The store is only the install's source: node_modules keep their hard links, so the layer does not carry both.
    'RUN corepack prepare --activate && pnpm install --frozen-lockfile && rm -rf /home/node/.local/share/pnpm/store',
    '',
  ].join('\n');
}

/**
 * The steps of the fetch layer, joined by `&&` so that a failing one ends the build: the folder for the image's own architecture, `tools:fetch --to` it (exit 0 only when
 * every tool of the manifest for that key is in place), the glibc floor over everything it holds (`elf-needs`: exit 1 for a program over the floor, one it cannot read or a
 * folder with no ELF file), readable by the `node` user, and the scripts gone.
 */
const fetchSteps = () => [
  'set -eu',
  `dir=${TOOLS_DIR}/linux-$(node -p process.arch)`,
  `mkdir -p ${TOOLS_DIR}`,
  'node /w/scripts/tools-fetch.mjs --to="$dir"',
  'node /w/scripts/elf-needs.mjs "$dir"',
  `chmod -R a+rX ${TOOLS_DIR}`,
  'rm -rf /w/scripts',
];

/**
 * The apt step for the desktop app: its own layer after the fetch of the tools, so that a change of the library list repeats it and nothing before it. `apt-get update` again (the tools layer's lists are
 * removed here, with this layer's own), the connections bounded (three retries, a 30 second time-out), the app's libraries and the display and X programs.
 */
const desktopAptStep = (libraries) => [
  'apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 update -qq >/dev/null',
  `DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 install -y -qq --no-install-recommends ${[...DESKTOP_PACKAGES, ...libraries].join(' ')} >/dev/null`,
  'rm -rf /var/lib/apt/lists/*',
].join(' && ');

const PIN_LINES = ['ARG RCLONE_VERSION=', 'ARG DNGLAB_VERSION=', 'ARG DNGLAB_SHA256_', 'ARG RESTIC_VERSION=', 'ARG RESTIC_SHA256_', 'ARG IMMICH_CLI_VERSION='];

/**
 * The repo Dockerfile reduced to the version pins the install steps read (their `ARG` lines). The lane image is keyed by, and built
 * from, this excerpt: an edit anywhere else in the Dockerfile (the web build, a comment) is not a reason to rebuild 0.75 GB.
 */
export function pinsDockerfile(dockerfile) {
  const pins = dockerfile.split('\n').filter((line) => PIN_LINES.some((prefix) => line.startsWith(prefix)));
  return `${pins.join('\n')}\n`;
}

/** `aim-lane-test:<12 hex>`: a hash of the lane Dockerfile and of every context file's content (a Map of path to text). */
export function laneTag(dockerfile, files) {
  const hash = createHash('sha256');
  hash.update(`${dockerfile}\0`);
  for (const file of CONTEXT_FILES) hash.update(`${file}\0${files.get(file) ?? ''}\0`);
  return `${LANE_REPO}:${hash.digest('hex').slice(0, 12)}`;
}

/** Epoch ms of docker's `CreatedAt` ("2026-11-11 13:54:30 +0000 GMT"), or NaN when it reads otherwise. */
export function createdAtMs(text) {
  const [day, time, offset] = text.trim().split(' ');
  if (day === undefined || time === undefined || offset === undefined || offset.length !== 5) return Number.NaN;
  return Date.parse(`${day}T${time}${offset.slice(0, 3)}:${offset.slice(3)}`);
}

/**
 * The tags to remove, given `docker image ls --format '{{.Repository}}:{{.Tag}}<TAB>{{.CreatedAt}}'` (newest first): the lane tags past
 * the newest `keep` that are also older than `minAgeMs` at `now`. A tag whose date cannot be read is kept.
 */
export function staleTags(listing, keep = KEEP_TAGS, now = Date.now(), minAgeMs = MIN_AGE_MS) {
  return listing
    .split('\n')
    .map((l) => l.split('\t'))
    .filter(([tag]) => tag.trim().startsWith(`${LANE_REPO}:`) && !tag.trim().endsWith(':<none>'))
    .slice(keep)
    .filter(([, created = '']) => now - createdAtMs(created) > minAgeMs)
    .map(([tag]) => tag.trim());
}

/** What the image for the git tree `tree` is made from: every context file as the tree has it, the Dockerfile text and the tag. Throws when git cannot show a file or the ASC MHL pin is missing. */
function laneInputs({ runSync, tree }) {
  const files = new Map();
  for (const file of CONTEXT_FILES) {
    const shown = runSync('git', ['show', `${tree}:${file}`]);
    if (shown.status !== 0) throw new Error(`git show ${tree}:${file} failed: ${shown.stderr || shown.error?.message}`);
    files.set(file, shown.stdout);
  }
  files.set('Dockerfile', pinsDockerfile(files.get('Dockerfile')));
  const pin = ascmhlVersion(files.get('scripts/ascmhl-requirements.txt'));
  if (pin === undefined) throw new Error('scripts/ascmhl-requirements.txt has no `ascmhl==<version>` pin');
  const dockerfile = laneDockerfile(pin);
  return { files, dockerfile, tag: laneTag(dockerfile, files) };
}

/**
 * The tag of the lane image for the git tree `tree`, when that image is already on this machine: asks docker only whether it is there (`docker image inspect`) and never builds, lists, removes or pulls. Throws, with
 * the way to make it, when it is not. For the commands that must not use a network (`preflight:linux-app --app`).
 */
export function laneImageHere({ runner, tree }) {
  const { tag } = laneInputs({ runSync: runner.runSync, tree });
  if (runner.runSync('docker', ['image', 'inspect', tag], { stdio: 'ignore' }).status !== 0) {
    throw new Error(`the lane image ${tag} is not on this machine, and this command builds nothing and pulls nothing: make it with \`corepack pnpm preflight:lane\` or one whole \`corepack pnpm preflight:linux-app\``);
  }
  return tag;
}

/**
 * Makes sure the lane image for the git tree `tree` (scripts/working-tree.mjs) exists, building it when it does not; resolves with its tag. `runner` is
 * scripts/run.mjs's (`runSync`, `run`). Throws when git, docker or the build fails.
 */
export async function ensureLaneImage({ runner, tree, log = console.log, now = Date.now() }) {
  const { runSync, run } = runner;
  const { files, dockerfile, tag } = laneInputs({ runSync, tree });
  if (runSync('docker', ['image', 'inspect', tag], { stdio: 'ignore' }).status === 0) {
    log(`lane image ${tag} is cached`);
  } else {
    log(`lane image ${tag} is not here: building it (the tools download once; later runs find it cached)`);
    const ctx = await mkdtemp(path.join(tmpdir(), 'aim-lane-ctx-'));
    try {
      await Promise.all(
        [...files].map(async ([file, text]) => {
          await mkdir(path.join(ctx, path.dirname(file)), { recursive: true });
          await writeFile(path.join(ctx, file), text);
        }),
      );
      await writeFile(path.join(ctx, 'lane.Dockerfile'), dockerfile);
      const { code } = await run('docker', ['build', '-t', tag, '-f', path.join(ctx, 'lane.Dockerfile'), ctx]);
      if (code !== 0) throw new Error(`docker build of ${tag} failed with exit ${code}`);
    } finally {
      await rm(ctx, { recursive: true, force: true });
    }
  }
  // An image a container uses cannot be removed, and one outside the newest three goes only after a week (MIN_AGE_MS), so another
  // build's run on this host is safe from this.
  const listed = runSync('docker', ['image', 'ls', LANE_REPO, '--format', '{{.Repository}}:{{.Tag}}\t{{.CreatedAt}}']);
  for (const old of staleTags(listed.stdout ?? '', KEEP_TAGS, now).filter((t) => t !== tag)) {
    if (runSync('docker', ['image', 'rm', old], { stdio: 'ignore' }).status === 0) log(`removed the old lane image ${old}`);
  }
  return tag;
}
