import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// The web's side of the app window's sign-in (design 6.4, D104). The desktop shell makes a random secret at each
// start, hands it to this process as AIM_DESKTOP_SECRET and attaches it as `x-aim-desktop` to every request its own
// window sends. A request that carries it is signed in with no user; nothing else about it is special.

export const DESKTOP_HEADER = 'x-aim-desktop';

/**
 * The mark the door sets on everything it forwards (design 6.7, D108): the small process through which other devices on the network reach this web, which itself stays on
 * 127.0.0.1. A request that carries it came from the network and is never the app's window (`isDesktopRequest`, the proof route, the first-run setup). The door also removes
 * `x-aim-desktop` from every request it carries, so this is a second lock beside that one. Anyone can send the mark to this web directly; it only ever takes rights away.
 * scripts/lan-door.mjs has the same name (a script test pins the two).
 */
export const DOOR_HEADER = 'x-aim-door';

/** What a browser is told, and what `POST /api/auth/setup` answers it with (403), while the secret is configured. */
export const SETUP_CLOSED_MESSAGE = 'Set a password in the AIM app: Settings, Account';

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

/**
 * Whether `headers` carry the shell's secret: `AIM_DESKTOP_SECRET` is set and not empty and `x-aim-desktop` equals
 * it, and the request does not carry `x-aim-door` (any value, an empty one too: it came through the door). Both sides are hashed before the constant-time compare, so the time does not depend on what the header holds,
 * its length included. A header sent twice reads as one joined value and never equals the secret; an empty and a
 * wrong one do not either. It reads nothing but the header and the variable: not AIM_DESKTOP, not the address the
 * request came from.
 */
export function isDesktopRequest(headers: Pick<Headers, 'get'>, env: Readonly<Record<string, string | undefined>>): boolean {
  const secret = env.AIM_DESKTOP_SECRET;
  if (!secret || headers.get(DOOR_HEADER) !== null) return false;
  return timingSafeEqual(digest(headers.get(DESKTOP_HEADER) ?? ''), digest(secret));
}

/** `isDesktopRequest` against this process's environment. */
export const desktopRequest = (headers: Pick<Headers, 'get'>): boolean => isDesktopRequest(headers, process.env);

const CSRF_KEY = Symbol.for('aim.web.desktop-csrf');

/**
 * The window's CSRF token: random, made once per web process (so it changes at every start, like the secret) and
 * kept on `globalThis`, because Next may load this module once per bundle and every copy must hand out the same
 * token. It is not the `off` of a login-off run, which a cross-site form can send.
 */
export function desktopCsrf(): string {
  const slot = globalThis as { [CSRF_KEY]?: string };
  slot[CSRF_KEY] ??= randomBytes(32).toString('base64url');
  return slot[CSRF_KEY];
}

/** Put before the nonce under the HMAC, so this answer can never stand in for another use of the secret. The shell has the same constant (apps/desktop/src/proof.ts). */
export const PROOF_PREFIX = 'aim-desktop-proof-v1:';

const NONCE_MIN = 32;
const NONCE_MAX = 128;

/**
 * The proof that this web holds the shell's secret (design 6.4): the HMAC-SHA256, in hex, of `PROOF_PREFIX` and `nonce` under
 * `AIM_DESKTOP_SECRET`. The shell asks before it sends the secret anywhere or loads the page, so a program that took the port
 * after the free check cannot receive either. `null`, with nothing computed, when the variable is unset or empty or the nonce is
 * not 32 to 128 hexadecimal characters. It never returns the secret and reads nothing of the request.
 */
export function desktopProof(nonce: string, env: Readonly<Record<string, string | undefined>>): string | null {
  const secret = env.AIM_DESKTOP_SECRET;
  if (!secret) return null;
  if (nonce.length < NONCE_MIN || nonce.length > NONCE_MAX || !/^[0-9a-f]+$/i.test(nonce)) return null;
  return createHmac('sha256', secret).update(`${PROOF_PREFIX}${nonce}`).digest('hex');
}
