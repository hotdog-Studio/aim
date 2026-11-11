import type { AimEvent, JobView } from '@aim/core/events';
import { Bus } from './bus.ts';

function job(id: number, filesDone: number): JobView {
  return { id, files_done: filesDone } as unknown as JobView;
}

function collect(bus: Bus): AimEvent[] {
  const seen: AimEvent[] = [];
  bus.on((e) => seen.push(e));
  return seen;
}

function filesDone(e: AimEvent | undefined): number | undefined {
  return e && e.type === 'job'
    ? (e.job as unknown as { files_done: number }).files_done
    : undefined;
}

describe('Bus', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('throttles 20 progress calls in 1s to at most 3 events, last is final', () => {
    const bus = new Bus();
    const seen = collect(bus);
    for (let i = 1; i <= 20; i++) {
      bus.emitProgress(job(1, i));
      vi.advanceTimersByTime(50);
    }
    vi.advanceTimersByTime(600);
    expect(seen.length).toBeLessThanOrEqual(3);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(filesDone(seen[0])).toBe(1);
    expect(filesDone(seen[seen.length - 1])).toBe(20);
  });

  it('emits the first progress immediately and a call after the interval immediately again', () => {
    const bus = new Bus();
    const seen = collect(bus);
    bus.emitProgress(job(1, 1));
    expect(seen).toHaveLength(1);
    vi.advanceTimersByTime(500);
    bus.emitProgress(job(1, 2));
    expect(seen).toHaveLength(2);
  });

  it('throttles jobs independently', () => {
    const bus = new Bus();
    const seen = collect(bus);
    bus.emitProgress(job(1, 1));
    bus.emitProgress(job(2, 1));
    expect(seen).toHaveLength(2);
    bus.emitProgress(job(1, 2));
    bus.emitProgress(job(2, 2));
    expect(seen).toHaveLength(2);
    vi.advanceTimersByTime(500);
    expect(seen).toHaveLength(4);
  });

  it('never throttles emit of job events', () => {
    const bus = new Bus();
    const seen = collect(bus);
    for (let i = 0; i < 5; i++) bus.emit({ type: 'job', job: job(1, i) });
    expect(seen).toHaveLength(5);
  });

  it('a job event cancels the pending progress flush, so it arrives last', () => {
    const bus = new Bus();
    const seen = collect(bus);
    bus.emitProgress(job(1, 1));
    bus.emitProgress(job(1, 2));
    bus.emitProgress(job(1, 3));
    bus.emit({ type: 'job', job: job(1, 99) });
    vi.advanceTimersByTime(2000);
    expect(seen.map(filesDone)).toEqual([1, 99]);
  });

  it('progress after a job event starts again with a leading edge', () => {
    const bus = new Bus();
    const seen = collect(bus);
    bus.emitProgress(job(1, 1));
    bus.emitProgress(job(1, 2));
    bus.emit({ type: 'job', job: job(1, 99) });
    bus.emitProgress(job(1, 100));
    expect(seen.map(filesDone)).toEqual([1, 99, 100]);
  });

  it('a job event leaves the throttle of other jobs alone', () => {
    const bus = new Bus();
    const seen = collect(bus);
    bus.emitProgress(job(1, 1));
    bus.emitProgress(job(1, 2));
    bus.emit({ type: 'job', job: job(2, 99) });
    vi.advanceTimersByTime(500);
    expect(seen.map(filesDone)).toEqual([1, 99, 2]);
  });

  it('log adds an ISO ts', () => {
    vi.setSystemTime(new Date('2026-01-02T03:04:05.000Z'));
    const bus = new Bus();
    const seen = collect(bus);
    bus.log(7, 'warn', 'hello');
    expect(seen).toEqual([
      { type: 'log', job_id: 7, ts: '2026-01-02T03:04:05.000Z', level: 'warn', line: 'hello' },
    ]);
  });

  it('unsubscribe stops delivery and updates listenerCount', () => {
    const bus = new Bus();
    const fn = vi.fn();
    const off = bus.on(fn);
    expect(bus.listenerCount()).toBe(1);
    bus.log(1, 'info', 'a');
    off();
    bus.log(1, 'info', 'b');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(bus.listenerCount()).toBe(0);
  });

  it('sends no trailing flush when the leading edge was the only progress', () => {
    const bus = new Bus();
    const seen = collect(bus);
    bus.emitProgress(job(1, 1));
    vi.advanceTimersByTime(5000);
    expect(seen.map(filesDone)).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the trailing flush carries the latest view, and a flush with nothing newer is not repeated', () => {
    const bus = new Bus();
    const seen = collect(bus);
    bus.emitProgress(job(1, 1));
    bus.emitProgress(job(1, 2));
    bus.emitProgress(job(1, 3));
    vi.advanceTimersByTime(500);
    expect(seen.map(filesDone)).toEqual([1, 3]);
    vi.advanceTimersByTime(5000);
    expect(seen.map(filesDone)).toEqual([1, 3]);
  });

  it('a listener removed during delivery still gets that event, and one added during it waits for the next', () => {
    const bus = new Bus();
    const calls: string[] = [];
    let offSecond = (): void => {};
    bus.on(() => {
      calls.push('first');
      offSecond();
      bus.on(() => calls.push('late'));
    });
    offSecond = bus.on(() => calls.push('second'));
    bus.log(1, 'info', 'one');
    expect(calls).toEqual(['first', 'second']);
    calls.length = 0;
    bus.log(1, 'info', 'two');
    expect(calls).toEqual(['first', 'late']);
  });

  it('a throwing listener does not block the others', () => {
    const bus = new Bus();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    bus.on(() => {
      throw new Error('boom');
    });
    const second = vi.fn();
    bus.on(second);
    bus.log(1, 'info', 'x');
    expect(second).toHaveBeenCalledTimes(1);
    expect(err).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });
});
