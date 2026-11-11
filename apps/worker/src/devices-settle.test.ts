import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { migrateDb, openDb, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { AimEvent, JobStatus, JobView } from '@aim/core/events';
import type { DeviceInfo, Source, SourceSession } from '@aim/core/plugins';
import { defaultSettings } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { declared } from '../test/helpers/entries.ts';
import { Bus } from './bus.ts';
import { DEVICE_REMOVED, DEVICES_STOP_CAP_MS, DeviceManager } from './devices.ts';
import type { DeviceManagerDeps } from './devices.ts';
import { PREVIOUS_JOB_MESSAGE } from './devices-gate.ts';
import { ConflictError } from './errors.ts';
import { JOB_BUSY_MESSAGE } from './jobs.ts';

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
    const gates = { open: () => {}, check: () => {}, opening: false, checking: false };
    const src: Source = {
      kind: 'fake',
      poll: async (): Promise<DeviceInfo[]> => [{ id: ID, sourceKind: 'fake', sourceInstance: 'fake' }],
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

  it('closes the session when the unmount lands during the camera-folders check', async () => {
    const closed: string[] = [];
    const { src, gates } = slow(closed);
    const dm = make([src]);
    const ticking = dm.tick();
    await until(() => gates.opening);
    gates.open();
    await until(() => gates.checking);
    await dm.unmount(ID);
    // The unmount closed the session it found (none yet is false here: the open had resolved and was kept).
    gates.check();
    await ticking;
    expect(closed).toEqual([ID]);
    expect(dm.get(ID)).toMatchObject({ state: 'done', message: 'Unmounted' });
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

describe('an auto drop job waits for its folder to settle at start (C2-05, D6)', () => {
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
  const stored = (): unknown => {
    const text = db.select().from(volumes).where(eq(volumes.id, ID)).get()?.source_state;
    return text === null || text === undefined ? null : (JSON.parse(text) as { fingerprint: unknown }).fingerprint;
  };

  /** A folder gated at A whose auto job (job 1) is queued; the folder then starts changing again. */
  async function queuedThenChanging() {
    const src = drop(folder(A));
    const dm = make([src]);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 1 });
    src.info = folder(B, true);
    await dm.tick();
    return { src, dm };
  }

  it('holds the open while the folder reads settling, shows "Settling…", and goes on at the settled revision', async () => {
    const { src, dm } = await queuedThenChanging();
    let opened = false;
    const opening = dm.openSession(ID).then(() => {
      opened = true;
    });
    await new Promise((r) => setImmediate(r));
    expect(opened).toBe(false);
    expect(dm.get(ID)).toMatchObject({ state: 'importing', message: 'Settling…', jobId: 1 });
    expect(events.at(-1)).toMatchObject({ type: 'device', device: { id: ID, state: 'importing', message: 'Settling…' } });
    // Still settling at the next poll: still held.
    await dm.tick();
    await new Promise((r) => setImmediate(r));
    expect(opened).toBe(false);
    src.info = folder(B);
    await dm.tick();
    await opening;
    expect(opened).toBe(true);
    expect(dm.get(ID)?.message).toBeUndefined();
    // The job's finish stores the revision it opened at: the settled one.
    await dm.jobFinished(ID, 'success');
    expect(stored()).toEqual(FINGERPRINT_B);
  });

  it('does not wait for a folder that has settled', async () => {
    const src = drop(folder(A));
    const dm = make([src]);
    await dm.tick();
    await dm.openSession(ID);
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 1 });
  });

  it('does not make a manual job wait: Import ▾ during "Settling…" imports at once', async () => {
    const src = drop(folder(A, true));
    const dm = make([src]);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'detected', message: 'Settling…' });
    dm.jobStarted(ID, 5);
    const session = await dm.openSession(ID);
    expect(session.volumeId).toBe(ID);
    expect(enqueued).toEqual([]);
  });

  it('ends the wait when the job is cancelled', async () => {
    const { dm } = await queuedThenChanging();
    const controller = new AbortController();
    const opening = dm.openSession(ID, { signal: controller.signal });
    const outcome = opening.then(
      () => 'opened',
      (e: unknown) => (e as Error).message,
    );
    await new Promise((r) => setImmediate(r));
    controller.abort();
    expect(await outcome).toBe('Cancelled while the folder was settling');
    expect(dm.get(ID)?.message).toBeUndefined();
  });

  it('ends the wait when the folder is removed', async () => {
    const { src, dm } = await queuedThenChanging();
    const opening = dm.openSession(ID);
    const outcome = opening.then(
      () => 'opened',
      (e: unknown) => (e as Error).message,
    );
    await new Promise((r) => setImmediate(r));
    src.poll = async () => [];
    await dm.tick();
    expect(await outcome).toBe(DEVICE_REMOVED);
    expect(dm.get(ID)).toBeUndefined();
  });

  it('does not open a folder that was cancelled before the wait began', async () => {
    const { dm } = await queuedThenChanging();
    const controller = new AbortController();
    controller.abort();
    await expect(dm.openSession(ID, { signal: controller.signal })).rejects.toThrow('Cancelled while the folder was settling');
  });
});
