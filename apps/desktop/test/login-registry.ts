// A fake of Electron 45.3.4's two login-item calls on Windows, over a fake registry: Run values as raw command-line strings, StartupApproved values as bytes, and the
// application id. It does what Electron's code does, line for line, and cites it (`browser_win.cc` and `command_line_util_win.cc` of Electron v45.3.4; `command_line.cc` of
// Chromium). Nothing here loads Electron. The real thing was never run on the development PC: these are the sources' words.
import type { LaunchItem, LoginItemChange, LoginItems, LoginItemSettings } from '../src/autostart.ts';

/** `shell/common/command_line_util_win.cc`, `AddQuoteForArg`: an argument with a space, a backslash or a quote is quoted by the rules of `CommandLineToArgvW`; any other is left as it is. */
export function addQuoteForArg(arg: string): string {
  if (!/[ \\"]/.test(arg)) return arg;
  let out = '"';
  for (let i = 0; i < arg.length; i++) {
    if (arg[i] === '\\') {
      let end = i + 1;
      while (end < arg.length && arg[end] === '\\') end++;
      let count = end - i;
      // Backslashes are escapes only before a double quote, and the string ends with one: twice as many there.
      if (end === arg.length || arg[end] === '"') count *= 2;
      out += '\\'.repeat(count);
      i = end - 1;
    } else if (arg[i] === '"') {
      out += '\\"';
    } else {
      out += arg[i];
    }
  }
  return `${out}"`;
}

/** `GetLoginItemSettings`'s `FormatCommandLineString` (`browser_win.cc` 163-181): the program with its surrounding quotes stripped and quoted as an argument, then each argument quoted as one, after a space. */
export function formatCommandLine(path: string, args: readonly string[]): string {
  return [addQuoteForArg(stripSurroundingQuotes(path)), ...args.map(addQuoteForArg)].join(' ');
}

function stripSurroundingQuotes(text: string): string {
  return text.length >= 2 && text.startsWith('"') && text.endsWith('"') ? text.slice(1, -1) : text;
}

const isBlank = (char: string | undefined): boolean => char === ' ' || char === '	';

/** The program, the first token of a command line (quoted: up to the next quote, backslashes literal), and what follows it. */
function splitProgram(text: string): { program: string; rest: string } {
  if (text.startsWith('"')) {
    const close = text.indexOf('"', 1);
    return close === -1 ? { program: text.slice(1), rest: '' } : { program: text.slice(1, close), rest: text.slice(close + 1) };
  }
  let end = 0;
  while (end < text.length && !isBlank(text[end])) end++;
  return { program: text.slice(0, end), rest: text.slice(end) };
}

/** A quote after `backslashes` backslashes, by the rules of `CommandLineToArgvW`: half as many backslashes, then a literal quote (an odd count, or a quote doubled inside quotes) or a toggle. */
function quoteStep(text: string, at: number, backslashes: number, quoted: boolean): { add: string; quoted: boolean; next: number } {
  const add = '\\'.repeat(Math.floor(backslashes / 2));
  if (backslashes % 2 === 1) return { add: `${add}"`, quoted, next: at + 1 };
  if (quoted && text[at + 1] === '"') return { add: `${add}"`, quoted, next: at + 2 };
  return { add, quoted: !quoted, next: at + 1 };
}

/** One argument from `from`: up to the first blank outside quotes. */
function readArgument(text: string, from: number): { arg: string; next: number } {
  let at = from;
  let arg = '';
  let quoted = false;
  while (at < text.length && (quoted || !isBlank(text[at]))) {
    let backslashes = 0;
    while (text[at] === '\\') {
      backslashes++;
      at++;
    }
    if (text[at] === '"') {
      const step = quoteStep(text, at, backslashes, quoted);
      arg += step.add;
      quoted = step.quoted;
      at = step.next;
    } else {
      arg += '\\'.repeat(backslashes);
      if (backslashes === 0 && at < text.length) arg += text[at++];
    }
  }
  return { arg, next: at };
}

/** What `CommandLineToArgvW` makes of a command line. */
export function commandLineToArgv(line: string): string[] {
  const text = line.trim();
  if (text === '') return [];
  const { program, rest } = splitProgram(text);
  const out = [program];
  let at = 0;
  for (;;) {
    while (isBlank(rest[at])) at++;
    if (at >= rest.length) break;
    const { arg, next } = readArgument(rest, at);
    out.push(arg);
    at = next;
  }
  return out;
}

/** Chromium's `base::CommandLine::FromString` on Windows (`command_line.cc` 612-650 and 653-687), as far as `GetProgram` and `GetArgs` go. */
export function parseCommandLine(line: string): { program: string; args: string[] } {
  const [program = '', ...rest] = commandLineToArgv(line);
  const args: string[] = [];
  let parseSwitches = true;
  for (const raw of rest) {
    const arg = raw.trim();
    parseSwitches &&= arg !== '--';
    // `IsSwitch` (104-122): a prefix `--`, `-` or `/` that is not the whole string. A switch is kept apart from the arguments, so `GetArgs` never returns it.
    const prefix = ['--', '-', '/'].find((one) => arg.startsWith(one));
    if (parseSwitches && prefix !== undefined && prefix.length !== arg.length) continue;
    args.push(arg);
  }
  // `GetArgs` (544-553) erases the first `--`.
  const terminator = args.indexOf('--');
  if (terminator !== -1) args.splice(terminator, 1);
  return { program: program.trim(), args };
}

/** The first bytes of a StartupApproved value as a C string (the bytes up to the first zero), which is how `GetLoginItemSettingsHelper` (`browser_win.cc` 223-248) reads them. */
const cString = (bytes: Uint8Array): string => {
  const end = bytes.indexOf(0);
  return String.fromCodePoint(...(end === -1 ? bytes : bytes.subarray(0, end)));
};

/** `enabled` as `GetLoginItemSettingsHelper` reads a StartupApproved value (`browser_win.cc` 212-248): no value, a value that cannot be read (over 24 bytes) or that is not binary: enabled; else the C string of its first bytes must be "" or "\x02". */
export function approvalEnabled(bytes: Uint8Array | undefined): boolean {
  if (bytes === undefined || bytes.length > 24) return true;
  const text = cString(bytes);
  return text === '' || text === '\x02';
}

/** What the installer writes for "on" (`installer.nsh`): `02` followed by eleven zero bytes. */
export const APPROVED_ON: Uint8Array = Uint8Array.from([2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
/** What Electron writes for `enabled: false` (`browser_win.cc` 673-687): `03` followed by eleven zero bytes (Task Manager's "Disabled"). */
export const APPROVED_OFF: Uint8Array = Uint8Array.from([3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

/** One hive's two keys: `...\Run` (value name to command line) and `...\Explorer\StartupApproved\Run` (value name to bytes). Value names are not case sensitive, as in the registry. */
export class Hive {
  readonly run = new Map<string, { name: string; line: string }>();
  readonly approved = new Map<string, { name: string; bytes: Uint8Array }>();

  runValue(name: string): string | undefined {
    return this.run.get(name.toLowerCase())?.line;
  }
  writeRun(name: string, line: string): void {
    this.run.set(name.toLowerCase(), { name, line });
  }
  approval(name: string): Uint8Array | undefined {
    return this.approved.get(name.toLowerCase())?.bytes;
  }
  writeApproval(name: string, bytes: Uint8Array): void {
    this.approved.set(name.toLowerCase(), { name, bytes: Uint8Array.from(bytes) });
  }
  deleteRun(name: string): void {
    this.run.delete(name.toLowerCase());
  }
  deleteApproval(name: string): void {
    this.approved.delete(name.toLowerCase());
  }
  /** `GetLoginItemSettingsHelper` (`browser_win.cc` 188-259): every Run value whose program is `path` (no surrounding quotes, no case; slashes are not changed), with the loose arguments, and the approval's meaning. */
  list(path: string, scope: 'user' | 'machine'): LaunchItem[] {
    const wanted = stripSurroundingQuotes(path).toLowerCase();
    const items: LaunchItem[] = [];
    for (const { name, line } of this.run.values()) {
      const parsed = parseCommandLine(line);
      if (parsed.program.toLowerCase() !== wanted) continue;
      items.push({ name, path: parsed.program, args: parsed.args, scope, enabled: approvalEnabled(this.approval(name)) });
    }
    return items;
  }
}

export interface LoginRegistry extends LoginItems {
  /** HKCU, and HKLM (which AIM never writes). */
  user: Hive;
  machine: Hive;
  /** The application id: the name Electron uses for the Run value when none is given, and the one `openAtLogin` reads. */
  appId: string;
  /** Makes `set` do nothing, as a locked key may. */
  silent: boolean;
  /** What the installer writes for a ticked "Start when I sign in" (`installer.nsh`): the program in quotes and `--hidden`, and the approval `02` followed by eleven zero bytes. */
  seedInstaller: (program: string) => void;
}

/**
 * The two calls over a registry. `set` is `Browser::SetLoginItemSettings` (`browser_win.cc` 658-693): on writes the formatted command line under `name` (the application id when
 * none), then deletes the approval (`enabled` true; Electron's default when it is not given) or writes `03` and eleven zero bytes (`enabled: false`); off deletes both values. `get`
 * is `Browser::GetLoginItemSettings` (695-731): `openAtLogin` is the Run value named by the application id equal to the command line formatted for `path` and `args`, and
 * `launchItems` the Run values of HKCU, then HKLM, whose program is `path`.
 */
export function createLoginRegistry(options: { appId: string }): LoginRegistry {
  const registry: LoginRegistry = {
    user: new Hive(),
    machine: new Hive(),
    appId: options.appId,
    silent: false,
    set(change: LoginItemChange): void {
      if (registry.silent) return;
      const name = change.name === '' ? registry.appId : change.name;
      if (change.openAtLogin) {
        registry.user.writeRun(name, formatCommandLine(change.path, change.args));
        if (change.enabled ?? true) registry.user.deleteApproval(name);
        else registry.user.writeApproval(name, APPROVED_OFF);
      } else {
        registry.user.deleteApproval(name);
        registry.user.deleteRun(name);
      }
    },
    get(query: { path: string; args: string[] }): LoginItemSettings {
      return {
        openAtLogin: registry.user.runValue(registry.appId) === formatCommandLine(query.path, query.args),
        launchItems: [...registry.user.list(query.path, 'user'), ...registry.machine.list(query.path, 'machine')],
      };
    },
    seedInstaller(program: string): void {
      registry.user.writeRun(registry.appId, `"${program}" --hidden`);
      registry.user.writeApproval(registry.appId, APPROVED_ON);
    },
  };
  return registry;
}
