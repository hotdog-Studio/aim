import { commandExists, run } from '../sys.ts';
import { mountRefusal, udisksMount, udisksUnmount, unmountRefusal } from './udisks.ts';
import type { UdisksFailure } from './udisks.ts';
import { linuxLister } from './volume-lister-linux.ts';

/** A device node that does not exist: the real program is never asked to touch a real disk of the machine the test runs on. */
const NO_SUCH_NODE = '/dev/aim-no-such-node';

/** Whether this machine has the real program: asked on Linux only, so nothing is looked up elsewhere. */
const HAS_UDISKS = process.platform === 'linux' && (await commandExists('udisksctl'));

/** What this machine's own udisks can answer for a node that does not exist: no service, not allowed, or its own words (no such device). */
const ANSWERS: UdisksFailure[] = ['daemon', 'not-allowed', 'other'];

/**
 * The real udisksctl, asked about a node that does not exist, so nothing on the machine is touched. The source's refusal must agree with what the
 * program really says: whatever this machine answers (no disk service, not allowed, or no such device) is a refusal in plain words, and nothing
 * throws. It runs on Linux only, and only where udisksctl is installed: no build stage has it (the lane image has no udisks, and the Linux desktop stage
 * runs only the desktop check), so it runs where a person runs it on a Linux machine that has udisksctl; every outcome of the mount and the unmount runs on
 * both machines over written answers in udisks.test.ts.
 */
describe.skipIf(!HAS_UDISKS)('the real udisksctl (Linux only: udisksctl is a Linux program, and it needs to be installed)', () => {
  it('a mount and an unmount of a node that does not exist are refused in this machine\'s own words, and never throw', async () => {
    const mount = await udisksMount(run, NO_SUCH_NODE);
    const unmount = await udisksUnmount(run, NO_SUCH_NODE);
    expect(mount.ok).toBe(false);
    expect(unmount.ok).toBe(false);
    if (mount.ok || unmount.ok) return;
    expect(ANSWERS).toContain(mount.failure);
    expect(ANSWERS).toContain(unmount.failure);
    expect(mountRefusal(mount)).not.toMatch(/windows/i);
    expect(unmountRefusal(unmount)).not.toMatch(/windows/i);
    const lister = linuxLister({ run, log: () => {} });
    const volume = { id: 'x', devPath: NO_SUCH_NODE, mount: '', removable: true, hasMedia: true };
    await expect(lister.mount(volume)).rejects.toThrow(mountRefusal(mount));
    // A node that is not in lsblk's listing is already ejected: the lister asks lsblk first and runs no udisksctl for it.
    expect(await lister.eject('', volume)).toEqual({ ejected: true });
  });
});
