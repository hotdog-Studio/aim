import { isRecord } from '@aim/core/util';
import { messageOf } from './errors.ts';

/** Arguments for `lsblk`; the columns are exactly what `parseLsblk` reads. */
export const LSBLK_ARGS = [
  '-J',
  '-b',
  '-o',
  'NAME,PATH,TYPE,FSTYPE,LABEL,UUID,SIZE,RM,HOTPLUG,TRAN,VENDOR,MODEL,MOUNTPOINTS',
];

/**
 * `MOUNTPOINTS` needs util-linux 2.37. What the block source asks when lsblk does not know it: the singular `MOUNTPOINT` (one mount
 * per device, which `parseLsblk` reads too: a partial own-disk skip), and when it does not know that either, neither. The own-disk
 * skip is off then (fails safe: every device is a card, as before).
 */
export const LSBLK_ARGS_ONE_MOUNT = LSBLK_ARGS.map((arg) => arg.replace(',MOUNTPOINTS', ',MOUNTPOINT'));
export const LSBLK_ARGS_NO_MOUNTS = LSBLK_ARGS.map((arg) => arg.replace(',MOUNTPOINTS', ''));

/** lsblk's mount column, as far as this lsblk knows it: the plural (util-linux 2.37+), the singular, or none. */
export type MountColumn = 'plural' | 'singular' | 'none';
export const LSBLK_ARGS_BY_COLUMN: Record<MountColumn, string[]> = { plural: LSBLK_ARGS, singular: LSBLK_ARGS_ONE_MOUNT, none: LSBLK_ARGS_NO_MOUNTS };
/** What to try when lsblk says "unknown column" for the current one. */
export const NEXT_MOUNT_COLUMN: Partial<Record<MountColumn, MountColumn>> = { plural: 'singular', singular: 'none' };
/** lsblk's complaint about a column it lacks is matched in English, so lsblk runs in the C locale. */
export const LSBLK_ENV = { LC_ALL: 'C' };
/** lsblk reads sysfs and the udev database: milliseconds, unless the system is wedged. The bound of every lsblk call. */
export const LSBLK_TIMEOUT_MS = 5_000;

/** The part of a runner `runLsblk` uses (the worker's `Runner` and the sources' `SourceRunner` both fit). */
export type LsblkRunner = (cmd: string, args: string[], opts: { timeoutMs: number; env: Record<string, string> }) => Promise<{ stdout: string }>;

/**
 * Runs `lsblk` alone, in the C locale and bounded, with the columns of `column`. A lsblk that does not know that mount column (it says "unknown column")
 * is asked again with the next one (`NEXT_MOUNT_COLUMN`). Answers the output and the column it settled on, which the caller keeps for its next call;
 * any other failure, and an unknown column when none is left, is thrown as it is.
 */
export async function runLsblk(run: LsblkRunner, column: MountColumn): Promise<{ stdout: string; column: MountColumn }> {
  try {
    const { stdout } = await run('lsblk', LSBLK_ARGS_BY_COLUMN[column], { timeoutMs: LSBLK_TIMEOUT_MS, env: LSBLK_ENV });
    return { stdout, column };
  } catch (error) {
    const next = NEXT_MOUNT_COLUMN[column];
    if (next === undefined || !messageOf(error).includes('unknown column')) throw error;
    return runLsblk(run, next);
  }
}

export interface BlockCandidate {
  devPath: string;
  name: string;
  type: string;
  fstype?: string;
  label?: string;
  uuid?: string;
  size: number;
  tran?: string;
  hotplug: boolean;
  rm: boolean;
  vendor?: string;
  model?: string;
}

/** lsblk prints rm/hotplug as booleans or "1"/"0" depending on version. */
export function normalizeBool(v: unknown): boolean {
  return v === true || v === 1 || v === '1' || v === 'true';
}

export type Raw = Record<string, unknown>;

/** The device node of an lsblk node: its `path` column, else `/dev/<name>`. */
export function devPathOf(node: Raw): string {
  if (typeof node.path === 'string' && node.path !== '') return node.path;
  return `/dev/${typeof node.name === 'string' ? node.name : ''}`;
}

interface Inherited {
  tran: unknown;
  hotplug: unknown;
  rm: unknown;
  vendor: unknown;
  model: unknown;
}

function present(v: unknown): boolean {
  return v !== null && v !== undefined;
}

/** A trimmed non-empty string, or undefined. */
function text(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t === '' ? undefined : t;
}

function toSize(v: unknown): number {
  if (typeof v === 'number' || typeof v === 'string') {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

/**
 * Whether a node of a loop device (with allowLoop) may hold a card's filesystem: a partition, or the
 * loop itself unless it holds partitions (those are the candidates then). Its type is not needed,
 * as for any partition: without a udev database (a container that does not bind /run/udev) lsblk
 * cannot name a filesystem and reports FSTYPE null, while blkid, which reads the device, can, and
 * BlockSource drops a candidate blkid finds no filesystem on.
 */
function loopShape(type: string, fstype: string | undefined, partitioned: boolean): boolean {
  if (type === 'part') return true;
  return type === 'loop' && (fstype !== undefined || !partitioned);
}

/**
 * Whether a node can be a card. Loop images carry no usb/rm/hotplug flags, so with allowLoop they are kept
 * regardless; any other device must be a partition (or a disk holding a filesystem) that is removable.
 */
function isCandidate(n: { isLoop: boolean; allowLoop: boolean; type: string; fstype: string | undefined; partitioned: boolean; removable: boolean }): boolean {
  if (n.isLoop) return n.allowLoop && loopShape(n.type, n.fstype, n.partitioned);
  const shape = n.type === 'part' || (n.type === 'disk' && n.fstype !== undefined);
  return shape && n.removable;
}

/** Whether `mountpoint` is `root` or lies under it. */
function isUnder(mountpoint: string, root: string): boolean {
  const base = root.endsWith('/') ? root.slice(0, -1) : root;
  return mountpoint === base || mountpoint.startsWith(`${base}/`);
}

/** The mount points lsblk lists for one node: `mountpoints` (util-linux 2.37+, null for none) or the older single `mountpoint`. */
export function mountsOf(node: Raw): string[] {
  const listed = Array.isArray(node.mountpoints) ? node.mountpoints : [node.mountpoint];
  return listed.filter((m): m is string => typeof m === 'string' && m !== '');
}

/**
 * The first mount of the worker's own that `node` or anything below it backs, or undefined: a mount point
 * lsblk lists (it reads the worker's own `/proc/self/mountinfo`, bind mounts included, so `/config` and
 * `/import` show their source device), except one under `mountRoot`, where AIM mounts its own cards.
 */
function ownMountOf(node: unknown, mountRoot: string | undefined): string | undefined {
  if (!isRecord(node)) return undefined;
  const own = mountsOf(node).find((m) => mountRoot === undefined || !isUnder(m, mountRoot));
  if (own !== undefined) return own;
  if (!Array.isArray(node.children)) return undefined;
  for (const child of node.children) {
    const found = ownMountOf(child, mountRoot);
    if (found !== undefined) return found;
  }
  return undefined;
}

export interface ParseLsblkOptions {
  allowLoop?: boolean;
  /** Where AIM mounts its cards: a mount under it is the worker's card, not a disk it uses. */
  mountRoot?: string;
  /** Called for each candidate left out because its disk backs one of the worker's own mounts. */
  onOwn?: (devPath: string, mountpoint: string) => void;
  /** Called once when devices are listed and none of them has a mount point field at all (lsblk older than 2.37): no disk can be told own. */
  onNoMounts?: () => void;
  /**
   * Count a vfat or exfat filesystem on an `mmcblk*` node as removable although its `RM`, `HOTPLUG` and `TRAN` say not: a handheld's
   * built-in card slot (the Steam Deck) reports itself as a fixed disk. Off for the block source, whose cards are unchanged.
   */
  builtInSlots?: boolean;
}

/** The filesystems a built-in card slot's card is taken for (`ParseLsblkOptions.builtInSlots`): the cards a camera writes. */
const BUILT_IN_SLOT_FSTYPES: ReadonlySet<string> = new Set(['vfat', 'exfat']);

/** Whether the slot option is on and `name` is a node of a built-in card slot holding a filesystem such a card has. */
const isBuiltInSlot = (on: boolean | undefined, name: string, fstype: string | undefined): boolean => on === true && name.startsWith('mmcblk') && fstype !== undefined && BUILT_IN_SLOT_FSTYPES.has(fstype);

/** Whether any node of the tree carries a mount point field (`mountpoints`, or the older `mountpoint`), null or not. */
export function hasMountField(nodes: unknown[]): boolean {
  return nodes.some((n) => isRecord(n) && ('mountpoints' in n || 'mountpoint' in n || (Array.isArray(n.children) && hasMountField(n.children))));
}

/**
 * Walks the lsblk tree. Children inherit tran/hotplug/rm/vendor/model from their parent where
 * their own value is null. A disk, or a loop image, one of whose nodes backs a mount of the worker's own (the
 * USB drive behind `/import` or `/config`, a USB-booted system disk) is no card: none of its partitions is
 * returned (`onOwn` hears of each). Throws TypeError when the input is not lsblk JSON.
 */
export function parseLsblk(json: unknown, opts: ParseLsblkOptions = {}): BlockCandidate[] {
  if (!isRecord(json) || !Array.isArray(json.blockdevices)) {
    throw new TypeError('lsblk output is not an object with a blockdevices array');
  }
  const out: BlockCandidate[] = [];
  if (json.blockdevices.length > 0 && !hasMountField(json.blockdevices)) opts.onNoMounts?.();
  const visit = (node: unknown, parent: Inherited | null, inLoop: boolean, own: string | undefined): void => {
    if (!isRecord(node)) return;
    const pick = (key: keyof Inherited): unknown =>
      present(node[key]) ? node[key] : parent?.[key];
    const inherited: Inherited = {
      tran: pick('tran'),
      hotplug: pick('hotplug'),
      rm: pick('rm'),
      vendor: pick('vendor'),
      model: pick('model'),
    };
    const type = typeof node.type === 'string' ? node.type : '';
    const name = typeof node.name === 'string' ? node.name : '';
    const fstype = text(node.fstype);
    const tran = text(inherited.tran);
    const hotplug = normalizeBool(inherited.hotplug);
    const rm = normalizeBool(inherited.rm);

    const isLoop = inLoop || type === 'loop';
    const partitioned = Array.isArray(node.children) && node.children.length > 0;
    const removable = tran === 'usb' || hotplug || rm || isBuiltInSlot(opts.builtInSlots, name, fstype);
    const keep = isCandidate({ isLoop, allowLoop: opts.allowLoop === true, type, fstype, partitioned, removable });
    const devPath = devPathOf(node);
    if (keep && own !== undefined) {
      opts.onOwn?.(devPath, own);
    } else if (keep) {
      out.push({
        devPath,
        name,
        type,
        fstype,
        label: text(node.label),
        uuid: text(node.uuid),
        size: toSize(node.size),
        tran,
        hotplug,
        rm,
        vendor: text(inherited.vendor),
        model: text(inherited.model),
      });
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child, inherited, isLoop, own);
    }
  };
  for (const dev of json.blockdevices) visit(dev, null, false, ownMountOf(dev, opts.mountRoot));
  return out;
}

/** Filesystem UUID when there is one, else label plus size. The Windows card reader forms its ids through this too, so a card has one id on both systems. */
export function volumeIdFor(c: Pick<BlockCandidate, 'uuid' | 'label' | 'size'>): string {
  return c.uuid ?? `${c.label ?? 'nolabel'}-${c.size}`;
}

/** Parses `blkid -o export` output (KEY=VALUE lines) for the fields lsblk may omit. */
export function parseBlkidExport(stdout: string): {
  fstype?: string;
  uuid?: string;
  label?: string;
} {
  const result: { fstype?: string; uuid?: string; label?: string } = {};
  for (const line of stdout.split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq);
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"'))
      value = value.slice(1, -1);
    if (value === '') continue;
    if (key === 'TYPE') result.fstype = value;
    else if (key === 'UUID') result.uuid = value;
    else if (key === 'LABEL') result.label = value;
  }
  return result;
}
