import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { migrateDb, notificationLog, openDb, settings } from '@aim/core/db';
import type { NotifyEvent } from '@aim/core/notifications';
import { createWorker } from './app.ts';
import type { WorkerHandle } from './app.ts';
import { dropRootProblems, reportDropRoots } from './drop-roots.ts';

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

  it('counts a folder instance that names no root as rooted at /import', () => {
    expect(dropRootProblems({ exporters: [folder('Default', {})] }, path.resolve('/import'))).toEqual([
      { path: 'exporters.0.config.root', message: 'Inside the drop folder', name: 'Default', root: '/import' },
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

describe('reportDropRoots', () => {
  it('logs each overlap and raises it as a system.error', () => {
    const lines: string[] = [];
    const events: NotifyEvent[] = [];
    const root = path.join(DROP, 'out');
    const at = new Date('2026-11-05T12:00:00Z');
    reportDropRoots({ exporters: [folder('NAS', { root })] }, DROP, (line) => lines.push(line), (ev) => events.push(ev), at);
    expect(lines).toEqual([`settings: exporter NAS root ${root} overlaps the drop folder ${DROP}`]);
    expect(events).toEqual([
      { name: 'system.error', at: '2026-11-05T12:00:00.000Z', message: `exporter NAS root ${root} overlaps the drop folder ${DROP}` },
    ]);
  });

  it('checks nothing while no drop folder is set', () => {
    const said: string[] = [];
    reportDropRoots({ exporters: [folder('NAS', { root: DROP })] }, undefined, (line) => said.push(line), (ev) => said.push(ev.name));
    expect(said).toEqual([]);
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
  });
});
