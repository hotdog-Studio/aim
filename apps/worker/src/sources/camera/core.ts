import path from 'node:path';
import { windowsCannotHold } from '@aim/core/layout';
import { isCameraPath } from '@aim/core/media';
import { currentPlatform } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import { BusyError, CAMERA_BUSY_MESSAGE, CAMERA_UNREACHABLE_MESSAGE } from '@aim/core/plugins';
import type { DeviceInfo, Materialized, Source, SourceCapabilities, SourceFile, SourceSession } from '@aim/core/plugins';
import { messageOf } from '../../errors.ts';
import type { ManagerHooks } from '../hooks.ts';
import { CameraAccessError, cameraLocalPath, folderSegments } from './transport.ts';
import type { CameraFile, CameraListing, CameraPort, CameraTransport } from './transport.ts';

/** `identify` of a USB camera: one that does not answer must not stall the device poll. */
const PROBE_TIMEOUT_MS = 30_000;
/**
 * A network camera that is off or asleep does not refuse, it stays silent: its `identify` gets this
 * long, not the USB probe's 30 s, because every source's cards wait for the poll it runs in.
 */
const NETWORK_PROBE_TIMEOUT_MS = 10_000;
/**
 * A camera whose `identify` failed (not busy) is asked again only after this: each try can take
 * the whole probe timeout, and every source's cards wait for the poll it runs in.
 */
const FAILED_PROBE_RETRY_MS = 30_000;
/**
 * A camera whose listing was busy is listed busy, and not asked again, until this has passed since
 * that listing: one whose `identify` answers while its listing stays busy would otherwise be
 * admitted on every poll. Each further busy listing waits the next entry, the last repeating; a
 * listing that works, or the port left, starts it over. A network camera that does not answer waits
 * the same way between its probes.
 */
const BUSY_LISTING_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];

/**
 * An idle network camera that answered is asked again once the `reprobe_s` setting has passed since its
 * last answer: it has no USB port to leave, so a camera switched off and on
 * again is only noticed by being asked. The default is the ladder's cap, so a camera that sleeps is woken
 * no oftener than a silent one is tried.
 */
export const DEFAULT_REPROBE_S = (BUSY_LISTING_BACKOFF_MS.at(-1) ?? 300_000) / 1000;

/**
 * A busy listing that is older than this when the next one comes no longer counts toward the streak: a camera that was busy
 * once an hour ago starts at the first rung, not at the 300 s one an earlier evening's streak left. Twice the top rung.
 */
const BUSY_LISTING_DECAY_MS = 2 * (BUSY_LISTING_BACKOFF_MS.at(-1) ?? 300_000);

/** The wait after the `attempts`-th failure in a row (1-based): the ladder's entry, the last one repeating. */
const backoffMs = (attempts: number): number => BUSY_LISTING_BACKOFF_MS[Math.min(attempts - 1, BUSY_LISTING_BACKOFF_MS.length - 1)];
/**
 * The camera-folders check's listing stands in for the next scan's within this: an auto-import scans right
 * after the check, while a manual import much later lists the camera afresh.
 */
const LISTING_REUSE_MS = 60_000;
/**
 * A camera that answers busy in the middle of a download is asked for the files left again after these pauses, the last one repeating
 * at `BUSY_DOWNLOAD_PAUSE_CAP_MS`, until `BUSY_DOWNLOAD_GIVE_UP_MS` have passed with no file landing. A file that lands starts both over.
 */
const BUSY_DOWNLOAD_PAUSES_MS = [1000, 2000, 4000, 8000, 16_000];
const BUSY_DOWNLOAD_PAUSE_CAP_MS = 30_000;
const BUSY_DOWNLOAD_GIVE_UP_MS = 120_000;
const DEFAULT_BATCH_SIZE = 20;
/** Progress moves once per call, so a call holds at most this (~9 s at 30 MB/s) or one bigger file. */
const BATCH_BYTES = 256 * 1024 * 1024;

/** What a network camera is called when its summary prints no model. */
export const NETWORK_MODEL = 'Network camera';

/** What the core says of a file the transport never mentioned, or of one whose copy never came back. */
const NOT_LISTED = "Not in the camera's file list";
const UNSAFE_PATH = 'unsafe path';
const NOT_DELIVERED = 'The camera did not hand over this file';
const DUPLICATE_NAME = 'duplicate name';
const RESERVED_NAME = 'reserved name';

/** The platforms whose file systems treat two names that differ only by case as one (NTFS and APFS as they are usually formatted). */
const foldsCase = (platform: Platform): boolean => platform === 'win32' || platform === 'darwin';

/**
 * The fold two names are compared by on a case-folding platform: Unicode NFC (composed and decomposed accents are one name on APFS and HFS+), then
 * lower case (so the capital sharp s joins the small one before the next step expands it), upper case, then lower case (the round trip joins what a plain lower-casing leaves apart: final and medial sigma, long s, dotless i, and an
 * expansion such as the sharp s, which is SS). NTFS compares by its own upcase table and APFS by its own normalisation, and neither is exactly any
 * JavaScript fold, so this one is deliberately wide: when in doubt two names are treated as twins, because refusing one file is the safe side and
 * overwriting another's copy is not. Used for the twin key and the staging suffix only; the name a file is written under is never changed.
 */
const foldName = (s: string): string => s.normalize('NFC').toLowerCase().toUpperCase().toLowerCase();

/**
 * Resolves after `ms`, or at once when `signal` aborts (a cancelled job, an unplugged camera); never rejects, and leaves no timer behind.
 * `fsutil.ts`'s `waitFor` cannot be ended early, which a wait inside a job needs.
 */
export function abortableWait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

/** The pause after the `busyAnswers`-th busy answer in a row without a file landing (0-based): the ladder's entry, then the cap. */
const busyPauseMs = (busyAnswers: number): number => BUSY_DOWNLOAD_PAUSES_MS[busyAnswers] ?? BUSY_DOWNLOAD_PAUSE_CAP_MS;

/** The text of a failure a transport threw: its own message (what the user may read), not `messageOf`'s code suffix. */
const detailOf = (e: unknown): string => (e instanceof Error ? e.message : messageOf(e));

/**
 * `ptp-<serial>`, or `ptp-<model>-<port>` for a camera that reports no serial number; `ptp-<port>` for a
 * network camera that has not answered yet, whose model is not known (`''`). The id is the same whatever transport
 * reached the camera, so a camera's nickname, rules and history carry over.
 */
export function ptpVolumeId(model: string, port: string, serial: string | null): string {
  if (serial !== null) return `ptp-${serial}`;
  return model === '' ? `ptp-${port}` : `ptp-${model}-${port}`;
}

/** The camera as the manager lists it: `label` is the name its card shows, left out when no name is known. */
function ptpDevice(kind: string, model: string, port: string, serial: string | null, instance: string, label?: string): DeviceInfo {
  const device: DeviceInfo = { id: ptpVolumeId(model, port, serial), sourceKind: kind, sourceInstance: instance, port };
  return { ...device, ...(model === '' ? {} : { model }), ...(label === undefined ? {} : { label }) };
}

/**
 * The name a camera's card shows instead of its `ptp-<serial>` id: what its `identify` calls it (`Sony ZV-E10`), else for a
 * USB camera the model `detect` printed; none for a network camera whose summary names nothing (its model is then
 * a placeholder). The id, the model and the rules key stay as they are; a nickname still wins in the web.
 */
function cameraName(port: CameraPort, model: string, summaryLabel: string | undefined): string | undefined {
  if (summaryLabel !== undefined) return summaryLabel;
  return port.network || model === '' ? undefined : model;
}

/** What a network camera is called while it is busy or unreachable, and in the log: the address behind its port. */
const addressOf = (port: CameraPort): string => port.address ?? port.key;

/** One job at a time, released after every job, gated by its camera folders (the store prefix stripped); "Safe to remove" and Unmount once done, though there is nothing to mount. */
export const CAMERA_CAPABILITIES: SourceCapabilities = { mounts: false, camera: true, cameraFolders: true, removable: true };

/** `1 file`, `3 files`. */
const filesOf = (n: number): string => `${n} ${n === 1 ? 'file' : 'files'}`;

/**
 * How the busy answers of one `materializeMany` call stand, over every batch of it: how many came with no file landing in between, when the first of
 * them did (undefined: none yet), and, once the 2 minutes ran out, the failure the files still waiting get at once. `note` writes a line for the job.
 */
interface BusyStreak {
  answers: number;
  since: number | undefined;
  gaveUp: string | undefined;
  note: ((line: string) => void) | undefined;
}

const newStreak = (note?: (line: string) => void): BusyStreak => ({ answers: 0, since: undefined, gaveUp: undefined, note });

/** What the job log says at the first busy answer of a streak. */
const BUSY_NOTE = 'The camera is busy; AIM tries again for up to 2 minutes';

/** What `identify` said about the camera on a port. */
interface Probe {
  model: string;
  /** null: the camera reports no serial number. */
  serial: string | null;
  /** The name its card shows (`cameraName`); undefined when none is known. */
  label: string | undefined;
  /** An open or a listing found the camera busy, so a later poll asks again. */
  stale: boolean;
  /** When the camera last answered an `identify`; an idle network camera is asked again `reprobeMs` after it. */
  at: number;
}

/** `message` is the transport's own, when it gave one (it names the program that holds the camera): the busy error the core throws carries it. */
type Summary = { busy: true; message: string } | { busy: false; serial: string | null; model: string | undefined; label: string | undefined };

/** What a source of the core's own is made of: its transport, and the settings of the rules the core applies. */
export interface CameraSourceDeps {
  transport: CameraTransport;
  /** The source's type id, and the prefix of its log lines. Default `ptp`. */
  kind?: string;
  instance?: string;
  batchSize?: number;
  now?: () => number;
  log?: (line: string) => void;
  /** What its sessions pause with while a camera is busy during a download (see `CameraSessionDeps.wait`); default `abortableWait`. */
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** `reprobe_s` in ms; default 300 s. */
  reprobeMs?: number;
  /** The platform the copies land on (default: this machine's); the sessions judge a camera's file names by it. */
  platform?: Platform;
  /** See `CameraSessionDeps.stagingSuffix`. */
  stagingSuffix?: string;
  /**
   * Whether the transport's tool is installed; without it no camera is polled and nothing fails (the default camera instance of an
   * install that has no gphoto2). A change is logged once, naming `toolName`. Absent: always polled.
   */
  available?: () => Promise<boolean>;
  toolName?: string;
  /** The port behind a card's `port` key, for a camera this source has not polled yet; absent: the last poll's ports, else a cable. */
  portOf?: (key: string) => CameraPort;
}

/** Everything a session is made of: its camera, the transport that reaches it, and what the source wants to hear. */
export interface CameraSessionDeps {
  volumeId: string;
  port: CameraPort;
  transport: CameraTransport;
  batchSize?: number;
  now?: () => number;
  /**
   * A pause while a camera answers busy during a download: resolves after `ms`, or at once when `signal` aborts, and never rejects.
   * Default `abortableWait`.
   */
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Where the session says it is waiting for a busy camera (a whole line, as the worker's log shows it); default `console.warn`. */
  log?: (line: string) => void;
  /** What the camera is called in those lines; default the volume ID. */
  label?: string;
  /** The platform the copies land on, whose file-name rules judge what a camera sends (default: this machine's). */
  platform?: Platform;
  /**
   * The suffix a transport gives a copy while it is written (`.part`), for a transport that stages. Its presence turns on two rules: a camera file
   * named with the suffix is `reserved name` (the staging copy of its neighbour would be written over it), and a file whose name is another's
   * (case folded where the file system folds case) is `duplicate name` after the first, so neither is ever copied over the other. A transport
   * that stages nothing (gphoto2) leaves it out and is judged exactly as before.
   */
  stagingSuffix?: string;
  /** Called before a busy listing throws BusyError, so the source backs off asking the camera. */
  onBusyListing?: () => void;
  /** Called once a listing has worked, so that back-off starts over. */
  onListed?: () => void;
  /** Called once, when the session is closed. */
  onClose?: () => void;
}

/**
 * Cameras through a transport: the rules of when to ask a camera, what to call it and how to read it, whatever reaches it. A
 * transport (`CameraTransport`) answers five questions and decides nothing.
 */
export class CameraSource implements Source, ManagerHooks {
  readonly kind: string;
  readonly instance: string;
  readonly capabilities = CAMERA_CAPABILITIES;
  protected readonly transport: CameraTransport;
  private readonly available: (() => Promise<boolean>) | undefined;
  private readonly toolName: string;
  private readonly log: (line: string) => void;
  /** The last `available()` answer, so an absent tool is said once, not on every poll. */
  private wasAvailable = true;
  private readonly batchSize: number | undefined;
  private readonly now: () => number;
  private readonly wait: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  private readonly portFor: ((key: string) => CameraPort) | undefined;
  private readonly platform: Platform | undefined;
  private readonly stagingSuffix: string | undefined;
  /** The cameras the last poll found, by key. */
  private known = new Map<string, CameraPort>();
  /** By port. `identify` claims the camera, so it runs once per plug-in, not on every poll. */
  private readonly probes = new Map<string, Probe>();
  /** By port: the model whose `identify` last failed (not busy), when that try ended, and how many failed in a row. */
  private readonly failedProbes = new Map<string, { model: string; at: number; attempts: number }>();
  /** By port: the model whose listing was last busy, when that listing ended, and how many in a row. */
  private readonly busyListings = new Map<string, { model: string; at: number; attempts: number }>();
  /** By port: how many sessions are open, a job holding the camera while it runs; an idle camera is one with none. */
  private readonly openSessions = new Map<string, number>();
  /** The network cameras whose streak of failures was logged, so the next failure says nothing until one answers. */
  private readonly unreachable = new Set<string>();
  /** The USB ports whose refusal (the user may not use the camera) was logged, so the next poll says nothing until the camera answers or leaves. */
  private readonly refused = new Set<string>();
  /** The network port whose open sessions are all held by a card that only waits for the user: no job runs there. */
  private readonly idlePorts = new Set<string>();
  /** How long an idle network camera is left before it is asked again (`reprobe_s`). */
  private readonly reprobeMs: number;
  /** By port: the tail of its `identify` calls, which never rejects, so two claims never overlap on one camera. */
  private readonly summaryQueue = new Map<string, Promise<unknown>>();

  constructor(deps: CameraSourceDeps) {
    this.transport = deps.transport;
    this.kind = deps.kind ?? 'ptp';
    this.reprobeMs = deps.reprobeMs ?? DEFAULT_REPROBE_S * 1000;
    this.instance = deps.instance ?? this.kind;
    this.available = deps.available;
    this.toolName = deps.toolName ?? 'the camera tool';
    this.log = deps.log ?? ((line) => console.warn(line));
    this.batchSize = deps.batchSize;
    this.now = deps.now ?? Date.now;
    this.wait = deps.wait;
    this.portFor = deps.portOf;
    this.platform = deps.platform;
    this.stagingSuffix = deps.stagingSuffix;
  }

  async poll(): Promise<DeviceInfo[]> {
    if (!(await this.installed())) return [];
    const detected = await this.transport.detect();
    // A network camera is known by what its summary said, a USB one by what the transport's own listing named it.
    const cameras = detected.map((port) => ({ port, model: port.model ?? (port.network ? (this.probes.get(port.key)?.model ?? '') : '') }));
    this.known = new Map(detected.map((port) => [port.key, port]));
    // A port that was left forgets its camera: whatever is plugged in there next is asked afresh.
    const ports = new Set(cameras.map((c) => c.port.key));
    for (const byPort of [this.probes, this.failedProbes, this.busyListings, this.openSessions, this.idlePorts, this.summaryQueue]) {
      for (const port of byPort.keys()) if (!ports.has(port)) byPort.delete(port);
    }
    // A streak that was logged ends with the port, so the next failure there is a first one again.
    for (const port of this.unreachable) if (!ports.has(port)) this.unreachable.delete(port);
    for (const port of this.refused) if (!ports.has(port)) this.refused.delete(port);
    const devices = await Promise.all(cameras.map((c) => this.deviceOf(c.model, c.port)));
    return devices.filter((d) => d !== undefined);
  }

  /** The port behind a card's `port` key: the last poll's, else the wiring's, else a cable's. */
  private portOf(key: string): CameraPort {
    return this.known.get(key) ?? this.portFor?.(key) ?? { key, network: false };
  }

  /**
   * The camera on `port`, by the serial number its summary gave. A busy camera is still listed,
   * as busy, under the ID it was last known by; after a busy listing it is listed so without being
   * asked until its back-off has passed. A USB camera that does not answer is left out, and
   * asked again once `FAILED_PROBE_RETRY_MS` has passed. A network camera has no port that
   * goes away, so one that does not answer is listed, as unreachable, and asked again after the
   * back-off ladder's next wait; its model is `''` until it has answered once, and the listing
   * names it by its address (`label`) while it is busy or unreachable.
   */
  private async deviceOf(model: string, port: CameraPort): Promise<DeviceInfo | undefined> {
    const known = this.probes.get(port.key);
    const probe = known?.model === model ? known : undefined;
    if (probe !== undefined && !probe.stale && !this.reprobeDue(port, probe)) {
      return ptpDevice(this.kind, model, port.key, probe.serial, this.instance, probe.label);
    }
    if (this.listedBusyRecently(model, port.key)) return this.heldDevice(model, port, probe, { busy: true });
    if (this.failedRecently(model, port)) return this.silentDevice(model, port, probe);
    let answer: Summary;
    try {
      answer = await this.summary(port);
    } catch (e) {
      // A USB camera the user may not use is listed held, with the sentence that says so, and asked again at every poll (the user may fix it meanwhile).
      if (e instanceof CameraAccessError && !port.network) return this.refusedDevice(model, port, probe, e);
      // Unplugged meanwhile, or a camera fault; a network camera that is off or asleep.
      this.probeFailed(model, port, e);
      return this.silentDevice(model, port, probe);
    }
    this.failedProbes.delete(port.key);
    this.answered(port);
    return answer.busy ? this.busyDevice(model, port, probe, answer.message) : this.answeredDevice(model, port, answer);
  }

  /**
   * An idle network camera whose last answer is `reprobeMs` old: not while a session is open
   * that a job may hold, and never a USB camera, which leaves its port when it goes. A session held
   * only by a card that waits for the user (`sessionIdle`) does not count: a camera switched off
   * meanwhile is noticed, and the manager releases that session.
   */
  private reprobeDue(port: CameraPort, probe: Probe): boolean {
    const held = this.openSessions.has(port.key) && !this.idlePorts.has(port.key);
    return port.network && !held && this.now() - probe.at >= this.reprobeMs;
  }

  /**
   * The manager's word about the card on a network port: `idle` when it holds its session only
   * because it waits for the user (no job, not in its gate). A USB camera is never re-probed, so it is ignored.
   */
  sessionIdle(info: DeviceInfo, idle: boolean): void {
    const { port } = info;
    if (port === undefined || !this.portOf(port).network) return;
    if (idle && this.openSessions.has(port)) this.idlePorts.add(port);
    else this.idlePorts.delete(port);
  }

  /**
   * A camera listed as busy or unreachable: the ID it was last known by, and for a network camera its address as the name; a USB
   * camera keeps the name it was last known by, else the model the transport's listing printed.
   */
  private heldDevice(model: string, port: CameraPort, probe: Probe | undefined, state: { busy: true; problem?: string } | { unreachable: true }): DeviceInfo {
    const label = port.network ? addressOf(port) : (probe?.label ?? cameraName(port, model, undefined));
    return { ...ptpDevice(this.kind, model, port.key, probe?.serial ?? null, this.instance, label), ...state };
  }

  /**
   * A camera that did not answer. A USB one is left out (it went, or will be asked again after
   * `FAILED_PROBE_RETRY_MS`); a network one is listed unreachable and its cached answer, if any, no longer stands.
   */
  private silentDevice(model: string, port: CameraPort, probe: Probe | undefined): DeviceInfo | undefined {
    if (!port.network) return undefined;
    if (probe !== undefined) probe.stale = true;
    return this.heldDevice(model, port, probe, { unreachable: true });
  }

  /**
   * A busy answer: a camera that was free and merely re-probed stays free; one not yet known is listed
   * busy; a network camera not yet known (or stale) is then not asked again until the busy ladder's next wait, as after a busy listing, where a USB one is asked on every poll.
   */
  private busyDevice(model: string, port: CameraPort, probe: Probe | undefined, message: string): DeviceInfo {
    if (probe === undefined || probe.stale) {
      if (port.network) this.listedBusy(model, port.key);
      // A busy answer with words of its own (the holder named) keeps them for the card; the default text is the card's own.
      return this.heldDevice(model, port, probe, message === CAMERA_BUSY_MESSAGE ? { busy: true } : { busy: true, problem: message });
    }
    probe.at = this.now();
    return ptpDevice(this.kind, model, port.key, probe.serial, this.instance, probe.label);
  }

  /** A camera that answered: a network camera is known by what its summary says, a USB one by what the transport's listing printed. */
  private answeredDevice(model: string, port: CameraPort, answer: Extract<Summary, { busy: false }>): DeviceInfo {
    const learned = port.network ? (answer.model ?? NETWORK_MODEL) : model;
    const label = cameraName(port, model, answer.label);
    this.probes.set(port.key, { model: learned, serial: answer.serial, label, stale: false, at: this.now() });
    return ptpDevice(this.kind, learned, port.key, answer.serial, this.instance, label);
  }

  /** An `identify` that failed (not busy): the next try waits (`failedRecently`); a network camera's streak is logged once. */
  private probeFailed(model: string, port: CameraPort, error: unknown): void {
    const last = this.failedProbes.get(port.key);
    const attempts = last?.model === model ? last.attempts : 0;
    this.failedProbes.set(port.key, { model, at: this.now(), attempts: attempts + 1 });
    if (port.network && !this.unreachable.has(port.key)) {
      this.unreachable.add(port.key);
      this.log(`${this.kind}: network camera ${addressOf(port)} is not reachable: ${detailOf(error)}`);
    }
  }

  /** A USB camera whose `identify` was refused for the user: listed held with the sentence as its `problem`, logged once for the port. */
  private refusedDevice(model: string, port: CameraPort, probe: Probe | undefined, error: CameraAccessError): DeviceInfo {
    if (!this.refused.has(port.key)) {
      this.refused.add(port.key);
      const name = model === '' ? port.key : `${model} (${port.key})`;
      this.log(`${this.kind}: ${name} cannot be used: ${error.message}`);
    }
    return this.heldDevice(model, port, probe, { busy: true, problem: error.message });
  }

  /** The camera on `port` answered (busy or not): a logged streak of failures ends. */
  private answered(port: CameraPort): void {
    this.refused.delete(port.key);
    if (this.unreachable.delete(port.key)) this.log(`${this.kind}: network camera ${addressOf(port)} answers again`);
  }

  /** Whether the transport's tool can be run; a change is logged once. */
  private async installed(): Promise<boolean> {
    if (this.available === undefined) return true;
    const now = await this.available();
    if (now !== this.wasAvailable) {
      this.log(now ? `${this.kind}: ${this.toolName} found, polling cameras` : `${this.kind}: ${this.toolName} is not installed, cameras are not polled`);
      this.wasAvailable = now;
    }
    return now;
  }

  /**
   * Whether this model's `identify` on `port` failed too recently to ask again: less than
   * `FAILED_PROBE_RETRY_MS` ago, or for a network camera less than the ladder's wait for its streak.
   */
  private failedRecently(model: string, port: CameraPort): boolean {
    const failed = this.failedProbes.get(port.key);
    if (failed?.model !== model) return false;
    return this.now() - failed.at < (port.network ? backoffMs(failed.attempts) : FAILED_PROBE_RETRY_MS);
  }

  /** Whether this model's last listing on `port` was busy and its back-off has not passed yet. */
  private listedBusyRecently(model: string, port: string): boolean {
    const last = this.busyListings.get(port);
    if (last?.model !== model) return false;
    return this.now() - last.at < backoffMs(last.attempts);
  }

  /** A session's listing found the camera busy: the next poll that asks claims it afresh, after the next wait. */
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
   * `identify` claims the camera: its serial number, or busy. Any other failure throws. One at a time
   * on a port, in the order asked: a claim that overlapped another could read busy because of it.
   */
  private summary(port: CameraPort): Promise<Summary> {
    const run = (this.summaryQueue.get(port.key) ?? Promise.resolve()).then(() => this.summaryOnce(port));
    this.summaryQueue.set(
      port.key,
      run.catch(() => undefined),
    );
    return run;
  }

  private async summaryOnce(port: CameraPort): Promise<Summary> {
    try {
      const identity = await this.transport.identify(port, port.network ? NETWORK_PROBE_TIMEOUT_MS : PROBE_TIMEOUT_MS);
      // A serial that is empty or only blanks says nothing: such a camera is known by its model and port, never as `ptp-`.
      const serial = identity.serial?.trim();
      return { busy: false, serial: serial === undefined || serial === '' ? null : serial, model: identity.model, label: identity.label };
    } catch (e) {
      if (e instanceof BusyError) return { busy: true, message: e.message };
      throw e;
    }
  }

  /**
   * Claims the camera with `identify`; one another program holds rejects with BusyError. A network
   * camera that does not answer rejects with "Camera not reachable" and is asked again, after the
   * back-off, by the poll.
   */
  async open(dev: DeviceInfo): Promise<CameraSession> {
    const { port: key, model = '' } = dev;
    if (key === undefined) throw new Error(`device ${dev.id} has no port`);
    const port = this.portOf(key);
    let answer: Summary;
    try {
      answer = await this.summary(port);
    } catch (e) {
      // The Linux desktop's own refusal already says it all: nothing goes in front of it.
      if (e instanceof CameraAccessError) throw e;
      if (!port.network) throw new Error(`Cannot open the camera: ${detailOf(e)}`, { cause: e });
      this.markStale(key);
      this.probeFailed(model, port, e);
      throw new Error(CAMERA_UNREACHABLE_MESSAGE, { cause: e });
    }
    this.failedProbes.delete(key);
    this.answered(port);
    if (answer.busy) {
      this.markStale(key);
      throw new BusyError(answer.message);
    }
    const label = cameraName(port, model, answer.label);
    this.probes.set(key, { model, serial: answer.serial, label, stale: false, at: this.now() });
    // A camera first seen busy is listed by its fallback ID; importing under it would split its dedupe index.
    const id = ptpVolumeId(model, key, answer.serial);
    if (id !== dev.id) {
      throw new Error(`The camera now reports itself as ${id}; it is listed under that ID on the next poll`);
    }
    this.openSessions.set(key, (this.openSessions.get(key) ?? 0) + 1);
    return this.openSession({
      volumeId: dev.id,
      port,
      transport: this.transport,
      batchSize: this.batchSize,
      now: this.now,
      wait: this.wait,
      log: (line) => this.log(`${this.kind}: ${line}`),
      label: label ?? addressOf(port),
      platform: this.platform,
      stagingSuffix: this.stagingSuffix,
      onBusyListing: () => this.listedBusy(model, key),
      onListed: () => {
        this.busyListings.delete(key);
      },
      onClose: () => this.sessionClosed(key),
    });
  }

  /** The session for an opened camera; a wiring that wants its own session class overrides this. */
  protected openSession(deps: CameraSessionDeps): CameraSession {
    return new CameraSession(deps);
  }

  /** A session on `port` ended: with none left open, the camera is idle again. */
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
  files: CameraFile[];
  roots: boolean;
}

/**
 * Whether the listing holds a known camera root: a folder it names (an empty one included) is a
 * root or below one, or a file is a camera path (a Blackmagic `.braw` at the top level). `isCameraPath` wants a file, so a
 * folder is asked as if it held one.
 */
function holdsCameraRoot(folders: readonly string[], files: CameraFile[]): boolean {
  return folders.some((f) => isCameraPath(`${f}/-`)) || files.some((f) => isCameraPath(f.relpath));
}

/** Files of one camera folder, downloaded by one `fetch` call. */
interface Batch {
  items: Array<{ file: SourceFile; camera: CameraFile }>;
}

/** A listed file, as the scan hands it back with its own fields. */
function isCameraFile(f: SourceFile): f is CameraFile {
  const p = f as Partial<CameraFile>;
  return typeof p.folder === 'string' && typeof p.name === 'string';
}

/**
 * PATH SAFETY, part 1 of 3 (the only place the three live; every transport passes through them, through `CameraSession`): a path step
 * (`.`, `..`), or a name holding a separator or a control character (NUL included). On `win32` also whatever Windows cannot hold as a
 * name (`windowsCannotHold`): a colon (`a:b.jpg` would be a stream of a file `a`, `C:x` a drive-relative path), a device's name
 * (`NUL`, `CON.jpg`), a trailing dot or space, `<>"|?*`. On `linux` and `darwin` a name is judged exactly as it always was.
 */
export function unsafeSegment(s: string, platform: Platform = currentPlatform()): boolean {
  if (s === '' || s === '.' || s === '..' || s.includes('/') || s.includes('\\')) return true;
  const control = [...s].some((c) => {
    const code = c.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });
  return control || (platform === 'win32' && windowsCannotHold(s));
}

/** PATH SAFETY, part 2 of 3: a listed file whose folder or name could lead its download anywhere but its own folder. */
export function unsafePath(f: { folder: string; name: string }, platform: Platform = currentPlatform()): boolean {
  return folderSegments(f.folder).some((segment) => unsafeSegment(segment, platform)) || unsafeSegment(f.name, platform);
}

/** True when `target` resolves to a path below `root`. */
export function within(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel !== '' && !path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..';
}

/** `items` in order, in runs of at most `size` files and `BATCH_BYTES` listed bytes, or one bigger file. */
function chunks(items: Batch['items'], size: number): Array<Batch['items']> {
  const runs: Array<Batch['items']> = [];
  let bytes = 0;
  for (const item of items) {
    const last = runs.at(-1);
    if (last === undefined || last.length >= size || bytes + item.camera.size > BATCH_BYTES) {
      runs.push([item]);
      bytes = item.camera.size;
    } else {
      last.push(item);
      bytes += item.camera.size;
    }
  }
  return runs;
}

/**
 * One camera, through a transport. Nothing is held between calls: what a transport keeps open it lets go in `release`, when the
 * session closes.
 */
export class CameraSession implements SourceSession {
  readonly volumeId: string;
  /** Nothing is read in place: files are downloaded into the job's work dir. */
  readonly root = undefined;
  protected readonly port: CameraPort;
  protected readonly transport: CameraTransport;
  private readonly batchSize: number;
  private readonly now: () => number;
  private readonly wait: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly log: (line: string) => void;
  private readonly label: string;
  private readonly platform: Platform;
  private readonly stagingSuffix: string | undefined;
  /** The last listing by relpath, for a file handed back without its folder and name. */
  private listed = new Map<string, CameraFile>();
  /** The camera-folders check's listing, until the next `list()` takes it. */
  private checked: { listing: Listing; at: number } | undefined;
  private readonly onBusyListing: (() => void) | undefined;
  private readonly onListed: (() => void) | undefined;
  private onClose: (() => void) | undefined;

  constructor(deps: CameraSessionDeps) {
    this.volumeId = deps.volumeId;
    this.port = deps.port;
    this.transport = deps.transport;
    this.batchSize = deps.batchSize ?? DEFAULT_BATCH_SIZE;
    this.now = deps.now ?? Date.now;
    this.wait = deps.wait ?? abortableWait;
    this.log = deps.log ?? ((line) => console.warn(line));
    this.label = deps.label ?? deps.volumeId;
    this.platform = deps.platform ?? currentPlatform();
    this.stagingSuffix = deps.stagingSuffix;
    this.onBusyListing = deps.onBusyListing;
    this.onListed = deps.onListed;
    this.onClose = deps.onClose;
  }

  /**
   * Always true: a camera is never "No camera folders". Over PTP/MTP the rule applies only when the store holds a known
   * camera root (`cameraRootsPresent`), and a Sony in MTP mode lists date folders and is read whole. The listing is
   * still made, so a camera that cannot list is released here (a busy one backs off), and the scan takes it once.
   */
  async hasCameraFolders(): Promise<boolean> {
    await this.check();
    return true;
  }

  /**
   * Whether the store holds a known camera root: the importer holds a scan to those folders only then ("Only camera
   * folders"); a store without one is read whole. Decided from the folders the listing names, so a `DCIM` that is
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
  async *list(signal?: AbortSignal): AsyncIterable<CameraFile> {
    const checked = this.checked;
    this.checked = undefined;
    yield* (checked !== undefined && this.now() - checked.at <= LISTING_REUSE_MS ? checked.listing : await this.listFiles(signal)).files;
  }

  private async listFiles(signal?: AbortSignal): Promise<Listing> {
    let answer: CameraFile[] | CameraListing;
    try {
      answer = await this.transport.list(this.port, signal);
    } catch (e) {
      // Listing claims the camera as `identify` does: another program holding it is the busy case.
      if (e instanceof BusyError) {
        this.onBusyListing?.();
        throw new BusyError(e.message);
      }
      if (e instanceof CameraAccessError) throw e;
      throw new Error(`Cannot list the camera: ${detailOf(e)}`, { cause: e });
    }
    this.onListed?.();
    const { files: listed, folders } = Array.isArray(answer) ? { files: answer, folders: [] } : answer;
    // A file that could be written outside its folder is listed as unreadable, never downloaded.
    const files = this.markCollisions(listed.map((f) => (unsafePath(f, this.platform) ? { ...f, readError: UNSAFE_PATH } : f)));
    // Two files of one relpath: a hand-back by relpath resolves to the first that was accepted (else the first listed), never to a refused twin.
    const byRelpath = new Map<string, CameraFile>();
    for (const f of files) {
      const held = byRelpath.get(f.relpath);
      if (held === undefined || (held.readError !== undefined && f.readError === undefined)) byRelpath.set(f.relpath, f);
    }
    this.listed = byRelpath;
    return { files, roots: holdsCameraRoot(folders, files) };
  }

  /** The name a copy would have on disk, folded where the file system folds: two files with one key are one file. */
  private nameKey(f: { folder: string; name: string }): string {
    const key = [...folderSegments(f.folder), f.name].join('/');
    return foldsCase(this.platform) ? foldName(key) : key;
  }

  /** Whether `name` is a staging copy's: it ends with the staging suffix (in any case where the file system folds case). */
  private isStagingName(name: string): boolean {
    const suffix = this.stagingSuffix;
    if (suffix === undefined) return false;
    return foldsCase(this.platform) ? foldName(name).endsWith(foldName(suffix)) : name.endsWith(suffix);
  }

  /**
   * For a transport that stages (`stagingSuffix`): a name that would be a staging copy is `reserved name`, and a file whose name is already
   * taken by an earlier one in the listing is `duplicate name`. A file already unreadable (unsafe, or marked by the transport) takes no name.
   */
  private markCollisions(files: CameraFile[]): CameraFile[] {
    if (this.stagingSuffix === undefined) return files;
    const taken = new Set<string>();
    return files.map((f) => {
      if (f.readError !== undefined) return f;
      if (this.isStagingName(f.name)) return { ...f, readError: RESERVED_NAME };
      const key = this.nameKey(f);
      if (taken.has(key)) return { ...f, readError: DUPLICATE_NAME };
      taken.add(key);
      return f;
    });
  }

  /**
   * PATH SAFETY, part 3 of 3: the listed file behind `f`, or why it is not downloaded. Whatever the listing said, a target
   * outside the work dir is refused here too, before any transport is asked.
   */
  private downloadable(f: SourceFile, workDir: string): CameraFile | string {
    const camera = isCameraFile(f) ? f : this.listed.get(f.relpath);
    if (camera === undefined) return NOT_LISTED;
    // A file the listing refused (a duplicate or reserved name) is never copied, however it is handed back.
    if (camera.readError === DUPLICATE_NAME || camera.readError === RESERVED_NAME) return camera.readError;
    return unsafePath(camera, this.platform) || !within(workDir, cameraLocalPath(workDir, camera)) ? UNSAFE_PATH : camera;
  }

  /**
   * Downloads `files` to `<workDir>/<camera folder>/<name>`: each folder's files, in their order, in
   * calls of at most `batchSize` files and `BATCH_BYTES`, however the folders
   * interleave (two mirrored stores do under a relpath sort). A failed call still returns the files
   * that landed; the others come back as errors. The next call starts only when the consumer asks
   * for more, and not at all once `signal` (the job's cancel) has aborted; the running call is ended by it (the child and what it
   * started, `sys.ts`), so a cancel never waits out a batch. A camera that answers busy has one 2 minutes for the whole call, not one for each
   * batch: once they have run out, the files of the batches left fail at once, without the camera being asked. `note` is given the line the job
   * log says at the first busy answer of a streak.
   */
  async *materializeMany(files: SourceFile[], workDir: string, signal?: AbortSignal, note?: (line: string) => void): AsyncIterable<Materialized> {
    const byFolder = new Map<string, Batch['items']>();
    const landing = new Set<string>();
    for (const file of files) {
      const camera = this.downloadable(file, workDir);
      // Two files of one call that land on one name (the listing did not say so): the first only is copied.
      const taken = typeof camera !== 'string' && this.stagingSuffix !== undefined && landing.has(this.nameKey(camera));
      if (typeof camera === 'string' || taken) {
        yield { file, error: typeof camera === 'string' ? camera : DUPLICATE_NAME };
        continue;
      }
      landing.add(this.nameKey(camera));
      const items = byFolder.get(camera.folder) ?? [];
      items.push({ file, camera });
      byFolder.set(camera.folder, items);
    }
    const batches = [...byFolder.values()].flatMap((items) => chunks(items, this.batchSize).map((batch): Batch => ({ items: batch })));
    yield* this.downloads(batches, workDir, newStreak(note), signal);
  }

  /** Each batch's results; a download starts only once the one before was consumed. The batches share one busy streak. */
  private async *downloads(batches: Batch[], workDir: string, streak: BusyStreak, signal?: AbortSignal): AsyncGenerator<Materialized> {
    for (const batch of batches) {
      if (signal?.aborted === true) return;
      yield* this.download(batch, workDir, streak, signal);
    }
  }

  /** `materializeMany` for one file: its local path, or its error thrown. */
  async materialize(f: SourceFile, workDir: string): Promise<string> {
    const camera = this.downloadable(f, workDir);
    if (typeof camera === 'string') throw new Error(camera);
    const results: Materialized[] = [];
    for await (const result of this.download({ items: [{ file: f, camera }] }, workDir, newStreak())) results.push(result);
    const [result] = results;
    if ('error' in result) throw new Error(result.error);
    return result.path;
  }

  /**
   * One `fetch` call for the batch, then what came of each file, as the caller's own file objects. A copy that landed outside the work
   * dir is an error, never a path (the transport is asked to write under it, and is not trusted to); a transport that throws, or yields
   * fewer results than it was given, fails the files it did not answer for. A camera that answers busy in the middle of the call
   * (`BusyError`) keeps what landed, is given the pause the ladder says (`BUSY_DOWNLOAD_PAUSES_MS`) and is asked again for the files left, until
   * `BUSY_DOWNLOAD_GIVE_UP_MS` have passed with no file landing (`streak`, which the batches of one call share); a cancel ends the pause at once.
   * When the streak has already given up, the files fail with its words and the camera is not asked.
   */
  private async *download({ items }: Batch, workDir: string, streak: BusyStreak, signal?: AbortSignal): AsyncGenerator<Materialized> {
    const originals = new Map(items.map(({ file, camera }) => [camera, file]));
    const answered = new Set<CameraFile>();
    let failure: string | undefined = streak.gaveUp;
    while (failure === undefined) {
      const left = items.map(({ camera }) => camera).filter((camera) => !answered.has(camera));
      const ended = yield* this.fetchLeft(left, { originals, answered, streak }, workDir, signal);
      if (!(ended instanceof BusyError)) {
        failure = ended;
        break;
      }
      // Every file was answered before the busy answer: nothing is left to ask for.
      if (answered.size === items.length) break;
      failure = await this.pauseWhileBusy(ended, items.length - answered.size, streak, signal); // NOSONAR S9382: one pause after another
    }
    for (const { file, camera } of items) {
      if (!answered.has(camera)) yield { file, error: failure ?? NOT_DELIVERED };
    }
  }

  /**
   * One `fetch` call for the files `left`, yielding each result for a file it was asked for (once). Resolves to how the call ended:
   * undefined when it ran to its end, the `BusyError` when the camera answered busy (and the job is not cancelled), else the failure
   * text its files get.
   */
  private async *fetchLeft(
    left: CameraFile[],
    state: { originals: Map<CameraFile, SourceFile>; answered: Set<CameraFile>; streak: BusyStreak },
    workDir: string,
    signal?: AbortSignal,
  ): AsyncGenerator<Materialized, BusyError | string | undefined> {
    const { originals, answered, streak } = state;
    try {
      for await (const result of this.transport.fetch(this.port, left, workDir, signal)) { // NOSONAR S9382: the files left are asked for again only after the pause
        const camera = result.file as CameraFile;
        const file = originals.get(camera);
        // A result for a file this call was not asked for is no answer to anything.
        if (file === undefined || answered.has(camera)) continue;
        answered.add(camera);
        if ('path' in result && !within(workDir, result.path)) {
          yield { file, error: UNSAFE_PATH };
          continue;
        }
        // A file that landed starts the 2 minutes and the pauses over.
        if ('path' in result) {
          streak.answers = 0;
          streak.since = undefined;
        }
        yield { ...result, file };
      }
      return undefined;
    } catch (e) {
      if (e instanceof BusyError && signal?.aborted !== true) return e;
      return `Download failed: ${signal?.aborted === true ? 'Cancelled' : detailOf(e)}`;
    }
  }

  /**
   * The camera answered busy with `left` files not answered for. Waits the next pause and returns undefined (ask again), or returns the
   * failure the files left get: the camera stayed busy for 2 minutes, or the job was cancelled during the pause.
   */
  private async pauseWhileBusy(busy: BusyError, left: number, streak: BusyStreak, signal?: AbortSignal): Promise<string | undefined> {
    const now = this.now();
    streak.since ??= now;
    if (now - streak.since >= BUSY_DOWNLOAD_GIVE_UP_MS) {
      this.log(`camera ${this.label}: still busy after 2 minutes; ${filesOf(left)} not downloaded`);
      streak.gaveUp = `Download failed: the camera stayed busy for 2 minutes: ${detailOf(busy)}`;
      return streak.gaveUp;
    }
    if (streak.answers === 0) streak.note?.(BUSY_NOTE);
    const ms = busyPauseMs(streak.answers);
    streak.answers += 1;
    this.log(`camera ${this.label}: busy while downloading; trying the ${filesOf(left)} left again in ${ms / 1000} s`);
    await this.wait(ms, signal);
    return signal?.aborted === true ? 'Download failed: Cancelled' : undefined;
  }

  async close(): Promise<void> {
    // The source is told once, so it knows the camera is idle.
    const onClose = this.onClose;
    this.onClose = undefined;
    try {
      await this.transport.release(this.port);
    } finally {
      onClose?.();
    }
  }
}
