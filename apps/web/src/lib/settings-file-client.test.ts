import { describe, expect, it } from 'vitest';
import type { CardView, FileList, ItemView } from '../server/settings-file-list.ts';
import { afterTyping, applyBody, canTick, cardNotes, generalTickable, headLine, initialTicks, keepTicks, loadCounts, loadLabel, rowLines, ticksInEffect, withCardTicks, withItemTick } from './settings-file-client.ts';

function item(over: Partial<ItemView> & Pick<ItemView, 'list' | 'id' | 'name'>): ItemView {
  return {
    key: `${over.list}:${over.id}`,
    type: 'folder',
    mark: 'new',
    sameName: false,
    idTaken: false,
    notes: [],
    keys: [],
    values: {},
    tickable: true,
    ticked: true,
    ...over,
  };
}

function card(over: Partial<CardView> & Pick<CardView, 'id'>): CardView {
  return { mark: 'new', label: null, nickname: null, rules: null, notes: [], tickable: true, ticked: true, ...over };
}

const HEAD: FileList['head'] = { aim_version: '1.20.9', platform: 'win32', packaging: 'desktop', saved_at: '2026-12-28T10:30:00.000Z', secrets: false };

function listOf(over: Partial<FileList> = {}): FileList {
  return { head: HEAD, revision: 4, items: [], general: null, cards: [], errors: [], ...over };
}

const NAS = item({ list: 'exporters', id: 'nas', name: 'NAS folder' });
const RESTIC = item({ list: 'exporters', id: 'restic', name: 'Backup (restic)' });
const IMMICH = item({ list: 'exporters', id: 'immich', name: 'Immich (home)', ticked: false, keys: [{ path: 'api_key', label: 'API key', required: true, masked: true }] });
const HEIC = item({ list: 'transforms', id: 'heic', name: 'HEIC to JPEG' });
const SAME = item({ list: 'exporters', id: 'proxy', name: 'Proxy copies', mark: 'same', tickable: false, ticked: false });

describe('the head line', () => {
  it('names the version, the system, the day and whether the file holds passwords and keys', () => {
    expect(headLine(HEAD, 'UTC')).toBe('From: AIM 1.20.9 on Windows, 2026-12-28, without passwords and keys');
    expect(headLine({ ...HEAD, platform: 'linux', secrets: true }, 'UTC')).toBe('From: AIM 1.20.9 on Linux, 2026-12-28, with passwords and keys');
    expect(headLine({ ...HEAD, platform: 'darwin' }, 'UTC')).toContain('on macOS');
  });

  it('gives the day in the zone it is shown in', () => {
    expect(headLine({ ...HEAD, saved_at: '2026-12-28T23:30:00.000Z' }, 'Pacific/Auckland')).toContain('2026-12-29');
  });
});

describe('the ticks', () => {
  it('start as the list says: ticked items and cards, the general settings never', () => {
    const list = listOf({
      items: [NAS, IMMICH, SAME],
      general: { mark: 'replaces', changes: ['thumbnails'], errors: [] },
      cards: [card({ id: 'A' }), card({ id: 'B', mark: 'replaces', ticked: false })],
    });
    const ticks = initialTicks(list);
    expect([...ticks.items]).toEqual(['exporters:nas']);
    expect(ticks.general).toBe(false);
    expect([...ticks.cards]).toEqual(['A']);
  });

  it('are kept across a new list for what is still in it, and take the new list’s word for what is new', () => {
    const before = listOf({ items: [NAS, RESTIC], cards: [card({ id: 'A' }), card({ id: 'B' })], general: { mark: 'replaces', changes: ['thumbnails'], errors: [] } });
    const mine = { items: new Set(['exporters:nas']), general: true, cards: new Set<string>() };
    const after = listOf({
      items: [NAS, RESTIC, HEIC],
      cards: [card({ id: 'A' }), card({ id: 'B' }), card({ id: 'C' })],
      general: { mark: 'replaces', changes: ['thumbnails'], errors: [] },
    });
    const kept = keepTicks(before, mine, after);
    expect([...kept.items]).toEqual(['exporters:nas', 'transforms:heic']);
    expect(kept.general).toBe(true);
    expect([...kept.cards]).toEqual(['C']);
  });

  it('keep the person’s tick only while the mark is the same: an item that now replaces something takes the new list’s own tick', () => {
    const before = listOf({ items: [NAS, RESTIC], cards: [card({ id: 'A' }), card({ id: 'B' })] });
    const mine = { items: new Set(['exporters:nas', 'exporters:restic']), general: false, cards: new Set(['A', 'B']) };
    const after = listOf({
      items: [{ ...NAS, mark: 'replaces', ticked: false }, RESTIC],
      cards: [card({ id: 'A', mark: 'replaces', ticked: false }), card({ id: 'B' })],
    });
    const kept = keepTicks(before, mine, after);
    expect([...kept.items]).toEqual(['exporters:restic']);
    expect([...kept.cards]).toEqual(['B']);
  });

  it('drop an item that is no longer in the new list, and the general settings once they are the same', () => {
    const before = listOf({ items: [NAS, RESTIC], general: { mark: 'replaces', changes: ['thumbnails'], errors: [] } });
    const mine = { items: new Set(['exporters:nas', 'exporters:restic']), general: true, cards: new Set<string>() };
    const kept = keepTicks(before, mine, listOf({ items: [NAS], general: null }));
    expect([...kept.items]).toEqual(['exporters:nas']);
    expect(kept.general).toBe(false);
  });
});

describe('the general settings when the check refused them', () => {
  const refused = { mark: 'replaces' as const, changes: ['thumbnails'], errors: ['cannot be off here'] };
  const ticked = { items: new Set<string>(), general: true, cards: new Set<string>() };

  it('are never ticked at the start, whatever the list says', () => {
    expect(initialTicks(listOf({ general: refused })).general).toBe(false);
  });

  it('count as unticked even when ticked before a new list came, and cannot be ticked', () => {
    const fresh = listOf({ general: refused });
    expect(generalTickable(fresh)).toBe(false);
    expect(ticksInEffect(fresh, ticked, {}).general).toBe(false);
    expect(keepTicks(listOf({ general: { ...refused, errors: [] } }), ticked, fresh).general).toBe(false);
    expect(loadCounts(fresh, ticked, {})).toEqual({ items: 0, cards: 0 });
  });

  it('are ticked as before when nothing is wrong with them', () => {
    const fine = listOf({ general: { ...refused, errors: [] } });
    expect(generalTickable(fine)).toBe(true);
    expect(ticksInEffect(fine, ticked, {}).general).toBe(true);
  });
});

describe('an item with a key box', () => {
  it('can be ticked only once every box it needs is filled', () => {
    expect(canTick(IMMICH, {})).toBe(false);
    expect(canTick(IMMICH, { 'exporters:immich': { api_key: '' } })).toBe(false);
    expect(canTick(IMMICH, { 'exporters:immich': { api_key: 'k' } })).toBe(true);
  });

  it('may leave a box it does not need empty, and is never ticked when the list says it cannot come in', () => {
    const optional = item({ list: 'notifiers', id: 'n', name: 'Phone', keys: [{ path: 'token', label: 'Token', required: false, masked: true }] });
    expect(canTick(optional, {})).toBe(true);
    expect(canTick(SAME, {})).toBe(false);
  });

  it('counts as unticked while its box is emptied again', () => {
    const list = listOf({ items: [IMMICH, NAS] });
    const ticks = { items: new Set(['exporters:immich', 'exporters:nas']), general: false, cards: new Set<string>() };
    expect([...ticksInEffect(list, ticks, {}).items]).toEqual(['exporters:nas']);
    expect([...ticksInEffect(list, ticks, { 'exporters:immich': { api_key: 'k' } }).items]).toEqual(['exporters:immich', 'exporters:nas']);
  });
});

describe('the Load button', () => {
  it('counts the ticked items, one more for the general settings, and the ticked cards', () => {
    const list = listOf({ items: [NAS, RESTIC, IMMICH], general: { mark: 'replaces', changes: ['thumbnails'], errors: [] }, cards: [card({ id: 'A' }), card({ id: 'B' })] });
    const ticks = { items: new Set(['exporters:nas', 'exporters:restic']), general: true, cards: new Set(['A']) };
    expect(loadCounts(list, ticks, {})).toEqual({ items: 3, cards: 1 });
  });

  it('reads "Load <n> items and <m> cards", with the singular for one', () => {
    expect(loadLabel({ items: 6, cards: 11 })).toBe('Load 6 items and 11 cards');
    expect(loadLabel({ items: 1, cards: 1 })).toBe('Load 1 item and 1 card');
    expect(loadLabel({ items: 2, cards: 0 })).toBe('Load 2 items and 0 cards');
  });
});

describe('what the apply is sent', () => {
  const file = { head: HEAD, body: {} };

  it('is the file, the revision, exactly the ticked keys and the typed keys of the ticked items', () => {
    const list = listOf({ items: [NAS, IMMICH, RESTIC], general: { mark: 'replaces', changes: ['thumbnails'], errors: [] }, cards: [card({ id: 'A' }), card({ id: 'B' })] });
    const ticks = { items: new Set(['exporters:nas', 'exporters:immich']), general: true, cards: new Set(['B']) };
    const typed = { 'exporters:immich': { api_key: 'secret' }, 'exporters:restic': { api_key: 'not ticked' } };
    expect(applyBody(file, undefined, list, ticks, typed)).toEqual({
      file,
      revision: 4,
      ticked: { items: ['exporters:nas', 'exporters:immich'], general: true, cards: ['B'] },
      keys: { 'exporters:immich': { api_key: 'secret' } },
    });
  });

  it('carries the password of a locked file, and no empty box', () => {
    const list = listOf({ items: [IMMICH] });
    const ticks = { items: new Set(['exporters:immich']), general: false, cards: new Set<string>() };
    const body = applyBody(file, 'a password', list, ticks, { 'exporters:immich': { api_key: 'k', other: '' } });
    expect(body.password).toBe('a password');
    expect(body.keys).toEqual({ 'exporters:immich': { api_key: 'k' } });
    expect('password' in applyBody(file, undefined, list, ticks, { 'exporters:immich': { api_key: 'k' } })).toBe(false);
  });

  it('leaves out an item whose needed box is empty, though it was ticked', () => {
    const list = listOf({ items: [IMMICH] });
    const ticks = { items: new Set(['exporters:immich']), general: false, cards: new Set<string>() };
    expect(applyBody(file, undefined, list, ticks, {}).ticked.items).toEqual([]);
  });
});

describe('the notes on a card, as the ticks stand', () => {
  const here = { exporters: ['old'], transforms: [] };
  const ticksOf = (...keys: string[]) => ({ items: new Set(keys), general: false, cards: new Set<string>() });

  it('say nothing when every name in its rules will be here', () => {
    const list = listOf({ items: [NAS, RESTIC] });
    const rules = { exporters: ['nas', 'restic', 'old'] };
    expect(cardNotes(list, card({ id: 'A', rules }), ticksOf('exporters:nas', 'exporters:restic'), here)).toEqual([]);
  });

  it('name each destination or transform that will not be here, by the name the file gives it', () => {
    const list = listOf({ items: [NAS, RESTIC, HEIC] });
    const rules = { exporters: ['nas', 'restic', 'old'], transforms: ['heic'] };
    expect(cardNotes(list, card({ id: 'A', rules }), ticksOf('exporters:nas'), here)).toEqual(['no longer uses "Backup (restic)" and "HEIC to JPEG"']);
  });

  it('add that it sends its files nowhere until you pick a destination when no destination is left', () => {
    const list = listOf({ items: [RESTIC] });
    const rules = { exporters: ['restic'] };
    expect(cardNotes(list, card({ id: 'A', rules }), ticksOf(), here)).toEqual(['no longer uses "Backup (restic)"', 'sends its files nowhere until you pick a destination']);
    expect(cardNotes(list, card({ id: 'A', rules }), ticksOf('exporters:restic'), here)).toEqual([]);
  });

  it('name an id the file holds no item for by the id, and an override of a name that is gone', () => {
    const rules = { exporters: ['old'], exporter_overrides: { ghost: { root: '/x' } } };
    expect(cardNotes(listOf(), card({ id: 'A', rules }), ticksOf(), here)).toEqual(['no longer uses "ghost"']);
  });

  it('count a transform of the same id as no help to a destination', () => {
    const list = listOf({ items: [HEIC] });
    expect(cardNotes(list, card({ id: 'A', rules: { exporters: ['heic'] } }), ticksOf('transforms:heic'), here)).toEqual([
      'no longer uses "HEIC to JPEG"',
      'sends its files nowhere until you pick a destination',
    ]);
  });

  it('take out a name that is an unticked file item whose id an item here has, and keep it once that item is ticked', () => {
    const clash = item({ list: 'exporters', id: 'old', name: 'A folder', idTaken: true });
    const list = listOf({ items: [clash] });
    const rules = { exporters: ['old'] };
    expect(cardNotes(list, card({ id: 'A', rules }), ticksOf(), here)).toEqual(['no longer uses "A folder"', 'sends its files nowhere until you pick a destination']);
    expect(cardNotes(list, card({ id: 'A', rules }), ticksOf('exporters:old'), here)).toEqual([]);
  });

  it('say after the trimming that a card whose rules move or delete after import does so, as the list does, and nothing for keep', () => {
    const list = listOf({ items: [RESTIC] });
    const lines = (rules: CardView['rules']) => cardNotes(list, card({ id: 'A', rules }), ticksOf('exporters:restic'), here);
    expect(lines({ after_import: 'delete' })).toEqual(['deletes its files from the drop folder after import']);
    expect(lines({ exporters: ['restic'], after_import: 'move' })).toEqual(['moves its files to the done folder after import']);
    expect(lines({ after_import: 'keep' })).toEqual([]);
    expect(cardNotes(list, card({ id: 'A', rules: { exporters: ['restic', 'ghost'], after_import: 'delete' } }), ticksOf('exporters:restic'), here)).toEqual([
      'no longer uses "ghost"',
      'deletes its files from the drop folder after import',
    ]);
    expect(cardNotes(list, card({ id: 'A', mark: 'same', rules: { after_import: 'delete' } }), ticksOf(), here)).toEqual([]);
  });

  it('keep the list’s own words on why a card cannot come in, and say nothing of a card with no rules or one already the same', () => {
    const blocked = card({ id: 'A', mark: 'cannot_come_in', tickable: false, ticked: false, rules: { exporters: ['gone'] }, notes: ['cannot come in: rules refused', 'no longer uses "gone"'] });
    expect(cardNotes(listOf(), blocked, ticksOf(), here)).toEqual(['cannot come in: rules refused']);
    expect(cardNotes(listOf(), card({ id: 'B' }), ticksOf(), here)).toEqual([]);
    expect(cardNotes(listOf(), card({ id: 'C', mark: 'same', rules: { exporters: ['gone'] } }), ticksOf(), here)).toEqual([]);
  });
});

describe('a row of the list', () => {
  it('keeps its mark and notes when it can come in', () => {
    expect(rowLines('new', ['comes in switched off: root is not on this machine'])).toEqual({ mark: 'new', notes: ['comes in switched off: root is not on this machine'] });
  });

  it('says in its mark why it cannot come in, and keeps its other notes', () => {
    expect(rowLines('cannot come in', ['another one here has the same name', 'cannot come in: URL is not valid'])).toEqual({
      mark: 'cannot come in: URL is not valid',
      notes: ['another one here has the same name'],
    });
    expect(rowLines('cannot come in', [])).toEqual({ mark: 'cannot come in', notes: [] });
  });
});

describe('changing the ticks', () => {
  const ticks = { items: new Set(['exporters:nas']), general: true, cards: new Set(['A', 'B']) };

  it('ticks and unticks one item, leaving the rest as they were', () => {
    const on = withItemTick(ticks, 'exporters:restic', true);
    expect([...on.items]).toEqual(['exporters:nas', 'exporters:restic']);
    expect(on.general).toBe(true);
    expect([...on.cards]).toEqual(['A', 'B']);
    expect([...withItemTick(on, 'exporters:nas', false).items]).toEqual(['exporters:restic']);
    expect([...ticks.items]).toEqual(['exporters:nas']);
  });

  it('ticks and unticks cards by their ids, once each', () => {
    expect([...withCardTicks(ticks, ['B', 'C'], true).cards]).toEqual(['A', 'B', 'C']);
    expect([...withCardTicks(ticks, ['A', 'C'], false).cards]).toEqual(['B']);
  });
});

describe('typing in a key box', () => {
  const ticks = { items: new Set(['exporters:immich', 'exporters:nas']), general: false, cards: new Set<string>() };

  it('keeps the text under the item and the box, and the other boxes as they were', () => {
    const typed = { 'exporters:immich': { other: 'x' } };
    const after = afterTyping(ticks, typed, IMMICH, 'api_key', 'k');
    expect(after.typed).toEqual({ 'exporters:immich': { other: 'x', api_key: 'k' } });
    expect([...after.ticks.items]).toEqual(['exporters:immich', 'exporters:nas']);
  });

  it('takes the tick off an item whose needed box is emptied, and not off one whose box is not needed', () => {
    const emptied = afterTyping(ticks, { 'exporters:immich': { api_key: 'k' } }, IMMICH, 'api_key', '');
    expect([...emptied.ticks.items]).toEqual(['exporters:nas']);
    const optional = item({ list: 'exporters', id: 'nas', name: 'NAS folder', keys: [{ path: 'token', label: 'Token', required: false, masked: true }] });
    expect([...afterTyping(ticks, {}, optional, 'token', '').ticks.items]).toEqual(['exporters:immich', 'exporters:nas']);
  });
});
