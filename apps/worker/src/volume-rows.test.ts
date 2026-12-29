import { readFile } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrateDb, openDb, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { DeviceInfo } from '@aim/core/plugins';
import { volumeRow, writeVolume } from './volume-rows.ts';

const FIRST = '2026-01-01T00:00:00.000Z';
const LATER = '2026-01-02T00:00:00.000Z';
const info: DeviceInfo = { id: 'c1', label: 'SONY', vendor: 'Sony', model: 'SF-G64', fstype: 'exfat', size: 64, sourceKind: 'fake', sourceInstance: 'fake' };

let db: Db;

beforeEach(() => {
  db = openDb(':memory:');
  migrateDb(db);
});

afterEach(() => {
  db.sqlite.close();
});

describe('writeVolume', () => {
  it('inserts a new card with both seen times, and says it is new', () => {
    const { row, isNew } = writeVolume(db, info, FIRST);
    expect(isNew).toBe(true);
    expect(row).toMatchObject({ id: 'c1', label: 'SONY', first_seen: FIRST, last_seen: FIRST });
  });

  it('keeps the first-seen time of a known card, refreshes its last-seen time and meta, and keeps its settings', () => {
    writeVolume(db, info, FIRST);
    db.update(volumes).set({ nickname: 'Mine', ignored: 1, rules: '{"auto_import":false}' }).where(eq(volumes.id, 'c1')).run();
    const { row, isNew } = writeVolume(db, { ...info, label: 'RENAMED' }, LATER);
    expect(isNew).toBe(false);
    expect(row).toMatchObject({ label: 'RENAMED', first_seen: FIRST, last_seen: LATER, nickname: 'Mine', ignored: 1, rules: '{"auto_import":false}' });
  });

  it('sets the first-seen time of a row that has none, the row a settings file made, and still calls the card known', () => {
    db.insert(volumes).values({ id: 'c1', nickname: 'From file', ignored: 0, label: 'FILE_LABEL', vendor: 'FileVendor' }).run();
    expect(volumeRow(db, 'c1')).toMatchObject({ first_seen: null, last_seen: null });
    const { row, isNew } = writeVolume(db, info, FIRST);
    expect(isNew).toBe(false);
    expect(row).toMatchObject({ nickname: 'From file', label: 'SONY', vendor: 'Sony', first_seen: FIRST, last_seen: FIRST });
    expect(writeVolume(db, info, LATER).row).toMatchObject({ first_seen: FIRST, last_seen: LATER });
  });
});

describe('the docs of a card that came from a settings file', () => {
  it('say that the Cards page reads "Not seen on this machine yet" and that the first plug-in sets the first-seen time', async () => {
    const docs = (await readFile(new URL('../../../docs/operations.md', import.meta.url), 'utf8')).replaceAll(/\s+/g, ' ');
    expect(docs).toContain('reads "Not seen on this machine yet" where the last-seen time goes');
    expect(docs).toContain('At its first plug-in its first-seen time is set, and it counts as a known card: "Ask on new card" does not hold it.');
  });
});
