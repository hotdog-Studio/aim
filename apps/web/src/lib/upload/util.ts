/** Small helpers the engine and the modules split from it share (Task 127b): each is defined here once. */

/** A `catch` handler that does nothing and answers undefined. */
export const ignore = (): undefined => undefined;

/** The sum of `values`. */
export const sumOf = (values: Iterable<number>): number => [...values].reduce((sum, v) => sum + v, 0);

/** "1 file" or "N files". */
export const filesWord = (k: number): string => (k === 1 ? '1 file' : `${k} files`);

/** Resolves after `ms`. */
export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
