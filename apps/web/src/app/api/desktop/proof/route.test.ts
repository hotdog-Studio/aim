import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET, runtime } from './route.ts';

const noParams = { params: Promise.resolve({}) };
const proof = (query: string) => GET(new Request(`http://127.0.0.1:8000/api/desktop/proof${query}`), noParams);
const NONCE = '0123456789abcdef'.repeat(4);
const VECTOR = 'c10d05d7d00058ae47120d88176e5ce8e0ada8b43b7f4733a035261bdb80125c';

afterEach(() => vi.unstubAllEnvs());

describe('GET /api/desktop/proof', () => {
  it('runs on the nodejs runtime', () => {
    expect(runtime).toBe('nodejs');
  });

  it('answers the proof of the nonce, with no session and no header', async () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', 'ab'.repeat(32));
    const res = await proof(`?nonce=${NONCE}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ proof: VECTOR });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('is 404 when the web holds no secret (a browser or a console run), and computes nothing', async () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', '');
    const res = await proof(`?nonce=${NONCE}`);
    expect(res.status).toBe(404);
    expect(JSON.stringify(await res.json())).not.toContain('proof');
  });

  it('is 404 for a request that carries the mark of the door (design 6.7: it came from another device), and computes nothing', async () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', 'ab'.repeat(32));
    for (const value of ['1', '0', '']) {
      const res = await GET(new Request(`http://127.0.0.1:8000/api/desktop/proof?nonce=${NONCE}`, { headers: { 'x-aim-door': value } }), noParams);
      expect(res.status, JSON.stringify(value)).toBe(404);
      expect(JSON.stringify(await res.json())).not.toContain('proof');
    }
  });

  it('is 400 for a nonce that is missing, short, long or not hex', async () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', 'ab'.repeat(32));
    for (const query of ['', '?nonce=', '?nonce=abc', `?nonce=${'a'.repeat(129)}`, `?nonce=${'z'.repeat(40)}`]) {
      expect((await proof(query)).status, query).toBe(400);
    }
  });

  it('never returns the secret', async () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', 'ab'.repeat(32));
    const text = await (await proof(`?nonce=${NONCE}`)).text();
    expect(text).not.toContain('ab'.repeat(32));
  });
});
