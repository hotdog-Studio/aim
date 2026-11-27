import { readFileSync } from 'node:fs';
import type { SourceRunner } from '@aim/core/plugins';
import { SysError } from '../sys.ts';
import { CANNOT_READ_MESSAGE, DESKTOP_MOUNT_UNREADABLE_MESSAGE, mountRefusal, unmountRefusal } from './udisks.ts';
import { linuxLister } from './volume-lister-linux.ts';
import type { VolumeInfo } from './volume-lister.ts';

/**
 * The Linux lister's mount, release and eject over a fake desktop: a stand-in for lsblk and udisksctl whose mount points change when a
 * mount or unmount request succeeds. The lsblk text is the written fixtures of test/fixtures/lsblk; every udisksctl answer is WRITTEN from
 * udisks' documentation (error names of org.freedesktop.UDisks2.Error), except the daemon-not-reachable line, which is CAPTURED in the lane image.
 */
const FIXTURES = new URL('../../../../test/fixtures/lsblk/', import.meta.url);
const fixture = (name: string): { blockdevices: Array<Record<string, unknown>> } => JSON.parse(readFileSync(new URL(name, FIXTURES), 'utf8'));

const CAPTURED_NO_DAEMON = 'Error connecting to the udisks daemon: Could not connect: No such file or directory';
const err = (stderr: string): SysError => new SysError('udisksctl', [], 1, stderr);
const BUSY = err('Error unmounting /dev/sdb1: GDBus.Error:org.freedesktop.UDisks2.Error.DeviceBusy: target is busy');
const DENIED = err('Error mounting /dev/sdb1: GDBus.Error:org.freedesktop.UDisks2.Error.NotAuthorizedCanObtain: Not authorized to perform operation');
const ALREADY = err("Error mounting /dev/sdb1: GDBus.Error:org.freedesktop.UDisks2.Error.AlreadyMounted: Device /dev/sdb1 is already mounted at `/media/alice/CARD'.");
const NOT_MOUNTED = err("Error unmounting /dev/sdb1: GDBus.Error:org.freedesktop.UDisks2.Error.NotMounted: Device `/dev/sdb1' is not mounted");
const NO_DAEMON = err(CAPTURED_NO_DAEMON);
const MISSING = new SysError('udisksctl', [], null, 'spawn udisksctl ENOENT', 'udisksctl failed', 'failed');
const TIMEOUT = new SysError('udisksctl', [], null, '', 'udisksctl timed out', 'timeout');

interface Call {
  cmd: string;
  args: string[];
}

/** Every node of the tree, with its parent disk's flags already on it in the fixtures. */
const nodesOf = (docs: Array<Record<string, unknown>>): Array<Record<string, unknown>> =>
  docs.flatMap((n) => [n, ...nodesOf((n.children as Array<Record<string, unknown>> | undefined) ?? [])]);

class Desktop {
  readonly tree: { blockdevices: Array<Record<string, unknown>> };
  readonly calls: Call[] = [];
  /** What the next `udisksctl mount` and `unmount` do: success, or an error to throw. */
  mountAnswer: Error | undefined;
  unmountAnswer: Error | undefined;
  /** Where a successful mount puts the card. */
  mountPoint = '/run/media/alice/CARD';
  /** The next lsblk fails. */
  lsblkFails = false;
  /** A successful mount that the next lsblk does not show (the desktop did not mount it where lsblk can see). */
  hideMount = false;
  /** lsblk fails from the moment a mount has succeeded. */
  lsblkFailsAfterMount = false;

  constructor(tree: { blockdevices: Array<Record<string, unknown>> }) {
    this.tree = tree;
  }

  node(path: string): Record<string, unknown> {
    const found = nodesOf(this.tree.blockdevices).find((n) => n.path === path);
    if (found === undefined) throw new Error(`no node ${path}`);
    return found;
  }

  run: SourceRunner = async (cmd, args) => {
    this.calls.push({ cmd, args });
    if (cmd === 'lsblk') {
      if (this.lsblkFails) throw new SysError('lsblk', args, 1, 'lsblk: failed');
      return { stdout: JSON.stringify(this.tree), stderr: '', code: 0 };
    }
    if (cmd !== 'udisksctl') throw new Error(`unexpected program ${cmd}`);
    const node = this.node(args[2]!);
    if (args[0] === 'mount') {
      if (this.mountAnswer !== undefined) throw this.mountAnswer;
      if (!this.hideMount) node.mountpoints = [this.mountPoint];
      if (this.lsblkFailsAfterMount) this.lsblkFails = true;
      return { stdout: `Mounted ${args[2]} at ${this.mountPoint}.`, stderr: '', code: 0 };
    }
    if (this.unmountAnswer !== undefined) throw this.unmountAnswer;
    node.mountpoints = [null];
    this.lsblkFails = false;
    return { stdout: `Unmounted ${args[2]}.`, stderr: '', code: 0 };
  };

  udisksCalls = (): Call[] => this.calls.filter((c) => c.cmd === 'udisksctl');
}

const unmountedCard = (): Desktop => new Desktop(fixture('desktop-unmounted.json'));
const log: string[] = [];
const listerOver = (desktop: Desktop, readable: (dir: string) => boolean = () => true) =>
  linuxLister({ run: desktop.run, log: (line) => log.push(line), readable: async (dir) => readable(dir) });
const sdb1 = async (lister: ReturnType<typeof listerOver>): Promise<VolumeInfo> => {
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

describe('what the lister offers for a card that is present and not mounted', () => {
  it('marks a filesystem of a kind the block source mounts as mountable, and carries any other as it was', async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    expect(await sdb1(lister)).toMatchObject({ mount: '', mountable: true, id: '6A4B-1F2E' });
    for (const [fstype, mountable] of [['vfat', true], ['exfat', true], ['ntfs', true], ['hfsplus', true], ['udf', true], ['iso9660', true], ['ext4', false], ['apfs', false], ['btrfs', false], ['zfs_member', false]] as const) {
      d.node('/dev/sdb1').fstype = fstype;
      const volume = await sdb1(lister);
      expect(volume.mountable === true, fstype).toBe(mountable);
    }
  });

  it('does not mark a card the desktop has mounted', async () => {
    const d = desktopOf(unmountedCard());
    const mounted = (await listerOver(d).list()).find((v) => v.devPath === '/dev/sdc1');
    expect(mounted).toMatchObject({ mount: '/media/alice/MOUNTED' });
    expect(mounted?.mountable).toBeUndefined();
  });

  it('never marks a card of the system disk', async () => {
    const d = desktopOf(new Desktop(fixture('desktop-system-disks.json')));
    d.node('/dev/sdb1').mountpoints = [null];
    const listed = await listerOver(d).list();
    expect(listed.filter((v) => v.mountable === true).map((v) => v.devPath)).toEqual([]);
  });
});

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
    expect(d.udisksCalls().map((c) => c.args[0])).toEqual(['mount', 'unmount']);
    expect(d.node('/dev/sdb1').mountpoints).toEqual([null]);
  });

  it('refuses a node the fresh listing does not show mounted, and undoes the mount AIM made', async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const volume = await sdb1(lister);
    d.hideMount = true;
    await expect(lister.mount(volume)).rejects.toThrow(CANNOT_READ_MESSAGE);
    expect(d.udisksCalls().map((c) => c.args[0])).toEqual(['mount', 'unmount']);
  });

  it('refuses, and undoes the mount, when the fresh lsblk listing fails', async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const volume = await sdb1(lister);
    d.lsblkFailsAfterMount = true;
    await expect(lister.mount(volume)).rejects.toThrow(CANNOT_READ_MESSAGE);
    expect(d.udisksCalls().map((c) => c.args[0])).toEqual(['mount', 'unmount']);
  });

  it('a mount the desktop made that is then unreadable or gone is refused in words that do not say AIM mounted it, and nothing is unmounted', async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d, (dir) => dir !== '/media/alice/CARD');
    const volume = await sdb1(lister);
    d.mountAnswer = ALREADY;
    d.node('/dev/sdb1').mountpoints = ['/media/alice/CARD'];
    await expect(lister.mount(volume)).rejects.toThrow(DESKTOP_MOUNT_UNREADABLE_MESSAGE);
    d.node('/dev/sdb1').mountpoints = [null];
    await expect(lister.mount(volume)).rejects.toThrow(DESKTOP_MOUNT_UNREADABLE_MESSAGE);
    expect(DESKTOP_MOUNT_UNREADABLE_MESSAGE).not.toMatch(/AIM mounted|windows/i);
    expect(d.udisksCalls().map((c) => c.args[0])).toEqual(['mount', 'mount']);
  });

  it('uses the listed mount when the desktop had already mounted it, and does not count it as AIM\'s: release unmounts nothing', async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const volume = await sdb1(lister);
    d.mountAnswer = ALREADY;
    d.node('/dev/sdb1').mountpoints = ['/media/alice/CARD'];
    expect(await lister.mount(volume)).toBe('/media/alice/CARD');
    await lister.release(volume);
    expect(d.udisksCalls().map((c) => c.args[0])).toEqual(['mount']);
  });

  it.each([
    ['not authorised', DENIED, { failure: 'not-allowed', detail: '' }],
    ['busy', BUSY, { failure: 'busy', detail: '' }],
    ['the daemon not reachable (captured)', NO_DAEMON, { failure: 'daemon', detail: '' }],
    ['udisksctl missing', MISSING, { failure: 'missing', detail: '' }],
    ['a time-out', TIMEOUT, { failure: 'timeout', detail: '' }],
  ] as const)('%s: refuses in plain words, mounts nothing and remembers nothing', async (_name, answer, refusal) => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const volume = await sdb1(lister);
    d.mountAnswer = answer;
    await expect(lister.mount(volume)).rejects.toThrow(mountRefusal(refusal));
    await lister.release(volume);
    expect(d.udisksCalls().map((c) => c.args[0])).toEqual(['mount']);
  });

  it('refuses a volume that has no device node', async () => {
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

  it('says a busy unmount once and forgets the mount: it never retries by itself, and never throws', async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const volume = await sdb1(lister);
    await lister.mount(volume);
    d.unmountAnswer = BUSY;
    await expect(lister.release(volume)).resolves.toBeUndefined();
    await lister.release(volume);
    expect(d.udisksCalls().filter((c) => c.args[0] === 'unmount')).toHaveLength(1);
    expect(log.filter((line) => line.includes('/dev/sdb1') && line.includes('not unmounted'))).toHaveLength(1);
  });

  it('the two cards of a two-slot reader are mounted and released independently', async () => {
    const tree = fixture('desktop-two-slot-reader.json');
    const d = desktopOf(new Desktop(tree));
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
  const mountedCard = async (d: Desktop): Promise<{ lister: ReturnType<typeof listerOver>; volume: VolumeInfo }> => {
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

  it('unmounts a card the desktop mounted, and a card AIM mounted, and forgets AIM\'s record', async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const volume = await sdb1(lister);
    await lister.mount(volume);
    expect(await lister.eject('/run/media/alice/CARD', volume)).toEqual({ ejected: true });
    await lister.release(volume);
    expect(d.udisksCalls().map((c) => c.args[0])).toEqual(['mount', 'unmount']);
  });

  it.each([
    ['busy', BUSY, { failure: 'busy', detail: '' }],
    ['not authorised', DENIED, { failure: 'not-allowed', detail: '' }],
    ['the daemon not reachable (captured)', NO_DAEMON, { failure: 'daemon', detail: '' }],
    ['udisksctl missing', MISSING, { failure: 'missing', detail: '' }],
    ['a time-out', TIMEOUT, { failure: 'timeout', detail: '' }],
  ] as const)('%s: not ejected, in use, with Linux words', async (_name, answer, refusal) => {
    const d = desktopOf(unmountedCard());
    const { lister, volume } = await mountedCard(d);
    d.unmountAnswer = answer;
    expect(await lister.eject(volume.mount, volume)).toEqual({ ejected: false, reason: 'in_use', message: unmountRefusal(refusal) });
  });

  it('never answers unsupported, and refuses a volume with no device node', async () => {
    const d = desktopOf(unmountedCard());
    const lister = listerOver(d);
    const result = await lister.eject('/media/x', { id: 'x', mount: '/media/x', removable: true, hasMedia: true });
    expect(result).toMatchObject({ ejected: false, reason: 'in_use' });
    expect(d.calls).toEqual([]);
  });

  it('never runs a power-off, whatever the outcome: every recorded call of this file is a mount or an unmount (afterEach)', async () => {
    const d = desktopOf(unmountedCard());
    const { lister, volume } = await mountedCard(d);
    d.unmountAnswer = BUSY;
    await lister.eject(volume.mount, volume);
    d.unmountAnswer = undefined;
    await lister.eject(volume.mount, volume);
    expect(d.udisksCalls().every((c) => c.args[0] === 'unmount')).toBe(true);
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
    expect(d.udisksCalls().map((c) => c.args[0])).toEqual(['mount']);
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

  it('a card listed mounted is still changed when it is now mounted somewhere else', async () => {
    const d = desktopOf(unmountedCard());
    d.node('/dev/sdb1').mountpoints = ['/media/alice/CARD'];
    const lister = listerOver(d);
    const volume = await sdb1(lister);
    d.node('/dev/sdb1').mountpoints = ['/run/media/alice/CARD'];
    expect(await lister.confirm(volume.mount, volume)).toBe('changed');
  });
});

describe('release after the card in the node changed (only a mount AIM made, of this very card, is undone)', () => {
  const mountedByAim = async (): Promise<{ d: Desktop; lister: ReturnType<typeof listerOver>; volume: VolumeInfo }> => {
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

  it('a card that is no longer mounted (the desktop ejected it) is forgotten without an unmount', async () => {
    const { d, lister, volume } = await mountedByAim();
    d.node('/dev/sdb1').mountpoints = [null];
    await lister.release(volume);
    expect(d.udisksCalls()).toEqual([]);
  });
});
