'use client';

import { useState } from 'react';
import type { DragEvent } from 'react';
import { unreadableNote } from '../../lib/upload/engine.ts';
import { foldersUnsupported, walkDropped } from '../../lib/upload/entries.ts';
import type { Dropped } from '../../lib/upload/entries.ts';

/** R669: a browser without `webkitGetAsEntry` cannot walk a dropped folder. */
const FOLDERS_UNSUPPORTED = 'Dropped folders are not supported in this browser; use the folder button instead.';
const DROP_UNREADABLE = 'The dropped items could not be read.';
const DROP_EMPTY = 'Nothing to upload was found in what was dropped.';

/**
 * What a drop says beside the panel, if anything: R669's sentence for a folder this browser cannot walk,
 * and how many entries could not be read (all of them: that nothing could be), else that nothing was found.
 */
function dropNoteOf(unsupported: boolean, { files, unreadable }: Dropped): string | undefined {
  const notes: string[] = [];
  if (unsupported) notes.push(FOLDERS_UNSUPPORTED);
  if (unreadable > 0) notes.push(files.length === 0 ? DROP_UNREADABLE : unreadableNote(unreadable));
  if (notes.length === 0 && files.length === 0) notes.push(DROP_EMPTY);
  return notes.length === 0 ? undefined : notes.join(' ');
}

/** Files, not text or a link, are being dragged. */
const draggingFiles = (e: DragEvent<HTMLElement>): boolean => Array.from(e.dataTransfer.types).includes('Files');

export interface DropZoneOptions {
  /** Files may be picked now: otherwise a drop is refused (the cursor says so, and nothing lights up). */
  pickable: boolean;
  /** The note beside the panel: set to a sentence, or cleared with `undefined`. */
  onNote(note: string | undefined): void;
  /** What the drop's walk found, with the note it came with (what could not be read). */
  onLanded(dropped: Dropped, note: string | undefined): void;
}

export interface DropZone {
  /** Files are dragged over the zone and it would take them: the ring shows. */
  dropping: boolean;
  /** The drag handlers for the zone's element. */
  handlers: {
    onDragOver(e: DragEvent<HTMLElement>): void;
    onDragLeave(e: DragEvent<HTMLElement>): void;
    onDrop(e: DragEvent<HTMLElement>): void;
  };
}

/** The panel as a drop zone: photos or a folder dropped anywhere on it are walked and handed to `onLanded`. */
export function useDropZone({ pickable, onNote, onLanded }: DropZoneOptions): DropZone {
  const [dropping, setDropping] = useState(false);

  function onDragOver(e: DragEvent<HTMLElement>): void {
    if (!draggingFiles(e)) return;
    e.preventDefault(); // the browser would open the file in this tab otherwise
    e.dataTransfer.dropEffect = pickable ? 'copy' : 'none';
    setDropping(pickable);
  }

  function onDragLeave(e: DragEvent<HTMLElement>): void {
    if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return; // onto a child
    setDropping(false);
  }

  /** The drop's items are read before any wait: the browser empties the list when this handler returns. */
  function onDrop(e: DragEvent<HTMLElement>): void {
    if (!draggingFiles(e)) return;
    e.preventDefault();
    setDropping(false);
    if (!pickable) return;
    const { items } = e.dataTransfer;
    const unsupported = foldersUnsupported(items);
    const walked = walkDropped(items);
    onNote(undefined);
    void walked.then(
      (dropped) => onLanded(dropped, dropNoteOf(unsupported, dropped)),
      () => onNote(DROP_UNREADABLE),
    );
  }

  return { dropping, handlers: { onDragOver, onDragLeave, onDrop } };
}
