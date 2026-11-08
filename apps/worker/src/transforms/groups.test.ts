import { describe, expect, it } from 'vitest';
import type { MediaBracket, MediaFile } from '@aim/core/plugins';
import { resolveGroup } from '@aim/core/plugins';
import type { GroupSettings } from '@aim/core/settings';
import type { Tags } from 'exiftool-vendored';
import { bracketOf } from '../dates.ts';
import { AUTO_SPLIT_S, autoGapS, captureSeconds, formGroups, medianOf, orderFiles } from './groups.ts';

/** A photo captured `at` seconds after 2026-05-01 10:00:00 (wall clock, no zone). */
const shot = (relpath: string, at: number | undefined, patch: Partial<MediaFile> = {}): MediaFile => {
  const file: MediaFile = { path: `/card/${relpath}`, relpath, size: 10, mtime: 0, kind: 'photo', fileRowId: 1, ...patch };
  if (at !== undefined) {
    file.taken = { year: 2026, month: 5, day: 1, hour: 10 + Math.floor(at / 3600), minute: Math.floor(at / 60) % 60, second: at % 60 };
  }
  return file;
};

/** Tags as exiftool-vendored reads them, for `bracketOf`. */
const tags = (t: Record<string, unknown>): Tags => t as unknown as Tags;

const D = 'DCIM/100CANON';
/** `n` frames `every` seconds apart from `start`, named IMG_0001... */
const frames = (n: number, every: number, start = 0, patch: Partial<MediaFile> = {}): MediaFile[] =>
  Array.from({ length: n }, (_, i) => shot(`${D}/IMG_${String(start / every + i + 1).padStart(4, '0')}.JPG`, start + i * every, patch));

/** The relpaths of each group, for short expectations. */
const names = (groups: MediaFile[][]): string[][] => groups.map((g) => g.map((f) => f.relpath.split('/').pop()!));

const resolved = (patch: GroupSettings = {}, groups: true | GroupSettings = true): ReturnType<typeof resolveGroup> => resolveGroup(groups, patch);

describe('captureSeconds and orderFiles', () => {
  it('reads the wall clock as seconds with no time zone involved', () => {
    expect(captureSeconds(shot('a.jpg', 0))).toBe(Date.UTC(2026, 4, 1, 10, 0, 0) / 1000);
    expect(captureSeconds(shot('a.jpg', 61))! - captureSeconds(shot('a.jpg', 0))!).toBe(61);
    expect(captureSeconds(shot('a.jpg', undefined))).toBeUndefined();
  });

  it('orders by capture time, then relpath; a file with no capture time goes last, by relpath', () => {
    const ordered = orderFiles([shot('b.jpg', 5), shot('z.jpg', undefined), shot('a.jpg', 5), shot('c.jpg', 1), shot('y.jpg', undefined)]);
    expect(ordered.map((f) => f.relpath)).toEqual(['c.jpg', 'a.jpg', 'b.jpg', 'y.jpg', 'z.jpg']);
  });

  it('does not change the array it is given', () => {
    const input = [shot('b.jpg', 5), shot('a.jpg', 1)];
    orderFiles(input);
    expect(input.map((f) => f.relpath)).toEqual(['b.jpg', 'a.jpg']);
  });
});

describe('medianOf and autoGapS (R538: 1.5 times the median interval)', () => {
  it('takes the middle of an odd list and the mean of the middle two of an even one', () => {
    expect([medianOf([3, 1, 2]), medianOf([4, 1, 2, 3]), medianOf([7])]).toEqual([2, 2.5, 7]);
    expect(medianOf([])).toBeUndefined();
  });

  it('is 1.5 times the median of the positive intervals between neighbours', () => {
    expect(autoGapS(frames(10, 10).map((f) => captureSeconds(f)))).toBe(15);
  });

  it('keeps one long pause from moving the median', () => {
    const times = [...frames(10, 10), ...frames(10, 10, 5000)].map((f) => captureSeconds(f));
    expect(autoGapS(times)).toBe(15);
  });

  it('ignores zero intervals (several shots in one second) and is 0 when every shot shares a second', () => {
    expect(autoGapS([0, 0, 10, 20, 30])).toBe(15);
    expect(autoGapS([5, 5, 5])).toBe(0);
    expect(autoGapS([5])).toBe(0);
  });
});

describe('formGroups by sequence', () => {
  it('groups consecutive shots whose gap stays within max_gap_s, and splits where it does not', () => {
    const files = [...frames(4, 1), ...frames(3, 1, 100)];
    expect(names(formGroups(files, resolved({ max_gap_s: 2, min_files: 3 })))).toEqual([
      ['IMG_0001.JPG', 'IMG_0002.JPG', 'IMG_0003.JPG', 'IMG_0004.JPG'],
      ['IMG_0101.JPG', 'IMG_0102.JPG', 'IMG_0103.JPG'],
    ]);
  });

  it('counts a gap equal to max_gap_s as inside the group', () => {
    const files = frames(3, 2);
    expect(formGroups(files, resolved({ max_gap_s: 2 }))).toHaveLength(1);
    expect(formGroups(files, resolved({ max_gap_s: 1.9 }))).toHaveLength(0);
  });

  it('gives each group its files ordered by capture time, then relpath, whatever order they arrive in', () => {
    const files = [shot(`${D}/B.JPG`, 2), shot(`${D}/A.JPG`, 0), shot(`${D}/D.JPG`, 2), shot(`${D}/C.JPG`, 1)];
    expect(names(formGroups(files, resolved({ max_gap_s: 2 })))).toEqual([['A.JPG', 'C.JPG', 'B.JPG', 'D.JPG']]);
  });

  it('dissolves a group below min_files: its files are in no group', () => {
    const files = [...frames(2, 1), ...frames(5, 1, 100)];
    expect(names(formGroups(files, resolved({ max_gap_s: 2, min_files: 3 })))).toEqual([
      ['IMG_0101.JPG', 'IMG_0102.JPG', 'IMG_0103.JPG', 'IMG_0104.JPG', 'IMG_0105.JPG'],
    ]);
  });

  it('puts three stray shots minutes apart in no group', () => {
    const files = [shot(`${D}/A.JPG`, 0), shot(`${D}/B.JPG`, 400), shot(`${D}/C.JPG`, 900)];
    expect(formGroups(files, resolved({ max_gap_s: 2 }))).toEqual([]);
  });

  it('forms the groups of an automatic gap from the median interval, when max_gap_s is absent', () => {
    const run = frames(30, 10);
    const later = frames(30, 10, 3000);
    const strays = [shot(`${D}/S1.JPG`, 1500), shot(`${D}/S2.JPG`, 2200)];
    const groups = formGroups([...run, ...strays, ...later], resolveGroup({ min_files: 24 }));
    expect(groups.map((g) => g.length)).toEqual([30, 30]);
  });

  it('lets an automatic gap absorb one slow frame (up to 1.5 times the median) and split on a longer pause', () => {
    const at = (times: number[]): MediaFile[] => times.map((t, i) => shot(`${D}/F${String(i).padStart(3, '0')}.JPG`, t));
    const ten = Array.from({ length: 10 }, (_, i) => i * 10);
    const slow = at([...ten, 104, ...ten.map((t) => t + 114)]);
    expect(formGroups(slow, resolveGroup({ min_files: 3 }))).toHaveLength(1);
    const paused = at([...ten, ...ten.map((t) => t + 130)]);
    expect(formGroups(paused, resolveGroup({ min_files: 3 }))).toHaveLength(2);
  });

  it('finds a 30-frame 2 s sequence on a card of 200 ordinary shots minutes apart: one group of 30, nothing else (R569)', () => {
    const ordinary = Array.from({ length: 200 }, (_, i) => shot(`${D}/O${String(i).padStart(3, '0')}.JPG`, i * 180));
    const sequence = Array.from({ length: 30 }, (_, i) => shot(`${D}/S${String(i).padStart(3, '0')}.JPG`, 9000 + 7 + i * 2));
    const groups = formGroups([...ordinary, ...sequence], resolveGroup({ min_files: 24 }));
    expect(groups).toHaveLength(1);
    expect(groups[0]!.map((f) => f.relpath)).toEqual(sequence.map((f) => f.relpath));
  });

  it('finds the sequence when the ordinary shots are faster than its interval: clusters of five shots 3 s apart, 10 minutes between (R569)', () => {
    const ordinary = Array.from({ length: 40 }, (_, c) => Array.from({ length: 5 }, (_, i) => shot(`${D}/C${c}_${i}.JPG`, c * 600 + i * 3))).flat();
    const sequence = Array.from({ length: 30 }, (_, i) => shot(`${D}/S${String(i).padStart(3, '0')}.JPG`, 100 + i * 10));
    const groups = formGroups([...ordinary, ...sequence], resolveGroup({ min_files: 24 }));
    expect(groups.map((g) => g.length)).toEqual([30]);
    expect(groups[0]![0]!.relpath).toBe(`${D}/S000.JPG`);
  });

  it('never joins shots more than AUTO_SPLIT_S apart with an automatic gap, even at a steady slow pace; a set gap does', () => {
    const slow = Array.from({ length: 30 }, (_, i) => shot(`${D}/L${String(i).padStart(3, '0')}.JPG`, i * (AUTO_SPLIT_S + 5)));
    expect(formGroups(slow, resolveGroup({ min_files: 24 }))).toEqual([]);
    expect(formGroups(slow, resolveGroup({ min_files: 24 }, { max_gap_s: AUTO_SPLIT_S + 10 }))).toHaveLength(1);
  });

  it('cuts a candidate run again at its own 1.5 x median: a 5 s run followed by a 12 s pause is two runs', () => {
    const at = (times: number[], tag: string): MediaFile[] => times.map((t, i) => shot(`${D}/${tag}${String(i).padStart(3, '0')}.JPG`, t));
    const fast = Array.from({ length: 30 }, (_, i) => i * 5);
    const resumed = Array.from({ length: 30 }, (_, i) => 145 + 12 + i * 5);
    expect(formGroups(at([...fast, ...resumed], 'F'), resolveGroup({ min_files: 24 })).map((g) => g.length)).toEqual([30, 30]);
  });

  it('keeps cameras apart when same_camera is on, each its own sequence', () => {
    const a = frames(5, 1, 0, { camera: 'A7', make: 'SONY' }).map((f, i) => ({ ...f, relpath: `${D}/A${i}.JPG` }));
    const b = frames(5, 1, 0, { camera: 'R5', make: 'Canon' }).map((f, i) => ({ ...f, relpath: `${D}/B${i}.JPG` }));
    const interleaved = a.flatMap((f, i) => [f, b[i]!]);
    expect(names(formGroups(interleaved, resolved({ max_gap_s: 2 })))).toEqual([
      ['A0.JPG', 'A1.JPG', 'A2.JPG', 'A3.JPG', 'A4.JPG'],
      ['B0.JPG', 'B1.JPG', 'B2.JPG', 'B3.JPG', 'B4.JPG'],
    ]);
  });

  it('puts both cameras in one sequence when same_camera is off', () => {
    const a = frames(3, 2, 0, { camera: 'A7', make: 'SONY' }).map((f, i) => ({ ...f, relpath: `${D}/A${i}.JPG` }));
    const b = frames(3, 2, 1, { camera: 'R5', make: 'Canon' }).map((f, i) => ({ ...f, relpath: `${D}/B${i}.JPG` }));
    expect(names(formGroups([...a, ...b], resolved({ max_gap_s: 2, same_camera: false })))).toEqual([
      ['A0.JPG', 'B0.JPG', 'A1.JPG', 'B1.JPG', 'A2.JPG', 'B2.JPG'],
    ]);
  });

  it('never groups a file with no capture time in a sequence', () => {
    const files = [...frames(3, 1), shot(`${D}/NODATE.JPG`, undefined)];
    expect(names(formGroups(files, resolved({ max_gap_s: 2 })))).toEqual([['IMG_0001.JPG', 'IMG_0002.JPG', 'IMG_0003.JPG']]);
  });

  it('orders the groups by their first file', () => {
    const files = [...frames(3, 1, 500), ...frames(3, 1, 0)];
    expect(formGroups(files, resolved({ max_gap_s: 2 })).map((g) => g[0]!.relpath)).toEqual([`${D}/IMG_0001.JPG`, `${D}/IMG_0501.JPG`]);
  });

  it('puts a file in at most one group and returns the very objects it was given', () => {
    const files = frames(6, 1);
    const groups = formGroups(files, resolved({ max_gap_s: 2 }));
    expect(groups.flat()).toHaveLength(6);
    expect(new Set(groups.flat()).size).toBe(6);
    expect(groups.flat().every((f) => files.includes(f))).toBe(true);
  });
});

describe('formGroups by folder', () => {
  it('groups the files of one card folder, whatever their times, and keeps folders apart', () => {
    const files = [
      shot('DCIM/100A/A1.JPG', 0),
      shot('DCIM/101A/B1.JPG', 1),
      shot('DCIM/100A/A2.JPG', 5000),
      shot('DCIM/101A/B2.JPG', 2),
      shot('DCIM/100A/A3.JPG', undefined),
      shot('DCIM/101A/B3.JPG', 3),
    ];
    expect(names(formGroups(files, resolved({ by: 'folder', min_files: 3 })))).toEqual([
      ['A1.JPG', 'A2.JPG', 'A3.JPG'],
      ['B1.JPG', 'B2.JPG', 'B3.JPG'],
    ]);
  });

  it('dissolves a folder below min_files and splits a folder by camera when same_camera is on', () => {
    const files = [
      shot('DCIM/100A/1.JPG', 0, { camera: 'X' }),
      shot('DCIM/100A/2.JPG', 1, { camera: 'X' }),
      shot('DCIM/100A/3.JPG', 2, { camera: 'X' }),
      shot('DCIM/100A/4.JPG', 3, { camera: 'Y' }),
      shot('DCIM/100A/5.JPG', 4, { camera: 'Y' }),
      shot('DCIM/101A/6.JPG', 5, { camera: 'X' }),
    ];
    expect(names(formGroups(files, resolved({ by: 'folder', min_files: 3 })))).toEqual([['1.JPG', '2.JPG', '3.JPG']]);
    expect(names(formGroups(files, resolved({ by: 'folder', min_files: 3, same_camera: false })))).toEqual([['1.JPG', '2.JPG', '3.JPG', '4.JPG', '5.JPG']]);
  });

  it('groups files at the card root together', () => {
    expect(names(formGroups([shot('A.JPG', 0), shot('B.JPG', 1), shot('C.JPG', 2)], resolved({ by: 'folder' })))).toEqual([['A.JPG', 'B.JPG', 'C.JPG']]);
  });
});

describe('formGroups by bracket', () => {
  const b = (relpath: string, at: number, bracket: MediaBracket, patch: Partial<MediaFile> = {}): MediaFile => shot(relpath, at, { bracket, ...patch });

  it('splits a run of numbered shots into series where the numbering starts over', () => {
    const files = [
      b(`${D}/1.JPG`, 0, { kind: 'exposure', index: 1, ev: -2 }),
      b(`${D}/2.JPG`, 1, { kind: 'exposure', index: 2, ev: 0 }),
      b(`${D}/3.JPG`, 2, { kind: 'exposure', index: 3, ev: 2 }),
      b(`${D}/4.JPG`, 30, { kind: 'exposure', index: 1, ev: -2 }),
      b(`${D}/5.JPG`, 31, { kind: 'exposure', index: 2, ev: 0 }),
      b(`${D}/6.JPG`, 32, { kind: 'exposure', index: 3, ev: 2 }),
    ];
    expect(names(formGroups(files, resolved({ by: 'bracket' })))).toEqual([
      ['1.JPG', '2.JPG', '3.JPG'],
      ['4.JPG', '5.JPG', '6.JPG'],
    ]);
  });

  it('ends a series at its declared size, so two series that number on from each other stay two', () => {
    const files = [1, 2, 3, 4, 5, 6].map((n) => b(`${D}/${n}.JPG`, n, { kind: 'focus', index: n - 1, size: 3 }));
    expect(names(formGroups(files, resolved({ by: 'bracket' })))).toEqual([
      ['1.JPG', '2.JPG', '3.JPG'],
      ['4.JPG', '5.JPG', '6.JPG'],
    ]);
  });

  it('leaves an unbracketed shot out of the series next to it', () => {
    const files = [
      b(`${D}/1.JPG`, 0, { kind: 'exposure', index: 1 }),
      b(`${D}/2.JPG`, 1, { kind: 'exposure', index: 2 }),
      b(`${D}/3.JPG`, 2, { kind: 'exposure', index: 3 }),
      shot(`${D}/4.JPG`, 3),
    ];
    expect(names(formGroups(files, resolved({ by: 'bracket' })))).toEqual([['1.JPG', '2.JPG', '3.JPG']]);
  });

  it('groups shots the camera marks as bracketed but does not number, within the gap, while their offsets differ', () => {
    const files = [
      b(`${D}/1.JPG`, 0, { kind: 'exposure', ev: -2 }),
      b(`${D}/2.JPG`, 1, { kind: 'exposure', ev: 0 }),
      b(`${D}/3.JPG`, 2, { kind: 'exposure', ev: 2 }),
      b(`${D}/4.JPG`, 3, { kind: 'exposure', ev: -2 }),
      b(`${D}/5.JPG`, 4, { kind: 'exposure', ev: 0 }),
      b(`${D}/6.JPG`, 5, { kind: 'exposure', ev: 2 }),
      b(`${D}/7.JPG`, 60, { kind: 'exposure', ev: 0 }),
    ];
    expect(names(formGroups(files, resolved({ by: 'bracket' })))).toEqual([
      ['1.JPG', '2.JPG', '3.JPG'],
      ['4.JPG', '5.JPG', '6.JPG'],
    ]);
  });

  it('falls back to the same second with a different exposure compensation when the camera says nothing', () => {
    const files = [
      b(`${D}/1.JPG`, 0, { ev: -1 }),
      b(`${D}/2.JPG`, 0, { ev: 0 }),
      b(`${D}/3.JPG`, 0, { ev: 1 }),
      b(`${D}/4.JPG`, 1, { ev: 0 }),
      b(`${D}/5.JPG`, 4, { ev: 0 }),
      b(`${D}/6.JPG`, 4, { ev: 0 }),
    ];
    // 4.JPG is a second later; 5 and 6 share a second but not a different compensation: no bracket among them.
    expect(names(formGroups(files, resolved({ by: 'bracket' })))).toEqual([['1.JPG', '2.JPG', '3.JPG']]);
  });

  it('keeps cameras apart in a bracket when same_camera is on', () => {
    const files = [
      b(`${D}/1.JPG`, 0, { ev: -1 }, { camera: 'A' }),
      b(`${D}/2.JPG`, 0, { ev: 0 }, { camera: 'B' }),
      b(`${D}/3.JPG`, 0, { ev: 1 }, { camera: 'A' }),
      b(`${D}/4.JPG`, 0, { ev: 2 }, { camera: 'A' }),
    ];
    expect(names(formGroups(files, resolved({ by: 'bracket' })))).toEqual([['1.JPG', '3.JPG', '4.JPG']]);
  });

  it('dissolves a series below min_files, and a bracket of two forms when min_files is 2', () => {
    const files = [b(`${D}/1.JPG`, 0, { ev: 0 }), b(`${D}/2.JPG`, 0, { ev: 2 })];
    expect(formGroups(files, resolved({ by: 'bracket' }))).toEqual([]);
    expect(names(formGroups(files, resolved({ by: 'bracket', min_files: 2 })))).toEqual([['1.JPG', '2.JPG']]);
  });

  describe('a RAW+JPEG pair is one shot (R574)', () => {
    /** A RAW and a JPEG of each stem, the JPEG repeating the RAW's bracket data unless `jpeg` says otherwise. */
    const pairs = (data: MediaBracket[], at = 0, jpeg: (bracket: MediaBracket) => MediaBracket | undefined = (x) => x): MediaFile[] =>
      data.flatMap((bracket, i) => {
        const stem = `${D}/IMG_000${i + 1}`;
        const second = at + (bracket.index === undefined ? 0 : i);
        return [b(`${stem}.CR3`, second, bracket), shot(`${stem}.JPG`, second, { bracket: jpeg(bracket) })];
      });
    const six = ['IMG_0001.CR3', 'IMG_0001.JPG', 'IMG_0002.CR3', 'IMG_0002.JPG', 'IMG_0003.CR3', 'IMG_0003.JPG'];

    it('forms one group of six files from three numbered shots', () => {
      const files = pairs([1, 2, 3].map((index) => ({ kind: 'exposure' as const, index, ev: index * 2 - 4 })));
      expect(names(formGroups(files, resolved({ by: 'bracket' })))).toEqual([six]);
    });

    it('forms one group of six files from three shots found by the fallback (the same second, different compensations)', () => {
      const files = pairs([-2, 0, 2].map((ev) => ({ ev })));
      expect(names(formGroups(files, resolved({ by: 'bracket' })))).toEqual([six]);
    });

    it('takes a pair whose JPEG alone has no tags, or only the RAW has them, as the shot the tagged file states', () => {
      const files = pairs([-2, 0, 2].map((ev) => ({ kind: 'exposure' as const, ev })), 0, () => undefined);
      expect(names(formGroups(files, resolved({ by: 'bracket' })))).toEqual([six]);
    });

    it('takes the first file\'s data for the shot: a JPEG that states another offset is no other shot', () => {
      const files = pairs([-2, 0, 2].map((ev) => ({ ev })), 0, (x) => ({ ev: x.ev! + 2 }));
      expect(names(formGroups(files, resolved({ by: 'bracket' })))).toEqual([six]);
    });

    it('still counts files for min_files: a pair counts twice, so two shots of RAW+JPEG are a group at min_files 4 and none at 5', () => {
      const files = pairs([-2, 2].map((ev) => ({ ev })));
      expect(names(formGroups(files, resolved({ by: 'bracket', min_files: 4 })))).toEqual([['IMG_0001.CR3', 'IMG_0001.JPG', 'IMG_0002.CR3', 'IMG_0002.JPG']]);
      expect(formGroups(files, resolved({ by: 'bracket', min_files: 5 }))).toEqual([]);
    });

    it('does not join a repeated offset: a third pair with the second\'s compensation starts a series of its own', () => {
      const files = pairs([-2, 0, 0].map((ev) => ({ ev })));
      expect(names(formGroups(files, resolved({ by: 'bracket' })))).toEqual([six.slice(0, 4)]);
    });

    it('keeps the same stem in two folders two shots: the second folder\'s IMG_1 is no part of the first\'s', () => {
      // Read as one shot, A's pair and B/IMG_1 (offset -2) would leave IMG_2's 0 new and make four files; as two shots, B/IMG_2 repeats B/IMG_1's 0.
      const files = [
        b('A/IMG_1.CR3', 0, { ev: -2 }),
        b('A/IMG_1.JPG', 0, { ev: -2 }),
        b('B/IMG_1.JPG', 0, { ev: 0 }),
        b('B/IMG_2.JPG', 0, { ev: 0 }),
      ];
      expect(names(formGroups(files, resolved({ by: 'bracket', min_files: 3 })))).toEqual([['IMG_1.CR3', 'IMG_1.JPG', 'IMG_1.JPG']]);
    });
  });

  describe('focus brackets join on time alone (R578)', () => {
    const canon = (relpath: string, at: number, patch: Partial<MediaFile> = {}): MediaFile =>
      shot(relpath, at, { bracket: bracketOf(tags({ FocusBracketing: 'Enable', ExposureCompensation: 0 })), make: 'Canon', camera: 'EOS R5', ...patch });

    it('reads Canon\'s FocusBracketing with compensation 0 as a focus shot whose only offset is 0', () => {
      expect(canon(`${D}/1.CR3`, 0).bracket).toEqual({ kind: 'focus', ev: 0 });
    });

    it('forms one group from five such shots within the gap, though every offset repeats', () => {
      const files = [0, 1, 2, 3, 4].map((at) => canon(`${D}/${at + 1}.CR3`, at));
      expect(names(formGroups(files, resolved({ by: 'bracket' })))).toEqual([['1.CR3', '2.CR3', '3.CR3', '4.CR3', '5.CR3']]);
    });

    it('cuts the series where the gap is exceeded and keeps two cameras apart under same_camera', () => {
      const files = [
        ...[0, 1, 2].map((at) => canon(`${D}/${at + 1}.CR3`, at)),
        ...[20, 21, 22].map((at) => canon(`${D}/${at + 1}.CR3`, at)),
        ...[30, 31, 32].map((at) => canon(`${D}/${at + 1}.CR3`, at, { camera: 'EOS R6' })),
      ];
      expect(names(formGroups(files, resolved({ by: 'bracket' })))).toEqual([
        ['1.CR3', '2.CR3', '3.CR3'],
        ['21.CR3', '22.CR3', '23.CR3'],
        ['31.CR3', '32.CR3', '33.CR3'],
      ]);
      expect(formGroups(files, resolved({ by: 'bracket', max_gap_s: 30, same_camera: false }))).toHaveLength(1);
    });

    it('never joins a focus shot to an exposure shot, in either order', () => {
      const exposure = (relpath: string, at: number, ev: number): MediaFile => b(relpath, at, { kind: 'exposure', ev });
      const files = [canon(`${D}/1.CR3`, 0), canon(`${D}/2.CR3`, 1), exposure(`${D}/3.JPG`, 2, -1), exposure(`${D}/4.JPG`, 3, 1), canon(`${D}/5.CR3`, 4)];
      expect(formGroups(files, resolved({ by: 'bracket' }))).toEqual([]);
      expect(names(formGroups(files, resolved({ by: 'bracket', min_files: 2 })))).toEqual([['1.CR3', '2.CR3'], ['3.JPG', '4.JPG']]);
    });
  });

  describe('an offset-only maker (R580): the outer shots carry a non-zero offset, the middle one 0 and no mode tag', () => {
    /** What bracketOf reads from Nikon's ExposureBracketValue alone. */
    const nikon = (relpath: string, at: number, value: number | string, patch: Partial<MediaFile> = {}): MediaFile =>
      shot(relpath, at, { bracket: bracketOf(tags({ ExposureBracketValue: value })), ...patch });

    it('reads the middle shot as unmarked, the outer two as exposure shots', () => {
      expect([-1, 0, 1].map((v) => nikon('x.NEF', 0, v).bracket)).toEqual([{ kind: 'exposure', ev: -1 }, { ev: 0 }, { kind: 'exposure', ev: 1 }]);
    });

    it('forms one group of three from -1 / 0 / +1', () => {
      const files = [nikon(`${D}/1.NEF`, 0, -1), nikon(`${D}/2.NEF`, 1, 0), nikon(`${D}/3.NEF`, 2, 1)];
      expect(names(formGroups(files, resolved({ by: 'bracket' })))).toEqual([['1.NEF', '2.NEF', '3.NEF']]);
    });

    it('forms one group of three whichever shot the camera takes first (0 / -1 / +1, and -1 / +1 / 0)', () => {
      const zeroFirst = [nikon(`${D}/1.NEF`, 0, 0), nikon(`${D}/2.NEF`, 1, -1), nikon(`${D}/3.NEF`, 2, 1)];
      expect(names(formGroups(zeroFirst, resolved({ by: 'bracket' })))).toEqual([['1.NEF', '2.NEF', '3.NEF']]);
      const zeroLast = [nikon(`${D}/1.NEF`, 0, -1), nikon(`${D}/2.NEF`, 1, 1), nikon(`${D}/3.NEF`, 2, 0)];
      expect(names(formGroups(zeroLast, resolved({ by: 'bracket' })))).toEqual([['1.NEF', '2.NEF', '3.NEF']]);
    });

    it('forms one group of five from -2 / -1 / 0 / +1 / +2, and of three from third-stop offsets read as fractions', () => {
      const five = [-2, -1, 0, 1, 2].map((v, i) => nikon(`${D}/${i + 1}.NEF`, i, v));
      expect(names(formGroups(five, resolved({ by: 'bracket' })))).toEqual([['1.NEF', '2.NEF', '3.NEF', '4.NEF', '5.NEF']]);
      const thirds = ['-1/3', '0', '+1/3'].map((v, i) => nikon(`${D}/${i + 1}.NEF`, i, v));
      expect(names(formGroups(thirds, resolved({ by: 'bracket' })))).toEqual([['1.NEF', '2.NEF', '3.NEF']]);
    });

    it('keeps two such brackets 10 seconds apart two groups', () => {
      const files = [
        nikon(`${D}/1.NEF`, 0, -1), nikon(`${D}/2.NEF`, 1, 0), nikon(`${D}/3.NEF`, 2, 1),
        nikon(`${D}/4.NEF`, 12, -1), nikon(`${D}/5.NEF`, 13, 0), nikon(`${D}/6.NEF`, 14, 1),
      ];
      expect(names(formGroups(files, resolved({ by: 'bracket' })))).toEqual([['1.NEF', '2.NEF', '3.NEF'], ['4.NEF', '5.NEF', '6.NEF']]);
    });

    it('keeps two brackets that follow each other within the gap two groups: the second 0 repeats', () => {
      const files = [
        nikon(`${D}/1.NEF`, 0, -1), nikon(`${D}/2.NEF`, 1, 0), nikon(`${D}/3.NEF`, 2, 1),
        nikon(`${D}/4.NEF`, 3, -1), nikon(`${D}/5.NEF`, 4, 0), nikon(`${D}/6.NEF`, 5, 1),
      ];
      expect(names(formGroups(files, resolved({ by: 'bracket' })))).toEqual([['1.NEF', '2.NEF', '3.NEF'], ['4.NEF', '5.NEF', '6.NEF']]);
    });

    it('lets an ordinary shot with ev 0 between two brackets join neither: its 0 repeats in the first, the second is out of its gap', () => {
      const files = [
        nikon(`${D}/1.NEF`, 0, -1), nikon(`${D}/2.NEF`, 1, 0), nikon(`${D}/3.NEF`, 2, 1),
        shot(`${D}/4.NEF`, 4, { bracket: { ev: 0 } }),
        nikon(`${D}/5.NEF`, 20, -1), nikon(`${D}/6.NEF`, 21, 0), nikon(`${D}/7.NEF`, 22, 1),
      ];
      expect(names(formGroups(files, resolved({ by: 'bracket' })))).toEqual([['1.NEF', '2.NEF', '3.NEF'], ['5.NEF', '6.NEF', '7.NEF']]);
    });

    it('leaves shots with an ev of 0 and nothing marked alone, and a lone marked shot beside one that has no ev', () => {
      const unmarked = [nikon(`${D}/1.NEF`, 0, 0), shot(`${D}/2.NEF`, 1), shot(`${D}/3.NEF`, 2, { bracket: { ev: 0 } })];
      expect(formGroups(unmarked, resolved({ by: 'bracket' }))).toEqual([]);
      const noEv = [nikon(`${D}/1.NEF`, 0, 1), shot(`${D}/2.NEF`, 1), shot(`${D}/3.NEF`, 2)];
      expect(formGroups(noEv, resolved({ by: 'bracket' }))).toEqual([]);
    });

    it('does not make a bracket of Canon\'s every-photo AEBBracketValue 0 (R571b)', () => {
      const files = [0, 1, 2].map((at) => shot(`${D}/${at + 1}.CR3`, at, { bracket: bracketOf(tags({ AEBBracketValue: 0 })) }));
      expect(formGroups(files, resolved({ by: 'bracket' }))).toEqual([]);
    });

    it('keeps RAW+JPEG pairs one shot each (R574): three offset-only pairs form one group of six', () => {
      const pairs = [-1, 0, 1].flatMap((v, i) => [nikon(`${D}/DSC_000${i + 1}.NEF`, i, v), nikon(`${D}/DSC_000${i + 1}.JPG`, i, v)]);
      expect(names(formGroups(pairs, resolved({ by: 'bracket' })))).toEqual([['DSC_0001.JPG', 'DSC_0001.NEF', 'DSC_0002.JPG', 'DSC_0002.NEF', 'DSC_0003.JPG', 'DSC_0003.NEF']]);
    });
  });
});

describe('formGroups with same_camera and a JPEG that lacks Make and Model', () => {
  const CANON = { make: 'Canon', camera: 'EOS R5' } as const;
  /** The RAW+JPEG pairs `1`..`n` one second apart: the RAW names the body, the JPEG (stripped of its Make and Model) does not. */
  const strippedPairs = (n: number): MediaFile[] =>
    Array.from({ length: n }, (_, i) => [shot(`${D}/${i + 1}.CR3`, i, CANON), shot(`${D}/${i + 1}.JPG`, i)]).flat();

  it('gives a JPEG the Make and Model of the RAW it shares its stem with, so a pair stays one shot (R601)', () => {
    const files = strippedPairs(3);
    expect(names(formGroups(files, resolved({ by: 'sequence', max_gap_s: 5 })))).toEqual([['1.CR3', '1.JPG', '2.CR3', '2.JPG', '3.CR3', '3.JPG']]);
  });

  it('inherits only from a RAW in the same folder with the same stem, and only for a file that names no camera itself', () => {
    const files = [
      ...strippedPairs(2),
      // The same stem in another folder (no RAW beside it), a JPEG of another make beside a Canon RAW, and a pair that names nothing.
      shot('DCIM/101CANON/1.JPG', 0),
      shot(`${D}/3.CR3`, 2, CANON),
      shot(`${D}/3.JPG`, 2, { make: 'Sony', camera: 'ILCE-7M4' }),
      shot(`${D}/4.CR3`, 3),
      shot(`${D}/4.JPG`, 3),
    ];
    // Canon: both inheriting pairs and the RAW 3. The unnamed: the other folder's 1.JPG and the pair that names nothing. The Sony JPEG is alone and dissolves.
    expect(names(formGroups(files, resolved({ by: 'sequence', max_gap_s: 5, min_files: 2 })))).toEqual([
      ['1.CR3', '1.JPG', '2.CR3', '2.JPG', '3.CR3'],
      ['1.JPG', '4.CR3', '4.JPG'],
    ]);
  });

  it('keeps two JPEGs with no Make and Model from different stems apart from a RAW\'s camera, as before', () => {
    const files = [shot(`${D}/1.CR3`, 0, CANON), shot(`${D}/2.CR3`, 1, CANON), shot(`${D}/8.JPG`, 1), shot(`${D}/9.JPG`, 2)];
    expect(names(formGroups(files, resolved({ by: 'sequence', max_gap_s: 5, min_files: 2 })))).toEqual([['1.CR3', '2.CR3'], ['8.JPG', '9.JPG']]);
  });

  it('splits a RAW from a camera JPEG with no RAW of its own stem: the partition is by make and model, as read (the owner\'s check stands)', () => {
    const files = [
      shot(`${D}/1.CR3`, 0, { make: 'Canon', camera: 'EOS R5' }),
      shot(`${D}/2.CR3`, 1, { make: 'Canon', camera: 'EOS R5' }),
      shot(`${D}/3.CR3`, 2, { make: 'Canon', camera: 'EOS R5' }),
      shot(`${D}/4.JPG`, 1),
    ];
    expect(names(formGroups(files, resolved({ by: 'sequence', max_gap_s: 5 })))).toEqual([['1.CR3', '2.CR3', '3.CR3']]);
    expect(names(formGroups(files, resolved({ by: 'sequence', max_gap_s: 5, same_camera: false })))).toEqual([['1.CR3', '2.CR3', '4.JPG', '3.CR3']]);
  });
});
