import { randomBytes } from 'node:crypto';
import fs, { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MediaKind } from '@aim/core/media';
import type { FileResult, MediaFile } from '@aim/core/plugins';
import { xsdErrors } from '../../test/helpers/ascmhl-xsd.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestContextOptions, TestExportContext } from '../../test/helpers/context.ts';
import { freeBytes, isMountpoint } from '../fsutil.ts';
import { hashFile } from '../hash.ts';
import { commandExists, run } from '../sys.ts';
import { appendGeneration, c4Of } from './ascmhl.ts';
import { claimedCount, holdClaimsUntilJobEnds, releaseJobClaims } from './claims.ts';
import { writeProofs } from './folder-ascmhl.ts';
import { AppSettingsSchema } from '@aim/core/settings';
import { configDirOf, defaultImportRoot } from '@aim/core/platform';
import { CONFIG_DIR_REFUSED, FolderConfigSchema, SKIP_COLLISION_ERROR, cardRootOf, folderExporter, folderRoots, withSuffix } from './folder.ts';

/** The ways any folder is allowed on this machine: `*`, and, on Windows only (the desktop app, D144), an unset list in desktop mode. */
const ANY_FOLDER_STUBS = [
  () => vi.stubEnv('AIM_ALLOWED_ROOTS', '*'),
  ...(process.platform === 'win32' ? [() => { vi.stubEnv('AIM_ALLOWED_ROOTS', ''); vi.stubEnv('AIM_DESKTOP', '1'); }] : []),
];

// Pass-through spies: the serialisation test holds one generation write, and learns when a second job has hashed its file.
vi.mock('./ascmhl.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ascmhl.ts')>();
  return { ...actual, appendGeneration: vi.fn(actual.appendGeneration) };
});
// ...and a pass-through `stat`, so a test can give one destination file the time a filesystem that wrote a bogus one would report.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, stat: vi.fn(actual.stat) };
});
// ...and `renameRetry` with its waits skipped (R501): a rename the test refuses with EPERM is retried six times, instantly.
vi.mock('../fsutil.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../fsutil.ts')>();
  return { ...actual, renameRetry: (src: string, dst: string, deps?: Parameters<typeof actual.renameRetry>[2]) => actual.renameRetry(src, dst, { wait: async () => undefined, ...deps }) };
});
vi.mock('../hash.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../hash.ts')>();
  return { ...actual, hashFile: vi.fn(actual.hashFile) };
});

const MTIME = Date.UTC(2026, 9, 23, 14, 30, 12);
const TAKEN = { year: 2026, month: 10, day: 23, hour: 14, minute: 30, second: 12 };
const ARW = 'DCIM/100MSDCF/DSC04512.ARW';
const posix = process.platform !== 'win32';
const referenceTool = await commandExists('ascmhl-debug');
/** Whether the file system under the temp dir tells `a` from `A` (not macOS's default, not Windows, usually Linux): probed, not assumed from the platform. */
const caseSensitive = await (async () => {
  const probe = await mkdtemp(path.join(tmpdir(), 'aim-case-'));
  try {
    await writeFile(path.join(probe, 'a'), '');
    return !existsSync(path.join(probe, 'A'));
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
})();

let dir: string;
let card: string;
let root: string;
let nextRowId = 1;
const contexts: TestExportContext[] = [];

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-folder-'));
  card = path.join(dir, 'card');
  root = path.join(dir, 'import');
});

afterEach(async () => {
  vi.restoreAllMocks();
  // A test that failed before it consumed a one-shot it queued on a pass-through spy must not leave it for the next test.
  for (const spy of [vi.mocked(appendGeneration), vi.mocked(stat), vi.mocked(hashFile)]) spy.mockReset();
  await Promise.all(contexts.splice(0).map((c) => c.cleanup()));
  await rm(dir, { recursive: true, force: true });
});

function context(opts?: TestContextOptions): TestExportContext {
  const ctx = makeTestContext(opts);
  contexts.push(ctx);
  return ctx;
}

/** Writes `content` at `relpath` on the fake card `on` (mtime MTIME) and describes it as a MediaFile. */
async function cardFile(
  relpath: string,
  content: string | Buffer,
  extra: Partial<MediaFile> = {},
  on: string = card,
): Promise<MediaFile> {
  const file = path.join(on, ...relpath.split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  await utimes(file, MTIME / 1000, MTIME / 1000);
  return {
    path: file,
    relpath,
    size: Buffer.byteLength(content),
    mtime: MTIME,
    taken: TAKEN,
    kind: 'photo',
    fileRowId: nextRowId++,
    ...extra,
  };
}

const exporterFor = (config: Record<string, unknown>) =>
  folderExporter.create('nas', FolderConfigSchema.parse({ root, ...config }));

async function runExport(
  config: Record<string, unknown>,
  files: MediaFile[],
  ctx: TestExportContext = context(),
): Promise<FileResult[]> {
  const results: FileResult[] = [];
  for await (const r of exporterFor(config).export(files, ctx)) results.push(r);
  return results;
}

/**
 * The spec's byte-flipping write stub: every write stream created from here on flips the
 * first byte it is given (only the files whose path holds `only`, when given). `hashingCopy` reaches
 * `fs.createWriteStream` through the default export.
 */
function flipFirstWrittenByte(only?: string) {
  const create = fs.createWriteStream;
  return vi.spyOn(fs, 'createWriteStream').mockImplementation((file, options) => {
    const stream = create(file, options);
    if (only !== undefined && !String(file).includes(only)) return stream;
    const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
    let flipped = false;
    const flipping = (chunk: unknown, ...rest: unknown[]): boolean => {
      if (flipped || !Buffer.isBuffer(chunk) || chunk.length === 0) return write(chunk, ...rest);
      flipped = true;
      const bad = Buffer.from(chunk);
      bad[0] = bad[0]! ^ 0xff;
      return write(bad, ...rest);
    };
    stream.write = flipping as typeof stream.write;
    return stream;
  });
}

const dated = (...names: string[]) => path.join(root, '2026', '2026-10-23', ...names);
const text = (file: string) => readFile(file, 'utf8');

describe('folderExporter', () => {
  it('labels min_free_gb "Refuse below (GB free)": a job-start refusal floor, not a warning (D21)', () => {
    const schema = FolderConfigSchema.toJSONSchema({ io: 'input' }) as { properties: Record<string, Record<string, unknown>> };
    expect(schema.properties['min_free_gb']).toMatchObject({
      title: 'Refuse below (GB free)',
      description: expect.stringContaining('refused'),
    });
  });

  it('is the built-in folder type with schema defaults', () => {
    expect(folderExporter).toMatchObject({
      pluginKind: 'exporter',
      typeId: 'folder',
      displayName: 'Folder',
      producesLocalCopy: true,
      supportsTest: true,
    });
    expect(FolderConfigSchema.parse({})).toMatchObject({
      root: defaultImportRoot(process.env),
      preset: 'year_date',
      create_root: true,
      require_mountpoint: false,
      min_free_gb: 0,
      collision: 'suffix',
      verify: 'stream',
      write_manifest: false,
    });
  });
});

describe('export', () => {
  it('copies into the year_date layout with the source mtime and a verified checksum', async () => {
    const file = await cardFile(ARW, 'raw bytes');
    const src = file.path;
    const ctx = context();
    const results = await runExport({}, [file], ctx);
    const dest = dated('DSC04512.ARW');
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ status: 'done', location: dest, verified: true });
    expect(results[0]!.error).toBeUndefined();
    expect(await text(dest)).toBe('raw bytes');
    expect(Math.round((await stat(dest)).mtimeMs)).toBe(MTIME);
    expect(await readdir(dated())).toEqual(['DSC04512.ARW']);
    expect(file.checksum).toMatch(/^[0-9a-f]{32}$/);
    expect(file.checksum).toBe((await hashFile(src)).xxh128);
    expect(file.sha1).toBeUndefined();
    expect(file.path).toBe(dest);
    expect(ctx.progressCalls.reduce((sum, [n]) => sum + n, 0)).toBe(file.size);
    expect(ctx.progressCalls.every(([, current]) => current === ARW)).toBe(true);
  });

  it('computes sha1 in the same pass when the context asks for it', async () => {
    const file = await cardFile(ARW, 'raw bytes');
    await runExport({}, [file], context({ wantSha1: true }));
    expect(file.sha1).toMatch(/^[0-9a-f]{40}$/);
  });

  it('passes a clean re-read under verify reread', async () => {
    const [result] = await runExport({ verify: 'reread' }, [await cardFile(ARW, 'raw bytes')]);
    expect(result).toMatchObject({ status: 'done', location: dated('DSC04512.ARW'), verified: true });
  });

  it('marks a copy unverified when verify is off', async () => {
    const [result] = await runExport({ verify: 'off' }, [await cardFile(ARW, 'raw bytes')]);
    expect(result).toMatchObject({ status: 'done', verified: false });
  });

  it('skips a file that is already at the destination', async () => {
    await runExport({}, [await cardFile(ARW, 'raw bytes')]);
    const again = await cardFile(ARW, 'raw bytes');
    const [result] = await runExport({}, [again]);
    expect(result).toMatchObject({ status: 'skipped', location: dated('DSC04512.ARW'), verified: true });
    expect(result!.error).toBeUndefined();
    expect(again.path).toBe(dated('DSC04512.ARW'));
    expect(again.checksum).toMatch(/^[0-9a-f]{32}$/);
    expect(await readdir(dated())).toEqual(['DSC04512.ARW']);
  });

  describe('a different file under the same name', () => {
    beforeEach(async () => {
      await runExport({}, [await cardFile(ARW, 'first')]);
    });

    it('gets the first free _n suffix by default', async () => {
      const [result] = await runExport({}, [await cardFile(ARW, 'second, longer')]);
      expect(result).toMatchObject({ status: 'done', location: dated('DSC04512_1.ARW') });
      expect(await text(dated('DSC04512.ARW'))).toBe('first');
      expect(await text(dated('DSC04512_1.ARW'))).toBe('second, longer');
    });

    it('compares hashes when the sizes match', async () => {
      const [result] = await runExport({}, [await cardFile(ARW, 'FIRST')]);
      expect(result).toMatchObject({ status: 'done', location: dated('DSC04512_1.ARW') });
    });

    it('names the file from the moment its export begins, so the checks of the destination and of the source (two hashes of a big file) are a file being finished (D154)', async () => {
      const ctx = context();
      const named: Array<Array<[number, string | undefined]>> = [];
      const real = vi.mocked(hashFile).getMockImplementation()!;
      vi.mocked(hashFile).mockImplementation(async (file, ...rest) => {
        named.push(ctx.progressCalls.slice());
        return real(file, ...rest);
      });
      await runExport({}, [await cardFile(ARW, 'FIRST')], ctx);
      // Every read of a hash came after the file was named (no byte moved yet).
      expect(named.length).toBeGreaterThanOrEqual(2);
      expect(named.every((calls) => calls[0]?.[0] === 0 && calls[0]?.[1] === ARW)).toBe(true);
    });

    it('fails, leaving the existing file alone, under collision skip (R39)', async () => {
      const file = await cardFile(ARW, 'second, longer');
      const src = file.path;
      const ctx = context();
      const [result] = await runExport({ collision: 'skip' }, [file], ctx);
      expect(result).toMatchObject({ status: 'failed', error: SKIP_COLLISION_ERROR });
      expect(result!.location).toBeUndefined();
      expect(await text(dated('DSC04512.ARW'))).toBe('first');
      expect(await readdir(dated())).toEqual(['DSC04512.ARW']);
      expect(file.path).toBe(src);
      expect(ctx.logs.some((line) => line.startsWith('warn: ') && line.includes(ARW))).toBe(true);
    });

    it('still skips an identical file under collision skip', async () => {
      const [result] = await runExport({ collision: 'skip' }, [await cardFile(ARW, 'first')]);
      expect(result).toMatchObject({ status: 'skipped', location: dated('DSC04512.ARW'), verified: true });
    });

    it('replaces the existing file under collision overwrite', async () => {
      const [result] = await runExport({ collision: 'overwrite' }, [await cardFile(ARW, 'second, longer')]);
      expect(result).toMatchObject({ status: 'done', location: dated('DSC04512.ARW') });
      expect(await text(dated('DSC04512.ARW'))).toBe('second, longer');
      expect(await readdir(dated())).toEqual(['DSC04512.ARW']);
    });

    it('trusts a same-size file without hashing when verify is off', async () => {
      const [result] = await runExport({ verify: 'off' }, [await cardFile(ARW, 'FIRST')]);
      expect(result).toMatchObject({ status: 'skipped', location: dated('DSC04512.ARW'), verified: false });
      expect(await text(dated('DSC04512.ARW'))).toBe('first');
    });

    it('keeps the card path on a size-only match under verify: off (R39)', async () => {
      const file = await cardFile(ARW, 'FIRST');
      const src = file.path;
      const [result] = await runExport({ verify: 'off' }, [file]);
      expect(result).toMatchObject({ status: 'skipped', location: dated('DSC04512.ARW'), verified: false });
      // The destination may hold another photo of that size: later instances read the card's.
      expect(result!.file.path).toBe(src);
    });
  });

  /** Same name in two camera folders (a counter reset): both render to `DSC04512.ARW` under `{filename}`. */
  const sameNameTwice = async () => [
    await cardFile('DCIM/100MSDCF/DSC04512.ARW', 'shot one'),
    await cardFile('DCIM/101MSDCF/DSC04512.ARW', 'shot two'),
  ];

  it('writes two files that render to one path in a job as name and name_1 (Review Focus 2)', async () => {
    const first = await runExport({}, await sameNameTwice());
    expect(first.map((r) => [r.status, r.location])).toEqual([
      ['done', dated('DSC04512.ARW')],
      ['done', dated('DSC04512_1.ARW')],
    ]);
    expect(await text(dated('DSC04512.ARW'))).toBe('shot one');
    expect(await text(dated('DSC04512_1.ARW'))).toBe('shot two');

    const again = await runExport({}, await sameNameTwice());
    expect(again.map((r) => [r.status, r.location])).toEqual([
      ['skipped', dated('DSC04512.ARW')],
      ['skipped', dated('DSC04512_1.ARW')],
    ]);
  });

  it.each(['skip', 'overwrite'])(
    'suffixes an in-job duplicate under collision %s instead of applying the policy (R16)',
    async (collision) => {
      const results = await runExport({ collision }, await sameNameTwice());
      expect(results.map((r) => [r.status, r.location])).toEqual([
        ['done', dated('DSC04512.ARW')],
        ['done', dated('DSC04512_1.ARW')],
      ]);
      expect(await text(dated('DSC04512.ARW'))).toBe('shot one');
      expect(await text(dated('DSC04512_1.ARW'))).toBe('shot two');
    },
  );

  it('writes a third file that renders to the same path as name_2', async () => {
    const files = [...(await sameNameTwice()), await cardFile('DCIM/102MSDCF/DSC04512.ARW', 'shot three')];
    const results = await runExport({}, files);
    expect(results.map((r) => [r.status, r.location])).toEqual([
      ['done', dated('DSC04512.ARW')],
      ['done', dated('DSC04512_1.ARW')],
      ['done', dated('DSC04512_2.ARW')],
    ]);
    expect(await text(dated('DSC04512_2.ARW'))).toBe('shot three');
  });

  describe('a later file never replaces what an earlier one of the job placed (R789)', () => {
    /**
     * Runs `body` as the Linux worker in the container does. This is the R789 case: the worker is case-sensitive and its destination (an
     * exFAT, NTFS or SMB share) is not. On a case-insensitive test filesystem (Windows, macOS) the two names then meet as on that share. On a
     * case-sensitive one they do not, and the second file must take `_1` all the same. A destination claim must never depend on the platform.
     */
    async function asLinuxWorker<T>(body: () => Promise<T>): Promise<T> {
      const real = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { ...real, value: 'linux' });
      try {
        return await body();
      } finally {
        Object.defineProperty(process, 'platform', real);
      }
    }

    /** Each done result's location holds the bytes of its own file (`contents` by relpath), so its `done` row is true. */
    async function eachDoneHoldsItsOwnBytes(results: FileResult[], contents: ReadonlyMap<string, string>): Promise<string[]> {
      const done = results.filter((r) => r.status === 'done');
      return Promise.all(done.map(async (r) => ((await text(r.location!)) === contents.get(r.file.relpath) ? 'own bytes' : `lost ${r.file.relpath}`)));
    }

    it('gives a second file whose name differs only in case `_1` under collision overwrite, so the first’s bytes stay (R789)', async () => {
      const contents = new Map([
        ['DCIM/100MSDCF/IMG_0001.JPG', 'shot one, longer'],
        ['DCIM/101MSDCF/IMG_0001.jpg', 'shot two'],
      ]);
      const files = await Promise.all([...contents].map(([relpath, content]) => cardFile(relpath, content)));
      const results = await asLinuxWorker(() => runExport({ collision: 'overwrite' }, files));
      expect(results.map((r) => [r.status, r.location])).toEqual([
        ['done', dated('IMG_0001.JPG')],
        ['done', dated('IMG_0001_1.jpg')],
      ]);
      expect(await eachDoneHoldsItsOwnBytes(results, contents)).toEqual(['own bytes', 'own bytes']);
    });

    // Under skip, such a file is the job's own as an in-job duplicate is (R16): `_n`, not a policy skip.
    it.each(['overwrite', 'skip'])('takes `_n` under collision %s past a file another Folder instance of the same job placed on one root: never replaced, never a policy skip (R789)', async (collision) => {
      const contents = new Map([
        ['DCIM/100MSDCF/DSC04512.ARW', 'shot one, longer'],
        ['DCIM/101MSDCF/DSC04512.ARW', 'shot two'],
      ]);
      const [a, b] = await Promise.all([...contents].map(([relpath, content]) => cardFile(relpath, content)));
      // One job: the instances run in turn with contexts that share the job's signal, and are handed the same files, as the importer does.
      // The first did not place `a` (it failed it, say), so `b` took the plain name; `b.path` is that copy now, which the second reads.
      const ctx = context();
      const first = await runExport({ collision, verify: 'off' }, [b!], ctx);
      const second = await runExport({ collision, verify: 'off' }, [a!, b!], ctx);
      expect(first.map((r) => [r.status, r.location])).toEqual([['done', dated('DSC04512.ARW')]]);
      expect(second.map((r) => [r.status, r.location])).toEqual([
        ['done', dated('DSC04512_1.ARW')],
        ['skipped', dated('DSC04512.ARW')],
      ]);
      expect(await eachDoneHoldsItsOwnBytes([...first, ...second], contents)).toEqual(['own bytes', 'own bytes']);
    });

    it('still replaces, under collision overwrite, a file another job left (R789 is per job)', async () => {
      await runExport({}, [await cardFile(ARW, 'old')], context({ jobId: 1 }));
      const [result] = await runExport({ collision: 'overwrite' }, [await cardFile(ARW, 'new, longer')], context({ jobId: 2 }));
      expect(result).toMatchObject({ status: 'done', location: dated('DSC04512.ARW') });
      expect(await text(dated('DSC04512.ARW'))).toBe('new, longer');
    });
  });

  describe('a job running beside another never writes where the other placed a file until it has ended (R791)', () => {
    /** A job the queue runs: its claims are held until `end()` (the job queue's end of the job, after its after-import step). */
    const running: Array<() => void> = [];
    // A case that failed before its job's end must not leave the claims held for the cases after it.
    afterEach(() => {
      for (const end of running.splice(0)) end();
    });

    function runningJob(jobId: number): { ctx: TestExportContext; end: () => void } {
      const ctx = context({ jobId });
      holdClaimsUntilJobEnds(ctx.signal!);
      const end = (): void => releaseJobClaims(ctx.signal!);
      running.push(end);
      return { ctx, end };
    }

    it('gives a second job’s file of the same name `_n` under collision overwrite while the first job runs, and replaces it once that job has ended', async () => {
      const first = runningJob(1);
      const [placed] = await runExport({}, [await cardFile('DCIM/100MSDCF/DSC04512.ARW', 'job one, longer')], first.ctx);
      const [beside] = await runExport({ collision: 'overwrite' }, [await cardFile('DCIM/101MSDCF/DSC04512.ARW', 'job two')], context({ jobId: 2 }));
      expect([placed?.status, placed?.location, beside?.status, beside?.location]).toEqual(['done', dated('DSC04512.ARW'), 'done', dated('DSC04512_1.ARW')]);
      // At the first job's after-import step its done row still holds its own bytes.
      expect(await text(dated('DSC04512.ARW'))).toBe('job one, longer');
      first.end();
      expect(claimedCount()).toBe(0);
      const [later] = await runExport({ collision: 'overwrite' }, [await cardFile('DCIM/102MSDCF/DSC04512.ARW', 'job three')], context({ jobId: 3 }));
      expect([later?.status, later?.location]).toEqual(['done', dated('DSC04512.ARW')]);
    });

    it('never replaces a card sidecar a running job placed, though the second job’s clip replaces a file under collision overwrite', async () => {
      const first = runningJob(1);
      const jpg = await cardFile('DCIM/100MSDCF/DSC04512.JPG', 'jpg', { sidecars: ['DCIM/100MSDCF/DSC04512.xmp'] });
      await cardFile('DCIM/100MSDCF/DSC04512.xmp', '<camera one/>');
      const [one] = await runExport({ sidecars: true }, [jpg], first.ctx);
      expect(one?.sidecars).toEqual(['DCIM/100MSDCF/DSC04512.xmp']);
      // Another card's RAW of the same name: its clip replaces an older file at its name, so its sidecar would be written in replace mode.
      await mkdir(dated(), { recursive: true });
      await writeFile(dated('DSC04512.ARW'), 'an older raw');
      const other = path.join(dir, 'card-b');
      const raw = await cardFile('DCIM/100MSDCF/DSC04512.ARW', 'raw two', { sidecars: ['DCIM/100MSDCF/DSC04512.xmp'] }, other);
      await cardFile('DCIM/100MSDCF/DSC04512.xmp', '<camera two, longer/>', {}, other);
      const ctx = context({ jobId: 2 });
      const [two] = await runExport({ sidecars: true, collision: 'overwrite' }, [raw], ctx);
      expect([two?.status, two?.location, two?.sidecars]).toEqual(['done', dated('DSC04512.ARW'), undefined]);
      expect(await text(dated('DSC04512.xmp'))).toBe('<camera one/>');
      expect(ctx.logs.some((line) => line.includes('DSC04512.xmp is held by another import running now'))).toBe(true);
      first.end();
      expect(claimedCount()).toBe(0);
    });
  });

  describe('destinations shared by concurrent exports (R38)', () => {
    const sorted = (names: string[]) => [...names].sort((a, b) => a.localeCompare(b));

    it('keeps two jobs writing one destination apart: both files intact, the second as _1', async () => {
      // Two cards, each with a different file under the same name, exported at once into one root.
      const sources = [
        await cardFile(ARW, randomBytes(3_000_000), {}, path.join(dir, 'card-a')),
        await cardFile(ARW, randomBytes(2_000_000), {}, path.join(dir, 'card-b')),
      ];
      const expected = await Promise.all(sources.map(async (f) => (await hashFile(f.path)).xxh128));
      const runs = await Promise.all(sources.map((f, i) => runExport({}, [f], context({ jobId: i + 1 }))));
      const placed = runs.map(([r]) => r!);

      expect(placed.map((r) => [r.status, r.verified])).toEqual([
        ['done', true],
        ['done', true],
      ]);
      expect(sorted(placed.map((r) => r.location!))).toEqual(sorted([dated('DSC04512.ARW'), dated('DSC04512_1.ARW')]));
      const landed = await Promise.all(placed.map(async (r) => (await hashFile(r.location!)).xxh128));
      expect(landed).toEqual(expected);
      expect(sorted(await readdir(dated()))).toEqual(sorted(['DSC04512.ARW', 'DSC04512_1.ARW']));
      expect(claimedCount()).toBe(0);
    });

    it('gives its claims back when the call ends, also on a cancel or an early stop', async () => {
      const files = [await cardFile('DCIM/100MSDCF/A.JPG', 'a'), await cardFile('DCIM/100MSDCF/B.JPG', 'b')];
      await runExport({}, files, context({ cancelAfter: 1 }));
      expect(claimedCount()).toBe(0);

      const held: number[] = [];
      for await (const r of exporterFor({}).export([await cardFile('DCIM/100MSDCF/C.JPG', 'c')], context())) {
        held.push(claimedCount());
        expect(r.status).toBe('done');
        break;
      }
      expect(held).toEqual([1]);
      expect(claimedCount()).toBe(0);
      // A later job sees the produced file on disk: the same file is skipped, not suffixed.
      const [again] = await runExport({}, [await cardFile('DCIM/100MSDCF/C.JPG', 'c')]);
      expect(again).toMatchObject({ status: 'skipped', location: dated('C.JPG') });
    });

    it('moves a copy to the next free name when its name is taken on disk during the copy', async () => {
      const link = fs.promises.link;
      let intruded = false;
      vi.spyOn(fs.promises, 'link').mockImplementation(async (existing, target) => {
        if (!intruded) {
          intruded = true;
          await writeFile(target, 'another process');
        }
        return link(existing, target);
      });
      const file = await cardFile(ARW, 'raw bytes');
      const ctx = context();
      const [result] = await runExport({}, [file], ctx);
      expect(result).toMatchObject({ status: 'done', location: dated('DSC04512_1.ARW'), verified: true });
      expect(await text(dated('DSC04512.ARW'))).toBe('another process');
      expect(await text(dated('DSC04512_1.ARW'))).toBe('raw bytes');
      expect(sorted(await readdir(dated()))).toEqual(sorted(['DSC04512.ARW', 'DSC04512_1.ARW']));
      // The second copy re-sends bytes the job already counted.
      expect(ctx.progressCalls.reduce((sum, [n]) => sum + n, 0)).toBe(file.size);
    });

    const failedCopies: Array<[string, Record<string, unknown>, (f: MediaFile) => Promise<unknown>]> = [
      ['a re-read mismatch', { verify: 'reread' }, async () => flipFirstWrittenByte()],
      ['a source read error', {}, (f) => rm(f.path)],
    ];

    it.each(failedCopies)('keeps an existing file byte for byte when an overwrite fails on %s', async (_why, config, breakCopy) => {
      const old = randomBytes(64 * 1024);
      await mkdir(dated(), { recursive: true });
      await writeFile(dated('DSC04512.ARW'), old);
      const before = await stat(dated('DSC04512.ARW'));
      const file = await cardFile(ARW, randomBytes(32 * 1024));
      await breakCopy(file);
      const [result] = await runExport({ ...config, collision: 'overwrite' }, [file]);
      expect(result).toMatchObject({ status: 'failed' });
      expect((await readFile(dated('DSC04512.ARW'))).equals(old)).toBe(true);
      expect((await stat(dated('DSC04512.ARW'))).mtimeMs).toBe(before.mtimeMs);
      expect(await readdir(dated())).toEqual(['DSC04512.ARW']);
    });
  });

  describe('verification before the rename (R18)', () => {
    it('retries a bad write once under reread, then fails with nothing left behind', async () => {
      const file = await cardFile(ARW, 'raw bytes');
      const src = file.path;
      const writes = flipFirstWrittenByte();
      const ctx = context();
      const [result] = await runExport({ verify: 'reread' }, [file], ctx);
      expect(result).toMatchObject({ status: 'failed', error: 'checksum mismatch' });
      expect(writes).toHaveBeenCalledTimes(2);
      expect(await readdir(dated())).toEqual([]);
      expect(file.path).toBe(src);
      expect(ctx.logs.filter((line) => line.startsWith('warn: '))).toHaveLength(2);
      expect(ctx.progressCalls.reduce((sum, [n]) => sum + n, 0)).toBe(file.size);
    });

    it('keeps the existing file when an overwrite fails its re-read', async () => {
      await runExport({}, [await cardFile(ARW, 'first')]);
      const file = await cardFile(ARW, 'second, longer');
      flipFirstWrittenByte();
      const [result] = await runExport({ verify: 'reread', collision: 'overwrite' }, [file]);
      expect(result).toMatchObject({ status: 'failed', error: 'checksum mismatch' });
      expect(await readdir(dated())).toEqual(['DSC04512.ARW']);
      expect(await text(dated('DSC04512.ARW'))).toBe('first');
    });

    it('fails a copy whose bytes differ from an already known checksum and keeps that checksum', async () => {
      const known = '0'.repeat(32);
      const file = await cardFile(ARW, 'raw bytes', { checksum: known });
      const [result] = await runExport({}, [file]);
      expect(result).toMatchObject({ status: 'failed', error: 'checksum mismatch' });
      expect(await readdir(dated())).toEqual([]);
      expect(file.checksum).toBe(known);
    });

    it('accepts a copy that matches the known checksum without replacing it', async () => {
      const file = await cardFile(ARW, 'raw bytes');
      const known = (await hashFile(file.path)).xxh128;
      file.checksum = known;
      const [result] = await runExport({}, [file]);
      expect(result).toMatchObject({ status: 'done', verified: true });
      expect(file.checksum).toBe(known);
    });
  });

  it('routes videos to videos_root', async () => {
    const videos = path.join(dir, 'videos');
    const clip = await cardFile('DCIM/100MSDCF/C0001.MP4', 'video', { kind: 'video' });
    const photo = await cardFile(ARW, 'raw');
    const results = await runExport({ videos_root: videos }, [clip, photo]);
    expect(results.map((r) => r.location)).toEqual([
      path.join(videos, '2026', '2026-10-23', 'C0001.MP4'),
      dated('DSC04512.ARW'),
    ]);
    expect(await text(path.join(videos, '2026', '2026-10-23', 'C0001.MP4'))).toBe('video');
  });

  describe('audio_root', () => {
    const take = () => cardFile('FOLDER01/ZOOM0001.WAV', 'audio bytes', { kind: 'audio' });

    it('routes audio to audio_root', async () => {
      const audio = path.join(dir, 'audio');
      const [result] = await runExport({ audio_root: audio }, [await take()]);
      expect(result?.location).toBe(path.join(audio, '2026', '2026-10-23', 'ZOOM0001.WAV'));
    });

    it('writes the audio file there', async () => {
      const audio = path.join(dir, 'audio');
      await runExport({ audio_root: audio }, [await take()]);
      expect(await text(path.join(audio, '2026', '2026-10-23', 'ZOOM0001.WAV'))).toBe('audio bytes');
    });

    it('keeps photos and videos out of audio_root', async () => {
      const audio = path.join(dir, 'audio');
      const photo = await cardFile(ARW, 'raw');
      const results = await runExport({ audio_root: audio }, [photo]);
      expect(results.map((r) => r.location)).toEqual([dated('DSC04512.ARW')]);
    });

    it('puts audio under root when no audio_root is set', async () => {
      const [result] = await runExport({}, [await take()]);
      expect(result?.location).toBe(dated('ZOOM0001.WAV'));
    });

    it('puts audio under root in an Audio folder with split_kind', async () => {
      const [result] = await runExport({ split_kind: true }, [await take()]);
      expect(result?.location).toBe(path.join(root, '2026', '2026-10-23', 'Audio', 'ZOOM0001.WAV'));
    });

    it('treats a blank audio_root as none', async () => {
      const [result] = await runExport({ audio_root: '  ' }, [await take()]);
      expect(result?.location).toBe(dated('ZOOM0001.WAV'));
    });
  });

  describe('sidecars', () => {
    const renamed = { sidecars: true, filename_template: '{YYYY}{MM}{DD}_{stem}.{ext}' };

    it('copies a sidecar beside its file under the rendered stem', async () => {
      const xmp = await cardFile('DCIM/100MSDCF/DSC04512.xmp', '<xmp/>');
      const file = await cardFile(ARW, 'raw', { sidecars: [xmp.relpath] });
      const [result] = await runExport(renamed, [file]);
      expect(result).toMatchObject({ status: 'done', location: dated('20261023_DSC04512.ARW') });
      expect(await text(dated('20261023_DSC04512.xmp'))).toBe('<xmp/>');
      expect(Math.round((await stat(dated('20261023_DSC04512.xmp'))).mtimeMs)).toBe(MTIME);
    });

    describe('reports the sidecars it placed (D1, R745, C1-01)', () => {
      const VOICE = 'DCIM/100MSDCF/DSC04512.WAV';
      const XMP = 'DCIM/100MSDCF/DSC04512.xmp';

      it('lists every sidecar it copied when the option is on', async () => {
        await Promise.all([XMP, VOICE].map((s) => cardFile(s, s)));
        const [result] = await runExport({ sidecars: true }, [await cardFile(ARW, 'raw', { sidecars: [XMP, VOICE] })]);
        expect(result?.sidecars?.toSorted((a, b) => a.localeCompare(b))).toEqual([VOICE, XMP]);
      });

      it('lists none with the option off: the exporter declined them, so the clip is done and they are not at the destination', async () => {
        await Promise.all([XMP, VOICE].map((s) => cardFile(s, s)));
        const [result] = await runExport({ sidecars: false }, [await cardFile(ARW, 'raw', { sidecars: [XMP, VOICE] })]);
        expect(result?.status).toBe('done');
        expect(result?.sidecars ?? []).toEqual([]);
      });

      it('lists a sidecar that cannot be copied no more (an optional one is a warning, the clip still done)', async () => {
        await cardFile(XMP, XMP);
        // The voice memo is on no disk: copying it fails.
        const [result] = await runExport({ sidecars: true }, [await cardFile(ARW, 'raw', { sidecars: [XMP, VOICE] })]);
        expect(result?.status).toBe('done');
        expect(result?.sidecars).toEqual([XMP]);
      });

      it('lists the essential files it copies with the option off, and not the optional ones', async () => {
        const essential = 'CONTENTS/AUDIO/0001AB00.MXF';
        const optional = 'CONTENTS/CLIP/0001AB.XML';
        await Promise.all([essential, optional].map((s) => cardFile(s, s)));
        const [result] = await runExport({ sidecars: false }, [await cardFile('CONTENTS/VIDEO/0001AB.MXF', 'video', { kind: 'video', sidecars: [essential, optional] })]);
        expect(result?.sidecars).toEqual([essential]);
      });

      it('does not list a sidecar a transform made: those are other bytes than the card sidecar of the name', async () => {
        const made = path.join(dir, 'work', 'DSC04512.xmp');
        await mkdir(path.dirname(made), { recursive: true });
        await writeFile(made, '<stamp/>');
        const [result] = await runExport({ sidecars: true }, [await cardFile(ARW, 'raw', { derivedSidecars: [made] })]);
        expect(await text(dated('DSC04512.xmp'))).toBe('<stamp/>');
        expect(result?.sidecars ?? []).toEqual([]);
      });

      /**
       * Watches the renames that give a file the name `name`, and returns the text of each part in the order it was renamed (a rename of a part
       * holding one of `refuse` is refused with the EPERM Windows raises for a rename over a name another writer still has open). `copySidecars`
       * orders a card sidecar and a transform's sidecar of one name (Owner D56), so this is what a test reads the order from.
       */
      function watchRenamesTo(name: string, refuse: readonly string[] = []): string[] {
        const renamed: string[] = [];
        const rename = fs.promises.rename.bind(fs.promises);
        vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
          if (path.basename(String(to)) !== name) return rename(from, to);
          const body = await readFile(from, 'utf8');
          if (!renamed.includes(body)) renamed.push(body); // a refused rename is retried (Task 185): each part is listed once
          if (refuse.includes(body)) throw Object.assign(new Error(`EPERM: operation not permitted, rename '${String(from)}' -> '${String(to)}'`), { code: 'EPERM' });
          return rename(from, to);
        });
        return renamed;
      }

      type CollisionRule = 'overwrite' | 'suffix' | 'skip';

      /**
       * One clip with the camera's `.xmp` and a transform's `.xmp` of the same name. `older`: the destination already holds another version of the
       * clip, so the new copy replaces it and its sidecars are written in replace mode; otherwise the clip is new at its name and they are created
       * exclusively. `beforeExport` runs after the sources are made, for a test that puts a file at the destination first.
       */
      async function exportCardAndTransformSidecar(
        { collision = 'overwrite', older = true, beforeExport, cardSidecar = 'DCIM/100MSDCF/DSC04512.xmp' }: { collision?: CollisionRule; older?: boolean; beforeExport?: () => Promise<void>; cardSidecar?: string } = {},
      ): Promise<{ result: FileResult | undefined; logs: string[]; leftovers: string[] }> {
        const XMP_NAME = cardSidecar;
        await cardFile(XMP_NAME, '<camera/>');
        const made = path.join(dir, 'work', 'DSC04512.xmp');
        await mkdir(path.dirname(made), { recursive: true });
        await writeFile(made, '<stamp/>');
        if (older) await runExport({ sidecars: true, collision: 'overwrite' }, [await cardFile(ARW, 'first')]);
        await beforeExport?.();
        const clip = await cardFile(ARW, 'second, longer', { sidecars: [XMP_NAME], derivedSidecars: [made] });
        const ctx = context();
        const [result] = await runExport({ sidecars: true, collision }, [clip], ctx);
        const leftovers = (await readdir(dated())).filter((n) => n.endsWith('.part'));
        return { result, logs: ctx.logs, leftovers };
      }

      it('writes a transform’s sidecar over a card sidecar of the same name under collision overwrite, in that order: the transform’s wins, the card’s is not listed (M3, Owner D56)', async () => {
        const renamed = watchRenamesTo('DSC04512.xmp');
        const { result, leftovers } = await exportCardAndTransformSidecar();
        expect(result?.status).toBe('done');
        expect(renamed).toEqual(['<camera/>', '<stamp/>']);
        expect(await text(dated('DSC04512.xmp'))).toBe('<stamp/>');
        // The card's bytes are not what is at that name, so it is not reported placed and stays on the card (R787).
        expect(result?.sidecars ?? []).toEqual([]);
        expect(leftovers).toEqual([]);
      });

      it('keeps that order when the card’s copy is the slow one: the transform’s sidecar waits for it, it does not finish first (Owner D56)', async () => {
        // The card's sidecar is read late; with both copies started together it would be renamed after the transform's and win the name.
        const cardSidecar = path.join(card, 'DCIM', '100MSDCF', 'DSC04512.xmp');
        const stat = fs.promises.stat.bind(fs.promises);
        vi.spyOn(fs.promises, 'stat').mockImplementation(async (file, ...rest) => {
          if (String(file) === cardSidecar) await new Promise((resolve) => setTimeout(resolve, 150));
          return stat(file, ...(rest as []));
        });
        const renamed = watchRenamesTo('DSC04512.xmp');
        const { result, leftovers } = await exportCardAndTransformSidecar();
        expect(result?.status).toBe('done');
        expect(renamed).toEqual(['<camera/>', '<stamp/>']);
        expect(await text(dated('DSC04512.xmp'))).toBe('<stamp/>');
        expect(result?.sidecars ?? []).toEqual([]);
        expect(leftovers).toEqual([]);
      });

      it('lists the card sidecar when the transform’s sidecar could not take the name (its rename was refused): the card’s bytes are what is there (R787, M3)', async () => {
        const renamed = watchRenamesTo('DSC04512.xmp', ['<stamp/>']);
        const { result, logs, leftovers } = await exportCardAndTransformSidecar();
        expect(result?.status).toBe('done');
        expect(renamed).toEqual(['<camera/>', '<stamp/>']);
        expect(result?.sidecars).toEqual(['DCIM/100MSDCF/DSC04512.xmp']);
        expect(await text(dated('DSC04512.xmp'))).toBe('<camera/>');
        expect(logs.filter((l) => l.startsWith('warn') && l.includes('made by a transform not copied'))).toHaveLength(1);
        expect(leftovers).toEqual([]);
      });

      it('lets the transform’s sidecar take the name when the card’s rename was refused: it is not listed, the transform’s bytes are there (M3)', async () => {
        const renamed = watchRenamesTo('DSC04512.xmp', ['<camera/>']);
        const { result, logs, leftovers } = await exportCardAndTransformSidecar();
        expect(result?.status).toBe('done');
        expect(renamed).toEqual(['<camera/>', '<stamp/>']);
        expect(result?.sidecars ?? []).toEqual([]);
        expect(await text(dated('DSC04512.xmp'))).toBe('<stamp/>');
        expect(logs.filter((l) => l.startsWith('warn') && l.includes('Sidecar DCIM/100MSDCF/DSC04512.xmp not copied'))).toHaveLength(1);
        expect(leftovers).toEqual([]);
      });

      it('leaves no file at the name, and lists no sidecar, when both renames were refused: the clip is still done and no part is left (M3)', async () => {
        watchRenamesTo('DSC04512.xmp', ['<camera/>', '<stamp/>']);
        const { result, leftovers } = await exportCardAndTransformSidecar();
        expect(result?.status).toBe('done');
        expect(result?.sidecars ?? []).toEqual([]);
        expect(existsSync(dated('DSC04512.xmp'))).toBe(false);
        expect(leftovers).toEqual([]);
      });

      describe.each(['overwrite', 'suffix', 'skip'] as const)('a clip new at its name under collision %s (Owner D57)', (collision) => {
        const XMP_NAME = 'DCIM/100MSDCF/DSC04512.xmp';
        const JPG = 'DCIM/100MSDCF/DSC04512.JPG';

        it('has the transform’s sidecar replace the card sidecar this import just wrote: the transform’s wins, the card’s is not listed, nothing is left over', async () => {
          const { result, logs, leftovers } = await exportCardAndTransformSidecar({ collision, older: false });
          expect(result?.status).toBe('done');
          expect(await text(dated('DSC04512.xmp'))).toBe('<stamp/>');
          expect(result?.sidecars ?? []).toEqual([]);
          expect(logs.filter((l) => l.startsWith('warn'))).toEqual([]);
          expect(leftovers).toEqual([]);
        });

        it('never replaces a file that was at the sidecar name before the import: neither the card’s nor the transform’s sidecar is written', async () => {
          const { result, logs, leftovers } = await exportCardAndTransformSidecar({
            collision,
            older: false,
            beforeExport: async () => {
              await mkdir(dated(), { recursive: true });
              await writeFile(dated('DSC04512.xmp'), 'a file that was here first');
            },
          });
          expect(result?.status).toBe('done');
          expect(await text(dated('DSC04512.xmp'))).toBe('a file that was here first');
          expect(result?.sidecars ?? []).toEqual([]);
          expect(logs.filter((l) => l.startsWith('warn'))).toHaveLength(2);
          expect(leftovers).toEqual([]);
        });

        it('keeps a card sidecar an earlier file of the job placed: a later file’s transform sidecar of its name is left out, the card’s bytes stay (R787)', async () => {
          await cardFile(XMP_NAME, '<camera/>');
          const made = path.join(dir, 'work', 'DSC04512.xmp');
          await mkdir(path.dirname(made), { recursive: true });
          await writeFile(made, '<stamp/>');
          // A RAW+JPEG pair, both new at their names: the RAW has the camera's .xmp, only the JPEG gets a transform's, and both render to DSC04512.xmp.
          const raw = await cardFile(ARW, 'new raw, longer', { sidecars: [XMP_NAME] });
          const jpg = await cardFile(JPG, 'new jpg, longer', { derivedSidecars: [made] });
          const [first, second] = await runExport({ sidecars: true, collision }, [raw, jpg]);
          expect([first?.status, second?.status]).toEqual(['done', 'done']);
          expect(first?.sidecars).toEqual([XMP_NAME]);
          expect(await text(dated('DSC04512.xmp'))).toBe('<camera/>');
        });
      });

      it('lists the card sidecar when the transform’s replacing write of a new clip’s sidecar was refused: the card’s bytes are still what is there (Owner D57, R787)', async () => {
        const renamed = watchRenamesTo('DSC04512.xmp', ['<stamp/>']);
        const { result, logs, leftovers } = await exportCardAndTransformSidecar({ collision: 'suffix', older: false });
        expect(result?.status).toBe('done');
        expect(renamed).toEqual(['<stamp/>']);
        expect(result?.sidecars).toEqual(['DCIM/100MSDCF/DSC04512.xmp']);
        expect(await text(dated('DSC04512.xmp'))).toBe('<camera/>');
        expect(logs.filter((l) => l.startsWith('warn') && l.includes('made by a transform not copied'))).toHaveLength(1);
        expect(leftovers).toEqual([]);
      });

      it('does not replace the name when it no longer holds the card sidecar this import placed: it was changed in between, so the card’s is not listed and the other bytes stay (Owner D57)', async () => {
        // Someone rewrites the card sidecar's name after it was placed and before the transform's write reads it.
        const real = vi.mocked(hashFile).getMockImplementation()!;
        vi.mocked(hashFile).mockImplementation(async (file, ...rest) => {
          if (String(file) === dated('DSC04512.xmp')) await writeFile(file, 'changed meanwhile');
          return real(file, ...rest);
        });
        const { result, logs, leftovers } = await exportCardAndTransformSidecar({ collision: 'suffix', older: false });
        expect(result?.status).toBe('done');
        expect(await text(dated('DSC04512.xmp'))).toBe('changed meanwhile');
        // The card sidecar's bytes are not at the name any more, so it is not reported placed either.
        expect(result?.sidecars ?? []).toEqual([]);
        expect(logs.filter((l) => l.startsWith('warn') && l.includes('DSC04512.xmp'))).not.toHaveLength(0);
        expect(leftovers).toEqual([]);
      });

      // On a case-sensitive file system `DSC04512.XMP` and `DSC04512.xmp` are two files. The exporter's claims fold case (`foldCase`), so the two count as
      // one name for the card-then-transform order and for the post-pass, but a transform's write only ever replaces the card sidecar at its OWN exact
      // path (Owner D57): a different-cased file is another file. The destination's case-sensitivity is probed (`caseSensitive`), not read from the platform.
      it('treats a card sidecar and a transform’s sidecar whose names differ only in case as one name: both files kept on a case-sensitive destination, one on a case-insensitive one, the card’s not listed', async () => {
        const { result } = await exportCardAndTransformSidecar({ collision: 'suffix', older: false, cardSidecar: 'DCIM/100MSDCF/DSC04512.XMP' });
        expect(result?.status).toBe('done');
        expect(result?.sidecars ?? []).toEqual([]);
        expect(await text(dated('DSC04512.xmp'))).toBe('<stamp/>');
        // The card's bytes: their own file on a case-sensitive destination, the one file (overwritten) on a case-insensitive one.
        expect(existsSync(dated('DSC04512.XMP')) && (await text(dated('DSC04512.XMP'))) === '<camera/>').toBe(caseSensitive);
      });

      // The card's `.XMP` and a `.xmp` that was at the destination before the import and holds the very same bytes. The outcome depends on what the destination
      // is, which is probed (`caseSensitive`), not read from the platform, and the case runs on both kinds (Task 198: it used to skip on default NTFS):
      // - case-sensitive: two files; the transform's `.xmp` is not the card sidecar this import wrote, so it never replaces the older file (D57);
      // - case-insensitive: one file, whose bytes are the card's own but which this import did not write, so the card's sidecar is not listed as placed (its name
      //   is taken) and the transform's is refused. The older file is left as it is either way.
      it('never replaces a file of another case that was at the destination before the import, even one with the card sidecar’s bytes (Owner D57), whatever the destination makes of the two names', async () => {
        const { result, logs, leftovers } = await exportCardAndTransformSidecar({
          collision: 'suffix',
          older: false,
          cardSidecar: 'DCIM/100MSDCF/DSC04512.XMP',
          beforeExport: async () => {
            await mkdir(dated(), { recursive: true });
            await writeFile(dated('DSC04512.xmp'), '<camera/>');
          },
        });
        expect(result?.status).toBe('done');
        // The older file is untouched and the transform's sidecar is refused (the name is taken)...
        expect(await text(dated('DSC04512.xmp'))).toBe('<camera/>');
        expect(logs.filter((l) => l.startsWith('warn') && l.includes('made by a transform not copied'))).toHaveLength(1);
        // ...and the card's own file is at its own name with its own bytes (the same file on a case-insensitive destination).
        expect(await text(dated('DSC04512.XMP'))).toBe('<camera/>');
        if (caseSensitive) {
          // Listed: nothing overwrote it, it is the file this import placed.
          expect(result?.sidecars).toEqual(['DCIM/100MSDCF/DSC04512.XMP']);
        } else {
          // Not listed: the name was already taken by a file this import did not place, and its own warning says so.
          expect(result?.sidecars ?? []).toEqual([]);
          expect(logs.filter((l) => l.startsWith('warn') && l.includes('DSC04512.XMP is already there; not overwritten'))).toHaveLength(1);
        }
        expect(leftovers).toEqual([]);
      });

      it('keeps a card sidecar one file placed when a later file’s transform sidecar takes its name under collision overwrite: the card’s bytes stay at the name (R787)', async () => {
        const JPG = 'DCIM/100MSDCF/DSC04512.JPG';
        const XMP_NAME = 'DCIM/100MSDCF/DSC04512.xmp';
        await cardFile(XMP_NAME, '<camera/>');
        const made = path.join(dir, 'work', 'DSC04512.xmp');
        await mkdir(path.dirname(made), { recursive: true });
        await writeFile(made, '<stamp/>');
        // Older versions of both clips are at the destination, so each new copy replaces one and its sidecars are written in replace mode.
        await runExport({ sidecars: true, collision: 'overwrite' }, [await cardFile(ARW, 'old raw'), await cardFile(JPG, 'old jpg')]);
        // A RAW+JPEG pair: the RAW has the camera's .xmp, only the JPEG gets a transform's .xmp, and both render to DSC04512.xmp.
        const raw = await cardFile(ARW, 'new raw, longer', { sidecars: [XMP_NAME] });
        const jpg = await cardFile(JPG, 'new jpg, longer', { derivedSidecars: [made] });
        const [first, second] = await runExport({ sidecars: true, collision: 'overwrite' }, [raw, jpg]);
        expect([first?.status, second?.status]).toEqual(['done', 'done']);
        // The card's sidecar was reported placed, so its bytes must be what is at the name when the instance has finished.
        expect(first?.sidecars).toEqual([XMP_NAME]);
        expect(await text(dated('DSC04512.xmp'))).toBe('<camera/>');
      });

      it('never replaces a card sidecar an earlier instance of the job placed and recorded, not even with a transform’s sidecar of a later instance that replaces files (R794 3)', async () => {
        const JPG = 'DCIM/100MSDCF/DSC04512.JPG';
        const XMP_NAME = 'DCIM/100MSDCF/DSC04512.xmp';
        await cardFile(XMP_NAME, '<camera/>');
        const made = path.join(dir, 'work', 'DSC04512.xmp');
        await mkdir(path.dirname(made), { recursive: true });
        await writeFile(made, '<stamp/>');
        // An older JPEG is at the destination from another job. A RAW+JPEG pair: the RAW has the camera's .xmp, the JPEG a transform's, and
        // the second instance's JPEG copy replaces the old one (the first instance took `_1` beside it), so its sidecars are written in replace mode.
        await runExport({}, [await cardFile(JPG, 'old jpg')], context({ jobId: 1 }));
        const raw = await cardFile(ARW, 'new raw, longer', { sidecars: [XMP_NAME] });
        const jpg = await cardFile(JPG, 'new jpg, longer', { derivedSidecars: [made] });
        // One job: the instances run in turn, with contexts that share its signal, and are handed the same files, as the importer does.
        const ctx = context({ jobId: 2 });
        const [first] = await runExport({ sidecars: true, collision: 'suffix' }, [raw, jpg], ctx);
        // The second instance cannot place card sidecars (the option is off), but its transform sidecar of the same name is its own to write.
        const [, second] = await runExport({ sidecars: false, collision: 'overwrite' }, [raw, jpg], ctx);
        expect(first?.sidecars).toEqual([XMP_NAME]);
        expect(second).toMatchObject({ status: 'done', location: dated('DSC04512.JPG') });
        // The first instance's record says the card's sidecar is at this name, so its bytes must still be there.
        expect(await text(dated('DSC04512.xmp'))).toBe('<camera/>');
        expect(ctx.logs.some((l) => l.includes('DSC04512.xmp') && l.includes('earlier instance of this job'))).toBe(true);
      });

      it('says so when a card sidecar is written over a transform’s sidecar of an earlier file, and does not count it as copied (R787)', async () => {
        const JPG = 'DCIM/100MSDCF/DSC04512.JPG';
        const XMP_NAME = 'DCIM/100MSDCF/DSC04512.xmp';
        await cardFile(XMP_NAME, '<camera/>');
        const made = path.join(dir, 'work', 'DSC04512.xmp');
        await mkdir(path.dirname(made), { recursive: true });
        await writeFile(made, '<stamp/>');
        await runExport({ sidecars: true, collision: 'overwrite' }, [await cardFile(ARW, 'old raw'), await cardFile(JPG, 'old jpg')]);
        // The JPEG, first, gets the transform's .xmp; the RAW, second, has the camera's, and both render to DSC04512.xmp.
        const jpg = await cardFile(JPG, 'new jpg, longer', { derivedSidecars: [made] });
        const raw = await cardFile(ARW, 'new raw, longer', { sidecars: [XMP_NAME] });
        const ctx = context();
        const [, second] = await runExport({ sidecars: true, collision: 'overwrite' }, [jpg, raw], ctx);
        expect(second?.sidecars ?? []).toEqual([]);
        const line = ctx.logs.find((l) => l.includes(XMP_NAME));
        expect(line).toMatch(/^info: /);
        expect(line).toContain('not counted as copied');
      });

      it('lists none when the file was imported before and the sidecar is found there (only a copy this run made counts)', async () => {
        await cardFile(XMP, XMP);
        const file = await cardFile(ARW, 'raw', { sidecars: [XMP] });
        await runExport({ sidecars: true }, [file]);
        const [again] = await runExport({ sidecars: true }, [{ ...file, path: path.join(card, ...ARW.split('/')) }]);
        expect(again?.status).toBe('skipped');
        expect(again?.sidecars ?? []).toEqual([]);
      });
    });

    it('finds the sidecar under the stem of a local copy an earlier exporter renamed (R17)', async () => {
      const prev = path.join(dir, 'prev', '2026');
      await mkdir(prev, { recursive: true });
      await writeFile(path.join(prev, 'RENAMED_1.ARW'), 'raw');
      await writeFile(path.join(prev, 'RENAMED_1.xmp'), '<xmp renamed/>');
      const file: MediaFile = {
        path: path.join(prev, 'RENAMED_1.ARW'),
        relpath: 'DCIM/100MSDCF/DSC.ARW',
        size: 3,
        mtime: MTIME,
        taken: TAKEN,
        kind: 'photo',
        fileRowId: nextRowId++,
        sidecars: ['DCIM/100MSDCF/DSC.xmp'],
      };
      const ctx = context();
      const [result] = await runExport(renamed, [file], ctx);
      expect(result).toMatchObject({ status: 'done', location: dated('20261023_DSC.ARW') });
      expect(await text(dated('20261023_DSC.xmp'))).toBe('<xmp renamed/>');
      expect(ctx.logs).toEqual([]);
    });

    it('copies the sidecar from sourcePath when the moved copy has none (DO5)', async () => {
      const xmp = await cardFile('DCIM/100MSDCF/IMG.xmp', '<xmp card/>');
      const onCard = await cardFile('DCIM/100MSDCF/IMG.ARW', 'raw', { sidecars: [xmp.relpath] });
      // An earlier instance's copy, renamed and without the sidecar (its `sidecars` off).
      const prev = path.join(dir, 'prev', '2026');
      await mkdir(prev, { recursive: true });
      await writeFile(path.join(prev, 'IMG_1.ARW'), 'raw');
      const file: MediaFile = { ...onCard, path: path.join(prev, 'IMG_1.ARW'), sourcePath: onCard.path };
      const ctx = context();
      const [result] = await runExport(renamed, [file], ctx);
      expect(result).toMatchObject({ status: 'done', location: dated('20261023_IMG.ARW') });
      expect(await text(dated('20261023_IMG.xmp'))).toBe('<xmp card/>');
      expect(ctx.logs).toEqual([]);
    });

    describe('sidecars a transform made (R537)', () => {
      /** A stamp's `.xmp` in a work dir, and the photo it belongs to on the card. */
      async function stamped(xmp = '<stamp/>', extra: Partial<MediaFile> = {}, bytes = 'raw'): Promise<MediaFile> {
        const made = path.join(dir, 'work', 'DSC04512.xmp');
        await mkdir(path.dirname(made), { recursive: true });
        await writeFile(made, xmp);
        await utimes(made, MTIME / 1000, MTIME / 1000);
        return cardFile(ARW, bytes, { derivedSidecars: [made], ...extra });
      }

      it('copies it beside the file under the file’s stem with the sidecars option off, keeping its time', async () => {
        const [result] = await runExport({ sidecars: false }, [await stamped()]);
        expect(result).toMatchObject({ status: 'done', location: dated('DSC04512.ARW') });
        expect(await text(dated('DSC04512.xmp'))).toBe('<stamp/>');
        expect(Math.round((await stat(dated('DSC04512.xmp'))).mtimeMs)).toBe(MTIME);
      });

      it('follows a layout that renames the file, and the _n a taken name gave it', async () => {
        await runExport(renamed, [await stamped('<first/>')]);
        const second = await stamped('<second/>', {}, 'raw, another photo');
        const [result] = await runExport(renamed, [second]);
        expect(result).toMatchObject({ status: 'done', location: dated('20261023_DSC04512_1.ARW') });
        expect([await text(dated('20261023_DSC04512.xmp')), await text(dated('20261023_DSC04512_1.xmp'))]).toEqual(['<first/>', '<second/>']);
      });

      it('replaces the card sidecar of that name: only the stamp lands under it', async () => {
        const card_xmp = await cardFile('DCIM/100MSDCF/DSC04512.xmp', '<camera/>');
        // What the stage leaves: the card sidecar is gone from `sidecars`, the stamp is in `derivedSidecars`.
        const file = await stamped('<merged/>');
        const [result] = await runExport({ sidecars: true }, [{ ...file, sidecars: [] }]);
        expect(result).toMatchObject({ status: 'done' });
        expect(await text(dated('DSC04512.xmp'))).toBe('<merged/>');
        expect(await text(card_xmp.path)).toBe('<camera/>');
      });

      it('copies it with the other sidecars when the option is on', async () => {
        const thm = await cardFile('DCIM/100MSDCF/DSC04512.THM', 'thumb');
        await runExport({ sidecars: true }, [await stamped('<stamp/>', { sidecars: [thm.relpath] })]);
        expect([await text(dated('DSC04512.xmp')), await text(dated('DSC04512.THM'))]).toEqual(['<stamp/>', 'thumb']);
      });

      it('leaves one that is already there as it is when the file is imported again, without a warning', async () => {
        const file = await stamped();
        await runExport({}, [file]);
        const ctx = context();
        const [again] = await runExport({}, [file], ctx);
        expect(again).toMatchObject({ status: 'skipped' });
        expect(await text(dated('DSC04512.xmp'))).toBe('<stamp/>');
        expect(ctx.logs.filter((l) => l.startsWith('warn: '))).toEqual([]);
      });

      it('places the first sidecar of a name and leaves a second file’s out with an info line, not a warning (a RAW and a JPEG of one shot)', async () => {
        const first = await stamped('<for the raw/>');
        const jpeg = await cardFile('DCIM/100MSDCF/DSC04512.JPG', 'jpeg bytes');
        const other = path.join(dir, 'work2', 'DSC04512.xmp');
        await mkdir(path.dirname(other), { recursive: true });
        await writeFile(other, '<for the jpeg/>');
        const ctx = context();
        const results = await runExport({}, [first, { ...jpeg, derivedSidecars: [other] }], ctx);
        expect(results.map((r) => r.status)).toEqual(['done', 'done']);
        expect(await text(dated('DSC04512.xmp'))).toBe('<for the raw/>');
        expect(ctx.logs.filter((l) => l.startsWith('warn: '))).toEqual([]);
        expect(ctx.logs.filter((l) => l.startsWith('info: Sidecar DSC04512.xmp'))).toHaveLength(1);
      });

      it('warns and leaves the file done when the stamp is gone', async () => {
        const gone = await stamped();
        await rm(gone.derivedSidecars![0]!);
        const ctx = context();
        const [lost] = await runExport({}, [gone], ctx);
        expect(lost).toMatchObject({ status: 'done' });
        expect(ctx.logs.filter((l) => l.startsWith('warn: '))).toEqual([expect.stringContaining('DSC04512.xmp')]);
      });

      it('warns, leaves the file done and overwrites nothing when another file holds the stamp’s name', async () => {
        await mkdir(dated(), { recursive: true });
        await writeFile(dated('DSC04512.xmp'), 'somebody else');
        const ctx = context();
        const [kept] = await runExport({}, [await stamped('<stamp/>')], ctx);
        expect(kept).toMatchObject({ status: 'done', location: dated('DSC04512.ARW') });
        expect(await text(dated('DSC04512.xmp'))).toBe('somebody else');
        expect(ctx.logs.filter((l) => l.startsWith('warn: '))).toHaveLength(1);
      });
    });

    describe('pro sidecars, in other folders and under names of their own (Task 95)', () => {
      const P2 = 'CONTENTS/VIDEO/0001AB.MXF';
      const P2_SIDECARS = [
        'CONTENTS/AUDIO/0001AB00.MXF',
        'CONTENTS/CLIP/0001AB.XML',
        'CONTENTS/ICON/0001AB.BMP',
        'CONTENTS/PROXY/0001AB.MP4',
      ];
      const p2Card = async (extra: Partial<MediaFile> = {}): Promise<MediaFile> => {
        await Promise.all(P2_SIDECARS.map((s) => cardFile(s, `bytes of ${s}`)));
        return cardFile(P2, 'video', { kind: 'video', sidecars: P2_SIDECARS, cameraProxy: 'CONTENTS/PROXY/0001AB.MP4', ...extra });
      };

      it('copies the sidecars of a P2 clip from their own folders to beside the clip', async () => {
        await runExport({ sidecars: true }, [await p2Card()]);
        expect(await readdir(dated())).toEqual(['0001AB.MXF', '0001AB.MP4', '0001AB.XML', '0001AB.BMP', '0001AB00.MXF'].sort((a, b) => a.localeCompare(b)));
      });

      it('copies each sidecar’s own bytes under the same time it had', async () => {
        await runExport({ sidecars: true }, [await p2Card()]);
        expect([await text(dated('0001AB.XML')), Math.round((await stat(dated('0001AB.XML'))).mtimeMs)]).toEqual([
          'bytes of CONTENTS/CLIP/0001AB.XML',
          MTIME,
        ]);
      });

      it('lets a layout that renames the clip rename its same-stem sidecars and keep the others’ names', async () => {
        await runExport({ sidecars: true, filename_template: '{YYYY}{MM}{DD}_{stem}.{ext}' }, [await p2Card()]);
        expect(await readdir(dated())).toEqual(
          ['20261023_0001AB.MXF', '20261023_0001AB.XML', '20261023_0001AB.BMP', '20261023_0001AB.MP4', '0001AB00.MXF'].sort((a, b) => a.localeCompare(b)),
        );
      });

      it('copies a Sony clip’s metadata and SUB proxy beside it under their own names', async () => {
        const sony = ['PRIVATE/M4ROOT/CLIP/C0001M01.XML', 'PRIVATE/M4ROOT/SUB/C0001S03.MP4'];
        await Promise.all(sony.map((s) => cardFile(s, s)));
        const clip = await cardFile('PRIVATE/M4ROOT/CLIP/C0001.MP4', 'clip', { kind: 'video', sidecars: sony });
        await runExport({ sidecars: true, filename_template: '{YYYY}{MM}{DD}_{stem}.{ext}' }, [clip]);
        expect(await readdir(dated())).toEqual(['20261023_C0001.MP4', 'C0001M01.XML', 'C0001S03.MP4']);
      });

      it('gives both the same _n when the clip’s name was taken (the pair stays together)', async () => {
        const sony = ['PRIVATE/M4ROOT/CLIP/C0001M01.XML', 'PRIVATE/M4ROOT/SUB/C0001S03.MP4'];
        const other = await cardFile('PRIVATE/M4ROOT/CLIP/C0001.MP4', 'first clip', { kind: 'video' }, path.join(dir, 'card-a'));
        await Promise.all(sony.map((s) => cardFile(s, `a ${s}`, {}, path.join(dir, 'card-a'))));
        await runExport({ sidecars: true }, [{ ...other, sidecars: sony }]);
        // A second card's clip C0001 with other bytes and the same name.
        await Promise.all(sony.map((s) => cardFile(s, `b ${s}`, {}, path.join(dir, 'card-b'))));
        const second = await cardFile('PRIVATE/M4ROOT/CLIP/C0001.MP4', 'second clip', { kind: 'video', sidecars: sony }, path.join(dir, 'card-b'));
        await runExport({ sidecars: true }, [second]);
        expect((await readdir(dated())).sort((a, b) => a.localeCompare(b))).toEqual([
          'C0001_1.MP4',
          'C0001.MP4',
          'C0001M01_1.XML',
          'C0001M01.XML',
          'C0001S03_1.MP4',
          'C0001S03.MP4',
        ]);
      });

      it('finds the sidecar of a clip an earlier exporter moved, at the card, when the copy has none (DO5)', async () => {
        const onCard = await p2Card();
        const prev = path.join(dir, 'prev');
        await mkdir(prev, { recursive: true });
        await writeFile(path.join(prev, 'EARLIER.MXF'), 'video');
        const file: MediaFile = { ...onCard, path: path.join(prev, 'EARLIER.MXF'), sourcePath: onCard.path };
        const ctx = context();
        await runExport({ sidecars: true }, [file], ctx);
        expect([await text(dated('0001AB.XML')), ctx.logs]).toEqual(['bytes of CONTENTS/CLIP/0001AB.XML', []]);
      });

      it('reads a sidecar from the card first, even when the moved copy has one beside it', async () => {
        const onCard = await p2Card();
        const prev = path.join(dir, 'prev');
        await mkdir(prev, { recursive: true });
        await writeFile(path.join(prev, 'EARLIER.MXF'), 'video');
        await writeFile(path.join(prev, 'EARLIER.XML'), 'the earlier copy');
        await runExport({ sidecars: true }, [{ ...onCard, path: path.join(prev, 'EARLIER.MXF'), sourcePath: onCard.path }]);
        expect(await text(dated('0001AB.XML'))).toBe('bytes of CONTENTS/CLIP/0001AB.XML');
      });

      it('copies the sidecar from beside a moved copy that has it when the card no longer does', async () => {
        const onCard = await p2Card();
        await rm(path.join(card, 'CONTENTS', 'CLIP', '0001AB.XML'));
        const prev = path.join(dir, 'prev');
        await mkdir(prev, { recursive: true });
        await writeFile(path.join(prev, 'EARLIER.MXF'), 'video');
        await writeFile(path.join(prev, 'EARLIER.XML'), 'the earlier copy');
        await runExport({ sidecars: true }, [{ ...onCard, path: path.join(prev, 'EARLIER.MXF'), sourcePath: onCard.path }]);
        expect(await text(dated('0001AB.XML'))).toBe('the earlier copy');
      });

      it('never takes another card’s bare-named file beside a copy that took _1: its own sidecar is the suffixed one', async () => {
        const sony = ['PRIVATE/M4ROOT/CLIP/C0001M01.XML', 'PRIVATE/M4ROOT/SUB/C0001S03.MP4'];
        const onCard = await cardFile('PRIVATE/M4ROOT/CLIP/C0001.MP4', 'clip b', { kind: 'video', sidecars: sony });
        // The card B files are gone; the first exporter put this card's clip at C0001_1 and its proxy at _1 beside it,
        // after another card's files had taken the bare names.
        const prev = path.join(dir, 'prev');
        await mkdir(prev, { recursive: true });
        await writeFile(path.join(prev, 'C0001_1.MP4'), 'clip b');
        await writeFile(path.join(prev, 'C0001S03_1.MP4'), 'card B proxy');
        await writeFile(path.join(prev, 'C0001S03.MP4'), 'card A proxy');
        await writeFile(path.join(prev, 'C0001M01.XML'), 'card A xml');
        const ctx = context();
        await runExport({ sidecars: true }, [{ ...onCard, path: path.join(prev, 'C0001_1.MP4'), sourcePath: onCard.path }], ctx);
        // Only the proxy has a copy under the suffixed name; the XML, found nowhere, is a warning, not card A's file.
        expect([await readdir(dated()), ctx.logs.filter((l) => l.includes('C0001M01.XML')).length]).toEqual([['C0001.MP4', 'C0001S03.MP4'], 1]);
      });

      it('copies the proxy’s bytes from beside the _1 copy, not the stale bare-named file', async () => {
        const onCard = await cardFile('PRIVATE/M4ROOT/CLIP/C0001.MP4', 'clip b', { kind: 'video', sidecars: ['PRIVATE/M4ROOT/SUB/C0001S03.MP4'] });
        const prev = path.join(dir, 'prev');
        await mkdir(prev, { recursive: true });
        await writeFile(path.join(prev, 'C0001_1.MP4'), 'clip b');
        await writeFile(path.join(prev, 'C0001S03_1.MP4'), 'card B proxy');
        await writeFile(path.join(prev, 'C0001S03.MP4'), 'card A proxy');
        await runExport({ sidecars: true }, [{ ...onCard, path: path.join(prev, 'C0001_1.MP4'), sourcePath: onCard.path }]);
        expect(await text(dated('C0001S03.MP4'))).toBe('card B proxy');
      });

      it('logs a missing sidecar by its relpath, copies the others and still imports the clip', async () => {
        const clip = await p2Card({ sidecars: [...P2_SIDECARS, 'CONTENTS/VOICE/0001AB.WAV'] });
        const ctx = context();
        const [result] = await runExport({ sidecars: true }, [clip], ctx);
        expect([result?.status, ctx.logs.filter((l) => l.includes('0001AB.WAV')).length, (await readdir(dated())).length]).toEqual(['done', 1, 5]);
      });

      it('copies only the clip’s essential files, its audio channels, when the layout turns sidecars off (R517)', async () => {
        await runExport({ sidecars: false }, [await p2Card()]);
        expect((await readdir(dated())).sort((a, b) => a.localeCompare(b))).toEqual(['0001AB.MXF', '0001AB00.MXF']);
      });

      it('copies the essential files with the default layout: the sidecars option is off by default', async () => {
        await runExport({}, [await p2Card()]);
        expect(await readdir(dated())).toContain('0001AB00.MXF');
      });

      it('copies the clip alone, no optional sidecar, when it has no essential one', async () => {
        const sony = ['PRIVATE/M4ROOT/CLIP/C0001M01.XML', 'PRIVATE/M4ROOT/SUB/C0001S03.MP4'];
        await Promise.all(sony.map((s) => cardFile(s, s)));
        await runExport({}, [await cardFile('PRIVATE/M4ROOT/CLIP/C0001.MP4', 'clip', { kind: 'video', sidecars: sony })]);
        expect(await readdir(dated())).toEqual(['C0001.MP4']);
      });

      it('reads an essential copy back under verify: a copy that does not match never takes its name, and the clip fails for this instance (R520)', async () => {
        const create = fs.createWriteStream;
        const spy = vi.spyOn(fs, 'createWriteStream').mockImplementation((file, options) => {
          const stream = create(file, options);
          if (!String(file).includes('0001AB00')) return stream;
          const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
          stream.write = ((chunk: unknown, ...rest: unknown[]) =>
            write(Buffer.isBuffer(chunk) && chunk.length > 0 ? Buffer.alloc(chunk.length, 0xff) : chunk, ...rest)) as typeof stream.write;
          return stream;
        });
        const ctx = context();
        const clip = await p2Card();
        const [result] = await runExport({ sidecars: false }, [clip], ctx);
        expect([result?.status, result?.error, (await readdir(dated())).includes('0001AB00.MXF')]).toEqual([
          'failed',
          'Sidecar CONTENTS/AUDIO/0001AB00.MXF not copied: checksum mismatch',
          false,
        ]);
        // The retry: the clip is already there, so only the channels that are not are copied.
        spy.mockRestore();
        const [again] = await runExport({ sidecars: false }, [{ ...clip, path: path.join(card, 'CONTENTS', 'VIDEO', '0001AB.MXF') }], context());
        expect([again?.status, (await readdir(dated())).sort((a, b) => a.localeCompare(b))]).toEqual(['skipped', ['0001AB.MXF', '0001AB00.MXF']]);
      });

      it('leaves the clip done when an optional sidecar cannot be copied', async () => {
        const clip = await p2Card({ sidecars: [...P2_SIDECARS, 'CONTENTS/VOICE/0001AB.WAV'] });
        const [result] = await runExport({ sidecars: true }, [clip], context());
        expect(result?.status).toBe('done');
      });

      it('takes the next free _n for an essential channel whose name another file of a different size holds, and the clip is done (M9)', async () => {
        const clip = await p2Card();
        await mkdir(dated(), { recursive: true });
        await writeFile(dated('0001AB00.MXF'), 'a channel of another card, of another length');
        const [result] = await runExport({ sidecars: false }, [clip], context());
        expect([result?.status, await text(dated('0001AB00.MXF')), await text(dated('0001AB00_1.MXF'))]).toEqual([
          'done',
          'a channel of another card, of another length',
          'bytes of CONTENTS/AUDIO/0001AB00.MXF',
        ]);
      });

      it('skips the names _1 and _2 when they are held too, and a retry leaves the fallback copy as it is (M9)', async () => {
        const clip = await p2Card();
        await mkdir(dated(), { recursive: true });
        await Promise.all(['0001AB00.MXF', '0001AB00_1.MXF'].map((name) => writeFile(dated(name), `${name} of another card, longer than the channel`)));
        const [first] = await runExport({ sidecars: false }, [clip], context());
        const [again] = await runExport({ sidecars: false }, [{ ...clip, path: path.join(card, 'CONTENTS', 'VIDEO', '0001AB.MXF') }], context());
        expect([first?.status, again?.status, (await readdir(dated())).sort((a, b) => a.localeCompare(b))]).toEqual([
          'done',
          'skipped',
          ['0001AB.MXF', '0001AB00_1.MXF', '0001AB00_2.MXF', '0001AB00.MXF'],
        ]);
        expect(await text(dated('0001AB00_2.MXF'))).toBe('bytes of CONTENTS/AUDIO/0001AB00.MXF');
      });

      it('names the file that holds an optional sidecar’s name instead of the raw error, and leaves the clip done (M9)', async () => {
        const clip = await p2Card();
        await mkdir(dated(), { recursive: true });
        await writeFile(dated('0001AB.XML'), 'another card’s clip metadata, of another length');
        const ctx = context();
        const [result] = await runExport({ sidecars: true }, [clip], ctx);
        expect([result?.status, ctx.logs.filter((l) => l.includes('0001AB.XML')), await text(dated('0001AB.XML'))]).toEqual([
          'done',
          ['warn: Sidecar CONTENTS/CLIP/0001AB.XML not copied: 0001AB.XML already holds a different file'],
          'another card’s clip metadata, of another length',
        ]);
      });

      it('fails the clip when an essential file is missing from the card', async () => {
        const clip = await p2Card();
        await rm(path.join(card, 'CONTENTS', 'AUDIO', '0001AB00.MXF'));
        const ctx = context();
        const [result] = await runExport({ sidecars: false }, [clip], ctx);
        expect([result?.status, result?.error?.startsWith('Sidecar CONTENTS/AUDIO/0001AB00.MXF not copied')]).toEqual(['failed', true]);
      });
    });

    it('leaves sidecars behind when the layout turns them off', async () => {
      const xmp = await cardFile('DCIM/100MSDCF/DSC04512.xmp', '<xmp/>');
      await runExport({ ...renamed, sidecars: false }, [await cardFile(ARW, 'raw', { sidecars: [xmp.relpath] })]);
      expect(await readdir(dated())).toEqual(['20261023_DSC04512.ARW']);
    });

    it('logs a sidecar that cannot be copied and still imports the file', async () => {
      const ctx = context();
      const file = await cardFile(ARW, 'raw', { sidecars: ['DCIM/100MSDCF/DSC04512.XMP'] });
      const [result] = await runExport(renamed, [file], ctx);
      expect(result).toMatchObject({ status: 'done' });
      expect(ctx.logs.some((line) => line.startsWith('warn: ') && line.includes('DSC04512.XMP'))).toBe(true);
    });
  });

  describe('write_manifest', () => {
    const manifest = () => text(dated('.aim-manifest.xxh128'));

    it('appends an xxhsum line per copied file', async () => {
      const file = await cardFile(ARW, 'raw bytes');
      await runExport({ write_manifest: true }, [file]);
      const lines = (await manifest()).split('\n');
      expect(lines).toEqual([`${file.checksum}  DSC04512.ARW`, '']);
      expect(lines[0]).toMatch(/^[0-9a-f]{32} {2}DSC04512\.ARW$/);
    });

    it('keeps one line per name when a file is overwritten', async () => {
      const other = await cardFile('DCIM/100MSDCF/DSC04513.ARW', 'other');
      await runExport({ write_manifest: true }, [other, await cardFile(ARW, 'first')]);
      const second = await cardFile(ARW, 'second, longer');
      await runExport({ write_manifest: true, collision: 'overwrite' }, [second]);
      expect(await manifest()).toBe(`${other.checksum}  DSC04513.ARW\n${second.checksum}  DSC04512.ARW\n`);
    });

    it('rewrites the manifest into a new file renamed over the old one, never in place', async () => {
      const other = await cardFile('DCIM/100MSDCF/DSC04513.ARW', 'other');
      const first = await cardFile(ARW, 'first');
      await runExport({ write_manifest: true }, [other, first]);
      const before = await manifest();
      // A second name for the manifest as it was: a rewrite in place would change it too.
      const old = path.join(dir, 'old-manifest');
      await fs.promises.link(dated('.aim-manifest.xxh128'), old);

      const second = await cardFile(ARW, 'second, longer');
      await runExport({ write_manifest: true, collision: 'overwrite' }, [second]);

      expect(await manifest()).toBe(`${other.checksum}  DSC04513.ARW\n${second.checksum}  DSC04512.ARW\n`);
      expect(await text(old)).toBe(before);
      expect((await readdir(dated())).filter((name) => name.includes('aim-manifest'))).toEqual(['.aim-manifest.xxh128']);
    });
  });

  it('stops before the next file once cancelled', async () => {
    const files = [await cardFile('DCIM/100MSDCF/A.JPG', 'a'), await cardFile('DCIM/100MSDCF/B.JPG', 'b')];
    const results = await runExport({}, files, context({ cancelAfter: 1 }));
    expect(results.map((r) => r.file.relpath)).toEqual(['DCIM/100MSDCF/A.JPG']);
  });

  it('reports a per-file error as failed and carries on', async () => {
    const gone = await cardFile('DCIM/100MSDCF/GONE.JPG', 'x');
    await rm(gone.path);
    const results = await runExport({}, [gone, await cardFile(ARW, 'raw')]);
    expect(results.map((r) => r.status)).toEqual(['failed', 'done']);
    // The source could not be read: the importer maps this prefix to read_error (R22).
    expect(results[0].error).toMatch(/^read error: .*ENOENT/);
    expect(existsSync(dated('GONE.JPG'))).toBe(false);
  });

  it('says read error when hashing the source for a same-size destination fails', async () => {
    const first = await cardFile(ARW, 'same size');
    await runExport({}, [first]);
    const again = await cardFile(ARW, 'same size');
    await rm(again.path);
    const [result] = await runExport({}, [again]);
    expect(result).toMatchObject({ status: 'failed' });
    expect(result.error).toMatch(/^read error: .*ENOENT/);
  });

  it('reports a destination problem without the read error prefix', async () => {
    const [result] = await runExport({ create_root: false }, [await cardFile(ARW, 'raw')]);
    expect(result.error).not.toMatch(/^read error/);
  });

  it('fails a file without creating the root when create_root is off', async () => {
    const results = await runExport({ create_root: false }, [await cardFile(ARW, 'raw')]);
    expect(results).toMatchObject([{ status: 'failed', error: `Root does not exist: ${root}` }]);
    expect(existsSync(root)).toBe(false);
  });
});

describe('card mirror and copy_all_files (Task 96)', () => {
  const MIRROR = { preset: 'card_mirror', folder_template: '{import_date} {card}/{card_path}' };
  const P2 = 'CONTENTS/VIDEO/0001AB.MXF';
  const P2_SIDECARS = ['CONTENTS/AUDIO/0001AB00.MXF', 'CONTENTS/CLIP/0001AB.XML', 'CONTENTS/ICON/0001AB.BMP', 'CONTENTS/PROXY/0001AB.MP4'];
  const support = (relpath: string, content = relpath): Promise<MediaFile> => cardFile(relpath, content, { support: true });
  /** `<root>/<import date> TEST`: where the mirror puts this job's card. */
  const mirrored = (ctx: TestExportContext, file: MediaFile, ...rest: string[]): string =>
    path.join(root, `${ctx.render('{import_date}', file)} TEST`, ...rest);
  const p2Clip = async (): Promise<MediaFile> => {
    await Promise.all(P2_SIDECARS.map((s) => cardFile(s, `bytes of ${s}`)));
    return cardFile(P2, 'video', { kind: 'video', sidecars: P2_SIDECARS });
  };

  it('has the option off by default, and the preset is a valid one', () => {
    expect(FolderConfigSchema.parse({})).toMatchObject({ copy_all_files: false });
    expect(FolderConfigSchema.safeParse({ root, ...MIRROR, copy_all_files: true }).success).toBe(true);
  });

  describe('the Card mirror preset', () => {
    it('puts a clip at its own folder on the card, under the import date and the card', async () => {
      const ctx = context();
      const clip = await p2Clip();
      const [result] = await runExport(MIRROR, [clip], ctx);
      expect([result?.status, result?.location]).toEqual(['done', mirrored(ctx, clip, 'CONTENTS', 'VIDEO', '0001AB.MXF')]);
    });

    it('lays a clip, its sidecars and a support file out exactly as the card has them', async () => {
      const ctx = context();
      const clip = await p2Clip();
      const lastclip = await support('LASTCLIP.TXT', '0001AB');
      await runExport({ ...MIRROR, copy_all_files: true }, [clip, lastclip], ctx);
      const files = (await readdir(mirrored(ctx, clip), { recursive: true, withFileTypes: true }))
        .filter((e) => e.isFile())
        .map((e) => path.relative(mirrored(ctx, clip), path.join(e.parentPath, e.name)).split(path.sep).join('/'))
        .sort((a, b) => a.localeCompare(b));
      expect(files).toEqual([...P2_SIDECARS, P2, 'LASTCLIP.TXT'].sort((a, b) => a.localeCompare(b)));
    });

    it('copies each file’s own bytes and time', async () => {
      const ctx = context();
      const clip = await p2Clip();
      await runExport({ ...MIRROR, copy_all_files: true }, [clip], ctx);
      const xml = mirrored(ctx, clip, ...'CONTENTS/CLIP/0001AB.XML'.split('/'));
      expect([await text(xml), Math.round((await stat(xml)).mtimeMs)]).toEqual(['bytes of CONTENTS/CLIP/0001AB.XML', MTIME]);
    });

    it('leaves no empty folder for an optional sidecar that is missing from the card', async () => {
      const ctx = context();
      const present = P2_SIDECARS.filter((s) => !s.includes('/ICON/'));
      await Promise.all(present.map((s) => cardFile(s, `bytes of ${s}`)));
      const clip = await cardFile(P2, 'video', { kind: 'video', sidecars: P2_SIDECARS });
      const [result] = await runExport({ ...MIRROR, copy_all_files: true }, [clip], ctx);
      expect([result?.status, existsSync(mirrored(ctx, clip, 'CONTENTS', 'ICON')), existsSync(mirrored(ctx, clip, 'CONTENTS', 'PROXY', '0001AB.MP4'))]).toEqual(['done', false, true]);
    });

    it('copies the sidecars without the sidecars option, as copy_all_files copies the whole tree', async () => {
      const ctx = context();
      const clip = await p2Clip();
      await runExport({ ...MIRROR, copy_all_files: true, sidecars: false }, [clip], ctx);
      expect(existsSync(mirrored(ctx, clip, 'CONTENTS', 'ICON', '0001AB.BMP'))).toBe(true);
    });

    it('with the option off still keeps the tree, and copies the clip’s essential audio but no other sidecar', async () => {
      const ctx = context();
      const clip = await p2Clip();
      await runExport({ ...MIRROR, copy_all_files: false, sidecars: false }, [clip], ctx);
      expect([existsSync(mirrored(ctx, clip, 'CONTENTS', 'VIDEO', '0001AB.MXF')), existsSync(mirrored(ctx, clip, 'CONTENTS', 'AUDIO', '0001AB00.MXF')), existsSync(mirrored(ctx, clip, 'CONTENTS', 'ICON', '0001AB.BMP'))]).toEqual([true, true, false]);
    });

    it('ignores videos_root, audio_root, split_kind and raw_subfolder: the tree is copied whole', async () => {
      const ctx = context();
      const videos = path.join(dir, 'videos');
      const clip = await p2Clip();
      const raw = await cardFile('DCIM/100A/DSC1.ARW', 'raw');
      const [video, still] = await runExport(
        { ...MIRROR, videos_root: videos, audio_root: path.join(dir, 'audio'), split_kind: true, raw_subfolder: 'RAW' },
        [clip, raw],
        ctx,
      );
      expect([video?.location, still?.location, existsSync(videos)]).toEqual([
        mirrored(ctx, clip, 'CONTENTS', 'VIDEO', '0001AB.MXF'),
        mirrored(ctx, clip, 'DCIM', '100A', 'DSC1.ARW'),
        false,
      ]);
    });

    it('puts a RAW clip’s sidecars into the RAW subfolder and a video clip’s into the kind folder under a custom {card_path} template (510)', async () => {
      const ctx = context();
      const layout = { folder_template: '{YYYY}/{card_path}', sidecars: true, raw_subfolder: 'RAW', split_kind: true };
      const xmp = await cardFile('DCIM/100A/DSC1.xmp', '<xmp/>');
      const raw = await cardFile('DCIM/100A/DSC1.ARW', 'raw', { sidecars: [xmp.relpath] });
      const xml = await cardFile('PRIVATE/M4ROOT/CLIP/C0001M01.XML', '<xml/>');
      const video = await cardFile('PRIVATE/M4ROOT/CLIP/C0001.MP4', 'video', { kind: 'video', sidecars: [xml.relpath] });
      await runExport(layout, [raw, video], ctx);
      const entries = await readdir(root, { recursive: true, withFileTypes: true });
      const copied = entries.filter((e) => e.isFile()).map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/'));
      expect(copied.toSorted((a, b) => a.localeCompare(b))).toEqual([
        '2026/DCIM/100A/Photos/RAW/DSC1.ARW',
        '2026/DCIM/100A/Photos/RAW/DSC1.xmp',
        '2026/PRIVATE/M4ROOT/CLIP/Videos/C0001.MP4',
        '2026/PRIVATE/M4ROOT/CLIP/Videos/C0001M01.XML',
      ]);
    });

    it('is not split by roots in validate and in the roots it lists', () => {
      const instance = { id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0, config: { root: '/a', ...MIRROR, videos_root: '/b', audio_root: '/c' } };
      expect(folderRoots([instance])).toEqual(['/a']);
    });

    it('gives a second card with the same clip names its own _n, its sidecars the same _n (the rule is unchanged)', async () => {
      const ctx = context();
      const sony = ['PRIVATE/M4ROOT/CLIP/C0001M01.XML', 'PRIVATE/M4ROOT/SUB/C0001S03.MP4'];
      const first = await (async () => {
        await Promise.all(sony.map((s) => cardFile(s, `A ${s}`)));
        return cardFile('PRIVATE/M4ROOT/CLIP/C0001.MP4', 'clip A', { kind: 'video', sidecars: sony });
      })();
      const cardB = path.join(dir, 'card-b');
      await Promise.all(sony.map((s) => cardFile(s, `B ${s}`, {}, cardB)));
      const second = await cardFile('PRIVATE/M4ROOT/CLIP/C0001.MP4', 'clip B!', { kind: 'video', sidecars: sony }, cardB);
      await runExport({ ...MIRROR, copy_all_files: true }, [first, second], ctx);
      const at = (...p: string[]) => mirrored(ctx, first, 'PRIVATE', 'M4ROOT', ...p);
      const sorted = (names: string[]): string[] => [...names].sort((a, b) => a.localeCompare(b));
      expect([sorted(await readdir(at('CLIP'))), sorted(await readdir(at('SUB')))]).toEqual([
        sorted(['C0001.MP4', 'C0001M01.XML', 'C0001M01_1.XML', 'C0001_1.MP4']),
        sorted(['C0001S03.MP4', 'C0001S03_1.MP4']),
      ]);
    });
  });

  describe('support files', () => {
    it('are copied only with copy_all_files, at their folder on the card', async () => {
      const ctx = context();
      const file = await support('XDROOT/MEDIAPRO.XML', '<MediaProfile/>');
      const [result] = await runExport({ ...MIRROR, copy_all_files: true }, [file], ctx);
      expect([result?.status, result?.location, await text(mirrored(ctx, file, 'XDROOT', 'MEDIAPRO.XML'))]).toEqual([
        'done',
        mirrored(ctx, file, 'XDROOT', 'MEDIAPRO.XML'),
        '<MediaProfile/>',
      ]);
    });

    it('are not copied under a date layout, even handed one: the file fails with the reason and nothing lands (decision 2)', async () => {
      const file = await support('CONTENTS/LASTCLIP.TXT', '0001AB');
      const [result] = await runExport({ copy_all_files: true }, [file]);
      expect([result?.status, result?.error, existsSync(dated('CONTENTS', 'LASTCLIP.TXT'))]).toEqual([
        'failed',
        'A support file is copied only by a layout that holds {card_path}',
        false,
      ]);
    });

    it('at the card root land at the card folder of the mirror, with nothing between', async () => {
      const ctx = context();
      const file = await support('LASTCLIP.TXT', '0001AB');
      const [result] = await runExport({ ...MIRROR, copy_all_files: true }, [file], ctx);
      expect(result?.location).toBe(mirrored(ctx, file, 'LASTCLIP.TXT'));
    });

    it('under a layout that holds {card_path} follow the template alone', async () => {
      const file = await support('CONTENTS/LASTCLIP.TXT');
      const [result] = await runExport({ copy_all_files: true, folder_template: 'x/{card_path}' }, [file]);
      expect(result?.location).toBe(path.join(root, 'x', 'CONTENTS', 'LASTCLIP.TXT'));
    });

    it('are verified like media: a copy that is not the source never reaches its name', async () => {
      const ctx = context();
      const file = await support('XDROOT/MEDIAPRO.XML', 'x'.repeat(2000));
      const spy = flipFirstWrittenByte();
      const [result] = await runExport({ ...MIRROR, copy_all_files: true, verify: 'reread' }, [file], ctx);
      spy.mockRestore();
      expect([result?.status, existsSync(mirrored(ctx, file, 'XDROOT', 'MEDIAPRO.XML'))]).toEqual(['failed', false]);
    });

    it('are verified when copied, and listed in the manifest of their folder', async () => {
      const ctx = context();
      const file = await support('XDROOT/MEDIAPRO.XML', '<MediaProfile/>');
      const [result] = await runExport({ ...MIRROR, copy_all_files: true, verify: 'reread', write_manifest: true }, [file], ctx);
      const manifest = await text(mirrored(ctx, file, 'XDROOT', '.aim-manifest.xxh128'));
      expect([result?.verified, manifest]).toEqual([true, `${file.checksum}  MEDIAPRO.XML\n`]);
    });

    it('skip a second copy already there, as media do', async () => {
      const ctx = context();
      const file = await support('XDROOT/MEDIAPRO.XML');
      await runExport({ ...MIRROR, copy_all_files: true }, [file], ctx);
      const [again] = await runExport({ ...MIRROR, copy_all_files: true }, [await support('XDROOT/MEDIAPRO.XML')], ctx);
      expect(again?.status).toBe('skipped');
    });
  });

  describe('cardRootOf', () => {
    it('is <root>/<import date> <card> for the mirror, whatever the file', async () => {
      const ctx = context();
      const a = await cardFile('DCIM/100A/A.JPG', 'a');
      const b = await support('PRIVATE/M4ROOT/MEDIAPRO.XML');
      const cfg = FolderConfigSchema.parse({ root, ...MIRROR });
      expect([cardRootOf(cfg, ctx, a), cardRootOf(cfg, ctx, b)]).toEqual([mirrored(ctx, a), mirrored(ctx, a)]);
    });

    it('is the root for every other layout', async () => {
      const ctx = context();
      const a = await cardFile('DCIM/100A/A.JPG', 'a');
      expect(cardRootOf(FolderConfigSchema.parse({ root }), ctx, a)).toBe(root);
    });

    it('is the root when a date sits above {card_path}: each file follows its own date, so the card has no one folder', async () => {
      const ctx = context();
      const a = await cardFile('DCIM/100A/A.JPG', 'a');
      const b = await cardFile('DCIM/100A/B.JPG', 'b', { taken: { ...TAKEN, year: 2025 } });
      const cfg = FolderConfigSchema.parse({ root, folder_template: '{YYYY}/{card_path}' });
      expect([cardRootOf(cfg, ctx, a), cardRootOf(cfg, ctx, b)]).toEqual([root, root]);
    });

    it('is where a mirrored file lands', async () => {
      const ctx = context();
      const a = await cardFile('DCIM/100A/A.JPG', 'a');
      const [result] = await runExport(MIRROR, [a], ctx);
      expect(result?.location?.startsWith(cardRootOf(FolderConfigSchema.parse({ root, ...MIRROR }), ctx, a) + path.sep)).toBe(true);
    });
  });
});

describe('validate', () => {
  const validate = (config: Record<string, unknown>, ctx?: { bytesTotal: number }) =>
    exporterFor(config).validate(ctx);

  it('creates a missing root and passes, the same way twice', async () => {
    expect(await validate({})).toEqual([]);
    expect((await stat(root)).isDirectory()).toBe(true);
    expect(await validate({})).toEqual([]);
  });

  it('reports layout problems, the same way twice, to a caller that skipped the schema', async () => {
    // The schema refuses this template (Settings would); validate() still checks the layout.
    const exporter = folderExporter.create('nas', { ...FolderConfigSchema.parse({ root }), filename_template: '{YYYY}' });
    const messages = await exporter.validate();
    expect(messages).toEqual(['Filename template must contain {filename}, {stem} or {seq}']);
    expect(await exporter.validate()).toEqual(messages);
  });

  it("refuses a template with bad syntax in the config schema, at the template's key", () => {
    const result = FolderConfigSchema.safeParse({ root, folder_template: '{YYYY}/{nope}' });
    expect(result.error?.issues.map(({ path, message }) => ({ path, message }))).toEqual([
      { path: ['folder_template'], message: 'Unknown token {nope}' },
    ]);
  });

  it('reports a missing root when create_root is off', async () => {
    const messages = await validate({ create_root: false });
    expect(messages).toEqual([`Root does not exist: ${root}`]);
    expect(await validate({ create_root: false })).toEqual(messages);
    expect(existsSync(root)).toBe(false);
  });

  it('reports a root that is not a directory', async () => {
    await writeFile(root, 'not a folder');
    expect(await validate({})).toEqual([`Root is not a directory: ${root}`]);
  });

  it('reports too little free space for min_free_gb or for the job', async () => {
    await mkdir(root);
    const short = /^Not enough free space: need 1000 PB, [\d.]+ [KMGTP]?B free$/;
    const byMinimum = await validate({ min_free_gb: 1e9 });
    expect(byMinimum).toHaveLength(1);
    expect(byMinimum[0]).toMatch(short);
    const byJob = await validate({}, { bytesTotal: 1e18 });
    expect(byJob).toHaveLength(1);
    expect(byJob[0]).toMatch(short);
    expect(await validate({}, { bytesTotal: 1 })).toEqual([]);
  });

  it('checks audio_root as well', async () => {
    await mkdir(root);
    const audio = path.join(dir, 'audio');
    expect(await validate({ create_root: false, audio_root: audio })).toEqual([`Root does not exist: ${audio}`]);
  });

  it('checks videos_root as well', async () => {
    await mkdir(root);
    const videos = path.join(dir, 'videos');
    expect(await validate({ create_root: false, videos_root: videos })).toEqual([`Root does not exist: ${videos}`]);
  });

  // On Windows a mountpoint is a drive other than the system drive or a share (design 5.3), so the folder is made one of the system drive's.
  it('reports a root that is not a mountpoint (on Windows: a root on the system drive)', async () => {
    await mkdir(root);
    if (!posix) vi.stubEnv('SystemDrive', path.parse(root).root.slice(0, 2));
    try {
      expect(await validate({ require_mountpoint: true })).toEqual([`Root is not a mountpoint: ${root}`]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('roots under the config folder (D12, C3-08)', () => {
  let configDir: string;
  beforeEach(async () => {
    configDir = path.join(dir, 'config');
    await mkdir(configDir, { recursive: true });
    vi.stubEnv('AIM_CONFIG_DIR', configDir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const settings = AppSettingsSchema.parse({});
  const problems = (config: Record<string, unknown>) => folderExporter.validate!(FolderConfigSchema.parse(config), settings);

  it('refuses the config folder itself and any folder inside it, at the field, whatever AIM_ALLOWED_ROOTS says', async () => {
    vi.stubEnv('AIM_ALLOWED_ROOTS', dir);
    const inside = path.join(configDir, 'scripts');
    expect(await problems({ root: configDir })).toEqual([{ path: 'root', message: CONFIG_DIR_REFUSED }]);
    expect(await problems({ root: inside })).toEqual([{ path: 'root', message: CONFIG_DIR_REFUSED }]);
    expect(await problems({ root: path.join(configDir, 'a', '..', 'b') })).toEqual([{ path: 'root', message: CONFIG_DIR_REFUSED }]);
    expect(await problems({ root, videos_root: inside })).toEqual([{ path: 'videos_root', message: CONFIG_DIR_REFUSED }]);
    expect(await problems({ root, audio_root: configDir })).toEqual([{ path: 'audio_root', message: CONFIG_DIR_REFUSED }]);
    expect(await problems({ root: configDir, videos_root: inside, audio_root: inside })).toEqual([
      { path: 'root', message: CONFIG_DIR_REFUSED },
      { path: 'videos_root', message: CONFIG_DIR_REFUSED },
      { path: 'audio_root', message: CONFIG_DIR_REFUSED },
    ]);
  });

  it('still refuses the config folder and anything inside it when any folder is allowed ("*", or unset in desktop mode), and takes a root outside it', async () => {
    const inside = path.join(configDir, 'scripts');
    for (const stub of ANY_FOLDER_STUBS) {
      stub();
      expect(await problems({ root: configDir })).toEqual([{ path: 'root', message: CONFIG_DIR_REFUSED }]);
      expect(await problems({ root: inside })).toEqual([{ path: 'root', message: CONFIG_DIR_REFUSED }]);
      expect(await problems({ root, videos_root: inside })).toEqual([{ path: 'videos_root', message: CONFIG_DIR_REFUSED }]);
      expect(await problems({ root })).toEqual([]);
    }
  });

  it('accepts a root beside the config folder, one whose name only starts like it, and one outside AIM_ALLOWED_ROOTS (D12: no roots policy)', async () => {
    vi.stubEnv('AIM_ALLOWED_ROOTS', path.join(dir, 'nowhere'));
    expect(await problems({ root })).toEqual([]);
    expect(await problems({ root: `${configDir}-backup` })).toEqual([]);
    expect(await problems({ root, videos_root: path.join(dir, 'videos'), audio_root: path.join(dir, 'audio') })).toEqual([]);
  });

  it('judges the real path: a link into the config folder is inside it (a junction on Windows, which needs no privilege)', async () => {
    const link = path.join(dir, 'link');
    await fs.promises.symlink(configDir, link, posix ? undefined : 'junction');
    expect(await problems({ root: path.join(link, 'x') })).toEqual([{ path: 'root', message: CONFIG_DIR_REFUSED }]);
  });

  it("defaults the config folder to the platform's when AIM_CONFIG_DIR is not set", async () => {
    vi.stubEnv('AIM_CONFIG_DIR', undefined);
    expect(await problems({ root: path.join(configDirOf(process.env), 'scripts') })).toEqual([{ path: 'root', message: CONFIG_DIR_REFUSED }]);
  });

  it('is checked again at job start and by Test, which neither create the folder nor write into it', async () => {
    const inside = path.join(configDir, 'imports');
    const exporter = exporterFor({ root: inside });
    expect(await exporter.validate()).toEqual([CONFIG_DIR_REFUSED]);
    expect(await exporter.test!()).toEqual({ ok: false, message: CONFIG_DIR_REFUSED });
    expect(existsSync(inside)).toBe(false);
    expect(await readdir(configDir)).toEqual([]);
    // The videos root is held to it too.
    expect(await exporterFor({ root, videos_root: inside }).validate()).toEqual([CONFIG_DIR_REFUSED]);
  });
});

describe('folderRoots', () => {
  const instance = (config: Record<string, unknown>, enabled = true) => ({ id: 'nas', type: 'folder', name: 'NAS', enabled, order: 0, config });

  it('lists the root, the videos root and the audio root of an enabled instance, each once', () => {
    const roots = folderRoots([instance({ root: '/a', videos_root: '/b', audio_root: '/c' }), instance({ root: '/a', audio_root: '/c' })]);
    expect(roots).toEqual(['/a', '/b', '/c']);
  });

  it('leaves out a disabled instance and an audio root equal to the root', () => {
    expect(folderRoots([instance({ root: '/a', audio_root: '/a' }), instance({ root: '/z', audio_root: '/y' }, false)])).toEqual(['/a']);
  });
});

describe('test()', () => {
  it('writes and removes a probe file and reports the free space', async () => {
    const result = await exporterFor({}).test!();
    expect(result).toEqual({ ok: true, message: expect.stringMatching(/^Writable, [\d.]+ [KMGTP]?B free$/) });
    expect(await readdir(root)).toEqual([]);
  });

  it('names the free space of the videos root and the audio root', async () => {
    const result = await exporterFor({ videos_root: path.join(dir, 'videos'), audio_root: path.join(dir, 'audio') }).test!();
    expect(result).toEqual({ ok: true, message: expect.stringMatching(/^Writable, [\d.]+ [KMGTP]?B free \(videos: [\d.]+ [KMGTP]?B free, audio: [\d.]+ [KMGTP]?B free\)$/) });
  });

  it('fails when the root cannot take files', async () => {
    await writeFile(root, 'not a folder');
    expect(await exporterFor({}).test!()).toEqual({ ok: false, message: `Root is not a directory: ${root}` });
  });
});

describe('withSuffix', () => {
  it('inserts _n before the extension', () => {
    expect(withSuffix('/x/DSC.ARW', 1)).toBe('/x/DSC_1.ARW');
    expect(withSuffix(String.raw`C:\x\DSC.tar.gz`, 2)).toBe(String.raw`C:\x\DSC.tar_2.gz`);
  });

  it('appends _n to a name without an extension', () => {
    expect(withSuffix('/x.y/README', 3)).toBe('/x.y/README_3');
    expect(withSuffix('/x/.hidden', 1)).toBe('/x/.hidden_1');
  });
});

describe('freeBytes and isMountpoint', () => {
  it('reads a positive free-space figure', async () => {
    expect(await freeBytes(dir)).toBeGreaterThan(0);
  });

  // The device test of Linux and macOS runs on the real folders of either machine (platform injected); the drive rule has its own cases in fsutil.mountpoint.test.ts.
  it.each(['linux', 'darwin'] as const)('tells a mountpoint from a plain directory, on %s', async (platform) => {
    expect(await isMountpoint(path.parse(dir).root, platform)).toBe(true);
    expect(await isMountpoint(dir, platform)).toBe(false);
  });
});

describe('asc_mhl: one ASC MHL generation per job (Task 97b)', () => {
  const MIRROR = { preset: 'card_mirror', folder_template: '{import_date} {card}/{card_path}' };
  const P2 = 'CONTENTS/VIDEO/0001AB.MXF';
  const P2_SIDECARS = ['CONTENTS/AUDIO/0001AB00.MXF', 'CONTENTS/CLIP/0001AB.XML', 'CONTENTS/ICON/0001AB.BMP', 'CONTENTS/PROXY/0001AB.MP4'];
  const byName = (a: string, b: string): number => a.localeCompare(b);
  /** U+FFFF: legal in a POSIX file name and on NTFS, and a character XML 1.0 cannot carry. */
  const NOT_XML = String.fromCodePoint(0xffff);

  /** The exporter's results for `files`, as the importer collects them before it calls the end-of-job hook. */
  async function resultsOf(exporter: ReturnType<typeof exporterFor>, files: MediaFile[], ctx: TestExportContext): Promise<FileResult[]> {
    const results: FileResult[] = [];
    for await (const r of exporter.export(files, ctx)) results.push(r);
    return results;
  }

  /** One job of the exporter: its results, then the end-of-job hook, as the importer calls them. */
  async function runJob(config: Record<string, unknown>, files: MediaFile[], ctx: TestExportContext = context()): Promise<FileResult[]> {
    const exporter = exporterFor(config);
    const results = await resultsOf(exporter, files, ctx);
    await exporter.afterJob?.(ctx, results);
    return results;
  }

  const mhlFolder = (at: string): string => path.join(at, 'ascmhl');
  const generationNames = async (at: string): Promise<string[]> =>
    (await readdir(mhlFolder(at)).catch(() => [] as string[])).filter((f) => f.endsWith('.mhl')).sort(byName);
  const chainOf = (at: string): string => path.join(mhlFolder(at), 'ascmhl_chain.xml');

  interface Recorded {
    relpath: string;
    size: number;
    mtime: number;
    xxh128: string;
  }

  /** The entries of the `n`th generation (1-based) in `at`, as written. */
  async function generation(at: string, n: number): Promise<Recorded[]> {
    const names = await generationNames(at);
    const xml = await text(path.join(mhlFolder(at), names[n - 1]!));
    const entries = xml.matchAll(/<path size="(\d+)" lastmodificationdate="([^"]+)">([^<]*)<\/path>\s*<xxh128 action="original">([0-9a-f]{32})<\/xxh128>/g);
    return [...entries].map((m) => ({ relpath: m[3]!, size: Number(m[1]), mtime: Date.parse(m[2]!), xxh128: m[4]! }));
  }

  const relpathsOf = async (at: string, n: number): Promise<string[]> => (await generation(at, n)).map((e) => e.relpath);

  /** Every file under `at` but the ascmhl folder, as `/`-separated paths relative to it. */
  async function treeOf(at: string): Promise<string[]> {
    const entries = await readdir(at, { recursive: true, withFileTypes: true });
    return entries
      .filter((e) => e.isFile())
      .map((e) => path.relative(at, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
      .filter((p) => !p.startsWith('ascmhl/'))
      .sort(byName);
  }

  const mirrored = (ctx: TestExportContext, file: MediaFile): string => path.join(root, `${ctx.render('{import_date}', file)} TEST`);
  const p2Clip = async (): Promise<MediaFile> => {
    await Promise.all(P2_SIDECARS.map((s) => cardFile(s, `bytes of ${s}`)));
    return cardFile(P2, 'video', { kind: 'video', sidecars: P2_SIDECARS });
  };

  it('has the option off by default and writes nothing without it', async () => {
    const file = await cardFile(ARW, 'raw bytes');
    await runJob({}, [file]);
    expect([FolderConfigSchema.parse({}).asc_mhl, await readdir(root)]).toEqual([false, ['2026']]);
  });

  it('turns verify on: a copy is verified even with verify set to off', async () => {
    const file = await cardFile(ARW, 'raw bytes');
    const [result] = await runJob({ asc_mhl: true, verify: 'off' }, [file]);
    expect(result).toMatchObject({ status: 'done', verified: true });
  });

  it('writes one generation in the root of a date layout: path, size, time and hash of the copy as it is on disk', async () => {
    const file = await cardFile(ARW, 'raw bytes');
    await runJob({ asc_mhl: true }, [file]);
    const dest = dated('DSC04512.ARW');
    expect(await generation(root, 1)).toEqual([
      { relpath: '2026/2026-10-23/DSC04512.ARW', size: 9, mtime: MTIME, xxh128: (await hashFile(dest)).xxh128 },
    ]);
  });

  it('lists a sidecar a transform made beside the file, as it is on disk (R537)', async () => {
    const made = path.join(dir, 'work', 'DSC04512.xmp');
    await mkdir(path.dirname(made), { recursive: true });
    await writeFile(made, '<stamp/>');
    const file = await cardFile(ARW, 'raw bytes', { derivedSidecars: [made] });
    await runJob({ asc_mhl: true }, [file]);
    const entries = await generation(root, 1);
    expect(entries.map((e) => e.relpath).sort(byName)).toEqual(['2026/2026-10-23/DSC04512.ARW', '2026/2026-10-23/DSC04512.xmp']);
    expect(entries.find((e) => e.relpath.endsWith('.xmp'))).toMatchObject({ size: 8, xxh128: (await hashFile(dated('DSC04512.xmp'))).xxh128 });
  });

  it('names the generation NNNN_<folder>_<UTC time>.mhl and keeps a chain file beside it', async () => {
    const file = await cardFile(ARW, 'raw bytes');
    await runJob({ asc_mhl: true }, [file]);
    expect(await readdir(mhlFolder(root))).toEqual([expect.stringMatching(/^0001_import_\d{4}-\d{2}-\d{2}_\d{6}Z\.mhl$/), 'ascmhl_chain.xml']);
  });

  it('writes a generation and a chain that validate against the ASC MHL schema', async () => {
    const file = await cardFile(ARW, 'raw bytes');
    await runJob({ asc_mhl: true }, [file]);
    const [name] = await generationNames(root);
    const errors = [await xsdErrors(path.join(mhlFolder(root), name!), 'generation'), await xsdErrors(chainOf(root), 'chain')];
    expect(errors).toEqual([[], []]);
  });

  it('signs the generation with AIM, its version, the host name and the job id', async () => {
    const file = await cardFile(ARW, 'raw bytes');
    await runJob({ asc_mhl: true }, [file], context({ host: 'ingest-01', appVersion: '1.13.0', jobId: 42 }));
    const [name] = await generationNames(root);
    const xml = await text(path.join(mhlFolder(root), name!));
    expect([xml.includes('<hostname>ingest-01</hostname>'), xml.includes('<tool version="1.13.0">AIM</tool>'), xml.includes('<comment>AIM job 42</comment>')]).toEqual([true, true, true]);
  });

  it('appends a generation per job: one, two and three jobs give generations 1, 2 and 3, each listing only its own files', async () => {
    await runJob({ asc_mhl: true }, [await cardFile('DCIM/100MSDCF/A.ARW', 'a')]);
    await runJob({ asc_mhl: true }, [await cardFile('DCIM/100MSDCF/B.ARW', 'bb')]);
    await runJob({ asc_mhl: true }, [await cardFile('DCIM/100MSDCF/C.ARW', 'ccc')]);
    const names = await generationNames(root);
    const listed = await Promise.all([1, 2, 3].map((n) => relpathsOf(root, n)));
    expect([names.map((n) => n.slice(0, 5)), listed]).toEqual([
      ['0001_', '0002_', '0003_'],
      [['2026/2026-10-23/A.ARW'], ['2026/2026-10-23/B.ARW'], ['2026/2026-10-23/C.ARW']],
    ]);
  });

  it('validates every one of three generations and the chain', async () => {
    await runJob({ asc_mhl: true }, [await cardFile('DCIM/100MSDCF/A.ARW', 'a')]);
    await runJob({ asc_mhl: true }, [await cardFile('DCIM/100MSDCF/B.ARW', 'bb')]);
    await runJob({ asc_mhl: true }, [await cardFile('DCIM/100MSDCF/C.ARW', 'ccc')]);
    const names = await generationNames(root);
    const errors = await Promise.all([
      ...names.map((n) => xsdErrors(path.join(mhlFolder(root), n), 'generation')),
      xsdErrors(chainOf(root), 'chain'),
    ]);
    expect(errors).toEqual([[], [], [], []]);
  });

  describe('under the Card mirror', () => {
    it('writes the generation in the card’s own folder, listing the clip, every sidecar and the support file', async () => {
      const ctx = context();
      const clip = await p2Clip();
      const lastclip = await cardFile('LASTCLIP.TXT', '0001AB', { support: true });
      await runJob({ ...MIRROR, copy_all_files: true, asc_mhl: true }, [clip, lastclip], ctx);
      const card = mirrored(ctx, clip);
      expect([(await relpathsOf(card, 1)).sort(byName), await readdir(root)]).toEqual([await treeOf(card), [path.basename(card)]]);
    });

    it('records each file’s size, time and hash as it is in the mirror, sidecars included', async () => {
      const ctx = context();
      const clip = await p2Clip();
      await runJob({ ...MIRROR, copy_all_files: true, asc_mhl: true }, [clip], ctx);
      const card = mirrored(ctx, clip);
      const entries = await generation(card, 1);
      const actual = await Promise.all(
        entries.map(async (e) => {
          const file = path.join(card, ...e.relpath.split('/'));
          const st = await stat(file);
          return { relpath: e.relpath, size: st.size, mtime: Math.round(st.mtimeMs), xxh128: (await hashFile(file)).xxh128 };
        }),
      );
      expect(entries).toEqual(actual);
    });

    it('lists the essential sidecars of a clip while the sidecars option is off', async () => {
      const ctx = context();
      const clip = await p2Clip();
      await runJob({ ...MIRROR, asc_mhl: true }, [clip], ctx);
      expect(await relpathsOf(mirrored(ctx, clip), 1)).toEqual(['CONTENTS/AUDIO/0001AB00.MXF', P2]);
    });

    it('leaves no ascmhl folder in the instance root', async () => {
      const ctx = context();
      const clip = await p2Clip();
      await runJob({ ...MIRROR, asc_mhl: true }, [clip], ctx);
      expect(existsSync(mhlFolder(root))).toBe(false);
    });
  });

  it('names AIM’s own manifest as ignored when write_manifest is on, and does not list it', async () => {
    const file = await cardFile(ARW, 'raw bytes');
    await runJob({ asc_mhl: true, write_manifest: true }, [file]);
    const [name] = await generationNames(root);
    const xml = await text(path.join(mhlFolder(root), name!));
    expect([xml.includes('<pattern>.aim-manifest.xxh128</pattern>'), await relpathsOf(root, 1)]).toEqual([true, ['2026/2026-10-23/DSC04512.ARW']]);
  });

  it('leaves a failed file out and says so in the job log, and records the rest', async () => {
    const good = await cardFile('DCIM/100MSDCF/GOOD.ARW', 'good bytes');
    const bad = await cardFile('DCIM/100MSDCF/BAD.ARW', 'bad bytes '.repeat(200));
    const ctx = context();
    const spy = flipFirstWrittenByte('BAD');
    let results: FileResult[];
    try {
      results = await runJob({ asc_mhl: true, verify: 'reread' }, [good, bad], ctx);
    } finally {
      spy.mockRestore();
    }
    expect([results.map((r) => r.status), await relpathsOf(root, 1)]).toEqual([['done', 'failed'], ['2026/2026-10-23/GOOD.ARW']]);
    expect(ctx.logs.filter((l) => l.startsWith('warn: ASC MHL:') && l.includes('DCIM/100MSDCF/BAD.ARW'))).toHaveLength(1);
  });

  it('writes no generation when every file failed, and says so', async () => {
    const bad = await cardFile('DCIM/100MSDCF/BAD.ARW', 'bad bytes '.repeat(200));
    const ctx = context();
    const spy = flipFirstWrittenByte();
    try {
      await runJob({ asc_mhl: true, verify: 'reread' }, [bad], ctx);
    } finally {
      spy.mockRestore();
    }
    expect([existsSync(mhlFolder(root)), ctx.logs.some((l) => l.includes('ASC MHL: no file of this job is in the destination'))]).toEqual([false, true]);
  });

  it('writes no generation when the job was cancelled', async () => {
    const file = await cardFile(ARW, 'raw bytes');
    const ctx = context();
    const exporter = exporterFor({ asc_mhl: true });
    const results = await resultsOf(exporter, [file], ctx);
    ctx.cancel();
    await exporter.afterJob?.(ctx, results);
    expect(existsSync(mhlFolder(root))).toBe(false);
  });

  it('lists a verified file it found already in place (a retry), so the tree stays complete', async () => {
    await runJob({ asc_mhl: true }, [await cardFile(ARW, 'raw bytes')]);
    const [again] = await runJob({ asc_mhl: true }, [await cardFile(ARW, 'raw bytes')]);
    expect([again?.status, await relpathsOf(root, 2)]).toEqual(['skipped', ['2026/2026-10-23/DSC04512.ARW']]);
  });

  it('serializes two jobs writing into one root: the second waits for the first, whose generation it chains on', async () => {
    const [one, two] = [context(), context({ jobId: 2 })];
    const [fileA, fileB] = [path.join(root, 'A.ARW'), path.join(root, 'B.ARW')];
    await mkdir(root, { recursive: true });
    await Promise.all([writeFile(fileA, 'a'), writeFile(fileB, 'bb')]);
    // Job 1's write is held until job 2 has hashed its file and reached the queue; unqueued, job 2 would write first.
    const held = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const hashed = Promise.withResolvers<void>();
    const { appendGeneration: write } = await vi.importActual<typeof import('./ascmhl.ts')>('./ascmhl.ts');
    const { hashFile: hash } = await vi.importActual<typeof import('../hash.ts')>('../hash.ts');
    vi.mocked(appendGeneration).mockImplementationOnce(async (...args) => {
      entered.resolve();
      await held.promise;
      return write(...args);
    });
    vi.mocked(hashFile).mockImplementationOnce(async (...args) => {
      const hashes = await hash(...args);
      hashed.resolve();
      return hashes;
    });
    const first = writeProofs(one, [{ name: 'A.ARW', dest: fileA, root, xxh128: '0'.repeat(32) }], []);
    await entered.promise;
    const second = writeProofs(two, [{ name: 'B.ARW', dest: fileB, root }], []);
    await hashed.promise;
    await new Promise<void>((resume) => setImmediate(resume));
    held.resolve();
    await Promise.all([first, second]);
    const names = await generationNames(root);
    expect(names.map((n) => n.slice(0, 5))).toEqual(['0001_', '0002_']);
    const chain = [...(await text(chainOf(root))).matchAll(/sequencenr="(\d+)"\s*>\s*<path>([^<]*)<\/path>\s*<c4>([^<]*)<\/c4>/g)];
    const c4s = await Promise.all(names.map(async (n) => c4Of(await text(path.join(mhlFolder(root), n)))));
    expect({
      files: chain.map((m) => [m[1], m[2]]),
      c4s: chain.map((m) => m[3]),
      listed: [await relpathsOf(root, 1), await relpathsOf(root, 2)],
    }).toEqual({
      files: [
        ['1', names[0]],
        ['2', names[1]],
      ],
      c4s,
      listed: [['A.ARW'], ['B.ARW']],
    });
  });

  it('stops hashing between small chunks of files once the job is cancelled, writes no generation and reports what it is doing (546)', async () => {
    const ctx = context();
    await mkdir(root, { recursive: true });
    const names = Array.from({ length: 12 }, (_, i) => `F${String(i).padStart(2, '0')}.ARW`);
    await Promise.all(names.map((name) => writeFile(path.join(root, name), name)));
    const { hashFile: hash } = await vi.importActual<typeof import('../hash.ts')>('../hash.ts');
    let hashed = 0;
    vi.mocked(hashFile).mockImplementation(async (...args) => {
      hashed++;
      if (hashed === 2) ctx.cancel();
      return hash(...args);
    });
    await writeProofs(ctx, names.map((name) => ({ name, dest: path.join(root, name), root })), []);
    expect([hashed < names.length, hashed >= 2, ctx.progressCalls.some(([, current]) => current?.startsWith('ASC MHL') === true), await generationNames(root)]).toEqual([
      true,
      true,
      true,
      [],
    ]);
  });

  it('says it is writing the generation before it hashes the files that have no hash yet (546)', async () => {
    const ctx = context();
    await runJob({ asc_mhl: true }, [await cardFile(ARW, 'raw bytes')], ctx);
    expect(ctx.logs.filter((l) => l.includes('ASC MHL: reading'))).toEqual(['info: ASC MHL: reading 1 file for the generation in ' + path.join(root)]);
  });

  it('leaves out a file whose time XML cannot hold, says so, and still records the rest (the generation validates)', async () => {
    const odd = await cardFile('DCIM/100MSDCF/ODD.ARW', 'odd');
    const fine = await cardFile('DCIM/100MSDCF/FINE.ARW', 'fine');
    const ctx = context();
    const exporter = exporterFor({ asc_mhl: true });
    const results = await resultsOf(exporter, [odd, fine], ctx);
    // The destination file reads as last modified in the year 10000, as it would on a filesystem that wrote a bogus time.
    const { stat: real } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(stat).mockImplementation(async (...args: Parameters<typeof stat>) => {
      const st = await real(...args);
      return String(args[0]).endsWith('ODD.ARW') ? Object.assign(st, { mtimeMs: Date.UTC(10_000, 0, 1) }) : st;
    });
    try {
      await exporter.afterJob!(ctx, results);
    } finally {
      vi.mocked(stat).mockImplementation(real);
    }
    const [name] = await generationNames(root);
    expect([
      await relpathsOf(root, 1),
      ctx.logs.filter((l) => l.startsWith('warn: ASC MHL:') && l.includes('ODD')),
      await xsdErrors(path.join(mhlFolder(root), name!), 'generation'),
    ]).toEqual([['2026/2026-10-23/FINE.ARW'], [expect.stringMatching(/is left out of the generation: .*time/)], []]);
  });

  it('leaves out a file whose hash is not a hash, and records the rest', async () => {
    const [fileA, fileB] = [path.join(root, 'A.ARW'), path.join(root, 'B.ARW')];
    await mkdir(root, { recursive: true });
    await Promise.all([writeFile(fileA, 'a'), writeFile(fileB, 'bb')]);
    const ctx = context();
    await writeProofs(
      ctx,
      [
        { name: 'A.ARW', dest: fileA, root, xxh128: 'not a hash' },
        { name: 'B.ARW', dest: fileB, root },
      ],
      [],
    );
    expect([await relpathsOf(root, 1), ctx.logs.filter((l) => l.includes('A.ARW') && l.includes('is left out of the generation: '))]).toEqual([
      ['B.ARW'],
      [expect.stringContaining('xxh128')],
    ]);
  });

  it('leaves out a file whose name XML cannot carry, says so, and records the rest', async () => {
    const odd = await cardFile(`DCIM/100MSDCF/ODD${NOT_XML}.ARW`, 'odd');
    const fine = await cardFile('DCIM/100MSDCF/FINE.ARW', 'fine');
    const ctx = context();
    await runJob({ asc_mhl: true }, [odd, fine], ctx);
    expect([await relpathsOf(root, 1), ctx.logs.filter((l) => l.startsWith('warn: ASC MHL:') && l.includes('ODD'))]).toEqual([
      ['2026/2026-10-23/FINE.ARW'],
      [expect.stringContaining('is left out of the generation')],
    ]);
  });

  // The reference tool is the normative check (pip `ascmhl`, installed by scripts/preflight-linux.mjs; `verify` is on `ascmhl-debug`).
  describe.skipIf(!referenceTool)('verified by the reference ascmhl tool', { timeout: 30_000 }, () => {
    const verify = (at: string) => run('ascmhl-debug', ['verify', at], { allowNonZero: true, timeoutMs: 60_000 });

    it('passes on the destination after each of three jobs', async () => {
      await runJob({ asc_mhl: true }, [await cardFile('DCIM/100MSDCF/A.ARW', 'a')]);
      const afterOne = (await verify(root)).code;
      await runJob({ asc_mhl: true }, [await cardFile('DCIM/100MSDCF/B.ARW', 'bb')]);
      const afterTwo = (await verify(root)).code;
      await runJob({ asc_mhl: true }, [await cardFile('DCIM/100MSDCF/C.ARW', 'ccc')]);
      expect([afterOne, afterTwo, (await verify(root)).code]).toEqual([0, 0, 0]);
    });

    it('passes on a card mirror with sidecars, a support file and AIM’s own manifests in the tree', async () => {
      const ctx = context();
      const clip = await p2Clip();
      const lastclip = await cardFile('LASTCLIP.TXT', '0001AB', { support: true });
      await runJob({ ...MIRROR, copy_all_files: true, asc_mhl: true, write_manifest: true }, [clip, lastclip], ctx);
      expect((await verify(mirrored(ctx, clip))).code).toBe(0);
    });

    it('passes after a job that left a failed file out, and again after the retry that adds it', async () => {
      const good = await cardFile('DCIM/100MSDCF/GOOD.ARW', 'good bytes');
      const bad = await cardFile('DCIM/100MSDCF/BAD.ARW', 'bad bytes '.repeat(200));
      const spy = flipFirstWrittenByte('BAD');
      try {
        await runJob({ asc_mhl: true, verify: 'reread' }, [good, bad]);
      } finally {
        spy.mockRestore();
      }
      const afterFirst = (await verify(root)).code;
      await runJob({ asc_mhl: true, verify: 'reread' }, [bad]);
      expect([afterFirst, (await verify(root)).code]).toEqual([0, 0]);
    });

    it('passes when a retry lists a file an earlier generation already holds (written again as original)', async () => {
      await runJob({ asc_mhl: true }, [await cardFile(ARW, 'raw bytes')]);
      const [again] = await runJob({ asc_mhl: true }, [await cardFile(ARW, 'raw bytes')]);
      expect([again?.status, await relpathsOf(root, 1), await relpathsOf(root, 2), (await verify(root)).code]).toEqual([
        'skipped',
        ['2026/2026-10-23/DSC04512.ARW'],
        ['2026/2026-10-23/DSC04512.ARW'],
        0,
      ]);
    });

    it('fails once a recorded file changes, so the passes above mean something', async () => {
      await runJob({ asc_mhl: true }, [await cardFile(ARW, 'raw bytes')]);
      await writeFile(dated('DSC04512.ARW'), 'RAW BYTES');
      expect((await verify(root)).code).not.toBe(0);
    });
  });
});

describe('the link fast path (Task 138, R668, R706): the file is linked into place and its drop-folder name removed last', () => {
  const XMP = 'DCIM/100MSDCF/DSC04512.xmp';

  /** A file of a drop card: read where it stands, so its `sourcePath` is its `path`. */
  async function dropFile(relpath: string, content: string, extra: Partial<MediaFile> = {}): Promise<MediaFile> {
    const file = await cardFile(relpath, content, extra);
    file.sourcePath = file.path;
    return file;
  }

  /** `only`: the kinds this instance is the sole destination of (R704); every kind unless a test narrows it. */
  const dropCtx = (after_import: 'keep' | 'move' | 'delete', opts: TestContextOptions = {}, only: MediaKind[] = ['photo', 'video', 'audio']) =>
    context({ ...opts, source: { kind: 'drop', after_import, only } });

  /** `stat` reports a `dev` per path: the card folder and the destination root are on different devices when `apart`. */
  function devices(apart: boolean): void {
    const real = fs.promises.stat.bind(fs.promises);
    vi.spyOn(fs.promises, 'stat').mockImplementation((async (p: fs.PathLike, o?: unknown) => {
      const st = await real(p, o as never);
      return Object.assign(st, { dev: apart && !String(p).startsWith(root) ? 1 : 2 });
    }) as never);
  }

  describe.each(['move', 'delete'] as const)('a drop card with after_import %s', (policy) => {
    it('on one device links the file into place: hashes recorded, the source name removed at the end, the result as for a copy', async () => {
      devices(false);
      const file = await dropFile(ARW, 'raw bytes');
      const src = file.path;
      const expected = await hashFile(src, { sha1: true });
      const ctx = dropCtx(policy, { wantSha1: true });
      const [result] = await runExport({}, [file], ctx);
      const dest = dated('DSC04512.ARW');
      expect(result).toMatchObject({ status: 'done', location: dest, verified: true });
      expect(await text(dest)).toBe('raw bytes');
      expect(existsSync(src)).toBe(false);
      expect(file.path).toBe(dest);
      expect(file.sourcePath).toBe(src);
      expect([file.checksum, file.sha1]).toEqual([expected.xxh128, expected.sha1]);
      expect(Math.round((await stat(dest)).mtimeMs)).toBe(MTIME);
      expect(await readdir(dated())).toEqual(['DSC04512.ARW']);
      expect(ctx.progressCalls.reduce((sum, [n]) => sum + n, 0)).toBe(file.size);
    });

    it('on different devices copies: the source stays', async () => {
      devices(true);
      const file = await dropFile(ARW, 'raw bytes');
      const src = file.path;
      const [result] = await runExport({}, [file], dropCtx(policy));
      expect(result).toMatchObject({ status: 'done', location: dated('DSC04512.ARW') });
      expect(await text(src)).toBe('raw bytes');
      expect(await text(dated('DSC04512.ARW'))).toBe('raw bytes');
    });
  });

  it('keeps the drop folder’s card sidecar, and does not list it, when a transform’s sidecar replaces its linked copy at the destination (Owner D56, D57, D48)', async () => {
    devices(false);
    await dropFile(XMP, '<camera/>');
    const made = path.join(dir, 'work', 'DSC04512.xmp');
    await mkdir(path.dirname(made), { recursive: true });
    await writeFile(made, '<stamp/>');
    const file = await dropFile(ARW, 'raw bytes', { sidecars: [XMP], derivedSidecars: [made] });
    const cardXmp = path.join(card, ...XMP.split('/'));
    const ctx = dropCtx('move');
    const [result] = await runExport({ sidecars: true }, [file], ctx);
    expect(result).toMatchObject({ status: 'done', location: dated('DSC04512.ARW') });
    // The destination's name holds the transform's bytes: a name of its own, not the drop file's inode the card sidecar was linked as.
    expect(await text(dated('DSC04512.xmp'))).toBe('<stamp/>');
    // The card's sidecar is not counted as copied, so the step after the import leaves it and the clip on the card: neither drop name is removed (D48, D56).
    expect(result?.sidecars ?? []).toEqual([]);
    expect(await text(cardXmp)).toBe('<camera/>');
    expect(await text(file.sourcePath!)).toBe('raw bytes');
    // The destination clip is a file of its own, no longer the drop file's inode, and no .part is left.
    expect((await stat(file.sourcePath!)).ino).not.toBe((await stat(dated('DSC04512.ARW'))).ino);
    expect(await text(dated('DSC04512.ARW'))).toBe('raw bytes');
    expect(ctx.logs.filter((l) => l.startsWith('info: ') && l.includes('its sidecar DCIM/100MSDCF/DSC04512.xmp') && l.includes("DSC04512.xmp was not placed at the destination: a transform's sidecar took its name") && l.includes('the clip stays in the drop folder'))).toHaveLength(1);
    // One line about the sidecar, not two: the copy step's own note is left out for a linked clip, and the line says what became of the link.
    expect(ctx.logs.filter((l) => l.startsWith('info: ') && l.includes('DSC04512.xmp'))).toHaveLength(1);
    expect(ctx.logs.some((l) => l.includes('the destination has a copy of its own'))).toBe(true);
    expect((await readdir(dated())).filter((n) => n.endsWith('.part'))).toEqual([]);
  });

  it('keeps the clip’s drop-folder name, and the card sidecar’s, when the stage took the card sidecar out of the list because a transform’s sidecar took its name (D48, D56)', async () => {
    devices(false);
    await dropFile(XMP, '<camera/>');
    const made = path.join(dir, 'work', 'DSC04512.xmp');
    await mkdir(path.dirname(made), { recursive: true });
    await writeFile(made, '<stamp/>');
    // As the stage hands it over: the card's .xmp is no longer in the file's sidecars, only recorded as replaced.
    const file = await dropFile(ARW, 'raw bytes', { derivedSidecars: [made], replacedSidecars: [XMP] });
    const ctx = dropCtx('delete');
    const [result] = await runExport({ sidecars: true }, [file], ctx);
    expect(result).toMatchObject({ status: 'done', location: dated('DSC04512.ARW') });
    expect(await text(dated('DSC04512.xmp'))).toBe('<stamp/>');
    expect(await text(file.sourcePath!)).toBe('raw bytes');
    expect(await text(path.join(card, ...XMP.split('/')))).toBe('<camera/>');
    expect((await stat(file.sourcePath!)).ino).not.toBe((await stat(dated('DSC04512.ARW'))).ino);
    expect(ctx.logs.filter((l) => l.startsWith('info: ') && l.includes('its sidecar ' + XMP) && l.includes(XMP + " was not placed at the destination: a transform's sidecar took its name") && l.includes('the clip stays in the drop folder'))).toHaveLength(1);
  });

  it('removes the clip’s name as before when the replaced card sidecar is one this instance never copies (sidecars off)', async () => {
    devices(false);
    await dropFile(XMP, '<camera/>');
    const made = path.join(dir, 'work', 'DSC04512.xmp');
    await mkdir(path.dirname(made), { recursive: true });
    await writeFile(made, '<stamp/>');
    const file = await dropFile(ARW, 'raw bytes', { derivedSidecars: [made], replacedSidecars: [XMP] });
    const src = file.sourcePath!;
    const [result] = await runExport({ sidecars: false }, [file], dropCtx('delete'));
    expect(result).toMatchObject({ status: 'done' });
    expect(existsSync(src)).toBe(false);
  });

  it('keeps the clip’s drop-folder name, and its other sidecar’s, when an optional sidecar was refused because its destination name holds a file of another size (D48, D56)', async () => {
    devices(false);
    const xmp = await dropFile(XMP, '<camera/>');
    const jpg = await dropFile('DCIM/100MSDCF/DSC04512.thm', 'thumb');
    const file = await dropFile(ARW, 'raw bytes', { sidecars: [xmp.relpath, jpg.relpath] });
    // Another import's file holds the .xmp's name, with another length: the sidecar is refused, the clip is not.
    await mkdir(dated(), { recursive: true });
    await writeFile(dated('DSC04512.xmp'), 'a longer file of another card');
    const ctx = dropCtx('delete');
    const [result] = await runExport({ sidecars: true }, [file], ctx);
    expect(result).toMatchObject({ status: 'done', location: dated('DSC04512.ARW') });
    expect(result?.sidecars).toEqual([jpg.relpath]);
    // Nothing is removed from the drop folder: the step decides the clip and both sidecars together.
    expect(await text(file.sourcePath!)).toBe('raw bytes');
    expect(await text(xmp.path)).toBe('<camera/>');
    expect(await text(jpg.path)).toBe('thumb');
    // Every destination file is a file of its own: none shares an inode with a name that stays.
    expect((await stat(file.sourcePath!)).ino).not.toBe((await stat(dated('DSC04512.ARW'))).ino);
    expect((await stat(jpg.path)).ino).not.toBe((await stat(dated('DSC04512.thm'))).ino);
    expect(await text(dated('DSC04512.xmp'))).toBe('a longer file of another card');
    expect(ctx.logs.filter((l) => l.startsWith('info: ') && l.includes('its sidecar ' + xmp.relpath) && l.includes(xmp.relpath + ' was not placed at the destination: it was not copied (see the warning above)') && l.includes('the clip stays in the drop folder'))).toHaveLength(1);
    expect((await readdir(dated())).filter((n) => n.endsWith('.part'))).toEqual([]);
  });

  describe('the clip is kept for the step because a card sidecar was not placed, and its links cannot all be turned into copies (D48, D56, R872)', () => {
    /** A clip with an `.xmp` that is refused (its destination name holds a longer file) and a `.thm` that is placed, on the fast path. */
    async function refusedXmpCard(): Promise<{ file: MediaFile; xmp: MediaFile; thm: MediaFile }> {
      const xmp = await dropFile(XMP, '<camera/>');
      const thm = await dropFile('DCIM/100MSDCF/DSC04512.thm', 'thumb');
      const file = await dropFile(ARW, 'raw bytes', { sidecars: [xmp.relpath, thm.relpath] });
      await mkdir(dated(), { recursive: true });
      await writeFile(dated('DSC04512.xmp'), 'a longer file of another card');
      return { file, xmp, thm };
    }

    it('leaves every drop name and the verified link as they are when the copy that would replace the link fails, and says so', async () => {
      devices(false);
      const { file, xmp, thm } = await refusedXmpCard();
      const src = file.sourcePath!;
      const rename = fs.promises.rename.bind(fs.promises);
      // The first rename to the clip's name is the link taking it; the detach copy replaces an existing name and is refused.
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (existsSync(String(to)) && String(from).includes('.part')) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        return rename(from, to);
      });
      const ctx = dropCtx('delete');
      const [result] = await runExport({ sidecars: true }, [file], ctx);
      expect(result).toMatchObject({ status: 'done', location: dated('DSC04512.ARW') });
      expect([await text(src), await text(xmp.path), await text(thm.path)]).toEqual(['raw bytes', '<camera/>', 'thumb']);
      // The links stand: whole, verified files that share their bytes with the names that stay.
      expect((await stat(src)).ino).toBe((await stat(dated('DSC04512.ARW'))).ino);
      expect(await text(dated('DSC04512.ARW'))).toBe('raw bytes');
      expect((await readdir(dated())).filter((n) => n.endsWith('.part'))).toEqual([]);
      const said = ctx.logs.filter((l) => l.startsWith('info: ') && l.includes('its sidecar ' + xmp.relpath));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain('still shares its file');
    });

    it('removes the clip’s destination name, fails the file and keeps every drop name when the clip was rewritten in the drop folder meanwhile (R872)', async () => {
      devices(false);
      const { file, xmp, thm } = await refusedXmpCard();
      const src = file.sourcePath!;
      const real = fs.promises.lstat.bind(fs.promises);
      let acted = false;
      vi.spyOn(fs.promises, 'lstat').mockImplementation((async (p: fs.PathLike, o?: unknown) => {
        // The first time the clip's drop name is examined after the link was made, a writer rewrites it in place.
        if (!acted && String(p) === src && existsSync(dated('DSC04512.ARW'))) {
          acted = true;
          await writeFile(src, 'RAW BYTES');
        }
        return real(p, o as never);
      }) as never);
      const ctx = dropCtx('delete');
      const [result] = await runExport({ sidecars: true }, [file], ctx);
      expect(result).toMatchObject({ status: 'failed', location: dated('DSC04512.ARW') });
      expect(result?.error).toMatch(/^DSC04512\.ARW changed in the drop folder/);
      expect([await text(src), await text(xmp.path), await text(thm.path)]).toEqual(['RAW BYTES', '<camera/>', 'thumb']);
      // No changed bytes stand as verified: the linked name is gone, so no later edit reaches it and a Retry lands a verified copy.
      expect(existsSync(dated('DSC04512.ARW'))).toBe(false);
      expect(result?.sidecars).toEqual([thm.relpath]);
      expect((await readdir(dated())).filter((n) => n.endsWith('.part'))).toEqual([]);
    });
  });

  it('copies with after_import keep on one device', async () => {
    devices(false);
    const file = await dropFile(ARW, 'raw bytes');
    const [result] = await runExport({}, [file], dropCtx('keep'));
    expect(result).toMatchObject({ status: 'done' });
    expect(await text(file.sourcePath!)).toBe('raw bytes');
    expect(await text(dated('DSC04512.ARW'))).toBe('raw bytes');
  });

  it('copies for a card that is no drop folder (the context has no source) even on one device', async () => {
    devices(false);
    const file = await dropFile(ARW, 'raw bytes');
    await runExport({}, [file]);
    expect(await text(file.sourcePath!)).toBe('raw bytes');
  });

  it('copies when another enabled exporter takes the file’s kind too (`only` leaves it out): a failing destination can still be retried', async () => {
    devices(false);
    const file = await dropFile(ARW, 'raw bytes');
    const [result] = await runExport({}, [file], dropCtx('move', {}, []));
    expect(result).toMatchObject({ status: 'done', location: dated('DSC04512.ARW') });
    expect(await text(file.sourcePath!)).toBe('raw bytes');
    expect(await text(dated('DSC04512.ARW'))).toBe('raw bytes');
  });

  describe('a row with derived files still to export is copied and keeps its source names (C1-02, C4-07, R749, R797)', () => {
    /** `derived`: the rows of the job that have derived files to export. */
    const withDerived = (policy: 'move' | 'delete', derived: number[]) =>
      context({ source: { kind: 'drop', after_import: policy, only: ['photo', 'video', 'audio'], derived: new Set(derived) } });

    it.each(['move', 'delete'] as const)('with after_import %s copies the original and leaves its drop-folder name, its sidecar’s too', async (policy) => {
      devices(false);
      const xmp = await dropFile(XMP, '<xmp/>');
      const file = await dropFile(ARW, 'raw bytes', { sidecars: [xmp.relpath] });
      const [result] = await runExport({ sidecars: true }, [file], withDerived(policy, [file.fileRowId]));
      expect(result).toMatchObject({ status: 'done', location: dated('DSC04512.ARW') });
      expect(await text(dated('DSC04512.ARW'))).toBe('raw bytes');
      expect(await text(dated('DSC04512.xmp'))).toBe('<xmp/>');
      // Both names are still in the drop folder: a derived file of the row that fails can be made again from the original.
      expect(await text(file.sourcePath!)).toBe('raw bytes');
      expect(await text(xmp.path)).toBe('<xmp/>');
      // Copied, not linked: the destination is a file of its own (R797).
      expect((await stat(file.sourcePath!)).ino).not.toBe((await stat(dated('DSC04512.ARW'))).ino);
      expect((await stat(xmp.path)).ino).not.toBe((await stat(dated('DSC04512.xmp'))).ino);
    });

    it('keeps the destination as it was when the drop file is rewritten in place afterwards (an FTP camera re-sending a reused name)', async () => {
      devices(false);
      const file = await dropFile(ARW, 'raw bytes');
      await runExport({}, [file], withDerived('delete', [file.fileRowId]));
      // A write that truncates the existing file, as a server's STOR does.
      await writeFile(file.sourcePath!, 'other bytes!');
      expect(await text(dated('DSC04512.ARW'))).toBe('raw bytes');
    });

    it('still removes the name of a row that has no derived files, whatever other rows have', async () => {
      devices(false);
      const file = await dropFile(ARW, 'raw bytes');
      const other = await dropFile('DCIM/100MSDCF/DSC04513.ARW', 'other bytes');
      const results = await runExport({}, [file, other], withDerived('delete', [other.fileRowId]));
      expect(results.map((r) => r.status)).toEqual(['done', 'done']);
      expect(existsSync(file.sourcePath!)).toBe(false);
      expect(await text(other.sourcePath!)).toBe('other bytes');
    });
  });

  describe('a link whose drop-folder name stays all the same is turned into a copy (R797)', () => {
    it('when the name cannot be removed: the destination gets a file of its own, with its time, and no .part is left', async () => {
      devices(false);
      const file = await dropFile(ARW, 'raw bytes');
      const src = file.path;
      const unlink = fs.promises.unlink.bind(fs.promises);
      vi.spyOn(fs.promises, 'unlink').mockImplementation(async (p) => {
        if (String(p) === src) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        return unlink(p);
      });
      const [result] = await runExport({}, [file], dropCtx('move'));
      expect(result).toMatchObject({ status: 'done', location: dated('DSC04512.ARW') });
      expect(await text(src)).toBe('raw bytes');
      expect(await text(dated('DSC04512.ARW'))).toBe('raw bytes');
      expect((await stat(src)).ino).not.toBe((await stat(dated('DSC04512.ARW'))).ino);
      expect(Math.round((await stat(dated('DSC04512.ARW'))).mtimeMs)).toBe(MTIME);
      expect(await readdir(dated())).toEqual(['DSC04512.ARW']);
    });

    /** Makes unlinking `name` fail with EACCES, after running `before` (a writer that rewrites a drop file in place meanwhile). */
    function refuseUnlink(name: string, before: () => Promise<void> = async () => undefined): void {
      const unlink = fs.promises.unlink.bind(fs.promises);
      vi.spyOn(fs.promises, 'unlink').mockImplementation(async (p) => {
        if (String(p) !== name) return unlink(p);
        await before();
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      });
    }

    it('fails the file when the drop file was rewritten in place while the link was turned into a copy: nothing is replaced and the name stays', async () => {
      devices(false);
      const file = await dropFile(ARW, 'raw bytes');
      const src = file.path;
      refuseUnlink(src, () => writeFile(src, 'RAW BYTES'));
      const ctx = dropCtx('move');
      const [result] = await runExport({}, [file], ctx);
      expect(result).toMatchObject({ status: 'failed', location: dated('DSC04512.ARW') });
      expect(result?.error).toMatch(/^DSC04512\.ARW changed in the drop folder while it was being exported/);
      expect(await text(src)).toBe('RAW BYTES');
      // The copy that did not match was discarded: no .part is left and the destination was not replaced.
      expect(await readdir(dated())).toEqual(['DSC04512.ARW']);
      expect((await stat(src)).ino).toBe((await stat(dated('DSC04512.ARW'))).ino);
      expect(ctx.logs.some((l) => l.startsWith('warn: ') && l.includes('changed in the drop folder'))).toBe(true);
    });

    it('checks a sidecar, which has no recorded checksum, by its size and time', async () => {
      devices(false);
      const xmp = await dropFile(XMP, '<xmp/>');
      const file = await dropFile(ARW, 'raw bytes', { sidecars: [xmp.relpath] });
      // The sidecar is rewritten in place, with another time and the same size, as the clip's name is refused.
      refuseUnlink(file.path, async () => {
        await writeFile(xmp.path, '<XMP/>');
        await utimes(xmp.path, (MTIME + 60_000) / 1000, (MTIME + 60_000) / 1000);
      });
      const [result] = await runExport({ sidecars: true }, [file], dropCtx('move'));
      expect(result).toMatchObject({ status: 'failed' });
      expect(result?.error).toMatch(/^DSC04512\.xmp changed in the drop folder/);
      expect(await text(xmp.path)).toBe('<XMP/>');
    });

    it('keeps the sidecar names when the clip’s name cannot be removed, and gives the destinations files of their own', async () => {
      devices(false);
      const xmp = await dropFile(XMP, '<xmp/>');
      const file = await dropFile(ARW, 'raw bytes', { sidecars: [xmp.relpath] });
      const clip = file.path;
      refuseUnlink(clip);
      const [result] = await runExport({ sidecars: true }, [file], dropCtx('move'));
      expect(result).toMatchObject({ status: 'done', location: dated('DSC04512.ARW') });
      // The clip stays, so does its sidecar: a clip kept for the step never loses a sidecar name.
      expect(await text(clip)).toBe('raw bytes');
      expect(await text(xmp.path)).toBe('<xmp/>');
      expect((await stat(clip)).ino).not.toBe((await stat(dated('DSC04512.ARW'))).ino);
      expect((await stat(xmp.path)).ino).not.toBe((await stat(dated('DSC04512.xmp'))).ino);
      expect((await readdir(dated())).toSorted((a, b) => a.localeCompare(b))).toEqual(['DSC04512.ARW', 'DSC04512.xmp']);
    });

    it('when a lost essential sidecar fails the clip: the clip it keeps for a Retry is not shared with the drop folder', async () => {
      devices(false);
      const clip = await dropFile('CONTENTS/VIDEO/0001AB.MXF', 'video', { kind: 'video', sidecars: ['CONTENTS/AUDIO/0001AB00.MXF'] });
      const [result] = await runExport({}, [clip], dropCtx('move'));
      expect(result).toMatchObject({ status: 'failed' });
      expect(await text(clip.sourcePath!)).toBe('video');
      expect(await text(dated('0001AB.MXF'))).toBe('video');
      expect((await stat(clip.sourcePath!)).ino).not.toBe((await stat(dated('0001AB.MXF'))).ino);
    });

  });

  describe('a name is removed only while it is still the file that was linked, and a change fails the file (R799)', () => {
    /**
     * Runs `act` once, the first time `name` is examined after the file was linked into place (the destination exists): a writer that
     * changes the drop folder between the link and the removal of its name, as an FTP server re-receiving a reused name does.
     */
    function afterLink(name: string, dest: string, act: () => Promise<void>): void {
      const real = fs.promises.lstat.bind(fs.promises);
      let acted = false;
      vi.spyOn(fs.promises, 'lstat').mockImplementation((async (p: fs.PathLike, o?: unknown) => {
        if (!acted && String(p) === name && existsSync(dest)) {
          acted = true;
          await act();
        }
        return real(p, o as never);
      }) as never);
    }

    it('keeps the name and fails the file when the drop file was rewritten in place between the link and the removal (same inode, other bytes)', async () => {
      devices(false);
      const file = await dropFile(ARW, 'raw bytes');
      const src = file.path;
      afterLink(src, dated('DSC04512.ARW'), () => writeFile(src, 'RAW BYTES'));
      const ctx = dropCtx('move');
      const [result] = await runExport({}, [file], ctx);
      expect(result).toMatchObject({ status: 'failed', location: dated('DSC04512.ARW') });
      expect(result?.error).toMatch(/^DSC04512\.ARW changed in the drop folder while it was being exported/);
      // The name stays, with what was written; the file is failed, so the step never takes it.
      expect(await text(src)).toBe('RAW BYTES');
      expect(ctx.logs.some((l) => l.startsWith('warn: ') && l.includes('changed in the drop folder'))).toBe(true);
      // The name the job linked is its own and goes: no later edit of the drop file may reach a destination, and a Retry lands a verified copy (R872).
      expect(existsSync(dated('DSC04512.ARW'))).toBe(false);
      expect(await readdir(dated())).toEqual([]);
    });

    it('keeps the name and fails the file when only the time changed (the same inode touched)', async () => {
      devices(false);
      const file = await dropFile(ARW, 'raw bytes');
      const src = file.path;
      afterLink(src, dated('DSC04512.ARW'), () => utimes(src, (MTIME + 60_000) / 1000, (MTIME + 60_000) / 1000));
      const [result] = await runExport({}, [file], dropCtx('delete'));
      expect(result).toMatchObject({ status: 'failed' });
      expect(result?.error).toMatch(/changed in the drop folder/);
      expect(existsSync(src)).toBe(true);
      expect(existsSync(dated('DSC04512.ARW'))).toBe(false);
    });

    it('still removes the name of an unchanged file', async () => {
      devices(false);
      const file = await dropFile(ARW, 'raw bytes');
      const [result] = await runExport({}, [file], dropCtx('move'));
      expect(result).toMatchObject({ status: 'done' });
      expect(existsSync(file.sourcePath!)).toBe(false);
    });

    it('fails the file when the SIDECAR was rewritten after its clip’s name was removed: the clip’s destination is its own file, the sidecar stays (the clip name is gone)', async () => {
      devices(false);
      const xmp = await dropFile(XMP, '<xmp/>');
      const file = await dropFile(ARW, 'raw bytes', { sidecars: [xmp.relpath] });
      afterLink(xmp.path, dated('DSC04512.xmp'), () => writeFile(xmp.path, '<XMP/>'));
      const ctx = dropCtx('move');
      const [result] = await runExport({ sidecars: true }, [file], ctx);
      expect(result).toMatchObject({ status: 'failed', location: dated('DSC04512.ARW') });
      expect(result?.error).toMatch(/^DSC04512\.xmp changed in the drop folder while it was being exported/);
      // The clip's name went first (R798); its bytes are at the destination, in a file that nothing shares.
      expect(existsSync(file.sourcePath!)).toBe(false);
      expect(await text(dated('DSC04512.ARW'))).toBe('raw bytes');
      expect(await text(xmp.path)).toBe('<XMP/>');
      // The rewritten sidecar is not reported placed: what is at its destination is not the file the job read.
      expect(result?.sidecars ?? []).toEqual([]);
    });

    it('fails the file when the sidecar’s name cannot be removed and was rewritten while its link was turned into a copy, though the clip’s name is already gone (R797, R799)', async () => {
      devices(false);
      const xmp = await dropFile(XMP, '<xmp/>');
      const file = await dropFile(ARW, 'raw bytes', { sidecars: [xmp.relpath] });
      const unlink = fs.promises.unlink.bind(fs.promises);
      vi.spyOn(fs.promises, 'unlink').mockImplementation(async (p) => {
        if (String(p) !== xmp.path) return unlink(p);
        await writeFile(xmp.path, '<XMP/>');
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      });
      const [result] = await runExport({ sidecars: true }, [file], dropCtx('move'));
      expect(result).toMatchObject({ status: 'failed', location: dated('DSC04512.ARW') });
      expect(result?.error).toMatch(/^DSC04512.xmp changed in the drop folder/);
      // The clip's name went first (R798) and its destination holds its own bytes; the sidecar's name stays, rewritten.
      expect(existsSync(file.sourcePath!)).toBe(false);
      expect(await text(dated('DSC04512.ARW'))).toBe('raw bytes');
      expect(await text(xmp.path)).toBe('<XMP/>');
      expect((await readdir(dated())).toSorted((a, b) => a.localeCompare(b))).toEqual(['DSC04512.ARW', 'DSC04512.xmp']);
    });

    it('keeps the sidecar names, and gives their destinations files of their own, when another file holds the clip’s name by then', async () => {
      devices(false);
      const xmp = await dropFile(XMP, '<xmp/>');
      const file = await dropFile(ARW, 'raw bytes', { sidecars: [xmp.relpath] });
      const clip = file.path;
      afterLink(clip, dated('DSC04512.ARW'), async () => {
        await rm(clip);
        await writeFile(clip, 'a newer file under the same name');
      });
      const ctx = dropCtx('move');
      const [result] = await runExport({ sidecars: true }, [file], ctx);
      // The clip's own bytes are at the destination: done. Its name is another file's now and is left alone, and so are the sidecar names.
      expect(result).toMatchObject({ status: 'done', location: dated('DSC04512.ARW') });
      expect(await text(clip)).toBe('a newer file under the same name');
      expect(await text(xmp.path)).toBe('<xmp/>');
      expect(await text(dated('DSC04512.ARW'))).toBe('raw bytes');
      expect((await stat(xmp.path)).ino).not.toBe((await stat(dated('DSC04512.xmp'))).ino);
      expect(ctx.logs.some((l) => l.startsWith('info: ') && l.includes('not the file that was linked'))).toBe(true);
    });
  });

  describe('a mismatch found while the file fails for another reason is logged and never turns the failure into a "changed" one (R797, R799)', () => {
    /** Rewrites the file the first time its destination is opened for the detach copy: the drop name and the destination are one inode. */
    function rewriteAtDetach(dest: string, bytes: string): void {
      const create = fs.createReadStream;
      let done = false;
      vi.spyOn(fs, 'createReadStream').mockImplementation(((p: fs.PathLike, o?: unknown) => {
        if (!done && String(p) === dest) {
          done = true;
          fs.writeFileSync(dest, bytes);
        }
        return create(p, o as never);
      }) as never);
    }

    it('lost essential sidecar: the clip fails with the missing file’s message, its name stays, and nothing is replaced', async () => {
      devices(false);
      const clip = await dropFile('CONTENTS/VIDEO/0001AB.MXF', 'video', { kind: 'video', sidecars: ['CONTENTS/AUDIO/0001AB00.MXF'] });
      rewriteAtDetach(dated('0001AB.MXF'), 'VIDEO');
      const ctx = dropCtx('move');
      const [result] = await runExport({}, [clip], ctx);
      expect(result).toMatchObject({ status: 'failed', location: dated('0001AB.MXF') });
      expect(result?.error).toMatch(/^Sidecar CONTENTS\/AUDIO\/0001AB00\.MXF not copied/);
      expect(result?.error).not.toMatch(/changed in the drop folder/);
      expect(ctx.logs.some((l) => l.startsWith('warn: ') && l.includes('changed in the drop folder'))).toBe(true);
      // The copy that did not match was discarded; the name stays in the drop folder, the same file as the destination.
      expect(await text(clip.sourcePath!)).toBe('VIDEO');
      expect(await readdir(dated())).toEqual(['0001AB.MXF']);
    });

    it('an export that throws after the link: the error stays the thrown one', async () => {
      devices(false);
      // A derived sidecar with no path throws inside the copy, after the clip was linked into place.
      const file = await dropFile(ARW, 'raw bytes', { derivedSidecars: [undefined as unknown as string] });
      rewriteAtDetach(dated('DSC04512.ARW'), 'RAW BYTES');
      const ctx = dropCtx('move');
      const [result] = await runExport({}, [file], ctx);
      expect(result?.status).toBe('failed');
      expect(result?.error).not.toMatch(/changed in the drop folder/);
      expect(ctx.logs.some((l) => l.startsWith('warn: ') && l.includes('changed in the drop folder'))).toBe(true);
      expect(await text(file.sourcePath!)).toBe('RAW BYTES');
      expect(await readdir(dated())).toEqual(['DSC04512.ARW']);
    });
  });

  describe('a Retry that finds its destination still linked to the drop file turns it into a copy first (R797, R799)', () => {
    /** The first run's leftover: the destination is a hard link to the drop name (its detach failed, say), and the drop name stayed. */
    async function linkedFromFirstRun(content: string, extra: Partial<MediaFile> = {}): Promise<MediaFile> {
      const file = await dropFile(ARW, content, extra);
      await mkdir(dated(), { recursive: true });
      await fs.promises.link(file.path, dated('DSC04512.ARW'));
      // A Retry carries the checksum the first run recorded.
      file.checksum = (await hashFile(file.path)).xxh128;
      return file;
    }

    it('gives the destination a file of its own, with its time and no .part, before anything else', async () => {
      devices(false);
      const file = await linkedFromFirstRun('raw bytes');
      const src = file.path;
      expect((await stat(src)).ino).toBe((await stat(dated('DSC04512.ARW'))).ino);
      const [result] = await runExport({}, [file], dropCtx('move'));
      expect(result).toMatchObject({ status: 'skipped', location: dated('DSC04512.ARW'), verified: true });
      expect((await stat(src)).ino).not.toBe((await stat(dated('DSC04512.ARW'))).ino);
      expect(await text(dated('DSC04512.ARW'))).toBe('raw bytes');
      expect(await text(src)).toBe('raw bytes');
      expect(Math.round((await stat(dated('DSC04512.ARW'))).mtimeMs)).toBe(MTIME);
      expect(await readdir(dated())).toEqual(['DSC04512.ARW']);
    });

    it('does the same when the destination was found by size alone (verify off)', async () => {
      devices(false);
      const file = await linkedFromFirstRun('raw bytes');
      const [result] = await runExport({ verify: 'off' }, [file], dropCtx('delete'));
      expect(result).toMatchObject({ status: 'skipped' });
      expect((await stat(file.path)).ino).not.toBe((await stat(dated('DSC04512.ARW'))).ino);
    });

    it('fails the file, and replaces nothing, when the drop file changed while the link was turned into a copy', async () => {
      devices(false);
      const file = await linkedFromFirstRun('raw bytes');
      const src = file.path;
      const dest = dated('DSC04512.ARW');
      const create = fs.createReadStream;
      let done = false;
      vi.spyOn(fs, 'createReadStream').mockImplementation(((p: fs.PathLike, o?: unknown) => {
        // The detach copy reads the destination: the drop name and it are one inode, rewritten in place just then.
        if (!done && String(p) === dest) {
          done = true;
          fs.writeFileSync(dest, 'RAW BYTES');
        }
        return create(p, o as never);
      }) as never);
      const [result] = await runExport({ verify: 'off' }, [file], dropCtx('move'));
      expect(result).toMatchObject({ status: 'failed', location: dest });
      expect(result?.error).toMatch(/^DSC04512\.ARW changed in the drop folder/);
      expect(await text(src)).toBe('RAW BYTES');
      expect(await readdir(dated())).toEqual(['DSC04512.ARW']);
    });

    it('leaves a destination that is a file of its own alone', async () => {
      devices(false);
      const file = await dropFile(ARW, 'raw bytes');
      await mkdir(dated(), { recursive: true });
      await fs.promises.copyFile(file.path, dated('DSC04512.ARW'));
      const before = (await stat(dated('DSC04512.ARW'))).ino;
      file.checksum = (await hashFile(file.path)).xxh128;
      const [result] = await runExport({}, [file], dropCtx('move'));
      expect(result).toMatchObject({ status: 'skipped' });
      expect((await stat(dated('DSC04512.ARW'))).ino).toBe(before);
      expect(await readdir(dated())).toEqual(['DSC04512.ARW']);
    });

    it('never touches the file of a card that is no drop folder', async () => {
      devices(false);
      const file = await linkedFromFirstRun('raw bytes');
      const [result] = await runExport({}, [file], context());
      expect(result).toMatchObject({ status: 'skipped' });
      expect((await stat(file.path)).ino).toBe((await stat(dated('DSC04512.ARW'))).ino);
    });

    it('does not copy a file over itself when a second instance on the same root finds the first one’s copy', async () => {
      devices(false);
      const file = await dropFile(ARW, 'raw bytes');
      const ctx = dropCtx('keep');
      await runExport({}, [file], ctx);
      const before = (await stat(dated('DSC04512.ARW'))).ino;
      // `file.path` is the first instance's copy now, which is the second one's destination as well.
      const [again] = await runExport({}, [file], ctx);
      expect(again).toMatchObject({ status: 'skipped' });
      expect((await stat(dated('DSC04512.ARW'))).ino).toBe(before);
      expect(await readdir(dated())).toEqual(['DSC04512.ARW']);
    });
  });

  it('copies a photo when the instance is the sole destination of videos only', async () => {
    devices(false);
    const file = await dropFile(ARW, 'raw bytes');
    await runExport({}, [file], dropCtx('move', {}, ['video']));
    expect(await text(file.sourcePath!)).toBe('raw bytes');
  });

  it('copies when the context does not say which kinds the instance alone takes', async () => {
    devices(false);
    const file = await dropFile(ARW, 'raw bytes');
    await runExport({}, [file], context({ source: { kind: 'drop', after_import: 'move' } }));
    expect(await text(file.sourcePath!)).toBe('raw bytes');
  });

  it('under overwrite, a read-back that fails leaves the old destination file and the source where they were (R706)', async () => {
    devices(false);
    await mkdir(dated(), { recursive: true });
    await writeFile(dated('DSC04512.ARW'), 'old destination');
    const file = await dropFile(ARW, 'raw bytes');
    // Both read-backs of the file differ: the file is put back each time and the file fails; the old destination is never touched.
    vi.mocked(hashFile).mockResolvedValue({ xxh128: '0'.repeat(32) });
    const [result] = await runExport({ verify: 'reread', collision: 'overwrite' }, [file], dropCtx('move'));
    expect(result).toMatchObject({ status: 'failed' });
    expect(await text(dated('DSC04512.ARW'))).toBe('old destination');
    expect(await text(file.sourcePath!)).toBe('raw bytes');
    expect(await readdir(dated())).toEqual(['DSC04512.ARW']);
  });

  it.each(['EXDEV', 'EACCES', 'EPERM', 'EROFS', 'ENOTSUP'])('copies when linking the source says %s: the file lands, the source stays, no byte counted twice', async (code) => {
    devices(false);
    // Only the first link (the source to the .part) is refused: the copy that follows places its own .part normally.
    vi.spyOn(fs.promises, 'link').mockRejectedValueOnce(Object.assign(new Error(code), { code }));
    const file = await dropFile(ARW, 'raw bytes');
    const ctx = dropCtx('move');
    const [result] = await runExport({}, [file], ctx);
    expect(result).toMatchObject({ status: 'done', location: dated('DSC04512.ARW'), verified: true });
    expect(await text(dated('DSC04512.ARW'))).toBe('raw bytes');
    expect(await text(file.sourcePath!)).toBe('raw bytes');
    expect(await readdir(dated())).toEqual(['DSC04512.ARW']);
    expect(ctx.progressCalls.reduce((sum, [n]) => sum + n, 0)).toBe(file.size);
  });

  it('copies a source that is no longer the file the job read (another mtime): the copy hashes what is there', async () => {
    devices(false);
    const file = await dropFile(ARW, 'raw bytes');
    await utimes(file.path, (MTIME + 60_000) / 1000, (MTIME + 60_000) / 1000);
    const [result] = await runExport({}, [file], dropCtx('move'));
    expect(result).toMatchObject({ status: 'done', location: dated('DSC04512.ARW') });
    expect(await text(file.sourcePath!)).toBe('raw bytes');
    expect(await readdir(dated())).toEqual(['DSC04512.ARW']);
  });

  it('keeps the file done and its source in place when the source name cannot be removed, saying so in the log', async () => {
    devices(false);
    const file = await dropFile(ARW, 'raw bytes');
    const src = file.path;
    const unlink = fs.promises.unlink.bind(fs.promises);
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (p) => {
      if (String(p) === src) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return unlink(p);
    });
    const ctx = dropCtx('move');
    const [result] = await runExport({}, [file], ctx);
    expect(result).toMatchObject({ status: 'done', location: dated('DSC04512.ARW'), verified: true });
    expect(await text(src)).toBe('raw bytes');
    expect(await text(dated('DSC04512.ARW'))).toBe('raw bytes');
    expect(ctx.logs.some((l) => l.startsWith('info: ') && l.includes('EACCES') && l.includes('after-import step'))).toBe(true);
  });

  describe('inode and device numbers above 2^53 are compared exactly (deferred 249, R730)', () => {
    // Two numbers that a double cannot tell apart: 2^60 + 1 and 2^60 + 2.
    const BIG = 2n ** 60n;
    const [A, B] = [BIG + 1n, BIG + 2n];

    /** `lstat`/`stat` of these paths report these numbers: exact for a caller asking for bigints, rounded to a double as the plain call does. */
    function reportNumbers(method: 'lstat' | 'stat', byPath: Readonly<Record<string, { ino?: bigint; dev?: bigint }>>, rest: { dev: (p: string) => bigint }): void {
      const real = fs.promises[method].bind(fs.promises);
      vi.spyOn(fs.promises, method).mockImplementation((async (p: fs.PathLike, o?: { bigint?: boolean }) => {
        const st = await real(p, o as never);
        const numbers = { dev: rest.dev(String(p)), ...byPath[String(p)] };
        const shown = Object.fromEntries(Object.entries(numbers).map(([key, n]) => [key, o?.bigint === true ? n : Number(n)]));
        return Object.assign(st, shown);
      }) as never);
    }

    it.each([
      ['inode', { ino: A, dev: A }, { ino: B, dev: A }],
      ['device', { ino: A, dev: A }, { ino: A, dev: B }],
    ])('keeps the drop-folder name when only the %s number of the linked file differs below a double’s precision', async (_what, held, linked) => {
      devices(false);
      const file = await dropFile(ARW, 'raw bytes');
      const src = file.path;
      const dest = dated('DSC04512.ARW');
      reportNumbers('lstat', { [src]: held, [dest]: linked }, { dev: () => 2n });
      const ctx = dropCtx('move');
      const [result] = await runExport({}, [file], ctx);
      expect(result).toMatchObject({ status: 'done', location: dest });
      expect(await text(src)).toBe('raw bytes');
      expect(ctx.logs.some((l) => l.startsWith('info: ') && l.includes('not the file that was linked'))).toBe(true);
    });

    it('removes the drop-folder name when both numbers match exactly, above 2^53 too', async () => {
      devices(false);
      const file = await dropFile(ARW, 'raw bytes');
      const src = file.path;
      const dest = dated('DSC04512.ARW');
      reportNumbers('lstat', { [src]: { ino: A, dev: A }, [dest]: { ino: A, dev: A } }, { dev: () => 2n });
      const [result] = await runExport({}, [file], dropCtx('move'));
      expect(result).toMatchObject({ status: 'done', location: dest });
      expect(existsSync(src)).toBe(false);
    });

    describe('on a file system that reports no inode (ino 0), the size and rounded mtime the job read decide', () => {
      /** `lstat` reports no inode for the drop-folder name and its destination, and the name’s mtime `shiftMs` later than the file’s. */
      function noInodes(src: string, dest: string, shiftMs: number): void {
        const real = fs.promises.lstat.bind(fs.promises);
        vi.spyOn(fs.promises, 'lstat').mockImplementation((async (p: fs.PathLike, o?: { bigint?: boolean }) => {
          const st = await real(p, o as never);
          if (String(p) !== src && String(p) !== dest) return st;
          const exact = o?.bigint === true;
          const shifted = String(p) === src && !exact ? { mtimeMs: st.mtimeMs + shiftMs } : {};
          return Object.assign(st, { ino: exact ? 0n : 0 }, shifted);
        }) as never);
      }

      it('removes the name when it has the size and mtime the job read', async () => {
        devices(false);
        const file = await dropFile(ARW, 'raw bytes');
        const src = file.path;
        const dest = dated('DSC04512.ARW');
        noInodes(src, dest, 0);
        const [result] = await runExport({}, [file], dropCtx('move'));
        expect(result).toMatchObject({ status: 'done', location: dest });
        expect(existsSync(src)).toBe(false);
      });

      it('keeps the name AND fails the file when its mtime moved: with no inode nothing says it is not the rewritten file (R873)', async () => {
        devices(false);
        const file = await dropFile(ARW, 'raw bytes');
        const src = file.path;
        const dest = dated('DSC04512.ARW');
        noInodes(src, dest, 60_000);
        const [result] = await runExport({}, [file], dropCtx('move'));
        expect(result).toMatchObject({ status: 'failed', location: dest });
        expect(result?.error).toMatch(/^DSC04512.ARW changed in the drop folder while it was being exported/);
        expect(existsSync(src)).toBe(true);
      });
    });

    it('copies when the card folder and the destination folder differ only below a double’s precision in their device numbers', async () => {
      const file = await dropFile(ARW, 'raw bytes');
      reportNumbers('stat', {}, { dev: (p) => (p.startsWith(root) ? B : A) });
      const [result] = await runExport({}, [file], dropCtx('move'));
      expect(result).toMatchObject({ status: 'done', location: dated('DSC04512.ARW') });
      expect(await text(file.sourcePath!)).toBe('raw bytes');
      expect(await text(dated('DSC04512.ARW'))).toBe('raw bytes');
    });

    it('links when the device numbers match exactly, above 2^53 too', async () => {
      const file = await dropFile(ARW, 'raw bytes');
      reportNumbers('stat', {}, { dev: () => A });
      const [result] = await runExport({}, [file], dropCtx('move'));
      expect(result).toMatchObject({ status: 'done', location: dated('DSC04512.ARW') });
      expect(existsSync(file.sourcePath!)).toBe(false);
    });
  });

  it('keeps a drop-folder name that a newer file took meanwhile: only the name still holding the linked file is removed (R707)', async () => {
    devices(false);
    const file = await dropFile(ARW, 'raw bytes');
    const src = file.path;
    // A sync tool renames a newer version over the same relpath while the linked file is read back.
    const { hashFile: reread } = await vi.importActual<typeof import('../hash.ts')>('../hash.ts');
    vi.mocked(hashFile).mockImplementationOnce(async (p, o) => {
      await rm(src);
      await writeFile(src, 'a newer version, never imported');
      return reread(p, o);
    });
    const ctx = dropCtx('move');
    const [result] = await runExport({ verify: 'reread' }, [file], ctx);
    expect(result).toMatchObject({ status: 'done', location: dated('DSC04512.ARW'), verified: true });
    expect(await text(src)).toBe('a newer version, never imported');
    expect(await text(dated('DSC04512.ARW'))).toBe('raw bytes');
    expect(ctx.logs.some((l) => l.startsWith('info: ') && l.includes('after-import step'))).toBe(true);
  });

  it('removes the clip’s name first and its sidecars’ after it, one at a time', async () => {
    devices(false);
    const xmp = await dropFile(XMP, '<xmp/>');
    const file = await dropFile(ARW, 'raw', { sidecars: [xmp.relpath] });
    const removed: string[] = [];
    const unlink = fs.promises.unlink.bind(fs.promises);
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (p) => {
      if (String(p).startsWith(card)) removed.push(path.basename(String(p)));
      return unlink(p);
    });
    await runExport({ sidecars: true }, [file], dropCtx('move'));
    expect(removed).toEqual(['DSC04512.ARW', 'DSC04512.xmp']);
  });

  it('removes the source name only once the whole export of the file has succeeded: a lost essential sidecar fails the clip and keeps it', async () => {
    devices(false);
    // The clip's audio channel is listed but is not on the card.
    const clip = await dropFile('CONTENTS/VIDEO/0001AB.MXF', 'video', { kind: 'video', sidecars: ['CONTENTS/AUDIO/0001AB00.MXF'] });
    const [result] = await runExport({}, [clip], dropCtx('move'));
    expect(result).toMatchObject({ status: 'failed' });
    expect(result!.error).toMatch(/^Sidecar CONTENTS\/AUDIO\/0001AB00\.MXF not copied/);
    expect(await text(clip.sourcePath!)).toBe('video');
    expect(await text(dated('0001AB.MXF'))).toBe('video');
  });

  it('links only for the first instance that makes a local copy: a second instance copies from the first copy', async () => {
    devices(false);
    const file = await dropFile(ARW, 'raw bytes');
    const src = file.path;
    const second = path.join(dir, 'second');
    const ctx = dropCtx('move');
    const [first] = await runExport({}, [file], ctx);
    expect(existsSync(src)).toBe(false);
    const [again] = await runExport({ root: second }, [file], ctx);
    expect(first).toMatchObject({ status: 'done', location: dated('DSC04512.ARW') });
    expect(again).toMatchObject({ status: 'done', location: path.join(second, '2026', '2026-10-23', 'DSC04512.ARW') });
    // The first instance's copy is still there: the second one copied it.
    expect(await text(dated('DSC04512.ARW'))).toBe('raw bytes');
    expect(await text(again!.location!)).toBe('raw bytes');
  });

  it('does not link a file an earlier instance already copied (its path is no longer the source)', async () => {
    devices(false);
    const file = await dropFile(ARW, 'raw bytes');
    const copy = path.join(dir, 'earlier', 'DSC04512.ARW');
    await mkdir(path.dirname(copy), { recursive: true });
    await writeFile(copy, 'raw bytes');
    file.path = copy;
    await runExport({}, [file], dropCtx('move'));
    expect(await text(copy)).toBe('raw bytes');
    expect(await text(file.sourcePath!)).toBe('raw bytes');
  });

  it('gives a name that is taken the next free _n, as a copy does', async () => {
    devices(false);
    await mkdir(dated(), { recursive: true });
    await writeFile(dated('DSC04512.ARW'), 'someone else');
    const file = await dropFile(ARW, 'raw bytes');
    const [result] = await runExport({}, [file], dropCtx('move'));
    expect(result).toMatchObject({ status: 'done', location: dated('DSC04512_1.ARW') });
    expect(await text(dated('DSC04512.ARW'))).toBe('someone else');
    expect(await text(dated('DSC04512_1.ARW'))).toBe('raw bytes');
  });

  it('re-reads the linked file under verify reread, and tries again when the first read-back differs: the source is never touched meanwhile', async () => {
    devices(false);
    const file = await dropFile(ARW, 'raw bytes');
    // The first read-back of the file beside its destination hashes differently: its .part is removed, the second try links again.
    vi.mocked(hashFile).mockResolvedValueOnce({ xxh128: '0'.repeat(32) });
    const ctx = dropCtx('move');
    const [result] = await runExport({ verify: 'reread' }, [file], ctx);
    const dest = dated('DSC04512.ARW');
    expect(result).toMatchObject({ status: 'done', location: dest, verified: true });
    // The read-back is of the hidden .part beside the destination, before the file takes its name.
    expect(vi.mocked(hashFile)).toHaveBeenCalledWith(expect.stringMatching(/DSC04512\.ARW\.[0-9a-f]{12}\.part$/));
    expect(ctx.logs.some((l) => l.startsWith('warn: Checksum mismatch copying'))).toBe(true);
    expect(await text(dest)).toBe('raw bytes');
    expect(existsSync(file.sourcePath!)).toBe(false);
  });

  it('leaves a source it cannot read where it is and fails the file with a read error', async () => {
    devices(false);
    const file = await dropFile(ARW, 'raw bytes');
    const gone = { ...file, path: path.join(card, 'missing.ARW'), sourcePath: path.join(card, 'missing.ARW') };
    const [result] = await runExport({}, [gone], dropCtx('move'));
    expect(result).toMatchObject({ status: 'failed' });
    expect(result!.error).toMatch(/^read error: /);
  });

  describe('sidecars follow their clip decision', () => {
    const withXmp = async () => {
      const xmp = await dropFile(XMP, '<xmp/>');
      return { xmp, file: await dropFile(ARW, 'raw', { sidecars: [xmp.relpath] }) };
    };

    it('links the sidecar with the clip and removes its name with the clip’s', async () => {
      devices(false);
      const { xmp, file } = await withXmp();
      await runExport({ sidecars: true }, [file], dropCtx('move'));
      expect(await text(dated('DSC04512.xmp'))).toBe('<xmp/>');
      expect(existsSync(xmp.path)).toBe(false);
      expect(existsSync(file.sourcePath!)).toBe(false);
      expect(Math.round((await stat(dated('DSC04512.xmp'))).mtimeMs)).toBe(MTIME);
    });

    it('copies the sidecar with the clip when the clip is copied', async () => {
      devices(true);
      const { xmp, file } = await withXmp();
      await runExport({ sidecars: true }, [file], dropCtx('move'));
      expect(await text(dated('DSC04512.xmp'))).toBe('<xmp/>');
      expect(await text(xmp.path)).toBe('<xmp/>');
    });
  });
});
