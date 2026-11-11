import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import { UploadTransport, chunkTimeoutMs, messageOf } from './transport.ts';

const answering = (res: Response): UploadTransport => new UploadTransport(() => Promise.resolve(res));

describe('UploadTransport refusals', () => {
  it('keeps the server error text and its details', async () => {
    const res = new Response(JSON.stringify({ error: 'Chunk out of order', offset: 5 }), { status: 416, statusText: 'Range' });
    const err = await answering(res).finish(1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 416, message: 'Chunk out of order', details: { offset: 5 } });
  });

  it('falls back to the status text for a non-JSON error body', async () => {
    const err = await answering(new Response('<html></html>', { status: 502, statusText: 'Bad Gateway' })).cancel(1).catch((e: unknown) => e);
    expect(messageOf(err)).toBe('Bad Gateway');
  });

  it('says "AIM answered <status>" when there is no status text, as over HTTP/2 (C5-06)', async () => {
    const err = await answering(new Response('<html></html>', { status: 504 })).cancel(1).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 504, message: 'AIM answered 504' });
    expect(messageOf(err)).toBe('AIM answered 504');
  });
});

describe('UploadTransport chunk timeout (SW-B-12)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const chunk = { bytes: new Blob(['abcdef']), range: 'bytes 0-5/6' };
  /** A fetch whose answer never comes until the request is aborted, as a connection that went quiet. */
  const silent = (seen: { signal?: AbortSignal | null } = {}): typeof fetch => (_input, init) => {
    seen.signal = init?.signal;
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    });
  };

  it('allows 30 s plus the bytes at 32 KiB/s: 8 MiB get 286 s', () => {
    expect(chunkTimeoutMs(0)).toBe(30_000);
    expect(chunkTimeoutMs(8 * 1024 * 1024)).toBe(286_000);
  });

  it('gives the chunk that completes a file the time to hash the whole file as well, at 16 MiB/s (R906)', () => {
    // A 100 KiB last chunk of a 1 GiB file: 30 s, 3.125 s for its bytes, 64 s for the hash.
    expect(chunkTimeoutMs(100 * 1024, 1024 * 1024 * 1024)).toBe(97_125);
    expect(chunkTimeoutMs(100 * 1024)).toBe(33_125);
  });

  it('abandons a chunk that gets no answer in time, with an error that is no ApiError', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const transport = new UploadTransport(silent());
    const outcome = transport.chunk(1, 0, chunk, new AbortController().signal).catch((e: unknown) => e);

    await vi.advanceTimersByTimeAsync(chunkTimeoutMs(6) - 1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);

    const err = await outcome;
    expect(err).toBeInstanceOf(DOMException);
    expect(err).toMatchObject({ name: 'TimeoutError' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits the hashing time out as well for the chunk that completes a file (R906)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const transport = new UploadTransport(silent());
    // 160 MiB is ten seconds of hashing.
    const last = { ...chunk, whole: 160 * 1024 * 1024 };
    const outcome = transport.chunk(1, 0, last, new AbortController().signal).catch((e: unknown) => e);

    await vi.advanceTimersByTimeAsync(chunkTimeoutMs(6) + 9_999);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(2);

    expect(await outcome).toMatchObject({ name: 'TimeoutError' });
  });

  it('still stops at once when the caller aborts, and clears its timer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const caller = new AbortController();
    const transport = new UploadTransport(silent());
    const outcome = transport.chunk(1, 0, chunk, caller.signal).catch((e: unknown) => e);

    caller.abort(new DOMException('The operation was aborted.', 'AbortError'));

    expect(await outcome).toMatchObject({ name: 'AbortError' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears its timer when the chunk is answered', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const answer = new Response(JSON.stringify({ offset: 6, done: true }), { status: 200 });
    const transport = new UploadTransport(() => Promise.resolve(answer));

    expect(await transport.chunk(1, 0, chunk, new AbortController().signal)).toEqual({ offset: 6, done: true });
    expect(vi.getTimerCount()).toBe(0);
  });
});
