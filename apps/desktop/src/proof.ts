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

/** `wrong`: something answered and it was not the proof. `none`: nothing answered in time. */
export type ProofErrorKind = 'wrong' | 'none';

/** Thrown by the shell's start when the program on the web's port could not prove it holds the secret. */
export class ProofError extends Error {
  readonly kind: ProofErrorKind;

  constructor(kind: ProofErrorKind) {
    super(kind === 'wrong' ? 'The program on the web port did not prove it is AIM' : 'The web did not give its proof in time');
    this.name = 'ProofError';
    this.kind = kind;
  }
}

/** The part of a response body's reader the proof uses. */
export interface ProofReader {
  read: () => Promise<{ done: boolean; value?: Uint8Array }>;
  cancel: () => Promise<void>;
}

export interface ProofResponse {
  status: number;
  body: { getReader: () => ProofReader } | null;
}

/** A web request with a signal that cuts it and no following of redirects: Node's `fetch`. */
export type ProofFetch = (url: string, init: { signal: AbortSignal; redirect: 'error' }) => Promise<ProofResponse>;

/** How much of the answer is read: a proof is a JSON object of about 90 characters, so more than this is not one. */
export const MAX_PROOF_BYTES = 1024;

/** What `askProof` found: nothing answered in time (`answered: false`), or something answered, with the proof string it gave or `null` for anything that is not one. */
export type ProofAnswer = { answered: false } | { answered: true; proof: string | null };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** At most `MAX_PROOF_BYTES` of the body as text; `undefined` when there is more (the rest is not read: the reader is cancelled) or no body. */
async function readBounded(response: ProofResponse): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (reader === undefined) return undefined;
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const chunk = await reader.read(); // NOSONAR S9382: each piece is read after the last, and the total decides when to stop
    if (chunk.done || chunk.value === undefined) break;
    total += chunk.value.byteLength;
    if (total > MAX_PROOF_BYTES) {
      await reader.cancel().catch(() => undefined); // NOSONAR S9382: the last step before leaving the loop
      return undefined;
    }
    parts.push(chunk.value);
  }
  return Buffer.concat(parts).toString('utf8');
}

/** The `proof` string of an answer's text, or `null` when it is not JSON, not an object or holds no string. */
function proofOf(text: string | undefined): string | null {
  if (text === undefined) return null;
  try {
    const body: unknown = JSON.parse(text);
    return isRecord(body) && typeof body.proof === 'string' ? body.proof : null;
  } catch {
    return null;
  }
}

/**
 * Asks the web on `port` for its proof of `nonce`: a plain GET with nothing but the nonce (no header, no secret), cut after
 * `PROOF_TIMEOUT_MS`, never following a redirect, reading at most `MAX_PROOF_BYTES`. Never throws. `answered: false` when nothing came
 * back in time (nobody listening, a refused connection, a redirect, a cut request); `answered: true` with the proof string, or with
 * `null` when what came back is not a proof (another status, not JSON, too long): that is not a web holding the secret.
 */
export async function askProof(
  fetchProof: ProofFetch,
  port: number,
  nonce: string,
  makeSignal: () => AbortSignal = () => AbortSignal.timeout(PROOF_TIMEOUT_MS),
): Promise<ProofAnswer> {
  const signal = makeSignal();
  let response: ProofResponse;
  try {
    response = await fetchProof(`http://127.0.0.1:${port}/api/desktop/proof?nonce=${nonce}`, { signal, redirect: 'error' });
  } catch {
    return { answered: false };
  }
  if (response.status !== 200) return { answered: true, proof: null };
  try {
    return { answered: true, proof: proofOf(await readBounded(response)) };
  } catch {
    // The body stopped coming: cut by the bound, it is no answer; any other failure of a body that did arrive is not a proof.
    return signal.aborted ? { answered: false } : { answered: true, proof: null };
  }
}
