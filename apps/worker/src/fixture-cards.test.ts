import { mkdir, mkdtemp, readFile, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CARDS, GENERATOR_SOURCES, cardSpecHash, ensureCards, generatorHash, removeCards } from '../../../test/fixtures/cards.ts';
import type { CardSpec } from '../../../test/fixtures/cards.ts';

/**
 * The generated fixture cards rebuild themselves when their spec changed since they were built: a checkout that kept an
 * old `test/fixtures/cards/` (the main checkout, a CI workspace) needs no `--force`.
 */

const NAME = 'zz-test-card';
const MTIME = new Date('2026-10-23T10:00:00Z');
const spec = (bytes: string): CardSpec => ({ purpose: 'a test card', files: [{ path: 'DCIM/100X/A.TXT', mtime: MTIME, bytes }] });

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'aim-cards-'));
  CARDS[NAME] = spec('one');
});

afterEach(async () => {
  Reflect.deleteProperty(CARDS, NAME);
  await rm(root, { recursive: true, force: true });
});

const contents = (): Promise<string> => readFile(path.join(root, NAME, 'DCIM', '100X', 'A.TXT'), 'utf8');

describe('ensureCards', () => {
  it('builds a missing card and says so', async () => {
    expect(await ensureCards(root, [NAME])).toEqual([NAME]);
    expect(await contents()).toBe('one');
  });

  it('leaves a card built from the current spec alone', async () => {
    await ensureCards(root, [NAME]);
    await writeFile(path.join(root, NAME, 'marker.txt'), 'kept');

    expect(await ensureCards(root, [NAME])).toEqual([]);
    expect(await readFile(path.join(root, NAME, 'marker.txt'), 'utf8')).toBe('kept');
  });

  it('rebuilds a card whose spec changed since it was built, dropping what the old build held', async () => {
    await ensureCards(root, [NAME]);
    await writeFile(path.join(root, NAME, 'stray.txt'), 'from the old build');
    CARDS[NAME] = spec('two');

    expect(await ensureCards(root, [NAME])).toEqual([NAME]);
    expect(await contents()).toBe('two');
    expect((await readdir(path.join(root, NAME))).sort()).toEqual(['DCIM']);
    // Built from the new spec, so the next run leaves it.
    expect(await ensureCards(root, [NAME])).toEqual([]);
  });

  it('rebuilds a card that has no marker, as one built before markers existed', async () => {
    await ensureCards(root, [NAME]);
    await rm(path.join(root, '.cards-spec'), { recursive: true });
    await writeFile(path.join(root, NAME, 'DCIM', '100X', 'A.TXT'), 'edited by hand');

    expect(await ensureCards(root, [NAME])).toEqual([NAME]);
    expect(await contents()).toBe('one');
  });

  it('keeps the marker out of the card, so the card is only its own files', async () => {
    await ensureCards(root, [NAME]);
    expect(await readdir(path.join(root, NAME))).toEqual(['DCIM']);
    expect(await readFile(path.join(root, '.cards-spec', NAME), 'utf8')).toBe(cardSpecHash(NAME));
  });

  it('rebuilds after the card is removed, whatever its marker says', async () => {
    await ensureCards(root, [NAME]);
    await removeCards(root, [NAME]);
    expect(await ensureCards(root, [NAME])).toEqual([NAME]);
  });

  it('takes a change to a file’s mtime or tail for a change of spec', async () => {
    const before = cardSpecHash(NAME);
    CARDS[NAME] = { purpose: 'a test card', files: [{ path: 'DCIM/100X/A.TXT', mtime: new Date(MTIME.getTime() + 1000), bytes: 'one' }] };
    const moved = cardSpecHash(NAME);
    CARDS[NAME] = { purpose: 'a test card', files: [{ path: 'DCIM/100X/A.TXT', mtime: MTIME, jpeg: { tail: 'x' } }] };
    expect(new Set([before, moved, cardSpecHash(NAME)]).size).toBe(3);
  });

  it('takes a change to the helpers that write the files for a change of spec', async () => {
    const helper = path.join(root, 'media.ts');
    await writeFile(helper, 'export const TINY = 1;\n');
    const before = generatorHash([pathToFileURL(helper)]);
    await writeFile(helper, 'export const TINY = 2;\n');
    const after = generatorHash([pathToFileURL(helper)]);

    expect(after).not.toBe(before);
    expect(cardSpecHash(NAME, after)).not.toBe(cardSpecHash(NAME, before));
    // The hash a card carries is built from the real helpers' text.
    expect(cardSpecHash(NAME)).toBe(cardSpecHash(NAME, generatorHash()));
    expect(cardSpecHash(NAME)).not.toBe(cardSpecHash(NAME, before));
  });

  it('hashes the module that writes the files, so a change to a writer rebuilds the cards', async () => {
    const hashed = GENERATOR_SOURCES.map((url) => path.basename(fileURLToPath(url)));
    expect(hashed).toContain('media.ts');
    expect(hashed).toContain('card-writers.ts');

    const writers = GENERATOR_SOURCES.find((url) => url.pathname.endsWith('/card-writers.ts'))!;
    const copy = path.join(root, 'card-writers.ts');
    await writeFile(copy, await readFile(writers, 'utf8'));
    const before = generatorHash([pathToFileURL(copy)]);
    // The file is the writers' own text, not a stand-in: an edit to it is an edit to the writers.
    expect(before).toBe(generatorHash([writers]));
    await writeFile(copy, `${await readFile(copy, 'utf8')}// a changed writer
`);
    expect(generatorHash([pathToFileURL(copy)])).not.toBe(before);
  });

  it('does not take line endings for a change of the helpers', async () => {
    const helper = path.join(root, 'media.ts');
    await writeFile(helper, 'a\nb\n');
    const lf = generatorHash([pathToFileURL(helper)]);
    await writeFile(helper, 'a\r\nb\r\n');
    expect(generatorHash([pathToFileURL(helper)])).toBe(lf);
  });

  it('builds a card once when two runs ask for it at the same time, and leaves no staging directory or temp marker', async () => {
    const [first, second] = await Promise.all([ensureCards(root, [NAME]), ensureCards(root, [NAME])]);

    // One run may find the other's card already in place and build nothing; neither may fail or leave a half-built card.
    expect([...first, ...second]).toContain(NAME);
    expect(await contents()).toBe('one');
    expect(await readdir(path.join(root, NAME))).toEqual(['DCIM']);
    expect((await readdir(root)).sort()).toEqual(['.cards-spec', NAME]);
    expect(await readdir(path.join(root, '.cards-spec'))).toEqual([NAME]);
    expect(await readFile(path.join(root, '.cards-spec', NAME), 'utf8')).toBe(cardSpecHash(NAME));
    expect(await ensureCards(root, [NAME])).toEqual([]);
  }, 40_000); // two concurrent builds of a card under the lane's load (3.2 s measured)

  it('replaces an out-of-date card once when two runs find it at the same time', async () => {
    await ensureCards(root, [NAME]);
    CARDS[NAME] = spec('two');

    await Promise.all([ensureCards(root, [NAME]), ensureCards(root, [NAME])]);

    expect(await contents()).toBe('two');
    expect((await readdir(root)).sort()).toEqual(['.cards-spec', NAME]);
    expect(await ensureCards(root, [NAME])).toEqual([]);
  }, 40_000); // two concurrent builds of a card under the lane's load (3.2 s measured)

  describe('the final rename into place, which Windows refuses while a scanner still holds a fresh file (R717)', () => {
    /** A rename that fails with `code` for the first `failures` moves of a build directory, then moves for real. */
    const flaky = (code: string, failures: number) => {
      const waits: number[] = [];
      let failed = 0;
      return {
        waits,
        io: {
          rename: async (from: string, to: string): Promise<void> => {
            if (path.basename(from).startsWith('.build-') && failed < failures) {
              failed += 1;
              throw Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
            }
            await rename(from, to);
          },
          sleep: (ms: number): Promise<void> => {
            waits.push(ms);
            return Promise.resolve();
          },
        },
      };
    };

    it('retries a rename refused with EPERM, waiting longer each time, and builds the card', async () => {
      const { io, waits } = flaky('EPERM', 2);

      expect(await ensureCards(root, [NAME], io)).toEqual([NAME]);

      expect(waits).toEqual([100, 200]);
      expect(await contents()).toBe('one');
      expect((await readdir(root)).sort()).toEqual(['.cards-spec', NAME]);
    });

    it('gives up after the fifth retry and throws the last error, leaving no staging directory', async () => {
      const { io, waits } = flaky('EBUSY', Number.POSITIVE_INFINITY);

      await expect(ensureCards(root, [NAME], io)).rejects.toThrow('EBUSY');

      expect(waits).toEqual([100, 200, 400, 800, 1600]);
      expect(await readdir(root)).toEqual([]);
    });

    it('throws at once for any other error', async () => {
      const { io, waits } = flaky('ENOENT', 1);

      await expect(ensureCards(root, [NAME], io)).rejects.toThrow('ENOENT');

      expect(waits).toEqual([]);
    });
  });

  it('throws when a stale card cannot be rebuilt, keeps the stale one and leaves no staging directory', async () => {
    await ensureCards(root, [NAME]);
    // A size smaller than the JPEG itself cannot be padded to: the build fails after the old card was found out of date.
    CARDS[NAME] = { purpose: 'a test card', files: [{ path: 'DCIM/100X/A.JPG', mtime: MTIME, jpeg: { size: 1 } }] };

    await expect(ensureCards(root, [NAME])).rejects.toThrow();

    expect(await contents()).toBe('one');
    expect((await readdir(root)).sort()).toEqual(['.cards-spec', NAME]);
  });

  it('clears the old staging directories and temp markers of a run that was cut off, and nothing else', async () => {
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const leftover = async (dir: string): Promise<void> => {
      await mkdir(dir, { recursive: true });
      await utimes(dir, old, old);
    };
    await leftover(path.join(root, `.build-${NAME}-abc123`));
    await mkdir(path.join(root, `.build-${NAME}-fresh1`));
    await leftover(path.join(root, `.build-${NAME}-extra-abc123`));
    await mkdir(path.join(root, '.cards-spec'));
    const staleTemp = path.join(root, '.cards-spec', `${NAME}.old.tmp`);
    await writeFile(staleTemp, 'x');
    await utimes(staleTemp, old, old);

    await ensureCards(root, [NAME]);

    expect((await readdir(root)).sort()).toEqual([`.build-${NAME}-extra-abc123`, `.build-${NAME}-fresh1`, '.cards-spec', NAME]);
    expect(await readdir(path.join(root, '.cards-spec'))).toEqual([NAME]);
  });
});
