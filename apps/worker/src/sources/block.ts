import { mkdir, readdir, rmdir } from 'node:fs/promises';
import path from 'node:path';
import type { DeviceInfo, Source, SourceCapabilities } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';
import { LSBLK_ARGS, LSBLK_ARGS_NO_MOUNTS, LSBLK_ARGS_ONE_MOUNT, parseBlkidExport, parseLsblk, volumeIdFor } from '../lsblk.ts';
import type { BlockCandidate } from '../lsblk.ts';
import { deviceHeld as sysDeviceHeld } from '../sys.ts';
import type { Runner } from '../sys.ts';
import { DirSession } from './dir-session.ts';

/** lsblk reads sysfs and the udev database: milliseconds, unless the system is wedged. */
const LSBLK_TIMEOUT_MS = 5_000;
/** blkid reads the card's superblocks, which a slow USB reader answers within seconds. */
const BLKID_TIMEOUT_MS = 10_000;
/** A mount reads the filesystem's metadata (an exFAT bitmap, an NTFS log) through that reader. */
const MOUNT_TIMEOUT_MS = 30_000;
/** `blockdev --setro` is one ioctl on the device node. */
const SETRO_TIMEOUT_MS = 10_000;
/** `umount -l` detaches at once; a hang here is a wedged kernel or reader, not a busy card. */
const UMOUNT_TIMEOUT_MS = 30_000;

/** lsblk's mount column, as far as this lsblk knows it: the plural (util-linux 2.37+), the singular, or none. */
type MountColumn = 'plural' | 'singular' | 'none';
const LSBLK_ARGS_BY_COLUMN: Record<MountColumn, string[]> = { plural: LSBLK_ARGS, singular: LSBLK_ARGS_ONE_MOUNT, none: LSBLK_ARGS_NO_MOUNTS };
/** What to try when lsblk says "unknown column" for the current one. */
const NEXT_MOUNT_COLUMN: Partial<Record<MountColumn, MountColumn>> = { plural: 'singular', singular: 'none' };
/** lsblk's complaint about a column it lacks is matched in English, so lsblk runs in the C locale. */
const LSBLK_ENV = { LC_ALL: 'C' };

/** What `lsblk` and `blkid` (util-linux 2.38: `TYPE=apfs`) call an APFS volume. */
const APFS_FSTYPE = 'apfs';
/** The drive's message: a Mac-formatted APFS drive, which Linux has no driver for. */
const APFS_MESSAGE = 'APFS is not supported';

/**
 * The filesystems a card is mounted with (D3, spec "Cards"): FAT, exFAT, NTFS, HFS+ and the optical-disc ones. Everything else,
 * ext2/3/4, XFS, btrfs, f2fs, a LUKS or LVM member, an unknown type, is never mounted: a journaled one is replayed by the kernel,
 * a write, unless the device itself is read-only, and AIM has no business in a Linux disk. APFS is refused first, with its own message.
 */
const MOUNTABLE_FSTYPES: ReadonlySet<string> = new Set(['vfat', 'exfat', 'ntfs', 'ntfs3', 'hfsplus', 'udf', 'iso9660']);

/** Whether `mount` failed because the device or the mount point is taken: its "already mounted or mount point busy". */
function isBusyMount(e: unknown): boolean {
  const message = messageOf(e);
  return message.includes('already mounted') || message.includes('mount point busy');
}

/** The kernel driver name for `mount -t`; the in-kernel NTFS driver is ntfs3. */
export function mountFsType(fstype: string): string {
  return fstype === 'ntfs' ? 'ntfs3' : fstype;
}

/**
 * Mounts `devPath` at `mp` so that nothing can write to it (C2-02, D3): the partition itself is made read-only first
 * (`blockdev --setro`), because `mount -o ro` alone still replays a dirty ext3/4, XFS or btrfs journal, a write; then
 * `mount -o ro`. When the device cannot be made read-only nothing is mounted, and the card row says so. The flag stays
 * until the card is plugged in again; nothing sets it back (R747). The filesystem allowlist is the caller's: this runs
 * whatever `fstype` it is given. `setro` false (R783: something else holds the partition) leaves the device's flag alone and only
 * mounts `-o ro`.
 */
export async function mountReadOnly(run: Runner, devPath: string, fstype: string, mp: string, setro = true): Promise<void> {
  if (setro) {
    try {
      await run('blockdev', ['--setro', devPath], { timeoutMs: SETRO_TIMEOUT_MS });
    } catch (e) {
      throw new Error(`Cannot make ${devPath} read-only, so it is not mounted: ${messageOf(e)}`, { cause: e });
    }
  }
  await mkdir(mp, { recursive: true });
  await run('mount', ['-o', 'ro', '-t', fstype, devPath, mp], { timeoutMs: MOUNT_TIMEOUT_MS });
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
  private readonly deviceHeld: (devPath: string) => Promise<boolean>;
  /** What the last poll reported, by device path. */
  private reported = new Map<string, DeviceInfo>();
  /** Device paths whose blkid failed on the last poll, so a failing streak is logged once. */
  private probeFailing = new Set<string>();
  /** Device paths already logged as the worker's own disks, so the line comes once per run and not on every poll. */
  private readonly skippedOwn = new Set<string>();
  /** Device paths already logged as held outside AIM, so the line comes once per device per run. */
  private readonly heldLogged = new Set<string>();
  /** The mount column lsblk knows; narrowed when it answers "unknown column". */
  private mountColumn: MountColumn = 'plural';
  private noMountsLogged = false;

  constructor(deps: {
    run: Runner;
    mountRoot: string;
    allowLoop?: boolean;
    log?: (line: string) => void;
    instance?: string;
    /** Whether something else holds a partition (sys.ts `deviceHeld`); a test injects EBUSY, success or another error. */
    deviceHeld?: (devPath: string) => Promise<boolean>;
  }) {
    this.instance = deps.instance ?? this.kind;
    this.run = deps.run;
    this.mountRoot = deps.mountRoot;
    this.allowLoop = deps.allowLoop === true;
    this.log = deps.log ?? ((line) => console.warn(line));
    this.deviceHeld = deps.deviceHeld ?? sysDeviceHeld;
  }

  private mountPoint(id: string): string {
    return path.join(this.mountRoot, safeName(id));
  }

  async poll(): Promise<DeviceInfo[]> {
    const stdout = await this.lsblk();
    const candidates = parseLsblk(JSON.parse(stdout), {
      allowLoop: this.allowLoop,
      mountRoot: this.mountRoot,
      onOwn: (devPath, mountpoint) => this.skipOwn(devPath, mountpoint),
      onNoMounts: () => this.noMounts(),
    });
    const failing = new Set<string>();
    const probed = await Promise.all(candidates.map(async (c) => [c.devPath, await this.probe(c, failing)] as const));
    this.probeFailing = failing;
    this.reported = new Map(probed.filter((p): p is readonly [string, DeviceInfo] => p[1] !== undefined));
    return [...this.reported.values()];
  }

  /**
   * lsblk's output. A lsblk that does not know the `MOUNTPOINTS` column (util-linux before 2.37) is asked again with the singular
   * `MOUNTPOINT` (a partial own-disk skip), and when it does not know that either, without a mount column: the skip is off
   * then (every device is a card, as before C2-03), never a poll that fails. What it learns it keeps for the next polls.
   */
  private async lsblk(): Promise<string> {
    try {
      return (await this.run('lsblk', LSBLK_ARGS_BY_COLUMN[this.mountColumn], { timeoutMs: LSBLK_TIMEOUT_MS, env: LSBLK_ENV })).stdout;
    } catch (e) {
      const next = NEXT_MOUNT_COLUMN[this.mountColumn];
      if (next === undefined || !messageOf(e).includes('unknown column')) throw e;
      this.mountColumn = next;
      return this.lsblk();
    }
  }

  /** The one line that says the own-disk skip cannot work here (C2-03 fails safe). */
  private noMounts(): void {
    if (this.noMountsLogged) return;
    this.noMountsLogged = true;
    this.log('lsblk lists no mount points (util-linux older than 2.37?), so a disk the worker itself uses cannot be told from a card');
  }

  /** A device behind one of the worker's own mounts is no card (C2-03, D4); the line is logged once per device per run. */
  private skipOwn(devPath: string, mountpoint: string): void {
    if (this.skippedOwn.has(devPath)) return;
    this.skippedOwn.add(devPath);
    this.log(`skipping ${devPath}: it is on a disk behind ${mountpoint}, a mount of the worker itself (not a card)`);
  }

  /**
   * The candidate as a device, with blkid filling what lsblk left out; undefined when it has nothing
   * to mount. A candidate whose blkid fails keeps what the last poll reported for it, so a slow
   * probe never reads as a pulled card, or is skipped; a warn line says which, once per failing streak.
   */
  private async probe(c: BlockCandidate, failing: Set<string>): Promise<DeviceInfo | undefined> {
    if (c.fstype === undefined || c.uuid === undefined) {
      try {
        // blkid exits 2 when it finds nothing. `-p` probes the device itself: the cache blkid reads otherwise trusts what it saw
        // for a device name within the last two seconds, so a card swapped into the same slot would read as the one before it.
        const res = await this.run('blkid', ['-p', '-o', 'export', c.devPath], { allowNonZero: true, timeoutMs: BLKID_TIMEOUT_MS });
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
    // Never mounted: what the card row reads for a filesystem outside the allowlist (C2-02, D3).
    if (!MOUNTABLE_FSTYPES.has(dev.fstype)) throw new Error(`Unsupported filesystem ${dev.fstype}`);
    const mp = this.mountPoint(dev.id);
    const setro = !(await this.heldOutside(dev.devPath));
    try {
      await mountReadOnly(this.run, dev.devPath, mountFsType(dev.fstype), mp, setro);
    } catch (e) {
      // A read-write holder's superblock cannot be shared read-only ("already mounted or mount point busy"): say so. Only for that
      // reason, and only for a partition found held: a mkdir or any other mount error keeps its own text.
      if (setro || !isBusyMount(e)) throw e;
      throw new Error(
        `${dev.devPath} is in use (outside AIM, or an earlier mount is still releasing) and cannot be mounted read-only: ${messageOf(e)}`,
        { cause: e },
      );
    }
    return new DirSession(dev.id, mp, async () => {
      await this.run('umount', ['-l', mp], { timeoutMs: UMOUNT_TIMEOUT_MS });
      await removeMountDir(mp);
    });
  }

  /**
   * Whether something other than AIM holds the partition (R783): `blockdev --setro` changes the kernel's flag for the device, which
   * would reach a mount held outside the container (a desktop's read-write auto-mount, the EFI partition of a USB-booted host). Then
   * the flag is left alone and the card is mounted `-o ro` as it was before Task 153: the holder has replayed any journal already.
   * When that cannot be found out, the card is not mounted.
   */
  private async heldOutside(devPath: string): Promise<boolean> {
    let held: boolean;
    try {
      held = await this.deviceHeld(devPath);
    } catch (e) {
      throw new Error(`Cannot check whether ${devPath} is in use, so it is not mounted: ${messageOf(e)}`, { cause: e });
    }
    if (held && !this.heldLogged.has(devPath)) {
      this.heldLogged.add(devPath);
      this.log(`${devPath} is in use outside AIM; mounted read-only without changing the device's read-only flag`);
    }
    return held;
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
