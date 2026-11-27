import { run } from '../sys.ts';
import { linuxLister } from './volume-lister-linux.ts';
import { mountRefusal, udisksMount, udisksUnmount, unmountRefusal } from './udisks.ts';

/** The line udisksctl prints when no udisks service answers; CAPTURED in the lane image (udisks2 2.9.4-4+deb12u2, which has no system bus). */
const NO_DAEMON = 'Error connecting to the udisks daemon';
/** A device node that does not exist: the real program is never asked to touch a real disk of the machine the test runs on. */
const NO_SUCH_NODE = '/dev/aim-236-no-such-node';

/** Whether the real udisksctl cannot reach a daemon here, by its own words for a harmless read (`status`). */
async function daemonUnreachable(): Promise<boolean> {
  try {
    await run('udisksctl', ['status'], { timeoutMs: 10_000, env: { LC_ALL: 'C' } });
    return false;
  } catch (error) {
    return error instanceof Error && error.message.includes(NO_DAEMON);
  }
}

/**
 * The one real answer this PC's lane image can give (Task 236): with the real `udisksctl` and no system bus, every request answers that it cannot
 * connect, and the source turns that into its plain-words refusal. Where a machine does have a disk service, the same requests for a node that
 * does not exist are some other refusal of it, never a success, and nothing on the machine is touched. Runs on Linux only: udisksctl is a Linux program.
 */
describe.skipIf(process.platform !== 'linux')('the real udisksctl (Linux only: udisksctl is a Linux program)', () => {
  it('a mount and an unmount of a node that does not exist are refused, and where no disk service answers they are told as such, in plain words', async () => {
    const unreachable = await daemonUnreachable();
    const expected = unreachable ? 'daemon' : 'other';
    const mount = await udisksMount(run, NO_SUCH_NODE);
    const unmount = await udisksUnmount(run, NO_SUCH_NODE);
    expect(mount).toMatchObject({ ok: false, failure: expected });
    expect(unmount).toMatchObject({ ok: false, failure: expected });
    const lister = linuxLister({ run, log: () => {} });
    const volume = { id: 'x', devPath: NO_SUCH_NODE, mount: '', removable: true, hasMedia: true };
    await expect(lister.mount(volume)).rejects.toThrow(mount.ok ? '' : mountRefusal(mount));
    expect(await lister.eject('', volume)).toEqual({ ejected: false, reason: 'in_use', message: unmount.ok ? '' : unmountRefusal(unmount) });
    if (unreachable) {
      expect(unmountRefusal({ failure: 'daemon', detail: '' })).toBe("AIM cannot reach the desktop's disk service (udisks), so it cannot eject this card. Eject it in your file manager before removing it.");
    }
  });
});
