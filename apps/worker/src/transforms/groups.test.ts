import { describe, expect, it } from 'vitest';
import type { MediaBracket, MediaFile } from '@aim/core/plugins';
import { resolveGroup } from '@aim/core/plugins';
import type { GroupSettings } from '@aim/core/settings';
import { AUTO_SPLIT_S, autoGapS, captureSeconds, formGroups, medianOf, orderFiles } from './groups.ts';

/** A photo captured `at` seconds after 2026-05-01 10:00:00 (wall clock, no zone). */
const shot = (relpath: string, at: number | undefined, patch: Partial<MediaFile> = {}): MediaFile => {
  const file: MediaFile = { path: `/card/${relpath}`, relpath, size: 10, mtime: 0, kind: 'photo', fileRowId: 1, ...patch };
  if (at !== undefined) {
    file.taken = { year: 2026, month: 5, day: 1, hour: 10 + Math.floor(at / 3600), minute: Math.floor(at / 60) % 60, second: at % 60 };
  }
  return file;
};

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

    it('keeps the same stem in two folders two shots', () => {
      const files = [
        b('A/IMG_1.CR3', 0, { ev: -2 }),
        b('A/IMG_1.JPG', 0, { ev: -2 }),
        b('B/IMG_1.JPG', 0, { ev: 0 }),
        b('B/IMG_2.JPG', 0, { ev: 2 }),
      ];
      expect(names(formGroups(files, resolved({ by: 'bracket', min_files: 4 })))).toEqual([['IMG_1.CR3', 'IMG_1.JPG', 'IMG_1.JPG', 'IMG_2.JPG']]);
    });
  });
});
