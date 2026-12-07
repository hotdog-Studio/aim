import { cp } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { setupServer } from 'msw/node';
import { jobFiles, jobLog, jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import { fakeEmbyFamily, fakePlex } from '../test/msw/media-server.ts';
import type { FakeMediaServer } from '../test/msw/media-server.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';

/**
 * The media-server exporter through the real importer (Task 115, R597): its `takes` follows its config, so a photo is
 * `skipped / not_taken` unless `photos` is on; the importer calls its `afterJob` once the files are copied, which rescans; and a
 * rescan that fails is one warning in the job log while the job stays a success.
 */

const BASE = 'http://jellyfin.importer.test:8096';
const KEY = 'importer-key';

/** The fixture card and one copy of it per case. */
const CARDS = ['basic', 'basic-photos', 'basic-refused', 'basic-plex-outside', 'basic-plex-inside'];

const msw = setupServer();
let worker: TestWorker;
let fake: FakeMediaServer;
let root = 0;

beforeAll(async () => {
  // The worker's own API is on loopback and the tests talk to it: only other addresses must be mocked.
  msw.listen({
    onUnhandledRequest: (request, print) => {
      if (!request.url.startsWith('http://127.0.0.1')) print.error();
    },
  });
  worker = await startWorker({
    fixtureCards: ['basic'],
    // One card a case: a file once imported is skipped as already imported.
    prepare: async (fakeDir) => {
      for (const copy of CARDS.slice(1)) await cp(path.join(fakeDir, 'basic'), path.join(fakeDir, copy), { recursive: true, preserveTimestamps: true });
    },
  });
  await worker.waitFor((s) => CARDS.every((n) => s.devices.some((d) => d.id === `fake-${n}` && d.state === 'waiting')), 15_000);
}, 60_000);

afterAll(async () => {
  msw.close();
  await worker?.stop();
});

beforeEach(() => {
  fake = fakeEmbyFamily(BASE, 'jellyfin', { key: KEY, libraries: [{ id: 'lib1', name: 'Home videos' }] });
});

afterEach(() => {
  msw.resetHandlers();
});

/** One media-server instance, copying under a fresh root, configured the way Settings saves it. */
function configure(extra: Record<string, unknown> = {}): string {
  root += 1;
  const dest = path.join(worker.configDir, `media-${root}`);
  const instance = {
    id: 'jelly',
    type: 'media_server',
    name: 'Jellyfin',
    enabled: true,
    order: 0,
    config: { server: 'jellyfin', url: BASE, api_key: KEY, library: 'lib1', root: dest, ...extra },
  };
  const doc = { version: 1, general: { auto_import: false, thumbnails: false }, exporters: [instance], notifiers: [] };
  worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
  worker.settings.reload();
  return dest;
}

async function importCard(card: string): Promise<JobRow> {
  const id = await worker.queue.enqueue(`fake-${card}`, 'manual', {});
  await worker.queue.drain();
  return worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
}

const statusByName = (jobId: number): Record<string, string> =>
  Object.fromEntries(
    worker.db
      .select()
      .from(jobFiles)
      .where(eq(jobFiles.job_id, jobId))
      .all()
      .map((f) => [path.posix.basename(f.relpath!), [f.status, f.reason].filter(Boolean).join('/')]),
  );

const warnings = (jobId: number): string[] =>
  worker.db
    .select()
    .from(jobLog)
    .where(eq(jobLog.job_id, jobId))
    .all()
    .filter((r) => r.level === 'warn')
    .map((r) => r.line!);

describe('a media-server instance in a job', { timeout: 15_000 }, () => { // whole-worker imports with a real exiftool under the lane's load (1.0 s measured)
  it('takes only the clip by default: the photos are skipped as not_taken, and the server is asked to rescan once', async () => {
    msw.use(...fake.handlers);
    configure();
    const job = await importCard('basic');

    const statuses = statusByName(job.id);
    expect([job.status, statuses['MOV00004.MP4'], statuses['DSC00001.JPG'], statuses['DSC00002.JPG']]).toEqual([
      'success',
      'imported',
      'skipped/not_taken',
      'skipped/not_taken',
    ]);
    expect(fake.calls.map((c) => [c.method, c.path])).toEqual([['POST', '/Items/lib1/Refresh']]);
    expect(warnings(job.id)).toEqual([]);
  });

  it('takes the photos too when asked, still with one rescan for the job', async () => {
    msw.use(...fake.handlers);
    configure({ photos: true });
    const job = await importCard('basic-photos');

    const statuses = statusByName(job.id);
    expect([job.status, statuses['MOV00004.MP4'], statuses['DSC00001.JPG']]).toEqual(['success', 'imported', 'imported']);
    expect(fake.rescans()).toHaveLength(1);
  });

  it('logs a rescan the server refuses as one warning and leaves the job a success with its files imported', async () => {
    msw.use(...fakeEmbyFamily(BASE, 'jellyfin', { key: KEY, libraries: [], rescanStatus: 500 }).handlers);
    configure();
    const job = await importCard('basic-refused');

    expect([job.status, statusByName(job.id)['MOV00004.MP4']]).toEqual(['success', 'imported']);
    expect(warnings(job.id)).toEqual(['Jellyfin rescan of lib1 failed: HTTP 500 Internal Server Error']);
  });
});

describe('a Plex instance in a job (Task 135)', () => {
  const PLEX = 'http://plex.importer.test:32400';
  const plex = { server: 'plex', url: PLEX, library: '7' };

  it('warns once in the job log that the folder is outside the library, lists the sections once, and still scans', async () => {
    const plexFake = fakePlex(PLEX, { key: KEY, libraries: [{ id: '7', name: 'Home videos', paths: ['/data/photos'] }] });
    msw.use(...plexFake.handlers);
    configure(plex);
    const job = await importCard('basic-plex-outside');

    expect([job.status, statusByName(job.id)['MOV00004.MP4']]).toEqual(['success', 'imported']);
    expect(warnings(job.id)).toHaveLength(1);
    expect(warnings(job.id)[0]).toMatch(/^The folder .+ is not one of the library's folders \(\/data\/photos\): Plex will not index it$/);
    expect(plexFake.listings()).toHaveLength(1);
    expect(plexFake.rescans()).toHaveLength(1);
    expect(plexFake.calls[0]!.path).toBe('/library/sections');
  });

  it('logs nothing when the folder is one the library indexes', async () => {
    const dest = configure(plex);
    const plexFake = fakePlex(PLEX, { key: KEY, libraries: [{ id: '7', name: 'Home videos', paths: [dest] }] });
    msw.use(...plexFake.handlers);
    const job = await importCard('basic-plex-inside');

    expect([job.status, warnings(job.id)]).toEqual(['success', []]);
    expect([plexFake.listings().length, plexFake.rescans().length]).toEqual([1, 1]);
  });
});
