import { migrateDb, openDb } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { AimEvent } from '@aim/core/events';
import { defaultSettings } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { DENIED, Desktop, fixture } from '../../test/helpers/fake-desktop.ts';
import { declared } from '../../test/helpers/entries.ts';
import { Bus } from '../bus.ts';
import { DeviceManager } from '../devices.ts';
import { unmountRefusal } from './udisks.ts';
import { EJECT_CHANGED_MESSAGE } from './volume-lister-win.ts';
import { linuxLister } from './volume-lister-linux.ts';
import { VOLUMES_CAPABILITIES, VolumesSource } from './volumes.ts';

/**
 * The `volumes` source on a Linux desktop under the real device manager: the real Linux lister and source over a fake desktop (an lsblk tree and
 * a udisksctl whose mount points change), and the manager that admits, ejects and removes cards. What it checks: an eject unmounts the one card
 * and powers nothing off, the other slot of a reader stays mounted and listed, an ejected card is not mounted again by the next poll, a card
 * AIM mounted is unmounted when it closes, and a swapped or pulled card is never unmounted.
 */

const FIRST = '6A4B-1F2E';
const SECOND = '2C9D-7E41';

let db: Db;
let settings: AppSettings;
let events: AimEvent[];
let enqueued: string[];
let desktop: Desktop;

/** A source over the lister of the fake desktop; the folders of AIM are not on any of its cards. */
function make(): DeviceManager {
  const lister = linuxLister({ run: desktop.run, log: () => {}, readable: async () => true });
  const source = new VolumesSource({ lister, instance: 'volumes', ownRoots: () => [], log: () => {}, platform: 'linux', realpath: async (p) => p });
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
    now: () => Date.parse('2026-01-01T00:00:00Z'),
    log: () => undefined,
    droppedDestinations: () => [],
    platform: 'linux',
  });
}

beforeEach(() => {
  db = openDb(':memory:');
  migrateDb(db);
  settings = defaultSettings();
  settings.general.auto_import = false;
  // The pretend mount points name no real folder: nothing here may read a folder of the machine the test runs on.
  settings.general.require_dcim = false;
  settings.exporters = [{ id: 'f1', type: 'folder', name: 'Folder', enabled: true, order: 0, config: {} }];
  events = [];
  enqueued = [];
  desktop = new Desktop(fixture('desktop-two-slot-reader.json'));
});

afterEach(() => {
  db.sqlite.close();
  // Every request of every test is a mount or an unmount of one device node; none is anything else.
  for (const call of desktop.udisksCalls()) {
    expect(['mount', 'unmount']).toContain(call.args[0]);
    expect(call.args).not.toContain('power-off');
  }
});

const stateOf = (dm: DeviceManager, id: string): string | undefined => dm.get(id)?.state;
const removed = (): string[] => events.flatMap((e) => (e.type === 'device_removed' ? [e.id] : []));
const nodesAsked = (): string[] => desktop.udisksCalls().map((c) => `${c.args[0]} ${c.args[2]}`);

/** The card in `/dev/sdb1`, not mounted by the desktop (AIM mounts it when it opens it). */
const unplugMount = (): void => {
  desktop.node('/dev/sdb1').mountpoints = [null];
};

describe('a reader with two cards mounted by the desktop, under the device manager', () => {
  it('admits both cards as waiting rows with their sessions open, and mounts nothing', async () => {
    const dm = make();
    await dm.tick();
    expect(stateOf(dm, FIRST)).toBe('waiting');
    expect(stateOf(dm, SECOND)).toBe('waiting');
    expect(dm.get(FIRST)?.session).toBeDefined();
    expect(dm.list()[0]).toMatchObject({ sourceKind: 'volumes', ejects: true, capabilities: { removable: true, mounts: false } });
    expect(desktop.udisksCalls()).toEqual([]);
  });

  it('ejecting one slot unmounts that card alone: the other stays mounted, listed and open, and nothing is powered off', async () => {
    const dm = make();
    await dm.tick();
    await dm.unmount(FIRST);
    expect(stateOf(dm, FIRST)).toBe('ejected');
    expect(nodesAsked()).toEqual(['unmount /dev/sdb1']);
    expect(desktop.node('/dev/sdc1').mountpoints).toEqual(['/media/alice/SLOT2']);
    for (let i = 0; i < 3; i += 1) await dm.tick();
    expect(stateOf(dm, FIRST)).toBe('ejected');
    expect(stateOf(dm, SECOND)).toBe('waiting');
    expect(dm.get(SECOND)?.session).toBeDefined();
    expect(removed()).toEqual([]);
    expect(nodesAsked()).toEqual(['unmount /dev/sdb1']);
  });

  it('after an eject the card stays plugged in and listed unmounted, and the next polls neither mount nor offer it again', async () => {
    const dm = make();
    await dm.tick();
    await dm.unmount(FIRST);
    for (let i = 0; i < 4; i += 1) await dm.tick();
    expect(dm.list().map((d) => [d.id, d.state])).toEqual([
      [FIRST, 'ejected'],
      [SECOND, 'waiting'],
    ]);
    expect(nodesAsked().filter((call) => call.startsWith('mount'))).toEqual([]);
  });

  it('the card pulled after its eject keeps its ejected row, and put back it is a new plug: a new row, mounted again by AIM since nobody mounted it', async () => {
    const dm = make();
    await dm.tick();
    await dm.unmount(FIRST);
    const ejectedRow = dm.get(FIRST);
    const sdb = desktop.node('/dev/sdb');
    const children = sdb.children;
    sdb.children = [];
    await dm.tick();
    expect(stateOf(dm, FIRST)).toBe('ejected');
    sdb.children = children;
    await dm.tick();
    expect(dm.get(FIRST)).not.toBe(ejectedRow);
    expect(stateOf(dm, FIRST)).toBe('waiting');
    expect(dm.get(FIRST)?.session).toBeDefined();
    expect(nodesAsked()).toEqual(['unmount /dev/sdb1', 'mount /dev/sdb1']);
    expect(desktop.udisksCalls().find((c) => c.args[0] === 'mount')?.args).toContain('ro');
  });

  it('a refused eject (not allowed) leaves the card mounted and as it was, with the words of the refusal, and Unmount can be pressed again', async () => {
    const dm = make();
    await dm.tick();
    desktop.unmountAnswer = DENIED;
    await dm.unmount(FIRST);
    expect(dm.get(FIRST)).toMatchObject({ state: 'waiting', message: unmountRefusal({ failure: 'not-allowed', detail: '' }) });
    desktop.unmountAnswer = undefined;
    await dm.tick();
    await dm.unmount(FIRST);
    expect(stateOf(dm, FIRST)).toBe('ejected');
  });

  it('Unmount on the row of a card that was swapped for another in the node is refused as a changed card: the new card stays mounted and the old row is not ejected', async () => {
    const dm = make();
    await dm.tick();
    const node = desktop.node('/dev/sdb1');
    node.uuid = 'DEAD-BEEF';
    node.label = 'OTHER';
    node.mountpoints = ['/media/alice/OTHER'];
    await dm.unmount(FIRST);
    expect(dm.get(FIRST)).toMatchObject({ state: 'waiting', message: EJECT_CHANGED_MESSAGE });
    expect(stateOf(dm, FIRST)).not.toBe('ejected');
    expect(desktop.udisksCalls()).toEqual([]);
    expect(node.mountpoints).toEqual(['/media/alice/OTHER']);
  });

  it('a failed listing changes nothing: the rows stay, their sessions stay open, and nothing is mounted or unmounted', async () => {
    const dm = make();
    await dm.tick();
    desktop.lsblkFails = true;
    await dm.tick();
    await dm.tick();
    expect(stateOf(dm, FIRST)).toBe('waiting');
    expect(dm.get(FIRST)?.session).toBeDefined();
    expect(removed()).toEqual([]);
    expect(desktop.udisksCalls()).toEqual([]);
  });
});

describe('a card nobody mounted, under the device manager', () => {
  beforeEach(unplugMount);

  it('is mounted read-only when it is admitted, and its session reads where udisks put it', async () => {
    const dm = make();
    await dm.tick();
    expect(stateOf(dm, FIRST)).toBe('waiting');
    expect(dm.get(FIRST)?.session?.root).toBe('/run/media/alice/CARD');
    expect(desktop.udisksCalls().map((c) => c.args)).toEqual([['mount', '--block-device', '/dev/sdb1', '--options', 'ro', '--no-user-interaction']]);
  });

  it('Unmount releases the mount AIM made and then ejects: the close unmounts it, the eject finds it not mounted and runs nothing, and nothing is powered off', async () => {
    const dm = make();
    await dm.tick();
    await dm.unmount(FIRST);
    expect(stateOf(dm, FIRST)).toBe('ejected');
    expect(desktop.node('/dev/sdb1').mountpoints).toEqual([null]);
    expect(nodesAsked()).toEqual(['mount /dev/sdb1', 'unmount /dev/sdb1']);
    for (let i = 0; i < 4; i += 1) await dm.tick();
    // Listed again, unmounted, and not mounted again: no mount, import and eject loop.
    expect(nodesAsked().filter((call) => call.startsWith('mount'))).toEqual(['mount /dev/sdb1']);
    expect(stateOf(dm, FIRST)).toBe('ejected');
  });

  it('a card pulled while AIM has it mounted is forgotten: nothing is unmounted', async () => {
    const dm = make();
    await dm.tick();
    desktop.node('/dev/sdb').children = [];
    await dm.tick();
    expect(dm.get(FIRST)).toBeUndefined();
    expect(removed()).toEqual([FIRST]);
    expect(nodesAsked()).toEqual(['mount /dev/sdb1']);
  });

  it('a card swapped into the node, and mounted by the desktop, is never unmounted by the close of the first one', async () => {
    const dm = make();
    await dm.tick();
    const node = desktop.node('/dev/sdb1');
    node.uuid = 'DEAD-BEEF';
    node.label = 'OTHER';
    node.mountpoints = ['/media/alice/OTHER'];
    await dm.tick();
    expect(dm.get(FIRST)).toBeUndefined();
    expect(stateOf(dm, 'DEAD-BEEF')).toBe('waiting');
    expect(nodesAsked()).toEqual(['mount /dev/sdb1']);
    expect(node.mountpoints).toEqual(['/media/alice/OTHER']);
  });
});
