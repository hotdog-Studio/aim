import { cp } from 'node:fs/promises';
import path from 'node:path';

/** Where the generated fixture cards live. */
export const CARDS_ROOT = path.resolve(import.meta.dirname, '..', 'fixtures', 'cards');

/** The absolute path of a generated fixture card (see `test/fixtures/cards.ts`). */
export const fixtureCard = (name: string): string => path.join(CARDS_ROOT, name);

/** Recursive copy that keeps file mtimes, which are part of the dedupe key. */
export async function copyCard(srcDir: string, dstDir: string): Promise<void> {
  await cp(srcDir, dstDir, { recursive: true, preserveTimestamps: true });
}
