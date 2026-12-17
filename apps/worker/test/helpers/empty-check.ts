import { eq } from 'drizzle-orm';
import { jobFiles, jobLog, jobs } from '@aim/core/db';
import type { TestWorker } from '../harness.ts';

/**
 * A manual import of a card with nothing new leaves no job (Task w10empty): the number the job was given, and how many rows of it are left over
 * the job, its files and its log; `0` is a job that is gone with everything that hung on it.
 */
export async function importFindingNothing(worker: TestWorker, volumeId: string): Promise<{ id: number; left: number }> {
  const id = await worker.queue.enqueue(volumeId, 'manual', {});
  await worker.queue.drain();
  const { db } = worker;
  const left = db.select().from(jobs).where(eq(jobs.id, id)).all().length + db.select().from(jobFiles).where(eq(jobFiles.job_id, id)).all().length + db.select().from(jobLog).where(eq(jobLog.job_id, id)).all().length;
  return { id, left };
}
