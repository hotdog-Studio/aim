// Keeping the computer awake while an import runs: one request to the system at a time, taken when it is wanted and let go when it is not. The system's own
// calls come in as plain functions, so nothing here loads Electron.
import { describe, expect, it, vi } from 'vitest';
import { createKeepAwake } from './keep-awake.ts';

function setup(options: { startThrows?: unknown; stopThrows?: boolean } = {}) {
  let nextId = 41;
  let refuse = options.startThrows !== undefined;
  const start = vi.fn<() => number>(() => {
    if (refuse) throw options.startThrows;
    nextId += 1;
    return nextId;
  });
  const stop = vi.fn<(id: number) => void>(() => {
    if (options.stopThrows === true) throw new Error('the system lost it');
  });
  const lines: string[] = [];
  const awake = createKeepAwake({ start, stop, log: (line) => void lines.push(line) });
  return { awake, start, stop, lines, accept: () => void (refuse = false) };
}

describe('the keep-awake request', () => {
  it('starts one request when it is wanted, and a second ask for it starts no other', () => {
    const { awake, start, lines } = setup();
    awake.set(true);
    awake.set(true);
    expect(start).toHaveBeenCalledTimes(1);
    expect(lines).toEqual(['keep awake: on while an import runs']);
  });

  it('stops the request it holds, by its id, when it is not wanted any more', () => {
    const { awake, stop, lines } = setup();
    awake.set(true);
    awake.set(false);
    expect(stop).toHaveBeenCalledExactlyOnceWith(42);
    expect(lines).toEqual(['keep awake: on while an import runs', 'keep awake: off']);
  });

  it('takes a new request when it is wanted again after it was let go', () => {
    const { awake, start, stop } = setup();
    awake.set(true);
    awake.set(false);
    awake.set(true);
    expect(start).toHaveBeenCalledTimes(2);
    awake.release();
    expect(stop.mock.calls).toEqual([[42], [43]]);
  });

  it('lets go of the request it holds on release, once', () => {
    const { awake, stop, lines } = setup();
    awake.set(true);
    awake.release();
    awake.release();
    expect(stop).toHaveBeenCalledExactlyOnceWith(42);
    expect(lines).toEqual(['keep awake: on while an import runs', 'keep awake: off']);
  });

  it('stops nothing, and says nothing, when none is held', () => {
    const { awake, stop, lines } = setup();
    awake.release();
    awake.set(false);
    expect(stop).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it('logs a start the system refuses once, with its reason, and counts it as none held', () => {
    const { awake, stop, start, lines } = setup({ startThrows: new Error('no power service') });
    awake.set(true);
    awake.set(true);
    awake.set(true);
    expect(start).toHaveBeenCalledTimes(3);
    expect(lines).toEqual(['keep awake: the system refused the request (no power service)']);
    awake.set(false);
    awake.release();
    expect(stop).not.toHaveBeenCalled();
    expect(lines).toHaveLength(1);
  });

  it('tries again at the next ask after a refusal, and starts when the system accepts', () => {
    const { awake, start, accept, lines } = setup({ startThrows: new Error('busy') });
    awake.set(true);
    accept();
    awake.set(true);
    expect(start).toHaveBeenCalledTimes(2);
    expect(lines).toEqual(['keep awake: the system refused the request (busy)', 'keep awake: on while an import runs']);
    awake.set(true);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('says a refusal again for a new import, but not for each step of one', () => {
    const { awake, lines } = setup({ startThrows: 'no service' });
    awake.set(true);
    awake.set(true);
    awake.set(false);
    awake.set(true);
    expect(lines).toEqual(['keep awake: the system refused the request (no service)', 'keep awake: the system refused the request (no service)']);
  });

  it('counts a request that could not be stopped as let go, and says so', () => {
    const { awake, stop, start, lines } = setup({ stopThrows: true });
    awake.set(true);
    awake.set(false);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(lines).toEqual(['keep awake: on while an import runs', 'keep awake: could not stop the request (the system lost it)', 'keep awake: off']);
    awake.set(true);
    expect(start).toHaveBeenCalledTimes(2);
  });
});
