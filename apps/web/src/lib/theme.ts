// The colour theme a browser remembers: System (nothing stored: the OS decides), Light or Dark.
// A stored Light or Dark is `data-theme` on <html>, which globals.css's `dark` variant reads. No
// React and no DOM at import time: the root layout, a server component, imports HEAD_SCRIPT.

export type Theme = 'system' | 'light' | 'dark';

/** The localStorage key; absent means 'system'. */
export const THEME_KEY = 'aim-theme';

/** 'light' or 'dark' when stored, else 'system', also when the storage throws (blocked, private mode). */
export function readTheme(storage: Pick<Storage, 'getItem'>): Theme {
  try {
    const stored = storage.getItem(THEME_KEY);
    return stored === 'light' || stored === 'dark' ? stored : 'system';
  } catch {
    return 'system';
  }
}

/** `data-theme` on `root`: 'light' or 'dark', or none for 'system'. */
export function applyTheme(root: HTMLElement, theme: Theme): void {
  if (theme === 'system') delete root.dataset.theme;
  else root.dataset.theme = theme;
}

/** Remembers 'light' or 'dark'; 'system' removes the key. */
export function storeTheme(storage: Pick<Storage, 'setItem' | 'removeItem'>, theme: Theme): void {
  try {
    if (theme === 'system') storage.removeItem(THEME_KEY);
    else storage.setItem(THEME_KEY, theme);
  } catch {
    // A storage that refuses (blocked, full) leaves the theme on this page only.
  }
}

/**
 * The root layout's inline script, one line run before the first paint (it opens <body>, before
 * any content; app/layout.tsx says why not in <head>): a stored Light or Dark goes on <html>;
 * anything else, or a storage that throws, leaves the OS to decide.
 */
export const HEAD_SCRIPT =
  `try{var t=localStorage.getItem(${JSON.stringify(THEME_KEY)});` +
  `if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch(e){}`;
