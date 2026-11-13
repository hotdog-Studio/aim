'use client';

import { useEffect, useRef, useState } from 'react';
import type { ReactElement, Ref } from 'react';
import { api, errorMessages } from '../../lib/api.ts';
import { shownFiles } from '../../lib/hide-skipped.ts';
import { STRIP_PAGE_SIZE } from '../../lib/thumb-strip.ts';
import type { StripFile } from '../../server/queries.ts';
import { Button } from '../ui/Button.tsx';
import { FOCUS_RING } from '../ui/focusRing.ts';
import { ERROR, MUTED } from '../ui/text.ts';
import { useHidesSkipped } from './HideSkipped.tsx';

/** The window event a tile click sends, naming its file: the Files tab brings the file's row into view (R122). */
export const SHOW_FILE_EVENT = 'aim:show-file';

export interface ShowFileDetail {
  rowid: number;
}

const TILE =
  'flex size-24 items-center justify-center overflow-hidden rounded-sm border border-zinc-300 bg-zinc-100 text-zinc-600 ' +
  `hover:border-blue-600 ${FOCUS_RING} ` +
  'dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-400';

/**
 * A 96 px square linking to the file's row in the Files tab: its thumbnail, else its kind in
 * words, also when the thumbnail turns out to be gone (cleared since the page was read). Its name
 * is the file's path (after the kind, when that is all it shows), so no two tiles read alike.
 */
function Tile({ file, ref }: Readonly<{ file: StripFile; ref?: Ref<HTMLAnchorElement> }>): ReactElement {
  const [gone, setGone] = useState(false);
  // The hash changes only for another tile; the event goes on every click, the same tile again too.
  const show = (): void => {
    window.dispatchEvent(new CustomEvent<ShowFileDetail>(SHOW_FILE_EVENT, { detail: { rowid: file.rowid } }));
  };
  return (
    <a ref={ref} href={`#file-${file.rowid}`} className={TILE} onClick={show}>
      {file.thumb && !gone ? (
        <img
          src={`/api/thumbs/${file.rowid}`}
          alt={file.relpath || file.kind}
          loading="lazy"
          width={96}
          height={96}
          className="size-full object-cover"
          onError={() => setGone(true)}
        />
      ) : (
        <>
          {file.kind}
          <span className="sr-only">{` ${file.relpath}`}</span>
        </>
      )}
    </a>
  );
}

/** The route's answer: the next tiles, and how many the job holds in all now. */
interface StripPage {
  items: StripFile[];
  total: number;
}

/** `files` with `more` after them, a tile once however often the pages repeat it. */
const appended = (files: readonly StripFile[], more: readonly StripFile[]): StripFile[] => {
  const held = new Set(files.map((f) => f.rowid));
  return [...files, ...more.filter((f) => !held.has(f.rowid))];
};

/**
 * The job's thumbnail strip, under the summary tiles. The page carries the first 60 tiles and the
 * job's `total` (R170); the rest come from `GET /api/jobs/<id>/strip`, 60 at a time, when the end
 * of the grid scrolls into view (an IntersectionObserver) or at "Load more (N more)", the keyboard's
 * way, which hands the focus to the first tile it adds. A failed load says so, stops the automatic
 * loading and leaves "Load more" to try again; a page shorter than asked for is the end. A click on
 * a tile sets `location.hash` to `file-<rowid>` and sends `aim:show-file`, on which the Files tab opens
 * the page that holds the file's row and scrolls to it. Nothing for a job without files. While the page hides
 * skipped files (`useHidesSkipped`) their tiles are left out of the grid here, in the browser only: they are
 * still loaded and counted, and "Load more (N more)" counts them. A grid whose every loaded tile is hidden, with
 * nothing more to load, says so instead of showing nothing.
 */
export function ThumbStrip({
  jobId,
  files,
  total: initialTotal,
  ready = 0,
}: Readonly<{ jobId: number; files: StripFile[]; total: number; ready?: number }>): ReactElement | null {
  const [tiles, setTiles] = useState(files);
  const [total, setTotal] = useState(initialTotal);
  const [finished, setFinished] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  /** The tile to focus once it is drawn: the first one a "Load more" click added, or the last when it added none. */
  const [focusRowid, setFocusRowid] = useState<number>();
  /** The button had the focus when a load began and is disabled until it ends: it takes the focus back. */
  const [refocusButton, setRefocusButton] = useState(false);
  /** Every tile a keyboard "Load more" added is hidden and the strip ended: the note takes the focus the button leaves. */
  const [focusNote, setFocusNote] = useState(false);
  const hide = useHidesSkipped();
  const busy = useRef(false);
  const end = useRef<HTMLDivElement>(null);
  const focusTile = useRef<HTMLAnchorElement>(null);
  const note = useRef<HTMLParagraphElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  // The page refreshes in place when its job ends (R132) and Next keeps this state across it, so
  // what the server now sends replaces what is held, loaded pages included: other first tiles, a
  // new total, or another count of thumbnails made (`ready`, which covers the rows of later pages
  // too). The same data again (any other re-render) changes nothing.
  const firstTiles = files.map((f) => (f.thumb ? `${f.rowid}t` : String(f.rowid))).join(',');
  const signature = [initialTotal, ready, firstTiles].join('|');
  const [seen, setSeen] = useState(signature);
  if (seen !== signature) {
    setSeen(signature);
    setTiles(files);
    setTotal(initialTotal);
    setFinished(false);
    setError(undefined);
  }

  async function loadMore(keyboard: boolean): Promise<void> {
    if (busy.current) return;
    busy.current = true;
    setLoading(true);
    setError(undefined);
    try {
      const after = tiles.at(-1)?.rowid ?? 0;
      const page = await api<StripPage>(`/api/jobs/${jobId}/strip?after=${after}&limit=${STRIP_PAGE_SIZE}`);
      const next = appended(tiles, page.items);
      const ends = page.items.length < STRIP_PAGE_SIZE;
      if (keyboard) {
        // A hidden tile cannot take the focus: the first added one that shows, else (the strip ended) the last one
        // held that shows or the note, else the button again.
        const added = shownFiles(next.slice(tiles.length), hide, (f) => f.skipped).at(0);
        const kept = shownFiles(tiles, hide, (f) => f.skipped).at(-1);
        if (added !== undefined) setFocusRowid(added.rowid);
        else if (!ends) setRefocusButton(true);
        else if (kept !== undefined) setFocusRowid(kept.rowid); // the button goes with the end of the strip
        else setFocusNote(true);
      }
      setTiles(next);
      setTotal(page.total);
      if (ends) setFinished(true);
    } catch (err) {
      setError(errorMessages(err)[0]);
      if (keyboard) setRefocusButton(true);
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }

  const more = !finished && tiles.length < total;
  const latest = useRef(loadMore);
  latest.current = loadMore;
  // Watched again after every page: an observer reports only a change, so one that already sees the
  // end in view would never ask for the next page.
  useEffect(() => {
    const node = end.current;
    if (!more || error !== undefined || node === null || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) void latest.current(false);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [more, error, tiles.length]);
  useEffect(() => {
    if (refocusButton && !loading) {
      button.current?.focus();
      setRefocusButton(false);
    }
  }, [refocusButton, loading]);
  useEffect(() => {
    if (focusNote) {
      note.current?.focus();
      setFocusNote(false);
    }
  }, [focusNote]);
  useEffect(() => {
    if (focusRowid !== undefined) {
      focusTile.current?.focus();
      setFocusRowid(undefined);
    }
  }, [focusRowid]);

  if (tiles.length === 0) return null;
  const listId = `job-${jobId}-thumbs`;
  const shown = shownFiles(tiles, hide, (f) => f.skipped);
  return (
    <section aria-label="Thumbnails" className="mb-4">
      {shown.length > 0 && (
        <ul id={listId} className="flex flex-wrap gap-1">
          {shown.map((file) => (
            <li key={file.rowid}>
              <Tile file={file} ref={file.rowid === focusRowid ? focusTile : undefined} />
            </li>
          ))}
        </ul>
      )}
      {shown.length === 0 && !more && (
        <p ref={note} tabIndex={-1} data-strip-note className={MUTED}>
          No thumbnails to show: every file was skipped.
        </p>
      )}
      {more && <div ref={end} data-strip-end aria-hidden="true" className="h-px" />}
      {error !== undefined && (
        <p role="alert" className={`mt-1 ${ERROR}`}>
          Could not load more: {error}
        </p>
      )}
      {more && (
        <Button ref={button} className="mt-1" aria-controls={shown.length > 0 ? listId : undefined} loading={loading} onClick={() => void loadMore(true)}>
          {`Load more (${total - tiles.length} more)`}
        </Button>
      )}
    </section>
  );
}
