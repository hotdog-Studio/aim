import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { exportResults, jobFiles, jobs, migrateDb, openDb, volumes } from './db/index.ts';
import type { Db } from './db/index.ts';
import { chainOf, fileKey, retryRows, retryableCount } from './retry.ts';

/** `retryRows`: which files a Retry takes and for which instances, as the worker plans it and the web counts it (R838, R823). */

const ENABLED = ['nas', 'backup', 'cloud'];
const enabled = (): string[] => ENABLED;

function memoryDb(): Db {
  const db = openDb(':memory:');
  migrateDb(db);
  db.insert(volumes).values({ id: 'v1' }).run();
  return db;
}

const jobOf = (db: Db, status: string, retryOf?: number): number =>
  db.insert(jobs).values({ volume_id: 'v1', status, retry_of: retryOf }).returning({ id: jobs.id }).get().id;

/** A row of `jobId` for file `name`, ending `status` (with `reason`), and the results given as `[instance, status, variant?]`. */
function row(db: Db, jobId: number, name: string, status: string, results: Array<[string, string, string?]> = [], reason?: string): number {
  const id = db.insert(jobFiles).values({ job_id: jobId, relpath: name, size: 5, mtime: 7, status, reason }).returning({ id: jobFiles.id }).get().id;
  for (const [exporter_id, outcome, variant] of results) {
    db.insert(exportResults).values({ job_id: jobId, file_rowid: id, exporter_id, status: outcome, variant: variant ?? '' }).run();
  }
  return id;
}

const planOf = (db: Db, jobId: number, ids: string[] = ENABLED): Array<[string, string[] | undefined]> =>
  retryRows(db, jobId, () => ids).map((r) => [r.row.relpath ?? '', r.instances]);

describe('fileKey', () => {
  it('joins relpath, size and mtime, and reads a missing one as empty or zero', () => {
    expect(fileKey('A', 5, 7)).toBe('A\u00005\u00007');
    expect(fileKey(null, null, null)).toBe('\u00000\u00000');
  });
});

describe('retryRows in a job that is not a retry', () => {
  it('takes partial and failed rows with their recorded failures, each instance once, and an undefined list for a failure nobody recorded', () => {
    const db = memoryDb();
    const id = jobOf(db, 'partial');
    row(db, id, 'A', 'partial', [['nas', 'done'], ['backup', 'failed'], ['backup', 'failed', 'proxy']]);
    row(db, id, 'B', 'failed');
    row(db, id, 'C', 'failed', [], 'read_error');
    row(db, id, 'D', 'imported');
    row(db, id, 'E', 'failed', [], 'support');
    row(db, id, 'F', 'cancelled');
    expect(planOf(db, id)).toEqual([['A', ['backup']], ['B', undefined], ['E', undefined]]);
    expect(retryableCount(db, id, enabled)).toBe(3);
  });
});

describe('retryRows in a retry that was cut short (R838)', () => {
  /** Job 1 landed A at nas and failed it at backup and cloud; its retry (cancelled) has `results` for A, left cancelled. */
  function cut(results: Array<[string, string, string?]>): { original: number; retry: number } {
    const original = jobOf(db, 'partial');
    row(db, original, 'A', 'partial', [['nas', 'done'], ['backup', 'failed'], ['cloud', 'failed']]);
    const retry = jobOf(db, 'cancelled', original);
    row(db, retry, 'A', 'cancelled', results);
    return { original, retry };
  }
  let db: Db;
  const fresh = (): void => {
    db = memoryDb();
  };

  it('owes what the retry planned: both instances when it reached neither', () => {
    fresh();
    const { retry } = cut([]);
    expect(planOf(db, retry)).toEqual([['A', ['backup', 'cloud']]]);
  });

  it('owes the instance that failed the row in the retry and the one that was cut off, not one that landed it', () => {
    fresh();
    expect(planOf(db, cut([['backup', 'failed']]).retry)).toEqual([['A', ['backup', 'cloud']]]);
    fresh();
    expect(planOf(db, cut([['backup', 'done']]).retry)).toEqual([['A', ['cloud']]]);
    fresh();
    expect(planOf(db, cut([['backup', 'skipped']]).retry)).toEqual([['A', ['cloud']]]);
  });

  it('counts an instance as having landed a row only when it reported every output of it', () => {
    fresh();
    const { retry } = cut([['backup', 'done'], ['backup', 'done', 'proxy'], ['cloud', 'done']]);
    expect(planOf(db, retry)).toEqual([['A', ['cloud']]]);
  });

  it('owes nothing, and is not retryable, when the instances it owed are disabled now', () => {
    fresh();
    const { retry } = cut([['backup', 'done']]);
    expect(planOf(db, retry, ['nas', 'backup'])).toEqual([]);
    expect(retryableCount(db, retry, () => ['nas', 'backup'])).toBe(0);
  });

  it('leaves an instance that was disabled out of what the row owes', () => {
    fresh();
    expect(planOf(db, cut([]).retry, ['nas', 'cloud'])).toEqual([['A', ['cloud']]]);
  });

  it('does not know a file its parent plan left out: only what failed it in the retry is owed', () => {
    fresh();
    const original = jobOf(db, 'partial');
    row(db, original, 'A', 'partial', [['nas', 'done'], ['backup', 'failed']]);
    const retry = jobOf(db, 'cancelled', original);
    row(db, retry, 'Z', 'cancelled', [['cloud', 'failed']]);
    row(db, retry, 'Y', 'cancelled');
    expect(planOf(db, retry)).toEqual([['Z', ['cloud']]]);
  });

  it('reads a file of a job that failed before any instance ran as owed to every enabled instance, and follows a chain of cut retries', () => {
    fresh();
    const original = jobOf(db, 'failed');
    row(db, original, 'A', 'failed');
    const first = jobOf(db, 'cancelled', original);
    row(db, first, 'A', 'cancelled', [['nas', 'done']]);
    const second = jobOf(db, 'cancelled', first);
    row(db, second, 'A', 'cancelled', [['backup', 'done']]);
    // The original owes every enabled instance; the first retry landed nas; the second landed backup: cloud is left.
    expect(planOf(db, original)).toEqual([['A', undefined]]);
    expect(planOf(db, first)).toEqual([['A', ['backup', 'cloud']]]);
    expect(planOf(db, second)).toEqual([['A', ['cloud']]]);
  });

  /**
   * A merge's first file H and its member M (O10): job 1 failed H at backup (nas landed it) and settled M `skipped` / `merged` on H. Its
   * retry planned both for backup, gave each a row of its own, and was cut with `head` results for H; both rows are left cancelled.
   */
  function cutMerge(head: Array<[string, string, string?]>): number {
    const original = jobOf(db, 'partial');
    row(db, original, 'H.JPG', 'partial', [['nas', 'done'], ['backup', 'failed']]);
    db.insert(jobFiles).values({ job_id: original, relpath: 'M.JPG', size: 5, mtime: 7, status: 'skipped', reason: 'merged', merged_head: 'H.JPG' }).run();
    const retry = jobOf(db, 'cancelled', original);
    row(db, retry, 'H.JPG', 'cancelled', head);
    row(db, retry, 'M.JPG', 'cancelled');
    return retry;
  }

  it("owes a merged member's row what the retry planned for its first file: both are planned and counted (O10, N4)", () => {
    fresh();
    const retry = cutMerge([]);
    expect(planOf(db, retry)).toEqual([['H.JPG', ['backup']], ['M.JPG', ['backup']]]);
    expect(retryableCount(db, retry, enabled)).toBe(2);
  });

  it('owes the member alone when the retry landed its first file before the cut', () => {
    fresh();
    expect(planOf(db, cutMerge([['backup', 'done']]))).toEqual([['M.JPG', ['backup']]]);
  });

  it('follows a member through a chain of cut retries', () => {
    fresh();
    const first = cutMerge([['backup', 'done']]);
    const second = jobOf(db, 'cancelled', first);
    row(db, second, 'M.JPG', 'cancelled');
    expect(planOf(db, second)).toEqual([['M.JPG', ['backup']]]);
  });

  it("gives a member only to the first of two rows that share its first file's relpath (a camera's two slots)", () => {
    fresh();
    const original = jobOf(db, 'partial');
    row(db, original, 'H.JPG', 'partial', [['backup', 'failed']]);
    const slot2 = db.insert(jobFiles).values({ job_id: original, relpath: 'H.JPG', size: 6, mtime: 7, status: 'partial' }).returning({ id: jobFiles.id }).get().id;
    db.insert(exportResults).values({ job_id: original, file_rowid: slot2, exporter_id: 'cloud', status: 'failed' }).run();
    db.insert(jobFiles).values({ job_id: original, relpath: 'M.JPG', size: 5, mtime: 7, status: 'skipped', reason: 'merged', merged_head: 'H.JPG' }).run();
    const retry = jobOf(db, 'cancelled', original);
    row(db, retry, 'M.JPG', 'cancelled');
    expect(planOf(db, retry)).toEqual([['M.JPG', ['backup']]]);
  });

  it('keeps a member that has a row of its own in the chain to its own instances, not its first file\'s', () => {
    fresh();
    // Job 1 failed H at backup and merged M on it; its retry failed H at backup again and M (exported as its own original) at cloud.
    const original = jobOf(db, 'partial');
    row(db, original, 'H.JPG', 'partial', [['backup', 'failed']]);
    db.insert(jobFiles).values({ job_id: original, relpath: 'M.JPG', size: 5, mtime: 7, status: 'skipped', reason: 'merged', merged_head: 'H.JPG' }).run();
    const first = jobOf(db, 'partial', original);
    row(db, first, 'H.JPG', 'partial', [['backup', 'failed']]);
    row(db, first, 'M.JPG', 'partial', [['cloud', 'failed']]);
    // The second retry was cut before either file.
    const second = jobOf(db, 'cancelled', first);
    row(db, second, 'H.JPG', 'cancelled');
    row(db, second, 'M.JPG', 'cancelled');
    expect(planOf(db, second)).toEqual([['H.JPG', ['backup']], ['M.JPG', ['cloud']]]);
  });

  it("owes each of two mirrored rows (a camera's two slots holding one file: one key) what either was planned for", () => {
    fresh();
    const original = jobOf(db, 'partial');
    row(db, original, 'A', 'partial', [['backup', 'failed']]);
    row(db, original, 'A', 'partial', [['cloud', 'failed']]);
    const retry = jobOf(db, 'cancelled', original);
    row(db, retry, 'A', 'cancelled');
    row(db, retry, 'A', 'cancelled');
    // The two rows share their key, so neither can be told from the other: both owe both instances, and neither is dropped.
    expect(planOf(db, retry)).toEqual([['A', ['backup', 'cloud']], ['A', ['backup', 'cloud']]]);
    expect(retryableCount(db, retry, enabled)).toBe(2);
  });

  it("counts a mirrored twin's landing in the cut retry for both rows: neither owes that instance again", () => {
    fresh();
    const original = jobOf(db, 'partial');
    row(db, original, 'A', 'partial', [['backup', 'failed']]);
    row(db, original, 'A', 'partial', [['cloud', 'failed']]);
    const retry = jobOf(db, 'cancelled', original);
    row(db, retry, 'A', 'cancelled', [['backup', 'done']]);
    row(db, retry, 'A', 'cancelled');
    // Row 1 put the file's bytes at backup; row 2 holds the same bytes, so a second copy there would only be a duplicate.
    expect(planOf(db, retry)).toEqual([['A', ['cloud']], ['A', ['cloud']]]);
  });

  it('keeps the rows that ended partial or failed beside the cancelled ones, in row order', () => {
    fresh();
    const original = jobOf(db, 'partial');
    row(db, original, 'A', 'partial', [['backup', 'failed']]);
    row(db, original, 'B', 'partial', [['backup', 'failed']]);
    const retry = jobOf(db, 'cancelled', original);
    row(db, retry, 'A', 'failed', [['backup', 'failed']]);
    row(db, retry, 'B', 'cancelled');
    expect(planOf(db, retry)).toEqual([['A', ['backup']], ['B', ['backup']]]);
  });
});

describe('a retry_of that loops back on itself (none is written: a retry names an older job)', () => {
  /** Jobs 1 and 2 retry each other, each with a cancelled row, so planning one plans the other's plan. */
  function cycle(): { a: number; b: number; db: Db } {
    const db = memoryDb();
    const a = jobOf(db, 'cancelled');
    const b = jobOf(db, 'cancelled', a);
    db.update(jobs).set({ retry_of: b }).where(eq(jobs.id, a)).run();
    row(db, a, 'A', 'cancelled', [['cloud', 'failed']]);
    row(db, b, 'A', 'cancelled', [['backup', 'failed']]);
    db.insert(jobFiles).values({ job_id: b, relpath: 'M', size: 5, mtime: 7, status: 'skipped', reason: 'merged', merged_head: 'A' }).run();
    return { a, b, db };
  }

  it('walks the chain once and stops where it repeats', () => {
    const { a, b, db } = cycle();
    expect(chainOf(db, a)).toEqual([a, b]);
    expect(chainOf(db, b)).toEqual([b, a]);
  });

  it('plans each job of the loop and returns', () => {
    const { a, b, db } = cycle();
    expect(planOf(db, a)).toEqual([['A', ['backup', 'cloud']]]);
    expect(planOf(db, b)).toEqual([['A', ['backup', 'cloud']]]);
  });
});
