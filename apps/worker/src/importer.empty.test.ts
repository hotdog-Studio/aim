import path from 'node:path';
import { count, eq } from 'drizzle-orm';
import { exportResults, importedFileExporters, importedFiles, jobFiles, jobLog, jobs, notificationLog, notifications } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { AimEvent } from '@aim/core/events';
import type { NotifyMessage } from '@aim/core/plugins';
import { z } from 'zod';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { NOTHING_NEW_MESSAGE } from './importer/empty.ts';

/**
 * A check that finds nothing leaves no job (Task w10empty): the card was scanned, every file on it was imported before, and nothing
 * failed. The row exists while the scan runs and is removed at the finish, with everything that hangs on it, and with no
 * notification of any kind.
 */
describe('an import that finds nothing', { timeout: 30_000 }, () => {
  let worker: TestWorker;
  const sent: NotifyMessage[] = [];
  const events: AimEvent[] = [];

  const importCard = async (volumeId = 'fake-basic', trigger: 'manual' | 'auto' = 'manual'): Promise<number> => {
    const id = await worker.queue.enqueue(volumeId, trigger, {});
    await worker.queue.drain();
    return id;
  };
  const jobRow = (id: number): JobRow | undefined => worker.db.select().from(jobs).where(eq(jobs.id, id)).get();
  const rowsOf = (table: typeof jobFiles | typeof jobLog | typeof exportResults | typeof notifications | typeof notificationLog, id: number): number => {
    const column = table === notifications || table === notificationLog || table === jobLog || table === jobFiles || table === exportResults ? table.job_id : jobFiles.job_id;
    return worker.db.select({ n: count() }).from(table).where(eq(column, id)).get()?.n ?? 0;
  };
  const indexSize = (): number => (worker.db.select({ n: count() }).from(importedFiles).get()?.n ?? 0) + (worker.db.select({ n: count() }).from(importedFileExporters).get()?.n ?? 0);

  beforeAll(async () => {
    worker = await startWorker({ fixtureCards: ['basic'], env: { AIM_AUTO_IMPORT: '0' } });
    worker.plugins.register({
      pluginKind: 'notifier',
      typeId: 'recorder',
      displayName: 'Recorder',
      config: z.object({}),
      create: () => ({
        validate: async () => [],
        test: async () => ({ ok: true, message: 'ok' }),
        send: async (msg) => {
          sent.push(msg);
        },
      }),
    });
    worker.writeSettings({
      version: 1,
      general: { auto_import: false },
      exporters: [{ enabled: true, id: 'nas', type: 'folder', name: 'NAS', order: 0, config: { root: path.join(worker.configDir, 'nas') } }],
      notifiers: [{ id: 'phone', type: 'recorder', name: 'Phone', events: ['job.finished', 'job.problem', 'system.error'] }],
    });
    await worker.waitFor((s) => s.devices.some((d) => d.id === 'fake-basic' && d.state === 'waiting'), 15_000);
    worker.bus.on((e) => events.push(e));
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it('leaves no job, no rows, no log and no notification, and the dedupe index as it was', async () => {
    const first = await importCard();
    expect(jobRow(first)).toMatchObject({ status: 'success' });
    await worker.notify.drain();
    expect(sent.map((m) => m.event.name)).toEqual(['job.finished']);
    const indexed = indexSize();
    expect(indexed).toBeGreaterThan(0);
    const unread = worker.db.select({ n: count() }).from(notifications).get()?.n;
    sent.length = 0;
    events.length = 0;

    const second = await importCard();

    expect(second).toBeGreaterThan(first);
    expect(jobRow(second)).toBeUndefined();
    expect(rowsOf(jobFiles, second)).toBe(0);
    expect(rowsOf(exportResults, second)).toBe(0);
    expect(rowsOf(jobLog, second)).toBe(0);
    expect(rowsOf(notifications, second)).toBe(0);
    expect(rowsOf(notificationLog, second)).toBe(0);
    expect(worker.db.select({ n: count() }).from(notifications).get()?.n).toBe(unread);
    await worker.notify.drain();
    expect(sent).toEqual([]);
    expect(indexSize()).toBe(indexed);
    // The first job is history as it was.
    expect(jobRow(first)).toMatchObject({ status: 'success', files_done: 5 });
    expect(rowsOf(jobFiles, first)).toBeGreaterThan(0);
  });

  it('is shown while the scan runs, and its end is the one terminal event the pages already drop a job on', async () => {
    events.length = 0;
    const id = await importCard();
    const ofJob = events.flatMap((e) => (e.type === 'job' && e.job.id === id ? [e.job.status] : []));
    expect(ofJob[0]).toBe('queued');
    expect(ofJob).toContain('running');
    expect(ofJob.at(-1)).toBe('success');
    expect((await worker.state()).jobs.map((j) => j.id)).not.toContain(id);
    expect(events.some((e) => e.type === 'notification')).toBe(false);
  });

  it('tells the card row it was checked, with the file count the scan found', async () => {
    await importCard();
    const device = (await worker.state()).devices.find((d) => d.id === 'fake-basic');
    expect(device).toMatchObject({ state: 'done', newFiles: 0, message: NOTHING_NEW_MESSAGE });
    expect(device?.jobId).toBeUndefined();
  });

  it('never gives the removed job its number to the next one', async () => {
    const removed = await importCard();
    const next = await importCard();
    expect(jobRow(removed)).toBeUndefined();
    expect(next).toBeGreaterThan(removed);
  });

  it('keeps a job that failed', async () => {
    worker.writeSettings({ version: 1, general: { auto_import: false }, exporters: [], notifiers: [] });
    const id = await importCard();
    expect(jobRow(id)).toMatchObject({ status: 'failed', message: 'No exporters enabled' });
    worker.writeSettings({
      version: 1,
      general: { auto_import: false },
      exporters: [{ enabled: true, id: 'nas', type: 'folder', name: 'NAS', order: 0, config: { root: path.join(worker.configDir, 'nas') } }],
      notifiers: [{ id: 'phone', type: 'recorder', name: 'Phone', events: ['job.finished', 'job.problem', 'system.error'] }],
    });
  });

  it('keeps a job a person cancelled while it was queued', async () => {
    const id = await worker.queue.enqueue('fake-basic', 'manual', {});
    await worker.queue.cancel(id);
    await worker.queue.drain();
    expect(jobRow(id)).toMatchObject({ status: 'cancelled' });
  });
});
