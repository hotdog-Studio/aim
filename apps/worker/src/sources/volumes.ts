// The "Card reader" source of a platform that mounts cards itself (Task 193, design 6.1; the Windows one, D63, D69). It lists the
// volumes the OS has already mounted, keeps the ones that are cards, and reads them in place through a `DirSession`. CARD SAFETY:
// this source NEVER writes: no write, rename, delete, `utimes` or `mkdir` under a volume's root, ever; the sessions' close is a no-op;
// the one request that alters a volume is the lister's eject, asked only through `Source.eject`, which the device manager calls after
// it has closed the session.
import path from 'node:path';
import { z } from 'zod';
import type { Platform } from '@aim/core/platform';
import type { DeviceInfo, EjectResult, Source, SourceCapabilities, SourceSession, SourceType } from '@aim/core/plugins';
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
 * the lister formed itself (Linux gives `block`'s own), else its serial in Linux's spelling, else `<label|nolabel>-<size>`. Undefined
 * (not a card) when it has neither an id, a serial nor a size.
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
  private readonly deps: VolumesSourceDeps;

  constructor(deps: VolumesSourceDeps) {
    this.deps = deps;
    this.instance = deps.instance;
  }

  async poll(): Promise<DeviceInfo[]> {
    const volumes = await this.deps.lister.list();
    const { platform } = this.deps;
    const system: OwnRoot[] = platform === 'win32' && this.deps.systemDrive !== undefined ? [{ path: `${this.deps.systemDrive}${path.win32.sep}`, why: 'the Windows system drive' }] : [];
    const own: OwnRoot[] = [...system, ...this.deps.ownRoots()];
    const listed = new Map<string, Listed>();
    const devices: DeviceInfo[] = [];
    for (const volume of volumes) {
      const { mount } = volume;
      // Present and not mounted: a Linux card AIM can mount at `open` is offered; any other (a filesystem it does not mount) is not, and is not said.
      const unmounted = mount === '';
      if ((unmounted && volume.mountable !== true) || !isCardVolume(volume)) continue;
      const key = keyOf(volume);
      const id = volumeIdOf(volume);
      if (id === undefined) {
        this.say(`${key}|noid`, `volumes: ${key} has neither a serial nor a size; it is not offered as a card`);
        continue;
      }
      // A card that is not mounted holds no folder of AIM's yet; once it is mounted the next poll judges it by its mount point.
      const why = unmounted ? undefined : own.find((root) => isWithinRoot(root.path, mount, platform))?.why;
      if (why !== undefined) {
        this.say(`${mount}|${id}`, `volumes: ${mount} is not offered as a card: it holds ${why}`);
        continue;
      }
      listed.set(key, { id, volume });
      devices.push({
        id,
        sourceKind: 'volumes',
        sourceInstance: this.instance,
        devPath: key,
        label: volume.label,
        model: modelOf(volume),
        fstype: volume.fstype,
        size: volume.size,
      });
    }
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
    // Closing undoes what the lister did for this card, and only that: a mount the desktop made stays.
    return new DirSession(dev.id, root, async () => {
      await this.deps.lister.release?.(volume);
    });
  }

  async eject(id: string): Promise<EjectResult> {
    const matches = [...this.listed.values()].filter((entry) => entry.id === id);
    // Two volumes with one id are held as duplicates by the device manager; which one to eject cannot be told, so neither is.
    if (matches.length !== 1) return refused(this.deps.platform === 'linux' ? EJECT_UNKNOWN_CARD_MESSAGE_LINUX : EJECT_UNKNOWN_CARD_MESSAGE);
    const { volume } = matches[0]!;
    if (this.deps.lister.eject === undefined) return refused(this.deps.platform === 'linux' ? EJECT_NOT_POSSIBLE_MESSAGE_LINUX : EJECT_NO_HELPER_MESSAGE);
    const result = await this.deps.lister.eject(volume.mount, volume);
    if (result.ejected) this.listed.delete(keyOf(volume));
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
  return lister === undefined ? undefined : (volumesType({ lister, ownRoots: deps.ownRoots, systemDrive: deps.systemDrive, platform }) as SourceType);
}
