import { migrateDb, openDb, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { parseDropState, storedDropStates } from './drop-state.ts';

const STATE = { fingerprint: { count: 3, bytes: 4096, newest: 1_761_213_600_000 }, imported_at: '2026-11-05T12:00:00.000Z', outcome: 'imported' };

describe('parseDropState', () => {
  it('reads a stored drop state, one stored before the outcome existed as imported', () => {
    expect(parseDropState(JSON.stringify(STATE))).toEqual(STATE);
    expect(parseDropState(JSON.stringify({ ...STATE, outcome: undefined }))).toEqual(STATE);
    expect(parseDropState(JSON.stringify({ ...STATE, outcome: 'cancelled' }))).toEqual({ ...STATE, outcome: 'cancelled' });
  });

  it.each([
    ['NULL', null],
    ['nothing', undefined],
    ['text that is not JSON', '{"fingerprint":'],
    ['JSON of another shape', JSON.stringify({ fingerprint: { count: 1 }, imported_at: 'x' })],
  ])('reads %s as no state', (_what, text) => {
    expect(parseDropState(text)).toBeUndefined();
  });
});

describe('storedDropStates', () => {
  let db: Db;
  let lines: string[];

  beforeEach(() => {
    db = openDb(':memory:');
    migrateDb(db);
    lines = [];
    db.insert(volumes)
      .values([
        { id: 'drop-phone', source_state: JSON.stringify(STATE) },
        { id: 'drop-new' },
        { id: 'drop-bad', source_state: 'not json' },
      ])
      .run();
  });

  afterEach(() => {
    db.sqlite.close();
  });

  it("reads each card's stored state as it is now", () => {
    const stored = storedDropStates(db, (line) => lines.push(line));
    expect(stored('drop-phone')).toEqual(STATE);
    db.update(volumes).set({ source_state: null }).run();
    expect(stored('drop-phone')).toBeUndefined();
  });

  it('answers no state for a card with no row, and for one that has imported nothing yet', () => {
    const stored = storedDropStates(db, (line) => lines.push(line));
    expect([stored('drop-gone'), stored('drop-new')]).toEqual([undefined, undefined]);
    expect(lines).toEqual([]);
  });

  it('answers no state for a malformed one and logs it once per card', () => {
    const stored = storedDropStates(db, (line) => lines.push(line));
    expect([stored('drop-bad'), stored('drop-bad')]).toEqual([undefined, undefined]);
    expect(lines).toEqual(['drop: drop-bad: the stored fingerprint cannot be read; the folder settles and imports as new']);
  });
});
