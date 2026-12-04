import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SourceRunner } from '@aim/core/plugins';
import { LSBLK_ARGS, LSBLK_ARGS_NO_MOUNTS, LSBLK_ARGS_ONE_MOUNT, parseLsblk } from '../lsblk.ts';
import { SysError } from '../sys.ts';
import type { Runner } from '../sys.ts';
import { BlockSource } from './block.ts';
import { folderReader, linuxLister } from './volume-lister-linux.ts';
import type { VolumeInfo } from './volume-lister.ts';

/** The recorded and written `lsblk -J -b` answers (test/fixtures/lsblk); the nine older ones have no mount column. */
const FIXTURES = new URL('../../../../test/fixtures/lsblk/', import.meta.url);
const fixture = (name: string): string => readFileSync(new URL(name, FIXTURES), 'utf8');

/**
 * Where each `desktop-*` fixture comes from. `captured` is a real answer of util-linux 2.38.1; every other one is `written`: the shape of that
 * capture with the removable cases written from lsblk's documentation (a virtual machine has no removable disk to capture).
 */
const ORIGIN: Record<string, 'captured' | 'written'> = {
  'desktop-captured-vm-disks.json': 'captured',
  'desktop-two-slot-reader.json': 'written',
  'desktop-two-partitions.json': 'written',
  'desktop-system-disks.json': 'written',
  'desktop-pi-system-sd.json': 'written',
  'desktop-encrypted.json': 'written',
  'desktop-label-spaces.json': 'written',
  'desktop-two-mounts.json': 'written',
  'desktop-unreadable-mount.json': 'written',
  'desktop-unmounted.json': 'written',
};

interface Call {
  cmd: string;
  args: string[];
  opts: Parameters<SourceRunner>[2];
}

/** A runner that answers each `lsblk` call with the next of `answers` (the last repeats): a text, or an error to throw. */
function runnerOf(...answers: Array<string | Error>): { run: SourceRunner; calls: Call[] } {
  const calls: Call[] = [];
  const run: SourceRunner = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const answer = answers[Math.min(calls.length, answers.length) - 1]!;
    if (answer instanceof Error) throw answer;
    return { stdout: answer, stderr: '', code: 0 };
  };
  return { run, calls };
}

function setup(answer: string | Error, readable: (dir: string) => boolean = () => true): { list: () => Promise<VolumeInfo[]>; log: string[]; calls: Call[]; lister: ReturnType<typeof linuxLister> } {
  const { run, calls } = runnerOf(answer);
  const log: string[] = [];
  const lister = linuxLister({ run, log: (line) => log.push(line), readable: async (dir) => readable(dir) });
  return { list: () => lister.list(), log, calls, lister };
}

const listed = async (name: string, readable?: (dir: string) => boolean): Promise<VolumeInfo[]> => setup(fixture(name), readable).list();

describe('the Linux volume lister: what it asks lsblk', () => {
  it('runs lsblk alone, with the columns the block source asks, in the C locale and bounded', async () => {
    const { list, calls } = setup(fixture('desktop-two-slot-reader.json'));
    await list();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ cmd: 'lsblk', args: LSBLK_ARGS, opts: { timeoutMs: 5000, env: { LC_ALL: 'C' } } });
  });

  it('asks the singular mount column when lsblk does not know the plural, and none when it knows neither, and remembers', async () => {
    const unknown = (column: string): SysError => new SysError('lsblk', [], 1, `lsblk: unknown column: ${column}`);
    const old = JSON.stringify({ blockdevices: [{ name: 'sdb1', path: '/dev/sdb1', type: 'part', fstype: 'vfat', label: 'CARD', uuid: '1A2B-3C4D', size: 5, rm: true, hotplug: true, tran: 'usb', mountpoint: '/media/alice/CARD' }] });
    const { run, calls } = runnerOf(unknown('MOUNTPOINTS'), old);
    const lister = linuxLister({ run, log: () => {}, readable: async () => true });
    expect((await lister.list()).map((v) => v.mount)).toEqual(['/media/alice/CARD']);
    expect(calls.map((c) => c.args)).toEqual([LSBLK_ARGS, LSBLK_ARGS_ONE_MOUNT]);
    await lister.list();
    expect(calls.map((c) => c.args)).toEqual([LSBLK_ARGS, LSBLK_ARGS_ONE_MOUNT, LSBLK_ARGS_ONE_MOUNT]);
  });

  it('offers nothing and says so once when lsblk has no mount column at all: a system disk could not be told from a card', async () => {
    const none = JSON.stringify(JSON.parse(fixture('card-reader.json')));
    const unknown = (column: string): SysError => new SysError('lsblk', [], 1, `lsblk: unknown column: ${column}`);
    const { run, calls } = runnerOf(unknown('MOUNTPOINTS'), unknown('MOUNTPOINT'), none);
    const log: string[] = [];
    const lister = linuxLister({ run, log: (line) => log.push(line), readable: async () => true });
    expect(await lister.list()).toEqual([]);
    expect(calls.map((c) => c.args)).toEqual([LSBLK_ARGS, LSBLK_ARGS_ONE_MOUNT, LSBLK_ARGS_NO_MOUNTS]);
    await lister.list();
    expect(log.filter((line) => line.includes('no mount points'))).toHaveLength(1);
  });

  it.each([
    ['lsblk fails', new SysError('lsblk', LSBLK_ARGS, 1, 'lsblk: failed to read sysfs'), /failed to read sysfs/],
    ['lsblk is not there', new SysError('lsblk', LSBLK_ARGS, null, 'spawn lsblk ENOENT', 'lsblk failed', 'failed'), /spawn lsblk ENOENT/],
    ['lsblk times out', new SysError('lsblk', LSBLK_ARGS, null, '', 'lsblk timed out', 'timeout'), /timed out/],
    ['lsblk answers no JSON', 'lsblk: something went wrong', /JSON/],
    ['lsblk answers JSON of another shape', '{"devices": []}', /blockdevices/],
  ] as const)('%s: the poll fails and says why (the device manager keeps the cards)', async (_name, answer, message) => {
    const { list } = setup(answer);
    await expect(list()).rejects.toThrow(message);
  });
});

describe('the Linux volume lister: what it offers', () => {
  it('a card reader with two slots gives two cards, each with its mount, device node, label, file system, size and bus', async () => {
    expect(await listed('desktop-two-slot-reader.json')).toEqual([
      { id: '6A4B-1F2E', devPath: '/dev/sdb1', mount: '/media/alice/SLOT1', label: 'SLOT1', fstype: 'exfat', size: 31913934848, removable: true, bus: 'usb', hasMedia: true },
      { id: '2C9D-7E41', devPath: '/dev/sdc1', mount: '/media/alice/SLOT2', label: 'SLOT2', fstype: 'vfat', size: 63999934464, removable: true, bus: 'usb', hasMedia: true },
    ]);
  });

  it('a card with two partitions gives two cards, as the block source does: one per filesystem', async () => {
    const json = JSON.parse(fixture('desktop-two-partitions.json'));
    expect(parseLsblk(json, { mountRoot: '/' }).map((c) => c.devPath)).toEqual(['/dev/sdb1', '/dev/sdb2']);
    const volumes = await listed('desktop-two-partitions.json');
    expect(volumes.map((v) => [v.id, v.devPath, v.mount])).toEqual([
      ['1111-AAAA', '/dev/sdb1', '/media/alice/PHOTOS'],
      ['2222-BBBB', '/dev/sdb2', '/media/alice/VIDEO'],
    ]);
  });

  it('never offers the system disk, a fixed second disk, or any partition of a removable disk that holds /home, whatever else is on it', async () => {
    const volumes = await listed('desktop-system-disks.json');
    expect(volumes.map((v) => v.devPath)).toEqual(['/dev/sdc1']);
  });

  it('never offers a Raspberry Pi system SD card, which is removable by lsblk\'s own flags, and offers a card beside it', async () => {
    const json = JSON.parse(fixture('desktop-pi-system-sd.json'));
    expect(parseLsblk(json, { mountRoot: '/' }).map((c) => c.devPath)).toContain('/dev/mmcblk0p2');
    expect((await listed('desktop-pi-system-sd.json')).map((v) => v.devPath)).toEqual(['/dev/sda1']);
  });

  it.each([
    ['/boot/firmware', '/boot/firmware'],
    ['/usr/local', '/usr/local'],
    ['/var/lib/docker', '/var/lib/docker'],
    ['/home/alice/Pictures', '/home/alice/Pictures'],
    ['swap', '[SWAP]'],
    ['the root', '/'],
  ])('a removable disk with a node at %s is the system\'s: none of it is offered', async (_name, mount) => {
    const json = JSON.parse(fixture('desktop-two-slot-reader.json'));
    json.blockdevices[1].children.push({ name: 'sdb2', path: '/dev/sdb2', type: 'part', fstype: 'ext4', label: null, uuid: 'x', size: 1, rm: true, hotplug: true, tran: 'usb', mountpoints: [mount] });
    const volumes = await setup(JSON.stringify(json)).list();
    expect(volumes.map((v) => v.devPath)).toEqual(['/dev/sdc1']);
  });

  it('a mount that only looks like a system folder (/homework, /usrlocal) does not make a disk the system\'s', async () => {
    const json = JSON.parse(fixture('desktop-two-slot-reader.json'));
    json.blockdevices[1].children[0].mountpoints = ['/homework'];
    json.blockdevices[2].children[0].mountpoints = ['/usrlocal'];
    expect((await setup(JSON.stringify(json)).list()).map((v) => v.mount)).toEqual(['/homework', '/usrlocal']);
  });

  it('an encrypted partition is no filesystem AIM reads and its unlocked mapping is not offered; it is said once', async () => {
    const { list, log } = setup(fixture('desktop-encrypted.json'));
    expect(await list()).toEqual([]);
    await list();
    expect(log.filter((line) => line.includes('/dev/sdb1') && line.includes('encrypted'))).toHaveLength(1);
  });

  it('a label with spaces is lsblk\'s decoded text: the mount keeps the space and a card with no UUID is identified by it', async () => {
    const volumes = await listed('desktop-label-spaces.json');
    expect(volumes.map((v) => [v.id, v.label, v.mount, v.devPath])).toEqual([
      ['ABCD-1234', 'MY CARD', '/media/alice/MY CARD', '/dev/sdb1'],
      ['HOLIDAY 2026-15931539456', 'HOLIDAY 2026', '/media/alice/HOLIDAY 2026', '/dev/sdc'],
    ]);
  });

  it('a card mounted at two places is one card, at the first mount the process can read', async () => {
    expect((await listed('desktop-two-mounts.json', () => true)).map((v) => v.mount)).toEqual(['/media/bob/CARD']);
    expect((await listed('desktop-two-mounts.json', (dir) => dir !== '/media/bob/CARD')).map((v) => v.mount)).toEqual(['/media/alice/CARD']);
  });

  it('a card mounted at two places carries the other one too, so a folder of AIM under it is found (absent for a card mounted once)', async () => {
    expect((await listed('desktop-two-mounts.json', () => true)).map((v) => [v.mount, v.otherMounts])).toEqual([['/media/bob/CARD', ['/media/alice/CARD']]]);
    expect((await listed('desktop-two-mounts.json', (dir) => dir !== '/media/bob/CARD')).map((v) => [v.mount, v.otherMounts])).toEqual([['/media/alice/CARD', ['/media/bob/CARD']]]);
    expect((await listed('desktop-two-slot-reader.json')).every((v) => !('otherMounts' in v))).toBe(true);
  });

  it('a card mounted only where the process cannot read is not offered, and the log says so once', async () => {
    const { list, log } = setup(fixture('desktop-unreadable-mount.json'), () => false);
    expect(await list()).toEqual([]);
    await list();
    expect(log.filter((line) => line.includes('/media/bob/CARD') && line.includes('cannot read'))).toHaveLength(1);
  });

  it('a card present but not mounted is carried with its device node and id and an empty mount; a partition with no filesystem is not carried', async () => {
    const volumes = await listed('desktop-unmounted.json');
    expect(volumes).toEqual([
      { id: '6A4B-1F2E', devPath: '/dev/sdb1', mount: '', label: 'CARD', fstype: 'exfat', size: 31913934848, removable: true, bus: 'usb', hasMedia: true, mountable: true },
      { id: '3333-CCCC', devPath: '/dev/sdc1', mount: '/media/alice/MOUNTED', label: 'MOUNTED', fstype: 'vfat', size: 536870912, removable: true, bus: 'usb', hasMedia: true },
    ]);
  });

  it('a real machine\'s answer with no removable disk (captured) offers nothing and does not throw', async () => {
    expect(await listed('desktop-captured-vm-disks.json')).toEqual([]);
  });

  it('takes any file system the desktop mounted, not only the ones the block source mounts', async () => {
    const json = JSON.parse(fixture('desktop-two-slot-reader.json'));
    json.blockdevices[1].children[0].fstype = 'ext4';
    expect((await setup(JSON.stringify(json)).list())[0]?.fstype).toBe('ext4');
  });

  it('a node whose mount is not an absolute path is not a mount', async () => {
    const json = JSON.parse(fixture('desktop-two-slot-reader.json'));
    json.blockdevices[1].children[0].mountpoints = ['[SOMETHING]'];
    expect((await setup(JSON.stringify(json)).list()).map((v) => v.devPath)).toEqual(['/dev/sdc1']);
  });
});

describe('the Linux volume lister: the identity is the block source\'s', () => {
  const names = readdirSync(FIXTURES).filter((name) => name.endsWith('.json'));

  /** The same answer with a mount column (nothing mounted) on every node, as 2.37 and later print it: the nine older fixtures have none. */
  function withMountColumn(text: string): string {
    const walk = (nodes: Array<Record<string, unknown>>): void => {
      for (const n of nodes) {
        n.mountpoints ??= [null];
        if (Array.isArray(n.children)) walk(n.children as Array<Record<string, unknown>>);
      }
    };
    const json = JSON.parse(text) as { blockdevices: Array<Record<string, unknown>> };
    walk(json.blockdevices);
    return JSON.stringify(json);
  }

  it('every fixture is named in the table of where it comes from, captured or written', () => {
    expect(names.filter((name) => name.startsWith('desktop-') && ORIGIN[name] === undefined)).toEqual([]);
    expect(Object.keys(ORIGIN).filter((name) => !names.includes(name))).toEqual([]);
  });

  /** The same answer with no node mounted: what the block source is given, which skips a disk that backs a mount outside its own folder. */
  function nothingMounted(text: string): string {
    const walk = (nodes: Array<Record<string, unknown>>): void => {
      for (const n of nodes) {
        n.mountpoints = [null];
        if (Array.isArray(n.children)) walk(n.children as Array<Record<string, unknown>>);
      }
    };
    const json = JSON.parse(text) as { blockdevices: Array<Record<string, unknown>> };
    walk(json.blockdevices);
    return JSON.stringify(json);
  }

  /** What `BlockSource.poll` (the real source, its own parsing and its blkid merge) reports of the answer, with blkid answering nothing: device node to id. */
  async function blockIds(text: string): Promise<Map<string, string>> {
    const run: Runner = async (cmd) => {
      if (cmd === 'lsblk') return { stdout: text, stderr: '', code: 0 };
      return { stdout: '', stderr: '', code: 2 };
    };
    const devices = await new BlockSource({ run, mountRoot: '/media/aim' }).poll();
    return new Map(devices.map((d) => [d.devPath ?? '', d.id]));
  }

  it.each(names)('%s: each card the lister gives has the id BlockSource.poll gives the same node (blkid answering nothing)', async (name) => {
    const text = withMountColumn(fixture(name));
    const mine = await setup(text).list();
    const blocks = await blockIds(nothingMounted(text));
    for (const volume of mine) expect(volume.id, `${name} ${volume.devPath}`).toBe(blocks.get(volume.devPath ?? ''));
  });

  it.each(names)('%s: nothing the block source would take from the lsblk text alone is left out, mounted or not', async (name) => {
    const text = withMountColumn(fixture(name));
    const mine = await setup(text).list();
    const named = parseLsblk(JSON.parse(text), { mountRoot: '/' }).filter((c) => c.fstype !== undefined && c.fstype !== 'crypto_LUKS');
    const onSystem = new Set(['desktop-system-disks.json', 'desktop-pi-system-sd.json']);
    if (!onSystem.has(name)) expect(mine.map((v) => v.devPath)).toEqual(named.map((c) => c.devPath));
  });

  it('the pin goes through the real path: a change in the id the block source forms would fail it (the id of a card with a uuid is not its size form)', async () => {
    const blocks = await blockIds(nothingMounted(withMountColumn(fixture('card-reader.json'))));
    expect([...blocks.values()]).toEqual(['6A4B-1F2E']);
  });

  it('the block source\'s id of a card with neither UUID nor label is the size form, and so is ours', async () => {
    const volumes = await setup(withMountColumn(fixture('unpartitioned-card.json'))).list();
    expect(volumes.map((v) => v.id)).toEqual(['nolabel-31914983424']);
  });
});

describe('the Linux volume lister: a swap partition that is not in use', () => {
  it('does not make a removable disk the system\'s: only an active swap area (a [SWAP] mount point) does', async () => {
    const json = JSON.parse(fixture('desktop-two-slot-reader.json'));
    json.blockdevices[1].children.push({ name: 'sdb2', path: '/dev/sdb2', type: 'part', fstype: 'swap', label: null, uuid: 'x', size: 1, rm: true, hotplug: true, tran: 'usb', mountpoints: [null] });
    expect((await setup(JSON.stringify(json)).list()).map((v) => v.devPath)).toEqual(['/dev/sdb1', '/dev/sdc1']);
    json.blockdevices[1].children[1].mountpoints = ['[SWAP]'];
    expect((await setup(JSON.stringify(json)).list()).map((v) => v.devPath)).toEqual(['/dev/sdc1']);
  });
});

describe('the Linux volume lister: confirm and eject', () => {
  const card = (volumes: VolumeInfo[]): VolumeInfo => volumes[0]!;

  it('mounts, releases and ejects through the disk service (udisks.test.ts and volume-lister-linux.udisks.test.ts)', () => {
    const { lister } = setup(fixture('desktop-two-slot-reader.json'));
    expect([typeof lister.mount, typeof lister.release, typeof lister.eject]).toEqual(['function', 'function', 'function']);
  });

  it('says same while the node holds the same card at the same mount', async () => {
    const { list, lister } = setup(fixture('desktop-two-slot-reader.json'));
    const was = card(await list());
    expect(await lister.confirm?.(was.mount, was)).toBe('same');
  });

  it.each([
    ['another card in the slot', fixture('desktop-two-mounts.json')],
    ['the card no longer there', fixture('desktop-captured-vm-disks.json')],
    ['the card no longer mounted', fixture('desktop-unmounted.json')],
  ])('says changed for %s', async (_name, now) => {
    const was: VolumeInfo = { id: '6A4B-1F2E', devPath: '/dev/sdb1', mount: '/media/alice/SLOT1', removable: true, hasMedia: true };
    const { run } = runnerOf(now);
    const lister = linuxLister({ run, log: () => {}, readable: async () => true });
    expect(await lister.confirm?.(was.mount, was)).toBe('changed');
  });

  it('says unknown when lsblk does not answer', async () => {
    const was: VolumeInfo = { id: '6A4B-1F2E', devPath: '/dev/sdb1', mount: '/media/alice/SLOT1', removable: true, hasMedia: true };
    const { run } = runnerOf(new SysError('lsblk', [], null, '', 'lsblk timed out', 'timeout'));
    const lister = linuxLister({ run, log: () => {}, readable: async () => true });
    expect(await lister.confirm?.(was.mount, was)).toBe('unknown');
  });
});

describe('the folder check the lister uses', () => {
  it('a folder the process can list is readable, a missing one is not (the real file system)', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'aim-volumes-'));
    try {
      const readable = folderReader();
      expect(await readable(dir)).toBe(true);
      expect(await readable(path.join(dir, 'missing'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('closes the folder it opened', async () => {
    const closed: string[] = [];
    const readable = folderReader({
      opendir: async (dir) => ({
        close: async () => {
          closed.push(dir);
        },
      }),
    });
    expect(await readable('/media/alice/CARD')).toBe(true);
    expect(closed).toEqual(['/media/alice/CARD']);
  });

  it('two callers that ask for one folder while the first ask is open share its answer: one opendir, both true', async () => {
    let opens = 0;
    let finish: (() => void) | undefined;
    const readable = folderReader({
      opendir: () => {
        opens += 1;
        return new Promise((resolve) => {
          finish = () => resolve({ close: async () => {} });
        });
      },
    });
    const first = readable('/media/alice/CARD');
    const second = readable('/media/alice/CARD');
    await new Promise((resolve) => setImmediate(resolve));
    finish?.();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(opens).toBe(1);
    // Once the ask has ended a later one is a new ask.
    const later = readable('/media/alice/CARD');
    await new Promise((resolve) => setImmediate(resolve));
    finish?.();
    expect(await later).toBe(true);
    expect(opens).toBe(2);
  });

  it('a folder that does not answer within the bound is not readable, and is not asked again while the first ask is open', async () => {
    const asked: string[] = [];
    let fire: (() => void) | undefined;
    const readable = folderReader({
      opendir: (dir) => {
        asked.push(dir);
        return new Promise(() => {});
      },
      timer: (fn) => {
        fire = fn;
        return () => {};
      },
    });
    const first = readable('/media/alice/CARD');
    await new Promise((resolve) => setImmediate(resolve));
    fire?.();
    expect(await first).toBe(false);
    expect(await readable('/media/alice/CARD')).toBe(false);
    expect(asked).toEqual(['/media/alice/CARD']);
  });
});
