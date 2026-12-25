// What a platform can say about the volumes it has already mounted. The `volumes` card source asks a lister
// which volumes are there and turns the ones that are cards into devices; the lister knows nothing of settings, ids or sessions. The
// listers are Windows's and the Linux desktop's (the volumes the desktop mounted, read from `lsblk`, and the cards it mounts itself through udisks).
// Any other run gets no `volumes` type at all (`listerFor` answers undefined), which is how a Linux server keeps its `block` source and a Mac gets a
// lister of its own later.
import type { Platform } from '@aim/core/platform';
import type { EjectResult, SourceRunner } from '@aim/core/plugins';
import type { StatTimer } from '../fsutil.ts';
import type { RequestOptions } from '../win-helper.ts';
import { linuxLister } from './volume-lister-linux.ts';
import { windowsLister } from './volume-lister-win.ts';

/**
 * One volume that holds media, as its platform describes it. On Windows `mount` is its root (`E:\`) and the key the card keeps while its
 * letter stays; on Linux it is the folder the desktop mounted the card at, or the empty string for a card that is present and not mounted.
 * `removable` is the platform's own "removable drive" answer; `bus` is the lower-case name of the bus it sits on (`usb`, `sd`, `mmc`, `sata`, ...)
 * when the platform could say. A field the platform could not read is absent: the source treats an absent
 * `removable` and `bus` as "not a card".
 */
export interface VolumeInfo {
  /** The folder the volume is mounted at (its root, `E:\`); the empty string while it is present and not mounted (Linux only). */
  mount: string;
  /** Linux: every other mount point of the same node besides `mount`; absent when there is none. */
  otherMounts?: string[];
  /** Linux: the device node (`/dev/sdb1`), the card's key where the platform has one; absent on Windows, where `mount` is the key. */
  devPath?: string;
  /** Linux: the card's id, formed by the lister as the block source forms it (`volumeIdFor`); absent on Windows, where the source forms it from `serial`. */
  id?: string;
  /** Upper-case hex, no separator: 8 digits (a 32-bit serial) or 16 (a 64-bit NTFS serial). */
  serial?: string;
  label?: string;
  fstype?: string;
  /** Bytes of the file system. */
  size?: number;
  removable: boolean;
  bus?: string;
  hasMedia: boolean;
  /** Linux: present, not mounted, and of a filesystem AIM may mount read-only. Absent for a mounted card. */
  mountable?: true;
  /**
   * Linux: the mount points of the OTHER nodes of the card's disk (its other partitions, whatever their filesystem), absent when there is none.
   * A folder of AIM's on any of them is on the card's disk, which is then never read as a card.
   */
  diskMounts?: string[];
}

/** Whether the listed volume is still the one in its slot: `unknown` when the platform did not answer in time. */
export type VolumeStanding = 'same' | 'changed' | 'unknown';

export interface VolumeLister {
  /** Every volume with media the lister can describe. Never writes to a volume and never opens a dialog. */
  list(): Promise<VolumeInfo[]>;
  /**
   * Asks the platform to eject the volume at `mount`. `listed` is the answer `list` gave for it: the eject is refused unless the volume in
   * the slot is still that one. Absent on a lister that cannot eject.
   */
  eject?(mount: string, listed?: VolumeInfo): Promise<EjectResult>;
  /** Whether the volume at `mount` is still `listed`, asked before a session is opened on it. */
  confirm?(mount: string, listed: VolumeInfo): Promise<VolumeStanding>;
  /**
   * Linux: mounts a volume the lister gave with an empty `mount` (read-only) and answers where it is mounted; rejects, in plain words, when it cannot.
   * A volume the desktop had mounted in the meantime is answered where the desktop put it.
   */
  mount?(volume: VolumeInfo): Promise<string>;
  /**
   * Linux: called when the session on `volume` closes: undoes the mount `mount` made of it, and only that one, and only while the node still holds the
   * same card. Never rejects.
   */
  release?(volume: VolumeInfo): Promise<void>;
}

/** The part of the device helper the lister uses (`WinHelper` is one; tests pass a stand-in). */
export interface VolumeHelper {
  has(cmd: string): boolean;
  request<T>(cmd: string, args?: object, opts?: RequestOptions): Promise<T>;
}

export interface VolumeListerDeps {
  /** The running device helper, or undefined while there is none (never started, restarting, down): a card already identified stays listed while its root answers with the same `dev`; a new or changed
   * volume is not listed until the helper has answered for it. Windows only. */
  helper: () => VolumeHelper | undefined;
  log: (line: string) => void;
  /** Linux: runs `lsblk` (the worker's runner); without it a Linux run has no lister. */
  run?: SourceRunner;
  /** Linux: whether the process can list a mount point, asked of each; default a bounded `opendir`. A test passes its own. */
  readable?: (dir: string) => Promise<boolean>;
  /** `fs.promises.stat` by default. A test passes one that never settles. */
  stat?: (root: string) => Promise<{ dev: number }>;
  /** Bounds each drive letter's stat; default `fsutil`'s `ROOT_STAT_TIMEOUT_MS`. */
  statTimeoutMs?: number;
  /** The bound's timer; tests fire it by hand. */
  timer?: StatTimer;
  /** A monotonic millisecond clock for the eject's budget; default `performance.now`. */
  now?: () => number;
}

/**
 * The lister of `platform`, or undefined where there is none: macOS has none yet, and Linux has one only when it is given a runner. Whether
 * a Linux run asks for it at all is the registry's decision (a desktop does, a server keeps its `block` source).
 */
export function listerFor(platform: Platform, deps: VolumeListerDeps): VolumeLister | undefined {
  if (platform === 'win32') return windowsLister(deps);
  if (platform === 'linux' && deps.run !== undefined) {
    return linuxLister({ run: deps.run, log: deps.log, readable: deps.readable, timer: deps.timer, timeoutMs: deps.statTimeoutMs });
  }
  return undefined;
}
