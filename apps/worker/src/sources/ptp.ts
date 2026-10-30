import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { BusyError } from '@aim/core/plugins';
import type { DeviceInfo, Materialized, Source, SourceFile, SourceSession } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';
import { SysError } from '../sys.ts';
import type { RunOptions, RunResult, Runner } from '../sys.ts';
import {
  assertSafeArgs,
  isBusyError,
  parseAutoDetect,
  parseListFiles,
  parseSummarySerial,
} from './gphoto2-parse.ts';
import type { PtpFile } from './gphoto2-parse.ts';

/** `--auto-detect` and `--summary`: a camera that does not answer must not stall the device poll. */
const PROBE_TIMEOUT_MS = 30_000;
/**
 * A camera whose `--summary` failed (not busy) is asked again only after this: each try can take
 * the whole probe timeout, and every source's cards wait for the poll it runs in.
 */
const FAILED_PROBE_RETRY_MS = 30_000;
/** `--list-files` walks every folder of every store, and a phone can hold tens of thousands of files. */
const LIST_TIMEOUT_MS = 5 * 60_000;
/**
 * The DCIM check's listing stands in for the next scan's within this: an auto-import scans right
 * after the check, while a manual import much later lists the camera afresh.
 */
const LISTING_REUSE_MS = 60_000;
/** A download call gets at least ten minutes (R151)… */
const BATCH_TIMEOUT_MS = 10 * 60_000;
/** …and longer when its files are too big to move in that time at this slowest working rate. */
const SLOWEST_BYTES_PER_S = 2 * 1024 * 1024;
const DEFAULT_BATCH_SIZE = 20;
/** Progress moves once per call, so a call holds at most this (~9 s at 30 MB/s) or one bigger file. */
const BATCH_BYTES = 256 * 1024 * 1024;

/**
 * Ports a camera answers on: USB, and PTP/IP for a network camera. gphoto2's disk port lists every
 * mounted folder holding a DCIM, the block source's own cards among them, which must not come back
 * as cameras.
 */
const CAMERA_PORT = /^(usb|ptpip):/;

const NOT_LISTED = "Not in the camera's file list";
const UNSAFE_PATH = 'unsafe path';
const NOT_DOWNLOADED = 'gphoto2 did not download this file';

/** Every gphoto2 call: the argument guard first, and English messages for the parsers (R157). */
async function gphoto2(run: Runner, args: string[], opts: RunOptions): Promise<RunResult> {
  assertSafeArgs(args);
  return run('gphoto2', args, { ...opts, env: { ...opts.env, LC_ALL: 'C' } });
}

/** gphoto2's own error line (`*** Error (-7: 'PTP I/O Error') ***` → `Error (-7: 'PTP I/O Error')`), else the message. */
function gphoto2Error(e: unknown): string {
  const stderr = e instanceof SysError ? e.stderr : '';
  const line = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .findLast((l) => l.startsWith('*** Error'));
  return line === undefined ? messageOf(e) : line.replace(/^\*{3} ?/, '').replace(/ ?\*{3}$/, '');
}

/** `ptp-<serial>`, or `ptp-<model>-<port>` for a camera that reports no serial number. */
function ptpVolumeId(model: string, port: string, serial: string | null): string {
  return serial === null ? `ptp-${model}-${port}` : `ptp-${serial}`;
}

function ptpDevice(model: string, port: string, serial: string | null): DeviceInfo {
  return { id: ptpVolumeId(model, port, serial), sourceKind: 'ptp', port, model };
}

/** What `--summary` said about the camera on a port. */
interface Probe {
  model: string;
  /** null: the camera reports no serial number. */
  serial: string | null;
  /** An open found the camera busy, so the next poll asks again (R149). */
  stale: boolean;
}

type Summary = { busy: true } | { busy: false; serial: string | null };

/** Cameras in PTP/MTP mode, through the gphoto2 CLI; their files are downloaded into the job's work dir. */
export class PtpSource implements Source {
  kind = 'ptp' as const;
  private readonly run: Runner;
  private readonly batchSize: number;
  private readonly now: () => number;
  /** By port. `--summary` claims the camera, so it runs once per plug-in, not on every poll. */
  private readonly probes = new Map<string, Probe>();
  /** By port: the model whose `--summary` last failed (not busy), and when that try ended. */
  private readonly failedProbes = new Map<string, { model: string; at: number }>();

  constructor(deps: { run: Runner; batchSize?: number; now?: () => number }) {
    this.run = deps.run;
    this.batchSize = deps.batchSize ?? DEFAULT_BATCH_SIZE;
    this.now = deps.now ?? Date.now;
  }

  async poll(): Promise<DeviceInfo[]> {
    const { stdout } = await gphoto2(this.run, ['--auto-detect'], { timeoutMs: PROBE_TIMEOUT_MS });
    const cameras = parseAutoDetect(stdout).filter((c) => CAMERA_PORT.test(c.port));
    // A port that was left forgets its camera: whatever is plugged in there next is asked afresh.
    const ports = new Set(cameras.map((c) => c.port));
    for (const port of this.probes.keys()) if (!ports.has(port)) this.probes.delete(port);
    for (const port of this.failedProbes.keys()) if (!ports.has(port)) this.failedProbes.delete(port);
    const devices = await Promise.all(cameras.map((c) => this.deviceOf(c.model, c.port)));
    return devices.filter((d) => d !== undefined);
  }

  /**
   * The camera on `port`, by the serial number its summary gave. A busy camera is still listed,
   * as busy, under the ID it was last known by; one that does not answer is left out, and asked
   * again once `FAILED_PROBE_RETRY_MS` has passed.
   */
  private async deviceOf(model: string, port: string): Promise<DeviceInfo | undefined> {
    const known = this.probes.get(port);
    const probe = known?.model === model ? known : undefined;
    if (probe !== undefined && !probe.stale) return ptpDevice(model, port, probe.serial);
    if (this.failedRecently(model, port)) return undefined;
    let answer: Summary;
    try {
      answer = await this.summary(port);
    } catch {
      // Unplugged meanwhile, or a camera fault.
      this.failedProbes.set(port, { model, at: this.now() });
      return undefined;
    }
    this.failedProbes.delete(port);
    if (answer.busy) return { ...ptpDevice(model, port, probe?.serial ?? null), busy: true };
    this.probes.set(port, { model, serial: answer.serial, stale: false });
    return ptpDevice(model, port, answer.serial);
  }

  /** Whether this model's `--summary` on `port` failed less than `FAILED_PROBE_RETRY_MS` ago. */
  private failedRecently(model: string, port: string): boolean {
    const failed = this.failedProbes.get(port);
    return failed?.model === model && this.now() - failed.at < FAILED_PROBE_RETRY_MS;
  }

  /** `--summary` claims the camera: its serial number, or busy. Any other failure throws. */
  private async summary(port: string): Promise<Summary> {
    try {
      const { stdout } = await gphoto2(this.run, ['--port', port, '--summary'], { timeoutMs: PROBE_TIMEOUT_MS });
      return { busy: false, serial: parseSummarySerial(stdout) ?? null };
    } catch (e) {
      if (e instanceof SysError && isBusyError(e.stderr)) return { busy: true };
      throw e;
    }
  }

  /** Claims the camera with `--summary`; one another program holds rejects with BusyError. */
  async open(dev: DeviceInfo): Promise<PtpSession> {
    const { port, model = '' } = dev;
    if (port === undefined) throw new Error(`device ${dev.id} has no port`);
    let answer: Summary;
    try {
      answer = await this.summary(port);
    } catch (e) {
      throw new Error(`Cannot open the camera: ${gphoto2Error(e)}`, { cause: e });
    }
    if (answer.busy) {
      const probe = this.probes.get(port);
      if (probe !== undefined) probe.stale = true;
      throw new BusyError();
    }
    this.probes.set(port, { model, serial: answer.serial, stale: false });
    // A camera first seen busy is listed by its fallback ID; importing under it would split its dedupe index.
    const id = ptpVolumeId(model, port, answer.serial);
    if (id !== dev.id) {
      throw new Error(`The camera now reports itself as ${id}; it is listed under that ID on the next poll`);
    }
    return new PtpSession({ volumeId: dev.id, port, run: this.run, batchSize: this.batchSize, now: this.now });
  }
}

/** Files of one camera folder, downloaded by one gphoto2 call. */
interface Batch {
  folder: string;
  items: Array<{ file: SourceFile; ptp: PtpFile }>;
}

/** A listed file, as the scan hands it back with its own fields. */
function isPtpFile(f: SourceFile): f is PtpFile {
  const p = f as Partial<PtpFile>;
  return typeof p.folder === 'string' && typeof p.index === 'number' && typeof p.name === 'string';
}

/** A path step (`.`, `..`), or a name holding a separator or a control character (NUL included). */
function unsafeSegment(s: string): boolean {
  if (s === '' || s === '.' || s === '..' || s.includes('/') || s.includes('\\')) return true;
  return [...s].some((c) => {
    const code = c.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });
}

const folderSegments = (folder: string): string[] => folder.split('/').filter((s) => s !== '');

/** R164: a listed file whose folder or name could lead its download anywhere but its own folder. */
function unsafePath(f: PtpFile): boolean {
  return folderSegments(f.folder).some(unsafeSegment) || unsafeSegment(f.name);
}

/** The camera folder under the work dir, store included (R163). */
const localDir = (workDir: string, folder: string): string => path.join(workDir, ...folderSegments(folder));

/** True when `target` resolves to a path below `root`. */
function within(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel !== '' && !path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..';
}

/** `%` starts a gphoto2 `--filename` pattern token; `%%` is a literal one. */
const literal = (s: string): string => s.replaceAll('%', '%%');

const isFile = (p: string): Promise<boolean> =>
  stat(p).then(
    (s) => s.isFile(),
    () => false,
  );

/** `items` in order, in runs of at most `size` files and `BATCH_BYTES` listed bytes, or one bigger file. */
function chunks(items: Batch['items'], size: number): Array<Batch['items']> {
  const runs: Array<Batch['items']> = [];
  let bytes = 0;
  for (const item of items) {
    const last = runs.at(-1);
    if (last === undefined || last.length >= size || bytes + item.ptp.size > BATCH_BYTES) {
      runs.push([item]);
      bytes = item.ptp.size;
    } else {
      last.push(item);
      bytes += item.ptp.size;
    }
  }
  return runs;
}

/** At least ten minutes (R151), and longer for files too big to move in that time at the slowest rate. */
function batchTimeout(items: Batch['items']): number {
  const bytes = items.reduce((sum, { ptp }) => sum + ptp.size, 0);
  return Math.max(BATCH_TIMEOUT_MS, Math.ceil((bytes / SLOWEST_BYTES_PER_S) * 1000));
}

/**
 * One camera, through gphoto2 on its port. Nothing is held between calls: the camera is free once
 * no gphoto2 process runs.
 */
export class PtpSession implements SourceSession {
  readonly volumeId: string;
  /** Nothing is read in place: files are downloaded into the job's work dir. */
  readonly root = undefined;
  private readonly port: string;
  private readonly run: Runner;
  private readonly batchSize: number;
  private readonly now: () => number;
  /** The last listing by relpath, for a file handed back without its folder and index. */
  private listed = new Map<string, PtpFile>();
  /** The DCIM check's listing, until the next `list()` takes it. */
  private checked: { files: PtpFile[]; at: number } | undefined;

  constructor(deps: { volumeId: string; port: string; run: Runner; batchSize?: number; now?: () => number }) {
    this.volumeId = deps.volumeId;
    this.port = deps.port;
    this.run = deps.run;
    this.batchSize = deps.batchSize ?? DEFAULT_BATCH_SIZE;
    this.now = deps.now ?? Date.now;
  }

  /** Any file under a top-level DCIM folder, in any letter case (the store prefix is stripped). */
  async hasDcim(): Promise<boolean> {
    const files = await this.listFiles();
    this.checked = { files, at: this.now() };
    return files.some((f) => /^dcim\//i.test(f.relpath));
  }

  /** The camera's files; a scan right after the DCIM check takes that check's listing (once). */
  async *list(): AsyncIterable<PtpFile> {
    const checked = this.checked;
    this.checked = undefined;
    yield* checked !== undefined && this.now() - checked.at <= LISTING_REUSE_MS ? checked.files : await this.listFiles();
  }

  private async listFiles(): Promise<PtpFile[]> {
    let stdout: string;
    try {
      ({ stdout } = await gphoto2(this.run, ['--port', this.port, '--list-files'], { timeoutMs: LIST_TIMEOUT_MS }));
    } catch (e) {
      // Listing claims the camera as --summary does: another program holding it is the busy case.
      if (e instanceof SysError && isBusyError(e.stderr)) throw new BusyError();
      throw new Error(`Cannot list the camera: ${gphoto2Error(e)}`, { cause: e });
    }
    // R164: a file that could be written outside its folder is listed as unreadable, never downloaded.
    const files = parseListFiles(stdout).map((f) => (unsafePath(f) ? { ...f, readError: UNSAFE_PATH } : f));
    this.listed = new Map(files.map((f) => [f.relpath, f]));
    return files;
  }

  /**
   * The listed file behind `f`, or why it is not downloaded. Whatever the listing said, a target
   * outside the work dir is refused here too (R164).
   */
  private downloadable(f: SourceFile, workDir: string): PtpFile | string {
    const ptp = isPtpFile(f) ? f : this.listed.get(f.relpath);
    if (ptp === undefined) return NOT_LISTED;
    const target = path.join(localDir(workDir, ptp.folder), ptp.name);
    return unsafePath(ptp) || !within(workDir, target) ? UNSAFE_PATH : ptp;
  }

  /**
   * Downloads `files` to `<workDir>/<camera folder>/<name>`: each folder's files, in their order, in
   * gphoto2 calls of at most `batchSize` files and `BATCH_BYTES` (R147), however the folders
   * interleave (two mirrored stores do under a relpath sort). A failed call still returns the files
   * that landed; the others come back as errors. The next call starts only when the consumer asks
   * for more, so a cancel stops between batches (R151).
   */
  async *materializeMany(files: SourceFile[], workDir: string): AsyncIterable<Materialized> {
    const byFolder = new Map<string, Batch['items']>();
    for (const file of files) {
      const ptp = this.downloadable(file, workDir);
      if (typeof ptp === 'string') {
        yield { file, error: ptp };
        continue;
      }
      const items = byFolder.get(ptp.folder) ?? [];
      items.push({ file, ptp });
      byFolder.set(ptp.folder, items);
    }
    const batches = [...byFolder].flatMap(([folder, items]) =>
      chunks(items, this.batchSize).map((batch): Batch => ({ folder, items: batch })),
    );
    for await (const results of this.downloads(batches, workDir)) yield* results;
  }

  /** Each batch's results; a download starts only once the one before was consumed (`yield` awaits it). */
  private async *downloads(batches: Batch[], workDir: string): AsyncGenerator<Materialized[]> {
    for (const batch of batches) yield this.download(batch, workDir);
  }

  /** `materializeMany` for one file: its local path, or its error thrown. */
  async materialize(f: SourceFile, workDir: string): Promise<string> {
    const ptp = this.downloadable(f, workDir);
    if (typeof ptp === 'string') throw new Error(ptp);
    const [result] = await this.download({ folder: ptp.folder, items: [{ file: f, ptp }] }, workDir);
    if ('error' in result) throw new Error(result.error);
    return result.path;
  }

  /** One gphoto2 call for the batch, in the argument order gphoto2 applies them (R148), then what landed. */
  private async download({ folder, items }: Batch, workDir: string): Promise<Materialized[]> {
    // The store stays in the local path (R163): two slots holding the same relpath never share a
    // copy. The relpath, which keys dedupe and the destination, has it stripped.
    const dir = localDir(workDir, folder);
    let failure: string | undefined;
    try {
      // gphoto2 does not create the directories of its --filename pattern.
      await mkdir(dir, { recursive: true });
      const args = [
        '--port',
        this.port,
        '--folder',
        folder,
        '--filename',
        path.join(literal(dir), '%f.%C'),
        '--force-overwrite',
        ...items.flatMap(({ ptp }) => ['--get-file', String(ptp.index)]),
      ];
      // The work dir is the cwd: gphoto2 downloads into a temporary file there, then renames it.
      await gphoto2(this.run, args, { cwd: workDir, timeoutMs: batchTimeout(items) });
    } catch (e) {
      failure = `Download failed: ${gphoto2Error(e)}`;
    }
    return Promise.all(
      items.map(async ({ file, ptp }): Promise<Materialized> => {
        const target = path.join(dir, ptp.name);
        return (await isFile(target)) ? { file, path: target } : { file, error: failure ?? NOT_DOWNLOADED };
      }),
    );
  }

  async close(): Promise<void> {
    // Nothing to release: no gphoto2 process outlives its call.
  }
}
