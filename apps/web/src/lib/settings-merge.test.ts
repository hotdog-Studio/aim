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

    describe('with an `order` (Task 148, 106)', () => {
      const ranked = (id: string, order: number, extra: Record<string, unknown> = {}) => ({ ...inst(id, extra), order });

      it('renumbers 0…n−1 when both sides added an instance (no duplicate orders)', () => {
        const base = [ranked('a', 0), ranked('b', 1)];
        const draft = [...base, ranked('mine', 2)];
        const server = [...base, ranked('theirs', 2)];
        const merged = mergeEdits(base, draft, server);
        expect(merged.map((i) => [i.id, i.order])).toEqual([
          ['a', 0],
          ['b', 1],
          ['theirs', 2],
          ['mine', 3],
        ]);
      });

      it('renumbers in the stable sort order when both sides reordered', () => {
        const base = [ranked('a', 0), ranked('b', 1), ranked('c', 2)];
        const draft = [ranked('c', 0), ranked('a', 1), ranked('b', 2)];
        const server = [ranked('b', 0), ranked('a', 1), ranked('c', 2, { name: 'x' })];
        const merged = mergeEdits(base, draft, server);
        expect(merged.map((i) => i.order)).toEqual([0, 1, 2]);
        // Merged: b0 (the server's, both moved it), a1, c0 (the user's move; the server left its order); sorted by order.
        expect(merged.map((i) => i.id)).toEqual(['b', 'c', 'a']);
      });

      it('closes the gap a removal leaves, and keeps equal orders in list order', () => {
        const base = [ranked('a', 0), ranked('b', 1), ranked('c', 2)];
        const draft = [ranked('a', 0), ranked('c', 1)];
        const server = [ranked('a', 0), ranked('b', 1), ranked('c', 2, { name: 'x' }), ranked('d', 2)];
        const merged = mergeEdits(base, draft, server);
        expect(merged.map((i) => [i.id, i.order])).toEqual([
          ['a', 0],
          ['c', 1],
          ['d', 2],
        ]);
      });

      it('merges a nested list the same way', () => {
        const base = { exporters: [ranked('a', 0)], flag: false };
        const merged = mergeEdits(base, { ...base, exporters: [ranked('a', 0), ranked('m', 1)] }, { flag: true, exporters: [ranked('a', 0), ranked('t', 1)] });
        expect(merged.exporters.map((i) => i.order)).toEqual([0, 1, 2]);
      });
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
