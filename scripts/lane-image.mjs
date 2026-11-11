// The cached image of the real-tool lane (Task 171, D25): node:24-bookworm-slim with every tool of scripts/lane-tools.mjs installed
// (rclone, restic, dnglab, the Immich CLI, ffmpeg, libheif, Hugin, enfuse, enblend, the ASC MHL reference tool, Perl for exiftool) and
// the workspace's dependencies installed for the unprivileged `node` user, so a run only has to extract the tree and start the suites.
// Tagged `aim-lane-test:<hash>` where the hash covers the lane's Dockerfile text and every file the image is built from (the repo's
// Dockerfile for the version pins, the ASC MHL requirements, the lockfile and the manifests): a bump of any pin or dependency builds a
// new image, anything else finds the old one, and the three newest tags are kept so the Docker host's disk does not fill.
//
// The pure parts (the Dockerfile, the tag, which tags are stale) are exported for scripts/lane-image.test.mjs; `ensureLaneImage` is the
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
];

/**
 * The lane image's Dockerfile for the ASC MHL pin `ascmhlPin`. Two layers do the work and are cached apart: the tools (changes with the
 * repo Dockerfile's pins) and the dependencies (changes with the lockfile). The tool steps run in /w beside a copy of the repo's
 * Dockerfile (their pins) and the requirements file, which are removed after, so the run's `tar -xf -` as `node` can fill /w.
 */
export function laneDockerfile(ascmhlPin) {
  const tools = ['set -eu', ...toolSteps(ascmhlPin)].join(' && ');
  return [
    'FROM node:24-bookworm-slim',
    'WORKDIR /w',
    'COPY Dockerfile /w/Dockerfile',
    'COPY scripts/ascmhl-requirements.txt /w/scripts/ascmhl-requirements.txt',
    `RUN ${tools} && rm -rf /w/Dockerfile /w/scripts && corepack enable`,
    'RUN chown node:node /w',
    'USER node',
    'ENV CYPRESS_INSTALL_BINARY=0 npm_config_update_notifier=false',
    'COPY --chown=node:node pnpm-lock.yaml pnpm-workspace.yaml package.json /w/',
    'COPY --chown=node:node packages/core/package.json /w/packages/core/',
    'COPY --chown=node:node apps/worker/package.json /w/apps/worker/',
    'COPY --chown=node:node apps/web/package.json /w/apps/web/',
    // The store is only the install's source: node_modules keep their hard links, so the layer does not carry both.
    'RUN corepack prepare --activate && pnpm install --frozen-lockfile && rm -rf /home/node/.local/share/pnpm/store',
    '',
  ].join('\n');
}

/** `aim-lane-test:<12 hex>`: a hash of the lane Dockerfile and of every context file's content (a Map of path to text). */
export function laneTag(dockerfile, files) {
  const hash = createHash('sha256');
  hash.update(`${dockerfile}\0`);
  for (const file of CONTEXT_FILES) hash.update(`${file}\0${files.get(file) ?? ''}\0`);
  return `${LANE_REPO}:${hash.digest('hex').slice(0, 12)}`;
}

/** The tags to remove, given `docker image ls` output (one `repo:tag` per line, newest first): all but the newest `keep` lane tags. */
export function staleTags(listing, keep = KEEP_TAGS) {
  const tags = listing
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith(`${LANE_REPO}:`) && !l.endsWith(':<none>'));
  return tags.slice(keep);
}

/**
 * Makes sure the lane image for the git tree `tree` (scripts/working-tree.mjs) exists, building it when it does not; resolves with its tag. `runner` is
 * scripts/run.mjs's (`runSync`, `run`). Throws when git, docker or the build fails.
 */
export async function ensureLaneImage({ runner, tree, log = console.log }) {
  const { runSync, run } = runner;
  const files = new Map();
  for (const file of CONTEXT_FILES) {
    const shown = runSync('git', ['show', `${tree}:${file}`]);
    if (shown.status !== 0) throw new Error(`git show ${tree}:${file} failed: ${shown.stderr || shown.error?.message}`);
    files.set(file, shown.stdout);
  }
  const pin = ascmhlVersion(files.get('scripts/ascmhl-requirements.txt'));
  if (pin === undefined) throw new Error('scripts/ascmhl-requirements.txt has no `ascmhl==<version>` pin');
  const dockerfile = laneDockerfile(pin);
  const tag = laneTag(dockerfile, files);
  if (runSync('docker', ['image', 'inspect', tag], { stdio: 'ignore' }).status === 0) {
    log(`lane image ${tag} is cached`);
  } else {
    log(`lane image ${tag} is not here: building it (the tools download once; later runs find it cached)`);
    const ctx = await mkdtemp(path.join(tmpdir(), 'aim-lane-ctx-'));
    try {
      for (const [file, text] of files) {
        await mkdir(path.join(ctx, path.dirname(file)), { recursive: true });
        await writeFile(path.join(ctx, file), text);
      }
      await writeFile(path.join(ctx, 'lane.Dockerfile'), dockerfile);
      const { code } = await run('docker', ['build', '-t', tag, '-f', path.join(ctx, 'lane.Dockerfile'), ctx]);
      if (code !== 0) throw new Error(`docker build of ${tag} failed with exit ${code}`);
    } finally {
      await rm(ctx, { recursive: true, force: true });
    }
  }
  // An image a running container uses cannot be removed, so another build's run on this host is safe from this.
  const listed = runSync('docker', ['image', 'ls', LANE_REPO, '--format', '{{.Repository}}:{{.Tag}}']);
  for (const old of staleTags(listed.stdout ?? '').filter((t) => t !== tag)) {
    if (runSync('docker', ['image', 'rm', old], { stdio: 'ignore' }).status === 0) log(`removed the old lane image ${old}`);
  }
  return tag;
}
