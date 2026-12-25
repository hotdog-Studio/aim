// How the worker starts ExifTool. ExifTool is a Perl program: the Windows app runs its own build, the Docker image and a Linux server have a
// Perl, and the Linux desktop app carries its own, a set of Ubuntu 22.04 packages (`scripts/tools-manifest.json`, the `perl` entry). A Linux desktop
// never falls back to a Perl of the system: its modules and version are not the ones ExifTool was proven on, and a wrong one can read a date
// wrongly without a word. Without the app's own Perl, ExifTool is reported missing (the Tools page, `tool-needs.ts`) and an import that needs it fails
// with the words of `ExiftoolCannotStart` (`ShippedPerlMissing` when the Perl is what is missing).
import { DefaultExiftoolArgs } from 'exiftool-vendored';
import type { ExifToolOptions } from 'exiftool-vendored';
import type { Platform } from '@aim/core/platform';
import { withRunSettings } from './tools.ts';
import type { ResolvedTool, RunnableTool } from './tools.ts';

/** ExifTool cannot start on a Linux desktop, and why. The words are shown to the person as they are; `readDates` lets every one of them through. */
export class ExiftoolCannotStart extends Error {
  constructor(reason: string) {
    super(`ExifTool cannot start: ${reason}`);
    this.name = 'ExiftoolCannotStart';
  }
}

/** ExifTool cannot start on a Linux desktop because the app's own Perl is not there (or could not be looked for). */
export class ShippedPerlMissing extends ExiftoolCannotStart {
  constructor(detail = 'perl was not found among the programs of the app') {
    super(`the app's own Perl is missing (${detail}). A Perl of the system is never used.`);
    this.name = 'ShippedPerlMissing';
  }
}

/** What the worker hands `dates.ts` for the ExifTool it builds: the options, or the reason there are none. */
export type ExiftoolSetup = Partial<ExifToolOptions> | ExiftoolCannotStart;

/** The first line of what went wrong, whatever was thrown: a stack or a long message is not one line of words for a person. */
function firstLine(reason: unknown): string {
  const text = reason instanceof Error ? reason.message : String(reason);
  return text.split('\n', 1)[0]?.trim() || 'no reason given';
}

/** The answer of the resolver when it is a program of the app (found in the tools folder or the app's own place, no package entry), else why it is not, in words. */
function shippedPerl(perl: ResolvedTool | undefined): RunnableTool | string {
  if (perl === undefined) return 'perl was not found among the programs of the app';
  if (!perl.runnable) return `perl at ${perl.path} cannot be started`;
  if (perl.entry === true) return `${perl.path} is a package's script, not a program`;
  if (perl.via === 'path') return `perl was found only on PATH, at ${perl.path}`;
  return perl;
}

/** The end of the path of the script the app ships: the `bin/exiftool` of the `exiftool-vendored.pl` package. */
const SHIPPED_SCRIPT_END = 'exiftool-vendored.pl/bin/exiftool';

/**
 * Whether `script` is the script of the `exiftool-vendored.pl` package. `exiftoolPath()` of exiftool-vendored ends in a lookup of `exiftool` on PATH
 * when the package is not found: on a Linux desktop that would run a script of the system on the app's own Perl, so no other path is taken.
 */
const isShippedScript = (script: string): boolean => script.replaceAll('\\', '/').endsWith(`/${SHIPPED_SCRIPT_END}`);

/**
 * The options ExifTool is built with. On a Linux desktop: the app's own perl starts the script (`script`, the `bin/exiftool` of
 * `exiftool-vendored.pl`) with ExifTool's stay-open arguments, in the environment its marker gives (its library folders, its `PATH` and `PERL5LIB`, and nothing
 * of the worker's own); ExifTool's check for a system Perl is off, since the system's is exactly what is not wanted. Elsewhere `{}`: its defaults.
 * Throws `ShippedPerlMissing` on a Linux desktop whose `resolve('perl')` is no program of the app: never `/usr/bin/perl`, never a lookup on PATH;
 * and `ExiftoolCannotStart` when `script` is not the one the app ships, whatever program it is.
 */
export function exiftoolOptionsFor(o: {
  platform: Platform;
  desktop: boolean;
  resolve: (program: string) => ResolvedTool | undefined;
  script: string;
}): Partial<ExifToolOptions> {
  if (o.platform !== 'linux' || !o.desktop) return {};
  const perl = shippedPerl(o.resolve('perl'));
  if (typeof perl === 'string') throw new ShippedPerlMissing(perl);
  if (!isShippedScript(o.script)) throw new ExiftoolCannotStart(`its script, ${o.script}, is not the one the app ships (exiftool-vendored.pl)`);
  return {
    exiftoolPath: perl.path,
    ignoreShebang: false,
    checkPerl: false,
    exiftoolArgs: [o.script, ...DefaultExiftoolArgs],
    exiftoolEnv: withRunSettings<NodeJS.ProcessEnv>({}, perl.run),
  };
}

/**
 * The worker's one call at start, after the tools are configured: on a Linux desktop it asks the resolver for `perl` and for the path of
 * the ExifTool script, and hands `apply` the options, or the `ExiftoolCannotStart` that says why there are none (the worker still starts, and says it on the Tools page).
 * It never throws, on any system: a perl that is missing, found on PATH or not runnable, a lookup that rejects and a script that cannot be found each become that error with
 * the reason cut to its first line, so a broken ExifTool costs the app nothing but ExifTool. The perl is judged first. Elsewhere it sets nothing and looks nothing up.
 */
export async function prepareExiftool(o: {
  platform: Platform;
  desktop: boolean;
  resolveTool: (program: string) => Promise<ResolvedTool | undefined>;
  script: () => Promise<string>;
  apply: (setup: ExiftoolSetup) => void;
}): Promise<void> {
  if (o.platform !== 'linux' || !o.desktop) return;
  const [perl, script] = await Promise.allSettled([o.resolveTool('perl'), o.script()]);
  o.apply(setupFrom(o, perl, script));
}

/** The setup for the two settled lookups of `prepareExiftool`. */
function setupFrom(
  o: { platform: Platform; desktop: boolean },
  perl: PromiseSettledResult<ResolvedTool | undefined>,
  script: PromiseSettledResult<string>,
): ExiftoolSetup {
  if (perl.status === 'rejected') return new ShippedPerlMissing(`looking for it failed: ${firstLine(perl.reason)}`);
  if (script.status === 'rejected') {
    // The perl is judged first: a script that cannot be found is the reason only when there is a perl to start it.
    const problem = shippedPerl(perl.value);
    return typeof problem === 'string' ? new ShippedPerlMissing(problem) : new ExiftoolCannotStart(`its script could not be found (${firstLine(script.reason)})`);
  }
  try {
    return exiftoolOptionsFor({ ...o, resolve: () => perl.value, script: script.value });
  } catch (e) {
    return e instanceof ExiftoolCannotStart ? e : new ExiftoolCannotStart(firstLine(e));
  }
}
