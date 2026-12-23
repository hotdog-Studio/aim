// A pretend Linux desktop for the card reader tests: an lsblk tree (the written fixtures of test/fixtures/lsblk) and a `udisksctl` that mounts and
// unmounts the nodes of it, so the lister and the source run over a machine whose mount points change when a request succeeds. Every answer
// of udisksctl is written from udisks' documentation (the error names of org.freedesktop.UDisks2.Error), except the line for an unreachable service,
// which is as udisksctl 2.9.4 printed it on a machine with no system bus. Nothing here touches a real disk.
import { readFileSync } from 'node:fs';
import type { SourceRunner } from '@aim/core/plugins';
import { SysError } from '../../src/sys.ts';

export type Tree = { blockdevices: Array<Record<string, unknown>> };

const FIXTURES = new URL('../../../../test/fixtures/lsblk/', import.meta.url);
/** A fresh copy of the lsblk answer in test/fixtures/lsblk/`name`. */
export const fixture = (name: string): Tree => JSON.parse(readFileSync(new URL(name, FIXTURES), 'utf8')) as Tree;

const err = (stderr: string): SysError => new SysError('udisksctl', [], 1, stderr);
export const BUSY = err('Error unmounting /dev/sdb1: GDBus.Error:org.freedesktop.UDisks2.Error.DeviceBusy: target is busy');
export const DENIED = err('Error mounting /dev/sdb1: GDBus.Error:org.freedesktop.UDisks2.Error.NotAuthorizedCanObtain: Not authorized to perform operation');
export const ALREADY = err("Error mounting /dev/sdb1: GDBus.Error:org.freedesktop.UDisks2.Error.AlreadyMounted: Device /dev/sdb1 is already mounted at `/media/alice/CARD'.");
export const NOT_MOUNTED = err("Error unmounting /dev/sdb1: GDBus.Error:org.freedesktop.UDisks2.Error.NotMounted: Device `/dev/sdb1' is not mounted");
export const NO_DAEMON = err('Error connecting to the udisks daemon: Could not connect: No such file or directory');
export const MISSING = new SysError('udisksctl', [], null, 'spawn udisksctl ENOENT', 'udisksctl failed', 'failed');
export const TIMEOUT = new SysError('udisksctl', [], null, '', 'udisksctl timed out', 'timeout');

export interface Call {
  cmd: string;
  args: string[];
}

/** Every node of the tree. */
const nodesOf = (docs: Array<Record<string, unknown>>): Array<Record<string, unknown>> =>
  docs.flatMap((n) => [n, ...nodesOf((n.children as Array<Record<string, unknown>> | undefined) ?? [])]);

export class Desktop {
  readonly tree: Tree;
  readonly calls: Call[] = [];
  /** What the next `udisksctl mount` and `unmount` do: success (undefined), or an error to throw. */
  mountAnswer: Error | undefined;
  unmountAnswer: Error | undefined;
  /** Where a successful mount puts the card. */
  mountPoint = '/run/media/alice/CARD';
  /** The next lsblk fails. */
  lsblkFails = false;
  /** A successful mount that the next lsblk does not show (the desktop did not mount it where lsblk can see). */
  hideMount = false;
  /** lsblk fails from the moment a mount has succeeded. */
  lsblkFailsAfterMount = false;
  /** Fields another card puts in the node the moment a mount has succeeded (a swap in the window). */
  swapAfterMount: Record<string, unknown> | undefined;

  constructor(tree: Tree) {
    this.tree = tree;
  }

  node(path: string): Record<string, unknown> {
    const found = nodesOf(this.tree.blockdevices).find((n) => n.path === path);
    if (found === undefined) throw new Error(`no node ${path}`);
    return found;
  }

  run: SourceRunner = async (cmd, args) => {
    this.calls.push({ cmd, args });
    if (cmd === 'lsblk') return this.lsblk(args);
    if (cmd !== 'udisksctl') throw new Error(`unexpected program ${cmd}`);
    const node = this.node(args[2]!);
    // A node that is mounted already, or not mounted at all, is refused as udisks refuses it, unless the test has set the answer itself.
    const mounted = ((node.mountpoints as Array<string | null> | undefined) ?? []).some((m) => m?.startsWith('/'));
    return args[0] === 'mount' ? this.mount(node, args[2]!, mounted) : this.unmount(node, args[2]!, mounted);
  };

  private lsblk(args: string[]): { stdout: string; stderr: string; code: number } {
    if (this.lsblkFails) throw new SysError('lsblk', args, 1, 'lsblk: failed');
    return { stdout: JSON.stringify(this.tree), stderr: '', code: 0 };
  }

  private mount(node: Record<string, unknown>, path: string, mounted: boolean): { stdout: string; stderr: string; code: number } {
    if (this.mountAnswer !== undefined) throw this.mountAnswer;
    if (mounted) throw ALREADY;
    if (!this.hideMount) node.mountpoints = [this.mountPoint];
    if (this.swapAfterMount !== undefined) Object.assign(node, this.swapAfterMount);
    if (this.lsblkFailsAfterMount) this.lsblkFails = true;
    return { stdout: `Mounted ${path} at ${this.mountPoint}.`, stderr: '', code: 0 };
  }

  private unmount(node: Record<string, unknown>, path: string, mounted: boolean): { stdout: string; stderr: string; code: number } {
    if (this.unmountAnswer !== undefined) throw this.unmountAnswer;
    if (!mounted) throw NOT_MOUNTED;
    node.mountpoints = [null];
    this.lsblkFails = false;
    return { stdout: `Unmounted ${path}.`, stderr: '', code: 0 };
  }

  /** The `udisksctl` calls, in order. */
  udisksCalls = (): Call[] => this.calls.filter((c) => c.cmd === 'udisksctl');
  /** Their verbs, in order. */
  verbs = (): string[] => this.udisksCalls().map((c) => c.args[0]!);
}
