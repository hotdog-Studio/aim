import { eq } from 'drizzle-orm';
import { exportResults, jobFiles, jobs, migrateDb, openDb, settings, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { ConflictError } from './errors.ts';
import { planRetry, requestRetry, retriedAs } from './retry.ts';

/** D7, C1-09, R823: a Retry of a job that already has a retry is refused, naming the latest retry of its chain, whatever its outcome. */

/** The instances the stored settings enable, in this order (a retry's owed instances are the enabled ones, R838). */
const INSTANCES = ['nas', 'backup', 'cloud'];

/** Stores settings in which exactly `enabled` of the instances are enabled. */
function enable(db: Db, enabled: string[]): void {
  const exporters = INSTANCES.map((id, order) => ({ id, type: 'stub', name: id, order, enabled: enabled.includes(id), config: {} }));
  db.delete(settings).run();
  db.insert(settings).values({ key: 'app', value: JSON.stringify({ version: 1, exporters }) }).run();
}

function memoryDb(): Db {
  const db = openDb(':memory:');
  migrateDb(db);
  db.insert(volumes).values({ id: 'v1' }).run();
  enable(db, INSTANCES);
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

  it('retries a cancelled latest retry that still has a failed or partial row', async () => {
    const db = memoryDb();
    const first = job(db, 'partial');
    const second = job(db, 'cancelled', { retryOf: first });
    await expect(requestRetry(deps(db), first)).rejects.toThrow(`Retried as #${second}`);
    await expect(requestRetry(deps(db), second)).resolves.toBe(99);
  });

  it('answers 409 for the older job when the latest retry was cancelled, and for the latest with nothing retryable it says so (R823)', async () => {
    const db = memoryDb();
    const first = job(db, 'partial');
    const second = job(db, 'cancelled', { retryOf: first, retryable: false });
    await expect(requestRetry(deps(db), first)).rejects.toThrow(`Retried as #${second}`);
    await expect(requestRetry(deps(db), second)).rejects.toThrow('Nothing to retry');
  });
});

describe('the files a cut retry never reached (R838)', () => {
  /**
   * Job 1 landed three files at nas and failed them at backup; its retry (retry_of 1, ending `status`) landed A at backup and was cut
   * off, leaving B and C `cancelled`. Returns both ids.
   */
  function cutRetry(db: Db, status = 'cancelled'): { original: number; retry: number } {
    const original = db.insert(jobs).values({ volume_id: 'v1', status: 'partial' }).returning({ id: jobs.id }).get().id;
    const retry = db.insert(jobs).values({ volume_id: 'v1', status, retry_of: original }).returning({ id: jobs.id }).get().id;
    for (const [name, outcome] of [['A.JPG', 'imported'], ['B.JPG', 'cancelled'], ['C.JPG', 'cancelled']] as const) {
      const key = { relpath: name, size: 5, mtime: 7 };
      const first = db.insert(jobFiles).values({ job_id: original, ...key, status: 'partial' }).returning({ id: jobFiles.id }).get().id;
      db.insert(exportResults).values([
        { job_id: original, file_rowid: first, exporter_id: 'nas', status: 'done' },
        { job_id: original, file_rowid: first, exporter_id: 'backup', status: 'failed', error: 'disk full' },
      ]).run();
      const again = db.insert(jobFiles).values({ job_id: retry, ...key, status: outcome }).returning({ id: jobFiles.id }).get().id;
      if (outcome === 'imported') db.insert(exportResults).values({ job_id: retry, file_rowid: again, exporter_id: 'backup', status: 'done' }).run();
    }
    return { original, retry };
  }

  it('plans them as the cut retry planned them: only the files it did not reach, for the instances that failed them in the chain', () => {
    const db = memoryDb();
    const { retry } = cutRetry(db);
    const plan = planRetry(db, retry);
    expect(plan.files.map((f) => [f.relpath, f.instances, f.landed])).toEqual([
      ['B.JPG', ['backup'], ['nas']],
      ['C.JPG', ['backup'], ['nas']],
    ]);
  });

  /**
   * One file, nas landed at job 1, backup and cloud failed it. Its retry (retry_of 1, cancelled) then did `outcomes` for it at the two
   * instances it ran before the cut; the file is left `cancelled`. Returns the retry's id.
   */
  function halfDone(db: Db, outcomes: Record<string, 'done' | 'failed'>): { original: number; retry: number } {
    const original = db.insert(jobs).values({ volume_id: 'v1', status: 'partial' }).returning({ id: jobs.id }).get().id;
    const retry = db.insert(jobs).values({ volume_id: 'v1', status: 'cancelled', retry_of: original }).returning({ id: jobs.id }).get().id;
    const key = { relpath: 'A.JPG', size: 5, mtime: 7 };
    const first = db.insert(jobFiles).values({ job_id: original, ...key, status: 'partial' }).returning({ id: jobFiles.id }).get().id;
    db.insert(exportResults).values([
      { job_id: original, file_rowid: first, exporter_id: 'nas', status: 'done' },
      { job_id: original, file_rowid: first, exporter_id: 'backup', status: 'failed', error: 'disk full' },
      { job_id: original, file_rowid: first, exporter_id: 'cloud', status: 'failed', error: 'offline' },
    ]).run();
    const again = db.insert(jobFiles).values({ job_id: retry, ...key, status: 'cancelled' }).returning({ id: jobFiles.id }).get().id;
    for (const [exporter, status] of Object.entries(outcomes)) {
      db.insert(exportResults).values({ job_id: retry, file_rowid: again, exporter_id: exporter, status, error: status === 'failed' ? 'again' : null }).run();
    }
    return { original, retry };
  }

  it('plans a cut row for the instance that failed it in the retry AND the one that was cut off (A failed, B unreached)', async () => {
    const db = memoryDb();
    const { original, retry } = halfDone(db, { backup: 'failed' });
    expect(planRetry(db, retry).files.map((f) => [f.relpath, f.instances])).toEqual([['A.JPG', ['backup', 'cloud']]]);
    await expect(requestRetry(deps(db), retry)).resolves.toBe(99);
    await expect(requestRetry(deps(db), original)).rejects.toThrow(`Retried as #${retry}`);
  });

  it('plans a cut row only for the instance that was cut off when the other already landed it (A landed, B unreached)', async () => {
    const db = memoryDb();
    const { original, retry } = halfDone(db, { backup: 'done' });
    expect(planRetry(db, retry).files.map((f) => [f.relpath, f.instances])).toEqual([['A.JPG', ['cloud']]]);
    await expect(requestRetry(deps(db), retry)).resolves.toBe(99);
    await expect(requestRetry(deps(db), original)).rejects.toThrow(`Retried as #${retry}`);
  });

  it('plans only the instance whose derived outputs were cut: one that did all of them is not run again (a row with two outputs)', () => {
    const db = memoryDb();
    const { retry } = halfDone(db, {});
    const row = db.select().from(jobFiles).where(eq(jobFiles.job_id, retry)).get()!;
    // backup did the original and its proxy; cloud did the original and was cut before the proxy.
    db.insert(exportResults).values([
      { job_id: retry, file_rowid: row.id, exporter_id: 'backup', status: 'done', variant: '' },
      { job_id: retry, file_rowid: row.id, exporter_id: 'backup', status: 'done', variant: 'proxy' },
      { job_id: retry, file_rowid: row.id, exporter_id: 'cloud', status: 'done', variant: '' },
    ]).run();
    expect(planRetry(db, retry).files.map((f) => [f.relpath, f.instances])).toEqual([['A.JPG', ['cloud']]]);
  });

  it('owes nothing when the only instance left to run was disabled since the cut: the row is not retryable, and the chain offers no Retry', async () => {
    const db = memoryDb();
    const { original, retry } = halfDone(db, { backup: 'done' });
    // The cut retry planned backup and cloud; backup landed the file, cloud was never reached, and cloud is now disabled.
    enable(db, ['nas', 'backup']);
    expect(planRetry(db, retry).files).toEqual([]);
    await expect(requestRetry(deps(db), retry)).rejects.toThrow('Nothing to retry');
    await expect(requestRetry(deps(db), original)).rejects.toThrow(`Retried as #${retry}`);
  });

  /**
   * O10, N4: job 1 failed the merge's first file H at backup (nas landed it) and settled its member M `skipped` / `merged` on H. Its
   * retry planned both for backup (each with a row of its own) and was cut with `head` results for H, both rows left `cancelled`.
   */
  function cutMerge(db: Db, head: Array<{ exporter_id: string; status: string }>): { original: number; retry: number } {
    const original = db.insert(jobs).values({ volume_id: 'v1', status: 'partial' }).returning({ id: jobs.id }).get().id;
    const h = db.insert(jobFiles).values({ job_id: original, relpath: 'H.JPG', size: 5, mtime: 7, status: 'partial' }).returning({ id: jobFiles.id }).get().id;
    db.insert(exportResults).values([
      { job_id: original, file_rowid: h, exporter_id: 'nas', status: 'done' },
      { job_id: original, file_rowid: h, exporter_id: 'backup', status: 'failed', error: 'disk full' },
    ]).run();
    db.insert(jobFiles).values({ job_id: original, relpath: 'M.JPG', size: 5, mtime: 7, status: 'skipped', reason: 'merged', merged_head: 'H.JPG' }).run();
    const retry = db.insert(jobs).values({ volume_id: 'v1', status: 'cancelled', retry_of: original }).returning({ id: jobs.id }).get().id;
    const again = db.insert(jobFiles).values({ job_id: retry, relpath: 'H.JPG', size: 5, mtime: 7, status: 'cancelled' }).returning({ id: jobFiles.id }).get().id;
    for (const result of head) db.insert(exportResults).values({ job_id: retry, file_rowid: again, ...result }).run(); // NOSONAR S9382 fixture rows, inserted in order
    db.insert(jobFiles).values({ job_id: retry, relpath: 'M.JPG', size: 5, mtime: 7, status: 'cancelled' }).run();
    return { original, retry };
  }

  it("plans a merged member's cut row with its first file, for the instances the cut retry planned the first file for (O10, N4)", async () => {
    const db = memoryDb();
    const { original, retry } = cutMerge(db, []);
    expect(planRetry(db, retry).files.map((f) => [f.relpath, f.instances, f.members, f.memberOf])).toEqual([
      ['H.JPG', ['backup'], 1, undefined],
      ['M.JPG', ['backup'], undefined, 'H.JPG'],
    ]);
    await expect(requestRetry(deps(db), retry)).resolves.toBe(99);
    await expect(requestRetry(deps(db), original)).rejects.toThrow(`Retried as #${retry}`);
  });

  it('plans the member alone when the cut retry landed its first file: the chain still offers Retry for it', async () => {
    const db = memoryDb();
    const { retry } = cutMerge(db, [{ exporter_id: 'backup', status: 'done' }]);
    expect(planRetry(db, retry).files.map((f) => [f.relpath, f.instances, f.memberOf])).toEqual([['M.JPG', ['backup'], 'H.JPG']]);
    await expect(requestRetry(deps(db), retry)).resolves.toBe(99);
  });

  it("keeps a member that has a row of its own in the chain to its own instances when a later retry is cut (O10)", () => {
    const db = memoryDb();
    // Job 1 failed H at backup and merged M on it; its retry failed H at backup again and M, exported as its own original, at cloud.
    const { retry: first } = cutMerge(db, []);
    db.update(jobs).set({ status: 'partial' }).where(eq(jobs.id, first)).run();
    db.update(jobFiles).set({ status: 'partial' }).where(eq(jobFiles.job_id, first)).run();
    const [h, m] = db.select({ id: jobFiles.id }).from(jobFiles).where(eq(jobFiles.job_id, first)).orderBy(jobFiles.id).all();
    db.insert(exportResults).values([
      { job_id: first, file_rowid: h!.id, exporter_id: 'backup', status: 'failed', error: 'disk full' },
      { job_id: first, file_rowid: m!.id, exporter_id: 'cloud', status: 'failed', error: 'offline' },
    ]).run();
    expect(planRetry(db, first).files.map((f) => [f.relpath, f.instances, f.memberOf])).toEqual([
      ['H.JPG', ['backup'], undefined],
      ['M.JPG', ['cloud'], 'H.JPG'],
    ]);
    // The second retry was cut before either file: each still owes what the first retry planned for it.
    const second = db.insert(jobs).values({ volume_id: 'v1', status: 'cancelled', retry_of: first }).returning({ id: jobs.id }).get().id;
    db.insert(jobFiles).values([
      { job_id: second, relpath: 'H.JPG', size: 5, mtime: 7, status: 'cancelled' },
      { job_id: second, relpath: 'M.JPG', size: 5, mtime: 7, status: 'cancelled' },
    ]).run();
    expect(planRetry(db, second).files.map((f) => [f.relpath, f.instances, f.memberOf])).toEqual([
      ['H.JPG', ['backup'], undefined],
      ['M.JPG', ['cloud'], 'H.JPG'],
    ]);
  });

  it("plans both of two mirrored rows (a camera's two slots holding one file) for what either was planned for, as the web counts them", () => {
    const db = memoryDb();
    const original = db.insert(jobs).values({ volume_id: 'v1', status: 'partial' }).returning({ id: jobs.id }).get().id;
    for (const instance of ['backup', 'cloud']) {
      const slot = db.insert(jobFiles).values({ job_id: original, relpath: 'A.JPG', size: 5, mtime: 7, status: 'partial' }).returning({ id: jobFiles.id }).get().id;
      db.insert(exportResults).values({ job_id: original, file_rowid: slot, exporter_id: instance, status: 'failed', error: 'x' }).run();
    }
    // The original's plan: one row per slot, each for the instance that failed it.
    expect(planRetry(db, original).files.map((f) => f.instances)).toEqual([['backup'], ['cloud']]);
    const retry = db.insert(jobs).values({ volume_id: 'v1', status: 'cancelled', retry_of: original }).returning({ id: jobs.id }).get().id;
    db.insert(jobFiles).values([
      { job_id: retry, relpath: 'A.JPG', size: 5, mtime: 7, status: 'cancelled' },
      { job_id: retry, relpath: 'A.JPG', size: 5, mtime: 7, status: 'cancelled' },
    ]).run();
    // One key, so neither cut row can be told from the other: both owe both, and none is dropped.
    expect(planRetry(db, retry).files.map((f) => [f.relpath, f.instances])).toEqual([
      ['A.JPG', ['backup', 'cloud']],
      ['A.JPG', ['backup', 'cloud']],
    ]);
  });

  it("does not plan a mirrored row for an instance its twin landed in the cut retry: the same bytes are there", () => {
    const db = memoryDb();
    const original = db.insert(jobs).values({ volume_id: 'v1', status: 'partial' }).returning({ id: jobs.id }).get().id;
    for (const instance of ['backup', 'cloud']) {
      const slot = db.insert(jobFiles).values({ job_id: original, relpath: 'A.JPG', size: 5, mtime: 7, status: 'partial' }).returning({ id: jobFiles.id }).get().id;
      db.insert(exportResults).values({ job_id: original, file_rowid: slot, exporter_id: instance, status: 'failed', error: 'x' }).run();
    }
    const retry = db.insert(jobs).values({ volume_id: 'v1', status: 'cancelled', retry_of: original }).returning({ id: jobs.id }).get().id;
    const [first] = db.insert(jobFiles).values([
      { job_id: retry, relpath: 'A.JPG', size: 5, mtime: 7, status: 'cancelled' },
      { job_id: retry, relpath: 'A.JPG', size: 5, mtime: 7, status: 'cancelled' },
    ]).returning({ id: jobFiles.id }).all();
    db.insert(exportResults).values({ job_id: retry, file_rowid: first!.id, exporter_id: 'backup', status: 'done' }).run();
    expect(planRetry(db, retry).files.map((f) => [f.relpath, f.instances])).toEqual([
      ['A.JPG', ['cloud']],
      ['A.JPG', ['cloud']],
    ]);
  });

  it('plans a row the cut reached no instance of for everything its retry planned, nothing having landed it', () => {
    const db = memoryDb();
    const { retry } = halfDone(db, {});
    expect(planRetry(db, retry).files.map((f) => [f.relpath, f.instances])).toEqual([['A.JPG', ['backup', 'cloud']]]);
  });

  it('offers Retry on the cut retry, and its older job still answers "Retried as #N"', async () => {
    const db = memoryDb();
    const { original, retry } = cutRetry(db);
    expect(retriedAs(db, original)).toBe(retry);
    await expect(requestRetry(deps(db), original)).rejects.toThrow(`Retried as #${retry}`);
    await expect(requestRetry(deps(db), retry)).resolves.toBe(99);
  });

  it("leaves a job that is not a retry as it was: its cancelled rows are not retryable (a plain Import lists them again)", async () => {
    const db = memoryDb();
    const id = db.insert(jobs).values({ volume_id: 'v1', status: 'cancelled' }).returning({ id: jobs.id }).get().id;
    db.insert(jobFiles).values({ job_id: id, relpath: 'A.JPG', size: 5, mtime: 7, status: 'cancelled' }).run();
    expect(planRetry(db, id).files).toEqual([]);
    await expect(requestRetry(deps(db), id)).rejects.toThrow('Nothing to retry');
  });
});
