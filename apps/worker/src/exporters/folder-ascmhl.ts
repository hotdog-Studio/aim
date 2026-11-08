import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { ExportContext } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';
import { hashFile } from '../hash.ts';
import { appendGeneration, entryProblem, pathProblem } from './ascmhl.ts';
import type { AscMhlEntry } from './ascmhl.ts';

/** The tool name the creator info carries. */
const TOOL = 'AIM';

/** A file of the destination tree that a generation lists. */
export interface ProofFile {
  /** What the job log calls the file: its path on the card. */
  readonly name: string;
  /** Where it landed. */
  readonly dest: string;
  /** The folder the generation's `ascmhl/` sits in; `dest` is below it. */
  readonly root: string;
  /** The verified XXH3-128 when the exporter has it; else the destination is hashed. */
  readonly xxh128?: string;
}

/** The tail of each root's writes: two instances or jobs on one root never interleave their generations (the writer has no lock). */
const queues = new Map<string, Promise<unknown>>();

/** Runs `work` after every earlier call for `root` ended, whether it succeeded or not. */
async function serialized<T>(root: string, work: () => Promise<T>): Promise<T> {
  const key = path.resolve(root);
  const mine = (queues.get(key) ?? Promise.resolve()).then(work);
  const settled = mine.then(
    () => undefined,
    () => undefined,
  );
  queues.set(key, settled);
  try {
    return await mine;
  } finally {
    if (queues.get(key) === settled) queues.delete(key);
  }
}

/** `dest` as a `/`-separated path relative to `root`. */
const relpathOf = (root: string, dest: string): string => path.relative(root, dest).split(path.sep).join('/');

/** Logs that `file` is left out of the generation, and why; there is no entry for it. */
function leaveOut(ctx: ExportContext, file: ProofFile, why: string): undefined {
  ctx.log('warn', `ASC MHL: ${file.name} is left out of the generation: ${why}`);
  return undefined;
}

/**
 * The generation entry of a file as it is on disk, or undefined (the log says why) when the writer would refuse it
 * (its path, size, time or hash) or it cannot be read: one odd file never costs the generation of the others.
 */
async function entryOf(ctx: ExportContext, file: ProofFile): Promise<AscMhlEntry | undefined> {
  const relpath = relpathOf(file.root, file.dest);
  const pathIssue = pathProblem(relpath);
  if (pathIssue !== undefined) return leaveOut(ctx, file, pathIssue);
  try {
    const st = await stat(file.dest);
    const entry = { relpath, size: st.size, mtime: Math.round(st.mtimeMs), xxh128: file.xxh128 ?? (await hashFile(file.dest)).xxh128 };
    const problem = entryProblem(entry);
    return problem === undefined ? entry : leaveOut(ctx, file, problem);
  } catch (err) {
    return leaveOut(ctx, file, messageOf(err));
  }
}

/** Files read at a time for the generation: small chunks, so a cancel is seen between them (546). */
const CHUNK = 4;

/**
 * The entries of `files` (`undefined` for each left out), a chunk at a time and in order: a cancelled job reads no
 * further, and the job's current file says that it is writing the generation, not what it copied last.
 */
async function entriesOf(ctx: ExportContext, files: readonly ProofFile[], from = 0, found: Array<AscMhlEntry | undefined> = []): Promise<Array<AscMhlEntry | undefined>> {
  const chunk = files.slice(from, from + CHUNK);
  if (chunk.length === 0 || ctx.cancelled()) return found;
  ctx.progress(0, `ASC MHL: ${chunk[0]!.name}`);
  found.push(...(await Promise.all(chunk.map((file) => entryOf(ctx, file)))));
  return entriesOf(ctx, files, from + CHUNK, found);
}

/** One generation in `root` from the files that could be read; none, and nothing is written. A cancelled job writes none. */
async function writeGeneration(ctx: ExportContext, root: string, files: readonly ProofFile[], ignore: readonly string[]): Promise<void> {
  ctx.log('info', `ASC MHL: reading ${files.length} ${files.length === 1 ? 'file' : 'files'} for the generation in ${root}`);
  const entries = (await entriesOf(ctx, files)).filter((e) => e !== undefined);
  if (ctx.cancelled()) return;
  const unique = [...new Map(entries.map((e) => [e.relpath, e])).values()];
  if (unique.length === 0) {
    ctx.log('warn', `ASC MHL: no file of this job could be recorded in ${root}; no generation written`);
    return;
  }
  const creator = { tool: TOOL, version: ctx.appVersion, host: ctx.host, jobId: ctx.jobId };
  const made = await serialized(root, () => appendGeneration(root, unique, creator, { ignore }));
  ctx.log('info', `ASC MHL: generation ${made.number} written to ${path.join(root, path.dirname(made.file))} (${made.entries} files)`);
}

/**
 * Appends one generation to the `ascmhl/` folder of each root `files` sit in (a card mirror's card folder, else the
 * instance's root): the files that landed in the destination, as they are on disk (the clips and support files that were
 * verified; a sidecar copy is read from the destination, not verified against the card). `ignore`: files of the tree that
 * are not entries (AIM's own manifests), so the reference tool does not report them as new.
 */
export async function writeProofs(ctx: ExportContext, files: readonly ProofFile[], ignore: readonly string[]): Promise<void> {
  if (files.length === 0) {
    ctx.log('warn', 'ASC MHL: no file of this job is in the destination; no generation written');
    return;
  }
  const byRoot = Map.groupBy(files, (f) => f.root);
  await Promise.all([...byRoot].map(([root, group]) => writeGeneration(ctx, root, group, ignore)));
}
