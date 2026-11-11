#!/usr/bin/env node
// Linux parity run for the Jenkins stages that a Windows checkout cannot prove:
// pipes `git archive HEAD` (the COMMITTED tree, never the working copy) into a
// node:24-bookworm-slim container, installs with the frozen lockfile, then runs
// lint, typecheck, the scripts' node:test specs and the coverage suite as the
// unprivileged `node` user so the POSIX-only tests (chmod 000, symlink creation,
// 0o600 token mode, start.mjs signal forwarding) and exiftool-vendored's Perl
// binary actually execute. Nothing is mounted from the
// host, so the host's node_modules and SQLite files are never touched.
//
//   corepack pnpm preflight:linux            # uses node:24-bookworm-slim
//   PREFLIGHT_IMAGE=node:24-bookworm corepack pnpm preflight:linux
import console from 'node:console';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { URL } from 'node:url';
import { runner } from './run.mjs';

const image = process.env.PREFLIGHT_IMAGE ?? 'node:24-bookworm-slim';

// Both children start through run.mjs's `start`, like every other runner's commands: a bare command name
// in a literal spawn call is Sonar's S4036 (SW-A-19).
const { start } = runner(path.join(import.meta.dirname, '..'), process.env);

// The reference ASC MHL tool (PyPI `ascmhl`) and its dependencies are pinned, with hashes, in
// scripts/ascmhl-requirements.txt (R506), whose top pin is the release whose schemas are vendored under
// apps/worker/test/fixtures/ascmhl/ (see its README). Installed in the container only, with
// `pip install --require-hashes`; the version is read from that file so the lane can check what it installed.
const ASCMHL_VERSION = /^ascmhl==(\d[\w.]{0,15}) /m.exec(
  readFileSync(new URL('ascmhl-requirements.txt', import.meta.url), 'utf8'),
)?.[1];
if (ASCMHL_VERSION === undefined) {
  console.error('scripts/ascmhl-requirements.txt has no `ascmhl==<version>` pin');
  process.exit(1);
}

// perl: exiftool-vendored runs the Perl exiftool on Linux and slim ships perl-base only.
// rclone: the rcd and rclone exporter integration tests skip without it, so they run against
// the release the image ships (R166): the version comes from the archived Dockerfile's
// `ARG RCLONE_VERSION=` line, the binary from rclone's official download for this architecture.
// python3 + a venv at /opt/ascmhl: the ASC MHL writer's tests run the reference tool's `ascmhl-debug verify`
// (the PyPI package has no `ascmhl verify`; the command is on its debug entry point) and skip without it.
// Debian's python3 is externally managed, so the package goes into a venv and its entry points are linked into PATH.
// The venv installs from the hashed requirements file in the archive (`--require-hashes`: a package whose hash changed
// upstream fails the lane instead of floating in), then the lane checks the version it got.
// ffmpeg (Debian bookworm's 5.1, the image's own): the video transform's lane generates clips and runs it for real (R534).
// libheif-examples (Debian bookworm's libheif 1.15, the image's own): heif-convert, which the HEIC/HEIF transform runs, and
// heif-enc, which its lane uses to make the HEIC files it converts (R534, R535).
// hugin-tools (align_image_stack and the panorama's chain, pto_gen to hugin_executor), enfuse and enblend (Debian bookworm's, the image's own): the HDR
// and panorama transforms' lanes run them for real (R534).
// dnglab: the DNG transform's lane suite runs the release the image ships (R541, R534): the version and the .deb's SHA-256 come from the
// archived Dockerfile's `ARG DNGLAB_VERSION=` and `ARG DNGLAB_SHA256_<ARCH>=` lines, the .deb from the project's release page, checked
// with `sha256sum -c` before dpkg-deb unpacks the binary. The lane runs on whichever architecture Docker gives it.
// restic: the Restic exporter's lane suite runs the release the image ships (R598, R534): the version and the .bz2's SHA-256 come from the
// archived Dockerfile's `ARG RESTIC_VERSION=` and `ARG RESTIC_SHA256_<ARCH>=` lines, the binary from the project's release page, checked with
// `sha256sum -c` before bzip2 unpacks it (bzip2 is on the apt line above for that). The lane runs on whichever architecture Docker gives it.
// make g++ (python3 is above): the toolchain node-gyp falls back to when better-sqlite3's prebuilt download fails (R554).
// CYPRESS_INSTALL_BINARY=0: no component tests run here, so skip the binary download
// (typecheck only needs the npm package's types).
const inContainer = [
  'set -eu',
  'mkdir -p /w && cd /w && tar -xf -',
  'apt-get update -qq >/dev/null',
  'DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends perl ca-certificates curl unzip git python3 python3-venv ffmpeg libheif-examples hugin-tools enfuse enblend bzip2 make g++ >/dev/null',
  'RCLONE_VERSION=$(sed -n "s/^ARG RCLONE_VERSION=//p" Dockerfile)',
  'test -n "$RCLONE_VERSION"',
  'curl -fsSL -o /tmp/rclone.zip "https://downloads.rclone.org/v$RCLONE_VERSION/rclone-v$RCLONE_VERSION-linux-$(dpkg --print-architecture).zip"',
  'unzip -q -j -o /tmp/rclone.zip "*/rclone" -d /usr/local/bin',
  'chmod 755 /usr/local/bin/rclone',
  'rclone version | head -n 1',
  // dnglab, by the Dockerfile's pin (the same download the image's `dnglab` stage makes). A version or hash that is not there fails the lane.
  'DNGLAB_VERSION=$(sed -n "s/^ARG DNGLAB_VERSION=//p" Dockerfile)',
  'DNGLAB_ARCH=$(dpkg --print-architecture)',
  'DNGLAB_SHA256=$(sed -n "s/^ARG DNGLAB_SHA256_$(echo $DNGLAB_ARCH | tr a-z A-Z)=//p" Dockerfile)',
  'test -n "$DNGLAB_VERSION" && test -n "$DNGLAB_SHA256"',
  'curl -fsSL -o /tmp/dnglab.deb "https://github.com/dnglab/dnglab/releases/download/v$DNGLAB_VERSION/dnglab_$DNGLAB_VERSION-1_$DNGLAB_ARCH.deb"',
  'echo "$DNGLAB_SHA256  /tmp/dnglab.deb" | sha256sum -c -',
  'dpkg-deb -x /tmp/dnglab.deb /tmp/dnglab',
  'install -m 755 /tmp/dnglab/usr/bin/dnglab /usr/local/bin/dnglab',
  // The DNG lane skips without dnglab: fail the lane loudly instead, on the pinned version.
  'dnglab --version | grep -qx "dnglab $DNGLAB_VERSION"',
  // restic, by the Dockerfile's pin (the same release the image copies from restic/restic). A version or hash that is not there fails the lane.
  'RESTIC_VERSION=$(sed -n "s/^ARG RESTIC_VERSION=//p" Dockerfile)',
  'RESTIC_ARCH=$(dpkg --print-architecture)',
  'RESTIC_SHA256=$(sed -n "s/^ARG RESTIC_SHA256_$(echo $RESTIC_ARCH | tr a-z A-Z)=//p" Dockerfile)',
  'test -n "$RESTIC_VERSION" && test -n "$RESTIC_SHA256"',
  'curl -fsSL -o /tmp/restic.bz2 "https://github.com/restic/restic/releases/download/v$RESTIC_VERSION/restic_${RESTIC_VERSION}_linux_$RESTIC_ARCH.bz2"',
  'echo "$RESTIC_SHA256  /tmp/restic.bz2" | sha256sum -c -',
  'bzip2 -dc /tmp/restic.bz2 > /usr/local/bin/restic',
  'chmod 755 /usr/local/bin/restic',
  // The restic lane skips without restic: fail the lane loudly instead, on the pinned version.
  'restic version | grep -q "^restic $RESTIC_VERSION "',
  // The video lane skips without ffmpeg: fail the lane loudly instead.
  'ffmpeg -version | head -n 1',
  'ffprobe -version >/dev/null',
  // The HEIC lane skips without heif-convert and heif-enc: fail the lane loudly instead. libheif 1.15's tools have no
  // --version (they print their usage and exit 0), so ask what the lane relies on: an HEVC decoder and encoder.
  'dpkg-query -W libheif-examples',
  'heif-convert --list-decoders | grep -q libde265',
  'heif-enc --list-encoders | grep -q x265',
  // The HDR lane skips without align_image_stack and enfuse: fail the lane loudly instead. align_image_stack has no --version
  // (it prints its usage with -h and exits 0), so ask for that and for its name; enfuse prints "enfuse x.y".
  'align_image_stack -h | grep -q "align_image_stack: align overlapping images"',
  'enfuse --version | head -n 1 | grep -q "^enfuse "',
  // The panorama lane skips without Hugin's chain and enblend: fail the lane loudly instead. hugin_executor exits 255 for its help
  // (it wants a project), so only its presence is asked; the others print their usage with -h and exit 0.
  'command -v hugin_executor',
  'pto_gen -h | grep -q "pto_gen: generate project file from images"',
  'cpfind --version | head -n 1 | grep -q "^Hugin.s cpfind "',
  'cpclean -h | grep -q "cpclean: remove wrong control points"',
  'autooptimiser -h | grep -q "autooptimiser: optimize image positions"',
  'pano_modify -h | grep -q "pano_modify: change output parameters"',
  'enblend --version | head -n 1 | grep -q "^enblend "',
  'python3 -m venv /opt/ascmhl',
  '/opt/ascmhl/bin/pip install -q --disable-pip-version-check --require-hashes -r scripts/ascmhl-requirements.txt',
  `/opt/ascmhl/bin/pip show ascmhl | grep -qx 'Version: ${ASCMHL_VERSION}'`,
  'ln -s /opt/ascmhl/bin/ascmhl /opt/ascmhl/bin/ascmhl-debug /usr/local/bin/',
  'ascmhl --version',
  // The writer's reference cases skip without `ascmhl-debug`: fail the lane loudly instead of skipping them.
  'ascmhl-debug verify --help >/dev/null',
  'corepack enable && corepack prepare --activate',
  'CYPRESS_INSTALL_BINARY=0 pnpm install --frozen-lockfile',
  'pnpm lint',
  'pnpm -r --if-present typecheck',
  'chown -R node:node /w',
  'su node -c "cd /w && HOME=/home/node pnpm test:scripts"',
  'su node -c "cd /w && HOME=/home/node pnpm test:ci"',
].join(' && ');

const archive = start('git', ['archive', '--format=tar', 'HEAD'], { stdio: ['ignore', 'pipe', 'inherit'] });
const docker = start('docker', ['run', '--rm', '-i', image, 'sh', '-c', inContainer], {
  stdio: ['pipe', 'inherit', 'inherit'],
});

archive.stdout.pipe(docker.stdin);
archive.on('exit', (code) => {
  if (code !== 0) {
    console.error(`git archive exited with ${code}`);
    docker.kill();
    process.exitCode = 1;
  }
});
docker.on('error', (err) => {
  console.error(`docker could not start: ${err.message}`);
  process.exitCode = 1;
});
docker.on('exit', (code) => {
  console.log(
    code === 0
      ? `preflight:linux PASSED (${image})`
      : `preflight:linux FAILED with exit ${code} (${image})`,
  );
  process.exitCode = code ?? 1;
});
