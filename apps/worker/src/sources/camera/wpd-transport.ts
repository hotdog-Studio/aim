import { createHash, randomBytes } from 'node:crypto';
import { lstat, utimes } from 'node:fs/promises';
import { BusyError } from '@aim/core/plugins';
import type { Materialized } from '@aim/core/plugins';
import { HelperError } from '../../win-helper.ts';
import type { RequestOptions } from '../../win-helper.ts';
import { parseSummaryLabel, parseSummaryModel } from '../gphoto2-parse.ts';
import { OBJECT_SIZE_UNKNOWN_32, parsePtpDate } from '../ptpip/packets.ts';
import { serialOf } from '../ptpip/transport.ts';
import { cameraLocalPath, copyTimeOf } from './transport.ts';
import type { CameraFile, CameraIdentity, CameraListing, CameraPort, CameraTransport } from './transport.ts';

/*
 * The USB camera transport of Windows: `CameraTransport` over the device helper's portable-device commands
 * (`wpd.list`, `wpd.files`, `wpd.copy`, `wpd.cancel`). It decides nothing the camera core decides (when to ask, back-off,
 * batching, path safety, ids); it reports what the helper said and throws what went wrong.
 *
 * READ-ONLY: the only commands this file names are the four above (`wpd.guard.test.ts` pins the set and that `volume.eject` is not one
 * of them: a camera is never ejected). The helper opens a device with read access only and never writes to it; on this PC it writes only
 * `<name>.part` files, renamed when whole, under the work folder it is given. This file writes nothing but the time of a finished copy.
 *
 * RESULTS ARE THE CALLER'S OWN OBJECTS: `fetch` yields `{ file }` with the very object it was given (the core matches by identity), and
 * the path it yields is the one it COMPUTED (`cameraLocalPath`), never the one the helper reported: the helper reports the folder as
 * Windows spells it with long names, the work folder may be spelled in 8.3 form, and the core refuses a result outside the work folder
 * by the spelling it gave. The helper's path is information; what is on disk at the computed path is checked.
 *
 * THE HELPER IDENTIFIES, it does not keep a device: while it is down or restarting (it restarts once a minute at most) a camera that was
 * listed stays listed, a new one waits, and nothing is announced as gone because the helper went away.
 */

/** The longest one `wpd.list` is waited for before the poll goes on with the last list (the list stays outstanding: it is never asked twice at once). */
export const WPD_LIST_TIMEOUT_MS = 20_000;
/** The longest a listing of a camera's files is waited for (a card of tens of thousands of files is read an object at a time). */
export const WPD_FILES_TIMEOUT_MS = 30 * 60_000;
/**
 * The longest a `wpd.list` may stay outstanding before it is given up on and a new one is asked. A list cannot be cancelled in the helper (a camera
 * hung in `Open` pins its thread), so each list given up on costs a thread, at most one per this time; a late reply of a list given up on is not believed.
 */
export const WPD_LIST_GIVE_UP_MS = 5 * 60_000;
/**
 * A copy is bounded by PROGRESS, not by a guess at its size. While a file of the batch is in flight a window of this length runs on the injected clock,
 * armed when the copy is sent and again after each event; when it runs out the transport looks at the disk (the in-flight files' staging `.part`,
 * and the finished file): if one grew or appeared since the last look the window is armed again, else the copy is stalled and is cancelled in the helper.
 * A file of unknown size and a slow link therefore complete as long as bytes keep arriving, and there is no cap on the whole. The number: the helper
 * writes to the `.part` through a 1 MiB buffer, so the file grows once per megabyte; two minutes lets a link as slow as about 10 KiB/s deliver one, and is
 * short enough that a wedged driver is noticed, and its camera's line given back, within two minutes and the cancel wait.
 */
export const WPD_STALL_WINDOW_MS = 120_000;
/**
 * A restart of the device helper waits while the card reader may still be inside an eject on it, looking again after this long, at most this many times:
 * together longer than the helper's worst case for an eject (`EJECT_WORST_CASE_MS`, thirty seconds), so an eject that really is running has ended by then;
 * an eject somehow still counted after that is not waited for any longer (the restart is not made, said in the log, and the line is given back).
 */
export const WPD_RESTART_RECHECK_MS = 5000;
export const WPD_RESTART_RECHECKS = 8;
/** How long a copy that was cancelled is given to answer, before the transport stops waiting and lets the next copy start. */
export const WPD_CANCEL_WAIT_MS = 10_000;
/** How long the helper is given to take a `wpd.cancel` (it answers at once; a helper that does not is dead or wedged). */
const CANCEL_REQUEST_TIMEOUT_MS = 5000;
/** What a copy is staged as (the helper writes `<name>.part` and renames it): the core refuses a camera file that would collide with one. */
export const STAGING_SUFFIX = '.part';
/** The size a listing gives a file whose size the device did not say (a clip of 4 GiB or more whose stream would not open), as a PTP/IP camera's. */
export const SIZE_UNKNOWN = OBJECT_SIZE_UNKNOWN_32;

export const HELPER_DOWN_MESSAGE = 'The Windows helper is not running, so AIM cannot read USB cameras right now';
export const NOT_LISTED_MESSAGE = 'This camera is no longer connected';
export const CAMERA_GONE_MESSAGE = 'The camera was disconnected';
export const NO_ANSWER_MESSAGE = 'The camera did not answer in time';
const CANCELLED_MESSAGE = 'Cancelled';
const NO_NAME = 'USB camera';

/** The part of the device helper this transport uses (`WinHelper` is one; tests pass a stand-in). */
export interface WpdHelper {
  has(cmd: string): boolean;
  request<T>(cmd: string, args?: object, opts?: RequestOptions): Promise<T>;
  /**
   * Asks for a restart of this helper, when it is a helper that may be restarted (the device helper, never the one that holds the worker's job) and no
   * eject is in flight on it: resolves with whether it was restarted, once it is up again. Absent on a helper that cannot be.
   */
  restart?(why?: { reason: string; report: boolean }): Promise<boolean>;
  /** Whether the card reader may still be inside an eject on this helper (a restart is refused while it may). Absent: no eject can be running. */
  ejectMayBeRunning?(): boolean;
}

/** The injected clock: `after(ms, fn)` runs `fn` once after `ms` and returns the function that cancels it. */
export interface WpdClock {
  after(ms: number, fn: () => void): () => void;
}

const realClock: WpdClock = {
  after: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
};

export interface WpdTransportDeps {
  /** The running device helper, or undefined while there is none (never started, restarting, down). */
  helper: () => WpdHelper | undefined;
  timers?: WpdClock;
  log?: (line: string) => void;
  /** A tag for a request that can be cancelled: unique among the requests running at once. Default: a counter and random bytes. */
  newTag?: () => string;
  /**
   * What the disk says of a finished copy (`lstat` by default): its kind and size. A test that proves a size of 4 GiB and more through the
   * wire gives the size here instead of writing that many bytes.
   */
  stat?: (file: string) => Promise<{ isFile(): boolean; size: number }>;
  /** The zone the worker renders dates in (its `TZ`); default this process's own. A copy's time is the camera's wall clock in this zone (`copyTimeOf`). */
  tz?: string;
}

// ---- what the helper says ---------------------------------------------------------------------------------------------------

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined);

/** The key of a camera's port: a short digest of the device id (which is a long path with `\`, `#` and `?`), the same in any case. */
export function portKeyOf(deviceId: string): string {
  return `wpd:${createHash('sha256').update(deviceId.toLowerCase()).digest('hex').slice(0, 16)}`;
}

/** A control character (the C0 set and DEL). */
const isControl = (ch: string): boolean => (ch.codePointAt(0) ?? 0) < 0x20 || ch.codePointAt(0) === 0x7f;
/** Free text from the device with every control character a space, so it cannot add a line to the summary the name is read from. */
const plain = (s: string): string => [...s].map((ch) => (isControl(ch) ? ' ' : ch)).join('');

/** A device as the last `wpd.list` described it, with what the core asks of it. */
interface Known {
  id: string;
  port: CameraPort;
  identity: CameraIdentity;
  /** The helper's code for a device Windows listed but would not let AIM open (locked, in use); absent for a device that was identified. */
  unreadable?: string;
}

/** The camera's name, read as the gphoto2 transport reads a summary, so a card keeps its name and its `ptp-<model>-<port>` id across transports. */
function identityOf(device: Json): { identity: CameraIdentity; model: string } {
  const name = text(device.model) ?? text(device.name) ?? NO_NAME;
  const vendor = text(device.vendor)?.trim();
  const summary = [...(vendor === undefined ? [] : [`Manufacturer: ${plain(vendor)}`]), `Model: ${plain(name.trim())}`].join('\n');
  const serial = typeof device.serial === 'string' ? serialOf(device.serial) : undefined;
  const model = parseSummaryModel(summary) ?? name;
  return { identity: { serial, model, label: parseSummaryLabel(summary), vendor }, model };
}

/** Whether the protocol the helper named is one a camera speaks (the helper lists only those; this is the second look at it). */
const isCameraProtocol = (protocol: unknown): boolean => protocol === undefined || protocol === null || (typeof protocol === 'string' && /^(?:MTP|PTP)/i.test(protocol));

function knownOf(device: Json): Known | undefined {
  const id = text(device.id);
  if (id === undefined || !isCameraProtocol(device.protocol)) return undefined;
  const { identity, model } = identityOf(device);
  return { id, port: { key: portKeyOf(id), network: false, model }, identity };
}

function unreadableOf(entry: Json): Known | undefined {
  const id = text(entry.id);
  if (id === undefined) return undefined;
  const model = text(entry.name)?.trim() ?? NO_NAME;
  const code = text(entry.code) ?? 'BUSY';
  return { id, port: { key: portKeyOf(id), network: false, model }, identity: { model }, unreadable: code };
}

/** The devices of a `wpd.list` reply, devices first and then the ones Windows would not let AIM open; undefined for a reply that is not a list. */
function devicesIn(reply: unknown): Known[] | undefined {
  if (!isRecord(reply) || !Array.isArray(reply.devices)) return undefined;
  const entries = (list: unknown): Json[] => (Array.isArray(list) ? list.filter(isRecord) : []);
  return [...entries(reply.devices).map((d) => knownOf(d)), ...entries(reply.unreadable).map((u) => unreadableOf(u))].filter((k) => k !== undefined);
}

/** `2024-03-15T14:30:12[.4]`, the device's own clock as the helper gives it. */
const DEVICE_DATE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?$/;

/**
 * A file's time: the device's clock text read as a PTP date is read (as if UTC, whatever zone this PC is in and whatever its clock does),
 * by the very function the PTP/IP transport uses. 0 (no time) when the text is absent or no date, which can only make a dedupe miss.
 */
export function mtimeOf(modified: unknown): number {
  const m = typeof modified === 'string' ? DEVICE_DATE.exec(modified.trim()) : null;
  if (m === null) return 0;
  return parsePtpDate(`${m[1]}${m[2]}${m[3]}T${m[4]}${m[5]}${m[6]}${m[7] ?? ''}`) ?? 0;
}

const sizeOf = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : SIZE_UNKNOWN);

/** A file of a `wpd.files` reply: the relpath is the device's object names joined by `/`, the last one the file's. */
function fileOf(entry: unknown): CameraFile | undefined {
  if (!isRecord(entry)) return undefined;
  const handle = text(entry.handle);
  const relpath = text(entry.relpath);
  if (handle === undefined || relpath === undefined) return undefined;
  const parents = relpath.split('/');
  const name = parents.pop() ?? '';
  // The card slot the file is on, as the helper names it: it writes the file to <dir>/<store>/<relpath>, so the store is part of the folder, as
  // the PTP/IP transport's is, while relpath stays store-less (history keys match across transports). No store (an older helper): none.
  const store = text(entry.store);
  const folder = store === undefined ? parents : [store, ...parents];
  return { relpath, size: sizeOf(entry.size), mtime: mtimeOf(entry.modified), handle, folder: `/${folder.join('/')}`, name };
}

/** Every folder of the files (each ancestor of each one), and `DCIM` when the helper counted a storage that has one. */
function foldersOf(files: readonly CameraFile[], storages: unknown): string[] {
  const folders = new Set<string>(typeof storages === 'number' && storages > 0 ? ['DCIM'] : []);
  for (const f of files) {
    const parents = f.relpath.split('/').slice(0, -1);
    for (let n = 1; n <= parents.length; n++) folders.add(parents.slice(0, n).join('/'));
  }
  return [...folders];
}

/**
 * What the helper's list of files says about the device, in words for the log, when there is nothing to import from it: a device with no
 * storage at all is told apart from one whose storages hold nothing (a card that is empty, or a device that lists no files; `whole`: no storage
 * has a DCIM, so every storage was read, as on Linux). Undefined when files were listed, or the reply does not say how many storages there are.
 */
function emptyListingNote(reply: Json): string | undefined {
  const count = reply.storageCount;
  if (typeof count !== 'number') return undefined;
  if (count === 0) return 'shows no storage at all'; // Defensive: the helper answers BUSY first for a device with no storage, so this is not reached today.
  const storages = `${count} ${count === 1 ? 'storage' : 'storages'}`;
  return reply.whole === true ? `shows ${storages}, none with a DCIM folder, and no file on any of them` : `shows ${storages} and no file on them`;
}

function listingOf(reply: unknown, log: (line: string) => void, who: string): CameraListing {
  if (!isRecord(reply) || !Array.isArray(reply.files)) throw new Error('The Windows helper sent a list of files that AIM could not read');
  const files = reply.files.map((entry) => fileOf(entry));
  const kept = files.filter((f) => f !== undefined);
  if (kept.length < files.length) log(`wpd: ${files.length - kept.length} entries of a camera's file list were skipped: no handle or no path`);
  const note = kept.length === 0 ? emptyListingNote(reply) : undefined;
  if (note !== undefined) log(`wpd: ${who} ${note}: nothing to import from it`);
  return { files: kept, folders: foldersOf(kept, reply.storages) };
}

/** What went wrong, as the core wants it: busy is `BusyError`, the rest a plain error whose message the user may read. */
function failureOf(e: unknown): Error {
  if (!(e instanceof HelperError)) {
    if (e instanceof Error) return e;
    return new Error(typeof e === 'string' ? e : 'The camera failed');
  }
  switch (e.code) {
    case 'BUSY':
      return new BusyError();
    case 'DEVICE_GONE':
      return new Error(CAMERA_GONE_MESSAGE);
    case 'NOT_FOUND':
      return new Error(NOT_LISTED_MESSAGE);
    case 'CANCELLED':
      return new Error(CANCELLED_MESSAGE);
    case 'HELPER_UNAVAILABLE':
      return new Error(HELPER_DOWN_MESSAGE);
    default:
      return new Error(e.message);
  }
}

// ---- the copy ---------------------------------------------------------------------------------------------------------------

/** How a copy request ended: its ok reply, an error, or the transport gave up waiting for a cancelled copy. */
type Ended = { ok: Json } | { error: unknown } | { gaveUp: true };

/** Whether the helper ended the copy because the device is busy (locked, or in use by another program). */
const isBusyEnd = (end: Ended): boolean => 'error' in end && end.error instanceof HelperError && end.error.code === 'BUSY';

/** How a copy's events ended: the reply, and the last failed file, whose result was not yielded yet. */
interface Over {
  end: Ended;
  held: Materialized | undefined;
}

type Step = { kind: 'event'; event: Json } | { kind: 'end'; end: Ended };

/** The events of one `wpd.copy` as they arrive, then how it ended: a queue the generator reads one step at a time. */
class Pump {
  private readonly steps: Step[] = [];
  private wake: (() => void) | undefined;
  private finished = false;
  private readonly enders: Array<() => void> = [];
  private readonly settled: Promise<void>;
  private settle: () => void = () => undefined;

  constructor() {
    this.settled = new Promise<void>((resolve) => {
      this.settle = resolve;
    });
  }

  get ended(): boolean {
    return this.finished;
  }

  /** Resolves once the copy has ended, however. */
  whenEnded(): Promise<void> {
    return this.settled;
  }

  /** Runs `fn` when the copy ends (at once when it has). */
  onEnd(fn: () => void): void {
    if (this.finished) fn();
    else this.enders.push(fn);
  }

  push(event: Json): void {
    if (!this.finished) this.add({ kind: 'event', event });
  }

  end(end: Ended): void {
    if (this.finished) return;
    this.finished = true;
    this.add({ kind: 'end', end });
    for (const fn of this.enders) fn();
    this.settle();
  }

  async next(): Promise<Step> {
    const step = this.steps.shift();
    if (step !== undefined) return step;
    await new Promise<void>((resolve) => {
      this.wake = resolve;
    });
    return this.next();
  }

  private add(step: Step): void {
    this.steps.push(step);
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }
}

/** A copy that was started: its events, and the ways to stop it and to wait for its end. */
interface Run {
  pump: Pump;
  /** Whether the copy was cancelled by its own bound (a file did not arrive in its window), not by the job. */
  stalled(): boolean;
  /** Asks the helper to cancel the copy and stops waiting for its answer after `WPD_CANCEL_WAIT_MS`; once. */
  cancel(): void;
  /** Leaves nothing running: cancels a copy that is still going and waits for its own reply (bounded). */
  close(): Promise<void>;
}

/** The turns at the helper's one copy: one `wpd.copy` at a time, in the order asked, whichever camera it is for. */
class Turns {
  /** The line of each helper object: two transports (two Camera (USB) instances) over one helper share its one copy at a time. */
  private static readonly byHelper = new WeakMap<object, Turns>();

  static of(helper: object): Turns {
    let turns = Turns.byHelper.get(helper);
    if (turns === undefined) {
      turns = new Turns();
      Turns.byHelper.set(helper, turns);
    }
    return turns;
  }

  private tail: Promise<void> = Promise.resolve();

  /** Waits for the turn; the way to give it back, or undefined when `signal` aborted first (the place in the line is given up at once). */
  async acquire(signal: AbortSignal | undefined): Promise<(() => void) | undefined> {
    const before = this.tail;
    let release: () => void = () => undefined;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tail = before.then(() => mine);
    let stop = (): void => undefined;
    const aborted = new Promise<boolean>((resolve) => {
      if (signal?.aborted === true) resolve(true);
      const onAbort = (): void => resolve(true);
      signal?.addEventListener('abort', onAbort, { once: true });
      stop = () => signal?.removeEventListener('abort', onAbort);
    });
    const gaveUp = await Promise.race([aborted, before.then(() => false)]);
    stop();
    if (gaveUp) {
      release();
      return undefined;
    }
    return release;
  }
}

/** What stands at the copy's path when the helper said it wrote it: a problem in words, or undefined when it is a file of the size the helper wrote. */
async function problemWith(target: string, size: unknown, stat: NonNullable<WpdTransportDeps['stat']>): Promise<string | undefined> {
  let found;
  try {
    found = await stat(target);
  } catch {
    return 'the copy is not in the work folder where it was expected';
  }
  if (!found.isFile()) return 'what is at the expected path is not a file';
  if (typeof size === 'number' && found.size !== size) return `its size on disk (${found.size} bytes) is not the size the helper wrote (${size} bytes)`;
  return undefined;
}

/** The staging file the helper writes a file to while it copies it, before it renames it. */
const partOf = (workDir: string, file: CameraFile): string => `${cameraLocalPath(workDir, file)}${STAGING_SUFFIX}`;

const cancelled = (file: CameraFile): Materialized => ({ file, error: `Download failed: ${CANCELLED_MESSAGE}` });

export class WpdTransport implements CameraTransport {
  private readonly helper: () => WpdHelper | undefined;
  private readonly timers: WpdClock;
  private readonly log: (line: string) => void;
  private readonly makeTag: () => string;
  private readonly stat: NonNullable<WpdTransportDeps['stat']>;
  private readonly tz: string | undefined;
  /** The helper's generation of the outstanding list: only the newest list's reply is believed. */
  private generation = 0;
  /** The cameras the last list that worked described, by port key. */
  private known = new Map<string, Known>();
  /** The one `wpd.list` that is outstanding, if any. */
  private listing: Promise<void> | undefined;
  private tags = 0;
  /** A restart the transport gave up on (a card reader eject that never ended): asked again before the next copy. */
  private restartOwed: { helper: WpdHelper; afterAllDone: boolean } | undefined;
  /** What was last said about the helper being unavailable or a list failing, so a poll every few seconds says it once. */
  private said: string | undefined;

  constructor(deps: WpdTransportDeps) {
    this.helper = deps.helper;
    this.timers = deps.timers ?? realClock;
    this.log = deps.log ?? ((line) => console.warn(line));
    this.makeTag = deps.newTag ?? (() => `aim-${++this.tags}-${randomBytes(4).toString('hex')}`);
    this.stat = deps.stat ?? lstat;
    this.tz = deps.tz;
  }

  /** The camera behind a card's `port` key: what the last list said, else a cable's port with nothing known. */
  portOf(key: string): CameraPort {
    return this.known.get(key)?.port ?? { key, network: false };
  }

  private ports(): CameraPort[] {
    return [...this.known.values()].map((k) => k.port);
  }

  /** The helper, when it is up and has `cmd`; the one message the user reads when it is not. */
  private usable(cmd: string): WpdHelper {
    const helper = this.helper();
    if (helper?.has(cmd) !== true) throw new Error(HELPER_DOWN_MESSAGE);
    return helper;
  }

  /** Says `line` once until something else is said. */
  private say(line: string): void {
    if (this.said === line) return;
    this.said = line;
    this.log(line);
  }

  // -- the cameras --

  /**
   * The cameras plugged in, from the helper's list. While the helper is down or restarting, or a list is slow, the last list stands
   * (so nothing is announced as gone); a list that worked and no longer holds a camera is what takes it away. At most one list is asked
   * at a time, and only the poll that STARTED a list waits for it (`WPD_LIST_TIMEOUT_MS`): a later poll that finds it still outstanding goes on with
   * the last list at once, so a camera that hangs the helper in `Open` does not make every poll of every source take that long. The late
   * reply is still accepted when it comes.
   */
  async detect(): Promise<CameraPort[]> {
    const helper = this.helper();
    if (helper?.has('wpd.list') !== true) {
      this.say('wpd: the Windows helper is not running; the cameras listed before stay listed and a new one waits for it');
      return this.ports();
    }
    const outstanding = this.listing !== undefined;
    const list = this.refresh(helper);
    if (!outstanding) await this.within(list, WPD_LIST_TIMEOUT_MS, () => this.say('wpd: the camera list did not answer in time; the last list stands'));
    return this.ports();
  }

  /** `work`, or `late()` once `ms` have passed, whichever comes first; `work` itself is never cut short. */
  private async within(work: Promise<void>, ms: number, late: () => void): Promise<void> {
    let stop = (): void => undefined;
    const slow = new Promise<void>((resolve) => {
      stop = this.timers.after(ms, () => {
        late();
        resolve();
      });
    });
    await Promise.race([work, slow]);
    stop();
  }

  private refresh(helper: WpdHelper): Promise<void> {
    if (this.listing !== undefined) return this.listing;
    const generation = ++this.generation;
    let stop = (): void => undefined;
    const mine: Promise<void> = helper
      .request<unknown>('wpd.list', {})
      .then(
        (reply) => {
          if (generation === this.generation) this.accept(reply);
        },
        (e: unknown) => {
          if (generation === this.generation) this.say(`wpd: the camera list failed: ${failureOf(e).message}; the last list stands`);
        },
      )
      .finally(() => {
        stop();
        if (this.listing === mine) this.listing = undefined;
      });
    // A list that never answers is given up on, so a camera plugged in meanwhile is noticed: a new one may be asked, and this one's late reply is dropped.
    stop = this.timers.after(WPD_LIST_GIVE_UP_MS, () => {
      if (this.listing !== mine) return;
      this.listing = undefined;
      this.say('wpd: a camera list has not answered for five minutes and is given up on; asking again');
    });
    this.listing = mine;
    return mine;
  }

  private accept(reply: unknown): void {
    const devices = devicesIn(reply);
    if (devices === undefined) {
      this.say('wpd: the Windows helper sent a camera list that AIM could not read; the last list stands');
      return;
    }
    this.said = undefined;
    const next = new Map<string, Known>();
    for (const device of devices) if (!next.has(device.port.key)) next.set(device.port.key, device);
    this.known = next;
  }

  /**
   * Answers from the last list, with no request: the helper opened the device once, read-only, to say who it is. A device Windows would not
   * let AIM open is busy (locked, in use by another program) and anything else is a plain failure.
   */
  identify(port: CameraPort): Promise<CameraIdentity> {
    const device = this.lookup(port.key);
    return device instanceof Error ? Promise.reject(device) : Promise.resolve(device.identity);
  }

  /**
   * The camera on a port the last list described and AIM may read, or why not. `missing` is what a camera that the list no longer holds is told as:
   * a copy asks for a camera it was listed from, so there it was disconnected, and the card's own message says it is not listed.
   */
  private lookup(key: string, missing: string = NOT_LISTED_MESSAGE): Known | Error {
    const device = this.known.get(key);
    if (device === undefined) return new Error(missing);
    if (device.unreadable === undefined) return device;
    return device.unreadable === 'BUSY' ? new BusyError() : new Error(`Windows would not let AIM open this device (${device.unreadable})`);
  }

  // -- the files --

  /** The device's files, from `wpd.files`: the job's cancel and a listing that never ends both cancel the helper's own listing. */
  async list(port: CameraPort, signal?: AbortSignal): Promise<CameraListing> {
    const device = this.lookup(port.key);
    if (device instanceof Error) throw device;
    const helper = this.usable('wpd.files');
    if (signal?.aborted === true) throw new Error(CANCELLED_MESSAGE);
    const who = device.port.model ?? NO_NAME;
    let reply: unknown;
    try {
      reply = await this.ask(helper, { device: device.id, tag: this.makeTag() }, signal);
    } catch (e) {
      // A device that shows no storage is BUSY (the helper cannot tell a locked phone from a camera with no card): the log says what it said.
      if (e instanceof HelperError && e.code === 'BUSY') this.say(`wpd: ${who}: ${e.message}`);
      throw failureOf(e);
    }
    return listingOf(reply, (line) => this.say(line), who);
  }

  /** `wpd.files`, ended by `signal` or by `WPD_FILES_TIMEOUT_MS`: either way the helper is told to cancel (the client's own timeout and signal do not stop it). */
  private async ask(helper: WpdHelper, args: { device: string; tag: string }, signal: AbortSignal | undefined): Promise<unknown> {
    const stops: Array<() => void> = [];
    const interrupted = new Promise<never>((_resolve, reject) => {
      const give = (message: string): void => {
        void this.sendCancel(helper, args.tag);
        reject(new Error(message));
      };
      stops.push(this.timers.after(WPD_FILES_TIMEOUT_MS, () => give(NO_ANSWER_MESSAGE)));
      if (signal === undefined) return;
      const onAbort = (): void => give(CANCELLED_MESSAGE);
      signal.addEventListener('abort', onAbort, { once: true });
      stops.push(() => signal.removeEventListener('abort', onAbort));
    });
    try {
      return await Promise.race([helper.request<unknown>('wpd.files', args), interrupted]);
    } finally {
      for (const stop of stops) stop();
    }
  }

  /** `wpd.cancel` by the tag of the request to stop; never rejects (a cancel that cannot be sent leaves the request to end by itself). */
  private sendCancel(helper: WpdHelper, tag: string): Promise<void> {
    return helper.request('wpd.cancel', { tag }, { timeoutMs: CANCEL_REQUEST_TIMEOUT_MS }).then(
      () => undefined,
      () => undefined,
    );
  }

  // -- the copy --

  /**
   * Copies `files` (one folder's, which the core judged path-safe) with ONE `wpd.copy` into `workDir`, where the helper writes
   * `<store>/<relpath>` under it: the store is the token of the card slot the file is on and the relpath is the device's own names joined
   * by `/`, which is `folder` (store first, as the PTP/IP transport's) + `name` of the file, so that is `cameraLocalPath(workDir, file)`. Each file is yielded when its event arrives. A copy is one at a time through the helper, in the order
   * asked. A cancel (the job's, or the consumer that stops reading) sends `wpd.cancel` by the copy's tag and waits for the copy's own reply
   * (bounded by `WPD_CANCEL_WAIT_MS`) before the next copy starts, because the next one would be refused as busy.
   */
  async *fetch(port: CameraPort, files: CameraFile[], workDir: string, signal?: AbortSignal): AsyncIterable<Materialized> {
    if (files.length === 0) return;
    const device = this.lookup(port.key, CAMERA_GONE_MESSAGE);
    if (device instanceof Error) throw device;
    const turn = await Turns.of(this.usable('wpd.copy')).acquire(signal);
    if (turn === undefined) {
      yield* files.map((f) => cancelled(f));
      return;
    }
    try {
      if (signal?.aborted === true) yield* files.map((f) => cancelled(f));
      else {
        await this.restartIfOwed();
        yield* this.copy(this.usable('wpd.copy'), device.id, files, workDir, signal);
      }
    } finally {
      turn();
    }
  }

  /**
   * Sends the copy and watches it: the stall window (`WPD_STALL_WINDOW_MS`) is armed when the copy is sent and again after each event; when it runs out
   * `progressed` looks at the disk and the window is armed again if the copy moved, else the copy is cancelled in the helper (the client's own timeout
   * would not stop it) and ends as stalled. After the LAST event the final reply gets the short cancel wait; past it the batch ends by its events.
   * `cancel`'s bounded wait for the copy's reply is what gives the line back if the helper never answers, and then the device helper is asked to restart,
   * so its next copy is not refused as busy for ever.
   */
  private begin(helper: WpdHelper, args: { device: string; handles: string[]; dir: string }, files: readonly CameraFile[], workDir: string): Run {
    const pump = new Pump();
    const tag = this.makeTag();
    const seen = new Map<string, number>();
    const answered = new Set<string>();
    let asked = false;
    let stalled = false;
    let overdue = false;
    let overdueAfterAllDone = false;
    let stopWindow = (): void => undefined;
    const giveUp = (afterAllDone: boolean): void => {
      overdue = true;
      overdueAfterAllDone = afterAllDone;
      pump.end({ gaveUp: true });
    };
    const cancel = (): void => {
      if (asked || pump.ended) return;
      asked = true;
      void this.sendCancel(helper, tag);
      pump.onEnd(this.timers.after(WPD_CANCEL_WAIT_MS, () => giveUp(false)));
    };
    const arm = (): void => {
      stopWindow();
      if (pump.ended) return;
      const inFlight = files.filter((f) => !answered.has(f.handle));
      if (inFlight.length === 0) {
        // Every file has its event: only the final reply is waited for, for the short wait.
        stopWindow = this.timers.after(WPD_CANCEL_WAIT_MS, () => {
          if (asked || pump.ended) return;
          asked = true;
          void this.sendCancel(helper, tag);
          giveUp(true);
        });
        return;
      }
      const events = answered.size;
      stopWindow = this.timers.after(WPD_STALL_WINDOW_MS, () => {
        void this.progressed(inFlight, workDir, seen).then((moved) => {
          if (pump.ended || answered.size !== events) return;
          if (moved) arm();
          else {
            stalled = true;
            cancel();
          }
        });
      });
    };
    pump.onEnd(() => stopWindow());
    helper
      .request<Json>(
        'wpd.copy',
        { ...args, tag },
        {
          onEvent: (event) => {
            pump.push(event);
            if (typeof event.handle === 'string') answered.add(event.handle);
            arm();
          },
        },
      )
      .then(
        (ok) => pump.end({ ok }),
        (error: unknown) => pump.end({ error }),
      );
    arm();
    return {
      pump,
      stalled: () => stalled,
      cancel,
      close: async () => {
        cancel();
        await pump.whenEnded();
        if (overdue) await this.restartHelper(helper, overdueAfterAllDone);
      },
    };
  }

  /**
   * Whether the copy moved since the last look: the next file's staging `.part` or its finished file grew or appeared, else (the helper may work in another
   * order) any other in-flight file's. A read of paths under the work folder only (`cameraLocalPath` and the staging suffix); a path not there is no progress.
   */
  private async progressed(inFlight: readonly CameraFile[], workDir: string, seen: Map<string, number>): Promise<boolean> {
    const [next, ...others] = inFlight;
    const paths = [
      ...(inFlight.length === 0 ? [] : [partOf(workDir, next), cameraLocalPath(workDir, next)]),
      ...others.map((f) => partOf(workDir, f)),
      ...others.map((f) => cameraLocalPath(workDir, f)),
    ];
    let moved = false;
    for (const target of paths) {
      try {
        const found = await this.stat(target); // NOSONAR S9382: the first path that moved is enough, so they are looked at one after the other
        const before = seen.get(target) ?? -1;
        seen.set(target, found.size);
        if (found.isFile() && found.size > before) {
          moved = true;
          break;
        }
      } catch {
        // Not there (yet): no progress on this path.
      }
    }
    return moved;
  }

  /**
   * Asks the device helper to restart: a copy's reply is overdue and, while it is, no later copy is accepted. The helper itself refuses a helper that may not be
   * restarted and one the card reader may still be ejecting on, so the transport waits while that is so (`WPD_RESTART_RECHECKS` looks, `WPD_RESTART_RECHECK_MS`
   * apart) and then gives up, said in the log. `afterAllDone`: every file already had its event and only the final reply was missing, which is no failure of
   * the import: the restart is logged with that reason and not reported to the user. A refusal or a failure changes nothing.
   */
  private async restartHelper(helper: WpdHelper, afterAllDone: boolean): Promise<void> {
    if (helper.restart === undefined) return;
    this.restartOwed = undefined;
    let looks = 0;
    while (helper.ejectMayBeRunning?.() === true) {
      if (looks++ >= WPD_RESTART_RECHECKS) {
        // The helper still has the wedged copy: the next copy would be refused as busy. It is asked again before that copy starts.
        this.restartOwed = { helper, afterAllDone };
        this.say('wpd: a copy did not answer its cancel and the Windows helper was not restarted: the card reader may still be ejecting a card');
        return;
      }
      await new Promise<void>((resolve) => this.timers.after(WPD_RESTART_RECHECK_MS, resolve)); // NOSONAR S9382: one look after another, a pause between
    }
    const why = afterAllDone
      ? { reason: 'the final reply of a copy did not come after every file was done', report: false }
      : { reason: 'a copy did not answer its cancel', report: true };
    try {
      const done = await helper.restart(why);
      this.say(done ? `wpd: the Windows helper was restarted (${why.reason})` : 'wpd: a copy did not answer its cancel and the Windows helper was not restarted (it cannot be, or it is not safe to now)');
    } catch (e) {
      this.say(`wpd: a copy did not answer its cancel and the Windows helper could not be restarted: ${failureOf(e).message}`);
    }
  }

  /** A restart that was given up on is asked again here, before the next copy is sent. */
  private async restartIfOwed(): Promise<void> {
    const owed = this.restartOwed;
    if (owed === undefined) return;
    await this.restartHelper(owed.helper, owed.afterAllDone);
  }

  private async *copy(helper: WpdHelper, device: string, files: CameraFile[], workDir: string, signal: AbortSignal | undefined): AsyncGenerator<Materialized> {
    const byHandle = new Map(files.map((f) => [f.handle, f]));
    const run = this.begin(helper, { device, handles: [...byHandle.keys()], dir: workDir }, [...byHandle.values()], workDir);
    const answered = new Set<string>();
    const onAbort = (): void => run.cancel();
    signal?.addEventListener('abort', onAbort, { once: true });
    let over: Over;
    try {
      if (signal?.aborted === true) run.cancel();
      over = yield* this.events(run, byHandle, answered, workDir);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      await run.close();
    }
    // A copy the device turned busy under: the helper failed the file in flight (its last event) and ended the copy. That file is the camera's busy
    // moment, not its own failure, so it is not yielded: the core sees it unanswered, and fetches it again with the files after it.
    const { end, held } = over;
    if (held !== undefined && !isBusyEnd(end)) yield held;
    // Files the helper reported are valid whatever the reply says. A reply that is ok without an event for a file says nothing of it: the
    // core marks it not handed over.
    if ('ok' in end) return;
    const left = files.filter((f) => !answered.has(f.handle));
    // Every file has its event and only the final reply is missing: the batch ends by its events, nothing fails.
    if ('gaveUp' in end && left.length === 0) return;
    const stopped = 'gaveUp' in end || (end.error instanceof HelperError && end.error.code === 'CANCELLED');
    if (stopped && signal?.aborted === true) {
      yield* left.map((f) => cancelled(f));
      return;
    }
    // A copy cancelled by its own bound, or one that was given up on, did not answer in time: what has not landed fails, retryable.
    if (run.stalled() || 'gaveUp' in end) throw new Error(NO_ANSWER_MESSAGE);
    // The helper found no such device for the copy: the camera was disconnected (its own words go to the log).
    if (end.error instanceof HelperError && end.error.code === 'NOT_FOUND') {
      this.say(`wpd: the copy found no device: ${end.error.message}`);
      throw new Error(CAMERA_GONE_MESSAGE);
    }
    throw failureOf(end.error);
  }

  /**
   * Yields each file's result as its event arrives, and resolves to how the copy ended. The last failed file is held back, not yielded: when the
   * helper ends the copy BUSY, the file it failed under is the last event, and `copy` leaves it unanswered.
   */
  private async *events(run: Run, byHandle: ReadonlyMap<string, CameraFile>, answered: Set<string>, workDir: string): AsyncGenerator<Materialized, Over> {
    let held: Materialized | undefined;
    for (;;) {
      const step = await run.pump.next(); // NOSONAR S9382: the events of one copy are read in the order they arrive
      if (step.kind === 'end') return { end: step.end, held };
      const result = await this.resultOf(step.event, byHandle, answered, workDir); // NOSONAR S9382: one file is checked at a time, in order
      if (result === undefined) continue;
      if (held !== undefined) yield held;
      held = undefined;
      if ('error' in result) held = result;
      else yield result;
    }
  }

  /** The result of one event of the copy: undefined for an event that names no file of the batch or one already answered. */
  private async resultOf(event: Json, byHandle: ReadonlyMap<string, CameraFile>, answered: Set<string>, workDir: string): Promise<Materialized | undefined> {
    const file = typeof event.handle === 'string' ? byHandle.get(event.handle) : undefined;
    if (file === undefined || answered.has(file.handle)) return undefined;
    answered.add(file.handle);
    if (typeof event.error === 'string') return { file, error: `Download failed: ${this.failureWords(file, event)}` };
    const target = cameraLocalPath(workDir, file);
    const problem = typeof event.path === 'string' ? await this.accepted(file, target, event.size) : 'the helper did not say where it wrote the file';
    return problem === undefined ? { file, path: target } : { file, error: `Download failed: ${problem}` };
  }

  /**
   * What a file's failed event says on the job page. The helper says `gone` when its own probe found the device no longer connected: then it is the
   * camera's disconnection, and not a Windows text about one file. Any other failure keeps the helper's plain words. What Windows said (`detail`) and
   * the words replaced go to the log, so nothing is lost for a diagnosis.
   */
  private failureWords(file: CameraFile, event: Json): string {
    const words = String(event.error);
    const gone = event.gone === true;
    const detail = typeof event.detail === 'string' ? ` (${event.detail})` : '';
    if (gone || detail !== '') this.say(`wpd: ${file.relpath}: ${words}${detail}`);
    return gone ? CAMERA_GONE_MESSAGE : words;
  }

  /** The copy is a file of the size the helper wrote, at the path the core asked for; its time becomes the camera's. A problem in words, or undefined. */
  private async accepted(file: CameraFile, target: string, size: unknown): Promise<string | undefined> {
    // The helper reads the object's name and size again at copy time: when the listing knew the size and the helper wrote another, the object id
    // names another file now (a card changed behind a cable that stayed in), and this copy must not enter the history under the listed key.
    if (typeof size === 'number' && file.size !== SIZE_UNKNOWN && size !== file.size) {
      return `the file on the camera is no longer the one that was listed (listed ${file.size} bytes, the camera gave ${size})`;
    }
    const problem = await problemWith(target, size, this.stat);
    if (problem !== undefined || file.mtime <= 0) return problem;
    try {
      // The listing's `mtime` (the dedupe key) is the camera's wall clock read as if UTC; the copy shows that wall clock in the worker's zone.
      const stamp = copyTimeOf(file.mtime, this.tz) / 1000;
      await utimes(target, stamp, stamp);
    } catch (e) {
      return `its time could not be set to the camera's (${e instanceof Error ? e.message : String(e)})`;
    }
    return undefined;
  }

  release(): Promise<void> {
    // No request outlives its call, so there is nothing to let go.
    return Promise.resolve();
  }
}
