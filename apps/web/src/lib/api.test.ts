import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, apiRaw, csrfToken, errorMessages, sessionExpired } from './api.ts';

const fetchMock = vi.fn();

function reply(status: number, body?: unknown, statusText = ''): Response {
  let text: string | null = null;
  if (body !== undefined) text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, { status, statusText });
}

function stubFetch(res: Response) {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(res);
  vi.stubGlobal('fetch', fetchMock);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('api', () => {
  it('adds X-AIM-CSRF from the meta tag when a document exists', async () => {
    vi.stubGlobal('document', { querySelector: () => ({ content: 'tok' }) });
    stubFetch(reply(200, { ok: true }));
    await api('/api/x');
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(new Headers(init.headers).get('X-AIM-CSRF')).toBe('tok');
    expect(init.credentials).toBe('same-origin');
  });

  it('sends no CSRF header without a document', async () => {
    stubFetch(reply(200, {}));
    await api('/api/x');
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(new Headers(init.headers).has('X-AIM-CSRF')).toBe(false);
  });

  it('serialises json and sets the content type', async () => {
    stubFetch(reply(200, { id: 1 }));
    const out = await api<{ id: number }>('/api/x', { method: 'POST', json: { a: 1 } });
    expect(out).toEqual({ id: 1 });
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{"a":1}');
    expect(new Headers(init.headers).get('Content-Type')).toBe('application/json');
  });

  it('resolves undefined for a 204', async () => {
    stubFetch(reply(204));
    expect(await api('/api/x', { method: 'POST' })).toBeUndefined();
  });

  it('throws ApiError carrying error and errors', async () => {
    const errors = [{ path: 'rules', message: 'bad' }];
    stubFetch(reply(400, { error: 'validation', errors }, 'Bad Request'));
    const err = await api('/api/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 400, message: 'validation', errors });
  });

  it('uses the status text when the worker body has errors but no error', async () => {
    const errors = [{ path: 'rules', message: 'bad' }];
    stubFetch(reply(400, { errors }, 'Bad Request'));
    const err = await api('/api/x').catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 400, message: 'Bad Request', errors });
  });

  it('uses the status text for a non-JSON error body', async () => {
    stubFetch(reply(502, '<html>bad gateway</html>', 'Bad Gateway'));
    const err = await api('/api/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 502, message: 'Bad Gateway' });
    expect((err as ApiError).errors).toBeUndefined();
  });

  it('says "AIM answered <status>" when a non-JSON error has no status text, as over HTTP/2 (C5-06)', async () => {
    stubFetch(reply(502, '<html>bad gateway</html>'));
    const err = await api('/api/x').catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 502, message: 'AIM answered 502' });
    expect(errorMessages(err)).toEqual(['AIM answered 502']);
  });

  it('says it too for a JSON error whose error is not text, and for apiRaw (C5-06)', async () => {
    stubFetch(reply(520, { error: 7 }));
    expect(await api('/api/x').catch((e: unknown) => e)).toMatchObject({ message: 'AIM answered 520' });
    stubFetch(reply(504, 'gateway timeout'));
    expect(await apiRaw('/api/y', { method: 'PUT' }).catch((e: unknown) => e)).toMatchObject({ message: 'AIM answered 504' });
  });
});

describe('csrfToken', () => {
  it("is the page's aim-csrf meta tag, and undefined without a document or a token", () => {
    expect(csrfToken()).toBeUndefined();
    vi.stubGlobal('document', { querySelector: () => ({ content: '' }) });
    expect(csrfToken()).toBeUndefined();
    vi.stubGlobal('document', { querySelector: (q: string) => (q === 'meta[name="aim-csrf"]' ? { content: 'tok' } : null) });
    expect(csrfToken()).toBe('tok');
  });
});

describe('apiRaw', () => {
  const chunk = new Uint8Array([1, 2, 3]);
  const RANGE = { 'Content-Type': 'application/octet-stream', 'Content-Range': 'bytes 0-2/3' };

  it('sends the body as is with X-AIM-CSRF and its own headers, and resolves the JSON answer', async () => {
    vi.stubGlobal('document', { querySelector: () => ({ content: 'tok' }) });
    stubFetch(reply(200, { offset: 3, done: true }));
    const signal = new AbortController().signal;
    const out = await apiRaw<{ offset: number; done: boolean }>('/api/uploads/7/files/0', {
      method: 'PUT',
      body: chunk,
      headers: RANGE,
      signal,
    });
    expect(out).toEqual({ offset: 3, done: true });
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe('/api/uploads/7/files/0');
    expect(init).toMatchObject({ method: 'PUT', body: chunk, credentials: 'same-origin', signal });
    expect(Object.fromEntries(new Headers(init.headers))).toEqual({
      'content-type': 'application/octet-stream',
      'content-range': 'bytes 0-2/3',
      'x-aim-csrf': 'tok',
    });
  });

  it('resolves undefined for a 204', async () => {
    stubFetch(reply(204));
    expect(await apiRaw('/api/uploads/7/finish', { method: 'POST' })).toBeUndefined();
  });

  it("throws ApiError with the body's error, keeping a 416's offset on details", async () => {
    stubFetch(reply(416, { error: 'Chunk does not start at the received offset', offset: 1024 }, 'Range Not Satisfiable'));
    const err = await apiRaw('/api/uploads/7/files/0', { method: 'PUT', body: chunk, headers: RANGE }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 416, message: 'Chunk does not start at the received offset', details: { offset: 1024 } });
  });

  it("keeps a 409's queued flag on details, and leaves details out when the body has nothing more", async () => {
    stubFetch(reply(409, { error: 'Upload is not receiving', queued: true }));
    const queued = await apiRaw('/api/uploads/7/files/0', { method: 'PUT', body: chunk }).catch((e: unknown) => e);
    expect(queued).toMatchObject({ status: 409, message: 'Upload is not receiving', details: { queued: true } });
    stubFetch(reply(404, { error: 'Job 7 not found' }));
    const gone = await apiRaw('/api/uploads/7/files/0', { method: 'PUT', body: chunk }).catch((e: unknown) => e);
    expect(gone).toMatchObject({ status: 404, message: 'Job 7 not found' });
    expect((gone as ApiError).details).toBeUndefined();
  });

  it('uses the status text for an error body that is not JSON', async () => {
    stubFetch(reply(502, '<html>bad gateway</html>', 'Bad Gateway'));
    const err = await apiRaw('/api/uploads/7/files/0', { method: 'PUT', body: chunk }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 502, message: 'Bad Gateway' });
    expect((err as ApiError).details).toBeUndefined();
  });
});

describe("automatic requests (the owner's D60)", () => {
  const headerOf = () => new Headers((fetchMock.mock.calls[0]![1] as RequestInit).headers).get('x-aim-automatic');

  it('api() sends the automatic marker only when asked', async () => {
    stubFetch(reply(200, {}));
    await api('/api/x');
    expect(headerOf()).toBeNull();
    stubFetch(reply(200, {}));
    await api('/api/x', { automatic: true });
    expect(headerOf()).toBe('1');
  });

  it('sessionExpired marks its probe automatic only when asked, so the top bar page-load probe slides', async () => {
    stubFetch(reply(200, {}));
    await sessionExpired();
    expect(headerOf()).toBeNull();
    stubFetch(reply(401, {}));
    expect(await sessionExpired({ automatic: true })).toBe(true);
    expect(headerOf()).toBe('1');
  });
});

describe('sessionExpired', () => {
  it('is true when /api/state answers 401', async () => {
    stubFetch(reply(401, { error: 'Not signed in' }));
    expect(await sessionExpired()).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith('/api/state', { credentials: 'same-origin', signal: expect.any(AbortSignal) });
  });

  it('gives up after 5 s without an answer: that is no proof of expiry', async () => {
    const timeoutOf = AbortSignal.timeout.bind(AbortSignal);
    // The probe asks for 5 s; the test lets that signal fire after 10 ms.
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeoutOf(10));
    fetchMock.mockReset();
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    expect(await sessionExpired()).toBe(false);
    expect(timeout).toHaveBeenCalledWith(5000);
  });

  it.each([200, 403, 502, 503])('is false when it answers %i', async (status) => {
    stubFetch(reply(status, {}));
    expect(await sessionExpired()).toBe(false);
  });

  it('is false when the request itself fails', async () => {
    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', fetchMock);
    expect(await sessionExpired()).toBe(false);
  });
});

describe('errorMessages', () => {
  const rejected = new ApiError(400, 'validation', [
    { path: 'rules', message: 'Exporter "gone" no longer exists' },
    { path: 'rules.clock_offset', message: 'Invalid string' },
    { path: 'rulesets', message: 'Not a sibling' },
    { path: 'nickname', message: 'Too long' },
    { path: '', message: 'Whole body' },
  ]);

  it('gives each rejected field its message, prefixed by the field’s path below the scope', () => {
    expect(errorMessages(rejected, 'rules')).toEqual([
      'Exporter "gone" no longer exists',
      'clock_offset: Invalid string',
      'rulesets: Not a sibling',
      'nickname: Too long',
      'Whole body',
    ]);
  });

  it('prefixes every path without a scope', () => {
    expect(errorMessages(new ApiError(400, 'validation', [{ path: 'nickname', message: 'Too long' }]))).toEqual([
      'nickname: Too long',
    ]);
  });

  it('is the error’s own message when no field was rejected', () => {
    expect(errorMessages(new ApiError(409, 'Import in progress'))).toEqual(['Import in progress']);
    expect(errorMessages(new ApiError(400, 'Bad Request', []), 'rules')).toEqual(['Bad Request']);
  });

  it('says AIM cannot be reached for anything but an answer from it', () => {
    expect(errorMessages(new TypeError('Failed to fetch'))).toEqual(['Cannot reach AIM. Try again.']);
    expect(errorMessages(undefined)).toEqual(['Cannot reach AIM. Try again.']);
  });
});
