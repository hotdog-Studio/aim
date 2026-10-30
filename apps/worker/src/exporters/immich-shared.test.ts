import type { MediaFile } from '@aim/core/plugins';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { albumOf, immichApiUrl } from './immich-shared.ts';

describe('immichApiUrl', () => {
  it.each([
    ['http://immich.test', 'http://immich.test/api'],
    ['http://immich.test/', 'http://immich.test/api'],
    ['https://home.example/immich/', 'https://home.example/immich/api'],
  ])('%s → %s', (url, api) => {
    expect(immichApiUrl(url)).toBe(api);
  });
});

describe('albumOf', () => {
  const TAKEN = { year: 2026, month: 10, day: 23, hour: 14, minute: 30, second: 12 };
  const photo: MediaFile = { path: '/card/DSC00001.JPG', relpath: 'DCIM/DSC00001.JPG', size: 1, mtime: 0, kind: 'photo', fileRowId: 1, taken: TAKEN };
  let ctx: TestExportContext;

  beforeEach(() => {
    ctx = makeTestContext();
  });

  afterEach(() => ctx.cleanup());

  it('is the name the template renders, trimmed, with nothing logged', () => {
    expect(albumOf(' {date} Trip ', photo, ctx)).toBe('2026-10-23 Trip');
    expect(ctx.logs).toEqual([]);
  });

  it('is empty, with nothing logged, without a template', () => {
    expect(albumOf('', photo, ctx)).toBe('');
    expect(ctx.logs).toEqual([]);
  });

  it('is empty, with a warning, when the name renders empty', () => {
    expect(albumOf(' {camera} ', photo, ctx)).toBe('');
    expect(ctx.logs).toEqual(['warn: DCIM/DSC00001.JPG: not added to an Immich album: the album name renders empty']);
  });

  it('is empty, with a warning that says why, when the name cannot be rendered', () => {
    const undated: MediaFile = { ...photo, taken: undefined };

    expect(albumOf('{date}', undated, ctx)).toBe('');
    expect(ctx.logs).toHaveLength(1);
    expect(ctx.logs[0]).toMatch(/^warn: DCIM\/DSC00001\.JPG: not added to an Immich album: \S/);
  });
});
