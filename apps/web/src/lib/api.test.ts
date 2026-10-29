import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, errorMessages, sessionExpired } from './api.ts';

const fetchMock = vi.fn();

function reply(status: number, body?: unknown, statusText = ''): Response {
  const text = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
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
