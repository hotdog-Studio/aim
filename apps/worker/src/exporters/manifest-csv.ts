import type { JobManifest, ManifestFile, ManifestLocation } from './manifest-data.ts';

/**
 * The manifest as CSV (Task 114): one row per entry of `JobManifest.files`, with the job's id first so a file read on its own says which
 * job it belongs to. RFC 4180: CRLF line ends, a field with a comma, a quote or a line break in double quotes with the quotes doubled.
 * `locations` is `exporter=status[:verified|:unverified][@location]` joined by `;`, the characters that delimit it (`%`, `;` and, in
 * the exporter's id, `=`) written as `%XX`.
 *
 * A spreadsheet runs a cell that begins with `=`, `+`, `-`, `@`, a tab or a carriage return as a formula, and a file name on a card
 * can be anything (R614). Every text cell that begins so (after any `'` it already begins with) is therefore written with one
 * leading `'`, in a quoted field, the OWASP CSV-injection mitigation; the reader strips that one `'` again. The two numeric columns
 * (`job_id`, `size`) are digits and need nothing.
 */
export const CSV_HEADER = 'job_id,relpath,size,mtime,taken_at,kind,variant,derived_from,xxh128,sha1,locations';

const COLUMNS = CSV_HEADER.split(',');
const KINDS: ReadonlySet<string> = new Set<ManifestFile['kind']>(['photo', 'video', 'audio']);
const STATUSES: ReadonlySet<string> = new Set<ManifestLocation['status']>(['done', 'skipped', 'failed']);

const needsQuotes = /[",\r\n]/;
/** A text that a spreadsheet may read as a formula, with any `'` before it: the writer's escape applies to exactly these. */
const FORMULA_START = /^'*[=+\-@\t\r]/;
const quoted = (value: string): string => `"${value.replaceAll('"', '""')}"`;
const field = (value: string): string => (needsQuotes.test(value) ? quoted(value) : value);
const textField = (value: string): string => (FORMULA_START.test(value) ? quoted(`'${value}`) : field(value));
/** The text a writer's `textField` was given: one leading `'` removed when what follows would have needed the escape. */
const unescaped = (cell: string): string => (cell.startsWith("'") && FORMULA_START.test(cell.slice(1)) ? cell.slice(1) : cell);

/** `text` with each of `chars` as `%XX`, and `%` itself, so `decoded` gets it back. */
const escaped = (text: string, chars: string): string =>
  text.replaceAll(new RegExp(`[%${chars}]`, 'g'), (c) => `%${c.codePointAt(0)!.toString(16).toUpperCase().padStart(2, '0')}`);
const decoded = (text: string): string => text.replaceAll(/%([0-9A-F]{2})/g, (_m, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)));

function locationText(l: ManifestLocation): string {
  const flag = l.verified ? 'verified' : 'unverified';
  const verified = l.verified === undefined ? '' : `:${flag}`;
  const where = l.location === undefined ? '' : `@${escaped(l.location, ';')}`;
  return `${escaped(l.exporter_id, '=;')}=${l.status}${verified}${where}`;
}

function rowOf(jobId: number, f: ManifestFile): string {
  const text = [
    f.relpath,
    f.mtime,
    f.taken_at ?? '',
    f.kind,
    f.variant ?? '',
    f.derived_from ?? '',
    f.hashes.xxh128 ?? '',
    f.hashes.sha1 ?? '',
    f.locations.map((location) => locationText(location)).join(';'),
  ].map((value) => textField(value));
  return [String(jobId), text[0], String(f.size), ...text.slice(1)].join(',');
}

/** The manifest's files as CSV text: the header and one row per entry, each line ended by CRLF. */
export function manifestToCsv(manifest: JobManifest): string {
  return [CSV_HEADER, ...manifest.files.map((f) => rowOf(manifest.job.id, f))].map((line) => `${line}\r\n`).join('');
}

/** Where the reader is in the text: the rows done, the row and the field being read, and whether inside a quoted field. */
interface Reading {
  rows: string[][];
  row: string[];
  value: string;
  quoted: boolean;
}

function endField(r: Reading): void {
  r.row.push(r.value);
  r.value = '';
}

function endRow(r: Reading): void {
  endField(r);
  r.rows.push(r.row);
  r.row = [];
}

/** One character inside a quoted field: how many characters it used (a doubled quote is one quote, two characters). */
function quotedStep(r: Reading, ch: string, next: string): number {
  if (ch !== '"') {
    r.value += ch;
    return 1;
  }
  if (next === '"') {
    r.value += '"';
    return 2;
  }
  r.quoted = false;
  return 1;
}

/** The length of the line end at the start of `ch` and `next`: LF, CRLF, or 0 (a lone CR is data). */
function lineEndLength(ch: string, next: string): number {
  if (ch === '\n') return 1;
  return ch === '\r' && next === '\n' ? 2 : 0;
}

/** One character outside quotes: a quote opens a field only at its start, a comma ends it, a line end ends the row. */
function plainStep(r: Reading, ch: string, next: string): number {
  if (ch === '"' && r.value === '') {
    r.quoted = true;
    return 1;
  }
  if (ch === ',') {
    endField(r);
    return 1;
  }
  const end = lineEndLength(ch, next);
  if (end > 0) {
    endRow(r);
    return end;
  }
  r.value += ch;
  return 1;
}

/** `text` as rows of fields (RFC 4180; CRLF or LF ends a row); undefined when a quote never closes. */
function rowsOf(text: string): string[][] | undefined {
  const r: Reading = { rows: [], row: [], value: '', quoted: false };
  for (let i = 0; i < text.length; ) {
    const ch = text.charAt(i);
    const next = text.charAt(i + 1);
    i += r.quoted ? quotedStep(r, ch, next) : plainStep(r, ch, next);
  }
  if (r.quoted) return undefined;
  if (r.value !== '' || r.row.length > 0) endRow(r);
  return r.rows;
}

function locationOf(text: string): ManifestLocation | undefined {
  const eq = text.indexOf('=');
  if (eq < 0) return undefined;
  const rest = text.slice(eq + 1);
  const at = rest.indexOf('@');
  const [status, flag, ...extra] = (at < 0 ? rest : rest.slice(0, at)).split(':');
  if (status === undefined || !STATUSES.has(status) || extra.length > 0) return undefined;
  if (flag !== undefined && flag !== 'verified' && flag !== 'unverified') return undefined;
  return {
    exporter_id: decoded(text.slice(0, eq)),
    status: status as ManifestLocation['status'],
    ...(at < 0 ? {} : { location: decoded(rest.slice(at + 1)) }),
    ...(flag === undefined ? {} : { verified: flag === 'verified' }),
  };
}

function locationsOf(text: string): ManifestLocation[] | undefined {
  if (text === '') return [];
  const parsed = text.split(';').map((part) => locationOf(part));
  return parsed.every((l) => l !== undefined) ? parsed : undefined;
}

const optional = (text: string | undefined): string | undefined => (text === undefined || text === '' ? undefined : text);

function entryOf(raw: string[]): { jobId: number; file: ManifestFile } | undefined {
  const cells = raw.map((cell, i) => (i === 0 || i === 2 ? cell : unescaped(cell)));
  const [job, relpath, size, mtime, taken_at, kind, variant, derived_from, xxh128, sha1, locationsText] = cells;
  if (cells.length !== COLUMNS.length || !/^\d+$/.test(job!) || !/^\d+$/.test(size!) || relpath === '' || mtime === '' || !KINDS.has(kind!)) return undefined;
  const locations = locationsOf(locationsText!);
  if (locations === undefined) return undefined;
  const hashes: ManifestFile['hashes'] = {};
  if (optional(xxh128) !== undefined) hashes.xxh128 = xxh128;
  if (optional(sha1) !== undefined) hashes.sha1 = sha1;
  return {
    jobId: Number(job),
    file: {
      relpath: relpath!,
      size: Number(size),
      mtime: mtime!,
      ...(optional(taken_at) === undefined ? {} : { taken_at }),
      kind: kind as ManifestFile['kind'],
      ...(optional(variant) === undefined ? {} : { variant }),
      ...(optional(derived_from) === undefined ? {} : { derived_from }),
      hashes,
      locations,
    },
  };
}

/**
 * The job id and the entries of a manifest CSV, or undefined when the text is no manifest of this shape: another header, a row
 * of the wrong width or with a value that is none, rows of two jobs, or no rows.
 */
export function parseManifestCsv(text: string): { jobId: number; files: ManifestFile[] } | undefined {
  const rows = rowsOf(text);
  const [header, ...body] = rows ?? [];
  if (header?.join(',') !== CSV_HEADER || body.length === 0) return undefined;
  const entries = body.map((raw) => entryOf(raw));
  if (!entries.every((e) => e !== undefined)) return undefined;
  const jobId = entries[0]!.jobId;
  if (entries.some((e) => e.jobId !== jobId)) return undefined;
  return { jobId, files: entries.map((e) => e.file) };
}
