import { migrateDb, openDb, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { cameraStateOf, dbGuids, keepCameraState } from './ptpip-guids.ts';

const GUID = 'ab'.repeat(16);
const PORT = 'ptpip:192.168.1.5:15740';

describe('the camera state in source_state', () => {
  it('reads a camera state, and nothing from NULL, text that is not JSON, JSON of another shape or a state missing a field', () => {
    expect(cameraStateOf(JSON.stringify({ ptpip: { guid: GUID, port: PORT } }))).toEqual({ guid: GUID, port: PORT });
    expect(cameraStateOf(JSON.stringify({ imported_at: 'x', ptpip: { guid: GUID, port: PORT } }))).toEqual({ guid: GUID, port: PORT });
    for (const text of [null, undefined, '', 'not json', '[]', '7', '{}', '{"ptpip":null}', '{"ptpip":{"guid":"x"}}', '{"ptpip":{"guid":1,"port":"p"}}']) {
      expect(cameraStateOf(text)).toBeUndefined();
    }
  });

  it('keeps only the camera state when history is forgotten', () => {
    const state = { guid: GUID, port: PORT };
    expect(keepCameraState(JSON.stringify({ imported_at: 'x', ptpip: state }))).toBe(JSON.stringify({ ptpip: state }));
    expect(keepCameraState(JSON.stringify({ imported_at: 'x' }))).toBeNull();
    expect(keepCameraState(null)).toBeNull();
    expect(keepCameraState('garbage')).toBeNull();
  });
});

describe('dbGuids', () => {
  let db: Db;
  beforeEach(() => {
    db = openDb(':memory:');
    migrateDb(db);
  });

  it('remembers nothing for a card that has no row yet, and says so, so the client asks again at its next connection', () => {
    const store = dbGuids(db);
    expect(store.save('ptp-SN1', PORT, GUID)).toBe(false);
    expect(store.lookup(PORT)).toBeUndefined();
  });

  it('saves the GUID with the card and finds it by the camera’s port', () => {
    db.insert(volumes).values({ id: 'ptp-SN1' }).run();
    const store = dbGuids(db);

    expect(store.save('ptp-SN1', PORT, GUID)).toBe(true);
    expect(store.lookup(PORT)).toBe(GUID);
    expect(store.lookup('ptpip:192.168.1.6:15740')).toBeUndefined();
    // A second save of the same value changes nothing; a new GUID replaces it.
    expect(store.save('ptp-SN1', PORT, GUID)).toBe(true);
    expect(store.save('ptp-SN1', PORT, 'cd'.repeat(16))).toBe(true);
    expect(store.lookup(PORT)).toBe('cd'.repeat(16));
  });

  it('keeps what else the card’s state holds, and ignores cards whose state is not a camera’s', () => {
    db.insert(volumes)
      .values([
        { id: 'ptp-SN1', source_state: JSON.stringify({ other: 1 }) },
        { id: 'drop-x', source_state: JSON.stringify({ fingerprint: { count: 1 } }) },
        { id: 'broken', source_state: '{"ptpip": oops' },
      ])
      .run();
    const store = dbGuids(db);
    store.save('ptp-SN1', PORT, GUID);

    const row = db.sqlite.prepare("SELECT source_state FROM volumes WHERE id = 'ptp-SN1'").pluck().get() as string;
    expect(JSON.parse(row)).toEqual({ other: 1, ptpip: { guid: GUID, port: PORT } });
    expect(store.lookup(PORT)).toBe(GUID);
  });

  it('finds the GUID of each camera by its own port', () => {
    db.insert(volumes).values([{ id: 'ptp-A' }, { id: 'ptp-B' }]).run();
    const store = dbGuids(db);
    store.save('ptp-A', 'ptpip:a:15740', GUID);
    store.save('ptp-B', 'ptpip:b:15740', 'cd'.repeat(16));

    expect(store.lookup('ptpip:a:15740')).toBe(GUID);
    expect(store.lookup('ptpip:b:15740')).toBe('cd'.repeat(16));
  });
});
