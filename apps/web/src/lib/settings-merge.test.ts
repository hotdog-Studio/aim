import { describe, expect, it } from 'vitest';
import { mergeEdits } from './settings-merge.ts';

describe('mergeEdits(base, draft, server): the user’s unsaved edits over a document that changed elsewhere (Task 134b)', () => {
  it('takes the server’s value for what the user did not edit', () => {
    expect(mergeEdits({ a: 1, b: 2 }, { a: 1, b: 2 }, { a: 5, b: 6 })).toEqual({ a: 5, b: 6 });
  });

  it('keeps an edit where the server did not change the key, and the server’s change where the user did not edit', () => {
    expect(mergeEdits({ a: 1, b: 2 }, { a: 9, b: 2 }, { a: 1, b: 7 })).toEqual({ a: 9, b: 7 });
  });

  it('gives the server’s value to a key both changed', () => {
    expect(mergeEdits({ a: 1 }, { a: 2 }, { a: 3 })).toEqual({ a: 3 });
  });

  it('merges nested objects key by key', () => {
    const base = { config: { root: '/a', depth: 1 }, enabled: true };
    const draft = { config: { root: '/mine', depth: 1 }, enabled: true };
    const server = { config: { root: '/a', depth: 4 }, enabled: false };
    expect(mergeEdits(base, draft, server)).toEqual({ config: { root: '/mine', depth: 4 }, enabled: false });
  });

  it('keeps a key the user added, and one the server added', () => {
    expect(mergeEdits<Record<string, number>>({ a: 1 }, { a: 1, mine: 2 }, { a: 1, theirs: 3 })).toEqual({ a: 1, mine: 2, theirs: 3 });
  });

  it('does not mind the order of an object’s keys', () => {
    expect(mergeEdits({ a: 1, b: 2 }, { b: 2, a: 1 }, { a: 1, b: 3 })).toEqual({ a: 1, b: 3 });
  });

  describe('lists of instances (by id)', () => {
    const inst = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, enabled: true, ...extra });

    it('merges an instance edited on both sides key by key, in the server’s order', () => {
      const base = [inst('a'), inst('b')];
      const draft = [inst('a', { name: 'mine' }), inst('b')];
      const server = [inst('b'), inst('a', { enabled: false })];
      expect(mergeEdits(base, draft, server)).toEqual([inst('b'), inst('a', { name: 'mine', enabled: false })]);
    });

    it('keeps an instance the user added and one the server added', () => {
      const base = [inst('a')];
      const draft = [inst('a'), inst('mine')];
      const server = [inst('a'), inst('theirs')];
      expect(mergeEdits(base, draft, server)).toEqual([inst('a'), inst('theirs'), inst('mine')]);
    });

    it('keeps the user’s removal of an instance the server left alone', () => {
      expect(mergeEdits([inst('a'), inst('b')], [inst('a')], [inst('a', { name: 'x' }), inst('b')])).toEqual([inst('a', { name: 'x' })]);
    });

    it('lets the server’s change to an instance the user removed, and the server’s removal of one the user edited, win', () => {
      expect(mergeEdits([inst('a'), inst('b')], [inst('a')], [inst('a'), inst('b', { enabled: false })])).toEqual([
        inst('a'),
        inst('b', { enabled: false }),
      ]);
      expect(mergeEdits([inst('a'), inst('b')], [inst('a'), inst('b', { name: 'mine' })], [inst('a')])).toEqual([inst('a')]);
    });

    it('keeps the user’s reorder when the server left the list alone', () => {
      const base = [inst('a'), inst('b')];
      expect(mergeEdits(base, [inst('b'), inst('a')], base)).toEqual([inst('b'), inst('a')]);
    });
  });

  it('gives the server’s list to a list of plain values both changed', () => {
    expect(mergeEdits({ events: ['x'] }, { events: ['x', 'y'] }, { events: ['z'] })).toEqual({ events: ['z'] });
    expect(mergeEdits({ events: ['x'] }, { events: ['x', 'y'] }, { events: ['x'] })).toEqual({ events: ['x', 'y'] });
  });
});
