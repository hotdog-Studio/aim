import path from 'node:path';
import { z } from 'zod';
import { AFTER_IMPORT } from '@aim/core/drop';
import type { DropState } from '@aim/core/drop';
import type { Platform } from '@aim/core/platform';
import type { SourceType } from '@aim/core/plugins';
import { dropRootMessage, dropRootProblems } from '../drop-roots.ts';
import { commandExists } from '../sys.ts';
import type { Runner } from '../sys.ts';
import { DEFAULT_DONE_DIR, DONE_DIR_MESSAGE, isDoneDirName } from './after-import.ts';
import { BLOCK_CAPABILITIES, BlockSource } from './block.ts';
import { usbReleaseOver } from './camera/usb-access-linux.ts';
import type { UsbRelease } from './camera/usb-access-linux.ts';
import { DROP_CAPABILITIES, DropSource } from './drop.ts';
import { PTP_CAPABILITIES, PtpConfigSchema, PtpSource, networkCameraProblems } from './ptp.ts';
import { ptpipType } from './ptpip.ts';
import type { PtpIpContext } from './ptpip.ts';
import { rcloneSourceType } from './rclone.ts';
import { cannotWriteText, canWrite } from './write-test.ts';
import type { WriteCheck } from './write-test.ts';

/** Where block cards are mounted (`<root>/<volume id>`). */
export const MOUNT_ROOT = '/media/aim';

/** How long a "is gphoto2 installed?" answer is reused, so the check is not a PATH walk on every poll. */
const GPHOTO2_CHECK_MS = 30_000;

/** What the drop folder type reads of the worker; without it a drop folder settles by the settings' defaults and remembers nothing. */
export interface DropContext {
  /** `drop_settle_s`, `drop_rescan_s` and `poll_interval_s`, read on every decision. */
  settings(): { general: { drop_settle_s: number; drop_rescan_s: number; poll_interval_s: number } };
  /** What `volumes.source_state` holds for a card. */
  storedState(volumeId: string): DropState | undefined;
  /** The walker's clock; default monotonic. */
  now?: () => number;
  /** Whether a drop folder can be written to, proven by making and removing a file: `after_import` other than `keep` is refused at save without it. Default `canWrite`. */
  canWrite?: (dir: string) => Promise<WriteCheck>;
}

/** What the worker tells the built-in source types about itself; every part is optional, for tests. */
export interface BuiltinSourceContext {
  /** Default `MOUNT_ROOT`. */
  mountRoot?: string;
  /** Mount loop devices too (`AIM_ALLOW_LOOP=1`). */
  allowLoop?: boolean;
  /**
   * Whether gphoto2 can be run; the camera type polls nothing while it cannot. Default: it can
   * (`AIM_PTP=1` forces cameras on); the worker passes a check for gphoto2 on PATH.
   */
  ptpAvailable?: () => Promise<boolean>;
  drop?: DropContext;
  /** What the "Network camera" type (`ptpip`, every platform) reads of the worker: where it keeps its initiator GUID; the rest is for tests. */
  ptpip?: PtpIpContext;
  /**
   * The operating system the worker runs on (`main.ts` passes the real one). `block` and `ptp` are registered on `linux` only. Default
   * `linux`, as `prepareConfigDir`'s: a test or caller that names no platform gets the Linux types it always had.
   */
  platform?: Platform;
  /**
   * Whether the worker runs as the desktop app (`isDesktop(env)`), decided once, here. On Linux it swaps the card reader: a desktop registers
   * `volumes` (the volumes the desktop mounted) and never `block`, a server registers `block` and never `volumes`, so no run has both.
   * It changes nothing on other platforms.
   */
  desktop?: boolean;
  /**
   * The seam of the camera's recovery on a Linux desktop: given the source's runner and log, what lets the desktop go of a camera it holds. Asked for a Linux
   * desktop only (`desktop`), once for each camera source made; default `usbReleaseOver` (the real runner's `gio`, and `/proc`). A test names its own.
   */
  usbRelease?: (run: Runner, log: (line: string) => void) => UsbRelease;
  /**
   * The seam of the `volumes` card reader: given the platform, the type when a volume lister exists for it, else `undefined`
   * (`volumesTypeFor`; the worker fills it, Windows and a Linux desktop). Absent, no platform registers `volumes`. On Linux it is asked
   * for a desktop only.
   */
  volumes?: (platform: Platform) => SourceType | undefined;
  /**
   * The seam of the Windows "Camera (USB)" source: given the platform, the type when the platform has a device helper that can read
   * portable devices (`wpdTypeFor`; the worker fills it, Windows only), else `undefined`. Absent, no platform registers `wpd`.
   */
  wpd?: (platform: Platform) => SourceType | undefined;
}

/** A check that answers from its last call for `ms`. */
function cached(check: () => Promise<boolean>, ms: number, now: () => number = Date.now): () => Promise<boolean> {
  let last: { at: number; answer: boolean } | undefined;
  return async () => {
    const t = now();
    if (last === undefined || t - last.at >= ms) last = { at: t, answer: await check() };
    return last.answer;
  };
}

/** The check the worker gives the camera type: gphoto2 on PATH, asked at most every 30 s. */
export function gphoto2Installed(): () => Promise<boolean> {
  return cached(() => commandExists('gphoto2'), GPHOTO2_CHECK_MS);
}

const blockType = (ctx: BuiltinSourceContext): SourceType<z.ZodObject> => ({
  pluginKind: 'source',
  typeId: 'block',
  displayName: 'Card reader',
  config: z.object({}),
  capabilities: BLOCK_CAPABILITIES,
  create: (instanceId, _config, deps) =>
    new BlockSource({ run: deps.run, mountRoot: ctx.mountRoot ?? MOUNT_ROOT, allowLoop: ctx.allowLoop === true, log: deps.log, instance: instanceId }),
});

const ptpType = (ctx: BuiltinSourceContext): SourceType<typeof PtpConfigSchema> => ({
  pluginKind: 'source',
  typeId: 'ptp',
  displayName: 'Camera (PTP/MTP)',
  config: PtpConfigSchema,
  capabilities: PTP_CAPABILITIES,
  validate: networkCameraProblems,
  create: (instanceId, config, deps) =>
    new PtpSource({
      run: deps.run,
      instance: instanceId,
      available: ctx.ptpAvailable,
      log: deps.log,
      networkCameras: config.network_cameras,
      reprobeMs: config.reprobe_s * 1000,
      // The camera type is registered on Linux only, so a desktop here is a Linux desktop: the one place a camera may be held by the desktop's own file manager.
      release: ctx.desktop === true ? (ctx.usbRelease ?? usbReleaseOver)(deps.run, deps.log) : undefined,
    }),
});

/**
 * The drop folder's settings, as the Sources form shows them (`title` is a field's label,
 * `description` its hint). `continuous` is for a folder that keeps receiving files, such as a camera's
 * FTP folder: a file is imported once its size and mtime have held for two polls, in a batch every
 * `continuous_interval_s`, instead of the whole folder waiting to settle.
 */
const DropConfigSchema = z.object({
  dir: z
    .string()
    .min(1)
    .meta({ widget: 'dir', title: 'Folder', description: 'The folder to watch; each folder inside it is a card.' }),
  continuous: z.boolean().default(false).meta({
    title: 'Keeps receiving files',
    description: 'For a folder a camera keeps pushing files into (FTP): each file is imported once it stops growing, in batches.',
  }),
  continuous_interval_s: z.number().int().min(15).max(3600).default(60).meta({
    title: 'Seconds between batches',
    description: 'How often a folder that keeps receiving files is checked and what is ready imported; a file is ready after two checks without change, so a pause in an upload longer than this reads as finished.',
  }),
  after_import: z.enum(AFTER_IMPORT).default('keep').meta({
    title: 'After import',
    description: 'What happens to an imported file: keep leaves it where it is, move puts it in the done folder, delete removes it; a card can differ on the Cards page. Move and delete take a file only once its own bytes are at every enabled destination that keeps a copy (Folder, Media server, rclone, Restic, Immich); a Manifest, Webhook or Script keeps none, and any file not there yet stays. They need the folder mounted read-write.',
  }),
  done_dir: z.string().refine(isDoneDirName, DONE_DIR_MESSAGE).default(DEFAULT_DONE_DIR).meta({
    title: 'Done folder',
    description: 'Where move puts imported files: one hidden folder inside the drop folder, so it is never a card.',
  }),
});

const dropType = (ctx: BuiltinSourceContext): SourceType<typeof DropConfigSchema> => ({
  pluginKind: 'source',
  typeId: 'drop',
  displayName: 'Drop folder',
  config: DropConfigSchema,
  capabilities: DROP_CAPABILITIES,
  validate: async (config, settings, context) => {
    const problems = dropRootProblems(settings, config.dir).map((problem) => ({ path: 'dir', message: dropRootMessage(problem, config.dir) }));
    // A folder that cannot be written to cannot be moved from or deleted in: refused where it is saved, not at the first job's end. A source that only reads is never tested.
    // Nor is a folder the save already refuses (a probe file would be made in the library), or one that is not absolute (it would be made in the worker's own folder),
    // or a source that is switched off: a settings file brings one in so, with a folder that may be another machine's share, and the test runs when it is switched on.
    if (config.after_import !== 'keep' && problems.length === 0 && path.isAbsolute(config.dir) && context?.enabled !== false) {
      const check = await (ctx.drop?.canWrite ?? canWrite)(config.dir);
      if (!check.ok) problems.push({ path: 'after_import', message: cannotWriteText(config.dir, check.reason) });
    }
    return problems;
  },
  create: (instanceId, config, deps) => {
    const general = (): { drop_settle_s: number; drop_rescan_s: number; poll_interval_s: number } =>
      ctx.drop?.settings().general ?? { drop_settle_s: 60, drop_rescan_s: 300, poll_interval_s: 2 };
    return new DropSource({
      dir: config.dir,
      instance: instanceId,
      settleMs: () => general().drop_settle_s * 1000,
      rescanMs: () => general().drop_rescan_s * 1000,
      tickMs: () => general().poll_interval_s * 1000,
      continuousMs: config.continuous ? config.continuous_interval_s * 1000 : undefined,
      afterImport: config.after_import,
      doneDir: config.done_dir,
      canWrite: ctx.drop?.canWrite,
      now: ctx.drop?.now,
      storedState: (volumeId) => ctx.drop?.storedState(volumeId),
      log: deps.log,
    });
  },
});

/**
 * The source types AIM ships on `ctx.platform`: the card reader (`block`, on a Linux server) and the gphoto2 camera (`ptp`, on both Linux modes), the `volumes` card
 * reader where `ctx.volumes` gives a type for the platform (Windows, and a Linux desktop), the `wpd` USB camera where `ctx.wpd` does, and everywhere the network camera (`ptpip`), the drop folder and an rclone remote. `fake` and `upload` are
 * internal sources, not types. A stored instance whose type is not registered here reads "Unknown source type", as it does today.
 */
export function builtinSourceTypes(ctx: BuiltinSourceContext = {}): SourceType[] {
  const platform = ctx.platform ?? 'linux';
  const types: SourceType[] = [];
  const linux = platform === 'linux';
  // The card reader: `block` on a Linux server, and, where a lister gives the `volumes` type (Windows, a Linux desktop), that type in the same
  // place, so no run has both and a Linux server never builds a Linux lister. The camera of Linux comes after it.
  const desktop = ctx.desktop === true;
  if (linux && !desktop) types.push(blockType(ctx) as SourceType);
  const volumes = linux && !desktop ? undefined : ctx.volumes?.(platform);
  if (volumes !== undefined) types.push(volumes);
  if (linux) types.push(ptpType(ctx) as SourceType);
  const wpd = ctx.wpd?.(platform);
  if (wpd !== undefined) types.push(wpd);
  // The network camera speaks PTP/IP itself and needs no tool, so it is on every platform (seeded on none).
  types.push(ptpipType({ ...ctx.ptpip, platform: ctx.ptpip?.platform ?? ctx.platform }) as SourceType);
  types.push(dropType(ctx) as SourceType, rcloneSourceType as SourceType);
  return types;
}
