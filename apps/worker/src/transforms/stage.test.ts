import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { exportResults, importedFileExporters, importedFiles, jobFiles, jobLog, jobs } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { NotifyEvent } from '@aim/core/notifications';
import type { ExporterType, MediaFile, Transformer, TransformerType } from '@aim/core/plugins';
import { TransformInstanceSchema } from '@aim/core/settings';
import type { TransformInstance } from '@aim/core/settings';
import { copyCard, fixtureCard } from '../../../../test/helpers/cards.ts';
import { startWorker } from '../../test/harness.ts';
import type { TestWorker } from '../../test/harness.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { tree } from '../../test/helpers/tree.ts';
import { runImport } from '../importer.ts';
import { bytesOf } from '../importer/export.ts';
import { derivedPath } from './paths.ts';
import { CancelToken } from '../jobs.ts';
import { loadDropIns } from '../plugins/load.ts';
import { PluginRegistry } from '../plugins/registry.ts';
import { planRetry } from '../retry.ts';
import { appliesTo, runTransforms } from './stage.ts';

/** The drop-in fixtures: `proxy-transform.mjs` and `flaky-transform.mjs` among them. */
const PLUGINS = fileURLToPath(new URL('../../test/fixtures/plugins', import.meta.url));
const DCIM = 'DCIM/100MSDCF';

/** A transform instance as the settings parse it (apply_to and keep_original defaults filled in). */
const transform = (patch: Record<string, unknown>): TransformInstance =>
  TransformInstanceSchema.parse({ id: 'proxy', type: 'proxy-transform', name: 'Proxy', ...patch });

const SpelledConfig = z.object({ variant: z.string() });

/** Copies each file to `<stem>.copy<ext>` in the work dir under the variant its settings spell, as a drop-in may write it. */
const spelled: TransformerType<typeof SpelledConfig> = {
  pluginKind: 'transformer',
  typeId: 'spelled',
  displayName: 'Spelled',
  config: SpelledConfig,
  create: (_id, { variant }) => ({
    transform: async function* (files, ctx) {
      await mkdir(ctx.workDir, { recursive: true });
      for (const f of files) {
        const { name, ext } = path.parse(f.path);
        const copy = path.join(ctx.workDir, `${name}.copy${ext}`);
        await copyFile(f.path, copy);
        yield { path: copy, relpath: f.relpath, variant } as MediaFile;
      }
    },
  }),
};

describe('appliesTo', () => {
  const file = (relpath: string, kind: MediaFile['kind'], patch: Partial<MediaFile> = {}): MediaFile => ({
    path: `/card/${relpath}`,
    relpath,
    size: 1,
    mtime: 0,
    kind,
    fileRowId: 1,
    ...patch,
  });

  it('takes the kinds it lists, both by default', () => {
    const photos = transform({ apply_to: { kinds: ['photo'] } });
    expect(appliesTo(photos, file('A.JPG', 'photo'))).toBe(true);
    expect(appliesTo(photos, file('C.MP4', 'video'))).toBe(false);
    expect(appliesTo(transform({}), file('C.MP4', 'video'))).toBe(true);
  });

  it('takes audio only when it lists it: photos and videos are the default', () => {
    const take = file('FOLDER01/ZOOM0001.WAV', 'audio');
    expect([appliesTo(transform({}), take), appliesTo(transform({ apply_to: { kinds: ['audio'] } }), take)]).toEqual([false, true]);
  });

  it('takes only the extensions it lists, in any case, with or without the dot', () => {
    const raws = transform({ apply_to: { kinds: ['photo'], extensions: ['.ARW', 'dng'] } });
    expect(appliesTo(raws, file('DSC.arw', 'photo'))).toBe(true);
    expect(appliesTo(raws, file('X.DNG', 'photo'))).toBe(true);
    expect(appliesTo(raws, file('A.JPG', 'photo'))).toBe(false);
    expect(appliesTo(transform({ apply_to: { kinds: ['photo'], extensions: [] } }), file('A.JPG', 'photo'))).toBe(true);
  });

  it("reads a derived file's extension from its own path, whatever relpath its plugin gave it", () => {
    const still = file('C.MP4', 'photo', { path: '/work/1/C.still.jpg', derivedFrom: 'C.MP4', variant: 'still' });
    expect(appliesTo(transform({ apply_to: { kinds: ['photo'], extensions: ['jpg'] } }), still)).toBe(true);
    expect(appliesTo(transform({ apply_to: { kinds: ['photo', 'video'], extensions: ['mp4'] } }), still)).toBe(false);
  });
});

/**
 * A transform that writes `<stem>.xmp` in the work dir and yields it as the file's sidecar (R537), after the original. `missing`
 * yields a sidecar that was never written, `throws` fails after yielding one, `with-still` also derives a still.
 */
function sidecarMaker(typeId: string, mode: 'plain' | 'missing' | 'throws' | 'with-still' | 'own-folder' = 'plain'): TransformerType {
  return {
    pluginKind: 'transformer',
    typeId,
    displayName: typeId,
    config: z.object({}),
    create: () => ({
      transform: async function* (files, c) {
        await mkdir(c.workDir, { recursive: true });
        for (const f of files) {
          yield f;
          // `own-folder`: this instance's own folder, so two instances' `<stem>.xmp` are two files.
          const xmp = path.join(c.workDir, mode === 'own-folder' ? typeId : '', `${path.parse(f.path).name}.xmp`);
          await mkdir(path.dirname(xmp), { recursive: true });
          if (mode !== 'missing') await writeFile(xmp, '<x:xmpmeta/>');
          yield { path: xmp, role: 'sidecar' };
          if (mode === 'throws') throw new Error('stamp failed');
          if (mode === 'with-still') {
            const out = path.join(c.workDir, `${path.parse(f.path).name}.still.jpg`);
            await writeFile(out, 'jpg');
            yield { variant: 'still', relpath: f.relpath, path: out } as MediaFile;
          }
        }
      },
    }),
  };
}

describe('runTransforms', () => {
  const CONTENTS: Record<string, string> = { 'A.JPG': 'jpeg a', 'B.JPG': 'jpeg bb', 'C.MP4': 'mp4 clip c' };
  const TAKEN = { year: 2026, month: 10, day: 23, hour: 14, minute: 30, second: 1 };
  let registry: PluginRegistry;
  let card: string;
  let ctx: TestExportContext;
  let workDir: string;

  /** Two photos and a clip with a sidecar, rows 1 to 3, as the dates phase leaves them. */
  function cardFiles(): MediaFile[] {
    const at = (name: string, fileRowId: number, kind: MediaFile['kind']): MediaFile => ({
      path: path.join(card, name),
      relpath: `${DCIM}/${name}`,
      size: CONTENTS[name]!.length,
      mtime: 1_761_229_801_000,
      kind,
      fileRowId,
      taken: TAKEN,
      taken_at: '2026-10-23T14:30:01',
      camera: 'ILCE-7M4',
      make: 'Sony',
    });
    return [at('A.JPG', 1, 'photo'), at('B.JPG', 2, 'photo'), { ...at('C.MP4', 3, 'video'), sidecars: [`${DCIM}/C.XML`] }];
  }

  /**
   * Writes a 3-byte JPEG still of each file as the `still` variant; `shape` gives the rest of
   * what it yields (by default its source's relpath, as the fixtures do).
   */
  const still = (
    typeId: string,
    shape: (f: MediaFile) => Partial<MediaFile> = (f) => ({ relpath: f.relpath }),
  ): TransformerType => ({
    pluginKind: 'transformer',
    typeId,
    displayName: typeId,
    config: z.object({}),
    create: () => ({
      transform: async function* (files, c) {
        await mkdir(c.workDir, { recursive: true });
        for (const f of files) {
          const out = path.join(c.workDir, `${path.parse(f.path).name}.still.jpg`);
          await writeFile(out, 'jpg');
          yield { variant: 'still', ...shape(f), path: out } as MediaFile;
        }
      },
    }),
  });

  beforeAll(async () => {
    registry = new PluginRegistry();
    await loadDropIns(PLUGINS, registry);
    registry.register(still('still'));
    registry.register(
      still('dated-still', (f) => ({ relpath: f.relpath, taken_at: '2001-02-03T04:05:06', camera: 'Still cam', mtime: 5 })),
    );
    registry.register(still('nameless-still', (f) => ({ relpath: f.relpath, variant: undefined })));
    // `{ ...file, path, variant }`: the source's size, sidecars and relpath come along.
    registry.register(still('spread-still', (f) => ({ ...f })));
    registry.register(still('named-still', () => ({ relpath: 'Stills/C-frame.jpg' })));
    registry.register(spelled);
    registry.register({
      pluginKind: 'transformer',
      typeId: 'sized',
      displayName: 'Sized',
      config: z.object({ width: z.number() }),
      create: () => ({ transform: async function* () {} }),
    });
    registry.register({
      pluginKind: 'transformer',
      typeId: 'broken-create',
      displayName: 'Broken create',
      config: z.object({}),
      create: () => {
        throw new Error('no codec');
      },
    });
    registry.register({
      pluginKind: 'transformer',
      typeId: 'cancelled-mid-file',
      displayName: 'Cancelled mid-file',
      config: z.object({}),
      create: () => ({
        // The job is cancelled while the plugin works on its first file, and its work aborts.
        transform: async function* (_files, c) {
          (c as TestExportContext).cancel();
          yield* [];
          throw new Error('This operation was aborted');
        },
      }),
    });
    registry.register({
      pluginKind: 'transformer',
      typeId: 'meddler',
      displayName: 'Meddler',
      config: z.object({}),
      create: () => ({
        // Writes into the file it was handed, nested values included, and derives nothing.
        transform: async function* ([f]) {
          f!.path = '/elsewhere';
          f!.sidecars?.push('DCIM/extra.XMP');
          if (f!.taken !== undefined) f!.taken.year = 1999;
          yield* [];
        },
      }),
    });
    registry.register(sidecarMaker('stamp'));
    registry.register(sidecarMaker('stamp-missing', 'missing'));
    registry.register(sidecarMaker('stamp-throws', 'throws'));
    registry.register(sidecarMaker('stamp-and-still', 'with-still'));
    registry.register(sidecarMaker('stamp-one', 'own-folder'));
    registry.register(sidecarMaker('stamp-two', 'own-folder'));
  });

  beforeEach(async () => {
    card = await mkdtemp(path.join(tmpdir(), 'aim-stage-'));
    await Promise.all(Object.entries(CONTENTS).map(([name, body]) => writeFile(path.join(card, name), body)));
    ctx = makeTestContext();
    // A work dir that does not exist yet, as for a directory session: a transform that needs one creates it.
    workDir = path.join(ctx.workDir, 'job');
    ctx.workDir = workDir;
  });

  afterEach(async () => {
    await ctx.cleanup();
    await rm(card, { recursive: true, force: true });
  });

  it('hands back the same array, without touching the work dir, when no enabled transform applies', async () => {
    const files = cardFiles();
    const none = [[], [transform({ enabled: false })], [transform({ apply_to: { kinds: ['photo'], extensions: ['mp4'] } })]];
    for (const instances of none) {
      const out = await runTransforms(instances, registry, files, ctx);
      expect(out).toEqual({ files, failures: [], broken: [] });
      expect(out.files).toBe(files);
    }
    expect(existsSync(workDir)).toBe(false);
  });

  it('adds a proxy of the clip in the work dir, derived from it on its row; the photos pass through untouched', async () => {
    const files = cardFiles();
    const before = structuredClone(files);
    const out = await runTransforms([transform({ apply_to: { kinds: ['video'] } })], registry, files, ctx);

    expect(out.failures).toEqual([]);
    // The fixture yields the clip back as well: that is the original, not a second file (R125).
    expect(out.files).toHaveLength(4);
    out.files.slice(0, 3).forEach((f, i) => expect(f).toBe(files[i]));
    expect(files).toEqual(before);
    const proxy = out.files[3]!;
    expect(proxy).toMatchObject({
      path: path.join(workDir, 'C.proxy.mp4'),
      relpath: `${DCIM}/C.MP4`,
      variant: 'proxy',
      derivedFrom: `${DCIM}/C.MP4`,
      fileRowId: 3,
      kind: 'video',
    });
    expect(await readFile(proxy.path, 'utf8')).toBe(CONTENTS['C.MP4']);
  });

  it("gives a derived file its source's dates and camera unless it has its own, its own size and kind, no sidecars", async () => {
    // From a plugin that names only its path and relpath, and from one that spreads its source in.
    for (const type of ['still', 'spread-still']) {
      // The clip carries the hashes its original job recorded, as in a retry, and where it was read from (DO5).
      const files = cardFiles();
      Object.assign(files[2]!, { checksum: 'c'.repeat(32), sha1: 's'.repeat(40), sourcePath: files[2]!.path, cameraProxy: `${DCIM}/C.LRV` });
      const out = await runTransforms(
        [transform({ id: 'still', type, apply_to: { kinds: ['video'] } })],
        registry,
        files,
        ctx,
      );
      const derived = out.files[3]!;
      expect(derived).toMatchObject({ taken: TAKEN, taken_at: '2026-10-23T14:30:01', camera: 'ILCE-7M4', make: 'Sony' });
      // The clip is 10 bytes with a sidecar and hashes; the still is 3 bytes with none of them.
      expect(derived).toMatchObject({ mtime: 1_761_229_801_000, size: 3, kind: 'photo' });
      expect(derived.sidecars).toBeUndefined();
      expect(derived.cameraProxy).toBeUndefined();
      expect(derived.sourcePath).toBeUndefined();
      expect(derived.checksum).toBeUndefined();
      expect(derived.sha1).toBeUndefined();
      // R140: the clip's relpath with the still's own extension, so `{filename}` names a JPEG.
      expect(derived.relpath).toBe(`${DCIM}/C.jpg`);
      expect(ctx.render('{filename}', derived)).toBe('C.jpg');
    }

    const named = await runTransforms(
      [transform({ id: 'named', type: 'named-still', apply_to: { kinds: ['video'] } })],
      registry,
      cardFiles(),
      ctx,
    );
    expect(named.files[3]).toMatchObject({ relpath: 'Stills/C-frame.jpg', derivedFrom: `${DCIM}/C.MP4` });

    const own = await runTransforms(
      [transform({ id: 'dated', type: 'dated-still', apply_to: { kinds: ['video'] } })],
      registry,
      cardFiles(),
      ctx,
    );
    expect(own.files[3]).toMatchObject({ taken_at: '2001-02-03T04:05:06', camera: 'Still cam', make: 'Sony', mtime: 5 });
    // Its own capture time comes whole: the source's `taken` would win over its `taken_at` in the tokens.
    expect(own.files[3]!.taken).toBeUndefined();
  });

  it('names a derived file without a variant after its instance, warning once per instance (R138)', async () => {
    const out = await runTransforms(
      [transform({ id: 'stills', type: 'nameless-still', name: 'Stills' })],
      registry,
      cardFiles(),
      ctx,
    );
    const derived = out.files.filter((f) => f.derivedFrom !== undefined);
    expect(derived.map((f) => [path.basename(f.path), f.variant])).toEqual([
      ['A.still.jpg', 'stills'],
      ['B.still.jpg', 'stills'],
      ['C.still.jpg', 'stills'],
    ]);
    expect(ctx.logs).toEqual(['warn: Transform "Stills" (stills) gave a derived file no variant; using "stills"']);
  });

  it("makes that variant a plain token of the instance's id: lower case, any other run of characters a dash (R138, R144)", async () => {
    const out = await runTransforms(
      [transform({ id: 'Stills 2.0', type: 'nameless-still', name: 'Stills' })],
      registry,
      cardFiles(),
      ctx,
    );
    const variants = out.files.filter((f) => f.derivedFrom !== undefined).map((f) => f.variant);
    expect(variants).toEqual(['stills-2-0', 'stills-2-0', 'stills-2-0']);
    for (const variant of variants) expect(variant).toMatch(/^[a-z0-9_-]+$/);
    expect(ctx.logs).toEqual(['warn: Transform "Stills" (Stills 2.0) gave a derived file no variant; using "stills-2-0"']);
  });

  it("lower-cases a derived file's variant (R144)", async () => {
    const out = await runTransforms(
      [transform({ id: 'spelled', type: 'spelled', apply_to: { kinds: ['video'] }, config: { variant: 'Proxy_HD-2' } })],
      registry,
      cardFiles(),
      ctx,
    );
    expect(out.failures).toEqual([]);
    expect(out.files.map((f) => [path.basename(f.path), f.variant])).toEqual([
      ['A.JPG', undefined],
      ['B.JPG', undefined],
      ['C.MP4', undefined],
      ['C.copy.MP4', 'proxy_hd-2'],
    ]);
  });

  it.each(['my proxy', 'proxy:hd', '../proxy', 'prøxy'])(
    'fails the file whose derived file has the variant %j, no plain token; its original flows on (R144)',
    async (variant) => {
      const files = cardFiles();
      const out = await runTransforms(
        [transform({ id: 'spelled', type: 'spelled', apply_to: { kinds: ['video'] }, config: { variant } })],
        registry,
        files,
        ctx,
      );
      expect(out.failures).toEqual([{ relpath: `${DCIM}/C.MP4`, instance: 'spelled', error: `invalid variant "${variant}"` }]);
      expect(out.files).toEqual(files);
    },
  );

  it('drops the clip for its proxy when keep_original is off', async () => {
    const out = await runTransforms(
      [transform({ apply_to: { kinds: ['video'] }, keep_original: false })],
      registry,
      cardFiles(),
      ctx,
    );
    expect(out.files.map((f) => [path.basename(f.path), f.variant, f.fileRowId])).toEqual([
      ['A.JPG', undefined, 1],
      ['B.JPG', undefined, 2],
      ['C.proxy.mp4', 'proxy', 3],
    ]);
  });

  it('keeps the original of the file the transform failed for, records the failure and goes on with the rest', async () => {
    const files = cardFiles();
    const out = await runTransforms(
      [transform({ id: 'flaky', type: 'flaky-transform', name: 'Flaky', keep_original: false })],
      registry,
      files,
      ctx,
    );
    expect(out.failures).toEqual([
      { relpath: `${DCIM}/A.JPG`, instance: 'flaky', error: `flaky: gave up on ${DCIM}/A.JPG` },
    ]);
    expect(out.broken).toEqual([]);
    // keep_original off drops an original only for a derived file: the failed one stays.
    expect(out.files[0]).toBe(files[0]);
    expect(out.files.slice(1).map((f) => [path.basename(f.path), f.variant, f.derivedFrom, f.fileRowId])).toEqual([
      ['B.flaky.JPG', 'flaky', `${DCIM}/B.JPG`, 2],
      ['C.flaky.MP4', 'flaky', `${DCIM}/C.MP4`, 3],
    ]);
  });

  it.each([
    ['a type no plugin provides', { type: 'ghost' }, 'Unknown transformer type "ghost"'],
    ['settings its type refuses', { type: 'sized' }, expect.stringMatching(/^Invalid settings: width: /)],
    ['a create() that throws', { type: 'broken-create' }, 'no codec'],
  ])('fails every file it applies to and reports the instance for %s; the originals flow on (R126)', async (_case, patch, error) => {
    const files = cardFiles();
    const out = await runTransforms([transform({ ...patch, apply_to: { kinds: ['photo'] } })], registry, files, ctx);
    expect(out.files).toEqual(files);
    expect(out.failures).toEqual([
      { relpath: `${DCIM}/A.JPG`, instance: 'proxy', error },
      { relpath: `${DCIM}/B.JPG`, instance: 'proxy', error },
    ]);
    expect(out.broken).toEqual([{ instance: 'proxy', error }]);
    expect(existsSync(workDir)).toBe(false);
  });

  it('stops between files once the job is cancelled, leaving the rest as they were', async () => {
    // The stage reports each file as it starts on it; the context cancels after the first report.
    const cancelling = makeTestContext({ cancelAfter: 1 });
    cancelling.workDir = path.join(cancelling.workDir, 'job');
    try {
      const out = await runTransforms([transform({})], registry, cardFiles(), cancelling);
      expect(out.files.map((f) => [path.basename(f.path), f.variant])).toEqual([
        ['A.JPG', undefined],
        ['A.proxy.mp4', 'proxy'],
        ['B.JPG', undefined],
        ['C.MP4', undefined],
      ]);
      expect(cancelling.progressCalls).toEqual([[0, `${DCIM}/A.JPG`]]);
    } finally {
      await cancelling.cleanup();
    }
  });

  it('records no failure for a file whose transform aborts once the job is cancelled: that is the cancel', async () => {
    const files = cardFiles();
    const out = await runTransforms([transform({ id: 'cut', type: 'cancelled-mid-file' })], registry, files, ctx);
    expect(out).toEqual({ files, failures: [], broken: [] });
  });

  it('hands each plugin its own copy of the file, so writing into it, nested values included, changes nothing', async () => {
    const files = cardFiles();
    const before = structuredClone(files);
    const out = await runTransforms([transform({ id: 'meddler', type: 'meddler' })], registry, files, ctx);

    expect(out.failures).toEqual([]);
    out.files.forEach((f, i) => expect(f).toBe(files[i]));
    expect(files).toEqual(before);
  });

  it('hands a single-file transform the other originals of its shot as sameShot, and none to a lone file or a group (R686)', async () => {
    const seen = new Map<string, string[] | undefined>();
    const key = (f: MediaFile): string => (f.variant === undefined ? f.relpath : `${f.relpath}|${f.variant}`);
    registry.register({
      pluginKind: 'transformer',
      typeId: 'same-shot-reader',
      displayName: 'Same shot reader',
      config: z.object({}),
      create: () => ({
        transform: async function* (files, c) {
          yield* files;
          seen.set(key(files[0]!), c.sameShot?.map((f) => f.relpath));
        },
      }),
    });
    const base = cardFiles();
    const at = (relpath: string, fileRowId: number, patch: Partial<MediaFile> = {}): MediaFile => ({ ...base[0]!, relpath, path: path.join(card, 'A.JPG'), fileRowId, ...patch });
    const files = [at(`${DCIM}/A.JPG`, 1), at(`${DCIM}/A.NEF`, 2), at(`${DCIM}/B.JPG`, 3), at(`${DCIM}/a.heic`, 4), at('DCIM/101MSDCF/A.JPG', 5)];
    const out = await runTransforms([transform({ id: 'same-shot-reader', type: 'same-shot-reader', apply_to: { kinds: ['photo'] } })], registry, files, ctx);
    expect(out.failures).toEqual([]);
    expect(Object.fromEntries(seen)).toEqual({
      [`${DCIM}/A.JPG`]: [`${DCIM}/A.NEF`, `${DCIM}/a.heic`],
      [`${DCIM}/A.NEF`]: [`${DCIM}/A.JPG`, `${DCIM}/a.heic`],
      [`${DCIM}/B.JPG`]: [],
      [`${DCIM}/a.heic`]: [`${DCIM}/A.JPG`, `${DCIM}/A.NEF`],
      'DCIM/101MSDCF/A.JPG': [],
    });
  });

  it('gives a derived file the originals of its shot but its own source, and a copy of each (R686)', async () => {
    const seen = new Map<string, string[] | undefined>();
    let twin: MediaFile | undefined;
    registry.register({
      pluginKind: 'transformer',
      typeId: 'same-shot-copier',
      displayName: 'Same shot copier',
      config: z.object({}),
      create: () => ({
        transform: async function* (files, c) {
          yield* files;
          seen.set(files[0]!.variant === undefined ? files[0]!.relpath : `${files[0]!.relpath}|${files[0]!.variant}`, c.sameShot?.map((f) => f.relpath));
          twin = c.sameShot?.[0];
          if (twin !== undefined) twin.relpath = 'meddled';
        },
      }),
    });
    const base = cardFiles()[0]!;
    const files = [{ ...base, relpath: `${DCIM}/A.JPG`, fileRowId: 1 }, { ...base, relpath: `${DCIM}/A.NEF`, fileRowId: 2 }];
    const instances = [
      transform({ id: 'still', type: 'still', apply_to: { kinds: ['photo'], extensions: ['jpg'] } }),
      transform({ id: 'same-shot-copier', type: 'same-shot-copier', apply_to: { kinds: ['photo'], extensions: ['jpg'] } }),
    ];
    const out = await runTransforms(instances, registry, files, ctx);
    expect(out.failures).toEqual([]);
    // The still of A.JPG sits beside A.JPG; its shot-mate is the NEF, never its own source.
    expect(seen.get(`${DCIM}/A.JPG|still`)).toEqual([`${DCIM}/A.NEF`]);
    expect(seen.get(`${DCIM}/A.JPG`)).toEqual([`${DCIM}/A.NEF`]);
    expect(files.map((f) => f.relpath)).toEqual([`${DCIM}/A.JPG`, `${DCIM}/A.NEF`]);
    expect(twin?.relpath).toBe('meddled');
  });

  it('matches a derived file to its shot by its parent\'s relpath, though the plugin named the derived file anything (R695 c)', async () => {
    const seen = new Map<string, string[] | undefined>();
    registry.register(still('renamed-still', () => ({ relpath: `${DCIM}/elsewhere/renamed.jpg` })));
    registry.register({
      pluginKind: 'transformer',
      typeId: 'same-shot-watcher',
      displayName: 'Same shot watcher',
      config: z.object({}),
      create: () => ({
        transform: async function* (files, c) {
          yield* files;
          seen.set(`${files[0]!.relpath}|${files[0]!.variant ?? ''}`, c.sameShot?.map((f) => f.relpath));
        },
      }),
    });
    const base = cardFiles()[0]!;
    const files = [{ ...base, relpath: `${DCIM}/A.JPG`, fileRowId: 1 }, { ...base, relpath: `${DCIM}/A.NEF`, fileRowId: 2 }];
    const instances = [
      transform({ id: 'renamed-still', type: 'renamed-still', apply_to: { kinds: ['photo'], extensions: ['jpg'] } }),
      transform({ id: 'same-shot-watcher', type: 'same-shot-watcher', apply_to: { kinds: ['photo'], extensions: ['jpg'] } }),
    ];
    const out = await runTransforms(instances, registry, files, ctx);
    expect(out.failures).toEqual([]);
    expect(out.files.map((f) => f.relpath)).toContain(`${DCIM}/elsewhere/renamed.jpg`);
    // The renamed still lives in another folder and under another name, but it came from A.JPG: its shot-mate is the NEF.
    expect(seen.get(`${DCIM}/elsewhere/renamed.jpg|still`)).toEqual([`${DCIM}/A.NEF`]);
    expect(seen.get(`${DCIM}/A.JPG|`)).toEqual([`${DCIM}/A.NEF`]);
  });

  /**
   * Three instances over A.JPG + A.NEF: `one` derives a file named `firstRelpath`, `two` derives from everything it is given (the
   * original and `one`'s file), and `watch` records the same-shot relpaths of every file it is called with, keyed `relpath|variant`.
   */
  async function shotsAfterTwoHops(tag: string, firstRelpath: string, dropInTwo = false): Promise<Record<string, string[] | undefined>> {
    const seen = new Map<string, string[] | undefined>();
    const hop = (typeId: string, relpathOf: (out: string, f: MediaFile) => string): TransformerType => ({
      pluginKind: 'transformer',
      typeId,
      displayName: typeId,
      config: z.object({}),
      create: () => ({
        transform: async function* (files, c) {
          await mkdir(c.workDir, { recursive: true });
          for (const f of files) {
            const out = path.join(c.workDir, `${path.parse(f.path).name}.${typeId}.jpg`);
            await writeFile(out, 'jpg');
            yield { variant: typeId, relpath: relpathOf(out, f), path: out } as MediaFile;
          }
        },
      }),
    });
    registry.register(hop(`one-${tag}`, () => firstRelpath));
    registry.register(hop(`two-${tag}`, (out) => `${DCIM}/third/${path.basename(out)}`));
    registry.register({
      pluginKind: 'transformer',
      typeId: `watch-${tag}`,
      displayName: 'Hop watch',
      config: z.object({}),
      create: () => ({
        transform: async function* (files, c) {
          yield* files;
          seen.set(`${files[0]!.relpath}|${files[0]!.variant ?? ''}`, c.sameShot?.map((f) => f.relpath));
        },
      }),
    });
    const base = cardFiles()[0]!;
    const files = [{ ...base, relpath: `${DCIM}/A.JPG`, fileRowId: 1 }, { ...base, relpath: `${DCIM}/A.NEF`, fileRowId: 2 }];
    const onJpg = { kinds: ['photo' as const], extensions: ['jpg'] };
    const out = await runTransforms(
      [`one-${tag}`, `two-${tag}`, `watch-${tag}`].map((id) => transform({ id, type: id, apply_to: onJpg, keep_original: !(dropInTwo && id.startsWith('two')) })),
      registry,
      files,
      ctx,
    );
    expect(out.failures).toEqual([]);
    return Object.fromEntries(seen);
  }

  it('gives a derived-of-derived file the twins of its ROOT original, though the intermediate is named anything (R731)', async () => {
    const seen = await shotsAfterTwoHops('renamed', `${DCIM}/elsewhere/renamed.jpg`);
    // `two` derived from the renamed file `one` made: its parent is a derived file no original shares a stem with.
    expect(seen[`${DCIM}/third/A.one-renamed.two-renamed.jpg|two-renamed`]).toEqual([`${DCIM}/A.NEF`]);
    expect(seen[`${DCIM}/third/A.two-renamed.jpg|two-renamed`]).toEqual([`${DCIM}/A.NEF`]);
    expect(seen[`${DCIM}/elsewhere/renamed.jpg|one-renamed`]).toEqual([`${DCIM}/A.NEF`]);
  });

  it('never lists a file\'s own root original as its twin, whatever stem an intermediate has (R731)', async () => {
    const seen = await shotsAfterTwoHops('stem', `${DCIM}/A.png`);
    // The intermediate shares A's stem; the derived file behind it came from A.JPG, which is its source and not a twin.
    expect(seen[`${DCIM}/third/A.one-stem.two-stem.jpg|two-stem`]).toEqual([`${DCIM}/A.NEF`]);
    expect(seen[`${DCIM}/A.png|one-stem`]).toEqual([`${DCIM}/A.NEF`]);
    expect(seen[`${DCIM}/A.JPG|`]).toEqual([`${DCIM}/A.NEF`]);
  });

  it('keeps the chain to the root when an instance in between drops the intermediate (keep_original off, R731)', async () => {
    const renamed = await shotsAfterTwoHops('drop-renamed', `${DCIM}/elsewhere/renamed.jpg`, true);
    // `two` replaced `one`'s renamed file (and A.JPG) with its own derived files; the one behind the renamed file is still A's.
    expect(renamed[`${DCIM}/third/A.one-drop-renamed.two-drop-renamed.jpg|two-drop-renamed`]).toEqual([`${DCIM}/A.NEF`]);
    const sameStem = await shotsAfterTwoHops('drop-stem', `${DCIM}/A.png`, true);
    // ... and a dropped intermediate that shares A's stem still does not make A.JPG a twin of the file behind it.
    expect(sameStem[`${DCIM}/third/A.one-drop-stem.two-drop-stem.jpg|two-drop-stem`]).toEqual([`${DCIM}/A.NEF`]);
  });

  it('leaves sameShot off the call of a grouped type', async () => {
    let said: unknown = 'unset';
    registry.register({
      pluginKind: 'transformer',
      typeId: 'same-shot-grouped',
      displayName: 'Same shot grouped',
      config: z.object({}),
      groups: { by: 'sequence', min_files: 2 },
      create: () => ({
        transform: async function* (files, c) {
          yield* files;
          said = c.sameShot;
        },
      }),
    });
    const base = cardFiles();
    await runTransforms([transform({ id: 'same-shot-grouped', type: 'same-shot-grouped', apply_to: { kinds: ['photo'] } })], registry, [base[0]!, base[1]!], ctx);
    expect(said).toBeUndefined();
  });

  it('names the variant of a derived file a later transform failed for', async () => {
    const out = await runTransforms(
      [
        transform({ apply_to: { kinds: ['video'] }, keep_original: false }),
        transform({ id: 'flaky', type: 'flaky-transform', name: 'Flaky', apply_to: { kinds: ['video'] } }),
      ],
      registry,
      cardFiles(),
      ctx,
    );
    // The clip was dropped for its proxy, the only video the flaky transform is given.
    expect(out.failures).toEqual([
      { relpath: `${DCIM}/C.MP4`, variant: 'proxy', instance: 'flaky', error: `flaky: gave up on ${DCIM}/C.MP4` },
    ]);
    expect(out.files.map((f) => [path.basename(f.path), f.variant])).toEqual([
      ['A.JPG', undefined],
      ['B.JPG', undefined],
      ['C.proxy.mp4', 'proxy'],
    ]);
  });

  it('runs the transforms in order, a later one taking the files an earlier one derived', async () => {
    const out = await runTransforms(
      [
        transform({ apply_to: { kinds: ['video'] } }),
        transform({ id: 'flaky', type: 'flaky-transform', name: 'Flaky', apply_to: { kinds: ['video'] } }),
      ],
      registry,
      cardFiles(),
      ctx,
    );
    // The flaky transform gives up on the clip, the first video it is given, and copies the clip's proxy.
    expect(out.failures).toEqual([
      { relpath: `${DCIM}/C.MP4`, instance: 'flaky', error: `flaky: gave up on ${DCIM}/C.MP4` },
    ]);
    expect(out.files.map((f) => [path.basename(f.path), f.variant, f.derivedFrom, f.fileRowId])).toEqual([
      ['A.JPG', undefined, undefined, 1],
      ['B.JPG', undefined, undefined, 2],
      ['C.MP4', undefined, undefined, 3],
      ['C.proxy.mp4', 'proxy', `${DCIM}/C.MP4`, 3],
      ['C.proxy.flaky.mp4', 'flaky', `${DCIM}/C.MP4`, 3],
    ]);
  });

  describe('a sidecar output (R537)', () => {
    const stamp = (patch: Record<string, unknown> = {}): TransformInstance =>
      transform({ id: 'stamp', type: 'stamp', name: 'Stamp', apply_to: { kinds: ['photo'] }, ...patch });

    it("records the sidecar on its source's derivedSidecars and nowhere as media", async () => {
      const files = cardFiles();
      const out = await runTransforms([stamp()], registry, files, ctx);
      expect(out.failures).toEqual([]);
      // The same three files, the same objects: no derived `.xmp` photo, and no `variant` named after the instance.
      expect(out.files).toHaveLength(3);
      out.files.forEach((f, i) => expect(f).toBe(files[i]));
      expect(files[0]!.derivedSidecars).toEqual([path.join(workDir, 'A.xmp')]);
      expect(files[1]!.derivedSidecars).toEqual([path.join(workDir, 'B.xmp')]);
      expect(files[2]!.derivedSidecars).toBeUndefined();
      expect(out.files.some((f) => f.derivedFrom !== undefined || f.variant !== undefined)).toBe(false);
    });

    it('counts the bytes of a sidecar in the files the exporters get', async () => {
      const files = cardFiles();
      expect(bytesOf(files)).toBe(files.reduce((sum, f) => sum + f.size, 0));
      await runTransforms([stamp()], registry, files, ctx);
      // Two photos stamped with `<x:xmpmeta/>`, 12 bytes each.
      expect(bytesOf(files)).toBe(files.reduce((sum, f) => sum + f.size, 0) + 24);
    });

    it('keeps the original with keep_original off when only sidecars came back', async () => {
      const files = cardFiles();
      const out = await runTransforms([stamp({ keep_original: false })], registry, files, ctx);
      expect(out.files).toHaveLength(3);
      expect(out.files[0]).toBe(files[0]);
      expect(files[0]!.derivedSidecars).toHaveLength(1);
    });

    it('drops the original with keep_original off when a derived file also came back, and still sidecars the original', async () => {
      const files = cardFiles();
      const out = await runTransforms(
        [stamp({ id: 'both', type: 'stamp-and-still', keep_original: false })],
        registry,
        files,
        ctx,
      );
      expect(out.files.map((f) => path.basename(f.path))).toEqual(['A.still.jpg', 'B.still.jpg', 'C.MP4']);
      expect(files[0]!.derivedSidecars).toEqual([path.join(workDir, 'A.xmp')]);
      // The still is media; the sidecar is not, and the still has none of its own.
      expect(out.files[0]!.derivedSidecars).toBeUndefined();
    });

    it('replaces a same-named card sidecar, whatever the case, and leaves the others', async () => {
      const files = cardFiles();
      files[0]!.sidecars = [`${DCIM}/a.XMP`, `${DCIM}/A.THM`];
      files[1]!.sidecars = [`${DCIM}/B.THM`];
      await runTransforms([stamp()], registry, files, ctx);
      expect(files[0]!.sidecars).toEqual([`${DCIM}/A.THM`]);
      expect(files[0]!.derivedSidecars).toEqual([path.join(workDir, 'A.xmp')]);
      expect(files[1]!.sidecars).toEqual([`${DCIM}/B.THM`]);
      // The card's file the sidecar replaced is remembered, so an exporter knows one is owed (D48, D56); a file with none replaced has the field unset.
      expect(files[0]!.replacedSidecars).toEqual([`${DCIM}/a.XMP`]);
      expect(files[1]!.replacedSidecars).toBeUndefined();
    });

    it('does not list a sidecar twice when the transform runs again over the same file', async () => {
      const files = cardFiles();
      await runTransforms([stamp()], registry, files, ctx);
      await runTransforms([stamp()], registry, files, ctx);
      expect(files[0]!.derivedSidecars).toEqual([path.join(workDir, 'A.xmp')]);
    });

    it('fails the file whose sidecar does not exist, attaching nothing, and carries on with the others', async () => {
      const files = cardFiles();
      const out = await runTransforms([stamp({ id: 'gone', type: 'stamp-missing' })], registry, files, ctx);
      expect(out.failures.map((f) => [f.relpath, f.instance])).toEqual([
        [`${DCIM}/A.JPG`, 'gone'],
        [`${DCIM}/B.JPG`, 'gone'],
      ]);
      expect(out.failures[0]!.error).toMatch(/ENOENT|no such file/i);
      expect(files.every((f) => f.derivedSidecars === undefined)).toBe(true);
      expect(out.files).toHaveLength(3);
    });

    it('attaches nothing from a file whose transform failed after yielding a sidecar', async () => {
      const files = cardFiles();
      const out = await runTransforms([stamp({ id: 'late', type: 'stamp-throws' })], registry, files, ctx);
      expect(out.failures.map((f) => f.error)).toEqual(['stamp failed', 'stamp failed']);
      expect(files[0]!.derivedSidecars).toBeUndefined();
    });

    it('keeps one sidecar per name when two instances make one: the later instance’s replaces the earlier’s', async () => {
      const files = cardFiles();
      await runTransforms([stamp({ id: 'one', type: 'stamp-one' }), stamp({ id: 'two', type: 'stamp-two' })], registry, files, ctx);
      expect(files[0]!.derivedSidecars).toEqual([path.join(workDir, 'stamp-two', 'A.xmp')]);
    });

    it('attaches the stamp of a later instance to the derived file it was given, and to the original it was given', async () => {
      const files = cardFiles();
      const out = await runTransforms(
        [transform({ id: 'still', type: 'still', name: 'Still', apply_to: { kinds: ['video'] } }), stamp()],
        registry,
        files,
        ctx,
      );
      const still = out.files.find((f) => f.variant === 'still')!;
      expect(still.derivedSidecars).toEqual([path.join(workDir, 'C.still.xmp')]);
      expect(files[0]!.derivedSidecars).toEqual([path.join(workDir, 'A.xmp')]);
      // The clip itself is not a photo: the stamp never saw it.
      expect(files[2]!.derivedSidecars).toBeUndefined();
    });
  });
});

describe('grouped transforms (R538)', () => {
  let ctx: TestExportContext;
  let dir: string;
  /** Each `transform` call of the merge types: the relpaths of the files it was given. */
  let calls: string[][];
  let registry: PluginRegistry;

  /**
   * A grouped type: yields every file it was given, then one `<first stem>.merged.jpg` in the work dir holding the files'
   * contents joined, the `merged` variant, as a timelapse or a pano would; `throws` fails the whole group after the originals.
   */
  const merge = (typeId: string, groups: TransformerType['groups'], mode: 'merge' | 'throws' | 'sidecar' = 'merge'): TransformerType => ({
    pluginKind: 'transformer',
    typeId,
    displayName: typeId,
    config: z.object({}),
    groups,
    create: () => ({
      transform: async function* (files, c) {
        calls.push(files.map((f) => f.relpath));
        await mkdir(c.workDir, { recursive: true });
        yield* files;
        if (mode === 'throws') throw new Error('merge failed');
        const out = path.join(c.workDir, `${path.parse(files[0]!.path).name}.merged.jpg`);
        await writeFile(out, (await Promise.all(files.map((f) => readFile(f.path, 'utf8')))).join('+'));
        yield { path: out, relpath: files[0]!.relpath, variant: 'merged' } as MediaFile;
        if (mode === 'sidecar') {
          const xmp = path.join(c.workDir, `${path.parse(files[0]!.path).name}.merged.xmp`);
          await writeFile(xmp, '<x:xmpmeta/>');
          yield { path: xmp, role: 'sidecar' };
        }
      },
    }),
  });

  /** A grouped type with the transform a test spells out. */
  const custom = (typeId: string, transform: Transformer['transform']): TransformerType => ({ ...merge(typeId, true), create: () => ({ transform }) });

  /** A photo captured `at` seconds after 14:30:00, on disk with its name (without the extension) as contents. */
  async function photo(name: string, at: number | undefined, patch: Partial<MediaFile> = {}): Promise<MediaFile> {
    const file = path.join(dir, name);
    await writeFile(file, name.split('.')[0]!);
    const taken = at === undefined ? undefined : { year: 2026, month: 10, day: 23, hour: 14, minute: 30 + Math.floor(at / 60), second: at % 60 };
    return {
      path: file,
      relpath: `${DCIM}/${name}`,
      size: name.length,
      mtime: 1_761_229_801_000,
      kind: 'photo',
      fileRowId: Number(/\d+/.exec(name)?.[0] ?? 0),
      ...(taken === undefined ? {} : { taken, taken_at: '2026-10-23T14:30:00' }),
      camera: 'ILCE-7M4',
      make: 'Sony',
      ...patch,
    };
  }

  /** Photos P<from>.., `every` seconds apart. */
  const run = (n: number, every = 1, from = 1): Promise<MediaFile[]> =>
    Promise.all(Array.from({ length: n }, (_, i) => photo(`P${from + i}.JPG`, (from + i - 1) * every)));

  /** A run hours later, so it is a group of its own. */
  const later = async (n: number, from: number): Promise<MediaFile[]> =>
    (await run(n, 1, from)).map((f) => ({ ...f, taken: { ...f.taken!, hour: 18 } }));

  const grouped = (patch: Record<string, unknown> = {}): TransformInstance => transform({ id: 'tl', type: 'merge', name: 'Merge', ...patch });
  const rel = (...ns: number[]): string[] => ns.map((n) => `${DCIM}/P${n}.JPG`);

  beforeAll(() => {
    registry = new PluginRegistry();
    registry.register(merge('merge', true));
    registry.register(merge('merge-auto', { by: 'sequence', min_files: 4 }));
    registry.register(merge('merge-throws', true, 'throws'));
    registry.register(merge('merge-sidecar', true, 'sidecar'));
    registry.register(custom('merge-nothing', async function* (f) { yield* f; }));
    // Uses only the JPEG members: it hands those back (its consumed set, R570) and leaves the others to the stage.
    registry.register(
      custom('merge-frames', async function* (f, c) {
        await mkdir(c.workDir, { recursive: true });
        yield* f.filter((x) => x.relpath.endsWith('.JPG'));
        const out = path.join(c.workDir, 'frames.merged.jpg');
        await writeFile(out, 'merged');
        yield { path: out, relpath: f[0]!.relpath, variant: 'merged' } as MediaFile;
      }),
    );
    registry.register(
      custom('merge-first-throws', async function* (f) {
        yield* f;
        if (f[0]!.relpath.endsWith('P1.JPG')) throw new Error('only the first');
      }),
    );
    registry.register(
      custom('merge-meddler', async function* (f) {
        for (const file of f) file.taken!.year = 1999;
        yield* [];
      }),
    );
    registry.register(
      custom('merge-cancel', async function* (f, c) {
        calls.push(f.map((x) => x.relpath));
        (c as TestExportContext).cancel();
        yield* [];
        throw new Error('This operation was aborted');
      }),
    );
    registry.register({
      pluginKind: 'transformer',
      typeId: 'single',
      displayName: 'Single',
      config: z.object({}),
      create: () => ({
        transform: async function* (files, c) {
          calls.push(files.map((f) => f.relpath));
          yield* files;
          await mkdir(c.workDir, { recursive: true });
          const out = path.join(c.workDir, `${path.parse(files[0]!.path).name}.single.jpg`);
          await writeFile(out, 'single');
          yield { path: out, relpath: files[0]!.relpath, variant: 'single' } as MediaFile;
        },
      }),
    });
  });

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'aim-stage-groups-'));
    ctx = makeTestContext();
    ctx.workDir = path.join(ctx.workDir, 'job');
    calls = [];
  });

  afterEach(async () => {
    await ctx.cleanup();
    await rm(dir, { recursive: true, force: true });
  });

  it('calls the transform once per group with the group in capture order, and puts the merged file on the first file’s row', async () => {
    // Listed out of order: capture time orders the group, not the input.
    const files = await run(4);
    const out = await runTransforms([grouped()], registry, [files[2]!, files[0]!, files[3]!, files[1]!], ctx);

    expect(calls).toEqual([rel(1, 2, 3, 4)]);
    expect(out.failures).toEqual([]);
    const merged = out.files.filter((f) => f.variant === 'merged');
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      path: path.join(ctx.workDir, 'P1.merged.jpg'),
      relpath: `${DCIM}/P1.JPG`,
      derivedFrom: `${DCIM}/P1.JPG`,
      fileRowId: 1,
      variant: 'merged',
      taken: files[0]!.taken,
      kind: 'photo',
    });
    expect(await readFile(merged[0]!.path, 'utf8')).toBe('P1+P2+P3+P4');
    // keep_original is on: every member goes on, the merged file follows the first.
    expect(out.files.map((f) => path.basename(f.path))).toEqual(['P3.JPG', 'P1.JPG', 'P1.merged.jpg', 'P4.JPG', 'P2.JPG']);
    expect(out.merged).toBeUndefined();
  });

  it('drops the members the merge replaces when keep_original is off, and names them with the merged file', async () => {
    const files = await run(4);
    const out = await runTransforms([grouped({ keep_original: false })], registry, files, ctx);

    expect(out.files.map((f) => [path.basename(f.path), f.fileRowId])).toEqual([['P1.merged.jpg', 1]]);
    expect(out.merged).toEqual(files.slice(1).map((member) => ({ member, row: 1, into: `${DCIM}/P1.JPG (merged)` })));
  });

  /** A RAW sharing the first JPEG's second, a clip a second after the last JPEG, and JPEGs P1..P3: the RAW+JPEG pair and a video in one run. */
  async function pairAndClip(rawName: string): Promise<{ raw: MediaFile; clip: MediaFile; jpegs: MediaFile[]; all: MediaFile[] }> {
    const jpegs = await run(3);
    const raw = await photo(rawName, 0, { fileRowId: 90 });
    const clip = await photo('V1.MP4', 3, { kind: 'video', fileRowId: 91 });
    return { raw, clip, jpegs, all: [raw, ...jpegs, clip] };
  }

  it('drops only the members the transform yielded under keep_original off: a RAW and a video it did not use flow on (R570)', async () => {
    // P0.CR3 sorts before P1.JPG in the same second, so the RAW opens the group: the merged file sits on its row.
    const { raw, clip, jpegs, all } = await pairAndClip('P0.CR3');
    const out = await runTransforms([grouped({ type: 'merge-frames', keep_original: false })], registry, all, ctx);

    expect(out.failures).toEqual([]);
    expect(out.files.map((f) => path.basename(f.path))).toEqual(['P0.CR3', 'frames.merged.jpg', 'V1.MP4']);
    expect(out.files[1]).toMatchObject({ fileRowId: raw.fileRowId, derivedFrom: raw.relpath, variant: 'merged' });
    // The three JPEGs were consumed; the RAW (unyielded, though first) and the clip were not.
    expect(out.merged!.map((m) => m.member)).toEqual(jpegs);
    expect(out.merged!.map((m) => m.member)).not.toContain(raw);
    expect(out.merged!.map((m) => m.member)).not.toContain(clip);
  });

  it('replaces the first member too when it is yielded, and still leaves the RAW and the clip', async () => {
    const { raw, clip, jpegs, all } = await pairAndClip('Q0.CR3');
    const out = await runTransforms([grouped({ type: 'merge-frames', keep_original: false })], registry, all, ctx);

    // Q0.CR3 shares the first JPEG's second but sorts after it, so a JPEG opens the group and its row takes the merge.
    expect(out.files.map((f) => path.basename(f.path))).toEqual(['Q0.CR3', 'frames.merged.jpg', 'V1.MP4']);
    expect(out.files[1]).toMatchObject({ fileRowId: jpegs[0]!.fileRowId });
    expect(out.merged!.map((m) => m.member)).toEqual(jpegs.slice(1));
    expect(out.files).toContain(raw);
    expect(out.files).toContain(clip);
  });

  it('keeps every member when keep_original is on, whichever the transform yielded', async () => {
    const { all } = await pairAndClip('P0.CR3');
    const out = await runTransforms([grouped({ type: 'merge-frames' })], registry, all, ctx);
    expect(out.files.filter((f) => f.variant === undefined)).toHaveLength(all.length);
    expect(out.merged).toBeUndefined();
  });

  it('keeps every member when keep_original is off but the group made nothing', async () => {
    const files = await run(3);
    const out = await runTransforms([grouped({ type: 'merge-nothing', keep_original: false })], registry, files, ctx);
    expect(out.files).toEqual(files);
    expect(out.merged).toBeUndefined();
  });

  it('fails every member of a group whose transform throws, and lets their originals flow on', async () => {
    const files = await run(3);
    const out = await runTransforms([grouped({ type: 'merge-throws', keep_original: false })], registry, files, ctx);

    expect(out.failures).toEqual(files.map((f) => ({ relpath: f.relpath, variant: undefined, instance: 'tl', error: 'merge failed' })));
    expect(out.files).toEqual(files);
    expect(out.merged).toBeUndefined();
  });

  it('fails only the group that threw: another group of the same instance still goes through', async () => {
    const files = [...(await run(3)), ...(await later(3, 101))];
    const out = await runTransforms([grouped({ type: 'merge-first-throws' })], registry, files, ctx);
    expect(out.failures.map((f) => f.relpath)).toEqual(rel(1, 2, 3));
    expect(out.files).toEqual(files);
  });

  it('passes files in no group through: a group below min_files dissolves and the transform is not called for it', async () => {
    const out = await runTransforms([grouped()], registry, [...(await run(2)), ...(await later(3, 101))], ctx);
    expect(calls).toEqual([rel(101, 102, 103)]);
    expect(out.files.map((f) => path.basename(f.path))).toEqual(['P1.JPG', 'P2.JPG', 'P101.JPG', 'P101.merged.jpg', 'P102.JPG', 'P103.JPG']);
  });

  it('forms no group over the files a retry exports as originals (O10): the grouped type is not called for them, a single-file type still is', async () => {
    const files = await run(4);
    const originalOnly = new Set(files.map((f) => f.fileRowId));
    const out = await runTransforms([grouped({ keep_original: false }), transform({ id: 'one', type: 'single', name: 'Single', keep_original: true })], registry, files, ctx, originalOnly);

    // The grouped instance replaced nothing and settled no member; the per-file one made a file of its own for each original.
    expect(out.merged).toBeUndefined();
    expect(out.failures).toEqual([]);
    expect(calls).toEqual(rel(1, 2, 3, 4).map((r) => [r]));
    expect(out.files.map((f) => path.basename(f.path))).toEqual(['P1.JPG', 'P1.single.jpg', 'P2.JPG', 'P2.single.jpg', 'P3.JPG', 'P3.single.jpg', 'P4.JPG', 'P4.single.jpg']);
  });

  it('keeps the other files of a retry in their group: only the original-only ones leave it', async () => {
    const files = [...(await run(3)), ...(await later(3, 101))];
    // The first run is a merged group's first file and members; the second run is ordinary retried files that formed a group (keep_original on).
    const out = await runTransforms([grouped()], registry, files, ctx, new Set(files.slice(0, 3).map((f) => f.fileRowId)));

    expect(calls).toEqual([rel(101, 102, 103)]);
    expect(out.files.map((f) => path.basename(f.path))).toEqual(['P1.JPG', 'P2.JPG', 'P3.JPG', 'P101.JPG', 'P101.merged.jpg', 'P102.JPG', 'P103.JPG']);
  });

  it('takes the type’s defaults, then the instance’s group settings over them', async () => {
    const files = await run(3);
    // merge-auto asks for 4 files: three do not form a group; the instance asks for 3.
    await runTransforms([grouped({ type: 'merge-auto' })], registry, files, ctx);
    expect(calls).toEqual([]);
    await runTransforms([grouped({ type: 'merge-auto', group: { min_files: 3 } })], registry, files, ctx);
    expect(calls).toEqual([rel(1, 2, 3)]);
  });

  it('forms its groups by sequence, folder and bracket as the instance says', async () => {
    const at = (n: number, patch: Partial<MediaFile>): Promise<MediaFile> => photo(`B${n}.JPG`, 0, { relpath: `DCIM/101/B${n}.JPG`, ...patch });
    const bracketed = await Promise.all([1, 2, 3].map((n) => at(n, { bracket: { kind: 'exposure', index: n, ev: n - 2 } })));
    const far = await photo('F1.JPG', 4000, { relpath: 'DCIM/101/F1.JPG' });
    const all = [...bracketed, far];
    const group = async (settings: Record<string, unknown>): Promise<string[][]> => {
      calls = [];
      await runTransforms([grouped({ group: settings })], registry, all, ctx);
      return calls;
    };
    expect(await group({ by: 'bracket' })).toEqual([bracketed.map((f) => f.relpath)]);
    expect(await group({ by: 'folder', min_files: 4 })).toEqual([all.map((f) => f.relpath)]);
    expect(await group({ by: 'sequence', max_gap_s: 5 })).toEqual([bracketed.map((f) => f.relpath)]);
  });

  it('forms an automatic gap from the median interval when no gap is set anywhere', async () => {
    const files = [...(await run(30, 10)), ...(await later(30, 31))];
    await runTransforms([grouped({ type: 'merge-auto', group: { min_files: 24 } })], registry, files, ctx);
    expect(calls.map((c) => c.length)).toEqual([30, 30]);
  });

  it('keeps cameras apart with same_camera on, and merges across them when it is off', async () => {
    const files = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => photo(`P${n}.JPG`, n - 1, { camera: n % 2 === 1 ? 'A' : 'B' })));
    await runTransforms([grouped()], registry, files, ctx);
    expect(calls).toEqual([rel(1, 3, 5), rel(2, 4, 6)]);
    calls = [];
    await runTransforms([grouped({ group: { same_camera: false } })], registry, files, ctx);
    expect(calls).toEqual([rel(1, 2, 3, 4, 5, 6)]);
  });

  it('never puts a derived file in a group: only what the instance applies to and no earlier instance made', async () => {
    const files = await run(3);
    const out = await runTransforms(
      [transform({ id: 'one', type: 'single', name: 'Single', apply_to: { kinds: ['photo'] } }), grouped()],
      registry,
      files,
      ctx,
    );
    // The single-file type ran once per file; the grouped one got the three originals, not the three `single` copies.
    expect(calls).toEqual([rel(1), rel(2), rel(3), rel(1, 2, 3)]);
    expect(out.files.filter((f) => f.variant === 'single')).toHaveLength(3);
    expect(out.files.filter((f) => f.variant === 'merged')).toHaveLength(1);
  });

  it('leaves a single-file type exactly as it was: one call per file, whatever group settings its instance carries', async () => {
    const files = await run(4);
    const out = await runTransforms([transform({ id: 'one', type: 'single', name: 'Single', group: { by: 'folder', min_files: 2 } })], registry, files, ctx);
    expect(calls).toEqual(files.map((f) => [f.relpath]));
    expect(out.files.filter((f) => f.variant === 'single')).toHaveLength(4);
  });

  it('hands the plugin copies of the group’s files, and reports progress at the first file', async () => {
    const files = await run(3);
    const before = structuredClone(files);
    await runTransforms([grouped({ type: 'merge-meddler' })], registry, files, ctx);
    expect(files).toEqual(before);
    expect(ctx.progressCalls).toEqual([[0, `${DCIM}/P1.JPG`]]);
  });

  it('lists each group in the job log', async () => {
    await runTransforms([grouped()], registry, await run(3), ctx);
    expect(ctx.logs).toEqual([`info: Transform "Merge" (tl): group of 3, ${DCIM}/P1.JPG to ${DCIM}/P3.JPG`]);
  });

  it('attaches a sidecar the group’s transform yields to the first file', async () => {
    const files = await run(3);
    const out = await runTransforms([grouped({ type: 'merge-sidecar' })], registry, files, ctx);
    expect(out.failures).toEqual([]);
    expect(files[0]!.derivedSidecars).toEqual([path.join(ctx.workDir, 'P1.merged.xmp')]);
    expect(files[1]!.derivedSidecars).toBeUndefined();
  });

  it('records no failure for a group whose transform aborts once the job is cancelled, and stops before the next group', async () => {
    const files = [...(await run(3)), ...(await later(3, 101))];
    const out = await runTransforms([grouped({ type: 'merge-cancel' })], registry, files, ctx);
    expect(out.failures).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(out.files).toEqual(files);
  });

  it('breaks the instance for an unknown type exactly as for a single-file one, failing every file it applies to', async () => {
    const out = await runTransforms([grouped({ type: 'no-such-type' })], registry, await run(3), ctx);
    expect(out.broken).toEqual([{ instance: 'tl', error: 'Unknown transformer type "no-such-type"' }]);
    expect(out.failures).toHaveLength(3);
  });
});

const BASIC_ORIGINALS = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.ARW', 'DSC00003.JPG', 'MOV00004.MP4'].map(
  (name) => `originals/${name}`,
);

describe('transforms through the worker', { timeout: 30_000 }, () => {
  const CARDS = [
    'proxy', 'dropped', 'flaky', 'ghost', 'clash', 'refused', 'phase', 'nameless', 'still', 'cased', 'spaced',
    'proxied-flaky', 'stills', 'cut', 'again', 'stamped', 'merged', 'merged-kept', 'merge-fails', 'merge-retry', 'merge-gone', 'merge-held',
  ];
  /** The card of the derived-chain case (R564), kept apart from the list above. */
  const CHAIN_CARDS = ['derived-chain'];
  let worker: TestWorker;
  /** What the recorder instance was given: each file as it reached it, and its row's status once reported. */
  const recorded: { bytesTotal: number; files: Array<{ variant?: string; path: string; row: string | null }> } = {
    bytesTotal: 0,
    files: [],
  };
  const phases: Array<string | null> = [];

  /** Reports every file done, after the folder instance before it made its local copies. */
  const recorder: ExporterType = {
    pluginKind: 'exporter',
    typeId: 'recorder',
    displayName: 'Recorder',
    config: z.object({}),
    create: () => ({
      validate: async () => [],
      export: async function* (files, ctx) {
        recorded.bytesTotal = ctx.bytesTotal;
        for (const file of files) {
          yield { file, status: 'done', location: 'rec' };
          // Resumed once the importer handled the result.
          const row = worker.db.select().from(jobFiles).where(eq(jobFiles.id, file.fileRowId)).get();
          recorded.files.push({ variant: file.variant, path: file.path, row: row?.status ?? null });
        }
      },
    }),
  };

  /** Reads the job's phase while it runs, and derives nothing. */
  const probe: TransformerType = {
    pluginKind: 'transformer',
    typeId: 'probe',
    displayName: 'Probe',
    config: z.object({}),
    create: () => ({
      transform: async function* (_files, ctx) {
        phases.push(worker.db.select().from(jobs).where(eq(jobs.id, ctx.jobId)).get()?.phase ?? null);
        yield* [];
      },
    }),
  };

  /** Copies each file to `<stem>.copy<ext>` in the work dir and names no variant. */
  const nameless: TransformerType = {
    pluginKind: 'transformer',
    typeId: 'nameless',
    displayName: 'Nameless',
    config: z.object({}),
    create: () => ({
      transform: async function* (files, ctx) {
        await mkdir(ctx.workDir, { recursive: true });
        for (const f of files) {
          const { name, ext } = path.parse(f.path);
          const copy = path.join(ctx.workDir, `${name}.copy${ext}`);
          await copyFile(f.path, copy);
          yield { path: copy, relpath: f.relpath } as MediaFile;
        }
      },
    }),
  };

  /** Writes a JPEG still of each file as the `still` variant, under its source's relpath as the fixtures do. */
  const jpegStill: TransformerType = {
    pluginKind: 'transformer',
    typeId: 'jpeg-still',
    displayName: 'JPEG still',
    config: z.object({}),
    create: () => ({
      transform: async function* (files, ctx) {
        await mkdir(ctx.workDir, { recursive: true });
        for (const f of files) {
          const still = path.join(ctx.workDir, `${path.parse(f.path).name}.still.jpg`);
          await writeFile(still, 'a jpeg still');
          yield { path: still, relpath: f.relpath, variant: 'still' } as MediaFile;
        }
      },
    }),
  };

  /** A grouped type: one `merged` JPEG per card folder of three or more files, holding the files' bytes joined; `fail` throws after it. */
  const merger = (typeId: string, fail = false): TransformerType => ({
    pluginKind: 'transformer',
    typeId,
    displayName: typeId,
    config: z.object({}),
    groups: { by: 'folder', min_files: 3 },
    create: () => ({
      transform: async function* (files, ctx) {
        yield* files;
        if (fail) throw new Error('merge failed');
        await mkdir(ctx.workDir, { recursive: true });
        const out = path.join(ctx.workDir, 'merged.jpg');
        await writeFile(out, Buffer.concat(await Promise.all(files.map((f) => readFile(f.path)))));
        // Named as the shipped mergers name theirs (`IMG_1.hdr.jpg`): the first file's stem, a suffix and the merged format's extension.
        yield { path: out, relpath: files[0]!.relpath.replace(/\.[^.]+$/, '.merged.jpg'), variant: 'merged' } as MediaFile;
      },
    }),
  });

  /** Writes two JPEG stills of each file, both the `still` variant, under relpaths of their own. */
  const twoStills: TransformerType = {
    pluginKind: 'transformer',
    typeId: 'two-stills',
    displayName: 'Two stills',
    config: z.object({}),
    create: () => ({
      transform: async function* (files, ctx) {
        await mkdir(ctx.workDir, { recursive: true });
        for (const f of files) {
          const { name } = path.parse(f.path);
          for (const n of [1, 2]) {
            const still = path.join(ctx.workDir, `${name}-${n}.jpg`);
            await writeFile(still, `still ${n}`);
            yield { path: still, relpath: `Stills/${name}-${n}.jpg`, variant: 'still' } as MediaFile;
          }
        }
      },
    }),
  };

  /**
   * A JPEG copy of each file, written where `derivedPath` puts it (R564) and named after the instance and the source's variant, so
   * a second instance handed the first's copy of a `.jpg` makes a copy of a copy of the same stem and extension.
   */
  const jpegCopier: TransformerType = {
    pluginKind: 'transformer',
    typeId: 'jpeg-copier',
    displayName: 'JPEG copier',
    config: z.object({}),
    create: (instanceId) => ({
      transform: async function* (files, ctx) {
        for (const f of files) {
          const out = derivedPath(ctx, 'jpeg-copier', instanceId, f, '.jpg');
          await mkdir(path.dirname(out), { recursive: true });
          await writeFile(out, `${instanceId}<-${f.variant ?? 'original'}`);
          yield { path: out, relpath: f.relpath, variant: [instanceId, f.variant].filter(Boolean).join('-') } as MediaFile;
        }
      },
    }),
  };

  /** A local copy that reports a copy of each file it was given (not the file itself), last file first. */
  const reverseCopier: ExporterType = {
    pluginKind: 'exporter',
    typeId: 'reverse-copier',
    displayName: 'Reverse copier',
    config: z.object({}),
    producesLocalCopy: true,
    create: () => ({
      validate: async () => [],
      export: async function* (files) {
        for (const file of [...files].reverse()) {
          const copy = path.posix.join('/copies', file.relpath);
          yield { file: { ...file, path: copy }, status: 'done', location: copy };
        }
      },
    }),
  };

  /** Each derived file as it reached this instance: `[relpath, path]`. */
  const derivedSeen: Array<[string, string]> = [];
  const derivedRecorder: ExporterType = {
    pluginKind: 'exporter',
    typeId: 'derived-recorder',
    displayName: 'Derived recorder',
    config: z.object({}),
    create: () => ({
      validate: async () => [],
      export: async function* (files) {
        for (const file of files) {
          if (file.derivedFrom !== undefined) derivedSeen.push([file.relpath, file.path]);
          yield { file, status: 'done', location: 'seen' };
        }
      },
    }),
  };

  /** Reports every original done and cancels its job on the first derived file, before any result for it. */
  const cutter: ExporterType = {
    pluginKind: 'exporter',
    typeId: 'cutter',
    displayName: 'Cutter',
    config: z.object({}),
    create: () => ({
      validate: async () => [],
      export: async function* (files, ctx) {
        for (const file of files) {
          if (file.derivedFrom !== undefined) {
            await worker.queue.cancel(ctx.jobId);
            return;
          }
          yield { file, status: 'done', location: 'cut' };
        }
      },
    }),
  };

  const filesOf = (jobId: number) => worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all();
  const clipOf = (jobId: number) => filesOf(jobId).find((f) => f.relpath === `${DCIM}/MOV00004.MP4`)!;
  const resultsOf = (jobId: number, rowId: number) =>
    worker.db
      .select()
      .from(exportResults)
      .where(eq(exportResults.file_rowid, rowId))
      .all()
      .filter((r) => r.job_id === jobId)
      .map((r) => [r.exporter_id, r.status, r.location]);
  const logOf = (jobId: number) =>
    worker.db.select().from(jobLog).where(eq(jobLog.job_id, jobId)).all().map((r) => `${r.level}: ${r.line}`);
  const workDirOf = (jobId: number) => path.join(worker.configDir, 'work', String(jobId));

  /** A folder instance laying files out under `{variant|default:originals}`. */
  const nas = (root: string, config: Record<string, unknown> = {}) => ({
    id: 'nas',
    type: 'folder',
    name: 'NAS',
    order: 0,
    config: { root, folder_template: '{variant|default:originals}', ...config },
  });

  /** Jobs are started by hand, so auto-import is off. */
  function configure(exporters: Array<Record<string, unknown>>, transforms: Array<Record<string, unknown>>): void {
    worker.writeSettings({
      version: 1,
      general: { auto_import: false, thumbnails: false },
      exporters: exporters.map((e) => ({ enabled: true, ...e })),
      transforms,
    });
  }

  /** An import that finds nothing leaves no job (Task w10empty): true when the job it was given is gone, with its rows. */
  async function findsNoJob(volumeId: string): Promise<boolean> {
    const id = await worker.queue.enqueue(volumeId, 'manual', {});
    await worker.queue.drain();
    return worker.db.select().from(jobs).where(eq(jobs.id, id)).get() === undefined && worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, id)).all().length === 0;
  }

  async function importCard(volumeId: string): Promise<JobRow> {
    const id = await worker.queue.enqueue(volumeId, 'manual', {});
    await worker.queue.drain();
    return worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
  }

  beforeAll(async () => {
    worker = await startWorker({
      prepare: async (fakeDir) => {
        const plugins = path.join(path.dirname(fakeDir), 'plugins');
        await mkdir(plugins);
        for (const name of ['proxy-transform.mjs', 'flaky-transform.mjs']) {
          await copyFile(path.join(PLUGINS, name), path.join(plugins, name));
        }
        for (const name of [...CARDS, ...CHAIN_CARDS]) await copyCard(fixtureCard('basic'), path.join(fakeDir, name));
        // The merge-retry card has a RAW beside its first JPEG (the same stem, other bytes), which is no member of the group.
        const raws = path.join(fakeDir, 'merge-retry', ...DCIM.split('/'));
        await writeFile(path.join(raws, 'DSC00001.ARW'), Buffer.concat([await readFile(path.join(raws, 'DSC00003.ARW')), Buffer.from([0])]));
      },
    });
    worker.plugins.register(recorder);
    worker.plugins.register(probe);
    worker.plugins.register(nameless);
    worker.plugins.register(jpegStill);
    worker.plugins.register(spelled);
    worker.plugins.register(twoStills);
    worker.plugins.register(reverseCopier);
    worker.plugins.register(derivedRecorder);
    worker.plugins.register(cutter);
    worker.plugins.register(jpegCopier);
    worker.plugins.register(sidecarMaker('stamp'));
    worker.plugins.register(merger('merger'));
    worker.plugins.register(merger('merger-fails', true));
    await worker.waitFor(
      (s) => [...CARDS, ...CHAIN_CARDS].every((n) => s.devices.some((d) => d.id === `fake-${n}` && d.state === 'waiting')),
      15_000,
    );
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it('exports a proxy of the clip under {variant}, its results on the clip row, and removes the work dir', async () => {
    const root = path.join(worker.configDir, 'nas-proxy');
    configure(
      [nas(root), { id: 'rec', type: 'recorder', name: 'Recorder', order: 1, config: {} }],
      [{ id: 'proxy', type: 'proxy-transform', name: 'Proxy', apply_to: { kinds: ['video'] } }],
    );
    const job = await importCard('fake-proxy');

    expect(job).toMatchObject({ status: 'success', message: null, files_done: 5, files_failed: 0 });
    expect(await tree(root)).toEqual([...BASIC_ORIGINALS, 'proxy/MOV00004.MP4']);
    const clip = clipOf(job.id);
    expect(clip.status).toBe('imported');
    const original = path.join(root, 'originals', 'MOV00004.MP4');
    const proxy = path.join(root, 'proxy', 'MOV00004.MP4');
    expect(resultsOf(job.id, clip.id)).toEqual([
      ['nas', 'done', original],
      ['nas', 'done', `proxy:${proxy}`],
      ['rec', 'done', 'rec'],
      ['rec', 'done', 'proxy:rec'],
    ]);
    // R127: each file read from its own local copy, the clip's row settled only with both results
    // in, and the free-space figure counts the proxy.
    expect(recorded.files.slice(-2)).toEqual([
      { variant: undefined, path: original, row: 'pending' },
      { variant: 'proxy', path: proxy, row: 'imported' },
    ]);
    const imported = filesOf(job.id).filter((f) => f.status === 'imported');
    expect(imported).toHaveLength(5);
    const cardBytes = imported.reduce((sum, f) => sum + (f.size ?? 0), 0);
    expect(recorded.bytesTotal).toBe(cardBytes + (clip.size ?? 0));
    expect(existsSync(workDirOf(job.id))).toBe(false);
  });

  it('exports only the proxy of a clip whose original the transform drops', async () => {
    const root = path.join(worker.configDir, 'nas-dropped');
    configure(
      [nas(root)],
      [{ id: 'proxy', type: 'proxy-transform', name: 'Proxy', apply_to: { kinds: ['video'] }, keep_original: false }],
    );
    const job = await importCard('fake-dropped');

    expect(job).toMatchObject({ status: 'success', files_done: 5 });
    expect(await tree(root)).toEqual([...BASIC_ORIGINALS.slice(0, 4), 'proxy/MOV00004.MP4']);
    expect(resultsOf(job.id, clipOf(job.id).id)).toEqual([['nas', 'done', `proxy:${path.join(root, 'proxy', 'MOV00004.MP4')}`]]);
  });

  it('ends partial with the failure count when a transform fails for a file; that original is still exported', async () => {
    const root = path.join(worker.configDir, 'nas-flaky');
    configure([nas(root)], [{ id: 'flaky', type: 'flaky-transform', name: 'Flaky' }]);
    const job = await importCard('fake-flaky');

    expect(job).toMatchObject({ status: 'partial', message: '1 transform failure', files_done: 5, files_failed: 0 });
    expect(logOf(job.id)).toContain(
      `warn: Transform "Flaky" (flaky) failed for ${DCIM}/DSC00001.JPG: flaky: gave up on ${DCIM}/DSC00001.JPG`,
    );
    expect(await tree(root)).toEqual([
      'flaky/DSC00002.JPG',
      'flaky/DSC00003.ARW',
      'flaky/DSC00003.JPG',
      'flaky/MOV00004.MP4',
      ...BASIC_ORIGINALS,
    ]);
  });

  it('fails every file for a transform no plugin provides, with a system error, and exports the originals (R126)', async () => {
    const root = path.join(worker.configDir, 'nas-ghost');
    configure([nas(root)], [{ id: 'ghost', type: 'ghost', name: 'Ghost', apply_to: { kinds: ['video'] } }]);
    const events: NotifyEvent[] = [];
    const { id } = worker.db
      .insert(jobs)
      .values({ volume_id: 'fake-ghost', trigger: 'manual', status: 'running' })
      .returning({ id: jobs.id })
      .get();
    const deps = {
      db: worker.db,
      bus: worker.bus,
      devices: worker.devices,
      settings: worker.settings,
      plugins: worker.plugins,
      queue: worker.queue,
      configDir: worker.configDir,
      tz: 'UTC',
      notify: (ev: NotifyEvent) => events.push(ev),
    };
    const status = await runImport(deps, { id, volumeId: 'fake-ghost', trigger: 'manual' }, new CancelToken());

    expect(status).toBe('partial');
    expect(worker.db.select().from(jobs).where(eq(jobs.id, id)).get()).toMatchObject({
      status: 'partial',
      message: '1 transform failure',
      files_done: 5,
    });
    expect(events.map((e) => [e.name, e.message])).toEqual([
      ['system.error', 'Transform "Ghost" (ghost): Unknown transformer type "ghost"'],
      ['job.problem', '1 transform failure'],
    ]);
    expect(logOf(id)).toContain(
      `warn: Transform "Ghost" (ghost) failed for ${DCIM}/MOV00004.MP4: Unknown transformer type "ghost"`,
    );
    expect(await tree(root)).toEqual(BASIC_ORIGINALS);
  });

  it("fails the clip's row when its instance failed the original, though it exported the proxy (R127)", async () => {
    const root = path.join(worker.configDir, 'nas-clash');
    await mkdir(path.join(root, 'originals'), { recursive: true });
    await writeFile(path.join(root, 'originals', 'MOV00004.MP4'), 'another clip');
    configure(
      [nas(root, { collision: 'skip' })],
      [{ id: 'proxy', type: 'proxy-transform', name: 'Proxy', apply_to: { kinds: ['video'] } }],
    );
    const job = await importCard('fake-clash');

    expect(job).toMatchObject({ status: 'partial', message: null, files_done: 4, files_failed: 1 });
    const clip = clipOf(job.id);
    expect(clip.status).toBe('failed');
    expect(resultsOf(job.id, clip.id)).toEqual([
      ['nas', 'failed', null],
      ['nas', 'done', `proxy:${path.join(root, 'proxy', 'MOV00004.MP4')}`],
    ]);
  });

  it("stores a failed proxy's location as its variant alone, so its result reads as the proxy's (R143)", async () => {
    const root = path.join(worker.configDir, 'nas-refused');
    await mkdir(path.join(root, 'proxy'), { recursive: true });
    await writeFile(path.join(root, 'proxy', 'MOV00004.MP4'), 'another proxy');
    configure(
      [nas(root, { collision: 'skip' })],
      [{ id: 'proxy', type: 'proxy-transform', name: 'Proxy', apply_to: { kinds: ['video'] } }],
    );
    const job = await importCard('fake-refused');

    expect(resultsOf(job.id, clipOf(job.id).id)).toEqual([
      ['nas', 'done', path.join(root, 'originals', 'MOV00004.MP4')],
      ['nas', 'failed', 'proxy:'],
    ]);
  });

  it("stores a nameless derived file's location under its instance's id (R138)", async () => {
    const root = path.join(worker.configDir, 'nas-nameless');
    configure([nas(root)], [{ id: 'copies', type: 'nameless', name: 'Copies', apply_to: { kinds: ['video'] } }]);
    const job = await importCard('fake-nameless');

    expect(job).toMatchObject({ status: 'success', message: null, files_done: 5 });
    expect(resultsOf(job.id, clipOf(job.id).id)).toEqual([
      ['nas', 'done', path.join(root, 'originals', 'MOV00004.MP4')],
      ['nas', 'done', `copies:${path.join(root, 'copies', 'MOV00004.MP4')}`],
    ]);
    expect(logOf(job.id)).toContain('warn: Transform "Copies" (copies) gave a derived file no variant; using "copies"');
  });

  it("lands a JPEG still of the clip under the still's own extension, not the clip's (R140)", async () => {
    const root = path.join(worker.configDir, 'nas-still');
    configure([nas(root)], [{ id: 'still', type: 'jpeg-still', name: 'Still', apply_to: { kinds: ['video'] } }]);
    const job = await importCard('fake-still');

    expect(job).toMatchObject({ status: 'success', message: null, files_done: 5 });
    // The default filename template is `{filename}`: it renders the still's relpath, `MOV00004.jpg`.
    expect(await tree(root)).toEqual([...BASIC_ORIGINALS, 'still/MOV00004.jpg']);
    expect(resultsOf(job.id, clipOf(job.id).id)).toEqual([
      ['nas', 'done', path.join(root, 'originals', 'MOV00004.MP4')],
      ['nas', 'done', `still:${path.join(root, 'still', 'MOV00004.jpg')}`],
    ]);
  });

  it('stores a variant lower-cased, the same in its location and its {variant} folder (R144)', async () => {
    const root = path.join(worker.configDir, 'nas-cased');
    configure(
      [nas(root)],
      [{ id: 'cased', type: 'spelled', name: 'Cased', apply_to: { kinds: ['video'] }, config: { variant: 'Proxy' } }],
    );
    const job = await importCard('fake-cased');

    expect(job).toMatchObject({ status: 'success', message: null, files_done: 5 });
    expect(await tree(root)).toEqual([...BASIC_ORIGINALS, 'proxy/MOV00004.MP4']);
    expect(resultsOf(job.id, clipOf(job.id).id)).toEqual([
      ['nas', 'done', path.join(root, 'originals', 'MOV00004.MP4')],
      ['nas', 'done', `proxy:${path.join(root, 'proxy', 'MOV00004.MP4')}`],
    ]);
  });

  it('ends partial with one transform failure for a variant that is no plain token; the original is exported (R144)', async () => {
    const root = path.join(worker.configDir, 'nas-spaced');
    configure(
      [nas(root)],
      [{ id: 'spaced', type: 'spelled', name: 'Spaced', apply_to: { kinds: ['video'] }, config: { variant: 'my proxy' } }],
    );
    const job = await importCard('fake-spaced');

    expect(job).toMatchObject({ status: 'partial', message: '1 transform failure', files_done: 5, files_failed: 0 });
    expect(logOf(job.id)).toContain(
      `warn: Transform "Spaced" (spaced) failed for ${DCIM}/MOV00004.MP4: invalid variant "my proxy"`,
    );
    expect(await tree(root)).toEqual(BASIC_ORIGINALS);
    expect(resultsOf(job.id, clipOf(job.id).id)).toEqual([['nas', 'done', path.join(root, 'originals', 'MOV00004.MP4')]]);
  });

  it('shows the transforming phase while the transforms run', async () => {
    configure(
      [nas(path.join(worker.configDir, 'nas-phase'))],
      [{ id: 'probe', type: 'probe', name: 'Probe', apply_to: { kinds: ['video'] } }],
    );
    const job = await importCard('fake-phase');

    expect(job).toMatchObject({ status: 'success', message: null, files_done: 5 });
    expect(phases).toEqual(['transforming']);
  });

  it('names the variant of a derived file a later transform failed for in the job log', async () => {
    const root = path.join(worker.configDir, 'nas-proxied-flaky');
    configure(
      [nas(root)],
      [
        { id: 'proxy', type: 'proxy-transform', name: 'Proxy', apply_to: { kinds: ['video'] }, keep_original: false },
        { id: 'flaky', type: 'flaky-transform', name: 'Flaky', apply_to: { kinds: ['video'] } },
      ],
    );
    const job = await importCard('fake-proxied-flaky');

    expect(job).toMatchObject({ status: 'partial', message: '1 transform failure', files_done: 5 });
    expect(logOf(job.id)).toContain(
      `warn: Transform "Flaky" (flaky) failed for ${DCIM}/MOV00004.MP4 (proxy): flaky: gave up on ${DCIM}/MOV00004.MP4`,
    );
    // The clip was dropped for its proxy, which the failure left as it was.
    expect(await tree(root)).toEqual([...BASIC_ORIGINALS.slice(0, 4), 'proxy/MOV00004.MP4']);
  });

  it('pairs a reported copy with the derived file of its variant and relpath, so each reaches the next instance from its own copy', async () => {
    derivedSeen.length = 0;
    configure(
      [
        { id: 'copier', type: 'reverse-copier', name: 'Copier', order: 0, config: {} },
        { id: 'seen', type: 'derived-recorder', name: 'Seen', order: 1, config: {} },
      ],
      [{ id: 'stills', type: 'two-stills', name: 'Stills', apply_to: { kinds: ['video'] } }],
    );
    const job = await importCard('fake-stills');

    expect(job).toMatchObject({ status: 'success', files_done: 5 });
    expect(derivedSeen).toEqual([
      ['Stills/MOV00004-1.jpg', '/copies/Stills/MOV00004-1.jpg'],
      ['Stills/MOV00004-2.jpg', '/copies/Stills/MOV00004-2.jpg'],
    ]);
  });

  it('keeps a second instance’s copy of the first’s same-stem, same-extension copy apart from its copy of the original, and exports all (R564)', async () => {
    const root = path.join(worker.configDir, 'nas-derived-chain');
    const onlyJpg = { kinds: ['photo'], extensions: ['jpg'] };
    configure(
      [nas(root)],
      [
        { id: 'jc-a', type: 'jpeg-copier', name: 'Copy A', apply_to: onlyJpg },
        { id: 'jc-b', type: 'jpeg-copier', name: 'Copy B', apply_to: onlyJpg },
      ],
    );
    const job = await importCard('fake-derived-chain');

    expect(job).toMatchObject({ status: 'success', files_done: 5, files_failed: 0 });
    const jpgs = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.JPG'];
    // Instance B was handed each original and instance A's copy of it: its two copies of one stem land in different work folders.
    expect(await tree(root)).toEqual(
      [...BASIC_ORIGINALS, ...jpgs.flatMap((n) => [`jc-a/${n}`, `jc-b/${n}`, `jc-b-jc-a/${n}`])].sort((a, b) => a.localeCompare(b)),
    );
    const results = resultsOf(job.id, rowOf(job.id, `${DCIM}/DSC00001.JPG`).id).map((r) => r[2]);
    expect(results).toEqual(expect.arrayContaining([`jc-b:${path.join(root, 'jc-b', 'DSC00001.JPG')}`, `jc-b-jc-a:${path.join(root, 'jc-b-jc-a', 'DSC00001.JPG')}`]));
    // The bytes say which instance made which: B's copy of A's copy did not overwrite B's copy of the original.
    expect(await readFile(path.join(root, 'jc-b', 'DSC00001.JPG'), 'utf8')).toBe('jc-b<-original');
    expect(await readFile(path.join(root, 'jc-b-jc-a', 'DSC00001.JPG'), 'utf8')).toBe('jc-b<-jc-a');
    expect(await readFile(path.join(root, 'jc-a', 'DSC00001.JPG'), 'utf8')).toBe('jc-a<-original');
  });

  it('cancels the row of a file cancelled between its original and its derived file: no result for the proxy, not indexed', async () => {
    configure(
      [{ id: 'cut', type: 'cutter', name: 'Cutter', order: 0, config: {} }],
      [{ id: 'proxy', type: 'proxy-transform', name: 'Proxy', apply_to: { kinds: ['video'] } }],
    );
    const job = await importCard('fake-cut');

    expect(job).toMatchObject({ status: 'cancelled', files_done: 4 });
    const clip = clipOf(job.id);
    expect(clip.status).toBe('cancelled');
    expect(resultsOf(job.id, clip.id)).toEqual([['cut', 'done', 'cut']]);
    const indexed = worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, 'fake-cut')).all();
    expect(indexed.map((r) => path.posix.basename(r.relpath)).sort((a, b) => a.localeCompare(b))).toEqual([
      'DSC00001.JPG',
      'DSC00002.JPG',
      'DSC00003.ARW',
      'DSC00003.JPG',
    ]);
  });

  it('retries a row with derived results: the transform runs again and the instance gets the original and its proxy', async () => {
    const root = path.join(worker.configDir, 'nas-again');
    const blocker = path.join(root, 'proxy', 'MOV00004.MP4');
    await mkdir(path.dirname(blocker), { recursive: true });
    await writeFile(blocker, 'another proxy');
    configure(
      [nas(root, { collision: 'skip' })],
      [{ id: 'proxy', type: 'proxy-transform', name: 'Proxy', apply_to: { kinds: ['video'] } }],
    );
    const first = await importCard('fake-again');
    expect(first).toMatchObject({ status: 'partial', files_done: 4, files_failed: 1 });
    expect(clipOf(first.id).status).toBe('failed');

    await rm(blocker);
    const res = await worker.post(`/jobs/${first.id}/retry`);
    expect(res.status).toBe(202);
    const { job_id: retryId } = (await res.json()) as { job_id: number };
    await worker.queue.drain();
    const retry = worker.db.select().from(jobs).where(eq(jobs.id, retryId)).get();

    expect(retry).toMatchObject({ retry_of: first.id, status: 'success', files_total: 1, files_done: 1 });
    const clip = clipOf(retryId);
    expect(clip.status).toBe('imported');
    const original = path.join(root, 'originals', 'MOV00004.MP4');
    expect(resultsOf(retryId, clip.id)).toEqual([
      ['nas', 'skipped', original],
      ['nas', 'done', `proxy:${blocker}`],
    ]);
    expect(await readFile(blocker, 'utf8')).toBe(await readFile(original, 'utf8'));
  });
  it('lands the sidecar a transform made beside each photo, counts its bytes, and exports it as no file of its own (R537)', async () => {
    const root = path.join(worker.configDir, 'nas-stamped');
    configure(
      [nas(root)],
      [{ id: 'stamp', type: 'stamp', name: 'Stamp', apply_to: { kinds: ['photo'], extensions: ['jpg'] } }],
    );
    const job = await importCard('fake-stamped');

    expect(job).toMatchObject({ status: 'success', message: null, files_done: 5, files_failed: 0 });
    expect(await tree(root)).toEqual(
      [...BASIC_ORIGINALS, 'originals/DSC00001.xmp', 'originals/DSC00002.xmp', 'originals/DSC00003.xmp'].sort((a, b) => a.localeCompare(b)),
    );
    expect(await readFile(path.join(root, 'originals', 'DSC00001.xmp'), 'utf8')).toBe('<x:xmpmeta/>');
    // The stored byte figures count rows, as for derived media: the sidecars add none to either.
    expect(job.bytes_done).toBe(job.bytes_total);
    expect(filesOf(job.id).some((f) => f.relpath?.endsWith('.xmp'))).toBe(false);
  });

  const mergerInstance = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 'merge',
    type: 'merger',
    name: 'Merge',
    apply_to: { kinds: ['photo'], extensions: ['jpg'] },
    ...patch,
  });
  const rowOf = (jobId: number, relpath: string) => filesOf(jobId).find((f) => f.relpath === relpath)!;

  it('exports a merged file on the first file’s row and settles the members it replaced as skipped / merged (R538)', async () => {
    const root = path.join(worker.configDir, 'nas-merged');
    configure([nas(root)], [mergerInstance({ keep_original: false })]);
    const job = await importCard('fake-merged');

    expect(job).toMatchObject({ status: 'success', message: null, files_failed: 0 });
    // The merge sits where the first JPEG would, under its variant; the RAW and the clip are not in the group.
    expect(await tree(root)).toEqual(['merged/DSC00001.merged.jpg', 'originals/DSC00003.ARW', 'originals/MOV00004.MP4']);
    const first = rowOf(job.id, `${DCIM}/DSC00001.JPG`);
    expect(first.status).toBe('imported');
    expect(resultsOf(job.id, first.id)).toEqual([['nas', 'done', `merged:${path.join(root, 'merged', 'DSC00001.merged.jpg')}`]]);
    for (const name of ['DSC00002.JPG', 'DSC00003.JPG']) {
      const member = rowOf(job.id, `${DCIM}/${name}`);
      expect([member.status, member.reason, member.error]).toEqual(['skipped', 'merged', `${DCIM}/DSC00001.merged.jpg (merged)`]);
      expect(resultsOf(job.id, member.id)).toEqual([]);
    }
    expect(job.files_skipped).toBeGreaterThanOrEqual(2);
    expect(logOf(job.id).some((l) => l.includes(`group of 3, ${DCIM}/DSC00001.JPG to ${DCIM}/DSC00003.JPG`))).toBe(true);
    // The merged members count as imported in the dedupe index once the first file's row landed: a second job has nothing new.
    // That check finds nothing, so it leaves no job.
    expect(await findsNoJob('fake-merged')).toBe(true);
  });

  it('keeps every original beside the merged file when keep_original is on', async () => {
    const root = path.join(worker.configDir, 'nas-merged-kept');
    configure([nas(root)], [mergerInstance()]);
    const job = await importCard('fake-merged-kept');

    expect(job).toMatchObject({ status: 'success', files_done: 5, files_failed: 0 });
    expect(await tree(root)).toEqual(['merged/DSC00001.merged.jpg', ...BASIC_ORIGINALS]);
    expect(filesOf(job.id).some((f) => f.reason === 'merged')).toBe(false);
  });

  it('retries a failed merged first row over every member’s original: the failed instance exports each, the merge is not re-made, one warn says so (O10)', async () => {
    const root = path.join(worker.configDir, 'nas-merge-retry');
    const other = path.join(worker.configDir, 'other-merge-retry');
    // A different file where the merge goes, and a skip collision: the merged file fails at `nas`. So does the RAW of the first
    // JPEG's stem, which is no member of the group: both are retryable, and only the JPEG carries the merge. `other` takes all.
    const blocker = path.join(root, 'merged', 'DSC00001.merged.jpg');
    const rawBlocker = path.join(root, 'originals', 'DSC00001.ARW');
    for (const file of [blocker, rawBlocker]) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, 'another file');
    }
    configure([nas(root, { collision: 'skip' }), { ...nas(other), id: 'other', name: 'Other', order: 1 }], [mergerInstance({ keep_original: false })]);
    const first = await importCard('fake-merge-retry');

    expect(first.status).toBe('partial');
    const head = rowOf(first.id, `${DCIM}/DSC00001.JPG`);
    expect(head.status).toBe('partial');
    expect(rowOf(first.id, `${DCIM}/DSC00001.ARW`).status).toBe('partial');
    expect(await tree(root)).toEqual(['merged/DSC00001.merged.jpg', 'originals/DSC00001.ARW', 'originals/DSC00003.ARW', 'originals/MOV00004.MP4']);
    const otherBefore = await tree(other);
    expect(otherBefore).toContain('merged/DSC00001.merged.jpg');

    await rm(blocker);
    await rm(rawBlocker);
    const res = await worker.post(`/jobs/${first.id}/retry`);
    expect(res.status).toBe(202);
    const { job_id: retryId } = (await res.json()) as { job_id: number };
    await worker.queue.drain();
    const retry = worker.db.select().from(jobs).where(eq(jobs.id, retryId)).get();

    // The two failed rows and the two members were retried; the merge is not re-made, so every original lands where the merge failed.
    expect(retry).toMatchObject({ retry_of: first.id, status: 'success', files_total: 4, files_done: 4 });
    expect(await tree(root)).toEqual([
      'originals/DSC00001.ARW',
      'originals/DSC00001.JPG',
      'originals/DSC00002.JPG',
      'originals/DSC00003.ARW',
      'originals/DSC00003.JPG',
      'originals/MOV00004.MP4',
    ]);
    // Only the instance that failed the files ran: the other one keeps what the first job gave it.
    expect(await tree(other)).toEqual(otherBefore);
    for (const name of ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.JPG']) {
      const row = rowOf(retryId, `${DCIM}/${name}`);
      expect([row.status, row.reason]).toEqual(['imported', null]);
      expect(resultsOf(retryId, row.id)).toEqual([['nas', 'done', path.join(root, 'originals', name)]]);
    }
    // The members' rows in the first job keep the merge they were settled against.
    for (const name of ['DSC00002.JPG', 'DSC00003.JPG']) {
      const member = rowOf(first.id, `${DCIM}/${name}`);
      expect([member.status, member.reason, member.error]).toEqual(['skipped', 'merged', `${DCIM}/DSC00001.merged.jpg (merged)`]);
    }
    // One warn, for the JPEG that carried the merge and not for the RAW of its stem; the group is its three files.
    const warns = logOf(retryId).filter((l) => l.startsWith('warn:') && l.includes('retry of a merged group'));
    expect(warns).toEqual([
      'warn: Transform "Merge" (merge): retry of a merged group of 3 — the merge is not re-made; the 3 originals are exported',
    ]);
    // The first job logged none: it ran over the whole group. Nothing was merged in the retry.
    expect(logOf(first.id).some((l) => l.includes('retry of a merged group'))).toBe(false);
    expect(logOf(retryId).some((l) => l.startsWith('info: Transform') && l.includes(': group of '))).toBe(false);
    // The dedupe index after the retry: every file is in it under the job that landed it, each member by its own copy.
    const indexed = worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, 'fake-merge-retry')).all();
    expect(indexed.map((r) => [r.relpath, r.job_id]).sort()).toEqual([
      [`${DCIM}/DSC00001.ARW`, retryId],
      [`${DCIM}/DSC00001.JPG`, retryId],
      [`${DCIM}/DSC00002.JPG`, retryId],
      [`${DCIM}/DSC00003.ARW`, first.id],
      [`${DCIM}/DSC00003.JPG`, retryId],
      [`${DCIM}/MOV00004.MP4`, first.id],
    ]);
    // The instance that kept the merged file holds the members too: its per-instance record is written with the retry's (GC7).
    const holders = (volume: string, name: string) =>
      worker.db
        .select()
        .from(importedFileExporters)
        .where(eq(importedFileExporters.volume_id, volume))
        .all()
        .filter((r) => r.relpath === `${DCIM}/${name}`)
        .map((r) => [r.exporter_id, r.job_id])
        .sort();
    expect(holders('fake-merge-retry', 'DSC00002.JPG')).toEqual([['nas', retryId], ['other', retryId]]);
    expect(holders('fake-merge-retry', 'DSC00003.JPG')).toEqual([['nas', retryId], ['other', retryId]]);
    // So the card has nothing new for a later import, and the next import does not offer the members to `other`.
    expect(await findsNoJob('fake-merge-retry')).toBe(true);
    expect(await tree(other)).toEqual(otherBefore);
  });

  it('records the holders of a member that failed in the retry: not offered to them again, retryable for the instance that failed it (O10)', async () => {
    const root = path.join(worker.configDir, 'nas-merge-held');
    const other = path.join(worker.configDir, 'other-merge-held');
    // The merged file fails at `nas`, and so does the third JPEG's original in the retry.
    const blockers = [path.join(root, 'merged', 'DSC00001.merged.jpg'), path.join(root, 'originals', 'DSC00003.JPG')];
    await mkdir(path.dirname(blockers[0]!), { recursive: true });
    await writeFile(blockers[0]!, 'another file');
    configure([nas(root, { collision: 'skip' }), { ...nas(other), id: 'other', name: 'Other', order: 1 }], [mergerInstance({ keep_original: false })]);
    const first = await importCard('fake-merge-held');
    expect(rowOf(first.id, `${DCIM}/DSC00001.JPG`).status).toBe('partial');

    await rm(blockers[0]!);
    await mkdir(path.dirname(blockers[1]!), { recursive: true });
    await writeFile(blockers[1]!, 'another file');
    const res = await worker.post(`/jobs/${first.id}/retry`);
    const { job_id: retryId } = (await res.json()) as { job_id: number };
    await worker.queue.drain();

    expect(worker.db.select().from(jobs).where(eq(jobs.id, retryId)).get()).toMatchObject({ status: 'partial', files_done: 2, files_failed: 1 });
    const failed = rowOf(retryId, `${DCIM}/DSC00003.JPG`);
    expect([failed.status, failed.reason]).toEqual(['failed', null]);
    const exporters = (name: string) =>
      worker.db
        .select()
        .from(importedFileExporters)
        .where(eq(importedFileExporters.volume_id, 'fake-merge-held'))
        .all()
        .filter((r) => r.relpath === `${DCIM}/${name}`)
        .map((r) => r.exporter_id)
        .sort();
    // `other` holds the failed member inside its merged file; `nas` has no record of it.
    expect(exporters('DSC00003.JPG')).toEqual(['other']);
    expect(exporters('DSC00002.JPG')).toEqual(['nas', 'other']);
    // Not in the dedupe index (no copy), and retryable again for the instance that failed it.
    const indexed = worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, 'fake-merge-held')).all();
    expect(indexed.map((r) => r.relpath)).not.toContain(`${DCIM}/DSC00003.JPG`);
    expect(planRetry(worker.db, retryId).files.map((f) => [f.relpath, f.instances, f.memberOf])).toEqual([[`${DCIM}/DSC00003.JPG`, ['nas'], `${DCIM}/DSC00001.JPG`]]);

    // The next import offers the member to `nas` alone: `other` is not given a copy of an original it keeps merged.
    const otherBefore = await tree(other);
    const later = await importCard('fake-merge-held');
    expect(await tree(other)).toEqual(otherBefore);
    expect(resultsOf(later.id, rowOf(later.id, `${DCIM}/DSC00003.JPG`).id).map((r) => r[0])).toEqual(['nas']);
  });

  it('fails a member that left the card as missing from card, leaves it out of the dedupe index, and keeps it retryable (O10, R29)', async () => {
    const root = path.join(worker.configDir, 'nas-merge-gone');
    const blocker = path.join(root, 'merged', 'DSC00001.merged.jpg');
    await mkdir(path.dirname(blocker), { recursive: true });
    await writeFile(blocker, 'another file');
    configure([nas(root, { collision: 'skip' })], [mergerInstance({ keep_original: false })]);
    const first = await importCard('fake-merge-gone');
    expect(rowOf(first.id, `${DCIM}/DSC00001.JPG`).status).toBe('failed');

    await rm(blocker);
    await rm(path.join(worker.fakeDir, 'merge-gone', ...DCIM.split('/'), 'DSC00003.JPG'));
    const res = await worker.post(`/jobs/${first.id}/retry`);
    const { job_id: retryId } = (await res.json()) as { job_id: number };
    await worker.queue.drain();
    const retry = worker.db.select().from(jobs).where(eq(jobs.id, retryId)).get();

    expect(retry).toMatchObject({ retry_of: first.id, status: 'partial', files_total: 3, files_done: 2, files_failed: 1 });
    const gone = rowOf(retryId, `${DCIM}/DSC00003.JPG`);
    expect([gone.status, gone.reason, gone.error]).toEqual(['failed', null, 'missing from card']);
    expect(resultsOf(retryId, gone.id)).toEqual([['nas', 'failed', null]]);
    expect(await tree(root)).toEqual(['originals/DSC00001.JPG', 'originals/DSC00002.JPG', 'originals/DSC00003.ARW', 'originals/MOV00004.MP4']);
    // The group's size counts the member that is gone: the line still names three.
    expect(logOf(retryId).filter((l) => l.includes('retry of a merged group'))).toEqual([
      'warn: Transform "Merge" (merge): retry of a merged group of 3 — the merge is not re-made; the 3 originals are exported',
    ]);
    // No copy, no index entry: the copies that landed are indexed, the one that did not is not.
    const indexed = worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, 'fake-merge-gone')).all();
    expect(indexed.map((r) => r.relpath).sort()).toEqual([`${DCIM}/DSC00001.JPG`, `${DCIM}/DSC00002.JPG`, `${DCIM}/DSC00003.ARW`, `${DCIM}/MOV00004.MP4`]);
    // It stays retryable: a later retry plans that one file against the instance that failed it.
    expect(planRetry(worker.db, retryId).files.map((f) => [f.relpath, f.instances])).toEqual([[`${DCIM}/DSC00003.JPG`, ['nas']]]);
  });

  it('fails every member of a group whose merge throws, ends partial, and still exports the originals', async () => {
    const root = path.join(worker.configDir, 'nas-merge-fails');
    configure([nas(root)], [mergerInstance({ type: 'merger-fails', keep_original: false })]);
    const job = await importCard('fake-merge-fails');

    expect(job.status).toBe('partial');
    expect(await tree(root)).toEqual(BASIC_ORIGINALS);
    expect(logOf(job.id).filter((l) => l.includes('failed for') && l.includes('merge failed'))).toHaveLength(3);
    expect(filesOf(job.id).some((f) => f.reason === 'merged')).toBe(false);
  });
});
