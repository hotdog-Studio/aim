import { describe, expect, it } from 'vitest';
import { LoginRateLimiter, loginLimiter } from './rate-limit.ts';

const MIN = 60_000;

function make() {
  let t = 1_000_000;
  const limiter = new LoginRateLimiter(5, 15 * MIN, () => t);
  return {
    limiter,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe('LoginRateLimiter', () => {
  it('allows 5 failures, blocks on the 6th, and unblocks after the window', () => {
    const { limiter, advance } = make();
    for (let i = 0; i < 5; i++) limiter.fail('1.1.1.1');
    expect(limiter.blocked('1.1.1.1')).toBe(false);
    limiter.fail('1.1.1.1');
    expect(limiter.blocked('1.1.1.1')).toBe(true);
    advance(15 * MIN + 1);
    expect(limiter.blocked('1.1.1.1')).toBe(false);
  });

  it('tracks each ip separately', () => {
    const { limiter } = make();
    for (let i = 0; i < 6; i++) limiter.fail('a');
    expect(limiter.blocked('a')).toBe(true);
    expect(limiter.blocked('b')).toBe(false);
  });

  it('retryAfterMs is the time until the count drops back to max', () => {
    const { limiter, advance } = make();
    expect(limiter.retryAfterMs('a')).toBe(0);
    for (let i = 0; i < 5; i++) {
      limiter.fail('a');
      advance(MIN);
    }
    expect(limiter.retryAfterMs('a')).toBe(0);
    limiter.fail('a'); // the first failure is 5 min old, the sixth is fresh
    expect(limiter.retryAfterMs('a')).toBe(10 * MIN);
    advance(10 * MIN);
    expect(limiter.blocked('a')).toBe(false);
  });

  it('reset forgets the ip', () => {
    const { limiter } = make();
    for (let i = 0; i < 6; i++) limiter.fail('a');
    limiter.reset('a');
    expect(limiter.blocked('a')).toBe(false);
    expect(limiter.retryAfterMs('a')).toBe(0);
  });

  it('clear forgets every ip', () => {
    const { limiter } = make();
    for (let i = 0; i < 6; i++) {
      limiter.fail('a');
      limiter.fail('b');
    }
    limiter.clear();
    expect(limiter.tracked).toBe(0);
    expect(limiter.blocked('a')).toBe(false);
    expect(limiter.blocked('b')).toBe(false);
  });

  it('undo takes back only the most recent failure, and is a no-op for a key with none', () => {
    let t = 0;
    const limiter = new LoginRateLimiter(1, 15 * MIN, () => t);
    limiter.undo('a');
    expect(limiter.blocked('a')).toBe(false);
    limiter.fail('a');
    t += 10 * MIN;
    limiter.fail('a');
    expect(limiter.blocked('a')).toBe(true);
    limiter.undo('a');
    expect(limiter.blocked('a')).toBe(false);
    limiter.fail('a');
    // The failure left is the first (t = 0), so the block lifts 5 min on, not 15.
    expect(limiter.retryAfterMs('a')).toBe(5 * MIN);
    limiter.undo('a');
    limiter.undo('a');
    expect(limiter.retryAfterMs('a')).toBe(0);
    limiter.fail('a');
    limiter.fail('a');
    expect(limiter.blocked('a')).toBe(true); // the emptied key counts afresh
  });

  it('forgets an ip once its last failure leaves the window: a later failure sweeps the idle ones', () => {
    const { limiter, advance } = make();
    for (let i = 0; i < 100; i++) limiter.fail(`10.0.0.${i}`);
    expect(limiter.tracked).toBe(100);
    advance(10 * MIN);
    limiter.fail('a'); // the hundred are still inside the window
    expect(limiter.tracked).toBe(101);
    advance(5 * MIN + 1);
    limiter.fail('b'); // the hundred have aged out; a is 5 min old
    expect(limiter.tracked).toBe(2);
    expect(limiter.blocked('10.0.0.1')).toBe(false);
    advance(15 * MIN);
    limiter.fail('c');
    expect(limiter.tracked).toBe(1);
  });

  it('sweeps at most once a window, so a burst of failures never walks every ip each time', () => {
    const half = 7.5 * MIN;
    const { limiter, advance } = make();
    limiter.fail('p');
    advance(half);
    limiter.fail('q');
    advance(half + 1);
    limiter.fail('r'); // a window since the start: sweeps p
    expect(limiter.tracked).toBe(2);
    advance(half);
    limiter.fail('s'); // q has aged out, but the last sweep was half a window ago
    expect(limiter.tracked).toBe(3);
    advance(half);
    limiter.fail('t'); // a window since the last sweep: q and r go
    expect(limiter.tracked).toBe(2);
  });

  it('exports a default singleton', () => {
    expect(loginLimiter).toBeInstanceOf(LoginRateLimiter);
    expect(loginLimiter.blocked('singleton-test')).toBe(false);
  });
});
