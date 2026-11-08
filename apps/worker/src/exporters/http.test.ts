import { delay, http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { postJson } from './http.ts';

const URL_ = 'http://receiver.test/in';
const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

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
