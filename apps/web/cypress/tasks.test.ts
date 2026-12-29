// The e2e suite's node side outside Cypress: every path a spec hands a `cy.task` resolves
// against the repo root and must stay under e2e/. Vitest runs this file in the web project
// (vitest.config.ts does not exclude cypress/ for the web project); the Cypress specs are *.cy.ts.
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { e2eTasks } from './tasks.ts';
import type { DropCard, DropFile, E2eTasks, InCamera } from './tasks.ts';

let repoRoot: string;

beforeEach(async () => {
  repoRoot = await mkdtemp(path.join(tmpdir(), 'aim-e2e-tasks-'));
});
afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true });
});

describe('cy.task paths', () => {
  it.each(['../x', '/abs', 'e2e/../apps'])('refuses %s, which leaves e2e/', async (p) => {
    await expect(e2eTasks(repoRoot, '').readTree(p)).rejects.toThrow('cy.task paths stay under e2e/');
  });

  it('answers for a path under e2e/', async () => {
    await expect(e2eTasks(repoRoot, '').exists('e2e/import/x')).resolves.toBe(false);
  });
});

describe('the drop folder (flow 9)', () => {
  /** The fixture cards' mtime: whole seconds, so a copy that keeps it compares equal. */
  const OCT_23 = new Date('2026-10-23T10:00:00Z');
  const OCT_24 = new Date('2026-10-24T10:00:00Z');
  let tasks: E2eTasks;
  let drop: string;

  /** A file of fixture card `card` at `relpath`, with `mtime`. */
  async function cardFile(card: string, relpath: string, mtime: Date): Promise<void> {
    const file = path.join(repoRoot, 'test', 'fixtures', 'cards', card, ...relpath.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, relpath);
    await utimes(file, mtime, mtime);
  }

  const mtimeOf = async (...segments: string[]): Promise<number> => (await stat(path.join(drop, ...segments))).mtimeMs;

  beforeEach(async () => {
    await cardFile('nodcim', 'REC001.MP4', OCT_23);
    await cardFile('second-camera', 'DCIM/100DJI/DJI_0001.JPG', OCT_24);
    tasks = e2eTasks(repoRoot, '');
    drop = path.join(repoRoot, 'e2e', 'drop');
  });

  it('copies a fixture card into e2e/drop/<folder> whole, leaving nothing staged beside it', async () => {
    await expect(tasks.dropCard({ name: 'nodcim', folder: 'phone' })).resolves.toBeNull();
    expect(await readdir(drop)).toEqual(['phone']);
    expect(await tasks.readTree('e2e/drop')).toEqual(['phone/REC001.MP4']);
  });

  it('puts the .aim-ready marker beside the files of a marked card, in the same rename', async () => {
    await tasks.dropCard({ name: 'nodcim', folder: 'phone', marked: true });
    expect({ tree: await tasks.readTree('e2e/drop'), top: await readdir(drop) }).toEqual({ tree: ['phone/.aim-ready', 'phone/REC001.MP4'], top: ['phone'] });
  });

  it("keeps the card's mtimes, the dedupe key", async () => {
    await tasks.dropCard({ name: 'nodcim', folder: 'phone' });
    expect(await mtimeOf('phone', 'REC001.MP4')).toBe(OCT_23.getTime());
  });

  it('refuses a folder that is there already', async () => {
    await tasks.dropCard({ name: 'nodcim', folder: 'phone' });
    await expect(tasks.dropCard({ name: 'nodcim', folder: 'phone' })).rejects.toThrow('e2e/drop/phone is there already');
  });

  it.each<DropCard>([
    { name: '../nodcim', folder: 'phone' },
    { name: '.hidden', folder: 'phone' },
    { name: 'nodcim', folder: '../import' },
    { name: 'nodcim', folder: 'a/b' },
    { name: 'nodcim', folder: '' },
  ])('refuses card $name into folder "$folder"', async (card) => {
    await expect(tasks.dropCard(card)).rejects.toThrow('is letters, digits');
  });

  it('copies one file of a card into a folder under another name, its mtime kept', async () => {
    await tasks.dropCard({ name: 'nodcim', folder: 'phone' });
    await tasks.dropFile({ name: 'second-camera', relpath: 'DCIM/100DJI/DJI_0001.JPG', folder: 'phone', as: 'DJI_0001.JPG' });
    expect(await tasks.readTree('e2e/drop')).toEqual(['phone/DJI_0001.JPG', 'phone/REC001.MP4']);
    expect(await mtimeOf('phone', 'DJI_0001.JPG')).toBe(OCT_24.getTime());
  });

  it('brings a folder not there yet in whole with the file, its subfolders too', async () => {
    await tasks.dropFile({ name: 'second-camera', relpath: 'DCIM/100DJI/DJI_0001.JPG', folder: 'tablet', as: 'sub/DJI_0001.JPG' });
    expect(await readdir(drop)).toEqual(['tablet']);
    expect(await tasks.readTree('e2e/drop')).toEqual(['tablet/sub/DJI_0001.JPG']);
  });

  it('adds a new subfolder to a folder already there', async () => {
    await tasks.dropCard({ name: 'nodcim', folder: 'phone' });
    await tasks.dropFile({ name: 'second-camera', relpath: 'DCIM/100DJI/DJI_0001.JPG', folder: 'phone', as: 'sub/DJI_0001.JPG' });
    expect(await tasks.readTree('e2e/drop')).toEqual(['phone/REC001.MP4', 'phone/sub/DJI_0001.JPG']);
  });

  it('replaces a file already there, its mtime kept', async () => {
    await tasks.dropFile({ name: 'nodcim', relpath: 'REC001.MP4', folder: '' });
    await tasks.dropFile({ name: 'second-camera', relpath: 'DCIM/100DJI/DJI_0001.JPG', folder: '', as: 'REC001.MP4' });
    expect(await readdir(drop)).toEqual(['REC001.MP4']);
    expect(await mtimeOf('REC001.MP4')).toBe(OCT_24.getTime());
  });

  it("copies a file to the drop folder's top level for folder '', under its relpath by default", async () => {
    await tasks.dropFile({ name: 'nodcim', relpath: 'REC001.MP4', folder: '' });
    expect(await readdir(drop)).toEqual(['REC001.MP4']);
  });

  it.each<DropFile>([
    { name: 'nodcim', relpath: '../second-camera/DCIM/100DJI/DJI_0001.JPG', folder: 'phone' },
    { name: 'nodcim', relpath: 'REC001.MP4', folder: 'phone', as: '../REC001.MP4' },
    { name: 'nodcim', relpath: 'REC001.MP4', folder: '', as: '../import/REC001.MP4' },
  ])('refuses a file that leaves its card or its folder: $relpath as $as', async (file) => {
    await expect(tasks.dropFile(file)).rejects.toThrow('must name something inside');
  });

  it('removes one folder and leaves the rest', async () => {
    await tasks.dropCard({ name: 'nodcim', folder: 'phone' });
    await tasks.dropCard({ name: 'nodcim', folder: 'tablet' });
    await expect(tasks.dropRemove({ folder: 'phone' })).resolves.toBeNull();
    expect(await readdir(drop)).toEqual(['tablet']);
  });

  it('never removes the drop folder itself', async () => {
    await expect(tasks.dropRemove({ folder: '' })).rejects.toThrow('is letters, digits');
  });

  it("empties the drop folder and keeps it: the stack's bind holds it", async () => {
    await tasks.dropCard({ name: 'nodcim', folder: 'phone' });
    await tasks.dropFile({ name: 'nodcim', relpath: 'REC001.MP4', folder: '' });
    await expect(tasks.dropClear()).resolves.toBeNull();
    expect(await readdir(drop)).toEqual([]);
  });

  // A permission bit means nothing to root or on Windows; the Linux lane runs this as the unprivileged user.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'asks the stack to remove what the worker wrote there and the runner may not (the done folder) (POSIX only: a read-only folder and not root)',
    async () => {
      await mkdir(path.join(drop, '.aim-done', 'phone'), { recursive: true });
      await writeFile(path.join(drop, '.aim-done', 'phone', 'REC001.MP4'), 'x');
      await tasks.dropCard({ name: 'nodcim', folder: 'other' });
      await chmod(path.join(drop, '.aim-done', 'phone'), 0o555);
      const asked: string[] = [];
      const clearing = e2eTasks(repoRoot, '', (name) => Promise.resolve(asked.push(name)));
      try {
        await expect(clearing.dropClear()).resolves.toBeNull();
        expect(asked).toEqual(['.aim-done']);
        expect(await readdir(drop)).toEqual(['.aim-done']);
      } finally {
        await chmod(path.join(drop, '.aim-done', 'phone'), 0o755);
      }
    },
  );

  it('has nothing to empty when there is no drop folder', async () => {
    await expect(tasks.dropClear()).resolves.toBeNull();
  });
});

describe('readTree order', () => {
  it('lists the files by code point: capitals before lower case, as the specs write their expected lists', async () => {
    const root = path.join(repoRoot, 'e2e', 'import', 'order');
    await mkdir(path.join(root, 'b'), { recursive: true });
    await Promise.all(['a.txt', 'B.txt', 'b/z.txt', 'b/A.txt', '2026.txt'].map((name) => writeFile(path.join(root, name), '')));
    expect(await e2eTasks(repoRoot, '').readTree('e2e/import/order')).toEqual([
      '2026.txt',
      'B.txt',
      'a.txt',
      'b/A.txt',
      'b/z.txt',
    ]);
  });
});

describe('the fake camera', () => {
  const OCT_23 = new Date('2026-10-23T10:00:00Z');
  /** Every script the tasks ran, with its arguments (the camera and cards folders left out). */
  let ran: Array<{ script: string; args: string[] }>;
  let tasks: E2eTasks;

  /** A file of fixture card `card` at `relpath`, with `mtime`. */
  async function cardFile(card: string, relpath: string, mtime: Date): Promise<void> {
    const file = path.join(repoRoot, 'test', 'fixtures', 'cards', card, ...relpath.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, relpath);
    await utimes(file, mtime, mtime);
  }

  beforeEach(async () => {
    await cardFile('basic', 'DCIM/100MSDCF/DSC00001.JPG', OCT_23);
    await cardFile('nodcim', 'REC001.MP4', OCT_23);
    ran = [];
    tasks = e2eTasks(repoRoot, '', undefined, (script, args) => Promise.resolve(ran.push({ script, args })));
  });

  it('hands the plug script the identity lines, then each card with its folder in the store', async () => {
    await expect(
      tasks.cameraPlug({
        maker: 'Google',
        model: 'Pixel 8',
        listed: 'USB PTP Class Camera',
        delay: 1.5,
        busy: true,
        parts: [{ card: 'basic', to: 'DCIM/Camera' }, { card: 'nodcim' }],
      }),
    ).resolves.toBeNull();
    expect(ran.map((r) => r.args)).toEqual([
      ['5', 'MAKER=Google', 'MODEL=Pixel 8', 'LISTED=USB PTP Class Camera', 'DELAY=1.5', 'BUSY=1', 'basic', 'DCIM/Camera', 'nodcim', '.'],
    ]);
  });

  it.each([
    [{ parts: [] }, 'at least one part'],
    [{ parts: [{ card: 'basic', to: '../x' }] }, 'is letters, digits'],
    [{ parts: [{ card: 'basic', to: '.hidden' }] }, 'is letters, digits'],
    [{ parts: [{ card: 'a/b' }] }, 'is letters, digits'],
    [{ parts: [{ card: 'basic' }], model: 'Pixel\nBUSY=1' }, 'plain text on one line'],
    [{ parts: [{ card: 'basic' }], serial: '$(id)' }, 'plain text on one line'],
    [{ parts: [{ card: 'basic' }], delay: 600 }, '0 to 60 seconds'],
    [{ parts: [{ card: 'basic' }], listed: 'a\nBUSY=1' }, 'plain text on one line'],
  ])('refuses %j', async (camera, message) => {
    await expect(tasks.cameraPlug(camera)).rejects.toThrow(message);
    expect(ran).toEqual([]);
  });

  it('asks the stack to pull the camera only when something is plugged (every reset calls it)', async () => {
    await tasks.cameraUnplug();
    expect(ran).toEqual([]);
    await mkdir(path.join(repoRoot, 'e2e', 'camera'), { recursive: true });
    await tasks.cameraUnplug();
    expect(ran).toEqual([]);
    await writeFile(path.join(repoRoot, 'e2e', 'camera', '.state'), 'BUSY=1\n');
    await tasks.cameraUnplug();
    expect(ran.map((r) => r.args)).toEqual([[]]);
  });

  it('waits until the fake camera has been asked for its summary often enough, and says how often when it was not', async () => {
    const calls = path.join(repoRoot, 'e2e', 'camera', '.calls');
    const poll = { atLeast: 2, intervalMs: 10, timeoutMs: 50 };
    await expect(tasks.cameraSummaries(poll)).rejects.toThrow('asked for its summary 0 times, not 2');
    await mkdir(path.dirname(calls), { recursive: true });
    await writeFile(calls, '--auto-detect\n--port usb:001,004 --summary\n--summary\n');
    await expect(tasks.cameraSummaries(poll)).resolves.toBe(2);
    await expect(tasks.cameraSummaries({ ...poll, atLeast: 3 })).rejects.toThrow('asked for its summary 2 times, not 3');
    // The log alone is no sign of a camera (the fake keeps it for the life of the stack): the reset makes no trip.
    await tasks.cameraUnplug();
    expect(ran).toEqual([]);
  });

  it('turns busy on and off', async () => {
    await tasks.cameraBusy(true);
    await tasks.cameraBusy(false);
    expect(ran.map((r) => r.args)).toEqual([['on'], ['off']]);
  });

  // The scripts are Node, run inside the stack by `node -e`; here the same text runs under this machine's Node, on either platform.
  describe('the scripts', () => {
    let camera: string;

    const inLocalNode: InCamera = async (script, args) => {
      await promisify(execFile)(process.execPath, ['-e', script, '--', camera, path.join(repoRoot, 'test', 'fixtures', 'cards'), ...args]);
    };

    beforeEach(async () => {
      camera = path.join(repoRoot, 'e2e', 'camera');
      await mkdir(camera, { recursive: true });
      tasks = e2eTasks(repoRoot, '', undefined, inLocalNode);
    });

    it('plugs the cards into one store with their mtimes, writes the state, and refuses a second plug', async () => {
      await tasks.cameraPlug({ model: 'Pixel 8', parts: [{ card: 'basic', to: 'DCIM/Camera' }, { card: 'nodcim', to: 'Download' }] });
      expect(await tasks.readTree('e2e/camera')).toEqual([
        '.state',
        'store_00010001/DCIM/Camera/DCIM/100MSDCF/DSC00001.JPG',
        'store_00010001/Download/REC001.MP4',
      ]);
      expect(await readFile(path.join(camera, '.state'), 'utf8')).toBe('MODEL=Pixel 8\n');
      expect((await stat(path.join(camera, 'store_00010001', 'Download', 'REC001.MP4'))).mtimeMs).toBe(OCT_23.getTime());
      await expect(tasks.cameraPlug({ parts: [{ card: 'nodcim' }] })).rejects.toThrow('plugged already');
    }, 30_000); // real files and a child process: under load the default 5 s is too short

    it('switches busy without touching the identity, and unplugs everything', async () => {
      await tasks.cameraPlug({ model: 'Pixel 8', parts: [{ card: 'nodcim' }] });
      await writeFile(path.join(camera, '.calls'), '--summary\n');
      await tasks.cameraBusy(true);
      await tasks.cameraBusy(true);
      expect(await readFile(path.join(camera, '.state'), 'utf8')).toBe('MODEL=Pixel 8\nBUSY=1\n');
      await tasks.cameraBusy(false);
      expect(await readFile(path.join(camera, '.state'), 'utf8')).toBe('MODEL=Pixel 8\n');

      await tasks.cameraUnplug();
      expect(await readdir(camera)).toEqual([]);
    }, 30_000);
  });
});

describe('takeDownload (the file the browser saved into its downloads folder, read once and removed)', () => {
  let downloads: string;
  const FAST = { intervalMs: 5, timeoutMs: 2000 };

  beforeEach(async () => {
    downloads = path.join(repoRoot, 'apps', 'web', 'cypress', 'downloads');
    await mkdir(downloads, { recursive: true });
  });

  it('answers the name and the text of the first .json file and removes it, so the next one is found by its own, whatever the browser called it', async () => {
    const tasks = e2eTasks(repoRoot, '');
    await writeFile(path.join(downloads, 'aim-settings-2026-12-29.json'), '{"a":1}');
    await expect(tasks.takeDownload({ dir: downloads, ...FAST })).resolves.toEqual({ name: 'aim-settings-2026-12-29.json', text: '{"a":1}' });
    expect(await readdir(downloads)).toEqual([]);
    // The same name again (a browser that overwrites) and a name it made unique are both found the same way.
    await writeFile(path.join(downloads, 'aim-settings-2026-12-29.json'), '{"a":2}');
    await expect(tasks.takeDownload({ dir: downloads, ...FAST })).resolves.toMatchObject({ text: '{"a":2}' });
    await writeFile(path.join(downloads, 'aim-settings-2026-12-29 (1).json'), '{"a":3}');
    await expect(tasks.takeDownload({ dir: downloads, ...FAST })).resolves.toEqual({ name: 'aim-settings-2026-12-29 (1).json', text: '{"a":3}' });
  });

  it('does not take the browser\'s temporary file, and waits for the one that is finished', async () => {
    const tasks = e2eTasks(repoRoot, '');
    await writeFile(path.join(downloads, 'aim-settings-2026-12-29.json.crdownload'), '{"a":1}');
    const taken = tasks.takeDownload({ dir: downloads, intervalMs: 5, timeoutMs: 5000 });
    setTimeout(() => {
      void rename(path.join(downloads, 'aim-settings-2026-12-29.json.crdownload'), path.join(downloads, 'aim-settings-2026-12-29.json'));
    }, 50);
    await expect(taken).resolves.toMatchObject({ name: 'aim-settings-2026-12-29.json' });
  });

  it('waits for a folder that is not there yet, and fails past its bound with the names it saw', async () => {
    const tasks = e2eTasks(repoRoot, '');
    await writeFile(path.join(downloads, 'notes.txt'), '');
    await expect(tasks.takeDownload({ dir: downloads, intervalMs: 5, timeoutMs: 50 })).rejects.toThrow('No .json file in the downloads folder within 50 ms; it holds ["notes.txt"]');
    await expect(tasks.takeDownload({ dir: path.join(downloads, 'nowhere'), intervalMs: 5, timeoutMs: 20 })).rejects.toThrow('it holds []');
  });

  it('takes a file of a folder under the downloads folder as well', async () => {
    await mkdir(path.join(downloads, 'sub'), { recursive: true });
    await writeFile(path.join(downloads, 'sub', 'a.json'), '{}');
    await expect(e2eTasks(repoRoot, '').takeDownload({ dir: path.join(downloads, 'sub'), ...FAST })).resolves.toEqual({ name: 'a.json', text: '{}' });
  });

  it.each([['..', 'x'], ['apps', 'web', 'src'], ['e2e', 'import'], ['apps', 'web', 'cypress'], ['apps', 'web', 'cypress', 'e2e'], ['apps', 'web', 'cypress', 'downloads-not']])('refuses the folder %s, which is not the downloads folder or one under it', async (...parts) => {
    await writeFile(path.join(repoRoot, 'apps', 'web', 'cypress', 'tsconfig.json'), '{}').catch(() => undefined);
    await expect(e2eTasks(repoRoot, '').takeDownload({ dir: path.join(repoRoot, ...parts), ...FAST })).rejects.toThrow('cy.task download folders stay under apps/web/cypress/downloads/');
    expect(await readdir(path.join(repoRoot, 'apps', 'web', 'cypress'))).toContain('downloads');
  });

  it('refuses a call that would take apps/web/cypress/tsconfig.json, and leaves the file', async () => {
    const config = path.join(repoRoot, 'apps', 'web', 'cypress', 'tsconfig.json');
    await writeFile(config, '{}');
    await expect(e2eTasks(repoRoot, '').takeDownload({ dir: path.dirname(config), ...FAST })).rejects.toThrow('stay under apps/web/cypress/downloads/');
    expect(await readFile(config, 'utf8')).toBe('{}');
  });

  it('waits for a file whose data is not all there yet, and takes it whole on a later look', async () => {
    const tasks = e2eTasks(repoRoot, '');
    const file = path.join(downloads, 'aim-settings-2026-12-29.json');
    await writeFile(file, '{"head":{"kind":"aim-sett');
    const taken = tasks.takeDownload({ dir: downloads, intervalMs: 5, timeoutMs: 5000 });
    setTimeout(() => {
      void writeFile(file, '{"head":{"kind":"aim-settings"}}');
    }, 60);
    await expect(taken).resolves.toEqual({ name: 'aim-settings-2026-12-29.json', text: '{"head":{"kind":"aim-settings"}}' });
    expect(await readdir(downloads)).toEqual([]);
  });

  it('fails at its bound for a file that never parses, names what it last read, and leaves the file', async () => {
    await writeFile(path.join(downloads, 'half.json'), '{"head":{"kind":"aim-sett');
    await expect(e2eTasks(repoRoot, '').takeDownload({ dir: downloads, intervalMs: 5, timeoutMs: 50 })).rejects.toThrow(
      'No .json file in the downloads folder within 50 ms; it holds ["half.json"], and half.json read as "{\\"head\\":{\\"kind\\":\\"aim-sett", which is not JSON',
    );
    expect(await readdir(downloads)).toEqual(['half.json']);
  });

  it('does not take a folder that is named like a file', async () => {
    await mkdir(path.join(downloads, 'x.json'));
    await expect(e2eTasks(repoRoot, '').takeDownload({ dir: downloads, intervalMs: 5, timeoutMs: 30 })).rejects.toThrow('No .json file in the downloads folder');
  });
});
