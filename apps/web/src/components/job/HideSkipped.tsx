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

/**
 * What the thumbnail grid tells the box: the skipped tiles it holds that are hidden, whether pages remain, whether it is
 * still looking, and whether nothing shows and nothing more will load.
 */
export interface GridReport {
  hidden: number;
  more: boolean;
  empty: boolean;
  looking?: Looking;
}

/**
 * What the Files tab tells the box: Skipped is its selected state, its tree is showing, whether the file the person
 * opened is a skipped one it shows although skipped files are hidden (`exception`), whether no row shows and no more will
 * load (`empty`), and whether it is still looking.
 */
export interface FilesReport {
  skippedSelected: boolean;
  tree: boolean;
  exception: boolean;
  empty: boolean;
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
  /**
   * The rowid of the file the person opened (a tile click, a `#file-<rowid>` link): it shows although it is skipped and
   * skipped files are hidden, until they open another file or change the filter.
   */
  opened: number | undefined;
}

interface Progress {
  grid?: GridReport;
  files?: FilesReport;
}

/** Outside a provider (a part mounted alone) nothing is hidden and nothing is stored. */
const OUTSIDE_CHOICE: Choice = { stored: false, skippedSelected: false, choose: () => undefined, known: true, opened: undefined };
interface Reports {
  setGrid: (report: GridReport | undefined) => void;
  setFiles: (report: FilesReport | undefined) => void;
  setOpened: (rowid: number | undefined) => void;
}
const NO_REPORTS: Reports = { setGrid: () => undefined, setFiles: () => undefined, setOpened: () => undefined };

/** The choice: read by the box and by what it governs, which re-render when it changes. */
const ChoiceContext = createContext<Choice>(OUTSIDE_CHOICE);
/** The parts' reports to the box: setters only, never changing, so a part that reports does not re-render on another's report. */
const ReportContext = createContext<Reports>(NO_REPORTS);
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
  const [opened, setOpened] = useState<number>();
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
  const choice = useMemo(() => ({ stored, skippedSelected, choose, known, opened }), [stored, skippedSelected, choose, known, opened]);
  const reports = useMemo(() => ({ setGrid, setFiles, setOpened }), []);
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

/** The rowid of the file the person opened, which shows although it is skipped (see `Choice.opened`). */
export function useOpenedFile(): number | undefined {
  return useContext(ChoiceContext).opened;
}

/** Sets or, given `undefined`, ends the exception for the file the person opened. */
export function useMarkOpened(): (rowid: number | undefined) => void {
  return useContext(ReportContext).setOpened;
}

/** The grid tells the box what it holds and how far it has looked; `undefined` when it holds nothing to tell. */
export function useReportGrid(report: GridReport | undefined): void {
  const { setGrid } = useContext(ReportContext);
  const [hidden, more, empty, looked, total] = [report?.hidden, report?.more, report?.empty, report?.looking?.looked, report?.looking?.total];
  useEffect(() => {
    if (hidden === undefined || more === undefined || empty === undefined) return;
    setGrid({ hidden, more, empty, ...(looked !== undefined && total !== undefined ? { looking: { looked, total } } : {}) });
  }, [hidden, more, empty, looked, total, setGrid]);
  useEffect(() => () => setGrid(undefined), [setGrid]);
}

/** The Files tab tells the box its selected state, its view, the file it was asked to open and how far it has looked. */
export function useReportFiles(report: FilesReport): void {
  const { setFiles } = useContext(ReportContext);
  const { skippedSelected, tree, exception, empty } = report;
  const [looked, total] = [report.looking?.looked, report.looking?.total];
  useEffect(() => {
    setFiles({ skippedSelected, tree, exception, empty, ...(looked !== undefined && total !== undefined ? { looking: { looked, total } } : {}) });
  }, [skippedSelected, tree, exception, empty, looked, total, setFiles]);
  useEffect(() => () => setFiles(undefined), [setFiles]);
}

const REASON = 'Skipped files show while Skipped is selected in Files.';
const TREE = 'Hide skipped applies to the thumbnails and the file list, not the tree.';
const OPENED = '1 skipped file shown because you opened it';
/** What the status region says for the whole of a search, whatever pages it has got to: said once when it starts. */
const SEARCHING = 'Looking for files that show…';

/** The lines under the box, and the one coarse message the status region announces. */
interface Notes {
  lines: string[];
  status: string;
}

/**
 * The lines under the box, none when there is nothing to tell. While the page is still looking through files for
 * ones that show: how far it has looked. Otherwise how many skipped files the grid has left out ("so far" while pages
 * remain to be loaded; the page's own count of them before the grid has said), the one skipped file the person opened
 * that shows regardless, and, while the tree is showing, that the box does not apply to it. `status` is what a screen
 * reader is told: one message that does not change from page to page of a search, "Looking for files that show…" while
 * it runs and, when it is done, the count, what shows regardless and any note that nothing shows.
 */
function notesOf(hiding: boolean, skippedSelected: boolean, skipped: number, { grid, files }: Progress): Notes {
  if (skippedSelected) return { lines: [REASON], status: REASON };
  if (!hiding) return { lines: [], status: '' };
  const lines: string[] = [];
  const looking = grid?.looking ?? files?.looking;
  if (looking !== undefined) return { lines: [lookingLine(looking.looked, looking.total), ...(files?.tree ? [TREE] : [])], status: SEARCHING };
  const said: string[] = [];
  if (grid === undefined && skipped > 0) said.push(hiddenCountLine(skipped));
  else if (grid !== undefined && grid.hidden > 0) said.push(hiddenCountLine(grid.hidden, grid.more));
  if (files?.exception) said.push(OPENED);
  lines.push(...said);
  if (files?.tree) lines.push(TREE);
  if (grid?.empty) said.push('No thumbnails to show: every file was skipped.');
  if (files?.empty) said.push('No files to show: every file listed here was skipped.');
  return { lines, status: said.map((sentence) => (sentence.endsWith('.') ? sentence : `${sentence}.`)).join(' ') };
}

/**
 * The checkbox, and under it the lines that tell nobody's files are missing: "154 skipped files hidden", or how far
 * the page has looked while it still is. While Skipped is selected in the Files list the box reads off and disabled,
 * with the reason in their place; the remembered choice is not changed. The lines describe the box
 * (`aria-describedby`; they are hidden from the reading cursor, which has the status region instead). That region is
 * one polite live region whose message changes when a search starts and when it ends, not per page loaded
 * (`notesOf`), so a screen reader hears that the page is looking and what it found, not each request.
 */
export function HideSkippedToggle({ skipped }: Readonly<{ skipped: number }>): ReactElement {
  const { stored, skippedSelected, choose } = useContext(ChoiceContext);
  const progress = useContext(ProgressContext);
  const id = useId();
  const hiding = hidesSkipped(stored, skippedSelected);
  const { lines, status } = notesOf(hiding, skippedSelected, skipped, progress);
  const ids = lines.map((_, i) => `${id}-${i}`);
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
      {lines.map((line, i) => (
        <p key={ids[i]} id={ids[i]} aria-hidden="true" className={`text-xs ${MUTED}`}>
          {line}
        </p>
      ))}
      <p role="status" aria-live="polite" aria-atomic="true" data-hide-skipped-status className="sr-only">
        {status}
      </p>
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
