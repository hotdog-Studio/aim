import { importedFileExporters, importedFiles, jobFiles, jobs, migrateDb, openDb, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { DEFAULT_EXTENSIONS, parseExtensions } from '@aim/core/settings';
import { uploadVolumeId } from '@aim/core/upload';
import type { ManifestFile } from '@aim/core/upload';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { classifyManifest } from './manifest.ts';

const VOLUME = uploadVolumeId('0123456789abcdef0123456789abcdef');
const H = 'a'.repeat(32);
const extensions = parseExtensions(DEFAULT_EXTENSIONS);

/** The four picked files: H again under a new name and time, a Finder index, a note and a new photo. */
const MANIFEST: ManifestFile[] = [
  { n: 0, relpath: 'IMG_0001 2.JPG', size: 5, mtime: 1_800_000_000_000, xxh128: H },
  { n: 1, relpath: '.DS_Store', size: 6, mtime: 1_800_000_000_000, xxh128: 'b'.repeat(32) },
  { n: 2, relpath: 'notes.txt', size: 4, mtime: 1_800_000_000_000, xxh128: 'c'.repeat(32) },
  { n: 3, relpath: 'IMG_0002.JPG', size: 3, mtime: 1_800_000_000_000, xxh128: 'd'.repeat(32) },
];

describe('classifyManifest', () => {
  let db: Db;
  beforeEach(() => {
    db = openDb(':memory:');
    migrateDb(db);
    // The card imported one file (key K = IMG_0001.JPG, 5 bytes, mtime 1.7e12; hash H) in job 7, to `nas`.
    const key = { volume_id: VOLUME, relpath: 'IMG_0001.JPG', size: 5, mtime: 1_700_000_000_000 };
    db.insert(volumes).values({ id: VOLUME, model: 'Upload', fstype: 'upload' }).run();
    db.insert(jobs).values({ id: 7, volume_id: VOLUME, status: 'success' }).run();
    db.insert(jobFiles).values({ job_id: 7, relpath: key.relpath, size: key.size, mtime: key.mtime, checksum: H, status: 'imported' }).run();
    db.insert(importedFiles).values({ ...key, job_id: 7 }).run();
    db.insert(importedFileExporters).values({ ...key, exporter_id: 'nas', job_id: 7 }).run();
  });
  afterEach(() => db.sqlite.close());

  it('sends only the new photo: the known hash is skipped with its job, the hidden file and the note are ignored', () => {
    expect(classifyManifest(db, VOLUME, MANIFEST, extensions, ['nas'])).toEqual({
      send: [3],
      skipped: [{ n: 0, job_id: 7 }],
      ignored: [
        { n: 1, reason: 'hidden' },
        { n: 2, reason: 'file_type' },
      ],
      bytes_to_send: 3,
    });
  });

  it('answers a clip’s sidecar in the pick as a sidecar, not as a file to send (M12): a voice memo beside its photo, a camera proxy beside its clip', () => {
    const at = 1_800_000_000_000;
    const picked: ManifestFile[] = [
      { n: 0, relpath: 'IMG_0005.JPG', size: 3, mtime: at, xxh128: 'e'.repeat(32) },
      { n: 1, relpath: 'IMG_0005.wav', size: 7, mtime: at, xxh128: 'f'.repeat(32) },
      { n: 2, relpath: 'PRIVATE/M4ROOT/CLIP/C0001.MP4', size: 11, mtime: at, xxh128: '1'.repeat(32) },
      { n: 3, relpath: 'PRIVATE/M4ROOT/SUB/C0001S03.MP4', size: 2, mtime: at, xxh128: '2'.repeat(32) },
    ];
    expect(classifyManifest(db, VOLUME, picked, extensions, ['nas'])).toEqual({
      send: [0, 2],
      skipped: [],
      ignored: [
        { n: 1, reason: 'sidecar' },
        { n: 3, reason: 'sidecar' },
      ],
      bytes_to_send: 14,
    });
  });

  it('sends a voice memo whose photo is not in the pick: it is a take of its own, as the job’s scan would have it', () => {
    const picked: ManifestFile[] = [{ n: 0, relpath: 'IMG_0005.wav', size: 7, mtime: 1_800_000_000_000, xxh128: 'f'.repeat(32) }];
    expect(classifyManifest(db, VOLUME, picked, extensions, ['nas'])).toMatchObject({ send: [0], ignored: [], bytes_to_send: 7 });
  });

  it('leaves a plain sidecar file type (an .xmp) answered as a file type: an upload lists none (R254)', () => {
    const picked: ManifestFile[] = [
      { n: 0, relpath: 'IMG_0005.JPG', size: 3, mtime: 1_800_000_000_000, xxh128: 'e'.repeat(32) },
      { n: 1, relpath: 'IMG_0005.xmp', size: 7, mtime: 1_800_000_000_000, xxh128: 'f'.repeat(32) },
    ];
    expect(classifyManifest(db, VOLUME, picked, extensions, ['nas'])).toMatchObject({ send: [0], ignored: [{ n: 1, reason: 'file_type' }] });
  });

  it('sends the known hash too when an exporter in play has no record of it, and writes no row', () => {
    const check = classifyManifest(db, VOLUME, MANIFEST, extensions, ['nas', 'immich']);
    expect(check.send).toEqual([0, 3]);
    expect(check.skipped).toEqual([]);
    expect(check.bytes_to_send).toBe(8);
    expect(db.select().from(jobs).all()).toHaveLength(1);
    expect(db.select().from(jobFiles).all()).toHaveLength(1);
  });
});
