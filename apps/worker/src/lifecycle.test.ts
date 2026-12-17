import fs, { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { eq } from 'drizzle-orm';
import { exportResults, jobFiles, jobLog, jobs, migrateDb, notificationLog, openDb, sidecarCopies, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import {
  CRASH_GRACE_MS,
  quitSignal,
  cleanWorkDirs,
  clearDirtyShutdown,
  hasDirtyShutdown,
  markDirtyShutdown,
  sweepAliasFolders,
  TEMP_ALIAS_STALE_MS,
  detectWorkDirCase,
  failUnfinished,
  installSignalHandlers,
  installStopHandlers,
  markInterruptedJobs,
  pruneJobLog,
  settleInterruptedDeliveries,
  shutdown,
  sweepPartFiles,
  stopOnceOf,
  stopRequests,
  sweepPartRoots,
  watchParentPipe,
} from './lifecycle.ts';
import type { ParentWatchOptions, StopRequest, Stoppable } from './lifecycle.ts';
import { NO_TIME_LIMIT } from './timing.ts';
import { isWorkDirCaseInsensitive, setWorkDirCaseInsensitive } from './transforms/paths.ts';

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

describe('failUnfinished and a card-mirror job (M7)', () => {
  it('tallies a support file by the marker its inventory row carries, not as a photo: the crash path has no run state', () => {
    const db = memoryDb();
    const jobId = db.insert(jobs).values({ volume_id: 'v1', status: 'running' }).returning({ id: jobs.id }).get().id;
    db.insert(jobFiles).values({ job_id: jobId, relpath: 'DCIM/A.JPG', status: 'imported', size: 10, taken_at: '2026-10-23T14:30:01' }).run();
    // Still pending at the crash: the reason `support` is written only when the file settles.
    db.insert(jobFiles).values({ job_id: jobId, relpath: 'MP_ROOT/INDEX.BIN', status: 'pending', size: 20, support: 1 }).run();
    db.insert(jobFiles).values({ job_id: jobId, relpath: 'MP_ROOT/LAST.TXT', status: 'failed', reason: 'read_error', size: 30, support: 1 }).run();

    failUnfinished(db, 'interrupted', NOW, [jobId]);

    expect(db.select().from(jobs).where(eq(jobs.id, jobId)).get()).toMatchObject({ photos: 1, videos: 0, audio: 0, files_failed: 1, bytes_done: 10 });
  });
});

describe('failUnfinished and an interrupted drop job (C1-08)', () => {
  it('keeps the skipped files the scan counted without rows, and the bytes of the support files and sidecars that landed', () => {
    const db = memoryDb();
    // The scan stored the folder's 7 already-imported files, which have no rows (R285).
    const jobId = db.insert(jobs).values({ volume_id: 'v1', status: 'running', files_skipped: 7 }).returning({ id: jobs.id }).get().id;
    db.insert(jobFiles).values({ job_id: jobId, relpath: 'A.MP4', status: 'imported', size: 10, taken_at: '2026-10-23T14:30:01' }).run();
    db.insert(jobFiles).values({ job_id: jobId, relpath: 'B.MP4', status: 'skipped', size: 5 }).run();
    db.insert(jobFiles).values({ job_id: jobId, relpath: 'C.MP4', status: 'pending', size: 8 }).run();
    // A support file ends `ignored` whether it was copied (a `done` result) or found at the destination (`skipped`).
    const notes = db.insert(jobFiles).values({ job_id: jobId, relpath: 'NOTES.TXT', status: 'ignored', reason: 'support', size: 20, support: 1 }).returning({ id: jobFiles.id }).get().id;
    const found = db.insert(jobFiles).values({ job_id: jobId, relpath: 'LAST.TXT', status: 'ignored', reason: 'support', size: 50, support: 1 }).returning({ id: jobFiles.id }).get().id;
    db.insert(exportResults)
      .values([
        { job_id: jobId, file_rowid: notes, exporter_id: 'nas', status: 'done' },
        { job_id: jobId, file_rowid: found, exporter_id: 'nas', status: 'skipped' },
      ])
      .run();
    // A.XMP went to two instances: its bytes count once.
    db.insert(sidecarCopies)
      .values([
        { volume_id: 'v1', relpath: 'A.XMP', size: 3, mtime: 1, exporter_id: 'nas', job_id: jobId },
        { volume_id: 'v1', relpath: 'A.XMP', size: 3, mtime: 1, exporter_id: 'backup', job_id: jobId },
        { volume_id: 'v1', relpath: 'A.WAV', size: 4, mtime: 1, exporter_id: 'nas', job_id: jobId },
        { volume_id: 'v1', relpath: 'OLD.XMP', size: 100, mtime: 1, exporter_id: 'nas', job_id: jobId + 1 },
      ])
      .run();

    failUnfinished(db, 'interrupted', NOW, [jobId]);

    expect(db.select().from(jobs).where(eq(jobs.id, jobId)).get()).toMatchObject({
      status: 'failed',
      files_done: 1,
      files_skipped: 8,
      bytes_done: 10 + 20 + 3 + 4,
    });
  });

  it('settles a job that never scanned with nothing added', () => {
    const db = memoryDb();
    const jobId = db.insert(jobs).values({ volume_id: 'v1', status: 'queued' }).returning({ id: jobs.id }).get().id;
    failUnfinished(db, 'interrupted', NOW, [jobId]);
    expect(db.select().from(jobs).where(eq(jobs.id, jobId)).get()).toMatchObject({ files_skipped: 0, bytes_done: 0 });
  });
});

describe('the dirty-shutdown marker (C1-06)', () => {
  it('is absent until a forced shutdown marks it, and is gone once cleared', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'aim-dirty-'));
    try {
      expect(hasDirtyShutdown(dir)).toBe(false);
      markDirtyShutdown(dir);
      expect(hasDirtyShutdown(dir)).toBe(true);
      clearDirtyShutdown(dir);
      expect(hasDirtyShutdown(dir)).toBe(false);
      // Clearing what is not there is fine.
      clearDirtyShutdown(dir);
      expect(hasDirtyShutdown(dir)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('never throws when the marker cannot be removed: start-up goes on and the marker stays for the next start', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'aim-dirty-'));
    try {
      // A non-empty directory under the marker's name: `rm` without `recursive` refuses it, as a read-only dir would refuse the file.
      await mkdir(path.join(dir, '.dirty-shutdown', 'x'), { recursive: true });
      expect(() => clearDirtyShutdown(dir)).not.toThrow();
      expect(hasDirtyShutdown(dir)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('sweepPartRoots (C1-06): which roots it could not sweep', () => {
  const PART = '.clip.mp4.0123456789ab.part';

  it('counts a missing root as swept (nothing was left there) and removes what a walkable root holds', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'aim-sweep-roots-'));
    try {
      await writeFile(path.join(base, PART), 'half');
      const out = await sweepPartRoots([{ root: base }, { root: path.join(base, 'missing') }], () => {});
      expect(out).toEqual({ removed: 1, unswept: [] });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('reports a root that cannot be walked and a root that must be a mount point and is not, and leaves their files', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'aim-sweep-roots-'));
    try {
      const notMounted = path.join(base, 'nas');
      await mkdir(notMounted);
      await writeFile(path.join(notMounted, PART), 'half');
      // A file where a folder is expected: opendir fails with something other than ENOENT.
      const aFile = path.join(base, 'file');
      await writeFile(aFile, 'x');
      const lines: string[] = [];
      const out = await sweepPartRoots([{ root: notMounted, requireMountpoint: true }, { root: aFile }], (line) => lines.push(line));
      expect(out).toEqual({ removed: 0, unswept: [notMounted, aFile] });
      expect(existsSync(path.join(notMounted, PART))).toBe(true);
      expect(lines.some((line) => line.includes(notMounted) && line.includes('not a mount point'))).toBe(true);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

describe('sweepPartRoots on Windows (fix round 1, Task 184)', () => {
  const PART = '.clip.mp4.0123456789ab.part';
  const gone = (code: string) => (): Promise<unknown> => Promise.reject(Object.assign(new Error(`${code}: gone`), { code }));

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['ENOENT', 'UNKNOWN'])('does not count a require_mountpoint root on a drive that went away (%s) as swept: the dirty marker stays', async (code) => {
    const lines: string[] = [];
    const out = await sweepPartRoots([{ root: 'E:\\Photos', requireMountpoint: true }], (line) => lines.push(line), 'win32', gone(code));
    expect(out).toEqual({ removed: 0, unswept: ['E:\\Photos'] });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('not a mount point');
  });

  it('does not count a root on an unreachable share as swept', async () => {
    const out = await sweepPartRoots([{ root: '\\\\nas\\share\\photos', requireMountpoint: true }], () => {}, 'win32', gone('ENOENT'));
    expect(out.unswept).toEqual(['\\\\nas\\share\\photos']);
  });

  it('walks a root on a drive that answers; a folder missing on it counts as swept', async () => {
    vi.spyOn(fs.promises, 'opendir').mockRejectedValue(Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }));
    const out = await sweepPartRoots([{ root: 'E:\\no-such-folder-184', requireMountpoint: true }], () => {}, 'win32', () => Promise.resolve({}));
    expect(out).toEqual({ removed: 0, unswept: [] });
  });

  it('removes a stale file once when nested roots list it under two spellings; on Linux the two are two files', async () => {
    const entry = (parentPath: string) => ({ isFile: () => true, name: PART, parentPath });
    const listed: Record<string, ReturnType<typeof entry>[]> = { 'D:\\Photos': [entry('D:\\Photos')], 'd:/photos': [entry('d:\\photos')] };
    vi.spyOn(fs.promises, 'opendir').mockImplementation(((root: string) =>
      Promise.resolve((async function* () {
        yield* listed[root] ?? [];
      })())) as unknown as typeof fs.promises.opendir);
    const rm = vi.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    const roots = [{ root: 'D:\\Photos' }, { root: 'd:/photos' }];
    expect((await sweepPartRoots(roots, () => {}, 'win32')).removed).toBe(1);
    expect(rm).toHaveBeenCalledTimes(1);
    rm.mockClear();
    expect((await sweepPartRoots(roots, () => {}, 'linux')).removed).toBe(2);
    expect(rm).toHaveBeenCalledTimes(2);
  });
});

describe('stopOnceOf: the stop request of a worker with no process around it (ledger 299)', () => {
  it('starts the shutdown once, says every later request is ignored, and reports a shutdown that fails', async () => {
    const lines: string[] = [];
    let begun = 0;
    let fail!: (e: Error) => void;
    const request = stopOnceOf(
      (line) => lines.push(line),
      () => {
        begun += 1;
        return new Promise<void>((_resolve, reject) => {
          fail = reject;
        });
      },
    );
    expect(request('POST /shutdown')).toBe(true);
    expect(request('POST /shutdown')).toBe(false);
    expect(request('SIGTERM')).toBe(false);
    expect(begun).toBe(1);
    expect(lines).toEqual(['POST /shutdown received; shutting down', 'POST /shutdown received during shutdown; ignored', 'SIGTERM received during shutdown; ignored']);
    fail(new Error('disk gone'));
    await vi.waitFor(() => expect(lines.at(-1)).toBe('shutdown failed: disk gone'));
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

describe('detectWorkDirCase (R786)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'aim-case-'));
  });
  afterEach(async () => {
    setWorkDirCaseInsensitive(false);
    await rm(dir, { recursive: true, force: true });
  });

  it('answers what the file system does, tells the work-path builder, creates the work dir and leaves nothing in it', async () => {
    const lines: string[] = [];
    const answer = await detectWorkDirCase(dir, (line) => lines.push(line));
    expect(lines).toEqual([]);
    await mkdir(path.join(dir, 'work'), { recursive: true });
    await writeFile(path.join(dir, 'work', '.Probe-Check'), '');
    const actual = existsSync(path.join(dir, 'work', '.probe-check'));
    await rm(path.join(dir, 'work', '.Probe-Check'));
    expect(answer).toBe(actual);
    expect(isWorkDirCaseInsensitive()).toBe(actual);
    expect(await readdir(path.join(dir, 'work'))).toEqual([]);
  });

  const errno = (code: string): Error => Object.assign(new Error(`${code}: probe`), { code });
  const refuses = (code: string) => (): Promise<never> => Promise.reject(errno(code));

  it('sets the builder from the probe, whichever way it goes, on any platform (a stat that finds the lower-cased name is insensitive)', async () => {
    setWorkDirCaseInsensitive(false);
    expect(await detectWorkDirCase(dir, () => undefined, { stat: () => Promise.resolve({}) })).toBe(true);
    expect(isWorkDirCaseInsensitive()).toBe(true);
    // ENOENT is the only clean "case sensitive": it switches the mode back off.
    expect(await detectWorkDirCase(dir, () => undefined, { stat: refuses('ENOENT') })).toBe(false);
    expect(isWorkDirCaseInsensitive()).toBe(false);
  });

  it('logs nothing for a clean answer either way', async () => {
    const lines: string[] = [];
    await detectWorkDirCase(dir, (line) => lines.push(line), { stat: () => Promise.resolve({}) });
    await detectWorkDirCase(dir, (line) => lines.push(line), { stat: refuses('ENOENT') });
    expect(lines).toEqual([]);
  });

  it('assumes the file system ignores case, and says why once, when the work dir cannot be made', async () => {
    await writeFile(path.join(dir, 'work'), 'a file where the folder should be');
    setWorkDirCaseInsensitive(false);
    const lines: string[] = [];
    expect(await detectWorkDirCase(dir, (line) => lines.push(line))).toBe(true);
    expect(isWorkDirCaseInsensitive()).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/Could not probe the work folder.*assuming it ignores case/);
  });

  it('assumes it ignores case when the probe file cannot be written', async () => {
    setWorkDirCaseInsensitive(false);
    const lines: string[] = [];
    expect(await detectWorkDirCase(dir, (line) => lines.push(line), { writeFile: refuses('EACCES') })).toBe(true);
    expect(isWorkDirCaseInsensitive()).toBe(true);
    expect(lines).toHaveLength(1);
  });

  it('assumes it ignores case when the stat fails for any reason but ENOENT, and for a thrown non-system error', async () => {
    for (const stat of [refuses('EACCES'), refuses('EIO'), (): Promise<never> => Promise.reject(new Error('no code at all'))]) {
      setWorkDirCaseInsensitive(false);
      const lines: string[] = [];
      expect(await detectWorkDirCase(dir, (line) => lines.push(line), { stat })).toBe(true);
      expect(isWorkDirCaseInsensitive()).toBe(true);
      expect(lines).toHaveLength(1);
    }
  });

  it('leaves no probe file behind after a failure', async () => {
    await detectWorkDirCase(dir, () => undefined, { stat: refuses('EIO') });
    expect(await readdir(path.join(dir, 'work'))).toEqual([]);
  });
});

describe('sweepAliasFolders (C4-05)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'aim-alias-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('removes the alias folders a killed worker left in the thumbs dir, its job folders and the temp dir, and nothing else', async () => {
    const tmp = path.join(dir, 'tmp');
    const stale = [
      path.join(dir, 'thumbs', '.aim-out-AbC123'),
      path.join(dir, 'thumbs', '7', '.aim-tags-XyZ789'),
      path.join(dir, 'thumbs', '7', '.aim-out-QqQ456'),
      path.join(tmp, '.aim-tags-Old000'),
    ];
    const kept = [path.join(dir, 'thumbs', '7', '1.webp'), path.join(dir, 'thumbs', '7', 'keep'), path.join(tmp, 'aim-other'), path.join(dir, 'thumbs', '7', '1.webp.preview')];
    await Promise.all(stale.map(async (folder) => { await mkdir(folder, { recursive: true }); await writeFile(path.join(folder, 'src.jpg'), 'x'); }));
    await mkdir(path.join(dir, 'thumbs', '7', 'keep'));
    await mkdir(path.join(tmp, 'aim-other'));
    await Promise.all(kept.filter((f) => f.endsWith('.webp') || f.endsWith('.preview')).map((f) => writeFile(f, 'x')));
    // The temp dir's leftover is a killed worker's: older than any write holds its alias.
    const longAgo = new Date(Date.now() - TEMP_ALIAS_STALE_MS - 60_000);
    await utimes(path.join(tmp, '.aim-tags-Old000'), longAgo, longAgo);
    const lines: string[] = [];
    expect(await sweepAliasFolders(dir, (line) => lines.push(line), tmp)).toBe(4);
    expect(stale.some((folder) => existsSync(folder))).toBe(false);
    expect(kept.every((entry) => existsSync(entry))).toBe(true);
    expect(lines).toEqual([]);
  });

  it("leaves a fresh alias folder in the temp dir: another worker's write that is using it right now (the temp dir is shared)", async () => {
    const tmp = path.join(dir, 'tmp');
    const live = path.join(tmp, '.aim-tags-Live01');
    const stale = path.join(tmp, '.aim-out-Old001');
    await mkdir(live, { recursive: true });
    await writeFile(path.join(live, 'src.jpg'), 'x');
    await mkdir(stale);
    const longAgo = new Date(Date.now() - TEMP_ALIAS_STALE_MS - 60_000);
    await utimes(stale, longAgo, longAgo);
    expect(await sweepAliasFolders(dir, () => undefined, tmp)).toBe(1);
    expect(existsSync(path.join(live, 'src.jpg'))).toBe(true);
    expect(existsSync(stale)).toBe(false);
  });

  it('is fine without a thumbs dir or a temp dir', async () => {
    expect(await sweepAliasFolders(dir, () => undefined, path.join(dir, 'missing'))).toBe(0);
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
    expect(left.map((f) => path.join(root, f)).filter((f) => !f.endsWith('2026') && !f.endsWith('2026-10-23')).toSorted()).toEqual(kept.toSorted());
    expect(lines.toSorted()).toEqual(stale.map((file) => `Removed a stale partial copy: ${file}`).toSorted());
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

describe('an orderly stop waits for the file in flight with no time limit (D154)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const HOUR = 3_600_000;

  it('a wait with no limit is never failed by time: the job that ends after an hour is not interrupted', async () => {
    const { calls, target } = stub({
      waitForFileBoundary: () => new Promise((resolve) => setTimeout(() => resolve(true), HOUR)),
    });
    const done = shutdown(target, NO_TIME_LIMIT);
    await vi.advanceTimersByTimeAsync(HOUR - 1);
    expect(calls).toEqual(['stopAccepting']);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    // The notifications still get their own short bound, the file's wait none.
    expect(calls).toEqual(['stopAccepting', 'drainNotifications:5000', 'close']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is told that the wait has no limit (the worker must not start a timer for it)', async () => {
    const asked: number[] = [];
    const { target } = stub({
      waitForFileBoundary: (ms) => {
        asked.push(ms);
        return Promise.resolve(true);
      },
    });
    await shutdown(target, NO_TIME_LIMIT);
    expect(asked).toEqual([NO_TIME_LIMIT]);
  });

  it('keeps the short bounds of everything that is not the file: a drain that never settles ends after 5 s', async () => {
    const { calls, target } = stub({
      runningJobs: () => 0,
      drainNotifications: (ms) => {
        calls.push(`drainNotifications:${ms}`);
        return new Promise<boolean>(() => {});
      },
    });
    const done = shutdown(target, NO_TIME_LIMIT);
    await vi.advanceTimersByTimeAsync(5000);
    await done;
    expect(calls).toEqual(['stopAccepting', 'drainNotifications:5000', 'close']);
  });

  it('Quit now ends the wait at once: the jobs are failed as interrupted, the notifications get their 5 s, then it closes', async () => {
    const { calls, target } = stub({ waitForFileBoundary: () => new Promise<boolean>(() => {}) });
    const quit = quitSignal();
    const done = shutdown(target, NO_TIME_LIMIT, quit.promise);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(calls).toEqual(['stopAccepting']);
    quit.fire();
    await vi.advanceTimersByTimeAsync(5000);
    await done;
    expect(calls).toEqual(['stopAccepting', 'failRunning:interrupted', 'drainNotifications:5000', 'close']);
  });

  it('a Quit now that comes after the file has landed changes nothing', async () => {
    const { calls, target } = stub({ waitForFileBoundary: () => Promise.resolve(true) });
    const quit = quitSignal();
    await shutdown(target, NO_TIME_LIMIT, quit.promise);
    quit.fire();
    expect(calls).toEqual(['stopAccepting', 'drainNotifications:5000', 'close']);
  });

  it('a Quit now that came first ends the wait without asking the jobs for anything', async () => {
    const { calls, target } = stub({ waitForFileBoundary: () => new Promise<boolean>(() => {}) });
    const quit = quitSignal();
    quit.fire();
    const done = shutdown(target, NO_TIME_LIMIT, quit.promise);
    await vi.advanceTimersByTimeAsync(5000);
    await done;
    expect(calls).toEqual(['stopAccepting', 'failRunning:interrupted', 'drainNotifications:5000', 'close']);
  });

  function installNoLimit(target: Stoppable) {
    const exit = vi.fn<(code: number) => void>();
    const handlers = new Map<string, (reason?: unknown) => void>();
    const lines: string[] = [];
    const stop = installStopHandlers(target, NO_TIME_LIMIT, ['SIGTERM', 'SIGINT'], {
      exit,
      log: (line) => lines.push(line),
      error: () => {},
      on: (s, fn) => handlers.set(s, fn),
      off: (s) => handlers.delete(s),
    });
    return { exit, handlers, lines, stop };
  }

  it('a second signal is still ignored: it never ends the wait', async () => {
    const { calls, target } = stub({ waitForFileBoundary: () => new Promise<boolean>(() => {}) });
    const { handlers, lines, exit } = installNoLimit(target);
    handlers.get('SIGTERM')!();
    handlers.get('SIGTERM')!();
    handlers.get('SIGINT')!();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(calls).toEqual(['stopAccepting']);
    expect(lines).toEqual(['SIGTERM received; shutting down', 'SIGTERM received during shutdown; ignored', 'SIGINT received during shutdown; ignored']);
    expect(exit).not.toHaveBeenCalled();
  });

  it('requestStop with now during an orderly stop is Quit now: the jobs fail as interrupted and the worker exits 0', async () => {
    const { calls, target } = stub({ waitForFileBoundary: () => new Promise<boolean>(() => {}) });
    const { stop, lines, exit } = installNoLimit(target);
    expect(stop.requestStop('POST /shutdown')).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toEqual(['stopAccepting']);
    // It did not start the stop, so it answers false, but it acted.
    expect(stop.requestStop('POST /shutdown (quit now)', { now: true })).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toEqual(['stopAccepting', 'failRunning:interrupted', 'drainNotifications:5000', 'close']);
    expect(exit.mock.calls).toEqual([[0]]);
    expect(lines).toEqual(['POST /shutdown received; shutting down', 'POST /shutdown (quit now) received during shutdown: quitting now']);
  });

  it('requestStop with now when nothing was asked before is a stop that does not wait', async () => {
    const { calls, target } = stub({ waitForFileBoundary: () => new Promise<boolean>(() => {}) });
    const { stop, lines, exit } = installNoLimit(target);
    expect(stop.requestStop('POST /shutdown (quit now)', { now: true })).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toEqual(['stopAccepting', 'failRunning:interrupted', 'drainNotifications:5000', 'close']);
    expect(exit.mock.calls).toEqual([[0]]);
    expect(lines).toEqual(['POST /shutdown (quit now) received; shutting down, and quitting now']);
  });

  it('the crash keeps its 5 s: a job that never ends is failed after CRASH_GRACE_MS', async () => {
    const { calls, target } = stub({ waitForFileBoundary: () => new Promise<boolean>(() => {}) });
    const exit = vi.fn<(code: number) => void>();
    const handlers = new Map<string, (reason?: unknown) => void>();
    installStopHandlers(target, NO_TIME_LIMIT, ['SIGTERM'], {
      exit,
      log: () => {},
      error: () => {},
      on: (s, fn) => handlers.set(s, fn),
      off: (s) => handlers.delete(s),
    });
    handlers.get('uncaughtException')!(new Error('boom'));
    await vi.advanceTimersByTimeAsync(CRASH_GRACE_MS);
    expect(calls).toEqual(['stopAccepting', 'failRunning:interrupted', 'drainNotifications:5000', 'close']);
    expect(exit.mock.calls).toEqual([[1]]);
  });
});

describe('stopOnceOf with Quit now', () => {
  it('hands the shutdown a Quit now that a later request fires, and says so', async () => {
    const lines: string[] = [];
    let quitHeard = false;
    const request = stopOnceOf(
      (line) => lines.push(line),
      (quit) => {
        void quit.then(() => {
          quitHeard = true;
        });
        return new Promise<void>(() => {});
      },
    );
    expect(request('POST /shutdown')).toBe(true);
    expect(request('POST /shutdown (quit now)', { now: true })).toBe(false);
    await vi.waitFor(() => expect(quitHeard).toBe(true));
    expect(lines).toEqual(['POST /shutdown received; shutting down', 'POST /shutdown (quit now) received during shutdown: quitting now']);
  });
});

describe('stopRequests: the one place the rules of a stop request live', () => {
  it('a shutdown begun by something else (a crash) is under way: a request starts nothing, and says so as any other during a shutdown', () => {
    const lines: string[] = [];
    let begun = false;
    const gate = stopRequests(
      (line) => lines.push(line),
      () => {
        begun = true;
        return Promise.resolve();
      },
    );
    expect(gate.underWay()).toBe(false);
    gate.claim();
    expect(gate.underWay()).toBe(true);
    expect(gate.request('SIGTERM')).toBe(false);
    expect(gate.request('POST /shutdown (quit now)', { now: true })).toBe(false);
    expect(begun).toBe(false);
    expect(lines).toEqual(['SIGTERM received during shutdown; ignored', 'POST /shutdown (quit now) received during shutdown: quitting now']);
  });

  it('the first request that says now starts the shutdown with Quit now already fired', async () => {
    const lines: string[] = [];
    let quitHeard = false;
    const gate = stopRequests(
      (line) => lines.push(line),
      async (quit) => {
        await quit;
        quitHeard = true;
      },
    );
    expect(gate.request('stop now', { now: true })).toBe(true);
    await vi.waitFor(() => expect(quitHeard).toBe(true));
    expect(lines).toEqual(['stop now received; shutting down, and quitting now']);
  });
});

describe('a stop requested through the route (Task 189)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function install(target: Stoppable, signals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGBREAK']) {
    const exit = vi.fn<(code: number) => void>();
    const handlers = new Map<string, (reason?: unknown) => void>();
    const lines: string[] = [];
    const stop = installStopHandlers(target, 30_000, signals, {
      exit,
      log: (line) => lines.push(line),
      error: () => {},
      on: (s, fn) => handlers.set(s, fn),
      off: (s) => handlers.delete(s),
    });
    return { exit, handlers, lines, stop };
  }

  it('starts the same shutdown a signal starts, then exits 0', async () => {
    const { calls, target } = stub({ runningJobs: () => 0 });
    const { exit, lines, stop } = install(target);
    expect(stop.requestStop('POST /shutdown')).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(['stopAccepting', 'drainNotifications:5000', 'close']);
    expect(exit.mock.calls).toEqual([[0]]);
    expect(lines).toEqual(['POST /shutdown received; shutting down']);
  });

  it('is ignored once a signal began the shutdown, and a signal is ignored once the route began it', async () => {
    const first = stub({ waitForFileBoundary: () => new Promise<boolean>(() => {}) });
    const a = install(first.target);
    a.handlers.get('SIGINT')!();
    expect(a.stop.requestStop('POST /shutdown')).toBe(false);
    expect(a.lines).toEqual(['SIGINT received; shutting down', 'POST /shutdown received during shutdown; ignored']);
    expect(first.calls).toEqual(['stopAccepting']);

    const second = stub({ waitForFileBoundary: () => new Promise<boolean>(() => {}) });
    const b = install(second.target);
    expect(b.stop.requestStop('POST /shutdown')).toBe(true);
    b.handlers.get('SIGBREAK')!();
    b.handlers.get('SIGTERM')!();
    expect(b.lines).toEqual([
      'POST /shutdown received; shutting down',
      'SIGBREAK received during shutdown; ignored',
      'SIGTERM received during shutdown; ignored',
    ]);
    expect(second.calls).toEqual(['stopAccepting']);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(b.exit.mock.calls).toEqual([[0]]);
  });

  it('exits 1 when the shutdown it started throws', async () => {
    const { target } = stub({ runningJobs: () => 0, close: () => Promise.reject(new Error('db busy')) });
    const { exit, stop, lines } = install(target);
    stop.requestStop('POST /shutdown');
    await vi.advanceTimersByTimeAsync(0);
    expect(exit.mock.calls).toEqual([[1]]);
    expect(lines).toContain('shutdown failed: db busy');
  });

  it('installs a handler for each signal it is given and removes them with off()', () => {
    const { target } = stub();
    const { handlers, stop } = install(target, ['SIGTERM', 'SIGINT', 'SIGBREAK']);
    expect([...handlers.keys()]).toEqual(['SIGTERM', 'SIGINT', 'SIGBREAK', 'unhandledRejection', 'uncaughtException']);
    stop.off();
    expect(handlers.size).toBe(0);
  });
});

describe('the parent-death watch (design 6.2)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function watched(env: NodeJS.ProcessEnv) {
    const { calls, target } = stub({ runningJobs: () => 0 });
    const exit = vi.fn<(code: number) => void>();
    const lines: string[] = [];
    const stop = installStopHandlers(target, 30_000, ['SIGTERM'], { exit, log: (line) => lines.push(line), error: () => {}, on: () => {}, off: () => {} });
    const input = new PassThrough();
    const touched = vi.fn();
    const on = watchParentPipe(env, () => {
      touched();
      return input;
    }, stop.requestStop);
    return { calls, exit, input, lines, on, touched };
  }

  it('with AIM_PARENT_WATCH=1 the end of standard input runs the same shutdown a signal runs, then exits 0', async () => {
    const { calls, exit, input, lines, on } = watched({ AIM_PARENT_WATCH: '1' });
    expect(on).toBe(true);
    input.write('anything the pipe carries is thrown away');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([]);
    input.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(['stopAccepting', 'drainNotifications:5000', 'close']);
    expect(exit.mock.calls).toEqual([[0]]);
    expect(lines).toEqual(['stdin end (the supervisor is gone) received; shutting down']);
  });

  it('a standard input that fails is the same stop, asked once however many ways the pipe says it ended', async () => {
    const { calls, exit, input, lines } = watched({ AIM_PARENT_WATCH: '1' });
    input.emit('error', new Error('EPIPE'));
    input.destroy();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(['stopAccepting', 'drainNotifications:5000', 'close']);
    expect(exit.mock.calls).toEqual([[0]]);
    expect(lines).toEqual(['stdin end (the supervisor is gone) received; shutting down']);
  });

  describe('with a bound (the supervisor is gone, nobody counts the wait for the file in flight)', () => {
    /** A stop request that records what it was asked and when; the first one starts the stop, as the real one does. */
    function bounded(options: ParentWatchOptions) {
      const asked: Array<[number, string, boolean]> = [];
      let began = false;
      let clock = 0;
      const request: StopRequest = (source, opts) => {
        asked.push([clock, source, opts?.now === true]);
        const first = !began;
        began = true;
        return first;
      };
      const input = new PassThrough();
      const lines: string[] = [];
      watchParentPipe({ AIM_PARENT_WATCH: '1' }, () => input, request, { log: (line) => lines.push(line), ...options });
      return { asked, input, lines, advance: async (ms: number) => { clock += ms; await vi.advanceTimersByTimeAsync(ms); } };
    }

    it('the end of the pipe is the stop, and 30 s later the Quit now one: not before, once, with the bound in the log', async () => {
      const { asked, input, lines, advance } = bounded({ quitNowAfterMs: 30_000 });
      input.end();
      await advance(0);
      expect(asked).toEqual([[0, 'stdin end (the supervisor is gone)', false]]);
      expect(lines).toEqual(['the supervisor is gone: the file in flight gets 30 s, then Quit now']);
      await advance(29_999);
      expect(asked).toHaveLength(1);
      await advance(1);
      expect(asked).toEqual([[0, 'stdin end (the supervisor is gone)', false], [30_000, 'the supervisor has been gone for 30 s', true]]);
      await advance(120_000);
      expect(asked).toHaveLength(2);
    });

    it('a pipe that says it ended three ways starts one bound', async () => {
      const { asked, input, advance } = bounded({ quitNowAfterMs: 30_000 });
      input.emit('error', new Error('EPIPE'));
      input.destroy();
      await advance(0);
      await advance(60_000);
      expect(asked.filter(([, , now]) => now)).toHaveLength(1);
    });

    it('with no bound given the end of the pipe is the stop and nothing more, however long the file takes', async () => {
      const { asked, input, lines, advance } = bounded({});
      input.end();
      await advance(0);
      await advance(10 * 60_000);
      expect(asked).toEqual([[0, 'stdin end (the supervisor is gone)', false]]);
      expect(lines).toEqual([]);
    });
  });

  it.each([{}, { AIM_PARENT_WATCH: '' }, { AIM_PARENT_WATCH: '0' }, { AIM_PARENT_WATCH: 'true' }])('without the variable (%j) a closed standard input stops nothing and is not even read', async (env) => {
    const { calls, exit, input, lines, on, touched } = watched(env);
    expect(on).toBe(false);
    expect(touched).not.toHaveBeenCalled();
    input.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(input.listenerCount('end')).toBe(0);
    expect(calls).toEqual([]);
    expect(exit).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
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
