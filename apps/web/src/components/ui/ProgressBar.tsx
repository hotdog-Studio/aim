import type { ReactElement } from 'react';

// A native <progress> restyled into a thin bar: the track is the element (Firefox) or
// ::-webkit-progress-bar, the fill ::-moz-progress-bar or ::-webkit-progress-value.
const BAR =
  'block h-1 w-full appearance-none overflow-hidden rounded-sm border-0 bg-zinc-200 dark:bg-zinc-800 ' +
  '[&::-webkit-progress-bar]:bg-zinc-200 dark:[&::-webkit-progress-bar]:bg-zinc-800 ' +
  '[&::-webkit-progress-value]:bg-blue-600 dark:[&::-webkit-progress-value]:bg-blue-500 ' +
  '[&::-moz-progress-bar]:bg-blue-600 dark:[&::-moz-progress-bar]:bg-blue-500 ' +
  '[&::-webkit-progress-value]:transition-[width] [&::-webkit-progress-value]:duration-300 ' +
  'motion-reduce:[&::-webkit-progress-value]:transition-none';

/**
 * A thin bar whose fill transition is the only motion in the UI. Always determinate: a
 * missing total renders empty rather than as the browser's animated indeterminate bar.
 * `label` is its accessible name: what is in progress (a bar alone says only a percentage).
 */
export function ProgressBar({ value, max, label }: Readonly<{ value: number; max: number; label: string }>): ReactElement {
  const total = max > 0 ? max : 1;
  const done = Number.isFinite(value) ? Math.min(Math.max(value, 0), total) : 0;
  return <progress value={done} max={total} aria-label={label} className={BAR} />;
}
