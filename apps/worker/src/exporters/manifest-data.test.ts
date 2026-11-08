import { createHash } from 'node:crypto';
import type { EarlierResult, MediaFile } from '@aim/core/plugins';
import { makeTestContext } from '../../test/helpers/context.ts';
import { buildManifest, idempotencyKey, sampleManifest } from './manifest-data.ts';

const TAKEN = '2026-10-23T14:30:12';
const MTIME = Date.UTC(2026, 9, 23, 14, 30, 12);

const photo: MediaFile = {
  path: '/card/DCIM/100MSDCF/DSC00001.JPG',
  relpath: 'DCIM/100MSDCF/DSC00001.JPG',
  size: 1000,
  mtime: MTIME,
  taken_at: TAKEN,
  kind: 'photo',
  checksum: 'aa'.repeat(16),
  sha1: 'bb'.repeat(20),
  fileRowId: 1,
};
const proxy: MediaFile = {
  path: '/work/proxy.mp4',
  relpath: 'DCIM/100MSDCF/DSC00002.MP4',
  size: 50,
  mtime: MTIME,
  kind: 'video',
  variant: 'proxy',
  derivedFrom: 'DCIM/100MSDCF/DSC00002.MP4',
  fileRowId: 2,
};
const clip: MediaFile = { ...proxy, path: '/card/DSC00002.MP4', size: 500, variant: undefined, derivedFrom: undefined };

const nas: EarlierResult = { exporter_id: 'nas', status: 'done', location: '/nas/2026/DSC00001.JPG', verified: true };
const failed: EarlierResult = { exporter_id: 'cloud', status: 'failed', error: 'HTTP 500' };

describe('buildManifest', () => {
  const earlier = new Map<number, readonly EarlierResult[]>([[1, [nas, failed]]]);

  it('describes the job: id, card, volume, host, version, the job start as an ISO instant and the idempotency key', () => {
    const ctx = makeTestContext({ jobId: 7, earlierResults: earlier });
    const manifest = buildManifest([photo, clip], ctx);
    expect(manifest.schema_version).toBe(1);
    expect(manifest).not.toHaveProperty('test');
    expect(manifest.job).toMatchObject({ id: 7, volume_id: 'fake-test', card: 'TEST', host: 'test-host', app_version: '0.0.0-test' });
    expect(manifest.job).not.toHaveProperty('nickname');
    expect(new Date(manifest.job.started_at).toISOString()).toBe(manifest.job.started_at);
    expect(manifest.job.idempotency_key).toBe(idempotencyKey(7, [photo, clip]));
    void ctx.cleanup();
  });

  it('names the nickname when the card has one, and the card by it', () => {
    const ctx = makeTestContext();
    const named = { ...ctx, volume: { ...ctx.volume, nickname: 'Camera A' }, tokenContext: (f: MediaFile) => ({ ...ctx.tokenContext(f), card: 'Camera A' }) };
    expect(buildManifest([photo], named).job).toMatchObject({ card: 'Camera A', nickname: 'Camera A' });
    void ctx.cleanup();
  });

  it('lists a file with its size, ISO times, kind, hashes and what earlier instances reported', () => {
    const ctx = makeTestContext({ earlierResults: earlier });
    expect(buildManifest([photo], ctx).files).toEqual([
      {
        relpath: 'DCIM/100MSDCF/DSC00001.JPG',
        size: 1000,
        mtime: '2026-10-23T14:30:12.000Z',
        taken_at: TAKEN,
        kind: 'photo',
        hashes: { xxh128: 'aa'.repeat(16), sha1: 'bb'.repeat(20) },
        locations: [
          { exporter_id: 'nas', status: 'done', location: '/nas/2026/DSC00001.JPG', verified: true },
          { exporter_id: 'cloud', status: 'failed' },
        ],
      },
    ]);
    void ctx.cleanup();
  });

  it('leaves out what a file does not have: no capture time, no hashes, no earlier results', () => {
    const ctx = makeTestContext();
    const [entry] = buildManifest([clip], ctx).files;
    expect(entry).toEqual({ relpath: clip.relpath, size: 500, mtime: '2026-10-23T14:30:12.000Z', kind: 'video', hashes: {}, locations: [] });
    void ctx.cleanup();
  });

  it('gives a derived file an entry of its own with its variant and the file it derives from', () => {
    const ctx = makeTestContext();
    const files = buildManifest([clip, proxy], ctx).files;
    expect(files.map((f) => [f.relpath, f.variant, f.derived_from])).toEqual([
      [clip.relpath, undefined, undefined],
      [proxy.relpath, 'proxy', proxy.relpath],
    ]);
    void ctx.cleanup();
  });
});

describe('idempotencyKey', () => {
  const expected = (text: string): string => createHash('sha256').update(text).digest('hex');

  it('is the SHA-256 of the job id and the sorted relpath[/variant] list', () => {
    expect(idempotencyKey(7, [photo, proxy])).toBe(expected(`7\n${photo.relpath}\n${proxy.relpath}/proxy`));
  });

  it('does not depend on the order of the files', () => {
    expect(idempotencyKey(7, [proxy, photo])).toBe(idempotencyKey(7, [photo, proxy]));
  });

  it('changes with the job, with a file and with a variant', () => {
    const keys = [idempotencyKey(7, [photo]), idempotencyKey(8, [photo]), idempotencyKey(7, [photo, clip]), idempotencyKey(7, [photo, proxy])];
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('sampleManifest', () => {
  it('is a test manifest of job 0 with two sample files, one of them with an earlier result', () => {
    const sample = sampleManifest();
    expect(sample).toMatchObject({ schema_version: 1, test: true, job: { id: 0 } });
    expect(sample.files).toHaveLength(2);
    expect(sample.files.some((f) => f.locations.length > 0)).toBe(true);
    expect(sample.job.idempotency_key).toMatch(/^[0-9a-f]{64}$/);
  });
});
