import type { JobView } from '@aim/core/events';
import type { MediaFile } from '@aim/core/plugins';
import type { TransformInstance } from '@aim/core/settings';
import type { PluginRegistry } from '../plugins/registry.ts';
import { JobProgress, transformPassBytes } from './progress.ts';

function setup() {
  let now = 0;
  const view: Partial<JobView> = {};
  const progress = new JobProgress(
    (patch) => Object.assign(view, patch),
    () => now,
  );
  return {
    progress,
    view,
    tick: (ms: number) => {
      now += ms;
    },
  };
}

/** A transform instance over the kinds given (both by default). */
const instance = (id: string, kinds: Array<'photo' | 'video'> = ['photo', 'video'], enabled = true): TransformInstance =>
  ({ id, type: 't', name: id, enabled, order: 0, apply_to: { kinds }, keep_original: true, config: {} }) as unknown as TransformInstance;
/** A registry that knows the transform types named: `groups` for a grouped type, none for a single-file one. */
const registryOf = (types: Record<string, unknown> = {}): PluginRegistry =>
  ({ transformers: new Map(Object.entries(types).map(([id, groups]) => [id, { groups }])) }) as unknown as PluginRegistry;
const NO_TYPES = registryOf();
const photo = (size: number): MediaFile => ({ relpath: `p${size}.jpg`, kind: 'photo', size }) as unknown as MediaFile;
const clip = (size: number): MediaFile => ({ relpath: `c${size}.mp4`, kind: 'video', size }) as unknown as MediaFile;

describe('JobProgress', () => {
  it('pushes phases and totals', () => {
    const { progress, view } = setup();
    progress.phase('scanning');
    progress.totals(5, 1000);
    expect(view).toMatchObject({ phase: 'scanning', files_total: 5, bytes_total: 1000 });
  });

  it('pushes the thumbnails counted so far, and the next phase clears them; a phase that never had them pushes only its name', () => {
    const patches: Array<Partial<JobView>> = [];
    const progress = new JobProgress((patch) => patches.push(patch), () => 0);
    progress.phase('reading_dates');
    progress.phase('making_thumbnails');
    progress.thumbnails(0, 284);
    progress.thumbnails(12, 284);
    progress.phase('transforming');
    progress.phase('copying');
    expect(patches).toEqual([
      { phase: 'reading_dates' },
      { phase: 'making_thumbnails' },
      { thumbs: { done: 0, total: 284 } },
      { thumbs: { done: 12, total: 284 } },
      { phase: 'transforming', thumbs: undefined },
      { phase: 'copying' },
    ]);
  });

  it('shows an instance with nothing to export as skipped with no files, others unchanged', () => {
    const { progress, view } = setup();
    progress.instances([{ id: 'nas', name: 'NAS' }, { id: 'cloud', name: 'Cloud' }], 4);
    progress.skip('cloud');
    expect(view.exporters?.map((x) => [x.id, x.status, x.files_total])).toEqual([['nas', 'pending', 4], ['cloud', 'skipped', 0]]);
  });

  it('counts chunk deltas as they move and a reported file once, with rate and ETA', () => {
    const { progress, view, tick } = setup();
    progress.totals(2, 1000);
    progress.instances([{ id: 'nas', name: 'NAS' }], 2);
    expect(view.exporters).toEqual([
      { id: 'nas', name: 'NAS', status: 'pending', files_done: 0, files_total: 2, bytes_done: 0 },
    ]);
    progress.begin('nas', 2);
    progress.bytes('nas', 100, 'DCIM/A.JPG');
    tick(1000);
    progress.bytes('nas', 100, 'DCIM/A.JPG');
    expect(view).toMatchObject({ bytes_done: 200, rate_bps: 200, eta_s: 4, current_file: 'DCIM/A.JPG' });
    expect(view.exporters?.[0]).toMatchObject({ status: 'running', bytes_done: 200 });
    progress.reported('nas', 500, true);
    expect(view).toMatchObject({ bytes_done: 500 });
    expect(view.exporters?.[0]).toMatchObject({ files_done: 1, bytes_done: 500 });
    // A skipped file moves no bytes but still counts once reported.
    progress.reported('nas', 500, true);
    progress.fileImported();
    progress.fileImported();
    expect(view).toMatchObject({ bytes_done: 1000, files_done: 2, eta_s: 0 });
  });

  it('averages byte progress over the instances and writes off one that cannot run', () => {
    const { progress, view } = setup();
    progress.totals(1, 400);
    progress.instances(
      [
        { id: 'nas', name: 'NAS' },
        { id: 'usb', name: 'USB' },
      ],
      1,
    );
    progress.reported('nas', 400, true);
    expect(view.bytes_done).toBe(200);
    progress.writeOff('usb', 400);
    progress.status('usb', 'failed');
    expect(view.bytes_done).toBe(400);
    expect(view.exporters?.map((e) => e.status)).toEqual(['pending', 'failed']);
    expect(view.eta_s).toBeNull();
  });

  it('counts a failed file as processed but not as done for its instance', () => {
    const { progress, view } = setup();
    progress.totals(1, 300);
    progress.instances([{ id: 'nas', name: 'NAS' }], 1);
    progress.bytes('nas', 120);
    progress.reported('nas', 300, false);
    expect(view.bytes_done).toBe(300);
    expect(view.exporters?.[0]).toMatchObject({ files_done: 0, bytes_done: 0 });
  });

  it('shows unfinished instances as skipped after a cancel, then the final numbers', () => {
    const { progress, view } = setup();
    progress.totals(2, 200);
    progress.instances(
      [
        { id: 'a', name: 'A' },
        { id: 'b', name: 'B' },
        { id: 'c', name: 'C' },
      ],
      2,
    );
    progress.begin('a', 2);
    progress.status('a', 'done');
    progress.begin('b', 2);
    progress.skipUnfinished();
    expect(view.exporters?.map((e) => e.status)).toEqual(['done', 'skipped', 'skipped']);
    progress.finish(1, 100);
    expect(view).toMatchObject({ files_done: 1, bytes_done: 100, eta_s: null });
    expect(view.current_file).toBeUndefined();
  });

  it('shows the file a transform works on, with no bytes counted', () => {
    const { progress, view } = setup();
    progress.totals(1, 100);
    progress.phase('transforming');
    progress.current('DCIM/C.MP4');
    expect(view).toMatchObject({ phase: 'transforming', current_file: 'DCIM/C.MP4' });
    expect(view.bytes_done).toBeUndefined();
  });

  it('counts a transform\'s byte deltas against the stage\'s input like a download, with rate and ETA from the phase start', () => {
    const { progress, view, tick } = setup();
    progress.totals(2, 5000);
    progress.phase('transforming');
    progress.beginTransforms(1000);
    expect(view).toMatchObject({ phase: 'transforming', bytes_total: 1000, bytes_done: 0, eta_s: null });
    tick(1000);
    progress.transformed(100, 'DCIM/A.MP4');
    expect(view).toMatchObject({ bytes_done: 100, current_file: 'DCIM/A.MP4', rate_bps: 100, eta_s: 9 });
    tick(1000);
    progress.transformed(400, 'DCIM/A.MP4');
    expect(view).toMatchObject({ bytes_done: 500, rate_bps: 250, eta_s: 2 });
    // Never past the total, whatever a transform reports.
    tick(1000);
    progress.transformed(900, 'DCIM/B.MP4');
    expect(view).toMatchObject({ bytes_done: 1000, eta_s: 0 });
  });

  it('counts three instances over the same 1000 bytes as 3000, so the bar is not full after the first of several', () => {
    const { progress, view, tick } = setup();
    progress.totals(2, 5000);
    progress.phase('transforming');
    progress.beginTransforms(transformPassBytes([instance('a'), instance('b'), instance('c')], [photo(600), photo(400)], NO_TYPES));
    expect(view).toMatchObject({ bytes_total: 3000, bytes_done: 0 });
    tick(1000);
    // The first instance's pass over the 1000 input bytes.
    progress.transformed(600, 'A.MP4');
    progress.transformed(400, 'B.MP4');
    expect(view).toMatchObject({ bytes_total: 3000, bytes_done: 1000, eta_s: 2 });
    progress.transformed(2000, 'A.MP4');
    expect(view).toMatchObject({ bytes_done: 3000, eta_s: 0 });
    progress.endTransforms();
    expect(view).toMatchObject({ bytes_total: 5000, bytes_done: 0 });
  });

  it('adds the passes of instances over disjoint files up to the input once: the bar ends at 100 % and never past it', () => {
    const { progress, view } = setup();
    const files = [photo(600), photo(400), clip(3000)];
    const instances = [instance('photos', ['photo']), instance('clips', ['video']), instance('off', ['photo', 'video'], false)];
    const total = transformPassBytes(instances, files, NO_TYPES);
    expect(total).toBe(4000);
    progress.totals(3, 9000);
    progress.beginTransforms(total);
    // Each instance reports the sizes of its own files; nothing is left for a disabled one.
    progress.transformed(600, 'a.jpg');
    progress.transformed(400, 'b.jpg');
    expect(view).toMatchObject({ bytes_total: 4000, bytes_done: 1000 });
    progress.transformed(3000, 'c.mp4');
    expect(view).toMatchObject({ bytes_done: 4000 });
    // Two instances over the same files count them twice, and an instance with no file counts none.
    expect(transformPassBytes([instance('x'), instance('y')], files, NO_TYPES)).toBe(8000);
    expect(transformPassBytes([instance('v', ['video'])], [photo(5)], NO_TYPES)).toBe(0);
  });

  describe('for a grouped type, only the files a group takes', () => {
    const grouped = (id: string, group?: Record<string, unknown>): TransformInstance =>
      ({ ...instance(id), type: 'pano', group }) as unknown as TransformInstance;
    const single = (id: string): TransformInstance => ({ ...instance(id), type: 'single' }) as unknown as TransformInstance;
    /** A photo taken `second` seconds past noon, 100 bytes unless said otherwise. */
    const shot = (row: number, second: number, size = 100): MediaFile =>
      ({ relpath: `DCIM/S${row}.jpg`, kind: 'photo', size, fileRowId: row, taken: { year: 2026, month: 3, day: 14, hour: 12, minute: 0, second } }) as unknown as MediaFile;
    const registry = registryOf({ pano: { by: 'sequence', max_gap_s: 3, min_files: 2 }, single: undefined });
    // 1-3 are one sequence; 4 is 38 s from it; 5-6 are a pair 60 s further on.
    const files = [shot(1, 0), shot(2, 1), shot(3, 2), shot(4, 40, 1000), shot(5, 100, 10), shot(6, 101, 10)];

    it('leaves out a lone shot, and the groups that dissolve below the instance\'s min_files', () => {
      // Type default min_files 2: the sequence (300) and the pair (20) form; the lone shot (1000) does not.
      expect(transformPassBytes([grouped('p')], files, registry)).toBe(320);
      // The instance asks for 3: the pair dissolves too.
      expect(transformPassBytes([grouped('p', { min_files: 3 })], files, registry)).toBe(300);
      // Nothing forms: nothing is transformed.
      expect(transformPassBytes([grouped('p', { min_files: 7 })], files, registry)).toBe(0);
    });

    it('leaves out the files a retry exports as originals, for a grouped type only: a single-file type still transforms them', () => {
      const originalOnly = new Set([1, 2, 3]);
      // 1-3 are out of grouping; 5-6 still form a pair.
      expect(transformPassBytes([grouped('p')], files, registry, originalOnly)).toBe(20);
      expect(transformPassBytes([single('s')], files, registry, originalOnly)).toBe(1320);
      // Together: each instance counts what it will actually work on.
      expect(transformPassBytes([grouped('p'), single('s')], files, registry, originalOnly)).toBe(20 + 1320);
    });

    it('keeps the other files of a retry in their group, and counts nothing for a disabled instance', () => {
      // 1 is original-only, so 2-3 are the group.
      const off = { ...grouped('off'), enabled: false } as TransformInstance;
      expect(transformPassBytes([grouped('p'), off], files, registry, new Set([1]))).toBe(200 + 20);
    });

    it('counts the files of an instance whose type is not registered, as before: it cannot be told to be grouped', () => {
      expect(transformPassBytes([grouped('p')], files, NO_TYPES)).toBe(1320);
    });
  });

  it('gives the copying phase its own totals back when the transforms are done', () => {
    const { progress, view, tick } = setup();
    progress.totals(2, 5000);
    progress.phase('transforming');
    progress.beginTransforms(1000);
    tick(1000);
    progress.transformed(1000, 'A.MP4');
    progress.endTransforms();
    expect(view).toMatchObject({ bytes_total: 5000, bytes_done: 0, rate_bps: 0, eta_s: null });
    // A transform phase that comes later (a retry never does, but the tally must start clean) counts from zero.
    progress.beginTransforms(300);
    progress.transformed(100, 'B.MP4');
    expect(view).toMatchObject({ bytes_total: 300, bytes_done: 100 });
  });

  it('ignores updates for an unknown instance', () => {
    const { progress, view } = setup();
    progress.totals(1, 100);
    progress.bytes('ghost', 10);
    progress.reported('ghost', 100, true);
    progress.writeOff('ghost', 100);
    progress.begin('ghost', 1);
    progress.status('ghost', 'done');
    expect(view.bytes_done).toBeUndefined();
  });
});

describe('JobProgress.filesInFlight: the files being finished, each with its own bytes', () => {
  const sizes: Record<string, number> = { 'DCIM/A.JPG': 400, 'DCIM/B.MP4': 8_000 };
  function flying() {
    const progress = new JobProgress(
      () => undefined,
      () => 0,
      (relpath) => sizes[relpath],
    );
    return progress;
  }

  it('is nothing before any file has moved', () => {
    expect(flying().filesInFlight()).toEqual([]);
  });

  it('is the file the exporter reports bytes for: its name, the bytes moved of THAT file and its size, not the job\'s', () => {
    const progress = flying();
    progress.totals(2, 8_400);
    progress.instances([{ id: 'nas', name: 'NAS' }], 2);
    progress.bytes('nas', 300, 'DCIM/B.MP4');
    progress.bytes('nas', 200, 'DCIM/B.MP4');
    expect(progress.filesInFlight()).toEqual([{ file: 'DCIM/B.MP4', bytesDone: 500, bytesTotal: 8_000 }]);
  });

  it('starts the count over for the next file, and when the instance reports the file done', () => {
    const progress = flying();
    progress.instances([{ id: 'nas', name: 'NAS' }], 2);
    progress.bytes('nas', 400, 'DCIM/A.JPG');
    progress.reported('nas', 400, true);
    expect(progress.filesInFlight()).toEqual([]);
    progress.bytes('nas', 100, 'DCIM/B.MP4');
    expect(progress.filesInFlight()).toEqual([{ file: 'DCIM/B.MP4', bytesDone: 100, bytesTotal: 8_000 }]);
  });

  it('never says more bytes done than the file has; a file of unknown size has no total', () => {
    const progress = flying();
    progress.instances([{ id: 'nas', name: 'NAS' }], 1);
    progress.bytes('nas', 900, 'DCIM/A.JPG');
    expect(progress.filesInFlight()).toEqual([{ file: 'DCIM/A.JPG', bytesDone: 400, bytesTotal: 400 }]);
    progress.reported('nas', 400, true);
    progress.bytes('nas', 50, 'DCIM/C.JPG');
    expect(progress.filesInFlight()).toEqual([{ file: 'DCIM/C.JPG', bytesDone: 50, bytesTotal: null }]);
  });

  it('a download, a transform or a file only named is not a file being finished: the soft stop aborts them, so they are never reported to the supervisor as one', () => {
    const progress = flying();
    progress.received(10, 'DCIM/B.MP4');
    progress.downloaded(5, 'DCIM/B.MP4');
    expect(progress.filesInFlight()).toEqual([]);
    progress.phase('transforming');
    progress.beginTransforms(1000);
    progress.transformed(250, 'DCIM/A.JPG');
    progress.current('DCIM/A.JPG');
    expect(progress.filesInFlight()).toEqual([]);
    progress.endTransforms();
    expect(progress.filesInFlight()).toEqual([]);
  });

  it('what a download or a transform names does not become the file of an exporter report that names none', () => {
    const progress = flying();
    progress.instances([{ id: 'nas', name: 'NAS' }], 1);
    progress.received(10, 'DCIM/B.MP4');
    progress.bytes('nas', 40);
    expect(progress.filesInFlight()).toEqual([]);
  });

  it('is nothing once the phase changes: the exporter\'s file is no longer being sent', () => {
    const progress = flying();
    progress.instances([{ id: 'nas', name: 'NAS' }], 1);
    progress.bytes('nas', 10, 'DCIM/A.JPG');
    expect(progress.filesInFlight()).toHaveLength(1);
    progress.phase('finishing');
    expect(progress.filesInFlight()).toEqual([]);
  });

  it('gives whole, non-negative numbers of bytes whatever an exporter reports: a fraction is floored, a negative or a number that is no number is none', () => {
    const progress = flying();
    progress.instances([{ id: 'nas', name: 'NAS' }], 3);
    progress.bytes('nas', 0, 'DCIM/B.MP4');
    progress.bytes('nas', 100.7, 'DCIM/B.MP4');
    progress.bytes('nas', 0, 'DCIM/C.JPG');
    progress.bytes('nas', -50, 'DCIM/C.JPG');
    progress.bytes('nas', 0, 'DCIM/D.JPG');
    progress.bytes('nas', Number.NaN, 'DCIM/D.JPG');
    expect(progress.filesInFlight()).toEqual([
      { file: 'DCIM/B.MP4', bytesDone: 100, bytesTotal: 8_000 },
      { file: 'DCIM/C.JPG', bytesDone: 0, bytesTotal: null },
      { file: 'DCIM/D.JPG', bytesDone: 0, bytesTotal: null },
    ]);
    for (const { bytesDone } of progress.filesInFlight()) expect(Number.isInteger(bytesDone) && bytesDone >= 0).toBe(true);
  });

  it('an exporter that sends several files at once has them all in flight, each with its own bytes; a reported file leaves, the others stay', () => {
    const progress = flying();
    progress.instances([{ id: 'nas', name: 'NAS' }], 2);
    progress.bytes('nas', 0, 'DCIM/A.JPG');
    progress.bytes('nas', 300, 'DCIM/B.MP4');
    progress.bytes('nas', 100, 'DCIM/B.MP4');
    expect(progress.filesInFlight()).toEqual([
      { file: 'DCIM/A.JPG', bytesDone: 0, bytesTotal: 400 },
      { file: 'DCIM/B.MP4', bytesDone: 400, bytesTotal: 8_000 },
    ]);
    progress.reported('nas', 400, true, 'DCIM/A.JPG');
    expect(progress.filesInFlight()).toEqual([{ file: 'DCIM/B.MP4', bytesDone: 400, bytesTotal: 8_000 }]);
    progress.fileEnded();
    expect(progress.filesInFlight()).toEqual([]);
  });

  it('two files that share a name (a derived file and its original) are both in flight, and one reported leaves the other still named', () => {
    const progress = flying();
    progress.instances([{ id: 'nas', name: 'NAS' }], 2);
    progress.bytes('nas', 0, 'DCIM/A.JPG');
    progress.bytes('nas', 0, 'DCIM/A.JPG');
    progress.bytes('nas', 100, 'DCIM/A.JPG');
    expect(progress.filesInFlight().map((f) => f.file)).toEqual(['DCIM/A.JPG', 'DCIM/A.JPG']);
    progress.reported('nas', 400, true, 'DCIM/A.JPG');
    expect(progress.filesInFlight().map((f) => f.file)).toEqual(['DCIM/A.JPG']);
    progress.reported('nas', 400, true, 'DCIM/A.JPG');
    expect(progress.filesInFlight()).toEqual([]);
  });
});
