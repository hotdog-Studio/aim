import { randomBytes } from 'node:crypto';
import { lstat, open, readdir, realpath, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { currentPlatform } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import { messageOf } from '../errors.ts';
import { RENAME_RETRY_CODES, RENAME_RETRY_WAITS_MS, waitFor } from '../fsutil.ts';

/** What `canWrite` answers: the folder took a file and let it go, or the system's own words for why not. */
export type WriteCheck = { ok: true } | { ok: false; reason: string };

/** The first part of the name of the file `canWrite` makes: hidden, and AIM's own. */
const WRITE_TEST_PREFIX = '.aim-write-test-';

/** The one shape of name `canWrite` makes: the prefix and 16 lower-case hex digits. Anything else with a similar name is somebody's file. */
const WRITE_TEST_NAME = /^\.aim-write-test-[0-9a-f]{16}$/;

/** Whether `name` is of the shape `canWrite` makes (not yet proof that the file is its own: see `isWriteTestFile`). */
export const isWriteTestName = (name: string): boolean => WRITE_TEST_NAME.test(name);

/**
 * Whether an entry is the file `canWrite` made: the exact name, a regular file and no bytes. Only such an entry is never anyone's data (the scan does
 * not see it and the next test removes it when a crash left it); a file with that name and bytes in it, a folder or a link is the user's own.
 */
export const isWriteTestFile = (name: string, st: { isFile(): boolean; size: number }): boolean => isWriteTestName(name) && st.isFile() && st.size === 0;

export interface WriteTestDeps {
  /** The 16 hex digits of the file's name; default 8 random bytes. */
  suffix?(): string;
  /** How the test's own files are removed; default `fs.unlink` (a test can fail or race it). */
  unlink?(file: string): Promise<void>;
  /** The wait before a retry of a removal; default a timer. */
  wait?(ms: number): Promise<void>;
  /** The platform the folder's name is compared on (Windows does not tell `A` from `a`); default the host's. */
  platform?: Platform;
}

/** A message on one line for a person: control characters (a path with a line break in it) become spaces. */
const oneLine = (e: unknown): string => messageOf(e).replaceAll(/\p{Cc}/gu, ' ').trim();

const isMissing = (e: unknown): boolean => (e as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';

/** What a refusal says when the folder lets AIM make a file but not remove it, and `why` is the system's words. */
const cannotRemoveText = (why: string): string => `the folder lets AIM make a file but not remove it (${why})`;

/** Whether `file` is not there (a look at it says "not there"); any other answer means it may still be. */
async function isGone(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return false;
  } catch (e) {
    return isMissing(e);
  }
}

/**
 * Removes one of the test's files. A refusal that a scanner or a sync tool holding a just-made file gives (EPERM, EBUSY, EACCES: the codes and
 * the waits a rename has) is retried after each wait; "not there" is as good as removed, and so is a file that is gone when looked at again
 * after a failed removal (another test removed it, or Windows reports a file on its way out as busy). Rejects only for a file that is still there.
 */
async function removeOwn(file: string, deps: WriteTestDeps): Promise<void> {
  const wait = deps.wait ?? waitFor;
  for (let retry = 0; ; retry += 1) {
    try {
      if (deps.unlink === undefined) await unlink(file);
      else await deps.unlink(file);
      return;
    } catch (e) {
      const pause = RENAME_RETRY_WAITS_MS[retry];
      const code = (e as NodeJS.ErrnoException).code;
      if (pause === undefined || code === undefined || !RENAME_RETRY_CODES.has(code)) {
        if (isMissing(e) || (await isGone(file))) return;
        throw e;
      }
      await wait(pause); // NOSONAR S9382: the wait before the next attempt
    }
  }
}

/**
 * Removes what an earlier test left behind (a crash between the create and the remove): only a file `isWriteTestFile` names, and only in `dir`
 * itself. Answers why the folder cannot be tested, undefined when no leftover stands in the way: one that cannot be looked at, or one that is
 * still there after its removal failed (a folder that keeps one is not given another).
 */
async function removeLeftovers(dir: string, deps: WriteTestDeps): Promise<string | undefined> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return undefined; // the create below says what is wrong with the folder
  }
  const stuck = await Promise.all(
    names
      .filter((name) => isWriteTestName(name))
      .map(async (name): Promise<string | undefined> => {
        const file = path.join(dir, name);
        let st;
        try {
          st = await lstat(file);
        } catch (e) {
          return isMissing(e) ? undefined : `${name} cannot be looked at (${oneLine(e)})`;
        }
        if (!isWriteTestFile(name, st)) return undefined;
        try {
          await removeOwn(file, deps);
          return undefined;
        } catch (e) {
          return cannotRemoveText(`${name} is left in it: ${oneLine(e)}`);
        }
      }),
  );
  return stuck.find((why) => why !== undefined);
}

/** The answer when the create said "not there": a folder that does not exist yet is writable, a file in its place (Windows says "not there" for a path through a file too) is not. */
async function missingOrNot(dir: string, e: unknown): Promise<WriteCheck> {
  try {
    return (await stat(dir)).isDirectory() ? { ok: false, reason: oneLine(e) } : { ok: false, reason: `${dir} is not a folder` };
  } catch (statError) {
    return isMissing(statError) ? { ok: true } : { ok: false, reason: oneLine(statError) };
  }
}

/** One test of one folder, with nobody else's test in it (see `canWrite`). */
async function testFolder(dir: string, deps: WriteTestDeps): Promise<WriteCheck> {
  const stuck = await removeLeftovers(dir, deps);
  if (stuck !== undefined) return { ok: false, reason: stuck };
  const file = path.join(dir, `${WRITE_TEST_PREFIX}${(deps.suffix ?? (() => randomBytes(8).toString('hex')))()}`);
  try {
    await (await open(file, 'wx')).close();
  } catch (e) {
    return isMissing(e) ? await missingOrNot(dir, e) : { ok: false, reason: oneLine(e) };
  }
  try {
    await removeOwn(file, deps);
  } catch (e) {
    return { ok: false, reason: cannotRemoveText(oneLine(e)) };
  }
  return { ok: true };
}

/** The real path of `at`, or of its nearest ancestor that exists with the rest of the names after it: a link, a `..` or another spelling of one folder names it the same. */
async function realKey(at: string, rest: readonly string[]): Promise<string> {
  try {
    return path.join(await realpath(at), ...rest);
  } catch {
    const parent = path.dirname(at);
    return parent === at ? path.join(at, ...rest) : realKey(parent, [path.basename(at), ...rest]);
  }
}

/** The name a folder is queued under: its real path, in lower case where the platform does not tell `A` from `a` (Windows). */
async function queueKeyOf(dir: string, platform: Platform): Promise<string> {
  const real = await realKey(path.resolve(dir), []);
  return platform === 'win32' ? real.toLowerCase() : real;
}

/** The tests of each folder in this process, one after another: a test's own file is never found as a leftover by another test of the same folder. */
const turns = new Map<string, Promise<unknown>>();

/**
 * Whether AIM can write to `dir`, proven by doing it on every platform (D116): a file is created there with exclusive create
 * (`.aim-write-test-<16 hex digits>`, no bytes) and removed again, and a leftover of an earlier test is removed first. A folder
 * that does not exist counts as writable: there is nothing in it to move or delete yet. A failure carries the system's words. A folder that
 * lets AIM make the file but not remove it keeps the one file and is given no second. Tests of one folder, by its real path whatever name it
 * is asked by, run one after another.
 */
export async function canWrite(dir: string, deps: WriteTestDeps = {}): Promise<WriteCheck> {
  const key = await queueKeyOf(dir, deps.platform ?? currentPlatform());
  const before = turns.get(key) ?? Promise.resolve();
  const mine = before.then(() => testFolder(dir, deps));
  const settled = mine.catch(() => undefined);
  turns.set(key, settled);
  try {
    return await mine;
  } finally {
    if (turns.get(key) === settled) turns.delete(key);
  }
}

/** What a refused save or a refused step says of a folder that failed its test. */
export const cannotWriteText = (dir: string, reason: string): string => `AIM cannot write to ${dir}: ${reason}`;
