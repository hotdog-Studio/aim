import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import type { ExportContext, ExporterType } from '@aim/core/plugins';
import { copyCard, fixtureCard } from '../../../../test/helpers/cards.ts';
import {
  LOOP_FILESYSTEMS,
  hfsplusSkipReason,
  loopSuiteEnabled,
  makeDirtyExt4Image,
  makeLoopImage,
  sha256File,
  skippedFilesystems,
} from '../../../../test/helpers/loop.ts';
import type { LoopFs, LoopImage } from '../../../../test/helpers/loop.ts';
import { startWorker } from '../../test/harness.ts';
import type { TestWorker } from '../../test/harness.ts';
import { tree } from '../../test/helpers/tree.ts';
import { folderExporter } from '../exporters/folder.ts';
import type { FolderConfigSchema } from '../exporters/folder.ts';
import { deviceHeld, run } from '../sys.ts';
import type { Runner } from '../sys.ts';
import { BlockSource, mountFsType, mountReadOnly } from './block.ts';

// The worker's real block path, lsblk → blkid → blockdev --setro → mount -o ro → import, on exFAT, FAT32, NTFS and HFS+ loop
// images (the spec's Linux-only suite), and the refusal of an ext4 one with a journal to replay (Task 153). Only inside `corepack pnpm preflight:loop`'s privileged
// throwaway container (R191), which sets AIM_LOOP_CONTAINER, and there as root on Linux with
// AIM_ALLOW_LOOP=1 (loopSuiteEnabled). Never on a real host: the worker mounts under its own
// /media/aim and empties that at every start.

/** app.ts's mount root: the worker mounts a card at `<root>/<volume id>`. */
const MOUNT_ROOT = '/media/aim';
const MIB = 1024 * 1024;
const BASIC_FILES = [
  '2026/2026-10-23/DSC00001.JPG',
  '2026/2026-10-23/DSC00002.JPG',
  '2026/2026-10-23/DSC00003.ARW',
  '2026/2026-10-23/DSC00003.JPG',
  '2026/2026-10-23/MOV00004.MP4',
];
/** The `big` card's file that is in flight when the card is pulled. */
const PULLED_AT = 'DCIM/100BIG/BIG_0002.JPG';
/** What `mount -t` gets, as `findmnt` reports it: the in-kernel NTFS driver is ntfs3. */
const DRIVER: Record<LoopFs, string> = { exfat: 'exfat', vfat: 'vfat', ntfs: 'ntfs3', hfsplus: 'hfsplus' };

interface LsblkNode {
  name?: string;
  path?: string;
}

/**
 * The commands the test worker's block source runs: the real ones, with lsblk's output cut down to
 * the plugged loop devices. So the host's own (snap loops, Docker Desktop's ISOs) never reach the
 * worker, and an image stays out of sight until it is built and filled (R190). `hold()` makes every
 * lsblk and blkid wait until `resume()`, so no poll can look at a card between its pull and the
 * moment the test lets the worker see it go.
 */
class LoopDevices {
  readonly plugged = new Set<string>();
  private held: Promise<void> | undefined;
  private release: () => void = () => {};

  readonly run: Runner = async (cmd, args, opts) => {
    if (cmd === 'lsblk' || cmd === 'blkid') await this.held;
    const res = await run(cmd, args, opts);
    if (cmd !== 'lsblk') return res;
    const { blockdevices } = JSON.parse(res.stdout) as { blockdevices: LsblkNode[] };
    const plugged = blockdevices.filter((d) => this.plugged.has(d.path ?? `/dev/${d.name}`));
    return { ...res, stdout: JSON.stringify({ blockdevices: plugged }) };
  };

  hold(): void {
    this.held = new Promise((resolve) => {
      this.release = resolve;
    });
  }

  resume(): void {
    this.release();
    this.held = undefined;
  }
}

interface Mount {
  source: string;
  fstype: string;
  options: string;
}

/** What is mounted exactly at `mountpoint`, from findmnt; undefined when nothing is. */
async function mountAt(mountpoint: string): Promise<Mount | undefined> {
  const res = await run('findmnt', ['--json', '--output', 'SOURCE,FSTYPE,OPTIONS', '--mountpoint', mountpoint], {
    allowNonZero: true,
  });
  if (res.code !== 0) return undefined;
  return (JSON.parse(res.stdout) as { filesystems: Mount[] }).filesystems[0];
}

/** The `.part` files under `root` right now; for a check inside a copy's progress callback. */
function partFilesSync(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.part'))
    .map((e) => path.join(e.parentPath, e.name));
}

interface Pull {
  /** Pulls the card; called once `PULLED_AT` is 1 MiB into its copy, and not awaited there. */
  start(): Promise<void>;
  /** Called at the next file boundary, once the pull has ended: lets the worker see the card go. */
  seen(): Promise<void>;
}

/**
 * The real folder exporter with a card pull in it (edge-cases.test.ts's deterministic pull): once
 * `PULLED_AT` is 1 MiB into its copy, its `.part` on disk, `pull.start()` begins and `inFlight` holds
 * the `.part` files of that moment; the next file waits until the pull has ended and the worker has
 * seen it. So the copy in flight runs on through the pull, and no poll meets the pull mid-copy.
 */
function pullingFolder(root: string, pull: Pull): { exporter: ExporterType<typeof FolderConfigSchema>; inFlight: string[] } {
  const inFlight: string[] = [];
  let pulled: Promise<void> | undefined;
  let seen: Promise<void> | undefined;
  let bytes = 0;
  const exporter: ExporterType<typeof FolderConfigSchema> = {
    ...folderExporter,
    typeId: 'pulling-folder',
    create: (id, config) => {
      const inner = folderExporter.create(id, config);
      return {
        ...inner,
        export: async function* (files, ctx) {
          const tapped: ExportContext = {
            ...ctx,
            progress: (n, current) => {
              ctx.progress(n, current);
              if (pulled !== undefined || current !== PULLED_AT) return;
              bytes += n;
              if (bytes < MIB) return;
              inFlight.push(...partFilesSync(root));
              pulled = pull.start();
            },
          };
          for await (const result of inner.export(files, tapped)) {
            yield result;
            if (pulled !== undefined) await (seen ??= pulled.then(() => pull.seen()));
          }
        },
      };
    },
  };
  return { exporter, inFlight };
}

/** In preflight:loop's container and able to loop; throws there when it cannot, so nothing passes by skipping. */
const enabled = loopSuiteEnabled();

/**
 * Why a filesystem is left out of this run, or undefined: AIM_LOOP_SKIP names it (R191), or, for HFS+ alone, the image has no
 * mkfs.hfsplus or the kernel no hfsplus driver (SC-10). Always printed below, never silent.
 */
const skipReasons = new Map<LoopFs, string>([...skippedFilesystems].map((name) => [name, 'AIM_LOOP_SKIP']));
const hfsplusMissing = enabled && !skippedFilesystems.has('hfsplus') ? await hfsplusSkipReason() : undefined;
if (hfsplusMissing !== undefined) skipReasons.set('hfsplus', hfsplusMissing);

/** Plugs `image` into `worker`; resolves with its filesystem UUID once the worker has seen it. */
async function plugIn(devices: LoopDevices, worker: TestWorker, image: LoopImage): Promise<string> {
  const { stdout } = await run('blkid', ['-p', '-o', 'value', '-s', 'UUID', image.dev]);
  devices.plugged.add(image.dev);
  await worker.devices.pollNow();
  return stdout.trim();
}

if (hfsplusMissing !== undefined) {
  console.warn(`\n!!! The loop suite does NOT cover hfsplus on this run: ${hfsplusMissing}.\n`);
}

if (enabled && skippedFilesystems.size > 0) {
  console.warn(
    [
      '',
      '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!',
      `!!! AIM_LOOP_SKIP=${[...skippedFilesystems].join(',')}: the loop suite does NOT cover ${[...skippedFilesystems].join(' or ')} on this run.`,
      '!!! Only for a kernel without those drivers (R191); never on CI.',
      '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!',
      '',
    ].join('\n'),
  );
}

describe.runIf(enabled)('the block source on loop images: lsblk → blkid → mount -o ro → import', () => {
  for (const fs of LOOP_FILESYSTEMS) {
    const skipReason = skipReasons.get(fs);
    const skipped = skipReason !== undefined;
    const title = skipped ? `${fs} (SKIPPED: ${skipReason})` : fs;

    describe.skipIf(skipped)(title, { timeout: 60_000 }, () => {
      const devices = new LoopDevices();
      const images: LoopImage[] = [];
      let worker: TestWorker;

      /** A loop image of `fs` filled with a fixture card, still out of the worker's sight. */
      async function cardImage(card: string, sizeMb: number): Promise<LoopImage> {
        const image = await makeLoopImage(fs, sizeMb, (mnt) => copyCard(fixtureCard(card), mnt));
        images.push(image);
        return image;
      }

      /** Plugs `image` in; resolves with its filesystem UUID once the worker has admitted it. */
      const plug = (image: LoopImage): Promise<string> => plugIn(devices, worker, image);

      /** One folder exporter at `root`; jobs start by hand, unmount when done, make no thumbnails. */
      function configure(root: string, type = 'folder'): void {
        worker.writeSettings({
          version: 1,
          general: { auto_import: false, unmount_when_done: true, thumbnails: false },
          exporters: [{ id: 'nas', type, name: 'NAS', order: 0, enabled: true, config: { root } }],
        });
      }

      async function importCard(volumeId: string) {
        const res = await worker.post(`/devices/${encodeURIComponent(volumeId)}/import`);
        if (res.status !== 202) throw new Error(`import of ${volumeId} answered ${res.status}: ${await res.text()}`);
        return worker.finishedJob(volumeId);
      }

      beforeAll(async () => {
        const source = new BlockSource({ run: devices.run, mountRoot: MOUNT_ROOT, allowLoop: true });
        worker = await startWorker({ sources: [source] });
      }, 60_000);

      afterEach(async () => {
        devices.resume();
        const detached = await Promise.allSettled(images.splice(0).map((image) => image.detach()));
        devices.plugged.clear();
        await worker.devices.pollNow();
        const failed = detached.find((r) => r.status === 'rejected');
        if (failed) throw failed.reason;
      }, 60_000);

      afterAll(async () => {
        await worker?.stop();
      });

      it(`sees the one card by its UUID, mounts it read-only with ${DRIVER[fs]}, imports its 5 files and unmounts it`, async () => {
        const root = path.join(worker.configDir, 'nas-basic');
        configure(root);
        const image = await cardImage('basic', 64);

        // The card's bytes before AIM sees it: nothing AIM does may change them (GC2, D3).
        const hashBefore = await sha256File(image.img);

        const uuid = await plug(image);

        // FAT and exFAT serial numbers, an NTFS serial, an HFS+ UUID.
        expect(uuid).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}$|^[0-9A-F]{16}$|^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/i);
        const { devices: seen } = await worker.state();
        expect(seen).toEqual([expect.objectContaining({ id: uuid, sourceKind: 'block', fstype: fs, state: 'waiting' })]);
        const mountpoint = path.posix.join(MOUNT_ROOT, uuid);
        const mount = await mountAt(mountpoint);
        expect(mount).toMatchObject({ source: image.dev, fstype: DRIVER[fs] });
        expect(mount?.options.split(',')).toContain('ro');

        const job = await importCard(uuid);

        expect(job).toMatchObject({ status: 'success', files_done: 5, files_failed: 0 });
        expect(await tree(root)).toEqual(BASIC_FILES);
        // unmount_when_done: the job's end unmounted the card and removed its mountpoint.
        expect(await mountAt(mountpoint)).toBeUndefined();
        expect(existsSync(mountpoint)).toBe(false);
        expect(await sha256File(image.img)).toBe(hashBefore);
        // The partition was made read-only before the mount and stays so until it is plugged in again (R747).
        expect((await run('blockdev', ['--getro', image.dev])).stdout.trim()).toBe('1');
      });

      it('fails the job with "Device removed" when the card is pulled mid-copy; finished files stay, no .part is left', async () => {
        const root = path.join(worker.configDir, 'nas-big');
        const image = await cardImage('big', 96);
        // The pull: the worker's mount is unmounted lazily and the loop detached while the copy reads
        // from it; the kernel lets the loop go once that copy closes its file. Until the next file
        // boundary no poll looks, then one does, and finds the device gone.
        const { exporter, inFlight } = pullingFolder(root, {
          start: () => {
            devices.hold();
            return image.detach();
          },
          seen: async () => {
            devices.resume();
            await worker.devices.pollNow();
          },
        });
        worker.plugins.register(exporter);
        configure(root, exporter.typeId);
        const uuid = await plug(image);

        const job = await importCard(uuid);

        // A copy was in flight when the card went: the no-`.part` check below is not vacuous.
        expect(inFlight).toEqual([expect.stringMatching(/\/\.BIG_0002\.JPG\.[0-9a-f]{12}\.part$/)]);
        expect(job).toMatchObject({ status: 'failed', message: 'Device removed', files_done: 2 });
        expect((await worker.state()).devices).toEqual([]);
        const files = await tree(root);
        expect(files.filter((f) => f.endsWith('.part'))).toEqual([]);
        expect(files).toEqual(['2026/2026-10-23/BIG_0001.JPG', '2026/2026-10-23/BIG_0002.JPG']);
        expect(existsSync(path.posix.join(MOUNT_ROOT, uuid))).toBe(false);
      });
    });
  }
});

describe.runIf(enabled)('an ext4 drive whose journal needs recovery (C2-02, D3)', { timeout: 60_000 }, () => {
  const devices = new LoopDevices();
  const images: LoopImage[] = [];
  let worker: TestWorker;

  /** A dirty ext4 image holding the basic card, not yet in the worker's sight. */
  async function dirtyImage(): Promise<LoopImage> {
    const image = await makeDirtyExt4Image((mnt) => copyCard(fixtureCard('basic'), mnt));
    images.push(image);
    return image;
  }

  beforeAll(async () => {
    worker = await startWorker({ sources: [new BlockSource({ run: devices.run, mountRoot: MOUNT_ROOT, allowLoop: true })] });
  }, 60_000);

  afterEach(async () => {
    const detached = await Promise.allSettled(images.splice(0).map((image) => image.detach()));
    devices.plugged.clear();
    await worker.devices.pollNow();
    const failed = detached.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it('is refused on the card row as "Unsupported filesystem ext4": never made read-only, never mounted, its bytes untouched', async () => {
    const image = await dirtyImage();
    const hashBefore = await sha256File(image.img);

    const uuid = await plugIn(devices, worker, image);

    const { devices: seen } = await worker.state();
    expect(seen).toEqual([expect.objectContaining({ id: uuid, fstype: 'ext4', state: 'error', message: 'Unsupported filesystem ext4' })]);
    expect(await mountAt(path.posix.join(MOUNT_ROOT, uuid))).toBeUndefined();
    expect((await run('blockdev', ['--getro', image.dev])).stdout.trim()).toBe('0');
    expect(await sha256File(image.img)).toBe(hashBefore);
  });

  it('is not written to by the block source own setro + mount on a journal that needs recovery: the mount fails or reads without replay', async () => {
    const image = await dirtyImage();
    const hashBefore = await sha256File(image.img);
    const mp = path.join(worker.configDir, 'ext4-mp');

    // The helper open() uses, called past the allowlist that would refuse ext4 first: this is the proof of the setro step itself.
    const mounted = await mountReadOnly(run, image.dev, mountFsType('ext4'), mp).then(
      () => true,
      () => false,
    );
    if (mounted) await run('umount', [mp]);

    expect((await run('blockdev', ['--getro', image.dev])).stdout.trim()).toBe('1');
    expect(await sha256File(image.img)).toBe(hashBefore);
  });

  it('control: the same mount without setro replays the journal and changes the image (what C2-02 found)', async () => {
    const image = await dirtyImage();
    const hashBefore = await sha256File(image.img);
    const mp = path.join(worker.configDir, 'ext4-control');
    await mkdir(mp, { recursive: true });

    await run('mount', ['-o', 'ro', '-t', 'ext4', image.dev, mp]);
    await run('umount', [mp]);

    expect(await sha256File(image.img)).not.toBe(hashBefore);
  });
});

describe.runIf(enabled)('a drive the worker itself has bound outside its mount root, seen by real lsblk (C2-03, D4)', { timeout: 60_000 }, () => {
  const devices = new LoopDevices();
  const images: LoopImage[] = [];
  const lines: string[] = [];
  const binds: string[] = [];
  let worker: TestWorker;

  beforeAll(async () => {
    const source = new BlockSource({ run: devices.run, mountRoot: MOUNT_ROOT, allowLoop: true, log: (line) => lines.push(line) });
    worker = await startWorker({ sources: [source] });
  }, 60_000);

  afterEach(async () => {
    // The bind mount first: image.detach() would unmount it lazily too, but a bind left behind is this test's to undo.
    await Promise.allSettled(binds.splice(0).map((bind) => run('umount', ['-l', bind], { allowNonZero: true })));
    const detached = await Promise.allSettled(images.splice(0).map((image) => image.detach()));
    devices.plugged.clear();
    lines.length = 0;
    await worker.devices.pollNow();
    const failed = detached.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it('skips a vfat drive that /import-style bind-mounts expose, with one log line, and takes it for a card again once the bind is gone', async () => {
    const image = await makeLoopImage('vfat', 64, (mnt) => copyCard(fixtureCard('basic'), mnt));
    images.push(image);
    // How /import or /config reach the worker: the drive's filesystem is mounted somewhere, a directory of it is bound where the
    // worker uses it, and the first mount goes away. The bind alone is then the worker's mount of the drive.
    const source = path.join(worker.configDir, 'bind-source');
    const bound = path.join(worker.configDir, 'bound-import');
    await mkdir(source, { recursive: true });
    await mkdir(bound, { recursive: true });
    await run('mount', ['-o', 'ro', '-t', 'vfat', image.dev, source]);
    await run('mount', ['--bind', source, bound]);
    binds.push(bound);
    await run('umount', [source]);

    const uuid = await plugIn(devices, worker, image);

    const raw = JSON.parse((await run('lsblk', ['-J', '-o', 'NAME,PATH,MOUNTPOINTS', image.dev])).stdout) as {
      blockdevices: Array<{ path?: string; mountpoints?: Array<string | null> }>;
    };
    expect(raw.blockdevices[0]?.mountpoints).toEqual([bound]);
    expect((await worker.state()).devices).toEqual([]);
    expect(lines).toEqual([`skipping ${image.dev}: it is on a disk behind ${bound}, a mount of the worker itself (not a card)`]);
    expect(await mountAt(path.posix.join(MOUNT_ROOT, uuid))).toBeUndefined();

    // The control: without the bind it is a card again.
    await run('umount', [bound]);
    await worker.devices.pollNow();
    expect((await worker.state()).devices).toEqual([expect.objectContaining({ id: uuid, sourceKind: 'block' })]);
  });
});

/** A holder started by `holdElsewhere`. */
interface Holder {
  /** Throws, with the holder's stderr, when it ended before it was released. */
  assertAlive(): void;
  /** Ends the holder (its namespace and mount go); rejects with its stderr when it had already ended by itself. */
  release(): Promise<void>;
}

/** How long a holder gets to show as holding the device, and how often that is asked. */
const HELD_WITHIN_MS = 10_000;
const HELD_EVERY_MS = 100;

/**
 * Mounts `dev` (read-write or read-only) at `mountpoint` in a mount namespace of its own, the way a host's desktop holds a USB card the
 * container cannot see; the block device is claimed all the same. Resolves once the holder says it holds; a holder that ends after that
 * is reported by `assertAlive()` and `release()` with whatever it wrote to stderr.
 */
async function holdElsewhere(dev: string, mountpoint: string, mode: 'rw' | 'ro'): Promise<Holder> {
  const script = 'mount -o "$2" -t vfat "$0" "$1" && echo held && read -r _';
  const child = spawn('unshare', ['--mount', 'sh', '-c', script, dev, mountpoint, mode], { stdio: ['pipe', 'pipe', 'pipe'] }); // NOSONAR S4036: util-linux's unshare on the loop container's PATH, like losetup and mount
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  let ended: string | undefined;
  const exited = new Promise<void>((resolve) => {
    child.once('exit', (code, signal) => {
      ended = `the holder of ${dev} ended on its own (exit ${code ?? signal}); stderr: ${stderr.trim() || '(none)'}`;
      resolve();
    });
  });
  await new Promise<void>((resolve, reject) => {
    let said = '';
    child.once('error', reject);
    void exited.then(() => reject(new Error(ended)));
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      said += chunk;
      if (said.includes('held')) resolve();
    });
  });
  return {
    assertAlive: () => {
      if (ended !== undefined) throw new Error(ended);
    },
    release: async () => {
      const early = ended;
      child.stdin.end();
      await exited;
      if (early !== undefined) throw new Error(early);
    },
  };
}

/** Polls `deviceHeld` until it is true; gives up after HELD_WITHIN_MS with a message that says what was waited for. */
async function waitUntilHeld(dev: string, holder: Holder): Promise<void> {
  const deadline = Date.now() + HELD_WITHIN_MS;
  for (;;) {
    holder.assertAlive();
    if (await deviceHeld(dev)) return; // NOSONAR S9382 a bounded poll: each look follows the last
    if (Date.now() > deadline) throw new Error(`${dev} still did not read as held ${HELD_WITHIN_MS} ms after its holder said it held it`);
    await delay(HELD_EVERY_MS); // NOSONAR S9382 a bounded poll
  }
}

describe.runIf(enabled)('a partition something else holds (R783)', { timeout: 60_000 }, () => {
  const devices = new LoopDevices();
  const images: LoopImage[] = [];
  const lines: string[] = [];
  /** What the worker's own deviceHeld answered, by device: what a failing assertion prints beside the log lines. */
  const heldSeen: string[] = [];
  const holders: Holder[] = [];
  let worker: TestWorker;

  /** What a failed assertion should say about the worker's side. */
  const seenBy = (): string => `log lines ${JSON.stringify(lines)}; the worker's deviceHeld answers [${heldSeen.join(', ')}]`;

  beforeAll(async () => {
    const source = new BlockSource({
      run: devices.run,
      mountRoot: MOUNT_ROOT,
      allowLoop: true,
      log: (line) => lines.push(line),
      deviceHeld: async (devPath) => {
        const answer = await deviceHeld(devPath);
        heldSeen.push(`${devPath}=${answer}`);
        return answer;
      },
    });
    worker = await startWorker({ sources: [source] });
  }, 60_000);

  afterEach(async () => {
    const released = await Promise.allSettled(holders.splice(0).map((holder) => holder.release()));
    const detached = await Promise.allSettled(images.splice(0).map((image) => image.detach()));
    devices.plugged.clear();
    lines.length = 0;
    heldSeen.length = 0;
    await worker.devices.pollNow();
    const failed = [...released, ...detached].find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  /** A vfat card with a holder in another mount namespace, and the worker's first look at it. */
  async function heldCard(mode: 'rw' | 'ro'): Promise<{ image: LoopImage; uuid: string; hashBefore: string }> {
    const image = await makeLoopImage('vfat', 64, (mnt) => copyCard(fixtureCard('basic'), mnt));
    images.push(image);
    // The holder is a mount outside AIM's mount namespace, as a desktop's auto-mount of a USB card is. The worker's own mounts do not
    // list it (one it could see would make the disk the worker's own, C2-03), but the kernel's claim on the device is global.
    const holder = path.join(worker.configDir, 'holder');
    await mkdir(holder, { recursive: true });
    // The real exclusive open, on a real kernel: free before the holder, EBUSY (held) once it holds.
    expect(await deviceHeld(image.dev)).toBe(false);
    const started = await holdElsewhere(image.dev, holder, mode);
    holders.push(started);
    await waitUntilHeld(image.dev, started);
    await run('sync', []);
    const hashBefore = await sha256File(image.img);
    const uuid = await plugIn(devices, worker, image);
    started.assertAlive();
    await run('sync', []);
    return { image, uuid, hashBefore };
  }

  const HELD_LINE = (dev: string): string => `${dev} is in use outside AIM; mounted read-only without changing the device's read-only flag`;

  it('mounts a card a read-only holder has -o ro without changing the device flag, logs one line, and writes nothing', async () => {
    const { image, uuid, hashBefore } = await heldCard('ro');

    expect(lines, seenBy()).toEqual([HELD_LINE(image.dev)]);
    expect((await run('blockdev', ['--getro', image.dev])).stdout.trim()).toBe('0');
    const mount = await mountAt(path.posix.join(MOUNT_ROOT, uuid));
    expect(mount?.options.split(','), seenBy()).toContain('ro');
    expect(await sha256File(image.img)).toBe(hashBefore);
  });

  it('refuses a card a read-write holder has, on the card row, without changing the device flag or the image: a second mount cannot share a read-write superblock read-only', async () => {
    const { image, uuid, hashBefore } = await heldCard('rw');

    // (No log-line check here: the line comes once per device path per run, and the loop device of the case before is this one again.)
    expect((await run('blockdev', ['--getro', image.dev])).stdout.trim()).toBe('0');
    expect(await mountAt(path.posix.join(MOUNT_ROOT, uuid))).toBeUndefined();
    const { devices: seen } = await worker.state();
    expect(seen, seenBy()).toEqual([
      expect.objectContaining({
        id: uuid,
        state: 'error',
        message: expect.stringContaining(`${image.dev} is in use (outside AIM, or an earlier mount is still releasing) and cannot be mounted read-only`),
      }),
    ]);
    expect(await sha256File(image.img)).toBe(hashBefore);
  });
});
