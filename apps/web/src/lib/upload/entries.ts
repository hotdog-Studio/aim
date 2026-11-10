import { MAX_UPLOAD_FILES } from '@aim/core/upload';

/** A file to upload and the path it is sent under: below the folder it was picked or dropped in, else its name. */
export interface PickedFile {
  file: File;
  relpath: string;
}

/** What a drop yielded: the files read, and how many entries could not be read and were left out (R713). */
export interface Dropped {
  files: PickedFile[];
  unreadable: number;
}

/** The files a file input hands over: a folder pick's `webkitRelativePath`, else the name. */
export function pickedFromFiles(files: Iterable<File>): PickedFile[] {
  return Array.from(files, (file) => ({ file, relpath: file.webkitRelativePath || file.name }));
}

/** Hidden files and folders are never imported (the scan skips them too), so they are never walked. */
const isHidden = (name: string): boolean => name.startsWith('.');

/** A folder given as a bare file by a browser without the entry API: no type and no bytes beyond a directory record. */
const FOLDER_LIKE_MAX = 4096;
const looksLikeFolder = (file: File): boolean => file.type === '' && file.size <= FOLDER_LIKE_MAX;

/** What a drop item is, read at once: the list is emptied when the drop's event handler returns. */
type DroppedItem = { entry: FileSystemEntry } | { file: File; entryless: boolean };

function itemsOf(items: DataTransferItemList): DroppedItem[] {
  const out: DroppedItem[] = [];
  for (const item of Array.from(items)) {
    if (item.kind !== 'file') continue;
    const entryless = typeof item.webkitGetAsEntry !== 'function';
    const entry = entryless ? null : item.webkitGetAsEntry();
    if (entry !== null) {
      out.push({ entry });
      continue;
    }
    const file = item.getAsFile();
    if (file !== null) out.push({ file, entryless });
  }
  return out;
}

/**
 * Where a walk stands. One more file than the engine accepts is enough for it to refuse the pick with
 * its cap message, so the walk stops there and reads no more into memory.
 */
const full = (found: Dropped): boolean => found.files.length > MAX_UPLOAD_FILES;

const readBatch = (reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> =>
  new Promise((resolve, reject) => reader.readEntries(resolve, reject));

const fileOf = (entry: FileSystemFileEntry): Promise<File> => new Promise((resolve, reject) => entry.file(resolve, reject));

/** Every batch of a directory reader (it pages), until an empty one; a failing read ends the list and counts one unreadable. */
async function entriesOf(dir: FileSystemDirectoryEntry, found: Dropped): Promise<FileSystemEntry[]> {
  const reader = dir.createReader();
  const all: FileSystemEntry[] = [];
  try {
    // Hidden entries are never walked, so they do not count toward the bound (AppleDouble `._*` files can outnumber the photos).
    for (let batch = await readBatch(reader); batch.length > 0 && all.length <= MAX_UPLOAD_FILES; batch = await readBatch(reader)) all.push(...batch.filter((e) => !isHidden(e.name))); // NOSONAR S9382: the reader hands out its next batch only after the last was read
  } catch {
    found.unreadable += 1;
  }
  return all;
}

/**
 * Adds `entry` (a file, or a folder's files below it) to `found` in the order read; hidden names are left out.
 * `name` is what the entry is sent under when that is not its own (a dropped folder's repeated name, R738).
 */
async function walk(entry: FileSystemEntry, prefix: string, found: Dropped, name = entry.name): Promise<void> {
  if (isHidden(entry.name) || full(found)) return;
  const relpath = prefix + name;
  if (entry.isFile) {
    try {
      found.files.push({ file: await fileOf(entry as FileSystemFileEntry), relpath });
    } catch {
      found.unreadable += 1;
    }
    return;
  }
  if (!entry.isDirectory) return;
  for (const child of await entriesOf(entry as FileSystemDirectoryEntry, found)) await walk(child, `${relpath}/`, found); // NOSONAR S9382: the files keep the order they are read in
}

/**
 * The name a dropped folder is sent under: its own, else "<name> (2)", "(3)"… the first that no other folder of the drop has
 * taken (R738). Names compare without regard to case (`taken` holds them lower-case), as Windows and macOS destinations do;
 * each folder keeps its own spelling.
 */
function rootName(name: string, taken: Set<string>): string {
  let unique = name;
  let n = 1;
  while (taken.has(unique.toLowerCase())) {
    n += 1;
    unique = `${name} (${n})`;
  }
  taken.add(unique.toLowerCase());
  return unique;
}

/** Whether the drop holds a folder this browser cannot walk: items without the entry API that look like a directory (R669). */
export function foldersUnsupported(items: DataTransferItemList): boolean {
  return itemsOf(items).some((item) => 'file' in item && item.entryless && looksLikeFolder(item.file));
}

/**
 * The files of a drop and the count of entries that could not be read (left out, as an unreadable file
 * is when picked): a dropped folder walked into its files with paths below the folder's own name
 * (`Trip/100CANON/a.jpg`), hidden entries left out, in the order the browser reads them, and no more
 * than one file past the engine's cap. A second dropped folder with the same name goes under `Trip (2)`,
 * a third under `Trip (3)`, so their files keep apart (R738). Plain dropped files come by their names. Call it inside the drop
 * handler: the browser empties the list afterwards, so every item is read before the first wait. A
 * browser without `webkitGetAsEntry` hands a dropped folder over as an empty bare file: that one is left
 * out (see `foldersUnsupported`).
 */
export async function walkDropped(items: DataTransferItemList): Promise<Dropped> {
  const found: Dropped = { files: [], unreadable: 0 };
  const taken = new Set<string>();
  for (const item of itemsOf(items)) {
    if (full(found)) break;
    if ('entry' in item) {
      const { entry } = item;
      const name = entry.isDirectory && !isHidden(entry.name) ? rootName(entry.name, taken) : entry.name;
      await walk(entry, '', found, name); // NOSONAR S9382: the dropped items keep their order
    } else if (!(item.entryless && looksLikeFolder(item.file)) && !isHidden(item.file.name)) found.files.push({ file: item.file, relpath: item.file.name });
  }
  return found;
}

/**
 * The slice of the File System Access API's handles the uploader uses, as the structured clone in
 * IndexedDB keeps them. lib.dom has neither `showDirectoryPicker`, `requestPermission` nor the async
 * iteration of a directory here, so they are typed by what is called.
 */
export interface FileHandle {
  kind: 'file';
  name: string;
  getFile(): Promise<File>;
}

export interface DirectoryHandle {
  kind: 'directory';
  name: string;
  entries(): AsyncIterable<[name: string, handle: FileHandle | DirectoryHandle]>;
  requestPermission(descriptor: { mode: 'read' }): Promise<'granted' | 'denied' | 'prompt'>;
  isSameEntry?(other: DirectoryHandle): Promise<boolean>;
}

/** The visible children of a directory handle, no more than one past the bound; a failing listing counts one unreadable. */
async function childrenOf(dir: DirectoryHandle, found: Dropped): Promise<Array<FileHandle | DirectoryHandle>> {
  const all: Array<FileHandle | DirectoryHandle> = [];
  try {
    for await (const [, child] of dir.entries()) { // NOSONAR S9382: the handle lists its children one by one
      if (isHidden(child.name)) continue;
      all.push(child);
      if (all.length > MAX_UPLOAD_FILES) break;
    }
  } catch {
    found.unreadable += 1;
  }
  return all;
}

async function walkHandle(handle: FileHandle | DirectoryHandle, prefix: string, found: Dropped): Promise<void> {
  if (full(found)) return;
  const relpath = prefix + handle.name;
  if (handle.kind === 'file') {
    try {
      found.files.push({ file: await handle.getFile(), relpath });
    } catch {
      found.unreadable += 1;
    }
    return;
  }
  for (const child of await childrenOf(handle, found)) await walkHandle(child, `${relpath}/`, found); // NOSONAR S9382: the files keep the order they are listed in
}

/**
 * The files of a kept folder, walked as a drop's are: paths below the folder's own name
 * (`Trip/100CANON/a.jpg`), hidden entries left out (the folder itself is the user's choice, whatever it
 * is called), the order the handle lists them in, an entry that cannot be read counted and left out,
 * and no more than one file past the engine's cap.
 */
export async function walkDirectoryHandle(root: DirectoryHandle): Promise<Dropped> {
  const found: Dropped = { files: [], unreadable: 0 };
  for (const child of await childrenOf(root, found)) await walkHandle(child, `${root.name}/`, found); // NOSONAR S9382: the files keep the order they are listed in
  return found;
}

/** `walkDropped`'s files alone. */
export async function filesFromDataTransfer(items: DataTransferItemList): Promise<PickedFile[]> {
  return (await walkDropped(items)).files;
}
