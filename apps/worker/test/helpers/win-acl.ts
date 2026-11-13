// The real Windows access lists, for the tests that stand in for POSIX modes (Task 199): who a path's list names, and a deny entry for
// the account running the test. Windows only; every caller skips elsewhere. icacls and whoami are the System32 ones, by SID, so the
// answers do not depend on the language of Windows.
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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

/** Denies still in force, so a hook can take them off even when the test that set them timed out. */
const pending = new Set<() => Promise<void>>();

/** Takes off every deny that is still in force (an `afterEach` of the describe that denies; it runs before the folder's removal). */
export async function restoreAllDenies(): Promise<void> {
  for (const restore of pending) await restore(); // NOSONAR S9382 one icacls at a time, in the order they were set
}

export interface DenyOptions {
  env?: NodeJS.ProcessEnv;
  /** Also on everything below `target` (the deny is inherited by its files and folders). */
  inherit?: boolean;
}

/**
 * Denies the account running the tests `rights` on `target` (icacls letters, for example `RD` to list a folder, `WD,AD` to add a file or a
 * folder to it) and gives the way back. The deny is on `target` alone unless `inherit`; the owner can always take it off again. The way back
 * is registered BEFORE the deny is made, so `restoreAllDenies` also undoes one whose test timed out half way; taking off a deny that was
 * never made is harmless.
 */
export async function denyOwnAccount(target: string, rights: string, options: DenyOptions = {}): Promise<() => Promise<void>> {
  const env = options.env ?? process.env;
  const sid = await ownSid(env);
  const restore = async (): Promise<void> => {
    pending.delete(restore);
    await realRun(icaclsPath(env), [target, '/remove:d', `*${sid}`], { timeoutMs: 15_000 });
  };
  pending.add(restore);
  const grant = options.inherit === true ? `*${sid}:(OI)(CI)(${rights})` : `*${sid}:(${rights})`;
  await realRun(icaclsPath(env), [target, '/deny', grant], { timeoutMs: 15_000 });
  return restore;
}

/**
 * Grants `Everyone` read on `target`, inherited by what is made below it, and gives the way back (also registered with the denies). Used to
 * make a parent folder that, without the product's own step, would hand a stranger a right on what is made in it.
 */
export async function grantEveryoneRead(target: string, env: NodeJS.ProcessEnv = process.env): Promise<() => Promise<void>> {
  const restore = async (): Promise<void> => {
    pending.delete(restore);
    await realRun(icaclsPath(env), [target, '/remove:g', '*S-1-1-0'], { timeoutMs: 15_000 });
  };
  pending.add(restore);
  await realRun(icaclsPath(env), [target, '/grant', '*S-1-1-0:(OI)(CI)R'], { timeoutMs: 15_000 });
  return restore;
}

/**
 * Whether the file system under the temp folder keeps access lists at all (NTFS does; FAT and exFAT do not): a folder is made in it, a grant
 * is made, and the list is read back. False off Windows. A twin that needs a list skips with this as its reason, instead of failing.
 */
export async function aclsOnTemp(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  const probe = await mkdtemp(path.join(os.tmpdir(), 'aim-acl-probe-'));
  try {
    await realRun(icaclsPath(env), [probe, '/grant', '*S-1-1-0:R'], { timeoutMs: 15_000 });
    return (await trusteesOn(probe, env)).some((t) => t === 'WD' || t === 'S-1-1-0');
  } catch {
    return false;
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
}

/** Whether the twins that need an access list can run here; read once per test file. */
export const ACLS_ON_TEMP = await aclsOnTemp();
