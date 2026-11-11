import console from 'node:console';
import { createHash } from 'node:crypto';
import { appendFile, copyFile, mkdir, readFile, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getExiftool } from '../../apps/worker/src/dates.ts';
import { TINY_JPEG } from '../helpers/media.ts';
import {
  HEICS,
  LANE_PLACE,
  ffmpeg,
  makeBracket,
  makeClip,
  makeFocusBracket,
  makeFrames,
  makeHeic,
  makePanorama,
  writeMpo,
} from '../helpers/transform-media.ts';

/**
 * The demo's media cards (Task 179, SH-06, SH-10): cards that look like something in a browser, made by the transform lane's
 * generators (`test/helpers/transform-media.ts`): real EXIF, a RAW and JPEG pair, an HDR bracket, a panorama run, a focus bracket, a
 * timelapse run, a voice memo, clips and an HEIC. They need ffmpeg, heif-enc, enblend's friends' inputs and exiftool, so
 * `scripts/make-demo-cards.mjs` builds them in the lane's container; nothing here is committed or reaches the production image.
 *
 * - `holiday`: 24 photos of 1600x1200 on two days (Rio de Janeiro, Canon), a RAW and JPEG pair (a stand-in `.CR3`: no RAW can be made,
 *   docs/testing.md), an iPhone HEIC, a 3DS MPO, an H.264 and an HEVC clip and a voice memo.
 * - `brackets`: an HDR bracket, a three-frame panorama run, a four-frame focus bracket and thirty interval frames, each in an hour of
 *   its own so no set can be mistaken for another (the exit check's recipe, `exit-check.lane.test.ts`).
 *
 * Shots are spaced minutes apart on `holiday` on purpose: the group transforms (timelapse, panorama, focus stacking) form runs from
 * shots seconds apart, and ordinary photos must not.
 */
export const DEMO_CARD_NAMES = ['holiday', 'brackets'] as const;
export type DemoCardName = (typeof DEMO_CARD_NAMES)[number];

export const DEMO_CARDS_ROOT = path.resolve(import.meta.dirname, 'demo-cards');

const WRITE = { writeArgs: ['-overwrite_original'] };

/** The files whose bytes decide what a card looks like: a change to any of them rebuilds the cards. */
export const GENERATOR_FILES: readonly string[] = [
  'test/fixtures/demo-cards.ts',
  'test/helpers/transform-media.ts',
  'test/helpers/heic-patch.ts',
  'test/helpers/media.ts',
].map((f) => path.resolve(import.meta.dirname, '..', '..', f));

/** The hash of the generator files' text (line endings normalised), which marks a card as built from the current definition. */
export async function generatorHash(files: readonly string[] = GENERATOR_FILES): Promise<string> {
  const hash = createHash('sha256');
  for (const file of files) hash.update(`${path.basename(file)}\0${(await readFile(file, 'utf8')).replaceAll('\r\n', '\n')}\0`);
  return hash.digest('hex').slice(0, 16);
}

const stamp = (day: number, hour: number, minute: number, second = 0): string =>
  `2026:07:${String(day).padStart(2, '0')} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`;

/** An EXIF wall clock (`2026:07:18 09:05:00`) as the UTC instant the folder exporter files it under. */
const instantOf = (exifTime: string): Date => {
  const [date = '', time = ''] = exifTime.split(' ');
  return new Date(`${date.replaceAll(':', '-')}T${time}Z`);
};

async function setTime(file: string, exifTime: string): Promise<void> {
  const at = instantOf(exifTime);
  await utimes(file, at, at);
}

/** Gives each file the capture time `timeOf(i)` as an EXIF tag, then as its mtime (writing resets it). */
async function retime(files: readonly string[], timeOf: (i: number) => string, extra: Record<string, string | number> = {}): Promise<void> {
  await Promise.all(
    files.map(async (file, i) => {
      await getExiftool().write(file, { DateTimeOriginal: timeOf(i), ...extra }, WRITE);
      await setTime(file, timeOf(i));
    }),
  );
}

const CANON = { Make: 'Canon', Model: 'EOS R5' } as const;

/** 24 photos on 2026-07-18 and 2026-07-19: 14 on the first day, 10 on the second, 7 to 9 minutes apart. */
async function holidayPhotos(dir: string): Promise<string[]> {
  await mkdir(dir, { recursive: true });
  const made = await Promise.all(
    Array.from({ length: 24 }, async (_, i) => {
      const file = path.join(dir, `IMG_${String(i + 1).padStart(4, '0')}.JPG`);
      // The pattern in a hue of its own, so the thumbnails do not look like one picture 24 times.
      await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=1600x1200:rate=1', '-vf', `hue=h=${(i * 15) % 360}`, '-frames:v', '1', '-q:v', '3', file]);
      return file;
    }),
  );
  await retime(
    made,
    (i) => (i < 14 ? stamp(18, 9 + Math.floor(i / 5), (i % 5) * 8 + 5, i) : stamp(19, 10 + Math.floor((i - 14) / 5), ((i - 14) % 5) * 9 + 3, i)),
    { ...CANON, ...LANE_PLACE, FocalLength: 24 },
  );
  return made;
}

/** The RAW and JPEG pair of one shot. No RAW can be made, so the "RAW" is a JPEG under a RAW name, as the fixture cards do. */
async function rawPair(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const taken = stamp(19, 16, 40);
  const jpeg = path.join(dir, 'IMG_0025.JPG');
  const raw = path.join(dir, 'IMG_0025.CR3');
  await writeFile(jpeg, TINY_JPEG);
  await getExiftool().write(jpeg, { ...CANON, DateTimeOriginal: taken }, WRITE);
  await copyFile(jpeg, raw);
  // Not byte for byte the JPEG: identical content from one camera body is skipped as a duplicate (R545).
  await appendFile(raw, 'RAW stand-in');
  await Promise.all([setTime(jpeg, taken), setTime(raw, taken)]);
}

async function holidayExtras(root: string): Promise<void> {
  const [apple, threeDs, video, audio] = ['102APPLE', '103_3DS', '104VIDEO', '105AUDIO'].map((d) => path.join(root, 'DCIM', d));
  const heic = await makeHeic(apple!, HEICS.plain);
  const heicName = path.join(apple!, 'IMG_0026.HEIC');
  await rename(heic, heicName);
  await getExiftool().write(heicName, { Make: 'Apple', Model: 'iPhone 15', DateTimeOriginal: stamp(18, 18, 20) }, WRITE);
  await setTime(heicName, stamp(18, 18, 20));
  const mpo = path.join(threeDs!, 'HNI_0001.MPO');
  await writeMpo(mpo);
  await setTime(mpo, stamp(19, 12, 15));
  const clips = [
    ['h264', 'MVI_0001.MP4', stamp(18, 11, 30)],
    ['hevc10', 'MVI_0002.MP4', stamp(19, 15, 10)],
  ] as const;
  await Promise.all(
    clips.map(async ([name, target, taken]) => {
      const made = await makeClip(video!, name);
      await rename(made, path.join(video!, target));
      await setTime(path.join(video!, target), taken);
    }),
  );
  // A voice memo: three seconds of a tone as AAC, an iPhone's Voice Memos file.
  await mkdir(audio!, { recursive: true });
  const memo = path.join(audio!, 'VOICE_0001.m4a');
  await ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=330:duration=3', '-c:a', 'aac', '-metadata', 'creation_time=2026-07-18T18:45:00Z', memo]);
  await setTime(memo, stamp(18, 18, 45));
}

async function buildHoliday(root: string): Promise<void> {
  const dcim = path.join(root, 'DCIM');
  await holidayPhotos(path.join(dcim, '100CANON'));
  await rawPair(path.join(dcim, '101RAW'));
  await holidayExtras(root);
}

/** The bracket, panorama, focus and interval sets, each retimed into an hour of its own (2026-07-19). */
async function buildBrackets(root: string): Promise<void> {
  const [bracket, pano, focus, interval] = ['100BRKT', '101PANO', '102FOCUS', '103INTV'].map((d) => path.join(root, 'DCIM', d));
  await Promise.all([
    (async () => {
      const files = await makeBracket(bracket!, { startAt: 1, second: 30 });
      // The bracket carries `.jpeg` and the panorama `.JPG`: the instances in demo/settings.json take one each, so a set is never another's.
      const renamed = files.map((file) => file.replace(/\.JPG$/, '.jpeg'));
      await Promise.all(files.map((file, i) => rename(file, renamed[i]!)));
      await retime(renamed, () => stamp(19, 11, 0, 30));
    })(),
    (async () => {
      const made = await makePanorama(pano!, { frames: 3, startAt: 11 });
      await retime(made.files, (i) => stamp(19, 12, 0, i));
    })(),
    (async () => {
      const made = await makeFocusBracket(focus!, { frames: 4 });
      const renamed = made.files.map((file) => file.replace(/\.JPG$/, '.jpeg'));
      await Promise.all(made.files.map((file, i) => rename(file, renamed[i]!)));
      await retime(renamed, (i) => stamp(19, 13, 0, 7 + i));
    })(),
    (async () => {
      const frames = await makeFrames(interval!, 30, { width: 320, height: 240 });
      const renamed = frames.map((frame) => path.join(path.dirname(frame), path.basename(frame).replace(/^IMG_/, 'DSC_')));
      await Promise.all(frames.map((frame, i) => rename(frame, renamed[i]!)));
      await retime(renamed, (i) => stamp(19, 15, 0, i * 2), { Make: 'Nikon', Model: 'Z 6' });
    })(),
  ]);
}

const BUILDERS: Record<DemoCardName, (root: string) => Promise<void>> = { holiday: buildHoliday, brackets: buildBrackets };

/** Builds the named demo cards into `<out>/<name>`, replacing what is there. Needs ffmpeg, heif-enc and exiftool. */
export async function buildDemoCards(out: string, names: readonly DemoCardName[] = DEMO_CARD_NAMES): Promise<void> {
  for (const name of names) {
    const dir = path.join(out, name);
    await rm(dir, { recursive: true, force: true }); // NOSONAR the cards are made one after the other: they share the lane's CPU
    await mkdir(dir, { recursive: true }); // NOSONAR
    console.error(`demo card ${name}: building`);
    await BUILDERS[name](dir); // NOSONAR
  }
}

/** The card folders under `root` (names only). */
export async function builtCards(root: string): Promise<string[]> {
  try {
    return (await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}
