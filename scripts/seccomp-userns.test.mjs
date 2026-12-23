// scripts/seccomp-userns.json: the seccomp profile of the ONE kind of container that runs the app smoke with Chromium's sandbox on, and the rule the file must keep.
//
// Why it exists. Chromium's sandbox, as an unprivileged user gets it from an AppImage (the files are the user's own, so `chrome-sandbox` is not set-uid), needs the user-namespace route: the renderer is made with
// `clone(CLONE_NEWUSER)`. Docker's default seccomp profile refuses `unshare` and `clone` with that flag to a container without CAP_SYS_ADMIN, so the app could not start its sandbox in a container that runs
// under it, and the only other way (`--no-sandbox`) would prove nothing about the sandbox. The container that has Docker's own default profile is the other smoke run: it proves what AIM does when the
// sandbox cannot be used.
//
// What it is. A REFUSE-LIST: everything is allowed except the calls below, which fail with EPERM. It started as a list written by hand from Docker's documented blocked calls (without `clone`, `unshare` and
// `ptrace`), was tightened by a measured security read in a test container (the new mount API, io_uring, the host's kernel log, fanotify, pidfd_getfd, AF_ALG and AF_VSOCK sockets, and the personality values that
// switch randomisation off), and was then read again against Docker's current default profile (an allow-list, `defaultAction` SCMP_ACT_ERRNO, from the moby/profiles repository, December 2026): every call that
// profile refuses to a container with no capability is either refused here or named below as left open. It is NOT Docker's default profile with two changes, and it lets through any call a newer kernel adds
// that nobody has listed. A name the container's libseccomp does not know is skipped by runc, so a list that names calls of a newer kernel starts on an older one.
//
// Added by the re-read, because the default refuses them and nothing the app or its tools do needs them:
//   - the calls of newer kernels: `lsm_get_self_attr`, `lsm_list_modules`, `lsm_set_self_attr` (the security module's own attributes), `open_tree_attr` (the new mount API), `file_getattr`, `file_setattr`,
//     `listns`, and `clock_settime64` (the time-setting call of the 32-bit time ABI, refused beside `clock_settime`), and `vhangup`;
//   - twelve socket families the default refuses and the old list left open: AF_AX25 (3), AF_IPX (4), AF_APPLETALK (5), AF_NETROM (6), AF_ROSE (11), AF_DECnet (12), AF_ECONET (19), AF_ATMSVC (20), AF_IRDA (23),
//     AF_WANPIPE (25), AF_ISDN (34) and AF_CAIF (37), each by an equality on the first argument of `socket`, beside the two it already refused (AF_ALG 38, AF_VSOCK 40).
//
// What it deliberately leaves open, each call the default refuses to a container with no capability and this file does not:
//   - `clone`, `clone3` and `unshare`: the user namespace itself, which is what the container is for. A process that makes one holds every capability inside it (measured: CapEff 000001ffffffffff), and with them raw
//     packet and netlink sockets in the container's own empty network namespace. `clone3` cannot be filtered by its flags (they are in a structure), and glibc makes every thread with it: the default answers it
//     ENOSYS so that glibc falls back to `clone`, and a refusal with EPERM here would stop every thread;
//   - `chroot`: Chromium's sandbox needs it inside its namespace;
//   - `sethostname` and `setdomainname`: they change a name only inside a UTS namespace the caller made itself, which needs `unshare`, and change nothing outside it;
//   - `ptrace`: the default allows it to a container with no capability from kernel 4.8, and the old list left it open; `process_vm_readv` and `process_vm_writev` stay refused here, which is stricter than the default;
//   - the `personality` values other than the four refused flags (PER_SVR4, FDPIC_FUNCPTRS, ADDR_LIMIT_32BIT, SHORT_INODE, WHOLE_SECONDS, STICKY_TIMEOUTS, ADDR_LIMIT_3GB and their combinations): they affect only the
//     calling process and its children, and every change of the file costs a measured read;
//   - `socketpair` of a family other than AF_UNIX: only AF_UNIX implements it, every other family answers EOPNOTSUPP;
//   - the calls the kernel never implemented (`afs_syscall`, `getpmsg`, `putpmsg`, `security`, `tuxcall`, `vserver`): they answer ENOSYS whatever the profile says.
// The file has no `architectures` key, so a call through another architecture's entry is killed (measured on one Docker and runc only). The host kernel's patch level, not this file, is what the container's
// safety rests on once a user namespace exists.
//
// Where it may be used: ONE container at a time, the first smoke container of an AppImage build (`scripts/appimage-build.mjs`): an unprivileged user, no network, `--cap-drop ALL`, `--pids-limit`, `--memory`,
// `--security-opt no-new-privileges`, nothing mounted from the host. What is reachable also depends on the host's kernel and its sysctls. It is not a profile for a container that serves anything, holds a secret
// or runs as root. ANY change to the file needs a new MEASURED security review, and this test pins its bytes so that none goes unnoticed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const FILE = path.join(import.meta.dirname, 'seccomp-userns.json');
const TEXT = readFileSync(FILE, 'utf8');
const PROFILE = JSON.parse(TEXT);

/** The system calls the first rule refuses, written out: the hand-written list, what the security read added, then what the re-read against Docker's default profile added (the last nine). */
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
  'clock_settime64', 'file_getattr', 'file_setattr', 'listns', 'lsm_get_self_attr', 'lsm_list_modules', 'lsm_set_self_attr', 'open_tree_attr', 'vhangup',
];

/** The socket families the profile refuses, by number: the twelve the default refuses that the old list left open, and AF_ALG (38) and AF_VSOCK (40). */
const FAMILIES = [3, 4, 5, 6, 11, 12, 19, 20, 23, 25, 34, 37, 38, 40];

/** The personality flags that switch a protection off: ADDR_NO_RANDOMIZE, MMAP_PAGE_ZERO, ADDR_COMPAT_LAYOUT, READ_IMPLIES_EXEC. */
const PERSONALITY_BITS = [262144, 1048576, 2097152, 4194304];

/** What the file leaves open on purpose (its header says why): none of these may be named in any rule. */
const LEFT_OPEN = ['clone', 'clone3', 'unshare', 'chroot', 'ptrace', 'sethostname', 'setdomainname', 'socketpair'];

describe('the seccomp profile of the sandbox-on smoke container', () => {
  it("is the re-read file byte for byte (its SHA-256 is pinned: a change is a new measured security review)", () => {
    assert.equal(createHash('sha256').update(readFileSync(FILE)).digest('hex'), 'db04339f59edb68a861f351faf91f88d7833cad49662422392cfc43c61f58500');
  });

  it('allows by default and has no `architectures` key, and every rule refuses with an error (EPERM, errno 1) and none kills', () => {
    assert.equal(PROFILE.defaultAction, 'SCMP_ACT_ALLOW');
    assert.deepEqual(Object.keys(PROFILE).toSorted(), ['defaultAction', 'syscalls']);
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

  it('refuses a socket of each of the fourteen families, by an equality on the first argument, one rule each', () => {
    const sockets = PROFILE.syscalls.filter((rule) => rule.names.join() === 'socket');
    assert.deepEqual(
      sockets.map((rule) => rule.args),
      FAMILIES.map((value) => [{ index: 0, value, op: 'SCMP_CMP_EQ' }]),
    );
  });

  it('refuses a personality that sets any of four flags, by four masked rules of one argument each (several not-equal conditions on one argument would act as OR and refuse the allowed values)', () => {
    const personalities = PROFILE.syscalls.filter((rule) => rule.names.join() === 'personality');
    assert.deepEqual(personalities.map((rule) => rule.args), PERSONALITY_BITS.map((bit) => [{ index: 0, value: bit, valueTwo: bit, op: 'SCMP_CMP_MASKED_EQ' }]));
  });

  it('has no other rule: the names rule, then the socket rules, then the personality rules, in that order', () => {
    const named = PROFILE.syscalls.map((rule) => rule.names.join());
    assert.deepEqual(named.slice(1), [...FAMILIES.map(() => 'socket'), ...PERSONALITY_BITS.map(() => 'personality')]);
  });

  it("does NOT refuse what it leaves open on purpose: clone, clone3, unshare (the user namespace), chroot (Chromium's sandbox), ptrace, sethostname, setdomainname and socketpair", () => {
    const names = new Set(PROFILE.syscalls.flatMap((rule) => rule.names));
    for (const name of LEFT_OPEN) assert.equal(names.has(name), false, name);
  });

  it('refuses the old mount calls and the new mount API, which a user in its own mount namespace could otherwise use: mount, umount2, pivot_root, setns, fsopen, fsconfig, fsmount, fspick, move_mount, open_tree, open_tree_attr and mount_setattr', () => {
    const names = new Set(PROFILE.syscalls[0].names);
    for (const name of ['mount', 'umount2', 'pivot_root', 'setns', 'fsopen', 'fsconfig', 'fsmount', 'fspick', 'move_mount', 'open_tree', 'open_tree_attr', 'mount_setattr']) assert.equal(names.has(name), true, name);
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
