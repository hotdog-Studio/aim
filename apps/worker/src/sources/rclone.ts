import { createHash } from 'node:crypto';
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { DeviceInfo, Materialized, Source, SourceCapabilities, SourceConfigProblem, SourceFile, SourceSession, SourceType } from '@aim/core/plugins';
import { currentPlatform } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import { afterAwake } from '../awake-timer.ts';
import { messageOf } from '../errors.ts';
import { NO_RCD, REMOTE_NAME, installedRcd, rcloneInstalled, unknownRemote } from '../exporters/rclone.ts';
import type { RcClient } from '../rclone/flags.ts';
import type { ListItem } from '../rclone/rcd.ts';
import { notInstalledWords } from '../tools.ts';
import { compareCodeUnits } from './walk.ts';

/**
 * How often the remote is listed. A listing walks the whole tree, so the device manager's 3 s poll
 * must not become one: between listings `poll()` answers from the last.
 */
const RELIST_MS = 10_000;
/** After a failed listing the same error answers every poll for this long, so a remote that hangs costs one wait, not one per poll. */
const RETRY_MS = 30_000;
/**
 * R494: the device manager awaits each source's `poll()` in turn, so every rc call the source makes
 * is bounded here and a call that outlives its bound is an error, not a stall. A listing walks a
 * whole tree and gets longer.
 */
const CALL_TIMEOUT_MS = 30_000;
const LIST_TIMEOUT_MS = 60_000;
/** Everything one relisting asks, together: a hung rcd costs at most this per failing poll, not the sum of the call bounds. */
const FETCH_TIMEOUT_MS = 60_000;
/** Files copied at once; the next batch starts only when the consumer asks for more. */
const DEFAULT_BATCH = 4;
/** `job/status` is polled after 50 ms, then 100, 200, 400, then every 500 ms. */
const FIRST_POLL_MS = 50;
const POLL_MS = 500;

const UNSAFE_PATH = 'unsafe path';
const NOT_DOWNLOADED = 'rclone did not download this file';
const COPY_FAILED = 'rclone copy failed';

/** Read in place of nothing: files are downloaded into the job's work dir; no mount, no camera, never "Safe to remove". */
export const RCLONE_CAPABILITIES: SourceCapabilities = { mounts: false, camera: false, cameraFolders: false, removable: false };

export const RcloneSourceConfigSchema = z.object({
  remote: z.string().regex(REMOTE_NAME, 'Not a remote name').meta({ title: 'Remote', options: 'rclone/remotes' }),
  path: z.string().default('').meta({ title: 'Folder on the remote', description: 'Folder on the remote; empty is the remote itself' }),
  cards: z
    .enum(['folders', 'whole'])
    .default('folders')
    .meta({ title: 'Cards', description: 'folders: each top-level folder of the path is a card. whole: the path is one card.' }),
  settle_s: z
    .number()
    .int()
    .min(1)
    .max(3600)
    .default(60)
    .meta({ title: 'Settle seconds', description: 'Seconds a folder has to stay as it is before it is offered' }),
});
export type RcloneSourceConfig = z.infer<typeof RcloneSourceConfigSchema>;

export interface RcloneSourceDeps {
  config: RcloneSourceConfig;
  /** The settings instance id; `rclone` when omitted. */
  instance?: string;
  log(line: string): void;
  /** The worker's shared rcd, as the exporter finds it (`setRcdProvider`). */
  rcd?: () => RcClient | undefined;
  /** Whether the rclone binary is on PATH. */
  installed?: () => Promise<boolean>;
  /** Milliseconds on a clock that only goes forward. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Schedules the bound on an rc call; `setTimeout` when omitted. */
  timer?: Timer;
  /** Files copied at once. */
  batch?: number;
  /** The platform the worker runs on (default: this one): on Windows a `local` remote's path is a drive path with backslashes. */
  platform?: Platform;
  /** Bounds on one rc call: `call` for every call, `list` for the recursive listing; `total` for a whole relisting. */
  timeouts?: { call?: number; list?: number; total?: number };
  /** How often the remote is listed, and how long a failed listing's error stands. */
  relistMs?: number;
  retryMs?: number;
}

/**
 * Runs `fn` after `ms`; the returned function cancels it. `what` names the call the bound is on (`the
 * status of a.jpg`): the real timer ignores it; a test injects its own timer and fires a bound by it.
 */
export type Timer = (fn: () => void, ms: number, what: string) => () => void;

const realTimer: Timer = (fn, ms) => {
  const handle = setTimeout(fn, ms);
  return () => clearTimeout(handle);
};

/**
 * `work`, or a rejection saying what rclone did not answer within `ms` of awake time (in slices: a PC that slept through the call did not
 * hang it); `work` going on in the background is left to rcd's own bound.
 */
function bounded<T>(work: Promise<T>, ms: number, what: string, timer: Timer): Promise<T> {
  let cancel: (() => void) | undefined;
  const late = new Promise<never>((_, reject) => {
    cancel = afterAwake(timer, () => reject(new Error(`rclone did not answer ${what} within ${ms / 1000} s`)), ms, what);
  });
  return Promise.race([work, late]).finally(() => cancel?.());
}

const sleepFor = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** `p` without trailing slashes; a root `/` stays. */
function trimSlashes(p: string): string {
  let end = p.length;
  while (end > 1 && p[end - 1] === '/') end--;
  return p.slice(0, end);
}

/** A name as it goes into a volume id: as it is, bar control characters. */
const cleaned = (name: string): string => name.replaceAll(/\p{Cc}/gu, '_');

/**
 * The remote as it goes into a volume id. A `-` in a remote's name is written `~`, which no remote name
 * holds, so remote `a-b` with folder `c` and remote `a` with folder `b-c` are two ids and not one
 * (R528). A name without a `-` is as it was, so its cards keep their history.
 */
const remoteInId = (remote: string): string => remote.replaceAll('-', '~');

/** An RFC 3339 ModTime (up to nanoseconds) as epoch ms; 0 when there is none to read. */
function epochMs(modTime: string | undefined): number {
  const ms = modTime === undefined ? Number.NaN : Date.parse(modTime);
  return Number.isNaN(ms) ? 0 : ms;
}

/** One card as the last listing showed it. */
interface Card {
  id: string;
  label: string;
  /** What goes before a file's relpath to name it on the remote: `<folder>/`, or nothing for the whole path. */
  prefix: string;
  files: SourceFile[];
  bytes: number;
  newest: number;
  /** The files' relpaths, sizes and mtimes, hashed. */
  print: string;
  /** When the listing first showed this print. */
  since: number;
  /** When the last listing showed it. */
  seenAt: number;
}

/** The files of one card as the listing grouped them. */
interface Group {
  id: string;
  label: string;
  prefix: string;
  files: SourceFile[];
}

const printOf = (files: SourceFile[]): string => {
  const hash = createHash('sha256');
  for (const f of files) hash.update(`${f.relpath}\0${f.size}\0${f.mtime}\n`);
  return hash.digest('hex');
};

/**
 * An rclone remote (SFTP, FTP, SMB, WebDAV, a HyperDeck's FTP, a cloud camera-upload folder) as a
 * source (spec: Sources, rclone remote). Each top-level folder of `path` is a card
 * `rclone-<remote>-<folder>`, or with `cards: 'whole'` the path itself is one card. The remote is
 * listed whole through the worker's rcd, at most every 10 s; a folder is offered once its listing
 * has stayed as it is for `settle_s`, and a card a job holds open stays offered whatever happens to
 * it meanwhile. Files are copied into the job's work dir (the importer's `downloading` phase).
 * Nothing on the remote is deleted, moved or written: only `list` and a copy out of it are asked.
 */
export class RcloneSource implements Source {
  readonly kind = 'rclone';
  readonly capabilities = RCLONE_CAPABILITIES;
  readonly instance: string;
  private readonly deps: RcloneSourceDeps;
  private readonly now: () => number;
  private readonly timer: Timer;
  private readonly fs: string;
  private cards = new Map<string, Card>();
  private listedAt: number | undefined;
  private failure: { error: Error; at: number } | undefined;
  private refreshing: Promise<void> | undefined;
  /** Card id → how many sessions hold it open. */
  private readonly held = new Map<string, number>();

  constructor(deps: RcloneSourceDeps) {
    this.deps = deps;
    this.instance = deps.instance ?? this.kind;
    this.now = deps.now ?? (() => performance.now());
    this.timer = deps.timer ?? realTimer;
    this.fs = `${deps.config.remote}:${trimSlashes(deps.config.path)}`;
  }

  /**
   * The cards that have settled, from the last listing (made now when it is older than 10 s). A
   * listing that fails, or that rcd does not answer in time, rejects, and so does every poll for 30 s
   * after it: the device manager reports it once and keeps the source's cards and the other sources.
   */
  async poll(): Promise<DeviceInfo[]> {
    await this.refresh();
    return [...this.cards.values()]
      .filter((card) => this.offered(card))
      .sort((a, b) => compareCodeUnits(a.id, b.id))
      .map((card) => this.infoOf(card));
  }

  /** The card's files as the last listing showed them; the session holds the card until it is closed. */
  open(dev: DeviceInfo): Promise<SourceSession> {
    const card = this.cards.get(dev.id);
    if (card === undefined) return Promise.reject(new Error(`${dev.label ?? dev.id} is no longer on the remote`));
    // A relist since the manager's poll may have found it changing again: a snapshot of an unsettled folder is not taken.
    if (!this.offered(card)) return Promise.reject(new Error(`${dev.label ?? dev.id} changed on the remote and has not settled`));
    this.held.set(card.id, (this.held.get(card.id) ?? 0) + 1);
    return Promise.resolve(
      new RcloneSession({
        volumeId: card.id,
        files: card.files,
        fs: this.fs,
        prefix: card.prefix,
        rcd: this.deps.rcd ?? installedRcd,
        call: this.deps.timeouts?.call ?? CALL_TIMEOUT_MS,
        batch: this.deps.batch ?? DEFAULT_BATCH,
        sleep: this.deps.sleep ?? sleepFor,
        timer: this.timer,
        log: this.deps.log,
        release: () => this.release(card.id),
      }),
    );
  }

  private release(id: string): void {
    const left = (this.held.get(id) ?? 1) - 1;
    if (left > 0) this.held.set(id, left);
    else this.held.delete(id);
  }

  /** Settled: unchanged from the first listing that showed it to the last, `settle_s` apart; or held open by a job. */
  private offered(card: Card): boolean {
    return this.held.has(card.id) || card.seenAt - card.since >= this.deps.config.settle_s * 1000;
  }

  private infoOf(card: Card): DeviceInfo {
    return {
      id: card.id,
      sourceKind: this.kind,
      sourceInstance: this.instance,
      label: card.label,
      vendor: this.deps.config.remote,
      model: 'rclone remote',
      fstype: 'rclone',
      size: card.bytes,
      revision: `${card.files.length}:${card.bytes}:${card.newest}`,
    };
  }

  /** Lists again when the last listing is old enough, or the last failure has stood long enough; else the failure still answers. */
  private async refresh(): Promise<void> {
    const now = this.now();
    if (this.failure !== undefined) {
      if (now - this.failure.at < (this.deps.retryMs ?? RETRY_MS)) throw this.failure.error;
    } else if (this.listedAt !== undefined && now - this.listedAt < (this.deps.relistMs ?? RELIST_MS)) {
      return;
    }
    this.refreshing ??= this.relist().finally(() => {
      this.refreshing = undefined;
    });
    await this.refreshing;
  }

  private async relist(): Promise<void> {
    try {
      // One deadline over the whole fetch (R494): the per-call bounds add up, one hang must not cost them all, every poll.
      const items = await bounded(this.fetch(), this.deps.timeouts?.total ?? FETCH_TIMEOUT_MS, 'the remote', this.timer);
      const at = this.now();
      this.failure = undefined;
      this.listedAt = at;
      this.absorb(items, at);
    } catch (e) {
      const error = e instanceof Error ? e : new Error(messageOf(e));
      this.failure = { error, at: this.now() };
      throw error;
    }
  }

  /** The remote's files, once rclone, rcd and the remote's name are known good. */
  private async fetch(): Promise<ListItem[]> {
    const call = this.deps.timeouts?.call ?? CALL_TIMEOUT_MS;
    if (!(await bounded((this.deps.installed ?? rcloneInstalled)(), call, 'the rclone lookup', this.timer))) throw new Error(notInstalledWords('rclone'));
    const rcd = (this.deps.rcd ?? installedRcd)();
    if (rcd === undefined) throw new Error(NO_RCD);
    await bounded(rcd.ensure(), call, 'rcd start', this.timer);
    // A name rclone.conf lacks never reaches a listing, which would build a backend from it (R105).
    const remotes = await bounded(rcd.listRemotes(), call, 'the remote list', this.timer);
    if (!remotes.includes(this.deps.config.remote)) throw new Error(`Unknown rclone remote "${this.deps.config.remote}"`);
    try {
      return await bounded(rcd.list(this.fs, '', 1, { recurse: true, filesOnly: true }), this.deps.timeouts?.list ?? LIST_TIMEOUT_MS, 'the listing', this.timer);
    } catch (e) {
      throw new Error(`Cannot list "${this.fs}": ${messageOf(e)}`, { cause: e });
    }
  }

  /** Takes a listing in: each card keeps its `since` while its print is the one it had. */
  private absorb(items: ListItem[], at: number): void {
    const next = new Map<string, Card>();
    for (const group of this.groupsOf(items)) {
      group.files.sort((a, b) => compareCodeUnits(a.relpath, b.relpath));
      const print = printOf(group.files);
      const earlier = this.cards.get(group.id);
      next.set(group.id, {
        ...group,
        // A backend that does not know a size (Drive docs) reports -1.
        bytes: group.files.reduce((sum, f) => sum + Math.max(0, f.size), 0),
        newest: group.files.reduce((max, f) => Math.max(max, f.mtime), 0),
        print,
        since: earlier?.print === print ? earlier.since : at,
        seenAt: at,
      });
    }
    this.cards = next;
  }

  /** The listing's files grouped into cards: by top-level folder, or all of them in the whole mode. */
  private groupsOf(items: ListItem[]): Group[] {
    const groups = new Map<string, Group>();
    for (const item of items) {
      const place = this.placeOf(item);
      if (place === undefined) continue;
      const group = groups.get(place.folder) ?? this.newGroup(place.folder);
      group.files.push({ relpath: place.relpath, size: item.Size, mtime: epochMs(item.ModTime) });
      groups.set(place.folder, group);
    }
    return [...groups.values()];
  }

  /** The card folder a listed file belongs to and its relpath in that card; undefined for one that belongs to no card. */
  private placeOf(item: ListItem): { folder: string; relpath: string } | undefined {
    if (item.IsDir) return undefined;
    if (this.deps.config.cards === 'whole') return { folder: this.wholeName(), relpath: item.Path };
    const slash = item.Path.indexOf('/');
    // In the folders mode a file at the top, or in a hidden folder, belongs to no card.
    if (slash <= 0 || item.Path.startsWith('.')) return undefined;
    return { folder: item.Path.slice(0, slash), relpath: item.Path.slice(slash + 1) };
  }

  private newGroup(folder: string): Group {
    const prefix = this.deps.config.cards === 'whole' ? '' : `${folder}/`;
    return { id: `rclone-${remoteInId(this.deps.config.remote)}-${cleaned(folder)}`, label: folder, prefix, files: [] };
  }

  /**
   * The whole mode's card is named for the path's last folder, or `root` when the path is the remote itself. A path is split at `/`; on Windows
   * also at `\`, since a `local` remote's path there is `D:\Photos\Trip` (rclone takes both) and a card must not be named for the whole of it.
   */
  private wholeName(): string {
    const separators = (this.deps.platform ?? currentPlatform()) === 'win32' ? /[\\/]/ : '/';
    return this.deps.config.path.split(separators).findLast((segment) => segment !== '') ?? 'root';
  }
}

/** One file to download: where it is on the remote and where it goes. */
interface Wanted {
  file: SourceFile;
  /** Relative to the session's `fs`. */
  src: string;
  dir: string;
  name: string;
  local: string;
}

/** A copy job started, or why it did not. */
type Started = { wanted: Wanted; id: number } | { wanted: Wanted; error: string };

/** What `job/status` said: still going, or how it ended. */
type Ended = 'running' | { error?: string };

interface RcloneSessionDeps {
  volumeId: string;
  files: SourceFile[];
  fs: string;
  prefix: string;
  rcd: () => RcClient | undefined;
  call: number;
  batch: number;
  sleep: (ms: number) => Promise<void>;
  timer: Timer;
  log(line: string): void;
  release(): void;
}

/** True when `target` lies under `root`. */
function within(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  // A name that merely starts with two dots (`..backup`) is inside; only the parent segment is out.
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * One card of a remote: its files as the listing showed them, and downloads into the job's work dir.
 * Nothing is read in place (`root` is undefined), so the importer's download phase runs.
 */
class RcloneSession implements SourceSession {
  readonly volumeId: string;
  /** Files are copied into the work dir; there is nothing to read in place. */
  readonly root = undefined;
  private readonly deps: RcloneSessionDeps;
  private closed = false;

  constructor(deps: RcloneSessionDeps) {
    this.volumeId = deps.volumeId;
    this.deps = deps;
  }

  /** Never asked: the source has no camera folders (its capabilities say so). */
  hasCameraFolders(): Promise<boolean> {
    return Promise.resolve(false);
  }

  /** The card's files, with nothing to wait for; a closed card refuses when the listing starts. */
  list(): AsyncIterable<SourceFile> {
    return {
      [Symbol.asyncIterator]: () => {
        this.assertOpen();
        const files = this.deps.files[Symbol.iterator]();
        return { next: () => Promise.resolve(files.next()) };
      },
    };
  }

  async materialize(f: SourceFile, workDir: string): Promise<string> {
    const stream = this.materializeMany([f], workDir);
    try {
      const { value: result } = await stream.next();
      if (result === undefined) throw new Error('No download result');
      if ('error' in result) throw new Error(result.error);
      return result.path;
    } finally {
      // As leaving a loop would: the stream's cleanup stops any job still running.
      await stream.return(undefined);
    }
  }

  /**
   * Copies `files` to `<workDir>/<relpath>`, `batch` of them at once and the next batch only when
   * the consumer asks for more; a file that fails comes back as an error and the others still land.
   * A consumer that stops iterating (a cancel) stops the jobs still running.
   */
  async *materializeMany(files: SourceFile[], workDir: string): AsyncGenerator<Materialized> {
    this.assertOpen();
    const wanted: Wanted[] = [];
    for (const file of files) {
      const target = this.target(file, workDir);
      if (typeof target === 'string') yield { file, error: target };
      else wanted.push(target);
    }
    const rcd = this.deps.rcd();
    for (let i = 0; i < wanted.length; i += this.deps.batch) {
      const group = wanted.slice(i, i + this.deps.batch);
      yield* rcd === undefined ? group.map((w): Materialized => ({ file: w.file, error: NO_RCD })) : this.downloadBatch(rcd, group);
    }
  }

  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.deps.release();
    }
    return Promise.resolve();
  }

  private assertOpen(): void {
    if (this.closed) throw new Error(`Card ${this.volumeId} is closed`);
  }

  /** Where `file` comes from and goes to, or why it is not downloaded: whatever the remote's names, a target outside the work dir is refused (R164). */
  private target(file: SourceFile, workDir: string): Wanted | string {
    if (file.readError !== undefined) return file.readError;
    const segments = file.relpath.split('/');
    if (file.relpath.includes('\\') || file.relpath.includes('\0') || segments.some((s) => s === '' || s === '.' || s === '..')) return UNSAFE_PATH;
    const local = path.join(workDir, ...segments);
    if (!within(workDir, local)) return UNSAFE_PATH;
    return { file, src: this.deps.prefix + file.relpath, dir: path.dirname(local), name: path.basename(local), local };
  }

  /** One copy job per file, all started together, then each file's result as its job ends. */
  private async *downloadBatch(rcd: RcClient, group: Wanted[]): AsyncGenerator<Materialized> {
    const running = new Map<number, Wanted>();
    try {
      const failed: Materialized[] = [];
      for (const started of await Promise.all(group.map((w) => this.start(rcd, w)))) {
        if ('error' in started) failed.push({ file: started.wanted.file, error: started.error });
        else running.set(started.id, started.wanted);
      }
      yield* failed;
      yield* this.untilEnded(rcd, running);
    } finally {
      // Also when the consumer stopped early or threw: no copy job is left running.
      await Promise.all([...running.keys()].map((id) => this.stop(rcd, id)));
    }
  }

  private async start(rcd: RcClient, wanted: Wanted): Promise<Started> {
    try {
      await mkdir(wanted.dir, { recursive: true });
      // IgnoreChecksum per copy, so an `--ignore-checksum` another instance gave rcd never turns the post-transfer check off (R104).
      const copy = rcd.copyFile(this.deps.fs, wanted.src, wanted.dir, wanted.name, { IgnoreChecksum: false });
      try {
        return { wanted, id: await bounded(copy, this.deps.call, `the copy of ${wanted.file.relpath}`, this.deps.timer) };
      } catch (e) {
        // A start rcd answers after our bound still made its job: stopped when its id arrives (239); one it never answers is stopped by the shared client.
        copy.then((id) => this.stop(rcd, id), () => undefined);
        throw e;
      }
    } catch (e) {
      return { wanted, error: messageOf(e) };
    }
  }

  /** Polls `job/status`, sooner at first, and yields each file once its job ended; `running` holds the jobs not ended. */
  private async *untilEnded(rcd: RcClient, running: Map<number, Wanted>): AsyncGenerator<Materialized> {
    let round = 0;
    while (running.size > 0) {
      // In turn by design, so S9382 (await in a loop) is waived: a job is polled again only after its last answer and a pause.
      yield* await this.pollRound(rcd, running, round); // NOSONAR
      round++;
    }
  }

  /** One look at every job in `running`: the results of those that ended (forgotten from `running`), then a pause when some go on. */
  private async pollRound(rcd: RcClient, running: Map<number, Wanted>, round: number): Promise<Materialized[]> {
    const polled = await Promise.all([...running].map(async ([id, wanted]) => ({ id, wanted, ended: await this.status(rcd, id, wanted) })));
    const ended = polled.filter((p) => p.ended !== 'running');
    for (const { id } of ended) running.delete(id);
    const results = await Promise.all(ended.map(({ wanted, ended: how }) => this.resultOf(wanted, how)));
    if (running.size > 0) await this.deps.sleep(Math.min(POLL_MS, FIRST_POLL_MS * 2 ** round));
    return results;
  }

  /** `job/status` of the file's copy; a status rcd does not give in time ends the file, and the job is stopped. */
  private async status(rcd: RcClient, id: number, wanted: Wanted): Promise<Ended> {
    try {
      const status = await bounded(rcd.jobStatus(id), this.deps.call, `the status of ${wanted.file.relpath}`, this.deps.timer);
      if (!status.finished) return 'running';
      return status.success ? {} : { error: status.error || COPY_FAILED };
    } catch (e) {
      await this.stop(rcd, id);
      return { error: messageOf(e) };
    }
  }

  private async resultOf(wanted: Wanted, ended: Ended): Promise<Materialized> {
    const { file, local } = wanted;
    if (ended !== 'running' && ended.error !== undefined) return { file, error: ended.error };
    const landed = await stat(local).then(
      (s) => s.isFile(),
      () => false,
    );
    return landed ? { file, path: local } : { file, error: NOT_DOWNLOADED };
  }

  /** `job/stop`, best effort: a job that will not stop ends on its own. */
  private async stop(rcd: RcClient, id: number): Promise<void> {
    try {
      await bounded(rcd.stopJob(id), this.deps.call, `the stop of job ${id}`, this.deps.timer);
    } catch (e) {
      this.deps.log(`rclone: job ${id} was not stopped: ${messageOf(e)}`);
    }
  }
}

/** How long a save waits for rclone's answer about the remote before it lets the save through (R496). */
const VALIDATE_TIMEOUT_MS = 10_000;

/**
 * The save-time check of the remote (R496): a name `rclone.conf` lacks is a problem on the `remote` field, as the first poll would
 * report it. Anything else (rclone not installed, rcd not started, no answer in time) is no problem here: a save never fails
 * because the tool is missing or slow, and the first poll says so as it does today.
 */
export async function unknownRemoteProblems(
  remote: string,
  timer: Timer = realTimer,
  ms = VALIDATE_TIMEOUT_MS,
): Promise<SourceConfigProblem[]> {
  try {
    const check = async (): Promise<string | undefined> => {
      if (!(await rcloneInstalled())) return undefined;
      const rcd = installedRcd();
      return rcd === undefined ? undefined : unknownRemote(rcd, remote);
    };
    const message = await bounded(check(), ms, 'the remote list', timer);
    return message === undefined ? [] : [{ path: 'remote', message }];
  } catch {
    return [];
  }
}

/** The built-in source type `rclone`: registered by `builtinSourceTypes`. */
export const rcloneSourceType: SourceType<typeof RcloneSourceConfigSchema> = {
  pluginKind: 'source',
  typeId: 'rclone',
  displayName: 'rclone remote',
  config: RcloneSourceConfigSchema,
  capabilities: RCLONE_CAPABILITIES,
  create: (instanceId, config, deps) => new RcloneSource({ config, instance: instanceId, log: deps.log }),
  validate: (config) => unknownRemoteProblems(config.remote),
};
