import { describe, expect, it } from 'vitest';
import type { MediaFile } from '@aim/core/plugins';
import { addParentLinks, originalsByStem, rootOf, sameShotOf } from './same-shot.ts';

const file = (relpath: string, patch: Partial<MediaFile> = {}): MediaFile => ({ path: `/card/${relpath}`, relpath, size: 1, mtime: 0, kind: 'photo', fileRowId: 1, ...patch });
const derived = (relpath: string, derivedFrom: string, variant: string): MediaFile => file(relpath, { derivedFrom, variant });

const A_JPG = file('DCIM/A.JPG');
const A_NEF = file('DCIM/A.NEF', { fileRowId: 2 });
const B_JPG = file('DCIM/B.JPG', { fileRowId: 3 });
const originals = originalsByStem([A_JPG, A_NEF, B_JPG]);

describe('the originals and the parent links', () => {
  it('indexes the files that are no derived file, by folder and stem', () => {
    const index = originalsByStem([A_JPG, A_NEF, derived('DCIM/A.png', 'DCIM/A.JPG', 'v')]);
    expect([...index.keys()]).toEqual(['dcim/a']);
    expect(index.get('dcim/a')!.map((f) => f.relpath)).toEqual(['DCIM/A.JPG', 'DCIM/A.NEF']);
  });

  it('keeps every parent of a relpath two derived files share, and adding the same file twice changes nothing', () => {
    const links = addParentLinks(new Map(), [A_JPG, derived('DCIM/x.jpg', 'DCIM/A.JPG', 'one'), derived('DCIM/x.jpg', 'DCIM/B.JPG', 'two')]);
    addParentLinks(links, [derived('DCIM/x.jpg', 'DCIM/A.JPG', 'one')]);
    expect([...links.get('DCIM/x.jpg')!]).toEqual(['DCIM/A.JPG', 'DCIM/B.JPG']);
    expect(links.has('DCIM/A.JPG')).toBe(false);
  });
});

describe('rootOf', () => {
  it('is the original a derived file names', () => {
    expect(rootOf('DCIM/A.JPG', originals, new Map())).toBe('DCIM/A.JPG');
  });

  it('follows derivedFrom through derived files, whatever they are named', () => {
    const links = addParentLinks(new Map(), [derived('x/mid.jpg', 'DCIM/A.JPG', 'one'), derived('y/end.jpg', 'x/mid.jpg', 'two')]);
    expect(rootOf('y/end.jpg', originals, links)).toBe('DCIM/A.JPG');
  });

  it('takes an original over a derived file that shares its relpath (a same-extension derived file keeps its source\'s)', () => {
    const links = addParentLinks(new Map(), [derived('DCIM/A.JPG', 'DCIM/B.JPG', 'one')]);
    expect(rootOf('DCIM/A.JPG', originals, links)).toBe('DCIM/A.JPG');
  });

  it('ends a loop of derived files instead of walking it for ever', () => {
    const links = addParentLinks(new Map(), [derived('p.jpg', 'q.jpg', 'one'), derived('q.jpg', 'p.jpg', 'two')]);
    expect(rootOf('p.jpg', originals, links)).toBe('p.jpg');
  });

  it('finds the original through the other parent when a shared relpath has two, and ends at the first dead end when none leads to one', () => {
    const links = addParentLinks(new Map(), [derived('s.jpg', 'gone.jpg', 'one'), derived('s.jpg', 'DCIM/B.JPG', 'two')]);
    expect(rootOf('s.jpg', originals, links)).toBe('DCIM/B.JPG');
    expect(rootOf('nowhere/z.jpg', originals, new Map())).toBe('nowhere/z.jpg');
  });
});

describe('sameShotOf', () => {
  it('gives an original the other originals of its shot, never itself', () => {
    expect(sameShotOf(A_JPG, originals, new Map()).map((f) => f.relpath)).toEqual(['DCIM/A.NEF']);
    expect(sameShotOf(B_JPG, originals, new Map())).toEqual([]);
  });

  it('gives a derived file its root\'s twins, and never the root itself, even through a same-stem intermediate', () => {
    const mid = derived('DCIM/A.png', 'DCIM/A.JPG', 'one');
    const end = derived('z/end.jpg', 'DCIM/A.png', 'two');
    const links = addParentLinks(new Map(), [mid, end]);
    expect(sameShotOf(mid, originals, links).map((f) => f.relpath)).toEqual(['DCIM/A.NEF']);
    expect(sameShotOf(end, originals, links).map((f) => f.relpath)).toEqual(['DCIM/A.NEF']);
  });

  it('hands out copies', () => {
    const [twin] = sameShotOf(A_JPG, originals, new Map());
    twin!.relpath = 'meddled';
    expect(A_NEF.relpath).toBe('DCIM/A.NEF');
  });
});
