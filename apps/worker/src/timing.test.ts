import { trueWithin } from './timing.ts';

describe('trueWithin', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is the wait's answer when it comes in time", async () => {
    expect(await trueWithin(Promise.resolve(true), 1000)).toBe(true);
    expect(await trueWithin(Promise.resolve(false), 1000)).toBe(false);
  });

  it('is false when the wait has not answered by then, and leaves no timer behind', async () => {
    vi.useFakeTimers();
    const answer = trueWithin(new Promise<boolean>(() => {}), 1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await answer).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears its timer when the wait answers first', async () => {
    vi.useFakeTimers();
    await trueWithin(Promise.resolve(true), 1000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is false when the wait rejects', async () => {
    expect(await trueWithin(Promise.reject(new Error('hung share')), 1000)).toBe(false);
  });
});
