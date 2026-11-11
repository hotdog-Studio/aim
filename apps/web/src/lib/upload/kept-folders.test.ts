import { describe, expect, it } from 'vitest';
import type { DirectoryHandle } from './entries.ts';
import { keepNeedsHttps, memoryKeptFolders } from './kept-folders.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A folder handle with nothing in it; `same` says which other handles `isSameEntry` answers true for. */
function handleOf(name: string, same: DirectoryHandle[] = []): DirectoryHandle {
  return {
    kind: 'directory',
    name,
    entries: () => (async function* (): AsyncGenerator<[string, never]> {})(),
    requestPermission: () => Promise.resolve('granted'),
    isSameEntry: (other) => Promise.resolve(same.includes(other)),
  };
}

/** A clock that reads each of `times` once, then the last one for ever. */
const clockOf = (...times: string[]) => {
  const left = [...times];
  return () => new Date(left.shift() ?? times.at(-1)!);
};

describe('memoryKeptFolders', () => {
  it('keeps a folder with a uuid id, its name, the time and no last send, and lists it', async () => {
    const folders = memoryKeptFolders(clockOf('2026-11-10T09:00:00.000Z'));
    const handle = handleOf('Trip');

    const kept = await folders.keep(handle);

    expect(kept).toEqual({ id: expect.stringMatching(UUID) as string, name: 'Trip', handle, keptAt: '2026-11-10T09:00:00.000Z', lastSent: null });
    expect(await folders.list()).toEqual([kept]);
  });

  it('lists the folders in the order they were kept, each with its own id', async () => {
    const folders = memoryKeptFolders(clockOf('2026-11-10T09:00:00.000Z', '2026-11-10T10:00:00.000Z'));
    const a = await folders.keep(handleOf('A'));
    const b = await folders.keep(handleOf('B'));

    expect(a.id).not.toBe(b.id);
    expect((await folders.list()).map((f) => f.name)).toEqual(['A', 'B']);
  });

  it('keeping the same folder again returns the record it has instead of a second one', async () => {
    const folders = memoryKeptFolders();
    const twins: DirectoryHandle[] = []; // isSameEntry is symmetric: both handles name the same directory
    const first = handleOf('Trip', twins);
    const again = handleOf('Trip', twins);
    twins.push(first, again);
    const kept = await folders.keep(first);

    expect(await folders.keep(again)).toEqual(kept);
    expect(await folders.list()).toHaveLength(1);
  });

  it('touch stamps the time of the last send on that folder only', async () => {
    const folders = memoryKeptFolders(clockOf('2026-11-10T09:00:00.000Z', '2026-11-10T09:00:00.000Z', '2026-11-11T08:30:00.000Z'));
    const a = await folders.keep(handleOf('A'));
    const b = await folders.keep(handleOf('B'));

    await folders.touch(a.id);

    expect(await folders.list()).toEqual([{ ...a, lastSent: '2026-11-11T08:30:00.000Z' }, b]);
  });

  it('touch of an id that is not kept changes nothing', async () => {
    const folders = memoryKeptFolders();
    const kept = await folders.keep(handleOf('A'));

    await folders.touch('nope');

    expect(await folders.list()).toEqual([kept]);
  });

  it('forget removes the record and leaves the others; forgetting twice is fine', async () => {
    const folders = memoryKeptFolders();
    const a = await folders.keep(handleOf('A'));
    const b = await folders.keep(handleOf('B'));

    await folders.forget(a.id);
    await folders.forget(a.id);

    expect(await folders.list()).toEqual([b]);
  });
});

describe('keepNeedsHttps (D18)', () => {
  const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
  const EDGE = `${CHROME} Edg/130.0.0.0`;
  const FIREFOX = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0';
  const SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
  const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
  const insecure = { isSecureContext: false, hasPicker: false };

  it.each([
    ['Chrome', CHROME],
    ['Edge', EDGE],
  ])('is true on desktop %s without a secure context and without the picker', (_name, userAgent) => {
    expect(keepNeedsHttps({ ...insecure, userAgent })).toBe(true);
  });

  it.each([
    ['Firefox', FIREFOX],
    ['Safari', SAFARI],
    ['Chrome on Android', ANDROID],
  ])('is false in %s, which has no folder picker over HTTPS either', (_name, userAgent) => {
    expect(keepNeedsHttps({ ...insecure, userAgent })).toBe(false);
  });

  it('is false in a secure context, and false where the picker is there', () => {
    expect(keepNeedsHttps({ isSecureContext: true, hasPicker: false, userAgent: CHROME })).toBe(false);
    expect(keepNeedsHttps({ isSecureContext: false, hasPicker: true, userAgent: CHROME })).toBe(false);
  });
});
