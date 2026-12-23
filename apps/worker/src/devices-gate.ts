import type { Db, VolumeRow } from '@aim/core/db';
import type { NotifyEvent } from '@aim/core/notifications';
import { BusyError, CAMERA_BUSY_MESSAGE, CAMERA_UNREACHABLE_MESSAGE } from '@aim/core/plugins';
import type { DeviceInfo, Source, SourceSession } from '@aim/core/plugins';
import { parseRules, resolveSettings } from '@aim/core/rules';
import type { AppSettings } from '@aim/core/settings';
import type { LogLevel } from './bus.ts';
import type { DropFolders } from './devices-drop.ts';
import type { Device } from './devices.ts';
import { ConflictError, messageOf } from './errors.ts';
import { JOB_BUSY_MESSAGE } from './jobs.ts';
import { isoAt } from './timing.ts';
import { volumeRow } from './volume-rows.ts';

/** What a card shows while its volume's last job still runs: it starts when that job ends. */
export const PREVIOUS_JOB_MESSAGE = 'Waiting for the previous job';

/** What the add-time gate shows on a card that shares a connected card's id. */
export const DUPLICATE_ID_WARNING = 'Another connected card has the same ID';

/**
 * What the gate shows on a card that shares a connected card's id. A card the same instance reports
 * twice reads the plain text; one another instance reports too names that instance, so its row says
 * who has the id.
 */
export function duplicateWarning(device: Device, other: Device | undefined): string {
  const owner = other?.entry;
  return owner !== undefined && owner.instance !== device.entry.instance ? `${DUPLICATE_ID_WARNING} (${owner.name})` : DUPLICATE_ID_WARNING;
}

/**
 * What a camera a poll lists as busy or, over the network, unreachable shows; undefined for one free and answering. A busy camera that has words of its
 * own (`problem`: the program that holds it, or that the user may not use it) shows those, else the default text.
 */
export function polledHold(info: DeviceInfo): string | undefined {
  if (info.unreachable === true) return CAMERA_UNREACHABLE_MESSAGE;
  return info.busy === true ? (info.problem ?? CAMERA_BUSY_MESSAGE) : undefined;
}

/** Why a card could not be opened; a camera another program holds shows what the `BusyError` says (the default text unless the source named the holder). */
export function openFailure(e: unknown): string {
  return e instanceof BusyError ? e.message : messageOf(e);
}

/** Whether a failure to open means the camera is held: a poll that finds it free admits it again. */
export const isHeld = (e: unknown): boolean => e instanceof BusyError;

/** What the gate needs of the device manager. */
export interface GateHost {
  db: Db;
  now(): number;
  settings(): AppSettings;
  notify?(ev: NotifyEvent): void;
  enqueue(volumeId: string, trigger: 'auto' | 'manual'): Promise<number>;
  /** The connected cards by key; the gate reads it and never changes it. */
  devices: ReadonlyMap<string, Device>;
  sourceOf(device: Device): Source | undefined;
  /** `stop()` was called: nothing is opened, started or enqueued after it. */
  isStopped(): boolean;
  emit(device: Device): void;
  /** `held`: the error is a camera another program holds (or that did not answer), so a poll that finds it free admits it again. */
  fail(device: Device, message: string, held?: boolean): void;
  /** The card's one `source.open` at a time (a second caller joins the first). */
  open(device: Device, source: Source): Promise<SourceSession>;
  log(level: LogLevel, line: string): void;
  /** The drop folders' part of the manager, which the gate hands drop cards to. */
  drops(): DropFolders;
}

/**
 * The add-time gate of the device manager (spec: Cards, the add-time gate): a card found by a poll
 * is queued behind its source's earlier admissions, opened, checked for camera folders and then started or
 * left waiting; a settings reload or a card's PATCH runs it again for the cards that wait or are
 * ignored (`reevaluate`). The manager owns the device map; the gate owns who is in a gate.
 */
export class AdmissionGate {
  private readonly host: GateHost;
  /** Cards in a gate (`admit` or `regate`): a re-evaluation leaves them to it. */
  private readonly gating = new WeakSet<Device>();
  /** Cards a poll queued for admission whose gate has not begun yet. */
  private readonly queued = new WeakSet<Device>();
  /** Each source's admissions run one at a time, in poll order: the tail of its queue, which never rejects. */
  private readonly admissions = new Map<Source, Promise<void>>();

  constructor(host: GateHost) {
    this.host = host;
  }

  /** Whether the card is in its gate now. */
  isGating(device: Device): boolean {
    return this.gating.has(device);
  }

  /** In its gate, or queued for one: a poll leaves the folder to it. */
  holds(device: Device): boolean {
    return this.gating.has(device) || this.queued.has(device);
  }

  /** Resolves once the admissions queued so far have ended. */
  async admitted(): Promise<void> {
    await Promise.all(this.admissions.values());
  }

  /**
   * Whether a connected device other than the one at `key` has volume id `id`. A card still queued
   * for admission does not count yet, so of two found in one poll the first admitted is opened.
   */
  sharesId(key: string, id: string): boolean {
    return this.ownerOf(key, id) !== undefined;
  }

  /** The connected device other than the one at `key` that has volume id `id` and is past its queue, if any. */
  private ownerOf(key: string, id: string): Device | undefined {
    for (const [k, d] of this.host.devices) if (k !== key && d.info.id === id && !this.queued.has(d)) return d;
    return undefined;
  }

  /**
   * Queues the card's add-time gate behind its source's earlier admissions, off the poll: opening a
   * camera and listing it for camera folders can take minutes, which must hold up neither polling nor the
   * other sources' cards. A card pulled, taken over by a job, or met by `stop()` while it waited is
   * left alone; the gate starts from the card's row as it is then.
   */
  admitLater(key: string, device: Device, source: Source, row: VolumeRow): Promise<void> {
    this.queued.add(device);
    const admission = (this.admissions.get(source) ?? Promise.resolve()).then(async () => {
      this.queued.delete(device);
      const current = volumeRow(this.host.db, device.info.id) ?? row;
      await this.gated(device, () => this.admit(key, device, source, current));
    });
    this.admissions.set(
      source,
      admission.catch(() => undefined),
    );
    return admission;
  }

  /**
   * Runs `step` as the card's one gate: a re-evaluation meanwhile leaves the card to it, so the
   * gate reads the card's row again after each await.
   */
  private async gated(device: Device, step: () => Promise<void>): Promise<void> {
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
    return (
      this.host.devices.get(key) === device && device.state === 'detected' && !this.host.isStopped()
    );
  }

  /**
   * The add-time gate: an ignored card is left alone, a card sharing a connected card's id is
   * held, any other is opened, checked for camera folders, then started or left waiting (a drop folder
   * polled settling meanwhile shows "Settling…" instead). After each await the gate stops if
   * something else took the card over, and acts on the card's row as it is then, so a PATCH that
   * lands meanwhile wins; `row` (read just before the call) stands in for a row that has gone.
   */
  async admit(key: string, device: Device, source: Source, row: VolumeRow): Promise<void> {
    const { db } = this.host;
    // Queued behind other cards, or reached after an unmount: the card may have moved on, or a stop begun.
    if (!this.stillGating(key, device)) return;
    const rowNow = (): VolumeRow => volumeRow(db, device.info.id) ?? row;
    if (row.ignored) {
      device.state = 'ignored';
      this.host.emit(device);
      return;
    }
    // Mount points and imports are keyed by volume id, so a second card with a connected
    // card's id is never opened. It waits until it is plugged in again.
    const owner = this.ownerOf(key, device.info.id);
    if (owner !== undefined) {
      const warning = duplicateWarning(device, owner);
      device.warning = warning;
      this.wait(device, warning);
      return;
    }
    // Another program holds the camera: it is not opened until a poll finds it free.
    const hold = polledHold(device.info);
    if (hold !== undefined) {
      this.host.fail(device, hold, true);
      return;
    }
    this.host.emit(device);

    let session: SourceSession;
    try {
      session = await this.host.open(device, source);
    } catch (e) {
      if (this.stillGating(key, device)) this.host.fail(device, openFailure(e), isHeld(e));
      return;
    }
    if (!this.stillGating(key, device)) return this.releaseDismissed(key, device);
    const requireDcim = resolveSettings(this.host.settings(), parseRules(rowNow().rules)).general
      .require_dcim;
    let camera: boolean;
    try {
      // Only a source that has camera folders is asked for them (a drop folder or an upload never is).
      camera = !requireDcim || !device.entry.capabilities.cameraFolders || (await session.hasCameraFolders());
    } catch (e) {
      // A camera lists its files to answer; one that cannot is released, not left half-admitted.
      if (!this.stillGating(key, device)) return this.releaseDismissed(key, device);
      this.host.fail(device, openFailure(e), isHeld(e));
      await this.release(device);
      return;
    }
    if (!this.stillGating(key, device)) return this.releaseDismissed(key, device);

    // `reevaluate` leaves a card in the gate to this call, so a settings reload or a PATCH during
    // the open or the camera-folders check is only seen here.
    const current = rowNow();
    if (current.ignored) {
      await this.setIgnored(key, device, source);
      return;
    }
    if (!camera) {
      device.state = 'not_camera';
      this.host.emit(device);
      await this.release(device);
      return;
    }
    // A drop folder that began to settle again while it was gated takes no job and sends nothing:
    // it is admitted once it has settled, at whatever revision that is.
    if (device.info.settling === true) {
      this.host.drops().resettle(device);
      return;
    }
    this.host.notify?.({ name: 'card.detected', at: isoAt(this.host.now()), volume: current });
    await this.startOrWait(device, current);
  }

  /**
   * The gate lost the card while it awaited the open or the camera-folders check: an unmount or any other
   * change left it holding a session nothing will close. A card a job holds, one pulled (the open
   * already undid its mount), one still `detected` (`stop()` began) keep theirs; any other releases it, so
   * the row never stays open while it reads Unmounted.
   */
  private async releaseDismissed(key: string, device: Device): Promise<void> {
    if (this.host.devices.get(key) !== device || device.jobId !== undefined) return;
    if (device.state === 'importing' || device.state === 'detected') return;
    await this.release(device);
  }

  /**
   * Sets the card aside as ignored and unmounts it. The state changes before the unmount awaits,
   * so nothing starts the card meanwhile. A PATCH during the unmount is left to this gate, so the
   * card is gated again on its row as it is once the unmount ends.
   */
  private async setIgnored(key: string, device: Device, source: Source): Promise<void> {
    device.state = 'ignored';
    device.message = undefined;
    this.host.emit(device);
    await this.release(device);
    const row = volumeRow(this.host.db, device.info.id);
    if (row !== undefined && this.host.devices.get(key) === device && device.state === 'ignored') {
      await this.regate(key, device, source, row);
    }
  }

  /**
   * The last gate for an opened camera card: wait for the user, or start an auto-import, by `row`'s
   * rules and the settings of the moment. A card first seen with this plug-in is still new until
   * it has rules.
   */
  async startOrWait(device: Device, row: VolumeRow): Promise<void> {
    const rules = parseRules(row.rules);
    const resolved = resolveSettings(this.host.settings(), rules);
    if (resolved.exporters.length === 0) {
      this.wait(device, 'No exporters enabled');
    } else if (resolved.general.ask_on_new_card && device.isNew && rules === null) {
      this.wait(device, 'New card: set rules or import');
    } else if (resolved.general.auto_import) {
      try {
        device.jobId = await this.host.enqueue(device.info.id, 'auto');
        // The job's own open waits for a drop folder still settling; a manual job has no such mark and imports at once.
        if (device.drop !== undefined) device.drop.autoJob = device.jobId;
        device.state = 'importing';
        this.host.emit(device);
      } catch (e) {
        // The volume's previous job still runs (a re-plugged camera whose uploads go on, a card re-seated while its cancelled job winds
        // down): the card waits and starts when that job ends (`DeviceManager`), instead of ending in error.
        if (e instanceof ConflictError && e.message === JOB_BUSY_MESSAGE) this.wait(device, PREVIOUS_JOB_MESSAGE);
        else this.host.fail(device, messageOf(e));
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
    this.host.emit(device);
  }

  /**
   * Drops the card's session and closes it; a failed close is only logged. True when there was a
   * session and it closed, so the card is unmounted.
   */
  async release(device: Device): Promise<boolean> {
    const session = device.session;
    device.session = undefined;
    if (!session) return false;
    try {
      await session.close();
      return true;
    } catch (e) {
      this.host.log('warn', `unmount of ${device.info.id} failed: ${messageOf(e)}`);
      return false;
    }
  }

  /**
   * Runs the add-time gate again for the connected cards that wait or are ignored (all of them,
   * or the one with volume id `id`), after the settings or a card's row changed. A card
   * ignored now is released; one no longer ignored is opened again; a waiting one starts or
   * waits afresh. Each change is emitted. True when some card's state or message changed.
   */
  async reevaluate(id?: string): Promise<boolean> {
    const targets = [...this.host.devices].filter(([, d]) => id === undefined || d.info.id === id);
    const changed = await Promise.all(
      targets.map(([key, device]) => this.reevaluateOne(key, device)),
    );
    return changed.includes(true);
  }

  async reevaluateOne(key: string, device: Device): Promise<boolean> {
    // A card mid-gate (an overlapping call) is left to that call, so one card never starts twice;
    // after `stop()` no card is opened or started again. An upload is never gated: its job is its own.
    if (this.host.isStopped() || this.gating.has(device) || device.entry.flow === 'upload')
      return false;
    // A card whose eject is under way is not opened or started again; the Unmount re-evaluates it once the eject has answered.
    if (device.ejecting === true) return false;
    if (device.state !== 'waiting' && device.state !== 'ignored') return false;
    const row = volumeRow(this.host.db, device.info.id);
    const source = this.host.sourceOf(device);
    if (row === undefined || source === undefined) return false;
    const before = `${device.state}:${device.message ?? ''}`;
    await this.gated(device, () => this.regate(key, device, source, row));
    return `${device.state}:${device.message ?? ''}` !== before;
  }

  /** `row` is read just before the call; every step that awaits reads it again afterwards. */
  private async regate(key: string, device: Device, source: Source, row: VolumeRow): Promise<void> {
    if (row.ignored) {
      if (device.state !== 'ignored') await this.setIgnored(key, device, source);
    } else if (device.entry.flow === 'drop') {
      await this.host.drops().regate(key, device, source, row);
    } else if (device.state === 'ignored') {
      // `admit` re-checks the card after each await, as on a plug-in.
      device.state = 'detected';
      await this.admit(key, device, source, row);
    } else if (device.session) {
      // A held duplicate has no session; it stays held until it is plugged in again.
      await this.startOrWait(device, row);
    }
  }
}
