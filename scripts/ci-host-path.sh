#!/usr/bin/env bash
# scripts/ci-host-path.sh — the HOST path of this checkout, for bind mounts made from inside a container.
#
# Jenkins runs in a container that talks to the host's Docker daemon (DooD). A `-v "$PWD/x:/x"` or a
# compose `./x` bind source is interpreted by the HOST daemon, so the workspace path the container
# sees (/var/jenkins_home/workspace/AIM_main) must be translated to where the host mounts
# /var/jenkins_home (/var/opt/jenkins/data on the-ci-host); otherwise the daemon silently creates an
# empty tree at the container-side path on the host and the stack sees none of the workspace's files.
#
#   bash scripts/ci-host-path.sh   -> /var/opt/jenkins/data/workspace/AIM_main   (inside the Jenkins container)
#   bash scripts/ci-host-path.sh   -> /home/me/aim                                (anywhere else: $PWD unchanged)
#
# The mapping comes from the daemon itself (`docker inspect` of this very container, whose hostname is
# its id unless --hostname was set); the longest mount destination that is a prefix of $PWD wins.
set -euo pipefail
here=$(pwd -P)
if [ ! -f /.dockerenv ] && ! grep -qs docker /proc/1/cgroup; then
  echo "$here"
  exit 0
fi

mounts=$(docker inspect "$(hostname)" --format '{{range .Mounts}}{{.Destination}} {{.Source}}{{"\n"}}{{end}}' 2>/dev/null || true)
best_dst=""
best_src=""
while read -r dst src; do
  [ -n "$dst" ] || continue
  case "$here/" in
    "$dst"/*) if [ ${#dst} -gt ${#best_dst} ]; then best_dst=$dst; best_src=$src; fi ;;
  esac
done <<<"$mounts"

if [ -n "$best_dst" ]; then
  echo "ci-host-path: $here is $best_dst inside this container, mounted from $best_src on the host" >&2
  echo "$best_src${here#"$best_dst"}"
  exit 0
fi
echo "ci-host-path: could not map $here to a host path (is it a bind mount of this container?); using it as is" >&2
echo "$here"
