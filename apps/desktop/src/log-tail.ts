// The last lines of the log, for the failed page (design 6.2). Plain logic: the file read comes in as a parameter, and nothing here loads
// Electron. What it returns is TEXT, one string per line: nothing read from the file is ever markup, and the page shows it as text.
import { open } from 'node:fs/promises';

/** How many lines the failed page shows. */
export const LOG_TAIL_LINES = 30;

/** The longest line shown; a longer one is cut and ends in an ellipsis. */
export const MAX_LINE_CHARS = 1000;

/** How much of the end of the file is read: enough for any 30 lines, and a log that grew to megabytes is not read whole. */
export const MAX_READ_BYTES = 64 * 1024;

/** A character a log line may keep: tab and everything from space up, except DEL. The rest (NUL, escape, bell) would only garble the page. */
const keeps = (character: string): boolean => {
  const code = character.codePointAt(0) ?? 0;
  return code === 9 || (code >= 32 && code !== 127);
};

const cleaned = (line: string): string => {
  const text = [...line].filter((character) => keeps(character)).join('');
  return text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)}…` : text;
};

/**
 * The last `count` lines of `text`, each cleaned and cut. `partial` says `text` is the end of a longer file: its first line may be the
 * tail of a line and is left out (unless it is the only line).
 */
export function tailOf(text: string, count: number, partial: boolean): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  // A cut read begins part-way through a line, which is left out, unless it is all there is: the end of one very long line is a log too.
  if (partial && lines.length > 1) lines.shift();
  return lines.slice(-count).map((line) => cleaned(line));
}

/** Reads the last `maxBytes` of `file`; `partial` is true when the file was longer. */
export type ReadEnd = (file: string, maxBytes: number) => Promise<{ text: string; partial: boolean }>;

const realReadEnd: ReadEnd = async (file, maxBytes) => {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    return { text: buffer.subarray(0, bytesRead).toString('utf8'), partial: size > length };
  } finally {
    await handle.close();
  }
};

/** The last lines of `file`, or none when it cannot be read (it is not there, it is a folder, it is locked): a failed page needs no second failure. */
export async function readLogTail(file: string, count: number = LOG_TAIL_LINES, readEnd: ReadEnd = realReadEnd): Promise<string[]> {
  try {
    const { text, partial } = await readEnd(file, MAX_READ_BYTES);
    return tailOf(text, count, partial);
  } catch {
    return [];
  }
}
