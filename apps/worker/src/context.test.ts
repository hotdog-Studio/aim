import type { MediaFile } from '@aim/core/plugins';
import { tokenContextFor } from './context.ts';

const imported = { year: 2026, month: 10, day: 25, hour: 9, minute: 0, second: 0 };
const base = { job: 7, card: 'Card A', label: 'CARD_A', imported, tz: 'UTC', seq: 3 };
const file: MediaFile = {
  path: '/media/aim/x/DCIM/100MSDCF/DSC04512.ARW',
  relpath: 'DCIM/100MSDCF/DSC04512.ARW',
  size: 10,
  mtime: Date.UTC(2026, 9, 23, 23, 30, 0),
  camera: 'ILCE-7M4',
  make: 'SONY',
  kind: 'photo',
  fileRowId: 1,
  variant: 'web',
};

describe('tokenContextFor', () => {
  it('maps a media file and the job base onto a token context', () => {
    const taken = { year: 2026, month: 10, day: 23, hour: 14, minute: 30, second: 12 };
    expect(tokenContextFor({ ...file, taken }, base)).toEqual({
      taken,
      mtime: { year: 2026, month: 10, day: 23, hour: 23, minute: 30, second: 0 },
      imported,
      camera: 'ILCE-7M4',
      make: 'SONY',
      card: 'Card A',
      label: 'CARD_A',
      job: 7,
      filename: 'DSC04512.ARW',
      kind: 'photo',
      seq: 3,
      variant: 'web',
    });
  });

  it('reads the wall clock of taken_at as written when taken is absent', () => {
    expect(tokenContextFor({ ...file, taken_at: '2026-10-23T23:30:12+13:00' }, base).taken).toEqual({
      year: 2026,
      month: 10,
      day: 23,
      hour: 23,
      minute: 30,
      second: 12,
    });
  });

  it('has no capture time without taken or taken_at', () => {
    expect(tokenContextFor(file, base).taken).toBeUndefined();
  });

  it('renders mtime in the given zone', () => {
    expect(tokenContextFor(file, { ...base, tz: 'Pacific/Auckland' }).mtime).toEqual({
      year: 2026,
      month: 10,
      day: 24,
      hour: 12,
      minute: 30,
      second: 0,
    });
  });
});
