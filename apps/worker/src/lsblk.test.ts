import { readFileSync } from 'node:fs';
import { LSBLK_ARGS, LSBLK_ARGS_BY_COLUMN, LSBLK_TIMEOUT_MS, normalizeBool, parseBlkidExport, parseLsblk, runLsblk, volumeIdFor } from './lsblk.ts';
import type { LsblkRunner } from './lsblk.ts';

function fixture(name: string): unknown {
  const url = new URL(`../../../test/fixtures/lsblk/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8'));
}

describe('LSBLK_ARGS', () => {
  it('requests the columns the parser reads', () => {
    expect(LSBLK_ARGS).toEqual([
      '-J',
      '-b',
      '-o',
      'NAME,PATH,TYPE,FSTYPE,LABEL,UUID,SIZE,RM,HOTPLUG,TRAN,VENDOR,MODEL,MOUNTPOINTS',
    ]);
  });
});

describe('normalizeBool', () => {
  it('accepts true, 1, "1" and "true"', () => {
    for (const v of [true, 1, '1', 'true']) expect(normalizeBool(v)).toBe(true);
  });

  it('rejects everything else', () => {
    for (const v of [false, 0, '0', 'false', '', null, undefined, 'yes', {}]) {
      expect(normalizeBool(v)).toBe(false);
    }
  });
});

describe('parseLsblk', () => {
  it('finds the single partition on a card reader and skips the internal disk', () => {
    const found = parseLsblk(fixture('card-reader'));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      devPath: '/dev/sdb1',
      name: 'sdb1',
      type: 'part',
      fstype: 'exfat',
      uuid: '6A4B-1F2E',
      label: 'CARD',
      size: 31913934848,
      tran: 'usb',
      hotplug: true,
      rm: true,
    });
  });

  it('inherits vendor and model from the disk and trims their padding', () => {
    const [c] = parseLsblk(fixture('card-reader'));
    expect(c?.vendor).toBe('Generic');
    expect(c?.model).toBe('STORAGE DEVICE');
  });

  it('returns an unpartitioned disk that carries a filesystem', () => {
    const found = parseLsblk(fixture('camera-msc'));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      devPath: '/dev/sdc',
      type: 'disk',
      fstype: 'vfat',
      uuid: '2C9D-7E41',
    });
  });

  it('returns nothing when only internal disks exist', () => {
    expect(parseLsblk(fixture('internal-only'))).toEqual([]);
  });

  it('keeps a removable but non-hotplug stick', () => {
    const found = parseLsblk(fixture('usb-stick'));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ devPath: '/dev/sdd1', rm: true, hotplug: false });
  });

  it('normalises "1"/"0" flags and inherits them into children without tran', () => {
    const found = parseLsblk(fixture('bool-as-string'));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ devPath: '/dev/sdg1', hotplug: true, rm: true });
    expect(found[0]?.tran).toBeUndefined();
  });

  it('reads label and uuid of an NTFS drive and converts a string size to a number', () => {
    const [c] = parseLsblk(fixture('ntfs-drive'));
    expect(c).toMatchObject({ fstype: 'ntfs', label: 'Backup', uuid: '4A5B6C7D8E9F0A1B' });
    expect(c?.size).toBe(1000203837440);
  });

  it('treats an unpartitioned card without uuid or label as having them absent', () => {
    const [c] = parseLsblk(fixture('unpartitioned-card'));
    expect(c).toMatchObject({ devPath: '/dev/sdf', fstype: 'vfat', size: 31914983424 });
    expect(c?.uuid).toBeUndefined();
    expect(c?.label).toBeUndefined();
  });

  it('ignores loop devices by default and keeps them with allowLoop', () => {
    expect(parseLsblk(fixture('loop-device'))).toEqual([]);
    const found = parseLsblk(fixture('loop-device'), { allowLoop: true });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ devPath: '/dev/loop0', type: 'loop', fstype: 'squashfs' });
  });

  it('keeps a loop lsblk cannot name a filesystem for with allowLoop, for blkid to name, and still ignores it by default', () => {
    // Without a udev database (a container without /run/udev) lsblk reports every FSTYPE as null.
    const withoutUdev = fixture('loop-device') as { blockdevices: Array<Record<string, unknown>> };
    const loop = withoutUdev.blockdevices.find((d) => d.type === 'loop')!;
    loop.fstype = null;

    expect(parseLsblk(withoutUdev)).toEqual([]);
    const found = parseLsblk(withoutUdev, { allowLoop: true });
    expect(found.map((c) => [c.devPath, c.type])).toEqual([['/dev/loop0', 'loop']]);
    expect(found[0]?.fstype).toBeUndefined();
  });

  it('lets a child own value win over the parent', () => {
    const found = parseLsblk({
      blockdevices: [
        {
          name: 'sda',
          path: '/dev/sda',
          type: 'disk',
          tran: 'usb',
          rm: true,
          hotplug: true,
          vendor: 'A',
          model: 'B',
          children: [
            {
              name: 'sda1',
              path: '/dev/sda1',
              type: 'part',
              fstype: 'vfat',
              vendor: 'C',
              rm: false,
            },
          ],
        },
      ],
    });
    expect(found[0]).toMatchObject({ vendor: 'C', model: 'B', rm: false, hotplug: true });
  });

  it('treats empty strings as absent and tolerates missing fields', () => {
    const found = parseLsblk({
      blockdevices: [
        {
          name: 'sda',
          type: 'disk',
          tran: 'usb',
          fstype: 'vfat',
          label: '',
          uuid: '',
          vendor: ' ',
          model: '',
        },
      ],
    });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ devPath: '/dev/sda', size: 0 });
    expect(found[0]?.label).toBeUndefined();
    expect(found[0]?.uuid).toBeUndefined();
    expect(found[0]?.vendor).toBeUndefined();
    expect(found[0]?.model).toBeUndefined();
  });

  it('throws a TypeError naming lsblk on malformed input', () => {
    for (const bad of [null, 'x', 42, [], {}, { blockdevices: 'nope' }]) {
      expect(() => parseLsblk(bad)).toThrow(TypeError);
      expect(() => parseLsblk(bad)).toThrow(/lsblk/);
    }
  });

  describe('loop partitions', () => {
    const partitionedLoop = {
      blockdevices: [
        {
          name: 'loop1',
          path: '/dev/loop1',
          type: 'loop',
          rm: true,
          hotplug: true,
          children: [
            { name: 'loop1p1', path: '/dev/loop1p1', type: 'part', fstype: 'vfat' },
            { name: 'loop1p2', path: '/dev/loop1p2', type: 'part' },
          ],
        },
      ],
    };

    it('never returns partitions under a loop device by default, even if flagged removable', () => {
      expect(parseLsblk(partitionedLoop)).toEqual([]);
    });

    it('returns the partitions under a loop with allowLoop, unnamed ones too for blkid, but not the loop holding them', () => {
      const found = parseLsblk(partitionedLoop, { allowLoop: true });
      expect(found.map((c) => c.devPath)).toEqual(['/dev/loop1p1', '/dev/loop1p2']);
    });
  });
});

describe('parseLsblk: disks behind own mounts', () => {
  /** A USB disk with two partitions; `mounts` are the mount points lsblk lists for each. */
  const disk = (mounts: { p1?: Array<string | null>; p2?: Array<string | null>; disk?: Array<string | null> }): unknown => ({
    blockdevices: [
      {
        name: 'sda', path: '/dev/sda', type: 'disk', fstype: null, size: 1000, rm: false, hotplug: true, tran: 'usb',
        mountpoints: mounts.disk ?? [null],
        children: [
          { name: 'sda1', path: '/dev/sda1', type: 'part', fstype: 'vfat', uuid: 'AAAA-0001', size: 500, mountpoints: mounts.p1 ?? [null] },
          { name: 'sda2', path: '/dev/sda2', type: 'part', fstype: 'ext4', uuid: 'u2', size: 500, mountpoints: mounts.p2 ?? [null] },
        ],
      },
    ],
  });

  it('keeps a disk nothing is mounted from, whether lsblk lists [null], [] or nothing', () => {
    expect(parseLsblk(disk({})).map((c) => c.devPath)).toEqual(['/dev/sda1', '/dev/sda2']);
    expect(parseLsblk(disk({ p1: [], p2: [] })).map((c) => c.devPath)).toEqual(['/dev/sda1', '/dev/sda2']);
    expect(parseLsblk(fixture('card-reader')).map((c) => c.devPath)).toEqual(['/dev/sdb1']);
  });

  it('skips every partition of a disk when one partition backs a mount of the worker, and says which mount', () => {
    const own: Array<[string, string]> = [];
    const found = parseLsblk(disk({ p2: ['/import'] }), { onOwn: (devPath, mountpoint) => own.push([devPath, mountpoint]) });
    expect(found).toEqual([]);
    expect(own).toEqual([
      ['/dev/sda1', '/import'],
      ['/dev/sda2', '/import'],
    ]);
  });

  it('skips a disk that is mounted whole, and one whose partition has a second (bind) mount', () => {
    expect(parseLsblk(disk({ disk: ['/config'] }))).toEqual([]);
    expect(parseLsblk(disk({ p1: ['/media/aim/x', '/config'] }), { mountRoot: '/media/aim' })).toEqual([]);
  });

  it('does not count the card mounts of the worker under the mount root, so an open card stays a card', () => {
    const found = parseLsblk(disk({ p1: ['/media/aim/AAAA-0001'] }), { mountRoot: '/media/aim' });
    expect(found.map((c) => c.devPath)).toEqual(['/dev/sda1', '/dev/sda2']);
    // a sibling directory that merely starts with the same letters is not under the root
    expect(parseLsblk(disk({ p1: ['/media/aim-backup'] }), { mountRoot: '/media/aim' })).toEqual([]);
    expect(parseLsblk(disk({ p1: ['/media/aim'] }), { mountRoot: '/media/aim' }).length).toBe(2);
  });

  it('tells onNoMounts, and skips nothing, when lsblk lists no mount points anywhere (util-linux before 2.37)', () => {
    let told = 0;
    const found = parseLsblk(fixture('card-reader'), { onNoMounts: () => told++ });
    expect(found.map((c) => c.devPath)).toEqual(['/dev/sdb1']);
    expect(told).toBe(1);
  });

  it('does not tell onNoMounts when the column is there (even all null), or when there is no device at all', () => {
    let told = 0;
    parseLsblk(disk({}), { onNoMounts: () => told++ });
    parseLsblk({ blockdevices: [] }, { onNoMounts: () => told++ });
    expect(told).toBe(0);
  });

  it('reads the older singular mountpoint column too', () => {
    const json = disk({}) as { blockdevices: Array<{ children: Array<Record<string, unknown>> }> };
    json.blockdevices[0]!.children[0] = { ...json.blockdevices[0]!.children[0]!, mountpoints: undefined, mountpoint: '/boot' };
    expect(parseLsblk(json)).toEqual([]);
  });

  it('skips the partitions of a loop image too when one is mounted, and ignores a disk that was never a candidate', () => {
    const own: string[] = [];
    const loop = {
      blockdevices: [
        { name: 'loop3', path: '/dev/loop3', type: 'loop', fstype: null, size: 9, mountpoints: [null], children: [
          { name: 'loop3p1', path: '/dev/loop3p1', type: 'part', fstype: 'vfat', size: 4, mountpoints: ['/mnt/x'] },
        ] },
        { name: 'nvme0n1', path: '/dev/nvme0n1', type: 'disk', fstype: null, size: 9, rm: false, hotplug: false, tran: 'nvme', mountpoints: ['/'] },
      ],
    };
    expect(parseLsblk(loop, { allowLoop: true, onOwn: (d) => own.push(d) })).toEqual([]);
    expect(own).toEqual(['/dev/loop3p1']);
  });
});

describe('volumeIdFor', () => {
  const base = {
    devPath: '/dev/sdf',
    name: 'sdf',
    type: 'disk',
    size: 31914983424,
    hotplug: true,
    rm: true,
  };

  it('prefers the filesystem uuid', () => {
    expect(volumeIdFor({ ...base, uuid: '6A4B-1F2E', label: 'CARD' })).toBe('6A4B-1F2E');
  });

  it('falls back to label and size', () => {
    expect(volumeIdFor({ ...base, label: 'CARD' })).toBe('CARD-31914983424');
  });

  it('uses nolabel when neither uuid nor label exist', () => {
    const [c] = parseLsblk(fixture('unpartitioned-card'));
    expect(volumeIdFor(c!)).toBe('nolabel-31914983424');
  });
});

describe('parseBlkidExport', () => {
  it('maps TYPE, UUID and LABEL', () => {
    expect(parseBlkidExport('TYPE=vfat\nUUID=1234-ABCD\nLABEL=X\n')).toEqual({
      fstype: 'vfat',
      uuid: '1234-ABCD',
      label: 'X',
    });
  });

  it('keeps the backslash blkid writes before a space in a LABEL (undecoded: the fallback volume id depends on it)', () => {
    const out = String.raw`LABEL=MY\ CARD` + '\nUUID=1234-ABCD\nVERSION=FAT32\nTYPE=vfat\nUSAGE=filesystem\n';
    expect(parseBlkidExport(out)).toEqual({ fstype: 'vfat', uuid: '1234-ABCD', label: String.raw`MY\ CARD` });
  });

  it('ignores other keys, blank lines and CRLF, and unquotes values', () => {
    const out = 'DEVNAME=/dev/sdb1\r\n\r\nLABEL="My Card"\r\nTYPE=exfat\r\nPARTUUID=abc\r\n';
    expect(parseBlkidExport(out)).toEqual({ fstype: 'exfat', label: 'My Card' });
  });

  it('returns an empty object for empty output', () => {
    expect(parseBlkidExport('')).toEqual({});
  });
});

describe('parseLsblk: the built-in card slot', () => {
  const slot = (fstype: string | null, name = 'mmcblk0p1'): unknown => ({
    blockdevices: [
      {
        name: 'mmcblk0', path: '/dev/mmcblk0', type: 'disk', fstype: null, size: 1000, rm: false, hotplug: false, tran: null, mountpoints: [null],
        children: [{ name, path: `/dev/${name}`, type: 'part', fstype, uuid: 'AAAA-0001', size: 900, mountpoints: [null] }],
      },
    ],
  });

  it('leaves a card of a slot that says it is not removable out, as before, unless the slot option is given', () => {
    expect(parseLsblk(slot('exfat'))).toEqual([]);
    expect(parseLsblk(slot('exfat'), { builtInSlots: false })).toEqual([]);
  });

  it.each(['vfat', 'exfat'])('counts a %s partition of an mmcblk node as removable with the slot option', (fstype) => {
    expect(parseLsblk(slot(fstype), { builtInSlots: true }).map((c) => c.devPath)).toEqual(['/dev/mmcblk0p1']);
  });

  it.each(['ext4', 'ntfs', null])('does not count a %s partition of an mmcblk node', (fstype) => {
    expect(parseLsblk(slot(fstype), { builtInSlots: true })).toEqual([]);
  });

  it('does not count a vfat partition of a node that is no mmcblk, whatever its flags', () => {
    expect(parseLsblk(slot('vfat', 'nvme0n1p1'), { builtInSlots: true })).toEqual([]);
  });

  it('counts a whole card formatted without a partition table, the shape the candidate rule already takes', () => {
    const whole = { blockdevices: [{ name: 'mmcblk0', path: '/dev/mmcblk0', type: 'disk', fstype: 'vfat', uuid: 'BBBB-0002', size: 1000, rm: false, hotplug: false, tran: null }] };
    expect(parseLsblk(whole, { builtInSlots: true }).map((c) => c.devPath)).toEqual(['/dev/mmcblk0']);
    expect(parseLsblk(whole)).toEqual([]);
  });
});

describe('runLsblk', () => {
  const unknown = (column: string): Error => new Error(`lsblk: unknown column: ${column}`);

  /** A runner that answers each call with the next of `answers` (the last repeats): a text, or an error to throw. */
  function runnerOf(...answers: Array<string | Error>): { run: LsblkRunner; calls: Array<{ cmd: string; args: string[]; opts: { timeoutMs: number; env: Record<string, string> } }> } {
    const calls: Array<{ cmd: string; args: string[]; opts: { timeoutMs: number; env: Record<string, string> } }> = [];
    const run: LsblkRunner = async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      const answer = answers[Math.min(calls.length, answers.length) - 1]!;
      if (answer instanceof Error) throw answer;
      return { stdout: answer };
    };
    return { run, calls };
  }

  it('runs lsblk alone with the columns of the given mount column, in the C locale and bounded, and answers its output and the column', async () => {
    const { run, calls } = runnerOf('{"blockdevices":[]}');
    expect(await runLsblk(run, 'plural')).toEqual({ stdout: '{"blockdevices":[]}', column: 'plural' });
    expect(calls).toEqual([{ cmd: 'lsblk', args: LSBLK_ARGS, opts: { timeoutMs: LSBLK_TIMEOUT_MS, env: { LC_ALL: 'C' } } }]);
    expect(LSBLK_TIMEOUT_MS).toBe(5000);
  });

  it('asks again with the next mount column on "unknown column" and answers the column it settled on', async () => {
    const one = runnerOf(unknown('MOUNTPOINTS'), 'one');
    expect(await runLsblk(one.run, 'plural')).toEqual({ stdout: 'one', column: 'singular' });
    expect(one.calls.map((c) => c.args)).toEqual([LSBLK_ARGS, LSBLK_ARGS_BY_COLUMN.singular]);
    const none = runnerOf(unknown('MOUNTPOINTS'), unknown('MOUNTPOINT'), 'none');
    expect(await runLsblk(none.run, 'plural')).toEqual({ stdout: 'none', column: 'none' });
    expect(none.calls.map((c) => c.args)).toEqual([LSBLK_ARGS, LSBLK_ARGS_BY_COLUMN.singular, LSBLK_ARGS_BY_COLUMN.none]);
  });

  it('starts at the column it is given, so a caller that remembers one does not ask the others again', async () => {
    const { run, calls } = runnerOf('x');
    expect(await runLsblk(run, 'singular')).toEqual({ stdout: 'x', column: 'singular' });
    expect(calls.map((c) => c.args)).toEqual([LSBLK_ARGS_BY_COLUMN.singular]);
  });

  it('answers a downgraded column only from a call that succeeded: when the call after the downgrade fails too, nothing is answered, so a caller that keeps the column keeps the one it had', async () => {
    const failing = runnerOf(unknown('MOUNTPOINTS'), new Error('lsblk: failed to read sysfs'));
    await expect(runLsblk(failing.run, 'plural')).rejects.toThrow(/failed to read sysfs/);
    expect(failing.calls.map((c) => c.args)).toEqual([LSBLK_ARGS, LSBLK_ARGS_BY_COLUMN.singular]);
    // The same caller asks again from the column it kept, and a lsblk that answers now settles it.
    const again = runnerOf(unknown('MOUNTPOINTS'), 'ok');
    expect(await runLsblk(again.run, 'plural')).toEqual({ stdout: 'ok', column: 'singular' });
  });

  it('throws any other failure as it is, and an unknown column when there is no column left', async () => {
    await expect(runLsblk(runnerOf(new Error('lsblk: failed to read sysfs')).run, 'plural')).rejects.toThrow(/failed to read sysfs/);
    await expect(runLsblk(runnerOf(unknown('MOUNTPOINT')).run, 'none')).rejects.toThrow(/unknown column/);
  });
});
