import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrateDb, openDb } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { defaultSettings } from '@aim/core/settings';
import { startResponder } from '../../test/fixtures/ptpip-responder.ts';
import type { Responder } from '../../test/fixtures/ptpip-responder.ts';
import { ScriptedWpd, deviceOf, listOf } from '../../test/helpers/scripted-wpd.ts';
import { declared } from '../../test/helpers/entries.ts';
import { ManualTimers } from '../../test/helpers/manual-timers.ts';
import { Bus } from '../bus.ts';
import { DeviceManager } from '../devices.ts';
import { CAMERA_CAPABILITIES } from './camera/core.ts';
import { PtpIpSource } from './ptpip.ts';
import { memoryGuids } from './ptpip/transport.ts';
import { WpdSource } from './wpd.ts';

/**
 * One camera reachable over USB (`wpd`) and over the network (`ptpip`) at once has ONE id, `ptp-<serial>` (R1123), whichever transport reached
 * it: the existing duplicate-id hold is the net, so the device manager presents one card, holds the other as a duplicate, and opens one session.
 * (A camera's card that is also in a card reader is NOT held: the reader's card has a volume id and the camera `ptp-<serial>`, so two cards are offered
 * and the destination's own duplicate check stops the second copy of the same pictures; only `wpd` and `ptpip` share an id.)
 */
const SERIAL = 'SN0001';
const ID = String.raw`\\?\usb#vid_04a9&pid_32b4#0000a1b2c3d4#{6ac27878-a6fa-4155-ba85-f98f491d4f33}`;

let responder: Responder;
let db: Db;
let clock: number;

beforeEach(() => {
  db = openDb(':memory:');
  migrateDb(db);
  clock = 1_000_000;
});

afterEach(async () => {
  await responder?.close();
  db.sqlite.close();
});

describe('the duplicate-id hold across wpd and ptpip', () => {
  it('presents one card for a camera both transports reach, holds the other as a duplicate, and opens one session', async () => {
    responder = await startResponder({ serial: SERIAL });
    const helper = new ScriptedWpd();
    helper.list = () => Promise.resolve(listOf([deviceOf(ID, { serial: SERIAL })]));
    const usb = new WpdSource({ helper: () => helper, log: () => undefined });
    const network = new PtpIpSource({ cameras: [responder.address], timers: new ManualTimers(), guids: memoryGuids(), now: () => clock, log: () => undefined, instance: 'ptpip' });

    const settings = defaultSettings();
    settings.exporters = [{ id: 'f1', type: 'folder', name: 'Folder', enabled: true, order: 0, config: {} }];
    const enqueued: string[] = [];
    const manager = new DeviceManager({
      sources: [declared(usb, { capabilities: CAMERA_CAPABILITIES }), declared(network, { capabilities: CAMERA_CAPABILITIES })],
      db,
      bus: new Bus(),
      settings: () => settings,
      enqueue: async (id) => {
        enqueued.push(id);
        return enqueued.length;
      },
      onDeviceRemoved: () => undefined,
      notify: () => undefined,
      now: () => clock,
      log: () => undefined,
      droppedDestinations: () => [],
    });

    await manager.tick();
    await manager.tick();
    const views = manager.list().filter((v) => v.id === `ptp-${SERIAL}`);
    expect(views).toHaveLength(2);
    expect(views.map((v) => v.sourceKind).toSorted()).toEqual(['ptpip', 'wpd']);
    expect(views.map((v) => v.warning)).toEqual(Array(2).fill(expect.stringContaining('Another connected card has the same ID')));
    expect(enqueued).toEqual([`ptp-${SERIAL}`]);
    expect(views.filter((v) => v.state === 'waiting')).toHaveLength(1);
  });

  it('gives a camera the same id over wpd as the gphoto2 and PTP/IP transports give it, whatever its model is called', () => {
    const helper = new ScriptedWpd();
    helper.list = () => Promise.resolve(listOf([deviceOf(ID, { serial: SERIAL, model: 'Another Name' })]));
    return new WpdSource({ helper: () => helper, log: () => undefined }).poll().then((devices) => {
      expect(devices.map((d) => d.id)).toEqual([`ptp-${SERIAL}`]);
    });
  });
});
