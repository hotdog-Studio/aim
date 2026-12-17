import { describe, expect, it } from 'vitest';
import { findsNothing } from './empty.ts';
import type { Findings } from './empty.ts';

/** A card checked and found with nothing new: every file it lists is already imported, and nothing is left. */
const nothing: Findings = {
  fatal: false,
  cancelled: false,
  retry: false,
  mounted: true,
  upload: false,
  drop: false,
  pending: 0,
  transformFailures: 0,
  rows: [],
  scanNoted: false,
};

const skipped = { status: 'skipped', reason: 'already_imported' } as const;
const ignored = (reason: string) => ({ status: 'ignored', reason });

describe('a job that found nothing (findsNothing)', () => {
  it('is a scan that succeeded with nothing to do: no rows, or only files already imported or ignored', () => {
    expect(findsNothing(nothing)).toBe(true);
    expect(findsNothing({ ...nothing, rows: [skipped, skipped, ignored('sidecar'), ignored('file_type')] })).toBe(true);
  });

  it.each<[string, Partial<Findings>]>([
    ['a scan that failed', { fatal: true }],
    ['a cancel', { cancelled: true }],
    ['a retry', { retry: true }],
    ['a card that was never mounted', { mounted: false }],
    ['an upload, whose files may not have arrived', { upload: true }],
    ['a file to import', { pending: 1 }],
    ['a transform that failed', { transformFailures: 1 }],
    ['a file the scan could not read', { rows: [skipped, { status: 'failed', reason: 'read_error' }] }],
    ['a file no exporter takes that no earlier job of the card listed, which the row alone explains', { rows: [skipped, { status: 'skipped', reason: 'not_taken' }] }],
    ['a file no exporter takes, one of the files an earlier job listed and one that none did', { rows: [{ status: 'skipped', reason: 'not_taken', listed: true }, { status: 'skipped', reason: 'not_taken' }] }],
    ['a file that failed', { rows: [{ status: 'failed', reason: null }] }],
    ['a file imported', { rows: [{ status: 'imported', reason: null }] }],
    ['a file left partial', { rows: [{ status: 'partial', reason: null }] }],
    ['a file cancelled', { rows: [{ status: 'cancelled', reason: null }] }],
    ['a row still pending', { rows: [{ status: 'pending', reason: null }] }],
    ['a row with no status', { rows: [{ status: null, reason: null }] }],
    ['a line in the scan\'s log worth keeping (files recognised after a clock change, support files left)', { scanNoted: true, rows: [skipped] }],
  ])('is not %s', (_what, change) => {
    expect(findsNothing({ ...nothing, ...change })).toBe(false);
  });

  it('is a card whose files no exporter takes were all listed by an earlier job: the first job said why, a later one has nothing to add', () => {
    expect(findsNothing({ ...nothing, rows: [{ status: 'skipped', reason: 'not_taken', listed: true }, skipped, ignored('support')] })).toBe(true);
  });

  describe('a drop folder', () => {
    const drop = { ...nothing, drop: true };

    it('has nothing when no row is listed', () => {
      expect(findsNothing(drop)).toBe(true);
    });

    it('is not so when its after-import step may take a file the job reached (imported before, or a duplicate)', () => {
      expect(findsNothing({ ...drop, rows: [skipped] })).toBe(false);
      expect(findsNothing({ ...drop, rows: [{ status: 'skipped', reason: 'duplicate' }] })).toBe(false);
    });

    it('is not so when it lists a file ignored, or one no exporter takes, for the first time: the next job leaves it out because this one listed it', () => {
      expect(findsNothing({ ...drop, rows: [ignored('file_type')] })).toBe(false);
      expect(findsNothing({ ...drop, rows: [{ status: 'skipped', reason: 'not_taken' }] })).toBe(false);
    });

    it('keeps the failures and the work of any card', () => {
      expect(findsNothing({ ...drop, pending: 2 })).toBe(false);
      expect(findsNothing({ ...drop, fatal: true })).toBe(false);
    });
  });
});
