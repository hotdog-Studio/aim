#!/bin/bash
# The install test of scripts/preflight-deb.mjs (design 6.10, Task 231): it runs as root inside a FRESH debian:12 or ubuntu:24.04 container, with the package at /tmp/aim-deb/aim.deb, and prints
# every step between two marker lines so that scripts/deb-install.mjs can judge each requirement from what was printed (no judgement is made here):
#
#   @@STEP <name>
#   ...what the step printed, both streams...
#   @@RC <name> <exit code>
#
# usage: bash deb-install-test.sh <version> <drop-the-capability-case: yes|no>
#
# What it does, in order: asks the system (its release, its capabilities, the five programs part a's scripts run); `apt-get update` and every `apt-get` with three retries on a connection,
# 30 second time-outs and a time-out of its own; what `apt-cache policy aim` shows; installs the package with no recommended packages (Depends alone must be enough) and looks at the result
# (state and version, the program and the /usr/bin link, the libraries of every ELF file at the top of /opt/AIM, Chromium's sandbox mode against the packager's own rule, the bundled Node,
# links that lead nowhere); installs the same package again with nothing running and runs the two AIM scripts by hand; makes a zombie named aim and runs them again; then puts a COPY OF
# A LONG-RUNNING SYSTEM PROGRAM at the program's path, starts it as an unprivileged user and installs and removes with it running (dpkg must refuse, and nothing may be signalled);
# ends it, installs cleanly, removes and purges, and looks at what is left (the user's data folder must be). Everything the test does to the system is done to a container that is thrown away.
set -u
PKG_VERSION=${1:?usage: deb-install-test.sh <version> <yes|no>}
DROP_CAPABILITY=${2:-no}
export DEBIAN_FRONTEND=noninteractive LC_ALL=C
DEB=/tmp/aim-deb/aim.deb
CTL=/tmp/aim-deb/ctl
FOLDER=/opt/AIM
PROGRAM=$FOLDER/aim
TESTUSER=aimtest
DATA=''
STANDIN=''
# Every apt-get: three retries on a connection, 30 second time-outs for a server that does not answer, a minute for the dpkg lock, no questions.
APT_OPTIONS=(-o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o Dpkg::Lock::Timeout=60 -y)

step() { printf '\n@@STEP %s\n' "$1"; }
finish() { printf '@@RC %s %s\n' "$1" "$2"; }

# run <name> <command...>: the command (a program or a function of this script), its output, then its exit code.
run() {
  local name=$1 code
  shift
  step "$name"
  "$@" 2>&1
  code=$?
  finish "$name" "$code"
}

# ---- what the system is --------------------------------------------------------------------------------------------------------------------------------------------------------

fact_os() {
  # In a subshell: os-release sets VERSION, NAME and ID, which this script's own variables must never meet.
  (. /etc/os-release && echo "OS $PRETTY_NAME")
  echo "ARCH $(dpkg --print-architecture)"
  echo "UID $(id -u)"
  grep -E '^CapEff:' /proc/self/status
}

# The five programs part a's scripts run, each with the Debian package that holds it (all of them in essential packages): one line each.
fact_tools() {
  local spec name package found abs
  for spec in setsid:util-linux timeout:coreutils setpriv:util-linux env:coreutils perl:perl-base; do
    name=${spec%%:*}
    package=${spec##*:}
    found=$(PATH=/usr/sbin:/usr/bin:/sbin:/bin command -v "$name") || found=''
    if [ -n "$found" ]; then echo "TOOL $name $found"; else echo "MISSING $name $package"; fi
  done
  for abs in /usr/bin/env /usr/bin/perl; do
    if [ -x "$abs" ]; then echo "ABSOLUTE $abs ok"; else echo "ABSOLUTE $abs missing"; fi
  done
}

# ---- what the package is once it is installed ----------------------------------------------------------------------------------------------------------------------------------

fact_state() {
  dpkg-query -W -f='STATE ${Status}|${Version}\n' aim
}

fact_program() {
  if [ -f "$PROGRAM" ] && [ -x "$PROGRAM" ]; then echo 'PROGRAM executable'; else echo 'PROGRAM not-executable'; fi
  echo "LINK $(readlink -f /usr/bin/aim)"
  echo "SHA $(sha256sum "$PROGRAM" | cut -d' ' -f1)"
}

# ldd of every ELF file at the top of the install folder (the program, the sandbox helper, the libraries Electron ships).
fact_ldd() {
  local file count=0
  for file in "$FOLDER"/*; do
    [ -f "$file" ] && [ ! -L "$file" ] || continue
    [ "$(head -c 4 "$file" | od -An -tx1 | tr -d ' \n')" = 7f454c46 ] || continue
    count=$((count + 1))
    echo "ELF $file"
    ldd "$file" 2>&1
  done
  echo "ELF-COUNT $count"
}

# The packager's own rule for Chromium's sandbox helper (its post-install script): set-uid 4755 where user namespaces are not usable, 0755 where they are. The same test, here, says which case this is.
fact_sandbox() {
  if [[ -L /proc/self/ns/user ]] && unshare --user true 2>/dev/null; then echo 'RULE user-namespaces 755'; else echo 'RULE set-uid 4755'; fi
  stat -c 'MODE %a %U:%G' "$FOLDER/chrome-sandbox"
}

fact_node() {
  "$FOLDER/resources/aim/node/bin/node" --version
}

# Links in the install folder that lead nowhere (the build folder's own are told apart by the caller).
fact_dangling() {
  find "$FOLDER" -xtype l
  echo 'DANGLING-DONE'
}

# What is left of the package after a removal, and of the user's data.
fact_left() {
  local path
  for path in "$FOLDER" /usr/bin/aim /usr/share/applications/aim.desktop; do
    if [ -e "$path" ] || [ -L "$path" ]; then echo "PRESENT $path"; else echo "GONE $path"; fi
  done
  if [ -f "$DATA" ]; then echo "DATA $(cat "$DATA")"; else echo 'DATA missing'; fi
  dpkg-query -W -f='STATE ${Status}\n' aim 2>&1
}

# ---- the stand-in -------------------------------------------------------------------------------------------------------------------------------------------------------------

# The id of a process whose program is the installed one (the link /proc/<pid>/exe reads as its path); none for a zombie, whose link cannot be read.
find_program_pid() {
  local link
  for link in /proc/[0-9]*/exe; do
    if [ "$(readlink "$link" 2>/dev/null)" = "$PROGRAM" ]; then
      link=${link#/proc/}
      echo "${link%/exe}"
      return 0
    fi
  done
  return 1
}

# The id of a zombie named aim (its state is Z in /proc/<pid>/stat), or none.
find_zombie() {
  local file line pid
  for file in /proc/[0-9]*/stat; do
    read -r line < "$file" 2>/dev/null || continue
    if [[ $line == *' (aim) Z '* ]]; then
      pid=${file#/proc/}
      echo "${pid%/stat}"
      return 0
    fi
  done
  return 1
}

# The test user, her data folder with a file in it, and the stand-in: a copy of `sleep` at the program's path, which also stands in for a program that cannot be asked to stop (`sleep --quit` fails).
make_user() {
  local home
  useradd -m -s /bin/sh "$TESTUSER" || return 1
  home=$(getent passwd "$TESTUSER" | cut -d: -f6)
  DATA=$home/.local/share/aim/library.db
  mkdir -p "$(dirname "$DATA")"
  echo "precious $PKG_VERSION" > "$DATA"
  chown -R "$TESTUSER": "$home/.local"
  echo "USER $TESTUSER $(id -u "$TESTUSER") $home"
  echo "DATA $DATA"
}

# A parent that does not collect its child: the child is the stand-in program with a one second life, so it ends as a zombie named aim for as long as the parent lives.
make_zombie() {
  local parent zombie='' tries
  cp /usr/bin/sleep "$PROGRAM" || return 1
  perl -e 'my $pid = fork(); die "no fork" unless defined $pid; if ($pid == 0) { exec "/opt/AIM/aim", "1" or die "no exec" } sleep 60;' >/dev/null 2>&1 </dev/null &
  parent=$!
  for tries in $(seq 1 100); do
    zombie=$(find_zombie) && break
    sleep 0.1
  done
  echo "ZOMBIE ${zombie:-none} parent=$parent"
  echo "$parent" > /tmp/aim-deb/zombie-parent
}

end_zombie() {
  kill "$(cat /tmp/aim-deb/zombie-parent)" 2>/dev/null
  sleep 0.5
  echo "ZOMBIE-NOW ${*:-} $(find_zombie || echo none)"
}

# The stand-in is started as the test user by a subshell that ends at once, so that it is an orphan: the container's own init (docker's --init) is its parent.
start_standin() {
  local uid gid tries
  uid=$(id -u "$TESTUSER")
  gid=$(id -g "$TESTUSER")
  ( setpriv --reuid="$uid" --regid="$gid" --init-groups "$PROGRAM" 3600 >/dev/null 2>&1 </dev/null & )
  for tries in $(seq 1 100); do
    STANDIN=$(find_program_pid) && break
    sleep 0.1
  done
  echo "STANDIN ${STANDIN:-none}"
  echo "$STANDIN" > /tmp/aim-deb/standin-pid
  grep -E '^(Uid|State):' "/proc/${STANDIN:-0}/status" 2>&1
}

# What the maintainer scripts do before they run `aim --quit`: root becomes the user, with her numeric ids and an explicit group list, no environment, by the same setpriv options. `id` says who the program would be.
fact_switch() {
  local uid gid
  uid=$(id -u "$TESTUSER")
  gid=$(id -g "$TESTUSER")
  setpriv --reuid="$uid" --regid="$gid" --groups="$gid" -- /usr/bin/env -i /usr/bin/id
}

# After a refused install or removal: the package's state, whether the stand-in lives (and was sent no signal: nothing is pending for it), and where /usr/bin/aim leads.
check_standin() {
  local pid
  pid=$(cat /tmp/aim-deb/standin-pid)
  if [ -d "/proc/$pid" ]; then echo "ALIVE $pid"; grep -E '^(State|SigPnd|ShdPnd):' "/proc/$pid/status"; else echo "DEAD $pid"; fi
  fact_state
  echo "LINK $(readlink -f /usr/bin/aim)"
}

# The stand-in ended by this test: TERM, then wait for it to be gone from /proc (collected by init) and not left a zombie.
end_standin() {
  local pid tries
  pid=$(cat /tmp/aim-deb/standin-pid)
  kill "$pid"
  for tries in $(seq 1 50); do
    [ -d "/proc/$pid" ] || break
    sleep 0.1
  done
  if [ -d "/proc/$pid" ]; then echo "STILL $pid $(grep -E '^State:' "/proc/$pid/status")"; else echo "GONE $pid"; fi
}

# ---- the run -------------------------------------------------------------------------------------------------------------------------------------------------------------------

run os fact_os
run tools fact_tools
run apt-update timeout 600 apt-get "${APT_OPTIONS[@]}" update
run policy apt-cache policy aim
run install timeout 1200 apt-get "${APT_OPTIONS[@]}" install --no-install-recommends "$DEB"
run state fact_state
run program fact_program
run ldd fact_ldd
run sandbox fact_sandbox
run node fact_node
run dangling fact_dangling
run reinstall-idle timeout 1200 apt-get "${APT_OPTIONS[@]}" install --reinstall --no-install-recommends "$DEB"
run control-scripts dpkg-deb -e "$DEB" "$CTL"
run idle-preinst "$CTL/preinst" upgrade "$PKG_VERSION"
run idle-prerm "$CTL/prerm" remove
run user make_user
run zombie make_zombie
run zombie-preinst "$CTL/preinst" upgrade "$PKG_VERSION"
run zombie-prerm "$CTL/prerm" remove
run zombie-end end_zombie
run standin start_standin
run switch fact_switch
run standin-install timeout 1200 apt-get "${APT_OPTIONS[@]}" install --reinstall --no-install-recommends "$DEB"
run standin-install-state check_standin
run standin-remove timeout 1200 apt-get "${APT_OPTIONS[@]}" remove aim
run standin-remove-state check_standin
if [ "$DROP_CAPABILITY" = yes ]; then
  # The same scripts, run by root without CAP_SYS_PTRACE: it cannot read another user's /proc/<pid>/exe, and the scripts must refuse and say so, not read the stand-in as absent.
  run nocap-caps setpriv --bounding-set=-sys_ptrace --inh-caps=-sys_ptrace grep -E '^CapEff:' /proc/self/status
  run nocap-preinst setpriv --bounding-set=-sys_ptrace --inh-caps=-sys_ptrace "$CTL/preinst" upgrade "$PKG_VERSION"
  run nocap-prerm setpriv --bounding-set=-sys_ptrace --inh-caps=-sys_ptrace "$CTL/prerm" remove
fi
run standin-end end_standin
run clean-install timeout 1200 apt-get "${APT_OPTIONS[@]}" install --reinstall --no-install-recommends "$DEB"
run clean-program fact_program
run remove timeout 1200 apt-get "${APT_OPTIONS[@]}" remove aim
run remove-left fact_left
run purge timeout 1200 apt-get "${APT_OPTIONS[@]}" purge aim
run purge-left fact_left
printf '\n@@DONE\n'
