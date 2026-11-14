'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement, Ref } from 'react';
import { api, errorMessages } from '../../lib/api.ts';
import { isHiddenFile, needsMore, withoutSkipped } from '../../lib/hide-skipped.ts';
import { STRIP_MAX_LIMIT, STRIP_PAGE_SIZE } from '../../lib/thumb-strip.ts';
import type { StripFile } from '../../server/queries.ts';
import { Button } from '../ui/Button.tsx';
import { FOCUS_RING } from '../ui/focusRing.ts';
import { ERROR, MUTED } from '../ui/text.ts';
import { useHidesSkipped, useLooksOn, useOpenedFile, useReportGrid } from './HideSkipped.tsx';

/** The window event a tile click sends, naming its file: the Files tab brings the file's row into view (R122). */
export const SHOW_FILE_EVENT = 'aim:show-file';

export interface ShowFileDetail {
  rowid: number;
  /** The tile's file is a skipped one: the Files tab keeps the Skipped filter when that is what it shows, so the row stays. */
  skipped: boolean;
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
    window.dispatchEvent(new CustomEvent<ShowFileDetail>(SHOW_FILE_EVENT, { detail: { rowid: file.rowid, skipped: file.skipped } }));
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
 * way, which hands the focus to the first tile it adds that shows. A failed load says so, stops the automatic
 * loading and leaves "Load more" to try again; a page shorter than asked for is the end. A click on
 * a tile sets `location.hash` to `file-<rowid>` and sends `aim:show-file`, on which the Files tab opens
 * the page that holds the file's row and scrolls to it. Nothing for a job without files.
 *
 * While the page hides skipped files (`useHidesSkipped`) their tiles are left out of the grid, in the browser only
 * (but for the one the person opened, `useOpenedFile`), and the strip keeps on looking for tiles that show: while
 * fewer show than a page holds (60, a page more after each "Load more") and pages remain, it asks for the next one
 * itself, one request at a time, through the same request "Load more" makes but for its `limit`, the most the route
 * allows (200: a job of 10 000 skipped files takes 50 requests, not 166). That chain is aborted when the page is left,
 * when skipped files stop being hidden and when the page's data is replaced (a response that still arrives is dropped
 * by a generation check); a failed page stops it and shows the usual error. The button reads "Load more
 * (N left to look through)", for N counts files, not tiles that will show. A grid whose every loaded tile is hidden,
 * with nothing more to load, says so instead of showing nothing.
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
  /** How many tiles should show before the strip stops looking for more by itself: a page, a page more after each "Load more". */
  const [wanted, setWanted] = useState(STRIP_PAGE_SIZE);
  /** Counts the data sets the page has handed over: a response for an earlier one is dropped when it arrives. */
  const [generation, setGeneration] = useState(0);
  /** The index of the first tile a keyboard "Load more" will add: the focus goes to a tile that shows from there on, once the looking is done. */
  const [focusFrom, setFocusFrom] = useState<number>();
  /** The tile to focus once it is drawn. */
  const [focusRowid, setFocusRowid] = useState<number>();
  /** The button had the focus when a load began and is disabled until it ends: it takes the focus back. */
  const [refocusButton, setRefocusButton] = useState(false);
  /** Every tile a keyboard "Load more" added is hidden and the strip ended: the note takes the focus the button leaves. */
  const [focusNote, setFocusNote] = useState(false);
  const hide = useHidesSkipped();
  const looksOn = useLooksOn();
  const opened = useOpenedFile();
  const generationNow = useRef(generation);
  generationNow.current = generation;
  const busy = useRef(false);
  const mounted = useRef(false);
  /** The request in flight, and whether the strip sent it on its own (the chain) rather than at a person's ask. */
  const inflight = useRef<{ controller: AbortController; chain: boolean }>(undefined);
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
    setWanted(STRIP_PAGE_SIZE);
    setFocusFrom(undefined);
    setGeneration((g) => g + 1);
  }

  const leftOut = (f: StripFile): boolean => isHiddenFile(f.skipped, f.rowid, opened);
  const shown = hide ? withoutSkipped(tiles, leftOut) : tiles;
  const more = !finished && tiles.length < total;
  const wants = needsMore({ hiding: looksOn, more, visible: shown.length, wanted }) && error === undefined;
  const hiddenHeld = useMemo(() => tiles.filter((f) => isHiddenFile(f.skipped, f.rowid, opened)).length, [tiles, opened]);

  async function loadMore(keyboard: boolean, chain = false): Promise<void> {
    if (busy.current) return;
    busy.current = true;
    const controller = new AbortController();
    const started = generationNow.current;
    const limit = chain ? STRIP_MAX_LIMIT : STRIP_PAGE_SIZE;
    inflight.current = { controller, chain };
    setLoading(true);
    setError(undefined);
    // A person's ask (or the end of the grid scrolling in) wants another screenful of tiles that show.
    if (!chain) setWanted(shown.length + STRIP_PAGE_SIZE);
    if (keyboard) setFocusFrom(tiles.length);
    try {
      const after = tiles.at(-1)?.rowid ?? 0;
      const page = await api<StripPage>(`/api/jobs/${jobId}/strip?after=${after}&limit=${limit}`, {
        signal: controller.signal,
        automatic: chain,
      });
      // Left, or no longer wanted, or the page's data was replaced meanwhile (the generation catches an answer that came
      // between the render that replaced it and the effect that aborts).
      if (controller.signal.aborted || generationNow.current !== started) return;
      const next = appended(tiles, page.items);
      // A page shorter than asked for is the end; so is a chained page that added nothing, which must never loop.
      const ends = page.items.length < limit || (chain && next.length === tiles.length);
      setTiles(next);
      setTotal(page.total);
      if (ends) setFinished(true);
    } catch (err) {
      if (controller.signal.aborted || generationNow.current !== started) return;
      setError(errorMessages(err)[0]);
    } finally {
      busy.current = false;
      if (inflight.current?.controller === controller) inflight.current = undefined;
      if (mounted.current) setLoading(false);
    }
  }

  const latest = useRef(loadMore);
  latest.current = loadMore;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      inflight.current?.controller.abort();
    };
  }, []);
  useEffect(() => {
    if (!hide && inflight.current?.chain) inflight.current.controller.abort();
  }, [hide]);
  useEffect(() => {
    inflight.current?.controller.abort();
  }, [signature]);
  // The chain: one request at a time, the next only when the one before has been taken in.
  useEffect(() => {
    if (wants && !loading) void latest.current(false, true);
  }, [wants, loading, tiles.length]);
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
  // Once a keyboard "Load more" and the looking it started are done: the first tile it added that shows takes the
  // focus; with none, the button again while pages remain, else the last tile held that shows, else the note.
  useEffect(() => {
    if (focusFrom === undefined || loading || wants) return;
    setFocusFrom(undefined);
    const isLeftOut = (f: StripFile): boolean => isHiddenFile(f.skipped, f.rowid, opened);
    const showing = (list: readonly StripFile[]): readonly StripFile[] => (hide ? withoutSkipped(list, isLeftOut) : list);
    const added = showing(tiles.slice(focusFrom)).at(0);
    const kept = showing(tiles.slice(0, focusFrom)).at(-1);
    if (error === undefined && added !== undefined) setFocusRowid(added.rowid);
    else if (error !== undefined || more) setRefocusButton(true);
    else if (kept === undefined) setFocusNote(true);
    else setFocusRowid(kept.rowid); // the button goes with the end of the strip
  }, [focusFrom, loading, wants, tiles, error, more, hide, opened]);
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
  useReportGrid({
    hidden: hiddenHeld,
    more,
    empty: tiles.length > 0 && shown.length === 0 && !more,
    ...(wants ? { looking: { looked: tiles.length, total } } : {}),
  });

  if (tiles.length === 0) return null;
  const listId = `job-${jobId}-thumbs`;
  const left = total - tiles.length;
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
          {hide ? `Load more (${left} left to look through)` : `Load more (${left} more)`}
        </Button>
      )}
    </section>
  );
}
