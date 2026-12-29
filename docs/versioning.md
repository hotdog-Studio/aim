# Versioning and releases

Written 2026-10-25. The release mechanics (tag first, then the image, one build at a time) are the same as
other projects; the number itself follows AIM's sprint plan.

## The number

Every green build of `main`, and of the current sprint's branch, has a `1.<sprint>.<patch>` number, derived by
`scripts/ci-version.sh`:

| part | where it comes from |
|---|---|
| MAJOR | pinned to `1` (`EXPECTED_MAJOR` in the script; the script refuses any other value) |
| MINOR | the sprint number: the root `package.json` `version` is `1.<sprint>.0` and the first commit of each sprint bumps it (sprint 0 gives `1.0.0`, sprint 1 gives `1.1.0`, …). The workspace packages (`packages/core`, `apps/worker`, `apps/web` and `apps/desktop`) carry the same value |
| PATCH | the newest reachable `v1.<sprint>.*` git tag plus one, or `0` for the sprint's first build |

Commit prefixes (`feat`, `fix`, …) are still required by convention but no longer move the number. One
step per build. HEAD sitting exactly on the newest tag of its sprint rebuilds that release under the same
number. **Tags are the source of truth for the patch**: nothing is written back to the repo by CI, and the
tag is pushed by the CI only after a green build — FIRST, before anything is published under that number,
so a failure after it leaves a gap, never a duplicate. Never push a `v*` tag by hand. Locally,
`bash scripts/ci-version.sh` prints what the next build will be called and `--base` the tag it counts from
(`(none)` before a sprint's first release).

### Which builds release

The decision is `scripts/ci-release.mjs`, tested under `corepack pnpm test:scripts`. A green build releases when
its branch is `main`, or `sprint-<N>/<name>` with `<N>` equal to the root `package.json` minor (so
`sprint-13/pro-devices` releases while the minor is 13). Any other branch (`feature/x`, `release-1.9.1`), and a
sprint branch of another sprint, skips the Release stage, and the build log says why. A build releases only when its result is
SUCCESS: an UNSTABLE one, such as a loop stage that was skipped on a releasing branch or a missing checkout credential,
pushes no tag and no image. Nothing is minted for it, so the next green build takes the same number. One sprint branch
releases at a time. `main`, still on the previous minor until the sprint's end, mints its own numbers; when it
fast-forwards to the sprint branch, its build lands on the branch's last tag and rebuilds that release under
the same number, now pushing `:latest`.

History: the repo was seeded with `v0.1.0` on the first pipeline commit under an earlier scheme. That tag
is ignored by the sprint scheme (wrong prefix) and stays as a record.

## The GitHub release

Every green build of `main` that released with the platform work (the stage `GitHub release`, after the archive and the arm64 push; `scripts/github-release.mjs`, tested by `scripts/github-release.test.mjs`)
publishes the GitHub release "AIM <version>" of its tag `v<version>` on `hotdog-Studio/aim`: a normal release in the end, neither a draft nor a pre-release. **A sprint branch's release makes none**, so the apps never find a release of a branch: the desktop apps update only from releases of `main` ([Updates of the desktop apps](deploy.md#updates-of-the-desktop-apps)).

**The eight files.** The build attaches, in this order, the Windows installer `AIM-<version>-win-x64-setup.exe`, the zip `AIM-<version>-win-x64.zip`, the x64 AppImage `AIM-<version>-linux-x86_64.AppImage`, the arm64 AppImage `AIM-<version>-linux-arm64.AppImage`, the three update files the installed apps read (`latest.yml` for the installer, `latest-linux.yml` for the x64 AppImage and `latest-linux-arm64.yml` for the arm64 one) and `SHA256SUMS` (the SHA-256 of each of the seven other files, `<sha256>  <name>`, two spaces, sorted by name, the same file as the build page's archive; check with `sha256sum -c SHA256SUMS --ignore-missing`). The update files carry each program's version, file name and SHA-512 (an AppImage's file also carries its size and the size of the block map inside the AppImage, which the updater needs to download only the parts that changed; the installer's file has neither, because the installer is built without a blockmap), and are what an installed app trusts with the HTTPS release itself. They are checked twice, against their programs: where each lane makes them and where the controller gathers them (`scripts/ci-desktop.mjs`). The Download table in the body lists only the four programs.

**A draft first.** A new release is made as a draft, which nobody sees and no updater reads, and is published only when every file is on it: an updater that found a release with a file missing would be worse than none. A failure before the publish deletes the draft; a stop of the whole script leaves it, and the next run deletes the drafts of its tag before it makes its own. A release of the tag that is already published (a rebuild of the same commit) is found by its tag, and **its files are left as they are**: a rebuild makes other bytes, and a file that people and apps have downloaded and checked is never replaced or deleted. The rebuild writes the release notes again and attaches only a file the release lacks (that file alone, with no draft); a release that lacks nothing gets no upload. The one thing it deletes is an asset whose upload never finished (GitHub shows such an asset, but it has no bytes to download): that asset is deleted and its file is attached again. The notes of a published release keep the size and SHA-256 that it published for each file it holds, so the notes never name a hash that its file does not have; when a row cannot be read from them the notes are left as they are, and the run says so. Jenkins' archive and the private registry then hold the rebuild's own bytes, while GitHub keeps the first build's. The body is written from:

1. the hand-written "what's new" of the version's minor, `docs/release-notes/1.<minor>.md` (one file per sprint, written before the sprint merges; `scripts/github-release.test.mjs` fails when the root `package.json`'s minor has no file or an empty one, so `main` can never release without it);
2. a download table (file, size in MB, SHA-256, the four programs only), a line about SmartScreen (the installer is unsigned) and how to check a download with `SHA256SUMS`;
3. short install and upgrade notes (Windows, Linux and Docker), linking [deploy.md](deploy.md) and [operations.md](operations.md) at the tag;
4. when the images were published for this release (the stage `GitHub images`, below; the stage hands `scripts/github-release.mjs` the image's name in `GHCR_IMAGE`), a `## Docker` section with `docker pull ghcr.io/hotdog-studio/aim:<version>`, which platforms it covers and a link to [deploy.md](deploy.md) at the tag; without it the install notes say that no prebuilt image is published;
5. `## Changes`: a link to `CHANGELOG.md` at the tag, the compare link from the previous release's tag, and every commit since it (merge commits left out) in a collapsed `<details>` list, cut with "… and N more (see the compare link)" before GitHub's limit of 125,000 characters. The previous release is the newest release GitHub lists other than this tag's own; with none, `v1.18.6`, the last version `main` carried before the desktop app.

The CHANGELOG is not the body: its 1.19 section alone is over GitHub's limit. A rebuild of a tagged commit finds the release of the tag and writes its body again; it leaves the files alone and attaches only the ones that are missing.

**The credential.** The credential named by the CI's global setting `AIM_GITHUB_CREDENTIALS_ID` (no default; Username with password, where the password is a GitHub token that may write releases of `hotdog-Studio/aim`). The token reaches the script as the environment variable `GITHUB_TOKEN`
and is never printed. When the credential is missing, or GitHub answers 401, 403 or 404 to it, the stage says "GitHub release SKIPPED" in the console and in the build description and the build stays green: the tag, the images and the archive are the release, the GitHub release is its notice. Any other failure (GitHub unreachable, a file that is not right) makes the build UNSTABLE, takes nothing back and says why; run the build again on the same commit to make the release. When the archive or the arm64 push failed, the stage does not run (the Release verdict says what is missing).

## The images on GitHub

A green build of `main` that released with the platform work publishes its Docker images on GitHub's container registry, in the stage `GitHub images` (after the arm64 push, before the GitHub release; `scripts/ci-ghcr.mjs`, tested by `scripts/ci-ghcr.test.mjs`). The image is `ghcr.io/hotdog-studio/aim`; `:<version>` and `:latest` are each one multi-platform tag that holds the linux/amd64 and the linux/arm64 image. They are made from `:<version>-amd64` and `:<version>-arm64`, which are pushed to the same repository first and stay there; there is no minor-version tag and no commit tag. The script logs in with a Docker configuration made for the run (and removed after it, so no credential stays on the build machine), pushes the two images, makes the two tags with their `org.opencontainers.image.source`, `description`, `licenses` (AIM's own licence, `MIT`; the image's notices name the rest) and `version` annotations, checks that each lists both platforms and removes what it made locally, by name. A sprint branch never publishes there, and the private registry keeps everything it has.

**The credential** is the same one as the GitHub release's (`AIM_GITHUB_CREDENTIALS_ID`); its token also needs the scopes `write:packages` and `read:packages`. Unlike the release notice, the images are part of the release: when the credential is missing, GitHub refuses it (or the token lacks `write:packages`), or the push fails, the build is UNSTABLE and its description says so; the tag, the private registry's images and the archive are still there, and running the build again on the same commit publishes them. When the arm64 push failed the stage publishes nothing (the Release verdict says what is missing). The first release published there is `1.19.29`; nothing earlier is published.

## The wiki

The GitHub wiki is generated from `docs/`, so nothing is written in two places. The stage `Wiki` (after the GitHub release, on a release of `main` only; `scripts/wiki.mjs`, tested by `scripts/wiki.test.mjs`) builds one wiki page from each file listed in `PAGES` in that script (the guides under `docs/`, `CONTRIBUTING.md` and `CHANGELOG.md`), a `Home` page from the same list and a `_Sidebar`, rewrites each relative link to another wiki page or to the file on `main`, and pushes the result to the wiki's git repository with the same credential as the GitHub release. A page edited on the wiki is overwritten at the next release, and a page that is not in the list is removed. When the credential is missing or GitHub refuses it, the stage says "Wiki SKIPPED" and the build stays green.

To see the pages before they are published: `node scripts/wiki.mjs build <folder>`. To add a guide to the wiki, add it to `PAGES`; the test fails on a link that points at nothing.

## Starting a sprint

The first commit of sprint N sets `"version": "1.N.0"` in `package.json`, `packages/core/package.json`,
`apps/worker/package.json`, `apps/web/package.json` and `apps/desktop/package.json` (`scripts/workspace-packages.test.mjs` fails
when a package of `packages/*` or `apps/*` carries another version), `sonar.projectVersion=1.N` in
`sonar-project.properties` (the hand-run fallback; the CI overrides it), and `info.version: '1.N'` in `docs/openapi.yaml`
and `docs/openapi-worker.yaml` (the OpenAPI tests in `apps/web` and `apps/worker` fail until they follow). That is the whole ceremony: the
first green build of the sprint's branch `sprint-N/<name>` becomes `v1.N.0` (on `main` itself, if the sprint
runs there). One thing more is written before the sprint merges to `main`: `docs/release-notes/1.N.md`, the
hand-written "what's new" of the GitHub release (`docs/release-notes/README.md`); `scripts/github-release.test.mjs` fails until it exists.

## Where it goes

- The CI: the build is named `#12 v1.0.4`; ntfy's build-outcome title carries it.
- SonarQube: `-Dsonar.projectVersion=1.<sprint>` (overrides `sonar-project.properties`) — Sonar's
  new-code window resets per sprint, not per build.
- The image build args `APP_VERSION` (the worker reads it from
  the environment and logs `aim vX.Y.Z` on start) and `NEXT_PUBLIC_APP_VERSION` (inlined into the web
  bundle: the footer shows `vX.Y.Z`, `/api/health` returns `"version"`); OCI labels
  `org.opencontainers.image.{revision,version,source,licenses}` (`licenses` is AIM's own licence, `MIT`; the image's `THIRD-PARTY-NOTICES.md` names the rest). `VERSION` from `@aim/core` is the package.json
  value (`1.<sprint>.0`), the sprint baseline; `APP_VERSION` is the exact build.
- A folder made by `build:app` (the desktop app, a native run of `dist/aim`) has no build argument: it carries its version in the file
  `VERSION` beside `start.mjs` (the root `package.json`'s version, which in the Windows lane is the stamped release), and since `1.19.9`
  the supervisor reads that file once at its start and, where its first line is `MAJOR.MINOR.PATCH`, sets `APP_VERSION` to it for
  the worker and the web, whatever the environment holds; with no `VERSION` file (the image) it changes nothing, and a file that is
  no version, or cannot be read, makes one line in the log and leaves the environment as it is. Before that, such a folder's worker
  logged `aim vdev starting` and wrote `dev` as the version into job manifests and ASC MHL files (the ones written then keep it).
- GitHub's container registry (a release of `main` that did the platform work): `ghcr.io/hotdog-studio/aim:<version>` and `:latest`, each a multi-platform tag (linux/amd64 and linux/arm64), from `:<version>-amd64` and `:<version>-arm64` ([The images on GitHub](#the-images-on-github)).
- The maintainer's private registry: `registry.example.com/hotdogstudio/aim:<sha8>` and `:<version>`
  for every release, and `:latest` for `main` only; a sprint branch never moves it. Beside them, from the same release of `main`, `:<version>-arm64` (and `:latest-arm64`), pushed by the arm64 build agent. A Windows container image (`:<version>-win`) was published until `v1.19.0` removed it: no `-win` tag is made any more, and the ones that exist stay in the registry. Only `main`, and a branch build that ticks the build parameter `BUILD_PLATFORMS`, make the arm64 image and, since `v1.19.1`, the Windows app (the installer and the zip, below); a sprint branch's release is the linux/amd64 image only unless asked: `docs/deploy.md`, "The two images". A stage `Platform agents ready` checks the agent and the image before the tag, so a missing agent or image stops the release before a version number is used; if a push still fails after the tag, the build prints `RELEASE vN IS INCOMPLETE ...` and sets that as its description, and the repair is to run the build again on the same commit (it treats the existing tag as a rebuild and pushes both images); a failed push is tried once more after 30 seconds first (`docs/deploy.md`, "What the release does before it tags").
- The desktop apps (the Windows app since `v1.19.1`, the two Linux AppImages since 1.20): a release that did platform work (`main`, or a branch build with `BUILD_PLATFORMS` ticked; the CI's global setting `AIM_PLATFORM_IMAGES=off` turns off all of it and the arm64 image together) archives `aim-desktop/` on the build's own page: `AIM-<version>-win-x64-setup.exe`, `AIM-<version>-win-x64.zip`, `AIM-<version>-linux-x86_64.AppImage`, `AIM-<version>-linux-arm64.AppImage`, the update files `latest.yml`, `latest-linux.yml` and `latest-linux-arm64.yml`, and `SHA256SUMS`, where `<version>` is the release's number. A build of a sprint branch that releases and ticked `BUILD_PLATFORMS` archives them the same way and makes no GitHub release; a build of a branch that does not release archives nothing. The lane stamps that number into the root `package.json` and every `package.json` of `packages/*` and `apps/*` after its tests (`scripts/ci-desktop.mjs stamp`), so the files' names, the app's own version (`AIM.exe`'s properties) and the server folder's `VERSION` carry it, while the repository keeps the sprint's `1.N.0`. The job keeps the artifacts of its five newest builds; a build that archived the apps is marked to be kept ([deploy.md](deploy.md#the-windows-apps-lane), [The AppImage lanes](deploy.md#the-appimage-lanes)), so **every release keeps its files for good, and a kept release now weighs about 1.5 GB, where the Windows files alone were about 0.65 GB** (the two AppImages are most of the rest; a figure measured once, not a promise). A build of `main` also publishes them on GitHub (above).
- The git tag `v1.<sprint>.<patch>`, annotated with the commits it carries since the previous tag.

## Deploying a version

This is how the maintainer's own box (the one with the card reader) deploys from its private registry; the public image is `ghcr.io/hotdog-studio/aim` ([deploy.md](deploy.md#the-two-images)). It pins a version in its compose file —
`image: registry.example.com/hotdogstudio/aim:1.0.4` — and `docker compose pull && up -d`.
Rolling back is the same with the previous number. `:latest` is the newest green `main` build, for
trying things, not for pinning. A sprint branch's releases (`:1.13.0`, `:1.13.1`, …) are there to pin and try
before the merge; they never become `:latest`.
