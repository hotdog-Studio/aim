import { LayoutError, listTokens, renderTemplate, wallClockFromEpoch, wallClockToIso, weekdayOf, isoWeek } from './tokens.ts';
import type { TokenContext } from './tokens.ts';

const same = { year: 2026, month: 10, day: 23, hour: 14, minute: 30, second: 12 };
const ctx: TokenContext = {
  taken: same,
  mtime: same,
  imported: { year: 2026, month: 10, day: 25, hour: 9, minute: 0, second: 0 },
  camera: 'X-T4',
  card: 'Card A',
  job: 42,
  filename: 'DSC04512.ARW',
  kind: 'photo',
  seq: 7,
};

test.each([
  ['{YYYY}/{MM} {MMMM}', '2026/10 October'],
  ['{MM}-{YY}', '10-26'],
  ['{ddd} {dddd}', 'Fri Friday'],
  ['{quarter} {week}', 'Q4 43'],
  ['{date}', '2026-10-23'],
  ['{YYYY}{MM}{DD}_{HH}{mm}{ss}_{stem}.{ext}', '20261023_143012_DSC04512.ARW'],
  ['{EXT}', 'ARW'],
  ['{camera|slug}', 'x-t4'],
  ['{make|default:Unknown}', 'Unknown'],
  ['{seq}', '0007'],
  ['{{x}}', '{x}'],
  ['{import_date} {card}', '2026-10-25 Card A'],
  ['{kind}', 'photos'],
])('renders %s', (t, out) => expect(renderTemplate(t, ctx)).toBe(out));

test('unknown token throws', () => expect(() => renderTemplate('{nope}', ctx)).toThrow(LayoutError));
test('date token without taken throws no_date', () => expect(() => renderTemplate('{YYYY}', { ...ctx, taken: undefined })).toThrow(/no_date/));
test('extra tokens are looked up', () => expect(renderTemplate('{files_done} files', { ...ctx, extra: { files_done: 340 } })).toBe('340 files'));
test('lenient mode keeps unresolvable tokens as written', () =>
  expect(renderTemplate('{nope} {YYYY}', { ...ctx, taken: undefined }, { lenient: true })).toBe('{nope} {YYYY}'));
test('lenient mode keeps unknown filters as written', () =>
  expect(renderTemplate('{camera|slugg}', ctx, { lenient: true })).toBe('{camera|slugg}'));
test('strict mode throws bad_template for unknown filters', () => {
  expect(() => renderTemplate('{camera|slugg}', ctx)).toThrow(LayoutError);
  expect(() => renderTemplate('{camera|slugg}', ctx)).toThrow(/bad_template/);
});
test('wall clock is never shifted by process TZ', () => {
  process.env.TZ = 'UTC';
  expect(renderTemplate('{DD} {HH}', { ...ctx, taken: { ...ctx.taken!, hour: 23, minute: 30 } })).toBe('23 23');
});
test('wallClockFromEpoch honours the given zone', () =>
  expect(wallClockFromEpoch(Date.UTC(2026, 9, 23, 23, 30), 'Europe/London')).toEqual({ year: 2026, month: 10, day: 24, hour: 0, minute: 30, second: 0 }));
test('wallClockToIso, weekdayOf, isoWeek and listTokens', () => {
  expect(wallClockToIso({ ...same, hour: 4 })).toBe('2026-10-23T04:30:12');
  expect(weekdayOf(same)).toBe(5);
  expect(isoWeek({ year: 2021, month: 1, day: 3, hour: 0, minute: 0, second: 0 })).toBe(53);
  expect(listTokens('{YYYY}/{camera|slug}/{YYYY}{{x}}')).toEqual(['YYYY', 'camera', 'YYYY']);
});
