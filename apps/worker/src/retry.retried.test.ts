import { eq } from 'drizzle-orm';
import { jobFiles, jobs, migrateDb, openDb, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { ConflictError } from './errors.ts';
import { requestRetry, retriedAs } from './retry.ts';

/** D7, C1-09, R823: a Retry of a job that already has a retry is refused, naming the latest retry of its chain, whatever its outcome. */

function memoryDb(): Db {
  const db = openDb(':memory:');
  migrateDb(db);
  db.insert(volumes).values({ id: 'v1' }).run();
  return db;
}

/** A job of card v1; `retryable` gives it one failed file with no reason, which a retry would take. */
function job(db: Db, status: string, over: { retryOf?: number; retryable?: boolean } = {}): number {
  const id = db.insert(jobs).values({ volume_id: 'v1', status, retry_of: over.retryOf }).returning({ id: jobs.id }).get().id;
  db.insert(jobFiles).values({ job_id: id, relpath: 'A.JPG', status: over.retryable === false ? 'imported' : 'failed', size: 1, mtime: 1 }).run();
  return id;
}

/** The deps `requestRetry` needs, for a card that is connected; `enqueued` collects what it queues. */
function deps(db: Db, enqueued: unknown[][] = []): Parameters<typeof requestRetry>[0] {
  return {
    db,
    devices: { get: () => ({}), jobStarted: () => {} },
    queue: {
      enqueue: async (...args: unknown[]) => {
        enqueued.push(args);
        return 99;
      },
    },
  } as unknown as Parameters<typeof requestRetry>[0];
}

describe('retriedAs', () => {
  it('is undefined for a job nobody retried', () => {
    const db = memoryDb();
    expect(retriedAs(db, job(db, 'partial'))).toBeUndefined();
  });

  it('names the latest retry of the chain, from any job in it', () => {
    const db = memoryDb();
    const first = job(db, 'partial');
    const second = job(db, 'partial', { retryOf: first });
    const third = job(db, 'success', { retryOf: second, retryable: false });
    expect(retriedAs(db, first)).toBe(third);
    expect(retriedAs(db, second)).toBe(third);
    expect(retriedAs(db, third)).toBeUndefined();
  });

  it('counts a retry whatever its outcome: queued, running, success, partial, cancelled, or failed with nothing left to retry (R823)', () => {
    for (const status of ['queued', 'running', 'success', 'partial', 'cancelled', 'failed']) {
      const db = memoryDb();
      const first = job(db, 'partial');
      const retry = job(db, status, { retryOf: first, retryable: false });
      expect(retriedAs(db, first), status).toBe(retry);
    }
  });

  it('names the latest retry when the latest was cancelled: every older job of the chain points at it', () => {
    const db = memoryDb();
    const first = job(db, 'partial');
    const second = job(db, 'partial', { retryOf: first });
    const third = job(db, 'cancelled', { retryOf: second, retryable: false });
    expect(retriedAs(db, first)).toBe(third);
    expect(retriedAs(db, second)).toBe(third);
    expect(retriedAs(db, third)).toBeUndefined();
  });

  it('counts a failed retry that can itself be retried: it is the one to retry', () => {
    const db = memoryDb();
    const first = job(db, 'partial');
    const failed = job(db, 'failed', { retryOf: first });
    expect(retriedAs(db, first)).toBe(failed);
  });

  it('is not led astray by a retry chain that loops back on itself', () => {
    const db = memoryDb();
    const a = job(db, 'partial');
    const b = job(db, 'partial', { retryOf: a });
    db.update(jobs).set({ retry_of: b }).where(eq(jobs.id, a)).run();
    expect([a, b]).toContain(retriedAs(db, a));
  });
});

describe('requestRetry of a job that was retried (D7)', () => {
  it('answers 409 naming the latest retry, and queues nothing', async () => {
    const db = memoryDb();
    const enqueued: unknown[][] = [];
    const first = job(db, 'partial');
    const second = job(db, 'partial', { retryOf: first });
    const rejection = await requestRetry(deps(db, enqueued), first).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(rejection).toBeInstanceOf(ConflictError);
    expect((rejection as ConflictError).message).toBe(`Retried as #${second}`);
    expect(enqueued).toEqual([]);
  });

  it('retries the latest of the chain as before', async () => {
    const db = memoryDb();
    const enqueued: unknown[][] = [];
    const first = job(db, 'partial');
    const second = job(db, 'partial', { retryOf: first });
    await expect(requestRetry(deps(db, enqueued), second)).resolves.toBe(99);
    expect(enqueued).toEqual([['v1', 'manual', { retryOf: second }]]);
  });

  it('answers 409 for the older job when the latest retry was cancelled, and for the latest with nothing retryable it says so (R823)', async () => {
    const db = memoryDb();
    const first = job(db, 'partial');
    const second = job(db, 'cancelled', { retryOf: first, retryable: false });
    await expect(requestRetry(deps(db), first)).rejects.toThrow(`Retried as #${second}`);
    await expect(requestRetry(deps(db), second)).rejects.toThrow('Nothing to retry');
  });
});
