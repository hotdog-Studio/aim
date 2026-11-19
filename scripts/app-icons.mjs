#!/usr/bin/env node
// scripts/app-icons.mjs — the desktop app's icon files, rendered from the web's two SVG icons (design 6.10, Task 221):
//
//   apps/web/src/app/icon.svg           ->  icon.ico         the installer, the program and its shortcuts (Windows packager: `win.icon`)
//                                           icon.png         256 pixels, for the window and (wave 4) the Linux package
//   apps/web/public/icon-unread.svg     ->  icon-unread.ico  the tray's icon with the unread dot (wave 3)
//                                           icon-unread.png
//
//   node scripts/app-icons.mjs [--out=<folder>]    default apps/desktop/build/icons (git ignores it; `corepack pnpm build:desktop` makes it)
//
// An .ico holds one picture of every size in ICON_SIZES, each stored as a PNG (what Windows reads since Vista), and the 256 one is the size the packager
// insists on: handing it an .ico that has it means the packager runs no conversion of its own, which would download a tool of its (design 6.10). The renderer is
// the workspace's own `sharp` (a dependency of the worker, which draws SVG with librsvg), so no dependency is added.
import { Buffer } from 'node:buffer';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

/** The pictures of an .ico, smallest first; 256 is the largest an entry can hold and the one the packager wants. */
export const ICON_SIZES = [16, 24, 32, 48, 64, 128, 256];

/** The two icons: the file name each is written under (`<name>.ico`, `<name>.png`) and the SVG it is drawn from, relative to the repo root. */
export const ICON_SOURCES = [
  { name: 'icon', svg: 'apps/web/src/app/icon.svg' },
  { name: 'icon-unread', svg: 'apps/web/public/icon-unread.svg' },
];

/** The folder the build writes into, relative to the repo root: the packager's build resources folder. */
export const DEFAULT_ICON_DIR = path.join('apps', 'desktop', 'build', 'icons');

/** The side of the PNG written beside each .ico. */
const PNG_SIZE = 256;

/** The names of the files `renderIcons` writes, in order. */
export const iconFiles = () => ICON_SOURCES.flatMap((s) => [`${s.name}.ico`, `${s.name}.png`]);

/** The side, in pixels, an SVG draws at: its viewBox's width, else its `width` attribute. */
export function svgSize(svg) {
  const fromBox = /viewBox="\s*[-\d.]+[ ,]+[-\d.]+[ ,]+([\d.]+)[ ,]+[\d.]+\s*"/.exec(svg);
  const fromWidth = /<svg\b[^>]*\swidth="([\d.]+)"/.exec(svg);
  const size = Number(fromBox?.[1] ?? fromWidth?.[1]);
  if (Number.isFinite(size) && size > 0) return size;
  throw new Error('the svg has no viewBox or width to size it by');
}

/**
 * An .ico file from PNG pictures `[{ size, png }]`: the 6-byte header, one 16-byte directory entry for each picture, then the pictures. A size of 256 is written as 0,
 * as the format has it. The entries say 1 plane and 32 bits, the way Windows reads a PNG-compressed picture.
 */
export function encodeIco(images) {
  if (images.length === 0) throw new Error('an .ico needs pictures: there are no pictures to write');
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length + images.length * 16;
  const entries = images.map(({ size, png }) => {
    if (!Number.isInteger(size) || size < 1 || size > 256) throw new Error(`an .ico picture is 1 to 256 pixels, not ${size}`);
    const entry = Buffer.alloc(16);
    entry[0] = size === 256 ? 0 : size;
    entry[1] = size === 256 ? 0 : size;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += png.length;
    return entry;
  });
  return Buffer.concat([header, ...entries, ...images.map((image) => image.png)]);
}

/** The workspace's `sharp`, loaded from the worker's own folder (the root has none of its own). */
export function loadSharp(root) {
  return createRequire(path.join(root, 'apps', 'worker', 'package.json'))('sharp');
}

/** One picture of `svg` at `size` pixels. The density makes librsvg draw it at that size to start with, instead of scaling a 24 pixel drawing up. */
function pictureOf(sharp, svg, size) {
  const density = (72 * size) / svgSize(svg.toString('utf8'));
  return sharp(svg, { density }).resize(size, size).png().toBuffer();
}

/**
 * Renders both icons into `outDir`: `<name>.ico` with a picture of every ICON_SIZES size and `<name>.png` at 256 pixels. `sharp` is the renderer (a function
 * from an SVG buffer and `{ density }` to something with `resize(w, h).png().toBuffer()`), `read(file)` returns an SVG file's bytes. Returns the file names written.
 */
export async function renderIcons({ root, outDir, sharp, read = (file) => readFileSync(file) }) {
  mkdirSync(outDir, { recursive: true });
  for (const { name, svg } of ICON_SOURCES) {
    const source = Buffer.from(read(path.join(root, svg)));
    const images = await Promise.all(ICON_SIZES.map(async (size) => ({ size, png: await pictureOf(sharp, source, size) }))); // NOSONAR S9382: one icon after the other keeps the files and their order; they are few and small
    writeFileSync(path.join(outDir, `${name}.ico`), encodeIco(images));
    writeFileSync(path.join(outDir, `${name}.png`), images.find((image) => image.size === PNG_SIZE).png);
  }
  return iconFiles();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const root = path.join(import.meta.dirname, '..');
  const outArg = process.argv.slice(2).find((arg) => arg.startsWith('--out='));
  const outDir = outArg ? path.resolve(outArg.slice('--out='.length)) : path.join(root, DEFAULT_ICON_DIR);
  try {
    const written = await renderIcons({ root, outDir, sharp: loadSharp(root) });
    process.stdout.write(`app-icons: ${written.join(', ')} -> ${outDir}\n`);
  } catch (e) {
    process.stderr.write(`app-icons: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  }
}
