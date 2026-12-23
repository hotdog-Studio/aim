import { eq } from 'drizzle-orm';
import { migrateDb, openDb, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { AimEvent } from '@aim/core/events';
import type { NotifyEvent } from '@aim/core/notifications';
import type { Platform } from '@aim/core/platform';
import { EJECT_IN_USE_MESSAGE, EJECT_IN_USE_MESSAGE_LINUX } from '@aim/core/plugins';
import type { DeviceInfo, EjectResult, Source, SourceSession } from '@aim/core/plugins';
import { defaultSettings } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { declared } from '../test/helpers/entries.ts';
import { Bus } from './bus.ts';
import { CLOSE_TIMEOUT_MESSAGE, ConflictError, DeviceManager, EJECT_DEADLINE_MS, EJECT_STALL_HOLD_MS, EJECT_STALLED_MESSAGE, EJECT_TIMEOUT_MESSAGE, EJECT_TIMEOUT_MESSAGE_LINUX } from './devices.ts';
import type { PollTimer } from './devices.ts';

/**
 * The eject against its races: a poll whose listing was taken before the eject answered, commands that arrive
 * while an eject is in flight, and an eject that never answers. The stand-in source's `poll()` and `eject()` return promises the test
 * settles by hand, in the order the race needs; the clock and the timers are injected, nothing waits.
 */

const KEY = 'volume:E';
const ID = '1A2B-3C4D';

/** A promise the test settles. */
interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
}
function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const info = (id = ID, devPath = KEY): DeviceInfo => ({ id, sourceKind: 'volumes', sourceInstance: 'volumes', devPath, label: id, fstype: 'exfat' });
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

let db: Db;
let settingsDoc: AppSettings;
let events: AimEvent[];
let notified: NotifyEvent[];
let log: string[];
let clock: number;
let calls: string[];
let opened: number;
/** Every `poll()` call, in order, waiting for the test to give its listing. */
let polls: Array<Deferred<DeviceInfo[]>>;
/** Every `eject()` call, in order, waiting for the test to answer. */
let ejects: Array<Deferred<EjectResult>>;
/** While set, a session's `close()` waits for the test. */
let closeGate: Deferred<void> | undefined;
let scheduled: Array<{ fn: () => void; ms: number; what: string; live: boolean }>;

const timer: PollTimer = (fn, ms, what) => {
  const entry = { fn, ms, what, live: true };
  scheduled.push(entry);
  return () => {
    entry.live = false;
  };
};

function session(volumeId: string): SourceSession {
  return {
    volumeId,
    hasCameraFolders: async () => true,
    list: async function* () {},
    materialize: async () => '',
    close: async () => {
      calls.push(`close ${volumeId}`);
      await closeGate?.promise;
    },
  };
}

const source: Source = {
  kind: 'volumes',
  poll: () => {
    const next = deferred<DeviceInfo[]>();
    polls.push(next);
    return next.promise;
  },
  open: async (dev) => {
    opened += 1;
    calls.push(`open ${dev.id}`);
    return session(dev.id);
  },
  eject: (id) => {
    calls.push(`eject ${id}`);
    const next = deferred<EjectResult>();
    ejects.push(next);
    return next.promise;
  },
};

const CAPS = { mounts: false, camera: false, cameraFolders: false, removable: true };

function make(platform?: Platform): DeviceManager {
  const bus = new Bus();
  bus.on((e) => events.push(e));
  return new DeviceManager({
    sources: [declared(source, { capabilities: CAPS, instance: 'volumes', name: 'Card reader' })],
    db,
    bus,
    settings: () => settingsDoc,
    enqueue: async () => 1,
    onDeviceRemoved: () => undefined,
    notify: (ev) => notified.push(ev),
    now: () => clock,
    log: (_level, line) => log.push(line),
    timer,
    droppedDestinations: () => [],
    platform,
  });
}

beforeEach(() => {
  db = openDb(':memory:');
  migrateDb(db);
  settingsDoc = defaultSettings();
  settingsDoc.general.auto_import = false;
  settingsDoc.exporters = [{ id: 'f1', type: 'folder', name: 'Folder', enabled: true, order: 0, config: {} }];
  events = [];
  notified = [];
  log = [];
  calls = [];
  opened = 0;
  polls = [];
  ejects = [];
  closeGate = undefined;
  scheduled = [];
  clock = Date.parse('2026-01-01T00:00:00Z');
});
afterEach(() => {
  db.sqlite.close();
});

const removed = (): string[] => events.flatMap((e) => (e.type === 'device_removed' ? [e.id] : []));
const stateOf = (dm: DeviceManager, id = ID): string | undefined => dm.get(id)?.state;

/** The nth poll answers with `list`; the manager is given the turns it needs to take it. */
async function answerPoll(n: number, list: DeviceInfo[]): Promise<void> {
  await flush();
  polls[n]!.resolve(list);
  await flush();
}

/** A tick, answered with the card, and the card admitted: waiting, its session open. */
async function plugged(platform?: Platform): Promise<DeviceManager> {
  const dm = make(platform);
  const ticking = dm.tick();
  await answerPoll(0, [info()]);
  await ticking;
  expect(stateOf(dm)).toBe('waiting');
  expect(opened).toBe(1);
  return dm;
}

/** An Unmount whose eject is on its way: resolves once the source has been asked. */
async function unmounting(dm: DeviceManager): Promise<{ done: Promise<void> }> {
  const done = dm.unmount(ID);
  await flush();
  expect(ejects).toHaveLength(1);
  return { done }; // wrapped: an async function would otherwise wait for the Unmount itself
}

describe('a poll whose listing was taken before the eject answered', () => {
  it('does not drop the fresh ejected row nor re-admit the card: a listing begun while the eject was in flight', async () => {
    const dm = await plugged();
    const { done: pending } = await unmounting(dm);
    const ticking = dm.tick();
    await flush(); // the poll has asked the source and waits for its listing
    ejects[0]!.resolve({ ejected: true });
    await pending;
    expect(stateOf(dm)).toBe('ejected');
    polls[1]!.resolve([info()]); // the stale listing: the volume was still listed when it was taken
    await ticking;
    expect(stateOf(dm)).toBe('ejected');
    expect(removed()).toEqual([]);
    expect(opened).toBe(1);
    expect(notified.map((n) => n.name)).toEqual(['card.detected']);
    expect(dm.list()).toHaveLength(1);
  });

  it('the same for a listing begun before the Unmount was pressed', async () => {
    const dm = await plugged();
    const ticking = dm.tick();
    await flush();
    const { done: pending } = await unmounting(dm);
    ejects[0]!.resolve({ ejected: true });
    await pending;
    polls[1]!.resolve([info()]);
    await ticking;
    expect(stateOf(dm)).toBe('ejected');
    expect(removed()).toEqual([]);
    expect(opened).toBe(1);
  });

  it('a stale listing of the card under another key adds no ghost card either', async () => {
    const dm = await plugged();
    const { done: pending } = await unmounting(dm);
    const ticking = dm.tick();
    await flush();
    ejects[0]!.resolve({ ejected: true });
    await pending;
    polls[1]!.resolve([info(ID, 'volume:F')]);
    await ticking;
    expect(dm.list().map((d) => [d.id, d.state])).toEqual([[ID, 'ejected']]);
    expect(opened).toBe(1);
  });

  it('a listing taken after the eject answered is a real re-plug: a new plug, the ejected row gone', async () => {
    const dm = await plugged();
    const { done: pending } = await unmounting(dm);
    ejects[0]!.resolve({ ejected: true });
    await pending;
    const before = dm.get(ID);
    const ticking = dm.tick();
    await answerPoll(1, [info()]);
    await ticking;
    expect(dm.get(ID)).not.toBe(before);
    expect(stateOf(dm)).toBe('waiting');
    expect(opened).toBe(2);
    expect(removed()).toEqual([ID]);
  });

  it('two polls in turn: the one that straddles leaves the row, the next one, begun after the eject, is the new plug; a tick during a poll starts no second one', async () => {
    const dm = await plugged();
    const { done: pending } = await unmounting(dm);
    const straddling = dm.tick();
    await flush();
    await dm.tick(); // joins nothing and polls nothing: one poll at a time
    expect(polls).toHaveLength(2);
    ejects[0]!.resolve({ ejected: true });
    await pending;
    polls[1]!.resolve([info()]);
    await straddling;
    expect(stateOf(dm)).toBe('ejected');
    const next = dm.tick();
    await answerPoll(2, [info()]);
    await next;
    expect(stateOf(dm)).toBe('waiting');
    expect(opened).toBe(2);
    expect(removed()).toEqual([ID]);
  });

  it('polls after the eject that no longer list the card (the source keeps an ejected card out of its listing) leave the row ejected, and open nothing', async () => {
    const dm = await plugged();
    const { done: pending } = await unmounting(dm);
    ejects[0]!.resolve({ ejected: true });
    await pending;
    for (const n of [1, 2, 3]) {
      const ticking = dm.tick();
      await answerPoll(n, []);
      await ticking;
      expect(stateOf(dm)).toBe('ejected');
    }
    expect(removed()).toEqual([]);
    expect(opened).toBe(1);
    expect(notified.map((n) => n.name)).toEqual(['card.detected']);
  });

  it('a stale listing after the 24 hours still lets the row expire', async () => {
    const dm = await plugged();
    const { done: pending } = await unmounting(dm);
    ejects[0]!.resolve({ ejected: true });
    await pending;
    clock += 24 * 60 * 60 * 1000;
    const ticking = dm.tick();
    await answerPoll(1, []);
    await ticking;
    expect(dm.get(ID)).toBeUndefined();
  });
});

describe('commands while an eject is in flight', () => {
  it('a second Unmount is refused with 409 and asks the source nothing: one eject, one close; the first decides the row', async () => {
    const dm = await plugged();
    const { done: first } = await unmounting(dm);
    await expect(dm.unmount(ID)).rejects.toBeInstanceOf(ConflictError);
    expect(calls.filter((c) => c.startsWith('eject'))).toEqual(['eject 1A2B-3C4D']);
    expect(calls.filter((c) => c.startsWith('close'))).toEqual(['close 1A2B-3C4D']);
    ejects[0]!.resolve({ ejected: true });
    await first;
    expect(dm.get(ID)).toMatchObject({ state: 'ejected', message: undefined });
  });

  it('a refused first Unmount leaves the row as before, with its one message, whatever the second one was refused', async () => {
    const dm = await plugged();
    const before = { state: dm.get(ID)?.state, message: dm.get(ID)?.message };
    const { done: first } = await unmounting(dm);
    await expect(dm.unmount(ID)).rejects.toBeInstanceOf(ConflictError);
    ejects[0]!.resolve({ ejected: false, reason: 'in_use', message: EJECT_IN_USE_MESSAGE });
    await first;
    expect(dm.get(ID)).toMatchObject({ state: before.state, message: EJECT_IN_USE_MESSAGE });
    expect(before.message).not.toBe(EJECT_IN_USE_MESSAGE);
    expect(calls.filter((c) => c.startsWith('eject'))).toHaveLength(1);
  });

  it('a throwing first eject reads the same: the state kept, the generic message, nothing from the refused second one', async () => {
    const dm = await plugged();
    const { done: first } = await unmounting(dm);
    await expect(dm.unmount(ID)).rejects.toBeInstanceOf(ConflictError);
    ejects[0]!.reject(new Error('helper died'));
    await first;
    expect(dm.get(ID)).toMatchObject({ state: 'waiting', message: EJECT_IN_USE_MESSAGE });
    expect(dm.get(ID)?.ejecting).toBeFalsy();
  });

  it('after the refusal the card can be unmounted again', async () => {
    const dm = await plugged();
    const { done: first } = await unmounting(dm);
    ejects[0]!.resolve({ ejected: false, reason: 'in_use', message: EJECT_IN_USE_MESSAGE });
    await first;
    const second = dm.unmount(ID);
    await flush();
    ejects[1]!.resolve({ ejected: true });
    await second;
    expect(stateOf(dm)).toBe('ejected');
  });

  it('a session open is refused with 409 and the state is untouched', async () => {
    const dm = await plugged();
    const { done: first } = await unmounting(dm);
    await expect(dm.openSession(ID)).rejects.toBeInstanceOf(ConflictError);
    expect(opened).toBe(1);
    expect(stateOf(dm)).toBe('waiting');
    ejects[0]!.resolve({ ejected: false, reason: 'in_use', message: EJECT_IN_USE_MESSAGE });
    await first;
    expect(stateOf(dm)).toBe('waiting');
  });

  it('a refusal does not write its message over a state something else gave the card meanwhile', async () => {
    const dm = await plugged();
    const { done: first } = await unmounting(dm);
    dm.setState(ID, 'error', 'Mount failed');
    ejects[0]!.resolve({ ejected: false, reason: 'in_use', message: EJECT_IN_USE_MESSAGE });
    await first;
    expect(dm.get(ID)).toMatchObject({ state: 'error', message: 'Mount failed' });
  });

  it('a card still being detected is not unmounted: the add-time gate is not raced', async () => {
    const dm = make();
    const ticking = dm.tick();
    await answerPoll(0, [info()]);
    await ticking;
    dm.setState(ID, 'detected'); // as while the add-time gate is still opening the card
    await expect(dm.unmount(ID)).rejects.toBeInstanceOf(ConflictError);
    expect(calls.filter((c) => c.startsWith('eject'))).toEqual([]);
  });

  it('un-ignoring a card during its eject opens no session; after a refusal the card is gated again', async () => {
    db.insert(volumes).values({ id: ID, ignored: 1 }).run();
    const dm = make();
    const ticking = dm.tick();
    await answerPoll(0, [info()]);
    await ticking;
    expect(stateOf(dm)).toBe('ignored');
    const { done: first } = await unmounting(dm);
    db.update(volumes).set({ ignored: 0 }).where(eq(volumes.id, ID)).run();
    expect(await dm.reevaluate(ID)).toBe(false);
    expect(opened).toBe(0);
    ejects[0]!.resolve({ ejected: false, reason: 'in_use', message: EJECT_IN_USE_MESSAGE });
    await first; // the Unmount re-evaluates the card once the eject is refused
    expect(opened).toBe(1);
    expect(stateOf(dm)).toBe('waiting');
  });

  it('a user Unmount while the finished job is releasing and ejecting is refused, and the job\'s eject decides the row', async () => {
    const dm = await plugged();
    dm.jobStarted(ID, 5);
    closeGate = deferred<void>();
    const finishing = dm.jobFinished(ID, 'success');
    await flush();
    await expect(dm.unmount(ID)).rejects.toBeInstanceOf(ConflictError);
    closeGate.resolve();
    await flush();
    expect(ejects).toHaveLength(1);
    ejects[0]!.resolve({ ejected: true });
    await finishing;
    expect(stateOf(dm)).toBe('ejected');
    expect(calls.filter((c) => c.startsWith('eject'))).toHaveLength(1);
  });
});

describe('an eject that never answers (the deadline)', () => {
  const label = `the eject of ${ID}`;
  const fire = (): void => {
    const entry = scheduled.find((s) => s.what === label && s.live);
    if (entry === undefined) throw new Error('no live bound for the eject');
    entry.fn();
  };

  it('is bounded at 15 s, which is longer than the helper\'s 2 s lock window and 3 s verification', async () => {
    const dm = await plugged();
    const { done: first } = await unmounting(dm);
    expect(scheduled.filter((s) => s.what === label).map((s) => s.ms)).toEqual([EJECT_DEADLINE_MS]);
    expect(EJECT_DEADLINE_MS).toBeGreaterThan(5000);
    ejects[0]!.resolve({ ejected: true });
    await first;
    expect(scheduled.find((s) => s.what === label)?.live).toBe(false);
  });

  it('on a Linux worker the time-out reads in words that name no Windows; the Windows sentence is unchanged', async () => {
    const dm = await plugged('linux');
    const { done: first } = await unmounting(dm);
    fire();
    await first;
    expect(dm.get(ID)).toMatchObject({ state: 'waiting', message: EJECT_TIMEOUT_MESSAGE_LINUX });
    expect(EJECT_TIMEOUT_MESSAGE_LINUX).toBe('The system did not finish ejecting this card in time. Try again in a moment.');
    expect(EJECT_TIMEOUT_MESSAGE_LINUX).not.toMatch(/windows/i);
    expect(EJECT_TIMEOUT_MESSAGE).toBe('Windows did not finish ejecting this card in time. Try again in a moment.');
  });

  it('on a Linux worker a source that throws reads in words that name no Windows either', async () => {
    const dm = await plugged('linux');
    const { done } = await unmounting(dm);
    ejects[0]!.reject(new Error('disk service died'));
    await done;
    expect(dm.get(ID)).toMatchObject({ state: 'waiting', message: EJECT_IN_USE_MESSAGE_LINUX });
    expect(EJECT_IN_USE_MESSAGE_LINUX).toBe('AIM could not eject this card: another program is using it');
    expect(EJECT_IN_USE_MESSAGE_LINUX).not.toMatch(/windows/i);
  });

  it.each([['win32'], [undefined]] as const)('on %s a source that throws, and a time-out, keep the Windows words', async (platform) => {
    const dm = await plugged(platform);
    const { done } = await unmounting(dm);
    ejects[0]!.reject(new Error('helper died'));
    await done;
    expect(dm.get(ID)?.message).toBe(EJECT_IN_USE_MESSAGE);
  });

  it('reads as a refused eject with its own words, not "in use": the card keeps its state, is not ejecting any more, and is not unmounted again over the stalled eject', async () => {
    const dm = await plugged();
    const { done: first } = await unmounting(dm);
    fire();
    await first;
    expect(dm.get(ID)).toMatchObject({ state: 'waiting', message: EJECT_TIMEOUT_MESSAGE });
    expect(EJECT_TIMEOUT_MESSAGE).not.toBe(EJECT_IN_USE_MESSAGE);
    expect(dm.get(ID)?.ejecting).toBeFalsy();
    expect(log.some((line) => line.includes('did not answer'))).toBe(true);
    // The source was asked once and has not answered: a second Unmount would overlap it, so it is refused until the first settles.
    await expect(dm.unmount(ID)).rejects.toMatchObject({ message: EJECT_STALLED_MESSAGE });
    await expect(dm.unmount(ID)).rejects.toBeInstanceOf(ConflictError);
    expect(ejects).toHaveLength(1);
    ejects[0]!.resolve({ ejected: true });
    await flush();
    const second = dm.unmount(ID);
    await flush();
    expect(ejects).toHaveLength(2);
    ejects[1]!.resolve({ ejected: true });
    await second;
    expect(stateOf(dm)).toBe('ejected');
  });

  it('lets a second Unmount through after the stalled eject failed late, too', async () => {
    const dm = await plugged();
    const { done: first } = await unmounting(dm);
    fire();
    await first;
    ejects[0]!.reject(new Error('the helper went away'));
    await flush();
    const second = dm.unmount(ID);
    await flush();
    expect(ejects).toHaveLength(2);
    ejects[1]!.resolve({ ejected: false, reason: 'in_use', message: EJECT_IN_USE_MESSAGE });
    await second;
    expect(dm.get(ID)).toMatchObject({ state: 'waiting', message: EJECT_IN_USE_MESSAGE });
  });

  it('a late answer after the deadline is ignored, even an ejected one: the card is never marked safe on it', async () => {
    const dm = await plugged();
    const { done: first } = await unmounting(dm);
    fire();
    await first;
    ejects[0]!.resolve({ ejected: true });
    await flush();
    expect(dm.get(ID)).toMatchObject({ state: 'waiting', message: EJECT_TIMEOUT_MESSAGE });
  });

  it('a late rejection after the deadline is no unhandled rejection', async () => {
    const dm = await plugged();
    const { done: first } = await unmounting(dm);
    fire();
    await first;
    ejects[0]!.reject(new Error('too late'));
    await flush();
    expect(stateOf(dm)).toBe('waiting');
  });

  it('bounds the eject after a job in the same way', async () => {
    const dm = await plugged();
    dm.jobStarted(ID, 5);
    const finishing = dm.jobFinished(ID, 'success');
    await flush();
    expect(ejects).toHaveLength(1);
    fire();
    await finishing;
    expect(dm.get(ID)).toMatchObject({ state: 'done', message: EJECT_TIMEOUT_MESSAGE });
    expect(notified.map((n) => n.name)).toEqual(['card.detected']);
  });

  it('refuses the automatic eject after a job while an earlier one, given up on, has not answered', async () => {
    const dm = await plugged();
    const { done: first } = await unmounting(dm);
    fire();
    await first;
    dm.jobStarted(ID, 5);
    await dm.jobFinished(ID, 'success');
    expect(ejects).toHaveLength(1);
    expect(dm.get(ID)?.ejecting).toBeFalsy();
    // The row does not claim the card is safe to remove: no card.removable, and the message says why.
    expect(dm.get(ID)).toMatchObject({ state: 'done', message: EJECT_STALLED_MESSAGE });
    expect(notified.map((n) => n.name)).not.toContain('card.removable');
  });

  it('holds the block for EJECT_STALL_HOLD_MS at most when the source never settles the call (a drop-in with eject), and not past the card’s unplug', async () => {
    const dm = await plugged();
    const { done: first } = await unmounting(dm);
    fire();
    await first;
    const hold = scheduled.find((s) => s.what === `the stalled eject of ${ID}` && s.live);
    expect(hold?.ms).toBe(EJECT_STALL_HOLD_MS);
    await expect(dm.unmount(ID)).rejects.toMatchObject({ message: EJECT_STALLED_MESSAGE });
    hold!.fn();
    const second = dm.unmount(ID);
    await flush();
    expect(ejects).toHaveLength(2);
    ejects[1]!.resolve({ ejected: false, reason: 'in_use', message: EJECT_IN_USE_MESSAGE });
    await second;
  });

  it('forgets the block with the card: the card plugged back in is a new one and may be unmounted at once', async () => {
    const dm = await plugged();
    const { done: first } = await unmounting(dm);
    fire();
    await first;
    const ticking = dm.tick();
    await answerPoll(1, []);
    await ticking;
    expect(dm.get(ID)).toBeUndefined();
    const again = dm.tick();
    await answerPoll(2, [info()]);
    await again;
    const second = dm.unmount(ID);
    await flush();
    expect(ejects).toHaveLength(2);
    ejects[1]!.resolve({ ejected: true });
    await second;
    expect(stateOf(dm)).toBe('ejected');
  });

  it('a hold of the card that was there cannot end the block of the card plugged back in: its timer is cancelled with the card, and its late answer changes nothing', async () => {
    const dm = await plugged();
    const { done: first } = await unmounting(dm);
    fire();
    await first;
    const oldHold = scheduled.find((s) => s.what === `the stalled eject of ${ID}` && s.live);
    expect(oldHold).toBeDefined();
    const ticking = dm.tick();
    await answerPoll(1, []);
    await ticking;
    expect(oldHold!.live).toBe(false); // forgotten with the card
    const again = dm.tick();
    await answerPoll(2, [info()]);
    await again;
    const secondDone = dm.unmount(ID); // a new card whose eject stalls too
    await flush();
    expect(ejects).toHaveLength(2);
    fire();
    await secondDone;
    ejects[0]!.resolve({ ejected: true }); // the first card's call answers late
    await flush();
    await expect(dm.unmount(ID)).rejects.toMatchObject({ message: EJECT_STALLED_MESSAGE });
  });
});

describe('a session that will not close (the eject window is bounded)', () => {
  const label = `closing the card ${ID}`;
  const fire = (): void => {
    const entry = scheduled.find((s) => s.what === label && s.live);
    if (entry === undefined) throw new Error('no live bound for the close');
    entry.fn();
  };

  it('is bounded at the eject deadline: Unmount is refused with its own words, nothing is ejected, and the card is not left ejecting', async () => {
    const dm = await plugged();
    closeGate = deferred<void>();
    const unmount = dm.unmount(ID);
    const refused = unmount.catch((e: unknown) => e);
    await flush();
    expect(scheduled.filter((s) => s.what === label).map((s) => s.ms)).toEqual([EJECT_DEADLINE_MS]);
    expect(dm.get(ID)?.ejecting).toBe(true);
    fire();
    expect(await refused).toMatchObject({ message: CLOSE_TIMEOUT_MESSAGE });
    expect(await refused).toBeInstanceOf(ConflictError);
    expect(dm.get(ID)?.ejecting).toBeFalsy();
    expect(ejects).toHaveLength(0);
    // The close ends later by itself: a late settle is no unhandled rejection.
    closeGate.resolve();
    await flush();
  });

  it('is bounded after a job too: a card whose session did not close is not ejected and reads as it did', async () => {
    const dm = await plugged();
    closeGate = deferred<void>();
    dm.jobStarted(ID, 5);
    const finishing = dm.jobFinished(ID, 'success');
    await flush();
    fire();
    await finishing;
    expect(ejects).toHaveLength(0);
    expect(dm.get(ID)?.ejecting).toBeFalsy();
    closeGate.resolve();
    await flush();
  });
});

describe('a listing taken before the eject, with a second card in it', () => {
  const OTHER = '9Z8Y-7X6W';

  it('keeps the ejected card out of the dashboard and the other card in it, and lists both again afterwards without a second admission', async () => {
    const dm = await plugged();
    const { done: pending } = await unmounting(dm);
    const ticking = dm.tick();
    await flush();
    // The stale listing: begun before the eject answered, so it still shows the ejected card, and now a second one beside it.
    polls[1]!.resolve([info(), info(OTHER, 'volume:F')]);
    await flush();
    ejects[0]!.resolve({ ejected: true });
    await pending;
    await ticking;
    expect(stateOf(dm)).toBe('ejected');
    expect(opened).toBe(2);
    expect(stateOf(dm, OTHER)).toBe('waiting');
    expect(removed()).toEqual([]);
  });
});
