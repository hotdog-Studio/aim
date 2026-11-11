import { createHash, randomUUID } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { delay, http, HttpResponse } from 'msw';
import type { RequestHandler } from 'msw';

/** One `POST /api/assets` as the mock server received it. */
export interface ImmichUpload {
  /** The `X-Immich-Checksum` header, or null when the request had none. */
  checksum: string | null;
  /** SHA-1 of the bytes that arrived, as the real server computes it. */
  sha1: string;
  filename?: string;
  fileCreatedAt?: string;
  fileModifiedAt?: string;
  visibility?: string;
  /** The `sidecarData` part, when the request had one: its file name and text. */
  sidecar?: { filename: string; text: string };
}

export interface ImmichState {
  /** sha1 → asset id: what the server already holds. */
  assets: Map<string, string>;
  /** Ids of the assets it holds in its trash. */
  trashed: Set<string>;
  /** album name → album. */
  albums: Map<string, { id: string; assetIds: string[] }>;
  serverVersion: string;
  apiKey: string;
  /** Status every upload answers with; with `failOnly`, only uploads of those filenames do. */
  failUploads?: number;
  failOnly?: string[];
  /** Uploads being handled right now, and the most there ever were at once. */
  inFlight: { now: number; max: number };
  uploads: ImmichUpload[];
  /** `PUT /api/albums/:id/assets` bodies, in arrival order. */
  albumAdds: Array<{ albumId: string; ids: string[] }>;
  /** The name of every `POST /api/albums`, in arrival order: Immich allows two albums of one name, the `albums` map does not. */
  albumCreates: string[];
  /** `GET /api/server/version` requests so far. */
  versionCalls: number;
  /** How long `GET /api/albums` takes to answer, so two jobs' album steps can overlap. */
  albumListDelayMs?: number;
  /** Requests a well-behaved client never makes (any DELETE). */
  violations: string[];
}

/** A server holding nothing, answering to `test-key`. */
export function immichState(overrides: Partial<ImmichState> = {}): ImmichState {
  return {
    assets: new Map(),
    trashed: new Set(),
    albums: new Map(),
    serverVersion: '3.3.5',
    apiKey: 'test-key',
    inFlight: { now: 0, max: 0 },
    uploads: [],
    albumAdds: [],
    albumCreates: [],
    versionCalls: 0,
    violations: [],
    ...overrides,
  };
}

const ISO = '2026-01-01T00:00:00.000Z';

/** How long one upload stays in flight, so concurrent uploads overlap. */
const UPLOAD_MS = 10;

const errorBody = (status: number, message: string) => ({ message, error: STATUS_CODES[status], statusCode: status });

/** The 401 the server sends for a missing or wrong `x-api-key`, else undefined. */
function denied(state: ImmichState, request: Request): Response | undefined {
  if (request.headers.get('x-api-key') === state.apiKey) return undefined;
  return HttpResponse.json(errorBody(401, 'Invalid API key'), { status: 401 });
}

const text = (form: FormData, name: string): string | undefined => {
  const v = form.get(name);
  return typeof v === 'string' ? v : undefined;
};

// SHA-1 is what Immich itself keys assets by; this is test bookkeeping, not a security control.
const sha1Of = (bytes: ArrayBuffer): string => createHash('sha1').update(Buffer.from(bytes)).digest('hex'); // NOSONAR

async function readUpload(request: Request): Promise<ImmichUpload | undefined> {
  const form = await request.formData();
  const data = form.get('assetData');
  if (!(data instanceof Blob)) return undefined;
  const sidecar = form.get('sidecarData');
  return {
    checksum: request.headers.get('x-immich-checksum'),
    sha1: sha1Of(await data.arrayBuffer()),
    // The SDK sends a `filename` field; the real CLI sends none, and the server takes the name of the file part.
    filename: text(form, 'filename') ?? (data instanceof File ? data.name : undefined),
    fileCreatedAt: text(form, 'fileCreatedAt'),
    fileModifiedAt: text(form, 'fileModifiedAt'),
    visibility: text(form, 'visibility'),
    sidecar: sidecar instanceof File ? { filename: sidecar.name, text: await sidecar.text() } : undefined,
  };
}

function failing(state: ImmichState, upload: ImmichUpload): number | undefined {
  if (state.failUploads === undefined) return undefined;
  if (state.failOnly !== undefined && !state.failOnly.includes(upload.filename ?? '')) return undefined;
  return state.failUploads;
}

/** Stores the asset under the sha1 of its bytes; a second copy answers `duplicate` with the first id. */
async function upload(state: ImmichState, request: Request): Promise<Response> {
  const received = await readUpload(request);
  if (received === undefined) return HttpResponse.json(errorBody(400, 'assetData is required'), { status: 400 });
  state.uploads.push(received);
  await delay(UPLOAD_MS);
  const status = failing(state, received);
  if (status !== undefined) return HttpResponse.json(errorBody(status, 'Upload failed'), { status });
  const existing = state.assets.get(received.sha1);
  if (existing !== undefined) return HttpResponse.json({ id: existing, status: 'duplicate' }, { status: 200 });
  const id = randomUUID();
  state.assets.set(received.sha1, id);
  return HttpResponse.json({ id, status: 'created' }, { status: 201 });
}

interface CheckBody {
  assets: Array<{ id: string; checksum: string }>;
}

function bulkCheck(state: ImmichState, body: CheckBody) {
  return {
    results: body.assets.map(({ id, checksum }) => {
      const assetId = state.assets.get(checksum);
      return assetId === undefined
        ? { id, action: 'accept' }
        : { id, action: 'reject', reason: 'duplicate', assetId, isTrashed: state.trashed.has(assetId) };
    }),
  };
}

const albumDto = (albumName: string, album: { id: string; assetIds: string[] }) => ({
  id: album.id,
  albumName,
  assetCount: album.assetIds.length,
});

function addToAlbum(state: ImmichState, albumId: string, ids: string[]): Response {
  const album = [...state.albums.values()].find((a) => a.id === albumId);
  if (album === undefined) return HttpResponse.json(errorBody(404, 'Album not found'), { status: 404 });
  state.albumAdds.push({ albumId, ids });
  const results = ids.map((id) => {
    if (album.assetIds.includes(id)) return { id, success: false, error: 'duplicate' };
    album.assetIds.push(id);
    return { id, success: true };
  });
  return HttpResponse.json(results);
}

function serverVersion(state: ImmichState) {
  const [major = 0, minor = 0, patch = 0] = state.serverVersion.replace(/^v/, '').split('.').map(Number);
  return { major, minor, patch, prerelease: null };
}

/**
 * An Immich server in memory, at any origin under `/api`. Every route but the version checks
 * `x-api-key`. A DELETE of any kind is answered 500 and recorded in `state.violations`.
 */
export function immichHandlers(state: ImmichState): RequestHandler[] {
  return [
    http.post<never, CheckBody>('*/api/assets/bulk-upload-check', async ({ request }) => {
      return denied(state, request) ?? HttpResponse.json(bulkCheck(state, await request.json()));
    }),
    http.post('*/api/assets', async ({ request }) => {
      state.inFlight.now++;
      state.inFlight.max = Math.max(state.inFlight.max, state.inFlight.now);
      try {
        return denied(state, request) ?? (await upload(state, request));
      } finally {
        state.inFlight.now--;
      }
    }),
    http.get('*/api/albums', async ({ request }) => {
      const refused = denied(state, request);
      if (refused !== undefined) return refused;
      const listed = [...state.albums].map(([name, album]) => albumDto(name, album));
      if (state.albumListDelayMs !== undefined) await delay(state.albumListDelayMs); // the list is the answer as of the request
      return HttpResponse.json(listed);
    }),
    http.post<never, { albumName: string; assetIds?: string[] }>('*/api/albums', async ({ request }) => {
      const refused = denied(state, request);
      if (refused !== undefined) return refused;
      const { albumName, assetIds = [] } = await request.json();
      state.albumCreates.push(albumName);
      const album = { id: randomUUID(), assetIds: [...assetIds] };
      state.albums.set(albumName, album);
      return HttpResponse.json(albumDto(albumName, album), { status: 201 });
    }),
    http.put<{ id: string }, { ids: string[] }>('*/api/albums/:id/assets', async ({ request, params }) => {
      return denied(state, request) ?? addToAlbum(state, params.id, (await request.json()).ids);
    }),
    http.get('*/api/server/version', () => {
      state.versionCalls++;
      return HttpResponse.json(serverVersion(state));
    }),
    // What the real `immich` CLI asks before it uploads (the real-tool lane, immich-cli.lane.test.ts): its liveness ping, its own API
    // key's permissions, and the file types the server takes.
    http.get('*/api/server/ping', () => HttpResponse.json({ res: 'pong' })),
    http.get('*/api/api-keys/me', ({ request }) => {
      return denied(state, request) ?? HttpResponse.json({ id: randomUUID(), name: 'aim', permissions: ['all'], createdAt: ISO, updatedAt: ISO });
    }),
    http.get('*/.well-known/immich', () => HttpResponse.json({ api: { endpoint: '/api' } })),
    http.get('*/api/assets/statistics', ({ request }) => {
      return denied(state, request) ?? HttpResponse.json({ images: state.assets.size, videos: 0, total: state.assets.size });
    }),
    http.get('*/api/server/media-types', () => {
      return HttpResponse.json({ image: ['.jpg', '.jpeg', '.png', '.heic', '.dng'], video: ['.mp4', '.mov'], sidecar: ['.xmp'] });
    }),
    http.get('*/api/users/me', ({ request }) => {
      return denied(state, request) ?? HttpResponse.json({ id: randomUUID(), name: 'tom', email: 'tom@example.com' });
    }),
    http.delete('*', ({ request }) => {
      state.violations.push(`DELETE ${new URL(request.url).pathname}`);
      return HttpResponse.json(errorBody(500, 'AIM must never delete'), { status: 500 });
    }),
  ];
}
