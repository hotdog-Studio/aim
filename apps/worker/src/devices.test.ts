import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { exportResults, jobFiles, jobLog, jobs, migrateDb, notifications as notificationsTable, openDb, settings as settingsTable, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { AfterImport } from '@aim/core/drop';
import type { AimEvent } from '@aim/core/events';
import type { NotifyEvent } from '@aim/core/notifications';
import { BusyError } from '@aim/core/plugins';
import type { DeviceInfo, Source, SourceSession } from '@aim/core/plugins';
import { defaultSettings } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { uploadVolumeId } from '@aim/core/upload';
import { TINY_JPEG } from '../../../test/helpers/media.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { declared } from '../test/helpers/entries.ts';
import { Bus } from './bus.ts';
import { ClaimKeys, DestinationClaims, holdClaimsUntilJobEnds, releaseJobClaims } from './exporters/claims.ts';
import { hashFile } from './hash.ts';
import { AWAKE_SLICE_MS } from './awake-timer.ts';
import { ConflictError, DeviceManager, POLL_DEADLINE_MS } from './devices.ts';
import type { DeviceManagerDeps } from './devices.ts';
import { NotFoundError } from './errors.ts';
import { isEntry } from './sources/entries.ts';
import type { SourceEntry } from './sources/entries.ts';
import type { DropDeviceInfo } from './sources/drop.ts';
import { effectiveAfterImport } from './sources/after-import.ts';
import type { AfterImportOutcome, AfterImportRow } from './sources/after-import.ts';
import { FakeSource } from './sources/fake.ts';

const FOLDER = { id: 'f1', type: 'folder', name: 'Folder', enabled: true, order: 0, config: {} };

let db: Db;
let root: string;
let settingsDoc: AppSettings;
let events: AimEvent[];
let notified: NotifyEvent[];
let enqueued: Array<[string, string]>;
let enqueueFails: string | null;
let removedJobs: number[];
let logs: string[];
let nextJob: number;
let clock: number;

async function card(name: string, dcim = true): Promise<void> {
  const dir = path.join(root, 'cards', name, dcim ? 'DCIM/100X' : 'docs');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, dcim ? 'A.JPG' : 'a.txt'), 'x');
}

function make(sources?: Array<Source | SourceEntry>, extra: Partial<DeviceManagerDeps> = {}): DeviceManager {
  const bus = new Bus();
  bus.on((e) => events.push(e));
  return new DeviceManager({
    sources: (sources ?? [new FakeSource(path.join(root, 'cards'))]).map((s) => (isEntry(s) ? s : declared(s))),
    db,
    bus,
    settings: () => settingsDoc,
    enqueue: async (id, trigger) => {
      enqueued.push([id, trigger]);
      if (enqueueFails !== null) throw new Error(enqueueFails);
      return nextJob++;
    },
    onDeviceRemoved: (jobId) => removedJobs.push(jobId),
    notify: (ev) => notified.push(ev),
    now: () => clock,
    log: (_level, line) => logs.push(line),
    // The step asks whether a settings repair dropped a destination; no repair is the usual case, a test of the hold says otherwise.
    droppedDestinations: () => [],
    ...extra,
  });
}

beforeEach(async () => {
  db = openDb(':memory:');
  migrateDb(db);
  root = await mkdtemp(path.join(tmpdir(), 'aim-devices-'));
  settingsDoc = defaultSettings();
  settingsDoc.exporters = [FOLDER];
  events = [];
  notified = [];
  enqueued = [];
  enqueueFails = null;
  removedJobs = [];
  logs = [];
  nextJob = 1;
  clock = Date.parse('2026-01-01T00:00:00Z');
});

afterEach(async () => {
  db.sqlite.close();
  await rm(root, { recursive: true, force: true });
});

describe('DeviceManager', () => {
  it('auto-imports a DCIM card and records the volume', async () => {
    await card('basic');
    const dm = make();
    await dm.tick();
    expect(enqueued).toEqual([['fake-basic', 'auto']]);
    const d = dm.get('fake-basic');
    expect(d?.state).toBe('importing');
    expect(d?.jobId).toBe(1);
    const row = db.select().from(volumes).where(eq(volumes.id, 'fake-basic')).get();
    expect(row?.first_seen).toBe('2026-01-01T00:00:00.000Z');
    expect(row?.label).toBe('basic');
    expect(notified.map((n) => n.name)).toEqual(['card.detected']);
    expect(events.some((e) => e.type === 'device' && e.device.state === 'importing')).toBe(true);
  });

  it('keeps first_seen and refreshes last_seen for a known volume', async () => {
    await card('basic');
    await make().tick();
    clock += 60_000;
    await make().tick();
    const row = db.select().from(volumes).where(eq(volumes.id, 'fake-basic')).get();
    expect(row?.first_seen).toBe('2026-01-01T00:00:00.000Z');
    expect(row?.last_seen).toBe('2026-01-01T00:01:00.000Z');
  });

  it('marks a card without DCIM as not_camera when require_dcim is on', async () => {
    await card('docs', false);
    const dm = make();
    await dm.tick();
    expect(dm.get('fake-docs')?.state).toBe('not_camera');
    expect(dm.get('fake-docs')?.session).toBeUndefined();
    expect(enqueued).toEqual([]);
    expect(notified).toEqual([]);
  });

  it('marks ignored volumes and never opens them', async () => {
    await card('basic');
    db.insert(volumes).values({ id: 'fake-basic', ignored: 1 }).run();
    const dm = make();
    await dm.tick();
    expect(dm.get('fake-basic')?.state).toBe('ignored');
    expect(dm.get('fake-basic')?.session).toBeUndefined();
    expect(enqueued).toEqual([]);
  });

  it('waits when no exporter is enabled', async () => {
    await card('basic');
    settingsDoc.exporters = [];
    const dm = make();
    await dm.tick();
    expect(dm.hasExportersEnabled()).toBe(false);
    expect(dm.get('fake-basic')?.state).toBe('waiting');
    expect(dm.get('fake-basic')?.message).toBe('No exporters enabled');
    expect(dm.get('fake-basic')?.session).toBeDefined();
    expect(enqueued).toEqual([]);
  });

  it('asks on a new card but imports a known one', async () => {
    await card('basic');
    settingsDoc.general.ask_on_new_card = true;
    const dm = make();
    await dm.tick();
    expect(dm.get('fake-basic')?.state).toBe('waiting');
    expect(dm.get('fake-basic')?.message).toBe('New card: set rules or import');
    expect(enqueued).toEqual([]);

    const again = make();
    await again.tick();
    expect(again.get('fake-basic')?.state).toBe('importing');
    expect(enqueued).toEqual([['fake-basic', 'auto']]);
  });

  it('sets the first-seen time of a card whose row came from a settings file at its first plug-in, and keeps what the file brought', async () => {
    await card('basic');
    // A row as the settings file's write makes it: no first-seen and no last-seen time.
    db.insert(volumes).values({ id: 'fake-basic', nickname: 'From file', ignored: 0, rules: JSON.stringify({ auto_import: false }), label: 'FILE_LABEL' }).run();
    const dm = make();
    await dm.tick();
    const row = db.select().from(volumes).where(eq(volumes.id, 'fake-basic')).get();
    expect(row?.first_seen).toBe('2026-01-01T00:00:00.000Z');
    expect(row?.last_seen).toBe('2026-01-01T00:00:00.000Z');
    expect(row).toMatchObject({ nickname: 'From file', rules: JSON.stringify({ auto_import: false }) });
    // Seen again later, the first-seen time stays.
    const first = row?.first_seen;
    clock += 60_000;
    await dm.tick();
    expect(db.select().from(volumes).where(eq(volumes.id, 'fake-basic')).get()?.first_seen).toBe(first);
  });

  it('imports at once a card whose row came from a settings file, though "Ask on new card" is on, and does not wait', async () => {
    await card('basic');
    settingsDoc.general.ask_on_new_card = true;
    db.insert(volumes).values({ id: 'fake-basic', nickname: 'From file', ignored: 0 }).run();
    const dm = make();
    await dm.tick();
    expect(dm.get('fake-basic')?.state).toBe('importing');
    expect(dm.get('fake-basic')?.message).not.toBe('New card: set rules or import');
    expect(enqueued).toEqual([['fake-basic', 'auto']]);
  });

  it('waits when auto_import is off', async () => {
    await card('basic');
    settingsDoc.general.auto_import = false;
    const dm = make();
    await dm.tick();
    expect(dm.get('fake-basic')?.state).toBe('waiting');
    expect(dm.get('fake-basic')?.message).toBe('Auto-import is off');
    expect(enqueued).toEqual([]);
  });

  it('applies per-card rules over app settings', async () => {
    await card('basic');
    db.insert(volumes)
      .values({ id: 'fake-basic', rules: JSON.stringify({ auto_import: false }) })
      .run();
    const dm = make();
    await dm.tick();
    expect(dm.get('fake-basic')?.state).toBe('waiting');
    expect(dm.list()[0]?.hasRules).toBe(true);
  });

  it('shows an enqueue failure as an error', async () => {
    await card('basic');
    enqueueFails = 'queue down';
    const dm = make();
    await dm.tick();
    expect(dm.get('fake-basic')?.state).toBe('error');
    expect(dm.get('fake-basic')?.message).toBe('queue down');
  });

  it('fails the job and emits device_removed when the card disappears while importing', async () => {
    await card('basic');
    const dm = make();
    await dm.tick();
    await rm(path.join(root, 'cards', 'basic'), { recursive: true });
    await dm.tick();
    expect(removedJobs).toEqual([1]);
    expect(dm.get('fake-basic')).toBeUndefined();
    expect(events).toContainEqual({ type: 'device_removed', id: 'fake-basic' });
  });

  it('a removal after cardReleased does not cancel the job', async () => {
    await card('basic');
    const dm = make();
    await dm.tick();
    const jobId = dm.get('fake-basic')?.jobId;
    expect(jobId).toBe(1);
    dm.cardReleased('fake-basic', 1);
    await rm(path.join(root, 'cards', 'basic'), { recursive: true });
    await dm.tick();
    expect(removedJobs).toEqual([]);
    expect(dm.get('fake-basic')).toBeUndefined();
    expect(events).toContainEqual({ type: 'device_removed', id: 'fake-basic' });
  });

  it('ignores cardReleased for another job or card: the removal still cancels the job', async () => {
    await card('basic');
    const dm = make();
    await dm.tick();
    dm.cardReleased('fake-basic', 2);
    dm.cardReleased('fake-other', 1);
    await rm(path.join(root, 'cards', 'basic'), { recursive: true });
    await dm.tick();
    expect(removedJobs).toEqual([1]);
    expect(dm.get('fake-basic')).toBeUndefined();
  });

  it('finishes a job: done, session closed with unmount_when_done, card.removable', async () => {
    await card('basic');
    const dm = make();
    await dm.tick();
    await dm.jobFinished('fake-basic', 'success');
    const d = dm.get('fake-basic');
    expect(d?.state).toBe('done');
    expect(d?.jobId).toBeUndefined();
    expect(d?.session).toBeUndefined();
    expect(notified.map((n) => n.name)).toEqual(['card.detected', 'card.removable']);
  });

  it('sends no card.removable for a finished card that stays mounted (unmount_when_done off)', async () => {
    await card('basic');
    settingsDoc.general.unmount_when_done = false;
    const dm = make();
    await dm.tick();
    await dm.jobFinished('fake-basic', 'success');
    const d = dm.get('fake-basic');
    expect(d?.state).toBe('done');
    expect(d?.session).toBeDefined();
    expect(notified.map((n) => n.name)).toEqual(['card.detected']);
  });

  it('sends no card.removable when the unmount after the job fails', async () => {
    const src: Source = {
      kind: 'block',
      poll: async () => [{ id: 'A', sourceKind: 'block', sourceInstance: 'block', devPath: '/dev/sdb1', label: 'A' }],
      open: async (dev) => ({
        ...okSession(dev.id),
        close: async () => {
          throw new Error('target is busy');
        },
      }),
    };
    const dm = make([src]);
    await dm.tick();
    await dm.jobFinished('A', 'success');
    expect(dm.get('A')?.state).toBe('done');
    expect(logs).toContain('unmount of A failed: target is busy');
    expect(notified.map((n) => n.name)).toEqual(['card.detected']);
  });

  it('keeps the session when unmount_when_done is off, and reports failures as error', async () => {
    await card('basic');
    settingsDoc.general.unmount_when_done = false;
    const dm = make();
    await dm.tick();
    await dm.jobFinished('fake-basic', 'failed', 'boom');
    const d = dm.get('fake-basic');
    expect(d?.state).toBe('error');
    expect(d?.message).toBe('boom');
    expect(d?.session).toBeDefined();
    expect(notified.map((n) => n.name)).toEqual(['card.detected']);
  });

  it('jobStarted sets importing; unmount refuses while importing', async () => {
    await card('basic');
    settingsDoc.general.auto_import = false;
    const dm = make();
    await dm.tick();
    dm.jobStarted('fake-basic', 7);
    expect(dm.get('fake-basic')?.state).toBe('importing');
    expect(dm.get('fake-basic')?.jobId).toBe(7);
    await expect(dm.unmount('fake-basic')).rejects.toBeInstanceOf(ConflictError);
    dm.setState('fake-basic', 'waiting');
    await dm.unmount('fake-basic');
    expect(dm.get('fake-basic')?.state).toBe('done');
    expect(dm.get('fake-basic')?.message).toBe('Unmounted');
    expect(dm.get('fake-basic')?.session).toBeUndefined();
  });

  it('openSession reuses the open session and reopens after unmount', async () => {
    await card('basic');
    settingsDoc.general.auto_import = false;
    const dm = make();
    await dm.tick();
    const a = await dm.openSession('fake-basic');
    expect(await dm.openSession('fake-basic')).toBe(a);
    await dm.unmount('fake-basic');
    expect(await dm.openSession('fake-basic')).not.toBe(a);
  });

  it('openSession during the first mount joins it instead of opening the card twice', async () => {
    const info: DeviceInfo = { id: 'slow', sourceKind: 'fake', sourceInstance: 'fake', label: 'Slow' };
    let opens = 0;
    let finishOpen = (): void => {};
    const session = okSession('slow');
    const src: Source = {
      kind: 'fake',
      poll: async () => [info],
      open: () => {
        opens++;
        return new Promise<SourceSession>((resolve) => {
          finishOpen = () => resolve(session);
        });
      },
    };
    settingsDoc.general.auto_import = false;
    const dm = make([src]);
    const ticking = dm.tick();
    while (dm.get('slow') === undefined || opens === 0) await new Promise((r) => setImmediate(r));
    const manual = dm.openSession('slow');
    finishOpen();
    await ticking;
    expect(await manual).toBe(session);
    expect(opens).toBe(1);
    expect(dm.get('slow')?.session).toBe(session);
    expect(await dm.openSession('slow')).toBe(session);
    expect(opens).toBe(1);
  });

  it('openSession failure sets error and rethrows', async () => {
    const info: DeviceInfo = { id: 'bad', sourceKind: 'fake', sourceInstance: 'fake', label: 'Bad' };
    let opens = 0;
    const src: Source = {
      kind: 'fake',
      poll: async () => [info],
      open: async () => {
        opens++;
        if (opens === 1) return okSession('bad');
        throw new Error('mount failed');
      },
    };
    settingsDoc.general.auto_import = false;
    const dm = make([src]);
    await dm.tick();
    await dm.unmount('bad');
    await expect(dm.openSession('bad')).rejects.toThrow('mount failed');
    expect(dm.get('bad')?.state).toBe('error');
    expect(dm.get('bad')?.message).toBe('mount failed');
  });

  it('shows an error state when the initial mount fails', async () => {
    const src: Source = {
      kind: 'fake',
      poll: async () => [{ id: 'bad', sourceKind: 'fake', sourceInstance: 'fake' }],
      open: async () => {
        throw new Error('no filesystem');
      },
    };
    const dm = make([src]);
    await dm.tick();
    expect(dm.get('bad')?.state).toBe('error');
    expect(dm.get('bad')?.message).toBe('no filesystem');
  });

  it('setNewFiles shows in list(); nickname is read fresh', async () => {
    await card('basic');
    settingsDoc.general.auto_import = false;
    const dm = make();
    await dm.tick();
    dm.setNewFiles('fake-basic', 12);
    db.update(volumes).set({ nickname: 'Nikon' }).where(eq(volumes.id, 'fake-basic')).run();
    const v = dm.list()[0];
    expect(v).toMatchObject({ id: 'fake-basic', newFiles: 12, nickname: 'Nikon', hasRules: false, sourceKind: 'fake' });
  });

  it('warns both devices that share an id and clears it when one leaves', async () => {
    const mk = (devPath: string): DeviceInfo => ({ id: 'dup', sourceKind: 'fake', sourceInstance: 'fake', devPath, label: 'X' });
    let present = [mk('/dev/a'), mk('/dev/b')];
    const stub: Source = { kind: 'fake', poll: async () => present, open: async () => okSession('dup') };
    settingsDoc.general.auto_import = false;
    const dm = make([stub]);
    await dm.tick();
    const views = dm.list();
    expect(views).toHaveLength(2);
    expect(views.every((v) => v.warning === 'Another connected card has the same ID')).toBe(true);
    present = [mk('/dev/a')];
    await dm.tick();
    expect(dm.list()).toHaveLength(1);
    expect(dm.list()[0]?.warning).toBeUndefined();
  });

  it('treats a different card on the same devPath as a removal and a fresh add', async () => {
    const closed: string[] = [];
    let opens = 0;
    let current: DeviceInfo = { id: 'A', sourceKind: 'block', sourceInstance: 'block', devPath: '/dev/sdb1', label: 'A' };
    const src: Source = {
      kind: 'block',
      poll: async () => [current],
      open: async (d) => {
        opens++;
        return {
          ...okSession(d.id),
          close: async () => {
            closed.push(d.id);
          },
        };
      },
    };
    settingsDoc.general.unmount_when_done = false;
    const dm = make([src]);
    await dm.tick();
    await dm.jobFinished('A', 'success'); // A now reads "safe to remove", its mount still open
    expect(dm.list()).toMatchObject([{ id: 'A', state: 'done' }]);

    current = { id: 'B', sourceKind: 'block', sourceInstance: 'block', devPath: '/dev/sdb1', label: 'B' };
    await dm.tick();
    expect(events).toContainEqual({ type: 'device_removed', id: 'A' });
    expect(closed).toEqual(['A']);
    const views = dm.list();
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({ id: 'B', state: 'importing', jobId: 2, label: 'B' });
    expect(opens).toBe(2);
    expect(enqueued).toEqual([
      ['A', 'auto'],
      ['B', 'auto'],
    ]);
    expect(db.select().from(volumes).where(eq(volumes.id, 'B')).get()).toBeDefined();
  });

  it('holds a second card with the same id: one session, one import, both warned', async () => {
    const dup = 'Another connected card has the same ID';
    let opens = 0;
    const mk = (devPath: string): DeviceInfo => ({ id: 'X', sourceKind: 'block', sourceInstance: 'block', devPath });
    const src: Source = {
      kind: 'block',
      poll: async () => [mk('/dev/sdb1'), mk('/dev/sdc1')],
      open: async () => {
        opens++;
        return okSession('X');
      },
    };
    const dm = make([src]);
    await dm.tick();
    await dm.tick();
    expect(opens).toBe(1);
    expect(enqueued).toEqual([['X', 'auto']]);
    expect(notified.map((n) => n.name)).toEqual(['card.detected']);
    const views = dm.list();
    expect(views).toHaveLength(2);
    expect(views[0]).toMatchObject({ state: 'importing', jobId: 1, warning: dup });
    expect(views[1]).toMatchObject({ state: 'waiting', message: dup, warning: dup });
    expect(views[1]?.jobId).toBeUndefined();
  });

  it('removing a held duplicate leaves the mount of the other card alone', async () => {
    const calls: string[] = [];
    const mk = (devPath: string): DeviceInfo => ({ id: 'X', sourceKind: 'block', sourceInstance: 'block', devPath });
    let present = [mk('/dev/sdb1'), mk('/dev/sdc1')];
    const src = {
      kind: 'block' as const,
      poll: async () => present,
      open: async (): Promise<SourceSession> => ({
        ...okSession('X'),
        close: async () => {
          calls.push('close');
        },
      }),
      forceUnmount: async (id: string) => {
        calls.push(`force:${id}`);
      },
    };
    const dm = make([src]);
    await dm.tick();
    present = [mk('/dev/sdb1')];
    await dm.tick();
    expect(calls).toEqual([]);
    expect(removedJobs).toEqual([]);
    expect(dm.list()).toHaveLength(1);
    expect(dm.list()[0]).toMatchObject({ id: 'X', state: 'importing', warning: undefined });
  });

  it('removing the card that owns the mount force-unmounts it while a duplicate is held', async () => {
    const dup = 'Another connected card has the same ID';
    const calls: string[] = [];
    const mk = (devPath: string): DeviceInfo => ({ id: 'X', sourceKind: 'block', sourceInstance: 'block', devPath });
    let present = [mk('/dev/sdb1'), mk('/dev/sdc1')];
    const src = {
      kind: 'block' as const,
      poll: async () => present,
      open: async (): Promise<SourceSession> => ({
        ...okSession('X'),
        close: async () => {
          calls.push('close');
        },
      }),
      forceUnmount: async (id: string) => {
        calls.push(`force:${id}`);
      },
    };
    const dm = make([src]);
    await dm.tick();
    present = [mk('/dev/sdc1')];
    await dm.tick();
    expect(calls).toEqual(['close', 'force:X']);
    expect(removedJobs).toEqual([1]);
    expect(dm.list()).toHaveLength(1);
    expect(dm.list()[0]).toMatchObject({ id: 'X', state: 'waiting', message: dup });
  });

  it('opens a card that moves to another devPath within one poll instead of holding it', async () => {
    let devPath = '/dev/sdb1';
    let opens = 0;
    const src: Source = {
      kind: 'block',
      poll: async () => [{ id: 'X', sourceKind: 'block', sourceInstance: 'block', devPath }],
      open: async () => {
        opens++;
        return okSession('X');
      },
    };
    settingsDoc.general.auto_import = false;
    const dm = make([src]);
    await dm.tick();
    devPath = '/dev/sdc1';
    await dm.tick();
    expect(opens).toBe(2);
    expect(dm.list()).toHaveLength(1);
    expect(dm.list()[0]).toMatchObject({ state: 'waiting', message: 'Auto-import is off' });
    expect(dm.list()[0]?.warning).toBeUndefined();
  });

  it('logs a failing source once and keeps its devices', async () => {
    await card('basic');
    let fail = false;
    const inner = new FakeSource(path.join(root, 'cards'));
    const flaky: Source = {
      kind: 'fake',
      poll: async () => {
        if (fail) throw new Error('poll broke');
        return inner.poll();
      },
      open: (d) => inner.open(d),
    };
    const dm = make([flaky]);
    await dm.tick();
    fail = true;
    await dm.tick();
    await dm.tick();
    expect(logs).toHaveLength(1);
    expect(dm.get('fake-basic')).toBeDefined();
    expect(removedJobs).toEqual([]);
  });

  it('ignores a tick while another is running', async () => {
    let calls = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const slow: Source = {
      kind: 'fake',
      poll: async () => {
        calls++;
        await gate;
        return [];
      },
      open: async () => {
        throw new Error('unused');
      },
    };
    const dm = make([slow]);
    const first = dm.tick();
    await dm.tick();
    release();
    await first;
    expect(calls).toBe(1);
  });

  it('tolerates job callbacks for a device that is gone', async () => {
    await card('basic');
    const dm = make();
    await dm.tick();
    await rm(path.join(root, 'cards', 'basic'), { recursive: true });
    await dm.tick();
    await expect(dm.jobFinished('fake-basic', 'failed', 'Device removed')).resolves.toBeUndefined();
    expect(() => dm.jobStarted('fake-basic', 9)).not.toThrow();
    expect(() => dm.setNewFiles('fake-basic', 1)).not.toThrow();
    expect(dm.get('fake-basic')).toBeUndefined();
  });

  it('ignores non-terminal job statuses in jobFinished', async () => {
    await card('basic');
    const dm = make();
    await dm.tick();
    await dm.jobFinished('fake-basic', 'running');
    const d = dm.get('fake-basic');
    expect(d?.state).toBe('importing');
    expect(d?.jobId).toBe(1);
    expect(d?.session).toBeDefined();
    expect(notified.map((n) => n.name)).toEqual(['card.detected']);
  });

  it('still reaches not_camera when closing the session throws', async () => {
    const session: SourceSession = {
      ...okSession('x'),
      hasCameraFolders: async () => false,
      close: async () => {
        throw new Error('umount busy');
      },
    };
    const src: Source = { kind: 'fake', poll: async () => [{ id: 'x', sourceKind: 'fake', sourceInstance: 'fake' }], open: async () => session };
    const dm = make([src]);
    await dm.tick();
    expect(dm.get('x')?.state).toBe('not_camera');
    expect(logs).toHaveLength(1);
  });

  it('on removal closes the session and then force-unmounts', async () => {
    const calls: string[] = [];
    const session: SourceSession = {
      ...okSession('x'),
      close: async () => {
        calls.push('close');
      },
    };
    let present = true;
    const src = {
      kind: 'block' as const,
      poll: async () => (present ? [{ id: 'x', sourceKind: 'block' as const, sourceInstance: 'block' }] : []),
      open: async () => session,
      forceUnmount: async (id: string) => {
        calls.push(`force:${id}`);
      },
    };
    settingsDoc.general.auto_import = false;
    const dm = make([src]);
    await dm.tick();
    present = false;
    await dm.tick();
    expect(calls).toEqual(['close', 'force:x']);
    expect(dm.get('x')).toBeUndefined();
  });

  it('start polls on an interval and stop halts it', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const src: Source = {
        kind: 'fake',
        poll: async () => {
          calls++;
          return [];
        },
        open: async () => {
          throw new Error('unused');
        },
      };
      const dm = make([src]);
      dm.start(1000);
      await vi.advanceTimersByTimeAsync(2500);
      expect(calls).toBe(2);
      await dm.stop();
      await vi.advanceTimersByTimeAsync(5000);
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('hasRules is false for rules that cannot be read', async () => {
    await card('basic');
    db.insert(volumes).values({ id: 'fake-basic', rules: 'not json' }).run();
    settingsDoc.general.auto_import = false;
    const dm = make();
    await dm.tick();
    expect(dm.list()[0]?.hasRules).toBe(false);
  });

  it('pollNow waits for the poll in progress and then polls again', async () => {
    let calls = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const slow: Source = {
      kind: 'fake',
      poll: async () => {
        calls++;
        if (calls === 1) await gate;
        return [];
      },
      open: async () => {
        throw new Error('unused');
      },
    };
    const dm = make([slow]);
    const first = dm.tick();
    const now = dm.pollNow();
    release();
    await first;
    await now;
    expect(calls).toBe(2);
  });

  it('announce re-emits a connected card and skips an unknown one', async () => {
    await card('basic');
    settingsDoc.general.auto_import = false;
    const dm = make();
    await dm.tick();
    db.update(volumes).set({ nickname: 'Nikon' }).where(eq(volumes.id, 'fake-basic')).run();
    events = [];
    dm.announce('fake-basic');
    dm.announce('fake-nope');
    expect(events).toEqual([{ type: 'device', device: expect.objectContaining({ id: 'fake-basic', nickname: 'Nikon' }) }]);
  });

  it('require returns a connected card and throws NotFoundError for an unknown one', async () => {
    await card('basic');
    const dm = make();
    await dm.tick();
    expect(dm.require('fake-basic').info.id).toBe('fake-basic');
    expect(() => dm.require('fake-nope')).toThrow(NotFoundError);
  });
});

describe('the add-time gate after its open resolves', () => {
  /** A source whose opens wait until the test settles them; `present` drives what poll reports. */
  function slowSource(info: DeviceInfo) {
    const pending: Array<{ resolve: (s: SourceSession) => void; reject: (e: Error) => void }> = [];
    const src = {
      present: true,
      kind: 'fake' as const,
      poll: async () => (src.present ? [info] : []),
      open: () =>
        new Promise<SourceSession>((resolve, reject) => {
          pending.push({ resolve, reject });
        }),
    };
    const opened = async (): Promise<void> => {
      while (pending.length === 0) await new Promise((r) => setImmediate(r));
    };
    return { src, pending, opened };
  }

  it('leaves a card a job took over during the open alone: no auto enqueue, still importing', async () => {
    const { src, pending, opened } = slowSource({ id: 'slow', sourceKind: 'fake', sourceInstance: 'fake' });
    const dm = make([src]);
    const ticking = dm.tick();
    await opened();
    expect(dm.get('slow')?.state).toBe('detected');
    dm.jobStarted('slow', 7);
    pending[0]?.resolve(okSession('slow'));
    await ticking;
    expect(dm.get('slow')).toMatchObject({ state: 'importing', jobId: 7 });
    expect(enqueued).toEqual([]);
    expect(notified).toEqual([]);
  });

  it('does not mark a card a job took over as error when the open fails', async () => {
    const { src, pending, opened } = slowSource({ id: 'slow', sourceKind: 'fake', sourceInstance: 'fake' });
    const dm = make([src]);
    const ticking = dm.tick();
    await opened();
    dm.jobStarted('slow', 7);
    pending[0]?.reject(new Error('mount failed'));
    await ticking;
    expect(dm.get('slow')).toMatchObject({ state: 'importing', jobId: 7 });
  });

  /** A card whose DCIM check waits until the test ends it; `checking()` resolves once it started. */
  function slowDcim(id: string) {
    let finish = (): void => {};
    let started = false;
    const result = new Promise<boolean>((resolve) => {
      finish = () => resolve(true);
    });
    const session: SourceSession = {
      ...okSession(id),
      hasCameraFolders: () => {
        started = true;
        return result;
      },
    };
    const src: Source = { kind: 'fake', poll: async () => [{ id, sourceKind: 'fake', sourceInstance: 'fake' }], open: async () => session };
    const checking = async (): Promise<void> => {
      while (!started) await new Promise((r) => setImmediate(r));
    };
    return { src, checking, finish: () => finish() };
  }

  it('answers with the settings of the moment the DCIM check ends, not of its start', async () => {
    const { src, checking, finish } = slowDcim('slow');
    settingsDoc.exporters = [];
    const dm = make([src]);
    const ticking = dm.tick();
    await checking();
    // A reload during the check; reevaluate leaves a card in the gate to the gate.
    settingsDoc.exporters = [FOLDER];
    expect(await dm.reevaluate()).toBe(false);
    finish();
    await ticking;
    expect(enqueued).toEqual([['slow', 'auto']]);
    expect(dm.get('slow')).toMatchObject({ state: 'importing', jobId: 1 });
  });

  it('answers with the card rules of the moment the DCIM check ends', async () => {
    const { src, checking, finish } = slowDcim('slow');
    const dm = make([src]);
    const ticking = dm.tick();
    await checking();
    db.update(volumes).set({ rules: JSON.stringify({ auto_import: false }) }).where(eq(volumes.id, 'slow')).run();
    finish();
    await ticking;
    expect(enqueued).toEqual([]);
    expect(dm.get('slow')).toMatchObject({ state: 'waiting', message: 'Auto-import is off' });
  });

  it('checks DCIM with the card rules of the moment the open ends', async () => {
    const { src, pending, opened } = slowSource({ id: 'slow', sourceKind: 'fake', sourceInstance: 'fake' });
    const dm = make([src]);
    const ticking = dm.tick();
    await opened();
    db.update(volumes).set({ rules: JSON.stringify({ require_dcim: false }) }).where(eq(volumes.id, 'slow')).run();
    pending[0]?.resolve({ ...okSession('slow'), hasCameraFolders: async () => false });
    await ticking;
    expect(enqueued).toEqual([['slow', 'auto']]);
    expect(dm.get('slow')).toMatchObject({ state: 'importing', jobId: 1 });
  });

  it('sets a card ignored during the DCIM check aside instead of importing it', async () => {
    const { src, checking, finish } = slowDcim('slow');
    const dm = make([src]);
    const ticking = dm.tick();
    await checking();
    db.update(volumes).set({ ignored: 1 }).where(eq(volumes.id, 'slow')).run();
    // The PATCH's re-evaluation leaves the card to the gate it is in.
    expect(await dm.reevaluate('slow')).toBe(false);
    finish();
    await ticking;
    expect(enqueued).toEqual([]);
    expect(notified).toEqual([]);
    expect(dm.get('slow')).toMatchObject({ state: 'ignored', message: undefined, session: undefined });
  });

  it('does not gate a card that was pulled while it was being opened again', async () => {
    const { src, pending, opened } = slowSource({ id: 'slow', sourceKind: 'fake', sourceInstance: 'fake' });
    db.insert(volumes).values({ id: 'slow', ignored: 1 }).run();
    const dm = make([src]);
    await dm.tick();
    expect(dm.get('slow')?.state).toBe('ignored');
    db.update(volumes).set({ ignored: 0 }).where(eq(volumes.id, 'slow')).run();
    const reevaluating = dm.reevaluate('slow');
    await opened();
    src.present = false;
    await dm.tick();
    expect(dm.get('slow')).toBeUndefined();
    events = [];
    pending[0]?.resolve(okSession('slow'));
    await reevaluating;
    expect(enqueued).toEqual([]);
    expect(events).toEqual([]);
  });
});

describe('DeviceManager.reevaluate', () => {
  it('starts a card that waited for an exporter once one is enabled', async () => {
    await card('basic');
    settingsDoc.exporters = [];
    const dm = make();
    await dm.tick();
    expect(dm.get('fake-basic')?.message).toBe('No exporters enabled');
    settingsDoc.exporters = [FOLDER];
    expect(await dm.reevaluate()).toBe(true);
    expect(enqueued).toEqual([['fake-basic', 'auto']]);
    expect(dm.get('fake-basic')).toMatchObject({ state: 'importing', jobId: 1 });
  });

  it('leaves a card whose gate gives the same answer alone, without an event', async () => {
    await card('basic');
    settingsDoc.general.auto_import = false;
    const dm = make();
    await dm.tick();
    events = [];
    expect(await dm.reevaluate()).toBe(false);
    expect(dm.get('fake-basic')).toMatchObject({ state: 'waiting', message: 'Auto-import is off' });
    expect(events).toEqual([]);
  });

  it('skips cards that are not waiting or ignored', async () => {
    await card('basic');
    const dm = make();
    await dm.tick();
    expect(dm.get('fake-basic')?.state).toBe('importing');
    expect(await dm.reevaluate('fake-basic')).toBe(false);
    expect(enqueued).toHaveLength(1);
  });

  it('releases a card that is now ignored and opens it again once it is not', async () => {
    await card('basic');
    settingsDoc.general.auto_import = false;
    const dm = make();
    await dm.tick();
    expect(dm.get('fake-basic')?.session).toBeDefined();

    db.update(volumes).set({ ignored: 1 }).where(eq(volumes.id, 'fake-basic')).run();
    expect(await dm.reevaluate('fake-basic')).toBe(true);
    expect(dm.get('fake-basic')).toMatchObject({ state: 'ignored', message: undefined, session: undefined });
    expect(await dm.reevaluate('fake-basic')).toBe(false);

    db.update(volumes).set({ ignored: 0 }).where(eq(volumes.id, 'fake-basic')).run();
    expect(await dm.reevaluate('fake-basic')).toBe(true);
    expect(dm.get('fake-basic')).toMatchObject({ state: 'waiting', message: 'Auto-import is off' });
    expect(dm.get('fake-basic')?.session).toBeDefined();
  });

  it('checks DCIM when it opens a card that is no longer ignored', async () => {
    await card('docs', false);
    db.insert(volumes).values({ id: 'fake-docs', ignored: 1 }).run();
    const dm = make();
    await dm.tick();
    expect(dm.get('fake-docs')?.state).toBe('ignored');
    db.update(volumes).set({ ignored: 0 }).where(eq(volumes.id, 'fake-docs')).run();
    await dm.reevaluate();
    expect(dm.get('fake-docs')).toMatchObject({ state: 'not_camera', session: undefined });
    expect(enqueued).toEqual([]);
  });

  it('keeps a new card on its question until it has rules', async () => {
    await card('basic');
    settingsDoc.general.ask_on_new_card = true;
    const dm = make();
    await dm.tick();
    expect(dm.get('fake-basic')?.message).toBe('New card: set rules or import');
    expect(await dm.reevaluate()).toBe(false);
    db.update(volumes).set({ rules: JSON.stringify({ clock_offset: '+1h' }) }).where(eq(volumes.id, 'fake-basic')).run();
    expect(await dm.reevaluate('fake-basic')).toBe(true);
    expect(enqueued).toEqual([['fake-basic', 'auto']]);
  });

  it('keeps a held duplicate held while the card it shares an id with starts', async () => {
    const dup = 'Another connected card has the same ID';
    let opens = 0;
    const mk = (devPath: string): DeviceInfo => ({ id: 'X', sourceKind: 'block', sourceInstance: 'block', devPath });
    const src: Source = {
      kind: 'block',
      poll: async () => [mk('/dev/sdb1'), mk('/dev/sdc1')],
      open: async () => {
        opens++;
        return okSession('X');
      },
    };
    settingsDoc.general.auto_import = false;
    const dm = make([src]);
    await dm.tick();
    settingsDoc.general.auto_import = true;
    expect(await dm.reevaluate()).toBe(true);
    expect(opens).toBe(1);
    expect(enqueued).toEqual([['X', 'auto']]);
    expect(dm.list()).toMatchObject([
      { state: 'importing', jobId: 1 },
      { state: 'waiting', message: dup },
    ]);
  });

  it('opens a card again that is no longer ignored once its unmount ends', async () => {
    let endClose = (): void => {};
    let closing = false;
    const first: SourceSession = {
      ...okSession('X'),
      close: () => {
        closing = true;
        return new Promise<void>((resolve) => {
          endClose = resolve;
        });
      },
    };
    let opens = 0;
    const src: Source = {
      kind: 'fake',
      poll: async () => [{ id: 'X', sourceKind: 'fake', sourceInstance: 'fake' }],
      open: async () => (++opens === 1 ? first : okSession('X')),
    };
    settingsDoc.general.auto_import = false;
    const dm = make([src]);
    await dm.tick();
    db.update(volumes).set({ ignored: 1 }).where(eq(volumes.id, 'X')).run();
    const ignoring = dm.reevaluate('X');
    while (!closing) await new Promise((r) => setImmediate(r));
    expect(dm.get('X')?.state).toBe('ignored');
    // Cleared while the card unmounts: the re-evaluation leaves the card to the gate it is in.
    db.update(volumes).set({ ignored: 0 }).where(eq(volumes.id, 'X')).run();
    expect(await dm.reevaluate('X')).toBe(false);
    endClose();
    await ignoring;
    expect(opens).toBe(2);
    expect(dm.get('X')).toMatchObject({ state: 'waiting', message: 'Auto-import is off' });
    expect(dm.get('X')?.session).toBeDefined();
  });

  it('runs one gate per card when two re-evaluations overlap', async () => {
    await card('basic');
    settingsDoc.exporters = [];
    const dm = make();
    await dm.tick();
    settingsDoc.exporters = [FOLDER];
    const results = await Promise.all([dm.reevaluate(), dm.reevaluate('fake-basic')]);
    expect(results).toEqual([true, false]);
    expect(enqueued).toEqual([['fake-basic', 'auto']]);
    expect(dm.get('fake-basic')?.state).toBe('importing');
  });
});

describe('busy cameras', () => {
  const ID = 'ptp-6012345';
  const FALLBACK_ID = 'ptp-Nikon Z 6_2-usb:001,004';

  const volumeIds = (): string[] => db.select({ id: volumes.id }).from(volumes).all().map((r) => r.id);

  /** A camera with a serial number, busy at first: listed by its fallback ID until it answers. */
  function serialCamera(problem?: string) {
    const src = {
      busy: true,
      kind: 'ptp' as const,
      poll: async (): Promise<DeviceInfo[]> => [
        src.busy
          ? { id: FALLBACK_ID, sourceKind: 'ptp', sourceInstance: 'ptp', port: 'usb:001,004', model: 'Nikon Z 6_2', busy: true, ...(problem === undefined ? {} : { problem }) }
          : { id: ID, sourceKind: 'ptp', sourceInstance: 'ptp', port: 'usb:001,004', model: 'Nikon Z 6_2' },
      ],
      open: async (): Promise<SourceSession> => okSession(ID),
    };
    return src;
  }

  it('writes no row for a camera polled busy; free under its serial, that is its one row', async () => {
    const src = serialCamera();
    const dm = make([src]);
    await dm.tick();
    expect(dm.get(FALLBACK_ID)).toMatchObject({ state: 'error', message: 'Camera busy or locked' });
    expect(volumeIds()).toEqual([]);

    src.busy = false;
    await dm.tick();
    expect(dm.get(FALLBACK_ID)).toBeUndefined();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', isNew: true });
    expect(volumeIds()).toEqual([ID]);
  });

  it('refuses a manual import of a camera polled busy, and writes no row for it', async () => {
    const worker = await startWorker({ sources: [serialCamera()] });
    try {
      await worker.waitFor((s) => s.devices.some((d) => d.id === FALLBACK_ID && d.state === 'error'), 15_000);
      const res = await worker.post(`/devices/${encodeURIComponent(FALLBACK_ID)}/import`, {});
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'Camera busy or locked' });
      expect(worker.db.select().from(volumes).all()).toEqual([]);
      expect(worker.db.select().from(jobs).all()).toEqual([]);
    } finally {
      await worker.stop();
    }
  });

  /** A camera on one port: `busy` is what its poll reports (with `problem` as its own words), `openFails` what its open() throws. */
  function camera() {
    const src = {
      busy: false,
      problem: undefined as string | undefined,
      openFails: undefined as Error | undefined,
      opens: 0,
      kind: 'ptp' as const,
      poll: async (): Promise<DeviceInfo[]> => [
        { id: ID, sourceKind: 'ptp', sourceInstance: 'ptp', port: 'usb:001,004', model: 'Nikon Z 6_2', ...(src.busy ? { busy: true, ...(src.problem === undefined ? {} : { problem: src.problem }) } : {}) },
      ],
      open: async (): Promise<SourceSession> => {
        src.opens++;
        if (src.openFails) throw src.openFails;
        return okSession(ID);
      },
    };
    return src;
  }

  it('shows a camera polled busy as error / Camera busy or locked without opening it', async () => {
    const src = camera();
    src.busy = true;
    const dm = make([src]);
    await dm.tick();
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'error', message: 'Camera busy or locked' });
    expect(dm.list()[0]?.busy).toBe(true);
    expect(src.opens).toBe(0);
    expect(enqueued).toEqual([]);
    expect(notified).toEqual([]);
  });

  it('admits the camera as if just plugged in once a poll finds it free, writing its row then', async () => {
    const src = camera();
    src.busy = true;
    const dm = make([src]);
    await dm.tick();
    expect(volumeIds()).toEqual([]);
    src.busy = false;
    await dm.tick();
    expect(volumeIds()).toEqual([ID]);
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 1, message: undefined, isNew: true });
    expect(dm.list()[0]?.busy).toBeUndefined();
    expect(src.opens).toBe(1);
    expect(enqueued).toEqual([[ID, 'auto']]);
    expect(notified.map((n) => n.name)).toEqual(['card.detected']);
  });

  const HOLDER = 'AIM cannot open the camera: darktable (pid 4321) is using it. Close that program and try again.';

  it("shows a camera polled busy with its own words as error with those words, and admits it once a poll finds it free", async () => {
    const src = camera();
    src.busy = true;
    src.problem = HOLDER;
    const dm = make([src]);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'error', message: HOLDER });
    expect(dm.list()[0]?.busy).toBe(true);
    expect(src.opens).toBe(0);
    src.busy = false;
    src.problem = undefined;
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', message: undefined });
    expect(src.opens).toBe(1);
  });

  it('shows the new sentence when a later poll names another holder, or another process, and keeps a named holder when a later poll names none', async () => {
    const src = camera();
    src.busy = true;
    src.problem = HOLDER;
    const dm = make([src]);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'error', message: HOLDER });
    const OTHER_PID = 'AIM cannot open the camera: darktable (pid 9876) is using it. Close that program and try again.';
    const OTHER_PROGRAM = 'AIM cannot open the camera: digiKam (pid 1234) is using it. Close that program and try again.';
    src.problem = OTHER_PID;
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'error', message: OTHER_PID });
    src.problem = OTHER_PROGRAM;
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'error', message: OTHER_PROGRAM });
    src.problem = undefined;
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'error', message: OTHER_PROGRAM });
    expect(src.opens).toBe(0);
  });

  it('shows the holder a poll names over the plain busy sentence of an open that failed busy', async () => {
    const src = camera();
    src.openFails = new BusyError('Camera busy or locked');
    const dm = make([src]);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'error', message: 'Camera busy or locked' });
    src.busy = true;
    src.problem = HOLDER;
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'error', message: HOLDER });
  });

  it('says the holder from a BusyError of open(), and opens again once the camera is free', async () => {
    const src = camera();
    src.openFails = new BusyError(HOLDER);
    const dm = make([src]);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'error', message: HOLDER });
    src.openFails = undefined;
    await dm.tick();
    expect(dm.get(ID)?.state).toBe('importing');
  });

  it('refuses a manual import of a camera polled busy with its own words, saying them', async () => {
    const worker = await startWorker({ sources: [serialCamera(HOLDER)] });
    try {
      await worker.waitFor((s) => s.devices.some((d) => d.id === FALLBACK_ID && d.state === 'error'), 15_000);
      const res = await worker.post(`/devices/${encodeURIComponent(FALLBACK_ID)}/import`, {});
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: HOLDER });
      expect(worker.db.select().from(volumes).all()).toEqual([]);
    } finally {
      await worker.stop();
    }
  });

  it('maps a BusyError from open() to the same state and message, and opens again once the camera is free', async () => {
    const src = camera();
    src.openFails = new BusyError();
    const dm = make([src]);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'error', message: 'Camera busy or locked' });

    src.openFails = undefined;
    await dm.tick();
    expect(dm.get(ID)?.state).toBe('importing');
    expect(src.opens).toBe(2);
  });

  it("maps a BusyError from a job's open to the same state and message", async () => {
    const src = camera();
    settingsDoc.general.auto_import = false;
    const dm = make([src]);
    await dm.tick();
    await dm.unmount(ID);
    src.openFails = new BusyError();
    await expect(dm.openSession(ID)).rejects.toBeInstanceOf(BusyError);
    expect(dm.get(ID)).toMatchObject({ state: 'error', message: 'Camera busy or locked' });
  });

  it('shows a camera that is busy when listed for its DCIM check as Camera busy or locked, and admits it once free', async () => {
    let listBusy = true;
    const src: Source = {
      kind: 'ptp',
      poll: async () => [{ id: ID, sourceKind: 'ptp', sourceInstance: 'ptp', port: 'usb:001,004' }],
      open: async () => ({
        ...okSession(ID),
        hasCameraFolders: async () => {
          if (listBusy) throw new BusyError();
          return true;
        },
      }),
    };
    const dm = make([src]);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'error', message: 'Camera busy or locked' });
    expect(dm.get(ID)?.session).toBeUndefined();

    listBusy = false;
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 1 });
  });

  it('leaves a camera that failed for another reason in error', async () => {
    const src = camera();
    src.openFails = new Error('Cannot open the camera: Error: No camera found.');
    const dm = make([src]);
    await dm.tick();
    src.openFails = undefined;
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'error', message: 'Cannot open the camera: Error: No camera found.' });
    expect(src.opens).toBe(1);
  });

  it('marks a card whose DCIM check fails as error, releases it and goes on polling', async () => {
    const closed: string[] = [];
    const src: Source = {
      kind: 'ptp',
      poll: async () => [{ id: ID, sourceKind: 'ptp', sourceInstance: 'ptp', port: 'usb:001,004' }],
      open: async () => ({
        ...okSession(ID),
        hasCameraFolders: async () => {
          throw new Error("Cannot list the camera: Error (-7: 'PTP I/O Error')");
        },
        close: async () => {
          closed.push(ID);
        },
      }),
    };
    const dm = make([src]);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'error', message: "Cannot list the camera: Error (-7: 'PTP I/O Error')" });
    expect(dm.get(ID)?.session).toBeUndefined();
    expect(closed).toEqual([ID]);
  });
});

describe('network cameras that do not answer', () => {
  const ID = 'ptp-6012345';
  const ADDRESS = '192.168.1.5';
  const UNKNOWN_ID = `ptp-ptpip:${ADDRESS}`;
  const PORT = `ptpip:${ADDRESS}`;

  const volumeIds = (): string[] => db.select({ id: volumes.id }).from(volumes).all().map((r) => r.id);

  /**
   * A camera on a ptpip: port. `answering` false lists it unreachable: under its address while unknown,
   * under its serial once it has answered (`known`). `openFails` is what open() throws.
   */
  function networkCamera() {
    const src = {
      answering: false,
      known: false,
      openFails: undefined as Error | undefined,
      opens: 0,
      kind: 'ptp' as const,
      poll: async (): Promise<DeviceInfo[]> => {
        const base = { sourceKind: 'ptp', sourceInstance: 'ptp', port: PORT };
        if (src.answering) return [{ ...base, id: ID, model: 'Nikon Z 6_2' }];
        return [src.known ? { ...base, id: ID, model: 'Nikon Z 6_2', label: ADDRESS, unreachable: true } : { ...base, id: UNKNOWN_ID, label: ADDRESS, unreachable: true }];
      },
      open: async (): Promise<SourceSession> => {
        src.opens++;
        if (src.openFails) throw src.openFails;
        return okSession(ID);
      },
    };
    return src;
  }

  it('shows a camera polled unreachable as error / Camera not reachable, named by its address, without opening it', async () => {
    const src = networkCamera();
    const dm = make([src]);
    await dm.tick();
    expect(dm.list()).toEqual([expect.objectContaining({ id: UNKNOWN_ID, state: 'error', message: 'Camera not reachable', label: ADDRESS })]);
  });

  it('opens nothing and writes no row for it', async () => {
    const src = networkCamera();
    const dm = make([src]);
    await dm.tick();
    await dm.tick();
    expect([src.opens, volumeIds(), enqueued]).toEqual([0, [], []]);
  });

  it('raises no notification for it, poll after poll', async () => {
    const dm = make([networkCamera()]);
    await dm.tick();
    await dm.tick();
    expect(notified).toEqual([]);
  });

  it('announces the camera once, not on every poll', async () => {
    const dm = make([networkCamera()]);
    await dm.tick();
    await dm.tick();
    await dm.tick();
    expect(events.filter((e) => e.type === 'device')).toHaveLength(1);
  });

  it('admits the camera as if just plugged in once a poll finds it answering, writing its row then', async () => {
    const src = networkCamera();
    const dm = make([src]);
    await dm.tick();
    src.answering = true;
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 1 });
    expect([volumeIds(), enqueued]).toEqual([[ID], [[ID, 'auto']]]);
  });

  it('maps a "Camera not reachable" open failure to the same state, and opens again once a poll finds the camera answering', async () => {
    const src = networkCamera();
    src.answering = true;
    src.openFails = new Error('Camera not reachable');
    const dm = make([src]);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'error', message: 'Camera not reachable' });

    src.openFails = undefined;
    await dm.tick();
    expect(dm.get(ID)?.state).toBe('importing');
  });

  it('turns a camera that was waiting into error / Camera not reachable when a poll finds it unreachable, and back once it answers', async () => {
    settingsDoc.general.auto_import = false;
    const src = networkCamera();
    src.answering = true;
    const dm = make([src]);
    await dm.tick();
    expect(dm.get(ID)?.state).toBe('waiting');

    src.answering = false;
    src.known = true;
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'error', message: 'Camera not reachable' });
    src.answering = true;
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'waiting' });
  });

  it('keeps a camera that is importing as it is when a poll lists it unreachable', async () => {
    const src = networkCamera();
    src.answering = true;
    const dm = make([src]);
    await dm.tick();

    src.answering = false;
    src.known = true;
    await dm.tick();
    expect(dm.get(ID)?.state).toBe('importing');
  });

  it('shows a camera that turns busy after being unreachable as busy', async () => {
    const src = networkCamera();
    const dm = make([src]);
    await dm.tick();
    src.poll = async () => [{ id: UNKNOWN_ID, sourceKind: 'ptp', sourceInstance: 'ptp', port: PORT, label: ADDRESS, busy: true }];
    await dm.tick();
    expect(dm.get(UNKNOWN_ID)).toMatchObject({ state: 'error', message: 'Camera busy or locked' });
  });

  it('refuses a manual import of a camera polled unreachable, and writes no row or job for it', async () => {
    const worker = await startWorker({ sources: [networkCamera()] });
    try {
      await worker.waitFor((s) => s.devices.some((d) => d.id === UNKNOWN_ID && d.state === 'error'), 15_000);
      const res = await worker.post(`/devices/${encodeURIComponent(UNKNOWN_ID)}/import`, {});
      expect([res.status, await res.json()]).toEqual([409, { error: 'Camera not reachable' }]);
    } finally {
      await worker.stop();
    }
  });
});

describe('a camera is safe to remove after every finished job', () => {
  const ID = 'ptp-6012345';

  /** A camera that answers on one port; a PTP session has nothing to unmount. */
  const camera = (): Source => ({
    kind: 'ptp',
    poll: async () => [{ id: ID, sourceKind: 'ptp', sourceInstance: 'ptp', port: 'usb:001,004', model: 'Nikon Z 6_2' }],
    open: async () => okSession(ID),
  });

  it('sends card.removable after a finished job although unmount_when_done is off', async () => {
    settingsDoc.general.unmount_when_done = false;
    const dm = make([camera()]);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 1 });

    await dm.jobFinished(ID, 'success');
    expect(dm.get(ID)?.state).toBe('done');
    expect(dm.get(ID)?.session).toBeUndefined();
    expect(notified.map((n) => n.name)).toEqual(['card.detected', 'card.removable']);

    // A partial or cancelled job is finished too.
    dm.jobStarted(ID, 2);
    await dm.jobFinished(ID, 'partial');
    dm.jobStarted(ID, 3);
    await dm.jobFinished(ID, 'cancelled');
    expect(notified.map((n) => n.name)).toEqual(['card.detected', 'card.removable', 'card.removable', 'card.removable']);
  });

  it('sends no card.removable after a failed job', async () => {
    const dm = make([camera()]);
    await dm.tick();
    await dm.jobFinished(ID, 'failed', 'No exporters enabled');
    expect(dm.get(ID)).toMatchObject({ state: 'error', message: 'No exporters enabled' });
    expect(notified.map((n) => n.name)).toEqual(['card.detected']);
  });
});

describe('an upload is never gated, and leaves when its job ends', () => {
  const ID = uploadVolumeId('d'.repeat(32));
  const INFO: DeviceInfo = { id: ID, sourceKind: 'upload', sourceInstance: 'upload', label: 'iPhone · Safari', model: 'Upload', fstype: 'upload' };

  /** The upload source while the registry holds the upload: it lists the card and opens a session that records its close. */
  function uploads() {
    const closed: string[] = [];
    const source = {
      kind: 'upload' as const,
      poll: vi.fn(async () => [INFO]),
      open: vi.fn(async () => ({
        ...okSession(ID),
        close: async () => {
          closed.push(ID);
        },
      })),
    };
    return { source, closed };
  }

  it('attaches the card as waiting with its row at once; a poll then only refreshes it', async () => {
    const { source } = uploads();
    const dm = make([source]);

    const row = dm.attach(INFO, source, 'Upload');
    expect(row).toMatchObject({ id: ID, label: 'iPhone · Safari', model: 'Upload', fstype: 'upload', last_seen: '2026-01-01T00:00:00.000Z' });
    expect(dm.get(ID)).toMatchObject({ state: 'waiting', message: 'Upload' });
    expect(events).toEqual([{ type: 'device', device: expect.objectContaining({ id: ID, state: 'waiting', sourceKind: 'upload' }) }]);
    expect(() => dm.attach(INFO, source, 'Upload')).toThrow(ConflictError);

    await dm.tick();
    expect(source.open).not.toHaveBeenCalled();
    expect(enqueued).toEqual([]);
    expect(notified).toEqual([]);
    expect(dm.get(ID)).toMatchObject({ state: 'waiting', message: 'Upload' });
  });

  it('records an upload a poll finds first as attach does: no open, no DCIM check, no auto-import', async () => {
    const { source } = uploads();
    const dm = make([source]);
    await dm.tick();

    expect(dm.get(ID)?.state).toBe('waiting');
    expect(db.select().from(volumes).where(eq(volumes.id, ID)).get()).toMatchObject({ model: 'Upload' });
    expect(source.open).not.toHaveBeenCalled();
    expect(enqueued).toEqual([]);
  });

  it('never starts an upload on a re-evaluation', async () => {
    const { source } = uploads();
    const dm = make([source]);
    dm.attach(INFO, source, 'Upload');
    // A session, as the job's mount opens one: the gate would now auto-import the card.
    await dm.openSession(ID);

    expect(await dm.reevaluate()).toBe(false);
    expect(enqueued).toEqual([]);
    expect(dm.get(ID)).toMatchObject({ state: 'waiting', message: 'Upload' });
  });

  it('removes the card when its job finishes: device_removed, no release, no card.removable', async () => {
    const { source, closed } = uploads();
    const dm = make([source]);
    dm.attach(INFO, source, 'Upload');
    dm.jobStarted(ID, 4);
    await dm.openSession(ID);

    await dm.jobFinished(ID, 'success');
    expect(dm.get(ID)).toBeUndefined();
    expect(events.at(-1)).toEqual({ type: 'device_removed', id: ID });
    expect(closed).toEqual([]);
    expect(notified).toEqual([]);
  });
});

describe('a drop folder settles, is gated once per revision and remembers what it imported', () => {
  const ID = 'drop-phone';
  /** Fingerprint texts as the drop source writes them (`revisionOf`): count, bytes, newest mtime. */
  const A = '1:10:1000';
  const B = '2:30:2000';
  const FINGERPRINT_A = { count: 1, bytes: 10, newest: 1000 };
  const FINGERPRINT_B = { count: 2, bytes: 30, newest: 2000 };

  /** What the drop source polls for the folder at `revision`: its bytes are the size, `settling` until it has held. */
  const folder = (revision: string, settling = false): DeviceInfo => ({
    id: ID,
    sourceKind: 'drop', sourceInstance: 'drop',
    label: 'phone',
    model: 'Drop folder',
    fstype: 'drop',
    size: Number(revision.split(':')[1]),
    revision,
    ...(settling ? { settling: true as const } : {}),
  });

  /** The drop source as the manager sees it: each poll reports `info`; `opens` counts the gate's and the jobs' opens. */
  function drop(info: DeviceInfo) {
    const src = {
      kind: 'drop' as const,
      info,
      opens: 0,
      poll: async () => [src.info],
      open: async () => {
        src.opens++;
        return { ...okSession(ID), kind: 'drop' as const };
      },
    };
    return src;
  }

  const sourceState = (): string | null => db.select().from(volumes).where(eq(volumes.id, ID)).get()?.source_state ?? null;
  const storedFingerprint = (): unknown => {
    const text = sourceState();
    return text === null ? null : (JSON.parse(text) as { fingerprint: unknown }).fingerprint;
  };
  /** The stored state's fingerprint and outcome, without its time; null when nothing is stored. */
  const storedAs = (): unknown => {
    const text = sourceState();
    if (text === null) return null;
    const { fingerprint, outcome } = JSON.parse(text) as { fingerprint: unknown; outcome: unknown };
    return { fingerprint, outcome };
  };
  const storeA = (extra: Partial<typeof volumes.$inferInsert> = {}): void => {
    db.insert(volumes)
      .values({ id: ID, source_state: JSON.stringify({ fingerprint: FINGERPRINT_A, imported_at: '2025-12-31T00:00:00.000Z' }), ...extra })
      .run();
  };

  /** A manager whose folder was gated at A and auto-imported; the job has opened it. */
  async function importingAtA(src = drop(folder(A))): Promise<{ src: ReturnType<typeof drop>; dm: DeviceManager }> {
    const dm = make([src]);
    await dm.tick();
    await dm.openSession(ID);
    return { src, dm };
  }

  it('shows a settling folder as detected "Settling…", with its row, and never opens it', async () => {
    const src = drop(folder(A, true));
    const dm = make([src]);
    await dm.tick();
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'detected', message: 'Settling…' });
    expect(events).toEqual([{ type: 'device', device: expect.objectContaining({ id: ID, state: 'detected', message: 'Settling…', size: 10 }) }]);
    expect(db.select().from(volumes).where(eq(volumes.id, ID)).get()).toMatchObject({ label: 'phone', model: 'Drop folder', fstype: 'drop', size: 10 });
    expect({ opens: src.opens, enqueued, notified }).toEqual({ opens: 0, enqueued: [], notified: [] });
  });

  it("refreshes the row's size and last_seen when it shows a folder done at its stored fingerprint, as the live view has them (CAN WAIT 10)", async () => {
    storeA({ ignored: 1 });
    const src = drop(folder(A));
    const dm = make([src]);
    await dm.tick();
    const row = () => db.select().from(volumes).where(eq(volumes.id, ID)).get();
    // The first write, at the admission, has the size the poll reported.
    expect(row()).toMatchObject({ size: 10 });
    // The folder shows another size at the same revision (a file rewritten in place) while it is ignored.
    src.info = { ...folder(A), size: 25 };
    await dm.tick();
    clock += 60_000;
    db.update(volumes).set({ ignored: 0 }).where(eq(volumes.id, ID)).run();
    await dm.reevaluate(ID);
    expect(dm.get(ID)?.state).toBe('done');
    expect(row()).toMatchObject({ size: 25, last_seen: '2026-01-01T00:01:00.000Z' });
  });

  it('announces a settling folder again when its size changes', async () => {
    const src = drop(folder(A, true));
    const dm = make([src]);
    await dm.tick();
    src.info = folder(B, true);
    await dm.tick();
    expect(events.map((e) => (e.type === 'device' ? [e.device.message, e.device.size] : e.type))).toEqual([
      ['Settling…', 10],
      ['Settling…', 30],
    ]);
  });

  it('gates the folder once it has settled: opened, card.detected, auto-imported', async () => {
    const src = drop(folder(A, true));
    const dm = make([src]);
    await dm.tick();
    src.info = folder(A);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 1, message: undefined });
    expect(enqueued).toEqual([[ID, 'auto']]);
    expect(notified.map((n) => n.name)).toEqual(['card.detected']);
    expect(src.opens).toBe(1);
  });

  it('gates a waiting folder once per revision: later polls at that revision neither open it nor notify again', async () => {
    settingsDoc.general.auto_import = false;
    const src = drop(folder(A));
    const dm = make([src]);
    await dm.tick();
    await dm.tick();
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'waiting', message: 'Auto-import is off' });
    expect({ opens: src.opens, notified: notified.length }).toEqual({ opens: 1, notified: 1 });
  });

  it.each(['success', 'partial'] as const)('stores the fingerprint after a %s job and shows done, never removable', async (status) => {
    const { dm } = await importingAtA();
    await dm.jobFinished(ID, status);
    expect(JSON.parse(sourceState() ?? 'null')).toEqual({ fingerprint: FINGERPRINT_A, imported_at: '2026-01-01T00:00:00.000Z', outcome: 'imported' });
    expect(dm.get(ID)).toMatchObject({ state: 'done', message: undefined, jobId: undefined, session: undefined });
    expect(notified.map((n) => n.name)).toEqual(['card.detected']);
  });

  it('stores the revision the job opened the folder at, not one polled while it ran', async () => {
    const { src, dm } = await importingAtA();
    src.info = folder(B, true);
    await dm.tick();
    src.info = folder(B);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 1 });
    await dm.jobFinished(ID, 'success');
    expect(storedFingerprint()).toEqual(FINGERPRINT_A);
  });

  it('admits the folder again for the files that landed during the job: a second job at the next poll', async () => {
    const { src, dm } = await importingAtA();
    src.info = folder(B);
    await dm.jobFinished(ID, 'success');
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 2 });
    expect(notified.map((n) => n.name)).toEqual(['card.detected', 'card.detected']);
  });

  it('admits a done folder again once a later revision has settled: Settling…, then a second job', async () => {
    const { src, dm } = await importingAtA();
    await dm.jobFinished(ID, 'success');
    src.info = folder(B, true);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'detected', message: 'Settling…' });
    src.info = folder(B);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 2 });
    expect(enqueued).toEqual([
      [ID, 'auto'],
      [ID, 'auto'],
    ]);
  });

  it('shows a folder that settles back at the revision it imported as done again, with no job', async () => {
    const { src, dm } = await importingAtA();
    await dm.jobFinished(ID, 'success');
    src.info = folder(B, true);
    await dm.tick();
    src.info = folder(A);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'done', message: undefined });
    expect({ enqueued: enqueued.length, notified: notified.length }).toEqual({ enqueued: 1, notified: 1 });
  });

  describe('a folder that keeps receiving files says what it is receiving', () => {
    const RECEIVING = 'Receiving — 0 ready, 1 settling';
    /** The folder at `revision` as a continuous drop source polls it: `note` says what is settling. */
    const receiving = (revision: string, note?: string): DropDeviceInfo => ({ ...folder(revision), ...(note === undefined ? {} : { note }) });

    it('shows the note as the message of a done folder', async () => {
      const { src, dm } = await importingAtA();
      await dm.jobFinished(ID, 'success');
      src.info = receiving(A, RECEIVING);
      await dm.tick();
      expect(dm.get(ID)).toMatchObject({ state: 'done', message: RECEIVING });
    });

    it('announces the new note when the counts change', async () => {
      const { src, dm } = await importingAtA();
      await dm.jobFinished(ID, 'success');
      src.info = receiving(A, RECEIVING);
      await dm.tick();
      src.info = receiving(A, 'Receiving — 0 ready, 2 settling');
      await dm.tick();
      expect(events.at(-1)).toEqual({ type: 'device', device: expect.objectContaining({ state: 'done', message: 'Receiving — 0 ready, 2 settling' }) });
    });

    it('gives back the message of the job that ended once nothing is settling', async () => {
      const { src, dm } = await importingAtA();
      await dm.jobFinished(ID, 'partial', '1 file failed');
      src.info = receiving(A, RECEIVING);
      await dm.tick();
      src.info = receiving(A);
      await dm.tick();
      expect(dm.get(ID)).toMatchObject({ state: 'done', message: '1 file failed' });
    });

    it('imports the next batch when files became ready, whatever the note said', async () => {
      const { src, dm } = await importingAtA();
      await dm.jobFinished(ID, 'success');
      src.info = receiving(A, RECEIVING);
      await dm.tick();
      src.info = receiving(B, RECEIVING);
      await dm.tick();
      expect(dm.get(ID)).toMatchObject({ state: 'importing', message: undefined, jobId: 2 });
    });

    it('does not keep the note once the next job has ended', async () => {
      const { src, dm } = await importingAtA();
      await dm.jobFinished(ID, 'success');
      src.info = receiving(A, RECEIVING);
      await dm.tick();
      src.info = receiving(B);
      await dm.tick();
      await dm.jobFinished(ID, 'success');
      src.info = receiving(B);
      await dm.tick();
      expect(dm.get(ID)).toMatchObject({ state: 'done', message: undefined });
    });

    it('leaves a failed folder showing its failure', async () => {
      const { src, dm } = await importingAtA();
      await dm.jobFinished(ID, 'failed', 'Disk full');
      src.info = receiving(A, RECEIVING);
      await dm.tick();
      expect(dm.get(ID)).toMatchObject({ state: 'error', message: 'Disk full' });
    });

    it('shows the note on a folder done at its stored fingerprint when it first appears', async () => {
      storeA();
      const dm = make([drop(receiving(A, RECEIVING))]);
      await dm.tick();
      expect(dm.get(ID)).toMatchObject({ state: 'done', message: RECEIVING });
    });
  });

  it('re-evaluates a waiting folder that settles back at its revision on the settings of the moment, with no second card.detected', async () => {
    settingsDoc.general.auto_import = false;
    const src = drop(folder(A));
    const dm = make([src]);
    await dm.tick();
    src.info = folder(B, true);
    await dm.tick();
    settingsDoc.general.auto_import = true;
    src.info = folder(A);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 1 });
    expect({ opens: src.opens, notified: notified.map((n) => n.name) }).toEqual({ opens: 1, notified: ['card.detected'] });
  });

  it('shows a waiting folder that settles back at its revision waiting again when nothing changed', async () => {
    settingsDoc.general.auto_import = false;
    const src = drop(folder(A));
    const dm = make([src]);
    await dm.tick();
    src.info = folder(B, true);
    await dm.tick();
    src.info = folder(A);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'waiting', message: 'Auto-import is off' });
    expect(events.at(-1)).toEqual({ type: 'device', device: expect.objectContaining({ state: 'waiting', message: 'Auto-import is off' }) });
  });

  it('shows a folder un-ignored while it settles as "Settling…": not opened, nothing sent', async () => {
    db.insert(volumes).values({ id: ID, ignored: 1 }).run();
    const src = drop(folder(A));
    const dm = make([src]);
    await dm.tick();
    src.info = folder(B, true);
    await dm.tick();
    expect(dm.get(ID)?.state).toBe('ignored');

    db.update(volumes).set({ ignored: 0 }).where(eq(volumes.id, ID)).run();
    await dm.reevaluate(ID);
    expect(dm.get(ID)).toMatchObject({ state: 'detected', message: 'Settling…' });
    expect({ opens: src.opens, enqueued, notified }).toEqual({ opens: 0, enqueued: [], notified: [] });
    src.info = folder(B);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 1 });
  });

  it('shows a folder un-ignored at its stored fingerprint as done: no open, no job, no card.detected', async () => {
    storeA({ ignored: 1 });
    const src = drop(folder(A));
    const dm = make([src]);
    await dm.tick();
    db.update(volumes).set({ ignored: 0 }).where(eq(volumes.id, ID)).run();
    expect(await dm.reevaluate(ID)).toBe(true);
    expect(dm.get(ID)?.state).toBe('done');
    expect({ opens: src.opens, enqueued, notified }).toEqual({ opens: 0, enqueued: [], notified: [] });
  });

  it('gates a folder un-ignored at a revision that only went through the gate, never imported: card.detected, then the job', async () => {
    db.insert(volumes).values({ id: ID, ignored: 1 }).run();
    const src = drop(folder(A));
    const dm = make([src]);
    await dm.tick();
    db.update(volumes).set({ ignored: 0 }).where(eq(volumes.id, ID)).run();
    await dm.reevaluate(ID);
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 1 });
    expect(notified.map((n) => n.name)).toEqual(['card.detected']);
  });

  /** A manager whose folder's first gate is held in its open: `finishOpen()` lets the gate go on. Later opens end at once. */
  async function gateHeldOpen(src = drop(folder(A))): Promise<{ src: ReturnType<typeof drop>; dm: DeviceManager; admitting: Promise<void>; finishOpen: () => void }> {
    let opening = false;
    let finishOpen = (): void => {};
    const session = { ...okSession(ID), kind: 'drop' as const };
    src.open = () =>
      new Promise((resolve) => {
        src.opens++;
        opening = true;
        if (src.opens > 1) resolve(session);
        finishOpen = () => resolve(session);
      });
    const dm = make([src]);
    const admitting = dm.tick();
    await until(() => opening);
    return { src, dm, admitting, finishOpen };
  }

  it('takes no job for a folder that began to settle during its gate: Settling…, then gated once it has settled (CAN WAIT 9)', async () => {
    const { src, dm, admitting, finishOpen } = await gateHeldOpen();
    // Polled while its gate opens it: the gate keeps it, and sees the settle once the open ends.
    src.info = folder(B, true);
    await dm.tick();
    finishOpen();
    await admitting;
    expect(dm.get(ID)).toMatchObject({ state: 'detected', message: 'Settling…' });
    expect(events.at(-1)).toEqual({ type: 'device', device: expect.objectContaining({ state: 'detected', message: 'Settling…' }) });
    expect({ enqueued, notified }).toEqual({ enqueued: [], notified: [] });

    src.info = folder(B);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 1 });
    expect(notified.map((n) => n.name)).toEqual(['card.detected']);
  });

  it('gates a folder that began to settle during its gate and settled back at the revision gated: card.detected once, then the job', async () => {
    const { src, dm, admitting, finishOpen } = await gateHeldOpen();
    src.info = folder(B, true);
    await dm.tick();
    finishOpen();
    await admitting;
    src.info = folder(A);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 1 });
    expect({ opens: src.opens, notified: notified.map((n) => n.name) }).toEqual({ opens: 2, notified: ['card.detected'] });
  });

  it('leaves a folder that began to settle during its gate settling on a settings change: no auto-import', async () => {
    settingsDoc.general.auto_import = false;
    const { src, dm, admitting, finishOpen } = await gateHeldOpen();
    src.info = folder(B, true);
    await dm.tick();
    finishOpen();
    await admitting;
    expect(dm.get(ID)).toMatchObject({ state: 'detected', message: 'Settling…' });

    settingsDoc.general.auto_import = true;
    await dm.reevaluate();
    expect(dm.get(ID)).toMatchObject({ state: 'detected', message: 'Settling…' });
    expect({ enqueued, notified }).toEqual({ enqueued: [], notified: [] });
  });

  it('shows a folder whose fingerprint is the stored one as done at once: no open, no job, no card.detected', async () => {
    storeA();
    const src = drop(folder(A));
    const dm = make([src]);
    await dm.tick();
    await dm.tick();
    expect([dm.get(ID)?.state, dm.get(ID)?.message]).toEqual(['done', undefined]);
    expect(events).toEqual([{ type: 'device', device: expect.objectContaining({ id: ID, state: 'done' }) }]);
    expect({ opens: src.opens, enqueued, notified }).toEqual({ opens: 0, enqueued: [], notified: [] });
  });

  it('imports a folder whose fingerprint differs from the stored one', async () => {
    storeA();
    const dm = make([drop(folder(B))]);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 1 });
  });

  it('gates an ignored folder into ignored, at its stored fingerprint too', async () => {
    storeA({ ignored: 1 });
    const src = drop(folder(A));
    const dm = make([src]);
    await dm.tick();
    await dm.tick();
    expect(dm.get(ID)?.state).toBe('ignored');
    expect({ opens: src.opens, enqueued, notified }).toEqual({ opens: 0, enqueued: [], notified: [] });
  });

  it('a cancelled job stores the fingerprint it opened the folder at as cancelled; the folder is admitted again only at a new revision', async () => {
    const { src, dm } = await importingAtA();
    await dm.jobFinished(ID, 'cancelled', 'Cancelled');
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'done', message: 'Cancelled' });
    expect(JSON.parse(sourceState() ?? 'null')).toEqual({ fingerprint: FINGERPRINT_A, imported_at: '2026-01-01T00:00:00.000Z', outcome: 'cancelled' });
    expect(enqueued).toHaveLength(1);
    src.info = folder(B);
    await dm.tick();
    expect(enqueued).toHaveLength(2);
  });

  /** A manager that cancelled the folder's job at A, then a fresh one over the same database: the worker restarted. */
  async function restartedAfterCancelAtA(): Promise<{ src: ReturnType<typeof drop>; dm: DeviceManager }> {
    const { src, dm } = await importingAtA();
    await dm.jobFinished(ID, 'cancelled', 'Cancelled');
    events = [];
    return { src, dm: make([src]) };
  }

  it('shows a folder cancelled at its revision as Cancelled after a restart: no open, no job, no card.detected', async () => {
    const { src, dm } = await restartedAfterCancelAtA();
    await dm.tick();
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'done', message: 'Cancelled' });
    expect(events).toEqual([{ type: 'device', device: expect.objectContaining({ id: ID, state: 'done', message: 'Cancelled' }) }]);
    expect({ opens: src.opens, enqueued: enqueued.length, notified: notified.length }).toEqual({ opens: 1, enqueued: 1, notified: 1 });
  });

  it('imports a folder cancelled before a restart again at a new revision', async () => {
    const { src, dm } = await restartedAfterCancelAtA();
    src.info = folder(B);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 2 });
    expect(notified.map((n) => n.name)).toEqual(['card.detected', 'card.detected']);
  });

  it('imports a folder cancelled before a restart on Import ▾; its success stores the fingerprint as imported', async () => {
    const { dm } = await restartedAfterCancelAtA();
    await dm.tick();
    // As the import command does: the job is enqueued and tracked, then opens the folder.
    dm.jobStarted(ID, 2);
    await dm.openSession(ID);
    await dm.jobFinished(ID, 'success');
    expect(storedAs()).toEqual({ fingerprint: FINGERPRINT_A, outcome: 'imported' });
    expect(dm.get(ID)).toMatchObject({ state: 'done', message: undefined });
  });

  it('a failed job leaves the folder in error with no fingerprint; it is admitted again only at a new revision', async () => {
    const { src, dm } = await importingAtA();
    await dm.jobFinished(ID, 'failed', 'Device removed');
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'error', message: 'Device removed' });
    expect(sourceState()).toBeNull();
    expect(enqueued).toHaveLength(1);
    src.info = folder(B);
    await dm.tick();
    expect(enqueued).toHaveLength(2);
  });

  it('a job cancelled before it opened the folder leaves it done at the revision polled, stored as cancelled there', async () => {
    settingsDoc.general.auto_import = false;
    const src = drop(folder(A));
    const dm = make([src]);
    await dm.tick();
    dm.jobStarted(ID, 7);
    await dm.jobFinished(ID, 'cancelled', 'Cancelled');
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'done', message: 'Cancelled' });
    expect({ stored: storedAs(), opens: src.opens }).toEqual({ stored: { fingerprint: FINGERPRINT_A, outcome: 'cancelled' }, opens: 1 });
  });

  /**
   * Runs a retry of job `original` on the connected folder (the retry's id is the next job id, as
   * the queue gives it, and the queue reports the job it retries), to its end with `status`.
   */
  async function retryOf(dm: DeviceManager, original: number, status: 'success' | 'partial' | 'failed' | 'cancelled'): Promise<void> {
    const retry = nextJob++;
    dm.jobStarted(ID, retry);
    await dm.openSession(ID);
    await dm.jobFinished(ID, status, undefined, { retryOf: original });
  }

  it('a retry stores the revision its job opened at, not its own, so a folder that changed meanwhile is still admitted', async () => {
    const { src, dm } = await importingAtA();
    await dm.jobFinished(ID, 'partial');
    db.update(volumes).set({ source_state: null }).where(eq(volumes.id, ID)).run();
    src.info = folder(B, true);
    await dm.tick();
    await retryOf(dm, 1, 'success');
    expect(storedFingerprint()).toEqual(FINGERPRINT_A);
    src.info = folder(B);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 3 });
  });

  it("a retry of an older job leaves the folder's latest job's fingerprint stored, never an older one", async () => {
    const { src, dm } = await importingAtA();
    await dm.jobFinished(ID, 'partial');
    src.info = folder(B);
    await dm.tick();
    await dm.openSession(ID);
    await dm.jobFinished(ID, 'success');
    await retryOf(dm, 1, 'success');
    expect(storedFingerprint()).toEqual(FINGERPRINT_B);
  });

  it('a retry of the retry that finished last stores the revision that retry resolved to', async () => {
    const { dm } = await importingAtA();
    await dm.jobFinished(ID, 'failed', 'offline');
    await retryOf(dm, 1, 'partial');
    db.update(volumes).set({ source_state: null }).where(eq(volumes.id, ID)).run();
    await retryOf(dm, 2, 'success');
    expect(storedFingerprint()).toEqual(FINGERPRINT_A);
  });

  it('a second retry of a job after its first retry failed stores the revision the job opened at: the same chain', async () => {
    const { dm } = await importingAtA();
    await dm.jobFinished(ID, 'failed', 'offline');
    await retryOf(dm, 1, 'failed');
    expect(sourceState()).toBeNull();
    await retryOf(dm, 1, 'success');
    expect(storedAs()).toEqual({ fingerprint: FINGERPRINT_A, outcome: 'imported' });
  });

  it('a cancelled retry stores nothing: the folder keeps what its jobs stored before', async () => {
    const { dm } = await importingAtA();
    await dm.jobFinished(ID, 'failed', 'offline');
    await retryOf(dm, 1, 'cancelled');
    expect(sourceState()).toBeNull();
    expect(dm.get(ID)?.state).toBe('done');
  });

  it('a folder whose only import that landed was a retry stores the revision its failed job opened at', async () => {
    const { dm } = await importingAtA();
    await dm.jobFinished(ID, 'failed', 'offline');
    expect(sourceState()).toBeNull();
    await retryOf(dm, 1, 'success');
    expect(storedFingerprint()).toEqual(FINGERPRINT_A);
  });

  it('a retry of a job this process never finished, or of a cancelled one, stores nothing', async () => {
    const { dm } = await importingAtA();
    await dm.jobFinished(ID, 'cancelled', 'Cancelled');
    await retryOf(dm, 1, 'success');
    await retryOf(dm, 99, 'partial');
    expect(storedAs()).toEqual({ fingerprint: FINGERPRINT_A, outcome: 'cancelled' });
  });

  it('asks once for a new rule-less folder: after its first job, a new revision imports at once', async () => {
    settingsDoc.general.ask_on_new_card = true;
    const src = drop(folder(A));
    const dm = make([src]);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'waiting', message: 'New card: set rules or import', isNew: true });
    // Import ▾, as the import command does it (the job id is the queue's, not the fake enqueue's).
    dm.jobStarted(ID, 7);
    expect(dm.get(ID)?.isNew).toBe(false);
    await dm.openSession(ID);
    await dm.jobFinished(ID, 'success');

    src.info = folder(B);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 1 });
    expect(enqueued).toEqual([[ID, 'auto']]);
  });

  it('Forget history forgets the revisions: an unchanged folder is admitted again at the next poll', async () => {
    const { dm } = await importingAtA();
    await dm.jobFinished(ID, 'success');
    await dm.tick();
    expect(enqueued).toHaveLength(1);
    // As the command does: the stored fingerprint goes with the history.
    db.update(volumes).set({ source_state: null }).where(eq(volumes.id, ID)).run();
    dm.forgetDrop(ID);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 2 });
    expect(notified.map((n) => n.name)).toEqual(['card.detected', 'card.detected']);
  });
});

describe("a drop folder's after-import step runs when its job ends", () => {
  const ID = 'drop-phone';
  const A = '1:10:1000';
  const AFTER = '1:6:1000';
  const info = (revision: string): DeviceInfo => ({
    id: ID, sourceKind: 'drop', sourceInstance: 'drop', label: 'phone', model: 'Drop folder', fstype: 'drop', size: Number(revision.split(':')[1]), revision,
  });

  interface Call { id: string; relpaths: Array<string | null>; landed: Array<boolean | undefined>; policy: string; jobRevision: string | undefined }

  /** A drop source with the after-import hook: the instance's policy, and what the step answers. */
  function source(instance: AfterImport, answer: () => AfterImportOutcome | Promise<AfterImportOutcome>) {
    const calls: Call[] = [];
    const src = {
      kind: 'drop' as const,
      info: info(A),
      calls,
      gone: false,
      poll: async () => (src.gone ? [] : [src.info]),
      open: async () => ({ ...okSession(ID), kind: 'drop' as const }),
      afterImportFor: (rules: { after_import?: AfterImport } | null | undefined) => effectiveAfterImport(instance, rules?.after_import),
      afterImport: async (i: DeviceInfo, rows: readonly AfterImportRow[], policy: string, jobRevision?: string) => {
        calls.push({ id: i.id, relpaths: rows.map((r) => r.relpath), landed: rows.map((r) => r.landed), policy, jobRevision });
        return answer();
      },
    };
    return src;
  }

  const outcome = (over: Partial<AfterImportOutcome> = {}): AfterImportOutcome => ({
    handled: 2, stayed: 0, done: ['a.jpg', 'b.jpg'], split: [], cardRemoved: false, taken: { count: 2, bytes: 6 }, takenFiles: { count: 2, bytes: 6 }, gone: 0, kept: 0, revision: AFTER, summary: 'After import: 2 files moved to .aim-done/phone', ...over,
  });

  const storedRevision = (): string | undefined => {
    const text = db.select().from(volumes).where(eq(volumes.id, ID)).get()?.source_state;
    if (!text) return undefined;
    const { fingerprint: f } = JSON.parse(text) as { fingerprint: { count: number; bytes: number; newest: number } };
    return `${f.count}:${f.bytes}:${f.newest}`;
  };
  const jobLines = (jobId: number): Array<[string | null, string | null]> =>
    db.select().from(jobLog).where(eq(jobLog.job_id, jobId)).all().map((r) => [r.level, r.line]);

  /** The job's rows, as the importer leaves them: two landed files, a failed one, an ignored one. */
  function jobRows(jobId: number): void {
    db.insert(jobs).values({ id: jobId, volume_id: ID, status: 'success' }).run();
    const rows = [
      ['a.jpg', 'imported', null],
      ['b.jpg', 'skipped', 'already_imported'],
      ['c.jpg', 'failed', 'read_error'],
      ['notes.txt', 'ignored', 'file_type'],
    ] as const;
    db.insert(jobFiles).values(rows.map(([relpath, status, reason]) => ({ job_id: jobId, relpath, size: 3, mtime: 1, status, reason }))).run();
  }

  async function running(src: Omit<ReturnType<typeof source>, 'kind'> & { kind: string }, rules?: string): Promise<DeviceManager> {
    db.insert(volumes).values({ id: ID, ...(rules === undefined ? {} : { rules }) }).run();
    const dm = make([src]);
    await dm.tick();
    await dm.openSession(ID);
    jobRows(1);
    return dm;
  }

  it('does nothing under keep, the default', async () => {
    const src = source('keep', () => outcome());
    const dm = await running(src);
    await dm.jobFinished(ID, 'success');
    expect(src.calls).toEqual([]);
    expect(storedRevision()).toBe(A);
  });

  it('never asks a source that is not the built-in drop folder, whatever its hooks and the card’s stored rule say', async () => {
    // A drop-in source with the drop folder's method names: its entry has no `flow: drop`, so the manager runs no drop machinery for it.
    const dropIn = { ...source('move', () => outcome()), kind: 'weird' as const };
    const dm = await running(dropIn, JSON.stringify({ after_import: 'delete' }));
    await dm.jobFinished(ID, 'success');
    expect(dropIn.calls).toEqual([]);
    expect(dm.get(ID)).toMatchObject({ state: 'done' });
    expect(jobLines(1)).toEqual([]);
  });

  it("hands the job's rows to the source under the instance's move, and stores the folder as the step left it", async () => {
    const src = source('move', () => outcome());
    const dm = await running(src);
    await dm.jobFinished(ID, 'success');
    expect(src.calls).toEqual([{ id: ID, relpaths: ['a.jpg', 'b.jpg', 'c.jpg', 'notes.txt'], landed: [false, false, false, false], policy: 'move', jobRevision: A }]);
    expect(storedRevision()).toBe(AFTER);
    expect(dm.get(ID)).toMatchObject({ state: 'done', jobId: undefined });
    expect(jobLines(1)).toEqual([['info', 'After import: 2 files moved to .aim-done/phone']]);
  });

  it('proves each row against the destinations that keep bytes before the source sees it: only a file with its own result at every one is landed', async () => {
    const src = source('delete', () => outcome());
    db.insert(volumes).values({ id: ID }).run();
    const dm = make([src], { keepers: () => ({ kinds: new Map([['photo', ['nas', 'backup']]]), places: () => true, destination: () => ({ kind: 'identified', identity: undefined, dropIn: false }) }) });
    await dm.tick();
    await dm.openSession(ID);
    db.insert(jobs).values({ id: 1, volume_id: ID, status: 'success' }).run();
    db.insert(jobFiles).values([
      { id: 1, job_id: 1, relpath: 'both.jpg', size: 3, mtime: 1, status: 'imported' },
      { id: 2, job_id: 1, relpath: 'one.jpg', size: 3, mtime: 1, status: 'imported' },
    ]).run();
    db.insert(exportResults).values([
      { job_id: 1, file_rowid: 1, exporter_id: 'nas', status: 'done', variant: '' },
      { job_id: 1, file_rowid: 1, exporter_id: 'backup', status: 'done', variant: '' },
      { job_id: 1, file_rowid: 2, exporter_id: 'nas', status: 'done', variant: '' },
    ]).run();
    await dm.jobFinished(ID, 'success');
    expect(src.calls.map((c) => c.landed)).toEqual([[true, false]]);
  });

  it('claims each destination it looks at again for the job before it reads it, and reads nothing once the job is cancelled or has no signal', async () => {
    const mine = await mkdtemp(path.join(tmpdir(), 'aim-step-'));
    try {
      const dest = path.join(mine, 'A.JPG');
      await writeFile(dest, 'abc');
      const checksum = (await hashFile(dest)).xxh128;
      const local = { kinds: new Map([['photo' as const, ['nas']]]), places: () => false, destination: () => ({ kind: 'local' as const, roots: [mine] }) };
      const step = async (signal: AbortSignal | undefined, other?: AbortSignal): Promise<boolean | undefined> => {
        const src = source('delete', () => outcome());
        db.delete(volumes).run();
        db.delete(jobFiles).run();
        db.delete(exportResults).run();
        db.delete(jobs).run();
        db.insert(volumes).values({ id: ID }).run();
        // The job the folder starts next is `nextJob`; an earlier job (100) landed the file.
        db.insert(jobs).values([{ id: 100, volume_id: ID, status: 'success' }, { id: nextJob, volume_id: ID, status: 'success' }]).run();
        db.insert(jobFiles).values([
          { id: 1, job_id: 100, relpath: 'a.jpg', size: 3, mtime: 1, status: 'imported', checksum },
          { id: 2, job_id: nextJob, relpath: 'a.jpg', size: 3, mtime: 1, status: 'skipped', reason: 'already_imported' },
        ]).run();
        db.insert(exportResults).values({ job_id: 100, file_rowid: 1, exporter_id: 'nas', status: 'done', variant: '', location: dest }).run();
        // Another job running now holds the destination.
        const keys = new ClaimKeys();
        await keys.resolve(mine);
        const holder = other === undefined ? undefined : new DestinationClaims(keys.keyOf, other);
        if (other !== undefined) holdClaimsUntilJobEnds(other);
        holder?.tryClaim(dest);
        const dm = make([src], { keepers: () => local, jobSignal: () => signal });
        await dm.tick();
        await dm.openSession(ID);
        await dm.jobFinished(ID, 'success');
        if (other !== undefined) releaseJobClaims(other);
        return src.calls[0]?.landed[0];
      };
      // Free: the proof stands.
      expect(await step(new AbortController().signal)).toBe(true);
      // Another running job holds the file: the proof is refused, nothing is read.
      expect(await step(new AbortController().signal, new AbortController().signal)).toBe(false);
      // The job was cancelled: nothing is read, the proof is refused.
      const cancelled = new AbortController();
      cancelled.abort();
      expect(await step(cancelled.signal)).toBe(false);
      // No job signal is known (the step runs outside its job): the earlier proof is refused, nothing is read.
      expect(await step(undefined)).toBe(false);
    } finally {
      await rm(mine, { recursive: true, force: true });
    }
  });

  it('asks the keepers of the card by its rules at the end of the job', async () => {
    const src = source('delete', () => outcome());
    const asked: unknown[] = [];
    db.insert(volumes).values({ id: ID, rules: JSON.stringify({ require_dcim: false }) }).run();
    const dm = make([src], { keepers: (rules) => { asked.push(rules); return { kinds: new Map(), places: () => false, destination: () => ({ kind: 'identified', identity: undefined, dropIn: false }) }; } });
    await dm.tick();
    await dm.openSession(ID);
    jobRows(1);
    await dm.jobFinished(ID, 'success');
    expect(asked).toEqual([{ require_dcim: false }]);
  });

  it('logs how many files were kept even when the step took none', async () => {
    const src = source('delete', () => outcome({ handled: 0, stayed: 0, done: [], taken: { count: 0, bytes: 0 }, takenFiles: { count: 0, bytes: 0 }, kept: 3, revision: undefined, summary: 'After import: 0 files deleted; 3 kept (not at every destination)' }));
    const dm = await running(src);
    await dm.jobFinished(ID, 'success');
    expect(jobLines(1)).toEqual([['info', 'After import: 0 files deleted; 3 kept (not at every destination)']]);
  });

  it("writes each warning of the step as a line of its own at warn, before the summary, even when the step's first error is another", async () => {
    const src = source('move', () => outcome({
      handled: 0, stayed: 2, error: 'a.jpg: EACCES', done: [], taken: { count: 0, bytes: 0 }, takenFiles: { count: 0, bytes: 0 }, revision: undefined, summary: 'After import: 0 files moved; 2 stayed (first error a.jpg: EACCES)',
      warnings: ['b.jpg: AIM moved this file to X, which is in Y, and could not put it back: EPERM'],
    }));
    const dm = await running(src);
    await dm.jobFinished(ID, 'success');
    expect(jobLines(1)).toEqual([
      ['warn', 'b.jpg: AIM moved this file to X, which is in Y, and could not put it back: EPERM'],
      ['warn', 'After import: 0 files moved; 2 stayed (first error a.jpg: EACCES)'],
    ]);
  });

  describe('while a settings repair has dropped a destination', () => {
    const heldLines = (): string[] => jobLines(1).map(([, line]) => line ?? '');

    it('hands nothing to the source and writes one line naming the destination, for a job that landed files', async () => {
      const src = source('delete', () => outcome());
      db.insert(volumes).values({ id: ID }).run();
      const dm = make([src], { droppedDestinations: () => ["'Backup NAS'"] });
      await dm.tick();
      await dm.openSession(ID);
      jobRows(1);
      await dm.jobFinished(ID, 'success');
      expect(src.calls).toEqual([]);
      expect(jobLines(1)).toEqual([['warn', "After import: the files stay until Settings are saved, because a destination was dropped from the settings: 'Backup NAS'"]]);
      expect(dm.get(ID)).toMatchObject({ state: 'done', jobId: undefined });
    });

    it('names three destinations and counts the rest', async () => {
      const src = source('move', () => outcome());
      db.insert(volumes).values({ id: ID }).run();
      const dm = make([src], { droppedDestinations: () => ["'A'", "'B'", "'C'", "'D'", "'E'"] });
      await dm.tick();
      await dm.openSession(ID);
      jobRows(1);
      await dm.jobFinished(ID, 'success');
      expect(src.calls).toEqual([]);
      expect(heldLines()).toEqual(["After import: the files stay until Settings are saved, because destinations were dropped from the settings: 'A', 'B', 'C' and 2 more"]);
    });

    it('says nothing for a job that had nothing the step would take (every file failed or was ignored)', async () => {
      const src = source('delete', () => outcome());
      db.insert(volumes).values({ id: ID }).run();
      const dm = make([src], { droppedDestinations: () => ["'Backup NAS'"] });
      await dm.tick();
      await dm.openSession(ID);
      db.insert(jobs).values({ id: 1, volume_id: ID, status: 'success' }).run();
      db.insert(jobFiles).values([
        { job_id: 1, relpath: 'c.jpg', size: 3, mtime: 1, status: 'failed', reason: 'read_error' },
        { job_id: 1, relpath: 'notes.txt', size: 3, mtime: 1, status: 'ignored', reason: 'file_type' },
      ]).run();
      await dm.jobFinished(ID, 'success');
      expect(src.calls).toEqual([]);
      expect(heldLines()).toEqual([]);
    });

    it('keeps the files when the dependency is missing: the step does not run and the log says it failed', async () => {
      const src = source('delete', () => outcome());
      db.insert(volumes).values({ id: ID }).run();
      const dm = make([src], { droppedDestinations: undefined });
      await dm.tick();
      await dm.openSession(ID);
      jobRows(1);
      await dm.jobFinished(ID, 'success');
      expect(src.calls).toEqual([]);
      expect(jobLines(1)).toEqual([['warn', expect.stringMatching(/^After import failed: .*; the files stay$/)]]);
      expect(dm.get(ID)).toMatchObject({ state: 'done', jobId: undefined });
    });

    it('keeps the files when the dependency throws, and still ends the job', async () => {
      const src = source('delete', () => outcome());
      db.insert(volumes).values({ id: ID }).run();
      const dm = make([src], { droppedDestinations: () => { throw new Error('settings unreadable'); } });
      await dm.tick();
      await dm.openSession(ID);
      jobRows(1);
      await dm.jobFinished(ID, 'success');
      expect(src.calls).toEqual([]);
      expect(jobLines(1)).toEqual([['warn', 'After import failed: settings unreadable; the files stay']]);
      expect(dm.get(ID)).toMatchObject({ state: 'done', jobId: undefined });
    });
  });

  it('does not admit the folder again at the revision the step left: no second job', async () => {
    const src = source('delete', () => outcome());
    const dm = await running(src);
    await dm.jobFinished(ID, 'success');
    src.info = info(AFTER);
    await dm.tick();
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'done' });
    expect(enqueued).toEqual([[ID, 'auto']]);
  });

  it("lets the card's rule override the instance: delete over move", async () => {
    const src = source('move', () => outcome());
    const dm = await running(src, JSON.stringify({ after_import: 'delete' }));
    await dm.jobFinished(ID, 'success');
    expect(src.calls.map((c) => c.policy)).toEqual(['delete']);
  });

  it("skips the step when the card's rule keeps over an instance that moves", async () => {
    const src = source('move', () => outcome());
    const dm = await running(src, JSON.stringify({ after_import: 'keep' }));
    await dm.jobFinished(ID, 'success');
    expect(src.calls).toEqual([]);
    expect(storedRevision()).toBe(A);
  });

  it('runs for a partial job, which stores its fingerprint, and for a retry job on its own rows', async () => {
    const src = source('move', () => outcome());
    const dm = await running(src);
    await dm.jobFinished(ID, 'partial');
    expect(src.calls).toHaveLength(1);
    jobRows(2);
    dm.jobStarted(ID, 2);
    await dm.openSession(ID);
    await dm.jobFinished(ID, 'success', undefined, { retryOf: 1 });
    expect(src.calls).toHaveLength(2);
    expect(jobLines(2)).toHaveLength(1);
  });

  it("keeps the job's own revision when the source vouches for none: something arrived during the job", async () => {
    const src = source('move', () => outcome({ revision: undefined }));
    const dm = await running(src);
    await dm.jobFinished(ID, 'success');
    expect(storedRevision()).toBe(A);
    // The folder polled at the changed fingerprint is a new revision: admitted again, a second job.
    src.info = info('2:20:2000');
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 2 });
  });

  it("stores nothing for a retry of a job that is not the folder's latest, whatever the source says", async () => {
    let answer = outcome();
    const src = source('move', () => answer);
    const dm = await running(src);
    await dm.jobFinished(ID, 'success');
    jobRows(2);
    dm.jobStarted(ID, 2);
    await dm.openSession(ID);
    await dm.jobFinished(ID, 'success');
    expect(storedRevision()).toBe(AFTER);
    // Job 3 retries job 1, but job 2 is the latest: no revision is stored, and the source is told so.
    answer = outcome({ revision: '9:9:9' });
    jobRows(3);
    dm.jobStarted(ID, 3);
    await dm.openSession(ID);
    await dm.jobFinished(ID, 'success', undefined, { retryOf: 1 });
    expect(src.calls.at(-1)?.jobRevision).toBeUndefined();
    expect(storedRevision()).toBe(AFTER);
  });

  it.each(['failed', 'cancelled'] as const)('does not run for a %s job', async (status) => {
    const src = source('delete', () => outcome());
    const dm = await running(src);
    await dm.jobFinished(ID, status);
    expect(src.calls).toEqual([]);
  });

  it('keeps the old fingerprint when the step handled nothing, with one warn line', async () => {
    const summary = 'After import: 0 files moved; 2 files stay (first error a.jpg: EACCES)';
    const src = source('move', () => outcome({ handled: 0, stayed: 2, done: [], revision: undefined, summary, error: 'a.jpg: EACCES' }));
    const dm = await running(src);
    await dm.jobFinished(ID, 'success');
    expect(storedRevision()).toBe(A);
    expect(jobLines(1)).toEqual([['warn', summary]]);
  });

  it('writes one warn line when some files stayed, and stores the folder as it now is', async () => {
    const src = source('move', () => outcome({ handled: 1, stayed: 1, error: 'c.jpg: EACCES', summary: 'After import: 1 file moved; 1 file stay (first error c.jpg: EACCES)' }));
    const dm = await running(src);
    await dm.jobFinished(ID, 'success');
    expect(jobLines(1).map(([level]) => level)).toEqual(['warn']);
    expect(storedRevision()).toBe(AFTER);
  });

  it('stores no fingerprint for a card folder the step removed, and the folder leaves the dashboard at the next poll', async () => {
    const src = source('delete', () => outcome({ cardRemoved: true, revision: undefined }));
    const dm = await running(src);
    await dm.jobFinished(ID, 'success');
    expect(storedRevision()).toBeUndefined();
    src.gone = true;
    await dm.tick();
    expect(dm.get(ID)).toBeUndefined();
  });

  it('ends the job normally when the step throws, with one warn line', async () => {
    const src = source('move', () => Promise.reject(new Error('boom')));
    const dm = await running(src);
    await dm.jobFinished(ID, 'success', 'done');
    expect(dm.get(ID)).toMatchObject({ state: 'done', message: 'done' });
    expect(storedRevision()).toBe(A);
    expect(jobLines(1)).toEqual([['warn', 'After import failed: boom; the files stay']]);
  });
});

/** Lets pending callbacks run until `pred` holds. */
async function until(pred: () => boolean): Promise<void> {
  while (!pred()) await new Promise((r) => setImmediate(r));
}

describe('DeviceManager.stop', () => {
  it('stays stopped: a later start(), tick() or re-evaluation neither polls, mounts nor enqueues', async () => {
    vi.useFakeTimers();
    try {
      let polls = 0;
      let opens = 0;
      const src: Source = {
        kind: 'fake',
        poll: async () => {
          polls++;
          return [{ id: 'A', sourceKind: 'fake', sourceInstance: 'fake' }];
        },
        open: async () => {
          opens++;
          return okSession('A');
        },
      };
      settingsDoc.exporters = [];
      const dm = make([src]);
      await dm.tick();
      expect(dm.get('A')?.message).toBe('No exporters enabled');
      await dm.stop();
      // A settings reload during the shutdown grace restarts the timer and re-evaluates the cards.
      dm.start(1000);
      await vi.advanceTimersByTimeAsync(5000);
      await dm.tick();
      settingsDoc.exporters = [FOLDER];
      expect(await dm.reevaluate()).toBe(false);
      expect(polls).toBe(1);
      expect(opens).toBe(1);
      expect(enqueued).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets a poll running when stop() begins neither mount nor enqueue the cards it finds', async () => {
    let release = (): void => {};
    const gate = new Promise<void>((r) => (release = r));
    let opens = 0;
    const src: Source = {
      kind: 'fake',
      poll: async () => {
        await gate;
        return [{ id: 'A', sourceKind: 'fake', sourceInstance: 'fake' }];
      },
      open: async () => {
        opens++;
        return okSession('A');
      },
    };
    const dm = make([src]);
    const ticking = dm.tick();
    const stopping = dm.stop();
    release();
    await Promise.all([ticking, stopping]);
    expect(opens).toBe(0);
    expect(enqueued).toEqual([]);
    expect(dm.get('A')?.state).toBe('detected');
  });

  it('waits for an admission in its open, which then enqueues nothing', async () => {
    let finishOpen = (): void => {};
    let opening = false;
    const src: Source = {
      kind: 'fake',
      poll: async () => [{ id: 'A', sourceKind: 'fake', sourceInstance: 'fake' }],
      open: () => {
        opening = true;
        return new Promise<SourceSession>((resolve) => {
          finishOpen = () => resolve(okSession('A'));
        });
      },
    };
    const dm = make([src]);
    const ticking = dm.tick();
    await until(() => opening);
    let stopped = false;
    const stopping = dm.stop().then(() => {
      stopped = true;
    });
    await new Promise((r) => setImmediate(r));
    expect(stopped).toBe(false);
    finishOpen();
    await Promise.all([ticking, stopping]);
    expect(enqueued).toEqual([]);
    expect(notified).toEqual([]);
  });
});

describe('a card pulled while it is being opened', () => {
  /** A source whose opens wait until the test settles them; `present` drives what poll reports. */
  function slowOpen() {
    const pending: Array<(s: SourceSession) => void> = [];
    const closed: string[] = [];
    const src = {
      present: true,
      kind: 'block' as const,
      poll: async (): Promise<DeviceInfo[]> =>
        src.present ? [{ id: 'slow', sourceKind: 'block', sourceInstance: 'block', devPath: '/dev/sdb1' }] : [],
      open: () => new Promise<SourceSession>((resolve) => pending.push(resolve)),
    };
    /** A session that records its close. */
    const recorded = (): SourceSession => ({
      ...okSession('slow'),
      close: async () => {
        closed.push('slow');
      },
    });
    const opened = (n: number): Promise<void> => until(() => pending.length >= n);
    return { src, pending, closed, recorded, opened };
  }

  it('closes the session an add-time open gives after the pull, and stores it nowhere', async () => {
    const { src, pending, closed, recorded, opened } = slowOpen();
    const dm = make([src]);
    const admitting = dm.tick();
    await opened(1);
    src.present = false;
    await dm.tick();
    expect(dm.get('slow')).toBeUndefined();
    events = [];
    pending[0]?.(recorded());
    await admitting;
    expect(closed).toEqual(['slow']);
    expect(events).toEqual([]);
    expect(enqueued).toEqual([]);
  });

  it("fails a job's open that ends after the pull as Device removed, closing its session", async () => {
    const { src, pending, closed, recorded, opened } = slowOpen();
    settingsDoc.general.auto_import = false;
    const dm = make([src]);
    const admitting = dm.tick();
    await opened(1);
    pending[0]?.(okSession('slow'));
    await admitting;
    await dm.unmount('slow');
    const manual = dm.openSession('slow');
    await opened(2);
    src.present = false;
    await dm.tick();
    events = [];
    pending[1]?.(recorded());
    await expect(manual).rejects.toThrow('Device removed');
    expect(closed).toEqual(['slow']);
    expect(events).toEqual([]);
  });
});

describe('admission off the poll path', () => {
  it("admits another source's card while a camera's admission hangs, and polling goes on", async () => {
    let finishOpen = (): void => {};
    let cameraPolls = 0;
    let cameraOpens = 0;
    const camera: Source = {
      kind: 'ptp',
      poll: async () => {
        cameraPolls++;
        return [{ id: 'cam', sourceKind: 'ptp', sourceInstance: 'ptp', port: 'usb:001,004' }];
      },
      open: () => {
        cameraOpens++;
        return new Promise<SourceSession>((resolve) => {
          finishOpen = () => resolve(okSession('cam'));
        });
      },
    };
    let cards: DeviceInfo[] = [];
    const block: Source = { kind: 'block', poll: async () => cards, open: async (d) => okSession(d.id) };
    const dm = make([camera, block]);
    const first = dm.tick();
    await until(() => cameraOpens === 1);
    cards = [{ id: 'card', sourceKind: 'block', sourceInstance: 'block', devPath: '/dev/sdb1' }];
    await dm.tick();
    expect(cameraPolls).toBe(2);
    expect(cameraOpens).toBe(1);
    expect(dm.get('card')).toMatchObject({ state: 'importing', jobId: 1 });
    expect(dm.get('cam')?.state).toBe('detected');
    finishOpen();
    await first;
    expect(dm.get('cam')).toMatchObject({ state: 'importing', jobId: 2 });
    expect(enqueued).toEqual([
      ['card', 'auto'],
      ['cam', 'auto'],
    ]);
  });

  it("admits one source's new cards one at a time, in poll order", async () => {
    const opening: string[] = [];
    const finish = new Map<string, () => void>();
    const src: Source = {
      kind: 'block',
      poll: async () => [
        { id: 'A', sourceKind: 'block', sourceInstance: 'block', devPath: '/dev/sdb1' },
        { id: 'B', sourceKind: 'block', sourceInstance: 'block', devPath: '/dev/sdc1' },
      ],
      open: (d) => {
        opening.push(d.id);
        return new Promise<SourceSession>((resolve) => finish.set(d.id, () => resolve(okSession(d.id))));
      },
    };
    const dm = make([src]);
    const ticking = dm.tick();
    await until(() => opening.length === 1);
    await new Promise((r) => setImmediate(r));
    expect(opening).toEqual(['A']);
    finish.get('A')?.();
    await until(() => opening.length === 2);
    finish.get('B')?.();
    await ticking;
    expect(opening).toEqual(['A', 'B']);
    expect(enqueued).toEqual([
      ['A', 'auto'],
      ['B', 'auto'],
    ]);
  });
});

describe('what a source declares decides what the manager does (capabilities)', () => {
  const CAMERA = { mounts: false, camera: true, cameraFolders: false, removable: true };
  const NOTHING = { mounts: false, camera: false, cameraFolders: false, removable: false };

  /** A drop-in's source: a kind of its own, one card, the instance and name it was configured with. */
  function dropIn(id: string, over: Partial<SourceEntry> & { session?: SourceSession; calls?: string[] } = {}): SourceEntry {
    const { session, calls, ...entry } = over;
    const source: Source = {
      kind: 'weird',
      poll: async () => [{ id, sourceKind: 'weird', sourceInstance: 'ignored', label: 'W' }],
      open: async () => session ?? okSession(id),
      forceUnmount: async (card) => {
        calls?.push(`force:${card}`);
      },
    };
    return { source, instance: 'studio', name: 'Studio NAS', capabilities: NOTHING, ...entry };
  }

  it('releases a camera after every job and sends card.removable although its kind is not ptp', async () => {
    settingsDoc.general.unmount_when_done = false;
    const dm = make([dropIn('w1', { capabilities: CAMERA })]);
    await dm.tick();
    await dm.jobFinished('w1', 'success');
    expect(dm.get('w1')).toMatchObject({ state: 'done', session: undefined });
    expect(notified.map((n) => n.name)).toEqual(['card.detected', 'card.removable']);
  });

  it('keeps the session of a source that is not a camera while unmount_when_done is off, and says nothing about removing it', async () => {
    settingsDoc.general.unmount_when_done = false;
    const dm = make([dropIn('w1', { capabilities: { ...NOTHING, removable: true } })]);
    await dm.tick();
    await dm.jobFinished('w1', 'success');
    expect(dm.get('w1')?.session).toBeDefined();
    expect(notified.map((n) => n.name)).toEqual(['card.detected']);
  });

  it('sends no card.removable for a source that is not removable, even for a camera', async () => {
    const dm = make([dropIn('w1', { capabilities: { ...CAMERA, removable: false } })]);
    await dm.tick();
    await dm.jobFinished('w1', 'success');
    expect(dm.get('w1')?.session).toBeUndefined();
    expect(notified.map((n) => n.name)).toEqual(['card.detected']);
  });

  it('asks for camera folders only when the source has them', async () => {
    const noDcim: SourceSession = { ...okSession('w1'), hasCameraFolders: async () => false };
    settingsDoc.general.auto_import = false;
    const plain = make([dropIn('w1', { session: noDcim })]);
    await plain.tick();
    expect(plain.get('w1')?.state).toBe('waiting');

    const gated = make([dropIn('w1', { session: noDcim, capabilities: { ...NOTHING, cameraFolders: true } })]);
    await gated.tick();
    expect(gated.get('w1')?.state).toBe('not_camera');
  });

  it('force-unmounts a card that leaves only when the source mounts', async () => {
    const calls: string[] = [];
    settingsDoc.general.auto_import = false;
    for (const mounts of [true, false]) {
      calls.length = 0;
      let present = true;
      const entry = dropIn('w1', { calls, capabilities: { ...NOTHING, mounts } });
      const poll = entry.source.poll.bind(entry.source);
      entry.source.poll = async () => (present ? poll() : []);
      const dm = make([entry]);
      await dm.tick();
      present = false;
      await dm.tick();
      expect(calls).toEqual(mounts ? ['force:w1'] : []);
    }
  });

  it('shows the instance name and the declared capabilities on the card, and the polled instance owns it', async () => {
    settingsDoc.general.auto_import = false;
    const dm = make([dropIn('w1', { capabilities: CAMERA })]);
    await dm.tick();
    expect(dm.list()[0]).toMatchObject({ id: 'w1', sourceKind: 'weird', sourceName: 'Studio NAS', capabilities: CAMERA });
    expect(dm.get('w1')?.info.sourceInstance).toBe('studio');
  });

  it('reads the sources again at every poll when it is given a function, so an instance saved in Settings is polled', async () => {
    settingsDoc.general.auto_import = false;
    let entries: SourceEntry[] = [];
    const dm = new DeviceManager({
      sources: () => entries,
      db,
      bus: new Bus(),
      settings: () => settingsDoc,
      enqueue: async () => 1,
      onDeviceRemoved: () => undefined,
      now: () => clock,
      log: () => undefined,
    });
    await dm.tick();
    expect(dm.list()).toEqual([]);
    entries = [dropIn('w1')];
    await dm.tick();
    expect(dm.list().map((v) => v.id)).toEqual(['w1']);
    entries = [];
    await dm.tick();
    expect(dm.list()).toEqual([]);
  });

  it('raises one system.error for a source whose poll throws, keeps polling the others, and again after it recovered and failed anew', async () => {
    await card('basic');
    settingsDoc.general.auto_import = false;
    let failing = true;
    const broken = dropIn('b1', { instance: 'nas', name: 'Studio NAS' });
    broken.source.poll = async () => {
      if (failing) throw new Error('no route to host');
      return [];
    };
    const dm = make([broken, new FakeSource(path.join(root, 'cards'))]);
    await dm.tick();
    await dm.tick();
    await dm.tick();
    expect(dm.list().map((v) => v.id)).toEqual(['fake-basic']);
    const errors = () => notified.filter((n) => n.name === 'system.error');
    expect(errors()).toHaveLength(1);
    expect(errors()[0]?.message).toBe('Source "Studio NAS" (weird) failed to poll: no route to host');
    expect(logs.filter((l) => l.startsWith('device poll failed (weird)'))).toHaveLength(1);

    failing = false;
    await dm.tick();
    failing = true;
    await dm.tick();
    expect(errors()).toHaveLength(2);
  });

  describe('a poll that fails after AIM\'s own program files have gone (an AppImage closed under it)', () => {
    const GONE_MESSAGE = 'spawn /tmp/.mount_AIM-1.x/gphoto2 ENOENT';

    /** A manager over one source whose poll always throws the gone-file error; `lines` holds every line it logged with its level. */
    function overGoneFiles(extra: Partial<DeviceManagerDeps>): { dm: DeviceManager; lines: string[] } {
      const lines: string[] = [];
      const broken = dropIn('b1', { instance: 'cam', name: 'Camera' });
      broken.source.poll = async () => {
        throw new Error(GONE_MESSAGE);
      };
      const dm = make([broken], { log: (level, line) => lines.push(`${level}: ${line}`), ...extra });
      return { dm, lines };
    }

    const errorsRaised = (): NotifyEvent[] => notified.filter((n) => n.name === 'system.error');

    it('writes one warn line for the streak and raises no system.error', async () => {
      const { dm, lines } = overGoneFiles({ ownFilesGone: () => true });
      await dm.tick();
      await dm.tick();
      await dm.tick();
      expect(errorsRaised()).toEqual([]);
      expect(lines.filter((l) => l.includes('device poll failed'))).toEqual([
        `warn: device poll failed (weird) after AIM's own files went (AIM is closing): ${GONE_MESSAGE}`,
      ]);
    });

    it('raises the error as before while the files are there', async () => {
      const { dm, lines } = overGoneFiles({ ownFilesGone: () => false });
      await dm.tick();
      await dm.tick();
      await dm.tick();
      expect(errorsRaised().map((n) => n.message)).toEqual([`Source "Camera" (weird) failed to poll: ${GONE_MESSAGE}`]);
      expect(lines.filter((l) => l.includes('device poll failed'))).toEqual([`error: device poll failed (weird): ${GONE_MESSAGE}`]);
    });

    it('raises the error as before when nothing says whether the files are there', async () => {
      const { dm } = overGoneFiles({});
      await dm.tick();
      await dm.tick();
      await dm.tick();
      expect(errorsRaised().map((n) => n.message)).toEqual([`Source "Camera" (weird) failed to poll: ${GONE_MESSAGE}`]);
    });

    it('is asked only when a poll has failed, and once for the streak', async () => {
      let asked = 0;
      const { dm } = overGoneFiles({
        ownFilesGone: () => {
          asked++;
          return true;
        },
      });
      await dm.tick();
      await dm.tick();
      expect(asked).toBe(1);
      await make([dropIn('w1')], {
        ownFilesGone: () => {
          asked++;
          return true;
        },
      }).tick();
      expect(asked).toBe(1);
    });
  });

  it('keeps the cards of a source whose poll throws', async () => {
    settingsDoc.general.auto_import = false;
    const entry = dropIn('w1');
    const poll = entry.source.poll.bind(entry.source);
    let failing = false;
    entry.source.poll = async () => {
      if (failing) throw new Error('boom');
      return poll();
    };
    const dm = make([entry]);
    await dm.tick();
    failing = true;
    await dm.tick();
    expect(dm.list().map((v) => v.id)).toEqual(['w1']);
  });

  it('holds a card whose id another instance already reports, and each row names the other instance', async () => {
    settingsDoc.general.auto_import = false;
    const dm = make([dropIn('same', { instance: 'one', name: 'Card reader' }), dropIn('same', { instance: 'two', name: 'Studio NAS' })]);
    await dm.tick();
    const [first, second] = [...dm.list()];
    expect(dm.list()).toHaveLength(2);
    expect(first).toMatchObject({ sourceName: 'Card reader', state: 'waiting', message: 'Auto-import is off', warning: 'Another connected card has the same ID (Studio NAS)' });
    expect(second).toMatchObject({ sourceName: 'Studio NAS', state: 'waiting', message: 'Another connected card has the same ID (Card reader)', warning: 'Another connected card has the same ID (Card reader)' });
    expect(dm.get('same')?.info.sourceInstance).toBe('one');
  });

  describe('a renamed source instance', () => {
    /** The `device` frames the bus carried since the last call, as [id, sourceName]. */
    const deviceFrames = (): Array<[string, string | undefined]> =>
      events.splice(0).flatMap((e) => (e.type === 'device' ? [[e.device.id, e.device.sourceName] as [string, string | undefined]] : []));

    it('shows its new name on the cards of the live Dashboard at the next poll, in exactly one device frame', async () => {
      settingsDoc.general.auto_import = false;
      const entry = dropIn('w1', { name: 'Drop folder' });
      const dm = make([entry]);
      await dm.tick();
      deviceFrames();
      entry.name = 'Studio NAS'; // what SourceSet does when a saved instance is renamed: the entry follows in place
      await dm.tick();
      expect(deviceFrames()).toEqual([['w1', 'Studio NAS']]);
    });

    it('says nothing at a poll when the name did not change', async () => {
      settingsDoc.general.auto_import = false;
      const dm = make([dropIn('w1', { name: 'Drop folder' })]);
      await dm.tick();
      deviceFrames();
      await dm.tick();
      expect(deviceFrames()).toEqual([]);
    });

    it('says nothing again once the new name was announced', async () => {
      settingsDoc.general.auto_import = false;
      const entry = dropIn('w1', { name: 'Drop folder' });
      const dm = make([entry]);
      await dm.tick();
      entry.name = 'Studio NAS';
      await dm.tick();
      deviceFrames();
      await dm.tick();
      expect(deviceFrames()).toEqual([]);
    });
  });
});

describe('a drop-in source (dir-source.mjs) through a real worker', { timeout: 15_000 }, () => { // a whole-worker import with a real exiftool under the lane's load (1.1 s measured)
  const FIXTURE = fileURLToPath(new URL('../test/fixtures/plugins/dir-source.mjs', import.meta.url));

  /** Starts a worker whose stored settings hold one `dir-source` instance over `<tmp>/studio`, no fake cards. */
  async function startStudio(extraSources: unknown[] = []): Promise<{ worker: TestWorker; dest: string }> {
    let dest = '';
    const worker = await startWorker({
      env: { AIM_FAKE_DEVICES: undefined },
      prepare: async (fakeDir) => {
        const configDir = path.dirname(fakeDir);
        dest = path.join(configDir, 'dest');
        // No camera folder: the drop-in has no cameraFolders, so nothing gates it or narrows its scan.
        const shoot = path.join(configDir, 'studio', 'shoot1', 'Backup', '2026');
        await mkdir(shoot, { recursive: true });
        await writeFile(path.join(shoot, 'A.JPG'), TINY_JPEG);
        await mkdir(path.join(configDir, 'plugins'), { recursive: true });
        await copyFile(FIXTURE, path.join(configDir, 'plugins', 'dir-source.mjs'));
        const seed = openDb(path.join(configDir, 'aim.db'));
        migrateDb(seed);
        const doc = {
          version: 1,
          exporters: [{ id: 'f1', type: 'folder', name: 'Folder', enabled: true, order: 0, config: { root: dest } }],
          sources: [{ id: 'studio', type: 'dir-source', name: 'Studio NAS', config: { dir: path.join(configDir, 'studio') } }, ...extraSources],
        };
        seed.insert(settingsTable).values({ key: 'app', value: JSON.stringify(doc) }).run();
        seed.sqlite.close();
      },
    });
    return { worker, dest };
  }

  it('imports a card of the drop-in end to end, and the card says whose it is', async () => {
    const { worker, dest } = await startStudio();
    try {
      const job = await worker.finishedJob('dir-shoot1');
      expect(job.status).toBe('success');
      const copied = (await readdir(dest, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name);
      expect(copied).toEqual(['A.JPG']);
      const view = (await worker.state()).devices.find((d) => d.id === 'dir-shoot1');
      expect(view).toMatchObject({
        state: 'done',
        sourceKind: 'dir-source',
        sourceName: 'Studio NAS',
        capabilities: { mounts: false, camera: false, cameraFolders: false, removable: false },
      });
      expect(worker.plugins.sources.get('dir-source')?.displayName).toBe('Directory source');
    } finally {
      await worker.stop();
    }
  });

  it('polls only the instances the settings name: the card reader and the camera are not built', async () => {
    const { worker } = await startStudio();
    try {
      await worker.waitFor((s) => s.devices.some((d) => d.id === 'dir-shoot1'));
      expect(worker.devices.list().map((d) => d.sourceKind)).toEqual(['dir-source']);
    } finally {
      await worker.stop();
    }
  });

  it('raises one system.error for an instance of a type nobody provides, and still polls the others', async () => {
    const { worker } = await startStudio([{ id: 'gone', type: 'no-such-source', name: 'Old plugin' }]);
    try {
      await worker.waitFor((s) => s.devices.some((d) => d.id === 'dir-shoot1'));
      await worker.devices.pollNow();
      const entries = worker.db.select().from(notificationsTable).all();
      expect(entries.filter((e) => e.event === 'system.error').map((e) => e.body)).toEqual([expect.stringContaining('Source "Old plugin" (no-such-source): unknown source type "no-such-source"')]);
    } finally {
      await worker.stop();
    }
  });
});

describe('what the manager tells a source and asks of it', () => {
  const ID = 'ptp-6012345';
  const PORT = 'ptpip:192.168.1.5';

  /** A session that counts its closes. */
  function countedSession(volumeId: string): SourceSession & { closed: () => number } {
    let closes = 0;
    return {
      ...okSession(volumeId),
      close: async () => {
        closes += 1;
      },
      closed: () => closes,
    };
  }

  /** A network camera whose answer the test sets, with the manager's hook calls recorded. */
  function networkCamera() {
    const src = {
      answering: true,
      sessions: [] as Array<ReturnType<typeof countedSession>>,
      idle: [] as boolean[],
      ended: [] as string[],
      kind: 'ptp' as const,
      poll: async (): Promise<DeviceInfo[]> => {
        const base = { id: ID, sourceKind: 'ptp', sourceInstance: 'ptp', port: PORT, model: 'Nikon Z 6_2' };
        return [src.answering ? base : { ...base, label: '192.168.1.5', unreachable: true }];
      },
      open: async (): Promise<SourceSession> => {
        const session = countedSession(ID);
        src.sessions.push(session);
        return session;
      },
      sessionIdle: (_info: DeviceInfo, idle: boolean): void => {
        src.idle.push(idle);
      },
      jobEnded: (_info: DeviceInfo, status: string): void => {
        src.ended.push(status);
      },
    };
    return src;
  }

  it('releases the session of a camera that waited and stopped answering, and opens a new one once it answers', async () => {
    settingsDoc.general.auto_import = false;
    const src = networkCamera();
    const dm = make([src]);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'waiting' });
    expect(dm.get(ID)?.session).toBeDefined();

    src.answering = false;
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'error', message: 'Camera not reachable', session: undefined });
    expect(src.sessions[0]?.closed()).toBe(1);

    src.answering = true;
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'waiting' });
    expect(src.sessions).toHaveLength(2);
  });

  it('keeps the session of a camera whose job is running when a poll lists it unreachable', async () => {
    const src = networkCamera();
    const dm = make([src]);
    await dm.tick();
    src.answering = false;
    await dm.tick();
    expect(src.sessions[0]?.closed()).toBe(0);
  });

  it('tells the source before each poll whether a card holds its session only because it waits', async () => {
    settingsDoc.general.auto_import = false;
    const src = networkCamera();
    const dm = make([src]);
    await dm.tick();
    await dm.tick();
    expect(src.idle).toEqual([true]);
  });

  it('tells it a card is not idle while its job runs', async () => {
    const src = networkCamera();
    const dm = make([src]);
    await dm.tick();
    await dm.tick();
    expect(src.idle).toEqual([false]);
  });

  it('tells the source when a card\'s job ended, and how', async () => {
    const src = networkCamera();
    const dm = make([src]);
    await dm.tick();
    await dm.jobFinished(ID, 'failed', 'boom');
    expect(src.ended).toEqual(['failed']);
  });

  it('does not tell it about a job status that is not an end', async () => {
    const src = networkCamera();
    const dm = make([src]);
    await dm.tick();
    await dm.jobFinished(ID, 'running');
    expect(src.ended).toEqual([]);
  });
});

describe('a source whose poll never returns', () => {
  /**
   * A timer that holds what was scheduled. `fireSlice(what)` runs the one slice of the bound named `what` that is waiting (the wake of a
   * PC that slept through it), `fire(what)` runs the bound's slices one after the other until its deadline has passed.
   */
  function fakeTimer() {
    const scheduled: Array<{ fn: () => void; ms: number; what: string; live: boolean }> = [];
    const fireSlice = (what: string): number => {
      const entry = scheduled.find((s) => s.what === what && s.live);
      if (entry === undefined) throw new Error(`no live bound for ${what}`);
      entry.live = false;
      entry.fn();
      return entry.ms;
    };
    return {
      scheduled,
      timer: (fn: () => void, ms: number, what: string) => {
        const entry = { fn, ms, what, live: true };
        scheduled.push(entry);
        return () => {
          entry.live = false;
        };
      },
      fireSlice,
      fire: (what: string): void => {
        fireSlice(what);
        while (scheduled.some((s) => s.what === what && s.live)) fireSlice(what);
      },
    };
  }

  /** A source whose poll hangs while `hang` is set; `release()` settles the hung polls, and `polls` counts the calls made. */
  function hanging(dir: string) {
    const inner = new FakeSource(dir);
    const waiting: Array<() => void> = [];
    const src = {
      kind: 'fake',
      hang: false,
      polls: 0,
      release: (): void => {
        for (const settle of waiting.splice(0)) settle();
      },
      poll: (): Promise<DeviceInfo[]> => {
        src.polls++;
        if (!src.hang) return inner.poll();
        return new Promise<DeviceInfo[]>((resolve) => waiting.push(() => resolve([])));
      },
      open: (d: DeviceInfo): Promise<SourceSession> => inner.open(d),
    };
    return src;
  }

  /** A tick whose hung source's bound is fired once it has been armed. */
  async function tickFiring(dm: DeviceManager, clock: ReturnType<typeof fakeTimer>, what: string): Promise<void> {
    const ticking = dm.tick();
    await new Promise((resolve) => setImmediate(resolve));
    clock.fire(what);
    await ticking;
  }

  it('bounds each poll at 90 s, taken in slices, which is longer than the rclone source\'s 60 s listing bound', async () => {
    await card('basic');
    const clock = fakeTimer();
    await make(undefined, { timer: clock.timer }).tick();
    expect(clock.scheduled.map((s) => s.ms)).toEqual([AWAKE_SLICE_MS]);
    expect(POLL_DEADLINE_MS % AWAKE_SLICE_MS).toBe(0);
    expect(POLL_DEADLINE_MS).toBeGreaterThan(60_000);
  });

  it('cancels the bound when the poll answers in time', async () => {
    await card('basic');
    const clock = fakeTimer();
    await make(undefined, { timer: clock.timer }).tick();
    expect(clock.scheduled.map((s) => s.live)).toEqual([false]);
  });

  it('does not count the time the PC slept: a bound that fires late, at a wake, is one slice of it and not the whole deadline', async () => {
    const clock = fakeTimer();
    const reader = hanging(path.join(root, 'cards'));
    reader.hang = true;
    const dm = make([declared(reader, { name: 'Card reader (volumes)' })], { timer: clock.timer });
    const ticking = dm.tick();
    await new Promise((resolve) => setImmediate(resolve));
    // The PC slept through the poll: the timer's first run comes at the wake, and the poll, which was never stuck, answers then.
    clock.fireSlice('the poll of Card reader (volumes) (fake)');
    reader.release();
    await ticking;
    expect(notified.filter((n) => n.name === 'system.error')).toEqual([]);
  });

  it('raises the error only when the slices of an awake PC have added up to the whole 90 s', async () => {
    const clock = fakeTimer();
    const stuck = hanging(path.join(root, 'cards'));
    stuck.hang = true;
    const what = 'the poll of Studio NAS (fake)';
    const dm = make([declared(stuck, { name: 'Studio NAS' })], { timer: clock.timer });
    const ticking = dm.tick();
    await new Promise((resolve) => setImmediate(resolve));
    const waiting = (): { ms: number } => clock.scheduled.find((s) => s.what === what && s.live) ?? { ms: Number.POSITIVE_INFINITY };
    let awake = 0;
    while (awake + waiting().ms < POLL_DEADLINE_MS) awake += clock.fireSlice(what);
    await new Promise((resolve) => setImmediate(resolve));
    expect([awake > 60_000, notified.filter((n) => n.name === 'system.error')]).toEqual([true, []]);
    awake += clock.fireSlice(what);
    await ticking;
    expect([awake, notified.filter((n) => n.name === 'system.error').length]).toEqual([POLL_DEADLINE_MS, 1]);
  });

  it('fails a poll that outlives the bound like one that throws: one system.error, the cards kept, the others polled', async () => {
    await card('basic');
    const nas = path.join(root, 'nas', 'shoot', 'DCIM', '100X');
    await mkdir(nas, { recursive: true });
    await writeFile(path.join(nas, 'B.JPG'), 'x');
    const clock = fakeTimer();
    const stuck = hanging(path.join(root, 'nas'));
    const dm = make([declared(stuck, { instance: 'nas', name: 'Studio NAS' }), new FakeSource(path.join(root, 'cards'))], { timer: clock.timer });
    await dm.tick();
    expect(dm.get('fake-shoot')).toBeDefined();

    stuck.hang = true;
    const ticking = dm.tick();
    await new Promise((resolve) => setImmediate(resolve));
    clock.fire('the poll of Studio NAS (fake)');
    await ticking;

    const errors = notified.filter((n) => n.name === 'system.error');
    expect(errors.map((n) => n.message)).toEqual(['Source "Studio NAS" (fake) failed to poll: the source did not answer within 90 s']);
    expect([dm.get('fake-shoot') !== undefined, dm.get('fake-basic') !== undefined]).toEqual([true, true]);
  });

  it('raises nothing for a poll that outlives the bound while AIM\'s own files have gone', async () => {
    const clock = fakeTimer();
    const stuck = hanging(path.join(root, 'cards'));
    stuck.hang = true;
    const lines: string[] = [];
    const dm = make([declared(stuck, { name: 'Studio NAS' })], {
      timer: clock.timer,
      ownFilesGone: () => true,
      log: (level, line) => lines.push(`${level}: ${line}`),
    });
    await tickFiring(dm, clock, 'the poll of Studio NAS (fake)');
    expect(notified.filter((n) => n.name === 'system.error')).toEqual([]);
    expect(lines).toEqual([
      "warn: device poll failed (fake) after AIM's own files went (AIM is closing): the source did not answer within 90 s",
    ]);
  });

  it('raises the error once for a streak of hung polls', async () => {
    const clock = fakeTimer();
    const stuck = hanging(path.join(root, 'cards'));
    stuck.hang = true;
    const dm = make([declared(stuck, { name: 'Studio NAS' })], { timer: clock.timer });
    await tickFiring(dm, clock, 'the poll of Studio NAS (fake)');
    await dm.tick();
    await dm.tick();
    expect(notified.filter((n) => n.name === 'system.error')).toHaveLength(1);
  });

  it('polls a hung source once and skips it while that poll is out: no second wait, no second call, no second bound', async () => {
    const clock = fakeTimer();
    const stuck = hanging(path.join(root, 'cards'));
    stuck.hang = true;
    const dm = make([declared(stuck, { name: 'Studio NAS' })], { timer: clock.timer });
    await tickFiring(dm, clock, 'the poll of Studio NAS (fake)');
    await dm.tick();
    await dm.tick();
    expect([stuck.polls, clock.scheduled.length]).toEqual([1, POLL_DEADLINE_MS / AWAKE_SLICE_MS]);
  });

  it('keeps the other source at its own cadence, its cards fresh, while one hangs', async () => {
    await card('basic');
    const clock = fakeTimer();
    const stuck = hanging(path.join(root, 'nas'));
    const other = new FakeSource(path.join(root, 'cards'));
    const polled = vi.spyOn(other, 'poll');
    const dm = make([declared(stuck, { name: 'Studio NAS' }), other], { timer: clock.timer });
    await dm.tick();
    stuck.hang = true;
    await tickFiring(dm, clock, 'the poll of Studio NAS (fake)');
    await dm.tick();
    await dm.tick();
    expect([polled.mock.calls.length, dm.get('fake-basic') !== undefined]).toEqual([4, true]);
  });

  it('polls the source again once the hung poll has settled, and ends the streak when that poll answers', async () => {
    const clock = fakeTimer();
    const stuck = hanging(path.join(root, 'cards'));
    stuck.hang = true;
    const dm = make([declared(stuck, { name: 'Studio NAS' })], { timer: clock.timer });
    await tickFiring(dm, clock, 'the poll of Studio NAS (fake)');
    stuck.release();
    await new Promise((resolve) => setImmediate(resolve));
    stuck.hang = false;
    await dm.tick();
    stuck.hang = true;
    await tickFiring(dm, clock, 'the poll of Studio NAS (fake)');
    expect([stuck.polls, notified.filter((n) => n.name === 'system.error').length]).toEqual([3, 2]);
  });

  it('keeps a retired hung source out of the record, so one that is added again is polled', async () => {
    const clock = fakeTimer();
    const stuck = hanging(path.join(root, 'cards'));
    stuck.hang = true;
    let list: Array<Source | SourceEntry> = [declared(stuck, { name: 'Studio NAS' })];
    const dm = make(undefined, { timer: clock.timer, sources: () => list });
    await tickFiring(dm, clock, 'the poll of Studio NAS (fake)');
    list = [];
    await dm.tick();
    list = [declared(stuck, { name: 'Studio NAS' })];
    await tickFiring(dm, clock, 'the poll of Studio NAS (fake)');
    expect(stuck.polls).toBe(2);
  });

  it('drops a failing source from the streak when it is retired, so one that comes back and fails is a first failure again', async () => {
    let list: Array<Source | SourceEntry> = [];
    const bad: Source = {
      kind: 'weird',
      poll: async () => {
        throw new Error('no route to host');
      },
      open: async () => {
        throw new Error('unused');
      },
    };
    const bus = new Bus();
    const dm = new DeviceManager({
      sources: () => list.map((s) => (isEntry(s) ? s : declared(s))),
      db,
      bus,
      settings: () => settingsDoc,
      enqueue: async () => 1,
      onDeviceRemoved: () => {},
      notify: (ev) => notified.push(ev),
      now: () => clock,
      log: () => {},
    });
    list = [bad];
    await dm.tick();
    list = [];
    await dm.tick();
    list = [bad];
    await dm.tick();
    expect(notified.filter((n) => n.name === 'system.error')).toHaveLength(2);
  });
});

function okSession(volumeId: string): SourceSession {
  return {
    volumeId,
    hasCameraFolders: async () => true,
    list: async function* () {},
    materialize: async () => '',
    close: async () => {},
  };
}
