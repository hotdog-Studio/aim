import path from 'node:path';
import { count, eq } from 'drizzle-orm';
import { jobLog, jobs } from '@aim/core/db';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';

// A line written after a removed job's finish has no job log to go to (Task w10empty): the work folder that cannot be removed at the end of the run,
// which the importer warns of after the finish, is the one such line a run itself writes.
const fs = vi.hoisted(() => ({ failRemoval: false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    rm: (target: Parameters<typeof original.rm>[0], options?: Parameters<typeof original.rm>[1]) =>
      fs.failRemoval && /[\\/]work[\\/]\d+$/.test(String(target)) ? Promise.reject(new Error('the folder is in use')) : original.rm(target, options),
  };
});

let worker: TestWorker;
const workerLog: string[] = [];

beforeAll(async () => {
  worker = await startWorker({ fixtureCards: ['basic'], env: { AIM_AUTO_IMPORT: '0' }, log: (line) => workerLog.push(line) });
  worker.writeSettings({
    version: 1,
    general: { auto_import: false },
    exporters: [{ enabled: true, id: 'nas', type: 'folder', name: 'NAS', order: 0, config: { root: path.join(worker.configDir, 'nas') } }],
    notifiers: [],
  });
  await worker.waitFor((s) => s.devices.some((d) => d.id === 'fake-basic' && d.state === 'waiting'), 15_000);
}, 60_000);

afterAll(async () => {
  fs.failRemoval = false;
  await worker?.stop();
});

const importCard = async (): Promise<number> => {
  const id = await worker.queue.enqueue('fake-basic', 'manual', {});
  await worker.queue.drain();
  return id;
};

describe('a line written after the finish of a job that found nothing', () => {
  it('goes to the worker log, and no row of the job log names the job that is gone', async () => {
    await importCard();
    fs.failRemoval = true;
    const id = await importCard();
    fs.failRemoval = false;
    expect(worker.db.select().from(jobs).where(eq(jobs.id, id)).get()).toBeUndefined();
    expect(worker.db.select({ n: count() }).from(jobLog).where(eq(jobLog.job_id, id)).get()?.n).toBe(0);
    expect(workerLog.filter((l) => l.includes(`Job ${id}`) && l.includes('Could not remove') && l.includes('the folder is in use'))).toHaveLength(1);
  });

  it('stays in the log of a job that was kept', async () => {
    worker.writeSettings({ version: 1, general: { auto_import: false }, exporters: [], notifiers: [] });
    fs.failRemoval = true;
    const id = await importCard();
    fs.failRemoval = false;
    expect(worker.db.select({ n: count() }).from(jobLog).where(eq(jobLog.job_id, id)).get()?.n).toBeGreaterThan(0);
    expect(worker.db.select().from(jobLog).where(eq(jobLog.job_id, id)).all().map((l) => l.line ?? '')).toContainEqual(expect.stringContaining('Could not remove'));
  });
});
