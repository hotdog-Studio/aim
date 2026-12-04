// What a platform can say about the volumes it has already mounted (Task 193, design 6.1). The `volumes` card source asks a lister
// which volumes are there and turns the ones that are cards into devices; the lister knows nothing of settings, ids or sessions. Two
// listers exist: Windows, and Linux in desktop mode (`AIM_DESKTOP=1`, the volumes the desktop mounted). Any other run gets no `volumes`
// type at all (`listerFor` answers undefined), which is how a Linux run without desktop mode keeps its `block` source and a Mac gets a
// lister of its own later.
import type { Platform } from '@aim/core/platform';
import type { EjectResult, SourceRunner } from '@aim/core/plugins';
import type { StatTimer } from '../fsutil.ts';
import type { RequestOptions } from '../win-helper.ts';
import { linuxLister } from './volume-lister-linux.ts';
import { windowsLister } from './volume-lister-win.ts';

/**
 * One volume that holds media, as its platform describes it. On Windows `mount` is its root (`E:\`) and the key the card keeps while its
 * letter stays. On Linux the key is `devPath`, the device node, which does not change when the volume is mounted or unmounted later; a
 * volume that is present but not mounted has an empty `mount`. `removable` is the platform's own "removable drive" answer; `bus` is the
 * lower-case name of the bus it sits on (`usb`, `sd`, `mmc`, `sata`, ...) when the platform could say. A field the platform could not
 * read is absent: the source treats an absent `removable` and `bus` as "not a card".
 */
export interface VolumeInfo {
  /** The folder the volume is mounted at (its root, `E:\`); the empty string while it is present but not mounted (Linux only). */
  mount: string;
  /** Every other mount point of the same node besides `mount` (Linux: a drive mounted in two places); absent when there is none. The source judges the folders AIM uses against all of them. */
  otherMounts?: string[];
  /** The device node (`/dev/sdb1`): the card's key where the platform has one (Linux); absent on Windows, where `mount` is the key. */
  devPath?: string;
  /** The card's id when the lister forms it itself (Linux: the block source's `volumeIdFor` of the node's own fields); absent on Windows, where the source forms it from `serial`. */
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
  /** Linux: present, not mounted, and of a filesystem the lister can ask the desktop to mount read-only (`LinuxLister.mount`). Absent: nothing to mount, or already mounted. */
  mountable?: true;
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
   * Makes `volume` (listed with an empty `mount`) readable and answers the folder to read it in. Rejects, with plain words for a user, when it
   * cannot. Absent on a lister whose volumes the platform mounts by itself (Windows).
   */
  mount?(volume: VolumeInfo): Promise<string>;
  /** Called when the session opened on `volume` closes: undoes what `mount` did for it, and only that. Never rejects. */
  release?(volume: VolumeInfo): Promise<void>;
}

/** The part of the device helper the lister uses (`WinHelper` is one; tests pass a stand-in). */
export interface VolumeHelper {
  has(cmd: string): boolean;
  request<T>(cmd: string, args?: object, opts?: RequestOptions): Promise<T>;
}

export interface VolumeListerDeps {
  /** The running device helper, or undefined while there is none (never started, restarting, down): a card already identified stays listed while its root answers with the same `dev`; a new or changed
   * volume is not listed until the helper has answered for it (R1118). Windows only. */
  helper: () => VolumeHelper | undefined;
  log: (line: string) => void;
  /** Desktop mode (`isDesktop(env)`): the one thing that gives a Linux run a lister. Windows ignores it. */
  desktop?: boolean;
  /** Runs a program; the Linux lister asks `lsblk` through it and nothing else. Without it Linux has no lister. */
  run?: SourceRunner;
  /** Whether the process can list a folder, asked of each mount point (Linux); default `folderReader()`. A test passes its own. */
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
 * The lister of `platform`, or undefined where there is none: Linux without desktop mode has the `block` source, macOS none yet. Linux in
 * desktop mode lists what the desktop mounted, through `deps.run`.
 */
export function listerFor(platform: Platform, deps: VolumeListerDeps): VolumeLister | undefined {
  if (platform === 'win32') return windowsLister(deps);
  if (platform === 'linux' && deps.desktop === true && deps.run !== undefined) {
    return linuxLister({ run: deps.run, log: deps.log, readable: deps.readable, timer: deps.timer, timeoutMs: deps.statTimeoutMs });
  }
  return undefined;
}
