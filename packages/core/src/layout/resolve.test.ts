import { LAYOUT_PRESETS, FolderLayoutSchema, SAMPLE_FILES, previewLayout, resolvePath, sanitizeSegment, validateLayout, pickDate } from './index.ts';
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

test('sanitizeSegment strips separators and control chars, caps at 200', () => {
  expect(sanitizeSegment('a/b\\c:d\u0000e\u001ff\u007fg')).toBe('abcdefg');
  expect(sanitizeSegment('x'.repeat(250))).toHaveLength(200);
  expect(sanitizeSegment('')).toBe('_');
  expect(sanitizeSegment('..')).toBe('_');
  expect(sanitizeSegment(' . ')).toBe('_');
});

test('250-char camera name is cut to 200', () => {
  const out = resolvePath('/import', layout({ folder_template: '{camera}' }), { ...ctx, camera: 'c'.repeat(250) }, 'ARW');
  expect(out).toBe(`/import/${'c'.repeat(200)}/DSC04512.ARW`);
});

test('split_kind inserts Photos or Videos', () => {
  const l = layout({ split_kind: true });
  expect(resolvePath('/import', l, ctx, 'ARW')).toBe('/import/2026/2026-10-23/Photos/DSC04512.ARW');
  expect(resolvePath('/import', l, { ...ctx, kind: 'video', filename: 'a.mp4' }, 'mp4')).toBe('/import/2026/2026-10-23/Videos/a.mp4');
});

test('raw_subfolder places RAW files in a subfolder only', () => {
  const l = layout({ raw_subfolder: 'RAW' });
  expect(resolvePath('/import', l, ctx, 'ARW')).toBe('/import/2026/2026-10-23/RAW/DSC04512.ARW');
  expect(resolvePath('/import', l, { ...ctx, filename: 'DSC04512.JPG' }, 'JPG')).toBe('/import/2026/2026-10-23/DSC04512.JPG');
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

test('validateLayout', () => {
  expect(validateLayout(layout())).toEqual([]);
  expect(validateLayout(layout({ filename_template: 'photo' }))).toEqual(['Filename template must contain {filename}, {stem} or {seq}']);
  expect(validateLayout(layout({ folder_template: '{nope}' }))).toContain('Unknown token {nope}');
  expect(validateLayout(layout({ filename_template: '{filename|bogus}' })).length).toBeGreaterThan(0);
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
