#!/bin/sh
# Runs a command while holding the loop host lock (R839, Task 169d): the loop suite and the loop e2e spec attach
# loop devices, which a second run on the same Docker host (the push job's loop stage and the nightly's loop lane,
# Jenkinsfile and Jenkinsfile.nightly) would trip over. No Jenkins plugin: an exclusive flock on `aim-loop.lock`.
#
#   sh scripts/with-loop-lock.sh node scripts/preflight-loop.mjs
#
# The lock file sits in $AIM_LOOP_LOCK_DIR, else $JENKINS_HOME, else $TMPDIR or /tmp, and in $TMPDIR or /tmp when
# that directory is missing or not writable here (JENKINS_HOME is the controller's path and may not exist on an
# agent). It separates only runs that see the same file: one agent filesystem. The wait for the lock is
# $AIM_LOOP_LOCK_WAIT_S seconds (default 1200); the kernel drops the lock when the command ends or is killed.
#
# Exit codes: the command's own once it ran; 213 the lock was still held when the wait ran out (the command did not
# run); 214 flock (util-linux) is not installed; 215 no command given. They are far from the small counts a Cypress
# run exits with. 216: the lock file cannot be opened.
set -u

[ "$#" -gt 0 ] || { echo 'usage: with-loop-lock.sh <command> [args...]' >&2; exit 215; }
command -v flock >/dev/null 2>&1 || { echo 'with-loop-lock: flock (util-linux) is not installed on this machine, so the loop host lock cannot be taken' >&2; exit 214; }

fallback="${TMPDIR:-/tmp}"
dir="${AIM_LOOP_LOCK_DIR:-${JENKINS_HOME:-$fallback}}"
{ [ -d "$dir" ] && [ -w "$dir" ]; } || dir="$fallback"
file="$dir/aim-loop.lock"
wait_s="${AIM_LOOP_LOCK_WAIT_S:-1200}"

echo "with-loop-lock: $(hostname) waits up to ${wait_s}s for $file" >&2
# The lock is taken on file descriptor 9 and the command then replaces this shell (exec), so the command is the process
# a SIGTERM reaches (its own traps run, as preflight-loop.mjs's clean-up needs) and the lock goes when it, and any
# child still holding descriptor 9, ends. Running it under `flock file command` would leave this shell as the parent,
# forwarding no signals.
{ : >>"$file"; } 2>/dev/null || { echo "with-loop-lock: cannot open $file for the lock" >&2; exit 216; }
exec 9>>"$file"
status=0
flock -w "$wait_s" -E 213 9 || status=$?
if [ "$status" -ne 0 ]; then
  [ "$status" -ne 213 ] || echo "with-loop-lock: $file stayed locked by another loop run for ${wait_s}s; not running the command" >&2
  exit "$status"
fi
echo "with-loop-lock: $(hostname) holds $file" >&2
exec "$@"
