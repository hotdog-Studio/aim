import { ALREADY, BUSY, DENIED, Desktop, MISSING, NOT_MOUNTED, NO_DAEMON, TIMEOUT, fixture } from '../../test/helpers/fake-desktop.ts';
import { CANNOT_FIND_MESSAGE, CANNOT_READ_MESSAGE, DESKTOP_MOUNT_UNREADABLE_MESSAGE, EJECT_NO_ANSWER_MESSAGE_LINUX, mountRefusal, unmountRefusal } from './udisks.ts';
import { linuxLister } from './volume-lister-linux.ts';
import { EJECT_CHANGED_MESSAGE } from './volume-lister-win.ts';
import type { VolumeInfo, VolumeLister } from './volume-lister.ts';

/**
 * The Linux lister's mount, release and eject over a fake desktop: a stand-in for lsblk and udisksctl whose mount points change when a
 * mount or unmount request succeeds. The lsblk text is the written fixtures of test/fixtures/lsblk; every udisksctl answer is written from
 * udisks' documentation (the error names of org.freedesktop.UDisks2.Error), except the line for an unreachable service, which is as udisksctl
 * 2.9.4 printed it on a machine with no system bus.
 */
const unmountedCard = (): Desktop => new Desktop(fixture('desktop-unmounted.json'));
const log: string[] = [];
const listerOver = (desktop: Desktop, readable: (dir: string) => boolean = () => true): Required<VolumeLister> =>
  linuxLister({ run: desktop.run, log: (line) => log.push(line), readable: async (dir) => readable(dir) });
const sdb1 = async (lister: VolumeLister): Promise<VolumeInfo> => {
  const found = (await lister.list()).find((v) => v.devPath === '/dev/sdb1');
  if (found === undefined) throw new Error('sdb1 not listed');
  return found;
};

let current: Desktop | undefined;
beforeEach(() => {
  log.length = 0;
  current = undefined;
});

/** Every udisksctl call of a test: a mount or an unmount, of a device node, never asking for a dialog; and never a power-off. */
afterEach(() => {
  for (const call of current?.udisksCalls() ?? []) {
    expect(['mount', 'unmount'], call.args.join(' ')).toContain(call.args[0]);
    expect(call.args, call.args.join(' ')).toContain('--no-user-interaction');
    for (const word of ['power-off', 'lock', 'unlock', 'loop-setup', 'loop-delete', 'eject', 'smart-simulate', 'dump', 'monitor']) expect(call.args, word).not.toContain(word);
    expect(call.args[1]).toBe('--block-device');
  }
  for (const call of current?.calls ?? []) expect(['lsblk', 'udisksctl']).toContain(call.cmd);
});

const desktopOf = (d: Desktop): Desktop => (current = d);

describe('mount: the desktop mounts it read-only and AIM reads where it is', () => {
  it('runs one udisksctl mount, reads the mount point from a fresh lsblk listing, and returns it', async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const volume = await sdb1(lister);
    d.calls.length = 0;
    expect(await lister.mount(volume)).toBe('/run/media/alice/CARD');
    expect(d.calls.map((c) => c.cmd)).toEqual(['udisksctl', 'lsblk']);
    expect(d.calls[0]!.args).toEqual(['mount', '--block-device', '/dev/sdb1', '--options', 'ro', '--no-user-interaction']);
  });

  it('refuses a mount point the process cannot read, and undoes the mount AIM made', async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d, (dir) => dir !== '/run/media/alice/CARD');
    const volume = await sdb1(lister);
    await expect(lister.mount(volume)).rejects.toThrow(CANNOT_READ_MESSAGE);
    expect(d.verbs()).toEqual(['mount', 'unmount']);
    expect(d.node('/dev/sdb1').mountpoints).toEqual([null]);
  });

  it('refuses a node the fresh listing does not show mounted, and undoes the mount AIM made', async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const volume = await sdb1(lister);
    d.hideMount = true;
    await expect(lister.mount(volume)).rejects.toThrow(CANNOT_READ_MESSAGE);
    expect(d.verbs()).toEqual(['mount', 'unmount']);
  });

  it('refuses, and undoes the mount, when the fresh lsblk listing fails', async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const volume = await sdb1(lister);
    d.lsblkFailsAfterMount = true;
    await expect(lister.mount(volume)).rejects.toThrow(CANNOT_READ_MESSAGE);
    expect(d.verbs()).toEqual(['mount', 'unmount']);
  });

  it('refuses a node that holds another card by the time the mount is read back, and undoes the mount AIM made: its files are not recorded as this card', async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const volume = await sdb1(lister);
    d.swapAfterMount = { uuid: 'DEAD-BEEF', label: 'OTHER' };
    await expect(lister.mount(volume)).rejects.toThrow('has changed since it was listed');
    expect(d.verbs()).toEqual(['mount', 'unmount']);
    await lister.release(volume);
    expect(d.verbs()).toEqual(['mount', 'unmount']);
  });

  it("a mount the desktop made that is then unreadable or gone is refused in words that do not say AIM mounted it, and nothing is unmounted", async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d, (dir) => dir !== '/media/alice/CARD');
    const volume = await sdb1(lister);
    d.mountAnswer = ALREADY;
    d.node('/dev/sdb1').mountpoints = ['/media/alice/CARD'];
    await expect(lister.mount(volume)).rejects.toThrow(DESKTOP_MOUNT_UNREADABLE_MESSAGE);
    d.node('/dev/sdb1').mountpoints = [null];
    await expect(lister.mount(volume)).rejects.toThrow(DESKTOP_MOUNT_UNREADABLE_MESSAGE);
    expect(DESKTOP_MOUNT_UNREADABLE_MESSAGE).not.toMatch(/AIM mounted|windows/i);
    expect(d.verbs()).toEqual(['mount', 'mount']);
  });

  it("uses the listed mount when the desktop had already mounted it, and does not count it as AIM's: release unmounts nothing", async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const volume = await sdb1(lister);
    d.mountAnswer = ALREADY;
    d.node('/dev/sdb1').mountpoints = ['/media/alice/CARD'];
    expect(await lister.mount(volume)).toBe('/media/alice/CARD');
    await lister.release(volume);
    expect(d.verbs()).toEqual(['mount']);
  });

  it.each([
    ['not authorised', DENIED, { failure: 'not-allowed', detail: '' }],
    ['busy', BUSY, { failure: 'busy', detail: '' }],
    ['the daemon not reachable', NO_DAEMON, { failure: 'daemon', detail: '' }],
    ['udisksctl missing', MISSING, { failure: 'missing', detail: '' }],
    ['a time-out', TIMEOUT, { failure: 'timeout', detail: '' }],
  ] as const)('%s: refuses in plain words, mounts nothing and remembers nothing', async (_name, answer, refusal) => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const volume = await sdb1(lister);
    d.mountAnswer = answer;
    await expect(lister.mount(volume)).rejects.toThrow(mountRefusal(refusal));
    await lister.release(volume);
    expect(d.verbs()).toEqual(['mount']);
  });

  it('refuses a volume that has no device node, and runs nothing', async () => {
    const d = desktopOf(unmountedCard());
    await expect(listerOver(d).mount({ id: 'x', mount: '', removable: true, hasMedia: true })).rejects.toThrow('no device node');
    expect(d.calls).toEqual([]);
  });
});

describe('release: only what AIM mounted is unmounted', () => {
  it('unmounts the node AIM mounted, once, and forgets it', async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const volume = await sdb1(lister);
    await lister.mount(volume);
    await lister.release(volume);
    await lister.release(volume);
    expect(d.udisksCalls().map((c) => c.args)).toEqual([
      ['mount', '--block-device', '/dev/sdb1', '--options', 'ro', '--no-user-interaction'],
      ['unmount', '--block-device', '/dev/sdb1', '--no-user-interaction'],
    ]);
  });

  it('never unmounts a card the desktop mounted', async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const mounted = (await lister.list()).find((v) => v.devPath === '/dev/sdc1')!;
    await lister.release(mounted);
    expect(d.udisksCalls()).toEqual([]);
  });

  it('says a busy unmount once and forgets the mount: it never retries by itself, and never rejects', async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const volume = await sdb1(lister);
    await lister.mount(volume);
    d.unmountAnswer = BUSY;
    await expect(lister.release(volume)).resolves.toBeUndefined();
    await lister.release(volume);
    expect(d.verbs().filter((verb) => verb === 'unmount')).toHaveLength(1);
    expect(log.filter((line) => line.includes('/dev/sdb1') && line.includes('not unmounted'))).toHaveLength(1);
  });

  it('the two cards of a two-slot reader are mounted and released independently', async () => {
    const d = desktopOf(new Desktop(fixture('desktop-two-slot-reader.json')));
    for (const path of ['/dev/sdb1', '/dev/sdc1']) d.node(path).mountpoints = [null];
    const lister = listerOver(d);
    const [one, two] = await lister.list();
    await lister.mount(one!);
    await lister.mount(two!);
    await lister.release(one!);
    expect(d.udisksCalls().map((c) => `${c.args[0]} ${c.args[2]}`)).toEqual(['mount /dev/sdb1', 'mount /dev/sdc1', 'unmount /dev/sdb1']);
    await lister.release(two!);
    expect(d.udisksCalls().map((c) => `${c.args[0]} ${c.args[2]}`).at(-1)).toBe('unmount /dev/sdc1');
  });
});

describe('eject: unmount that one filesystem, never power anything off', () => {
  const mountedCard = async (d: Desktop): Promise<{ lister: Required<VolumeLister>; volume: VolumeInfo }> => {
    d.node('/dev/sdb1').mountpoints = ['/media/alice/CARD'];
    const lister = listerOver(d);
    return { lister, volume: await sdb1(lister) };
  };

  it('is ejected when the unmount succeeds, asked for the node of the volume and nothing else', async () => {
    const d = desktopOf(unmountedCard());
    const { lister, volume } = await mountedCard(d);
    expect(await lister.eject(volume.mount, volume)).toEqual({ ejected: true });
    expect(d.udisksCalls().map((c) => c.args)).toEqual([['unmount', '--block-device', '/dev/sdb1', '--no-user-interaction']]);
  });

  it('is ejected when the node was not mounted at all', async () => {
    const d = desktopOf(unmountedCard());
    const { lister, volume } = await mountedCard(d);
    d.unmountAnswer = NOT_MOUNTED;
    expect(await lister.eject(volume.mount, volume)).toEqual({ ejected: true });
  });

  it("unmounts a card the desktop mounted, and a card AIM mounted, and forgets AIM's record", async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const volume = await sdb1(lister);
    await lister.mount(volume);
    expect(await lister.eject('/run/media/alice/CARD', volume)).toEqual({ ejected: true });
    await lister.release(volume);
    expect(d.verbs()).toEqual(['mount', 'unmount']);
  });

  it.each([
    ['busy', BUSY, { failure: 'busy', detail: '' }],
    ['not authorised', DENIED, { failure: 'not-allowed', detail: '' }],
    ['the daemon not reachable', NO_DAEMON, { failure: 'daemon', detail: '' }],
    ['udisksctl missing', MISSING, { failure: 'missing', detail: '' }],
    ['a time-out', TIMEOUT, { failure: 'timeout', detail: '' }],
  ] as const)('%s: not ejected, in use, with Linux words', async (_name, answer, refusal) => {
    const d = desktopOf(unmountedCard());
    const { lister, volume } = await mountedCard(d);
    d.unmountAnswer = answer;
    expect(await lister.eject(volume.mount, volume)).toEqual({ ejected: false, reason: 'in_use', message: unmountRefusal(refusal) });
  });

  it('refuses a volume with no device node in plain words and runs nothing', async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const result = await lister.eject('/media/x', { id: 'x', mount: '/media/x', removable: true, hasMedia: true });
    expect(result).toEqual({ ejected: false, reason: 'in_use', message: CANNOT_FIND_MESSAGE });
    expect(d.calls).toEqual([]);
  });

  it('never runs a power-off, whatever the outcome: every recorded call of this file is a mount or an unmount (afterEach)', async () => {
    const d = desktopOf(unmountedCard());
    const { lister, volume } = await mountedCard(d);
    d.unmountAnswer = BUSY;
    await lister.eject(volume.mount, volume);
    d.unmountAnswer = undefined;
    await lister.eject(volume.mount, volume);
    expect(d.verbs()).toEqual(['unmount', 'unmount']);
  });

  describe('the card in the node is checked again before anything is unmounted', () => {
    it('a card swapped into the node and mounted by the desktop is not unmounted: the eject is refused as a changed card, and the new card stays mounted', async () => {
      const d = desktopOf(unmountedCard());
      const { lister, volume } = await mountedCard(d);
      const node = d.node('/dev/sdb1');
      node.uuid = 'DEAD-BEEF';
      node.label = 'OTHER';
      node.mountpoints = ['/media/alice/OTHER'];
      expect(await lister.eject(volume.mount, volume)).toEqual({ ejected: false, reason: 'in_use', message: EJECT_CHANGED_MESSAGE });
      expect(d.udisksCalls()).toEqual([]);
      expect(node.mountpoints).toEqual(['/media/alice/OTHER']);
    });

    it('a card swapped into the node that nobody mounted is refused the same way', async () => {
      const d = desktopOf(unmountedCard());
      const { lister, volume } = await mountedCard(d);
      const node = d.node('/dev/sdb1');
      node.uuid = 'DEAD-BEEF';
      node.mountpoints = [null];
      expect(await lister.eject(volume.mount, volume)).toEqual({ ejected: false, reason: 'in_use', message: EJECT_CHANGED_MESSAGE });
      expect(d.udisksCalls()).toEqual([]);
    });

    it('a listing that fails is refused with the words that say AIM could not check the slot, and nothing is unmounted', async () => {
      const d = desktopOf(unmountedCard());
      const { lister, volume } = await mountedCard(d);
      d.lsblkFails = true;
      expect(await lister.eject(volume.mount, volume)).toEqual({ ejected: false, reason: 'in_use', message: EJECT_NO_ANSWER_MESSAGE_LINUX });
      expect(EJECT_NO_ANSWER_MESSAGE_LINUX).toBe('AIM could not check the card in this slot. Try again in a moment.');
      expect(EJECT_NO_ANSWER_MESSAGE_LINUX).not.toMatch(/windows/i);
      expect(d.udisksCalls()).toEqual([]);
      expect(d.node('/dev/sdb1').mountpoints).toEqual(['/media/alice/CARD']);
    });

    it('a node that is gone from the listing is ejected, and nothing is run', async () => {
      const d = desktopOf(unmountedCard());
      const { lister, volume } = await mountedCard(d);
      d.node('/dev/sdb').children = [];
      expect(await lister.eject(volume.mount, volume)).toEqual({ ejected: true });
      expect(d.udisksCalls()).toEqual([]);
    });

    it('the same card that is not mounted is ejected, and nothing is run', async () => {
      const d = desktopOf(unmountedCard());
      const { lister, volume } = await mountedCard(d);
      d.node('/dev/sdb1').mountpoints = [null];
      expect(await lister.eject(volume.mount, volume)).toEqual({ ejected: true });
      expect(d.udisksCalls()).toEqual([]);
    });

    it('a card that is mounted where the process cannot read is still unmounted: one unmount is asked and its answer is returned', async () => {
      const d = desktopOf(unmountedCard());
      const state = { readable: true };
      const lister = listerOver(d, () => state.readable);
      d.node('/dev/sdb1').mountpoints = ['/media/alice/CARD'];
      const volume = await sdb1(lister);
      state.readable = false;
      expect(await lister.eject(volume.mount, volume)).toEqual({ ejected: true });
      expect(d.udisksCalls().map((c) => c.args)).toEqual([['unmount', '--block-device', '/dev/sdb1', '--no-user-interaction']]);
      expect(d.node('/dev/sdb1').mountpoints).toEqual([null]);
      d.node('/dev/sdb1').mountpoints = ['/media/alice/CARD'];
      d.unmountAnswer = BUSY;
      expect(await lister.eject(volume.mount, volume)).toEqual({ ejected: false, reason: 'in_use', message: unmountRefusal({ failure: 'busy', detail: '' }) });
    });

    it('a mount that does not answer at the eject is still unmounted: the eject does not wait for the mount to be opened', async () => {
      const d = desktopOf(unmountedCard());
      const state = { hang: false };
      const lister = linuxLister({
        run: d.run,
        log: (line) => log.push(line),
        readable: (dir) => (state.hang ? new Promise<boolean>(() => undefined) : Promise.resolve(dir !== '')),
      });
      d.node('/dev/sdb1').mountpoints = ['/media/alice/CARD'];
      const volume = await sdb1(lister);
      state.hang = true;
      expect(await lister.eject(volume.mount, volume)).toEqual({ ejected: true });
      expect(d.udisksCalls().map((c) => c.args[0])).toEqual(['unmount']);
    });

    it('a node that is still there but is no longer a card AIM offers is refused as a changed card, and nothing is unmounted', async () => {
      const d = desktopOf(unmountedCard());
      const { lister, volume } = await mountedCard(d);
      d.node('/dev/sdb1').fstype = 'ext4';
      expect(await lister.eject(volume.mount, volume)).toEqual({ ejected: false, reason: 'in_use', message: EJECT_CHANGED_MESSAGE });
      expect(d.udisksCalls()).toEqual([]);
    });

    it('an lsblk without a mount column cannot say what is mounted: the eject is refused as not checked, and nothing is unmounted', async () => {
      const d = desktopOf(unmountedCard());
      const { lister, volume } = await mountedCard(d);
      const strip = (nodes: Array<Record<string, unknown>>): void => {
        for (const node of nodes) {
          delete node.mountpoints;
          delete node.mountpoint;
          strip((node.children as Array<Record<string, unknown>> | undefined) ?? []);
        }
      };
      strip(d.tree.blockdevices);
      expect(await lister.eject(volume.mount, volume)).toEqual({ ejected: false, reason: 'in_use', message: EJECT_NO_ANSWER_MESSAGE_LINUX });
      expect(d.udisksCalls()).toEqual([]);
    });

    it('forgets the mount AIM made only when the eject goes ahead: a refused one leaves the record, so the close still undoes it', async () => {
      const d = desktopOf(unmountedCard());
      const lister = listerOver(d);
      const volume = await sdb1(lister);
      await lister.mount(volume);
      d.lsblkFails = true;
      expect((await lister.eject('/run/media/alice/CARD', volume)).ejected).toBe(false);
      d.lsblkFails = false;
      await lister.release(volume);
      expect(d.verbs()).toEqual(['mount', 'unmount']);
    });
  });

  it('ejecting one slot of a two-slot reader leaves the other mounted and listed', async () => {
    const d = desktopOf(new Desktop(fixture('desktop-two-slot-reader.json')));
    const lister = listerOver(d);
    const [one, two] = await lister.list();
    expect(await lister.eject(one!.mount, one)).toEqual({ ejected: true });
    expect(d.udisksCalls().map((c) => c.args[2])).toEqual(['/dev/sdb1']);
    expect(d.node('/dev/sdc1').mountpoints).toEqual(['/media/alice/SLOT2']);
    const after = await lister.list();
    expect(after.map((v) => [v.devPath, v.mount])).toEqual([
      ['/dev/sdb1', ''],
      ['/dev/sdc1', '/media/alice/SLOT2'],
    ]);
    expect(after[1]?.id).toBe(two?.id);
  });
});

describe('confirm for a card listed unmounted (the desktop may mount it before AIM opens it)', () => {
  it('says same when the desktop mounted it in between, and the mount then meets AlreadyMounted and opens where the desktop put it, remembering nothing', async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const volume = await sdb1(lister);
    expect(volume.mount).toBe('');
    d.node('/dev/sdb1').mountpoints = ['/media/alice/CARD'];
    d.mountAnswer = ALREADY;
    expect(await lister.confirm(volume.mount, volume)).toBe('same');
    expect(await lister.mount(volume)).toBe('/media/alice/CARD');
    await lister.release(volume);
    expect(d.verbs()).toEqual(['mount']);
  });

  it('says same while it is still not mounted', async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const volume = await sdb1(lister);
    expect(await lister.confirm(volume.mount, volume)).toBe('same');
  });

  it('says changed when another card is in the node, mounted or not, and when the card is gone', async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const volume = await sdb1(lister);
    d.node('/dev/sdb1').uuid = 'DEAD-BEEF';
    expect(await lister.confirm(volume.mount, volume)).toBe('changed');
    d.node('/dev/sdb1').mountpoints = ['/media/alice/CARD'];
    expect(await lister.confirm(volume.mount, volume)).toBe('changed');
    d.node('/dev/sdb1').fstype = null;
    expect(await lister.confirm(volume.mount, volume)).toBe('changed');
  });

  it('says unknown when lsblk does not answer', async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const volume = await sdb1(lister);
    d.lsblkFails = true;
    expect(await lister.confirm(volume.mount, volume)).toBe('unknown');
  });
});

describe('release after the card in the node changed (only a mount AIM made, of this very card, is undone)', () => {
  const mountedByAim = async (): Promise<{ d: Desktop; lister: Required<VolumeLister>; volume: VolumeInfo }> => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const volume = await sdb1(lister);
    await lister.mount(volume);
    d.calls.length = 0;
    return { d, lister, volume };
  };

  it('a card swapped into the node and mounted by the desktop is never unmounted: nothing runs but one listing', async () => {
    const { d, lister, volume } = await mountedByAim();
    const node = d.node('/dev/sdb1');
    node.uuid = 'DEAD-BEEF';
    node.label = 'OTHER';
    node.mountpoints = ['/media/alice/OTHER'];
    await lister.release(volume);
    expect(d.calls.map((c) => c.cmd)).toEqual(['lsblk']);
    expect(node.mountpoints).toEqual(['/media/alice/OTHER']);
  });

  it('a card that was pulled is forgotten without an unmount and without a word in the log', async () => {
    const { d, lister, volume } = await mountedByAim();
    d.node('/dev/sdb').children = [];
    log.length = 0;
    await lister.release(volume);
    expect(d.udisksCalls()).toEqual([]);
    expect(log).toEqual([]);
  });

  it('a close that cannot list says nothing, unmounts nothing and forgets', async () => {
    const { d, lister, volume } = await mountedByAim();
    d.lsblkFails = true;
    await lister.release(volume);
    d.lsblkFails = false;
    await lister.release(volume);
    expect(d.udisksCalls()).toEqual([]);
    expect(log).toEqual([]);
  });

  it('the same card, still mounted, is unmounted at the close, once', async () => {
    const { d, lister, volume } = await mountedByAim();
    await lister.release(volume);
    expect(d.udisksCalls().map((c) => c.args)).toEqual([['unmount', '--block-device', '/dev/sdb1', '--no-user-interaction']]);
    await lister.release(volume);
    expect(d.udisksCalls()).toHaveLength(1);
  });

  it('the same card whose mount the process can no longer read is still unmounted at the close', async () => {
    const d = desktopOf(unmountedCard());
    const state = { readable: true };
    const lister = listerOver(d, () => state.readable);
    const volume = await sdb1(lister);
    await lister.mount(volume);
    d.calls.length = 0;
    state.readable = false;
    await lister.release(volume);
    expect(d.udisksCalls().map((c) => c.args)).toEqual([['unmount', '--block-device', '/dev/sdb1', '--no-user-interaction']]);
    expect(d.node('/dev/sdb1').mountpoints).toEqual([null]);
  });

  it('a card that is no longer mounted (the desktop ejected it) is forgotten without an unmount', async () => {
    const { d, lister, volume } = await mountedByAim();
    d.node('/dev/sdb1').mountpoints = [null];
    await lister.release(volume);
    expect(d.udisksCalls()).toEqual([]);
  });
});
