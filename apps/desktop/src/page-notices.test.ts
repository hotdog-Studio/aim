import { describe, expect, it, vi } from 'vitest';
import { MAX_REMEMBERED_IDS, MAX_SHOWN, READ_PARAM, SHOWN_WINDOW_MS, createPageNotices, openingPath } from './page-notices.ts';
import { MAX_HREF_CHARS } from './page-calls.ts';
import type { PageNotice } from './page-calls.ts';

const notice = (id: number, over: Partial<PageNotice> = {}): PageNotice => ({ id, title: `Card ${id} imported`, body: '340 files', href: `/jobs/${id}`, ...over });

/** The policy over a window the test moves and a clock the test sets. */
function made(options: { seen?: boolean; seenThrows?: boolean } = {}) {
  const state = { seen: options.seen ?? false, at: 1_000_000 };
  const show = vi.fn<(shown: { title: string; body: string }, onClick: () => void) => void>();
  const open = vi.fn<(href: string) => void>();
  const log = vi.fn();
  const notices = createPageNotices({
    seen: () => {
      if (options.seenThrows === true) throw new Error('the window is gone');
      return state.seen;
    },
    show,
    open,
    now: () => state.at,
    log,
  });
  return { notices, state, show, open, log };
}

describe('when a notice is shown (design 6.6)', () => {
  it('shows the notice with its title and body when the user cannot see the page', () => {
    const h = made();
    h.notices.accept(notice(1));
    expect(h.show).toHaveBeenCalledExactlyOnceWith({ title: 'Card 1 imported', body: '340 files' }, expect.any(Function));
  });

  it('shows nothing while the window is in front and focused: the page\'s own toast is there', () => {
    const h = made({ seen: true });
    h.notices.accept(notice(1));
    expect(h.show).not.toHaveBeenCalled();
  });

  it('asks whether the page is seen at every notice, so a window that was shown and then hidden is noticed', () => {
    const h = made({ seen: true });
    h.notices.accept(notice(1));
    h.state.seen = false;
    h.notices.accept(notice(2));
    expect(h.show).toHaveBeenCalledTimes(1);
    expect(h.show.mock.calls[0]?.[0].title).toBe('Card 2 imported');
  });

  it('treats a window that cannot be asked as one that is not seen, and logs it', () => {
    const h = made({ seenThrows: true });
    h.notices.accept(notice(1));
    expect(h.show).toHaveBeenCalledTimes(1);
    expect(h.log).toHaveBeenCalledTimes(1);
  });
});

describe('once per id', () => {
  it('shows an id once, however often the page passes it', () => {
    const h = made();
    h.notices.accept(notice(5));
    h.notices.accept(notice(5));
    h.notices.accept(notice(5, { title: 'changed' }));
    expect(h.show).toHaveBeenCalledTimes(1);
  });

  it('shows different ids each', () => {
    const h = made();
    h.notices.accept(notice(1));
    h.notices.accept(notice(2));
    expect(h.show).toHaveBeenCalledTimes(2);
  });

  it('counts an id that arrived while the window was in front as shown: it is not shown later', () => {
    const h = made({ seen: true });
    h.notices.accept(notice(1));
    h.state.seen = false;
    h.notices.accept(notice(1));
    expect(h.show).not.toHaveBeenCalled();
  });

  it('counts an id that was dropped by the rate limit as shown: it is not shown a minute later', () => {
    const h = made();
    for (let id = 1; id <= MAX_SHOWN + 1; id++) h.notices.accept(notice(id));
    expect(h.show).toHaveBeenCalledTimes(MAX_SHOWN);
    h.state.at += SHOWN_WINDOW_MS + 1;
    h.notices.accept(notice(MAX_SHOWN + 1));
    expect(h.show).toHaveBeenCalledTimes(MAX_SHOWN);
  });

  it('remembers a bounded number of ids: the oldest is forgotten past the bound, and the others are not', () => {
    const h = made({ seen: true });
    for (let id = 1; id <= MAX_REMEMBERED_IDS + 1; id++) h.notices.accept(notice(id));
    h.state.seen = false;
    h.notices.accept(notice(2));
    expect(h.show).not.toHaveBeenCalled();
    h.notices.accept(notice(1));
    expect(h.show).toHaveBeenCalledTimes(1);
  });
});

describe('at most a few in a minute', () => {
  it('shows five, drops the sixth inside the minute, and shows the first one after it', () => {
    const h = made();
    for (let id = 1; id <= MAX_SHOWN; id++) {
      h.notices.accept(notice(id));
      h.state.at += 1_000;
    }
    expect(h.show).toHaveBeenCalledTimes(5);
    h.notices.accept(notice(6));
    expect(h.show).toHaveBeenCalledTimes(5);
    // The first was shown at +0; the window is its minute: 60 s after it, the next one fits.
    h.state.at = 1_000_000 + SHOWN_WINDOW_MS;
    h.notices.accept(notice(7));
    expect(h.show).toHaveBeenCalledTimes(6);
    expect(h.show.mock.calls[5]?.[0].title).toBe('Card 7 imported');
  });

  it('counts only the notices that were shown: a notice seen on the page uses none of the five', () => {
    const h = made({ seen: true });
    for (let id = 1; id <= 20; id++) h.notices.accept(notice(id));
    h.state.seen = false;
    for (let id = 21; id <= 25; id++) h.notices.accept(notice(id));
    expect(h.show).toHaveBeenCalledTimes(5);
  });

  it('is five in any minute, not five in a minute that starts at the first: a slow stream goes on', () => {
    const h = made();
    for (let id = 1; id <= 30; id++) {
      h.notices.accept(notice(id));
      h.state.at += 15_000;
    }
    // One every 15 s is four a minute: none is dropped.
    expect(h.show).toHaveBeenCalledTimes(30);
  });
});

describe('a click', () => {
  it('opens the notice\'s own page: the path the page gave, and no other, with the entry\'s id for the page to read', () => {
    const h = made();
    h.notices.accept(notice(3, { href: '/jobs/3' }));
    h.show.mock.calls[0]?.[1]();
    expect(h.open).toHaveBeenCalledExactlyOnceWith(`/jobs/3?${READ_PARAM}=3`);
  });

  it('names the clicked entry for each notice, not one for all', () => {
    const h = made();
    h.notices.accept(notice(3, { href: '/jobs/3' }));
    h.notices.accept(notice(8, { href: '/cards' }));
    h.show.mock.calls[1]?.[1]();
    h.show.mock.calls[0]?.[1]();
    expect(h.open.mock.calls.map(([href]) => href)).toEqual([`/cards?${READ_PARAM}=8`, `/jobs/3?${READ_PARAM}=3`]);
  });

  it.each([
    ['another host', '//host/x'],
    ['a backslash host', String.raw`/\host`],
    ['an address', 'https://host/'],
    ['a script', 'javascript:alert(1)'],
    ['a control character', '/jobs/\u0007'],
    ['a path past the limit', `/${'a'.repeat(600)}`],
  ])('shows nothing for a notice that leads to %s, and navigates nowhere', (_name, href) => {
    const h = made();
    h.notices.accept(notice(1, { href }));
    expect(h.show).not.toHaveBeenCalled();
    expect(h.open).not.toHaveBeenCalled();
  });
});

describe('the path a click opens (openingPath)', () => {
  it.each([
    ['a plain path', '/jobs/3', 3, `/jobs/3?${READ_PARAM}=3`],
    ['a path with a query', '/notifications?show=all&page=2', 12, `/notifications?show=all&page=2&${READ_PARAM}=12`],
    ['a path with a fragment', '/settings#other-devices', 4, `/settings?${READ_PARAM}=4#other-devices`],
    ['a query and a fragment', '/settings?x=1#other-devices', 4, `/settings?x=1&${READ_PARAM}=4#other-devices`],
    ['the root', '/', 9, `/?${READ_PARAM}=9`],
    ['a path that already names an entry (the page\'s word is replaced)', `/jobs/3?${READ_PARAM}=99`, 3, `/jobs/3?${READ_PARAM}=3`],
  ])('adds the id to %s', (_name, href, id, expected) => {
    expect(openingPath(href, id)).toBe(expected);
  });

  it('leaves a path that the id would take past the length limit as it was', () => {
    const near = `/${'a'.repeat(MAX_HREF_CHARS - 5)}`;
    expect(openingPath(near, 123_456)).toBe(near);
  });

  it('leaves a path as it was when resolving it would turn it into another host\'s (dot segments before a double slash)', () => {
    expect(openingPath('/..//host', 5)).toBe('/..//host');
  });

  it('adds no id that is not a whole positive number', () => {
    for (const id of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) expect(openingPath('/jobs/3', id)).toBe('/jobs/3');
  });
});
