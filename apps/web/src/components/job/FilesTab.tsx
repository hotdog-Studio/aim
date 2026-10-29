'use client';

import { Fragment, useEffect, useRef, useState } from 'react';
import type { ChangeEvent, ReactElement, RefObject } from 'react';
import type { TreeNode } from '@aim/core/layout';
import { ApiError, api } from '../../lib/api.ts';
import type { JobFileItem } from '../../server/queries.ts';
import { Button } from '../ui/Button.tsx';
import { Table } from '../ui/Table.tsx';
import { FileRow } from './FileRow.tsx';
import type { ExporterName } from './FileRow.tsx';
import { FileTree } from './FileTree.tsx';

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

/** The filter links, in order; Partial shows only when some files are partial. */
const FILTERS: ReadonlyArray<{ key: string; label: string; status?: string }> = [
  { key: 'all', label: 'All' },
  { key: 'imported', label: 'Imported', status: 'imported' },
  { key: 'partial', label: 'Partial', status: 'partial' },
  { key: 'skipped', label: 'Skipped', status: 'skipped' },
  { key: 'ignored', label: 'Ignored', status: 'ignored' },
  { key: 'failed', label: 'Failed', status: 'failed' },
];

const SEARCH_SETTLE_MS = 300;

// Buttons that read as links; the pressed one is the filter or view in force.
const LINK_BUTTON =
  'cursor-pointer text-blue-700 hover:underline dark:text-blue-400 ' +
  'aria-pressed:font-semibold aria-pressed:text-zinc-900 aria-pressed:no-underline dark:aria-pressed:text-zinc-100';

/** `?status=…&q=…` (only the filters in force), plus whatever `extra` adds. */
function filtersQuery(status: string | undefined, q: string, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams(extra);
  if (status !== undefined) params.set('status', status);
  if (q !== '') params.set('q', q);
  const query = params.toString();
  return query === '' ? '' : `?${query}`;
}

function errorText(err: unknown): string {
  return `Could not load the files: ${err instanceof ApiError ? err.message : 'cannot reach AIM'}`;
}

/** `#file-<rowid>`: the row a thumbnail strip tile points at. */
const ROW_HASH = /^#file-\d+$/;

/**
 * Scrolls the row the URL's `#file-<rowid>` names to the middle of the view (the browser's own
 * jump leaves it under the table's sticky header), once per hash: `shownFor` holds the hash
 * whose row was last shown. A row that is not rendered (another page or filter) is left alone.
 */
function showHashedRow(shownFor: RefObject<string | undefined>): void {
  const hash = window.location.hash;
  if (!ROW_HASH.test(hash) || hash === shownFor.current) return;
  const row = document.getElementById(hash.slice(1));
  if (row === null) return;
  row.scrollIntoView({ block: 'center' });
  shownFor.current = hash;
}

/**
 * Shows the hashed row (`showHashedRow`) whenever the hash changes, and once rows load if it was
 * not shown yet: a strip click before the rows arrive still lands on its row, and a later filter
 * or page change does not jump back to it.
 */
function useHashedRow(loaded: Loaded | undefined): void {
  const shownFor = useRef<string>(undefined);
  useEffect(() => {
    const onHashChange = (): void => {
      shownFor.current = undefined;
      showHashedRow(shownFor);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);
  useEffect(() => {
    if (loaded !== undefined && 'list' in loaded) showHashedRow(shownFor);
  }, [loaded]);
}

function Pager({ list, onPage }: Readonly<{ list: ListBody; onPage: (page: number) => void }>): ReactElement {
  const from = (list.page - 1) * list.per_page + 1;
  const to = Math.min(list.page * list.per_page, list.total);
  return (
    <p className="mt-1 flex items-center gap-2">
      <span>{`Showing ${from}–${to} of ${list.total}`}</span>
      <Button size="sm" disabled={list.page <= 1} onClick={() => onPage(list.page - 1)}>
        Prev
      </Button>
      <Button size="sm" disabled={to >= list.total} onClick={() => onPage(list.page + 1)}>
        Next
      </Button>
    </p>
  );
}

function FileList({ list, exporters }: Readonly<{ list: ListBody; exporters: ExporterName[] }>): ReactElement {
  if (list.items.length === 0) return <p className="text-zinc-600 dark:text-zinc-400">No files</p>;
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
        {list.items.map((item) => (
          <FileRow key={item.id} item={item} exporters={exporters} />
        ))}
      </tbody>
    </Table>
  );
}

/**
 * Every file found on the card: filter links with the job's counts, a filename search, a
 * list/tree toggle and the current view as CSV. The list pages 200 at a time; the tree shows
 * the folders of every matching file. Filters, search and paging stay in this component. The
 * row the URL's `#file-<rowid>` names (a thumbnail strip click) is scrolled into view.
 */
export function FilesTab({
  jobId,
  counts,
  exporters,
}: Readonly<{ jobId: number; counts: Record<string, number>; exporters: ExporterName[] }>): ReactElement {
  const [status, setStatus] = useState<string>();
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState(''); // what was typed, once typing settles
  const [view, setView] = useState<View>('list');
  const [page, setPage] = useState(1);
  const [loaded, setLoaded] = useState<Loaded>();

  useEffect(() => {
    if (typed === q) return;
    const timer = setTimeout(() => {
      setQ(typed);
      setPage(1);
    }, SEARCH_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [typed, q]);

  const extra: Record<string, string> = view === 'tree' ? { view: 'tree' } : {};
  if (view === 'list' && page > 1) extra.page = String(page);
  const url = `/api/jobs/${jobId}/files${filtersQuery(status, q, extra)}`;

  useEffect(() => {
    let stale = false;
    api<ListBody | TreeBody>(url)
      .then((body) => {
        if (!stale) setLoaded('tree' in body ? { url, tree: body.tree } : { url, list: body });
      })
      .catch((err: unknown) => {
        if (!stale) setLoaded({ url, error: errorText(err) });
      });
    return () => {
      stale = true;
    };
  }, [url]);
  useHashedRow(loaded);

  const filter = (next: string | undefined): void => {
    setStatus(next);
    setPage(1);
  };
  const shown = FILTERS.filter((f) => f.key !== 'partial' || (counts.partial ?? 0) > 0);

  return (
    <section className="mb-4">
      <h2 className="mb-1 font-semibold">Files</h2>
      <fieldset className="mb-1 min-w-0">
        <legend className="sr-only">Filter by state</legend>
        {shown.map((f, i) => (
          <Fragment key={f.key}>
            {i > 0 && ' · '}
            <button type="button" aria-pressed={status === f.status} className={LINK_BUTTON} onClick={() => filter(f.status)}>
              {`${f.label} ${counts[f.key] ?? 0}`}
            </button>
          </Fragment>
        ))}
      </fieldset>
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
          <button type="button" aria-pressed={view === 'list'} className={LINK_BUTTON} onClick={() => setView('list')}>
            List
          </button>
          <button type="button" aria-pressed={view === 'tree'} className={LINK_BUTTON} onClick={() => setView('tree')}>
            Tree
          </button>
        </fieldset>
        <a href={`/api/jobs/${jobId}/files${filtersQuery(status, q, { format: 'csv' })}`}>Download CSV</a>
      </div>
      {loaded?.url !== url && <p className="text-zinc-600 dark:text-zinc-400">Loading…</p>}
      {loaded !== undefined && 'error' in loaded && (
        <p role="alert" className="text-red-700 dark:text-red-400">
          {loaded.error}
        </p>
      )}
      {loaded !== undefined && 'tree' in loaded && <FileTree tree={loaded.tree} />}
      {loaded !== undefined && 'list' in loaded && (
        <>
          <FileList list={loaded.list} exporters={exporters} />
          {loaded.list.total > loaded.list.per_page && <Pager list={loaded.list} onPage={setPage} />}
        </>
      )}
    </section>
  );
}
