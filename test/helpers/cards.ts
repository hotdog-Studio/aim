import { rename } from 'node:fs/promises';
import path from 'node:path';
import { copyDirPreservingMtimes } from '../../apps/worker/src/fsutil.ts';

/** Where the generated fixture cards live. */
export const CARDS_ROOT = path.resolve(import.meta.dirname, '..', 'fixtures', 'cards');

/** The absolute path of a generated fixture card (see `test/fixtures/cards.ts`). */
export const fixtureCard = (name: string): string => path.join(CARDS_ROOT, name);

/**
 * Copies a card (keeping mtimes) under a dot name beside `dst`, which the fake source skips, runs
 * `alter` on that copy, and resolves with a function that renames it into place. That way a
 * running worker never polls a half-copied card, and several staged cards can appear together.
 */
export async function stageCard(
  src: string,
  dst: string,
  alter?: (dir: string) => Promise<void>,
): Promise<() => Promise<void>> {
  const staging = path.join(path.dirname(dst), `.staging-${path.basename(dst)}`);
  await copyDirPreservingMtimes(src, staging);
  await alter?.(staging);
  return () => rename(staging, dst);
}

/**
 * Recursive copy that keeps file mtimes, which are part of the dedupe key. Use `staged` while a
 * worker polls the destination's folder (see `stageCard`).
 */
export async function copyCard(src: string, dst: string, opts: { staged?: boolean } = {}): Promise<void> {
  if (!opts.staged) {
    await copyDirPreservingMtimes(src, dst);
    return;
  }
  const plug = await stageCard(src, dst);
  await plug();
}
