import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { EjectResult } from '@aim/core/plugins';
import { EJECT_NOT_POSSIBLE_MESSAGE_LINUX, EJECT_UNKNOWN_CARD_MESSAGE_LINUX } from './udisks.ts';
import type { VolumeInfo, VolumeLister } from './volume-lister.ts';
import { VolumesSource, volumeIdOf } from './volumes.ts';
import type { OwnRoot } from './volumes.ts';

/**
 * The `volumes` source over a Linux lister's answers: the device node is the key, a card nobody mounted is mounted at `open` and released at the
 * close, and a folder of AIM's on any mount of a card's disk keeps it out. The lister is a stand-in; the roots are compared as Linux paths on
 * every machine. The real lister over a fake desktop is in volumes.linux.manager.test.ts.
 */

let log: string[];
let roots: OwnRoot[];

beforeEach(() => {
  log = [];
  roots = [];
});

const linuxVolume = (extra: Partial<VolumeInfo> = {}): VolumeInfo => ({
  id: '6A4B-1F2E',
  devPath: '/dev/sdb1',
  mount: '/media/alice/CARD',
  label: 'CARD',
  fstype: 'exfat',
  size: 31_913_934_848,
  removable: true,
  bus: 'usb',
  hasMedia: true,
  ...extra,
});

const unmounted = (extra: Partial<VolumeInfo> = {}): VolumeInfo => linuxVolume({ mount: '', mountable: true, ...extra });

const DEVICE = { id: '6A4B-1F2E', sourceKind: 'volumes', sourceInstance: 'volumes', devPath: '/dev/sdb1', label: 'CARD', model: 'USB drive', fstype: 'exfat', size: 31_913_934_848 };

/** A source over `lister` on Linux; `realpath` is the test's own (no real folder is read). */
function sourceOver(lister: VolumeLister, realpath?: (p: string) => Promise<string>): VolumesSource {
  return new VolumesSource({ lister, instance: 'volumes', ownRoots: () => roots, log: (line) => log.push(line), platform: 'linux', realpath: realpath ?? (async (p) => p) });
}

/** A source over a lister that lists `volumes()` and confirms with `confirm`. */
function linuxSource(volumes: () => VolumeInfo[], confirm?: VolumeLister['confirm']): VolumesSource {
  return sourceOver({ list: async () => volumes(), ...(confirm === undefined ? {} : { confirm }) });
}

describe('a Linux volume lister under the same source (the device node is the key)', () => {
  it('offers a card keyed by its device node, with the id the lister formed (no serial involved), label, file system, size and model', async () => {
    expect(await linuxSource(() => [linuxVolume()]).poll()).toEqual([DEVICE]);
  });

  it("forms an id for a volume the lister gave none, as Windows does, and takes the lister's own when it gave one", () => {
    expect(volumeIdOf(linuxVolume())).toBe('6A4B-1F2E');
    expect(volumeIdOf(linuxVolume({ id: undefined, serial: '6A4B1F2E' }))).toBe('6A4B-1F2E');
    expect(volumeIdOf(linuxVolume({ id: undefined, serial: undefined, size: undefined }))).toBeUndefined();
  });

  it('adds no Windows system drive as an own root on Linux, whatever the mount point looks like', async () => {
    const source = new VolumesSource({
      lister: { list: async () => [linuxVolume({ mount: 'C:\\' })] },
      instance: 'volumes',
      ownRoots: () => roots,
      systemDrive: 'C:',
      log: (line) => log.push(line),
      platform: 'linux',
      realpath: async (p) => p,
    });
    expect((await source.poll()).map((d) => d.devPath)).toEqual(['/dev/sdb1']);
  });

  it('keeps the drive of a destination out, the folder being below the mount point, and says so once', async () => {
    roots = [{ path: '/media/alice/CARD/photos', why: 'the destination of "Archive"' }];
    const source = linuxSource(() => [linuxVolume()]);
    expect(await source.poll()).toEqual([]);
    expect(await source.poll()).toEqual([]);
    expect(log).toEqual(['volumes: /media/alice/CARD is not offered as a card: it holds the destination of "Archive"']);
  });

  it('does not mistake a folder next to the mount point (/media/alice/CARD2) for one inside it', async () => {
    roots = [{ path: '/media/alice/CARD2/photos', why: 'a destination' }];
    expect(await linuxSource(() => [linuxVolume()]).poll()).toHaveLength(1);
  });

  it('opens on the mount point of the poll that listed it, and the key stays when the card is mounted somewhere else later', async () => {
    let mount = '/media/alice/CARD';
    const asked: Array<[string, string | undefined]> = [];
    const source = linuxSource(
      () => [linuxVolume({ mount })],
      async (at, was) => {
        asked.push([at, was.devPath]);
        return 'same';
      },
    );
    const [dev] = await source.poll();
    expect((await source.open(dev!)).root).toBe('/media/alice/CARD');
    mount = '/run/media/alice/CARD';
    const [again] = await source.poll();
    expect(again?.devPath).toBe(dev?.devPath);
    expect((await source.open(again!)).root).toBe('/run/media/alice/CARD');
    expect(asked).toEqual([
      ['/media/alice/CARD', '/dev/sdb1'],
      ['/run/media/alice/CARD', '/dev/sdb1'],
    ]);
  });

  it('refuses a card swapped in the slot, and one no longer listed', async () => {
    const source = linuxSource(() => [linuxVolume()], async () => 'changed');
    const [dev] = await source.poll();
    await expect(source.open(dev!)).rejects.toThrow('has changed');
    await expect(source.open({ ...dev!, devPath: '/dev/sdc1' })).rejects.toThrow('no longer listed');
  });

  it('answers an eject where its lister cannot eject as a refusal in Linux words: in use, never unsupported', async () => {
    const source = linuxSource(() => [linuxVolume()]);
    await source.poll();
    const result = await source.eject('6A4B-1F2E');
    expect(result).toEqual({ ejected: false, reason: 'in_use', message: EJECT_NOT_POSSIBLE_MESSAGE_LINUX });
    expect(EJECT_NOT_POSSIBLE_MESSAGE_LINUX).toBe('AIM cannot eject this card here. Eject it in your file manager before removing it.');
    expect(EJECT_NOT_POSSIBLE_MESSAGE_LINUX).not.toMatch(/windows/i);
  });

  it('refuses to eject one of two volumes with the same id (neither can be told apart), in Linux words', async () => {
    const source = linuxSource(() => [linuxVolume(), linuxVolume({ devPath: '/dev/sdc1', mount: '/media/alice/CARD_' })]);
    await source.poll();
    const result = await source.eject('6A4B-1F2E');
    expect(result).toEqual({ ejected: false, reason: 'in_use', message: EJECT_UNKNOWN_CARD_MESSAGE_LINUX });
    expect(EJECT_UNKNOWN_CARD_MESSAGE_LINUX).toBe('AIM no longer lists this card. Eject it in your file manager before removing it.');
  });
});

describe('a Linux card that is present and not mounted', () => {
  interface Calls {
    mounted: VolumeInfo[];
    released: VolumeInfo[];
  }

  /** A source over a lister that can mount: `mounts` is what mounting gives (a folder, or the error to reject with). */
  function mountingSource(volumes: () => VolumeInfo[], mounts: () => string | Error): { source: VolumesSource; calls: Calls } {
    const calls: Calls = { mounted: [], released: [] };
    const lister: VolumeLister = {
      list: async () => volumes(),
      confirm: async () => 'same',
      mount: async (volume) => {
        calls.mounted.push(volume);
        const answer = mounts();
        if (answer instanceof Error) throw answer;
        return answer;
      },
      release: async (volume) => {
        calls.released.push(volume);
      },
    };
    return { source: sourceOver(lister), calls };
  }

  it('is offered, keyed by its device node, as a mounted one is', async () => {
    const { source } = mountingSource(() => [unmounted()], () => '/x');
    expect(await source.poll()).toEqual([DEVICE]);
  });

  it('is not offered when its filesystem is not one the lister marks mountable, and nothing is said of it', async () => {
    const { source } = mountingSource(() => [unmounted({ mountable: undefined, fstype: 'ext4' })], () => '/x');
    expect(await source.poll()).toEqual([]);
    expect(log).toEqual([]);
  });

  it('is mounted at open, and the session reads where the mount landed', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'aim-volumes-'));
    try {
      await writeFile(path.join(dir, 'a.txt'), 'a');
      const { source, calls } = mountingSource(() => [unmounted()], () => dir);
      const [dev] = await source.poll();
      const session = await source.open(dev!);
      expect(session.root).toBe(dir);
      expect(calls.mounted.map((v) => v.devPath)).toEqual(['/dev/sdb1']);
      expect(calls.released).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('closing the session releases the volume once, however many times it is closed', async () => {
    const { source, calls } = mountingSource(() => [unmounted()], () => '/run/media/alice/CARD');
    const [dev] = await source.poll();
    const session = await source.open(dev!);
    await session.close();
    await session.close();
    expect(calls.released.map((v) => v.devPath)).toEqual(['/dev/sdb1']);
  });

  it('a card the desktop mounted is opened where it is: nothing is mounted, and the close still tells the lister (which undoes only a mount of its own)', async () => {
    const { source, calls } = mountingSource(() => [linuxVolume()], () => new Error('must not mount'));
    const [dev] = await source.poll();
    const session = await source.open(dev!);
    expect(session.root).toBe('/media/alice/CARD');
    await session.close();
    expect(calls.mounted).toEqual([]);
    expect(calls.released).toHaveLength(1);
  });

  it("a mount that is refused fails the open with the lister's words, and nothing is left to release", async () => {
    const { source, calls } = mountingSource(() => [unmounted()], () => new Error('The desktop did not allow AIM to mount this card.'));
    const [dev] = await source.poll();
    await expect(source.open(dev!)).rejects.toThrow('The desktop did not allow AIM to mount this card.');
    expect(calls.released).toEqual([]);
  });

  it('a card swapped in the slot is refused before anything is mounted', async () => {
    const mounted: string[] = [];
    const lister: VolumeLister = {
      list: async () => [unmounted()],
      confirm: async () => 'changed',
      mount: async () => {
        mounted.push('mount');
        return '/x';
      },
    };
    const source = sourceOver(lister);
    const [dev] = await source.poll();
    await expect(source.open(dev!)).rejects.toThrow('has changed');
    expect(mounted).toEqual([]);
  });

  it('a lister that cannot mount refuses to open a card that is not mounted, saying so', async () => {
    const source = sourceOver({ list: async () => [unmounted()] });
    const [dev] = await source.poll();
    await expect(source.open(dev!)).rejects.toThrow('is no longer mounted');
  });

  it('two cards of a two-slot reader are opened and closed independently', async () => {
    const two = unmounted({ id: '2C9D-7E41', devPath: '/dev/sdc1', label: 'SLOT2' });
    const { source, calls } = mountingSource(() => [unmounted(), two], () => '/x');
    const [a, b] = await source.poll();
    const first = await source.open(a!);
    const second = await source.open(b!);
    await first.close();
    expect(calls.released.map((v) => v.devPath)).toEqual(['/dev/sdb1']);
    await second.close();
    expect(calls.released.map((v) => v.devPath)).toEqual(['/dev/sdb1', '/dev/sdc1']);
  });

  it("passes the lister's eject through, with the node of the card and the volume it listed", async () => {
    const asked: Array<[string, VolumeInfo | undefined]> = [];
    const lister: VolumeLister = {
      list: async () => [unmounted()],
      eject: async (mount, was) => {
        asked.push([mount, was]);
        return { ejected: true };
      },
    };
    const source = sourceOver(lister);
    await source.poll();
    expect(await source.eject('6A4B-1F2E')).toEqual({ ejected: true });
    expect(asked[0]?.[1]?.devPath).toBe('/dev/sdb1');
  });

  describe('a card AIM ejected that stays in the listing (the node is still plugged in)', () => {
    /** A source whose lister ejects (or refuses to) and lists whatever `present()` holds; `mounts` counts the mounts it was asked for. */
    function ejecting(present: () => VolumeInfo[], answer: EjectResult = { ejected: true }): { source: VolumesSource; mounts: string[] } {
      const mounts: string[] = [];
      const lister: VolumeLister = {
        list: async () => present(),
        confirm: async () => 'same',
        mount: async (v) => {
          mounts.push(v.devPath ?? '');
          return '/x';
        },
        eject: async () => answer,
      };
      return { source: sourceOver(lister), mounts };
    }

    it('is not offered at the next poll, and so not mounted again as a new plug', async () => {
      const { source, mounts } = ejecting(() => [unmounted()]);
      await source.poll();
      expect(await source.eject('6A4B-1F2E')).toEqual({ ejected: true });
      expect(await source.poll()).toEqual([]);
      expect(await source.poll()).toEqual([]);
      expect(mounts).toEqual([]);
    });

    it('is offered again once the node has left the listing for a poll and come back (a new plug)', async () => {
      let present = [unmounted()];
      const { source } = ejecting(() => present);
      await source.poll();
      await source.eject('6A4B-1F2E');
      expect(await source.poll()).toEqual([]);
      present = [];
      expect(await source.poll()).toEqual([]);
      present = [unmounted()];
      expect(await source.poll()).toHaveLength(1);
    });

    it('is offered again when another card takes the node (another id), and the memory went with it', async () => {
      let present = [unmounted()];
      const { source } = ejecting(() => present);
      await source.poll();
      await source.eject('6A4B-1F2E');
      present = [unmounted({ id: '2C9D-7E41' })];
      expect((await source.poll()).map((d) => d.id)).toEqual(['2C9D-7E41']);
      present = [unmounted()];
      expect((await source.poll()).map((d) => d.id)).toEqual(['6A4B-1F2E']);
    });

    it('is offered again when the desktop has mounted it again (the user opened it in the file manager), and stays so once unmounted', async () => {
      let present = [unmounted()];
      const { source } = ejecting(() => present);
      await source.poll();
      await source.eject('6A4B-1F2E');
      expect(await source.poll()).toEqual([]);
      present = [linuxVolume()];
      expect(await source.poll()).toHaveLength(1);
      present = [unmounted()];
      expect(await source.poll()).toHaveLength(1);
    });

    it('is offered at the next poll when the eject did not happen', async () => {
      const { source } = ejecting(() => [unmounted()], { ejected: false, reason: 'in_use', message: 'busy' });
      await source.poll();
      expect(await source.eject('6A4B-1F2E')).toMatchObject({ ejected: false });
      expect(await source.poll()).toHaveLength(1);
    });
  });
});

describe('a drive AIM mounted that holds a folder AIM writes to (a destination that was plugged in and not mounted)', () => {
  const drive = (extra: Partial<VolumeInfo> = {}): VolumeInfo =>
    unmounted({ id: 'AAAA-0001', devPath: '/dev/sdd1', label: 'BACKUP', size: 2_000_000_000_000, ...extra });
  const WHY = 'the destination of "Archive"';

  function setup(volumes: () => VolumeInfo[], mountPoint = '/media/alice/BACKUP'): { source: VolumesSource; mounted: string[]; released: string[] } {
    const mounted: string[] = [];
    const released: string[] = [];
    const lister: VolumeLister = {
      list: async () => volumes(),
      confirm: async () => 'same',
      mount: async (volume) => {
        mounted.push(volume.devPath ?? '');
        return mountPoint;
      },
      release: async (volume) => {
        released.push(volume.devPath ?? '');
      },
    };
    return { source: sourceOver(lister), mounted, released };
  }

  it('is mounted once, undone, refused in plain words, and not offered again while it stays listed', async () => {
    roots = [{ path: '/media/alice/BACKUP/photos', why: WHY }];
    let present = [drive()];
    const { source, mounted, released } = setup(() => present);
    const [dev] = await source.poll();
    await expect(source.open(dev!)).rejects.toThrow(`This drive holds ${WHY}, which AIM writes to, so AIM does not read it as a card.`);
    expect(mounted).toEqual(['/dev/sdd1']);
    expect(released).toEqual(['/dev/sdd1']);
    expect(await source.poll()).toEqual([]);
    expect(await source.poll()).toEqual([]);
    expect(mounted).toEqual(['/dev/sdd1']);
    expect(log.filter((line) => line.includes('/dev/sdd1') && line.includes(WHY))).toHaveLength(1);
    // Unplugged, then plugged in again: it is offered once more.
    present = [];
    expect(await source.poll()).toEqual([]);
    present = [drive()];
    expect(await source.poll()).toHaveLength(1);
  });

  it('is offered again when another drive takes the node (another id)', async () => {
    roots = [{ path: '/media/alice/BACKUP/photos', why: WHY }];
    let present = [drive()];
    const { source } = setup(() => present);
    const [dev] = await source.poll();
    await expect(source.open(dev!)).rejects.toThrow('does not read it as a card');
    present = [drive({ id: 'BBBB-0002' })];
    expect((await source.poll()).map((d) => d.id)).toEqual(['BBBB-0002']);
  });

  it('a real card is unaffected: it is opened, and not released until it closes', async () => {
    roots = [{ path: '/media/alice/BACKUP/photos', why: WHY }];
    const { source, released } = setup(() => [drive({ id: '6A4B-1F2E', devPath: '/dev/sdb1', label: 'CARD' })], '/media/alice/CARD');
    const [dev] = await source.poll();
    const session = await source.open(dev!);
    expect(session.root).toBe('/media/alice/CARD');
    expect(released).toEqual([]);
  });

  it('judges a card by the folder the lister mounted it at, whatever the folder is for', async () => {
    roots = [{ path: '/media/alice/BACKUP', why: "AIM's import folder" }];
    const { source, released } = setup(() => [drive()]);
    const [dev] = await source.poll();
    await expect(source.open(dev!)).rejects.toThrow("This drive holds AIM's import folder, which AIM writes to");
    expect(released).toHaveLength(1);
  });
});

describe('a drive that holds a folder AIM writes to, found beyond the first mount point, on its other partitions and through a link', () => {
  const drive = (extra: Partial<VolumeInfo> = {}): VolumeInfo => linuxVolume({ id: 'AAAA-0001', devPath: '/dev/sdd1', mount: '/media/alice/BACKUP', label: 'BACKUP', size: 2_000_000_000_000, ...extra });

  /** `realpath` over links: a path under a linked folder is the target's; a folder AIM has not made yet (an own root's last name) is not there. */
  const through = (links: Record<string, string>) => async (p: string): Promise<string> => {
    if (roots.some((root) => root.path === p)) throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${p}'`), { code: 'ENOENT' });
    const from = Object.keys(links).find((link) => p === link || p.startsWith(`${link}/`));
    return from === undefined ? p : links[from]! + p.slice(from.length);
  };

  const sourceOf = (volumes: VolumeInfo[], links: Record<string, string> = {}): VolumesSource =>
    sourceOver({ list: async () => volumes, confirm: async () => 'same' }, through(links));

  it('is not offered when the folder is under a mount point of the drive that is not the first', async () => {
    roots = [{ path: '/mnt/library/photos', why: 'the destination of "Archive"' }];
    expect(await sourceOf([drive({ otherMounts: ['/mnt/library'] })]).poll()).toEqual([]);
    expect(log.some((line) => line.includes('holds the destination of "Archive"'))).toBe(true);
    expect(await sourceOf([drive()]).poll()).toHaveLength(1);
  });

  it('is not offered when the folder is under a mount of another partition of its disk, whatever that partition holds', async () => {
    roots = [{ path: '/media/alice/GAMES/AIM', why: "AIM's import folder" }];
    expect(await sourceOf([drive({ diskMounts: ['/media/alice/GAMES'] })]).poll()).toEqual([]);
    expect(log).toEqual(['volumes: /media/alice/BACKUP is not offered as a card: it holds AIM\'s import folder']);
    expect(await sourceOf([drive()]).poll()).toHaveLength(1);
  });

  it('keeps a card that is not mounted out when its disk holds the folder, before anything is mounted, and says so once by its node', async () => {
    roots = [{ path: '/media/alice/GAMES/AIM', why: "AIM's import folder" }];
    const mounted: string[] = [];
    const lister: VolumeLister = {
      list: async () => [unmounted({ devPath: '/dev/sdd1', id: 'AAAA-0001', diskMounts: ['/media/alice/GAMES'] })],
      confirm: async () => 'same',
      mount: async (volume) => {
        mounted.push(volume.devPath ?? '');
        return '/x';
      },
    };
    const source = sourceOver(lister);
    expect(await source.poll()).toEqual([]);
    expect(await source.poll()).toEqual([]);
    expect(mounted).toEqual([]);
    expect(log).toEqual(["volumes: /dev/sdd1 is not offered as a card: it holds AIM's import folder"]);
  });

  it('is not offered when the folder is reached through a link that leads onto the drive', async () => {
    roots = [{ path: '/home/alice/Pictures/AIM', why: "AIM's import folder" }];
    const links = { '/home/alice/Pictures': '/media/alice/BACKUP/Pictures' };
    expect(await sourceOf([drive()], links).poll()).toEqual([]);
    expect(await sourceOf([drive()]).poll()).toHaveLength(1);
  });

  it('finds the folder through the nearest folder that exists when the folder itself is not made yet', async () => {
    roots = [{ path: '/home/alice/Pictures/AIM/new/deeper', why: "AIM's import folder" }];
    const seen: string[] = [];
    const realpath = async (p: string): Promise<string> => {
      seen.push(p);
      if (p === '/home/alice/Pictures') return '/media/alice/BACKUP/Pictures';
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    };
    const source = sourceOver({ list: async () => [drive()], confirm: async () => 'same' }, realpath);
    expect(await source.poll()).toEqual([]);
    expect(seen).toEqual(['/home/alice/Pictures/AIM/new/deeper', '/home/alice/Pictures/AIM/new', '/home/alice/Pictures/AIM', '/home/alice/Pictures']);
  });

  it('judges a card that was mounted at open by the same real paths', async () => {
    roots = [{ path: '/home/alice/Pictures/AIM', why: "AIM's import folder" }];
    const links = { '/home/alice/Pictures': '/media/alice/BACKUP/Pictures' };
    const lister: VolumeLister = {
      list: async () => [drive({ mount: '', mountable: true })],
      confirm: async () => 'same',
      mount: async () => '/media/alice/BACKUP',
      release: async () => undefined,
    };
    const source = sourceOver(lister, through(links));
    const [dev] = await source.poll();
    await expect(source.open(dev!)).rejects.toThrow("holds AIM's import folder");
  });

  it('keeps no volume out for a link that leads elsewhere, nor when the real path cannot be read', async () => {
    roots = [{ path: '/home/alice/Pictures/AIM', why: "AIM's import folder" }];
    const lister: VolumeLister = { list: async () => [drive()], confirm: async () => 'same' };
    const broken = sourceOver(lister, async () => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    });
    expect(await broken.poll()).toHaveLength(1);
    expect(await sourceOf([drive()], { '/home/alice/Pictures': '/data/Pictures' }).poll()).toHaveLength(1);
  });
});

describe('a folder of AIM\'s on a mount that does not answer must not hold the card reader\'s poll', () => {
  const drive = (extra: Partial<VolumeInfo> = {}): VolumeInfo => linuxVolume({ id: 'AAAA-0001', devPath: '/dev/sdd1', mount: '/media/alice/BACKUP', label: 'BACKUP', size: 2_000_000_000_000, ...extra });
  const lister: VolumeLister = { list: async () => [drive()], confirm: async () => 'same' };

  /** A source whose real-path bound is fired by hand: `fire()` ends every bound that is open. */
  const boundBy = (realpath: (p: string) => Promise<string>): { source: VolumesSource; fire: () => Promise<void> } => {
    const open: Array<() => void> = [];
    const source = new VolumesSource({
      lister,
      instance: 'volumes',
      ownRoots: () => roots,
      log: (line) => log.push(line),
      platform: 'linux',
      realpath,
      timer: (fn) => {
        open.push(fn);
        return () => {};
      },
    });
    const fire = async (): Promise<void> => {
      await new Promise((resolve) => setImmediate(resolve));
      for (const fn of open.splice(0)) fn();
    };
    return { source, fire };
  };

  it('answers when the real path of a folder never does, still judging the folder by its plain path, and does not ask again while that ask is open', async () => {
    roots = [{ path: '/media/alice/BACKUP/AIM', why: "AIM's import folder" }];
    const asked: string[] = [];
    const { source, fire } = boundBy((p) => {
      asked.push(p);
      return new Promise<string>(() => {});
    });
    const first = source.poll();
    await fire();
    expect(await first).toEqual([]);
    const second = source.poll();
    await fire();
    expect(await second).toEqual([]);
    expect(asked).toEqual(['/media/alice/BACKUP/AIM']);
  });

  it('offers the card when no folder of AIM\'s is on it, and the poll still answers while a folder does not', async () => {
    roots = [{ path: '/home/alice/Pictures/AIM', why: "AIM's import folder" }];
    const { source, fire } = boundBy(() => new Promise<string>(() => {}));
    const polled = source.poll();
    await fire();
    expect(await polled).toHaveLength(1);
  });

  it('judges by the last real path that did answer when a later ask of the same folder does not', async () => {
    roots = [{ path: '/home/alice/Pictures/AIM', why: "AIM's import folder" }];
    let answers = true;
    const { source, fire } = boundBy((p) => (answers ? Promise.resolve(p.replace('/home/alice/Pictures', '/media/alice/BACKUP/Pictures')) : new Promise<string>(() => {})));
    const first = source.poll();
    await fire();
    expect(await first).toEqual([]);
    answers = false;
    const second = source.poll();
    await fire();
    expect(await second).toEqual([]);
  });
});
