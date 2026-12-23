// Where a program the shell runs on Linux is: an absolute path found on PATH, so a child process never starts from a bare name that a
// working folder or a relative PATH entry could answer. Plain logic: the file check comes in as a parameter.
import { access, constants, stat } from 'node:fs/promises';
import path from 'node:path';

/** A regular file this user may execute. A folder, a missing file and one with no execute bit for this user are not. */
export async function isExecutableFile(file: string): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false;
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The check, made safe to ask of every entry at once: a check that fails says "not executable". */
async function accepted(isExecutable: (file: string) => Promise<boolean>, file: string): Promise<boolean> {
  try {
    return await isExecutable(file);
  } catch {
    return false;
  }
}

/**
 * The absolute path of the program `name` on `env.PATH` (entries split on `:`, asked in order), or `undefined`. Empty and relative entries are
 * skipped, and a `name` that holds a `/` is never looked up: it is not a bare program name.
 */
export async function programOnPath(name: string, env: NodeJS.ProcessEnv, isExecutable: (file: string) => Promise<boolean>): Promise<string | undefined> {
  if (name === '' || name.includes('/')) return undefined;
  const files = (env.PATH ?? '')
    .split(':')
    .filter((entry) => entry.startsWith('/'))
    .map((entry) => path.posix.join(entry, name));
  // Every entry is asked at once (a PATH holds a handful); the first in PATH's order that is executable wins.
  const answers = await Promise.all(files.map((file) => accepted(isExecutable, file)));
  return files.find((_file, index) => answers[index] === true);
}
