import { importedFileExporters, importedFiles, jobFiles, jobs, migrateDb, openDb, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { DEFAULT_EXTENSIONS, parseExtensions } from '@aim/core/settings';
import { uploadVolumeId } from '@aim/core/upload';
import type { ManifestFile } from '@aim/core/upload';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ScannedFile } from '../scan.ts';
import { classifyManifest, unpairAmbiguous } from './manifest.ts';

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

  it('sends a clip’s sidecars with it (D15): a voice memo beside its photo, a camera proxy beside its clip', () => {
    const at = 1_800_000_000_000;
    const picked: ManifestFile[] = [
      { n: 0, relpath: 'IMG_0005.JPG', size: 3, mtime: at, xxh128: 'e'.repeat(32) },
      { n: 1, relpath: 'IMG_0005.wav', size: 7, mtime: at, xxh128: 'f'.repeat(32) },
      { n: 2, relpath: 'PRIVATE/M4ROOT/CLIP/C0001.MP4', size: 11, mtime: at, xxh128: '1'.repeat(32) },
      { n: 3, relpath: 'PRIVATE/M4ROOT/SUB/C0001S03.MP4', size: 2, mtime: at, xxh128: '2'.repeat(32) },
    ];
    expect(classifyManifest(db, VOLUME, picked, extensions, ['nas'])).toEqual({
      send: [0, 1, 2, 3],
      skipped: [],
      ignored: [],
      bytes_to_send: 23,
    });
  });

  it('sends a voice memo whose photo is not in the pick: it is a take of its own, as the job’s scan would have it', () => {
    const picked: ManifestFile[] = [{ n: 0, relpath: 'IMG_0005.wav', size: 7, mtime: 1_800_000_000_000, xxh128: 'f'.repeat(32) }];
    expect(classifyManifest(db, VOLUME, picked, extensions, ['nas'])).toMatchObject({ send: [0], ignored: [], bytes_to_send: 7 });
  });

  it('sends an .xmp with the RAW it shares a folder and stem with, case aside (D15, R254)', () => {
    const at = 1_800_000_000_000;
    const picked: ManifestFile[] = [
      { n: 0, relpath: 'Trip/DSC00003.ARW', size: 9, mtime: at, xxh128: 'e'.repeat(32) },
      { n: 1, relpath: 'Trip/dsc00003.XMP', size: 4, mtime: at, xxh128: 'f'.repeat(32) },
    ];
    expect(classifyManifest(db, VOLUME, picked, extensions, ['nas'])).toEqual({ send: [0, 1], skipped: [], ignored: [], bytes_to_send: 13 });
  });

  it('answers an .xmp with no media file in the pick as a file type: it has nothing to travel with', () => {
    const picked: ManifestFile[] = [{ n: 0, relpath: 'IMG_0005.xmp', size: 7, mtime: 1_800_000_000_000, xxh128: 'f'.repeat(32) }];
    expect(classifyManifest(db, VOLUME, picked, extensions, ['nas'])).toMatchObject({ send: [], ignored: [{ n: 0, reason: 'file_type' }] });
  });

  it('does not send the .xmp of a photo the card already imported: it stays a sidecar of that one, ignored', () => {
    const picked: ManifestFile[] = [
      { n: 0, relpath: 'IMG_0001 2.JPG', size: 5, mtime: 1_800_000_000_000, xxh128: H },
      { n: 1, relpath: 'IMG_0001 2.xmp', size: 4, mtime: 1_800_000_000_000, xxh128: 'f'.repeat(32) },
    ];
    expect(classifyManifest(db, VOLUME, picked, extensions, ['nas'])).toEqual({
      send: [],
      skipped: [{ n: 0, job_id: 7 }],
      ignored: [{ n: 1, reason: 'sidecar' }],
      bytes_to_send: 0,
    });
  });

  it('does not send a sidecar whose path the pick holds twice, and answers it with a reason of its own (D50, R881)', () => {
    const at = 1_800_000_000_000;
    const picked: ManifestFile[] = [
      { n: 0, relpath: 'IMG_0009.CR2', size: 9, mtime: at, xxh128: 'a1'.repeat(16) },
      { n: 1, relpath: 'IMG_0009.xmp', size: 4, mtime: at, xxh128: 'b1'.repeat(16) },
      { n: 2, relpath: 'IMG_0009.CR2', size: 8, mtime: at + 1, xxh128: 'c1'.repeat(16) },
      { n: 3, relpath: 'IMG_0009.xmp', size: 5, mtime: at + 1, xxh128: 'd1'.repeat(16) },
    ];
    expect(classifyManifest(db, VOLUME, picked, extensions, ['nas'])).toEqual({
      send: [0, 2],
      skipped: [],
      ignored: [
        { n: 1, reason: 'same_path' },
        { n: 3, reason: 'same_path' },
      ],
      bytes_to_send: 17,
    });
  });

  it('does not send an essential audio channel whose path the pick holds twice either: its clips are to fail for want of it (R860, R881)', () => {
    const at = 1_800_000_000_000;
    const picked: ManifestFile[] = [
      { n: 0, relpath: 'CONTENTS/VIDEO/0001AB.MXF', size: 9, mtime: at, xxh128: 'a2'.repeat(16) },
      { n: 1, relpath: 'CONTENTS/AUDIO/0001AB00.MXF', size: 4, mtime: at, xxh128: 'b2'.repeat(16) },
      { n: 2, relpath: 'CONTENTS/VIDEO/0001AB.MXF', size: 8, mtime: at + 1, xxh128: 'c2'.repeat(16) },
      { n: 3, relpath: 'CONTENTS/AUDIO/0001AB00.MXF', size: 5, mtime: at + 1, xxh128: 'd2'.repeat(16) },
    ];
    expect(classifyManifest(db, VOLUME, picked, extensions, ['nas'])).toMatchObject({
      send: [0, 2],
      ignored: [
        { n: 1, reason: 'same_path_essential' },
        { n: 3, reason: 'same_path_essential' },
      ],
    });
  });

  it('does not send the one sidecar of two clips of one path either, nor the one essential channel, and says which fails its clips (D50)', () => {
    const at = 1_800_000_000_000;
    const picked: ManifestFile[] = [
      { n: 0, relpath: 'IMG_0010.CR2', size: 9, mtime: at, xxh128: 'a3'.repeat(16) },
      { n: 1, relpath: 'IMG_0010.xmp', size: 4, mtime: at, xxh128: 'b3'.repeat(16) },
      { n: 2, relpath: 'IMG_0010.CR2', size: 8, mtime: at + 1, xxh128: 'c3'.repeat(16) },
      { n: 3, relpath: 'CONTENTS/VIDEO/0004AB.MXF', size: 7, mtime: at, xxh128: 'd3'.repeat(16) },
      { n: 4, relpath: 'CONTENTS/AUDIO/0004AB00.MXF', size: 3, mtime: at, xxh128: 'e3'.repeat(16) },
      { n: 5, relpath: 'CONTENTS/VIDEO/0004AB.MXF', size: 6, mtime: at + 1, xxh128: 'f3'.repeat(16) },
    ];
    expect(classifyManifest(db, VOLUME, picked, extensions, ['nas'])).toMatchObject({
      send: [0, 2, 3, 5],
      ignored: [
        { n: 1, reason: 'same_path' },
        { n: 4, reason: 'same_path_essential' },
      ],
    });
  });

  it('does not send the sidecar of a clip path the pick holds twice when one of the twins is already imported (D50, R882)', () => {
    const at = 1_800_000_000_000;
    const picked: ManifestFile[] = [
      // The card's imported IMG_0001.JPG (the beforeEach row: 5 bytes, mtime 1.7e12), picked again with its own bytes.
      { n: 0, relpath: 'IMG_0001.JPG', size: 5, mtime: 1_700_000_000_000, xxh128: H },
      { n: 1, relpath: 'IMG_0001.JPG', size: 9, mtime: at, xxh128: 'a4'.repeat(16) },
      { n: 2, relpath: 'IMG_0001.xmp', size: 4, mtime: at, xxh128: 'b4'.repeat(16) },
    ];
    // The pending twin would take the one .xmp, which may belong to the imported one.
    expect(classifyManifest(db, VOLUME, picked, extensions, ['nas'])).toEqual({
      send: [1],
      skipped: [{ n: 0, job_id: 7 }],
      ignored: [{ n: 2, reason: 'same_path' }],
      bytes_to_send: 9,
    });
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

describe('unpairAmbiguous', () => {
  const clip = (sidecars: string[]): ScannedFile =>
    ({ relpath: 'CONTENTS/VIDEO/0001AB.MXF', size: 1, mtime: 1, classification: { status: 'pending' }, ext: 'mxf', kind: 'video', sidecars }) as ScannedFile;

  it('takes back a path a clip lists twice, but keeps an essential one listed once so its exporter fails the clip', () => {
    const file = clip(['CONTENTS/AUDIO/0001AB00.MXF', 'CONTENTS/AUDIO/0001AB00.MXF', 'CONTENTS/CLIP/0001AB.XML', 'CONTENTS/CLIP/0001AB.XML', 'CONTENTS/ICON/0001AB.BMP']);
    expect(unpairAmbiguous([file])).toEqual({
      paths: ['CONTENTS/AUDIO/0001AB00.MXF', 'CONTENTS/CLIP/0001AB.XML'],
      essential: ['CONTENTS/AUDIO/0001AB00.MXF'],
    });
    expect(file.sidecars).toEqual(['CONTENTS/AUDIO/0001AB00.MXF', 'CONTENTS/ICON/0001AB.BMP']);
  });

  it('takes back the only sidecar of a clip whose path is held twice, and lists an essential one on both clips', () => {
    const optional = clip(['Trip/IMG_1.xmp']);
    const twin = clip([]);
    optional.relpath = twin.relpath = 'Trip/IMG_1.CR2';
    expect(unpairAmbiguous([optional, twin])).toEqual({ paths: ['Trip/IMG_1.xmp'], essential: [] });
    expect(optional.sidecars).toEqual([]);

    const owner = clip(['CONTENTS/AUDIO/0001AB00.MXF']);
    const second = clip([]);
    expect(unpairAmbiguous([owner, second])).toEqual({ paths: ['CONTENTS/AUDIO/0001AB00.MXF'], essential: ['CONTENTS/AUDIO/0001AB00.MXF'] });
    expect([owner.sidecars, second.sidecars]).toEqual([['CONTENTS/AUDIO/0001AB00.MXF'], ['CONTENTS/AUDIO/0001AB00.MXF']]);
  });

  it('counts every picked file of a clip path, an already imported one too (R882)', () => {
    const pending = clip(['Trip/IMG_1.xmp']);
    const imported = clip([]);
    pending.relpath = imported.relpath = 'Trip/IMG_1.CR2';
    imported.classification = { status: 'skipped', reason: 'already_imported', previousJobId: 3 } as ScannedFile['classification'];
    expect(unpairAmbiguous([pending, imported])).toEqual({ paths: ['Trip/IMG_1.xmp'], essential: [] });
    expect(pending.sidecars).toEqual([]);
  });

  it('leaves a clip whose sidecars are each listed once as it is', () => {
    const file = clip(['CONTENTS/AUDIO/0001AB00.MXF']);
    expect(unpairAmbiguous([file])).toEqual({ paths: [], essential: [] });
    expect(file.sidecars).toEqual(['CONTENTS/AUDIO/0001AB00.MXF']);
  });
});
