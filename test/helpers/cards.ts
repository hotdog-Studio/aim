import path from 'node:path';
import { copyDirPreservingMtimes } from '../../apps/worker/src/fsutil.ts';

/** Where the generated fixture cards live. */
export const CARDS_ROOT = path.resolve(import.meta.dirname, '..', 'fixtures', 'cards');

/** The absolute path of a generated fixture card (see `test/fixtures/cards.ts`). */
export const fixtureCard = (name: string): string => path.join(CARDS_ROOT, name);

/** Recursive copy that keeps file mtimes, which are part of the dedupe key. */
export const copyCard = copyDirPreservingMtimes;
