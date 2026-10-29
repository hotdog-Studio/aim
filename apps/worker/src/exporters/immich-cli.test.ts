import path from 'node:path';
import { wallClockToIso } from '@aim/core/layout';
import type { FileResult, MediaFile } from '@aim/core/plugins';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { builtinRegistry } from '../plugins/load.ts';
import { setRunner, SysError } from '../sys.ts';
import type { RunOptions, RunResult } from '../sys.ts';
import { cliArgs, immichCliExporter, setCommandExists } from './immich-cli.ts';
import { ImmichConfigSchema } from './immich.ts';
import type { ImmichConfig } from './immich.ts';

const BASE = 'http://immich.test';
const KEY = 'test-key';
const TAKEN = { year: 2026, month: 10, day: 23, hour: 14, minute: 30, second: 12 };
const OK: RunResult = { stdout: '', stderr: '', code: 0 };
/** The only defined `IMMICH_*` values a call may carry (`toEqual` ignores the undefined, unset ones). */
const CLI_ENV = { IMMICH_INSTANCE_URL: `${BASE}/api`, IMMICH_API_KEY: KEY };
const VISIBILITY_WARNING = 'warn: Immich (CLI) cannot set visibility; files land in the timeline';

// Fixtures captured from @immich/cli 2.7.5 on Node 24 (stack frames trimmed, paths generalised).
/** `immich server-info` with nothing listening on the port. */
const ECONNREFUSED_STDERR = `node:internal/process/promises:394
    triggerUncaughtException(err, true /* fromPromise */);
    ^

[TypeError: fetch failed] {
  [cause]: Error: connect ECONNREFUSED 127.0.0.1:59999
      at TCPConnectWrap.afterConnect [as oncomplete] (node:net:2017:16) {
    errno: -4078,
    code: 'ECONNREFUSED',
    syscall: 'connect',
    address: '127.0.0.1',
    port: 59999
  }
}

Node.js v24.20.0
`;
/** `immich server-info` against `http://127.0.0.1:9/api`, a port fetch refuses to dial. */
const BAD_PORT_STDERR = `node:internal/process/promises:394
    triggerUncaughtException(err, true /* fromPromise */);
    ^

[TypeError: fetch failed] {
  [cause]: Error: bad port
      at makeNetworkError (node:internal/deps/undici/undici:11806:35)
      at mainFetch (node:internal/deps/undici/undici:13189:22)
      at getMyApiKey (file:///usr/lib/node_modules/@immich/cli/dist/index.js:2870:30)
}

Node.js v24.20.0
`;
/** `immich server-info` with a key the server refuses: the CLI's `logError` status line and body. */
const BAD_KEY_STDERR = `Failed to connect to server ${BASE}/api: 401
{
  "message": "Invalid API key",
  "error": "Unauthorized",
  "statusCode": 401,
  "correlationId": "abc123"
}
`;
/** `immich upload -j` writes its hashing bars to stderr even without a terminal. */
const PROGRESS_STDERR = '{message} | ████████████████████░░░░░░░░░░░░░░░░░░░░ | 49% | ETA: NFs | 49 B/100 B\n'.repeat(2);
const SERVER_INFO_STDOUT = `Server Info (via tom@example.com)
  Url: ${BASE}/api
  Version: 2.3.1
  Formats:
    Images: jpg
    Videos: mp4
`;
/** An exit-1 message the CLI prints to stdout. */
const NO_PERMISSION_STDOUT = `Missing required permission: "asset.upload".
Please make sure your API key has the correct permissions.
`;

interface CliAsset {
  id: string;
  filepath: string;
}

/** `immich upload -j` stdout laid out as 2.7.5 prints it: its log lines, then the result indented by 4. */
function uploadStdout(newAssets: CliAsset[], duplicates: CliAsset[] = [], failed: Array<[string, string]> = []): string {
  const newFiles = [...newAssets.map((a) => a.filepath), ...failed.map(([p]) => p)].sort((a, b) => a.localeCompare(b));
  const lines = [
    'Crawling for assets...',
    `Found ${newFiles.length} new files and ${duplicates.length} duplicates`,
    `Successfully uploaded ${newAssets.length} new assets (16 B)`,
  ];
  if (failed.length > 0) lines.push(`Failed to upload ${failed.length} assets:`, ...failed.map(([p, error]) => `- ${p} - ${error}`));
  return [...lines, JSON.stringify({ newFiles, duplicates, newAssets }, undefined, 4), ''].join('\n');
}

const idOf = (p: string): string => `asset-${p.slice(p.lastIndexOf('/') + 1)}`;
/** As the CLI names a path: resolved, like its crawl does. */
const asCli = (p: string): string => path.resolve(p);
/** The paths an `immich upload` argv names, after its options. */
const pathsOf = (args: string[]): string[] => args.filter((a) => a.startsWith('/card/'));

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

let ctx: TestExportContext;

beforeEach(() => {
  ctx = makeTestContext();
});

afterEach(async () => {
  setRunner(null);
  setCommandExists(null);
  await ctx.cleanup();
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

/** `count` photos taken at TAKEN; nothing reads them, so they need not exist. */
function cardFiles(count: number): MediaFile[] {
  return Array.from({ length: count }, (_, i): MediaFile => {
    const relpath = `DCIM/100MSDCF/DSC${String(i + 1).padStart(5, '0')}.JPG`;
    return { path: `/card/${relpath}`, relpath, size: 1000 + i, mtime: 0, kind: 'photo', fileRowId: i + 1, taken: TAKEN, taken_at: wallClockToIso(TAKEN) };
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
  it('is upload -j with the concurrency, the album name when there is one, then the paths', () => {
    expect(cliArgs(config({ concurrency: 7 }), ['/a.jpg', '/b.jpg'])).toEqual(['upload', '-j', '--concurrency', '7', '/a.jpg', '/b.jpg']);
    expect(cliArgs(config(), ['/a.jpg'], '2026-10-23 Trip')).toEqual(['upload', '-j', '--concurrency', '4', '--album-name', '2026-10-23 Trip', '/a.jpg']);
    expect(cliArgs(config(), ['/a.jpg'], '')).toEqual(['upload', '-j', '--concurrency', '4', '/a.jpg']);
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
    expect(call.opts).toEqual({ env: CLI_ENV, timeoutMs: 0, allowNonZero: true });
    expect(call.args.join(' ')).not.toContain(KEY);
    expect(call.args.join(' ')).not.toContain(BASE);
    expect(call.args.some((a) => a.startsWith('--delete'))).toBe(false);
  });

  it('unsets every inherited IMMICH_* variable on every call, upload and server-info alike, and sets its own two (R97)', async () => {
    const inherited = { IMMICH_IGNORE_PATHS: '**/*.JPG', IMMICH_DELETE_ASSETS: 'true', IMMICH_API_KEY: 'inherited-key' };
    Object.assign(process.env, inherited);
    try {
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
    } finally {
      for (const key of Object.keys(inherited)) delete process.env[key];
    }
  });

  it('warns once per call that it cannot set a visibility other than timeline, and still uploads (R98)', async () => {
    const calls = stubCli();

    const results = await exportAll(cardFiles(150), { visibility: 'archive' });

    expect(ctx.logs.filter((l) => l === VISIBILITY_WARNING)).toHaveLength(1);
    expect(calls).toHaveLength(2);
    expect(results.every((r) => r.status === 'done')).toBe(true);
  });

  it('does not warn about visibility when it is timeline', async () => {
    stubCli();
    await exportAll(cardFiles(1));
    expect(ctx.logs).toEqual([]);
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

    expect(calls.map((c) => [c.args.slice(4, 6), pathsOf(c.args)])).toEqual([
      [['--album-name', '2026-10-23 Trip'], [files[0].path, files[2].path]],
      [['--album-name', '2026-10-24 Trip'], [files[1].path]],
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
    expect(problems[0]).toContain('not a url');
    expect(problems[1]).toContain('API key');
    expect(problems[2]).toBe('immich CLI not found on PATH');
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

  // R100: what the CLI said, never Node's banner, a stack frame or execFile's argv.
  it.each([
    ['the cause of a crash, not the Node banner', { stderr: ECONNREFUSED_STDERR }, 'Error: connect ECONNREFUSED 127.0.0.1:59999'],
    ['the cause of a crash on a port fetch refuses', { stderr: BAD_PORT_STDERR }, 'Error: bad port'],
    ['the status line and message of an HTTP error', { stderr: BAD_KEY_STDERR }, `Failed to connect to server ${BASE}/api: 401: Invalid API key`],
    [
      'the last Error: line of a crash without a cause',
      { stderr: 'file:///cli/index.js:10\n    throw new Error(x);\n    ^\n\nError: Album not found\n    at main (file:///cli/index.js:10:11)\n\nNode.js v24.20.0\n' },
      'Error: Album not found',
    ],
    ['the last stderr line', { stderr: 'Something odd\nhappened here\n' }, 'happened here'],
    ['the last stdout line when stderr is silent', { stdout: NO_PERMISSION_STDOUT }, 'Please make sure your API key has the correct permissions.'],
    ['the exit code when it says nothing', {}, 'immich server-info exited with code 1'],
  ])('is not ok with %s', async (_what, out, message) => {
    stubCli(() => Promise.resolve({ stdout: '', stderr: '', code: 1, ...out }));
    expect(await exporterWith().test!()).toEqual({ ok: false, message });
  });

  it('is not ok with the time limit when server-info never answers', async () => {
    stubCli((call) =>
      Promise.reject(new SysError(call.cmd, call.args, null, 'Command failed: immich server-info', 'immich server-info timed out after 30000ms')),
    );
    expect(await exporterWith().test!()).toEqual({ ok: false, message: 'immich server-info timed out after 30000ms' });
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
