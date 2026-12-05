import { afterEach, describe, expect, it, vi } from 'vitest';
import { z, ZodError } from 'zod';
import { HttpError } from '@aim/core/events';
import { DatabaseNotReadyError, WorkerDownError } from './errors.ts';
import { MAX_BODY_BYTES, clientIp, handle, json, readJson } from './http.ts';

const noParams = { params: Promise.resolve({}) };

function post(body: string): Request {
  return new Request('http://localhost/api/x', {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json' },
  });
}

/** A POST whose body never ends, in 64 KB chunks; `pulled` counts the chunks read from it. */
function endless(): { req: Request; pulled: () => number } {
  let pulled = 0;
  const chunk = new TextEncoder().encode('"' + 'a'.repeat(64 * 1024 - 1));
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled++;
      controller.enqueue(chunk);
    },
  });
  const req = new Request('http://localhost/api/x', {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json' },
    duplex: 'half',
  } as RequestInit);
  return { req, pulled: () => pulled };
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

  it('maps DatabaseNotReadyError to 503 and logs nothing', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await failWith(new DatabaseNotReadyError('C:\AIM\config'));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'AIM is starting' });
    expect(logged).not.toHaveBeenCalled();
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

  // C5-02: a cross-site page can send text/plain, form and multipart bodies without a preflight.
  describe('content type', () => {
    const withType = (type: string | undefined, body = '{"name":"nas"}') =>
      new Request('http://localhost/api/x', { method: 'POST', body, headers: type ? { 'content-type': type } : {} });

    it('answers 415 for a body with bytes unless the type is application/json, and stops reading it', async () => {
      for (const type of ['text/plain', 'text/plain;charset=UTF-8', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/jsonx', 'application/json-seq']) {
        const err = await readJson(withType(type), Body).catch((e: unknown) => e);
        expect(err, type).toBeInstanceOf(HttpError);
        expect(err, type).toMatchObject({ status: 415, message: 'Content-Type must be application/json' });
      }
    });

    it('answers 415 for a body with bytes and no Content-Type at all, without reading an endless one', async () => {
      // A string body gets text/plain from fetch; a stream body has none.
      const req = withType(undefined);
      expect(req.headers.get('content-type')).toBe('text/plain;charset=UTF-8');
      await expect(readJson(req, Body)).rejects.toMatchObject({ status: 415 });
      const { req: streamed, pulled } = endless();
      streamed.headers.delete('content-type');
      await expect(readJson(streamed, Body)).rejects.toMatchObject({ status: 415 });
      expect(pulled()).toBeLessThanOrEqual(2);
    });

    it('accepts parameters and any letter case', async () => {
      for (const type of ['application/json; charset=utf-8', 'Application/JSON', ' application/json ;charset=UTF-8']) {
        await expect(readJson(withType(type), Body), type).resolves.toEqual({ name: 'nas' });
      }
    });

    it('maps to a 415 JSON answer through handle', async () => {
      const res = await handle(async (r) => json(await readJson(r, Body)))(withType('text/plain'), noParams);
      expect(res.status).toBe(415);
      expect(await res.json()).toEqual({ error: 'Content-Type must be application/json' });
    });

    // R759: an empty body has no type to check, whatever the Content-Type says (or does not).
    describe('an empty body', () => {
      const Optional = z.object({ exporters: z.array(z.string()).optional() });
      const emptyStream = (type?: string) =>
        new Request('http://localhost/api/x', {
          method: 'POST',
          body: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
          headers: type ? { 'content-type': type } : {},
          duplex: 'half',
        } as RequestInit);
      const bodiless = (type?: string) =>
        new Request('http://localhost/api/x', { method: 'POST', headers: type ? { 'content-type': type } : {} });
      const emptyString = (type?: string) => withType(type, '');

      it('is {} for an optional route with no Content-Type, or any other', async () => {
        for (const req of [bodiless(), bodiless('text/plain'), emptyStream(), emptyStream('text/plain'), emptyString(), emptyString('application/x-www-form-urlencoded'), emptyString('application/json')]) {
          await expect(readJson(req, Optional, { optional: true })).resolves.toEqual({});
        }
      });

      it('is the 400 for a required body, never a 415, with no Content-Type or any other', async () => {
        for (const req of [bodiless(), bodiless('text/plain'), emptyStream(), emptyStream('text/plain'), emptyString('text/plain')]) {
          await expect(readJson(req, Body)).rejects.toMatchObject({ status: 400, message: 'Invalid JSON body' });
        }
      });

      it('still 415s the moment a byte arrives on a non-JSON stream', async () => {
        await expect(readJson(withType('text/plain', '{}'), Optional, { optional: true })).rejects.toMatchObject({ status: 415 });
      });
    });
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

  describe('with optional', () => {
    const Optional = z.object({ exporters: z.array(z.string()).optional() });

    it('parses an empty or absent body as {} through the schema', async () => {
      await expect(readJson(post(''), Optional, { optional: true })).resolves.toEqual({});
      const bodiless = new Request('http://localhost/api/x', { method: 'POST' });
      await expect(readJson(bodiless, Optional, { optional: true })).resolves.toEqual({});
      await expect(readJson(post(''), Body, { optional: true })).rejects.toBeInstanceOf(ZodError);
    });

    it('still parses a body that is there, and still rejects one that is not JSON', async () => {
      await expect(readJson(post('{"exporters":["nas"]}'), Optional, { optional: true })).resolves.toEqual({
        exporters: ['nas'],
      });
      await expect(readJson(post('nope'), Optional, { optional: true })).rejects.toMatchObject({
        status: 400,
        message: 'Invalid JSON body',
      });
    });
  });

  describe('size cap', () => {
    it('reads a body of exactly MAX_BODY_BYTES', async () => {
      const text = JSON.stringify('a'.repeat(MAX_BODY_BYTES - 2));
      expect(text).toHaveLength(MAX_BODY_BYTES);
      await expect(readJson(post(text), z.string())).resolves.toHaveLength(MAX_BODY_BYTES - 2);
    });

    it('answers 413 for a streamed body past the cap and stops reading it', async () => {
      const { req, pulled } = endless();
      const err = await readJson(req, Body).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HttpError);
      expect(err).toMatchObject({ status: 413, message: 'Body too large' });
      // 16 chunks fill the cap and the 17th passes it; the stream may have queued one more.
      expect(pulled()).toBeLessThanOrEqual(18);
    });

    it('answers 413 for a declared Content-Length past the cap before reading the body', async () => {
      // The body itself is small and valid: only the declared length can refuse it.
      const req = new Request('http://localhost/api/x', {
        method: 'POST',
        body: '{"name":"nas"}',
        headers: { 'content-type': 'application/json', 'content-length': String(MAX_BODY_BYTES + 1) },
      });
      const res = await handle(async (r) => json(await readJson(r, Body)))(req, noParams);
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: 'Body too large' });
      expect(req.bodyUsed).toBe(false);
    });

    it('answers 413 through handle for a plain oversized body', async () => {
      const res = await handle(async (r) => json(await readJson(r, Body)))(post('x'.repeat(MAX_BODY_BYTES + 1)), noParams);
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: 'Body too large' });
    });
  });

  // The upload manifest routes read up to 4 MiB (MAX_MANIFEST_BYTES), above the 1 MiB default.
  describe('with maxBytes', () => {
    const MiB = 1024 * 1024;

    it('reads a body past the default cap and up to maxBytes', async () => {
      const text = JSON.stringify('a'.repeat(2 * MiB - 2));
      expect(text).toHaveLength(2 * MiB);
      await expect(readJson(post(text), z.string(), { maxBytes: 4 * MiB })).resolves.toHaveLength(2 * MiB - 2);
    });

    it('answers 413 for a declared Content-Length past maxBytes before reading the body', async () => {
      const req = new Request('http://localhost/api/x', {
        method: 'POST',
        body: '{"name":"nas"}',
        headers: { 'content-type': 'application/json', 'content-length': String(5 * MiB) },
      });
      const err = await readJson(req, Body, { maxBytes: 4 * MiB }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HttpError);
      expect(err).toMatchObject({ status: 413, message: 'Body too large' });
      expect(req.bodyUsed).toBe(false);
    });

    it('answers 413 for a streamed body past maxBytes and stops reading it', async () => {
      const { req, pulled } = endless();
      const err = await readJson(req, Body, { maxBytes: 4 * MiB }).catch((e: unknown) => e);
      expect(err).toMatchObject({ status: 413, message: 'Body too large' });
      // 64 chunks fill 4 MiB and the 65th passes it; the stream may have queued one more.
      expect(pulled()).toBeGreaterThan(17);
      expect(pulled()).toBeLessThanOrEqual(66);
    });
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
