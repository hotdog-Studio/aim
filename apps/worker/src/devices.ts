import { eq, inArray } from 'drizzle-orm';
import { volumes } from '@aim/core/db';
import type { Db, VolumeRow } from '@aim/core/db';
import { parseRevision, revisionOf } from '@aim/core/drop';
import type { DropState } from '@aim/core/drop';
import type { DeviceState, DeviceView, JobStatus } from '@aim/core/events';
import type { NotifyEvent } from '@aim/core/notifications';
import { BusyError, CAMERA_BUSY_MESSAGE } from '@aim/core/plugins';
import type { DeviceInfo, Source, SourceSession } from '@aim/core/plugins';
import { CardRulesSchema, resolveSettings } from '@aim/core/rules';
import type { CardRules, ResolvedSettings } from '@aim/core/rules';
import type { AppSettings } from '@aim/core/settings';
import type { Bus, LogLevel } from './bus.ts';
import { parseDropState } from './drop-state.ts';
import { ConflictError, NotFoundError, messageOf } from './errors.ts';
import { USER_CANCEL } from './jobs.ts';

export interface Device {
  info: DeviceInfo;
  state: DeviceState;
  message?: string;
  warning?: string;
  session?: SourceSession;
  jobId?: number;
  /** The job that reads nothing more from the card (`cardReleased`): pulling the card does not cancel it. */
  releasedBy?: number;
  newFiles?: number;
  seenAt: number;
  /** The volume was first seen with this plug-in, so `ask_on_new_card` holds it until it has rules. */
  isNew: boolean;
  /**
   * A drop folder's revision the manager last acted on: sent through the gate, found imported
   * (R279), or finished a job at (R284). A settled poll at this revision never admits it again.
   */
  actedRevision?: string;
  /** A drop folder's revision when its job opened it (R278): the fingerprint the job's finish stores. */
  jobRevision?: string;
  /** What a drop folder showed at `actedRevision` before it began to settle again. */
  beforeSettling?: { state: DeviceState; message?: string };
  /**
   * A drop folder's latest finished job with a revision (a cancelled one aside), the revision its
   * files stand for and the job it retried, if it was a retry, while this process knows it: what a
   * retry of that job, or of the job it retried, stores when it succeeds (R308, R312, R350).
   */
  lastJob?: { id: number; revision: string; retryOf?: number };
}

export interface DeviceManagerDeps {
  sources: Source[];
  db: Db;
  bus: Bus;
  settings: () => AppSettings;
  enqueue: (
    volumeId: string,
    trigger: 'auto' | 'manual',
    opts?: { exporters?: string[] },
  ) => Promise<number>;
  onDeviceRemoved: (jobId: number) => void;
  notify?: (ev: NotifyEvent) => void;
  now?: () => number;
  log?: (level: LogLevel, line: string) => void;
}

export { ConflictError } from './errors.ts';

const DUPLICATE_ID_WARNING = 'Another connected card has the same ID';

/** What an upload's row says until its job starts, when a poll finds it before it was attached. */
const UPLOAD_MESSAGE = 'Upload';

/** Why a job fails when its card is pulled (R6), and why an open that ended after the pull fails. */
export const DEVICE_REMOVED = 'Device removed';

/** What a drop folder's row says while its fingerprint has not held for `drop_settle_s` (spec: Drop source). */
export const SETTLING_MESSAGE = 'Settling…';

/** A drop folder that shows "Settling…": Import ▾ imports it at once (spec: Drop source, Settling). */
export function showsSettling(device: Device): boolean {
  return device.info.sourceKind === 'drop' && device.state === 'detected' && device.message === SETTLING_MESSAGE;
}

/**
 * What a drop card's stored state holds (R279, R344): the revision its last job imported, or a
 * user cancelled its job at, and which of the two.
 */
function storedDrop(row: VolumeRow): { revision: string; cancelled: boolean } | undefined {
  const state = parseDropState(row.source_state);
  return state === undefined ? undefined : { revision: revisionOf(state.fingerprint), cancelled: state.outcome === 'cancelled' };
}

/** What the dashboard shows of a drop folder that a poll can change. */
const shownOf = (device: Device): string => `${device.state}\n${device.message ?? ''}\n${device.info.size ?? ''}`;

/** A device seen in this poll, with the source that reported it. */
interface PolledDevice {
  info: DeviceInfo;
  source: Source;
}

/** A poll in progress. */
interface Tick {
  /** Settles, never rejecting, once the sources are polled and the device map reconciled. */
  poll: Promise<void>;
  /** Settles once the admissions that poll queued have ended too. */
  done: Promise<void>;
}

function keyOf(info: DeviceInfo): string {
  return info.devPath ?? info.port ?? info.id;
}

/** Why a card could not be opened; a camera another program holds shows the spec's message. */
function openFailure(e: unknown): string {
  return e instanceof BusyError ? CAMERA_BUSY_MESSAGE : messageOf(e);
}

/** Set aside because its camera was busy (R149), and no job holds it: a poll that finds it free admits it again. */
function heldBusy(device: Device): boolean {
  return device.state === 'error' && device.message === CAMERA_BUSY_MESSAGE && device.jobId === undefined;
}

function defaultLog(level: LogLevel, line: string): void {
  if (level === 'info') console.log(line);
  else console.error(line);
}

/** Text of `volumes.rules` as CardRules; anything unreadable counts as no rules. */
export function parseRules(text: string | null | undefined): CardRules | null {
  if (!text) return null;
  try {
    const parsed = CardRulesSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** In-memory model of the plugged-in cards, driven by polling the sources. */
export class DeviceManager {
  private readonly devices = new Map<string, Device>();
  private readonly sourceOf = new WeakMap<Device, Source>();
  private readonly opening = new WeakMap<Device, Promise<SourceSession>>();
  /** Cards in a gate (`admit` or `regate`): a re-evaluation leaves them to it. */
  private readonly gating = new WeakSet<Device>();
  private readonly failingSources = new Set<Source>();
  /** Each source's admissions run one at a time, in poll order: the tail of its queue, which never rejects. */
  private readonly admissions = new Map<Source, Promise<void>>();
  /** Cards a poll queued for admission whose gate has not begun yet. */
  private readonly queued = new WeakSet<Device>();
  private readonly deps: DeviceManagerDeps;
  private readonly now: () => number;
  private readonly log: (level: LogLevel, line: string) => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inflight: Tick | null = null;
  /** Set by `stop()` for good: nothing is polled, mounted or enqueued after it. */
  private stopped = false;

  constructor(deps: DeviceManagerDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? defaultLog;
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  /**
   * Polls every source and reconciles the device map; resolves once the cards this poll found are
   * through their admission. Overlapping calls, and calls after `stop()`, return at once. Only the
   * poll itself counts as overlapping: one card's slow admission never holds up the next poll.
   */
  tick(): Promise<void> {
    if (this.inflight || this.stopped) return Promise.resolve();
    const polled = this.poll();
    const tick: Tick = {
      poll: polled
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          this.inflight = null;
        }),
      done: polled.then((admitted) => Promise.all(admitted)).then(() => this.updateWarnings()),
    };
    this.inflight = tick;
    return tick.done;
  }

  /**
   * Waits for a poll in progress, then polls again, so a change made before the call is seen, and
   * resolves once every card waiting for its admission has had it.
   */
  async pollNow(): Promise<void> {
    await this.inflight?.poll;
    // A poll another caller started meanwhile began after this call, so joining it is enough.
    await (this.inflight?.done ?? this.tick());
    await this.admitted();
  }

  /** Resolves once the admissions queued so far have ended. */
  private async admitted(): Promise<void> {
    await Promise.all(this.admissions.values());
  }

  /** Polls the sources and reconciles the map; returns the admissions it queued. */
  private async poll(): Promise<Array<Promise<void>>> {
    const present = new Map<string, PolledDevice>();
    for (const source of this.deps.sources) await this.pollSource(source, present);

    // Removals go first, so an added card is never compared with one that has already left.
    // A different card on a known key (a reader slot swapped within one poll) is a removal
    // of the old card here and an add of the new one below. handleRemoved deletes from the
    // map, so this walks a snapshot of it.
    const snapshot = [...this.devices];
    for (const [key, d] of snapshot) {
      const current = present.get(key);
      if (current?.info.id !== d.info.id) await this.handleRemoved(key, d);
    }
    const admitted: Array<Promise<void>> = [];
    for (const [key, { info, source }] of present) {
      const known = this.devices.get(key);
      const admission = known ? this.refresh(key, known, info, source) : this.handleAdded(key, info, source);
      if (admission !== undefined) admitted.push(admission);
    }
    return admitted;
  }

  /**
   * Takes a connected card's polled info; a change of `busy` alone is announced. A camera held busy
   * that the poll finds free is detected again as if just plugged in (R149): its row is written now
   * (R162) and it is queued for the add-time gate, which keeps `isNew` from the plug-in.
   */
  private refresh(key: string, device: Device, info: DeviceInfo, source: Source): Promise<void> | undefined {
    if (info.sourceKind === 'drop') return this.refreshDrop(key, device, info, source);
    const busyChanged = (device.info.busy === true) !== (info.busy === true);
    device.info = info;
    device.seenAt = this.now();
    if (info.busy !== true && heldBusy(device) && !this.gating.has(device)) {
      device.state = 'detected';
      device.message = undefined;
      return this.admitLater(key, device, source, this.recordVolume(device));
    }
    if (busyChanged) this.emitDevice(device);
    return undefined;
  }

  /**
   * Takes a connected drop folder's polled info. A change of what its row shows (state, message,
   * size) is announced; a revision it was not acted on yet admits it again (`followDrop`).
   */
  private refreshDrop(key: string, device: Device, info: DeviceInfo, source: Source): Promise<void> | undefined {
    const shown = shownOf(device);
    device.info = info;
    device.seenAt = this.now();
    const admission = this.followDrop(key, device, source);
    if (admission === undefined && shownOf(device) !== shown) this.emitDevice(device);
    return admission;
  }

  /**
   * What the polled info means for the folder (spec: Drop source, Settling). A job (which stores the
   * revision it opened at, R278) and the gate leave it be; a settling folder shows "Settling…",
   * except an ignored one; a settled revision the folder was not acted on yet is `done` at the
   * stored fingerprint (R279) or admitted again; one it settled back at shows again what it showed
   * then, and a waiting folder is then re-evaluated on the settings of the moment, as a settings
   * change would have, with no second `card.detected` (R309).
   */
  private followDrop(key: string, device: Device, source: Source): Promise<void> | undefined {
    if (device.state === 'importing' || this.gating.has(device) || this.queued.has(device)) return undefined;
    if (device.info.settling === true) {
      this.showSettling(device);
      return undefined;
    }
    if (device.info.revision !== device.actedRevision) return this.admitDrop(key, device, source, this.recordVolume(device));
    const before = device.beforeSettling;
    if (before === undefined) return undefined;
    device.state = before.state;
    device.message = before.message;
    device.beforeSettling = undefined;
    if (before.state !== 'waiting') return undefined;
    this.emitDevice(device);
    return this.reevaluateOne(key, device).then(() => undefined);
  }

  /** "Settling…", keeping what the folder showed at the revision it was acted on. */
  private showSettling(device: Device): void {
    if (device.state === 'ignored') return;
    if (device.state !== 'detected') device.beforeSettling = { state: device.state, message: device.message };
    device.state = 'detected';
    device.message = SETTLING_MESSAGE;
  }

  /**
   * "Settling…" for a drop folder its gate found settling again (CAN WAIT 9): the revision it was
   * gated at is not acted on, so the folder is admitted again once it has settled, even back there.
   */
  private resettle(device: Device): void {
    device.actedRevision = undefined;
    this.showSettling(device);
    this.emitDevice(device);
  }

  /**
   * A settled drop folder at a revision it was not acted on: `done` at once when that revision is
   * its stored fingerprint (R279: no open, no job, no `card.detected`; its caller announces it),
   * else queued for the add-time gate. An ignored folder goes to the gate, which sets it aside.
   */
  private admitDrop(key: string, device: Device, source: Source, row: VolumeRow): Promise<void> | undefined {
    if (this.doneAtStored(device, row)) return undefined;
    this.readyDrop(device);
    return this.admitLater(key, device, source, row);
  }

  /**
   * `done` when the folder's settled revision is its stored fingerprint and it is not ignored
   * (R279): "Cancelled" when a user cancelled its job at that revision (R344). Its row's size and
   * last_seen follow the live view, as at an admission. True when it is done.
   */
  private doneAtStored(device: Device, row: VolumeRow): boolean {
    const { revision, size } = device.info;
    const stored = storedDrop(row);
    if (row.ignored || revision === undefined || revision !== stored?.revision) return false;
    this.deps.db.update(volumes).set({ size, last_seen: this.iso() }).where(eq(volumes.id, device.info.id)).run();
    device.actedRevision = revision;
    device.beforeSettling = undefined;
    device.session = undefined;
    device.state = 'done';
    device.message = stored.cancelled ? USER_CANCEL : undefined;
    return true;
  }

  /**
   * Readies a settled drop folder for the gate at its current revision: it is opened again (a drop
   * session holds nothing, so a new open replaces the old one), `card.detected` follows (a new or
   * changed folder has settled), then it is started or left waiting.
   */
  private readyDrop(device: Device): void {
    device.actedRevision = device.info.revision;
    device.beforeSettling = undefined;
    device.session = undefined;
    device.state = 'detected';
    device.message = undefined;
  }

  /**
   * The gate again for a drop folder (R33), by the drop rules: a settling one shows "Settling…" and
   * is not opened (an un-ignored one has no state to go back to, so it is decided once it has
   * settled); a waiting one at the revision it was gated at starts or waits afresh; any other (an
   * un-ignored folder, one that settled at another revision while it waited) is `done` at its
   * stored fingerprint (R279) or goes through the gate.
   */
  private async regateDrop(key: string, device: Device, source: Source, row: VolumeRow): Promise<void> {
    if (device.info.settling === true) {
      if (device.state === 'ignored') {
        device.state = 'detected';
        device.actedRevision = undefined;
      }
      this.showSettling(device);
      this.emitDevice(device);
      return;
    }
    if (device.state === 'waiting' && device.info.revision === device.actedRevision) {
      const rules = parseRules(row.rules);
      await this.startOrWait(device, resolveSettings(this.deps.settings(), rules), rules);
      return;
    }
    if (this.doneAtStored(device, row)) {
      this.emitDevice(device);
      return;
    }
    this.readyDrop(device);
    await this.admit(key, device, source, row);
  }

  /**
   * A drop folder the poll found: "Settling…" while its fingerprint has not held (not gated), else
   * `done` at its stored fingerprint or gated (`admitDrop`).
   */
  private addDrop(key: string, info: DeviceInfo, source: Source): Promise<void> | undefined {
    const device: Device = { info, state: 'detected', seenAt: this.now(), isNew: false };
    this.devices.set(key, device);
    this.sourceOf.set(device, source);
    const row = this.recordVolume(device);
    if (info.settling === true) {
      device.message = SETTLING_MESSAGE;
      this.emitDevice(device);
      return undefined;
    }
    const admission = this.admitDrop(key, device, source, row);
    if (admission === undefined) this.emitDevice(device);
    return admission;
  }

  /**
   * Queues the card's add-time gate behind its source's earlier admissions, off the poll: opening a
   * camera and listing it for DCIM can take minutes, which must hold up neither polling nor the
   * other sources' cards. A card pulled, taken over by a job, or met by `stop()` while it waited is
   * left alone; the gate starts from the card's row as it is then.
   */
  private admitLater(key: string, device: Device, source: Source, row: VolumeRow): Promise<void> {
    this.queued.add(device);
    const admission = (this.admissions.get(source) ?? Promise.resolve()).then(async () => {
      this.queued.delete(device);
      const current = this.currentRow(device.info.id) ?? row;
      await this.gate(device, () => this.admit(key, device, source, current));
    });
    this.admissions.set(source, admission.catch(() => undefined));
    return admission;
  }

  /** Records what `source` reports in `present`. */
  private async pollSource(source: Source, present: Map<string, PolledDevice>): Promise<void> {
    let infos: DeviceInfo[];
    try {
      infos = await source.poll();
    } catch (e) {
      if (!this.failingSources.has(source)) {
        this.failingSources.add(source);
        this.log('error', `device poll failed (${source.kind}): ${messageOf(e)}`);
      }
      // Keep what this source reported before; a failed poll is not a removal.
      for (const [key, d] of this.devices) {
        if (this.sourceOf.get(d) === source) present.set(key, { info: d.info, source });
      }
      return;
    }
    this.failingSources.delete(source);
    for (const info of infos) present.set(keyOf(info), { info, source });
  }

  /**
   * Whether a connected device other than the one at `key` has volume id `id`. A card still queued
   * for admission does not count yet, so of two found in one poll the first admitted is opened.
   */
  private sharesId(key: string, id: string): boolean {
    for (const [k, d] of this.devices) if (k !== key && d.info.id === id && !this.queued.has(d)) return true;
    return false;
  }

  private updateWarnings(): void {
    const counts = new Map<string, number>();
    for (const d of this.devices.values()) counts.set(d.info.id, (counts.get(d.info.id) ?? 0) + 1);
    for (const d of this.devices.values()) {
      const warning = (counts.get(d.info.id) ?? 0) > 1 ? DUPLICATE_ID_WARNING : undefined;
      if (d.warning === warning) continue;
      d.warning = warning;
      this.emitDevice(d);
    }
  }

  /** Takes a card the poll found at `key`; returns its queued admission, if it gets one now. */
  private handleAdded(key: string, info: DeviceInfo, source: Source): Promise<void> | undefined {
    if (info.sourceKind === 'upload') {
      this.addUngated(key, info, source, UPLOAD_MESSAGE);
      return undefined;
    }
    if (info.sourceKind === 'drop') return this.addDrop(key, info, source);
    const device: Device = { info, state: 'detected', seenAt: this.now(), isNew: false };
    this.devices.set(key, device);
    this.sourceOf.set(device, source);
    // A busy camera's ID may stand in for a serial number it has not given yet, so it gets no row
    // until it is admitted free (R162); it is not opened meanwhile (R149).
    if (info.busy === true) {
      this.fail(device, CAMERA_BUSY_MESSAGE);
      return undefined;
    }
    return this.admitLater(key, device, source, this.recordVolume(device));
  }

  /**
   * A device no poll found: the upload source's card, added as `waiting` with `message` and
   * recorded (a row, `last_seen`), synchronously, so a poll in the same tick refreshes rather than
   * admits it. ConflictError when the id is connected.
   */
  attach(info: DeviceInfo, source: Source, message: string): VolumeRow {
    if (this.get(info.id) !== undefined) throw new ConflictError(`${info.id} is already connected`);
    return this.addUngated(keyOf(info), info, source, message);
  }

  /**
   * An upload's card: never gated (no open, no DCIM check, no auto-import); its job is started by
   * the upload itself. Its row is written now, keeping an existing nickname.
   */
  private addUngated(key: string, info: DeviceInfo, source: Source, message: string): VolumeRow {
    const device: Device = { info, state: 'waiting', message, seenAt: this.now(), isNew: false };
    this.devices.set(key, device);
    this.sourceOf.set(device, source);
    const row = this.recordVolume(device);
    this.emitDevice(device);
    return row;
  }

  /** Writes the card's row (new, or seen again) and returns it; a card whose row this inserts is new. */
  private recordVolume(device: Device): VolumeRow {
    const { db } = this.deps;
    const { info } = device;
    const at = this.iso();
    const meta = {
      label: info.label,
      vendor: info.vendor,
      model: info.model,
      fstype: info.fstype,
      size: info.size,
    };
    if (this.currentRow(info.id) === undefined) {
      db.insert(volumes)
        .values({ id: info.id, ...meta, first_seen: at, last_seen: at })
        .run();
      device.isNew = true;
    } else {
      db.update(volumes)
        .set({ ...meta, last_seen: at })
        .where(eq(volumes.id, info.id))
        .run();
    }
    return this.currentRow(info.id)!;
  }

  /**
   * Runs `step` as the card's one gate: a re-evaluation meanwhile leaves the card to it, so the
   * gate reads the card's row again after each await.
   */
  private async gate(device: Device, step: () => Promise<void>): Promise<void> {
    this.gating.add(device);
    try {
      await step();
    } finally {
      this.gating.delete(device);
    }
  }

  /**
   * Whether the gate still owns the card after an await: it is still connected at `key` and still
   * `detected`. A job that started meanwhile (a retry), an unmount, a removal or `stop()` takes it over.
   */
  private stillGating(key: string, device: Device): boolean {
    return this.devices.get(key) === device && device.state === 'detected' && !this.stopped;
  }

  /** Whether `device` is still the card connected at its key: not pulled, nor replaced by a re-plug. */
  private isConnected(device: Device): boolean {
    return this.devices.get(keyOf(device.info)) === device;
  }

  /**
   * The add-time gate: an ignored card is left alone, a card sharing a connected card's id is
   * held, any other is opened, checked for DCIM, then started or left waiting (a drop folder
   * polled settling meanwhile shows "Settling…" instead). After each await the gate stops if
   * something else took the card over, and acts on the card's row as it is then, so a PATCH that
   * lands meanwhile wins; `row` (read just before the call) stands in for a row that has gone.
   */
  private async admit(key: string, device: Device, source: Source, row: VolumeRow): Promise<void> {
    // Queued behind other cards, or reached after an unmount: the card may have moved on, or a stop begun.
    if (!this.stillGating(key, device)) return;
    const rowNow = (): VolumeRow => this.currentRow(device.info.id) ?? row;
    if (row.ignored) {
      device.state = 'ignored';
      this.emitDevice(device);
      return;
    }
    // Mount points and imports are keyed by volume id, so a second card with a connected
    // card's id is never opened. It waits until it is plugged in again.
    if (this.sharesId(key, device.info.id)) {
      device.warning = DUPLICATE_ID_WARNING;
      this.wait(device, DUPLICATE_ID_WARNING);
      return;
    }
    // Another program holds the camera: it is not opened until a poll finds it free (R149).
    if (device.info.busy === true) {
      this.fail(device, CAMERA_BUSY_MESSAGE);
      return;
    }
    this.emitDevice(device);

    let session: SourceSession;
    try {
      session = await this.openOnce(device, source);
    } catch (e) {
      if (this.stillGating(key, device)) this.fail(device, openFailure(e));
      return;
    }
    if (!this.stillGating(key, device)) return;
    const requireDcim = resolveSettings(this.deps.settings(), parseRules(rowNow().rules)).general.require_dcim;
    let camera: boolean;
    try {
      camera = !requireDcim || (await session.hasDcim());
    } catch (e) {
      // A camera lists its files to answer; one that cannot is released, not left half-admitted.
      if (!this.stillGating(key, device)) return;
      this.fail(device, openFailure(e));
      await this.release(device);
      return;
    }
    if (!this.stillGating(key, device)) return;

    // `reevaluate` leaves a card in the gate to this call, so a settings reload or a PATCH during
    // the open or the DCIM check is only seen here.
    const current = rowNow();
    if (current.ignored) {
      await this.setIgnored(key, device, source);
      return;
    }
    if (!camera) {
      device.state = 'not_camera';
      this.emitDevice(device);
      await this.release(device);
      return;
    }
    // A drop folder that began to settle again while it was gated takes no job and sends nothing:
    // it is admitted once it has settled, at whatever revision that is.
    if (device.info.settling === true) {
      this.resettle(device);
      return;
    }
    this.deps.notify?.({ name: 'card.detected', at: this.iso(), volume: current });
    const rules = parseRules(current.rules);
    await this.startOrWait(device, resolveSettings(this.deps.settings(), rules), rules);
  }

  /**
   * Sets the card aside as ignored and unmounts it. The state changes before the unmount awaits,
   * so nothing starts the card meanwhile. A PATCH during the unmount is left to this gate, so the
   * card is gated again on its row as it is once the unmount ends.
   */
  private async setIgnored(key: string, device: Device, source: Source): Promise<void> {
    device.state = 'ignored';
    device.message = undefined;
    this.emitDevice(device);
    await this.release(device);
    const row = this.currentRow(device.info.id);
    if (row !== undefined && this.devices.get(key) === device && device.state === 'ignored') {
      await this.regate(key, device, source, row);
    }
  }

  private currentRow(volumeId: string): VolumeRow | undefined {
    return this.deps.db.select().from(volumes).where(eq(volumes.id, volumeId)).get();
  }

  /**
   * The last gate for an opened camera card: wait for the user, or start an auto-import. A card
   * first seen with this plug-in is still new until it has rules.
   */
  private async startOrWait(device: Device, resolved: ResolvedSettings, rules: CardRules | null): Promise<void> {
    if (resolved.exporters.length === 0) {
      this.wait(device, 'No exporters enabled');
    } else if (resolved.general.ask_on_new_card && device.isNew && rules === null) {
      this.wait(device, 'New card: set rules or import');
    } else if (resolved.general.auto_import) {
      try {
        device.jobId = await this.deps.enqueue(device.info.id, 'auto');
        device.state = 'importing';
        this.emitDevice(device);
      } catch (e) {
        this.fail(device, messageOf(e));
      }
    } else {
      this.wait(device, 'Auto-import is off');
    }
  }

  /** Waiting with `message`; a card already waiting with it is not announced again. */
  private wait(device: Device, message: string): void {
    if (device.state === 'waiting' && device.message === message) return;
    device.state = 'waiting';
    device.message = message;
    this.emitDevice(device);
  }

  /**
   * Drops the card's session and closes it; a failed close is only logged. True when there was a
   * session and it closed, so the card is unmounted.
   */
  private async release(device: Device): Promise<boolean> {
    const session = device.session;
    device.session = undefined;
    if (!session) return false;
    try {
      await session.close();
      return true;
    } catch (e) {
      this.log('warn', `unmount of ${device.info.id} failed: ${messageOf(e)}`);
      return false;
    }
  }

  /**
   * Runs the add-time gate again for the connected cards that wait or are ignored (all of them,
   * or the one with volume id `id`), after the settings or a card's row changed (R33). A card
   * ignored now is released; one no longer ignored is opened again; a waiting one starts or
   * waits afresh. Each change is emitted. True when some card's state or message changed.
   */
  async reevaluate(id?: string): Promise<boolean> {
    const targets = [...this.devices].filter(([, d]) => id === undefined || d.info.id === id);
    const changed = await Promise.all(targets.map(([key, device]) => this.reevaluateOne(key, device)));
    return changed.includes(true);
  }

  private async reevaluateOne(key: string, device: Device): Promise<boolean> {
    // A card mid-gate (an overlapping call) is left to that call, so one card never starts twice;
    // after `stop()` no card is opened or started again. An upload is never gated: its job is its own.
    if (this.stopped || this.gating.has(device) || device.info.sourceKind === 'upload') return false;
    if (device.state !== 'waiting' && device.state !== 'ignored') return false;
    const row = this.currentRow(device.info.id);
    const source = this.sourceOf.get(device);
    if (row === undefined || source === undefined) return false;
    const before = `${device.state}:${device.message ?? ''}`;
    await this.gate(device, () => this.regate(key, device, source, row));
    return `${device.state}:${device.message ?? ''}` !== before;
  }

  /** `row` is read just before the call; every step that awaits reads it again afterwards. */
  private async regate(key: string, device: Device, source: Source, row: VolumeRow): Promise<void> {
    if (row.ignored) {
      if (device.state !== 'ignored') await this.setIgnored(key, device, source);
    } else if (device.info.sourceKind === 'drop') {
      await this.regateDrop(key, device, source, row);
    } else if (device.state === 'ignored') {
      // `admit` re-checks the card after each await, as on a plug-in.
      device.state = 'detected';
      await this.admit(key, device, source, row);
    } else if (device.session) {
      // A held duplicate has no session; it stays held until it is plugged in again.
      const rules = parseRules(row.rules);
      await this.startOrWait(device, resolveSettings(this.deps.settings(), rules), rules);
    }
  }

  /**
   * Takes every drop folder off the dashboard, with the revision it acted on, as if its folder had
   * gone (the test reset, R305): the next poll treats what the drop folder holds as new.
   */
  async forgetDrops(): Promise<void> {
    const drops = [...this.devices].filter(([, d]) => d.info.sourceKind === 'drop');
    await Promise.all(drops.map(([key, device]) => this.handleRemoved(key, device)));
  }

  private fail(device: Device, message: string): void {
    device.state = 'error';
    device.message = message;
    this.emitDevice(device);
  }

  private async handleRemoved(key: string, device: Device): Promise<void> {
    // A job still reading the card fails with it (R6); one that only reads its local copies finishes.
    if (device.state === 'importing' && device.jobId !== undefined && device.releasedBy !== device.jobId) {
      this.deps.onDeviceRemoved(device.jobId);
    }
    const source = this.sourceOf.get(device);
    // The mount point is keyed by volume id. A card that never had a session while another
    // card with its id is connected (a held duplicate) does not own it, so it is left alone.
    const hadSession = device.session !== undefined;
    const skipForce = !hadSession && this.sharesId(key, device.info.id);
    // The device is gone, so errors from releasing it are not actionable.
    // Closing the session first marks it closed for any later close() by the importer.
    try {
      await device.session?.close();
    } catch {
      // ignored
    }
    try {
      if (
        !skipForce &&
        source &&
        'forceUnmount' in source &&
        typeof source.forceUnmount === 'function'
      ) {
        await (source.forceUnmount as (id: string) => Promise<void>)(device.info.id);
      }
    } catch {
      // ignored
    }
    this.forget(key, device);
  }

  /** Takes the card off the dashboard. */
  private forget(key: string, device: Device): void {
    this.devices.delete(key);
    this.deps.bus.emit({ type: 'device_removed', id: device.info.id });
  }

  /** Polls every `intervalMs` (again, at a new interval); after `stop()` it does nothing. */
  start(intervalMs: number): void {
    if (this.stopped) return;
    this.clearTimer();
    this.timer = setInterval(() => {
      this.tick().catch((e) => this.log('error', `device tick failed: ${messageOf(e)}`));
    }, intervalMs);
    this.timer.unref();
  }

  /**
   * Stops polling for good: a later `start()`, `tick()` or re-evaluation does nothing, and a poll or
   * admission still running mounts and enqueues nothing more. Resolves once they have ended (their
   * failures are not reported here).
   */
  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimer();
    await this.inflight?.poll;
    await this.admitted();
  }

  private clearTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  list(): DeviceView[] {
    return this.viewsOf([...this.devices.values()]);
  }

  get(id: string): Device | undefined {
    for (const d of this.devices.values()) if (d.info.id === id) return d;
    return undefined;
  }

  require(id: string): Device {
    const d = this.get(id);
    if (!d) throw new NotFoundError(`Unknown device ${id}`);
    return d;
  }

  /** Emits the card's view again, after its row changed in the DB; a card not connected is skipped. */
  announce(id: string): void {
    const device = this.get(id);
    if (device) this.emitDevice(device);
  }

  /**
   * Returns the open session, opening one when needed (or joining an open in progress). A job
   * opens its card here, so a drop folder's revision is taken now (R278): what lands later is
   * the next walk's change.
   */
  async openSession(id: string): Promise<SourceSession> {
    const device = this.require(id);
    if (device.info.sourceKind === 'drop') device.jobRevision = device.info.revision;
    if (device.session) return device.session;
    const source = this.sourceOf.get(device);
    if (!source) throw new Error(`No source for device ${id}`);
    try {
      return await this.openOnce(device, source);
    } catch (e) {
      // A card pulled meanwhile is gone from the dashboard; it is not brought back as an error.
      if (this.isConnected(device)) this.fail(device, openFailure(e));
      throw e;
    }
  }

  /**
   * One `source.open` per device at a time: a manual import during the auto mount joins the
   * pending open instead of mounting the card a second time.
   */
  private openOnce(device: Device, source: Source): Promise<SourceSession> {
    const pending = this.opening.get(device);
    if (pending) return pending;
    const opened = source
      .open(device.info)
      .then((session) => this.keep(device, session))
      .finally(() => {
        this.opening.delete(device);
      });
    this.opening.set(device, opened);
    return opened;
  }

  /**
   * Stores the session an open gave the card. A card pulled while it was being opened never gets
   * it: the mount the open made is undone (a failure only logged), and the open fails as removed.
   */
  private async keep(device: Device, session: SourceSession): Promise<SourceSession> {
    if (this.isConnected(device)) {
      device.session = session;
      return session;
    }
    try {
      await session.close();
    } catch (e) {
      this.log('warn', `unmount of ${device.info.id} after it was pulled failed: ${messageOf(e)}`);
    }
    throw new Error(DEVICE_REMOVED);
  }

  async unmount(id: string): Promise<void> {
    const device = this.require(id);
    if (device.state === 'importing') throw new ConflictError('Import in progress');
    const session = device.session;
    device.session = undefined;
    await session?.close();
    device.state = 'done';
    device.message = 'Unmounted';
    this.emitDevice(device);
  }

  setState(id: string, state: DeviceState, message?: string): void {
    const device = this.require(id);
    device.state = state;
    device.message = message;
    this.emitDevice(device);
  }

  setNewFiles(id: string, n: number): void {
    const device = this.get(id);
    if (!device) return;
    device.newFiles = n;
    this.emitDevice(device);
  }

  /**
   * A job of the card has started (an auto import as it runs, a manual one as it is enqueued): the
   * card is no longer new, so `ask_on_new_card` has asked once (R346).
   */
  jobStarted(volumeId: string, jobId: number): void {
    const device = this.get(volumeId); // the card may have been pulled while the job was queued
    if (!device) return;
    device.jobId = jobId;
    device.state = 'importing';
    device.message = undefined;
    device.beforeSettling = undefined;
    device.isNew = false;
    this.emitDevice(device);
  }

  /**
   * The job importing the card reads nothing more from it: what it still exports reads local
   * copies, or a camera's downloads have ended. Pulling the card then lets the job finish instead
   * of failing it (R6). Ignored unless that job is the card's.
   */
  cardReleased(volumeId: string, jobId: number): void {
    const device = this.get(volumeId);
    if (device?.jobId !== jobId) return;
    device.releasedBy = jobId;
  }

  /** `retryOf`: the job a retry job retries, as the queue holds it (R350); absent for any other job. */
  async jobFinished(volumeId: string, status: JobStatus, message?: string, opts: { retryOf?: number } = {}): Promise<void> {
    const device = this.get(volumeId); // the runner reports 'Device removed' after the entry is gone
    if (!device) return;
    let state: DeviceState;
    if (status === 'success' || status === 'partial' || status === 'cancelled') state = 'done';
    else if (status === 'failed') state = 'error';
    else return;
    // R243: an upload's row exists only while its job runs; it has nothing to release and is never
    // "Safe to remove".
    if (device.info.sourceKind === 'upload') {
      this.forget(keyOf(device.info), device);
      return;
    }
    if (device.info.sourceKind === 'drop') {
      await this.finishDrop(device, { state, status, message, retried: opts.retryOf });
      return;
    }
    device.jobId = undefined;
    device.state = state;
    device.message = message;

    const row = this.currentRow(volumeId);
    const resolved = resolveSettings(this.deps.settings(), parseRules(row?.rules));
    // "Safe to remove" (R111) once the device is released: a card only once this finish actually
    // unmounted it; a camera after every finished job, as a PTP session has nothing to unmount.
    const camera = device.info.sourceKind === 'ptp';
    const released = (camera || resolved.general.unmount_when_done) && (await this.release(device));
    if ((camera || released) && device.state === 'done' && row) {
      this.deps.notify?.({ name: 'card.removable', at: this.iso(), volume: row });
    }
    this.emitDevice(device);
  }

  /**
   * A drop folder's job ended (R284): `done` or `error` with the job's message, released (its
   * session holds nothing) and never "Safe to remove". A success or partial stores the revision its
   * files stand for (`jobRevisionOf`); a retry of a job that is not the folder's latest stores none,
   * so a later job's fingerprint is never moved back (R312). A user cancel stores the revision acted
   * on as cancelled, so the folder stays "Cancelled" across a restart (R344); a failure stores
   * nothing. Whatever the end, the folder is not admitted again until its revision changes: a job
   * that never opened it counts as acting on the revision polled. A retry (`retried`, the job it
   * retries) walked nothing, so it leaves the revision acted on, and a cancelled one the stored
   * state, as they were.
   */
  private async finishDrop(
    device: Device,
    end: { state: DeviceState; status: JobStatus; message?: string; retried?: number },
  ): Promise<void> {
    const { status, retried } = end;
    const revision = this.jobRevisionOf(device, device.jobId, retried, status);
    if (retried === undefined) device.actedRevision = device.jobRevision ?? device.info.revision;
    if (status === 'success' || status === 'partial') this.storeFingerprint(device.info.id, revision, 'imported');
    else if (status === 'cancelled' && retried === undefined) this.storeFingerprint(device.info.id, device.actedRevision, 'cancelled');
    device.jobRevision = undefined;
    device.jobId = undefined;
    device.state = end.state;
    device.message = end.message;
    await this.release(device);
    this.emitDevice(device);
  }

  /**
   * The revision a drop job's files stand for: the revision it opened the folder at (R278), or a
   * retry's, that of the job it retries when that job, or the job that job retried, is the
   * folder's latest (`lastJob`) and this process finished it (R308, R312, R350). The job becomes the
   * latest unless it was cancelled: its files were left and a retry runs none of them.
   */
  private jobRevisionOf(device: Device, jobId: number | undefined, retried: number | undefined, status: JobStatus): string | undefined {
    const revision = retried === undefined ? device.jobRevision : this.latestRevision(device, retried);
    if (jobId !== undefined && revision !== undefined && status !== 'cancelled') device.lastJob = { id: jobId, revision, retryOf: retried };
    return revision;
  }

  /** The revision job `id` stands for when it, or a retry of it, is the drop folder's latest finished job; undefined otherwise. */
  private latestRevision(device: Device, id: number): string | undefined {
    const { lastJob } = device;
    return lastJob?.id === id || lastJob?.retryOf === id ? lastJob.revision : undefined;
  }

  /**
   * Forget history for a drop folder (R304): with its stored fingerprint gone, its revisions are
   * forgotten too, so the next poll admits it as new and its job imports it in full. A job running
   * keeps the revision it opened at.
   */
  forgetDrop(id: string): void {
    const device = this.get(id);
    if (device?.info.sourceKind !== 'drop') return;
    device.actedRevision = undefined;
    device.beforeSettling = undefined;
    device.lastJob = undefined;
    if (device.state !== 'importing') device.jobRevision = undefined;
  }

  /** `volumes.source_state` = the fingerprint `revision` stands for, imported or cancelled now (R246, R344). */
  private storeFingerprint(volumeId: string, revision: string | undefined, outcome: 'imported' | 'cancelled'): void {
    const fingerprint = revision === undefined ? undefined : parseRevision(revision);
    if (fingerprint === undefined) return;
    const state: DropState = { fingerprint, imported_at: this.iso(), outcome };
    this.deps.db.update(volumes).set({ source_state: JSON.stringify(state) }).where(eq(volumes.id, volumeId)).run();
  }

  hasExportersEnabled(): boolean {
    return this.deps.settings().exporters.some((e) => e.enabled);
  }

  private emitDevice(device: Device): void {
    const [view] = this.viewsOf([device]);
    if (view) this.deps.bus.emit({ type: 'device', device: view });
  }

  /** Builds views; nickname and rules come fresh from the DB, which the web app edits. */
  private viewsOf(devices: Device[]): DeviceView[] {
    if (devices.length === 0) return [];
    const ids = [...new Set(devices.map((d) => d.info.id))];
    const rows = new Map(
      this.deps.db
        .select()
        .from(volumes)
        .where(inArray(volumes.id, ids))
        .all()
        .map((r) => [r.id, r]),
    );
    return devices.map((d) => {
      const row = rows.get(d.info.id);
      return {
        id: d.info.id,
        state: d.state,
        message: d.message,
        warning: d.warning,
        sourceKind: d.info.sourceKind,
        label: d.info.label,
        nickname: row?.nickname ?? undefined,
        vendor: d.info.vendor,
        model: d.info.model,
        size: d.info.size,
        fstype: d.info.fstype,
        newFiles: d.newFiles,
        hasRules: parseRules(row?.rules) !== null,
        jobId: d.jobId,
        busy: d.info.busy,
      };
    });
  }
}
