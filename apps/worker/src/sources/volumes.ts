// The "Card reader" source of a platform whose cards are volumes of the system (Windows, and a Linux desktop). It lists the volumes the
// system has mounted (on Linux, also the cards nobody mounted), keeps the ones that are cards, and reads them in place through a `DirSession`.
// CARD SAFETY: this source NEVER writes: no write, rename, delete, `utimes` or `mkdir` under a volume's root, ever. The requests that alter a
// volume are the lister's, never this file's: a mount (read-only) of a card nobody mounted, asked at `open`; the undoing of that mount when the
// session closes, which the lister does only for a mount of its own; and an eject, asked only through `Source.eject`, which the device manager
// calls after it has closed the session. An eject unmounts one filesystem and never powers anything off.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Platform } from '@aim/core/platform';
import type { DeviceInfo, EjectResult, Source, SourceCapabilities, SourceSession, SourceType } from '@aim/core/plugins';
import { ROOT_STAT_TIMEOUT_MS, boundedStat } from '../fsutil.ts';
import type { StatTimer } from '../fsutil.ts';
import { volumeIdFor } from '../lsblk.ts';
import { isWithinRoot } from '../root-compare.ts';
import { DirSession } from './dir-session.ts';
import { EJECT_NOT_POSSIBLE_MESSAGE_LINUX, EJECT_UNKNOWN_CARD_MESSAGE_LINUX } from './udisks.ts';
import { EJECT_NO_HELPER_MESSAGE, EJECT_UNKNOWN_CARD_MESSAGE } from './volume-lister-win.ts';
import { listerFor } from './volume-lister.ts';
import type { VolumeInfo, VolumeLister, VolumeListerDeps } from './volume-lister.ts';

/** Not mounted by AIM, not a camera, camera folders apply, a card can be removed. */
export const VOLUMES_CAPABILITIES: SourceCapabilities = { mounts: false, camera: false, cameraFolders: true, removable: true };

/** Buses whose disks are cards even when the drive is not flagged removable (a USB hard disk, a card reader that reports as fixed). */
const CARD_BUSES = new Set(['usb', 'sd', 'mmc']);

/** A folder AIM itself uses, and why it matters: the drive that holds one is never a card. */
export interface OwnRoot {
  path: string;
  why: string;
}

/**
 * Whether the volume is a card: it holds media, and its drive is removable or sits on a USB, SD or MMC bus. A volume whose drive type or
 * bus the lister could not read has neither, so it is not one.
 */
export function isCardVolume(volume: VolumeInfo): boolean {
  return volume.hasMedia && (volume.removable || (volume.bus !== undefined && CARD_BUSES.has(volume.bus)));
}

/** A serial written as Linux writes a filesystem UUID: `XXXX-XXXX` for 8 digits (FAT, exFAT), the 16 digits as they are (NTFS). */
const linuxUuid = (serial: string | undefined): string | undefined => (serial?.length !== 8 ? serial : `${serial.slice(0, 4)}-${serial.slice(4)}`);

/**
 * The card's id, formed by the same function as the Linux `block` source's, so a card has one id and one history on both systems: the one
 * the lister formed itself (the Linux lister gives `block`'s own), else its serial in Linux's spelling, else `<label|nolabel>-<size>`.
 * Undefined (not a card) when it has neither an id, a serial nor a size.
 */
export function volumeIdOf(volume: VolumeInfo): string | undefined {
  if (volume.id !== undefined) return volume.id;
  const uuid = linuxUuid(volume.serial);
  if (uuid === undefined && volume.size === undefined) return undefined;
  return volumeIdFor({ uuid, label: volume.label, size: volume.size ?? 0 });
}

function modelOf(volume: VolumeInfo): string {
  if (volume.bus === 'usb') return 'USB drive';
  if (volume.bus === 'sd') return 'SD card';
  if (volume.bus === 'mmc') return 'MMC card';
  return 'Removable drive';
}

export interface VolumesSourceDeps {
  lister: VolumeLister;
  instance: string;
  /** The folders AIM uses, asked on every poll (the settings can change). */
  ownRoots: () => readonly OwnRoot[];
  /** `%SystemDrive%`, such as `C:`: that drive is never a card. A Windows fact: absent, and ignored, off Windows. */
  systemDrive?: string;
  log: (line: string) => void;
  /** The real path of a folder (`fs.promises.realpath`); a test passes its own. Used on Linux only, to find the drive a link to a folder of AIM's leads onto. */
  realpath?: (p: string) => Promise<string>;
  /** How long a folder's real path has to answer; default `ROOT_STAT_TIMEOUT_MS`. */
  realpathTimeoutMs?: number;
  /** The bound's timer; tests fire it by hand. */
  timer?: StatTimer;
  /** The platform the lister is for: how roots are compared (`root-compare.ts`), whether the Windows system drive is an own root, and which words an eject uses. No default. */
  platform: Platform;
}

/** A volume of the last poll with the id it was offered under. */
interface Listed {
  id: string;
  volume: VolumeInfo;
}

/** The key a card keeps while it is there: its device node where the lister has one (Linux), else its mount root (a Windows drive letter). */
const keyOf = (volume: VolumeInfo): string => volume.devPath ?? volume.mount;

const refused = (message: string): EjectResult => ({ ejected: false, reason: 'in_use', message });

export class VolumesSource implements Source {
  readonly kind = 'volumes';
  readonly instance: string;
  private listed = new Map<string, Listed>();
  /** The skips already logged, so a poll every few seconds says each once per card. */
  private readonly said = new Set<string>();
  /**
   * The drives AIM mounted for one look and found to hold a folder AIM writes to (a destination that was plugged in and not mounted), by key, with the
   * id they had. They are not offered, and so not mounted again, for as long as they stay listed with that id: unplugged, or another drive in the node, and
   * the entry goes.
   */
  private readonly notCards = new Map<string, string>();
  /**
   * The cards AIM ejected, by key, with the id they had. An eject only unmounts: the node stays plugged in and stays in the listing, and would be
   * offered again at the next poll as a new plug (mounted, imported, ejected, over and over). So it is not offered while it stays listed, unmounted,
   * with that id; the entry goes when the key leaves the listing, shows another id, or is seen mounted again (the user opened it in the file manager).
   */
  private readonly ejected = new Map<string, string>();
  /** The real-path asks still open, by folder: a folder on a stalled mount holds one thread, not one per poll. */
  private readonly realAsks = new Map<string, Promise<string | undefined>>();
  /** The last real path each folder gave, used when a later ask does not answer within the bound. */
  private readonly realKnown = new Map<string, string | undefined>();
  private readonly deps: VolumesSourceDeps;

  constructor(deps: VolumesSourceDeps) {
    this.deps = deps;
    this.instance = deps.instance;
  }

  /** The folders AIM uses and the Windows system drive, read again on every call; on Linux each folder also by its real path (a link such as `~/Pictures` onto an external drive). */
  private async rootsNow(): Promise<OwnRoot[]> {
    const { platform, systemDrive } = this.deps;
    const system: OwnRoot[] = platform === 'win32' && systemDrive !== undefined ? [{ path: `${systemDrive}${path.win32.sep}`, why: 'the Windows system drive' }] : [];
    const own = this.deps.ownRoots();
    if (platform !== 'linux') return [...system, ...own];
    const real = await Promise.all(own.map(async (root) => ({ path: await this.realBounded(root.path), why: root.why })));
    return [...system, ...own, ...real.flatMap((root) => (root.path === undefined ? [] : [{ path: root.path, why: root.why }]))];
  }

  /**
   * `realOf` within a bound: a folder of AIM's on a mount that does not answer (a network share that is down) must not hold the poll, and with it
   * every card to come. A folder whose ask is still open is not asked again; one that does not answer in time is judged by the last real path it gave,
   * or by its plain path alone when it never gave one.
   */
  private realBounded(p: string): Promise<string | undefined> {
    let ask = this.realAsks.get(p);
    if (ask === undefined) {
      ask = this.realOf(p)
        .then((real) => {
          this.realKnown.set(p, real);
          return real;
        })
        .finally(() => {
          this.realAsks.delete(p);
        });
      this.realAsks.set(p, ask);
    }
    const open = ask;
    return boundedStat(p, () => open, this.deps.realpathTimeoutMs ?? ROOT_STAT_TIMEOUT_MS, this.deps.timer).then((answer) => (answer.kind === 'answered' ? answer.value : this.realKnown.get(p)));
  }

  /**
   * The real path of `p`, or of its nearest existing parent with the rest after it (a folder not made yet); undefined when nothing can be read or the
   * answer is no absolute POSIX path.
   */
  private async realOf(p: string, rest = ''): Promise<string | undefined> {
    const realpath = this.deps.realpath ?? ((folder: string) => fs.promises.realpath(folder));
    try {
      const real = await realpath(p);
      return path.posix.isAbsolute(real) ? path.posix.join(real, rest) : undefined;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      const parent = path.posix.dirname(p);
      if ((code !== 'ENOENT' && code !== 'ENOTDIR') || parent === p) return undefined;
      return this.realOf(parent, path.posix.join(path.posix.basename(p), rest));
    }
  }

  /** The folder of AIM's that the volume holds at any of `mounts`, or undefined. */
  private ownRootHeldBy(roots: readonly OwnRoot[], mounts: readonly string[]): string | undefined {
    const { platform } = this.deps;
    return roots.find((root) => mounts.some((mount) => isWithinRoot(root.path, mount, platform)))?.why;
  }

  /**
   * Whether the listed volume is not offered: AIM ejected it and its node is still plugged in, AIM found it to hold a folder of its own when it mounted it,
   * or a folder of AIM's lies on any mount of the card or of the rest of its disk. A card that is not mounted has no mount of its own to judge it by (it is
   * judged by the folder it is mounted at once it is, see `open`), but the other partitions of its disk are mounted, and are judged now.
   */
  private keptOut(volume: VolumeInfo, key: string, id: string, roots: readonly OwnRoot[]): boolean {
    const { mount } = volume;
    const unmounted = mount === '';
    if (this.ejected.get(key) === id) {
      if (unmounted) return true;
      this.ejected.delete(key);
    }
    // A drive AIM already mounted for one look and found to hold a folder of AIM's is not a card, and is not mounted again while it stays plugged in.
    if (this.notCards.get(key) === id) return true;
    const mounts = [...(unmounted ? [] : [mount]), ...(volume.otherMounts ?? []), ...(volume.diskMounts ?? [])];
    const why = this.ownRootHeldBy(roots, mounts);
    if (why === undefined) return false;
    this.say(`${unmounted ? key : mount}|${id}`, `volumes: ${unmounted ? key : mount} is not offered as a card: it holds ${why}`);
    return true;
  }

  private deviceOf(volume: VolumeInfo, key: string, id: string): DeviceInfo {
    return { id, sourceKind: 'volumes', sourceInstance: this.instance, devPath: key, label: volume.label, model: modelOf(volume), fstype: volume.fstype, size: volume.size };
  }

  async poll(): Promise<DeviceInfo[]> {
    const volumes = await this.deps.lister.list();
    const roots = await this.rootsNow();
    const listed = new Map<string, Listed>();
    const devices: DeviceInfo[] = [];
    const seen = new Map<string, string>();
    for (const volume of volumes) {
      // Present and not mounted: a Linux card AIM can mount at `open` is offered; any other is not, and is not said.
      if ((volume.mount === '' && volume.mountable !== true) || !isCardVolume(volume)) continue;
      const key = keyOf(volume);
      const id = volumeIdOf(volume);
      if (id === undefined) {
        this.say(`${key}|noid`, `volumes: ${key} has neither a serial nor a size; it is not offered as a card`);
        continue;
      }
      seen.set(key, id);
      if (this.keptOut(volume, key, id, roots)) continue;
      listed.set(key, { id, volume });
      devices.push(this.deviceOf(volume, key, id));
    }
    for (const memory of [this.notCards, this.ejected]) for (const [key, id] of memory) if (seen.get(key) !== id) memory.delete(key);
    this.listed = listed;
    return devices;
  }

  async open(dev: DeviceInfo): Promise<SourceSession> {
    const known = dev.devPath === undefined ? undefined : this.listed.get(dev.devPath);
    if (known?.id !== dev.id) throw new Error(`Card ${dev.id} is no longer listed`);
    const { volume } = known;
    // A card swapped in the slot since the poll is another card: its files would be recorded under this one's id.
    if ((await this.deps.lister.confirm?.(volume.mount, volume)) === 'changed') {
      throw new Error(`The card in ${keyOf(volume)} has changed since it was listed`);
    }
    // A card nobody has mounted is mounted now, read-only, by the lister; it rejects with plain words when it cannot, and then there is no session.
    const root = volume.mount === '' ? await this.deps.lister.mount?.(volume) : volume.mount;
    if (root === undefined) throw new Error(`Card ${dev.id} is no longer mounted`);
    // The drive was not mounted when it was listed, so its own mount could not be judged: now it can. One that holds a folder AIM writes to is no card;
    // what the lister mounted is undone before this refuses, and the drive is not offered again while it stays plugged in.
    const why = volume.mount === '' ? this.ownRootHeldBy(await this.rootsNow(), [root]) : undefined;
    if (why !== undefined) {
      await this.deps.lister.release?.(volume);
      this.notCards.set(keyOf(volume), dev.id);
      this.say(`${keyOf(volume)}|${dev.id}|holds`, `volumes: ${keyOf(volume)} is not offered as a card: it holds ${why}`);
      throw new Error(`This drive holds ${why}, which AIM writes to, so AIM does not read it as a card.`);
    }
    // Closing undoes what the lister did for this card, and only that: a mount the desktop made stays.
    return new DirSession(dev.id, root, async () => {
      await this.deps.lister.release?.(volume);
    });
  }

  async eject(id: string): Promise<EjectResult> {
    const matches = [...this.listed.values()].filter((entry) => entry.id === id);
    // Two volumes with one id are held as duplicates by the device manager; which one to eject cannot be told, so neither is.
    const linux = this.deps.platform === 'linux';
    if (matches.length !== 1) return refused(linux ? EJECT_UNKNOWN_CARD_MESSAGE_LINUX : EJECT_UNKNOWN_CARD_MESSAGE);
    const { volume } = matches[0]!;
    if (this.deps.lister.eject === undefined) return refused(linux ? EJECT_NOT_POSSIBLE_MESSAGE_LINUX : EJECT_NO_HELPER_MESSAGE);
    const result = await this.deps.lister.eject(volume.mount, volume);
    if (result.ejected) {
      this.listed.delete(keyOf(volume));
      this.ejected.set(keyOf(volume), id);
    }
    return result;
  }

  private say(key: string, line: string): void {
    if (this.said.has(key)) return;
    this.said.add(key);
    this.deps.log(line);
  }
}

/** What the type needs besides a lister. */
export interface VolumesTypeDeps {
  lister: VolumeLister;
  ownRoots: () => readonly OwnRoot[];
  systemDrive?: string;
  /** The real path of a folder, for a Linux desktop (default `fs.promises.realpath`). */
  realpath?: (p: string) => Promise<string>;
  platform: Platform;
}

/** The `volumes` source type over `deps.lister`: typeId `volumes`, shown as "Card reader", with no settings of its own. */
export function volumesType(deps: VolumesTypeDeps): SourceType<z.ZodObject> {
  return {
    pluginKind: 'source',
    typeId: 'volumes',
    displayName: 'Card reader',
    config: z.object({}),
    capabilities: VOLUMES_CAPABILITIES,
    create: (instanceId, _config, sourceDeps) => new VolumesSource({ ...deps, instance: instanceId, log: sourceDeps.log }),
  };
}

/** The seam `builtinSourceTypes` calls: the type where `platform` has a lister, else undefined (nothing of this source is registered). */
export function volumesTypeFor(platform: Platform, deps: VolumeListerDeps & Omit<VolumesTypeDeps, 'lister' | 'platform'>): SourceType | undefined {
  const lister = listerFor(platform, deps);
  return lister === undefined ? undefined : (volumesType({ lister, ownRoots: deps.ownRoots, systemDrive: deps.systemDrive, realpath: deps.realpath, platform }) as SourceType);
}
