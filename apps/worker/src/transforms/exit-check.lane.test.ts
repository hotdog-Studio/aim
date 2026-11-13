import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportResults, jobFiles, jobLog, jobs } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import { currentPlatform } from '@aim/core/platform';
import type { Transformer, TransformerType } from '@aim/core/plugins';
import {
  HEICS,
  LANE_PLACE,
  makeBracket,
  makeClip,
  makeFocusBracket,
  makeFrames,
  makeHeic,
  makePanorama,
  scenePng,
  writeMpo,
} from '../../../../test/helpers/transform-media.ts';
import { makeWicHeic } from '../../../../test/helpers/heic-fixtures.ts';
import { startWorker } from '../../test/harness.ts';
import type { TestWorker } from '../../test/harness.ts';
import { tree } from '../../test/helpers/tree.ts';
import { endExiftool, getExiftool } from '../dates.ts';
import { commandExists } from '../sys.ts';
import { decoderKindFor } from './heif-decode.ts';

/**
 * The Sprint 14 exit check (Task 130, R540): one card built by the lane's own tools, every built-in transform enabled once,
 * one real worker and one job, and each variant must come out exactly once with every original kept. It runs where the tools are
 * (`corepack pnpm preflight:linux` installs them and fails loudly without them) and the whole block is skipped, as one, on a box
 * without them. Nothing is committed: the card is generated in the worker's fake-device folder.
 *
 * What the card holds, and what keeps the sets apart (every group transform sees every photo, so a set that looks like another's
 * kind must not be mistaken for it). Each set is retimed into an hour of its own (the bracket 11:00, the panorama 12:00, the focus
 * bracket 13:00, the interval frames 15:00, the PNG the next morning), so no gap, camera or extension of one set can ever reach
 * another; the instances' extensions and gaps below are a second line of defence, not the only one (ledger 130):
 * - videos: an HEVC clip, an AVCHD `.MTS` and a Motion-JPEG `.AVI` -> a `proxy` each.
 * - a 3DS-style MPO -> a `jpeg` (its left eye); an iPhone-style HEIC -> a `jpeg`.
 * - a PNG (the only `.png`) that the share copy and the metadata stamp are limited to -> `share` and `stamped`.
 * - a bracket of three exposures, one second, Canon, named `.jpeg`: the only files with an exposure compensation -> `hdr`. The
 *   lane cannot make a RAW, so this is the JPEG bracket alone (the lone-RAW path is not exercised here).
 * - an overlapping sequence of three frames one second apart (Canon, `.JPG`) -> `panorama`; the instance takes `.JPG` only and a
 *   gap of one second.
 * - a focus bracket of four frames (OM-1, `.jpeg`) -> `stacked`; the instance takes `.jpeg` only and needs four files.
 * - thirty interval frames two seconds apart (Nikon) -> `timelapse`; no other set has 24 files.
 * - no RAW: the dng transform runs with nothing to convert and must make no `dng` variant (its pass-through).
 */
// restic is the Restic exporter's tool, not a transform's: it is listed so the smoke check below also holds for every tool the image carries (R534, R598).
// The HEIC tools are the image's (Linux): where the transform decodes with the built-in decoder (Windows, macOS) it needs none, and the card's
// HEIC is a committed file the Windows HEIF encoder wrote (with the same camera tags), not one heif-enc makes.
const TOOLS_DECODE = decoderKindFor(currentPlatform()) === 'tools';
const HEIC_TOOLS = TOOLS_DECODE ? (['heif-convert', 'heif-enc'] as const) : ([] as const);
const NEEDED = ['ffmpeg', ...HEIC_TOOLS, 'dnglab', 'align_image_stack', 'enfuse', 'enblend', 'pto_gen', 'restic'] as const;
const MISSING = (await Promise.all(NEEDED.map(async (tool) => ((await commandExists(tool)) ? undefined : tool)))).filter((tool) => tool !== undefined);
const READY = MISSING.length === 0;
const SKIPPED_NOTE = READY ? '' : ' (skipped: this machine lacks ' + MISSING.join(', ') + '; it runs in the Linux lane)';

/**
 * The names `scripts/smoke.mjs` checks for the tools above (ledger 130: derived, not a second list). A tool that stands for or
 * brings others is spelled out: ffprobe ships with ffmpeg; `pano_modify` stands for hugin-tools (pto_gen, cpfind, cpclean,
 * autooptimiser and hugin_executor are in the same package); `heif-enc` only builds the lane's HEICs and is not in the image.
 */
const SMOKE_BY_TOOL: Readonly<Record<string, readonly string[]>> = { ffmpeg: ['ffmpeg', 'ffprobe'], pto_gen: ['pano_modify'], 'heif-enc': [] };
const SMOKE_NAMES = NEEDED.flatMap((tool) => SMOKE_BY_TOOL[tool] ?? [tool]);

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const CARD = 'exitcard';
const VOLUME = `fake-${CARD}`;
const JOB_MS = 15 * 60_000;

/** `2026:05:01 hh:mm:ss`, the way EXIF writes a wall clock. */
const stamp = (hour: number, minute: number, second: number, day = 1): string =>
  `2026:05:${String(day).padStart(2, '0')} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`;

const RENAMED_FRAME = /^IMG_/;

/** Gives file `i` of a set the capture time `hour`:00:`secondOf(i)`, so each set sits in an hour of its own. */
async function retime(files: readonly string[], hour: number, secondOf: (i: number) => number): Promise<void> {
  await Promise.all(files.map((file, i) => getExiftool().write(file, { DateTimeOriginal: stamp(hour, 0, secondOf(i)) }, { writeArgs: ['-overwrite_original'] })));
}

/** The card, under `<fakeDir>/exitcard/DCIM`; returns nothing, the worker's first poll sees it. */
async function buildCard(fakeDir: string): Promise<void> {
  const dcim = path.join(fakeDir, CARD, 'DCIM');
  const [video, photos, heic, bracket, pano, interval, focus] = ['100VIDEO', '101PHOTO', '102HEIC', '103BRKT', '104PANO', '105INTV', '106FOCUS'].map((d) => path.join(dcim, d));
  await mkdir(photos!, { recursive: true });
  const write = { writeArgs: ['-overwrite_original'] };
  const exiftool = getExiftool();
  await Promise.all([
    makeClip(video!, 'hevc10'),
    makeClip(video!, 'avchd'),
    makeClip(video!, 'mjpeg'),
    writeMpo(path.join(photos!, '3DS_0001.MPO')),
    TOOLS_DECODE ? makeHeic(heic!, HEICS.plain) : makeWicHeic(heic!, 'exifRotated', HEICS.plain.file),
    (async () => {
      const files = await makeBracket(bracket!, { startAt: 1, second: 30 });
      const renamed = files.map((file) => file.replace(/\.JPG$/, '.jpeg'));
      await Promise.all(files.map((file, i) => rename(file, renamed[i]!)));
      // The three exposures keep one shared second: the fallback that forms a bracket needs it.
      await retime(renamed, 11, () => 30);
    })(),
    (async () => {
      const made = await makePanorama(pano!, { frames: 3, startAt: 11 });
      await retime(made.files, 12, (i) => i);
    })(),
    (async () => {
      const png = path.join(photos!, 'SHARE_0001.png');
      await writeFile(png, scenePng(8));
      await exiftool.write(png, { Make: 'Fujifilm', Model: 'X-T5', DateTimeOriginal: stamp(9, 0, 0, 2), ...LANE_PLACE }, write);
    })(),
    (async () => {
      const frames = await makeFrames(interval!, 30, { width: 160, height: 120 });
      await Promise.all(
        frames.map(async (frame, i) => {
          const renamed = path.join(path.dirname(frame), path.basename(frame).replace(RENAMED_FRAME, 'TL_'));
          await rename(frame, renamed);
          await exiftool.write(renamed, { Make: 'Nikon', Model: 'Z 6', DateTimeOriginal: stamp(15, 0, i * 2) }, write);
        }),
      );
    })(),
    (async () => {
      const made = await makeFocusBracket(focus!, { frames: 4 });
      const renamed = made.files.map((file) => file.replace(/\.JPG$/, '.jpeg'));
      await Promise.all(made.files.map((file, i) => rename(file, renamed[i]!)));
      await retime(renamed, 13, (i) => 7 + i);
    })(),
  ]);
}

/** The ten built-ins, each once, in pipeline order: single files first, the group types last (they form groups of originals). */
const TRANSFORMS = [
  { id: 'proxy', type: 'video', name: 'Video proxy', apply_to: { kinds: ['video'] } },
  { id: 'heif', type: 'heif', name: 'HEIC to JPEG', apply_to: { kinds: ['photo'] } },
  { id: 'preview', type: 'preview-jpeg', name: 'RAW and MPO to JPEG', apply_to: { kinds: ['photo'] } },
  // The share copy and the stamp take the one PNG: every other photo is a JPEG or a group member.
  { id: 'share', type: 'share', name: 'Share copy', apply_to: { kinds: ['photo'], extensions: ['png'] } },
  { id: 'stamp', type: 'metadata', name: 'Metadata stamp', apply_to: { kinds: ['photo'], extensions: ['png'] }, config: { write: 'copy', artist: 'AIM lane', copyright: '(c) 2026 AIM lane' } },
  { id: 'dng', type: 'dng', name: 'DNG', apply_to: { kinds: ['photo'] } },
  { id: 'timelapse', type: 'timelapse', name: 'Timelapse', apply_to: { kinds: ['photo'] } },
  { id: 'hdr', type: 'hdr', name: 'HDR merge', apply_to: { kinds: ['photo'] } },
  { id: 'panorama', type: 'panorama', name: 'Panorama', apply_to: { kinds: ['photo'], extensions: ['jpg'] }, group: { max_gap_s: 1 } },
  { id: 'focus', type: 'focus-stack', name: 'Focus stacking', apply_to: { kinds: ['photo'], extensions: ['jpeg'] }, group: { by: 'sequence', max_gap_s: 3, min_files: 4 } },
];

/** Every variant that must come out, once, and the file whose row it sits on: `<variant> <- <relpath>`, sorted. */
const EXPECTED = [
  'proxy <- DCIM/100VIDEO/hevc10.mp4',
  'proxy <- DCIM/100VIDEO/avchd.MTS',
  'proxy <- DCIM/100VIDEO/mjpeg.AVI',
  'jpeg <- DCIM/101PHOTO/3DS_0001.MPO',
  'jpeg <- DCIM/102HEIC/plain.heic',
  'share <- DCIM/101PHOTO/SHARE_0001.png',
  'stamped <- DCIM/101PHOTO/SHARE_0001.png',
  'timelapse <- DCIM/105INTV/TL_0001.JPG',
  'hdr <- DCIM/103BRKT/IMG_0001.jpeg',
  'panorama <- DCIM/104PANO/IMG_0011.JPG',
  'stacked <- DCIM/106FOCUS/P0001.jpeg',
].sort((a, b) => a.localeCompare(b));

/** The originals of the card: three clips, the MPO, the HEIC, the PNG, the bracket, the panorama, the interval frames and the focus frames. */
const ORIGINALS = 3 + 1 + 1 + 1 + 3 + 3 + 30 + 4;

/** A stored location is `<variant>:<path>` for a derived file and a plain path for an original. */
const VARIANT_PREFIX = /^([a-z0-9_-]+):/;

/** Times each instance's transform calls (the stage drives them one at a time, so the sum is its wall time in the transform). */
function timed(type: TransformerType, spent: Map<string, number>): TransformerType {
  return {
    ...type,
    create: (instanceId, config) => {
      const inner = type.create(instanceId, config);
      const transformer: Transformer = {
        ...inner,
        async *transform(files, ctx) {
          const started = performance.now();
          try {
            yield* inner.transform(files, ctx);
          } finally {
            spent.set(instanceId, (spent.get(instanceId) ?? 0) + performance.now() - started);
          }
        },
      };
      return transformer;
    },
  };
}

describe.skipIf(!READY)(
  `the Sprint 14 exit check: every built-in transform once over a lane-built card${SKIPPED_NOTE}`,
  { timeout: JOB_MS },
  () => {
    let worker: TestWorker;
    let job: JobRow;
    const spent = new Map<string, number>();
    let wallMs = 0;

    beforeAll(async () => {
      worker = await startWorker({ prepare: buildCard });
      for (const [typeId, type] of worker.plugins.transformers) worker.plugins.transformers.set(typeId, timed(type, spent));
      await worker.waitFor((s) => s.devices.some((d) => d.id === VOLUME && d.state === 'waiting'), 30_000);
      worker.writeSettings({
        version: 1,
        general: { auto_import: false, thumbnails: false },
        exporters: [
          { id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0, config: { root: path.join(worker.configDir, 'nas'), folder_template: '{variant|default:originals}' } },
        ],
        transforms: TRANSFORMS.map((t) => ({ enabled: true, keep_original: true, ...t })),
      });
      const started = performance.now();
      const id = await worker.queue.enqueue(VOLUME, 'manual', {});
      await worker.queue.drain();
      wallMs = performance.now() - started;
      job = worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
    }, JOB_MS);

    afterAll(async () => {
      try {
        await worker?.stop();
      } finally {
        await endExiftool();
      }
    });

    const logOf = (): string =>
      worker.db.select().from(jobLog).where(eq(jobLog.job_id, job.id)).all().map((r) => `${r.level}: ${r.line}`).join('\n');
    const rows = () => worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, job.id)).all();
    const results = () => worker.db.select().from(exportResults).where(eq(exportResults.job_id, job.id)).all();

    it('imports the whole card without a failure', () => {
      expect(job, logOf()).toMatchObject({ status: 'success', message: null, files_failed: 0 });
    });

    it('gives each variant exactly once, on the row of its source', () => {
      const relpathOf = new Map(rows().map((r) => [r.id, r.relpath]));
      const made = results()
        .map((r) => ({ variant: VARIANT_PREFIX.exec(r.location ?? '')?.[1], source: relpathOf.get(r.file_rowid!), status: r.status }))
        .filter((r) => r.variant !== undefined)
        .map((r) => `${r.variant} <- ${r.source}` + (r.status === 'done' ? '' : ' (' + r.status + ')'))
        .sort((a, b) => a.localeCompare(b));
      expect(made, logOf()).toEqual(EXPECTED);
    });

    it('keeps every original, done, in the folder', async () => {
      const files = rows();
      expect(files).toHaveLength(ORIGINALS);
      expect(files.filter((f) => f.status !== 'imported').map((f) => `${f.relpath}: ${f.status}`)).toEqual([]);
      const originals = results().filter((r) => VARIANT_PREFIX.exec(r.location ?? '') === null);
      expect(originals.filter((r) => r.status !== 'done')).toEqual([]);
      expect(originals).toHaveLength(ORIGINALS);
      const root = path.join(worker.configDir, 'nas');
      const kept = (await tree(root)).filter((p) => p.startsWith('originals/'));
      expect(kept).toHaveLength(ORIGINALS);
    });

    it('writes every variant to disk, not empty', async () => {
      const variants = results().flatMap((r) => {
        const variant = VARIANT_PREFIX.exec(r.location ?? '')?.[1];
        return variant === undefined ? [] : [{ variant, file: r.location!.slice(variant.length + 1) }];
      });
      const sizes = await Promise.all(variants.map(async (v) => ({ ...v, size: existsSync(v.file) ? (await stat(v.file)).size : -1 })));
      expect(sizes.filter((v) => v.size <= 0)).toEqual([]);
      expect(sizes).toHaveLength(EXPECTED.length);
    });

    it('makes no DNG without a RAW, the dng transform running over the card and passing it through', () => {
      // It ran (the timing wrapper saw its calls: a transform that never started would also "make no DNG"), found no RAW and said
      // nothing: no `dng` variant, no dnglab line, no failure of its own (ledger 130).
      expect(spent.has('dng')).toBe(true);
      expect(results().filter((r) => r.location?.startsWith('dng:'))).toEqual([]);
      expect(logOf()).not.toMatch(/dnglab|Transform "DNG"/);
    });

    it('reports the time each transform took', () => {
      const lines = [...spent].map(([id, ms]) => `  ${id.padEnd(10)} ${(ms / 1000).toFixed(1)} s`);
      console.info(`exit check: one job over ${ORIGINALS} originals took ${(wallMs / 1000).toFixed(1)} s; time inside each transform:\n${lines.join('\n')}`);
      expect([...spent.keys()].sort((a, b) => a.localeCompare(b))).toEqual(TRANSFORMS.map((t) => t.id).sort((a, b) => a.localeCompare(b)));
    });

    it('has a smoke check for every tool the image holds for a transform', () => {
      const smoke = readFileSync(path.join(ROOT, 'scripts', 'smoke.mjs'), 'utf8');
      const checked = new Set([...smoke.matchAll(/^\s{2}\['([a-z_-]{1,30})', \[/gm)].map((m) => m[1]));
      for (const tool of SMOKE_NAMES) expect(checked.has(tool), `scripts/smoke.mjs has no check for ${tool}`).toBe(true);
    });
  },
);
