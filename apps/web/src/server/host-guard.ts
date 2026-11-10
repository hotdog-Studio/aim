import { publicUrl } from './env.ts';

// With the login off (AIM_AUTH=off, or an empty AIM_USERNAME) every request is the anonymous session
// and its CSRF token is the public constant `off`, so the only thing that keeps a web page the owner
// visits from driving AIM is the request's own Host and Origin (D9, C5-07): a DNS-rebinding page
// arrives with the attacker's host name, a cross-site form with a foreign Origin.

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/** AIM_PUBLIC_URL as a URL; undefined when unset or not a URL (then the localhost rule applies). */
function publicOrigin(): URL | undefined {
  const raw = publicUrl();
  if (raw === undefined) return undefined;
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

/** The host name of a `Host` header or URL host, lower-cased and without its port; `[::1]` keeps its brackets. */
function hostnameOf(host: string): string {
  const lower = host.toLowerCase();
  const end = lower.startsWith('[') ? lower.indexOf(']') + 1 : lower.indexOf(':');
  return end > 0 ? lower.slice(0, end) : lower;
}

/**
 * Whether a request's `Host` may reach the app with the login off: AIM_PUBLIC_URL's host (with its
 * port when it has one), or, with that unset, `localhost`, `127.0.0.1` or `[::1]` on any port.
 */
export function hostAllowed(host: string): boolean {
  const expected = publicOrigin();
  if (expected !== undefined) return host.toLowerCase() === expected.host;
  return LOCAL_HOSTNAMES.has(hostnameOf(host));
}

/**
 * Whether a mutating request's `Origin` is the accepted origin: AIM_PUBLIC_URL's own origin, or,
 * with that unset, a localhost origin on any port. A missing or `null` Origin is refused.
 */
export function originAllowed(origin: string | null): boolean {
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
  return LOCAL_HOSTNAMES.has(hostnameOf(url.host));
}
