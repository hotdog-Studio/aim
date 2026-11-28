// The account's SID out of `whoami /user /fo csv /nh` is read in three places that cannot share code: the worker (a package of its own), the desktop shell (which bundles nothing of AIM's
// packages: its only imports are Node's and its own files) and the smoke script (plain .mjs). They must take the SID alike, from the LAST field only, so a name that holds an SID-shaped
// part is never the account. This test keeps them from drifting: each file must hold the one pattern, and the two that can be loaded here answer the same table.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { tokenSid } from '../apps/desktop/src/port-holder-system.ts';
import { accountOf } from './app-checks.mjs';

/** The pattern, as it is written in each of the three sources. */
const PATTERN = String.raw`/"(S-1-\d+(?:-\d+)+)"\s*$/m`;
const SOURCES = ['apps/worker/src/config-dir.ts', 'apps/desktop/src/port-holder-system.ts', 'scripts/app-checks.mjs'];
const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';

/** What each of the readers is asked, and the SID it must give (undefined: none). */
const TABLE = [
  [`"test-pc\\alice","${SID}"\r\n`, SID],
  [`"pc\\anna","${SID}"`, SID],
  [`"S-1-1-0\\evil","${SID}"\r\n`, SID],
  [`"pc\\S-1-1-0","${SID}"`, SID],
  [`"pc\\S-1-1-0","not a sid"`, undefined],
  [`"pc\\S-1-1-0"`, undefined],
  ['ERROR: nope', undefined],
  ['', undefined],
];

describe('the three readers of whoami\'s SID', () => {
  it('hold the same pattern, anchored to the last field', () => {
    for (const file of SOURCES) {
      assert.ok(readFileSync(join(import.meta.dirname, '..', file), 'utf8').includes(PATTERN), `${file} does not hold ${PATTERN}`);
    }
  });

  it('answer the same table: the desktop shell\'s tokenSid and the smoke\'s accountOf (the worker\'s ownSidOf answers it in config-dir.test.ts)', async () => {
    for (const [output, expected] of TABLE) {
      assert.equal(await tokenSid({}, () => Promise.resolve(output)), expected, `tokenSid ${JSON.stringify(output)}`);
      if (expected === undefined) assert.throws(() => accountOf(output), /whoami did not print the account SID/, `accountOf ${JSON.stringify(output)}`);
      else assert.equal(accountOf(output), `*${expected}`, `accountOf ${JSON.stringify(output)}`);
    }
  });
});
