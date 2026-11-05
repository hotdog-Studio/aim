// What a browser can say about itself: a browser cannot read the device's name (spec: Upload source, Cards).

/** The systems, most specific first: an iPhone also says "Mac OS X", an Android phone "Linux". */
const SYSTEMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Android/, 'Android'],
  [/Windows/, 'Windows'],
  [/CrOS/, 'ChromeOS'],
  [/Macintosh|Mac OS X/, 'macOS'],
  [/Linux/, 'Linux'],
];

/** The browsers, most specific first: Edge and Opera also say "Chrome", and every Chromium says "Safari". */
const BROWSERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/Edg(?:e|A|iOS)?\//, 'Edge'],
  [/OPR\//, 'Opera'],
  [/SamsungBrowser\//, 'Samsung Internet'],
  [/Firefox\/|FxiOS\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Safari\//, 'Safari'],
];

const first = (userAgent: string, table: ReadonlyArray<readonly [RegExp, string]>): string | undefined =>
  table.find(([pattern]) => pattern.test(userAgent))?.[1];

/**
 * "iPhone · Safari", "iPad · Safari", "Android · Chrome", "Windows · Chrome", "Windows · Edge",
 * "Windows · Firefox", "macOS · Safari", "macOS · Chrome", "Linux · Firefox", … : the system and the
 * browser the user agent names, either alone when only one is known; "Browser" when nothing matches.
 */
export function deviceLabel(userAgent: string): string {
  const parts = [first(userAgent, SYSTEMS), first(userAgent, BROWSERS)].filter((p) => p !== undefined);
  return parts.length > 0 ? parts.join(' · ') : 'Browser';
}
