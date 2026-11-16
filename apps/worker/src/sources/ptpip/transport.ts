import { mkdir, open, rm, utimes } from 'node:fs/promises';
import path from 'node:path';
import { BusyError } from '@aim/core/plugins';
import type { Materialized } from '@aim/core/plugins';
import { renameRetry } from '../../fsutil.ts';
import { NETWORK_MODEL, ptpVolumeId } from '../camera/core.ts';
import { UnreachableError, cameraLocalPath, copyTimeOf } from '../camera/transport.ts';
import type { CameraFile, CameraIdentity, CameraListing, CameraPort, CameraTransport } from '../camera/transport.ts';
import { parseSummaryLabel, parseSummaryModel } from '../gphoto2-parse.ts';
import { DEFAULT_PORT, FORMAT_ASSOCIATION, OBJECT_SIZE_UNKNOWN_32, RC, parsePtpDate } from './packets.ts';
import type { DeviceInfo, ObjectInfo } from './packets.ts';
import { CancelledError, ConnectionClosedError, PtpIpSession, PtpIpTimeoutError, PtpResponseError, newGuid, realTimers } from './session.ts';
import type { ByteSink, Connect, MakerSteps, Timers } from './session.ts';

/*
 * The PTP/IP transport of the camera core (design §8.2, Task 202): `CameraTransport` over `PtpIpSession`. It decides nothing the core
 * decides (when to ask, back-off, batching, path safety, ids); it reports what the camera said and throws what went wrong.
 *
 * READ-ONLY: the session can send nine operations and no data phase (packets.ts, session.ts); files are written only below the `workDir`
 * the core gives, at `cameraLocalPath` (the core has judged the path), as `<name>.part` renamed through `renameRetry` once whole.
 *
 * RESULTS ARE THE CALLER'S OWN OBJECTS: `fetch` yields `{ file }` with the very object it was given (the core matches by identity).
 *
 * Each call (`identify`, `list`, each `fetch` batch) opens its own session and closes it: nothing is held between calls, so the camera is
 * free whenever no call is running and `release` has nothing to do. The cost is a handshake per call; the benefit is that a camera that
 * dropped the connection between a listing and a copy needs no repair.
 */

/** The whole of a listing: a camera of tens of thousands of files is walked two operations per object, and one that never ends is stopped. */
export const LISTING_TIMEOUT_MS = 30 * 60_000;
/** Objects (files and folders) read from one camera in one listing. */
export const MAX_OBJECTS = 200_000;
/** Folders nested deeper than this (or in a loop) end the listing with an error. */
export const MAX_FOLDER_DEPTH = 64;
/** Sessions `fetch` opens beyond its first when a connection dies in the middle of a batch. */
export const MAX_RECONNECTS = 3;
/** The size a listing gives a file whose size the camera does not say (ObjectInfo's all-ones, and no ObjectSize). */
export const SIZE_UNKNOWN = OBJECT_SIZE_UNKNOWN_32;

const NETWORK_PORT_PREFIX = 'ptpip:';
/** The friendly name AIM gives a camera (shown on a camera that lists its connections). */
const FRIENDLY_NAME = 'AIM';

// ---- where bytes land -------------------------------------------------------------------------------------------------------

/**
 * One file being written; `commit` makes it the file, `abort` leaves nothing behind. `commit` asks `keep()` immediately before it puts the file in
 * place: false (the job was cancelled) removes the copy instead and answers false, so nothing is renamed after an abort was signalled.
 */
export const STAGING_SUFFIX = '.part';

export interface LocalCopy extends ByteSink {
  commit(mtimeMs: number, keep: () => boolean): Promise<boolean>;
  abort(): Promise<void>;
}

/** Where a copy is written; tests inject one that counts instead of writing (the over-4-GiB proof). */
export interface LocalStore {
  begin(target: string): Promise<LocalCopy>;
}

/** The real store: `<target>.part`, renamed to `target` through `renameRetry` when whole, its time set to the camera's when known. */
export const fileStore: LocalStore = {
  async begin(target) {
    await mkdir(path.dirname(target), { recursive: true });
    const part = `${target}${STAGING_SUFFIX}`;
    const handle = await open(part, 'w');
    return {
      async write(chunk) {
        let at = 0;
        while (at < chunk.length) {
          const { bytesWritten } = await handle.write(chunk, at, chunk.length - at); // NOSONAR S9382: a partial write goes on from where it stopped
          at += bytesWritten;
        }
      },
      async commit(mtimeMs, keep) {
        await handle.close();
        if (mtimeMs > 0) await utimes(part, mtimeMs / 1000, mtimeMs / 1000);
        if (!keep()) {
          await rm(part, { force: true });
          return false;
        }
        // The abort is asked again before every attempt, so a rename that was refused once (EPERM) is not retried after the cancel.
        if (!(await renameRetry(part, target, { keep }))) {
          await rm(part, { force: true });
          return false;
        }
        return true;
      },
      async abort() {
        await handle.close().catch(() => undefined);
        await rm(part, { force: true });
      },
    };
  },
};

// ---- the initiator GUID -----------------------------------------------------------------------------------------------------

/**
 * Where the initiator GUID AIM presents to a camera is remembered (`volumes.source_state` of the camera's card in the worker; memory
 * in tests). The GUID names AIM to the camera, which a camera that pairs remembers: it must not change between connections.
 * It is not a secret (it crosses the network in the clear), and two AIM installs that present the same GUID to one camera look like one
 * initiator to it: the camera may refuse the second while the first is connected (busy), nothing else happens.
 */
export interface GuidStore {
  /** The GUID (32 hex digits) remembered for the camera on `portKey`, if any. */
  lookup(portKey: string): string | undefined;
  /** Remembers it with the card `volumeId`; false when that card has no row yet (the transport tries again at its next connection). */
  save(volumeId: string, portKey: string, guid: string): boolean;
}

/** A store that remembers nothing beyond the process (tests, and an install with no database). */
export function memoryGuids(): GuidStore {
  const byPort = new Map<string, string>();
  return {
    lookup: (portKey) => byPort.get(portKey),
    save: (_volumeId, portKey, guid) => {
      byPort.set(portKey, guid);
      return true;
    },
  };
}

// ---- addresses --------------------------------------------------------------------------------------------------------------

/** `host[:port]` or `[ipv6][:port]` into the host to connect to and the TCP port (15740 unless given). */
export function parseAddress(address: string): { host: string; port: number } {
  const text = address.trim();
  let host = text;
  let rest = '';
  if (text.startsWith('[')) {
    const close = text.indexOf(']');
    host = text.slice(1, close);
    rest = text.slice(close + 1);
  } else {
    const colon = text.lastIndexOf(':');
    if (colon > 0 && text.indexOf(':') === colon) {
      host = text.slice(0, colon);
      rest = text.slice(colon);
    }
  }
  const port = rest === '' ? DEFAULT_PORT : Number(rest.slice(1));
  return { host, port };
}

/** The port key of a configured address: `ptpip:<host>:<port>` with the default port spelled out and the host in lower case. */
export function portKeyOf(address: string): string {
  const { host, port } = parseAddress(address);
  const name = host.toLowerCase();
  const shown = name.includes(':') ? `[${name}]` : name;
  return `${NETWORK_PORT_PREFIX}${shown}:${port}`;
}

// ---- what a camera says -----------------------------------------------------------------------------------------------------

/** A control character (the C0 set and DEL). */
const isControl = (ch: string): boolean => (ch.codePointAt(0) ?? 0) < 0x20 || ch.codePointAt(0) === 0x7f;
/** The characters a file name cannot hold, besides the control ones. */
const NAME_FORBIDDEN = new Set(['/', '\\', ':', '*', '?', '"', '<', '>', '|']);
const MAX_SERIAL_CHARS = 64;

/** `text` with each run of characters for which `bad` is true replaced by one `replacement`. */
function replaceRuns(text: string, bad: (ch: string) => boolean, replacement: string): string {
  let out = '';
  let inRun = false;
  for (const ch of text) {
    if (bad(ch)) {
      if (!inRun) out += replacement;
      inRun = true;
    } else {
      out += ch;
      inRun = false;
    }
  }
  return out;
}

/** The serial number as the card's id carries it: trimmed, made safe, cut; undefined when nothing is left. */
export function serialOf(raw: string): string | undefined {
  const serial = replaceRuns(raw.trim(), (ch) => isControl(ch) || NAME_FORBIDDEN.has(ch), '_').slice(0, MAX_SERIAL_CHARS).trim();
  return serial === '' ? undefined : serial;
}

/** What the core wants to know of a camera, named as the gphoto2 transport names it (`Sony ZV-E10`), so a card keeps its name across transports. */
export function identityOf(info: DeviceInfo): CameraIdentity {
  const plain = (s: string): string => replaceRuns(s, isControl, ' ');
  const summary = `Manufacturer: ${plain(info.manufacturer)}\nModel: ${plain(info.model)}`;
  return { serial: serialOf(info.serialNumber), model: parseSummaryModel(summary), label: parseSummaryLabel(summary), vendor: info.manufacturer.trim() || undefined };
}

/** `store_00010001`: the store as a folder name, as gphoto2 names it (the local copy keeps the store, R163). */
const storeFolder = (storageId: number): string => `store_${storageId.toString(16).padStart(8, '0')}`;

const isRoot = (handle: number): boolean => handle === 0 || handle === 0xffffffff;

interface Entry {
  handle: number;
  info: ObjectInfo;
  size: number;
}

/**
 * Every object's folder path from the parent handles, store dropped. A folder that loops, or nests deeper than `MAX_FOLDER_DEPTH`, throws:
 * the listing ends with an error (never a hang or a stack overflow, the walk is a loop). A parent the listing does not hold gives
 * undefined (that file is then unreadable, not lost).
 */
function folderPath(entry: Entry, byHandle: ReadonlyMap<number, Entry>): string[] | undefined {
  const names: string[] = [];
  const seen = new Set<number>([entry.handle]);
  let parent = entry.info.parent;
  while (!isRoot(parent)) {
    if (seen.has(parent)) throw new Error('The camera lists a folder inside itself');
    if (names.length >= MAX_FOLDER_DEPTH) throw new Error(`The camera nests its folders more than ${MAX_FOLDER_DEPTH} deep`);
    seen.add(parent);
    const up = byHandle.get(parent);
    if (up?.info.format !== FORMAT_ASSOCIATION) return undefined;
    names.unshift(up.info.filename);
    parent = up.info.parent;
  }
  return names;
}

/** A file's time: ModificationDate, else CaptureDate, as if UTC; 0 (no time) when neither is a date, which can only make a dedupe miss, never a false match. */
const mtimeOf = (info: ObjectInfo): number => parsePtpDate(info.modificationDate) ?? parsePtpDate(info.captureDate) ?? 0;

/** What went wrong, as the core wants it: busy is `BusyError`, a camera that cannot be reached `UnreachableError`, the rest plain. */
function failureOf(e: unknown, unreachable: boolean): Error {
  if (e instanceof BusyError) return e;
  if (e instanceof PtpResponseError && (e.code === RC.DeviceBusy || e.code === RC.SessionAlreadyOpen)) return new BusyError();
  const error = e instanceof Error ? e : new Error(String(e));
  // A system error carries its code as text (ECONNREFUSED); a PtpResponseError's code is a number, the camera's own answer, and is not one.
  const down = e instanceof PtpIpTimeoutError || e instanceof ConnectionClosedError || typeof (e as { code?: unknown } | null)?.code === 'string';
  return unreachable || down ? new UnreachableError(error.message, { cause: e }) : error;
}

export interface PtpIpTransportDeps {
  /** The configured addresses (`host` or `host:port`), already parsed. */
  cameras: readonly string[];
  guids?: GuidStore;
  connect?: Connect;
  timers?: Timers;
  store?: LocalStore;
  /** The maker modules (Task 203) a session may pick one of after DeviceInfo; none exists yet. */
  makers?: readonly MakerSteps[];
  /** The zone the worker renders dates in (its `TZ`); default this process's own. A copy's time is the camera's wall clock in this zone (`copyTimeOf`). */
  tz?: string;
  /** Where the one DeviceInfo line of each identify goes (what a first hardware check needs to read); default nowhere. */
  log?: (line: string) => void;
}

export class PtpIpTransport implements CameraTransport {
  private readonly cameras: readonly string[];
  private readonly guids: GuidStore;
  private readonly connect: Connect | undefined;
  private readonly timers: Timers;
  private readonly store: LocalStore;
  private readonly makers: readonly MakerSteps[];
  private readonly tz: string | undefined;
  private readonly log: (line: string) => void;
  /** The last DeviceInfo line said for each port, so an unchanged camera is said once. */
  private readonly infoSaid = new Map<string, string>();
  /** The GUID presented on each port, once chosen. */
  private readonly guidOf = new Map<string, string>();
  /** The ports whose GUID is saved with their card. */
  private readonly saved = new Set<string>();

  constructor(deps: PtpIpTransportDeps) {
    this.cameras = deps.cameras;
    this.guids = deps.guids ?? memoryGuids();
    this.connect = deps.connect;
    this.timers = deps.timers ?? realTimers;
    this.store = deps.store ?? fileStore;
    this.makers = deps.makers ?? [];
    this.tz = deps.tz;
    this.log = deps.log ?? (() => undefined);
  }

  /** The camera behind a card's `port` key. */
  portOf(key: string): CameraPort {
    return { key, network: true, address: key.slice(NETWORK_PORT_PREFIX.length) };
  }

  detect(): Promise<CameraPort[]> {
    const keys = [...new Set(this.cameras.map((address) => portKeyOf(address)))];
    return Promise.resolve(keys.map((key) => this.portOf(key)));
  }

  /** The GUID for `key`: the one in use, else the one remembered, else a fresh one. */
  private guidFor(key: string): Buffer {
    // A card that was deleted after its GUID was saved with it: the camera meets AIM as a stranger again, from this connection on (M1).
    if (this.saved.has(key) && this.rowGone(key)) {
      this.saved.delete(key);
      this.guidOf.delete(key);
    }
    let hex = this.guidOf.get(key) ?? this.guids.lookup(key);
    if (hex === undefined || !/^[\da-f]{32}$/.test(hex)) hex = newGuid().toString('hex');
    this.guidOf.set(key, hex);
    return Buffer.from(hex, 'hex');
  }

  /**
   * Whether the store has no row for `key` any more. A store that throws (busy, locked) is no answer: it is said in the log and the row is taken
   * to be there, so the connection goes on with the GUID in use, as `remember` does for a `save` that throws once the GUID was saved.
   */
  private rowGone(key: string): boolean {
    try {
      return this.guids.lookup(key) === undefined;
    } catch (e) {
      this.log(`ptpip: ${key.slice(NETWORK_PORT_PREFIX.length)}: the store could not be asked for the GUID (${e instanceof Error ? e.message : String(e)}); this connection goes on with the one in use`);
      return false;
    }
  }

  /**
   * Keeps the GUID with the camera's card once the camera has told us which card it is. The store is asked on every connection (it answers at
   * once when the row already holds this GUID), so a card that was deleted and is listed again gets the GUID saved with its new row. A deleted
   * card whose GUID was saved is seen before the next connection (`guidFor`), which then presents a new one; a connection already open when the
   * card is deleted is the last to present the old one (M1). A store that throws is the connection's failure only while the GUID has never been
   * saved (the session is closed by the caller, M2): once it has been, a store that is busy or full for a moment is said in the log and the
   * connection, which already works, goes on (the next one offers the GUID again).
   */
  private remember(port: CameraPort, info: DeviceInfo): void {
    const identity = identityOf(info);
    const id = ptpVolumeId(identity.model ?? NETWORK_MODEL, port.key, identity.serial ?? null);
    const hex = this.guidOf.get(port.key);
    if (hex === undefined) return;
    let kept: boolean;
    try {
      kept = this.guids.save(id, port.key, hex);
    } catch (e) {
      if (!this.saved.has(port.key)) throw e;
      this.log(`ptpip: ${port.address ?? port.key}: the GUID could not be offered to the store (${e instanceof Error ? e.message : String(e)}); this connection goes on`);
      return;
    }
    if (kept) this.saved.add(port.key);
    else if (this.saved.delete(port.key)) this.guidOf.delete(port.key);
  }

  private async openSession(port: CameraPort, signal?: AbortSignal): Promise<PtpIpSession> {
    const { host, port: tcp } = parseAddress(port.address ?? port.key.slice(NETWORK_PORT_PREFIX.length));
    const session = await PtpIpSession.open({ host, port: tcp, guid: this.guidFor(port.key), friendlyName: FRIENDLY_NAME, connect: this.connect, timers: this.timers, signal, makers: this.makers });
    try {
      this.remember(port, session.deviceInfo);
    } catch (e) {
      // A store that throws (the database busy, a full disk) must not leave the camera held by a session nobody will close (M2).
      await session.close().catch(() => undefined);
      throw e;
    }
    return session;
  }

  /** One line per camera and change (not per identify): who the camera says it is and which vendor extension it speaks (no serial number). Its own words, quoted. */
  private logDeviceInfo(port: CameraPort, info: DeviceInfo): void {
    const extension = `0x${info.vendorExtensionId.toString(16).padStart(8, '0')}`;
    const line = `ptpip: ${port.address ?? port.key} says its maker is ${JSON.stringify(info.manufacturer)} and its model ${JSON.stringify(info.model)}, with vendor extension ${extension} ${JSON.stringify(info.vendorExtensionDesc)}`;
    // Said when it is new or changed for this camera, not at every idle re-probe.
    if (this.infoSaid.get(port.key) === line) return;
    this.infoSaid.set(port.key, line);
    this.log(line);
  }

  async identify(port: CameraPort, timeoutMs: number): Promise<CameraIdentity> {
    const deadline = new AbortController();
    const stop = this.timers.after(timeoutMs, () => deadline.abort(new PtpIpTimeoutError('identifying the camera')));
    let session: PtpIpSession | undefined;
    try {
      session = await this.openSession(port, deadline.signal);
      this.logDeviceInfo(port, session.deviceInfo);
      return identityOf(session.deviceInfo);
    } catch (e) {
      throw failureOf(e, true);
    } finally {
      stop();
      await session?.close();
    }
  }

  /**
   * The camera's files. `signal` is the job's cancel: it ends the listing at once, wherever it is (connecting, the handshake, between two requests or
   * waiting for one), closes the session and lists nothing. The listing's session is the signal's own, since nothing is copied through it.
   */
  async list(port: CameraPort, signal?: AbortSignal): Promise<CameraListing> {
    const deadline = new AbortController();
    const cancel = (): void => deadline.abort(new CancelledError());
    if (signal?.aborted === true) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    const stop = this.timers.after(LISTING_TIMEOUT_MS, () => deadline.abort(new PtpIpTimeoutError('listing the camera')));
    let session: PtpIpSession | undefined;
    try {
      session = await this.openSession(port, deadline.signal);
      await session.beforeList();
      return await this.listing(session);
    } catch (e) {
      throw failureOf(e, false);
    } finally {
      stop();
      signal?.removeEventListener('abort', cancel);
      await session?.close();
    }
  }

  /** Every store's objects, read two operations each; files become `CameraFile`s, folders are named in `folders`. */
  private async listing(session: PtpIpSession): Promise<CameraListing> {
    const files: CameraFile[] = [];
    const folders = new Set<string>();
    const budget = { objects: 0 };
    for (const storageId of await session.storageIds()) {
      const entries = await this.readStore(session, storageId, budget); // NOSONAR S9382: one transaction at a time on a session
      for (const entry of entries?.values() ?? []) {
        const names = folderPath(entry, entries as Map<number, Entry>);
        if (entry.info.format !== FORMAT_ASSOCIATION) files.push(this.fileOf(storageId, entry, names));
        else if (names !== undefined) folders.add([...names, entry.info.filename].join('/'));
      }
    }
    return { files, folders: [...folders] };
  }

  /**
   * Every object of one store with its info and size; undefined for a store that is not there (a card taken out). The first question asks for
   * every object (association 0); a camera may answer that with the root only, or leave a folder's children out, so the tree is then completed
   * by asking for the children of a folder by its handle (`completeTree`). Any refusal after the store was found is the listing's: it fails,
   * and never comes back short as though it were the whole card.
   */
  private async readStore(session: PtpIpSession, storageId: number, budget: { objects: number }): Promise<Map<number, Entry> | undefined> {
    const entries = new Map<number, Entry>();
    try {
      await session.storageInfo(storageId);
      await this.addObjects(session, await session.objectHandles(storageId), entries, budget);
    } catch (e) {
      if (e instanceof PtpResponseError && e.code === RC.StoreNotAvailable) return undefined;
      throw e;
    }
    await this.completeTree(session, storageId, entries, budget);
    return entries;
  }

  private async sizeOf(session: PtpIpSession, handle: number, info: ObjectInfo): Promise<number> {
    if (info.size32 !== SIZE_UNKNOWN) return info.size32;
    return (await session.objectSize(handle)) ?? info.size32;
  }

  /** The handles not yet known, read (info and size) and added; the new entries are returned. */
  private async addObjects(session: PtpIpSession, handles: readonly number[], entries: Map<number, Entry>, budget: { objects: number }): Promise<Entry[]> {
    const added: Entry[] = [];
    for (const handle of handles) {
      if (entries.has(handle)) continue;
      if (++budget.objects > MAX_OBJECTS) throw new Error(`The camera lists more than ${MAX_OBJECTS} files and folders`);
      const info = await session.objectInfo(handle); // NOSONAR S9382: one transaction at a time on a session
      // The 64-bit size is asked for only when ObjectInfo's 32 bits say "4 GiB or more" (all ones): that halves the requests of a listing (M7).
      const size = info.format === FORMAT_ASSOCIATION ? 0 : await this.sizeOf(session, handle, info); // NOSONAR S9382: one transaction at a time on a session
      const entry: Entry = { handle, info, size };
      entries.set(handle, entry);
      added.push(entry);
    }
    return added;
  }

  /**
   * Makes the listing the whole card. When the answer held only objects at the root (and a folder among them), every folder is walked; otherwise
   * a folder that no listed object names as its parent and that the camera reports as not empty (a size in its ObjectInfo) is. A walk asks for a
   * folder's children by its handle, level by level, each new folder in turn, to the same caps (objects, depth) as the listing itself.
   */
  private async completeTree(session: PtpIpSession, storageId: number, entries: Map<number, Entry>, budget: { objects: number }): Promise<void> {
    const listed = [...entries.values()];
    const folders = listed.filter((e) => e.info.format === FORMAT_ASSOCIATION);
    const parents = new Set(listed.map((e) => e.info.parent));
    const rootOnly = folders.length > 0 && listed.every((e) => isRoot(e.info.parent));
    let level = (rootOnly ? folders : folders.filter((f) => !parents.has(f.handle) && f.info.size32 > 0)).map((f) => f.handle);
    let depth = 0;
    while (level.length > 0) {
      depth++;
      if (depth > MAX_FOLDER_DEPTH) throw new Error(`The camera nests its folders more than ${MAX_FOLDER_DEPTH} deep`);
      const next: number[] = [];
      for (const folder of level) {
        const added = await this.addObjects(session, await session.objectHandles(storageId, folder), entries, budget); // NOSONAR S9382: one transaction at a time on a session
        for (const entry of added) if (entry.info.format === FORMAT_ASSOCIATION) next.push(entry.handle);
      }
      level = next;
    }
  }

  private fileOf(storageId: number, entry: Entry, names: string[] | undefined): CameraFile {
    const { info } = entry;
    const parents = names ?? [];
    const file: CameraFile = {
      relpath: [...parents, info.filename].join('/'),
      size: entry.size,
      mtime: mtimeOf(info),
      handle: String(entry.handle),
      folder: `/${[storeFolder(storageId), ...parents].join('/')}`,
      name: info.filename,
    };
    // A file whose folder the listing does not hold is unreadable, not lost. Two names that are one file on disk, and a name that would be a
    // staging copy's, are refused by the core (`stagingSuffix`), which knows the platform the copy lands on.
    if (names === undefined) return { ...file, readError: 'The folder of this file is not in the camera’s listing' };
    return file;
  }

  async *fetch(port: CameraPort, files: CameraFile[], workDir: string, signal?: AbortSignal): AsyncIterable<Materialized> {
    const link = new SessionLink(() => this.openForJob(port, signal));
    // A function, so that each look at the signal is a fresh one (it can change at any await).
    const aborted = (): boolean => signal?.aborted === true;
    try {
      for (const [index, file] of files.entries()) {
        if (aborted()) {
          yield* cancelled(files.slice(index));
          return;
        }
        let session: PtpIpSession;
        try {
          session = await link.current(); // NOSONAR S9382: one file after another on the one session
        } catch (e) {
          // A cancel while connecting, in the handshake or while the session opens ends the call as a cancel; anything else is the camera's.
          if (!aborted()) throw failureOf(e, false);
          yield* cancelled(files.slice(index));
          return;
        }
        try {
          yield await this.copy(session, file, workDir, signal); // NOSONAR S9382: one file at a time, in the order asked
        } catch (e) {
          if (!(e instanceof CancelledError)) throw e;
          yield* cancelled(files.slice(index));
          return;
        }
      }
    } finally {
      await link.close();
    }
  }

  /**
   * A session for a job: a cancel while it is being opened (connecting, the handshake, DeviceInfo, OpenSession) ends the open at once. The job's
   * signal is NOT the session's: once the session is open a cancel goes the graceful way (the Cancel packet, then the connection closed).
   */
  private async openForJob(port: CameraPort, job: AbortSignal | undefined): Promise<PtpIpSession> {
    if (job?.aborted === true) throw new CancelledError();
    const opening = new AbortController();
    const onAbort = (): void => opening.abort(new CancelledError());
    job?.addEventListener('abort', onAbort, { once: true });
    try {
      return await this.openSession(port, opening.signal);
    } finally {
      job?.removeEventListener('abort', onAbort);
    }
  }

  /** One file: streamed to its `.part`, checked, renamed. A failure of this file is its own error and leaves no `.part`; a cancel throws. */
  private async copy(session: PtpIpSession, file: CameraFile, workDir: string, signal?: AbortSignal): Promise<Materialized> {
    const handle = Number(file.handle);
    if (!/^\d{1,10}$/.test(file.handle) || handle > 0xffffffff) return { file, error: 'Download failed: the file has no handle on the camera' };
    let copy: LocalCopy;
    try {
      copy = await this.store.begin(cameraLocalPath(workDir, file));
    } catch (e) {
      return { file, error: `Download failed: ${e instanceof Error ? e.message : String(e)}` };
    }
    try {
      await session.getObject(handle, copy, { expected: file.size === SIZE_UNKNOWN ? undefined : file.size, signal });
      // Nothing is put in place once the abort was signalled: the store asks again at the moment of the rename.
      if (signal?.aborted === true || !(await copy.commit(copyTimeOf(file.mtime, this.tz), () => signal?.aborted !== true))) throw new CancelledError();
      return { file, path: cameraLocalPath(workDir, file) };
    } catch (e) {
      await copy.abort().catch(() => undefined);
      if (e instanceof CancelledError) throw e;
      if (e instanceof PtpResponseError && (e.code === RC.DeviceBusy || e.code === RC.SessionAlreadyOpen)) throw new BusyError();
      return { file, error: `Download failed: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  release(): Promise<void> {
    // No session outlives its call, so there is nothing to let go.
    return Promise.resolve();
  }
}

/**
 * The session a batch copies through: opened for the first file, and replaced when a connection died in the middle of a file, a few times
 * (`MAX_RECONNECTS`); a camera that cannot be reached ends the call, and one that keeps dropping is said to.
 */
class SessionLink {
  private session: PtpIpSession | undefined;
  private reconnects = 0;
  private readonly open: () => Promise<PtpIpSession>;

  constructor(openSession: () => Promise<PtpIpSession>) {
    this.open = openSession;
  }

  async current(): Promise<PtpIpSession> {
    if (this.session?.alive === true) return this.session;
    if (this.session !== undefined && ++this.reconnects > MAX_RECONNECTS) throw new Error('The camera keeps dropping the connection');
    this.session = await this.open();
    return this.session;
  }

  async close(): Promise<void> {
    await this.session?.close();
  }
}

/** The files a cancel left uncopied, each as the caller's own object. */
function* cancelled(files: CameraFile[]): Generator<Materialized> {
  for (const file of files) yield { file, error: 'Download failed: Cancelled' };
}
