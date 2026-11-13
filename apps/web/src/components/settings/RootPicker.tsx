import { useId, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { useDraftText } from '../../hooks/useDraftText.ts';
import { api, errorMessages } from '../../lib/api.ts';
import { formatBytes } from '../../lib/format.ts';
import { dirsUrl, notesMountpoint, parentOf } from '../../lib/root-picker.ts';
import type { DirListing } from '../../lib/root-picker.ts';
import { FIELD_ERROR, HINT, LINK_BUTTON, MUTED } from '../ui/text.ts';
import type { WidgetProps } from './SchemaForm.tsx';

/** What the inline browser shows: nothing yet, a listing, or why there is none. */
type Browsed = { kind: 'loading' } | { kind: 'listed'; listing: DirListing } | { kind: 'failed'; message: string };

/** A folder in the listing: a path in mono, its target at least 24 × 24 px. */
const ENTRY = 'min-h-6 min-w-6 text-left font-mono';

function Listing({ listing, onPick }: Readonly<{ listing: DirListing; onPick(path: string): void }>): ReactElement {
  const up = parentOf(listing.path, listing.roots);
  return (
    <>
      <p className="flex flex-wrap gap-x-2">
        <span className={listing.path === '' ? MUTED : 'font-mono break-all'}>
          {listing.path === '' ? 'Allowed roots' : listing.path}
        </span>
        {listing.path !== '' && (
          <span className={MUTED}>
            <span className="font-mono" data-volatile>{formatBytes(listing.free_bytes)}</span> free
          </span>
        )}
        {listing.path !== '' && !listing.is_mountpoint && notesMountpoint(listing) && (
          <span className="text-zinc-500 dark:text-zinc-400">not a mountpoint</span>
        )}
      </p>
      {/* Each entry at least 24 × 24 px: one under the other, they are each other's neighbours (WCAG 2.5.8). */}
      <ul>
        {up !== undefined && (
          <li>
            <button type="button" className={`${LINK_BUTTON} ${ENTRY}`} onClick={() => onPick(up)}>
              ..
            </button>
          </li>
        )}
        {listing.dirs.map((dir) => (
          <li key={dir.path}>
            <button type="button" className={`${LINK_BUTTON} ${ENTRY} break-all`} onClick={() => onPick(dir.path)}>
              {dir.name}
            </button>
          </li>
        ))}
      </ul>
      {listing.dirs.length === 0 && <p className={HINT}>No subfolders</p>}
    </>
  );
}

/**
 * A directory setting (`widget: 'dir'`): a text input for the path, and Browse, which opens an
 * inline browser of `GET /api/fs/dirs` (the allowed roots while the value is empty). It shows
 * the folder's free space and whether it is a mountpoint; picking a folder (or `..`) sets the
 * value and lists that folder. A refusal (a path outside the allowed roots, the worker down)
 * shows inline, with the allowed roots one click away. An emptied input removes the key, so
 * the default applies. While the browser is open, Browse names it (`aria-controls`).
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
  const browserId = `${id}-dirs`;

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
          <span className={`mb-0.5 block ${MUTED}`}>{label}</span>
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
        <button
          type="button"
          className={`${LINK_BUTTON} py-1`}
          aria-expanded={browsed !== undefined}
          aria-controls={browsed === undefined ? undefined : browserId}
          onClick={toggle}
        >
          Browse
        </button>
      </div>
      {help && (
        <p id={helpId} className={`mt-0.5 ${HINT}`}>
          {help}
        </p>
      )}
      {error && (
        <p id={errorId} className={FIELD_ERROR}>
          {error}
        </p>
      )}
      {browsed !== undefined && (
        <div id={browserId} data-dirs className="mt-1 space-y-1 rounded-sm border border-zinc-300 p-2 dark:border-zinc-700">
          {browsed.kind === 'loading' && <p className={HINT}>Loading…</p>}
          {browsed.kind === 'listed' && <Listing listing={browsed.listing} onPick={pick} />}
          {browsed.kind === 'failed' && (
            <p role="alert" className={FIELD_ERROR}>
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
