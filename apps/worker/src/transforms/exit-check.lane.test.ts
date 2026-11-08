import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportResults, jobFiles, jobLog, jobs } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { Transformer, TransformerType } from '@aim/core/plugins';
import {
  HEICS,
  makeBracket,
  makeClip,
  makeFocusBracket,
  makeFrames,
  makeHeic,
  makePanorama,
  scenePng,
  writeMpo,
} from '../../../../test/helpers/transform-media.ts';
import { startWorker } from '../../test/harness.ts';
import type { TestWorker } from '../../test/harness.ts';
import { tree } from '../../test/helpers/tree.ts';
import { endExiftool, getExiftool } from '../dates.ts';
import { commandExists } from '../sys.ts';

/**
 * The Sprint 14 exit check (Task 130, R540): one card built by the lane's own tools, every built-in transform enabled once,
 * one real worker and one job, and each variant must come out exactly once with every original kept. It runs where the tools are
 * (`corepack pnpm preflight:linux` installs them and fails loudly without them) and the whole block is skipped, as one, on a box
 * without them. Nothing is committed: the card is generated in the worker's fake-device folder.
 *
 * What the card holds, and what keeps the sets apart (every group transform sees every photo, so a set that looks like another's
 * kind must not be mistaken for it):
 * - videos: an HEVC clip, an AVCHD `.MTS` and a Motion-JPEG `.AVI` -> a `proxy` each.
 * - a 3DS-style MPO -> a `jpeg` (its left eye); an iPhone-style HEIC -> a `jpeg`.
 * - a PNG (the only `.png`) that the share copy and the metadata stamp are limited to -> `share` and `stamped`.
 * - a bracket of three exposures, one second, Canon, named `.jpeg`: the only files with an exposure compensation -> `hdr`. The
 *   lane cannot make a RAW, so this is the JPEG bracket alone (the lone-RAW path is not exercised here).
 * - an overlapping sequence of three frames one second apart (Canon, `.JPG`) -> `panorama`; the instance takes `.JPG` only and a
 *   gap of one second, so the bracket (`.jpeg`) and the interval frames (two seconds apart) are never part of its groups.
 * - a focus bracket of four frames (OM-1, `.jpeg`) -> `stacked`; the instance takes `.jpeg` only and needs four files, so the
 *   three-file bracket (one second, gap 0) is never one of its groups.
 * - thirty interval frames two seconds apart (Nikon, hours later than the rest) -> `timelapse`; no other set has 24 files.
 * - no RAW: the dng transform runs with nothing to convert and must make no `dng` variant (its pass-through).
 */
const NEEDED = ['ffmpeg', 'heif-convert', 'heif-enc', 'dnglab', 'align_image_stack', 'enfuse', 'enblend', 'pto_gen'] as const;
const MISSING = (await Promise.all(NEEDED.map(async (tool) => ((await commandExists(tool)) ? undefined : tool)))).filter((tool) => tool !== undefined);
const READY = MISSING.length === 0;

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const CARD = 'exitcard';
const VOLUME = `fake-${CARD}`;
const JOB_MS = 15 * 60_000;

/** `2026:05:01 hh:mm:ss`, the way EXIF writes a wall clock. */
const stamp = (hour: number, minute: number, second: number, day = 1): string =>
  `2026:05:${String(day).padStart(2, '0')} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`;

const RENAMED_FRAME = /^IMG_/;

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
    makeHeic(heic!, HEICS.plain),
    (async () => {
      const files = await makeBracket(bracket!, { startAt: 1, second: 30 });
      await Promise.all(files.map((file) => rename(file, file.replace(/\.JPG$/, '.jpeg'))));
    })(),
    makePanorama(pano!, { frames: 3, startAt: 11 }),
    (async () => {
      const png = path.join(photos!, 'SHARE_0001.png');
      await writeFile(png, scenePng(8));
      await exiftool.write(png, { Make: 'Fujifilm', Model: 'X-T5', DateTimeOriginal: stamp(9, 0, 0, 2), GPSLatitude: 52.52, GPSLongitude: 13.405 }, write);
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
      await Promise.all(made.files.map((file) => rename(file, file.replace(/\.JPG$/, '.jpeg'))));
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
  `the Sprint 14 exit check: every built-in transform once over a lane-built card${READY ? '' : ` (skipped: this machine lacks ${MISSING.join(', ')}; it runs in the Linux lane)`}`,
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
      await worker?.stop();
      await endExiftool();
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
        .map((r) => `${r.variant} <- ${r.source}${r.status === 'done' ? '' : ` (${r.status})`}`)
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

    it('makes no DNG without a RAW, the dng transform passing the card through', () => {
      const dng = results().filter((r) => r.location?.startsWith('dng:'));
      expect(dng).toEqual([]);
      expect(logOf()).not.toMatch(/Transform "DNG"/);
    });

    it('reports the time each transform took', () => {
      const lines = [...spent].map(([id, ms]) => `  ${id.padEnd(10)} ${(ms / 1000).toFixed(1)} s`);
      console.info(`exit check: one job over ${ORIGINALS} originals took ${(wallMs / 1000).toFixed(1)} s; time inside each transform:\n${lines.join('\n')}`);
      expect([...spent.keys()].sort((a, b) => a.localeCompare(b))).toEqual(TRANSFORMS.map((t) => t.id).sort((a, b) => a.localeCompare(b)));
    });

    it('has a smoke check for every tool the image holds for a transform', () => {
      const smoke = readFileSync(path.join(ROOT, 'scripts', 'smoke.mjs'), 'utf8');
      const checked = new Set([...smoke.matchAll(/^\s{2}\['([a-z_-]{1,30})', \[/gm)].map((m) => m[1]));
      // pano_modify stands for hugin-tools (pto_gen, cpfind, cpclean, autooptimiser, hugin_executor ship in the same package).
      for (const tool of ['ffmpeg', 'ffprobe', 'heif-convert', 'align_image_stack', 'enfuse', 'pano_modify', 'enblend', 'dnglab']) {
        expect(checked.has(tool), `scripts/smoke.mjs has no check for ${tool}`).toBe(true);
      }
    });
  },
);
