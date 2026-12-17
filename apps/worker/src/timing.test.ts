import { NO_TIME_LIMIT, trueWithin } from './timing.ts';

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

  it('with no time limit it is the wait itself and starts no timer, however long it takes', async () => {
    vi.useFakeTimers();
    let land!: (ok: boolean) => void;
    const answer = trueWithin(new Promise<boolean>((resolve) => (land = resolve)), NO_TIME_LIMIT);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(24 * 3_600_000);
    land(true);
    expect(await answer).toBe(true);
    expect(await trueWithin(Promise.reject(new Error('hung share')), NO_TIME_LIMIT)).toBe(false);
  });
});
