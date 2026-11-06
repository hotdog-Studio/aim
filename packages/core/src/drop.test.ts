import { describe, expect, it } from 'vitest';
import {
  DROP_ROOT_VOLUME_ID,
  DROP_VOLUME_PREFIX,
  DropFingerprintSchema,
  DropStateSchema,
  dropVolumeId,
  isDropVolume,
  parseRevision,
  revisionOf,
} from './drop.ts';

const FINGERPRINT = { count: 12, bytes: 34_567_890, newest: 1_793_900_000_123 };

describe('drop volume ids', () => {
  it('names a folder card drop-<folder>, and the root card is the bare prefix', () => {
    expect([dropVolumeId('phone'), dropVolumeId('Pixel 8 · Camera'), DROP_ROOT_VOLUME_ID, DROP_VOLUME_PREFIX]).toEqual([
      'drop-phone',
      'drop-Pixel 8 · Camera',
      'drop-',
      'drop-',
    ]);
  });

  it.each([
    ['drop-phone', true],
    [DROP_ROOT_VOLUME_ID, true],
    ['upload-0123456789abcdef0123456789abcdef', false],
    ['fake-basic', false],
    ['1234-ABCD', false],
  ])('isDropVolume(%s) is %s', (id, expected) => {
    expect(isDropVolume(id)).toBe(expected);
  });
});

describe('DropStateSchema', () => {
  it.each(['imported', 'cancelled'] as const)('parses what volumes.source_state holds for a drop card: outcome %s', (outcome) => {
    const state = { fingerprint: FINGERPRINT, imported_at: '2026-11-05T10:00:00.000Z', outcome };
    expect(DropStateSchema.parse(JSON.parse(JSON.stringify(state)))).toEqual(state);
  });

  it('reads a state stored before the outcome existed as imported (R344)', () => {
    const old = { fingerprint: FINGERPRINT, imported_at: '2026-11-05T10:00:00.000Z' };
    expect(DropStateSchema.parse(old)).toEqual({ ...old, outcome: 'imported' });
  });

  it('refuses an outcome it does not know', () => {
    expect(DropStateSchema.safeParse({ fingerprint: FINGERPRINT, imported_at: 'x', outcome: 'failed' }).success).toBe(false);
  });

  it.each([
    ['a fractional count', { ...FINGERPRINT, count: 1.5 }],
    ['a missing newest', { count: 1, bytes: 2 }],
    ['bytes as text', { ...FINGERPRINT, bytes: '2' }],
  ])('refuses a fingerprint with %s', (_why, fingerprint) => {
    expect(DropFingerprintSchema.safeParse(fingerprint).success).toBe(false);
  });

  it('refuses a state without its import time', () => {
    expect(DropStateSchema.safeParse({ fingerprint: FINGERPRINT }).success).toBe(false);
  });
});

describe('revisionOf and parseRevision', () => {
  it('writes a fingerprint as count:bytes:newest', () => {
    expect(revisionOf(FINGERPRINT)).toBe('12:34567890:1793900000123');
  });

  it.each([FINGERPRINT, { count: 0, bytes: 0, newest: 0 }, { count: 1, bytes: 0, newest: -1000 }])(
    'reads back what it wrote: %o',
    (fp) => {
      expect(parseRevision(revisionOf(fp))).toEqual(fp);
    },
  );

  it.each([
    ['empty', ''],
    ['two parts', '1:2'],
    ['four parts', '1:2:3:4'],
    ['a word', 'a:2:3'],
    ['a fraction', '1.5:2:3'],
    ['an exponent', '1e3:2:3'],
    ['an empty part', '1::3'],
    ['spaces', ' 1:2:3'],
    ['an unsafe integer', '99999999999999999999:2:3'],
  ])('is undefined for %s', (_why, text) => {
    expect(parseRevision(text)).toBeUndefined();
  });
});
