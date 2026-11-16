import { eq } from 'drizzle-orm';
import { migrateDb, openDb, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { AimEvent } from '@aim/core/events';
import type { NotifyEvent } from '@aim/core/notifications';
import { EJECT_IN_USE_MESSAGE } from '@aim/core/plugins';
import type { DeviceInfo, EjectResult, Source, SourceSession } from '@aim/core/plugins';
import { defaultSettings } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { declared } from '../test/helpers/entries.ts';
import { Bus } from './bus.ts';
import { ConflictError, DeviceManager } from './devices.ts';
import type { SourceEntry } from './sources/entries.ts';

/**
 * The eject contract in the device manager (Task 192, design 6.2): Unmount for a source that has `eject` closes the session and then asks the
 * source; `ejected` keeps the card's row in the state `ejected` although its volume left the poll, until the same key reports media again or
 * 24 hours pass; `in_use` and a throw leave the card as it was; after a job `eject` is asked only with "Unmount when done" on. A source without
 * `eject` is the existing tests' (`devices.test.ts`).
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** The key (`DeviceInfo.devPath`) the stand-in reports its card under: one per drive letter. */
const E_DRIVE = 'volume:E';

let db: Db;
let settingsDoc: AppSettings;
let events: AimEvent[];
let notified: NotifyEvent[];
let log: string[];
let enqueued: string[];
let clock: number;

/** Every call the stand-in source and its sessions saw, in order: what the close-then-eject rule is read from. */
let calls: string[];
let opened: number;

/** What the stand-in's volumes are, by drive letter key; a test changes it between polls. */
let present: DeviceInfo[];
/** What `eject` does: a test replaces it. */
let ejectWith: (id: string) => Promise<EjectResult>;
let closeWith: () => Promise<void>;
let pollWith: (() => Promise<DeviceInfo[]>) | undefined;

const info = (id: string, devPath = E_DRIVE): DeviceInfo => ({ id, sourceKind: 'volumes', sourceInstance: 'volumes', devPath, label: id, fstype: 'exfat' });

function session(volumeId: string): SourceSession {
  return {
    volumeId,
    hasCameraFolders: async () => true,
    list: async function* () {},
    materialize: async () => '',
    close: async () => {
      calls.push(`close ${volumeId}`);
      await closeWith();
    },
  };
}

/** A source without `eject`: behaves as it does today. */
function plain(): Source {
  return {
    kind: 'volumes',
    poll: () => (pollWith ?? (async () => present))(),
    open: async (dev) => {
      opened += 1;
      calls.push(`open ${dev.id}`);
      return session(dev.id);
    },
  };
}

/** The same with `eject`, as Task 193's `volumes` will be, standing in for it. */
function ejecting(): Source {
  return {
    ...plain(),
    eject: async (id) => {
      calls.push(`eject ${id}`);
      return ejectWith(id);
    },
  };
}

const CAPS = { mounts: false, camera: false, cameraFolders: false, removable: true };

/** `sources` is asked at every poll when given (a settings change adds, rebuilds or removes entries); else the one entry of `source`. */
function make(source: Source = ejecting(), sources?: () => SourceEntry[]): DeviceManager {
  const bus = new Bus();
  bus.on((e) => events.push(e));
  const entry: SourceEntry = declared(source, { capabilities: CAPS, instance: 'volumes', name: 'Card reader' });
  return new DeviceManager({
    sources: sources ?? [entry],
    db,
    bus,
    settings: () => settingsDoc,
    enqueue: async (id) => {
      enqueued.push(id);
      return enqueued.length;
    },
    onDeviceRemoved: () => undefined,
    notify: (ev) => notified.push(ev),
    now: () => clock,
    log: (_level, line) => log.push(line),
    droppedDestinations: () => [],
  });
}

beforeEach(() => {
  db = openDb(':memory:');
  migrateDb(db);
  settingsDoc = defaultSettings();
  // Auto-import off: a card waits with its session open, which is where the owner presses Unmount.
  settingsDoc.general.auto_import = false;
  settingsDoc.exporters = [{ id: 'f1', type: 'folder', name: 'Folder', enabled: true, order: 0, config: {} }];
  events = [];
  notified = [];
  log = [];
  enqueued = [];
  calls = [];
  opened = 0;
  clock = Date.parse('2026-01-01T00:00:00Z');
  present = [info('1A2B-3C4D')];
  ejectWith = async () => ({ ejected: true });
  closeWith = async () => undefined;
  pollWith = undefined;
});

afterEach(() => {
  db.sqlite.close();
});

const stateOf = (dm: DeviceManager, id = '1A2B-3C4D'): string | undefined => dm.get(id)?.state;
const removedEvents = (): string[] => events.flatMap((e) => (e.type === 'device_removed' ? [e.id] : []));

/** A card plugged in and admitted, waiting with its session open. */
async function plugged(dm = make()): Promise<DeviceManager> {
  await dm.tick();
  expect(stateOf(dm)).toBe('waiting');
  expect(dm.get('1A2B-3C4D')?.session).toBeDefined();
  return dm;
}

describe('Unmount of a card whose source can eject', () => {
  it('closes the session first, then asks the source, and the card reads ejected', async () => {
    const dm = await plugged();
    calls = [];
    await dm.unmount('1A2B-3C4D');
    expect(calls).toEqual(['close 1A2B-3C4D', 'eject 1A2B-3C4D']);
    const device = dm.get('1A2B-3C4D');
    expect(device?.state).toBe('ejected');
    expect(device?.session).toBeUndefined();
    expect(device?.message).toBeUndefined();
  });

  it('announces the ejected state on the bus, with the source able to eject', async () => {
    const dm = await plugged();
    await dm.unmount('1A2B-3C4D');
    const last = events.filter((e) => e.type === 'device').at(-1);
    expect(last).toMatchObject({ type: 'device', device: { id: '1A2B-3C4D', state: 'ejected', ejects: true } });
    expect(dm.list()[0]).toMatchObject({ state: 'ejected', ejects: true });
  });

  it('asks the source for the card it was given, not another', async () => {
    present = [info('1A2B-3C4D'), info('5E6F-7A8B', 'volume:F')];
    const dm = make();
    await dm.tick();
    calls = [];
    await dm.unmount('5E6F-7A8B');
    expect(calls).toEqual(['close 5E6F-7A8B', 'eject 5E6F-7A8B']);
    expect(stateOf(dm, '1A2B-3C4D')).toBe('waiting');
    expect(stateOf(dm, '5E6F-7A8B')).toBe('ejected');
  });

  it('sends no card.removable for an Unmount, as before', async () => {
    const dm = await plugged();
    await dm.unmount('1A2B-3C4D');
    expect(notified.map((n) => n.name)).toEqual(['card.detected']);
  });

  it('a card the source says it cannot eject is treated as one without eject: closed, done, Unmounted', async () => {
    ejectWith = async () => ({ ejected: false, reason: 'unsupported', message: 'cannot' });
    const dm = await plugged();
    await dm.unmount('1A2B-3C4D');
    expect(calls).toEqual(['open 1A2B-3C4D', 'close 1A2B-3C4D', 'eject 1A2B-3C4D']);
    expect(dm.get('1A2B-3C4D')).toMatchObject({ state: 'done', message: 'Unmounted' });
    expect(dm.get('1A2B-3C4D')?.session).toBeUndefined();
  });

  it('a source without eject: closed, done, Unmounted, and no eject is asked', async () => {
    const dm = await plugged(make(plain()));
    await dm.unmount('1A2B-3C4D');
    expect(calls).toEqual(['open 1A2B-3C4D', 'close 1A2B-3C4D']);
    expect(dm.get('1A2B-3C4D')).toMatchObject({ state: 'done', message: 'Unmounted' });
    expect(dm.list()[0]?.ejects).toBeFalsy();
  });

  it('is refused while the card imports, and asks nothing of the source', async () => {
    const dm = await plugged();
    dm.jobStarted('1A2B-3C4D', 7);
    await expect(dm.unmount('1A2B-3C4D')).rejects.toBeInstanceOf(ConflictError);
    expect(calls).toEqual(['open 1A2B-3C4D']);
  });

  it('is refused for an ejected card: it offers no Unmount', async () => {
    const dm = await plugged();
    await dm.unmount('1A2B-3C4D');
    calls = [];
    await expect(dm.unmount('1A2B-3C4D')).rejects.toBeInstanceOf(ConflictError);
    expect(calls).toEqual([]);
  });
});

describe('an eject Windows refuses', () => {
  it('in_use leaves the card in its state and row, with the source message; the session stays closed', async () => {
    ejectWith = async () => ({ ejected: false, reason: 'in_use', message: EJECT_IN_USE_MESSAGE });
    const dm = await plugged();
    const rowBefore = db.select().from(volumes).where(eq(volumes.id, '1A2B-3C4D')).get();
    await dm.unmount('1A2B-3C4D');
    expect(calls).toEqual(['open 1A2B-3C4D', 'close 1A2B-3C4D', 'eject 1A2B-3C4D']);
    const device = dm.get('1A2B-3C4D');
    expect(device?.state).toBe('waiting');
    expect(device?.message).toBe(EJECT_IN_USE_MESSAGE);
    expect(device?.session).toBeUndefined();
    expect(db.select().from(volumes).where(eq(volumes.id, '1A2B-3C4D')).get()).toEqual(rowBefore);
    const last = events.filter((e) => e.type === 'device').at(-1);
    expect(last).toMatchObject({ device: { state: 'waiting', message: EJECT_IN_USE_MESSAGE } });
  });

  it('uses the message the source gave', async () => {
    ejectWith = async () => ({ ejected: false, reason: 'in_use', message: 'Held by Lightroom' });
    const dm = await plugged();
    await dm.unmount('1A2B-3C4D');
    expect(dm.get('1A2B-3C4D')?.message).toBe('Held by Lightroom');
  });

  it('a throwing eject reads as in_use: the card is never marked safe, and the failure is logged', async () => {
    ejectWith = async () => {
      throw new Error('helper died');
    };
    const dm = await plugged();
    await dm.unmount('1A2B-3C4D');
    const device = dm.get('1A2B-3C4D');
    expect(device?.state).toBe('waiting');
    expect(device?.message).toBe(EJECT_IN_USE_MESSAGE);
    expect(log.some((line) => line.includes('helper died'))).toBe(true);
  });

  it('a card that finished its job and is refused stays done with the message, and offers Unmount again', async () => {
    ejectWith = async () => ({ ejected: false, reason: 'in_use', message: EJECT_IN_USE_MESSAGE });
    const dm = await plugged();
    dm.jobStarted('1A2B-3C4D', 3);
    await dm.jobFinished('1A2B-3C4D', 'success');
    await dm.unmount('1A2B-3C4D');
    expect(dm.get('1A2B-3C4D')).toMatchObject({ state: 'done', message: EJECT_IN_USE_MESSAGE });
    ejectWith = async () => ({ ejected: true });
    await dm.unmount('1A2B-3C4D');
    expect(stateOf(dm)).toBe('ejected');
  });

  it('a close that fails is no eject: the card keeps its state and is never marked safe', async () => {
    closeWith = async () => {
      throw new Error('handle still open');
    };
    const dm = await plugged();
    await expect(dm.unmount('1A2B-3C4D')).rejects.toThrow('handle still open');
    expect(calls).toEqual(['open 1A2B-3C4D', 'close 1A2B-3C4D']);
    expect(stateOf(dm)).toBe('waiting');
  });
});

describe('an ejected card in the polls', () => {
  async function ejected(): Promise<DeviceManager> {
    const dm = await plugged();
    await dm.unmount('1A2B-3C4D');
    present = [];
    return dm;
  }

  it('survives polls that list nothing: its row stays and nothing is removed', async () => {
    const dm = await ejected();
    await dm.tick();
    await dm.tick();
    expect(stateOf(dm)).toBe('ejected');
    expect(removedEvents()).toEqual([]);
    expect(dm.list().map((d) => [d.id, d.state])).toEqual([['1A2B-3C4D', 'ejected']]);
  });

  it('is kept for 24 hours less a moment, then gone with a device_removed event', async () => {
    const dm = await ejected();
    clock += DAY_MS - 1;
    await dm.tick();
    expect(stateOf(dm)).toBe('ejected');
    clock += 1;
    await dm.tick();
    expect(dm.get('1A2B-3C4D')).toBeUndefined();
    expect(removedEvents()).toEqual(['1A2B-3C4D']);
  });

  it('is kept by the clock of the eject, not of the last poll', async () => {
    const dm = await ejected();
    for (let i = 0; i < 4; i += 1) {
      clock += DAY_MS / 5;
      await dm.tick();
    }
    expect(stateOf(dm)).toBe('ejected');
    clock += DAY_MS / 5;
    await dm.tick();
    expect(dm.get('1A2B-3C4D')).toBeUndefined();
  });

  it('is a new plug when the same key reports media again: a new card, a new session, the ejected row gone', async () => {
    const dm = await ejected();
    const before = dm.get('1A2B-3C4D');
    present = [info('1A2B-3C4D')];
    await dm.tick();
    const after = dm.get('1A2B-3C4D');
    expect(after).toBeDefined();
    expect(after).not.toBe(before);
    expect(after?.state).toBe('waiting');
    expect(after?.session).toBeDefined();
    expect(opened).toBe(2);
    expect(dm.list()).toHaveLength(1);
    expect(removedEvents()).toEqual(['1A2B-3C4D']);
  });

  it('is gone when a different card is put into the same slot, which is admitted as a new card', async () => {
    const dm = await ejected();
    present = [info('9999-0000')];
    await dm.tick();
    expect(dm.get('1A2B-3C4D')).toBeUndefined();
    expect(stateOf(dm, '9999-0000')).toBe('waiting');
    expect(dm.list().map((d) => d.id)).toEqual(['9999-0000']);
  });

  it('is gone when the same card comes back under another key, which is not held as a duplicate of the ejected row', async () => {
    const dm = await ejected();
    present = [info('1A2B-3C4D', 'volume:G')];
    await dm.tick();
    const device = dm.get('1A2B-3C4D');
    expect(device?.state).toBe('waiting');
    expect(device?.warning).toBeUndefined();
    expect(dm.list()).toHaveLength(1);
  });

  it('is left alone by another card going and coming', async () => {
    present = [info('1A2B-3C4D'), info('5E6F-7A8B', 'volume:F')];
    const dm = make();
    await dm.tick();
    await dm.unmount('1A2B-3C4D');
    present = [];
    await dm.tick();
    expect(dm.list().map((d) => [d.id, d.state]).sort()).toEqual([['1A2B-3C4D', 'ejected']]);
    present = [info('5E6F-7A8B', 'volume:F')];
    await dm.tick();
    expect(stateOf(dm, '1A2B-3C4D')).toBe('ejected');
    expect(stateOf(dm, '5E6F-7A8B')).toBe('waiting');
  });

  it('is neither dropped nor re-added by a poll that fails, whose cards are otherwise kept', async () => {
    const dm = await ejected();
    pollWith = async () => {
      throw new Error('helper restarting');
    };
    await dm.tick();
    expect(stateOf(dm)).toBe('ejected');
    expect(removedEvents()).toEqual([]);
    pollWith = undefined;
    present = [info('1A2B-3C4D')];
    await dm.tick();
    expect(stateOf(dm)).toBe('waiting');
  });

  it('starts no job and has no session to open', async () => {
    const dm = await ejected();
    await dm.tick();
    await expect(dm.openSession('1A2B-3C4D')).rejects.toBeInstanceOf(ConflictError);
    expect(enqueued).toEqual([]);
    expect(opened).toBe(1);
  });

  describe('when its source instance is removed in the settings (ledger 445)', () => {
    /** The instance 'volumes' lists the card; any other lists nothing, so the card is only ever the first one's. */
    const entryOf = (instance = 'volumes'): SourceEntry =>
      declared(instance === 'volumes' ? ejecting() : { ...plain(), poll: async () => [] }, { capabilities: CAPS, instance, name: 'Card reader' });

    it('is gone with a device_removed event at the next poll, not 24 hours later', async () => {
      let entries = [entryOf()];
      const dm = make(undefined, () => entries);
      await dm.tick();
      await dm.unmount('1A2B-3C4D');
      present = [];
      await dm.tick();
      expect(stateOf(dm)).toBe('ejected');
      entries = [];
      await dm.tick();
      expect(dm.get('1A2B-3C4D')).toBeUndefined();
      expect(removedEvents()).toEqual(['1A2B-3C4D']);
    });

    it('stays when the instance is rebuilt by a settings change (a new entry of the same instance id), and goes when another instance remains', async () => {
      let entries = [entryOf(), entryOf('other')];
      const dm = make(undefined, () => entries);
      await dm.tick();
      await dm.unmount('1A2B-3C4D');
      present = [];
      entries = [entryOf(), entryOf('other')];
      await dm.tick();
      expect(stateOf(dm)).toBe('ejected');
      entries = [entryOf('other')];
      await dm.tick();
      expect(dm.get('1A2B-3C4D')).toBeUndefined();
    });
  });

  it('is not brought back by a settings re-evaluation', async () => {
    const dm = await ejected();
    expect(await dm.reevaluate('1A2B-3C4D')).toBe(false);
    expect(stateOf(dm)).toBe('ejected');
    expect(opened).toBe(1);
  });
});

describe('a source that changes to one that cannot eject while the card is being unmounted (ledger 457 M1)', () => {
  it('leaves the card unmounted and not ejecting, so its Import is not refused for ever', async () => {
    let entries = [declared(ejecting(), { capabilities: CAPS, instance: 'volumes', name: 'Card reader' })];
    const dm = make(undefined, () => entries);
    await dm.tick();
    expect(stateOf(dm)).toBe('waiting');
    // The settings change swaps the instance for one whose source has no eject while the session is closing.
    closeWith = async () => {
      entries = [declared(plain(), { capabilities: CAPS, instance: 'volumes', name: 'Card reader' })];
      await dm.tick();
    };
    await dm.unmount('1A2B-3C4D');
    expect(dm.get('1A2B-3C4D')?.ejecting).toBeFalsy();
    expect(stateOf(dm)).toBe('done');
    expect(dm.get('1A2B-3C4D')?.message).toBe('Unmounted');
    await expect(dm.openSession('1A2B-3C4D')).resolves.toBeDefined();
  });
});

describe('a poll that runs while the eject is in flight', () => {
  /** An eject that answers when the test says so. */
  function held(): { release: (r: EjectResult) => void; started: Promise<void> } {
    let release: (r: EjectResult) => void = () => undefined;
    let started: () => void = () => undefined;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    ejectWith = () =>
      new Promise<EjectResult>((resolve) => {
        release = resolve;
        started();
      });
    return { release: (r) => release(r), started: startedPromise };
  }

  it('does not drop the card when Windows has already taken the volume out of the poll: it reads ejected when the eject answers', async () => {
    const hold = held();
    const dm = await plugged();
    const unmounting = dm.unmount('1A2B-3C4D');
    await hold.started;
    present = [];
    await dm.tick();
    expect(dm.get('1A2B-3C4D')).toBeDefined();
    hold.release({ ejected: true });
    await unmounting;
    expect(stateOf(dm)).toBe('ejected');
    expect(removedEvents()).toEqual([]);
  });

  it('a refused eject then lets the next poll remove a card that really left', async () => {
    const hold = held();
    const dm = await plugged();
    const unmounting = dm.unmount('1A2B-3C4D');
    await hold.started;
    present = [];
    await dm.tick();
    hold.release({ ejected: false, reason: 'in_use', message: EJECT_IN_USE_MESSAGE });
    await unmounting;
    expect(stateOf(dm)).toBe('waiting');
    await dm.tick();
    expect(dm.get('1A2B-3C4D')).toBeUndefined();
    expect(removedEvents()).toEqual(['1A2B-3C4D']);
  });

  it('a card pulled and removed before the eject answered is not brought back as an ejected row', async () => {
    const hold = held();
    const dm = await plugged();
    const unmounting = dm.unmount('1A2B-3C4D');
    await hold.started;
    present = [info('7777-8888')];
    await dm.tick();
    // A different card took the slot: the old one went with the poll.
    expect(dm.get('1A2B-3C4D')).toBeUndefined();
    hold.release({ ejected: true });
    await unmounting;
    expect(dm.get('1A2B-3C4D')).toBeUndefined();
    expect(stateOf(dm, '7777-8888')).toBe('waiting');
  });
});

describe('after a job', () => {
  async function finished(status: 'success' | 'failed' | 'cancelled' = 'success'): Promise<DeviceManager> {
    const dm = await plugged();
    dm.jobStarted('1A2B-3C4D', 9);
    calls = [];
    await dm.jobFinished('1A2B-3C4D', status);
    return dm;
  }

  it('asks nothing of the source with Unmount when done off: the card reads done, its session still open', async () => {
    settingsDoc.general.unmount_when_done = false;
    const dm = await finished();
    expect(calls).toEqual([]);
    expect(dm.get('1A2B-3C4D')?.state).toBe('done');
    expect(dm.get('1A2B-3C4D')?.session).toBeDefined();
    expect(notified.map((n) => n.name)).toEqual(['card.detected']);
  });

  it('closes the session, then ejects, with Unmount when done on: ejected, and card.removable is sent', async () => {
    settingsDoc.general.unmount_when_done = true;
    const dm = await finished();
    expect(calls).toEqual(['close 1A2B-3C4D', 'eject 1A2B-3C4D']);
    expect(stateOf(dm)).toBe('ejected');
    expect(dm.get('1A2B-3C4D')?.session).toBeUndefined();
    expect(notified.map((n) => n.name)).toEqual(['card.detected', 'card.removable']);
  });

  it('a refused eject leaves the card done with the message, and sends no card.removable', async () => {
    settingsDoc.general.unmount_when_done = true;
    ejectWith = async () => ({ ejected: false, reason: 'in_use', message: EJECT_IN_USE_MESSAGE });
    const dm = await finished();
    expect(dm.get('1A2B-3C4D')).toMatchObject({ state: 'done', message: EJECT_IN_USE_MESSAGE });
    expect(notified.map((n) => n.name)).toEqual(['card.detected']);
  });

  it('a throwing eject after a job reads as refused', async () => {
    settingsDoc.general.unmount_when_done = true;
    ejectWith = async () => {
      throw new Error('boom');
    };
    const dm = await finished();
    expect(dm.get('1A2B-3C4D')).toMatchObject({ state: 'done', message: EJECT_IN_USE_MESSAGE });
    expect(notified.map((n) => n.name)).toEqual(['card.detected']);
  });

  it('an eject the source cannot do reads as an unmount: done, session closed, card.removable as for any unmounted card', async () => {
    settingsDoc.general.unmount_when_done = true;
    ejectWith = async () => ({ ejected: false, reason: 'unsupported', message: 'cannot' });
    const dm = await finished();
    expect(dm.get('1A2B-3C4D')?.state).toBe('done');
    expect(dm.get('1A2B-3C4D')?.session).toBeUndefined();
    expect(notified.map((n) => n.name)).toEqual(['card.detected', 'card.removable']);
  });

  it('never ejects when the session would not close', async () => {
    settingsDoc.general.unmount_when_done = true;
    closeWith = async () => {
      throw new Error('handle still open');
    };
    const dm = await finished();
    expect(calls).toEqual(['close 1A2B-3C4D']);
    expect(dm.get('1A2B-3C4D')?.state).toBe('done');
    expect(notified.map((n) => n.name)).toEqual(['card.detected']);
  });

  it('never ejects after a failed job: the card is left alone', async () => {
    settingsDoc.general.unmount_when_done = true;
    const dm = await finished('failed');
    expect(calls.some((c) => c.startsWith('eject'))).toBe(false);
    expect(dm.get('1A2B-3C4D')?.state).toBe('error');
  });

  it('a source without eject keeps today: closed and removable, no eject, state done', async () => {
    settingsDoc.general.unmount_when_done = true;
    const dm = await plugged(make(plain()));
    dm.jobStarted('1A2B-3C4D', 4);
    calls = [];
    await dm.jobFinished('1A2B-3C4D', 'success');
    expect(calls).toEqual(['close 1A2B-3C4D']);
    expect(stateOf(dm)).toBe('done');
    expect(notified.map((n) => n.name)).toEqual(['card.detected', 'card.removable']);
  });

  it('a cancelled job is a done card: it is ejected like a finished one', async () => {
    settingsDoc.general.unmount_when_done = true;
    const dm = await finished('cancelled');
    expect(stateOf(dm)).toBe('ejected');
  });
});
