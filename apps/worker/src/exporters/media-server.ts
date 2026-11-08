import path from 'node:path';
import { z } from 'zod';
import { refineLayout } from '@aim/core/layout';
import type { ExportContext, Exporter, ExporterType, FileResult, MediaFile, TestOption, TestResult } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';
import { joinUrl } from '../notifiers/http.ts';
import { FolderConfigSchema, folderExporter } from './folder.ts';
import { getJson, httpRequest } from './http.ts';
import type { HttpAnswer, JsonAnswer } from './http.ts';

/** The folder options the copy leaves to this type: the manifest, the ASC MHL generation and the whole-card copy are the Folder exporter's. */
const FOLDER_ONLY = { write_manifest: true, asc_mhl: true, copy_all_files: true } as const;

/** The Folder exporter's fields without those (`.omit` is refused on the refined schema, so from its plain shape). */
const FOLDER_SHAPE = z.object(FolderConfigSchema.shape).omit(FOLDER_ONLY).shape;

export const MediaServerConfigSchema = z
  .object({
    server: z.enum(['jellyfin', 'emby', 'plex']).meta({ title: 'Server', description: 'Which media server answers at the address' }),
    url: z.url({ protocol: /^https?$/ }).meta({ title: 'URL', description: 'Where the server answers, such as http://jellyfin.lan:8096 or http://plex.lan:32400' }),
    api_key: z
      .string()
      .min(1)
      .meta({
        secret: true,
        title: 'API key',
        description: 'Jellyfin and Emby: a key from the Dashboard (Advanced, API Keys). Plex: your X-Plex-Token',
      }),
    library: z
      .string()
      .trim()
      .default('')
      .meta({ options: 'test:libraries', title: 'Library', description: 'Press Test to load the list' }),
    photos: z.boolean().default(false).meta({ title: 'Photos too', description: 'Videos only by default (home videos)' }),
    ...FOLDER_SHAPE,
  })
  .superRefine(refineLayout);
export type MediaServerConfig = z.infer<typeof MediaServerConfigSchema>;

type Server = MediaServerConfig['server'];

const NAMES: Readonly<Record<Server, string>> = { jellyfin: 'Jellyfin', emby: 'Emby', plex: 'Plex' };

/** The rescan is a single quick call: it gives up after this long. */
const RESCAN_TIMEOUT_MS = 30_000;
/** A Test makes up to three calls and the web app waits 30 s for all of them. */
const TEST_TIMEOUT_MS = 8_000;

/** The Folder exporter's config out of this one: its own fields, the three it does not offer left at their defaults. */
const folderConfigOf = (config: MediaServerConfig) => FolderConfigSchema.parse(config);

/** The media kinds the type receives: videos, and photos when `photos` is on (R597). */
const kindsOf = (config: MediaServerConfig) => (config.photos ? (['photo', 'video'] as const) : (['video'] as const));

/** The headers a server wants its key in; the key never goes anywhere else. */
function headersOf(config: MediaServerConfig): Record<string, string> {
  switch (config.server) {
    case 'plex':
      return { 'X-Plex-Token': config.api_key, Accept: 'application/json' };
    case 'jellyfin':
      // X-Emby-Token is what both servers' API-key docs name; Jellyfin's own scheme is the Authorization header, so it gets both.
      return { 'X-Emby-Token': config.api_key, Authorization: `MediaBrowser Token="${config.api_key}"`, Accept: 'application/json' };
    case 'emby':
      return { 'X-Emby-Token': config.api_key, Accept: 'application/json' };
  }
}

/** The server's address for `endpoint` (no leading slash), with `query` appended. */
function urlOf(config: MediaServerConfig, endpoint: string, query: Record<string, string> = {}): string {
  const url = new URL(joinUrl(config.url, endpoint));
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return url.href;
}

const failure = (answer: HttpAnswer): string => `HTTP ${answer.status} ${answer.statusText}`.trim();
const isSuccess = (answer: HttpAnswer): boolean => answer.status >= 200 && answer.status < 300;

/** One call of a rescan: Jellyfin and Emby refresh the library's item, Plex scans a folder inside its section. */
interface Rescan {
  method: 'GET' | 'POST';
  url: string;
}

/**
 * The calls that make the server look at what a job wrote: one refresh of the chosen library for Jellyfin and Emby
 * (`POST /Items/{id}/Refresh` with `Recursive`), a partial scan of each distinct folder for Plex
 * (`GET /library/sections/{key}/refresh?path=<folder>`).
 */
function rescansOf(config: MediaServerConfig, folders: readonly string[]): Rescan[] {
  const library = encodeURIComponent(config.library);
  if (config.server === 'plex') {
    return folders.map((folder) => ({ method: 'GET', url: urlOf(config, `library/sections/${library}/refresh`, { path: folder }) }));
  }
  const url = urlOf(config, `Items/${library}/Refresh`, {
    Recursive: 'true',
    MetadataRefreshMode: 'Default',
    ImageRefreshMode: 'Default',
    ReplaceAllMetadata: 'false',
    ReplaceAllImages: 'false',
  });
  return [{ method: 'POST', url }];
}

/** The distinct folders the job's files are in: where a copy landed, or where it already was. A failed file left nothing. */
function foldersOf(results: readonly FileResult[]): string[] {
  const here = results.filter((r) => r.status !== 'failed' && r.location !== undefined).map((r) => path.dirname(r.location!));
  return [...new Set(here)];
}

/**
 * Asks the server to rescan what the job wrote, after the files (R597). A refusal or an unreachable server is one warning line and
 * nothing else: the files are copied, the job's status stays, nobody is notified. Calls go one after the other and the first
 * failure ends them, since a server that refuses one folder refuses the next, and each failure could take the whole timeout.
 */
async function rescan(config: MediaServerConfig, ctx: ExportContext, results: readonly FileResult[]): Promise<void> {
  const folders = foldersOf(results);
  if (folders.length === 0) return;
  try {
    for (const call of rescansOf(config, folders)) {
      // In turn by design, so S9382 (await in a loop) is waived: the first failure ends them, and a many-day card must not become parallel scans.
      const answer = await httpRequest(call.method, call.url, { headers: headersOf(config), timeoutMs: RESCAN_TIMEOUT_MS, signal: ctx.signal }); // NOSONAR
      if (!isSuccess(answer)) throw new Error(failure(answer));
    }
  } catch (e) {
    ctx.log('warn', `${NAMES[config.server]} rescan of ${config.library} failed: ${messageOf(e)}`);
  }
}

/** What a server's library list holds, or why it could not be read. */
type Listing = { ok: true; libraries: TestOption[] } | { ok: false; message: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Jellyfin and Emby: `[{ Name, ItemId }]`. */
function virtualFolders(json: unknown): TestOption[] | undefined {
  if (!Array.isArray(json)) return undefined;
  return json.filter(isRecord).flatMap((f) => (typeof f.ItemId === 'string' && typeof f.Name === 'string' ? [{ value: f.ItemId, label: f.Name }] : []));
}

/** Plex: `{ MediaContainer: { Directory: [{ key, title }] } }`; a server with no library has no `Directory`. */
function plexSections(json: unknown): TestOption[] | undefined {
  const container = isRecord(json) ? json.MediaContainer : undefined;
  if (!isRecord(container)) return undefined;
  const sections: unknown[] = Array.isArray(container.Directory) ? container.Directory : [];
  return sections
    .filter(isRecord)
    .flatMap((d) => ((typeof d.key === 'string' || typeof d.key === 'number') && typeof d.title === 'string' ? [{ value: String(d.key), label: d.title }] : []));
}

/** An answer that is not a list: a key the server refused (401, 403), any other status, or a body that is not what the API documents. */
function refusal(name: string, answer: JsonAnswer): string {
  if (answer.status === 401 || answer.status === 403) return `${name} refused the API key (${failure(answer)})`;
  if (!isSuccess(answer)) return `${name} answered ${failure(answer)}`;
  return `${name} answered with something that is not a library list`;
}

async function listLibraries(config: MediaServerConfig, ctx?: Pick<ExportContext, 'signal'>): Promise<Listing> {
  const name = NAMES[config.server];
  const plex = config.server === 'plex';
  let answer: JsonAnswer;
  try {
    answer = await getJson(urlOf(config, plex ? 'library/sections' : 'Library/VirtualFolders'), {
      headers: headersOf(config),
      timeoutMs: TEST_TIMEOUT_MS,
      signal: ctx?.signal,
    });
  } catch (e) {
    return { ok: false, message: `Cannot reach ${name}: ${messageOf(e)}` };
  }
  const parse = plex ? plexSections : virtualFolders;
  const libraries = isSuccess(answer) ? parse(answer.json) : undefined;
  return libraries === undefined ? { ok: false, message: refusal(name, answer) } : { ok: true, libraries };
}

/** The server's version, when it says: from the unauthenticated info endpoint. Only a nicety for the Test message. */
async function versionOf(config: MediaServerConfig): Promise<string | undefined> {
  const plex = config.server === 'plex';
  try {
    const answer = await getJson(urlOf(config, plex ? 'identity' : 'System/Info/Public'), {
      headers: { Accept: 'application/json' },
      timeoutMs: TEST_TIMEOUT_MS,
    });
    const info = plex && isRecord(answer.json) ? answer.json.MediaContainer : answer.json;
    const version = isRecord(info) ? info.Version ?? info.version : undefined;
    return isSuccess(answer) && typeof version === 'string' ? version : undefined;
  } catch {
    return undefined;
  }
}

const countOf = (n: number): string => `${n} ${n === 1 ? 'library' : 'libraries'}`;

/**
 * The Folder checks first (the copy needs its roots), then the server: the key is accepted and the libraries listed, which the form
 * offers as the Library choices. The chosen library must be one of them; with none chosen yet the Test still lists them, with a warning.
 */
async function testServer(config: MediaServerConfig, folder: Exporter): Promise<TestResult> {
  const copy = await folder.test!();
  if (!copy.ok) return copy;
  const listing = await listLibraries(config);
  if (!listing.ok) return { ok: false, message: listing.message };
  const version = await versionOf(config);
  const name = NAMES[config.server];
  const message = `${[name, version].filter((p) => p !== undefined).join(' ')}, ${countOf(listing.libraries.length)}; ${copy.message}`;
  const options = { libraries: listing.libraries };
  if (config.library === '') return { ok: true, message, warning: 'No library is chosen yet: pick one from the list.', options };
  if (!listing.libraries.some((l) => l.value === config.library)) {
    return { ok: false, message: `${name} has no library "${config.library}"`, options };
  }
  return { ok: true, message, options };
}

/**
 * Copies with the Folder exporter's code (every result is its own, the location the destination path), then asks the server to rescan
 * what landed (R597). Composition: the type builds a Folder instance from its Folder fields and delegates to it.
 */
export const mediaServerExporter: ExporterType<typeof MediaServerConfigSchema> = {
  pluginKind: 'exporter',
  typeId: 'media_server',
  displayName: 'Media server (Jellyfin, Emby, Plex)',
  config: MediaServerConfigSchema,
  producesLocalCopy: true,
  takes: kindsOf,
  supportsTest: true,
  create: (instanceId, config): Exporter => {
    const folder = folderExporter.create(instanceId, folderConfigOf(config));
    return {
      validate: async (ctx) => [
        ...(await folder.validate(ctx)),
        ...(config.library === '' ? ['Choose a library (press Test to list the server’s libraries)'] : []),
      ],
      test: () => testServer(config, folder),
      export: (files: MediaFile[], ctx: ExportContext) => folder.export(files, ctx),
      afterJob: (ctx, results) => rescan(config, ctx, results),
    };
  },
};
