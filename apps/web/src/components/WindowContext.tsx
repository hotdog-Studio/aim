'use client';

import { createContext, useContext } from 'react';
import type { ReactElement, ReactNode } from 'react';

/**
 * What the page knows about the app window (design 6.4, D104): `null` in a browser, and in the window the name of the
 * user a browser signs in as, or `null` while none has been made yet. The server layout sets it from the request's
 * secret, so the Account section can offer "Browser sign-in" without the page ever holding the secret.
 */
export interface WindowInfo {
  browserUsername: string | null;
}

const WindowContext = createContext<WindowInfo | null>(null);

/** `browserUsername` undefined means a browser: the context is then `null`. */
export function WindowProvider({
  browserUsername,
  children,
}: Readonly<{ browserUsername?: string | null; children: ReactNode }>): ReactElement {
  const value = browserUsername === undefined ? null : { browserUsername };
  return <WindowContext.Provider value={value}>{children}</WindowContext.Provider>;
}

/** The window's facts, or null in a browser. */
export function useWindow(): WindowInfo | null {
  return useContext(WindowContext);
}
