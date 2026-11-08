import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CARDS, cardSpecHash, ensureCards, removeCards } from '../../../test/fixtures/cards.ts';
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
});
