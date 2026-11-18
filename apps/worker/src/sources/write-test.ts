import { randomBytes } from 'node:crypto';
import { lstat, open, readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { messageOf } from '../errors.ts';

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
}

/** A message on one line for a person: control characters (a path with a line break in it) become spaces. */
const oneLine = (e: unknown): string => messageOf(e).replaceAll(/\p{Cc}/gu, ' ').trim();

/** Removes what an earlier test left behind (a crash between the create and the remove): only a file `isWriteTestFile` names, and only in `dir` itself. */
async function removeLeftovers(dir: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return; // the create below says what is wrong with the folder
  }
  await Promise.all(
    names
      .filter((name) => isWriteTestName(name))
      .map(async (name) => {
        const file = path.join(dir, name);
        try {
          if (isWriteTestFile(name, await lstat(file))) await unlink(file);
        } catch {
          // gone meanwhile, or not removable: the test itself decides
        }
      }),
  );
}

/** The answer when the create said "not there": a folder that does not exist yet is writable, a file in its place (Windows says "not there" for a path through a file too) is not. */
async function missingOrNot(dir: string, e: unknown): Promise<WriteCheck> {
  try {
    return (await stat(dir)).isDirectory() ? { ok: false, reason: oneLine(e) } : { ok: false, reason: `${dir} is not a folder` };
  } catch (inner) {
    return (inner as NodeJS.ErrnoException).code === 'ENOENT' ? { ok: true } : { ok: false, reason: oneLine(inner) };
  }
}

/**
 * Whether AIM can write to `dir`, proven by doing it on every platform (D116): a file is created there with exclusive create
 * (`.aim-write-test-<16 hex digits>`, no bytes) and removed again, and a leftover of an earlier test is removed first. A folder
 * that does not exist counts as writable: there is nothing in it to move or delete yet. A failure carries the system's words.
 */
export async function canWrite(dir: string, deps: WriteTestDeps = {}): Promise<WriteCheck> {
  await removeLeftovers(dir);
  const file = path.join(dir, `${WRITE_TEST_PREFIX}${(deps.suffix ?? (() => randomBytes(8).toString('hex')))()}`);
  try {
    await (await open(file, 'wx')).close();
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? await missingOrNot(dir, e) : { ok: false, reason: oneLine(e) };
  }
  try {
    await unlink(file);
  } catch (e) {
    return { ok: false, reason: oneLine(e) };
  }
  return { ok: true };
}

/** What a refused save or a refused step says of a folder that failed its test. */
export const cannotWriteText = (dir: string, reason: string): string => `AIM cannot write to ${dir}: ${reason}`;
