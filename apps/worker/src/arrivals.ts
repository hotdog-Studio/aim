/**
 * Values in the order they arrive; `take()` waits for the next one. Each value costs O(1), where
 * racing every pending promise again on each yield costs O(n).
 */
export class Arrivals<T> {
  private readonly ready: T[] = [];
  private readonly waiting: Array<(value: T) => void> = [];

  push(value: T): void {
    const taker = this.waiting.shift();
    if (taker === undefined) this.ready.push(value);
    else taker(value);
  }

  take(): Promise<T> {
    if (this.ready.length === 0) return new Promise((resolve) => this.waiting.push(resolve));
    return Promise.resolve(this.ready.shift() as T);
  }
}

/** Yields each promise's value as it settles, fastest first; a rejection is thrown in its turn. */
export async function* asCompleted<T>(promises: ReadonlyArray<Promise<T>>): AsyncGenerator<T> {
  const arrivals = new Arrivals<Promise<T>>();
  for (const p of promises) {
    const arrive = (): void => arrivals.push(p);
    p.then(arrive, arrive);
  }
  // A settled promise is handed out as is: yield awaits it, so its value or its rejection comes through.
  for (let left = promises.length; left > 0; left--) yield arrivals.take();
}
