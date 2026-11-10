import { publicUrl } from './env.ts';

// With the login off (AIM_AUTH=off, or an empty AIM_USERNAME) every request is the anonymous session
// and its CSRF token is the public constant `off`, so what keeps a web page the owner visits from
// driving AIM is the request itself (D9, D45, C5-07): a mutation's Origin must be the app's own, and
// with AIM_PUBLIC_URL set the Host must be its host too (a DNS-rebinding page arrives with the
// attacker's host name).

/** AIM_PUBLIC_URL as a URL; undefined when unset or not a URL (then it counts as unset). */
function publicOrigin(): URL | undefined {
  const raw = publicUrl();
  if (raw === undefined) return undefined;
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

/**
 * Whether a request's `Host` may reach the app with the login off. With AIM_PUBLIC_URL set only its
 * host (with its port when it has one); unset, any host (D45: a LAN address or a name behind a
 * proxy is the owner's own, and the mutation rule below carries the cross-site defence).
 */
export function hostAllowed(host: string): boolean {
  const expected = publicOrigin();
  return expected === undefined || host.toLowerCase() === expected.host;
}

/**
 * Whether a mutating request's `Origin` is the accepted origin: with AIM_PUBLIC_URL set, its own
 * origin; unset, an http(s) origin whose host:port equals the request's `Host` (same-origin). A
 * missing or `null` Origin is refused.
 */
export function originAllowed(origin: string | null, host: string): boolean {
  if (!origin) return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const expected = publicOrigin();
  if (expected !== undefined) return url.origin === expected.origin;
  return url.host === host.toLowerCase();
}
