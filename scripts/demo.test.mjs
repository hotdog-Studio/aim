// Tests for the demo (Task 179): scripts/demo.mjs (argument parsing, the copy-and-rename, the camera's state file), the services
// container's server (scripts/demo/services.mjs, over the real MSW fakes of apps/worker/test/msw), the card builder's pure parts
// and the rule that nothing of the demo is in the production image. Run by `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NOTHING_NEW_MESSAGE, RENAME_BACKOFF_MS, cardName, checkedNothingNew, composeArgs, copyStaged, demoCopies, demoEnv, findCard, knownCards, main, parseArgs, renameWithRetry, withState } from './demo.mjs';
import { KEYS, PORTS, startServices } from './demo/services.mjs';
import { parseArgs as parseCardArgs, staleCards } from './make-demo-cards.mjs';

const { fetch } = globalThis;
const ROOT = path.join(import.meta.dirname, '..');
const NEWLINE = '\n';
const text = (...parts) => readFile(path.join(ROOT, ...parts), 'utf8');

describe('demo.mjs arguments', () => {
  it('knows its commands and defaults to help', () => {
    assert.deepEqual(parseArgs([]), { command: 'help', args: [], flags: new Set() });
    assert.deepEqual(parseArgs(['plug', 'holiday']), { command: 'plug', args: ['holiday'], flags: new Set() });
    assert.deepEqual(parseArgs(['up', '--build']), { command: 'up', args: [], flags: new Set(['build']) });
    assert.deepEqual(parseArgs(['camera', 'on', 'basic']).args, ['on', 'basic']);
  });

  it('refuses an unknown command, an unknown option and a command without its card', () => {
    assert.throws(() => parseArgs(['plugg']), /Unknown command "plugg"/);
    assert.throws(() => parseArgs(['up', '--fast']), /Unknown option --fast/);
    assert.throws(() => parseArgs(['plug']), /needs a card name/);
    assert.throws(() => parseArgs(['drop']), /needs a card name/);
    assert.throws(() => parseArgs(['camera']), /on, off or busy/);
  });

  it('reads the stack from the environment', () => {
    assert.deepEqual(demoEnv({}), {
      image: 'aim',
      port: '8090',
      base: 'http://127.0.0.1:8090',
      sink: 'http://127.0.0.1:8092',
      ntfy: 'http://127.0.0.1:8091',
      root: ROOT,
    });
    const env = demoEnv({ AIM_DEMO_IMAGE: 'x', AIM_DEMO_PORT: '9', AIM_DEMO_SINK_PORT: '8', AIM_DEMO_NTFY_PORT: '7', AIM_DEMO_ROOT: '/r' });
    assert.deepEqual([env.image, env.base, env.sink, env.ntfy, env.root], ['x', 'http://127.0.0.1:9', 'http://127.0.0.1:8', 'http://127.0.0.1:7', '/r']);
  });

  it('names the demo project and file in every compose call', () => {
    assert.deepEqual(composeArgs('up', '-d'), ['compose', '-f', 'docker-compose.demo.yml', '-p', 'aim-demo', 'up', '-d']);
  });
});

describe('card names (nothing leaves ./demo)', () => {
  it('takes one plain segment', () => {
    for (const ok of ['holiday', 'second-camera', 'zoom_recorder', 'a.b', '4k']) assert.equal(cardName(ok), ok);
  });

  it('refuses a dot name, a separator, a drive, an absolute path and anything that is not a name', () => {
    const bad = ['..', '.', '../..', '../x', 'a/b', 'a\\b', '/etc', 'C:\\x', 'C:', '.hidden', '', ' ', 'a b', 'x'.repeat(101), undefined, 7];
    for (const name of bad) assert.throws(() => cardName(name), /is not a card name/, String(name));
  });

  it('is checked before unplug removes anything, and before a card is looked up or copied', async () => {
    await assert.rejects(main(['unplug', '..']), /is not a card name/);
    await assert.rejects(main(['unplug', '../..']), /is not a card name/);
    await assert.rejects(main(['unplug', 'basic', '../x']), /is not a card name/);
    await assert.rejects(findCard('../cards'), /is not a card name/);
    await assert.rejects(copyStaged(ROOT, tmpdir(), '..'), /is not a card name/);
  });
});

describe('cards and the copy-and-rename', () => {
  let dir;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'aim-demo-test-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function card(root, name, file = 'DCIM/100X/a.jpg') {
    await mkdir(path.dirname(path.join(root, name, file)), { recursive: true });
    await writeFile(path.join(root, name, file), name);
  }

  it('finds a card in the demo cards first, then the fixture cards, and skips dot folders', async () => {
    const demo = path.join(dir, 'demo-cards');
    const fixtures = path.join(dir, 'cards');
    await card(demo, 'holiday');
    await card(demo, '.demo-spec', 'holiday');
    await card(fixtures, 'holiday');
    await card(fixtures, 'basic');
    const roots = [demo, fixtures];
    assert.equal(await findCard('holiday', roots), path.join(demo, 'holiday'));
    assert.equal(await findCard('basic', roots), path.join(fixtures, 'basic'));
    assert.deepEqual([...(await knownCards(roots)).keys()].toSorted(), ['basic', 'holiday']);
  });

  it('says which cards there are for a name it does not know, and how to build them when there are none', async () => {
    await card(path.join(dir, 'cards'), 'basic');
    await assert.rejects(findCard('nope', [path.join(dir, 'cards')]), /No card "nope"; the cards are basic/);
    await assert.rejects(findCard('nope', [path.join(dir, 'none')]), /none are built yet/);
  });

  it('copies a card in through a dot folder and one rename, keeping the file times', async () => {
    await card(dir, 'src');
    const file = path.join(dir, 'src', 'DCIM', '100X', 'a.jpg');
    const when = new Date('2026-07-18T09:05:00Z');
    await utimes(file, when, when);
    const to = await copyStaged(path.join(dir, 'src'), path.join(dir, 'reader'), 'holiday');
    assert.equal(to, path.join(dir, 'reader', 'holiday'));
    assert.deepEqual(await readdir(path.join(dir, 'reader')), ['holiday']);
    const copied = await stat(path.join(to, 'DCIM', '100X', 'a.jpg'));
    assert.equal(copied.mtimeMs, when.getTime());
    assert.equal(await readFile(path.join(to, 'DCIM', '100X', 'a.jpg'), 'utf8'), 'src');
  });

  it('retries a rename the OS denies (a bind mount holding a removed folder) with a growing wait, and gives up on any other error', async () => {
    await card(dir, 'src');
    const waits = [];
    let denied = 2;
    const move = async (from, to) => {
      if (denied-- > 0) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
      return rename(from, to);
    };
    const to = await copyStaged(path.join(dir, 'src'), path.join(dir, 'reader'), 'again', { move, wait: async (ms) => waits.push(ms) });
    assert.deepEqual(waits, [100, 200]);
    assert.deepEqual(await readdir(to), ['DCIM']);
    const broken = async () => {
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    };
    await assert.rejects(renameWithRetry('a', 'b', { move: broken, wait: async (ms) => waits.push(ms) }), /ENOSPC/);
    assert.deepEqual(waits, [100, 200]);
    const always = async () => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    };
    waits.length = 0;
    await assert.rejects(renameWithRetry('a', 'b', { move: always, wait: async (ms) => waits.push(ms) }), /EACCES/);
    assert.deepEqual(waits, RENAME_BACKOFF_MS);
  });

  it('refuses a card that is already there and leaves a stale staging folder out of the way', async () => {
    await card(dir, 'src');
    await copyStaged(path.join(dir, 'src'), path.join(dir, 'reader'), 'x');
    await assert.rejects(copyStaged(path.join(dir, 'src'), path.join(dir, 'reader'), 'x'), /already there/);
    await mkdir(path.join(dir, 'reader', '.plug-y'), { recursive: true });
    await writeFile(path.join(dir, 'reader', '.plug-y', 'old'), 'half');
    await copyStaged(path.join(dir, 'src'), path.join(dir, 'reader'), 'y');
    assert.deepEqual((await readdir(path.join(dir, 'reader'))).toSorted(), ['x', 'y']);
    assert.deepEqual(await readdir(path.join(dir, 'reader', 'y')), ['DCIM']);
  });
});

describe('the card put in again (a check that finds nothing leaves no job)', () => {
  it('says the same words as the worker puts on the card\'s row', async () => {
    const source = await readFile(path.join(ROOT, 'apps', 'worker', 'src', 'importer', 'empty.ts'), 'utf8');
    assert.equal(/export const NOTHING_NEW_MESSAGE = '([^']+)'/.exec(source)?.[1], NOTHING_NEW_MESSAGE);
  });

  it('reads the card\'s row in the state: done, with the checked message, and no other card\'s', () => {
    const row = { id: 'demo-basic', state: 'done', message: NOTHING_NEW_MESSAGE };
    assert.equal(checkedNothingNew({ devices: [{ id: 'demo-holiday', state: 'done', message: NOTHING_NEW_MESSAGE }, row] }, 'demo-basic'), row);
    assert.equal(checkedNothingNew({ devices: [{ id: 'demo-holiday', state: 'done', message: NOTHING_NEW_MESSAGE }] }, 'demo-basic'), undefined);
  });

  it('keeps waiting while the row is not there, still checking, or says something else', () => {
    assert.equal(checkedNothingNew(undefined, 'demo-basic'), undefined);
    assert.equal(checkedNothingNew({}, 'demo-basic'), undefined);
    assert.equal(checkedNothingNew({ devices: [{ id: 'demo-basic', state: 'importing' }] }, 'demo-basic'), undefined);
    assert.equal(checkedNothingNew({ devices: [{ id: 'demo-basic', state: 'done', message: 'Imported 5 files' }] }, 'demo-basic'), undefined);
    assert.equal(checkedNothingNew({ devices: [{ id: 'demo-basic', state: 'error', message: NOTHING_NEW_MESSAGE }] }, 'demo-basic'), undefined);
  });
});

describe('the fake camera state file', () => {
  it('sets, replaces and removes a key, one KEY=VALUE per line', () => {
    assert.equal(withState('', 'BUSY', '1'), 'BUSY=1\n');
    assert.equal(withState('MODEL=Nikon\nBUSY=1\n', 'BUSY', undefined), 'MODEL=Nikon\n');
    assert.equal(withState('BUSY=1\n', 'BUSY', '1'), 'BUSY=1\n');
    assert.equal(withState('BUSY=1\n', 'BUSY', undefined), '');
  });
});

describe('the demo is not in the production image', () => {
  it('the Dockerfile copies nothing from demo/ or scripts/demo/', async () => {
    assert.deepEqual(demoCopies(await text('Dockerfile')), []);
  });

  it('would notice a copy from the demo', () => {
    assert.equal(demoCopies('COPY demo/plugins /x').length, 1);
    assert.equal(demoCopies('ADD ./demo /x').length, 1);
    assert.equal(demoCopies('COPY --chown=node:node scripts/demo/services.mjs /app/').length, 1);
    assert.equal(demoCopies('COPY --from=build /app/demo /x').length, 0);
    assert.equal(demoCopies('COPY scripts/start.mjs /app/').length, 0);
    assert.equal(demoCopies('RUN echo COPY demo').length, 0);
  });

  it('the build context leaves the demo out too, and the services image takes only what it needs', async () => {
    const ignored = (await text('.dockerignore')).split('\n');
    for (const entry of ['demo', 'scripts/demo', 'test/fixtures/demo-cards', 'docker-compose.demo*.yml']) assert.ok(ignored.includes(entry), `.dockerignore lists ${entry}`);
    const own = (await text('scripts', 'demo', 'Dockerfile.services.dockerignore')).split('\n');
    assert.deepEqual(own.filter((l) => l !== '' && !l.startsWith('#')), ['*', '!apps/worker/test/msw', '!scripts/demo/services.mjs']);
  });

  it('the compose file mounts the demo and runs the image without privilege', async () => {
    // Comments aside: they say what the container is not.
    const compose = (await text('docker-compose.demo.yml')).split(NEWLINE).filter((l) => !l.trimStart().startsWith('#')).join(NEWLINE);
    assert.doesNotMatch(compose, /privileged|\/dev:\/dev/);
    assert.match(compose, /GPHOTO2_STATE_FILE=\/camera\/\.state/);
    assert.doesNotMatch(compose, /AIM_FAKE_DEVICES=/);
    assert.match(compose, /test\/fixtures\/bin\/gphoto2:\/usr\/local\/bin\/gphoto2:ro/);
    // Nothing the stack needs is published beyond the loopback.
    for (const [, host] of compose.matchAll(/ports: \["([\d.]+):/g)) assert.equal(host, '127.0.0.1');
  });
});

describe('the services image', () => {
  it('installs the msw version the lockfile holds, and copies its fakes from the repo', async () => {
    const dockerfile = await text('scripts', 'demo', 'Dockerfile.services');
    const pinned = /msw@(\d+\.\d+\.\d+)/.exec(dockerfile)?.[1];
    assert.ok(pinned, 'the Dockerfile pins msw');
    const lockedEntry = `  msw@${pinned}:`;
    assert.ok((await text('pnpm-lock.yaml')).split(NEWLINE).includes(lockedEntry), `pnpm-lock.yaml holds ${lockedEntry}`);
    assert.match(dockerfile, /COPY apps\/worker\/test\/msw\/ \/app\/msw\//);
    assert.match(dockerfile, /FROM node:24-bookworm-slim/);
  });
});

describe('the demo services (the MSW fakes behind real listeners)', () => {
  let services;
  let url;

  beforeEach(async () => {
    const ports = Object.fromEntries(Object.keys(PORTS).map((name) => [name, 0]));
    services = await startServices({ mswDir: path.join(ROOT, 'apps', 'worker', 'test', 'msw'), host: '127.0.0.1', ports, now: () => Date.parse('2026-07-18T09:00:00Z') });
    url = services.urls;
  });
  afterEach(async () => {
    assert.deepEqual(services.unhandled(), []);
    await services.close();
  });

  it('answers the Immich exporter: the version, the bulk check and an upload, all with its API key', async () => {
    const headers = { 'x-api-key': KEYS.immich, 'content-type': 'application/json' };
    assert.equal((await fetch(`${url.immich}/api/server/version`)).status, 200);
    const refused = await fetch(`${url.immich}/api/assets/bulk-upload-check`, { method: 'POST', headers: { ...headers, 'x-api-key': 'wrong' }, body: '{"assets":[]}' });
    assert.equal(refused.status, 401);
    const check = await fetch(`${url.immich}/api/assets/bulk-upload-check`, { method: 'POST', headers, body: JSON.stringify({ assets: [{ id: 'a', checksum: 'abc' }] }) });
    assert.deepEqual((await check.json()).results, [{ id: 'a', action: 'accept' }]);
  });

  it('answers the media servers with their own keys and libraries', async () => {
    const listing = await fetch(`${url.jellyfin}/Library/VirtualFolders`, { headers: { 'x-emby-token': KEYS.jellyfin } });
    assert.deepEqual((await listing.json()).map((l) => [l.ItemId, l.Locations]), [['photos', ['/import/jellyfin']]]);
    assert.equal((await fetch(`${url.jellyfin}/Library/VirtualFolders`, { headers: { 'x-emby-token': KEYS.emby } })).status, 401);
    const emby = await fetch(`${url.emby}/Items/photos/Refresh`, { method: 'POST', headers: { 'x-emby-token': KEYS.emby } });
    assert.equal(emby.status, 200);
    const plex = await fetch(`${url.plex}/library/sections`, { headers: { 'x-plex-token': KEYS.plex, accept: 'application/json' } });
    assert.equal((await plex.json()).MediaContainer.Directory[0].key, '1');
  });

  it('keeps what Gotify is sent, and refuses a wrong app token', async () => {
    const body = JSON.stringify({ title: 'AIM: holiday imported', message: '30 files', priority: 5 });
    assert.equal((await fetch(`${url.gotify}/message`, { method: 'POST', headers: { 'x-gotify-key': 'wrong' }, body })).status, 401);
    const ok = await fetch(`${url.gotify}/message`, { method: 'POST', headers: { 'x-gotify-key': KEYS.gotify, 'content-type': 'application/json' }, body });
    assert.deepEqual(await ok.json(), { id: 1, appid: 1, message: '30 files', title: 'AIM: holiday imported', priority: 5, date: '2026-07-18T09:00:00.000Z' });
    const listed = await (await fetch(`${url.gotify}/message`)).json();
    assert.equal(listed.messages.length, 1);
  });

  it('records every POST of the webhook sink, lists them on GET /, holds an answer for ?delay and clears on DELETE', async () => {
    const sent = await fetch(`${url.sink}/job?delay=150`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-aim-event': 'job.finished' }, body: '{"job":1}' });
    assert.deepEqual(await sent.json(), { ok: true });
    const recorded = await (await fetch(`${url.sink}/requests`)).json();
    assert.deepEqual(recorded, [{ at: '2026-07-18T09:00:00.000Z', method: 'POST', path: '/job', query: { delay: '150' }, headers: { 'content-type': 'application/json', 'user-agent': 'node', 'x-aim-event': 'job.finished' }, body: '{"job":1}' }]);
    const page = await (await fetch(`${url.sink}/`)).text();
    assert.match(page, /1 requests/);
    assert.match(page, /POST \/job/);
    assert.equal((await fetch(`${url.sink}/`, { method: 'DELETE' })).status, 204);
    assert.deepEqual(await (await fetch(`${url.sink}/requests`)).json(), []);
  });
});

describe('make-demo-cards.mjs', () => {
  it('reads its arguments', () => {
    assert.deepEqual(parseCardArgs([]), { force: false, here: false, out: undefined, names: [] });
    assert.deepEqual(parseCardArgs(['--force', 'holiday']), { force: true, here: false, out: undefined, names: ['holiday'] });
    assert.deepEqual(parseCardArgs(['--here', '--out', '/tmp/x', 'brackets']), { force: false, here: true, out: '/tmp/x', names: ['brackets'] });
    assert.throws(() => parseCardArgs(['nope']), /Unknown demo card\(s\): nope/);
    assert.throws(() => parseCardArgs(['--here']), /--here needs --out/);
    assert.throws(() => parseCardArgs(['--x']), /Unknown option --x/);
  });

  it('rebuilds a card whose stamp is missing or old, or all with --force', () => {
    const stamps = new Map([['holiday', 'abc'], ['brackets', 'old']]);
    assert.deepEqual(staleCards(['holiday', 'brackets'], stamps, 'abc', false), ['brackets']);
    assert.deepEqual(staleCards(['holiday', 'brackets'], new Map(), 'abc', false), ['holiday', 'brackets']);
    assert.deepEqual(staleCards(['holiday', 'brackets'], stamps, 'abc', true), ['holiday', 'brackets']);
  });
});
