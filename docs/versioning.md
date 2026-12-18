# Versioning and releases

Written 2026-10-25. The release mechanics (tag first, then the image, one build at a time) are the same as
another-project and npr (`(private notes)`); the number itself follows AIM's sprint plan.

## The number

Every green build of `main`, and of the current sprint's branch, has a `1.<sprint>.<patch>` number, derived by
`scripts/ci-version.sh`:

| part | where it comes from |
|---|---|
| MAJOR | pinned to `1` (`EXPECTED_MAJOR` in the script; the script refuses any other value) |
| MINOR | the sprint number: the root `package.json` `version` is `1.<sprint>.0` and the first commit of each sprint bumps it (Sprint 0 → `1.0.0`, Sprint 1 → `1.1.0`, …). The workspace packages (`packages/core`, `apps/worker`, `apps/web` and `apps/desktop`) carry the same value |
| PATCH | the newest reachable `v1.<sprint>.*` git tag plus one, or `0` for the sprint's first build |

Commit prefixes (`feat`, `fix`, …) are still required by convention but no longer move the number. One
step per build. HEAD sitting exactly on the newest tag of its sprint rebuilds that release under the same
number. **Tags are the source of truth for the patch**: nothing is written back to the repo by CI, and the
tag is pushed by Jenkins only after a green build — FIRST, before anything is published under that number,
so a failure after it leaves a gap, never a duplicate. Never push a `v*` tag by hand. Locally,
`bash scripts/ci-version.sh` prints what the next build will be called and `--base` the tag it counts from
(`(none)` before a sprint's first release).

### Which builds release

The decision is `scripts/ci-release.mjs`, tested under `corepack pnpm test:scripts`. A green build releases when
its branch is `main`, or `sprint-<N>/<name>` with `<N>` equal to the root `package.json` minor (so
`sprint-13/pro-devices` releases while the minor is 13). Any other branch (`feature/x`, `release-1.9.1`), and a
sprint branch of another sprint, skips the Release stage, and the build log says why. A build releases only when its result is
SUCCESS: an UNSTABLE one, such as a loop stage that was skipped on a releasing branch (R940) or a missing checkout credential,
pushes no tag and no image. Nothing is minted for it, so the next green build takes the same number. One sprint branch
releases at a time. `main`, still on the previous minor until the sprint's end, mints its own numbers; when it
fast-forwards to the sprint branch, its build lands on the branch's last tag and rebuilds that release under
the same number, now pushing `:latest`.

History: the repo was seeded with `v0.1.0` on the first pipeline commit under an earlier scheme. That tag
is ignored by the sprint scheme (wrong prefix) and stays as a record.

## The GitHub release

Every green build of `main` that released with the Windows app (the stage `GitHub release`, after the archive and the arm64 push; `scripts/github-release.mjs`, tested by `scripts/github-release.test.mjs`)
publishes the GitHub release "AIM <version>" of its tag `v<version>` on `hotdog-Studio/aim` (D165 to D168): a normal release, neither a draft nor a pre-release. A sprint branch's release makes none. The
build attaches the installer `AIM-<version>-win-x64-setup.exe`, the zip `AIM-<version>-win-x64.zip` and `SHA256SUMS` (the same files, and the same `SHA256SUMS`, as the build page's archive) and writes the body from:

1. the hand-written "what's new" of the version's minor, `docs/release-notes/1.<minor>.md` (one file per sprint, written before the sprint merges; `scripts/github-release.test.mjs` fails when the root `package.json`'s minor has no file or an empty one, so `main` can never release without it);
2. a download table (file, size in MB, SHA-256), a line about SmartScreen (the installer is unsigned) and how to check a download with `SHA256SUMS`;
3. short install and upgrade notes, linking [deploy.md](deploy.md) and [operations.md](operations.md) at the tag;
4. `## Changes`: a link to `CHANGELOG.md` at the tag, the compare link from the previous release's tag, and every commit since it (merge commits left out) in a collapsed `<details>` list, cut with "… and N more (see the compare link)" before GitHub's limit of 125,000 characters. The previous release is the newest release GitHub lists other than this tag's own; with none, `v1.18.6`, the last version `main` carried before Sprint 19.

The CHANGELOG is not the body: its 1.19 section alone is over GitHub's limit. A rebuild of a tagged commit finds the release of the tag and replaces its body and its files of the same names.

**The credential.** Jenkins's `github-credential` (Username with password; the password is a GitHub token that may write releases of `hotdog-Studio/aim`), or the credential named by the Jenkins global `AIM_GITHUB_CREDENTIALS_ID`. The token reaches the script as the environment variable `GITHUB_TOKEN`
and is never printed. When the credential is missing, or GitHub answers 401, 403 or 404 to it, the stage says "GitHub release SKIPPED" in the console and in the build description and the build stays green: the tag, the images and the archive are the release, the GitHub release is its notice (D166). Any other failure (GitHub unreachable, a file that is not right) makes the build UNSTABLE, takes nothing back and says why; run the build again on the same commit to make the release. When the archive or the arm64 push failed, the stage does not run (the Release verdict says what is missing).

## Starting a sprint

The first commit of sprint N sets `"version": "1.N.0"` in `package.json`, `packages/core/package.json`,
`apps/worker/package.json`, `apps/web/package.json` and `apps/desktop/package.json` (`scripts/workspace-packages.test.mjs` fails
when a package of `packages/*` or `apps/*` carries another version), `sonar.projectVersion=1.N` in
`sonar-project.properties` (the hand-run fallback; Jenkins overrides it), and `info.version: '1.N'` in `docs/openapi.yaml`
and `docs/openapi-worker.yaml` (the OpenAPI tests in `apps/web` and `apps/worker` fail until they follow). That is the whole ceremony: the
first green build of the sprint's branch `sprint-N/<name>` becomes `v1.N.0` (on `main` itself, if the sprint
runs there). One thing more is written before the sprint merges to `main`: `docs/release-notes/1.N.md`, the
hand-written "what's new" of the GitHub release (`docs/release-notes/README.md`); `scripts/github-release.test.mjs` fails until it exists.

## Where it goes

- Jenkins: the build is named `#12 v1.0.4`; ntfy's build-outcome title carries it.
- SonarQube: `-Dsonar.projectVersion=1.<sprint>` (overrides `sonar-project.properties`) — Sonar's
  new-code window resets per sprint, not per build.
- The image (once `Dockerfile` exists, plan Task 56): build args `APP_VERSION` (the worker reads it from
  the environment and logs `aim vX.Y.Z` on start) and `NEXT_PUBLIC_APP_VERSION` (inlined into the web
  bundle: the footer shows `vX.Y.Z`, `/api/health` returns `"version"`); OCI labels
  `org.opencontainers.image.{revision,version,source}`. `VERSION` from `@aim/core` is the package.json
  value (`1.<sprint>.0`), the sprint baseline; `APP_VERSION` is the exact build.
- A folder made by `build:app` (the desktop app, a native run of `dist/aim`) has no build argument: it carries its version in the file
  `VERSION` beside `start.mjs` (the root `package.json`'s version, which in the Windows lane is the stamped release), and since `1.19.9`
  the supervisor reads that file once at its start and, where its first line is `MAJOR.MINOR.PATCH`, sets `APP_VERSION` to it for
  the worker and the web, whatever the environment holds; with no `VERSION` file (the image) it changes nothing, and a file that is
  no version, or cannot be read, makes one line in the log and leaves the environment as it is. Before that, such a folder's worker
  logged `aim vdev starting` and wrote `dev` as the version into job manifests and ASC MHL files (the ones written then keep it).
- The tailnet registry: `registry.example.com/hotdogstudio/aim:<sha8>` and `:<version>`
  for every release, and `:latest` for `main` only; a sprint branch never moves it (pushed over loopback on the
  controller, pulled over the tailnet). Beside them, from the same release of `main`, `:<version>-arm64` (and `:latest-arm64`), pushed by the build agent; the Linux x64 and arm64 images were pushed together by builds 8 (`v1.18.2`), 10 (`v1.18.3`), 11 (`v1.18.4`) and 13 (`v1.18.5`) of the Sprint 18 branch (one run each). Those builds also pushed `:<version>-win` and `:latest-win`, a Windows container image that `v1.19.0` removed: no `-win` tag is made any more, and the ones that exist stay in the registry. Since `v1.18.5` (D100) only `main`, and a branch build that ticks the build parameter `BUILD_PLATFORMS` (called `BUILD_PLATFORM_IMAGES` until `v1.19.0`), make the arm64 image and, since `v1.19.1`, the Windows app (the installer and the zip, below), and a sprint branch's release is the linux/amd64 image only unless asked: `docs/deploy.md`, "The two images". A stage `Platform agents ready` checks the agent and the image before the tag, so a missing agent or image stops the release before a version number is used; if a push still fails after the tag, the build prints `RELEASE vN IS INCOMPLETE ...` and sets that as its description, and the repair is to run the build again on the same commit (it treats the existing tag as a rebuild and pushes both images); a failed push is tried once more after 30 seconds first (`docs/deploy.md`, "What the release does before it tags"). Build 11 (`v1.18.4`) ran the stage `Platform agents ready` and the push; the INCOMPLETE text and the retry have not run. Builds 12 and 13 ran the pipeline of `v1.18.5`: build 12 (27.1 minutes) released `v1.18.5` as the linux/amd64 image only, and build 13 (43.0 minutes; the same commit, asked for the platform images) found the tag already on HEAD, treated it as a rebuild and pushed `:1.18.5-arm64` and `:1.18.5-win` without a new number, which is the rebuild path in use. A `main` build under the one-platform pipeline of `v1.19.0` has not run.
- The Windows app (since `v1.19.1`): a release that did platform work (`main`, or a branch build with `BUILD_PLATFORMS` ticked; the Jenkins global `AIM_PLATFORM_IMAGES=off` turns off this and the arm64 image together) archives `aim-desktop/AIM-<version>-win-x64-setup.exe`, `aim-desktop/AIM-<version>-win-x64.zip` and `aim-desktop/SHA256SUMS` on the build's own page (D112), where `<version>` is the release's number. The lane stamps that number into the root `package.json` and every `package.json` of `packages/*` and `apps/*` after its tests (`scripts/ci-desktop.mjs stamp`), so the files' names, the app's own version (`AIM.exe`'s properties) and the server folder's `VERSION` are meant to carry it (the layout check compares the last; build 30, the first platform build to archive the app, showed the files' names, and the installed program's file version read `1.19.12.30`; builds 39 and 43 archived `1.19.15`'s and `1.19.17`'s files, build 43 on the commit that build 42 had released), while the repository keeps the sprint's `1.N.0`. There is no Linux desktop app (the `.deb` that design §6.10 named is gone, and since `1.19.17` the unpacked Linux build is too, D144); its AppImage is a later sprint's, and its file names are not chosen yet. The job keeps the artifacts of its five newest builds; a build that archived the app is marked to be kept ([deploy.md](deploy.md#the-windows-apps-lane)). A build of `main` also publishes them on GitHub (below).
- The git tag `v1.<sprint>.<patch>`, annotated with the commits it carries since the previous tag.

## Deploying a version

The box with the card reader pins a version in its compose file —
`image: registry.example.com/hotdogstudio/aim:1.0.4` — and `docker compose pull && up -d`.
Rolling back is the same with the previous number. `:latest` is the newest green `main` build, for
trying things, not for pinning. A sprint branch's releases (`:1.13.0`, `:1.13.1`, …) are there to pin and try
before the merge; they never become `:latest`.
