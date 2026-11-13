import { z } from 'zod';
import type { SourceConfigProblem } from '@aim/core/plugins';
import type { AppSettings } from '@aim/core/settings';
import type { Runner } from '../sys.ts';
import { CAMERA_CAPABILITIES, CameraSession, CameraSource, DEFAULT_REPROBE_S } from './camera/core.ts';
import type { CameraSessionDeps } from './camera/core.ts';
import { Gphoto2Transport } from './camera/gphoto2-transport.ts';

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
function splitHostPort(entry: string): [string, string] {
  const cut = entry.startsWith('[') ? entry.indexOf(']') + 1 : entry.lastIndexOf(':');
  return cut <= 0 ? [entry, ''] : [entry.slice(0, cut), entry.slice(cut)];
}

/** A host name or IPv4 address, or a bracketed IPv6 address, with an optional port of 1–65535. */
function isNetworkAddress(entry: string): boolean {
  const [host, rest] = splitHostPort(entry);
  if (!HOST_NAME.test(host) && !IPV6_HOST.test(host)) return false;
  if (rest === '') return true;
  const port = Number(PORT_SUFFIX.exec(rest)?.[1] ?? 0);
  return port >= 1 && port <= 65_535;
}

/** A stored `network_cameras` is a list; one saved as text (commas or line breaks) before the list field is the list of that one entry, which the parse below splits. */
const addressList = (value: unknown): unknown => (typeof value === 'string' ? [value] : value);

/**
 * The camera source's config. `network_cameras` is a list of strings, which the Settings form draws as
 * its one-per-line control (D41); text saved before that, separated by commas or line breaks, is read
 * as the list it was. `reprobe_s` is how long an idle network camera is left before it is asked again
 * (decision 7 of Task 129; it was a constant before).
 */
export const PtpConfigSchema = z.object({
  network_cameras: z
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
    .meta({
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

/**
 * An address two camera instances both poll would be two devices fighting over one camera, so
 * the save is refused (the hook of Task 91). Disabled instances poll nothing and do not count.
 */
export function networkCameraProblems(config: { network_cameras: string[] }, settings: AppSettings): SourceConfigProblem[] {
  const polled = settings.sources
    .filter((instance) => instance.type === 'ptp' && instance.enabled)
    .map((instance) => new Set(addressesOf((instance.config as { network_cameras?: unknown }).network_cameras).map((a) => a.toLowerCase())));
  return config.network_cameras
    .filter((address) => polled.filter((addresses) => addresses.has(address.toLowerCase())).length > 1)
    .map((address) => ({ path: 'network_cameras', message: `${address} is also configured on another camera instance` }));
}

/** One job at a time, released after every job, gated by its camera folders (the store prefix stripped); "Safe to remove" and Unmount once done, though there is nothing to mount. */
export const PTP_CAPABILITIES = CAMERA_CAPABILITIES;

/** Cameras in PTP/MTP mode, through the gphoto2 CLI; their files are downloaded into the job's work dir. */
export class PtpSource extends CameraSource {
  private readonly run: Runner;

  /**
   * `available`: whether gphoto2 is installed; without it no camera is polled and nothing fails (the
   * default camera instance of an install that has no gphoto2). Absent: always polled.
   * `networkCameras`: addresses (`host` or `host:port`) of PTP/IP cameras, each polled on its `ptpip:` port.
   */
  constructor(deps: {
    run: Runner;
    batchSize?: number;
    now?: () => number;
    instance?: string;
    available?: () => Promise<boolean>;
    log?: (line: string) => void;
    networkCameras?: readonly string[];
    /** `reprobe_s` in ms; default 300 s. */
    reprobeMs?: number;
  }) {
    const transport = new Gphoto2Transport({ run: deps.run, networkCameras: parseNetworkCameras(deps.networkCameras ?? []) });
    super({
      transport,
      kind: 'ptp',
      toolName: 'gphoto2',
      portOf: (key) => transport.portOf(key),
      batchSize: deps.batchSize,
      now: deps.now,
      instance: deps.instance,
      available: deps.available,
      log: deps.log,
      reprobeMs: deps.reprobeMs,
    });
    this.run = deps.run;
  }

  protected override openSession(deps: CameraSessionDeps): PtpSession {
    return new PtpSession({
      volumeId: deps.volumeId,
      port: deps.port.key,
      run: this.run,
      batchSize: deps.batchSize,
      now: deps.now,
      onBusyListing: deps.onBusyListing,
      onListed: deps.onListed,
      onClose: deps.onClose,
    });
  }
}

/** One camera, through gphoto2 on its port. Nothing is held between calls: the camera is free once no gphoto2 process runs. */
export class PtpSession extends CameraSession {
  constructor(deps: Omit<CameraSessionDeps, 'port' | 'transport'> & { port: string; run: Runner }) {
    const { port, run, ...rest } = deps;
    const transport = new Gphoto2Transport({ run });
    super({ ...rest, port: transport.portOf(port), transport });
  }
}
