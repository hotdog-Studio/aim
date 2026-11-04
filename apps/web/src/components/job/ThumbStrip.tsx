'use client';

import { useEffect, useRef, useState } from 'react';
import type { ReactElement, Ref } from 'react';
import type { StripFile } from '../../server/queries.ts';
import { Button } from '../ui/Button.tsx';

/** Tiles shown before "Show all". */
const FIRST_TILES = 60;

/** The window event a tile click sends, naming its file: the Files tab brings the file's row into view (R122). */
export const SHOW_FILE_EVENT = 'aim:show-file';

export interface ShowFileDetail {
  rowid: number;
}

const TILE =
  'flex size-24 items-center justify-center overflow-hidden rounded-sm border border-zinc-300 bg-zinc-100 text-zinc-600 ' +
  'hover:border-blue-600 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600 ' +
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

/**
 * The job's thumbnail strip, under the summary tiles: the first 60 tiles, then all of them after
 * "Show all (N)", which hands the focus to the first tile it reveals as it goes. A click sets
 * `location.hash` to `file-<rowid>` and sends `aim:show-file`, on which the Files tab opens the
 * page that holds the file's row and scrolls to it. Nothing for a job without files.
 */
export function ThumbStrip({ jobId, files }: Readonly<{ jobId: number; files: StripFile[] }>): ReactElement | null {
  const [all, setAll] = useState(false);
  const firstRevealed = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (all) firstRevealed.current?.focus();
  }, [all]);
  if (files.length === 0) return null;
  const listId = `job-${jobId}-thumbs`;
  const shown = all ? files : files.slice(0, FIRST_TILES);
  return (
    <section aria-label="Thumbnails" className="mb-4">
      <ul id={listId} className="flex flex-wrap gap-1">
        {shown.map((file, i) => (
          <li key={file.rowid}>
            <Tile file={file} ref={i === FIRST_TILES ? firstRevealed : undefined} />
          </li>
        ))}
      </ul>
      {shown.length < files.length && (
        <Button className="mt-1" aria-controls={listId} onClick={() => setAll(true)}>
          {`Show all (${files.length})`}
        </Button>
      )}
    </section>
  );
}
