import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { jobLog, jobs, migrateDb, openDb, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { AimEvent, JobStatus, JobView } from '@aim/core/events';
import type { DeviceInfo, Source, SourceSession } from '@aim/core/plugins';
import { defaultSettings } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { declared } from '../test/helpers/entries.ts';
import { Bus } from './bus.ts';
import { DEVICES_STOP_CAP_MS, DeviceManager } from './devices.ts';
import type { DeviceManagerDeps } from './devices.ts';
import { PREVIOUS_JOB_MESSAGE } from './devices-gate.ts';
import { ConflictError } from './errors.ts';
import { JOB_BUSY_MESSAGE, JobQueue } from './jobs.ts';
import type { QueuedJob } from './jobs.ts';

/**
 * Task 158 (Sprint 17, wave 2): a card plugged back in while its last job runs waits for it (C2-04), an
 * auto drop job waits for its folder to settle (C2-05, D6), an unmount during the gate's open releases
 * the session (C2-07), and the devices' stop is bounded (C2-08).
 */

const FOLDER = { id: 'f1', type: 'folder', name: 'Folder', enabled: true, order: 0, config: {} };

let db: Db;
let root: string;
let settingsDoc: AppSettings;
let bus: Bus;
let events: AimEvent[];
let enqueued: Array<[string, string]>;
let enqueueBusy: number;
let nextJob: number;
let logs: string[];

function make(sources: Source[], extra: Partial<DeviceManagerDeps> = {}): DeviceManager {
  return new DeviceManager({
    sources: sources.map((s) => declared(s)),
    db,
    bus,
    settings: () => settingsDoc,
    enqueue: async (id, trigger) => {
      enqueued.push([id, trigger]);
      if (enqueueBusy > 0) {
        enqueueBusy--;
        throw new ConflictError(JOB_BUSY_MESSAGE);
      }
      return nextJob++;
    },
    onDeviceRemoved: () => {},
    now: () => Date.parse('2026-01-01T00:00:00Z'),
    log: (_level, line) => logs.push(line),
    ...extra,
  });
}

beforeEach(async () => {
  db = openDb(':memory:');
  migrateDb(db);
  root = await mkdtemp(path.join(tmpdir(), 'aim-devices-settle-'));
  settingsDoc = defaultSettings();
  settingsDoc.exporters = [FOLDER];
  bus = new Bus();
  events = [];
  bus.on((e) => events.push(e));
  enqueued = [];
  enqueueBusy = 0;
  nextJob = 1;
  logs = [];
});

afterEach(async () => {
  db.sqlite.close();
  await rm(root, { recursive: true, force: true });
});

function okSession(volumeId: string, closed: string[] = []): SourceSession {
  return {
    volumeId,
    hasCameraFolders: async () => true,
    list: async function* () {},
    materialize: async () => '',
    close: async () => {
      closed.push(volumeId);
    },
  };
}

/** Lets pending callbacks run until `pred` holds. */
async function until(pred: () => boolean): Promise<void> {
  while (!pred()) await new Promise((r) => setImmediate(r)); // NOSONAR S9382: a polling wait, one turn at a time by design
}

/** The terminal job event the queue emits once a job is off its running list. */
function jobEnded(id: number, volumeId: string, status: JobStatus = 'success'): void {
  const job: JobView = {
    id,
    volume_id: volumeId,
    status,
    phase: 'finishing',
    files_done: 0,
    files_total: 0,
    bytes_done: 0,
    bytes_total: 0,
    rate_bps: 0,
    eta_s: null,
    exporters: [],
  };
  bus.emit({ type: 'job', job });
}

/** A timer that holds what was scheduled: `fire(what)` runs the bound named `what`. */
function fakeTimer() {
  const scheduled: Array<{ fn: () => void; ms: number; what: string; live: boolean }> = [];
  return {
    scheduled,
    timer: (fn: () => void, ms: number, what: string) => {
      const entry = { fn, ms, what, live: true };
      scheduled.push(entry);
      return () => {
        entry.live = false;
      };
    },
    fire: (what: string): void => {
      const entry = scheduled.find((s) => s.what === what && s.live);
      if (entry === undefined) throw new Error(`no live bound for ${what}`);
      entry.fn();
    },
  };
}

describe('a card plugged back in while its last job runs waits for that job (C2-04)', () => {
  const ID = 'cam';
  const source = (closed: string[] = []): Source => ({
    kind: 'fake',
    poll: async (): Promise<DeviceInfo[]> => [{ id: ID, sourceKind: 'fake', sourceInstance: 'fake' }],
    open: async () => okSession(ID, closed),
  });

  it('waits "Waiting for the previous job" instead of ending in error, and starts when that job ends', async () => {
    enqueueBusy = 1;
    const dm = make([source()]);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'waiting', message: 'Waiting for the previous job' });
    expect(PREVIOUS_JOB_MESSAGE).toBe('Waiting for the previous job');
    expect(enqueued).toEqual([[ID, 'auto']]);
    jobEnded(40, ID);
    await until(() => dm.get(ID)?.state === 'importing');
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 1 });
    expect(enqueued).toEqual([
      [ID, 'auto'],
      [ID, 'auto'],
    ]);
  });

  it('is not started by a job that is still running, nor by another card\'s end', async () => {
    enqueueBusy = 1;
    const dm = make([source()]);
    await dm.tick();
    jobEnded(40, ID, 'running');
    jobEnded(41, 'other');
    await new Promise((r) => setImmediate(r));
    expect(dm.get(ID)).toMatchObject({ state: 'waiting', message: PREVIOUS_JOB_MESSAGE });
    expect(enqueued).toHaveLength(1);
  });

  it('keeps waiting when the volume is still busy at that end, and starts at the next', async () => {
    enqueueBusy = 2;
    const dm = make([source()]);
    await dm.tick();
    jobEnded(40, ID);
    await until(() => enqueued.length === 2);
    await new Promise((r) => setImmediate(r));
    expect(dm.get(ID)).toMatchObject({ state: 'waiting', message: PREVIOUS_JOB_MESSAGE });
    jobEnded(41, ID, 'failed');
    await until(() => dm.get(ID)?.state === 'importing');
    expect(dm.get(ID)?.jobId).toBe(1);
  });

  it('still ends in error on any other enqueue failure', async () => {
    const dm = make([source()], {
      enqueue: async () => {
        throw new Error('disk full');
      },
    });
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'error', message: 'disk full' });
    jobEnded(40, ID);
    await new Promise((r) => setImmediate(r));
    expect(dm.get(ID)?.state).toBe('error');
  });

  it('is started by the next poll tick when the end event never comes (R807)', async () => {
    enqueueBusy = 1;
    const dm = make([source()]);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'waiting', message: PREVIOUS_JOB_MESSAGE });
    // The previous job is gone, and nothing told the manager.
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 1 });
    expect(enqueued).toHaveLength(2);
  });

  it('is tried again at the next tick while the volume is still busy, and then started', async () => {
    enqueueBusy = 2;
    const dm = make([source()]);
    await dm.tick();
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'waiting', message: PREVIOUS_JOB_MESSAGE });
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 1 });
  });

  it('starts nothing after stop()', async () => {
    enqueueBusy = 1;
    const dm = make([source()]);
    await dm.tick();
    await dm.stop();
    jobEnded(40, ID);
    await new Promise((r) => setImmediate(r));
    expect(dm.get(ID)?.state).toBe('waiting');
    expect(enqueued).toHaveLength(1);
  });
});

describe('an unmount while the gate opens the card releases the session (C2-07)', () => {
  const ID = 'slow';
  /** A source whose open, and then its camera-folders check, wait until the test settles them. */
  function slow(closed: string[]) {
    const gates = { open: () => {}, check: () => {}, opening: false, checking: false, present: true };
    const src: Source = {
      kind: 'fake',
      poll: async (): Promise<DeviceInfo[]> => (gates.present ? [{ id: ID, sourceKind: 'fake', sourceInstance: 'fake' }] : []),
      open: () => {
        gates.opening = true;
        return new Promise<SourceSession>((resolve) => {
          gates.open = () =>
            resolve({
              ...okSession(ID, closed),
              hasCameraFolders: () => {
                gates.checking = true;
                return new Promise<boolean>((done) => {
                  gates.check = () => done(true);
                });
              },
            });
        });
      },
    };
    return { src, gates };
  }

  it('closes the session once the open resolves, and the row stays Unmounted', async () => {
    const closed: string[] = [];
    const { src, gates } = slow(closed);
    const dm = make([src]);
    const ticking = dm.tick();
    await until(() => gates.opening);
    await dm.unmount(ID);
    expect(dm.get(ID)).toMatchObject({ state: 'done', message: 'Unmounted' });
    gates.open();
    await until(() => gates.checking || closed.length > 0);
    await ticking;
    expect(closed).toEqual([ID]);
    expect(dm.get(ID)?.session).toBeUndefined();
    expect(dm.get(ID)).toMatchObject({ state: 'done', message: 'Unmounted' });
    expect(enqueued).toEqual([]);
  });

  it('closes the session once, not twice, when the unmount lands during the camera-folders check', async () => {
    const closed: string[] = [];
    const { src, gates } = slow(closed);
    const dm = make([src]);
    const ticking = dm.tick();
    await until(() => gates.opening);
    gates.open();
    await until(() => gates.checking);
    // The open has resolved and its session is kept, so the unmount closes it itself; the gate has nothing left to release.
    await dm.unmount(ID);
    gates.check();
    await ticking;
    expect(closed).toEqual([ID]);
    expect(dm.get(ID)).toMatchObject({ state: 'done', message: 'Unmounted' });
    expect(enqueued).toEqual([]);
  });

  it('releases the session when something else takes the card from the gate during the camera-folders check (C2-07)', async () => {
    const closed: string[] = [];
    const { src, gates } = slow(closed);
    const dm = make([src]);
    const ticking = dm.tick();
    await until(() => gates.opening);
    gates.open();
    await until(() => gates.checking);
    // A state change that closes nothing: the gate loses the card with its session still in place.
    dm.setState(ID, 'done', 'Unmounted');
    expect(dm.get(ID)?.session).toBeDefined();
    gates.check();
    await ticking;
    expect(closed).toEqual([ID]);
    expect(dm.get(ID)?.session).toBeUndefined();
    expect(dm.get(ID)).toMatchObject({ state: 'done', message: 'Unmounted' });
    expect(enqueued).toEqual([]);
  });

  it('closes a card pulled during the camera-folders check once: the pull closed it, the gate adds nothing', async () => {
    const closed: string[] = [];
    const { src, gates } = slow(closed);
    const dm = make([src]);
    const ticking = dm.tick();
    await until(() => gates.opening);
    gates.open();
    await until(() => gates.checking);
    gates.present = false;
    await dm.tick();
    expect(dm.get(ID)).toBeUndefined();
    gates.check();
    await ticking;
    expect(closed).toEqual([ID]);
    expect(enqueued).toEqual([]);
  });

  it('leaves the session of a card the gate loses to stop() alone', async () => {
    const closed: string[] = [];
    const { src, gates } = slow(closed);
    const dm = make([src]);
    const ticking = dm.tick();
    await until(() => gates.opening);
    gates.open();
    await until(() => gates.checking);
    const stopping = dm.stop();
    gates.check();
    await Promise.all([ticking, stopping]);
    expect(closed).toEqual([]);
    expect(dm.get(ID)).toMatchObject({ state: 'detected' });
    expect(dm.get(ID)?.session).toBeDefined();
    expect(enqueued).toEqual([]);
  });

  it('leaves a session a job took over during the open alone', async () => {
    const closed: string[] = [];
    const { src, gates } = slow(closed);
    const dm = make([src]);
    const ticking = dm.tick();
    await until(() => gates.opening);
    dm.jobStarted(ID, 7);
    gates.open();
    // The gate stops at the open: the card is a job's, so no camera-folders check is made.
    await ticking;
    expect(gates.checking).toBe(false);
    expect(closed).toEqual([]);
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 7 });
    expect(dm.get(ID)?.session).toBeDefined();
  });
});

describe("the devices' stop is bounded (C2-08)", () => {
  const hung = (): Source => ({
    kind: 'fake',
    poll: async (): Promise<DeviceInfo[]> => [{ id: 'A', sourceKind: 'fake', sourceInstance: 'fake' }],
    open: () => new Promise<SourceSession>(() => {}),
  });

  it('gives up on an admission that never ends after 10 s and logs it', async () => {
    const clock = fakeTimer();
    const dm = make([hung()], { timer: clock.timer });
    void dm.tick();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    let stopped = false;
    const stopping = dm.stop().then(() => {
      stopped = true;
    });
    await new Promise((r) => setImmediate(r));
    expect(stopped).toBe(false);
    expect(clock.scheduled.filter((s) => s.live && s.what === 'the shutdown of the devices').map((s) => s.ms)).toEqual([10_000]);
    expect(DEVICES_STOP_CAP_MS).toBe(10_000);
    clock.fire('the shutdown of the devices');
    await stopping;
    expect(stopped).toBe(true);
    expect(logs).toContain('devices: admissions still running after 10 s, shutting down anyway');
  });

  it('cancels its bound when the admissions end in time, and logs nothing', async () => {
    const clock = fakeTimer();
    const src: Source = {
      kind: 'fake',
      poll: async (): Promise<DeviceInfo[]> => [{ id: 'A', sourceKind: 'fake', sourceInstance: 'fake' }],
      open: async () => okSession('A'),
    };
    const dm = make([src], { timer: clock.timer });
    await dm.tick();
    await dm.stop();
    const bounds = clock.scheduled.filter((s) => s.what === 'the shutdown of the devices');
    expect(bounds.map((s) => s.live)).toEqual([false]);
    expect(logs).toEqual([]);
  });
});

describe('an auto drop job waits, queued, for its folder to settle at start (C2-05, D6, R806)', () => {
  const ID = 'drop-phone';
  const A = '1:10:1000';
  const B = '2:30:2000';
  const FINGERPRINT_B = { count: 2, bytes: 30, newest: 2000 };
  const folder = (revision: string, settling = false): DeviceInfo => ({
    id: ID,
    sourceKind: 'drop',
    sourceInstance: 'drop',
    label: 'phone',
    model: 'Drop folder',
    fstype: 'drop',
    size: Number(revision.split(':')[1]),
    revision,
    ...(settling ? { settling: true as const } : {}),
  });
  function drop(info: DeviceInfo) {
    const src = {
      kind: 'drop' as const,
      info,
      poll: async () => [src.info],
      open: async () => ({ ...okSession(ID), kind: 'drop' as const }),
    };
    return src;
  }
  const card = (id: string): Source => ({
    kind: 'fake',
    poll: async (): Promise<DeviceInfo[]> => [{ id, sourceKind: 'fake', sourceInstance: 'fake' }],
    open: async () => okSession(id),
  });
  const stored = (): unknown => {
    const text = db.select().from(volumes).where(eq(volumes.id, ID)).get()?.source_state;
    return text === null || text === undefined ? null : (JSON.parse(text) as { fingerprint: unknown }).fingerprint;
  };
  const turn = (): Promise<void> => new Promise((r) => setImmediate(r));

  /** A real queue of one slot wired to a manager as the app wires them; each started job waits for the test to end it. */
  function wired(sources: Source[]) {
    const started: Array<{ job: QueuedJob; end: (status: JobStatus) => void }> = [];
    const made: { dm?: DeviceManager } = {};
    const manager = (): DeviceManager => {
      if (made.dm === undefined) throw new Error('manager not made yet');
      return made.dm;
    };
    const queue = new JobQueue({
      db,
      bus,
      maxConcurrent: () => 1,
      run: (job) => new Promise<JobStatus>((resolve) => started.push({ job, end: resolve })),
      // As the app's `reportToDevice`: the card hears of its own job's end, with the job row's message.
      onFinished: async (job, status) => {
        const row = db.select({ message: jobs.message }).from(jobs).where(eq(jobs.id, job.id)).get();
        if (manager().get(job.volumeId)?.jobId === job.id) await manager().jobFinished(job.volumeId, status, row?.message ?? undefined);
      },
      held: (job) => manager().holdsJob(job.volumeId, job.id),
    });
    const dm = make(sources, {
      enqueue: (id, trigger, o) => queue.enqueue(id, trigger, o),
      onSettled: () => queue.wake(),
    });
    made.dm = dm;
    db.insert(volumes).values({ id: 'blocker' }).run();
    return { queue, dm, started, ids: () => started.map((s) => s.job.id) };
  }

  /** A folder gated at A whose auto job (job 1) is queued; the folder then starts changing again. */
  async function queuedThenChanging() {
    const src = drop(folder(A));
    let woken = 0;
    const dm = make([src], { onSettled: () => woken++ });
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 1 });
    src.info = folder(B, true);
    await dm.tick();
    return { src, dm, woken: () => woken };
  }

  it('holds the auto job while the folder reads settling, shows "Settling…" on the row, and wakes the queue once it has settled', async () => {
    const { src, dm, woken } = await queuedThenChanging();
    expect(dm.holdsJob(ID, 1)).toBe(true);
    expect(dm.get(ID)).toMatchObject({ state: 'importing', message: 'Settling…', jobId: 1 });
    expect(events.filter((e) => e.type === 'device').at(-1)).toMatchObject({ type: 'device', device: { id: ID, state: 'importing', message: 'Settling…' } });
    // Another job of the folder (a manual one, a retry) is never held.
    expect(dm.holdsJob(ID, 99)).toBe(false);
    // Still settling at the next poll: still held, the queue is not woken.
    await dm.tick();
    expect(dm.holdsJob(ID, 1)).toBe(true);
    expect(woken()).toBe(0);
    src.info = folder(B);
    await dm.tick();
    expect(woken()).toBe(1);
    expect(dm.holdsJob(ID, 1)).toBe(false);
    expect(dm.get(ID)?.message).toBeUndefined();
    // The job opens at the settled revision, and its finish stores that one.
    await dm.openSession(ID);
    await dm.jobFinished(ID, 'success');
    expect(stored()).toEqual(FINGERPRINT_B);
  });

  it('does not hold a folder that has settled, nor a folder the manager does not know', async () => {
    const src = drop(folder(A));
    const dm = make([src]);
    await dm.tick();
    expect(dm.holdsJob(ID, 1)).toBe(false);
    expect(dm.holdsJob('nobody', 1)).toBe(false);
  });

  it('does not hold a manual job: Import ▾ during "Settling…" imports at once', async () => {
    const src = drop(folder(A, true));
    const dm = make([src]);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'detected', message: 'Settling…' });
    dm.jobStarted(ID, 5);
    expect(dm.holdsJob(ID, 5)).toBe(false);
    const session = await dm.openSession(ID);
    expect(session.volumeId).toBe(ID);
    expect(enqueued).toEqual([]);
  });

  it('with one slot, lets a card job run past the unsettled drop job, then runs the drop job once the folder has settled', async () => {
    const src = drop(folder(A));
    const { queue, dm, started, ids } = wired([src, card('cam')]);
    // The slot is taken, so the drop job (2) and the card job (3) both wait.
    await queue.enqueue('blocker', 'manual');
    await turn();
    await dm.tick();
    await turn();
    expect(ids()).toEqual([1]);
    expect(queue.queued()).toEqual([2, 3]);
    src.info = folder(B, true);
    await dm.tick();
    started[0]?.end('success');
    await until(() => started.length === 2);
    // The card job ran first: the drop job stayed queued and held no slot, and its row says why.
    expect(ids()).toEqual([1, 3]);
    expect(queue.queued()).toEqual([2]);
    expect(dm.get(ID)).toMatchObject({ state: 'importing', message: 'Settling…', jobId: 2 });
    started[1]?.end('success');
    await turn();
    expect(ids()).toEqual([1, 3]);
    // The folder has settled: the poll wakes the queue and the drop job runs.
    src.info = folder(B);
    await dm.tick();
    await until(() => started.length === 3);
    expect(ids()).toEqual([1, 3, 2]);
    expect(queue.queued()).toEqual([]);
  });

  it('lets Cancel end the held job as it does any queued job, with no extra job row', async () => {
    const src = drop(folder(A));
    const { queue, dm, started, ids } = wired([src]);
    await queue.enqueue('blocker', 'manual');
    await turn();
    await dm.tick();
    src.info = folder(B, true);
    await dm.tick();
    started[0]?.end('success');
    await turn();
    await turn();
    expect(ids()).toEqual([1]);
    expect(queue.queued()).toEqual([2]);
    await queue.cancel(2);
    // (The stand-in `run` writes no row for job 1, which the importer would.)
    // The row leaves "Settling…": the card reads done, Cancelled, as after any cancel.
    expect(dm.get(ID)).toMatchObject({ state: 'done', message: 'Cancelled', jobId: undefined });
    expect(queue.queued()).toEqual([]);
    expect(ids()).toEqual([1]);
    expect(
      db
        .select()
        .from(jobs)
        .all()
        .map((j) => [j.id, j.status]),
    ).toEqual([
      [1, 'running'],
      [2, 'cancelled'],
    ]);
  });

  it('keeps a job held when its hold hook throws (fails closed, R829), logging one warning and trying again at the next wake', async () => {
    const started: number[] = [];
    let broken = true;
    const queue = new JobQueue({
      db,
      bus,
      maxConcurrent: () => 1,
      run: async (job) => {
        started.push(job.id);
        return 'success';
      },
      onFinished: async () => {},
      held: () => {
        if (broken) throw new Error('hook broke');
        return false;
      },
    });
    db.insert(volumes).values({ id: 'blocker' }).run();
    await queue.enqueue('blocker', 'manual');
    await turn();
    queue.wake();
    await turn();
    expect(started).toEqual([]);
    expect(queue.queued()).toEqual([1]);
    const warned = (): unknown[] => events.filter((e) => e.type === 'log' && e.level === 'warn');
    expect(warned()).toEqual([expect.objectContaining({ job_id: 1, line: 'Cannot tell whether the job must wait (hook broke); keeping it queued' })]);
    // The hook works again: the next wake starts it.
    broken = false;
    queue.wake();
    await queue.drain();
    expect(started).toEqual([1]);
  });

  it('keeps the hold, and the held job queued, when the device event cannot be emitted (R829)', async () => {
    const src = drop(folder(A));
    const { queue, dm, started, ids } = wired([src]);
    await queue.enqueue('blocker', 'manual');
    await turn();
    await dm.tick();
    src.info = folder(B, true);
    await dm.tick();
    // The next device frame fails (a DB error while the view is built), as the hold is decided.
    db.sqlite.exec('ALTER TABLE volumes RENAME TO volumes_gone');
    try {
      expect(dm.holdsJob(ID, 2)).toBe(true);
    } finally {
      db.sqlite.exec('ALTER TABLE volumes_gone RENAME TO volumes');
    }
    started[0]?.end('success');
    await turn();
    await turn();
    expect(ids()).toEqual([1]);
    expect(queue.queued()).toEqual([2]);
  });

  it('writes one job-log line the first time the job is held, saying why it waits', async () => {
    const src = drop(folder(A));
    const { queue, dm, started } = wired([src]);
    await queue.enqueue('blocker', 'manual');
    await turn();
    await dm.tick();
    src.info = folder(B, true);
    await dm.tick();
    started[0]?.end('success');
    await turn();
    await turn();
    queue.wake();
    queue.wake();
    const lines = (): unknown[] => events.filter((e) => e.type === 'log' && e.job_id === 2);
    expect(lines()).toEqual([expect.objectContaining({ level: 'info', line: 'Waiting for the drop folder to settle' })]);
    expect(
      db
        .select({ line: jobLog.line })
        .from(jobLog)
        .where(eq(jobLog.job_id, 2))
        .all(),
    ).toEqual([{ line: 'Waiting for the drop folder to settle' }]);
  });

  it('leaves a held job queued when the queue stops accepting, and starts nothing after', async () => {
    const src = drop(folder(A));
    const { queue, dm, started, ids } = wired([src]);
    await queue.enqueue('blocker', 'manual');
    await turn();
    await dm.tick();
    src.info = folder(B, true);
    await dm.tick();
    queue.stopAccepting();
    // Shutdown does not wait for a job that is only queued.
    started[0]?.end('success');
    await queue.drain();
    src.info = folder(B);
    await dm.tick();
    await turn();
    expect(ids()).toEqual([1]);
    expect(db.select().from(jobs).where(eq(jobs.id, 2)).get()?.status).toBe('queued');
  });

  it('runs a manual job of a settling folder at once', async () => {
    const src = drop(folder(A, true));
    const { queue, dm, ids } = wired([src]);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'detected', message: 'Settling…' });
    const id = await queue.enqueue(ID, 'manual');
    dm.jobStarted(ID, id);
    await until(() => ids().length === 1);
    expect(ids()).toEqual([id]);
  });
});
