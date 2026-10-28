import { describe, expect, it } from 'vitest';
import { catalogueQuery, jobsHref } from './jobs-query.ts';

describe('catalogueQuery', () => {
  it('is the unfiltered first page at 50 per page for no search params', () => {
    expect(catalogueQuery({})).toEqual({ page: 1, per_page: 50 });
  });

  it('reads every filter and the page', () => {
    expect(
      catalogueQuery({ status: 'partial', volume: 'SONY-1', exporter: 'nas', q: 'DSC', from: '2026-10-01', to: '2026-10-27', page: '3' }),
    ).toEqual({ status: 'partial', volume: 'SONY-1', exporter: 'nas', q: 'DSC', from: '2026-10-01', to: '2026-10-27', page: 3, per_page: 50 });
  });

  it('drops the empty fields a GET form sends for every filter left at Any', () => {
    expect(catalogueQuery({ status: '', volume: '', exporter: 'nas', q: '', from: '', to: '', page: undefined })).toEqual({
      exporter: 'nas',
      page: 1,
      per_page: 50,
    });
  });

  it('takes the first of a repeated parameter', () => {
    expect(catalogueQuery({ status: ['failed', 'partial'], page: ['2', '9'] })).toEqual({ status: 'failed', page: 2, per_page: 50 });
  });

  it('always shows 50 per page, whatever the URL asks', () => {
    expect(catalogueQuery({ per_page: '200' })).toEqual({ page: 1, per_page: 50 });
    expect(catalogueQuery({ status: 'failed', per_page: '5000' })).toEqual({ status: 'failed', page: 1, per_page: 50 });
  });

  it('falls back to the unfiltered first page on input it cannot read', () => {
    expect(catalogueQuery({ status: 'failed', page: 'abc' })).toEqual({ page: 1, per_page: 50 });
    expect(catalogueQuery({ page: '0' })).toEqual({ page: 1, per_page: 50 });
  });
});

describe('jobsHref', () => {
  it('links a page of the catalogue with the same filters', () => {
    const query = catalogueQuery({ status: 'partial', exporter: 'nas', from: '2026-10-01', page: '2' });
    expect(jobsHref(query, 3)).toBe('/jobs?status=partial&exporter=nas&from=2026-10-01&page=3');
  });

  it('links the unfiltered catalogue with only the page', () => {
    expect(jobsHref(catalogueQuery({}), 1)).toBe('/jobs?page=1');
  });

  it('encodes the filename search', () => {
    expect(jobsHref(catalogueQuery({ q: 'a&b c%' }), 2)).toBe('/jobs?q=a%26b+c%25&page=2');
  });
});
