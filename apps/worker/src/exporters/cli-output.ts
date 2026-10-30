import { z } from 'zod';

/** The body the CLI's `logError` prints under the status line of an HTTP error. */
const HttpBodySchema = z.object({ message: z.union([z.string(), z.array(z.string())]) });

/** `text`'s lines, LF or CRLF. */
export const rawLines = (text: string): string[] => text.split(/\r?\n/);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The object `schema` accepts that starts on line `at` and ends on a later line ending in `}`. */
function objectFrom<T>(lines: string[], at: number, schema: z.ZodType<T>): T | undefined {
  for (let end = at; end < lines.length; end++) {
    if (!lines[end].trimEnd().endsWith('}')) continue;
    const parsed = schema.safeParse(parseJson(lines.slice(at, end + 1).join('\n')));
    if (parsed.success) return parsed.data;
  }
  return undefined;
}

/**
 * The first JSON object `schema` accepts among other output, and the line it starts on. The CLI
 * prints its objects with their braces at the start of a line, so only such a line can open one.
 */
export function findJson<T>(lines: string[], schema: z.ZodType<T>): { value: T; at: number } | undefined {
  for (const [at, line] of lines.entries()) {
    if (!line.startsWith('{')) continue;
    const value = objectFrom(lines, at, schema);
    if (value !== undefined) return { value, at };
  }
  return undefined;
}

const STACK_FRAME = /^\s+at /;
const CAUSE = '[cause]: ';
/** One address family's refusal, as Node prints each of an AggregateError's `[errors]`. */
const CONNECT = 'Error: connect ';

/** Says nothing about the failure: blank, a bare brace or caret, a stack frame, Node's banner, execFile's argv. */
function isNoise(line: string): boolean {
  const text = line.trim();
  return (
    text === '' ||
    text === '}' ||
    text === '^' ||
    STACK_FRAME.test(line) ||
    text.startsWith('Node.js v') ||
    text.startsWith('Command failed:')
  );
}

/** `text`'s lines that say something, trimmed. */
export const meaningful = (text: string): string[] =>
  rawLines(text)
    .filter((line) => !isNoise(line))
    .map((line) => line.trim());

/** `<status line>: <message>` from the status line and JSON body the CLI prints for an HTTP error. */
function httpFailure(stderr: string): string | undefined {
  const lines = rawLines(stderr);
  const found = findJson(lines, HttpBodySchema);
  if (found === undefined) return undefined;
  const { message } = found.value;
  const text = Array.isArray(message) ? message.join('; ') : message;
  const head = found.at > 0 ? lines[found.at - 1].trim() : '';
  return head === '' ? text : `${head}: ${text}`;
}

/**
 * What the CLI said went wrong (R100): the deepest `[cause]` of a crash (for a dual-stack host,
 * whose cause is an AggregateError naming no address, the last `Error: connect` line under it),
 * an HTTP error's message, the last `Error:` line, the last stderr line, then the first stdout
 * line (a missing permission says what is missing there, then how to fix it); undefined when
 * silent.
 */
export function cliFailure(stderr: string, stdout: string): string | undefined {
  const lines = meaningful(stderr);
  const cause = lines.findLast((line) => line.startsWith(CAUSE));
  if (cause !== undefined) return lines.findLast((line) => line.startsWith(CONNECT)) ?? cause.slice(CAUSE.length);
  return httpFailure(stderr) ?? lines.findLast((line) => line.includes('Error:')) ?? lines.at(-1) ?? meaningful(stdout)[0];
}
