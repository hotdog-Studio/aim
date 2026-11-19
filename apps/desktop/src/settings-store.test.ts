import { describe, expect, it, vi } from 'vitest';
import { createSettingsStore } from './settings-store.ts';
import { DEFAULT_SETTINGS } from './settings.ts';
import type { DesktopSettings } from './settings.ts';

/** A settings file in memory whose reads and writes the test can hold back or break. */
function fileOf(start: DesktopSettings = { ...DEFAULT_SETTINGS }) {
  let stored = start;
  const gates: Array<PromiseWithResolvers<void>> = [];
  const state = { gateWrites: false, readError: undefined as Error | undefined, writeError: undefined as Error | undefined };
  const read = vi.fn(() => (state.readError === undefined ? Promise.resolve({ ...stored }) : Promise.reject(state.readError)));
  const write = vi.fn(async (next: DesktopSettings) => {
    if (state.gateWrites) {
      const gate = Promise.withResolvers<void>();
      gates.push(gate);
      await gate.promise;
    }
    // A broken write breaks once: the change after it is a new try.
    const broken = state.writeError;
    state.writeError = undefined;
    if (broken !== undefined) throw broken;
    stored = { ...next };
  });
  return { read, write, state, file: () => ({ ...stored }), release: () => gates.shift()?.resolve(), held: () => gates.length };
}

const flush = async (): Promise<void> => {
  for (let round = 0; round < 5; round++) await new Promise<void>((resolve) => setImmediate(resolve));
};

function storeOver(start?: DesktopSettings) {
  const f = fileOf(start);
  const adopted = vi.fn();
  const saved = vi.fn<(next: DesktopSettings, previous: DesktopSettings | undefined) => void | Promise<void>>();
  const log = vi.fn();
  const store = createSettingsStore({ read: f.read, write: f.write, adopted, saved, log });
  return { ...f, store, adopted, saved, log };
}

describe('reading', () => {
  it('gives the file\'s document, remembers it and says it was adopted, with nothing before it the first time', async () => {
    const s = storeOver({ ...DEFAULT_SETTINGS, otherDevices: true });
    expect(s.store.current()).toBeUndefined();
    await expect(s.store.read()).resolves.toEqual({ ...DEFAULT_SETTINGS, otherDevices: true });
    expect(s.store.current()).toEqual({ ...DEFAULT_SETTINGS, otherDevices: true });
    expect(s.adopted).toHaveBeenCalledExactlyOnceWith({ ...DEFAULT_SETTINGS, otherDevices: true }, undefined);
  });

  it('a read that fails throws what the file gave and remembers nothing', async () => {
    const s = storeOver();
    s.state.readError = new Error('held by a scanner');
    await expect(s.store.read()).rejects.toThrow('held by a scanner');
    expect(s.store.current()).toBeUndefined();
    expect(s.adopted).not.toHaveBeenCalled();
  });
});

describe('a read is one step of the same chain', () => {
  it('a read that was opened before a write but ends after it does not put an older document over the write', async () => {
    const f = fileOf();
    const held = Promise.withResolvers<void>();
    let first = true;
    // The first read finds the old document and is slow to come back; every later one is quick.
    const read = vi.fn(async () => {
      const found = { ...f.file() };
      if (first) {
        first = false;
        await held.promise;
      }
      return found;
    });
    const saved = vi.fn<(next: DesktopSettings, previous: DesktopSettings | undefined) => void | Promise<void>>();
    const store = createSettingsStore({ read, write: f.write, saved, log: vi.fn() });
    const reading = store.read();
    const writing = store.update({ startAtSignIn: true });
    await flush();
    held.resolve();
    await Promise.all([reading, writing]);
    expect(f.file().startAtSignIn).toBe(true);
    expect(store.current()?.startAtSignIn).toBe(true);
    // The hook of the write was told the document the read had remembered, never an older one.
    expect(saved).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ startAtSignIn: true }), expect.objectContaining({ startAtSignIn: false }));
  });

  it('a read waits for the change before it and answers with what that change wrote', async () => {
    const s = storeOver();
    s.state.gateWrites = true;
    const writing = s.store.update({ otherDevices: true });
    await flush();
    const reading = s.store.read();
    await flush();
    expect(s.read).toHaveBeenCalledTimes(1);
    s.release();
    await writing;
    await expect(reading).resolves.toMatchObject({ otherDevices: true });
    expect(s.store.current()?.otherDevices).toBe(true);
  });

  it('a failed read does not stop the change after it', async () => {
    const s = storeOver();
    s.state.readError = new Error('held by a scanner');
    const reading = s.store.read().catch((error: unknown) => error);
    await flush();
    s.state.readError = undefined;
    await expect(s.store.update({ otherDevices: true })).resolves.toMatchObject({ otherDevices: true });
    expect(await reading).toBeInstanceOf(Error);
  });
});

describe('update: read, merge, write, as one step', () => {
  it('merges the patch into the file as it is NOW, writes the whole document, remembers it and answers with it', async () => {
    const s = storeOver({ ...DEFAULT_SETTINGS, otherDevices: true, webPort: 8100, workerPort: 8101 });
    const next = await s.store.update({ startAtSignIn: true });
    expect(next).toEqual({ ...DEFAULT_SETTINGS, otherDevices: true, webPort: 8100, workerPort: 8101, startAtSignIn: true });
    expect(s.file()).toEqual(next);
    expect(s.write).toHaveBeenCalledExactlyOnceWith(next);
    expect(s.store.current()).toEqual(next);
  });

  it('tells the hook the document written and the one known before it (none before the first read or write)', async () => {
    const s = storeOver();
    await s.store.update({ openOnCard: false });
    expect(s.saved).toHaveBeenLastCalledWith({ ...DEFAULT_SETTINGS, openOnCard: false }, undefined);
    await s.store.update({ startAtSignIn: true });
    expect(s.saved).toHaveBeenLastCalledWith({ ...DEFAULT_SETTINGS, openOnCard: false, startAtSignIn: true }, { ...DEFAULT_SETTINGS, openOnCard: false });
    expect(s.adopted).toHaveBeenCalledTimes(2);
  });

  it('two changes made together are applied one after the other: the second reads only after the first has been written, and both are in the file', async () => {
    const s = storeOver();
    s.state.gateWrites = true;
    const first = s.store.update({ otherDevices: true });
    const second = s.store.update({ openOnCard: false });
    await flush();
    expect(s.held()).toBe(1);
    expect(s.read).toHaveBeenCalledTimes(1);
    s.release();
    await flush();
    expect(s.read).toHaveBeenCalledTimes(2);
    s.release();
    await expect(first).resolves.toEqual({ ...DEFAULT_SETTINGS, otherDevices: true });
    await expect(second).resolves.toEqual({ ...DEFAULT_SETTINGS, otherDevices: true, openOnCard: false });
    expect(s.file()).toEqual({ ...DEFAULT_SETTINGS, otherDevices: true, openOnCard: false });
  });

  it('a change that fails writes nothing, tells nobody it was saved, is thrown to its caller, and does not block the next one', async () => {
    const s = storeOver();
    s.state.writeError = new Error('disk full');
    const failed = s.store.update({ otherDevices: true });
    const next = s.store.update({ openOnCard: false });
    await expect(failed).rejects.toThrow('disk full');
    await expect(next).resolves.toEqual({ ...DEFAULT_SETTINGS, openOnCard: false });
    expect(s.saved).toHaveBeenCalledTimes(1);
    expect(s.store.current()).toEqual({ ...DEFAULT_SETTINGS, openOnCard: false });
  });

  it('a file that cannot be read fails the change before anything is written', async () => {
    const s = storeOver();
    s.state.readError = new Error('held by a scanner');
    await expect(s.store.update({ otherDevices: true })).rejects.toThrow('held by a scanner');
    expect(s.write).not.toHaveBeenCalled();
    expect(s.saved).not.toHaveBeenCalled();
  });
});

describe('the hook', () => {
  it('a hook that throws is logged and does not undo or fail the write', async () => {
    const s = storeOver();
    const failure = new Error('the start entry could not be made');
    s.saved.mockImplementation(() => {
      throw failure;
    });
    await expect(s.store.update({ startAtSignIn: true })).resolves.toMatchObject({ startAtSignIn: true });
    expect(s.file().startAtSignIn).toBe(true);
    expect(s.log).toHaveBeenCalledExactlyOnceWith(failure);
  });

  it('a hook that returns a rejected promise is logged the same way, and the write does not wait for it', async () => {
    const s = storeOver();
    const failure = new Error('the registry refused');
    s.saved.mockReturnValue(Promise.reject(failure));
    await expect(s.store.update({ startAtSignIn: true })).resolves.toMatchObject({ startAtSignIn: true });
    await flush();
    expect(s.log).toHaveBeenCalledExactlyOnceWith(failure);
  });

  it('a listener of the remembered document that throws is logged too, and the write stands', async () => {
    const s = storeOver();
    const failure = new Error('no menu');
    s.adopted.mockImplementation(() => {
      throw failure;
    });
    await expect(s.store.update({ otherDevices: true })).resolves.toMatchObject({ otherDevices: true });
    expect(s.log).toHaveBeenCalledWith(failure);
  });

  it('a change made from inside the hook queues behind the one that called it: it cannot wait for itself', async () => {
    const s = storeOver();
    // The hook of a switch that could not be made real writes the switch back.
    s.saved.mockImplementation(async (next) => {
      if (next.startAtSignIn) await s.store.update({ startAtSignIn: false });
    });
    await expect(s.store.update({ startAtSignIn: true })).resolves.toMatchObject({ startAtSignIn: true });
    await flush();
    expect(s.file().startAtSignIn).toBe(false);
    expect(s.saved).toHaveBeenCalledTimes(2);
    expect(s.saved).toHaveBeenLastCalledWith(expect.objectContaining({ startAtSignIn: false }), expect.objectContaining({ startAtSignIn: true }));
  });

  it('works with no hook and no listener', async () => {
    const f = fileOf();
    const store = createSettingsStore({ read: f.read, write: f.write, log: vi.fn() });
    await expect(store.update({ otherDevices: true })).resolves.toMatchObject({ otherDevices: true });
  });
});
