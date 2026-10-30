import { describe, expect, it } from 'vitest';
import { catalogueQuery, emptyText, jobsHref, liveJobs, showsPagination } from './jobs-query.ts';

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

describe('emptyText', () => {
  it('says there are no imports yet without a filter, whatever the page', () => {
    expect(emptyText(catalogueQuery({}))).toBe('No imports yet');
    expect(emptyText(catalogueQuery({ page: '3', status: '', q: '' }))).toBe('No imports yet');
  });

  it.each(['status', 'volume', 'exporter', 'q', 'from', 'to'])('says nothing matched while %s filters', (key) => {
    const value = key === 'from' || key === 'to' ? '2026-10-01' : 'x';
    expect(emptyText(catalogueQuery({ [key]: value }))).toBe('No matching imports');
  });
});

describe('showsPagination', () => {
  it('shows the page links when there is more than one page', () => {
    expect(showsPagination(catalogueQuery({}), 51)).toBe(true);
  });

  it('hides them for a single first page', () => {
    expect(showsPagination(catalogueQuery({}), 50)).toBe(false);
    expect(showsPagination(catalogueQuery({}), 0)).toBe(false);
  });

  it('shows them on a page past the first, even past the end, so there is a way back', () => {
    expect(showsPagination(catalogueQuery({ page: '2' }), 30)).toBe(true);
    expect(showsPagination(catalogueQuery({ page: '4', status: 'failed' }), 0)).toBe(true);
  });
});

describe('liveJobs', () => {
  it('picks the listed jobs the worker still has in hand: queued or running', () => {
    const jobs = [
      { id: 9, status: 'running' },
      { id: 8, status: 'queued' },
      { id: 7, status: 'success' },
      { id: 6, status: 'failed' },
      { id: 5, status: null },
    ];
    expect(liveJobs(jobs)).toEqual([9, 8]);
    expect(liveJobs([])).toEqual([]);
  });
});
