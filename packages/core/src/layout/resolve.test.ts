import { z } from 'zod';
import {
  LAYOUT_PRESETS,
  FolderLayoutSchema,
  SAMPLE_FILES,
  layoutIssues,
  previewLayout,
  refineLayout,
  resolvePath,
  sanitizeSegment,
  validateLayout,
  pickDate,
} from './index.ts';
import type { FolderLayout, TokenContext } from './index.ts';
import { renderTemplate } from './tokens.ts';

const taken = { year: 2026, month: 10, day: 23, hour: 14, minute: 30, second: 12 };
const ctx: TokenContext = {
  taken,
  mtime: taken,
  imported: { year: 2026, month: 10, day: 25, hour: 9, minute: 0, second: 0 },
  camera: 'X-T4',
  card: 'Card A',
  job: 42,
  filename: 'DSC04512.ARW',
  kind: 'photo',
  seq: 7,
};
const layout = (over: Partial<FolderLayout> = {}): FolderLayout => FolderLayoutSchema.parse(over);

test.each([
  ['flat', ''],
  ['year_month', '2026/10'],
  ['year_month_name', '2026/10 October'],
  ['month_year', '10-26'],
  ['year_date', '2026/2026-10-23'],
  ['year_month_day', '2026/10/23'],
  ['camera_year_month', 'X-T4/2026/10'],
  ['card_date', 'Card A/2026-10-23'],
  ['import_batch', '2026-10-25 Card A'],
  ['custom', ''],
] as const)('preset %s renders %s', (id, expected) => {
  expect(renderTemplate(LAYOUT_PRESETS[id].folderTemplate, ctx)).toBe(expected);
});

test('schema defaults', () => {
  expect(layout()).toEqual({
    preset: 'year_date',
    folder_template: '{YYYY}/{YYYY}-{MM}-{DD}',
    filename_template: '{filename}',
    split_kind: false,
    raw_subfolder: '',
    sidecars: false,
    lowercase_ext: false,
    date_source: 'capture',
    unknown_date_folder: 'Unsorted',
  });
});

test('resolvePath builds root/folder/filename', () => {
  expect(resolvePath('/import', layout(), ctx, 'ARW')).toBe('/import/2026/2026-10-23/DSC04512.ARW');
});

test('resolvePath normalises the root as a POSIX path without node:path', () => {
  expect(resolvePath('/', layout(), ctx, 'ARW')).toBe('/2026/2026-10-23/DSC04512.ARW');
  expect(resolvePath('/import/', layout(), ctx, 'ARW')).toBe('/import/2026/2026-10-23/DSC04512.ARW');
  expect(resolvePath('//import//nas///', layout(), ctx, 'ARW')).toBe('/import/nas/2026/2026-10-23/DSC04512.ARW');
  expect(resolvePath('/import/./nas/../photos', layout(), ctx, 'ARW')).toBe('/import/photos/2026/2026-10-23/DSC04512.ARW');
  expect(resolvePath('/', layout({ folder_template: '' }), ctx, 'ARW')).toBe('/DSC04512.ARW');
});

test('resolvePath requires an absolute POSIX root', () => {
  for (const root of ['', 'relative', 'import/photos', 'C:\\import']) {
    expect(() => resolvePath(root, layout(), ctx, 'ARW')).toThrow(
      expect.objectContaining({ name: 'LayoutError', code: 'bad_root' }),
    );
  }
});

test('hostile camera name cannot escape the root', () => {
  const out = resolvePath('/import', layout({ folder_template: '{camera}' }), { ...ctx, camera: '../../etc' }, 'ARW');
  expect(out.startsWith('/import/')).toBe(true);
  expect(out).toBe('/import/....etc/DSC04512.ARW');
});

test('sanitizeSegment strips separators, reserved and control chars', () => {
  expect(sanitizeSegment('a/b\\c:d\u0000e\u001ff\u007fg')).toBe('abcdefg');
  expect(sanitizeSegment('a<b>c')).toBe('abc');
  expect(sanitizeSegment('a"b|c?d*e')).toBe('abcde');
  expect(sanitizeSegment('')).toBe('_');
  expect(sanitizeSegment('.')).toBe('_');
  expect(sanitizeSegment('..')).toBe('_');
  expect(sanitizeSegment(' . ')).toBe('_');
});

test('sanitizeSegment strips trailing dots and spaces', () => {
  expect(sanitizeSegment('Card A.')).toBe('Card A');
  expect(sanitizeSegment('  Card A . . ')).toBe('Card A');
  expect(sanitizeSegment('.hidden')).toBe('.hidden');
});

test('sanitizeSegment caps a segment at 240 UTF-8 bytes without splitting a character', () => {
  expect(sanitizeSegment('x'.repeat(300))).toBe('x'.repeat(240));
  const cjk = sanitizeSegment('写'.repeat(100));
  expect(Buffer.byteLength(cjk)).toBeLessThanOrEqual(240);
  expect(cjk).toBe('写'.repeat(80));
  expect(cjk.isWellFormed()).toBe(true);
  const emoji = sanitizeSegment('📷'.repeat(100));
  expect(Buffer.byteLength(emoji)).toBe(240);
  expect(emoji.isWellFormed()).toBe(true);
  // Cut first, then trim: the space left at the cut is not kept.
  expect(sanitizeSegment(`${'y'.repeat(239)} tail`)).toBe('y'.repeat(239));
});

test('300-char camera name is cut to 240', () => {
  const out = resolvePath('/import', layout({ folder_template: '{camera}' }), { ...ctx, camera: 'c'.repeat(300) }, 'ARW');
  expect(out).toBe(`/import/${'c'.repeat(240)}/DSC04512.ARW`);
});

test('a "/" inside a filter argument does not split the folder template', () => {
  expect(resolvePath('/import', layout({ folder_template: '{make|default:a/b}' }), ctx, 'ARW')).toBe('/import/ab/DSC04512.ARW');
  expect(resolvePath('/import', layout({ folder_template: '{YYYY}/{make|default:No/Make}' }), ctx, 'ARW')).toBe('/import/2026/NoMake/DSC04512.ARW');
});

test('resolvePath accepts an extension with a leading dot', () => {
  const l = layout({ raw_subfolder: 'RAW' });
  expect(resolvePath('/import', l, ctx, '.ARW')).toBe('/import/2026/2026-10-23/RAW/DSC04512.ARW');
  expect(resolvePath('/import', l, { ...ctx, filename: 'DSC04512.JPG' }, '.JPG')).toBe('/import/2026/2026-10-23/DSC04512.JPG');
});

test('split_kind inserts Photos or Videos', () => {
  const l = layout({ split_kind: true });
  expect(resolvePath('/import', l, ctx, 'ARW')).toBe('/import/2026/2026-10-23/Photos/DSC04512.ARW');
  expect(resolvePath('/import', l, { ...ctx, kind: 'video', filename: 'a.mp4' }, 'mp4')).toBe('/import/2026/2026-10-23/Videos/a.mp4');
});

test('split_kind puts an audio file under Audio', () => {
  const l = layout({ split_kind: true });
  expect(resolvePath('/import', l, { ...ctx, kind: 'audio', filename: 'ZOOM0001.WAV' }, 'WAV')).toBe('/import/2026/2026-10-23/Audio/ZOOM0001.WAV');
});

test('raw_subfolder places RAW files in a subfolder only', () => {
  const l = layout({ raw_subfolder: 'RAW' });
  expect(resolvePath('/import', l, ctx, 'ARW')).toBe('/import/2026/2026-10-23/RAW/DSC04512.ARW');
  expect(resolvePath('/import', l, { ...ctx, filename: 'DSC04512.JPG' }, 'JPG')).toBe('/import/2026/2026-10-23/DSC04512.JPG');
});

test.each(['GPR', 'IIQ', '3FR', 'FFF', 'PEF', 'NRW', 'SRW', 'RWL', 'X3F'])('raw_subfolder places a .%s file in the RAW subfolder', (ext) => {
  const l = layout({ raw_subfolder: 'RAW' });
  expect(resolvePath('/import', l, { ...ctx, filename: `P0001.${ext}` }, ext)).toBe(`/import/2026/2026-10-23/RAW/P0001.${ext}`);
});

test('raw_subfolder leaves HIF and MPO, which are not RAW, in the date folder', () => {
  const l = layout({ raw_subfolder: 'RAW' });
  expect(resolvePath('/import', l, { ...ctx, filename: 'P0001.HIF' }, 'HIF')).toBe('/import/2026/2026-10-23/P0001.HIF');
  expect(resolvePath('/import', l, { ...ctx, filename: 'P0001.MPO' }, 'MPO')).toBe('/import/2026/2026-10-23/P0001.MPO');
});

test('lowercase_ext lowercases the extension', () => {
  expect(resolvePath('/import', layout({ lowercase_ext: true }), ctx, 'ARW')).toBe('/import/2026/2026-10-23/DSC04512.arw');
});

test('date_source import uses the import date', () => {
  const l = layout({ date_source: 'import' });
  expect(pickDate(l, ctx)).toBe(ctx.imported);
  expect(resolvePath('/import', l, ctx, 'ARW')).toBe('/import/2026/2026-10-25/DSC04512.ARW');
});

test('file without a usable date lands in the unknown date folder', () => {
  const noexif = SAMPLE_FILES.find((s) => s.filename === 'NOEXIF.JPG')!;
  expect(resolvePath('/import', layout(), noexif, 'JPG')).toBe('/import/Unsorted/NOEXIF.JPG');
});

test('an undated file uses the unknown date folder only when the folder template has a date token', () => {
  const noexif = SAMPLE_FILES.find((s) => s.filename === 'NOEXIF.JPG')!;
  expect(resolvePath('/import', layout({ preset: 'flat', folder_template: LAYOUT_PRESETS.flat.folderTemplate }), noexif, 'JPG')).toBe('/import/NOEXIF.JPG');
  expect(resolvePath('/import', layout({ folder_template: '{camera}' }), { ...noexif, camera: 'X-T4' }, 'JPG')).toBe('/import/X-T4/NOEXIF.JPG');
  expect(resolvePath('/import', layout({ folder_template: '{card}/{camera}' }), noexif, 'JPG')).toBe('/import/Card A/NOEXIF.JPG');
  expect(resolvePath('/import', layout({ folder_template: LAYOUT_PRESETS.year_date.folderTemplate }), noexif, 'JPG')).toBe('/import/Unsorted/NOEXIF.JPG');
  expect(resolvePath('/import', layout({ folder_template: '{card}/{YYYY|lower}' }), noexif, 'JPG')).toBe('/import/Unsorted/NOEXIF.JPG');
});

test('validateLayout', () => {
  expect(validateLayout(layout())).toEqual([]);
  expect(validateLayout(layout({ filename_template: 'photo' }))).toEqual(['Filename template must contain {filename}, {stem} or {seq}']);
  expect(validateLayout(layout({ folder_template: '{nope}' }))).toContain('Unknown token {nope}');
  expect(validateLayout(layout({ filename_template: '{filename|bogus}' }))).toEqual(['Unknown filter "bogus"']);
});

test('validateLayout messages carry no error-code prefix', () => {
  const messages = [
    ...validateLayout(layout({ folder_template: '{camera|slugg}' })),
    ...validateLayout(layout({ filename_template: '{filename|nope}' })),
  ];
  expect(messages).toEqual(['Unknown filter "slugg"', 'Unknown filter "nope"']);
});

test('validateLayout flags malformed tokens and stray braces once each', () => {
  expect(validateLayout(layout({ folder_template: '{camera|lower|slug}' }))).toEqual([
    'Unbalanced or malformed token near "{camera|lower|slug}"',
  ]);
  expect(validateLayout(layout({ folder_template: '{YYYY/{MM}' }))).toEqual(['Unbalanced or malformed token near "{YYYY/"']);
  expect(validateLayout(layout({ filename_template: '{filename}}' }))).toEqual(['Unbalanced or malformed token near "}"']);
  expect(validateLayout(layout({ folder_template: '{{literal}}/{YYYY}' }))).toEqual([]);
});

test('layoutIssues names the template each problem is in; validateLayout lists their messages once each', () => {
  const both = layout({ folder_template: '{nope}/{YYYY', filename_template: '{nope}' });
  expect(layoutIssues(both)).toEqual([
    { key: 'filename_template', message: 'Filename template must contain {filename}, {stem} or {seq}' },
    { key: 'folder_template', message: 'Unbalanced or malformed token near "{YYYY"' },
    { key: 'folder_template', message: 'Unknown token {nope}' },
    { key: 'filename_template', message: 'Unknown token {nope}' },
  ]);
  expect(validateLayout(both)).toEqual([
    'Filename template must contain {filename}, {stem} or {seq}',
    'Unbalanced or malformed token near "{YYYY"',
    'Unknown token {nope}',
  ]);
  expect(layoutIssues(layout({ filename_template: '{stem|bogus}.{ext}' }))).toEqual([
    { key: 'filename_template', message: 'Unknown filter "bogus"' },
  ]);
});

test('refineLayout makes a config schema holding a layout refuse a template with bad syntax, at its key', () => {
  const ConfigSchema = FolderLayoutSchema.extend({ root: z.string() }).superRefine(refineLayout);
  const refused = ConfigSchema.safeParse({ root: '/import', folder_template: '{YYYY}/{camera|bogus}' });
  expect(refused.error?.issues.map(({ path, message }) => ({ path, message }))).toEqual([
    { path: ['folder_template'], message: 'Unknown filter "bogus"' },
  ]);
  expect(ConfigSchema.safeParse({ root: '/import', folder_template: '{YYYY}/{camera|slug}' }).success).toBe(true);
});

test('previewLayout builds paths and a counted tree', () => {
  const { paths, tree } = previewLayout(layout(), SAMPLE_FILES);
  expect(paths).toHaveLength(SAMPLE_FILES.length);
  expect(tree.name).toBe('/');
  const names = tree.children!.map((c) => c.name);
  expect(names).toContain('Unsorted');
  expect(names).toContain('2026');
  expect(tree.children!.find((c) => c.name === '2026')!.count).toBe(4);
  expect(tree.children!.find((c) => c.name === 'Unsorted')!.children![0]).toEqual({ name: 'NOEXIF.JPG' });
});

test('previewLayout under a nested root builds the tree relative to that root', () => {
  const { paths, tree } = previewLayout(layout(), SAMPLE_FILES, '/import/');
  expect(paths[0]).toBe('/import/2026/2026-10-23/DSC04512.ARW');
  expect(tree.name).toBe('/import/');
  expect(tree.children!.map((c) => c.name)).toEqual(['2025', '2026', 'Unsorted']);
});
