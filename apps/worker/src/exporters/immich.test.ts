import { createHash } from 'node:crypto';
import fs, { readFileSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defaults, init } from '@immich/sdk';
import { http, HttpResponse, passthrough } from 'msw';
import { setupServer } from 'msw/node';
import { wallClockToIso } from '@aim/core/layout';
import { READ_ERROR_PREFIX } from '@aim/core/plugins';
import type { FileResult, MediaFile } from '@aim/core/plugins';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { immichHandlers, immichState } from '../../test/msw/immich.ts';
import type { ImmichState } from '../../test/msw/immich.ts';
import { DEVICE_REMOVED } from '../devices-session.ts';
import { JobProgress } from '../importer/progress.ts';
import { CancelToken } from '../jobs.ts';
import { hashFile } from '../hash.ts';
import { builtinRegistry } from '../plugins/load.ts';
import {
  IMMICH_SDK_MAJOR,
  ImmichConfigSchema,
  fileCreatedAt,
  fileModifiedAt,
  ImmichExport,
  immichExporter,
  inAlbumQueue,
  majorOf,
  mapBulkCheck,
} from './immich.ts';
import type { ImmichConfig } from './immich.ts';

const BASE = 'http://immich.test';
const KEY = 'test-key';
const TAKEN = { year: 2026, month: 10, day: 23, hour: 14, minute: 30, second: 12 };
const MTIME = Date.UTC(2026, 9, 24, 8, 15, 0);

// A pass-through spy, so a test can hold a hash in flight.
vi.mock('../hash.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../hash.ts')>();
  return { ...actual, hashFile: vi.fn(actual.hashFile) };
});

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterAll(() => server.close());

let dir: string;
let state: ImmichState;
let ctx: TestExportContext;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-immich-'));
  state = immichState({ apiKey: KEY, serverVersion: `${IMMICH_SDK_MAJOR}.3.1` });
  server.resetHandlers(...immichHandlers(state));
  ctx = makeTestContext();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(hashFile).mockReset();
  await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
  expect(state.violations).toEqual([]);
});

const nameOf = (relpath: string): string => path.posix.basename(relpath);

/** A loopback port nothing listens on: one the OS just handed out and took back. */
async function closedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** `count` photos with distinct bytes, all taken at TAKEN; `DSC00001.JPG` first. */
async function cardFiles(count: number): Promise<MediaFile[]> {
  const files: MediaFile[] = [];
  for (let i = 1; i <= count; i++) {
    const relpath = `DCIM/100MSDCF/DSC${String(i).padStart(5, '0')}.JPG`;
    const file = path.join(dir, ...relpath.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `photo ${i} `.repeat(i));
    const size = (await stat(file)).size;
    files.push({ path: file, relpath, size, mtime: MTIME, kind: 'photo', fileRowId: i, taken: TAKEN, taken_at: wallClockToIso(TAKEN) });
  }
  return files;
}

/** `count` files that are not on the card, so reading one fails it as a read error; `0.JPG` first. */
function missingFiles(count: number): MediaFile[] {
  return Array.from({ length: count }, (_, i): MediaFile => ({
    path: path.join(dir, `missing-${i}.JPG`),
    relpath: `DCIM/${i}.JPG`,
    size: 1,
    mtime: MTIME,
    kind: 'photo',
    fileRowId: i + 1,
  }));
}

/** `count` missing files whose sha1 the server already holds, as `asset-<i>`: each is skipped unread. */
function knownFiles(count: number): MediaFile[] {
  return missingFiles(count).map((file, i) => {
    const sha1 = i.toString(16).padStart(40, '0');
    state.assets.set(sha1, `asset-${i}`);
    return { ...file, sha1 };
  });
}

const sha1Of = async (file: MediaFile): Promise<string> =>
  createHash('sha1').update(await readFile(file.path)).digest('hex');

function exporterWith(config: Partial<ImmichConfig> = {}) {
  return immichExporter.create('immich-test', ImmichConfigSchema.parse({ url: BASE, api_key: KEY, ...config }));
}

async function run(files: MediaFile[], config: Partial<ImmichConfig> = {}): Promise<Map<string, FileResult>> {
  const results = new Map<string, FileResult>();
  for await (const r of exporterWith(config).export(files, ctx)) results.set(nameOf(r.file.relpath), r);
  return results;
}

const uploadOf = (filename: string) => state.uploads.find((u) => u.filename === filename);

describe('the Immich mock', () => {
  it('answers any DELETE with 500 and records it as a violation', async () => {
    const res = await fetch(`${BASE}/api/assets`, { method: 'DELETE', headers: { 'x-api-key': KEY } });
    expect(res.status).toBe(500);
    expect(state.violations).toEqual(['DELETE /api/assets']);
    state.violations.length = 0; // seen; the afterEach guard checks the exporter tests
  });
});

describe('immichExporter', () => {
  it('is the built-in immich type with schema defaults', () => {
    expect(immichExporter).toMatchObject({ pluginKind: 'exporter', typeId: 'immich', displayName: 'Immich', supportsTest: true });
    expect(immichExporter.producesLocalCopy).not.toBe(true);
    expect(ImmichConfigSchema.parse({ url: BASE, api_key: KEY })).toEqual({
      url: BASE,
      api_key: KEY,
      album_template: '',
      concurrency: 4,
      visibility: 'timeline',
    });
    for (const concurrency of [0, 17, 2.5]) {
      expect(ImmichConfigSchema.safeParse({ url: BASE, api_key: KEY, concurrency }).success).toBe(false);
    }
    expect(ImmichConfigSchema.safeParse({ url: 'immich', api_key: KEY }).success).toBe(false);
    expect(ImmichConfigSchema.safeParse({ url: 'ftp://immich.local', api_key: KEY }).success).toBe(false);
    expect(ImmichConfigSchema.safeParse({ url: BASE, api_key: '' }).success).toBe(false);
  });

  it('refuses a user name or password in the URL and a line break in the key, both of which fetch repeats in its error (C3-05)', () => {
    const issues = (config: object) => ImmichConfigSchema.safeParse(config).error?.issues.map((i) => i.message);
    expect(issues({ url: 'https://user:s3cret@photos.example', api_key: KEY })).toEqual(['Leave the user name and password out of the address']);
    expect(issues({ url: BASE, api_key: 'secret\nkey' })).toEqual(['Not a valid header value']);
    expect(ImmichConfigSchema.parse({ url: BASE, api_key: ' key\n' }).api_key).toBe('key');
  });

  it('is registered as a built-in whose API key is a secret', () => {
    const reg = builtinRegistry();
    const immich = reg.describe().find((d) => d.kind === 'exporter' && d.typeId === 'immich');
    expect(immich).toMatchObject({ displayName: 'Immich', builtin: true, producesLocalCopy: false, supportsTest: true });
    const properties = immich!.schema.properties as Record<string, unknown>;
    expect(properties.api_key).toMatchObject({ type: 'string', secret: true });
    expect(reg.errors).toEqual([]);
  });
});

describe('export', () => {
  it('skips a file whose sha1 Immich already holds, with that asset id, and never uploads it', async () => {
    const files = await cardFiles(3);
    const known = await sha1Of(files[0]!);
    state.assets.set(known, 'existing-asset');

    const results = await run(files);

    expect(results.get('DSC00001.JPG')).toMatchObject({ status: 'skipped', location: 'existing-asset' });
    expect(state.uploads.map((u) => u.sha1)).not.toContain(known);
    expect(state.uploads).toHaveLength(2);
  });

  it("skips a file Immich holds in its trash with a warning, since it shows in no timeline until restored", async () => {
    const files = await cardFiles(2);
    state.assets.set(await sha1Of(files[0]!), 'trashed-asset');
    state.trashed.add('trashed-asset');
    state.assets.set(await sha1Of(files[1]!), 'kept-asset');

    const results = await run(files);

    expect(results.get('DSC00001.JPG')).toMatchObject({ status: 'skipped', location: 'trashed-asset' });
    expect(ctx.logs).toEqual([
      "warn: DCIM/100MSDCF/DSC00001.JPG: not uploaded: Immich already has it as asset trashed-asset, which is in its trash",
    ]);
  });

  it('uploads new files with the capture date, the mtime, the filename and the checksum header', async () => {
    const files = await cardFiles(2);

    const results = await run(files);

    const ids = [...results.values()].map((r) => r.location);
    expect([...results.values()].map((r) => r.status)).toEqual(['done', 'done']);
    expect(new Set(ids).size).toBe(2);
    expect(ids.every((id) => [...state.assets.values()].includes(id!))).toBe(true);
    for (const file of files) {
      const upload = uploadOf(nameOf(file.relpath));
      expect(upload).toBeDefined();
      expect(upload!.checksum).toBe(upload!.sha1);
      expect(upload!.checksum).toBe(await sha1Of(file));
      expect(upload!.fileCreatedAt).toBe('2026-10-23T14:30:12.000Z'); // read in the test context's tz, UTC
      expect(upload!.fileModifiedAt).toBe(new Date(MTIME).toISOString());
      expect(upload!.visibility).toBe('timeline');
      expect(file.sha1).toBe(upload!.sha1);
    }
    expect(ctx.progressCalls).toEqual(expect.arrayContaining(files.map((f) => [f.size, f.relpath])));
    // Each upload names its file as it starts (no byte yet), then reports its size once it lands.
    expect(ctx.progressCalls).toHaveLength(4);
    expect(ctx.progressCalls.filter(([bytes]) => bytes === 0).map(([, file]) => file).toSorted()).toEqual(files.map((f) => f.relpath));
  });

  describe('sidecars a transform made (R537)', () => {
    async function stamped(file: MediaFile, name: string, text: string): Promise<MediaFile> {
      const made = path.join(dir, 'work', name);
      await mkdir(path.dirname(made), { recursive: true });
      await writeFile(made, text);
      return { ...file, derivedSidecars: [made] };
    }

    it('sends the .xmp as the asset’s sidecarData, and a file without one as before', async () => {
      const [withXmp, plain] = await cardFiles(2);
      const results = await run([await stamped(withXmp!, 'DSC00001.xmp', '<x:xmpmeta>stamp</x:xmpmeta>'), plain!]);
      expect([...results.values()].map((r) => r.status)).toEqual(['done', 'done']);
      expect(uploadOf('DSC00001.JPG')!.sidecar).toEqual({ filename: 'DSC00001.xmp', text: '<x:xmpmeta>stamp</x:xmpmeta>' });
      expect(uploadOf('DSC00002.JPG')!.sidecar).toBeUndefined();
      expect(ctx.logs).toEqual([]);
    });

    it('uploads the file without it, and warns, when the sidecar cannot be read', async () => {
      const [file] = await cardFiles(1);
      const gone = { ...file!, derivedSidecars: [path.join(dir, 'work', 'missing.xmp')] };
      const [result] = (await run([gone])).values();
      expect(result!.status).toBe('done');
      expect(uploadOf('DSC00001.JPG')!.sidecar).toBeUndefined();
      expect(ctx.logs.filter((l) => l.startsWith('warn: '))).toEqual([expect.stringContaining('missing.xmp')]);
    });

    it('sends only an .xmp, and says once that it takes no other sidecar', async () => {
      const files = await cardFiles(2);
      const withOther = files.map((f, i) => ({ ...f, derivedSidecars: [path.join(dir, 'work', `DSC0000${i + 1}.json`)] }));
      await run(withOther);
      expect(state.uploads.map((u) => u.sidecar)).toEqual([undefined, undefined]);
      expect(ctx.logs.filter((l) => l.includes('XMP'))).toHaveLength(1);
    });
  });

  it('leaves the xxh128 of the read it hashed with on the file, for the dedupe index, and keeps one the file already had', async () => {
    const [fresh, known] = await cardFiles(2);
    known!.checksum = 'a'.repeat(32);

    await run([fresh!, known!]);

    expect(fresh!.checksum).toBe((await hashFile(fresh!.path)).xxh128);
    expect(known!.checksum).toBe('a'.repeat(32));
  });

  it("keeps its own check result for a file that shares another file's relpath (R96)", async () => {
    const [original, other] = await cardFiles(2);
    const derived: MediaFile = { ...other!, relpath: original!.relpath, fileRowId: 99 };
    state.assets.set(await sha1Of(original!), 'existing-asset');

    const results: FileResult[] = [];
    for await (const r of exporterWith().export([derived, original!], ctx)) results.push(r);

    const byRow = new Map(results.map((r) => [r.file.fileRowId, r]));
    expect(byRow.get(original!.fileRowId)).toMatchObject({ status: 'skipped', location: 'existing-asset' });
    expect(byRow.get(99)!.status).toBe('done');
    expect(byRow.get(99)!.location).not.toBe('existing-asset');
    expect(state.uploads.map((u) => u.sha1)).toEqual([await sha1Of(other!)]);
  });

  it('uploads into the archive when visibility is archive', async () => {
    await run(await cardFiles(1), { visibility: 'archive' });
    expect(state.uploads.map((u) => u.visibility)).toEqual(['archive']);
  });

  it('sends the sha1 an earlier exporter left on the file instead of reading it again', async () => {
    const [file] = await cardFiles(1);
    file!.sha1 = 'a'.repeat(40);
    await run([file!]);
    expect(state.uploads.map((u) => u.checksum)).toEqual(['a'.repeat(40)]);
  });

  it('puts every file, duplicates included, into one album rendered from the template', async () => {
    const files = await cardFiles(3);
    state.assets.set(await sha1Of(files[0]!), 'existing-asset');

    const results = await run(files, { album_template: '{date} Fixture' });

    expect([...state.albums.keys()]).toEqual(['2026-10-23 Fixture']);
    const album = state.albums.get('2026-10-23 Fixture')!;
    expect(state.albumAdds).toEqual([{ albumId: album.id, ids: expect.any(Array) }]);
    const ids = [...results.values()].map((r) => r.location!);
    expect(ids).toContain('existing-asset');
    expect([...state.albumAdds[0]!.ids].sort()).toEqual([...ids].sort());
    expect([...album.assetIds].sort()).toEqual([...ids].sort());
  });

  it('adds to an album that already exists instead of creating another', async () => {
    state.albums.set('2026-10-23 Fixture', { id: 'album-1', assetIds: [] });

    await run(await cardFiles(2), { album_template: '{date} Fixture' });

    expect([...state.albums.keys()]).toEqual(['2026-10-23 Fixture']);
    expect(state.albumAdds.map((a) => a.albumId)).toEqual(['album-1']);
    expect(state.albums.get('2026-10-23 Fixture')!.assetIds).toHaveLength(2);
  });

  it('leaves out of the album a file whose album name cannot be rendered, with a warning', async () => {
    const files = await cardFiles(2);
    delete files[1]!.taken;
    delete files[1]!.taken_at;

    const results = await run(files, { album_template: '{date}' });

    expect(results.get('DSC00002.JPG')).toMatchObject({ status: 'done' });
    expect(state.albums.get('2026-10-23')!.assetIds).toEqual([results.get('DSC00001.JPG')!.location]);
    expect(ctx.logs.some((l) => l.startsWith('warn: ') && l.includes('DSC00002.JPG'))).toBe(true);
  });

  it('leaves out of any album a file whose album name renders empty, with a warning', async () => {
    // The fixture files name no camera, so `{camera}` renders ''.
    const results = await run(await cardFiles(1), { album_template: ' {camera} ' });

    expect(results.get('DSC00001.JPG')).toMatchObject({ status: 'done' });
    expect(state.albums.size).toBe(0);
    expect(ctx.logs).toEqual(['warn: DCIM/100MSDCF/DSC00001.JPG: not added to an Immich album: the album name renders empty']);
  });

  it('adds no file to an album when the albums cannot be listed, says so once, and still reports the files done', async () => {
    server.use(http.get('*/api/albums', () => HttpResponse.json({ message: 'down' }, { status: 500 })));

    const results = await run(await cardFiles(2), { album_template: '{date} Fixture' });

    expect([...results.values()].map((r) => r.status)).toEqual(['done', 'done']);
    expect(state.albums.size).toBe(0);
    expect(ctx.logs).toEqual(['warn: Immich albums could not be listed, so no file was added to one: HTTP 500 Internal Server Error: down']);
  });

  it('logs an album it could not fill and still reports the files done', async () => {
    server.use(http.put('*/api/albums/:id/assets', () => HttpResponse.json({ message: 'nope' }, { status: 500 })));

    const results = await run(await cardFiles(2), { album_template: '{date} Fixture' });

    expect([...results.values()].map((r) => r.status)).toEqual(['done', 'done']);
    expect(ctx.logs.some((l) => l.startsWith('warn: ') && l.includes('2026-10-23 Fixture') && l.includes('500'))).toBe(true);
  });

  it('fails only the uploads the server refuses, with the HTTP status, and throws nothing', async () => {
    state.failUploads = 500;
    state.failOnly = ['DSC00002.JPG'];

    const results = await run(await cardFiles(3));

    expect(results.get('DSC00001.JPG')).toMatchObject({ status: 'done' });
    expect(results.get('DSC00003.JPG')).toMatchObject({ status: 'done' });
    const failed = results.get('DSC00002.JPG')!;
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('HTTP 500 Internal Server Error');
    expect(failed.location).toBeUndefined();
  });

  it('counts an upload the server answers as a duplicate as skipped, with the existing id', async () => {
    const files = await cardFiles(2);
    await writeFile(files[1]!.path, await readFile(files[0]!.path));
    files[1]!.size = files[0]!.size;

    const results = [...(await run(files)).values()];

    expect(results.map((r) => r.status).sort()).toEqual(['done', 'skipped']);
    expect(results[0]!.location).toBe(results[1]!.location);
  });

  it('fails every file with Invalid API key and uploads nothing when the key is refused', async () => {
    const results = await run(await cardFiles(3), { api_key: 'wrong-key' });

    expect([...results.values()].map((r) => [r.status, r.error])).toEqual([
      ['failed', 'Invalid API key'],
      ['failed', 'Invalid API key'],
      ['failed', 'Invalid API key'],
    ]);
    expect(state.uploads).toEqual([]);
  });

  it('fails the files of a batch whose duplicate check fails', async () => {
    server.use(http.post('*/api/assets/bulk-upload-check', () => HttpResponse.json({ message: 'busy' }, { status: 503 })));

    const results = await run(await cardFiles(2));

    for (const r of results.values()) {
      expect(r.status).toBe('failed');
      expect(r.error).toBe('HTTP 503 Service Unavailable: busy');
    }
    expect(state.uploads).toEqual([]);
  });

  it('checks duplicates in batches of 1,000', async () => {
    const sizes: number[] = [];
    server.use(
      http.post('*/api/assets/bulk-upload-check', async ({ request }) => {
        const body = (await request.clone().json()) as { assets: unknown[] };
        sizes.push(body.assets.length);
      }),
    );
    const results = await run(knownFiles(1001));

    expect(sizes).toEqual([1000, 1]);
    expect([...results.values()].every((r) => r.status === 'skipped')).toBe(true);
    expect(results.get('1000.JPG')).toMatchObject({ location: 'asset-1000' });
  });

  it('fails the batch whose duplicate check refuses the key and every file after it, and checks no further', async () => {
    const sizes: number[] = [];
    server.use(
      http.post('*/api/assets/bulk-upload-check', async ({ request }) => {
        sizes.push(((await request.clone().json()) as { assets: unknown[] }).assets.length);
        // Revoked after the second batch's probe: its check is the call that is refused.
        if (sizes.length === 2) state.apiKey = 'revoked';
      }),
    );
    const files = knownFiles(2001);

    const results: FileResult[] = [];
    for await (const r of exporterWith().export(files, ctx)) results.push(r);

    expect(sizes).toEqual([1000, 1000]);
    // Each file once, in order: the first batch skipped, the refused one and the rest Invalid API key.
    expect(results.map((r) => r.file)).toEqual(files);
    expect(results.slice(0, 1000).every((r) => r.status === 'skipped')).toBe(true);
    expect(results.slice(1000).map((r) => r.error)).toEqual(Array(1001).fill('Invalid API key'));
  });

  it('asks the server who it is before reading a batch, so a refused key reads nothing from the card', async () => {
    const results = await run(missingFiles(2), { api_key: 'wrong-key' });

    expect([...results.values()].map((r) => [r.status, r.error])).toEqual([
      ['failed', 'Invalid API key'],
      ['failed', 'Invalid API key'],
    ]);
  });

  it('uploads with a key that may not read its user: a 403 is a key the server accepted', async () => {
    server.use(http.get('*/api/users/me', () => HttpResponse.json({ message: 'Missing required permission: user.read' }, { status: 403 })));

    const results = await run(await cardFiles(2));

    expect([...results.values()].map((r) => r.status)).toEqual(['done', 'done']);
  });

  it('fails a batch unread with the reason when the server cannot say who it is, and goes on to the next', async () => {
    let asked = 0;
    server.use(
      http.get('*/api/users/me', () => {
        asked++;
        return asked === 1 ? HttpResponse.json({ message: 'starting up' }, { status: 503 }) : undefined;
      }),
    );
    // The first batch has no sha1 yet and is not on the card: read, each file would fail as a read error.
    const files = knownFiles(1001).map((file, i) => (i < 1000 ? { ...file, sha1: undefined } : file));

    const results = await run(files);

    expect(asked).toBe(2);
    expect(files.slice(0, 1000).every((f) => results.get(nameOf(f.relpath))?.error === 'HTTP 503 Service Unavailable: starting up')).toBe(true);
    expect(results.get('1000.JPG')).toMatchObject({ status: 'skipped', location: 'asset-1000' });
  });

  it('keeps at most `concurrency` uploads in flight', async () => {
    const results = await run(await cardFiles(6), { concurrency: 2 });

    expect([...results.values()].map((r) => r.status)).toEqual(Array(6).fill('done'));
    expect(state.inFlight.max).toBe(2);
    expect(state.inFlight.now).toBe(0);
  });

  it('reports a file it cannot read from the card as a read error', async () => {
    const files = await cardFiles(2);
    await rm(files[0]!.path);

    const results = await run(files);

    const broken = results.get('DSC00001.JPG')!;
    expect(broken.status).toBe('failed');
    expect(broken.error?.startsWith(READ_ERROR_PREFIX)).toBe(true);
    expect(results.get('DSC00002.JPG')).toMatchObject({ status: 'done' });
  });

  it('reports a file that cannot be read while its upload is sent as a read error, and goes on (R130)', async () => {
    const [pulled, kept, shortened, derived] = await cardFiles(4);
    derived!.derivedFrom = derived!.relpath;
    derived!.variant = 'proxy';
    // The sha1 is known, so the upload is the only read of each file.
    const files = [pulled!, kept!, shortened!, derived!];
    await Promise.all(files.map(async (f) => (f.sha1 = await sha1Of(f))));
    // The body is built before the request is sent and read only as it is: the file is removed or
    // shortened in between, as a card pulled during the upload would be.
    const change = new Map<string, () => Promise<void>>([
      [pulled!.sha1!, () => rm(pulled!.path)],
      [shortened!.sha1!, () => writeFile(shortened!.path, 'short')],
      [derived!.sha1!, () => rm(derived!.path)],
    ]);
    const send = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      await change.get(new Headers(init?.headers).get('x-immich-checksum') ?? '')?.();
      return send(input, init);
    });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);

    let results: Map<string, FileResult>;
    try {
      results = await run(files);
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', unhandled);
    }

    expect(unhandled).not.toHaveBeenCalled();
    expect(results.get('DSC00001.JPG')).toMatchObject({ status: 'failed', error: expect.stringMatching(/^read error: ENOENT: /) });
    expect(results.get('DSC00002.JPG')).toMatchObject({ status: 'done' });
    // A file that changed size is not unreadable, and a derived file is read from the work dir, not the card.
    expect(results.get('DSC00003.JPG')).toMatchObject({ status: 'failed', error: expect.stringMatching(/ ended after \d+ of \d+ bytes$/) });
    expect(results.get('DSC00004.JPG')).toMatchObject({ status: 'failed', error: expect.stringMatching(/^ENOENT: /) });
  });

  it('fails a file that grew since the scan rather than upload it cut short', async () => {
    const [grown, kept] = await cardFiles(2);
    await Promise.all([grown!, kept!].map(async (f) => (f.sha1 = await sha1Of(f))));
    const send = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (new Headers(init?.headers).get('x-immich-checksum') === grown!.sha1) await appendFile(grown!.path, 'appended after the scan');
      return send(input, init);
    });

    const results = await run([grown!, kept!]);

    expect(results.get('DSC00001.JPG')).toMatchObject({
      status: 'failed',
      error: `${grown!.path} is longer than the ${grown!.size} bytes it had when scanned`,
    });
    expect(results.get('DSC00002.JPG')).toMatchObject({ status: 'done' });
  });

  it('has closed the card file of an upload a cancel cut off by the time export() ends', async () => {
    const [landed, cutOff] = await cardFiles(2);
    // Larger than the reads the body makes, so its file is still open when the upload is cut off.
    await writeFile(cutOff!.path, Buffer.alloc(1024 * 1024, 7));
    cutOff!.size = 1024 * 1024;
    await Promise.all([landed!, cutOff!].map(async (f) => (f.sha1 = await sha1Of(f))));
    const opened: Array<{ file: unknown; handle: FileHandle }> = [];
    const open = fs.promises.open;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      opened.push({ file: args[0], handle });
      return handle;
    });
    // The cut-off upload reads the start of its body, as a request a stalled server stops reading
    // would, and fails on the abort as fetch does, leaving the body to its sender. The other is
    // sent only then; its progress cancels the job (cancelAfter: 1), which aborts the stalled one.
    const { promise: stalled, resolve: stall } = Promise.withResolvers<void>();
    const send = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const upload = new Headers(init?.headers).get('x-immich-checksum');
      if (upload === null) return send(input, init);
      if (upload !== cutOff!.sha1) return stalled.then(() => send(input, init));
      await ((init!.body as FormData).get('assetData') as Blob).stream().getReader().read();
      stall();
      const { signal } = init!;
      return new Promise<Response>((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason as Error)));
    });
    await ctx.cleanup();
    // Two uploads name their files as they start; the third progress call is the first to land.
    ctx = makeTestContext({ cancelAfter: 3 });

    await run([landed!, cutOff!]);

    // A closed FileHandle's fd is -1.
    expect(opened.map(({ file }) => file)).toContain(cutOff!.path);
    expect(opened.map(({ file, handle }) => [file, handle.fd])).toEqual(opened.map(({ file }) => [file, -1]));
  });

  // `export()` drops every result once the job is cancelled, so these read `ImmichExport.results()` itself.
  describe('a cancel marks the result it ends as aborted (SW-A-06)', () => {
    const rawResults = async (files: MediaFile[]): Promise<FileResult[]> => {
      const run = new ImmichExport(ImmichConfigSchema.parse({ url: BASE, api_key: KEY }), ctx);
      const out: FileResult[] = [];
      try {
        for await (const r of run.results(files)) out.push(r);
      } finally {
        await run.finish();
      }
      return out;
    };

    it('a file not yet read from the card when the cancel lands', async () => {
      // The cancel arrives with the answer to the key probe, before the batch's files are hashed.
      server.use(http.get('*/api/users/me', () => { ctx.cancel(); }));
      expect(await rawResults(await cardFiles(2))).toMatchObject([
        { status: 'failed', error: 'Cancelled', aborted: true },
        { status: 'failed', error: 'Cancelled', aborted: true },
      ]);
    });

    it('a file whose upload had not started when the cancel landed', async () => {
      const files = await cardFiles(2);
      await Promise.all(files.map(async (f) => (f.sha1 = await sha1Of(f))));
      // The cancel arrives with the answer to the duplicate check: both files are new and go on to upload.
      server.use(http.post('*/api/assets/bulk-upload-check', () => { ctx.cancel(); }));
      expect(await rawResults(files)).toMatchObject([
        { status: 'failed', error: 'Cancelled', aborted: true },
        { status: 'failed', error: 'Cancelled', aborted: true },
      ]);
      expect(state.uploads).toEqual([]);
    });

    it('an upload the cancel aborted in flight, read as an AbortError', async () => {
      const [file] = await cardFiles(1);
      file!.sha1 = await sha1Of(file!);
      const send = globalThis.fetch;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        if (new Headers(init?.headers).get('x-immich-checksum') === null) return send(input, init);
        ctx.cancel();
        const { signal } = init!;
        // As fetch does: a request whose signal is aborted already fails at once.
        if (signal!.aborted) throw signal!.reason as Error;
        return new Promise<Response>((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason as Error)));
      });
      // The job's hard cancel aborts the upload in flight by itself; finish() ends whatever else is left.
      const run = new ImmichExport(ImmichConfigSchema.parse({ url: BASE, api_key: KEY }), ctx);
      const gen = run.results([file!]);
      const pending = gen.next();
      await vi.waitFor(() => expect(ctx.cancelled()).toBe(true));
      await run.finish();
      const { value } = await pending;
      expect(value).toMatchObject({ status: 'failed', aborted: true });
    });
  });

  it('passes its own URL and key on every call, whatever the SDK globals say', async () => {
    const saved = { baseUrl: defaults.baseUrl, headers: defaults.headers };
    init({ baseUrl: 'http://elsewhere.test/api', apiKey: 'someone-else' });
    try {
      const results = await run(await cardFiles(2), { album_template: '{date}' });
      expect([...results.values()].map((r) => r.status)).toEqual(['done', 'done']);
      expect(state.albums.get('2026-10-23')!.assetIds).toHaveLength(2);
    } finally {
      defaults.baseUrl = saved.baseUrl;
      defaults.headers = saved.headers;
    }
  });
});

describe('an orderly stop (soft) and a cancel (hard) with uploads in flight (D154)', () => {
  interface HeldUpload {
    name: string;
    signal: AbortSignal;
    release(): void;
  }

  /** Holds every upload the exporter sends at the network, until it is released or aborted, as fetch would be by its signal. */
  function holdUploads(): HeldUpload[] {
    const held: HeldUpload[] = [];
    const send = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (new Headers(init?.headers).get('x-immich-checksum') === null) return send(input, init);
      const { promise, resolve } = Promise.withResolvers<void>();
      const signal = init!.signal!;
      const body = (init!.body as FormData).get('assetData') as File;
      held.push({ name: body.name, signal, release: resolve });
      const aborted = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason as Error)));
      await Promise.race([promise, aborted]);
      return send(input, init);
    });
    return held;
  }

  async function withHashes(count: number): Promise<MediaFile[]> {
    const files = await cardFiles(count);
    await Promise.all(files.map(async (f) => (f.sha1 = await sha1Of(f))));
    return files;
  }

  const collect = async (files: MediaFile[], config: Partial<ImmichConfig> = {}): Promise<FileResult[]> => {
    const out: FileResult[] = [];
    for await (const r of exporterWith(config).export(files, ctx)) out.push(r);
    return out;
  };

  it('a soft stop lets every upload in flight land: each result is reported and each file joins its album, and the file queued behind them is not started', async () => {
    const files = await withHashes(3);
    const held = holdUploads();
    const finished = collect(files, { concurrency: 2, album_template: '{date}' });
    await vi.waitFor(() => expect(held).toHaveLength(2));
    // Each upload says which file it is sending as it starts, so the stop can tell the supervisor how many files it is waiting for.
    expect(ctx.progressCalls.filter(([bytes]) => bytes === 0).map(([, file]) => file).toSorted()).toEqual([files[0]!.relpath, files[1]!.relpath]);

    ctx.interrupt();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(held.map((h) => h.signal.aborted)).toEqual([false, false]);
    for (const h of held) h.release();
    const results = await finished;

    expect(results.filter((r) => r.status === 'done').map((r) => nameOf(r.file.relpath)).toSorted()).toEqual(['DSC00001.JPG', 'DSC00002.JPG']);
    expect(results.filter((r) => r.status === 'failed')).toMatchObject([{ error: 'Cancelled', aborted: true }]);
    expect(state.uploads.map((u) => u.filename).toSorted()).toEqual(['DSC00001.JPG', 'DSC00002.JPG']);
    expect(state.albums.get('2026-10-23')!.assetIds).toHaveLength(2);
  });

  it('a hard cancel ends the uploads in flight at once: nothing lands, nothing is reported as done', async () => {
    const files = await withHashes(2);
    const held = holdUploads();
    const finished = collect(files, { concurrency: 2 });
    await vi.waitFor(() => expect(held).toHaveLength(2));

    ctx.cancel();
    const results = await finished;

    expect(held.map((h) => h.signal.aborted)).toEqual([true, true]);
    expect(results.filter((r) => r.status === 'done')).toEqual([]);
    expect(state.uploads).toEqual([]);
  });

  it('Quit now after a soft stop turns it hard for what is still in flight', async () => {
    const files = await withHashes(2);
    const held = holdUploads();
    const finished = collect(files, { concurrency: 2 });
    await vi.waitFor(() => expect(held).toHaveLength(2));

    ctx.interrupt();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(held.map((h) => h.signal.aborted)).toEqual([false, false]);
    ctx.cancel();
    await finished;

    expect(held.map((h) => h.signal.aborted)).toEqual([true, true]);
    expect(state.uploads).toEqual([]);
  });

  it('names a landed file again while its album is filled, so the stop keeps waiting for it, and the album is filled (D154)', async () => {
    const files = await withHashes(2);
    const progress = new JobProgress(() => undefined, () => 0);
    progress.instances([{ id: 'nas', name: 'NAS' }], 2);
    const base = ctx.progress;
    ctx.progress = (bytes, current) => {
      base(bytes, current);
      progress.bytes('nas', bytes, current);
    };
    const inFlightAtAlbumCalls: number[] = [];
    server.use(
      http.get('*/api/albums', () => {
        inFlightAtAlbumCalls.push(progress.filesInFlight().length);
        return HttpResponse.json([]);
      }),
    );
    // As the importer does: a result reported takes its file out of flight.
    const results: FileResult[] = [];
    for await (const r of exporterWith({ album_template: '{date}' }).export(files, ctx)) {
      results.push(r);
      progress.reported('nas', r.file.size, r.status !== 'failed', r.file.relpath);
    }

    expect(results.map((r) => r.status)).toEqual(['done', 'done']);
    expect(inFlightAtAlbumCalls).toEqual([1]);
    expect(state.albums.get('2026-10-23')!.assetIds).toHaveLength(2);
  });

  // A person's cancel and a pulled card are hard cancels (the job's own token, with the reason the app gives it): what landed before them still joins its album.
  it.each([
    ['a person’s cancel', undefined],
    ['a pulled card', DEVICE_REMOVED],
  ])('after %s, with one file landed and one in flight, the landed file is in its album', async (_name, reason) => {
    const files = await withHashes(2);
    const token = new CancelToken();
    Object.assign(ctx, { signal: token.signal, hardSignal: token.hardSignal, cancelled: () => token.cancelled });
    const held = holdUploads();
    const finished = collect(files, { concurrency: 2, album_template: '{date}' });
    await vi.waitFor(() => expect(held).toHaveLength(2));
    held[0]!.release();
    await vi.waitFor(() => expect(state.uploads).toHaveLength(1));

    token.cancel(reason);
    await finished;

    expect(held[1]!.signal.aborted).toBe(true);
    expect(state.uploads).toHaveLength(1);
    expect(state.albums.get('2026-10-23')!.assetIds).toEqual([expect.any(String)]);
  });

  it('a hard cancel does not end the album step: a call held on the server is waited for and the album is filled', async () => {
    const files = await withHashes(1);
    let listed!: () => void;
    const asked = new Promise<void>((resolve) => {
      listed = resolve;
    });
    server.use(
      http.get('*/api/albums', async () => {
        listed();
        await new Promise((resolve) => setTimeout(resolve, 300));
        return HttpResponse.json([]);
      }),
    );
    const finished = collect(files, { album_template: '{date}' });
    await asked;
    ctx.cancel();
    await finished;

    expect(state.albums.get('2026-10-23')!.assetIds).toHaveLength(1);
  });

  it('a hash in flight when the stop comes ends with it: its file is neither read nor sent, and is left unreported to be imported next time (D154)', async () => {
    const files = await cardFiles(2);
    const started = Promise.withResolvers<void>();
    vi.mocked(hashFile).mockImplementation((_file, opts) => {
      started.resolve();
      return new Promise((_, reject) => opts!.signal!.addEventListener('abort', () => reject(opts!.signal!.reason as Error), { once: true }));
    });
    const finished = collect(files, { concurrency: 2 });
    await started.promise;

    ctx.interrupt();
    const results = await finished;

    expect(results).toMatchObject([{ status: 'failed', error: 'Cancelled', aborted: true }, { status: 'failed', error: 'Cancelled', aborted: true }]);
    expect(state.uploads).toEqual([]);
  });

  it('a soft stop after one upload has landed reports it, and the one still in flight lands after it', async () => {
    const files = await withHashes(2);
    const held = holdUploads();
    const finished = collect(files, { concurrency: 2 });
    await vi.waitFor(() => expect(held).toHaveLength(2));

    held[0]!.release();
    await vi.waitFor(() => expect(state.uploads).toHaveLength(1));
    ctx.interrupt();
    held[1]!.release();
    const results = await finished;

    expect(results.map((r) => r.status)).toEqual(['done', 'done']);
    expect(state.uploads).toHaveLength(2);
  });
});

describe('the server version at job start (D19, G-001)', () => {
  const OTHER = IMMICH_SDK_MAJOR + 1;
  const MESSAGE = `Immich server major ${OTHER} differs from AIM's SDK major ${IMMICH_SDK_MAJOR}; use the Immich (CLI) exporter`;

  it('fails every file of the instance with the named message, and neither checks nor uploads, when the major differs', async () => {
    state.serverVersion = `${OTHER}.0.0`;
    const files = await cardFiles(3);

    const results = await run(files);

    expect([...results.values()].map((r) => [r.status, r.error])).toEqual(files.map(() => ['failed', MESSAGE]));
    expect(state.uploads).toEqual([]);
    expect(state.versionCalls).toBe(1);
    expect(state.albumCreates).toEqual([]);
    // One line for the instance, whatever the file count: the job log says why (the files fail one by one).
    expect(ctx.logs).toEqual([`warn: ${MESSAGE}`]);
  });

  it('asks nothing of the server for a call with no files', async () => {
    expect((await run([])).size).toBe(0);
    expect(state.versionCalls).toBe(0);
    expect(ctx.logs).toEqual([]);
  });

  it('asks the server once per job however many batches the files make', async () => {
    const results = await run(knownFiles(2500)); // three duplicate-check batches, each skipped unread

    expect(results.size).toBe(2500);
    expect([...results.values()].every((r) => r.status === 'skipped')).toBe(true);
    expect(state.versionCalls).toBe(1);
  });

  it('asks again for each job: the server may have been upgraded between two', async () => {
    await run(knownFiles(1));
    state.serverVersion = `${OTHER}.1.0`;
    const results = await run(knownFiles(1));

    expect(state.versionCalls).toBe(2);
    expect([...results.values()].map((r) => r.error)).toEqual([MESSAGE]);
  });

  it('fails the instance as any connection failure when the version call fails, and goes no further', async () => {
    server.use(http.get('*/api/server/version', () => HttpResponse.json({ message: 'down' }, { status: 502 })));

    const results = await run(await cardFiles(2));

    expect([...results.values()].map((r) => [r.status, r.error])).toEqual([
      ['failed', 'HTTP 502 Bad Gateway: down'],
      ['failed', 'HTTP 502 Bad Gateway: down'],
    ]);
    expect(state.uploads).toEqual([]);
  });

  it('keeps going when the server is the SDK major, whatever its minor', async () => {
    state.serverVersion = `${IMMICH_SDK_MAJOR}.99.0`;
    const results = await run(await cardFiles(1));

    expect([...results.values()].map((r) => r.status)).toEqual(['done']);
  });
});

describe('albums shared by concurrent jobs (C3-06)', () => {
  const taken = (count: number): Promise<MediaFile[]> => cardFiles(count);

  it('creates one album when two jobs on one server reach their album step together', async () => {
    state.albumListDelayMs = 40; // both lists are answered before either job has created anything
    // One after the other: both write DSC00001.JPG under the same dir, and a write that truncates it while the other's stat runs gives a size of 0
    // (the job then refuses the file as grown since the scan, and its album is never made).
    const first = await taken(2);
    const second = await taken(3);

    await Promise.all([run(first, { album_template: '{import_date}' }), run(second, { album_template: '{import_date}' })]);

    expect(state.albumCreates).toHaveLength(1);
    const album = [...state.albums.values()];
    expect(album).toHaveLength(1);
    // Both jobs' files joined the one album (the second job's files are the first's bytes again: their ids are the same assets).
    expect(state.albumAdds.map((a) => a.albumId)).toEqual([album[0]!.id, album[0]!.id]);
  });

  it('creates the album again once it is gone from Immich', async () => {
    state.albumListDelayMs = 10;
    const files = await taken(1);
    await run(files, { album_template: 'Shoot' });
    state.albums.clear(); // the owner deleted it in Immich
    await run(files, { album_template: 'Shoot' });

    expect(state.albumCreates).toEqual(['Shoot', 'Shoot']);
    expect(state.albums.get('Shoot')!.assetIds).toHaveLength(1);
  });

  it('lets two jobs of different albums on one server both create theirs', async () => {
    state.albumListDelayMs = 20;
    const first = await taken(1); // not Promise.all: see the first test of this block
    const second = await taken(2);

    await Promise.all([run(first, { album_template: 'Shoot one' }), run(second, { album_template: 'Shoot two' })]);

    expect(state.albumCreates.toSorted()).toEqual(['Shoot one', 'Shoot two']);
    expect(state.albums.get('Shoot one')!.assetIds.length).toBeGreaterThan(0);
    expect(state.albums.get('Shoot two')!.assetIds.length).toBeGreaterThan(0);
  });

  it('lets a job go on after another job’s album step failed', async () => {
    server.use(http.post('*/api/albums', () => HttpResponse.json({ message: 'no' }, { status: 500 }), { once: true }));
    const failed = await run(await taken(1), { album_template: 'Shoot' });
    expect([...failed.values()].map((r) => r.status)).toEqual(['done']);
    expect(ctx.logs.at(-1)).toBe('warn: Immich album "Shoot" not updated: HTTP 500 Internal Server Error: no');

    const next = await run(await taken(1), { album_template: 'Shoot' });
    expect([...next.values()].map((r) => r.status)).toEqual(['skipped']);
    expect(state.albums.get('Shoot')!.assetIds).toHaveLength(1);
  });
});

describe('the album queue (C3-06, R818)', () => {
  it('runs steps of one server and key one after the other, in the order asked', async () => {
    const events: string[] = [];
    const gate = Promise.withResolvers<void>();
    const first = inAlbumQueue('server key', async () => {
      events.push('first starts');
      await gate.promise;
      events.push('first ends');
    });
    const second = inAlbumQueue('server key', () => {
      events.push('second starts');
      return Promise.resolve();
    });
    await Promise.resolve();
    expect(events).toEqual(['first starts']);
    gate.resolve();
    await Promise.all([first, second]);
    expect(events).toEqual(['first starts', 'first ends', 'second starts']);
  });

  it('does not make a step of another key wait for a step in flight', async () => {
    const gate = Promise.withResolvers<void>();
    const held = inAlbumQueue('server one key', () => gate.promise);
    const other = await inAlbumQueue('server one other key', () => Promise.resolve('ran'));
    expect(other).toBe('ran');
    gate.resolve();
    await held;
  });

  it('is released by a step that rejects: the next step runs, and the caller sees the failure', async () => {
    const failing = inAlbumQueue('k', () => Promise.reject(new Error('step failed')));
    const next = inAlbumQueue('k', () => Promise.resolve('ran'));
    await expect(failing).rejects.toThrow('step failed');
    expect(await next).toBe('ran');
    expect(await inAlbumQueue('k', () => Promise.resolve('after'))).toBe('after');
  });
});

describe('validate', () => {
  it('accepts a parseable URL and a key', async () => {
    expect(await exporterWith().validate()).toEqual([]);
  });

  it('reports a URL that does not parse and an empty key', async () => {
    const exporter = immichExporter.create('immich-test', { ...ImmichConfigSchema.parse({ url: BASE, api_key: KEY }), url: 'not a url', api_key: '  ' });
    const problems = await exporter.validate();
    expect(problems).toHaveLength(2);
    expect(problems[0]).toBe('The Immich URL does not parse');
    expect(problems[1]).toContain('API key');
  });
});

describe('validate: a URL that does not parse is never echoed (R774)', () => {
  it.each(['http://u:pa ss@[', 'http://u:pw#frag@[', 'http://bob:s3cret@[', 'http://u:p/q?x@['])('%s', async (url) => {
    const exporter = immichExporter.create('immich-test', { ...ImmichConfigSchema.parse({ url: BASE, api_key: KEY }), url });
    expect(URL.canParse(url)).toBe(false);
    const problems = await exporter.validate();
    expect(problems).toEqual(['The Immich URL does not parse']);
    for (const secret of ['pa ss', 'pw', 's3cret', 'frag', 'u:p']) expect(problems.join(' ')).not.toContain(secret);
  });
});

describe('test()', () => {
  it('names the server version and the user', async () => {
    expect(await exporterWith().test!()).toEqual({ ok: true, message: `Immich ${IMMICH_SDK_MAJOR}.3.1 as tom` });
  });

  it("fails with the job's own sentence when the server major differs from the SDK major (R819)", async () => {
    state.serverVersion = `${IMMICH_SDK_MAJOR + 1}.0.0`;
    expect(await exporterWith().test!()).toEqual({
      ok: false,
      message: `Immich server major ${IMMICH_SDK_MAJOR + 1} differs from AIM's SDK major ${IMMICH_SDK_MAJOR}; use the Immich (CLI) exporter`,
    });
  });

  it('is not ok with Invalid API key when the key is refused', async () => {
    expect(await exporterWith({ api_key: 'wrong-key' }).test!()).toEqual({ ok: false, message: 'Invalid API key' });
  });

  it('is not ok with the reason and its cause when the server cannot be reached', async () => {
    const port = await closedPort();
    const url = `http://127.0.0.1:${port}`;
    server.use(http.all(`${url}/*`, () => passthrough()));

    expect(await exporterWith({ url }).test!()).toEqual({ ok: false, message: `fetch failed: connect ECONNREFUSED 127.0.0.1:${port}` });
  });
});

describe('a redirect (R756, C3-02)', () => {
  const ELSEWHERE = 'https://elsewhere.test';
  let reached: string[];
  beforeEach(() => {
    reached = [];
    // Followed, the redirect would carry x-api-key to another origin.
    server.use(
      http.all(`${BASE}/*`, () => new HttpResponse(null, { status: 302, statusText: 'Found', headers: { location: `${ELSEWHERE}/final` } })),
      http.all(`${ELSEWHERE}/*`, ({ request }) => {
        reached.push(`${request.method} ${request.url} ${request.headers.get('x-api-key') ?? ''}`);
        return HttpResponse.json({});
      }),
    );
  });

  it('is not followed by test(): not ok, telling the user to set the final address', async () => {
    expect(await exporterWith().test!()).toEqual({ ok: false, message: '302 Found — set the final address' });
    expect(reached).toEqual([]);
  });

  it('fails every file of the instance with that text, and the key never reaches the other origin', async () => {
    const results = await run(await cardFiles(2));
    expect([...results.values()].map((r) => [r.status, r.error])).toEqual([
      ['failed', '302 Found — set the final address'],
      ['failed', '302 Found — set the final address'],
    ]);
    expect(reached).toEqual([]);
  });
});

describe('an upload that is answered with a redirect (R756)', () => {
  it('fails the file with the same text and sends nothing on to the other origin', async () => {
    const [file] = await cardFiles(1);
    server.use(http.post(`${BASE}/api/assets`, () => new HttpResponse(null, { status: 307, statusText: 'Temporary Redirect', headers: { location: 'https://elsewhere.test/final' } })));
    const results = await run([file!]);
    expect([...results.values()].map((r) => [r.status, r.error])).toEqual([['failed', '307 Temporary Redirect — set the final address']]);
  });
});

describe('majorOf', () => {
  it.each([
    ['2.3.1', 2],
    ['v1.136.0', 1],
    ['10.0.0-rc.1', 10],
    [' 3 ', 3],
  ])('%s → %d', (version, major) => {
    expect(majorOf(version)).toBe(major);
  });

  it('is NaN for something that is not a version', () => {
    expect(majorOf('latest')).toBeNaN();
  });

  it('reads IMMICH_SDK_MAJOR from the installed @immich/sdk', () => {
    const pkgPath = path.resolve(import.meta.dirname, '../../node_modules/@immich/sdk/package.json');
    const { version } = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version: string };
    expect(IMMICH_SDK_MAJOR).toBe(majorOf(version));
    expect(Number.isInteger(IMMICH_SDK_MAJOR)).toBe(true);
  });
});

describe('mapBulkCheck', () => {
  it('maps each result id to whether it is a duplicate, with the existing asset id', () => {
    const map = mapBulkCheck({
      results: [
        { id: '0', action: 'accept' },
        { id: '1', action: 'reject', reason: 'duplicate', assetId: 'asset-b' },
        { id: '2', action: 'reject', reason: 'unsupported-format' },
        { id: '3', action: 'reject', reason: 'duplicate', assetId: 'asset-d', isTrashed: true },
        { id: '4', action: 'reject', reason: 'duplicate', assetId: 'asset-e', isTrashed: false },
      ],
    });
    expect([...map]).toEqual([
      ['0', { duplicate: false }],
      ['1', { duplicate: true, assetId: 'asset-b', trashed: false }],
      ['2', { duplicate: false }],
      ['3', { duplicate: true, assetId: 'asset-d', trashed: true }],
      ['4', { duplicate: true, assetId: 'asset-e', trashed: false }],
    ]);
  });

  it('is empty for no results', () => {
    expect(mapBulkCheck({ results: [] }).size).toBe(0);
  });
});

describe('fileCreatedAt', () => {
  const photo = (over: Partial<MediaFile> = {}): MediaFile => ({
    path: '/card/DSC00001.JPG',
    relpath: 'DCIM/100MSDCF/DSC00001.JPG',
    size: 1,
    mtime: MTIME,
    kind: 'photo',
    fileRowId: 1,
    taken: TAKEN,
    ...over,
  });

  it.each([
    ['UTC', '2026-10-23T14:30:12.000Z'],
    ['Europe/Berlin', '2026-10-23T12:30:12.000Z'],
    ['America/New_York', '2026-10-23T18:30:12.000Z'],
    ['Asia/Kolkata', '2026-10-23T09:00:12.000Z'],
  ])('reads the capture wall clock in %s', (tz, iso) => {
    expect(fileCreatedAt(photo(), tz).toISOString()).toBe(iso);
  });

  it('follows the zone offset of the capture date, not of today', () => {
    const winter = { year: 2026, month: 1, day: 15, hour: 12, minute: 0, second: 0 };
    expect(fileCreatedAt(photo({ taken: winter }), 'Europe/Berlin').toISOString()).toBe('2026-01-15T11:00:00.000Z');
  });

  it('uses the process zone without a tz', () => {
    expect(fileCreatedAt(photo()).getTime()).toBe(new Date(2026, 9, 23, 14, 30, 12).getTime());
  });

  it('is what export() sends, read in the context tz (Asia/Tokyo) whatever the process zone', async () => {
    await ctx.cleanup();
    ctx = makeTestContext({ tz: 'Asia/Tokyo' });

    await run(await cardFiles(1));

    expect(state.uploads.map((u) => u.fileCreatedAt)).toEqual(['2026-10-23T05:30:12.000Z']);
  });

  it('falls back to taken_at, then to the mtime', () => {
    expect(fileCreatedAt(photo({ taken: undefined, taken_at: '2026-10-23T14:30:12' }), 'UTC').toISOString()).toBe('2026-10-23T14:30:12.000Z');
    expect(fileCreatedAt(photo({ taken: undefined }), 'UTC').getTime()).toBe(MTIME);
  });

  it("uses the job's import time for a file with no usable date, never 1970 (R150)", () => {
    const imported = { year: 2026, month: 10, day: 30, hour: 9, minute: 15, second: 0 };
    const undated = photo({ taken: undefined, mtime: 0 });
    expect(fileCreatedAt(undated, 'Europe/Berlin', imported).toISOString()).toBe('2026-10-30T08:15:00.000Z');
    expect(fileModifiedAt(undated, 'Europe/Berlin', imported).toISOString()).toBe('2026-10-30T08:15:00.000Z');
    expect(fileCreatedAt(photo({ taken: undefined, mtime: Date.UTC(1989, 11, 31, 22) }), 'UTC', imported).toISOString()).toBe(
      '2026-10-30T09:15:00.000Z',
    );
    // A capture date sets fileCreatedAt; an mtime before 1990 still never reaches fileModifiedAt.
    expect(fileCreatedAt(photo({ mtime: 0 }), 'UTC', imported).toISOString()).toBe('2026-10-23T14:30:12.000Z');
    expect(fileModifiedAt(photo({ mtime: 0 }), 'UTC', imported).toISOString()).toBe('2026-10-30T09:15:00.000Z');
    expect(fileCreatedAt(photo({ taken: undefined }), 'UTC', imported).getTime()).toBe(MTIME);
    expect(fileModifiedAt(photo(), 'UTC', imported).getTime()).toBe(MTIME);
  });
});
