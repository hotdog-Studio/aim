import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TINY_JPEG } from '../../../test/helpers/media.ts';
import { endExiftool, getExiftool } from './dates.ts';
import { withFormatSafeOutput, writeTags } from './exiftool-fmt.ts';
import { shareCopyArgs } from './transforms/share.ts';
import { twinSidecarArgs } from './transforms/same-shot.ts';

/**
 * C4-05: exiftool reads `-TagsFromFile SRC` (and `-W DEST`) as a FMT string, so a `%d` in a card path expands. `%%` is NOT an
 * escape in exiftool 13.59 (the review's suggested fix), so the paths go through a `%`-free alias. These cases run the real exiftool.
 */

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'aim-fmt-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

afterAll(async () => {
  await endExiftool();
});

/** A JPEG at `file` holding `Artist`. */
async function jpegWithArtist(file: string, artist: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, TINY_JPEG);
  await getExiftool().write(file, { Artist: artist }, { writeArgs: ['-overwrite_original'] });
}

const artistOf = async (file: string): Promise<unknown> => (await getExiftool().read(file)).Artist;

// The real exiftool starts here: its first start can take longer than the default 5 s when a whole CI run shares the machine.
describe('writeTags', { timeout: 30_000 }, () => {
  it('copies the tags of a source whose folder and name hold %d, %f and %e', async () => {
    const from = path.join(root, 'Sale 50%done', 'IMG_%f%e.jpg');
    const to = path.join(root, 'to.jpg');
    await jpegWithArtist(from, 'Percent Tester');
    await writeFile(to, TINY_JPEG);
    await writeTags(to, shareCopyArgs(from, false));
    expect(await artistOf(to)).toBe('Percent Tester');
  });

  it('copies the same tags from a source with no %, leaving the arguments as they were', async () => {
    const from = path.join(root, 'plain', 'src.jpg');
    const to = path.join(root, 'to.jpg');
    await jpegWithArtist(from, 'Plain Tester');
    await writeFile(to, TINY_JPEG);
    await writeTags(to, shareCopyArgs(from, false));
    expect(await artistOf(to)).toBe('Plain Tester');
  });

  it('copies into an .xmp sidecar from a RAW-like twin under a % folder (the metadata stamp)', async () => {
    const twin = path.join(root, '100%done', 'twin.jpg');
    const sidecar = path.join(root, 'out.xmp');
    await jpegWithArtist(twin, 'Twin Tester');
    await writeFile(sidecar, '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/></x:xmpmeta>');
    await writeTags(sidecar, twinSidecarArgs(twin));
    expect(await artistOf(sidecar)).toBe('Twin Tester');
  });

  it('makes the alias beside the file it writes and leaves nothing there, after a success and after a failure', async () => {
    const outDir = path.join(root, 'work');
    await mkdir(outDir);
    const to = path.join(outDir, 'to.jpg');
    const from = path.join(root, 'in%d', 'src.jpg');
    await jpegWithArtist(from, 'Beside Tester');
    await writeFile(to, TINY_JPEG);
    await writeTags(to, shareCopyArgs(from, false));
    expect(await artistOf(to)).toBe('Beside Tester');
    expect(await readdir(outDir)).toEqual(['to.jpg']);
    // A source that is gone: the write fails (or warns), and the alias folder is removed either way.
    await writeTags(to, shareCopyArgs(path.join(root, '50%gone.jpg'), false)).catch(() => undefined);
    expect(await readdir(outDir)).toEqual(['to.jpg']);
  });

  it('refuses an alias folder whose path holds a %, falling back to the temp dir', async () => {
    const outDir = path.join(root, '50%work');
    await mkdir(outDir);
    const from = path.join(root, 'in%d', 'src.jpg');
    const to = path.join(outDir, 'to.jpg');
    await jpegWithArtist(from, 'Fallback Tester');
    await writeFile(to, TINY_JPEG);
    await writeTags(to, shareCopyArgs(from, false));
    expect(await artistOf(to)).toBe('Fallback Tester');
    expect(await readdir(outDir)).toEqual(['to.jpg']);
  });

  // exiftool says "File '…' does not exist for -tagsFromFile option" on stderr, which exiftool-vendored drops (it holds neither
  // "error" nor "warning"), and reports no file created, updated or unchanged: without a check the photo goes on without its tags.
  it('fails, rather than writing nothing, when the source it copies from is not there', async () => {
    const to = path.join(root, 'to.jpg');
    await writeFile(to, TINY_JPEG);
    const gone = path.join(root, 'gone.jpg');
    await expect(writeTags(to, shareCopyArgs(gone, false))).rejects.toThrow(`exiftool wrote nothing to ${to}`);
    await expect(writeTags(to, twinSidecarArgs(gone))).rejects.toThrow(gone);
  });

  // About 60 exiftool calls on a pool of four: a loaded machine (a whole CI run, Jenkins) needs far more than the describe's 30 s.
  it('gives each of 20 writes at once through the temp dir its own source, all of them into % folders', { timeout: 120_000 }, async () => {
    const jobs = Array.from({ length: 20 }, (_, i) => ({ from: path.join(root, `in%d${i}`, 'src.jpg'), to: path.join(root, `50%work${i}`, 'to.jpg'), artist: `Artist ${i}` }));
    await Promise.all(
      jobs.map(async ({ from, to, artist }) => {
        await jpegWithArtist(from, artist);
        await mkdir(path.dirname(to));
        await writeFile(to, TINY_JPEG);
      }),
    );
    await Promise.all(jobs.map(({ from, to }) => writeTags(to, shareCopyArgs(from, false))));
    expect(await Promise.all(jobs.map(({ to }) => artistOf(to)))).toEqual(jobs.map(({ artist }) => artist));
    expect((await Promise.all(jobs.map(({ to }) => readdir(path.dirname(to))))).flat()).toEqual(jobs.map(() => 'to.jpg'));
  });
});

describe('withFormatSafeOutput', { timeout: 30_000 }, () => {
  it('runs on the file itself when its name has no %', async () => {
    const seen: string[] = [];
    const file = path.join(root, 'a.bin');
    await withFormatSafeOutput(file, (safe) => {
      seen.push(safe);
      return Promise.resolve();
    });
    expect(seen).toEqual([file]);
  });

  it('hands the callback a % free name and moves the result to the real one', async () => {
    const file = path.join(root, 'IMG_%d.preview');
    const seen: string[] = [];
    await withFormatSafeOutput(file, async (safe) => {
      seen.push(safe);
      await writeFile(safe, 'bytes');
    });
    expect(seen[0]).not.toContain('%');
    expect((await readdir(root)).sort()).toEqual(['IMG_%d.preview']);
  });

  it('creates the destination folder first, as the extraction does for a name with no %', async () => {
    const file = path.join(root, 'new', 'deeper', 'IMG_%d.preview');
    await withFormatSafeOutput(file, (safe) => writeFile(safe, 'bytes'));
    expect(await readdir(path.dirname(file))).toEqual(['IMG_%d.preview']);
  });
});
