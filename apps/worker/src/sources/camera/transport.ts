import path from 'node:path';
import { wallClockFromEpoch } from '@aim/core/layout';
import { CAMERA_UNREACHABLE_MESSAGE } from '@aim/core/plugins';
import type { Materialized, SourceFile } from '@aim/core/plugins';

/*
 * What a camera transport is. The camera core (`core.ts`) owns every rule — the probe cache, the busy and failed
 * back-offs, the idle re-probe, batching, path safety, the `ptp-<serial>` ids — and asks a transport only five questions. A transport
 * holds nothing but the means of reaching a camera (gphoto2, PTP/IP over TCP, Windows Portable Devices through the helper) and must
 * not decide anything the core decides: it reports what the camera said, and throws what went wrong.
 */

/**
 * One camera's address on a transport. `key` names it, is unique per transport and is what the card's `DeviceInfo.port` carries
 * (`usb:001,004`, `ptpip:192.168.1.5`); a camera that reports no serial number is known by it (`ptp-<model>-<key>`). `network`: reached
 * by an address (it can be off or asleep and is then unreachable, not gone), as against a cable (it leaves its port when unplugged).
 *
 * `model` and `address` are optional additions to `{ key, network }`: `model` is what the transport's own listing called
 * the camera (gphoto2's `--auto-detect` names a USB camera before it is asked anything, and the core needs the name to list a camera
 * that is busy); `address` is the host and port a network camera is reached by, which the core shows as the camera's name while it is
 * busy or unreachable and puts in its log lines. Both are left out when the transport has nothing to say.
 */
export interface CameraPort {
  key: string;
  network: boolean;
  model?: string;
  address?: string;
}

/** What a camera says of itself; every field is left out when the camera does not say it. */
export interface CameraIdentity {
  serial?: string;
  model?: string;
  /** The name the card shows (`Sony ZV-E10`). */
  label?: string;
  vendor?: string;
}

/**
 * A file on a camera, as `list` reports it. `relpath` is the camera's own path without any storage prefix (`DCIM/100NIKON/DSC_0001.JPG`)
 * and keys dedupe and the destination; `folder` is the camera folder the file is in, storage included, `/`-separated (the local copy
 * keeps it, so two stores holding one relpath never share a copy); `name` is the file's own name. `folder` and `name` are
 * what the core's path safety judges: they are hostile input. `handle` is whatever the transport needs to ask for the file again (it is
 * opaque to the core). `size` is in bytes and `mtime` in epoch milliseconds, `0` when the transport does not know it.
 */
export interface CameraFile extends SourceFile {
  handle: string;
  folder: string;
  name: string;
}

/**
 * A camera's listing with the folders it names. `folders` are the camera's folders, storage prefix removed, an empty one included
 * (a store whose `DCIM` is empty still marks the device as a camera). A transport that cannot name folders returns the files as
 * a plain array instead, and the core then decides from the files alone.
 */
export interface CameraListing {
  files: CameraFile[];
  folders: readonly string[];
}

/**
 * A USB camera whose device node the user may not read and write (a Linux desktop): not a busy camera, and no second try helps. `message` says what to do,
 * and is what the user reads.
 */
export class CameraAccessError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CameraAccessError';
  }
}

/**
 * A network camera that does not answer on its address (off, asleep, out of range). `message` is what the transport saw, for the log;
 * a camera on a cable that does not answer throws a plain `Error` instead.
 */
export class UnreachableError extends Error {
  constructor(message = CAMERA_UNREACHABLE_MESSAGE, options?: ErrorOptions) {
    super(message, options);
    this.name = 'UnreachableError';
  }
}

/**
 * The five operations of a camera transport. `identify`, `list` and `fetch` throw `BusyError` (`@aim/core/plugins`) when another
 * program holds the camera and `UnreachableError` for a network camera that does not answer; any other failure is a plain `Error`
 * whose message is what the user may read. The core never interprets anything else, so a transport that wants a message shown puts it
 * in `message`. A transport is read-only: it never writes to, deletes from or configures a camera, and it writes files only under the
 * `workDir` it is given.
 */
export interface CameraTransport {
  /** The cameras on this transport right now: every camera that is plugged in, and every address that is configured. Does not claim any. */
  detect(): Promise<CameraPort[]>;
  /** Claims the camera and asks who it is; it answers within `timeoutMs` or throws. The core calls it once per plug-in, not on every poll. */
  identify(port: CameraPort, timeoutMs: number): Promise<CameraIdentity>;
  /**
   * Every file on the camera, folders included when the transport can name them (`CameraListing`). `signal` is the job's cancel, optional and
   * additive: a transport that honours it ends the listing at once and throws (nothing is listed); one that cannot (gphoto2 runs `--list-files` to the
   * end or to its own 5-minute limit, as it always did) ignores it.
   */
  list(port: CameraPort, signal?: AbortSignal): Promise<CameraFile[] | CameraListing>;
  /**
   * Copies `files` — which the core has already judged path-safe, and which share one `folder` — to `cameraLocalPath(workDir, file)`, and
   * yields one `Materialized` per file: its `path`, or an `error` the user may read (a file that did not land; "Download failed: …").
   * `signal` is the job's cancel: it ends a running copy. Yielding fewer results than files, or throwing, is read by the core as
   * "the rest did not arrive". Each result's `file` must be the very object this call was given, not a copy of it (the core matches
   * results to files by object identity; a result for a copy is no answer, and the file it stands for is reported as not handed over).
   */
  fetch(port: CameraPort, files: CameraFile[], workDir: string, signal?: AbortSignal): AsyncIterable<Materialized>;
  /** The job is done with the camera: let it go. Called once, when a session closes; a transport that holds nothing between calls does nothing. */
  release(port: CameraPort): Promise<void>;
}

/** The segments of a camera folder (`/store_00010001/DCIM` → `store_00010001`, `DCIM`). */
export const folderSegments = (folder: string): string[] => folder.split('/').filter((s) => s !== '');

/** The camera folder under the work dir, store included. */
export const cameraLocalDir = (workDir: string, folder: string): string => path.join(workDir, ...folderSegments(folder));

/** Where `fetch` writes `file`: `<workDir>/<camera folder>/<name>`. The core refuses a file whose path leaves `workDir` before it asks. */
export const cameraLocalPath = (workDir: string, file: { folder: string; name: string }): string =>
  path.join(cameraLocalDir(workDir, file.folder), file.name);

/**
 * The time a downloaded copy is given, from a listing's `mtime`. A camera tells its wall clock (no zone), which the transports read as if
 * UTC so that the dedupe key does not depend on the PC (the listing's `mtime` is that key and stays as it is). The COPY's time is what the
 * date folders, the file names and the destination's "Date modified" are made from, and those are rendered in the worker's zone: so the
 * copy is stamped with the instant at which `tz` (the worker's zone; this process's own when absent) shows that same wall clock, as gphoto2
 * does on Linux. A wall clock that `tz` shows twice (the hour a clock change repeats) gets its first instant. One that `tz` never shows (the
 * hour a clock change skips: 02:30 where the clocks go from 02:00 to 03:00) gets the instant at the offset BEFORE the change, which `tz` shows
 * as the same wall clock moved forward by the skipped hour (03:30). That is what a camera that does not follow the change would have meant (its
 * 02:30 is the PC's 03:30), and, unlike the hour before, it never moves a clock change at midnight back onto the previous day's date folder.
 * Where the skip ENDS at midnight (Nuuk: 23:00 becomes 24:00) that instant would be on the next day's: the instant before the gap is used then,
 * which keeps the clock on its own calendar day. A zone that skips a WHOLE day (Pacific/Apia, 30 December 2011) has no instant on that day at all: the
 * clock is then filed on the day before the gap, the nearest day the zone shows.
 * `0` and anything not a time are returned as they are.
 */
export function copyTimeOf(cameraClockMs: number, tz?: string): number {
  if (!Number.isFinite(cameraClockMs) || cameraClockMs <= 0) return cameraClockMs;
  const offsetAt = (instant: number): number => {
    const w = wallClockFromEpoch(instant, tz);
    return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - Math.floor(instant / 1000) * 1000;
  };
  // The offset at the first guess may be on the other side of a clock change from the answer's: ask again at the answer.
  const first = cameraClockMs - offsetAt(cameraClockMs);
  const second = cameraClockMs - offsetAt(first);
  // `second` is the answer when `tz` shows it as the camera's wall clock; when it does not, the wall clock was skipped and the later guess is the one.
  if (second + offsetAt(second) === cameraClockMs) return second;
  // The later guess is the instant after the skipped hour, which a skip that ends AT midnight (Nuuk) shows on the next calendar day: then the
  // earlier one, the instant before the gap, keeps the clock on its own day.
  const later = Math.max(first, second);
  const shown = wallClockFromEpoch(later, tz);
  const camera = new Date(cameraClockMs);
  return shown.day === camera.getUTCDate() ? later : Math.min(first, second);
}
