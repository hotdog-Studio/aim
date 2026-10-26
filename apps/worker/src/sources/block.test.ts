import { readFileSync } from 'node:fs';
import { access, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DeviceInfo } from '@aim/core/plugins';
import { LSBLK_ARGS } from '../lsblk.ts';
import type { Runner } from '../sys.ts';
import { BlockSource, mountFsType } from './block.ts';

interface Call {
  cmd: string;
  args: string[];
  allowNonZero?: boolean;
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

  it('falls back to blkid for a uuid-less candidate and merges the result', async () => {
    const { calls, runner } = recorder(fixtureText('unpartitioned-card'));
    const devs = await new BlockSource({ run: runner, mountRoot }).poll();
    expect(calls.map((c) => c.cmd)).toEqual(['lsblk', 'blkid']);
    expect(calls[1]).toEqual({
      cmd: 'blkid',
      args: ['-o', 'export', '/dev/sdf'],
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
});

describe('BlockSource.open', () => {
  const dev = (over: Partial<DeviceInfo> = {}): DeviceInfo => ({
    id: 'ABCD-1234',
    sourceKind: 'block',
    devPath: '/dev/sdb1',
    fstype: 'exfat',
    ...over,
  });

  it('mounts read-only and unmounts on close', async () => {
    const { calls, runner } = recorder('{}');
    const src = new BlockSource({ run: runner, mountRoot });
    const mp = path.join(mountRoot, 'ABCD-1234');
    const s = await src.open(dev());
    expect(calls).toEqual([
      { cmd: 'mount', args: ['-o', 'ro', '-t', 'exfat', '/dev/sdb1', mp], allowNonZero: undefined },
    ]);
    expect(s.root).toBe(mp);
    expect(s.volumeId).toBe('ABCD-1234');
    expect(await exists(mp)).toBe(true);
    await s.close();
    await s.close();
    expect(calls.slice(1)).toEqual([{ cmd: 'umount', args: ['-l', mp], allowNonZero: undefined }]);
    expect(await exists(mp)).toBe(false);
  });

  it('maps ntfs to ntfs3', async () => {
    const { calls, runner } = recorder(fixtureText('ntfs-drive'));
    const src = new BlockSource({ run: runner, mountRoot });
    await src.open(dev({ fstype: 'ntfs' }));
    expect(calls[0]!.args.slice(0, 4)).toEqual(['-o', 'ro', '-t', 'ntfs3']);
  });

  it('sanitises the id into a safe directory name', async () => {
    const { calls, runner } = recorder('{}');
    const src = new BlockSource({ run: runner, mountRoot });
    await src.open(dev({ id: 'my card/1' }));
    expect(calls[0]!.args[5]).toBe(path.join(mountRoot, 'my_card_1'));
  });

  it('throws when fstype or devPath is missing', async () => {
    const { runner } = recorder('{}');
    const src = new BlockSource({ run: runner, mountRoot });
    await expect(src.open(dev({ fstype: undefined }))).rejects.toThrow();
    await expect(src.open(dev({ devPath: undefined }))).rejects.toThrow();
  });
});

describe('BlockSource.cleanupMountRoot', () => {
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
      await new BlockSource({ run: runner, mountRoot: root }).cleanupMountRoot();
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
      await src.cleanupMountRoot((l) => lines.push(l));
      expect(lines).toHaveLength(1);
      expect(await readdir(root)).toEqual(['A']);
      await new BlockSource({ run: runner, mountRoot: path.join(root, 'nope') }).cleanupMountRoot((l) => lines.push(l));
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
});
