// scripts/seccomp-userns-test-container.json: the seccomp profile of the ONE kind of container that starts the packaged Linux app under test (Task 232), and the rule the file must keep.
//
// Why it exists. Chromium's sandbox, in the form a .deb gives it on Debian 12 and (through the package's AppArmor profile) on Ubuntu 24.04, needs the user-namespace route: `chrome-sandbox` is not set-uid
// and the renderer is made with `clone(CLONE_NEWUSER)`. Docker's default seccomp profile refuses `clone` with that flag and `unshare` to a user without CAP_SYS_ADMIN, so the app cannot start its
// sandbox in a container that runs under it, and the only other way (`--no-sandbox`) would test an app that is not the one a user runs. This profile allows by default and refuses exactly the system
// calls of Docker's documented list of calls its own profile blocks, WITHOUT `clone` and `unshare` (and without `ptrace` and `personality`, which Docker's present default allows again).
//
// Where it may be used: ONE test container at a time (`docker create --pull never --network none --user node --init --shm-size=1g --security-opt no-new-privileges --security-opt seccomp=<this file>`),
// an unprivileged user, no network, no added capability, nothing mounted from the host. `no-new-privileges` is part of the use: a process that gains no privilege cannot use the user
// namespace to become more than it was. It is not a profile for a container that serves anything, holds a secret or runs as root.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const FILE = path.join(import.meta.dirname, 'seccomp-userns-test-container.json');
const TEXT = readFileSync(FILE, 'utf8');
const PROFILE = JSON.parse(TEXT);

/** The system calls the profile refuses, written out: Docker's documented list of calls its default profile blocks, less `clone` and `unshare` (the two a user namespace needs). */
const REFUSED = [
  'acct', 'add_key', 'bpf', 'clock_adjtime', 'clock_settime', 'create_module', 'delete_module', 'finit_module',
  'get_kernel_syms', 'get_mempolicy', 'init_module', 'ioperm', 'iopl', 'kcmp', 'kexec_file_load', 'kexec_load',
  'keyctl', 'lookup_dcookie', 'mbind', 'mount', 'move_pages', 'nfsservctl', 'open_by_handle_at', 'perf_event_open',
  'pivot_root', 'process_vm_readv', 'process_vm_writev', 'query_module', 'quotactl', 'reboot', 'request_key',
  'set_mempolicy', 'setns', 'settimeofday', 'stime', 'swapon', 'swapoff', 'sysfs', '_sysctl', 'umount', 'umount2',
  'uselib', 'userfaultfd', 'ustat', 'vm86', 'vm86old',
];

describe('the seccomp profile of the test container', () => {
  it('is the controller\'s file byte for byte (its SHA-256 is pinned: a change is a new security review)', () => {
    assert.equal(createHash('sha256').update(readFileSync(FILE)).digest('hex'), 'f8e590571f6bed4022452fdc9d59e6f3558864d705e2998dbaf0d09b285d8028');
  });

  it('allows by default and has one rule, which refuses its calls with an error (EPERM, errno 1) and does not kill', () => {
    assert.equal(PROFILE.defaultAction, 'SCMP_ACT_ALLOW');
    assert.equal(PROFILE.syscalls.length, 1);
    assert.equal(PROFILE.syscalls[0].action, 'SCMP_ACT_ERRNO');
    assert.equal(PROFILE.syscalls[0].errnoRet, 1);
    assert.deepEqual(Object.keys(PROFILE).toSorted(), ['defaultAction', 'syscalls']);
  });

  it('refuses exactly the calls written out in this test, each once', () => {
    const names = PROFILE.syscalls[0].names;
    assert.deepEqual(names.toSorted(), REFUSED.toSorted());
    assert.equal(new Set(names).size, names.length, 'a name is listed twice');
  });

  it('does NOT refuse clone and unshare (the two calls a user namespace needs), nor ptrace and personality (which Docker\'s present default allows)', () => {
    const names = new Set(PROFILE.syscalls[0].names);
    for (const name of ['clone', 'clone3', 'unshare', 'ptrace', 'personality']) assert.equal(names.has(name), false, name);
  });

  it('refuses the calls that would let the app change the host or the container\'s mounts: mount, umount2, setns, pivot_root, bpf, kexec_load, init_module, keyctl and open_by_handle_at', () => {
    const names = new Set(PROFILE.syscalls[0].names);
    for (const name of ['mount', 'umount2', 'setns', 'pivot_root', 'bpf', 'kexec_load', 'init_module', 'keyctl', 'open_by_handle_at']) assert.equal(names.has(name), true, name);
  });

  it('is plain JSON of LF lines, as the repository keeps its files', () => {
    assert.ok(!TEXT.includes('\r'));
    assert.ok(TEXT.endsWith('}\n'));
  });
});
