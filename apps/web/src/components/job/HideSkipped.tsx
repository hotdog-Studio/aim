'use client';

import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { hiddenCountLine, hidesSkipped, lookingLine, readHideSkipped, storeHideSkipped } from '../../lib/hide-skipped.ts';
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

/** How far a part has looked through the job's files for ones that show (its pages loaded so far, of all). */
export interface Looking {
  looked: number;
  total: number;
}

/** What the thumbnail grid tells the box: the skipped tiles it holds, whether pages remain, and whether it is still looking. */
export interface GridReport {
  hidden: number;
  more: boolean;
  looking?: Looking;
}

/** What the Files tab tells the box: Skipped is its selected state, its tree is showing, and whether it is still looking. */
export interface FilesReport {
  skippedSelected: boolean;
  tree: boolean;
  looking?: Looking;
}

interface Choice {
  /** The remembered choice of "Hide skipped". */
  stored: boolean;
  /** Skipped is the state selected in the Files list: that selection counts as the box off while it lasts. */
  skippedSelected: boolean;
  choose: (hide: boolean) => void;
  /** The remembered choice has been read: before that (the server's render, the first client render) `stored` is only the default. */
  known: boolean;
}

interface Progress {
  grid?: GridReport;
  files?: FilesReport;
}

/** Outside a provider (a part mounted alone) nothing is hidden and nothing is stored. */
const OUTSIDE_CHOICE: Choice = { stored: false, skippedSelected: false, choose: () => undefined, known: true };
const NO_REPORTS: { setGrid: (report: GridReport | undefined) => void; setFiles: (report: FilesReport | undefined) => void } = {
  setGrid: () => undefined,
  setFiles: () => undefined,
};

/** The choice: read by the box and by what it governs, which re-render when it changes. */
const ChoiceContext = createContext<Choice>(OUTSIDE_CHOICE);
/** The parts' reports to the box: setters only, never changing, so a part that reports does not re-render on another's report. */
const ReportContext = createContext(NO_REPORTS);
/** The reports themselves: read by the box alone. */
const ProgressContext = createContext<Progress>({});

/**
 * The job page's one "Hide skipped" choice, shared by the heading's box, the thumbnail grid and the Files list. The
 * server renders it on (the default); once mounted, a layout effect (before the hydrated page is painted, as the
 * theme toggle's) takes the remembered choice, so a stored off shows every file from the first frame React draws.
 */
export function HideSkippedProvider({ children }: Readonly<{ children: ReactNode }>): ReactElement {
  const [stored, setStored] = useState(true);
  const [known, setKnown] = useState(false);
  const [grid, setGrid] = useState<GridReport>();
  const [files, setFiles] = useState<FilesReport>();
  useLayoutEffect(() => {
    setStored(readHideSkipped(storage));
    setKnown(true);
  }, []);
  const choose = useCallback((hide: boolean): void => {
    storeHideSkipped(storage, hide);
    setStored(hide);
  }, []);
  const skippedSelected = files?.skippedSelected ?? false;
  const choice = useMemo(() => ({ stored, skippedSelected, choose, known }), [stored, skippedSelected, choose, known]);
  const reports = useMemo(() => ({ setGrid, setFiles }), []);
  const progress = useMemo(() => ({ grid, files }), [grid, files]);
  return (
    <ChoiceContext value={choice}>
      <ReportContext value={reports}>
        <ProgressContext value={progress}>{children}</ProgressContext>
      </ReportContext>
    </ChoiceContext>
  );
}

/** Whether skipped files are hidden now: the stored choice, unless Skipped is selected in the Files list. */
export function useHidesSkipped(): boolean {
  const { stored, skippedSelected } = useContext(ChoiceContext);
  return hidesSkipped(stored, skippedSelected);
}

/**
 * Whether skipped files are hidden AND the choice is the person's own, not yet the default: what asks the server for
 * anything waits for this, so a stored off never sends a request for files it will show anyway.
 */
export function useLooksOn(): boolean {
  const { stored, skippedSelected, known } = useContext(ChoiceContext);
  return known && hidesSkipped(stored, skippedSelected);
}

/** The grid tells the box what it holds and how far it has looked; `undefined` when it holds nothing to tell. */
export function useReportGrid(report: GridReport | undefined): void {
  const { setGrid } = useContext(ReportContext);
  const [hidden, more, looked, total] = [report?.hidden, report?.more, report?.looking?.looked, report?.looking?.total];
  useEffect(() => {
    if (hidden === undefined || more === undefined) return;
    setGrid({ hidden, more, ...(looked !== undefined && total !== undefined ? { looking: { looked, total } } : {}) });
  }, [hidden, more, looked, total, setGrid]);
  useEffect(() => () => setGrid(undefined), [setGrid]);
}

/** The Files tab tells the box its selected state, its view and how far it has looked. */
export function useReportFiles(report: FilesReport): void {
  const { setFiles } = useContext(ReportContext);
  const { skippedSelected, tree } = report;
  const [looked, total] = [report.looking?.looked, report.looking?.total];
  useEffect(() => {
    setFiles({ skippedSelected, tree, ...(looked !== undefined && total !== undefined ? { looking: { looked, total } } : {}) });
  }, [skippedSelected, tree, looked, total, setFiles]);
  useEffect(() => () => setFiles(undefined), [setFiles]);
}

const REASON = 'Skipped files show while Skipped is selected in Files.';
const TREE = 'Hide skipped applies to the thumbnails and the file list, not the tree.';

/**
 * The lines under the box, none when there is nothing to tell. While the page is still looking through files for
 * ones that show: how far it has looked. Otherwise how many skipped files the grid has left out ("so far" while pages
 * remain to be loaded; the page's own count of them before the grid has said). While the tree is showing, that the box
 * does not apply to it.
 */
function notesOf(hiding: boolean, skippedSelected: boolean, skipped: number, { grid, files }: Progress): string[] {
  if (skippedSelected) return [REASON];
  if (!hiding) return [];
  const notes: string[] = [];
  const looking = grid?.looking ?? files?.looking;
  if (looking !== undefined) notes.push(lookingLine(looking.looked, looking.total));
  else if (grid === undefined && skipped > 0) notes.push(hiddenCountLine(skipped));
  else if (grid !== undefined && grid.hidden > 0) notes.push(hiddenCountLine(grid.hidden, grid.more));
  if (files?.tree) notes.push(TREE);
  return notes;
}

/**
 * The checkbox, and under it the lines that tell nobody's files are missing: "154 skipped files hidden", or how far
 * the page has looked while it still is. While Skipped is selected in the Files list the box reads off and disabled,
 * with the reason in their place; the remembered choice is not changed. The lines describe the box
 * (`aria-describedby`) and are not a live region: they change as the person acts or pages load, and a screen reader
 * says them when the box takes the focus.
 */
export function HideSkippedToggle({ skipped }: Readonly<{ skipped: number }>): ReactElement {
  const { stored, skippedSelected, choose } = useContext(ChoiceContext);
  const progress = useContext(ProgressContext);
  const id = useId();
  const hiding = hidesSkipped(stored, skippedSelected);
  const notes = notesOf(hiding, skippedSelected, skipped, progress);
  const ids = notes.map((_, i) => `${id}-${i}`);
  return (
    <div>
      <label className={`flex items-center gap-1.5 ${skippedSelected ? MUTED : 'cursor-pointer'}`}>
        <input
          type="checkbox"
          checked={hiding}
          disabled={skippedSelected}
          aria-describedby={ids.length === 0 ? undefined : ids.join(' ')}
          onChange={(e) => choose(e.target.checked)}
        />
        <span>Hide skipped</span>
      </label>
      {notes.map((note, i) => (
        <p key={ids[i]} id={ids[i]} className={`text-xs ${MUTED}`}>
          {note}
        </p>
      ))}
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
