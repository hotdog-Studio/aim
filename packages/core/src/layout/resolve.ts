import { z } from 'zod';
import type { MediaKind } from '../media.ts';
import { PRESET_IDS } from './presets.ts';
import { SAMPLE_FILES } from './samples.ts';
import { LayoutError, TOKEN_GROUPS, cardPathSegments, listTokens, malformedTokens, renderTemplate, splitTemplate } from './tokens.ts';
import type { TokenContext, WallClock } from './tokens.ts';

export const FolderLayoutSchema = z.object({
  preset: z.enum(PRESET_IDS).default('year_date'),
  folder_template: z.string().default('{YYYY}/{YYYY}-{MM}-{DD}'),
  filename_template: z.string().default('{filename}'),
  split_kind: z.boolean().default(false),
  raw_subfolder: z.string().default(''),
  sidecars: z.boolean().default(false),
  lowercase_ext: z.boolean().default(false),
  date_source: z.enum(['capture', 'mtime', 'import']).default('capture'),
  unknown_date_folder: z.string().default('Unsorted'),
});
export type FolderLayout = z.infer<typeof FolderLayoutSchema>;

/** The folder `split_kind` puts each media kind in. */
const KIND_FOLDERS: Record<MediaKind, string> = { photo: 'Photos', video: 'Videos', audio: 'Audio' };

export const RAW_EXTENSIONS = new Set([
  'dng', 'cr2', 'cr3', 'nef', 'arw', 'raf', 'orf', 'rw2',
  // Medium-format and less common RAW (Task 93): GoPro, Phase One, Hasselblad, Pentax, Nikon, Samsung, Leica, Sigma.
  'gpr', 'iiq', '3fr', 'fff', 'pef', 'nrw', 'srw', 'rwl', 'x3f',
]);

/** Under the common 255-byte file-name limit, with room left for a collision suffix. */
const MAX_SEGMENT_BYTES = 240;
const FORBIDDEN = new Set(['/', '\\', ':', '<', '>', '"', '|', '?', '*']);

function utf8Length(codePoint: number): number {
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  return codePoint < 0x10000 ? 3 : 4;
}

const isTrailingJunk = (ch: string): boolean => ch === '.' || ch.trim() === '';

/** The names Windows reserves as devices (design 5.3): CON, PRN, AUX, NUL, CONIN$, CONOUT$, COM0-COM9, LPT0-LPT9 and the superscript forms. */
const RESERVED_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])$/i;

/** Whether Windows treats the segment as a device: the part before its first dot (less the spaces before that dot) is a reserved name, in any case. */
function isReservedName(segment: string): boolean {
  const dot = segment.indexOf('.');
  return RESERVED_NAME.test((dot < 0 ? segment : segment.slice(0, dot)).trimEnd());
}

/**
 * Whether Windows cannot hold `segment` as a name as it is: a character it forbids (`/ \ : < > " | ? *`, a control character), a trailing dot
 * or space, a device's name, or a step (`.`, `..`) once its padding is gone. `sanitizeSegment` rewrites such a name; a caller that must
 * refuse one instead (a name a camera sends) asks this. An empty segment is not a name either.
 */
export function windowsCannotHold(segment: string): boolean {
  if (segment === '' || [...segment].some((ch) => FORBIDDEN.has(ch) || (ch.codePointAt(0) ?? 0) <= 0x1f || ch.codePointAt(0) === 0x7f)) return true;
  const last = segment.at(-1) ?? '';
  return isTrailingJunk(last) || segment.trim() === '.' || segment.trim() === '..' || isReservedName(segment);
}

/** The segment rules of `sanitizeSegment` with the byte cap as a parameter: drop, cut, trim, strip trailing dots and spaces. */
function cleanSegment(s: string, maxBytes: number): string {
  let kept = '';
  let bytes = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (FORBIDDEN.has(ch) || cp <= 0x1f || cp === 0x7f) continue;
    const size = utf8Length(cp);
    if (bytes + size > maxBytes) break;
    bytes += size;
    kept += ch;
  }
  const chars = [...kept.trimStart()];
  while (chars.length > 0 && isTrailingJunk(chars.at(-1)!)) chars.pop();
  return chars.length === 0 ? '_' : chars.join('');
}

/**
 * Make one rendered value safe as a single path segment: drop separators,
 * `<>"|?*` and control characters, cut to 240 UTF-8 bytes on a code-point
 * boundary, then trim and strip trailing dots and spaces. Nothing left
 * (which covers `.` and `..`) becomes `_`. A segment Windows reserves (`CON`,
 * `AUX.jpg`, `nul.tar.gz`; on every platform, since an SMB share is read by
 * Windows) gets a `_` in front, checked after the rules above so `CON.` counts;
 * the cap leaves room for the `_`.
 */
export function sanitizeSegment(s: string): string {
  const cleaned = cleanSegment(s, MAX_SEGMENT_BYTES);
  return isReservedName(cleaned) ? `_${cleanSegment(s, MAX_SEGMENT_BYTES - 1)}` : cleaned;
}

export function pickDate(layout: FolderLayout, ctx: TokenContext): WallClock | undefined {
  switch (layout.date_source) {
    case 'capture': return ctx.taken ?? (ctx.mtime.year >= 1990 ? ctx.mtime : undefined);
    case 'mtime': return ctx.mtime;
    case 'import': return ctx.imported;
  }
}

function lowerExtension(filename: string): string {
  const i = filename.lastIndexOf('.');
  return i < 0 ? filename : filename.slice(0, i) + filename.slice(i).toLowerCase();
}

const BACKSLASH = '\\';
const UNC_PREFIX = '\\\\';
const ANY_SEPARATOR = /[\\/]/;

/** `X:` followed by a separator. */
const isDriveRoot = (root: string): boolean => /^[A-Za-z]:[\\/]/.test(root);

/** The separator a normalised root is written with: a backslash for a share, the one after the colon for a drive, else `/`. */
function separatorOf(base: string): string {
  if (base.startsWith(UNC_PREFIX)) return BACKSLASH;
  return isDriveRoot(base) ? base.charAt(2) : '/';
}

const notAbsolute = (): LayoutError => new LayoutError('bad_root', 'Root must be an absolute path');

/** The folders left once `.` and empty parts are dropped and `..` has taken off the folder before it (and nothing above the first one). */
function resolveSegments(parts: string[]): string[] {
  const segments: string[] = [];
  for (const seg of parts) {
    if (seg === '..') segments.pop();
    else if (seg !== '' && seg !== '.') segments.push(seg);
  }
  return segments;
}

/** `\\host\share\...`: the host and the share are required; `\\?\` and `\\.\` device paths are no share. */
function normaliseShare(root: string): string {
  const parts = root.slice(2).split(ANY_SEPARATOR).filter((part) => part !== '');
  const [host, share, ...below] = parts;
  if (host === undefined || share === undefined || host === '.' || host === '?') throw notAbsolute();
  return `${UNC_PREFIX}${[host, share, ...resolveSegments(below)].join(BACKSLASH)}`;
}

/**
 * Normalise an absolute root as a plain string, so this module stays free of Node built-ins and ships to the
 * browser (Task 183, design 5.3). The root keeps its own notation, whatever platform this runs on: `/x` (POSIX),
 * `X:\x` or `X:/x` (a drive, written with the separator that follows the colon) and `\\host\share\x` (a share).
 * Either slash separates folders in a drive or share root; repeated separators collapse, `.` is dropped, `..` is
 * resolved and never goes above the drive or the share. No trailing separator is left, except a bare drive
 * (`X:\`). The user's case is kept: comparing roots is not done here. `X:x`, `X:`, `\x`, a relative path and a
 * `\\host` with no share are not absolute.
 */
function normaliseRoot(root: string): string {
  if (root.startsWith(UNC_PREFIX)) return normaliseShare(root);
  if (isDriveRoot(root)) {
    const sep = root.charAt(2);
    return `${root.slice(0, 2)}${sep}${resolveSegments(root.slice(3).split(ANY_SEPARATOR)).join(sep)}`;
  }
  if (!root.startsWith('/')) throw notAbsolute();
  return `/${resolveSegments(root.split('/')).join('/')}`;
}

/** Join sanitised segments under a normalised root, with the root's separator; throws escapes_root if any could leave it. */
function joinUnder(base: string, parts: string[]): string {
  const sep = separatorOf(base);
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
  const out = `${prefix}${parts.join(sep)}`;
  const structural = parts.every((p) => p !== '' && p !== '.' && p !== '..' && !p.includes('/') && !p.includes(BACKSLASH));
  if (!structural) throw new LayoutError('escapes_root', `${out} is outside ${base}`);
  return out;
}

const DATE_TOKENS = new Set<string>(TOKEN_GROUPS.date);

/** The tokens that give every file of one card in one job the same value. */
const CONSTANT_PER_CARD = new Set<string>([...TOKEN_GROUPS.import, 'card', 'label', 'job']);

/**
 * Stands between the folders of `{card_path}` while a piece of the folder template is rendered, so they stay separate
 * folders: `sanitizeSegment` would drop a `/` (a control character never survives it, so it cannot clash with a name).
 */
const CARD_PATH_SEPARATOR = '\u0001';

/** The layout that copies a card's tree whole: its kind and RAW folders are not applied. */
const isCardMirror = (layout: FolderLayout): boolean => layout.preset === 'card_mirror';

/** The folders of a file's place on the card, each made safe as a segment (`..` becomes `_`); none at the card's root. */
export function cardPathFolders(cardPath: string | undefined): string[] {
  return cardPathSegments(cardPath).map((segment) => sanitizeSegment(segment));
}

/**
 * The folders the folder template puts a file in: a file with no usable date goes to `unknown_date_folder` only when the
 * template needs a date. `{card_path}` is one folder per folder of the file's place on the card, empty at the card's root.
 */
function folderOf(layout: FolderLayout, ctx: TokenContext, date: WallClock | undefined): string[] {
  const needsDate = listTokens(layout.folder_template).some((t) => DATE_TOKENS.has(t));
  if (date === undefined && needsDate) return [sanitizeSegment(layout.unknown_date_folder)];
  const card_path = cardPathSegments(ctx.cardPath).join(CARD_PATH_SEPARATOR);
  const withDate = { ...ctx, taken: date, extra: { ...ctx.extra, card_path } };
  return splitTemplate(layout.folder_template)
    .flatMap((piece) => renderTemplate(piece, withDate).split(CARD_PATH_SEPARATOR))
    .filter((rendered) => rendered.trim() !== '')
    .map((segment) => sanitizeSegment(segment));
}

/**
 * Absolute destination path (in the root's own notation) for one file; throws if it would leave `root`.
 * `ext` may carry a leading dot. A file with no usable date goes to
 * `unknown_date_folder` only when the folder template needs a date.
 */
export function resolvePath(root: string, layout: FolderLayout, ctx: TokenContext, ext: string): string {
  const base = normaliseRoot(root);
  const date = pickDate(layout, ctx);
  const folder = folderOf(layout, ctx, date);
  const rendered = sanitizeSegment(renderTemplate(layout.filename_template, { ...ctx, taken: date ?? ctx.mtime }));
  const filename = layout.lowercase_ext ? lowerExtension(rendered) : rendered;
  const bareExt = ext.startsWith('.') ? ext.slice(1) : ext;

  const parts = [...folder];
  if (layout.split_kind && !isCardMirror(layout)) parts.push(KIND_FOLDERS[ctx.kind]);
  if (layout.raw_subfolder !== '' && !isCardMirror(layout) && RAW_EXTENSIONS.has(bareExt.toLowerCase())) parts.push(sanitizeSegment(layout.raw_subfolder));
  parts.push(filename);

  return joinUnder(base, parts);
}

/** Whether the folder template places a file by its folder on the card (`{card_path}`): the card's own tree is kept. */
export const keepsCardTree = (layout: Pick<FolderLayout, 'folder_template'>): boolean => listTokens(layout.folder_template).includes('card_path');

/**
 * Absolute destination path (in the root's own notation) of a support file (a file under the camera folders that is neither media nor a sidecar,
 * Task 96): only a layout that holds `{card_path}` has a place for one (owner decision 2, 2026-11-08: under any other layout a support file is
 * not copied, and throws here); the folder template decides alone, as it does for media. The file keeps the card's own
 * name (`LASTCLIP.TXT` must stay `LASTCLIP.TXT`), so the filename template, `lowercase_ext`, `split_kind` and `raw_subfolder` do not apply.
 */
export function resolveSupportPath(root: string, layout: FolderLayout, ctx: TokenContext): string {
  if (!keepsCardTree(layout)) throw new LayoutError('bad_template', 'A support file is copied only by a layout that holds {card_path}');
  const base = normaliseRoot(root);
  const folder = folderOf(layout, ctx, pickDate(layout, ctx));
  return joinUnder(base, [...folder, sanitizeSegment(ctx.filename)]);
}

/**
 * Where one card's tree starts under `root` (in the root's own notation): the folders of the folder template before the level that holds
 * `{card_path}`, so `<root>/<import_date> <card>` for the Card mirror preset. That folder is the card's own only when
 * every token above `{card_path}` is the same for every file of the card in the job (`CONSTANT_PER_CARD`: the card, its
 * label, the job and the import time). A layout that does not keep the card's tree, or has a token above `{card_path}`
 * that follows the file (a date, the camera), has no root of its own for a card: this is `root`.
 */
export function cardRootFor(root: string, layout: FolderLayout, ctx: TokenContext): string {
  const base = normaliseRoot(root);
  const pieces = splitTemplate(layout.folder_template);
  const at = pieces.findIndex((piece) => listTokens(piece).includes('card_path'));
  if (at < 0 || !pieces.slice(0, at).every((piece) => listTokens(piece).every((t) => CONSTANT_PER_CARD.has(t)))) return base;
  const above = folderOf({ ...layout, folder_template: pieces.slice(0, at).join('/') }, ctx, pickDate(layout, ctx));
  return above.length === 0 ? base : joinUnder(base, above);
}

const KNOWN_TOKENS = new Set<string>(Object.values(TOKEN_GROUPS).flat());

type TemplateKey = 'folder_template' | 'filename_template';
const TEMPLATE_KEYS: readonly TemplateKey[] = ['folder_template', 'filename_template'];

/** A problem with one of a layout's templates. */
export interface LayoutIssue {
  key: TemplateKey;
  message: string;
}

/** What is wrong with the layout's templates, each under the template it is in (once per template). */
export function layoutIssues(layout: Pick<FolderLayout, TemplateKey>): LayoutIssue[] {
  const issues: LayoutIssue[] = [];
  const add = (key: TemplateKey, message: string): void => {
    if (!issues.some((i) => i.key === key && i.message === message)) issues.push({ key, message });
  };
  if (!listTokens(layout.filename_template).some((t) => t === 'filename' || t === 'stem' || t === 'seq')) {
    add('filename_template', 'Filename template must contain {filename}, {stem} or {seq}');
  }
  const malformed = TEMPLATE_KEYS.map((key) => malformedTokens(layout[key]));
  TEMPLATE_KEYS.forEach((key, i) => {
    for (const snippet of malformed[i]!) add(key, `Unbalanced or malformed token near "${snippet}"`);
  });
  const unknown = TEMPLATE_KEYS.flatMap((key) => listTokens(layout[key]).filter((t) => !KNOWN_TOKENS.has(t)).map((t) => ({ key, t })));
  for (const { key, t } of unknown) add(key, `Unknown token {${t}}`);
  if (unknown.length === 0) {
    TEMPLATE_KEYS.forEach((key, i) => {
      if (malformed[i]!.length > 0) return; // already reported; rendering would only repeat it
      try {
        renderTemplate(layout[key], SAMPLE_FILES[0]!);
      } catch (e) {
        if (!(e instanceof LayoutError)) throw e;
        add(key, e.message);
      }
    });
  }
  return issues;
}

/** The layout's problems as messages, each once, in the order `layoutIssues` finds them. */
export function validateLayout(layout: FolderLayout): string[] {
  return [...new Set(layoutIssues(layout).map((i) => i.message))];
}

/**
 * For `superRefine` on an exporter config that holds a layout: each template problem is an issue
 * on its template's key, so saving Settings and a card's override (R136, which reports only the
 * keys it sets) refuse a template that cannot render. Not on FolderLayoutSchema itself: zod
 * refuses `.omit()` on a refined object, and the configs that hold a layout extend it with keys of their own.
 */
export function refineLayout(layout: Pick<FolderLayout, TemplateKey>, ctx: z.RefinementCtx): void {
  for (const { key, message } of layoutIssues(layout)) ctx.addIssue({ code: 'custom', path: [key], message });
}

export interface TreeNode {
  name: string;
  count?: number;
  /** A job's files tree only: how many of the `count` files beneath this folder are in state `skipped` (absent from an older server and from a layout preview). */
  skipped?: number;
  children?: TreeNode[];
}

const extensionOf = (filename: string): string => {
  const i = filename.lastIndexOf('.');
  return i < 0 ? '' : filename.slice(i + 1);
};

function sortTree(branch: TreeNode): void {
  if (!branch.children) return;
  branch.children.sort((a, b) => {
    const aFolder = a.children !== undefined;
    const bFolder = b.children !== undefined;
    if (aFolder !== bFolder) return aFolder ? -1 : 1;
    return a.name.localeCompare(b.name, 'en');
  });
  branch.children.forEach((child) => sortTree(child));
}

export function previewLayout(layout: FolderLayout, samples: TokenContext[], root = '/'): { paths: string[]; tree: TreeNode } {
  const base = normaliseRoot(root);
  const sep = separatorOf(base);
  const prefix = base.endsWith(sep) ? base.length : base.length + 1;
  const paths = samples.map((s) => resolvePath(base, layout, s, extensionOf(s.filename)));
  const tree: TreeNode = { name: root, children: [] };
  for (const p of paths) {
    const segments = p.slice(prefix).split(sep);
    let node = tree;
    segments.forEach((name, i) => {
      if (i === segments.length - 1) {
        node.children!.push({ name });
        return;
      }
      let next = node.children!.find((c) => c.name === name && c.children !== undefined);
      if (!next) {
        next = { name, count: 0, children: [] };
        node.children!.push(next);
      }
      next.count = (next.count ?? 0) + 1;
      node = next;
    });
  }
  sortTree(tree);
  return { paths, tree };
}
