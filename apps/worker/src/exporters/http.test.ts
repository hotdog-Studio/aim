import { delay, http, HttpResponse } from 'msw';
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

    // 16 KiB a chunk: the fifth chunk passes the cap and the text is cut at the cap's byte, not past it.
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(64 * 1024);
    expect(text.length).toBeGreaterThan(30_000);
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
