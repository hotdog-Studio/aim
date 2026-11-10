import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { messageOf } from '../../apps/worker/src/errors.ts';
import { mountFsType } from '../../apps/worker/src/sources/block.ts';
import { commandExists, run } from '../../apps/worker/src/sys.ts';

// Loop images for the worker's real block path (apps/worker/src/sources/block.loop.test.ts). They
// need root on Linux, so they are only ever made in the privileged throwaway container of
// `corepack pnpm preflight:loop` (R191). Every command goes through the worker's sys.ts.

/** The filesystems AIM mounts (the block source's allowlist): the loop suite runs its card journey on each. */
export type LoopFs = 'exfat' | 'vfat' | 'ntfs' | 'hfsplus';
/** What an image can be made of: the allowlisted ones, and ext4, which AIM refuses to mount (Task 153, C2-02). */
export type ImageFs = LoopFs | 'ext4';

export interface LoopImage {
  /** The loop device the image is attached to, such as `/dev/loop3`. */
  dev: string;
  /** The image file. */
  img: string;
  /**
   * Pulls the card: lazily unmounts every mount of `dev` (the worker's; `losetup -d` alone only sets
   * AUTOCLEAR on a loop that is mounted), detaches the loop, waits until the kernel has let it go
   * (once a read in flight has closed its file) and deletes the image. Later calls share the first.
   */
  detach(): Promise<void>;
}

export const LOOP_FILESYSTEMS: readonly LoopFs[] = ['exfat', 'vfat', 'ntfs', 'hfsplus'];

/** Root on Linux, with AIM_ALLOW_LOOP=1: in preflight:loop's container, never on a real host. */
export const canLoop = process.platform === 'linux' && process.getuid?.() === 0 && process.env.AIM_ALLOW_LOOP === '1';

/**
 * Whether the loop suite runs: only inside preflight:loop's throwaway container, which alone sets
 * AIM_LOOP_CONTAINER. canLoop alone is not enough: AIM_ALLOW_LOOP is also the production opt-in, and
 * on a host the suite's worker would empty /media/aim, a live AIM's mount root on a card-reader box.
 * Inside that container it must be able to loop, or it throws: an image that lost root (a `USER`,
 * say) fails the run instead of turning it into "6 skipped, PASSED".
 */
export function loopSuiteEnabled(): boolean {
  if ((process.env.AIM_LOOP_CONTAINER ?? '') === '') return false;
  if (canLoop) return true;
  throw new Error(
    `AIM_LOOP_CONTAINER is set but this process cannot use loop devices (it needs Linux, root and ` +
      `AIM_ALLOW_LOOP=1; it has ${process.platform}, uid ${process.getuid?.() ?? 'none'}, ` +
      `AIM_ALLOW_LOOP=${process.env.AIM_ALLOW_LOOP ?? '(unset)'})`,
  );
}

/** How long a detached loop may take to go once nothing reads from it any more. */
const LET_GO_MS = 15_000;
const POLL_MS = 50;

/**
 * mkfs on the image file itself: FAT32 asked for (mkfs.vfat would make a 64 MiB image FAT16), and
 * mkfs.ntfs forced past "not a block device" and quick (no zeroing).
 */
const MKFS: Record<ImageFs, readonly [string, ...string[]]> = {
  exfat: ['mkfs.exfat'],
  vfat: ['mkfs.vfat', '-F', '32'],
  ntfs: ['mkfs.ntfs', '-Q', '-F'],
  // hfsprogs (Debian non-free): a plain, unjournaled volume, which the kernel's hfsplus mounts read-write for the fill.
  hfsplus: ['mkfs.hfsplus'],
  ext4: ['mkfs.ext4', '-F', '-q'],
};

/**
 * `AIM_LOOP_SKIP=exfat,ntfs`: filesystems this machine's kernel cannot mount (Docker Desktop's WSL2
 * kernel has neither exfat nor ntfs3, and hfsplus is often a module a host does not have), left out by hand and loudly,
 * never silently (R191).
 */
export const skippedFilesystems: ReadonlySet<LoopFs> = skipList(process.env.AIM_LOOP_SKIP);

function skipList(value = ''): Set<LoopFs> {
  const names = value
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  const isLoopFs = (name: string): name is LoopFs => (LOOP_FILESYSTEMS as readonly string[]).includes(name);
  const unknown = names.filter((name) => !isLoopFs(name));
  if (unknown.length > 0) {
    throw new Error(`AIM_LOOP_SKIP names ${unknown.join(', ')}; it takes ${LOOP_FILESYSTEMS.join(', ')}`);
  }
  return new Set(names.filter(isLoopFs));
}

/** Resolves with what `p` rejected with, or undefined when it fulfilled. */
const failureOf = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => undefined,
    (e: unknown) => e,
  );

/** Polls `done` every POLL_MS until it holds; past `deadline` it gives up, naming `what`. */
async function until(done: () => Promise<boolean>, deadline: number, what: string): Promise<void> {
  if (await done()) return;
  if (Date.now() > deadline) throw new Error(`Gave up waiting for ${what} after ${LET_GO_MS} ms`);
  await delay(POLL_MS);
  return until(done, deadline, what);
}

/** The loop devices `img` is attached to. */
async function loopsOf(img: string): Promise<string[]> {
  const { stdout } = await run('losetup', ['--list', '--noheadings', '--output', 'NAME', '--associated', img]);
  return stdout.split('\n').filter((line) => line.trim() !== '');
}

/**
 * Attaches `img` to a free loop device, read-write: the kernel hands a freed loop device back with the read-only flag AIM's
 * `blockdev --setro` gave it (a real card's partition is gone on unplug and made new on the next plug, so the product never meets it).
 */
async function attach(img: string): Promise<string> {
  const dev = (await run('losetup', ['--find', '--partscan', '--show', img])).stdout.trim();
  try {
    await run('blockdev', ['--setrw', dev]);
  } catch (e) {
    // The loop is attached and nobody holds its name yet: it would stay attached for good.
    await run('losetup', ['--detach', dev], { allowNonZero: true });
    throw e;
  }
  return dev;
}

/** Lazily unmounts every mount of `dev`, detaches it, waits until the kernel has let it go, removes `dir`. */
async function pull(dev: string, img: string, dir: string): Promise<void> {
  const { stdout } = await run('findmnt', ['--raw', '--noheadings', '--source', dev, '--output', 'TARGET'], {
    allowNonZero: true,
  });
  const targets = stdout.split('\n').filter((line) => line !== '');
  await Promise.all(targets.map((target) => run('umount', ['-l', target])));
  await run('losetup', ['--detach', dev]);
  await until(async () => (await loopsOf(img)).length === 0, Date.now() + LET_GO_MS, `the kernel to let go of ${dev}`);
  await rm(dir, { recursive: true, force: true });
}

/** Mounts the new filesystem read-write on `mnt`, has `populate` fill it, and unmounts it. */
async function fill(fs: ImageFs, dev: string, mnt: string, populate: (mnt: string) => Promise<void>): Promise<void> {
  await mkdir(mnt);
  const driver = mountFsType(fs);
  try {
    await run('mount', ['-o', 'rw', '-t', driver, dev, mnt]);
  } catch (e) {
    if (!messageOf(e).includes('unknown filesystem type')) throw e;
    throw new Error(
      `This kernel has no ${driver} driver, so ${fs} images cannot be mounted here. On CI that is a ` +
        `failure; only on a developer's machine may AIM_LOOP_SKIP=${fs} leave ${fs} out, loudly (R191). ${messageOf(e)}`,
      { cause: e },
    );
  }
  try {
    await populate(mnt);
  } finally {
    await run('umount', [mnt]);
  }
}

/**
 * A `sizeMb` MiB image of `fs`, filled by `populate` through a read-write mount and attached to a
 * loop device, unmounted: fallocate → mkfs → losetup -fP --show → mount rw → populate → umount.
 * `afterFill` changes the finished image while it is attached to nothing (the loop is detached for it and
 * attached again after, so the kernel holds none of the old blocks). Nothing is left behind when a step fails.
 */
export async function makeLoopImage(
  fs: ImageFs,
  sizeMb: number,
  populate: (mnt: string) => Promise<void>,
  afterFill?: (img: string) => Promise<void>,
): Promise<LoopImage> {
  const dir = await mkdtemp(path.join(tmpdir(), 'aim-loop-'));
  const img = path.join(dir, `${fs}.img`);
  let dev: string | undefined;
  try {
    await run('fallocate', ['--length', `${sizeMb}MiB`, img]);
    const [mkfs, ...args] = MKFS[fs];
    await run(mkfs, [...args, img]);
    dev = await attach(img);
    await fill(fs, dev, path.join(dir, 'mnt'), populate);
    if (afterFill !== undefined) {
      await run('losetup', ['--detach', dev]);
      await until(async () => (await loopsOf(img)).length === 0, Date.now() + LET_GO_MS, `the kernel to let go of ${dev}`);
      await afterFill(img);
      dev = await attach(img);
    }
  } catch (e) {
    const cleanup = await failureOf(dev === undefined ? rm(dir, { recursive: true, force: true }) : pull(dev, img, dir));
    throw cleanup === undefined ? e : new AggregateError([e, cleanup], `makeLoopImage(${fs}) failed, and so did its clean-up`);
  }
  const attached = dev;
  let detaching: Promise<void> | undefined;
  return { dev: attached, img, detach: () => (detaching ??= pull(attached, img, dir)) };
}

/** The SHA-256 of a file's bytes, streamed: what an image holds, before and after the worker has touched its device. */
export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/**
 * Marks the ext4 filesystem of an (unmounted) image as needing journal recovery, as a stick pulled from a Linux PC without
 * unmounting it is: the next mount that may write replays the journal, which writes to the device (C2-02).
 */
export async function markNeedsRecovery(img: string): Promise<void> {
  await run('debugfs', ['-w', '-R', 'feature needs_recovery', img]);
}

/**
 * An ext4 image holding the `basic` card's files whose journal needs recovery, as a stick pulled from a Linux PC without unmounting
 * it is. Any mount that may write replays the journal, which writes to the device; one on a read-only device cannot.
 */
export function makeDirtyExt4Image(populate: (mnt: string) => Promise<void>): Promise<LoopImage> {
  return makeLoopImage('ext4', 64, populate, markNeedsRecovery);
}

/**
 * Why the loop suite cannot run HFS+ on this machine, or undefined when it can: the image has no mkfs.hfsplus (Debian's hfsprogs), or
 * the kernel shows no sign of an hfsplus driver. The probe mounts a blank loop device by that type: a driver that is there refuses the
 * blank superblock ("wrong fs type, bad option, bad superblock"), one that is not says "unknown filesystem type". Only a mount that
 * succeeds or that refusal counts as the driver; anything else skips, with what mount said in the reason, so an unrelated failure never
 * reads as a driver (and never as a red `fill` later). The suite leaves HFS+ out with the reason printed (Task 153, SC-10).
 */
export async function hfsplusSkipReason(): Promise<string | undefined> {
  if (!(await commandExists('mkfs.hfsplus'))) return 'this image has no mkfs.hfsplus (Debian hfsprogs)';
  const dir = await mkdtemp(path.join(tmpdir(), 'aim-hfs-probe-'));
  let dev: string | undefined;
  try {
    const img = path.join(dir, 'blank.img');
    await run('fallocate', ['--length', '1MiB', img]);
    dev = await attach(img);
    const mnt = path.join(dir, 'mnt');
    await mkdir(mnt);
    const probe = await run('mount', ['-t', 'hfsplus', '-o', 'ro', dev, mnt], { allowNonZero: true });
    if (probe.code === 0) {
      await run('umount', [mnt]);
      return undefined;
    }
    if (probe.stderr.includes('wrong fs type') || probe.stderr.includes('bad superblock')) return undefined;
    return `no hfsplus driver could be shown on this machine's kernel (mount said: ${probe.stderr.trim()})`;
  } finally {
    if (dev !== undefined) await run('losetup', ['--detach', dev], { allowNonZero: true });
    await rm(dir, { recursive: true, force: true });
  }
}
