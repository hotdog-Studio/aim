// "Hide skipped" on the job page: a view filter of this browser, never of the data. Skipped means the file's
// state is `skipped`, whatever its reason (already imported, at the destination, not taken, a duplicate, merged):
// exactly the files the job's "Skipped" figure counts. No React and no DOM at import time.

/** The localStorage key, one for every job; absent means on (the default). */
export const HIDE_SKIPPED_KEY = 'aim-hide-skipped';

/** On unless a stored `0` says off: nothing, any other value, or a storage that throws (blocked, private mode) is on. */
export function readHideSkipped(storage: Pick<Storage, 'getItem'>): boolean {
  try {
    return storage.getItem(HIDE_SKIPPED_KEY) !== '0';
  } catch {
    return true;
  }
}

/** Remembers off as `0`; on removes the key, the default. A storage that refuses leaves the choice on this page only. */
export function storeHideSkipped(storage: Pick<Storage, 'setItem' | 'removeItem'>, hide: boolean): void {
  try {
    if (hide) storage.removeItem(HIDE_SKIPPED_KEY);
    else storage.setItem(HIDE_SKIPPED_KEY, '0');
  } catch {
    // Blocked or full: the choice holds until the page closes.
  }
}

/**
 * Whether skipped files are hidden now. Selecting Skipped in the Files list is an explicit ask for them, so it
 * counts as the box being off while it lasts; the stored choice is not touched.
 */
export function hidesSkipped(stored: boolean, skippedSelected: boolean): boolean {
  return stored && !skippedSelected;
}

/** `files` without the skipped ones while `hide`; the list itself when not. */
export function shownFiles<T>(files: readonly T[], hide: boolean, isSkipped: (file: T) => boolean): readonly T[] {
  return hide ? files.filter((file) => !isSkipped(file)) : files;
}

/** The line that tells nobody's files are missing. */
export function hiddenCountLine(count: number): string {
  return `${count} skipped ${count === 1 ? 'file' : 'files'} hidden`;
}
