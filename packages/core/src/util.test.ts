import { describe, expect, it } from 'vitest';
import { isRecord } from './util.ts';
import type { FieldError } from './util.ts';

describe('isRecord', () => {
  it('is true for an object only: not null, an array or a primitive', () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ a: 1 })).toBe(true);
    for (const v of [null, undefined, [], [1], 'x', 3, true, () => 1]) expect(isRecord(v)).toBe(false);
  });

  it('accepts a class instance and a null-prototype object, and rejects every array (the predicate the six copies shared)', () => {
    class Point {
      x = 1;
    }
    expect(isRecord(new Point())).toBe(true);
    expect(isRecord(Object.create(null))).toBe(true);
    expect(isRecord(new Date())).toBe(true);
    for (const v of [[], [{}], new Array(3), null]) expect(isRecord(v)).toBe(false);
  });

  it('narrows to a record so a key can be read without a cast', () => {
    const v: unknown = { name: 'x' };
    const name = isRecord(v) ? v['name'] : undefined;
    expect(name).toBe('x');
  });
});

describe('FieldError', () => {
  it('is the one shape of a rejected field: a dotted path and why', () => {
    const e: FieldError = { path: 'general.extensions', message: 'Required' };
    expect(Object.keys(e)).toEqual(['path', 'message']);
  });
});
