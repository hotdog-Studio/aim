import { describe, expect, it } from 'vitest';
import { HIDE_SKIPPED_KEY, hiddenCountLine, hidesSkipped, readHideSkipped, shownFiles, storeHideSkipped } from './hide-skipped.ts';

/** A localStorage over a Map, and the Map to look into. */
function memoryStorage(entries: Record<string, string> = {}) {
  const map = new Map(Object.entries(entries));
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
  return { map, storage };
}

/** A storage that refuses every call, as a blocked or private-mode one does. */
const refusing = {
  getItem: (): string | null => {
    throw new DOMException('The operation is insecure.', 'SecurityError');
  },
  setItem: (): void => {
    throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
  },
  removeItem: (): void => {
    throw new DOMException('The operation is insecure.', 'SecurityError');
  },
};

describe('readHideSkipped', () => {
  it('is on with nothing stored, and off only for a stored 0', () => {
    expect(readHideSkipped(memoryStorage().storage)).toBe(true);
    expect(readHideSkipped(memoryStorage({ [HIDE_SKIPPED_KEY]: '0' }).storage)).toBe(false);
  });

  it('reads any other stored value, garbage included, as the default: on', () => {
    for (const value of ['1', 'true', 'false', 'off', '', ' 0', '00', '{"hide":false}']) {
      expect(readHideSkipped(memoryStorage({ [HIDE_SKIPPED_KEY]: value }).storage), value).toBe(true);
    }
  });

  it('is on from a storage that throws', () => {
    expect(readHideSkipped(refusing)).toBe(true);
  });
});

describe('storeHideSkipped', () => {
  it('stores 0 under HIDE_SKIPPED_KEY for off and removes the key for on, leaving other keys alone', () => {
    const { map, storage } = memoryStorage({ other: 'kept' });
    storeHideSkipped(storage, false);
    expect(Object.fromEntries(map)).toEqual({ other: 'kept', [HIDE_SKIPPED_KEY]: '0' });
    storeHideSkipped(storage, true);
    expect(Object.fromEntries(map)).toEqual({ other: 'kept' });
  });

  it('does not throw when the storage refuses', () => {
    expect(() => storeHideSkipped(refusing, false)).not.toThrow();
    expect(() => storeHideSkipped(refusing, true)).not.toThrow();
  });

  it('round-trips through read', () => {
    const { storage } = memoryStorage();
    storeHideSkipped(storage, false);
    expect(readHideSkipped(storage)).toBe(false);
    storeHideSkipped(storage, true);
    expect(readHideSkipped(storage)).toBe(true);
  });
});

describe('hidesSkipped', () => {
  it('hides when the stored choice is on, unless Skipped is selected in the Files list, which implies off', () => {
    expect(hidesSkipped(true, false)).toBe(true);
    expect(hidesSkipped(true, true)).toBe(false);
    expect(hidesSkipped(false, false)).toBe(false);
    expect(hidesSkipped(false, true)).toBe(false);
  });
});

describe('shownFiles', () => {
  const files = [
    { id: 1, skipped: false },
    { id: 2, skipped: true },
    { id: 3, skipped: false },
    { id: 4, skipped: true },
  ];
  const isSkipped = (f: { skipped: boolean }): boolean => f.skipped;

  it('drops the skipped files while hiding, keeping the order of the rest', () => {
    expect(shownFiles(files, true, isSkipped).map((f) => f.id)).toEqual([1, 3]);
  });

  it('keeps every file when not hiding, and copes with none', () => {
    expect(shownFiles(files, false, isSkipped)).toEqual(files);
    expect(shownFiles([], true, isSkipped)).toEqual([]);
  });

  it('leaves the list it was given alone', () => {
    const before = structuredClone(files);
    shownFiles(files, true, isSkipped);
    expect(files).toEqual(before);
  });
});

describe('hiddenCountLine', () => {
  it('says "1 skipped file hidden" and "N skipped files hidden"', () => {
    expect(hiddenCountLine(1)).toBe('1 skipped file hidden');
    expect(hiddenCountLine(2)).toBe('2 skipped files hidden');
    expect(hiddenCountLine(154)).toBe('154 skipped files hidden');
  });
});
