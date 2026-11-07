import { mkdir, readdir, rmdir } from 'node:fs/promises';
import path from 'node:path';
import type { DeviceInfo, Source, SourceCapabilities } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';
import { LSBLK_ARGS, parseBlkidExport, parseLsblk, volumeIdFor } from '../lsblk.ts';
import type { BlockCandidate } from '../lsblk.ts';
import type { Runner } from '../sys.ts';
import { DirSession } from './dir-session.ts';

/** lsblk reads sysfs and the udev database: milliseconds, unless the system is wedged. */
const LSBLK_TIMEOUT_MS = 5_000;
/** blkid reads the card's superblocks, which a slow USB reader answers within seconds. */
const BLKID_TIMEOUT_MS = 10_000;
/** A mount reads the filesystem's metadata (an exFAT bitmap, an NTFS log) through that reader. */
const MOUNT_TIMEOUT_MS = 30_000;
/** `umount -l` detaches at once; a hang here is a wedged kernel or reader, not a busy card. */
const UMOUNT_TIMEOUT_MS = 30_000;

/** What `lsblk` and `blkid` (util-linux 2.38: `TYPE=apfs`) call an APFS volume. */
const APFS_FSTYPE = 'apfs';
/** The drive's message: a Mac-formatted APFS drive, which Linux has no driver for. */
const APFS_MESSAGE = 'APFS is not supported';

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

/** Mounted and unmounted by AIM, DCIM-gated, "Safe to remove" once done. */
export const BLOCK_CAPABILITIES: SourceCapabilities = { mounts: true, camera: false, cameraFolders: true, removable: true };

function deviceOf(c: BlockCandidate & { fstype: string }, instance: string): DeviceInfo {
  return {
    id: volumeIdFor(c),
    sourceKind: 'block',
    sourceInstance: instance,
    devPath: c.devPath,
    label: c.label,
    vendor: c.vendor,
    model: c.model,
    fstype: c.fstype,
    size: c.size,
    uuid: c.uuid,
  };
}

/** Removable block devices, mounted read-only under `mountRoot/<id>`. */
export class BlockSource implements Source {
  readonly kind = 'block';
  readonly instance: string;
  readonly capabilities = BLOCK_CAPABILITIES;
  private readonly run: Runner;
  private readonly mountRoot: string;
  private readonly allowLoop: boolean;
  private readonly log: (line: string) => void;
  /** What the last poll reported, by device path. */
  private reported = new Map<string, DeviceInfo>();
  /** Device paths whose blkid failed on the last poll, so a failing streak is logged once. */
  private probeFailing = new Set<string>();

  constructor(deps: { run: Runner; mountRoot: string; allowLoop?: boolean; log?: (line: string) => void; instance?: string }) {
    this.instance = deps.instance ?? this.kind;
    this.run = deps.run;
    this.mountRoot = deps.mountRoot;
    this.allowLoop = deps.allowLoop === true;
    this.log = deps.log ?? ((line) => console.warn(line));
  }

  private mountPoint(id: string): string {
    return path.join(this.mountRoot, safeName(id));
  }

  async poll(): Promise<DeviceInfo[]> {
    const { stdout } = await this.run('lsblk', LSBLK_ARGS, { timeoutMs: LSBLK_TIMEOUT_MS });
    const candidates = parseLsblk(JSON.parse(stdout), { allowLoop: this.allowLoop });
    const failing = new Set<string>();
    const probed = await Promise.all(candidates.map(async (c) => [c.devPath, await this.probe(c, failing)] as const));
    this.probeFailing = failing;
    this.reported = new Map(probed.filter((p): p is readonly [string, DeviceInfo] => p[1] !== undefined));
    return [...this.reported.values()];
  }

  /**
   * The candidate as a device, with blkid filling what lsblk left out; undefined when it has nothing
   * to mount. A candidate whose blkid fails keeps what the last poll reported for it, so a slow
   * probe never reads as a pulled card, or is skipped; a warn line says which, once per failing streak.
   */
  private async probe(c: BlockCandidate, failing: Set<string>): Promise<DeviceInfo | undefined> {
    if (c.fstype === undefined || c.uuid === undefined) {
      try {
        // blkid exits 2 when it finds nothing
        const res = await this.run('blkid', ['-o', 'export', c.devPath], { allowNonZero: true, timeoutMs: BLKID_TIMEOUT_MS });
        const found = parseBlkidExport(res.stdout);
        c.fstype ??= found.fstype;
        c.uuid ??= found.uuid;
        c.label ??= found.label;
      } catch (e) {
        failing.add(c.devPath);
        const last = this.reported.get(c.devPath);
        if (!this.probeFailing.has(c.devPath)) {
          const outcome = last === undefined ? 'skipped' : `kept as ${last.id}`;
          this.log(`blkid failed for ${c.devPath} (${outcome}): ${messageOf(e)}`);
        }
        return last;
      }
    }
    const { fstype } = c;
    return fstype === undefined ? undefined : deviceOf({ ...c, fstype }, this.instance);
  }

  async open(dev: DeviceInfo): Promise<DirSession> {
    if (dev.fstype === undefined || dev.devPath === undefined) {
      throw new Error(`device ${dev.id} has no filesystem type or device path to mount`);
    }
    // Linux has no APFS driver: say so, rather than let `mount` print its own error. The device
    // manager shows an open failure as the card's error message.
    if (dev.fstype === APFS_FSTYPE) throw new Error(APFS_MESSAGE);
    const mp = this.mountPoint(dev.id);
    await mkdir(mp, { recursive: true });
    await this.run('mount', ['-o', 'ro', '-t', mountFsType(dev.fstype), dev.devPath, mp], { timeoutMs: MOUNT_TIMEOUT_MS });
    return new DirSession(dev.id, mp, async () => {
      await this.run('umount', ['-l', mp], { timeoutMs: UMOUNT_TIMEOUT_MS });
      await removeMountDir(mp);
    });
  }

  /** Lazily unmounts and removes `mp`; an unmounted one is fine. */
  private async unmountQuietly(mp: string): Promise<void> {
    await this.run('umount', ['-l', mp], { allowNonZero: true, timeoutMs: UMOUNT_TIMEOUT_MS });
    await removeMountDir(mp);
  }

  /** Lazily unmounts a device that vanished; errors are ignored. */
  async forceUnmount(id: string): Promise<void> {
    try {
      await this.unmountQuietly(this.mountPoint(id));
    } catch {
      // best effort
    }
  }

  /**
   * Start-up clean-up: lazily unmounts and removes every directory a process that died left
   * under the mount root; anything else there is left alone. A missing root is fine; failures go
   * to `log`, never out.
   */
  async cleanup(log: (line: string) => void = () => {}): Promise<void> {
    let names: string[];
    try {
      const entries = await readdir(this.mountRoot, { withFileTypes: true });
      names = entries.filter((e) => e.isDirectory()).map((e) => e.name);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log(`cannot list ${this.mountRoot}: ${messageOf(e)}`);
      return;
    }
    await Promise.all(
      names.map(async (name) => {
        const mp = path.join(this.mountRoot, name);
        try {
          await this.unmountQuietly(mp);
        } catch (e) {
          log(`cannot clean up ${mp}: ${messageOf(e)}`);
        }
      }),
    );
  }
}
