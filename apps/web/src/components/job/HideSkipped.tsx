'use client';

import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { hiddenCountLine, hidesSkipped, readHideSkipped, storeHideSkipped } from '../../lib/hide-skipped.ts';
import { MUTED } from '../ui/text.ts';

/**
 * The browser's localStorage, looked up on each call: where site data is blocked the lookup itself
 * throws, which readHideSkipped and storeHideSkipped catch.
 */
const storage = {
  getItem: (key: string) => window.localStorage.getItem(key),
  setItem: (key: string, value: string) => window.localStorage.setItem(key, value),
  removeItem: (key: string) => window.localStorage.removeItem(key),
};

interface HideSkippedState {
  /** The remembered choice of "Hide skipped". */
  stored: boolean;
  /** Skipped is the state selected in the Files list: that selection counts as the box off while it lasts. */
  skippedSelected: boolean;
  choose: (hide: boolean) => void;
  setSkippedSelected: (selected: boolean) => void;
}

/** Outside a provider (a part mounted alone) nothing is hidden and nothing is stored. */
const OUTSIDE: HideSkippedState = { stored: false, skippedSelected: false, choose: () => undefined, setSkippedSelected: () => undefined };

const HideSkippedContext = createContext<HideSkippedState>(OUTSIDE);

/**
 * The job page's one "Hide skipped" choice, shared by the heading's box, the thumbnail grid and the Files list. The
 * server renders it on (the default); once mounted, a layout effect (before the hydrated page is painted, as the
 * theme toggle's) takes the remembered choice, so a stored off shows every file from the first frame React draws.
 */
export function HideSkippedProvider({ children }: Readonly<{ children: ReactNode }>): ReactElement {
  const [stored, setStored] = useState(true);
  const [skippedSelected, setSkippedSelected] = useState(false);
  useLayoutEffect(() => {
    setStored(readHideSkipped(storage));
  }, []);
  const choose = useCallback((hide: boolean): void => {
    storeHideSkipped(storage, hide);
    setStored(hide);
  }, []);
  const value = useMemo(() => ({ stored, skippedSelected, choose, setSkippedSelected }), [stored, skippedSelected, choose]);
  return <HideSkippedContext value={value}>{children}</HideSkippedContext>;
}

/** Whether skipped files are hidden now: the stored choice, unless Skipped is selected in the Files list. */
export function useHidesSkipped(): boolean {
  const { stored, skippedSelected } = useContext(HideSkippedContext);
  return hidesSkipped(stored, skippedSelected);
}

/** The Files list tells the page whether Skipped is among its selected states. */
export function useSkippedSelected(selected: boolean): void {
  const { setSkippedSelected } = useContext(HideSkippedContext);
  useEffect(() => {
    setSkippedSelected(selected);
    return () => setSkippedSelected(false);
  }, [selected, setSkippedSelected]);
}

/**
 * The checkbox, and under it the one line that tells nobody's files are missing: "154 skipped files hidden". While
 * Skipped is selected in the Files list the box reads off and disabled, with the reason in that line's place; the
 * remembered choice is not changed. The line describes the box (`aria-describedby`) and is not a live region: it
 * changes only when the person does something, and a screen reader says it when the box takes the focus.
 */
export function HideSkippedToggle({ skipped }: Readonly<{ skipped: number }>): ReactElement {
  const { stored, skippedSelected, choose } = useContext(HideSkippedContext);
  const noteId = useId();
  const hiding = hidesSkipped(stored, skippedSelected);
  let note: string | undefined;
  if (skippedSelected) note = 'Skipped files show while Skipped is selected in Files.';
  else if (hiding && skipped > 0) note = hiddenCountLine(skipped);
  return (
    <div>
      <label className={`flex items-center gap-1.5 ${skippedSelected ? MUTED : 'cursor-pointer'}`}>
        <input
          type="checkbox"
          checked={hiding}
          disabled={skippedSelected}
          aria-describedby={note === undefined ? undefined : noteId}
          onChange={(e) => choose(e.target.checked)}
        />
        <span>Hide skipped</span>
      </label>
      {note !== undefined && (
        <p id={noteId} className={`text-xs ${MUTED}`}>
          {note}
        </p>
      )}
    </div>
  );
}

/**
 * The job page's heading block with "Hide skipped" at its top right. The two share a row where there is room and
 * wrap, the box under the heading, where there is not (a phone).
 */
export function HideSkippedHeader({ skipped, children }: Readonly<{ skipped: number; children: ReactNode }>): ReactElement {
  return (
    <header className="mb-3 flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
      <div className="min-w-0 grow space-y-0.5">{children}</div>
      <HideSkippedToggle skipped={skipped} />
    </header>
  );
}
