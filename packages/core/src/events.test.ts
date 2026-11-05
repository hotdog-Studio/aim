import { describe, it, expect } from 'vitest';
import { FILE_REASONS, JOB_PHASES, JobsQuerySchema, JobFilesQuerySchema, PluginTestBodySchema, HttpError } from './events.ts';

describe('JOB_PHASES', () => {
  it('lists the phases in the order the importer runs them, an upload receiving right after scanning (R146)', () => {
    expect(JOB_PHASES).toEqual(['mounting', 'scanning', 'receiving', 'downloading', 'reading_dates', 'transforming', 'copying', 'uploading', 'finishing']);
  });
});

describe('FILE_REASONS', () => {
  it('has a reason for an upload file the browser never sent', () => {
    expect(FILE_REASONS).toContain('not_received');
  });
});

describe('request schemas', () => {
  it('JobsQuerySchema applies defaults', () => {
    expect(JobsQuerySchema.parse({})).toEqual({ page: 1, per_page: 50 });
  });
  it('JobsQuerySchema rejects per_page over 200', () => {
    expect(JobsQuerySchema.safeParse({ per_page: '999' }).success).toBe(false);
  });
  it('JobFilesQuerySchema parses format and defaults', () => {
    const q = JobFilesQuerySchema.parse({ format: 'csv' });
    expect(q.format).toBe('csv');
    expect(q.view).toBe('list');
    expect(q.per_page).toBe(200);
  });
  it('JobFilesQuerySchema reads around as a rowid from a string, and leaves it out by default (R122)', () => {
    expect(JobFilesQuerySchema.parse({ around: '207' }).around).toBe(207);
    expect(JobFilesQuerySchema.parse({})).not.toHaveProperty('around');
    expect(JobFilesQuerySchema.safeParse({ around: '0' }).success).toBe(false);
  });
  it('PluginTestBodySchema validates kind', () => {
    expect(PluginTestBodySchema.safeParse({ kind: 'transformer', type: 'a', config: {} }).success).toBe(false);
  });
  it('HttpError carries status and body', () => {
    const e = new HttpError(404, 'nope', { a: 1 });
    expect([e.status, e.message, e.body]).toEqual([404, 'nope', { a: 1 }]);
  });
});
