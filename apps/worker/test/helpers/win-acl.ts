// The real Windows access lists, for the tests that stand in for POSIX modes (Task 199): who a path's list names, and a deny entry for
// the account running the test. Windows only; every caller skips elsewhere. icacls and whoami are the System32 ones, by SID, so the
// answers do not depend on the language of Windows.
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { icaclsPath, ownSidOf, strangersOf, trusteesOf, whoamiPath } from '../../src/config-dir.ts';
import { realRun } from '../../src/sys.ts';

/** The SID of the account running the tests. */
export async function ownSid(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const sid = ownSidOf((await realRun(whoamiPath(env), ['/user', '/fo', 'csv', '/nh'], { timeoutMs: 15_000 })).stdout);
  if (sid === undefined) throw new Error('whoami did not print the account SID');
  return sid;
}

/** The trustees of the ALLOW entries on `target`'s access list (aliases or SIDs, as `icacls /save` writes them). */
export async function trusteesOn(target: string, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const file = path.join(os.tmpdir(), `aim-acl-${randomUUID()}.txt`);
  try {
    await realRun(icaclsPath(env), [target, '/save', file], { timeoutMs: 15_000 });
    return trusteesOf((await readFile(file)).toString('utf16le').replace(/^\uFEFF/, ''));
  } finally {
    await rm(file, { force: true });
  }
}

/** The principals on `target`'s list other than SYSTEM, Administrators and the account running the tests (an empty list: private). */
export async function strangersOn(target: string, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  return strangersOf(await trusteesOn(target, env), await ownSid(env));
}

/**
 * Denies the account running the tests `rights` on `target` (icacls letters, for example `RD` to list a folder, `WD,AD` to add a file or a
 * folder to it) and gives the way back. The deny is on `target` alone, never inherited; the owner can always take it off again.
 */
export async function denyOwnAccount(target: string, rights: string, env: NodeJS.ProcessEnv = process.env): Promise<() => Promise<void>> {
  const sid = await ownSid(env);
  await realRun(icaclsPath(env), [target, '/deny', `*${sid}:(${rights})`], { timeoutMs: 15_000 });
  return async () => {
    await realRun(icaclsPath(env), [target, '/remove:d', `*${sid}`], { timeoutMs: 15_000 });
  };
}
