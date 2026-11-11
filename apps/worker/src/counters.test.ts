import type { ExportResultRow, JobFileRow } from '@aim/core/db';
import { countsFromRows, dateRange, fileStatusFrom, finalStatus } from './counters.ts';
import type { Counts } from './counters.ts';

let nextId = 1;
function row(relpath: string, status: string, extra: Partial<JobFileRow> = {}): JobFileRow {
  return {
    id: nextId++,
    job_id: 1,
    relpath,
    size: 100,
    mtime: 0,
    taken_at: '2026-10-23T14:30:00',
    camera: null,
    thumb: 0,
    checksum: null,
    status,
    reason: null,
    previous_job_id: null,
    error: null,
    support: null,
    merged_head: null,
    ...extra,
  };
}

function result(fileRowId: number, exporterId: string, status: string, verified: number | null = 1): ExportResultRow {
  return { job_id: 1, file_rowid: fileRowId, exporter_id: exporterId, status, location: '/x', verified, error: null, variant: null, destination: null };
}

const zero: Counts = {
  total: 0,
  imported: 0,
  partial: 0,
  skipped: 0,
  atDestination: 0,
  ignored: 0,
  failed: 0,
  cancelled: 0,
  photos: 0,
  videos: 0,
  audio: 0,
  bytes: 0,
  verified: 0,
  suspicious: 0,
};

describe('countsFromRows', () => {
  it('counts a full inventory', () => {
    const rows = [
      row('DCIM/100/A.JPG', 'imported'),
      row('DCIM/100/B.ARW', 'imported', { size: 300 }),
      row('DCIM/100/C.MP4', 'partial', { size: 50 }),
      row('DCIM/100/D.JPG', 'failed', { reason: 'read_error', taken_at: null }),
      row('DCIM/100/E.JPG', 'skipped', { reason: 'already_imported', taken_at: null }),
      row('DCIM/100/F.LRV', 'ignored', { reason: 'file_type', taken_at: null }),
      row('DCIM/100/._A.JPG', 'ignored', { reason: 'hidden', taken_at: null }),
      row('DCIM/100/G.MOV', 'cancelled', { taken_at: null }),
    ];
    const results = [result(rows[0].id, 'nas', 'done'), result(rows[1].id, 'nas', 'skipped', 0)];
    expect(countsFromRows(rows, results)).toEqual({
      total: 8,
      imported: 2,
      partial: 1,
      skipped: 1,
      atDestination: 0,
      ignored: 2,
      failed: 1,
      cancelled: 1,
      photos: 4,
      videos: 2,
      audio: 0,
      bytes: 450,
      verified: 1,
      suspicious: 0,
    });
  });

  it('counts audio apart from photos and videos, a file no instance takes included', () => {
    const rows = [
      row('FOLDER01/ZOOM0001.WAV', 'imported'),
      row('FOLDER01/ZOOM0002.WAV', 'skipped', { reason: 'not_taken' }),
      row('FOLDER01/ZOOM0003.WAV', 'ignored', { reason: 'sidecar' }),
      row('DCIM/100/A.JPG', 'imported'),
    ];
    expect(countsFromRows(rows, [])).toMatchObject({ photos: 1, videos: 0, audio: 2 });
  });

  it('leaves a support file out of the photo, video and audio tallies, whatever became of its copy, and counts it as ignored when it landed', () => {
    const rows = [
      row('DCIM/100/A.JPG', 'imported'),
      row('XDROOT/MEDIAPRO.XML', 'ignored', { reason: 'support' }),
      row('XDROOT/DISCMETA.XML', 'failed', { reason: 'support' }),
      row('XDROOT/INDEX.BIN', 'partial', { reason: 'support' }),
    ];
    const counts = countsFromRows(rows, []);
    expect([counts.photos, counts.videos, counts.audio, counts.ignored, counts.failed, counts.imported]).toEqual([1, 0, 0, 1, 1, 1]);
  });

  it('leaves out of the tallies a support file the run names, though a card read error gave its row the reason read_error', () => {
    const lost = row('XDROOT/MEDIAPRO.XML', 'failed', { reason: 'read_error', taken_at: null });
    const rows = [row('DCIM/100/A.JPG', 'imported'), lost];
    const counts = countsFromRows(rows, [], new Set([lost.id]));
    expect([counts.photos, counts.failed, counts.suspicious]).toEqual([1, 1, 0]);
    expect(countsFromRows(rows, []).photos).toBe(2);
  });

  it('leaves out of the tallies a row marked support in the database, whatever its reason or status (M7: the crash path has no run state)', () => {
    const lost = row('XDROOT/MEDIAPRO.XML', 'failed', { reason: 'read_error', taken_at: null, support: 1 });
    const waiting = row('XDROOT/INDEX.BIN', 'cancelled', { support: 1 });
    const rows = [row('DCIM/100/A.JPG', 'imported'), lost, waiting];
    const counts = countsFromRows(rows, []);
    expect([counts.photos, counts.failed, counts.cancelled, counts.suspicious, counts.bytes]).toEqual([1, 1, 1, 0, 100]);
  });

  it('does not count a verified support file in verified (511)', () => {
    const media = row('DCIM/100/A.JPG', 'imported');
    const support = row('XDROOT/INDEX.BIN', 'partial', { support: 1 });
    const named = row('XDROOT/LAST.TXT', 'partial', { reason: 'support' });
    const results = [result(media.id, 'nas', 'done'), result(support.id, 'nas', 'done'), result(named.id, 'nas', 'done')];
    expect(countsFromRows([media, support, named], results).verified).toBe(1);
    expect(countsFromRows([media, support], results, new Set([support.id])).verified).toBe(1);
  });

  it('is all zeros for an empty job', () => {
    expect(countsFromRows([], [])).toEqual(zero);
  });

  it('counts a verified file once and only when it landed', () => {
    const landed = row('A.JPG', 'partial');
    const failed = row('B.JPG', 'failed');
    const results = [
      result(landed.id, 'nas', 'done'),
      result(landed.id, 'usb', 'done'),
      result(failed.id, 'nas', 'failed'),
    ];
    expect(countsFromRows([landed, failed], results).verified).toBe(1);
  });

  it('flags landed files with no capture date or one before 2001 as suspicious', () => {
    const rows = [
      row('A.JPG', 'imported', { taken_at: null }),
      row('B.JPG', 'partial', { taken_at: '1999-12-31T10:00:00' }),
      row('C.JPG', 'imported', { taken_at: '2001-01-01T00:00:00' }),
      row('D.JPG', 'cancelled', { taken_at: null }),
      row('E.JPG', 'failed', { taken_at: null }),
    ];
    expect(countsFromRows(rows, []).suspicious).toBe(2);
  });
});

describe('dateRange', () => {
  it('is the min and max capture time of the rows that have one', () => {
    const rows = [
      row('A.JPG', 'imported', { taken_at: '2026-10-23T14:30:00' }),
      row('B.JPG', 'imported', { taken_at: '2026-10-21T09:00:00' }),
      row('C.JPG', 'skipped', { taken_at: null }),
      row('D.MP4', 'imported', { taken_at: '2026-10-24T01:30:00' }),
    ];
    expect(dateRange(rows)).toEqual({ date_min: '2026-10-21T09:00:00', date_max: '2026-10-24T01:30:00' });
  });

  it('is null at both ends when no row has a capture time', () => {
    expect(dateRange([row('A.JPG', 'skipped', { taken_at: null })])).toEqual({ date_min: null, date_max: null });
  });
});

describe('finalStatus', () => {
  const c = (patch: Partial<Counts>): Counts => ({ ...zero, ...patch });

  it('is cancelled whenever the job was cancelled', () => {
    expect(finalStatus(c({ imported: 3 }), undefined, true)).toBe('cancelled');
    expect(finalStatus(c({ failed: 3 }), 'boom', true)).toBe('cancelled');
  });

  it('is failed on a fatal error or when nothing landed and something failed', () => {
    expect(finalStatus(c({ imported: 5 }), 'Mount failed')).toBe('failed');
    expect(finalStatus(c({ failed: 2, skipped: 3 }))).toBe('failed');
  });

  it('counts files found at the destination as landed: partial, not failed', () => {
    expect(finalStatus(c({ skipped: 4, atDestination: 4, failed: 1 }))).toBe('partial');
    expect(finalStatus(c({ skipped: 5, atDestination: 5 }))).toBe('success');
  });

  it('is partial when some files failed or are partial', () => {
    expect(finalStatus(c({ imported: 4, failed: 1 }))).toBe('partial');
    expect(finalStatus(c({ partial: 5 }))).toBe('partial');
  });

  it('is partial when a transform failed for a file, even with every file imported', () => {
    expect(finalStatus(c({ imported: 5 }), undefined, false, 1)).toBe('partial');
    expect(finalStatus(c({ imported: 5 }), undefined, false, 0)).toBe('success');
    expect(finalStatus(c({ imported: 5 }), undefined, true, 2)).toBe('cancelled');
    expect(finalStatus(c({ failed: 5 }), undefined, false, 2)).toBe('failed');
  });

  it('is success otherwise, including a card with nothing new', () => {
    expect(finalStatus(c({ imported: 5, ignored: 2 }))).toBe('success');
    expect(finalStatus(c({ skipped: 5 }))).toBe('success');
    expect(finalStatus(zero)).toBe('success');
  });
});

describe('fileStatusFrom', () => {
  const ids = ['nas', 'usb'];
  const r = (exporterId: string, status: string) => result(1, exporterId, status);

  it('is imported when every instance did or skipped it', () => {
    expect(fileStatusFrom([r('nas', 'done'), r('usb', 'skipped')], ids, false)).toBe('imported');
  });

  it('is skipped (at_destination) only when every instance skipped it (R25)', () => {
    expect(fileStatusFrom([r('nas', 'skipped'), r('usb', 'skipped')], ids, false)).toBe('skipped');
    expect(fileStatusFrom([r('nas', 'skipped'), r('usb', 'skipped')], ids, true)).toBe('skipped');
    expect(fileStatusFrom([r('nas', 'skipped'), r('usb', 'done')], ids, false)).toBe('imported');
    expect(fileStatusFrom([r('nas', 'skipped'), r('usb', 'failed')], ids, false)).toBe('partial');
  });

  it('counts an at_destination skip as skipped, not as landed', () => {
    const skipped = row('A.JPG', 'skipped', { reason: 'at_destination' });
    const c = countsFromRows([skipped], [result(skipped.id, 'nas', 'skipped')]);
    expect(c).toMatchObject({ skipped: 1, atDestination: 1, imported: 0, photos: 1, bytes: 0, verified: 0 });
  });

  it('is partial when some instances failed and failed when all did', () => {
    expect(fileStatusFrom([r('nas', 'done'), r('usb', 'failed')], ids, false)).toBe('partial');
    expect(fileStatusFrom([r('nas', 'failed'), r('usb', 'failed')], ids, false)).toBe('failed');
  });

  it('is cancelled when results are missing because the job was cancelled', () => {
    expect(fileStatusFrom([r('nas', 'done')], ids, true)).toBe('cancelled');
    expect(fileStatusFrom([], ids, true)).toBe('cancelled');
  });

  it('counts a missing result as a failure when the job was not cancelled', () => {
    expect(fileStatusFrom([r('nas', 'done')], ids, false)).toBe('partial');
    expect(fileStatusFrom([], ids, false)).toBe('failed');
  });

  it('takes every row of an instance for the file: any failure fails it, done and skipped make done (R127)', () => {
    // Two rows per instance: the original's and its proxy's.
    const two = (nas: string[], usb: string[]) =>
      fileStatusFrom([...nas.map((s) => r('nas', s)), ...usb.map((s) => r('usb', s))], ids, false, 2);
    // The last row no longer wins: a failed original before a done proxy still fails the instance.
    expect(two(['failed', 'done'], ['done', 'done'])).toBe('partial');
    expect(two(['done', 'failed'], ['failed', 'done'])).toBe('failed');
    expect(two(['skipped', 'done'], ['skipped', 'skipped'])).toBe('imported');
    expect(two(['skipped', 'skipped'], ['skipped', 'skipped'])).toBe('skipped');
  });

  it('counts an instance short of the results it owes the file (one per file it exports) as missing', () => {
    const results = [r('nas', 'done'), r('nas', 'done'), r('usb', 'done')];
    expect(fileStatusFrom(results, ids, true, 2)).toBe('cancelled');
    expect(fileStatusFrom(results, ids, false, 2)).toBe('partial');
  });

  it('ignores results from instances that are not enabled', () => {
    expect(fileStatusFrom([r('nas', 'done'), r('usb', 'done'), r('old', 'failed')], ids, false)).toBe('imported');
  });

  it('never calls a file imported when there was no instance to send it to', () => {
    expect(fileStatusFrom([], [], false)).toBe('failed');
    expect(fileStatusFrom([], [], true)).toBe('cancelled');
  });
});
