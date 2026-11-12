import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { JobView } from '@aim/core/events';
import type { ExporterType, ExportContext, FileResult, MediaFile, TransformerType } from '@aim/core/plugins';
import { describeExporter } from '../../test/contract/describeExporter.ts';
import type { ExporterFixture } from '../../test/contract/describeExporter.ts';
import { describeTransformer } from '../../test/contract/describeTransformer.ts';
import type { TransformerFixture } from '../../test/contract/describeTransformer.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import { startWorker } from '../../test/harness.ts';
import type { TestWorker } from '../../test/harness.ts';
import { loadDropIns } from './load.ts';
import { PluginRegistry } from './registry.ts';

// The two drop-ins that hold a transient phase (Task 178, SH-07): `slow-transform` holds `transforming`, `slow-upload-exporter`
// (no local copy) holds `uploading`. slow-exporter.test.ts covers `copying`.
const PLUGINS = fileURLToPath(new URL('../../test/fixtures/plugins', import.meta.url));
const NAMES = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.JPG'];

/** Every context a case made, cancelled after it: a case that fails inside a 10 s wait must not leave the fixture's interval running. */
const contexts: Array<{ cancel(): void }> = [];
afterEach(() => {
  for (const ctx of contexts.splice(0)) ctx.cancel();
});

async function loaded(): Promise<PluginRegistry> {
  const reg = new PluginRegistry();
  await loadDropIns(PLUGINS, reg);
  return reg;
}

async function slowTransform(): Promise<TransformerType> {
  const type = (await loaded()).transformers.get('slow-transform');
  if (type === undefined) throw new Error('slow-transform.mjs did not load as a drop-in transformer');
  return type;
}

async function slowUpload(): Promise<ExporterType> {
  const type = (await loaded()).exporters.get('slow-upload-exporter');
  if (type === undefined) throw new Error('slow-upload-exporter.mjs did not load as a drop-in exporter');
  return type;
}

/** Three photo files in a temp card, readable until a test breaks one. */
async function cardFiles(): Promise<{ card: string; files: MediaFile[] }> {
  const card = await mkdtemp(path.join(tmpdir(), 'aim-slow-fixture-card-'));
  const files: MediaFile[] = await Promise.all(
    NAMES.map(async (name, i) => {
      const relpath = `DCIM/100MSDCF/${name}`;
      const file = path.join(card, ...relpath.split('/'));
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, Buffer.alloc(100 + i, i));
      return { path: file, relpath, size: (await stat(file)).size, mtime: 0, kind: 'photo', fileRowId: i + 1 };
    }),
  );
  return { card, files };
}

async function transformFixture(delayMs: number): Promise<TransformerFixture> {
  const { card, files } = await cardFiles();
  const ctx = makeTestContext();
  contexts.push(ctx);
  return {
    type: await slowTransform(),
    config: { delay_ms: delayMs },
    files,
    ctx,
    teardown: async () => {
      await Promise.all([rm(card, { recursive: true, force: true }), ctx.cleanup()]);
    },
    breakFile: (f) => rm(f.path, { force: true }),
  };
}

async function uploadFixture(delayMs: number): Promise<ExporterFixture> {
  const { card, files } = await cardFiles();
  const ctx = makeTestContext();
  contexts.push(ctx);
  return {
    type: await slowUpload(),
    config: { delay_ms: delayMs },
    files,
    ctx,
    teardown: async () => {
      await Promise.all([rm(card, { recursive: true, force: true }), ctx.cleanup()]);
    },
    breakFile: (f) => rm(f.path, { force: true }),
  };
}

/**
 * Both fixtures call `ctx.progress(0, relpath)` just before they start a file's wait. This records every such call in `events` and
 * returns a promise for the first one, so a test can cancel once the fixture has entered its wait instead of on a timer, and can assert
 * the order of what happened rather than how long it took.
 */
function watchWaits(ctx: Pick<ExportContext, 'progress'>, events: string[]): { entered: Promise<void>; sinceWait(): number } {
  const { promise: entered, resolve } = Promise.withResolvers<void>();
  const progress = ctx.progress.bind(ctx);
  let waitStarted = performance.now();
  ctx.progress = (bytes, currentFile) => {
    progress(bytes, currentFile);
    if (bytes === 0) {
      waitStarted = performance.now();
      events.push(`wait ${String(currentFile)}`);
      resolve();
    }
  };
  return { entered, sinceWait: () => performance.now() - waitStarted };
}

/**
 * The least a wait of `DELAY_MS` may be seen to last, by the monotonic clock: the fixture's own clock and this one may differ by a
 * millisecond or two. Only a lower bound is asserted, which a slow machine cannot break; a fixture whose wait returned at once would.
 */
const DELAY_MS = 60;
const WAIT_AT_LEAST_MS = DELAY_MS - 5;

describeTransformer('slow-transform (the demo drop-in fixture)', () => transformFixture(5));
describeExporter('slow-upload-exporter (the demo drop-in fixture)', () => uploadFixture(5));

describe('the slow-transform drop-in', () => {
  it('waits delay_ms before each file and yields it, then a copy as the "slow" variant in the work dir', async () => {
    const fixture = await transformFixture(DELAY_MS);
    try {
      const transformer = fixture.type.create('slow', fixture.type.config.parse(fixture.config));
      const events: string[] = [];
      const { sinceWait } = watchWaits(fixture.ctx, events);
      const waited: number[] = [];
      const out: Array<Partial<MediaFile>> = [];
      for await (const f of transformer.transform(fixture.files, fixture.ctx)) {
        const yielded = f as Partial<MediaFile>;
        if (yielded.variant !== 'slow') waited.push(sinceWait());
        events.push(`yield ${yielded.relpath}${yielded.variant === 'slow' ? ' (slow)' : ''}`);
        out.push(yielded);
      }
      // Each file's wait comes before that file's yields, and a file's yields come before the next file's wait.
      expect(events).toEqual(NAMES.flatMap((n) => [`wait DCIM/100MSDCF/${n}`, `yield DCIM/100MSDCF/${n}`, `yield DCIM/100MSDCF/${n} (slow)`]));
      // Each file was held for delay_ms before it came back.
      expect(waited).toHaveLength(NAMES.length);
      for (const ms of waited) expect(ms).toBeGreaterThanOrEqual(WAIT_AT_LEAST_MS);
      const derived = out.filter((f) => f.variant === 'slow');
      expect(out).toHaveLength(6);
      expect(derived.map((f) => [f.relpath, path.basename(String(f.path))])).toEqual(NAMES.map((n) => [`DCIM/100MSDCF/${n}`, `DCIM_100MSDCF_${n.replace('.JPG', '.slow.JPG')}`]));
      expect((await readFile(String(derived[0]!.path))).length).toBe(100);
    } finally {
      await fixture.teardown();
    }
  });

  // Two files of one name in different folders (every camera repeats IMG_0001) must not share a derived file, or the second overwrites the
  // first's (the C4-02 shape): the derived file is named by the card path.
  it('keeps the derived files of two files with one name in different folders apart', async () => {
    const fixture = await transformFixture(0);
    try {
      const [a, b] = fixture.files.slice(0, 2).map((f, i) => ({ ...f, relpath: `DCIM/10${i}CANON/IMG_0001.JPG` }));
      const transformer = fixture.type.create('slow', fixture.type.config.parse(fixture.config));
      const derived: Array<Partial<MediaFile>> = [];
      for await (const f of transformer.transform([a!, b!], fixture.ctx)) if ((f as Partial<MediaFile>).variant === 'slow') derived.push(f as Partial<MediaFile>);
      expect(derived.map((f) => f.relpath)).toEqual(['DCIM/100CANON/IMG_0001.JPG', 'DCIM/101CANON/IMG_0001.JPG']);
      const paths = derived.map((f) => String(f.path));
      expect(new Set(paths).size).toBe(2);
      expect(paths.map((f) => path.basename(f))).toEqual(['DCIM_100CANON_IMG_0001.slow.JPG', 'DCIM_101CANON_IMG_0001.slow.JPG']);
      expect(await Promise.all(paths.map((f) => readFile(f)))).toHaveLength(2);
    } finally {
      await fixture.teardown();
    }
  });

  it('ends its wait as soon as the job is cancelled, and yields nothing', async () => {
    const fixture = await transformFixture(10_000);
    try {
      const transformer = fixture.type.create('slow', fixture.type.config.parse(fixture.config));
      const events: string[] = [];
      const { entered } = watchWaits(fixture.ctx, events);
      const run = (async () => {
        const out: unknown[] = [];
        for await (const f of transformer.transform(fixture.files, fixture.ctx)) out.push(f);
        events.push('returned');
        return out;
      })();
      await entered;
      events.push('cancel');
      fixture.ctx.cancel();
      // The wait is 10 s: the run can only end because of the cancel, and a run that ignored it would hit the test's own timeout.
      expect(await run).toEqual([]);
      expect(events).toEqual(['wait DCIM/100MSDCF/DSC00001.JPG', 'cancel', 'returned']);
    } finally {
      await fixture.teardown();
    }
  });

  it('holds a minute by default', async () => {
    expect((await slowTransform()).config.parse({})).toEqual({ delay_ms: 60_000 });
  });
});

describe('the slow-upload-exporter drop-in', () => {
  it('declares no local copy, waits delay_ms before each file and reports it done at a slow-upload:// address', async () => {
    const fixture = await uploadFixture(DELAY_MS);
    try {
      expect((fixture.type as ExporterType).producesLocalCopy).toBeUndefined();
      const exporter = fixture.type.create('up1', fixture.type.config.parse(fixture.config));
      const events: string[] = [];
      const { sinceWait } = watchWaits(fixture.ctx, events);
      const waited: number[] = [];
      const results: FileResult[] = [];
      for await (const r of exporter.export(fixture.files, fixture.ctx)) {
        waited.push(sinceWait());
        events.push(`report ${r.file.relpath}`);
        results.push(r);
      }
      // Each file was held for delay_ms before it was reported.
      expect(waited).toHaveLength(NAMES.length);
      for (const ms of waited) expect(ms).toBeGreaterThanOrEqual(WAIT_AT_LEAST_MS);
      // Each file's wait comes before that file's report.
      expect(events).toEqual(NAMES.flatMap((n) => [`wait DCIM/100MSDCF/${n}`, `report DCIM/100MSDCF/${n}`]));
      expect(results.map((r) => [r.status, r.location])).toEqual(NAMES.map((n) => ['done', `slow-upload://up1/original/DCIM/100MSDCF/${n}`]));
    } finally {
      await fixture.teardown();
    }
  });

  it('ends its wait as soon as the job is cancelled, and reports nothing', async () => {
    const fixture = await uploadFixture(10_000);
    try {
      const exporter = fixture.type.create('up1', fixture.type.config.parse(fixture.config));
      const events: string[] = [];
      const { entered } = watchWaits(fixture.ctx, events);
      const run = (async () => {
        const results: FileResult[] = [];
        for await (const r of exporter.export(fixture.files, fixture.ctx)) results.push(r);
        events.push('returned');
        return results;
      })();
      await entered;
      events.push('cancel');
      fixture.ctx.cancel();
      // The wait is 10 s: the run can only end because of the cancel, and a run that ignored it would hit the test's own timeout.
      expect(await run).toEqual([]);
      expect(events).toEqual(['wait DCIM/100MSDCF/DSC00001.JPG', 'cancel', 'returned']);
    } finally {
      await fixture.teardown();
    }
  });
});

// A real job through the worker: the phase the fixture holds is the phase the snapshot shows until the job is cancelled.
describe('a job held at a transient phase by the drop-ins', { timeout: 30_000 }, () => {
  let worker: TestWorker;

  beforeEach(async () => {
    worker = await startWorker({ fixtureCards: ['basic'], env: { AIM_TEST_HOOKS: '1' } });
    const reg = await loaded();
    worker.plugins.register(reg.transformers.get('slow-transform')!);
    worker.plugins.register(reg.exporters.get('slow-upload-exporter')!);
    await worker.waitFor((s) => s.devices.some((d) => d.id === 'fake-basic' && d.state === 'waiting'), 15_000);
  }, 60_000);
  afterEach(async () => {
    await worker?.stop();
  });

  function useSettings(extra: { transforms: unknown[] }): void {
    const doc = {
      version: 1,
      general: { auto_import: false, thumbnails: false },
      exporters: [{ id: 'up', type: 'slow-upload-exporter', name: 'Up', enabled: true, order: 0, config: { delay_ms: 60_000 } }],
      ...extra,
    };
    worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    worker.settings.reload();
  }

  /** Starts a job, waits until it shows `phase`, cancels it and lets it end: what the job showed while held, and its row afterwards. */
  async function holdThenCancel(phase: string): Promise<{ held: JobView | undefined; ended: JobRow | undefined }> {
    const id = await worker.queue.enqueue('fake-basic', 'manual', {});
    const snapshot = await worker.waitFor((s) => s.jobs.some((j) => j.id === id && j.phase === phase), 15_000);
    const held = snapshot.jobs.find((j) => j.id === id);
    await worker.queue.cancel(id);
    await worker.queue.drain();
    return { held, ended: worker.db.select().from(jobs).where(eq(jobs.id, id)).get() };
  }

  it('holds "uploading" with the exporter that keeps no local copy', async () => {
    useSettings({ transforms: [] });
    const { held, ended } = await holdThenCancel('uploading');
    expect(held).toMatchObject({ status: 'running', phase: 'uploading' });
    expect(ended).toMatchObject({ status: 'cancelled' });
  });

  it('holds "transforming" with the slow transform', async () => {
    useSettings({
      transforms: [{ id: 'slow', type: 'slow-transform', name: 'Slow', enabled: true, order: 0, config: { delay_ms: 60_000 } }],
    });
    const { held, ended } = await holdThenCancel('transforming');
    expect(held).toMatchObject({ status: 'running', phase: 'transforming' });
    expect(ended).toMatchObject({ status: 'cancelled' });
  });
});
