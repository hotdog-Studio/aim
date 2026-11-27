import type { SourceRunner } from '@aim/core/plugins';
import { SysError } from '../sys.ts';
import { mountArgs, mountRefusal, unmountArgs, unmountRefusal, udisksMount, udisksUnmount } from './udisks.ts';
import type { UdisksFailure, UdisksRefusal } from './udisks.ts';

/**
 * The `udisksctl` answers the source turns into outcomes. CAPTURED: the one answer the lane image (udisks2 2.9.4-4+deb12u2, no system bus)
 * gives to every command. WRITTEN from udisks' documentation (the D-Bus error names of org.freedesktop.UDisks2.Error, which udisksctl prints
 * as `GDBus.Error:<name>: <text>`): every other answer below.
 */
const CAPTURED_NO_DAEMON = 'Error connecting to the udisks daemon: Could not connect: No such file or directory';
const WRITTEN = {
  busy: 'Error unmounting /dev/sdb1: GDBus.Error:org.freedesktop.UDisks2.Error.DeviceBusy: Error unmounting /dev/sdb1: target is busy',
  canObtain: 'Error mounting /dev/sdb1: GDBus.Error:org.freedesktop.UDisks2.Error.NotAuthorizedCanObtain: Not authorized to perform operation',
  dismissed: 'Error mounting /dev/sdb1: GDBus.Error:org.freedesktop.UDisks2.Error.NotAuthorizedDismissed: Not authorized to perform operation',
  notAuthorized: 'Error mounting /dev/sdb1: GDBus.Error:org.freedesktop.UDisks2.Error.NotAuthorized: Not authorized to perform operation',
  already: "Error mounting /dev/sdb1: GDBus.Error:org.freedesktop.UDisks2.Error.AlreadyMounted: Device /dev/sdb1 is already mounted at `/media/alice/CARD'.",
  notMounted: "Error unmounting /dev/sdb1: GDBus.Error:org.freedesktop.UDisks2.Error.NotMounted: Device `/dev/sdb1' is not mounted",
  failed: 'Error mounting /dev/sdb1: GDBus.Error:org.freedesktop.UDisks2.Error.Failed: Error mounting system-managed device /dev/sdb1: wrong fs type',
};

const exited = (stderr: string): SysError => new SysError('udisksctl', [], 1, stderr);
const runnerGiving = (outcome: string | Error): { run: SourceRunner; calls: Array<{ cmd: string; args: string[]; opts: Parameters<SourceRunner>[2] }> } => {
  const calls: Array<{ cmd: string; args: string[]; opts: Parameters<SourceRunner>[2] }> = [];
  const run: SourceRunner = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (outcome instanceof Error) throw outcome;
    return { stdout: outcome, stderr: '', code: 0 };
  };
  return { run, calls };
};

describe('the only udisksctl argument lists AIM issues', () => {
  it('mount is read-only, by device node, and never asks for a dialog', () => {
    expect(mountArgs('/dev/sdb1')).toEqual(['mount', '--block-device', '/dev/sdb1', '--options', 'ro', '--no-user-interaction']);
  });

  it('unmount is for the one node and never asks for a dialog', () => {
    expect(unmountArgs('/dev/sdb1')).toEqual(['unmount', '--block-device', '/dev/sdb1', '--no-user-interaction']);
  });

  it('are run as udisksctl in the C locale and bounded, through the injected runner', async () => {
    const mount = runnerGiving('Mounted /dev/sdb1 at /media/alice/CARD.');
    await udisksMount(mount.run, '/dev/sdb1');
    const unmount = runnerGiving('Unmounted /dev/sdb1.');
    await udisksUnmount(unmount.run, '/dev/sdb1');
    expect(mount.calls).toEqual([{ cmd: 'udisksctl', args: mountArgs('/dev/sdb1'), opts: { timeoutMs: 30_000, env: { LC_ALL: 'C' } } }]);
    expect(unmount.calls).toEqual([{ cmd: 'udisksctl', args: unmountArgs('/dev/sdb1'), opts: { timeoutMs: 10_000, env: { LC_ALL: 'C' } } }]);
  });
});

describe('udisksMount outcomes', () => {
  it('success is a mount AIM made; the text of the answer is not read', async () => {
    expect(await udisksMount(runnerGiving('whatever the text is').run, '/dev/sdb1')).toEqual({ ok: true, made: true });
  });

  it('AlreadyMounted is a success that AIM did not make', async () => {
    expect(await udisksMount(runnerGiving(exited(WRITTEN.already)).run, '/dev/sdb1')).toEqual({ ok: true, made: false });
  });

  it.each([
    ['DeviceBusy', exited(WRITTEN.busy), 'busy'],
    ['NotAuthorizedCanObtain', exited(WRITTEN.canObtain), 'not-allowed'],
    ['NotAuthorizedDismissed', exited(WRITTEN.dismissed), 'not-allowed'],
    ['NotAuthorized', exited(WRITTEN.notAuthorized), 'not-allowed'],
    ['the daemon not reachable (captured)', exited(CAPTURED_NO_DAEMON), 'daemon'],
    ['udisksctl missing', new SysError('udisksctl', [], null, 'spawn udisksctl ENOENT', 'udisksctl failed', 'failed'), 'missing'],
    ['a time-out', new SysError('udisksctl', [], null, '', 'udisksctl timed out', 'timeout'), 'timeout'],
    ['another udisks error', exited(WRITTEN.failed), 'other'],
  ] as const)('%s is %s', async (_name, error, failure) => {
    const outcome = await udisksMount(runnerGiving(error).run, '/dev/sdb1');
    expect(outcome).toMatchObject({ ok: false, failure });
  });

  it('matches udisks\' error names, not its English: a changed sentence under the same name is the same answer', async () => {
    const reworded = exited('Fehler: GDBus.Error:org.freedesktop.UDisks2.Error.DeviceBusy: Gerät belegt');
    expect(await udisksMount(runnerGiving(reworded).run, '/dev/sdb1')).toMatchObject({ ok: false, failure: 'busy' });
  });
});

describe('udisksUnmount outcomes', () => {
  it('success unmounted it', async () => {
    expect(await udisksUnmount(runnerGiving('Unmounted /dev/sdb1.').run, '/dev/sdb1')).toEqual({ ok: true, wasMounted: true });
  });

  it('NotMounted is a success: the card is not mounted, so it is safe to remove', async () => {
    expect(await udisksUnmount(runnerGiving(exited(WRITTEN.notMounted)).run, '/dev/sdb1')).toEqual({ ok: true, wasMounted: false });
  });

  it.each([
    ['DeviceBusy', exited(WRITTEN.busy), 'busy'],
    ['NotAuthorizedCanObtain', exited(WRITTEN.canObtain), 'not-allowed'],
    ['the daemon not reachable (captured)', exited(CAPTURED_NO_DAEMON), 'daemon'],
    ['udisksctl missing', new SysError('udisksctl', [], null, 'spawn udisksctl ENOENT', 'udisksctl failed', 'failed'), 'missing'],
    ['a time-out', new SysError('udisksctl', [], null, '', 'udisksctl timed out', 'timeout'), 'timeout'],
    ['another udisks error', exited(WRITTEN.failed), 'other'],
  ] as const)('%s is %s', async (_name, error, failure) => {
    expect(await udisksUnmount(runnerGiving(error).run, '/dev/sdb1')).toMatchObject({ ok: false, failure });
  });

  it('never throws: a runner that rejects with something that is not an Error is an other', async () => {
    const run: SourceRunner = () => Promise.reject(new Error('boom'));
    expect(await udisksUnmount(run, '/dev/sdb1')).toMatchObject({ ok: false, failure: 'other' });
  });
});

describe('the words a user reads', () => {
  const FAILURES: UdisksFailure[] = ['busy', 'not-allowed', 'daemon', 'missing', 'timeout', 'other'];

  it('name no Windows, in any case, for a mount or an unmount', () => {
    for (const failure of FAILURES) {
      expect(mountRefusal({ failure, detail: 'x' }), `mount ${failure}`).not.toMatch(/windows/i);
      expect(unmountRefusal({ failure, detail: 'x' }), `unmount ${failure}`).not.toMatch(/windows/i);
    }
  });

  it('say, for a refusal of the desktop, that AIM shows no password dialog, and what to do instead', () => {
    expect(mountRefusal({ failure: 'not-allowed', detail: '' })).toBe(
      "The desktop did not allow AIM to mount this card, and AIM never shows a password dialog. Open the card in your file manager and AIM will read it there.",
    );
    expect(unmountRefusal({ failure: 'not-allowed', detail: '' })).toBe(
      'The desktop did not allow AIM to eject this card, and AIM never shows a password dialog. Eject it in your file manager before removing it.',
    );
  });

  it('say, for a busy card, that something is using it, without naming what', () => {
    expect(unmountRefusal({ failure: 'busy', detail: '' })).toBe('Another program is using this card, so it was not ejected. Close what is using it, then try again.');
    expect(mountRefusal({ failure: 'busy', detail: '' })).toBe('Another program is using this card, so AIM could not mount it. Close what is using it, then try again.');
  });

  it('say, for an unreachable disk service and a missing udisksctl, what is wrong and what to do', () => {
    expect(unmountRefusal({ failure: 'daemon', detail: '' })).toBe("AIM cannot reach the desktop's disk service (udisks), so it cannot eject this card. Eject it in your file manager before removing it.");
    expect(mountRefusal({ failure: 'daemon', detail: '' })).toBe("AIM cannot reach the desktop's disk service (udisks), so it cannot mount this card. Open it in your file manager and AIM will read it there.");
    expect(unmountRefusal({ failure: 'missing', detail: '' })).toBe('udisksctl is not installed, so AIM cannot eject this card. Install it with: sudo apt install udisks2');
    expect(mountRefusal({ failure: 'missing', detail: '' })).toBe('udisksctl is not installed, so AIM cannot mount this card. Install it with: sudo apt install udisks2');
  });

  it('say a time-out as one, and any other answer with the disk service\'s own words', () => {
    expect(unmountRefusal({ failure: 'timeout', detail: '' })).toBe("The desktop's disk service did not answer in time. Try again in a moment.");
    expect(mountRefusal({ failure: 'other', detail: 'wrong fs type' })).toBe("The desktop's disk service could not mount this card: wrong fs type");
    expect(unmountRefusal({ failure: 'other', detail: 'wrong fs type' })).toBe("The desktop's disk service could not eject this card: wrong fs type");
  });
});

describe('the words of an answer udisks has no name for', () => {
  it('keeps the first character of a text with no error name, and none of the runner\'s own prefix', async () => {
    const error = new SysError('udisksctl', ['mount'], 1, 'Error looking up object for device /dev/sdb1');
    expect(error.message).toContain('exited with code 1');
    const outcome = await udisksMount(runnerGiving(error).run, '/dev/sdb1');
    expect(outcome).toEqual({ ok: false, failure: 'other', detail: 'Error looking up object for device /dev/sdb1' });
    expect(mountRefusal(outcome as UdisksRefusal)).toBe("The desktop's disk service could not mount this card: Error looking up object for device /dev/sdb1");
  });

  it('keeps what follows an error name that has no sentence after it', async () => {
    const outcome = await udisksUnmount(runnerGiving(exited('Error unmounting /dev/sdb1: GDBus.Error:org.freedesktop.UDisks2.Error.Failed')).run, '/dev/sdb1');
    expect(outcome).toEqual({ ok: false, failure: 'other', detail: 'Failed' });
  });

  it('takes the sentence after the error name, as before, and a plain Error\'s message whole', async () => {
    expect(await udisksMount(runnerGiving(exited(WRITTEN.failed)).run, '/dev/sdb1')).toMatchObject({ detail: 'Error mounting system-managed device /dev/sdb1: wrong fs type' });
    expect(await udisksMount(runnerGiving(new Error('boom')).run, '/dev/sdb1')).toMatchObject({ failure: 'other', detail: 'boom' });
  });
});
