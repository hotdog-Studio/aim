import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { PROOF_PREFIX, PROOF_TIMEOUT_MS, ProofError, askProof, expectedProof, newNonce, proofMatches } from './proof.ts';
import type { ProofFetch } from './proof.ts';

const SECRET = 'ab'.repeat(32);
const NONCE = '0123456789abcdef'.repeat(4);
// The same vector is in the web's test (apps/web/src/server/desktop.test.ts): the two sides agree on it.
const VECTOR = 'c10d05d7d00058ae47120d88176e5ce8e0ada8b43b7f4733a035261bdb80125c';

describe('the proof (design 6.4: the web proves it holds the secret before the shell sends it anywhere)', () => {
  it('is the HMAC-SHA256 of the prefix and the nonce under the secret, as the web computes it', () => {
    expect(PROOF_PREFIX).toBe('aim-desktop-proof-v1:');
    expect(expectedProof(SECRET, NONCE)).toBe(VECTOR);
    expect(expectedProof(SECRET, NONCE)).toBe(createHmac('sha256', SECRET).update(`aim-desktop-proof-v1:${NONCE}`).digest('hex'));
  });

  it('makes a nonce of 32 random bytes in hex, a new one each time', () => {
    expect(newNonce()).toMatch(/^[0-9a-f]{64}$/);
    expect(newNonce()).not.toBe(newNonce());
    expect(newNonce(() => new Uint8Array(32).fill(255))).toBe('ff'.repeat(32));
  });

  it('accepts the right answer and nothing else', () => {
    expect(proofMatches(SECRET, NONCE, VECTOR)).toBe(true);
    const bare = createHmac('sha256', SECRET).update(NONCE).digest('hex');
    for (const answer of [undefined, null, '', 'nope', VECTOR.slice(0, -1), `${VECTOR}0`, VECTOR.toUpperCase(), bare, SECRET, 42, { proof: VECTOR }, [VECTOR]]) {
      expect(proofMatches(SECRET, NONCE, answer), String(answer)).toBe(false);
    }
    expect(proofMatches('cd'.repeat(32), NONCE, VECTOR)).toBe(false);
    expect(proofMatches(SECRET, 'f'.repeat(64), VECTOR)).toBe(false);
  });
});

describe('askProof', () => {
  const answering = (body: unknown, status = 200): ProofFetch =>
    vi.fn(async () => ({ status, json: async () => body }));

  it('asks the route with the nonce, sends nothing else (no header, no secret) and bounds the request', async () => {
    const fetchProof = vi.fn<ProofFetch>(async () => ({ status: 200, json: async () => ({ proof: VECTOR }) }));
    const signal = AbortSignal.timeout(PROOF_TIMEOUT_MS);
    const makeSignal = vi.fn(() => signal);
    await expect(askProof(fetchProof, 8002, NONCE, makeSignal)).resolves.toBe(VECTOR);
    expect(fetchProof).toHaveBeenCalledWith(`http://127.0.0.1:8002/api/desktop/proof?nonce=${NONCE}`, { signal });
    expect(makeSignal).toHaveBeenCalledTimes(1);
    expect(PROOF_TIMEOUT_MS).toBe(5000);
  });

  it('answers null for anything but a 200 with a proof string, and never throws', async () => {
    await expect(askProof(answering({ proof: VECTOR }, 404), 8000, NONCE)).resolves.toBeNull();
    await expect(askProof(answering({ proof: VECTOR }, 503), 8000, NONCE)).resolves.toBeNull();
    for (const body of [null, 'x', 5, [], {}, { proof: 5 }, { proof: null }]) {
      await expect(askProof(answering(body), 8000, NONCE), JSON.stringify(body)).resolves.toBeNull();
    }
    await expect(askProof(vi.fn(async () => Promise.reject(new Error('ECONNREFUSED'))), 8000, NONCE)).resolves.toBeNull();
    await expect(askProof(vi.fn(async () => ({ status: 200, json: async () => Promise.reject(new Error('not json')) })), 8000, NONCE)).resolves.toBeNull();
  });
});

describe('ProofError', () => {
  it('is an error the shell can tell from the others', () => {
    const error = new ProofError();
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('ProofError');
  });
});
