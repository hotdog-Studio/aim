# Versioning and releases

Written 2026-10-25, the same scheme as another-project and npr (`(private notes)`).

## The number

Every green build of `main` has a `MAJOR.MINOR.PATCH` number, derived by `scripts/ci-version.sh`
from the newest reachable `v*` git tag plus the Conventional Commit subjects since it:

| commits since the last tag contain | bump |
|---|---|
| a `type!:` subject or a footer line `BREAKING CHANGE: …` | MAJOR (minor and patch reset) |
| any `feat:` / `feat(scope):` | MINOR (patch resets) |
| only `fix`, `chore`, `docs`, `test`, `ci`, … | PATCH |

One step per build, the biggest kind wins, merge commits are skipped. **Tags are the source of
truth**: nothing is written back to the repo (no `package.json` version, no release commits), and the
tag is pushed by Jenkins only after a green build — FIRST, before anything is published under that
number, so a failure after it leaves a gap, never a duplicate. Never push a `v*` tag by hand except
to seed a fork (`git tag -a v0.1.0 -m 'seed' && git push origin v0.1.0`). Locally,
`bash scripts/ci-version.sh` prints what the next build will be called; `--base` the tag it counts
from; `--replay <major> [<from>]` derives a number by replaying history (how the seed was chosen).

AIM's seed is `v0.1.0` on the first pipeline commit: major 0 until the first release that someone
other than the author runs; the first `feat:` makes it 0.2.0.

## Where it goes

- Jenkins: the build is named `#12 v0.3.4`; ntfy's build-outcome title carries it.
- SonarQube: `-Dsonar.projectVersion=MAJOR.MINOR` (overrides `sonar-project.properties`, which stays
  as the hand-run fallback) — Sonar's new-code window then resets per feature release, not per build.
- The image (once `Dockerfile` exists, plan Task 56): build args `APP_VERSION` (the worker reads it from
  the environment and logs `aim vX.Y.Z` on start) and `NEXT_PUBLIC_APP_VERSION` (inlined into the web
  bundle: the footer shows `vX.Y.Z`, `/api/health` returns `"version"`); OCI labels
  `org.opencontainers.image.{revision,version,source}`.
- The tailnet registry: `registry.example.com/hotdogstudio/aim:<sha8>`, `:<version>` and
  `:latest` (pushed over loopback on the controller, pulled over the tailnet).
- The git tag `vX.Y.Z`, annotated with the commits it carries.

## Deploying a version

The box with the card reader pins a version in its compose file —
`image: registry.example.com/hotdogstudio/aim:0.3.4` — and `docker compose pull && up -d`.
Rolling back is the same with the previous number. `:latest` is the newest green `main` build, for
trying things, not for pinning.
