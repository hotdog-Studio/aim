import { migrateDb, notifications, openDb } from '@aim/core/db';
import { countUnread } from './inbox.ts';

describe('countUnread', () => {
  it('counts the kept entries not yet read', () => {
    const db = openDb(':memory:');
    try {
      migrateDb(db);
      expect(countUnread(db)).toBe(0);
      const entry = { ts: '2026-11-06T10:00:00.000Z', event: 'job.finished', level: 'info', title: 'Card A imported', body: '' };
      db.insert(notifications)
        .values([entry, { ...entry, read_at: '2026-11-06T10:01:00.000Z' }, { ...entry, event: 'system.error', level: 'error' }])
        .run();
      expect(countUnread(db)).toBe(2);
    } finally {
      db.sqlite.close();
    }
  });
});
