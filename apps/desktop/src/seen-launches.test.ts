// The ids of the launches a running AIM has been told of: the same launch asks again every 500 ms while it waits, and the window is raised for the first ask only.
import { describe, expect, it } from 'vitest';
import { MAX_SEEN_LAUNCHES, SEEN_LAUNCH_MS, createSeenLaunches } from './seen-launches.ts';

const ID = '123e4567-e89b-42d3-a456-426614174000';
const OTHER = '9b2f0c1e-5d7a-4c11-8f3e-0a1b2c3d4e5f';

describe('createSeenLaunches', () => {
  it('says first for an id it has not seen, and not first for the same id again', () => {
    const seen = createSeenLaunches(() => 1_000);
    expect(seen.first(ID)).toBe(true);
    expect(seen.first(ID)).toBe(false);
    expect(seen.first(ID)).toBe(false);
  });

  it('keeps each id apart', () => {
    const seen = createSeenLaunches(() => 1_000);
    expect(seen.first(ID)).toBe(true);
    expect(seen.first(OTHER)).toBe(true);
    expect(seen.first(OTHER)).toBe(false);
  });

  it('remembers an id for a minute and forgets it after (on the clock it is given)', () => {
    let now = 5_000;
    const seen = createSeenLaunches(() => now);
    expect(seen.first(ID)).toBe(true);
    now += SEEN_LAUNCH_MS - 1;
    expect(seen.first(ID)).toBe(false);
    now += 2;
    expect(seen.first(ID)).toBe(true);
  });

  it('does not extend the minute by being asked again: it counts from the first time', () => {
    let now = 5_000;
    const seen = createSeenLaunches(() => now);
    seen.first(ID);
    now += SEEN_LAUNCH_MS - 10;
    seen.first(ID);
    now += 20;
    expect(seen.first(ID)).toBe(true);
  });

  it('keeps at most MAX_SEEN_LAUNCHES ids at once, the oldest dropped first, however fast they come', () => {
    const seen = createSeenLaunches(() => 1_000);
    const idOf = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    for (let n = 0; n < MAX_SEEN_LAUNCHES + 40; n++) expect(seen.first(idOf(n))).toBe(true);
    expect(seen.size()).toBe(MAX_SEEN_LAUNCHES);
    expect(seen.first(idOf(MAX_SEEN_LAUNCHES + 39))).toBe(false);
    expect(seen.first(idOf(0))).toBe(true);
  });

  it('does not grow without bound: ids older than the minute are dropped as new ones come', () => {
    let now = 0;
    const seen = createSeenLaunches(() => now);
    for (let n = 0; n < 50; n++) {
      now += 10_000;
      seen.first(`00000000-0000-4000-8000-${String(n).padStart(12, '0')}`);
    }
    expect(seen.size()).toBeLessThanOrEqual(Math.ceil(SEEN_LAUNCH_MS / 10_000) + 1);
  });
});
