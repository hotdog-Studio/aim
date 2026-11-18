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
  /** How the test's own files are removed; default `fs.unlink` (a test can fail or race it). */
  unlink?(file: string): Promise<void>;
}

/** A message on one line for a person: control characters (a path with a line break in it) become spaces. */
const oneLine = (e: unknown): string => messageOf(e).replaceAll(/\p{Cc}/gu, ' ').trim();

const isMissing = (e: unknown): boolean => (e as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';

/** What a refusal says when the folder lets AIM make a file but not remove it, and `why` is the system's words. */
const cannotRemoveText = (why: string): string => `the folder lets AIM make a file but not remove it (${why})`;

/** Removes one of the test's files; "not there" is as good as removed, whoever removed it. */
async function removeOwn(file: string, deps: WriteTestDeps): Promise<void> {
  try {
    if (deps.unlink === undefined) await unlink(file);
    else await deps.unlink(file);
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
}

/**
 * Removes what an earlier test left behind (a crash between the create and the remove): only a file `isWriteTestFile` names, and only in `dir`
 * itself. Answers why one could not be removed, undefined when none is left: a folder that keeps one is not given another.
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
        try {
          if (isWriteTestFile(name, await lstat(file))) await removeOwn(file, deps);
          return undefined;
        } catch (e) {
          return isMissing(e) ? undefined : `${name} is left in it: ${oneLine(e)}`;
        }
      }),
  );
  return stuck.find((why) => why !== undefined);
}

/** The answer when the create said "not there": a folder that does not exist yet is writable, a file in its place (Windows says "not there" for a path through a file too) is not. */
async function missingOrNot(dir: string, e: unknown): Promise<WriteCheck> {
  try {
    return (await stat(dir)).isDirectory() ? { ok: false, reason: oneLine(e) } : { ok: false, reason: `${dir} is not a folder` };
  } catch (inner) {
    return isMissing(inner) ? { ok: true } : { ok: false, reason: oneLine(inner) };
  }
}

/** One test of one folder, with nobody else's test in it (see `canWrite`). */
async function testFolder(dir: string, deps: WriteTestDeps): Promise<WriteCheck> {
  const stuck = await removeLeftovers(dir, deps);
  if (stuck !== undefined) return { ok: false, reason: cannotRemoveText(stuck) };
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

/** The tests of each folder in this process, one after another: a test's own file is never found as a leftover by another test of the same folder. */
const turns = new Map<string, Promise<unknown>>();

/**
 * Whether AIM can write to `dir`, proven by doing it on every platform (D116): a file is created there with exclusive create
 * (`.aim-write-test-<16 hex digits>`, no bytes) and removed again, and a leftover of an earlier test is removed first. A folder
 * that does not exist counts as writable: there is nothing in it to move or delete yet. A failure carries the system's words. A folder that
 * lets AIM make the file but not remove it keeps the one file and is given no second. Tests of one folder run one after another.
 */
export async function canWrite(dir: string, deps: WriteTestDeps = {}): Promise<WriteCheck> {
  const key = path.resolve(dir);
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
