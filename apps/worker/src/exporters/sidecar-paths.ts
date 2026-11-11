import { stat } from 'node:fs/promises';
import path from 'node:path';

/**
 * Where a clip's sidecars (the pairing table, `scan-pairing.ts`) are read and where they land, shared by the exporters
 * that copy them. A sidecar is named by its relpath under the card, which may be in another folder than its clip (P2
 * keeps its XML in CLIP and its proxy in PROXY, Sony its proxy in SUB).
 */

/** The most `_n` names tried for an essential sidecar before it is given up as taken (M9). */
export const SIDECAR_SUFFIXES = 99;

const stemOf = (name: string): string => name.slice(0, name.length - path.posix.extname(name).length);

/** The last segment of a path in either separator. */
const nameOf = (p: string): string => p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1);

/** Whether the sidecar shares its clip's stem (`DSC.xmp` of `DSC.ARW`, `0001AB.XML` of `0001AB.MXF`), whatever the case. */
function followsStem(mediaRelpath: string, sidecarRelpath: string): boolean {
  return stemOf(path.posix.basename(sidecarRelpath)).toLowerCase() === stemOf(path.posix.basename(mediaRelpath)).toLowerCase();
}

/**
 * What the clip's copy got after its rendered name: `_n` when the name was taken (`withSuffix`), else nothing. Both
 * arguments are paths or names, in either separator.
 */
export function collisionSuffix(rendered: string, final: string): string {
  const base = stemOf(nameOf(rendered));
  const got = stemOf(nameOf(final));
  return got.startsWith(base) ? got.slice(base.length) : '';
}

/**
 * The name a sidecar gets beside its clip's copy `destName`. One that shares the clip's stem follows the clip, so a
 * layout that renames the clip renames it too (and a `_n` the clip got is in its stem). One with a stem of its own
 * (`C0001M01.XML`, `GL010001.LRV`, a P2 audio channel) keeps its name, plus the clip's `suffix`, so the pair stays
 * together and a second card's `C0001S03.MP4` never replaces the first's.
 */
export function sidecarName(mediaRelpath: string, sidecarRelpath: string, destName: string, suffix: string): string {
  const ext = path.posix.extname(sidecarRelpath);
  if (followsStem(mediaRelpath, sidecarRelpath)) return stemOf(nameOf(destName)) + ext;
  return stemOf(path.posix.basename(sidecarRelpath)) + suffix + ext;
}

/** The part of a clip that locates its sidecars: its relpath and where it is read from. */
export interface ClipPaths {
  relpath: string;
  /** The clip's copy as it stands (a copy an earlier exporter placed, else the card's file). */
  path: string;
  /** Where the clip was read from before an exporter moved `path` (`MediaFile.sourcePath`). */
  sourcePath?: string;
}

/** The `_n` that ends a copy's stem (`withSuffix`), guessed from the name alone: for a copy whose maker renamed the clip. */
const trailingSuffix = (name: string): string => /_\d+$/.exec(stemOf(nameOf(name)))?.[0] ?? '';

/**
 * The `_n` the clip's name at `clip.path` carries because it was taken (482). An unmoved
 * clip is the card's own file, which collided with nothing: a `_001` in its own name is its name. A copy that kept the clip's
 * name as its stem is exact (`collisionSuffix`); only a copy whose stem no longer starts with the clip's (a layout renamed it)
 * leaves the name to be read, so a trailing `_n` is taken for the suffix.
 */
function knownSuffix(clip: ClipPaths, moved: boolean): string {
  if (!moved) return '';
  const base = stemOf(path.posix.basename(clip.relpath));
  const kept = stemOf(nameOf(clip.path)).startsWith(base) ? collisionSuffix(clip.relpath, clip.path) : undefined;
  // Only an `_n` is a collision suffix: a layout that appended text of its own (`C0001_cam1`) leaves the name to be read.
  return kept !== undefined && /^(?:_\d+)?$/.test(kept) ? kept : trailingSuffix(clip.path);
}

/**
 * The places to look for a sidecar, in order.
 * 1. Its own relpath at the source (the card, or the camera download in the work dir, which keep the card's folders),
 *    found from the clip's: `resolve(dirname(source), relative(dirname(clip.relpath), sidecar.relpath))`.
 * 2. Only when an earlier exporter moved the clip (`path !== sourcePath`): beside that copy, under the name that
 *    exporter gave the sidecar. A sidecar with the clip's stem took the copy's stem; one with a stem of its own took
 *    its own plus the `_n` the copy's name carries (read off the copy's name; a clip that carries one is never matched
 *    to the bare name, which may be another card's file that took the name first).
 * 3. An unmoved clip whose sidecar is in its own folder: beside the clip, as before (a copy renamed in place).
 */
export function sidecarSources(clip: ClipPaths, sidecarRelpath: string): string[] {
  const source = clip.sourcePath ?? clip.path;
  const moved = clip.path !== source;
  const sameFolder = path.posix.dirname(sidecarRelpath).toLowerCase() === path.posix.dirname(clip.relpath).toLowerCase();
  const beside = (): string =>
    path.join(path.dirname(clip.path), sidecarName(clip.relpath, sidecarRelpath, path.basename(clip.path), knownSuffix(clip, moved)));
  const from = path.posix.relative(path.posix.dirname(clip.relpath), sidecarRelpath);
  const atSource = path.resolve(path.dirname(source), ...from.split('/'));
  const found: string[] = [];
  if (!moved && sameFolder) found.push(beside());
  found.push(atSource);
  if (moved) found.push(beside());
  return [...new Set(found)];
}

/** The first of `places` that is a file, with its size; undefined when none is (for a copier that cannot try a place and move on). */
export async function existingSource(places: readonly string[]): Promise<{ path: string; size: number } | undefined> {
  const found = await Promise.all(places.map((place) => stat(place).then((s) => (s.isFile() ? { path: place, size: s.size } : undefined), () => undefined)));
  return found.find((f) => f !== undefined);
}

/**
 * Runs `attempt` on each place in turn while the file is not there (ENOENT); any other error ends it, and so does
 * the last place missing.
 */
export async function firstPresent(places: readonly string[], attempt: (from: string) => Promise<void>): Promise<void> {
  const [from, ...rest] = places;
  if (from === undefined) throw new Error('No place to look for the sidecar');
  try {
    await attempt(from);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT' || rest.length === 0) throw err;
    await firstPresent(rest, attempt);
  }
}

/**
 * The `_n` a clip's copy at `copyPath` got because its name was taken (R889: the step copies a sidecar beside a copy an earlier job placed, under the
 * name the exporter would have given it): read off the copy's name, as `sidecarSources` reads the name of a copy another exporter moved.
 */
export function suffixOfCopy(clipRelpath: string, copyPath: string): string {
  return knownSuffix({ relpath: clipRelpath, path: copyPath }, true);
}
