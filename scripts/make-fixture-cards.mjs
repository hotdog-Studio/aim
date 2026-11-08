#!/usr/bin/env node
// Builds the fake camera cards under test/fixtures/cards/ (gitignored; see its README).
//
//   node scripts/make-fixture-cards.mjs [--force] [name...]
//
// Cards that exist and were built from their current definition are left alone (a hash in test/fixtures/cards/.cards-spec);
// --force removes and rebuilds the named ones regardless.
import console from 'node:console';
import process from 'node:process';
import { endExiftool } from '../apps/worker/src/dates.ts';
import { CARDS, ensureCards, removeCards } from '../test/fixtures/cards.ts';
import { CARDS_ROOT } from '../test/helpers/cards.ts';

const args = process.argv.slice(2);
const force = args.includes('--force');
const requested = args.filter((a) => !a.startsWith('--'));
const names = requested.length > 0 ? requested : Object.keys(CARDS);

try {
  const unknown = names.filter((n) => !(n in CARDS));
  if (unknown.length > 0) throw new Error(`Unknown card(s): ${unknown.join(', ')}; known: ${Object.keys(CARDS).join(', ')}`);
  if (force) await removeCards(CARDS_ROOT, names);
  const built = await ensureCards(CARDS_ROOT, names);
  console.log(built.length > 0 ? `Built: ${built.join(', ')}` : 'Nothing to build: every card is up to date.');
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  await endExiftool();
}
