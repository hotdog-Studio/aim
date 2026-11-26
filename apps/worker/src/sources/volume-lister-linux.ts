// The Linux volume lister (Task 235, design 6.9): the removable filesystems the desktop has mounted, for the `volumes` card source of a
// Linux run in desktop mode (`AIM_DESKTOP=1`). CARD SAFETY: it asks one program, `lsblk`, through the injected runner, and opens each
// mount point for LISTING (never for writing) to learn whether the process can read it. It mounts nothing, unmounts nothing, signals
// nothing and runs no other program; the desktop mounted the card, and the desktop alone unmounts it.
import fs from 'node:fs';
import type { SourceRunner } from '@aim/core/plugins';
import { isRecord } from '@aim/core/util';
import { messageOf } from '../errors.ts';
import { ROOT_STAT_TIMEOUT_MS, boundedStat } from '../fsutil.ts';
import type { StatTimer } from '../fsutil.ts';
import { LSBLK_ARGS_BY_COLUMN, LSBLK_ENV, NEXT_MOUNT_COLUMN, devPathOf, hasMountField, mountsOf, parseLsblk, volumeIdFor } from '../lsblk.ts';
import type { BlockCandidate, MountColumn, Raw } from '../lsblk.ts';
import { isWithinRoot } from '../root-compare.ts';
import type { VolumeInfo, VolumeLister, VolumeStanding } from './volume-lister.ts';

/** lsblk reads sysfs and the udev database: milliseconds, unless the system is wedged (the block source's bound). */
const LSBLK_TIMEOUT_MS = 5_000;

/** The folders of the running system: a disk with a node mounted at one of them, or below it, is the system's and never a card. */
const SYSTEM_FOLDERS = ['/boot', '/usr', '/var', '/home'];
/** What lsblk prints as the mount point of a swap area. */
const SWAP_MOUNT = '[SWAP]';
/** What a partition's file system is called when it holds an encrypted volume: no file system AIM reads. */
const ENCRYPTED_FSTYPE = 'crypto_LUKS';
/** Names `lsblk` gives a partition that holds no file system of its own (a swap area, a RAID or LVM member). */
const NOT_A_FILESYSTEM = new Set(['swap', 'LVM2_member', 'linux_raid_member']);

/**
 * `mountRoot` for `parseLsblk`: the block source skips a disk that backs a mount OUTSIDE its own mount root, as the worker's own; the
 * desktop mounts cards anywhere (`/media/<user>`, `/run/media/<user>`), so for this lister no absolute mount is "the worker's own". The
 * system's disks are told apart here, by `isSystemMount`. Everything else of `parseLsblk` is the block source's: which nodes can be
 * cards, and their fields.
 */
const EVERY_MOUNT = '/';

/** Whether a mount point belongs to the running system: `/`, swap, or `/boot`, `/usr`, `/var`, `/home` and anything below them. */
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
 * under it is mounted at a system folder or is swap: a Raspberry Pi's system disk is a removable SD card, and none of it is ever offered.
 */
function factsOf(blockdevices: unknown[]): Map<string, Facts> {
  const facts = new Map<string, Facts>();
  for (const disk of blockdevices.filter(isRecord)) {
    const nodes = nodesOf(disk);
    const system = nodes.some((node) => node.fstype === 'swap' || mountsOf(node).some((mount) => isSystemMount(mount)));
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
 * Whether the process can read and list a folder: it opens it for listing (`opendir`) and closes it, within `timeoutMs`. A folder that
 * does not answer in time is not readable, and while its first ask is still open it is not asked again (a stuck mount holds one thread, not
 * one per poll).
 */
export function folderReader(options: FolderReaderOptions = {}): (dir: string) => Promise<boolean> {
  const opendir: OpenDir = options.opendir ?? ((dir) => fs.promises.opendir(dir));
  const asking = new Set<string>();
  return async (dir) => {
    if (asking.has(dir)) return false;
    asking.add(dir);
    const answer = await boundedStat(
      dir,
      (folder) =>
        opendir(folder)
          .then((handle) => handle.close())
          .finally(() => {
            asking.delete(folder);
          }),
      options.timeoutMs ?? ROOT_STAT_TIMEOUT_MS,
      options.timer,
    );
    return answer.kind === 'answered';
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

class LinuxLister implements VolumeLister {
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
   * Every removable filesystem node that is not on a system disk: where it is mounted and the process can read, with the card's id, or, when
   * it is present and not mounted, the same record with an empty `mount`. Throws what `lsblk` threw (the device manager keeps the cards it has).
   */
  async list(): Promise<VolumeInfo[]> {
    const blockdevices = blockdevicesOf(await this.lsblk());
    // A lsblk with no mount column cannot say which disk is the system's, nor what is mounted: nothing is offered.
    if (blockdevices.length > 0 && !hasMountField(blockdevices)) {
      this.say('nomounts', 'volumes: lsblk lists no mount points (util-linux older than 2.37?), so a disk the system uses cannot be told from a card and no card is offered');
      return [];
    }
    const candidates = parseLsblk({ blockdevices }, { mountRoot: EVERY_MOUNT });
    const facts = factsOf(blockdevices);
    const volumes = await Promise.all(candidates.map((candidate) => this.volumeOf(candidate, facts.get(candidate.devPath))));
    return volumes.filter((volume): volume is VolumeInfo => volume !== undefined);
  }

  /** Whether the volume the lister gave is still in its node, mounted where it was: asked before a session is opened on it. */
  async confirm(_mount: string, listed: VolumeInfo): Promise<VolumeStanding> {
    let now: VolumeInfo[];
    try {
      now = await this.list();
    } catch {
      return 'unknown';
    }
    const same = now.find((volume) => volume.devPath === listed.devPath);
    return same?.id === listed.id && same?.mount === listed.mount ? 'same' : 'changed';
  }

  /** The record of one candidate, or undefined when it is never offered. */
  private async volumeOf(candidate: BlockCandidate, facts: Facts | undefined): Promise<VolumeInfo | undefined> {
    const { devPath, fstype } = candidate;
    if (facts === undefined || facts.system) return undefined;
    if (fstype === ENCRYPTED_FSTYPE) {
      this.say(`${devPath}|luks`, `volumes: ${devPath} is encrypted; AIM does not read an encrypted volume, so it is not offered as a card`);
      return undefined;
    }
    // No file system, and nothing mounted from it: a blank partition, a swap area, a RAID or LVM member.
    if ((fstype === undefined && facts.mounts.length === 0) || (fstype !== undefined && NOT_A_FILESYSTEM.has(fstype))) return undefined;
    const record = this.recordOf(candidate);
    if (facts.mounts.length === 0) return record;
    const mount = await this.firstReadable(facts.mounts);
    if (mount === undefined) {
      this.say(`${devPath}|unreadable`, `volumes: ${devPath} is mounted at ${facts.mounts.join(', ')}, which AIM cannot read, so it is not offered as a card`);
      return undefined;
    }
    return { ...record, mount };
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

/** The lister of the volumes a Linux desktop mounted. It has no `eject` yet: the source answers what it answers where a lister cannot eject. */
export function linuxLister(deps: LinuxListerDeps): VolumeLister & Required<Pick<VolumeLister, 'confirm'>> {
  return new LinuxLister(deps);
}
