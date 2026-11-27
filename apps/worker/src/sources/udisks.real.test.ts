import { run } from '../sys.ts';
import { linuxLister } from './volume-lister-linux.ts';
import { mountRefusal, udisksMount, udisksUnmount, unmountRefusal } from './udisks.ts';
import type { UdisksFailure } from './udisks.ts';

/** The line udisksctl prints when no udisks service answers; CAPTURED in the lane image (udisks2 2.9.4-4+deb12u2, which has no system bus). */
const NO_DAEMON = 'Error connecting to the udisks daemon';
/** A device node that does not exist: the real program is never asked to touch a real disk of the machine the test runs on. */
const NO_SUCH_NODE = '/dev/aim-236-no-such-node';

/**
 * What this machine's real udisksctl does, by its own words for a harmless read (`status`): `missing` when the program is not installed (Jenkins' unit
 * stage and the first container of `preflight:linux` have no udisks2), `daemon` when it cannot reach a disk service (the lane image has no system bus),
 * `other` when a service answers.
 */
async function machineIs(): Promise<UdisksFailure> {
  try {
    await run('udisksctl', ['status'], { timeoutMs: 10_000, env: { LC_ALL: 'C' } });
    return 'other';
  } catch (error) {
    const text = error instanceof Error ? error.message : '';
    if (text.includes(NO_DAEMON)) return 'daemon';
    return text.includes('ENOENT') ? 'missing' : 'other';
  }
}

/**
 * The real udisksctl (Task 236), for a node that does not exist, so nothing on the machine is touched. The source's refusal must agree with what the
 * program really says: no udisksctl installed -> the install words; no disk service reachable (the lane image) -> the cannot-connect words; a service that
 * answers -> its own refusal. All three pass; the one this machine met is printed. Runs on Linux only: udisksctl is a Linux program.
 */
describe.skipIf(process.platform !== 'linux')('the real udisksctl (Linux only: udisksctl is a Linux program)', () => {
  it('a mount and an unmount of a node that does not exist are refused in the words of whichever of the three cases this machine is', async () => {
    const met = await machineIs();
    console.info(`the real udisksctl met on this machine: ${met}`);
    const mount = await udisksMount(run, NO_SUCH_NODE);
    const unmount = await udisksUnmount(run, NO_SUCH_NODE);
    expect(mount).toMatchObject({ ok: false, failure: met });
    expect(unmount).toMatchObject({ ok: false, failure: met });
    const lister = linuxLister({ run, log: () => {} });
    const volume = { id: 'x', devPath: NO_SUCH_NODE, mount: '', removable: true, hasMedia: true };
    await expect(lister.mount(volume)).rejects.toThrow(mount.ok ? '' : mountRefusal(mount));
    expect(await lister.eject('', volume)).toEqual({ ejected: false, reason: 'in_use', message: unmount.ok ? '' : unmountRefusal(unmount) });
    if (met === 'daemon') expect(unmountRefusal({ failure: 'daemon', detail: '' })).toContain("cannot reach the desktop's disk service (udisks)");
    if (met === 'missing') expect(unmountRefusal({ failure: 'missing', detail: '' })).toContain('sudo apt install udisks2');
  });
});
