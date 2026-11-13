import { z } from 'zod';
import {
  LAYOUT_PRESETS,
  FolderLayoutSchema,
  SAMPLE_FILES,
  layoutIssues,
  previewLayout,
  refineLayout,
  resolvePath,
  cardPathFolders,
  cardRootFor,
  resolveSupportPath,
  sanitizeSegment,
  validateLayout,
  windowsCannotHold,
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

test('resolvePath requires an absolute root', () => {
  for (const root of ['', 'relative', 'import/photos', 'C:import', 'C:', 'C', '\\import', '\\\\nas', '\\\\nas\\', '\\\\', '\\\\?\\C:\\x', '\\\\.\\pipe\\x', 'D:photos\\x']) {
    expect(() => resolvePath(root, layout(), ctx, 'ARW'), root).toThrow(
      expect.objectContaining({ name: 'LayoutError', code: 'bad_root', message: 'Root must be an absolute path' }),
    );
  }
});

describe('roots in a drive-letter or UNC notation (Task 183)', () => {
  const flat = layout({ folder_template: '' });
  const at = (root: string): string => resolvePath(root, flat, ctx, 'ARW');
  const year = (root: string): string => resolvePath(root, layout(), ctx, 'ARW');

  test.each([
    ['D:\\Photos', 'D:\\Photos\\DSC04512.ARW'],
    ['D:\\Photos\\', 'D:\\Photos\\DSC04512.ARW'],
    ['d:\\Photos\\\\2026\\', 'd:\\Photos\\2026\\DSC04512.ARW'],
    ['D:/Photos', 'D:/Photos/DSC04512.ARW'],
    ['d:/Photos/', 'd:/Photos/DSC04512.ARW'],
    ['D:\\Photos\\.\\old\\..\\new', 'D:\\Photos\\new\\DSC04512.ARW'],
    ['D:\\Photos/2026', 'D:\\Photos\\2026\\DSC04512.ARW'],
    ['D:\\', 'D:\\DSC04512.ARW'],
    ['D:/', 'D:/DSC04512.ARW'],
    ['D:\\..\\..', 'D:\\DSC04512.ARW'],
    ['\\\\nas\\share\\photos', '\\\\nas\\share\\photos\\DSC04512.ARW'],
    ['\\\\nas\\share\\photos\\', '\\\\nas\\share\\photos\\DSC04512.ARW'],
    ['\\\\nas\\share', '\\\\nas\\share\\DSC04512.ARW'],
    ['\\\\nas\\share\\', '\\\\nas\\share\\DSC04512.ARW'],
    ['\\\\nas\\share\\a\\..\\..\\..\\b', '\\\\nas\\share\\b\\DSC04512.ARW'],
    ['\\\\nas\\\\share\\photos', '\\\\nas\\share\\photos\\DSC04512.ARW'],
    ['\\\\nas/share/photos', '\\\\nas\\share\\photos\\DSC04512.ARW'],
  ])('%s resolves a file to %s', (root, expected) => {
    expect(at(root)).toBe(expected);
  });

  test('the layout folders are joined with the root’s own separator', () => {
    expect(year('D:\\Photos')).toBe('D:\\Photos\\2026\\2026-10-23\\DSC04512.ARW');
    expect(year('d:/Photos/')).toBe('d:/Photos/2026/2026-10-23/DSC04512.ARW');
    expect(year('\\\\nas\\share\\photos')).toBe('\\\\nas\\share\\photos\\2026\\2026-10-23\\DSC04512.ARW');
    expect(year('/import/')).toBe('/import/2026/2026-10-23/DSC04512.ARW');
  });

  test('a support file and a card root join the same way', () => {
    const mirror = layout({ preset: 'card_mirror', folder_template: '{card}/{card_path}' });
    const on = { ...ctx, cardPath: 'DCIM/100' };
    expect(cardRootFor('D:\\Photos', mirror, on)).toBe('D:\\Photos\\Card A');
    expect(cardRootFor('\\\\nas\\share', mirror, on)).toBe('\\\\nas\\share\\Card A');
    expect(resolveSupportPath('d:/Photos', mirror, { ...on, filename: 'LASTCLIP.TXT' })).toBe('d:/Photos/Card A/DCIM/100/LASTCLIP.TXT');
    expect(cardRootFor('D:\\', layout(), ctx)).toBe('D:\\');
    expect(cardRootFor('\\\\nas\\share\\', layout(), ctx)).toBe('\\\\nas\\share');
  });

  test('previewLayout answers paths and a tree under a drive or share root', () => {
    for (const [root, first] of [
      ['D:\\Photos', 'D:\\Photos\\2026\\2026-10-23\\DSC04512.ARW'],
      ['D:\\', 'D:\\2026\\2026-10-23\\DSC04512.ARW'],
      ['\\\\nas\\share\\photos', '\\\\nas\\share\\photos\\2026\\2026-10-23\\DSC04512.ARW'],
      ['\\\\nas\\share', '\\\\nas\\share\\2026\\2026-10-23\\DSC04512.ARW'],
      ['d:/Photos/', 'd:/Photos/2026/2026-10-23/DSC04512.ARW'],
    ] as const) {
      const { paths, tree } = previewLayout(layout(), [ctx], root);
      expect(paths, root).toEqual([first]);
      expect(tree.children, root).toEqual([{ name: '2026', count: 1, children: [{ name: '2026-10-23', count: 1, children: [{ name: 'DSC04512.ARW' }] }] }]);
    }
  });

  test('a rendered value cannot take a path out of a drive or share root', () => {
    const hostile = { ...ctx, camera: '..\\..\\x' };
    const out = resolvePath('\\\\nas\\share', layout({ folder_template: '{camera}' }), hostile, 'ARW');
    expect(out.startsWith('\\\\nas\\share\\')).toBe(true);
    expect(out).toBe('\\\\nas\\share\\....x\\DSC04512.ARW');
  });
});

describe('Windows reserved names (Task 183, design §5.3)', () => {
  test.each([
    'CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$',
    'COM0', 'COM1', 'COM5', 'COM9', 'LPT0', 'LPT1', 'LPT9',
    'COM¹', 'COM²', 'COM³', 'LPT¹', 'LPT²', 'LPT³',
  ])('%s gets an underscore in front, in any case, alone or with extensions', (name) => {
    for (const form of [name, name.toLowerCase(), name[0] + name.slice(1).toLowerCase()]) {
      expect(sanitizeSegment(form)).toBe(`_${form}`);
      expect(sanitizeSegment(`${form}.jpg`)).toBe(`_${form}.jpg`);
      expect(sanitizeSegment(`${form}.tar.gz`)).toBe(`_${form}.tar.gz`);
    }
  });

  test('the examples of the design', () => {
    expect(sanitizeSegment('nul.tar.gz')).toBe('_nul.tar.gz');
    expect(sanitizeSegment('NUL.tar.gz')).toBe('_NUL.tar.gz');
    expect(sanitizeSegment('AUX.JPG')).toBe('_AUX.JPG');
    expect(sanitizeSegment('Con')).toBe('_Con');
  });

  test('a name that only looks like a reserved one is left alone', () => {
    for (const name of ['CONSOLE', 'CON1', 'COM', 'COM10', 'COMA', 'LPT', 'LPT10', 'AUXILIARY', 'PRNT', 'NULL', 'XCON', 'CON-1', 'COM1x', 'COM⁴', '_CON', '.CON', 'a.CON', 'a.nul.jpg', 'IMG_CON.jpg', 'CONIN', 'CONOUT', 'CONIN$x']) {
      expect(sanitizeSegment(name), name).toBe(name);
    }
  });

  test('the check runs after the existing rules: a name that becomes reserved is prefixed', () => {
    expect(sanitizeSegment('CON.')).toBe('_CON');
    expect(sanitizeSegment('CON. . ')).toBe('_CON');
    expect(sanitizeSegment('  nul  ')).toBe('_nul');
    expect(sanitizeSegment('C:ON')).toBe('_CON');
    expect(sanitizeSegment('AU<X>.jpg')).toBe('_AUX.jpg');
    expect(sanitizeSegment('\u0001PRN')).toBe('_PRN');
    expect(sanitizeSegment('CON .txt')).toBe('_CON .txt');
    expect(sanitizeSegment('IMG. ')).toBe('IMG');
  });

  test('the prefix keeps a segment inside 240 UTF-8 bytes', () => {
    const long = sanitizeSegment(`nul.${'x'.repeat(300)}`);
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(240);
    expect(long.startsWith('_nul.xxx')).toBe(true);
    expect(sanitizeSegment(`aux.${'x'.repeat(235)}`)).toBe(`_aux.${'x'.repeat(235)}`);
  });

  test('every rendered segment is checked: file name, card, camera, raw subfolder, unknown-date folder', () => {
    expect(resolvePath('/import', layout({ folder_template: '{camera}/{card}' }), { ...ctx, camera: 'Com1', card: 'LPT³' }, 'ARW')).toBe('/import/_Com1/_LPT³/DSC04512.ARW');
    expect(resolvePath('/import', layout({ folder_template: '', filename_template: '{filename}' }), { ...ctx, filename: 'AUX.JPG' }, 'JPG')).toBe('/import/_AUX.JPG');
    expect(resolvePath('/import', layout({ folder_template: '', raw_subfolder: 'nul' }), ctx, 'ARW')).toBe('/import/_nul/DSC04512.ARW');
    expect(resolvePath('/import', layout({ unknown_date_folder: 'CON' }), { ...ctx, taken: undefined, mtime: { ...taken, year: 1980 } }, 'ARW')).toBe('/import/_CON/DSC04512.ARW');
    expect(resolvePath('/import', layout({ folder_template: '{card_path}' }), { ...ctx, cardPath: 'DCIM/AUX' }, 'ARW')).toBe('/import/DCIM/_AUX/DSC04512.ARW');
    expect(cardPathFolders('PRN/100MSDCF')).toEqual(['_PRN', '100MSDCF']);
  });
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

test('date_source mtime uses the mtime even when the file has a capture time', () => {
  const l = layout({ date_source: 'mtime' });
  const mtime = { ...taken, year: 2019, month: 3, day: 4 };
  expect(pickDate(l, { ...ctx, mtime })).toBe(mtime);
  expect(resolvePath('/import', l, { ...ctx, mtime }, 'ARW')).toBe('/import/2019/2019-03-04/DSC04512.ARW');
});

test('date_source capture falls back to the mtime from 1990 on, and files an earlier mtime under the unknown date folder', () => {
  const l = layout();
  const undated = (year: number): TokenContext => ({ ...ctx, taken: undefined, mtime: { ...taken, year, month: 1, day: 1 } });
  expect(pickDate(l, undated(1990))).toMatchObject({ year: 1990 });
  expect(resolvePath('/import', l, undated(1990), 'ARW')).toBe('/import/1990/1990-01-01/DSC04512.ARW');
  expect(pickDate(l, undated(1989))).toBeUndefined();
  expect(resolvePath('/import', l, undated(1989), 'ARW')).toBe('/import/Unsorted/DSC04512.ARW');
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

test('previewLayout keeps a file named like a folder apart from it, and lists identical file names once each (preview only)', () => {
  const { paths, tree } = previewLayout(layout({ folder_template: '{YYYY}', filename_template: '{YYYY}' }), [ctx, ctx]);
  expect(paths).toEqual(['/2026/2026', '/2026/2026']);
  expect(tree.children).toEqual([{ name: '2026', count: 2, children: [{ name: '2026' }, { name: '2026' }] }]);
});

test('previewLayout under a nested root builds the tree relative to that root', () => {
  const { paths, tree } = previewLayout(layout(), SAMPLE_FILES, '/import/');
  expect(paths[0]).toBe('/import/2026/2026-10-23/DSC04512.ARW');
  expect(tree.name).toBe('/import/');
  expect(tree.children!.map((c) => c.name)).toEqual(['2025', '2026', 'Unsorted']);
});

describe('card_mirror', () => {
  const mirror = (over: Partial<FolderLayout> = {}): FolderLayout =>
    layout({ preset: 'card_mirror', folder_template: LAYOUT_PRESETS.card_mirror.folderTemplate, ...over });
  const onCard = (relpath: string): TokenContext => ({
    ...ctx,
    filename: relpath.slice(relpath.lastIndexOf('/') + 1),
    cardPath: relpath.includes('/') ? relpath.slice(0, relpath.lastIndexOf('/')) : '',
  });

  it('keeps the card under the import date and its tree beneath, the file under its own name', () => {
    expect(LAYOUT_PRESETS.card_mirror).toEqual({ name: 'Card mirror', folderTemplate: '{import_date} {card}/{card_path}' });
    expect(resolvePath('/import', mirror(), onCard('PRIVATE/M4ROOT/CLIP/C0001.MP4'), 'MP4')).toBe(
      '/import/2026-10-25 Card A/PRIVATE/M4ROOT/CLIP/C0001.MP4',
    );
  });

  it('caps a long folder name on the card like any segment (240 UTF-8 bytes) and keeps the path under the root', () => {
    const long = 'x'.repeat(300);
    const wide = '写'.repeat(100);
    const out = resolvePath('/import', mirror(), { ...ctx, cardPath: `DCIM/${long}/${wide}/b` }, 'ARW');
    const segments = out.split('/');
    expect(segments.slice(0, 4)).toEqual(['', 'import', '2026-10-25 Card A', 'DCIM']);
    expect([segments[4], Buffer.byteLength(segments[5]!), segments[5]!.isWellFormed(), segments.slice(6)]).toEqual(['x'.repeat(240), 240, true, ['b', 'DSC04512.ARW']]);
  });

  it('puts a file at the card root straight under the card folder', () => {
    expect(resolvePath('/import', mirror(), onCard('LASTCLIP.TXT'), 'TXT')).toBe('/import/2026-10-25 Card A/LASTCLIP.TXT');
  });

  it('keeps odd folder names as folders, each made safe like any other token', () => {
    const odd = onCard('CONTENTS/My Clips: A*/<x>/CLIP.XML');
    expect(resolvePath('/import', mirror(), odd, 'XML')).toBe('/import/2026-10-25 Card A/CONTENTS/My Clips A/x/CLIP.XML');
  });

  it('can never leave the root: ".." and absolute or Windows-style segments are neutralised', () => {
    for (const cardPath of ['../../etc', '/etc/passwd', '..\\..\\etc', 'DCIM/../../..', 'a/./b//c', 'C:\\Windows\\..']) {
      const out = resolvePath('/import', mirror(), { ...ctx, cardPath }, 'ARW');
      expect(out.startsWith('/import/2026-10-25 Card A/')).toBe(true);
      expect(out.split('/')).not.toContain('..');
    }
    expect(resolvePath('/import', mirror(), { ...ctx, cardPath: '../../etc' }, 'ARW')).toBe('/import/2026-10-25 Card A/_/_/etc/DSC04512.ARW');
    expect(resolvePath('/import', mirror(), { ...ctx, cardPath: '/etc/passwd' }, 'ARW')).toBe('/import/2026-10-25 Card A/etc/passwd/DSC04512.ARW');
  });

  it('ignores split_kind and raw_subfolder: the tree is copied whole', () => {
    const l = mirror({ split_kind: true, raw_subfolder: 'RAW' });
    expect(resolvePath('/import', l, onCard('DCIM/100MSDCF/DSC1.ARW'), 'ARW')).toBe('/import/2026-10-25 Card A/DCIM/100MSDCF/DSC1.ARW');
    // Another preset with the same options still splits.
    expect(resolvePath('/import', layout({ split_kind: true }), ctx, 'ARW')).toBe('/import/2026/2026-10-23/Photos/DSC04512.ARW');
  });

  it('is the job-level import date, so a later import of the same card lands in a new folder', () => {
    const later = { ...onCard('DCIM/A.JPG'), imported: { ...ctx.imported, day: 26 } };
    expect(resolvePath('/import', mirror(), later, 'JPG')).toBe('/import/2026-10-26 Card A/DCIM/A.JPG');
  });

  it('a file with no capture date is not sent to the unknown date folder: the template has no date token', () => {
    const undated = { ...onCard('DCIM/A.JPG'), taken: undefined, mtime: { ...ctx.mtime, year: 1970 } };
    expect(resolvePath('/import', mirror(), undated, 'JPG')).toBe('/import/2026-10-25 Card A/DCIM/A.JPG');
  });

  it('validates, and the preview shows the sample files in their folders on the card', () => {
    expect(validateLayout(mirror())).toEqual([]);
    const { paths } = previewLayout(mirror(), SAMPLE_FILES, '/import');
    expect(paths[0]).toBe('/import/2026-10-25 Card A/DCIM/100MSDCF/DSC04512.ARW');
    expect(paths[3]).toBe('/import/2026-10-25 Card A/DCIM/100DJI/DJI_0007.MP4');
  });
});

describe('{card_path} in another template', () => {
  it('is one folder level per folder of the card path, and nothing at the root', () => {
    const l = layout({ folder_template: '{YYYY}/{card_path}' });
    expect(resolvePath('/import', l, { ...ctx, cardPath: 'DCIM/100A' }, 'ARW')).toBe('/import/2026/DCIM/100A/DSC04512.ARW');
    expect(resolvePath('/import', l, { ...ctx, cardPath: '' }, 'ARW')).toBe('/import/2026/DSC04512.ARW');
    expect(resolvePath('/import', l, ctx, 'ARW')).toBe('/import/2026/DSC04512.ARW');
  });

  it('takes a filter on the whole path and text around it', () => {
    const l = layout({ folder_template: 'in-{card_path|lower}' });
    expect(resolvePath('/import', l, { ...ctx, cardPath: 'DCIM/100A' }, 'ARW')).toBe('/import/in-dcim/100a/DSC04512.ARW');
  });
});

describe('a filter on {card_path} (R528)', () => {
  it('slugs each folder on its own, so the card’s folders stay separate levels', () => {
    const l = layout({ folder_template: '{card_path|slug}' });
    expect(resolvePath('/import', l, { ...ctx, cardPath: 'DCIM/100 MSDCF/Sub Dir' }, 'ARW')).toBe('/import/dcim/100-msdcf/sub-dir/DSC04512.ARW');
  });

  it('leaves a folder that slugs to nothing out, as an empty level is left out', () => {
    const l = layout({ folder_template: '{card_path|slug}' });
    expect(resolvePath('/import', l, { ...ctx, cardPath: 'DCIM/___/A' }, 'ARW')).toBe('/import/dcim/a/DSC04512.ARW');
  });

  it('applies default to the whole path: the root of the card takes the fallback as one folder', () => {
    const l = layout({ folder_template: '{card_path|default:Root}' });
    expect(resolvePath('/import', l, { ...ctx, cardPath: '' }, 'ARW')).toBe('/import/Root/DSC04512.ARW');
    expect(resolvePath('/import', l, { ...ctx, cardPath: 'DCIM/100A' }, 'ARW')).toBe('/import/DCIM/100A/DSC04512.ARW');
  });
});

describe('cardRootFor', () => {
  const mirror = layout({ preset: 'card_mirror', folder_template: LAYOUT_PRESETS.card_mirror.folderTemplate });

  it('is the folder of the import date and card, with no tree beneath it, for the Card mirror preset', () => {
    expect(cardRootFor('/import', mirror, { ...ctx, cardPath: 'PRIVATE/M4ROOT/CLIP' })).toBe('/import/2026-10-25 Card A');
    expect(cardRootFor('/import/', mirror, ctx)).toBe('/import/2026-10-25 Card A');
  });

  it('is the root for a layout that does not keep the card tree', () => {
    expect(cardRootFor('/import', layout(), ctx)).toBe('/import');
    expect(cardRootFor('/import', layout({ preset: 'import_batch', folder_template: '{import_date} {card}' }), ctx)).toBe('/import');
  });

  it('is the root when a token above {card_path} follows the file: a date, the camera (no one folder for the card)', () => {
    const dated = layout({ folder_template: '{YYYY}/{card_path}' });
    expect(cardRootFor('/import', dated, { ...ctx, cardPath: 'DCIM/100A' })).toBe('/import');
    expect(cardRootFor('/import', layout({ folder_template: '{import_date} {camera}/{card_path}' }), ctx)).toBe('/import');
    // The same file with no usable date goes to the unknown date folder: still the root, not a folder of its own.
    expect(cardRootFor('/import', dated, { ...ctx, taken: undefined, mtime: { ...ctx.mtime, year: 1970 } })).toBe('/import');
  });

  it('is the folder of the tokens that are the same for every file of the card: card, label, job, import time', () => {
    const constant = layout({ folder_template: '{import_YYYY}/{label|default:x} {card}-{job}/{card_path}' });
    expect(cardRootFor('/import', constant, { ...ctx, cardPath: 'DCIM' })).toBe('/import/2026/x Card A-42');
  });

  it('is the root when the card path is the whole template', () => {
    expect(cardRootFor('/import', layout({ folder_template: '{card_path}' }), { ...ctx, cardPath: 'DCIM' })).toBe('/import');
  });

  it('is where resolvePath puts every file of the card', () => {
    const root = cardRootFor('/import', mirror, ctx);
    for (const cardPath of ['', 'DCIM/100A', 'a/b/c']) {
      expect(resolvePath('/import', mirror, { ...ctx, cardPath }, 'ARW').startsWith(`${root}/`)).toBe(true);
    }
  });
});

describe('resolveSupportPath', () => {
  const support = (relpath: string, over: Partial<TokenContext> = {}): TokenContext => ({
    ...ctx,
    taken: undefined,
    filename: relpath.slice(relpath.lastIndexOf('/') + 1),
    cardPath: relpath.includes('/') ? relpath.slice(0, relpath.lastIndexOf('/')) : '',
    ...over,
  });
  const mirror = layout({ preset: 'card_mirror', folder_template: LAYOUT_PRESETS.card_mirror.folderTemplate });

  it('is where the mirror puts any file of the card', () => {
    expect(resolveSupportPath('/import', mirror, support('XDROOT/MEDIAPRO.XML'))).toBe('/import/2026-10-25 Card A/XDROOT/MEDIAPRO.XML');
  });

  it('goes to the unknown date folder without its card folders when the template holds a date and {card_path} (as media does)', () => {
    const odd = support('XDROOT/DISCMETA.XML', { mtime: { ...ctx.mtime, year: 1970 } });
    expect(resolveSupportPath('/import', layout({ folder_template: '{YYYY}/{card_path}' }), odd)).toBe('/import/Unsorted/DISCMETA.XML');
  });

  it('has no place for a support file under a layout without {card_path}: it throws (owner decision 2, 2026-11-08)', () => {
    expect(() => resolveSupportPath('/import', layout(), support('CONTENTS/LASTCLIP.TXT'))).toThrow('only by a layout that holds {card_path}');
  });

  it('lets a template with {card_path} decide alone', () => {
    const l = layout({ folder_template: '{card}/{card_path}' });
    expect(resolveSupportPath('/import', l, support('XDROOT/DISCMETA.XML'))).toBe('/import/Card A/XDROOT/DISCMETA.XML');
  });

  it('can never leave the root', () => {
    expect(resolveSupportPath('/import', mirror, support('x', { cardPath: '../../etc', filename: '..' }))).toBe('/import/2026-10-25 Card A/_/_/etc/_');
  });
});

describe('windowsCannotHold (Task 202): the names a caller refuses rather than rewrites', () => {
  it.each(['', 'a:b.jpg', 'C:x', 'a/b', 'a<b', 'a>b', 'a"b', 'a|b', 'a?b', 'a*b', 'a' + String.fromCodePoint(7) + 'b', 'a' + String.fromCodePoint(0x7f) + 'b', 'x.', 'x ', '..', '.', '.. ', ' ..', ' . ', 'NUL', 'nul.txt', 'CON.jpg', 'Com1', 'LPT9.dat', 'conin$', 'COM' + String.fromCodePoint(0xb9)])(
    'cannot hold %j',
    (name) => {
      expect(windowsCannotHold(name)).toBe(true);
    },
  );

  it.each(['DSC_0001.JPG', '100CANON', 'store_00010001', 'a b.jpg', 'console.txt', 'COM10.txt', 'x.y', '.hidden', 'IMG 1 (2).JPG'])('holds %j', (name) => {
    expect(windowsCannotHold(name)).toBe(false);
  });
});
