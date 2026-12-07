import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { ExporterType, MediaFile, TransformerType } from '@aim/core/plugins';
import { z } from 'zod';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';

/**
 * The bytes an instance is told it will move (`ExportContext.bytesTotal`, the free-space check's figure) count the `.xmp` a
 * transform made for a file when the exporter sends it with the asset though it has no `sidecars` option (Immich's `sidecarData`),
 * and count none for an exporter that has neither (291).
 */

const XMP_BYTES = 37;

let worker: TestWorker;
/** The `bytesTotal` each probe instance's export context carried. */
const totals = new Map<string, number>();

function probe(typeId: string, extra: Partial<Pick<ExporterType, 'sendsDerivedXmp'>> = {}): ExporterType<z.ZodObject<Record<string, never>>> {
  return {
    pluginKind: 'exporter',
    typeId,
    displayName: typeId,
    config: z.object({}),
    ...extra,
    create: (id) => ({
      validate: async () => [],
      export: async function* (files: MediaFile[], ctx) {
        totals.set(id, ctx.bytesTotal);
        for (const file of files) yield { file, status: 'done' as const, location: `probe://${id}/${path.posix.basename(file.relpath)}`, verified: true };
      },
    }),
  };
}

/** A transform that makes one `.xmp` sidecar for every file it is given. */
const stamps: TransformerType = {
  pluginKind: 'transformer',
  typeId: 'stamps',
  displayName: 'Stamps',
  config: z.object({}),
  create: (id) => ({
    transform: async function* (files, ctx) {
      for (const file of files) {
        const out = path.join(ctx.workDir, `${id}-${path.basename(file.relpath)}.xmp`);
        await mkdir(ctx.workDir, { recursive: true });
        await writeFile(out, 'x'.repeat(XMP_BYTES));
        yield { path: out, role: 'sidecar' } as unknown as MediaFile;
      }
    },
  }),
};

async function importCard(volumeId: string): Promise<JobRow> {
  const id = await worker.queue.enqueue(volumeId, 'manual', {});
  await worker.queue.drain();
  return worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
}

beforeAll(async () => {
  worker = await startWorker({ fixtureCards: ['basic'] });
  worker.plugins.register(probe('probe-plain'));
  worker.plugins.register(probe('probe-xmp', { sendsDerivedXmp: true }));
  worker.plugins.register(stamps);
  await worker.waitFor((s) => s.devices.some((d) => d.id === 'fake-basic' && d.state === 'waiting'), 15_000);
}, 60_000);

afterAll(async () => {
  await worker?.stop();
});

describe('the bytes an exporter owes for the sidecars a transform made (291)', { timeout: 15_000 }, () => { // a whole-worker import with a real exiftool under the lane's load (1.1 s measured)
  it('count the .xmp of an exporter that sends it as sidecar data, and none for one that neither copies nor sends sidecars', async () => {
    const doc = {
      version: 1,
      general: { auto_import: false, thumbnails: false },
      exporters: [
        { id: 'plain', type: 'probe-plain', name: 'plain', enabled: true, order: 0, config: {} },
        { id: 'sends', type: 'probe-xmp', name: 'sends', enabled: true, order: 1, config: {} },
      ],
      transforms: [{ id: 'stamp', type: 'stamps', name: 'stamp', enabled: true, order: 0, config: {} }],
    };
    worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    worker.settings.reload();
    const job = await importCard('fake-basic');
    expect(job.status).toBe('success');
    const files = job.files_total ?? 0;
    expect(files).toBeGreaterThan(0);
    expect((totals.get('sends') ?? 0) - (totals.get('plain') ?? 0)).toBe(files * XMP_BYTES);
  });
});
