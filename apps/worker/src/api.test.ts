import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { request } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EXPECTED_SCHEMA_VERSION, notifications } from '@aim/core/db';
import type { AimEvent, StateSnapshot } from '@aim/core/events';
import type { ExporterType } from '@aim/core/plugins';
import { MAX_CHUNK_BYTES } from '@aim/core/upload';
import type { UploadCheck } from '@aim/core/upload';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { parseContentRange } from './api.ts';
import { proxyWarnings } from './app.ts';
import { setCommandExists, setRcdProvider } from './exporters/rclone.ts';
import type { RcClient } from './rclone/flags.ts';
import { ChunkRangeError } from './errors.ts';
import { DirSession } from './sources/dir-session.ts';
import { createToolResolver, resolveTool, setToolResolver } from './tools.ts';

const BASIC = { basic: { 'DCIM/100X/A.JPG': 'x' } };

let worker: TestWorker | undefined;

afterEach(async () => {
  setToolResolver(null);
  vi.unstubAllEnvs();
  await worker?.stop();
  worker = undefined;
});

/** Builds a card outside the fake dir and moves it in, so a poll never sees it half-written. */
async function plugCard(w: TestWorker, name: string): Promise<void> {
  const staging = path.join(w.configDir, 'staging', name);
  await mkdir(path.join(staging, 'DCIM', '100X'), { recursive: true });
  await writeFile(path.join(staging, 'DCIM', '100X', 'A.JPG'), 'x');
  await rename(staging, path.join(w.fakeDir, name));
}

/**
 * A POST whose Content-Length claims `bytes` and sends none of them, read to its end. Fastify refuses a body over its limit
 * from the header alone, so nothing is left unread when it closes the connection. A real 2 MiB body was: on Windows the
 * close then resets the socket while the client is still sending, and fetch fails with ECONNRESET (about 1 post in 8).
 */
function postClaiming(w: TestWorker, route: string, bytes: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(`${w.url}${route}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${w.token}`, 'Content-Type': 'application/json', 'Content-Length': String(bytes) },
    });
    req.on('response', (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
      });
      res.on('end', () => {
        req.destroy();
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on('error', reject);
    req.flushHeaders();
  });
}

describe('auth', { timeout: 20_000 }, () => {
  it('rejects every route without the bearer token', async () => {
    worker = await startWorker();
    for (const route of ['/health', '/state', '/plugins', '/events']) {
      const res = await fetch(worker.url + route);
      expect(res.status, route).toBe(401);
      expect(await res.json()).toEqual({ error: 'unauthorized' });
    }
    for (const route of ['/settings/reload', '/settings/validate', '/settings/tool-warnings', '/notifications/read']) {
      const res = await fetch(worker.url + route, { method: 'POST' });
      expect(res.status, route).toBe(401);
    }
  });

  it('rejects a wrong token, including one of the right length', async () => {
    worker = await startWorker();
    for (const header of ['Bearer nope', 'Bearer ' + 'f'.repeat(64), worker.token]) {
      const res = await fetch(worker.url + '/health', { headers: { Authorization: header } });
      expect(res.status, header).toBe(401);
    }
  });

  it('writes the token to <configDir>/worker.token', async () => {
    worker = await startWorker();
    expect(worker.token).toMatch(/^[0-9a-f]{64}$/);
    expect(await readFile(path.join(worker.configDir, 'worker.token'), 'utf8')).toBe(worker.token);
  });
});

describe('POST /shutdown', { timeout: 20_000 }, () => {
  it('needs the token like every route', async () => {
    const asked: string[] = [];
    worker = await startWorker({ requestStop: (source) => asked.push(source) > 0 });
    const res = await fetch(worker.url + '/shutdown', { method: 'POST' });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
    const wrong = await fetch(worker.url + '/shutdown', { method: 'POST', headers: { Authorization: 'Bearer nope' } });
    expect(wrong.status).toBe(401);
    expect(asked).toEqual([]);
  });

  it('answers 202 { stopping: true } and then asks for the stop; a second call answers the same', async () => {
    const asked: string[] = [];
    worker = await startWorker({ requestStop: (source) => asked.push(source) === 1 });
    const first = await worker.post('/shutdown');
    expect(first.status).toBe(202);
    expect(await first.json()).toEqual({ stopping: true });
    await vi.waitFor(() => expect(asked).toEqual(['POST /shutdown']));
    const second = await worker.post('/shutdown');
    expect(second.status).toBe(202);
    expect(await second.json()).toEqual({ stopping: true });
    await vi.waitFor(() => expect(asked).toEqual(['POST /shutdown', 'POST /shutdown']));
  });

  it('with the body { "now": true } it is Quit now: the stop is asked with now; without a body, or with now false, it is the orderly stop', async () => {
    const asked: Array<[string, unknown]> = [];
    worker = await startWorker({ requestStop: (source, options) => asked.push([source, options]) > 0 });
    for (const body of [undefined, {}, { now: false }]) {
      const res = await worker.post('/shutdown', body);
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ stopping: true });
    }
    await vi.waitFor(() => expect(asked).toHaveLength(3));
    expect(asked).toEqual([['POST /shutdown', undefined], ['POST /shutdown', undefined], ['POST /shutdown', undefined]]);

    const now = await worker.post('/shutdown', { now: true });
    expect(now.status).toBe(202);
    expect(await now.json()).toEqual({ stopping: true });
    await vi.waitFor(() => expect(asked).toHaveLength(4));
    expect(asked[3]).toEqual(['POST /shutdown (quit now)', { now: true }]);
  });

  it('refuses a body that is not { now: boolean } with 400 and stops nothing', async () => {
    const asked: string[] = [];
    worker = await startWorker({ requestStop: (source) => asked.push(source) > 0 });
    for (const body of [{ now: 'yes' }, { now: 1 }, [true], 'now']) {
      const res = await worker.post('/shutdown', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(asked).toEqual([]);
  });

  it('with nothing wired it runs the worker shutdown itself: the answer arrives whole, then the listener is gone', async () => {
    worker = await startWorker();
    const { url } = worker;
    const res = await worker.post('/shutdown');
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ stopping: true });
    await vi.waitFor(async () => {
      await expect(fetch(url + '/health')).rejects.toThrow();
    }, 10_000);
  }, 20_000);
});

describe('the proxy variables at start-up', { timeout: 20_000 }, () => {
  const NOT_USED =
    "proxy variables are set but NODE_USE_ENV_PROXY is not 1: AIM's own requests ignore the proxy (docs/deploy.md, Behind a proxy for AIM's own requests)";
  const LOOPBACK = "NODE_USE_ENV_PROXY=1 without 127.0.0.1,localhost in NO_PROXY: AIM's loopback calls would go to the proxy";

  it.each([
    ['no proxy variable at all', {}, []],
    ['HTTP_PROXY without the switch', { HTTP_PROXY: 'http://proxy.lan:3128' }, [NOT_USED]],
    ['HTTPS_PROXY without the switch', { HTTPS_PROXY: 'http://proxy.lan:3128' }, [NOT_USED]],
    ['the lower-case http_proxy without the switch', { http_proxy: 'http://proxy.lan:3128' }, [NOT_USED]],
    ['the lower-case https_proxy without the switch', { https_proxy: 'http://proxy.lan:3128' }, [NOT_USED]],
    ['both proxy variables without the switch: still one line', { HTTP_PROXY: 'http://a.lan:1', HTTPS_PROXY: 'http://a.lan:1' }, [NOT_USED]],
    ['an empty proxy variable is not set', { HTTP_PROXY: '', https_proxy: '' }, []],
    ['the switch at 0 is not the switch', { HTTP_PROXY: 'http://proxy.lan:3128', NODE_USE_ENV_PROXY: '0' }, [NOT_USED]],
    ['the switch with a proxy and no NO_PROXY', { HTTPS_PROXY: 'http://proxy.lan:3128', NODE_USE_ENV_PROXY: '1' }, [LOOPBACK]],
    ['the switch alone, with no proxy named', { NODE_USE_ENV_PROXY: '1' }, [LOOPBACK]],
    ['the switch with NO_PROXY naming neither loopback name', { NODE_USE_ENV_PROXY: '1', NO_PROXY: ' .lan , 10.0.0.1 ' }, [LOOPBACK]],
    ['the switch with 127.0.0.1 listed', { NODE_USE_ENV_PROXY: '1', NO_PROXY: '10.0.0.1, 127.0.0.1' }, []],
    ['the switch with localhost listed', { NODE_USE_ENV_PROXY: '1', NO_PROXY: 'localhost' }, []],
    ['the switch with the lower-case no_proxy and Localhost', { NODE_USE_ENV_PROXY: '1', no_proxy: '.lan,Localhost' }, []],
    ['the switch with a NO_PROXY of *, which exempts every address', { NODE_USE_ENV_PROXY: '1', NO_PROXY: '*' }, []],
    ['the switch with a NO_PROXY entry that only contains a loopback name', { NODE_USE_ENV_PROXY: '1', NO_PROXY: 'my-localhost.lan,127.0.0.10' }, [LOOPBACK]],
  ])('%s', (_name, vars, expected) => {
    expect(proxyWarnings(vars)).toEqual(expected);
  });

  it('logs each warning once, as one line after the start line, and the start line stays the first', async () => {
    const lines: string[] = [];
    worker = await startWorker({ env: { APP_VERSION: '1.1.7', HTTP_PROXY: 'http://proxy.lan:3128' }, log: (line) => lines.push(line) });
    expect(lines).toEqual(['aim v1.1.7 starting', NOT_USED]);
    await worker.stop();
    worker = undefined;

    const second: string[] = [];
    worker = await startWorker({ env: { APP_VERSION: '1.1.7', NODE_USE_ENV_PROXY: '1', no_proxy: 'example.org' }, log: (line) => second.push(line) });
    expect(second).toEqual(['aim v1.1.7 starting', LOOPBACK]);
  });

  // The value is never echoed; it may carry a password.
  it.each(['aim.lan:8090', 'localhost:8090', 'ftp://x', 'http://', 'aim.lan', 'user:pw@aim.lan:8090', 'https://u:p@aim.lan'])(
    'warns once, without the value, that AIM_PUBLIC_URL %s is ignored',
    async (bad) => {
      const lines: string[] = [];
      worker = await startWorker({ env: { APP_VERSION: '1.1.7', AIM_PUBLIC_URL: bad }, log: (line) => lines.push(line) });
      expect(lines).toEqual(['aim v1.1.7 starting', 'AIM_PUBLIC_URL is not a full http(s) address (http://host[:port]); it is ignored']);
      expect(lines.join(' ')).not.toContain('pw@');
      expect(lines.join(' ')).not.toContain('u:p@');
    },
  );

  it('says nothing about a good or an unset AIM_PUBLIC_URL', async () => {
    const lines: string[] = [];
    worker = await startWorker({ env: { APP_VERSION: '1.1.7', AIM_PUBLIC_URL: 'http://aim.lan:8090' }, log: (line) => lines.push(line) });
    expect(lines).toEqual(['aim v1.1.7 starting']);
  });

  it('logs nothing more than the start line without proxy variables', async () => {
    const lines: string[] = [];
    worker = await startWorker({ env: { APP_VERSION: '1.1.7' }, log: (line) => lines.push(line) });
    expect(lines).toEqual(['aim v1.1.7 starting']);
  });
});

describe('health and state', { timeout: 20_000 }, () => {
  it('GET /health reports the version and the schema version', async () => {
    worker = await startWorker();
    const res = await worker.get('/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: 'dev', schema: EXPECTED_SCHEMA_VERSION });
  });

  it('logs one start line and reports APP_VERSION', async () => {
    const lines: string[] = [];
    worker = await startWorker({ env: { APP_VERSION: '1.1.7' }, log: (line) => lines.push(line) });
    expect(lines).toEqual(['aim v1.1.7 starting']);
    expect(await (await worker.get('/health')).json()).toEqual({
      version: '1.1.7',
      schema: EXPECTED_SCHEMA_VERSION,
    });
    const state = (await (await worker.get('/state')).json()) as StateSnapshot;
    expect(state.health).toEqual({
      worker_version: '1.1.7',
      schema: EXPECTED_SCHEMA_VERSION,
      immich: {},
      roots: {},
      notifiers: {},
      settings_repairs: [],
      // Filled by the check start() runs (a list of every tool, found or not); which are found depends on the machine.
      tools: expect.any(Array),
      tools_checked: true,
    });
  });

  it('lists a fake card as waiting when no exporters are enabled', async () => {
    worker = await startWorker({ fakeCards: BASIC });
    const found = await worker.waitFor((s) => s.devices.length === 1);
    expect(found.devices[0]?.id).toBe('fake-basic');
    const state = await worker.waitFor((s) => s.devices[0]?.state === 'waiting');
    expect(state.devices).toEqual([
      expect.objectContaining({
        id: 'fake-basic',
        state: 'waiting',
        message: 'No exporters enabled',
        sourceKind: 'fake',
        sourceName: 'Fake cards',
        capabilities: { mounts: false, camera: false, cameraFolders: true, removable: true },
        label: 'basic',
      }),
    ]);
    expect(state).toMatchObject({ jobs: [], queue: [], paused: true });
  }, 10_000);

  it('does not inherit AIM_* values from the test process', async () => {
    vi.stubEnv('AIM_AUTO_IMPORT', 'false');
    worker = await startWorker();
    expect(worker.settings.get().general.auto_import).toBe(true);
  });

  it('waitFor rejects at once when /state is not 200', async () => {
    worker = await startWorker();
    vi.spyOn(worker.devices, 'list').mockImplementation(() => {
      throw new Error('boom');
    });
    await expect(worker.waitFor(() => true)).rejects.toThrow(/GET \/state answered 500.*Internal error/);
  });

  it('relays only Fastify’s own 4xx: an error with a 4xx statusCode from anywhere else is a 500 that leaks nothing', async () => {
    worker = await startWorker();
    // 404 as a library or the code itself might set it; 400 as Fastify's payload-stream error (a body the client broke off) does,
    // with no FST_ERR code: its client is gone, so the 500 and the log line are all it costs.
    for (const statusCode of [404, 400]) {
      const list = vi.spyOn(worker.devices, 'list').mockImplementation(() => {
        throw Object.assign(new Error('ENOENT /srv/aim/secret/path'), { statusCode });
      });
      const res = await worker.get('/state');
      expect(res.status, `statusCode ${statusCode}`).toBe(500);
      expect(await res.json()).toEqual({ error: 'Internal error' });
      list.mockRestore();
    }
  });

  it('still relays Fastify’s own malformed-body 400 and its 413', async () => {
    worker = await startWorker();
    const malformed = await fetch(`${worker.url}/notifications/read`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${worker.token}`, 'Content-Type': 'application/json' },
      body: '{not json',
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: expect.stringContaining('JSON') });
    const huge = await postClaiming(worker, '/notifications/read', 2 * 1024 * 1024);
    expect(huge.status).toBe(413);
    expect(JSON.parse(huge.body)).toEqual({ error: expect.stringMatching(/too large/i) });
  });

  it('lists the running job and the queued ones from the job queue', async () => {
    worker = await startWorker({
      fakeCards: { a: { 'DCIM/100X/A.JPG': 'x' }, b: { 'DCIM/100X/B.JPG': 'y' } },
    });
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gated: ExporterType = {
      pluginKind: 'exporter',
      typeId: 'gated',
      displayName: 'Gated',
      config: z.object({}),
      create: () => ({
        validate: async () => [],
        export: async function* (files) {
          await gate;
          for (const file of files) yield { file, status: 'done' as const, location: 'x' };
        },
      }),
    };
    worker.plugins.register(gated);
    await worker.waitFor((s) => s.devices.filter((d) => d.state === 'waiting').length === 2);
    worker.db.sqlite.prepare("update settings set value = ? where key = 'app'").run(
      JSON.stringify({
        version: 1,
        // auto_import off: the reload re-evaluates the waiting cards and would start both.
        general: { max_concurrent_jobs: 1, auto_import: false },
        exporters: [{ id: 'g', type: 'gated', name: 'G' }],
      }),
    );
    worker.settings.reload();
    const first = await worker.queue.enqueue('fake-a', 'manual');
    const second = await worker.queue.enqueue('fake-b', 'manual');

    const busy = await worker.waitFor((s) => s.jobs[0]?.phase === 'uploading');
    expect(busy.jobs).toEqual([expect.objectContaining({ id: first, volume_id: 'fake-a', status: 'running' })]);
    expect(busy.queue).toEqual([second]);
    expect(busy.devices.find((d) => d.id === 'fake-a')).toMatchObject({ state: 'importing', jobId: first });
    release();
    await worker.queue.drain();
    expect(await (await worker.get('/state')).json()).toMatchObject({ jobs: [], queue: [] });
  }, 10_000);
});

describe('POST /notifications/read', { timeout: 20_000 }, () => {
  const entry = { ts: '2026-11-06T10:00:00.000Z', event: 'job.finished', level: 'info', title: 'Card A imported', body: '' };
  const keep = (w: TestWorker, n: number): void => {
    w.db.insert(notifications).values(Array.from({ length: n }, () => entry)).run();
  };
  const unreadIn = async (w: TestWorker): Promise<number> => ((await (await w.get('/state')).json()) as StateSnapshot).unread_notifications;

  it('marks the listed ids read and answers how many are left; the snapshot agrees', async () => {
    worker = await startWorker();
    keep(worker, 3);
    expect(await unreadIn(worker)).toBe(3);

    const res = await worker.post('/notifications/read', { ids: [1, 2] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ unread: 1 });
    expect(await unreadIn(worker)).toBe(1);
  });

  it('marks everything up to an id read and leaves a newer entry unread', async () => {
    worker = await startWorker();
    keep(worker, 3);
    const res = await worker.post('/notifications/read', { up_to: 2 });
    expect(await res.json()).toEqual({ unread: 1 });
    expect(worker.db.select().from(notifications).all().map((r) => r.read_at !== null)).toEqual([true, true, false]);
  });

  it('puts notifications_read on the bus for the open streams', async () => {
    worker = await startWorker();
    keep(worker, 2);
    const stream = worker.events()[Symbol.asyncIterator]();
    expect((await stream.next()).value).toMatchObject({ type: 'state', state: { unread_notifications: 2 } });
    await worker.post('/notifications/read', { up_to: 1 });
    const frame = await stream.next();
    await stream.return?.();
    expect(frame.value).toEqual({ type: 'notifications_read', unread: 1 });
  });

  it('answers 400 with the field errors for a body that is neither ids nor up_to', async () => {
    worker = await startWorker();
    keep(worker, 1);
    for (const body of [{}, { ids: [] }, { ids: [0] }, { up_to: 0 }, { up_to: 'all' }, undefined]) {
      const res = await worker.post('/notifications/read', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toEqual({ errors: expect.any(Array) });
    }
    expect(await unreadIn(worker)).toBe(1);
  });
});

describe('GET /events', { timeout: 20_000 }, () => {
  it('sends a state frame first, then a device frame when a card is plugged', async () => {
    worker = await startWorker({ env: { AIM_POLL_INTERVAL_S: '1' } });
    const seen: AimEvent[] = [];
    for await (const e of worker.events()) {
      seen.push(e);
      if (seen.length === 1) await plugCard(worker, 'second');
      if (e.type === 'device' && e.device.id === 'fake-second') break;
    }
    expect(seen[0]).toMatchObject({ type: 'state', state: { devices: [], paused: true } });
    expect(seen.at(-1)).toMatchObject({
      type: 'device',
      device: { id: 'fake-second', sourceKind: 'fake' },
    });
  }, 10_000);

  it('sends a ping data event every pingMs, not a comment', async () => {
    worker = await startWorker({ pingMs: 15_000 });
    // Only the interval is faked, after the worker is up: the stream's own timer is made by the request.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const res = await worker.get('/events');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const PING = 'data: {"type":"ping"}\n\n';
    try {
      const first = decoder.decode((await reader.read()).value, { stream: true });
      expect(first.startsWith('data: {"type":"state"')).toBe(true);
      // One tick short of the interval: nothing on the stream (a real 150 ms wait, the clock being faked).
      let pending = reader.read();
      vi.advanceTimersByTime(14_999);
      expect(await Promise.race([pending.then(() => 'chunk'), delay(150).then(() => 'quiet')])).toBe('quiet');
      vi.advanceTimersByTime(1);
      expect(decoder.decode((await pending).value, { stream: true })).toBe(PING);
      // And again one interval later.
      pending = reader.read();
      vi.advanceTimersByTime(15_000);
      expect(decoder.decode((await pending).value, { stream: true })).toBe(PING);
    } finally {
      vi.useRealTimers();
      await reader.cancel();
    }
  });

  it('unsubscribes from the bus when the client aborts', async () => {
    worker = await startWorker();
    const before = worker.bus.listenerCount();
    const stream = worker.events()[Symbol.asyncIterator]();
    const first = await stream.next();
    expect(first.value).toMatchObject({ type: 'state' });
    expect(worker.bus.listenerCount()).toBe(before + 1);
    await stream.return?.();
    const deadline = Date.now() + 1000;
    while (worker.bus.listenerCount() !== before && Date.now() < deadline) await delay(20);
    expect(worker.bus.listenerCount()).toBe(before);
  });
});

describe('device and volume routes', { timeout: 20_000 }, () => {
  it('round-trips a device id with URL-special characters, encoded once, through the import and volume routes', async () => {
    // A space, `#` and `?` (no Windows folder name holds a `?`, so this source names the card), and
    // a `%41` that a second decode would turn into `A`.
    const id = 'fake-my card #1 ?x=%41&y';
    let card = '';
    worker = await startWorker({
      // The card's folder sits in the worker's temp dir, beside the fake dir, so the stop removes it.
      prepare: async (fakeDir) => {
        card = path.join(path.dirname(fakeDir), 'card');
        await mkdir(path.join(card, 'DCIM', '100X'), { recursive: true });
        await writeFile(path.join(card, 'DCIM', '100X', 'A.JPG'), 'x');
      },
      sources: [
        {
          kind: 'fake',
          poll: async () => [{ id, sourceKind: 'fake', sourceInstance: 'fake', label: 'my card' }],
          open: async (dev) => new DirSession(dev.id, card, async () => {}),
        },
      ],
    });
    await worker.waitFor((s) => s.devices.some((d) => d.id === id && d.state === 'waiting'));

    const imported = await worker.post(`/devices/${encodeURIComponent(id)}/import`, {});
    expect(imported.status).toBe(202);
    const { job_id: jobId } = (await imported.json()) as { job_id: number };
    expect(await worker.finishedJob(id)).toMatchObject({ id: jobId, volume_id: id });

    const patched = await worker.send('PATCH', `/volumes/${encodeURIComponent(id)}`, { nickname: 'Holiday' });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ id, nickname: 'Holiday' });

    // Present, so the delete is refused; the id reaches the command encoded once.
    const refused = await worker.send('DELETE', `/volumes/${encodeURIComponent(id)}`);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'Unplug it first' });
  });

  it('DELETE /volumes/:id answers 404 for an unknown card, and 409 for a drop folder that is still there', async () => {
    worker = await startWorker({ dropDir: true });
    const unknown = await worker.send('DELETE', '/volumes/fake-nope');
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'Unknown card fake-nope' });

    await mkdir(path.join(worker.dropDir!, 'phone'));
    await writeFile(path.join(worker.dropDir!, 'phone', 'IMG_0001.JPG'), 'x');
    await worker.waitFor((s) => s.devices.some((d) => d.id === 'drop-phone'), 15_000);
    const refused = await worker.send('DELETE', '/volumes/drop-phone');
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'Remove or disable its folder first' });
  }, 70_000); // a worker with a drop folder under the lane's load (6.2 s measured)
});

describe('settings routes', { timeout: 20_000 }, () => {
  it('POST /settings/reload re-reads the row and answers 204', async () => {
    worker = await startWorker();
    expect(worker.settings.get().general.auto_import).toBe(true);
    worker.db.sqlite
      .prepare("update settings set value = ? where key = 'app'")
      .run(JSON.stringify({ version: 1, general: { auto_import: false } }));
    const res = await worker.post('/settings/reload');
    expect(res.status).toBe(204);
    expect(worker.settings.get().general.auto_import).toBe(false);
  });

  it('POST /settings/reload drops the remembered tool answers, so a tool installed since is found', async () => {
    worker = await startWorker();
    const folder = await mkdtemp(path.join(tmpdir(), 'aim-reload-tools-'));
    try {
      const resolver = createToolResolver({ platform: 'linux', env: { PATH: folder }, toolsDir: undefined });
      setToolResolver(resolver);
      expect(await resolveTool('dnglab')).toBeUndefined();
      await writeFile(path.join(folder, 'dnglab'), '', { mode: 0o755 });
      expect(await resolveTool('dnglab')).toBeUndefined(); // still remembered as missing
      expect((await worker.post('/settings/reload')).status).toBe(204);
      expect(await resolveTool('dnglab')).toMatchObject({ name: 'dnglab', runnable: true });
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }, 20_000);

  describe('POST /settings/tool-warnings', () => {
    const nothingInstalled = (): void => setToolResolver(createToolResolver({ platform: 'linux', env: { PATH: '' }, toolsDir: undefined }));
    const warningsOf = async (doc: unknown): Promise<string[]> => ((await (await worker!.post('/settings/tool-warnings', doc)).json()) as { warnings: string[] }).warnings;

    it('names each enabled instance whose tool is missing, and none for a disabled one', async () => {
      worker = await startWorker();
      nothingInstalled();
      const warnings = await warningsOf({
        sources: [],
        transforms: [
          { id: 'dng1', type: 'dng', name: 'DNG', config: {} },
          { id: 'dng2', type: 'dng', name: 'DNG off', enabled: false, config: {} },
        ],
      });
      expect(warnings).toEqual(['DNG is on but needs dnglab, which is not installed.']);
    });

    it('words a tool the installer left out as left out, and reads the record again after a settings reload', async () => {
      worker = await startWorker();
      const folder = await mkdtemp(path.join(tmpdir(), 'aim-left-out-'));
      try {
        setToolResolver(createToolResolver({ platform: 'linux', env: { PATH: '' }, toolsDir: undefined, bundledDir: () => folder }));
        const document = { sources: [], transforms: [{ id: 'dng1', type: 'dng', name: 'DNG', config: {} }] };
        expect(await warningsOf(document)).toEqual(['DNG is on but needs dnglab, which is not installed.']);
        await writeFile(path.join(folder, 'left-out-at-install.txt'), `# Written by AIM's installer: the tools left out at install, one per line.\r\ndnglab\r\n`);
        expect(await warningsOf(document)).toEqual(['DNG is on but needs dnglab, which is not installed.']); // the record is kept like the lookup
        expect((await worker.post('/settings/reload')).status).toBe(204);
        expect(await warningsOf(document)).toEqual(['DNG is on but needs dnglab, which was left out when AIM was installed.']);
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    }, 20_000);

    it('warns of a missing lsblk and udisksctl for the volumes card reader on a Linux desktop only', async () => {
      worker = await startWorker({ platform: 'linux', env: { AIM_DESKTOP: '1' } });
      nothingInstalled();
      const document = { sources: [{ id: 'volumes', type: 'volumes', name: 'Card reader', config: {} }] };
      expect(await warningsOf(document)).toEqual(['Card reader is on but needs lsblk and udisksctl, which are not installed.']);
      await worker.stop();
      worker = await startWorker({ platform: 'linux' });
      nothingInstalled();
      expect(await warningsOf(document)).toEqual([]);
    });

    it('answers no warnings for a document the schema refuses', async () => {
      worker = await startWorker();
      nothingInstalled();
      expect(await warningsOf({ general: { poll_interval_s: 99 } })).toEqual([]);
    });
  });

  it('POST /settings/validate accepts a valid document', async () => {
    worker = await startWorker();
    const res = await worker.post('/settings/validate', {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ errors: [] });
  });

  it('POST /settings/validate reports a schema error by path', async () => {
    worker = await startWorker();
    const res = await worker.post('/settings/validate', { general: { poll_interval_s: 99 } });
    expect(res.status).toBe(200);
    const { errors } = (await res.json()) as { errors: Array<{ path: string; message: string }> };
    expect(errors).toHaveLength(1);
    expect(errors[0]?.path).toBe('general.poll_interval_s');
    expect(errors[0]?.message).toBeTruthy();
  });

  it('POST /settings/validate flags instances of unknown plugin types', async () => {
    worker = await startWorker();
    const one = await worker.post('/settings/validate', {
      exporters: [{ id: 'nas', type: 'nope', name: 'NAS' }],
    });
    expect(await one.json()).toEqual({
      errors: [{ path: 'exporters.0.type', message: 'Unknown exporter type "nope"' }],
    });
    const all = await worker.post('/settings/validate', {
      exporters: [{ id: 'a', type: 'x', name: 'A' }],
      transforms: [{ id: 'b', type: 'y', name: 'B' }],
      notifiers: [{ id: 'c', type: 'z', name: 'C' }],
    });
    const { errors } = (await all.json()) as { errors: Array<{ path: string }> };
    expect(errors.map((e) => e.path)).toEqual([
      'exporters.0.type',
      'transforms.0.type',
      'notifiers.0.type',
    ]);
  });

  it('POST /settings/validate keeps a stored instance of an unknown type, and refuses a new or retyped one', async () => {
    worker = await startWorker();
    const nas = { id: 'nas', type: 'folder', name: 'NAS', config: { root: '/import' } };
    const gone = { id: 'gone', type: 'gone-drop-in', name: 'Gone', config: { bucket: 'b' } };
    const pager = { id: 'pager', type: 'gone-notifier', name: 'Pager', config: {} };
    const stored = { version: 1, exporters: [nas, gone], notifiers: [pager] };
    worker.db.sqlite.prepare("update settings set value = ? where key = 'app'").run(JSON.stringify(stored));
    worker.settings.reload();
    const validate = async (doc: unknown) =>
      ((await (await worker!.post('/settings/validate', doc)).json()) as { errors: Array<{ path: string; message: string }> }).errors;

    // Re-saved as stored, edited elsewhere, reordered or with its own config changed: a broken
    // drop-in no longer blocks every save.
    expect(await validate(stored)).toEqual([]);
    expect(await validate({ ...stored, general: { poll_interval_s: 5 } })).toEqual([]);
    expect(await validate({ ...stored, exporters: [{ ...gone, config: { bucket: 'c' } }, nas] })).toEqual([]);

    expect(await validate({ ...stored, exporters: [nas, gone, { ...gone, id: 'more', name: 'More' }] })).toEqual([
      { path: 'exporters.2.type', message: 'Unknown exporter type "gone-drop-in"' },
    ]);
    expect(await validate({ ...stored, exporters: [{ ...nas, type: 'gone-drop-in' }, gone] })).toEqual([
      { path: 'exporters.0.type', message: 'Unknown exporter type "gone-drop-in"' },
    ]);
    // The same id in another list is another instance.
    expect(await validate({ ...stored, exporters: [nas], transforms: [gone] })).toEqual([
      { path: 'transforms.0.type', message: 'Unknown transformer type "gone-drop-in"' },
    ]);
  });

  it('POST /settings/validate checks instance configs against the plugin schema', async () => {
    worker = await startWorker();
    const sample: ExporterType = {
      pluginKind: 'exporter',
      typeId: 'sample',
      displayName: 'Sample',
      config: z.object({ path: z.string().min(1) }),
      create: () => ({ validate: async () => [], export: async function* () {} }),
    };
    worker.plugins.register(sample);
    const good = await worker.post('/settings/validate', {
      exporters: [{ id: 'nas', type: 'sample', name: 'NAS', config: { path: '/import' } }],
    });
    expect(await good.json()).toEqual({ errors: [] });
    const bad = await worker.post('/settings/validate', {
      exporters: [
        { id: 'nas', type: 'sample', name: 'NAS', config: { path: '/import' } },
        { id: 'usb', type: 'sample', name: 'USB', config: { path: '' } },
      ],
    });
    const { errors } = (await bad.json()) as { errors: Array<{ path: string }> };
    expect(errors.map((e) => e.path)).toEqual(['exporters.1.config.path']);
  });

  it("POST /settings/validate tells each instance's check whether the instance is switched on", async () => {
    worker = await startWorker();
    const told: Array<[string, boolean | undefined]> = [];
    const probe: ExporterType = {
      pluginKind: 'exporter',
      typeId: 'probe',
      displayName: 'Probe',
      config: z.object({}),
      validate: (_config, _settings, context) => {
        told.push(['exporter', context?.enabled]);
        return [];
      },
      create: () => ({ validate: async () => [], export: async function* () {} }),
    };
    worker.plugins.register(probe);
    const res = await worker.post('/settings/validate', {
      exporters: [
        { id: 'on', type: 'probe', name: 'On', config: {} },
        { id: 'off', type: 'probe', name: 'Off', enabled: false, config: {} },
      ],
    });
    expect(await res.json()).toEqual({ errors: [] });
    expect(told.toSorted()).toEqual([
      ['exporter', false],
      ['exporter', true],
    ]);
  });

  it('POST /settings/validate refuses one camera address on two enabled camera instances, whichever types they are, and not when one is disabled', async () => {
    worker = await startWorker();
    const camera = (id: string, type: 'ptp' | 'ptpip', address: string, enabled = true) => ({
      id,
      type,
      name: id,
      enabled,
      config: type === 'ptp' ? { network_cameras: [address] } : { cameras: [address] },
    });
    const validate = async (sources: unknown[]) =>
      ((await (await worker!.post('/settings/validate', { sources })).json()) as { errors: Array<{ path: string; message: string }> }).errors;

    const clash = await validate([camera('usb', 'ptp', '192.168.1.5'), camera('wifi', 'ptpip', '192.168.1.5:15740')]);
    expect(clash.map((e) => e.message)).toEqual(['192.168.1.5 is also configured on another camera instance', '192.168.1.5:15740 is also configured on another camera instance']);
    expect(clash.map((e) => e.path)).toEqual(['sources.0.config.network_cameras', 'sources.1.config.cameras']);
    expect(await validate([camera('usb', 'ptp', '192.168.1.5'), camera('wifi', 'ptpip', '192.168.1.5', false)])).toEqual([]);
    expect(await validate([camera('a', 'ptpip', '192.168.1.5'), camera('b', 'ptpip', '192.168.1.6')])).toEqual([]);
  });

  it('POST /settings/validate refuses a folder root inside the drop folder or containing it, at its key', async () => {
    worker = await startWorker({ dropDir: true });
    const dropDir = worker.dropDir!;
    const folder = (id: string, config: Record<string, unknown>, enabled = true) => ({ id, type: 'folder', name: id, enabled, config });
    const res = await worker.post('/settings/validate', {
      exporters: [
        folder('inside', { root: path.join(dropDir, 'imported') }),
        folder('above', { root: path.dirname(dropDir) }, false),
        folder('videos', { root: path.join(worker.configDir, 'nas'), videos_root: dropDir }),
        folder('beside', { root: `${dropDir}-out` }),
      ],
    });
    expect(await res.json()).toEqual({
      errors: [
        { path: 'exporters.0.config.root', message: 'Inside the drop folder' },
        { path: 'exporters.1.config.root', message: 'Contains the drop folder' },
        { path: 'exporters.2.config.videos_root', message: 'Inside the drop folder' },
      ],
    });
  });

  it("POST /settings/validate refuses a stored drop folder instance whose dir overlaps a folder exporter's root, at its dir field", async () => {
    worker = await startWorker();
    const root = path.join(worker.configDir, 'nas');
    const inside = path.join(root, 'in');
    const clear = path.join(worker.configDir, 'elsewhere');
    const drop = (id: string, dir: string) => ({ id, type: 'drop', name: id, config: { dir } });
    const res = await worker.post('/settings/validate', {
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', config: { root } }],
      sources: [drop('inbox', inside), drop('clear', clear)],
    });
    expect(await res.json()).toEqual({
      errors: [{ path: 'sources.0.config.dir', message: `exporter NAS root ${root} overlaps the drop folder ${inside}` }],
    });
  });

  it("POST /settings/validate refuses an rclone source whose remote rclone.conf lacks, at its remote field, through the source's async hook", async () => {
    worker = await startWorker();
    setCommandExists(() => Promise.resolve(true));
    setRcdProvider(() => ({ ensure: async () => undefined, listRemotes: async () => ['sftp'] }) as unknown as RcClient);
    try {
      const rclone = (id: string, remote: string) => ({ id, type: 'rclone', name: id, config: { remote } });
      const res = await worker.post('/settings/validate', { sources: [rclone('nas', 'sftp'), rclone('lost', 'gone')] });
      expect(await res.json()).toEqual({ errors: [{ path: 'sources.1.config.remote', message: 'Unknown rclone remote "gone"' }] });
      setCommandExists(() => Promise.resolve(false));
      const missing = await worker.post('/settings/validate', { sources: [rclone('lost', 'gone')] });
      expect(await missing.json()).toEqual({ errors: [] });
    } finally {
      setCommandExists(null);
      setRcdProvider(null);
    }
  });

  it('POST /settings/validate checks no root against a drop folder while none is set', async () => {
    worker = await startWorker();
    const res = await worker.post('/settings/validate', {
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', config: { root: path.join(worker.configDir, 'drop') } }],
    });
    expect(await res.json()).toEqual({ errors: [] });
  });

  it('POST /settings/validate refuses a folder or rclone layout template with bad syntax, at its key', async () => {
    worker = await startWorker();
    const res = await worker.post('/settings/validate', {
      exporters: [
        { id: 'nas', type: 'folder', name: 'NAS', config: { root: '/import', folder_template: '{YYYY}/{camera|bogus}' } },
        { id: 'cloud', type: 'rclone', name: 'Cloud', config: { remote: 'b2', filename_template: '{YYYY' } },
      ],
    });
    expect(await res.json()).toEqual({
      errors: [
        { path: 'exporters.0.config.folder_template', message: 'Unknown filter "bogus"' },
        { path: 'exporters.1.config.filename_template', message: 'Filename template must contain {filename}, {stem} or {seq}' },
        { path: 'exporters.1.config.filename_template', message: 'Unbalanced or malformed token near "{YYYY"' },
      ],
    });
  });
});

describe('POST /volumes/import', { timeout: 20_000 }, () => {
  const card = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    nickname: 'Studio A',
    ignored: false,
    rules: null,
    label: 'SONY',
    vendor: 'Sony',
    model: 'SF-G64',
    fstype: 'exfat',
    size: 64_000_000_000,
    ...extra,
  });

  it('needs the token, and answers 400 for a body that does not parse, writing nothing', async () => {
    worker = await startWorker();
    expect((await fetch(`${worker.url}/volumes/import`, { method: 'POST' })).status).toBe(401);
    for (const body of [{}, { cards: [], settings: {} }, { cards: [{ id: '' }], settings: {}, trial: true }, { cards: [card('x')], settings: { general: { poll_interval_s: 99 } }, trial: false }]) {
      const res = await worker.post('/volumes/import', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toEqual({ errors: expect.any(Array) });
    }
    expect(worker.db.sqlite.prepare('select count(*) as n from volumes').get()).toEqual({ n: 0 });
  });

  it('answers 200 { written, cards } with each card in the order sent, and a card with errors is still a 200', async () => {
    worker = await startWorker();
    const good = await worker.post('/volumes/import', { cards: [card('b'), card('a')], settings: {}, trial: false });
    expect(good.status).toBe(200);
    expect(await good.json()).toEqual({
      written: true,
      cards: [
        { id: 'b', errors: [] },
        { id: 'a', errors: [] },
      ],
    });
    const bad = await worker.post('/volumes/import', { cards: [card('c', { rules: { exporters: ['nope'] } })], settings: {}, trial: false });
    expect(bad.status).toBe(200);
    expect(await bad.json()).toEqual({ written: false, cards: [{ id: 'c', errors: [{ path: 'rules', message: 'Exporter "nope" no longer exists' }] }] });
  });

  it('reads a body over the 1 MiB default, as far as 8 MiB', async () => {
    worker = await startWorker();
    const cards = Array.from({ length: 1500 }, (_, i) => card(`big-${i}`, { label: 'L'.repeat(1000) }));
    const res = await worker.post('/volumes/import', { cards, settings: {}, trial: true });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { cards: unknown[] }).cards).toHaveLength(1500);
    const over = await postClaiming(worker, '/volumes/import', 9 * 1024 * 1024);
    expect(over.status).toBe(413);
  });
});

describe('POST /settings/missing-paths', { timeout: 20_000 }, () => {
  it('needs the token, and answers 400 for a settings document the schema refuses', async () => {
    worker = await startWorker();
    expect((await fetch(`${worker.url}/settings/missing-paths`, { method: 'POST' })).status).toBe(401);
    const res = await worker.post('/settings/missing-paths', { settings: { general: { poll_interval_s: 99 } } });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ errors: [expect.objectContaining({ path: 'settings.general.poll_interval_s' })] });
    expect((await worker.post('/settings/missing-paths', {})).status).toBe(400);
  });

  it('answers { missing } with the folder that is not here, and nothing for one that is', async () => {
    worker = await startWorker();
    const here = path.join(worker.configDir, 'here');
    const gone = path.join(worker.configDir, 'gone');
    await mkdir(here);
    const folder = (id: string, root: string) => ({ id, type: 'folder', name: id, config: { root } });
    const res = await worker.post('/settings/missing-paths', { settings: { exporters: [folder('present', here), folder('absent', gone)] } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ missing: [{ list: 'exporters', id: 'absent', field: 'root', path: gone }] });
  });

  it('reads a document over the 1 MiB default', async () => {
    worker = await startWorker();
    const exporters = Array.from({ length: 1500 }, (_, i) => ({ id: `s${i}`, type: 'webhook', name: 'N'.repeat(1000), config: { url: 'https://example.com/hook' } }));
    const res = await worker.post('/settings/missing-paths', { settings: { exporters } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ missing: [] });
  });
});

describe('GET /plugins', { timeout: 20_000 }, () => {
  it('lists the built-in exporters, notifiers and sources and no load errors', async () => {
    worker = await startWorker();
    const res = await worker.get('/plugins');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { plugins: Array<{ typeId: string; builtin: boolean }>; errors: unknown[] };
    expect(body.plugins.map((p) => [p.typeId, p.builtin])).toEqual([
      ['folder', true],
      ['immich', true],
      ['immich-cli', true],
      ['rclone', true],
      ['webhook', true],
      ['script', true],
      ['manifest', true],
      ['media_server', true],
      ['restic', true],
      ['video', true],
      ['heif', true],
      ['preview-jpeg', true],
      ['share', true],
      ['metadata', true],
      ['dng', true],
      ['timelapse', true],
      ['hdr', true],
      ['panorama', true],
      ['focus-stack', true],
      ['ntfy', true],
      ['gotify', true],
      ['webhook', true],
      ['apprise', true],
      ['block', true],
      ['ptp', true],
      ['ptpip', true],
      ['drop', true],
      ['rclone', true],
    ]);
    expect(body.errors).toEqual([]);
  });

  it('loads drop-ins from <configDir>/plugins at start-up', async () => {
    const fixture = fileURLToPath(new URL('../test/fixtures/plugins/good-exporter.mjs', import.meta.url));
    worker = await startWorker({
      prepare: async (fakeDir) => {
        const dir = path.join(path.dirname(fakeDir), 'plugins');
        await mkdir(dir);
        await copyFile(fixture, path.join(dir, 'good-exporter.mjs'));
      },
    });
    const body = (await (await worker.get('/plugins')).json()) as { plugins: Array<{ typeId: string }> };
    expect(body.plugins.map((p) => p.typeId)).toEqual([
      'folder',
      'immich',
      'immich-cli',
      'rclone',
      'webhook',
      'script',
      'manifest',
      'media_server',
      'restic',
      'good-drop-in',
      'video',
      'heif',
      'preview-jpeg',
      'share',
      'metadata',
      'dng',
      'timelapse',
      'hdr',
      'panorama',
      'focus-stack',
      'ntfy',
      'gotify',
      'webhook',
      'apprise',
      'block',
      'ptp',
      'ptpip',
      'drop',
      'rclone',
    ]);
  });
});

describe('upload routes', { timeout: 20_000 }, () => {
  const TWO_BYTES = new Uint8Array([1, 2]);
  const RANGE = { 'Content-Range': 'bytes 0-1/2' };
  const RANGE_REQUIRED = { error: "Content-Range must be 'bytes <start>-<end>/<total>'" };

  it('PUT /uploads/:job/files/:n needs the bearer token, then a well-formed Content-Range (400)', async () => {
    worker = await startWorker();
    const anonymous = await fetch(`${worker.url}/uploads/1/files/0`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream', ...RANGE },
      body: TWO_BYTES,
    });
    expect(anonymous.status).toBe(401);

    const missing = await worker.put('/uploads/1/files/0', TWO_BYTES);
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual(RANGE_REQUIRED);
    const backwards = await worker.put('/uploads/1/files/0', TWO_BYTES, { 'Content-Range': 'bytes 1-0/2' });
    expect(backwards.status).toBe(400);
    expect(await backwards.json()).toEqual(RANGE_REQUIRED);
  });

  it('answers 413 for a range longer than MAX_CHUNK_BYTES, and takes one of exactly that length', async () => {
    worker = await startWorker();
    const over = await worker.put('/uploads/1/files/0', TWO_BYTES, {
      'Content-Range': `bytes 0-${MAX_CHUNK_BYTES}/${MAX_CHUNK_BYTES + 1}`,
    });
    expect(over.status).toBe(413);
    expect(await over.json()).toEqual({ error: `A chunk carries at most ${MAX_CHUNK_BYTES} bytes` });

    // Within the cap the chunk reaches the registry, which has no upload for job 1.
    const atCap = await worker.put('/uploads/1/files/0', TWO_BYTES, {
      'Content-Range': `bytes 0-${MAX_CHUNK_BYTES - 1}/${MAX_CHUNK_BYTES}`,
    });
    expect(atCap.status).toBe(404);
    expect(await atCap.json()).toEqual({ error: 'No upload for job 1' });
  });

  it('answers a ChunkRangeError with 416 and the offset the file continues at', async () => {
    worker = await startWorker();
    const append = vi.spyOn(worker.uploads, 'appendChunk').mockRejectedValue(new ChunkRangeError(4));
    const res = await worker.put('/uploads/3/files/7', TWO_BYTES, { 'Content-Range': 'bytes 6-7/8' });
    expect(res.status).toBe(416);
    expect(await res.json()).toEqual({ error: 'The file continues at byte 4', offset: 4 });
    expect(append).toHaveBeenCalledWith(3, 7, { start: 6, end: 7, total: 8 }, expect.anything());
  });

  it('refuses a chunk sent as JSON with Fastify’s own 415', async () => {
    worker = await startWorker();
    const res = await worker.put('/uploads/1/files/0', new TextEncoder().encode('{}'), {
      'Content-Type': 'application/json',
      'Content-Range': 'bytes 0-1/2',
    });
    expect(res.status).toBe(415);
    expect(await res.json()).toEqual({ error: expect.stringContaining('Unsupported Media Type') });
  });

  it('answers a chunk with no Content-Type and no body with 415, not a 500', async () => {
    worker = await startWorker();
    const append = vi.spyOn(worker.uploads, 'appendChunk').mockResolvedValue({ offset: 2, done: true });
    // Fastify runs no body parser when there is neither a type nor a body; the handler must not take the missing stream for one.
    const res = await fetch(`${worker.url}/uploads/1/files/0`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${worker.token}`, 'Content-Range': 'bytes 0-1/2' },
    });
    expect(res.status).toBe(415);
    expect(await res.json()).toEqual({ error: 'Chunks must be sent as application/octet-stream' });
    expect(append).not.toHaveBeenCalled();
  });

  it('POST /uploads/check reads a manifest over the 1 MiB default body limit', async () => {
    worker = await startWorker();
    const files = Array.from({ length: 8000 }, (_, n) => ({
      n,
      relpath: `DCIM/${'100PHONE'.repeat(10)}/IMG_${String(n).padStart(5, '0')}.JPG`,
      size: 1,
      mtime: 1_700_000_000_000,
      xxh128: n.toString(16).padStart(32, '0'),
    }));
    const manifest = { card: { id: 'e'.repeat(32), name: 'Desktop · Firefox' }, files };
    expect(JSON.stringify(manifest).length).toBeGreaterThan(1024 * 1024);

    const res = await worker.post('/uploads/check', manifest);
    expect(res.status).toBe(200);
    const check = (await res.json()) as UploadCheck;
    expect(check).toMatchObject({ skipped: [], ignored: [], bytes_to_send: 8000 });
    expect(check.send).toHaveLength(8000);
    expect((await worker.post('/uploads/check', { card: manifest.card, files: [] })).status).toBe(400);
  });

  it('answers 404 for the offsets and the finish of a job with no upload', async () => {
    worker = await startWorker();
    const offsets = await worker.get('/uploads/7');
    expect(offsets.status).toBe(404);
    expect(await offsets.json()).toEqual({ error: 'No upload for job 7' });
    const finish = await worker.post('/uploads/7/finish');
    expect(finish.status).toBe(404);
    expect(await finish.json()).toEqual({ error: 'No upload for job 7' });
    expect((await worker.get('/uploads/seven')).status).toBe(400);
  });
});

describe('parseContentRange', () => {
  it('reads bytes <start>-<end>/<total>, the end inclusive', () => {
    expect(parseContentRange('bytes 0-1/2')).toEqual({ start: 0, end: 1, total: 2 });
    expect(parseContentRange('bytes 8388608-9437183/9437184')).toEqual({ start: 8388608, end: 9437183, total: 9437184 });
    expect(parseContentRange('bytes 5-5/6')).toEqual({ start: 5, end: 5, total: 6 });
  });

  it.each([
    undefined,
    '',
    'bytes 0-1',
    'bytes 0-1/*',
    'bytes */2',
    'bytes=0-1/2',
    ' bytes 0-1/2',
    'bytes 0-1/2 ',
    'bytes -1-1/2',
    'bytes 1-0/2',
    'bytes 0-2/2',
    `bytes 0-1/${'9'.repeat(20)}`,
  ])('refuses %j', (header) => {
    expect(parseContentRange(header)).toBeUndefined();
  });
});
