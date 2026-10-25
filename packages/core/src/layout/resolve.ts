import { z } from 'zod';
import { PRESET_IDS } from './presets.ts';
import { SAMPLE_FILES } from './samples.ts';
import { LayoutError, TOKEN_GROUPS, listTokens, renderTemplate } from './tokens.ts';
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

export const RAW_EXTENSIONS = new Set(['dng', 'cr2', 'cr3', 'nef', 'arw', 'raf', 'orf', 'rw2']);

const MAX_SEGMENT = 200;

/** Make one rendered value safe as a single path segment. */
export function sanitizeSegment(s: string): string {
  const kept = [...s].filter((ch) => {
    const code = ch.charCodeAt(0);
    return !'/\\:'.includes(ch) && code > 0x1f && code !== 0x7f;
  });
  const cleaned = kept.join('').trim().slice(0, MAX_SEGMENT);
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? '_' : cleaned;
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

/**
 * Normalise an absolute POSIX root as a plain string, so this module stays free
 * of Node built-ins and ships to the browser: collapse repeated slashes, drop
 * `.`, resolve `..`, strip a trailing slash except for `/` itself.
 */
function normaliseRoot(root: string): string {
  if (!root.startsWith('/')) throw new LayoutError('bad_root', 'Root must be an absolute path');
  const segments: string[] = [];
  for (const seg of root.split('/')) {
    if (seg === '..') segments.pop();
    else if (seg !== '' && seg !== '.') segments.push(seg);
  }
  return `/${segments.join('/')}`;
}

/** Join sanitised segments under a normalised root; throws escapes_root if any could leave it. */
function joinUnder(base: string, parts: string[]): string {
  const out = `${base === '/' ? '' : base}/${parts.join('/')}`;
  const structural = parts.every((p) => p !== '' && p !== '.' && p !== '..' && !p.includes('/'));
  if (!structural || !(base === '/' || out.startsWith(`${base}/`))) {
    throw new LayoutError('escapes_root', `${out} is outside ${base}`);
  }
  return out;
}

/** Absolute destination path (POSIX) for one file; throws if it would leave `root`. */
export function resolvePath(root: string, layout: FolderLayout, ctx: TokenContext, ext: string): string {
  const base = normaliseRoot(root);
  const date = pickDate(layout, ctx);
  const folder = date === undefined
    ? [sanitizeSegment(layout.unknown_date_folder)]
    : layout.folder_template
      .split('/')
      .map((piece) => renderTemplate(piece, { ...ctx, taken: date }))
      .filter((rendered) => rendered.trim() !== '')
      .map(sanitizeSegment);
  const rendered = sanitizeSegment(renderTemplate(layout.filename_template, { ...ctx, taken: date ?? ctx.mtime }));
  const filename = layout.lowercase_ext ? lowerExtension(rendered) : rendered;

  const parts = [...folder];
  if (layout.split_kind) parts.push(ctx.kind === 'photo' ? 'Photos' : 'Videos');
  if (layout.raw_subfolder !== '' && RAW_EXTENSIONS.has(ext.toLowerCase())) parts.push(sanitizeSegment(layout.raw_subfolder));
  parts.push(filename);

  return joinUnder(base, parts);
}

const KNOWN_TOKENS = new Set<string>(Object.values(TOKEN_GROUPS).flat());

export function validateLayout(layout: FolderLayout): string[] {
  const errors: string[] = [];
  if (!listTokens(layout.filename_template).some((t) => t === 'filename' || t === 'stem' || t === 'seq')) {
    errors.push('Filename template must contain {filename}, {stem} or {seq}');
  }
  const all = [...listTokens(layout.folder_template), ...listTokens(layout.filename_template)];
  const unknown = [...new Set(all.filter((t) => !KNOWN_TOKENS.has(t)))];
  for (const t of unknown) errors.push(`Unknown token {${t}}`);
  if (unknown.length === 0) {
    for (const template of [layout.folder_template, layout.filename_template]) {
      try {
        renderTemplate(template, SAMPLE_FILES[0]!);
      } catch (e) {
        if (!(e instanceof LayoutError)) throw e;
        errors.push(e.message);
      }
    }
  }
  return errors;
}

export interface TreeNode { name: string; count?: number; children?: TreeNode[] }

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
  branch.children.forEach(sortTree);
}

export function previewLayout(layout: FolderLayout, samples: TokenContext[], root = '/'): { paths: string[]; tree: TreeNode } {
  const base = normaliseRoot(root);
  const prefix = base === '/' ? 1 : base.length + 1;
  const paths = samples.map((s) => resolvePath(base, layout, s, extensionOf(s.filename)));
  const tree: TreeNode = { name: root, children: [] };
  for (const p of paths) {
    const segments = p.slice(prefix).split('/');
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
