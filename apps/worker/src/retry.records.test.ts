import { eq } from 'drizzle-orm';
import { exportResults, importedFileExporters, jobFiles, jobs, migrateDb, openDb } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { ExporterInstance } from '@aim/core/settings';
import { failRead } from './importer.ts';
import { withLanding, keepersOf } from './importer/landing.ts';
import type { JobState, MountedCard, PendingFile } from './importer/state.ts';
import { builtinRegistry } from './plugins/load.ts';
import { planRetry } from './retry.ts';

/**
 * What the per-instance records mean to a Retry (R232, R833) and a camera download error on a file no instance runs for (R832): unit
 * cases over a real migrated database; the worker-level cases are in `importer.download-retry.test.ts` and `retry.test.ts`.
 */

const VOLUME = 'cam-x';
const FILE = { relpath: 'DCIM/A.JPG', size: 10, mtime: 100 };

let db: Db;

beforeEach(() => {
  db = openDb(':memory:');
  migrateDb(db);
  db.insert(jobs).values({ id: 1, volume_id: VOLUME, status: 'success' }).run();
  db.insert(jobs).values({ id: 2, volume_id: VOLUME, status: 'failed' }).run();
});

afterEach(() => {
  db.sqlite.close();
});

describe('an instance known only by its per-instance record (R232, R833)', () => {
  it('is landed in the retry plan, but is not one of its landed results, and proves nothing to the after-import step', () => {
    // The first job imported the file at `a`; `a` has its record, but this test gives no job a `done` result for it.
    db.insert(jobFiles).values({ id: 1, job_id: 1, ...FILE, status: 'imported' }).run();
    db.insert(importedFileExporters).values({ volume_id: VOLUME, ...FILE, exporter_id: 'a' }).run();
    // A re-run for `b` failed it: the retry chain of job 2 holds no result of `a`.
    db.insert(jobFiles).values({ id: 2, job_id: 2, ...FILE, status: 'failed' }).run();
    db.insert(exportResults).values({ job_id: 2, file_rowid: 2, exporter_id: 'b', status: 'failed', variant: '' }).run();

    const [planned] = planRetry(db, 2).files;

    expect(planned).toMatchObject({ relpath: FILE.relpath, instances: ['b'], landed: ['a'], landedResults: [] });
    const keepers = keepersOf([{ id: 'a', type: 'folder', name: 'a', order: 0, enabled: true, config: {} } as ExporterInstance], builtinRegistry());
    const imported = db.select().from(jobFiles).where(eq(jobFiles.id, 1)).all();
    expect(withLanding(db, VOLUME, imported, keepers).map((r) => r.landed)).toEqual([false]);
  });

  it('does not count a record of another file, nor another card’s', () => {
    db.insert(jobFiles).values({ id: 2, job_id: 2, ...FILE, status: 'failed' }).run();
    db.insert(jobFiles).values({ id: 1, job_id: 1, ...FILE, status: 'imported' }).run();
    db.insert(exportResults).values({ job_id: 2, file_rowid: 2, exporter_id: 'b', status: 'failed', variant: '' }).run();
    db.insert(importedFileExporters).values({ volume_id: VOLUME, ...FILE, mtime: 101, exporter_id: 'other-mtime' }).run();
    db.insert(importedFileExporters).values({ volume_id: 'cam-y', ...FILE, exporter_id: 'other-card' }).run();

    expect(planRetry(db, 2).files.map((f) => f.landed)).toEqual([[]]);
  });
});

describe('failRead (R832, R233)', () => {
  const fileRow = (): { status: string | null; reason: string | null } => db.select().from(jobFiles).where(eq(jobFiles.id, 1)).get()!;
  const failures = (): number => db.select().from(exportResults).all().length;

  function state(instances: string[]): { st: JobState; p: PendingFile } {
    db.insert(jobFiles).values({ id: 1, job_id: 2, ...FILE, status: 'pending' }).run();
    const card = { instances: ['a', 'b'].map((id) => ({ id })) } as unknown as MountedCard;
    const st = { deps: { db }, job: { id: 2 }, card, log: () => undefined } as unknown as JobState;
    const p = {
      scanned: { ...FILE, classification: { status: 'pending' }, sidecars: [] },
      rowId: 1,
      seq: 1,
      localPath: '',
      results: [],
      retry: { instances, landed: ['a'], landedResults: [] },
    } as unknown as PendingFile;
    return { st, p };
  }

  it('keeps read_error for a file no instance runs for, though something landed it: a Retry would have nothing to ask', () => {
    const { st, p } = state([]);

    failRead(st, p, 'Download failed');

    expect(fileRow()).toMatchObject({ status: 'failed', reason: 'read_error' });
    expect(failures()).toBe(0);
    expect(p.results).toEqual([]);
  });

  it('keeps a file that landed elsewhere retryable and fails it for the instances that run for it', () => {
    const { st, p } = state(['b']);

    failRead(st, p, 'Download failed');

    expect(fileRow()).toMatchObject({ status: 'failed', reason: null });
    expect(db.select().from(exportResults).all().map((r) => [r.exporter_id, r.status, r.error])).toEqual([['b', 'failed', 'Download failed']]);
    expect(p.results).toHaveLength(1);
  });
});
