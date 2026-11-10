'use client';

import { useCallback, useEffect, useState } from 'react';
import { unreadableNote } from '../../lib/upload/engine.ts';
import type { UploadEngine } from '../../lib/upload/engine.ts';
import { walkDirectoryHandle } from '../../lib/upload/entries.ts';
import type { DirectoryHandle, Dropped } from '../../lib/upload/entries.ts';
import { pickDirectory } from '../../lib/upload/kept-folders.ts';
import type { KeptFolder } from '../../lib/upload/kept-folders.ts';

/** What a kept folder's walk says beside the panel, if anything (the drop's notes, with the folder named). */
function keptNoteOf(name: string, { files, unreadable }: Dropped): string | undefined {
  if (files.length === 0) {
    return unreadable > 0 ? `${name} could not be read; forget it and keep it again if it was moved.` : `Nothing to upload was found in ${name}.`;
  }
  return unreadable > 0 ? unreadableNote(unreadable) : undefined;
}

const permissionRefused = (name: string): string => `Permission to read ${name} was not given; nothing was sent.`;
const folderNotOpened = (name: string): string => `${name} could not be opened; forget it and keep it again.`;
const folderNotKept = (name: string): string => `${name} could not be kept in this browser; its files were picked anyway.`;

export interface KeptFoldersOptions {
  engine: UploadEngine;
  /** The browser can keep folders: the list is read once the panel is there (it lives in the browser). */
  enabled: boolean;
  /** An upload has finished: its folder was stamped as sent, so the list is read again. */
  ended: boolean;
  /** The note beside the panel: set to a sentence, or cleared with `undefined`. */
  onNote(note: string | undefined): void;
  /** The files a folder's walk found, with the note it came with, and the kept folder they came from. */
  onLanded(dropped: Dropped, note: string | undefined, from: string | undefined): void;
}

export interface KeptFoldersApi {
  folders: KeptFolder[];
  /** "Keep a folder…": the browser's picker, the handle kept, its files picked at once. Closing the picker is no error. */
  keep(): Promise<void>;
  /** "Send what's new": the browser asks again for this session, then the walk goes to the hash check, which sends only the new. */
  sendNew(folder: KeptFolder): Promise<void>;
  forget(folder: KeptFolder): Promise<void>;
}

type Notes = Pick<KeptFoldersOptions, 'onNote' | 'onLanded'>;

/** Walks a kept folder's handle and picks what it holds; the user has already allowed the read. */
async function pickFolder({ onNote, onLanded }: Notes, handle: DirectoryHandle, from: string | undefined, notKept = false): Promise<void> {
  onNote(undefined);
  let dropped: Dropped;
  try {
    dropped = await walkDirectoryHandle(handle);
  } catch {
    onNote(folderNotOpened(handle.name));
    return;
  }
  const notes = [notKept ? folderNotKept(handle.name) : undefined, keptNoteOf(handle.name, dropped)].filter((n) => n !== undefined);
  onLanded(dropped, notes.length === 0 ? undefined : notes.join(' '), from);
}

/** Closing the browser's picker is an AbortError, and no error to show. */
const isAbort = (err: unknown): boolean => err instanceof DOMException && err.name === 'AbortError';

/** The browser's folder picker: the handle, or nothing (a note says why, unless the picker was only closed). */
async function chooseFolder(onNote: KeptFoldersOptions['onNote']): Promise<DirectoryHandle | undefined> {
  try {
    return await pickDirectory();
  } catch (err) {
    if (!isAbort(err)) onNote('The folder could not be opened.');
    return undefined;
  }
}

/** Asks the browser to read `folder` again for this session; a note says when it cannot be asked or says no. */
async function mayRead(folder: KeptFolder, onNote: KeptFoldersOptions['onNote']): Promise<boolean> {
  onNote(undefined);
  let permission: string;
  try {
    permission = await folder.handle.requestPermission({ mode: 'read' });
  } catch {
    onNote(folderNotOpened(folder.name));
    return false;
  }
  if (permission !== 'granted') onNote(permissionRefused(folder.name));
  return permission === 'granted';
}

/** The folders kept in this browser, and the actions on them (keep, send what's new, forget). */
export function useKeptFolders({ engine, enabled, ended, onNote, onLanded }: KeptFoldersOptions): KeptFoldersApi {
  const kept = engine.keptFolders;
  const [folders, setFolders] = useState<KeptFolder[]>([]);
  const reload = useCallback(() => kept.list().then(setFolders, () => setFolders([])), [kept]);
  useEffect(() => {
    if (enabled) void reload();
  }, [enabled, ended, reload]);

  async function keep(): Promise<void> {
    const handle = await chooseFolder(onNote);
    if (handle === undefined) return;
    const record = await kept.keep(handle).catch(() => undefined);
    if (record !== undefined) void reload();
    await pickFolder({ onNote, onLanded }, handle, record?.id, record === undefined);
  }

  async function sendNew(folder: KeptFolder): Promise<void> {
    if (await mayRead(folder, onNote)) await pickFolder({ onNote, onLanded }, folder.handle, folder.id);
  }

  async function forget(folder: KeptFolder): Promise<void> {
    await kept.forget(folder.id).catch(() => undefined);
    await reload();
  }

  return { folders, keep, sendNew, forget };
}

