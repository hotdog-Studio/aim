import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api } from './api.ts';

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
