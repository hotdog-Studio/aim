import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jobLog, migrateDb, openDb, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { AimEvent, JobStatus } from '@aim/core/events';
import { Bus } from './bus.ts';
import { JobQueue } from './jobs.ts';
import type { JobQueueDeps } from './jobs.ts';

// The queue's own warnings and errors about a job (R904, Task 169c): each one is a `job_log` row (the job page and its download read the
// table) as well as a bus frame. They were bus-only (SSE) before, so a reload lost them.

// One test makes the claim hold of a job's start throw, which `start` cannot reach any other way.
const claims = vi.hoisted(() => ({ failHold: false }));
vi.mock('./exporters/claims.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('./exporters/claims.ts')>();
  return {
    ...original,
    holdClaimsUntilJobEnds: (signal: AbortSignal) => {
      if (claims.failHold) throw new Error('claims table gone');
      original.holdClaimsUntilJobEnds(signal);
    },
  };
});

const NOW = new Date('2026-11-11T09:00:00.000Z');
const settle = () => new Promise<void>((r) => setImmediate(r));

function setup(over: Partial<JobQueueDeps> = {}) {
  const db: Db = openDb(':memory:');
  migrateDb(db);
  for (const id of ['v1', 'v2']) db.insert(volumes).values({ id }).run();
  const bus = new Bus();
  const events: AimEvent[] = [];
  bus.on((e) => events.push(e));
  const queue = new JobQueue({
    db,
    bus,
    maxConcurrent: () => 2,
    run: () => Promise.resolve('success' as JobStatus),
    onFinished: () => Promise.resolve(),
    now: () => NOW,
    ...over,
  });
  const rows = (id: number) => db.select().from(jobLog).where(eq(jobLog.job_id, id)).all();
  const frames = (id: number) => events.flatMap((e) => (e.type === 'log' && e.job_id === id ? [e.line] : []));
  return { db, bus, events, queue, rows, frames };
}

afterEach(() => {
  claims.failHold = false;
  vi.restoreAllMocks();
});

describe('the job queue writes its job-scoped lines to job_log', () => {
  it('a held hook that throws: one warn row, once, and the job stays queued', async () => {
    const t = setup({
      held: () => {
        throw new Error('settle probe down');
      },
    });
    const id = await t.queue.enqueue('v1', 'auto');
    await settle();
    t.queue.wake();
    await settle();
    expect(t.rows(id)).toEqual([
      expect.objectContaining({
        level: 'warn',
        ts: NOW.toISOString(),
        line: 'Cannot tell whether the job must wait (settle probe down); keeping it queued',
      }),
    ]);
    expect(t.frames(id)).toEqual(t.rows(id).map((r) => r.line));
  });

  it('a start that rejects: an error row "Job queue error"', async () => {
    claims.failHold = true;
    const t = setup();
    const id = await t.queue.enqueue('v1', 'auto');
    await settle();
    expect(t.rows(id).map((r) => [r.level, r.line])).toEqual([['error', 'Job queue error: claims table gone']]);
  });

  it('a maxConcurrent that throws: an error row on the head of the queue', async () => {
    const t = setup({
      maxConcurrent: () => {
        throw new Error('settings unreadable');
      },
    });
    await t.queue.enqueue('v1', 'auto');
    const second = await t.queue.enqueue('v2', 'auto');
    await settle();
    const all = [...t.rows(1), ...t.rows(second)].map((r) => [r.level, r.line]);
    expect(all).toContainEqual(['error', 'Cannot read the job limit (settings unreadable); running one job at a time']);
  });

  it('a run that rejects: an error row "Job ended by an error", and the job is failed', async () => {
    const t = setup({ run: () => Promise.reject(new Error('boom')) });
    const id = await t.queue.enqueue('v1', 'auto');
    await t.queue.drain();
    expect(t.rows(id).map((r) => [r.level, r.line])).toEqual([['error', 'Job ended by an error: boom']]);
  });

  it('a failure that cannot be recorded: both lines are rows', async () => {
    const t = setup({ run: () => Promise.reject(new Error('boom')) });
    const id = await t.queue.enqueue('v1', 'auto');
    vi.spyOn(t.db, 'update').mockImplementation(() => {
      throw new Error('disk full');
    });
    await t.queue.drain();
    expect(t.rows(id).map((r) => [r.level, r.line])).toEqual([
      ['error', 'Job ended by an error: disk full'],
      ['error', 'Could not record the failure: disk full'],
    ]);
  });

  it('a notify hook that throws: a warn row "Notification failed"', async () => {
    const t = setup({
      run: () => Promise.reject(new Error('boom')),
      notify: () => {
        throw new Error('queue full');
      },
    });
    const id = await t.queue.enqueue('v1', 'auto');
    await t.queue.drain();
    expect(t.rows(id).map((r) => [r.level, r.line])).toContainEqual(['warn', 'Notification failed: queue full']);
  });

  it('an onFinished that rejects: an error row "onFinished failed"', async () => {
    const t = setup({ onFinished: () => Promise.reject(new Error('after import down')) });
    const id = await t.queue.enqueue('v1', 'auto');
    await t.queue.drain();
    expect(t.rows(id).map((r) => [r.level, r.line])).toEqual([['error', 'onFinished failed: after import down']]);
  });

  it('an onFinished that rejects for a job that was removed: no row for a job that is gone, the line goes to the worker log', async () => {
    const lines: string[] = [];
    const t = setup({
      run: (job) => {
        job.removed = true;
        return Promise.resolve('success' as JobStatus);
      },
      onFinished: () => Promise.reject(new Error('after import down')),
      log: (line) => lines.push(line),
    });
    const id = await t.queue.enqueue('v1', 'auto');
    await t.queue.drain();
    expect(t.rows(id)).toEqual([]);
    expect(lines).toEqual([`Job ${id}, which found nothing and was removed: onFinished failed: after import down`]);
  });

  it('a line the table cannot take still reaches the bus and never throws into the queue', async () => {
    const t = setup({
      held: () => {
        throw new Error('settle probe down');
      },
    });
    const id = await t.queue.enqueue('v1', 'auto');
    vi.spyOn(t.db, 'insert').mockImplementation(() => {
      throw new Error('job_log locked');
    });
    await settle();
    expect(t.frames(id)).toEqual(['Cannot tell whether the job must wait (settle probe down); keeping it queued']);
  });
});
