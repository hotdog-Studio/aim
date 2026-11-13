import { z } from 'zod';
import type { Platform } from '@aim/core/platform';
import type { SourceType } from '@aim/core/plugins';
import { CAMERA_CAPABILITIES, CameraSource } from './camera/core.ts';
import { STAGING_SUFFIX, WpdTransport } from './camera/wpd-transport.ts';
import type { WpdClock, WpdHelper, WpdTransportDeps } from './camera/wpd-transport.ts';

/*
 * The "Camera (USB)" source of Windows (design §8.3, Task 205): cameras and phones plugged in over USB in PTP or MTP mode, read through
 * Windows Portable Devices by the device helper (`aim-helper.exe`). The camera rules are the core's (`camera/core.ts`), so its cards, ids
 * (`ptp-<serial>`, the same as the gphoto2 and PTP/IP types': a card's history, nickname and rules carry across the three), back-offs and
 * path safety are those of every camera. A camera is read-only to AIM: see `camera/wpd-transport.ts` (the helper commands it sends).
 *
 * Registered on `win32` only, and only when the device helper has `wpd.list`; seeded on a NEW Windows install (`defaultSourceInstances`).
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
}

/** Cameras over USB on Windows: the camera core over the WPD transport. Its cards' port keys are `wpd:<digest of the device id>`. */
export class WpdSource extends CameraSource {
  constructor(deps: WpdSourceDeps) {
    const transport = new WpdTransport({ helper: deps.helper, timers: deps.timers, log: deps.log, newTag: deps.newTag, stat: deps.stat });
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

/** What the worker tells the type about itself. */
export interface WpdContext {
  helper: () => WpdHelper | undefined;
  log: (line: string) => void;
  timers?: WpdClock;
  platform?: Platform;
}

export const wpdType = (ctx: WpdContext): SourceType<typeof WpdConfigSchema> => ({
  pluginKind: 'source',
  typeId: 'wpd',
  displayName: 'Camera (USB)',
  config: WpdConfigSchema,
  capabilities: WPD_CAPABILITIES,
  create: (instanceId, _config, deps) => new WpdSource({ helper: ctx.helper, timers: ctx.timers, log: deps.log, instance: instanceId, platform: ctx.platform }),
});

/**
 * The seam `builtinSourceTypes` calls: the type on `win32` when the device helper is running and has `wpd.list`, else undefined (nothing
 * of this source is registered; a stored `wpd` instance then reads "unknown source type", once). An absent or older helper is said in the
 * log, once, here; the worker already reported a helper that could not start.
 */
export function wpdTypeFor(platform: Platform, ctx: WpdContext): SourceType | undefined {
  if (platform !== 'win32') return undefined;
  const helper = ctx.helper();
  if (helper?.has('wpd.list') === true) return wpdType(ctx) as SourceType;
  ctx.log(
    helper === undefined
      ? 'wpd: there is no device helper, so Camera (USB) is not available'
      : 'wpd: the Windows helper is an older aim-helper.exe with no portable-device commands, so Camera (USB) is not available; build AIM again to replace it',
  );
  return undefined;
}
