'use client';

import { Fragment, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ChangeEvent, ReactElement } from 'react';
import type { TreeNode } from '@aim/core/layout';
import { ApiError, api } from '../../lib/api.ts';
import { LIST_ALL_HIDDEN, everyFolderHidden, isHiddenFile, needsMore, openedDirs, skippedHiddenText, withoutSkipped } from '../../lib/hide-skipped.ts';
import type { JobFileItem } from '../../server/queries.ts';
import { Button } from '../ui/Button.tsx';
import { Table } from '../ui/Table.tsx';
import { ERROR, LINK_BUTTON, MUTED } from '../ui/text.ts';
import { FileRow } from './FileRow.tsx';
import type { ExporterName } from './FileRow.tsx';
import { FileTree } from './FileTree.tsx';
import { useHidesSkipped, useLooksOn, useMarkOpened, useOpenedFile, useReportFiles } from './HideSkipped.tsx';
import { SHOW_FILE_EVENT } from './ThumbStrip.tsx';
import type { ShowFileDetail } from './ThumbStrip.tsx';

type View = 'list' | 'tree';

interface ListBody {
  items: JobFileItem[];
  total: number;
  page: number;
  per_page: number;
}

interface TreeBody {
  tree: TreeNode;
}

/** The answer to one files request, kept with its URL: the view is loading until they match. */
type Loaded = { url: string } & ({ list: ListBody } | { tree: TreeNode } | { error: string });

/** The filter links, in order; Partial and Skipped show only when some files are (`HIDDEN_AT_ZERO`). */
const FILTERS: ReadonlyArray<{ key: string; label: string; status?: string }> = [
  { key: 'all', label: 'All' },
  { key: 'imported', label: 'Imported', status: 'imported' },
  { key: 'partial', label: 'Partial', status: 'partial' },
  { key: 'skipped', label: 'Skipped', status: 'skipped' },
  { key: 'ignored', label: 'Ignored', status: 'ignored' },
  { key: 'failed', label: 'Failed', status: 'failed' },
];
/** The filters a count of 0 leaves out: there is nothing to filter to (the owner's call 5 of Task 126). */
const HIDDEN_AT_ZERO: ReadonlySet<string> = new Set(['partial', 'skipped']);

const SEARCH_SETTLE_MS = 300;

// Buttons that read as links; the pressed one is the filter or view in force.
const PRESSABLE =
  `${LINK_BUTTON} aria-pressed:font-semibold aria-pressed:text-zinc-900 aria-pressed:no-underline dark:aria-pressed:text-zinc-100`;

/** `?status=…&q=…` (only the filters in force), plus whatever `extra` adds. */
function filtersQuery(status: string | undefined, q: string, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams(extra);
  if (status !== undefined) params.set('status', status);
  if (q !== '') params.set('q', q);
  const query = params.toString();
  return query === '' ? '' : `?${query}`;
}

function errorText(err: unknown, what = 'Could not load the files'): string {
  return `${what}: ${err instanceof ApiError ? err.message : 'cannot reach AIM'}`;
}

/** `#file-<rowid>`: the row a thumbnail strip tile points at. */
const ROW_HASH = /^#file-(\d+)$/;

/**
 * The rowid the URL's `#file-<rowid>` names, if it names one: a safe integer from 1 up. Anything
 * else (a hand-typed `#file-0`, a number too long to be one) is left alone, as the files API
 * would refuse it.
 */
function hashedRowid(): number | undefined {
  const rowid = Number(ROW_HASH.exec(window.location.hash)?.[1]);
  return Number.isSafeInteger(rowid) && rowid >= 1 ? rowid : undefined;
}

/** The row the hash names as the tab mounts, read at the first render so the first request already asks for its page; none on the server. */
const hashedOnMount = (): number | undefined => (typeof document === 'undefined' ? undefined : hashedRowid());

/**
 * The list the Files tab draws, in the view `view`: the last list answered, whatever its url, so the table and the pager stay on
 * screen under "Loading…" until the next page arrives (the keyboard focus stays on the button pressed, and the page does not
 * collapse). Only `current`, the list that answers `url`, is acted on: the pager's buttons, the chain, what the box is told.
 */
function drawnList(loaded: Loaded | undefined, url: string, view: View): { drawn: Loaded & { list: ListBody } | undefined; current: ListBody | undefined } {
  const drawn = view === 'list' && loaded !== undefined && 'list' in loaded ? loaded : undefined;
  return { drawn, current: drawn?.url === url ? drawn.list : undefined };
}

/** One ask to bring a row into view: its own object, so asking for the same row again is a new ask. */
interface RowAsk {
  rowid: number;
}

/**
 * Brings a row into view (R122). A strip click (`aim:show-file`) or a hash change to
 * `#file-<rowid>` calls `open`, which sets the list up to load the page that holds the row; once
 * the list for `url` has loaded with the row in it, the row is scrolled to the middle of the view
 * (the browser's own jump leaves it under the table's sticky header). When that list is already
 * shown (the same tile again) that is at once. The row the hash names as the tab mounts is
 * scrolled to once rows that hold it load (`FilesTab` asks for the page that holds it from its first request). Each ask scrolls
 * once: a later filter or page change does not jump back to it. A file asked for this way is one the person opened: `mark` tells the page, which shows it
 * although it is skipped and skipped files are hidden. `rowCount` is how many rows are drawn: rows the list looks on
 * for by itself (pages after the one asked for) can bring the row in later, and then it is scrolled to.
 */
function useShownRow(
  loaded: Loaded | undefined,
  url: string,
  rowCount: number,
  open: (rowid: number, skipped: boolean) => void,
  mark: (rowid: number) => void,
  isSkippedRowid: (rowid: number) => boolean,
): void {
  const [ask, setAsk] = useState<RowAsk>();
  const shown = useRef<RowAsk>(undefined);
  // What the rows held say of a file, read when the URL changes rather than subscribed to: a tile click changes the URL
  // too, after it has sent its own event, and must not undo what that event decided.
  const skippedNow = useRef(isSkippedRowid);
  skippedNow.current = isSkippedRowid;
  const lastEvent = useRef<ShowFileDetail>(undefined);
  useEffect(() => {
    const rowid = hashedRowid();
    if (rowid === undefined) return;
    mark(rowid);
    setAsk({ rowid });
  }, [mark]);
  useEffect(() => {
    const show = (rowid: number, skipped: boolean): void => {
      open(rowid, skipped);
      setAsk({ rowid });
    };
    const onShowFile = (event: Event): void => {
      const detail = (event as CustomEvent<ShowFileDetail>).detail;
      lastEvent.current = detail;
      show(detail.rowid, detail.skipped);
    };
    const onHashChange = (): void => {
      const rowid = hashedRowid();
      if (rowid !== undefined) show(rowid, lastEvent.current?.rowid === rowid ? lastEvent.current.skipped : skippedNow.current(rowid));
    };
    window.addEventListener(SHOW_FILE_EVENT, onShowFile);
    window.addEventListener('hashchange', onHashChange);
    return () => {
      window.removeEventListener(SHOW_FILE_EVENT, onShowFile);
      window.removeEventListener('hashchange', onHashChange);
    };
  }, [open]);
  useEffect(() => {
    if (ask === undefined || ask === shown.current) return;
    if (loaded?.url !== url || !('list' in loaded)) return; // not until the list for `url` is in
    const row = document.getElementById(`file-${ask.rowid}`);
    if (row === null) return;
    row.scrollIntoView({ block: 'center' });
    shown.current = ask;
  }, [ask, loaded, url, rowCount]);
}

/**
 * The folders of the skipped file the person opened, for the tree: the tree names folders only, so the file's path is
 * read from its own record (`GET /api/jobs/<id>/files/<rowid>`) once, when `wanted` (skipped files are hidden and the
 * tree is showing). Empty when the file is not a skipped one, has no folder, or could not be read; undefined until
 * known. A refusal is not retried and says nothing: the folder simply hides with the others. The request is marked automatic
 * (D60): the person asked for the tree, and this lookup is the page's own, so it does not slide the session.
 */
function useOpenedDirs(jobId: number, opened: number | undefined, wanted: boolean): string[] | undefined {
  const [found, setFound] = useState<{ rowid: number; dirs: string[] }>();
  useEffect(() => {
    if (!wanted || opened === undefined || found?.rowid === opened) return;
    const controller = new AbortController();
    api<JobFileItem>(`/api/jobs/${jobId}/files/${opened}`, { signal: controller.signal, automatic: true })
      .then((file) => {
        if (!controller.signal.aborted) setFound({ rowid: opened, dirs: file.status === 'skipped' ? openedDirs(file.relpath ?? '') : [] });
      })
      .catch(() => {
        if (!controller.signal.aborted) setFound({ rowid: opened, dirs: [] });
      });
    return () => controller.abort();
  }, [jobId, opened, wanted, found?.rowid]);
  return opened !== undefined && found?.rowid === opened ? found.dirs : undefined;
}

const NO_PAGES: readonly ListBody[] = [];
const NO_ROWS: readonly JobFileItem[] = [];

/** A row of a skipped file, whatever the reason. */
const isSkippedRow = (item: JobFileItem): boolean => item.status === 'skipped';

/** The rows of `first` and then those of `pages`, each row once: a page of a live job can repeat a row an insert pushed across. */
function appendedRows(first: readonly JobFileItem[], pages: readonly ListBody[]): readonly JobFileItem[] {
  const held = new Set(first.map((item) => item.id));
  const rows = [...first];
  for (const item of pages.flatMap((page) => page.items)) {
    if (!held.has(item.id)) {
      held.add(item.id);
      rows.push(item);
    }
  }
  return rows;
}

/**
 * Prev, Next and where the rows shown come from. `list` is the page asked for and `last` the last page held, which is
 * later when the list looked on by itself (`hidden`: the rows of skipped files left out of what is shown).
 */
function Pager({
  list,
  last,
  hidden,
  onPrev,
  onNext,
}: Readonly<{ list: ListBody; last: ListBody; hidden: number; onPrev: () => void; onNext: () => void }>): ReactElement {
  const from = (list.page - 1) * list.per_page + 1;
  const to = Math.min(last.page * last.per_page, last.total);
  const skippedHidden = hidden > 0 ? `, ${skippedHiddenText(hidden)}` : '';
  return (
    <p className="mt-1 flex items-center gap-2">
      <span>{`Showing ${from}–${to} of ${last.total}${skippedHidden}`}</span>
      <Button size="sm" disabled={list.page <= 1} onClick={onPrev}>
        Prev
      </Button>
      <Button size="sm" disabled={to >= last.total} onClick={onNext}>
        Next
      </Button>
    </p>
  );
}

/**
 * The rows of the pages held, `items` of them shown (the rows of skipped files are left out while the page hides
 * them, in the browser only); `looking`: the list is asking for more pages by itself, so an empty list is not yet the end.
 */
function FileList({
  rows,
  items,
  looking,
  exporters,
}: Readonly<{ rows: readonly JobFileItem[]; items: readonly JobFileItem[]; looking: boolean; exporters: ExporterName[] }>): ReactElement {
  if (rows.length === 0) return <p className={MUTED}>No files</p>;
  if (items.length === 0) {
    return <p className={MUTED}>{looking ? 'Looking for files that were not skipped…' : LIST_ALL_HIDDEN}</p>;
  }
  return (
    <Table>
      <thead>
        <tr>
          <th>Path</th>
          <th className="num">Size</th>
          <th>State</th>
          <th>Reason</th>
          <th>
            <span className="sr-only">Details</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {items.map((item) => (
          <FileRow key={item.id} item={item} exporters={exporters} />
        ))}
      </tbody>
    </Table>
  );
}

interface CountsLineProps {
  counts: Record<string, number>;
  /** The filter in force; undefined is All. */
  status: string | undefined;
  dropJob: boolean;
  onFilter: (status: string | undefined) => void;
}

/**
 * The filter links with the job's counts, `All 340 · Imported 118 · Skipped 210 · …`, the one in
 * force pressed; Partial and Skipped only when above 0, on every job (the owner's
 * call 5). A drop job's files already imported have no rows (`counts.skippedUnlisted`, R300), so its
 * All reads `Listed N` while some are unlisted: N is the rows, not every file. When none of its
 * skipped files is listed, Skipped is plain text, `Skipped N (not listed)`, with nothing to filter to
 * (R292); otherwise the Skipped filter lists the rows there are, and `(M not listed)` follows it in
 * muted text, which also describes the button (`aria-describedby`).
 */
function CountsLine({ counts, status, dropJob, onFilter }: Readonly<CountsLineProps>): ReactElement {
  const unlistedId = useId();
  const shown = FILTERS.filter((f) => !HIDDEN_AT_ZERO.has(f.key) || (counts[f.key] ?? 0) > 0);
  const unlisted = dropJob ? (counts.skippedUnlisted ?? 0) : 0;
  const allUnlisted = unlisted > 0 && unlisted === (counts.skipped ?? 0);
  const someUnlisted = unlisted > 0 && !allUnlisted;
  const labelOf = (f: (typeof FILTERS)[number]): string => (f.key === 'all' && unlisted > 0 ? 'Listed' : f.label);
  return (
    <fieldset className="mb-1 min-w-0">
      <legend className="sr-only">Filter by state</legend>
      {shown.map((f, i) => (
        <Fragment key={f.key}>
          {i > 0 && ' · '}
          {f.key === 'skipped' && allUnlisted ? (
            <span>{`${f.label} ${counts[f.key] ?? 0} (not listed)`}</span>
          ) : (
            <button
              type="button"
              aria-pressed={status === f.status}
              aria-describedby={f.key === 'skipped' && someUnlisted ? unlistedId : undefined}
              className={PRESSABLE}
              onClick={() => onFilter(f.status)}
            >
              {`${labelOf(f)} ${counts[f.key] ?? 0}`}
            </button>
          )}
          {f.key === 'skipped' && someUnlisted && (
            <>
              {' '}
              <span id={unlistedId} className={MUTED}>{`(${unlisted} not listed)`}</span>
            </>
          )}
        </Fragment>
      ))}
    </fieldset>
  );
}

interface ChainedList {
  /** The rows of the page asked for and of the pages looked through after it, each once. */
  rows: readonly JobFileItem[];
  /** Those of them that show. */
  shown: readonly JobFileItem[];
  /** The last page held: later than the page asked for when the list looked on. */
  last: ListBody | undefined;
  /** The list is asking for more pages by itself. */
  wants: boolean;
  /** The request that stopped the chain, for the url being looked through. */
  failed: { url: string; message: string } | undefined;
  /** Clears `failed`, which starts the chain again. */
  retry: () => void;
}

/**
 * The list's chain: while skipped files are hidden (and the stored choice is known: `looksOn`), pages remain and fewer
 * rows show than a page holds, the next page is asked for through the pager's own request, one at a time (the effect runs
 * again for the page that arrives), aborted when the tab goes, when skipped files stop being hidden and when the filters,
 * the view or the page change; its requests are marked automatic. Pages are kept per url, each row once, and dropped when
 * skipped files show again. While a page loads `url` is that of the list still drawn (`current` is false and nothing is
 * asked), so the rows drawn keep the pages the chain held for them.
 */
function useChainedList(o: {
  jobId: number;
  url: string;
  status: string | undefined;
  q: string;
  /** The list drawn: the answer to `url`, or the one before it while that loads (`current` says which). */
  list: ListBody | undefined;
  /** `list` answers `url`: only then does the chain look on. */
  current: boolean;
  listView: boolean;
  hide: boolean;
  looksOn: boolean;
  opened: number | undefined;
}): ChainedList {
  const { jobId, url, status, q, list, current, listView, hide, looksOn, opened } = o;
  /** The pages the list asked for by itself after the page of `url`, in order; they belong to that url alone. */
  const [chained, setChained] = useState<{ url: string; pages: ListBody[] }>();
  const [chainError, setChainError] = useState<{ url: string; message: string }>();
  const pages = hide && chained?.url === url ? chained.pages : NO_PAGES;
  const last = pages.at(-1) ?? list;
  const rows = list === undefined ? NO_ROWS : appendedRows(list.items, pages);
  const shown = hide ? withoutSkipped(rows, (item) => isHiddenFile(isSkippedRow(item), item.id, opened)) : rows;
  const failed = chainError?.url === url ? chainError : undefined;
  const more = last !== undefined && last.page * last.per_page < last.total;
  const wants = listView && current && failed === undefined && list !== undefined && needsMore({ hiding: looksOn, more, visible: shown.length, wanted: list.per_page });
  const nextPage = last === undefined ? 0 : last.page + 1;
  useEffect(() => {
    if (!hide) setChained(undefined);
  }, [hide]);
  useEffect(() => {
    if (!wants) return;
    const controller = new AbortController();
    const next = `/api/jobs/${jobId}/files${filtersQuery(status, q, { page: String(nextPage) })}`;
    api<ListBody>(next, { signal: controller.signal, automatic: true })
      .then((body) => {
        if (!controller.signal.aborted) setChained((held) => ({ url, pages: held?.url === url ? [...held.pages, body] : [body] }));
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setChainError({ url, message: errorText(err, 'Could not load more files') });
      });
    return () => controller.abort();
  }, [wants, nextPage, url, jobId, status, q]);
  const retry = useCallback(() => setChainError(undefined), []);
  return { rows, shown, last, wants, failed, retry };
}

/**
 * What the box is told of what shows: `exception`, a skipped file the person opened shows although skipped files are
 * hidden (its row in the list; the folders on the way to it, `openedFolders` of them, in the tree), and `empty`, nothing
 * shows (no row; no folder) and no more is to come.
 */
function whatShows(
  o:
    | { tree: true; hide: boolean; openedFolders: number; allHidden: boolean }
    | { tree: false; hide: boolean; opened: number | undefined; rows: readonly JobFileItem[]; shown: readonly JobFileItem[]; wants: boolean },
): { exception: boolean; empty: boolean } {
  if (o.tree) return { exception: o.hide && o.openedFolders > 0, empty: o.allHidden };
  return {
    exception: o.hide && o.opened !== undefined && o.rows.some((item) => item.id === o.opened && isSkippedRow(item)),
    empty: o.hide && o.rows.length > 0 && o.shown.length === 0 && !o.wants,
  };
}

interface FilesTabProps {
  jobId: number;
  counts: Record<string, number>;
  exporters: ExporterName[];
  /** A drop-folder job: its files already imported are counted by the job and have no rows. */
  dropJob?: boolean;
}

/**
 * Every file found on the card: filter links with the job's counts, a filename search, a
 * list/tree toggle and the current view as CSV. The list pages 200 at a time; the tree shows
 * the folders of every matching file. Filters, search and paging stay in this component. A
 * thumbnail strip click (`aim:show-file`, or the URL's `#file-<rowid>` changing) switches to the
 * list with no filter and no search, opens the page that holds the file's row and scrolls it into
 * view (R122). A drop-folder job (`dropJob`) lists only the files it acted on: while some are not
 * listed its All link reads Listed, and its Skipped entry tells the listed from the unlisted
 * (`CountsLine`; R245, R292, R300). The Skipped filter is the person asking for skipped files: while it is the
 * selected state the job page's "Hide skipped" counts as off (`useReportFiles`). While skipped files are hidden the
 * list looks on by itself: when fewer rows show than a page holds and pages remain it asks for the next page, through
 * the request the pager makes, one at a time, until a page's worth shows or the last page is held; the rows append
 * under the page asked for and the pager's Next goes on from the last page held. The chain is aborted when the tab
 * goes, when skipped files stop being hidden and when the filters or the page change; a failed page stops it, says so
 * and offers "Try again". A skipped file the person opens (a tile click, a `#file-<rowid>` link) shows although skipped
 * files are hidden (`useMarkOpened`), until they open another or change the filter or search; a tile of a skipped file
 * clicked while Skipped is selected keeps that selection. The pager's Prev goes back to the page the person came from.
 * The tree follows the box too: the server gives each folder the number of skipped files beneath it, and while skipped
 * files are hidden a folder of only skipped files is left out, any other says how many show of how many and how many
 * are hidden (`shownTree`); a skipped file the person opened keeps the folders on the way to it (`useOpenedDirs`).
 */
export function FilesTab({ jobId, counts, exporters, dropJob = false }: Readonly<FilesTabProps>): ReactElement {
  const [status, setStatus] = useState<string>();
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState(''); // what was typed, once typing settles
  const [view, setView] = useState<View>('list');
  const [page, setPage] = useState(1);
  // A strip click's row, or the row the URL's hash names as the tab mounts: the list is the page that holds it.
  const [around, setAround] = useState<number | undefined>(hashedOnMount);
  const [loaded, setLoaded] = useState<Loaded>();
  /** The first page of each run the person left by Next, so Prev goes back to where they were rather than a page they have seen. */
  const [trail, setTrail] = useState<number[]>([]);
  const hide = useHidesSkipped();
  const looksOn = useLooksOn();
  const opened = useOpenedFile();
  const mark = useMarkOpened();

  useEffect(() => {
    if (typed === q) return;
    const timer = setTimeout(() => {
      setQ(typed);
      setPage(1);
      setAround(undefined);
      setTrail([]);
      mark(undefined);
    }, SEARCH_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [typed, q, mark]);

  const extra: Record<string, string> = {};
  if (view === 'tree') extra.view = 'tree';
  else if (around !== undefined) extra.around = String(around);
  else if (page > 1) extra.page = String(page);
  const url = `/api/jobs/${jobId}/files${filtersQuery(status, q, extra)}`;

  useEffect(() => {
    let stale = false;
    api<ListBody | TreeBody>(url)
      .then((body) => {
        if (stale) return;
        if ('tree' in body) {
          setLoaded({ url, tree: body.tree });
        } else {
          setLoaded({ url, list: body });
          setPage(body.page); // for `around`, the page that holds the row: Prev and Next go on from it
        }
      })
      .catch((err: unknown) => {
        if (!stale) setLoaded({ url, error: errorText(err) });
      });
    return () => {
      stale = true;
    };
  }, [url]);

  const { drawn, current: list } = drawnList(loaded, url, view);
  const treeBody = loaded !== undefined && 'tree' in loaded ? loaded.tree : undefined;
  const openedPath = useOpenedDirs(jobId, opened, hide && view === 'tree');
  const treeAllHidden = treeBody !== undefined && everyFolderHidden(treeBody, hide, openedPath);
  const { rows, shown, last, wants, failed, retry } = useChainedList({
    jobId,
    url: drawn?.url ?? url,
    status,
    q,
    list: drawn?.list,
    current: list !== undefined,
    listView: view === 'list',
    hide,
    looksOn,
    opened,
  });
  // The box is told only of a list that answers `url`: while the next page loads it knows nothing of it.
  const known = list === undefined ? { rows: NO_ROWS, shown: NO_ROWS } : { rows, shown };
  useReportFiles({
    skippedSelected: status === 'skipped',
    tree: view === 'tree',
    ...whatShows(
      view === 'tree'
        ? { tree: true, hide, openedFolders: openedPath?.length ?? 0, allHidden: treeAllHidden }
        : { tree: false, hide, opened, rows: known.rows, shown: known.shown, wants },
    ),
    ...(wants ? { looking: { looked: last === undefined ? 0 : Math.min(last.page * last.per_page, last.total), total: last?.total ?? 0 } } : {}),
  });

  // A strip click: the list, with no filter and no search, at the page that holds the row.
  // A skipped file's tile clicked while Skipped is selected keeps that selection (the row is in it); any other opening
  // clears the filter, and a skipped file it then finds hidden shows as the one the person opened (`mark`).
  const open = useCallback(
    (rowid: number, skipped: boolean): void => {
      setView('list');
      setStatus((current) => (skipped && current === 'skipped' ? current : undefined));
      setTyped('');
      setQ('');
      setAround(rowid);
      setTrail([]);
      mark(rowid);
    },
    [mark],
  );
  useShownRow(loaded, url, rows.length, open, mark, (rowid) => rows.some((item) => item.id === rowid && isSkippedRow(item)));

  const filter = (next: string | undefined): void => {
    setStatus(next);
    setPage(1);
    setAround(undefined);
    setTrail([]);
    mark(undefined);
  };
  const toPage = (next: number): void => {
    setPage(next);
    setAround(undefined);
  };
  const next = (): void => {
    if (list === undefined || last === undefined) return;
    setTrail((t) => [...t, list.page]);
    toPage(last.page + 1);
  };
  const prev = (): void => {
    if (list === undefined) return;
    toPage(Math.max(1, trail.at(-1) ?? list.page - 1));
    setTrail((t) => t.slice(0, -1));
  };

  return (
    <section className="mb-4">
      <h2 className="mb-1 font-semibold">Files</h2>
      <CountsLine counts={counts} status={status} dropJob={dropJob} onFilter={filter} />
      <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
        <input
          type="search"
          aria-label="Filename contains"
          placeholder="Filename contains…"
          value={typed}
          onChange={(e: ChangeEvent<HTMLInputElement>) => setTyped(e.target.value)}
        />
        <fieldset className="flex gap-2">
          <legend className="sr-only">View</legend>
          <button type="button" aria-pressed={view === 'list'} className={PRESSABLE} onClick={() => setView('list')}>
            List
          </button>
          <button type="button" aria-pressed={view === 'tree'} className={PRESSABLE} onClick={() => setView('tree')}>
            Tree
          </button>
        </fieldset>
        <a href={`/api/jobs/${jobId}/files${filtersQuery(status, q, { format: 'csv' })}`}>Download CSV</a>
      </div>
      {/* Always mounted, so a screen reader hears "Loading…" when it arrives (the table stays on screen under it). */}
      <div aria-live="polite" data-files-loading>
        {loaded?.url !== url && <p className={MUTED}>Loading…</p>}
      </div>
      {loaded !== undefined && 'error' in loaded && (
        <p role="alert" className={ERROR}>
          {loaded.error}
        </p>
      )}
      {treeBody !== undefined && <FileTree tree={treeBody} hide={hide} opened={openedPath} />}
      {drawn !== undefined && last !== undefined && (
        <>
          {/* While the next answer loads the rows drawn are the last ones answered (under the filters just chosen, perhaps): busy. */}
          <div aria-busy={list === undefined}>
            <FileList rows={rows} items={shown} looking={wants} exporters={exporters} />
          </div>
          {failed !== undefined && (
            <p role="alert" className={`mt-1 ${ERROR}`}>
              {failed.message}{' '}
              <Button size="sm" onClick={() => retry()}>
                Try again
              </Button>
            </p>
          )}
          {last.total > last.per_page && (
            <Pager list={drawn.list} last={last} hidden={rows.length - shown.length} onPrev={prev} onNext={next} />
          )}
        </>
      )}
    </section>
  );
}
