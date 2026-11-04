import { describe, expect, it } from 'vitest';
import { HEAD_SCRIPT, THEME_KEY, applyTheme, readTheme, storeTheme } from './theme.ts';
import type { Theme } from './theme.ts';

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

describe('readTheme', () => {
  it('reads a stored light or dark, and anything else as system', () => {
    const stored = ['light', 'dark', 'sepia', 'System', ''].map((value) =>
      readTheme(memoryStorage({ [THEME_KEY]: value }).storage),
    );
    expect(stored).toEqual(['light', 'dark', 'system', 'system', 'system']);
    expect(readTheme(memoryStorage().storage)).toBe('system');
  });

  it('reads system from a storage that throws', () => {
    expect(readTheme(refusing)).toBe('system');
  });
});

describe('storeTheme', () => {
  it('stores light or dark under THEME_KEY, and removes the key for system', () => {
    const { map, storage } = memoryStorage({ other: 'kept' });
    storeTheme(storage, 'dark');
    expect(Object.fromEntries(map)).toEqual({ other: 'kept', [THEME_KEY]: 'dark' });
    storeTheme(storage, 'light');
    expect(map.get(THEME_KEY)).toBe('light');
    storeTheme(storage, 'system');
    expect(Object.fromEntries(map)).toEqual({ other: 'kept' });
  });

  it('leaves a storage that throws without throwing itself', () => {
    const themes: Theme[] = ['light', 'dark', 'system'];
    for (const theme of themes) expect(() => storeTheme(refusing, theme)).not.toThrow();
  });
});

describe('applyTheme', () => {
  it('sets data-theme to light or dark, and removes it for system', () => {
    const root = { dataset: {} as DOMStringMap } as HTMLElement;
    applyTheme(root, 'dark');
    expect(root.dataset).toEqual({ theme: 'dark' });
    applyTheme(root, 'light');
    expect(root.dataset).toEqual({ theme: 'light' });
    applyTheme(root, 'system');
    expect(root.dataset).toEqual({});
  });
});

/** JavaScript's line terminators: LF, CR, LINE SEPARATOR, PARAGRAPH SEPARATOR. */
const LINE_TERMINATORS = new Set([0x0a, 0x0d, 0x2028, 0x2029]);

describe('HEAD_SCRIPT', () => {
  it('reads THEME_KEY on one line that cannot end the <script> it sits in', () => {
    expect(HEAD_SCRIPT).toContain(JSON.stringify(THEME_KEY));
    expect([...HEAD_SCRIPT].filter((c) => LINE_TERMINATORS.has(c.codePointAt(0) ?? 0))).toEqual([]);
    expect(HEAD_SCRIPT.toLowerCase()).not.toContain('</script');
  });
});
