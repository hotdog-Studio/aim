import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CAMERA_ROOTS } from '@aim/core/media';
import type { Source, SourceFile, SourceType } from '@aim/core/plugins';
import { migrateDb, openDb, settings as settingsTable } from '@aim/core/db';
import { TINY_JPEG } from '../../../../test/helpers/media.ts';
import { startWorker } from '../../test/harness.ts';
import type { TestWorker } from '../../test/harness.ts';
import { dirHasCameraFolders } from '../sources/dir-session.ts';
import { loadDropIns } from './load.ts';
import { PluginRegistry } from './registry.ts';

// The demo's card reader (Task 179, SH-12): a drop-in source, loaded the way the worker loads /config/plugins.
const PLUGINS = fileURLToPath(new URL('../../../../demo/plugins', import.meta.url));
const FILE = path.join(PLUGINS, 'demo-reader.mjs');
const CARDS_DIR = fileURLToPath(new URL('../../../../test/fixtures/cards', import.meta.url));
const DEMO_CARDS_DIR = fileURLToPath(new URL('../../../../test/fixtures/demo-cards', import.meta.url));

async function readerType(): Promise<SourceType> {
  const reg = new PluginRegistry();
  await loadDropIns(PLUGINS, reg);
  expect(reg.errors).toEqual([]);
  const type = reg.sources.get('demo-reader');
  if (type === undefined) throw new Error('demo-reader.mjs did not load as a drop-in source');
  return type;
}

describe('the demo-reader drop-in, as a source type', () => {
  let dir: string;
  let source: Source;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'aim-demo-reader-'));
    const type = await readerType();
    source = type.create('reader', type.config.parse({ dir }), {} as never);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const put = async (relpath: string, text = 'x'): Promise<void> => {
    await mkdir(path.dirname(path.join(dir, relpath)), { recursive: true });
    await writeFile(path.join(dir, relpath), text);
  };

  it('has the built-in fake source capabilities and its own name, model and filesystem', async () => {
    const type = await readerType();
    expect(type).toMatchObject({
      displayName: 'Demo card reader',
      capabilities: { mounts: false, camera: false, cameraFolders: true, removable: true },
    });
    await put('holiday/DCIM/100CANON/IMG_0001.JPG', '12345');
    expect(await source.poll()).toEqual([
      {
        id: 'demo-holiday',
        sourceKind: 'demo-reader',
        sourceInstance: 'reader',
        label: 'holiday',
        model: 'Demo card reader',
        fstype: 'demo',
        size: 5,
      },
    ]);
  });

  it('lists a subfolder as a card, skips dot folders (a card being copied in) and files, and a missing folder lists none', async () => {
    await put('a/DCIM/x.jpg');
    await put('.plug-b/DCIM/x.jpg');
    await put('stray.txt');
    expect((await source.poll()).map((d) => d.id)).toEqual(['demo-a']);
    await rm(dir, { recursive: true, force: true });
    expect(await source.poll()).toEqual([]);
  });

  it('opens a card in place: its files with size and mtime, materialized at their own path', async () => {
    await put('a/DCIM/100X/IMG_1.JPG', 'abc');
    await put('a/DCIM/100X/IMG_2.JPG', 'abcd');
    const [dev] = await source.poll();
    const session = await source.open(dev!);
    const listed: SourceFile[] = [];
    for await (const f of session.list()) listed.push(f);
    expect(listed.map((f) => [f.relpath, f.size])).toEqual([
      ['DCIM/100X/IMG_1.JPG', 3],
      ['DCIM/100X/IMG_2.JPG', 4],
    ]);
    expect(await session.materialize(listed[0]!, '')).toBe(path.join(dir, 'a', 'DCIM', '100X', 'IMG_1.JPG'));
    await session.close();
  });

  it('tells a card with camera folders from one without, in any letter case', async () => {
    await put('cam/dcim/100X/a.jpg');
    await put('stick/Backup/a.jpg');
    await put('sony/private/m4root/CLIP/a.mp4');
    await put('half/PRIVATE/other/a.mp4');
    const cards = new Map((await source.poll()).map((d) => [d.label, d]));
    const gate = async (name: string): Promise<boolean> => (await source.open(cards.get(name)!)).hasCameraFolders();
    expect(await gate('cam')).toBe(true);
    expect(await gate('sony')).toBe(true);
    expect(await gate('stick')).toBe(false);
    expect(await gate('half')).toBe(false);
  });

  it('lists the camera roots core lists, no more and no fewer', async () => {
    const plugin = (await import(pathToFileURL(FILE).href)) as { CAMERA_ROOTS: string[] };
    expect(plugin.CAMERA_ROOTS).toEqual(CAMERA_ROOTS);
  });

  // The reader's rule is core's rule: the answer of the built-in sources' `dirHasCameraFolders` for the same folder, in both
  // directions, over every fixture card, every demo card that has been built, and the shapes only core's rule names.
  it('answers as core does for every fixture card, every built demo card and the odd shapes', async () => {
    const plugin = (await import(pathToFileURL(FILE).href)) as { hasCameraFolders(root: string): Promise<boolean> };
    const odd = path.join(dir, 'odd');
    await put('odd/top.BRAW', 'x');
    await put('odd/A001.RDM/A001.RDC/clip.R3D', 'x');
    await put('odd/b.rdm/x', 'x');
    await mkdir(path.join(odd, 'dcim'), { recursive: true });
    await put('odd/Music/a.mp3', 'x');
    await put('odd/Backup/x.braw.txt', 'x');
    await put('only-file/DCIM', 'a file named DCIM is no folder');
    await put('private-only/PRIVATE/other/a.mp4', 'x');
    await put('sony/PRIVATE/M4ROOT/CLIP/a.mp4', 'x');
    const folders = [
      ...(await Promise.all([CARDS_DIR, DEMO_CARDS_DIR].map(async (d) => (await readdir(d, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => path.join(d, e.name))))).flat(),
      ...['odd', 'only-file', 'private-only', 'sony'].map((n) => path.join(dir, n)),
      path.join(dir, 'missing'),
    ];
    expect(folders.length).toBeGreaterThan(10);
    const disagree: string[] = [];
    for (const folder of folders) {
      const [ours, core] = [await plugin.hasCameraFolders(folder), await dirHasCameraFolders(folder)]; // NOSONAR one folder at a time: the report names the first that differs
      if (ours !== core) disagree.push(`${path.basename(folder)}: reader ${ours}, core ${core}`);
    }
    expect(disagree).toEqual([]);
    // The two layouts the roots list alone missed answer yes.
    expect(await plugin.hasCameraFolders(path.join(CARDS_DIR, 'braw'))).toBe(true);
    expect(await plugin.hasCameraFolders(path.join(CARDS_DIR, 'red'))).toBe(true);
    expect(await plugin.hasCameraFolders(path.join(CARDS_DIR, 'usb-stick'))).toBe(false);
  });
});

// The reader in a worker of its own, stored settings and no fake devices, the way the demo stack runs it.
describe('the demo-reader drop-in through a real worker', () => {
  let worker: TestWorker;

  beforeEach(async () => {
    worker = await startWorker({
      env: { AIM_FAKE_DEVICES: undefined },
      prepare: async (fakeDir) => {
        const configDir = path.dirname(fakeDir);
        await mkdir(path.join(configDir, 'plugins'), { recursive: true });
        await copyFile(FILE, path.join(configDir, 'plugins', 'demo-reader.mjs'));
        const photo = path.join(configDir, 'reader', 'holiday', 'DCIM', '100DEMO');
        await mkdir(photo, { recursive: true });
        await writeFile(path.join(photo, 'IMG_0001.JPG'), TINY_JPEG);
        await mkdir(path.join(configDir, 'reader', 'stick', 'Backup'), { recursive: true });
        await writeFile(path.join(configDir, 'reader', 'stick', 'Backup', 'a.jpg'), TINY_JPEG);
        const seed = openDb(path.join(configDir, 'aim.db'));
        migrateDb(seed);
        const doc = {
          version: 1,
          exporters: [{ id: 'f1', type: 'folder', name: 'Folder', enabled: true, order: 0, config: { root: path.join(configDir, 'dest') } }],
          sources: [{ id: 'reader', type: 'demo-reader', name: 'Card reader', config: { dir: path.join(configDir, 'reader') } }],
        };
        seed.insert(settingsTable).values({ key: 'app', value: JSON.stringify(doc) }).run();
        seed.sqlite.close();
      },
    });
  }, 60_000);
  afterEach(async () => {
    await worker?.stop();
  });

  it('imports a card with a camera folder, "Safe to remove" once done, and leaves a stick without one alone', { timeout: 20_000 }, async () => {
    const job = await worker.finishedJob('demo-holiday');
    expect(job.status).toBe('success');
    const copied = (await readdir(path.join(worker.configDir, 'dest'), { recursive: true, withFileTypes: true })).filter((e) => e.isFile());
    expect(copied.map((e) => e.name)).toEqual(['IMG_0001.JPG']);
    const state = await worker.waitFor((s) => s.devices.some((d) => d.id === 'demo-stick' && d.state === 'not_camera'));
    expect(state.devices.find((d) => d.id === 'demo-holiday')).toMatchObject({
      state: 'done',
      sourceKind: 'demo-reader',
      sourceName: 'Card reader',
      model: 'Demo card reader',
      capabilities: { removable: true, cameraFolders: true },
    });
  });
});
