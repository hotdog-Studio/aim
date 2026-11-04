'use client';

import { useLayoutEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { applyTheme, readTheme, storeTheme } from '../lib/theme.ts';
import type { Theme } from '../lib/theme.ts';
import { pillClass } from './TopBar.tsx';

const CHOICES: ReadonlyArray<{ theme: Theme; label: string }> = [
  { theme: 'system', label: 'System' },
  { theme: 'light', label: 'Light' },
  { theme: 'dark', label: 'Dark' },
];

/**
 * The browser's localStorage, looked up on each call: where site data is blocked the lookup itself
 * throws, which readTheme and storeTheme catch.
 */
const storage = {
  getItem: (key: string) => window.localStorage.getItem(key),
  setItem: (key: string, value: string) => window.localStorage.setItem(key, value),
  removeItem: (key: string) => window.localStorage.removeItem(key),
};

/**
 * System, Light or Dark, remembered by this browser. The server renders System pressed; once
 * mounted, the toggle presses the stored theme and puts it on <html> again: the root layout's
 * script set it before the first paint, but React's development remount clears what it does not
 * manage there.
 */
export function ThemeToggle(): ReactElement {
  const [theme, setTheme] = useState<Theme>('system');

  // A layout effect, run before the hydrated page is painted: React's first frame presses the stored theme.
  useLayoutEffect(() => {
    const stored = readTheme(storage);
    applyTheme(document.documentElement, stored);
    setTheme(stored);
  }, []);

  function choose(next: Theme): void {
    storeTheme(storage, next);
    applyTheme(document.documentElement, next);
    setTheme(next);
  }

  // A fieldset is a group without role="group" (Sonar S6819), named by its legend, as FilesTab's View switch.
  return (
    <fieldset className="flex gap-1">
      <legend className="sr-only">Theme</legend>
      {CHOICES.map((c) => (
        <button
          key={c.theme}
          type="button"
          aria-pressed={c.theme === theme}
          onClick={() => choose(c.theme)}
          className={`cursor-pointer ${pillClass(c.theme === theme)}`}
        >
          {c.label}
        </button>
      ))}
    </fieldset>
  );
}
