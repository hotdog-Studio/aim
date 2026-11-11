// The demo's services container (Task 179, D30, D34, SH-09): the test suite's fakes of the services AIM talks to, served from real
// listeners, so a person can watch AIM export to them. It reuses `apps/worker/test/msw/*` (the same handlers the worker's tests
// run against), through msw's `getResponse` (apps/worker/test/msw/serve.ts); nothing of it is in the production image.
//
//   Immich     :2283   the Immich exporter (the Immich CLI exporter is left out, D34); API key `demo-immich-key`
//   Jellyfin   :8096   key `demo-jellyfin-key`, library `photos` (folder /import/jellyfin)
//   Emby       :8097   key `demo-emby-key`, library `photos` (folder /import/emby)
//   Plex       :32400  token `demo-plex-key`, section `1` (folder /import/plex)
//   Gotify     :8080   `POST /message` with `X-Gotify-Key: demo-gotify-key`; `GET /message` lists what it got
//   Sink       :8092   records every POST (the Webhook exporter and notifier); `GET /` shows them, `?delay=<ms>` holds the answer
//
// In the container the handlers sit in /app/msw (scripts/demo/Dockerfile.services copies them in: Node 24 strips their types). On the
// host `startServices` takes their folder, so scripts/demo.test.mjs runs the same code against the checkout's.
import console from 'node:console';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const PORTS = { immich: 2283, jellyfin: 8096, emby: 8097, plex: 32400, gotify: 8080, sink: 8092 };

/** The keys the demo settings (demo/settings.json) hold for these services. */
export const KEYS = { immich: 'demo-immich-key', jellyfin: 'demo-jellyfin-key', emby: 'demo-emby-key', plex: 'demo-plex-key', gotify: 'demo-gotify-key' };

const load = (dir, name) => import(pathToFileURL(path.join(dir, `${name}.ts`)).href);

/**
 * Starts every service on `host` (the container listens on all interfaces; a test on the loopback with `ports` of 0). Resolves with
 * the origins, the sink's and Gotify's recorded requests and `close()`.
 */
export async function startServices({ mswDir, host = '0.0.0.0', ports = PORTS, now } = {}) {
  const [{ serveHandlers }, { immichHandlers, immichState }, { fakeEmbyFamily, fakePlex }, { gotifyHandlers, sinkHandlers, sinkState }] = await Promise.all([
    load(mswDir, 'serve'),
    load(mswDir, 'immich'),
    load(mswDir, 'media-server'),
    load(mswDir, 'sink'),
  ]);
  const immich = immichState({ apiKey: KEYS.immich });
  const sink = sinkState(now);
  const gotify = sinkState(now);
  const photos = (folder) => [{ id: 'photos', name: 'AIM photos', paths: [folder] }];
  const jellyfin = fakeEmbyFamily('*', 'jellyfin', { key: KEYS.jellyfin, libraries: photos('/import/jellyfin') });
  const emby = fakeEmbyFamily('*', 'emby', { key: KEYS.emby, libraries: photos('/import/emby') });
  const plex = fakePlex('*', { key: KEYS.plex, libraries: [{ id: '1', name: 'AIM photos', paths: ['/import/plex'] }] });
  const plan = [
    ['immich', immichHandlers(immich)],
    ['jellyfin', jellyfin.handlers],
    ['emby', emby.handlers],
    ['plex', plex.handlers],
    ['gotify', gotifyHandlers(gotify, KEYS.gotify)],
    ['sink', sinkHandlers(sink)],
  ];
  const served = await Promise.all(plan.map(async ([name, handlers]) => [name, await serveHandlers(handlers, { host, port: ports[name] })]));
  const listeners = Object.fromEntries(served);
  return {
    urls: Object.fromEntries(served.map(([name, s]) => [name, s.url])),
    immich,
    jellyfin,
    emby,
    plex,
    sink,
    gotify,
    unhandled: () => served.flatMap(([name, s]) => s.unhandled.map((u) => `${name}: ${u}`)),
    listeners,
    close: async () => {
      await Promise.all(served.map(([, s]) => s.close()));
    },
  };
}

if (import.meta.main) {
  const mswDir = process.env.DEMO_MSW_DIR ?? path.join(import.meta.dirname, 'msw');
  const services = await startServices({ mswDir });
  const listening = Object.entries(PORTS).map(([name, port]) => `${name}:${port}`);
  console.log(`demo services up: ${listening.join(' ')}`);
  const stop = () => {
    void services.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
