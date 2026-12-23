// The Linux volume lister, for the `volumes` card source of a Linux desktop: the removable filesystems the desktop has mounted (and the cards
// present that nobody mounted), read from `lsblk`. CARD SAFETY: it runs `lsblk` alone, through the injected runner, and opens each mount point
// for LISTING (never for writing) to learn whether the process can read it. It mounts nothing, unmounts nothing, signals nothing and powers
// nothing off; a card is only ever described here.
import fs from 'node:fs';
import type { SourceRunner } from '@aim/core/plugins';
import { isRecord } from '@aim/core/util';
import { messageOf } from '../errors.ts';
import { ROOT_STAT_TIMEOUT_MS, boundedStat } from '../fsutil.ts';
import type { StatTimer } from '../fsutil.ts';
import { LSBLK_ARGS_BY_COLUMN, LSBLK_ENV, NEXT_MOUNT_COLUMN, devPathOf, hasMountField, mountsOf, parseLsblk, volumeIdFor } from '../lsblk.ts';
import type { BlockCandidate, MountColumn, Raw } from '../lsblk.ts';
import { isWithinRoot } from '../root-compare.ts';
import { MOUNTABLE_FSTYPES } from './block.ts';
import type { VolumeInfo, VolumeLister, VolumeStanding } from './volume-lister.ts';

/** lsblk reads sysfs and the udev database: milliseconds, unless the system is wedged (the block source's bound). */
const LSBLK_TIMEOUT_MS = 5_000;

/** The folders of the running system: a disk with a node mounted at one of them, or below it, is the system's and never a card. */
const SYSTEM_FOLDERS = ['/boot', '/usr', '/var', '/home'];
/** What lsblk prints as the mount point of a swap area in use. */
const SWAP_MOUNT = '[SWAP]';
/** What a partition's file system is called when it holds an encrypted volume: no file system AIM reads. */
const ENCRYPTED_FSTYPE = 'crypto_LUKS';

/**
 * `mountRoot` for `parseLsblk`: the block source skips a disk that backs a mount OUTSIDE its own mount root, as the worker's own; the
 * desktop mounts cards anywhere (`/media/<user>`, `/run/media/<user>`), so for this lister no absolute mount is "the worker's own". The
 * system's disks are told apart here, by `isSystemMount`. Everything else of `parseLsblk` is the block source's: which nodes can be
 * cards, and their fields.
 */
const EVERY_MOUNT = '/';

/** Whether a mount point belongs to the running system: `/`, swap, or `/boot` (so `/boot/efi`), `/usr`, `/var`, `/home` and anything below them. */
function isSystemMount(mount: string): boolean {
  return mount === '/' || mount === SWAP_MOUNT || SYSTEM_FOLDERS.some((folder) => isWithinRoot(mount, folder, 'linux'));
}

/** Every node of the tree under `node`, itself first. */
function nodesOf(node: Raw): Raw[] {
  const below = Array.isArray(node.children) ? node.children.filter(isRecord).flatMap((child) => nodesOf(child)) : [];
  return [node, ...below];
}

/** What the lister needs to know of a node besides the card fields: where it is mounted, and whether its whole disk is the system's. */
interface Facts {
  mounts: string[];
  system: boolean;
}

/**
 * The mount points (absolute paths) and system-ness of every node of the answer, by device node. A disk is the system's when any node
 * under it is mounted at a system folder or is an active swap area (lsblk's `[SWAP]` mount point; a swap partition that is not in use does not
 * count): a Raspberry Pi's system disk is a removable SD card, and none of it is ever offered.
 */
function factsOf(blockdevices: unknown[]): Map<string, Facts> {
  const facts = new Map<string, Facts>();
  for (const disk of blockdevices.filter(isRecord)) {
    const nodes = nodesOf(disk);
    const system = nodes.some((node) => mountsOf(node).some((mount) => isSystemMount(mount)));
    for (const node of nodes) facts.set(devPathOf(node), { mounts: mountsOf(node).filter((m) => m.startsWith('/')), system });
  }
  return facts;
}

/** The part of `fs.promises.opendir` the folder check needs. */
type OpenDir = (dir: string) => Promise<{ close(): Promise<void> }>;

export interface FolderReaderOptions {
  opendir?: OpenDir;
  /** How long a folder has to answer; default `ROOT_STAT_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** The bound's timer; tests fire it by hand. */
  timer?: StatTimer;
}

/**
 * Whether the process can read and list a folder: it opens it for listing (`opendir`) and closes it, within `timeoutMs`. A caller that asks
 * for a folder whose ask is still open (a poll and a `confirm` that overlap) gets that ask's answer, so neither sees a card as unreadable; a folder
 * that does not answer in time is not readable, and until its first ask has ended it is not asked again (a stuck mount holds one thread, not one
 * per poll).
 */
export function folderReader(options: FolderReaderOptions = {}): (dir: string) => Promise<boolean> {
  const opendir: OpenDir = options.opendir ?? ((dir) => fs.promises.opendir(dir));
  const asking = new Map<string, Promise<boolean>>();
  return (dir) => {
    const open = asking.get(dir);
    if (open !== undefined) return open;
    const ask = boundedStat(
      dir,
      (folder) =>
        opendir(folder)
          .then((handle) => handle.close())
          .finally(() => {
            asking.delete(folder);
          }),
      options.timeoutMs ?? ROOT_STAT_TIMEOUT_MS,
      options.timer,
    ).then((answer) => answer.kind === 'answered');
    asking.set(dir, ask);
    return ask;
  };
}

export interface LinuxListerDeps {
  /** Runs `lsblk` (the worker's runner; a test passes a recorder). */
  run: SourceRunner;
  log: (line: string) => void;
  /** Whether the process can list a mount point; default `folderReader`. */
  readable?: (dir: string) => Promise<boolean>;
  /** The default folder check's bound and timer. */
  timeoutMs?: number;
  timer?: StatTimer;
}

/** The lsblk answer of one poll as a tree, or why it is none. */
function blockdevicesOf(stdout: string): unknown[] {
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    throw new TypeError(`lsblk did not answer with JSON: ${stdout.slice(0, 80)}`);
  }
  if (!isRecord(json) || !Array.isArray(json.blockdevices)) throw new TypeError('lsblk output is not an object with a blockdevices array');
  return json.blockdevices;
}

class LinuxLister implements Required<Pick<VolumeLister, 'list' | 'confirm'>> {
  private mountColumn: MountColumn = 'plural';
  /** The lines already said, so a poll every few seconds says each once. */
  private readonly said = new Set<string>();
  private readonly readable: (dir: string) => Promise<boolean>;
  private readonly deps: LinuxListerDeps;

  constructor(deps: LinuxListerDeps) {
    this.deps = deps;
    this.readable = deps.readable ?? folderReader({ timeoutMs: deps.timeoutMs, timer: deps.timer });
  }

  /**
   * Every removable node of a filesystem AIM may mount that is not on a system disk: where it is mounted and the process can read, with the
   * card's id, or, when it is present and not mounted, the same record with an empty `mount` and `mountable`. Throws what `lsblk` threw (the
   * device manager keeps the cards it has).
   */
  async list(): Promise<VolumeInfo[]> {
    const blockdevices = blockdevicesOf(await this.lsblk());
    // A lsblk with no mount column cannot say which disk is the system's, nor what is mounted: nothing is offered.
    if (blockdevices.length > 0 && !hasMountField(blockdevices)) {
      this.say('nomounts', 'volumes: lsblk lists no mount points (util-linux older than 2.37?), so a disk the system uses cannot be told from a card and no card is offered');
      return [];
    }
    const candidates = parseLsblk({ blockdevices }, { mountRoot: EVERY_MOUNT, builtInSlots: true });
    const facts = factsOf(blockdevices);
    const volumes = await Promise.all(candidates.map((candidate) => this.volumeOf(candidate, facts.get(candidate.devPath))));
    return volumes.filter((volume): volume is VolumeInfo => volume !== undefined);
  }

  /**
   * Whether the volume the lister gave is still in its node: asked before a session is opened on it. A volume listed mounted must still be mounted
   * where it was. A volume listed NOT mounted is the same card whether or not the desktop has mounted it since (its automounter may have, between the
   * poll and the open).
   */
  async confirm(_mount: string, listed: VolumeInfo): Promise<VolumeStanding> {
    let now: VolumeInfo[];
    try {
      now = await this.list();
    } catch {
      return 'unknown';
    }
    const same = now.find((volume) => volume.devPath === listed.devPath);
    if (same === undefined || same.id !== listed.id) return 'changed';
    return listed.mount === '' || same.mount === listed.mount ? 'same' : 'changed';
  }

  /** The record of one candidate, or undefined when it is never offered. */
  private async volumeOf(candidate: BlockCandidate, facts: Facts | undefined): Promise<VolumeInfo | undefined> {
    const { devPath, fstype } = candidate;
    if (facts === undefined || facts.system) return undefined;
    if (fstype === ENCRYPTED_FSTYPE) {
      this.say(`${devPath}|luks`, `volumes: ${devPath} is encrypted; AIM does not read an encrypted volume, so it is not offered as a card`);
      return undefined;
    }
    // Only a file system AIM may mount, whether the desktop mounted it or not: the block source takes no other, and a Linux disk (the ext4 games
    // card of a handheld) is never a card, however its slot reports itself.
    if (fstype === undefined || !MOUNTABLE_FSTYPES.has(fstype)) {
      if (facts.mounts.length > 0) this.say(`${devPath}|fstype`, `volumes: ${devPath} holds ${describeFstype(fstype)}, which AIM does not read, so it is not offered as a card`);
      return undefined;
    }
    const record = this.recordOf(candidate);
    if (facts.mounts.length === 0) return { ...record, mountable: true };
    const mount = await this.firstReadable(facts.mounts);
    if (mount === undefined) {
      this.say(`${devPath}|unreadable`, `volumes: ${devPath} is mounted at ${facts.mounts.join(', ')}, which AIM cannot read, so it is not offered as a card`);
      return undefined;
    }
    const others = facts.mounts.filter((other) => other !== mount);
    return { ...record, mount, ...(others.length === 0 ? {} : { otherMounts: others }) };
  }

  /**
   * The card's fields as lsblk gave them, with the id the block source gives the same node (`volumeIdFor` of its uuid, label and size). No
   * `blkid` runs here (it needs root): where lsblk gives neither uuid nor label the id is the size form, as the block source's is when
   * blkid adds nothing. A label with spaces is lsblk's own decoded text, not blkid's escaped one.
   */
  private recordOf(candidate: BlockCandidate): VolumeInfo {
    return {
      id: volumeIdFor(candidate),
      devPath: candidate.devPath,
      label: candidate.label,
      fstype: candidate.fstype,
      size: candidate.size,
      mount: '',
      removable: true,
      bus: candidate.tran,
      hasMedia: true,
    };
  }

  /** The first of `mounts` the process can read, or undefined; each is asked at once and the first of the answers that is yes wins. */
  private async firstReadable(mounts: string[]): Promise<string | undefined> {
    const answers = await Promise.all(mounts.map((mount) => this.readable(mount)));
    return mounts.find((_mount, i) => answers[i]);
  }

  /** lsblk's output; a lsblk that does not know the current mount column is asked again with the next one (the block source's order), and remembers. */
  private async lsblk(): Promise<string> {
    try {
      return (await this.deps.run('lsblk', LSBLK_ARGS_BY_COLUMN[this.mountColumn], { timeoutMs: LSBLK_TIMEOUT_MS, env: LSBLK_ENV })).stdout;
    } catch (error) {
      const next = NEXT_MOUNT_COLUMN[this.mountColumn];
      if (next === undefined || !messageOf(error).includes('unknown column')) throw error;
      this.mountColumn = next;
      return this.lsblk();
    }
  }

  private say(key: string, line: string): void {
    if (this.said.has(key)) return;
    this.said.add(key);
    this.deps.log(line);
  }
}

/** How a log line names the file system of a node it leaves out. */
const describeFstype = (fstype: string | undefined): string => (fstype === undefined ? 'a file system lsblk could not name' : `a ${fstype} file system`);

/** The lister of the volumes a Linux desktop mounted: it lists them, and the cards present that nobody mounted, and says whether a listed one is still there. */
export function linuxLister(deps: LinuxListerDeps): VolumeLister {
  return new LinuxLister(deps);
}
