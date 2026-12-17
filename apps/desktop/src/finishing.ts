// What the Stopping window says while AIM finishes the file in flight (D154, D155): the words for the supervisor's `finishing` line, and the view the shell gives the page. Plain
// logic over text; nothing here loads Electron. Everything in a view is shown as TEXT (the page sets `textContent`), and the file's name is already cleaned and cut (`fileText`).
import type { StatusLine } from './status-lines.ts';
import { QUIT_NOW_ASKED, QUIT_NOW_COST, QUIT_NOW_LABEL } from './texts.ts';

/** The supervisor's report that a file is being finished (`status-lines.ts`). */
export type FinishingLine = Extract<StatusLine, { type: 'finishing' }>;

const UNITS = ['KB', 'MB', 'GB', 'TB', 'PB'];

/**
 * A size the way the app writes it: decimal (1000-based), '0 B', '512 KB', '6.4 GB'. The same function as `formatBytes` of packages/core/src/notifications.ts, which the web uses
 * everywhere; the shell holds no dependency (design 6.1), so it is copied, and `finishing.test.ts` runs both over the same sizes.
 */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1000) return `${Math.round(n)} B`;
  let value = n / 1000;
  let unit = 0;
  while (unit < UNITS.length - 1 && Math.round(value) >= 1000) {
    value /= 1000;
    unit++;
  }
  const text = value < 100 ? value.toFixed(1).replace(/\.0$/, '') : String(Math.round(value));
  return `${text} ${UNITS[unit]}`;
}

/** The unit of a written size (`3.2 GB` gives `GB`). */
const unitOf = (size: string): string => size.slice(size.lastIndexOf(' ') + 1);

/**
 * How far a file is: "3.2 of 8 GB" (the unit once when both are in it), "950 MB of 8 GB", and with no total known what is done, "3.2 GB done". More done than the whole is the whole.
 */
export function sizesText(done: number, total: number | null): string {
  if (total === null) return `${formatBytes(done)} done`;
  const have = formatBytes(Math.min(done, total));
  const whole = formatBytes(total);
  return unitOf(have) === unitOf(whole) ? `${have.slice(0, have.lastIndexOf(' '))} of ${whole}` : `${have} of ${whole}`;
}

/** The file as the window names it: its name, or "a file" when no name is left of it. */
const nameOf = (line: FinishingLine): string => (line.file === '' ? 'a file' : line.file);

/** The window's progress line: "Finishing BIG_0001.MOV (3.2 of 8 GB)", and with several files in flight how many, and the one with the most left. */
export function finishingText(line: FinishingLine): string {
  const how = `${nameOf(line)} (${sizesText(line.bytesDone, line.bytesTotal)})`;
  return line.files > 1 ? `Finishing ${line.files} files. The one with most left is ${how}` : `Finishing ${how}`;
}

/**
 * What a screen reader is told: the file and the count, never the sizes, so it changes only when the file does and is not read out twice a second (the progress line is not a live
 * region).
 */
export function announceText(line: FinishingLine): string {
  return line.files > 1 ? `Finishing ${line.files} files, the one with most left is ${nameOf(line)}.` : `Finishing ${nameOf(line)}.`;
}

/** The tray menu's status line while a file is being finished. */
export function trayFinishingText(files: number): string {
  return files > 1 ? `Finishing ${files} files…` : 'Finishing a file…';
}

/**
 * What the Stopping page shows, as the shell gives it (the page adds nothing of its own): `n` orders the views, so a page that hears one older than the newest it has shown drops it.
 * `quit` is Quit now: offered with the words of the button and of its cost, or asked (the window says AIM is stopping now).
 */
export interface StoppingView {
  n: number;
  progress: string;
  announce: string;
  quit: { state: 'offered'; label: string; cost: string } | { state: 'asked' };
}

/** The view of `line`, the `n`th of this stop, with Quit now offered or already asked. */
export function stoppingViewOf(line: FinishingLine, n: number, quitAsked: boolean): StoppingView {
  if (quitAsked) return { n, progress: QUIT_NOW_ASKED, announce: QUIT_NOW_ASKED, quit: { state: 'asked' } };
  return { n, progress: finishingText(line), announce: announceText(line), quit: { state: 'offered', label: QUIT_NOW_LABEL, cost: QUIT_NOW_COST } };
}
