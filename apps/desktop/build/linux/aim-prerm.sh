#!/bin/bash -p
# AIM's pre-removal script for the Debian package (design 6.10): dpkg runs it as root before it removes the package, or before it unpacks a version over it (the old version's script, on
# `upgrade`; the new one's on `failed-upgrade`). It asks every running AIM of the package's own program to stop in order, and goes on only when each has stopped; with no AIM running it
# prints nothing and exits 0 at once. The pre-install script, aim-preinst.sh, holds the same asking logic for `install` and `upgrade`; a test (scripts/desktop-maintainer-scripts.test.mjs)
# compares the two copies.
#
# What the asking is, and is not:
# - A MAIN process of the program is one whose /proc/<pid>/exe is the installed program (also in its " (deleted)" form, after the file was replaced) and whose command line has no --type=
#   (Electron's helper processes have one). For each, ONE launch of `<program> --quit` is made: the second launch the running AIM hands its stop request over to (the same the Windows
#   installer makes). Exit status 0 means that AIM has stopped. Anything else is a refusal, which ends this script with status 1 after one sentence on stderr.
# - The launch is made as the user (the uid and gid it runs as, and its groups) the running process has, never as root: an AIM owned by root is a refusal of its own. It runs in THAT
#   process's own environment (its DISPLAY, HOME, XDG_RUNTIME_DIR, ...), read from /proc/<pid>/environ.
# - Nothing a user's process holds is ever interpreted here. Its environment is read as NUL-separated entries into an array; an entry passes only when it is NAME=value with a name of
#   letters, digits and underscores that does not start with a digit; the entries are written to a PIPE by the shell's own printf, never into any argument list (`ps` shows every user's
#   arguments, and an argument list has a size limit). What reads the pipe is perl, run by its absolute path AS THE USER (after setpriv has changed the user) with an empty environment, and
#   a fixed program text (LAUNCHER): perl is in perl-base, an essential package on Debian 12 and Ubuntu 24.04, and, unlike a shell, it expands, evaluates and starts nothing of what it
#   reads: the entries are data to a hash. No eval, no word splitting, no expansion of anything read, no shell started on it.
# - setpriv (util-linux, an essential package on Debian 12 and Ubuntu 24.04) changes the user: it takes numeric ids and an explicit group list, reads no PAM file and starts no
#   shell, but it DOES look the user up in the system's name service (measured: twice), as bash's own start does (once). With a name service that does not answer, those waits are bounded only by the
#   guard below for setpriv, and the ask then ends as a refusal (about 165 s in the measurement: bash's start, then the guard, then the name look-up's own bound), never as "AIM has stopped". The
#   launch runs in a session of its own with no controlling terminal (setsid), with every descriptor above 2 closed and its standard input, output and
#   error on /dev/null, under the umask of the running process: the user's own code can run in it (her environment may name a library to load), and it must reach nothing of the caller's
#   (the terminal of the administrator, the files dpkg left open). timeout ends that one launch, and only it, if it has not answered after the guard's seconds (more than --quit's own
#   90 s wait for the running app, so the app is never what is waited out). No signal is sent to a running AIM, and this script starts nothing.
# - The script reads no environment variable and no file a user can write to decide what runs: bash -p ignores $BASH_ENV, $ENV, SHELLOPTS and BASHOPTS and imports no function; the
#   search path, the locale and the guard are set below; the tools are those of essential packages (coreutils: readlink, stat, id, env, timeout; util-linux: setpriv, setsid; perl-base:
#   perl; bash itself). Of the commands that can wait on a name service, the launch (setpriv among them) and the look-up of the user's name (id) run under timeout (a name service that does not
#   answer gives "uid N" in the sentence); bash's own start is the one wait that no bound of the script covers. What /proc holds of a user's process (its link, command line, status, environment) is data.

# ---- begin: the asking logic, identical in aim-preinst.sh and aim-prerm.sh (a test compares the two copies) ----
PATH=/usr/sbin:/usr/bin:/sbin:/bin
PROC=/proc
PROGRAM=/opt/AIM/aim
GUARD=100
GRACE=5
NAME_GUARD=5
# What runs as the user, after the id switch, with an empty environment: it reads the NUL-separated entries from its standard input (a pipe), keeps those of the form NAME=value with a name of
# letters, digits and underscores that does not start with a digit, makes them its environment (a later duplicate replaces an earlier one, in its place), puts its standard input on /dev/null
# and becomes the program with --quit. perl is /usr/bin/perl of perl-base (an essential package, on Debian 12 and Ubuntu 24.04 alike); it is not a shell: it expands, evaluates and starts
# nothing of what it reads, and root never runs it (setpriv has changed the user first).
LAUNCHER='local $/; my $raw = <STDIN>; $raw = "" unless defined $raw; %ENV = (); for my $entry (split /\0/, $raw) { $entry =~ /\A([A-Za-z_][A-Za-z0-9_]*)=(.*)\z/s or next; $ENV{$1} = $2; } open(STDIN, "<", "/dev/null") or exit 126; exec { $ARGV[0] } $ARGV[0], "--quit"; exit 127;'
LC_ALL=C
export PATH LC_ALL
cd / || exit 1

# The words that name the user whose id is $1 in a sentence: "user alice", else "user uid 1000", else "an unknown user".
aim_who() {
  local who=''
  if [[ $1 =~ ^[0-9]{1,10}$ ]]; then
    who=$(timeout "$NAME_GUARD" id -nu "$1" 2>/dev/null) || who=''
    if [[ $who =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]]; then
      printf 'user %s' "$who"
    else
      printf 'user uid %s' "$1"
    fi
  else
    printf 'an unknown user'
  fi
}

# Says in one sentence that the AIM of the user with the id $1 did not stop when asked, and fails.
aim_refuse() {
  printf 'aim: AIM, running as %s, did not stop when asked. Close AIM, then run this command again; nothing was changed.\n' "$(aim_who "$1")" >&2
  return 1
}

# The numbers of $@ joined by commas (the group list setpriv takes).
aim_join() {
  local IFS=,
  printf '%s' "$*"
}

# Splits the blank-separated words of $1 into the array AIM_WORDS (no pattern expansion).
aim_words() {
  local IFS=$' \t'
  set -f
  AIM_WORDS=($1)
  set +f
}

# Whether the process directory $1 is a MAIN process of the program: returns 0 when its exe link is the program (or the program as it reads once replaced) and no argument of its command line is
# --type=...; 1 when it is not (or has gone, or is a helper, or has ended); 2 when it cannot be told: the link cannot be read (a root without the right to look into other users' processes, a hardened
# service, a container) and what can be read says it may be the program, its name (comm) or the first word of its command line. A process that has ended and has not been collected yet (a zombie, or a
# dead one: the State line of its status) has no link and no command line for anyone, still carries its name, and is gone: it is not asked and not a refusal.
aim_is_main() {
  local dir=$1 exe comm='' first='' line state='' arg count=0 helper=0 readable=0
  if exe=$(readlink "$dir/exe" 2>/dev/null); then
    readable=1
    [[ $exe == "$PROGRAM" || $exe == "$PROGRAM (deleted)" ]] || return 1
  elif [[ ! -d $dir ]]; then
    return 1
  fi
  {
    while IFS= read -r -d '' arg || [[ -n $arg ]]; do
      ((count++ == 0)) && first=$arg
      [[ $arg == --type=* ]] && helper=1
    done < "$dir/cmdline"
    IFS= read -r comm < "$dir/comm"
    while IFS= read -r line; do
      [[ $line == State:* ]] && state=${line#State:}
    done < "$dir/status"
  } 2>/dev/null
  ((helper)) && return 1
  ((readable)) && return 0
  aim_words "$state"
  [[ ${AIM_WORDS[0]-} == [ZXx] ]] && return 1
  [[ $comm == "${PROGRAM##*/}" || $first == "$PROGRAM" ]] && return 2
  return 1
}

# Says in one sentence that the process with the id $1 cannot be inspected, so that it cannot be told whether AIM is running, and fails.
aim_cannot_tell() {
  printf "aim: cannot tell whether AIM is running (process %s cannot be inspected from here): run this command again as the system's administrator; nothing was changed.\n" "$1" >&2
  return 1
}

# Asks the AIM of the process directory $1 to stop. Returns 0 when it has stopped (or is gone), 1 after the sentence that says why not.
aim_ask_one() {
  local dir=$1 line uids='' gids='' groups='' umaskline='' mask=077 owner ruid euid rgid egid group entry fdpath fd
  local -a entries=() ids=() groupoption=()
  owner=$(stat -c %u "$dir" 2>/dev/null) || owner=''
  {
    while IFS= read -r line; do
      case $line in
        Uid:*) uids=${line#Uid:} ;;
        Gid:*) gids=${line#Gid:} ;;
        Groups:*) groups=${line#Groups:} ;;
        Umask:*) umaskline=${line#Umask:} ;;
      esac
    done < "$dir/status"
  } 2>/dev/null
  if [[ -z $uids || -z $gids ]]; then
    [[ -d $dir ]] || return 0
    aim_refuse "$owner"
    return
  fi
  aim_words "$uids"
  ruid=${AIM_WORDS[0]-} euid=${AIM_WORDS[1]-}
  aim_words "$gids"
  rgid=${AIM_WORDS[0]-} egid=${AIM_WORDS[1]-}
  aim_words "$groups"
  ids=("${AIM_WORDS[@]}")
  for group in "$ruid" "$euid" "$rgid" "$egid" "${ids[@]}"; do
    if [[ ! $group =~ ^[0-9]{1,10}$ ]]; then
      aim_refuse "$owner"
      return
    fi
  done
  if ((10#$ruid == 0 || 10#$euid == 0)); then
    printf 'aim: AIM is running as root, and this package does not ask an AIM owned by root to stop. Close AIM, then run this command again; nothing was changed.\n' >&2
    return 1
  fi
  if [[ ! -r $dir/environ ]]; then
    [[ -d $dir ]] || return 0
    aim_refuse "$euid"
    return
  fi
  {
    while IFS= read -r -d '' entry || [[ -n $entry ]]; do
      [[ $entry =~ ^[A-Za-z_][A-Za-z0-9_]*= ]] && entries+=("$entry")
    done < "$dir/environ"
  } 2>/dev/null
  if ((${#ids[@]} == 0)); then
    groupoption=(--clear-groups)
  else
    groupoption=("--groups=$(aim_join "${ids[@]}")")
  fi
  aim_words "$umaskline"
  [[ ${AIM_WORDS[0]-} =~ ^[0-7]{3,4}$ ]] && mask=${AIM_WORDS[0]}
  # The launch is made in a subshell: with the running process's own umask, with every descriptor above 2 closed (a caller's terminal, log or lock file would otherwise be open in code the
  # user's environment can load), and in a session of its own with no controlling terminal (`setsid`; `--wait` returns the launch's status). The entries reach it on its standard input, a
  # pipe: no process's argument list ever holds one (`ps` shows every user's arguments), and an environment of any size arrives. What runs as the user is perl with an empty environment
  # (`env -i`) and the fixed text LAUNCHER: it makes the entries its environment, puts its standard input on /dev/null and becomes the program.
  # The launch and its pipe are inside a group whose standard error is discarded: when the launch outlives the guard's first signal and is killed, the shell itself would report the dead job
  # ("... Killed ...") on its standard error, before the one sentence.
  {
    printf '%s\0' "${entries[@]}" 2>/dev/null | (
      umask "$mask"
      for fdpath in /proc/self/fd/*; do
        fd=${fdpath##*/}
        if [[ $fd =~ ^[0-9]+$ ]] && ((fd > 2)); then exec {fd}>&-; fi
      done 2>/dev/null
      setsid --wait timeout --kill-after="$GRACE" "$GUARD" setpriv --reuid="$euid" --regid="$egid" "${groupoption[@]}" -- /usr/bin/env -i /usr/bin/perl -e "$LAUNCHER" "$PROGRAM" >/dev/null 2>&1
    )
  } 2>/dev/null
  if (($? != 0)); then
    aim_refuse "$euid"
    return
  fi
  return 0
}

# Asks every running AIM, one after the other, and stops at the first refusal.
aim_ask_running() {
  local dir
  for dir in "$PROC"/[0-9]*; do
    [[ $dir =~ /[0-9]+$ && -d $dir ]] || continue
    aim_is_main "$dir"
    case $? in
      0) aim_ask_one "$dir" || return 1 ;;
      2) aim_cannot_tell "${dir##*/}" || return 1 ;;
    esac
  done
  return 0
}
# ---- end: the asking logic ----

case "${1-}" in
  remove | upgrade | failed-upgrade | deconfigure) aim_ask_running || exit 1 ;;
esac
exit 0
