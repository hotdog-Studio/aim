import { importedFileExporters, importedFiles, migrateDb, openDb } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { SourceFile, SourceSession } from '@aim/core/plugins';
import { afterEach, describe, expect, it } from 'vitest';
import { classifyFile, dedupeKey, loadImportedKeys, scanVolume } from './scan.ts';
import type { ImportedEntry } from './scan.ts';

const extensions = new Set(['jpg', 'arw', 'mp4']);
const f = (relpath: string, size = 10, mtime = 100, readError?: string): SourceFile =>
  readError === undefined ? { relpath, size, mtime } : { relpath, size, mtime, readError };

function stub(files: SourceFile[]): SourceSession {
  return {
    volumeId: 'vol',
    hasDcim: () => Promise.resolve(true),
    list: async function* () {
      for (const file of files) yield file;
    },
    materialize: () => Promise.reject(new Error('unused')),
    close: () => Promise.resolve(),
  } as unknown as SourceSession;
}

/** The index holding `relpath` (size 10, mtime 100) from job `jobId`, for `exporters`: every instance by default (indexed before 0003). */
const indexed = (relpath: string, jobId: number, exporters: ImportedEntry['exporters'] = 'all'): Map<string, ImportedEntry> =>
  new Map([[dedupeKey('vol', relpath, 10, 100), { jobId, exporters }]]);

const base = { requireDcim: true, extensions, sidecars: true, imported: new Map<string, ImportedEntry>(), instances: ['nas'] };

describe('classifyFile', () => {
  const opts = { volumeId: 'vol', extensions, imported: new Map<string, ImportedEntry>(), instances: ['nas'] };

  it('ignores non-listed extensions as file_type', () => {
    expect(classifyFile(f('DCIM/100/GOPR0001.LRV'), opts)).toEqual({
      status: 'ignored',
      reason: 'file_type',
    });
  });

  it('ignores hidden files', () => {
    expect(classifyFile(f('DCIM/100/._DSC.JPG'), opts)).toEqual({
      status: 'ignored',
      reason: 'hidden',
    });
  });

  it('skips already imported files with the previous job id', () => {
    const imported = indexed('DCIM/100/A.JPG', 7);
    expect(classifyFile(f('DCIM/100/A.JPG'), { ...opts, imported })).toEqual({
      status: 'skipped',
      reason: 'already_imported',
      previousJobId: 7,
    });
  });

  it('treats a different size as pending', () => {
    const imported = indexed('DCIM/100/A.JPG', 7);
    expect(classifyFile(f('DCIM/100/A.JPG', 11), { ...opts, imported })).toEqual({
      status: 'pending',
    });
  });

  it('runs a known file only for the instances without a record', () => {
    const two = { ...opts, instances: ['nas', 'backup'] };
    const a = f('DCIM/100/A.JPG');
    expect(classifyFile(a, { ...two, imported: indexed(a.relpath, 1, new Set(['nas'])) })).toEqual({
      status: 'pending',
      only: ['backup'],
    });
    const skipped = { status: 'skipped', reason: 'already_imported', previousJobId: 1 };
    expect(classifyFile(a, { ...two, imported: indexed(a.relpath, 1, new Set(['nas', 'backup'])) })).toEqual(skipped);
    expect(classifyFile(a, { ...two, imported: indexed(a.relpath, 1, 'all') })).toEqual(skipped);
    expect(classifyFile(a, two)).toEqual({ status: 'pending' });
  });

  it('lists the missing instances in the job order, ignoring records of instances the job does not run', () => {
    const imported = indexed('DCIM/100/A.JPG', 2, new Set(['usb', 'cloud']));
    expect(classifyFile(f('DCIM/100/A.JPG'), { ...opts, imported, instances: ['nas', 'cloud', 'backup'] })).toEqual({
      status: 'pending',
      only: ['nas', 'backup'],
    });
  });

  it('fails entries with a readError', () => {
    expect(classifyFile(f('DCIM/100/A.JPG', 0, 0, 'EIO'), opts)).toEqual({
      status: 'failed',
      reason: 'read_error',
      error: 'EIO',
    });
  });

  it('fails an unreadable directory entry whatever its name', () => {
    expect(classifyFile(f('DCIM/101X', 0, 0, 'EACCES'), opts)).toEqual({
      status: 'failed',
      reason: 'read_error',
      error: 'EACCES',
    });
  });
});

describe('scanVolume', () => {
  it('requireDcim true scans only DCIM (case-insensitive)', async () => {
    const out = await scanVolume(
      stub([f('DCIM/100/A.JPG'), f('dcim/100/B.JPG'), f('REC001.MP4')]),
      base,
    );
    expect(out.map((x) => x.relpath)).toEqual(['DCIM/100/A.JPG', 'dcim/100/B.JPG']);
  });

  it('requireDcim false scans everything', async () => {
    const out = await scanVolume(stub([f('REC001.MP4'), f('DCIM/100/A.JPG')]), {
      ...base,
      requireDcim: false,
    });
    expect(out.map((x) => x.relpath)).toEqual(['DCIM/100/A.JPG', 'REC001.MP4']);
  });

  it('marks videos', async () => {
    const [v, p] = await scanVolume(stub([f('DCIM/1/A.MP4'), f('DCIM/1/B.JPG')]), base);
    expect(v?.kind).toBe('video');
    expect(p?.kind).toBe('photo');
    expect(v?.ext).toBe('mp4');
  });

  it('attaches sidecars to a pending parent', async () => {
    const out = await scanVolume(stub([f('DCIM/100/DSC.xmp'), f('DCIM/100/DSC.ARW')]), base);
    expect(out[0]?.relpath).toBe('DCIM/100/DSC.ARW');
    expect(out[0]?.sidecars).toEqual(['DCIM/100/DSC.xmp']);
    expect(out[1]?.classification).toEqual({ status: 'ignored', reason: 'sidecar' });
  });

  it('leaves sidecars as file_type when sidecars is false', async () => {
    const out = await scanVolume(stub([f('DCIM/100/DSC.ARW'), f('DCIM/100/DSC.xmp')]), {
      ...base,
      sidecars: false,
    });
    expect(out[0]?.sidecars).toEqual([]);
    expect(out[1]?.classification).toEqual({ status: 'ignored', reason: 'file_type' });
  });

  it('marks but does not attach a sidecar of a skipped parent', async () => {
    const imported = indexed('DCIM/100/DSC.ARW', 3);
    const out = await scanVolume(stub([f('DCIM/100/DSC.ARW'), f('DCIM/100/DSC.xmp')]), {
      ...base,
      imported,
    });
    expect(out[0]?.classification.status).toBe('skipped');
    expect(out[0]?.sidecars).toEqual([]);
    expect(out[1]?.classification).toEqual({ status: 'ignored', reason: 'sidecar' });
  });

  it('attaches sidecars to a file re-run for a new instance', async () => {
    const out = await scanVolume(stub([f('DCIM/100/DSC.ARW'), f('DCIM/100/DSC.xmp')]), {
      ...base,
      imported: indexed('DCIM/100/DSC.ARW', 3, new Set(['nas'])),
      instances: ['nas', 'backup'],
    });
    expect(out[0]).toMatchObject({ classification: { status: 'pending', only: ['backup'] }, sidecars: ['DCIM/100/DSC.xmp'] });
    expect(out[1]?.classification).toEqual({ status: 'ignored', reason: 'sidecar' });
  });

  it('gives the sidecar to a pending parent over a skipped one with the same stem', async () => {
    const imported = indexed('DCIM/100/DSC.ARW', 3);
    const out = await scanVolume(stub([f('DCIM/100/DSC.ARW'), f('DCIM/100/DSC.JPG'), f('DCIM/100/DSC.xmp')]), {
      ...base,
      imported,
    });
    expect(out.map((x) => [x.relpath, x.classification.status, x.sidecars])).toEqual([
      ['DCIM/100/DSC.ARW', 'skipped', []],
      ['DCIM/100/DSC.JPG', 'pending', ['DCIM/100/DSC.xmp']],
      ['DCIM/100/DSC.xmp', 'ignored', []],
    ]);
  });

  it('keeps an orphan sidecar as file_type', async () => {
    const out = await scanVolume(stub([f('DCIM/100/LONE.xmp')]), base);
    expect(out[0]?.classification).toEqual({ status: 'ignored', reason: 'file_type' });
  });

  it('does not match a sidecar across directories', async () => {
    const out = await scanVolume(stub([f('DCIM/100/DSC.ARW'), f('DCIM/101/DSC.xmp')]), base);
    expect(out[1]?.classification).toEqual({ status: 'ignored', reason: 'file_type' });
    expect(out[0]?.sidecars).toEqual([]);
  });

  it('matches dir and stem case-insensitively', async () => {
    const out = await scanVolume(stub([f('DCIM/100/dsc.XMP'), f('DCIM/100/DSC.ARW')]), base);
    expect(out[0]?.sidecars).toEqual(['DCIM/100/dsc.XMP']);
  });

  it('never treats a sidecar extension listed in extensions as a sidecar', async () => {
    const out = await scanVolume(stub([f('DCIM/1/A.JPG'), f('DCIM/1/A.wav')]), {
      ...base,
      extensions: new Set(['jpg', 'wav']),
    });
    expect(out[1]?.classification).toEqual({ status: 'pending' });
    expect(out[0]?.sidecars).toEqual([]);
  });

  it('throws when the card root itself cannot be read', async () => {
    await expect(scanVolume(stub([f('.', 0, 0, 'EACCES')]), base)).rejects.toThrow('Cannot read the card: EACCES');
    await expect(scanVolume(stub([f('', 0, 0, 'EIO')]), { ...base, requireDcim: false })).rejects.toThrow('EIO');
  });

  it('inventories an unreadable directory as failed', async () => {
    const out = await scanVolume(stub([f('DCIM/101X', 0, 0, 'EACCES')]), base);
    expect(out[0]?.classification).toEqual({
      status: 'failed',
      reason: 'read_error',
      error: 'EACCES',
    });
    expect(out[0]?.readError).toBe('EACCES');
  });

  it('sorts output and sidecars by code unit', async () => {
    const out = await scanVolume(
      stub([
        f('DCIM/b.JPG'),
        f('DCIM/B.JPG'),
        f('DCIM/a.JPG'),
        f('DCIM/c.wav'),
        f('DCIM/c.xmp'),
        f('DCIM/c.ARW'),
      ]),
      base,
    );
    expect(out.map((x) => x.relpath)).toEqual([
      'DCIM/B.JPG',
      'DCIM/a.JPG',
      'DCIM/b.JPG',
      'DCIM/c.ARW',
      'DCIM/c.wav',
      'DCIM/c.xmp',
    ]);
    expect(out[3]?.sidecars).toEqual(['DCIM/c.wav', 'DCIM/c.xmp']);
  });
});

describe('loadImportedKeys', () => {
  let db: Db | undefined;
  afterEach(() => {
    db?.sqlite.close();
    db = undefined;
  });

  it('maps keys to job ids for the volume only, null job as 0', () => {
    db = openDb(':memory:');
    migrateDb(db);
    db.insert(importedFiles)
      .values([
        { volume_id: 'v1', relpath: 'a', size: 1, mtime: 2, job_id: 5 },
        { volume_id: 'v1', relpath: 'b', size: 1, mtime: 2, job_id: null },
        { volume_id: 'v2', relpath: 'c', size: 1, mtime: 2, job_id: 9 },
      ])
      .run();
    const keys = loadImportedKeys(db, 'v1');
    expect(keys.size).toBe(2);
    expect(keys.get(dedupeKey('v1', 'a', 1, 2))).toEqual({ jobId: 5, exporters: 'all' });
    expect(keys.get(dedupeKey('v1', 'b', 1, 2))).toEqual({ jobId: 0, exporters: 'all' });
  });

  it('reads the per-instance rows first; a key only in imported_files is imported for every instance', () => {
    db = openDb(':memory:');
    migrateDb(db);
    const key = { volume_id: 'v1', size: 1, mtime: 2 };
    db.insert(importedFileExporters)
      .values([
        { ...key, relpath: 'a', exporter_id: 'nas', job_id: 3 },
        { ...key, relpath: 'a', exporter_id: 'backup', job_id: 6 },
        { ...key, volume_id: 'v2', relpath: 'a', exporter_id: 'usb', job_id: 7 },
      ])
      .run();
    db.insert(importedFiles)
      .values([
        { ...key, relpath: 'a', job_id: 3 },
        { ...key, relpath: 'legacy', job_id: 1 },
      ])
      .run();
    const keys = loadImportedKeys(db, 'v1');
    expect(keys.size).toBe(2);
    expect(keys.get(dedupeKey('v1', 'a', 1, 2))).toEqual({ jobId: 6, exporters: new Set(['nas', 'backup']) });
    expect(keys.get(dedupeKey('v1', 'legacy', 1, 2))).toEqual({ jobId: 1, exporters: 'all' });
  });
});
