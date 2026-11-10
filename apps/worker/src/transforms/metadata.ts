import { statSync } from 'node:fs';
import { access, constants, copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { wallClockFromIso } from '@aim/core/layout';
import type { ExportContext, MediaFile, SidecarOutput, SourceConfigProblem, Transformer, TransformerType } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';
import { getExiftool } from '../dates.ts';
import { instantOf } from '../exporters/immich.ts';
import { existingSource, sidecarSources } from '../exporters/sidecar-paths.ts';
import { allowedRoots, underAllowedRoots } from '../fsdirs.ts';
import { PREVIEW_TAGS } from '../previews.ts';
import { exclude, STALE_SIZE_TAGS } from './copy-tags.ts';
import { bestSourceOf, isRaw } from './frames.ts';
import { derivedPath } from './paths.ts';
import { onceKey, sayOnce } from './say-once.ts';

/**
 * The built-in metadata stamp (Task 107): the photographer's name, copyright and keywords, the card's nickname and the job's id,
 * and a position from a GPX track, written as IPTC Core in XMP. By default it hands back an `.xmp` sidecar for each file (the
 * stage records it as the file's sidecar, R537; named `<stem>.xmp`, or `<file>.<ext>.xmp` as darktable does with `sidecar_naming:
 * full`, R602) and writes nothing to the file itself; `write: copy` stamps a copy instead (variant `stamped`, or
 * `<variant>-stamped` for a derived file). A camera's own `.xmp` is copied first and the stamp merged into the copy, so what
 * Lightroom keeps in it survives. The original is never written to. What it writes is in `docs/operations.md`.
 *
 * The files of one shot are one picture (R687): a JPEG whose RAW twin is in the job (`ctx.sameShot`, R686) starts its sidecar, or its
 * stamped copy, from the RAW's tags (the lens, the position, the maker's notes the camera wrote only into the RAW), and a card `.xmp`
 * the scan attached to the twin seeds it too. Only originals: a derived file (a share copy that dropped the position) takes nothing.
 */

export const METADATA_TYPE = 'metadata';

export const MetadataConfigSchema = z.object({
  artist: z
    .string()
    .default('')
    .meta({ title: 'Artist', description: 'The creator, written as XMP Creator. A layout template: {card}, {camera}, {YYYY} work here.' }),
  copyright: z
    .string()
    .default('')
    .meta({ title: 'Copyright', description: 'The rights notice, written as XMP Rights. A layout template: "© {YYYY} Jane Doe" gives the year of each photo.' }),
  keywords: z
    .array(z.string())
    .default([])
    .meta({ title: 'Keywords', description: 'One per line, added to the keywords the file has. Templates work: {card}, {camera}.' }),
  job_tags: z
    .boolean()
    .default(false)
    .meta({ title: 'Tag the job and the card', description: 'Adds the keywords aim:job=<id> and the card’s nickname.' }),
  gpx_dir: z
    .string()
    .optional()
    .meta({
      widget: 'dir',
      title: 'GPX tracks folder',
      description:
        'A folder under AIM_ALLOWED_ROOTS holding .gpx tracks. A photo taken within the time a track covers is geotagged. The capture time has no zone: it is read in the server’s time zone (TZ) with the card’s clock offset.',
    }),
  gpx_overwrite: z
    .boolean()
    .default(false)
    .meta({
      title: 'Let a track replace the camera’s position',
      description: 'Off: a file that has a position of its own (a phone, a camera with GPS) keeps it and the track geotags only the others.',
    }),
  max_gap_s: z
    .number()
    .int()
    .min(1)
    .default(300)
    .meta({ title: 'Longest gap to a track point (s)', description: 'A photo further than this from the nearest track point is left without a position.' }),
  write: z
    .enum(['sidecar', 'copy'])
    .default('sidecar')
    .meta({ title: 'Write', description: 'Sidecar: an .xmp beside each file, nothing written to the file. Copy: a stamped copy of each file (variant "stamped", or "share-stamped" and so on for a derived file).' }),
  sidecar_naming: z
    .enum(['stem', 'full'])
    .default('stem')
    .meta({ title: 'Sidecar name', description: 'stem writes IMG_0001.xmp; full writes IMG_0001.CR3.xmp as darktable does' }),
});
export type MetadataConfig = z.infer<typeof MetadataConfigSchema>;

// --- GPX tracks -----------------------------------------------------------------------------------------

/** One track point: an instant (epoch ms), a position and, when the track has one, the height in metres. */
export interface TrackPoint {
  t: number;
  lat: number;
  lon: number;
  ele?: number;
}

/** A position on the track. */
export type Fix = Omit<TrackPoint, 't'>;

const ATTRIBUTE_LAT = /\blat\s{0,4}=\s{0,4}["']([^"']{1,40})["']/;
const ATTRIBUTE_LON = /\blon\s{0,4}=\s{0,4}["']([^"']{1,40})["']/;

/** The text of the first `<name>…</name>` in `body`, or undefined. Scanned by index: a track has tens of thousands of points. */
function textOf(body: string, name: string): string | undefined {
  const open = body.indexOf(`<${name}>`);
  if (open === -1) return undefined;
  const close = body.indexOf(`</${name}>`, open);
  return close === -1 ? undefined : body.slice(open + name.length + 2, close).trim();
}

/** One `<trkpt>`: its attributes (the text between `<trkpt` and `>`) and its body; undefined when it has no usable position and time. */
function pointOf(attributes: string, body: string): TrackPoint | undefined {
  const lat = Number(ATTRIBUTE_LAT.exec(attributes)?.[1]);
  const lon = Number(ATTRIBUTE_LON.exec(attributes)?.[1]);
  const time = textOf(body, 'time');
  const t = time === undefined ? Number.NaN : Date.parse(time);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || !Number.isFinite(t)) return undefined;
  const height = textOf(body, 'ele');
  const ele = height === undefined ? Number.NaN : Number(height);
  return Number.isFinite(ele) ? { t, lat, lon, ele } : { t, lat, lon };
}

/**
 * The timed track points of a GPX document (`<trkpt lat lon><ele/><time/></trkpt>`), in file order. A point without a
 * valid position or time is skipped, and so is a self-closing one. Not a general XML parser: a GPX file is regular enough.
 */
export function parseGpx(xml: string): TrackPoint[] {
  const points: TrackPoint[] = [];
  let at = xml.indexOf('<trkpt');
  while (at !== -1) {
    const tagEnd = xml.indexOf('>', at);
    if (tagEnd === -1) break;
    const selfClosing = xml[tagEnd - 1] === '/';
    const end = selfClosing ? tagEnd : xml.indexOf('</trkpt>', tagEnd);
    if (end === -1) break;
    const point = selfClosing ? undefined : pointOf(xml.slice(at + 6, tagEnd), xml.slice(tagEnd + 1, end));
    if (point !== undefined) points.push(point);
    at = xml.indexOf('<trkpt', end);
  }
  return points;
}

/** The index of the first point at or after `t` in `points` (sorted by time); `points.length` when none. */
function firstAtOrAfter(points: readonly TrackPoint[], t: number): number {
  let low = 0;
  let high = points.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (points[mid]!.t < t) low = mid + 1;
    else high = mid;
  }
  return low;
}

const round = (n: number, digits: number): number => Number(n.toFixed(digits));

/** The point between `a` and `b` at `t`; the height only when both have one. */
function between(a: TrackPoint, b: TrackPoint, t: number): Fix {
  const f = b.t === a.t ? 0 : (t - a.t) / (b.t - a.t);
  const mix = (x: number, y: number): number => x + (y - x) * f;
  const fix: Fix = { lat: round(mix(a.lat, b.lat), 6), lon: round(mix(a.lon, b.lon), 6) };
  if (a.ele !== undefined && b.ele !== undefined) fix.ele = round(mix(a.ele, b.ele), 1);
  return fix;
}

const fixOf = (p: TrackPoint): Fix => (p.ele === undefined ? { lat: p.lat, lon: p.lon } : { lat: p.lat, lon: p.lon, ele: p.ele });

/**
 * Where the track was at `instant` (epoch ms): the two points around it when both are within `maxGapS` seconds, interpolated
 * linearly; else the nearest point within `maxGapS`; else nothing. `points` are sorted by time.
 */
export function locate(points: readonly TrackPoint[], instant: number, maxGapS: number): Fix | undefined {
  const gap = maxGapS * 1000;
  const next = firstAtOrAfter(points, instant);
  const after = points[next];
  const before = points[next - 1];
  const afterNear = after !== undefined && after.t - instant <= gap;
  const beforeNear = before !== undefined && instant - before.t <= gap;
  if (afterNear && beforeNear) return after.t === instant ? fixOf(after) : between(before, after, instant);
  if (afterNear) return fixOf(after);
  return beforeNear ? fixOf(before) : undefined;
}

/** Most `.gpx` files read, and the biggest one: a folder of a year's tracks stays loadable, a stray huge file does not. */
const MAX_GPX_FILES = 500;
const MAX_GPX_BYTES = 64 * 1024 * 1024;

/** Every timed point of the `.gpx` files directly in `dir`, sorted by time; `skipped` names the files that could not be read. */
async function loadTrack(dir: string): Promise<{ points: TrackPoint[]; skipped: string[] }> {
  const names = (await readdir(dir)).filter((n) => n.toLowerCase().endsWith('.gpx')).sort((a, b) => a.localeCompare(b)).slice(0, MAX_GPX_FILES);
  const skipped: string[] = [];
  const read = await Promise.all(
    names.map(async (name) => {
      try {
        const file = path.join(dir, name);
        if ((await stat(file)).size > MAX_GPX_BYTES) throw new Error('over 64 MB');
        return parseGpx(await readFile(file, 'utf8'));
      } catch (error) {
        skipped.push(`${name} (${messageOf(error)})`);
        return [];
      }
    }),
  );
  return { points: read.flat().sort((a, b) => a.t - b.t), skipped };
}

// --- The fields --------------------------------------------------------------------------------------------

/** What one file is stamped with. */
export interface Stamp {
  artist: string;
  copyright: string;
  keywords: string[];
  fix?: Fix;
}

const refOf = (value: number, positive: string, negative: string): string => (value < 0 ? negative : positive);

/** exiftool's arguments for the position in an XMP sidecar (`XMP-exif`; a negative latitude, longitude or height is written with its reference). */
function xmpPosition(fix: Fix): string[] {
  const args = [`-XMP-exif:GPSLatitude=${fix.lat}`, `-XMP-exif:GPSLongitude=${fix.lon}`];
  if (fix.ele !== undefined) args.push(`-XMP-exif:GPSAltitude=${Math.abs(fix.ele)}`, `-XMP-exif:GPSAltitudeRef#=${fix.ele < 0 ? 1 : 0}`);
  return args;
}

/** exiftool's arguments for the position in a stamped copy: the EXIF GPS IFD, whose values are unsigned with a reference letter. */
function exifPosition(fix: Fix): string[] {
  const args = [
    `-GPSLatitude=${Math.abs(fix.lat)}`,
    `-GPSLatitudeRef=${refOf(fix.lat, 'N', 'S')}`,
    `-GPSLongitude=${Math.abs(fix.lon)}`,
    `-GPSLongitudeRef=${refOf(fix.lon, 'E', 'W')}`,
  ];
  if (fix.ele !== undefined) args.push(`-GPSAltitude=${Math.abs(fix.ele)}`, `-GPSAltitudeRef#=${fix.ele < 0 ? 1 : 0}`);
  return args;
}

/**
 * exiftool's arguments to write `stamp`. XMP Creator, Rights and Subject (IPTC Core's creator, rights and keywords) always;
 * keywords are added to those the file has (removed and added, so none repeats), the rest replace. With `exif` (a stamped copy of a
 * photo) the EXIF Artist and Copyright and the EXIF GPS IFD too, where readers of a JPEG look; without it (a sidecar, or a video,
 * which has no EXIF) the position goes in XMP-exif. `-overwrite_original` leaves no `_original`.
 */
export function stampArgs(stamp: Stamp, exif: boolean): string[] {
  const args: string[] = [];
  if (stamp.artist !== '') args.push(`-XMP-dc:Creator=${stamp.artist}`, ...(exif ? [`-EXIF:Artist=${stamp.artist}`] : []));
  if (stamp.copyright !== '') args.push(`-XMP-dc:Rights=${stamp.copyright}`, ...(exif ? [`-EXIF:Copyright=${stamp.copyright}`] : []));
  // `-=` first: exiftool's `+=` would add a keyword the file already has a second time.
  args.push(...stamp.keywords.flatMap((keyword) => [`-XMP-dc:Subject-=${keyword}`, `-XMP-dc:Subject+=${keyword}`]));
  if (stamp.fix !== undefined) args.push(...(exif ? exifPosition(stamp.fix) : xmpPosition(stamp.fix)));
  return args.length === 0 ? args : [...args, '-overwrite_original'];
}

/** An empty XMP packet, the file exiftool writes a new sidecar into (it cannot create one from nothing). */
const EMPTY_XMP = `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about=""/></rdf:RDF></x:xmpmeta>
<?xpacket end="w"?>
`;

// --- The RAW twin ------------------------------------------------------------------------------------------

/** What a JPEG's own pixels contradict: the previews and sizes of the RAW (R689's list) and its orientation. */
const NOT_FROM_THE_TWIN = [...PREVIEW_TAGS, ...STALE_SIZE_TAGS, 'Orientation'];

/**
 * exiftool's arguments to start a sidecar from the RAW `twin`: every tag XMP can hold (`-xmp:all<all` maps the EXIF lens, camera and
 * GPS tags to their XMP names; `-all:all` would skip them, they have no home in an `.xmp`), without the previews, the sizes and the
 * orientation. `-wm cg` creates tags and never overwrites one: the sidecar already holds the camera's own `.xmp`, which wins.
 */
export const twinSidecarArgs = (twin: string): string[] => ['-wm', 'cg', '-TagsFromFile', twin, '-xmp:all<all', ...exclude([...NOT_FROM_THE_TWIN, 'ImageWidth', 'ImageHeight']), '-overwrite_original'];

/** exiftool's arguments to give the copy of a JPEG the RAW `twin`'s tags: the RAW's value wins a conflict, the JPEG keeps its own orientation and sizes. */
export const twinCopyArgs = (twin: string): string[] => ['-TagsFromFile', twin, '-all:all', ...exclude(NOT_FROM_THE_TWIN), '-overwrite_original'];

/** The other originals of `file`'s shot, for an original (R686); a derived file has none, it must not take back what its maker dropped. */
const shotOf = (file: MediaFile, ctx: ExportContext): readonly MediaFile[] => (file.derivedFrom === undefined ? (ctx.sameShot ?? []) : []);

/** The RAW of a photo's shot (R687), or undefined: the file is no photo, is a RAW itself, or has no RAW twin. */
function rawTwin(file: MediaFile, shot: readonly MediaFile[]): MediaFile | undefined {
  const photos = shot.filter((f) => f.kind === 'photo');
  if (file.kind !== 'photo' || isRaw(file.relpath) || photos.length === 0) return undefined;
  const best = bestSourceOf(photos);
  return isRaw(best.relpath) ? best : undefined;
}

// --- The transformer ---------------------------------------------------------------------------------------

/** The things tests replace: the exiftool write. */
export interface MetadataDeps {
  /** The worker's exiftool writing `args` to `file`. */
  exiftoolWrite(file: string, args: string[]): Promise<void>;
  /** Whether any of `files` already holds a GPS position (a photo, a video or an `.xmp`). */
  hasPosition(files: string[]): Promise<boolean>;
}

const defaultDeps: MetadataDeps = {
  async exiftoolWrite(file, args) {
    // Minor errors (a tag the format cannot hold) are warnings that must not fail the photo; a real error still throws.
    await getExiftool().write(file, {}, { writeArgs: args, ignoreMinorErrors: true });
  },
  async hasPosition(files) {
    const found = await Promise.all(
      files.map(async (file) => {
        try {
          const tags = (await getExiftool().readRaw(file, { readArgs: ['-n', '-GPSLatitude', '-GPSLongitude'] })) as Record<string, unknown>;
          return typeof tags.GPSLatitude === 'number' && typeof tags.GPSLongitude === 'number';
        } catch {
          // A file exiftool cannot read has no position it could keep.
          return false;
        }
      }),
    );
    return found.some(Boolean);
  },
};

/** What one transformer instance, which lives for one job, shares between its files. */
interface Job {
  instanceId: string;
  config: MetadataConfig;
  deps: MetadataDeps;
  /** The log lines already said this job. */
  said: Set<string>;
  /** The GPX points of `gpx_dir`, read on the first file that needs them. */
  track?: Promise<TrackPoint[]>;
}

/** The problems with a config that passed the schema; used by the save-time hook and again by `create()` (R533). */
function configProblems(config: MetadataConfig): SourceConfigProblem[] {
  const dir = config.gpx_dir?.trim() ?? '';
  if (dir === '') return [];
  const problem = gpxDirProblem(dir);
  return problem === undefined ? [] : [{ path: 'gpx_dir', message: problem }];
}

/** Why `dir` cannot be the tracks folder, or undefined. Synchronous so `create()` can check it too. */
function gpxDirProblem(dir: string): string | undefined {
  if (!path.isAbsolute(dir)) return 'Must be an absolute path';
  if (!underAllowedRoots(path.resolve(dir), allowedRoots(process.env))) return 'Must be under AIM_ALLOWED_ROOTS';
  try {
    return statSync(dir).isDirectory() ? undefined : 'Not a folder';
  } catch {
    return 'Folder not found';
  }
}

/** A cancel is a throw (the stage counts it as the cancel, not as a failure). */
function checkCancelled(ctx: ExportContext): void {
  if (ctx.cancelled()) throw new Error('metadata cancelled');
}

const isControl = (char: string): boolean => {
  const code = char.codePointAt(0)!;
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
};

/** A rendered value as one line of printable text: a control character or a line break (in a camera name, say) becomes a space. */
const clean = (text: string): string => [...text].map((c) => (isControl(c) ? ' ' : c)).join('').replaceAll(/ {2,}/g, ' ').trim();

/** The card's nickname, else its label; a blank nickname counts as none. */
const cardName = (ctx: ExportContext): string => clean(ctx.volume.nickname ?? '') || clean(ctx.volume.label ?? '');

/** The keywords of `file`: the configured lines rendered, the job and card tags, without blanks or repeats. */
function keywordsOf(job: Job, file: MediaFile, ctx: ExportContext): string[] {
  const lines = job.config.keywords.map((line) => clean(ctx.render(line, file)));
  if (job.config.job_tags) lines.push(`aim:job=${ctx.jobId}`, cardName(ctx));
  return [...new Set(lines.filter((line) => line !== ''))];
}

/** The capture instant of `file`: its wall clock (the card's clock offset already in it) read in the context's zone. */
function capturedAt(file: MediaFile, ctx: ExportContext): number | undefined {
  const taken = file.taken ?? (file.taken_at === undefined ? undefined : wallClockFromIso(file.taken_at));
  return taken === undefined ? undefined : instantOf(taken, ctx.tz);
}

/** The points of `gpx_dir`, read once per job; an unreadable folder is said once and gives none. */
function trackOf(job: Job, ctx: ExportContext): Promise<TrackPoint[]> {
  job.track ??= (async () => {
    try {
      const { points, skipped } = await loadTrack(job.config.gpx_dir!.trim());
      if (skipped.length > 0) ctx.log('warn', `GPX files not read: ${skipped.join('; ')}`);
      if (points.length === 0) ctx.log('warn', `No timed track points in ${job.config.gpx_dir}: nothing is geotagged`);
      return points;
    } catch (error) {
      ctx.log('warn', `The GPX folder ${job.config.gpx_dir} could not be read, so nothing is geotagged: ${messageOf(error)}`);
      return [];
    }
  })();
  return job.track;
}

/** Where the track was when `file` was taken, or undefined (no folder, no capture time, no point within the gap). */
async function fixFor(job: Job, file: MediaFile, ctx: ExportContext): Promise<Fix | undefined> {
  if ((job.config.gpx_dir?.trim() ?? '') === '') return undefined;
  const instant = capturedAt(file, ctx);
  if (instant === undefined) {
    sayOnce(job, ctx, onceKey('no-date'), `${file.relpath} has no capture time, so it is not geotagged (this line is said once per job)`);
    return undefined;
  }
  return locate(await trackOf(job, ctx), instant, job.config.max_gap_s);
}

/**
 * The track's position, unless the file has one of its own and `gpx_overwrite` is off (R565). The file is read only when the track
 * covers it. In sidecar mode the `.xmp` the sidecar starts from is read too, as part of what the file already says, and so is its RAW twin.
 */
async function ownOrTrackFix(job: Job, file: MediaFile, ctx: ExportContext): Promise<Fix | undefined> {
  const fix = await fixFor(job, file, ctx);
  if (fix === undefined || job.config.gpx_overwrite) return fix;
  const shot = shotOf(file, ctx);
  const seed = job.config.write === 'copy' ? undefined : await seedXmp(file, sidecarOut(job, ctx, file), shot);
  // The RAW twin's position is the file's own too: the sidecar or the copy carries it.
  const twin = rawTwin(file, shot);
  const own = [file.path, ...(twin === undefined ? [] : [twin.path]), ...(seed === undefined ? [] : [seed])];
  if (!(await job.deps.hasPosition(own))) return fix;
  sayOnce(job, ctx, onceKey('own-position'), 'A file that already has a GPS position keeps it; the track geotags only the others (turn on "Let a track replace the camera’s position" to change that)');
  return undefined;
}

/** What `file` is stamped with; nothing to write when every field is empty and no track covers it. */
async function stampOf(job: Job, file: MediaFile, ctx: ExportContext): Promise<Stamp> {
  return {
    artist: clean(ctx.render(job.config.artist, file)),
    copyright: clean(ctx.render(job.config.copyright, file)),
    keywords: keywordsOf(job, file, ctx),
    fix: await ownOrTrackFix(job, file, ctx),
  };
}

/** Where `file`'s sidecar goes: `<stem>.xmp`, or with `sidecar_naming: full` `<file>.<ext>.xmp` as darktable names it (R602). */
const sidecarOut = (job: Job, ctx: ExportContext, file: MediaFile): string =>
  derivedPath(ctx, METADATA_TYPE, job.instanceId, file, job.config.sidecar_naming === 'full' ? `${path.posix.extname(file.relpath)}.xmp` : '.xmp');

/**
 * Whether `xmp` is an `.xmp` that belongs to `file`, under either name a sidecar can have (R602): its stem (`IMG_0001.xmp`) or
 * its whole name (`IMG_0001.CR3.xmp`). `parse` is the path module of the place `xmp` is named in (a relpath is POSIX, a work-dir
 * path is the platform's).
 */
function isXmpOf(file: MediaFile, xmp: string, parse: typeof path.parse): boolean {
  const { name, ext } = parse(xmp);
  const { name: stem, base } = path.posix.parse(file.relpath);
  return ext.toLowerCase() === '.xmp' && [stem, base].some((owner) => owner.toLowerCase() === name.toLowerCase());
}

/** The `.xmp` listed among `holder`'s sidecars that belongs to `file` (under its stem or its whole name), found on the card or beside the copy, or undefined. */
async function xmpHeldBy(holder: MediaFile, file: MediaFile): Promise<string | undefined> {
  const listed = (holder.sidecars ?? []).find((relpath) => isXmpOf(file, relpath, path.posix.parse));
  if (listed === undefined) return undefined;
  return (await existingSource(sidecarSources(holder, listed)))?.path;
}

/**
 * The `.xmp` the camera (or another program) made for `file`, under its stem or its whole name, found beside it or on the card, or
 * undefined. The scan gives a card's `IMG_0001.xmp` to ONE member of a RAW+JPEG pair (the first by relpath), so a member without one
 * reads it from the twin that holds it (R687): both members start from it.
 */
async function cameraXmp(file: MediaFile, shot: readonly MediaFile[]): Promise<string | undefined> {
  const own = await xmpHeldBy(file, file);
  if (own !== undefined) return own;
  const held = await Promise.all(shot.map((twin) => xmpHeldBy(twin, file)));
  return held.find((found) => found !== undefined);
}

/**
 * The `.xmp` a new sidecar of `file` starts from: one an earlier stamp instance already made for it (the stage lists it in
 * `derivedSidecars`; a second instance's sidecar replaces the first's under that name, so it must carry what the first said,
 * whichever of the two names it has), else the camera's. Not `out` itself: that is this instance's own sidecar from an earlier run.
 */
async function seedXmp(file: MediaFile, out: string, shot: readonly MediaFile[]): Promise<string | undefined> {
  const earlier = (file.derivedSidecars ?? []).find((made) => made !== out && isXmpOf(file, made, path.parse));
  if (earlier !== undefined && (await existingSource([earlier])) !== undefined) return earlier;
  return cameraXmp(file, shot);
}

/** Runs `body`, removing `out` unless it returned true: a cancel or a failure leaves a half-made file that is never offered. */
async function removingUnlessFinished(out: string, body: () => Promise<void>): Promise<void> {
  let finished = false;
  try {
    await body();
    finished = true;
  } finally {
    if (!finished) await rm(out, { force: true });
  }
}

/** What starting a sidecar or a copy from the RAW twin takes. */
interface TwinCopy {
  file: MediaFile;
  twin: MediaFile | undefined;
  /** The sidecar or the copy being made. */
  out: string;
  args(twin: string): string[];
  into: 'sidecar' | 'copy';
}

/** Gives `out` the RAW twin's tags; exiftool failing is a warning (said once per job and reason), and the stamp goes on without them (the merges' rule). */
async function copyTwinTags(job: Job, copy: TwinCopy, ctx: ExportContext): Promise<void> {
  const { file, twin, out } = copy;
  if (twin === undefined) return;
  try {
    await job.deps.exiftoolWrite(out, copy.args(twin.path));
  } catch (error) {
    const reason = messageOf(error);
    sayOnce(job, ctx, onceKey('twin-tags', `${copy.into}: ${reason}`), `Metadata stamp: the tags of ${twin.relpath} could not be copied into the ${copy.into} of ${file.relpath}, which has only the stamp: ${reason}`, 'warn');
  }
}

/** The sidecar of `file`: the `.xmp` it starts from copied (or an empty packet) with the stamp written into it. */
async function makeSidecar(job: Job, file: MediaFile, stamp: Stamp, ctx: ExportContext): Promise<SidecarOutput> {
  // The sidecar never reads the file, but a file the card no longer has (a pulled card) is that file's failure, not a stamp for nothing.
  await access(file.path, constants.R_OK);
  const out = sidecarOut(job, ctx, file);
  await mkdir(path.dirname(out), { recursive: true });
  await removingUnlessFinished(out, async () => {
    const shot = shotOf(file, ctx);
    const seed = await seedXmp(file, out, shot);
    if (seed === undefined) await writeFile(out, EMPTY_XMP);
    else await copyFile(seed, out);
    checkCancelled(ctx);
    await copyTwinTags(job, { file, twin: rawTwin(file, shot), out, args: twinSidecarArgs, into: 'sidecar' }, ctx);
    checkCancelled(ctx);
    await job.deps.exiftoolWrite(out, stampArgs(stamp, false));
    checkCancelled(ctx);
  });
  return { path: out, role: 'sidecar' };
}

/** A stamped copy of `file` (variant `stamped`, or `<variant>-stamped` for a derived file); the original is only read. */
async function makeCopy(job: Job, file: MediaFile, stamp: Stamp, ctx: ExportContext): Promise<MediaFile> {
  const out = derivedPath(ctx, METADATA_TYPE, job.instanceId, file, path.extname(file.relpath));
  await mkdir(path.dirname(out), { recursive: true });
  await rm(out, { force: true });
  await removingUnlessFinished(out, async () => {
    await copyFile(file.path, out);
    checkCancelled(ctx);
    await copyTwinTags(job, { file, twin: rawTwin(file, shotOf(file, ctx)), out, args: twinCopyArgs, into: 'copy' }, ctx);
    checkCancelled(ctx);
    // EXIF is for stills: a video (MP4, MOV) has no EXIF block, so it gets the XMP fields alone.
    await job.deps.exiftoolWrite(out, stampArgs(stamp, file.kind === 'photo'));
    checkCancelled(ctx);
  });
  return { ...file, path: out, size: (await stat(out)).size, variant: stampedVariant(file) };
}

/** `stamped`, behind the source's own variant when it has one (`share-stamped`): a stamped copy of a derived file must not read as a stamped original (ledger 299). */
const stampedVariant = (file: MediaFile): string => (file.variant === undefined ? 'stamped' : `${file.variant}-stamped`);

/** The original first, then its sidecar or its stamped copy: a failure after the original still leaves the original flowing on. */
async function* transformOne(job: Job, file: MediaFile, ctx: ExportContext): AsyncGenerator<MediaFile | SidecarOutput> {
  yield file;
  if ((file.kind !== 'photo' && file.kind !== 'video') || ctx.cancelled()) return;
  const stamp = await stampOf(job, file, ctx);
  if (stampArgs(stamp, false).length === 0) {
    sayOnce(job, ctx, onceKey('nothing'), 'The metadata stamp has nothing to write for a file (no artist, copyright, keywords, tags or position); such files pass through');
  } else {
    yield job.config.write === 'copy' ? await makeCopy(job, file, stamp, ctx) : await makeSidecar(job, file, stamp, ctx);
  }
  ctx.progress(file.size, file.relpath);
}

function makeTransformer(instanceId: string, config: MetadataConfig, deps: MetadataDeps): Transformer {
  const problems = configProblems(config);
  if (problems.length > 0) throw new Error(problems.map((p) => `${p.path}: ${p.message}`).join('; '));
  const job: Job = { instanceId, config, deps, said: new Set() };
  return {
    async *transform(files, ctx) {
      for (const file of files) yield* transformOne(job, file, ctx);
    },
  };
}

export type MetadataTransformerType = TransformerType<typeof MetadataConfigSchema>;

/** The metadata stamp; `overrides` replace the exiftool write a unit test fakes. */
export function createMetadataTransformer(overrides: Partial<MetadataDeps> = {}): MetadataTransformerType {
  const deps: MetadataDeps = { ...defaultDeps, ...overrides };
  return {
    pluginKind: 'transformer',
    typeId: METADATA_TYPE,
    displayName: 'Metadata stamp',
    config: MetadataConfigSchema,
    validate: (config) => configProblems(config),
    create: (instanceId, config) => makeTransformer(instanceId, config, deps),
  };
}

export const metadataTransformer: MetadataTransformerType = createMetadataTransformer();
