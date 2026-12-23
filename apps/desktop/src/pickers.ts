// The system's own folder and file dialogs, for the page's Choose… buttons. Plain logic: the dialog comes in as a parameter (in
// main.ts it is Electron's `dialog.showOpenDialog` on the app's window), and nothing here loads Electron.
//
// The dialog is the user's hands, not the page's. The page supplies only a starting folder (a hint: it need not exist, and a dialog
// that cannot open there opens at the system's own place) and, for a file, a kind from the fixed list below. It never supplies a
// filter, a title or the dialog's properties, so a page cannot make a dialog that offers every file, or one that picks many. What a
// call returns is what the user chose in the dialog, or null when they cancelled. The starting folder is passed on only when it is a plain
// local absolute path of the system the shell runs on (`isLocalAbsolutePath`): a hint may not point the system at a network host.
import type { DesktopPlatform } from './paths.ts';


/** The kinds of file the page may ask for. The page names one of these, never an extension of its own. */
export type FileKind = 'lut';

/** What the dialog's filter says for a kind: the name the dialog shows and the extensions it lists, without the dot. */
export interface FileKindFilter {
  readonly name: string;
  readonly extensions: readonly string[];
}

/** The fixed list of file kinds. Today one: the LUT files the video transform reads. */
export const FILE_KINDS: Readonly<Record<FileKind, FileKindFilter>> = Object.freeze({
  lut: Object.freeze({ name: 'LUT files', extensions: Object.freeze(['cube']) }),
});

/** The longest starting folder a page may name (longer is a malformed call). A Windows path is at most about 32,000 characters and a Linux one 4,096 bytes; AIM's own are far shorter. */
export const MAX_START_LENGTH = 4096;

/** The options of Electron's `showOpenDialog` that the shell uses. */
export interface OpenDialogOptions {
  properties: Array<'openFile' | 'openDirectory' | 'createDirectory'>;
  defaultPath?: string;
  filters?: Array<{ name: string; extensions: string[] }>;
}

/** The part of Electron's `dialog` that the pickers use, already bound to the app's window. */
export interface PickerDialog {
  showOpenDialog: (options: OpenDialogOptions) => Promise<{ canceled: boolean; filePaths: string[] }>;
}

export interface FolderRequest {
  defaultPath?: string;
}

export interface FileRequest {
  kind: FileKind;
  defaultPath?: string;
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/** What a plain local absolute path starts with, by system: a drive letter and a separator on Windows, a single slash on Linux. */
const LOCAL_ABSOLUTE: Readonly<Record<DesktopPlatform, RegExp>> = { win32: /^[A-Za-z]:[\\/]/, linux: /^\/(?!\/)/ };

/**
 * Whether `value` is a plain local absolute path of `platform`. Windows: a drive letter and a separator (`C:\Photos`, `C:/Photos`). Linux: a path that starts with one slash (`/home/ana`). A UNC path (`\\host\share`,
 * `//host/share`), a device path (`\\?\`, `\\.\`), a URL or anything with a scheme (`rest:https://host/`), and a relative path are not: the dialog is never started at a place that may be on
 * another computer, which would make the system contact that host because the page said so.
 */
export function isLocalAbsolutePath(value: string, platform: DesktopPlatform): boolean {
  return LOCAL_ABSOLUTE[platform].test(value);
}

/**
 * The starting folder of a payload: `undefined` for none (absent, undefined or empty) and for one that is not a plain local absolute
 * path (dropped, not refused: the call still opens the dialog, at the system's own place), the text for one that is, and
 * `false` for a value that is not text, is too long or has a NUL (a malformed call).
 */
function startOf(value: unknown, platform: DesktopPlatform): string | undefined | false {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || value.length > MAX_START_LENGTH || value.includes('\0')) return false;
  return isLocalAbsolutePath(value, platform) ? value : undefined;
}

/** `payload`'s own keys are all in `allowed`, and its starting folder is the one `startOf` accepts. */
function parseStart(payload: Record<string, unknown>, allowed: readonly string[], platform: DesktopPlatform): { defaultPath?: string } | undefined {
  if (!Object.keys(payload).every((key) => allowed.includes(key))) return undefined;
  const start = startOf(payload['defaultPath'], platform);
  if (start === false) return undefined;
  return start === undefined ? {} : { defaultPath: start };
}

/** What the page asked of the folder dialog, checked: an object with at most a starting folder. Anything else is `undefined`. */
export function parseFolderRequest(payload: unknown, platform: DesktopPlatform): FolderRequest | undefined {
  return isPlainRecord(payload) ? parseStart(payload, ['defaultPath'], platform) : undefined;
}

/** What the page asked of the file dialog, checked: a kind from `FILE_KINDS`, and at most a starting folder. Anything else is `undefined`. */
export function parseFileRequest(payload: unknown, platform: DesktopPlatform): FileRequest | undefined {
  if (!isPlainRecord(payload)) return undefined;
  const kind = payload['kind'];
  if (typeof kind !== 'string' || !Object.hasOwn(FILE_KINDS, kind)) return undefined;
  const start = parseStart(payload, ['kind', 'defaultPath'], platform);
  return start === undefined ? undefined : { kind: kind as FileKind, ...start };
}

/** The folder dialog: folders only, and the user may make a new one (the system's dialog has a button for it; `createDirectory` is its macOS spelling). */
export function folderDialogOptions(request: FolderRequest): OpenDialogOptions {
  return { properties: ['openDirectory', 'createDirectory'], ...(request.defaultPath === undefined ? {} : { defaultPath: request.defaultPath }) };
}

/** The file dialog: one file, filtered to the kind's extension. */
export function fileDialogOptions(request: FileRequest): OpenDialogOptions {
  const { name, extensions } = FILE_KINDS[request.kind];
  return {
    properties: ['openFile'],
    filters: [{ name, extensions: [...extensions] }],
    ...(request.defaultPath === undefined ? {} : { defaultPath: request.defaultPath }),
  };
}

/** What the user chose in the dialog, or null when they cancelled (or the dialog named nothing). */
async function choose(dialog: PickerDialog, options: OpenDialogOptions): Promise<string | null> {
  const answer = await dialog.showOpenDialog(options);
  const chosen = answer.filePaths[0];
  return answer.canceled || typeof chosen !== 'string' || chosen === '' ? null : chosen;
}

/** Opens the folder dialog; the folder the user chose, or null. */
export function pickFolder(dialog: PickerDialog, request: FolderRequest): Promise<string | null> {
  return choose(dialog, folderDialogOptions(request));
}

/** Opens the file dialog for a kind; the file the user chose, or null. */
export function pickFile(dialog: PickerDialog, request: FileRequest): Promise<string | null> {
  return choose(dialog, fileDialogOptions(request));
}
