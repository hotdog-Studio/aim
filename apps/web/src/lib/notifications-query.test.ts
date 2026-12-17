import { describe, expect, it } from 'vitest';
import type { NotificationsQuery } from '@aim/core/events';
import type { NotificationView } from '@aim/core/notifications';
import {
  emptyNotificationsText,
  markedRead,
  newestId,
  notificationsApiHref,
  notificationsHref,
  notificationsQuery,
  resynced,
  showsNotificationPages,
  withNotification,
} from './notifications-query.ts';

const query = (patch: Partial<NotificationsQuery> = {}): NotificationsQuery => ({
  show: 'unread',
  page: 1,
  per_page: 50,
  ...patch,
});

const entry = (id: number, patch: Partial<NotificationView> = {}): NotificationView => ({
  id,
  ts: '2026-11-06T10:00:00.000Z',
  event: 'job.finished',
  level: 'info',
  title: `Card ${id} imported`,
  body: '',
  read: false,
  deliveries: [],
  ...patch,
});

describe('notificationsQuery', () => {
  it('defaults to the first page of the unread entries, 50 to a page', () => {
    expect(notificationsQuery({})).toEqual({ show: 'unread', page: 1, per_page: 50 });
  });

  it('reads show, event and page, drops empty values and the first of a repeated key', () => {
    expect(notificationsQuery({ show: 'all', event: 'system.error', page: '3' })).toEqual({
      show: 'all',
      event: 'system.error',
      page: 3,
      per_page: 50,
    });
    expect(notificationsQuery({ show: 'all', event: '' })).toEqual({
      show: 'all',
      page: 1,
      per_page: 50,
    });
    expect(notificationsQuery({ show: ['all', 'unread'] }).show).toBe('all');
  });

  it('never takes the page size from the URL, and falls back to the defaults for a value the schema refuses', () => {
    expect(notificationsQuery({ per_page: '5' }).per_page).toBe(50);
    expect(notificationsQuery({ show: 'read', page: 'abc' })).toEqual({
      show: 'unread',
      page: 1,
      per_page: 50,
    });
    expect(notificationsQuery({ event: 'job.bogus' })).toEqual({
      show: 'unread',
      page: 1,
      per_page: 50,
    });
  });
});

describe('notificationsHref', () => {
  it('keeps the event filter and the page, leaving page 1 out', () => {
    expect(notificationsHref(query({ show: 'all', event: 'job.problem', page: 2 }))).toBe(
      '/notifications?show=all&event=job.problem&page=2',
    );
    expect(notificationsHref(query())).toBe('/notifications?show=unread');
  });

  it('goes to page 1 when the filter changes, and to the page asked for otherwise', () => {
    expect(notificationsHref(query({ page: 4 }), { show: 'all' })).toBe('/notifications?show=all');
    expect(notificationsHref(query({ show: 'all', event: 'system.error' }), { page: 3 })).toBe(
      '/notifications?show=all&event=system.error&page=3',
    );
  });
});

describe('emptyNotificationsText', () => {
  it('names the filter that came up empty', () => {
    expect(emptyNotificationsText(query())).toBe('No unread notifications');
    expect(emptyNotificationsText(query({ show: 'all' }))).toBe('No notifications yet');
    expect(emptyNotificationsText(query({ event: 'system.error' }))).toBe(
      'No matching notifications',
    );
  });
});

describe('showsNotificationPages', () => {
  it('links when there is more than a page, or the page is past the first', () => {
    expect(showsNotificationPages(query(), 50)).toBe(false);
    expect(showsNotificationPages(query(), 51)).toBe(true);
    expect(showsNotificationPages(query({ page: 2 }), 0)).toBe(true);
  });
});

const frame = (notification: NotificationView, update = false) => ({
  type: 'notification' as const,
  notification,
  unread: 1,
  update,
});

describe('withNotification', () => {
  it('puts a new entry on top of page 1', () => {
    const items = [entry(2), entry(1)];
    expect(withNotification(items, frame(entry(3)), query()).map((n) => n.id)).toEqual([3, 2, 1]);
    expect(withNotification([], frame(entry(3)), query({ show: 'all' })).map((n) => n.id)).toEqual([
      3,
    ]);
  });

  it('does not put it on a later page', () => {
    expect(
      withNotification([entry(2)], frame(entry(3)), query({ page: 2 })).map((n) => n.id),
    ).toEqual([2]);
  });

  it('keeps a read entry off the Unread list but on All', () => {
    const read = entry(3, { read: true });
    expect(withNotification([], frame(read), query())).toEqual([]);
    expect(withNotification([], frame(read), query({ show: 'all' }))).toEqual([read]);
  });

  it('keeps an entry the event filter excludes out, and one it matches in', () => {
    const problem = entry(3, { event: 'job.problem', level: 'error' });
    expect(withNotification([], frame(problem), query({ event: 'job.finished' }))).toEqual([]);
    expect(withNotification([], frame(problem), query({ event: 'job.problem' }))).toEqual([
      problem,
    ]);
  });

  it('drops the oldest entries beyond the page size as it adds one (decision 3)', () => {
    const full = [entry(3), entry(2), entry(1)];
    expect(withNotification(full, frame(entry(4)), query({ per_page: 3 })).map((n) => n.id)).toEqual([4, 3, 2]);
    // Under the page size nothing goes.
    expect(withNotification(full, frame(entry(4)), query({ per_page: 4 })).map((n) => n.id)).toEqual([4, 3, 2, 1]);
    // An entry the list does not take leaves the full list as it was.
    expect(withNotification(full, frame(entry(4, { read: true })), query({ per_page: 3 })).map((n) => n.id)).toEqual([3, 2, 1]);
  });

  it('does not list an entry twice', () => {
    expect(withNotification([entry(3)], frame(entry(3)), query()).map((n) => n.id)).toEqual([3]);
  });

  it('swaps only the deliveries on an update, so an entry marked read here stays read', () => {
    const sent = {
      notifier_id: 'phone',
      name: 'Phone',
      type: 'ntfy',
      ok: true,
      ts: '2026-11-06T10:00:02.000Z',
    };
    const items = [
      entry(3, {
        read: true,
        deliveries: [{ notifier_id: 'phone', name: 'Phone', type: 'ntfy', ok: null }],
      }),
    ];
    const next = withNotification(items, frame(entry(3, { deliveries: [sent] }), true), query());
    expect(next).toEqual([entry(3, { read: true, deliveries: [sent] })]);
  });

  it('ignores an update for an entry it does not hold', () => {
    expect(withNotification([entry(2)], frame(entry(9), true), query()).map((n) => n.id)).toEqual([
      2,
    ]);
  });

  it('does not change the list it was given', () => {
    const items = [entry(2)];
    withNotification(items, frame(entry(3)), query());
    expect(items.map((n) => n.id)).toEqual([2]);
  });
});

describe('markedRead', () => {
  const items = [entry(5), entry(4, { read: true }), entry(3), entry(2)];
  const readIds = (list: NotificationView[]): number[] =>
    list.filter((n) => n.read).map((n) => n.id);

  it('marks the listed ids', () => {
    expect(readIds(markedRead(items, { ids: [3] }))).toEqual([4, 3]);
  });

  it('marks every entry up to an id, and none above it', () => {
    expect(readIds(markedRead(items, { upTo: 3 }))).toEqual([4, 3, 2]);
    expect(markedRead(items, { upTo: 3 }).find((n) => n.id === 5)?.read).toBe(false);
  });

  it('keeps the entries it does not change as they were', () => {
    const next = markedRead(items, { ids: [3] });
    expect(next[0]).toBe(items[0]);
    expect(next[1]).toBe(items[1]);
  });
});

describe('newestId', () => {
  it('is the highest id, wherever it sits, and nothing for an empty list', () => {
    expect(newestId([entry(4), entry(9), entry(7)])).toBe(9);
    expect(newestId([])).toBeUndefined();
  });
});

describe('notificationsApiHref', () => {
  it('asks for the page being shown: show, the event if any, page and per_page', () => {
    expect(notificationsApiHref(query({ show: 'all', page: 2 }))).toBe('/api/notifications?show=all&page=2&per_page=50');
    expect(notificationsApiHref(query({ event: 'system.error' }))).toBe(
      '/api/notifications?show=unread&event=system.error&page=1&per_page=50',
    );
  });
});

describe('resynced', () => {
  const held = (...ids: number[]): ReadonlySet<number> => new Set(ids);

  it('replaces the list with the fetched page', () => {
    const fetched = [entry(5), entry(4, { read: true })];
    expect(resynced([entry(3), entry(2)], fetched, query({ show: 'all' }), held(3, 2))).toEqual(fetched);
  });

  it('keeps an entry that arrived while the request was in flight: a frame that outran the answer', () => {
    const live = entry(6);
    expect(resynced([live, entry(3)], [entry(5), entry(4)], query({ show: 'all' }), held(3)).map((n) => n.id)).toEqual([6, 5, 4]);
  });

  it('does not list an arrived entry twice when the answer holds it too', () => {
    expect(resynced([entry(5), entry(3)], [entry(5), entry(4)], query({ show: 'all' }), held(3)).map((n) => n.id)).toEqual([5, 4]);
  });

  it('empties the list when the fetched page is empty and nothing arrived (Unread after another tab read everything)', () => {
    expect(resynced([entry(2)], [], query(), held(2))).toEqual([]);
  });

  it('drops a held entry newer than the fetched page: another tab read it during the gap', () => {
    expect(resynced([entry(9), entry(3)], [entry(3)], query(), held(9, 3)).map((n) => n.id)).toEqual([3]);
  });

  it('is the fetched page alone beyond page 1, where nothing is added live', () => {
    expect(resynced([entry(9)], [entry(2)], query({ page: 2 }), held()).map((n) => n.id)).toEqual([2]);
  });

  it('stops at the page size', () => {
    const fetched = [entry(5), entry(4), entry(3)];
    expect(resynced([entry(6)], fetched, query({ show: 'all', per_page: 3 }), held()).map((n) => n.id)).toEqual([6, 5, 4]);
  });

  describe('with the entries this visit read on opening (the list looks as it did when it opened)', () => {
    it('keeps such an entry on Unread although the server holds it as read now', () => {
      const shown = [entry(3), entry(2)];
      expect(resynced(shown, [entry(1)], query(), held(3, 2), held(3, 2)).map((n) => [n.id, n.read])).toEqual([
        [3, false],
        [2, false],
        [1, false],
      ]);
    });

    it('shows such an entry unread under All, where the server answers it as read', () => {
      const answer = [entry(3, { read: true }), entry(2, { read: true })];
      expect(resynced([entry(3), entry(2)], answer, query({ show: 'all' }), held(3, 2), held(3)).map((n) => [n.id, n.read])).toEqual([
        [3, false],
        [2, true],
      ]);
    });

    it('does not take back an entry the person greyed since (it is no longer shown unread)', () => {
      const answer = [entry(3, { read: true })];
      expect(resynced([entry(3, { read: true })], answer, query({ show: 'all' }), held(3), held(3)).map((n) => n.read)).toEqual([true]);
    });

    it('gives the newest first and lists a kept entry once', () => {
      const result = resynced([entry(9), entry(4)], [entry(6), entry(4, { read: true })], query({ show: 'all' }), held(9, 4), held(9, 4));
      expect(result.map((n) => n.id)).toEqual([9, 6, 4]);
    });

    it('stops at the page size', () => {
      expect(resynced([entry(9), entry(8)], [entry(2)], query({ per_page: 2 }), held(9, 8), held(9, 8)).map((n) => n.id)).toEqual([9, 8]);
    });

    it('keeps nothing beyond what it was asked to keep', () => {
      expect(resynced([entry(3)], [], query(), held(3), held())).toEqual([]);
    });
  });
});
