import { describe, it, expect } from 'vitest';
import {
  FILE_REASONS,
  JOB_PHASES,
  JobsQuerySchema,
  JobFilesQuerySchema,
  MarkReadBodySchema,
  NotificationsQuerySchema,
  ImportCommandSchema,
  LayoutPreviewBodySchema,
  PluginTestBodySchema,
  HttpError,
} from './events.ts';

describe('JOB_PHASES', () => {
  it('lists the phases in the order the importer runs them, an upload receiving right after scanning and the thumbnails right after the dates', () => {
    expect(JOB_PHASES).toEqual(['mounting', 'scanning', 'receiving', 'downloading', 'reading_dates', 'making_thumbnails', 'transforming', 'copying', 'uploading', 'finishing']);
  });
});

describe('FILE_REASONS', () => {
  it('has a reason for an upload file the browser never sent', () => {
    expect(FILE_REASONS).toContain('not_received');
  });
  it('has a reason for a file no exporter instance takes the kind of', () => {
    expect(FILE_REASONS).toContain('not_taken');
  });
  it('has a reason for a file identical to one already imported from the same camera body', () => {
    expect(FILE_REASONS).toContain('duplicate');
  });
  it('has a reason for a group member a merged file replaced', () => {
    expect(FILE_REASONS).toContain('merged');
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
  it('JobFilesQuerySchema reads around as a rowid from a string, and leaves it out by default', () => {
    expect(JobFilesQuerySchema.parse({ around: '207' }).around).toBe(207);
    expect(JobFilesQuerySchema.parse({})).not.toHaveProperty('around');
    expect(JobFilesQuerySchema.safeParse({ around: '0' }).success).toBe(false);
  });
  it('PluginTestBodySchema validates kind', () => {
    expect(PluginTestBodySchema.safeParse({ kind: 'transformer', type: 'a', config: {} }).success).toBe(false);
  });
  it('PluginTestBodySchema takes an exporter or a notifier with its type and a config object, and nothing less', () => {
    expect(PluginTestBodySchema.parse({ kind: 'exporter', type: 'folder', config: { root: '/nas' } })).toEqual({ kind: 'exporter', type: 'folder', config: { root: '/nas' } });
    expect(PluginTestBodySchema.parse({ kind: 'notifier', type: 'ntfy', config: {} }).kind).toBe('notifier');
    for (const bad of [{ kind: 'exporter', type: 'folder' }, { kind: 'exporter', config: {} }, { kind: 'exporter', type: 'folder', config: [] }, { type: 'folder', config: {} }]) {
      expect(PluginTestBodySchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
  it('ImportCommandSchema takes no body, or the ids of the exporters to run, and refuses a list of anything else', () => {
    expect(ImportCommandSchema.parse({})).toEqual({});
    expect(ImportCommandSchema.parse({ exporters: [] })).toEqual({ exporters: [] });
    expect(ImportCommandSchema.parse({ exporters: ['nas', 'backup'] })).toEqual({ exporters: ['nas', 'backup'] });
    expect(ImportCommandSchema.safeParse({ exporters: 'nas' }).success).toBe(false);
    expect(ImportCommandSchema.safeParse({ exporters: [1] }).success).toBe(false);
  });
  it('LayoutPreviewBodySchema needs a layout key (any value, the resolver judges it) and takes an optional root string', () => {
    expect(LayoutPreviewBodySchema.parse({ layout: { preset: 'year_date' }, root: '/photos' })).toEqual({ layout: { preset: 'year_date' }, root: '/photos' });
    expect(LayoutPreviewBodySchema.parse({ layout: null })).toEqual({ layout: null });
    expect(LayoutPreviewBodySchema.safeParse({ layout: {}, root: 7 }).success).toBe(false);
  });
  it('NotificationsQuerySchema shows the unread entries, 50 a page, by default', () => {
    expect(NotificationsQuerySchema.parse({})).toEqual({ show: 'unread', page: 1, per_page: 50 });
  });
  it('NotificationsQuerySchema reads a query string: all, one event, a page of up to 200', () => {
    expect(NotificationsQuerySchema.parse({ show: 'all', event: 'job.problem', page: '3', per_page: '200' })).toEqual({
      show: 'all',
      event: 'job.problem',
      page: 3,
      per_page: 200,
    });
    for (const bad of [{ show: 'read' }, { event: 'job.exploded' }, { page: '0' }, { per_page: '201' }]) {
      expect(NotificationsQuerySchema.safeParse(bad).success).toBe(false);
    }
  });
  it('MarkReadBodySchema takes some ids or the newest id to mark up to, and nothing else', () => {
    expect(MarkReadBodySchema.parse({ ids: [3, 5] })).toEqual({ ids: [3, 5] });
    expect(MarkReadBodySchema.parse({ up_to: 57 })).toEqual({ up_to: 57 });
    for (const bad of [{}, { ids: [] }, { ids: [0] }, { ids: [1.5] }, { ids: ['3'] }, { up_to: 0 }, { up_to: '57' }, null]) {
      expect(MarkReadBodySchema.safeParse(bad).success).toBe(false);
    }
  });
  it('MarkReadBodySchema takes an optional event with up_to, and refuses an unknown one', () => {
    expect(MarkReadBodySchema.parse({ up_to: 57, event: 'job.problem' })).toEqual({ up_to: 57, event: 'job.problem' });
    expect(MarkReadBodySchema.safeParse({ up_to: 57, event: 'job.exploded' }).success).toBe(false);
    expect(MarkReadBodySchema.parse({ ids: [3], event: 'job.problem' })).toEqual({ ids: [3] });
  });
  it('MarkReadBodySchema is the non-strict union: ids win over up_to, and extra keys are stripped, not refused', () => {
    expect(MarkReadBodySchema.parse({ ids: [3, 5], up_to: 57 })).toEqual({ ids: [3, 5] });
    expect(MarkReadBodySchema.parse({ up_to: 57, ids: [] })).toEqual({ up_to: 57 });
    expect(MarkReadBodySchema.parse({ ids: [3], stray: true })).toEqual({ ids: [3] });
    expect(MarkReadBodySchema.parse({ up_to: 57, stray: true })).toEqual({ up_to: 57 });
  });
  it('HttpError carries status and body', () => {
    const e = new HttpError(404, 'nope', { a: 1 });
    expect([e.status, e.message, e.body]).toEqual([404, 'nope', { a: 1 }]);
  });
});
