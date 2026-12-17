import { jobLog, migrateDb, openDb } from '@aim/core/db';
import type { VolumeRow } from '@aim/core/db';
import type { AimEvent } from '@aim/core/events';
import type { MediaFile } from '@aim/core/plugins';
import { Bus } from './bus.ts';
import { jobLogger, makeExportContext, tokenContextFor } from './context.ts';
import { CancelToken } from './jobs.ts';

const imported = { year: 2026, month: 10, day: 25, hour: 9, minute: 0, second: 0 };
const base = { job: 7, card: 'Card A', label: 'CARD_A', imported, tz: 'UTC', seq: 3 };
const file: MediaFile = {
  path: '/media/aim/x/DCIM/100MSDCF/DSC04512.ARW',
  relpath: 'DCIM/100MSDCF/DSC04512.ARW',
  size: 10,
  mtime: Date.UTC(2026, 9, 23, 23, 30, 0),
  camera: 'ILCE-7M4',
  make: 'SONY',
  kind: 'photo',
  fileRowId: 1,
  variant: 'web',
};

describe('tokenContextFor', () => {
  it('maps a media file and the job base onto a token context', () => {
    const taken = { year: 2026, month: 10, day: 23, hour: 14, minute: 30, second: 12 };
    expect(tokenContextFor({ ...file, taken }, base)).toEqual({
      taken,
      mtime: { year: 2026, month: 10, day: 23, hour: 23, minute: 30, second: 0 },
      imported,
      camera: 'ILCE-7M4',
      make: 'SONY',
      card: 'Card A',
      label: 'CARD_A',
      job: 7,
      filename: 'DSC04512.ARW',
      cardPath: 'DCIM/100MSDCF',
      kind: 'photo',
      seq: 3,
      variant: 'web',
    });
  });

  it('gives the folder of the file on the card as {card_path}, empty at the card’s root', () => {
    const atRoot = tokenContextFor({ ...file, relpath: 'LASTCLIP.TXT' }, base);
    expect([atRoot.cardPath, tokenContextFor(file, base).cardPath]).toEqual(['', 'DCIM/100MSDCF']);
  });

  it('reads the wall clock of taken_at as written when taken is absent', () => {
    expect(tokenContextFor({ ...file, taken_at: '2026-10-23T23:30:12+13:00' }, base).taken).toEqual({
      year: 2026,
      month: 10,
      day: 23,
      hour: 23,
      minute: 30,
      second: 12,
    });
  });

  it('has no capture time without taken or taken_at', () => {
    expect(tokenContextFor(file, base).taken).toBeUndefined();
  });

  it('renders mtime in the given zone', () => {
    expect(tokenContextFor(file, { ...base, tz: 'Pacific/Auckland' }).mtime).toEqual({
      year: 2026,
      month: 10,
      day: 24,
      hour: 12,
      minute: 30,
      second: 0,
    });
  });
});

describe('jobLogger', () => {
  it('stores the line in job_log and sends it on the bus with the same timestamp', () => {
    const db = openDb(':memory:');
    migrateDb(db);
    const bus = new Bus();
    const events: AimEvent[] = [];
    bus.on((e) => events.push(e));
    const at = new Date('2026-10-25T10:00:00.000Z');
    jobLogger(db, bus, 7, () => at)('warn', 'Root is full');
    expect(db.select().from(jobLog).all()).toEqual([
      { job_id: 7, ts: at.toISOString(), level: 'warn', line: 'Root is full' },
    ]);
    expect(events).toEqual([{ type: 'log', job_id: 7, ts: at.toISOString(), level: 'warn', line: 'Root is full' }]);
    db.sqlite.close();
  });
});

describe('makeExportContext', () => {
  it('wires the token, progress, log and token rendering for one job', () => {
    const db = openDb(':memory:');
    migrateDb(db);
    const token = new CancelToken();
    const progress: Array<[number, string | undefined]> = [];
    const volume: VolumeRow = {
      id: 'v1',
      label: 'CARD_A',
      vendor: null,
      model: null,
      fstype: null,
      size: null,
      nickname: 'Card A',
      ignored: 0,
      rules: null,
      first_seen: null,
      last_seen: null,
      source_state: null,
      history_floor: null,
    };
    const ctx = makeExportContext({
      jobId: 7,
      volume,
      workDir: '/config/work/7',
      bytesTotal: 99,
      wantSha1: true,
      token,
      bus: new Bus(),
      db,
      importedAt: imported,
      card: 'Card A',
      tz: 'UTC',
      host: 'ingest-01',
      appVersion: '1.13.0',
      seqOf: () => 3,
      earlierResults: () => [{ exporter_id: 'nas', status: 'done', location: '/nas/A.JPG' }],
      onProgress: (bytes, current) => progress.push([bytes, current]),
    });
    expect(ctx).toMatchObject({
      jobId: 7,
      volume: { id: 'v1', label: 'CARD_A', nickname: 'Card A' },
      workDir: '/config/work/7',
      bytesTotal: 99,
      wantSha1: true,
      tz: 'UTC',
      host: 'ingest-01',
      appVersion: '1.13.0',
    });
    expect(ctx.cancelled()).toBe(false);
    // The job's cancel signal is the context's (R531): a plugin can hand it to a child process.
    expect(ctx.signal).toBe(token.signal);
    expect(ctx.signal?.aborted).toBe(false);
    // An orderly stop is soft: the job's signal aborts and cancelled() holds, but the hard signal (what is in flight) does not, until a cancel makes it hard (D154).
    expect(ctx.hardSignal).toBe(token.hardSignal);
    token.interrupt('interrupted');
    expect(ctx.cancelled()).toBe(true);
    expect(ctx.signal?.aborted).toBe(true);
    expect(ctx.hardSignal?.aborted).toBe(false);
    token.cancel();
    expect(ctx.hardSignal?.aborted).toBe(true);
    ctx.progress(512, 'DCIM/A.JPG');
    expect(progress).toEqual([[512, 'DCIM/A.JPG']]);
    ctx.log('info', 'hello');
    expect(db.select().from(jobLog).all().map((r) => r.line)).toEqual(['hello']);
    expect(ctx.tokenContext(file)).toMatchObject({ job: 7, card: 'Card A', label: 'CARD_A', seq: 3, imported });
    expect(ctx.render('{card} {seq} {label}', file)).toBe('Card A 0003 CARD_A');
    expect(ctx.earlierResults(file)).toEqual([{ exporter_id: 'nas', status: 'done', location: '/nas/A.JPG' }]);
    db.sqlite.close();
  });
});
