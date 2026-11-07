import type { Db, VolumeRow } from '@aim/core/db';
import type { DeviceState, DeviceView, JobStatus } from '@aim/core/events';
import type { NotifyEvent } from '@aim/core/notifications';
import { CAMERA_BUSY_MESSAGE } from '@aim/core/plugins';
import type { DeviceInfo, Source, SourceSession } from '@aim/core/plugins';
import { resolveSettings } from '@aim/core/rules';
import type { AppSettings } from '@aim/core/settings';
import type { Bus, LogLevel } from './bus.ts';
import { deviceViews } from './device-views.ts';
import { DropFolders } from './devices-drop.ts';
import type { DropMemory } from './devices-drop.ts';
import { AdmissionGate, DUPLICATE_ID_WARNING, openFailure } from './devices-gate.ts';
import { SessionOpener, keyOf } from './devices-session.ts';
import { ConflictError, NotFoundError, messageOf } from './errors.ts';
import { isoAt } from './timing.ts';
import { parseRules, volumeRow, writeVolume } from './volume-rows.ts';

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
  /** A drop folder's revisions and latest job, as `devices-drop.ts` keeps them; no other card has one. */
  drop?: DropMemory;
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
export { showsSettling } from './devices-drop.ts';
export { DEVICE_REMOVED } from './devices-session.ts';
export { parseRules } from './volume-rows.ts';

/** What an upload's row says until its job starts, when a poll finds it before it was attached. */
const UPLOAD_MESSAGE = 'Upload';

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

/** Set aside because its camera was busy (R149), and no job holds it: a poll that finds it free admits it again. */
function heldBusy(device: Device): boolean {
  return device.state === 'error' && device.message === CAMERA_BUSY_MESSAGE && device.jobId === undefined;
}

function defaultLog(level: LogLevel, line: string): void {
  if (level === 'info') console.log(line);
  else console.error(line);
}

/** In-memory model of the plugged-in cards, driven by polling the sources. */
export class DeviceManager {
  private readonly devices = new Map<string, Device>();
  private readonly sourceOf = new WeakMap<Device, Source>();
  private readonly failingSources = new Set<Source>();
  private readonly deps: DeviceManagerDeps;
  private readonly now: () => number;
  private readonly log: (level: LogLevel, line: string) => void;
  /** Opens the cards' sessions (`devices-session.ts`). */
  private readonly sessions: SessionOpener;
  /** The add-time gate (`devices-gate.ts`): who is queued for admission or in a gate, and what a gate does. */
  private readonly gate: AdmissionGate;
  /** The drop folders' part of the manager: how a folder settles, is gated and remembers its jobs. */
  private readonly drops: DropFolders;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inflight: Tick | null = null;
  /** Set by `stop()` for good: nothing is polled, mounted or enqueued after it. */
  private stopped = false;

  constructor(deps: DeviceManagerDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? defaultLog;
    this.sessions = new SessionOpener({ devices: this.devices, log: (level, line) => this.log(level, line) });
    this.gate = new AdmissionGate({
      db: deps.db,
      now: this.now,
      settings: () => deps.settings(),
      notify: (ev) => deps.notify?.(ev),
      enqueue: (volumeId, trigger) => deps.enqueue(volumeId, trigger),
      devices: this.devices,
      sourceOf: (device) => this.sourceOf.get(device),
      isStopped: () => this.stopped,
      emit: (device) => this.emitDevice(device),
      fail: (device, message) => this.fail(device, message),
      open: (device, source) => this.sessions.openOnce(device, source),
      log: (level, line) => this.log(level, line),
      drops: () => this.drops,
    });
    this.drops = new DropFolders({
      db: deps.db,
      now: this.now,
      put: (key, device, source) => {
        this.devices.set(key, device);
        this.sourceOf.set(device, source);
      },
      recordVolume: (device) => this.recordVolume(device),
      emit: (device) => this.emitDevice(device),
      gate: this.gate,
    });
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
    await this.gate.admitted();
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
    if (info.sourceKind === 'drop') return this.drops.refresh(key, device, info, source);
    const busyChanged = (device.info.busy === true) !== (info.busy === true);
    device.info = info;
    device.seenAt = this.now();
    if (info.busy !== true && heldBusy(device) && !this.gate.isGating(device)) {
      device.state = 'detected';
      device.message = undefined;
      return this.gate.admitLater(key, device, source, this.recordVolume(device));
    }
    if (busyChanged) this.emitDevice(device);
    return undefined;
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
    if (info.sourceKind === 'drop') return this.drops.add(key, info, source);
    const device: Device = { info, state: 'detected', seenAt: this.now(), isNew: false };
    this.devices.set(key, device);
    this.sourceOf.set(device, source);
    // A busy camera's ID may stand in for a serial number it has not given yet, so it gets no row
    // until it is admitted free (R162); it is not opened meanwhile (R149).
    if (info.busy === true) {
      this.fail(device, CAMERA_BUSY_MESSAGE);
      return undefined;
    }
    return this.gate.admitLater(key, device, source, this.recordVolume(device));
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
    const { row, isNew } = writeVolume(this.deps.db, device.info, isoAt(this.now()));
    if (isNew) device.isNew = true;
    return row;
  }

  /**
   * Runs the add-time gate again for the connected cards that wait or are ignored (all of them,
   * or the one with volume id `id`), after the settings or a card's row changed (R33). True when
   * some card's state or message changed.
   */
  reevaluate(id?: string): Promise<boolean> {
    return this.gate.reevaluate(id);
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
    const skipForce = !hadSession && this.gate.sharesId(key, device.info.id);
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
    await this.gate.admitted();
  }

  private clearTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  list(): DeviceView[] {
    return deviceViews(this.deps.db, [...this.devices.values()]);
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
    if (device.info.sourceKind === 'drop') this.drops.opened(device);
    if (device.session) return device.session;
    const source = this.sourceOf.get(device);
    if (!source) throw new Error(`No source for device ${id}`);
    try {
      return await this.sessions.openOnce(device, source);
    } catch (e) {
      // A card pulled meanwhile is gone from the dashboard; it is not brought back as an error.
      if (this.sessions.isConnected(device)) this.fail(device, openFailure(e));
      throw e;
    }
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
    if (device.info.sourceKind === 'drop') this.drops.jobStarted(device);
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
      await this.drops.finish(device, { state, status, message, retried: opts.retryOf });
      return;
    }
    device.jobId = undefined;
    device.state = state;
    device.message = message;

    const row = volumeRow(this.deps.db, volumeId);
    const resolved = resolveSettings(this.deps.settings(), parseRules(row?.rules));
    // "Safe to remove" (R111) once the device is released: a card only once this finish actually
    // unmounted it; a camera after every finished job, as a PTP session has nothing to unmount.
    const camera = device.info.sourceKind === 'ptp';
    const released = (camera || resolved.general.unmount_when_done) && (await this.gate.release(device));
    if ((camera || released) && device.state === 'done' && row) {
      this.deps.notify?.({ name: 'card.removable', at: isoAt(this.now()), volume: row });
    }
    this.emitDevice(device);
  }

  /**
   * Forget history for a drop folder (R304): with its stored fingerprint gone, its revisions are
   * forgotten too, so the next poll admits it as new and its job imports it in full. A job running
   * keeps the revision it opened at.
   */
  forgetDrop(id: string): void {
    const device = this.get(id);
    if (device?.info.sourceKind === 'drop') this.drops.forget(device);
  }

  hasExportersEnabled(): boolean {
    return this.deps.settings().exporters.some((e) => e.enabled);
  }

  private emitDevice(device: Device): void {
    const [view] = deviceViews(this.deps.db, [device]);
    if (view) this.deps.bus.emit({ type: 'device', device: view });
  }
}
