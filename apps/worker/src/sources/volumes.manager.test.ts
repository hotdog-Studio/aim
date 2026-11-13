import { migrateDb, openDb } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { AimEvent } from '@aim/core/events';
import type { NotifyEvent } from '@aim/core/notifications';
import { EJECT_IN_USE_MESSAGE } from '@aim/core/plugins';
import { defaultSettings } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { CARD, FakeVolumes, manualTimer } from '../../test/helpers/fake-volumes.ts';
import { declared } from '../../test/helpers/entries.ts';
import { Bus } from '../bus.ts';
import { DeviceManager } from '../devices.ts';
import { DUPLICATE_ID_WARNING } from '../devices-gate.ts';
import { listerFor } from './volume-lister.ts';
import { EJECT_NO_HELPER_MESSAGE } from './volume-lister-win.ts';
import { VOLUMES_CAPABILITIES, VolumesSource } from './volumes.ts';

/**
 * The `volumes` source under the real device manager (Task 193 with Task 192): a pretend machine's drive letters, the real Windows lister
 * and source over it, and the manager that admits, ejects and removes cards. What Task 192's review asked for: an eject is never undone by
 * the next poll, a card put back is a new plug, and "Unmount when done" is not an eject → relist → job loop.
 */

let db: Db;
let settings: AppSettings;
let events: AimEvent[];
let enqueued: string[];
let world: FakeVolumes;
let clock: number;
let helperUp: boolean;
let notified: NotifyEvent[];

const SECOND = { ...CARD, serial: '5E6F7A8B', label: 'SECOND' };

function make(): DeviceManager {
  const lister = listerFor('win32', { helper: () => (helperUp ? world.helper : undefined), log: () => {}, stat: world.stat, timer: manualTimer().schedule });
  const source = new VolumesSource({ lister: lister!, instance: 'volumes', ownRoots: () => [], systemDrive: 'C:', log: () => {}, platform: 'win32' });
  const bus = new Bus();
  bus.on((e) => events.push(e));
  return new DeviceManager({
    sources: [declared(source, { capabilities: VOLUMES_CAPABILITIES, instance: 'volumes', name: 'Card reader' })],
    db,
    bus,
    settings: () => settings,
    enqueue: async (id) => {
      enqueued.push(id);
      return enqueued.length;
    },
    onDeviceRemoved: () => undefined,
    notify: (ev) => notified.push(ev),
    now: () => clock,
    log: () => undefined,
    droppedDestinations: () => [],
  });
}

beforeEach(() => {
  db = openDb(':memory:');
  migrateDb(db);
  settings = defaultSettings();
  settings.general.auto_import = false;
  // The pretend letters name no real folder: nothing here may read a drive of the machine the test runs on.
  settings.general.require_dcim = false;
  settings.exporters = [{ id: 'f1', type: 'folder', name: 'Folder', enabled: true, order: 0, config: {} }];
  events = [];
  enqueued = [];
  world = new FakeVolumes();
  world.put('E', CARD);
  clock = Date.parse('2026-01-01T00:00:00Z');
  helperUp = true;
  notified = [];
});

afterEach(() => {
  db.sqlite.close();
});

const stateOf = (dm: DeviceManager, id: string): string | undefined => dm.get(id)?.state;
const removed = (): string[] => events.flatMap((e) => (e.type === 'device_removed' ? [e.id] : []));

describe('the volumes source under the device manager', () => {
  it('admits a card as a waiting row with its session open', async () => {
    const dm = make();
    await dm.tick();
    expect(stateOf(dm, '1A2B-3C4D')).toBe('waiting');
    expect(dm.get('1A2B-3C4D')?.session).toBeDefined();
    expect(dm.list()[0]).toMatchObject({ sourceKind: 'volumes', ejects: true, capabilities: { removable: true, mounts: false } });
  });

  it('Unmount ejects the volume and the row reads ejected', async () => {
    const dm = make();
    await dm.tick();
    await dm.unmount('1A2B-3C4D');
    expect(world.ejects()).toEqual(['E']);
    expect(stateOf(dm, '1A2B-3C4D')).toBe('ejected');
  });

  it('after an eject the next polls list nothing at that key (the slot has no media) and the ejected row survives them', async () => {
    const dm = make();
    await dm.tick();
    await dm.unmount('1A2B-3C4D');
    for (let i = 0; i < 3; i += 1) await dm.tick();
    expect(stateOf(dm, '1A2B-3C4D')).toBe('ejected');
    expect(removed()).toEqual([]);
    expect(dm.list().map((d) => [d.id, d.state])).toEqual([['1A2B-3C4D', 'ejected']]);
    // Nothing asked the helper to look at the slot again, and nothing was ejected twice.
    expect(world.ejects()).toEqual(['E']);
  });

  it('a USB stick whose letter went away with the eject is the same', async () => {
    world.emptySlotAfterEject = false;
    const dm = make();
    await dm.tick();
    await dm.unmount('1A2B-3C4D');
    await dm.tick();
    await dm.tick();
    expect(stateOf(dm, '1A2B-3C4D')).toBe('ejected');
    expect(removed()).toEqual([]);
  });

  it('a new card in the slot is listed and is a new plug: the ejected row is gone and a new card is admitted with its own session', async () => {
    const dm = make();
    await dm.tick();
    await dm.unmount('1A2B-3C4D');
    await dm.tick();
    world.put('E', SECOND);
    await dm.tick();
    expect(dm.get('1A2B-3C4D')).toBeUndefined();
    expect(stateOf(dm, '5E6F-7A8B')).toBe('waiting');
    expect(dm.get('5E6F-7A8B')?.session).toBeDefined();
    expect(removed()).toEqual(['1A2B-3C4D']);
  });

  it('the same card put back is a new plug too: a new row, not the ejected one', async () => {
    const dm = make();
    await dm.tick();
    await dm.unmount('1A2B-3C4D');
    const ejectedRow = dm.get('1A2B-3C4D');
    world.put('E', CARD);
    await dm.tick();
    expect(dm.get('1A2B-3C4D')).not.toBe(ejectedRow);
    expect(stateOf(dm, '1A2B-3C4D')).toBe('waiting');
    expect(dm.get('1A2B-3C4D')?.session).toBeDefined();
  });

  it('a refused eject leaves the card as it was, with the message, and Unmount can be pressed again', async () => {
    world.ejectRefusals.set('E', { code: 'IN_USE' });
    const dm = make();
    await dm.tick();
    await dm.unmount('1A2B-3C4D');
    expect(dm.get('1A2B-3C4D')).toMatchObject({ state: 'waiting', message: EJECT_IN_USE_MESSAGE });
    world.ejectRefusals.delete('E');
    await dm.tick();
    await dm.unmount('1A2B-3C4D');
    expect(stateOf(dm, '1A2B-3C4D')).toBe('ejected');
  });

  it('a card swapped in the slot between the poll and Unmount is not ejected under the old one: nothing is sent, the message says it changed', async () => {
    const dm = make();
    await dm.tick();
    world.put('E', SECOND);
    await dm.unmount('1A2B-3C4D');
    expect(world.ejects()).toEqual([]);
    expect(stateOf(dm, '1A2B-3C4D')).not.toBe('ejected');
    expect(dm.get('1A2B-3C4D')?.message).toContain('has changed');
  });

  it('review focus 2: a second card in the slot whose letter never went away replaces the first in one poll', async () => {
    const dm = make();
    await dm.tick();
    world.put('E', SECOND);
    await dm.tick();
    expect(dm.get('1A2B-3C4D')).toBeUndefined();
    expect(stateOf(dm, '5E6F-7A8B')).toBe('waiting');
    expect(removed()).toEqual(['1A2B-3C4D']);
  });

  it('two cards with one serial hit the existing duplicate hold: the second is held, not read', async () => {
    world.put('F', CARD);
    const dm = make();
    await dm.tick();
    const rows = dm.list().filter((d) => d.id === '1A2B-3C4D');
    expect(rows).toHaveLength(2);
    expect(rows.filter((d) => d.message?.startsWith(DUPLICATE_ID_WARNING))).toHaveLength(1);
    // The first card is admitted as usual; the second only says whose id it shares.
    expect(rows.map((d) => d.message).toSorted()).toEqual(['Another connected card has the same ID', 'Auto-import is off']);
  });

  it('R1118: a helper that is down or restarting during a poll does not read as the card being pulled: the row stays and its session stays open', async () => {
    const dm = make();
    await dm.tick();
    helperUp = false;
    await dm.tick();
    await dm.tick();
    expect(stateOf(dm, '1A2B-3C4D')).toBe('waiting');
    expect(dm.get('1A2B-3C4D')?.session).toBeDefined();
    expect(removed()).toEqual([]);
    helperUp = true;
    await dm.tick();
    expect(removed()).toEqual([]);
  });

  describe('R1119: when AIM did not get a confirmed eject, the card is never declared safe', () => {
    const noSafeSign = (dm: DeviceManager): void => {
      expect(notified.map((n) => n.name)).not.toContain('card.removable');
      expect(dm.list()[0]?.message ?? '').not.toBe('Unmounted');
      expect(dm.list()[0]?.state).not.toBe('ejected');
    };

    it.each([
      ['the helper is down or restarting', () => { helperUp = false; }],
      ['the running helper has no volume.eject', () => { world.commands.delete('volume.eject'); }],
    ])('Unmount when %s: the row keeps its state with the message, not done/"Unmounted", and no "safe to remove" is sent', async (_name, breakIt) => {
      const dm = make();
      await dm.tick();
      breakIt();
      await dm.unmount('1A2B-3C4D');
      expect(stateOf(dm, '1A2B-3C4D')).toBe('waiting');
      expect(dm.get('1A2B-3C4D')?.message).toBe(EJECT_NO_HELPER_MESSAGE);
      expect(world.ejects()).toEqual([]);
      noSafeSign(dm);
      // The helper comes back: the same card can be ejected.
      helperUp = true;
      world.commands.add('volume.eject');
      await dm.tick();
      await dm.unmount('1A2B-3C4D');
      expect(stateOf(dm, '1A2B-3C4D')).toBe('ejected');
    });

    it.each([
      ['the helper is down or restarting', () => { helperUp = false; }],
      ['the running helper has no volume.eject', () => { world.commands.delete('volume.eject'); }],
    ])('Unmount when done after a job, when %s: the card stays done with the message, is not "Unmounted", and no card.removable is sent', async (_name, breakIt) => {
      settings.general.unmount_when_done = true;
      const dm = make();
      await dm.tick();
      dm.jobStarted('1A2B-3C4D', 1);
      breakIt();
      await dm.jobFinished('1A2B-3C4D', 'success');
      expect(stateOf(dm, '1A2B-3C4D')).toBe('done');
      expect(dm.get('1A2B-3C4D')?.message).toBe(EJECT_NO_HELPER_MESSAGE);
      expect(world.ejects()).toEqual([]);
      noSafeSign(dm);
    });

    it('a real eject after a job is the one thing that sends card.removable', async () => {
      settings.general.unmount_when_done = true;
      const dm = make();
      await dm.tick();
      dm.jobStarted('1A2B-3C4D', 1);
      await dm.jobFinished('1A2B-3C4D', 'success');
      expect(stateOf(dm, '1A2B-3C4D')).toBe('ejected');
      expect(notified.map((n) => n.name)).toContain('card.removable');
    });
  });

  it('Unmount when done: a finished card is ejected once, and the polls after it list nothing, so no second job follows', async () => {
    settings.general.unmount_when_done = true;
    settings.general.auto_import = true;
    const dm = make();
    await dm.tick();
    await vi.waitFor(() => expect(enqueued).toEqual(['1A2B-3C4D']));
    dm.jobStarted('1A2B-3C4D', 1);
    await dm.jobFinished('1A2B-3C4D', 'success');
    expect(stateOf(dm, '1A2B-3C4D')).toBe('ejected');
    for (let i = 0; i < 5; i += 1) await dm.tick();
    expect(stateOf(dm, '1A2B-3C4D')).toBe('ejected');
    expect(enqueued).toEqual(['1A2B-3C4D']);
    expect(world.ejects()).toEqual(['E']);
  });
});
