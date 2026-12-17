// Which addresses the window may open in the system's browser, and how many it may open (design 6.4). Plain logic. The navigation guard of `window.ts` (a clicked link) and the
// right-click menu of `context-menu.ts` (its "Open in browser") use this one check and one budget, so a page that is not trusted cannot open links without end by either way.

/** The budget of links that open in the system's browser: at most this many in any window of this many milliseconds, so a page that is not trusted cannot open them without end. */
export const EXTERNAL_OPEN_LIMIT = 3;
export const EXTERNAL_OPEN_WINDOW_MS = 60_000;

/** The true origin of a URL, or `undefined` when it is not one. */
export function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/** `inside` the origin, `external` (an http or https address elsewhere, to open in the system's browser) or `refused`. */
export type LinkClass = { kind: 'inside' } | { kind: 'external'; href: string } | { kind: 'refused' };

export function classifyLink(url: string, origin: string): LinkClass {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { kind: 'refused' };
  }
  if (parsed.origin === origin) return { kind: 'inside' };
  const web = parsed.protocol === 'http:' || parsed.protocol === 'https:';
  if (web && parsed.username === '' && parsed.password === '') return { kind: 'external', href: parsed.href };
  return { kind: 'refused' };
}

/** An opener that passes at most `EXTERNAL_OPEN_LIMIT` addresses to `openExternal` in any `EXTERNAL_OPEN_WINDOW_MS` of `now`'s clock and drops the rest. */
export function createOpenBudget(openExternal: (url: string) => void, now: () => number = Date.now): (href: string) => void {
  let opened: number[] = [];
  return (href) => {
    const time = now();
    opened = opened.filter((at) => time - at < EXTERNAL_OPEN_WINDOW_MS);
    if (opened.length >= EXTERNAL_OPEN_LIMIT) return;
    opened.push(time);
    openExternal(href);
  };
}
