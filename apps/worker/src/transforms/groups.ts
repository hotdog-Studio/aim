import path from 'node:path';
import { RAW_EXTENSIONS } from '@aim/core/layout';
import type { MediaFile, ResolvedGroup } from '@aim/core/plugins';
import { extOf, stemKey } from './frames.ts';

/**
 * Forms the groups of a grouped transform (Task 109, R538): which of the files an instance applies to belong together. A file
 * is in at most one group, a file in none is simply not transformed, and a group smaller than `min_files` dissolves. Capture
 * time is the wall clock the dates phase read (`taken`, no time zone), at one-second resolution.
 */

/** The largest gap between neighbours of a bracket the camera marks but does not number, when the settings name none and the type has none. */
const BRACKET_GAP_S = 5;
/** What an automatic gap is: this many times the median interval of the candidate run. */
const AUTO_GAP_FACTOR = 1.5;
/**
 * The coarse bound of the automatic gap (R569): shots further apart than this (seconds) are never one candidate run, so the
 * median that sets a run's gap is its own, not the card's. A sequence slower than this needs its gap set by hand.
 */
export const AUTO_SPLIT_S = 60;

/** The capture wall clock as seconds, with no time zone involved; undefined for a file with no capture time. */
export function captureSeconds(file: MediaFile): number | undefined {
  const t = file.taken;
  return t === undefined ? undefined : Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute, t.second) / 1000;
}

const byRelpath = (a: MediaFile, b: MediaFile): number => (a.relpath < b.relpath ? -1 : Number(a.relpath > b.relpath));

/** The files ordered by capture time, then relpath; a file with no capture time goes last, by relpath. A new array. */
export function orderFiles(files: readonly MediaFile[]): MediaFile[] {
  return [...files].sort((a, b) => {
    const [ta, tb] = [captureSeconds(a), captureSeconds(b)];
    if (ta === tb) return byRelpath(a, b);
    if (ta === undefined) return 1;
    if (tb === undefined) return -1;
    return ta - tb;
  });
}

/** The middle of the values (the mean of the middle two for an even count); undefined for none. */
export function medianOf(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * The automatic gap of a run of capture times (R538, R569): 1.5 times the median interval between neighbours. Zero intervals (several
 * shots in one second) are left out of the median; when there are no other intervals the gap is 0 and only shots of one second join.
 */
export function autoGapS(times: ReadonlyArray<number | undefined>): number {
  const known = times.filter((t): t is number => t !== undefined).sort((a, b) => a - b);
  const intervals = known.slice(1).map((t, i) => t - known[i]!).filter((d) => d > 0);
  return AUTO_GAP_FACTOR * (medianOf(intervals) ?? 0);
}

/** Which camera shot the file: the make and model, as the dates phase read them. */
const cameraKey = (file: MediaFile): string => `${file.make ?? ''}\n${file.camera ?? ''}`;

const namesCamera = (file: MediaFile): boolean => (file.make ?? '') !== '' || (file.camera ?? '') !== '';

/**
 * The camera key `same_camera` splits by (R601). A file that names no camera is a camera of its own, with one exception: a
 * picture that shares its folder and stem with a RAW that does name one (a camera JPEG stripped of its Make and Model beside its
 * RAW) takes the RAW's, so the pair stays one shot instead of being cut in two. A file that names a camera keeps it, and a stray
 * file with no RAW of its stem is still split from the cameras around it; `same_camera: false` is the way round that.
 */
function cameraKeyOf(files: readonly MediaFile[]): (file: MediaFile) => string {
  const raws = new Map<string, MediaFile>();
  for (const file of files) {
    const stem = stemKey(file.relpath);
    if (RAW_EXTENSIONS.has(extOf(file.relpath)) && namesCamera(file) && !raws.has(stem)) raws.set(stem, file);
  }
  return (file) => {
    const raw = namesCamera(file) ? undefined : raws.get(stemKey(file.relpath));
    return cameraKey(raw ?? file);
  };
}

/** Cuts `files` (in order) into runs: a file starts a new run unless `joins` says it continues the current one. */
function splitRuns(files: readonly MediaFile[], joins: (run: readonly MediaFile[], next: MediaFile) => boolean): MediaFile[][] {
  const runs: MediaFile[][] = [];
  for (const file of files) {
    const run = runs.at(-1);
    if (run !== undefined && joins(run, file)) run.push(file);
    else runs.push([file]);
  }
  return runs;
}

/** Seconds between two files' capture times; undefined when either has none. */
function secondsBetween(a: MediaFile, b: MediaFile): number | undefined {
  const [ta, tb] = [captureSeconds(a), captureSeconds(b)];
  return ta === undefined || tb === undefined ? undefined : tb - ta;
}

/** Whether `next` follows the run's last file within `gap` seconds. */
const within = (gap: number) => (run: readonly MediaFile[], next: MediaFile): boolean => (secondsBetween(run.at(-1)!, next) ?? Infinity) <= gap;

/**
 * Consecutive shots: a gap of at most `max_gap_s` between neighbours. With no `max_gap_s` the gap is automatic and per candidate
 * run (R569): the files are first cut wherever two neighbours are more than `AUTO_SPLIT_S` apart, then each candidate's own
 * median interval sets its 1.5 times gap and it is cut again at that. A candidate left under `min_files` dissolves (the caller
 * filters). Files with no capture time join nothing.
 */
function sequenceRuns(part: readonly MediaFile[], group: ResolvedGroup): MediaFile[][] {
  const timed = part.filter((f) => captureSeconds(f) !== undefined);
  if (group.max_gap_s !== undefined) return splitRuns(timed, within(group.max_gap_s));
  return splitRuns(timed, within(AUTO_SPLIT_S)).flatMap((candidate) =>
    candidate.length < group.min_files ? [candidate] : splitRuns(candidate, within(autoGapS(candidate.map((f) => captureSeconds(f))))),
  );
}

/** One card folder (the directory of the relpath), in capture order. */
function folderRuns(part: readonly MediaFile[]): MediaFile[][] {
  return [...Map.groupBy(part, (f) => path.posix.dirname(f.relpath)).values()];
}

/** Whether `next` continues a series the maker's tags number: the next number, and the series not yet at its declared size. */
function numberedJoins(run: readonly MediaFile[], next: MediaFile): boolean {
  const [first, last] = [run[0]!, run.at(-1)!];
  const size = first.bracket?.size ?? last.bracket?.size;
  return next.bracket!.index === last.bracket!.index! + 1 && (size === undefined || run.length < size);
}

/**
 * Whether `next` continues a series the camera marks but does not number: close in time, and for an exposure bracket an offset the
 * series does not have yet. A focus bracket has no offset to tell its shots apart (a Canon focus bracket leaves the compensation
 * at 0 on every shot), so its shots join on time alone (R578): the same kind, the same camera (the caller's partition), the gap.
 *
 * Two known edges, documented rather than coded (ledger B1-1, B1-2; the operator-facing sentences are in docs/operations.md): the
 * gap is measured between neighbours, so a run is bounded by the time between its shots and not by its total span, and an
 * unmarked stray shot that carries a new offset within the gap joins a marked series (`offsetJoins`); and two focus brackets
 * shot less than the gap apart (5 s unless set) are one run, because nothing in a focus bracket's tags tells where one ends and
 * the next begins. A `max_gap_s` larger than the spacing inside a bracket and smaller than the pause between two brackets
 * separates them.
 */
function markedJoins(run: readonly MediaFile[], next: MediaFile, gap: number): boolean {
  if ((secondsBetween(run.at(-1)!, next) ?? Infinity) > gap) return false;
  if (next.bracket?.kind === 'focus') return true;
  return next.bracket?.ev === undefined || run.every((f) => f.bracket?.ev !== next.bracket!.ev);
}

/** The fallback with no tags: the same second and an exposure compensation the series does not have yet. */
function fallbackJoins(run: readonly MediaFile[], next: MediaFile): boolean {
  const ev = next.bracket?.ev;
  if (ev === undefined || run.some((f) => f.bracket?.ev === undefined)) return false;
  return secondsBetween(run.at(-1)!, next) === 0 && run.every((f) => f.bracket!.ev !== ev);
}

/**
 * One side marked, the other not (R580). An offset-only maker (Nikon's `ExposureBracketValue`: 0 on the middle shot, no mode tag)
 * marks its outer shots `exposure` through their non-zero offsets and leaves the middle one with an `ev` alone (R571b: a zero
 * offset marks nothing, or Canon's every-photo `AEBBracketValue: 0` would). The unmarked shot continues the marked exposure
 * series when it carries an `ev`, is within the gap and its offset is new to the series, and a marked shot continues a series
 * whose last shot is such an unmarked one the same way. The cost: an ordinary shot carrying a compensation the series lacks,
 * taken within the gap of a bracket, joins it (a repeated offset, the usual 0, never does).
 */
function offsetJoins(run: readonly MediaFile[], next: MediaFile, gap: number): boolean {
  const last = run.at(-1)!;
  const [marked, unmarked] = last.bracket?.kind === undefined ? [next, last] : [last, next];
  return marked.bracket?.kind === 'exposure' && unmarked.bracket?.ev !== undefined && markedJoins(run, next, gap);
}

/** Whether `next` continues a bracket: by the maker's tags when both shots have them, by the fallback when neither does, by the offsets alone when only one does. */
function bracketJoins(run: readonly MediaFile[], next: MediaFile, gap: number): boolean {
  const last = run.at(-1)!;
  const [a, b] = [last.bracket?.kind, next.bracket?.kind];
  if (a === undefined && b === undefined) return fallbackJoins(run, next);
  if (a === undefined || b === undefined) return offsetJoins(run, next, gap);
  if (a !== b) return false;
  const numbered = last.bracket!.index !== undefined && next.bracket!.index !== undefined;
  return numbered ? numberedJoins(run, next) : markedJoins(run, next, gap);
}

/**
 * The files of one shot stand for it as one: the first of them, with the bracket data of the first member that has any, so a
 * RAW+JPEG pair (R574) is one shot whose offset or number is stated once, and a member with no tags (or the same offset written
 * another way) is the same shot rather than a repeated offset.
 */
function shotOf(members: readonly MediaFile[]): MediaFile {
  const bracket = members.find((f) => f.bracket !== undefined)?.bracket;
  return bracket === undefined ? members[0]! : { ...members[0]!, bracket };
}

/**
 * Exposure and focus brackets: the camera's own numbering or marking first, then the same second with a different compensation.
 * The files sharing a stem (R574: the RAW and the JPEG of one shot) enter and leave a run together, and the series is judged per
 * shot; the runs hold the files, so `min_files` still counts files.
 */
function bracketRuns(part: readonly MediaFile[], group: ResolvedGroup): MediaFile[][] {
  const gap = group.max_gap_s ?? BRACKET_GAP_S;
  const shots = new Map<MediaFile, MediaFile[]>();
  for (const members of Map.groupBy(part, (f) => stemKey(f.relpath)).values()) shots.set(shotOf(members), members);
  return splitRuns([...shots.keys()], (run, next) => bracketJoins(run, next, gap)).map((run) => run.flatMap((shot) => shots.get(shot)!));
}

/** The runs of one camera's files (all the files when `same_camera` is off) in capture order, before `min_files` is applied. */
function runsOf(part: readonly MediaFile[], group: ResolvedGroup): MediaFile[][] {
  if (group.by === 'folder') return folderRuns(part);
  return group.by === 'bracket' ? bracketRuns(part, group) : sequenceRuns(part, group);
}

/**
 * The groups of `files` under `group`'s settings: each ordered by capture time then relpath, the groups ordered by their first
 * file, none smaller than `min_files`. The files are the very objects given; the caller keeps them if no group takes one.
 */
export function formGroups(files: readonly MediaFile[], group: ResolvedGroup): MediaFile[][] {
  const ordered = orderFiles(files);
  const position = new Map(ordered.map((f, i) => [f, i]));
  const parts = group.same_camera ? [...Map.groupBy(ordered, cameraKeyOf(ordered)).values()] : [ordered];
  return parts
    .flatMap((part) => runsOf(part, group))
    .filter((run) => run.length >= group.min_files)
    .sort((a, b) => position.get(a[0]!)! - position.get(b[0]!)!);
}
