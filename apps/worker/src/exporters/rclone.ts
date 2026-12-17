import path from 'node:path';
import pLimit from 'p-limit';
import type { LimitFunction } from 'p-limit';
import { z } from 'zod';
import { FolderLayoutSchema, keepsCardTree, refineLayout, resolvePath, validateLayout } from '@aim/core/layout';
import type { ExportContext, ExporterType, FileResult, MediaFile, SidecarBesideRequest, SidecarPlacement, TestResult } from '@aim/core/plugins';
import { Arrivals } from '../arrivals.ts';
import { messageOf } from '../errors.ts';
import { RCLONE_FLAG_ALLOWLIST, isAllowedFlag, isDeniedFlag } from '../rclone/flags.ts';
import type { RcClient } from '../rclone/flags.ts';
import { RcloneError } from '../rclone/rcd.ts';
import type { JobStatus, StatItem } from '../rclone/rcd.ts';
import { isEssentialSidecar } from '../scan-pairing.ts';
import { commandExists, SysError } from '../sys.ts';
import { notInstalledWords } from '../tools.ts';
import { DestinationClaims, foldCase } from './claims.ts';
import { sidecarFolderSegments } from './sidecar-beside.ts';
import { SIDECAR_SUFFIXES, collisionSuffix, existingSource, sidecarName, sidecarSources, suffixOfCopy } from './sidecar-paths.ts';
import { withSuffix } from './folder.ts';
import { hardCancelled } from './hard.ts';

/**
 * A remote's bare name, never a connection string: rc builds a `:backend,opt=…` backend on the
 * fly, whose options can run programs (R105).
 */
export const REMOTE_NAME = /^\w[\w .@+-]*$/;

/** One rate, as rclone's size suffixes write it: `20M`, `1.5G`, `512k` (a bare number is KiB/s). */
const RATE = /^\d+(?:\.\d+)?[BKMGTP]?$/i;
/** One timetable entry: an optional day, the time, and the bandwidth from then on. */
const TIMETABLE_ENTRY = /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)-)?([01]\d|2[0-3]):[0-5]\d,(\S+)$/;
const NOT_A_BWLIMIT = 'Not a bandwidth limit (e.g. 20M, 10M:1M or 08:00,5M 23:00,off)';
const FLAG_NOT_ALLOWED = 'Flag not allowed';

/** `off`, or a rate optionally followed by `:<rate|off>` (upload:download). */
function isBandwidth(text: string): boolean {
  if (text === 'off') return true;
  const [up = '', down, ...rest] = text.split(':');
  return rest.length === 0 && RATE.test(up) && (down === undefined || down === 'off' || RATE.test(down));
}

const isTimetableEntry = (entry: string): boolean => isBandwidth(TIMETABLE_ENTRY.exec(entry)?.[2] ?? '');

/**
 * A `--bwlimit` rclone takes: empty (none), one bandwidth, or a timetable of entries separated by
 * single spaces. Checked here, as one bad value would keep the shared rcd from starting.
 */
function isBwlimit(text: string): boolean {
  return text === '' || isBandwidth(text) || text.split(' ').every((entry) => isTimetableEntry(entry));
}

// The templates' syntax is checked here, so Settings and a card's override refuse one that cannot render.
// `sidecars` is the layout's option: after a clip lands, each sidecar of its pairing follows it (R477).
export const RcloneConfigSchema = FolderLayoutSchema.extend({
  remote: z.string().regex(REMOTE_NAME, 'Not a remote name').meta({ options: 'rclone/remotes' }),
  path: z.string().default(''),
  transfers: z.number().int().min(1).max(32).default(4),
  checksum: z.boolean().default(true),
  // rclone's limiter is process-wide: the shared rcd starts with one `--bwlimit` (R108), trimmed.
  bwlimit: z
    .string()
    .refine((text) => isBwlimit(text.trim()), NOT_A_BWLIMIT)
    .default('')
    .meta({ description: 'Bandwidth limit shared by every rclone instance, e.g. 20M or a timetable 08:00,5M 23:00,off' }),
  // A flag off the allowlist is not also checked against the deny list: one issue per flag.
  extra_flags: z
    .array(
      z
        .string()
        .regex(RCLONE_FLAG_ALLOWLIST, { message: FLAG_NOT_ALLOWED, abort: true })
        .refine((f) => !isDeniedFlag(f), FLAG_NOT_ALLOWED),
    )
    .default([]),
}).superRefine(refineLayout);
export type RcloneConfig = z.infer<typeof RcloneConfigSchema>;

const RCLONE = 'rclone';
export const NOT_INSTALLED = 'rclone is not installed';
export const NO_RCD = 'No rclone rcd is set up in this process';
const CANCELLED = 'Cancelled';
/** Why a sidecar name was not written: another import running now holds it (R791). */
const HELD_ELSEWHERE = 'is held by another import running now';
const CLIP_OF_JOB = 'is the name of a file of this job';
const COPY_FAILED = 'rclone copy failed';
/**
 * How long the after-import step waits for the rc job that copies one sidecar before it stops the job and leaves the sidecar unplaced (N-7). A sidecar is
 * a few kilobytes, so this is the bound rcd gives any other call (`CALL_TIMEOUT_MS`, above rclone's own connect timeout): a remote that has not finished by
 * then is not going to, and the job's end must not wait for it.
 */
export const SIDECAR_COPY_TIMEOUT_MS = 120_000;
const PATH_MISSING = 'Path does not exist yet';
/** `job/status` is polled at once, then after 50, 100, 200 and 400 ms, then every 500 ms. */
const FIRST_POLL_MS = 50;
const POLL_MS = 500;
/** How often `core/stats` is sampled for the bytes of the copies in flight. */
const STATS_MS = 1000;

let provider: (() => RcClient) | null = null;
let lookup: typeof commandExists | null = null;

/**
 * Installs how `validate()`, `test()` and `export()` reach the worker's rcd (R90); null removes
 * it. The returned function removes `fn` again, unless another provider has replaced it.
 */
export function setRcdProvider(fn: (() => RcClient) | null): () => void {
  provider = fn;
  return () => {
    if (provider === fn) provider = null;
  };
}

/** Test seam: replace the lookup for `rclone` (the tools folder, then PATH); null restores `commandExists`. */
export function setCommandExists(fn: typeof commandExists | null): void {
  lookup = fn;
}

/** Whether the rclone binary is found: in the tools folder or on PATH (a `.cmd` shim counts as found; running it says what is wrong). */
export function rcloneInstalled(): Promise<boolean> {
  return (lookup ?? commandExists)(RCLONE);
}

/** The rcd of the installed provider; undefined when none is installed. */
export const installedRcd = (): RcClient | undefined => provider?.();

/** `p` without trailing slashes; a root `/` stays. */
function trimSlashes(p: string): string {
  let end = p.length;
  while (end > 1 && p[end - 1] === '/') end--;
  return p.slice(0, end);
}

const fsOf = (config: RcloneConfig): string => `${config.remote}:${trimSlashes(config.path)}`;

/** The rclone path of `remote` under `dstFs`. */
function locationOf(dstFs: string, remote: string): string {
  return dstFs.endsWith(':') || dstFs.endsWith('/') ? dstFs + remote : `${dstFs}/${remote}`;
}

/** `remote:path`, and the file's layout rendered relative to it. */
export function destFor(
  config: RcloneConfig,
  file: MediaFile,
  ctx: ExportContext,
  ext = path.posix.extname(file.relpath),
): { dstFs: string; dstRemote: string } {
  const rendered = resolvePath('/', config, ctx.tokenContext(file), ext);
  return { dstFs: fsOf(config), dstRemote: rendered.slice(1) };
}

/** A failed rc call as a message: rclone's own words, or why rcd could not be reached. */
function rcError(err: unknown): string {
  if (err instanceof RcloneError || err instanceof SysError) return err.message;
  return `rclone rcd unreachable: ${messageOf(err)}`;
}

const isDirNotFound = (err: unknown): boolean =>
  err instanceof RcloneError && err.message.toLowerCase().includes('directory not found');

const flagProblems = (flags: string[]): string[] =>
  flags.filter((f) => !isAllowedFlag(f)).map((f) => `${FLAG_NOT_ALLOWED}: ${f}`);

/** Starts rcd; why `remote` cannot be used when rclone.conf has no remote of that name. */
export async function unknownRemote(rcd: RcClient, remote: string): Promise<string | undefined> {
  await rcd.ensure();
  const remotes = await rcd.listRemotes();
  return remotes.includes(remote) ? undefined : `Unknown rclone remote "${remote}"`;
}

/** Why `remote` cannot be written: no rclone, no rcd, or a name rclone.conf does not have. */
async function remoteProblems(remote: string): Promise<string[]> {
  if (!(await rcloneInstalled())) return [notInstalledWords('rclone')];
  const rcd = installedRcd();
  if (rcd === undefined) return [NO_RCD];
  try {
    const unknown = await unknownRemote(rcd, remote);
    return unknown === undefined ? [] : [unknown];
  } catch (err) {
    return [rcError(err)];
  }
}

async function validateRclone(cfg: RcloneConfig): Promise<string[]> {
  return [...validateLayout(cfg), ...flagProblems(cfg.extra_flags), ...(await remoteProblems(cfg.remote))];
}

/** Lists the destination root one level deep: it exists, or it is made by the first copy. */
async function listRoot(rcd: RcClient, dstFs: string, name: string): Promise<TestResult> {
  try {
    await rcd.list(dstFs, '', 1);
    return { ok: true, message: `${name} remote, path exists` };
  } catch (err) {
    if (!isDirNotFound(err)) throw err;
    return { ok: true, message: `${name} remote`, warning: PATH_MISSING };
  }
}

async function testRclone(cfg: RcloneConfig): Promise<TestResult> {
  if (!(await rcloneInstalled())) return { ok: false, message: notInstalledWords('rclone') };
  const rcd = installedRcd();
  if (rcd === undefined) return { ok: false, message: NO_RCD };
  const dstFs = fsOf(cfg);
  try {
    // A name rclone.conf lacks never reaches fsinfo or list, which would build a backend from it (R105).
    const unknown = await unknownRemote(rcd, cfg.remote);
    if (unknown !== undefined) return { ok: false, message: unknown };
    const { Name } = await rcd.fsInfo(dstFs);
    return await listRoot(rcd, dstFs, Name);
  } catch (err) {
    return { ok: false, message: rcError(err) };
  }
}

const failure = (file: MediaFile, error: string): FileResult => ({ file, status: 'failed', error });
/** The job's cancel ended this file: the importer leaves it unreported (`FileResult.aborted`). */
const cancelled = (file: MediaFile): FileResult => ({ ...failure(file, CANCELLED), aborted: true });

/** Why a sidecar was not copied, in words that need no rc wrapper. */
class SidecarProblem extends Error {}

/** The placement stopped waiting for a copy job that did not report an end after it was stopped (N-10): the job is left to end on its own. */
class GaveUp extends SidecarProblem {}

type SidecarPlaced = 'placed' | 'left' | 'claimed' | 'held' | 'clip';

/**
 * An optional sidecar whose name is taken is refused (`held` by another import, `clip` for a clip of this job, else `claimed` by a sidecar of
 * this run); an essential one tries the next name.
 */
function refusedSidecar(essential: boolean, why: 'elsewhere' | 'clip' | 'sidecar'): SidecarPlaced | 'next' {
  if (essential) return 'next';
  if (why === 'elsewhere') return 'held';
  return why === 'clip' ? 'clip' : 'claimed';
}

/** A sidecar's claim on a destination name (R787): `placed` settles with whether the claimant put its bytes there; `settle` is idempotent. */
interface SidecarClaim {
  pending: boolean;
  readonly placed: Promise<boolean>;
  settle(placed: boolean): void;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What a name at the destination holds for a file: nothing, the file itself, or something else. */
type Probe = 'free' | 'same' | 'taken';

/** One hour in ns: a `Precision` this coarse is rclone's ModTimeNotSupported. */
const NO_MODTIME_PRECISION_NS = 3_600_000_000_000;
const MIN_MODTIME_SLACK_MS = 1000;

/** How far apart two modtimes on a backend of `precisionNs` may be for one file; undefined when it keeps none. */
function modTimeSlack(precisionNs: number): number | undefined {
  return precisionNs >= NO_MODTIME_PRECISION_NS ? undefined : Math.max(MIN_MODTIME_SLACK_MS, precisionNs / 1e6);
}

/**
 * The file itself is a file of its size whose modtime is within `slackMs` of its own; on a
 * backend without modtimes (`slackMs` undefined) the size alone decides (R106).
 */
function probe(item: StatItem | null, file: MediaFile, slackMs: number | undefined): Probe {
  if (item === null) return 'free';
  if (item.IsDir || item.Size !== file.size) return 'taken';
  if (slackMs === undefined) return 'same';
  return Math.abs(Date.parse(item.ModTime) - file.mtime) <= slackMs ? 'same' : 'taken';
}

/**
 * The registry key of an rclone location, apart from every folder path, case-folded (R789): many backends ignore case (an SMB share,
 * Windows or macOS storage), so two names that differ only in case, copied in parallel, must not both be written.
 */
const claimKeyOf = (location: string): string => `rclone ${foldCase(location)}`;

/** A copy job in flight: its file and how many of its bytes progress has had. */
interface InFlight {
  readonly file: MediaFile;
  reported: number;
}

/**
 * One `export()` call: each file is an async `operations/copyfile` job under a limit of
 * `transfers`, its destination name claimed in the process (R38), and a `core/stats` sampler
 * turns the bytes of the jobs in flight into progress. Exported for the tests: `untilCancelled` drops every result once the job is
 * cancelled, so only `results()` shows the `aborted` mark the exporter puts on the files a cancel ended.
 */
export class RcloneExport {
  private readonly limit: LimitFunction;
  private readonly started: Array<Promise<void>> = [];
  /** Results in the order they land. */
  private readonly arrivals = new Arrivals<FileResult>();
  private readonly jobs = new Map<number, InFlight>();
  /** Each job's `job/stop`, sent at most once, and whether it landed. */
  private readonly stops = new Map<number, Promise<boolean>>();
  private readonly claims: DestinationClaims;
  /**
   * The remotes a sidecar (the card's or a transform's) claimed this run (lower-cased), across all files and their parallel transfers. A claim is
   * taken in one synchronous step before the name is probed, so two files cannot both see it free and both write, and it is a promise of the
   * claimant's outcome: a second claimant waits for it, is left out if the first placed its bytes, and takes the name if the first failed (R787).
   */
  private readonly sidecarClaims = new Map<string, SidecarClaim>();
  private readonly dstFs: string;
  private readonly cfg: RcloneConfig;
  private readonly ctx: ExportContext;
  private readonly rcd: RcClient;
  private stopped = false;
  /** Set by `abandon`: a job that was stopped and still reports no end is no longer waited for (N-10). */
  private abandoned = false;
  private verified = false;
  /** How far apart modtimes may be for one file at the destination; undefined: it keeps none. */
  private modTimeSlackMs: number | undefined;
  private sampler: NodeJS.Timeout | undefined;
  private sampling: Promise<void> | undefined;

  constructor(cfg: RcloneConfig, ctx: ExportContext, rcd: RcClient) {
    this.cfg = cfg;
    this.ctx = ctx;
    this.rcd = rcd;
    this.limit = pLimit(cfg.transfers);
    this.dstFs = fsOf(cfg);
    // Keyed by the job's signal: the job queue keeps the names it claims until the job has ended (R791).
    this.claims = new DestinationClaims(claimKeyOf, ctx.signal);
  }

  /** Every file's result as it lands; every file fails when rcd or the destination cannot be reached. */
  async *results(files: MediaFile[]): AsyncGenerator<FileResult> {
    const problem = await this.prepare();
    if (problem !== undefined) {
      yield* files.map((file) => failure(file, problem));
      return;
    }
    this.sampler = setInterval(() => this.sampleOnce(), STATS_MS);
    for (const file of files) this.started.push(this.limit(() => this.run(file)));
    // An async generator awaits a yielded promise before handing the value out.
    for (let left = files.length; left > 0; left--) yield this.arrivals.take();
  }

  /** Stops waiting for any copy job: they are left to end on their own (N-10). */
  abandon(): void {
    this.abandoned = true;
  }

  /** Stops the jobs still in flight and waits for every task, so nothing outlives the call. */
  async finish(): Promise<void> {
    this.stopped = true;
    clearInterval(this.sampler);
    await Promise.allSettled([...this.jobs.keys()].map((id) => this.stopJob(id)));
    await Promise.allSettled([...this.started, this.sampling]);
    this.claims.release();
  }

  /** No new file or copy starts: the job was stopped, softly (an orderly stop of the worker) or hard, or this export was finished. */
  private isStopped(): boolean {
    return this.stopped || this.ctx.cancelled();
  }

  /** What is in flight ends now: a hard cancel (a person's, a pulled card, Quit now) or this export was finished. A soft stop lets a copy in flight land (D154). */
  private isHardStopped(): boolean {
    return this.stopped || hardCancelled(this.ctx);
  }

  /** Starts rcd and reads the destination's hashes and modtime precision; the problem when it cannot. */
  private async prepare(): Promise<string | undefined> {
    try {
      await this.rcd.ensure();
      const { Hashes, Precision } = await this.rcd.fsInfo(this.dstFs);
      this.verified = this.cfg.checksum && Hashes.length > 0;
      this.modTimeSlackMs = modTimeSlack(Precision);
      return undefined;
    } catch (err) {
      return rcError(err);
    }
  }

  private async run(file: MediaFile): Promise<void> {
    this.arrivals.push(await this.exportFile(file));
  }

  /** Never throws: a layout or rc error becomes a `failed` result. */
  private async exportFile(file: MediaFile): Promise<FileResult> {
    // No byte moved yet: the file is named from the start of its export to its recorded result (the look at the destination, the copy, the sidecars that follow
    // it), so a stop that waits for it can say which one it is waiting for (D154). A file that never starts has its result reported all the same.
    this.ctx.progress(0, file.relpath);
    if (this.isStopped()) return cancelled(file);
    let remote: string;
    try {
      remote = destFor(this.cfg, file, this.ctx).dstRemote;
    } catch (err) {
      return failure(file, messageOf(err));
    }
    try {
      return await this.place(file, remote);
    } catch (err) {
      return failure(file, rcError(err));
    }
  }

  private async place(file: MediaFile, remote: string): Promise<FileResult> {
    const target = await this.target(file, remote, 0);
    const location = locationOf(this.dstFs, target.remote);
    if (target.present) {
      // A retry finds the clip already there: its essential files that did not land the first time follow it now (R520).
      const placed: string[] = [];
      const lost = await this.copySidecars(file, target.remote, collisionSuffix(remote, target.remote), true, placed);
      const sidecars = placed.length > 0 ? { sidecars: placed } : {};
      if (lost !== undefined) return { file, status: 'failed', location, error: lost, ...sidecars };
      return { file, status: 'skipped', location, verified: false, ...sidecars };
    }
    // A cancel that landed during the stat starts no copy.
    if (this.isStopped()) return cancelled(file);
    const result = await this.copy(file, target.remote, location);
    if (result.status !== 'done') return result;
    // The clip landed but is incomplete without its essential files: failed for this instance, and a retry copies them (R520).
    const placed: string[] = [];
    const lost = await this.copySidecars(file, target.remote, collisionSuffix(remote, target.remote), false, placed);
    const sidecars = placed.length > 0 ? { sidecars: placed } : {};
    return lost === undefined ? { ...result, ...sidecars } : { file, status: 'failed', location, error: lost, ...sidecars };
  }

  /**
   * Sidecars are auxiliary: one that cannot be copied is a warning and never fails the file (R477). With `sidecars` off
   * the clip's essential files (a P2 clip's audio channels, R517) are still copied, and one that cannot be copied
   * fails the clip (R520): the first such failure comes back as the message. `again`: the clip was already there (a
   * retry), so only its essential files are wanted. `placed` collects the relpaths this run copied to the remote (`FileResult.sidecars`, D1, R745).
   * It reports no `sidecarAt` location: rclone never overwrites a file (R862, a name taken takes `_n`; a name a clip of this job holds is not written either), so a later job cannot replace a placed sidecar, and the
   * record the importer writes carries the remote's identity only (D49, R870), which the step compares with the instance's now.
   */
  private async copySidecars(file: MediaFile, remote: string, suffix: string, again: boolean, placed: string[]): Promise<string | undefined> {
    const wanted = (file.sidecars ?? []).filter((relpath) => isEssentialSidecar(relpath) || (this.cfg.sidecars && !again));
    const lost = await Promise.all(
      wanted.map((relpath) =>
        this.copySidecar(file, relpath, remote, suffix).then(
          (copied) => {
            if (copied) placed.push(relpath);
            return undefined;
          },
          (err: unknown) => {
            const message = `Sidecar ${relpath} not copied: ${err instanceof SidecarProblem ? err.message : rcError(err)}`;
            this.ctx.log('warn', message);
            return isEssentialSidecar(relpath) ? message : undefined;
          },
        ),
      ),
    );
    // What a transform made for the file follows it whatever the option says (R537); a failure is a warning, never the clip's.
    await Promise.all((file.derivedSidecars ?? []).map((from) => this.copyDerivedSidecar(file, from, remote, suffix)));
    return lost.find((message) => message !== undefined);
  }

  /** A sidecar a transform made (R537), from the work dir to beside the clip under the clip's stem; its failure is a warning. */
  private async copyDerivedSidecar(file: MediaFile, from: string, remote: string, suffix: string): Promise<void> {
    try {
      // The file is in flight (its clip landed): a soft stop lets its sidecars follow it.
      if (this.isHardStopped()) return;
      const source = await existingSource([from]);
      if (source === undefined) throw new SidecarProblem('not found in the work folder');
      const named = path.posix.join(path.posix.dirname(remote), sidecarName(file.relpath, path.basename(from), path.posix.basename(remote), suffix));
      // A RAW and a JPEG of one shot share a stem, so their sidecars share a name: the first placed keeps it, the other is left out quietly.
      const placed = await this.placeSidecar(named, source.size, false, path.basename(from), (dst) => this.copySidecarFile(source.path, dst));
      if (placed === 'claimed') {
        this.ctx.log('info', `Sidecar ${path.basename(from)} made for ${file.relpath} not copied: ${named} was already placed for another file of this job`);
      } else if (placed === 'held') {
        this.ctx.log('info', `Sidecar ${path.basename(from)} made for ${file.relpath} not copied: ${named} ${HELD_ELSEWHERE}`);
      } else if (placed === 'clip') {
        this.ctx.log('info', `Sidecar ${path.basename(from)} made for ${file.relpath} not copied: ${named} ${CLIP_OF_JOB}`);
      } else if (placed === 'left') {
        this.ctx.log('info', `Sidecar ${path.basename(from)} made for ${file.relpath}: ${named} already holds a file of the same size, left as it is`);
      }
    } catch (err) {
      this.ctx.log('warn', `Sidecar ${path.basename(from)} made by a transform not copied: ${err instanceof SidecarProblem ? err.message : rcError(err)}`);
    }
  }

  /** One local file to `dstRemote`, waited for; a failed job is a `SidecarProblem`. */
  private async copySidecarFile(from: string, dstRemote: string): Promise<void> {
    const id = await this.rcd.copyFile(path.dirname(from), path.basename(from), this.dstFs, dstRemote, {
      CheckSum: this.cfg.checksum,
      IgnoreChecksum: !this.cfg.checksum,
      Transfers: this.cfg.transfers,
    });
    const status = await this.waitJob(id, 0);
    if (!status.success) throw new SidecarProblem(status.error || COPY_FAILED);
  }

  /**
   * One sidecar to beside the clip's remote, named as the folder exporter names it (`sidecarName`), from where it is
   * read (`sidecarSources`: the card's own folder for it, or beside a copy an earlier exporter moved). A different file
   * under that name is never overwritten; the same one is left as it is. True when this run copied it.
   */
  private async copySidecar(file: MediaFile, relpath: string, remote: string, suffix: string): Promise<boolean> {
    if (this.isHardStopped()) return false;
    const from = await existingSource(sidecarSources(file, relpath));
    if (from === undefined) throw new SidecarProblem('not found on the card');
    // Beside the clip, unless the layout keeps the card's tree (`{card_path}`): then the sidecar lands at its own folder on the card.
    const folder = keepsCardTree(this.cfg) ? path.posix.dirname(destFor(this.cfg, { ...file, relpath }, this.ctx, path.posix.extname(file.relpath)).dstRemote) : path.posix.dirname(remote);
    const named = path.posix.join(folder, sidecarName(file.relpath, relpath, path.posix.basename(remote), suffix));
    // An essential file whose name another file of a different size holds, or another sidecar claimed, takes the next free `_n`, as the clip does (M9).
    const placed = await this.placeSidecar(named, from.size, isEssentialSidecar(relpath), relpath, (dst) => this.copySidecarFile(from.path, dst));
    if (placed === 'claimed') this.ctx.log('info', `Sidecar ${relpath} not copied: ${named} was already claimed by another sidecar of this job`);
    if (placed === 'held') this.ctx.log('info', `Sidecar ${relpath} not copied: ${named} ${HELD_ELSEWHERE}`);
    if (placed === 'clip') this.ctx.log('info', `Sidecar ${relpath} not copied: ${named} ${CLIP_OF_JOB}`);
    return placed === 'placed';
  }

  /**
   * Places one card sidecar beside the copy of a clip an earlier job recorded (`ExporterType.placeSidecarBeside`, D52, R908, R909), through the same
   * claim, probe and copy job as an in-job sidecar (cancel and polling included): in the folder the layout gives it for that clip, never over a name that is
   * taken. Rejects with a `SidecarProblem` saying why when it was not placed.
   */
  async placeBeside(request: SidecarBesideRequest): Promise<SidecarPlacement> {
    const { clip, sidecar } = request;
    const prefix = this.dstFs.endsWith(':') || this.dstFs.endsWith('/') ? this.dstFs : `${this.dstFs}/`;
    if (!clip.location.startsWith(prefix)) throw new SidecarProblem(`${clip.location} is not under ${this.dstFs}`);
    const clipRemote = clip.location.slice(prefix.length);
    const inside = path.posix.dirname(clipRemote);
    const folder = sidecarFolderSegments(this.cfg, clip, sidecar.relpath, inside === '.' ? [] : inside.split('/'));
    const named = path.posix.join(...folder, sidecarName(clip.relpath, sidecar.relpath, path.posix.basename(clipRemote), suffixOfCopy(clip.relpath, clipRemote)));
    await this.rcd.ensure();
    let landed = named;
    const placed = await this.placeSidecar(named, sidecar.size, isEssentialSidecar(sidecar.relpath), sidecar.relpath, (dst) => {
      landed = dst;
      return this.copySidecarFile(sidecar.path, dst);
    });
    if (placed !== 'placed') throw new SidecarProblem(`${named} ${placed === 'held' ? HELD_ELSEWHERE : 'is already taken there'}; it is not overwritten`);
    return { location: locationOf(this.dstFs, landed) };
  }

  /**
   * The claim on `name`: undefined when another sidecar of this run placed its bytes there, else the claim itself, taken synchronously. A claimant
   * still copying is waited for (said once in the log): if it fails the name is released and this one takes it (R787).
   */
  private async claimSidecarName(name: string, label: string): Promise<SidecarClaim | undefined> {
    const key = foldCase(name);
    for (let holder = this.sidecarClaims.get(key); holder !== undefined; holder = this.sidecarClaims.get(key)) {
      if (holder.pending) this.ctx.log('info', `Sidecar ${label} waits for ${name}, being copied for another file of this job`);
      if (await holder.placed) return undefined;
    }
    let settle!: (placed: boolean) => void;
    const placed = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    const claim: SidecarClaim = { pending: true, placed, settle: () => undefined };
    claim.settle = (ok) => {
      if (!claim.pending) return;
      claim.pending = false;
      if (!ok && this.sidecarClaims.get(key) === claim) this.sidecarClaims.delete(key);
      settle(ok);
    };
    this.sidecarClaims.set(key, claim);
    return claim;
  }

  /**
   * Puts one sidecar of `size` bytes at `named` through `copy`, or at the next free `_n` for an `essential` one: the name is claimed before it is
   * probed, so nothing of this run is overwritten. A name another sidecar of the run holds, or a file of another size or a folder holds on the
   * remote, is refused for an optional sidecar (`claimed`, or a `SidecarProblem` naming the file) and skipped for an essential one. A file of the
   * same size already there is left as it is (`left`). A name another import running now holds (R791) is never written either: refused for
   * an optional sidecar (`held`), skipped for an essential one.
   */
  private async placeSidecar(named: string, size: number, essential: boolean, label: string, copy: (dst: string) => Promise<void>): Promise<SidecarPlaced> {
    for (let n = 0; ; n += 1) {
      const outcome = await this.placeSidecarAt(n === 0 ? named : withSuffix(named, n), size, essential, label, copy); // NOSONAR S9382 the names are tried in turn, each after the one before was refused
      if (outcome !== 'next') return outcome;
      if (n >= SIDECAR_SUFFIXES) throw new SidecarProblem(`${named} and its _1 to _${SIDECAR_SUFFIXES} names already hold different files`);
    }
  }

  /** One name of `placeSidecar`'s walk: the outcome, or `next` when an essential sidecar is to try the next `_n`. */
  private async placeSidecarAt(candidate: string, size: number, essential: boolean, label: string, copy: (dst: string) => Promise<void>): Promise<SidecarPlaced | 'next'> {
    const claim = await this.claimSidecarName(candidate, label);
    if (claim === undefined) return refusedSidecar(essential, 'sidecar');
    // A clip of this job that took the name and has not landed is not on the remote for the probe to find: a second copy there would replace one of the two.
    const location = locationOf(this.dstFs, candidate);
    let refusal: 'clip' | 'elsewhere' | undefined;
    if (this.claims.claimedByClip(location)) refusal = 'clip';
    else if (!this.claims.claimShared(location)) refusal = 'elsewhere';
    if (refusal !== undefined) {
      claim.settle(false);
      return refusedSidecar(essential, refusal);
    }
    try {
      return await this.placeClaimed(claim, candidate, size, essential, copy);
    } catch (err) {
      claim.settle(false);
      throw err;
    }
  }

  /** The name is ours: put the sidecar there when it is free, leave a file of the same size, else refuse (optional) or go on to the next name (essential). */
  private async placeClaimed(claim: SidecarClaim, candidate: string, size: number, essential: boolean, copy: (dst: string) => Promise<void>): Promise<SidecarPlaced | 'next'> {
    const found = await this.rcd.stat(this.dstFs, candidate);
    if (found === null) {
      // A cancel that landed while this claimant waited for another's outcome, or during the stat, starts no copy.
      if (this.isHardStopped()) throw new SidecarProblem(CANCELLED);
      await copy(candidate);
      claim.settle(true);
      return 'placed';
    }
    claim.settle(false);
    if (!found.IsDir && found.Size === size) return 'left';
    if (!essential) throw new SidecarProblem(`${candidate} already holds a different file`);
    return 'next';
  }

  /**
   * `remote`, then `_1`, `_2`, …: the first name no export in the process claimed that is free
   * (copy there) or holds this very file (R106: it is there already). The name is claimed after
   * the stat's await and before it is returned, so two exports never pick one name.
   */
  private async target(file: MediaFile, remote: string, n: number): Promise<{ remote: string; present: boolean }> {
    const candidate = n === 0 ? remote : withSuffix(remote, n);
    const location = locationOf(this.dstFs, candidate);
    // A name a sidecar of this job holds (claimed, and not yet claimed in the registry by the await between the two) is not a clip's.
    if (!this.claims.isClaimed(location) && !this.sidecarClaims.has(foldCase(candidate))) {
      const found = probe(await this.rcd.stat(this.dstFs, candidate), file, this.modTimeSlackMs);
      if (found !== 'taken' && this.claims.tryClaim(location)) return { remote: candidate, present: found === 'same' };
    }
    return this.target(file, remote, n + 1);
  }

  /** One copy job, run to its end; progress has its bytes while it runs and the rest once it lands. */
  private async copy(file: MediaFile, remote: string, location: string): Promise<FileResult> {
    // IgnoreChecksum per copy, so an `--ignore-checksum` another instance gave rcd never turns
    // this one's post-transfer hash check off (R104). No BwLimit: rclone ignores it per call, and
    // the shared rcd's `--bwlimit` applies instead (R108).
    const id = await this.rcd.copyFile(path.dirname(file.path), path.basename(file.path), this.dstFs, remote, {
      CheckSum: this.cfg.checksum,
      IgnoreChecksum: !this.cfg.checksum,
      Transfers: this.cfg.transfers,
    });
    const job: InFlight = { file, reported: 0 };
    this.jobs.set(id, job);
    const status = await this.waitJob(id, 0).finally(() => this.jobs.delete(id));
    // A job this export stopped ends with rclone's own words ("context canceled"): it is the cancel's end of the file, marked as such, not a failure of its own.
    if (!status.success) return status.error === CANCELLED || this.stops.has(id) ? cancelled(file) : failure(file, status.error || COPY_FAILED);
    this.report(job, file.size);
    return { file, status: 'done', location, verified: this.verified };
  }

  /**
   * Polls `job/status` until the job ends, sooner at first; a cancel stops the job on the way,
   * and when rclone would not stop it, the copy is left to end on its own rather than waited out.
   */
  private async waitJob(id: number, polls: number): Promise<JobStatus> {
    if (this.abandoned) return { finished: true, success: false, error: CANCELLED };
    if (this.isHardStopped() && !(await this.stopJob(id))) return { finished: true, success: false, error: CANCELLED };
    const status = await this.rcd.jobStatus(id);
    if (status.finished) return status;
    await sleep(Math.min(POLL_MS, FIRST_POLL_MS * 2 ** polls));
    return this.waitJob(id, polls + 1);
  }

  /** `job/stop`, once per job: whether it landed. */
  private stopJob(id: number): Promise<boolean> {
    let stop = this.stops.get(id);
    if (stop === undefined) {
      stop = this.rcd.stopJob(id).then(
        () => true,
        (err: unknown) => {
          this.ctx.log('warn', `rclone job ${id} was not stopped: ${rcError(err)}`);
          return false;
        },
      );
      this.stops.set(id, stop);
    }
    return stop;
  }

  /** One round of `core/stats`, unless the last one is still out. */
  private sampleOnce(): void {
    this.sampling ??= this.sample().finally(() => {
      this.sampling = undefined;
    });
  }

  private async sample(): Promise<void> {
    await Promise.all([...this.jobs].map(([id, job]) => this.sampleJob(id, job)));
  }

  private async sampleJob(id: number, job: InFlight): Promise<void> {
    try {
      const { bytes } = await this.rcd.stats(`job/${id}`);
      this.report(job, bytes);
    } catch {
      // A missed sample is made up by the next one, or by the job's end.
    }
  }

  /** Gives progress the bytes of `job` it has not had yet, up to the file's size. */
  private report(job: InFlight, bytes: number): void {
    const delta = Math.min(bytes, job.file.size) - job.reported;
    if (delta <= 0) return;
    job.reported += delta;
    this.ctx.progress(delta, job.file.relpath);
  }
}

/** `placeSidecarBeside`: the sidecar is placed through a `RcloneExport` of its own, with the job's signal for its cancel and claims. */
async function placeSidecarBesideRclone(cfg: RcloneConfig, request: SidecarBesideRequest): Promise<SidecarPlacement> {
  const rcd = installedRcd();
  if (rcd === undefined) throw new SidecarProblem(NO_RCD);
  // The bound is a cancel of our own: `waitJob` sees it on its next poll and stops the rc job, as it does for the job's cancel.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), SIDECAR_COPY_TIMEOUT_MS);
  const ctx = {
    log: request.log,
    cancelled: () => request.signal?.aborted === true || deadline.signal.aborted,
    signal: request.signal,
    progress: () => undefined,
    tokenContext: () => {
      throw new Error('a sidecar placed beside a clip renders no layout of its own');
    },
  } as unknown as ExportContext;
  const run = new RcloneExport(cfg, ctx, rcd);
  // After the stop (the bound, or a person's Cancel) the job has the same time again to report that it ended; then it is left to end on its own and the
  // sidecar stays unplaced (N-10).
  let grace: NodeJS.Timeout | undefined;
  let why = 'the bound';
  const startGrace = (reason: string, reject: (err: Error) => void): void => {
    if (grace !== undefined) return;
    why = reason;
    grace = setTimeout(() => {
      run.abandon();
      reject(new GaveUp(`rclone did not stop the copy within ${SIDECAR_COPY_TIMEOUT_MS / 1000} s after ${why}; it was given up on`));
    }, SIDECAR_COPY_TIMEOUT_MS);
  };
  const gaveUp = new Promise<never>((_, reject) => {
    deadline.signal.addEventListener('abort', () => startGrace('the bound', reject));
    if (request.signal?.aborted === true) startGrace('the cancel', reject);
    request.signal?.addEventListener('abort', () => startGrace('the cancel', reject), { once: true });
  });
  gaveUp.catch(() => undefined);
  try {
    return await Promise.race([run.placeBeside(request), gaveUp]);
  } catch (err) {
    if (err instanceof GaveUp) throw err;
    if (deadline.signal.aborted && request.signal?.aborted !== true) throw new SidecarProblem(`rclone did not finish within ${SIDECAR_COPY_TIMEOUT_MS / 1000} s; the copy was stopped`);
    throw err instanceof SidecarProblem ? err : new SidecarProblem(rcError(err));
  } finally {
    clearTimeout(timer);
    clearTimeout(grace);
    await run.finish();
  }
}

/** `results` until the job is cancelled hard: nothing more is yielded once `hardCancelled(ctx)` holds. A soft stop (D154) reports what lands and what it did not start. */
async function* untilCancelled(
  results: AsyncIterable<FileResult> | Iterable<FileResult>,
  ctx: ExportContext,
): AsyncGenerator<FileResult> {
  for await (const r of results) {
    if (hardCancelled(ctx)) return;
    yield r;
    // Checked again here so a hard cancel stops the jobs in flight now, not when the next file lands.
    if (hardCancelled(ctx)) return;
  }
}

async function* exportFiles(cfg: RcloneConfig, files: MediaFile[], ctx: ExportContext): AsyncGenerator<FileResult> {
  const rcd = installedRcd();
  if (rcd === undefined) {
    yield* untilCancelled(
      files.map((file) => failure(file, NO_RCD)),
      ctx,
    );
    return;
  }
  const run = new RcloneExport(cfg, ctx, rcd);
  try {
    yield* untilCancelled(run.results(files), ctx);
  } finally {
    // Also on a cancel, an error or a consumer that stops early: no copy job is left running.
    await run.finish();
  }
}

export const rcloneExporter: ExporterType<typeof RcloneConfigSchema> = {
  pluginKind: 'exporter',
  typeId: 'rclone',
  displayName: 'rclone',
  config: RcloneConfigSchema,
  keepsBytes: true,
  // The sidecars `copySidecars` copies: the essential ones always, the rest with `sidecars` (D47).
  placesSidecar: (config, relpath) => isEssentialSidecar(relpath) || config.sidecars,
  placeSidecarBeside: placeSidecarBesideRclone,
  // A remote path takes any file the layout names, audio included.
  takes: ['photo', 'video', 'audio'],
  supportsTest: true,
  create: (_instanceId, config) => ({
    validate: () => validateRclone(config),
    test: () => testRclone(config),
    export: (files, ctx) => exportFiles(config, files, ctx),
  }),
};
