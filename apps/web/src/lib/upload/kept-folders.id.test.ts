import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DirectoryHandle } from './entries.ts';
import { memoryKeptFolders } from './kept-folders.ts';

// R670 (Task 170): a kept folder's id is `crypto.randomUUID()`, taken fresh for each folder kept. `kept-folders.test.ts` pins its
// shape; this pins its source, so a counter or a hash of the folder's name could not replace it unseen.

const handleOf = (name: string): DirectoryHandle => ({
  kind: 'directory',
  name,
  entries: () => (async function* (): AsyncGenerator<[string, never]> {})(),
  requestPermission: () => Promise.resolve('granted'),
  isSameEntry: () => Promise.resolve(false),
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a kept folder’s id (R670)', () => {
  it('R670: is whatever crypto.randomUUID() returned for that folder, one call per folder kept', async () => {
    const ids: Array<`${string}-${string}-${string}-${string}-${string}`> = [
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
    ];
    const uuid = vi.spyOn(crypto, 'randomUUID');
    for (const id of ids) uuid.mockReturnValueOnce(id);
    const folders = memoryKeptFolders(() => new Date('2026-11-10T09:00:00.000Z'));

    const first = await folders.keep(handleOf('Trip'));
    const second = await folders.keep(handleOf('Wedding'));

    expect([first.id, second.id]).toEqual(ids);
    expect(uuid).toHaveBeenCalledTimes(2);
  });

  it('R670: is not drawn again for a folder that is already kept', async () => {
    const same = handleOf('Trip');
    const uuid = vi.spyOn(crypto, 'randomUUID');
    const folders = memoryKeptFolders();

    const first = await folders.keep(same);
    // `isSameEntry` answers true for the very folder kept, as a browser does for a handle to the same directory.
    same.isSameEntry = () => Promise.resolve(true);
    const again = await folders.keep(handleOf('Trip again'));
    expect(again.id).toBe(first.id);
    expect(uuid).toHaveBeenCalledTimes(1);
  });
});
