#!/usr/bin/env bash
# scripts/ci-version.sh — the version of the commit being built, as 1.<sprint>.<patch>.
#
#   MAJOR  is pinned to 1 (EXPECTED_MAJOR below). Changing it is a deliberate edit of that constant
#          and of the root package.json version, never something a commit prefix triggers.
#   MINOR  is the sprint number, read from the root package.json "version" (1.<sprint>.0). The first
#          commit of each sprint bumps it (docs/versioning.md).
#   PATCH  comes from git tags: the newest reachable v1.<sprint>.<p> tag + 1, or 0 when the sprint has
#          no tag yet. Tags are the source of truth for the patch; Jenkins pushes one per green release build:
#          `main`, or `sprint-<N>/<name>` when <N> is the package.json minor (scripts/ci-release.mjs). Only main
#          also moves the image tag :latest.
#
# HEAD sitting exactly on the newest v1.<sprint>.* tag -> that tag's version (a rebuild of a release is the
# same release). Commit prefixes (feat/fix/...) do not affect the number. Output: `1.0.4` (no `v`).
#
#   scripts/ci-version.sh          the version of HEAD
#   scripts/ci-version.sh --base   the tag the patch counts from, or "(none)" for a sprint's first build
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

EXPECTED_MAJOR=1

pkg_version=$(sed -nE 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"([0-9]+)\.([0-9]+)\.([0-9]+)".*/\1.\2.\3/p' package.json | head -1)
[ -n "$pkg_version" ] || { echo "root package.json has no MAJOR.MINOR.PATCH \"version\"" >&2; exit 1; }
IFS=. read -r major sprint _ <<<"$pkg_version"
[ "$major" = "$EXPECTED_MAJOR" ] \
  || { echo "root package.json major is $major, expected $EXPECTED_MAJOR (edit EXPECTED_MAJOR in $0 if that is deliberate)" >&2; exit 1; }

prefix="v$major.$sprint."
# every tag of this sprint that is reachable from HEAD, highest patch first
last=$(git tag --merged HEAD --list "${prefix}[0-9]*" | sed "s/^${prefix}//" | grep -E '^[0-9]+$' | sort -rn | head -1 || true)

if [ -z "$last" ]; then
  base="(none)"
  version="$major.$sprint.0"
else
  base="${prefix}${last}"
  if [ "$(git rev-parse "$base^{commit}")" = "$(git rev-parse HEAD)" ]; then
    version="$major.$sprint.$last"
  else
    version="$major.$sprint.$((last + 1))"
  fi
fi

case "${1:-}" in
  --base) echo "$base" ;;
  "")     echo "$version" ;;
  *)      echo "usage: $0 [--base]" >&2; exit 2 ;;
esac
