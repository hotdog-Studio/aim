import { existsSync } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Materialized, SourceFile } from '@aim/core/plugins';
import { uploadVolumeId } from '@aim/core/upload';
import type { UploadManifest } from '@aim/core/upload';
import { NotFoundError } from '../errors.ts';
import { hashFile } from '../hash.ts';
import { UploadRegistry } from '../uploads/registry.ts';
import { UploadSession, UploadSource, placeBesideClip } from './upload.ts';
import type { PlaceFs } from './upload.ts';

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
    jobLog: () => {},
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

describe('placeBesideClip (D15, R876)', () => {
  const work = (...segments: string[]): string => path.join(dir, 'place', ...segments);
  const put = async (file: string, body: string): Promise<string> => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body);
    return file;
  };
  const clipAt = async (n: number, relpath: string): Promise<{ relpath: string; path: string }> => ({
    relpath,
    path: await put(work(String(n), ...relpath.split('/')), `clip ${n}`),
  });

  it('moves a sidecar of the clip’s folder beside the clip, leaving nothing where it arrived', async () => {
    const clip = await clipAt(0, 'Trip/IMG_1.CR2');
    const arrived = await put(work('1', 'Trip', 'IMG_1.xmp'), 'edits');

    await placeBesideClip(arrived, clip, 'Trip/IMG_1.xmp');

    expect(await readFile(work('0', 'Trip', 'IMG_1.xmp'), 'utf8')).toBe('edits');
    expect(existsSync(arrived)).toBe(false);
  });

  it('keeps the card’s layout for a sidecar in another folder (P2: the audio channel beside CONTENTS/VIDEO)', async () => {
    const clip = await clipAt(0, 'CONTENTS/VIDEO/0001AB.MXF');
    const arrived = await put(work('1', 'CONTENTS', 'AUDIO', '0001AB00.MXF'), 'channel');

    await placeBesideClip(arrived, clip, 'CONTENTS/AUDIO/0001AB00.MXF');

    expect(await readFile(work('0', 'CONTENTS', 'AUDIO', '0001AB00.MXF'), 'utf8')).toBe('channel');
  });

  it('never leaves the clip’s own folder under the work dir, however far up the sidecar’s path climbs', async () => {
    const clip = await clipAt(0, 'A/B/C/IMG_2.CR2');
    const arrived = await put(work('1', 'X', 'IMG_2.xmp'), 'edits');

    await placeBesideClip(arrived, clip, 'X/IMG_2.xmp');

    expect(await readFile(work('0', 'X', 'IMG_2.xmp'), 'utf8')).toBe('edits');
    const inside = path.relative(work('0'), work('0', 'X', 'IMG_2.xmp'));
    expect(inside.startsWith('..')).toBe(false);
  });

  it('refuses a name that is taken: nothing is replaced, and the sidecar stays where it arrived', async () => {
    const clip = await clipAt(0, 'Trip/IMG_3.CR2');
    const taken = await put(work('0', 'Trip', 'IMG_3.xmp'), 'the one already there');
    const arrived = await put(work('1', 'Trip', 'IMG_3.xmp'), 'the newcomer');

    await expect(placeBesideClip(arrived, clip, 'Trip/IMG_3.xmp')).rejects.toThrow('already beside the file');

    expect(await readFile(taken, 'utf8')).toBe('the one already there');
    expect(await readFile(arrived, 'utf8')).toBe('the newcomer');
  });

  /** The real file operations, `over` replacing some: a file system without hard links answers `link` with an error. */
  const fsWith = (over: Partial<PlaceFs>): PlaceFs => ({ link, copyFile, stat, utimes, rm: (file) => rm(file), ...over });
  const refusing = (code: string) => (): Promise<never> => Promise.reject(Object.assign(new Error(`${code}: no hard links here`), { code }));

  it.each(['EPERM', 'ENOTSUP', 'EXDEV', 'ENOSYS'])('copies the sidecar when the file system answers %s to a hard link, then removes the arrived file', async (code) => {
    const clip = await clipAt(0, 'Trip/IMG_5.CR2');
    const arrived = await put(work('1', 'Trip', 'IMG_5.xmp'), 'edits');
    await utimes(arrived, new Date(1_700_000_000_000), new Date(1_700_000_000_000));

    const left = await placeBesideClip(arrived, clip, 'Trip/IMG_5.xmp', fsWith({ link: refusing(code) }));

    expect(left).toBeUndefined();
    expect(await readFile(work('0', 'Trip', 'IMG_5.xmp'), 'utf8')).toBe('edits');
    expect(Math.round((await stat(work('0', 'Trip', 'IMG_5.xmp'))).mtimeMs)).toBe(1_700_000_000_000);
    expect(existsSync(arrived)).toBe(false);
  });

  it('refuses a taken name on the copy path as well, replacing nothing and keeping the arrived file', async () => {
    const clip = await clipAt(0, 'Trip/IMG_6.CR2');
    const taken = await put(work('0', 'Trip', 'IMG_6.xmp'), 'the one already there');
    const arrived = await put(work('1', 'Trip', 'IMG_6.xmp'), 'the newcomer');

    await expect(placeBesideClip(arrived, clip, 'Trip/IMG_6.xmp', fsWith({ link: refusing('EPERM') }))).rejects.toThrow('already beside the file');

    expect(await readFile(taken, 'utf8')).toBe('the one already there');
    expect(await readFile(arrived, 'utf8')).toBe('the newcomer');
  });

  it('rethrows any other link error, copies nothing and removes nothing', async () => {
    const clip = await clipAt(0, 'Trip/IMG_7.CR2');
    const arrived = await put(work('1', 'Trip', 'IMG_7.xmp'), 'edits');
    const copies: string[] = [];

    await expect(
      placeBesideClip(arrived, clip, 'Trip/IMG_7.xmp', fsWith({ link: refusing('EACCES'), copyFile: (from) => (copies.push(from), Promise.resolve()) })),
    ).rejects.toThrow('EACCES');

    expect(copies).toEqual([]);
    expect(await readFile(arrived, 'utf8')).toBe('edits');
    expect(existsSync(work('0', 'Trip', 'IMG_7.xmp'))).toBe(false);
  });

  it('keeps the arrived file and takes a short copy back when the copy is not whole', async () => {
    const clip = await clipAt(0, 'Trip/IMG_8.CR2');
    const arrived = await put(work('1', 'Trip', 'IMG_8.xmp'), 'edits that are long');

    await expect(
      placeBesideClip(
        arrived,
        clip,
        'Trip/IMG_8.xmp',
        fsWith({ link: refusing('EPERM'), copyFile: async (_from, to) => writeFile(to, 'edi') }),
      ),
    ).rejects.toThrow('is not whole');

    expect(await readFile(arrived, 'utf8')).toBe('edits that are long');
    expect(existsSync(work('0', 'Trip', 'IMG_8.xmp'))).toBe(false);
  });

  it('reports a copy whose times could not be set as in place, with a note, and removes the arrived file', async () => {
    const clip = await clipAt(0, 'Trip/IMG_10.CR2');
    const arrived = await put(work('1', 'Trip', 'IMG_10.xmp'), 'edits');

    const left = await placeBesideClip(
      arrived,
      clip,
      'Trip/IMG_10.xmp',
      fsWith({ link: refusing('EPERM'), utimes: () => Promise.reject(new Error('EPERM: operation not permitted, utime')) }),
    );

    expect(left).toContain('times were not kept');
    expect(await readFile(work('0', 'Trip', 'IMG_10.xmp'), 'utf8')).toBe('edits');
    expect(existsSync(arrived)).toBe(false);
  });

  it('takes its own copy back, leaving the arrived file alone, when the copy cannot be verified', async () => {
    const clip = await clipAt(0, 'Trip/IMG_11.CR2');
    const arrived = await put(work('1', 'Trip', 'IMG_11.xmp'), 'edits');
    let stats = 0;

    await expect(
      placeBesideClip(
        arrived,
        clip,
        'Trip/IMG_11.xmp',
        fsWith({
          link: refusing('EPERM'),
          stat: (file) => {
            stats += 1;
            return Promise.reject(new Error(`EIO: cannot stat ${file}`));
          },
        }),
      ),
    ).rejects.toThrow('could not be verified');

    expect(stats).toBeGreaterThan(0);
    expect(existsSync(work('0', 'Trip', 'IMG_11.xmp'))).toBe(false);
    expect(await readFile(arrived, 'utf8')).toBe('edits');
  });

  it('takes back what a copy that failed half-way left', async () => {
    const clip = await clipAt(0, 'Trip/IMG_12.CR2');
    const arrived = await put(work('1', 'Trip', 'IMG_12.xmp'), 'edits');

    await expect(
      placeBesideClip(
        arrived,
        clip,
        'Trip/IMG_12.xmp',
        fsWith({
          link: refusing('EPERM'),
          copyFile: async (_from, to) => {
            await writeFile(to, 'ed');
            throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
          },
        }),
      ),
    ).rejects.toThrow('ENOSPC');

    expect(existsSync(work('0', 'Trip', 'IMG_12.xmp'))).toBe(false);
    expect(await readFile(arrived, 'utf8')).toBe('edits');
  });

  it('never removes a name that was taken, whatever error the copy fails with (R876)', async () => {
    const clip = await clipAt(0, 'Trip/IMG_13.CR2');
    const taken = await put(work('0', 'Trip', 'IMG_13.xmp'), 'the one already there');
    const arrived = await put(work('1', 'Trip', 'IMG_13.xmp'), 'edits');

    // A file system without hard links answers the link with EPERM, and a copy onto a name that is there with something other than EEXIST.
    await expect(
      placeBesideClip(
        arrived,
        clip,
        'Trip/IMG_13.xmp',
        fsWith({ link: refusing('EPERM'), copyFile: refusing('EBUSY') }),
      ),
    ).rejects.toThrow();

    expect(await readFile(taken, 'utf8')).toBe('the one already there');
    expect(await readFile(arrived, 'utf8')).toBe('edits');
  });

  it('leaves a file it cannot tell is there alone when the copy then fails (R902: an unknown state is never removed)', async () => {
    const clip = await clipAt(0, 'Trip/IMG_14.CR2');
    const there = await put(work('0', 'Trip', 'IMG_14.xmp'), 'the one already there');
    const arrived = await put(work('1', 'Trip', 'IMG_14.xmp'), 'edits');

    // The file system will not say whether the name is taken (EACCES), and the copy fails with something other than EEXIST.
    await expect(
      placeBesideClip(
        arrived,
        clip,
        'Trip/IMG_14.xmp',
        fsWith({ link: refusing('EPERM'), stat: refusing('EACCES'), copyFile: refusing('EBUSY') }),
      ),
    ).rejects.toThrow('EBUSY');

    expect(await readFile(there, 'utf8')).toBe('the one already there');
    expect(await readFile(arrived, 'utf8')).toBe('edits');
  });

  it('still takes back its own copy that is not whole when the name could not be read beforehand', async () => {
    const clip = await clipAt(0, 'Trip/IMG_15.CR2');
    const arrived = await put(work('1', 'Trip', 'IMG_15.xmp'), 'edits that are long');
    let first = true;

    await expect(
      placeBesideClip(
        arrived,
        clip,
        'Trip/IMG_15.xmp',
        fsWith({
          link: refusing('EPERM'),
          // Only the look at the destination before the copy is refused; the size check afterwards reads.
          stat: (file) => {
            if (!first) return stat(file);
            first = false;
            return refusing('EACCES')();
          },
          copyFile: async (_from, to) => writeFile(to, 'edi'),
        }),
      ),
    ).rejects.toThrow('is not whole');

    expect(existsSync(work('0', 'Trip', 'IMG_15.xmp'))).toBe(false);
    expect(await readFile(arrived, 'utf8')).toBe('edits that are long');
  });

  it('says what was left, and does not throw, when the sidecar is in place but the arrived file cannot be removed', async () => {
    const clip = await clipAt(0, 'Trip/IMG_9.CR2');
    const arrived = await put(work('1', 'Trip', 'IMG_9.xmp'), 'edits');

    const left = await placeBesideClip(arrived, clip, 'Trip/IMG_9.xmp', fsWith({ rm: () => Promise.reject(new Error('EBUSY: resource busy')) }));

    expect(left).toContain('could not be removed');
    expect(left).toContain('EBUSY');
    expect(await readFile(work('0', 'Trip', 'IMG_9.xmp'), 'utf8')).toBe('edits');
  });

  it('rejects when the sidecar is not there to move', async () => {
    const clip = await clipAt(0, 'Trip/IMG_4.CR2');
    await expect(placeBesideClip(work('1', 'Trip', 'IMG_4.xmp'), clip, 'Trip/IMG_4.xmp')).rejects.toThrow(/ENOENT/);
  });
});
