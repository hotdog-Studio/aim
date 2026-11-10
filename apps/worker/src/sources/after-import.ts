import { access, constants, lstat, mkdir, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { AFTER_IMPORT } from '@aim/core/drop';
import type { AfterImport } from '@aim/core/drop';
import { extOf } from '@aim/core/media';
import type { DeviceInfo, Source } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';
import { withSuffix } from '../exporters/folder.ts';
import { RULES_BY_EXT, stemKey } from '../scan-pairing.ts';

/** The done folder's name when an instance sets none: hidden, so it is never a card. */
export const DEFAULT_DONE_DIR = '.aim-done';

/** What the Settings form says when a drop folder is read-only and "after import" is not `keep` (R665 uses it for a card's rule too). */
export const READ_ONLY_MESSAGE = 'The drop folder is read-only; mount it read-write, or keep "after import" at keep';

/** The most `_n` names tried for a file in the done folder before it is given up as taken. */
const DONE_SUFFIXES = 999;

/** What a job's row says of one file, as `job_files` holds it: enough to decide it landed and to check it is still the file the job read. */
export interface AfterImportRow {
  relpath: string | null;
  size: number | null;
  mtime: number | null;
  status: string | null;
  reason: string | null;
}

/** A file the step handles: its relpath under the card, and the size and mtime the job saw (null: not checked). */
export interface AfterImportEntry {
  relpath: string;
  size: number | null;
  mtime: number | null;
}

/** What the step did for a card. */
export interface AfterImportOutcome {
  /** Files moved or deleted (a file already gone counts as handled). */
  handled: number;
  /** Files that stayed because they could not be moved or deleted, or are no longer the file the job read. */
  stayed: number;
  /** The first error text, when a file stayed for an error. */
  error?: string;
  /** The relpaths handled, in order. */
  done: string[];
  /** Whether the card's folder was removed (it held nothing but hidden files afterwards). */
  cardRemoved: boolean;
  /** The card's revision after the step (the walker's fingerprint of what is left); undefined once the card folder is gone. */
  revision?: string;
  /** The line the job log gets. */
  summary: string;
}

/**
 * What the device manager asks of a drop source after its job: the policy a card gets (its own rule
 * over the instance's setting) and the step itself. A source without them is never asked.
 */
export interface AfterImportHook {
  /**
   * The effective policy for a card: its rule's `after_import` when it has one, else the instance's
   * setting (`keep` by default). Task 138's rename fast path reads it too.
   */
  afterImportFor(rules: { after_import?: AfterImport } | null | undefined): AfterImport;
  /** Moves or deletes the files the job `rows` say landed; never rejects. */
  afterImport(info: DeviceInfo, rows: readonly AfterImportRow[], policy: Exclude<AfterImport, 'keep'>): Promise<AfterImportOutcome>;
}

/** Whether `source` runs the after-import step. */
export function hasAfterImport(source: Source): source is Source & AfterImportHook {
  const hook = source as Partial<AfterImportHook>;
  return typeof hook.afterImport === 'function' && typeof hook.afterImportFor === 'function';
}

/** Whether `source` can say if its folder is writable (a drop source: R665's check at a card rule's save). */
export function checksWritable(source: Source): source is Source & { isWritable(): Promise<boolean> } {
  return typeof (source as { isWritable?: unknown }).isWritable === 'function';
}

/** The effective policy: the card's rule over the instance's setting. */
export function effectiveAfterImport(instance: AfterImport | undefined, rule: AfterImport | undefined): AfterImport {
  return rule ?? instance ?? AFTER_IMPORT[0];
}

/**
 * Whether `name` can be an instance's done folder: one hidden folder name directly under the drop
 * folder (a dot first, no separator, not `.` or `..`), so the move is always a rename on the same
 * file system and the folder is never a card.
 */
export function isDoneDirName(name: string): boolean {
  if (name.length < 2 || name.length > 255 || !name.startsWith('.') || name === '..') return false;
  return !/[\\/:\0]/.test(name);
}

/** The text a refused done folder name gets in Settings. */
export const DONE_DIR_MESSAGE = 'Use one folder name that starts with a dot, such as .aim-done: it sits inside the drop folder and is never a card';

/** Whether the folder can be written to (the mount is not read-only and the user may write). A missing folder counts as writable: nothing says otherwise yet. */
export async function dropFolderWritable(dir: string): Promise<boolean> {
  try {
    await access(dir, constants.W_OK);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

const LANDED_SKIPS: ReadonlySet<string> = new Set(['already_imported', 'duplicate']);

/** A file the job landed: imported, or skipped because it was imported before or is a duplicate of a file that was. */
function landed(row: AfterImportRow): boolean {
  return row.status === 'imported' || (row.status === 'skipped' && row.reason !== null && LANDED_SKIPS.has(row.reason));
}

/** A sidecar row whose parent clip's stem key is one of `parents` (the pairing table says which clip it belongs to). */
function followsParent(relpath: string, parents: ReadonlySet<string>): boolean {
  const lower = relpath.toLowerCase();
  return (RULES_BY_EXT.get(extOf(lower)) ?? []).some((rule) => rule.parents(lower).some((key) => parents.has(key)));
}

/**
 * The files to move or delete from a job's rows (R664): every file it landed, and the sidecars of
 * those (an `ignored` row with reason `sidecar` whose clip landed). Failed, ignored (extension,
 * hidden), merged and never-listed files are left.
 */
export function entriesToHandle(rows: readonly AfterImportRow[]): AfterImportEntry[] {
  const named = rows.filter((row): row is AfterImportRow & { relpath: string } => row.relpath !== null && row.relpath !== '');
  const landedRows = named.filter(landed);
  const parents = new Set(landedRows.map((row) => stemKey(row.relpath)));
  const sidecars = named.filter((row) => row.status === 'ignored' && row.reason === 'sidecar' && followsParent(row.relpath, parents));
  return [...landedRows, ...sidecars].map(({ relpath, size, mtime }) => ({ relpath, size, mtime }));
}

/** `relpath` (POSIX) under `root` as a path, or undefined when it is empty, climbs out of `root` or is not a plain relative path. */
function under(root: string, relpath: string): string | undefined {
  const segments = relpath.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..' || s.includes('\0'))) return undefined;
  const abs = path.join(root, ...segments);
  const back = path.relative(root, abs);
  return back === '' || back === '..' || back.startsWith(`..${path.sep}`) || path.isAbsolute(back) ? undefined : abs;
}

const isMissing = (e: unknown): boolean => (e as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';

/** Whether the file on disk is still the one the job read: a regular file of the same size and mtime (a missing size or mtime is not compared). */
async function unchanged(abs: string, entry: AfterImportEntry): Promise<'same' | 'gone' | 'changed'> {
  let st;
  try {
    st = await lstat(abs);
  } catch (e) {
    if (isMissing(e)) return 'gone';
    throw e;
  }
  if (!st.isFile()) return 'changed';
  if (entry.size !== null && st.size !== entry.size) return 'changed';
  if (entry.mtime !== null && Math.round(st.mtimeMs) !== entry.mtime) return 'changed';
  return 'same';
}

/** The first free name for `target` in the done folder: itself, else `_1`, `_2`, … before the extension (R666). */
async function freeName(target: string): Promise<string> {
  for (let n = 0; n <= DONE_SUFFIXES; n += 1) {
    const candidate = n === 0 ? target : withSuffix(target, n);
    try {
      await lstat(candidate);
    } catch (e) {
      if (isMissing(e)) return candidate;
      throw e;
    }
  }
  throw new Error(`${path.basename(target)} and its _1 to _${DONE_SUFFIXES} names are all taken in the done folder`);
}

/** Where the step works. */
export interface AfterImportPlan {
  /** The drop folder: nothing outside it is touched. */
  dropDir: string;
  /** The instance's done folder name (`isDoneDirName`). */
  doneDir: string;
  /** The card: its folder name, or '' for the root card (the files at the drop folder's top). */
  card: string;
  policy: Exclude<AfterImport, 'keep'>;
  entries: readonly AfterImportEntry[];
  /** Whether the card's folder itself may go once it holds nothing but hidden files (not the root card, not a continuous card). */
  removeCardFolder: boolean;
}

/** Every folder from `abs`'s parent up to `folder`, `folder` included. */
function chainTo(folder: string, abs: string): string[] {
  const chain: string[] = [];
  for (let dir = path.dirname(abs); dir.length > folder.length; dir = path.dirname(dir)) chain.push(dir);
  chain.push(folder);
  return chain;
}

/**
 * Removes `dir` when it holds nothing but hidden files (the `.aim-ready` marker, a `.DS_Store`: R656),
 * those with it. A folder, or any other kind of entry, means it is not empty. True when it was removed.
 */
async function removeIfEmpty(dir: string): Promise<boolean> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  if (!entries.every((e) => e.isFile() && e.name.startsWith('.'))) return false;
  await Promise.all(entries.map((e) => unlink(path.join(dir, e.name))));
  await rmdir(dir);
  return true;
}

/** The folders the step emptied, deepest first; a folder that still holds something keeps its parents. True when the card's own folder was removed. */
async function pruneFolders(folder: string, touched: ReadonlySet<string>, removeCardFolder: boolean): Promise<boolean> {
  const dirs = [...new Set([...touched].flatMap((abs) => chainTo(folder, abs)))].filter((d) => removeCardFolder || d !== folder);
  dirs.sort((a, b) => b.length - a.length);
  const blocked = new Set<string>();
  let cardRemoved = false;
  for (const dir of dirs) {
    if (blocked.has(dir)) continue;
    // Sequential, deepest first: a parent is judged only after its children are gone.
    const removed = await removeIfEmpty(dir).catch(() => false); // NOSONAR S9382 deepest first, each folder judged after its children
    if (removed) cardRemoved ||= dir === folder;
    else blocked.add(path.dirname(dir));
  }
  return cardRemoved;
}

/** One file: moved to the done folder, deleted, or left. Rejects with the file system's error; the caller counts it as staying. */
async function handleOne(plan: AfterImportPlan, folder: string, doneRoot: string, entry: AfterImportEntry): Promise<'handled' | 'stayed'> {
  const src = under(folder, entry.relpath);
  if (src === undefined) return 'stayed';
  const state = await unchanged(src, entry);
  if (state === 'changed') return 'stayed';
  if (state === 'gone') return 'handled';
  if (plan.policy === 'delete') {
    await unlink(src);
    return 'handled';
  }
  const target = under(doneRoot, entry.relpath);
  if (target === undefined) return 'stayed';
  await mkdir(path.dirname(target), { recursive: true });
  await rename(src, await freeName(target));
  return 'handled';
}

/**
 * Moves or deletes the files of `plan.entries` under the card's folder, one at a time, then removes
 * the folders that were emptied (and the card's own, when the plan allows it). A file that could not
 * be handled stays and is counted; the step goes on with the others. Never rejects.
 */
export async function runAfterImport(plan: AfterImportPlan): Promise<AfterImportOutcome> {
  const folder = plan.card === '' ? plan.dropDir : path.join(plan.dropDir, plan.card);
  const doneRoot = plan.card === '' ? path.join(plan.dropDir, plan.doneDir) : path.join(plan.dropDir, plan.doneDir, plan.card);
  const touched = new Set<string>();
  const done: string[] = [];
  let handled = 0;
  let stayed = 0;
  let error: string | undefined;
  if (!isDoneDirName(plan.doneDir)) {
    return { handled: 0, stayed: plan.entries.length, error: DONE_DIR_MESSAGE, done: [], cardRemoved: false, summary: `After import: the done folder name "${plan.doneDir}" is not usable; ${plan.entries.length} files stay` };
  }
  for (const entry of plan.entries) {
    try {
      // One file at a time, on purpose: the done folder's `_n` names follow file order.
      const result = await handleOne(plan, folder, doneRoot, entry); // NOSONAR S9382 sequential, the suffixes follow file order
      if (result === 'handled') {
        handled += 1;
        done.push(entry.relpath);
        const abs = under(folder, entry.relpath);
        if (abs !== undefined) touched.add(abs);
      } else {
        stayed += 1;
      }
    } catch (e) {
      stayed += 1;
      error ??= `${entry.relpath}: ${messageOf(e)}`;
    }
  }
  const cardRemoved = handled > 0 ? await pruneFolders(folder, touched, plan.removeCardFolder) : false;
  return { handled, stayed, error, done, cardRemoved, summary: summaryOf(plan, handled, stayed, error, cardRemoved) };
}

const filesText = (n: number): string => (n === 1 ? '1 file' : `${n} files`);

/** The one job-log line for the step. */
function summaryOf(plan: AfterImportPlan, handled: number, stayed: number, error: string | undefined, cardRemoved: boolean): string {
  const verb = plan.policy === 'move' ? `moved to ${plan.doneDir}${plan.card === '' ? '' : `/${plan.card}`}` : 'deleted';
  const base = `After import: ${filesText(handled)} ${verb}${cardRemoved ? ', the emptied folder removed' : ''}`;
  if (stayed === 0) return base;
  const why = error === undefined ? 'changed since the job read them' : `first error ${error}`;
  return `${base}; ${filesText(stayed)} stay (${why})`;
}
