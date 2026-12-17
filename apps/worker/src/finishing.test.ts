import { FINISHING_EVERY_MS, FINISHING_QUIET_MS as QUIET_MS, FlightBoard, finishingReporter, finishingSender, quietFor } from './finishing.ts';
import type { FinishingReport } from './finishing.ts';

describe('FlightBoard: what the stop reports while the jobs finish their files (D154)', () => {
  it('says nothing is in flight when no job has a file', () => {
    expect(new FlightBoard().report()).toEqual({ file: '', bytesDone: 0, bytesTotal: null, files: 0 });
  });

  it('is the file of the one running job, by its base name, with the bytes of that file', () => {
    const board = new FlightBoard();
    board.track(1, () => [{ file: 'DCIM/100X/CLIP0001.MP4', bytesDone: 2_000, bytesTotal: 8_000 }]);
    expect(board.report()).toEqual({ file: 'CLIP0001.MP4', bytesDone: 2_000, bytesTotal: 8_000, files: 1 });
  });

  it('takes the base name of a Windows path as well', () => {
    const board = new FlightBoard();
    board.track(1, () => [{ file: String.raw`DCIM\100X\CLIP0001.MP4`, bytesDone: 0, bytesTotal: null }]);
    expect(board.report().file).toBe('CLIP0001.MP4');
  });

  it('with two jobs it counts both files and names the one with the most bytes left; a file of unknown size has none left to count', () => {
    const board = new FlightBoard();
    board.track(1, () => [{ file: 'a.jpg', bytesDone: 90, bytesTotal: 100 }]);
    board.track(2, () => [{ file: 'big/b.mp4', bytesDone: 1_000, bytesTotal: 5_000 }]);
    board.track(3, () => [{ file: 'c.raw', bytesDone: 10, bytesTotal: null }]);
    expect(board.report()).toEqual({ file: 'b.mp4', bytesDone: 1_000, bytesTotal: 5_000, files: 3 });
  });

  it('one job sending several files at once counts them all and names the one with the most bytes left', () => {
    const board = new FlightBoard();
    board.track(1, () => [
      { file: 'a.jpg', bytesDone: 90, bytesTotal: 100 },
      { file: 'DCIM/big.mp4', bytesDone: 1_000, bytesTotal: 5_000 },
      { file: 'c.raw', bytesDone: 10, bytesTotal: null },
    ]);
    expect(board.report()).toEqual({ file: 'big.mp4', bytesDone: 1_000, bytesTotal: 5_000, files: 3 });
  });

  it('a job with no file yet (it is scanning) is running but has no file in flight', () => {
    const board = new FlightBoard();
    board.track(1, () => []);
    expect(board.report()).toEqual({ file: '', bytesDone: 0, bytesTotal: null, files: 0 });
  });

  it('forgets a job that has ended, and reads a job that throws as having no file', () => {
    const board = new FlightBoard();
    board.track(1, () => [{ file: 'a.jpg', bytesDone: 1, bytesTotal: 2 }]);
    board.track(2, () => {
      throw new Error('gone');
    });
    expect(board.report().files).toBe(1);
    board.untrack(1);
    expect(board.report().files).toBe(0);
  });
});

describe('finishingReporter: the worker says it is alive and finishing, about once a second', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const report: FinishingReport = { file: 'a.jpg', bytesDone: 1, bytesTotal: 2, files: 1 };

  it('sends at once on start, then every FINISHING_EVERY_MS, and not after stop', async () => {
    const sent: FinishingReport[] = [];
    const reporter = finishingReporter(() => report, (r) => sent.push(r));
    reporter.start();
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(FINISHING_EVERY_MS * 3);
    expect(sent).toHaveLength(4);
    reporter.stop();
    await vi.advanceTimersByTimeAsync(FINISHING_EVERY_MS * 3);
    expect(sent).toHaveLength(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is at least as often as the supervisor needs it (once in 5 s) and no more often than twice a second', () => {
    expect(FINISHING_EVERY_MS).toBeLessThanOrEqual(5000);
    expect(FINISHING_EVERY_MS).toBeGreaterThanOrEqual(500);
  });

  it('sends nothing while no file is in flight (files 0), and the stream goes on: the file that comes next is reported', async () => {
    const sent: FinishingReport[] = [];
    const none: FinishingReport = { file: '', bytesDone: 0, bytesTotal: null, files: 0 };
    let current = none;
    const reporter = finishingReporter(() => current, (r) => sent.push(r));
    reporter.start();
    await vi.advanceTimersByTimeAsync(FINISHING_EVERY_MS * 2);
    expect(sent).toEqual([]);
    current = report;
    await vi.advanceTimersByTimeAsync(FINISHING_EVERY_MS);
    expect(sent).toEqual([report]);
    reporter.stop();
  });

  it('a reporter stopped before it started never starts (Quit now came first): a later start does nothing', async () => {
    const sent: FinishingReport[] = [];
    const reporter = finishingReporter(() => report, (r) => sent.push(r));
    reporter.stop();
    reporter.start();
    await vi.advanceTimersByTimeAsync(FINISHING_EVERY_MS * 3);
    expect(sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starting twice sends one stream; a send that throws does not end it', async () => {
    let calls = 0;
    const reporter = finishingReporter(() => report, () => {
      calls += 1;
      throw new Error('channel closed');
    });
    reporter.start();
    reporter.start();
    await vi.advanceTimersByTimeAsync(FINISHING_EVERY_MS);
    expect(calls).toBe(2);
    reporter.stop();
  });
});

describe('finishingSender: the report as the message of the supervisor channel', () => {
  const report: FinishingReport = { file: 'a.jpg', bytesDone: 1, bytesTotal: 2, files: 1 };

  it('is the report with its type; the callback swallows a channel that has closed (no uncaught error)', () => {
    const sent: unknown[] = [];
    const callbacks: unknown[] = [];
    const send = finishingSender({
      send: (message: unknown, callback?: (error: Error | null) => void) => {
        sent.push(message);
        callbacks.push(callback);
        return true;
      },
    });
    send?.(report);
    expect(sent).toEqual([{ type: 'finishing', file: 'a.jpg', bytesDone: 1, bytesTotal: 2, files: 1 }]);
    expect(callbacks).toEqual([expect.any(Function)]);
    expect(() => (callbacks[0] as (error: Error) => void)(new Error('ERR_IPC_CHANNEL_CLOSED'))).not.toThrow();
  });

  it('is nothing for a process with no channel (started by hand, or in a test): there is nobody to tell', () => {
    expect(finishingSender({})).toBeUndefined();
  });
});

describe('quietFor: the worker ends a stop that has nothing to finish (D154)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The wait is over (resolved) or not, as far as the clock has gone. */
  async function endedAfter(ms: number, inFlight: () => number, quietMs = QUIET_MS): Promise<boolean> {
    const watch = quietFor(inFlight, quietMs);
    let ended = false;
    void watch.quiet.then(() => {
      ended = true;
    });
    await vi.advanceTimersByTimeAsync(ms);
    watch.stop();
    return ended;
  }

  it('ends once no file has been in flight for 30 s in a row, and not before', async () => {
    vi.useFakeTimers();
    expect(await endedAfter(29_000, () => 0)).toBe(false);
    expect(await endedAfter(30_000, () => 0)).toBe(true);
  });

  it('never ends while a file is in flight, however long', async () => {
    vi.useFakeTimers();
    expect(await endedAfter(60 * 60_000, () => 1)).toBe(false);
  });

  it('a file in flight starts the 30 s again: one that lands after 25 s leaves 30 s more', async () => {
    vi.useFakeTimers();
    let now = 0;
    const watch = quietFor(() => (now < 25_000 ? 1 : 0), QUIET_MS);
    let ended = false;
    void watch.quiet.then(() => {
      ended = true;
    });
    // A file in flight to second 25, then nothing: 30 quiet seconds after it, not 30 seconds after the stop.
    for (let t = 0; t < 54_000; t += 1000) {
      now = t;
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(ended).toBe(true);
    watch.stop();
  });

  it('a file seen again after 29 s of quiet starts the count over', async () => {
    vi.useFakeTimers();
    let flying = 0;
    const watch = quietFor(() => flying, QUIET_MS);
    let ended = false;
    void watch.quiet.then(() => {
      ended = true;
    });
    await vi.advanceTimersByTimeAsync(29_000);
    flying = 1;
    await vi.advanceTimersByTimeAsync(2000);
    flying = 0;
    await vi.advanceTimersByTimeAsync(29_000);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(ended).toBe(true);
    watch.stop();
  });

  it('after stop() it never ends', async () => {
    vi.useFakeTimers();
    const watch = quietFor(() => 0, QUIET_MS);
    let ended = false;
    void watch.quiet.then(() => {
      ended = true;
    });
    watch.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ended).toBe(false);
  });
});
