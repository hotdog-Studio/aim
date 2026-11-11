'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { closedForSession, forgetClose, rememberClose } from '../../lib/upload/browser.ts';
import { UploadEngine } from '../../lib/upload/engine.ts';
import type { EngineState } from '../../lib/upload/engine.ts';

export interface UploadContextValue {
  state: EngineState;
  engine: UploadEngine;
  /** Whether the Dashboard's upload panel is open; kept here so leaving the page and coming back keeps it. */
  open: boolean;
  /**
   * Whether the panel was closed (its Close) since it was last opened, for this browser session (D14): a waiting
   * upload does not reopen it by itself then; the Dashboard says one line instead. Opening it clears the flag.
   */
  closed: boolean;
  /** Opens or closes the panel; a Close is remembered for the session (sessionStorage, where it is allowed). */
  setOpen(open: boolean): void;
}

const UploadContext = createContext<UploadContextValue | undefined>(undefined);

/**
 * The app shell's one UploadEngine (R237): it wraps the top bar and every page, so moving between
 * pages never interrupts an upload, and the engine takes the screen wake lock while it sends. A
 * component spec passes its own `engine` (a stubbed fetch). The engine's first state is the same on
 * the server and in the browser (idle, nothing rendered), so hydration agrees; a remembered upload
 * (R250) is looked up once mounted, in the browser only, and watched while it waits for a re-pick
 * until the provider unmounts (R269).
 */
export function UploadProvider({ engine: given, children }: Readonly<{ engine?: UploadEngine; children: ReactNode }>): ReactElement {
  const [engine] = useState(() => given ?? new UploadEngine({ wakeLock: true }));
  useEffect(() => {
    void engine.restore();
    return () => engine.dispose();
  }, [engine]);
  const state = useSyncExternalStore(
    engine.subscribe,
    () => engine.state,
    () => engine.state,
  );
  const [open, setOpen] = useState(false);
  // False on the server and where sessionStorage is blocked; no markup depends on it before a job is found waiting.
  const [closed, setClosed] = useState(() => closedForSession());
  const changeOpen = useCallback((next: boolean) => {
    setOpen(next);
    setClosed(!next);
    if (next) forgetClose();
    else rememberClose();
  }, []);
  const value = useMemo(() => ({ state, engine, open, closed, setOpen: changeOpen }), [state, engine, open, closed, changeOpen]);
  return <UploadContext.Provider value={value}>{children}</UploadContext.Provider>;
}

/** The upload's state, its engine and the panel's open and closed flags; only under an UploadProvider. */
export function useUpload(): UploadContextValue {
  const value = useContext(UploadContext);
  if (value === undefined) throw new Error('useUpload() needs an <UploadProvider> above it');
  return value;
}
