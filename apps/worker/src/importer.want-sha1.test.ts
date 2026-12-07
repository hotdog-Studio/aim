import path from 'node:path';
import { eq } from 'drizzle-orm';
import { importedFileExporters, importedFiles, jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { ExporterType, MediaFile } from '@aim/core/plugins';
import { z } from 'zod';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';

/**
 * SHA-1 is computed (`ExportContext.wantSha1`, the Folder exporter's extra digest over bytes it streams anyway) only when an
 * ENABLED instance's type declares `wantsSha1: true` (R657): a type that reads `file.sha1` says so, and one that does not no longer
 * turns it on merely by producing no local copy.
 */

let worker: TestWorker;
/** The `wantSha1` each probe instance's export context carried in the latest job. */
const seen = new Map<string, boolean>();

function probe(typeId: string, extra: Partial<Pick<ExporterType, 'wantsSha1' | 'producesLocalCopy'>> = {}): ExporterType<z.ZodObject<Record<string, never>>> {
  return {
    pluginKind: 'exporter',
    typeId,
    displayName: typeId,
    config: z.object({}),
    ...extra,
    create: (id) => ({
      validate: async () => [],
      export: async function* (files: MediaFile[], ctx) {
        seen.set(id, ctx.wantSha1);
        for (const file of files) yield { file, status: 'done' as const, location: `probe://${id}/${path.posix.basename(file.relpath)}`, verified: true };
      },
    }),
  };
}

/** Imports the fake card afresh (what an earlier call imported is forgotten) with `instances` (id, type, enabled) configured. */
async function importWith(instances: Array<[id: string, type: string, enabled?: boolean]>): Promise<JobRow> {
  const doc = {
    version: 1,
    general: { auto_import: false, thumbnails: false },
    exporters: instances.map(([id, type, enabled], order) => ({ id, type, name: id, enabled: enabled ?? true, order, config: {} })),
  };
  worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
  worker.settings.reload();
  seen.clear();
  worker.db.delete(importedFileExporters).run();
  worker.db.delete(importedFiles).run();
  const id = await worker.queue.enqueue('fake-basic', 'manual', {});
  await worker.queue.drain();
  return worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
}

beforeAll(async () => {
  worker = await startWorker({ fixtureCards: ['basic'] });
  worker.plugins.register(probe('probe-plain'));
  worker.plugins.register(probe('probe-local', { producesLocalCopy: true }));
  worker.plugins.register(probe('probe-sha1', { wantsSha1: true }));
  await worker.waitFor((s) => s.devices.some((d) => d.id === 'fake-basic' && d.state === 'waiting'), 15_000);
}, 60_000);

afterAll(async () => {
  await worker?.stop();
});

describe('the sha1 rule (R657)', { timeout: 15_000 }, () => { // whole-worker imports with a real exiftool under the lane's load (0.9 s measured)
  it('is on for every instance of a job when one enabled instance declares wantsSha1', async () => {
    const job = await importWith([['plain', 'probe-plain'], ['reader', 'probe-sha1']]);
    expect(job.status).toBe('success');
    expect(Object.fromEntries(seen)).toEqual({ plain: true, reader: true });
  });

  it('is off when no instance declares it, though none of them produces a local copy', async () => {
    const job = await importWith([['plain', 'probe-plain'], ['local', 'probe-local']]);
    expect(job.status).toBe('success');
    expect(Object.fromEntries(seen)).toEqual({ plain: false, local: false });
  });

  it('is off when the declaring instance is disabled', async () => {
    const job = await importWith([['plain', 'probe-plain'], ['reader', 'probe-sha1', false]]);
    expect(job.status).toBe('success');
    expect(Object.fromEntries(seen)).toEqual({ plain: false });
  });
});
