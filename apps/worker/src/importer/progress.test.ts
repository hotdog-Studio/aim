import type { JobView } from '@aim/core/events';
import type { MediaFile } from '@aim/core/plugins';
import type { TransformInstance } from '@aim/core/settings';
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
const photo = (size: number): MediaFile => ({ relpath: `p${size}.jpg`, kind: 'photo', size }) as unknown as MediaFile;
const clip = (size: number): MediaFile => ({ relpath: `c${size}.mp4`, kind: 'video', size }) as unknown as MediaFile;

describe('JobProgress', () => {
  it('pushes phases and totals', () => {
    const { progress, view } = setup();
    progress.phase('scanning');
    progress.totals(5, 1000);
    expect(view).toMatchObject({ phase: 'scanning', files_total: 5, bytes_total: 1000 });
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

  it('counts a transform\'s byte deltas against the stage\'s input like a download, with rate and ETA from the phase start (R532)', () => {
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

  it('counts three instances over the same 1000 bytes as 3000, so the bar is not full after the first of several (96)', () => {
    const { progress, view, tick } = setup();
    progress.totals(2, 5000);
    progress.phase('transforming');
    progress.beginTransforms(transformPassBytes([instance('a'), instance('b'), instance('c')], [photo(600), photo(400)]));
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

  it('adds the passes of instances over disjoint files up to the input once: the bar ends at 100 % and never past it (96)', () => {
    const { progress, view } = setup();
    const files = [photo(600), photo(400), clip(3000)];
    const instances = [instance('photos', ['photo']), instance('clips', ['video']), instance('off', ['photo', 'video'], false)];
    const total = transformPassBytes(instances, files);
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
    expect(transformPassBytes([instance('x'), instance('y')], files)).toBe(8000);
    expect(transformPassBytes([instance('v', ['video'])], [photo(5)])).toBe(0);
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
