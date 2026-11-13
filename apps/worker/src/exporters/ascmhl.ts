// ASC MHL (Media Hash List) generation writer: appends one generation to `<root>/ascmhl/`.
//
// The format is the ASC MHL 2.0 specification (github.com/ascmitc/mhl, tag v1.2); the schemas the output must
// validate against are vendored under apps/worker/test/fixtures/ascmhl/. A generation file lists, for each file
// handed to it, the path, size, last-modified time and XXH3-128 (`xxh128`) AIM already computed while copying.
// The chain file `ascmhl_chain.xml` lists every generation file in order with its C4 ID, the way the reference
// tool (the PyPI package `ascmhl`) writes it. Directory hashes and the root hash are optional in the schema and
// are left out: they would need the hashes of files an earlier generation or another tool wrote.
//
// Pure file-system work under `root`; nothing here knows about importers, exporters or settings.
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { renameRetry } from '../fsutil.ts';

export const ASCMHL_DIR = 'ascmhl';
export const ASCMHL_CHAIN_FILE = 'ascmhl_chain.xml';

/** One file a generation records. `relpath` is relative to the root, with `/` separators. */
export interface AscMhlEntry {
  relpath: string;
  /** Bytes. */
  size: number;
  /** Last-modified time, epoch milliseconds. */
  mtime: number;
  /** XXH3-128 as 32 hex digits (case does not matter; it is written in lower case). */
  xxh128: string;
}

/** The creatorinfo block. The caller supplies every field; nothing is defaulted. */
export interface AscMhlCreator {
  /** The tool's name, e.g. `AIM`. */
  tool: string;
  version: string;
  /** The host name. */
  host: string;
  /** Written as the creatorinfo comment, `<tool> job <jobId>`. */
  jobId: number | string;
}

export interface AscMhlOptions {
  /** The clock; default `new Date()`. */
  now?: () => Date;
  /** Ignore patterns added to the defaults (`.DS_Store`, `ascmhl`, `ascmhl/`), e.g. `.aim-manifest.xxh128`. */
  ignore?: readonly string[];
}

export interface AscMhlGeneration {
  /** The generation number, 1 for the first. */
  number: number;
  /** The generation file, relative to the root, with `/` separators: `ascmhl/0001_<folder>_<UTC>.mhl`. */
  file: string;
  /** The chain file, relative to the root. */
  chain: string;
  /** The C4 ID of the generation file as written (what the chain records). */
  c4: string;
  /** How many entries the generation lists. */
  entries: number;
}

interface ChainEntry {
  sequence: number;
  file: string;
  c4: string;
}

const DEFAULT_IGNORE = ['.DS_Store', 'ascmhl', 'ascmhl/'];
const C4_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const C4_LENGTH = 90;
const XXH128 = /^[0-9a-f]{32}$/i;
// Control characters XML 1.0 cannot carry (tab, LF and CR are legal there but never belong in a path).
// eslint-disable-next-line no-control-regex
const NOT_XML = /[\u0000-\u001f￾￿]/;
const GENERATION_FILE = /^(\d{4,})(?:_.+)?\.mhl$/;
const CHAIN_ENTRY =
  /<hashlist\s+sequencenr="(\d+)"\s*>\s*<path>([^<]*)<\/path>\s*<c4>([^<]*)<\/c4>\s*<\/hashlist>/g;
const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** The C4 ID (SMPTE ST 2114) of `data`: `c4` + SHA-512 in base 58, 90 characters. */
export function c4Of(data: Uint8Array | string): string {
  let n = BigInt(`0x${createHash('sha512').update(data).digest('hex')}`);
  let digits = '';
  while (n > 0n) {
    digits = C4_ALPHABET.charAt(Number(n % 58n)) + digits;
    n /= 58n;
  }
  return `c4${digits.padStart(C4_LENGTH - 2, '1')}`;
}

function text(value: string, what: string): string {
  if (!value.isWellFormed()) throw new Error(`${what} is not valid Unicode`);
  if (NOT_XML.test(value)) throw new Error(`${what} has a control character XML cannot carry`);
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function attr(value: string, what: string): string {
  return text(value, what).replaceAll('"', '&quot;');
}

function unescapeXml(value: string): string {
  return value.replaceAll(/&(amp|lt|gt|quot|apos);/g, (_m, name: string) => XML_ENTITIES[name] ?? _m);
}

function checkPath(relpath: string): string {
  const where = `The path "${relpath}"`;
  const safe = text(relpath, where);
  const segments = relpath.split('/');
  if (
    relpath === '' ||
    relpath.includes('\\') ||
    relpath.startsWith('/') ||
    /^[A-Za-z]:(\/|$)/.test(relpath) ||
    segments.some((s) => s === '' || s === '.' || s === '..')
  ) {
    throw new Error(`${where} is not a relative path with forward slashes`);
  }
  if (segments[0] === ASCMHL_DIR) throw new Error(`${where} is inside the ${ASCMHL_DIR} folder`);
  return safe;
}

/** Why the writer would refuse this relative path (a caller that leaves such a file out and records the rest asks first), or undefined. */
export function pathProblem(relpath: string): string | undefined {
  try {
    checkPath(relpath);
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** `2026-10-23T14:30:12+00:00`, with the milliseconds when the time has them. */
function dateTime(ms: number, what: string): string {
  const failure = new Error(`The ${what} ${ms} is not a time ASC MHL can hold`);
  if (!Number.isFinite(ms)) throw failure;
  let iso: string;
  try {
    iso = new Date(ms).toISOString();
  } catch {
    throw failure;
  }
  if (!/^\d{4}-/.test(iso)) throw failure;
  const fraction = iso.slice(19, 23) === '.000' ? '' : iso.slice(19, 23);
  return `${iso.slice(0, 19)}${fraction}+00:00`;
}

function hashElement(e: AscMhlEntry): string {
  if (!Number.isSafeInteger(e.size) || e.size < 0) {
    throw new Error(`The size ${e.size} of "${e.relpath}" is not a whole number of bytes`);
  }
  if (!XXH128.test(e.xxh128)) throw new Error(`The xxh128 of "${e.relpath}" is not 32 hex digits`);
  const modified = dateTime(e.mtime, `time of "${e.relpath}"`);
  return [
    '    <hash>',
    `      <path size="${e.size}" lastmodificationdate="${modified}">${checkPath(e.relpath)}</path>`,
    `      <xxh128 action="original">${e.xxh128.toLowerCase()}</xxh128>`,
    '    </hash>',
  ].join('\n');
}

/**
 * Why the writer would refuse this entry (a path, size, time or hash it cannot hold), or undefined, as `pathProblem` is. A caller that leaves such
 * a file out and records the rest asks first; an entry that passes never makes `appendGeneration` throw for its own sake.
 */
export function entryProblem(entry: AscMhlEntry): string | undefined {
  try {
    hashElement(entry);
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function folderName(root: string): string {
  const name = [...path.basename(path.resolve(root))]
    .map((ch) => ((ch.codePointAt(0) ?? 0) < 32 || String.raw`\/:*?"<>|`.includes(ch) ? '_' : ch))
    .join('');
  return name === '' ? 'root' : name;
}

function stamp(now: Date): string {
  const iso = now.toISOString();
  return `${iso.slice(0, 10)}_${iso.slice(11, 19).replaceAll(':', '')}Z`;
}

function generationXml(entries: AscMhlEntry[], creator: AscMhlCreator, now: Date, ignore: readonly string[]): string {
  const patterns = [...new Set([...DEFAULT_IGNORE, ...ignore])].map(
    (p) => `      <pattern>${text(p, 'An ignore pattern')}</pattern>`,
  );
  const job = text(`${creator.tool} job ${creator.jobId}`, 'The job id');
  return (
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<hashlist version="2.0" xmlns="urn:ASC:MHL:v2.0">',
      '  <creatorinfo>',
      `    <creationdate>${dateTime(now.getTime(), 'creation time')}</creationdate>`,
      `    <hostname>${text(creator.host, 'The host name')}</hostname>`,
      `    <tool version="${attr(creator.version, 'The tool version')}">${text(creator.tool, 'The tool name')}</tool>`,
      `    <comment>${job}</comment>`,
      '  </creatorinfo>',
      '  <processinfo>',
      '    <process>transfer</process>',
      '    <ignore>',
      ...patterns,
      '    </ignore>',
      '  </processinfo>',
      '  <hashes>',
      entries.map((entry) => hashElement(entry)).join('\n'),
      '  </hashes>',
      '</hashlist>',
    ].join('\n') + '\n'
  );
}

function chainXml(chain: readonly ChainEntry[]): string {
  const items = chain.map((c) =>
    [
      `  <hashlist sequencenr="${c.sequence}">`,
      `    <path>${text(c.file, 'A generation file name')}</path>`,
      `    <c4>${c.c4}</c4>`,
      '  </hashlist>',
    ].join('\n'),
  );
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<ascmhldirectory xmlns="urn:ASC:MHL:DIRECTORY:v2.0">',
    ...items,
    '</ascmhldirectory>',
    '',
  ].join('\n');
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT';
}

async function readOrNull(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

function parseChain(xml: string): ChainEntry[] {
  const found = [...xml.matchAll(CHAIN_ENTRY)].map((m) => ({
    sequence: Number(m[1]),
    file: unescapeXml(m[2] ?? ''),
    c4: m[3] ?? '',
  }));
  if (!xml.includes('<ascmhldirectory')) throw new Error('The ASC MHL chain file cannot be read (no ascmhldirectory)');
  const declared = xml.match(/<hashlist\b/g)?.length ?? 0;
  if (found.length !== declared) throw new Error(`The ASC MHL chain file cannot be read (${declared} generations, ${found.length} understood)`);
  return found;
}

async function listGenerations(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((f) => !f.startsWith('._') && GENERATION_FILE.test(f));
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

/** The chain as it stands: the file's entries as written, plus every generation file it does not list yet. */
async function currentChain(dir: string): Promise<ChainEntry[]> {
  const xml = await readOrNull(path.join(dir, ASCMHL_CHAIN_FILE));
  const chain = xml === null ? [] : parseChain(xml);
  const listed = new Set(chain.map((c) => c.file));
  const unlisted = (await listGenerations(dir)).filter((f) => !listed.has(f));
  const adopted = await Promise.all(
    unlisted.map(async (file) => ({
      sequence: Number(GENERATION_FILE.exec(file)?.[1]),
      file,
      c4: c4Of(await readFile(path.join(dir, file))),
    })),
  );
  chain.push(...adopted);
  return chain.sort((a, b) => a.sequence - b.sequence || a.file.localeCompare(b.file));
}

/** Removes the `*.tmp` files an interrupted run left in the folder (the only files it ever gives that suffix). */
async function clearTemporaryFiles(dir: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  await Promise.all(names.filter((n) => n.endsWith('.tmp')).map((n) => rm(path.join(dir, n), { force: true })));
}

async function writeAtomically(file: string, content: string): Promise<void> {
  const temporary = `${file}.tmp`;
  try {
    await writeFile(temporary, content, 'utf8');
    await renameRetry(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/**
 * Appends one generation to `<root>/ascmhl/` listing `entries` (and only them) and updates the chain file.
 * The generation number is the highest in the chain or the folder, plus one. Throws, having written nothing,
 * for an empty list, a path that is not relative, a hash that is not 32 hex digits or anything XML cannot carry.
 * A chain file that cannot be read stops it too and is left as it was. One writer per root at a time.
 */
export async function appendGeneration(
  root: string,
  entries: readonly AscMhlEntry[],
  creator: AscMhlCreator,
  opts: AscMhlOptions = {},
): Promise<AscMhlGeneration> {
  if (entries.length === 0) throw new Error('There are no files to record in an ASC MHL generation');
  const paths = new Set<string>();
  for (const e of entries) {
    if (paths.has(e.relpath)) throw new Error(`The path "${e.relpath}" is listed twice`);
    paths.add(e.relpath);
  }
  const sorted = [...entries].sort((a, b) => Number(a.relpath > b.relpath) - Number(a.relpath < b.relpath));
  const now = (opts.now ?? (() => new Date()))();
  const xml = generationXml(sorted, creator, now, opts.ignore ?? []);

  const dir = path.join(root, ASCMHL_DIR);
  await clearTemporaryFiles(dir);
  const chain = await currentChain(dir);
  const number = (chain.at(-1)?.sequence ?? 0) + 1;
  const file = `${String(number).padStart(4, '0')}_${folderName(root)}_${stamp(now)}.mhl`;
  const c4 = c4Of(xml);

  await mkdir(dir, { recursive: true });
  await writeAtomically(path.join(dir, file), xml);
  await writeAtomically(path.join(dir, ASCMHL_CHAIN_FILE), chainXml([...chain, { sequence: number, file, c4 }]));
  return { number, file: `${ASCMHL_DIR}/${file}`, chain: `${ASCMHL_DIR}/${ASCMHL_CHAIN_FILE}`, c4, entries: sorted.length };
}
