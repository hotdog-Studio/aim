import { HttpResponse, http } from 'msw';
import type { HttpHandler } from 'msw';

/** One request a fake media server saw: what the exporter asked, with the token it sent in whichever header the server names. */
export interface MediaCall {
  method: string;
  path: string;
  query: Record<string, string>;
  token: string | null;
  authorization: string | null;
}

export interface FakeMediaServer {
  /** Every request the server answered, in order. */
  calls: MediaCall[];
  /** The calls that rescan: Jellyfin and Emby `Items/{id}/Refresh`, Plex `library/sections/{key}/refresh`. */
  rescans(): MediaCall[];
  /** The calls that list the libraries: Jellyfin and Emby `Library/VirtualFolders`, Plex `library/sections`. */
  listings(): MediaCall[];
  handlers: HttpHandler[];
}

export interface FakeMediaOptions {
  /** The key the server accepts; any other is a 401. */
  key: string;
  /**
   * The libraries it holds: `id` is the VirtualFolder's ItemId (Jellyfin, Emby) or the section key (Plex). `paths` are the folders the
   * library indexes (Locations, Location[].path); `/media/<name>` when left out.
   */
  libraries: Array<{ id: string; name: string; paths?: string[] }>;
  version?: string;
  /** The status the rescan answers with; 2xx by default (Jellyfin 204, Emby and Plex 200). */
  rescanStatus?: number;
}

function seen(request: Request, tokenHeader: string): MediaCall {
  const url = new URL(request.url);
  return {
    method: request.method,
    path: url.pathname,
    query: Object.fromEntries(url.searchParams),
    token: request.headers.get(tokenHeader),
    authorization: request.headers.get('authorization'),
  };
}

/**
 * Jellyfin and Emby as their API docs describe them (verified 2026-11-08): `GET /Library/VirtualFolders` lists `[{ Name, ItemId,
 * CollectionType, Locations }]`, `POST /Items/{id}/Refresh` queues a refresh (Jellyfin answers 204, Emby 200), `GET /System/Info/Public`
 * names the version without a key. The key travels in `X-Emby-Token`.
 */
export function fakeEmbyFamily(base: string, flavour: 'jellyfin' | 'emby', opts: FakeMediaOptions): FakeMediaServer {
  const calls: MediaCall[] = [];
  const refused = (call: MediaCall): Response | undefined =>
    call.token === opts.key ? undefined : new HttpResponse(null, { status: 401, statusText: 'Unauthorized' });
  return {
    calls,
    rescans: () => calls.filter((c) => c.method === 'POST' && c.path.endsWith('/Refresh')),
    listings: () => calls.filter((c) => c.path.endsWith('/VirtualFolders')),
    handlers: [
      http.get(`${base}/Library/VirtualFolders`, ({ request }) => {
        const call = seen(request, 'x-emby-token');
        calls.push(call);
        return (
          refused(call) ??
          HttpResponse.json(opts.libraries.map((l) => ({ Name: l.name, ItemId: l.id, CollectionType: 'homevideos', Locations: l.paths ?? [`/media/${l.name}`] })))
        );
      }),
      http.post(`${base}/Items/:id/Refresh`, ({ request }) => {
        const call = seen(request, 'x-emby-token');
        calls.push(call);
        const status = opts.rescanStatus ?? (flavour === 'jellyfin' ? 204 : 200);
        return refused(call) ?? new HttpResponse(null, { status });
      }),
      http.get(`${base}/System/Info/Public`, () => HttpResponse.json({ ServerName: 'fake', Version: opts.version ?? '10.10.3' })),
    ],
  };
}

/**
 * Plex as its API describes it: `GET /library/sections` answers `MediaContainer.Directory[] { key, title, type, Location[] }` when
 * asked for JSON, `GET /library/sections/{key}/refresh?path=<folder>` scans that folder, and the token travels in `X-Plex-Token`.
 */
export function fakePlex(base: string, opts: FakeMediaOptions): FakeMediaServer {
  const calls: MediaCall[] = [];
  const refused = (call: MediaCall, request: Request): Response | undefined =>
    call.token === opts.key && request.headers.get('accept') === 'application/json'
      ? undefined
      : new HttpResponse(null, { status: 401, statusText: 'Unauthorized' });
  return {
    calls,
    rescans: () => calls.filter((c) => c.path.endsWith('/refresh')),
    listings: () => calls.filter((c) => c.path === '/library/sections'),
    handlers: [
      http.get(`${base}/library/sections`, ({ request }) => {
        const call = seen(request, 'x-plex-token');
        calls.push(call);
        return (
          refused(call, request) ??
          HttpResponse.json({
            MediaContainer: {
              size: opts.libraries.length,
              Directory: opts.libraries.map((l) => ({ key: l.id, title: l.name, type: 'movie', Location: (l.paths ?? [`/media/${l.name}`]).map((p, i) => ({ id: i + 1, path: p })) })),
            },
          })
        );
      }),
      http.get(`${base}/library/sections/:key/refresh`, ({ request }) => {
        const call = seen(request, 'x-plex-token');
        calls.push(call);
        return refused(call, request) ?? new HttpResponse(null, { status: opts.rescanStatus ?? 200 });
      }),
      http.get(`${base}/identity`, () => HttpResponse.json({ MediaContainer: { machineIdentifier: 'x', version: opts.version ?? '1.41.3.9314' } })),
    ],
  };
}
