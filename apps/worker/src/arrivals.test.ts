import { Arrivals, asCompleted } from './arrivals.ts';

/** A promise and the functions that settle it. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Arrivals', () => {
  it('hands values out in the order they were pushed, to a take() made before or after the push', async () => {
    const arrivals = new Arrivals<string>();
    arrivals.push('a');
    const first = arrivals.take();
    const second = arrivals.take();
    const third = arrivals.take();
    arrivals.push('b');
    arrivals.push('c');
    arrivals.push('d');

    expect(await Promise.all([first, second, third, arrivals.take()])).toEqual(['a', 'b', 'c', 'd']);
  });

  it('keeps a pushed undefined as a value', async () => {
    const arrivals = new Arrivals<string | undefined>();
    arrivals.push(undefined);
    arrivals.push('x');
    expect([await arrivals.take(), await arrivals.take()]).toEqual([undefined, 'x']);
  });
});

describe('asCompleted', () => {
  it('yields each value as its promise settles, fastest first', async () => {
    const [a, b, c] = [deferred<string>(), deferred<string>(), deferred<string>()];
    const seen: string[] = [];
    const done = (async () => {
      for await (const value of asCompleted([a.promise, b.promise, c.promise])) seen.push(value);
    })();

    c.resolve('c');
    a.resolve('a');
    await new Promise((resolve) => setImmediate(resolve));
    b.resolve('b');
    await done;

    expect(seen).toEqual(['c', 'a', 'b']);
  });

  it('throws a rejection in its turn, after the values that settled before it', async () => {
    const [a, b, c] = [deferred<string>(), deferred<string>(), deferred<string>()];
    const seen: string[] = [];
    const done = (async () => {
      for await (const value of asCompleted([b.promise, a.promise, c.promise])) seen.push(value);
    })();

    a.resolve('a');
    await new Promise((resolve) => setImmediate(resolve));
    b.reject(new Error('boom'));
    c.resolve('c');

    await expect(done).rejects.toThrow('boom');
    expect(seen).toEqual(['a']);
  });

  it('ends at once for no promises', async () => {
    const seen: unknown[] = [];
    for await (const value of asCompleted([])) seen.push(value);
    expect(seen).toEqual([]);
  });
});
