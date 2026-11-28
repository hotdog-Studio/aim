// The bounds of the smokes' waits and tools, and the words a bound that ran out is reported in (task w3clip): Jenkins's 2-core Windows agent is several times slower than the
// PC the smokes were written on, and a bare "Command failed" or "no X within N s" cost a guess about whether the machine or the app was at fault. Used by scripts/smoke.mjs
// (which runs in the image, in the native smoke and in the app smoke) and by scripts/preflight-native.mjs and scripts/preflight-app.mjs.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * scripts/smoke.mjs's fixed bounds. Timed on a fast PC: the import 2.1 s (4.1 s with the video transform, ffmpeg's first encode), the upload job 1.0 s, the worker's answer and
 * the web's health under a second, one `docker run` of a tool 0.5 s, one request under 0.1 s. A bound is a limit and not an expectation: where the wait is CPU work (the app
 * and its tools starting, the import with its transforms) it leaves 30 to 70 times that; the rest were already 100 times that or more and stay.
 */
export const SMOKE_BOUNDS = {
  /** From the first request to the web answering 200 on its health route (the migration and Next's start). */
  healthS: 180,
  /** From the login to the worker answering the settings (503 while it starts and loads its plug-ins). */
  workerS: 120,
  /** From the card being plugged to a finished import (the transforms and the tools' first runs are in it). */
  importS: 300,
  /** An upload job from its first chunk to finished (no transform), and from its creation to receiving. */
  uploadS: 120,
  receivingS: 60,
  /** One tool (`docker run` of one, an ffprobe). */
  toolMs: 60_000,
  /** One request to the app. */
  requestMs: 30_000,
};

/**
 * The failure to report for a program Node ended at its `timeout`: `error.killed` with no string code (a full output buffer kills the child too, with a code of its own). Returns
 * "<subject> within N s (the machine may be slow): <what Node said>" with `error` as its cause, or undefined for any other failure.
 */
export function boundError(error, subject, limitMs) {
  if (error?.killed !== true || typeof error.code === 'string') return undefined;
  return new Error(`${subject} within ${limitMs / 1000} s (the machine may be slow): ${error.message}`, { cause: error });
}

/** The failure to report for a request `AbortSignal.timeout(limitMs)` cut (a `TimeoutError`), or undefined for any other failure. */
export function timedOutRequest(what, error, limitMs) {
  if (error?.name !== 'TimeoutError') return undefined;
  return new Error(`${what} did not answer within ${limitMs / 1000} s (the machine may be slow)`, { cause: error });
}

/**
 * Runs a program from its absolute path with an argument array, ended by Node after `limitMs`; resolves with its stdout. `exec(file, args, options)` is the promisified
 * `execFile` by default. A program Node ended at its bound fails as `boundError` words it, with `subject` ("ffmpeg did not finish making the long clip"; "<name> did not finish"
 * by default) as the sentence's start; any other failure is rethrown as it was. A `signal` (optional), when aborted, ends the program and fails the call with an `AbortError`.
 */
export async function execBounded(file, args, limitMs, subject = `${path.basename(file)} did not finish`, exec = execFileAsync, signal = undefined) {
  try {
    const { stdout } = await exec(file, args, { encoding: 'utf8', windowsHide: true, timeout: limitMs, maxBuffer: 16 * 1024 * 1024, ...(signal === undefined ? {} : { signal }) });
    return stdout;
  } catch (error) {
    throw boundError(error, subject, limitMs) ?? error;
  }
}

/**
 * Calls `attempt` every `pollMs` until it returns something other than undefined, and returns that; fails after `limitS` seconds with "no <what> within N s (the machine may be
 * slow)". The last attempt is made when the limit is up, so a wait that answers on time never fails.
 */
export async function until(what, limitS, attempt, { sleep = sleepMs, now = Date.now, pollMs = 1000 } = {}) {
  const deadline = now() + limitS * 1000;
  for (;;) {
    const value = await attempt(); // NOSONAR S9382: a poll, one attempt after the other
    if (value !== undefined) return value;
    if (now() >= deadline) throw new Error(`no ${what} within ${limitS} s (the machine may be slow)`);
    await sleep(pollMs); // NOSONAR S9382: a poll
  }
}
