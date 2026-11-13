'use client';

import { Fragment, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ChangeEvent, ReactElement } from 'react';
import type { TreeNode } from '@aim/core/layout';
import { ApiError, api } from '../../lib/api.ts';
import { needsMore, shownFiles } from '../../lib/hide-skipped.ts';
import type { JobFileItem } from '../../server/queries.ts';
import { Button } from '../ui/Button.tsx';
import { Table } from '../ui/Table.tsx';
import { ERROR, LINK_BUTTON, MUTED } from '../ui/text.ts';
import { FileRow } from './FileRow.tsx';
import type { ExporterName } from './FileRow.tsx';
import { FileTree } from './FileTree.tsx';
import { useHidesSkipped, useLooksOn, useReportFiles } from './HideSkipped.tsx';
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
 * scrolled to once rows that hold it load. Each ask scrolls once: a later filter or page change
 * does not jump back to it.
 */
function useShownRow(loaded: Loaded | undefined, url: string, open: (rowid: number) => void): void {
  const [ask, setAsk] = useState<RowAsk>();
  const shown = useRef<RowAsk>(undefined);
  useEffect(() => {
    const rowid = hashedRowid();
    if (rowid !== undefined) setAsk({ rowid });
  }, []);
  useEffect(() => {
    const show = (rowid: number): void => {
      open(rowid);
      setAsk({ rowid });
    };
    const onShowFile = (event: Event): void => show((event as CustomEvent<ShowFileDetail>).detail.rowid);
    const onHashChange = (): void => {
      const rowid = hashedRowid();
      if (rowid !== undefined) show(rowid);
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
  }, [ask, loaded, url]);
}

const NO_PAGES: readonly ListBody[] = [];
const NO_ROWS: readonly JobFileItem[] = [];

/** A row of a skipped file, whatever the reason. */
const isSkippedRow = (item: JobFileItem): boolean => item.status === 'skipped';

/**
 * Prev, Next and where the rows shown come from. `list` is the page asked for and `last` the last page held, which is
 * later when the list looked on by itself (`hidden`: the rows of skipped files left out of what is shown).
 */
function Pager({ list, last, hidden, onPage }: Readonly<{ list: ListBody; last: ListBody; hidden: number; onPage: (page: number) => void }>): ReactElement {
  const from = (list.page - 1) * list.per_page + 1;
  const to = Math.min(last.page * last.per_page, last.total);
  const skippedHidden = hidden > 0 ? `, ${hidden} skipped hidden` : '';
  return (
    <p className="mt-1 flex items-center gap-2">
      <span>{`Showing ${from}–${to} of ${list.total}${skippedHidden}`}</span>
      <Button size="sm" disabled={list.page <= 1} onClick={() => onPage(list.page - 1)}>
        Prev
      </Button>
      <Button size="sm" disabled={to >= list.total} onClick={() => onPage(last.page + 1)}>
        Next
      </Button>
    </p>
  );
}

/**
 * The rows of the pages held. While the page hides skipped files (`useHidesSkipped`) the rows of skipped files are
 * left out here, in the browser only; `looking`: the list is asking for more pages by itself, so an empty list is not
 * yet the end.
 */
function FileList({ rows, looking, exporters }: Readonly<{ rows: readonly JobFileItem[]; looking: boolean; exporters: ExporterName[] }>): ReactElement {
  const hide = useHidesSkipped();
  if (rows.length === 0) return <p className={MUTED}>No files</p>;
  const items = shownFiles(rows, hide, isSkippedRow);
  if (items.length === 0) {
    return <p className={MUTED}>{looking ? 'Looking for files that were not skipped…' : 'No files to show: every file listed here was skipped.'}</p>;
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
 * and offers "Try again". The tree is built by the server with no state per file: it is not filtered.
 */
export function FilesTab({ jobId, counts, exporters, dropJob = false }: Readonly<FilesTabProps>): ReactElement {
  const [status, setStatus] = useState<string>();
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState(''); // what was typed, once typing settles
  const [view, setView] = useState<View>('list');
  const [page, setPage] = useState(1);
  const [around, setAround] = useState<number>(); // a strip click's row: the list is the page that holds it
  const [loaded, setLoaded] = useState<Loaded>();
  /** The pages the list asked for by itself after the page of `url`, in order (the chain); they belong to that url alone. */
  const [chained, setChained] = useState<{ url: string; pages: ListBody[] }>();
  /** The chain's failed request, for the url it was looking through. */
  const [chainError, setChainError] = useState<{ url: string; message: string }>();
  const hide = useHidesSkipped();
  const looksOn = useLooksOn();

  useEffect(() => {
    if (typed === q) return;
    const timer = setTimeout(() => {
      setQ(typed);
      setPage(1);
      setAround(undefined);
    }, SEARCH_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [typed, q]);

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

  const list = loaded?.url === url && 'list' in loaded ? loaded.list : undefined;
  const chainedPages = hide && chained?.url === url ? chained.pages : NO_PAGES;
  const last = chainedPages.at(-1) ?? list;
  const rows = list === undefined ? NO_ROWS : [...list.items, ...chainedPages.flatMap((p) => p.items)];
  const hasMore = last !== undefined && last.page * last.per_page < last.total;
  const shown = shownFiles(rows, hide, isSkippedRow);
  const failed = chainError?.url === url ? chainError : undefined;
  const wants =
    view === 'list' && failed === undefined && list !== undefined && needsMore({ hiding: looksOn, more: hasMore, visible: shown.length, wanted: list.per_page });
  const nextPage = last === undefined ? 0 : last.page + 1;
  const looked = last === undefined ? 0 : Math.min(last.page * last.per_page, last.total);
  useReportFiles({
    skippedSelected: status === 'skipped',
    tree: view === 'tree',
    ...(wants ? { looking: { looked, total: list?.total ?? 0 } } : {}),
  });

  // The chain: the next page, one request at a time (the effect runs again for the page that arrives).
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

  // A strip click: the list, with no filter and no search, at the page that holds the row.
  const open = useCallback((rowid: number): void => {
    setView('list');
    setStatus(undefined);
    setTyped('');
    setQ('');
    setAround(rowid);
  }, []);
  useShownRow(loaded, url, open);

  const filter = (next: string | undefined): void => {
    setStatus(next);
    setPage(1);
    setAround(undefined);
  };
  const toPage = (next: number): void => {
    setPage(next);
    setAround(undefined);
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
      {loaded?.url !== url && <p className={MUTED}>Loading…</p>}
      {loaded !== undefined && 'error' in loaded && (
        <p role="alert" className={ERROR}>
          {loaded.error}
        </p>
      )}
      {loaded !== undefined && 'tree' in loaded && <FileTree tree={loaded.tree} />}
      {list !== undefined && last !== undefined && (
        <>
          <FileList rows={rows} looking={wants} exporters={exporters} />
          {failed !== undefined && (
            <p role="alert" className={`mt-1 ${ERROR}`}>
              {failed.message}{' '}
              <Button size="sm" onClick={() => setChainError(undefined)}>
                Try again
              </Button>
            </p>
          )}
          {list.total > list.per_page && (
            <Pager list={list} last={last} hidden={rows.length - shown.length} onPage={toPage} />
          )}
        </>
      )}
    </section>
  );
}
