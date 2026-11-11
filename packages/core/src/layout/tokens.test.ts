import {
  LayoutError,
  TOKEN_GROUPS,
  cardDirOf,
  cardPathSegments,
  isoWeek,
  listTokens,
  malformedTokens,
  renderTemplate,
  splitTemplate,
  wallClockFromEpoch,
  wallClockFromIso,
  wallClockToIso,
  weekdayOf,
} from './tokens.ts';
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

test.each([
  ['photo', 'photos'],
  ['video', 'videos'],
  ['audio', 'audio'],
] as const)('{kind} of a %s file is %s', (kind, word) => expect(renderTemplate('{kind}', { ...ctx, kind })).toBe(word));

test('unknown token throws', () => expect(() => renderTemplate('{nope}', ctx)).toThrow(LayoutError));
test('date token without taken throws no_date', () =>
  expect(() => renderTemplate('{YYYY}', { ...ctx, taken: undefined })).toThrow(expect.objectContaining({ code: 'no_date' })));
test('extra tokens are looked up', () => expect(renderTemplate('{files_done} files', { ...ctx, extra: { files_done: 340 } })).toBe('340 files'));
test('an extra token wins over the built-in of the same name', () => {
  expect(renderTemplate('{camera}', { ...ctx, extra: { camera: 'Override' } })).toBe('Override');
  expect(renderTemplate('{job} {YYYY}', { ...ctx, taken: undefined, extra: { job: '99', YYYY: 'year' } })).toBe('99 year');
});
test('omitted tokens are treated as unknown', () => {
  const omit = new Set(['seq', 'kind']);
  expect(() => renderTemplate('{seq}', ctx, { omit })).toThrow(expect.objectContaining({ code: 'unknown_token' }));
  expect(renderTemplate('{seq} {kind|upper} {card}', ctx, { lenient: true, omit })).toBe('{seq} {kind|upper} Card A');
  expect(renderTemplate('{seq}', { ...ctx, extra: { seq: '1' } }, { lenient: true, omit })).toBe('{seq}');
});
test('lenient mode keeps unresolvable tokens as written', () =>
  expect(renderTemplate('{nope} {YYYY}', { ...ctx, taken: undefined }, { lenient: true })).toBe('{nope} {YYYY}'));
test('lenient mode keeps unknown filters as written', () =>
  expect(renderTemplate('{camera|slugg}', ctx, { lenient: true })).toBe('{camera|slugg}'));
test('strict mode throws bad_template for unknown filters', () => {
  expect(() => renderTemplate('{camera|slugg}', ctx)).toThrow(LayoutError);
  expect(() => renderTemplate('{camera|slugg}', ctx)).toThrow(expect.objectContaining({ code: 'bad_template' }));
});
test('wall clock is never shifted by process TZ', () => {
  try {
    // A zone 13 hours ahead of UTC, so a render that went through a Date would show another hour and day.
    vi.stubEnv('TZ', 'Pacific/Auckland');
    expect(renderTemplate('{DD} {HH}', { ...ctx, taken: { ...ctx.taken!, hour: 23, minute: 30 } })).toBe('23 23');
  } finally {
    vi.unstubAllEnvs();
  }
});
test('wallClockFromEpoch honours the given zone', () =>
  expect(wallClockFromEpoch(Date.UTC(2026, 9, 23, 23, 30), 'Europe/London')).toEqual({ year: 2026, month: 10, day: 24, hour: 0, minute: 30, second: 0 }));
test('wallClockFromEpoch reads midnight as hour 0 of the new day, never 24 of the old one', () =>
  expect(wallClockFromEpoch(Date.UTC(2026, 9, 23, 23, 0), 'Europe/London')).toEqual({ year: 2026, month: 10, day: 24, hour: 0, minute: 0, second: 0 }));
test('wallClockFromEpoch without a zone reads the process zone, TZ included', () => {
  try {
    vi.stubEnv('TZ', 'America/New_York');
    expect(wallClockFromEpoch(Date.UTC(2026, 9, 23, 3, 30))).toEqual({ year: 2026, month: 10, day: 22, hour: 23, minute: 30, second: 0 });
    vi.stubEnv('TZ', 'Pacific/Auckland');
    expect(wallClockFromEpoch(Date.UTC(2026, 9, 23, 3, 30))).toEqual({ year: 2026, month: 10, day: 23, hour: 16, minute: 30, second: 0 });
  } finally {
    vi.unstubAllEnvs();
  }
});
test('wallClockToIso, weekdayOf, isoWeek and listTokens', () => {
  expect(wallClockToIso({ ...same, hour: 4 })).toBe('2026-10-23T04:30:12');
  expect(weekdayOf(same)).toBe(5);
  expect(isoWeek({ year: 2021, month: 1, day: 3, hour: 0, minute: 0, second: 0 })).toBe(53);
  expect(listTokens('{YYYY}/{camera|slug}/{YYYY}{{x}}')).toEqual(['YYYY', 'camera', 'YYYY']);
});

describe('malformed tokens', () => {
  it('strict render throws bad_template for a {...} run that is not a token', () => {
    for (const t of ['{camera|lower|slug}', '{}', '{ YYYY }', '{camera|Lower}']) {
      expect(() => renderTemplate(t, ctx)).toThrow(expect.objectContaining({ code: 'bad_template' }));
    }
    expect(() => renderTemplate('{camera|lower|slug}', ctx)).toThrow('Unbalanced or malformed token near "{camera|lower|slug}"');
  });
  it('lenient render keeps a malformed run as written; escapes are unchanged', () => {
    expect(renderTemplate('{camera|lower|slug} {camera}', ctx, { lenient: true })).toBe('{camera|lower|slug} X-T4');
    expect(renderTemplate('{{camera}} {{{camera}}}', ctx)).toBe('{camera} {X-T4}');
  });
  it('a filter argument may contain "/" and "|"', () => {
    expect(renderTemplate('{make|default:a/b|c}', ctx)).toBe('a/b|c');
  });
  it('listTokens skips malformed runs', () => {
    expect(listTokens('{camera|lower|slug}/{YYYY}')).toEqual(['YYYY']);
  });
  it('malformedTokens reports malformed runs and stray braces', () => {
    expect(malformedTokens('{YYYY}/{MM}-{{x}}')).toEqual([]);
    expect(malformedTokens('{camera|lower|slug}/{YYYY}')).toEqual(['{camera|lower|slug}']);
    expect(malformedTokens('{YYYY/{MM}')).toEqual(['{YYYY/']);
    expect(malformedTokens('{MM}abc}')).toEqual(['abc}']);
  });
  it('splitTemplate splits on "/" only outside tokens', () => {
    expect(splitTemplate('{YYYY}/{make|default:a/b}/x')).toEqual(['{YYYY}', '{make|default:a/b}', 'x']);
    expect(splitTemplate('')).toEqual(['']);
    expect(splitTemplate('{{/}}')).toEqual(['{{', '}}']);
  });
});

test('LayoutError keeps the code out of the message', () => {
  const e = new LayoutError('no_date', 'Token {YYYY} needs a capture date');
  expect(e.message).toBe('Token {YYYY} needs a capture date');
  expect(e.code).toBe('no_date');
  expect(() => renderTemplate('{nope}', ctx)).toThrow(new LayoutError('unknown_token', 'Unknown token {nope}'));
});

describe('wallClockFromIso', () => {
  it('round-trips wallClockToIso', () => {
    expect(wallClockFromIso(wallClockToIso(same))).toEqual(same);
    const midnight = { year: 1999, month: 12, day: 31, hour: 0, minute: 0, second: 0 };
    expect(wallClockFromIso(wallClockToIso(midnight))).toEqual(midnight);
  });
  it('ignores fractional seconds, Z and offsets', () => {
    expect(wallClockFromIso('2026-10-23T14:30:12Z')).toEqual(same);
    expect(wallClockFromIso('2026-10-23T14:30:12.123Z')).toEqual(same);
    expect(wallClockFromIso('2026-10-23T14:30:12+02:00')).toEqual(same);
    expect(wallClockFromIso('2026-10-23T14:30:12-0530')).toEqual(same);
  });
  it('reads a date-only string as midnight', () => {
    expect(wallClockFromIso('2026-10-23')).toEqual({ year: 2026, month: 10, day: 23, hour: 0, minute: 0, second: 0 });
  });
  it('returns undefined for anything else', () => {
    for (const s of ['', 'garbage', '2026-10-23T14:30', '2026-13-01', '2026-02-30', '2026-10-23T24:00:00', '2026-10-23T12:60:00', '2026-10-23 14:30:12']) {
      expect(wallClockFromIso(s)).toBeUndefined();
    }
  });
});

describe('{card_path}', () => {
  it('is the file’s folder on the card, "/"-joined, and empty at the card’s root or when unknown', () => {
    expect(renderTemplate('{card_path}', { ...ctx, cardPath: 'DCIM/100MSDCF' })).toBe('DCIM/100MSDCF');
    expect(renderTemplate('[{card_path}]', { ...ctx, cardPath: '' })).toBe('[]');
    expect(renderTemplate('[{card_path}]', ctx)).toBe('[]');
    expect(renderTemplate('{card_path|default:root}', ctx)).toBe('root');
  });

  it('is a file token, so a notification (which has no file) leaves it written', () => {
    expect(TOKEN_GROUPS.file).toContain('card_path');
    expect(listTokens('{card}/{card_path}')).toEqual(['card', 'card_path']);
  });

  it('never renders a ".." or an absolute or Windows-style path as written', () => {
    expect(renderTemplate('{card_path}', { ...ctx, cardPath: '../../etc' })).toBe('_/_/etc');
    expect(renderTemplate('{card_path}', { ...ctx, cardPath: '/etc//./passwd' })).toBe('etc/passwd');
    expect(renderTemplate('{card_path}', { ...ctx, cardPath: 'a\\b' })).toBe('a/b');
  });

  it('applies a filter to each folder of the path, so slug keeps them apart and default tests the whole path (R528)', () => {
    const at = { ...ctx, cardPath: 'DCIM/100 Mix/Sub Dir' };
    expect(renderTemplate('{card_path|slug}', at)).toBe('dcim/100-mix/sub-dir');
    expect(renderTemplate('{card_path|lower}', at)).toBe('dcim/100 mix/sub dir');
    expect(renderTemplate('{card_path|upper}', at)).toBe('DCIM/100 MIX/SUB DIR');
    expect(renderTemplate('{card_path|default:root}', at)).toBe('DCIM/100 Mix/Sub Dir');
    expect(renderTemplate('[{card_path|slug}]', ctx)).toBe('[]');
    expect(renderTemplate('{card_path|nope}', { ...ctx, cardPath: 'A/B' }, { lenient: true })).toBe('{card_path|nope}');
  });

  it('cardDirOf is the folder of a relpath, empty at the root', () => {
    expect(cardDirOf('PRIVATE/M4ROOT/CLIP/C0001.MP4')).toBe('PRIVATE/M4ROOT/CLIP');
    expect(cardDirOf('LASTCLIP.TXT')).toBe('');
    expect(cardPathSegments('/a//b/./c')).toEqual(['a', 'b', 'c']);
  });
});
