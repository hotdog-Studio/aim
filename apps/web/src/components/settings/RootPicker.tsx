import { useId, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { useDraftText } from '../../hooks/useDraftText.ts';
import { api, errorMessages } from '../../lib/api.ts';
import { formatBytes } from '../../lib/format.ts';
import { dirsUrl, parentOf } from '../../lib/root-picker.ts';
import type { DirListing } from '../../lib/root-picker.ts';
import type { WidgetProps } from './SchemaForm.tsx';

const LINK_BUTTON = 'cursor-pointer text-blue-700 hover:underline dark:text-blue-400';
const MUTED = 'text-xs text-zinc-500';
const ERROR = 'mt-0.5 text-xs text-red-700 dark:text-red-400';

/** What the inline browser shows: nothing yet, a listing, or why there is none. */
type Browsed = { kind: 'loading' } | { kind: 'listed'; listing: DirListing } | { kind: 'failed'; message: string };

function Listing({ listing, onPick }: Readonly<{ listing: DirListing; onPick(path: string): void }>): ReactElement {
  const up = parentOf(listing.path, listing.roots);
  return (
    <>
      <p className="flex flex-wrap gap-x-2">
        <span className={listing.path === '' ? 'text-zinc-600 dark:text-zinc-400' : 'font-mono break-all'}>
          {listing.path === '' ? 'Allowed roots' : listing.path}
        </span>
        {listing.path !== '' && (
          <span className="text-zinc-600 dark:text-zinc-400">
            <span className="font-mono">{formatBytes(listing.free_bytes)}</span> free
          </span>
        )}
        {listing.path !== '' && !listing.is_mountpoint && <span className="text-zinc-500">not a mountpoint</span>}
      </p>
      <ul>
        {up !== undefined && (
          <li>
            <button type="button" className={`${LINK_BUTTON} font-mono`} onClick={() => onPick(up)}>
              ..
            </button>
          </li>
        )}
        {listing.dirs.map((dir) => (
          <li key={dir.path}>
            <button type="button" className={`${LINK_BUTTON} font-mono break-all`} onClick={() => onPick(dir.path)}>
              {dir.name}
            </button>
          </li>
        ))}
      </ul>
      {listing.dirs.length === 0 && <p className={MUTED}>No subfolders</p>}
    </>
  );
}

/**
 * A directory setting (`widget: 'dir'`): a text input for the path, and Browse, which opens an
 * inline browser of `GET /api/fs/dirs` (the allowed roots while the value is empty). It shows
 * the folder's free space and whether it is a mountpoint; picking a folder (or `..`) sets the
 * value and lists that folder. A refusal (a path outside the allowed roots, the worker down)
 * shows inline, with the allowed roots one click away. An emptied input removes the key, so
 * the default applies.
 */
export function RootPicker({ value, onChange, error, schema, label }: Readonly<WidgetProps>): ReactElement {
  const id = useId();
  const text = typeof value === 'string' ? value : '';
  const draft = useDraftText(text);
  const [browsed, setBrowsed] = useState<Browsed>();
  const latest = useRef(0);
  const description = schema['description'];
  const help = typeof description === 'string' ? description : undefined;
  const helpId = help ? `${id}-help` : undefined;
  const errorId = error ? `${id}-error` : undefined;

  function browse(path: string): void {
    const request = ++latest.current;
    setBrowsed((now) => (now?.kind === 'listed' ? now : { kind: 'loading' }));
    api<DirListing>(dirsUrl(path)).then(
      (listing) => {
        if (request === latest.current) setBrowsed({ kind: 'listed', listing });
      },
      (err: unknown) => {
        if (request === latest.current) setBrowsed({ kind: 'failed', message: errorMessages(err).join(' ') });
      },
    );
  }

  function pick(path: string): void {
    onChange(path);
    browse(path);
  }

  function toggle(): void {
    if (browsed === undefined) {
      browse(text);
      return;
    }
    latest.current++; // an answer still on its way is for a browser that is gone
    setBrowsed(undefined);
  }

  return (
    <div>
      <div className="flex items-end gap-2">
        <label className="block min-w-0 flex-1">
          <span className="mb-0.5 block text-zinc-600 dark:text-zinc-400">{label}</span>
          <input
            className="w-full font-mono"
            value={draft.value}
            aria-describedby={[helpId, errorId].filter(Boolean).join(' ') || undefined}
            aria-invalid={errorId ? true : undefined}
            onFocus={draft.onFocus}
            onBlur={draft.onBlur}
            onChange={(e) => {
              draft.onType(e.target.value);
              onChange(e.target.value === '' ? undefined : e.target.value);
            }}
          />
        </label>
        <button type="button" className={`${LINK_BUTTON} py-1`} aria-expanded={browsed !== undefined} onClick={toggle}>
          Browse
        </button>
      </div>
      {help && (
        <p id={helpId} className="mt-0.5 text-xs text-zinc-500">
          {help}
        </p>
      )}
      {error && (
        <p id={errorId} className={ERROR}>
          {error}
        </p>
      )}
      {browsed !== undefined && (
        <div data-dirs className="mt-1 space-y-1 rounded-sm border border-zinc-300 p-2 dark:border-zinc-700">
          {browsed.kind === 'loading' && <p className={MUTED}>Loading…</p>}
          {browsed.kind === 'listed' && <Listing listing={browsed.listing} onPick={pick} />}
          {browsed.kind === 'failed' && (
            <p role="alert" className={ERROR}>
              {browsed.message}
            </p>
          )}
          {(browsed.kind === 'failed' || (browsed.kind === 'listed' && browsed.listing.path !== '')) && (
            <button type="button" className={`${LINK_BUTTON} text-xs`} onClick={() => browse('')}>
              Allowed roots
            </button>
          )}
        </div>
      )}
    </div>
  );
}
