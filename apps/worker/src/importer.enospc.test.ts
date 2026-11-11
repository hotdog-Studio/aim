import fs from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { exportResults, jobFiles, jobs } from '@aim/core/db';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';

/**
 * SC-08 (Task 170), the job's half: the pre-check passed, then the destination filled while one file was being written (the
 * write stream fails with ENOSPC). The file fails with the destination's error and its `.part` goes, the other files land, the
 * job is `partial`, and a Retry made once there is room lands the file and ends `success`. The exporter's half (the error is no
 * `read error:`, the next file is attempted) is in `exporters/folder.enospc.test.ts`; the loop lane's real vfat image is the
 * kernel's ENOSPC.
 */

const BASIC = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.ARW', 'DSC00003.JPG', 'MOV00004.MP4'];

/** Every file under `root` as sorted POSIX paths relative to it (hidden ones included); [] when it is not there. */
async function tree(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort((a, b) => a.localeCompare(b));
}

describe('a destination that fills while a file is written, through the worker (SC-08)', () => {
  let worker: TestWorker;
  let nas: string;

  beforeAll(async () => {
    worker = await startWorker({ fixtureCards: ['basic'] });
    nas = path.join(worker.configDir, 'nas');
    worker.writeSettings({
      version: 1,
      general: { auto_import: false },
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: { root: nas } }],
    });
    await worker.waitFor((s) => s.devices.some((d) => d.id === 'fake-basic' && d.state === 'waiting'), 15_000);
  }, 60_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await worker?.stop();
  });

  it('SC-08: ends partial with the file failed, no .part left, the others landed; a Retry with room lands it', { timeout: 30_000 }, async () => {
    const create = fs.createWriteStream;
    const spy = vi.spyOn(fs, 'createWriteStream').mockImplementation((file, options) => {
      const stream = create(file, options);
      if (!String(file).includes('DSC00002')) return stream;
      // The disk filled under another writer: this file's first write fails.
      stream.write = (() => {
        stream.destroy(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', errno: -28, syscall: 'write' }));
        return false;
      }) as typeof stream.write;
      return stream;
    });

    const id = await worker.queue.enqueue('fake-basic', 'manual', {});
    await worker.queue.drain();
    const job = worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;

    expect(spy.mock.calls.some(([file]) => String(file).includes('DSC00002'))).toBe(true);
    expect(job).toMatchObject({ status: 'partial', files_done: 4, files_failed: 1, files_partial: 0 });
    const row = worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, id)).all().find((f) => f.relpath?.endsWith('DSC00002.JPG'))!;
    const result = worker.db.select().from(exportResults).where(eq(exportResults.file_rowid, row.id)).get()!;
    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/ENOSPC/);
    expect(result.error).not.toMatch(/^read error/);
    // Nothing of the failed file is left, not even its hidden `.part`; the four others landed.
    expect(await tree(nas)).toEqual(BASIC.filter((n) => n !== 'DSC00002.JPG').map((n) => `2026/2026-10-23/${n}`));

    // Room again: the failed file is retried, and only it.
    vi.restoreAllMocks();
    const res = await worker.post(`/jobs/${id}/retry`);
    expect(res.status).toBe(202);
    await worker.queue.drain();
    const retry = worker.db.select().from(jobs).where(eq(jobs.id, ((await res.json()) as { job_id: number }).job_id)).get()!;
    expect(retry).toMatchObject({ status: 'success', files_done: 1 });
    expect(await tree(nas)).toEqual(BASIC.map((n) => `2026/2026-10-23/${n}`));
  });
});
