import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { migrateDb, openDb } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { NotifyEvent } from '@aim/core/notifications';
import type { DeviceInfo, Source, SourceSession } from '@aim/core/plugins';
import { defaultSettings } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { declared } from '../test/helpers/entries.ts';
import { Bus } from './bus.ts';
import { DeviceManager } from './devices.ts';

/**
 * R361 (Task 170): the gate's mid-gate settle check sits just before `card.detected`, after every await. A drop folder polled
 * settling again while the gate was opening it takes no `card.detected` and no job; the check clears the revision the folder was
 * acted on at (so it is gated again once it has settled, even back at that revision), and the session the gate opened is kept,
 * not closed. `devices.test.ts` holds the settle cases among the drop folder's; these are the ones that name the ordering.
 */

const ID = 'drop-phone';
const A = '1:10:1000';
const B = '2:30:2000';
const FOLDER = { id: 'f1', type: 'folder', name: 'Folder', enabled: true, order: 0, config: {} };

let db: Db;
let root: string;
let settingsDoc: AppSettings;
let enqueued: Array<[string, string]>;
let notified: NotifyEvent[];
let closed: string[];

const folder = (revision: string, settling = false): DeviceInfo => ({
  id: ID,
  sourceKind: 'drop',
  sourceInstance: 'drop',
  label: 'phone',
  model: 'Drop folder',
  fstype: 'drop',
  size: Number(revision.split(':')[1]),
  revision,
  ...(settling ? { settling: true as const } : {}),
});

function dropSession(): SourceSession {
  return {
    volumeId: ID,
    kind: 'drop' as const,
    hasCameraFolders: async () => true,
    list: async function* () {},
    materialize: async () => '',
    close: async () => {
      closed.push(ID);
    },
  };
}

/** The drop source as the manager sees it: each poll reports `info`; the first open is held until `finishOpen()`. */
function heldDrop(info: DeviceInfo) {
  let release = (): void => {};
  const src = {
    kind: 'drop' as const,
    info,
    opens: 0,
    opening: false,
    poll: async () => [src.info],
    open: (): Promise<SourceSession> => {
      src.opens++;
      if (src.opens > 1) return Promise.resolve(dropSession());
      src.opening = true;
      return new Promise((resolve) => {
        release = () => resolve(dropSession());
      });
    },
    finishOpen: () => release(),
  };
  return src;
}

function make(source: Source): DeviceManager {
  return new DeviceManager({
    sources: [declared(source)],
    db,
    bus: new Bus(),
    settings: () => settingsDoc,
    enqueue: async (id, trigger) => {
      enqueued.push([id, trigger]);
      return enqueued.length;
    },
    onDeviceRemoved: () => {},
    notify: (ev) => notified.push(ev),
    now: () => Date.parse('2026-01-01T00:00:00Z'),
  });
}

/** Lets pending callbacks run until `pred` holds. */
async function until(pred: () => boolean, turns = 1000): Promise<void> {
  for (let turn = 0; !pred(); turn++) {
    if (turn >= turns) throw new Error(`until: the condition did not hold after ${turns} turns`);
    await new Promise((r) => setImmediate(r)); // NOSONAR S9382: a polling wait, one turn at a time by design
  }
}

beforeEach(async () => {
  db = openDb(':memory:');
  migrateDb(db);
  root = await mkdtemp(path.join(tmpdir(), 'aim-devices-mid-gate-'));
  settingsDoc = defaultSettings();
  settingsDoc.exporters = [FOLDER];
  enqueued = [];
  notified = [];
  closed = [];
});

afterEach(async () => {
  db.sqlite.close();
  await rm(root, { recursive: true, force: true });
});

/** A manager whose folder's first gate is held in its open (its last await); the gate goes on at `finishOpen()`. */
async function gateHeldOpen() {
  const src = heldDrop(folder(A));
  const dm = make(src);
  const admitting = dm.tick();
  await until(() => src.opening);
  return { src, dm, admitting };
}

describe('the mid-gate settle check of a drop folder (R361)', () => {
  it('R361: a settle polled during the gate’s last await is seen after it: no card.detected, no job, Settling…, and the opened session is kept', async () => {
    const { src, dm, admitting } = await gateHeldOpen();
    src.info = folder(B, true);
    await dm.tick();
    // The poll found it settling while the gate held it: nothing else happened to the folder.
    expect({ enqueued, notified }).toEqual({ enqueued: [], notified: [] });

    src.finishOpen();
    await admitting;
    expect(dm.get(ID)).toMatchObject({ state: 'detected', message: 'Settling…' });
    expect({ enqueued, notified, closed }).toEqual({ enqueued: [], notified: [], closed: [] });
  });

  it('R361: the check clears the revision acted on: the folder settling back at the revision it was gated at is gated again, card.detected once', async () => {
    const { src, dm, admitting } = await gateHeldOpen();
    src.info = folder(B, true);
    await dm.tick();
    src.finishOpen();
    await admitting;

    // Back at A. Had the check kept A as acted on, this revision would read as already gated and nothing would start.
    src.info = folder(A);
    await dm.tick();
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 1 });
    expect({ enqueued, notified: notified.map((n) => n.name), opens: src.opens }).toEqual({ enqueued: [[ID, 'auto']], notified: ['card.detected'], opens: 2 });
  });

  it('R361: reads the poll as it is at the check, not as it was when the gate began: a settle that already ended is no settle', async () => {
    const { src, dm, admitting } = await gateHeldOpen();
    src.info = folder(B, true);
    await dm.tick();
    src.info = folder(B);
    await dm.tick();
    src.finishOpen();
    await admitting;

    // The folder is settled at the check: the gate goes on to card.detected and the job.
    expect(dm.get(ID)).toMatchObject({ state: 'importing', jobId: 1 });
    expect({ enqueued, notified: notified.map((n) => n.name) }).toEqual({ enqueued: [[ID, 'auto']], notified: ['card.detected'] });
  });
});
