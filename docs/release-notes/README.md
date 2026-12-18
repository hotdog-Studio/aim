# Release notes

One file per minor version, `1.<minor>.md`: the hand-written "what's new" at the top of that version's GitHub
release. Plain words for people who install AIM, no ruling or task numbers. Write it before the sprint merges
to `main`: every green `main` build publishes a GitHub release, and `scripts/github-release.test.mjs` fails
when the root `package.json`'s minor has no file here. The rest of the release (downloads, install notes, the
commit list) is made by `scripts/github-release.mjs`; the full history stays in `CHANGELOG.md`.
