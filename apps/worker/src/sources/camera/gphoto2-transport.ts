import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { BusyError } from '@aim/core/plugins';
import type { Materialized } from '@aim/core/plugins';
import { messageOf } from '../../errors.ts';
import { SysError } from '../../sys.ts';
import type { RunOptions, RunResult, Runner } from '../../sys.ts';
import {
  assertSafeArgs,
  isBusyError,
  parseAutoDetect,
  parseListFiles,
  parseListFolders,
  parseSummaryLabel,
  parseSummaryModel,
  parseSummarySerial,
  stripStore,
} from '../gphoto2-parse.ts';
import type { PtpFile } from '../gphoto2-parse.ts';
import { CameraAccessError, UnreachableError, cameraLocalDir } from './transport.ts';
import type { CameraFile, CameraIdentity, CameraListing, CameraPort, CameraTransport } from './transport.ts';
import type { UsbRelease } from './usb-access-linux.ts';

/** `--auto-detect`: a camera that does not answer must not stall the device poll. */
const DETECT_TIMEOUT_MS = 30_000;
/** `--list-files` walks every folder of every store, and a phone can hold tens of thousands of files. */
const LIST_TIMEOUT_MS = 5 * 60_000;
/** A download call gets at least ten minutes… */
const BATCH_TIMEOUT_MS = 10 * 60_000;
/** …and longer when its files are too big to move in that time at this slowest working rate. */
const SLOWEST_BYTES_PER_S = 2 * 1024 * 1024;

/**
 * Ports a camera answers on: USB, and PTP/IP for a network camera. gphoto2's disk port lists every
 * mounted folder holding a DCIM, the block source's own cards among them, which must not come back
 * as cameras.
 */
const CAMERA_PORT = /^(usb|ptpip):/;

/** gphoto2's port for a camera reached by address: `ptpip:<host>[:<port>]`. */
const NETWORK_PORT_PREFIX = 'ptpip:';

const NOT_DOWNLOADED = 'gphoto2 did not download this file';

/** Every gphoto2 call: the argument guard first, and English messages for the parsers. */
async function gphoto2(run: Runner, args: string[], opts: RunOptions): Promise<RunResult> {
  assertSafeArgs(args);
  return await run('gphoto2', args, { ...opts, env: { ...opts.env, LC_ALL: 'C' } });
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

/** Whether a failed gphoto2 call says another program holds the camera. */
const isBusyFailure = (e: unknown): boolean => e instanceof SysError && isBusyError(e.stderr);

/**
 * What a failed gphoto2 call is to the core: `BusyError` when another program holds the camera; a network camera that failed in any
 * other way is `UnreachableError`, a USB one a plain `Error`; the message is gphoto2's own error line either way. What the Linux desktop's
 * recovery already made of a failure (the holder named in a `BusyError`, the access refusal) is given as it is.
 */
function failureOf(port: CameraPort, e: unknown): Error {
  if (e instanceof BusyError || e instanceof CameraAccessError) return e;
  if (isBusyFailure(e)) return new BusyError();
  const message = gphoto2Error(e);
  return port.network ? new UnreachableError(message, { cause: e }) : new Error(message, { cause: e });
}

/** `%` starts a gphoto2 `--filename` pattern token; `%%` is a literal one. */
const literal = (s: string): string => s.replaceAll('%', '%%');

const isFile = (p: string): Promise<boolean> =>
  stat(p).then(
    (s) => s.isFile(),
    () => false,
  );

/** The files of `files` that are not at their targets in `dir` (where a download call puts them). */
async function notLanded(files: CameraFile[], dir: string): Promise<CameraFile[]> {
  const there = await Promise.all(files.map((file) => isFile(path.join(dir, file.name))));
  return files.filter((_file, i) => !there[i]);
}

/** At least ten minutes, and longer for files too big to move in that time at the slowest rate. */
function batchTimeout(files: CameraFile[]): number {
  const bytes = files.reduce((sum, { size }) => sum + size, 0);
  return Math.max(BATCH_TIMEOUT_MS, Math.ceil((bytes / SLOWEST_BYTES_PER_S) * 1000));
}

/** The 1-based position `--get-file` addresses: a listed file's own `index`, else its handle (which `list` made of it). */
const indexOf = (file: CameraFile): string => String((file as Partial<PtpFile>).index ?? file.handle);

/**
 * Cameras in PTP/MTP mode, through the gphoto2 CLI. Nothing is held between calls: the camera is free once no gphoto2 process runs.
 * `networkCameras` are the addresses (`host` or `host:port`, already parsed) of PTP/IP cameras, each reached on its `ptpip:` port.
 */
export class Gphoto2Transport implements CameraTransport {
  private readonly run: Runner;
  /** The `ptpip:` port of every configured network camera. */
  private readonly networkPorts: string[];
  /** On a Linux desktop: what lets the desktop go of a camera it holds (and names the program that still does). Absent everywhere else. */
  private readonly usb: UsbRelease | undefined;

  constructor(deps: { run: Runner; networkCameras?: readonly string[]; release?: UsbRelease }) {
    this.run = deps.run;
    this.usb = deps.release;
    this.networkPorts = (deps.networkCameras ?? []).map((a) => NETWORK_PORT_PREFIX + a);
  }

  /** The camera on gphoto2's port `key`: a `ptpip:` port is a network camera, its address the rest. */
  portOf(key: string): CameraPort {
    return key.startsWith(NETWORK_PORT_PREFIX) ? { key, network: true, address: key.slice(NETWORK_PORT_PREFIX.length) } : { key, network: false };
  }

  async detect(): Promise<CameraPort[]> {
    const { stdout } = await gphoto2(this.run, ['--auto-detect'], { timeoutMs: DETECT_TIMEOUT_MS });
    // A configured address is asked on its own; a row `--auto-detect` printed for it would be a second camera.
    const detected = parseAutoDetect(stdout)
      .filter((c) => CAMERA_PORT.test(c.port) && !this.networkPorts.includes(c.port))
      .map((c) => ({ ...this.portOf(c.port), model: c.model }));
    return [...detected, ...this.networkPorts.map((key) => this.portOf(key))];
  }

  /**
   * A gphoto2 call that claims the camera. On a Linux desktop a USB camera that cannot be claimed is handed to the recovery (the desktop lets go, one
   * more try, the holder named); a network camera and every system without a recovery run the call once.
   */
  private claim(port: CameraPort, args: string[], opts: RunOptions): Promise<RunResult> {
    const call = (): Promise<RunResult> => gphoto2(this.run, args, opts);
    return this.usb === undefined || port.network ? call() : this.usb.claim(port.key, call, isBusyFailure);
  }

  /**
   * The download call that claims the camera, as `claim` does. The recovery on a Linux desktop calls again after a busy answer: that second call
   * asks only for the files not at their targets yet (gphoto2 writes a temporary file and renames it into place, so a file at its target is whole),
   * and runs gphoto2 no more when none is left. Resolves to undefined when no call was made.
   */
  private claimDownload(port: CameraPort, files: CameraFile[], dir: string, argsFor: (todo: CameraFile[]) => string[], opts: RunOptions): Promise<RunResult | undefined> {
    let calls = 0;
    const call = async (): Promise<RunResult | undefined> => {
      const again = calls > 0;
      calls += 1;
      const todo = again ? await notLanded(files, dir) : files;
      return todo.length === 0 ? undefined : gphoto2(this.run, argsFor(todo), opts);
    };
    return this.usb === undefined || port.network ? call() : this.usb.claim(port.key, call, isBusyFailure);
  }

  /** `--summary` claims the camera: its serial number, model and name. */
  async identify(port: CameraPort, timeoutMs: number): Promise<CameraIdentity> {
    let stdout: string;
    try {
      ({ stdout } = await this.claim(port, ['--port', port.key, '--summary'], { timeoutMs }));
    } catch (e) {
      throw failureOf(port, e);
    }
    return { serial: parseSummarySerial(stdout), model: parseSummaryModel(stdout), label: parseSummaryLabel(stdout) };
  }

  async list(port: CameraPort): Promise<CameraListing> {
    let stdout: string;
    try {
      ({ stdout } = await this.claim(port, ['--port', port.key, '--list-files'], { timeoutMs: LIST_TIMEOUT_MS }));
    } catch (e) {
      // Listing claims the camera as --summary does: another program holding it is the busy case.
      throw failureOf(port, e);
    }
    return { files: parseListFiles(stdout).map((f) => ({ ...f, handle: String(f.index) })), folders: parseListFolders(stdout).map((f) => stripStore(f)) };
  }

  /**
   * One gphoto2 call for the batch (the core hands it one folder's files), in the argument order gphoto2 applies them, then what
   * landed: a failed call still returns the files that landed; the others come back as errors. The call claims the camera as identify
   * and list do, so a desktop that took it is let go of first. A camera that answers busy (another program holds it, or the camera
   * itself says so) yields the files that landed and then throws `BusyError`, so the core can wait and ask for the files left.
   */
  async *fetch(port: CameraPort, files: CameraFile[], workDir: string, signal?: AbortSignal): AsyncIterable<Materialized> {
    if (files.length === 0) return;
    const [first] = files;
    // The store stays in the local path: two slots holding the same relpath never share a
    // copy. The relpath, which keys dedupe and the destination, has it stripped.
    const folder = first.folder;
    const dir = cameraLocalDir(workDir, folder);
    let failure: string | undefined;
    let busy: BusyError | undefined;
    try {
      // gphoto2 does not create the directories of its --filename pattern.
      await mkdir(dir, { recursive: true });
      const argsFor = (todo: CameraFile[]): string[] => [
        '--port',
        port.key,
        '--folder',
        folder,
        '--filename',
        path.join(literal(dir), '%f.%C'),
        '--force-overwrite',
        ...todo.flatMap((file) => ['--get-file', indexOf(file)]),
      ];
      // The work dir is the cwd: gphoto2 downloads into a temporary file there, then renames it.
      await this.claimDownload(port, files, dir, argsFor, { cwd: workDir, timeoutMs: batchTimeout(files), signal });
    } catch (e) {
      if (e instanceof SysError && e.kind === 'aborted') failure = 'Download failed: Cancelled';
      else if (e instanceof BusyError) busy = e;
      else if (isBusyFailure(e)) busy = new BusyError(gphoto2Error(e));
      else failure = `Download failed: ${gphoto2Error(e)}`;
    }
    const results = await Promise.all(
      files.map(async (file): Promise<Materialized> => {
        const target = path.join(dir, file.name);
        return (await isFile(target)) ? { file, path: target } : { file, error: failure ?? NOT_DOWNLOADED };
      }),
    );
    if (busy === undefined) {
      yield* results;
      return;
    }
    yield* results.filter((result) => 'path' in result);
    throw busy;
  }

  release(): Promise<void> {
    // No gphoto2 process outlives its call, so there is nothing to let go.
    return Promise.resolve();
  }
}
