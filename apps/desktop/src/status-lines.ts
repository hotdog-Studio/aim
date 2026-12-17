// What the supervisor says on its standard output (design 6.7): one line at a time, each exactly `@aim ` and one JSON object. The shell reads that
// pipe for as long as the supervisor lives, and trusts none of it: a line is a status only when its prefix, its JSON and the types of its members are
// right; what is not is dropped, and one drop is logged for the whole run. Plain logic: the pipe's chunks come in as parameters, and nothing here
// loads Electron. This module imports nothing of the shell, so `server.ts` can read the pipe without a cycle.
import { isIP } from 'node:net';

/** What every status line starts with (`STATUS_PREFIX` in scripts/start.mjs; `status-lines.test.ts` compares them). */
export const STATUS_PREFIX = '@aim ';

/** The longest line read, in bytes: a longer one is dropped without being kept. */
export const MAX_LINE_BYTES = 64 * 1024;

/** The most members of the door's `held` and `failed` lists that are looked at (the door sends at most 16 of each). */
export const MAX_MEMBERS = 16;

/** The most characters of an interface's name that are kept. */
export const MAX_NAME_CHARS = 64;

/** The most characters of a file's name that are kept (a name is text from a card: bounded like an interface's). */
export const MAX_FILE_CHARS = 80;

/** What an interface is called when its name is empty once cleaned. */
export const UNNAMED_INTERFACE = 'unnamed network';

/** An address the door holds, or one it could not bind. `interface` is text, cleaned and bounded. */
export interface DoorMember {
  address: string;
  family: 4 | 6;
  interface: string;
}

/** An address the door could not bind, and the error code the bind gave (`EADDRINUSE`, `LIMIT`, ...). */
export interface FailedMember extends DoorMember {
  code: string;
}

/** The lines the shell understands, as it uses them (members cleaned, the port checked). */
export type StatusLine =
  | { type: 'web'; state: 'ended' }
  | { type: 'stopping' }
  /** The supervisor is waiting for the file in flight (D154): `file` is its base name as text (empty when nothing is left of it once cleaned), `bytesTotal` is null when its size is not known, `files` is how many are in flight. */
  | { type: 'finishing'; file: string; bytesDone: number; bytesTotal: number | null; files: number }
  | { type: 'door'; state: 'on'; port: number; held: DoorMember[]; failed: FailedMember[] }
  | { type: 'door'; state: 'off' }
  | { type: 'door'; state: 'refused'; reason: string }
  | { type: 'door'; state: 'down' };

/**
 * What one line is. `status`: a line of the protocol. `other`: not ours (no prefix, or a type or state this release does not know): dropped silently.
 * `malformed`: ours by its prefix but not usable (not JSON, or members of the wrong types): dropped, and logged once. `ignored`: well formed and not
 * for this start (the port is not the web's): dropped, and logged once.
 */
export type ParsedLine = { kind: 'status'; status: StatusLine } | { kind: 'other' } | { kind: 'malformed'; why: string } | { kind: 'ignored'; why: string };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Characters that are not shown as text: controls, the invisible format characters (a right-to-left override among them), and the line and paragraph separators. */
const NOT_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** An interface's name as text: cleaned, trimmed, at most `MAX_NAME_CHARS` characters, and `UNNAMED_INTERFACE` when nothing is left. */
export function interfaceText(name: string): string {
  const cleaned = [...name.slice(0, 4 * MAX_NAME_CHARS).replaceAll(NOT_TEXT, ' ').replaceAll(/\s+/g, ' ').trim()];
  const bounded = cleaned.slice(0, MAX_NAME_CHARS).join('').trim();
  return bounded === '' ? UNNAMED_INTERFACE : bounded;
}

/** How many characters at the end of a cut name are kept: its extension and the number before it. */
const KEPT_END_CHARS = 10;

/**
 * A file's name as text, from a card: cleaned like an interface's name, and cut to `MAX_FILE_CHARS` characters with an ellipsis in the middle, so that the end of the name (its extension) stays.
 * Empty when nothing is left of it.
 */
export function fileText(name: string): string {
  // A name far longer than it can be shown is cut before it is cleaned: its first and its last part are all that is kept.
  const bounded = name.length > 4 * MAX_FILE_CHARS ? `${name.slice(0, 2 * MAX_FILE_CHARS)} ${name.slice(-2 * MAX_FILE_CHARS)}` : name;
  const cleaned = [...bounded.replaceAll(NOT_TEXT, ' ').replaceAll(/\s+/g, ' ').trim()];
  if (cleaned.length <= MAX_FILE_CHARS) return cleaned.join('');
  return `${cleaned.slice(0, MAX_FILE_CHARS - 1 - KEPT_END_CHARS).join('').trimEnd()}…${cleaned.slice(-KEPT_END_CHARS).join('').trimStart()}`;
}

/** Whether `address` is an IP address of `family`, written plainly: a zone (`fe80::1%eth0`) is not one the shell shows or opens. */
export function isAddressOf(address: string, family: 4 | 6): boolean {
  return !address.includes('%') && isIP(address) === family;
}

/**
 * Whether `address` is one the door may listen in (design 6.7): IPv4 `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` and `100.64.0.0/10`, IPv6 `fd00::/8`; never unspecified, loopback,
 * broadcast, link-local, public or IPv4-mapped. The same ranges as the door's own `addressRange` in scripts/lan-door.mjs, which `status-lines.test.ts` runs one table through; the shell
 * keeps only such addresses, so a report that names any other (a relayed or planted one) shows nothing of it.
 */
export function isDoorAddress(address: string, family: 4 | 6): boolean {
  if (!isAddressOf(address, family)) return false;
  if (family === 4) {
    const [a = -1, b = -1] = address.split('.').map(Number);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const first = address.split(':')[0] ?? '';
  return first.length > 0 && Number.parseInt(first, 16) >> 8 === 0xfd;
}

/** The members of a list as the door sends them: each of the first `MAX_MEMBERS` must have the types of one (else the line is malformed); one whose address is not an address of its family is left out. */
function membersOf(list: unknown[], failed: boolean): DoorMember[] | FailedMember[] | undefined {
  const kept: Array<DoorMember | FailedMember> = [];
  for (const item of list.slice(0, MAX_MEMBERS)) {
    if (!isRecord(item)) return undefined;
    const { address, family, interface: name, code } = item;
    if (typeof address !== 'string' || (family !== 4 && family !== 6) || typeof name !== 'string') return undefined;
    if (failed && typeof code !== 'string') return undefined;
    if (!isDoorAddress(address, family)) continue;
    const member: DoorMember = { address, family, interface: interfaceText(name) };
    kept.push(failed ? { ...member, code: (code as string).slice(0, 32) } : member);
  }
  return kept as DoorMember[] | FailedMember[];
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** The supervisor's report that a file is being finished: the counts must be whole numbers (`bytesTotal` a count or null) and a file in flight at least one. */
function finishingLine(value: Record<string, unknown>): ParsedLine {
  const { file, bytesDone, bytesTotal, files } = value;
  if (typeof file !== 'string' || !isCount(bytesDone) || !(bytesTotal === null || isCount(bytesTotal)) || !isCount(files) || files < 1) {
    return { kind: 'malformed', why: 'the finishing line has members of the wrong types' };
  }
  return { kind: 'status', status: { type: 'finishing', file: fileText(file), bytesDone, bytesTotal, files } };
}

/** The longest refusal reason that is kept: it is only ever compared, never shown. */
const MAX_REASON_CHARS = 32;

function doorLine(value: Record<string, unknown>, webPort: number): ParsedLine {
  const { state } = value;
  if (typeof state !== 'string') return { kind: 'malformed', why: 'the door line has no state' };
  switch (state) {
    case 'off':
    case 'down':
      return { kind: 'status', status: { type: 'door', state } };
    case 'refused':
      return typeof value.reason === 'string'
        ? { kind: 'status', status: { type: 'door', state, reason: value.reason.slice(0, MAX_REASON_CHARS) } }
        : { kind: 'malformed', why: 'the refusal has no reason' };
    case 'on': {
      const { port, held, failed } = value;
      if (typeof port !== 'number' || !Number.isInteger(port) || !Array.isArray(held) || !Array.isArray(failed)) return { kind: 'malformed', why: 'the door report has members of the wrong types' };
      const heldMembers = membersOf(held as unknown[], false);
      const failedMembers = membersOf(failed as unknown[], true);
      if (heldMembers === undefined || failedMembers === undefined) return { kind: 'malformed', why: 'a member of the door report has the wrong types' };
      if (port !== webPort) return { kind: 'ignored', why: 'the door report names a port that is not the web\'s' };
      return { kind: 'status', status: { type: 'door', state, port, held: heldMembers as DoorMember[], failed: failedMembers as FailedMember[] } };
    }
    default:
      return { kind: 'other' };
  }
}

/** One line of the supervisor's output, read for the web whose port is `webPort`. Never throws. */
export function parseStatusLine(line: string, webPort: number): ParsedLine {
  if (!line.startsWith(STATUS_PREFIX)) return { kind: 'other' };
  let value: unknown;
  try {
    value = JSON.parse(line.slice(STATUS_PREFIX.length));
  } catch {
    return { kind: 'malformed', why: 'the line is not JSON' };
  }
  if (!isRecord(value)) return { kind: 'malformed', why: 'the line is not an object' };
  switch (value.type) {
    case 'web':
      if (typeof value.state !== 'string') return { kind: 'malformed', why: 'the web line has no state' };
      return value.state === 'ended' ? { kind: 'status', status: { type: 'web', state: 'ended' } } : { kind: 'other' };
    case 'stopping':
      return { kind: 'status', status: { type: 'stopping' } };
    case 'finishing':
      return finishingLine(value);
    case 'door':
      return doorLine(value, webPort);
    default:
      return { kind: 'other' };
  }
}

/** What a reader of the pipe is given: a piece of the pipe, as text or as bytes. */
export type Chunk = string | Uint8Array;

/**
 * Cuts the pipe into lines. A line is what lies between two line feeds, read as UTF-8; a line over `max` bytes is dropped without being kept (the
 * bytes of it that arrive later are skipped until its line feed), and `onTooLong` hears of it once for each. Whatever the writer sends, the most
 * it holds is one line of at most `max` bytes.
 */
export function createLineReader(onLine: (line: string) => void, onTooLong: () => void, max: number = MAX_LINE_BYTES): { push: (chunk: Chunk) => void } {
  const decoder = new TextDecoder();
  let parts: Uint8Array[] = [];
  let size = 0;
  /** The line being read is over `max`: its bytes are not kept. */
  let dropping = false;

  const finishLine = (last: Uint8Array): void => {
    if (dropping) {
      dropping = false;
      return;
    }
    if (size + last.length > max) {
      onTooLong();
    } else {
      const whole = parts.length === 0 ? last : Buffer.concat([...parts, last]);
      onLine(decoder.decode(whole));
    }
    parts = [];
    size = 0;
  };

  const keep = (piece: Uint8Array): void => {
    if (dropping || piece.length === 0) return;
    if (size + piece.length > max) {
      dropping = true;
      parts = [];
      size = 0;
      onTooLong();
      return;
    }
    parts.push(Uint8Array.from(piece));
    size += piece.length;
  };

  return {
    push: (chunk) => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      let from = 0;
      for (let end = bytes.indexOf(10, from); end !== -1; end = bytes.indexOf(10, from)) {
        finishLine(bytes.subarray(from, end));
        from = end + 1;
      }
      keep(bytes.subarray(from));
    },
  };
}

/** What a reader of the supervisor's output needs. */
export interface StatusReaderOptions {
  /** The web's port, which the shell chose: a door report for another port is not for this start. */
  webPort: number;
  onStatus: (status: StatusLine) => void;
  /** Where a dropped line and a failing listener are told (once for the dropped lines; each failure of the listener). */
  log: (message: string) => void;
}

/**
 * Reads the supervisor's output: every line is parsed and a status is passed to `onStatus`. A line that is dropped is logged once for the whole read,
 * so a flood of them fills nothing; a listener that throws is logged and the reading goes on (a throw in a stream's listener would end the shell).
 */
export function createStatusReader(options: StatusReaderOptions): { push: (chunk: Chunk) => void } {
  let told = false;
  const dropped = (why: string): void => {
    if (told) return;
    told = true;
    options.log(`The supervisor's output held a line that was dropped: ${why}`);
  };
  return createLineReader(
    (line) => {
      const parsed = parseStatusLine(line, options.webPort);
      if (parsed.kind === 'malformed' || parsed.kind === 'ignored') dropped(parsed.why);
      if (parsed.kind !== 'status') return;
      try {
        options.onStatus(parsed.status);
      } catch (error) {
        options.log(`A status line of the supervisor could not be handled: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    () => dropped(`a line over ${MAX_LINE_BYTES} bytes`),
  );
}
