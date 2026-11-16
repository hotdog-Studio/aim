import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { BusyError } from '@aim/core/plugins';
import {
  DATA_HEADER_BYTES,
  HEADER_BYTES,
  INIT_FAIL_BUSY,
  MAX_DEVICE_INFO_BYTES,
  MAX_HANDLES_PER_STORE,
  MAX_HANDLE_LIST_BYTES,
  MAX_OBJECT_BYTES,
  MAX_OBJECT_INFO_BYTES,
  MAX_STORE_INFO_BYTES,
  MAX_STORE_LIST_BYTES,
  OBJECT_SIZE_BYTES,
  OBJECT_SIZE_PROPERTY,
  OP,
  PACKET,
  ProtocolError,
  RC,
  assertAllowed,
  decodeTransactionId,
  decodeDeviceInfo,
  decodeHandles,
  decodeHeader,
  decodeInitCommandAck,
  decodeInitFail,
  decodeObjectInfo,
  decodeObjectSize,
  decodeOperationResponse,
  decodeStartData,
  decodeStorageIds,
  decodeStorageInfo,
  encodeCancel,
  encodeInitCommandRequest,
  encodeInitEventRequest,
  encodeOperationRequest,
  encodeProbeResponse,
  payloadLength,
} from './packets.ts';
import type { DeviceInfo, Header, ObjectInfo, StorageInfo } from './packets.ts';

/*
 * One PTP/IP session with one camera: the two connections of the init handshake, then transactions on the command connection. It is
 * read-only by construction (`send` refuses every operation but the nine of `ALLOWED_OPERATIONS` before a byte leaves, and there is no code
 * path that sends a data phase), and it treats every byte a camera sends as hostile (packets.ts bounds each length; every read here has
 * a timeout on the injected `Timers`; object bytes are streamed to a sink and never held whole).
 *
 * A transaction id or an answer out of order, a response that arrives before the end of its data, more data than announced, an unknown packet
 * type: each is a `ProtocolError` that ends the session (its connections are closed). A camera that says "no" (a response code that is
 * not OK) leaves the session in sync: that is a `PtpResponseError` for the call, not the end of anything.
 */

/** TCP connect. */
export const CONNECT_TIMEOUT_MS = 10_000;
/** Each step of the init handshake: the command acknowledgement, the event connection and its acknowledgement. */
export const HANDSHAKE_TIMEOUT_MS = 10_000;
/**
 * How long a transaction may go without PROGRESS: its response, its Start_Data, or object bytes. An event or a probe is not progress and does
 * not re-arm this wait, so a camera that only talks (or only trickles) cannot hold a job.
 */
export const OPERATION_TIMEOUT_MS = 30_000;
/** A transaction that carries no object (a dataset, OpenSession, CloseSession) must be over in this, whatever arrives meanwhile. */
export const TRANSACTION_DEADLINE_MS = 60_000;
/**
 * An object transfer must keep a minimum average rate: at least `MIN_RATE_BYTES_PER_S` over each `RATE_WINDOW_MS` window. 32 KiB/s is about 0.26
 * Mbit/s, a fraction of what a camera at the edge of its Wi-Fi range still moves (1 Mbit/s and up), so an honest slow camera is not cut off;
 * the slowest transfer allowed takes 9 hours for 1 GiB, which is a camera that is nearly out of range and still counts as working. A peer that
 * sends a byte every 29 seconds moves 2 bytes in a window and is cut off at the end of the first one.
 */
export const MIN_RATE_BYTES_PER_S = 32 * 1024;
export const RATE_WINDOW_MS = 60_000;
/** A window in which the camera had less than this of the time (our own sink had the rest) is not judged. */
const MIN_PEER_MS_TO_JUDGE = 10_000;
/** A write that the peer does not take (it stopped reading) ends the session after this. */
export const WRITE_TIMEOUT_MS = 10_000;
/**
 * A maker's hook (beforeOpen, afterInit, beforeList) must be over in this, in all, however many requests it sends and whatever else it waits for:
 * each request is bounded by its own clocks, but a loop of them, or a wait that is not a request at all, is not. Past it the session ends with a
 * timeout. It is its own number (a hook is a handful of requests; the longest single request is 60 s), and it is the injected clock's.
 * Where it applies: a listing (whose own limit is 30 minutes) and a fetch session. It is moot for `identify`, whose whole open is cut at 10 s by the
 * camera core whatever this number is. A wait for a person (a prompt on the camera) does not belong in a hook: it happens in the connection
 * handshake, before any hook runs, and an `identify` would cut it at 10 s.
 */
export const HOOK_TIMEOUT_MS = 90_000;
/** After a Cancel packet the camera gets this long to end the transaction before the connection is closed on it. */
export const CANCEL_GRACE_MS = 2000;
/** CloseSession and the closing of the connections. */
export const CLOSE_TIMEOUT_MS = 2000;
/** A data packet's payload is read in pieces of at most this, so a packet that claims a great length never sits in memory. */
export const READ_CHUNK_BYTES = 1024 * 1024;
/** The socket is paused when this much has arrived unread, and resumed below the low mark: memory stays bounded whatever the camera sends. */
const HIGH_WATER_BYTES = 4 * 1024 * 1024;
const LOW_WATER_BYTES = 1024 * 1024;

/** The session id this client opens (any non-zero id will do; one session at a time is ever opened). */
const SESSION_ID = 1;

/** The injected clock: `after(ms, fn)` runs `fn` once after `ms` and returns the function that cancels it. */
export interface Timers {
  after(ms: number, fn: () => void): () => void;
  /**
   * The clock's reading in milliseconds, for measuring the time spent in OUR OWN sink while a transfer waits (it is never charged to the
   * camera). A `Timers` without it measures none, and a slow disk is then judged as it was before.
   */
  now?(): number;
}

export const realTimers: Timers = {
  after: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
  // A clock that only runs forward: a change of the wall clock during a transfer must not miscount the time spent in AIM's own sink (M5).
  now: () => performance.now(),
};

// ---- errors ---------------------------------------------------------------------------------------------------------------

/** A camera that did not answer in time; `what` names the wait. */
export class PtpIpTimeoutError extends Error {
  constructor(what: string) {
    super(`The camera did not answer in time (${what})`);
    this.name = 'PtpIpTimeoutError';
  }
}

export class ConnectionClosedError extends Error {
  constructor(message = 'The camera closed the connection') {
    super(message);
    this.name = 'ConnectionClosedError';
  }
}

/** A refusal by the camera that leaves the session in sync: the response code is the camera's answer. */
export class PtpResponseError extends Error {
  readonly code: number;
  constructor(what: string, code: number) {
    super(`The camera refused ${what} (response 0x${code.toString(16).padStart(4, '0')})`);
    this.name = 'PtpResponseError';
    this.code = code;
  }
}

/** The camera refused the connection itself (Init_Fail) for a reason other than being busy. */
export class InitFailError extends Error {
  constructor(reason: number) {
    super(`The camera refused the connection (reason ${reason})`);
    this.name = 'InitFailError';
  }
}

/** The job was cancelled while an object was coming. */
export class CancelledError extends Error {
  constructor() {
    super('Cancelled');
    this.name = 'CancelledError';
  }
}

/** The object arrived complete as the camera framed it, but not as many bytes as it (or the listing) said. */
export class ObjectSizeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ObjectSizeError';
  }
}

/** Writing the received bytes failed (a full disk): not the camera's fault. */
export class SinkError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'SinkError';
  }
}

const asError = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)));

// ---- connections ----------------------------------------------------------------------------------------------------------

/** One TCP connection, read by count. */
export interface Channel {
  /** Bytes that have arrived and not been read. */
  readonly available: number;
  /** Exactly `n` bytes (`n` is bounded by the caller); rejects when the connection ends first. */
  read(n: number): Promise<Buffer>;
  /** What has arrived, from 1 to `max` bytes; waits for the first byte. */
  readSome(max: number): Promise<Buffer>;
  write(bytes: Buffer): Promise<void>;
  close(): void;
}

export type Connect = (host: string, port: number, signal: AbortSignal) => Promise<Channel>;

class NetChannel implements Channel {
  private readonly chunks: Buffer[] = [];
  private queued = 0;
  private failure: Error | undefined;
  private wake: (() => void) | undefined;
  private readonly socket: net.Socket;

  constructor(socket: net.Socket, signal: AbortSignal) {
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => {
      this.chunks.push(chunk);
      this.queued += chunk.length;
      if (this.queued >= HIGH_WATER_BYTES) socket.pause();
      this.wake?.();
    });
    socket.on('end', () => this.fail(new ConnectionClosedError()));
    socket.on('close', () => this.fail(new ConnectionClosedError()));
    socket.on('error', (e) => this.fail(e));
    const onAbort = (): void => {
      this.fail(asError(signal.reason));
      socket.destroy();
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  get available(): number {
    return this.queued;
  }

  private fail(error: Error): void {
    this.failure ??= error;
    this.wake?.();
  }

  private async until(ready: () => boolean): Promise<void> {
    while (!ready()) {
      if (this.failure !== undefined) throw this.failure;
      await new Promise<void>((resolve) => { // NOSONAR S9382: one wait per arrival, by design
        this.wake = resolve;
      });
    }
  }

  private take(n: number): Buffer {
    const [first] = this.chunks;
    let out: Buffer;
    if (this.chunks.length > 0 && first.length >= n) {
      out = first.subarray(0, n);
      if (first.length === n) this.chunks.shift();
      else this.chunks[0] = first.subarray(n);
    } else {
      const parts: Buffer[] = [];
      let need = n;
      while (need > 0) {
        const piece = this.chunks[0] as Buffer;
        const used = Math.min(piece.length, need);
        parts.push(piece.subarray(0, used));
        if (used === piece.length) this.chunks.shift();
        else this.chunks[0] = piece.subarray(used);
        need -= used;
      }
      out = Buffer.concat(parts);
    }
    this.queued -= n;
    if (this.queued < LOW_WATER_BYTES && this.socket.isPaused() && !this.socket.destroyed) this.socket.resume();
    return out;
  }

  async read(n: number): Promise<Buffer> {
    await this.until(() => this.queued >= n);
    return this.take(n);
  }

  async readSome(max: number): Promise<Buffer> {
    await this.until(() => this.queued > 0);
    // What the socket delivered first, up to `max`: no copy is made to join pieces.
    return this.take(Math.min(max, this.chunks[0]?.length ?? 0));
  }

  write(bytes: Buffer): Promise<void> {
    const failure = this.failure;
    if (failure !== undefined) return Promise.reject(failure);
    return new Promise<void>((resolve, reject) => {
      this.socket.write(bytes, (e) => {
        if (e) reject(e);
        else resolve();
      });
    });
  }

  close(): void {
    this.fail(new ConnectionClosedError('The connection was closed'));
    this.socket.destroy();
  }
}

/** The real connect: a TCP connection to `host:port`, ended at once when `signal` aborts. */
export const netConnect: Connect = (host, port, signal) =>
  new Promise<Channel>((resolve, reject) => {
    if (signal.aborted) {
      reject(asError(signal.reason));
      return;
    }
    const socket = net.connect({ host, port });
    socket.setNoDelay(true);
    const onAbort = (): void => {
      socket.destroy();
      reject(asError(signal.reason));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    socket.once('error', (e) => {
      signal.removeEventListener('abort', onAbort);
      reject(e);
    });
    socket.once('connect', () => {
      signal.removeEventListener('abort', onAbort);
      resolve(new NetChannel(socket, signal));
    });
  });

// ---- the session ----------------------------------------------------------------------------------------------------------

/** Where the bytes of an object go; the session never holds them. */
export interface ByteSink {
  write(chunk: Buffer): Promise<void>;
}

export interface SessionOptions {
  host: string;
  port: number;
  /** Who AIM is to the camera: 16 bytes, stable per camera (the transport keeps it). Not a secret: it crosses the network in the clear. */
  guid: Uint8Array;
  friendlyName: string;
  connect?: Connect;
  timers?: Timers;
  /** Ends the session's connections when it aborts (a deadline of the caller's). */
  signal?: AbortSignal;
  /**
   * The registry of maker modules (Task 203's door). After DeviceInfo the session picks the FIRST module whose pure `matches` is true (at most
   * one), freezes THAT module's `extraOperations` and only then runs its hooks. Every module's list is checked before any connection is made, so
   * a list that names a denied code (or one that is not a 16-bit code) makes `open` throw at once, a module that would never match included.
   * An empty or absent registry changes nothing.
   */
  makers?: readonly MakerSteps[];
}

/** What a camera says of itself (DeviceInfo), as a maker module sees it. */
export type DeviceInfoDataset = DeviceInfo;

/**
 * What a maker's network connection needs beyond standard PTP/IP. Task 203's findings built no module (Sony and Nikon's current bodies are not
 * reachable without the maker's own program, Canon needs nothing beyond the standard client), so the registry is empty today; a module is added
 * with its row in `makers/guard.test.ts`. `matches` is PURE and TOTAL (no I/O, never throws: it is asked of each module in turn and the first
 * match wins). `extraOperations` are read-only operation codes that join the allow-list for this module's session only; none may be on the
 * deny-list. The hooks run in this order, each with the session (whose `send` takes the nine operations and these codes): `beforeOpen` after
 * DeviceInfo and before OpenSession (outside a session, transaction 0); `afterInit` once OpenSession has succeeded; `beforeList`, which the
 * transport calls after the open and before its first listing request (a fetch session gets none). Each hook is bounded as a whole by
 * `HOOK_TIMEOUT_MS` and ends with the session, does its I/O only through `session.send`, is idempotent and cheap (it runs on every session and
 * reconnect), and never sends data to the camera: the session has no data-out path. A rejection ends the open and closes both connections.
 */
export interface MakerSteps {
  name: string;
  matches(info: DeviceInfoDataset): boolean;
  extraOperations: readonly number[];
  beforeOpen?(session: PtpIpSession, info: DeviceInfoDataset): Promise<void>;
  afterInit?(session: PtpIpSession): Promise<void>;
  beforeList?(session: PtpIpSession): Promise<void>;
}

/** The three hooks of a maker module. */
type HookName = 'beforeOpen' | 'afterInit' | 'beforeList';

/** What a transaction may carry back. */
type Mode =
  | { kind: 'none' }
  | { kind: 'dataset'; max: number; tooBig?: string }
  | { kind: 'object'; sink: ByteSink; expected?: number; signal?: AbortSignal };

interface Outcome {
  code: number;
  params: number[];
  data?: Buffer;
  received: number;
  /** The data phase's announced total: a number, or null when the camera did not say. Undefined: no data phase. */
  announced?: number | null;
  cancelled: boolean;
}

/** What one transaction has read so far. */
interface Txn {
  mode: Mode;
  transaction: number;
  isCancelled: () => boolean;
  /** The data phase's announced total (null: not said); undefined until Start_Data. */
  announced?: number | null;
  ended: boolean;
  received: number;
  parts: Buffer[];
  watch: Watchdog;
}

/**
 * What bounds one transaction in time, all on the injected clock: the stall wait (re-armed only by progress), an overall deadline for a transaction
 * that carries no object, and for an object the minimum average rate over each window. `stop` ends them all.
 */
class Watchdog {
  private readonly timers: Timers;
  private readonly die: (error: Error) => void;
  private readonly object: boolean;
  private cancelStall: () => void = () => undefined;
  private cancelWindow: () => void = () => undefined;
  private cancelDeadline: () => void = () => undefined;
  private windowBytes = 0;
  private windowing = false;
  /** Time spent in OUR sink inside the current window, and since when it has been in it (undefined: not now). */
  private sinkMs = 0;
  private holdSince: number | undefined;

  constructor(timers: Timers, die: (error: Error) => void, object: boolean) {
    this.timers = timers;
    this.die = die;
    this.object = object;
  }

  private now(): number {
    return this.timers.now?.() ?? 0;
  }

  start(): void {
    this.arm();
    if (!this.object) this.cancelDeadline = this.timers.after(TRANSACTION_DEADLINE_MS, () => this.die(new PtpIpTimeoutError('the whole transaction')));
  }

  private arm(): void {
    this.cancelStall();
    this.cancelStall = this.timers.after(OPERATION_TIMEOUT_MS, () => this.die(new PtpIpTimeoutError('a packet of the transaction')));
  }

  /** The transaction moved: its Start_Data, a response, or `bytes` of the object. */
  progress(bytes: number): void {
    this.arm();
    this.windowBytes += bytes;
  }

  /**
   * The transfer waits on OUR sink (a disk, a share): nothing is being waited for from the camera, so its stall wait does not run, and the time
   * is taken out of the rate window. `release` ends it. What bounds a sink that never returns is the job's cancel, not the camera's clocks.
   */
  hold(): void {
    this.cancelStall();
    this.holdSince = this.now();
  }

  release(): void {
    if (this.holdSince !== undefined) this.sinkMs += this.now() - this.holdSince;
    this.holdSince = undefined;
    this.arm();
  }

  /** The object's data phase began: the first rate window opens. */
  dataStarted(): void {
    if (!this.object || this.windowing) return;
    this.windowing = true;
    this.window();
  }

  private window(): void {
    this.cancelWindow = this.timers.after(RATE_WINDOW_MS, () => {
      const now = this.now();
      const inSink = this.sinkMs + (this.holdSince === undefined ? 0 : now - this.holdSince);
      // The camera's share of the window: judged against the minimum rate, unless our own sink took nearly all of it.
      const peerMs = RATE_WINDOW_MS - inSink;
      if (peerMs >= MIN_PEER_MS_TO_JUDGE && this.windowBytes < (MIN_RATE_BYTES_PER_S * peerMs) / 1000) {
        this.die(new PtpIpTimeoutError(`the transfer is slower than ${MIN_RATE_BYTES_PER_S / 1024} KiB/s`));
        return;
      }
      this.windowBytes = 0;
      this.sinkMs = 0;
      if (this.holdSince !== undefined) this.holdSince = now;
      this.window();
    });
  }

  stop(): void {
    this.cancelStall();
    this.cancelWindow();
    this.cancelDeadline();
  }
}

const NO_DATA: Mode = { kind: 'none' };

const hex = (n: number): string => `0x${n.toString(16).padStart(4, '0')}`;

/** The request names the camera is refused by, for the message a user may read. */
const OPERATION_NAMES: ReadonlyMap<number, string> = new Map(Object.entries(OP).map(([name, code]) => [code, name]));

/** The extra operations as a private set: each a 16-bit code and none on the deny-list, or the open is refused before any connection is made. */
function extraOperationsOf(codes: readonly number[] | undefined): ReadonlySet<number> {
  const extra = new Set<number>();
  for (const code of codes ?? []) {
    if (!Number.isInteger(code) || code < 0 || code > 0xffff) throw new Error(`extra operation ${code} is not a 16-bit operation code`);
    assertAllowed(code, new Set([code]));
    extra.add(code);
  }
  return extra;
}

/** What a handle list longer than one answer may hold says: the limit, and why a walk by folder does not help. */
export const TOO_MANY_HANDLES = `The camera lists more than ${MAX_HANDLES_PER_STORE} objects in one answer, more than AIM reads from a store at once; its folders cannot be walked one by one because the camera answers for the whole store`;

export class PtpIpSession {
  private readonly options: SessionOptions;
  private readonly connectTo: Connect;
  private readonly timers: Timers;
  private readonly life = new AbortController();
  private command: Channel | undefined;
  private events: Channel | undefined;
  private eventTask: Promise<void> = Promise.resolve();
  private failure: Error | undefined;
  private opened = false;
  private nextTransaction = 0;
  private inFlight = false;
  private info: DeviceInfo | undefined;
  /** The extra operations of the maker picked after DeviceInfo: a private copy made once, so nothing outside can widen it. */
  private extra: ReadonlySet<number> = new Set();
  private picked: MakerSteps | undefined;

  private constructor(options: SessionOptions) {
    this.options = options;
    this.connectTo = options.connect ?? netConnect;
    this.timers = options.timers ?? realTimers;
    const outer = options.signal;
    if (outer !== undefined) {
      if (outer.aborted) this.die(asError(outer.reason));
      else outer.addEventListener('abort', () => this.die(asError(outer.reason)), { once: true });
    }
  }

  /**
   * Connects, does the init handshake on both connections, reads DeviceInfo, picks a maker module (if any matches), freezes its operations, runs
   * its `beforeOpen`, opens the session and runs its `afterInit`.
   */
  static async open(options: SessionOptions): Promise<PtpIpSession> {
    // Every module's list is judged before anything is connected: a denied code anywhere in the registry refuses the open.
    for (const maker of options.makers ?? []) extraOperationsOf(maker.extraOperations);
    const session = new PtpIpSession(options);
    try {
      await session.handshake();
      const info = await session.getDeviceInfo();
      session.info = info;
      session.pick(info);
      await session.hook('beforeOpen', [session, info]);
      await session.openSession();
      await session.hook('afterInit', [session]);
      return session;
    } catch (e) {
      session.die(asError(e));
      throw e;
    }
  }

  get alive(): boolean {
    return this.failure === undefined;
  }

  /** The maker module picked for this session, if one matched. Read by the tests (which prove the pick), not by product code: the transport goes through `beforeList()`. */
  get maker(): MakerSteps | undefined {
    return this.picked;
  }

  /** The first module whose pure `matches` is true; its operations are frozen here, once, and the deny-list is checked again as they are. */
  private pick(info: DeviceInfo): void {
    const maker = (this.options.makers ?? []).find((m) => m.matches(info));
    if (maker === undefined) return;
    this.extra = extraOperationsOf(maker.extraOperations);
    this.picked = maker;
  }

  /**
   * One of the picked module's hooks, if it has it. The whole hook is bounded by `HOOK_TIMEOUT_MS` on the injected clock and raced against the
   * session's end (a cancel, a deadline), so a hook that waits for anything but `send` cannot hang the open or a listing; a hook that throws
   * before it returns a promise is a failed hook like any other. Either ends the session.
   */
  private async hook(what: HookName, args: readonly unknown[]): Promise<void> {
    const maker = this.picked;
    const step = maker?.[what] as ((...given: unknown[]) => Promise<void>) | undefined;
    // A module without this hook arms nothing: no timer, no wait.
    if (maker === undefined || typeof step !== 'function') return;
    try {
      await this.within(HOOK_TIMEOUT_MS, `the maker's ${what} steps`, Promise.resolve().then(() => step.apply(maker, [...args])));
    } catch (e) {
      throw this.die(asError(e));
    }
  }

  /** The picked module's `beforeList` (listing-only preparation), run by the transport after the open and before its first listing request. */
  beforeList(): Promise<void> {
    return this.hook('beforeList', [this]);
  }

  /** What the camera said of itself when the session opened. */
  get deviceInfo(): DeviceInfo {
    if (this.info === undefined) throw new Error('the session is not open');
    return this.info;
  }

  /** Ends the session on `error`: both connections are closed, every pending read rejects with it, and nothing is usable after. */
  private die(error: Error): Error {
    if (this.failure === undefined) {
      this.failure = error;
      this.life.abort(error);
    }
    return error;
  }

  private channel(which: 'command' | 'events'): Channel {
    const channel = which === 'command' ? this.command : this.events;
    if (channel === undefined) throw new Error('the session has no connection');
    return channel;
  }

  /** `work` with a timeout on the injected clock: a camera that stalls ends the session, whichever read it stalls in. */
  private async within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
    const cancel = this.timers.after(ms, () => this.die(new PtpIpTimeoutError(what)));
    try {
      return await this.untilEnded(work);
    } finally {
      cancel();
    }
  }

  /** `work`, unless the session ends first: the session ending settles the wait whatever `work` does (a write nobody takes, a sink that never returns). */
  private async untilEnded<T>(work: Promise<T>): Promise<T> {
    const { signal } = this.life;
    let ended: (() => void) | undefined;
    const stopped = new Promise<never>((_resolve, reject) => {
      ended = () => reject(asError(signal.reason));
      if (signal.aborted) ended();
      else signal.addEventListener('abort', ended, { once: true });
    });
    try {
      return await Promise.race([work, stopped]);
    } finally {
      if (ended !== undefined) signal.removeEventListener('abort', ended);
    }
  }

  /** A write that the peer must take within `WRITE_TIMEOUT_MS`: a peer that stopped reading ends the session. */
  private write(channel: Channel, bytes: Buffer): Promise<void> {
    return this.within(WRITE_TIMEOUT_MS, 'sending to the camera', channel.write(bytes));
  }

  private receive(channel: Channel, n: number, ms: number | undefined, what: string): Promise<Buffer> {
    return channel.available >= n || ms === undefined ? channel.read(n) : this.within(ms, what, channel.read(n));
  }

  private receiveSome(channel: Channel, max: number, ms: number | undefined, what: string): Promise<Buffer> {
    return channel.available > 0 || ms === undefined ? channel.readSome(max) : this.within(ms, what, channel.readSome(max));
  }

  /**
   * The next packet's header and, for a packet that is read whole, its payload (the data packets are streamed by the caller, and carry
   * none here). `ms` is the wait for each part; undefined waits for as long as the connection lasts (the event connection is idle).
   */
  private async packet(channel: Channel, ms: number | undefined, what: string): Promise<{ header: Header; payload: Buffer }> {
    const header = this.decode(decodeHeader, await this.receive(channel, HEADER_BYTES, ms, what));
    const streamed = header.type === PACKET.Data || header.type === PACKET.EndData;
    const size = streamed ? 0 : payloadLength(header);
    return { header, payload: size === 0 ? Buffer.alloc(0) : await this.receive(channel, size, ms, what) };
  }

  /** `fn(bytes)`, a ProtocolError from it ending the session. */
  private decode<T>(fn: (bytes: Buffer) => T, bytes: Buffer): T {
    try {
      return fn(bytes);
    } catch (e) {
      throw e instanceof ProtocolError ? this.die(e) : e;
    }
  }

  // ---- the init handshake ---------------------------------------------------------------------------------------------------

  private async handshake(): Promise<void> {
    const { host, port, guid, friendlyName } = this.options;
    const command = await this.within(CONNECT_TIMEOUT_MS, 'the connection', this.connectTo(host, port, this.life.signal));
    this.command = command;
    await this.write(command, encodeInitCommandRequest(guid, friendlyName));
    const first = await this.packet(command, HANDSHAKE_TIMEOUT_MS, 'the handshake');
    this.refuseIfFailed(first);
    if (first.header.type !== PACKET.InitCommandAck) throw this.die(new ProtocolError(`expected Init_Command_Ack, got packet type ${first.header.type}`));
    const ack = this.decode(decodeInitCommandAck, first.payload);

    const events = await this.within(CONNECT_TIMEOUT_MS, 'the event connection', this.connectTo(host, port, this.life.signal));
    this.events = events;
    await this.write(events, encodeInitEventRequest(ack.connection));
    const second = await this.packet(events, HANDSHAKE_TIMEOUT_MS, 'the event handshake');
    this.refuseIfFailed(second);
    if (second.header.type !== PACKET.InitEventAck) throw this.die(new ProtocolError(`expected Init_Event_Ack, got packet type ${second.header.type}`));
    this.eventTask = this.watchEvents(events);
  }

  /** Init_Fail: the camera is busy (another initiator holds it) or refuses us. */
  private refuseIfFailed(answer: { header: Header; payload: Buffer }): void {
    if (answer.header.type !== PACKET.InitFail) return;
    const reason = this.decode(decodeInitFail, answer.payload);
    throw reason === INIT_FAIL_BUSY ? new BusyError() : new InitFailError(reason);
  }

  /**
   * The event connection is read so the camera's events never back up, and answered where it asks (a probe). What an event says is
   * not used. A packet that is not an event or a probe, or one over the cap, ends the session; the camera closing this connection
   * does not (the command connection says whether the camera is still there).
   */
  private async watchEvents(channel: Channel): Promise<void> {
    try {
      for (;;) {
        const { header } = await this.packet(channel, undefined, 'an event'); // NOSONAR S9382: the event connection is read one packet at a time, in order
        if (header.type === PACKET.ProbeRequest) await this.write(channel, encodeProbeResponse()); // NOSONAR S9382: the answer to a probe goes out before the next packet is read
        else if (header.type !== PACKET.Event && header.type !== PACKET.ProbeResponse) {
          throw this.die(new ProtocolError(`unexpected packet type ${header.type} on the event connection`));
        }
      }
    } catch {
      // ended with the session, or the camera closed it
    }
  }

  // ---- transactions ---------------------------------------------------------------------------------------------------------

  /**
   * One transaction: the request on the command connection, then (for `dataset` and `object` modes) the data phase, then the response.
   * `operation` must be on the allow-list, which is checked before anything is encoded, so nothing else ever leaves.
   */
  async send(operation: number, params: readonly number[] = [], mode: Mode = NO_DATA): Promise<Outcome> {
    assertAllowed(operation, this.extra);
    if (!this.alive) throw this.failure ?? new ConnectionClosedError();
    if (this.inFlight) throw new Error('a PTP transaction is already running on this session');
    if (mode.kind === 'object' && mode.signal?.aborted === true) throw new CancelledError();
    this.inFlight = true;
    const transaction = this.opened ? this.nextTransaction++ : 0;
    try {
      return await this.transact(operation, params, mode, transaction);
    } catch (e) {
      // Whatever ended a transaction half way leaves the connection somewhere in the middle of a packet.
      this.die(asError(e));
      throw e;
    } finally {
      this.inFlight = false;
    }
  }

  private async transact(operation: number, params: readonly number[], mode: Mode, transaction: number): Promise<Outcome> {
    const command = this.channel('command');
    let cancelled = false;
    let stopGrace: (() => void) | undefined;
    const outer = mode.kind === 'object' ? mode.signal : undefined;
    const onAbort = (): void => {
      cancelled = true;
      stopGrace ??= this.timers.after(CANCEL_GRACE_MS, () => this.die(new CancelledError()));
      try {
        // The Cancel packet goes on the event connection (an unverified reading of the specification: if a camera wants it elsewhere it
        // ignores it, and the connection is closed on it once the grace has passed).
        this.channel('events')
          .write(encodeCancel(transaction))
          .catch(() => undefined);
      } catch {
        // The Cancel packet cannot even be written: the grace timer closes the connection, and nothing may escape a listener.
      }
    };
    // The listener is in place BEFORE the request leaves, so an abort at any moment from here on sends the Cancel packet.
    outer?.addEventListener('abort', onAbort, { once: true });
    const watch = new Watchdog(this.timers, (error) => this.die(error), mode.kind === 'object');
    watch.start();
    try {
      await this.write(command, encodeOperationRequest(operation, transaction, params, this.extra));
      return await this.readTransaction(command, mode, transaction, () => cancelled, watch);
    } finally {
      outer?.removeEventListener('abort', onAbort);
      stopGrace?.();
      watch.stop();
    }
  }

  private async readTransaction(command: Channel, mode: Mode, transaction: number, isCancelled: () => boolean, watch: Watchdog): Promise<Outcome> {
    const txn: Txn = { mode, transaction, isCancelled, ended: false, received: 0, parts: [], watch };
    for (;;) {
      // No wait of its own here: the transaction's watchdog bounds it, and only progress re-arms that.
      const { header, payload } = await this.packet(command, undefined, 'a packet of the transaction'); // NOSONAR S9382: a transaction's packets are read one at a time, in order
      switch (header.type) {
        case PACKET.ProbeRequest:
          await this.write(command, encodeProbeResponse()); // NOSONAR S9382: the probe is answered before the next packet is read
          break;
        case PACKET.Event:
          break;
        case PACKET.StartData:
          this.startData(txn, payload);
          break;
        case PACKET.Data:
        case PACKET.EndData:
          await this.dataPacket(command, txn, header); // NOSONAR S9382: each data packet is taken in before the next is read
          break;
        case PACKET.OperationResponse:
          return this.finish(txn, payload);
        default:
          throw this.die(new ProtocolError(`unexpected packet type ${header.type} in a transaction`));
      }
    }
  }

  /** Start_Data: only for a transaction that expects data, once, for this transaction, and for a dataset not beyond its cap. */
  private startData(txn: Txn, payload: Buffer): void {
    if (txn.mode.kind === 'none') throw this.die(new ProtocolError('the camera sent data nobody asked for'));
    if (txn.announced !== undefined) throw this.die(new ProtocolError('two Start_Data packets in one transaction'));
    const start = this.decode(decodeStartData, payload);
    if (start.transaction !== txn.transaction) throw this.die(new ProtocolError(`data for transaction ${start.transaction}, not ${txn.transaction}`));
    if (txn.mode.kind === 'dataset' && start.total !== null && start.total > txn.mode.max) {
      throw this.die(new ProtocolError(txn.mode.tooBig ?? `a dataset of ${start.total} bytes, more than the ${txn.mode.max} allowed`));
    }
    const { mode } = txn;
    // An announcement the listing cannot hold is refused before the first byte: the session is closed on it, nothing is written.
    if (mode.kind === 'object' && mode.expected !== undefined && start.total !== null && !agrees(start.total, mode.expected)) {
      throw this.die(new ObjectSizeError(`The camera announced ${start.total} bytes for a file it listed as ${mode.expected}`));
    }
    txn.announced = start.total;
    txn.watch.progress(0);
    txn.watch.dataStarted();
  }

  /** A Data or End_Data packet: its transaction id, whether its payload fits, then the payload in pieces. */
  private async dataPacket(command: Channel, txn: Txn, header: Header): Promise<void> {
    if (txn.announced === undefined) throw this.die(new ProtocolError('data before the start of data'));
    if (txn.ended) throw this.die(new ProtocolError('data after the end of data'));
    const id = this.decode(decodeTransactionId, await this.receive(command, 4, undefined, 'a data packet'));
    if (id !== txn.transaction) throw this.die(new ProtocolError(`data for transaction ${id}, not ${txn.transaction}`));
    const size = header.length - DATA_HEADER_BYTES;
    this.checkRoom(txn.mode, txn.announced, txn.received, size);
    txn.received = await this.drain(command, txn, size);
    txn.ended = header.type === PACKET.EndData;
  }

  /** The response that ends the transaction: for this transaction, and only after the end of the data it announced. */
  private finish(txn: Txn, payload: Buffer): Outcome {
    const response = this.decode(decodeOperationResponse, payload);
    if (response.transaction !== txn.transaction) throw this.die(new ProtocolError(`response for transaction ${response.transaction}, not ${txn.transaction}`));
    // A camera that was told to cancel may end its data phase with the response that says so; any other response ends it only after the data.
    const cancelAnswer = txn.isCancelled() && response.code === RC.TransactionCancelled;
    if (txn.announced !== undefined && !txn.ended && !cancelAnswer) throw this.die(new ProtocolError('a response before the end of the data'));
    if (txn.mode.kind === 'dataset' && typeof txn.announced === 'number' && txn.received !== txn.announced) {
      throw this.die(new ProtocolError(`a dataset of ${txn.received} bytes after announcing ${txn.announced}`));
    }
    return {
      code: response.code,
      params: response.params,
      ...(txn.mode.kind === 'dataset' && txn.announced !== undefined ? { data: Buffer.concat(txn.parts) } : {}),
      received: txn.received,
      ...(txn.announced === undefined ? {} : { announced: txn.announced }),
      cancelled: txn.isCancelled(),
    };
  }

  /** Whether `size` more bytes fit: under what the camera announced, under the dataset's cap, under the object bound, and under the listing's size when nothing was announced. */
  private checkRoom(mode: Mode, announced: number | null, received: number, size: number): void {
    const total = received + size;
    if (announced !== null && total > announced) throw this.die(new ProtocolError(`more data than the ${announced} bytes announced`));
    if (mode.kind === 'dataset' && total > mode.max) throw this.die(new ProtocolError(mode.tooBig ?? `a dataset over ${mode.max} bytes`));
    if (mode.kind === 'object') {
      if (total > MAX_OBJECT_BYTES) throw this.die(new ProtocolError('an object beyond any size'));
      if (announced === null && mode.expected !== undefined && total > mode.expected) throw this.die(new ProtocolError(`more data than the ${mode.expected} bytes listed`));
    }
  }

  /** Reads `size` payload bytes in pieces: into the dataset, or on to the sink (and nowhere once a cancel is pending). Each piece is progress. */
  private async drain(command: Channel, txn: Txn, size: number): Promise<number> {
    const { mode } = txn;
    let left = size;
    let total = txn.received;
    while (left > 0) {
      const chunk = await this.receiveSome(command, Math.min(left, READ_CHUNK_BYTES), undefined, 'object data'); // NOSONAR S9382: the object's bytes arrive in order, one read after the last
      left -= chunk.length;
      total += chunk.length;
      txn.watch.progress(chunk.length);
      if (mode.kind === 'dataset') txn.parts.push(chunk);
      else if (mode.kind === 'object' && !txn.isCancelled()) {
        const sink = mode.sink;
        const writing = (async (): Promise<void> => {
          try {
            await sink.write(chunk);
          } catch (e) {
            throw new SinkError(e);
          }
        })();
        // Time in OUR sink is not the camera's: its clocks stand still meanwhile. A sink that never returns is ended by the session ending (the cancel).
        txn.watch.hold();
        try {
          await this.untilEnded(writing); // NOSONAR S9382: the next chunk is read once this one is written
        } finally {
          txn.watch.release();
        }
      }
    }
    return total;
  }

  // ---- the operations ---------------------------------------------------------------------------------------------------------

  private ok(outcome: Outcome, operation: number): Outcome {
    if (outcome.code !== RC.OK) throw new PtpResponseError(OPERATION_NAMES.get(operation) ?? hex(operation), outcome.code);
    return outcome;
  }

  private async dataset(operation: number, params: readonly number[], max: number, tooBig?: string): Promise<Buffer> {
    const outcome = this.ok(await this.send(operation, params, { kind: 'dataset', max, tooBig }), operation);
    if (outcome.data === undefined) throw this.die(new ProtocolError(`the camera answered ${OPERATION_NAMES.get(operation) ?? hex(operation)} with no data`));
    return outcome.data;
  }

  async getDeviceInfo(): Promise<DeviceInfo> {
    return this.decode(decodeDeviceInfo, await this.dataset(OP.GetDeviceInfo, [], MAX_DEVICE_INFO_BYTES));
  }

  private async openSession(): Promise<void> {
    const outcome = await this.send(OP.OpenSession, [SESSION_ID]);
    // A camera another program holds, or one that already has a session open for someone else, is busy.
    if (outcome.code === RC.DeviceBusy || outcome.code === RC.SessionAlreadyOpen) throw new BusyError();
    this.ok(outcome, OP.OpenSession);
    this.opened = true;
    this.nextTransaction = 1;
  }

  async storageIds(): Promise<number[]> {
    return this.decode(decodeStorageIds, await this.dataset(OP.GetStorageIDs, [], MAX_STORE_LIST_BYTES));
  }

  async storageInfo(storageId: number): Promise<StorageInfo> {
    return this.decode(decodeStorageInfo, await this.dataset(OP.GetStorageInfo, [storageId], MAX_STORE_INFO_BYTES));
  }

  /**
   * Object handles on a store, as PTP's parameter table for GetObjectHandles gives them: StorageID (a store; all-ones would be every store),
   * ObjectFormatCode 0 (every format), and the association: `0` (the default) every object of the store whatever its parent, all-ones only the
   * objects at the root, a folder's handle only that folder's children. Cameras differ in which of these they honour, so a caller rebuilds the
   * tree from each object's ParentObject and walks a folder by its handle when the answer for 0 came back short.
   */
  async objectHandles(storageId: number, parent = 0): Promise<number[]> {
    const data = await this.dataset(OP.GetObjectHandles, [storageId, 0, parent], MAX_HANDLE_LIST_BYTES, TOO_MANY_HANDLES);
    return this.decode((bytes) => {
      try {
        return decodeHandles(bytes);
      } catch (e) {
        // A count above the cap is the same condition as an answer above it, and says so.
        throw e instanceof ProtocolError && e.message.includes('claims') ? new ProtocolError(TOO_MANY_HANDLES, { cause: e }) : e;
      }
    }, data);
  }

  async objectInfo(handle: number): Promise<ObjectInfo> {
    return this.decode(decodeObjectInfo, await this.dataset(OP.GetObjectInfo, [handle], MAX_OBJECT_INFO_BYTES));
  }

  /** The 64-bit ObjectSize property, or undefined when this camera does not offer it (the operation, or the property for this object). */
  async objectSize(handle: number): Promise<number | undefined> {
    if (!this.deviceInfo.operations.has(OP.GetObjectPropValue)) return undefined;
    const outcome = await this.send(OP.GetObjectPropValue, [handle, OBJECT_SIZE_PROPERTY], { kind: 'dataset', max: OBJECT_SIZE_BYTES });
    if (outcome.code !== RC.OK) return undefined;
    if (outcome.data === undefined) throw this.die(new ProtocolError('the camera answered GetObjectPropValue with no data'));
    // A value of any other width (some cameras give the size as four bytes) is no ObjectSize for this object; its size comes from ObjectInfo.
    if (outcome.data.length !== OBJECT_SIZE_BYTES) return undefined;
    return this.decode(decodeObjectSize, outcome.data);
  }

  /**
   * One whole object, streamed to `sink` in a single GetObject (no partial reads: their offsets are 32 bits). The size it is checked
   * against is what the camera announced in its Start_Data (a number, or "not known"), and the listing's `expected` size when it is
   * known: an object that is short of either, or whose two sizes disagree, throws `ObjectSizeError` with the session still in sync.
   * A cancel (`signal`) sends the Cancel packet and throws `CancelledError`; the connection is closed on a camera that does not end the
   * transaction within `CANCEL_GRACE_MS`.
   */
  async getObject(handle: number, sink: ByteSink, options: { expected?: number; signal?: AbortSignal } = {}): Promise<{ received: number }> {
    const outcome = await this.send(OP.GetObject, [handle], { kind: 'object', sink, expected: options.expected, signal: options.signal });
    if (outcome.cancelled) throw new CancelledError();
    this.ok(outcome, OP.GetObject);
    if (outcome.announced === undefined) throw new ObjectSizeError('The camera sent no data for this file');
    const { announced, received } = outcome;
    if (announced !== null && received !== announced) throw new ObjectSizeError(`The camera sent ${received} bytes of the ${announced} it announced`);
    if (options.expected !== undefined && !agrees(announced ?? received, options.expected)) {
      throw new ObjectSizeError(`The camera sent ${announced ?? received} bytes for a file it listed as ${options.expected}`);
    }
    return { received };
  }

  /** CloseSession, then both connections closed; never throws. The session is not usable after. */
  async close(): Promise<void> {
    try {
      if (this.alive && this.opened && !this.inFlight) {
        await this.within(CLOSE_TIMEOUT_MS, 'closing the session', this.send(OP.CloseSession));
      }
    } catch {
      // the camera is let go either way
    } finally {
      this.die(new ConnectionClosedError('The session was closed'));
      this.command?.close();
      this.events?.close();
      await this.eventTask;
    }
  }
}

/**
 * Whether a received size and the listed size are the same: equal, or the listed one is the low 32 bits of the received one (a camera that
 * lists a clip of 4 GiB and more with the size truncated; the bytes received are what the camera announced, so nothing is missing).
 */
export function agrees(received: number, listed: number): boolean {
  return received === listed || (received > 0xffffffff && received % 2 ** 32 === listed);
}

/** A fresh initiator GUID. */
export const newGuid = (): Buffer => randomBytes(16);
