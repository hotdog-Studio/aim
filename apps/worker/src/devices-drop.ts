import { eq } from 'drizzle-orm';
import { jobFiles, volumes } from '@aim/core/db';
import type { Db, JobFileRow, VolumeRow } from '@aim/core/db';
import { parseRevision, revisionOf } from '@aim/core/drop';
import type { DropStateInput } from '@aim/core/drop';
import type { DeviceState, JobStatus } from '@aim/core/events';
import type { DeviceInfo, Source } from '@aim/core/plugins';
import { parseRules } from '@aim/core/rules';
import type { CardRules } from '@aim/core/rules';
import type { Device } from './devices.ts';
import { withVerifiedLanding } from './importer/landing.ts';
import type { Keepers } from './importer/landing.ts';
import { ClaimKeys, DestinationClaims } from './exporters/claims.ts';
import path from 'node:path';
import type { DropDeviceInfo } from './sources/drop.ts';
import type { SourceEntry } from './sources/entries.ts';
import { parseDropState } from './drop-state.ts';
import type { LogLevel } from './bus.ts';
import { messageOf } from './errors.ts';
import { USER_CANCEL } from './jobs.ts';
import { dropSourceOf, listsGroups, locatesFiles, reached } from './sources/after-import.ts';
import type { AfterImportOutcome, AfterImportRow } from './sources/after-import.ts';
import { isoAt } from './timing.ts';
import { volumeRow } from './volume-rows.ts';

/** What a drop folder's row says while its fingerprint has not held for `drop_settle_s` (spec: Drop source). */
export const SETTLING_MESSAGE = 'Settling…';

/** A drop folder that shows "Settling…": Import ▾ imports it at once (spec: Drop source, Settling). */
export function showsSettling(device: Device): boolean {
  return device.entry.flow === 'drop' && device.state === 'detected' && device.message === SETTLING_MESSAGE;
}

/** What the device manager remembers of a drop folder (`Device.drop`). */
export interface DropMemory {
  /**
   * The revision the manager last acted on: sent through the gate, found imported (R279), or
   * finished a job at (R284). A settled poll at this revision never admits the folder again.
   */
  actedRevision?: string;
  /** The revision when its job opened it (R278): the fingerprint the job's finish stores. */
  jobRevision?: string;
  /** What the folder showed at `actedRevision` before it began to settle again. */
  beforeSettling?: { state: DeviceState; message?: string };
  /**
   * Its latest finished job with a revision (a cancelled one aside), the revision its files stand
   * for and the job it retried, if it was a retry, while this process knows it: what a retry of that
   * job, or of the job it retried, stores when it succeeds (R308, R312, R350).
   */
  lastJob?: { id: number; revision: string; retryOf?: number };
  /**
   * While a done folder shows the source's note (a folder that keeps receiving files, "Receiving —
   * 0 ready, 2 settling"): the message the note replaced, given back when the note ends.
   */
  annotated?: { message?: string };
  /**
   * The job the gate enqueued for the folder as an auto import: the queue keeps it waiting, as `queued`, while the folder is
   * settling (`holdsAuto`, D6, R806). A manual job (Import ▾ during "Settling…") and a retry are never this one and import at once.
   */
  autoJob?: number;
  /** The auto job whose first hold wrote its job-log line (once per job). */
  heldLogged?: number;
}

/** How many sidecars the step names when it says why their clips stay. */
const UNPROVEN_LINES = 10;

/** How many dropped destinations the hold line names before "and N more". */
const DROPPED_NAMED = 3;

/**
 * The job-log line of a step that is held because a settings repair dropped a destination (D58): the files were proven only against the
 * destinations that survived, so none may leave the folder until the owner saves Settings again.
 */
function heldLine(dropped: readonly string[]): string {
  const shown = dropped.slice(0, DROPPED_NAMED).join(', ');
  const more = dropped.length > DROPPED_NAMED ? ` and ${dropped.length - DROPPED_NAMED} more` : '';
  const which = dropped.length === 1 ? 'a destination was' : 'destinations were';
  return `After import: the files stay until Settings are saved, because ${which} dropped from the settings: ${shown}${more}`;
}

/** The job-log line of an auto job's first hold: why it is not starting (R829's companion, the review's Minor 3). */
export const HELD_LOG_LINE = 'Waiting for the drop folder to settle';

/** How a drop folder's job ended: the device's new state and the job's message; `retried`, the job a retry retries; `jobId`, the job that ended (its rows say which files landed). */
export interface DropJobEnd {
  state: DeviceState;
  status: JobStatus;
  message?: string;
  retried?: number;
  jobId?: number;
  /** The job found nothing and was removed at its finish: it has no log, so what the step says goes to the worker's log. */
  removed?: boolean;
  /** The job ended under an orderly stop: the after-import step does not run for it and no fingerprint says the folder was imported, so the next start's job takes the files (D154). */
  stopped?: boolean;
}

/** What the drop folders use of the add-time gate (`AdmissionGate`). */
export interface DropGate {
  /** In its gate, or queued for one: a poll leaves the folder to it. */
  holds(device: Device): boolean;
  admitLater(key: string, device: Device, source: Source, row: VolumeRow): Promise<void>;
  admit(key: string, device: Device, source: Source, row: VolumeRow): Promise<void>;
  /** The gate's last step, by `row`'s rules and the settings of the moment. */
  startOrWait(device: Device, row: VolumeRow): Promise<void>;
  reevaluateOne(key: string, device: Device): Promise<boolean>;
  release(device: Device): Promise<boolean>;
}

/** What the drop folders need of the device manager besides its gate. */
export interface DropHost {
  db: Db;
  now(): number;
  /** Puts a new device on the dashboard at `key`. */
  put(key: string, device: Device): void;
  recordVolume(device: Device): VolumeRow;
  emit(device: Device): void;
  /** An auto job the queue held for its folder may start now: wakes the queue. */
  settled(): void;
  /** A line in the job's log (stored and sent on the bus). */
  log(jobId: number, level: LogLevel, line: string): void;
  /** A line in the worker's own log, for a job that was removed and has no log of its own. */
  note(level: LogLevel, line: string): void;
  gate: DropGate;
  /** The card's keepers (D1, R744): the enabled instances that keep bytes, per kind, by the card's rules. */
  keepers(rules: CardRules | null): Keepers;
  /** The destinations a settings repair dropped, by name (D58); empty when none: the after-import step takes nothing while any is listed. */
  droppedDestinations(): readonly string[];
  /** The cancel signal of a running job (R871). */
  jobSignal(jobId: number): AbortSignal | undefined;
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

/**
 * The drop folders' part of the device manager, which delegates to it (spec: Drop source): a
 * folder settles, is gated once per revision and remembers what it imported or a user cancelled
 * (R278, R279, R284, R344).
 */
export class DropFolders {
  private readonly host: DropHost;

  constructor(host: DropHost) {
    this.host = host;
  }

  /** The memory every drop folder's device is made with (`add`); any other device has none. */
  private memoryOf(device: Device): DropMemory {
    if (device.drop === undefined) throw new Error(`${device.info.id} is not a drop folder`);
    return device.drop;
  }

  /** A job opens the folder (R278): the revision it opens at is the fingerprint its finish stores. */
  opened(device: Device): void {
    this.memoryOf(device).jobRevision = device.info.revision;
  }

  /**
   * Whether the queue must keep job `jobId` of the folder waiting (D6, C2-05, R806): the folder's AUTO job while the folder reads
   * settling again, so it never scans a folder that is still being written and, queued, holds no slot. The row reads "Settling…"
   * meanwhile (its state stays what the queue sees, `importing`); the poll that finds the folder settled gives the note back and
   * wakes the queue (`released`). Any other job (a manual Import ▾, a retry) is never held.
   */
  holdsAuto(device: Device, jobId: number): boolean {
    if (device.drop?.autoJob !== jobId || device.jobId !== jobId || device.info.settling !== true) return false;
    // The hold is decided first: telling the dashboard and the job's log is best effort, so a failure there never lets the job start (R829).
    try {
      if (device.message !== SETTLING_MESSAGE) {
        device.message = SETTLING_MESSAGE;
        this.host.emit(device);
      }
      const memory = this.memoryOf(device);
      if (memory.heldLogged !== jobId) {
        memory.heldLogged = jobId;
        this.host.log(jobId, 'info', HELD_LOG_LINE);
      }
    } catch (e) {
      this.host.log(jobId, 'warn', `Could not show that the job waits for its folder (${messageOf(e)}); it stays queued`);
    }
    return true;
  }

  /** A poll found the folder settled: the note a held auto job put on its row goes, and the queue picks the job. */
  private released(device: Device): void {
    if (device.info.settling === true || device.state !== 'importing' || device.message !== SETTLING_MESSAGE) return;
    device.message = undefined;
    this.host.settled();
  }

  /** A job of the folder has started: what it showed before it began to settle again is no longer to be restored. */
  jobStarted(device: Device): void {
    this.memoryOf(device).beforeSettling = undefined;
  }

  /**
   * A drop folder the poll found: "Settling…" while its fingerprint has not held (not gated), else
   * `done` at its stored fingerprint or gated (`admitSettled`).
   */
  add(key: string, info: DeviceInfo, entry: SourceEntry): Promise<void> | undefined {
    const device: Device = { info, entry, state: 'detected', seenAt: this.host.now(), isNew: false, drop: {} };
    this.host.put(key, device);
    const row = this.host.recordVolume(device);
    if (info.settling === true) {
      device.message = SETTLING_MESSAGE;
      this.host.emit(device);
      return undefined;
    }
    const admission = this.admitSettled(key, device, entry.source, row);
    if (admission === undefined) {
      this.annotate(device);
      this.host.emit(device);
    }
    return admission;
  }

  /**
   * Takes a connected drop folder's polled info. A change of what its row shows (state, message,
   * size) is announced; a revision it was not acted on yet admits it again (`follow`).
   */
  refresh(key: string, device: Device, info: DeviceInfo, source: Source): Promise<void> | undefined {
    const shown = shownOf(device);
    device.info = info;
    device.seenAt = this.host.now();
    this.released(device);
    const admission = this.follow(key, device, source);
    if (admission === undefined && shownOf(device) !== shown) this.host.emit(device);
    return admission;
  }

  /** What the polled info means for the folder (`followRevision`), and the note its source gave it (`annotate`). */
  private follow(key: string, device: Device, source: Source): Promise<void> | undefined {
    const admission = this.followRevision(key, device, source);
    if (admission === undefined) this.annotate(device);
    return admission;
  }

  /**
   * A done folder shows the source's note while it has one: a folder that keeps receiving files
   * says how many files are ready for its next batch and how many are still settling. The message
   * it replaces comes back when the note ends; a folder in any other state shows its own.
   */
  private annotate(device: Device): void {
    const memory = this.memoryOf(device);
    if (device.state !== 'done') {
      memory.annotated = undefined;
      return;
    }
    const { note } = device.info as DropDeviceInfo;
    if (note !== undefined) {
      memory.annotated ??= { message: device.message };
      device.message = note;
    } else if (memory.annotated !== undefined) {
      device.message = memory.annotated.message;
      memory.annotated = undefined;
    }
  }

  /**
   * What the polled revision means for the folder (spec: Drop source, Settling). A job (which stores
   * the revision it opened at, R278) and the gate leave it be; a settling folder shows "Settling…",
   * except an ignored one; a settled revision the folder was not acted on yet is `done` at the
   * stored fingerprint (R279) or admitted again; one it settled back at shows again what it showed
   * then, and a waiting folder is then re-evaluated on the settings of the moment, as a settings
   * change would have, with no second `card.detected` (R309).
   */
  private followRevision(key: string, device: Device, source: Source): Promise<void> | undefined {
    if (device.state === 'importing' || this.host.gate.holds(device)) return undefined;
    if (device.info.settling === true) {
      this.showSettling(device);
      return undefined;
    }
    const memory = this.memoryOf(device);
    if (device.info.revision !== memory.actedRevision) return this.admitSettled(key, device, source, this.host.recordVolume(device));
    const before = memory.beforeSettling;
    if (before === undefined) return undefined;
    device.state = before.state;
    device.message = before.message;
    memory.beforeSettling = undefined;
    if (before.state !== 'waiting') return undefined;
    this.host.emit(device);
    return this.host.gate.reevaluateOne(key, device).then(() => undefined);
  }

  /** "Settling…", keeping what the folder showed at the revision it was acted on. */
  private showSettling(device: Device): void {
    if (device.state === 'ignored') return;
    if (device.state !== 'detected') this.memoryOf(device).beforeSettling = { state: device.state, message: device.message };
    device.state = 'detected';
    device.message = SETTLING_MESSAGE;
  }

  /**
   * "Settling…" for a drop folder its gate found settling again (CAN WAIT 9): the revision it was
   * gated at is not acted on, so the folder is admitted again once it has settled, even back there.
   */
  resettle(device: Device): void {
    this.memoryOf(device).actedRevision = undefined;
    this.showSettling(device);
    this.host.emit(device);
  }

  /**
   * A settled drop folder at a revision it was not acted on: `done` at once when that revision is
   * its stored fingerprint (R279: no open, no job, no `card.detected`; its caller announces it),
   * else queued for the add-time gate. An ignored folder goes to the gate, which sets it aside.
   */
  private admitSettled(key: string, device: Device, source: Source, row: VolumeRow): Promise<void> | undefined {
    if (this.doneAtStored(device, row)) return undefined;
    this.ready(device);
    return this.host.gate.admitLater(key, device, source, row);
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
    this.host.db.update(volumes).set({ size, last_seen: isoAt(this.host.now()) }).where(eq(volumes.id, device.info.id)).run();
    const memory = this.memoryOf(device);
    memory.actedRevision = revision;
    memory.beforeSettling = undefined;
    memory.annotated = undefined;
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
  private ready(device: Device): void {
    const memory = this.memoryOf(device);
    memory.actedRevision = device.info.revision;
    memory.beforeSettling = undefined;
    memory.annotated = undefined;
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
  async regate(key: string, device: Device, source: Source, row: VolumeRow): Promise<void> {
    const memory = this.memoryOf(device);
    if (device.info.settling === true) {
      if (device.state === 'ignored') {
        device.state = 'detected';
        memory.actedRevision = undefined;
      }
      this.showSettling(device);
      this.host.emit(device);
      return;
    }
    if (device.state === 'waiting' && device.info.revision === memory.actedRevision) {
      await this.host.gate.startOrWait(device, row);
      return;
    }
    if (this.doneAtStored(device, row)) {
      this.host.emit(device);
      return;
    }
    this.ready(device);
    await this.host.gate.admit(key, device, source, row);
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
   * state, as they were. A success or partial runs the source's after-import step first (Task 137),
   * and what the step left in the folder is the revision stored and acted on when nothing arrived meanwhile (R703, which amends R699; R721: no file
   * is newer than the job opened the folder with either).
   */
  async finish(device: Device, end: DropJobEnd): Promise<void> {
    const { status, retried } = end;
    const memory = this.memoryOf(device);
    let revision = this.jobRevisionOf(device, retried, status);
    if (retried === undefined) memory.actedRevision = memory.jobRevision ?? device.info.revision;
    const moved = end.stopped === true ? undefined : await this.afterImport(device, end, revision);
    if (moved?.cardRemoved === true) revision = undefined;
    else if (revision !== undefined && moved?.revision !== undefined) {
      // The source vouches that nothing arrived during the job or the step (R703, R721): the folder as it is now is what the job imported.
      revision = moved.revision;
      this.followStep(device, revision);
    }
    // A job that ended under a stop did not run the step: the folder is not stored as imported, so the next start's job takes the files the step would have moved or deleted.
    if ((status === 'success' || status === 'partial') && end.stopped !== true) this.storeFingerprint(device.info.id, revision, 'imported');
    else if (status === 'cancelled' && retried === undefined) this.storeFingerprint(device.info.id, memory.actedRevision, 'cancelled');
    memory.jobRevision = undefined;
    memory.annotated = undefined;
    device.jobId = undefined;
    device.state = end.state;
    device.message = end.message;
    await this.host.gate.release(device);
    this.host.emit(device);
  }

  /**
   * The source's after-import step for a job that ended well: the files it landed are moved or deleted
   * as the card's rule, else the instance's setting, says (`keep` runs nothing). Written to the job's
   * log, one line; a step that fails leaves the files and the job as they were. `jobRevision` is the
   * revision the job's files stand for (undefined when nothing may be stored, R312). The card's rule is
   * read here, when the job ends, so a rule edited while the job ran applies to its step. Returns the
   * outcome only when it changed the folder.
   */
  private async afterImport(device: Device, end: DropJobEnd, jobRevision: string | undefined): Promise<AfterImportOutcome | undefined> {
    const { jobId, status } = end;
    // The place the step acts: only the built-in drop folder is asked (D63), whatever the card's stored rule says.
    const source = dropSourceOf(device.entry);
    if (jobId === undefined || (status !== 'success' && status !== 'partial') || source === undefined) return undefined;
    // A job removed at its finish has no log to hold what the step says: the worker's log does, with the job's number, and no row of `job_log` names it.
    const say = (level: LogLevel, line: string): void => {
      if (end.removed === true) this.host.note(level, `Job ${jobId}, which found nothing and was removed: ${line}`);
      else this.host.log(jobId, level, line);
    };
    const rules = parseRules(volumeRow(this.host.db, device.info.id)?.rules);
    const policy = source.afterImportFor(rules);
    if (policy === 'keep') return undefined;
    try {
      // A destination the owner configured is missing from the settings in use (a repair dropped it): a file would be proven against the others only, so
      // nothing is moved or deleted until Settings are saved again (D58). Asked now, when the job ends, so a save while the job ran lifts it; an error
      // here ends in "the files stay" below, like any other failure of the step. The line is for a job that had something the step would take.
      const dropped = this.host.droppedDestinations();
      const listed = this.host.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all();
      if (dropped.length > 0) {
        if (listed.some((r) => r.relpath !== null && reached(r))) say('warn', heldLine(dropped));
        return undefined;
      }
      const jobRows = [...listed, ...(await this.groupRows(device, source, listed, jobId))];
      // Each row is proven against the destinations that keep bytes before the source sees it: a file whose own bytes are not at every one stays (D1).
      // An earlier job's proof for a destination that may overwrite is looked at again first (R794 1).
      // Each location it looks at is claimed for the job before it is read, so a job running now that renders the same path takes `_n` instead of
      // replacing a copy the step has just confirmed (R871); the claims go with the job. A cancel of the job stops the reads (R871).
      // With no job signal (the step runs outside its job) nothing earlier is trusted and nothing is copied (R893).
      const signal = this.host.jobSignal(jobId);
      const keys = new ClaimKeys();
      const claims = new DestinationClaims(keys.keyOf, signal);
      const claim = async (location: string): Promise<boolean> => {
        await keys.resolve(path.dirname(location));
        return claims.claimShared(location);
      };
      let rows;
      try {
        // An owed sidecar of a clip imported before or a duplicate that no destination holds yet is copied beside the clip's copy first (D52, R889).
        const topUp = locatesFiles(source)
          ? { fileOf: (relpath: string) => source.fileOf(device.info, relpath), now: () => isoAt(this.host.now()), log: (level: 'info' | 'warn', line: string) => say(level, line) }
          : undefined;
        rows = await withVerifiedLanding(this.host.db, device.info.id, jobRows, this.host.keepers(rules), { job: jobId, claim, signal, refuseEarlier: signal === undefined, topUp });
      } finally {
        claims.release();
      }
      this.logUnproven(say, rows);
      const outcome = await source.afterImport(device.info, rows, policy, jobRevision);
      // A file AIM moved and could not account for is a line of its own, whatever else the step did (Task 214): never folded into the summary's first error.
      for (const warning of outcome.warnings ?? []) say('warn', warning);
      if (outcome.handled > 0 || outcome.stayed > 0 || outcome.kept > 0) say(outcome.stayed > 0 ? 'warn' : 'info', outcome.summary);
      return outcome.handled > 0 ? outcome : undefined;
    } catch (e) {
      say('warn', `After import failed: ${messageOf(e)}; the files stay`);
      return undefined;
    }
  }

  /** Why a group stays: a sidecar that some destination was to hold and is not proven there keeps its clips (D48), said once per sidecar, ten lines at most. */
  private logUnproven(say: (level: LogLevel, line: string) => void, rows: readonly AfterImportRow[]): void {
    const unproven = rows.flatMap((r) => (r.owed === true && r.landed !== true && r.relpath !== null ? [r.relpath] : []));
    for (const relpath of unproven.slice(0, UNPROVEN_LINES)) {
      say('info', `${relpath} is not proven at every destination that should hold it; it stays in the drop folder, and so do the clips it goes with that are still there`);
    }
    if (unproven.length > UNPROVEN_LINES) say('info', `and ${unproven.length - UNPROVEN_LINES} more sidecars that are not proven stay with their clips`);
  }

  /**
   * The sidecars of every clip the step may take (imported, imported before, a duplicate) that are in the folder but have no row in the job (a Retry
   * lists none, a clip imported before has none, one may have arrived since), as `ignored` / `sidecar` rows of the job, so the step judges a clip and
   * its sidecars as one group (D48, D52, R883, R889). The rows are not stored.
   */
  private async groupRows(device: Device, source: Source, listed: readonly JobFileRow[], jobId: number): Promise<JobFileRow[]> {
    if (!listsGroups(source)) return [];
    const clips = listed.flatMap((r) => (reached(r) && r.relpath !== null ? [r.relpath] : []));
    const known = new Set(listed.map((r) => r.relpath));
    const found = await source.groupSidecars(device.info, clips);
    return found
      .filter((f) => !known.has(f.relpath))
      .map((f) => ({ id: -1, job_id: jobId, relpath: f.relpath, size: f.size, mtime: f.mtime, taken_at: null, camera: null, thumb: 0, checksum: null, status: 'ignored', reason: 'sidecar', previous_job_id: null, error: null, support: null, merged_head: null }));
  }

  /** The folder as the step left it is the revision acted on, and the one its latest job (a retry of it too) stands for. */
  private followStep(device: Device, revision: string): void {
    const memory = this.memoryOf(device);
    memory.actedRevision = revision;
    if (memory.lastJob !== undefined && memory.lastJob.id === device.jobId) memory.lastJob = { ...memory.lastJob, revision };
  }

  /**
   * The revision a drop job's files stand for: the revision it opened the folder at (R278), or a
   * retry's, that of the job it retries when that job, or the job that job retried, is the
   * folder's latest (`lastJob`) and this process finished it (R308, R312, R350). The job becomes the
   * latest unless it was cancelled: its files were left and a retry runs none of them.
   */
  private jobRevisionOf(device: Device, retried: number | undefined, status: JobStatus): string | undefined {
    const memory = this.memoryOf(device);
    const { jobId } = device;
    const revision = retried === undefined ? memory.jobRevision : this.latestRevision(memory, retried);
    if (jobId !== undefined && revision !== undefined && status !== 'cancelled') memory.lastJob = { id: jobId, revision, retryOf: retried };
    return revision;
  }

  /** The revision job `id` stands for when it, or a retry of it, is the drop folder's latest finished job; undefined otherwise. */
  private latestRevision(memory: DropMemory, id: number): string | undefined {
    const { lastJob } = memory;
    return lastJob?.id === id || lastJob?.retryOf === id ? lastJob.revision : undefined;
  }

  /**
   * Forget history for a drop folder (R304): with its stored fingerprint gone, its revisions are
   * forgotten too, so the next poll admits it as new and its job imports it in full. A job running
   * keeps the revision it opened at.
   */
  forget(device: Device): void {
    const memory = this.memoryOf(device);
    memory.actedRevision = undefined;
    memory.beforeSettling = undefined;
    memory.lastJob = undefined;
    if (device.state !== 'importing') memory.jobRevision = undefined;
  }

  /** `volumes.source_state` = the fingerprint `revision` stands for, imported or cancelled now (R246, R344). */
  private storeFingerprint(volumeId: string, revision: string | undefined, outcome: 'imported' | 'cancelled'): void {
    const fingerprint = revision === undefined ? undefined : parseRevision(revision);
    if (fingerprint === undefined) return;
    const state: DropStateInput = { fingerprint, imported_at: isoAt(this.host.now()), outcome };
    this.host.db.update(volumes).set({ source_state: JSON.stringify(state) }).where(eq(volumes.id, volumeId)).run();
  }
}
