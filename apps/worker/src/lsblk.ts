/** Arguments for `lsblk`; the columns are exactly what `parseLsblk` reads. */
export const LSBLK_ARGS = [
  '-J',
  '-b',
  '-o',
  'NAME,PATH,TYPE,FSTYPE,LABEL,UUID,SIZE,RM,HOTPLUG,TRAN,VENDOR,MODEL',
];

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

type Raw = Record<string, unknown>;

interface Inherited {
  tran: unknown;
  hotplug: unknown;
  rm: unknown;
  vendor: unknown;
  model: unknown;
}

function isRecord(v: unknown): v is Raw {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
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
 * Walks the lsblk tree. Children inherit tran/hotplug/rm/vendor/model from their parent where
 * their own value is null. Throws TypeError when the input is not lsblk JSON.
 */
export function parseLsblk(json: unknown, opts: { allowLoop?: boolean } = {}): BlockCandidate[] {
  if (!isRecord(json) || !Array.isArray(json.blockdevices)) {
    throw new TypeError('lsblk output is not an object with a blockdevices array');
  }
  const out: BlockCandidate[] = [];
  const visit = (node: unknown, parent: Inherited | null, inLoop: boolean): void => {
    if (!isRecord(node)) return;
    const pick = (key: keyof Inherited): unknown =>
      present(node[key]) ? node[key] : parent?.[key];
    const own: Inherited = {
      tran: pick('tran'),
      hotplug: pick('hotplug'),
      rm: pick('rm'),
      vendor: pick('vendor'),
      model: pick('model'),
    };
    const type = typeof node.type === 'string' ? node.type : '';
    const name = typeof node.name === 'string' ? node.name : '';
    const fstype = text(node.fstype);
    const tran = text(own.tran);
    const hotplug = normalizeBool(own.hotplug);
    const rm = normalizeBool(own.rm);

    const isLoop = inLoop || type === 'loop';
    const shape = type === 'part' || (type === 'disk' && fstype !== undefined);
    const removable = tran === 'usb' || hotplug || rm;
    // Loop images carry no usb/rm/hotplug flags, so with allowLoop they are kept regardless.
    const keep = isLoop
      ? opts.allowLoop === true && loopShape(type, fstype, Array.isArray(node.children) && node.children.length > 0)
      : shape && removable;
    if (keep) {
      out.push({
        devPath: typeof node.path === 'string' && node.path !== '' ? node.path : `/dev/${name}`,
        name,
        type,
        fstype,
        label: text(node.label),
        uuid: text(node.uuid),
        size: toSize(node.size),
        tran,
        hotplug,
        rm,
        vendor: text(own.vendor),
        model: text(own.model),
      });
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child, own, isLoop);
    }
  };
  for (const dev of json.blockdevices) visit(dev, null, false);
  return out;
}

/** Filesystem UUID when there is one, else label plus size. */
export function volumeIdFor(c: BlockCandidate): string {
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
