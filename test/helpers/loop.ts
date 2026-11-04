import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { messageOf } from '../../apps/worker/src/errors.ts';
import { mountFsType } from '../../apps/worker/src/sources/block.ts';
import { run } from '../../apps/worker/src/sys.ts';

// Loop images for the worker's real block path (apps/worker/src/sources/block.loop.test.ts). They
// need root on Linux, so they are only ever made in the privileged throwaway container of
// `corepack pnpm preflight:loop` (R191). Every command goes through the worker's sys.ts.

export type LoopFs = 'exfat' | 'vfat' | 'ntfs';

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

export const LOOP_FILESYSTEMS: readonly LoopFs[] = ['exfat', 'vfat', 'ntfs'];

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
const MKFS: Record<LoopFs, readonly [string, ...string[]]> = {
  exfat: ['mkfs.exfat'],
  vfat: ['mkfs.vfat', '-F', '32'],
  ntfs: ['mkfs.ntfs', '-Q', '-F'],
};

/**
 * `AIM_LOOP_SKIP=exfat,ntfs`: filesystems this machine's kernel cannot mount (Docker Desktop's WSL2
 * kernel has neither exfat nor ntfs3), left out by hand and loudly, never silently (R191).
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
async function fill(fs: LoopFs, dev: string, mnt: string, populate: (mnt: string) => Promise<void>): Promise<void> {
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
 * Nothing is left behind when a step fails.
 */
export async function makeLoopImage(
  fs: LoopFs,
  sizeMb: number,
  populate: (mnt: string) => Promise<void>,
): Promise<LoopImage> {
  const dir = await mkdtemp(path.join(tmpdir(), 'aim-loop-'));
  const img = path.join(dir, `${fs}.img`);
  let dev: string | undefined;
  try {
    await run('fallocate', ['--length', `${sizeMb}MiB`, img]);
    const [mkfs, ...args] = MKFS[fs];
    await run(mkfs, [...args, img]);
    dev = (await run('losetup', ['--find', '--partscan', '--show', img])).stdout.trim();
    await fill(fs, dev, path.join(dir, 'mnt'), populate);
  } catch (e) {
    const cleanup = await failureOf(dev === undefined ? rm(dir, { recursive: true, force: true }) : pull(dev, img, dir));
    throw cleanup === undefined ? e : new AggregateError([e, cleanup], `makeLoopImage(${fs}) failed, and so did its clean-up`);
  }
  const attached = dev;
  let detaching: Promise<void> | undefined;
  return { dev: attached, img, detach: () => (detaching ??= pull(attached, img, dir)) };
}
