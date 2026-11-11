import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { delay, http, HttpResponse, passthrough } from 'msw';
import { setupServer } from 'msw/node';
import { getJson, httpRequest, postJson, readCapped } from './http.ts';

const URL_ = 'http://receiver.test/in';
const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe('readCapped', () => {
  it('stops reading a body that never ends once it has the cap, and cancels the stream', async () => {
    let pulls = 0;
    let cancelled = false;
    const chunk = new TextEncoder().encode('é'.repeat(8 * 1024));
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });

    const text = await readCapped(new Response(endless));

    // 16 KiB a chunk, the cap 64 KiB: the fourth chunk reaches the cap, so no fifth is read and the text is exactly the cap.
    expect(new TextEncoder().encode(text).byteLength).toBe(64 * 1024);
    expect(text.length).toBe(32 * 1024);
    expect(pulls).toBeLessThan(20);
    await vi.waitFor(() => expect(cancelled).toBe(true));
  });

  it('is empty for an answer with no body, and for a body that breaks off', async () => {
    expect(await readCapped(new Response(null, { status: 204 }))).toBe('');
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('partial'));
        controller.error(new Error('connection reset'));
      },
    });
    expect(await readCapped(new Response(broken))).toBe('');
  });

  it("rejects when the timeout signal it is given strikes mid-body, and not for the cap's own cancel", async () => {
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('half a bod'));
      },
    });
    const late = AbortSignal.timeout(50);
    const timeoutError = await readCapped(new Response(stalled), late).catch((e: unknown) => e);
    expect(timeoutError).toBeInstanceOf(Error);
    expect((timeoutError as Error).name).toBe('TimeoutError');

    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode('x'.repeat(16 * 1024)));
      },
    });
    const capped = await readCapped(new Response(endless), AbortSignal.timeout(5_000));
    expect(capped).toHaveLength(64 * 1024);
  });
});

describe('postJson', () => {
  it('posts the body as it is, with the headers, and answers the status, headers and text', async () => {
    let seen: { body: string; headers: Headers } | undefined;
    server.use(
      http.post(URL_, async ({ request }) => {
        seen = { body: await request.text(), headers: request.headers };
        return new HttpResponse('thanks', { status: 202, statusText: 'Accepted', headers: { 'x-receipt': 'r1' } });
      }),
    );

    const res = await postJson(URL_, '{"a":1}', { headers: { 'Content-Type': 'application/json', 'X-One': '1' }, timeoutMs: 5_000 });

    expect(seen?.body).toBe('{"a":1}');
    expect([seen?.headers.get('content-type'), seen?.headers.get('x-one')]).toEqual(['application/json', '1']);
    expect([res.status, res.statusText, res.text, res.headers.get('x-receipt')]).toEqual([202, 'Accepted', 'thanks', 'r1']);
  });

  it('keeps at most 64 KiB of an answer\'s body', async () => {
    server.use(http.post(URL_, () => new HttpResponse('x'.repeat(320 * 1024), { status: 200 })));
    const res = await postJson(URL_, '{}', { timeoutMs: 5_000 });
    expect(res.text).toHaveLength(64 * 1024);
  });

  it('does not throw for a non-2xx answer', async () => {
    server.use(http.post(URL_, () => new HttpResponse('nope', { status: 500, statusText: 'Internal Server Error' })));
    const res = await postJson(URL_, '{}', { timeoutMs: 5_000 });
    expect([res.status, res.statusText, res.text]).toEqual([500, 'Internal Server Error', 'nope']);
  });

  it('does not follow a redirect: the 3xx is the answer, so the body and signature are not sent elsewhere', async () => {
    server.use(http.post(URL_, () => new HttpResponse(null, { status: 307, statusText: 'Temporary Redirect', headers: { location: 'http://elsewhere.test/' } })));
    expect((await postJson(URL_, '{}', { timeoutMs: 5_000 })).status).toBe(307);
  });

  it('throws a timeout error naming the limit, not the address', async () => {
    server.use(http.post(URL_, () => delay('infinite')));
    const err = await postJson(URL_, '{}', { timeoutMs: 50 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('request timed out after 0.05 s');
  });

  it('throws an abort error when the signal aborts, and not at all for one that already did', async () => {
    server.use(http.post(URL_, () => delay('infinite')));
    const controller = new AbortController();
    const pending = postJson(URL_, '{}', { timeoutMs: 5_000, signal: controller.signal }).catch((e: unknown) => e);
    controller.abort();
    expect(((await pending) as Error).message).toBe('request aborted');
    const again = await postJson(URL_, '{}', { timeoutMs: 5_000, signal: AbortSignal.abort() }).catch((e: unknown) => e);
    expect((again as Error).message).toBe('request aborted');
  });

  it('never repeats a user name or password of the address in its error (C3-05)', async () => {
    // Node's fetch refuses an address with credentials and names the whole address in its error.
    for (const run of [() => postJson('http://bob:s3cret@receiver.test/in', '{}', { timeoutMs: 5_000 }), () => getJson('http://bob:s3cret@receiver.test/in', { timeoutMs: 5_000 })]) {
      const err = (await run().catch((e: unknown) => e)) as Error;
      expect(err).toBeInstanceOf(Error);
      expect(err.message).not.toContain('s3cret');
      expect(err.message).not.toContain('bob');
    }
  });

  it('throws a plain error for a network failure, without the address', async () => {
    server.use(http.post(URL_, () => HttpResponse.error()));
    const err = (await postJson(URL_, '{}', { timeoutMs: 5_000 }).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).not.toContain('receiver.test');
  });

  it('names a header fetch refuses and never its value', async () => {
    const err = (await postJson(URL_, '{}', { headers: { Authorization: 'Bearer bad\nsecret-value' }, timeoutMs: 5_000 }).catch((e: unknown) => e)) as Error;
    expect(err.message).toBe('Header "Authorization" has an invalid value');
  });
});

describe('a timeout that strikes after the headers', () => {
  /** A 200 whose body sends a few bytes and then stalls: the headers are in, the body never ends. */
  const stalled = () =>
    new HttpResponse(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"MediaContainer":'));
        },
      }),
      { status: 200, statusText: 'OK' },
    );

  it('rejects as the same timeout a pre-header timeout gives, and never answers half a body (getJson and postJson)', async () => {
    server.use(http.get(URL_, stalled));
    const viaGet = (await getJson(URL_, { timeoutMs: 100 }).catch((e: unknown) => e)) as Error;
    expect(viaGet).toBeInstanceOf(Error);
    expect(viaGet.message).toBe('request timed out after 0.1 s');

    server.use(http.post(URL_, stalled));
    const viaPost = (await postJson(URL_, '{}', { timeoutMs: 100 }).catch((e: unknown) => e)) as Error;
    expect(viaPost.message).toBe('request timed out after 0.1 s');
  });

  it('still ends a body the cap cut with the capped text', async () => {
    server.use(http.get(URL_, () => new HttpResponse('x'.repeat(320 * 1024), { status: 200 })));
    const capped = await httpRequest('GET', URL_, { timeoutMs: 5_000 });
    expect([capped.status, capped.text.length]).toEqual([200, 64 * 1024]);
  });

  it('rejects over a real socket whose body stalls after the headers, which the transport itself aborts', async () => {
    const sockets = new Set<Socket>();
    const stalling = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('[{"Name":');
    });
    stalling.on('connection', (socket) => sockets.add(socket));
    await new Promise<void>((resolve) => stalling.listen(0, '127.0.0.1', resolve));
    const { port } = stalling.address() as AddressInfo;
    const real = `http://127.0.0.1:${port}/library/sections`;
    server.use(http.get(real, () => passthrough()));
    try {
      const err = (await getJson(real, { timeoutMs: 150 }).catch((e: unknown) => e)) as Error;
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toBe('request timed out after 0.15 s');
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => stalling.close(resolve));
    }
  });
});

describe('getJson and httpRequest', () => {
  it('gets with the headers and no body, and answers the parsed JSON beside the status and text', async () => {
    let seen: { method: string; body: string; token: string | null } | undefined;
    server.use(
      http.get(URL_, async ({ request }) => {
        seen = { method: request.method, body: await request.text(), token: request.headers.get('x-emby-token') };
        return HttpResponse.json([{ Name: 'Home videos' }], { status: 200, statusText: 'OK' });
      }),
    );

    const res = await getJson(URL_, { headers: { 'X-Emby-Token': 'k' }, timeoutMs: 5_000 });

    expect(seen).toEqual({ method: 'GET', body: '', token: 'k' });
    expect([res.status, res.statusText, res.json]).toEqual([200, 'OK', [{ Name: 'Home videos' }]]);
    expect(res.text).toBe('[{"Name":"Home videos"}]');
  });

  it('parses a list over 64 KiB, the size of a server with many libraries (C3-07)', async () => {
    const libraries = Array.from({ length: 60 }, (_, i) => ({ Name: 'Library ' + i, LibraryOptions: { notes: 'x'.repeat(4 * 1024) } }));
    const body = JSON.stringify(libraries);
    expect(body.length).toBeGreaterThan(200 * 1024);
    server.use(http.get(URL_, () => new HttpResponse(body, { status: 200 })));

    const res = await getJson(URL_, { timeoutMs: 5_000 });

    expect(res.text).toHaveLength(body.length);
    expect(res.json).toEqual(libraries);
  });

  it('reads at most 4 MiB of a 200 answer, and keeps 64 KiB of a refusal and of a POST answer (C3-07)', async () => {
    const huge = '[' + '0,'.repeat(3 * 1024 * 1024); // 6 MiB, never ends as JSON
    server.use(http.get(URL_, () => new HttpResponse(huge, { status: 200 })));
    const ok = await getJson(URL_, { timeoutMs: 5_000 });
    expect(ok.text).toHaveLength(4 * 1024 * 1024);
    expect(ok.json).toBeUndefined();

    server.use(http.get(URL_, () => new HttpResponse('é'.repeat(100 * 1024), { status: 503 })));
    const refused = await getJson(URL_, { timeoutMs: 5_000 });
    expect(new TextEncoder().encode(refused.text).byteLength).toBeLessThanOrEqual(64 * 1024);
    expect(refused.text.length).toBeGreaterThan(30 * 1024);

    server.use(http.post(URL_, () => new HttpResponse('x'.repeat(100 * 1024), { status: 200 })));
    expect((await postJson(URL_, '{}', { timeoutMs: 5_000 })).text).toHaveLength(64 * 1024);
  });

  it('has no JSON for an answer that is not JSON, and does not throw for a non-2xx one', async () => {
    server.use(http.get(URL_, () => new HttpResponse('<html>no</html>', { status: 401, statusText: 'Unauthorized' })));
    const res = await getJson(URL_, { timeoutMs: 5_000 });
    expect([res.status, res.statusText, res.json]).toEqual([401, 'Unauthorized', undefined]);
  });

  it('does not follow a redirect, and times out and aborts as postJson does', async () => {
    server.use(http.get(URL_, () => new HttpResponse(null, { status: 302, headers: { location: 'http://elsewhere.test/' } })));
    expect((await getJson(URL_, { timeoutMs: 5_000 })).status).toBe(302);
    server.use(http.get(URL_, () => delay('infinite')));
    const slow = (await getJson(URL_, { timeoutMs: 50 }).catch((e: unknown) => e)) as Error;
    expect(slow.message).toBe('request timed out after 0.05 s');
    const aborted = (await getJson(URL_, { timeoutMs: 5_000, signal: AbortSignal.abort() }).catch((e: unknown) => e)) as Error;
    expect(aborted.message).toBe('request aborted');
  });

  it('sends a POST with no body at all when none is given', async () => {
    let seen: { method: string; body: string } | undefined;
    server.use(
      http.post(URL_, async ({ request }) => {
        seen = { method: request.method, body: await request.text() };
        return new HttpResponse(null, { status: 204, statusText: 'No Content' });
      }),
    );

    const res = await httpRequest('POST', URL_, { timeoutMs: 5_000 });

    expect([res.status, res.text]).toEqual([204, '']);
    expect(seen).toEqual({ method: 'POST', body: '' });
  });
});
