import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DirectoryHandle } from './entries.ts';
import { canKeepFolders, idbKeptFolders, pickDirectory } from './kept-folders.ts';
import type { KeptFolder } from './kept-folders.ts';

// The IndexedDB half of kept-folders.ts under vitest (R722). kept-folders.cy.tsx runs the real API in a
// browser, but Sonar never sees Cypress' coverage; this drives the same code through the `factory` seam
// with a small in-memory IDBFactory. It proves the store's logic only, not IndexedDB itself.

type Callback = (() => void) | null;

interface FakeRequest<T = unknown> {
  result: T;
  error: Error | null;
  onsuccess: Callback;
  onerror: Callback;
  onupgradeneeded?: Callback;
  onblocked?: Callback;
}

/** What the next calls do wrong; each knob is set by a case and read by the fake. */
interface Knobs {
  /** `open` fails: `onerror` fires, with `error` as the request's error (null leaves it empty). */
  openFails?: { error: Error | null };
  /** `open` is blocked: `onblocked` fires. */
  openBlocked?: boolean;
  /** A transaction ends in `onerror` or `onabort`, with this error (null leaves it empty). */
  transactionFails?: { how: 'error' | 'abort'; error: Error | null };
}

const later = (fn: () => void): void => {
  setTimeout(fn, 0);
};

const newRequest = <T>(result: T): FakeRequest<T> => ({ result, error: null, onsuccess: null, onerror: null });

/** One transaction: every request it holds settles on a later tick, then `oncomplete` (or the knob's failure) follows. */
class FakeTransaction {
  oncomplete: Callback = null;
  onerror: Callback = null;
  onabort: Callback = null;
  error: Error | null = null;
  private pending = 0;
  private finished = false;

  private readonly rows: Map<string, KeptFolder>;
  private readonly knobs: Knobs;

  constructor(rows: Map<string, KeptFolder>, knobs: Knobs) {
    this.rows = rows;
    this.knobs = knobs;
    later(() => {
      this.settle();
    });
  }

  objectStore(): unknown {
    return {
      getAll: () => this.queue(() => [...this.rows.values()]),
      get: (key: string) => this.queue(() => this.rows.get(key)),
      put: (record: KeptFolder) =>
        this.queue(() => {
          this.rows.set(record.id, record);
          return record.id;
        }),
      delete: (key: string) =>
        this.queue(() => {
          this.rows.delete(key);
          return undefined;
        }),
    };
  }

  private queue<T>(run: () => T): FakeRequest<T> {
    const request = newRequest<T>(undefined as T);
    this.pending += 1;
    later(() => {
      request.result = run();
      request.onsuccess?.(); // may queue more requests (touch's put), which count before this one settles
      this.pending -= 1;
      this.settle();
    });
    return request;
  }

  private settle(): void {
    if (this.pending > 0 || this.finished) return;
    this.finished = true;
    const failure = this.knobs.transactionFails;
    if (failure === undefined) {
      this.oncomplete?.();
      return;
    }
    this.error = failure.error;
    (failure.how === 'error' ? this.onerror : this.onabort)?.();
  }
}

/** A fake IDBFactory: databases by name, shared by every `open`, so a second `idbKeptFolders` on one fake sees the first's records. */
function fakeFactory() {
  const knobs: Knobs = {};
  const rows = new Map<string, KeptFolder>();
  const created: { store: string; options: unknown }[] = [];
  let opens = 0;
  const opened: { name: string; version: number | undefined }[] = [];
  let upgraded = false;
  const db = {
    createObjectStore: (store: string, options: unknown) => {
      created.push({ store, options });
    },
    transaction: () => new FakeTransaction(rows, knobs),
  };
  const factory = {
    open: (name: string, version?: number) => {
      opens += 1;
      opened.push({ name, version });
      const request: FakeRequest<typeof db> = { ...newRequest(db), onupgradeneeded: null, onblocked: null };
      later(() => {
        if (knobs.openFails !== undefined) {
          request.error = knobs.openFails.error;
          request.onerror?.();
        } else if (knobs.openBlocked === true) {
          request.onblocked?.();
        } else {
          if (!upgraded) {
            upgraded = true;
            request.onupgradeneeded?.(); // the first open of a name builds its store
          }
          request.onsuccess?.();
        }
      });
      return request;
    },
  } as unknown as IDBFactory;
  return { factory, knobs, rows, created, opened, opens: () => opens };
}

/** A folder handle with nothing in it; `same` says which other handles `isSameEntry` answers true for. */
function handleOf(name: string, same: DirectoryHandle[] = []): DirectoryHandle {
  return {
    kind: 'directory',
    name,
    entries: () => (async function* (): AsyncGenerator<[string, never]> {})(),
    requestPermission: () => Promise.resolve('granted'),
    isSameEntry: (other) => Promise.resolve(same.includes(other)),
  };
}

/** A handle the browser gives no `isSameEntry` for. */
const bareHandle = (name: string): DirectoryHandle => ({ kind: 'directory', name }) as unknown as DirectoryHandle;

/** A clock that reads each of `times` once, then the last one for ever. */
const clockOf = (...times: string[]) => {
  const left = [...times];
  return () => new Date(left.shift() ?? times.at(-1)!);
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('idbKeptFolders', () => {
  it('keeps a folder in the aim-upload database, store folders keyed by id, and lists it', async () => {
    const idb = fakeFactory();
    const folders = idbKeptFolders({ factory: idb.factory, now: clockOf('2026-11-10T09:00:00.000Z') });
    const handle = bareHandle('Trip');

    const kept = await folders.keep(handle);

    expect(kept).toEqual({ id: expect.stringMatching(UUID) as string, name: 'Trip', handle, keptAt: '2026-11-10T09:00:00.000Z', lastSent: null });
    expect(await folders.list()).toEqual([kept]);
    expect(idb.opened).toEqual([{ name: 'aim-upload', version: 1 }]);
    expect(idb.created).toEqual([{ store: 'folders', options: { keyPath: 'id' } }]);
  });

  it('opens the database once for all its calls', async () => {
    const idb = fakeFactory();
    const folders = idbKeptFolders({ factory: idb.factory });

    await Promise.all([folders.list(), folders.list()]);
    await folders.keep(bareHandle('A'));

    expect(idb.opens()).toBe(1);
  });

  it('uses the global indexedDB when no factory is given', async () => {
    const idb = fakeFactory();
    vi.stubGlobal('indexedDB', idb.factory);
    try {
      const kept = await idbKeptFolders().keep(bareHandle('Trip'));

      expect(idb.opens()).toBe(1);
      expect([...idb.rows.keys()]).toEqual([kept.id]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('lists the well-formed rows and leaves out a malformed one instead of failing the whole list', async () => {
    const idb = fakeFactory();
    const folders = idbKeptFolders({ factory: idb.factory, now: clockOf('2026-11-10T09:00:00.000Z') });
    const kept = await folders.keep(bareHandle('Trip'));
    idb.rows.set('bad', { id: 'bad', name: 'Broken' } as unknown as KeptFolder);
    idb.rows.set('worse', { id: 'worse', name: 'Worse', handle: bareHandle('W'), keptAt: 7, lastSent: null } as unknown as KeptFolder);

    expect(await folders.list()).toEqual([kept]);
  });

  it('lists nothing from an empty store', async () => {
    const folders = idbKeptFolders({ factory: fakeFactory().factory });

    expect(await folders.list()).toEqual([]);
  });

  it('keeping the same folder again returns the record it has instead of a second one', async () => {
    const folders = idbKeptFolders({ factory: fakeFactory().factory });
    const twins: DirectoryHandle[] = []; // isSameEntry is symmetric: both handles name the same directory
    const first = handleOf('Trip', twins);
    const again = handleOf('Trip', twins);
    twins.push(first, again);
    const kept = await folders.keep(first);

    expect(await folders.keep(again)).toEqual(kept);
    expect(await folders.list()).toHaveLength(1);
  });

  it('keeps a handle that is not any kept folder as a new record', async () => {
    const folders = idbKeptFolders({ factory: fakeFactory().factory });
    const a = await folders.keep(handleOf('A'));
    const b = await folders.keep(handleOf('A'));

    expect(b.id).not.toBe(a.id);
    expect(await folders.list()).toHaveLength(2);
  });

  it('keeps a handle without isSameEntry as a new record every time', async () => {
    const folders = idbKeptFolders({ factory: fakeFactory().factory });
    const a = await folders.keep(bareHandle('A'));
    const b = await folders.keep(bareHandle('A'));

    expect(b.id).not.toBe(a.id);
    expect(await folders.list()).toHaveLength(2);
  });

  it('keeps a handle whose isSameEntry rejects as a new record', async () => {
    const folders = idbKeptFolders({ factory: fakeFactory().factory });
    const broken = { ...handleOf('A'), isSameEntry: () => Promise.reject(new Error('gone')) } as DirectoryHandle;
    await folders.keep(broken);

    const second = await folders.keep(handleOf('A'));

    expect(await folders.list()).toHaveLength(2);
    expect(second.name).toBe('A');
  });

  it('lists the folders in the order they were kept, from a second instance on the same database', async () => {
    const idb = fakeFactory();
    const writer = idbKeptFolders({ factory: idb.factory, now: clockOf('2026-11-10T10:00:00.000Z', '2026-11-10T09:00:00.000Z') });
    await writer.keep(bareHandle('Later'));
    await writer.keep(bareHandle('Earlier'));

    const listed = await idbKeptFolders({ factory: idb.factory }).list();

    expect(listed.map((f) => f.name)).toEqual(['Earlier', 'Later']);
  });

  it('touch stamps lastSent on that folder only', async () => {
    const folders = idbKeptFolders({
      factory: fakeFactory().factory,
      now: clockOf('2026-11-10T09:00:00.000Z', '2026-11-10T09:30:00.000Z', '2026-11-11T08:30:00.000Z'),
    });
    const a = await folders.keep(bareHandle('A'));
    const b = await folders.keep(bareHandle('B'));

    await folders.touch(a.id);

    expect(await folders.list()).toEqual([{ ...a, lastSent: '2026-11-11T08:30:00.000Z' }, b]);
  });

  it('touch of an id that is not kept adds nothing', async () => {
    const idb = fakeFactory();
    const folders = idbKeptFolders({ factory: idb.factory });

    await folders.touch('nope');

    expect(await folders.list()).toEqual([]);
    expect(idb.rows.size).toBe(0);
  });

  it('forget removes the record and leaves the others; forgetting twice is fine', async () => {
    const folders = idbKeptFolders({ factory: fakeFactory().factory });
    const a = await folders.keep(bareHandle('A'));
    const b = await folders.keep(bareHandle('B'));

    await folders.forget(a.id);
    await folders.forget(a.id);

    expect(await folders.list()).toEqual([b]);
  });

  describe('when IndexedDB goes wrong', () => {
    it('an open that errors rejects with that error, and the next call opens again', async () => {
      const idb = fakeFactory();
      const folders = idbKeptFolders({ factory: idb.factory });
      idb.knobs.openFails = { error: new Error('quota') };

      await expect(folders.list()).rejects.toThrow('quota');

      idb.knobs.openFails = undefined;
      expect(await folders.list()).toEqual([]);
      expect(idb.opens()).toBe(2);
    });

    it('an open that errors without saying why rejects with a plain message', async () => {
      const idb = fakeFactory();
      idb.knobs.openFails = { error: null };

      await expect(idbKeptFolders({ factory: idb.factory }).list()).rejects.toThrow('IndexedDB could not be opened');
    });

    it('an open that is blocked rejects, and the next call opens again', async () => {
      const idb = fakeFactory();
      const folders = idbKeptFolders({ factory: idb.factory });
      idb.knobs.openBlocked = true;

      await expect(folders.keep(bareHandle('A'))).rejects.toThrow('IndexedDB is blocked by another tab');

      idb.knobs.openBlocked = false;
      expect((await folders.keep(bareHandle('A'))).name).toBe('A');
    });

    it('a transaction error rejects with its error', async () => {
      const idb = fakeFactory();
      const folders = idbKeptFolders({ factory: idb.factory });
      await folders.list(); // the database is open; only the transaction fails
      idb.knobs.transactionFails = { how: 'error', error: new Error('disk full') };

      await expect(folders.forget('x')).rejects.toThrow('disk full');
    });

    it('a transaction error that says nothing rejects with a plain message', async () => {
      const idb = fakeFactory();
      idb.knobs.transactionFails = { how: 'error', error: null };

      await expect(idbKeptFolders({ factory: idb.factory }).list()).rejects.toThrow('IndexedDB failed');
    });

    it('an aborted transaction rejects with its error, or with a plain message', async () => {
      const idb = fakeFactory();
      const folders = idbKeptFolders({ factory: idb.factory });
      idb.knobs.transactionFails = { how: 'abort', error: new Error('aborted by the browser') };
      await expect(folders.touch('x')).rejects.toThrow('aborted by the browser');

      idb.knobs.transactionFails = { how: 'abort', error: null };
      await expect(folders.list()).rejects.toThrow('IndexedDB was aborted');
    });
  });
});

describe('the folder picker', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('canKeepFolders is false where there is no window', () => {
    expect(canKeepFolders()).toBe(false);
  });

  it('canKeepFolders is false for a window without showDirectoryPicker', () => {
    vi.stubGlobal('window', {});

    expect(canKeepFolders()).toBe(false);
  });

  it('canKeepFolders is true for a window that has showDirectoryPicker', () => {
    vi.stubGlobal('window', { showDirectoryPicker: () => Promise.resolve(handleOf('X')) });

    expect(canKeepFolders()).toBe(true);
  });

  it('pickDirectory asks for read access on the window and returns the folder it is given', async () => {
    const picked = handleOf('Picked');
    const showDirectoryPicker = vi.fn(function (this: unknown) {
      return Promise.resolve(picked);
    });
    const fakeWindow = { showDirectoryPicker };
    vi.stubGlobal('window', fakeWindow);

    const handle = await pickDirectory();

    expect(handle).toBe(picked);
    expect(showDirectoryPicker).toHaveBeenCalledExactlyOnceWith({ mode: 'read' });
    expect(showDirectoryPicker.mock.contexts).toEqual([fakeWindow]);
  });
});
