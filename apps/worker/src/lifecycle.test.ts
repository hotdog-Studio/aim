import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { jobFiles, jobLog, jobs, migrateDb, notificationLog, notifications, openDb, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import {
  cleanWorkDirs,
  failUnfinished,
  installSignalHandlers,
  markInterruptedJobs,
  pruneJobLog,
  pruneNotifications,
  settleInterruptedDeliveries,
  shutdown,
  sweepPartFiles,
} from './lifecycle.ts';
import type { Stoppable } from './lifecycle.ts';

const NOW = new Date('2026-10-25T10:00:00.000Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

function memoryDb(): Db {
  const db = openDb(':memory:');
  migrateDb(db);
  db.insert(volumes).values({ id: 'v1' }).run();
  return db;
}

describe('markInterruptedJobs', () => {
  it('fails running and queued jobs and leaves finished ones alone', () => {
    const db = memoryDb();
    const add = (status: string) =>
      db.insert(jobs).values({ volume_id: 'v1', status }).returning({ id: jobs.id }).get().id;
    const running = add('running');
    const queued = add('queued');
    const done = add('done');
    expect(markInterruptedJobs(db, NOW).toSorted((a, b) => a - b)).toEqual([running, queued]);
    for (const id of [running, queued]) {
      const row = db.select().from(jobs).where(eq(jobs.id, id)).get()!;
      expect(row).toMatchObject({ status: 'failed', message: 'interrupted', finished_at: NOW.toISOString() });
    }
    expect(db.select().from(jobs).where(eq(jobs.id, done)).get()!.status).toBe('done');
    expect(markInterruptedJobs(db, NOW)).toEqual([]);
  });
});

describe('failUnfinished with ids (the forced shutdown path)', () => {
  it('fails and settles only the named running jobs: pending rows cancelled, counters from the rows (R40)', () => {
    const db = memoryDb();
    const running = () => db.insert(jobs).values({ volume_id: 'v1', status: 'running' }).returning({ id: jobs.id }).get().id;
    const named = running();
    const other = running();
    for (const jobId of [named, other]) {
      db.insert(jobFiles).values({ job_id: jobId, relpath: 'A.JPG', status: 'imported', size: 10, taken_at: '2026-10-23T14:30:01' }).run();
      db.insert(jobFiles).values({ job_id: jobId, relpath: 'B.JPG', status: 'pending', size: 20 }).run();
    }

    expect(failUnfinished(db, 'interrupted', NOW, [named])).toEqual([named]);

    const statusesOf = (jobId: number) =>
      db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all().map((f) => f.status);
    expect(statusesOf(named)).toEqual(['imported', 'cancelled']);
    expect(db.select().from(jobs).where(eq(jobs.id, named)).get()).toMatchObject({
      status: 'failed',
      message: 'interrupted',
      files_done: 1,
      bytes_done: 10,
      photos: 2,
      date_min: '2026-10-23T14:30:01',
      date_max: '2026-10-23T14:30:01',
    });
    expect(statusesOf(other)).toEqual(['imported', 'pending']);
    expect(db.select().from(jobs).where(eq(jobs.id, other)).get()).toMatchObject({ status: 'running', files_done: 0 });
    expect(failUnfinished(db, 'interrupted', NOW, [])).toEqual([]);
  });
});

describe('pruneJobLog', () => {
  it('drops log lines of jobs older than 90 days and keeps every jobs row', () => {
    const db = memoryDb();
    const add = (finished: string | null, started: string | null) =>
      db
        .insert(jobs)
        .values({ volume_id: 'v1', status: 'done', finished_at: finished, started_at: started })
        .returning({ id: jobs.id })
        .get().id;
    const old = add(daysAgo(91), daysAgo(91));
    const recent = add(daysAgo(89), daysAgo(90));
    const startedOnly = add(null, daysAgo(120));
    for (const id of [old, recent, startedOnly]) {
      db.insert(jobLog).values({ job_id: id, ts: daysAgo(1), level: 'info', line: `job ${id}` }).run();
    }
    expect(pruneJobLog(db, 90, NOW)).toBe(2);
    expect(db.select().from(jobLog).all().map((r) => r.job_id)).toEqual([recent]);
    expect(db.select().from(jobs).all()).toHaveLength(3);
  });
});

describe('pruneNotifications (R321)', () => {
  const entry = (ts: string) => ({ ts, event: 'job.finished', level: 'info', title: 'Card A imported', body: '' });
  const add = (db: Db, ts: string, read_at: string | null = null) =>
    db.insert(notifications).values({ ...entry(ts), read_at }).returning({ id: notifications.id }).get().id;
  const logFor = (db: Db, notificationId: number | null) =>
    db.insert(notificationLog).values({ ts: daysAgo(1), notifier_id: 'phone', event: 'job.finished', ok: 1, notification_id: notificationId }).run();
  const ids = (db: Db) => db.select({ id: notifications.id }).from(notifications).all().map((r) => r.id);

  it('keeps an 89-day entry and removes a 91-day one, read or not, with its log rows', () => {
    const db = memoryDb();
    const old = add(db, daysAgo(91));
    const oldRead = add(db, daysAgo(120), daysAgo(100));
    const recent = add(db, daysAgo(89));
    for (const id of [old, oldRead, recent]) logFor(db, id);
    logFor(db, null);

    expect(pruneNotifications(db, NOW)).toBe(2);
    expect(ids(db)).toEqual([recent]);
    expect(db.select().from(notificationLog).all().map((r) => r.notification_id)).toEqual([recent, null]);
    expect(pruneNotifications(db, NOW)).toBe(0);
  });

  it('keeps the newest 1,000: the 1,001st entry removes the oldest, unread or not, with its log rows', () => {
    const db = memoryDb();
    const first = add(db, daysAgo(1));
    logFor(db, first);
    db.insert(notifications)
      .values(Array.from({ length: 999 }, () => entry(daysAgo(1))))
      .run();
    expect(pruneNotifications(db, NOW)).toBe(0);
    expect(ids(db)).toHaveLength(1000);

    add(db, daysAgo(0));
    expect(pruneNotifications(db, NOW)).toBe(1);
    expect(ids(db)).toHaveLength(1000);
    expect(ids(db)[0]).toBe(first + 1);
    expect(db.select().from(notificationLog).all()).toEqual([]);
  });

  it('takes its limits as arguments, the age first and the count too', () => {
    const db = memoryDb();
    const [a, b, c, d] = [add(db, daysAgo(10)), add(db, daysAgo(3)), add(db, daysAgo(2)), add(db, daysAgo(1))];
    expect(pruneNotifications(db, NOW, 5, 100)).toBe(1);
    expect(ids(db)).toEqual([b, c, d]);
    expect(pruneNotifications(db, NOW, 5, 2)).toBe(1);
    expect(ids(db)).toEqual([c, d]);
    expect(a).toBeLessThan(b);
  });

  it('removes entries and log rows together or not at all', () => {
    const db = memoryDb();
    const old = add(db, daysAgo(91));
    logFor(db, old);
    db.sqlite.exec("create trigger no_delete before delete on notifications begin select raise(abort, 'locked'); end");
    expect(() => pruneNotifications(db, NOW)).toThrow(/locked/);
    expect(db.select().from(notificationLog).all()).toHaveLength(1);
  });
});

describe('settleInterruptedDeliveries (R329)', () => {
  it('fails the deliveries still sending after a restart, and only those', () => {
    const db = memoryDb();
    const log = (notifier_id: string, ok: number | null, notification_id: number | null) =>
      db.insert(notificationLog).values({ ts: daysAgo(1), notifier_id, event: 'job.finished', ok, error: null, notification_id }).run();
    log('sending', null, 1);
    log('sent', 1, 1);
    log('failed', 0, 1);
    log('unkept', null, null);

    expect(settleInterruptedDeliveries(db, NOW)).toBe(1);
    expect(db.select().from(notificationLog).all().map((r) => [r.notifier_id, r.ok, r.error, r.ts])).toEqual([
      ['sending', 0, 'Interrupted by a restart', NOW.toISOString()],
      ['sent', 1, null, daysAgo(1)],
      ['failed', 0, null, daysAgo(1)],
      ['unkept', null, null, daysAgo(1)],
    ]);
    expect(settleInterruptedDeliveries(db, NOW)).toBe(0);
  });
});

describe('cleanWorkDirs', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'aim-life-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('removes every job work dir', async () => {
    await mkdir(path.join(dir, 'work', '7'), { recursive: true });
    await writeFile(path.join(dir, 'work', '7', 'a.tmp'), 'x');
    await mkdir(path.join(dir, 'work', '8'), { recursive: true });
    await cleanWorkDirs(dir);
    expect(await readdir(path.join(dir, 'work'))).toEqual([]);
  });

  it('is fine without a work dir', async () => {
    await expect(cleanWorkDirs(dir)).resolves.toBeUndefined();
  });
});

describe('sweepPartFiles (R131)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'aim-sweep-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("removes the folder exporter's own .part files under each root, one log line each, and nothing else", async () => {
    const root = path.join(dir, 'nas');
    const dated = path.join(root, '2026', '2026-10-23');
    await mkdir(dated, { recursive: true });
    const stale = [path.join(dated, '.DSC00001.JPG.0123456789ab.part'), path.join(root, '.x.abcdef012345.part')];
    const kept = [
      path.join(dated, 'DSC00001.JPG'),
      path.join(dated, '.DSC00001.JPG.part'),
      path.join(dated, '.DSC00001.JPG.01234567.part'),
      path.join(dated, '.DSC00001.JPG.0123456789xy.part'),
      path.join(dated, 'DSC00001.JPG.0123456789ab.part'),
      path.join(root, 'notes.part'),
    ];
    await Promise.all([...stale, ...kept].map((file) => writeFile(file, 'x')));
    const lines: string[] = [];

    const removed = await sweepPartFiles([root, path.join(dir, 'missing')], (line) => lines.push(line));

    expect(removed).toBe(2);
    const left = await readdir(root, { recursive: true });
    expect(left.map((f) => path.join(root, f)).filter((f) => !f.endsWith('2026') && !f.endsWith('2026-10-23')).sort()).toEqual(kept.sort());
    expect(lines.sort()).toEqual(stale.map((file) => `Removed a stale partial copy: ${file}`).sort());
  });

  it('logs a root it cannot walk and goes on with the others', async () => {
    const notADir = path.join(dir, 'file');
    await writeFile(notADir, 'x');
    const root = path.join(dir, 'nas');
    await mkdir(root);
    await writeFile(path.join(root, '.a.JPG.0123456789ab.part'), 'x');
    const lines: string[] = [];

    expect(await sweepPartFiles([notADir, root], (line) => lines.push(line))).toBe(1);
    expect(lines).toContainEqual(expect.stringMatching(/^Could not sweep .+file for stale partial copies: /));
    expect(await readdir(root)).toEqual([]);
  });
});

function stub(over: Partial<Stoppable> = {}) {
  const calls: string[] = [];
  const target: Stoppable = {
    stopAccepting: () => calls.push('stopAccepting'),
    runningJobs: () => 1,
    waitForFileBoundary: () => Promise.resolve(true),
    drainNotifications: (ms) => {
      calls.push(`drainNotifications:${ms}`);
      return Promise.resolve(true);
    },
    failRunning: (m) => {
      calls.push(`failRunning:${m}`);
      return Promise.resolve();
    },
    close: () => {
      calls.push('close');
      return Promise.resolve();
    },
    ...over,
  };
  return { calls, target };
}

describe('shutdown and signal handlers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function install(target: Stoppable, graceMs: number) {
    const exit = vi.fn<(code: number) => void>();
    const handlers = new Map<string, (reason?: unknown) => void>();
    const errors: string[] = [];
    const uninstall = installSignalHandlers(target, graceMs, ['SIGTERM', 'SIGINT'], {
      exit,
      log: () => {},
      error: (line) => errors.push(line),
      on: (s, fn) => handlers.set(s, fn),
      off: (s) => handlers.delete(s),
    });
    return { exit, handlers, errors, uninstall };
  }

  it('closes without failing the jobs when they end inside the grace period', async () => {
    const { calls, target } = stub({
      waitForFileBoundary: () => new Promise((resolve) => setTimeout(() => resolve(true), 2000)),
    });
    const { exit, handlers } = install(target, 30_000);
    handlers.get('SIGTERM')!();
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toEqual(['stopAccepting', 'drainNotifications:5000', 'close']);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('fails the running jobs once the grace period passes', async () => {
    // A wait that never settles: shutdown's own grace bound must still fire.
    const { calls, target } = stub({ waitForFileBoundary: () => new Promise<boolean>(() => {}) });
    const { exit, handlers } = install(target, 30_000);
    handlers.get('SIGINT')!();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(calls).toEqual(['stopAccepting']);
    await vi.advanceTimersByTimeAsync(1);
    // The grace is spent, yet the job.problem failRunning raised gets 5 s of its own (R223).
    expect(calls).toEqual(['stopAccepting', 'failRunning:interrupted', 'drainNotifications:5000', 'close']);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('skips the wait when nothing is running', async () => {
    const { calls, target } = stub({ runningJobs: () => 0 });
    await shutdown(target, 30_000);
    expect(calls).toEqual(['stopAccepting', 'drainNotifications:5000', 'close']);
  });

  it('gives notifications min(5 s, the grace left) between the job wait and close (R116)', async () => {
    const { calls, target } = stub({
      waitForFileBoundary: () => new Promise((resolve) => setTimeout(() => resolve(true), 1000)),
    });
    const done = shutdown(target, 3000);
    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(calls).toEqual(['stopAccepting', 'drainNotifications:2000', 'close']);
  });

  it('holds a drain that never settles to its bound, then closes (R116)', async () => {
    const { calls, target } = stub({
      runningJobs: () => 0,
      drainNotifications: (ms) => {
        calls.push(`drainNotifications:${ms}`);
        return new Promise<boolean>(() => {});
      },
    });
    const done = shutdown(target, 30_000);
    await vi.advanceTimersByTimeAsync(4999);
    expect(calls).toEqual(['stopAccepting', 'drainNotifications:5000']);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(calls).toEqual(['stopAccepting', 'drainNotifications:5000', 'close']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('after a forced fail, holds a drain that never settles to 5 s of its own, then closes (R223)', async () => {
    const { calls, target } = stub({
      waitForFileBoundary: () => new Promise<boolean>(() => {}),
      drainNotifications: (ms) => {
        calls.push(`drainNotifications:${ms}`);
        return new Promise<boolean>(() => {});
      },
    });
    const done = shutdown(target, 1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toEqual(['stopAccepting', 'failRunning:interrupted', 'drainNotifications:5000']);
    await vi.advanceTimersByTimeAsync(4999);
    expect(calls).not.toContain('close');
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(calls).toEqual(['stopAccepting', 'failRunning:interrupted', 'drainNotifications:5000', 'close']);
  });

  it('runs once for a second signal and exits 1 when shutdown throws', async () => {
    const { calls, target } = stub({ close: () => Promise.reject(new Error('db busy')) });
    const { exit, handlers } = install(target, 1000);
    handlers.get('SIGTERM')!();
    handlers.get('SIGINT')!();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(['stopAccepting', 'drainNotifications:1000']);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('uninstalls its handlers, the crash ones included', () => {
    const { target } = stub();
    const { handlers, uninstall } = install(target, 1000);
    expect([...handlers.keys()]).toEqual(['SIGTERM', 'SIGINT', 'unhandledRejection', 'uncaughtException']);
    uninstall();
    expect(handlers.size).toBe(0);
  });
});

describe('the crash policy (R161)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function install(target: Stoppable) {
    const exit = vi.fn<(code: number) => void>();
    const handlers = new Map<string, (reason?: unknown) => void>();
    const errors: string[] = [];
    const lines: string[] = [];
    installSignalHandlers(target, 30_000, ['SIGTERM'], {
      exit,
      log: (line) => lines.push(line),
      error: (line) => errors.push(line),
      on: (s, fn) => handlers.set(s, fn),
      off: (s) => handlers.delete(s),
    });
    const fire = (event: string, reason?: unknown) => handlers.get(event)!(reason);
    return { exit, fire, errors, lines };
  }

  it.each([
    ['unhandledRejection', 'Unhandled rejection'],
    ['uncaughtException', 'Uncaught exception'],
  ])('%s: logs the reason at error level, shuts down with a 5 s grace, then exits 1', async (event, what) => {
    // Jobs that never reach a file boundary: the 5 s grace, not the signal's 30 s, must end the wait.
    const { calls, target } = stub({ waitForFileBoundary: () => new Promise<boolean>(() => {}) });
    const { exit, fire, errors, lines } = install(target);

    fire(event, new Error('db handle gone'));
    // The stack comes with it.
    expect(errors).toEqual([expect.stringMatching(new RegExp(`^${what}; shutting down, then exiting 1: Error: db handle gone\\n\\s+at `))]);
    expect(lines).toEqual([]);
    await vi.advanceTimersByTimeAsync(4999);
    expect(calls).toEqual(['stopAccepting']);
    expect(exit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual(['stopAccepting', 'failRunning:interrupted', 'drainNotifications:5000', 'close']);
    expect(exit.mock.calls).toEqual([[1]]);
  });

  it('logs a reason that is not an Error as written', async () => {
    const { target } = stub({ runningJobs: () => 0 });
    const { exit, fire, errors } = install(target);
    fire('unhandledRejection', { code: 'EIO' });
    await vi.advanceTimersByTimeAsync(0);
    expect(errors).toEqual(["Unhandled rejection; shutting down, then exiting 1: { code: 'EIO' }"]);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('a second failure during that shutdown exits 1 at once', async () => {
    const { calls, target } = stub({ runningJobs: () => 0, close: () => new Promise<void>(() => {}) });
    const { exit, fire, errors } = install(target);
    fire('unhandledRejection', new Error('first'));
    await vi.advanceTimersByTimeAsync(0);
    // In close(), which never ends.
    expect(calls).toEqual(['stopAccepting', 'drainNotifications:5000']);
    expect(exit).not.toHaveBeenCalled();

    fire('uncaughtException', new Error('second'));
    expect(exit.mock.calls).toEqual([[1]]);
    expect(errors).toHaveLength(2);
    expect(errors[1]).toMatch(/^Uncaught exception during shutdown; exiting 1 now: Error: second\n/);
  });

  it('a failure during a signal shutdown exits 1 at once; a signal during a crash shutdown is ignored', async () => {
    const hanging = stub({ runningJobs: () => 0, close: () => new Promise<void>(() => {}) });
    const signalled = install(hanging.target);
    signalled.fire('SIGTERM');
    signalled.fire('unhandledRejection', new Error('late'));
    expect(signalled.exit.mock.calls).toEqual([[1]]);
    expect(signalled.errors).toEqual([expect.stringMatching(/^Unhandled rejection during shutdown; exiting 1 now: Error: late/)]);

    const crashed = install(stub({ runningJobs: () => 0 }).target);
    crashed.fire('uncaughtException', new Error('boom'));
    crashed.fire('SIGTERM');
    expect(crashed.lines).toEqual(['SIGTERM received during shutdown; ignored']);
    await vi.advanceTimersByTimeAsync(0);
    expect(crashed.exit.mock.calls).toEqual([[1]]);
  });

  it('exits 1 when the shutdown throws, and when it hangs past 15 s', async () => {
    const failing = install(stub({ runningJobs: () => 0, close: () => Promise.reject(new Error('db busy')) }).target);
    failing.fire('unhandledRejection', new Error('boom'));
    await vi.advanceTimersByTimeAsync(0);
    expect(failing.errors.at(-1)).toBe('shutdown failed: db busy');
    expect(failing.exit.mock.calls).toEqual([[1]]);

    const hung = install(stub({ runningJobs: () => 0, close: () => new Promise<void>(() => {}) }).target);
    hung.fire('unhandledRejection', new Error('boom'));
    await vi.advanceTimersByTimeAsync(14_999);
    expect(hung.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(hung.exit.mock.calls).toEqual([[1]]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
