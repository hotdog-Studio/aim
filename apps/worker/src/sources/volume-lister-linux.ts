// The Linux volume lister, for the `volumes` card source of a Linux desktop: the removable filesystems the desktop has mounted (and the cards
// present that nobody mounted), read from `lsblk`, and, for a card nobody mounted, the desktop's disk service asked to mount it read-only and,
// later, to unmount it. CARD SAFETY: the only programs run are `lsblk` and, through `udisks.ts`, `udisksctl mount` and `udisksctl unmount`
// of one device node, all through the injected runner; each mount point is opened for LISTING (never for writing) to learn whether the process
// can read it. Nothing is signalled, nothing is powered off, and a mount AIM did not make is never undone by a close.
import fs from 'node:fs';
import type { EjectResult, SourceRunner } from '@aim/core/plugins';
import { isRecord } from '@aim/core/util';
import { ROOT_STAT_TIMEOUT_MS, boundedStat } from '../fsutil.ts';
import type { StatTimer } from '../fsutil.ts';
import { devPathOf, hasMountField, mountsOf, parseLsblk, runLsblk, volumeIdFor } from '../lsblk.ts';
import type { BlockCandidate, MountColumn, Raw } from '../lsblk.ts';
import { isWithinRoot } from '../root-compare.ts';
import { MOUNTABLE_FSTYPES } from './block.ts';
import { CANNOT_FIND_MESSAGE, CANNOT_READ_MESSAGE, DESKTOP_MOUNT_UNREADABLE_MESSAGE, EJECT_NO_ANSWER_MESSAGE_LINUX, mountRefusal, udisksMount, udisksUnmount, unmountRefusal } from './udisks.ts';
import type { VolumeInfo, VolumeLister, VolumeStanding } from './volume-lister.ts';
import { EJECT_CHANGED_MESSAGE } from './volume-lister-win.ts';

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

/**
 * What the lister needs to know of a node besides the card fields: where it is mounted, where the other nodes of its disk are, and whether its
 * whole disk is the system's.
 */
interface Facts {
  mounts: string[];
  diskMounts: string[];
  system: boolean;
}

/** The absolute mount points of `node` alone. */
const absoluteMountsOf = (node: Raw): string[] => mountsOf(node).filter((m) => m.startsWith('/'));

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
    for (const node of nodes) {
      const mounts = absoluteMountsOf(node);
      const diskMounts = [...new Set(nodes.filter((other) => other !== node).flatMap((other) => absoluteMountsOf(other)))].filter((m) => !mounts.includes(m));
      facts.set(devPathOf(node), { mounts, diskMounts, system });
    }
  }
  return facts;
}

/** One lsblk listing as the lister reads it: the nodes that can be cards, and the facts of every node by device node. */
interface Snapshot {
  candidates: BlockCandidate[];
  facts: Map<string, Facts>;
}

/** What one device node is now: not in the listing, there but not a card AIM offers, or a card (its id, and whether anything has it mounted). */
type NodeStanding = { kind: 'absent' } | { kind: 'other' } | { kind: 'card'; id: string | undefined; mounted: boolean };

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

class LinuxLister implements Required<VolumeLister> {
  private mountColumn: MountColumn = 'plural';
  /** The cards AIM mounted, by device node, with the id each had: only these are unmounted when a session closes. */
  private readonly madeByAim = new Map<string, string>();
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
    const snapshot = await this.snapshot();
    if (snapshot === undefined) return [];
    const { candidates, facts } = snapshot;
    const volumes = await Promise.all(candidates.map((candidate) => this.volumeOf(candidate, facts.get(candidate.devPath))));
    return volumes.filter((volume): volume is VolumeInfo => volume !== undefined);
  }

  /**
   * One lsblk listing read as a tree: the nodes that can be cards, and the facts of every node. It is the part of `list` that does not ask whether a
   * mount can be read, so `eject` and `release` can decide from what is mounted, not from what AIM can open just now. Undefined when lsblk lists no
   * mount points: it cannot say which disk is the system's, nor what is mounted, so nothing is offered. Throws what `lsblk` threw.
   */
  private async snapshot(): Promise<Snapshot | undefined> {
    const blockdevices = blockdevicesOf(await this.lsblk());
    if (blockdevices.length > 0 && !hasMountField(blockdevices)) {
      this.say('nomounts', 'volumes: lsblk lists no mount points (util-linux older than 2.37?), so a disk the system uses cannot be told from a card and no card is offered');
      return undefined;
    }
    return { candidates: parseLsblk({ blockdevices }, { mountRoot: EVERY_MOUNT, builtInSlots: true }), facts: factsOf(blockdevices) };
  }

  /**
   * What the node `node` is now, from the raw listing and not from the offered list (which leaves out a card that is mounted where AIM cannot
   * read it just now): not there at all, there but not a card AIM offers, or a card with its id and whether anything has it mounted. Undefined when
   * lsblk cannot say; throws what `lsblk` threw.
   */
  private async standingOf(node: string): Promise<NodeStanding | undefined> {
    const snapshot = await this.snapshot();
    if (snapshot === undefined) return undefined;
    const facts = snapshot.facts.get(node);
    if (facts === undefined) return { kind: 'absent' };
    const candidate = snapshot.candidates.find((c) => c.devPath === node);
    if (candidate === undefined || !this.offerable(candidate, facts)) return { kind: 'other' };
    return { kind: 'card', id: volumeIdFor(candidate), mounted: facts.mounts.length > 0 };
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

  /**
   * Asks the desktop's disk service to mount `volume` read-only (udisks, through the runner), then reads where it was mounted from a FRESH lsblk
   * listing of the node, never from udisksctl's text, and requires that the node still holds this card and that the process can read the mount. A node
   * the desktop had already mounted is read where it is and is not AIM's to unmount. When the card cannot be found, read or told from another after
   * AIM mounted it, that mount is undone before this rejects.
   */
  async mount(volume: VolumeInfo): Promise<string> {
    const node = volume.devPath;
    if (node === undefined) throw new Error('This card has no device node, so AIM cannot mount it.');
    const outcome = await udisksMount(this.deps.run, node);
    if (!outcome.ok) throw new Error(mountRefusal(outcome));
    if (outcome.made) this.madeByAim.set(node, volume.id ?? '');
    const found = await this.nodeNow(node);
    if (found !== undefined && found.mount !== '' && volume.id !== undefined && found.id !== volume.id) {
      if (outcome.made) await this.undo(node);
      throw new Error(`The card in ${node} has changed since it was listed`);
    }
    if (found === undefined || found.mount === '') {
      if (outcome.made) await this.undo(node);
      throw new Error(outcome.made ? CANNOT_READ_MESSAGE : DESKTOP_MOUNT_UNREADABLE_MESSAGE);
    }
    return found.mount;
  }

  /**
   * Called when the session on `volume` closes. A fresh listing decides: if the node still shows the card AIM mounted there, and it is still
   * mounted, it is unmounted; if the card was pulled, or another card is in the node (and the desktop may have mounted that one), nothing is
   * unmounted and nothing is said. Either way AIM forgets the mount.
   */
  async release(volume: VolumeInfo): Promise<void> {
    const node = volume.devPath;
    const id = node === undefined ? undefined : this.madeByAim.get(node);
    if (node === undefined || id === undefined) return;
    this.madeByAim.delete(node);
    let standing: NodeStanding | undefined;
    try {
      standing = await this.standingOf(node);
    } catch {
      return;
    }
    if (standing?.kind === 'card' && standing.id === id && standing.mounted) await this.undo(node);
  }

  /**
   * Eject is an unmount of this one filesystem, whoever mounted it, and never a power-off: the other cards of a multi-slot reader stay. The
   * volume `listed` can be a poll old, so a fresh listing of the node is taken first and decides, as `confirm` does, from what is mounted and
   * not from what AIM can open: if the listing fails, or cannot say what is mounted, nothing is unmounted and the answer says the slot could not
   * be checked; a node that is gone from the listing, or that holds the same card not mounted, is already ejected and nothing is run; a node
   * that holds another card, or no card AIM offers any more, is refused as a changed card and is never unmounted; the same card, mounted
   * anywhere (readable by AIM or not), is unmounted. AIM forgets its own mount only when the eject goes ahead. It never rejects: a rejection
   * would read as another system's wording.
   */
  async eject(_mount: string, listed?: VolumeInfo): Promise<EjectResult> {
    if (listed?.devPath === undefined) return { ejected: false, reason: 'in_use', message: CANNOT_FIND_MESSAGE };
    const node = listed.devPath;
    let standing: NodeStanding | undefined;
    try {
      standing = await this.standingOf(node);
    } catch {
      standing = undefined;
    }
    if (standing === undefined) return { ejected: false, reason: 'in_use', message: EJECT_NO_ANSWER_MESSAGE_LINUX };
    if (standing.kind === 'other' || (standing.kind === 'card' && standing.id !== listed.id)) return { ejected: false, reason: 'in_use', message: EJECT_CHANGED_MESSAGE };
    this.madeByAim.delete(node);
    if (standing.kind === 'absent' || !standing.mounted) return { ejected: true };
    const outcome = await udisksUnmount(this.deps.run, node);
    return outcome.ok ? { ejected: true } : { ejected: false, reason: 'in_use', message: unmountRefusal(outcome) };
  }

  /** What a fresh listing shows of `node`, or undefined (the card is gone, not offered, or lsblk did not answer). */
  private async nodeNow(node: string): Promise<VolumeInfo | undefined> {
    try {
      return (await this.list()).find((volume) => volume.devPath === node);
    } catch {
      return undefined;
    }
  }

  /** Unmounts a node AIM mounted and forgets it, whatever the answer; a refusal is said once in the log. */
  private async undo(node: string): Promise<void> {
    this.madeByAim.delete(node);
    const outcome = await udisksUnmount(this.deps.run, node);
    if (!outcome.ok) this.say(`${node}|unmount`, `volumes: ${node} was mounted by AIM and is not unmounted: ${unmountRefusal(outcome)}`);
  }

  /** The record of one candidate, or undefined when it is never offered. */
  private async volumeOf(candidate: BlockCandidate, facts: Facts | undefined): Promise<VolumeInfo | undefined> {
    const { devPath } = candidate;
    if (facts === undefined || !this.offerable(candidate, facts)) return undefined;
    const record = { ...this.recordOf(candidate), ...(facts.diskMounts.length === 0 ? {} : { diskMounts: facts.diskMounts }) };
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
   * Whether a candidate passes every rule of the offer but the readability of its mounts: not on a system disk, not encrypted, and a file system
   * AIM may mount, whether the desktop mounted it or not (the block source takes no other, and a Linux disk, the ext4 games card of a handheld, is
   * never a card, however its slot reports itself). A node left out because of what it holds is said once in the log.
   */
  private offerable(candidate: BlockCandidate, facts: Facts): boolean {
    const { devPath, fstype } = candidate;
    if (facts.system) return false;
    if (fstype === ENCRYPTED_FSTYPE) {
      this.say(`${devPath}|luks`, `volumes: ${devPath} is encrypted; AIM does not read an encrypted volume, so it is not offered as a card`);
      return false;
    }
    if (fstype === undefined || !MOUNTABLE_FSTYPES.has(fstype)) {
      if (facts.mounts.length > 0) this.say(`${devPath}|fstype`, `volumes: ${devPath} holds ${describeFstype(fstype)}, which AIM does not read, so it is not offered as a card`);
      return false;
    }
    return true;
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

  /** lsblk's output; the mount column it settled on is kept for the next call (`runLsblk`: the block source's order). */
  private async lsblk(): Promise<string> {
    const answer = await runLsblk(this.deps.run, this.mountColumn);
    this.mountColumn = answer.column;
    return answer.stdout;
  }

  private say(key: string, line: string): void {
    if (this.said.has(key)) return;
    this.said.add(key);
    this.deps.log(line);
  }
}

/** How a log line names the file system of a node it leaves out. */
const describeFstype = (fstype: string | undefined): string => (fstype === undefined ? 'a file system lsblk could not name' : fstype);

/** The lister of the volumes a Linux desktop mounted: it lists them and the cards present that nobody mounted, mounts the latter read-only, and ejects. */
export function linuxLister(deps: LinuxListerDeps): Required<VolumeLister> {
  return new LinuxLister(deps);
}
