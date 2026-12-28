import type { Db, VolumeRow } from '@aim/core/db';
import type { DeviceState, DeviceView, JobStatus } from '@aim/core/events';
import type { NotifyEvent } from '@aim/core/notifications';
import type { Platform } from '@aim/core/platform';
import { CAMERA_BUSY_MESSAGE, CAMERA_UNREACHABLE_MESSAGE, EJECT_IN_USE_MESSAGE, EJECT_IN_USE_MESSAGE_LINUX } from '@aim/core/plugins';
import type { DeviceInfo, EjectResult, Source, SourceSession } from '@aim/core/plugins';
import { parseRules, resolveSettings } from '@aim/core/rules';
import type { CardRules } from '@aim/core/rules';
import type { AppSettings } from '@aim/core/settings';
import { afterAwake } from './awake-timer.ts';
import type { Bus, LogLevel } from './bus.ts';
import { jobLogger } from './context.ts';
import { deviceViews } from './device-views.ts';
import { DropFolders } from './devices-drop.ts';
import type { DropMemory } from './devices-drop.ts';
import { AdmissionGate, PREVIOUS_JOB_MESSAGE, duplicateWarning, isHeld, openFailure, polledHold } from './devices-gate.ts';
import { SessionOpener, keyOf } from './devices-session.ts';
import { ConflictError, NotFoundError, messageOf } from './errors.ts';
import { NO_KEEPERS } from './importer/landing.ts';
import type { Keepers } from './importer/landing.ts';
import { entryOf, isEntry } from './sources/entries.ts';
import { hooksOf } from './sources/hooks.ts';
import type { SourceEntry, SourceList } from './sources/entries.ts';
import { isoAt } from './timing.ts';
import { volumeRow, writeVolume } from './volume-rows.ts';

export interface Device {
  info: DeviceInfo;
  /** The source the card came from, with its instance, name and capabilities (the latest poll's). */
  entry: SourceEntry;
  state: DeviceState;
  message?: string;
  /** The `message` of the last error that was a camera another program holds, or that did not answer (set by `fail`): while the error still reads so, a poll that finds the camera free admits it again, whatever words the message has. */
  holdMessage?: string;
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
  /** The source name the last `device` frame for this card carried (a renamed instance changes `entry.name` in place, so the entry cannot say). */
  announcedName?: string;
  /** When the card was ejected (`now()`), set with the state `ejected`: the row is kept 24 hours from it (`EJECTED_KEEP_MS`). */
  ejectedAt?: number;
  /** The logical time (`DeviceManager.seq`) the eject answered at: a listing begun before it says nothing about whether the card is back. */
  ejectedSeq?: number;
  /**
   * An eject sequence of this card is under way (the Unmount's close and eject, or the finished job's release and eject): a poll that no
   * longer lists it leaves its row alone, and a second Unmount, an Import, a retry, a session open or a re-evaluation are refused or skipped
   * until it has answered.
   */
  ejecting?: boolean;
}

export interface DeviceManagerDeps {
  /** Bare sources (named for their kind, with the capabilities they declare, else none) or entries; a function is asked at every poll, so instances can come and go. */
  sources: SourceList | (() => SourceList);
  db: Db;
  bus: Bus;
  settings: () => AppSettings;
  enqueue: (
    volumeId: string,
    trigger: 'auto' | 'manual',
    opts?: { exporters?: string[] },
  ) => Promise<number>;
  onDeviceRemoved: (jobId: number) => void;
  /** A drop folder's auto job the queue held while the folder settled may start now: the app wakes its queue. */
  onSettled?: () => void;
  notify?: (ev: NotifyEvent) => void;
  /** Whether AIM's own program files have gone (an AppImage closed under the worker): a poll that fails then is logged, not raised. Absent: never. */
  ownFilesGone?: () => boolean;
  now?: () => number;
  log?: (level: LogLevel, line: string) => void;
  /** Schedules a poll's deadline; `setTimeout` when omitted. A test fires it by the `what` label. */
  timer?: PollTimer;
  /** The platform the worker runs on: only the words of a failed eject depend on it (Linux words on `linux`). Absent: the Windows sentences, as they always were. */
  platform?: Platform;
  /**
   * The card's enabled exporter instances that keep bytes, per media kind, by its rules (`keepersOf`): what the after-import step of a
   * drop folder proves each file against. Omitted: no instance keeps bytes, so the step takes nothing.
   */
  keepers?: (rules: CardRules | null) => Keepers;
  /**
   * The destinations a settings repair dropped, by name: while any is listed the after-import step of a drop folder moves and deletes
   * nothing and says why in the job log. Omitted: the step cannot tell, so it takes nothing (fail closed, like `keepers`).
   */
  droppedDestinations?: () => readonly string[];
  /** The cancel signal of a running job, which the after-import step claims destinations for and stops its reads on. Omitted: none. */
  jobSignal?: (jobId: number) => AbortSignal | undefined;
}

/**
 * Runs `fn` after `ms`; the returned function cancels it. `what` names the poll the deadline is on
 * (`the poll of Studio NAS (rclone)`): the real timer ignores it, a test fires the one it wants by it.
 */
export type PollTimer = (fn: () => void, ms: number, what: string) => () => void;

const realTimer: PollTimer = (fn, ms) => {
  const handle = setTimeout(fn, ms);
  handle.unref();
  return () => clearTimeout(handle);
};

/**
 * How long one source's `poll()` may take before the manager gives up on it: longer than
 * the rclone source's 60 s listing bound, which is the slowest answer a source legitimately gives. A
 * source that outlives it fails its poll, and the others' cards stop waiting for it. It is 90 s of awake time, taken in slices of
 * `AWAKE_SLICE_MS`: the time a PC spends asleep is not a hang.
 */
export const POLL_DEADLINE_MS = 90_000;

/**
 * How long `stop()` waits for the poll and the admissions in progress: well inside Docker's 40 s grace, as the drop
 * walker's stop is. A camera listing a phone, or a mount still pending, may take longer than that and is left behind.
 */
export const DEVICES_STOP_CAP_MS = 10_000;

/**
 * How long an ejected card's row stays after its volume has left the poll: until the same key reports media again, which
 * is a new plug, or this long from the eject. In memory only, so a worker restart forgets it.
 */
export const EJECTED_KEEP_MS = 24 * 60 * 60 * 1000;

/**
 * How long a source's `eject` may take before the manager gives up on it and reads it as a throw (the card is never marked safe, a late answer
 * is ignored). Longer than the Windows helper's own bound for an eject: 2 s to lock the volume and 3 s to verify it is gone.
 */
export const EJECT_DEADLINE_MS = 15_000;

/** What a second Unmount, an Import, a retry or a session open says while the card's eject is under way. */
export const UNMOUNTING_MESSAGE = 'Unmount in progress';

/**
 * How long an eject given up on at its deadline blocks a second one if its source never settles it: a source with no bound of its own (a drop-in
 * with `eject`) must not keep a card un-unmountable until the worker restarts. The Windows volumes source settles well inside it (its own bound is
 * a few seconds under `EJECT_DEADLINE_MS`); the hold also ends with the card (`forget`).
 */
export const EJECT_STALL_HOLD_MS = 2 * EJECT_DEADLINE_MS;

/** What the card reads after an eject that did not answer in `EJECT_DEADLINE_MS`: Windows may still be at it, which is not the same as "in use". */
export const EJECT_TIMEOUT_MESSAGE = 'Windows did not finish ejecting this card in time. Try again in a moment.';

/** The same on a Linux worker (`DeviceManagerDeps.platform`): the system's disk service may still be at it. */
export const EJECT_TIMEOUT_MESSAGE_LINUX = 'The system did not finish ejecting this card in time. Try again in a moment.';

/** What an Unmount says while an earlier eject of the same card, given up on at its deadline, has still not answered (a second one would overlap it). */
export const EJECT_STALLED_MESSAGE = 'The last eject of this card has not answered yet. Try again in a moment.';

/** What an Unmount says of a card whose session would not close within `EJECT_DEADLINE_MS`: nothing was ejected. */
export const CLOSE_TIMEOUT_MESSAGE = 'The card could not be released in time. Try again in a moment.';

/** The rejection of `ejectWithin` for an eject that did not answer in time, told apart from one that failed. */
class EjectDeadline extends Error {}

/** What Unmount, an import or a session open says of a card that was ejected: it is no longer there to use. */
export const EJECTED_MESSAGE = 'This card was ejected';

export { ConflictError } from './errors.ts';
export { showsSettling } from './devices-drop.ts';
export { DEVICE_REMOVED } from './devices-session.ts';

/** What an upload's row says until its job starts, when a poll finds it before it was attached. */
const UPLOAD_MESSAGE = 'Upload';

/** The statuses a job's last event carries. */
const ENDED: ReadonlySet<JobStatus> = new Set<JobStatus>(['success', 'partial', 'failed', 'cancelled']);

/** What asking a source to eject a card came to (`DeviceManager.ejectCard`). `gone`: the card left the dashboard meanwhile, so nothing is shown of it. */
type EjectOutcome = { kind: 'ejected' } | { kind: 'refused'; message: string } | { kind: 'unsupported' } | { kind: 'gone' };

/** A device seen in this poll, with the source that reported it. */
interface PolledDevice {
  info: DeviceInfo;
  entry: SourceEntry;
  /** The logical time (`DeviceManager.seq`) the listing was asked for: before an eject's answer, it cannot show the card back. */
  listedAt: number;
}

/** A poll in progress. */
interface Tick {
  /** Settles, never rejecting, once the sources are polled and the device map reconciled. */
  poll: Promise<void>;
  /** Settles once the admissions that poll queued have ended too. */
  done: Promise<void>;
}

/**
 * Set aside because its camera was busy or, for a network camera, did not answer, and no job
 * holds it: a poll that finds it free and answering admits it again.
 */
function heldAside(device: Device): boolean {
  return device.state === 'error' && showsHold(device) && device.jobId === undefined;
}

/** Whether the sentence a device shows is one of a hold: a camera held by a program, or a network camera that does not answer. */
const showsHold = (device: Device): boolean =>
  (device.message !== undefined && device.message === device.holdMessage) || device.message === CAMERA_BUSY_MESSAGE || device.message === CAMERA_UNREACHABLE_MESSAGE;

/**
 * The message a poll's flags put on an idle device: a network camera that does not answer always reads
 * "not reachable"; one that turns busy replaces that message (a free card that turns busy keeps its
 * state and shows the flag). A camera already shown held shows the holder a later poll names, so a change of
 * program or of process shows; a poll that names none leaves the sentence that does.
 */
function flaggedMessage(device: Device, info: DeviceInfo): string | undefined {
  if (info.unreachable === true) return CAMERA_UNREACHABLE_MESSAGE;
  if (info.busy !== true) return undefined;
  if (device.message === CAMERA_UNREACHABLE_MESSAGE) return polledHold(info);
  return showsHold(device) ? info.problem : undefined;
}

/** A finished job's card, read afresh (the state may have moved while a release awaited); an ejected card is a finished one. */
function isFinished(device: Device): boolean {
  return device.state === 'done' || device.state === 'ejected';
}

function defaultLog(level: LogLevel, line: string): void {
  if (level === 'info') console.log(line);
  else console.error(line);
}

/** In-memory model of the plugged-in cards, driven by polling the sources. */
export class DeviceManager {
  private readonly devices = new Map<string, Device>();
  /** The entry made for each bare source, so one source is one entry for the life of the manager. */
  private readonly bare = new WeakMap<Source, SourceEntry>();
  private readonly failingSources = new Set<Source>();
  /**
   * The polls that outlived `POLL_DEADLINE_MS` and have not settled yet, by source: a source is not
   * polled again while its last poll is still out, so a hung one costs the deadline once and not on
   * every tick, and its calls do not pile up.
   */
  private readonly pendingPolls = new Map<Source, Promise<void>>();
  private readonly deps: DeviceManagerDeps;
  private readonly now: () => number;
  private readonly log: (level: LogLevel, line: string) => void;
  private readonly pollTimer: PollTimer;
  /** The cards (by id) whose eject passed `EJECT_DEADLINE_MS` and has not settled since: another eject would overlap it. The value ends that hold's timer. */
  private readonly stalledEjects = new Map<string, () => void>();
  /** Opens the cards' sessions (`devices-session.ts`). */
  private readonly sessions: SessionOpener;
  /** The add-time gate (`devices-gate.ts`): who is queued for admission or in a gate, and what a gate does. */
  private readonly gate: AdmissionGate;
  /** The drop folders' part of the manager: how a folder settles, is gated and remembers its jobs. */
  private readonly drops: DropFolders;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Ends the listener for the volume's last job; set by the constructor, called by `stop()`. */
  private readonly unlisten: () => void;
  private inflight: Tick | null = null;
  /** Set by `stop()` for good: nothing is polled, mounted or enqueued after it. */
  private stopped = false;
  /** A logical clock: every listing is stamped when it is asked for and every eject when it answers, so their order is known without a wall clock. */
  private seq = 0;

  constructor(deps: DeviceManagerDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? defaultLog;
    this.pollTimer = deps.timer ?? realTimer;
    this.sessions = new SessionOpener({ devices: this.devices, log: (level, line) => this.log(level, line) });
    this.gate = new AdmissionGate({
      db: deps.db,
      now: this.now,
      settings: () => deps.settings(),
      notify: (ev) => deps.notify?.(ev),
      enqueue: (volumeId, trigger) => deps.enqueue(volumeId, trigger),
      devices: this.devices,
      sourceOf: (device) => device.entry.source,
      isStopped: () => this.stopped,
      emit: (device) => this.emitDevice(device),
      fail: (device, message, held) => this.fail(device, message, held),
      open: (device, source) => this.sessions.openOnce(device, source),
      log: (level, line) => this.log(level, line),
      drops: () => this.drops,
    });
    this.drops = new DropFolders({
      db: deps.db,
      now: this.now,
      put: (key, device) => {
        this.devices.set(key, device);
      },
      recordVolume: (device) => this.recordVolume(device),
      settled: () => deps.onSettled?.(),
      emit: (device) => this.emitDevice(device),
      log: (jobId, level, line) => jobLogger(deps.db, deps.bus, jobId, () => new Date(this.now()))(level, line),
      note: (level, line) => this.log(level, line),
      gate: this.gate,
      keepers: (rules) => deps.keepers?.(rules) ?? NO_KEEPERS,
      // Fail closed, like the keepers: without the check the step cannot tell a dropped destination from none, so it ends in "the files stay".
      droppedDestinations: () => {
        if (deps.droppedDestinations === undefined) throw new Error('the settings were not checked for a dropped destination');
        return deps.droppedDestinations();
      },
      jobSignal: (jobId) => deps.jobSignal?.(jobId),
    });
    // A card waiting for its volume's previous job starts when that job's terminal event comes: the queue has taken it off its
    // running list by then.
    this.unlisten = deps.bus.on((e) => {
      if (e.type === 'job' && ENDED.has(e.job.status)) this.previousJobEnded(e.job.volume_id);
    });
  }

  /**
   * Whether the queue must keep the queued job `jobId` of `volumeId` waiting: an auto drop job while its folder is settling.
   * The queue asks before it starts a job; a job held this way holds no slot.
   */
  holdsJob(volumeId: string, jobId: number): boolean {
    const device = this.get(volumeId);
    return device?.entry.flow === 'drop' && this.drops.holdsAuto(device, jobId);
  }

  /** Waiting for its volume's previous job, and not in a gate: it starts when that job is gone. */
  private waitsForPreviousJob(device: Device): boolean {
    return device.state === 'waiting' && device.message === PREVIOUS_JOB_MESSAGE && !this.gate.isGating(device);
  }

  /** The card of `device` waiting for its previous job is gated again, and starts if the volume is free. */
  private retryPrevious(device: Device): Promise<void> {
    return this.gate
      .reevaluateOne(keyOf(device.info), device)
      .then(() => undefined)
      .catch((e: unknown) => this.log('error', `starting ${device.info.id} after its previous job failed: ${messageOf(e)}`));
  }

  /** A job of `volumeId` ended: a card of that volume waiting for it is tried at once (a poll tick tries it too). */
  private previousJobEnded(volumeId: string): void {
    const device = this.get(volumeId);
    if (device !== undefined && this.waitsForPreviousJob(device)) void this.retryPrevious(device);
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

  /** A source that failed and was then retired (its instance removed or rebuilt) is not kept in the failing set or the pending polls. */
  private forgetRetiredSources(entries: readonly SourceEntry[]): void {
    for (const source of this.failingSources) if (!entries.some((e) => e.source === source)) this.failingSources.delete(source);
    for (const source of this.pendingPolls.keys()) if (!entries.some((e) => e.source === source)) this.pendingPolls.delete(source);
  }

  /** Polls the sources and reconciles the map; returns the admissions it queued. */
  private async poll(): Promise<Array<Promise<void>>> {
    const present = new Map<string, PolledDevice>();
    const entries = this.entries();
    this.forgetRetiredSources(entries);
    // In turn by design, so S9382 (await in a loop) is waived: block and PTP both touch USB, and `present` fills in order.
    for (const entry of entries) await this.pollSource(entry, present); // NOSONAR

    await this.removeGone(present, entries);
    const admitted: Array<Promise<void>> = [];
    for (const [key, { info, entry }] of present) {
      if (this.staleForEjected(key, info)) continue;
      const known = this.devices.get(key);
      const admission = known ? this.refresh(key, known, info, entry) : this.handleAdded(key, info, entry);
      if (admission !== undefined) admitted.push(admission);
    }
    // Every tick tries the cards waiting for their previous job, so an end event that was missed never strands one.
    for (const device of this.devices.values()) if (this.waitsForPreviousJob(device)) admitted.push(this.retryPrevious(device));
    return admitted;
  }

  /**
   * Removals go first, so an added card is never compared with one that has already left. A different card on a known key (a reader
   * slot swapped within one poll) is a removal of the old card here and an add of the new one after. handleRemoved deletes from the
   * map, so this walks a snapshot of it. An ejected card is not removed by a poll that no longer lists it (see `ejectedGone`), and a
   * card whose eject is in flight is not removed for being absent: the eject's answer decides what its row reads.
   */
  private async removeGone(present: Map<string, PolledDevice>, entries: readonly SourceEntry[]): Promise<void> {
    const snapshot = [...this.devices];
    for (const [key, d] of snapshot) {
      if (d.state === 'ejected') {
        if (this.ejectedGone(d, key, present, entries)) this.forget(key, d);
      } else if (d.ejecting !== true || present.has(key)) {
        // The sources are polled in turn and a removal closes a session, so the removals wait for each other.
        if (present.get(key)?.info.id !== d.info.id) await this.handleRemoved(key, d); // NOSONAR
      }
    }
  }

  /**
   * An ejected card's row goes when a poll lists a volume at its key (a card, the same or another, in the slot again: a new plug) or with
   * its id (the same card back under another key), or once `EJECTED_KEEP_MS` have passed since the eject, or when its source instance is
   * no longer in the settings (compared by instance id: a settings change rebuilds an entry and must not drop the row); a poll that lists
   * nothing keeps it. Nothing is closed or unmounted: the card was released before it was ejected.
   */
  private ejectedGone(device: Device, key: string, present: Map<string, PolledDevice>, entries: readonly SourceEntry[]): boolean {
    if (!entries.some((e) => e.instance === device.entry.instance)) return true;
    // Only a listing asked for after the eject answered can show the card back: an older one still saw the volume the eject was removing.
    const after = (p: PolledDevice): boolean => device.ejectedSeq === undefined || p.listedAt > device.ejectedSeq;
    const here = present.get(key);
    if ((here !== undefined && after(here)) || [...present.values()].some((p) => after(p) && p.info.id === device.info.id)) return true;
    return device.ejectedAt === undefined || this.now() - device.ejectedAt >= EJECTED_KEEP_MS;
  }

  /** A listing that is left over for an ejected row after `removeGone` (it was begun before the eject answered): it adds and refreshes nothing. */
  private staleForEjected(key: string, info: DeviceInfo): boolean {
    return [...this.devices.values()].some((d) => d.state === 'ejected' && (keyOf(d.info) === key || d.info.id === info.id));
  }

  /**
   * Takes a connected card's polled info; a change of `busy` alone is announced. A camera held busy
   * that the poll finds free is detected again as if just plugged in: its row is written now
   * and it is queued for the add-time gate, which keeps `isNew` from the plug-in.
   */
  private refresh(key: string, device: Device, info: DeviceInfo, entry: SourceEntry): Promise<void> | undefined {
    const { source } = entry;
    device.entry = entry;
    this.announceRename(device);
    if (entry.flow === 'drop') return this.drops.refresh(key, device, info, source);
    const flagChanged = (device.info.busy === true) !== (info.busy === true) || (device.info.unreachable === true) !== (info.unreachable === true);
    device.info = info;
    device.seenAt = this.now();
    const flagged = info.busy === true || info.unreachable === true;
    if (!flagged && heldAside(device) && !this.gate.isGating(device)) {
      device.state = 'detected';
      device.message = undefined;
      return this.gate.admitLater(key, device, source, this.recordVolume(device));
    }
    const message = flaggedMessage(device, info);
    if (message !== undefined && device.message !== message && this.idle(device)) {
      this.fail(device, message, true);
      // A camera that waited with its session open and stopped answering lets the session go,
      // so the poll that finds it answering admits it afresh instead of leaving a session on a dead link.
      return device.session === undefined || message !== CAMERA_UNREACHABLE_MESSAGE
        ? undefined
        : this.gate.release(device).then(() => undefined);
    }
    if (flagChanged) this.emitDevice(device);
    return undefined;
  }

  /** A renamed source instance shows its new name on the cards it owns at once, not at their next change. */
  private announceRename(device: Device): void {
    if (device.announcedName !== undefined && device.announcedName !== device.entry.name) this.emitDevice(device);
  }

  /** Not importing, not holding a job, and not in or queued for its add-time gate: nothing else is deciding the card's state. */
  private idle(device: Device): boolean {
    return device.state !== 'importing' && device.jobId === undefined && !this.gate.holds(device);
  }

  /** The sources to poll now, each as an entry (a bare source gets the same one every time). */
  private entries(): SourceEntry[] {
    const list = typeof this.deps.sources === 'function' ? this.deps.sources() : this.deps.sources;
    return list.map((item) => this.entryFor(item));
  }

  private entryFor(item: Source | SourceEntry): SourceEntry {
    if (isEntry(item)) return item;
    let entry = this.bare.get(item);
    if (entry === undefined) {
      entry = entryOf(item);
      this.bare.set(item, entry);
    }
    return entry;
  }

  /**
   * Records what the entry's source reports in `present`. A source that fails is logged and raises one
   * `system.error` for the streak, and never stops the others; its cards are kept. A failure after AIM's own
   * program files have gone (`ownFilesGone`: AIM is being closed) is written to the log only.
   */
  private async pollSource(entry: SourceEntry, present: Map<string, PolledDevice>): Promise<void> {
    const { source } = entry;
    const listedAt = ++this.seq;
    // Its last poll is still out: still failing, its cards kept, and no second call or error.
    if (this.pendingPolls.has(source)) {
      this.keepCards(entry, present);
      return;
    }
    let infos: DeviceInfo[];
    try {
      this.tellSessions(entry);
      infos = await this.withinDeadline(source.poll(), entry);
    } catch (e) {
      if (!this.failingSources.has(source)) {
        this.failingSources.add(source);
        if (this.deps.ownFilesGone?.() === true) {
          // AIM is being closed (an AppImage's mount went under the worker): nothing is wrong with the source, so the log is all it gets.
          this.log('warn', `device poll failed (${source.kind}) after AIM's own files went (AIM is closing): ${messageOf(e)}`);
        } else {
          this.log('error', `device poll failed (${source.kind}): ${messageOf(e)}`);
          this.deps.notify?.({ name: 'system.error', at: isoAt(this.now()), message: `Source "${entry.name}" (${source.kind}) failed to poll: ${messageOf(e)}` });
        }
      }
      this.keepCards(entry, present);
      return;
    }
    this.failingSources.delete(source);
    for (const found of infos) {
      // The instance that was polled owns the card, whatever the source wrote.
      const info = found.sourceInstance === entry.instance ? found : { ...found, sourceInstance: entry.instance };
      present.set(keyOf(info), { info, entry, listedAt });
    }
  }

  /** What this source reported before; a failed poll is not a removal. */
  private keepCards(entry: SourceEntry, present: Map<string, PolledDevice>): void {
    for (const [key, d] of this.devices) {
      // An ejected card is not on the volume any more: a failed poll must not read as media at its key (a new plug).
      if (d.entry.source === entry.source && d.state !== 'ejected') present.set(key, { info: d.info, entry, listedAt: this.seq });
    }
  }

  /**
   * `poll`, or a rejection once `POLL_DEADLINE_MS` has passed: a source whose poll hangs fails like one
   * whose poll throws. The poll going on in the background settles into nothing.
   */
  private withinDeadline(poll: Promise<DeviceInfo[]>, entry: SourceEntry): Promise<DeviceInfo[]> {
    let cancel: (() => void) | undefined;
    const settled = poll.then(
      () => undefined,
      () => undefined,
    );
    const late = new Promise<never>((_, reject) => {
      // In slices of awake time: a PC that slept through the poll does not make it a hang.
      cancel = afterAwake(
        this.pollTimer,
        () => {
          // The poll goes on in the background: the source is left alone until it settles.
          const { source } = entry;
          this.pendingPolls.set(source, settled);
          void settled.then(() => {
            if (this.pendingPolls.get(source) === settled) this.pendingPolls.delete(source);
          });
          reject(new Error(`the source did not answer within ${POLL_DEADLINE_MS / 1000} s`));
        },
        POLL_DEADLINE_MS,
        `the poll of ${entry.name} (${entry.source.kind})`,
      );
    });
    return Promise.race([poll, late]).finally(() => cancel?.());
  }

  /**
   * Tells the source, before it is polled, which of its cards hold a session only because they wait for
   * the user: a network camera in that state can be asked again, and one that stopped answering has its
   * session released.
   */
  private tellSessions(entry: SourceEntry): void {
    const { sessionIdle } = hooksOf(entry.source);
    for (const d of this.devices.values()) {
      if (d.entry.source !== entry.source) continue;
      sessionIdle(d.info, d.session !== undefined && d.state === 'waiting' && d.jobId === undefined && !this.gate.holds(d));
    }
  }

  private updateWarnings(): void {
    const byId = new Map<string, Device[]>();
    for (const d of this.devices.values()) byId.set(d.info.id, [...(byId.get(d.info.id) ?? []), d]);
    for (const d of this.devices.values()) {
      const sharing = (byId.get(d.info.id) ?? []).filter((other) => other !== d);
      // Names the instance that has the id when it is not this card's own.
      const other = sharing.find((x) => x.entry.instance !== d.entry.instance) ?? sharing[0];
      const warning = other === undefined ? undefined : duplicateWarning(d, other);
      if (d.warning === warning) continue;
      d.warning = warning;
      this.emitDevice(d);
    }
  }

  /** Takes a card the poll found at `key`; returns its queued admission, if it gets one now. */
  private handleAdded(key: string, info: DeviceInfo, entry: SourceEntry): Promise<void> | undefined {
    if (entry.flow === 'upload') {
      this.addUngated(key, info, entry, UPLOAD_MESSAGE);
      return undefined;
    }
    if (entry.flow === 'drop') return this.drops.add(key, info, entry);
    const { source } = entry;
    const device: Device = { info, entry, state: 'detected', seenAt: this.now(), isNew: false };
    this.devices.set(key, device);
    // A busy camera's ID may stand in for a serial number it has not given yet, so it gets no row
    // until it is admitted free; it is not opened meanwhile.
    const hold = polledHold(info);
    if (hold !== undefined) {
      this.fail(device, hold, true);
      return undefined;
    }
    return this.gate.admitLater(key, device, source, this.recordVolume(device));
  }

  /**
   * A device no poll found: the upload source's card, added as `waiting` with `message` and
   * recorded (a row, `last_seen`), synchronously, so a poll in the same tick refreshes rather than
   * admits it. ConflictError when the id is connected.
   */
  attach(info: DeviceInfo, source: Source | SourceEntry, message: string): VolumeRow {
    if (this.get(info.id) !== undefined) throw new ConflictError(`${info.id} is already connected`);
    const entry = this.entries().find((e) => e.source === (isEntry(source) ? source.source : source)) ?? this.entryFor(source);
    return this.addUngated(keyOf(info), { ...info, sourceInstance: entry.instance }, entry, message);
  }

  /**
   * An upload's card: never gated (no open, no camera-folders check, no auto-import); its job is started by
   * the upload itself. Its row is written now, keeping an existing nickname.
   */
  private addUngated(key: string, info: DeviceInfo, entry: SourceEntry, message: string): VolumeRow {
    const device: Device = { info, entry, state: 'waiting', message, seenAt: this.now(), isNew: false };
    this.devices.set(key, device);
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
   * or the one with volume id `id`), after the settings or a card's row changed. True when
   * some card's state or message changed.
   */
  reevaluate(id?: string): Promise<boolean> {
    return this.gate.reevaluate(id);
  }

  /**
   * Takes every drop folder off the dashboard, with the revision it acted on, as if its folder had
   * gone (the test reset): the next poll treats what the drop folder holds as new.
   */
  async forgetDrops(): Promise<void> {
    const drops = [...this.devices].filter(([, d]) => d.entry.flow === 'drop');
    await Promise.all(drops.map(([key, device]) => this.handleRemoved(key, device)));
  }

  private fail(device: Device, message: string, held = false): void {
    device.state = 'error';
    device.message = message;
    device.holdMessage = held ? message : undefined;
    this.emitDevice(device);
  }

  private async handleRemoved(key: string, device: Device): Promise<void> {
    // A job still reading the card fails with it; one that only reads its local copies finishes.
    if (device.state === 'importing' && device.jobId !== undefined && device.releasedBy !== device.jobId) {
      this.deps.onDeviceRemoved(device.jobId);
    }
    const { source } = device.entry;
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
      if (!skipForce && device.entry.capabilities.mounts) await source.forceUnmount?.(device.info.id);
    } catch {
      // ignored
    }
    this.forget(key, device);
  }

  /** Takes the card off the dashboard. */
  private forget(key: string, device: Device): void {
    this.devices.delete(key);
    // An eject given up on belongs to the card that was there: a card plugged back in is a new one and may be unmounted at once, and the old hold's timer
    // is ended so that it cannot clear the block of a new card's stalled eject.
    this.stalledEjects.get(device.info.id)?.();
    this.stalledEjects.delete(device.info.id);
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
    this.unlisten();
    let cancel: () => void = () => {};
    const late = new Promise<false>((resolve) => {
      cancel = this.pollTimer(() => resolve(false), DEVICES_STOP_CAP_MS, 'the shutdown of the devices');
    });
    const ended = await Promise.race([this.settled().then(() => true), late]).finally(() => cancel());
    if (!ended) this.log('warn', `devices: admissions still running after ${DEVICES_STOP_CAP_MS / 1000} s, shutting down anyway`);
  }

  /** The poll in progress, then the admissions queued so far, have ended; never rejects. */
  private async settled(): Promise<void> {
    await this.inflight?.poll;
    await this.gate.admitted().catch(() => undefined);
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
   * opens its card here, so a drop folder's revision is taken now: what lands later is
   * the next walk's change.
   */
  async openSession(id: string): Promise<SourceSession> {
    const device = this.require(id);
    if (device.state === 'ejected') throw new ConflictError(EJECTED_MESSAGE);
    if (device.ejecting === true) throw new ConflictError(UNMOUNTING_MESSAGE);
    if (device.entry.flow === 'drop') this.drops.opened(device);
    if (device.session) return device.session;
    try {
      return await this.sessions.openOnce(device, device.entry.source);
    } catch (e) {
      // A card pulled meanwhile is gone from the dashboard; it is not brought back as an error.
      if (this.sessions.isConnected(device)) this.fail(device, openFailure(e), isHeld(e));
      throw e;
    }
  }

  /**
   * Unmount: closes the card's session; for a source that can eject, then asks it to. Ejected: the row reads `ejected` and
   * stays. Refused (or a throw, or an eject that does not answer in time): the card keeps its state and shows the source's message, and is
   * never marked safe. A source that cannot eject this card, or has no `eject`, leaves it `done` and "Unmounted" as always. A session that
   * will not close is no eject. For a source that ejects the whole sequence is exclusive: the card is `ejecting` from the first line, so a
   * second Unmount, an Import or a retry is refused until the first has answered, and the first alone decides the row.
   */
  async unmount(id: string): Promise<void> {
    const device = this.require(id);
    if (device.state === 'importing') throw new ConflictError('Import in progress');
    if (device.state === 'ejected') throw new ConflictError(EJECTED_MESSAGE);
    if (device.ejecting === true) throw new ConflictError(UNMOUNTING_MESSAGE);
    const ejectable = typeof device.entry.source.eject === 'function';
    // The add-time gate is still opening the card: an eject would race its session (a source that cannot eject is unmounted as ever).
    if (ejectable && device.state === 'detected') throw new ConflictError('Card is still being detected');
    if (ejectable && this.stalledEjects.has(device.info.id)) throw new ConflictError(EJECT_STALLED_MESSAGE);
    if (ejectable) device.ejecting = true;
    const before = device.state;
    const outcome = await this.closeAndEject(device, ejectable);
    if (outcome.kind === 'gone') return;
    if (outcome.kind === 'refused') {
      // Only a row nothing else has moved on in the meantime reads the refusal.
      if (device.state === before) device.message = outcome.message;
    } else if (outcome.kind === 'unsupported') {
      device.state = 'done';
      device.message = 'Unmounted';
    }
    this.emitDevice(device);
    // A re-evaluation skipped while the eject ran (an Ignore, an un-ignore, a settings reload) is made up for now.
    if (ejectable && outcome.kind === 'refused') await this.regateAfterEject(device);
  }

  /**
   * Closes the card's session, then asks its source to eject it. The close is bounded while the card is `ejecting` (a close that never answers
   * would hold every other command off it for ever); whatever comes back (an answer, a throw, a source that changed to one that cannot eject
   * meanwhile) the card is not ejecting any more.
   */
  private async closeAndEject(device: Device, ejectable: boolean): Promise<EjectOutcome> {
    try {
      const session = device.session;
      device.session = undefined;
      if (session !== undefined) await (ejectable ? this.closeWithin(session, device.info.id) : session.close());
      return await this.ejectCard(device);
    } finally {
      device.ejecting = false;
    }
  }

  /** The gate's re-evaluation of a card whose eject was refused; a failure is only logged. */
  private async regateAfterEject(device: Device): Promise<void> {
    try {
      await this.gate.reevaluateOne(keyOf(device.info), device);
    } catch (e) {
      this.log('error', `re-evaluating ${device.info.id} after its eject failed: ${messageOf(e)}`);
    }
  }

  /** What a card reads when its source's eject threw or ran past the deadline. */
  private ejectFailureMessage(error: unknown): string {
    const timedOut = error instanceof EjectDeadline;
    if (this.deps.platform === 'linux') return timedOut ? EJECT_TIMEOUT_MESSAGE_LINUX : EJECT_IN_USE_MESSAGE_LINUX;
    return timedOut ? EJECT_TIMEOUT_MESSAGE : EJECT_IN_USE_MESSAGE;
  }

  /**
   * Asks the card's source to eject it, once its session is closed; the caller has set `ejecting`, and this clears it in the turn the
   * answer comes back in. A source without `eject` is `unsupported`; so is one that says so. A throw, and an answer later than
   * `EJECT_DEADLINE_MS`, are `refused`. The state `ejected` is set here, in that same turn, so no poll can read the card absent in
   * between; a card that left the dashboard while the eject ran is not brought back (`gone`).
   */
  private async ejectCard(device: Device): Promise<EjectOutcome> {
    const { source } = device.entry;
    if (typeof source.eject !== 'function') {
      // The source was replaced by one that cannot eject while the caller set `ejecting` (a settings change mid-Unmount): nothing is left to wait for.
      device.ejecting = false;
      return { kind: 'unsupported' };
    }
    device.ejecting = true;
    let result: EjectResult;
    try {
      result = await this.ejectWithin(source, device.info.id);
    } catch (e) {
      this.log('warn', `eject of ${device.info.id} failed: ${messageOf(e)}`);
      result = { ejected: false, reason: 'in_use', message: this.ejectFailureMessage(e) };
    }
    device.ejecting = false;
    if (!this.sessions.isConnected(device)) return { kind: 'gone' };
    if (result.ejected) {
      device.state = 'ejected';
      device.message = undefined;
      device.ejectedAt = this.now();
      device.ejectedSeq = ++this.seq;
      return { kind: 'ejected' };
    }
    return result.reason === 'unsupported' ? { kind: 'unsupported' } : { kind: 'refused', message: result.message };
  }

  /**
   * `source.eject(id)`, or an `EjectDeadline` rejection once `EJECT_DEADLINE_MS` has passed; an answer after that is dropped, a late rejection
   * handled. The card is in `stalledEjects` from the deadline until the call settles, so no second eject overlaps it.
   */
  private ejectWithin(source: Source, id: string): Promise<EjectResult> {
    let cancel: (() => void) | undefined;
    const asked = Promise.resolve().then(() => source.eject?.(id) ?? Promise.reject(new Error('the source cannot eject')));
    void asked.catch(() => undefined);
    const late = new Promise<never>((_, reject) => {
      cancel = this.pollTimer(
        () => {
          this.holdStalled(id, asked);
          reject(new EjectDeadline(`the source did not answer the eject within ${EJECT_DEADLINE_MS / 1000} s`));
        },
        EJECT_DEADLINE_MS,
        `the eject of ${id}`,
      );
    });
    return Promise.race([asked, late]).finally(() => cancel?.());
  }

  /** Blocks a second eject of the card `id` until `asked` settles, but never longer than `EJECT_STALL_HOLD_MS` (and `forget` ends it with the card). */
  private holdStalled(id: string, asked: Promise<unknown>): void {
    let cancel: () => void = () => undefined;
    // Only the hold that is current for the card ends the block: the answer of an earlier card's call, after `forget`, must not clear a newer one.
    const release = (): void => {
      cancel();
      if (this.stalledEjects.get(id) === cancel) this.stalledEjects.delete(id);
    };
    cancel = this.pollTimer(release, EJECT_STALL_HOLD_MS, `the stalled eject of ${id}`);
    this.stalledEjects.set(id, cancel);
    asked.then(release, release);
  }

  /** `session.close()`, or a `ConflictError` once `EJECT_DEADLINE_MS` has passed (the close is left to end on its own, a late rejection handled). */
  private closeWithin(session: SourceSession, id: string): Promise<void> {
    let cancel: (() => void) | undefined;
    const closing = session.close();
    void closing.catch(() => undefined);
    const late = new Promise<never>((_, reject) => {
      cancel = this.pollTimer(() => reject(new ConflictError(CLOSE_TIMEOUT_MESSAGE)), EJECT_DEADLINE_MS, `closing the card ${id}`);
    });
    return Promise.race([closing, late]).finally(() => cancel?.());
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
   * card is no longer new, so `ask_on_new_card` has asked once.
   */
  jobStarted(volumeId: string, jobId: number): void {
    const device = this.get(volumeId); // the card may have been pulled while the job was queued
    if (!device) return;
    device.jobId = jobId;
    device.state = 'importing';
    device.message = undefined;
    if (device.entry.flow === 'drop') this.drops.jobStarted(device);
    device.isNew = false;
    this.emitDevice(device);
  }

  /**
   * The job importing the card reads nothing more from it: what it still exports reads local
   * copies, or a camera's downloads have ended. Pulling the card then lets the job finish instead
   * of failing it. Ignored unless that job is the card's.
   */
  cardReleased(volumeId: string, jobId: number): void {
    const device = this.get(volumeId);
    if (device?.jobId !== jobId) return;
    device.releasedBy = jobId;
  }

  /** `retryOf`: the job a retry job retries, as the queue holds it; absent for any other job. */
  async jobFinished(volumeId: string, status: JobStatus, message?: string, opts: { retryOf?: number; removed?: boolean; stopped?: boolean } = {}): Promise<void> {
    const device = this.get(volumeId); // the runner reports 'Device removed' after the entry is gone
    if (!device) return;
    let state: DeviceState;
    if (status === 'success' || status === 'partial' || status === 'cancelled') state = 'done';
    else if (status === 'failed') state = 'error';
    else return;
    hooksOf(device.entry.source).jobEnded(device.info, status);
    // An upload's row exists only while its job runs; it has nothing to release and is never
    // "Safe to remove".
    if (device.entry.flow === 'upload') {
      this.forget(keyOf(device.info), device);
      return;
    }
    if (device.entry.flow === 'drop') {
      await this.drops.finish(device, { state, status, message, retried: opts.retryOf, jobId: device.jobId, removed: opts.removed, stopped: opts.stopped });
      return;
    }
    device.jobId = undefined;
    device.state = state;
    device.message = message;

    const row = volumeRow(this.deps.db, volumeId);
    const resolved = resolveSettings(this.deps.settings(), parseRules(row?.rules));
    const { removable } = device.entry.capabilities;
    const safe = await this.releaseAfterJob(device, resolved.general.unmount_when_done, message);
    if (removable && safe && isFinished(device) && row) {
      this.deps.notify?.({ name: 'card.removable', at: isoAt(this.now()), volume: row });
    }
    this.emitDevice(device);
  }

  /**
   * What a finished job does with its card: "Safe to remove" once the device is released, a card only once this finish actually
   * unmounted it, a camera after every finished job as its session has nothing to unmount. A source that can eject is asked to only
   * with "Unmount when done" on, only for a card that finished, and only once nothing of AIM holds the volume: its session
   * closed now, or already. Ejected is what makes it safe to remove; a refusal is not, and its message joins the job's. True when the
   * card is safe to remove.
   */
  private async releaseAfterJob(device: Device, unmountWhenDone: boolean, message: string | undefined): Promise<boolean> {
    const { camera } = device.entry.capabilities;
    const hadSession = device.session !== undefined;
    // The eject sequence starts here, before the release awaits, so a user's Unmount meanwhile is refused instead of racing it.
    const ejectable = typeof device.entry.source.eject === 'function' && unmountWhenDone && isFinished(device) && device.ejecting !== true;
    // An eject given up on is still out: a second would overlap it, and the card is not known to be safe to remove.
    const stalled = ejectable && this.stalledEjects.has(device.info.id);
    const mayEject = ejectable && !stalled;
    if (mayEject) device.ejecting = true;
    const released = (camera || unmountWhenDone) && (await this.releaseForJob(device, mayEject));
    const safe = camera || released;
    if (stalled) {
      device.message = message === undefined ? EJECT_STALLED_MESSAGE : `${message}. ${EJECT_STALLED_MESSAGE}`;
      return false;
    }
    if (!mayEject) return safe;
    // Read afresh: the state may have moved while the release awaited. A session that would not close is no eject.
    const holdsNothing = released || !hadSession;
    if (!isFinished(device) || !holdsNothing) {
      device.ejecting = false;
      return safe;
    }
    const outcome = await this.ejectCard(device);
    if (outcome.kind === 'refused') device.message = message === undefined ? outcome.message : `${message}. ${outcome.message}`;
    return outcome.kind === 'ejected' || (outcome.kind === 'unsupported' && safe);
  }

  /** The release after a job: bounded when an eject follows (`releaseWithin`); a throw clears the eject window the caller opened. */
  private async releaseForJob(device: Device, ejecting: boolean): Promise<boolean> {
    try {
      return await (ejecting ? this.releaseWithin(device) : this.gate.release(device));
    } catch (e) {
      device.ejecting = false;
      throw e;
    }
  }

  /** `gate.release(device)` for a card that is `ejecting`, bounded like the eject: a session that will not close in time is a card that was not released (false). */
  private releaseWithin(device: Device): Promise<boolean> {
    let cancel: (() => void) | undefined;
    const releasing = this.gate.release(device);
    void releasing.catch(() => undefined);
    const late = new Promise<boolean>((resolve) => {
      cancel = this.pollTimer(() => resolve(false), EJECT_DEADLINE_MS, `closing the card ${device.info.id}`);
    });
    return Promise.race([releasing, late]).finally(() => cancel?.());
  }

  /**
   * Forget history for a drop folder: with its stored fingerprint gone, its revisions are
   * forgotten too, so the next poll admits it as new and its job imports it in full. A job running
   * keeps the revision it opened at.
   */
  forgetDrop(id: string): void {
    const device = this.get(id);
    if (device?.entry.flow === 'drop') this.drops.forget(device);
  }

  hasExportersEnabled(): boolean {
    return this.deps.settings().exporters.some((e) => e.enabled);
  }

  private emitDevice(device: Device): void {
    const [view] = deviceViews(this.deps.db, [device]);
    if (!view) return;
    device.announcedName = view.sourceName;
    this.deps.bus.emit({ type: 'device', device: view });
  }
}
