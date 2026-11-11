import { readFileSync } from 'node:fs';
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { migrateDb, openDb } from '@aim/core/db';
import type { DeviceInfo } from '@aim/core/plugins';
import { defaultSettings } from '@aim/core/settings';
import { Bus } from '../bus.ts';
import { DeviceManager } from '../devices.ts';
import { LSBLK_ARGS } from '../lsblk.ts';
import type { Runner } from '../sys.ts';
import { BlockSource, mountFsType } from './block.ts';

interface Call {
  cmd: string;
  args: string[];
  allowNonZero?: boolean;
}

/** Every call with the timeout it was given. */
interface TimedCall {
  cmd: string;
  timeoutMs?: number;
}

function fixtureText(name: string): string {
  const url = new URL(`../../../../test/fixtures/lsblk/${name}.json`, import.meta.url);
  return readFileSync(url, 'utf8');
}

function recorder(lsblkText: string, blkid = 'TYPE=vfat\nUUID=1234-ABCD\n') {
  const calls: Call[] = [];
  const runner: Runner = async (cmd, args, opts) => {
    calls.push({ cmd, args, allowNonZero: opts?.allowNonZero });
    if (cmd === 'lsblk') return { stdout: lsblkText, stderr: '', code: 0 };
    if (cmd === 'blkid') return { stdout: blkid, stderr: '', code: blkid ? 0 : 2 };
    return { stdout: '', stderr: '', code: 0 };
  };
  return { calls, runner };
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

let mountRoot: string;

beforeEach(async () => {
  mountRoot = await mkdtemp(path.join(tmpdir(), 'aim-mnt-'));
});

afterEach(async () => {
  await rm(mountRoot, { recursive: true, force: true });
});

/** The seam's answers: nothing holds the device; something does (EBUSY). */
const free = async (): Promise<boolean> => false;
const held = async (): Promise<boolean> => true;

describe('mountFsType', () => {
  it('maps ntfs to ntfs3 and leaves others', () => {
    expect(mountFsType('ntfs')).toBe('ntfs3');
    expect(mountFsType('exfat')).toBe('exfat');
    expect(mountFsType('vfat')).toBe('vfat');
  });
});

describe('BlockSource.poll', () => {
  it('runs lsblk with LSBLK_ARGS and skips blkid when lsblk is complete', async () => {
    const { calls, runner } = recorder(fixtureText('card-reader'));
    const devs = await new BlockSource({ run: runner, mountRoot }).poll();
    expect(calls).toEqual([{ cmd: 'lsblk', args: LSBLK_ARGS, allowNonZero: undefined }]);
    expect(devs).toHaveLength(1);
    expect(devs[0]).toMatchObject({ sourceKind: 'block', devPath: '/dev/sdb1', fstype: 'exfat' });
    expect(devs[0]!.uuid).toBeTruthy();
    expect(devs[0]!.id).toBe(devs[0]!.uuid);
  });

  it('lists a loop device only when the source is told to allow them (AIM_ALLOW_LOOP)', async () => {
    const { runner } = recorder(fixtureText('loop-device'));
    expect(await new BlockSource({ run: runner, mountRoot }).poll()).toEqual([]);
    const devs = await new BlockSource({ run: runner, mountRoot, allowLoop: true }).poll();
    expect(devs).toHaveLength(1);
    expect(devs[0]).toMatchObject({ sourceKind: 'block' });
    expect(devs[0]!.devPath?.startsWith('/dev/loop')).toBe(true);
  });

  it('falls back to blkid for a uuid-less candidate and merges the result', async () => {
    const { calls, runner } = recorder(fixtureText('unpartitioned-card'));
    const devs = await new BlockSource({ run: runner, mountRoot }).poll();
    expect(calls.map((c) => c.cmd)).toEqual(['lsblk', 'blkid']);
    expect(calls[1]).toEqual({
      cmd: 'blkid',
      args: ['-p', '-o', 'export', '/dev/sdf'],
      allowNonZero: true,
    });
    expect(devs).toHaveLength(1);
    expect(devs[0]).toMatchObject({
      id: '1234-ABCD',
      devPath: '/dev/sdf',
      fstype: 'vfat',
      uuid: '1234-ABCD',
      size: 31914983424,
    });
  });

  it('reads real `blkid -p -o export` output: the extra VERSION/USAGE keys are ignored, a LABEL with a space keeps blkid escape', async () => {
    // What blkid 2.38 prints for a FAT32 card named "MY CARD": a space is written with a backslash in the export format.
    const real = ['DEVNAME=/dev/sdf', String.raw`LABEL=MY\ CARD`, 'UUID=1234-ABCD', 'VERSION=FAT32', 'BLOCK_SIZE=512', 'TYPE=vfat', 'USAGE=filesystem', ''].join('\n');
    const lsblkText = fixtureText('unpartitioned-card').replace(/"label": "[^"]*"/, '"label": null');
    const { runner } = recorder(lsblkText, real);
    const [dev] = await new BlockSource({ run: runner, mountRoot }).poll();
    expect(dev).toMatchObject({ id: '1234-ABCD', fstype: 'vfat', uuid: '1234-ABCD', label: String.raw`MY\ CARD` });
  });

  it('drops a candidate when blkid -p exits 2 with nothing on a device that has no filesystem', async () => {
    const noFilesystem = JSON.stringify({
      blockdevices: [{ name: 'sdz', path: '/dev/sdz', type: 'disk', fstype: null, label: null, uuid: null, size: 1000, rm: true, hotplug: true, tran: 'usb', mountpoints: [null] }],
    });
    const runner: Runner = async (cmd) => (cmd === 'lsblk' ? { stdout: noFilesystem, stderr: '', code: 0 } : { stdout: '', stderr: '', code: 2 });
    expect(await new BlockSource({ run: runner, mountRoot }).poll()).toEqual([]);
  });

  it('keeps the label-size id when blkid finds nothing but lsblk gave a fstype', async () => {
    const { runner } = recorder(fixtureText('unpartitioned-card'), '');
    const devs = await new BlockSource({ run: runner, mountRoot }).poll();
    expect(devs).toHaveLength(1);
    expect(devs[0]!.id).toBe('nolabel-31914983424');
  });

  it('drops candidates still lacking a filesystem type after blkid', async () => {
    const json = JSON.stringify({
      blockdevices: [
        {
          name: 'sdz1',
          path: '/dev/sdz1',
          type: 'part',
          fstype: null,
          label: null,
          uuid: null,
          size: 1000,
          rm: true,
          hotplug: true,
          tran: 'usb',
        },
      ],
    });
    const { calls, runner } = recorder(json, '');
    const devs = await new BlockSource({ run: runner, mountRoot }).poll();
    expect(devs).toEqual([]);
    expect(calls.map((c) => c.cmd)).toEqual(['lsblk', 'blkid']);
  });

  /** Two blkid candidates (/dev/sdf1, /dev/sdg1); blkid fails for /dev/sdf1 while `failing` holds. */
  function twoBlankCards() {
    const blank = (name: string) => ({
      name,
      path: `/dev/${name}`,
      type: 'part',
      fstype: null,
      label: null,
      uuid: null,
      size: 1000,
      rm: true,
      hotplug: true,
      tran: 'usb',
      mountpoints: [null],
    });
    const state = { failing: true };
    const runner: Runner = async (cmd, args) => {
      if (cmd === 'lsblk') return { stdout: JSON.stringify({ blockdevices: [blank('sdf1'), blank('sdg1')] }), stderr: '', code: 0 };
      if (args.at(-1) === '/dev/sdf1' && state.failing) throw new Error('blkid -o export /dev/sdf1 timed out after 10000ms');
      const uuid = args.at(-1) === '/dev/sdf1' ? 'AAAA-0001' : 'BBBB-0002';
      return { stdout: `TYPE=vfat\nUUID=${uuid}\n`, stderr: '', code: 0 };
    };
    return { state, runner };
  }

  it('skips a candidate whose blkid fails with one warn line, and lists the others', async () => {
    const { runner } = twoBlankCards();
    const lines: string[] = [];
    const src = new BlockSource({ run: runner, mountRoot, log: (l) => lines.push(l) });
    expect((await src.poll()).map((d) => d.id)).toEqual(['BBBB-0002']);
    expect((await src.poll()).map((d) => d.id)).toEqual(['BBBB-0002']);
    // Once per failing streak, not on every poll.
    expect(lines).toEqual(['blkid failed for /dev/sdf1 (skipped): blkid -o export /dev/sdf1 timed out after 10000ms']);
  });

  it('keeps what an earlier poll reported for a card whose blkid now fails, so it does not read as pulled', async () => {
    const { state, runner } = twoBlankCards();
    state.failing = false;
    const lines: string[] = [];
    const src = new BlockSource({ run: runner, mountRoot, log: (l) => lines.push(l) });
    const before = await src.poll();
    state.failing = true;
    expect(await src.poll()).toEqual(before);
    expect(lines).toEqual([expect.stringMatching(/^blkid failed for \/dev\/sdf1 \(kept as AAAA-0001\): /)]);
    state.failing = false;
    await src.poll();
    state.failing = true;
    await src.poll();
    // A new failing streak is logged again.
    expect(lines).toHaveLength(2);
  });

  /** One USB disk, its partition `mounts` as lsblk lists them. */
  const mountedDisk = (mounts: Array<string | null>): string =>
    JSON.stringify({
      blockdevices: [
        {
          name: 'sda', path: '/dev/sda', type: 'disk', fstype: null, size: 1000, rm: false, hotplug: true, tran: 'usb',
          children: [{ name: 'sda1', path: '/dev/sda1', type: 'part', fstype: 'vfat', uuid: 'AAAA-0001', size: 500, mountpoints: mounts }],
        },
      ],
    });

  it('skips the disk behind one of the worker mounts and logs one line per device for the whole run (D4)', async () => {
    const { runner } = recorder(mountedDisk(['/import']));
    const lines: string[] = [];
    const src = new BlockSource({ run: runner, mountRoot, log: (l) => lines.push(l) });
    expect(await src.poll()).toEqual([]);
    expect(await src.poll()).toEqual([]);
    expect(await src.poll()).toEqual([]);
    expect(lines).toEqual(['skipping /dev/sda1: it is on a disk behind /import, a mount of the worker itself (not a card)']);
  });

  it('fails safe when lsblk lists no mount points at all: every card stays a card, and one line says why (util-linux before 2.37)', async () => {
    const { runner } = recorder(fixtureText('card-reader'));
    const lines: string[] = [];
    const src = new BlockSource({ run: runner, mountRoot, log: (l) => lines.push(l) });
    expect((await src.poll()).map((d) => d.devPath)).toEqual(['/dev/sdb1']);
    expect((await src.poll()).map((d) => d.devPath)).toEqual(['/dev/sdb1']);
    expect(lines).toEqual([expect.stringMatching(/^lsblk lists no mount points \(util-linux older than 2\.37\?\)/)]);
  });

  /** An lsblk that knows only the columns in `known`; a column it does not know is "unknown column", as util-linux says it. */
  function oldLsblk(known: string, output: string) {
    const calls: Array<{ args: string[]; env?: Record<string, string | undefined> }> = [];
    const runner: Runner = async (cmd, args, opts) => {
      if (cmd !== 'lsblk') return { stdout: '', stderr: '', code: 0 };
      calls.push({ args, env: opts?.env });
      const columns = args.at(-1)!.split(',');
      const unknown = columns.find((c) => c.startsWith('MOUNTPOINT') && c !== known);
      if (unknown !== undefined) throw new Error(`lsblk -J -b -o ...: lsblk: unknown column: ${unknown}`);
      return { stdout: output, stderr: '', code: 0 };
    };
    return { calls, runner };
  }

  it('asks lsblk for the singular MOUNTPOINT when it does not know MOUNTPOINTS, and keeps the own-disk skip (util-linux 2.34)', async () => {
    const { calls, runner } = oldLsblk('MOUNTPOINT', mountedDisk(['/import']).replace('"mountpoints"', '"mountpoint"').replace('["/import"]', '"/import"'));
    const lines: string[] = [];
    const src = new BlockSource({ run: runner, mountRoot, log: (l) => lines.push(l) });
    expect(await src.poll()).toEqual([]);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.args).toEqual(LSBLK_ARGS.map((a) => a.replace('MOUNTPOINTS', 'MOUNTPOINT')));
    // Once it is known, later polls ask for the singular column at once.
    await src.poll();
    expect(calls).toHaveLength(3);
    expect(calls[2]!.args).toEqual(calls[1]!.args);
    expect(lines).toEqual(['skipping /dev/sda1: it is on a disk behind /import, a mount of the worker itself (not a card)']);
  });

  it('asks without any mount column when lsblk knows neither, and fails safe with one line', async () => {
    const { calls, runner } = oldLsblk('none', fixtureText('card-reader'));
    const lines: string[] = [];
    const src = new BlockSource({ run: runner, mountRoot, log: (l) => lines.push(l) });
    expect((await src.poll()).map((d) => d.devPath)).toEqual(['/dev/sdb1']);
    expect(calls.map((c) => c.args.at(-1)!.split(',').filter((col) => col.startsWith('MOUNT')))).toEqual([['MOUNTPOINTS'], ['MOUNTPOINT'], []]);
    expect(calls[2]!.args).toEqual(LSBLK_ARGS.map((a) => a.replace(',MOUNTPOINTS', '')));
    // Once it is known the columns are missing, later polls ask without them at once.
    await src.poll();
    expect(calls).toHaveLength(4);
    expect(calls[3]!.args).toEqual(calls[2]!.args);
    expect(lines).toEqual([expect.stringMatching(/^lsblk lists no mount points/)]);
  });

  it('runs lsblk in the C locale, so "unknown column" is the words the fallback looks for', async () => {
    const { calls, runner } = oldLsblk('none', fixtureText('card-reader'));
    await new BlockSource({ run: runner, mountRoot, log: () => {} }).poll();
    expect(calls).toHaveLength(3);
    for (const call of calls) expect(call.env).toEqual({ LC_ALL: 'C' });
  });

  it('does not hide another lsblk failure behind the fallback', async () => {
    const runner: Runner = async () => {
      throw new Error('lsblk timed out after 5000ms');
    };
    await expect(new BlockSource({ run: runner, mountRoot }).poll()).rejects.toThrow('timed out');
  });

  it('keeps a card the worker itself mounted under its mount root, and logs nothing', async () => {
    const { runner } = recorder(mountedDisk([`${mountRoot}/AAAA-0001`]));
    const lines: string[] = [];
    const src = new BlockSource({ run: runner, mountRoot, log: (l) => lines.push(l) });
    expect((await src.poll()).map((d) => d.id)).toEqual(['AAAA-0001']);
    expect(lines).toEqual([]);
  });

  it('bounds lsblk and blkid by a few seconds', async () => {
    const calls: TimedCall[] = [];
    const runner: Runner = async (cmd, _args, opts) => {
      calls.push({ cmd, timeoutMs: opts?.timeoutMs });
      if (cmd === 'lsblk') return { stdout: fixtureText('unpartitioned-card'), stderr: '', code: 0 };
      return { stdout: 'TYPE=vfat\nUUID=1234-ABCD\n', stderr: '', code: 0 };
    };
    await new BlockSource({ run: runner, mountRoot }).poll();
    expect(calls.map((c) => c.cmd)).toEqual(['lsblk', 'blkid']);
    for (const c of calls) {
      expect(c.timeoutMs).toBeGreaterThanOrEqual(2_000);
      expect(c.timeoutMs).toBeLessThanOrEqual(15_000);
    }
  });
});

describe('BlockSource.open', () => {
  const dev = (over: Partial<DeviceInfo> = {}): DeviceInfo => ({
    id: 'ABCD-1234',
    sourceKind: 'block', sourceInstance: 'block',
    devPath: '/dev/sdb1',
    fstype: 'exfat',
    ...over,
  });

  it('mounts read-only and unmounts on close', async () => {
    const { calls, runner } = recorder('{}');
    const src = new BlockSource({ run: runner, mountRoot, deviceHeld: free });
    const mp = path.join(mountRoot, 'ABCD-1234');
    const s = await src.open(dev());
    // The partition goes read-only first (D3): `mount -o ro` alone still replays a dirty journal.
    expect(calls).toEqual([
      { cmd: 'blockdev', args: ['--setro', '/dev/sdb1'], allowNonZero: undefined },
      { cmd: 'mount', args: ['-o', 'ro', '-t', 'exfat', '/dev/sdb1', mp], allowNonZero: undefined },
    ]);
    expect(s.root).toBe(mp);
    expect(s.volumeId).toBe('ABCD-1234');
    expect(await exists(mp)).toBe(true);
    await s.close();
    await s.close();
    expect(calls.slice(2)).toEqual([{ cmd: 'umount', args: ['-l', mp], allowNonZero: undefined }]);
    expect(await exists(mp)).toBe(false);
  });

  it('maps ntfs to ntfs3', async () => {
    const { calls, runner } = recorder(fixtureText('ntfs-drive'));
    const src = new BlockSource({ run: runner, mountRoot, deviceHeld: free });
    await src.open(dev({ fstype: 'ntfs' }));
    expect(calls[1]!.args.slice(0, 4)).toEqual(['-o', 'ro', '-t', 'ntfs3']);
  });

  it('mounts an HFS+ volume read-only as hfsplus (a Mac-formatted recorder drive)', async () => {
    const { calls, runner } = recorder('{}');
    const src = new BlockSource({ run: runner, mountRoot, deviceHeld: free });
    const mp = path.join(mountRoot, 'ABCD-1234');
    await src.open(dev({ fstype: 'hfsplus' }));
    expect(calls).toEqual([
      { cmd: 'blockdev', args: ['--setro', '/dev/sdb1'], allowNonZero: undefined },
      { cmd: 'mount', args: ['-o', 'ro', '-t', 'hfsplus', '/dev/sdb1', mp], allowNonZero: undefined },
    ]);
  });

  it.each([
    ['vfat', 'vfat'],
    ['exfat', 'exfat'],
    ['ntfs', 'ntfs3'],
    ['ntfs3', 'ntfs3'],
    ['hfsplus', 'hfsplus'],
    ['udf', 'udf'],
    ['iso9660', 'iso9660'],
  ])('mounts a %s card, after setro, with -t %s', async (fstype, driver) => {
    const { calls, runner } = recorder('{}');
    await new BlockSource({ run: runner, mountRoot, deviceHeld: free }).open(dev({ fstype }));
    expect(calls.map((c) => c.cmd)).toEqual(['blockdev', 'mount']);
    expect(calls[1]!.args.slice(0, 4)).toEqual(['-o', 'ro', '-t', driver]);
  });

  it.each(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'f2fs', 'LVM2_member', 'crypto_LUKS', 'zfs_member', 'minix'])(
    'refuses a %s card as "Unsupported filesystem", with no setro, no mount and no mount directory (C2-02)',
    async (fstype) => {
      const { calls, runner } = recorder('{}');
      const src = new BlockSource({ run: runner, mountRoot, deviceHeld: free });
      await expect(src.open(dev({ fstype }))).rejects.toThrow(`Unsupported filesystem ${fstype}`);
      expect(calls).toEqual([]);
      expect(await exists(path.join(mountRoot, 'ABCD-1234'))).toBe(false);
    },
  );

  it('asks whether something holds the partition before it makes it read-only (R783)', async () => {
    const order: string[] = [];
    const runner: Runner = async (cmd) => {
      order.push(cmd);
      return { stdout: '', stderr: '', code: 0 };
    };
    const src = new BlockSource({
      run: runner,
      mountRoot,
      deviceHeld: async (devPath) => {
        order.push(`held? ${devPath}`);
        return false;
      },
    });
    await src.open(dev());
    expect(order).toEqual(['held? /dev/sdb1', 'blockdev', 'mount']);
  });

  it('does not touch the read-only flag of a partition something else holds, mounts it -o ro, and says so once per device', async () => {
    const { calls, runner } = recorder('{}');
    const lines: string[] = [];
    const src = new BlockSource({ run: runner, mountRoot, deviceHeld: held, log: (l) => lines.push(l) });
    const mp = path.join(mountRoot, 'ABCD-1234');
    const first = await src.open(dev());
    await first.close();
    await src.open(dev());
    expect(calls.map((c) => c.cmd)).toEqual(['mount', 'umount', 'mount']);
    expect(calls[0]).toEqual({ cmd: 'mount', args: ['-o', 'ro', '-t', 'exfat', '/dev/sdb1', mp], allowNonZero: undefined });
    expect(lines).toEqual(["/dev/sdb1 is in use outside AIM; mounted read-only without changing the device's read-only flag"]);
  });

  it.each(['already mounted or mount point busy', 'mount point busy', '/dev/sdb1 already mounted'])(
    'says the partition is in use when a held one cannot be mounted read-only for the busy reason (%s)',
    async (why) => {
      const runner: Runner = async (cmd) => {
        if (cmd === 'mount') throw new Error(`mount -o ro -t exfat /dev/sdb1 x exited with code 32: ${why}`);
        return { stdout: '', stderr: '', code: 0 };
      };
      const src = new BlockSource({ run: runner, mountRoot, deviceHeld: held, log: () => {} });
      await expect(src.open(dev())).rejects.toThrow(
        `/dev/sdb1 is in use (outside AIM, or an earlier mount is still releasing) and cannot be mounted read-only: mount -o ro -t exfat /dev/sdb1 x exited with code 32: ${why}`,
      );
    },
  );

  it('keeps the mount error as it is for a held partition that fails for another reason', async () => {
    const runner: Runner = async (cmd) => {
      if (cmd === 'mount') throw new Error('mount -o ro -t exfat /dev/sdb1 x exited with code 32: wrong fs type, bad option, bad superblock');
      return { stdout: '', stderr: '', code: 0 };
    };
    const src = new BlockSource({ run: runner, mountRoot, deviceHeld: held, log: () => {} });
    const error = await src.open(dev()).catch((e: unknown) => e);
    expect((error as Error).message).toBe('mount -o ro -t exfat /dev/sdb1 x exited with code 32: wrong fs type, bad option, bad superblock');
  });

  it('keeps the mkdir error as it is for a held partition whose mount directory cannot be made', async () => {
    const { calls, runner } = recorder('{}');
    const blocker = path.join(mountRoot, 'a-file');
    await writeFile(blocker, 'not a directory');
    const src = new BlockSource({ run: runner, mountRoot: blocker, deviceHeld: held, log: () => {} });
    const error = await src.open(dev()).catch((e: unknown) => e);
    expect((error as Error).message).toMatch(/ENOTDIR|EEXIST|ENOENT/);
    expect((error as Error).message).not.toContain('in use');
    expect(calls).toEqual([]);
  });

  it('refuses the mount when it cannot tell whether the partition is held, and says why on the card row', async () => {
    const { calls, runner } = recorder('{}');
    const src = new BlockSource({
      run: runner,
      mountRoot,
      deviceHeld: async () => {
        throw new Error("EACCES: permission denied, open '/dev/sdb1'");
      },
    });
    await expect(src.open(dev())).rejects.toThrow(/^Cannot check whether \/dev\/sdb1 is in use, so it is not mounted: EACCES/);
    expect(calls).toEqual([]);
    expect(await exists(path.join(mountRoot, 'ABCD-1234'))).toBe(false);
  });

  it('does not mount when blockdev --setro fails, and says why on the card row', async () => {
    const calls: Call[] = [];
    const runner: Runner = async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'blockdev') throw new Error('blockdev --setro /dev/sdb1 exited with code 1: Operation not permitted');
      return { stdout: '', stderr: '', code: 0 };
    };
    const src = new BlockSource({ run: runner, mountRoot, deviceHeld: free });
    await expect(src.open(dev())).rejects.toThrow(
      /^Cannot make \/dev\/sdb1 read-only, so it is not mounted: .*Operation not permitted/,
    );
    expect(calls.map((c) => c.cmd)).toEqual(['blockdev']);
    expect(await exists(path.join(mountRoot, 'ABCD-1234'))).toBe(false);
  });

  it('refuses an APFS volume before any mount call or mount directory', async () => {
    const { calls, runner } = recorder('{}');
    const src = new BlockSource({ run: runner, mountRoot, deviceHeld: free });
    await expect(src.open(dev({ fstype: 'apfs' }))).rejects.toThrow('APFS is not supported');
    expect(calls).toEqual([]);
    expect(await exists(path.join(mountRoot, 'ABCD-1234'))).toBe(false);
  });

  it('sanitises the id into a safe directory name', async () => {
    const { calls, runner } = recorder('{}');
    const src = new BlockSource({ run: runner, mountRoot, deviceHeld: free });
    await src.open(dev({ id: 'my card/1' }));
    expect(calls[1]!.args[5]).toBe(path.join(mountRoot, 'my_card_1'));
  });

  it('throws when fstype or devPath is missing', async () => {
    const { runner } = recorder('{}');
    const src = new BlockSource({ run: runner, mountRoot, deviceHeld: free });
    await expect(src.open(dev({ fstype: undefined }))).rejects.toThrow();
    await expect(src.open(dev({ devPath: undefined }))).rejects.toThrow();
  });

  it('bounds mount and umount by tens of seconds, the forced and start-up unmounts too', async () => {
    const calls: TimedCall[] = [];
    const runner: Runner = async (cmd, _args, opts) => {
      calls.push({ cmd, timeoutMs: opts?.timeoutMs });
      return { stdout: '', stderr: '', code: 0 };
    };
    const src = new BlockSource({ run: runner, mountRoot, deviceHeld: free });
    const s = await src.open(dev());
    await s.close();
    await src.forceUnmount('ABCD-1234');
    await mkdir(path.join(mountRoot, 'left-behind'));
    await src.cleanup();
    expect(calls.map((c) => c.cmd)).toEqual(['blockdev', 'mount', 'umount', 'umount', 'umount']);
    for (const c of calls) {
      expect(c.timeoutMs).toBeGreaterThanOrEqual(10_000);
      expect(c.timeoutMs).toBeLessThanOrEqual(120_000);
    }
  });
});

describe('BlockSource.cleanup', () => {
  it('unmounts lazily and removes each leftover directory', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'aim-mnt-'));
    try {
      await mkdir(path.join(root, 'A'));
      await mkdir(path.join(root, 'B'));
      const calls: Call[] = [];
      const runner: Runner = async (cmd, args, opts) => {
        calls.push({ cmd, args, allowNonZero: opts?.allowNonZero });
        return { stdout: '', stderr: '', code: 0 };
      };
      await new BlockSource({ run: runner, mountRoot: root }).cleanup();
      expect(calls.map((c) => c.args).sort((a, b) => String(a[1]).localeCompare(String(b[1])))).toEqual([
        ['-l', path.join(root, 'A')],
        ['-l', path.join(root, 'B')],
      ]);
      expect(calls.every((c) => c.cmd === 'umount' && c.allowNonZero)).toBe(true);
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('leaves anything under the root that is not a directory alone', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'aim-mnt-'));
    try {
      await mkdir(path.join(root, 'A'));
      await writeFile(path.join(root, 'notes.txt'), 'not a mount point');
      const calls: Call[] = [];
      const runner: Runner = async (cmd, args, opts) => {
        calls.push({ cmd, args, allowNonZero: opts?.allowNonZero });
        return { stdout: '', stderr: '', code: 0 };
      };
      await new BlockSource({ run: runner, mountRoot: root }).cleanup();
      expect(calls.map((c) => c.args)).toEqual([['-l', path.join(root, 'A')]]);
      expect(await readdir(root)).toEqual(['notes.txt']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('logs a failing entry and carries on; a missing root does nothing', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'aim-mnt-'));
    try {
      await mkdir(path.join(root, 'A'));
      await mkdir(path.join(root, 'B'));
      const runner: Runner = async (_cmd, args) => {
        if (args[1]?.endsWith('A')) throw new Error('boom');
        return { stdout: '', stderr: '', code: 0 };
      };
      const lines: string[] = [];
      const src = new BlockSource({ run: runner, mountRoot: root });
      await src.cleanup((l) => lines.push(l));
      expect(lines).toHaveLength(1);
      expect(await readdir(root)).toEqual(['A']);
      await new BlockSource({ run: runner, mountRoot: path.join(root, 'nope') }).cleanup((l) => lines.push(l));
      expect(lines).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('BlockSource.forceUnmount', () => {
  it('runs umount -l with allowNonZero and swallows errors', async () => {
    const calls: Call[] = [];
    const runner: Runner = async (cmd, args, opts) => {
      calls.push({ cmd, args, allowNonZero: opts?.allowNonZero });
      throw new Error('boom');
    };
    const src = new BlockSource({ run: runner, mountRoot });
    await expect(src.forceUnmount('ABCD-1234')).resolves.toBeUndefined();
    expect(calls).toEqual([
      { cmd: 'umount', args: ['-l', path.join(mountRoot, 'ABCD-1234')], allowNonZero: true },
    ]);
  });

  it('answers the same when umount succeeds', async () => {
    const { calls, runner } = recorder('');
    await expect(new BlockSource({ run: runner, mountRoot }).forceUnmount('ABCD-1234')).resolves.toBeUndefined();
    expect(calls).toEqual([{ cmd: 'umount', args: ['-l', path.join(mountRoot, 'ABCD-1234')], allowNonZero: true }]);
  });
});

describe('an ext4 drive in the device manager', () => {
  it('reads "Unsupported filesystem ext4" as the card row, with nothing mounted and nothing made read-only (C2-02)', async () => {
    const db = openDb(':memory:');
    migrateDb(db);
    try {
      const ext4 = JSON.stringify({
        blockdevices: [
          {
            name: 'sdb', path: '/dev/sdb', type: 'disk', size: 1000, rm: true, hotplug: true, tran: 'usb',
            children: [{ name: 'sdb1', path: '/dev/sdb1', type: 'part', fstype: 'ext4', uuid: 'e4e4e4e4-0000-4000-8000-000000000001', size: 900 }],
          },
        ],
      });
      const { calls, runner } = recorder(ext4);
      const dm = new DeviceManager({
        sources: [new BlockSource({ run: runner, mountRoot })],
        db,
        bus: new Bus(),
        settings: () => defaultSettings(),
        enqueue: async () => 1,
        onDeviceRemoved: () => {},
        now: () => Date.parse('2026-01-01T00:00:00Z'),
        log: () => {},
      });
      await dm.tick();
      expect(dm.get('e4e4e4e4-0000-4000-8000-000000000001')).toMatchObject({ state: 'error', message: 'Unsupported filesystem ext4' });
      expect(calls.map((c) => c.cmd)).toEqual(['lsblk']);
    } finally {
      db.sqlite.close();
    }
  });
});

describe('a card whose blockdev --setro fails, in the device manager', () => {
  it('reads "Cannot make <dev> read-only, so it is not mounted: …" as the card row, with nothing mounted (D3)', async () => {
    const db = openDb(':memory:');
    migrateDb(db);
    try {
      const { calls, runner: base } = recorder(fixtureText('card-reader'));
      const runner: Runner = async (cmd, args, opts) => {
        if (cmd === 'blockdev') {
          calls.push({ cmd, args });
          throw new Error('blockdev --setro /dev/sdb1 exited with code 1: Operation not permitted');
        }
        return base(cmd, args, opts);
      };
      const dm = new DeviceManager({
        sources: [new BlockSource({ run: runner, mountRoot, deviceHeld: free })],
        db,
        bus: new Bus(),
        settings: () => defaultSettings(),
        enqueue: async () => 1,
        onDeviceRemoved: () => {},
        now: () => Date.parse('2026-01-01T00:00:00Z'),
        log: () => {},
      });
      await dm.tick();
      const device = dm.get('6A4B-1F2E');
      expect(device).toMatchObject({ state: 'error' });
      expect(device?.message).toMatch(/^Cannot make \/dev\/sdb1 read-only, so it is not mounted: .*Operation not permitted/);
      expect(calls.map((c) => c.cmd)).toEqual(['lsblk', 'blockdev']);
    } finally {
      db.sqlite.close();
    }
  });
});

describe('an APFS volume in the device manager', () => {
  it('reads "APFS is not supported" as the device row, with no mount attempted', async () => {
    const db = openDb(':memory:');
    migrateDb(db);
    try {
      const { calls, runner } = recorder(fixtureText('apfs-drive'));
      const dm = new DeviceManager({
        sources: [new BlockSource({ run: runner, mountRoot })],
        db,
        bus: new Bus(),
        settings: () => defaultSettings(),
        enqueue: async () => 1,
        onDeviceRemoved: () => {},
        now: () => Date.parse('2026-01-01T00:00:00Z'),
        log: () => {},
      });
      await dm.tick();
      const device = dm.get('0D5C3F4A-8B6E-4C7D-9E21-5A7B1C3D9F02');
      expect(device).toMatchObject({ state: 'error', message: 'APFS is not supported' });
      expect(calls.map((c) => c.cmd)).toEqual(['lsblk']);
    } finally {
      db.sqlite.close();
    }
  });
});
