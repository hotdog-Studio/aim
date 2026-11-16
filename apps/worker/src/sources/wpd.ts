import { z } from 'zod';
import type { Platform } from '@aim/core/platform';
import type { SourceType } from '@aim/core/plugins';
import { CAMERA_CAPABILITIES, CameraSource } from './camera/core.ts';
import { STAGING_SUFFIX, WpdTransport } from './camera/wpd-transport.ts';
import type { WpdClock, WpdHelper, WpdTransportDeps } from './camera/wpd-transport.ts';

/*
 * The "Camera (USB)" source of Windows (design §8.3, Task 205): cameras and phones plugged in over USB in PTP or MTP mode, read through
 * Windows Portable Devices by the device helper (`aim-helper.exe`). The camera rules are the core's (`camera/core.ts`), so its cards, ids
 * (`ptp-<serial>`, the same as the gphoto2 and PTP/IP types': a card's nickname and rules carry across the three, and its history between this
 * type and PTP/IP, but a camera first imported through gphoto2 is read again once: its files are keyed by a rounded size and no time), back-offs and
 * path safety are those of every camera. A camera is read-only to AIM: see `camera/wpd-transport.ts` (the helper commands it sends).
 *
 * Registered on every `win32` worker (as the card reader is; Linux and macOS register nothing); seeded on a NEW Windows install (`defaultSourceInstances`).
 * With no device helper it lists nothing; with a helper that has no portable-device commands an instance is refused once (`OLD_HELPER_MESSAGE`).
 * A card reader or USB stick is mass storage, which the helper never lists as a portable device: that is the `volumes` source's.
 */

/** Capabilities as the camera type's: one job at a time, released after every job, gated by its camera folders, nothing to mount and no eject. */
export const WPD_CAPABILITIES = CAMERA_CAPABILITIES;

/** The type has no settings of its own: every portable device that speaks PTP or MTP is a camera, and one can be ignored per card as any card can. */
export const WpdConfigSchema = z.object({});

/** What a source is made of; every part but the helper is for the tests. */
export interface WpdSourceDeps {
  /** The running device helper, or undefined while there is none (never started, restarting, down). */
  helper: () => WpdHelper | undefined;
  timers?: WpdClock;
  newTag?: () => string;
  /** What the disk says of a finished copy; default `lstat` (see `WpdTransportDeps.stat`). */
  stat?: NonNullable<WpdTransportDeps['stat']>;
  batchSize?: number;
  now?: () => number;
  instance?: string;
  log?: (line: string) => void;
  /** The platform the copies land on; default `win32`, the only platform with a helper. */
  platform?: Platform;
  /** The zone the worker renders dates in; default this process's own (see `WpdTransportDeps.tz`). */
  tz?: string;
}

/** Cameras over USB on Windows: the camera core over the WPD transport. Its cards' port keys are `wpd:<digest of the device id>`. */
export class WpdSource extends CameraSource {
  constructor(deps: WpdSourceDeps) {
    const transport = new WpdTransport({ helper: deps.helper, timers: deps.timers, log: deps.log, newTag: deps.newTag, stat: deps.stat, tz: deps.tz });
    super({
      transport,
      kind: 'wpd',
      toolName: 'the Windows helper',
      portOf: (key) => transport.portOf(key),
      batchSize: deps.batchSize,
      now: deps.now,
      instance: deps.instance,
      log: deps.log,
      platform: deps.platform ?? 'win32',
      // The helper writes <name>.part and renames it: the core refuses a camera file that would collide with one.
      stagingSuffix: STAGING_SUFFIX,
    });
  }
}

/** What a Camera (USB) instance says when the helper in the build is older than this AIM: reported once, as the one reason the instance is not built. */
export const OLD_HELPER_MESSAGE =
  'The Windows helper (aim-helper.exe) is older than this AIM and cannot read USB cameras; build AIM again to replace it';

/** What the worker tells the type about itself. */
export interface WpdContext {
  helper: () => WpdHelper | undefined;
  log: (line: string) => void;
  timers?: WpdClock;
  platform?: Platform;
  /** The zone the worker renders dates in (its `TZ`); default this process's own. */
  tz?: string;
  /** The helper that started has no portable-device commands (an older exe): `create` then refuses with `OLD_HELPER_MESSAGE`. Decided when the type is registered. */
  tooOld?: boolean;
}

export const wpdType = (ctx: WpdContext): SourceType<typeof WpdConfigSchema> => ({
  pluginKind: 'source',
  typeId: 'wpd',
  displayName: 'Camera (USB)',
  config: WpdConfigSchema,
  capabilities: WPD_CAPABILITIES,
  create: (instanceId, _config, deps) => {
    if (ctx.tooOld === true) throw new Error(OLD_HELPER_MESSAGE);
    return new WpdSource({ helper: ctx.helper, timers: ctx.timers, log: deps.log, instance: instanceId, platform: ctx.platform, tz: ctx.tz });
  },
});

/**
 * The seam `builtinSourceTypes` calls: the type on every `win32` worker, as the card reader is (a worker with no helper has a camera source that
 * lists nothing, and the one report of a helper that could not start covers it). Linux and macOS: nothing. When the device helper that started has
 * no `wpd.list` (an older exe) the type is registered but an instance is refused, once, with `OLD_HELPER_MESSAGE`; both cases are said in the log
 * here, once. The decision is made now, at registration, when the helper has just started: a helper restarting later is not an older one.
 */
export function wpdTypeFor(platform: Platform, ctx: WpdContext): SourceType | undefined {
  if (platform !== 'win32') return undefined;
  const helper = ctx.helper();
  const tooOld = helper !== undefined && !helper.has('wpd.list');
  if (helper === undefined) ctx.log('wpd: there is no device helper, so Camera (USB) lists no camera');
  else if (tooOld) ctx.log('wpd: the Windows helper is an older aim-helper.exe with no portable-device commands, so Camera (USB) cannot be used; build AIM again to replace it');
  return wpdType({ ...ctx, tooOld }) as SourceType;
}
