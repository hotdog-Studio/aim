import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { wallClockToIso } from '@aim/core/layout';
import { formatBytes } from '@aim/core/notifications';
import type { WallClock } from '@aim/core/layout';
import { READ_ERROR_PREFIX } from '@aim/core/plugins';
import type { FileResult, MediaFile } from '@aim/core/plugins';
import { ECONNREFUSED_STDERR, PROGRESS_STDERR, SERVER_INFO_STDOUT } from '../../test/fixtures/immich-cli.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { builtinRegistry } from '../plugins/load.ts';
import { setRunner, SysError } from '../sys.ts';
import { setToolResolver } from '../tools.ts';
import type { RunOptions, RunResult } from '../sys.ts';
import { WORK_RESERVE_BYTES } from '../fsutil.ts';
import { cliArgs, immichCliExporter, setCommandExists, setFreeBytes } from './immich-cli.ts';
import { ImmichConfigSchema, instantOf, needsJobStartMtime } from './immich.ts';
import type { ImmichConfig } from './immich.ts';

const BASE = 'http://immich.test';
const KEY = 'test-key';
const TAKEN = { year: 2026, month: 10, day: 23, hour: 14, minute: 30, second: 12 };
/** A usable mtime (1990 or later), so a file uploads in place. */
const MTIME = Date.UTC(2026, 9, 23, 14, 30, 12);
const OK: RunResult = { stdout: '', stderr: '', code: 0 };
/** The only defined `IMMICH_*` values a call may carry (`toEqual` ignores the undefined, unset ones). */
const CLI_ENV = { IMMICH_INSTANCE_URL: `${BASE}/api`, IMMICH_API_KEY: KEY };

interface CliAsset {
  id: string;
  filepath: string;
}

const s = (n: number): string => (n === 1 ? '' : 's');
const entries = (list: Array<[string, string]>): string[] => list.map(([p, error]) => `- ${p} - ${error}`);

/**
 * `immich upload -j --no-progress` stdout laid out as 3.3.5 prints it (`checkForDuplicates`,
 * `uploadFiles`, then `uploadBatch`'s result indented by 4). `failed` are uploads it could not
 * make, `unverified` files it could not hash; each is a `- <path> - <error>` entry.
 */
function uploadStdout(
  newAssets: CliAsset[],
  duplicates: CliAsset[] = [],
  failed: Array<[string, string]> = [],
  unverified: Array<[string, string]> = [],
): string {
  const newFiles = [...newAssets.map((a) => a.filepath), ...failed.map(([p]) => p)].sort((a, b) => a.localeCompare(b));
  const lines = [
    'Crawling for assets...',
    `Received ${newFiles.length + duplicates.length + unverified.length} files (16 B), hashing...`,
    `Found ${newFiles.length} new files and ${duplicates.length} duplicate${s(duplicates.length)}`,
  ];
  if (unverified.length > 0) lines.push(`Failed to verify ${unverified.length} file${s(unverified.length)}:`, ...entries(unverified));
  if (newFiles.length === 0) {
    lines.push('All assets were already uploaded, nothing to do.');
  } else {
    lines.push(`Uploading ${newFiles.length} asset${s(newFiles.length)} (16 B)`, `Successfully uploaded ${newAssets.length} new asset${s(newAssets.length)} (16 B)`);
    if (failed.length > 0) lines.push(`Failed to upload ${failed.length} asset${s(failed.length)}:`, ...entries(failed));
  }
  return [...lines, JSON.stringify({ newFiles, duplicates, newAssets }, undefined, 4), ''].join('\n');
}

const idOf = (p: string): string => `asset-${p.slice(p.lastIndexOf('/') + 1)}`;
/** As the CLI names a path: resolved, like its crawl does. */
const asCli = (p: string): string => path.resolve(p);
/** The paths an `immich upload` argv names, after its options (none of which is an absolute path). */
const pathsOf = (args: string[]): string[] => args.filter((a) => path.isAbsolute(a));

interface Call {
  cmd: string;
  args: string[];
  opts: RunOptions | undefined;
}

/** By default every upload lands as a new asset and `server-info` prints nothing. */
const uploadsAll = (call: Call): Promise<RunResult> =>
  Promise.resolve(
    call.args[0] === 'upload'
      ? { ...OK, stdout: uploadStdout(pathsOf(call.args).map((p) => ({ id: idOf(p), filepath: asCli(p) }))), stderr: PROGRESS_STDERR }
      : OK,
  );

/** The server's ping, which the exporter asks once per job and per Test before the CLI gets the key (R756): one entry per request, key header included. */
const server = setupServer();
let pings: string[];
const answerPing = (response: () => Response): void => {
  server.use(
    http.get(`${BASE}/api/server/ping`, ({ request }) => {
      pings.push(`${request.method} ${request.url} key=${request.headers.get('x-api-key') ?? ''}`);
      return response();
    }),
  );
};
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterAll(() => server.close());
beforeEach(() => {
  pings = [];
  server.resetHandlers();
  answerPing(() => HttpResponse.json({ res: 'pong' }));
});

/** The `IMMICH_*` variables of the host running the tests. */
const immichEnv = (): Record<string, string | undefined> =>
  Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase().startsWith('IMMICH_')));
const HOST_IMMICH_ENV = immichEnv();

let ctx: TestExportContext;

beforeEach(() => {
  ctx = makeTestContext();
  // No tool is installed as far as these tests go: `immich` is run by its name, whatever this machine has (the dev PC has an npm shim).
  setToolResolver({ platform: 'linux', resolve: () => Promise.resolve(undefined), forget: () => undefined });
});

afterEach(async () => {
  setRunner(null);
  setToolResolver(null);
  setCommandExists(null);
  setFreeBytes(null);
  vi.unstubAllEnvs();
  await ctx.cleanup();
});

afterAll(() => {
  // A test that sets an IMMICH_* variable puts the host's value back, or leaves it unset as it was.
  expect(immichEnv()).toEqual(HOST_IMMICH_ENV);
});

/** Records every command run; `answer` gets the 1-based call number. */
function stubCli(answer: (call: Call, n: number) => Promise<RunResult> = uploadsAll): Call[] {
  const calls: Call[] = [];
  setRunner((cmd, args, opts) => {
    const call = { cmd, args, opts };
    calls.push(call);
    return answer(call, calls.length);
  });
  return calls;
}

/** `count` photos taken at TAKEN with a usable mtime, so they upload in place; nothing reads them, so they need not exist. */
function cardFiles(count: number): MediaFile[] {
  return Array.from({ length: count }, (_, i): MediaFile => {
    const relpath = `DCIM/100MSDCF/DSC${String(i + 1).padStart(5, '0')}.JPG`;
    return { path: `/card/${relpath}`, relpath, size: 1000 + i, mtime: MTIME, kind: 'photo', fileRowId: i + 1, taken: TAKEN, taken_at: wallClockToIso(TAKEN) };
  });
}

const config = (over: Partial<ImmichConfig> = {}): ImmichConfig => ImmichConfigSchema.parse({ url: BASE, api_key: KEY, ...over });
const exporterWith = (over: Partial<ImmichConfig> = {}) => immichCliExporter.create('immich-cli-test', config(over));

async function exportAll(files: MediaFile[], over: Partial<ImmichConfig> = {}): Promise<FileResult[]> {
  const results: FileResult[] = [];
  for await (const r of exporterWith(over).export(files, ctx)) results.push(r);
  return results;
}

const outcomes = (results: FileResult[]) => results.map((r) => [r.file.relpath, r.status, r.location ?? r.error]);

describe('immichCliExporter', () => {
  it('is the built-in immich-cli type with the Immich config schema', () => {
    expect(immichCliExporter).toMatchObject({ pluginKind: 'exporter', typeId: 'immich-cli', displayName: 'Immich (CLI)', supportsTest: true });
    expect(immichCliExporter.producesLocalCopy).not.toBe(true);
    expect(immichCliExporter.config).toBe(ImmichConfigSchema);
  });

  it('is registered as a built-in whose API key is a secret', () => {
    const reg = builtinRegistry();
    const cli = reg.describe().find((d) => d.kind === 'exporter' && d.typeId === 'immich-cli');
    expect(cli).toMatchObject({ displayName: 'Immich (CLI)', builtin: true, producesLocalCopy: false, supportsTest: true });
    expect((cli!.schema.properties as Record<string, unknown>).api_key).toMatchObject({ type: 'string', secret: true });
    expect(reg.errors).toEqual([]);
  });
});

describe('cliArgs', () => {
  it('is upload -j without progress bars, with the concurrency, the visibility, the album name when there is one, then the paths (R98)', () => {
    const upload = ['upload', '-j', '--no-progress', '--concurrency'];
    expect(cliArgs(config({ concurrency: 7 }), ['/a.jpg', '/b.jpg'])).toEqual([...upload, '7', '--visibility', 'timeline', '/a.jpg', '/b.jpg']);
    expect(cliArgs(config(), ['/a.jpg'], '2026-10-23 Trip')).toEqual([...upload, '4', '--visibility', 'timeline', '--album-name', '2026-10-23 Trip', '/a.jpg']);
    expect(cliArgs(config(), ['/a.jpg'], '')).toEqual([...upload, '4', '--visibility', 'timeline', '/a.jpg']);
    expect(cliArgs(config({ visibility: 'archive' }), ['/a.jpg'])).toEqual([...upload, '4', '--visibility', 'archive', '/a.jpg']);
  });

  it('never passes --delete, the URL or the key', () => {
    const args = cliArgs(config(), ['/a.jpg'], 'Album');
    expect(args.some((a) => a.startsWith('--delete'))).toBe(false);
    expect(args.join(' ')).not.toContain(KEY);
    expect(args.join(' ')).not.toContain(BASE);
  });
});

describe('export', () => {
  it('puts the URL and key in the environment and neither in argv, and never passes --delete', async () => {
    const calls = stubCli();

    await exportAll(cardFiles(3), { album_template: '{date}' });

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call.cmd).toBe('immich');
    expect(call.opts).toEqual({ env: CLI_ENV, timeoutMs: 0, allowNonZero: true, signal: ctx.signal });
    expect(call.args.join(' ')).not.toContain(KEY);
    expect(call.args.join(' ')).not.toContain(BASE);
    expect(call.args.some((a) => a.startsWith('--delete'))).toBe(false);
  });

  it('unsets every inherited IMMICH_* variable on every call, upload and server-info alike, and sets its own two (R97)', async () => {
    // Stubbed, so the host's own values come back after the test (afterEach).
    vi.stubEnv('IMMICH_IGNORE_PATHS', '**/*.JPG');
    vi.stubEnv('IMMICH_DELETE_ASSETS', 'true');
    vi.stubEnv('IMMICH_API_KEY', 'inherited-key');
    const calls = stubCli();

    await exportAll(cardFiles(1));
    await exporterWith().test!();

    expect(calls.map((c) => c.args[0])).toEqual(['upload', 'server-info']);
    for (const { opts } of calls) {
      const env = opts!.env!;
      for (const key of ['IMMICH_IGNORE_PATHS', 'IMMICH_DELETE_ASSETS']) {
        expect(Object.hasOwn(env, key), key).toBe(true);
        expect(env[key], key).toBeUndefined();
      }
      expect(env).toMatchObject(CLI_ENV);
    }
  });

  it('passes the configured visibility to every invocation and logs nothing (R98)', async () => {
    const calls = stubCli();

    const results = await exportAll(cardFiles(150), { visibility: 'archive' });

    expect(calls.map((c) => c.args[c.args.indexOf('--visibility') + 1])).toEqual(['archive', 'archive']);
    expect(ctx.logs).toEqual([]);
    expect(results.every((r) => r.status === 'done')).toBe(true);
  });

  it('says once that it sends no sidecar a transform made, and uploads the files as it does', async () => {
    const calls = stubCli();
    const files = cardFiles(2).map((f) => ({ ...f, derivedSidecars: [`/work/${path.posix.basename(f.relpath, '.JPG')}.xmp`] }));

    const results = await exportAll(files);

    expect(results.map((r) => r.status)).toEqual(['done', 'done']);
    expect(pathsOf(calls[0]!.args)).toEqual(files.map((f) => f.path));
    expect(ctx.logs).toEqual([expect.stringMatching(/^info: Sidecars .*the Immich exporter/)]);
  });

  it('gives every file of a chunk a result, even two that name one path', async () => {
    stubCli();
    const files = cardFiles(2);
    files[1].path = files[0].path;

    const results = await exportAll(files);

    expect(results.map((r) => [r.file, r.status, r.location])).toEqual(files.map((f) => [f, 'done', idOf(f.path)]));
  });

  it('reports each file the CLI uploaded done at its asset id, with its bytes as progress', async () => {
    stubCli();
    const files = cardFiles(2);

    const results = await exportAll(files);

    expect(results.map((r) => [r.file, r.status, r.location])).toEqual(files.map((f) => [f, 'done', idOf(f.path)]));
    expect(ctx.progressCalls).toEqual(files.map((f) => [f.size, f.relpath]));
  });

  it('reads each file of a chunk from the -j result: new is done, duplicate skipped, a failed upload failed with its line (R99)', async () => {
    const [fresh, known, refused] = cardFiles(3);
    const refusal = 'Error: {"message":"boom","statusCode":500}';
    stubCli(() =>
      Promise.resolve({
        code: 0,
        stdout: uploadStdout([{ id: 'asset-new-1', filepath: asCli(fresh.path) }], [{ id: 'asset-dup', filepath: asCli(known.path) }], [[asCli(refused.path), refusal]]),
        stderr: PROGRESS_STDERR,
      }),
    );

    const results = await exportAll([fresh, known, refused]);

    expect(outcomes(results)).toEqual([
      [fresh.relpath, 'done', 'asset-new-1'],
      [known.relpath, 'skipped', 'asset-dup'],
      [refused.relpath, 'failed', refusal],
    ]);
    expect(ctx.progressCalls).toEqual([fresh, known].map((f) => [f.size, f.relpath]));
  });

  it('fails a path the CLI dropped without a word, and matches the rest on their resolved paths (R99)', async () => {
    const [kept, dropped] = cardFiles(2);
    // The CLI's crawl leaves out a path it cannot find; this result names the other one unresolved.
    stubCli(() => Promise.resolve({ ...OK, stdout: uploadStdout([{ id: 'asset-new-1', filepath: kept.path }]) }));

    const results = await exportAll([kept, dropped]);

    expect(outcomes(results)).toEqual([
      [kept.relpath, 'done', 'asset-new-1'],
      [dropped.relpath, 'failed', 'Not uploaded by immich-cli'],
    ]);
  });

  it('matches the -j result to the files on resolved paths, whichever side names a path unnormalised (R99)', async () => {
    const [ownDotted, cliDotted] = cardFiles(2);
    ownDotted.path = '/card/DCIM/100MSDCF/../100MSDCF/DSC00001.JPG';
    // The CLI names the first file resolved, and the second with a `.` segment in it.
    const named = [
      { id: 'asset-1', filepath: path.resolve(ownDotted.path) },
      { id: 'asset-2', filepath: '/card/DCIM/./100MSDCF/DSC00002.JPG' },
    ];
    stubCli(() => Promise.resolve({ ...OK, stdout: uploadStdout(named) }));

    const results = await exportAll([ownDotted, cliDotted]);

    expect(outcomes(results)).toEqual([
      [ownDotted.relpath, 'done', 'asset-1'],
      [cliDotted.relpath, 'done', 'asset-2'],
    ]);
  });

  it('fails only the file whose -j entry gives no asset id, and drops an entry that names no file, keeping the chunk', async () => {
    const [fresh, unnamed, known] = cardFiles(3);
    const result = {
      newFiles: [],
      newAssets: [{ id: 'asset-new-1', filepath: asCli(fresh.path) }, { filepath: asCli(unnamed.path) }],
      duplicates: [{ id: 'asset-dup', filepath: asCli(known.path) }, { id: 'asset-stray' }],
    };
    stubCli(() => Promise.resolve({ ...OK, stdout: `Crawling for assets...\n${JSON.stringify(result, undefined, 4)}\n` }));

    const results = await exportAll([fresh, unnamed, known]);

    expect(outcomes(results)).toEqual([
      [fresh.relpath, 'done', 'asset-new-1'],
      [unnamed.relpath, 'failed', 'immich-cli gave no asset id'],
      [known.relpath, 'skipped', 'asset-dup'],
    ]);
    expect(ctx.progressCalls).toEqual([fresh, known].map((f) => [f.size, f.relpath]));
  });

  it("keeps a failed upload's error whole when it runs over several lines, up to the next file (R99)", async () => {
    const [first, second] = cardFiles(2);
    const errors = ['Error: Upload failed\n{"message":"disk full","statusCode":507}', 'Error: Upload failed\n    after 3 attempts'];
    stubCli(() =>
      Promise.resolve({
        ...OK,
        stdout: uploadStdout([], [], [
          [asCli(first.path), errors[0]],
          [asCli(second.path), errors[1]],
        ]),
      }),
    );

    const results = await exportAll([first, second]);

    expect(outcomes(results)).toEqual([
      [first.relpath, 'failed', errors[0]],
      [second.relpath, 'failed', errors[1]],
    ]);
  });

  it("ends a file's error at the CLI's own log lines: a file it could not hash gets none of the upload summary (R99)", async () => {
    const [unread, fresh, refused] = cardFiles(3);
    const readError = 'Error: EIO: i/o error, read\n    errno: -5';
    const uploadError = 'Error: Upload failed\n    after 3 attempts';
    // The verify section is followed by `Uploading …`, `Successfully uploaded …` and `Failed to upload …`.
    const stdout = uploadStdout([{ id: 'asset-new-1', filepath: asCli(fresh.path) }], [], [[asCli(refused.path), uploadError]], [[asCli(unread.path), readError]]);
    stubCli(() => Promise.resolve({ ...OK, stdout }));

    const results = await exportAll([unread, fresh, refused]);

    expect(outcomes(results)).toEqual([
      [unread.relpath, 'failed', readError],
      [fresh.relpath, 'done', 'asset-new-1'],
      [refused.relpath, 'failed', uploadError],
    ]);
  });

  it.each([
    ['nothing to upload', 'Crawling for assets...\nNo files found, exiting\n'],
    ['garbage', '{ not json\n}\n'],
    ['an object of another shape', '{\n    "newFiles": []\n}\n'],
  ])('fails the whole chunk when stdout after exit 0 holds no -j result: %s (R99)', async (_what, stdout) => {
    stubCli(() => Promise.resolve({ ...OK, stdout }));

    const results = await exportAll(cardFiles(2));

    expect(results.map((r) => [r.status, r.error])).toEqual([
      ['failed', 'immich-cli gave no JSON result'],
      ['failed', 'immich-cli gave no JSON result'],
    ]);
    expect(ctx.progressCalls).toEqual([]);
  });

  it('uploads 250 files in 3 invocations of at most 100', async () => {
    const calls = stubCli();
    const files = cardFiles(250);

    const results = await exportAll(files);

    expect(calls.map((c) => pathsOf(c.args).length)).toEqual([100, 100, 50]);
    expect(calls.flatMap((c) => pathsOf(c.args))).toEqual(files.map((f) => f.path));
    expect(results.filter((r) => r.status === 'done')).toHaveLength(250);
  });

  it('fails only the chunk whose invocation exits 1, with the cause of the crash, and still runs the next', async () => {
    const calls = stubCli((call, n) => (n === 2 ? Promise.resolve({ stdout: '', stderr: ECONNREFUSED_STDERR, code: 1 }) : uploadsAll(call)));
    const files = cardFiles(250);

    const results = await exportAll(files);

    expect(calls).toHaveLength(3);
    const failed = results.filter((r) => r.status === 'failed');
    expect(failed.map((r) => r.file)).toEqual(files.slice(100, 200));
    expect(new Set(failed.map((r) => r.error))).toEqual(new Set(['Error: connect ECONNREFUSED 127.0.0.1:59999']));
    expect(results.filter((r) => r.status === 'done').map((r) => r.file)).toEqual([...files.slice(0, 100), ...files.slice(200)]);
    expect(ctx.progressCalls).toHaveLength(150);
  });

  it('fails a chunk whose invocation says nothing with the exit code, not the path list', async () => {
    stubCli(() => Promise.resolve({ stdout: '', stderr: '', code: 2 }));

    const results = await exportAll(cardFiles(2));

    expect(results.map((r) => r.error)).toEqual(['immich upload exited with code 2', 'immich upload exited with code 2']);
  });

  it('fails a chunk whose invocation cannot start with the spawn error', async () => {
    stubCli((call) => Promise.reject(new SysError(call.cmd, call.args, null, 'spawn immich ENOENT', `${call.cmd} ${call.args.join(' ')} failed`)));

    const results = await exportAll(cardFiles(2));

    expect(results.map((r) => r.error)).toEqual(['spawn immich ENOENT', 'spawn immich ENOENT']);
  });

  it('runs one invocation per rendered album, each with its --album-name', async () => {
    const calls = stubCli();
    const files = cardFiles(3);
    const nextDay = { ...TAKEN, day: 24 };
    files[1] = { ...files[1], taken: nextDay, taken_at: wallClockToIso(nextDay) };

    const results = await exportAll(files, { album_template: '{date} Trip' });

    expect(calls.map((c) => [c.args[c.args.indexOf('--album-name') + 1], pathsOf(c.args)])).toEqual([
      ['2026-10-23 Trip', [files[0].path, files[2].path]],
      ['2026-10-24 Trip', [files[1].path]],
    ]);
    expect(results.map((r) => r.status)).toEqual(['done', 'done', 'done']);
  });

  it('uploads a file whose album name cannot be rendered without an album, with a warning', async () => {
    const calls = stubCli();
    const files = cardFiles(2);
    delete files[1].taken;
    delete files[1].taken_at;

    await exportAll(files, { album_template: '{date}' });

    expect(calls.map((c) => c.args.includes('--album-name'))).toEqual([true, false]);
    expect(pathsOf(calls[1].args)).toEqual([files[1].path]);
    expect(ctx.logs.some((l) => l.startsWith('warn: ') && l.includes('DSC00002.JPG'))).toBe(true);
  });

  it('stops between chunks once the job is cancelled', async () => {
    ctx = makeTestContext({ cancelAfter: 100 });
    const calls = stubCli();

    const results = await exportAll(cardFiles(250));

    expect(calls).toHaveLength(1);
    expect(results).toHaveLength(100);
  });
});

describe('a cancel (D8, C3-03)', () => {
  /** The CLI as the real runner behaves under a signal: it runs until the signal aborts, then rejects as an aborted command. */
  function hangsUntilAborted(): Call[] {
    return stubCli(
      (call) =>
        new Promise<RunResult>((_resolve, reject) => {
          const abort = (): void => reject(new SysError(call.cmd, call.args, null, '', `${call.cmd} ${call.args.join(' ')} aborted`, 'aborted'));
          if (call.opts?.signal?.aborted) abort();
          else call.opts?.signal?.addEventListener('abort', abort, { once: true });
        }),
    );
  }

  it("hands the job's signal to every upload and sets no time limit on it", async () => {
    const calls = stubCli();

    await exportAll(cardFiles(250));

    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.opts?.signal).toBe(ctx.signal);
      expect(call.opts?.timeoutMs ?? 0).toBe(0);
    }
  });

  it('ends a running chunk when the job is cancelled: its files fail as Cancelled and no further chunk starts', async () => {
    const calls = hangsUntilAborted();
    const files = cardFiles(250);

    const running = exportAll(files);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    ctx.cancel();
    const results = await running;

    expect(calls).toHaveLength(1);
    expect(results.map((r) => r.file)).toEqual(files.slice(0, 100));
    expect(new Set(results.map((r) => r.status))).toEqual(new Set(['failed']));
    expect(new Set(results.map((r) => r.error))).toEqual(new Set(['Cancelled']));
    // The cancel is marked on the result, so the importer need not read the text (SW-A-06).
    expect(results.every((r) => r.aborted === true)).toBe(true);
    expect(ctx.progressCalls).toEqual([]);
  });

  it('an orderly stop (soft) ends the running chunk at once too, and the job log says the next run skips the files already uploaded (D154)', async () => {
    const calls = hangsUntilAborted();
    const running = exportAll(cardFiles(250));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    ctx.interrupt();
    const results = await running;

    expect(calls).toHaveLength(1);
    expect(results).toHaveLength(100);
    expect(results.every((r) => r.status === 'failed' && r.aborted === true)).toBe(true);
    expect(ctx.logs).toEqual([
      'info: the Immich CLI was ended by the stop in the middle of a chunk of 100 files; the files it had already uploaded are skipped at the next run, which asks the server for each checksum first',
    ]);
  });

  it('asks nothing and runs nothing for a job that was cancelled before it started', async () => {
    const calls = stubCli();
    ctx.cancel();

    expect(await exportAll(cardFiles(3))).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe('a file whose mtime is no usable date (R150)', () => {
  const OLD_CLOCK = Date.UTC(1980, 0, 1, 12);
  const GOOD_CLOCK = Date.UTC(2024, 5, 1, 12);
  let cardDir: string;

  beforeEach(async () => {
    cardDir = await mkdtemp(path.join(tmpdir(), 'aim-card-'));
  });

  afterEach(() => rm(cardDir, { recursive: true, force: true }));

  /** A photo on disk in `dir` (the card by default) whose mtime is `mtime`, dated when `taken` is given. */
  async function onDisk(name: string, mtime: number, fileRowId: number, opts: { taken?: WallClock; dir?: string } = {}): Promise<MediaFile> {
    const file = path.join(opts.dir ?? cardDir, name);
    await writeFile(file, name);
    await utimes(file, mtime / 1000, mtime / 1000);
    const dated = opts.taken === undefined ? {} : { taken: opts.taken, taken_at: wallClockToIso(opts.taken) };
    return { path: file, relpath: `DCIM/100MSDCF/${name}`, size: name.length, mtime, kind: 'photo', fileRowId, ...dated };
  }

  /** The directory that holds `file`'s staged copies: one per row. */
  const rowOf = (file: MediaFile): string => path.join(ctx.workDir, 'immich-cli', String(file.fileRowId));
  /** Where the exporter stages `file`, the `at`th file (0-based) of its chunk. */
  const stagedAt = (file: MediaFile, at = 0): string => path.join(rowOf(file), String(at), path.basename(file.path));
  /** The job's start as an instant: a staged copy's mtime. */
  const jobStart = (file: MediaFile): number => instantOf(ctx.tokenContext(file).imported, ctx.tz);
  /** To the second: a file system may keep an mtime coarser than milliseconds. */
  const seconds = (ms: number): number => Math.floor(ms / 1000);
  const assetOf = (p: string): string => `asset-${path.basename(p)}`;

  interface Given {
    path: string;
    mtime: number;
  }

  /**
   * Records each path an upload names with that file's mtime as the CLI reads it, then lands every
   * one as a new asset named after the file, or fails the call when `refuse` is set.
   */
  function recordingCli(refuse = false): Given[] {
    const given: Given[] = [];
    stubCli(async (call) => {
      const paths = pathsOf(call.args);
      given.push(...(await Promise.all(paths.map(async (p) => ({ path: p, mtime: (await stat(p)).mtimeMs })))));
      if (refuse) return { stdout: '', stderr: ECONNREFUSED_STDERR, code: 1 };
      return { ...OK, stdout: uploadStdout(paths.map((p) => ({ id: assetOf(p), filepath: asCli(p) }))) };
    });
    return given;
  }

  it('uploads a copy whose mtime is the job start for a file with a pre-1990 mtime, matches it back to the file and removes it', async () => {
    const undated = await onDisk('NOCLOCK.JPG', OLD_CLOCK, 1);
    const given = recordingCli();

    const results = await exportAll([undated]);

    expect(given.map((g) => [g.path, seconds(g.mtime)])).toEqual([[stagedAt(undated), seconds(jobStart(undated))]]);
    expect(results).toEqual([{ file: undated, status: 'done', location: 'asset-NOCLOCK.JPG' }]);
    expect(ctx.progressCalls).toEqual([[undated.size, undated.relpath]]);
    expect(existsSync(rowOf(undated))).toBe(false);
    expect((await stat(undated.path)).mtimeMs).toBe(OLD_CLOCK);
  });

  it('stages a dated file whose mtime is before 1990 too, as the immich exporter dates it, and uploads a usable mtime in place', async () => {
    const badClock = await onDisk('BADCLOCK.JPG', OLD_CLOCK, 1, { taken: TAKEN });
    const dated = await onDisk('DATED.JPG', GOOD_CLOCK, 2, { taken: TAKEN });
    const given = recordingCli();

    const results = await exportAll([badClock, dated]);

    expect(given.map((g) => [g.path, seconds(g.mtime)])).toEqual([
      [stagedAt(badClock), seconds(jobStart(badClock))],
      [dated.path, seconds(GOOD_CLOCK)],
    ]);
    expect(outcomes(results)).toEqual([
      [badClock.relpath, 'done', 'asset-BADCLOCK.JPG'],
      [dated.relpath, 'done', 'asset-DATED.JPG'],
    ]);
    expect(existsSync(rowOf(badClock))).toBe(false);
  });

  it('copies a camera download in the work dir too, so the instances after this one still read its own mtime', async () => {
    const download = await onDisk('DSC_0001.JPG', 0, 1, { dir: ctx.workDir });
    const given = recordingCli();

    const results = await exportAll([download]);

    expect(given.map((g) => [g.path, seconds(g.mtime)])).toEqual([[stagedAt(download), seconds(jobStart(download))]]);
    expect(outcomes(results)).toEqual([[download.relpath, 'done', 'asset-DSC_0001.JPG']]);
    expect((await stat(download.path)).mtimeMs).toBe(0);
  });

  it("stages each file of a chunk apart, so two same-named derived files of one variant both land, though they share their source's row", async () => {
    const source = await onDisk('IMG_0001.JPG', OLD_CLOCK, 1);
    /** A `small` file derived from `source` into its own directory, under the source's name. */
    const derived = async (dir: string): Promise<MediaFile> => {
      await mkdir(path.join(ctx.workDir, dir));
      const file = await onDisk('IMG_0001.JPG', OLD_CLOCK, 1, { dir: path.join(ctx.workDir, dir) });
      return { ...file, derivedFrom: source.relpath, variant: 'small' };
    };
    const left = await derived('left');
    const right = await derived('right');
    const given = recordingCli();

    const results = await exportAll([source, left, right]);

    expect(given.map((g) => g.path)).toEqual([stagedAt(source, 0), stagedAt(left, 1), stagedAt(right, 2)]);
    expect(results.map((r) => [r.file, r.status])).toEqual([
      [source, 'done'],
      [left, 'done'],
      [right, 'done'],
    ]);
    expect(existsSync(rowOf(source))).toBe(false);
  });

  it("reads the mtime's year in the job's zone: 1990-01-01 03:00 UTC is still 1989 in New York", async () => {
    await ctx.cleanup();
    ctx = makeTestContext({ tz: 'America/New_York' });
    const newYear = await onDisk('NEWYEAR.JPG', Date.UTC(1990, 0, 1, 3), 1);
    const given = recordingCli();

    await exportAll([newYear]);

    expect(needsJobStartMtime(newYear, 'UTC')).toBe(false);
    expect(given.map((g) => [g.path, seconds(g.mtime)])).toEqual([[stagedAt(newYear), seconds(jobStart(newYear))]]);
  });

  it('removes the copies when the CLI fails, and fails their files with its error', async () => {
    const undated = await onDisk('NOCLOCK.JPG', OLD_CLOCK, 1);
    const given = recordingCli(true);

    const results = await exportAll([undated]);

    // The stub read the copy's mtime, so it was there while the CLI ran.
    expect(given.map((g) => g.path)).toEqual([stagedAt(undated)]);
    expect(outcomes(results)).toEqual([[undated.relpath, 'failed', 'Error: connect ECONNREFUSED 127.0.0.1:59999']]);
    expect(existsSync(rowOf(undated))).toBe(false);
  });

  it('reports a staged copy the CLI found a duplicate, alone in its chunk, as its file skipped at the asset id, and removes the copy', async () => {
    const undated = await onDisk('NOCLOCK.JPG', OLD_CLOCK, 1);
    stubCli(() => Promise.resolve({ ...OK, stdout: uploadStdout([], [{ id: 'asset-dup', filepath: asCli(stagedAt(undated)) }]) }));

    const results = await exportAll([undated]);

    expect(outcomes(results)).toEqual([[undated.relpath, 'skipped', 'asset-dup']]);
    expect(ctx.progressCalls).toEqual([[undated.size, undated.relpath]]);
    expect(existsSync(rowOf(undated))).toBe(false);
  });

  it('reports a staged copy whose upload failed, alone in its chunk, as its file failed with the CLI’s line, and removes the copy', async () => {
    const undated = await onDisk('NOCLOCK.JPG', OLD_CLOCK, 1);
    const refusal = 'Error: {"message":"boom","statusCode":500}';
    stubCli(() => Promise.resolve({ ...OK, stdout: uploadStdout([], [], [[asCli(stagedAt(undated)), refusal]]) }));

    const results = await exportAll([undated]);

    expect(outcomes(results)).toEqual([[undated.relpath, 'failed', refusal]]);
    expect(ctx.progressCalls).toEqual([]);
    expect(existsSync(rowOf(undated))).toBe(false);
  });

  it('fails only a file whose copy cannot read the card, as a read error, and uploads the rest of its chunk', async () => {
    const lost = await onDisk('LOST.JPG', OLD_CLOCK, 1);
    await rm(lost.path);
    const undated = await onDisk('NOCLOCK.JPG', OLD_CLOCK, 2);
    const given = recordingCli();

    const results = await exportAll([lost, undated]);

    expect(given.map((g) => g.path)).toEqual([stagedAt(undated, 1)]);
    expect(results.map((r) => [r.file, r.status])).toEqual([
      [lost, 'failed'],
      [undated, 'done'],
    ]);
    expect(results[0].error?.startsWith(`${READ_ERROR_PREFIX}ENOENT`)).toBe(true);
    expect(existsSync(rowOf(lost))).toBe(false);
  });

  it('fails a file whose copy cannot be written with the plain error, and runs no upload for a chunk left with nothing', async () => {
    const undated = await onDisk('NOCLOCK.JPG', OLD_CLOCK, 1);
    // A directory holds the copy's name, so the copy cannot take it.
    await mkdir(stagedAt(undated), { recursive: true });
    const calls = stubCli();

    const results = await exportAll([undated]);

    expect(calls).toEqual([]);
    expect(results.map((r) => [r.file, r.status])).toEqual([[undated, 'failed']]);
    expect(results[0].error).toContain('EEXIST');
    expect(results[0].error?.startsWith(READ_ERROR_PREFIX)).toBe(false);
  });

  describe('staging within the free space of the work dir (D5, C3-03)', () => {
    const MB = 1024 * 1024;
    /** `free` bytes beyond the reserve, as `statfs` of the work dir would answer; `asked` collects each reading's directory. */
    function room(beyondReserve: number): string[] {
      const asked: string[] = [];
      setFreeBytes(async (dir) => {
        asked.push(dir);
        return WORK_RESERVE_BYTES + beyondReserve;
      });
      return asked;
    }
    /** A pre-1990 file (staged) the metadata says is `size` bytes. */
    async function big(name: string, size: number, rowId: number): Promise<MediaFile> {
      return { ...(await onDisk(name, OLD_CLOCK, rowId)), size };
    }

    it('cuts a chunk to the copies the work dir has room for and stages the rest in the next, reading the room again each time', async () => {
      const files = await Promise.all([1, 2, 3, 4, 5].map((n) => big(`BIG${n}.JPG`, 400 * MB, n)));
      const asked = room(1000 * MB); // two copies at a time
      const calls = stubCli();

      const results = await exportAll(files);

      expect(calls.flatMap((c) => pathsOf(c.args)).map((p) => path.basename(p))).toEqual(['BIG1.JPG', 'BIG2.JPG', 'BIG3.JPG', 'BIG4.JPG', 'BIG5.JPG']);
      expect(calls.map((c) => pathsOf(c.args).length)).toEqual([2, 2, 1]);
      expect(asked).toEqual([ctx.workDir, ctx.workDir, ctx.workDir]);
      expect(results.map((r) => r.status)).toEqual(['done', 'done', 'done', 'done', 'done']);
      expect(ctx.logs.filter((l) => l.includes('smaller batches'))).toHaveLength(1);
    });

    it('fails a file that alone does not fit with No room to stage and goes on with the rest', async () => {
      const huge = await big('HUGE.JPG', 3000 * MB, 1);
      const small = await big('SMALL.JPG', 10 * MB, 2);
      room(1000 * MB);
      const given = recordingCli();

      const results = await exportAll([huge, small]);

      expect(given.map((g) => path.basename(g.path))).toEqual(['SMALL.JPG']);
      expect(outcomes(results)).toEqual([
        [huge.relpath, 'failed', `No room to stage: needs ${formatBytes(huge.size)}, ${formatBytes(1000 * MB)} free beyond the reserve`],
        [small.relpath, 'done', 'asset-SMALL.JPG'],
      ]);
      expect(existsSync(rowOf(huge))).toBe(false);
    });

    it('counts nothing for a file uploaded in place, whatever its size, and reads the room only when a file is to be staged', async () => {
      const asked = room(0);
      const calls = stubCli();
      const files = cardFiles(3).map((f) => ({ ...f, size: 50_000 * MB }));

      const results = await exportAll(files);

      expect(results.map((r) => r.status)).toEqual(['done', 'done', 'done']);
      expect(calls).toHaveLength(1);
      expect(asked).toEqual([]);
    });

    it('stages as before when the room cannot be read', async () => {
      setFreeBytes(() => Promise.reject(new Error('statfs failed')));
      const undated = await big('NOCLOCK.JPG', 5000 * MB, 1);
      const given = recordingCli();

      const results = await exportAll([undated]);

      expect(given.map((g) => g.path)).toEqual([stagedAt(undated)]);
      expect(results.map((r) => r.status)).toEqual(['done']);
    });

    it('stops staging when the job is cancelled: the copy fails as Cancelled and no upload starts', async () => {
      const undated = await big('NOCLOCK.JPG', 10 * MB, 1);
      // The cancel arrives while the batch is being fitted, before its copies are made.
      setFreeBytes(async () => {
        ctx.cancel();
        return WORK_RESERVE_BYTES + 1000 * MB;
      });
      const calls = stubCli();

      const results = await exportAll([undated]);

      expect(calls).toEqual([]);
      expect(outcomes(results)).toEqual([[undated.relpath, 'failed', 'Cancelled']]);
      expect(results[0]).toMatchObject({ aborted: true });
      expect(existsSync(rowOf(undated))).toBe(false);
    });
  });
});

describe('validate', () => {
  it('accepts a parseable URL, a key and an immich binary on PATH, and runs nothing', async () => {
    const calls = stubCli();
    setCommandExists((cmd) => Promise.resolve(cmd === 'immich'));
    expect(await exporterWith().validate()).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('reports a missing immich binary along with the URL and key checks', async () => {
    setCommandExists(() => Promise.resolve(false));
    const exporter = immichCliExporter.create('immich-cli-test', { ...config(), url: 'not a url', api_key: '  ' });

    const problems = await exporter.validate();

    expect(problems).toHaveLength(3);
    expect(problems[0]).toBe('The Immich URL does not parse');
    expect(problems[1]).toContain('API key');
    expect(problems[2]).toBe('immich CLI not found: it ships with AIM, but this install has no copy, and none is in the tools folder or on PATH');
  });
});

describe('the Immich CLI behind an npm .cmd shim (Task 186, design 5.4)', () => {
  let prefix: string;
  let shim: string;
  let entry: string;

  /** An npm prefix: the shim, and (unless `withPackage` is false) the package below it with its entry file. */
  async function npmPrefix(withPackage = true): Promise<void> {
    prefix = await mkdtemp(path.join(tmpdir(), 'aim-immich-npm-'));
    shim = path.join(prefix, 'immich.cmd');
    entry = path.join(prefix, 'node_modules', '@immich', 'cli', 'bin', 'immich');
    await writeFile(shim, '');
    if (!withPackage) return;
    await mkdir(path.dirname(entry), { recursive: true });
    await writeFile(path.join(prefix, 'node_modules', '@immich', 'cli', 'package.json'), '{"name":"@immich/cli","bin":{"immich":"./bin/immich"}}');
    await writeFile(entry, '');
  }
  const resolveShim = (): void =>
    setToolResolver({
      platform: 'win32',
      resolve: (name) => Promise.resolve({ name, path: shim, via: 'path', runnable: false, reason: 'cmd-shim' }),
      forget: () => undefined,
    });
  const REFUSED = (): string => `immich was found at ${shim}, but it is a .cmd shim AIM cannot run. Install the program itself or put its .exe in the tools folder.`;

  afterEach(async () => {
    await rm(prefix, { recursive: true, force: true });
  });

  it('runs the package\'s JavaScript entry with AIM\'s own Node, in front of the same arguments', async () => {
    await npmPrefix();
    resolveShim();
    const calls = stubCli();

    await exportAll(cardFiles(1));
    expect(await exporterWith().test!()).toEqual({ ok: true, message: 'immich CLI reachable' });

    expect(calls.map((c) => [c.cmd, c.args[0], c.args[1]])).toEqual([
      [process.execPath, entry, 'upload'],
      [process.execPath, entry, 'server-info'],
    ]);
    expect(calls[0].opts).toEqual({ env: CLI_ENV, timeoutMs: 0, allowNonZero: true, signal: ctx.signal });
  });

  it('a shim with no package beside it fails the files with the shim message and runs nothing', async () => {
    await npmPrefix(false);
    resolveShim();
    const calls = stubCli();

    const results = await exportAll(cardFiles(2));

    expect(results.map((r) => [r.status, r.error])).toEqual([['failed', REFUSED()], ['failed', REFUSED()]]);
    expect(calls).toEqual([]);
    expect(await exporterWith().test!()).toEqual({ ok: false, message: REFUSED() });
  });

  it('validate accepts a shim that has its entry, and reports one that has not', async () => {
    setCommandExists(() => Promise.resolve(true));
    await npmPrefix();
    resolveShim();
    expect(await exporterWith().validate()).toEqual([]);
    await rm(entry);
    expect(await exporterWith().validate()).toEqual([REFUSED()]);
  });

  it.each(['win32', 'linux'] as const)('the copy that ships with AIM is run with AIM\'s own Node on its entry, in front of the same arguments (%s)', async (platform) => {
    await npmPrefix();
    setToolResolver({ platform, resolve: (name) => Promise.resolve({ name, path: entry, via: 'bundled', runnable: true, entry: true }), forget: () => undefined });
    const calls = stubCli();

    await exportAll(cardFiles(1));
    expect(await exporterWith().test!()).toEqual({ ok: true, message: 'immich CLI reachable' });

    expect(calls.map((c) => [c.cmd, c.args[0], c.args[1]])).toEqual([
      [process.execPath, entry, 'upload'],
      [process.execPath, entry, 'server-info'],
    ]);
    expect(calls[0].opts).toEqual({ env: CLI_ENV, timeoutMs: 0, allowNonZero: true, signal: ctx.signal });
  });

  it('validate accepts the copy that ships with AIM, and says what is wrong when this install has none', async () => {
    await npmPrefix();
    setToolResolver({ platform: 'linux', resolve: (name) => Promise.resolve({ name, path: entry, via: 'bundled', runnable: true, entry: true }), forget: () => undefined });
    setCommandExists(() => Promise.resolve(true));
    expect(await exporterWith().validate()).toEqual([]);
    setCommandExists(() => Promise.resolve(false));
    expect(await exporterWith().validate()).toEqual([
      'immich CLI not found: it ships with AIM, but this install has no copy, and none is in the tools folder or on PATH',
    ]);
  });

  it('an executable immich is run as it is named, on any platform', async () => {
    await npmPrefix();
    setToolResolver({ platform: 'linux', resolve: (name) => Promise.resolve({ name, path: '/usr/local/bin/immich', via: 'path', runnable: true }), forget: () => undefined });
    const calls = stubCli();
    await exporterWith().test!();
    expect(calls.map((c) => [c.cmd, c.args])).toEqual([['immich', ['server-info']]]);
  });
});

describe('a redirect from the server (R756, C3-02)', () => {
  const redirect = (): Response => new HttpResponse(null, { status: 301, statusText: 'Moved Permanently', headers: { location: 'https://elsewhere.test/final' } });
  const MESSAGE = '301 Moved Permanently — set the final address';

  it('pings the server once per job, without the key, and runs the CLI after it', async () => {
    const calls = stubCli();
    await exportAll(cardFiles(250));
    expect(pings).toEqual([`GET ${BASE}/api/server/ping key=`]);
    expect(calls.map((c) => c.args[0])).toEqual(['upload', 'upload', 'upload']);
  });

  it('fails every file and never starts the CLI, which would send the key to the redirect target', async () => {
    answerPing(redirect);
    const calls = stubCli();
    const results = await exportAll(cardFiles(3));
    expect(results.map((r) => [r.status, r.error])).toEqual([['failed', MESSAGE], ['failed', MESSAGE], ['failed', MESSAGE]]);
    expect(calls).toEqual([]);
    expect(pings).toHaveLength(1);
  });

  it('is reported by test() before server-info runs', async () => {
    answerPing(redirect);
    const calls = stubCli();
    expect(await exporterWith().test!()).toEqual({ ok: false, message: MESSAGE });
    expect(calls).toEqual([]);
  });

  it('asks nothing of a cancelled job, so a Cancel never waits for the ping', async () => {
    const calls = stubCli();
    ctx.cancel();
    expect(await exportAll(cardFiles(2))).toEqual([]);
    expect(pings).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('asks nothing of an empty list either, in a job that was not cancelled', async () => {
    const calls = stubCli();
    expect(ctx.cancelled()).toBe(false);
    expect(await exportAll([])).toEqual([]);
    expect(pings).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('leaves an unreachable ping to the CLI, which says what it sees', async () => {
    answerPing(() => HttpResponse.error());
    const calls = stubCli();
    const results = await exportAll(cardFiles(1));
    expect(results.map((r) => r.status)).toEqual(['done']);
    expect(calls).toHaveLength(1);
  });
});

describe('test()', () => {
  it('runs server-info with the URL and key in the environment and a 30 s limit, and answers its first line', async () => {
    const calls = stubCli(() => Promise.resolve({ ...OK, stdout: SERVER_INFO_STDOUT }));

    expect(await exporterWith().test!()).toEqual({ ok: true, message: 'Server Info (via tom@example.com)' });
    expect(calls).toEqual([{ cmd: 'immich', args: ['server-info'], opts: { env: CLI_ENV, timeoutMs: 30_000, allowNonZero: true } }]);
  });

  it('says the CLI is reachable when server-info prints nothing', async () => {
    stubCli();
    expect(await exporterWith().test!()).toEqual({ ok: true, message: 'immich CLI reachable' });
  });

  it('is not ok with what the CLI said went wrong, not its Node banner (R100)', async () => {
    stubCli(() => Promise.resolve({ stdout: '', stderr: ECONNREFUSED_STDERR, code: 1 }));
    expect(await exporterWith().test!()).toEqual({ ok: false, message: 'Error: connect ECONNREFUSED 127.0.0.1:59999' });
  });

  it('says what exit 0xC0000135 is when the CLI says nothing (the number stays)', async () => {
    stubCli(() => Promise.resolve({ stdout: '', stderr: '', code: 3221225781 }));
    expect(await exporterWith().test!()).toEqual({ ok: false, message: 'immich server-info exited with code 3221225781: Windows could not start it: a DLL it needs is missing (0xC0000135)' });
  });

  it('is not ok with the exit code when it says nothing', async () => {
    stubCli(() => Promise.resolve({ stdout: '', stderr: '', code: 1 }));
    expect(await exporterWith().test!()).toEqual({ ok: false, message: 'immich server-info exited with code 1' });
  });

  it('is not ok with the time limit when server-info never answers', async () => {
    stubCli((call) =>
      Promise.reject(new SysError(call.cmd, call.args, null, 'Command failed: immich server-info', 'immich server-info timed out after 30000ms', 'timeout')),
    );
    expect(await exporterWith().test!()).toEqual({ ok: false, message: 'immich server-info timed out after 30000ms' });
  });

  it('reads the time limit from the error kind, not from its message text', async () => {
    stubCli((call) => Promise.reject(new SysError(call.cmd, call.args, null, 'Command failed: immich server-info', 'the clock ran out', 'timeout')));
    expect(await exporterWith().test!()).toEqual({ ok: false, message: 'immich server-info timed out after 30000ms' });
    stubCli((call) => Promise.reject(new SysError(call.cmd, call.args, null, 'Command failed: immich server-info', 'immich server-info timed out after 30000ms')));
    expect(await exporterWith().test!()).toEqual({ ok: false, message: 'immich server-info failed' });
  });

  it("is not ok with 'failed', never execFile's Command failed, when a kill leaves nothing said", async () => {
    stubCli((call) => Promise.reject(new SysError(call.cmd, call.args, null, 'Command failed: immich server-info\n', 'immich server-info failed')));
    expect(await exporterWith().test!()).toEqual({ ok: false, message: 'immich server-info failed' });
  });

  it('is not ok with the error message when the command cannot run at all', async () => {
    stubCli(() => Promise.reject(new Error('spawn immich ENOENT')));
    expect(await exporterWith().test!()).toEqual({ ok: false, message: 'spawn immich ENOENT' });
  });
});
