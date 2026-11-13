import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { HttpResponse, delay, http } from 'msw';
import { setupServer } from 'msw/node';
import { z } from 'zod';
import { takesOf } from '@aim/core/plugins';
import type { Exporter, FileResult, MediaFile } from '@aim/core/plugins';
import { AppSettingsSchema } from '@aim/core/settings';
import { defaultImportRoot } from '@aim/core/platform';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { fakeEmbyFamily, fakePlex } from '../../test/msw/media-server.ts';
import type { FakeMediaServer } from '../../test/msw/media-server.ts';
import { CONFIG_DIR_REFUSED } from './folder.ts';
import { MediaServerConfigSchema, isUnderAny, mediaServerExporter, staticFolder } from './media-server.ts';

const KEY = 'sekrit-api-key-0042';
const LIBRARIES = [
  { id: 'lib-home', name: 'Home videos' },
  { id: 'lib-other', name: 'Other' },
];
/** Plex's libraries index the temp dir, so the folder check finds every test root inside them; the cases of that check say otherwise. */
const PLEX_LIBRARIES = [
  { id: '7', name: 'Home videos', paths: [tmpdir()] },
  { id: '9', name: 'Other', paths: [tmpdir()] },
];

interface Flavour {
  server: 'jellyfin' | 'emby' | 'plex';
  name: string;
  base: string;
  library: string;
  fake(opts?: { rescanStatus?: number; key?: string }): FakeMediaServer;
}

const FLAVOURS: Flavour[] = [
  {
    server: 'jellyfin',
    name: 'Jellyfin',
    base: 'http://jellyfin.test:8096',
    library: 'lib-home',
    fake: (o) => fakeEmbyFamily('http://jellyfin.test:8096', 'jellyfin', { key: o?.key ?? KEY, libraries: LIBRARIES, rescanStatus: o?.rescanStatus }),
  },
  {
    server: 'emby',
    name: 'Emby',
    base: 'http://emby.test:8096',
    library: 'lib-home',
    fake: (o) => fakeEmbyFamily('http://emby.test:8096', 'emby', { key: o?.key ?? KEY, libraries: LIBRARIES, rescanStatus: o?.rescanStatus, version: '4.8.10.0' }),
  },
  {
    server: 'plex',
    name: 'Plex',
    base: 'http://plex.test:32400',
    library: '7',
    fake: (o) => fakePlex('http://plex.test:32400', { key: o?.key ?? KEY, libraries: PLEX_LIBRARIES, rescanStatus: o?.rescanStatus }),
  },
];

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const DAY = 24 * 3600 * 1000;
const MTIME = Date.UTC(2026, 9, 23, 14, 30, 12);

let temp: string[] = [];
let ctx: TestExportContext;
beforeEach(() => {
  ctx = makeTestContext({ bytesTotal: 0 });
});
afterEach(async () => {
  await ctx.cleanup();
  await Promise.all(temp.map((dir) => rm(dir, { recursive: true, force: true })));
  temp = [];
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  temp.push(dir);
  return dir;
}

/** Video files on a card, one per entry of `days` (their modification day: the default layout files them by date). */
async function clips(days: number[]): Promise<MediaFile[]> {
  const card = await tempDir('aim-media-card-');
  const files: MediaFile[] = [];
  for (const [i, offset] of days.entries()) {
    const relpath = `PRIVATE/M4ROOT/CLIP/C000${i + 1}.MP4`;
    const file = path.join(card, ...relpath.split('/'));
    const mtime = MTIME + offset * DAY;
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, Buffer.alloc(64 + i, i + 1));
    await utimes(file, mtime / 1000, mtime / 1000);
    files.push({ path: file, relpath, size: (await stat(file)).size, mtime, kind: 'video', fileRowId: i + 1 });
  }
  return files;
}

interface Made {
  exporter: Exporter;
  root: string;
}

async function made(flavour: Flavour, extra: Record<string, unknown> = {}): Promise<Made> {
  const root = await tempDir('aim-media-root-');
  const config = MediaServerConfigSchema.parse({ server: flavour.server, url: flavour.base, api_key: KEY, library: flavour.library, root, ...extra });
  return { exporter: mediaServerExporter.create('media', config), root };
}

/** What the importer does for an instance: the files through `export`, then `afterJob` with every result. */
async function runJob(exporter: Exporter, files: MediaFile[]): Promise<FileResult[]> {
  const results: FileResult[] = [];
  for await (const r of exporter.export(files, ctx)) results.push(r);
  await exporter.afterJob?.(ctx, results);
  return results;
}

const statuses = (results: FileResult[]): string[] => results.map((r) => r.status);

describe('the folder check helpers', () => {
  it('cuts a folder that holds a template at the last whole segment before its first brace', () => {
    expect([staticFolder('/import/plex'), staticFolder('/import/plex/{YYYY}/{MM}'), staticFolder('/import/pl{x}'), staticFolder('{card}')]).toEqual([
      '/import/plex',
      '/import/plex',
      '/import',
      '',
    ]);
  });

  it('cuts a Windows-style templated root on its backslashes, and a mixed one at the first brace on either slash (124)', () => {
    expect([
      staticFolder('D:\\Photos\\{YYYY}\\{MM}'),
      staticFolder('D:\\Photos\\Plex'),
      staticFolder('D:\\Photos/{YYYY}\\{MM}'),
      staticFolder('C:\\{YYYY}'),
      staticFolder('\\\\nas\\media\\pl{x}'),
    ]).toEqual(['D:\\Photos', 'D:\\Photos\\Plex', 'D:\\Photos', 'C:\\', '\\\\nas\\media']);
  });

  it('takes a folder as inside a library folder when it is that folder or below it, on segment boundaries, either slash', () => {
    expect(isUnderAny('/data/photos', ['/data/photos'])).toBe(true);
    expect(isUnderAny('/data/photos/2026/a', ['/other', '/data/photos/'])).toBe(true);
    expect(isUnderAny('C:\\Media\\Photos\\2026', ['C:/Media/Photos'])).toBe(true);
    expect(isUnderAny('/data/photos2', ['/data/photos'])).toBe(false);
    expect(isUnderAny('/data', ['/data/photos'])).toBe(false);
    expect(isUnderAny('/anything', ['/'])).toBe(true);
  });
});

describe('the config', () => {
  it('needs a server, a url and a key; photos are off and the library unchosen by default', () => {
    const parsed = MediaServerConfigSchema.parse({ server: 'plex', url: 'http://plex.lan:32400', api_key: 'k' });
    expect([parsed.photos, parsed.library, parsed.root, parsed.verify]).toEqual([false, '', defaultImportRoot(process.env), 'stream']);
    expect(MediaServerConfigSchema.safeParse({ url: 'http://x.lan', api_key: 'k' }).success).toBe(false);
    expect(MediaServerConfigSchema.safeParse({ server: 'plex', api_key: 'k' }).success).toBe(false);
    expect(MediaServerConfigSchema.safeParse({ server: 'plex', url: 'http://x.lan' }).success).toBe(false);
    expect(MediaServerConfigSchema.safeParse({ server: 'kodi', url: 'http://x.lan', api_key: 'k' }).success).toBe(false);
    expect(MediaServerConfigSchema.safeParse({ server: 'plex', url: 'ftp://x.lan', api_key: 'k' }).success).toBe(false);
  });

  it('refuses a root, a videos root and an audio root inside the config folder, at the field, and at job start (D12, C3-08)', async () => {
    const configDir = await tempDir('aim-media-config-');
    vi.stubEnv('AIM_CONFIG_DIR', configDir);
    try {
      const inside = path.join(configDir, 'scripts');
      const parse = (extra: object) => MediaServerConfigSchema.parse({ server: 'plex', url: 'http://x.lan', api_key: 'k', library: '7', ...extra });
      const settings = AppSettingsSchema.parse({});
      const aside = path.join(configDir, '..', 'aim-media-outside');
      expect(await mediaServerExporter.validate!(parse({ root: aside }), settings)).toEqual([]);
      expect(await mediaServerExporter.validate!(parse({ root: inside, videos_root: inside, audio_root: configDir }), settings)).toEqual([
        { path: 'root', message: CONFIG_DIR_REFUSED },
        { path: 'videos_root', message: CONFIG_DIR_REFUSED },
        { path: 'audio_root', message: CONFIG_DIR_REFUSED },
      ]);
      expect(await mediaServerExporter.create('m', parse({ root: inside })).validate(ctx)).toEqual([CONFIG_DIR_REFUSED]);
      // Test says the same before it asks the server anything or writes a probe (the server is not mocked here: any request would fail the test).
      expect(await mediaServerExporter.create('m', parse({ root: inside })).test!()).toEqual({ ok: false, message: CONFIG_DIR_REFUSED });
      expect(existsSync(inside)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses a login in the URL and a line break in the key (C3-05)', () => {
    const issues = (extra: object) => MediaServerConfigSchema.safeParse({ server: 'plex', url: 'http://x.lan', api_key: 'k', ...extra }).error?.issues.map((i) => i.message);
    expect(issues({ url: 'http://bob:s3cret@plex.lan:32400' })).toEqual(['Leave the user name and password out of the address']);
    expect(issues({ api_key: 'key\nx' })).toEqual(['Not a valid header value']);
    expect(MediaServerConfigSchema.parse({ server: 'plex', url: 'http://x.lan', api_key: ' k\n' }).api_key).toBe('k');
  });

  it("is the Folder exporter's fields without its manifest, ASC MHL and whole-card options, and keeps the layout check", () => {
    const keys = Object.keys(MediaServerConfigSchema.shape);
    expect(keys).toEqual(expect.arrayContaining(['server', 'url', 'api_key', 'library', 'photos', 'root', 'videos_root', 'folder_template', 'collision', 'verify']));
    expect(keys).not.toEqual(expect.arrayContaining(['write_manifest']));
    expect(keys).not.toEqual(expect.arrayContaining(['asc_mhl']));
    expect(keys).not.toEqual(expect.arrayContaining(['copy_all_files']));
    const bad = MediaServerConfigSchema.safeParse({ server: 'plex', url: 'http://x.lan', api_key: 'k', folder_template: '{nonsense}/{YYYY' });
    expect(bad.success).toBe(false);
  });

  it('marks the key secret and the library as a list the Test fills, in the schema the Settings form reads', () => {
    const schema = z.toJSONSchema(MediaServerConfigSchema, { io: 'input' }) as { properties: Record<string, Record<string, unknown>> };
    expect(schema.properties.api_key).toMatchObject({ secret: true });
    expect(schema.properties.library).toMatchObject({ options: 'test:libraries', title: 'Library', description: 'Press Test to load the list' });
    expect(schema.properties.photos).toMatchObject({ title: 'Photos too', default: false });
    expect(schema.properties.folder_template).toBeDefined();
  });

  it('takes videos only by default and photos too when asked (R597)', () => {
    const parse = (extra: object) => MediaServerConfigSchema.parse({ server: 'plex', url: 'http://x.lan', api_key: 'k', ...extra });
    expect([takesOf(mediaServerExporter, parse({})), takesOf(mediaServerExporter, parse({ photos: true }))]).toEqual([['video'], ['photo', 'video']]);
  });

  it('is a built-in that produces a local copy and supports a Test', () => {
    expect([mediaServerExporter.typeId, mediaServerExporter.displayName, mediaServerExporter.producesLocalCopy, mediaServerExporter.supportsTest]).toEqual([
      'media_server',
      'Media server (Jellyfin, Emby, Plex)',
      true,
      true,
    ]);
  });
});

describe.each(FLAVOURS)('$name', (flavour) => {
  let fake: FakeMediaServer;
  beforeEach(() => {
    fake = flavour.fake();
    server.use(...fake.handlers);
  });

  it('copies like the Folder exporter, then rescans exactly once, naming its library', async () => {
    const { exporter, root } = await made(flavour);
    const files = await clips([0]);
    const results = await runJob(exporter, files);

    expect(statuses(results)).toEqual(['done']);
    expect(results[0]!.location).toBe(path.join(root, '2026', '2026-10-23', 'C0001.MP4'));
    // One rescan, and for Plex one listing before it (the folder check); Jellyfin and Emby ask nothing else.
    expect(fake.rescans()).toHaveLength(1);
    expect(fake.listings()).toHaveLength(flavour.server === 'plex' ? 1 : 0);
    expect(fake.calls).toHaveLength(flavour.server === 'plex' ? 2 : 1);
    const [call] = fake.rescans();
    if (flavour.server === 'plex') {
      expect([call!.method, call!.path, call!.query]).toEqual(['GET', '/library/sections/7/refresh', { path: path.dirname(results[0]!.location!) }]);
    } else {
      expect([call!.method, call!.path]).toEqual(['POST', '/Items/lib-home/Refresh']);
      expect(call!.query).toMatchObject({ Recursive: 'true' });
    }
  });

  it('sends the key in the header the server names and nowhere else', async () => {
    const { exporter } = await made(flavour);
    await runJob(exporter, await clips([0]));
    const [call] = fake.rescans();
    expect(call!.token).toBe(KEY);
    expect(JSON.stringify(call!.query)).not.toContain(KEY);
    expect(call!.path).not.toContain(KEY);
    if (flavour.server === 'jellyfin') expect(call!.authorization).toBe(`MediaBrowser Token="${KEY}"`);
  });

  it('rescans once for a whole job, however many files it copied', async () => {
    const { exporter } = await made(flavour);
    const results = await runJob(exporter, await clips([0, 0, 0]));
    expect(statuses(results)).toEqual(['done', 'done', 'done']);
    expect(fake.rescans()).toHaveLength(1);
  });

  it('rescans on a second export too, which skips every file: the folder is cheap to look at and a lost rescan heals', async () => {
    const { exporter } = await made(flavour);
    const files = await clips([0, 0]);
    await runJob(exporter, files);
    const again = await runJob(exporter, files);
    expect(statuses(again)).toEqual(['skipped', 'skipped']);
    expect(fake.rescans()).toHaveLength(2);
  });

  it('asks nothing of the server when no file landed', async () => {
    const { exporter } = await made(flavour);
    const files = await clips([0, 1]);
    for (const f of files) await rm(f.path);
    const results = await runJob(exporter, files);
    expect(statuses(results)).toEqual(['failed', 'failed']);
    expect(fake.calls).toEqual([]);
  });

  it('copies the other files and rescans for them when one fails', async () => {
    const { exporter } = await made(flavour);
    const files = await clips([0, 0, 0]);
    await rm(files[1]!.path);
    const results = await runJob(exporter, files);
    expect(statuses(results)).toEqual(['done', 'failed', 'done']);
    expect(fake.rescans()).toHaveLength(1);
  });

  it('lists the libraries on Test, by id and name, with the key accepted and the version named', async () => {
    const { exporter } = await made(flavour);
    const result = await exporter.test!();
    const wanted = flavour.server === 'plex' ? PLEX_LIBRARIES : LIBRARIES;
    expect(result.ok).toBe(true);
    expect(result.options).toEqual({ libraries: wanted.map((l) => ({ value: l.id, label: l.name })) });
    expect(result.message).toMatch(new RegExp(`^${flavour.name} \\S+, 2 libraries; Writable`));
    expect(result.warning).toBeUndefined();
    expect(fake.rescans()).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it('refuses a key the server refuses on Test, with the status and never the key, and no list', async () => {
    server.resetHandlers(...flavour.fake({ key: 'another-key' }).handlers);
    const { exporter } = await made(flavour);
    const result = await exporter.test!();
    expect(result).toEqual({ ok: false, message: `${flavour.name} refused the API key (HTTP 401 Unauthorized)` });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it('says the chosen library is not on the server, still listing the ones that are', async () => {
    const { exporter } = await made(flavour, { library: 'nope' });
    const result = await exporter.test!();
    expect([result.ok, result.message]).toEqual([false, `${flavour.name} has no library "nope"`]);
    expect(result.options?.libraries).toHaveLength(2);
  });

  it('lists the libraries for a new instance that has none chosen yet, with a warning to pick one', async () => {
    const { exporter } = await made(flavour, { library: '' });
    const result = await exporter.test!();
    expect([result.ok, result.warning]).toEqual([true, 'No library is chosen yet: pick one from the list.']);
    expect(result.options?.libraries).toHaveLength(2);
  });

  it('reports a server nobody answers for as unreachable on Test, naming no address', async () => {
    server.resetHandlers(http.all(`${flavour.base}/*`, () => HttpResponse.error()));
    const { exporter } = await made(flavour);
    const result = await exporter.test!();
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(new RegExp(`^Cannot reach ${flavour.name}: `));
    expect(result.message).not.toContain('.test');
    expect(result.message).not.toContain(KEY);
  });

  it('checks the Folder roots first on Test and asks the server nothing when they fail', async () => {
    const card = await clips([0]);
    const { exporter } = await made(flavour, { root: card[0]!.path, create_root: false });
    const result = await exporter.test!();
    expect(result.ok).toBe(false);
    expect(result.message).toContain('not a directory');
    expect(fake.calls).toEqual([]);
  });

  it('answers a Test from the server itself when its answer is not a library list', async () => {
    server.resetHandlers(
      http.get(`${flavour.base}/Library/VirtualFolders`, () => Response.json({ not: 'a list' })),
      http.get(`${flavour.base}/library/sections`, () => Response.json({ nothing: 1 })),
    );
    const { exporter } = await made(flavour);
    expect(await exporter.test!()).toEqual({ ok: false, message: `${flavour.name} answered with something that is not a library list` });
  });

  it('validates offline: the Folder checks and a library chosen, with no request made', async () => {
    const chosen = await made(flavour);
    const unchosen = await made(flavour, { library: '' });
    expect(await chosen.exporter.validate(ctx)).toEqual([]);
    expect(await unchosen.exporter.validate(ctx)).toEqual(['Choose a library (press Test to list the server’s libraries)']);
    const noRoot = await made(flavour, { create_root: false, root: path.join(chosen.root, 'missing') });
    expect(await noRoot.exporter.validate(ctx)).toEqual([expect.stringContaining('Root does not exist')]);
    expect(fake.calls).toEqual([]);
  });
});

describe('Plex', () => {
  const plex = FLAVOURS[2]!;

  it('scans each distinct folder the job wrote, once, in the order they came up', async () => {
    const fake = plex.fake();
    server.use(...fake.handlers);
    const { exporter, root } = await made(plex);
    const results = await runJob(exporter, await clips([0, 0, 1, 2]));

    expect(statuses(results)).toEqual(['done', 'done', 'done', 'done']);
    expect(fake.rescans().map((c) => [c.path, c.query.path])).toEqual([
      ['/library/sections/7/refresh', path.join(root, '2026', '2026-10-23')],
      ['/library/sections/7/refresh', path.join(root, '2026', '2026-10-24')],
      ['/library/sections/7/refresh', path.join(root, '2026', '2026-10-25')],
    ]);
  });

  it('stops at the first folder the server refuses: one warning, the rest not asked', async () => {
    const fake = plex.fake({ rescanStatus: 500 });
    server.use(...fake.handlers);
    const { exporter } = await made(plex);
    const results = await runJob(exporter, await clips([0, 1, 2]));
    expect(statuses(results)).toEqual(['done', 'done', 'done']);
    expect(fake.rescans()).toHaveLength(1);
    expect(ctx.logs).toEqual(['warn: Plex rescan of 7 failed: HTTP 500 Internal Server Error']);
  });

  /** A fake Plex whose library 7 indexes `paths`; the exporter's root is made first, so the paths may be built from it. */
  const plexIndexing = (paths: string[], extra: { rescanStatus?: number } = {}) => {
    const fake = fakePlex(plex.base, { key: KEY, libraries: [{ id: '7', name: 'Home videos', paths }], ...extra });
    server.resetHandlers(...fake.handlers);
    return fake;
  };

  describe("the folder against the library's own folders", () => {
    const sentence = (folder: string, paths: string) => `The folder ${folder} is not one of the library's folders (${paths}): Plex will not index it`;

    it("warns on Test, still ok, when the folder is under none of the library's folders, naming them all", async () => {
      const { exporter, root } = await made(plex);
      plexIndexing(['/data/photos', '/data/more']);
      const result = await exporter.test!();
      expect([result.ok, result.warning]).toEqual([true, sentence(root, '/data/photos, /data/more')]);
      expect(result.options).toEqual({ libraries: [{ value: '7', label: 'Home videos' }] });
    });

    it("says nothing on Test when the folder is one of the library's folders or below one", async () => {
      const { exporter, root } = await made(plex);
      plexIndexing(['/data/photos', root]);
      expect((await exporter.test!()).warning).toBeUndefined();
      const below = await made(plex, { root: path.join(root, 'sub') });
      plexIndexing([root]);
      expect((await below.exporter.test!()).warning).toBeUndefined();
    });

    it('does not take a folder that only shares a name prefix for one inside the library', async () => {
      const { exporter, root } = await made(plex);
      plexIndexing([`${root}x`]);
      expect((await exporter.test!()).warning).toBe(sentence(root, `${root}x`));
    });

    it('checks the videos root, which is where the clips go, and the root too once photos are taken', async () => {
      const inside = await tempDir('aim-media-library-');
      const { exporter } = await made(plex, { videos_root: inside });
      plexIndexing([inside]);
      expect((await exporter.test!()).warning).toBeUndefined();
      const photos = await made(plex, { videos_root: inside, photos: true });
      expect((await photos.exporter.test!()).warning).toBe(sentence(photos.root, inside));
    });

    it('has no folder warning on Test with no library chosen, only the one to choose', async () => {
      const { exporter } = await made(plex, { library: '' });
      plexIndexing(['/data/photos']);
      expect((await exporter.test!()).warning).toBe('No library is chosen yet: pick one from the list.');
    });

    it('has no folder warning on Test for a library the server lists with no folders', async () => {
      const { exporter } = await made(plex);
      plexIndexing([]);
      expect((await exporter.test!()).warning).toBeUndefined();
    });

    it('writes the sentence to the job log once for the job, with one listing, and the scans still run', async () => {
      const { exporter, root } = await made(plex);
      const fake = plexIndexing(['/data/photos']);
      const results = await runJob(exporter, await clips([0, 0, 1, 2]));

      expect(statuses(results)).toEqual(['done', 'done', 'done', 'done']);
      expect(ctx.logs).toEqual([`warn: ${sentence(path.join(root, '2026', '2026-10-23'), '/data/photos')}`]);
      expect(fake.listings()).toHaveLength(1);
      expect(fake.rescans()).toHaveLength(3);
      expect(fake.calls[0]!.path).toBe('/library/sections');
    });

    it('logs nothing for a job whose folders are all inside the library', async () => {
      const { exporter, root } = await made(plex);
      const fake = plexIndexing([root]);
      await runJob(exporter, await clips([0, 1]));
      expect(ctx.logs).toEqual([]);
      expect([fake.listings().length, fake.rescans().length]).toEqual([1, 2]);
    });

    it('asks the server nothing at job time when no file landed', async () => {
      const { exporter } = await made(plex);
      const fake = plexIndexing(['/data/photos']);
      const files = await clips([0]);
      await rm(files[0]!.path);
      await runJob(exporter, files);
      expect(fake.calls).toEqual([]);
      expect(ctx.logs).toEqual([]);
    });

    it('logs a library list the server refuses as its own warning, and the partial scans still run', async () => {
      const { exporter } = await made(plex);
      const fake = plexIndexing(['/data/photos']);
      server.use(http.get(`${plex.base}/library/sections`, () => new HttpResponse(null, { status: 500, statusText: 'Internal Server Error' })));
      const results = await runJob(exporter, await clips([0, 1]));
      expect(statuses(results)).toEqual(['done', 'done']);
      expect(ctx.logs).toEqual(['warn: Plex library list failed, the folder check was skipped: HTTP 500 Internal Server Error']);
      expect(fake.rescans()).toHaveLength(2);
    });

    it('logs a list that cannot be reached and a scan that fails as two lines, one from each', async () => {
      const { exporter } = await made(plex);
      plexIndexing(['/data/photos'], { rescanStatus: 503 });
      server.use(http.get(`${plex.base}/library/sections`, () => HttpResponse.error()));
      await runJob(exporter, await clips([0]));
      expect(ctx.logs).toHaveLength(2);
      expect(ctx.logs[0]).toMatch(/^warn: Plex library list failed, the folder check was skipped: /);
      expect(ctx.logs[1]).toBe('warn: Plex rescan of 7 failed: HTTP 503 Service Unavailable');
    });

    it('scans without a word when the list is not one it can read, since the check cannot be made', async () => {
      const { exporter } = await made(plex);
      const fake = plexIndexing(['/data/photos']);
      server.use(http.get(`${plex.base}/library/sections`, () => Response.json({ nothing: 1 })));
      await runJob(exporter, await clips([0]));
      expect(ctx.logs).toEqual([]);
      expect(fake.rescans()).toHaveLength(1);
    });
  });

  it('puts the library into the path as one segment, whatever it holds', async () => {
    const paths: string[] = [];
    server.use(
      http.get('http://plex.test:32400/*', ({ request }) => {
        paths.push(new URL(request.url).pathname);
        return new HttpResponse(null, { status: 200 });
      }),
    );
    const { exporter } = await made(plex, { library: '../identity' });
    await runJob(exporter, await clips([0]));
    // The listing first (the folder check; its empty answer is no list, so it finds nothing to say), then the scan.
    expect(paths).toEqual(['/library/sections', '/library/sections/..%2Fidentity/refresh']);
  });
});

describe('Jellyfin and Emby', () => {
  it.each(FLAVOURS.slice(0, 2))('$name makes one refresh call for a job that wrote several folders', async (flavour) => {
    const fake = flavour.fake();
    server.use(...fake.handlers);
    const { exporter } = await made(flavour);
    await runJob(exporter, await clips([0, 1, 2]));
    expect(fake.rescans()).toHaveLength(1);
    expect(fake.listings()).toEqual([]);
  });
});

describe.each(FLAVOURS)('$name, when the rescan fails', (flavour) => {
  it('logs one warning naming the server and the library, and the files stay done (R597)', async () => {
    const fake = flavour.fake({ rescanStatus: 503 });
    server.use(...fake.handlers);
    const { exporter } = await made(flavour);
    const results = await runJob(exporter, await clips([0, 0]));
    expect(statuses(results)).toEqual(['done', 'done']);
    expect(ctx.logs).toEqual([`warn: ${flavour.name} rescan of ${flavour.library} failed: HTTP 503 Service Unavailable`]);
    expect(ctx.logs.join('\n')).not.toContain(KEY);
  });

  /** Plex lists its sections before the first scan (the folder check): a server that fails every call fails that listing too, with its own line. */
  const rescanLines = (): string[] => ctx.logs.filter((l) => !l.includes('library list failed'));
  const listingLines = (): string[] => ctx.logs.filter((l) => l.includes('library list failed'));

  it('logs the refusal of a key the server no longer accepts as that warning too', async () => {
    server.use(...flavour.fake({ key: 'rotated' }).handlers);
    const { exporter } = await made(flavour);
    const results = await runJob(exporter, await clips([0]));
    expect(statuses(results)).toEqual(['done']);
    expect(rescanLines()).toEqual([`warn: ${flavour.name} rescan of ${flavour.library} failed: HTTP 401 Unauthorized`]);
    expect(listingLines()).toHaveLength(flavour.server === 'plex' ? 1 : 0);
  });

  it('logs a server that cannot be reached as that warning, without the address', async () => {
    server.use(http.all(`${flavour.base}/*`, () => HttpResponse.error()));
    const { exporter } = await made(flavour);
    const results = await runJob(exporter, await clips([0]));
    expect(statuses(results)).toEqual(['done']);
    expect(rescanLines()).toHaveLength(1);
    expect(rescanLines()[0]).toMatch(new RegExp(`^warn: ${flavour.name} rescan of ${flavour.library} failed: `));
    expect(ctx.logs.join(' ')).not.toContain('.test');
    expect(listingLines()).toHaveLength(flavour.server === 'plex' ? 1 : 0);
  });

  it('logs a redirect as a failure rather than following it to another address', async () => {
    server.use(http.all(`${flavour.base}/*`, () => new Response(null, { status: 302, statusText: 'Found', headers: { location: 'http://elsewhere.test/' } })));
    const { exporter } = await made(flavour);
    await runJob(exporter, await clips([0]));
    expect(rescanLines()).toEqual([`warn: ${flavour.name} rescan of ${flavour.library} failed: HTTP 302 Found`]);
    expect(listingLines()).toHaveLength(flavour.server === 'plex' ? 1 : 0);
  });

  it('gives up on a server that never answers when the job is cancelled', async () => {
    let arrived: () => void = () => undefined;
    const requested = new Promise<void>((resolve) => (arrived = resolve));
    server.use(
      http.all(`${flavour.base}/*`, () => {
        arrived();
        return delay('infinite');
      }),
    );
    const { exporter } = await made(flavour);
    const files = await clips([0]);
    const results: FileResult[] = [];
    for await (const r of exporter.export(files, ctx)) results.push(r);
    const pending = exporter.afterJob!(ctx, results);
    await requested;
    ctx.cancel();
    await pending;
    expect(ctx.logs).toEqual([`warn: ${flavour.name} rescan of ${flavour.library} failed: request aborted`]);
  });
});

describe('a later file never replaces what an earlier one of the job placed (R789)', () => {
  const [jellyfin] = FLAVOURS;
  beforeEach(() => {
    server.use(...jellyfin!.fake().handlers);
  });

  it('gives a second clip whose name differs only in case `_1` under collision overwrite on a case-sensitive worker, so the first’s bytes stay', async () => {
    const card = await tempDir('aim-media-card-');
    const contents = new Map([
      ['PRIVATE/M4ROOT/CLIP/C0001.MP4', 'clip one, longer'],
      ['DCIM/100GOPRO/C0001.mp4', 'clip two'],
    ]);
    const files = await Promise.all(
      [...contents].map(async ([relpath, content], i): Promise<MediaFile> => {
        const file = path.join(card, ...relpath.split('/'));
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, content);
        await utimes(file, MTIME / 1000, MTIME / 1000);
        return { path: file, relpath, size: content.length, mtime: MTIME, kind: 'video', fileRowId: i + 1 };
      }),
    );
    const { exporter, root } = await made(jellyfin!, { collision: 'overwrite' });
    // The Linux worker in the container writing to a case-insensitive share: the claims must fold case whatever the platform says.
    const real = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...real, value: 'linux' });
    const results = await runJob(exporter, files).finally(() => Object.defineProperty(process, 'platform', real));
    const day = path.join(root, '2026', '2026-10-23');
    expect(results.map((r) => [r.status, r.location])).toEqual([
      ['done', path.join(day, 'C0001.MP4')],
      ['done', path.join(day, 'C0001_1.mp4')],
    ]);
    const held = await Promise.all(results.map((r) => readFile(r.location!, 'utf8')));
    expect(held).toEqual([...contents.values()]);
  });
});
