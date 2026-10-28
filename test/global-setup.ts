import { endExiftool } from '../apps/worker/src/dates.ts';
import { ensureCards } from './fixtures/cards.ts';

/** Generates any missing fixture card before the worker tests run. */
export async function setup(): Promise<void> {
  await ensureCards();
}

export async function teardown(): Promise<void> {
  await endExiftool();
}
