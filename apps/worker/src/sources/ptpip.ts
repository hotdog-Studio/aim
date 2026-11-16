import { z } from 'zod';
import type { SourceType } from '@aim/core/plugins';
import type { Platform } from '@aim/core/platform';
import { CAMERA_CAPABILITIES, CameraSource } from './camera/core.ts';
import { PtpConfigSchema, cameraAddressesField, ptpipCameraProblems } from './ptp.ts';
import { PtpIpTransport, STAGING_SUFFIX } from './ptpip/transport.ts';
import type { GuidStore, LocalStore } from './ptpip/transport.ts';
import type { Connect, Timers } from './ptpip/session.ts';

/*
 * The "Network camera" source (design §8.2, Task 202): cameras reached by address over PTP/IP, through the client in `ptpip/`, with no
 * external program; registered on every platform and seeded on none (no default instance). The camera rules are the core's, so its
 * cards, ids (`ptp-<serial>`, the same as the gphoto2 type's: a card's nickname and rules carry across the two, and its history between this type and
 * the USB one, but a camera first imported through gphoto2 is read again once: its files are keyed by a rounded size and no time) and
 * behaviour are those of a USB or gphoto2 network camera. A camera is read-only to AIM: see `ptpip/packets.ts` (the allow-list).
 */

/** The type's config: the addresses, and how long an idle camera is left before it is asked again (as the gphoto2 type's). */
export const PtpIpConfigSchema = z.object({
  cameras: cameraAddressesField({
    title: 'Cameras',
    description:
      'Cameras reached over Wi-Fi or Ethernet, by address: host or host:port (port 15740 unless given), one per line. AIM speaks PTP/IP to them directly; the camera must be in its network transfer mode.',
  }),
  reprobe_s: PtpConfigSchema.shape.reprobe_s,
});

/** Capabilities as the camera type's. */
export const PTPIP_CAPABILITIES = CAMERA_CAPABILITIES;

/** What the type is made of; every part but the addresses is for the worker's wiring and the tests. */
export interface PtpIpSourceDeps {
  cameras: readonly string[];
  guids?: GuidStore;
  connect?: Connect;
  timers?: Timers;
  store?: LocalStore;
  batchSize?: number;
  now?: () => number;
  instance?: string;
  log?: (line: string) => void;
  /** `reprobe_s` in ms; default 300 s. */
  reprobeMs?: number;
  platform?: Platform;
  /** The zone the worker renders dates in; default this process's own (see `PtpIpTransportDeps.tz`). */
  tz?: string;
}

/** Cameras over PTP/IP: the camera core over the PTP/IP transport. Its cards' port keys are `ptpip:<host>:<port>`. */
export class PtpIpSource extends CameraSource {
  constructor(deps: PtpIpSourceDeps) {
    const transport = new PtpIpTransport({ cameras: deps.cameras, guids: deps.guids, connect: deps.connect, timers: deps.timers, store: deps.store, tz: deps.tz, log: deps.log });
    super({
      transport,
      kind: 'ptpip',
      toolName: 'the PTP/IP client',
      portOf: (key) => transport.portOf(key),
      batchSize: deps.batchSize,
      now: deps.now,
      instance: deps.instance,
      log: deps.log,
      reprobeMs: deps.reprobeMs,
      platform: deps.platform,
      // A copy is written as <name>.part and renamed: the core refuses a camera file that would collide with one.
      stagingSuffix: STAGING_SUFFIX,
    });
  }
}

/** What the worker tells the type about itself; every part is optional. */
export interface PtpIpContext {
  guids?: GuidStore;
  connect?: Connect;
  timers?: Timers;
  store?: LocalStore;
  platform?: Platform;
  /** The zone the worker renders dates in (its `TZ`); default this process's own. */
  tz?: string;
}

export const ptpipType = (ctx: PtpIpContext = {}): SourceType<typeof PtpIpConfigSchema> => ({
  pluginKind: 'source',
  typeId: 'ptpip',
  displayName: 'Network camera',
  config: PtpIpConfigSchema,
  capabilities: PTPIP_CAPABILITIES,
  validate: ptpipCameraProblems,
  create: (instanceId, config, deps) =>
    new PtpIpSource({
      cameras: config.cameras,
      guids: ctx.guids,
      connect: ctx.connect,
      timers: ctx.timers,
      store: ctx.store,
      instance: instanceId,
      log: deps.log,
      reprobeMs: config.reprobe_s * 1000,
      platform: ctx.platform,
      tz: ctx.tz,
    }),
});
