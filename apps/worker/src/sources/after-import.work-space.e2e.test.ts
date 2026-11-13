// A drop folder's `delete` step under a skipped transform phase (D5, C4-04): the transforms' outputs do not fit in the work dir, so the job
// exports the originals; a keep_original-off transform that was skipped leaves the ORIGINAL as the file's own result, and the step takes it
// on its own `done` rows (D1, R744), never because "a transform replaced it".
import { copyFile, mkdir, readdir, stat, utimes, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { jobLog } from '@aim/core/db';
import { dropVolumeId } from '@aim/core/drop';
import type { MediaFile, TransformerType } from '@aim/core/plugins';
import { fixtureCard, stageCard } from '../../../../test/helpers/cards.ts';
import { startWorker } from '../../test/harness.ts';
import type { TestWorker } from '../../test/harness.ts';
import { tree } from '../../test/helpers/tree.ts';
import { WORK_RESERVE_BYTES } from '../fsutil.ts';

// What `freeBytes` says of a job's work dir while a test sets `space.free` (the harness cannot pass the import deps a `freeBytes`).
const space = vi.hoisted(() => ({ free: undefined as number | undefined }));
vi.mock('../fsutil.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../fsutil.ts')>();
  const isWorkDir = (dir: string): boolean => path.basename(path.dirname(dir)) === 'work' && /^[0-9]+$/.test(path.basename(dir));
  return { ...real, freeBytes: (dir: string) => (space.free !== undefined && isWorkDir(dir) ? Promise.resolve(space.free) : real.freeBytes(dir)) };
});

const SETTLE_MS = 5000;
const GENERAL = { auto_import: true, poll_interval_s: 1, drop_settle_s: SETTLE_MS / 1000, drop_rescan_s: 30 };

/** Room for any job: no case reads the real disk's free space, which a nearly full runner could not give. */
const PLENTY = 1024 ** 4;

let transformCalls = 0;
/** Replaces each clip by a copy of it under the variant `copy`: with `keep_original` off only the copy is exported, unless the phase is skipped. */
const replacer: TransformerType = {
  pluginKind: 'transformer',
  typeId: 'replacer',
  displayName: 'Replacer',
  config: z.object({}),
  create: () => ({
    transform: async function* (files, ctx) {
      await mkdir(ctx.workDir, { recursive: true });
      for (const f of files) {
        transformCalls += 1;
        const { name, ext } = path.parse(f.path);
        const copy = path.join(ctx.workDir, `${name}.copy${ext}`);
        await copyFile(f.path, copy);
        yield { path: copy, relpath: f.relpath, variant: 'copy' } as MediaFile;
      }
    },
  }),
};

describe('after_import delete under a skipped transform phase (D5, D1)', () => {
  let worker: TestWorker;
  let dropDir: string;
  let nas: string;
  let skew = 0;
  let cards = 0;

  async function walk(): Promise<void> {
    await worker.drop!.walkNow();
    await worker.drop!.walkNow();
    await worker.devices.pollNow();
  }

  async function settle(): Promise<void> {
    skew += SETTLE_MS;
    await walk();
    skew += SETTLE_MS;
    await walk();
  }

  /** A drop card holding `REC001.MP4` (given its own bytes), under `after_import: delete`; resolves with its first job. */
  async function imported(name: string) {
    cards += 1;
    const id = dropVolumeId(name);
    const plug = await stageCard(fixtureCard('nodcim'), path.join(dropDir, name), async (dir) => {
      const clip = path.join(dir, 'REC001.MP4');
      const { mtime } = await stat(clip);
      await appendFile(clip, Buffer.alloc(10 + cards, 0x41));
      await utimes(clip, mtime, mtime);
    });
    await plug();
    await walk();
    const patched = await worker.send('PATCH', `/volumes/${id}`, { rules: { after_import: 'delete' } });
    expect(patched.status, await patched.clone().text()).toBe(200);
    await settle();
    return worker.finishedJob(id, 1);
  }

  const stepLine = (jobId: number): string | undefined =>
    worker.db.select().from(jobLog).where(eq(jobLog.job_id, jobId)).all().map((r) => r.line ?? '').find((l) => l.startsWith('After import: '));

  beforeAll(async () => {
    worker = await startWorker({ dropDir: true, sources: [], dropNow: () => Date.now() + skew });
    dropDir = worker.dropDir!;
    nas = path.join(worker.configDir, 'nas');
    worker.plugins.register(replacer);
    worker.writeSettings({
      version: 1,
      general: GENERAL,
      exporters: [{ id: 'nas', type: 'folder', name: 'nas', order: 0, enabled: true, config: { root: nas } }],
      transforms: [{ id: 'swap', type: 'replacer', name: 'swap', enabled: true, order: 0, keep_original: false, config: {} }],
    });
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  beforeEach(() => {
    transformCalls = 0;
    space.free = PLENTY;
  });

  it('exports the original of a clip whose keep_original-off transform was skipped and removes it from the drop folder on its own done row', { timeout: 40_000 }, async () => {
    space.free = WORK_RESERVE_BYTES; // nothing beyond the reserve: the transforms are skipped
    const job = await imported('skipped-replaced');

    expect(job).toMatchObject({ status: 'success', files_done: 1 });
    expect(transformCalls).toBe(0);
    expect(await tree(nas)).toContain('2026/2026-10-23/REC001.MP4');
    expect((await readdir(dropDir)).includes('skipped-replaced')).toBe(false);
    expect(stepLine(job.id)).not.toContain('kept (not at every destination)');
  });

  it('keeps the original in the drop folder when the transform ran (the replaced original never reached the destination: its copy did)', { timeout: 40_000 }, async () => {
    const job = await imported('ran-replaced');

    expect(job).toMatchObject({ status: 'success', files_done: 1 });
    expect(transformCalls).toBe(1);
    expect((await tree(dropDir)).filter((f) => f.startsWith('ran-replaced/'))).toEqual(['ran-replaced/REC001.MP4']);
    expect(stepLine(job.id)).toContain('1 kept (not at every destination)');
  });
});
