import { copyFile, link, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getExiftool } from './dates.ts';

/**
 * exiftool reads the argument of `-TagsFromFile` as a FMT string, where `%d`, `%f`, `%e`, `%c` (and more) expand to parts of the
 * file being written: `<dir>/50%done/src.xmp` is read as `<dir>/50<target dir>one/src.xmp`. There is NO escape: `%%` is not
 * one (proven with the vendored exiftool 13.59, the reviewer's suggested `%%` still expands the `%d`). A path with a `%` is
 * therefore given to exiftool under another name that has none.
 */
const NEEDS_ALIAS = (file: string): boolean => file.includes('%');

/** An extension worth keeping on the alias (exiftool trusts the content but a few formats are still named by it). */
const aliasExtension = (file: string): string => {
  const ext = path.extname(file);
  return ext.length <= 9 && /^\.\w+$/.test(ext) ? ext : '';
};

/** Makes `alias` another name of `src`: a symbolic link, else a hard link, else a copy (a platform that allows neither link). */
async function aliasFile(src: string, alias: string): Promise<void> {
  try {
    await symlink(path.resolve(src), alias);
    return;
  } catch {
    // Windows without the privilege, or a file system with no symbolic links: try the next way.
  }
  try {
    await link(src, alias);
  } catch {
    await copyFile(src, alias);
  }
}

/**
 * A fresh folder for an alias, in the folder of the file being written (a work-dir folder the job's end and the start-up sweep clean,
 * so a killed worker leaves nothing behind), else in the temp dir. exiftool reads the alias's path as a FMT string too, so a folder
 * whose path holds a `%` is refused: when neither candidate is free of one, this throws.
 */
async function aliasFolder(prefix: string, beside: string): Promise<string> {
  for (const base of [path.resolve(beside), os.tmpdir()]) {
    if (base.includes('%')) continue;
    await mkdir(base, { recursive: true });
    return mkdtemp(path.join(base, prefix));
  }
  throw new Error(`No folder without a "%" in its path to read ${beside} through (exiftool would expand it)`);
}

/** Runs `run` with a name for `src` that has no `%` (`src` itself when it has none), the alias made beside `target`; it is removed afterwards. */
async function withoutPercent<T>(src: string, target: string, run: (safe: string) => Promise<T>): Promise<T> {
  if (!NEEDS_ALIAS(src)) return run(src);
  const dir = await aliasFolder('.aim-tags-', path.dirname(target));
  try {
    const alias = path.join(dir, `src${aliasExtension(src)}`);
    await aliasFile(src, alias);
    return await run(alias);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The worker's exiftool writing `args` to `file`, the way every built-in transform does: a minor error (a tag the format cannot
 * hold) is a warning, a real one throws. A `-TagsFromFile` source whose path holds a `%` is read through a `%`-free alias.
 *
 * A write that touched no file throws too. exiftool answers a `-TagsFromFile` source that is not there (gone, or its alias removed)
 * with "File '…' does not exist for -tagsFromFile option" on stderr and writes nothing; exiftool-vendored drops that line (it says
 * neither "error" nor "warning") and resolves with no file created, updated or unchanged, so the photo would go on without its tags.
 */
export async function writeTags(file: string, args: readonly string[]): Promise<void> {
  const at = args.indexOf('-TagsFromFile');
  const src = at < 0 ? undefined : args[at + 1];
  const write = async (list: readonly string[]): Promise<void> => {
    const { created, updated, unchanged } = await getExiftool().write(file, {}, { writeArgs: [...list], ignoreMinorErrors: true });
    if (created + updated + unchanged === 0) {
      const hint = src === undefined ? '' : ' (is the file it copies the tags from, ' + src + ', still there?)';
      throw new Error(`exiftool wrote nothing to ${file}${hint}`);
    }
  };
  if (src === undefined) return write(args);
  await withoutPercent(src, file, (safe) => write(args.with(at + 1, safe)));
}

/**
 * Runs `run` on a `%`-free name for `file`, which exiftool's `-W` would otherwise expand, and copies the result to `file`. Like
 * the non-`%` path (the vendored extraction creates the destination's folder) it creates `file`'s folder first.
 */
export async function withFormatSafeOutput(file: string, run: (safe: string) => Promise<void>): Promise<void> {
  if (!NEEDS_ALIAS(file)) return run(file);
  await mkdir(path.dirname(file), { recursive: true });
  const dir = await aliasFolder('.aim-out-', path.dirname(file));
  try {
    const temp = path.join(dir, 'out');
    await run(temp);
    await copyFile(temp, file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
