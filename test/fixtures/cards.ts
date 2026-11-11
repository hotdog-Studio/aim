import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CARDS_ROOT } from '../helpers/cards.ts';
import { writeFileSpec } from '../helpers/card-writers.ts';
import type { BextTags } from '../helpers/media.ts';

const KIB = 1024;
const MIB = 1024 * KIB;
const OCT_23 = new Date('2026-10-23T10:00:00Z');
const OCT_24 = new Date('2026-10-24T10:00:00Z');

type Tags = Record<string, string | number>;

/** One file of a card: where it goes, what it holds and the mtime it ends up with. */
export interface FileSpec {
  path: string;
  mtime: Date;
  /** A tiny JPEG; `size` pads it with trailing zeros to exactly that many bytes. */
  jpeg?: { tags?: Tags; size?: number; tail?: string };
  /** A playable 2 s clip, so a real ffmpeg can thumbnail it (the image smoke test does). */
  mp4?: true;
  /** A tiny RIFF WAVE; `bext` adds a Broadcast Wave chunk with the recorder's origination date and time. */
  wav?: { bext?: BextTags };
  /** Opaque contents for files the importer ignores or only carries along. */
  bytes?: string;
}

export interface CardSpec {
  /** What the card is for (the README says the same). */
  purpose: string;
  files: FileSpec[];
}

const sonyTags = (second: number): Tags => ({
  DateTimeOriginal: `2026:10:23 10:00:${String(second).padStart(2, '0')}`,
  Make: 'SONY',
  Model: 'ILCE-7M4',
});

const dji = (n: number): FileSpec => ({
  path: `DCIM/100DJI/DJI_000${n}.JPG`,
  mtime: OCT_24,
  jpeg: { tags: { DateTimeOriginal: `2026:10:24 09:00:0${n}`, Make: 'DJI', Model: 'DJI Mini 4' } },
});

const bigFile = (n: number): FileSpec => ({
  path: `DCIM/100BIG/BIG_${String(n).padStart(4, '0')}.JPG`,
  mtime: OCT_23,
  // Told apart by content (the padding fixes the size): the importer skips a file identical to another of its job (Decision 5).
  jpeg: { tags: { DateTimeOriginal: '2026:10:23 10:00:00', ImageDescription: `big ${n}` }, size: 2 * MIB },
});

/** Untagged, so no exiftool run: the mtime dates it. A tail tells the files apart (the importer skips a file identical to another of its job). */
const manyFile = (n: number): FileSpec => ({
  path: `DCIM/100MANY/IMG_${String(n).padStart(4, '0')}.JPG`,
  mtime: OCT_23,
  jpeg: { tail: `many ${n}` },
});

export const CARDS: Record<string, CardSpec> = {
  basic: {
    purpose: 'Four photos (one RAW), a clip, a GoPro proxy and an AppleDouble file: the happy path.',
    files: [
      { path: 'DCIM/100MSDCF/DSC00001.JPG', mtime: OCT_23, jpeg: { tags: sonyTags(1) } },
      { path: 'DCIM/100MSDCF/DSC00002.JPG', mtime: OCT_23, jpeg: { tags: sonyTags(2) } },
      { path: 'DCIM/100MSDCF/DSC00003.JPG', mtime: OCT_23, jpeg: { tags: sonyTags(3) } },
      { path: 'DCIM/100MSDCF/DSC00003.ARW', mtime: OCT_23, jpeg: { tags: sonyTags(4) } },
      { path: 'DCIM/100MSDCF/MOV00004.MP4', mtime: OCT_23, mp4: true },
      { path: 'DCIM/100MSDCF/GOPR0005.LRV', mtime: OCT_23, bytes: 'proxy' },
      { path: 'DCIM/100MSDCF/._DSC00001.JPG', mtime: OCT_23, bytes: 'appledouble' },
    ],
  },
  noexif: {
    purpose: 'One JPEG without EXIF and with a 1970 mtime: the date fallback and undated handling.',
    files: [{ path: 'DCIM/100MSDCF/DSC00001.JPG', mtime: new Date(0), jpeg: {} }],
  },
  dupes: {
    purpose: 'Two different files named DSC_0001.JPG in different folders: the in-job duplicate rule (_1).',
    files: [
      { path: 'DCIM/100A/DSC_0001.JPG', mtime: OCT_23, jpeg: { size: KIB } },
      { path: 'DCIM/101A/DSC_0001.JPG', mtime: OCT_23, jpeg: { size: 2 * KIB } },
    ],
  },
  nodcim: {
    purpose: 'A clip at the card root, no DCIM folder: the source walk without a camera layout.',
    files: [{ path: 'REC001.MP4', mtime: OCT_23, mp4: true }],
  },
  'second-camera': {
    purpose: 'Three drone photos from a different model, dated a day later: per-camera grouping.',
    files: [dji(1), dji(2), dji(3)],
  },
  big: {
    purpose: 'Twenty 2 MiB JPEGs: an import long enough to cancel or interrupt.',
    files: Array.from({ length: 20 }, (_, i) => bigFile(i + 1)),
  },
  many: {
    purpose: 'Sixty-one tiny JPEGs: one more than the job page thumbnail strip carries in its first 60, so the last tile loads through the strip route.',
    files: Array.from({ length: 61 }, (_, i) => manyFile(i + 1)),
  },
  'pair-sidecar': {
    purpose: 'A RAW+JPEG pair with an XMP sidecar: pairing and sidecar handling.',
    files: [
      // Not byte-identical to its JPEG: the importer skips a file identical to another of its job (Decision 5).
      { path: 'DCIM/100MSDCF/DSC.ARW', mtime: OCT_23, jpeg: { tags: { ...sonyTags(1), ImageDescription: 'raw' } } },
      { path: 'DCIM/100MSDCF/DSC.JPG', mtime: OCT_23, jpeg: { tags: sonyTags(1) } },
      { path: 'DCIM/100MSDCF/DSC.xmp', mtime: OCT_23, bytes: '<x:xmpmeta xmlns:x="adobe:ns:meta/"/>' },
    ],
  },
  'sony-xavc': {
    purpose: 'A Sony XAVC S card: DCIM stills and PRIVATE/M4ROOT video with its XML and SUB proxy.',
    files: [
      { path: 'DCIM/100MSDCF/DSC00001.JPG', mtime: OCT_23, jpeg: { tags: sonyTags(1) } },
      { path: 'PRIVATE/M4ROOT/CLIP/C0001.MP4', mtime: OCT_23, mp4: true },
      { path: 'PRIVATE/M4ROOT/CLIP/C0001M01.XML', mtime: OCT_23, bytes: '<NonRealTimeMeta/>' },
      { path: 'PRIVATE/M4ROOT/SUB/C0001S03.MP4', mtime: OCT_23, bytes: 'proxy' },
      { path: 'PRIVATE/M4ROOT/MEDIAPRO.XML', mtime: OCT_23, bytes: '<MediaProfile/>' },
    ],
  },
  avchd: {
    purpose: 'An AVCHD camcorder card: PRIVATE/AVCHD/BDMV with two streams, their clip info, playlist and index.',
    files: [
      { path: 'PRIVATE/AVCHD/BDMV/STREAM/00000.MTS', mtime: OCT_23, bytes: 'mts0' },
      { path: 'PRIVATE/AVCHD/BDMV/STREAM/00001.MTS', mtime: OCT_23, bytes: 'mts1' },
      { path: 'PRIVATE/AVCHD/BDMV/CLIPINF/00000.CPI', mtime: OCT_23, bytes: 'cpi' },
      { path: 'PRIVATE/AVCHD/BDMV/PLAYLIST/00000.MPL', mtime: OCT_23, bytes: 'mpl' },
      { path: 'PRIVATE/AVCHD/BDMV/INDEX.BDM', mtime: OCT_23, bytes: 'index' },
      { path: 'PRIVATE/AVCHD/BDMV/MOVIEOBJ.BDM', mtime: OCT_23, bytes: 'movieobj' },
    ],
  },
  'canon-cinema': {
    purpose: 'A Canon Cinema EOS XF-AVC card: CONTENTS/CLIPS001 with a folder per clip holding the MXF, its XML and CIF.',
    files: [
      { path: 'CONTENTS/CLIPS001/A001C001_261023AB_CANON/A001C001_261023AB_CANON.MXF', mtime: OCT_23, bytes: 'mxf' },
      { path: 'CONTENTS/CLIPS001/A001C001_261023AB_CANON/A001C001_261023AB_CANON.XML', mtime: OCT_23, bytes: '<xml/>' },
      { path: 'CONTENTS/CLIPS001/A001C001_261023AB_CANON/A001C001_261023AB_CANON.CIF', mtime: OCT_23, bytes: 'cif' },
      { path: 'CONTENTS/CLIPS001/A001C002_261023AB_CANON/A001C002_261023AB_CANON.MXF', mtime: OCT_23, bytes: 'mxf2' },
    ],
  },
  p2: {
    purpose: 'A Panasonic P2 card: CONTENTS/VIDEO, AUDIO, CLIP, PROXY and ICON, LASTCLIP.TXT at the root.',
    files: [
      { path: 'CONTENTS/VIDEO/0001AB.MXF', mtime: OCT_23, bytes: 'video' },
      { path: 'CONTENTS/AUDIO/0001AB00.MXF', mtime: OCT_23, bytes: 'audio0' },
      { path: 'CONTENTS/AUDIO/0001AB01.MXF', mtime: OCT_23, bytes: 'audio1' },
      { path: 'CONTENTS/CLIP/0001AB.XML', mtime: OCT_23, bytes: '<P2Main/>' },
      { path: 'CONTENTS/PROXY/0001AB.MP4', mtime: OCT_23, bytes: 'proxy' },
      { path: 'CONTENTS/ICON/0001AB.BMP', mtime: OCT_23, bytes: 'icon' },
      { path: 'LASTCLIP.TXT', mtime: OCT_23, bytes: '0001AB' },
    ],
  },
  xdroot: {
    purpose: 'A Sony XDCAM / XAVC card: XDROOT/Clip with MXF and XML, XDROOT/Sub proxies, MEDIAPRO.XML and DISCMETA.XML.',
    files: [
      { path: 'XDROOT/Clip/C0001.MXF', mtime: OCT_23, bytes: 'mxf' },
      { path: 'XDROOT/Clip/C0001M01.XML', mtime: OCT_23, bytes: '<NonRealTimeMeta/>' },
      { path: 'XDROOT/Sub/C0001S01.MP4', mtime: OCT_23, bytes: 'proxy' },
      { path: 'XDROOT/MEDIAPRO.XML', mtime: OCT_23, bytes: '<MediaProfile/>' },
      { path: 'XDROOT/DISCMETA.XML', mtime: OCT_23, bytes: '<DiscMeta/>' },
    ],
  },
  braw: {
    purpose: 'A Blackmagic card: .braw clips at the top level, each with a .sidecar.',
    files: [
      { path: 'Pocket4K_2026-10-23_1042_C0001.braw', mtime: OCT_23, bytes: 'braw1' },
      { path: 'Pocket4K_2026-10-23_1042_C0001.sidecar', mtime: OCT_23, bytes: '{}' },
      { path: 'Pocket4K_2026-10-23_1043_C0002.braw', mtime: OCT_23, bytes: 'braw2' },
    ],
  },
  red: {
    purpose: 'A RED card: A001_C001_0101XX.RDM / .RDC with two R3D segments and an RMD sidecar.',
    files: [
      { path: 'A001_C001_0101XX.RDM/A001_C001_0101XX.RDC/A001_C001_0101XX_001.R3D', mtime: OCT_23, bytes: 'r3d1' },
      { path: 'A001_C001_0101XX.RDM/A001_C001_0101XX.RDC/A001_C001_0101XX_002.R3D', mtime: OCT_23, bytes: 'r3d2' },
      { path: 'A001_C001_0101XX.RDM/A001_C001_0101XX.RDC/A001_C001_0101XX.RMD', mtime: OCT_23, bytes: 'rmd' },
    ],
  },
  'zoom-recorder': {
    purpose: 'A Zoom field recorder: a Broadcast Wave with a bext date and a plain WAV, under FOLDER01 and FOLDER02, and a project file.',
    files: [
      { path: 'FOLDER01/ZOOM0001.WAV', mtime: OCT_24, wav: { bext: { date: '2026-10-23', time: '10:00:01' } } },
      { path: 'FOLDER01/ZOOM0001.hprj', mtime: OCT_24, bytes: '<project/>' },
      { path: 'FOLDER02/ZOOM0002.WAV', mtime: OCT_23, wav: {} },
    ],
  },
  'action-cams': {
    purpose: 'A GoPro, a DJI and an iPhone under DCIM: each clip with its THM, SRT or AAE sidecar and its LRV or LRF proxy.',
    files: [
      { path: 'DCIM/100GOPRO/GX010001.MP4', mtime: OCT_23, bytes: 'gopro' },
      { path: 'DCIM/100GOPRO/GX010001.THM', mtime: OCT_23, bytes: 'thm' },
      { path: 'DCIM/100GOPRO/GL010001.LRV', mtime: OCT_23, bytes: 'lrv' },
      { path: 'DCIM/100MEDIA/DJI_0001.MP4', mtime: OCT_23, mp4: true },
      { path: 'DCIM/100MEDIA/DJI_0001.SRT', mtime: OCT_23, bytes: 'gps' },
      { path: 'DCIM/100MEDIA/DJI_0001.LRF', mtime: OCT_23, bytes: 'lrf' },
      { path: 'DCIM/100APPLE/IMG_0001.HEIC', mtime: OCT_23, bytes: 'heic' },
      { path: 'DCIM/100APPLE/IMG_0001.AAE', mtime: OCT_23, bytes: '<plist/>' },
    ],
  },
  'usb-stick': {
    purpose: 'A USB stick with photos and a clip under Backup/ and no camera folder: it stays not_camera.',
    files: [
      { path: 'Backup/2026/IMG_0001.JPG', mtime: OCT_23, jpeg: { tail: 'usb 1' } },
      { path: 'Backup/2026/IMG_0002.JPG', mtime: OCT_23, jpeg: { tail: 'usb 2' } },
      { path: 'Backup/2026/HOLIDAY.MP4', mtime: OCT_23, mp4: true },
    ],
  },
};

/** Writes the named card's files into `dir`. */
export async function buildCard(name: string, dir: string): Promise<void> {
  const card = CARDS[name];
  if (!card) throw new Error(`No fixture card "${name}"; known: ${Object.keys(CARDS).join(', ')}`);
  await mkdir(dir, { recursive: true });
  await Promise.all(card.files.map((f) => writeFileSpec(dir, f)));
}

const exists = (p: string): Promise<boolean> =>
  stat(p).then(
    () => true,
    () => false,
  );

/**
 * Bump when something that writes a card's files changes in a way no hashed source shows (a new way of padding a JPEG
 * outside `helpers/card-writers.ts`, say), so every checkout rebuilds its cards once. A change to the hashed sources
 * needs no bump.
 */
const GENERATOR_REVISION = 1;

/**
 * The files whose text decides the bytes a card is written with: the helpers that make a JPEG, a WAVE or a clip, and the
 * writers that pad, tag and date a file (`helpers/card-writers.ts`). A change to one of them changes every card's hash, so
 * a card built by the old code is rebuilt. This file is not hashed (its `FileSpec` lists already are, in `cardSpecHash`).
 */
export const GENERATOR_SOURCES: readonly URL[] = [
  new URL('../helpers/media.ts', import.meta.url),
  new URL('../helpers/card-writers.ts', import.meta.url),
];

/** A hash of the text of `sources`, line endings normalised so a checkout's autocrlf setting does not change it. */
export function generatorHash(sources: readonly URL[] = GENERATOR_SOURCES): string {
  const hash = createHash('sha256');
  for (const source of sources) hash.update(readFileSync(source, 'utf8').replaceAll('\r\n', '\n')).update('\0');
  return hash.digest('hex');
}

let generatorHashOfThisRun: string | undefined;

/**
 * A hash of everything a card is built from: its `FileSpec` list (paths, mtimes, tags, sizes, tails, bytes), the text of the
 * helpers that write its files and the generator revision. A card built from another hash is out of date.
 */
export function cardSpecHash(name: string, generator: string = (generatorHashOfThisRun ??= generatorHash())): string {
  const card = CARDS[name];
  if (!card) throw new Error(`No fixture card "${name}"; known: ${Object.keys(CARDS).join(', ')}`);
  return createHash('sha256').update(JSON.stringify([GENERATOR_REVISION, generator, card.files])).digest('hex');
}

/**
 * Where the hash a card was built from is kept: beside the cards, not in them, because a card is copied, mirrored and
 * compared as a whole and a file in it would show up in the importer's inventory.
 */
const markerOf = (root: string, name: string): string => path.join(root, '.cards-spec', name);

/** Whether the card under `root` exists and was built from its current spec. A card with no marker (built before markers) is not. */
async function isCurrent(root: string, name: string): Promise<boolean> {
  if (!(await exists(path.join(root, name)))) return false;
  const built = await readFile(markerOf(root, name), 'utf8').catch(() => undefined);
  return built === cardSpecHash(name);
}

/** How old a leftover of a run must be before another run clears it, so a run still building is never in its way. */
const LEFTOVER_AGE_MS = 60 * 60 * 1000;

/** Removes the entries of `dir` that `leftover` names and that are older than `LEFTOVER_AGE_MS`: what a crashed run left. */
async function clearLeftovers(dir: string, leftover: (entry: string) => boolean): Promise<void> {
  const entries = (await readdir(dir).catch(() => [] as string[])).filter(leftover);
  await Promise.all(
    entries.map(async (entry) => {
      const full = path.join(dir, entry);
      const modified = await stat(full).then(
        (s) => s.mtimeMs,
        () => undefined,
      );
      if (modified !== undefined && Date.now() - modified > LEFTOVER_AGE_MS) await rm(full, { recursive: true, force: true });
    }),
  );
}

/** Seams for the renames of a build; a test replaces them to refuse a rename and skip the waits. */
export interface BuildIo {
  rename?: (from: string, to: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

/** The waits between a refused rename and its retries; five retries, then the last error is thrown. */
const RENAME_BACKOFF_MS = [100, 200, 400, 800, 1600];

/**
 * What Windows answers while another process (Defender's real-time scan, an indexer) still holds a file just written
 * inside the directory being renamed.
 */
const RENAME_RETRY_CODES = new Set(['EACCES', 'EPERM', 'EBUSY']);

const sleepFor = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Renames, retrying a refused rename with a growing wait (the shape of the plug hook's, R622); any other error throws at once. */
function renameWithRetry(io: BuildIo, from: string, to: string): Promise<void> {
  const move = io.rename ?? rename;
  const sleep = io.sleep ?? sleepFor;
  // One attempt, then (on a refused rename with a wait left) the next after its wait: a recursion, since each retry needs the one before.
  const attempt = async (n: number): Promise<void> => {
    try {
      await move(from, to);
    } catch (err) {
      const wait = RENAME_BACKOFF_MS[n];
      const code = (err as NodeJS.ErrnoException).code;
      if (wait === undefined || code === undefined || !RENAME_RETRY_CODES.has(code)) throw err;
      await sleep(wait);
      await attempt(n + 1);
    }
  };
  return attempt(0);
}

/** Writes the marker to a file of its own and renames it into place, so a reader sees the whole hash or none. */
async function writeMarker(root: string, name: string, io: BuildIo): Promise<void> {
  const marker = markerOf(root, name);
  await mkdir(path.dirname(marker), { recursive: true });
  await clearLeftovers(path.dirname(marker), (e) => e.startsWith(`${name}.`) && e.endsWith('.tmp'));
  const temp = `${marker}.${randomUUID()}.tmp`;
  await writeFile(temp, cardSpecHash(name));
  await renameWithRetry(io, temp, marker);
}

async function buildInto(root: string, name: string, io: BuildIo): Promise<boolean> {
  const final = path.join(root, name);
  if (await isCurrent(root, name)) return false;
  // What a run that was cut off left behind. mkdtemp's suffix is six letters or digits, so another card's name never matches.
  const prefix = `.build-${name}-`;
  await clearLeftovers(root, (e) => e.startsWith(prefix) && /^[A-Za-z0-9]{6}$/.test(e.slice(prefix.length)));
  // A directory of this run's own, so two runs building the same card never write into one another's files.
  const staging = await mkdtemp(path.join(root, prefix));
  try {
    await buildCard(name, staging);
  } catch (e) {
    // A card that cannot be built is an error even when an out-of-date one is still in place: the suite must not run on it.
    await rm(staging, { recursive: true, force: true });
    throw e;
  }
  try {
    // A card out of date (its spec changed since it was built) is replaced by the one just built.
    await rm(final, { recursive: true, force: true });
    await renameWithRetry(io, staging, final);
  } catch (e) {
    // A concurrent run may have won the rename; its card is as good as ours.
    await rm(staging, { recursive: true, force: true });
    if (await exists(final)) return false;
    throw e;
  }
  // After the rename: a run cut off in between leaves no marker, and the next run builds the card again.
  await writeMarker(root, name, io);
  return true;
}

/**
 * Builds the named cards that are missing, or were built from another spec than today's, under `root` and returns the
 * names it built. Each is built in a `.build-<name>-*` directory of its own and renamed into place, so a concurrent or
 * interrupted run never leaves a half-built card where a test would look.
 */
export async function ensureCards(root: string = CARDS_ROOT, names: string[] = Object.keys(CARDS), io: BuildIo = {}): Promise<string[]> {
  await mkdir(root, { recursive: true });
  const results = await Promise.all(names.map(async (n) => ((await buildInto(root, n, io)) ? n : undefined)));
  return results.filter((n): n is string => n !== undefined).sort((a, b) => a.localeCompare(b));
}

/** Removes the named cards and any stale build dirs under `root`. */
export async function removeCards(root: string = CARDS_ROOT, names: string[] = Object.keys(CARDS)): Promise<void> {
  const stale = (await readdir(root).catch(() => [] as string[])).filter((e) => e.startsWith('.build-'));
  await Promise.all([...names, ...stale].map((n) => rm(path.join(root, n), { recursive: true, force: true })));
}
