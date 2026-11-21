// Whether any program still runs from this install's server folder (`<install>\resources\aim`: the supervisor's Node, the web, the door, the helper, the tools). The installer's
// `AIM.exe --quit` waits for none (design 6.6): the single-instance lock and the config folder's lock go before the supervisor has ended the web and let go of the helper's job, and an
// installer that overwrote files in that gap would meet files in use. Windows only (the Linux app is wave 4's). Plain logic: the system's program comes in as a parameter.
//
// The listing is Windows PowerShell's `Get-WmiObject Win32_Process` (the same the port module uses), started by absolute path, with an argument array, no console window and a bound,
// never through a shell. A listing that fails, runs past its bound or lists nothing counts as "something runs": the wait goes on until its own bound, and then `--quit` answers 1.
import path from 'node:path';
import type { DesktopPlatform } from './paths.ts';
import type { RunTool } from './port-holder.ts';

/** How long one listing may take (it takes about 1 s here, 3.4 s at the slowest measured; `LIST_TIMEOUT_MS` of the worker's sys.ts is 10 s for the same listing). */
export const INSTALL_LISTING_BOUND_MS = 10_000;

/** The PowerShell command that prints one line, `pid TAB executable path`, for each process that has a path: UTF-8 without a mark, so a path with an accent is read right. */
export function listingScript(): string {
  return "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; Get-WmiObject Win32_Process | ForEach-Object { if ($_.ExecutablePath) { $_.ProcessId.ToString() + [char]9 + $_.ExecutablePath } }";
}

/** One listed program. */
export interface ListedProgram {
  pid: number;
  path: string;
}

const BOM = String.fromCodePoint(0xfeff);

/** The programs the listing printed; a blank line, a byte-order mark and a line that is not `pid TAB path` are left out. */
export function listedPrograms(text: string): ListedProgram[] {
  const found: ListedProgram[] = [];
  for (const line of (text.startsWith(BOM) ? text.slice(1) : text).split(/\r?\n/)) {
    const tab = line.indexOf('\t');
    const pid = Number(line.slice(0, tab));
    const file = line.slice(tab + 1).trim();
    if (tab > 0 && Number.isInteger(pid) && pid > 0 && file !== '') found.push({ pid, path: file });
  }
  return found;
}

/** A path as Windows compares it: either slash, any case, `.` and `..` resolved. */
const normal = (file: string): string => path.win32.normalize(file).toLowerCase();

/** The listed programs that lie inside `dir` (a program that only has a folder name that begins alike is not inside it). */
export function programsUnder(text: string, dir: string): ListedProgram[] {
  const base = normal(dir);
  const prefix = base.endsWith('\\') ? base : `${base}\\`;
  return listedPrograms(text).filter((program) => normal(program.path).startsWith(prefix));
}

export interface ProgramsRunningDeps {
  platform: DesktopPlatform;
  /** The shell's environment: only `SystemRoot` is read, to find PowerShell. */
  env: NodeJS.ProcessEnv;
  run: RunTool;
  /** This install's server folder (`<resources>/aim`). */
  installDir: string;
}

/** True when a program runs from the install's folder now, or when that cannot be told; false when the listing shows none (and always off Windows, where nothing is asked). */
export function createProgramsRunning(deps: ProgramsRunningDeps): () => Promise<boolean> {
  return async () => {
    if (deps.platform !== 'win32') return false;
    try {
      const powershell = path.win32.join(deps.env.SystemRoot ?? String.raw`C:\Windows`, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const text = await deps.run(powershell, ['-NoProfile', '-NonInteractive', '-Command', listingScript()], INSTALL_LISTING_BOUND_MS);
      // A listing that lists nothing (not even PowerShell, which ran it) is not an answer.
      return listedPrograms(text).length === 0 || programsUnder(text, deps.installDir).length > 0;
    } catch {
      return true;
    }
  };
}
