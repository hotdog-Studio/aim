import { describe, expect, it } from 'vitest';
import { ApiError } from '../api.ts';
import { UploadTransport, messageOf } from './transport.ts';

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
