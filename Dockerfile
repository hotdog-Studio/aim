# AIM image (spec "Deployment"): the Next standalone server for the web, one bundled file for the
# worker, both started by scripts/start.mjs under tini. Build and run: docs/deploy.md.
#
#   docker build -t aim .
#   docker build -t aim --build-arg APP_VERSION=1.7.3 --build-arg NEXT_PUBLIC_APP_VERSION=1.7.3 .

# The rclone release the image ships: the official static build, newer than Debian's package.
# The one place it is pinned: scripts/preflight-linux.mjs reads this line and runs the rclone
# suites against the same release. Bump it on purpose (docs/deploy.md).
ARG RCLONE_VERSION=1.75.2

# The dnglab release the image ships (the DNG conversion transform): the project's own static build, which Debian does not
# package. Pinned three ways, each on one line because scripts/preflight-linux.mjs reads them with sed (R541): the release,
# and the SHA-256 of its amd64 and arm64 .deb. Bump all three together on purpose (docs/deploy.md has the commands); the
# hashes are those of the files on the release page. The release pipeline builds amd64 on the controller and arm64 on a Raspberry Pi agent; the first arm64 build ran on the Pi in Jenkins build 3 and passed this hash check natively (`dnglab_0.8.0-1_arm64.deb: OK`); before that it had been checked only once, under emulation, when the pin was made (docs/deploy.md).
ARG DNGLAB_VERSION=0.8.0
ARG DNGLAB_SHA256_AMD64=8d21eebdf827a45e6ca10229c68f241830f37826cbbf9a1ee17cced27d60d1c1
ARG DNGLAB_SHA256_ARM64=5cf649d521aadebf7922b503dce3f5ea77334bf89ed4cc53f1031f119cbc57f6

# The restic release the image ships (the Restic exporter): the official static build, taken from the project's own image. Pinned
# the same way as dnglab (R541, R598), each on one line because scripts/preflight-linux.mjs reads them with sed: the release, and the
# SHA-256 of its linux amd64 and arm64 .bz2 on the release page (SHA256SUMS), which the lane downloads and checks before it runs the
# suites. The image copies the binary from restic/restic:<release>. Bump all three together on purpose (docs/deploy.md has the commands).
ARG RESTIC_VERSION=0.19.1
ARG RESTIC_SHA256_AMD64=f415415624dcc452f2a02b8c33641791a8c6d6d3b65bbb3543fcf9a25151585c
ARG RESTIC_SHA256_ARM64=a5f64aaab53d51e311fa3829124c5b703f2d14cf187d8640b6be3b2b49376465

# The @immich/cli release the image ships (the immich-cli exporter's fallback). AIM carries the CLI itself as an exact-version dependency of
# the worker (apps/worker/package.json, D74), which is the copy it runs; this line is the same release, and scripts/lane-tools.test.mjs
# fails when the two or the lockfile differ. scripts/lane-tools.mjs reads this line with sed and installs the same release in the
# real-tool lane (Task 171), whose immich-cli suite runs the real CLI. Bump it on purpose, with the Immich server major the project
# targets, and the worker's dependency with it (docs/deploy.md).
ARG IMMICH_CLI_VERSION=3.3.5

FROM rclone/rclone:${RCLONE_VERSION} AS rclone

# ── restic: the project's image holds the static binary at /usr/bin/restic ──
FROM restic/restic:${RESTIC_VERSION} AS restic

# ── dnglab: download the release's .deb for this architecture, refuse it unless its SHA-256 matches, unpack the binary ──
FROM debian:bookworm-slim AS dnglab
ARG DNGLAB_VERSION
ARG DNGLAB_SHA256_AMD64
ARG DNGLAB_SHA256_ARM64
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
RUN arch="$(dpkg --print-architecture)" \
 && case "$arch" in \
      amd64) sha="$DNGLAB_SHA256_AMD64" ;; \
      arm64) sha="$DNGLAB_SHA256_ARM64" ;; \
      *) echo "dnglab publishes no .deb for $arch" >&2; exit 1 ;; \
    esac \
 && deb="dnglab_${DNGLAB_VERSION}-1_${arch}.deb" \
 && curl -fsSL -o "/tmp/$deb" "https://github.com/dnglab/dnglab/releases/download/v${DNGLAB_VERSION}/$deb" \
 && echo "$sha  /tmp/$deb" | sha256sum -c - \
 && dpkg-deb -x "/tmp/$deb" /out

# ── deps: the workspace's dependencies, cached until a manifest or the lockfile changes ──────────
FROM node:24-bookworm-slim AS deps
WORKDIR /app
# better-sqlite3, sharp and @node-rs/argon2 install prebuilt linux binaries. The toolchain below is the
# fallback for better-sqlite3 only: its postinstall downloads a prebuilt from GitHub release assets and
# compiles from source when that fails (R554). Only the build stages have it; the runtime image does not.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/core/package.json packages/core/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
# The desktop shell's manifest: a frozen install needs every workspace manifest, but the image never builds or runs the shell, so its
# development dependencies (electron, electron-builder and what they bring) are left out by the filter below.
COPY apps/desktop/package.json apps/desktop/
# CYPRESS_INSTALL_BINARY=0: the image never runs Cypress, so its binary is not downloaded.
RUN corepack enable && corepack prepare --activate \
 && CYPRESS_INSTALL_BINARY=0 pnpm install --frozen-lockfile --filter '!@aim/desktop'

# ── build: web standalone output, the worker bundle and the worker's production node_modules ────
FROM deps AS build
ENV NEXT_TELEMETRY_DISABLED=1
COPY . .
# Next inlines NEXT_PUBLIC_* at build time; empty shows as "dev".
ARG NEXT_PUBLIC_APP_VERSION=
ENV NEXT_PUBLIC_APP_VERSION=$NEXT_PUBLIC_APP_VERSION
RUN pnpm --filter @aim/web build
RUN pnpm --filter @aim/worker build
# --legacy: pnpm 10's deploy otherwise wants inject-workspace-packages, which would stop dev
# from seeing @aim/core edits live. --prod leaves tsup, msw and the other dev tools behind.
# The deploy re-runs better-sqlite3's install; when its prebuilt download fails, node-gyp compiles here
# (R554). Keep only the compiled module, as the prebuilt path would: the objects, makefiles and the
# static sqlite3.a (about 18 MB) must not ship in the runtime layer.
RUN pnpm --filter @aim/worker deploy --prod --legacy /out/worker \
 && find /out/worker/node_modules/.pnpm -path '*/better-sqlite3/build/*' -type f \
      ! -path '*/build/Release/better_sqlite3.node' -delete \
 && find /out/worker/node_modules/.pnpm -path '*/better-sqlite3/build/*' -depth -type d -empty -delete

# ── runtime ──────────────────────────────────────────────────────────────────────────────────────
FROM node:24-bookworm-slim
ARG IMMICH_CLI_VERSION
# util-linux: lsblk, blkid, mount, umount, blockdev (--setro before every card mount, Task 153). perl: exiftool (slim ships perl-base only).
# ffmpeg: video thumbnails and the video transform. No HEIC tool: the HEIC/HEIF transform decodes with the built-in
# libheif-js decoder (D114). hugin-tools: align_image_stack, and enfuse: the HDR merge transform (Debian bookworm's
# packages are `hugin-tools` and `enfuse`; there is no `enblend-enfuse`). hugin-tools also holds the panorama's chain
# (pto_gen ... hugin_executor), which blends with enblend, a package of its own. gphoto2: PTP/MTP cameras. tini: PID 1, reaps
# and forwards signals.
# ca-certificates: rclone's TLS to cloud remotes (Node carries its own CA bundle, Go does not).
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates util-linux exfatprogs perl ffmpeg hugin-tools enfuse enblend gphoto2 tini \
 && rm -rf /var/lib/apt/lists/*
COPY --from=rclone /usr/local/bin/rclone /usr/local/bin/rclone
COPY --from=restic /usr/bin/restic /usr/local/bin/restic
COPY --from=dnglab /out/usr/bin/dnglab /usr/local/bin/dnglab
# `immich` on PATH: AIM runs the copy inside the worker (node_modules/@immich/cli), which is found before PATH, so this global install is
# for a person who runs `docker exec <container> immich`. /config exists before the worker's first start, so a web request that comes first (no volume mounted) finds no schema and answers
# 503 instead of failing to open the database.
RUN npm install -g "@immich/cli@${IMMICH_CLI_VERSION}" && npm cache clean --force \
 && mkdir -p /config
WORKDIR /app
ARG APP_VERSION=
ENV NODE_ENV=production PORT=8000 HOSTNAME=0.0.0.0 AIM_WORKER_URL=http://127.0.0.1:8001 \
    AIM_CONFIG_DIR=/config NEXT_TELEMETRY_DISABLED=1 APP_VERSION=$APP_VERSION
COPY --from=build /app/apps/web/.next/standalone ./web
COPY --from=build /app/apps/web/.next/static ./web/apps/web/.next/static
COPY --from=build /app/apps/web/public ./web/apps/web/public
COPY --from=build /out/worker ./worker
COPY scripts/start.mjs scripts/web-entry.mjs ./
EXPOSE 8000
ENTRYPOINT ["tini", "--"]
# worker/dist/main.mjs + web-entry.mjs (which loads web/apps/web/server.js)
CMD ["node", "start.mjs"]
HEALTHCHECK CMD node -e "fetch('http://localhost:8000/api/health').then(r=>process.exit(r.ok?0:1))"
