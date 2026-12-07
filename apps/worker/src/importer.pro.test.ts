import fs from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { importedFiles, jobFiles, jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { ExporterType, MediaFile, Source, SourceFile, SourceSession } from '@aim/core/plugins';
import { z } from 'zod';
import { writeTinyJpeg, writeTinyMp4 } from '../../../test/helpers/media.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { declared } from '../test/helpers/entries.ts';
import { requestRetry } from './retry.ts';
import { walkDir } from './sources/walk.ts';

// What `freeBytes` says while a test sets `space.free`: the destination's room, for the preflight check.
const space = vi.hoisted(() => ({ free: undefined as number | undefined }));
vi.mock('./fsutil.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('./fsutil.ts')>();
  return { ...real, freeBytes: (dir: string) => (space.free === undefined ? real.freeBytes(dir) : Promise.resolve(space.free)) };
});

/**
 * Pro camera sidecars and camera-made proxies travel with their clips (Task 95): a card's pairing table decides what
 * is a clip's sidecar, the importer carries it to the exporters (`MediaFile.sidecars`, `cameraProxy`), and the Folder
 * exporter copies it beside the clip when its `sidecars` option is on, from whichever folder it is in.
 */

interface Instance {
  id: string;
  type: string;
  name: string;
  order: number;
  config: Record<string, unknown>;
}

/** What the recording exporter was handed: relpath, sidecars and camera proxy of each file. */
interface Seen {
  relpath: string;
  sidecars?: string[];
  cameraProxy?: string;
}
const seen: Seen[] = [];

const recorder: ExporterType = {
  pluginKind: 'exporter',
  typeId: 'tap-pro',
  displayName: 'tap-pro',
  config: z.object({}),
  create: () => ({
    validate: async () => [],
    export: async function* (files: MediaFile[]) {
      for (const f of files) {
        seen.push({ relpath: f.relpath, sidecars: f.sidecars, cameraProxy: f.cameraProxy });
        yield { file: f, status: 'done' as const, location: `remote/${path.posix.basename(f.relpath)}` };
      }
    },
  }),
};

const folder = (id: string, root: string, config: Record<string, unknown> = {}): Instance => ({
  id,
  type: 'folder',
  name: id,
  order: 0,
  config: { root, ...config },
});

function configure(worker: TestWorker, exporters: Instance[]): void {
  const doc = { version: 1, general: { auto_import: false }, exporters: exporters.map((e) => ({ enabled: true, ...e })), notifiers: [] };
  worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
  worker.settings.reload();
}

async function importCard(worker: TestWorker, volumeId: string): Promise<JobRow> {
  const id = await worker.queue.enqueue(volumeId, 'manual', {});
  await worker.queue.drain();
  return worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
}

const filesOf = (worker: TestWorker, jobId: number) => worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all();
const statusByPath = (worker: TestWorker, jobId: number): Record<string, string> =>
  Object.fromEntries(filesOf(worker, jobId).map((f) => [f.relpath!, [f.status, f.reason].filter(Boolean).join('/')]));

async function tree(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort((a, b) => a.localeCompare(b));
}

const CARDS = ['sony-xavc', 'sony-xavc-off', 'p2', 'p2-default', 'p2-space', 'p2-lost', 'braw', 'action-cams'];

describe('pro cards through the worker', { timeout: 15_000 }, () => { // whole-worker imports with a real exiftool under the lane's load (0.6 s measured)
  let worker: TestWorker;

  beforeAll(async () => {
    worker = await startWorker({
      fixtureCards: ['sony-xavc', 'p2', 'braw', 'action-cams'],
      prepare: async (fakeDir) => {
        await cp(path.join(fakeDir, 'sony-xavc'), path.join(fakeDir, 'sony-xavc-off'), { recursive: true, preserveTimestamps: true });
        await Promise.all(
          ['p2-default', 'p2-space', 'p2-lost'].map((name) => cp(path.join(fakeDir, 'p2'), path.join(fakeDir, name), { recursive: true, preserveTimestamps: true })),
        );
        // A still beside the clip, so a job whose clip fails is partial.
        await mkdir(path.join(fakeDir, 'p2-lost', 'DCIM', '100MSDCF'), { recursive: true });
        await writeTinyJpeg(path.join(fakeDir, 'p2-lost', 'DCIM', '100MSDCF', 'DSC00001.JPG'), { DateTimeOriginal: '2026:10:23 14:30:01' });
      },
    });
    worker.plugins.register(recorder);
    await worker.waitFor((s) => CARDS.every((n) => s.devices.some((d) => d.id === `fake-${n}` && d.state === 'waiting')), 15_000);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  beforeEach(() => {
    seen.length = 0;
  });

  describe('a Sony XAVC S card', () => {
    let job: JobRow;
    let nas: string;
    let handed: Seen[];

    beforeAll(async () => {
      nas = path.join(worker.configDir, 'nas-sony');
      seen.length = 0;
      configure(worker, [folder('nas', nas, { sidecars: true }), { id: 'tap', type: 'tap-pro', name: 'tap', order: 1, config: {} }]);
      job = await importCard(worker, 'fake-sony-xavc');
      handed = [...seen];
    });

    it('imports the still and the clip: the metadata and the SUB proxy are not files of their own', () => {
      expect(job).toMatchObject({ status: 'success', files_total: 2, files_done: 2 });
    });

    it('lists the XML and the proxy as sidecars of the clip, and no other row as one', () => {
      expect(statusByPath(worker, job.id)).toEqual({
        'DCIM/100MSDCF/DSC00001.JPG': 'imported',
        'PRIVATE/M4ROOT/CLIP/C0001.MP4': 'imported',
        'PRIVATE/M4ROOT/CLIP/C0001M01.XML': 'ignored/sidecar',
        'PRIVATE/M4ROOT/MEDIAPRO.XML': 'ignored/support',
        'PRIVATE/M4ROOT/SUB/C0001S03.MP4': 'ignored/sidecar',
      });
    });

    it('hands the exporters the clip with its sidecars and its camera proxy', () => {
      expect(handed.find((s) => s.relpath.endsWith('C0001.MP4'))).toEqual({
        relpath: 'PRIVATE/M4ROOT/CLIP/C0001.MP4',
        sidecars: ['PRIVATE/M4ROOT/CLIP/C0001M01.XML', 'PRIVATE/M4ROOT/SUB/C0001S03.MP4'],
        cameraProxy: 'PRIVATE/M4ROOT/SUB/C0001S03.MP4',
      });
    });

    it('copies the sidecars beside the clip, from their own folders', async () => {
      expect(await tree(nas)).toEqual([
        '2026/2026-10-23/C0001.MP4',
        '2026/2026-10-23/C0001M01.XML',
        '2026/2026-10-23/C0001S03.MP4',
        '2026/2026-10-23/DSC00001.JPG',
      ]);
    });

    it('indexes only the still and the clip as imported', () => {
      expect(worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, 'fake-sony-xavc')).all().map((r) => r.relpath).sort((a, b) => a.localeCompare(b))).toEqual([
        'DCIM/100MSDCF/DSC00001.JPG',
        'PRIVATE/M4ROOT/CLIP/C0001.MP4',
      ]);
    });
  });

  it('inventories the sidecars but copies none with the sidecars option off', async () => {
    const nas = path.join(worker.configDir, 'nas-sony-off');
    configure(worker, [folder('nas', nas)]);
    const job = await importCard(worker, 'fake-sony-xavc-off');
    expect([await tree(nas), statusByPath(worker, job.id)['PRIVATE/M4ROOT/SUB/C0001S03.MP4']]).toEqual([
      ['2026/2026-10-23/C0001.MP4', '2026/2026-10-23/DSC00001.JPG'],
      'ignored/sidecar',
    ]);
  });

  it('brings a Panasonic P2 clip with its audio channels, XML, icon and proxy', async () => {
    const nas = path.join(worker.configDir, 'nas-p2');
    configure(worker, [folder('nas', nas, { sidecars: true })]);
    const job = await importCard(worker, 'fake-p2');
    expect([job.files_total, await tree(nas)]).toEqual([
      1,
      ['0001AB.BMP', '0001AB.MP4', '0001AB.MXF', '0001AB.XML', '0001AB00.MXF', '0001AB01.MXF'].map((n) => `2026/2026-10-23/${n}`),
    ]);
  });

  it('brings a P2 clip’s audio channels, and only those, with the default settings: sidecars are off (R517)', async () => {
    const nas = path.join(worker.configDir, 'nas-p2-default');
    configure(worker, [folder('nas', nas)]);
    const job = await importCard(worker, 'fake-p2-default');
    expect([job.files_total, statusByPath(worker, job.id)['CONTENTS/AUDIO/0001AB00.MXF'], await tree(nas)]).toEqual([
      1,
      'ignored/sidecar',
      ['0001AB.MXF', '0001AB00.MXF', '0001AB01.MXF'].map((n) => `2026/2026-10-23/${n}`),
    ]);
  });

  it('refuses the job at the preflight when the destination has room for the clip but not its audio channels (R517)', async () => {
    const nas = path.join(worker.configDir, 'nas-p2-space');
    configure(worker, [folder('nas', nas)]);
    space.free = 8;
    try {
      const job = await importCard(worker, 'fake-p2-space');
      expect([job.status, job.message, job.bytes_total, await tree(nas)]).toEqual(['failed', 'Not enough free space: need 17 B, 8 B free', 17, []]);
    } finally {
      space.free = undefined;
    }
  });

  it('fails the clip for that destination when a channel is lost, and the retry copies it (R520)', async () => {
    const nas = path.join(worker.configDir, 'nas-p2-lost');
    configure(worker, [folder('nas', nas)]);
    const create = fs.createWriteStream;
    const spy = vi.spyOn(fs, 'createWriteStream').mockImplementation((file, options) => {
      const stream = create(file, options);
      if (!String(file).includes('0001AB01')) return stream;
      const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
      stream.write = ((chunk: unknown, ...rest: unknown[]) => write(Buffer.isBuffer(chunk) ? Buffer.alloc(chunk.length, 0xff) : chunk, ...rest)) as typeof stream.write;
      return stream;
    });
    let first: JobRow;
    try {
      first = await importCard(worker, 'fake-p2-lost');
    } finally {
      spy.mockRestore();
    }
    const before = [first.status, statusByPath(worker, first.id)['CONTENTS/VIDEO/0001AB.MXF'], statusByPath(worker, first.id)['DCIM/100MSDCF/DSC00001.JPG']];
    const indexed = worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, 'fake-p2-lost')).all().map((r) => r.relpath);
    const id = await requestRetry({ db: worker.db, devices: worker.devices, queue: worker.queue }, first.id);
    await worker.queue.drain();
    const retry = worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
    expect([before, indexed, retry.status, statusByPath(worker, id)['CONTENTS/VIDEO/0001AB.MXF'], (await tree(nas)).filter((n) => n.includes('0001AB0'))]).toEqual([
      ['partial', 'failed', 'imported'],
      ['DCIM/100MSDCF/DSC00001.JPG'],
      'success',
      'skipped/at_destination',
      ['2026/2026-10-23/0001AB00.MXF', '2026/2026-10-23/0001AB01.MXF'],
    ]);
  });

  it('keeps the .sidecar of a Blackmagic card, which sits at the top level outside every camera root', async () => {
    const nas = path.join(worker.configDir, 'nas-braw');
    configure(worker, [folder('nas', nas, { sidecars: true })]);
    const job = await importCard(worker, 'fake-braw');
    expect([statusByPath(worker, job.id)['Pocket4K_2026-10-23_1042_C0001.sidecar'], await tree(nas)]).toEqual([
      'ignored/sidecar',
      [
        '2026/2026-10-23/Pocket4K_2026-10-23_1042_C0001.braw',
        '2026/2026-10-23/Pocket4K_2026-10-23_1042_C0001.sidecar',
        '2026/2026-10-23/Pocket4K_2026-10-23_1043_C0002.braw',
      ],
    ]);
  });

  it('copies a GoPro clip’s THM and LRV, a DJI clip’s SRT and LRF, and an iPhone photo’s AAE with their clips', async () => {
    const nas = path.join(worker.configDir, 'nas-action');
    configure(worker, [folder('nas', nas, { sidecars: true })]);
    await importCard(worker, 'fake-action-cams');
    expect(await tree(nas)).toEqual(
      ['DJI_0001.LRF', 'DJI_0001.MP4', 'DJI_0001.SRT', 'GL010001.LRV', 'GX010001.MP4', 'GX010001.THM', 'IMG_0001.AAE', 'IMG_0001.HEIC'].map((n) => `2026/2026-10-23/${n}`),
    );
  });
});

/**
 * A camera that downloads in batches, as the PTP source does: it lists whatever its folder holds and copies each file
 * into the work dir under the card's own folders.
 */
class PtpLike implements Source {
  kind = 'fake' as const;
  /** The relpaths of each `materializeMany` call. */
  readonly calls: string[][] = [];
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  async poll() {
    return [{ id: 'cam-pro', sourceKind: 'fake' as const, sourceInstance: 'fake', label: 'pro' }];
  }

  async open(): Promise<SourceSession> {
    const { dir, calls } = this;
    return {
      volumeId: 'cam-pro',
      hasCameraFolders: async () => true,
      list: async function* () {
        for await (const f of walkDir(dir, { skipHidden: false })) yield { ...f, size: 2048, mtime: 0 };
      },
      materialize: async () => {
        throw new Error('downloads go through materializeMany');
      },
      materializeMany: async function* (files: SourceFile[], workDir: string) {
        calls.push(files.map((f) => f.relpath));
        for (const file of files) {
          const local = path.join(workDir, ...file.relpath.split('/'));
          await mkdir(path.dirname(local), { recursive: true });
          await cp(path.join(dir, ...file.relpath.split('/')), local, { preserveTimestamps: true });
          yield { file, path: local };
        }
      },
      close: async () => {},
    };
  }
}

describe('a camera that downloads: a clip’s sidecars in other folders come down with it', () => {
  let worker: TestWorker;
  let cards: string;
  let cam: PtpLike;
  let job: JobRow;
  let nas: string;

  beforeAll(async () => {
    cards = await mkdtemp(path.join(tmpdir(), 'aim-pro-cam-'));
    const sony = path.join(cards, 'cam', 'PRIVATE', 'M4ROOT');
    await mkdir(path.join(sony, 'CLIP'), { recursive: true });
    await mkdir(path.join(sony, 'SUB'), { recursive: true });
    await writeTinyMp4(path.join(sony, 'CLIP', 'C0001.MP4'));
    await Promise.all([
      writeFile(path.join(sony, 'CLIP', 'C0001M01.XML'), '<NonRealTimeMeta/>'),
      writeFile(path.join(sony, 'SUB', 'C0001S03.MP4'), 'proxy'),
    ]);
    const OCT_23 = new Date('2026-10-23T10:00:00Z');
    await Promise.all(
      [['CLIP', 'C0001.MP4'], ['CLIP', 'C0001M01.XML'], ['SUB', 'C0001S03.MP4']].map(([dir, name]) => utimes(path.join(sony, dir!, name!), OCT_23, OCT_23)),
    );
    cam = new PtpLike(path.join(cards, 'cam'));
    worker = await startWorker({ sources: [declared(cam)] });
    worker.plugins.register(recorder);
    await worker.waitFor((s) => s.devices.some((d) => d.id === 'cam-pro' && d.state === 'waiting'), 15_000);
    nas = path.join(worker.configDir, 'nas-cam');
    configure(worker, [folder('nas', nas, { sidecars: true })]);
    job = await importCard(worker, 'cam-pro');
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await rm(cards, { recursive: true, force: true });
  });

  it('downloads each sidecar right after its clip, from its own folder', () => {
    expect(cam.calls).toEqual([['PRIVATE/M4ROOT/CLIP/C0001.MP4', 'PRIVATE/M4ROOT/CLIP/C0001M01.XML', 'PRIVATE/M4ROOT/SUB/C0001S03.MP4']]);
  });

  it('imports the clip and copies both sidecars beside it', async () => {
    expect([job.status, await tree(nas)]).toEqual([
      'success',
      ['2026/2026-10-23/C0001.MP4', '2026/2026-10-23/C0001M01.XML', '2026/2026-10-23/C0001S03.MP4'],
    ]);
  });
});
