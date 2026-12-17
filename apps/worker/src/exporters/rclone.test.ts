import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { FileResult, MediaFile } from '@aim/core/plugins';
import { startWorker } from '../../test/harness.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { freeAddr } from '../../test/helpers/net.ts';
import { startRcloneFixture } from '../../test/helpers/rclone.ts';
import type { RcloneFixture } from '../../test/helpers/rclone.ts';
import { RCLONE_FLAG_ALLOWLIST, isAllowedFlag } from '../rclone/flags.ts';
import type { RcClient } from '../rclone/flags.ts';
import { Rcd, RcloneError } from '../rclone/rcd.ts';
import type { FsInfo, ListItem } from '../rclone/rcd.ts';
import { SharedRcd, rcloneFlags } from '../rclone/shared.ts';
import type { ManagedRcd } from '../rclone/shared.ts';
import { commandExists, SysError } from '../sys.ts';
import { claimedCount, holdClaimsUntilJobEnds, releaseJobClaims } from './claims.ts';
import { BUILTIN_EXPORTERS } from './index.ts';
import { setToolResolver } from '../tools.ts';
import { RcloneConfigSchema, RcloneExport, SIDECAR_COPY_TIMEOUT_MS, destFor, rcloneExporter, setCommandExists, setRcdProvider } from './rclone.ts';

const MTIME = Date.UTC(2026, 9, 23, 14, 30, 12);
/** The card files' mtime as rclone writes a ModTime, with nanoseconds. */
const MTIME_RFC3339 = '2026-10-23T14:30:12.000000000Z';
const HOUR = 3600 * 1000;
/** rclone's ModTimeNotSupported (100 years) as fsinfo's `Precision` in ns. */
const MODTIME_NOT_SUPPORTED_NS = 100 * 365 * 24 * HOUR * 1e6;
const TAKEN = { year: 2026, month: 10, day: 23, hour: 14, minute: 30, second: 12 };
const ARW = 'DCIM/100MSDCF/DSC04512.ARW';
const DATED = '2026/2026-10-23';
const NAME = `${DATED}/DSC04512.ARW`;
const BASE = { remote: 'local', path: '/dst' };
const DST_FS = 'local:/dst';
const NO_RCD = 'No rclone rcd is set up in this process';
const TIMEOUT = 30_000;
/** The info line of a sidecar name another job running now holds (R791). */
const HELD = 'is held by another import running now';

let nextRowId = 1;
const contexts: TestExportContext[] = [];

function context(): TestExportContext {
  const ctx = makeTestContext();
  contexts.push(ctx);
  return ctx;
}

afterEach(async () => {
  setRcdProvider(null);
  setCommandExists(null);
  setToolResolver(null);
  vi.useRealTimers();
  await Promise.all(contexts.splice(0).map((c) => c.cleanup()));
});

/** A card file that exists only as a description: the stand-in rcd never reads it. */
function media(relpath = ARW, size = 1000): MediaFile {
  return { path: `/card/${relpath}`, relpath, size, mtime: MTIME, taken: TAKEN, kind: 'photo', fileRowId: nextRowId++ };
}

interface FakeJob {
  readonly dst: string;
  readonly size: number;
  /** The bytes each unfinished poll moves. */
  readonly step: number;
  unfinished: number;
  bytes: number;
  stopped: boolean;
}

const at = (fs: string, remote: string): string => `${fs}|${remote}`;

/**
 * A stand-in for the rc API: objects on the destination by `<fs>|<remote>` (size, and a modtime
 * that is the card files' unless `modTimes` says otherwise), async copy jobs that answer
 * `job/status` unfinished `polls(dstRemote)` times (moving bytes each time), then land.
 */
class FakeRc implements RcClient {
  remotes = ['local'];
  info: FsInfo = { Name: 'local', Hashes: ['md5', 'sha1'], Precision: 1 };
  /** The `error` every job ends with; '' lets them succeed. */
  jobError = '';
  polls: (dstRemote: string) => number = () => 0;
  /** A destination whose names ignore case (an SMB share, a Windows or macOS disk): `IMG.JPG` and `img.jpg` are one object. */
  caseInsensitive = false;
  /** The `<fs>|<remote>` copies that end unsuccessfully, whatever `jobError` says. */
  readonly failing = new Set<string>();
  readonly objects = new Map<string, number>();
  readonly modTimes = new Map<string, string>();
  readonly jobs = new Map<number, FakeJob>();
  private readonly sizes = new Map<string, number>();
  private nextId = 1;

  readonly ensure = vi.fn<RcClient['ensure']>(async () => undefined);
  readonly listRemotes = vi.fn<RcClient['listRemotes']>(async () => this.remotes);
  readonly fsInfo = vi.fn<RcClient['fsInfo']>(async () => this.info);
  readonly list = vi.fn<RcClient['list']>(async (): Promise<ListItem[]> => []);
  readonly stat = vi.fn<RcClient['stat']>(async (fs, remote) => {
    const size = this.objects.get(this.objectKey(at(fs, remote)));
    const ModTime = this.modTimes.get(at(fs, remote)) ?? MTIME_RFC3339;
    return size === undefined ? null : { Size: size, ModTime, IsDir: false };
  });
  readonly copyFile = vi.fn<ManagedRcd['copyFile']>(async (srcFs, srcRemote, dstFs, dstRemote) => {
    const id = this.nextId++;
    const size = this.sizes.get(at(srcFs, srcRemote)) ?? 0;
    const unfinished = this.polls(dstRemote);
    const step = Math.floor(size / (unfinished + 1));
    this.jobs.set(id, { dst: at(dstFs, dstRemote), size, step, unfinished, bytes: 0, stopped: false });
    return id;
  });
  readonly jobStatus = vi.fn<RcClient['jobStatus']>(async (id) => {
    const job = this.jobs.get(id)!;
    if (job.stopped) return { finished: true, success: false, error: 'context canceled' };
    if (job.unfinished > 0) {
      job.bytes += job.step;
      job.unfinished--;
      return { finished: false, success: false, error: '' };
    }
    if (this.jobError !== '') return { finished: true, success: false, error: this.jobError };
    if (this.failing.has(job.dst)) return { finished: true, success: false, error: 'object not found' };
    job.bytes = job.size;
    this.objects.set(this.objectKey(job.dst), job.size);
    return { finished: true, success: true, error: '' };
  });
  readonly stats = vi.fn<RcClient['stats']>(async (group) => ({ bytes: this.jobs.get(Number(group?.slice(4)))?.bytes ?? 0 }));
  readonly stopJob = vi.fn<RcClient['stopJob']>(async (id) => {
    this.jobs.get(id)!.stopped = true;
  });

  /** The key of the object at `<fs>|<remote>`: folded to lower case on a case-insensitive destination. */
  objectKey(key: string): string {
    return this.caseInsensitive ? key.toLowerCase() : key;
  }

  /** Makes `files` readable by copy jobs. */
  serve(...files: MediaFile[]): this {
    for (const f of files) this.sizes.set(at(path.dirname(f.path), path.basename(f.path)), f.size);
    return this;
  }

  copiedTo(): string[] {
    return this.copyFile.mock.calls.map((c) => c[3]);
  }
}

function installed(fake = new FakeRc()): FakeRc {
  setRcdProvider(() => fake);
  return fake;
}

const exporterFor = (config: Record<string, unknown> = {}) =>
  rcloneExporter.create('nas', RcloneConfigSchema.parse({ ...BASE, ...config }));

async function collect(results: AsyncIterable<FileResult>, onResult?: () => void): Promise<FileResult[]> {
  const out: FileResult[] = [];
  for await (const r of results) {
    out.push(r);
    onResult?.();
  }
  return out;
}

const runExport = (config: Record<string, unknown>, files: MediaFile[], ctx = context()) =>
  collect(exporterFor(config).export(files, ctx));

/** The locations in code-unit order: `.ARW` before `_1.ARW`. */
const byLocation = (results: FileResult[]) => results.map((r) => r.location!).sort((a, b) => (a < b ? -1 : 1));

describe('the rclone config', () => {
  it('is the allowlist pattern of the plan, with the value of a backend option mandatory (R129)', () => {
    expect(RCLONE_FLAG_ALLOWLIST.source).toBe(
      String.raw`^--(s3|drive|b2|sftp|smb|onedrive|azureblob|gcs|webdav|ftp)-[a-z0-9-]+=.*$|^--(fast-list|no-check-dest|ignore-checksum|size-only)$`,
    );
    expect(RCLONE_FLAG_ALLOWLIST.flags).toBe('');
  });

  it('allows backend options as --name=value and the four bare switches, nothing else', () => {
    const allowed = ['--s3-storage-class=GLACIER', '--drive-chunk-size=64M', '--sftp-set-modtime=true', '--fast-list', '--no-check-dest', '--ignore-checksum', '--size-only'];
    const refused = ['--rm-rf', '--delete-after', '--fast-list=1', '--s3', '--S3-storage-class=x', '--config=/etc/x', '-v'];
    expect(allowed.filter((f) => RCLONE_FLAG_ALLOWLIST.test(f))).toEqual(allowed);
    expect(allowed.filter((f) => isAllowedFlag(f))).toEqual(allowed);
    expect(refused.filter((f) => RCLONE_FLAG_ALLOWLIST.test(f) || isAllowedFlag(f))).toEqual([]);
  });

  it('refuses a backend option without =value, which could take the next flag in the shared argv as its value (R129)', () => {
    const bare = ['--sftp-set-modtime', '--s3-storage-class', '--drive-chunk-size'];
    expect(bare.filter((f) => RCLONE_FLAG_ALLOWLIST.test(f) || isAllowedFlag(f))).toEqual([]);
    const issues = RcloneConfigSchema.safeParse({ remote: 'b2', extra_flags: ['--s3-storage-class', '--fast-list'] }).error?.issues;
    expect(issues?.map((i) => [i.path.join('.'), i.message])).toEqual([['extra_flags.0', 'Flag not allowed']]);
    expect(RcloneConfigSchema.safeParse({ remote: 'b2', extra_flags: ['--sftp-set-modtime=true', '--s3-storage-class='] }).success).toBe(true);
  });

  it('gives a flag both off the allowlist and denied one issue', () => {
    const issues = RcloneConfigSchema.safeParse({ remote: 'b2', extra_flags: ['--sftp-ssh', '--fast-list', '--sftp-host'] }).error?.issues;
    expect(issues?.map((i) => [i.path.join('.'), i.message])).toEqual([
      ['extra_flags.0', 'Flag not allowed'],
      ['extra_flags.2', 'Flag not allowed'],
    ]);
  });

  it('refuses the backend options that run a program, which the pattern lets through (R105)', () => {
    const running = [
      "--webdav-bearer-token-command=sh -c 'id > /tmp/x'",
      '--webdav-bearer-token-command=id',
      '--sftp-server-command=/bin/sh',
      '--sftp-ssh=ssh -o ProxyCommand=x',
      '--sftp-ssh=ssh',
    ];
    expect(running.filter((f) => RCLONE_FLAG_ALLOWLIST.test(f))).toEqual(running);
    expect(running.filter((f) => isAllowedFlag(f))).toEqual([]);
    // Only the option name decides: these merely start or end like one that runs a program.
    expect(isAllowedFlag('--sftp-ssh-agent=true')).toBe(true);
    expect(isAllowedFlag('--sftp-command-timeout=1m')).toBe(true);
    expect(isAllowedFlag('--s3-storage-class=x-command')).toBe(true);
    const issues = RcloneConfigSchema.safeParse({ remote: 'b2', extra_flags: ['--fast-list', ...running] }).error?.issues;
    expect(issues?.map((i) => [i.path.join('.'), i.message])).toEqual(running.map((_, i) => [`extra_flags.${i + 1}`, 'Flag not allowed']));
  });

  it('refuses the backend options that point a remote elsewhere or carry a credential (R115)', () => {
    const redirecting = ['--sftp-host=x', '--s3-endpoint=x', '--b2-key=x', '--drive-impersonate=x', '--webdav-url=x', '--sftp-user=x'];
    expect(redirecting.filter((f) => RCLONE_FLAG_ALLOWLIST.test(f))).toEqual(redirecting);
    expect(redirecting.filter((f) => isAllowedFlag(f))).toEqual([]);
    const issues = RcloneConfigSchema.safeParse({ remote: 'b2', extra_flags: redirecting }).error?.issues;
    expect(issues?.map((i) => [i.path.join('.'), i.message])).toEqual(redirecting.map((_, i) => [`extra_flags.${i}`, 'Flag not allowed']));

    // Every denied ending, with and without a value.
    const endings = ['command', 'host', 'url', 'endpoint', 'port', 'user', 'pass', 'password', 'key', 'key-file', 'key-pem', 'token', 'token-url', 'auth-url', 'sas-url', 'account', 'access-key-id', 'secret-access-key', 'service-account-file', 'service-account-credentials', 'shared-credentials-file', 'profile', 'session-token', 'impersonate', 'client-id', 'client-secret'];
    const denied = endings.flatMap((e) => [`--s3-x-${e}`, `--s3-x-${e}=v`]);
    expect(denied.filter((f) => isAllowedFlag(f))).toEqual([]);

    const kept = ['--s3-storage-class=GLACIER', '--drive-chunk-size=64M', '--sftp-set-modtime=false', '--fast-list'];
    expect(kept.filter((f) => isAllowedFlag(f))).toEqual(kept);
    expect(RcloneConfigSchema.safeParse({ remote: 'b2', extra_flags: kept }).success).toBe(true);
    // Only the name's end decides, never a word inside it or the value.
    expect(['--sftp-host-key-algorithms=x', '--s3-sse-kms-key-id=x', '--drive-chunk-size=key'].filter((f) => isAllowedFlag(f))).toHaveLength(3);
  });

  it('defaults transfers, checksum, bwlimit, path and flags, sidecars off, and offers the remotes as options', () => {
    const parsed = RcloneConfigSchema.parse({ remote: 'b2' });
    expect(parsed).toMatchObject({
      remote: 'b2',
      path: '',
      transfers: 4,
      checksum: true,
      bwlimit: '',
      extra_flags: [],
      folder_template: '{YYYY}/{YYYY}-{MM}-{DD}',
      sidecars: false,
    });
    const schema = z.toJSONSchema(RcloneConfigSchema, { io: 'input' }) as {
      properties: Record<string, { options?: string; description?: string }>;
    };
    expect(schema.properties.remote!.options).toBe('rclone/remotes');
    expect(Object.keys(schema.properties)).toContain('sidecars');
    expect(schema.properties.bwlimit!.description).toBe(
      'Bandwidth limit shared by every rclone instance, e.g. 20M or a timetable 08:00,5M 23:00,off',
    );
  });

  it('takes a bandwidth limit as rclone writes one: a rate, upload:download, or a timetable', () => {
    const accepted = ['', 'off', '20M', '1.5G', '512k', '10M:1M', '10M:off', '08:00,5M 23:00,off', 'Sat-10:00,20M', 'Mon-08:00,512k 18:00,10M:1M'];
    expect(accepted.filter((bwlimit) => !RcloneConfigSchema.safeParse({ remote: 'b2', bwlimit }).success)).toEqual([]);
    // rclone takes one day per timetable entry: a range such as Mon-Fri would stop rcd from starting.
    const refused = ['20 MB', 'fast', '20MB', 'M', '-5M', 'off:5M', '24:00,5M', '08:60,5M', '8:00,5M', '08:00 5M', '08:00,5M  23:00,off', 'Sat10:00,5M', 'Mon-Fri-08:00,5M', ' 20 MB '];
    for (const bwlimit of refused) {
      expect(RcloneConfigSchema.safeParse({ remote: 'b2', bwlimit }).error?.issues.map((i) => [i.path.join('.'), i.message])).toEqual([
        ['bwlimit', 'Not a bandwidth limit (e.g. 20M, 10M:1M or 08:00,5M 23:00,off)'],
      ]);
    }
  });

  it('takes a bandwidth limit with spaces around it, which rcd gets trimmed (R108)', () => {
    const padded = [' 20M', '20M ', ' 08:00,5M 23:00,off ', '   '];
    expect(padded.filter((bwlimit) => !RcloneConfigSchema.safeParse({ remote: 'b2', bwlimit }).success)).toEqual([]);
    expect(rcloneFlags([{ id: 'nas', type: 'rclone', name: 'NAS', enabled: true, order: 0, config: { bwlimit: ' 20M' } }]).flags).toEqual(['--bwlimit', '20M']);
  });

  it('refuses a flag off the allowlist, an empty remote and out-of-range transfers', () => {
    const issues = (config: unknown) => RcloneConfigSchema.safeParse(config).error?.issues.map((i) => [i.path.join('.'), i.message]);
    expect(issues({ remote: 'b2', extra_flags: ['--fast-list', '--rm-rf'] })).toEqual([['extra_flags.1', 'Flag not allowed']]);
    expect(issues({ remote: '' })).toEqual([['remote', 'Not a remote name']]);
    expect(issues({ remote: 'b2', transfers: 33 })?.[0]?.[0]).toBe('transfers');
  });

  it('takes a bare remote name, never a connection string or a path (R105)', () => {
    const remote = (name: string) => RcloneConfigSchema.safeParse({ remote: name }).success;
    expect(['local', 'b2', 'nas-sftp', 'my_remote', 'Photos 2026', 'a.b@c+d'].filter(remote)).toHaveLength(6);
    expect(
      [
        ":webdav,url='http://127.0.0.1:1',bearer_token_command='touch /tmp/x'",
        ':local',
        'b2:bucket',
        'sftp,host=evil',
        '-flag',
        ' lead',
        '../x',
        '/etc',
      ].filter(remote),
    ).toEqual([]);
  });
});

describe('rcloneExporter', () => {
  it('is the built-in rclone type, with a connection test', () => {
    expect(rcloneExporter).toMatchObject({ pluginKind: 'exporter', typeId: 'rclone', displayName: 'rclone', supportsTest: true });
    expect(BUILTIN_EXPORTERS).toContain(rcloneExporter);
  });
});

describe('destFor', () => {
  const ctx = makeTestContext();
  afterAll(() => ctx.cleanup());
  const dest = (config: Record<string, unknown>, file = media()) =>
    destFor(RcloneConfigSchema.parse({ remote: 'nas', ...config }), file, ctx);

  it('is the remote and path, and the layout rendered relative to it', () => {
    expect(dest({ path: '/srv/photos' })).toEqual({ dstFs: 'nas:/srv/photos', dstRemote: NAME });
  });

  it('drops trailing slashes from the path but keeps a root', () => {
    expect(dest({ path: 'photos//' }).dstFs).toBe('nas:photos');
    expect(dest({ path: '' }).dstFs).toBe('nas:');
    expect(dest({ path: '/' }).dstFs).toBe('nas:/');
  });

  it('renders the layout options of the folder exporter', () => {
    expect(dest({ lowercase_ext: true, raw_subfolder: 'RAW', split_kind: true }).dstRemote).toBe(`${DATED}/Photos/RAW/DSC04512.arw`);
    expect(dest({ date_source: 'import', folder_template: 'Drone/{YYYY}' }).dstRemote).toMatch(/^Drone\/\d{4}\/DSC04512\.ARW$/);
  });
});

describe('setRcdProvider', () => {
  beforeEach(() => setCommandExists(async () => true));

  it('returns a remover that leaves a later provider in place', async () => {
    const first = new FakeRc();
    const remove = setRcdProvider(() => first);
    const second = installed();
    remove();
    expect(await exporterFor().validate()).toEqual([]);
    expect(second.ensure).toHaveBeenCalled();
    expect(first.ensure).not.toHaveBeenCalled();
  });

  it('returns a remover that takes its own provider out', async () => {
    const remove = setRcdProvider(() => new FakeRc());
    remove();
    expect(await exporterFor().validate()).toEqual([NO_RCD]);
  });
});

describe('export through a stand-in rcd', () => {
  it('copies a file that is not there yet and reports it done and verified', async () => {
    const file = media();
    const fake = installed().serve(file);
    const results = await runExport({}, [file]);
    expect(fake.ensure).toHaveBeenCalled();
    expect(fake.stat).toHaveBeenCalledWith(DST_FS, NAME);
    expect(fake.copyFile).toHaveBeenCalledWith(path.dirname(file.path), 'DSC04512.ARW', DST_FS, NAME, {
      CheckSum: true,
      IgnoreChecksum: false,
      Transfers: 4,
    });
    expect(results).toEqual([{ file, status: 'done', location: `${DST_FS}/${NAME}`, verified: true }]);
  });

  it('passes checksum and transfers to each copy, the hash check off only with checksum off (R104), and no bwlimit (R108)', async () => {
    const file = media();
    const fake = installed().serve(file);
    const [r] = await runExport({ bwlimit: '08:00,5M 23:00,off', checksum: false, transfers: 2 }, [file]);
    const config = fake.copyFile.mock.calls[0]![4];
    expect(config).toStrictEqual({ CheckSum: false, IgnoreChecksum: true, Transfers: 2 });
    expect(config).not.toHaveProperty('BwLimit');
    expect(r).toMatchObject({ status: 'done', verified: false });
  });

  it('marks copies unverified on a destination without hashes, reading fsinfo once per export', async () => {
    const files = [media('DCIM/A.JPG'), media('DCIM/B.JPG'), media('DCIM/C.JPG')];
    const fake = installed().serve(...files);
    fake.info = { Name: 'nas', Hashes: [], Precision: 1 };
    const results = await runExport({}, files);
    expect(results.map((r) => [r.status, r.verified])).toEqual([
      ['done', false],
      ['done', false],
      ['done', false],
    ]);
    expect(fake.fsInfo).toHaveBeenCalledTimes(1);
    expect(fake.fsInfo).toHaveBeenCalledWith(DST_FS);
  });

  it('places the location under a root path without a doubled slash', async () => {
    const file = media();
    installed().serve(file);
    const [r] = await runExport({ path: '' }, [file]);
    expect(r!.location).toBe(`local:${NAME}`);
  });

  it('skips a file of the same size and modtime already at the destination without copying it', async () => {
    const file = media();
    const fake = installed().serve(file);
    fake.objects.set(at(DST_FS, NAME), file.size);
    const results = await runExport({}, [file]);
    expect(results).toEqual([{ file, status: 'skipped', location: `${DST_FS}/${NAME}`, verified: false }]);
    expect(fake.copyFile).not.toHaveBeenCalled();
  });

  it('takes a modtime within a second, or within a coarser precision, as the same file (R106)', async () => {
    const files = [media('DCIM/A.JPG'), media('DCIM/B.JPG')];
    const fake = installed().serve(...files);
    for (const f of files) fake.objects.set(at(DST_FS, `${DATED}/${path.posix.basename(f.relpath)}`), f.size);
    fake.modTimes.set(at(DST_FS, `${DATED}/A.JPG`), new Date(MTIME + 800).toISOString());
    fake.modTimes.set(at(DST_FS, `${DATED}/B.JPG`), new Date(MTIME - 1900).toISOString());
    fake.info = { ...fake.info, Precision: 2e9 };
    expect((await runExport({}, files)).map((r) => r.status)).toEqual(['skipped', 'skipped']);
  });

  it('takes a modtime exactly a second off as the same file and a millisecond more as another, on a fine backend (R106)', async () => {
    const files = [media('DCIM/A.JPG'), media('DCIM/B.JPG')];
    const fake = installed().serve(...files);
    for (const f of files) fake.objects.set(at(DST_FS, `${DATED}/${path.posix.basename(f.relpath)}`), f.size);
    fake.modTimes.set(at(DST_FS, `${DATED}/A.JPG`), new Date(MTIME + 1000).toISOString());
    fake.modTimes.set(at(DST_FS, `${DATED}/B.JPG`), new Date(MTIME - 1001).toISOString());
    const results = await runExport({ transfers: 1 }, files);
    expect(results.map((r) => [r.status, r.location])).toEqual([
      ['skipped', `${DST_FS}/${DATED}/A.JPG`],
      ['done', `${DST_FS}/${DATED}/B_1.JPG`],
    ]);
  });

  it('decides by size alone from a Precision of exactly one hour, and by modtime just below it (R106)', async () => {
    const file = media();
    const fake = installed().serve(file);
    fake.objects.set(at(DST_FS, NAME), file.size);
    fake.modTimes.set(at(DST_FS, NAME), new Date(MTIME + 2 * HOUR).toISOString());
    fake.info = { ...fake.info, Precision: 3600e9 };
    expect(await runExport({}, [file])).toMatchObject([{ status: 'skipped', location: `${DST_FS}/${NAME}` }]);
    fake.info = { ...fake.info, Precision: 3600e9 - 1 };
    expect(await runExport({}, [file])).toMatchObject([{ status: 'done', location: `${DST_FS}/${DATED}/DSC04512_1.ARW` }]);
  });

  it('sends a same-size file of another modtime to the first free _n, which the next run skips (R106)', async () => {
    const file = media();
    const fake = installed().serve(file);
    fake.objects.set(at(DST_FS, NAME), file.size);
    fake.modTimes.set(at(DST_FS, NAME), new Date(MTIME + 2 * HOUR).toISOString());
    const [first] = await runExport({}, [file]);
    expect(first).toMatchObject({ status: 'done', location: `${DST_FS}/${DATED}/DSC04512_1.ARW` });
    const [again] = await runExport({}, [file]);
    expect(again).toMatchObject({ status: 'skipped', location: `${DST_FS}/${DATED}/DSC04512_1.ARW` });
  });

  it('decides by size alone on a backend that keeps no modtimes (R106)', async () => {
    const file = media();
    const fake = installed().serve(file);
    fake.info = { ...fake.info, Precision: MODTIME_NOT_SUPPORTED_NS };
    fake.objects.set(at(DST_FS, NAME), file.size);
    fake.modTimes.set(at(DST_FS, NAME), new Date(MTIME + 2 * HOUR).toISOString());
    expect(await runExport({}, [file])).toMatchObject([{ status: 'skipped', location: `${DST_FS}/${NAME}` }]);
    expect(fake.copyFile).not.toHaveBeenCalled();
  });

  it('sends a different file under a taken name to the first free _n', async () => {
    const file = media();
    const fake = installed().serve(file);
    fake.objects.set(at(DST_FS, NAME), file.size + 1);
    fake.objects.set(at(DST_FS, `${DATED}/DSC04512_1.ARW`), file.size + 2);
    const [r] = await runExport({}, [file]);
    expect(fake.copiedTo()).toEqual([`${DATED}/DSC04512_2.ARW`]);
    expect(r).toMatchObject({ status: 'done', location: `${DST_FS}/${DATED}/DSC04512_2.ARW` });
  });

  it('takes the _n of a directory in the way', async () => {
    const file = media();
    const fake = installed().serve(file);
    fake.stat.mockResolvedValueOnce({ Size: file.size, ModTime: '', IsDir: true });
    await runExport({}, [file]);
    expect(fake.copiedTo()).toEqual([`${DATED}/DSC04512_1.ARW`]);
  });

  it('gives two files that render to one name in one export the name and name_1, and skips both next time', async () => {
    const files = [media('DCIM/100MSDCF/DSC04512.ARW'), media('DCIM/101MSDCF/DSC04512.ARW')];
    installed().serve(...files);
    const names = [`${DST_FS}/${NAME}`, `${DST_FS}/${DATED}/DSC04512_1.ARW`];
    const first = await runExport({}, files);
    expect(first.map((r) => r.status)).toEqual(['done', 'done']);
    expect(byLocation(first)).toEqual(names);
    const again = await runExport({}, files);
    expect(again.map((r) => r.status)).toEqual(['skipped', 'skipped']);
    expect(byLocation(again)).toEqual(names);
  });

  it('gives two files in parallel whose names differ only in case the name and name_1 on a case-insensitive remote, so neither overwrites the other (R789)', async () => {
    const files = [media('DCIM/100MSDCF/IMG_0001.JPG', 1000), media('DCIM/101MSDCF/IMG_0001.jpg', 900)];
    const fake = installed().serve(...files);
    fake.caseInsensitive = true;
    const results = await runExport({ transfers: 2 }, files);
    expect(results.map((r) => r.status)).toEqual(['done', 'done']);
    expect(byLocation(results).map((l) => l.toLowerCase())).toEqual([`${DST_FS}/${DATED}/img_0001.jpg`, `${DST_FS}/${DATED}/img_0001_1.jpg`]);
    // Each done row's location holds its own file's bytes (here: its size), so neither was replaced after it was reported.
    const held = results.map((r) => fake.objects.get(fake.objectKey(at(DST_FS, r.location!.slice(DST_FS.length + 1)))));
    expect(held).toEqual(results.map((r) => r.file.size));
  });

  it('keeps a name another export in the process is writing', async () => {
    const [a, b] = [media(), media('DCIM/101MSDCF/DSC04512.ARW')];
    const fake = installed().serve(a, b);
    fake.polls = (remote) => (remote === NAME ? 2 : 0);
    const [ra, rb] = await Promise.all([runExport({}, [a]), runExport({}, [b])]);
    expect(byLocation([...ra!, ...rb!])).toEqual([`${DST_FS}/${NAME}`, `${DST_FS}/${DATED}/DSC04512_1.ARW`]);
  });

  it("fails a file whose copy job fails, with rclone's error", async () => {
    const file = media();
    const fake = installed().serve(file);
    fake.jobError = 'object not found';
    expect(await runExport({}, [file])).toEqual([{ file, status: 'failed', error: 'object not found' }]);
  });

  it('fails a file whose job ends unsuccessfully without a reason', async () => {
    const file = media();
    const fake = installed().serve(file);
    fake.jobStatus.mockResolvedValueOnce({ finished: true, success: false, error: '' });
    expect(await runExport({}, [file])).toEqual([{ file, status: 'failed', error: 'rclone copy failed' }]);
  });

  it("fails a file whose rc call fails with rclone's message, or says rcd is unreachable", async () => {
    const files = [media('DCIM/A.JPG'), media('DCIM/B.JPG'), media('DCIM/C.JPG')];
    const fake = installed().serve(...files);
    fake.stat.mockRejectedValueOnce(new RcloneError(500, "couldn't connect SSH: connection refused"));
    fake.copyFile.mockRejectedValueOnce(new TypeError('fetch failed'));
    fake.jobStatus.mockRejectedValueOnce(new SyntaxError('Unexpected end of JSON input'));
    const results = await runExport({ transfers: 1 }, files);
    expect(results.map((r) => [r.file.relpath, r.status, r.error])).toEqual([
      ['DCIM/A.JPG', 'failed', "couldn't connect SSH: connection refused"],
      ['DCIM/B.JPG', 'failed', 'rclone rcd unreachable: fetch failed'],
      ['DCIM/C.JPG', 'failed', 'rclone rcd unreachable: Unexpected end of JSON input'],
    ]);
  });

  it('fails a file whose name cannot be rendered with the layout error, for a caller that skipped the schema', async () => {
    const file = media();
    const fake = installed().serve(file);
    // The schema refuses this template (Settings would): the exporter is given it as it was stored.
    const exporter = rcloneExporter.create('nas', { ...RcloneConfigSchema.parse(BASE), folder_template: '{bogus}' });
    const results = await collect(exporter.export([file], context()));
    expect(results).toEqual([{ file, status: 'failed', error: expect.stringContaining('bogus') }]);
    expect(fake.copyFile).not.toHaveBeenCalled();
  });

  it("refuses a template with bad syntax in the config schema, at the template's key", () => {
    const result = RcloneConfigSchema.safeParse({ ...BASE, folder_template: '{bogus}' });
    expect(result.error?.issues.map(({ path, message }) => ({ path, message }))).toEqual([
      { path: ['folder_template'], message: 'Unknown token {bogus}' },
    ]);
  });

  it('fails every file when rcd cannot start or the destination cannot be read', async () => {
    const files = [media('DCIM/A.JPG'), media('DCIM/B.JPG')];
    const fake = installed().serve(...files);
    fake.ensure.mockRejectedValueOnce(new SysError('rclone', ['rcd'], null, '', 'rclone rcd could not start: spawn rclone ENOENT'));
    expect((await runExport({}, files)).map((r) => [r.status, r.error])).toEqual([
      ['failed', 'rclone rcd could not start: spawn rclone ENOENT'],
      ['failed', 'rclone rcd could not start: spawn rclone ENOENT'],
    ]);
    fake.fsInfo.mockRejectedValueOnce(new RcloneError(500, 'didn\'t find section in config file'));
    expect((await runExport({}, files)).map((r) => r.error)).toEqual([
      "didn't find section in config file",
      "didn't find section in config file",
    ]);
    expect(fake.copyFile).not.toHaveBeenCalled();
  });

  it('fails every file when no rcd is set up', async () => {
    const files = [media('DCIM/A.JPG'), media('DCIM/B.JPG')];
    expect((await runExport({}, files)).map((r) => [r.status, r.error])).toEqual([
      ['failed', NO_RCD],
      ['failed', NO_RCD],
    ]);
  });

  it('yields a result for an empty file', async () => {
    const file = media(ARW, 0);
    installed().serve(file);
    expect(await runExport({}, [file])).toMatchObject([{ status: 'done' }]);
  });

  it('feeds the byte deltas of core/stats to progress while a copy runs, and the rest when it lands', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const file = media(ARW, 7000);
    const fake = installed().serve(file);
    fake.polls = () => 6;
    const ctx = context();
    const done = runExport({}, [file], ctx);
    await vi.advanceTimersByTimeAsync(2500);
    expect(await done).toMatchObject([{ status: 'done' }]);
    expect(fake.stats).toHaveBeenCalledWith('job/1');
    expect(ctx.progressCalls.length).toBeGreaterThanOrEqual(3);
    // The first call names the file as its copy starts, with no byte moved; every other moves some.
    expect(ctx.progressCalls[0]).toEqual([0, ARW]);
    expect(ctx.progressCalls.slice(1).every(([n, current]) => n > 0 && current === ARW)).toBe(true);
    expect(ctx.progressCalls.reduce((sum, [n]) => sum + n, 0)).toBe(7000);
  });

  it('keeps sampling when one core/stats call fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const file = media(ARW, 7000);
    const fake = installed().serve(file);
    fake.polls = () => 8;
    fake.stats.mockRejectedValueOnce(new TypeError('fetch failed'));
    const ctx = context();
    const done = runExport({}, [file], ctx);
    await vi.advanceTimersByTimeAsync(4000);
    expect(await done).toMatchObject([{ status: 'done' }]);
    expect(fake.stats.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(ctx.progressCalls.reduce((sum, [n]) => sum + n, 0)).toBe(7000);
  });

  it('stops the copies in flight and yields nothing more once cancelled after the first result', async () => {
    const files = [media('DCIM/SMALL.JPG', 10), media('DCIM/BIG.MP4', 10_000), media('DCIM/LATER.JPG', 10)];
    const fake = installed().serve(...files);
    fake.polls = (remote) => (remote.endsWith('BIG.MP4') ? 1000 : 0);
    // A real stat is a round trip: LATER's answer is held until the cancel has landed (an awaited gate, not a clock: R501).
    const statNow = fake.stat.getMockImplementation()!;
    let cancelLanded!: () => void;
    const afterCancel = new Promise<void>((resolve) => {
      cancelLanded = resolve;
    });
    fake.stat.mockImplementation(async (fs, remote) => {
      if (remote.endsWith('LATER.JPG')) await afterCancel;
      return statNow(fs, remote);
    });
    const ctx = context();
    const results = await collect(exporterFor({ transfers: 2 }).export(files, ctx), () => {
      ctx.cancel();
      cancelLanded();
    });
    expect(results.map((r) => r.file.relpath)).toEqual(['DCIM/SMALL.JPG']);
    expect(fake.stopJob).toHaveBeenCalledWith(2);
    expect(fake.copiedTo().map((r) => path.posix.basename(r))).toEqual(['SMALL.JPG', 'BIG.MP4']);
  });

  describe('an orderly stop (soft) lets the copy in flight land; a cancel and Quit now stop it (D154)', () => {
    /** BIG is in flight when the stop comes (it takes some polls, rcd has it); LATER waits behind it for a transfer slot. */
    async function copying() {
      const files = [media('DCIM/BIG.MP4', 10_000), media('DCIM/LATER.JPG', 10)];
      const fake = installed().serve(...files);
      fake.polls = (remote) => (remote.endsWith('BIG.MP4') ? 6 : 0);
      const ctx = context();
      const done = collect(exporterFor({ transfers: 1 }).export(files, ctx));
      await vi.waitFor(() => expect(fake.copyFile).toHaveBeenCalled());
      return { fake, ctx, done };
    }

    it('a soft stop: the copy in flight finishes and is reported done, the one behind it never starts, and no job is stopped', async () => {
      const { fake, ctx, done } = await copying();
      // The copy names its file as it starts (no byte moved yet), so the stop can tell the supervisor which file it is waiting for (D154).
      await vi.waitFor(() => expect(ctx.progressCalls).toContainEqual([0, 'DCIM/BIG.MP4']));
      ctx.interrupt();
      const results = await done;
      expect(results.map((r) => [path.posix.basename(r.file.relpath), r.status])).toEqual([
        ['BIG.MP4', 'done'],
        ['LATER.JPG', 'failed'],
      ]);
      expect(results[1]).toMatchObject({ error: 'Cancelled', aborted: true });
      // A file that never starts is never named either: nothing of it is being finished.
      expect(ctx.progressCalls.map(([, file]) => file)).not.toContain('DCIM/LATER.JPG');
      expect(fake.stopJob).not.toHaveBeenCalled();
      expect(fake.copiedTo().map((r) => path.posix.basename(r))).toEqual(['BIG.MP4']);
      expect(fake.objects.size).toBe(1);
    });

    it('names a file from the start of its export, before the destination is looked at: the stat of a slow remote is a file being finished (D154)', async () => {
      const file = media('DCIM/SLOW.MP4', 100);
      const fake = installed().serve(file);
      const ctx = context();
      const named: Array<Array<[number, string | undefined]>> = [];
      const statNow = fake.stat.getMockImplementation()!;
      fake.stat.mockImplementation(async (fs, remote) => {
        named.push(ctx.progressCalls.slice());
        return statNow(fs, remote);
      });
      await collect(exporterFor().export([file], ctx));
      expect(named.length).toBeGreaterThanOrEqual(1);
      expect(named.every((calls) => calls[0]?.[0] === 0 && calls[0]?.[1] === 'DCIM/SLOW.MP4')).toBe(true);
    });

    it("a person's cancel stops the copy in flight at once, and nothing is reported", async () => {
      const { fake, ctx, done } = await copying();
      ctx.cancel();
      expect(await done).toEqual([]);
      expect(fake.stopJob).toHaveBeenCalledWith(1);
      expect(fake.objects.size).toBe(0);
    });

    it('Quit now after a soft stop turns it hard: the copy still in flight is stopped', async () => {
      const { fake, ctx, done } = await copying();
      ctx.interrupt();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(fake.stopJob).not.toHaveBeenCalled();
      ctx.cancel();
      expect(await done).toEqual([]);
      expect(fake.stopJob).toHaveBeenCalledWith(1);
    });
  });

  it('stops a long copy within a poll once the job is cancelled', async () => {
    const file = media('DCIM/BIG.MP4', 10_000);
    const fake = installed().serve(file);
    fake.polls = () => 1000;
    const ctx = context();
    const done = runExport({}, [file], ctx);
    await vi.waitFor(() => expect(fake.copyFile).toHaveBeenCalled());
    ctx.cancel();
    expect(await done).toEqual([]);
    expect(fake.stopJob).toHaveBeenCalledWith(1);
  });

  it('gives up on a copy whose job/stop failed once cancelled, rather than waiting it out', async () => {
    const file = media('DCIM/BIG.MP4', 10_000);
    const fake = installed().serve(file);
    // A copy that would run for days, and an rcd that does not stop it.
    fake.polls = () => 1_000_000;
    fake.stopJob.mockRejectedValue(new RcloneError(0, 'rclone rcd did not answer job/stop within 120 s'));
    const ctx = context();
    const done = runExport({}, [file], ctx);
    await vi.waitFor(() => expect(fake.copyFile).toHaveBeenCalled());
    ctx.cancel();
    expect(await done).toEqual([]);
    expect(fake.stopJob).toHaveBeenCalledTimes(1);
    expect(ctx.logs).toEqual(['warn: rclone job 1 was not stopped: rclone rcd did not answer job/stop within 120 s']);
  });

  // `export()` drops every result once the job is cancelled, so these read `RcloneExport.results()` itself.
  describe('a cancel marks the result it ends as aborted (SW-A-06)', () => {
    const rawResults = async (fake: FakeRc, files: MediaFile[], ctx: TestExportContext): Promise<FileResult[]> => {
      const run = new RcloneExport(RcloneConfigSchema.parse({ ...BASE }), ctx, fake);
      try {
        return await collect(run.results(files));
      } finally {
        await run.finish();
      }
    };

    it('a file whose copy had not been looked at when the cancel landed', async () => {
      const file = media('DCIM/ONE.JPG', 10);
      const ctx = context();
      ctx.cancel();
      expect(await rawResults(new FakeRc().serve(file), [file], ctx)).toMatchObject([{ status: 'failed', error: 'Cancelled', aborted: true }]);
    });

    it('a file whose copy a cancel during the stat kept from starting', async () => {
      const file = media('DCIM/ONE.JPG', 10);
      const fake = new FakeRc().serve(file);
      const ctx = context();
      fake.stat.mockImplementation(async () => {
        ctx.cancel();
        return null;
      });
      expect(await rawResults(fake, [file], ctx)).toMatchObject([{ status: 'failed', error: 'Cancelled', aborted: true }]);
      expect(fake.copyFile).not.toHaveBeenCalled();
    });

    it('a cancel during the stat keeps the name it claimed from being held: the claims go back with the export', async () => {
      const file = media('DCIM/ONE.JPG', 10);
      const fake = new FakeRc().serve(file);
      const ctx = context();
      const held = claimedCount();
      fake.stat.mockImplementation(async () => {
        ctx.cancel();
        return null;
      });
      await rawResults(fake, [file], ctx);
      expect(claimedCount()).toBe(held);
    });

    describe('a cancel that lands while the copy is being submitted (final wave, the red lane gate on 77b9439)', () => {
      /** A copyFile that asks rcd (which accepts the job) and then waits for the test before the job id is handed back: the window between "submitted" and "the exporter holds its id". */
      const holdingTheId = (fake: FakeRc): { submitted: Promise<void>; release(): void } => {
        const real = fake.copyFile.getMockImplementation()!;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let submittedNow!: () => void;
        const submitted = new Promise<void>((resolve) => {
          submittedNow = resolve;
        });
        fake.copyFile.mockImplementation(async (...args) => {
          const id = await real(...args);
          submittedNow();
          await gate;
          return id;
        });
        return { submitted, release };
      };

      it('between the submit and the job id: the job is stopped the moment its id is known, and the file is not done', async () => {
        const file = media('DCIM/BIG.MP4', 10_000);
        const fake = new FakeRc().serve(file);
        fake.polls = () => 1_000_000;
        const ctx = context();
        const hold = holdingTheId(fake);
        const done = rawResults(fake, [file], ctx);
        await hold.submitted;
        ctx.cancel();
        hold.release();
        expect(await done).toMatchObject([{ status: 'failed', error: 'Cancelled', aborted: true }]);
        expect(fake.stopJob).toHaveBeenCalledTimes(1);
        expect(fake.stopJob).toHaveBeenCalledWith(1);
        expect(fake.jobs.get(1)?.stopped).toBe(true);
        expect([...fake.objects.keys()]).toEqual([]);
      });

      it('between the submit and the job id, with the consumer already gone (finish called first): the job is still stopped, nothing is left copying', async () => {
        const file = media('DCIM/BIG.MP4', 10_000);
        const fake = new FakeRc().serve(file);
        fake.polls = () => 1_000_000;
        const run = new RcloneExport(RcloneConfigSchema.parse({ ...BASE }), context(), fake);
        const hold = holdingTheId(fake);
        const taking = collect(run.results([file]));
        await hold.submitted;
        const finishing = run.finish();
        hold.release();
        await finishing;
        expect(fake.stopJob).toHaveBeenCalledTimes(1);
        expect(fake.jobs.get(1)?.stopped).toBe(true);
        // The consumer that was waiting for a result is not left hanging either: its task ended with the stop.
        expect(await taking).toMatchObject([{ status: 'failed', aborted: true }]);
      });

      it('a copy submitted when the cancel lands in the same turn as the answer to its submit is stopped, not reported done', async () => {
        const file = media('DCIM/BIG.MP4', 10_000);
        const fake = new FakeRc().serve(file);
        const ctx = context();
        const real = fake.copyFile.getMockImplementation()!;
        fake.copyFile.mockImplementation(async (...args) => {
          const id = await real(...args);
          ctx.cancel();
          return id;
        });
        expect(await rawResults(fake, [file], ctx)).toMatchObject([{ status: 'failed', error: 'Cancelled', aborted: true }]);
        expect(fake.stopJob).toHaveBeenCalledWith(1);
      });

      it('before the claim, during the stat, and after the id: nothing is submitted for the first two, and the third is stopped (the interleavings around the window)', async () => {
        const submitted = async (when: 'before' | 'during-stat' | 'after-id'): Promise<{ copies: number; stops: number }> => {
          const file = media('DCIM/ONE.MP4', 10_000);
          const fake = new FakeRc().serve(file);
          fake.polls = () => 1_000_000;
          const ctx = context();
          if (when === 'before') ctx.cancel();
          if (when === 'during-stat') {
            const stat = fake.stat.getMockImplementation()!;
            fake.stat.mockImplementation(async (...args) => {
              ctx.cancel();
              return stat(...args);
            });
          }
          const done = rawResults(fake, [file], ctx);
          if (when === 'after-id') {
            await vi.waitFor(() => expect(fake.copyFile).toHaveBeenCalled());
            await vi.waitFor(() => expect(fake.jobStatus).toHaveBeenCalled());
            ctx.cancel();
          }
          expect(await done).toMatchObject([{ status: 'failed', aborted: true }]);
          return { copies: fake.copyFile.mock.calls.length, stops: fake.stopJob.mock.calls.length };
        };
        expect(await submitted('before')).toEqual({ copies: 0, stops: 0 });
        expect(await submitted('during-stat')).toEqual({ copies: 0, stops: 0 });
        expect(await submitted('after-id')).toEqual({ copies: 1, stops: 1 });
      });
    });

    it('a copy the cancel could not stop, given up on', async () => {
      const file = media('DCIM/BIG.MP4', 10_000);
      const fake = new FakeRc().serve(file);
      fake.polls = () => 1_000_000;
      fake.stopJob.mockRejectedValue(new RcloneError(0, 'rclone rcd did not answer job/stop within 120 s'));
      const ctx = context();
      const done = rawResults(fake, [file], ctx);
      await vi.waitFor(() => expect(fake.copyFile).toHaveBeenCalled());
      ctx.cancel();
      expect(await done).toMatchObject([{ status: 'failed', error: 'Cancelled', aborted: true }]);
    });

    it('a copy that fails for its own reason is not marked', async () => {
      const file = media('DCIM/ONE.JPG', 10);
      const fake = new FakeRc().serve(file);
      fake.jobError = 'object not found';
      const [result] = await rawResults(fake, [file], context());
      expect(result).toMatchObject({ status: 'failed', error: 'object not found' });
      expect(result).not.toHaveProperty('aborted');
    });
  });

  it('stops what is in flight when the consumer stops early', async () => {
    const files = [media('DCIM/SMALL.JPG', 10), media('DCIM/BIG.MP4', 10_000)];
    const fake = installed().serve(...files);
    fake.polls = (remote) => (remote.endsWith('BIG.MP4') ? 1000 : 0);
    for await (const r of exporterFor().export(files, context())) {
      expect(r.file.relpath).toBe('DCIM/SMALL.JPG');
      break;
    }
    expect(fake.stopJob).toHaveBeenCalledWith(2);
  });
});

describe('sidecars through a stand-in rcd (R477)', () => {
  let cardDir: string;

  beforeEach(async () => {
    cardDir = await mkdtemp(path.join(tmpdir(), 'aim-rclone-sidecars-'));
  });

  afterEach(async () => {
    await rm(cardDir, { recursive: true, force: true });
  });

  /** A file of `size` bytes under `relpath` on the temp card, as a MediaFile. */
  async function onCard(relpath: string, extra: Partial<MediaFile> = {}, size = 100): Promise<MediaFile> {
    const file = path.join(cardDir, ...relpath.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, Buffer.alloc(size));
    return { path: file, relpath, size, mtime: MTIME, taken: TAKEN, kind: 'video', fileRowId: nextRowId++, ...extra };
  }

  const SONY = ['PRIVATE/M4ROOT/CLIP/C0001M01.XML', 'PRIVATE/M4ROOT/SUB/C0001S03.MP4'];

  async function sonyClip(extra: Partial<MediaFile> = {}): Promise<MediaFile> {
    await Promise.all(SONY.map((s) => onCard(s)));
    return onCard('PRIVATE/M4ROOT/CLIP/C0001.MP4', { sidecars: SONY, ...extra }, 1000);
  }

  /** Resolves once `ctx` has logged a line holding one of `texts`, then or later: an awaited gate, never a poll (R501). */
  function logged(ctx: TestExportContext, ...texts: string[]): Promise<void> {
    const hit = (line: string): boolean => texts.some((t) => line.includes(t));
    if (ctx.logs.some(hit)) return Promise.resolve();
    const log = ctx.log;
    return new Promise<void>((resolve) => {
      ctx.log = (level, line) => {
        log(level, line);
        if (hit(line)) resolve();
      };
    });
  }

  /** Resolves once a copy job to a remote `which` picks has been started. */
  function copyStarted(fake: FakeRc, which: (remote: string) => boolean): Promise<void> {
    const real = fake.copyFile.getMockImplementation()!;
    return new Promise<void>((resolve) => {
      fake.copyFile.mockImplementation(async (...args) => {
        const id = await real(...args);
        if (which(args[3])) resolve();
        return id;
      });
    });
  }

  /** Each copy job after the first: the folder under the card it reads, its name, and where it lands. */
  const sidecarJobs = (fake: FakeRc): string[][] =>
    fake.copyFile.mock.calls.slice(1).map((c) => [path.relative(cardDir, c[0]).split(path.sep).join('/'), c[1], c[3]]);

  /**
   * Where the copy jobs after the first land, in name order: a clip's sidecars are copied concurrently (`Promise.all`
   * in the exporter, each after its own stat of the card and probes of the remote), so the order their jobs are issued
   * in is not fixed (R573).
   */
  const landedAt = (fake: FakeRc): string[] => sidecarJobs(fake).map((j) => j[2]).sort((a, b) => (a < b ? -1 : 1));

  it('copies each sidecar from its own folder to beside the clip, under its own name, when the option is on', async () => {
    const clip = await sonyClip();
    const fake = installed().serve(clip);
    await runExport({ sidecars: true }, [clip]);
    expect(sidecarJobs(fake).sort((a, b) => (a[2] < b[2] ? -1 : 1))).toEqual([
      ['PRIVATE/M4ROOT/CLIP', 'C0001M01.XML', `${DATED}/C0001M01.XML`],
      ['PRIVATE/M4ROOT/SUB', 'C0001S03.MP4', `${DATED}/C0001S03.MP4`],
    ]);
  });

  describe('reports the sidecars it placed (D1, R745, C1-01)', () => {
    it('lists each sidecar it copied when the option is on', async () => {
      const clip = await sonyClip();
      installed().serve(clip);
      const [result] = await runExport({ sidecars: true }, [clip]);
      expect(result?.sidecars?.toSorted((a, b) => a.localeCompare(b))).toEqual(SONY);
    });

    it('lists none with the option off: it declined them', async () => {
      const clip = await sonyClip();
      installed().serve(clip);
      const [result] = await runExport({ sidecars: false }, [clip]);
      expect(result?.status).toBe('done');
      expect(result?.sidecars ?? []).toEqual([]);
    });

    it('lists neither a sidecar it left alone because a file of that size was there, nor one it could not copy', async () => {
      const clip = await sonyClip({ sidecars: [...SONY, 'PRIVATE/M4ROOT/SUB/C0001S09.MP4'] });
      const fake = installed().serve(clip);
      fake.objects.set(at(DST_FS, `${DATED}/C0001M01.XML`), 100);
      const [result] = await runExport({ sidecars: true }, [clip]);
      expect(result?.status).toBe('done');
      expect(result?.sidecars).toEqual(['PRIVATE/M4ROOT/SUB/C0001S03.MP4']);
    });

    it('lists the card sidecar when a transform’s sidecar takes its name: the card’s is copied first and the transform’s is refused, never overwriting it (M3)', async () => {
      const cardXmp = 'PRIVATE/M4ROOT/CLIP/C0001.xmp';
      await onCard(cardXmp);
      const made = path.join(cardDir, 'work', 'C0001.xmp');
      await mkdir(path.dirname(made), { recursive: true });
      await writeFile(made, '<stamp/>');
      const clip = await sonyClip({ sidecars: [cardXmp], derivedSidecars: [made] });
      installed().serve(clip);
      const [result] = await runExport({ sidecars: true }, [clip]);
      expect(result?.status).toBe('done');
      expect(result?.sidecars).toEqual([cardXmp]);
    });
  });

  describe('files in parallel claim a sidecar name once (R787)', () => {
    const XMP = 'PRIVATE/M4ROOT/CLIP/C0001.xmp';
    const isXmp = (remote: string): boolean => remote.endsWith('/C0001.xmp');

    /**
     * A RAW+JPEG pair that render to one sidecar name: the first file has the camera's .xmp (100 bytes), the second only a transform's
     * (8 bytes), both for `C0001.xmp`. The order is injected by gates, not by clocks or poll counts: the clip copy of the file that must come
     * second is held until the other's sidecar is at the stand-in, so it reaches its sidecar after the first has claimed the name.
     */
    async function setup(): Promise<{ raw: MediaFile; jpg: MediaFile; fake: FakeRc; workDir: string }> {
      const cardXmp = await onCard(XMP);
      const made = path.join(cardDir, 'work', 'C0001.xmp');
      await mkdir(path.dirname(made), { recursive: true });
      await writeFile(made, '<stamp/>');
      const raw = await onCard('PRIVATE/M4ROOT/CLIP/C0001.MP4', { sidecars: [XMP] }, 1000);
      const jpg = await onCard('PRIVATE/M4ROOT/CLIP/C0001.JPG', { sidecars: [], derivedSidecars: [made] }, 900);
      return { raw, jpg, fake: installed().serve(raw, jpg, cardXmp), workDir: path.dirname(made) };
    }

    /**
     * Holds every probe (`stat`) of a name `which` picks until `open()`; `arrived(n)` resolves once `n` of them are held. Later probes,
     * after `open()`, go straight through.
     */
    function holdProbes(fake: FakeRc, which: (remote: string) => boolean): { arrived(n: number): Promise<void>; open(): void } {
      const probe = fake.stat.getMockImplementation()!;
      const held: Array<() => void> = [];
      const counts = new Map<number, () => void>();
      const reached = new Map<number, Promise<void>>();
      let opened = false;
      const arrived = (n: number): Promise<void> => {
        let at = reached.get(n);
        if (at === undefined) {
          at = held.length >= n ? Promise.resolve() : new Promise<void>((resolve) => counts.set(n, resolve));
          reached.set(n, at);
        }
        return at;
      };
      fake.stat.mockImplementation(async (fs, remote) => {
        if (which(remote) && !opened) {
          await new Promise<void>((release) => {
            held.push(release);
            counts.get(held.length)?.();
          });
        }
        return probe(fs, remote);
      });
      return {
        arrived,
        open: () => {
          opened = true;
          for (const release of held.splice(0)) release();
        },
      };
    }

    /** Holds the status of every copy job `held` picks until `open()` is called. */
    function holdJobs(fake: FakeRc, held: (job: FakeJob) => boolean): { open(): void } {
      const real = fake.jobStatus.getMockImplementation()!;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      fake.jobStatus.mockImplementation(async (id) => {
        if (held(fake.jobs.get(id)!)) await gate;
        return real(id);
      });
      return { open: release };
    }


    describe('a sidecar and a clip of one job that render to one remote name (final review I2)', () => {
      const WAV = `${DATED}/IMG_0001.WAV`;
      const isWav = (remote: string): boolean => remote === WAV;

      /** A photo with its voice memo (a sidecar), and a standalone recording of the same name in another card folder. */
      async function memoAndRecording(): Promise<{ photo: MediaFile; recording: MediaFile; memo: MediaFile; fake: FakeRc }> {
        const memo = await onCard('DCIM/100X/IMG_0001.WAV', { kind: 'audio' }, 100);
        const photo = await onCard('DCIM/100X/IMG_0001.JPG', { kind: 'photo', sidecars: ['DCIM/100X/IMG_0001.WAV'] }, 900);
        const recording = await onCard('DCIM/101X/IMG_0001.WAV', { kind: 'audio' }, 1000);
        return { photo, recording, memo, fake: installed().serve(photo, recording, memo) };
      }

      it('leaves the memo out while the recording that took its name is still copying, so neither replaces the other', async () => {
        const { photo, recording, memo, fake } = await memoAndRecording();
        // The recording's copy is held in flight: its name is claimed and nothing is there yet to stop a second copy.
        const hold = holdJobs(fake, (job) => job.size === 1000);
        const real = fake.copyFile.getMockImplementation()!;
        let memoCopyStarted!: () => void;
        const memoCopied = new Promise<void>((resolve) => {
          memoCopyStarted = resolve;
        });
        fake.copyFile.mockImplementation(async (...args) => {
          const id = await real(...args);
          if (args[0] === path.dirname(memo.path) && args[1] === 'IMG_0001.WAV') memoCopyStarted();
          return id;
        });
        const ctx = context();
        const told = logged(ctx, 'IMG_0001.WAV not copied');
        const run = runExport({ sidecars: true, transfers: 2 }, [recording, photo], ctx);
        await Promise.race([told, memoCopied]);
        hold.open();
        const results = await run;
        const toName = fake.copyFile.mock.calls.filter((c) => isWav(c[3]));
        expect(toName.map((c) => c[0])).toEqual([path.dirname(recording.path)]);
        expect(results.find((r) => r.file === photo)?.sidecars ?? []).toEqual([]);
        expect(results.find((r) => r.file === recording)).toMatchObject({ status: 'done', location: `${DST_FS}/${WAV}` });
        expect(ctx.logs.some((line) => line.includes('a file of this job'))).toBe(true);
      });

      it('gives the recording the next free _n when the memo claimed the name first', async () => {
        const { photo, recording, fake } = await memoAndRecording();
        // Both probes of the name are held until each of the two has reached it: the recording's first (before anything is claimed), then the memo's.
        const probes = holdProbes(fake, isWav);
        const run = runExport({ sidecars: true, transfers: 2 }, [recording, photo]);
        await probes.arrived(2);
        probes.open();
        const results = await run;
        expect(fake.copyFile.mock.calls.filter((c) => isWav(c[3]))).toHaveLength(1);
        expect(results.find((r) => r.file === recording)).toMatchObject({ status: 'done', location: `${DST_FS}/${DATED}/IMG_0001_1.WAV` });
        expect(results.find((r) => r.file === photo)?.sidecars).toEqual(['DCIM/100X/IMG_0001.WAV']);
      });
    });

    it.each(['card first', 'transform first'] as const)('copies one of the two to the name, and the card’s is reported only if it is the one (%s)', async (order) => {
      const { raw, jpg, fake, workDir } = await setup();
      // Every probe of the sidecar name is held until both files have reached it, or one was told to wait or was refused (its log line says so),
      // then they are released together: both would see the name free, as the race has it.
      const probes = holdProbes(fake, isXmp);
      const second = order === 'card first' ? '.JPG' : '.MP4';
      const hold = holdJobs(fake, (job) => job.dst.endsWith(second));
      const ctx = context();
      const told = logged(ctx, 'already placed', 'already claimed', 'waits for');
      const run = runExport({ sidecars: true, transfers: 2 }, [raw, jpg], ctx);
      await probes.arrived(1);
      hold.open();
      await Promise.race([probes.arrived(2), told]);
      probes.open();
      const results = await run;
      const named = fake.copyFile.mock.calls.filter((c) => isXmp(c[3]));
      expect(named).toHaveLength(1);
      // The first file to claim the name wrote it: from the card's folder, or from the transform's work folder.
      expect(named[0]?.[0] === workDir).toBe(order === 'transform first');
      const reported = results.find((r) => r.file === raw)?.sidecars ?? [];
      expect(reported).toEqual(order === 'card first' ? [XMP] : []);
    });

    it('lets a transform sidecar that waited for a card copy that then failed take the name (nobody is left holding it)', async () => {
      const { raw, jpg, fake, workDir } = await setup();
      // The RAW's card copy of the name is held in flight and then ends unsuccessfully; the JPEG's clip copy is held until that copy has begun.
      const real = fake.jobStatus.getMockImplementation()!;
      let failCard!: () => void;
      const cardFails = new Promise<void>((resolve) => {
        failCard = resolve;
      });
      fake.jobStatus.mockImplementation(async (id) => {
        const job = fake.jobs.get(id)!;
        if (isXmp(job.dst) && job.size === 100) {
          await cardFails;
          return { finished: true, success: false, error: 'boom' };
        }
        return real(id);
      });
      const hold = holdJobs(fake, (job) => job.dst.endsWith('.JPG'));
      const ctx = context();
      const copying = copyStarted(fake, isXmp);
      const waiting = logged(ctx, 'waits for');
      const run = runExport({ sidecars: true, transfers: 2 }, [raw, jpg], ctx);
      await copying;
      hold.open();
      // The transform's sidecar reaches the name while the card copy is in flight, and waits for its outcome.
      await waiting;
      failCard();
      const results = await run;
      const copies = fake.copyFile.mock.calls.filter((c) => isXmp(c[3])).map((c) => c[0]);
      expect(copies).toHaveLength(2);
      expect(copies[1]).toBe(workDir);
      expect(results.find((r) => r.file === raw)?.sidecars ?? []).toEqual([]);
    });

    it('starts no copy for a waiting transform sidecar once the job is cancelled, though the card copy it waited for failed', async () => {
      const { raw, jpg, fake } = await setup();
      const real = fake.jobStatus.getMockImplementation()!;
      let failCard!: () => void;
      const cardFails = new Promise<void>((resolve) => {
        failCard = resolve;
      });
      fake.jobStatus.mockImplementation(async (id) => {
        const job = fake.jobs.get(id)!;
        if (isXmp(job.dst) && job.size === 100) {
          await cardFails;
          return { finished: true, success: false, error: 'context canceled' };
        }
        return real(id);
      });
      const hold = holdJobs(fake, (job) => job.dst.endsWith('.JPG'));
      const ctx = context();
      const copying = copyStarted(fake, isXmp);
      const waiting = logged(ctx, 'waits for');
      const run = runExport({ sidecars: true, transfers: 2 }, [raw, jpg], ctx);
      await copying;
      hold.open();
      await waiting;
      // The cancel is what ends the card copy: the waiter is released into a cancelled job.
      ctx.cancel();
      failCard();
      await run;
      expect(fake.copyFile.mock.calls.filter((c) => isXmp(c[3]))).toHaveLength(1);
    });

    it('leaves a transform sidecar out once the card copy it waited for has landed', async () => {
      const { raw, jpg, fake } = await setup();
      const holdCard = holdJobs(fake, (job) => isXmp(job.dst) && job.size === 100);
      const holdJpg = holdJobs(fake, (job) => job.dst.endsWith('.JPG'));
      const ctx = context();
      const copying = copyStarted(fake, isXmp);
      const waiting = logged(ctx, 'waits for');
      const run = runExport({ sidecars: true, transfers: 2 }, [raw, jpg], ctx);
      await copying;
      holdJpg.open();
      await waiting;
      holdCard.open();
      const results = await run;
      expect(fake.copyFile.mock.calls.filter((c) => isXmp(c[3]))).toHaveLength(1);
      expect(results.find((r) => r.file === raw)?.sidecars).toEqual([XMP]);
      expect(ctx.logs.some((line) => line.includes('already placed'))).toBe(true);
    });

    it('never writes a sidecar name another job running now claimed: two jobs’ sidecars of one name in parallel, one copy (R791)', async () => {
      const xmps = ['A/PRIVATE/M4ROOT/CLIP/C0001.xmp', 'B/PRIVATE/M4ROOT/CLIP/C0001.xmp'];
      const cardXmps = await Promise.all(xmps.map((x, i) => onCard(x, {}, 100 + 20 * i)));
      const one = await onCard('A/PRIVATE/M4ROOT/CLIP/C0001.MP4', { sidecars: [xmps[0]!] }, 1000);
      const two = await onCard('B/PRIVATE/M4ROOT/CLIP/C0001.JPG', { sidecars: [xmps[1]!] }, 900);
      const fake = installed().serve(one, two, ...cardXmps);
      // The first job is one the queue runs: its claims are held until it ends. Both jobs' probes of the name are held until both arrived or
      // one was refused, then released together: without the claim both would see the name free and both copy, the last one winning.
      const job = context();
      holdClaimsUntilJobEnds(job.signal!);
      try {
        const probes = holdProbes(fake, isXmp);
        const beside = context();
        const refused = Promise.race([logged(job, HELD), logged(beside, HELD)]);
        const runs = Promise.all([runExport({ sidecars: true }, [one], job), runExport({ sidecars: true }, [two], beside)]);
        await probes.arrived(1);
        await Promise.race([probes.arrived(2), refused]);
        probes.open();
        const [[a], [b]] = await runs;
        expect([a?.status, b?.status]).toEqual(['done', 'done']);
        expect(fake.copyFile.mock.calls.filter((c) => isXmp(c[3]))).toHaveLength(1);
        // Exactly one job reports the sidecar placed: the one whose bytes are at the name.
        expect([...(a?.sidecars ?? []), ...(b?.sidecars ?? [])]).toHaveLength(1);
      } finally {
        releaseJobClaims(job.signal!);
      }
      expect(claimedCount()).toBe(0);
    });
  });

  describe('essential sidecars keep the collision rule across files (R787)', () => {
    it('gives a second file’s essential channel of the same name the next free _n, never overwriting the first’s', async () => {
      // Two card copies dropped side by side, each with its own channel file of one name: two distinct sources, as a real layout has them.
      const channels = ['CARD1/CONTENTS/AUDIO/0001AB00.MXF', 'CARD2/CONTENTS/AUDIO/0001AB00.MXF'];
      await Promise.all(channels.map((channel, i) => onCard(channel, {}, 100 + i)));
      const one = await onCard('CARD1/CONTENTS/VIDEO/0001AB.MXF', { sidecars: [channels[0]!] }, 1000);
      const two = await onCard('CARD2/CONTENTS/VIDEO/0001AC.MXF', { sidecars: [channels[1]!] }, 1000);
      const fake = installed().serve(one, two);
      const results = await runExport({ transfers: 2 }, [one, two]);
      expect(results.map((r) => r.status)).toEqual(['done', 'done']);
      // Each channel is read from its own card folder, and the two land under the name and `_1` (which one gets which is the race's).
      const copies = fake.copyFile.mock.calls.filter((c) => c[3].includes('0001AB00'));
      expect(copies.map((c) => c[3]).sort((a, b) => (a < b ? -1 : 1))).toEqual([`${DATED}/0001AB00.MXF`, `${DATED}/0001AB00_1.MXF`]);
      expect(copies.map((c) => path.relative(cardDir, c[0]).split(path.sep)[0]).sort((a, b) => (a! < b! ? -1 : 1))).toEqual(['CARD1', 'CARD2']);
      // The results come in the order the files finish, not the order they were given: each file reports its own channel, whichever finished first.
      expect(results.find((r) => r.file === one)?.sidecars).toEqual([channels[0]]);
      expect(results.find((r) => r.file === two)?.sidecars).toEqual([channels[1]]);
    }, TIMEOUT);

    it('gives the file that finishes second the `_1`, and each file still reports its own channel', async () => {
      const channels = ['CARD1/CONTENTS/AUDIO/0001AB00.MXF', 'CARD2/CONTENTS/AUDIO/0001AB00.MXF'];
      await Promise.all(channels.map((channel, i) => onCard(channel, {}, 100 + i)));
      const one = await onCard('CARD1/CONTENTS/VIDEO/0001AB.MXF', { sidecars: [channels[0]!] }, 1000);
      const two = await onCard('CARD2/CONTENTS/VIDEO/0001AC.MXF', { sidecars: [channels[1]!] }, 1000);
      const fake = installed().serve(one, two);
      // The first file's clip probe is held until the second file's channel has been handed to rclone, so the second file is the one that finishes first:
      // the order the files were given in says nothing about the order they come back in or the names they get.
      let channelStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        channelStarted = resolve;
      });
      const probe = fake.stat.getMockImplementation()!;
      fake.stat.mockImplementation(async (fs, remote) => {
        if (remote.endsWith('/0001AB.MXF')) await started;
        return probe(fs, remote);
      });
      const copy = fake.copyFile.getMockImplementation()!;
      fake.copyFile.mockImplementation(async (...args) => {
        if (args[3].includes('0001AB00')) channelStarted();
        return copy(...args);
      });
      const results = await runExport({ transfers: 2 }, [one, two]);
      expect(results.map((r) => r.status)).toEqual(['done', 'done']);
      const landed = fake.copyFile.mock.calls.filter((c) => c[3].includes('0001AB00')).map((c) => [path.relative(cardDir, c[0]).split(path.sep)[0], c[3]]);
      expect(landed.toSorted((a, b) => (a[0]! < b[0]! ? -1 : 1))).toEqual([
        ['CARD1', `${DATED}/0001AB00_1.MXF`],
        ['CARD2', `${DATED}/0001AB00.MXF`],
      ]);
      expect(results.find((r) => r.file === one)?.sidecars).toEqual([channels[0]]);
      expect(results.find((r) => r.file === two)?.sidecars).toEqual([channels[1]]);
    }, TIMEOUT);
  });

  describe('sidecars a transform made (R537)', () => {
    /** A stamp's `.xmp` in a work dir beside the clip's folder, for a clip at the card's `C0001`. */
    async function stamped(extra: Partial<MediaFile> = {}): Promise<MediaFile> {
      const made = path.join(cardDir, 'work', 'C0001.xmp');
      await mkdir(path.dirname(made), { recursive: true });
      await writeFile(made, '<stamp/>');
      return sonyClip({ sidecars: [], derivedSidecars: [made], ...extra });
    }

    it('copies it beside the clip under the clip’s stem with the sidecars option off', async () => {
      const clip = await stamped();
      const fake = installed().serve(clip);
      const [result] = await runExport({ sidecars: false }, [clip]);
      expect(result?.status).toBe('done');
      expect(fake.copyFile.mock.calls.slice(1).map((c) => [path.relative(cardDir, c[0]).split(path.sep).join('/'), c[1], c[3]])).toEqual([
        ['work', 'C0001.xmp', `${DATED}/C0001.xmp`],
      ]);
    });

    it('follows a layout that renames the clip', async () => {
      const clip = await stamped();
      const fake = installed().serve(clip);
      await runExport({ filename_template: '{YYYY}{MM}{DD}_{stem}.{ext}' }, [clip]);
      expect(landedAt(fake)).toEqual([`${DATED}/20261023_C0001.xmp`]);
    });

    it('copies it with the card’s own sidecars when the option is on, and leaves one already there alone', async () => {
      const clip = await stamped({ sidecars: SONY });
      const fake = installed().serve(clip);
      fake.objects.set(at(DST_FS, `${DATED}/C0001.xmp`), 8);
      await runExport({ sidecars: true }, [clip]);
      expect(landedAt(fake)).toEqual([`${DATED}/C0001M01.XML`, `${DATED}/C0001S03.MP4`]);
    });

    it('places the first sidecar of a name and leaves a second file’s out with an info line, not a warning', async () => {
      const first = await stamped();
      const second = await onCard('PRIVATE/M4ROOT/CLIP/C0001.JPG', { kind: 'photo', derivedSidecars: first.derivedSidecars }, 1000);
      const fake = installed().serve(first, second);
      const ctx = context();
      const results = await runExport({}, [first, second], ctx);
      expect(results.map((r) => r.status)).toEqual(['done', 'done']);
      expect(landedAt(fake).filter((r) => r.endsWith('.xmp'))).toEqual([`${DATED}/C0001.xmp`]);
      expect(ctx.logs.filter((l) => l.startsWith('warn: '))).toEqual([]);
      expect(ctx.logs.filter((l) => l.startsWith('info: Sidecar C0001.xmp'))).toHaveLength(1);
    });

    it('says in an info line that a same-size file already under the stamp’s name was left as it is', async () => {
      const clip = await stamped();
      const fake = installed().serve(clip);
      fake.objects.set(at(DST_FS, `${DATED}/C0001.xmp`), 8);
      const ctx = context();
      await runExport({}, [clip], ctx);
      expect(sidecarJobs(fake)).toEqual([]);
      expect(ctx.logs.filter((l) => l.startsWith('info: Sidecar C0001.xmp') && l.includes('left as it is'))).toHaveLength(1);
    });

    it('warns and leaves the clip done when the stamp is gone', async () => {
      const clip = await stamped();
      await rm(clip.derivedSidecars![0]!);
      installed().serve(clip);
      const ctx = context();
      const [result] = await runExport({}, [clip], ctx);
      expect([result?.status, ctx.logs.filter((l) => l.startsWith('warn: Sidecar') && l.includes('C0001.xmp')).length]).toEqual(['done', 1]);
    });

    it('does not overwrite a different file under its name', async () => {
      const clip = await stamped();
      const fake = installed().serve(clip);
      fake.objects.set(at(DST_FS, `${DATED}/C0001.xmp`), 99);
      const ctx = context();
      const [result] = await runExport({}, [clip], ctx);
      expect([result?.status, sidecarJobs(fake), ctx.logs.filter((l) => l.includes('C0001.xmp')).length]).toEqual(['done', [], 1]);
    });
  });

  it('puts each sidecar at its own folder on the card when the layout keeps the card’s tree (the Card mirror preset)', async () => {
    const clip = await sonyClip();
    const fake = installed().serve(clip);
    const mirror = { preset: 'card_mirror', folder_template: '{import_date} {card}/{card_path}', sidecars: true };
    await runExport(mirror, [clip]);
    const landed = landedAt(fake);
    expect(landed.map((l) => l.split('/').slice(-4).join('/'))).toEqual(['PRIVATE/M4ROOT/CLIP/C0001M01.XML', 'PRIVATE/M4ROOT/SUB/C0001S03.MP4']);
    // Both under the one folder of this card and import, whose name the clip's own copy shares.
    expect(new Set(landed.map((l) => l.split('/')[0])).size).toBe(1);
  });

  it('puts a RAW clip’s sidecar into the RAW subfolder under a custom {card_path} template (510)', async () => {
    await onCard('DCIM/100A/DSC1.xmp');
    const raw = await onCard('DCIM/100A/DSC1.ARW', { kind: 'photo', sidecars: ['DCIM/100A/DSC1.xmp'] });
    const fake = installed().serve(raw);
    await runExport({ folder_template: '{YYYY}/{card_path}', raw_subfolder: 'RAW', sidecars: true }, [raw]);
    expect(landedAt(fake)).toEqual(['2026/DCIM/100A/RAW/DSC1.xmp']);
  });

  it('copies none when the option is off (the default)', async () => {
    const clip = await sonyClip();
    const fake = installed().serve(clip);
    await runExport({}, [clip]);
    expect(fake.copyFile).toHaveBeenCalledTimes(1);
  });

  it('lets a same-stem sidecar follow the clip’s rendered name, as the folder exporter does', async () => {
    await onCard('CONTENTS/CLIP/0001AB.XML');
    const clip = await onCard('CONTENTS/VIDEO/0001AB.MXF', { sidecars: ['CONTENTS/CLIP/0001AB.XML'] }, 1000);
    const fake = installed().serve(clip);
    await runExport({ sidecars: true, filename_template: '{YYYY}{MM}{DD}_{stem}.{ext}' }, [clip]);
    expect(sidecarJobs(fake)).toEqual([['CONTENTS/CLIP', '0001AB.XML', `${DATED}/20261023_0001AB.XML`]]);
  });

  it('gives a differently-named sidecar the _n its clip got', async () => {
    const clip = await sonyClip();
    const fake = installed().serve(clip);
    fake.objects.set(at(DST_FS, `${DATED}/C0001.MP4`), 5);
    await runExport({ sidecars: true }, [clip]);
    expect(landedAt(fake)).toEqual([`${DATED}/C0001M01_1.XML`, `${DATED}/C0001S03_1.MP4`]);
  });

  it('copies sidecars only after the clip is done: a failed clip leaves them where they are', async () => {
    const clip = await sonyClip();
    const fake = installed().serve(clip);
    fake.jobError = 'boom';
    const [result] = await runExport({ sidecars: true }, [clip]);
    expect([result?.status, fake.copyFile.mock.calls.length]).toEqual(['failed', 1]);
  });

  it('copies none for a clip already at the destination', async () => {
    const clip = await sonyClip();
    const fake = installed().serve(clip);
    fake.objects.set(at(DST_FS, `${DATED}/C0001.MP4`), 1000);
    const [result] = await runExport({ sidecars: true }, [clip]);
    expect([result?.status, fake.copyFile.mock.calls.length]).toEqual(['skipped', 0]);
  });

  it('warns about a sidecar whose copy fails and still reports the clip done', async () => {
    const clip = await sonyClip();
    const fake = installed().serve(clip);
    fake.failing.add(at(DST_FS, `${DATED}/C0001S03.MP4`));
    const ctx = context();
    const [result] = await runExport({ sidecars: true }, [clip], ctx);
    expect([result?.status, ctx.logs.filter((l) => l.startsWith('warn: Sidecar'))]).toEqual([
      'done',
      ['warn: Sidecar PRIVATE/M4ROOT/SUB/C0001S03.MP4 not copied: object not found'],
    ]);
  });

  it('warns about a sidecar missing at the card without asking rclone to copy it', async () => {
    const clip = await sonyClip({ sidecars: [...SONY, 'PRIVATE/M4ROOT/SUB/C0001S09.MP4'] });
    const fake = installed().serve(clip);
    const ctx = context();
    const [result] = await runExport({ sidecars: true }, [clip], ctx);
    expect([result?.status, fake.copyFile.mock.calls.length, ctx.logs.filter((l) => l.includes('C0001S09')).length]).toEqual(['done', 3, 1]);
  });

  it('does not overwrite a different file already under a sidecar’s name', async () => {
    const clip = await sonyClip();
    const fake = installed().serve(clip);
    fake.objects.set(at(DST_FS, `${DATED}/C0001M01.XML`), 7);
    const ctx = context();
    await runExport({ sidecars: true }, [clip], ctx);
    expect([landedAt(fake), ctx.logs.filter((l) => l.includes('C0001M01.XML')).length]).toEqual([[`${DATED}/C0001S03.MP4`], 1]);
  });

  it('reads a sidecar from the card first, and beside the copy an earlier exporter moved only when the card has none', async () => {
    const clip = await sonyClip();
    const moved = path.join(cardDir, 'moved');
    await mkdir(moved, { recursive: true });
    await writeFile(path.join(moved, 'EARLIER.MP4'), Buffer.alloc(1000));
    await writeFile(path.join(moved, 'C0001M01.XML'), Buffer.alloc(100));
    await writeFile(path.join(moved, 'C0001S03.MP4'), Buffer.alloc(100));
    await rm(path.join(cardDir, 'PRIVATE', 'M4ROOT', 'SUB', 'C0001S03.MP4'));
    const file = { ...clip, path: path.join(moved, 'EARLIER.MP4'), sourcePath: clip.path };
    const fake = installed().serve(file);
    await runExport({ sidecars: true }, [file]);
    expect(sidecarJobs(fake).map((j) => j[0]).sort((a, b) => (a < b ? -1 : 1))).toEqual(['PRIVATE/M4ROOT/CLIP', 'moved']);
  });

  it('never reads another card’s bare-named file beside a copy that took _1', async () => {
    const clip = await sonyClip({ sidecars: ['PRIVATE/M4ROOT/SUB/C0001S03.MP4'] });
    await rm(path.join(cardDir, 'PRIVATE', 'M4ROOT', 'SUB', 'C0001S03.MP4'));
    const moved = path.join(cardDir, 'moved');
    await mkdir(moved, { recursive: true });
    await writeFile(path.join(moved, 'C0001_1.MP4'), Buffer.alloc(1000));
    await writeFile(path.join(moved, 'C0001S03.MP4'), Buffer.alloc(100));
    const file = { ...clip, path: path.join(moved, 'C0001_1.MP4'), sourcePath: clip.path };
    const fake = installed().serve(file);
    const ctx = context();
    await runExport({ sidecars: true }, [file], ctx);
    expect([sidecarJobs(fake), ctx.logs.filter((l) => l.includes('C0001S03.MP4')).length]).toEqual([[], 1]);
  });

  it('reads the _1 copy’s own suffixed sidecar when the card has none: the source the rcd received', async () => {
    const clip = await sonyClip({ sidecars: ['PRIVATE/M4ROOT/SUB/C0001S03.MP4'] });
    await rm(path.join(cardDir, 'PRIVATE', 'M4ROOT', 'SUB', 'C0001S03.MP4'));
    const moved = path.join(cardDir, 'moved');
    await mkdir(moved, { recursive: true });
    await writeFile(path.join(moved, 'C0001_1.MP4'), Buffer.alloc(1000));
    await writeFile(path.join(moved, 'C0001S03_1.MP4'), Buffer.alloc(100));
    await writeFile(path.join(moved, 'C0001S03.MP4'), Buffer.alloc(100));
    const file = { ...clip, path: path.join(moved, 'C0001_1.MP4'), sourcePath: clip.path };
    const fake = installed().serve(file);
    await runExport({ sidecars: true }, [file]);
    expect(fake.copyFile.mock.calls.slice(1).map((c) => [c[0], c[1]])).toEqual([[moved, 'C0001S03_1.MP4']]);
  });

  describe('a Panasonic P2 clip with sidecars off (R517)', () => {
    const P2 = ['CONTENTS/AUDIO/0001AB00.MXF', 'CONTENTS/AUDIO/0001AB01.MXF', 'CONTENTS/CLIP/0001AB.XML', 'CONTENTS/PROXY/0001AB.MP4'];
    async function p2Clip(): Promise<MediaFile> {
      await Promise.all(P2.map((s) => onCard(s)));
      return onCard('CONTENTS/VIDEO/0001AB.MXF', { sidecars: P2 }, 1000);
    }

    it('copies the audio channels beside the clip and nothing else', async () => {
      const clip = await p2Clip();
      const fake = installed().serve(clip);
      await runExport({}, [clip]);
      expect(landedAt(fake)).toEqual([`${DATED}/0001AB00.MXF`, `${DATED}/0001AB01.MXF`]);
    });

    it('copies a channel whose name another file of a different size holds under the next free _n (M9), and a retry leaves it', async () => {
      const clip = await p2Clip();
      const fake = installed().serve(clip);
      fake.objects.set(at(DST_FS, `${DATED}/0001AB00.MXF`), 7);
      const [result] = await runExport({}, [clip]);
      expect([result?.status, landedAt(fake)]).toEqual(['done', [`${DATED}/0001AB00_1.MXF`, `${DATED}/0001AB01.MXF`]]);
      // The retry: the clip, the channel under _1 and the other channel are there already.
      fake.objects.set(at(DST_FS, `${DATED}/0001AB.MXF`), clip.size);
      fake.objects.set(at(DST_FS, `${DATED}/0001AB00_1.MXF`), 100);
      fake.objects.set(at(DST_FS, `${DATED}/0001AB01.MXF`), 100);
      fake.copyFile.mockClear();
      const [again] = await runExport({}, [clip]);
      expect([again?.status, fake.copiedTo()]).toEqual(['skipped', []]);
    });

    it('fails the clip for this instance when a channel cannot be copied, and a retry copies it (R520)', async () => {
      const clip = await p2Clip();
      const fake = installed().serve(clip);
      fake.failing.add(at(DST_FS, `${DATED}/0001AB01.MXF`));
      const ctx = context();
      const [result] = await runExport({}, [clip], ctx);
      expect([result?.status, result?.error]).toEqual(['failed', 'Sidecar CONTENTS/AUDIO/0001AB01.MXF not copied: object not found']);
      // The retry: the clip and the first channel are there, only the lost channel is copied.
      fake.failing.clear();
      fake.objects.set(at(DST_FS, `${DATED}/0001AB.MXF`), clip.size);
      fake.objects.set(at(DST_FS, `${DATED}/0001AB00.MXF`), 100);
      fake.copyFile.mockClear();
      const [again] = await runExport({}, [clip]);
      expect([again?.status, fake.copiedTo()]).toEqual(['skipped', [`${DATED}/0001AB01.MXF`]]);
    });

    it('copies the channels and the optional sidecars with sidecars on', async () => {
      const clip = await p2Clip();
      const fake = installed().serve(clip);
      await runExport({ sidecars: true }, [clip]);
      expect(sidecarJobs(fake)).toHaveLength(4);
    });
  });
});

describe('validate through a stand-in rcd', () => {
  it('says so, in the words of a left-out tool, when the installer left rclone out', async () => {
    setCommandExists(async () => false);
    installed();
    setToolResolver({ platform: 'linux', resolve: () => Promise.resolve(undefined), forget: () => undefined, leftOut: () => new Set(['rclone']) });
    expect(await exporterFor().validate()).toEqual(['rclone was left out when AIM was installed']);
  });

  it('says so when rclone is not installed', async () => {
    setCommandExists(async () => false);
    installed();
    expect(await exporterFor().validate()).toEqual(['rclone is not installed']);
  });

  describe('with rclone installed', () => {
    beforeEach(() => setCommandExists(async (cmd) => cmd === 'rclone'));

    it('passes a known remote, the same way twice', async () => {
      const fake = installed();
      fake.remotes = ['b2', 'local'];
      expect(await exporterFor().validate()).toEqual([]);
      expect(await exporterFor().validate()).toEqual([]);
      expect(fake.ensure).toHaveBeenCalledTimes(2);
    });

    it('names a remote the config does not have', async () => {
      installed().remotes = ['b2'];
      expect(await exporterFor().validate()).toEqual(['Unknown rclone remote "local"']);
    });

    it('re-checks the flags for a caller that skipped the schema, and the layout', async () => {
      installed();
      const config = {
        ...RcloneConfigSchema.parse(BASE),
        extra_flags: ['--fast-list', '--delete-after', '--webdav-bearer-token-command=id', '--sftp-ssh=ssh', '--sftp-host=x', '--s3-endpoint=x', '--b2-key=x', '--drive-impersonate=x', '--webdav-url=x', '--sftp-user=x', '--s3-storage-class=GLACIER', '--drive-chunk-size=64M', '--sftp-set-modtime=false'],
        filename_template: '{YYYY}',
      };
      expect(await rcloneExporter.create('x', config).validate()).toEqual([
        'Filename template must contain {filename}, {stem} or {seq}',
        'Flag not allowed: --delete-after',
        'Flag not allowed: --webdav-bearer-token-command=id',
        'Flag not allowed: --sftp-ssh=ssh',
        'Flag not allowed: --sftp-host=x',
        'Flag not allowed: --s3-endpoint=x',
        'Flag not allowed: --b2-key=x',
        'Flag not allowed: --drive-impersonate=x',
        'Flag not allowed: --webdav-url=x',
        'Flag not allowed: --sftp-user=x',
      ]);
    });

    it('reports an rcd that cannot start or answer', async () => {
      const fake = installed();
      fake.ensure.mockRejectedValueOnce(new SysError('rclone', ['rcd'], 1, 'bind: address already in use', 'rclone rcd exited with code 1 before answering'));
      expect(await exporterFor().validate()).toEqual(['rclone rcd exited with code 1 before answering: bind: address already in use']);
      fake.listRemotes.mockRejectedValueOnce(new TypeError('fetch failed'));
      expect(await exporterFor().validate()).toEqual(['rclone rcd unreachable: fetch failed']);
    });

    it('says so when no rcd is set up', async () => {
      expect(await exporterFor().validate()).toEqual([NO_RCD]);
    });
  });
});

describe('test() through a stand-in rcd', () => {
  beforeEach(() => setCommandExists(async () => true));

  it('lists the destination root one level deep', async () => {
    const fake = installed();
    expect(await exporterFor().test!()).toEqual({ ok: true, message: 'local remote, path exists' });
    expect(fake.list).toHaveBeenCalledWith(DST_FS, '', 1);
  });

  it('answers an unlisted remote without fsinfo or list, which would build a backend from it (R105)', async () => {
    const fake = installed();
    fake.remotes = ['b2'];
    expect(await exporterFor().test!()).toEqual({ ok: false, message: 'Unknown rclone remote "local"' });
    expect(fake.ensure).toHaveBeenCalled();
    expect(fake.fsInfo).not.toHaveBeenCalled();
    expect(fake.list).not.toHaveBeenCalled();
  });

  // Where rclone is installed, the worker's own rcd would build that webdav backend and run the command.
  it('never runs for a connection-string remote: POST /plugins/test refuses its config (R105)', async () => {
    const scratch = await mkdtemp(path.join(tmpdir(), 'aim-rclone-r105-'));
    const marker = path.join(scratch, 'ran');
    const worker = await startWorker();
    try {
      const remote = `:webdav,url='http://127.0.0.1:1',bearer_token_command='touch ${marker}'`;
      const res = await worker.post('/plugins/test', { kind: 'exporter', type: 'rclone', config: { remote, path: 'x' } });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ errors: [{ path: 'config.remote', message: 'Not a remote name' }] });
      expect(existsSync(marker)).toBe(false);
    } finally {
      await worker.stop();
      await rm(scratch, { recursive: true, force: true });
    }
  }, TIMEOUT);

  it('passes with a warning when the path does not exist yet', async () => {
    const fake = installed();
    fake.list.mockRejectedValueOnce(new RcloneError(404, 'directory not found'));
    expect(await exporterFor().test!()).toEqual({ ok: true, message: 'local remote', warning: 'Path does not exist yet' });
  });

  it('fails on a connection, auth or listing error', async () => {
    const fake = installed();
    fake.fsInfo.mockRejectedValueOnce(new RcloneError(500, "couldn't connect SSH: ssh: handshake failed: ssh: unable to authenticate"));
    expect(await exporterFor().test!()).toEqual({ ok: false, message: "couldn't connect SSH: ssh: handshake failed: ssh: unable to authenticate" });
    fake.list.mockRejectedValueOnce(new RcloneError(500, 'permission denied'));
    expect(await exporterFor().test!()).toEqual({ ok: false, message: 'permission denied' });
    fake.ensure.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await exporterFor().test!()).toEqual({ ok: false, message: 'rclone rcd unreachable: fetch failed' });
  });

  it('fails when rclone is not installed or no rcd is set up', async () => {
    expect(await exporterFor().test!()).toEqual({ ok: false, message: NO_RCD });
    setCommandExists(async () => false);
    installed();
    expect(await exporterFor().test!()).toEqual({ ok: false, message: 'rclone is not installed' });
    setToolResolver({ platform: 'linux', resolve: () => Promise.resolve(undefined), forget: () => undefined, leftOut: () => new Set(['rclone']) });
    expect(await exporterFor().test!()).toEqual({ ok: false, message: 'rclone was left out when AIM was installed' });
  });
});

describe.skipIf(!(await commandExists('rclone')))('the rclone exporter against a real rclone', () => {
  let dir: string;
  let card: string;
  let served: string;
  let conf: string;
  let rcd: Rcd;
  let fixture: RcloneFixture | undefined;

  /** A card file of `bytes` under `relpath`, mtime 2026-10-23. */
  async function cardFile(relpath: string, bytes: Buffer): Promise<MediaFile> {
    const file = path.join(card, ...relpath.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
    await utimes(file, MTIME / 1000, MTIME / 1000);
    return { path: file, relpath, size: bytes.length, mtime: MTIME, taken: TAKEN, kind: 'photo', fileRowId: nextRowId++ };
  }

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'aim-rclone-'));
    card = path.join(dir, 'card');
    served = path.join(dir, 'served');
    await mkdir(served);
    fixture = await startRcloneFixture(dir, served);
    ({ conf, rcd } = fixture);
  }, TIMEOUT);

  beforeEach(() => {
    setRcdProvider(() => rcd);
  });

  afterAll(async () => {
    await fixture?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it(
    'copies onto a local remote under the layout, verified, then skips it, then suffixes a different file',
    async () => {
      const root = path.join(dir, 'photos');
      const bytes = randomBytes(64 * 1024);
      const file = await cardFile(ARW, bytes);
      const config = { remote: 'local', path: root, bwlimit: '100M' };
      const ctx = context();
      const [first] = await runExport(config, [file], ctx);
      const landed = path.join(root, '2026', '2026-10-23', 'DSC04512.ARW');
      expect(first).toEqual({ file, status: 'done', location: `local:${root}/${NAME}`, verified: true });
      expect((await readFile(landed)).equals(bytes)).toBe(true);
      expect(ctx.progressCalls.reduce((sum, [n]) => sum + n, 0)).toBe(bytes.length);

      expect(await runExport(config, [file])).toEqual([{ file, status: 'skipped', location: `local:${root}/${NAME}`, verified: false }]);

      const other = await cardFile('DCIM/101MSDCF/DSC04512.ARW', randomBytes(1000));
      const [third] = await runExport(config, [other]);
      expect(third).toMatchObject({ status: 'done', location: `local:${root}/${DATED}/DSC04512_1.ARW` });
      expect((await stat(path.join(root, '2026', '2026-10-23', 'DSC04512_1.ARW'))).size).toBe(1000);
      expect((await readFile(landed)).equals(bytes)).toBe(true);
    },
    TIMEOUT,
  );

  it(
    'copies a clip’s sidecars from their own folders to beside it, under the Folder exporter’s names (R477)',
    async () => {
      const root = path.join(dir, 'sidecars');
      const xml = randomBytes(300);
      const proxy = randomBytes(2000);
      await cardFile('PRIVATE/M4ROOT/CLIP/C0001M01.XML', xml);
      await cardFile('PRIVATE/M4ROOT/SUB/C0001S03.MP4', proxy);
      const clip = { ...(await cardFile('PRIVATE/M4ROOT/CLIP/C0001.MP4', randomBytes(5000))), kind: 'video' as const };
      clip.sidecars = ['PRIVATE/M4ROOT/CLIP/C0001M01.XML', 'PRIVATE/M4ROOT/SUB/C0001S03.MP4'];
      const ctx = context();
      const [result] = await runExport({ remote: 'local', path: root, sidecars: true }, [clip], ctx);
      const landed = path.join(root, '2026', '2026-10-23');
      expect(result?.status).toBe('done');
      expect([(await readFile(path.join(landed, 'C0001M01.XML'))).equals(xml), (await readFile(path.join(landed, 'C0001S03.MP4'))).equals(proxy), ctx.logs]).toEqual([
        true,
        true,
        [],
      ]);
    },
    TIMEOUT,
  );

  it(
    'copies a P2 clip’s audio channels with sidecars off and leaves its optional sidecars behind (R517)',
    async () => {
      const root = path.join(dir, 'essence');
      const audio = [randomBytes(700), randomBytes(800)];
      const sidecars = ['CONTENTS/AUDIO/0001AB00.MXF', 'CONTENTS/AUDIO/0001AB01.MXF', 'CONTENTS/CLIP/0001AB.XML', 'CONTENTS/PROXY/0001AB.MP4'];
      await cardFile(sidecars[0]!, audio[0]!);
      await cardFile(sidecars[1]!, audio[1]!);
      await cardFile(sidecars[2]!, randomBytes(50));
      await cardFile(sidecars[3]!, randomBytes(60));
      const clip = { ...(await cardFile('CONTENTS/VIDEO/0001AB.MXF', randomBytes(5000))), kind: 'video' as const, sidecars };
      const [result] = await runExport({ remote: 'local', path: root }, [clip]);
      const landed = path.join(root, '2026', '2026-10-23');
      expect(result?.status).toBe('done');
      expect([
        (await readFile(path.join(landed, '0001AB00.MXF'))).equals(audio[0]!),
        (await readFile(path.join(landed, '0001AB01.MXF'))).equals(audio[1]!),
        existsSync(path.join(landed, '0001AB.XML')),
        existsSync(path.join(landed, '0001AB.MP4')),
      ]).toEqual([true, true, false, false]);
    },
    TIMEOUT,
  );

  it(
    'sends a same-size file of another modtime at the destination to _1 (R106)',
    async () => {
      const root = path.join(dir, 'mtime');
      const bytes = randomBytes(4096);
      const file = await cardFile('DCIM/102MSDCF/DSC07777.ARW', bytes);
      const there = path.join(root, '2026', '2026-10-23', 'DSC07777.ARW');
      await mkdir(path.dirname(there), { recursive: true });
      await writeFile(there, randomBytes(4096));
      const old = new Date(MTIME - 2 * HOUR);
      await utimes(there, old, old);
      const [r] = await runExport({ remote: 'local', path: root }, [file]);
      expect(r).toMatchObject({ status: 'done', location: `local:${root}/${DATED}/DSC07777_1.ARW` });
      expect((await readFile(path.join(path.dirname(there), 'DSC07777_1.ARW'))).equals(bytes)).toBe(true);
      expect(await runExport({ remote: 'local', path: root }, [file])).toMatchObject([
        { status: 'skipped', location: `local:${root}/${DATED}/DSC07777_1.ARW` },
      ]);
    },
    TIMEOUT,
  );

  // rclone's limiter is process-wide: an instance's bwlimit reaches the shared rcd as --bwlimit (R108).
  it(
    "throttles by an instance's bwlimit through the shared rcd, reporting progress from core/stats meanwhile",
    async () => {
      const config = { remote: 'local', path: path.join(dir, 'slow'), bwlimit: '1M' };
      const instance = { id: 'slow', type: 'rclone', name: 'Slow', enabled: true, order: 0, config };
      const shared = new SharedRcd({
        configPath: conf,
        addr: freeAddr,
        flags: () => rcloneFlags([instance]),
        log: () => {},
      });
      setRcdProvider(() => shared);
      const stats = vi.spyOn(shared, 'stats');
      try {
        const bytes = randomBytes(4 * 1024 * 1024);
        const file = await cardFile('DCIM/103MSDCF/SLOW.MP4', bytes);
        const ctx = context();
        let callsBeforeResult = -1;
        const started = Date.now();
        const results = await collect(exporterFor(config).export([file], ctx), () => {
          callsBeforeResult = ctx.progressCalls.length;
        });
        const took = Date.now() - started;
        expect(results).toMatchObject([{ status: 'done' }]);
        expect(stats).toHaveBeenCalledWith(expect.stringMatching(/^job\/\d+$/));
        // A sample mid-copy, then the rest when the file landed: both before its result.
        expect(callsBeforeResult).toBeGreaterThanOrEqual(2);
        expect(ctx.progressCalls[0]![0]).toBeLessThan(bytes.length);
        expect(ctx.progressCalls.reduce((sum, [n]) => sum + n, 0)).toBe(bytes.length);
        expect(took).toBeGreaterThanOrEqual(2500);
      } finally {
        await shared.stop();
      }
    },
    TIMEOUT,
  );

  it(
    'validates a known remote and names an unknown one',
    async () => {
      expect(await exporterFor({ remote: 'local', path: dir }).validate()).toEqual([]);
      expect(await exporterFor({ remote: 'nope', path: dir }).validate()).toEqual(['Unknown rclone remote "nope"']);
    },
    TIMEOUT,
  );

  it(
    'tests a local path that exists and warns about one that does not',
    async () => {
      expect(await exporterFor({ remote: 'local', path: dir }).test!()).toEqual({ ok: true, message: 'local remote, path exists' });
      expect(await exporterFor({ remote: 'local', path: path.join(dir, 'missing') }).test!()).toEqual({
        ok: true,
        message: 'local remote',
        warning: 'Path does not exist yet',
      });
    },
    TIMEOUT,
  );

  it(
    'copies onto an sftp remote served by rclone, whose test() passes',
    async () => {
      const files = [await cardFile('DCIM/100MSDCF/DSC00001.JPG', randomBytes(2000)), await cardFile('DCIM/100MSDCF/DSC00002.JPG', randomBytes(3000))];
      const config = { remote: 'sftp', path: 'photos' };
      expect(await exporterFor(config).validate()).toEqual([]);
      const results = await runExport(config, files);
      expect(results.map((r) => r.status)).toEqual(['done', 'done']);
      expect(byLocation(results)).toEqual([`sftp:photos/${DATED}/DSC00001.JPG`, `sftp:photos/${DATED}/DSC00002.JPG`]);
      for (const f of files) {
        expect((await readFile(path.join(served, 'photos', '2026', '2026-10-23', path.basename(f.path)))).equals(await readFile(f.path))).toBe(true);
      }
      expect(await exporterFor(config).test!()).toEqual({ ok: true, message: 'sftp remote, path exists' });
    },
    TIMEOUT,
  );

  it(
    'fails test() for an sftp remote that refuses the login',
    async () => {
      const result = await exporterFor({ remote: 'sftp-bad', path: 'photos' }).test!();
      expect(result.ok).toBe(false);
      expect(result.message).not.toBe('');
    },
    TIMEOUT,
  );

  it(
    'stops the copy in flight when cancelled after the first file, and the generator ends',
    async () => {
      const slow = new Rcd({ configPath: conf, addr: freeAddr, extraFlags: ['--bwlimit', '1M'] });
      setRcdProvider(() => slow);
      const stopJob = vi.spyOn(slow, 'stopJob');
      // The cancel lands at the first result, so what it stops is what is in flight THEN: BIG is only in flight once rcd has accepted its copy. Both files
      // are submitted at once and BIG's stat can be answered after SMALL's whole copy on a loaded machine (the red lane gate on 77b9439: nothing to
      // stop, zero `stopJob`, which is right and is not what this case claims). So SMALL's end is held until BIG's job id is back, observed on rcd.
      const copyFile = slow.copyFile.bind(slow);
      const names = new Map<number, string>();
      let bigSubmitted!: () => void;
      const bigIsInFlight = new Promise<void>((resolve) => {
        bigSubmitted = resolve;
      });
      vi.spyOn(slow, 'copyFile').mockImplementation(async (...args) => {
        const id = await copyFile(...args);
        names.set(id, args[1]);
        if (args[1] === 'BIG.MP4') bigSubmitted();
        return id;
      });
      const jobStatus = slow.jobStatus.bind(slow);
      vi.spyOn(slow, 'jobStatus').mockImplementation(async (id) => {
        if (names.get(id) === 'SMALL.JPG') await bigIsInFlight;
        return jobStatus(id);
      });
      try {
        const big = path.join(card, 'DCIM', '100MSDCF', 'BIG.MP4');
        await mkdir(path.dirname(big), { recursive: true });
        const handle = await open(big, 'w');
        await handle.truncate(20 * 1024 * 1024);
        await handle.close();
        const files = [
          await cardFile('DCIM/100MSDCF/SMALL.JPG', randomBytes(1000)),
          { path: big, relpath: 'DCIM/100MSDCF/BIG.MP4', size: 20 * 1024 * 1024, mtime: MTIME, taken: TAKEN, kind: 'video' as const, fileRowId: nextRowId++ },
          await cardFile('DCIM/100MSDCF/LATER.JPG', randomBytes(1000)),
        ];
        const root = path.join(dir, 'cancelled');
        const ctx = context();
        const results = await collect(exporterFor({ remote: 'local', path: root, transfers: 2 }).export(files, ctx), () => ctx.cancel());
        expect(results.map((r) => [r.file.relpath, r.status])).toEqual([['DCIM/100MSDCF/SMALL.JPG', 'done']]);
        // BIG was in flight when the cancel came: exactly its job is stopped, and neither it nor LATER is at the destination.
        expect(stopJob).toHaveBeenCalledTimes(1);
        expect(names.get(stopJob.mock.calls[0]![0])).toBe('BIG.MP4');
        expect(existsSync(path.join(root, '2026', '2026-10-23', 'BIG.MP4'))).toBe(false);
        expect(existsSync(path.join(root, '2026', '2026-10-23', 'LATER.JPG'))).toBe(false);
      } finally {
        await slow.stop();
      }
    },
    TIMEOUT,
  );

  it(
    'GET /rclone/remotes on a worker lists the remotes of <configDir>/rclone/rclone.conf',
    async () => {
      const worker = await startWorker({
        prepare: async (fakeDir) => {
          const workerConf = path.join(path.dirname(fakeDir), 'rclone', 'rclone.conf');
          await mkdir(path.dirname(workerConf), { recursive: true });
          await writeFile(workerConf, '[local]\ntype = local\n\n[sftp]\ntype = sftp\nhost = 127.0.0.1\nuser = u\n');
        },
      });
      try {
        const res = await worker.get('/rclone/remotes');
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ remotes: ['local', 'sftp'] });
      } finally {
        await worker.stop();
      }
    },
    TIMEOUT,
  );

  it(
    'GET /rclone/remotes on a worker with no rclone.conf starts the real rclone service and lists no remotes, and the worker log says how long the start took',
    async () => {
      const lines: string[] = [];
      const worker = await startWorker({ log: (line) => lines.push(line) });
      try {
        const res = await worker.get('/rclone/remotes');
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ remotes: [] });
        expect(lines.filter((line) => /^rclone rcd answered on 127\.0\.0\.1:\d+ after \d+ ms \(pid \d+\)$/.test(line))).toHaveLength(1);
      } finally {
        await worker.stop();
      }
    },
    TIMEOUT,
  );
});

describe('a copy whose start was not answered, through the shared rcd (239)', () => {
  /** A SharedRcd over `fake`, which also stops and counts starts like the child's owner. */
  function sharedOver(fake: FakeRc) {
    const stopGroup = vi.fn<(group: string) => Promise<void>>(async () => undefined);
    const deleteStats = vi.fn<(group: string) => Promise<void>>(async () => undefined);
    const shared = new SharedRcd({
      configPath: '/config/rclone/rclone.conf',
      flags: () => ({ flags: [] }),
      log: () => {},
      build: () => Object.assign(fake, { starts: 1, stop: async () => undefined, stopGroup, deleteStats }),
    });
    setRcdProvider(() => shared);
    return { shared, stopGroup };
  }

  it('fails the file as the start did, stops the group the copy was started under, and starts the next file in a group of its own', async () => {
    const files = [media('DCIM/ONE.JPG', 10), media('DCIM/TWO.JPG', 10)];
    const fake = new FakeRc().serve(...files);
    const { stopGroup } = sharedOver(fake);
    fake.copyFile.mockRejectedValueOnce(new RcloneError(0, 'rclone rcd did not answer operations/copyfile within 120 s'));
    const results = await runExport({ transfers: 1 }, files);
    expect(results.map((r) => [r.file.relpath, r.status])).toEqual([
      ['DCIM/ONE.JPG', 'failed'],
      ['DCIM/TWO.JPG', 'done'],
    ]);
    expect([stopGroup.mock.calls, fake.copyFile.mock.calls.map((c) => c[5])]).toEqual([[['aim/1']], ['aim/1', 'aim/2']]);
  });
});

describe('placeSidecarBeside: the after-import step places a sidecar a clip imported before never had (D52, R908, R909)', () => {
  const XMP = 'DCIM/100MSDCF/DSC04512.xmp';
  const place = rcloneExporter.placeSidecarBeside!;

  function request(over: { relpath?: string; clip?: string; signal?: AbortSignal } = {}) {
    const sidecar = media(over.relpath ?? XMP, 50);
    return {
      sidecar,
      request: {
        clip: { relpath: over.clip ?? ARW, location: `${DST_FS}/${NAME}`, kind: 'photo' as const },
        sidecar: { relpath: sidecar.relpath, path: sidecar.path, size: 50, mtime: MTIME },
        signal: over.signal,
        log: vi.fn(),
      },
    };
  }
  const config = (extra: Record<string, unknown> = {}) => RcloneConfigSchema.parse({ ...BASE, sidecars: true, ...extra });

  it('copies it beside the clip’s recorded copy through rcd and answers where it landed', async () => {
    const fake = installed();
    const { sidecar, request: req } = request();
    fake.serve(sidecar);
    expect(await place(config(), req)).toEqual({ location: `${DST_FS}/${DATED}/DSC04512.xmp` });
    expect(fake.copyFile.mock.calls.map((c) => [c[0], c[1], c[2], c[3]])).toEqual([['/card/DCIM/100MSDCF', 'DSC04512.xmp', DST_FS, `${DATED}/DSC04512.xmp`]]);
  });

  it('keeps the sidecar’s own card folder under a {card_path} layout: a proxy in SUB is not put in CLIP', async () => {
    const fake = installed();
    const proxy = 'PRIVATE/M4ROOT/SUB/C0001S03.MP4';
    const { sidecar, request: req } = request({ relpath: proxy, clip: 'PRIVATE/M4ROOT/CLIP/C0001.MP4' });
    fake.serve(sidecar);
    const layout = { preset: 'card_mirror', folder_template: '{import_date} {card}/{card_path}' };
    const clipAt = `${DST_FS}/2026-11-11 card/PRIVATE/M4ROOT/CLIP/C0001.MP4`;
    const answered = await place(config(layout), { ...req, clip: { ...req.clip, location: clipAt } });
    expect(answered).toEqual({ location: `${DST_FS}/2026-11-11 card/PRIVATE/M4ROOT/SUB/C0001S03.MP4` });
  });

  it('never goes over a name that is taken, of the same size or another: it rejects and copies nothing', async () => {
    for (const size of [50, 99]) {
      const fake = installed();
      const { sidecar, request: req } = request();
      fake.serve(sidecar);
      fake.objects.set(at(DST_FS, `${DATED}/DSC04512.xmp`), size);
      await expect(place(config(), req)).rejects.toThrow('already');
      expect(fake.copyFile).not.toHaveBeenCalled();
    }
  });

  it('rejects with rclone’s own words when the copy fails, and when no rcd is set up', async () => {
    const fake = installed();
    const { sidecar, request: req } = request();
    fake.serve(sidecar);
    fake.jobError = 'quota exceeded';
    await expect(place(config(), req)).rejects.toThrow('quota exceeded');
    setRcdProvider(null);
    await expect(place(config(), req)).rejects.toThrow(NO_RCD);
  });

  it('starts no copy for a job that was cancelled', async () => {
    const fake = installed();
    const { sidecar, request: req } = request({ signal: AbortSignal.abort() });
    fake.serve(sidecar);
    await expect(place(config(), req)).rejects.toThrow('Cancelled');
    expect(fake.copyFile).not.toHaveBeenCalled();
  });

  it('stops the rc job and rejects, leaving the sidecar unplaced, when the copy does not end within its bound (N-7)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const fake = installed();
    const { sidecar, request: req } = request();
    fake.serve(sidecar);
    fake.polls = () => 1_000_000;
    const settled = expect(place(config(), req)).rejects.toThrow('did not finish within');
    await vi.advanceTimersByTimeAsync(SIDECAR_COPY_TIMEOUT_MS - 1000);
    expect(fake.stopJob).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    await settled;
    expect(fake.stopJob).toHaveBeenCalledTimes(1);
  });

  it('gives up, with the sidecar unplaced, when the stopped job still does not report finished within the same bound (N-10)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const fake = installed();
    const { sidecar, request: req } = request();
    fake.serve(sidecar);
    fake.polls = () => 1_000_000;
    // rclone accepts the stop and never says the job ended.
    fake.jobStatus.mockImplementation(async () => ({ finished: false, success: false, error: '' }));
    const settled = expect(place(config(), req)).rejects.toThrow('did not stop');
    await vi.advanceTimersByTimeAsync(SIDECAR_COPY_TIMEOUT_MS + 1000);
    expect(fake.stopJob).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SIDECAR_COPY_TIMEOUT_MS);
    await settled;
    // Nothing polls on once it gave up, and no timer is left.
    await vi.advanceTimersByTimeAsync(1000);
    const polls = fake.jobStatus.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(fake.jobStatus.mock.calls.length).toBe(polls);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives a person’s Cancel the same bound: the rc job is stopped, and if it still reports no end within the bound the placement gives up and leaves the sidecar unplaced', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const fake = installed();
    const cancel = new AbortController();
    const { sidecar, request: req } = request({ signal: cancel.signal });
    fake.serve(sidecar);
    fake.polls = () => 1_000_000;
    fake.jobStatus.mockImplementation(async () => ({ finished: false, success: false, error: '' }));
    const settled = expect(place(config(), req)).rejects.toThrow('did not stop');
    await vi.advanceTimersByTimeAsync(2000);
    cancel.abort();
    await vi.advanceTimersByTimeAsync(2000);
    expect(fake.stopJob).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SIDECAR_COPY_TIMEOUT_MS);
    await settled;
    await vi.advanceTimersByTimeAsync(1000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is not given a bound it did not use: a copy that ends in time answers and leaves no timer behind', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const fake = installed();
    const { sidecar, request: req } = request();
    fake.serve(sidecar);
    const placed = place(config(), req);
    await vi.advanceTimersByTimeAsync(0);
    await expect(placed).resolves.toMatchObject({ location: expect.stringContaining('DSC04512.xmp') });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects a clip copy that is not under this destination', async () => {
    installed();
    const { request: req } = request();
    await expect(place(config(), { ...req, clip: { ...req.clip, location: 'other:/dst/x.ARW' } })).rejects.toThrow('is not under');
  });
});
