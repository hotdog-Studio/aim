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
/** The env twins of the CLI's delete, watch and dry-run options (R97). */
const SCRUBBED = ['IMMICH_DELETE_ASSETS', 'IMMICH_DELETE_DUPLICATES', 'IMMICH_WATCH_CHANGES', 'IMMICH_DRY_RUN'];
/** What every `immich` call gets: the server and key, and the scrubbed twins present as undefined so they unset. */
const CLI_ENV = {
  IMMICH_INSTANCE_URL: `${BASE}/api`,
  IMMICH_API_KEY: KEY,
  IMMICH_DELETE_ASSETS: undefined,
  IMMICH_DELETE_DUPLICATES: undefined,
  IMMICH_WATCH_CHANGES: undefined,
  IMMICH_DRY_RUN: undefined,
};
const VISIBILITY_WARNING = 'warn: Immich (CLI) cannot set visibility; files land in the timeline';

interface Call {
  cmd: string;
  args: string[];
  opts: RunOptions | undefined;
}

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
function stubCli(answer: (call: Call, n: number) => Promise<RunResult> = () => Promise.resolve(OK)): Call[] {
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

/** The paths an `immich upload` argv names, after its options. */
const pathsOf = (args: string[]): string[] => args.filter((a) => a.startsWith('/card/'));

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
  it('is upload with the concurrency, the album name when there is one, then the paths', () => {
    expect(cliArgs(config({ concurrency: 7 }), ['/a.jpg', '/b.jpg'])).toEqual(['upload', '--concurrency', '7', '/a.jpg', '/b.jpg']);
    expect(cliArgs(config(), ['/a.jpg'], '2026-10-23 Trip')).toEqual(['upload', '--concurrency', '4', '--album-name', '2026-10-23 Trip', '/a.jpg']);
    expect(cliArgs(config(), ['/a.jpg'], '')).toEqual(['upload', '--concurrency', '4', '/a.jpg']);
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
    expect(call!.cmd).toBe('immich');
    expect(call!.opts).toStrictEqual({ env: CLI_ENV, timeoutMs: 0 });
    expect(call!.args.join(' ')).not.toContain(KEY);
    expect(call!.args.join(' ')).not.toContain(BASE);
    expect(call!.args.some((a) => a.startsWith('--delete'))).toBe(false);
  });

  it("unsets the CLI's delete, watch and dry-run env twins on every call, upload and server-info alike (R97)", async () => {
    const calls = stubCli();

    await exportAll(cardFiles(1));
    await exporterWith().test!();

    expect(calls.map((c) => c.args[0])).toEqual(['upload', 'server-info']);
    for (const { opts } of calls) {
      const env = opts!.env!;
      for (const key of SCRUBBED) {
        expect(Object.hasOwn(env, key), key).toBe(true);
        expect(env[key], key).toBeUndefined();
      }
      expect(env).toMatchObject({ IMMICH_INSTANCE_URL: `${BASE}/api`, IMMICH_API_KEY: KEY });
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

  it('reports every file of a chunk that exits 0 done at "uploaded", with its bytes as progress', async () => {
    stubCli();
    const files = cardFiles(2);

    const results = await exportAll(files);

    expect(results.map((r) => [r.file, r.status, r.location])).toEqual(files.map((f) => [f, 'done', 'uploaded']));
    expect(ctx.progressCalls).toEqual(files.map((f) => [f.size, f.relpath]));
  });

  it('uploads 250 files in 3 invocations of at most 100', async () => {
    const calls = stubCli();
    const files = cardFiles(250);

    const results = await exportAll(files);

    expect(calls.map((c) => pathsOf(c.args).length)).toEqual([100, 100, 50]);
    expect(calls.flatMap((c) => pathsOf(c.args))).toEqual(files.map((f) => f.path));
    expect(results.filter((r) => r.status === 'done')).toHaveLength(250);
  });

  it('fails only the chunk whose invocation exits 1, with its last stderr line, and still runs the next', async () => {
    const calls = stubCli((call, n) =>
      n === 2 ? Promise.reject(new SysError(call.cmd, call.args, 1, 'Uploading...\nError: connect ECONNREFUSED\n\n')) : Promise.resolve(OK),
    );
    const files = cardFiles(250);

    const results = await exportAll(files);

    expect(calls).toHaveLength(3);
    const failed = results.filter((r) => r.status === 'failed');
    expect(failed.map((r) => r.file)).toEqual(files.slice(100, 200));
    expect(new Set(failed.map((r) => r.error))).toEqual(new Set(['Error: connect ECONNREFUSED']));
    expect(results.filter((r) => r.status === 'done').map((r) => r.file)).toEqual([...files.slice(0, 100), ...files.slice(200)]);
    expect(ctx.progressCalls).toHaveLength(150);
  });

  it('fails a chunk whose invocation prints nothing on stderr with the exit code, not the path list', async () => {
    stubCli((call) => Promise.reject(new SysError(call.cmd, call.args, 2, '')));

    const results = await exportAll(cardFiles(2));

    expect(results.map((r) => r.error)).toEqual(['immich upload exited with code 2', 'immich upload exited with code 2']);
  });

  it('runs one invocation per rendered album, each with its --album-name', async () => {
    const calls = stubCli();
    const files = cardFiles(3);
    const nextDay = { ...TAKEN, day: 24 };
    files[1] = { ...files[1]!, taken: nextDay, taken_at: wallClockToIso(nextDay) };

    const results = await exportAll(files, { album_template: '{date} Trip' });

    expect(calls.map((c) => [c.args.slice(3, 5), pathsOf(c.args)])).toEqual([
      [['--album-name', '2026-10-23 Trip'], [files[0]!.path, files[2]!.path]],
      [['--album-name', '2026-10-24 Trip'], [files[1]!.path]],
    ]);
    expect(results.map((r) => r.status)).toEqual(['done', 'done', 'done']);
  });

  it('uploads a file whose album name cannot be rendered without an album, with a warning', async () => {
    const calls = stubCli();
    const files = cardFiles(2);
    delete files[1]!.taken;
    delete files[1]!.taken_at;

    await exportAll(files, { album_template: '{date}' });

    expect(calls.map((c) => c.args.includes('--album-name'))).toEqual([true, false]);
    expect(pathsOf(calls[1]!.args)).toEqual([files[1]!.path]);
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
  it('runs server-info with the URL and key in the environment and answers its first line', async () => {
    const calls = stubCli(() => Promise.resolve({ ...OK, stdout: '\nServer Info (via tom@example.com)\n  Version: 2.3.1\n' }));

    expect(await exporterWith().test!()).toEqual({ ok: true, message: 'Server Info (via tom@example.com)' });
    expect(calls).toStrictEqual([{ cmd: 'immich', args: ['server-info'], opts: { env: CLI_ENV } }]);
  });

  it('says the CLI is reachable when server-info prints nothing', async () => {
    stubCli();
    expect(await exporterWith().test!()).toEqual({ ok: true, message: 'immich CLI reachable' });
  });

  it('is not ok with the last stderr line when server-info fails', async () => {
    stubCli((call) => Promise.reject(new SysError(call.cmd, call.args, 1, 'Error: Invalid API key\n')));
    expect(await exporterWith().test!()).toEqual({ ok: false, message: 'Error: Invalid API key' });
  });

  it('is not ok with the error message when the command cannot run at all', async () => {
    stubCli(() => Promise.reject(new Error('spawn immich ENOENT')));
    expect(await exporterWith().test!()).toEqual({ ok: false, message: 'spawn immich ENOENT' });
  });
});
