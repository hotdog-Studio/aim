import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Materialized, SourceFile } from '@aim/core/plugins';
import { uploadVolumeId } from '@aim/core/upload';
import type { UploadManifest } from '@aim/core/upload';
import { NotFoundError } from '../errors.ts';
import { hashFile } from '../hash.ts';
import { UploadRegistry } from '../uploads/registry.ts';
import { UploadSession, UploadSource } from './upload.ts';

const PHONE = uploadVolumeId('a'.repeat(32));
const LAPTOP = uploadVolumeId('b'.repeat(32));
const JOB = 3;

let dir: string;
let registry: UploadRegistry;
/** XXH128 of 'hello', as `hashFile` writes it. */
let HELLO: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-upload-source-'));
  await writeFile(path.join(dir, 'hello'), 'hello');
  HELLO = (await hashFile(path.join(dir, 'hello'))).xxh128;
  registry = new UploadRegistry({
    workDirOf: (id) => path.join(dir, String(id)),
    resumeWindowMs: () => 60_000,
    updateView: () => {},
    jobView: () => ({ status: 'running', phase: 'receiving' }),
    log: () => {},
  });
});

afterEach(async () => {
  registry.drop(JOB);
  await rm(dir, { recursive: true, force: true });
});

const manifest = (name: string): UploadManifest => ({
  card: { id: 'a'.repeat(32), name },
  files: [
    { n: 2, relpath: 'DCIM/IMG_0003.JPG', size: 5, mtime: 3000, xxh128: HELLO },
    { n: 0, relpath: 'DCIM/IMG_0001.JPG', size: 5, mtime: 1000, xxh128: HELLO },
    { n: 1, relpath: 'IMG_0002.JPG', size: 5, mtime: 2000, xxh128: HELLO },
  ],
});

/** The phone's upload, registered with `send` and bound to JOB, opened as its device. */
async function open(send: number[]): Promise<{ session: UploadSession; files: SourceFile[] }> {
  registry.register(PHONE, manifest('iPhone · Safari'), send);
  registry.bind(PHONE, JOB);
  const session = await new UploadSource(registry).open({ id: PHONE, sourceKind: 'upload', sourceInstance: 'upload' });
  const files: SourceFile[] = [];
  for await (const f of session.list()) files.push(f);
  return { session, files };
}

describe('UploadSource', () => {
  it('polls one device per registered upload', async () => {
    const source = new UploadSource(registry);
    expect(source.kind).toBe('upload');
    expect(await source.poll()).toEqual([]);

    registry.register(PHONE, manifest('iPhone · Safari'), [0]);
    registry.register(LAPTOP, manifest('Windows · Firefox'), [0]);
    expect(await source.poll()).toEqual([
      { id: PHONE, sourceKind: 'upload', sourceInstance: 'upload', label: 'iPhone · Safari', model: 'Upload', fstype: 'upload' },
      { id: LAPTOP, sourceKind: 'upload', sourceInstance: 'upload', label: 'Windows · Firefox', model: 'Upload', fstype: 'upload' },
    ]);
  });

  it('opens nothing for a volume with no upload', async () => {
    await expect(new UploadSource(registry).open({ id: PHONE, sourceKind: 'upload', sourceInstance: 'upload' })).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('UploadSession', () => {
  it('is an upload with nothing to mount, and lists the manifest in file-number order with its hashes', async () => {
    const { session, files } = await open([0, 1, 2]);
    expect(session).toMatchObject({ volumeId: PHONE, kind: 'upload', root: undefined });
    expect(await session.hasCameraFolders()).toBe(true);
    expect(files).toEqual([
      { n: 0, relpath: 'DCIM/IMG_0001.JPG', size: 5, mtime: 1000, xxh128: HELLO },
      { n: 1, relpath: 'IMG_0002.JPG', size: 5, mtime: 2000, xxh128: HELLO },
      { n: 2, relpath: 'DCIM/IMG_0003.JPG', size: 5, mtime: 3000, xxh128: HELLO },
    ]);
    expect(() => session.materialize()).toThrow('in batches');
    await expect(session.close()).resolves.toBeUndefined();
  });

  it('yields a file the browser is not sending as not received at once, and a received one on the object given', async () => {
    const { session, files } = await open([0]);
    // The scan hands on copies of the listed objects, as `scanVolume` does.
    const scanned = files.map((f) => ({ ...f, kind: 'photo' }));
    const heard: number[] = [];
    session.onChunk((bytes) => heard.push(bytes));
    const results = session.materializeMany(scanned, path.join(dir, String(JOB)))[Symbol.asyncIterator]();

    const first = await results.next();
    expect(first.value).toEqual({ file: scanned[1], error: 'not received' });
    expect((await results.next()).value).toEqual({ file: scanned[2], error: 'not received' });

    await registry.appendChunk(JOB, 0, { start: 0, end: 4, total: 5 }, Readable.from([Buffer.from('hello')]));
    const received = (await results.next()).value as Materialized;
    expect(received).toEqual({ file: scanned[0], path: path.join(dir, String(JOB), '0', 'DCIM', 'IMG_0001.JPG') });
    expect(heard).toEqual([5]);
    expect((await results.next()).done).toBe(true);
  });

  it('ends the receive on the signal it is given', async () => {
    const { session, files } = await open([0, 1, 2]);
    const controller = new AbortController();
    const results = session.materializeMany(files, path.join(dir, String(JOB)), controller.signal)[Symbol.asyncIterator]();
    const next = results.next();
    controller.abort();
    expect((await next).done).toBe(true);
  });
});
