import type { DirectoryHandle } from './entries.ts';

/**
 * A folder the user keeps for later (Chromium's `showDirectoryPicker`): the handle itself, which the
 * browser stores by structured clone, and when it was kept and last sent (ISO times, `lastSent` null
 * until an upload from it finishes). The `id` is `crypto.randomUUID()` (R670).
 */
export interface KeptFolder {
  id: string;
  name: string;
  handle: DirectoryHandle;
  keptAt: string;
  lastSent: string | null;
}

/** The folders this browser keeps. Nothing but the files of one ever leaves the browser. */
export interface KeptFolders {
  /** Every kept folder, in the order they were kept. */
  list(): Promise<KeptFolder[]>;
  /** Keeps `handle`; the record already kept for the same folder when there is one. */
  keep(handle: DirectoryHandle): Promise<KeptFolder>;
  forget(id: string): Promise<void>;
  /** Stamps the time of the last send; nothing for an id that is not kept. */
  touch(id: string): Promise<void>;
}

const DATABASE = 'aim-upload';
const STORE = 'folders';

type Clock = () => Date;

const recordOf = (handle: DirectoryHandle, now: Clock): KeptFolder => ({
  id: crypto.randomUUID(),
  name: handle.name,
  handle,
  keptAt: now().toISOString(),
  lastSent: null,
});

/** Whether an IndexedDB row has the shape of a kept folder (the store is the browser's, and a row from an older or a broken write must not fail the list). */
const isKeptFolder = (row: unknown): row is KeptFolder => {
  if (typeof row !== 'object' || row === null) return false;
  const r = row as Record<string, unknown>;
  return (
    typeof r.id === 'string' &&
    typeof r.name === 'string' &&
    typeof r.handle === 'object' &&
    r.handle !== null &&
    typeof r.keptAt === 'string' &&
    (r.lastSent === null || typeof r.lastSent === 'string')
  );
};

/** The kept folder that is `handle` itself (`isSameEntry`, where the browser has it), if any. */
async function sameFolder(kept: readonly KeptFolder[], handle: DirectoryHandle): Promise<KeptFolder | undefined> {
  for (const folder of kept) {
    if (typeof folder.handle.isSameEntry === 'function' && (await folder.handle.isSameEntry(handle).catch(() => false))) return folder; // NOSONAR S9382: the first match ends the search
  }
  return undefined;
}

/** Kept folders held in memory: the tests', and where IndexedDB is not to be had. */
export function memoryKeptFolders(now: Clock = () => new Date()): KeptFolders {
  let folders: KeptFolder[] = [];
  return {
    list: () => Promise.resolve([...folders]),
    async keep(handle) {
      const same = await sameFolder(folders, handle);
      if (same !== undefined) return same;
      const record = recordOf(handle, now);
      folders = [...folders, record];
      return record;
    },
    forget(id) {
      folders = folders.filter((f) => f.id !== id);
      return Promise.resolve();
    },
    touch(id) {
      const stamp = now().toISOString();
      folders = folders.map((f) => (f.id === id ? { ...f, lastSent: stamp } : f));
      return Promise.resolve();
    },
  };
}

export interface IdbKeptFoldersDeps {
  /** The browser's IndexedDB by default. */
  factory?: IDBFactory;
  now?: Clock;
}

const openDatabase = (factory: IDBFactory): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const request = factory.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE, { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB could not be opened'));
    request.onblocked = () => reject(new Error('IndexedDB is blocked by another tab'));
  });

/** One transaction on the store: `work` makes its requests; the answer is what `work` hands to `ok`, once the transaction has committed. */
function inStore<T>(db: IDBDatabase, mode: IDBTransactionMode, work: (store: IDBObjectStore, ok: (value: T) => void) => void, empty: T): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    let value = empty;
    work(tx.objectStore(STORE), (v) => {
      value = v;
    });
    tx.oncomplete = () => resolve(value);
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB was aborted'));
  });
}

/**
 * Kept folders in the browser's IndexedDB (database `aim-upload`, store `folders` keyed by `id`), the
 * way the card id lives in localStorage: per browser, never sent anywhere. The database is opened on
 * the first call, so building one on the server or before it is needed costs nothing.
 */
export function idbKeptFolders({ factory, now = () => new Date() }: IdbKeptFoldersDeps = {}): KeptFolders {
  let opened: Promise<IDBDatabase> | undefined;
  const database = (): Promise<IDBDatabase> => {
    opened ??= openDatabase(factory ?? globalThis.indexedDB).catch((err: unknown) => {
      opened = undefined; // a later call tries again
      throw err;
    });
    return opened;
  };
  const list = async (): Promise<KeptFolder[]> => {
    const rows = await inStore<unknown[]>(await database(), 'readonly', (store, ok) => {
      const request = store.getAll();
      request.onsuccess = () => ok(request.result as unknown[]);
    }, []);
    return rows.filter(isKeptFolder).toSorted((a, b) => a.keptAt.localeCompare(b.keptAt));
  };
  return {
    list,
    async keep(handle) {
      const same = await sameFolder(await list(), handle);
      if (same !== undefined) return same;
      const record = recordOf(handle, now);
      await inStore<undefined>(
        await database(),
        'readwrite',
        (store) => {
          store.put(record);
        },
        undefined,
      );
      return record;
    },
    async forget(id) {
      await inStore<undefined>(
        await database(),
        'readwrite',
        (store) => {
          store.delete(id);
        },
        undefined,
      );
    },
    async touch(id) {
      const stamp = now().toISOString();
      await inStore<undefined>(await database(), 'readwrite', (store) => {
        const request = store.get(id);
        request.onsuccess = () => {
          const found = request.result as KeptFolder | undefined;
          if (found !== undefined) store.put({ ...found, lastSent: stamp });
        };
      }, undefined);
    },
  };
}

/** Chromium's folder picker is there (`showDirectoryPicker`): the keep button and the list are shown only where it is. */
export const canKeepFolders = (): boolean => typeof window !== 'undefined' && 'showDirectoryPicker' in window;

/** What the browser says about itself that decides whether "Keep a folder…" is missing for want of HTTPS. */
export interface KeepEnv {
  isSecureContext: boolean;
  /** `showDirectoryPicker` is on the window. */
  hasPicker: boolean;
  userAgent: string;
}

/**
 * Desktop Chromium (Chrome, Edge, Opera, Brave) offers `showDirectoryPicker` only in a secure context (D18, RX-04):
 * where it is missing there, plain http on the LAN is the reason, and "Keep a folder…" needs AIM over HTTPS. Firefox,
 * Safari and the phones' browsers never have it, so for them the hint would send the user the wrong way.
 */
export const keepNeedsHttps = ({ isSecureContext, hasPicker, userAgent }: KeepEnv): boolean =>
  !isSecureContext && !hasPicker && /Chrome\//.test(userAgent) && !/Mobile|Android/.test(userAgent);

/** `keepNeedsHttps` for this window; false on the server (and so at hydration), like `canKeepFolders`. */
export const keepFoldersNeedHttps = (): boolean =>
  typeof window !== 'undefined' &&
  keepNeedsHttps({ isSecureContext: window.isSecureContext, hasPicker: 'showDirectoryPicker' in window, userAgent: window.navigator.userAgent });

/** Asks the user for a folder to read (a handle the browser has granted read access to for this session). */
export function pickDirectory(): Promise<DirectoryHandle> {
  const { showDirectoryPicker } = window as unknown as { showDirectoryPicker(options: { mode: 'read' }): Promise<DirectoryHandle> };
  return showDirectoryPicker.call(window, { mode: 'read' });
}
