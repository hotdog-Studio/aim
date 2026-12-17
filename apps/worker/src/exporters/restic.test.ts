import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FileResult, MediaFile } from '@aim/core/plugins';
import { READ_ERROR_PREFIX } from '@aim/core/plugins';
import { AppSettingsSchema } from '@aim/core/settings';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { setRunner, setStreamRunner, SysError } from '../sys.ts';
import { resolveTool, setToolResolver } from '../tools.ts';
import type { RunOptions, RunResult, StreamOptions, StreamResult } from '../sys.ts';
import { BUILTIN_EXPORTERS } from './index.ts';
import {
  BackupLog,
  NOT_INSTALLED,
  ResticConfigSchema,
  RCLONE_REMOTE_REFUSED,
  SFTP_REFUSED,
  STAT_CONCURRENCY,
  USERINFO_REFUSED,
  backupArgs,
  locationProblem,
  quoteForRestic,
  rcloneProgramOption,
  resticEnv,
  resticExporter,
  resticFileKey,
  resticItemPath,
  scrub,
  setCommandExists,
  tagsOf,
  unreadableFiles,
} from './restic.ts';
import type { ResticConfig } from './restic.ts';

/** The ways any folder is allowed on this machine: `*`, and, on Windows only (the desktop app, D144), an unset list in desktop mode. */
const ANY_FOLDER_STUBS = [
  () => vi.stubEnv('AIM_ALLOWED_ROOTS', '*'),
  ...(process.platform === 'win32' ? [() => { vi.stubEnv('AIM_ALLOWED_ROOTS', ''); vi.stubEnv('AIM_DESKTOP', '1'); }] : []),
];

const MTIME = Date.UTC(2026, 9, 23, 14, 30, 12);
const SNAPSHOT = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const PASSWORD = 'correct horse battery staple';

let dir: string;
let files: MediaFile[];
const contexts: TestExportContext[] = [];

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-restic-'));
  files = [];
  for (const n of [1, 2, 3]) {
    const file = path.join(dir, `DSC0000${n}.JPG`);
    await writeFile(file, Buffer.alloc(n * 100, n));
    files.push({ path: file, relpath: `DCIM/100MSDCF/DSC0000${n}.JPG`, size: n * 100, mtime: MTIME, kind: 'photo', fileRowId: n });
  }
  setCommandExists(async () => true);
  vi.stubEnv('AIM_ALLOWED_ROOTS', dir);
});
afterEach(async () => {
  setRunner(null);
  setStreamRunner(null);
  setCommandExists(null);
  setToolResolver(null);
  vi.unstubAllEnvs();
  await Promise.all(contexts.splice(0).map((c) => c.cleanup()));
  await rm(dir, { recursive: true, force: true });
});

const contextOf = (opts: Parameters<typeof makeTestContext>[0] = {}): TestExportContext => {
  const ctx = makeTestContext(opts);
  contexts.push(ctx);
  return ctx;
};
const configOf = (extra: Partial<ResticConfig> = {}): ResticConfig =>
  ResticConfigSchema.parse({ repository: path.join(dir, 'repo'), password: PASSWORD, ...extra });
const json = (message: Record<string, unknown>): string => JSON.stringify(message);
const verbose = (file: MediaFile, action: string): string => json({ message_type: 'verbose_status', action, item: file.path, data_size: file.size });
const summary = (): string => json({ message_type: 'summary', files_new: 3, snapshot_id: SNAPSHOT });

interface StreamCall {
  cmd: string;
  args: string[];
  opts: StreamOptions;
}
interface Script {
  stdout?: string[];
  stderr?: string[];
  code?: number;
  tail?: string[];
  throws?: Error;
}

/** Replaces the streaming runner with one that prints `script`'s lines to the callbacks and ends as it says; the calls are kept. */
function scriptBackup(script: Script): StreamCall[] {
  const calls: StreamCall[] = [];
  setStreamRunner(async (cmd, args, opts = {}): Promise<StreamResult> => {
    calls.push({ cmd, args, opts });
    if (script.throws !== undefined) throw script.throws;
    for (const line of script.stdout ?? []) opts.onStdoutLine?.(line);
    for (const line of script.stderr ?? []) opts.onStderrLine?.(line);
    return { code: script.code ?? 0, stderrTail: script.tail ?? [] };
  });
  return calls;
}

interface RunCall {
  args: string[];
  opts: RunOptions;
}
/** Replaces the runner: each call answers the next entry of `answers` (`code`, `stderr`, or an error to throw). */
function scriptRuns(answers: Array<Partial<RunResult> | Error>): RunCall[] {
  const calls: RunCall[] = [];
  setRunner(async (_cmd, args, opts = {}): Promise<RunResult> => {
    calls.push({ args, opts });
    const answer = answers[calls.length - 1] ?? { code: 0 };
    if (answer instanceof Error) throw answer;
    return { stdout: '', stderr: '', code: 0, ...answer };
  });
  return calls;
}

async function exportFiles(config: ResticConfig, list: MediaFile[] = files, ctx: TestExportContext = contextOf()): Promise<FileResult[]> {
  const results: FileResult[] = [];
  for await (const r of resticExporter.create('t', config).export(list, ctx)) results.push(r);
  return results;
}
const statuses = (results: FileResult[]): string[] => results.map((r) => r.status);

describe('restic config', () => {
  it('accepts a folder, the four backends and nothing else', () => {
    const ok = ['/import/restic', '/mnt/backup repo', 's3:s3.amazonaws.com/bucket', 'b2:bucket:path', 'rest:https://host:8000/repo', 'rclone:remote:path/in/it'];
    for (const repository of ok) expect(ResticConfigSchema.safeParse({ repository, password: 'x' }).success, repository).toBe(true);
    const bad = ['', 'relative/path', 'azure:container:path', 'gs:bucket:/', 'rclone:remote', 'rclone:remote:', 's3:', 'sftp:', 'sftp:host:/srv/restic'];
    for (const repository of bad) expect(ResticConfigSchema.safeParse({ repository, password: 'x' }).success, repository).toBe(false);
  });

  it('refuses sftp: with the reason, and a URL that carries credentials (R627, R628)', () => {
    const message = (repository: string): string | undefined =>
      ResticConfigSchema.safeParse({ repository, password: 'x' }).error?.issues.map((issue) => issue.message).join('; ');
    expect(message('sftp:user@host:/srv/restic')).toBe(SFTP_REFUSED);
    expect(message('sftp:host:/srv/restic')).toContain('use an rclone: repository over an rclone sftp remote');
    expect(message('rest:https://user:pass@host:8000/repo')).toBe(USERINFO_REFUSED);
    expect(message('rest:https://user@host/repo')).toBe(USERINFO_REFUSED);
    expect(message('s3:https://key:secret@host/bucket')).toBe(USERINFO_REFUSED);
    expect(message('rest:https://host:8000/repo')).toBeUndefined();
    // An `@` past the authority is a path or a key, not a login.
    for (const fine of ['rclone:remote:dir//x@y', 's3:s3.amazonaws.com/bucket//x@y', 'rest:https://host/repo//x@y', 'rest:https://host/user@home', 'b2:bucket:path//a@b', 'rclone:nas:photos/me@mail']) {
      expect(message(fine), fine).toBeUndefined();
    }
    expect(locationProblem('sftp:host:/x')).toBe(SFTP_REFUSED);
    expect(locationProblem('rest:https://u:p@host/r')).toBe(USERINFO_REFUSED);
  });

  it('takes rclone:<name>:<path> with a bare remote name and refuses rclone connection strings (C3-01, R105, R115)', () => {
    const message = (repository: string): string | undefined =>
      ResticConfigSchema.safeParse({ repository, password: 'x' }).error?.issues.map((issue) => issue.message).join('; ');
    // A name the rclone exporter takes: word characters, spaces, dots, @, + and -.
    for (const fine of ['rclone:nas:repo', 'rclone:my nas.2:repo/sub', 'rclone:nas:repo,with=odd:chars']) expect(message(fine), fine).toBeUndefined();
    // A connection string overrides options of the stored remote (nas,host=evil.example), or builds a backend on the fly.
    const refused = ['rclone:nas,host=evil.example:repo', 'rclone:nas,env_auth=true:repo', 'rclone::sftp,host=evil.example:repo', 'rclone:nas,x:repo', 'rclone:na=s:repo', 'rclone: nas:repo', 'rclone:-nas:repo'];
    for (const repository of refused) expect(message(repository), repository).toBe(RCLONE_REMOTE_REFUSED);
    expect(locationProblem('rclone:nas,host=evil.example:repo')).toBe(RCLONE_REMOTE_REFUSED);
    expect(locationProblem('rclone:nas:repo')).toBeUndefined();
  });

  it('refuses an rclone connection string at Test and at job start, before any restic call (C3-01)', async () => {
    const calls = scriptRuns([]);
    const config = { repository: 'rclone:nas,host=evil.example:repo', password: PASSWORD } as ResticConfig;
    const tested = await resticExporter.create('t', config).test!();
    expect(tested).toEqual({ ok: false, message: RCLONE_REMOTE_REFUSED });
    expect(await resticExporter.create('t', config).validate(contextOf())).toEqual([RCLONE_REMOTE_REFUSED]);
    expect(await resticExporter.validate!(config, AppSettingsSchema.parse({}))).toEqual([{ path: 'repository', message: RCLONE_REMOTE_REFUSED }]);
    expect(calls).toHaveLength(0);
  });

  describe('the repository field\'s `dir` widget (design 6.5)', () => {
    /** One repository of each shape the exporter documents, besides a folder: the four backends. */
    const URLS = ['s3:s3.amazonaws.com/bucket/restic', 's3:https://minio.example:9000/bucket', 'b2:bucket:path/in/it', 'rest:https://host:8000/repo', 'rest:http://127.0.0.1:8000/', 'rclone:remote:path/in/it'];

    it('is a hint for the page: the descriptor says dir, and nothing else about the field changes', () => {
      const schema = ResticConfigSchema.toJSONSchema({ io: 'input' }) as { properties: Record<string, Record<string, unknown>> };
      expect(schema.properties.repository).toMatchObject({ type: 'string', widget: 'dir', title: 'Repository' });
      expect(schema.properties.repository?.secret).toBeUndefined();
      expect(Object.entries(schema.properties).filter(([, prop]) => prop.widget === 'dir').map(([key]) => key)).toEqual(['repository']);
    });

    it('saves a typed URL of each documented shape unchanged: the schema keeps it, no folder check judges it, the save-time hook adds no problem', async () => {
      for (const repository of URLS) {
        const parsed = ResticConfigSchema.parse({ repository, password: 'x' });
        expect(parsed.repository, repository).toBe(repository);
        expect(locationProblem(repository), repository).toBeUndefined();
        expect(await resticExporter.validate!(parsed, AppSettingsSchema.parse({})), repository).toEqual([]);
      }
    });

    it('is not outside the allowed roots when it is a URL, whatever the roots are', () => {
      vi.stubEnv('AIM_ALLOWED_ROOTS', path.join(dir, 'only-here'));
      for (const repository of URLS) expect(locationProblem(repository), repository).toBeUndefined();
    });

    it('still judges a typed folder as before: inside the allowed roots it is fine, outside it is refused with the same words', async () => {
      const inside = path.join(dir, 'repo');
      const outside = path.join(path.dirname(dir), 'not-allowed-repo');
      expect(locationProblem(inside)).toBeUndefined();
      expect(locationProblem(outside)).toBe('A local repository must be under AIM_ALLOWED_ROOTS');
      expect(await resticExporter.validate!(ResticConfigSchema.parse({ repository: outside, password: 'x' }), AppSettingsSchema.parse({}))).toEqual([
        { path: 'repository', message: 'A local repository must be under AIM_ALLOWED_ROOTS' },
      ]);
    });

    it('still refuses what it refused: sftp:, credentials in the URL and a connection string', () => {
      expect(locationProblem('sftp:host:/srv/restic')).toBe(SFTP_REFUSED);
      expect(locationProblem('rest:https://u:p@host/r')).toBe(USERINFO_REFUSED);
      expect(locationProblem('rclone:nas,host=evil.example:repo')).toBe(RCLONE_REMOTE_REFUSED);
    });
  });

  it('takes an optional REST user and a secret REST password', () => {
    const parsed = ResticConfigSchema.parse({ repository: 'rest:https://host/r', password: 'x', rest_user: 'bob', rest_password: 'pw' });
    expect([parsed.rest_user, parsed.rest_password]).toEqual(['bob', 'pw']);
    const schema = ResticConfigSchema.toJSONSchema({ io: 'input' }) as { properties: Record<string, { secret?: boolean }> };
    expect(schema.properties.rest_password?.secret).toBe(true);
    expect(schema.properties.rest_user?.secret).toBeUndefined();
  });

  it('needs a password and defaults the tags and the init switch', () => {
    expect(ResticConfigSchema.safeParse({ repository: '/import/r' }).success).toBe(false);
    const parsed = ResticConfigSchema.parse({ repository: '/import/r', password: 'x' });
    expect(parsed.tags).toEqual(['job-{job}', '{card}']);
    expect(parsed.init_if_missing).toBe(false);
  });

  it('marks the password secret and refuses a tag with an unknown token', () => {
    const schema = ResticConfigSchema.toJSONSchema({ io: 'input' }) as { properties: Record<string, { secret?: boolean }> };
    expect(schema.properties.password?.secret).toBe(true);
    expect(schema.properties.repository?.secret).toBeUndefined();
    expect(ResticConfigSchema.safeParse({ repository: '/import/r', password: 'x', tags: ['{nope}'] }).success).toBe(false);
  });

  it('is a built-in that takes photos, videos and audio and keeps no local copy', () => {
    expect(BUILTIN_EXPORTERS).toContain(resticExporter);
    expect(resticExporter.typeId).toBe('restic');
    expect(resticExporter.takes).toEqual(['photo', 'video', 'audio']);
    expect(resticExporter.producesLocalCopy).toBeUndefined();
    expect(resticExporter.supportsTest).toBe(true);
  });
});

describe('restic environment and arguments', () => {
  it('puts the repository and password in the environment and unsets inherited RESTIC_ and RCLONE_ settings', () => {
    const env = resticEnv(configOf(), {
      PATH: '/usr/bin',
      RESTIC_PASSWORD_FILE: '/etc/pw',
      RESTIC_REPOSITORY: '/elsewhere',
      RCLONE_DRY_RUN: 'true',
      RCLONE_CONFIG_PASS: 'kept',
      RCLONE_PASSWORD_COMMAND: 'kept',
      AWS_ACCESS_KEY_ID: 'inherited',
      AIM_CONFIG_DIR: '/cfg',
    });
    expect(env.RESTIC_PASSWORD).toBe(PASSWORD);
    expect(env.RESTIC_REPOSITORY).toBe(path.join(dir, 'repo'));
    expect(env.RESTIC_CACHE_DIR).toBe(path.join('/cfg', 'restic-cache'));
    expect(env).toHaveProperty('RESTIC_PASSWORD_FILE', undefined);
    expect(env).toHaveProperty('RCLONE_DRY_RUN', undefined);
    expect(env).not.toHaveProperty('RCLONE_CONFIG_PASS');
    expect(env).not.toHaveProperty('RCLONE_PASSWORD_COMMAND');
    expect(env).not.toHaveProperty('AWS_ACCESS_KEY_ID');
    expect(env).not.toHaveProperty('RCLONE_CONFIG');
  });

  it('hands the REST user and password over in the environment only, and leaves them out when unset or empty', () => {
    const repository = 'rest:https://host/r';
    const env = resticEnv(configOf({ repository, rest_user: 'bob', rest_password: 'rest pw' }), { RESTIC_REST_PASSWORD: 'inherited' });
    expect([env.RESTIC_REST_USERNAME, env.RESTIC_REST_PASSWORD]).toEqual(['bob', 'rest pw']);
    expect(resticEnv(configOf({ repository }), { RESTIC_REST_PASSWORD: 'inherited' })).toHaveProperty('RESTIC_REST_PASSWORD', undefined);
    const empty = resticEnv(configOf({ repository, rest_user: '', rest_password: '' }), {});
    expect(empty).not.toHaveProperty('RESTIC_REST_USERNAME');
    expect(empty).not.toHaveProperty('RESTIC_REST_PASSWORD');
  });

  it('opens a local repository as the resolved path the root check judged, and a remote one as written', () => {
    const messy = `${path.join(dir, 'link')}${path.sep}..${path.sep}repo`;
    expect(resticEnv(configOf({ repository: messy }), {}).RESTIC_REPOSITORY).toBe(path.join(dir, 'repo'));
    expect(resticEnv(configOf({ repository: 's3:s3.amazonaws.com/b/../x' }), {}).RESTIC_REPOSITORY).toBe('s3:s3.amazonaws.com/b/../x');
  });

  it('points an rclone: repository at the worker\'s rclone.conf', () => {
    const env = resticEnv(configOf({ repository: 'rclone:nas:photos' }), { AIM_CONFIG_DIR: '/cfg' });
    expect(env.RCLONE_CONFIG).toBe(path.join('/cfg', 'rclone', 'rclone.conf'));
  });

  it("keeps the cache and the rclone.conf in the platform's config folder when AIM_CONFIG_DIR is not set", () => {
    const linux = resticEnv(configOf({ repository: 'rclone:nas:photos' }), {}, 'linux');
    expect(linux.RESTIC_CACHE_DIR).toBe('/config/restic-cache');
    expect(linux.RCLONE_CONFIG).toBe('/config/rclone/rclone.conf');
    const windows = resticEnv(configOf({ repository: 'rclone:nas:photos' }), { ProgramData: 'D:\\PD' }, 'win32');
    expect(windows.RESTIC_CACHE_DIR).toBe('D:\\PD\\AIM\\restic-cache');
    expect(windows.RCLONE_CONFIG).toBe('D:\\PD\\AIM\\rclone\\rclone.conf');
  });

  it('groups a card\'s snapshots by host, ignores inodes and lists the files on stdin', () => {
    expect(backupArgs('CARD-1', ['a', 'b'])).toEqual([
      'backup', '--json', '--verbose=2', '--host', 'CARD-1', '--group-by', 'host', '--ignore-inode', '--tag', 'a', '--tag', 'b', '--files-from-raw', '-',
    ]);
  });

  it('renders the tags with the first file, drops commas and empties, and keeps each once', () => {
    const ctx = contextOf({ jobId: 7 });
    expect(tagsOf(configOf(), files, ctx)).toEqual(['job-7', 'TEST']);
    expect(tagsOf(configOf({ tags: ['{card}', '{card}', 'a,b', '{job}'] }), files, ctx)).toEqual(['TEST', 'a_b', '7']);
    expect(tagsOf(configOf(), [], ctx)).toEqual([]);
  });

  it('replaces only passwords of four characters or more, so a short one cannot mangle other words', () => {
    expect(scrub('the password is ab and abide', { password: 'ab' })).toBe('the password is ab and abide');
    expect(scrub('abc abc', { password: 'abc', rest_password: 'x' })).toBe('abc abc');
    expect(scrub('401 for abcd and abcde', { password: 'abcd' })).toBe('401 for *** and ***e');
    expect(scrub('rest:https://u:ab@h/r with ab', { password: 'long enough', rest_password: 'ab' })).toBe('rest:https://***@h/r with ab');
  });

  it('scrubs the password and URL credentials from anything shown', () => {
    const config = configOf();
    expect(scrub(`Fatal: ${PASSWORD} for rest:https://user:pw@host/r`, config)).toBe('Fatal: *** for rest:https://***@host/r');
    expect(scrub('401 for bob with rest pw', { password: PASSWORD, rest_password: 'rest pw' })).toBe('401 for bob with ***');
  });
});

describe('restic backup', () => {
  // Every export opens the repository first (`restic cat config`); the default answer is an existing repository. Cases that care script their own.
  beforeEach(() => {
    scriptRuns([]);
  });

  it('turns new files into done and locates each by the short snapshot id and the path', async () => {
    const calls = scriptBackup({ stdout: [...files.map((f) => verbose(f, 'new')), json({ message_type: 'verbose_status', action: 'new', item: dir }), summary()] });
    const results = await exportFiles(configOf());
    expect(statuses(results)).toEqual(['done', 'done', 'done']);
    expect(results.map((r) => r.location)).toEqual(files.map((f) => `01234567:${f.path}`));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toBe('restic');
    // restic's --files-from-raw wants each entry NUL-TERMINATED (a missing last NUL is "trailing zero byte missing").
    const stdin = calls[0]!.opts.stdin as string;
    expect(stdin.endsWith('\0')).toBe(true);
    expect(stdin.split('\0').length - 1).toBe(files.length);
    expect(stdin).toBe(files.map((f) => `${f.path}\0`).join(''));
    expect(calls[0]!.opts.env?.RESTIC_PASSWORD).toBe(PASSWORD);
    expect(calls[0]!.args.join(' ')).not.toContain(PASSWORD);
    expect(calls[0]!.args).toContain('--host');
    expect(calls[0]!.args[calls[0]!.args.indexOf('--host') + 1]).toBe('fake-test');
  });

  it('skips the unchanged files of a second export and keeps a modified one done, at the new snapshot', async () => {
    scriptBackup({ stdout: [verbose(files[0]!, 'unchanged'), verbose(files[1]!, 'modified'), verbose(files[2]!, 'unchanged'), summary()] });
    const results = await exportFiles(configOf());
    expect(statuses(results)).toEqual(['skipped', 'done', 'skipped']);
    for (const r of results) expect(r.location).toMatch(/^01234567:/);
  });

  it('fails a file restic could not read, and the rest of the job still settles (exit 3)', async () => {
    const error = json({ message_type: 'error', error: { message: 'open x: permission denied' }, during: 'archival', item: files[1]!.path });
    scriptBackup({ stdout: [verbose(files[0]!, 'new'), verbose(files[2]!, 'new'), summary()], stderr: [error], code: 3 });
    const results = await exportFiles(configOf());
    expect(statuses(results)).toEqual(['done', 'failed', 'done']);
    expect(results[1]!.error).toBe(`${READ_ERROR_PREFIX}open x: permission denied`);
  });

  it('says what exit 0xC0000135 is when restic could not start (the number stays)', async () => {
    scriptBackup({ stdout: files.map((f) => verbose(f, 'new')), code: 3221225781 });
    const results = await exportFiles(configOf());
    expect(results[0]!.error).toBe('restic backup failed (exit 3221225781: Windows could not start it: a DLL it needs is missing (0xC0000135))');
  });

  it('fails every file with restic\'s last lines when there is no snapshot', async () => {
    scriptBackup({ stdout: files.map((f) => verbose(f, 'new')), code: 1, tail: ['Fatal: unable to create lock in backend'] });
    const results = await exportFiles(configOf());
    expect(statuses(results)).toEqual(['failed', 'failed', 'failed']);
    expect(results[0]!.error).toBe('restic backup failed (exit 1): Fatal: unable to create lock in backend');
  });

  it('fails a file restic said nothing about, and a job whose exit 0 made no snapshot', async () => {
    scriptBackup({ stdout: [verbose(files[0]!, 'new'), verbose(files[1]!, 'new'), summary()] });
    const missing = await exportFiles(configOf());
    expect(statuses(missing)).toEqual(['done', 'done', 'failed']);
    expect(missing[2]!.error).toBe('restic did not report this file');
    scriptBackup({ stdout: files.map((f) => verbose(f, 'new')) });
    const none = await exportFiles(configOf());
    expect(none.every((r) => r.status === 'failed' && r.error === 'restic made no snapshot')).toBe(true);
  });

  it('does not send a file that cannot be read, and fails it as a read error', async () => {
    const gone = files[1]!;
    await rm(gone.path);
    const calls = scriptBackup({ stdout: [verbose(files[0]!, 'new'), verbose(files[2]!, 'new'), summary()] });
    const results = await exportFiles(configOf());
    expect(statuses(results)).toEqual(['done', 'failed', 'done']);
    expect(results[1]!.error).toMatch(new RegExp(`^${READ_ERROR_PREFIX}`));
    expect(calls[0]!.opts.stdin).toBe(`${files[0]!.path}\0${files[2]!.path}\0`);
  });

  it('runs nothing for a job whose files are all unreadable, and for no files: no backup, and not even the repository opened', async () => {
    await Promise.all(files.map((f) => rm(f.path)));
    const calls = scriptBackup({ stdout: [summary()] });
    const runs = scriptRuns([]);
    expect(statuses(await exportFiles(configOf()))).toEqual(['failed', 'failed', 'failed']);
    expect(await exportFiles(configOf(), [])).toEqual([]);
    expect(calls).toHaveLength(0);
    expect(runs.map((c) => c.args.join(' '))).toEqual([]);
  });

  it('stats at most STAT_CONCURRENCY files at once, whatever the size of the job (M-6)', async () => {
    let inFlight = 0;
    let started = 0;
    const releases: Array<() => void> = [];
    // A stat that answers only when released, so the number in flight is exactly what the bound let through.
    const statOf = (() => {
      started += 1;
      inFlight += 1;
      return new Promise((resolve) => {
        releases.push(() => {
          inFlight -= 1;
          resolve({ isFile: () => true });
        });
      });
    }) as unknown as typeof stat;
    const many = Array.from({ length: 40 }, (_, i): MediaFile => ({ ...files[0]!, path: path.join(dir, `many-${i}.JPG`), fileRowId: 100 + i }));
    const release = (): void => releases.splice(0).forEach((fn) => fn());
    const running = unreadableFiles(many, statOf);

    await vi.waitFor(() => expect(started).toBe(STAT_CONCURRENCY));
    // Nothing else starts while the first batch is out; each batch released lets the next in.
    expect(inFlight).toBe(STAT_CONCURRENCY);
    release();
    await vi.waitFor(() => expect(started).toBe(2 * STAT_CONCURRENCY));
    expect(inFlight).toBe(STAT_CONCURRENCY);
    release();
    await vi.waitFor(() => expect(started).toBe(40));
    expect(inFlight).toBe(40 - 2 * STAT_CONCURRENCY);
    release();
    expect(await running).toEqual(Array(40).fill(undefined));
  });

  it('reports restic\'s bytes as deltas that never pass the total, then tops up to the settled files', async () => {
    const status = (bytes: number): string => json({ message_type: 'status', bytes_done: bytes, current_files: [files[0]!.path] });
    scriptBackup({ stdout: [status(100), status(100), status(250), status(9000), ...files.map((f) => verbose(f, 'unchanged')), summary()] });
    const ctx = contextOf();
    await exportFiles(configOf(), files, ctx);
    expect(ctx.progressCalls).toEqual([[100, files[0]!.relpath], [150, files[0]!.relpath], [350, files[0]!.relpath]]);
    expect(ctx.progressCalls.reduce((sum, [bytes]) => sum + bytes, 0)).toBe(600);
  });

  it('reports the bytes of the settled files when restic printed no status', async () => {
    scriptBackup({ stdout: [...files.map((f) => verbose(f, 'new')), summary()] });
    const ctx = contextOf();
    await exportFiles(configOf(), files, ctx);
    expect(ctx.progressCalls.reduce((sum, [bytes]) => sum + bytes, 0)).toBe(600);
  });

  it('ignores lines that are not restic messages', async () => {
    scriptBackup({ stdout: ['open repository', '{broken', '[]', 'null', json({ message_type: 'something_new' }), ...files.map((f) => verbose(f, 'new')), summary()] });
    expect(statuses(await exportFiles(configOf()))).toEqual(['done', 'done', 'done']);
  });

  it('says restic was left out when AIM was installed, in the same place, when the installer left it out', async () => {
    setCommandExists(async () => false);
    setToolResolver({ platform: 'linux', resolve: () => Promise.resolve(undefined), forget: () => undefined, leftOut: () => new Set(['restic']) });
    const calls = scriptBackup({});
    const results = await exportFiles(configOf());
    expect(results.every((r) => r.status === 'failed' && r.error === 'restic was left out when AIM was installed')).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('says restic is not installed, without running it', async () => {
    setCommandExists(async () => false);
    const calls = scriptBackup({});
    const results = await exportFiles(configOf());
    expect(results.every((r) => r.status === 'failed' && r.error === NOT_INSTALLED)).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('yields nothing when the job is cancelled while restic runs (the abort ends the child), and a failed start fails the files with the scrubbed reason', async () => {
    const ctx = contextOf();
    setStreamRunner(async (cmd, args, opts) => {
      expect(opts?.signal).toBe(ctx.signal);
      ctx.cancel();
      throw new SysError(cmd, args, null, '', 'restic backup aborted', 'aborted');
    });
    expect(await exportFiles(configOf(), files, ctx)).toEqual([]);
    scriptBackup({ throws: new Error(`boom ${PASSWORD}`) });
    const failed = await exportFiles(configOf());
    expect(failed.map((r) => r.error)).toEqual(Array(3).fill('boom ***'));
  });

  it('an orderly stop (soft) and a cancel both end the snapshot at once, and the job log says the next run reuses what restic already stored (D154)', async () => {
    for (const stop of ['interrupt', 'cancel'] as const) {
      const ctx = contextOf();
      setStreamRunner(async (cmd, args, opts) => {
        expect(opts?.signal).toBe(ctx.signal);
        ctx[stop]();
        expect(opts?.signal?.aborted).toBe(true);
        throw new SysError(cmd, args, null, '', 'restic backup aborted', 'aborted');
      });
      expect(await exportFiles(configOf(), files, ctx)).toEqual([]);
      expect(ctx.logs).toEqual([
        'info: restic was ended by the stop in the middle of its snapshot; what it had already stored stays in the repository, and the next run of this card sends only what is missing',
      ]);
    }
  });

  it('gives the backup stream a note that lands in the job log as a warning: how restic was ended, what was left running (final review N2)', async () => {
    const ctx = contextOf();
    setStreamRunner(async (_cmd, _args, opts = {}): Promise<StreamResult> => {
      opts.onNote?.('The process list could not be read: what it started may be left running.');
      for (const f of files) opts.onStdoutLine?.(verbose(f, 'new'));
      opts.onStdoutLine?.(summary());
      return { code: 0, stderrTail: [] };
    });
    await exportFiles(configOf(), files, ctx);
    expect(ctx.logs).toContain('warn: The process list could not be read: what it started may be left running.');
  });

  it('opens the repository first, and with init_if_missing creates a missing one before the backup (cat config, init, backup)', async () => {
    const order: string[] = [];
    setRunner(async (_cmd, args): Promise<RunResult> => {
      order.push(args.join(' '));
      return { stdout: '', stderr: args[0] === 'cat' ? 'Fatal: repository does not exist' : '', code: args[0] === 'cat' ? 10 : 0 };
    });
    setStreamRunner(async (_cmd, args, opts = {}): Promise<StreamResult> => {
      order.push(args[0]!);
      for (const f of files) opts.onStdoutLine?.(verbose(f, 'new'));
      opts.onStdoutLine?.(summary());
      return { code: 0, stderrTail: [] };
    });
    const results = await exportFiles(configOf({ init_if_missing: true }));
    expect(order).toEqual(['cat config', 'init', 'backup']);
    expect(statuses(results)).toEqual(['done', 'done', 'done']);
  });

  it('opens the repository once per instance per job: the save-time validate, the recheck and the backup share one cat config (M-8)', async () => {
    const runs = scriptRuns([]);
    scriptBackup({ stdout: [...files.map((f) => verbose(f, 'new')), summary()] });
    // The importer creates one exporter per instance per job and calls validate (prepare), validate again (a later instance's recheck) and export on it.
    const exporter = resticExporter.create('t', configOf());
    expect(await exporter.validate()).toEqual([]);
    expect(await exporter.validate()).toEqual([]);
    const results: FileResult[] = [];
    for await (const r of exporter.export(files, contextOf())) results.push(r);
    expect(statuses(results)).toEqual(['done', 'done', 'done']);
    expect(runs.map((c) => c.args.join(' '))).toEqual(['cat config']);
    // The next job creates its own exporter, which opens for itself; Test is always a fresh open.
    expect(await resticExporter.create('t', configOf()).validate()).toEqual([]);
    expect(await exporter.test!()).toEqual({ ok: true, message: 'Opened the repository.' });
    expect(runs.map((c) => c.args.join(' '))).toEqual(['cat config', 'cat config', 'cat config']);
  });

  it('creates a missing repository once for a validate and an export of one job (cat config, init, then backup)', async () => {
    const runs = scriptRuns([{ code: 10, stderr: 'Fatal: repository does not exist' }, { code: 0 }]);
    scriptBackup({ stdout: [...files.map((f) => verbose(f, 'new')), summary()] });
    const exporter = resticExporter.create('t', configOf({ init_if_missing: true }));
    expect(await exporter.validate()).toEqual([]);
    const results: FileResult[] = [];
    for await (const r of exporter.export(files, contextOf())) results.push(r);
    expect(statuses(results)).toEqual(['done', 'done', 'done']);
    expect(runs.map((c) => c.args.join(' '))).toEqual(['cat config', 'init']);
  });

  it('does not remember an open that failed: the next call asks the repository again', async () => {
    const runs = scriptRuns([{ code: 12, stderr: 'Fatal: wrong password' }, { code: 0 }]);
    const exporter = resticExporter.create('t', configOf());
    expect(await exporter.validate()).toEqual(['Wrong password for the repository']);
    expect(await exporter.validate()).toEqual([]);
    expect(runs).toHaveLength(2);
  });

  it("passes the job's cancel to the open and to the init, and a cancel during either ends the export with nothing yielded", async () => {
    const heard: Array<[string, AbortSignal | undefined]> = [];
    setRunner(async (_cmd, args, opts = {}): Promise<RunResult> => {
      heard.push([args[0]!, opts.signal]);
      if (args[0] === 'cat') return { stdout: '', stderr: 'Fatal: repository does not exist', code: 10 };
      // The init never answers by itself: only the job's cancel ends it, as the real runner does for a signal.
      return new Promise<RunResult>((_resolve, reject) => {
        opts.signal?.addEventListener('abort', () => reject(new SysError('restic', args, null, '', 'restic init aborted', 'aborted')), { once: true });
      });
    });
    const backups = scriptBackup({ stdout: [summary()] });
    const ctx = contextOf();
    const running = exportFiles(configOf({ init_if_missing: true }), files, ctx);
    await vi.waitFor(() => expect(heard.map(([name]) => name)).toEqual(['cat', 'init']));
    ctx.cancel();
    expect(await running).toEqual([]);
    expect(heard.map(([, signal]) => signal)).toEqual([ctx.signal, ctx.signal]);
    expect(backups).toHaveLength(0);
  });

  it('fails every file with the missing-repository message, without init or backup, when init_if_missing is off', async () => {
    const runs = scriptRuns([{ code: 10, stderr: 'Fatal: repository does not exist' }]);
    const backups = scriptBackup({ stdout: [summary()] });
    const results = await exportFiles(configOf({ init_if_missing: false }));
    expect(runs.map((c) => c.args)).toEqual([['cat', 'config']]);
    expect(backups).toHaveLength(0);
    expect(statuses(results)).toEqual(['failed', 'failed', 'failed']);
    expect(results[0]!.error).toMatch(/^There is no repository at that location/);
  });

  it('fails every file with the wrong-password reason, without a backup, when the repository will not open', async () => {
    scriptRuns([{ code: 12, stderr: `Fatal: wrong password or no key found (${PASSWORD})` }]);
    const backups = scriptBackup({ stdout: [summary()] });
    const results = await exportFiles(configOf());
    expect(backups).toHaveLength(0);
    expect(results.every((r) => r.status === 'failed' && r.error === 'Wrong password for the repository')).toBe(true);
  });

  it('stops after the first result once the job is cancelled', async () => {
    scriptBackup({ stdout: [...files.map((f) => verbose(f, 'new')), summary()] });
    const ctx = contextOf();
    const seen: FileResult[] = [];
    for await (const r of resticExporter.create('t', configOf()).export(files, ctx)) {
      seen.push(r);
      ctx.cancel();
    }
    expect(seen).toHaveLength(1);
  });
});

/**
 * restic's `SplitShellStrings` (internal/backend/shell_split.go), ported line for line: the splitter every `rclone.program` value goes
 * through. A quote mark that does not follow a backslash opens or closes a quoted run and is itself a separator; outside quotes a
 * backslash and any Unicode white space separate; inside quotes nothing does. Throws where restic would.
 */
function resticSplit(data: string): string[] {
  let quote = '';
  let lastChar = '';
  const isSplitChar = (c: string): boolean => {
    if (lastChar !== '\\') {
      if (quote !== '' && c === quote) {
        quote = '';
        return true;
      }
      if (quote === '' && (c === '"' || c === "'")) {
        quote = c;
        return true;
      }
    }
    lastChar = c;
    if (quote !== '') return false;
    return c === '\\' || /\s/u.test(c);
  };
  const fields: string[] = [];
  let start = -1;
  let at = 0;
  for (const c of data) {
    if (isSplitChar(c)) {
      if (start >= 0) {
        fields.push(data.slice(start, at));
        start = -1;
      }
    } else if (start === -1) {
      start = at;
    }
    at += c.length;
  }
  if (start >= 0) fields.push(data.slice(start));
  if (quote !== '') throw new Error('quoted string not terminated');
  if (fields.length === 0) throw new Error('command string is empty');
  return fields;
}

/**
 * How restic's `-o` flag (a pflag string-slice) reads its argument before anything else: one line of CSV, Go's encoding/csv with its
 * defaults. A field is bare (no quote mark in it) or quoted, a quote mark inside a quoted field is doubled, a comma separates, nothing
 * may follow the closing quote but a comma or the end. Throws where Go's reader does (`bare " in non-quoted-field`).
 */
function csvRecord(line: string): string[] {
  const fields: string[] = [];
  let at = 0;
  for (;;) {
    const [field, end] = line[at] === '"' ? csvQuotedField(line, at + 1) : csvBareField(line, at);
    fields.push(field);
    if (end >= line.length) return fields;
    at = end + 1;
  }
}

/** A field that opens with a quote mark at `at - 1`: its text and where it ends (a comma or the end of the line follows). */
function csvQuotedField(line: string, at: number): [string, number] {
  let field = '';
  let from = at;
  for (;;) {
    const next = line.indexOf('"', from);
    if (next === -1) throw new Error('extraneous or missing " in quoted-field');
    field += line.slice(from, next);
    if (line[next + 1] !== '"') {
      if (next + 1 < line.length && line[next + 1] !== ',') throw new Error('extraneous or missing " in quoted-field');
      return [field, next + 1];
    }
    field += '"';
    from = next + 2;
  }
}

/** A field with no quote marks in it, from `at` to the next comma or the end of the line. */
function csvBareField(line: string, at: number): [string, number] {
  const comma = line.indexOf(',', at);
  const field = line.slice(at, comma === -1 ? undefined : comma);
  if (field.includes('"')) throw new Error('bare " in non-quoted-field');
  return [field, at + field.length];
}

describe('rcloneProgramOption: the argument after -o as restic reads it, both layers (Task 186)', () => {
  const paths = [
    '/usr/local/bin/rclone',
    '/opt/my tools/rclone',
    '/data/a,b c/rclone',
    '/data/say "hi"/rclone',
    "/data/it's/rclone",
    'C:\\ProgramData\\AIM\\tools\\rclone.exe',
    'C:\\Program Files\\AIM tools\\rclone.exe',
  ];

  it('is one CSV field holding rclone.program= and a value restic then splits back to exactly the path', () => {
    for (const file of paths) {
      const option = rcloneProgramOption(file);
      expect(option, file).toBeDefined();
      const fields = csvRecord(option!);
      expect(fields, file).toHaveLength(1);
      expect(fields[0]!.startsWith('rclone.program='), file).toBe(true);
      expect(resticSplit(fields[0]!.slice('rclone.program='.length)), file).toEqual([file]);
    }
  });

  it('is what the real restic refused as written before: the shell-quoted value alone is not a CSV field', () => {
    expect(() => csvRecord(`rclone.program=${quoteForRestic('/opt/my tools/rclone')}`)).toThrow('bare " in non-quoted-field');
  });

  it('is undefined where quoteForRestic is', () => {
    expect(rcloneProgramOption('/data/it\'s "x"/rclone')).toBeUndefined();
    expect(rcloneProgramOption('/data/odd\\')).toBeUndefined();
  });
});

describe('quoteForRestic: the rclone path as restic splits it (Task 186)', () => {
  const samples = [
    '/usr/local/bin/rclone',
    '/opt/my tools/rclone',
    '/opt/aim/tools/rclone-v1.68/bin/rclone',
    '/data/tab\there/rclone',
    '/data/tools\u00a0nb/rclone',
    "/data/it's/rclone",
    '/data/say "hi"/rclone',
    'C:\\ProgramData\\AIM\\tools\\rclone.exe',
    'C:\\Program Files\\AIM tools\\rclone\\rclone.exe',
    '\\\\nas\\share\\tools\\rclone.exe',
    'D:\\tools\\it\'s\\rclone.exe',
    '/weird/a\\b c/rclone',
  ];

  it('is a path restic gets back whole, whatever it holds: spaces, tabs, other white space, backslashes and one kind of quote mark', () => {
    for (const sample of samples) {
      const quoted = quoteForRestic(sample);
      expect(quoted, sample).toBeDefined();
      expect(resticSplit(quoted!), sample).toEqual([sample]);
    }
  });

  it('a path left bare would not survive (the splitter\'s own rules, so the quoting is not decoration)', () => {
    expect(resticSplit('/opt/my tools/rclone')).toEqual(['/opt/my', 'tools/rclone']);
    expect(resticSplit('C:\\ProgramData\\AIM\\tools\\rclone.exe')).toEqual(['C:', 'ProgramData', 'AIM', 'tools', 'rclone.exe']);
  });

  it('wraps in double quotes, in single quotes when the path holds a double quote', () => {
    expect(quoteForRestic('/opt/my tools/rclone')).toBe('"/opt/my tools/rclone"');
    expect(quoteForRestic('C:\\Program Files\\rclone\\rclone.exe')).toBe('"C:\\Program Files\\rclone\\rclone.exe"');
    expect(quoteForRestic('/data/say "hi"/rclone')).toBe("'/data/say \"hi\"/rclone'");
  });

  it('is undefined for a path restic cannot be given: both kinds of quote mark in it, or a trailing backslash (it would escape the closing quote)', () => {
    expect(quoteForRestic('/data/it\'s "x"/rclone')).toBeUndefined();
    expect(quoteForRestic('/data/odd\\')).toBeUndefined();
    expect(quoteForRestic('')).toBeUndefined();
  });

  it('is undefined for a path with a line break in it: the CSV layer of -o reads by line (ledger 277)', () => {
    for (const odd of ['/data/a' + String.fromCodePoint(10) + 'b/rclone', '/data/a' + String.fromCodePoint(13) + '/rclone', 'C:/a' + String.fromCodePoint(13, 10) + 'b/rclone.exe']) {
      expect(quoteForRestic(odd), JSON.stringify(odd)).toBeUndefined();
      expect(rcloneProgramOption(odd), JSON.stringify(odd)).toBeUndefined();
    }
  });
});

describe('the rclone that restic starts is the one AIM resolved (Task 186, design 5.5)', () => {
  const asked: string[] = [];
  const resolveWith = (answer: Awaited<ReturnType<typeof resolveTool>>, platform: 'linux' | 'win32' = 'linux'): void => {
    asked.length = 0;
    setToolResolver({
      platform,
      resolve: (name) => {
        asked.push(name);
        return Promise.resolve(answer === undefined ? undefined : { ...answer, name });
      },
      forget: () => undefined,
    });
  };
  const inTools = { name: 'rclone', path: '/opt/aim/tools/rclone', via: 'tools' as const, runnable: true as const };
  const onPath = { name: 'rclone', path: '/usr/bin/rclone', via: 'path' as const, runnable: true as const };
  const OPTION = ['-o', '"rclone.program=""/opt/aim/tools/rclone"""'];

  afterEach(() => {
    setToolResolver(null);
  });

  it('puts -o rclone.program=<quoted path> ahead of the subcommand of every call on an rclone: repository when rclone is in the tools folder', async () => {
    resolveWith(inTools);
    const runs = scriptRuns([{ code: 10 }, { code: 0 }]);
    const backup = scriptBackup({ stdout: [...files.map((f) => verbose(f, 'new')), summary()] });
    const done = await exportFiles(configOf({ repository: 'rclone:nas:photos', init_if_missing: true }));
    expect(runs.map((r) => r.args)).toEqual([[...OPTION, 'cat', 'config'], [...OPTION, 'init']]);
    expect(backup[0]!.args.slice(0, 3)).toEqual([...OPTION, 'backup']);
    expect(statuses(done)).toEqual(['done', 'done', 'done']);
  });

  it('does the same for an rclone fetched into the bundled folder (tools:fetch, D75): restic would not find it on PATH, so it is told the path', async () => {
    const bundled = { name: 'rclone', path: '/opt/aim/tools/rclone', via: 'bundled' as const, runnable: true as const };
    resolveWith(bundled);
    const calls = scriptRuns([{ code: 0 }]);
    expect(await resticExporter.create('t', configOf({ repository: 'rclone:nas:photos' })).validate()).toEqual([]);
    expect(calls[0]!.args).toEqual([...OPTION, 'cat', 'config']);
  });

  it('quotes a tools-folder path with a space or backslashes so restic splits it back to the path', async () => {
    for (const toolPath of ['/opt/my tools/rclone', 'C:\\ProgramData\\AIM\\tools\\rclone.exe', 'C:\\Program Files\\AIM tools\\rclone.exe']) {
      resolveWith({ ...inTools, path: toolPath });
      const calls = scriptRuns([{ code: 0 }]);
      expect(await resticExporter.create('t', configOf({ repository: 'rclone:nas:photos' })).validate()).toEqual([]);
      expect(calls[0]!.args[0]).toBe('-o');
      // Read the way restic reads the flag: one CSV field, then the part after rclone.program= like a shell.
      const [field] = csvRecord(calls[0]!.args[1]!);
      expect(field!.startsWith('rclone.program='), toolPath).toBe(true);
      expect(resticSplit(field!.slice('rclone.program='.length)), toolPath).toEqual([toolPath]);
    }
  });

  it('adds nothing for an rclone found on PATH: restic finds it by itself, as it always did, so the argv is the old one', async () => {
    resolveWith(onPath);
    const calls = scriptRuns([{ code: 0 }]);
    expect(await resticExporter.create('t', configOf({ repository: 'rclone:nas:photos' })).validate()).toEqual([]);
    expect(calls[0]!.args).toEqual(['cat', 'config']);
    const backup = scriptBackup({ stdout: [...files.map((f) => verbose(f, 'new')), summary()] });
    scriptRuns([]);
    await exportFiles(configOf({ repository: 'rclone:nas:photos' }));
    expect(backup[0]!.cmd).toBe('restic');
    expect(backup[0]!.args[0]).toBe('backup');
  });

  it('adds nothing for a local, s3, b2 or rest repository, and does not even look for rclone', async () => {
    resolveWith(inTools);
    for (const repository of [path.join(dir, 'repo'), 's3:s3.amazonaws.com/bucket', 'b2:bucket:path', 'rest:https://host:8000/repo']) {
      const calls = scriptRuns([{ code: 0 }]);
      expect(await resticExporter.create('t', configOf({ repository })).validate()).toEqual([]);
      expect(calls[0]!.args, repository).toEqual(['cat', 'config']);
    }
    expect(asked).toEqual([]);
  });

  it('adds nothing when rclone is nowhere: restic reports its own failure', async () => {
    resolveWith(undefined);
    const calls = scriptRuns([{ code: 1, stderr: 'rclone: not found' }]);
    expect((await resticExporter.create('t', configOf({ repository: 'rclone:nas:photos' })).validate())[0]).toContain('rclone: not found');
    expect(calls[0]!.args).toEqual(['cat', 'config']);
  });

  it.each(['tools', 'path'] as const)('refuses an rclone that is a .cmd shim (found in %s), with the shim message, before restic is run: restic\'s own lookup would run it through a shell', async (via) => {
    resolveWith({ name: 'rclone', path: 'C:\\scoop\\shims\\rclone.cmd', via, runnable: false, reason: 'cmd-shim' }, 'win32');
    const calls = scriptRuns([]);
    const problems = await resticExporter.create('t', configOf({ repository: 'rclone:nas:photos' })).validate();
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('rclone was found at C:\\scoop\\shims\\rclone.cmd, but it is a .cmd shim AIM cannot run.');
    expect(calls).toEqual([]);
  });

  it('says rclone was left out when AIM was installed for an rclone: repository, before restic is run, and starts restic as before for another repository', async () => {
    setToolResolver({ platform: 'linux', resolve: () => Promise.resolve(undefined), forget: () => undefined, leftOut: () => new Set(['rclone']) });
    const calls = scriptRuns([]);
    expect(await resticExporter.create('t', configOf({ repository: 'rclone:nas:photos' })).validate()).toEqual(['Could not open the repository: rclone was left out when AIM was installed']);
    expect(calls).toEqual([]);
    const local = scriptRuns([{ code: 0 }]);
    expect(await resticExporter.create('t', configOf({ repository: 's3:host/bucket' })).validate()).toEqual([]);
    expect(local[0]!.args).toEqual(['cat', 'config']);
  });

  it('refuses a tools-folder rclone whose path cannot be quoted for restic, saying so, before restic is run', async () => {
    resolveWith({ ...inTools, path: '/data/it\'s "x"/rclone' });
    const calls = scriptRuns([]);
    const problems = await resticExporter.create('t', configOf({ repository: 'rclone:nas:photos' })).validate();
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('cannot be given to restic');
    expect(calls).toEqual([]);
  });
});

describe('restic validate() and test()', () => {
  it('opens the repository with restic cat config, credentials in the environment only', async () => {
    const calls = scriptRuns([{ code: 0 }]);
    expect(await resticExporter.create('t', configOf()).validate()).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(['cat', 'config']);
    expect(calls[0]!.opts.timeoutMs).toBe(30_000);
    expect(calls[0]!.opts.allowNonZero).toBe(true);
    expect(calls[0]!.opts.env?.RESTIC_PASSWORD).toBe(PASSWORD);
    expect(calls[0]!.args.join(' ')).not.toContain(PASSWORD);
  });

  it("hands the job's cancel to the open (30 s) and to the init (120 s) when validate is given the context", async () => {
    const ctx = contextOf();
    const calls = scriptRuns([{ code: 10 }, { code: 0 }]);
    expect(await resticExporter.create('t', configOf({ init_if_missing: true })).validate(ctx)).toEqual([]);
    expect(calls.map((c) => [c.args.join(' '), c.opts.timeoutMs, c.opts.signal === ctx.signal])).toEqual([
      ['cat config', 30_000, true],
      ['init', 120_000, true],
    ]);
  });

  it('fails a wrong password (exit 12, or its message) without echoing the password', async () => {
    scriptRuns([{ code: 12, stderr: `Fatal: wrong password or no key found (${PASSWORD})` }]);
    const problems = await resticExporter.create('t', configOf()).validate();
    expect(problems).toEqual(['Wrong password for the repository']);
    scriptRuns([{ code: 1, stderr: `Fatal: wrong password or no key found (${PASSWORD})` }]);
    expect(await resticExporter.create('t', configOf()).validate()).toEqual(['Wrong password for the repository']);
    scriptRuns([{ code: 1, stderr: `Fatal: unable to open repository at rest:https://u:${PASSWORD}@h/r: no route` }]);
    const other = await resticExporter.create('t', configOf()).validate();
    expect(other[0]).toBe('Could not open the repository: Fatal: unable to open repository at rest:https://***@h/r: no route');
    expect(other.join()).not.toContain(PASSWORD);
  });

  it('reports a missing repository, and creates one only with init_if_missing', async () => {
    const missing = { code: 10, stderr: 'Fatal: repository does not exist: unable to open config file' };
    const without = scriptRuns([missing]);
    const problems = await resticExporter.create('t', configOf()).validate();
    expect(problems[0]).toMatch(/^There is no repository at that location/);
    expect(without).toHaveLength(1);
    const withInit = scriptRuns([missing, { code: 0 }]);
    const config = configOf({ init_if_missing: true });
    expect(await resticExporter.create('t', config).validate()).toEqual([]);
    expect(withInit.map((c) => c.args)).toEqual([['cat', 'config'], ['init']]);
    expect(withInit[1]!.opts.env?.RESTIC_PASSWORD).toBe(PASSWORD);
  });

  it('recognises a missing repository by its message when the exit code is the old 1', async () => {
    scriptRuns([{ code: 1, stderr: 'Fatal: repository does not exist: unable to open config file: stat /x/config: no such file or directory\nIs there a repository at the following location?\n/x' }, { code: 1, stderr: 'Fatal: create repository at /x failed: permission denied' }]);
    const problems = await resticExporter.create('t', configOf({ init_if_missing: true })).validate();
    expect(problems).toEqual(['Could not create the repository: Fatal: create repository at /x failed: permission denied']);
  });

  it('says so when the Test created the repository, and when it only opened it', async () => {
    scriptRuns([{ code: 10 }, { code: 0 }]);
    const created = await resticExporter.create('t', configOf({ init_if_missing: true })).test!();
    expect(created).toEqual({ ok: true, message: 'There was no repository there, so a new one was created.' });
    scriptRuns([{ code: 0 }]);
    expect(await resticExporter.create('t', configOf()).test!()).toEqual({ ok: true, message: 'Opened the repository.' });
    scriptRuns([{ code: 12 }]);
    expect(await resticExporter.create('t', configOf()).test!()).toEqual({ ok: false, message: 'Wrong password for the repository' });
  });

  it('reports a repository that does not answer in time and a restic that cannot start', async () => {
    scriptRuns([new SysError('restic', ['cat', 'config'], null, '', 'restic cat config timed out after 30000ms', 'timeout')]);
    expect(await resticExporter.create('t', configOf()).validate()).toEqual(['Could not open the repository: timed out after 30 s']);
    scriptRuns([new Error('spawn restic ENOENT')]);
    expect(await resticExporter.create('t', configOf()).validate()).toEqual(['Could not open the repository: spawn restic ENOENT']);
  });

  it('says restic was left out when AIM was installed, at validate and test, when the installer left it out', async () => {
    setCommandExists(async () => false);
    setToolResolver({ platform: 'linux', resolve: () => Promise.resolve(undefined), forget: () => undefined, leftOut: () => new Set(['restic']) });
    const calls = scriptRuns([]);
    expect(await resticExporter.create('t', configOf()).validate()).toEqual(['restic was left out when AIM was installed']);
    expect(await resticExporter.create('t', configOf()).test!()).toEqual({ ok: false, message: 'restic was left out when AIM was installed' });
    expect(calls).toHaveLength(0);
  });

  it('says restic is not installed, without running it', async () => {
    setCommandExists(async () => false);
    const calls = scriptRuns([]);
    expect(await resticExporter.create('t', configOf()).validate()).toEqual([NOT_INSTALLED]);
    expect(await resticExporter.create('t', configOf()).test!()).toEqual({ ok: false, message: NOT_INSTALLED });
    expect(calls).toHaveLength(0);
  });

  it('refuses a local repository in the config folder when any folder is allowed', async () => {
    const configDir = path.join(dir, 'cfg');
    await mkdir(configDir, { recursive: true });
    vi.stubEnv('AIM_CONFIG_DIR', configDir);
    for (const stub of ANY_FOLDER_STUBS) {
      stub();
      expect(locationProblem(configDir)).toBe('A local repository must be under AIM_ALLOWED_ROOTS');
      expect(locationProblem(path.join(configDir, 'repo'))).toBe('A local repository must be under AIM_ALLOWED_ROOTS');
      expect(locationProblem(path.join(dir, 'elsewhere', 'repo'))).toBeUndefined();
    }
  });

  it('takes a local repository anywhere when any folder is allowed, and still refuses a "*" beside another entry', () => {
    const elsewhere = path.join(dir, 'elsewhere', 'repo');
    vi.stubEnv('AIM_ALLOWED_ROOTS', '*');
    expect(locationProblem(elsewhere)).toBeUndefined();
    // An unset list is any folder in the desktop app, which is Windows-only.
    if (process.platform === 'win32') {
      vi.stubEnv('AIM_ALLOWED_ROOTS', '');
      vi.stubEnv('AIM_DESKTOP', '1');
      expect(locationProblem(elsewhere)).toBeUndefined();
      vi.stubEnv('AIM_DESKTOP', undefined);
    }
    vi.stubEnv('AIM_ALLOWED_ROOTS', `*${path.delimiter}${path.join(dir, 'allowed')}`);
    expect(locationProblem(elsewhere)).toBe('A local repository must be under AIM_ALLOWED_ROOTS');
    expect(locationProblem(path.join(dir, 'allowed', 'repo'))).toBeUndefined();
  });

  it('refuses a local repository outside the allowed roots before running anything (save time and job start)', async () => {
    vi.stubEnv('AIM_ALLOWED_ROOTS', path.join(dir, 'allowed'));
    const calls = scriptRuns([]);
    const config = configOf({ repository: path.join(dir, 'elsewhere') });
    expect(locationProblem(config.repository)).toBe('A local repository must be under AIM_ALLOWED_ROOTS');
    expect(await resticExporter.validate!(config, AppSettingsSchema.parse({}))).toEqual([{ path: 'repository', message: 'A local repository must be under AIM_ALLOWED_ROOTS' }]);
    expect(await resticExporter.create('t', config).validate()).toEqual(['A local repository must be under AIM_ALLOWED_ROOTS']);
    expect(await resticExporter.create('t', config).test!()).toEqual({ ok: false, message: 'A local repository must be under AIM_ALLOWED_ROOTS' });
    const inside = configOf({ repository: path.join(dir, 'allowed', 'repo') });
    expect(await resticExporter.validate!(inside, AppSettingsSchema.parse({}))).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('refuses an sftp: repository at save time, job start and Test even when the config skipped the schema (R627)', async () => {
    const calls = scriptRuns([]);
    const config = { ...configOf(), repository: 'sftp:host:/srv/restic' };
    expect(await resticExporter.validate!(config, AppSettingsSchema.parse({}))).toEqual([{ path: 'repository', message: SFTP_REFUSED }]);
    expect(await resticExporter.create('t', config).validate()).toEqual([SFTP_REFUSED]);
    expect(await resticExporter.create('t', config).test!()).toEqual({ ok: false, message: SFTP_REFUSED });
    expect(calls).toHaveLength(0);
  });

  it('has nothing to check for a remote repository at save time', async () => {
    expect(await resticExporter.validate!(configOf({ repository: 's3:s3.amazonaws.com/b' }), AppSettingsSchema.parse({}))).toEqual([]);
  });
});

// Task 198: restic's own words on Windows. Measured against restic 0.19.1 on Windows 11 (restic.lane.test.ts proves the same against the real
// program): a `verbose_status` item is a SNAPSHOT path ("/C/Users/me/a.jpg" for C:\Users\me\a.jpg), an `error` item is the native path. The
// first reading took every file for one restic "did not report" and failed the whole job.
describe('restic item paths: the snapshot path of a verdict is the file AIM sent, on either platform', () => {
  const ITEMS: Array<[string, string, string]> = [
    // [what it is, the path AIM sent, the item restic prints for it]
    ['a drive path', String.raw`C:\Users\me\a.jpg`, '/C/Users/me/a.jpg'],
    ['a drive path with a space, a dot and non-ASCII letters', String.raw`D:\My Trip\v1.2\Ünï cödé.JPG`, '/D/My Trip/v1.2/Ünï cödé.JPG'],
    ['a short (8.3) name', String.raw`C:\Users\USER~1\AppData\Local\Temp\a.jpg`, '/C/Users/USER~1/AppData/Local/Temp/a.jpg'],
    ['a drive written in lower case', String.raw`c:\x\a.jpg`, '/c/x/a.jpg'],
    ['a network share', String.raw`\\nas\photos\2026\a.jpg`, String.raw`/\\nas\photos/2026/a.jpg`],
    ['an extended-length path', String.raw`\\?\C:\x\a.jpg`, String.raw`/\\?\C:/x/a.jpg`],
  ];

  it.each(ITEMS)("win32: %s is read back from restic's item", (_what, sent, item) => {
    expect(resticItemPath(item, 'win32')).toBe(sent);
    expect(resticFileKey(resticItemPath(item, 'win32'), 'win32')).toBe(resticFileKey(sent, 'win32'));
  });

  it('win32: the same file in other spellings has one key (case, slashes, an extended prefix) and another file has another', () => {
    const key = resticFileKey(String.raw`C:\Users\Me\a.jpg`, 'win32');
    for (const same of [String.raw`c:\users\me\A.JPG`, 'C:/Users/Me/a.jpg', String.raw`\\?\C:\Users\Me\a.jpg`, String.raw`C:\Users\Me\x\..\a.jpg`]) expect(resticFileKey(same, 'win32')).toBe(key);
    expect(resticFileKey(String.raw`C:\Users\Me\b.jpg`, 'win32')).not.toBe(key);
    expect(resticFileKey(String.raw`D:\Users\Me\a.jpg`, 'win32')).not.toBe(key);
    expect(resticFileKey(String.raw`\\?\UNC\nas\photos\a.jpg`, 'win32')).toBe(resticFileKey(String.raw`\\nas\photos\a.jpg`, 'win32'));
  });

  it('win32: a native item (what an error carries) and a root item are left alone', () => {
    expect(resticItemPath(String.raw`C:\Users\me\a.jpg`, 'win32')).toBe(String.raw`C:\Users\me\a.jpg`);
    expect(resticItemPath('/C/', 'win32')).toBe('C:\\');
    expect(resticItemPath('/C', 'win32')).toBe('C:\\');
    expect(resticItemPath('', 'win32')).toBe('');
  });

  it.each(['linux', 'darwin'] as const)('%s: an item is the path as it was given, and a key is path.resolve of it, as before', (platform) => {
    for (const item of ['/home/me/a.jpg', '/C/Users/me/a.jpg', '/mnt/card/DCIM/a b.jpg']) {
      expect(resticItemPath(item, platform)).toBe(item);
      expect(resticFileKey(item, platform)).toBe(path.resolve(item));
    }
    expect(resticFileKey('/a/b/../c.jpg', platform)).toBe(path.resolve('/a/c.jpg'));
  });

  const logOf = (sent: string[], platform: 'win32' | 'linux', item: (file: string) => string): BackupLog => {
    const log = new BackupLog(() => undefined, platform);
    for (const file of sent) log.feed(JSON.stringify({ message_type: 'verbose_status', action: 'new', item: item(file) }));
    return log;
  };
  const snapshotPath = (file: string): string => `/${file.replace(':', '').replaceAll('\\', '/')}`;

  it('win32: a new file restic printed as a snapshot path is found by the path AIM sent, a folder item is no file, an error item is native', () => {
    const sent = [String.raw`C:\Users\me\a.jpg`, String.raw`C:\Users\me\b c.jpg`];
    const log = logOf(sent, 'win32', snapshotPath);
    log.feed(JSON.stringify({ message_type: 'verbose_status', action: 'new', item: '/C/Users/me/' }));
    log.feed(JSON.stringify({ message_type: 'error', error: { message: 'locked' }, during: 'archival', item: String.raw`C:\Users\me\c.jpg` }));
    expect(sent.map((file) => log.actions.get(log.keyOf(file)))).toEqual(['done', 'done']);
    expect(log.errors.get(log.keyOf(String.raw`C:\Users\me\c.jpg`))).toBe('locked');
    expect(log.actions.get(log.keyOf(String.raw`C:\Users\me\c.jpg`))).toBeUndefined();
  });

  it('win32: the file being read (current_files) is reported by its own path', () => {
    const seen: Array<string | undefined> = [];
    const log = new BackupLog((_bytes, current) => seen.push(current), 'win32');
    log.feed(JSON.stringify({ message_type: 'status', bytes_done: 5, current_files: ['/C/Users/me/a.jpg'] }));
    log.feed(JSON.stringify({ message_type: 'status', bytes_done: 6 }));
    expect(seen).toEqual([String.raw`C:\Users\me\a.jpg`, undefined]);
  });

  it('linux: the item is the path, as before', () => {
    const log = logOf(['/mnt/card/a.jpg'], 'linux', (file) => file);
    expect(log.actions.get(log.keyOf('/mnt/card/a.jpg'))).toBe('done');
    expect(log.actions.size).toBe(1);
  });
});
