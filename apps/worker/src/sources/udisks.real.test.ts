import { existsSync } from 'node:fs';
import path from 'node:path';
import { run } from '../sys.ts';
import { mountRefusal, udisksMount, udisksUnmount, unmountRefusal } from './udisks.ts';
import type { UdisksFailure } from './udisks.ts';
import { linuxLister } from './volume-lister-linux.ts';

/** A device node that does not exist: the real program is never asked to touch a real disk of the machine the test runs on. */
const NO_SUCH_NODE = '/dev/aim-no-such-node';

/** Whether a program of this name is in a folder of PATH. The case needs the real one, and a machine without it has nothing to say. */
const onPath = (name: string): boolean => (process.env.PATH ?? '').split(path.delimiter).some((dir) => dir !== '' && existsSync(path.join(dir, name)));

/** What this machine's own udisks can answer for a node that does not exist: no service, not allowed, or its own words (no such device). */
const ANSWERS: UdisksFailure[] = ['daemon', 'not-allowed', 'other'];

/**
 * The real udisksctl, asked about a node that does not exist, so nothing on the machine is touched. The source's refusal must agree with what the
 * program really says: whatever this machine answers (no disk service, not allowed, or no such device) is a refusal in plain words, and nothing
 * throws. It runs on Linux only, and only where udisksctl is installed (the lane image has no udisks, so it runs on a Linux desktop); every
 * outcome of the mount and the unmount runs on both machines over written answers in udisks.test.ts.
 */
describe.skipIf(process.platform !== 'linux' || !onPath('udisksctl'))('the real udisksctl (Linux only: udisksctl is a Linux program, and it needs to be installed)', () => {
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
    expect(await lister.eject('', volume)).toEqual({ ejected: false, reason: 'in_use', message: unmountRefusal(unmount) });
  });
});
