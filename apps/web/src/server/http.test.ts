import { afterEach, describe, expect, it, vi } from 'vitest';
import { z, ZodError } from 'zod';
import { HttpError } from '@aim/core/events';
import { WorkerDownError } from './errors.ts';
import { clientIp, handle, json, readJson } from './http.ts';

const noParams = { params: Promise.resolve({}) };

function post(body: string): Request {
  return new Request('http://localhost/api/x', {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json' },
  });
}

/** Runs a handler that throws `err` and returns the mapped response. */
function failWith(err: unknown): Promise<Response> {
  return handle(() => {
    throw err;
  })(new Request('http://localhost/api/x'), noParams);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('json', () => {
  it('serialises data as application/json with the given status and headers', async () => {
    const res = json({ ok: true }, { status: 201, headers: { 'x-extra': '1' } });
    expect(res.status).toBe(201);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('x-extra')).toBe('1');
    expect(await res.json()).toEqual({ ok: true });
  });

  it('defaults to 200', () => {
    expect(json([1, 2]).status).toBe(200);
  });
});

describe('handle', () => {
  it('returns the handler response and hands it the route params', async () => {
    const route = handle(async (_req, { params }) => json({ id: (await params).id }));
    const res = await route(new Request('http://localhost/api/jobs/7'), {
      params: Promise.resolve({ id: '7' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: '7' });
  });

  it('maps HttpError to its status and message', async () => {
    const res = await failWith(new HttpError(409, 'busy'));
    expect(res.status).toBe(409);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(await res.json()).toEqual({ error: 'busy' });
  });

  it('spreads a plain-object HttpError body into the response', async () => {
    const res = await failWith(new HttpError(409, 'busy', { job_id: 12 }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'busy', job_id: 12 });
  });

  it('ignores an HttpError body that is not a plain object', async () => {
    for (const body of ['text', ['a'], 3, null]) {
      const res = await failWith(new HttpError(422, 'bad', body));
      expect(await res.json(), JSON.stringify(body)).toEqual({ error: 'bad' });
    }
  });

  it('maps a ZodError to 400 with dotted issue paths', async () => {
    const err = new ZodError([
      {
        code: 'too_big',
        origin: 'number',
        maximum: 30,
        inclusive: true,
        path: ['general', 'poll_interval_s'],
        message: 'Too big: expected number to be <=30',
      },
    ]);
    const res = await failWith(err);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'validation',
      errors: [{ path: 'general.poll_interval_s', message: 'Too big: expected number to be <=30' }],
    });
  });

  it('maps WorkerDownError to 503', async () => {
    const res = await failWith(new WorkerDownError('connect ECONNREFUSED 127.0.0.1:8001'));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Import service restarting' });
  });

  it('logs anything else and answers 500 without leaking the message', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const boom = new Error('SQLITE_CORRUPT: secret detail');
    const res = await failWith(boom);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal error' });
    expect(logged).toHaveBeenCalledWith(boom);
  });
});

describe('readJson', () => {
  const Body = z.object({ name: z.string() });

  it('returns the parsed, validated body', async () => {
    await expect(readJson(post('{"name":"nas"}'), Body)).resolves.toEqual({ name: 'nas' });
  });

  it('rejects a body that is not JSON with HttpError 400', async () => {
    for (const raw of ['{not json', '']) {
      const err = await readJson(post(raw), Body).catch((e: unknown) => e);
      expect(err, raw).toBeInstanceOf(HttpError);
      expect(err).toMatchObject({ status: 400, message: 'Invalid JSON body' });
    }
  });

  it('throws the ZodError when the body fails the schema, which handle maps to 400', async () => {
    await expect(readJson(post('{"name":3}'), Body)).rejects.toBeInstanceOf(ZodError);
    const res = await handle(async (req) => json(await readJson(req, Body)))(
      post('{"name":3}'),
      noParams,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'validation', errors: [{ path: 'name' }] });
  });
});

describe('clientIp', () => {
  it('takes the rightmost X-Forwarded-For entry', () => {
    const req = new Request('http://localhost/', {
      headers: { 'x-forwarded-for': '1.2.3.4, 10.0.0.1 , 203.0.113.7 , ' },
    });
    expect(clientIp(req)).toBe('203.0.113.7');
  });

  it("falls back to 'local' without the header", () => {
    const empty = new Request('http://localhost/', { headers: { 'x-forwarded-for': '' } });
    expect(clientIp(new Request('http://localhost/'))).toBe('local');
    expect(clientIp(empty)).toBe('local');
  });
});
