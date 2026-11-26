// scripts/seccomp-userns-test-container.json: the seccomp profile of the ONE kind of container that starts the packaged Linux app under test (Task 232), and the rule the file must keep.
//
// Why it exists. Chromium's sandbox, in the form a .deb gives it on Debian 12 and (through the package's AppArmor profile) on Ubuntu 24.04, needs the user-namespace route: `chrome-sandbox` is not
// set-uid and the renderer is made with `clone(CLONE_NEWUSER)`. Docker's default seccomp profile refuses `unshare` and `clone` with that flag to a user without CAP_SYS_ADMIN, so the app cannot start
// its sandbox in a container that runs under it, and the only other way (`--no-sandbox`) would test an app that is not the one a user runs.
//
// What it is. A REFUSE-LIST written by hand from Docker's documented list of calls its default profile blocks (without `clone` and `unshare`, and without `ptrace`), and then TIGHTENED BY MEASUREMENT in
// the lane image: a security read ran each call in its own user, mount, pid and net namespaces and found what the hand-written list left open (the new mount API, io_uring, the host's kernel log,
// fanotify, pidfd_getfd, AF_ALG and AF_VSOCK sockets, personality values that switch randomisation off). It is NOT Docker's own default profile with two changes (that one is an allow-list of several
// hundred calls and is in no file here), and it lets through any call a newer kernel adds.
//
// What it deliberately leaves open: the user namespace itself. A process that makes one holds EVERY capability inside it (measured: CapEff 000001ffffffffff), and with them raw packet and netlink
// sockets in the container's own empty network namespace, and `chroot` (which Chromium's sandbox needs) and `sethostname` in its own namespaces. The mount calls, old and new, are refused here.
// `no-new-privileges` does not change that: it only stops a gain through a set-uid program or a file capability on `execve`. The file has no `architectures` key, so a call through
// another architecture's entry is killed (measured on one Docker and runc only). The host kernel's patch level, not this file, is what the container's safety rests on once a user namespace exists.
//
// Left open on purpose: the `personality` values other than the four refused flags (PER_SVR4, FDPIC_FUNCPTRS, ADDR_LIMIT_32BIT, SHORT_INODE, WHOLE_SECONDS, STICKY_TIMEOUTS, ADDR_LIMIT_3GB and their
// combinations). They affect only the calling process and its children, and every change of the file costs a measured read. The file is stricter than Docker's default for `process_vm_readv`
// and `process_vm_writev`, `clock_adjtime` and the `personality` query.
//
// Where it may be used: ONE test container at a time, an unprivileged user, no network, `--cap-drop ALL`, `--pids-limit`, `--memory`, `--security-opt no-new-privileges`, nothing mounted from the host:
// `docker create --pull never --network none --user node --init --shm-size=1g --security-opt no-new-privileges --security-opt seccomp=<this file> --cap-drop ALL --pids-limit 2048 --memory 4g`. What
// is reachable also depends on the host's kernel and its sysctls. It is not a profile for a container that serves anything, holds a secret or runs as root. ANY change to the file needs a new MEASURED
// security review, and this test pins its bytes so that none goes unnoticed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const FILE = path.join(import.meta.dirname, 'seccomp-userns-test-container.json');
const TEXT = readFileSync(FILE, 'utf8');
const PROFILE = JSON.parse(TEXT);

/** The system calls the first rule refuses, written out: the hand-written list, then what the security read added. */
const REFUSED = [
  'acct', 'add_key', 'bpf', 'clock_adjtime', 'clock_settime', 'create_module', 'delete_module', 'finit_module',
  'get_kernel_syms', 'get_mempolicy', 'init_module', 'ioperm', 'iopl', 'kcmp', 'kexec_file_load', 'kexec_load',
  'keyctl', 'lookup_dcookie', 'mbind', 'mount', 'move_pages', 'nfsservctl', 'open_by_handle_at', 'perf_event_open',
  'pivot_root', 'process_vm_readv', 'process_vm_writev', 'query_module', 'quotactl', 'reboot', 'request_key',
  'set_mempolicy', 'setns', 'settimeofday', 'stime', 'swapon', 'swapoff', 'sysfs', '_sysctl', 'umount', 'umount2',
  'uselib', 'userfaultfd', 'ustat', 'vm86', 'vm86old',
  'fsopen', 'fsconfig', 'fsmount', 'fspick', 'move_mount', 'open_tree', 'mount_setattr',
  'io_uring_setup', 'io_uring_enter', 'io_uring_register',
  'syslog', 'fanotify_init', 'pidfd_getfd', 'process_madvise', 'migrate_pages', 'set_mempolicy_home_node', 'quotactl_fd',
];

/** The personality flags that switch a protection off: ADDR_NO_RANDOMIZE, MMAP_PAGE_ZERO, ADDR_COMPAT_LAYOUT, READ_IMPLIES_EXEC. */
const PERSONALITY_BITS = [262144, 1048576, 2097152, 4194304];

describe('the seccomp profile of the test container', () => {
  it('is the security reader\'s tightened file byte for byte (its SHA-256 is pinned: a change is a new measured security review)', () => {
    assert.equal(createHash('sha256').update(readFileSync(FILE)).digest('hex'), '64a879d8a03a654a97a6af039fed1d1b0073e56638b4a9851d981cc2b91261a6');
  });

  it('allows by default, has seven rules, and every rule refuses with an error (EPERM, errno 1) and none kills', () => {
    assert.equal(PROFILE.defaultAction, 'SCMP_ACT_ALLOW');
    assert.deepEqual(Object.keys(PROFILE).toSorted(), ['defaultAction', 'syscalls']);
    assert.equal(PROFILE.syscalls.length, 7);
    for (const rule of PROFILE.syscalls) {
      assert.equal(rule.action, 'SCMP_ACT_ERRNO');
      assert.equal(rule.errnoRet, 1);
    }
  });

  it('refuses exactly the calls written out in this test, each once, without an argument condition', () => {
    const [first] = PROFILE.syscalls;
    assert.equal(first.args, undefined);
    assert.deepEqual(first.names.toSorted(), REFUSED.toSorted());
    assert.equal(new Set(first.names).size, first.names.length, 'a name is listed twice');
  });

  it('refuses a socket of the families AF_ALG (38) and AF_VSOCK (40), by an equality on the first argument', () => {
    const sockets = PROFILE.syscalls.filter((rule) => rule.names.join() === 'socket');
    assert.equal(sockets.length, 2);
    assert.deepEqual(sockets.map((rule) => rule.args), [[{ index: 0, value: 38, op: 'SCMP_CMP_EQ' }], [{ index: 0, value: 40, op: 'SCMP_CMP_EQ' }]]);
  });

  it('refuses a personality that sets any of four flags, by four masked rules of one argument each (several not-equal conditions on one argument would act as OR and refuse the allowed values)', () => {
    const personalities = PROFILE.syscalls.filter((rule) => rule.names.join() === 'personality');
    assert.deepEqual(personalities.map((rule) => rule.args), PERSONALITY_BITS.map((bit) => [{ index: 0, value: bit, valueTwo: bit, op: 'SCMP_CMP_MASKED_EQ' }]));
  });

  it('has no other rule: every rule is the names rule, a socket rule or a personality rule', () => {
    const named = PROFILE.syscalls.map((rule) => rule.names.join());
    assert.deepEqual(named.slice(1), ['socket', 'socket', 'personality', 'personality', 'personality', 'personality']);
  });

  it('does NOT refuse clone, clone3, unshare and chroot (the user namespace and the chroot Chromium\'s sandbox takes), nor ptrace', () => {
    const names = new Set(PROFILE.syscalls.flatMap((rule) => rule.names));
    for (const name of ['clone', 'clone3', 'unshare', 'chroot', 'ptrace']) assert.equal(names.has(name), false, name);
  });

  it('refuses the old mount calls and the new mount API, which a user in its own mount namespace could otherwise use: mount, umount2, pivot_root, setns, fsopen, fsconfig, fsmount, fspick, move_mount, open_tree and mount_setattr', () => {
    const names = new Set(PROFILE.syscalls[0].names);
    for (const name of ['mount', 'umount2', 'pivot_root', 'setns', 'fsopen', 'fsconfig', 'fsmount', 'fspick', 'move_mount', 'open_tree', 'mount_setattr']) assert.equal(names.has(name), true, name);
  });

  it('refuses the calls that reach the host: bpf, kexec_load, init_module, keyctl, open_by_handle_at, io_uring, syslog and fanotify_init', () => {
    const names = new Set(PROFILE.syscalls[0].names);
    for (const name of ['bpf', 'kexec_load', 'init_module', 'keyctl', 'open_by_handle_at', 'io_uring_setup', 'io_uring_enter', 'io_uring_register', 'syslog', 'fanotify_init']) assert.equal(names.has(name), true, name);
  });

  it('is plain JSON of LF lines, as the repository keeps its files', () => {
    assert.ok(!TEXT.includes('\r'));
    assert.ok(TEXT.endsWith('}\n'));
  });
});
