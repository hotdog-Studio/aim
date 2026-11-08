import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { jobFiles, migrateDb, openDb, settings, volumes } from '@aim/core/db';
import { TINY_JPEG } from '../../../../test/helpers/media.ts';
import { startWorker } from '../../test/harness.ts';
import type { TestWorker } from '../../test/harness.ts';
import { serveSftp, writeRcloneConf } from '../../test/helpers/rclone.ts';
import { commandExists } from '../sys.ts';

/** The card the remote serves, and how long a test waits for the source to list it twice and offer it. */
const CARD = 'rclone-sftp-Trip';
const OFFERED_MS = 40_000;
const TIMEOUT = 90_000;

/** Every file under `root` by its name. */
async function filesByName(root: string): Promise<Map<string, string>> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
  return new Map(entries.filter((e) => e.isFile()).map((e) => [e.name, path.join(e.parentPath, e.name)]));
}

/**
 * M13: a worker started with an rclone source instance imports a card of the remote end to end: the
 * source lists it through the worker's own rcd, offers it once it has settled, the job downloads its
 * files into the work dir and the folder exporter lands them. A real rclone (`serve sftp`, the rcd the
 * worker starts), so it runs only where rclone is on PATH: the Linux lane (`preflight:linux`).
 */
describe.skipIf(!(await commandExists('rclone')))('the importer and an rclone card (M13)', () => {
  let tmp: string;
  let sftp: Awaited<ReturnType<typeof serveSftp>>;
  let worker: TestWorker | undefined;
  /** The one job both cases read: the card is offered and imported once for the suite, not once per case (125). */
  let job: Awaited<ReturnType<TestWorker['finishedJob']>>;

  beforeAll(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), 'aim-rclone-importer-'));
    const served = path.join(tmp, 'served');
    await mkdir(path.join(served, 'Trip', 'sub'), { recursive: true });
    await writeFile(path.join(served, 'Trip', 'IMG_0001.JPG'), TINY_JPEG);
    await writeFile(path.join(served, 'Trip', 'sub', 'IMG_0002.JPG'), Buffer.concat([TINY_JPEG, Buffer.from([0])]));
    sftp = await serveSftp(served, path.join(tmp, 'serve.conf'));
    worker = await start();
    await worker.waitFor((st) => st.devices.some((d) => d.id === CARD), OFFERED_MS);
    job = await worker.finishedJob(CARD);
  }, TIMEOUT);

  afterAll(async () => {
    await worker?.stop();
    await sftp?.stop();
    await rm(tmp, { recursive: true, force: true });
  });

  /** A worker whose settings hold one rclone source over the served tree and a folder exporter; auto-import on. */
  async function start(): Promise<TestWorker> {
    return startWorker({
      env: { AIM_FAKE_DEVICES: undefined },
      prepare: async (fakeDir) => {
        const configDir = path.dirname(fakeDir);
        await mkdir(path.join(configDir, 'rclone'), { recursive: true });
        await writeRcloneConf(path.join(configDir, 'rclone', 'rclone.conf'), sftp.port);
        const seed = openDb(path.join(configDir, 'aim.db'));
        migrateDb(seed);
        const doc = {
          version: 1,
          general: { auto_import: true, poll_interval_s: 1 },
          exporters: [{ id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0, config: { root: path.join(configDir, 'nas') } }],
          sources: [{ id: 'remote', type: 'rclone', name: 'Remote', enabled: true, order: 0, config: { remote: 'sftp', settle_s: 1 } }],
        };
        seed.insert(settings).values({ key: 'app', value: JSON.stringify(doc) }).run();
        seed.sqlite.close();
      },
    });
  }

  it('offers the settled card, downloads its files into the work dir and exports them', async () => {
    const w = worker!;
    const exported = await filesByName(path.join(w.configDir, 'nas'));
    const bytes = await Promise.all([...exported.values()].map((file) => readFile(file)));
    expect({
      status: job.status,
      done: job.files_done,
      total: job.files_total,
      exported: exported.size,
      identical: bytes.filter((b) => b.equals(TINY_JPEG)).length,
    }).toEqual({ status: 'success', done: 2, total: 2, exported: 2, identical: 1 });
  });

  it('records the card as a volume and its files as imported rows of the job', () => {
    const w = worker!;
    const rows = w.db.select().from(jobFiles).where(eq(jobFiles.job_id, job.id)).all();
    const volume = w.db.select().from(volumes).where(eq(volumes.id, CARD)).get();
    expect({ volume: volume?.label, rows: rows.map((r) => [r.relpath, r.status]).sort() }).toEqual({
      volume: 'Trip',
      rows: [
        ['IMG_0001.JPG', 'imported'],
        ['sub/IMG_0002.JPG', 'imported'],
      ],
    });
  });
});
