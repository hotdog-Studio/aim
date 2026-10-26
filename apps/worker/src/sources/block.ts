import { mkdir, readdir, rmdir } from 'node:fs/promises';
import path from 'node:path';
import type { DeviceInfo, Source } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';
import { LSBLK_ARGS, parseBlkidExport, parseLsblk, volumeIdFor } from '../lsblk.ts';
import type { Runner } from '../sys.ts';
import { DirSession } from './dir-session.ts';

/** The kernel driver name for `mount -t`; the in-kernel NTFS driver is ntfs3. */
export function mountFsType(fstype: string): string {
  return fstype === 'ntfs' ? 'ntfs3' : fstype;
}

function safeName(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, '_');
}

/** Removes an empty mount directory; a missing one is fine. */
async function removeMountDir(mp: string): Promise<void> {
  try {
    await rmdir(mp);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

/** Removable block devices, mounted read-only under `mountRoot/<id>`. */
export class BlockSource implements Source {
  kind = 'block' as const;
  private readonly run: Runner;
  private readonly mountRoot: string;
  private readonly allowLoop: boolean;

  constructor(deps: { run: Runner; mountRoot: string; allowLoop?: boolean }) {
    this.run = deps.run;
    this.mountRoot = deps.mountRoot;
    this.allowLoop = deps.allowLoop === true;
  }

  private mountPoint(id: string): string {
    return path.join(this.mountRoot, safeName(id));
  }

  async poll(): Promise<DeviceInfo[]> {
    const { stdout } = await this.run('lsblk', LSBLK_ARGS);
    const candidates = parseLsblk(JSON.parse(stdout), { allowLoop: this.allowLoop });
    const devices: DeviceInfo[] = [];
    for (const c of candidates) {
      if (c.fstype === undefined || c.uuid === undefined) {
        // blkid exits 2 when it finds nothing
        const res = await this.run('blkid', ['-o', 'export', c.devPath], { allowNonZero: true });
        const found = parseBlkidExport(res.stdout);
        c.fstype ??= found.fstype;
        c.uuid ??= found.uuid;
        c.label ??= found.label;
      }
      if (c.fstype === undefined) continue; // nothing to mount
      devices.push({
        id: volumeIdFor(c),
        sourceKind: 'block',
        devPath: c.devPath,
        label: c.label,
        vendor: c.vendor,
        model: c.model,
        fstype: c.fstype,
        size: c.size,
        uuid: c.uuid,
      });
    }
    return devices;
  }

  async open(dev: DeviceInfo): Promise<DirSession> {
    if (dev.fstype === undefined || dev.devPath === undefined) {
      throw new Error(`device ${dev.id} has no filesystem type or device path to mount`);
    }
    const mp = this.mountPoint(dev.id);
    await mkdir(mp, { recursive: true });
    await this.run('mount', ['-o', 'ro', '-t', mountFsType(dev.fstype), dev.devPath, mp]);
    return new DirSession(dev.id, mp, async () => {
      await this.run('umount', ['-l', mp]);
      await removeMountDir(mp);
    });
  }

  /** Lazily unmounts a device that vanished; errors are ignored. */
  async forceUnmount(id: string): Promise<void> {
    const mp = this.mountPoint(id);
    try {
      await this.run('umount', ['-l', mp], { allowNonZero: true });
      await removeMountDir(mp);
    } catch {
      // best effort
    }
  }

  /**
   * Start-up clean-up: lazily unmounts and removes every directory a process that died left
   * under the mount root. A missing root is fine; failures go to `log`, never out.
   */
  async cleanupMountRoot(log: (line: string) => void = () => {}): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.mountRoot);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log(`cannot list ${this.mountRoot}: ${messageOf(e)}`);
      return;
    }
    await Promise.all(
      names.map(async (name) => {
        const mp = path.join(this.mountRoot, name);
        try {
          await this.run('umount', ['-l', mp], { allowNonZero: true });
          await removeMountDir(mp);
        } catch (e) {
          log(`cannot clean up ${mp}: ${messageOf(e)}`);
        }
      }),
    );
  }
}
