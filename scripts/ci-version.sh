#!/usr/bin/env bash
# scripts/ci-version.sh — the version of the commit being built, derived from git tags and Conventional
# Commit subjects. Tags are the source of truth; nothing is written back to the repo.
#
#   scripts/ci-version.sh                      next version: newest reachable v<M>.<m>.<p> tag + the commits since it
#   scripts/ci-version.sh --base               the tag it counts from (debugging)
#   scripts/ci-version.sh --replay <major> [<from-commit>]
#                                              derive a version by replaying the whole history from <from-commit>
#                                              (default: the root commit) with the major pinned — used ONCE to seed
#                                              the first tag; a historical breaking change counts as a minor
#
# Rules, applied to the commits between the tag and HEAD (ONE increment per build, the biggest kind wins):
#   a `type!:` subject or a "BREAKING CHANGE:" footer  -> MAJOR+1 .0.0
#   any `feat:` / `feat(scope):`                       -> MINOR+1 .0
#   anything else (fix, chore, docs, test, ci, ...)    -> PATCH+1
# HEAD sitting exactly on the tag -> that tag's version (a rebuild of a release is the same release).
# Merge commits carry no type and are skipped. Output: `1.4.2` (no `v`).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

RE_BREAKING='^[a-z]+(\([^)]*\))?!:'   # feat!: / fix(scope)!: — the "!" marks a breaking change
RE_FOOTER=$'\nBREAKING[ -]CHANGE: '    # the footer form: a LINE that starts "BREAKING CHANGE: …" (prose mentioning the words does not count)
RE_FEAT='^feat(\([^)]*\))?:'

# reads NUL-separated "subject\nbody" records on stdin; prints major | minor | patch
bump_of() {
  local b=patch rec subj
  while IFS= read -r -d '' rec; do
    subj=${rec%%$'\n'*}
    if [[ $subj =~ $RE_BREAKING ]] || [[ $rec =~ $RE_FOOTER ]]; then
      b=major; break
    fi
    if [[ $subj =~ $RE_FEAT ]]; then b=minor; fi
  done
  echo "$b"
}

# inc <M.m.p> <major|minor|patch>
inc() {
  local M m p; IFS=. read -r M m p <<<"$1"
  case "$2" in
    major) echo "$((M + 1)).0.0" ;;
    minor) echo "$M.$((m + 1)).0" ;;
    patch) echo "$M.$m.$((p + 1))" ;;
  esac
}

case "${1:-}" in
  --replay)
    major=${2:?usage: --replay <major> [<from-commit>]}
    from=${3:-$(git rev-list --max-parents=0 HEAD | tail -1)}
    v="$major.0.0"
    while IFS= read -r -d '' rec; do
      b=$(printf '%s\0' "$rec" | bump_of)
      [ "$b" = major ] && b=minor      # the major is pinned by hand when seeding
      v=$(inc "$v" "$b")
    done < <(git log -z --reverse --no-merges --format='%s%n%b' "$from..HEAD")
    echo "$v"; exit 0 ;;
  --base)
    git describe --tags --match 'v[0-9]*' --abbrev=0 2>/dev/null || echo "(none)"; exit 0 ;;
  "") ;;
  *) echo "usage: $0 [--base | --replay <major> [<from-commit>]]" >&2; exit 2 ;;
esac

base=$(git describe --tags --match 'v[0-9]*' --abbrev=0 2>/dev/null) \
  || { echo "no v<major>.<minor>.<patch> tag is reachable from HEAD — seed one first (see SETUP.md 'Versioning')" >&2; exit 1; }
if [ "$(git rev-parse "$base^{commit}")" = "$(git rev-parse HEAD)" ]; then
  echo "${base#v}"; exit 0
fi
bump=$(git log -z --no-merges --format='%s%n%b' "$base..HEAD" | bump_of)
inc "${base#v}" "$bump"
