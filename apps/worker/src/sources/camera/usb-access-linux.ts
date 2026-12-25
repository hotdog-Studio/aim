import { constants } from 'node:fs';
import { access, readFile, readdir, readlink } from 'node:fs/promises';
import { BusyError } from '@aim/core/plugins';
import { messageOf } from '../../errors.ts';
import { commandExists } from '../../sys.ts';
import type { Runner } from '../../sys.ts';
import { CameraAccessError } from './transport.ts';

/*
 * What a Linux desktop adds to a camera claim that failed: the desktop's own file manager (gvfs) mounts a camera it sees and holds its USB
 * interface, so gphoto2 cannot claim it. This file knows the camera's node, whether the user may use that node, how to ask the desktop to let go,
 * and which program still holds the node. It reads and runs through what it is given (`UsbDeps`), reads no platform of its own, and runs nothing as
 * another user: the one-time fix for a node the user may not use is a rule the person adds themselves, written in AIM's docs.
 */

/** What is said when the user may not read and write the camera's node (the fix is a udev rule, which is not AIM's to write). */
export const ACCESS_REFUSED_MESSAGE =
  'AIM cannot open the camera: this system does not let your user use it. The one-time fix is in AIM\'s docs: deploy, "Cameras on Linux".';

/** The program that has the camera's node open. */
export interface Holder {
  pid: number;
  program: string;
}

/** What is said when another program holds the camera even after the desktop let go. */
export const holderMessage = ({ pid, program }: Holder): string => `AIM cannot open the camera: ${program} (pid ${pid}) is using it. Close that program and try again.`;

/** gphoto2's `usb:BBB,DDD`: the bus and the device, up to three digits each. */
const USB_PORT = /^usb:(\d{1,3}),(\d{1,3})$/;

/** The device node of a gphoto2 USB port (`usb:001,004` is `/dev/bus/usb/001/004`), or undefined for any other port. */
export function usbNodeOf(portKey: string): string | undefined {
  const match = USB_PORT.exec(portKey);
  return match === null ? undefined : `/dev/bus/usb/${match[1]!.padStart(3, '0')}/${match[2]!.padStart(3, '0')}`;
}

/** The kinds of mount the desktop's file manager makes of a camera: PTP (`gphoto2://`) and MTP (`mtp://`). */
const CAMERA_MOUNTS = ['gphoto2://', 'mtp://'];

/**
 * How long a camera that stayed held after the desktop let go is remembered as held. A USB camera that has never answered is asked at every poll, and each
 * ask would run `gio` and search every process again: within this time the same answer is given after the one claim that is always made.
 */
const STILL_HELD_MS = 30_000;

/** `gio` may be slow to answer while the desktop's volume service starts: a bound, so a stuck one cannot stall a poll. */
const GIO_TIMEOUT_MS = 15_000;

/** A camera mount the desktop has: its address, and the USB node its volume names when `gio mount -li` printed one. */
interface CameraMount {
  uri: string;
  device: string | undefined;
}

/** The bus and device of a mount's address in gvfs's older form, `gphoto2://[usb:001,004]/`. */
const USB_IN_ADDRESS = /\[(usb:\d{1,3},\d{1,3})\]/;

/** The `unix-device: '/dev/bus/usb/001/004'` line of a volume's ids. */
const UNIX_DEVICE = /^unix-device:\s*'([^']*)'/;

/**
 * What `gio mount -li` printed, as the camera mounts: each `Mount(N): <name> -> <uri>` line whose address is a camera's and is one word, with the
 * `unix-device` of the volume it is nested under (an indented `Mount` line belongs to the volume above it; a `Mount` line at the left edge has none).
 */
function cameraMountsOf(listing: string): CameraMount[] {
  const mounts = new Map<string, CameraMount>();
  let device: string | undefined;
  for (const raw of listing.split(/\r?\n/)) {
    const line = raw.trimStart();
    if (line.startsWith('Drive(') || line.startsWith('Volume(')) device = undefined;
    const named = UNIX_DEVICE.exec(line)?.[1];
    if (named !== undefined) device = named;
    if (!line.startsWith('Mount(') || !line.includes(' -> ')) continue;
    const uri = line.slice(line.lastIndexOf(' -> ') + 4).trim();
    if (!CAMERA_MOUNTS.some((scheme) => uri.startsWith(scheme)) || /[\s\p{Cc}]/u.test(uri)) continue;
    if (!mounts.has(uri)) mounts.set(uri, { uri, device: raw.length > line.length ? device : undefined });
  }
  return [...mounts.values()];
}

/** The USB node a camera mount is on, or undefined when neither its volume nor its address says: then it cannot be told which camera it is. */
const nodeOfMount = (mount: CameraMount): string | undefined => {
  if (mount.device !== undefined) return mount.device;
  const port = USB_IN_ADDRESS.exec(mount.uri)?.[1];
  return port === undefined ? undefined : usbNodeOf(port);
};

/** What the camera's recovery reads and runs: every real thing behind a seam, so a test gives it written answers. */
export interface UsbDeps {
  run: Runner;
  /** Whether `gio` can be found (the tool resolver). */
  gioFound: () => Promise<boolean>;
  /** `fs.access`: rejects when the user may not do `mode` on `file`. */
  access: (file: string, mode: number) => Promise<void>;
  readdir: (dir: string) => Promise<string[]>;
  readlink: (file: string) => Promise<string>;
  readFile: (file: string) => Promise<string>;
  /** The worker's own pid, which never counts as a holder. */
  ownPid: number;
  /** The clock `STILL_HELD_MS` is judged by (default `Date.now`). */
  now?: () => number;
  log?: (line: string) => void;
}

/**
 * The recovery of a camera claim on a Linux desktop. Only the camera's USB port has a node; any other port is left as it is.
 */
export class UsbRelease {
  private readonly deps: UsbDeps;
  /** By node: when a camera was last found still held after the desktop let go, and the error that was given then. */
  private readonly stillHeld = new Map<string, { at: number; error: unknown }>();
  /** The mounts already said to be left alone, so a camera that stays held says each once. */
  private readonly unmatchedSaid = new Set<string>();

  constructor(deps: UsbDeps) {
    this.deps = deps;
  }

  /**
   * `call` is a claim of the camera on gphoto2's port `portKey` (a gphoto2 call); `busy` tells whether a failure of it is "another program holds the
   * camera". A failure of a USB camera is judged in this order: a node the user may not use gives `CameraAccessError`, with no release and no second try
   * (an access problem does not always read as busy); a busy failure asks the desktop to let go and tries once more (with no `gio` found: no release and no
   * second try); a busy failure that stays (the second, or the first when there was no try) names the holder when one is found (`BusyError` with its message).
   * Every other failure is given as it was.
   */
  async claim<T>(portKey: string, call: () => Promise<T>, busy: (failure: unknown) => boolean): Promise<T> {
    const node = usbNodeOf(portKey);
    try {
      const answer = await call();
      if (node !== undefined) this.stillHeld.delete(node);
      return answer;
    } catch (firstError) {
      if (node === undefined) throw firstError;
      return await this.recover(node, firstError, call, busy);
    }
  }

  private async recover<T>(node: string, first: unknown, call: () => Promise<T>, busy: (failure: unknown) => boolean): Promise<T> {
    if (await this.accessRefused(node)) throw new CameraAccessError(ACCESS_REFUSED_MESSAGE, { cause: first });
    if (!busy(first)) throw first;
    const recent = this.stillHeld.get(node);
    if (recent !== undefined && (this.deps.now ?? Date.now)() - recent.at < STILL_HELD_MS) throw recent.error ?? first;
    // With no `gio` there is nothing to let go of and no second try: the first failure is the one still refused.
    if (!(await this.letGo(node))) throw await this.stillHeldBy(node, first, busy);
    try {
      const answer = await call();
      this.stillHeld.delete(node);
      return answer;
    } catch (secondError) {
      throw await this.stillHeldBy(node, secondError, busy);
    }
  }

  /** What a claim that stayed refused is: when it is busy, the `BusyError` that names the holder (else `failure` as it was), remembered for `STILL_HELD_MS`. */
  private async stillHeldBy(node: string, failure: unknown, busy: (failure: unknown) => boolean): Promise<unknown> {
    if (!busy(failure)) return failure;
    const holder = await this.holder(node);
    const given = holder === undefined ? failure : new BusyError(holderMessage(holder));
    this.stillHeld.set(node, { at: (this.deps.now ?? Date.now)(), error: holder === undefined ? undefined : given });
    return given;
  }

  /** Whether the system refuses the user read and write on the node (a permission or an ownership refusal; a node that is gone is not one). */
  async accessRefused(node: string): Promise<boolean> {
    try {
      await this.deps.access(node, constants.R_OK | constants.W_OK);
      return false;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return code === 'EACCES' || code === 'EPERM';
    }
  }

  /**
   * Asks the desktop to let go of the camera on `node`, and of no other: `gio mount -li` lists the mounts with the USB node of each one's volume, and
   * `gio mount -u <uri>` unmounts the `gphoto2://` and `mtp://` ones that are on `node` (by the volume's `unix-device`, else by the `[usb:BBB,DDD]` of the
   * address). A phone or another camera the desktop has open stays open. A camera mount whose node cannot be told either way is left alone and said once
   * in the log. A failure of `gio` is logged, never thrown. Resolves to whether a second try is worth making: only when `gio` was found.
   */
  async letGo(node: string): Promise<boolean> {
    if (!(await this.deps.gioFound())) return false;
    const mounts = await this.mounted();
    const mine = mounts.filter((mount) => nodeOfMount(mount) === node);
    for (const mount of mounts.filter((m) => nodeOfMount(m) === undefined)) this.sayLeftAlone(mount.uri);
    await Promise.all(mine.map((mount) => this.unmount(mount.uri)));
    return true;
  }

  private sayLeftAlone(uri: string): void {
    if (this.unmatchedSaid.has(uri)) return;
    this.unmatchedSaid.add(uri);
    this.deps.log?.(`ptp: the desktop has ${uri} mounted and AIM cannot tell which camera it is, so it is left alone`);
  }

  private async mounted(): Promise<CameraMount[]> {
    try {
      return cameraMountsOf((await this.deps.run('gio', ['mount', '-li'], { env: { LC_ALL: 'C' }, timeoutMs: GIO_TIMEOUT_MS })).stdout);
    } catch (e) {
      this.deps.log?.(`ptp: gio could not list the desktop's mounts: ${messageOf(e)}`);
      return [];
    }
  }

  private async unmount(uri: string): Promise<void> {
    try {
      await this.deps.run('gio', ['mount', '-u', uri], { env: { LC_ALL: 'C' }, timeoutMs: GIO_TIMEOUT_MS });
    } catch (e) {
      this.deps.log?.(`ptp: gio could not unmount ${uri}: ${messageOf(e)}`);
    }
  }

  /**
   * The program that has `node` open: the first by pid (the worker's own never counts) of the processes with a link to it in `/proc/<pid>/fd` that this
   * user may read, named by `/proc/<pid>/comm`. Reads only; undefined when nobody is found.
   */
  async holder(node: string): Promise<Holder | undefined> {
    const names = await this.deps.readdir('/proc').catch(() => [] as string[]);
    const pids = names
      .filter((name) => /^\d{1,10}$/.test(name))
      .map(Number)
      .filter((pid) => pid !== this.deps.ownPid)
      .toSorted((a, b) => a - b);
    const holds = await Promise.all(pids.map((pid) => this.holds(pid, node)));
    const holders = pids.filter((_, i) => holds[i]);
    const programs = await Promise.all(holders.map((pid) => this.programOf(pid)));
    const found = programs.findIndex((program) => program !== undefined);
    return found < 0 ? undefined : { pid: holders[found]!, program: programs[found]! };
  }

  /** Whether process `pid` has `node` open. A process that ended, or whose descriptors this user may not read, does not. */
  private async holds(pid: number, node: string): Promise<boolean> {
    const dir = `/proc/${pid}/fd`;
    const fds = await this.deps.readdir(dir).catch(() => [] as string[]);
    const links = await Promise.all(fds.map((fd) => this.deps.readlink(`${dir}/${fd}`).catch(() => undefined)));
    return links.includes(node);
  }

  /** The name the kernel keeps for process `pid`, trimmed; undefined when it cannot be read, is blank, or holds a control character (it goes into a sentence). */
  private async programOf(pid: number): Promise<string | undefined> {
    const comm = (await this.deps.readFile(`/proc/${pid}/comm`).catch(() => '')).trim();
    return comm === '' || /\p{Cc}/u.test(comm) ? undefined : comm;
  }
}

/** The recovery over the worker's own runner, tool resolver and file system. */
export function usbReleaseOver(run: Runner, log?: (line: string) => void): UsbRelease {
  return new UsbRelease({
    run,
    gioFound: () => commandExists('gio'),
    access: (file, mode) => access(file, mode),
    readdir: (dir) => readdir(dir),
    readlink: (file) => readlink(file),
    readFile: (file) => readFile(file, 'utf8'),
    ownPid: process.pid,
    log,
  });
}
