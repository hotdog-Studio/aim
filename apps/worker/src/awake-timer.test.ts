import { describe, expect, it } from 'vitest';
import { AWAKE_SLICE_MS, afterAwake } from './awake-timer.ts';

/** A one-shot timer that holds what was scheduled and runs it only when a test says so. */
function heldTimer() {
  const scheduled: Array<{ fn: () => void; ms: number; what: string; live: boolean }> = [];
  return {
    scheduled,
    timer: (fn: () => void, ms: number, what: string) => {
      const entry = { fn, ms, what, live: true };
      scheduled.push(entry);
      return () => {
        entry.live = false;
      };
    },
    /** Runs the slice that is waiting, as the real timer does once it is due (or at a wake, long after). */
    fireNext: (): void => {
      const entry = scheduled.find((s) => s.live);
      if (entry === undefined) throw new Error('no slice is waiting');
      entry.live = false;
      entry.fn();
    },
  };
}

describe('afterAwake', () => {
  it('waits one slice at a time, and runs the function once the slices have added up to the whole time', () => {
    const held = heldTimer();
    let ran = 0;
    afterAwake(held.timer, () => ran++, 12_000, 'the work', 5000);
    held.fireNext();
    held.fireNext();
    expect([ran, held.scheduled.map((s) => s.ms)]).toEqual([0, [5000, 5000, 2000]]);
    held.fireNext();
    expect([ran, held.scheduled.filter((s) => s.live).length]).toEqual([1, 0]);
  });

  it('counts a slice that ended long after its time as the slice it was, so a sleep costs one slice', () => {
    const held = heldTimer();
    let ran = 0;
    afterAwake(held.timer, () => ran++, 90_000, 'the work');
    // The PC slept for hours inside the first slice: its timer fires at the wake, and that is all.
    held.fireNext();
    expect([ran, held.scheduled.filter((s) => s.live).map((s) => s.ms)]).toEqual([0, [AWAKE_SLICE_MS]]);
  });

  it('names every slice with the same words', () => {
    const held = heldTimer();
    afterAwake(held.timer, () => undefined, 7000, 'the poll of a reader', 5000);
    held.fireNext();
    expect(held.scheduled.map((s) => s.what)).toEqual(['the poll of a reader', 'the poll of a reader']);
  });

  it('runs a function whose time is no more than nothing after one timer run', () => {
    const held = heldTimer();
    let ran = 0;
    afterAwake(held.timer, () => ran++, 0, 'the work');
    held.fireNext();
    expect(ran).toBe(1);
  });

  it('is cancelled for good by the function it returned, even for a slice that was already queued to run', () => {
    const held = heldTimer();
    let ran = 0;
    const cancel = afterAwake(held.timer, () => ran++, 6000, 'the work', 5000);
    const queued = held.scheduled[0]!;
    held.fireNext();
    cancel();
    queued.fn();
    held.scheduled.at(-1)?.fn();
    expect([ran, held.scheduled.filter((s) => s.live).length]).toEqual([0, 0]);
  });
});
