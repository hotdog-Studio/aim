'use client';

import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { UploadEngine } from '../../lib/upload/engine.ts';
import type { EngineState } from '../../lib/upload/engine.ts';

export interface UploadContextValue {
  state: EngineState;
  engine: UploadEngine;
  /** Whether the Dashboard's upload panel is open; kept here so leaving the page and coming back keeps it. */
  open: boolean;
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
  const value = useMemo(() => ({ state, engine, open, setOpen }), [state, engine, open]);
  return <UploadContext.Provider value={value}>{children}</UploadContext.Provider>;
}

/** The upload's state, its engine and the panel's open flag; only under an UploadProvider. */
export function useUpload(): UploadContextValue {
  const value = useContext(UploadContext);
  if (value === undefined) throw new Error('useUpload() needs an <UploadProvider> above it');
  return value;
}
