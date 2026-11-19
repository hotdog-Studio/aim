// The web's proof that it holds the window's secret (design 6.4). The shell asks for it after the server answers its health route and
// BEFORE the secret is attached to any request or the app's page is loaded: the port may have been taken by another program after the
// free-port check, and that program must get neither the secret nor a place in the trusted window. Plain logic: the web request comes in
// as a parameter, and nothing here loads Electron.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** Put before the nonce under the HMAC so the answer can never stand in for another use of the secret. The web has the same constant (`apps/web/src/server/desktop.ts`). */
export const PROOF_PREFIX = 'aim-desktop-proof-v1:';

/** How long the shell waits for the proof: the web answers at once, so a listener that does not is not the web. */
export const PROOF_TIMEOUT_MS = 5000;

/** The nonce's size in bytes: 64 hex digits, inside the 32 to 128 the web accepts. */
const NONCE_BYTES = 32;

/** A new nonce. `random` is the source of the bytes, replaceable for a test. */
export function newNonce(random: (size: number) => Uint8Array = randomBytes): string {
  return Buffer.from(random(NONCE_BYTES)).toString('hex');
}

/** The proof a web that holds `secret` answers for `nonce`. */
export function expectedProof(secret: string, nonce: string): string {
  return createHmac('sha256', secret).update(`${PROOF_PREFIX}${nonce}`).digest('hex');
}

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

/** Whether `answer` is the proof for `nonce`. Both sides are hashed before the constant-time compare, so the time does not depend on what was answered. */
export function proofMatches(secret: string, nonce: string, answer: unknown): boolean {
  if (typeof answer !== 'string') return false;
  return timingSafeEqual(digest(answer), digest(expectedProof(secret, nonce)));
}

/** Thrown by the shell's start when the program on the web's port could not prove it holds the secret. */
export class ProofError extends Error {
  constructor() {
    super('The program on the web port did not prove it is AIM');
    this.name = 'ProofError';
  }
}

export interface ProofResponse {
  status: number;
  json: () => Promise<unknown>;
}

/** A web request with a signal that cuts it: Node's `fetch`. */
export type ProofFetch = (url: string, init: { signal: AbortSignal }) => Promise<ProofResponse>;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Asks the web on `port` for its proof of `nonce`: a plain GET with nothing but the nonce (no header, no secret), cut after
 * `PROOF_TIMEOUT_MS`. The answer's `proof` string, or `null` for anything else (no answer, not 200, not JSON, no string); never throws.
 */
export async function askProof(
  fetchProof: ProofFetch,
  port: number,
  nonce: string,
  makeSignal: () => AbortSignal = () => AbortSignal.timeout(PROOF_TIMEOUT_MS),
): Promise<string | null> {
  try {
    const response = await fetchProof(`http://127.0.0.1:${port}/api/desktop/proof?nonce=${nonce}`, { signal: makeSignal() });
    if (response.status !== 200) return null;
    const body = await response.json();
    return isRecord(body) && typeof body.proof === 'string' ? body.proof : null;
  } catch {
    // Not listening, cut, not JSON: not a proof.
    return null;
  }
}
