/**
 * The receive's output, read once: `push` hands a result to a waiting `next()` or keeps it, and
 * `close` ends the iteration once what was kept has been read. A reader that stops early
 * (`return`) calls `onReturn`. No loop awaits here: each `next()` is answered when a result comes.
 */
export class Outbox<T> implements AsyncIterable<T>, AsyncIterator<T, undefined> {
  private readonly items: T[] = [];
  private readonly takers: Array<(result: IteratorResult<T, undefined>) => void> = [];
  private readonly onReturn: () => void;
  private closed = false;

  constructor(onReturn: () => void) {
    this.onReturn = onReturn;
  }

  push(item: T): void {
    if (this.closed) return;
    const taker = this.takers.shift();
    if (taker === undefined) this.items.push(item);
    else taker({ value: item, done: false });
  }

  close(): void {
    this.closed = true;
    for (const taker of this.takers.splice(0)) taker({ value: undefined, done: true });
  }

  next(): Promise<IteratorResult<T, undefined>> {
    if (this.items.length > 0) return Promise.resolve({ value: this.items.shift() as T, done: false });
    if (this.closed) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve) => {
      this.takers.push(resolve);
    });
  }

  return(): Promise<IteratorResult<T, undefined>> {
    this.items.length = 0;
    this.close();
    this.onReturn();
    return Promise.resolve({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): this {
    return this;
  }
}
