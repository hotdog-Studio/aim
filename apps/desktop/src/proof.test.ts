import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { MAX_PROOF_BYTES, PROOF_PREFIX, PROOF_TIMEOUT_MS, ProofError, askProof, expectedProof, newNonce, proofMatches } from './proof.ts';
import type { ProofFetch, ProofResponse } from './proof.ts';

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

/** A response of `status` whose body arrives as `chunks`; `cancelled` says whether the reader was told to stop. */
function reply(chunks: string[], status = 200) {
  const state = { cancelled: false, read: 0 };
  const encoded = chunks.map((chunk) => new TextEncoder().encode(chunk));
  const response: ProofResponse = {
    status,
    body: {
      getReader: () => ({
        read: async () => {
          const value = encoded[state.read];
          state.read += 1;
          return value === undefined ? { done: true, value: undefined } : { done: false, value };
        },
        cancel: async () => {
          state.cancelled = true;
        },
      }),
    },
  };
  return { response, state };
}

const proofBody = (proof: unknown): string[] => [JSON.stringify({ proof })];
const fetching = (response: ProofResponse): ProofFetch => vi.fn(async () => response);
const NO_ANSWER = { answered: false };

describe('askProof', () => {
  it('asks the route with the nonce, sends nothing else (no header, no secret), bounds the request and refuses a redirect', async () => {
    const fetchProof = vi.fn<ProofFetch>(async () => reply(proofBody(VECTOR)).response);
    const signal = AbortSignal.timeout(PROOF_TIMEOUT_MS);
    const makeSignal = vi.fn(() => signal);
    await expect(askProof(fetchProof, 8002, NONCE, makeSignal)).resolves.toEqual({ answered: true, proof: VECTOR });
    expect(fetchProof).toHaveBeenCalledWith(`http://127.0.0.1:8002/api/desktop/proof?nonce=${NONCE}`, { signal, redirect: 'error' });
    expect(makeSignal).toHaveBeenCalledTimes(1);
    expect(PROOF_TIMEOUT_MS).toBe(5000);
  });

  it('is an answer with no proof for anything that came back but a 200 with a proof string: that is not a web holding the secret', async () => {
    const none = { answered: true, proof: null };
    await expect(askProof(fetching(reply(proofBody(VECTOR), 404).response), 8000, NONCE)).resolves.toEqual(none);
    await expect(askProof(fetching(reply(proofBody(VECTOR), 503).response), 8000, NONCE)).resolves.toEqual(none);
    for (const body of [null, 'x', 5, [], {}, { proof: 5 }, { proof: null }]) {
      await expect(askProof(fetching(reply([JSON.stringify(body)]).response), 8000, NONCE), JSON.stringify(body)).resolves.toEqual(none);
    }
    await expect(askProof(fetching(reply(['not json at all']).response), 8000, NONCE)).resolves.toEqual(none);
    await expect(askProof(fetching({ status: 200, body: null }), 8000, NONCE)).resolves.toEqual(none);
  });

  it('is no answer when nothing came back: nobody listening, a refused connection, a redirect, and never throws', async () => {
    await expect(askProof(vi.fn(async () => Promise.reject(new Error('ECONNREFUSED'))), 8000, NONCE)).resolves.toEqual(NO_ANSWER);
    await expect(askProof(vi.fn(async () => Promise.reject(new TypeError('redirect mode is set to error'))), 8000, NONCE)).resolves.toEqual(NO_ANSWER);
  });

  it('cuts a request that hangs when its signal aborts, before or while the body is read', async () => {
    const controller = new AbortController();
    const hangingFetch: ProofFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const waiting = askProof(hangingFetch, 8000, NONCE, () => controller.signal);
    controller.abort();
    await expect(waiting).resolves.toEqual(NO_ANSWER);

    const second = new AbortController();
    const stalledBody: ProofFetch = async (_url, init) => ({
      status: 200,
      body: {
        getReader: () => ({
          read: () =>
            new Promise((_resolve, reject) => {
              init.signal.addEventListener('abort', () => reject(new Error('aborted')));
            }),
          cancel: async () => undefined,
        }),
      },
    });
    const reading = askProof(stalledBody, 8000, NONCE, () => second.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    second.abort();
    await expect(reading).resolves.toEqual(NO_ANSWER);
  });

  it('reads at most about a kilobyte of the answer and stops reading what is bigger: that is no proof', async () => {
    expect(MAX_PROOF_BYTES).toBe(1024);
    const big = reply(['{"proof":"', 'a'.repeat(900), 'b'.repeat(900), 'c'.repeat(900), '"}']);
    await expect(askProof(fetching(big.response), 8000, NONCE)).resolves.toEqual({ answered: true, proof: null });
    expect(big.state.cancelled).toBe(true);
    expect(big.state.read).toBeLessThanOrEqual(3);
    const fine = reply(proofBody(VECTOR));
    await expect(askProof(fetching(fine.response), 8000, NONCE)).resolves.toEqual({ answered: true, proof: VECTOR });
  });

  it('reads a proof that arrives in pieces', async () => {
    const text = JSON.stringify({ proof: VECTOR });
    await expect(askProof(fetching(reply([text.slice(0, 10), text.slice(10, 40), text.slice(40)]).response), 8000, NONCE)).resolves.toEqual({ answered: true, proof: VECTOR });
  });
});

describe('ProofError', () => {
  it('is an error the shell can tell from the others, with its kind: a wrong answer, or none', () => {
    const wrong = new ProofError('wrong');
    expect(wrong).toBeInstanceOf(Error);
    expect(wrong.name).toBe('ProofError');
    expect(wrong.kind).toBe('wrong');
    expect(new ProofError('none').kind).toBe('none');
  });
});
