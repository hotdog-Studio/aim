import { describe, expect, it } from 'vitest';
import { ApiError } from './api.ts';
import {
  LAYOUT_DEFAULTS,
  LAYOUT_KEYS,
  MIRRORED_KEYS,
  choicesOf,
  flagSetting,
  insertAt,
  layoutPart,
  layoutProblems,
  layoutSchemaSplit,
  isMirror,
  presetOf,
  previewProblem,
  previewRequest,
  textSetting,
  verifyChoices,
  verifySetting,
  withAscMhl,
  withFolderTemplate,
  withPreset,
  withoutUndeclared,
} from './layout-editor.ts';

describe('the layout keys and their defaults', () => {
  it('lists every key the editor shows, the folder layout first', () => {
    expect(LAYOUT_KEYS).toEqual([
      'preset', 'folder_template', 'filename_template', 'split_kind', 'raw_subfolder', 'sidecars', 'lowercase_ext',
      'date_source', 'unknown_date_folder', 'copy_all_files', 'collision', 'verify', 'write_manifest', 'asc_mhl',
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
      copy_all_files: false,
      collision: 'suffix',
      verify: 'stream',
      write_manifest: false,
      asc_mhl: false,
    });
  });
});

describe('ASC MHL manifests turn verify on', () => {
  const fields = { asc_mhl: { type: 'boolean' }, verify: { type: 'string', enum: ['off', 'stream', 'reread'] } };

  it('shows verify as the worker applies it: off reads stream while asc_mhl is on', () => {
    expect([
      verifySetting({ verify: 'off' }, fields),
      verifySetting({ verify: 'off', asc_mhl: true }, fields),
      verifySetting({ verify: 'reread', asc_mhl: true }, fields),
      verifySetting({ asc_mhl: true }, fields),
    ]).toEqual(['off', 'stream', 'reread', 'stream']);
  });

  it('offers no off choice while asc_mhl is on, and all the choices otherwise', () => {
    expect([verifyChoices({}, fields), verifyChoices({ asc_mhl: true }, fields)]).toEqual([['off', 'stream', 'reread'], ['stream', 'reread']]);
  });

  it('turning asc_mhl on moves an off verify to stream and keeps any other; turning it off leaves verify as it is', () => {
    expect([
      withAscMhl({ root: '/import', verify: 'off' }, true, fields),
      withAscMhl({ verify: 'reread' }, true, fields),
      withAscMhl({ asc_mhl: true, verify: 'stream' }, false, fields),
    ]).toEqual([
      { root: '/import', verify: 'stream', asc_mhl: true },
      { verify: 'reread', asc_mhl: true },
      { asc_mhl: false, verify: 'stream' },
    ]);
  });

  it('leaves verify alone for a type that has no verify option', () => {
    expect(withAscMhl({}, true, { asc_mhl: { type: 'boolean' } })).toEqual({ asc_mhl: true });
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

  it('takes the default the property declares over the editor’s own', () => {
    const verify = { default: 'off', type: 'string', enum: ['off', 'reread'] };
    expect(textSetting({}, 'verify', verify)).toBe('off');
    expect(textSetting({ verify: 'reread' }, 'verify', verify)).toBe('reread');
    expect(textSetting({}, 'verify', { type: 'string' })).toBe('stream'); // none declared
    expect(textSetting({}, 'verify', { default: 3 })).toBe('stream'); // not text
  });

  it('reads a property’s choices from its enum', () => {
    expect(choicesOf({ type: 'string', enum: ['suffix', 'skip'] })).toEqual(['suffix', 'skip']);
    expect(choicesOf({ enum: [1, true] })).toEqual(['1', 'true']);
    expect(choicesOf({ type: 'string' })).toEqual([]);
    expect(choicesOf(undefined)).toEqual([]);
  });

  it('shows a stored flag, else the default', () => {
    expect(flagSetting({ split_kind: true }, 'split_kind')).toBe(true);
    expect(flagSetting({}, 'split_kind')).toBe(false);
    expect(flagSetting({ write_manifest: 'yes' }, 'write_manifest')).toBe(false);
  });

  it('takes the flag default the property declares over the editor’s own', () => {
    const on = { default: true, type: 'boolean' };
    expect(flagSetting({}, 'write_manifest', on)).toBe(true);
    expect(flagSetting({ write_manifest: false }, 'write_manifest', on)).toBe(false);
    expect(flagSetting({ write_manifest: 'yes' }, 'write_manifest', on)).toBe(true); // not a flag: the default
    expect(flagSetting({}, 'write_manifest', { type: 'boolean' })).toBe(false); // none declared
    expect(flagSetting({}, 'write_manifest', { default: 'yes' })).toBe(false); // not a flag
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

  it('takes the default preset the property declares', () => {
    const yearMonth = { default: 'year_month', type: 'string' };
    expect(presetOf(undefined, '{YYYY}/{MM}', yearMonth)).toBe('year_month');
    expect(presetOf(undefined, '{YYYY}/{YYYY}-{MM}-{DD}', yearMonth)).toBe('custom');
    expect(presetOf('flat', '', yearMonth)).toBe('flat');
  });

  it('brings a chosen preset’s folder template; Custom keeps the template', () => {
    const value = { root: '/import', folder_template: 'mine' };
    expect(withPreset(value, 'year_month')).toEqual({ root: '/import', preset: 'year_month', folder_template: '{YYYY}/{MM}' });
    expect(withPreset(value, 'flat')).toEqual({ root: '/import', preset: 'flat', folder_template: '' });
    expect(withPreset(value, 'custom')).toEqual({ root: '/import', preset: 'custom', folder_template: 'mine' });
    expect(value).toEqual({ root: '/import', folder_template: 'mine' });
  });

  it('brings the Card mirror’s folder template and turns copy_all_files on when the type has it, leaving the option free afterwards', () => {
    const fields = { copy_all_files: { type: 'boolean' } };
    const mirror = withPreset({ root: '/import', folder_template: 'mine' }, 'card_mirror', fields);
    expect(mirror).toEqual({ root: '/import', preset: 'card_mirror', folder_template: '{import_date} {card}/{card_path}', copy_all_files: true });
    // The user may turn it off again; choosing another preset does not touch it.
    expect(withPreset({ ...mirror, copy_all_files: false }, 'card_mirror', fields)).toMatchObject({ copy_all_files: true });
    expect(withPreset(mirror, 'year_month', fields)).toEqual({ root: '/import', preset: 'year_month', folder_template: '{YYYY}/{MM}', copy_all_files: true });
  });

  it('leaves copy_all_files out for a type without the option (rclone), and shows the mirror from its own template', () => {
    expect(withPreset({}, 'card_mirror', { folder_template: { type: 'string' } })).toEqual({ preset: 'card_mirror', folder_template: '{import_date} {card}/{card_path}' });
    expect(presetOf('card_mirror', '{import_date} {card}/{card_path}')).toBe('card_mirror');
    expect(presetOf('card_mirror', '{import_date} {card}')).toBe('custom');
    expect([isMirror('card_mirror'), isMirror('custom'), MIRRORED_KEYS]).toEqual([true, false, ['videos_root', 'audio_root', 'split_kind', 'raw_subfolder']]);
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

  it('reads the shown preset with the defaults the schema declares', () => {
    const fields = { preset: { default: 'year_month' }, folder_template: { default: '{YYYY}/{MM}' } };
    expect(withFolderTemplate({}, '{YYYY}/{MM}', fields)).toEqual({ preset: 'year_month', folder_template: '{YYYY}/{MM}' });
    expect(withFolderTemplate({}, '{YYYY}/{MM}/x', fields)).toEqual({ preset: 'custom', folder_template: '{YYYY}/{MM}/x' });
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
  const withRoot = { root: { default: '/import', type: 'string', widget: 'dir' } };

  it('sends the folder layout’s own keys and the root', () => {
    const config = { preset: 'custom', folder_template: '{YYYY}', collision: 'skip', root: '/mnt/nas', create_root: false, api_key: '••••1a2b' };
    expect(layoutPart(config)).toEqual({ preset: 'custom', folder_template: '{YYYY}' });
    expect(previewRequest(config, withRoot)).toEqual({ layout: { preset: 'custom', folder_template: '{YYYY}' }, root: '/mnt/nas' });
    expect(previewRequest({}, { root: { type: 'string' } })).toEqual({ layout: {} });
    expect(previewRequest({ root: 5 }, { root: { type: 'string' } })).toEqual({ layout: {} });
    expect(previewRequest({})).toEqual({ layout: {} });
  });

  it('starts the paths at the root the picker shows: the schema default while the root is unset', () => {
    expect(previewRequest({}, withRoot)).toEqual({ layout: {}, root: '/import' });
    expect(previewRequest({ root: 5 }, withRoot)).toEqual({ layout: {}, root: '/import' });
  });

  it('starts an rclone layout’s paths at its path under the remote: a type without roots posts its path as the root', () => {
    const rclone = { folder_template: { type: 'string' } };
    expect(previewRequest({ remote: 'b2', path: 'photos/inbox' }, rclone)).toEqual({ layout: {}, root: '/photos/inbox' });
    expect(previewRequest({ remote: 'b2', path: '/photos/' }, rclone)).toEqual({ layout: {}, root: '/photos' });
    expect(previewRequest({ remote: 'b2', path: '' }, rclone)).toEqual({ layout: {}, root: '/' });
    expect(previewRequest({ remote: 'b2' }, rclone)).toEqual({ layout: {} }); // no path yet: the worker's own `/`
    // A type with roots never reads `path`.
    expect(previewRequest({ path: 'photos', root: '/mnt/nas' }, withRoot)).toEqual({ layout: {}, root: '/mnt/nas' });
  });

  it('checks the templates as the worker does', () => {
    expect(layoutProblems({})).toEqual([]);
    expect(layoutProblems({ filename_template: '{YYYY}' })).toEqual(['Filename template must contain {filename}, {stem} or {seq}']);
    expect(layoutProblems({ folder_template: '{nope}/{YYYY}' })).toEqual(['Unknown token {nope}']);
    expect(layoutProblems({ folder_template: '{YYYY' })).toEqual(['Unbalanced or malformed token near "{YYYY"']);
    // A template that is not text is checked as its default.
    expect(layoutProblems({ folder_template: 42, filename_template: null })).toEqual([]);
  });

  it('checks an unset template as the default its schema declares', () => {
    const fields = { filename_template: { default: '{YYYY}', type: 'string' } };
    expect(layoutProblems({}, fields)).toEqual(['Filename template must contain {filename}, {stem} or {seq}']);
    expect(layoutProblems({ filename_template: '{stem}' }, fields)).toEqual([]);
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
      audio_root: { type: 'string', widget: 'dir' },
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
    expect(split?.fields).toEqual({
      preset: { type: 'string' },
      folder_template: { type: 'string' },
      filename_template: { type: 'string' },
      root: { type: 'string', widget: 'dir' },
      videos_root: { type: 'string', widget: 'dir' },
      audio_root: { type: 'string', widget: 'dir' },
      collision: { type: 'string' },
      verify: { type: 'string' },
      write_manifest: { type: 'boolean' },
    });
    expect(split?.rest).toEqual({
      type: 'object',
      properties: { create_root: { type: 'boolean' }, min_free_gb: { type: 'number' } },
      required: ['root'],
    });
    expect(Object.keys(folder.properties)).toHaveLength(11); // the schema itself is left alone
  });

  it('gives the editor only the keys the schema declares: rclone has no root, collision, verify, sidecars or manifest', () => {
    const rclone = {
      type: 'object',
      properties: {
        folder_template: { type: 'string' },
        lowercase_ext: { type: 'boolean' },
        remote: { type: 'string', options: 'rclone/remotes' },
        path: { type: 'string' },
      },
      required: ['remote'],
    };
    expect(layoutSchemaSplit(rclone)).toEqual({
      fields: { folder_template: { type: 'string' }, lowercase_ext: { type: 'boolean' } },
      rest: { type: 'object', properties: { remote: { type: 'string', options: 'rclone/remotes' }, path: { type: 'string' } }, required: ['remote'] },
    });
  });

  it('keeps the roots in the generated form for a type whose schema has no root', () => {
    const split = layoutSchemaSplit({ type: 'object', properties: { folder_template: { type: 'string' }, videos_root: { type: 'string' } } });
    expect(split).toEqual({
      fields: { folder_template: { type: 'string' } },
      rest: { type: 'object', properties: { videos_root: { type: 'string' } } },
    });
  });
});

describe('withoutUndeclared', () => {
  const rcloneFields = { folder_template: { type: 'string' }, lowercase_ext: { type: 'boolean' } };

  it('leaves out the editor’s keys the type does not declare, and keeps every other key', () => {
    const config = { remote: 'b2', path: 'photos', folder_template: '{YYYY}', preset: 'custom', collision: 'skip', sidecars: true, write_manifest: false };
    expect(withoutUndeclared(config, rcloneFields)).toEqual({ remote: 'b2', path: 'photos', folder_template: '{YYYY}' });
    expect(config).toHaveProperty('collision'); // the config itself is left alone
  });

  it('owns audio_root like videos_root: kept when the type declares a root, left to the generated form when it has none', () => {
    expect(withoutUndeclared({ audio_root: '/a', root: '/r' }, { ...rcloneFields, root: { type: 'string' }, audio_root: { type: 'string' } })).toEqual({ audio_root: '/a', root: '/r' });
    expect(withoutUndeclared({ audio_root: '/a' }, rcloneFields)).toEqual({ audio_root: '/a' });
  });

  it('leaves videos_root to the generated form when the type has no root, and drops it when it has a root but no videos_root', () => {
    expect(withoutUndeclared({ videos_root: '/v' }, rcloneFields)).toEqual({ videos_root: '/v' });
    expect(withoutUndeclared({ videos_root: '/v', root: '/r' }, { ...rcloneFields, root: { type: 'string' } })).toEqual({ root: '/r' });
  });
});
