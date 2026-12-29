import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { settings } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jobFiles, jobLog, jobs, migrateDb, notificationLog, notifications, openDb, volumes } from '@aim/core/db';
import { thumbPath, thumbStorePath } from '@aim/core/media';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { createWorker } from './app.ts';
import { partPathFor } from './hash.ts';
import { hasDirtyShutdown, markDirtyShutdown } from './lifecycle.ts';
import { moveOldThumbs, thumbTempDir } from './thumbs.ts';
import { isWorkDirCaseInsensitive } from './transforms/paths.ts';

/**
 * What the worker's start-up recovery does about the work dir, through a real worker: it must sweep the exiftool alias folders a killed
 * worker left behind and probe once whether the work dir ignores case. A start-up that stopped calling either fails here.
 */

// The real functions, wrapped so a test can read what the worker handed `moveOldThumbs`.
vi.mock('./thumbs.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./thumbs.ts')>();
  return { ...actual, moveOldThumbs: vi.fn(actual.moveOldThumbs) };
});

let worker: TestWorker | undefined;

afterEach(async () => {
  await worker?.stop();
  worker = undefined;
});

describe('start-up recovery of the notifications', () => {
  it('marks unfinished deliveries failed and prunes the notifications past their limits, and says how many of each', async () => {
    const lines: string[] = [];
    worker = await startWorker({
      log: (line) => lines.push(line),
      prepare: (fakeDir) => {
        // A crash left a delivery unfinished, and its entry is 100 days old.
        const db = openDb(path.join(path.dirname(fakeDir), 'aim.db'));
        try {
          migrateDb(db);
          const ts = new Date(Date.now() - 100 * 86_400_000).toISOString();
          const entry = db.insert(notifications).values({ ts, event: 'job.finished', level: 'info', title: 'old', body: '' }).returning().get();
          db.insert(notificationLog).values({ ts, notifier_id: 'phone', event: 'job.finished', ok: null, notification_id: entry.id }).run();
        } finally {
          db.sqlite.close();
        }
        return Promise.resolve();
      },
    });
    expect(lines).toContain('1 unfinished notification deliveries marked failed');
    expect(lines).toContain('1 notifications older than 90 days or past the newest 1000 pruned');
  }, 20_000);

  it('says nothing about notifications when there is nothing to settle or prune', async () => {
    const lines: string[] = [];
    worker = await startWorker({ log: (line) => lines.push(line) });
    expect(lines.filter((line) => line.includes('notification'))).toEqual([]);
  }, 20_000);
});

describe('start-up recovery of the work dir', () => {
  it('removes the alias folders a killed worker left in the thumbs dir and a job folder of it, and says so', async () => {
    const lines: string[] = [];
    let stale: string[] = [];
    worker = await startWorker({
      log: (line) => lines.push(line),
      prepare: async (fakeDir) => {
        const configDir = path.dirname(fakeDir);
        stale = [path.join(configDir, 'thumbs', '7', '.aim-out-AbC123'), path.join(configDir, 'thumbs', '.aim-tags-XyZ789')];
        await Promise.all(
          stale.map(async (folder) => {
            await mkdir(folder, { recursive: true });
            await writeFile(path.join(folder, 'src.jpg'), 'x');
          }),
        );
      },
    });
    expect(stale.some((folder) => existsSync(folder))).toBe(false);
    expect(lines.some((line) => line.includes('stale exiftool alias folders removed'))).toBe(true);
  }, 20_000);

  it('removes a render a killed worker left in thumbs/tmp and keeps the thumbnails in the store', async () => {
    let left = '';
    let kept = '';
    worker = await startWorker({
      prepare: async (fakeDir) => {
        const configDir = path.dirname(fakeDir);
        left = path.join(thumbTempDir(configDir), `${'ab'.repeat(16)}-4242-1.webp`);
        kept = thumbStorePath(configDir, 160, 'cd'.repeat(16));
        await mkdir(path.dirname(left), { recursive: true });
        await mkdir(path.dirname(kept), { recursive: true });
        await writeFile(left, 'half');
        await writeFile(kept, 'webp');
      },
    });
    expect([existsSync(left), existsSync(kept)]).toEqual([false, true]);
  }, 20_000);

  it('moves the thumbnails an earlier version made per job into the store at the start, and says so', async () => {
    const lines: string[] = [];
    let old = '';
    let rowid = 0;
    worker = await startWorker({
      log: (line) => lines.push(line),
      prepare: async (fakeDir) => {
        const configDir = path.dirname(fakeDir);
        const db = openDb(path.join(configDir, 'aim.db'));
        try {
          migrateDb(db);
          db.insert(volumes).values({ id: 'v1' }).run();
          const job = db.insert(jobs).values({ volume_id: 'v1', status: 'done' }).returning({ id: jobs.id }).get();
          rowid = db.insert(jobFiles).values({ job_id: job.id, relpath: 'A.JPG', status: 'imported', thumb: 1, checksum: 'ab'.repeat(16) }).returning({ id: jobFiles.id }).get().id;
          old = thumbPath(configDir, job.id, rowid);
        } finally {
          db.sqlite.close();
        }
        await mkdir(path.dirname(old), { recursive: true });
        await writeFile(old, await sharp({ create: { width: 160, height: 120, channels: 3, background: '#808080' } }).webp().toBuffer());
      },
    });
    // It runs in the background, so the start does not wait for it.
    await vi.waitFor(() => expect(lines).toContain('Thumbnails: moved 1 into the store by checksum; 0 stay in their job folders (no checksum)'), { timeout: 10_000 });
    expect(existsSync(thumbStorePath(worker.configDir, 160, 'ab'.repeat(16)))).toBe(true);
    expect(existsSync(old)).toBe(false);
    expect(worker.db.select({ thumb: jobFiles.thumb }).from(jobFiles).where(eq(jobFiles.id, rowid)).get()).toEqual({ thumb: 160 });
  }, 20_000);

  it('hands the move of the old thumbnails a signal that the worker\'s stop fires', async () => {
    vi.mocked(moveOldThumbs).mockClear();
    const w = await startWorker();
    worker = w;
    const signal = vi.mocked(moveOldThumbs).mock.calls[0]?.[4];
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);

    await w.stop();
    worker = undefined;

    expect(signal?.aborted).toBe(true);
  }, 20_000);

  it('probes the work dir for case sensitivity once and tells the work-path builder', async () => {
    const lines: string[] = [];
    worker = await startWorker({ log: (line) => lines.push(line) });
    const work = path.join(worker.configDir, 'work');
    // The probe cleans up after itself.
    expect(await readdir(work)).toEqual([]);
    // The mode is what this file system really does, and the probe logs nothing when it works.
    await writeFile(path.join(work, '.Case-Check'), '');
    const actual = existsSync(path.join(work, '.case-check'));
    await rm(path.join(work, '.Case-Check'), { force: true });
    expect(isWorkDirCaseInsensitive()).toBe(actual);
    expect(lines.filter((line) => line.includes('case sensitivity'))).toEqual([]);
  }, 20_000);
});

describe('start-up sweep of partial copies after a forced shutdown', () => {
  const MEDIA = { server: 'jellyfin', url: 'http://jellyfin.lan:8096', api_key: 'k', library: 'Home' };

  /** A worker on `configDir` with no sources, started and stopped cleanly; `lines` collects its log. */
  async function startStop(configDir: string, lines: string[], configure?: (db: Db) => void): Promise<void> {
    const handle = await createWorker({ configDir, port: 0, log: (line) => lines.push(line), env: { TZ: 'UTC' }, sources: [] });
    configure?.(handle.db);
    await handle.stop(1000);
  }

  it('sweeps the Folder, Media server and Manifest roots when the last shutdown was forced, clears the marker, and sweeps nothing after a clean one', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'aim-crash-'));
    try {
      const configDir = path.join(base, 'config');
      const roots = [path.join(base, 'nas'), path.join(base, 'lib'), path.join(base, 'manifests')];
      const doc = {
        version: 1,
        general: { auto_import: false },
        exporters: [
          { id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: { root: roots[0] } },
          { id: 'lib', type: 'media_server', name: 'Lib', order: 1, enabled: true, config: { ...MEDIA, root: roots[1] } },
          { id: 'man', type: 'manifest', name: 'Man', order: 2, enabled: true, config: { root: roots[2] } },
        ],
      };
      // The first start stores the settings; it ends cleanly, so it leaves no marker.
      await startStop(configDir, [], (db) => {
        db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
      });
      expect(hasDirtyShutdown(configDir)).toBe(false);
      const leave = async (): Promise<string[]> => {
        const parts = roots.map((root) => partPathFor(path.join(root, 'sub', 'clip.mp4')));
        await Promise.all(parts.map(async (part) => {
          await mkdir(path.dirname(part), { recursive: true });
          await writeFile(part, 'half');
        }));
        return parts;
      };
      const remaining = async (): Promise<number> => (await Promise.all(roots.map((root) => readdir(path.join(root, 'sub'))))).flat().length;

      // No running job at the last stop and no marker: nothing is walked.
      await leave();
      const quiet: string[] = [];
      await startStop(configDir, quiet);
      expect(await remaining()).toBe(3);
      expect(quiet.filter((line) => line.includes('stale partial copy'))).toEqual([]);

      // A forced shutdown or a crash marked the data dir: the next start sweeps, whatever its jobs table says.
      markDirtyShutdown(configDir);
      const lines: string[] = [];
      await startStop(configDir, lines);
      expect(await remaining()).toBe(0);
      expect(lines.filter((line) => line.startsWith('Removed a stale partial copy'))).toHaveLength(3);
      expect(hasDirtyShutdown(configDir)).toBe(false);

      // The marker was spent: a leftover now stays until another forced end.
      await leave();
      await startStop(configDir, []);
      expect(await remaining()).toBe(3);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }, 60_000);

  it('keeps the marker, and leaves the files, while a root that must be mounted is not (an unmounted NAS looks empty), until a start finds it swept', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'aim-crash-'));
    try {
      const configDir = path.join(base, 'config');
      const nas = path.join(base, 'nas');
      const doc = (requireMountpoint: boolean) => ({
        version: 1,
        general: { auto_import: false },
        exporters: [{ id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: { root: nas, require_mountpoint: requireMountpoint } }],
      });
      const store = (requireMountpoint: boolean) => (db: Db) => {
        db.update(settings).set({ value: JSON.stringify(doc(requireMountpoint)) }).where(eq(settings.key, 'app')).run();
      };
      await startStop(configDir, [], store(true));
      const part = partPathFor(path.join(nas, 'clip.mp4'));
      await mkdir(nas, { recursive: true });
      await writeFile(part, 'half');
      markDirtyShutdown(configDir);

      // The folder exists but is no mount point: not swept, and the next start must look again.
      const first: string[] = [];
      await startStop(configDir, first);
      expect(existsSync(part)).toBe(true);
      expect(hasDirtyShutdown(configDir)).toBe(true);
      expect(first.some((line) => line.includes('1 folder could not be swept'))).toBe(true);

      // The operator stops asking for a mount point. That start still reads the old setting (the save lands once it is up), so the marker
      // stays; the start after it sweeps and spends the marker.
      await startStop(configDir, [], store(false));
      expect(hasDirtyShutdown(configDir)).toBe(true);
      await startStop(configDir, []);
      expect(existsSync(part)).toBe(false);
      expect(hasDirtyShutdown(configDir)).toBe(false);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('the job log prune on the health timer', () => {
  const DAY = 86_400_000;

  /**
   * A worker whose health interval never fires in the test (an hour) and whose health clock the test moves. The first check, at start,
   * records the day; a settings reload then runs the next check at once, so no real timer decides anything. `heard(line)` resolves when
   * the worker logs a line containing `text`.
   */
  async function workerOnTheHealthClock() {
    const lines: string[] = [];
    const waiting: Array<{ text: string; resolve: () => void }> = [];
    const clock = { offset: 0 };
    const hear = (line: string) => {
      lines.push(line);
      for (const w of waiting.filter((x) => line.includes(x.text))) w.resolve();
    };
    const heard = (text: string) => new Promise<void>((resolve) => waiting.push({ text, resolve }));
    const w = await startWorker({ log: hear, healthIntervalMs: 3_600_000, healthNow: () => new Date(Date.now() + clock.offset) });
    worker = w;
    w.db.insert(volumes).values({ id: 'gone' }).run();
    const add = (ago: number) => {
      const at = new Date(Date.now() - ago * DAY).toISOString();
      const job = w.db.insert(jobs).values({ volume_id: 'gone', status: 'done', started_at: at, finished_at: at }).returning().get();
      w.db.insert(jobLog).values({ job_id: job.id, ts: at, level: 'info', line: `job ${job.id}` }).run();
      return job.id;
    };
    const logged = (): Array<number | null> => w.db.select().from(jobLog).all().map((r) => r.job_id);
    return { w, lines, clock, heard, add, logged };
  }

  it('prunes again a day after start-up, by the health clock, and says how many', async () => {
    const { w, clock, heard, add, logged } = await workerOnTheHealthClock();
    // A job that finished 100 days ago, after the start-up prune had run, and one that finished just now.
    const old = add(100);
    const recent = add(1);
    const said = heard('1 job log lines older than 90 days pruned');
    clock.offset = DAY;
    w.settings.reload(); // the next health check, now
    await said;
    expect(logged()).toEqual([recent]);
    expect(logged()).not.toContain(old);
  }, 20_000);

  it('logs a prune that fails and goes on', async () => {
    const { w, lines, clock, heard, add, logged } = await workerOnTheHealthClock();
    const old = add(100);
    w.db.sqlite.exec("create trigger no_prune before delete on job_log begin select raise(abort, 'locked'); end");
    const said = heard('job log prune failed: ');
    clock.offset = DAY;
    w.settings.reload();
    await said;
    expect(lines.filter((l) => l.startsWith('job log prune failed: ') && l.includes('locked'))).toHaveLength(1);
    expect(logged()).toEqual([old]);
  }, 20_000);
});
