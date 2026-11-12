import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isCameraPath } from '@aim/core/media';
import { promised } from '@aim/core/util';
import { BusyError, CAMERA_UNREACHABLE_MESSAGE } from '@aim/core/plugins';
import type {
  DeviceInfo,
  Materialized,
  Source,
  SourceCapabilities,
  SourceConfigProblem,
  SourceFile,
  SourceSession,
} from '@aim/core/plugins';
import type { AppSettings } from '@aim/core/settings';
import { messageOf } from '../errors.ts';
import { SysError } from '../sys.ts';
import type { RunOptions, RunResult, Runner } from '../sys.ts';
import {
  assertSafeArgs,
  isBusyError,
  parseAutoDetect,
  parseListFiles,
  parseListFolders,
  parseSummaryLabel,
  parseSummaryModel,
  parseSummarySerial,
  stripStore,
} from './gphoto2-parse.ts';
import type { PtpFile } from './gphoto2-parse.ts';
import type { ManagerHooks } from './hooks.ts';

/** `--auto-detect` and `--summary`: a camera that does not answer must not stall the device poll. */
const PROBE_TIMEOUT_MS = 30_000;
/**
 * A network camera that is off or asleep does not refuse, it stays silent: its `--summary` gets this
 * long, not the USB probe's 30 s, because every source's cards wait for the poll it runs in.
 */
const NETWORK_PROBE_TIMEOUT_MS = 10_000;
/**
 * A camera whose `--summary` failed (not busy) is asked again only after this: each try can take
 * the whole probe timeout, and every source's cards wait for the poll it runs in.
 */
const FAILED_PROBE_RETRY_MS = 30_000;
/**
 * A camera whose listing was busy is listed busy, and not asked again, until this has passed since
 * that listing (R149): one whose `--summary` answers while its listing stays busy would otherwise be
 * admitted on every poll. Each further busy listing waits the next entry, the last repeating; a
 * listing that works, or the port left, starts it over. A network camera that does not answer waits
 * the same way between its probes.
 */
const BUSY_LISTING_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];

/**
 * An idle network camera that answered is asked again once the `reprobe_s` setting has passed since its
 * last answer (R542, decision 7 of Task 129): it has no USB port to leave, so a camera switched off and on
 * again is only noticed by being asked. The default is the ladder's cap, so a camera that sleeps is woken
 * no oftener than a silent one is tried.
 */
const DEFAULT_REPROBE_S = (BUSY_LISTING_BACKOFF_MS.at(-1) ?? 300_000) / 1000;

/**
 * A busy listing that is older than this when the next one comes no longer counts toward the streak (SW-B-07): a camera that was busy
 * once an hour ago starts at the first rung, not at the 300 s one an earlier evening's streak left. Twice the top rung.
 */
const BUSY_LISTING_DECAY_MS = 2 * (BUSY_LISTING_BACKOFF_MS.at(-1) ?? 300_000);

/** The wait after the `attempts`-th failure in a row (1-based): the ladder's entry, the last one repeating. */
const backoffMs = (attempts: number): number => BUSY_LISTING_BACKOFF_MS[Math.min(attempts - 1, BUSY_LISTING_BACKOFF_MS.length - 1)];
/** `--list-files` walks every folder of every store, and a phone can hold tens of thousands of files. */
const LIST_TIMEOUT_MS = 5 * 60_000;
/**
 * The camera-folders check's listing stands in for the next scan's within this: an auto-import scans right
 * after the check, while a manual import much later lists the camera afresh.
 */
const LISTING_REUSE_MS = 60_000;
/** A download call gets at least ten minutes (R151)… */
const BATCH_TIMEOUT_MS = 10 * 60_000;
/** …and longer when its files are too big to move in that time at this slowest working rate. */
const SLOWEST_BYTES_PER_S = 2 * 1024 * 1024;
const DEFAULT_BATCH_SIZE = 20;
/** Progress moves once per call, so a call holds at most this (~9 s at 30 MB/s) or one bigger file. */
const BATCH_BYTES = 256 * 1024 * 1024;

/**
 * Ports a camera answers on: USB, and PTP/IP for a network camera. gphoto2's disk port lists every
 * mounted folder holding a DCIM, the block source's own cards among them, which must not come back
 * as cameras.
 */
const CAMERA_PORT = /^(usb|ptpip):/;

/** gphoto2's port for a camera reached by address: `ptpip:<host>[:<port>]`. */
const NETWORK_PORT_PREFIX = 'ptpip:';
/** What a network camera is called when its summary prints no model. */
const NETWORK_MODEL = 'Network camera';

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

const NOT_LISTED = "Not in the camera's file list";
const UNSAFE_PATH = 'unsafe path';
const NOT_DOWNLOADED = 'gphoto2 did not download this file';

/** Every gphoto2 call: the argument guard first, and English messages for the parsers (R157). */
async function gphoto2(run: Runner, args: string[], opts: RunOptions): Promise<RunResult> {
  assertSafeArgs(args);
  return await run('gphoto2', args, { ...opts, env: { ...opts.env, LC_ALL: 'C' } });
}

/** gphoto2's own error line (`*** Error (-7: 'PTP I/O Error') ***` → `Error (-7: 'PTP I/O Error')`), else the message. */
function gphoto2Error(e: unknown): string {
  const stderr = e instanceof SysError ? e.stderr : '';
  const line = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .findLast((l) => l.startsWith('*** Error'));
  return line === undefined ? messageOf(e) : line.replace(/^\*{3} ?/, '').replace(/ ?\*{3}$/, '');
}

/**
 * `ptp-<serial>`, or `ptp-<model>-<port>` for a camera that reports no serial number; `ptp-<port>` for a
 * network camera that has not answered yet, whose model is not known (`''`).
 */
function ptpVolumeId(model: string, port: string, serial: string | null): string {
  if (serial !== null) return `ptp-${serial}`;
  return model === '' ? `ptp-${port}` : `ptp-${model}-${port}`;
}

/** The camera as the manager lists it: `label` is the name its card shows (O1, R663), left out when no name is known. */
function ptpDevice(model: string, port: string, serial: string | null, instance: string, label?: string): DeviceInfo {
  const device: DeviceInfo = { id: ptpVolumeId(model, port, serial), sourceKind: 'ptp', sourceInstance: instance, port };
  return { ...device, ...(model === '' ? {} : { model }), ...(label === undefined ? {} : { label }) };
}

const isNetworkPort = (port: string): boolean => port.startsWith(NETWORK_PORT_PREFIX);

/**
 * The name a camera's card shows instead of its `ptp-<serial>` id: what its `--summary` calls it (`Sony ZV-E10`), else for a
 * USB camera the model `--auto-detect` printed; none for a network camera whose summary names nothing (its model is then
 * a placeholder). The id, the model and the rules key stay as they are; a nickname still wins in the web.
 */
function cameraName(port: string, model: string, summaryLabel: string | undefined): string | undefined {
  if (summaryLabel !== undefined) return summaryLabel;
  return isNetworkPort(port) || model === '' ? undefined : model;
}
/** The address behind a `ptpip:` port. */
const addressOf = (port: string): string => port.slice(NETWORK_PORT_PREFIX.length);

/** One job at a time, released after every job, gated by its camera folders (the store prefix stripped); "Safe to remove" and Unmount once done, though there is nothing to mount. */
export const PTP_CAPABILITIES: SourceCapabilities = { mounts: false, camera: true, cameraFolders: true, removable: true };

/** What `--summary` said about the camera on a port. */
interface Probe {
  model: string;
  /** null: the camera reports no serial number. */
  serial: string | null;
  /** The name its card shows (`cameraName`); undefined when none is known. */
  label: string | undefined;
  /** An open or a listing found the camera busy, so a later poll asks again (R149). */
  stale: boolean;
  /** When the camera last answered a `--summary`; an idle network camera is asked again `reprobeMs` after it (R542). */
  at: number;
}

type Summary = { busy: true } | { busy: false; serial: string | null; model: string | undefined; label: string | undefined };

/** Cameras in PTP/MTP mode, through the gphoto2 CLI; their files are downloaded into the job's work dir. */
export class PtpSource implements Source, ManagerHooks {
  readonly kind = 'ptp';
  readonly instance: string;
  readonly capabilities = PTP_CAPABILITIES;
  private readonly run: Runner;
  private readonly available: (() => Promise<boolean>) | undefined;
  private readonly log: (line: string) => void;
  /** The last `available()` answer, so an absent gphoto2 is said once, not on every poll. */
  private wasAvailable = true;
  private readonly batchSize: number;
  private readonly now: () => number;
  /** By port. `--summary` claims the camera, so it runs once per plug-in, not on every poll. */
  private readonly probes = new Map<string, Probe>();
  /** By port: the model whose `--summary` last failed (not busy), when that try ended, and how many failed in a row. */
  private readonly failedProbes = new Map<string, { model: string; at: number; attempts: number }>();
  /** By port: the model whose listing was last busy, when that listing ended, and how many in a row (R149). */
  private readonly busyListings = new Map<string, { model: string; at: number; attempts: number }>();
  /** The `ptpip:` port of every configured network camera. */
  private readonly networkPorts: string[];
  /** By port: how many sessions are open, a job holding the camera while it runs; an idle camera is one with none (R542). */
  private readonly openSessions = new Map<string, number>();
  /** The network cameras whose streak of failures was logged, so the next failure says nothing until one answers. */
  private readonly unreachable = new Set<string>();
  /** The network port whose open sessions are all held by a card that only waits for the user: no job runs there (R528). */
  private readonly idlePorts = new Set<string>();
  /** How long an idle network camera is left before it is asked again (`reprobe_s`, R542). */
  private readonly reprobeMs: number;
  /** By port: the tail of its `--summary` calls, which never rejects, so two claims never overlap on one camera (396). */
  private readonly summaryQueue = new Map<string, Promise<unknown>>();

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
    this.reprobeMs = deps.reprobeMs ?? DEFAULT_REPROBE_S * 1000;
    this.instance = deps.instance ?? this.kind;
    this.available = deps.available;
    this.log = deps.log ?? ((line) => console.warn(line));
    this.run = deps.run;
    this.batchSize = deps.batchSize ?? DEFAULT_BATCH_SIZE;
    this.now = deps.now ?? Date.now;
    this.networkPorts = parseNetworkCameras(deps.networkCameras ?? []).map((a) => NETWORK_PORT_PREFIX + a);
  }

  async poll(): Promise<DeviceInfo[]> {
    if (!(await this.installed())) return [];
    const { stdout } = await gphoto2(this.run, ['--auto-detect'], { timeoutMs: PROBE_TIMEOUT_MS });
    // A configured address is asked on its own; a row `--auto-detect` printed for it would be a second camera.
    const detected = parseAutoDetect(stdout).filter((c) => CAMERA_PORT.test(c.port) && !this.networkPorts.includes(c.port));
    const configured = this.networkPorts.map((port) => ({ model: this.probes.get(port)?.model ?? '', port }));
    const cameras = [...detected, ...configured];
    // A port that was left forgets its camera: whatever is plugged in there next is asked afresh.
    const ports = new Set(cameras.map((c) => c.port));
    for (const byPort of [this.probes, this.failedProbes, this.busyListings, this.openSessions, this.idlePorts, this.summaryQueue]) {
      for (const port of byPort.keys()) if (!ports.has(port)) byPort.delete(port);
    }
    // A streak that was logged ends with the port, so the next failure there is a first one again.
    for (const port of this.unreachable) if (!ports.has(port)) this.unreachable.delete(port);
    const devices = await Promise.all(cameras.map((c) => this.deviceOf(c.model, c.port)));
    return devices.filter((d) => d !== undefined);
  }

  /**
   * The camera on `port`, by the serial number its summary gave. A busy camera is still listed,
   * as busy, under the ID it was last known by; after a busy listing it is listed so without being
   * asked until its back-off has passed (R149). A USB camera that does not answer is left out, and
   * asked again once `FAILED_PROBE_RETRY_MS` has passed. A network camera (`ptpip:`) has no port that
   * goes away, so one that does not answer is listed, as unreachable, and asked again after the
   * back-off ladder's next wait; its model is `''` until it has answered once, and the listing
   * names it by its address (`label`) while it is busy or unreachable.
   */
  private async deviceOf(model: string, port: string): Promise<DeviceInfo | undefined> {
    const known = this.probes.get(port);
    const probe = known?.model === model ? known : undefined;
    if (probe !== undefined && !probe.stale && !this.reprobeDue(port, probe)) {
      return ptpDevice(model, port, probe.serial, this.instance, probe.label);
    }
    if (this.listedBusyRecently(model, port)) return this.heldDevice(model, port, probe, { busy: true });
    if (this.failedRecently(model, port)) return this.silentDevice(model, port, probe);
    let answer: Summary;
    try {
      answer = await this.summary(port);
    } catch (e) {
      // Unplugged meanwhile, or a camera fault; a network camera that is off or asleep.
      this.probeFailed(model, port, e);
      return this.silentDevice(model, port, probe);
    }
    this.failedProbes.delete(port);
    this.answered(port);
    return answer.busy ? this.busyDevice(model, port, probe) : this.answeredDevice(model, port, answer);
  }

  /**
   * An idle network camera whose last answer is `reprobeMs` old (R542): not while a session is open
   * that a job may hold, and never a USB camera, which leaves its port when it goes. A session held
   * only by a card that waits for the user (`sessionIdle`) does not count: a camera switched off
   * meanwhile is noticed, and the manager releases that session (R528).
   */
  private reprobeDue(port: string, probe: Probe): boolean {
    const held = this.openSessions.has(port) && !this.idlePorts.has(port);
    return isNetworkPort(port) && !held && this.now() - probe.at >= this.reprobeMs;
  }

  /**
   * The manager's word about the card on a network port: `idle` when it holds its session only
   * because it waits for the user (no job, not in its gate). A USB camera is never re-probed, so it is ignored.
   */
  sessionIdle(info: DeviceInfo, idle: boolean): void {
    const { port } = info;
    if (port === undefined || !isNetworkPort(port)) return;
    if (idle && this.openSessions.has(port)) this.idlePorts.add(port);
    else this.idlePorts.delete(port);
  }

  /**
   * A camera listed as busy or unreachable: the ID it was last known by, and for a network camera its address as the name; a USB
   * camera keeps the name it was last known by, else the model `--auto-detect` printed.
   */
  private heldDevice(model: string, port: string, probe: Probe | undefined, state: { busy: true } | { unreachable: true }): DeviceInfo {
    const label = isNetworkPort(port) ? addressOf(port) : (probe?.label ?? cameraName(port, model, undefined));
    return { ...ptpDevice(model, port, probe?.serial ?? null, this.instance, label), ...state };
  }

  /**
   * A camera that did not answer. A USB one is left out (it went, or will be asked again after
   * `FAILED_PROBE_RETRY_MS`); a network one is listed unreachable and its cached answer, if any, no longer stands.
   */
  private silentDevice(model: string, port: string, probe: Probe | undefined): DeviceInfo | undefined {
    if (!isNetworkPort(port)) return undefined;
    if (probe !== undefined) probe.stale = true;
    return this.heldDevice(model, port, probe, { unreachable: true });
  }

  /**
   * A busy answer: a camera that was free and merely re-probed stays free; one not yet known is listed
   * busy; a network camera not yet known (or stale) is then not asked again until the busy ladder's next wait (395), as after a busy listing, where a USB one is asked on every poll (R149).
   */
  private busyDevice(model: string, port: string, probe: Probe | undefined): DeviceInfo {
    if (probe === undefined || probe.stale) {
      if (isNetworkPort(port)) this.listedBusy(model, port);
      return this.heldDevice(model, port, probe, { busy: true });
    }
    probe.at = this.now();
    return ptpDevice(model, port, probe.serial, this.instance, probe.label);
  }

  /** A camera that answered: a network camera is known by what its summary says, a USB one by what `--auto-detect` printed. */
  private answeredDevice(model: string, port: string, answer: Extract<Summary, { busy: false }>): DeviceInfo {
    const learned = isNetworkPort(port) ? (answer.model ?? NETWORK_MODEL) : model;
    const label = cameraName(port, model, answer.label);
    this.probes.set(port, { model: learned, serial: answer.serial, label, stale: false, at: this.now() });
    return ptpDevice(learned, port, answer.serial, this.instance, label);
  }

  /** A `--summary` that failed (not busy): the next try waits (`failedRecently`); a network camera's streak is logged once. */
  private probeFailed(model: string, port: string, error: unknown): void {
    const last = this.failedProbes.get(port);
    const attempts = last?.model === model ? last.attempts : 0;
    this.failedProbes.set(port, { model, at: this.now(), attempts: attempts + 1 });
    if (isNetworkPort(port) && !this.unreachable.has(port)) {
      this.unreachable.add(port);
      this.log(`ptp: network camera ${addressOf(port)} is not reachable: ${gphoto2Error(error)}`);
    }
  }

  /** The camera on `port` answered (busy or not): a logged streak of failures ends. */
  private answered(port: string): void {
    if (this.unreachable.delete(port)) this.log(`ptp: network camera ${addressOf(port)} answers again`);
  }

  /** Whether gphoto2 can be run; a change is logged once. */
  private async installed(): Promise<boolean> {
    if (this.available === undefined) return true;
    const now = await this.available();
    if (now !== this.wasAvailable) {
      this.log(now ? 'ptp: gphoto2 found, polling cameras' : 'ptp: gphoto2 is not installed, cameras are not polled');
      this.wasAvailable = now;
    }
    return now;
  }

  /**
   * Whether this model's `--summary` on `port` failed too recently to ask again: less than
   * `FAILED_PROBE_RETRY_MS` ago, or for a network camera less than the ladder's wait for its streak.
   */
  private failedRecently(model: string, port: string): boolean {
    const failed = this.failedProbes.get(port);
    if (failed?.model !== model) return false;
    return this.now() - failed.at < (isNetworkPort(port) ? backoffMs(failed.attempts) : FAILED_PROBE_RETRY_MS);
  }

  /** Whether this model's last listing on `port` was busy and its back-off has not passed yet (R149). */
  private listedBusyRecently(model: string, port: string): boolean {
    const last = this.busyListings.get(port);
    if (last?.model !== model) return false;
    return this.now() - last.at < backoffMs(last.attempts);
  }

  /** A session's listing found the camera busy: the next poll that asks claims it afresh, after the next wait (R149). */
  private listedBusy(model: string, port: string): void {
    this.markStale(port);
    const last = this.busyListings.get(port);
    const now = this.now();
    const counting = last?.model === model && now - last.at <= BUSY_LISTING_DECAY_MS;
    this.busyListings.set(port, { model, at: now, attempts: (counting ? last.attempts : 0) + 1 });
  }

  /** The camera on `port` was found busy: its cached summary no longer stands for it. */
  private markStale(port: string): void {
    const probe = this.probes.get(port);
    if (probe !== undefined) probe.stale = true;
  }

  /**
   * `--summary` claims the camera: its serial number, or busy. Any other failure throws. One at a time
   * on a port, in the order asked (396): a claim that overlapped another could read busy because of it.
   */
  private summary(port: string): Promise<Summary> {
    const run = (this.summaryQueue.get(port) ?? Promise.resolve()).then(() => this.summaryOnce(port));
    this.summaryQueue.set(
      port,
      run.catch(() => undefined),
    );
    return run;
  }

  private async summaryOnce(port: string): Promise<Summary> {
    try {
      const timeoutMs = isNetworkPort(port) ? NETWORK_PROBE_TIMEOUT_MS : PROBE_TIMEOUT_MS;
      const { stdout } = await gphoto2(this.run, ['--port', port, '--summary'], { timeoutMs });
      return { busy: false, serial: parseSummarySerial(stdout) ?? null, model: parseSummaryModel(stdout), label: parseSummaryLabel(stdout) };
    } catch (e) {
      if (e instanceof SysError && isBusyError(e.stderr)) return { busy: true };
      throw e;
    }
  }

  /**
   * Claims the camera with `--summary`; one another program holds rejects with BusyError. A network
   * camera that does not answer rejects with "Camera not reachable" and is asked again, after the
   * back-off, by the poll.
   */
  async open(dev: DeviceInfo): Promise<PtpSession> {
    const { port, model = '' } = dev;
    if (port === undefined) throw new Error(`device ${dev.id} has no port`);
    let answer: Summary;
    try {
      answer = await this.summary(port);
    } catch (e) {
      if (!isNetworkPort(port)) throw new Error(`Cannot open the camera: ${gphoto2Error(e)}`, { cause: e });
      this.markStale(port);
      this.probeFailed(model, port, e);
      throw new Error(CAMERA_UNREACHABLE_MESSAGE, { cause: e });
    }
    this.failedProbes.delete(port);
    this.answered(port);
    if (answer.busy) {
      this.markStale(port);
      throw new BusyError();
    }
    this.probes.set(port, { model, serial: answer.serial, label: cameraName(port, model, answer.label), stale: false, at: this.now() });
    // A camera first seen busy is listed by its fallback ID; importing under it would split its dedupe index.
    const id = ptpVolumeId(model, port, answer.serial);
    if (id !== dev.id) {
      throw new Error(`The camera now reports itself as ${id}; it is listed under that ID on the next poll`);
    }
    this.openSessions.set(port, (this.openSessions.get(port) ?? 0) + 1);
    return new PtpSession({
      volumeId: dev.id,
      port,
      run: this.run,
      batchSize: this.batchSize,
      now: this.now,
      onBusyListing: () => this.listedBusy(model, port),
      onListed: () => {
        this.busyListings.delete(port);
      },
      onClose: () => this.sessionClosed(port),
    });
  }

  /** A session on `port` ended: with none left open, the camera is idle again (R542). */
  private sessionClosed(port: string): void {
    const left = (this.openSessions.get(port) ?? 1) - 1;
    if (left > 0) {
      this.openSessions.set(port, left);
    } else {
      this.openSessions.delete(port);
      this.idlePorts.delete(port);
    }
  }
}

/** A camera's listing: its files, and whether its store holds a known camera root. */
interface Listing {
  files: PtpFile[];
  roots: boolean;
}

/**
 * Whether the listing holds a known camera root: a folder it names (an empty one included: gphoto2 prints a header for it) is a
 * root or below one, or a file is a camera path (a Blackmagic `.braw` at the top level). `isCameraPath` wants a file, so a
 * folder is asked as if it held one.
 */
function holdsCameraRoot(folders: string[], files: PtpFile[]): boolean {
  return folders.some((f) => isCameraPath(`${stripStore(f)}/-`)) || files.some((f) => isCameraPath(f.relpath));
}

/** Files of one camera folder, downloaded by one gphoto2 call. */
interface Batch {
  folder: string;
  items: Array<{ file: SourceFile; ptp: PtpFile }>;
}

/** A listed file, as the scan hands it back with its own fields. */
function isPtpFile(f: SourceFile): f is PtpFile {
  const p = f as Partial<PtpFile>;
  return typeof p.folder === 'string' && typeof p.index === 'number' && typeof p.name === 'string';
}

/** A path step (`.`, `..`), or a name holding a separator or a control character (NUL included). */
function unsafeSegment(s: string): boolean {
  if (s === '' || s === '.' || s === '..' || s.includes('/') || s.includes('\\')) return true;
  return [...s].some((c) => {
    const code = c.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });
}

const folderSegments = (folder: string): string[] => folder.split('/').filter((s) => s !== '');

/** R164: a listed file whose folder or name could lead its download anywhere but its own folder. */
function unsafePath(f: PtpFile): boolean {
  return folderSegments(f.folder).some((segment) => unsafeSegment(segment)) || unsafeSegment(f.name);
}

/** The camera folder under the work dir, store included (R163). */
const localDir = (workDir: string, folder: string): string => path.join(workDir, ...folderSegments(folder));

/** True when `target` resolves to a path below `root`. */
function within(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel !== '' && !path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..';
}

/** `%` starts a gphoto2 `--filename` pattern token; `%%` is a literal one. */
const literal = (s: string): string => s.replaceAll('%', '%%');

const isFile = (p: string): Promise<boolean> =>
  stat(p).then(
    (s) => s.isFile(),
    () => false,
  );

/** `items` in order, in runs of at most `size` files and `BATCH_BYTES` listed bytes, or one bigger file. */
function chunks(items: Batch['items'], size: number): Array<Batch['items']> {
  const runs: Array<Batch['items']> = [];
  let bytes = 0;
  for (const item of items) {
    const last = runs.at(-1);
    if (last === undefined || last.length >= size || bytes + item.ptp.size > BATCH_BYTES) {
      runs.push([item]);
      bytes = item.ptp.size;
    } else {
      last.push(item);
      bytes += item.ptp.size;
    }
  }
  return runs;
}

/** At least ten minutes (R151), and longer for files too big to move in that time at the slowest rate. */
function batchTimeout(items: Batch['items']): number {
  const bytes = items.reduce((sum, { ptp }) => sum + ptp.size, 0);
  return Math.max(BATCH_TIMEOUT_MS, Math.ceil((bytes / SLOWEST_BYTES_PER_S) * 1000));
}

/**
 * One camera, through gphoto2 on its port. Nothing is held between calls: the camera is free once
 * no gphoto2 process runs.
 */
export class PtpSession implements SourceSession {
  readonly volumeId: string;
  /** Nothing is read in place: files are downloaded into the job's work dir. */
  readonly root = undefined;
  private readonly port: string;
  private readonly run: Runner;
  private readonly batchSize: number;
  private readonly now: () => number;
  /** The last listing by relpath, for a file handed back without its folder and index. */
  private listed = new Map<string, PtpFile>();
  /** The camera-folders check's listing, until the next `list()` takes it. */
  private checked: { listing: Listing; at: number } | undefined;
  private readonly onBusyListing: (() => void) | undefined;
  private readonly onListed: (() => void) | undefined;
  private onClose: (() => void) | undefined;

  constructor(deps: {
    volumeId: string;
    port: string;
    run: Runner;
    batchSize?: number;
    now?: () => number;
    /** Called before a busy listing throws BusyError, so the source backs off asking the camera (R149). */
    onBusyListing?: () => void;
    /** Called once a listing has worked, so that back-off starts over (R149). */
    onListed?: () => void;
    /** Called once, when the session is closed. */
    onClose?: () => void;
  }) {
    this.volumeId = deps.volumeId;
    this.port = deps.port;
    this.run = deps.run;
    this.batchSize = deps.batchSize ?? DEFAULT_BATCH_SIZE;
    this.now = deps.now ?? Date.now;
    this.onBusyListing = deps.onBusyListing;
    this.onListed = deps.onListed;
    this.onClose = deps.onClose;
  }

  /**
   * Always true: a camera is never "No camera folders". Over PTP/MTP the rule applies only when the store holds a known
   * camera root (`cameraRootsPresent`), and a Sony in MTP mode lists date folders and is read whole (R662). The listing is
   * still made, so a camera that cannot list is released here (a busy one backs off), and the scan takes it once.
   */
  async hasCameraFolders(): Promise<boolean> {
    await this.check();
    return true;
  }

  /**
   * Whether the store holds a known camera root: the importer holds a scan to those folders only then ("Only camera
   * folders"); a store without one is read whole. Decided from the folders the listing names (R676), so a `DCIM` that is
   * empty still marks the device; answers from the gate's listing while it is fresh, else lists the camera.
   */
  async cameraRootsPresent(): Promise<boolean> {
    const checked = this.checked;
    const listing = checked !== undefined && this.now() - checked.at <= LISTING_REUSE_MS ? checked.listing : await this.check();
    return listing.roots;
  }

  /** Lists the camera and keeps the listing for the scan right after (`list()` takes it once). */
  private async check(): Promise<Listing> {
    const listing = await this.listFiles();
    this.checked = { listing, at: this.now() };
    return listing;
  }

  /** The camera's files; a scan right after the camera-folders check takes that check's listing (once). */
  async *list(): AsyncIterable<PtpFile> {
    const checked = this.checked;
    this.checked = undefined;
    yield* (checked !== undefined && this.now() - checked.at <= LISTING_REUSE_MS ? checked.listing : await this.listFiles()).files;
  }

  private async listFiles(): Promise<Listing> {
    let stdout: string;
    try {
      ({ stdout } = await gphoto2(this.run, ['--port', this.port, '--list-files'], { timeoutMs: LIST_TIMEOUT_MS }));
    } catch (e) {
      // Listing claims the camera as --summary does: another program holding it is the busy case.
      if (e instanceof SysError && isBusyError(e.stderr)) {
        this.onBusyListing?.();
        throw new BusyError();
      }
      throw new Error(`Cannot list the camera: ${gphoto2Error(e)}`, { cause: e });
    }
    this.onListed?.();
    // R164: a file that could be written outside its folder is listed as unreadable, never downloaded.
    const files = parseListFiles(stdout).map((f) => (unsafePath(f) ? { ...f, readError: UNSAFE_PATH } : f));
    this.listed = new Map(files.map((f) => [f.relpath, f]));
    return { files, roots: holdsCameraRoot(parseListFolders(stdout), files) };
  }

  /**
   * The listed file behind `f`, or why it is not downloaded. Whatever the listing said, a target
   * outside the work dir is refused here too (R164).
   */
  private downloadable(f: SourceFile, workDir: string): PtpFile | string {
    const ptp = isPtpFile(f) ? f : this.listed.get(f.relpath);
    if (ptp === undefined) return NOT_LISTED;
    const target = path.join(localDir(workDir, ptp.folder), ptp.name);
    return unsafePath(ptp) || !within(workDir, target) ? UNSAFE_PATH : ptp;
  }

  /**
   * Downloads `files` to `<workDir>/<camera folder>/<name>`: each folder's files, in their order, in
   * gphoto2 calls of at most `batchSize` files and `BATCH_BYTES` (R147), however the folders
   * interleave (two mirrored stores do under a relpath sort). A failed call still returns the files
   * that landed; the others come back as errors. The next call starts only when the consumer asks
   * for more, and not at all once `signal` (the job's cancel) has aborted; the running call is ended by it (the child and what it
   * started, `sys.ts`), so a cancel never waits out a batch (R151, SW-A-25).
   */
  async *materializeMany(files: SourceFile[], workDir: string, signal?: AbortSignal): AsyncIterable<Materialized> {
    const byFolder = new Map<string, Batch['items']>();
    for (const file of files) {
      const ptp = this.downloadable(file, workDir);
      if (typeof ptp === 'string') {
        yield { file, error: ptp };
        continue;
      }
      const items = byFolder.get(ptp.folder) ?? [];
      items.push({ file, ptp });
      byFolder.set(ptp.folder, items);
    }
    const batches = [...byFolder].flatMap(([folder, items]) =>
      chunks(items, this.batchSize).map((batch): Batch => ({ folder, items: batch })),
    );
    for await (const results of this.downloads(batches, workDir, signal)) yield* results;
  }

  /** Each batch's results; a download starts only once the one before was consumed (`yield` awaits it). */
  private async *downloads(batches: Batch[], workDir: string, signal?: AbortSignal): AsyncGenerator<Materialized[]> {
    for (const batch of batches) {
      if (signal?.aborted === true) return;
      yield this.download(batch, workDir, signal);
    }
  }

  /** `materializeMany` for one file: its local path, or its error thrown. */
  async materialize(f: SourceFile, workDir: string): Promise<string> {
    const ptp = this.downloadable(f, workDir);
    if (typeof ptp === 'string') throw new Error(ptp);
    const [result] = await this.download({ folder: ptp.folder, items: [{ file: f, ptp }] }, workDir);
    if ('error' in result) throw new Error(result.error);
    return result.path;
  }

  /** One gphoto2 call for the batch, in the argument order gphoto2 applies them (R148), then what landed. */
  private async download({ folder, items }: Batch, workDir: string, signal?: AbortSignal): Promise<Materialized[]> {
    // The store stays in the local path (R163): two slots holding the same relpath never share a
    // copy. The relpath, which keys dedupe and the destination, has it stripped.
    const dir = localDir(workDir, folder);
    let failure: string | undefined;
    try {
      // gphoto2 does not create the directories of its --filename pattern.
      await mkdir(dir, { recursive: true });
      const args = [
        '--port',
        this.port,
        '--folder',
        folder,
        '--filename',
        path.join(literal(dir), '%f.%C'),
        '--force-overwrite',
        ...items.flatMap(({ ptp }) => ['--get-file', String(ptp.index)]),
      ];
      // The work dir is the cwd: gphoto2 downloads into a temporary file there, then renames it.
      await gphoto2(this.run, args, { cwd: workDir, timeoutMs: batchTimeout(items), signal });
    } catch (e) {
      failure = `Download failed: ${e instanceof SysError && e.kind === 'aborted' ? 'Cancelled' : gphoto2Error(e)}`;
    }
    return Promise.all(
      items.map(async ({ file, ptp }): Promise<Materialized> => {
        const target = path.join(dir, ptp.name);
        return (await isFile(target)) ? { file, path: target } : { file, error: failure ?? NOT_DOWNLOADED };
      }),
    );
  }

  close(): Promise<void> {
    return promised(() => {
      // Nothing to release: no gphoto2 process outlives its call. The source is told once, so it knows the camera is idle.
      const onClose = this.onClose;
      this.onClose = undefined;
      onClose?.();
    });
  }
}
