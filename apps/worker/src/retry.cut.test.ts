import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { jobFiles, jobs } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { ExporterType, MediaFile } from '@aim/core/plugins';
import { writeTinyJpeg } from '../../../test/helpers/media.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { folderExporter } from './exporters/folder.ts';
import type { FolderConfigSchema } from './exporters/folder.ts';
import { requestRetry } from './retry.ts';

/** R838: a retry cut short by a Cancel leaves the files it never reached retryable, from that retry, for the instances it meant. */

const DCIM = 'DCIM/100MSDCF';
const NAMES = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.JPG'];

describe('a retry that was cancelled mid-way', () => {
  let worker: TestWorker;
  let deps: Parameters<typeof requestRetry>[0];
  const mode = { failAll: false, cancelAfterFirst: false };
  const nasCalls: Array<{ jobId: number; files: string[] }> = [];
  const backupCalls: Array<{ jobId: number; files: string[] }> = [];

  /** The folder exporter, recording each call. */
  const spyFolder: ExporterType<typeof FolderConfigSchema> = {
    ...folderExporter,
    typeId: 'cut-folder',
    create: (id, config) => {
      const inner = folderExporter.create(id, config);
      return {
        ...inner,
        export: async function* (files, ctx) {
          nasCalls.push({ jobId: ctx.jobId, files: files.map((f) => path.posix.basename(f.relpath)) });
          yield* inner.export(files, ctx);
        },
      };
    },
  };

  /** A backup that fails every file while `failAll`, and cancels its own job after the first file while `cancelAfterFirst`. */
  const backup: ExporterType = {
    pluginKind: 'exporter',
    typeId: 'cut-backup',
    displayName: 'Cut backup',
    config: z.object({}),
    create: () => ({
      validate: async () => [],
      export: async function* (files: MediaFile[], ctx) {
        backupCalls.push({ jobId: ctx.jobId, files: files.map((f) => path.posix.basename(f.relpath)) });
        for (const file of files) {
          if (mode.failAll) {
            yield { file, status: 'failed' as const, error: 'backup disk full' };
            continue;
          }
          yield { file, status: 'done' as const, location: `backup:${file.relpath}` };
          if (mode.cancelAfterFirst) {
            await worker.queue.cancel(ctx.jobId);
            return;
          }
        }
      },
    }),
  };

  const jobOf = (id: number): JobRow => worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
  const statusesOf = (id: number): Record<string, string | null> =>
    Object.fromEntries(worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, id)).all().map((f) => [path.posix.basename(f.relpath ?? ''), f.status]));

  async function retried(id: number): Promise<JobRow> {
    nasCalls.length = 0;
    backupCalls.length = 0;
    const next = await requestRetry(deps, id);
    await worker.queue.drain();
    return jobOf(next);
  }

  beforeAll(async () => {
    worker = await startWorker({
      prepare: async (fakeDir) => {
        const dir = path.join(fakeDir, 'cut', ...DCIM.split('/'));
        await mkdir(dir, { recursive: true });
        for (const [i, name] of NAMES.entries()) {
          await writeTinyJpeg(path.join(dir, name), { DateTimeOriginal: `2026:10:23 14:30:0${i + 1}` }); // NOSONAR S9382 fixture setup, three small files in turn
        }
      },
    });
    worker.plugins.register(spyFolder);
    worker.plugins.register(backup);
    deps = { db: worker.db, devices: worker.devices, queue: worker.queue };
    worker.writeSettings({
      version: 1,
      general: { auto_import: false },
      exporters: [
        { id: 'nas', type: 'cut-folder', name: 'NAS', order: 0, enabled: true, config: { root: path.join(worker.configDir, 'nas') } },
        { id: 'backup', type: 'cut-backup', name: 'Backup', order: 1, enabled: true, config: {} },
      ],
    });
    await worker.waitFor((s) => s.devices.some((d) => d.id === 'fake-cut' && d.state === 'waiting'), 15_000);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it('is retried from the cut retry: only the files it did not reach go, to the instance that retry meant, and the older jobs say "Retried as #N"', async () => {
    mode.failAll = true;
    const id = await worker.queue.enqueue('fake-cut', 'manual');
    await worker.queue.drain();
    mode.failAll = false;
    const original = jobOf(id);
    expect(original.status).toBe('partial');

    // The retry lands the first file at the backup, then the user cancels it.
    mode.cancelAfterFirst = true;
    const cut = await retried(original.id);
    mode.cancelAfterFirst = false;
    expect(cut).toMatchObject({ status: 'cancelled', retry_of: original.id });
    expect(Object.values(statusesOf(cut.id)).toSorted((a, b) => (a ?? '').localeCompare(b ?? ''))).toEqual(['cancelled', 'cancelled', 'imported']);
    await expect(requestRetry(deps, original.id)).rejects.toThrow(`Retried as #${cut.id}`);

    const again = await retried(cut.id);

    expect(again).toMatchObject({ status: 'success', retry_of: cut.id });
    // The two files the cut retry never reached, at the backup only: the nas had them since the first import.
    expect(backupCalls).toEqual([{ jobId: again.id, files: ['DSC00002.JPG', 'DSC00003.JPG'] }]);
    expect(nasCalls).toEqual([]);
    await expect(requestRetry(deps, original.id)).rejects.toThrow(`Retried as #${again.id}`);
    await expect(requestRetry(deps, cut.id)).rejects.toThrow(`Retried as #${again.id}`);
  }, 30_000);
});
