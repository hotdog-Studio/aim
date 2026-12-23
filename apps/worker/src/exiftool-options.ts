// How the worker starts ExifTool. ExifTool is a Perl program: the Windows app runs its own build, the Docker image and a Linux server have a
// Perl, and the Linux desktop app carries its own, a set of Ubuntu 22.04 packages (`scripts/tools-manifest.json`, the `perl` entry). A Linux desktop
// never falls back to a Perl of the system: its modules and version are not the ones ExifTool was proven on, and a wrong one can read a date
// wrongly without a word. Without the app's own Perl, ExifTool is reported missing (the Tools page, `tool-needs.ts`) and an import that needs it fails
// with the words of `ShippedPerlMissing`.
import { DefaultExiftoolArgs } from 'exiftool-vendored';
import type { ExifToolOptions } from 'exiftool-vendored';
import type { Platform } from '@aim/core/platform';
import { withRunSettings } from './tools.ts';
import type { ResolvedTool, RunnableTool } from './tools.ts';

/** ExifTool cannot start on a Linux desktop because the app's own Perl is not there. The words are shown to the person as they are. */
export class ShippedPerlMissing extends Error {
  constructor(detail = 'perl was not found among the programs of the app') {
    super(`ExifTool cannot start: the app's own Perl is missing (${detail}). A Perl of the system is never used.`);
    this.name = 'ShippedPerlMissing';
  }
}

/** What the worker hands `dates.ts` for the ExifTool it builds: the options, or the reason there are none. */
export type ExiftoolSetup = Partial<ExifToolOptions> | ShippedPerlMissing;

/** The answer of the resolver when it is a program of the app (found in the tools folder or the app's own place, no package entry), else why it is not, in words. */
function shippedPerl(perl: ResolvedTool | undefined): RunnableTool | string {
  if (perl === undefined) return 'perl was not found among the programs of the app';
  if (!perl.runnable) return `perl at ${perl.path} cannot be started`;
  if (perl.entry === true) return `${perl.path} is a package's script, not a program`;
  if (perl.via === 'path') return `perl was found only on PATH, at ${perl.path}`;
  return perl;
}

/**
 * The options ExifTool is built with. On a Linux desktop: the app's own perl starts the script (`script`, the `bin/exiftool` of
 * `exiftool-vendored.pl`) with ExifTool's stay-open arguments, in the environment its marker gives (its library folders, its `PATH` and `PERL5LIB`, and nothing
 * of the worker's own); ExifTool's check for a system Perl is off, since the system's is exactly what is not wanted. Elsewhere `{}`: its defaults.
 * Throws `ShippedPerlMissing` on a Linux desktop whose `resolve('perl')` is no program of the app: never `/usr/bin/perl`, never a lookup on PATH.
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
 * the ExifTool script, and hands `apply` the options, or the `ShippedPerlMissing` that explains why there are none (the worker still starts, and says it on the Tools page).
 * Elsewhere it sets nothing and looks nothing up. A script that cannot be found rejects: the package ships with the worker, so only a broken install lacks it.
 */
export async function prepareExiftool(o: {
  platform: Platform;
  desktop: boolean;
  resolveTool: (program: string) => Promise<ResolvedTool | undefined>;
  script: () => Promise<string>;
  apply: (setup: ExiftoolSetup) => void;
}): Promise<void> {
  if (o.platform !== 'linux' || !o.desktop) return;
  const [perl, script] = await Promise.all([o.resolveTool('perl'), o.script()]);
  let setup: ExiftoolSetup;
  try {
    setup = exiftoolOptionsFor({ platform: o.platform, desktop: o.desktop, resolve: () => perl, script });
  } catch (e) {
    if (!(e instanceof ShippedPerlMissing)) throw e;
    setup = e;
  }
  o.apply(setup);
}
