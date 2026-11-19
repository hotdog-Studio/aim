import { describe, expect, it } from 'vitest';
import { MAX_ACTIVITY_INPUT_CHARS, MAX_BODY_CHARS, MAX_HREF_CHARS, MAX_TITLE_CHARS, isAppPath, parseActivity, parseNotice, parseUnread } from './page-calls.ts';

const NOTICE = { id: 7, title: 'SONY-1 imported', body: '340 files (6.4 GB) in 4 min 12 s.', href: '/jobs/12' };

describe('a path of the app itself (design 6.6)', () => {
  it.each(['/', '/jobs/12', '/notifications', '/settings#other-devices', '/jobs?status=failed', '/jobs/José Müller', '/a b'])('accepts %s', (href) => {
    expect(isAppPath(href)).toBe(true);
  });

  it.each([
    ['another host without a scheme', '//host/x'],
    ['a backslash after the slash', String.raw`/\host`],
    ['a backslash anywhere', String.raw`/jobs\12`],
    ['an address with a scheme', 'https://host/'],
    ['a script', 'javascript:alert(1)'],
    ['a relative path', 'jobs/12'],
    ['nothing', ''],
    ['a tab', '/jobs\t/12'],
    ['a line break', '/jobs\n/12'],
    ['a NUL', '/jobs\u0000'],
    ['DEL', '/jobs\u007f'],
    ['a control character of the second block', '/jobs\u0085'],
    ['more than the limit', `/${'a'.repeat(MAX_HREF_CHARS)}`],
    ['a number', 5],
    ['nothing at all', undefined],
    ['an object', { toString: () => '/x' }],
  ])('refuses %s', (_name, href) => {
    expect(isAppPath(href)).toBe(false);
  });

  it('accepts a path of exactly the limit', () => {
    expect(isAppPath(`/${'a'.repeat(MAX_HREF_CHARS - 1)}`)).toBe(true);
  });
});

describe('the notice the page gives (design 6.6)', () => {
  it('is the four things and nothing else, as the page gave them', () => {
    expect(parseNotice(NOTICE)).toEqual(NOTICE);
    expect(parseNotice(Object.assign(Object.create(null) as object, NOTICE))).toEqual(NOTICE);
  });

  it('takes an empty body (a card that was detected has none)', () => {
    expect(parseNotice({ ...NOTICE, body: '' })).toEqual({ ...NOTICE, body: '' });
  });

  it('takes a line feed in a body (a message of several lines), and other characters that are not controls (accents, emoji, a no-break space)', () => {
    expect(parseNotice({ ...NOTICE, body: 'line one\nline two' })).toBeDefined();
    expect(parseNotice({ ...NOTICE, title: 'José Müller 📷', body: 'Mappe: "x" & <y>' })).toBeDefined();
  });

  it('takes a title and a body of exactly the limit, counted in characters (an emoji is one)', () => {
    expect(parseNotice({ ...NOTICE, title: 'a'.repeat(MAX_TITLE_CHARS), body: 'b'.repeat(MAX_BODY_CHARS) })).toBeDefined();
    expect(parseNotice({ ...NOTICE, title: '📷'.repeat(MAX_TITLE_CHARS), body: '📷'.repeat(MAX_BODY_CHARS) })).toBeDefined();
  });

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['text', 'hello'],
    ['a list', [NOTICE]],
    ['a class instance', new (class Notice {})()],
    ['an id of zero', { ...NOTICE, id: 0 }],
    ['a negative id', { ...NOTICE, id: -3 }],
    ['an id with a fraction', { ...NOTICE, id: 1.5 }],
    ['an id that is text', { ...NOTICE, id: '7' }],
    ['an id that is NaN', { ...NOTICE, id: Number.NaN }],
    ['an id that is infinite', { ...NOTICE, id: Number.POSITIVE_INFINITY }],
    ['an id past the safe integers', { ...NOTICE, id: Number.MAX_SAFE_INTEGER + 1 }],
    ['no id', { title: NOTICE.title, body: NOTICE.body, href: NOTICE.href }],
    ['a title that is not text', { ...NOTICE, title: 4 }],
    ['an empty title', { ...NOTICE, title: '' }],
    ['a title of spaces', { ...NOTICE, title: '   ' }],
    ['a title over the limit', { ...NOTICE, title: 'a'.repeat(MAX_TITLE_CHARS + 1) }],
    ['a title of emoji over the limit', { ...NOTICE, title: '📷'.repeat(MAX_TITLE_CHARS + 1) }],
    ['a title with a NUL (Linux would cut it there)', { ...NOTICE, title: 'Card\u0000 imported' }],
    ['a title with a line feed', { ...NOTICE, title: 'Card\nimported' }],
    ['a title with a tab', { ...NOTICE, title: 'Card\timported' }],
    ['a title with DEL', { ...NOTICE, title: 'Card\u007f' }],
    ['a title with a control character of the second block', { ...NOTICE, title: 'Card\u0085' }],
    ['a body with a NUL', { ...NOTICE, body: '340 files\u0000' }],
    ['a body with a carriage return', { ...NOTICE, body: '340 files\r\nin 4 min' }],
    ['a body with a tab', { ...NOTICE, body: '340\tfiles' }],
    ['a body with a bell', { ...NOTICE, body: 'files\u0007' }],
    ['a body that is not text', { ...NOTICE, body: null }],
    ['a body over the limit', { ...NOTICE, body: 'a'.repeat(MAX_BODY_CHARS + 1) }],
    ['no href', { id: 7, title: 'a', body: 'b' }],
    ['an href to another host', { ...NOTICE, href: '//host/x' }],
    ['an href with a backslash', { ...NOTICE, href: String.raw`/\host` }],
    ['an href with a scheme', { ...NOTICE, href: 'https://host/' }],
    ['an href with a control character', { ...NOTICE, href: '/a\u0007' }],
    ['an href over the limit', { ...NOTICE, href: `/${'a'.repeat(MAX_HREF_CHARS)}` }],
    ['one more key', { ...NOTICE, silent: true }],
  ])('refuses %s', (_name, payload) => {
    expect(parseNotice(payload)).toBeUndefined();
  });

  it('copies what it takes: a later change to the page\'s object changes nothing', () => {
    const given = { ...NOTICE };
    const parsed = parseNotice(given);
    given.title = 'changed';
    expect(parsed?.title).toBe(NOTICE.title);
  });
});

describe('the unread count the page gives', () => {
  it.each([0, 1, 3, 4096, Number.MAX_SAFE_INTEGER])('takes %s', (count) => {
    expect(parseUnread(count)).toBe(count);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '3', null, undefined, {}, [3], true])('refuses %s', (count) => {
    expect(parseUnread(count)).toBeUndefined();
  });
});

describe('the activity text the page gives', () => {
  it('takes any text up to the limit, the empty text (no job is running) among them', () => {
    expect(parseActivity('')).toBe('');
    expect(parseActivity('Importing 41 of 120')).toBe('Importing 41 of 120');
    expect(parseActivity('a'.repeat(MAX_ACTIVITY_INPUT_CHARS))).toHaveLength(MAX_ACTIVITY_INPUT_CHARS);
  });

  it.each([undefined, null, 4, {}, ['Importing'], true, 'a'.repeat(MAX_ACTIVITY_INPUT_CHARS + 1)])('refuses %s: it is not "idle", it is nothing', (text) => {
    expect(parseActivity(text)).toBeUndefined();
  });
});
