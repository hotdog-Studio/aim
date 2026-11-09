import { appendFile, mkdir, rename, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { FileSpec } from '../fixtures/cards.ts';
import { TINY_CLIP, writeTinyJpeg, writeTinyWav } from './media.ts';

/**
 * The code that turns a card's `FileSpec` into bytes on disk. Its text is part of every card's hash
 * (`GENERATOR_SOURCES` in `fixtures/cards.ts`), so changing how a file is written rebuilds the cards.
 */

async function writeJpeg(file: string, spec: NonNullable<FileSpec['jpeg']>): Promise<void> {
  // A JPEG body under a RAW extension: exiftool will not write tags into it, so it is written
  // under a .jpg name and renamed (exiftool still reads it by content).
  const raw = /\.arw$/i.test(file);
  const target = raw ? `${file}.jpg` : file;
  await writeTinyJpeg(target, spec.tags);
  if (spec.size !== undefined) {
    // After the tags, so exiftool never rewrites the padded file; the padding is appended to the finished file.
    await appendFile(target, Buffer.alloc(spec.size - (await stat(target)).size));
  }
  // Bytes appended to the finished file (a JPEG reader stops at its own end of data): an untagged file differs from the next
  // without an exiftool run.
  if (spec.tail !== undefined) await appendFile(target, spec.tail);
  if (raw) await rename(target, file);
}

export async function writeFileSpec(root: string, spec: FileSpec): Promise<void> {
  const file = path.join(root, ...spec.path.split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  if (spec.jpeg) await writeJpeg(file, spec.jpeg);
  else if (spec.mp4) await writeFile(file, TINY_CLIP);
  else if (spec.wav) await writeTinyWav(file, spec.wav);
  else await writeFile(file, spec.bytes ?? '');
  // Last, because writing tags resets the mtime; the mtime is part of the dedupe key.
  await utimes(file, spec.mtime, spec.mtime);
}
