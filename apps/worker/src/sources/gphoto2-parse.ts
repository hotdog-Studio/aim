import type { SourceFile } from '@aim/core/plugins';

// Parsers for gphoto2's English output; gphoto2 translates its messages, so run it with LC_ALL=C.

/** A camera file from `gphoto2 --list-files`. The dedupe key uses size = KB × 1024 and mtime 0. */
export interface PtpFile extends SourceFile {
  /** The camera folder as gphoto2 prints it, store prefix included (the `--folder` argument). */
  folder: string;
  /** 1-based position within `folder`, which `--folder <folder> --get-file <index>` addresses. */
  index: number;
  name: string;
}

/**
 * Cameras from `gphoto2 --auto-detect`: the rows after the dashed rule. The port is the last
 * whitespace-separated token and the model, which may contain spaces, is the trimmed rest.
 */
export function parseAutoDetect(out: string): Array<{ model: string; port: string }> {
  const lines = out.split(/\r?\n/);
  const rule = lines.findIndex((l) => /^-+$/.test(l.trim()));
  if (rule < 0) return [];
  const cameras: Array<{ model: string; port: string }> = [];
  for (const line of lines.slice(rule + 1)) {
    const row = line.trim();
    const cut = row.lastIndexOf(' ');
    if (cut < 0) continue;
    cameras.push({ model: row.slice(0, cut).trim(), port: row.slice(cut + 1) });
  }
  return cameras;
}

const SERIAL = 'Serial Number:';

/** The serial number from `gphoto2 --summary`, or undefined when it prints none. */
export function parseSummarySerial(out: string): string | undefined {
  const line = out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith(SERIAL));
  const serial = line?.slice(SERIAL.length).trim();
  return serial === '' ? undefined : serial;
}

/** The text after `label` on the summary's line that starts with it, or undefined. */
function summaryField(out: string, label: string): string | undefined {
  const line = out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith(label));
  const value = line?.slice(label.length).trim();
  return value === '' ? undefined : value;
}

/**
 * The camera's model from `gphoto2 --summary`, as `--auto-detect` would name it: the maker's first word
 * (`Nikon Corporation` → `Nikon`) before a model that does not start with it. Undefined when it prints none.
 */
export function parseSummaryModel(out: string): string | undefined {
  const model = summaryField(out, 'Model:');
  if (model === undefined) return undefined;
  const maker = summaryField(out, 'Manufacturer:')?.split(/\s+/)[0];
  return maker === undefined || model.toLowerCase().startsWith(maker.toLowerCase()) ? model : `${maker} ${model}`;
}

/** A company suffix the maker's line ends with (`Sony Corporation`, `Canon Inc.`, `Olympus Co., Ltd.`), which a camera's name leaves out. */
const COMPANY_SUFFIXES = ['co., ltd.', 'co. ltd.', 'corporation', 'company', 'corp.', 'corp', 'inc.', 'inc', 'ltd.', 'ltd'];

/** The maker's name without a trailing company suffix; the whole name when nothing else would be left. */
function makerName(maker: string): string {
  const lower = maker.toLowerCase();
  const suffix = COMPANY_SUFFIXES.find((s) => lower.endsWith(` ${s}`));
  return suffix === undefined ? maker : maker.slice(0, -(suffix.length + 1)).replace(/,$/, '').trim();
}

/**
 * The camera's name for its card, from `gphoto2 --summary`: the maker without its company suffix, then the model
 * (`Sony Corporation` + `ZV-E10` → `Sony ZV-E10`), the make left out when the model already starts with it. Just the
 * model when the summary names no maker; undefined when it prints no model.
 */
export function parseSummaryLabel(out: string): string | undefined {
  const model = summaryField(out, 'Model:');
  if (model === undefined) return undefined;
  const rawMaker = summaryField(out, 'Manufacturer:');
  const maker = rawMaker === undefined ? undefined : makerName(rawMaker);
  return maker === undefined || maker === '' || model.toLowerCase().startsWith(maker.toLowerCase()) ? model : `${maker} ${model}`;
}

/** A camera folder without its leading `/store_<hex>` segment and slash. */
export function stripStore(folder: string): string {
  return folder.replace(/^\/store_[\da-f]+(?=\/|$)/i, '').replace(/^\//, '');
}

const IN_FOLDER = " in folder '";

/**
 * The folder of a `There are 3 files in folder '…'.` line; gphoto2 also prints
 * "There is 1 file in folder" and "There is no file in folder".
 */
function folderOf(line: string): string | undefined {
  if (!line.startsWith('There ') || !line.endsWith("'.")) return undefined;
  const at = line.indexOf(IN_FOLDER);
  return at < 0 ? undefined : line.slice(at + IN_FOLDER.length, -2);
}

const DIGITS = /^\d+$/;
const PERMISSIONS = /[r-][d-]$/;

/** The name with the permissions column (`rd`, `r-`, …) taken off its end. */
function withoutPermissions(head: string): string {
  return PERMISSIONS.test(head) ? head.slice(0, -2).trimEnd() : head;
}

/**
 * Name and size of a file line: `#N`, the name padded to 27 columns (a longer one runs straight
 * into the permissions), the permissions, `<n> KB`, then optional dimensions, mime type and mtime.
 * A name may contain spaces, so the size is the last `<digits> KB` pair. gphoto2 prints just
 * `#N name` for a file whose details it could not read; that gives a name without a size.
 */
function fileOf(line: string): { name: string; kb?: number } | undefined {
  const tokens = [...line.matchAll(/\S+/g)];
  if (tokens.length < 2) return undefined;
  const start = tokens[1].index;
  for (let k = tokens.length - 1; k >= 3; k--) {
    if (tokens[k][0] !== 'KB' || !DIGITS.test(tokens[k - 1][0])) continue;
    const name = withoutPermissions(line.slice(start, tokens[k - 1].index).trimEnd());
    return name === '' ? undefined : { name, kb: Number(tokens[k - 1][0]) };
  }
  return { name: line.slice(start).trimEnd() };
}

const NO_SIZE = 'gphoto2 listed no size for this file';

function ptpFile(folder: string, index: number, file: { name: string; kb?: number }): PtpFile {
  const dir = stripStore(folder);
  const { name, kb } = file;
  const relpath = dir === '' ? name : `${dir}/${name}`;
  if (kb === undefined) {
    return { relpath, size: 0, mtime: 0, folder, index, name, readError: NO_SIZE };
  }
  return { relpath, size: kb * 1024, mtime: 0, folder, index, name };
}

/**
 * Files from `gphoto2 --list-files`. The printed `#N` runs on across folders, but
 * `--folder F --get-file N` counts within F, so `index` restarts at 1 in every folder.
 */
export function parseListFiles(out: string): PtpFile[] {
  const files: PtpFile[] = [];
  let folder: string | undefined;
  let index = 0;
  for (const line of out.split(/\r?\n/)) {
    const header = folderOf(line);
    if (header !== undefined) {
      folder = header;
      index = 0;
      continue;
    }
    if (folder === undefined || !line.startsWith('#')) continue;
    index++;
    const file = fileOf(line);
    if (file !== undefined) files.push(ptpFile(folder, index, file));
  }
  return files;
}

/**
 * The folders `gphoto2 --list-files` names, in order, as printed (store prefix included). gphoto2 prints a header for a
 * folder with no files too ("There is no file in folder '/store_00010001/DCIM'."), so an empty folder is named.
 */
export function parseListFolders(out: string): string[] {
  const folders: string[] = [];
  for (const line of out.split(/\r?\n/)) {
    const folder = folderOf(line);
    if (folder !== undefined) folders.push(folder);
  }
  return folders;
}

const BUSY_PHRASES = [
  'Could not claim the USB device',
  'PTP I/O Error',
  'Could not lock the device',
  // gphoto2's -110 (GP_ERROR_CAMERA_BUSY): the camera itself is busy, as a camera that is still writing is.
  'I/O in progress',
];

/** True when gphoto2's stderr says another process holds the camera, the camera is locked, or the camera itself says it is busy. */
export function isBusyError(stderr: string): boolean {
  return BUSY_PHRASES.some((p) => stderr.includes(p));
}

/** Flags that delete, write, configure or capture: AIM only reads from a camera. */
export const FORBIDDEN_GPHOTO2_ARGS = [
  '--delete-all-files',
  '--delete-file',
  '-d',
  '-D',
  '--set-config',
  '--set-config-index',
  '--set-config-value',
  '--capture-image',
  '--capture-image-and-download',
  '--capture-movie',
  '--capture-preview',
  '--trigger-capture',
  '--reset',
  '--storage-info' /* harmless but unused */,
  // Writing to the card and the remaining capture actions.
  '--upload-file',
  '-u',
  '--upload-metadata',
  '--mkdir',
  '-m',
  '--rmdir',
  '-r',
  '--capture-tethered',
  '--capture-sound',
  // Waiting for events downloads new captures and deletes them unless --keep; the shell runs anything.
  '--wait-event',
  '--no-keep',
  '--shell',
  // Runs the named program after each download: arbitrary execution.
  '--hook-script',
];

/** A cluster of short options (`-qD`), which popt reads as several flags. */
const isCluster = (arg: string): boolean => arg.length > 2 && arg.startsWith('-') && !arg.startsWith('--');

/**
 * Throws when any argument starts with a forbidden flag (so `--delete-file=1` is refused too) or
 * is a cluster of short options, which could hide one.
 */
export function assertSafeArgs(args: string[]): void {
  if (args.some((a) => isCluster(a) || FORBIDDEN_GPHOTO2_ARGS.some((f) => a.startsWith(f)))) {
    throw new Error('forbidden gphoto2 argument');
  }
}
