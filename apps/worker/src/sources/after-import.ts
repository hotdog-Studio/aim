import { lstat, mkdir, readdir, realpath, rmdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { AFTER_IMPORT } from '@aim/core/drop';
import type { AfterImport } from '@aim/core/drop';
import { extOf } from '@aim/core/media';
import type { DeviceInfo, Source } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';
import { withSuffix } from '../exporters/folder.ts';
import { RENAME_RETRY_CODES, RENAME_RETRY_WAITS_MS, renameRetry, waitFor } from '../fsutil.ts';
import { RULES_BY_EXT, stemKey } from '../scan-pairing.ts';
import type { SourceEntry } from './entries.ts';
import { canWrite } from './write-test.ts';
import type { WriteCheck } from './write-test.ts';

/** The done folder's name when an instance sets none: hidden, so it is never a card. */
export const DEFAULT_DONE_DIR = '.aim-done';

/** What the Settings form says when a drop folder is read-only and "after import" is not `keep` (R665 uses it for a card's rule too). */
export const READ_ONLY_MESSAGE = 'The drop folder is read-only; mount it read-write, or keep "after import" at keep';

/** The most `_n` names tried for a file in the done folder before it is given up as taken. */
const DONE_SUFFIXES = 999;
/** The marker a sync script puts in a finished card folder (`sources/drop.ts` `DROP_READY_MARKER`). */
const DROP_MARKER = '.aim-ready';

/** What a job's row says of one file, as `job_files` holds it: enough to decide it landed and to check it is still the file the job read. */
export interface AfterImportRow {
  relpath: string | null;
  size: number | null;
  mtime: number | null;
  status: string | null;
  reason: string | null;
  /**
   * Whether the worker proved that this file's OWN bytes are at every enabled destination of the card that keeps bytes and takes its
   * kind (D1, R744; `importer/landing.ts`): for a clip or a file, a `done` result for the original at each such instance; for a
   * duplicate or a renamed copy matched by content, the same of a file with its bytes; for a sidecar, a record that each such
   * instance placed it. Undefined is not proven: the file stays.
   */
  landed?: boolean;
  /**
   * For a sidecar (D48, R869): whether it is owed, i.e. some enabled destination that keeps the clip and can place the sidecar exists. An owed
   * sidecar that is not `landed` keeps its clips in the folder with it; a sidecar nobody can place stays alone and holds nothing back.
   */
  owed?: boolean;
}

/**
 * A file the step handles: its relpath under the card, and the size and mtime the job saw (null: not checked). `sidecar` marks a sidecar of a
 * clip the step also takes: it is handled only after its clip went (R890).
 */
export interface AfterImportEntry {
  relpath: string;
  size: number | null;
  mtime: number | null;
  sidecar?: true;
}

/** What the step did for a card. */
export interface AfterImportOutcome {
  /** Files moved or deleted, and files already gone when the step came to them (an exporter linked them into place and removed them, or someone removed them). */
  handled: number;
  /** Files that stayed because they could not be moved or deleted, or are no longer the file the job read. */
  stayed: number;
  /** The first error text, when a file stayed for an error. */
  error?: string;
  /** Files the step left because their own bytes are not proven at every destination that keeps them (D1): counted in the summary, not in `stayed`. */
  kept: number;
  /** The relpaths handled, in order. */
  done: string[];
  /**
   * Files of a group that stayed in the folder (clips and sidecars) although another member of it moved or was deleted: the first member that could not go
   * stopped the group, and everything not yet moved stayed with it. A split group, named in the summary (R890, N-9).
   */
  split: string[];
  /** Whether the card's folder was removed (it held only the marker and known junk afterwards). */
  cardRemoved: boolean;
  /**
   * What the step took out of the card folder, as the folder fingerprint counts it: the files it moved or
   * deleted or found already gone (each at the size the job read), the folders it removed and the junk files
   * removed with them (count, and the bytes of the files).
   */
  taken: { count: number; bytes: number };
  /** How many of `handled` were already gone, so nothing was moved or deleted for them. */
  gone: number;
  /**
   * What the step took out of the card folder, files only, counted as the job read them (a file already gone
   * at the size its row says; NaN when a row has no size): for a card whose fingerprint is that of its ready files.
   */
  takenFiles: { count: number; bytes: number };
  /**
   * The card's revision after the step, set only when its fingerprint is exactly the one the job opened it
   * at minus what the step took (R703): nothing arrived during the job or the step. Undefined otherwise, and
   * once the card folder is gone: the job's own revision then stands.
   */
  revision?: string;
  /** The line the job log gets. */
  summary: string;
  /**
   * Lines the job log must carry on their own, each a file AIM moved and could not account for (put back, or checked): never folded into `error`,
   * which keeps only the first, and never dropped. Absent when there is none.
   */
  warnings?: string[];
}

/**
 * What the device manager asks of a drop source after its job: the policy a card gets (its own rule
 * over the instance's setting) and the step itself. A source without them is never asked.
 */
export interface AfterImportHook {
  /**
   * The effective policy for a card: its rule's `after_import` when it has one, else the instance's
   * setting (`keep` by default). Task 138's link fast path reads it too.
   */
  afterImportFor(rules: { after_import?: AfterImport } | null | undefined): AfterImport;
  /**
   * Moves or deletes the files the job `rows` say landed; never rejects. `jobRevision` is the revision the
   * job's files stand for (undefined: nothing may be stored, R312); the outcome's `revision` is set only
   * when the folder now holds exactly that revision minus what the step took.
   */
  afterImport(info: DeviceInfo, rows: readonly AfterImportRow[], policy: Exclude<AfterImport, 'keep'>, jobRevision?: string): Promise<AfterImportOutcome>;
  /**
   * The files in the card's folder that pair with the clips `clips` (relpaths) as sidecars by the pairing table, with the size and mtime they
   * have now: the step's group of a clip is what is in the folder, not only what the job's rows list (R883), so a Retry's step, whose job lists no
   * sidecar, still judges a clip and its sidecars together. Never rejects.
   */
  groupSidecars?(info: DeviceInfo, clips: readonly string[]): Promise<AfterImportEntry[]>;
  /** The path in the drop folder of the card's file `relpath`: where the step reads an owed sidecar it copies to a destination (D52, R889). */
  fileOf?(info: DeviceInfo, relpath: string): string;
}

/** Whether `source` runs the after-import step. */
export function hasAfterImport(source: Source): source is Source & AfterImportHook {
  const hook = source as Partial<AfterImportHook>;
  return typeof hook.afterImport === 'function' && typeof hook.afterImportFor === 'function';
}

/**
 * The source of `entry` when it is the built-in drop folder and carries the step: the ONE place the worker decides that a card has an
 * after-import step at all (D63: AIM never writes to a card, and the drop folder is the one exception). The entry is the authority, not
 * the source object: `flow: 'drop'` is kept only for the worker's own types (`sources/instances.ts` removes a drop-in's), so a drop-in
 * source that copies the hook's method names, an upload, a block device and a card reader are none of them asked, whatever a stored rule says.
 */
export function dropSourceOf(entry: Pick<SourceEntry, 'flow' | 'source'> | undefined): (Source & AfterImportHook) | undefined {
  return entry?.flow === 'drop' && hasAfterImport(entry.source) ? entry.source : undefined;
}

/**
 * The after-import step a card's stored rule asks for and its source will not run: `move` or `delete` on a card whose source is not the
 * drop folder (a rule written by hand, kept from an older document, or sent to the API). The step is refused and the files stay; the
 * importer says so once in the job's log. Never an error, and the stored document is left as it is.
 */
export function ignoredAfterImport(entry: Pick<SourceEntry, 'flow' | 'source'> | undefined, rules: { after_import?: AfterImport } | null | undefined): Exclude<AfterImport, 'keep'> | undefined {
  const policy = rules?.after_import;
  if (policy === undefined || policy === 'keep' || dropSourceOf(entry) !== undefined) return undefined;
  return policy;
}

/** Whether `source` can list a clip's sidecars in its folder (`AfterImportHook.groupSidecars`). */
export function listsGroups(source: Source): source is Source & Required<Pick<AfterImportHook, 'groupSidecars'>> {
  return typeof (source as Partial<AfterImportHook>).groupSidecars === 'function';
}

/** Whether `source` can say where a card's file is in its folder (`AfterImportHook.fileOf`). */
export function locatesFiles(source: Source): source is Source & Required<Pick<AfterImportHook, 'fileOf'>> {
  return typeof (source as Partial<AfterImportHook>).fileOf === 'function';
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

const LANDED_SKIPS: ReadonlySet<string> = new Set(['already_imported', 'duplicate']);

/** A file the job reached: imported, or skipped because it was imported before or is a duplicate of a file that was. Its bytes are another question (`selectRows`). */
export function reached(row: Pick<AfterImportRow, 'status' | 'reason'>): boolean {
  return row.status === 'imported' || (row.status === 'skipped' && row.reason !== null && LANDED_SKIPS.has(row.reason));
}

/** The stem keys of the clips a sidecar can pair with (the pairing table says which clip it belongs to). */
export function parentKeysOf(relpath: string): string[] {
  const lower = relpath.toLowerCase();
  return (RULES_BY_EXT.get(extOf(lower)) ?? []).flatMap((rule) => rule.parents(lower));
}

/** A sidecar row whose parent clip's stem key is one of `parents`. */
function followsParent(relpath: string, parents: ReadonlySet<string>): boolean {
  return parentKeysOf(relpath).some((key) => parents.has(key));
}

type NamedRow = AfterImportRow & { relpath: string };

/**
 * The rows the step takes under `policy`. `proven` false is the rule as it stood before D1 (every file the job reached): `keptRows` counts the
 * difference. A file is taken only when the worker proved its own bytes landed (`AfterImportRow.landed`). A sidecar that is OWED
 * (`owed`: some destination was to receive it) and is not proven keeps the clips it pairs with in the folder with it, whatever those clips'
 * status (imported, imported before, a duplicate: D48, D52, R889), so a clip never goes while one of its sidecars stays. A sidecar
 * nobody can place (`owed` false) holds nothing back: under `move` it moves with a clip that goes, since nothing is
 * lost and nothing is left alone (D51); under `delete` it stays, because AIM never deletes bytes it did not copy (D47, R744).
 */
function selectRows(rows: readonly AfterImportRow[], proven: boolean, policy: Exclude<AfterImport, 'keep'>): NamedRow[] {
  const named = rows.filter((row): row is NamedRow => row.relpath !== null && row.relpath !== '');
  const isSidecar = (row: AfterImportRow): boolean => row.status === 'ignored' && row.reason === 'sidecar';
  const heldBack = new Set(proven ? named.filter((row) => isSidecar(row) && row.owed === true && row.landed !== true).flatMap((row) => parentKeysOf(row.relpath)) : []);
  const taken0 = (row: AfterImportRow): boolean => reached(row) && (!proven || (row.landed === true && !heldBack.has(stemKey(row.relpath ?? ''))));
  // A sidecar and every clip it pairs with are one group: when any clip of the stems it pairs with stays, they all stay, so the JPG goes with a CR2
  // that failed only if neither has a sidecar, and a sidecar is never left beside the one clip that stayed while the others went (Note 3).
  const stays = new Set(named.filter((row) => row.status !== 'ignored' && !taken0(row)).map((row) => stemKey(row.relpath)));
  const clipStems = new Set(named.filter((row) => row.status !== 'ignored').map((row) => stemKey(row.relpath)));
  const links = named.filter((row) => isSidecar(row)).map((row) => parentKeysOf(row.relpath).filter((key) => clipStems.has(key)));
  for (let grew = true; grew; ) {
    grew = false;
    for (const stems of links) {
      if (!stems.some((key) => stays.has(key))) continue;
      for (const key of stems) {
        if (stays.has(key)) continue;
        stays.add(key);
        grew = true;
      }
    }
  }
  const linked = new Set(links.flat());
  const taken = (row: AfterImportRow): boolean => taken0(row) && !(linked.has(stemKey(row.relpath ?? '')) && stays.has(stemKey(row.relpath ?? '')));
  const landedRows = named.filter((row) => taken(row));
  const takenClips = new Set(landedRows.map((row) => stemKey(row.relpath)));
  const staying = stays;
  const movesAlong = (row: AfterImportRow): boolean => proven && policy === 'move' && row.owed === false;
  const sidecars = named.filter(
    (row) => isSidecar(row) && (!proven || row.landed === true || movesAlong(row)) && followsParent(row.relpath, takenClips) && !followsParent(row.relpath, staying),
  );
  return [...landedRows, ...sidecars];
}

/**
 * The files to move or delete from a job's rows (R664, D1, D48, D51, D52): a file the job reached whose own bytes the worker proved at every enabled
 * destination of the card that keeps bytes and takes its kind, and the sidecars of the clips it takes (imported, imported before, a duplicate)
 * that were themselves placed at each of them (an `ignored` row with reason `sidecar` whose clip is taken; the step adds the rows of the sidecars it
 * finds in the folder, `AfterImportHook.groupSidecars`, R883, and copies an owed one a clip imported before never had, D52). A
 * sidecar also stays while any clip of the job it pairs with stays: a non-ignored row the step does not take (failed, partial,
 * pending, merged, at the destination, untaken, held back by an owed sidecar that is not proven, or not proven). Failed, ignored (extension,
 * hidden), merged and never-listed files are left. Under `move` a sidecar no destination copies goes with its clip (D51). `policy` defaults
 * to `delete`, the one that moves nothing but what was copied. A sidecar entry carries `sidecar: true`.
 */
export function entriesToHandle(rows: readonly AfterImportRow[], policy: Exclude<AfterImport, 'keep'> = 'delete'): AfterImportEntry[] {
  return selectRows(rows, true, policy).map(({ relpath, size, mtime, status, reason }) => ({ relpath, size, mtime, ...(status === 'ignored' && reason === 'sidecar' ? { sidecar: true as const } : {}) }));
}

/** How many files the step leaves only for want of proof that their own bytes landed at every destination that keeps them (D1): the rule before D1 would have taken them. */
export function keptRows(rows: readonly AfterImportRow[], policy: Exclude<AfterImport, 'keep'> = 'delete'): number {
  const now = new Set(selectRows(rows, true, policy).map((row) => row.relpath));
  return selectRows(rows, false, policy).filter((row) => !now.has(row.relpath)).length;
}

/**
 * The sidecars of `clips` found in `folder`: a plain file (not a link) with a paired extension, outside hidden folders, whose stem key
 * the pairing table ties to one of the clips' stems, with its size and rounded mtime now (the key the exporters recorded it under). A folder
 * that cannot be read gives none. `recursive` false lists the folder's top level only (the root card).
 */
export async function sidecarsOfClips(folder: string, recursive: boolean, clips: readonly string[]): Promise<AfterImportEntry[]> {
  const stems = new Set(clips.map((relpath) => stemKey(relpath)));
  if (stems.size === 0) return [];
  let entries;
  try {
    entries = await readdir(folder, { recursive, withFileTypes: true });
  } catch {
    return [];
  }
  const found: AfterImportEntry[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const relpath = path.relative(folder, path.join(entry.parentPath, entry.name)).split(path.sep).join('/');
    if (relpath.split('/').some((s) => s.startsWith('.')) || !parentKeysOf(relpath).some((key) => stems.has(key))) continue;
    try {
      const st = await lstat(path.join(folder, ...relpath.split('/'))); // NOSONAR S9382 one stat per paired file
      if (st.isFile()) found.push({ relpath, size: st.size, mtime: Math.round(st.mtimeMs) });
    } catch {
      // gone meanwhile: not a member of the group
    }
  }
  return found.toSorted((x, y) => (x.relpath < y.relpath ? -1 : 1));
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
async function unchanged(abs: string, entry: AfterImportEntry): Promise<{ state: 'same' | 'gone' | 'changed'; bytes: number }> {
  let st;
  try {
    st = await lstat(abs);
  } catch (e) {
    if (isMissing(e)) return { state: 'gone', bytes: 0 };
    throw e;
  }
  if (!st.isFile()) return { state: 'changed', bytes: 0 };
  if (entry.size !== null && st.size !== entry.size) return { state: 'changed', bytes: 0 };
  if (entry.mtime !== null && Math.round(st.mtimeMs) !== entry.mtime) return { state: 'changed', bytes: 0 };
  return { state: 'same', bytes: st.size };
}

/** `target` with the suffix `n` (`_n` before the extension); `n` 0 is the name itself. */
const suffixed = (target: string, n: number): string => (n === 0 ? target : withSuffix(target, n));

/**
 * The first suffix `n` (0 is none) at which every one of `targets` is free in the done folder: itself, else `_1`, `_2`, … before the extension
 * (R666). A group of files takes ONE suffix for all its members, so a clip and its sidecars stay paired there (R894).
 */
async function freeSuffix(targets: readonly string[]): Promise<number> {
  for (let n = 0; n <= DONE_SUFFIXES; n += 1) {
    if (await allFree(targets.map((t) => suffixed(t, n)))) return n; // NOSONAR S9382 an intentional sequential probe: the first suffix with every name free wins
  }
  throw new Error(`${path.basename(targets[0] ?? '')} and its _1 to _${DONE_SUFFIXES} names are all taken in the done folder`);
}

/** Whether none of `candidates` exists. */
async function allFree(candidates: readonly string[]): Promise<boolean> {
  for (const candidate of candidates) {
    try {
      await lstat(candidate); // NOSONAR S9382 an intentional sequential probe
      return false;
    } catch (e) {
      if (!isMissing(e)) throw e;
    }
  }
  return true;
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
  /** Files left for want of proof that they landed at every destination (`keptRows`); only the summary line says it. */
  kept?: number;
  /** Whether the card's folder itself may go once it holds nothing but hidden files (not the root card, not a continuous card). */
  removeCardFolder: boolean;
  /** The wait before a retry of a look at a folder; default a timer (the tests pass none). */
  wait?(ms: number): Promise<void>;
}

/** Every folder from `abs`'s parent up to `folder`, `folder` included. */
function chainTo(folder: string, abs: string): string[] {
  const chain: string[] = [];
  for (let dir = path.dirname(abs); dir.length > folder.length; dir = path.dirname(dir)) chain.push(dir);
  chain.push(folder);
  return chain;
}

/** What AIM removes with an emptied folder besides its own marker: the junk a desktop or a file manager leaves, never a sync tool's or an FTP server's in-flight file (R700). */
export function isJunkName(name: string): boolean {
  const lower = name.toLowerCase();
  return name === DROP_MARKER || name === '.DS_Store' || name.startsWith('._') || lower === 'thumbs.db' || lower === 'desktop.ini';
}

/** What removing a folder took out of the card, as the folder fingerprint counts: entries and file bytes. */
interface Taken { count: number; bytes: number }

/**
 * Removes `dir` when it holds nothing but the AIM marker and known junk (R656, R700), those with it. Any
 * other entry, hidden or not, keeps the folder and is never touched. Answers what it took out, undefined when
 * the folder stayed.
 */
async function removeIfEmpty(dir: string): Promise<Taken | undefined> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  if (!entries.every((e) => e.isFile() && isJunkName(e.name))) return undefined;
  const sizes = await Promise.all(
    entries.map(async (e) => {
      const file = path.join(dir, e.name);
      const { size } = await lstat(file);
      await unlink(file);
      return size;
    }),
  );
  await rmdir(dir);
  return { count: entries.length + 1, bytes: sizes.reduce((sum, n) => sum + n, 0) };
}

/**
 * The folders the step emptied, deepest first; a folder that still holds something keeps its parents.
 * Answers whether the card's own folder was removed, and what was taken out of it besides the files.
 */
async function pruneFolders(folder: string, touched: ReadonlySet<string>, removeCardFolder: boolean): Promise<{ cardRemoved: boolean; taken: Taken }> {
  const dirs = [...new Set([...touched].flatMap((abs) => chainTo(folder, abs)))].filter((d) => removeCardFolder || d !== folder);
  dirs.sort((a, b) => b.length - a.length);
  const blocked = new Set<string>();
  const taken = { count: 0, bytes: 0 };
  let cardRemoved = false;
  for (const dir of dirs) {
    if (blocked.has(dir)) continue;
    // Sequential, deepest first: a parent is judged only after its children are gone.
    const removed = await removeIfEmpty(dir).catch(() => undefined); // NOSONAR S9382 deepest first, each folder judged after its children
    if (removed === undefined) {
      blocked.add(path.dirname(dir));
      continue;
    }
    cardRemoved ||= dir === folder;
    // The card folder is the walk's root: it is not one of the entries the fingerprint counts.
    taken.count += dir === folder ? removed.count - 1 : removed.count;
    taken.bytes += removed.bytes;
  }
  return { cardRemoved, taken };
}

/** Whether `inner` is `outer` or lies under it, both already real paths. */
function within(outer: string, inner: string): boolean {
  const back = path.relative(outer, inner);
  return back === '' || !(back === '..' || back.startsWith(`..${path.sep}`) || path.isAbsolute(back));
}

/** The real path of `p`, undefined while it does not exist. */
async function realOrUndefined(p: string): Promise<string | undefined> {
  try {
    return await realpath(p);
  } catch (e) {
    if (isMissing(e)) return undefined;
    throw e;
  }
}

/**
 * Why the step must not run: the card folder or the done folder (itself or the card's folder in it) is,
 * through a symbolic link, somewhere outside the drop folder. Undefined when all is contained.
 */
async function containmentProblem(plan: AfterImportPlan, folder: string, doneRoot: string): Promise<string | undefined> {
  const real = await realpath(plan.dropDir);
  for (const p of [folder, path.join(plan.dropDir, plan.doneDir), doneRoot]) {
    const resolved = await realOrUndefined(p); // NOSONAR S9382 three paths, checked in turn
    if (resolved !== undefined && !within(real, resolved)) return `${p} leads outside the drop folder`;
  }
  return undefined;
}

/** One file: moved to the done folder under the suffix its group got, deleted, or left. Rejects with the file system's error; the caller counts it as staying. */
async function handleOne(plan: AfterImportPlan, where: Where, entry: AfterImportEntry, suffix: number): Promise<{ result: 'handled' | 'stayed'; bytes: number; counted: boolean }> {
  const stays = { result: 'stayed', bytes: 0, counted: false } as const;
  const src = under(where.folder, entry.relpath);
  if (src === undefined || !(await contained(where, path.dirname(src), where.realFolder))) return stays;
  const { state, bytes } = await unchanged(src, entry);
  if (state === 'changed') return stays;
  if (state === 'gone') return { result: 'handled', bytes: 0, counted: false };
  if (plan.policy === 'delete') {
    await unlink(src);
    return { result: 'handled', bytes, counted: true };
  }
  const target = under(where.doneRoot, entry.relpath);
  if (target === undefined) return stays;
  await mkdir(path.dirname(target), { recursive: true });
  // A done folder of the card that is a link out of the drop folder is not written through.
  if (!(await contained(where, path.dirname(target), where.realDrop))) return stays;
  const landing = suffixed(target, suffix);
  await renameRetry(src, landing);
  // A sync tool or another program may have swapped the folder for a link since the proof: where the file landed is looked at too.
  const landed = await landingOf(plan, where, landing);
  if (landed.kind === 'inside') return { result: 'handled', bytes, counted: true };
  if (landed.kind === 'unknown') {
    // The file has moved, into a folder proven inside the drop folder a moment ago: it is counted as moved (the record matches the disk) and the
    // check that could not be made is said. It is not moved back on a guess.
    where.warnings.push(`${entry.relpath}: AIM moved this file to ${landing}, into a folder that was proven inside the drop folder earlier in this step; the check afterwards that it landed there could not be made (${landed.why})`);
    return { result: 'handled', bytes, counted: true };
  }
  // The folder was found swapped: every answer kept for it, or for a folder above or below it, is stale, and the next group's proof asks again.
  forgetFolders(where, path.dirname(landing));
  throw new Error(await putBack(where, entry, src, landing, landed));
}

/** What a look at the folder a file landed in found: inside the drop folder, outside it (its real path), not there, or not to be looked at (why). */
type Landing = { kind: 'inside' } | { kind: 'outside'; real: string } | { kind: 'missing' } | { kind: 'unknown'; why: string };

/** The folder that holds `file` now, by its real path: a transient refusal (a scanner, a sync tool) is retried as a rename's is, and an answer that stays unknown says why. */
async function landingOf(plan: AfterImportPlan, where: Where, file: string): Promise<Landing> {
  const wait = plan.wait ?? waitFor;
  for (let retry = 0; ; retry += 1) {
    try {
      const real = await realpath(path.dirname(file));
      return within(where.realDrop, real) ? { kind: 'inside' } : { kind: 'outside', real };
    } catch (e) {
      if (isMissing(e)) return { kind: 'missing' };
      const pause = RENAME_RETRY_WAITS_MS[retry];
      const code = (e as NodeJS.ErrnoException).code;
      if (pause === undefined || code === undefined || !RENAME_RETRY_CODES.has(code)) return { kind: 'unknown', why: messageOf(e) };
      await wait(pause); // NOSONAR S9382: the wait before the next look
    }
  }
}

/** Whether a look at `dir` says it is not there. */
async function folderIsGone(dir: string): Promise<boolean> {
  try {
    await lstat(dir);
    return false;
  } catch (e) {
    return isMissing(e);
  }
}

/**
 * A file that landed where it should not (outside the drop folder, or in a folder that is not there to be looked at): puts it back where it was. A
 * file that cannot be put back is reported on a line of its own (`warnings`) that says only what was seen; the returned text is the step's error for
 * the file. Never rejects.
 */
async function putBack(where: Where, entry: AfterImportEntry, src: string, landing: string, landed: Exclude<Landing, { kind: 'inside' | 'unknown' }>): Promise<string> {
  const cause = landed.kind === 'outside' ? 'leads outside the drop folder' : 'was not there when looked at after the move';
  let failure: unknown;
  try {
    await renameRetry(landing, src);
    return `its done folder ${cause} (it changed while the file was moved; the file is back where it was)`;
  } catch (e) {
    failure = e;
  }
  const origin = (failure as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' && (await folderIsGone(path.dirname(src))) ? ' (the folder it came from is not there any more)' : '';
  const placed =
    landed.kind === 'outside'
      ? `AIM moved this file to ${landing}, which is in ${landed.real}, outside the drop folder`
      : `AIM moved this file to ${landing}, but that folder was not there when looked at afterwards, so AIM does not know where the file is now`;
  where.warnings.push(`${entry.relpath}: ${placed}, and could not put it back: ${messageOf(failure)}${origin}`);
  return `its done folder ${cause} (it changed while the file was moved; the file could not be put back: it is named on a line of its own above)`;
}

/** The folders a step works in, and their real paths. */
interface Where { folder: string; doneRoot: string; realDrop: string; realFolder: string; checked: Map<string, boolean>; writes: Map<string, WriteCheck>; warnings: string[] }

/**
 * Whether the real path of folder `dir` lies under `realRoot`: a folder that is, or sits under, a link out is not worked in. The answer for a folder
 * that exists is kept per folder; a folder that does not exist yet has no real path to prove, so its answer (true: nothing is there to lead out) is never
 * kept and the question is asked again once it has been made. A file is moved only into a folder proven inside the drop folder after it existed.
 */
async function contained(where: Where, dir: string, realRoot: string): Promise<boolean> {
  const key = `${realRoot}|${dir}`;
  const known = where.checked.get(key);
  if (known !== undefined) return known;
  const resolved = await realOrUndefined(dir);
  if (resolved === undefined) return true;
  const ok = within(realRoot, resolved);
  where.checked.set(key, ok);
  return ok;
}

/** Forgets what the step kept about `dir`, a folder found changed, and about the folders above and below it (their containment and write answers). */
function forgetFolders(where: Where, dir: string): void {
  const related = (other: string): boolean => within(dir, other) || within(other, dir);
  for (const key of [...where.checked.keys()]) {
    const root = [where.realDrop, where.realFolder].find((r) => key.startsWith(`${r}|`));
    if (root !== undefined && related(key.slice(root.length + 1))) where.checked.delete(key);
  }
  for (const folder of [...where.writes.keys()]) if (related(folder)) where.writes.delete(folder);
}

/** What the step has done so far for a card: the counts, and what it took out of the card folder as the fingerprint counts it. */
interface Tally {
  handled: number;
  stayed: number;
  gone: number;
  error?: string;
  readonly done: string[];
  readonly split: string[];
  readonly touched: Set<string>;
  readonly taken: Taken;
  readonly takenFiles: Taken;
}

/** One file handled: counted, its folder noted for pruning, and what it took out of the fingerprint added (a file already gone at the size the job read). */
function countHandled(tally: Tally, folder: string, entry: AfterImportEntry, handled: { bytes: number; counted: boolean }): void {
  tally.handled += 1;
  tally.done.push(entry.relpath);
  const abs = under(folder, entry.relpath);
  if (abs !== undefined) tally.touched.add(abs);
  // A file already gone left the folder before the step (an exporter linked it away): it counts as taken, at the size the job read.
  const size = handled.counted ? handled.bytes : (entry.size ?? Number.NaN);
  if (!handled.counted) tally.gone += 1;
  for (const sum of [tally.taken, tally.takenFiles]) {
    sum.count += 1;
    sum.bytes += size;
  }
}

/** A clip's group: the clip entries of one stem, and the sidecar entries that pair with them. */
interface Group { readonly clips: AfterImportEntry[]; readonly sidecars: AfterImportEntry[] }

/** The plan's entries as groups, in the order their first clip appears; a sidecar with no clip among the entries is a group of its own. */
function groupsOf(entries: readonly AfterImportEntry[]): Group[] {
  const byStem = new Map<string, Group>();
  const groups: Group[] = [];
  const open = (key: string): Group => {
    const group: Group = { clips: [], sidecars: [] };
    byStem.set(key, group);
    groups.push(group);
    return group;
  };
  for (const entry of entries.filter((e) => e.sidecar !== true)) (byStem.get(stemKey(entry.relpath)) ?? open(stemKey(entry.relpath))).clips.push(entry);
  for (const entry of entries.filter((e) => e.sidecar === true)) {
    const owners = [...new Set(parentKeysOf(entry.relpath).map((key) => byStem.get(key)).filter((g) => g !== undefined))];
    // A sidecar that pairs with clips of several stems joins their groups into one (Note 3).
    const [owner, ...rest] = owners;
    const target = owner ?? open(`sidecar:${entry.relpath}`);
    for (const other of rest) {
      target.clips.push(...other.clips.splice(0));
      target.sidecars.push(...other.sidecars.splice(0));
      for (const [key, group] of byStem) if (group === other) byStem.set(key, target);
    }
    target.sidecars.push(entry);
  }
  return groups.filter((g) => g.clips.length > 0 || g.sidecars.length > 0);
}

/**
 * One entry handled: counted when it went, counted as staying when it did not or its file system call failed (the first error is kept). Says which:
 * AIM moved or deleted it, it was already gone (nothing physically happened, so a stay behind it is no split), or it stayed.
 */
async function attempt(plan: AfterImportPlan, where: Where, tally: Tally, entry: AfterImportEntry, suffix: number): Promise<'moved' | 'gone' | 'stayed'> {
  try {
    // One file at a time, on purpose: the group's members are moved in order, clip first.
    const { result, bytes, counted } = await handleOne(plan, where, entry, suffix); // NOSONAR S9382 sequential, the clip goes before its sidecars
    if (result === 'handled') {
      countHandled(tally, where.folder, entry, { bytes, counted });
      return counted ? 'moved' : 'gone';
    }
    tally.stayed += 1;
  } catch (e) {
    tally.stayed += 1;
    tally.error ??= `${entry.relpath}: ${messageOf(e)}`;
  }
  return 'stayed';
}

/**
 * Why the done folder `dir` cannot be made and written, or undefined when it can: the nearest folder at or above it that exists must be a folder
 * (a file in the way, or in a segment above, is the same on every platform: Linux answers ENOTDIR for a path through a file, Windows may answer "not
 * there") that can be written to. A done folder that is not made yet takes its parent's rights.
 */
async function doneFolderProblem(where: Where, dir: string): Promise<string | undefined> {
  for (let at = dir; ; at = path.dirname(at)) {
    const looked = await lookAtFolder(at, dir); // NOSONAR S9382 up one folder at a time, until one exists
    if (looked === 'missing' && path.dirname(at) !== at) continue;
    if (looked !== 'folder') return looked === 'missing' ? `cannot be looked at: ${at} is not there` : looked;
    // Never write in a folder before its real path is proven inside the drop folder: a link or junction below the done folder may lead anywhere, a card included.
    if (!(await contained(where, at, where.realDrop))) return 'leads outside the drop folder'; // NOSONAR S9382 the folder that exists
    const check = await writeProof(where, at); // NOSONAR S9382 the folder that exists
    return check.ok ? undefined : `is not writable: ${check.reason}`;
  }
}

/** What `at`, a folder at or above the done folder `dir`, is: `folder`, `missing` (not there), or the words of why the done folder cannot be used. */
async function lookAtFolder(at: string, dir: string): Promise<string> {
  try {
    return (await stat(at)).isDirectory() ? 'folder' : `is not a folder: ${at} is a file`;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOTDIR') return `is not a folder: a part of ${dir} is a file`;
    return code === 'ENOENT' ? 'missing' : `cannot be looked at: ${messageOf(e)}`;
  }
}

/** Whether `folder` can be written to, proven by writing a file as the drop folder is (D116); one proof per folder in a run, so a large move does not make a file per member. */
async function writeProof(where: Where, folder: string): Promise<WriteCheck> {
  const known = where.writes.get(folder);
  if (known !== undefined) return known;
  const check = await canWrite(folder);
  where.writes.set(folder, check);
  return check;
}

/** Why a member of a group cannot be moved or deleted as the plan says, or undefined when it can; `''` is a change, which needs no words. */
async function memberProblem(plan: AfterImportPlan, where: Where, entry: AfterImportEntry): Promise<string | undefined> {
  const src = under(where.folder, entry.relpath);
  if (src === undefined) return `${entry.relpath}: not a plain path in the card`;
  if (!(await contained(where, path.dirname(src), where.realFolder))) return `${entry.relpath}: its folder leads outside the card folder`;
  if ((await unchanged(src, entry)).state === 'changed') return '';
  if (plan.policy !== 'move') return undefined;
  const target = under(where.doneRoot, entry.relpath);
  if (target === undefined) return `${entry.relpath}: not a plain path in the done folder`;
  // A file in the way is said first, in the same words on every platform: realpath of a path through a file is ENOTDIR on Linux and "not there" on Windows.
  const problem = await doneFolderProblem(where, path.dirname(target));
  if (problem !== undefined) return `${entry.relpath}: its done folder ${problem}`;
  return (await contained(where, path.dirname(target), where.realDrop)) ? undefined : `${entry.relpath}: its done folder leads outside the drop folder`;
}

/**
 * Why a group must stay whole, judged before its first member moves (R926, N-8): any member that changed since the job read it, that cannot be
 * looked at (an error other than "not there"), whose folder is a link out of the card folder, or whose done folder is a link out of the drop folder or
 * cannot be written. A member that is already gone is not a problem: it counts as handled. `''` is a change; undefined is none.
 */
async function groupProblem(plan: AfterImportPlan, where: Where, members: readonly AfterImportEntry[]): Promise<string | undefined> {
  for (const entry of members) {
    try {
      const problem = await memberProblem(plan, where, entry); // NOSONAR S9382 a few lstat calls per member, one member at a time
      if (problem !== undefined) return problem;
    } catch (e) {
      return `${entry.relpath}: ${messageOf(e)}`;
    }
  }
  return undefined;
}

/** The suffix a group's move gets in the done folder (R894); undefined when none is free or the folder cannot be read, and the group stays. */
async function suffixOf(plan: AfterImportPlan, where: Where, tally: Tally, members: readonly AfterImportEntry[]): Promise<number | undefined> {
  if (plan.policy !== 'move') return 0;
  try {
    return await freeSuffix(members.flatMap((m) => under(where.doneRoot, m.relpath) ?? []));
  } catch (e) {
    tally.stayed += members.length;
    tally.error ??= `${members[0]?.relpath ?? ''}: ${messageOf(e)}`;
    return undefined;
  }
}

/**
 * Handles the plan's files group by group (R890, R926): a group that cannot be judged whole stays whole (`groupProblem`). Otherwise its clips go first
 * and its sidecars only once every clip went. The first member that stays (a failed folder or rename) stops the group: every member not yet moved stays
 * with it, so no stem-mate moves behind a clip that stayed (N-9). Members that had already moved leave a split: what stayed behind them is kept in
 * `tally.split` for the log. A move gives a group ONE free suffix in the done folder (R894).
 */
async function handleEntries(plan: AfterImportPlan, where: Where, tally: Tally): Promise<void> {
  for (const group of groupsOf(plan.entries)) {
    const members = [...group.clips, ...group.sidecars];
    const problem = await groupProblem(plan, where, members); // NOSONAR S9382 sequential, one group at a time
    if (problem !== undefined) {
      tally.stayed += members.length;
      if (problem !== '') tally.error ??= problem;
      continue;
    }
    const suffix = await suffixOf(plan, where, tally, members); // NOSONAR S9382 sequential, the suffixes follow group order
    if (suffix === undefined) continue;
    await moveGroup(plan, where, tally, members, suffix); // NOSONAR S9382 sequential, one group at a time
  }
}

/**
 * Moves or deletes one group's members in order. The first that stays stops the group (the rest stay with it). What stayed is a split only when AIM
 * itself moved or deleted a member before it: a member that was already gone (nothing physically happened) does not make one.
 */
async function moveGroup(plan: AfterImportPlan, where: Where, tally: Tally, members: readonly AfterImportEntry[], suffix: number): Promise<void> {
  const left: string[] = [];
  let moved = 0;
  for (const member of members) {
    if (left.length > 0) {
      tally.stayed += 1;
      left.push(member.relpath);
      continue;
    }
    const outcome = await attempt(plan, where, tally, member, suffix); // NOSONAR S9382 sequential, see attempt
    if (outcome === 'moved') moved += 1;
    else if (outcome === 'stayed') left.push(member.relpath);
  }
  if (moved > 0) tally.split.push(...left);
}

/** The places the step works in, or why it must not run. */
async function workPlaces(plan: AfterImportPlan, folder: string, doneRoot: string): Promise<Where | { problem: string }> {
  try {
    const problem = await containmentProblem(plan, folder, doneRoot);
    if (problem !== undefined) return { problem };
    return { folder, doneRoot, realDrop: await realpath(plan.dropDir), realFolder: await realpath(folder), checked: new Map(), writes: new Map(), warnings: [] };
  } catch (e) {
    return { problem: messageOf(e) };
  }
}

/**
 * Moves or deletes the files of `plan.entries` under the card's folder, one at a time, then removes
 * the folders that were emptied (and the card's own, when the plan allows it). A file that could not
 * be handled stays and is counted; the step goes on with the others. Never rejects.
 */
export async function runAfterImport(plan: AfterImportPlan): Promise<AfterImportOutcome> {
  const folder = plan.card === '' ? plan.dropDir : path.join(plan.dropDir, plan.card);
  const doneRoot = plan.card === '' ? path.join(plan.dropDir, plan.doneDir) : path.join(plan.dropDir, plan.doneDir, plan.card);
  const tally: Tally = { handled: 0, stayed: 0, gone: 0, done: [], split: [], touched: new Set(), taken: { count: 0, bytes: 0 }, takenFiles: { count: 0, bytes: 0 } };
  const kept = plan.kept ?? 0;
  const refused = (why: string, summary: string): AfterImportOutcome => ({
    handled: 0, stayed: plan.entries.length, error: why, done: [], split: [], cardRemoved: false, taken: tally.taken, takenFiles: tally.takenFiles, gone: 0, kept, summary: withKept(summary, kept),
  });
  // Nothing to take (every file of the job stays): the folders are not even looked at.
  if (plan.entries.length === 0) {
    return { handled: 0, stayed: 0, done: [], split: [], cardRemoved: false, taken: tally.taken, takenFiles: tally.takenFiles, gone: 0, kept, summary: withKept(summaryOf(plan, 0, 0, 0, undefined, false, []), kept) };
  }
  if (!isDoneDirName(plan.doneDir)) {
    return refused(DONE_DIR_MESSAGE, `After import: the done folder name "${plan.doneDir}" is not usable; ${filesText(plan.entries.length)} stay`);
  }
  const where = await workPlaces(plan, folder, doneRoot);
  if ('problem' in where) return refused(where.problem, `After import: ${where.problem}; ${filesText(plan.entries.length)} stay`);
  await handleEntries(plan, where, tally);
  let cardRemoved = false;
  if (tally.handled > 0) {
    const pruned = await pruneFolders(folder, tally.touched, plan.removeCardFolder);
    cardRemoved = pruned.cardRemoved;
    tally.taken.count += pruned.taken.count;
    tally.taken.bytes += pruned.taken.bytes;
  }
  const { handled, stayed, gone, error, done, split, taken, takenFiles } = tally;
  const warnings = where.warnings.length > 0 ? { warnings: where.warnings } : {};
  return { handled, stayed, error, done, split, cardRemoved, taken, takenFiles, gone, kept, summary: withKept(summaryOf(plan, handled - gone, gone, stayed, error, cardRemoved, split), kept), ...warnings };
}

/** The summary with how many files were kept for want of proof (D1): "; 2 kept (not at every destination)". */
function withKept(summary: string, kept: number): string {
  return kept > 0 ? `${summary}; ${kept} kept (not at every destination)` : summary;
}

const filesText = (n: number): string => (n === 1 ? '1 file' : `${n} files`);

/** The one job-log line for the step. */
function summaryOf(plan: AfterImportPlan, moved: number, gone: number, stayed: number, error: string | undefined, cardRemoved: boolean, split: readonly string[]): string {
  const doneAt = plan.card === '' ? plan.doneDir : `${plan.doneDir}/${plan.card}`;
  const verb = plan.policy === 'move' ? `moved to ${doneAt}` : 'deleted';
  const already = gone > 0 ? `, ${filesText(gone)} already gone` : '';
  const base = `After import: ${filesText(moved)} ${verb}${already}${cardRemoved ? ', the emptied folder removed' : ''}`;
  if (stayed === 0) return base;
  const why = error === undefined ? 'changed since the job read them' : `first error ${error}`;
  const splits = split.length > 0 ? `; left behind a moved file of its group: ${split.join(', ')}` : '';
  return `${base}; ${filesText(stayed)} stay (${why})${splits}`;
}
