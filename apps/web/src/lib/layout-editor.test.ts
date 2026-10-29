import { describe, expect, it } from 'vitest';
import { ApiError } from './api.ts';
import {
  COLLISIONS,
  DATE_SOURCES,
  LAYOUT_DEFAULTS,
  LAYOUT_KEYS,
  VERIFY_MODES,
  flagSetting,
  insertAt,
  layoutPart,
  layoutProblems,
  layoutSchemaSplit,
  presetOf,
  previewProblem,
  previewRequest,
  textSetting,
  withFolderTemplate,
  withPreset,
} from './layout-editor.ts';

describe('the layout keys and their defaults', () => {
  it('lists every key the editor shows, the folder layout first', () => {
    expect(LAYOUT_KEYS).toEqual([
      'preset', 'folder_template', 'filename_template', 'split_kind', 'raw_subfolder', 'sidecars', 'lowercase_ext',
      'date_source', 'unknown_date_folder', 'collision', 'verify', 'write_manifest',
    ]);
  });

  it('takes the defaults the worker applies', () => {
    expect(LAYOUT_DEFAULTS).toEqual({
      preset: 'year_date',
      folder_template: '{YYYY}/{YYYY}-{MM}-{DD}',
      filename_template: '{filename}',
      split_kind: false,
      raw_subfolder: '',
      sidecars: false,
      lowercase_ext: false,
      date_source: 'capture',
      unknown_date_folder: 'Unsorted',
      collision: 'suffix',
      verify: 'stream',
      write_manifest: false,
    });
    expect(DATE_SOURCES).toEqual(['capture', 'mtime', 'import']);
    expect(COLLISIONS).toEqual(['suffix', 'skip', 'overwrite']);
    expect(VERIFY_MODES).toEqual(['off', 'stream', 'reread']);
  });
});

describe('settings as shown', () => {
  it('shows stored text, else the default; a value that is not text shows the default', () => {
    expect(textSetting({ folder_template: '{YYYY}' }, 'folder_template')).toBe('{YYYY}');
    expect(textSetting({ folder_template: '' }, 'folder_template')).toBe('');
    expect(textSetting({}, 'folder_template')).toBe('{YYYY}/{YYYY}-{MM}-{DD}');
    expect(textSetting({ verify: true }, 'verify')).toBe('stream');
    expect(textSetting({}, 'raw_subfolder')).toBe('');
    expect(textSetting({}, 'videos_root')).toBe(''); // no default
  });

  it('shows a stored flag, else the default', () => {
    expect(flagSetting({ split_kind: true }, 'split_kind')).toBe(true);
    expect(flagSetting({}, 'split_kind')).toBe(false);
    expect(flagSetting({ write_manifest: 'yes' }, 'write_manifest')).toBe(false);
  });
});

describe('presets', () => {
  it('shows the stored preset while the folder template is its own, else Custom', () => {
    expect(presetOf('year_month', '{YYYY}/{MM}')).toBe('year_month');
    expect(presetOf('year_month', 'Drone/{YYYY}')).toBe('custom');
    expect(presetOf('flat', '')).toBe('flat');
    expect(presetOf('custom', '')).toBe('custom');
    expect(presetOf('custom', '{YYYY}/{MM}')).toBe('custom');
    expect(presetOf('gone', '{YYYY}/{MM}')).toBe('custom');
    expect(presetOf(undefined, '{YYYY}/{YYYY}-{MM}-{DD}')).toBe('year_date'); // the default preset
    expect(presetOf(undefined, '{YYYY}')).toBe('custom');
  });

  it('brings a chosen preset’s folder template; Custom keeps the template', () => {
    const value = { root: '/import', folder_template: 'mine' };
    expect(withPreset(value, 'year_month')).toEqual({ root: '/import', preset: 'year_month', folder_template: '{YYYY}/{MM}' });
    expect(withPreset(value, 'flat')).toEqual({ root: '/import', preset: 'flat', folder_template: '' });
    expect(withPreset(value, 'custom')).toEqual({ root: '/import', preset: 'custom', folder_template: 'mine' });
    expect(value).toEqual({ root: '/import', folder_template: 'mine' });
  });

  it('turns a typed folder template Custom, unless it is the shown preset’s own', () => {
    const yearMonth = { preset: 'year_month', folder_template: '{YYYY}/{MM}' };
    expect(withFolderTemplate(yearMonth, '{YYYY}/{MM}/x')).toEqual({ preset: 'custom', folder_template: '{YYYY}/{MM}/x' });
    expect(withFolderTemplate(yearMonth, '{YYYY}/{MM}')).toEqual(yearMonth);
    expect(withFolderTemplate({}, '{YYYY}/{YYYY}-{MM}-{DD}')).toEqual({ preset: 'year_date', folder_template: '{YYYY}/{YYYY}-{MM}-{DD}' });
    expect(withFolderTemplate({}, '')).toEqual({ preset: 'custom', folder_template: '' });
    expect(withFolderTemplate({ preset: 'custom', folder_template: 'x' }, '')).toEqual({ preset: 'custom', folder_template: '' });
    // Typed back to a preset's template, it stays Custom: only choosing a preset picks one.
    expect(withFolderTemplate({ preset: 'custom', folder_template: 'x' }, '{YYYY}/{MM}')).toEqual({ preset: 'custom', folder_template: '{YYYY}/{MM}' });
  });
});

describe('insertAt', () => {
  it('puts the text over the range and the caret after it', () => {
    expect(insertAt('{stem}_{seq}', 6, 6, '{camera}')).toEqual({ text: '{stem}{camera}_{seq}', caret: 14 });
    expect(insertAt('{YYYY}/{MM}', 0, 6, '{date}')).toEqual({ text: '{date}/{MM}', caret: 6 });
    expect(insertAt('', 0, 0, '{seq}')).toEqual({ text: '{seq}', caret: 5 });
  });
});

describe('the preview', () => {
  it('sends the folder layout’s own keys and the root', () => {
    const config = { preset: 'custom', folder_template: '{YYYY}', collision: 'skip', root: '/mnt/nas', create_root: false, api_key: '••••1a2b' };
    expect(layoutPart(config)).toEqual({ preset: 'custom', folder_template: '{YYYY}' });
    expect(previewRequest(config)).toEqual({ layout: { preset: 'custom', folder_template: '{YYYY}' }, root: '/mnt/nas' });
    expect(previewRequest({ root: 5 })).toEqual({ layout: {} });
    expect(previewRequest({})).toEqual({ layout: {} });
  });

  it('checks the templates as the worker does', () => {
    expect(layoutProblems({})).toEqual([]);
    expect(layoutProblems({ filename_template: '{YYYY}' })).toEqual(['Filename template must contain {filename}, {stem} or {seq}']);
    expect(layoutProblems({ folder_template: '{nope}/{YYYY}' })).toEqual(['Unknown token {nope}']);
    expect(layoutProblems({ folder_template: '{YYYY' })).toEqual(['Unbalanced or malformed token near "{YYYY"']);
    // A template that is not text is checked as its default.
    expect(layoutProblems({ folder_template: 42, filename_template: null })).toEqual([]);
  });

  it('reads a refusal as its first message, and anything else as unavailable', () => {
    expect(previewProblem(new ApiError(400, 'Bad Request', [{ path: 'layout', message: 'Root must be an absolute path' }]))).toBe(
      'Root must be an absolute path',
    );
    expect(previewProblem(new ApiError(400, 'Unexpected end of JSON input'))).toBe('Unexpected end of JSON input');
    expect(previewProblem(new ApiError(503, 'Import service restarting'))).toBe('Preview unavailable');
    expect(previewProblem(new TypeError('Failed to fetch'))).toBe('Preview unavailable');
  });
});

describe('layoutSchemaSplit', () => {
  const folder = {
    type: 'object',
    properties: {
      preset: { type: 'string' },
      folder_template: { type: 'string' },
      filename_template: { type: 'string' },
      root: { type: 'string', widget: 'dir' },
      videos_root: { type: 'string', widget: 'dir' },
      create_root: { type: 'boolean' },
      collision: { type: 'string' },
      verify: { type: 'string' },
      write_manifest: { type: 'boolean' },
      min_free_gb: { type: 'number' },
    },
    required: ['root'],
  };

  it('is undefined for a type without a folder template', () => {
    expect(layoutSchemaSplit({ type: 'object', properties: { url: { type: 'string' } } })).toBeUndefined();
    expect(layoutSchemaSplit({ type: 'object' })).toBeUndefined();
  });

  it('leaves the layout keys and the roots to the editor, and the rest to the generated form', () => {
    const split = layoutSchemaSplit(folder);
    expect(split?.showRoot).toBe(true);
    expect(split?.rest).toEqual({
      type: 'object',
      properties: { create_root: { type: 'boolean' }, min_free_gb: { type: 'number' } },
      required: ['root'],
    });
    expect(Object.keys(folder.properties)).toHaveLength(10); // the schema itself is left alone
  });

  it('keeps the roots in the generated form for a type whose schema has no root', () => {
    const split = layoutSchemaSplit({ type: 'object', properties: { folder_template: { type: 'string' }, videos_root: { type: 'string' } } });
    expect(split).toEqual({ showRoot: false, rest: { type: 'object', properties: { videos_root: { type: 'string' } } } });
  });
});
