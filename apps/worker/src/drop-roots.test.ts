import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { migrateDb, notificationLog, notifications, openDb, settings } from '@aim/core/db';
import { defaultImportRoot } from '@aim/core/platform';
import { createWorker } from './app.ts';
import type { WorkerHandle } from './app.ts';
import { dropRootMessage, dropRootProblems } from './drop-roots.ts';

const DROP = path.resolve('/srv/photos/drop');

type Exporter = Parameters<typeof dropRootProblems>[0]['exporters'][number];

const folder = (name: string, config: Record<string, unknown>, enabled = true): Exporter => ({
  id: name.toLowerCase(),
  type: 'folder',
  name,
  enabled,
  order: 0,
  config,
});

describe('dropRootProblems (review focus 5)', () => {
  it('refuses a root inside the drop folder or equal to it, and one that contains it', () => {
    const exporters = [
      folder('Inside', { root: path.join(DROP, 'phone', 'out') }),
      folder('Same', { root: DROP }),
      folder('Above', { root: path.dirname(DROP) }),
    ];
    expect(dropRootProblems({ exporters }, DROP)).toEqual([
      { path: 'exporters.0.config.root', message: 'Inside the drop folder', name: 'Inside', root: path.join(DROP, 'phone', 'out') },
      { path: 'exporters.1.config.root', message: 'Inside the drop folder', name: 'Same', root: DROP },
      { path: 'exporters.2.config.root', message: 'Contains the drop folder', name: 'Above', root: path.dirname(DROP) },
    ]);
  });

  it('checks the videos root and disabled instances too', () => {
    const exporters = [folder('Videos', { root: path.resolve('/srv/photos/inbox'), videos_root: path.join(DROP, 'clips') }, false)];
    expect(dropRootProblems({ exporters }, DROP)).toEqual([
      { path: 'exporters.0.config.videos_root', message: 'Inside the drop folder', name: 'Videos', root: path.join(DROP, 'clips') },
    ]);
  });

  it('checks the audio root too', () => {
    const exporters = [folder('Audio', { root: path.resolve('/srv/photos/inbox'), audio_root: path.join(DROP, 'takes') })];
    expect(dropRootProblems({ exporters }, DROP)).toEqual([
      { path: 'exporters.0.config.audio_root', message: 'Inside the drop folder', name: 'Audio', root: path.join(DROP, 'takes') },
    ]);
  });

  it('counts a folder instance that names no root as rooted at the default import root', () => {
    const root = defaultImportRoot(process.env);
    expect(dropRootProblems({ exporters: [folder('Default', {})] }, path.resolve(root))).toEqual([
      { path: 'exporters.0.config.root', message: 'Inside the drop folder', name: 'Default', root },
    ]);
  });

  it('leaves a root beside the drop folder, an empty videos root, a root that is not text and other exporter types alone', () => {
    const exporters = [
      folder('Beside', { root: `${DROP}-imported`, videos_root: '' }),
      folder('Sibling', { root: path.join(path.dirname(DROP), 'inbox') }),
      folder('Broken', { root: 42 }),
      { ...folder('Cloud', { root: DROP }), type: 'rclone' },
    ];
    expect(dropRootProblems({ exporters }, DROP)).toEqual([]);
  });
});

describe('dropRootMessage', () => {
  it('names the exporter, its root and the drop folder', () => {
    const root = path.join(DROP, 'out');
    const [problem] = dropRootProblems({ exporters: [folder('NAS', { root })] }, DROP);
    expect(dropRootMessage(problem!, DROP)).toBe(`exporter NAS root ${root} overlaps the drop folder ${DROP}`);
  });
});

describe('a stored root that overlaps the drop folder at start-up', () => {
  let dir: string;
  let worker: WorkerHandle | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'aim-drop-roots-'));
  });

  afterEach(async () => {
    await worker?.stop(1000);
    worker = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  it('is logged and sent to the notifiers as a system.error', async () => {
    const dropDir = path.join(dir, 'drop');
    const root = path.join(dropDir, 'imported');
    // Saved before AIM_DROP_DIR was set: the worker starts with the settings as they are stored.
    const db = openDb(path.join(dir, 'aim.db'));
    try {
      migrateDb(db);
      const doc = {
        version: 1,
        exporters: [{ id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0, config: { root } }],
        notifiers: [{ id: 'pager', type: 'recorder', name: 'Pager', events: ['system.error'] }],
      };
      db.insert(settings).values({ key: 'app', value: JSON.stringify(doc) }).run();
    } finally {
      db.sqlite.close();
    }
    const lines: string[] = [];
    worker = await createWorker({ configDir: dir, port: 0, log: (line) => lines.push(line), env: { TZ: 'UTC', AIM_DROP_DIR: dropDir }, sources: [] });
    await worker.notify.drain();
    expect(lines).toContain(`settings: exporter NAS root ${root} overlaps the drop folder ${dropDir}`);
    // The notifier's type is unknown, so the delivery fails at once: its log row is the trace.
    const sent = worker.db.select().from(notificationLog).where(eq(notificationLog.event, 'system.error')).all();
    expect(sent.map((n) => n.notifier_id)).toEqual(['pager']);
    // One path for every drop instance: the one that clashes is left out, not run beside the warning.
    expect(worker.drop).toBeUndefined();
    expect(worker.sources.entries().map((e) => e.instance)).toEqual(['upload']);
  });

  /** A worker whose stored settings hold a folder exporter at `root` and one stored drop instance over `dropDir`. */
  async function startWithStoredDrop(root: string, dropDir: string): Promise<WorkerHandle> {
    const db = openDb(path.join(dir, 'aim.db'));
    try {
      migrateDb(db);
      const doc = {
        version: 1,
        exporters: [{ id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0, config: { root } }],
        notifiers: [{ id: 'pager', type: 'recorder', name: 'Pager', events: ['system.error'] }],
        sources: [{ id: 'phone-sync', type: 'drop', name: 'Phone sync', config: { dir: dropDir } }],
      };
      db.insert(settings).values({ key: 'app', value: JSON.stringify(doc) }).run();
    } finally {
      db.sqlite.close();
    }
    return createWorker({ configDir: dir, port: 0, log: () => undefined, env: { TZ: 'UTC' } });
  }

  it('leaves out a stored drop instance whose dir holds an exporter root, with one system.error', async () => {
    const dropDir = path.join(dir, 'drop');
    await mkdir(dropDir, { recursive: true });
    worker = await startWithStoredDrop(path.join(dropDir, 'imported'), dropDir);
    await worker.notify.drain();
    expect(worker.sources.entries().map((e) => e.instance)).toEqual(['upload']);
    const sent = worker.db.select().from(notificationLog).where(eq(notificationLog.event, 'system.error')).all();
    expect(sent.map((n) => n.notifier_id)).toEqual(['pager']);
    const [entry] = worker.db.select().from(notifications).where(eq(notifications.event, 'system.error')).all();
    expect(entry?.body).toBe(`Source "Phone sync" (drop): exporter NAS root ${path.join(dropDir, 'imported')} overlaps the drop folder ${dropDir}`);
  });

  it('polls a stored drop instance whose dir clashes with no exporter root', async () => {
    const dropDir = path.join(dir, 'drop');
    await mkdir(dropDir, { recursive: true });
    worker = await startWithStoredDrop(path.join(dir, 'imported'), dropDir);
    await worker.notify.drain();
    expect(worker.sources.entries().map((e) => e.instance)).toEqual(['phone-sync', 'upload']);
    expect(worker.db.select().from(notifications).where(eq(notifications.event, 'system.error')).all()).toEqual([]);
  });
});
