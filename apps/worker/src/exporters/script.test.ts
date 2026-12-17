import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { EarlierResult, FileResult, MediaFile } from '@aim/core/plugins';
import { configDirOf } from '@aim/core/platform';
import { AppSettingsSchema } from '@aim/core/settings';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { PluginRegistry } from '../plugins/registry.ts';
import { setStreamRunner, SysError } from '../sys.ts';
import { idempotencyKey } from './manifest-data.ts';
import type { JobManifest } from './manifest-data.ts';
import { ScriptConfigSchema, hookProblem, outsideProblem, scriptEnv, scriptExporter, scriptsDir, scriptsFolderText, setScriptPlatform } from './script.ts';

const MTIME = Date.UTC(2026, 9, 23, 14, 30, 12);
const files: MediaFile[] = [1, 2, 3].map((n) => ({
  path: `/card/DSC0000${n}.JPG`,
  relpath: `DCIM/100MSDCF/DSC0000${n}.JPG`,
  size: n * 100,
  mtime: MTIME,
  kind: 'photo' as const,
  fileRowId: n,
}));
const [first, second, third] = files as [MediaFile, MediaFile, MediaFile];

let configDir: string;
let scripts: string;
const contexts: TestExportContext[] = [];

beforeEach(async () => {
  configDir = await mkdtemp(path.join(tmpdir(), 'aim-script-'));
  scripts = path.join(configDir, 'scripts');
  await mkdir(scripts, { recursive: true });
  vi.stubEnv('AIM_CONFIG_DIR', configDir);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  setStreamRunner(null);
  await Promise.all(contexts.splice(0).map((c) => c.cleanup()));
  await rm(configDir, { recursive: true, force: true });
});

const contextOf = (opts: Parameters<typeof makeTestContext>[0] = {}): TestExportContext => {
  const ctx = makeTestContext(opts);
  contexts.push(ctx);
  return ctx;
};
const addScript = async (name: string, source: string, mode?: number): Promise<void> => {
  const file = path.join(scripts, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, source);
  if (mode !== undefined) await chmod(file, mode);
};
const instance = (script: string, extra: Record<string, unknown> = {}) =>
  scriptExporter.create('run', { script, timeout_s: 600, ...extra });

async function run(script: string, opts: { ctx?: TestExportContext; list?: MediaFile[]; timeout_s?: number } = {}): Promise<FileResult[]> {
  const results: FileResult[] = [];
  const exporter = instance(script, opts.timeout_s === undefined ? {} : { timeout_s: opts.timeout_s });
  for await (const r of exporter.export(opts.list ?? files, opts.ctx ?? contextOf())) results.push(r);
  return results;
}

const summary = (results: FileResult[]) => results.map((r) => [r.status, r.location, r.error]);

/** Reads stdin whole, then the script's own body. `out(x)` records x as JSON beside the script. */
const PRELUDE = `
import { readFileSync, writeFileSync } from 'node:fs';
const stdin = readFileSync(0, 'utf8');
const manifest = JSON.parse(stdin);
const out = (name, value) => writeFileSync(name, JSON.stringify(value));
`;

describe('the script exporter: what the script is given', () => {
  it('reads the manifest on stdin, the idempotency key in the environment, and runs in the scripts folder', async () => {
    await addScript('record.mjs', `${PRELUDE}out('received.json', { manifest, key: process.env.AIM_IDEMPOTENCY_KEY, cwd: process.cwd() });`);

    const results = await run('record.mjs', { ctx: contextOf({ jobId: 31 }) });

    const received = JSON.parse(await readFile(path.join(scripts, 'received.json'), 'utf8')) as { manifest: JobManifest; key: string; cwd: string };
    expect(received.manifest.job.id).toBe(31);
    expect(received.manifest.files.map((f) => f.relpath)).toEqual(files.map((f) => f.relpath));
    expect(received.key).toBe(idempotencyKey(31, files));
    expect(received.key).toBe(received.manifest.job.idempotency_key);
    expect(await realpath(received.cwd)).toBe(await realpath(scripts));
    expect(results).toHaveLength(3);
  });

  it('runs the hook with a curated environment: the AIM variables it is promised and nothing the worker was started with (R609)', async () => {
    vi.stubEnv('AIM_PASSWORD', 'hunter2');
    vi.stubEnv('AIM_USERNAME', 'admin');
    vi.stubEnv('SOME_API_TOKEN', 'tok-123');
    vi.stubEnv('LC_ALL', 'C');
    await addScript('env.mjs', `${PRELUDE}out('env.json', process.env);`);

    await run('env.mjs', { ctx: contextOf({ jobId: 31 }) });

    const env = JSON.parse(await readFile(path.join(scripts, 'env.json'), 'utf8')) as Record<string, string>;
    expect(env).toMatchObject({
      AIM_CONFIG_DIR: configDir,
      AIM_IDEMPOTENCY_KEY: idempotencyKey(31, files),
      AIM_JOB_ID: '31',
      LC_ALL: 'C',
    });
    expect(env.PATH ?? env.Path).toBeTruthy();
    expect(JSON.stringify(env)).not.toMatch(/hunter2|tok-123/);
    const kept =
      'PATH|HOME|TMPDIR|TEMP|TMP|TZ|LANG|LC_\\w+|SYSTEMROOT|USER|LOGNAME|SHELL|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|CURL_CA_BUNDLE|REQUESTS_CA_BUNDLE|NODE_USE_ENV_PROXY|AIM_PUBLIC_URL|AIM_CONFIG_DIR|AIM_IDEMPOTENCY_KEY|AIM_JOB_ID';
    // Windows itself puts its per-user variables into any process it starts, whatever env it was given.
    const system = process.platform === 'win32' ? '|HOMEDRIVE|HOMEPATH|LOGONSERVER|SYSTEMDRIVE|USERDOMAIN|USERNAME|USERPROFILE|WINDIR|APPDATA|LOCALAPPDATA|COMSPEC|PATHEXT' : '';
    const allowed = new RegExp(`^(?:${kept}${system})$`, 'i');
    expect(Object.keys(env).filter((key) => !allowed.test(key))).toEqual([]);
  });

  it('builds the environment from the kept names, any case, and unsets every other inherited variable', () => {
    const env = scriptEnv(
      { Path: '/bin', HOME: '/h', TZ: 'UTC', LANG: 'C', LC_TIME: 'C', AIM_PASSWORD: 'x', AIM_CONFIG_DIR: '/data', NODE_OPTIONS: '--x', tmp: '/t' },
      'key',
      9,
    );
    expect(env).toEqual({
      AIM_PASSWORD: undefined,
      NODE_OPTIONS: undefined,
      AIM_CONFIG_DIR: '/data',
      AIM_IDEMPOTENCY_KEY: 'key',
      AIM_JOB_ID: '9',
    });
    expect(scriptEnv({}, 'k', 1, 'linux').AIM_CONFIG_DIR).toBe('/config');
    expect(scriptEnv({ ProgramData: 'D:\\PD' }, 'k', 1, 'win32').AIM_CONFIG_DIR).toBe('D:\\PD\\AIM');
  });

  it.each(['win32', 'linux'] as const)('keeps SYSTEMROOT, APPDATA, LOCALAPPDATA, COMSPEC and PATHEXT for a win32 hook only, whatever machine builds it (%s)', (platform) => {
    const env = scriptEnv({ SystemRoot: 'C:/Windows', AppData: 'C:/Users/a/AppData/Roaming', LOCALAPPDATA: 'L', ComSpec: 'cmd.exe', PATHEXT: '.EXE', Other: 'x' }, 'k', 1, platform);
    const windows = platform === 'win32';
    for (const key of ['SystemRoot', 'AppData', 'LOCALAPPDATA', 'ComSpec', 'PATHEXT']) {
      // A kept name is simply not in the answer (it stays inherited); one that is not kept is in it, unset.
      expect(key in env, key).toBe(!windows);
      expect(env[key], key).toBeUndefined();
    }
    expect(env).toHaveProperty('Other', undefined);
  });

  it('keeps the user, the proxy, the CA and the public-URL variables (any case), and still unsets the secrets and NODE_OPTIONS', () => {
    const env = scriptEnv(
      {
        HTTPS_PROXY: 'http://p:3128',
        https_proxy: 'http://p:3128',
        http_proxy: 'http://p:3128',
        NO_PROXY: 'localhost',
        USER: 'aim',
        LOGNAME: 'aim',
        SHELL: '/bin/sh',
        SSL_CERT_FILE: '/ca.pem',
        SSL_CERT_DIR: '/certs',
        NODE_EXTRA_CA_CERTS: '/ca.pem',
        CURL_CA_BUNDLE: '/ca.pem',
        REQUESTS_CA_BUNDLE: '/ca.pem',
        NODE_USE_ENV_PROXY: '1',
        AIM_PUBLIC_URL: 'https://aim.example',
        AIM_PASSWORD: 'x',
        AIM_USERNAME: 'admin',
        NODE_OPTIONS: '--x',
      },
      'key',
      9,
    );
    // Only the names left out of the overlay stay inherited; `toEqual` would not tell an undefined entry from a missing one.
    expect(Object.keys(env).sort()).toEqual(['AIM_CONFIG_DIR', 'AIM_IDEMPOTENCY_KEY', 'AIM_JOB_ID', 'AIM_PASSWORD', 'AIM_USERNAME', 'NODE_OPTIONS']);
    expect(env.AIM_PASSWORD).toBeUndefined();
  });

  it('leaves out an AIM_PUBLIC_URL that is not a full http(s) address, as if it were unset (R792)', () => {
    for (const bad of ['aim.lan:8090', 'ftp://x', 'user:pw@aim.lan', 'https://u:p@aim.lan']) {
      expect(scriptEnv({ AIM_PUBLIC_URL: bad }, 'k', 1).AIM_PUBLIC_URL, bad).toBeUndefined();
      expect(Object.keys(scriptEnv({ AIM_PUBLIC_URL: bad }, 'k', 1)), bad).toContain('AIM_PUBLIC_URL');
    }
    expect(Object.keys(scriptEnv({ AIM_PUBLIC_URL: 'http://aim.lan:8090' }, 'k', 1))).not.toContain('AIM_PUBLIC_URL');
  });

  it('hands a hook the parsed base, never the raw string (R792)', () => {
    expect(scriptEnv({ AIM_PUBLIC_URL: 'http:aim.lan' }, 'k', 1).AIM_PUBLIC_URL).toBe('http://aim.lan');
    expect(scriptEnv({ AIM_PUBLIC_URL: 'HTTPS://Aim.Lan:8443/aim/?x=1' }, 'k', 1).AIM_PUBLIC_URL).toBe('https://aim.lan:8443/aim');
  });

  it('hands a running hook the proxy, user and public URL, and not the credentials', async () => {
    vi.stubEnv('HTTPS_PROXY', 'http://p:3128');
    vi.stubEnv('NODE_USE_ENV_PROXY', '1');
    vi.stubEnv('REQUESTS_CA_BUNDLE', '/ca.pem');
    vi.stubEnv('USER', 'aim');
    vi.stubEnv('AIM_PUBLIC_URL', 'https://aim.example');
    vi.stubEnv('AIM_PASSWORD', 'hunter2');
    vi.stubEnv('AIM_USERNAME', 'admin');
    vi.stubEnv('NODE_OPTIONS', '--no-warnings');
    await addScript('env.mjs', `${PRELUDE}out('env.json', process.env);`);

    await run('env.mjs');

    const env = JSON.parse(await readFile(path.join(scripts, 'env.json'), 'utf8')) as Record<string, string>;
    const upper = Object.fromEntries(Object.entries(env).map(([k, v]) => [k.toUpperCase(), v]));
    expect(upper).toMatchObject({
      HTTPS_PROXY: 'http://p:3128',
      NODE_USE_ENV_PROXY: '1',
      REQUESTS_CA_BUNDLE: '/ca.pem',
      USER: 'aim',
      AIM_PUBLIC_URL: 'https://aim.example',
    });
    expect(Object.keys(upper)).not.toContain('AIM_PASSWORD');
    expect(Object.keys(upper)).not.toContain('AIM_USERNAME');
    expect(Object.keys(upper)).not.toContain('NODE_OPTIONS');
  });

  it('lists what the instances before it reported for each file', async () => {
    await addScript('record.mjs', `${PRELUDE}out('received.json', manifest);`);
    const earlier: EarlierResult = { exporter_id: 'nas', status: 'done', location: '/nas/a.jpg' };

    await run('record.mjs', { ctx: contextOf({ earlierResults: new Map([[1, [earlier]]]) }) });

    const manifest = JSON.parse(await readFile(path.join(scripts, 'received.json'), 'utf8')) as JobManifest;
    expect(manifest.files[0]?.locations).toEqual([earlier]);
  });

  it('runs a script in a subfolder of the scripts folder', async () => {
    await addScript('team/ok.mjs', 'process.exit(0);');
    expect((await run('team/ok.mjs')).map((r) => r.status)).toEqual(['done', 'done', 'done']);
  });
});

describe('the script exporter: how it ended', () => {
  it('marks every file done on exit 0, at script:<name> as the location', async () => {
    await addScript('ok.mjs', 'process.exit(0);');
    const ctx = contextOf();
    const results = await run('ok.mjs', { ctx });
    expect(summary(results)).toEqual(files.map(() => ['done', 'script:ok.mjs', undefined]));
    expect(results.map((r) => r.file)).toEqual(files);
    expect(ctx.progressCalls).toEqual(files.map((f) => [f.size, f.relpath]));
  });

  it('fails every file with the exit code and the last stderr lines on exit 1', async () => {
    await addScript('fail.mjs', `for (let i = 1; i <= 14; i++) console.error('line ' + i); process.exit(1);`);
    const ctx = contextOf();
    const results = await run('fail.mjs', { ctx });

    const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 5}`).join('\n');
    expect(summary(results)).toEqual(files.map(() => ['failed', undefined, `exit 1: ${lines}`]));
    expect(ctx.progressCalls).toEqual([]);
  });

  it('fails with the bare exit code when the script said nothing on stderr', async () => {
    await addScript('quiet.mjs', 'process.exit(7);');
    expect((await run('quiet.mjs')).map((r) => r.error)).toEqual(files.map(() => 'exit 7'));
  });

  it('kills a script that outruns its timeout and fails the files with it', async () => {
    await addScript('hang.mjs', `console.error('waiting'); setTimeout(() => {}, 60000);`);
    const results = await run('hang.mjs', { timeout_s: 2 });
    // Whether Node got to print before the kill depends on the machine's load, so the stderr tail is asserted only as an optional suffix.
    expect(results.map((r) => r.status)).toEqual(files.map(() => 'failed'));
    for (const r of results) expect(r.error).toMatch(/^script timed out after 2 s(?:: waiting)?$/);
  }, 20_000);

  it('gives the stream a note that lands in the job log as a warning: how the hook was ended, what was left running (final review N2)', async () => {
    await addScript('ok.mjs', 'process.exit(0);');
    const ctx = contextOf();
    setStreamRunner(async (_cmd, _args, opts = {}) => {
      opts.onNote?.('The process list could not be read: what it started may be left running.');
      return { code: 0, stderrTail: [] };
    });
    await run('ok.mjs', { ctx });
    expect(ctx.logs).toContain('warn: The process list could not be read: what it started may be left running.');
  });

  it('classifies a timeout and an abort by the error kind, not by its message text', async () => {
    await addScript('ok.mjs', 'process.exit(0);');
    setStreamRunner((cmd, args) => Promise.reject(new SysError(cmd, args, null, 'waiting', 'the clock ran out', 'timeout')));
    expect((await run('ok.mjs', { timeout_s: 7 })).map((r) => r.error)).toEqual(files.map(() => 'script timed out after 7 s: waiting'));
    setStreamRunner((cmd, args) => Promise.reject(new SysError(cmd, args, null, '', 'stopped by the caller', 'aborted')));
    expect((await run('ok.mjs')).map((r) => r.error)).toEqual(files.map(() => 'script aborted'));
    // The old text without the kind is just a failure.
    setStreamRunner((cmd, args) => Promise.reject(new SysError(cmd, args, null, '', `${cmd} timed out after 5ms aborted`)));
    expect((await run('ok.mjs')).every((r) => r.error?.startsWith('could not run the script: '))).toBe(true);
  });

  it('fails the files, naming the cause, for a script that cannot be started', async () => {
    await addScript('ok.mjs', 'process.exit(0);');
    const exporter = instance('ok.mjs');
    await rm(path.join(scripts, 'ok.mjs'));
    const results: FileResult[] = [];
    for await (const r of exporter.export(files, contextOf())) results.push(r);
    expect(results.map((r) => r.error)).toEqual(files.map(() => `No script ok.mjs in ${scripts}`));
  });
});

describe('the script exporter: per-file lines', () => {
  it('reports each file as the script says: a location, skipped, a failure with its error', async () => {
    await addScript(
      'lines.mjs',
      `${PRELUDE}
console.log('starting up');
console.log(JSON.stringify({ relpath: manifest.files[0].relpath, status: 'done', location: 'cloud://one' }));
console.log('{ not json');
console.log(JSON.stringify({ relpath: manifest.files[1].relpath, status: 'skipped', location: 'cloud://two' }));
console.log(JSON.stringify({ relpath: manifest.files[2].relpath, status: 'failed', error: 'quota exceeded' }));`,
    );
    const ctx = contextOf();

    const results = await run('lines.mjs', { ctx });

    expect(summary(results)).toEqual([
      ['done', 'cloud://one', undefined],
      ['skipped', 'cloud://two', undefined],
      ['failed', undefined, 'quota exceeded'],
    ]);
    expect(ctx.progressCalls).toEqual([[first.size, first.relpath], [second.size, second.relpath]]);
  });

  it('gives a line without a location the script\'s, and a failed line without an error one', async () => {
    await addScript(
      'bare.mjs',
      `${PRELUDE}
console.log(JSON.stringify({ relpath: manifest.files[0].relpath, status: 'skipped' }));
console.log(JSON.stringify({ relpath: manifest.files[1].relpath, status: 'failed' }));`,
    );
    const results = await run('bare.mjs');
    expect(summary(results)).toEqual([
      ['skipped', 'script:bare.mjs', undefined],
      ['failed', undefined, 'the script reported a failure'],
      ['done', 'script:bare.mjs', undefined],
    ]);
  });

  it('gives a file no line names the exit code\'s verdict: done on 0, failed on non-zero', async () => {
    const body = `${PRELUDE}console.log(JSON.stringify({ relpath: manifest.files[0].relpath, status: 'skipped', location: 'x://1' }));`;
    await addScript('named-ok.mjs', body);
    await addScript('named-bad.mjs', `${body}console.error('broke'); process.exit(3);`);

    expect(summary(await run('named-ok.mjs'))).toEqual([['skipped', 'x://1', undefined], ['done', 'script:named-ok.mjs', undefined], ['done', 'script:named-ok.mjs', undefined]]);
    expect(summary(await run('named-bad.mjs'))).toEqual([
      ['skipped', 'x://1', undefined],
      ['failed', undefined, 'exit 3: broke'],
      ['failed', undefined, 'exit 3: broke'],
    ]);
  }, 15_000); // two cold Node starts under the lane's load (measured 0.6 s at most)

  it('applies a line without a variant to the original and its derived files, and a line with one to that variant alone', async () => {
    const original: MediaFile = { ...first, fileRowId: 1 };
    const proxy: MediaFile = { ...first, path: '/work/p.mp4', variant: 'proxy', derivedFrom: first.relpath };
    await addScript(
      'variants.mjs',
      `${PRELUDE}
console.log(JSON.stringify({ relpath: ${JSON.stringify(first.relpath)}, status: 'done', location: 'all://' }));
console.log(JSON.stringify({ relpath: ${JSON.stringify(first.relpath)}, variant: 'proxy', status: 'skipped', location: 'proxy://' }));`,
    );
    const results = await run('variants.mjs', { list: [original, proxy] });
    expect(summary(results)).toEqual([['done', 'all://', undefined], ['skipped', 'proxy://', undefined]]);
  });

  it('ignores a line that names no file of the job', async () => {
    await addScript('stray.mjs', `console.log(JSON.stringify({ relpath: 'elsewhere.jpg', status: 'failed', error: 'x' }));`);
    expect((await run('stray.mjs')).map((r) => r.status)).toEqual(['done', 'done', 'done']);
  });
});

describe('the script exporter: cancel', () => {
  it('yields nothing and starts nothing when the job is already cancelled', async () => {
    await addScript('marker.mjs', `import { writeFileSync } from 'node:fs'; writeFileSync('ran', '');`);
    const ctx = contextOf();
    ctx.cancel();
    expect(await run('marker.mjs', { ctx })).toEqual([]);
    expect(existsSync(path.join(scripts, 'ran'))).toBe(false);
  });

  it('kills the script and yields nothing when the job is cancelled while it runs', async () => {
    await addScript('hang.mjs', `import { writeFileSync } from 'node:fs'; writeFileSync('started', ''); setTimeout(() => {}, 60000);`);
    const ctx = contextOf();
    const running = run('hang.mjs', { ctx });
    await vi.waitFor(() => expect(existsSync(path.join(scripts, 'started'))).toBe(true), { timeout: 10_000 });
    ctx.cancel();
    expect(await running).toEqual([]);
  }, 20_000);

  it('an orderly stop (soft) ends the call made for the whole job as a cancel does: one call holds every file, so there is no file to let land', async () => {
    await addScript('hang.mjs', `import { writeFileSync } from 'node:fs'; writeFileSync('started', ''); setTimeout(() => {}, 60000);`);
    const ctx = contextOf();
    const running = run('hang.mjs', { ctx });
    await vi.waitFor(() => expect(existsSync(path.join(scripts, 'started'))).toBe(true), { timeout: 10_000 });
    ctx.interrupt();
    expect(await running).toEqual([]);
  }, 20_000);

  it('stops yielding when cancelled between files', async () => {
    await addScript('ok.mjs', 'process.exit(0);');
    const ctx = contextOf();
    const seen: FileResult[] = [];
    for await (const r of instance('ok.mjs').export(files, ctx)) {
      seen.push(r);
      ctx.cancel();
    }
    expect(seen).toHaveLength(1);
  });

  it('runs nothing for no files', async () => {
    await addScript('marker.mjs', `import { writeFileSync } from 'node:fs'; writeFileSync('ran', '');`);
    expect(await run('marker.mjs', { list: [] })).toEqual([]);
    expect(existsSync(path.join(scripts, 'ran'))).toBe(false);
  });
});

describe('a script outside the scripts folder (R588)', () => {
  const settings = AppSettingsSchema.parse({});

  it.each([['../outside.mjs'], ['team/../../outside.mjs'], ['/etc/passwd'], ['C:\\Windows\\x.bat'], ['\\\\host\\share\\x.bat'], ['..\\outside.mjs']])(
    'is refused at save time, at the job start and by Test: %j',
    async (script) => {
      const type = await scriptExporter.validate?.({ script, timeout_s: 600 }, settings);
      expect(type).toEqual([{ path: 'script', message: expect.stringContaining(scripts) }]);

      const exporter = instance(script);
      expect(await exporter.validate()).toEqual([expect.stringContaining(scripts)]);
      expect(await exporter.test?.()).toEqual({ ok: false, message: expect.stringContaining(scripts) });
    },
  );

  it('is never run: the export fails the files with the reason', async () => {
    await writeFile(path.join(configDir, 'outside.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(path.join(configDir, 'ran'))}, '');`);
    const results = await run('../outside.mjs');
    expect(results.map((r) => r.status)).toEqual(['failed', 'failed', 'failed']);
    expect(results[0]?.error).toContain('..');
    expect(existsSync(path.join(configDir, 'ran'))).toBe(false);
  });

  it('is refused when a folder of the scripts folder is a link that leads out of it (a junction on Windows, which needs no privilege)', async () => {
    const elsewhere = path.join(configDir, 'elsewhere');
    await mkdir(elsewhere);
    await writeFile(path.join(elsewhere, 'real.mjs'), '');
    await symlink(elsewhere, path.join(scripts, 'team'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(outsideProblem('team/real.mjs')).toContain('resolves outside');
    expect(await scriptExporter.validate?.({ script: 'team/real.mjs', timeout_s: 600 }, settings)).toEqual([expect.objectContaining({ path: 'script' })]);
  });

  it.skipIf(process.platform === 'win32')('is refused when it is a symlink in the folder that leads out of it (POSIX only: a file symlink needs a privilege on Windows; the junction case above runs on both)', async () => {
    await writeFile(path.join(configDir, 'real.mjs'), '');
    await symlink(path.join(configDir, 'real.mjs'), path.join(scripts, 'link.mjs'));
    expect(outsideProblem('link.mjs')).toContain('resolves outside');
    expect(await scriptExporter.validate?.({ script: 'link.mjs', timeout_s: 600 }, settings)).toEqual([expect.objectContaining({ path: 'script' })]);
  });

  it('is refused through the registry with the problem at the script field', async () => {
    const registry = new PluginRegistry();
    registry.register(scriptExporter, true);
    expect(await registry.validateInstanceConfig('exporter', 'script', { script: '../x.mjs' }, settings)).toEqual([
      { path: 'script', message: expect.stringContaining('".."') },
    ]);
    expect(await registry.validateInstanceConfig('exporter', 'script', { script: 'x.mjs' }, settings)).toEqual([]);
  });

  it('is allowed, and the file need not exist yet, at save time when it is below the folder', async () => {
    expect(await scriptExporter.validate?.({ script: 'team/later.mjs', timeout_s: 600 }, settings)).toEqual([]);
    expect(outsideProblem('team/later.mjs')).toBeUndefined();
  });
});

describe('the script exporter: validate() and Test', () => {
  it('validate() asks for the file to exist, to be a file, and nothing else about it on Node scripts', async () => {
    await addScript('ok.mjs', '');
    await mkdir(path.join(scripts, 'dir.mjs'));
    expect(await instance('ok.mjs').validate()).toEqual([]);
    expect(await instance('absent.mjs').validate()).toEqual([`No script absent.mjs in ${scripts}`]);
    expect(await instance('dir.mjs').validate()).toEqual(['dir.mjs is not a file']);
  });

  it('Test checks the file and runs nothing', async () => {
    await addScript('marker.mjs', `import { writeFileSync } from 'node:fs'; writeFileSync('ran', '');`);
    expect(await instance('marker.mjs').test?.()).toEqual({ ok: true, message: "Found marker.mjs, which runs under AIM's Node. Nothing was run." });
    expect(await instance('absent.mjs').test?.()).toEqual({ ok: false, message: `No script absent.mjs in ${scripts}` });
    expect(existsSync(path.join(scripts, 'ran'))).toBe(false);
  });

  it('takes photos, videos and audio, makes no local copy, and has a Test button', () => {
    expect(scriptExporter).toMatchObject({ pluginKind: 'exporter', typeId: 'script', displayName: 'Script', supportsTest: true, takes: ['photo', 'video', 'audio'] });
    expect(scriptExporter.producesLocalCopy).toBeUndefined();
  });

  it('keeps the timeout between 10 s and an hour, defaulting to 10 minutes', () => {
    expect(scriptExporter.config.parse({ script: 'a.mjs' })).toMatchObject({ timeout_s: 600 });
    expect([9, 10, 3600, 3601].map((timeout_s) => scriptExporter.config.safeParse({ script: 'a.mjs', timeout_s }).success)).toEqual([false, true, true, false]);
    expect(scriptExporter.config.safeParse({ script: '  ' }).success).toBe(false);
  });

  it("reads the scripts folder from AIM_CONFIG_DIR, and the platform's config folder without it", () => {
    expect(scriptsDir({ AIM_CONFIG_DIR: '/data' })).toBe(path.join('/data', 'scripts'));
    expect(scriptsDir({}, 'linux')).toBe('/config/scripts');
    expect(scriptsDir({ ProgramData: 'D:\\PD' }, 'win32')).toBe('D:\\PD\\AIM\\scripts');
    expect(scriptsDir({})).toBe(path.join(configDirOf({}), 'scripts'));
  });
});

describe.skipIf(process.platform === 'win32')('a script that is not a Node file (POSIX only: a #!/bin/sh file run by its execute bit; Windows runs .mjs, .cjs and .js under Node and an .exe directly, below)', () => {
  it('runs directly when it is executable, with the manifest on stdin', async () => {
    await addScript('direct.sh', `#!/bin/sh\ncat > received.json\necho "{\\"relpath\\":\\"${first.relpath}\\",\\"status\\":\\"skipped\\",\\"location\\":\\"sh://1\\"}"\n`, 0o755);
    const results = await run('direct.sh');
    expect(summary(results)).toEqual([['skipped', 'sh://1', undefined], ['done', 'script:direct.sh', undefined], ['done', 'script:direct.sh', undefined]]);
    expect((JSON.parse(await readFile(path.join(scripts, 'received.json'), 'utf8')) as JobManifest).files).toHaveLength(3);
  });

  it('is refused when it is not executable: by validate() and Test, and the export fails the files', async () => {
    await addScript('plain.sh', '#!/bin/sh\nexit 0\n', 0o644);
    const problem = 'plain.sh is not executable (chmod +x it)';
    expect(await instance('plain.sh').validate()).toEqual([problem]);
    expect(await instance('plain.sh').test?.()).toEqual({ ok: false, message: problem });
    expect((await run('plain.sh')).map((r) => r.error)).toEqual(files.map(() => problem));
  });

  it('fails the files with the exit code and the stderr of a shell script', async () => {
    await addScript('bad.sh', '#!/bin/sh\necho oops >&2\nexit 5\n', 0o755);
    expect((await run('bad.sh')).map((r) => r.error)).toEqual(files.map(() => 'exit 5: oops'));
  });
});

describe('a Node hook, the twin of the POSIX shell hooks (both machines)', () => {
  it('is run with the manifest on stdin, and its result lines are read, whatever the execute bit (the .mjs twin of "runs directly when it is executable")', async () => {
    await addScript(
      'direct.mjs',
      `${PRELUDE}out('received.json', manifest); console.log(JSON.stringify({ relpath: ${JSON.stringify(first.relpath)}, status: 'skipped', location: 'node://1' }));`,
      0o644,
    );
    const results = await run('direct.mjs');
    expect(summary(results)).toEqual([['skipped', 'node://1', undefined], ['done', 'script:direct.mjs', undefined], ['done', 'script:direct.mjs', undefined]]);
    expect((JSON.parse(await readFile(path.join(scripts, 'received.json'), 'utf8')) as JobManifest).files).toHaveLength(3);
  });

  it('fails the files with the exit code and the stderr of the script (the .mjs twin of "fails the files with the exit code and the stderr of a shell script")', async () => {
    await addScript('bad.mjs', "console.error('oops'); process.exit(5);", 0o644);
    expect((await run('bad.mjs')).map((r) => r.error)).toEqual(files.map(() => 'exit 5: oops'));
  });

  it('needs no execute bit to be accepted by validate() and Test (the twin of "is refused when it is not executable")', async () => {
    await addScript('plain.mjs', 'process.exit(0);', 0o644);
    expect(await instance('plain.mjs').validate()).toEqual([]);
    expect(await instance('plain.mjs').test?.()).toEqual({ ok: true, message: "Found plain.mjs, which runs under AIM's Node. Nothing was run." });
  });
});

describe('hook scripts by platform (Task 186, design 5.4)', () => {
  const settings = AppSettingsSchema.parse({});

  afterEach(() => {
    setScriptPlatform(null);
  });

  it('hookProblem: on Windows a script must end .mjs, .cjs, .js or .exe, whatever the case; elsewhere nothing is asked of the name', () => {
    for (const name of ['a.mjs', 'b.CJS', 'dir/c.js', 'd.exe', 'E.Exe']) expect(hookProblem(name, 'win32'), name).toBeUndefined();
    for (const name of ['a.cmd', 'b.BAT', 'c.ps1', 'd.sh', 'e.py', 'noext', 'x.mjs.cmd', 'x.exe.txt']) {
      expect(hookProblem(name, 'win32'), name).toBe(`On Windows a script must be a .mjs, .cjs, .js or .exe file; ${name} is not one`);
    }
    for (const platform of ['linux', 'darwin'] as const) {
      for (const name of ['a.mjs', 'a.cmd', 'b.sh', 'noext']) expect(hookProblem(name, platform), `${platform} ${name}`).toBeUndefined();
    }
  });

  it('refuses a .cmd at save time, in validate(), in Test and in the export, on Windows', async () => {
    setScriptPlatform('win32');
    await addScript('old.cmd', '@echo off');
    const problem = 'On Windows a script must be a .mjs, .cjs, .js or .exe file; old.cmd is not one';
    expect(await scriptExporter.validate?.({ script: 'old.cmd', timeout_s: 600 }, settings)).toEqual([{ path: 'script', message: problem }]);
    expect(await instance('old.cmd').validate()).toEqual([problem]);
    expect(await instance('old.cmd').test?.()).toEqual({ ok: false, message: problem });
    const calls: string[] = [];
    setStreamRunner(async (cmd) => {
      calls.push(cmd);
      return { code: 0, stderrTail: [] };
    });
    expect((await run('old.cmd')).map((r) => [r.status, r.error])).toEqual(files.map(() => ['failed', problem]));
    expect(calls).toEqual([]);
  });

  it('accepts the same name at save time on Linux and macOS (a script there is judged by its execute bit)', async () => {
    for (const platform of ['linux', 'darwin'] as const) {
      setScriptPlatform(platform);
      expect(await scriptExporter.validate?.({ script: 'old.cmd', timeout_s: 600 }, settings), platform).toEqual([]);
    }
  });

  it('on Windows runs a .js under the worker\'s Node and an .exe directly; the execute bit is not asked for', async () => {
    setScriptPlatform('win32');
    await addScript('a.js', '');
    await addScript('b.exe', '', 0o644);
    const calls: Array<[string, string[]]> = [];
    setStreamRunner(async (cmd, args) => {
      calls.push([cmd, args]);
      return { code: 0, stderrTail: [] };
    });
    expect((await run('a.js', { list: [third] })).map((r) => r.status)).toEqual(['done']);
    expect((await run('b.exe', { list: [third] })).map((r) => r.status)).toEqual(['done']);
    expect(calls).toEqual([
      [process.execPath, [path.join(scripts, 'a.js')]],
      [path.join(scripts, 'b.exe'), []],
    ]);
  });

  it('on Linux a file without the execute bit is refused (but not one that runs under Node), even when this machine has no execute bit to give', async () => {
    setScriptPlatform('linux');
    await addScript('plain.sh', '', 0o644);
    await addScript('plain.mjs', '', 0o644);
    expect(await instance('plain.mjs').validate()).toEqual([]);
    // Windows files carry no execute bits, so the refusal is the same there.
    expect(await instance('plain.sh').validate()).toEqual(['plain.sh is not executable (chmod +x it)']);
  });

  it('the Script field names the real scripts folder: /config/scripts on Linux, the platform\'s config folder elsewhere', () => {
    expect(scriptsFolderText({}, 'linux')).toBe('/config/scripts');
    expect(scriptsFolderText({ ProgramData: 'D:\\PD' }, 'win32')).toBe('D:\\PD\\AIM\\scripts');
    expect(scriptsFolderText({ AIM_CONFIG_DIR: '/data' }, 'darwin')).toBe('/data/scripts');
    expect(scriptsFolderText({}, 'darwin')).toBe("the scripts folder in AIM's config folder");
    const description = (ScriptConfigSchema.shape.script.meta() as { description: string }).description;
    // Read when the module loaded, so this test's own AIM_CONFIG_DIR is not in it.
    expect(description).toMatch(/^A file in .*scripts, by its name or its path below that folder$/);
    expect(description).not.toContain('{');
  });
});

describe('a Node script needs no execute bit (R604)', () => {
  it('runs a 0644 .mjs, .cjs and .js under the worker\'s Node', async () => {
    await addScript('a.mjs', 'process.exit(0);', 0o644);
    await addScript('b.cjs', 'process.exit(0);', 0o644);
    await addScript('c.js', 'process.exit(0);', 0o644);
    for (const name of ['a.mjs', 'b.cjs', 'c.js']) {
      expect((await run(name, { list: [third] })).map((r) => r.status)).toEqual(['done']);
    }
  }, 15_000); // three cold Node starts under the lane's load (measured 0.5 s at most)
});
