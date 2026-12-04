import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DeviceInfo, EjectResult } from '@aim/core/plugins';
import { CARD, FakeVolumes } from '../../test/helpers/fake-volumes.ts';
import { parseLsblk } from '../lsblk.ts';
import { volumeIdFor } from '../lsblk.ts';
import { listerFor } from './volume-lister.ts';
import type { VolumeInfo, VolumeLister } from './volume-lister.ts';
import { EJECT_NO_HELPER_MESSAGE, EJECT_UNKNOWN_CARD_MESSAGE } from './volume-lister-win.ts';
import { VOLUMES_CAPABILITIES, VolumesSource, isCardVolume, volumeIdOf, volumesType, volumesTypeFor } from './volumes.ts';
import type { OwnRoot } from './volumes.ts';

/**
 * The `volumes` source (Task 193, design 6.1) over a fake lister: what is a card, the id, the drives AIM keeps out, sessions that only
 * read, and `eject`. Platform-neutral: the lister is a stand-in, and the roots are compared as Windows paths on every machine.
 */

let log: string[];
let listed: VolumeInfo[];
let roots: OwnRoot[];
let ejectWith: ((mount: string, listed?: VolumeInfo) => Promise<EjectResult>) | undefined;
let ejectCalls: Array<[string, VolumeInfo | undefined]>;
let standing: 'same' | 'changed' | 'unknown';

const volume = (extra: Partial<VolumeInfo> = {}): VolumeInfo => ({ mount: 'E:\\', serial: '1A2B3C4D', label: 'EOS_DIGITAL', fstype: 'exFAT', size: 64_000_000_000, removable: true, bus: 'usb', hasMedia: true, ...extra });

function source(systemDrive = 'C:'): VolumesSource {
  const lister: VolumeLister = {
    list: async () => listed,
    confirm: async () => standing,
    ...(ejectWith === undefined
      ? {}
      : {
          eject: (mount: string, was?: VolumeInfo) => {
            ejectCalls.push([mount, was]);
            return ejectWith!(mount, was);
          },
        }),
  };
  return new VolumesSource({ lister, instance: 'volumes', ownRoots: () => roots, systemDrive, log: (line) => log.push(line), platform: 'win32' });
}

beforeEach(() => {
  log = [];
  listed = [volume()];
  roots = [];
  ejectWith = undefined;
  ejectCalls = [];
  standing = 'same';
});

describe('what is a card', () => {
  it.each([
    ['a removable drive on USB', { removable: true, bus: 'usb' }, true],
    ['a removable drive with no bus known', { removable: true, bus: undefined }, true],
    ['a removable drive on an unusual bus', { removable: true, bus: 'sata' }, true],
    ['a fixed disk on USB (a USB hard disk)', { removable: false, bus: 'usb' }, true],
    ['a fixed disk on SD', { removable: false, bus: 'sd' }, true],
    ['a fixed disk on MMC', { removable: false, bus: 'mmc' }, true],
    ['a fixed disk on SATA', { removable: false, bus: 'sata' }, false],
    ['a fixed disk on NVMe', { removable: false, bus: 'nvme' }, false],
    ['a fixed disk whose bus is not known', { removable: false, bus: undefined }, false],
    ['a fixed disk whose bus is unknown', { removable: false, bus: 'unknown' }, false],
    ['a removable drive with no media', { removable: true, hasMedia: false }, false],
    ['a USB disk with no media', { removable: false, bus: 'usb', hasMedia: false }, false],
  ] as const)('%s: %s', (_name, extra, card) => {
    expect(isCardVolume(volume(extra))).toBe(card);
  });
});

describe('the card id (equal to the Linux block source\'s for the same card)', () => {
  /** What Linux's lsblk reports for a partition with this filesystem UUID, label and size, through the block source's own code. */
  function linuxId(uuid: string | null, label: string | null, size: number): string {
    const json = { blockdevices: [{ name: 'sdb1', path: '/dev/sdb1', type: 'part', fstype: 'exfat', label, uuid, size, rm: true, hotplug: true, tran: 'usb' }] };
    const [candidate] = parseLsblk(json);
    if (candidate === undefined) throw new Error('lsblk gave no candidate');
    return volumeIdFor(candidate);
  }

  it('a FAT32 or exFAT serial is XXXX-XXXX, upper-case, as Linux prints it', () => {
    expect(volumeIdOf(volume({ serial: '1A2B3C4D' }))).toBe('1A2B-3C4D');
    expect(volumeIdOf(volume({ serial: '1A2B3C4D' }))).toBe(linuxId('1A2B-3C4D', 'EOS_DIGITAL', 64_000_000_000));
    expect(volumeIdOf(volume({ serial: '00AF0123' }))).toBe('00AF-0123');
    expect(volumeIdOf(volume({ serial: '00AF0123' }))).toBe(linuxId('00AF-0123', null, 1));
  });

  it('a 16-digit NTFS serial is used as it is, as Linux prints an NTFS UUID', () => {
    expect(volumeIdOf(volume({ serial: '4ECE2639CE261A2B', fstype: 'NTFS' }))).toBe('4ECE2639CE261A2B');
    expect(volumeIdOf(volume({ serial: '4ECE2639CE261A2B', fstype: 'NTFS' }))).toBe(linuxId('4ECE2639CE261A2B', 'X', 5));
  });

  it('without a serial it is <label>-<size>, as Linux forms it', () => {
    expect(volumeIdOf(volume({ serial: undefined, label: 'HOLIDAY', size: 32_000_000_000 }))).toBe('HOLIDAY-32000000000');
    expect(volumeIdOf(volume({ serial: undefined, label: 'HOLIDAY', size: 32_000_000_000 }))).toBe(linuxId(null, 'HOLIDAY', 32_000_000_000));
  });

  it('without a serial or a label it is nolabel-<size>', () => {
    expect(volumeIdOf(volume({ serial: undefined, label: undefined, size: 1234 }))).toBe('nolabel-1234');
    expect(volumeIdOf(volume({ serial: undefined, label: undefined, size: 1234 }))).toBe(linuxId(null, null, 1234));
  });

  it('with neither a serial nor a size there is no id: not a card', () => {
    expect(volumeIdOf(volume({ serial: undefined, size: undefined }))).toBeUndefined();
  });

  it('the serial wins over the label and size', () => {
    expect(volumeIdOf(volume({ serial: '1A2B3C4D', label: 'ANY', size: 1 }))).toBe('1A2B-3C4D');
  });
});

describe('poll', () => {
  it('offers a card as a device keyed by its root, with its id, label, file system and size', async () => {
    expect(await source().poll()).toEqual([
      { id: '1A2B-3C4D', sourceKind: 'volumes', sourceInstance: 'volumes', devPath: 'E:\\', label: 'EOS_DIGITAL', model: 'USB drive', fstype: 'exFAT', size: 64_000_000_000 },
    ]);
  });

  it('does not offer a fixed disk, an empty slot or a volume with neither serial nor size', async () => {
    listed = [
      volume({ mount: 'C:\\', removable: false, bus: 'nvme' }),
      volume({ mount: 'D:\\', removable: false, bus: 'sata', serial: '4ECE2639CE261A2B' }),
      volume({ mount: 'F:\\', hasMedia: false }),
      volume({ mount: 'G:\\', serial: undefined, size: undefined }),
      volume({ mount: 'H:\\', serial: '5E6F7A8B', label: 'HOLIDAY' }),
    ];
    const devices = await source().poll();
    expect(devices.map((d) => d.devPath)).toEqual(['H:\\']);
    expect(log.filter((l) => l.includes('G:\\'))).toHaveLength(1);
  });

  it('names the model by the bus', async () => {
    listed = [
      volume({ mount: 'E:\\', bus: 'sd', serial: '00000001' }),
      volume({ mount: 'F:\\', bus: 'mmc', serial: '00000002' }),
      volume({ mount: 'G:\\', bus: undefined, serial: '00000003' }),
    ];
    expect((await source().poll()).map((d) => d.model)).toEqual(['SD card', 'MMC card', 'Removable drive']);
  });

  it('offers two cards of one serial both, under one id and two keys: the device manager holds the second as a duplicate', async () => {
    listed = [volume({ mount: 'E:\\' }), volume({ mount: 'F:\\' })];
    const devices = await source().poll();
    expect(devices.map((d) => [d.id, d.devPath])).toEqual([
      ['1A2B-3C4D', 'E:\\'],
      ['1A2B-3C4D', 'F:\\'],
    ]);
  });

  it('review focus 2: a second card in the same letter is the same key with another id, which the manager reads as removal plus add', async () => {
    const s = source();
    const [first] = await s.poll();
    listed = [volume({ serial: '5E6F7A8B', label: 'SECOND' })];
    const [second] = await s.poll();
    expect([first?.devPath, second?.devPath]).toEqual(['E:\\', 'E:\\']);
    expect([first?.id, second?.id]).toEqual(['1A2B-3C4D', '5E6F-7A8B']);
  });

  it('lets a failing lister fail the poll: the device manager keeps its cards on a failed poll', async () => {
    const s = new VolumesSource({
      lister: { list: () => Promise.reject(new Error('helper gone')) },
      instance: 'volumes',
      ownRoots: () => [],
      systemDrive: 'C:',
      log: () => {},
      platform: 'win32',
    });
    await expect(s.poll()).rejects.toThrow('helper gone');
  });
});

describe('the drives AIM keeps out', () => {
  it('never offers the system drive, however it is spelled, and says so once', async () => {
    listed = [volume({ mount: 'C:\\' })];
    for (const drive of ['C:', 'c:', 'C:\\']) {
      log = [];
      expect(await source(drive).poll(), drive).toEqual([]);
      expect(log, drive).toEqual(['volumes: C:\\ is not offered as a card: it holds the Windows system drive']);
    }
  });

  it('never offers the drive of the config folder', async () => {
    roots = [{ path: 'E:\\ProgramData\\AIM', why: "AIM's config folder" }];
    expect(await source().poll()).toEqual([]);
    expect(log).toEqual(["volumes: E:\\ is not offered as a card: it holds AIM's config folder"]);
  });

  it.each([
    ['upper-case with a trailing separator', 'E:\\Photos\\'],
    ['lower-case with forward slashes', 'e:/photos/'],
    ['with doubled separators', 'E:\\\\Photos'],
    ['the drive root itself', 'E:\\'],
    ['a deep folder', 'e:/A/B/C'],
  ])('never offers the drive of a root typed %s (the one root comparison)', async (_name, typed) => {
    roots = [{ path: typed, why: 'an allowed folder' }];
    expect(await source().poll()).toEqual([]);
    expect(log).toHaveLength(1);
  });

  it('does not mistake another drive or a share for the card\'s drive', async () => {
    roots = [
      { path: 'D:\\Photos', why: 'an allowed folder' },
      { path: '\\\\nas\\share\\E', why: 'a destination' },
      { path: 'EE:\\x', why: 'nonsense' },
      { path: 'E', why: 'a bare letter' },
    ];
    expect((await source().poll()).map((d) => d.devPath)).toEqual(['E:\\']);
    expect(log).toEqual([]);
  });

  it('judges only the volumes that would be cards: a fixed disk holding the library is not mentioned', async () => {
    roots = [{ path: 'D:\\Library', why: 'a destination' }];
    listed = [volume({ mount: 'D:\\', removable: false, bus: 'sata' })];
    expect(await source().poll()).toEqual([]);
    expect(log).toEqual([]);
  });

  it('says it once per card, not on every poll, and again for another card in the same letter', async () => {
    roots = [{ path: 'E:\\Photos', why: 'a destination' }];
    const s = source();
    await s.poll();
    await s.poll();
    await s.poll();
    expect(log).toHaveLength(1);
    listed = [volume({ serial: '5E6F7A8B' })];
    await s.poll();
    expect(log).toHaveLength(2);
  });

  it('reads the folders again on every poll: a destination added later takes its drive out of the list', async () => {
    const s = source();
    expect(await s.poll()).toHaveLength(1);
    roots = [{ path: 'E:\\Backup', why: 'a destination' }];
    expect(await s.poll()).toEqual([]);
    roots = [];
    expect(await s.poll()).toHaveLength(1);
  });

  it('says which folder holds the drive', async () => {
    roots = [{ path: 'e:/out', why: 'the destination of "Archive"' }];
    await source().poll();
    expect(log[0]).toBe('volumes: E:\\ is not offered as a card: it holds the destination of "Archive"');
  });
});

describe('open', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'aim-volumes-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function cardAt(root: string): Promise<{ s: VolumesSource; dev: DeviceInfo }> {
    listed = [volume({ mount: root })];
    const s = source();
    const [dev] = await s.poll();
    if (dev === undefined) throw new Error('no device');
    return { s, dev };
  }

  it('is a plain read of the root: the session lists the files and hands out their own paths', async () => {
    await mkdir(path.join(dir, 'DCIM', '100CANON'), { recursive: true });
    await writeFile(path.join(dir, 'DCIM', '100CANON', 'IMG_0001.JPG'), 'jpeg');
    const { s, dev } = await cardAt(dir);
    const session = await s.open(dev);
    expect(session.volumeId).toBe('1A2B-3C4D');
    expect(session.root).toBe(dir);
    expect(await session.hasCameraFolders()).toBe(true);
    const files: string[] = [];
    for await (const f of session.list()) files.push(f.relpath);
    expect(files).toEqual(['DCIM/100CANON/IMG_0001.JPG']);
    expect(await session.materialize({ relpath: 'DCIM/100CANON/IMG_0001.JPG', size: 4, mtime: 0 }, '')).toBe(path.join(dir, 'DCIM', '100CANON', 'IMG_0001.JPG'));
  });

  it('writes nothing under the root, opening, listing, reading and closing: its tree, bytes and times are unchanged', async () => {
    await mkdir(path.join(dir, 'DCIM', '100CANON'), { recursive: true });
    await writeFile(path.join(dir, 'DCIM', '100CANON', 'IMG_0001.JPG'), 'jpeg');
    await writeFile(path.join(dir, 'notes.txt'), 'notes');
    const snapshot = async (): Promise<string[]> => {
      const out: string[] = [];
      for (const name of (await readdir(dir, { recursive: true })).toSorted()) {
        const s = await stat(path.join(dir, name));
        out.push(`${name}|${s.size}|${s.mtimeMs}|${s.isFile() ? (await readFile(path.join(dir, name))).toString('hex') : ''}`);
      }
      return out;
    };
    const before = await snapshot();
    const { s, dev } = await cardAt(dir);
    const session = await s.open(dev);
    for await (const f of session.list()) await session.materialize(f, '');
    await session.close();
    await s.poll();
    expect(await snapshot()).toEqual(before);
  });

  it('refuses a card that is no longer listed, or listed under another id at that key', async () => {
    const { s, dev } = await cardAt(dir);
    await expect(s.open({ ...dev, id: '0000-0000' })).rejects.toThrow('no longer listed');
    await expect(s.open({ ...dev, devPath: 'Q:\\' })).rejects.toThrow('no longer listed');
    await expect(s.open({ ...dev, devPath: undefined })).rejects.toThrow('no longer listed');
    listed = [];
    await s.poll();
    await expect(s.open(dev)).rejects.toThrow('no longer listed');
  });

  it('refuses a card swapped in the slot since the poll: its files would be recorded under the old card\'s id', async () => {
    const { s, dev } = await cardAt(dir);
    standing = 'changed';
    await expect(s.open(dev)).rejects.toThrow('has changed');
  });

  it('opens when the lister could not tell in time (unknown): the next poll still decides', async () => {
    const { s, dev } = await cardAt(dir);
    standing = 'unknown';
    await expect(s.open(dev)).resolves.toBeDefined();
  });

  it('a lister with no confirm opens', async () => {
    listed = [volume({ mount: dir })];
    const s = new VolumesSource({ lister: { list: async () => listed }, instance: 'volumes', ownRoots: () => [], systemDrive: 'C:', log: () => {}, platform: 'win32' });
    const [dev] = await s.poll();
    await expect(s.open(dev!)).resolves.toBeDefined();
  });

  it('the session close does nothing to the volume', async () => {
    const { s, dev } = await cardAt(dir);
    const session = await s.open(dev);
    await session.close();
    await session.close();
    expect((await stat(dir)).isDirectory()).toBe(true);
    expect(ejectCalls).toEqual([]);
  });
});

describe('eject', () => {
  it('asks the lister for the volume of the card by its root, with the volume it listed, and returns what it says', async () => {
    ejectWith = async () => ({ ejected: true });
    const s = source();
    const [dev] = await s.poll();
    expect(await s.eject(dev!.id)).toEqual({ ejected: true });
    expect(ejectCalls).toEqual([['E:\\', listed[0]]]);
  });

  it('passes a refusal through unchanged', async () => {
    const refusal: EjectResult = { ejected: false, reason: 'in_use', message: 'Held by Lightroom' };
    ejectWith = async () => refusal;
    const s = source();
    await s.poll();
    expect(await s.eject('1A2B-3C4D')).toBe(refusal);
  });

  it('refuses an id that maps to no listed volume, and asks the lister nothing', async () => {
    ejectWith = async () => ({ ejected: true });
    const s = source();
    await s.poll();
    expect(await s.eject('0000-0000')).toEqual({ ejected: false, reason: 'in_use', message: EJECT_UNKNOWN_CARD_MESSAGE });
    expect(ejectCalls).toEqual([]);
  });

  it('refuses before any poll, and for a card that has gone from the listing', async () => {
    ejectWith = async () => ({ ejected: true });
    const s = source();
    expect(await s.eject('1A2B-3C4D')).toMatchObject({ ejected: false, reason: 'in_use' });
    await s.poll();
    listed = [];
    await s.poll();
    expect(await s.eject('1A2B-3C4D')).toMatchObject({ ejected: false, reason: 'in_use' });
    expect(ejectCalls).toEqual([]);
  });

  it('refuses an id two volumes share: which of them to eject cannot be told', async () => {
    ejectWith = async () => ({ ejected: true });
    listed = [volume({ mount: 'E:\\' }), volume({ mount: 'F:\\' })];
    const s = source();
    await s.poll();
    expect(await s.eject('1A2B-3C4D')).toMatchObject({ ejected: false, reason: 'in_use' });
    expect(ejectCalls).toEqual([]);
  });

  it('R1119: is a refusal, never unsupported, when the lister cannot eject', async () => {
    const s = source();
    await s.poll();
    expect(await s.eject('1A2B-3C4D')).toEqual({ ejected: false, reason: 'in_use', message: EJECT_NO_HELPER_MESSAGE });
  });

  it('forgets an ejected volume: a second eject of the same id finds nothing to eject', async () => {
    ejectWith = async () => ({ ejected: true });
    const s = source();
    await s.poll();
    await s.eject('1A2B-3C4D');
    expect(await s.eject('1A2B-3C4D')).toMatchObject({ ejected: false, reason: 'in_use' });
    expect(ejectCalls).toHaveLength(1);
  });

  it('keeps a refused volume listed: pressing Unmount again asks again', async () => {
    ejectWith = async () => ({ ejected: false, reason: 'in_use', message: 'busy' });
    const s = source();
    await s.poll();
    await s.eject('1A2B-3C4D');
    await s.eject('1A2B-3C4D');
    expect(ejectCalls).toHaveLength(2);
  });
});

describe('the type', () => {
  it('is the Card reader: typeId volumes, capabilities that mount nothing, no camera, camera folders, removable', () => {
    const type = volumesType({ lister: { list: async () => [] }, ownRoots: () => [], systemDrive: 'C:', platform: 'win32' });
    expect([type.pluginKind, type.typeId, type.displayName]).toEqual(['source', 'volumes', 'Card reader']);
    expect(type.capabilities).toEqual({ mounts: false, camera: false, cameraFolders: true, removable: true });
    expect(VOLUMES_CAPABILITIES).toEqual(type.capabilities);
    expect(type.config.safeParse({}).success).toBe(true);
  });

  it('creates a source named for its instance', async () => {
    const type = volumesType({ lister: { list: async () => [volume()] }, ownRoots: () => [], systemDrive: 'C:', platform: 'win32' });
    const created = type.create('card-reader-2', {}, { run: async () => ({ stdout: '', stderr: '', code: 0 }), log: () => {} });
    expect((await created.poll())[0]?.sourceInstance).toBe('card-reader-2');
    expect(created.kind).toBe('volumes');
    expect(typeof created.eject).toBe('function');
  });

  it.each(['linux', 'darwin'] as const)('volumesTypeFor gives nothing on %s: nothing of this source is registered there', (platform) => {
    expect(volumesTypeFor(platform, { helper: () => undefined, log: () => {}, ownRoots: () => [], systemDrive: 'C:' })).toBeUndefined();
  });

  it('volumesTypeFor gives the type on win32, over the Windows lister', async () => {
    const world = new FakeVolumes();
    world.put('E', CARD);
    const type = volumesTypeFor('win32', { helper: () => world.helper, log: () => {}, stat: world.stat, ownRoots: () => [], systemDrive: 'C:' });
    expect(type?.typeId).toBe('volumes');
    const created = type!.create('volumes', {}, { run: async () => ({ stdout: '', stderr: '', code: 0 }), log: () => {} });
    expect((await created.poll()).map((d) => d.id)).toEqual(['1A2B-3C4D']);
    expect(listerFor('win32', { helper: () => undefined, log: () => {} })).toBeDefined();
  });
});

describe('a Linux volume lister under the same source (the device node is the key)', () => {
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

  /** A source over a Linux lister's answers: no system drive, roots compared as Linux paths. */
  function linuxSource(volumes: () => VolumeInfo[], confirm?: VolumeLister['confirm']): VolumesSource {
    return new VolumesSource({
      lister: { list: async () => volumes(), ...(confirm === undefined ? {} : { confirm }) },
      instance: 'volumes',
      ownRoots: () => roots,
      log: (line) => log.push(line),
      platform: 'linux',
    });
  }

  it('offers a card keyed by its device node, with the id the lister formed (no serial involved), label, file system, size and model', async () => {
    expect(await linuxSource(() => [linuxVolume()]).poll()).toEqual([
      { id: '6A4B-1F2E', sourceKind: 'volumes', sourceInstance: 'volumes', devPath: '/dev/sdb1', label: 'CARD', model: 'USB drive', fstype: 'exfat', size: 31_913_934_848 },
    ]);
  });

  it('does not offer a volume that is present and not mounted, and says nothing of it', async () => {
    expect(await linuxSource(() => [linuxVolume({ mount: '' })]).poll()).toEqual([]);
    expect(log).toEqual([]);
  });

  it('adds no Windows system drive as an own root on Linux, whatever the mount point looks like', async () => {
    expect((await linuxSource(() => [linuxVolume({ mount: 'C:\\' })]).poll()).map((d) => d.devPath)).toEqual(['/dev/sdb1']);
  });

  it('keeps the drive of a destination out, the folder being below the mount point', async () => {
    roots = [{ path: '/media/alice/CARD/photos', why: 'the destination of "Archive"' }];
    expect(await linuxSource(() => [linuxVolume()]).poll()).toEqual([]);
    expect(log).toEqual(['volumes: /media/alice/CARD is not offered as a card: it holds the destination of "Archive"']);
  });

  it('does not mistake a folder next to the mount point (/media/alice/CARD2) for one inside it', async () => {
    roots = [{ path: '/media/alice/CARD2/photos', why: 'a destination' }];
    expect(await linuxSource(() => [linuxVolume()]).poll()).toHaveLength(1);
  });

  it('opens on the mount point of the poll that listed it, and the key stays when the card is mounted somewhere else later', async () => {
    let mount = '/media/alice/CARD';
    const asked: Array<[string, string | undefined]> = [];
    const s = linuxSource(
      () => [linuxVolume({ mount })],
      async (at, was) => {
        asked.push([at, was.devPath]);
        return 'same';
      },
    );
    const [dev] = await s.poll();
    expect((await s.open(dev!)).root).toBe('/media/alice/CARD');
    mount = '/run/media/alice/CARD';
    const [again] = await s.poll();
    expect(again?.devPath).toBe(dev?.devPath);
    expect((await s.open(again!)).root).toBe('/run/media/alice/CARD');
    expect(asked).toEqual([
      ['/media/alice/CARD', '/dev/sdb1'],
      ['/run/media/alice/CARD', '/dev/sdb1'],
    ]);
  });

  it('refuses a card swapped in the slot, and one no longer listed, as on Windows', async () => {
    const s = linuxSource(
      () => [linuxVolume()],
      async () => 'changed',
    );
    const [dev] = await s.poll();
    await expect(s.open(dev!)).rejects.toThrow('has changed');
    await expect(s.open({ ...dev!, devPath: '/dev/sdc1' })).rejects.toThrow('no longer listed');
  });

  it('answers an eject as the source does where its lister cannot eject: refused, in use, never unsupported', async () => {
    const s = linuxSource(() => [linuxVolume()]);
    await s.poll();
    expect(await s.eject('6A4B-1F2E')).toEqual({ ejected: false, reason: 'in_use', message: 'AIM cannot eject this card here. Eject it in your file manager before removing it.' });
  });

  it('refuses to eject one of two volumes with the same id (neither can be told apart)', async () => {
    const s = linuxSource(() => [linuxVolume(), linuxVolume({ devPath: '/dev/sdc1', mount: '/media/alice/CARD_' })]);
    await s.poll();
    expect(await s.eject('6A4B-1F2E')).toEqual({ ejected: false, reason: 'in_use', message: 'AIM no longer lists this card. Eject it in your file manager before removing it.' });
  });
});

describe('a Linux card that is present and not mounted (Task 236)', () => {
  const unmounted = (extra: Partial<VolumeInfo> = {}): VolumeInfo => ({
    id: '6A4B-1F2E',
    devPath: '/dev/sdb1',
    mount: '',
    label: 'CARD',
    fstype: 'exfat',
    size: 31_913_934_848,
    removable: true,
    bus: 'usb',
    hasMedia: true,
    mountable: true,
    ...extra,
  });

  interface Calls {
    mounted: VolumeInfo[];
    released: VolumeInfo[];
  }

  /** A source over a Linux lister that can mount: `mounts` is what mounting gives (a folder, or the error to reject with). */
  function mountingSource(volumes: () => VolumeInfo[], mounts: () => string | Error): { s: VolumesSource; calls: Calls } {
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
    return { s: new VolumesSource({ lister, instance: 'volumes', ownRoots: () => roots, log: (line) => log.push(line), platform: 'linux' }), calls };
  }

  it('is offered, keyed by its device node, as a mounted one is', async () => {
    const { s } = mountingSource(() => [unmounted()], () => '/x');
    expect(await s.poll()).toEqual([
      { id: '6A4B-1F2E', sourceKind: 'volumes', sourceInstance: 'volumes', devPath: '/dev/sdb1', label: 'CARD', model: 'USB drive', fstype: 'exfat', size: 31_913_934_848 },
    ]);
  });

  it('is not offered when its filesystem is not one the lister can mount (it is carried, not mountable)', async () => {
    const { s } = mountingSource(() => [unmounted({ mountable: undefined, fstype: 'ext4' })], () => '/x');
    expect(await s.poll()).toEqual([]);
    expect(log).toEqual([]);
  });

  it('is mounted at open, and the session reads where the mount landed', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'aim-volumes-'));
    try {
      await writeFile(path.join(dir, 'a.txt'), 'a');
      const { s, calls } = mountingSource(() => [unmounted()], () => dir);
      const [dev] = await s.poll();
      const session = await s.open(dev!);
      expect(session.root).toBe(dir);
      expect(calls.mounted.map((v) => v.devPath)).toEqual(['/dev/sdb1']);
      expect(calls.released).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('closing the session releases the volume once, however many times it is closed', async () => {
    const { s, calls } = mountingSource(() => [unmounted()], () => '/run/media/alice/CARD');
    const [dev] = await s.poll();
    const session = await s.open(dev!);
    await session.close();
    await session.close();
    expect(calls.released.map((v) => v.devPath)).toEqual(['/dev/sdb1']);
  });

  it('a card the desktop mounted is opened where it is: nothing is mounted, and the close still tells the lister', async () => {
    const mountedVolume = unmounted({ mount: '/media/alice/CARD', mountable: undefined });
    const { s, calls } = mountingSource(() => [mountedVolume], () => new Error('must not mount'));
    const [dev] = await s.poll();
    const session = await s.open(dev!);
    expect(session.root).toBe('/media/alice/CARD');
    await session.close();
    expect(calls.mounted).toEqual([]);
    expect(calls.released).toHaveLength(1);
  });

  it('a mount that is refused fails the open with the lister\'s words, and nothing is left to release', async () => {
    const { s, calls } = mountingSource(() => [unmounted()], () => new Error('The desktop did not allow AIM to mount this card.'));
    const [dev] = await s.poll();
    await expect(s.open(dev!)).rejects.toThrow('The desktop did not allow AIM to mount this card.');
    expect(calls.released).toEqual([]);
  });

  it('a card swapped in the slot is refused before anything is mounted', async () => {
    const calls: string[] = [];
    const lister: VolumeLister = {
      list: async () => [unmounted()],
      confirm: async () => 'changed',
      mount: async () => {
        calls.push('mount');
        return '/x';
      },
    };
    const s = new VolumesSource({ lister, instance: 'volumes', ownRoots: () => [], log: () => {}, platform: 'linux' });
    const [dev] = await s.poll();
    await expect(s.open(dev!)).rejects.toThrow('has changed');
    expect(calls).toEqual([]);
  });

  it('a lister that cannot mount refuses to open a card that is not mounted, saying so', async () => {
    const lister: VolumeLister = { list: async () => [unmounted()] };
    const s = new VolumesSource({ lister, instance: 'volumes', ownRoots: () => [], log: () => {}, platform: 'linux' });
    const [dev] = await s.poll();
    await expect(s.open(dev!)).rejects.toThrow('is no longer mounted');
  });

  it('keeps no volume out for an own root while it is not mounted (it has no mount point to hold a folder)', async () => {
    roots = [{ path: '/media/alice/CARD/photos', why: 'the destination of "Archive"' }];
    const { s } = mountingSource(() => [unmounted()], () => '/x');
    expect(await s.poll()).toHaveLength(1);
  });

  it('two cards of a two-slot reader are opened and closed independently', async () => {
    const one = unmounted();
    const two = unmounted({ id: '2C9D-7E41', devPath: '/dev/sdc1', label: 'SLOT2' });
    const { s, calls } = mountingSource(() => [one, two], () => '/x');
    const [a, b] = await s.poll();
    const first = await s.open(a!);
    const second = await s.open(b!);
    await first.close();
    expect(calls.released.map((v) => v.devPath)).toEqual(['/dev/sdb1']);
    await second.close();
    expect(calls.released.map((v) => v.devPath)).toEqual(['/dev/sdb1', '/dev/sdc1']);
  });

  it('answers an eject of two cards that share an id in Linux words, naming no Windows', async () => {
    const { s } = mountingSource(() => [unmounted(), unmounted({ devPath: '/dev/sdc1' })], () => '/x');
    await s.poll();
    const result = await s.eject('6A4B-1F2E');
    expect(result).toEqual({ ejected: false, reason: 'in_use', message: 'AIM no longer lists this card. Eject it in your file manager before removing it.' });
  });

  it('passes the lister\'s eject through, with the node of the card and the volume it listed', async () => {
    const asked: Array<[string, VolumeInfo | undefined]> = [];
    const lister: VolumeLister = {
      list: async () => [unmounted()],
      eject: async (mount, was) => {
        asked.push([mount, was]);
        return { ejected: true };
      },
    };
    const s = new VolumesSource({ lister, instance: 'volumes', ownRoots: () => [], log: () => {}, platform: 'linux' });
    await s.poll();
    expect(await s.eject('6A4B-1F2E')).toEqual({ ejected: true });
    expect(asked[0]?.[1]?.devPath).toBe('/dev/sdb1');
  });

  describe('a card AIM ejected that stays in the listing (the node is still plugged in)', () => {
    /** A source whose lister ejects (or refuses to) and lists whatever `present()` holds; `mounts` counts the mounts it was asked for. */
    function ejecting(present: () => VolumeInfo[], answer: EjectResult = { ejected: true }): { s: VolumesSource; mounts: string[] } {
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
      return { s: new VolumesSource({ lister, instance: 'volumes', ownRoots: () => [], log: () => {}, platform: 'linux' }), mounts };
    }

    it('is not offered at the next poll, and so not mounted again as a new plug', async () => {
      const { s, mounts } = ejecting(() => [unmounted()]);
      await s.poll();
      expect(await s.eject('6A4B-1F2E')).toEqual({ ejected: true });
      expect(await s.poll()).toEqual([]);
      expect(await s.poll()).toEqual([]);
      expect(mounts).toEqual([]);
    });

    it('is offered again once the node has left the listing for a poll and come back (a new plug)', async () => {
      let present = [unmounted()];
      const { s } = ejecting(() => present);
      await s.poll();
      await s.eject('6A4B-1F2E');
      expect(await s.poll()).toEqual([]);
      present = [];
      expect(await s.poll()).toEqual([]);
      present = [unmounted()];
      expect(await s.poll()).toHaveLength(1);
    });

    it('is offered again when another card takes the node (another id)', async () => {
      let present = [unmounted()];
      const { s } = ejecting(() => present);
      await s.poll();
      await s.eject('6A4B-1F2E');
      present = [unmounted({ id: '2C9D-7E41' })];
      expect((await s.poll()).map((d) => d.id)).toEqual(['2C9D-7E41']);
      // The memory went with it: the first card back in the node is a new plug as well.
      present = [unmounted()];
      expect((await s.poll()).map((d) => d.id)).toEqual(['6A4B-1F2E']);
    });

    it('is offered again when the desktop has mounted it again (the user opened it in the file manager), and stays so once unmounted', async () => {
      let present = [unmounted()];
      const { s } = ejecting(() => present);
      await s.poll();
      await s.eject('6A4B-1F2E');
      expect(await s.poll()).toEqual([]);
      present = [unmounted({ mount: '/media/alice/CARD', mountable: undefined })];
      expect(await s.poll()).toHaveLength(1);
      present = [unmounted()];
      expect(await s.poll()).toHaveLength(1);
    });

    it('is offered at the next poll when the eject did not happen', async () => {
      const { s } = ejecting(() => [unmounted()], { ejected: false, reason: 'in_use', message: 'busy' });
      await s.poll();
      expect(await s.eject('6A4B-1F2E')).toMatchObject({ ejected: false });
      expect(await s.poll()).toHaveLength(1);
    });
  });
});

describe('a drive AIM mounted that holds a folder AIM writes to (a destination that was plugged in and not mounted)', () => {
  const drive = (extra: Partial<VolumeInfo> = {}): VolumeInfo => ({
    id: 'AAAA-0001',
    devPath: '/dev/sdd1',
    mount: '',
    label: 'BACKUP',
    fstype: 'exfat',
    size: 2_000_000_000_000,
    removable: true,
    bus: 'usb',
    hasMedia: true,
    mountable: true,
    ...extra,
  });
  const WHY = 'the destination of "Archive"';

  function setup(volumes: () => VolumeInfo[], mountPoint = '/media/alice/BACKUP'): { s: VolumesSource; mounted: string[]; released: string[] } {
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
    const s = new VolumesSource({ lister, instance: 'volumes', ownRoots: () => roots, log: (line) => log.push(line), platform: 'linux' });
    return { s, mounted, released };
  }

  it('is mounted once, undone, refused in plain words, and not offered again while it stays listed', async () => {
    roots = [{ path: '/media/alice/BACKUP/photos', why: WHY }];
    let present = [drive()];
    const { s, mounted, released } = setup(() => present);
    const [dev] = await s.poll();
    await expect(s.open(dev!)).rejects.toThrow(`This drive holds ${WHY}, which AIM writes to, so AIM does not read it as a card.`);
    expect(mounted).toEqual(['/dev/sdd1']);
    expect(released).toEqual(['/dev/sdd1']);
    expect(await s.poll()).toEqual([]);
    expect(await s.poll()).toEqual([]);
    expect(mounted).toEqual(['/dev/sdd1']);
    expect(log.filter((line) => line.includes('/dev/sdd1') && line.includes(WHY))).toHaveLength(1);
    // Unplugged, then plugged in again: it is offered once more.
    present = [];
    expect(await s.poll()).toEqual([]);
    present = [drive()];
    expect(await s.poll()).toHaveLength(1);
  });

  it('is offered again when another drive takes the node (another id)', async () => {
    roots = [{ path: '/media/alice/BACKUP/photos', why: WHY }];
    let present = [drive()];
    const { s } = setup(() => present);
    const [dev] = await s.poll();
    await expect(s.open(dev!)).rejects.toThrow('does not read it as a card');
    present = [drive({ id: 'BBBB-0002' })];
    expect((await s.poll()).map((d) => d.id)).toEqual(['BBBB-0002']);
  });

  it('a real card is unaffected: it is opened, and not released until it closes', async () => {
    roots = [{ path: '/media/alice/BACKUP/photos', why: WHY }];
    const { s, released } = setup(() => [drive({ id: '6A4B-1F2E', devPath: '/dev/sdb1', label: 'CARD' })], '/media/alice/CARD');
    const [dev] = await s.poll();
    const session = await s.open(dev!);
    expect(session.root).toBe('/media/alice/CARD');
    expect(released).toEqual([]);
  });

  it('judges a card the desktop mounted in the window by the folder the lister gave, as well', async () => {
    roots = [{ path: '/media/alice/BACKUP', why: "AIM's import folder" }];
    const { s, released } = setup(() => [drive()]);
    const [dev] = await s.poll();
    await expect(s.open(dev!)).rejects.toThrow("This drive holds AIM's import folder, which AIM writes to");
    expect(released).toHaveLength(1);
  });
});

describe('a drive that holds a folder AIM writes to, found beyond the first mount point and through a link (Linux)', () => {
  const drive = (extra: Partial<VolumeInfo> = {}): VolumeInfo => ({
    id: 'AAAA-0001',
    devPath: '/dev/sdd1',
    mount: '/media/alice/BACKUP',
    label: 'BACKUP',
    fstype: 'exfat',
    size: 2_000_000_000_000,
    removable: true,
    bus: 'usb',
    hasMedia: true,
    ...extra,
  });

  /** `realpath` over links: a path under a linked folder is the target's; a folder AIM has not made yet (an own root's last name) is not there. */
  const through = (links: Record<string, string>) => async (p: string): Promise<string> => {
    if (roots.some((root) => root.path === p)) throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${p}'`), { code: 'ENOENT' });
    const from = Object.keys(links).find((link) => p === link || p.startsWith(`${link}/`));
    return from === undefined ? p : links[from]! + p.slice(from.length);
  };

  function sourceOf(volumes: VolumeInfo[], links: Record<string, string> = {}): VolumesSource {
    const lister: VolumeLister = { list: async () => volumes, confirm: async () => 'same' };
    return new VolumesSource({ lister, instance: 'volumes', ownRoots: () => roots, log: (line) => log.push(line), platform: 'linux', realpath: through(links) });
  }

  it('is not offered when the folder is under a mount point of the drive that is not the first', async () => {
    roots = [{ path: '/mnt/library/photos', why: 'the destination of "Archive"' }];
    expect(await sourceOf([drive({ otherMounts: ['/mnt/library'] })]).poll()).toEqual([]);
    expect(log.some((line) => line.includes('holds the destination of "Archive"'))).toBe(true);
    expect(await sourceOf([drive()]).poll()).toHaveLength(1);
  });

  it('is not offered when the folder is reached through a link that leads onto the drive', async () => {
    roots = [{ path: '/home/alice/Pictures/AIM', why: "AIM's import folder" }];
    const links = { '/home/alice/Pictures': '/media/alice/BACKUP/Pictures' };
    expect(await sourceOf([drive()], links).poll()).toEqual([]);
    expect(await sourceOf([drive()]).poll()).toHaveLength(1);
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
    const s = new VolumesSource({ lister, instance: 'volumes', ownRoots: () => roots, log: () => undefined, platform: 'linux', realpath: through(links) });
    const [dev] = await s.poll();
    await expect(s.open(dev!)).rejects.toThrow("holds AIM's import folder");
  });

  it('keeps no volume out for a link that leads elsewhere, nor when the real path cannot be read', async () => {
    roots = [{ path: '/home/alice/Pictures/AIM', why: "AIM's import folder" }];
    const lister: VolumeLister = { list: async () => [drive()], confirm: async () => 'same' };
    const broken = new VolumesSource({ lister, instance: 'volumes', ownRoots: () => roots, log: () => undefined, platform: 'linux', realpath: async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } });
    expect(await broken.poll()).toHaveLength(1);
    expect(await sourceOf([drive()], { '/home/alice/Pictures': '/data/Pictures' }).poll()).toHaveLength(1);
  });
});
