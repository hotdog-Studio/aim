import { z } from 'zod';
import type { SourceConfigProblem } from '@aim/core/plugins';
import type { AppSettings } from '@aim/core/settings';
import type { Runner } from '../sys.ts';
import { CameraSession, CameraSource, DEFAULT_REPROBE_S } from './camera/core.ts';
import type { CameraSessionDeps } from './camera/core.ts';
import { Gphoto2Transport } from './camera/gphoto2-transport.ts';
import type { UsbRelease } from './camera/usb-access-linux.ts';
import { portKeyOf } from './ptpip/transport.ts';

/*
 * The camera source of a Linux install, wired: `CameraSource` (camera/core.ts) holds every rule, `Gphoto2Transport`
 * (camera/gphoto2-transport.ts) holds every gphoto2 call, and this file holds what is neither: the source's config (the network
 * camera addresses and how they are read) and the two names the rest of the worker, and the tests, have always imported.
 */

const ADDRESS_SEPARATOR = /[,\r\n]+/;
const HOST_NAME = /^[A-Za-z\d][\w.-]*$/;
const IPV6_HOST = /^\[[\dA-Fa-f:.]+\]$/;
const PORT_SUFFIX = /^:(\d{1,5})$/;

/**
 * The addresses in the `network_cameras` text, or in the entries of its list: split on commas and line
 * breaks, trimmed, blanks dropped, an address given twice (in any case) kept once.
 */
export function parseNetworkCameras(input: string | readonly string[]): string[] {
  const seen = new Set<string>();
  const addresses: string[] = [];
  for (const entry of (typeof input === 'string' ? [input] : input).flatMap((e) => e.split(ADDRESS_SEPARATOR))) {
    const address = entry.trim();
    if (address === '' || seen.has(address.toLowerCase())) continue;
    seen.add(address.toLowerCase());
    addresses.push(address);
  }
  return addresses;
}

/** `host[:port]` or `[ipv6]:port` into the host and the `:port` rest (empty without one). */
export function splitHostPort(entry: string): [string, string] {
  const cut = entry.startsWith('[') ? entry.indexOf(']') + 1 : entry.lastIndexOf(':');
  return cut <= 0 ? [entry, ''] : [entry.slice(0, cut), entry.slice(cut)];
}

/** A host name or IPv4 address, or a bracketed IPv6 address, with an optional port of 1–65535. */
export function isNetworkAddress(entry: string): boolean {
  const [host, rest] = splitHostPort(entry);
  if (!HOST_NAME.test(host) && !IPV6_HOST.test(host)) return false;
  if (rest === '') return true;
  const port = Number(PORT_SUFFIX.exec(rest)?.[1] ?? 0);
  return port >= 1 && port <= 65_535;
}

/** A stored `network_cameras` is a list; one saved as text (commas or line breaks) before the list field is the list of that one entry, which the parse below splits. */
const addressList = (value: unknown): unknown => (typeof value === 'string' ? [value] : value);

/**
 * The settings field that holds camera addresses, as the Settings form draws it: a list of strings (one per line), text saved before the
 * list field read as the list it was, every entry checked as `host` or `host:port`. The gphoto2 camera type and the PTP/IP one share it.
 */
export const cameraAddressesField = (meta: { title: string; description: string }) =>
  z
    .preprocess(
      addressList,
      z
        .array(z.string())
        .transform((entries, ctx) => {
          // Parsed once: the list that is checked is the list that is kept.
          const addresses = parseNetworkCameras(entries);
          const wrong = addresses.find((address) => !isNetworkAddress(address));
          if (wrong !== undefined) {
            ctx.issues.push({
              code: 'custom',
              input: entries,
              message: `"${wrong}" is not an address: use host or host:port, one per line or separated by commas`,
            });
          }
          return addresses;
        })
        .default([]),
    )
    .meta(meta);

/**
 * The camera source's config. `network_cameras` is a list of strings, which the Settings form draws as
 * its one-per-line control; text saved before that, separated by commas or line breaks, is read
 * as the list it was. `reprobe_s` is how long an idle network camera is left before it is asked again
 * (it was a constant before).
 */
export const PtpConfigSchema = z.object({
  network_cameras: cameraAddressesField({
    title: 'Network cameras',
    description: 'Cameras reached over Wi-Fi or Ethernet (PTP/IP), by address: host or host:port, one per line. USB cameras need no entry.',
  }),
  reprobe_s: z
    .number()
    .int()
    .min(60)
    .max(3600)
    .default(DEFAULT_REPROBE_S)
    .meta({
      title: 'Re-probe idle network cameras after (s)',
      description:
        'How long an idle network camera (no job running, not busy or unreachable) is left before it is asked again whether it is there; a camera that sleeps is imported within about this long of waking.',
    }),
});

/** The addresses a stored `network_cameras` holds, whether it is the list or the text of before the list field. */
const addressesOf = (stored: unknown): string[] => {
  if (typeof stored === 'string') return parseNetworkCameras(stored);
  return Array.isArray(stored) ? parseNetworkCameras(stored.filter((a): a is string => typeof a === 'string')) : [];
};

/** The settings key that holds a camera type's addresses. */
const ADDRESS_KEY = { ptp: 'network_cameras', ptpip: 'cameras' } as const;
type CameraType = keyof typeof ADDRESS_KEY;

/**
 * Whether two entries name one camera. Two gphoto2 (`ptp`) entries are the same camera when they are the same text in any case, as they
 * always were; when a PTP/IP (`ptpip`) entry is one of them they are the same when they name the same host and port (the port left out is 15740).
 */
function sameCamera(a: string, aType: CameraType, b: string, bType: CameraType): boolean {
  if (aType === 'ptp' && bType === 'ptp') return a.toLowerCase() === b.toLowerCase();
  return portKeyOf(a) === portKeyOf(b);
}

/** The refusal of an address that two enabled camera instances would both poll, whatever their types. */
function addressProblems(addresses: string[], own: CameraType, settings: AppSettings): SourceConfigProblem[] {
  const polled = settings.sources
    .filter((instance) => (instance.type === 'ptp' || instance.type === 'ptpip') && instance.enabled)
    .map((instance) => {
      const type: CameraType = instance.type === 'ptpip' ? 'ptpip' : 'ptp';
      return { type, addresses: addressesOf((instance.config as Record<string, unknown>)[ADDRESS_KEY[type]]) };
    });
  return addresses
    .filter((address) => polled.filter((p) => p.addresses.some((other) => sameCamera(address, own, other, p.type))).length > 1)
    .map((address) => ({ path: ADDRESS_KEY[own], message: `${address} is also configured on another camera instance` }));
}

/**
 * An address two camera instances both poll would be two devices fighting over one camera, so the save is refused. A
 * network camera is reached through gphoto2 (`ptp`) or through the PTP/IP client (`ptpip`), and the same address on both is the same refusal;
 * the duplicate-id hold of the device manager is the second net. Disabled instances poll nothing and do not count.
 */
export function networkCameraProblems(config: { network_cameras: string[] }, settings: AppSettings): SourceConfigProblem[] {
  return addressProblems(config.network_cameras, 'ptp', settings);
}

/** The same check for a `ptpip` instance's own list, `cameras`. */
export function ptpipCameraProblems(config: { cameras: string[] }, settings: AppSettings): SourceConfigProblem[] {
  return addressProblems(config.cameras, 'ptpip', settings);
}

/** One job at a time, released after every job, gated by its camera folders (the store prefix stripped); "Safe to remove" and Unmount once done, though there is nothing to mount. */
export { CAMERA_CAPABILITIES as PTP_CAPABILITIES } from './camera/core.ts';

/** Cameras in PTP/MTP mode, through the gphoto2 CLI; their files are downloaded into the job's work dir. */
export class PtpSource extends CameraSource {
  private readonly run: Runner;
  private readonly release: UsbRelease | undefined;

  /**
   * `available`: whether gphoto2 is installed; without it no camera is polled and nothing fails (the
   * default camera instance of an install that has no gphoto2). Absent: always polled.
   * `networkCameras`: addresses (`host` or `host:port`) of PTP/IP cameras, each polled on its `ptpip:` port.
   */
  constructor(deps: {
    run: Runner;
    batchSize?: number;
    now?: () => number;
    /** The pause while a camera answers busy during a download (default: an abortable timer). */
    wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
    instance?: string;
    available?: () => Promise<boolean>;
    log?: (line: string) => void;
    networkCameras?: readonly string[];
    /** `reprobe_s` in ms; default 300 s. */
    reprobeMs?: number;
    /** On a Linux desktop: what lets the desktop go of a camera it holds, and names the program that still does (`usbReleaseOver`). Absent everywhere else. */
    release?: UsbRelease;
  }) {
    const transport = new Gphoto2Transport({ run: deps.run, networkCameras: parseNetworkCameras(deps.networkCameras ?? []), release: deps.release });
    super({
      transport,
      kind: 'ptp',
      toolName: 'gphoto2',
      portOf: (key) => transport.portOf(key),
      batchSize: deps.batchSize,
      now: deps.now,
      wait: deps.wait,
      instance: deps.instance,
      available: deps.available,
      log: deps.log,
      reprobeMs: deps.reprobeMs,
    });
    this.run = deps.run;
    this.release = deps.release;
  }

  protected override openSession(deps: CameraSessionDeps): PtpSession {
    return new PtpSession({
      volumeId: deps.volumeId,
      port: deps.port.key,
      run: this.run,
      release: this.release,
      batchSize: deps.batchSize,
      now: deps.now,
      wait: deps.wait,
      log: deps.log,
      label: deps.label,
      onBusyListing: deps.onBusyListing,
      onListed: deps.onListed,
      onClose: deps.onClose,
    });
  }
}

/** One camera, through gphoto2 on its port. Nothing is held between calls: the camera is free once no gphoto2 process runs. */
export class PtpSession extends CameraSession {
  constructor(deps: Omit<CameraSessionDeps, 'port' | 'transport'> & { port: string; run: Runner; release?: UsbRelease }) {
    const { port, run, release, ...rest } = deps;
    const transport = new Gphoto2Transport({ run, release });
    super({ ...rest, port: transport.portOf(port), transport });
  }
}
